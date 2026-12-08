import { describe, expect, it } from "vitest";
import { shouldNotify, sanitizeOutput } from "../src/notifications";

describe("protocol-v2 completion notifications", () => {
  const completion = {
    version: 2 as const,
    eventId: "event-1",
    turnId: "turn-1",
    ts: 2,
    type: "completion" as const,
    status: "done" as const,
    outcome: "done" as const,
    source: "agent_settled" as const,
  };

  it("notifies for protocol-v2 completions, not activity events", () => {
    expect(shouldNotify(completion)).toBe(true);
    expect(
      shouldNotify({
        version: 2,
        eventId: "activity-1",
        turnId: "turn-1",
        ts: 1,
        type: "turn_started",
        status: "running",
      }),
    ).toBe(false);
  });

  it("quietens only aborted child settlement errors", () => {
    const aborted = {
      ...completion,
      status: "error" as const,
      outcome: "error" as const,
      agentStopReason: "aborted" as const,
    };
    expect(shouldNotify(aborted)).toBe(false);
    expect(shouldNotify({ ...aborted, agentStopReason: "error" })).toBe(true);
    expect(shouldNotify({ ...aborted, agentStopReason: undefined })).toBe(true);
    expect(
      shouldNotify({
        ...aborted,
        source: "parent",
      }),
    ).toBe(true);
    expect(
      shouldNotify({
        ...aborted,
        source: "explicit",
      }),
    ).toBe(true);
  });

  it("redacts credential-like strings", () => {
    expect(sanitizeOutput(`token sk-${"a".repeat(24)}`)).toBe(
      "token [REDACTED]",
    );
  });

  it("redacts hyphenated Anthropic keys whole", () => {
    const key = `sk-ant-api03-${"A1b2_C3d4-".repeat(8)}xyz`;
    expect(sanitizeOutput(`key=${key} next`)).toBe("key=[REDACTED] next");
    expect(sanitizeOutput(`sk-ant-${"a".repeat(24)}`)).toBe("[REDACTED]");
    // Too short to be a key.
    expect(sanitizeOutput("sk-ant-api03-short")).toBe("sk-ant-api03-short");
  });

  it("redacts a whole PEM private key block, not just its header", () => {
    const block = [
      "-----BEGIN RSA PRIVATE KEY-----",
      "MIIEowIBAAKCAQEAuL0mXz5Yb9",
      "c2VjcmV0LWtleS1tYXRlcmlhbA==",
      "-----END RSA PRIVATE KEY-----",
    ].join("\n");
    expect(sanitizeOutput(`before\n${block}\nafter`)).toBe(
      "before\n[REDACTED]\nafter",
    );
    const two = `${block}\nmiddle\n${block.replaceAll("RSA ", "")}`;
    expect(sanitizeOutput(two)).toBe("[REDACTED]\nmiddle\n[REDACTED]");
    // Without an END line the header alone is redacted, as before.
    expect(sanitizeOutput("-----BEGIN PRIVATE KEY-----\nbody")).toBe(
      "[REDACTED]\nbody",
    );
  });
});

describe("PEM redaction cost", () => {
  it("stays linear for many repeated headers without END lines", () => {
    const header = "-----BEGIN RSA PRIVATE KEY-----\n";
    const text = header.repeat(Math.ceil(1_048_576 / header.length));
    const started = performance.now();
    const sanitized = sanitizeOutput(text);
    const elapsed = performance.now() - started;
    expect(sanitized).toBe("[REDACTED]\n".repeat(text.length / header.length));
    // Loose bound: the old lazy body scan took seconds on this input.
    expect(elapsed).toBeLessThan(250);
  });

  it("joins an END line only within the bounded window", () => {
    const header = "-----BEGIN PRIVATE KEY-----";
    const footer = "-----END PRIVATE KEY-----";
    expect(sanitizeOutput(`${header}\n${"a".repeat(16_383)}${footer}`)).toBe(
      "[REDACTED]",
    );
    expect(sanitizeOutput(`${header}\n${"a".repeat(16_384)}${footer}!`)).toBe(
      `[REDACTED]\n${"a".repeat(16_384)}${footer}!`,
    );
    // A block runs to the first END line, a nested header included.
    expect(sanitizeOutput(`${header}\nx\n${header}\ny\n${footer}\nz`)).toBe(
      "[REDACTED]\nz",
    );
    // A footer fused onto the header does not close the block.
    expect(sanitizeOutput(`${header}END PRIVATE KEY-----\nbody`)).toBe(
      "[REDACTED]END PRIVATE KEY-----\nbody",
    );
  });
});
