import fc from "fast-check";
import { describe, expect, it } from "vitest";
import {
  CommandLedger,
  ControlFrameDecoder,
  MAX_MESSAGE_TEXT_BYTES,
  POST_AUTH_MAX_FRAME_BYTES,
  encodeParentFrame,
  messageCommandFrameBound,
  type DecodedFrame,
  type LedgerOutcome,
} from "../../src/control-channel-protocol";
import { propertyParameters } from "./property-options";

/** Splits `bytes` at the given cut points, in order and deduplicated. */
function chunk(bytes: Buffer, cuts: readonly number[]): Buffer[] {
  const points = [...new Set(cuts.map((cut) => cut % (bytes.length + 1)))].sort(
    (a, b) => a - b,
  );
  const chunks: Buffer[] = [];
  let start = 0;
  for (const point of [...points, bytes.length]) {
    chunks.push(bytes.subarray(start, point));
    start = point;
  }
  return chunks;
}

interface StreamDecode {
  frames: DecodedFrame[];
  close: string | undefined;
  maxBuffered: number;
}

function decodeStream(chunks: readonly Buffer[], limit: number): StreamDecode {
  const decoder = new ControlFrameDecoder(limit);
  const frames: DecodedFrame[] = [];
  let close: string | undefined;
  let maxBuffered = 0;
  for (const piece of chunks) {
    const result = decoder.push(piece);
    frames.push(...result.frames);
    close ??= result.close;
    maxBuffered = Math.max(maxBuffered, decoder.bufferedBytes);
  }
  return { frames, close, maxBuffered };
}

const wireText = fc.string({ unit: "binary", maxLength: 40 });
const jsonValue = fc.oneof(
  wireText,
  fc.record({ type: wireText, n: fc.integer(), text: wireText }),
  fc.array(wireText, { maxLength: 4 }),
);
const line = fc.oneof(
  { weight: 6, arbitrary: jsonValue.map((value) => JSON.stringify(value)) },
  { weight: 1, arbitrary: fc.constantFrom("", " ", "\r", "{bad") },
);
const lineBytes = fc.oneof(
  { weight: 8, arbitrary: line.map((text) => Buffer.from(text, "utf8")) },
  // Invalid UTF-8 without a newline byte.
  {
    weight: 1,
    arbitrary: fc
      .uint8Array({ minLength: 1, maxLength: 8 })
      .map((raw) =>
        Buffer.from(raw.map((byte) => (byte === 0x0a ? 0xff : byte))),
      ),
  },
);
const cuts = fc.array(fc.nat({ max: 100_000 }), { maxLength: 40 });

describe("control channel framing properties", () => {
  it("decodes identically under arbitrary chunking, including mid-UTF-8 splits", () => {
    fc.assert(
      fc.property(
        fc.array(lineBytes, { maxLength: 12 }),
        fc.option(lineBytes, { nil: undefined }),
        cuts,
        (lines, tail, cutPoints) => {
          const stream = Buffer.concat([
            ...lines.flatMap((bytes) => [bytes, Buffer.from("\n")]),
            ...(tail ? [tail] : []),
          ]);
          const whole = decodeStream([stream], POST_AUTH_MAX_FRAME_BYTES);
          const split = decodeStream(
            chunk(stream, cutPoints),
            POST_AUTH_MAX_FRAME_BYTES,
          );
          const bytewise = decodeStream(
            [...stream].map((byte) => Buffer.of(byte)),
            POST_AUTH_MAX_FRAME_BYTES,
          );

          expect(split.frames).toEqual(whole.frames);
          expect(bytewise.frames).toEqual(whole.frames);
          expect(whole.close).toBeUndefined();
        },
      ),
      propertyParameters(),
    );
  });

  it("rejects an oversized frame at the same point under any chunking", () => {
    const limit = 64;
    const shortLine = fc
      .string({ unit: "grapheme-ascii", maxLength: 20 })
      .map((text) => Buffer.from(JSON.stringify(text), "utf8"));
    fc.assert(
      fc.property(
        fc.array(shortLine, { maxLength: 5 }),
        fc.integer({ min: limit + 1, max: limit * 4 }),
        fc.boolean(),
        fc.array(shortLine, { maxLength: 3 }),
        cuts,
        (before, oversize, terminated, after, cutPoints) => {
          const stream = Buffer.concat([
            ...before.flatMap((bytes) => [bytes, Buffer.from("\n")]),
            Buffer.alloc(oversize, 0x61),
            ...(terminated
              ? [
                  Buffer.from("\n"),
                  ...after.flatMap((b) => [b, Buffer.from("\n")]),
                ]
              : []),
          ]);
          const expected = before.map((bytes) => ({
            kind: "frame",
            value: JSON.parse(bytes.toString("utf8")),
          }));
          for (const pieces of [[stream], chunk(stream, cutPoints)]) {
            const result = decodeStream(pieces, limit);
            expect(result.close).toBe("frame_too_large");
            expect(result.frames).toEqual(expected);
            expect(result.maxBuffered).toBeLessThanOrEqual(limit);
          }
        },
      ),
      propertyParameters(),
    );
  });

  it("never buffers more than the frame limit", () => {
    fc.assert(
      fc.property(
        fc.integer({ min: 1, max: 128 }),
        fc.array(fc.uint8Array({ maxLength: 300 }), { maxLength: 20 }),
        (limit, pieces) => {
          const result = decodeStream(
            pieces.map((piece) => Buffer.from(piece)),
            limit,
          );
          expect(result.maxBuffered).toBeLessThanOrEqual(limit);
        },
      ),
      propertyParameters(),
    );
  });
});

