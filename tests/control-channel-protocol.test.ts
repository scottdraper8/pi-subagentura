import { describe, expect, it } from "vitest";
import { MAX_TURN_ID_LENGTH } from "../src/artifact";
import {
  COMMAND_KEY_PATTERN,
  CONTROL_CHANNEL_PROTOCOL,
  CORRELATION_ID_PATTERN,
  DEFERRED_HOLD_TIMEOUT_MS,
  HANDOFF_CONFIRM_TIMEOUT_MS,
  MAX_DEFERRED_OUTCOME_MS,
  PARENT_ACK_TIMEOUT_MS,
  CommandLedger,
  ControlFrameDecoder,
  MAX_CHANNEL_TURN_ID_LENGTH,
  MAX_MESSAGE_TEXT_BYTES,
  MAX_STATE_QUERY_KEYS,
  POST_AUTH_MAX_FRAME_BYTES,
  PRE_AUTH_MAX_FRAME_BYTES,
  clientProof,
  clientProofInput,
  commandPayloadDigest,
  encodeChannelKey,
  encodeChildFrame,
  encodeParentFrame,
  messageCommandFrameBound,
  negotiateVersion,
  newChannelKey,
  newCommandKey,
  newCorrelationId,
  newInstanceId,
  newNonce,
  normalizeCommandText,
  parseChannelKey,
  parseChildMessage,
  parseParentMessage,
  parseVersionRange,
  serverProof,
  serverProofInput,
  verifyClientProof,
  verifyServerProof,
  type ChildToParentMessage,
  type HandshakeTranscript,
  type LedgerOutcome,
  type MessageCommand,
  type ParentToChildMessage,
} from "../src/control-channel-protocol";

const id = "corr-0001";
const key = "key-0123456789abcdef";
const nonceA = "a".repeat(64);
const nonceB = "b".repeat(64);

function bytes(text: string): Buffer {
  return Buffer.from(text, "utf8");
}

function decodeAll(decoder: ControlFrameDecoder, input: Uint8Array) {
  return decoder.push(input);
}

describe("control channel frame decoder", () => {
  it("splits complete frames and keeps an incomplete tail uncommitted", () => {
    const decoder = new ControlFrameDecoder(PRE_AUTH_MAX_FRAME_BYTES);
    const result = decodeAll(decoder, bytes('{"a":1}\n{"b":2}\n{"c":'));

    expect(result.frames).toEqual([
      { kind: "frame", value: { a: 1 } },
      { kind: "frame", value: { b: 2 } },
    ]);
    expect(result.close).toBeUndefined();
    expect(decoder.bufferedBytes).toBe(5);
    expect(decoder.push(bytes("3}\n")).frames).toEqual([
      { kind: "frame", value: { c: 3 } },
    ]);
    expect(decoder.bufferedBytes).toBe(0);
  });

  it("skips empty and whitespace-only lines and accepts CRLF endings", () => {
    const decoder = new ControlFrameDecoder(PRE_AUTH_MAX_FRAME_BYTES);
    const result = decoder.push(bytes('\n\r\n \t\r\n{"a":1}\r\n\n'));

    expect(result.frames).toEqual([{ kind: "frame", value: { a: 1 } }]);
  });

  it("rejects a byte-order mark instead of stripping it", () => {
    const decoder = new ControlFrameDecoder(PRE_AUTH_MAX_FRAME_BYTES);
    const frame = Buffer.concat([
      Buffer.from([0xef, 0xbb, 0xbf]),
      bytes('{"a":1}\n'),
    ]);

    expect(decoder.push(frame).frames).toEqual([
      { kind: "malformed", reason: "invalid_json" },
    ]);
  });

  it("reports invalid UTF-8 per frame and continues with later frames", () => {
    const decoder = new ControlFrameDecoder(PRE_AUTH_MAX_FRAME_BYTES);
    const input = Buffer.concat([
      Buffer.from([0x7b, 0xff, 0x7d, 0x0a]),
      // An encoded lone surrogate (U+D800) is not valid UTF-8.
      Buffer.from([0x22, 0xed, 0xa0, 0x80, 0x22, 0x0a]),
      bytes('"ok"\n'),
    ]);

    expect(decoder.push(input).frames).toEqual([
      { kind: "malformed", reason: "invalid_utf8" },
      { kind: "malformed", reason: "invalid_utf8" },
      { kind: "frame", value: "ok" },
    ]);
  });

  it("reports malformed JSON", () => {
    const decoder = new ControlFrameDecoder(PRE_AUTH_MAX_FRAME_BYTES);
    expect(decoder.push(bytes("{nope}\n")).frames).toEqual([
      { kind: "malformed", reason: "invalid_json" },
    ]);
  });

  it("decodes multi-byte characters split across single-byte pushes", () => {
    const decoder = new ControlFrameDecoder(PRE_AUTH_MAX_FRAME_BYTES);
    const input = bytes('{"t":"é€😀"}\n');
    const frames = [...input].flatMap(
      (byte) => decoder.push(Uint8Array.of(byte)).frames,
    );

    expect(frames).toEqual([{ kind: "frame", value: { t: "é€😀" } }]);
  });

  it("accepts a frame of exactly the limit and closes one byte beyond it", () => {
    const limit = 16;
    const exact = `"${"x".repeat(limit - 2)}"`;
    const accepted = new ControlFrameDecoder(limit).push(bytes(`${exact}\n`));
    expect(accepted.frames).toHaveLength(1);
    expect(accepted.close).toBeUndefined();

    const overLine = new ControlFrameDecoder(limit);
    expect(overLine.push(bytes(`${exact} \n`)).close).toBe("frame_too_large");
    expect(overLine.closed).toBe(true);

    const overTail = new ControlFrameDecoder(limit);
    const pending = overTail.push(bytes(exact));
    expect(pending.close).toBeUndefined();
    expect(overTail.push(bytes(" ")).close).toBe("frame_too_large");
    expect(overTail.bufferedBytes).toBe(0);
  });

  it("returns frames before an oversized frame and nothing after closing", () => {
    const decoder = new ControlFrameDecoder(8);
    const result = decoder.push(bytes('{"a":1}\n"0123456789"\n{"b":2}\n'));

    expect(result.frames).toEqual([{ kind: "frame", value: { a: 1 } }]);
    expect(result.close).toBe("frame_too_large");
    expect(decoder.push(bytes('{"c":3}\n'))).toEqual({ frames: [] });
  });

  it("raises the limit after authentication", () => {
    const decoder = new ControlFrameDecoder(8);
    decoder.setMaxFrameBytes(64);
    expect(decoder.push(bytes('"0123456789"\n')).frames).toHaveLength(1);
  });

  it("copies the buffered tail so callers may reuse their read buffer", () => {
    const decoder = new ControlFrameDecoder(PRE_AUTH_MAX_FRAME_BYTES);
    const buffer = bytes('{"a":');
    decoder.push(buffer);
    buffer.fill(0x20);

    expect(decoder.push(bytes("1}\n")).frames).toEqual([
      { kind: "frame", value: { a: 1 } },
    ]);
  });
});

