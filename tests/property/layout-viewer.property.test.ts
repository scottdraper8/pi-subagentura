import fc from "fast-check";
import { describe, expect, it } from "vitest";
import {
  MAX_VIEWER_SNAPSHOT_BYTES,
  boundedViewerHead,
  boundedViewerTail,
  encodeViewerFrame,
  sanitizeViewerText,
  tailUtf8,
} from "../../src/layout-viewer-source";
import {
  stripViewerControls,
  stripViewerText,
} from "../../src/layout-viewer-script";
import { propertyParameters } from "./property-options";

const FORBIDDEN = /[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/u;

function forbidden(char: string): boolean {
  const code = char.codePointAt(0)!;
  return (
    (code <= 0x1f && code !== 0x09 && code !== 0x0a) ||
    (code >= 0x7f && code <= 0x9f)
  );
}

/** Text rich in terminal controls: C0, ESC sequences, CR, DEL, and C1. */
const hostileText = fc
  .array(
    fc.oneof(
      fc.string({ unit: "grapheme", maxLength: 8 }),
      fc
        .integer({ min: 0, max: 0x9f })
        .map((code) => String.fromCharCode(code)),
      fc.constantFrom(
        "\x1b[2J",
        "\x1b]0;title\x07",
        "\u009b31m",
        "\r\n",
        "\t",
        "\n",
        "\x7f",
        "\u0085",
      ),
    ),
    { maxLength: 64 },
  )
  .map((parts) => parts.join(""));

describe("viewer control stripping", () => {
  it("removes exactly the forbidden controls and keeps everything else in order", () => {
    fc.assert(
      fc.property(hostileText, (text) => {
        const stripped = stripViewerControls(text);
        expect(stripped).not.toMatch(FORBIDDEN);
        expect(stripped).toBe(
          Array.from(text)
            .filter((char) => !forbidden(char))
            .join(""),
        );
        expect(stripViewerControls(stripped)).toBe(stripped);
      }),
      propertyParameters(),
    );
  });

  it("never lets a control reach a frame", () => {
    fc.assert(
      fc.property(
        hostileText,
        hostileText,
        hostileText,
        (title, status, body) => {
          expect(sanitizeViewerText(body)).not.toMatch(FORBIDDEN);
          const frame = encodeViewerFrame({
            title,
            status,
            body,
            activity: "running",
          });
          expect(frame.indexOf("\n")).toBe(frame.length - 1);
          const parsed = JSON.parse(frame);
          for (const field of [parsed.title, parsed.status, parsed.body]) {
            expect(field).not.toMatch(FORBIDDEN);
          }
          expect(Buffer.byteLength(parsed.body)).toBeLessThanOrEqual(
            MAX_VIEWER_SNAPSHOT_BYTES,
          );
        },
      ),
      propertyParameters(),
    );
  });

  it("bounds tails by bytes and keeps them a suffix on a character boundary", () => {
    fc.assert(
      fc.property(
        fc.string({ unit: "grapheme", maxLength: 200 }),
        fc.nat({ max: 400 }),
        (text, maxBytes) => {
          const tail = tailUtf8(text, maxBytes);
          expect(Buffer.byteLength(tail.text)).toBeLessThanOrEqual(
            Math.max(maxBytes, tail.truncated ? 0 : Buffer.byteLength(text)),
          );
          expect(text.endsWith(tail.text)).toBe(true);
          expect(tail.truncated).toBe(Buffer.byteLength(text) > maxBytes);
        },
      ),
      propertyParameters(),
    );
  });
});

const INVISIBLE = [
  "\u200b",
  "\u200e",
  "\u200f",
  "\u202a",
  "\u202e",
  "\u2066",
  "\u2069",
  "\ufeff",
];

/** Printable text without controls, invisibles, or sequence introducers. */
const plainText = fc
  .string({ unit: "grapheme", maxLength: 12 })
  .map((text) => stripViewerText(text));

const payload = fc
  .stringMatching(/^[ -~]{0,12}$/u)
  .map((text) => text.replace(/\\/gu, ""));

/** Complete sequences with 7- and 8-bit introducers and both terminators. */
const sequence = fc.oneof(
  fc
    .stringMatching(/^[0-9;]{0,6}$/u)
    .chain((params) =>
      fc
        .constantFrom("m", "J", "H", "K", "h", "~")
        .chain((final) =>
          fc.constantFrom(`\x1b[${params}${final}`, `\u009b${params}${final}`),
        ),
    ),
  payload.chain((text) =>
    fc.constantFrom(
      `\x1b]0;${text}\x07`,
      `\x1b]8;;${text}\x1b\\`,
      `\u009d2;${text}\u009c`,
      `\x1bP${text}\x1b\\`,
      `\u0090${text}\u009c`,
      `\x1b_${text}\x07`,
      `\u009f${text}\u009c`,
      `\x1bX${text}\x1b\\`,
      `\u0098${text}\u009c`,
      `\x1b^${text}\u009c`,
      `\u009e${text}\x1b\\`,
    ),
  ),
  fc.constantFrom(
    "\x1bc",
    "\x1b(B",
    "\x1b7",
    "\x1b8",
    "\x1b=",
    "\u0085",
    "\u0007",
    "\r",
  ),
);

describe("viewer sequence stripping", () => {
  it("removes whole sequences, payload included, and keeps the text", () => {
    fc.assert(
      fc.property(
        fc.array(fc.tuple(plainText, sequence), { maxLength: 16 }),
        plainText,
        (pairs, last) => {
          const input = pairs.map(([text, seq]) => text + seq).join("") + last;
          const expected = pairs.map(([text]) => text).join("") + last;
          expect(stripViewerText(input)).toBe(expected);
        },
      ),
      propertyParameters(),
    );
  });

  it("leaves no escape, control, or invisible character in anything", () => {
    fc.assert(
      fc.property(hostileText, fc.array(sequence), (text, seqs) => {
        const stripped = stripViewerText(text + seqs.join("") + text);
        expect(stripped).not.toMatch(FORBIDDEN);
        for (const char of INVISIBLE) expect(stripped).not.toContain(char);
      }),
      propertyParameters(),
    );
  });
});

/** Secret material uses only uppercase letters and digits; filler never does. */
const secretBody = (length: number) =>
  fc.stringMatching(new RegExp(`^[A-Z0-9]{${length}}$`, "u"));

const secret = fc.oneof(
  secretBody(30).map((body) => `sk-${body}`),
  fc
    .tuple(secretBody(12), secretBody(40))
    .map(([a, b]) => `sk-ant-api03-${a}-${b}`),
  secretBody(36).map((body) => `ghp_${body}`),
  secretBody(16).map((body) => `AKIA${body}`),
  fc
    .tuple(secretBody(20), secretBody(20))
    .map(([a, b]) => `eyJ${a}.${a}${b}.${b}`),
  fc
    .array(secretBody(48), { minLength: 1, maxLength: 4 })
    .map(
      (lines) =>
        `-----BEGIN RSA PRIVATE KEY-----\n${lines.join("\n")}\n-----END RSA PRIVATE KEY-----`,
    ),
);

/** Insert invisible characters inside a secret; they must not hide it. */
const disguised = fc
  .tuple(
    secret,
    fc.array(fc.tuple(fc.nat(), fc.constantFrom(...INVISIBLE)), {
      maxLength: 3,
    }),
  )
  .map(([text, inserts]) => {
    let result = text;
    for (const [at, char] of inserts) {
      const index = at % (result.length + 1);
      result = result.slice(0, index) + char + result.slice(index);
    }
    return result;
  });

const filler = fc.stringMatching(/^[a-z]{1,9}( |\n)$/u);

/**
 * Whether any secret material shows. PEM header words are not secret: a
 * cut inside an END line can leave "RSA PRIVATE KEY-----" behind.
 */
function leaked(text: string): boolean {
  return /[A-Z0-9_]/u.test(
    text
      .replaceAll("[REDACTED]", "")
      .replace(/\b(?:BEGIN|END|RSA|PRIVATE|KEY)\b/gu, ""),
  );
}

describe("bounded redaction", () => {
  it("never shows part of a secret that straddles any cut", () => {
    fc.assert(
      fc.property(
        fc.array(filler, { maxLength: 400 }),
        disguised,
        fc.array(filler, { maxLength: 400 }),
        fc.integer({ min: 16, max: 4_000 }),
        (before, hidden, after, maxBytes) => {
          const raw = before.join("") + hidden + after.join("");
          const tail = boundedViewerTail(raw, maxBytes);
          expect(Buffer.byteLength(tail.text)).toBeLessThanOrEqual(maxBytes);
          expect(leaked(tail.text)).toBe(false);
          // A cut made by an earlier read is honored the same way.
          const read = tailUtf8(raw, maxBytes + 64);
          expect(
            leaked(boundedViewerTail(read.text, maxBytes, read.truncated).text),
          ).toBe(false);
          const head = boundedViewerHead(raw, Math.min(maxBytes, 400));
          expect(Array.from(head).length).toBeLessThanOrEqual(
            Math.min(maxBytes, 400),
          );
          expect(leaked(head)).toBe(false);
        },
      ),
      propertyParameters(),
    );
  });

  it("never shows part of a secret cut at each of its offsets", () => {
    fc.assert(
      fc.property(disguised, fc.boolean(), (hidden, readCut) => {
        const before = "some words before ".repeat(20);
        const after = " and after";
        const raw = before + hidden + after;
        const tailBytes = Buffer.byteLength(hidden + after);
        // Cut once inside every position of the secret, from either end.
        for (let inside = 1; inside < tailBytes - after.length; inside++) {
          const maxBytes = tailBytes - inside;
          const tail = readCut
            ? boundedViewerTail(tailUtf8(raw, maxBytes).text, maxBytes, true)
            : boundedViewerTail(raw, maxBytes);
          expect(leaked(tail.text)).toBe(false);
        }
        for (let inside = 1; inside < hidden.length; inside++) {
          expect(leaked(boundedViewerHead(raw, before.length + inside))).toBe(
            false,
          );
        }
      }),
      {
        ...propertyParameters(),
        numRuns: Math.min(30, propertyParameters().numRuns ?? 30),
      },
    );
  });

  it("redacts a secret straddling the real frame bound at every offset", () => {
    fc.assert(
      fc.property(
        disguised,
        fc.integer({ min: -200, max: 200 }),
        (hidden, shift) => {
          // Place the secret across the 64 KiB cut, shifted around it.
          const tailBytes = MAX_VIEWER_SNAPSHOT_BYTES - 40 + shift;
          const after = "z ".repeat(Math.max(0, Math.floor(tailBytes / 2)));
          const raw = `${"a ".repeat(40_000)}${hidden}${after}`;
          const frame = JSON.parse(
            encodeViewerFrame({
              title: "t",
              status: "s",
              body: raw,
              activity: "running",
            }),
          );
          expect(leaked(frame.body)).toBe(false);
        },
      ),
      {
        ...propertyParameters(),
        numRuns: Math.min(50, propertyParameters().numRuns ?? 50),
      },
    );
  });
});