const adversarialUnit = fc.constantFrom(
  "\u0000",
  "\u0001",
  "\u001f",
  '"',
  "\\",
  "\n",
  "a",
  "é",
  "€",
  " ",
  "😀",
);

describe("control channel size bound properties", () => {
  it("fits any well-formed follow-up within the post-auth frame limit", () => {
    fc.assert(
      fc.property(
        fc.array(adversarialUnit, { minLength: 1, maxLength: 16 }),
        fc.nat({ max: MAX_MESSAGE_TEXT_BYTES }),
        (units, budget) => {
          const pattern = units.join("");
          const patternBytes = Buffer.byteLength(pattern, "utf8");
          const repeats = Math.max(1, Math.floor(budget / patternBytes));
          // Leading "x" keeps whitespace-only patterns non-empty.
          let text = `x${pattern.repeat(repeats)}`;
          while (Buffer.byteLength(text, "utf8") > MAX_MESSAGE_TEXT_BYTES) {
            text = text.slice(0, -2).toWellFormed();
          }
          const encoded = encodeParentFrame(
            {
              type: "cmd",
              op: "message",
              id: "i".repeat(64),
              key: "k".repeat(64),
              text,
              deliverAs: "followUp",
            },
            POST_AUTH_MAX_FRAME_BYTES,
          );
          if (!encoded.ok) throw new Error(encoded.reason);
          const bound = messageCommandFrameBound(
            Buffer.byteLength(text, "utf8"),
          );
          expect(encoded.bytes.length).toBeLessThanOrEqual(bound);
          expect(bound).toBeLessThanOrEqual(
            messageCommandFrameBound(MAX_MESSAGE_TEXT_BYTES),
          );
          expect(encoded.bytes.length - 1).toBeLessThanOrEqual(
            POST_AUTH_MAX_FRAME_BYTES,
          );
        },
      ),
      propertyParameters(),
    );
  });
});

type LedgerStep =
  | { kind: "begin"; key: number; digest: number }
  | { kind: "settle"; key: number; outcome: LedgerOutcome }
  | { kind: "advance"; ms: number };

const outcome: fc.Arbitrary<LedgerOutcome> = fc.oneof(
  fc
    .boolean()
    .map((startedTurn) => ({ state: "handed_off", startedTurn }) as const),
  fc.constantFrom<LedgerOutcome>(
    { state: "failed", code: "not_ready" },
    { state: "failed", code: "precondition_failed" },
    { state: "failed", code: "aborted" },
    { state: "unconfirmed" },
  ),
);
// Short clock steps exercise the 30 s eviction floor; long ones cross the TTL.
const step = (keys: number): fc.Arbitrary<LedgerStep> =>
  fc.oneof(
    {
      weight: 3,
      arbitrary: fc.record({
        kind: fc.constant("begin" as const),
        key: fc.nat({ max: keys - 1 }),
        digest: fc.nat({ max: 1 }),
      }),
    },
    {
      weight: 2,
      arbitrary: fc.record({
        kind: fc.constant("settle" as const),
        key: fc.nat({ max: keys - 1 }),
        outcome,
      }),
    },
    {
      weight: 2,
      arbitrary: fc.record({
        kind: fc.constant("advance" as const),
        ms: fc.oneof(
          { weight: 3, arbitrary: fc.nat({ max: 20 * 1000 }) },
          { weight: 1, arbitrary: fc.nat({ max: 12 * 60 * 1000 }) },
        ),
      }),
    },
  );