describe("control channel parent message parsing", () => {
  it("parses auth and rejects malformed nonces and versions", () => {
    expect(
      parseParentMessage({ type: "auth", v: 1, nonce: nonceA, mac: nonceB }),
    ).toEqual({
      kind: "message",
      message: { type: "auth", v: 1, nonce: nonceA, mac: nonceB },
    });
    for (const bad of [
      { type: "auth", v: 0, nonce: nonceA, mac: nonceB },
      { type: "auth", v: 1.5, nonce: nonceA, mac: nonceB },
      { type: "auth", v: 1, nonce: nonceA.toUpperCase(), mac: nonceB },
      { type: "auth", v: 1, nonce: nonceA, mac: "ab" },
    ]) {
      expect(parseParentMessage(bad)).toEqual({
        kind: "invalid",
        code: "invalid",
      });
    }
  });

  it("accepts text that spells a parser error code", () => {
    for (const text of ["invalid", "too_large"]) {
      const command: MessageCommand = {
        type: "cmd",
        op: "message",
        id,
        key,
        text,
        deliverAs: "steer",
      };
      expect(parseParentMessage(command)).toEqual({
        kind: "message",
        message: command,
      });
      const encoded = encodeParentFrame(command, POST_AUTH_MAX_FRAME_BYTES);
      expect(encoded.ok).toBe(true);
    }
  });

  it("parses a message command and drops unknown fields", () => {
    const result = parseParentMessage({
      type: "cmd",
      op: "message",
      id,
      key,
      text: "/literal text",
      deliverAs: "followUp",
      extra: { ignored: true },
    });

    expect(result).toEqual({
      kind: "message",
      message: {
        type: "cmd",
        op: "message",
        id,
        key,
        text: "/literal text",
        deliverAs: "followUp",
      },
    });
  });

  it("reports message command errors with correlation details", () => {
    const base = { type: "cmd", op: "message", id, key, deliverAs: "steer" };
    expect(
      parseParentMessage({ ...base, text: "x", deliverAs: "prompt" }),
    ).toEqual({ kind: "invalid", code: "invalid", id, key });
    expect(parseParentMessage({ ...base, text: " \n\t" })).toEqual({
      kind: "invalid",
      code: "invalid",
      id,
      key,
    });
    expect(parseParentMessage({ ...base, text: "a\ud800b" })).toEqual({
      kind: "invalid",
      code: "invalid",
      id,
      key,
    });
    expect(
      parseParentMessage({
        ...base,
        text: "x".repeat(MAX_MESSAGE_TEXT_BYTES + 1),
      }),
    ).toEqual({ kind: "invalid", code: "too_large", id, key });
    expect(parseParentMessage({ ...base, key: "short", text: "x" })).toEqual({
      kind: "invalid",
      code: "invalid",
      id,
    });
  });

  it("parses abort with and without a turn precondition", () => {
    expect(parseParentMessage({ type: "cmd", op: "abort", id, key })).toEqual({
      kind: "message",
      message: { type: "cmd", op: "abort", id, key },
    });
    expect(
      parseParentMessage({ type: "cmd", op: "abort", id, key, ifTurnId: "t1" }),
    ).toEqual({
      kind: "message",
      message: { type: "cmd", op: "abort", id, key, ifTurnId: "t1" },
    });
    for (const ifTurnId of ["", "t".repeat(257), 7, "\udc00"]) {
      expect(
        parseParentMessage({ type: "cmd", op: "abort", id, key, ifTurnId }),
      ).toEqual({ kind: "invalid", code: "invalid", id, key });
    }
  });

  it("parses state queries with bounded key lists", () => {
    expect(parseParentMessage({ type: "cmd", op: "state", id })).toEqual({
      kind: "message",
      message: { type: "cmd", op: "state", id },
    });
    expect(
      parseParentMessage({ type: "cmd", op: "state", id, keys: [key] }),
    ).toEqual({
      kind: "message",
      message: { type: "cmd", op: "state", id, keys: [key] },
    });
    const tooMany = Array.from({ length: MAX_STATE_QUERY_KEYS + 1 }, () => key);
    for (const keys of [tooMany, ["bad"], key]) {
      expect(
        parseParentMessage({ type: "cmd", op: "state", id, keys }),
      ).toEqual({ kind: "invalid", code: "invalid", id });
    }
  });

  it("reports unsupported command operations and missing ids", () => {
    expect(
      parseParentMessage({ type: "cmd", op: "prompt", id, key, text: "x" }),
    ).toEqual({ kind: "invalid", code: "unsupported_op", id, key });
    for (const op of [undefined, 7, null]) {
      expect(parseParentMessage({ type: "cmd", op, id, key })).toEqual({
        kind: "invalid",
        code: "invalid",
        id,
      });
    }
    expect(parseParentMessage({ type: "cmd", op: "message", key })).toEqual({
      kind: "invalid",
      code: "invalid",
    });
    expect(
      parseParentMessage({ type: "cmd", op: "abort", id: "short", key }),
    ).toEqual({ kind: "invalid", code: "invalid" });
  });

  it("parses ping and bye, mapping unknown bye reasons to other", () => {
    expect(parseParentMessage({ type: "ping", id })).toEqual({
      kind: "message",
      message: { type: "ping", id },
    });
    expect(parseParentMessage({ type: "bye", reason: "shutdown" })).toEqual({
      kind: "message",
      message: { type: "bye", reason: "shutdown" },
    });
    expect(parseParentMessage({ type: "bye", reason: "later" })).toEqual({
      kind: "message",
      message: { type: "bye", reason: "other" },
    });
    expect(parseParentMessage({ type: "bye" })).toEqual({
      kind: "invalid",
      code: "invalid",
    });
  });

  it("reports unknown types as ignorable and non-objects as invalid", () => {
    expect(parseParentMessage({ type: "future_thing" })).toEqual({
      kind: "ignored",
      type: "future_thing",
    });
    expect(parseParentMessage({ type: "Weird Type!" })).toEqual({
      kind: "ignored",
      type: "unknown",
    });
    expect(parseParentMessage({ type: "hello" })).toEqual({
      kind: "ignored",
      type: "hello",
    });
    for (const value of [null, [], "cmd", 1, { type: 1 }, {}]) {
      expect(parseParentMessage(value)).toEqual({
        kind: "invalid",
        code: "invalid",
      });
    }
  });
});

describe("control channel child message parsing", () => {
  const hello = {
    type: "hello",
    v: { min: 1, max: 2 },
    instance: "0123456789abcdef",
    childId: "deadbeef",
    nonce: nonceA,
  };

  it("parses hello and rejects bad version ranges and identities", () => {
    expect(parseChildMessage(hello)).toEqual({
      kind: "message",
      message: hello,
    });
    for (const bad of [
      { ...hello, v: { min: 2, max: 1 } },
      { ...hello, v: { min: 0, max: 1 } },
      { ...hello, v: { min: 1, max: 1.5 } },
      { ...hello, v: 1 },
      { ...hello, instance: "XYZ" },
      { ...hello, childId: "../escape" },
      { ...hello, nonce: "00" },
    ]) {
      expect(parseChildMessage(bad)).toEqual({
        kind: "invalid",
        code: "invalid",
      });
    }
  });

  it("parses welcome and requires a usable frame limit", () => {
    const welcome = {
      type: "welcome",
      mac: nonceB,
      maxFrame: POST_AUTH_MAX_FRAME_BYTES,
      eventsSize: 0,
    };
    expect(parseChildMessage(welcome)).toEqual({
      kind: "message",
      message: welcome,
    });
    for (const bad of [
      { ...welcome, maxFrame: PRE_AUTH_MAX_FRAME_BYTES - 1 },
      { ...welcome, maxFrame: 2 ** 32 },
      { ...welcome, eventsSize: -1 },
    ]) {
      expect(parseChildMessage(bad)).toEqual({
        kind: "invalid",
        code: "invalid",
      });
    }
  });

  it("parses acks with an optional startedTurn", () => {
    for (const status of ["deferred", "unconfirmed"] as const) {
      expect(parseChildMessage({ type: "ack", id, key, status })).toEqual({
        kind: "message",
        message: { type: "ack", id, key, status },
      });
    }
    expect(
      parseChildMessage({
        type: "ack",
        id,
        key,
        status: "accepted",
        startedTurn: true,
      }),
    ).toEqual({
      kind: "message",
      message: { type: "ack", id, key, status: "accepted", startedTurn: true },
    });
    for (const bad of [
      { type: "ack", id, key, status: "done" },
      { type: "ack", id, key, status: "accepted", startedTurn: "yes" },
      { type: "ack", id, status: "accepted" },
    ]) {
      expect(parseChildMessage(bad)).toEqual({
        kind: "invalid",
        code: "invalid",
      });
    }
  });

  it("parses nacks only when applied is false", () => {
    for (const code of [
      "invalid",
      "too_large",
      "conflict",
      "precondition_failed",
      "not_ready",
      "unsupported_op",
      "aborted",
    ]) {
      expect(
        parseChildMessage({ type: "nack", id, key, code, applied: false }),
      ).toEqual({
        kind: "message",
        message: { type: "nack", id, key, code, applied: false },
      });
    }
    expect(
      parseChildMessage({ type: "nack", id, code: "invalid", applied: false }),
    ).toEqual({
      kind: "message",
      message: { type: "nack", id, code: "invalid", applied: false },
    });
    for (const bad of [
      { type: "nack", id, key, code: "invalid" },
      { type: "nack", id, key, code: "invalid", applied: true },
      { type: "nack", id, key, code: "nope", applied: false },
      { type: "nack", id, key: "bad", code: "invalid", applied: false },
    ]) {
      expect(parseChildMessage(bad)).toEqual({
        kind: "invalid",
        code: "invalid",
      });
    }
  });

  it("parses state replies including recent command outcomes", () => {
    const reply = {
      type: "state",
      id,
      isIdle: false,
      hasPendingMessages: true,
      compacting: false,
      activeTurnId: "turn-1",
      eventsSize: 42,
      commands: [
        { key, state: "pending" },
        { key, state: "unknown" },
        { key, state: "unconfirmed" },
        { key, state: "handed_off", startedTurn: false },
        { key, state: "failed", code: "not_ready" },
      ],
    };
    expect(parseChildMessage(reply)).toEqual({
      kind: "message",
      message: reply,
    });
    const { commands: _commands, ...withoutCommands } = reply;
    expect(
      parseChildMessage({ ...withoutCommands, activeTurnId: null }),
    ).toEqual({
      kind: "message",
      message: { ...withoutCommands, activeTurnId: null },
    });
    for (const sessionLive of [true, false]) {
      expect(parseChildMessage({ ...reply, sessionLive })).toEqual({
        kind: "message",
        message: { ...reply, sessionLive },
      });
    }
    for (const bad of [
      { ...reply, sessionLive: "no" },
      { ...reply, activeTurnId: undefined },
      { ...reply, isIdle: "no" },
      { ...reply, commands: [{ key, state: "handed_off" }] },
      { ...reply, commands: [{ key, state: "failed", code: "boom" }] },
      { ...reply, commands: [{ key: "bad", state: "pending" }] },
      { ...reply, commands: {} },
    ]) {
      expect(parseChildMessage(bad)).toEqual({
        kind: "invalid",
        code: "invalid",
      });
    }
  });

  it("parses bell, pong, and bye and ignores unknown types", () => {
    expect(parseChildMessage({ type: "bell", seq: 3, eventsSize: 9 })).toEqual({
      kind: "message",
      message: { type: "bell", seq: 3, eventsSize: 9 },
    });
    expect(parseChildMessage({ type: "bell", seq: -1, eventsSize: 9 })).toEqual(
      { kind: "invalid", code: "invalid" },
    );
    expect(parseChildMessage({ type: "pong", id })).toEqual({
      kind: "message",
      message: { type: "pong", id },
    });
    expect(
      parseChildMessage({ type: "bye", reason: "frame_too_large" }),
    ).toEqual({
      kind: "message",
      message: { type: "bye", reason: "frame_too_large" },
    });
    expect(parseChildMessage({ type: "cmd" })).toEqual({
      kind: "ignored",
      type: "cmd",
    });
  });
});