interface KeyModel {
  digest: number;
  pending: boolean;
  outcome: LedgerOutcome | undefined;
  settledAt: number | undefined;
  waiters: Promise<LedgerOutcome>[];
}

const TTL = 10 * 60 * 1000;
const MIN_EVICTION_AGE = 30 * 1000;

describe("control channel ledger properties", () => {
  it("never dispatches a pending or recently settled key again", async () => {
    await fc.assert(
      fc.asyncProperty(
        fc
          .integer({ min: 1, max: 4 })
          .chain((keyCount) =>
            fc.tuple(
              fc.constant(keyCount),
              fc.integer({ min: 1, max: keyCount + 1 }),
              fc.array(step(keyCount), { maxLength: 60 }),
            ),
          ),
        async ([keyCount, capacity, steps]) => {
          await runLedgerModel(keyCount, capacity, steps);
        },
      ),
      propertyParameters(),
    );
  });
});

async function runLedgerModel(
  keyCount: number,
  capacity: number,
  steps: readonly LedgerStep[],
): Promise<void> {
  let now = 0;
  const ledger = new CommandLedger({ now: () => now, capacity });
  const keyName = (index: number) =>
    `model-key-${String(index).padStart(8, "0")}`;
  const model = new Map<number, KeyModel>();
  const roomy = capacity >= keyCount;
  for (const current of steps) {
    switch (current.kind) {
      case "advance":
        now += current.ms;
        break;
      case "settle": {
        const entry = model.get(current.key);
        const settled = ledger.settle(keyName(current.key), current.outcome);
        // Pending entries are never evicted, so the model knows exactly.
        expect(settled).toBe(entry?.pending === true);
        if (entry && settled) {
          entry.pending = false;
          entry.outcome = current.outcome;
          entry.settledAt = now;
        }
        break;
      }
      case "begin":
        beginStep(ledger, model, keyName, current, now, roomy);
        break;
    }
    expectRetained(ledger, model, keyName, now);
  }
  for (const entry of model.values()) {
    if (!entry.outcome) continue;
    const resolved = await Promise.all(entry.waiters);
    for (const value of resolved) expect(value).toEqual(entry.outcome);
  }
}

/** Pending and recently settled entries must survive eviction and expiry. */
function expectRetained(
  ledger: CommandLedger,
  model: Map<number, KeyModel>,
  keyName: (index: number) => string,
  now: number,
): void {
  for (const [index, entry] of model) {
    if (entry.pending) {
      expect(ledger.snapshot(keyName(index))).toEqual({ state: "pending" });
    } else if (
      entry.settledAt !== undefined &&
      now - entry.settledAt < MIN_EVICTION_AGE
    ) {
      expect(ledger.snapshot(keyName(index))).toEqual(entry.outcome);
    }
  }
}

function beginStep(
  ledger: CommandLedger,
  model: Map<number, KeyModel>,
  keyName: (index: number) => string,
  current: { key: number; digest: number },
  now: number,
  roomy: boolean,
): void {
  const entry = model.get(current.key);
  const result = ledger.begin(keyName(current.key), String(current.digest));
  const live =
    entry !== undefined &&
    (entry.pending ||
      (entry.settledAt !== undefined && now - entry.settledAt < TTL));
  if (entry?.pending) {
    // The safety invariant: a pending key is never dispatched again.
    expect(result.kind).toBe(
      entry.digest === current.digest ? "duplicate" : "conflict",
    );
  } else if (live && roomy) {
    expect(result.kind).toBe(
      entry.digest === current.digest ? "duplicate" : "conflict",
    );
  } else if (!live) {
    expect(["dispatch", "saturated"]).toContain(result.kind);
  }
  if (result.kind === "duplicate" && entry) {
    entry.waiters.push(result.settled);
  }
  if (result.kind === "dispatch") {
    model.set(current.key, {
      digest: current.digest,
      pending: true,
      outcome: undefined,
      settledAt: undefined,
      waiters: [],
    });
  }
  if (result.kind === "saturated") {
    // Only pending or recently settled entries may block a new dispatch; none
    // of them can have been evicted, so the model counts them exactly.
    const unevictable = [...model.values()].filter(
      (value) =>
        value.pending ||
        (value.settledAt !== undefined &&
          now - value.settledAt < MIN_EVICTION_AGE),
    );
    expect(unevictable.length).toBe(ledger.size);
  }
}