describe("control channel encoding", () => {
  const parentMessages: ParentToChildMessage[] = [
    { type: "auth", v: 1, nonce: nonceA, mac: nonceB },
    {
      type: "cmd",
      op: "message",
      id,
      key,
      text: "hi\n\u0001",
      deliverAs: "steer",
    },
    { type: "cmd", op: "abort", id, key, ifTurnId: "t" },
    { type: "cmd", op: "state", id, keys: [key] },
    { type: "ping", id },
    { type: "bye", reason: "shutdown" },
  ];
  const childMessages: ChildToParentMessage[] = [
    {
      type: "hello",
      v: CONTROL_CHANNEL_PROTOCOL,
      instance: "0123456789abcdef",
      childId: "c1",
      nonce: nonceA,
    },
    { type: "welcome", mac: nonceB, maxFrame: 4096, eventsSize: 1 },
    { type: "ack", id, key, status: "duplicate", startedTurn: false },
    { type: "ack", id, key, status: "unconfirmed" },
    { type: "nack", id, key, code: "conflict", applied: false },
    {
      type: "state",
      id,
      isIdle: true,
      hasPendingMessages: false,
      compacting: false,
      activeTurnId: null,
      eventsSize: 0,
      commands: [{ key, state: "unknown" }],
    },
    { type: "bell", seq: 0, eventsSize: 10 },
    { type: "pong", id },
    { type: "bye", reason: "auth_failed" },
  ];

  it("round-trips every parent message through the decoder and parser", () => {
    for (const value of parentMessages) {
      const encoded = encodeParentFrame(value, POST_AUTH_MAX_FRAME_BYTES);
      if (!encoded.ok) throw new Error(encoded.reason);
      expect(encoded.bytes.at(-1)).toBe(0x0a);
      const [frame] = new ControlFrameDecoder(POST_AUTH_MAX_FRAME_BYTES).push(
        encoded.bytes,
      ).frames;
      if (frame?.kind !== "frame") throw new Error("expected a frame");
      expect(parseParentMessage(frame.value)).toEqual({
        kind: "message",
        message: value,
      });
    }
  });

  it("round-trips every child message through the decoder and parser", () => {
    for (const value of childMessages) {
      const encoded = encodeChildFrame(value, POST_AUTH_MAX_FRAME_BYTES);
      if (!encoded.ok) throw new Error(encoded.reason);
      const [frame] = new ControlFrameDecoder(POST_AUTH_MAX_FRAME_BYTES).push(
        encoded.bytes,
      ).frames;
      if (frame?.kind !== "frame") throw new Error("expected a frame");
      expect(parseChildMessage(frame.value)).toEqual({
        kind: "message",
        message: value,
      });
    }
  });

  it("refuses to encode frames the peer would reject or truncate", () => {
    const command: MessageCommand = {
      type: "cmd",
      op: "message",
      id,
      key,
      text: "lone \ud800",
      deliverAs: "steer",
    };
    expect(encodeParentFrame(command, POST_AUTH_MAX_FRAME_BYTES)).toEqual({
      ok: false,
      reason: "invalid",
    });
    expect(
      encodeParentFrame(
        { ...command, text: "x".repeat(MAX_MESSAGE_TEXT_BYTES + 1) },
        POST_AUTH_MAX_FRAME_BYTES,
      ),
    ).toEqual({ ok: false, reason: "too_large" });
    expect(
      encodeParentFrame({ ...command, text: "x".repeat(2000) }, 1024),
    ).toEqual({ ok: false, reason: "too_large" });
  });

  it("encodes only the canonical fields", () => {
    const value = { type: "ping", id, secret: "x" } as ParentToChildMessage;
    const encoded = encodeParentFrame(value, PRE_AUTH_MAX_FRAME_BYTES);
    if (!encoded.ok) throw new Error(encoded.reason);
    expect(encoded.bytes.toString("utf8")).toBe(
      `{"type":"ping","id":"${id}"}\n`,
    );
  });

  it("normalizes command text before framing", () => {
    expect(normalizeCommandText("a\ud800b")).toEqual({
      ok: true,
      text: "a�b",
    });
    expect(normalizeCommandText(" \n")).toEqual({ ok: false, reason: "empty" });
    expect(
      normalizeCommandText("é".repeat(MAX_MESSAGE_TEXT_BYTES / 2 + 1)),
    ).toEqual({ ok: false, reason: "too_large" });
  });

  it("fits the worst-case follow-up inside the post-auth frame limit", () => {
    expect(
      messageCommandFrameBound(MAX_MESSAGE_TEXT_BYTES),
    ).toBeLessThanOrEqual(POST_AUTH_MAX_FRAME_BYTES);
    const worst = "\u0001".repeat(MAX_MESSAGE_TEXT_BYTES);
    const encoded = encodeParentFrame(
      {
        type: "cmd",
        op: "message",
        id: "i".repeat(64),
        key: "k".repeat(64),
        text: worst,
        deliverAs: "followUp",
      },
      POST_AUTH_MAX_FRAME_BYTES,
    );
    if (!encoded.ok) throw new Error(encoded.reason);
    expect(encoded.bytes.length).toBe(
      messageCommandFrameBound(MAX_MESSAGE_TEXT_BYTES),
    );
  });

  it("keeps the turn id bound aligned with the artifact schema", () => {
    expect(MAX_CHANNEL_TURN_ID_LENGTH).toBe(MAX_TURN_ID_LENGTH);
  });
});

describe("control channel version negotiation", () => {
  it("selects the highest common version", () => {
    expect(negotiateVersion({ min: 1, max: 3 }, { min: 2, max: 5 })).toBe(3);
    expect(negotiateVersion({ min: 1, max: 1 }, { min: 1, max: 1 })).toBe(1);
    expect(negotiateVersion({ min: 1, max: 1 }, { min: 2, max: 3 })).toBe(
      undefined,
    );
  });

  it("parses only ordered positive integer ranges", () => {
    expect(parseVersionRange({ min: 1, max: 2, extra: 1 })).toEqual({
      min: 1,
      max: 2,
    });
    for (const bad of [
      { min: 2, max: 1 },
      { min: 0, max: 1 },
      { min: 1, max: 65_536 },
      { min: "1", max: 2 },
      [1, 2],
      null,
    ]) {
      expect(parseVersionRange(bad)).toBeUndefined();
    }
  });
});

describe("control channel authentication", () => {
  const channelKey = Buffer.alloc(32, 7);
  const transcript: HandshakeTranscript = {
    instance: "0123456789abcdef",
    childId: "deadbeef",
    childNonce: nonceA,
    parentNonce: nonceB,
    version: 1,
  };

  it("verifies matching client and server proofs", () => {
    const client = clientProof(channelKey, transcript);
    const server = serverProof(channelKey, transcript, 4096);

    expect(client).toMatch(/^[a-f0-9]{64}$/);
    expect(verifyClientProof(channelKey, transcript, client)).toBe(true);
    expect(verifyServerProof(channelKey, transcript, 4096, server)).toBe(true);
  });

  it("rejects proofs bound to another key, nonce, identity, or version", () => {
    const client = clientProof(channelKey, transcript);
    const variants: HandshakeTranscript[] = [
      { ...transcript, childNonce: "c".repeat(64) },
      { ...transcript, parentNonce: "c".repeat(64) },
      { ...transcript, instance: "fedcba9876543210" },
      { ...transcript, childId: "other" },
      { ...transcript, version: 2 },
    ];
    expect(verifyClientProof(Buffer.alloc(32, 8), transcript, client)).toBe(
      false,
    );
    for (const variant of variants) {
      expect(verifyClientProof(channelKey, variant, client)).toBe(false);
    }
  });

  it("separates the client and server labels and binds maxFrame", () => {
    const client = clientProof(channelKey, transcript);
    const server = serverProof(channelKey, transcript, 4096);

    expect(verifyServerProof(channelKey, transcript, 4096, client)).toBe(false);
    expect(verifyClientProof(channelKey, transcript, server)).toBe(false);
    expect(verifyServerProof(channelKey, transcript, 8192, server)).toBe(false);
    expect(verifyServerProof(channelKey, transcript, -1, server)).toBe(false);
  });

  it("length-prefixes fields so boundaries cannot shift", () => {
    const left = clientProof(channelKey, {
      ...transcript,
      instance: "ab",
      childId: "c",
    });
    const right = clientProof(channelKey, {
      ...transcript,
      instance: "a",
      childId: "bc",
    });
    expect(left).not.toBe(right);
  });

  it("rejects malformed MACs before comparing", () => {
    const client = clientProof(channelKey, transcript);
    for (const mac of [
      client.slice(2),
      `${client}00`,
      client.toUpperCase(),
      1,
    ]) {
      expect(verifyClientProof(channelKey, transcript, mac)).toBe(false);
    }
  });

  it("requires a 32-byte key and well-formed nonces", () => {
    expect(() => clientProof(Buffer.alloc(31), transcript)).toThrow(/32 bytes/);
    expect(() =>
      clientProof(channelKey, { ...transcript, childNonce: "zz" }),
    ).toThrow(/child nonce/);
  });

  it("encodes channel keys canonically", () => {
    const generated = newChannelKey();
    const encoded = encodeChannelKey(generated);
    expect(parseChannelKey(encoded)).toEqual(generated);
    const canonical = encodeChannelKey(channelKey);
    const alphabet =
      "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";
    // The last character carries two unused bits; setting one keeps the
    // decoded bytes but changes the encoding.
    const lastIndex = alphabet.indexOf(canonical.at(-1) ?? "");
    const nonCanonical = `${canonical.slice(0, -1)}${alphabet[lastIndex | 1]}`;
    expect(Buffer.from(nonCanonical, "base64url")).toEqual(channelKey);
    expect(parseChannelKey(nonCanonical)).toBeUndefined();
    expect(parseChannelKey(canonical.slice(1))).toBeUndefined();
    expect(parseChannelKey(42)).toBeUndefined();
  });

  it("generates identifiers that satisfy the wire patterns", () => {
    expect(newCorrelationId()).toMatch(CORRELATION_ID_PATTERN);
    expect(newCommandKey()).toMatch(COMMAND_KEY_PATTERN);
    expect(newInstanceId()).toMatch(/^[a-f0-9]{16}$/);
    expect(newNonce()).toMatch(/^[a-f0-9]{64}$/);
  });
});

describe("control channel known-answer vectors", () => {
  const vectorKey = Buffer.from(
    Array.from({ length: 32 }, (_, index) => index),
  );
  const vectorTranscript: HandshakeTranscript = {
    instance: "0123456789abcdef",
    childId: "deadbeef",
    childNonce: "a".repeat(64),
    parentNonce: "b".repeat(64),
    version: 1,
  };
  const sharedFields =
    "00000010" +
    "30313233343536373839616263646566" +
    "00000008" +
    "6465616462656566" +
    "00000020" +
    "a".repeat(64) +
    "00000020" +
    "b".repeat(64) +
    "00000004" +
    "00000001";

  it("pins the client proof input bytes and MAC", () => {
    expect(clientProofInput(vectorTranscript).toString("hex")).toBe(
      `706973612f63682f76312f636c69656e7400${sharedFields}`,
    );
    expect(clientProof(vectorKey, vectorTranscript)).toBe(
      "2f4e496e9d0b9730884846d40358295950e9f9d01dd59d48f9424d8bc67b80d2",
    );
  });

  it("pins the server proof input bytes, including maxFrame, and MAC", () => {
    expect(serverProofInput(vectorTranscript, 524_288).toString("hex")).toBe(
      `706973612f63682f76312f73657276657200${sharedFields}` +
        "0000000400080000",
    );
    expect(serverProof(vectorKey, vectorTranscript, 524_288)).toBe(
      "e11a9046ccc4960d0d4024b4a2bf0f2f08a5c5f8daf999eb31609d4499a64b9e",
    );
  });

  it("pins payload digests", () => {
    expect(
      commandPayloadDigest({
        type: "cmd",
        op: "message",
        id,
        key,
        text: "hello",
        deliverAs: "steer",
      }),
    ).toBe("6757184bdc5da313f25b303e87dd1a23935c2d9e1d8ce81b697447815e6516dd");
    expect(
      commandPayloadDigest({
        type: "cmd",
        op: "abort",
        id,
        key,
        ifTurnId: "turn-1",
      }),
    ).toBe("1aa3ed6e1866aecd6f8895cc0458da20fd51c4a619137c3343656d45b3fbfdd6");
    expect(commandPayloadDigest({ type: "cmd", op: "abort", id, key })).toBe(
      "42b622fda6c1e72bd64ff3e3f9277fad5d11c9278ccbce11b1a46e515798856a",
    );
  });
});

describe("control channel idempotency", () => {
  it("digests the delivery mode, text, and abort precondition", () => {
    const message: MessageCommand = {
      type: "cmd",
      op: "message",
      id,
      key,
      text: "hello",
      deliverAs: "steer",
    };
    const digest = commandPayloadDigest(message);
    expect(commandPayloadDigest({ ...message, id: "other-id-1" })).toBe(digest);
    expect(
      commandPayloadDigest({ ...message, deliverAs: "followUp" }),
    ).not.toBe(digest);
    expect(commandPayloadDigest({ ...message, text: "hello!" })).not.toBe(
      digest,
    );
    const abort = commandPayloadDigest({ type: "cmd", op: "abort", id, key });
    expect(
      commandPayloadDigest({
        type: "cmd",
        op: "abort",
        id,
        key,
        ifTurnId: "-",
      }),
    ).not.toBe(abort);
  });
});

describe("control channel command ledger", () => {
  function ledger(capacity?: number) {
    let now = 0;
    const instance = new CommandLedger({
      now: () => now,
      ...(capacity === undefined ? {} : { capacity }),
    });
    return {
      ledger: instance,
      advance: (ms: number) => {
        now += ms;
      },
    };
  }
  const handedOff: LedgerOutcome = { state: "handed_off", startedTurn: true };

  it("dispatches once and reports duplicates and conflicts", () => {
    const { ledger: commands } = ledger();
    expect(commands.begin(key, "d1")).toEqual({ kind: "dispatch" });
    const duplicate = commands.begin(key, "d1");
    expect(duplicate).toMatchObject({
      kind: "duplicate",
      snapshot: { state: "pending" },
    });
    expect(commands.begin(key, "d2")).toEqual({ kind: "conflict" });
    expect(commands.settle(key, handedOff)).toBe(true);
    expect(commands.begin(key, "d1")).toMatchObject({
      kind: "duplicate",
      snapshot: handedOff,
    });
    expect(commands.begin(key, "d2")).toEqual({ kind: "conflict" });
  });

  it("notifies every waiter on a deferred entry", async () => {
    const { ledger: commands } = ledger();
    commands.begin(key, "d");
    const waiters = [commands.begin(key, "d"), commands.begin(key, "d")].map(
      (result) => {
        if (result.kind !== "duplicate") throw new Error(result.kind);
        return result.settled;
      },
    );
    const failed: LedgerOutcome = { state: "failed", code: "not_ready" };
    commands.settle(key, failed);
    await expect(Promise.all(waiters)).resolves.toEqual([failed, failed]);
  });

  it("settles only pending entries", () => {
    const { ledger: commands } = ledger();
    expect(commands.settle(key, handedOff)).toBe(false);
    commands.begin(key, "d");
    expect(commands.settle(key, handedOff)).toBe(true);
    expect(commands.settle(key, { state: "failed", code: "invalid" })).toBe(
      false,
    );
    expect(commands.snapshot(key)).toEqual(handedOff);
  });

  it("expires settled entries after the TTL but never pending ones", () => {
    const { ledger: commands, advance } = ledger();
    const pendingKey = "pending-key-000000";
    commands.begin(key, "d");
    commands.begin(pendingKey, "d");
    commands.settle(key, handedOff);
    advance(10 * 60 * 1000 - 1);
    expect(commands.snapshot(key)).toEqual(handedOff);
    advance(1);
    expect(commands.snapshot(key)).toBeUndefined();
    expect(commands.begin(key, "d")).toEqual({ kind: "dispatch" });
    advance(60 * 60 * 1000);
    expect(commands.begin(pendingKey, "d").kind).toBe("duplicate");
    expect(commands.pendingKeys()).toEqual([pendingKey, key]);
  });

  it("evicts the oldest settled entry and saturates when all are pending", () => {
    const { ledger: commands, advance } = ledger(2);
    const keys = [
      "key-a-0000000000000",
      "key-b-0000000000000",
      "key-c-0000000000000",
    ];
    commands.begin(keys[0]!, "d");
    commands.begin(keys[1]!, "d");
    expect(commands.begin(keys[2]!, "d")).toEqual({ kind: "saturated" });
    commands.settle(keys[1]!, handedOff);
    commands.settle(keys[0]!, handedOff);
    advance(30_000);
    expect(commands.begin(keys[2]!, "d")).toEqual({ kind: "dispatch" });
    expect(commands.snapshot(keys[1]!)).toBeUndefined();
    expect(commands.snapshot(keys[0]!)).toEqual(handedOff);
    expect(commands.size).toBe(2);
  });

  it("never evicts an entry settled less than 30 seconds ago", () => {
    const { ledger: commands, advance } = ledger(1);
    const first = "key-a-0000000000000";
    const second = "key-b-0000000000000";
    commands.begin(first, "d");
    commands.settle(first, handedOff);
    advance(29_999);
    expect(commands.begin(second, "d")).toEqual({ kind: "saturated" });
    expect(commands.snapshot(first)).toEqual(handedOff);
    advance(1);
    expect(commands.begin(second, "d")).toEqual({ kind: "dispatch" });
    expect(commands.snapshot(first)).toBeUndefined();
  });

  it("answers retries of an unconfirmed hand-off as duplicates until expiry", async () => {
    const { ledger: commands, advance } = ledger();
    commands.begin(key, "d");
    const waiter = commands.begin(key, "d");
    if (waiter.kind !== "duplicate") throw new Error(waiter.kind);
    expect(commands.settle(key, { state: "unconfirmed" })).toBe(true);
    await expect(waiter.settled).resolves.toEqual({ state: "unconfirmed" });
    expect(commands.begin(key, "d")).toMatchObject({
      kind: "duplicate",
      snapshot: { state: "unconfirmed" },
    });
    expect(commands.begin(key, "other")).toEqual({ kind: "conflict" });
    expect(commands.summaries([key])).toEqual([{ key, state: "unconfirmed" }]);
    expect(commands.settle(key, handedOff)).toBe(false);
    advance(10 * 60 * 1000);
    expect(commands.begin(key, "d")).toEqual({ kind: "dispatch" });
  });

  it("summarizes recent outcomes for state queries", () => {
    const { ledger: commands } = ledger();
    const keys = [
      "key-a-0000000000000",
      "key-b-0000000000000",
      "key-c-0000000000000",
    ];
    commands.begin(keys[0]!, "d");
    commands.begin(keys[1]!, "d");
    commands.begin(keys[2]!, "d");
    commands.settle(keys[1]!, handedOff);
    commands.settle(keys[2]!, { state: "failed", code: "conflict" });

    expect(commands.summaries([...keys, "key-z-0000000000000"])).toEqual([
      { key: keys[0], state: "pending" },
      { key: keys[1], state: "handed_off", startedTurn: true },
      { key: keys[2], state: "failed", code: "conflict" },
      { key: "key-z-0000000000000", state: "unknown" },
    ]);
  });
});

describe("command timing", () => {
  it("keeps the child's confirmation window inside the parent's ack wait", () => {
    expect(HANDOFF_CONFIRM_TIMEOUT_MS).toBeGreaterThanOrEqual(10_000);
    expect(PARENT_ACK_TIMEOUT_MS).toBeGreaterThan(HANDOFF_CONFIRM_TIMEOUT_MS);
    expect(MAX_DEFERRED_OUTCOME_MS).toBe(
      DEFERRED_HOLD_TIMEOUT_MS + HANDOFF_CONFIRM_TIMEOUT_MS,
    );
  });
});
