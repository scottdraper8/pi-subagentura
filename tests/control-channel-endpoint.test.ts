import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { spawn, spawnSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { createConnection, createServer } from "node:net";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { markCompletionHumanInput } from "../src/completion-coordinator";
import {
  acquireRuntimeChildArtifactOwnership,
  CHILD_ARTIFACT_BOOTSTRAP_ENV,
  resetRuntimeChildArtifactOwnershipForTests,
  writeChildArtifactBootstrap,
  type ChildArtifactOwnership,
} from "../src/child-artifact-ownership";
import {
  BellCoalescer,
  ControlEndpointCore,
  registerChildControlEndpoint,
  resetControlChannelEndpointForTests,
  ringChildControlBell,
  sweepStaleControlSockets,
  type ChildControlEndpointOptions,
  type EndpointOpenResult,
} from "../src/control-channel-endpoint";
import {
  clientProof,
  CommandLedger,
  newChannelKey,
  newCommandKey,
  newCorrelationId,
  newNonce,
  POST_AUTH_MAX_FRAME_BYTES,
  verifyServerProof,
} from "../src/control-channel-protocol";
import {
  channelDescriptorPath,
  readChannelDescriptor,
} from "../src/control-channel-paths";
import {
  connectClient,
  connectRaw,
  message,
  TestClient,
} from "./helpers/control-channel-test-client";
import { importFresh } from "./test-utils";

vi.mock("../src/completion-coordinator", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/completion-coordinator")>()),
  markCompletionHumanInput: vi.fn(),
}));

const CHILD_ID = "0123456789abcdef";
const uid = process.getuid!();

// ── Fake Pi ─────────────────────────────────────────────────────────────

interface FakeSession {
  idle: boolean;
  /** Whether Pi runs the input handlers after sendUserMessage. */
  confirms: boolean;
  throws: boolean;
}

function createFakePi(session: FakeSession) {
  const handlers = new Map<string, Function[]>();
  const ctx = {
    isIdle: () => session.idle,
    hasPendingMessages: () => false,
    abort: vi.fn(),
  };
  const emit = (name: string, event: Record<string, unknown> = {}) => {
    let result: unknown;
    for (const handler of handlers.get(name) ?? []) {
      result = handler({ type: name, ...event }, ctx);
    }
    return result;
  };
  // Like Pi's prompt(): input handlers see the streaming state at call time,
  // and an idle prompt starts a run (before_agent_start) only afterwards.
  const sendUserMessage = vi.fn(
    (text: string, options: { deliverAs: string }) => {
      if (session.throws) throw new Error("runtime is stale");
      if (!session.confirms) return;
      queueMicrotask(() => {
        const startsRun = session.idle;
        const streamingBehavior = startsRun ? undefined : options.deliverAs;
        emit("input", { source: "extension", text, streamingBehavior });
        if (!startsRun) return;
        // Pi awaits its auth check before marking the run active.
        setImmediate(() => {
          session.idle = false;
          emit("before_agent_start");
        });
      });
    },
  );
  const pi = {
    on: vi.fn((name: string, handler: Function) => {
      handlers.set(name, [...(handlers.get(name) ?? []), handler]);
    }),
    sendUserMessage,
  };
  return { pi, ctx, emit, sendUserMessage, handlers };
}

// ── Fixture ─────────────────────────────────────────────────────────────

let root: string;
let runtimeDir: string;
let artifactDir: string;
let ownership: ChildArtifactOwnership;
let key: Buffer;
const clients: TestClient[] = [];

function issueOwnership(withKey: boolean): void {
  key = newChannelKey();
  process.env.ARTIFACT_DIR = artifactDir;
  process.env[CHILD_ARTIFACT_BOOTSTRAP_ENV] = writeChildArtifactBootstrap(
    artifactDir,
    withKey ? { channelKey: key } : {},
  );
  const acquired = acquireRuntimeChildArtifactOwnership();
  if (!acquired) throw new Error("ownership was not acquired");
  ownership = acquired;
}

function scope() {
  return { id: 1, generation: 1, lifecycle: "started" } as any;
}

async function startEndpoint(
  session: FakeSession = { idle: true, confirms: true, throws: false },
  options: ChildControlEndpointOptions = {},
) {
  const fake = createFakePi(session);
  const result = await registerChildControlEndpoint(
    fake.pi as any,
    ownership,
    scope(),
    { runtimeDir, confirmTimeoutMs: 100, ...options },
  );
  if (!result.ok) throw new Error(result.reason);
  fake.emit("session_start", { reason: "startup" });
  return { ...fake, result };
}

async function client(socketPath: string) {
  const connected = await connectClient(socketPath, key);
  clients.push(connected.client);
  return connected.client;
}

beforeEach(() => {
  // Short paths keep the socket within the 100-byte sun_path budget.
  root = realpathSync(mkdtempSync("/tmp/pisa-ep-"));
  runtimeDir = join(root, "run");
  mkdirSync(runtimeDir, { mode: 0o700 });
  artifactDir = join(root, "artifacts", CHILD_ID);
  resetRuntimeChildArtifactOwnershipForTests();
  issueOwnership(true);
  vi.mocked(markCompletionHumanInput).mockClear();
});

afterEach(() => {
  for (const connected of clients.splice(0)) connected.close();
  resetControlChannelEndpointForTests();
  delete process.env.ARTIFACT_DIR;
  delete process.env[CHILD_ARTIFACT_BOOTSTRAP_ENV];
  resetRuntimeChildArtifactOwnershipForTests();
  vi.useRealTimers();
  rmSync(root, { recursive: true, force: true });
});

// ── Gating and lifecycle ────────────────────────────────────────────────

describe("child control endpoint gating", () => {
  it("opens nothing and registers no hooks without a bootstrap key", async () => {
    resetRuntimeChildArtifactOwnershipForTests();
    issueOwnership(false);
    const fake = createFakePi({ idle: true, confirms: true, throws: false });

    const result = await registerChildControlEndpoint(
      fake.pi as any,
      ownership,
      scope(),
      { runtimeDir },
    );

    expect(result).toEqual({ ok: false, reason: "no_key" });
    expect(fake.pi.on).not.toHaveBeenCalled();
    expect(existsSync(channelDescriptorPath(artifactDir))).toBe(false);
  });

  it("refuses a runtime directory that is not private", async () => {
    const shared = join(root, "shared");
    mkdirSync(shared, { mode: 0o755 });
    const fake = createFakePi({ idle: true, confirms: true, throws: false });

    await expect(
      registerChildControlEndpoint(fake.pi as any, ownership, scope(), {
        runtimeDir: shared,
      }),
    ).resolves.toEqual({ ok: false, reason: "unavailable" });
  });

  it("publishes the descriptor only after session_start", async () => {
    const fake = createFakePi({ idle: true, confirms: true, throws: false });
    const result = await registerChildControlEndpoint(
      fake.pi as any,
      ownership,
      scope(),
      { runtimeDir },
    );
    if (!result.ok) throw new Error(result.reason);
    expect(existsSync(channelDescriptorPath(artifactDir))).toBe(false);

    fake.emit("session_start", { reason: "startup" });

    expect(readChannelDescriptor(artifactDir, uid)).toEqual({
      ok: true,
      descriptor: {
        schemaVersion: 1,
        socketPath: result.socketPath,
        instanceId: result.instanceId,
        childId: CHILD_ID,
        pid: process.pid,
        protocol: { min: 1, max: 1 },
      },
    });
    expect(statSync(result.socketPath).mode & 0o777).toBe(0o600);
    expect(result.socketPath.startsWith(runtimeDir)).toBe(true);
  });

  it("removes the descriptor and socket and says bye on quit", async () => {
    const { emit, result } = await startEndpoint();
    if (!result.ok) throw new Error("not listening");
    const connected = await client(result.socketPath);

    emit("session_shutdown", { reason: "quit" });

    await expect(connected.next("bye")).resolves.toEqual({
      type: "bye",
      reason: "shutdown",
    });
    expect(existsSync(channelDescriptorPath(artifactDir))).toBe(false);
    expect(existsSync(result.socketPath)).toBe(false);
  });

  it("sends pending waiters their final replies before the bye", async () => {
    const { emit, result } = await startEndpoint(
      { idle: true, confirms: false, throws: false },
      { confirmTimeoutMs: 60_000 },
    );
    if (!result.ok) throw new Error("not listening");
    const connected = await client(result.socketPath);
    const inFlight = message("in flight");
    const queued = message("queued");
    connected.send(inFlight);
    connected.send(queued);
    await connected.next("ack", (ack) => ack.id === queued.id);
    const duplicate = { ...inFlight, id: newCorrelationId() };
    connected.send(duplicate);
    await new Promise((resolveWait) => setTimeout(resolveWait, 50));

    emit("session_shutdown", { reason: "quit" });

    await expect(
      connected.next("ack", (ack) => ack.id === inFlight.id),
    ).resolves.toMatchObject({ status: "unconfirmed" });
    await expect(
      connected.next("ack", (ack) => ack.id === duplicate.id),
    ).resolves.toMatchObject({ status: "unconfirmed" });
    await expect(connected.next("nack")).resolves.toMatchObject({
      id: queued.id,
      code: "not_ready",
    });
    await expect(connected.next("bye")).resolves.toMatchObject({
      reason: "shutdown",
    });
  });

  it("answers not_ready between a reload shutdown and the next start", async () => {
    const { emit, result } = await startEndpoint();
    if (!result.ok) throw new Error("not listening");
    const connected = await client(result.socketPath);

    emit("session_shutdown", { reason: "reload" });
    const command = message("hello");
    connected.send(command);

    await expect(connected.next("nack")).resolves.toMatchObject({
      id: command.id,
      code: "not_ready",
    });
    expect(existsSync(result.socketPath)).toBe(true);
  });
});

// ── Handshake ───────────────────────────────────────────────────────────

describe("child control endpoint handshake", () => {
  it("authenticates the parent and proves the key back", async () => {
    const { result } = await startEndpoint();
    if (!result.ok) throw new Error("not listening");
    writeFileSync(join(artifactDir, "events.ndjson"), "{}\n");

    const raw = await connectRaw(result.socketPath);
    clients.push(raw);
    const hello = await raw.next("hello");
    expect(hello).toMatchObject({
      v: { min: 1, max: 1 },
      instance: result.instanceId,
      childId: CHILD_ID,
    });
    const transcript = {
      instance: hello.instance,
      childId: hello.childId,
      childNonce: hello.nonce,
      parentNonce: newNonce(),
      version: 1,
    };
    raw.send({
      type: "auth",
      v: 1,
      nonce: transcript.parentNonce,
      mac: clientProof(key, transcript),
    });
    const welcome = await raw.next("welcome");
    expect(welcome).toMatchObject({
      maxFrame: POST_AUTH_MAX_FRAME_BYTES,
      eventsSize: 3,
    });
    expect(
      verifyServerProof(key, transcript, welcome.maxFrame, welcome.mac),
    ).toBe(true);
  });

  it("rejects an unsupported version and a parent that proves another key", async () => {
    const { result } = await startEndpoint();
    if (!result.ok) throw new Error("not listening");
    const wrongKey = newChannelKey();

    // An unsupported version is refused before the MAC is checked.
    const { client: future } = await connectClient(result.socketPath, key, 2);
    clients.push(future);
    await expect(future.next("bye")).resolves.toMatchObject({
      reason: "version_mismatch",
    });

    const raw = await connectRaw(result.socketPath);
    clients.push(raw);
    const hello = await raw.next("hello");
    const transcript = {
      instance: hello.instance,
      childId: hello.childId,
      childNonce: hello.nonce,
      parentNonce: newNonce(),
      version: 1,
    };
    raw.send({
      type: "auth",
      v: 1,
      nonce: transcript.parentNonce,
      mac: clientProof(wrongKey, transcript),
    });
    await expect(raw.next("bye")).resolves.toMatchObject({
      reason: "auth_failed",
    });
    expect(raw.frames.some((frame) => frame.type === "welcome")).toBe(false);
    await raw.waitClosed();
  });

  it("rejects commands, oversized frames, and silence before auth", async () => {
    const { result } = await startEndpoint(undefined, {
      handshakeTimeoutMs: 100,
    });
    if (!result.ok) throw new Error("not listening");

    const early = await connectRaw(result.socketPath);
    clients.push(early);
    await early.next("hello");
    early.send({ type: "ping", id: newCorrelationId() });
    await expect(early.next("bye")).resolves.toMatchObject({
      reason: "invalid_frame",
    });

    const large = await connectRaw(result.socketPath);
    clients.push(large);
    await large.next("hello");
    large.writeRaw("x".repeat(2048));
    await expect(large.next("bye")).resolves.toMatchObject({
      reason: "frame_too_large",
    });

    const future = await connectRaw(result.socketPath);
    clients.push(future);
    await future.next("hello");
    future.writeRaw(`${JSON.stringify({ type: "future_frame" })}\n`);
    await expect(future.next("bye")).resolves.toMatchObject({
      reason: "invalid_frame",
    });

    const silent = await connectRaw(result.socketPath);
    clients.push(silent);
    await silent.next("hello");
    await expect(silent.next("bye")).resolves.toMatchObject({
      reason: "handshake_timeout",
    });
  });

  it("frees a handshake slot as soon as the connection is told bye", async () => {
    const { result } = await startEndpoint();
    if (!result.ok) throw new Error("not listening");
    for (let index = 0; index < 8; index++) {
      // Half-open peers keep the socket alive after the child's bye.
      const socket = createConnection({
        path: result.socketPath,
        allowHalfOpen: true,
      });
      const rejected = new TestClient(socket);
      clients.push(rejected);
      await rejected.next("hello");
      rejected.send({ type: "ping", id: newCorrelationId() });
      await rejected.next("bye");
    }

    const next = await connectRaw(result.socketPath);
    clients.push(next);

    await expect(next.next("hello")).resolves.toMatchObject({
      childId: CHILD_ID,
    });
  });

  it("refuses connections beyond the unauthenticated limit", async () => {
    const { result } = await startEndpoint();
    if (!result.ok) throw new Error("not listening");
    for (let index = 0; index < 8; index++) {
      const pending = await connectRaw(result.socketPath);
      clients.push(pending);
      await pending.next("hello");
    }

    const extra = await connectRaw(result.socketPath);
    clients.push(extra);

    await expect(extra.next("bye")).resolves.toMatchObject({
      reason: "saturated",
    });
  });
});

// ── Commands ────────────────────────────────────────────────────────────

describe("child control endpoint commands", () => {
  it("acks a hand-off only after Pi's input handler sees it", async () => {
    const session = { idle: true, confirms: true, throws: false };
    const { result, sendUserMessage } = await startEndpoint(session);
    if (!result.ok) throw new Error("not listening");
    const connected = await client(result.socketPath);

    const idle = message("/literal text", "followUp");
    connected.send(idle);
    await expect(connected.next("ack")).resolves.toEqual({
      type: "ack",
      id: idle.id,
      key: idle.key,
      status: "accepted",
      startedTurn: true,
    });
    expect(sendUserMessage).toHaveBeenCalledWith("/literal text", {
      deliverAs: "followUp",
      expandPromptTemplates: false,
    });
    expect(markCompletionHumanInput).toHaveBeenCalledTimes(1);

    session.idle = false;
    const steer = message("steer this");
    connected.send(steer);
    await expect(connected.next("ack")).resolves.toMatchObject({
      key: steer.key,
      status: "accepted",
      startedTurn: false,
    });
  });

  it("ignores extension input that no channel command produced", async () => {
    const session = { idle: true, confirms: false, throws: false };
    const { result, emit } = await startEndpoint(session, {
      confirmTimeoutMs: 1_000,
    });
    if (!result.ok) throw new Error("not listening");
    const connected = await client(result.socketPath);
    const command = message("wanted");
    connected.send(command);
    await new Promise((resolveWait) => setTimeout(resolveWait, 50));

    emit("input", { source: "interactive", text: "wanted" });
    emit("input", { source: "extension", text: "other" });
    expect(connected.frames.some((frame) => frame.type === "ack")).toBe(false);
    emit("input", { source: "extension", text: "wanted" });

    await expect(connected.next("ack")).resolves.toMatchObject({
      key: command.key,
      status: "accepted",
    });
  });

  it("answers retries as duplicates and a changed payload as a conflict", async () => {
    const { result, sendUserMessage } = await startEndpoint();
    if (!result.ok) throw new Error("not listening");
    const connected = await client(result.socketPath);
    const first = message("once");
    connected.send(first);
    await connected.next("ack", (ack) => ack.id === first.id);

    const retry = { ...first, id: newCorrelationId() };
    connected.send(retry);
    await expect(
      connected.next("ack", (ack) => ack.id === retry.id),
    ).resolves.toMatchObject({ status: "duplicate", startedTurn: true });

    const changed = { ...first, id: newCorrelationId(), text: "twice" };
    connected.send(changed);
    await expect(connected.next("nack")).resolves.toMatchObject({
      id: changed.id,
      key: first.key,
      code: "conflict",
      applied: false,
    });
    expect(sendUserMessage).toHaveBeenCalledTimes(1);
  });

  it("sends every waiter on a pending key the same final answer", async () => {
    const { result, sendUserMessage } = await startEndpoint();
    if (!result.ok) throw new Error("not listening");
    const first = await client(result.socketPath);
    const second = await client(result.socketPath);
    const command = message("shared");

    first.send(command);
    second.send({ ...command, id: newCorrelationId() });

    await expect(first.next("ack")).resolves.toMatchObject({
      status: "accepted",
    });
    await expect(second.next("ack")).resolves.toMatchObject({
      status: expect.stringMatching(/^(accepted|duplicate)$/),
    });
    expect(sendUserMessage).toHaveBeenCalledTimes(1);
  });

  it("nacks not_ready when Pi throws synchronously", async () => {
    const { result } = await startEndpoint({
      idle: true,
      confirms: true,
      throws: true,
    });
    if (!result.ok) throw new Error("not listening");
    const connected = await client(result.socketPath);
    const command = message("rejected");

    connected.send(command);
    await expect(connected.next("nack")).resolves.toMatchObject({
      key: command.key,
      code: "not_ready",
      applied: false,
    });

    connected.send({
      type: "cmd",
      op: "state",
      id: newCorrelationId(),
      keys: [command.key],
    });
    await expect(connected.next("state")).resolves.toMatchObject({
      commands: [{ key: command.key, state: "failed", code: "not_ready" }],
    });
  });

  it("acks an unobserved hand-off as unconfirmed and never resends it", async () => {
    const { result, sendUserMessage } = await startEndpoint({
      idle: true,
      confirms: false,
      throws: false,
    });
    if (!result.ok) throw new Error("not listening");
    const first = await client(result.socketPath);
    const second = await client(result.socketPath);
    const command = message("lost");
    first.send(command);
    const waiting = { ...command, id: newCorrelationId() };
    second.send(waiting);

    // Every waiter learns the outcome at the confirmation timeout.
    await expect(first.next("ack")).resolves.toEqual({
      type: "ack",
      id: command.id,
      key: command.key,
      status: "unconfirmed",
    });
    await expect(second.next("ack")).resolves.toMatchObject({
      id: waiting.id,
      status: "unconfirmed",
    });

    const retry = { ...command, id: newCorrelationId() };
    first.send(retry);
    await expect(first.next("ack")).resolves.toMatchObject({
      id: retry.id,
      status: "unconfirmed",
    });
    first.send({
      type: "cmd",
      op: "state",
      id: newCorrelationId(),
      keys: [command.key],
    });
    await expect(first.next("state")).resolves.toMatchObject({
      commands: [{ key: command.key, state: "unconfirmed" }],
    });
    expect(sendUserMessage).toHaveBeenCalledTimes(1);
  });

  it("fails a deferred message whose hold expires before its hand-off", async () => {
    const { result, emit, sendUserMessage } = await startEndpoint(undefined, {
      deferredHoldMs: 100,
    });
    if (!result.ok) throw new Error("not listening");
    const connected = await client(result.socketPath);
    emit("session_before_compact", { signal: new AbortController().signal });
    const command = message("held too long");

    connected.send(command);

    await expect(connected.next("ack")).resolves.toMatchObject({
      status: "deferred",
    });
    await expect(connected.next("nack")).resolves.toMatchObject({
      id: command.id,
      code: "not_ready",
      applied: false,
    });
    emit("session_compact");
    await new Promise((resolveWait) => setTimeout(resolveWait, 20));
    expect(sendUserMessage).not.toHaveBeenCalled();
  });

  it("holds messages during compaction, then hands them off in order", async () => {
    const { result, emit, sendUserMessage } = await startEndpoint();
    if (!result.ok) throw new Error("not listening");
    const connected = await client(result.socketPath);

    emit("session_before_compact", { signal: new AbortController().signal });
    const first = message("first");
    const second = message("second");
    connected.send(first);
    connected.send(second);
    await expect(
      connected.next("ack", (ack) => ack.id === first.id),
    ).resolves.toMatchObject({ status: "deferred" });
    await connected.next("ack", (ack) => ack.id === second.id);
    const retry = { ...first, id: newCorrelationId() };
    connected.send(retry);
    await expect(
      connected.next("ack", (ack) => ack.id === retry.id),
    ).resolves.toMatchObject({ status: "deferred" });

    connected.send({ type: "cmd", op: "state", id: newCorrelationId() });
    await expect(connected.next("state")).resolves.toMatchObject({
      compacting: true,
    });
    expect(sendUserMessage).not.toHaveBeenCalled();

    emit("session_compact");

    // The first message starts a run; the second is queued into it.
    for (const [id, startedTurn] of [
      [first.id, true],
      [second.id, false],
      [retry.id, true],
    ] as const) {
      await expect(
        connected.next("ack", (ack) => ack.id === id),
      ).resolves.toMatchObject({ status: "accepted", startedTurn });
    }
    expect(sendUserMessage.mock.calls.map(([text]) => text)).toEqual([
      "first",
      "second",
    ]);
  });

  it("hands off one message at a time so only the first starts a run", async () => {
    const session = { idle: true, confirms: true, throws: false };
    const { result, sendUserMessage } = await startEndpoint(session);
    if (!result.ok) throw new Error("not listening");
    const connected = await client(result.socketPath);
    const commands = [
      message("one"),
      message("two", "followUp"),
      message("three"),
    ];
    for (const command of commands) connected.send(command);

    const acks = [];
    for (const command of commands) {
      acks.push(
        await connected.next(
          "ack",
          (ack) => ack.id === command.id && ack.status !== "deferred",
        ),
      );
    }
    expect(acks.map((ack) => ack.startedTurn)).toEqual([true, false, false]);
    expect(sendUserMessage.mock.calls.map(([text]) => text)).toEqual([
      "one",
      "two",
      "three",
    ]);
    expect(sendUserMessage).toHaveBeenNthCalledWith(2, "two", {
      deliverAs: "followUp",
      expandPromptTemplates: false,
    });
  });

  it("aborts only the expected turn and clears held messages", async () => {
    const session = { idle: false, confirms: true, throws: false };
    const { result, emit, ctx } = await startEndpoint(session);
    if (!result.ok) throw new Error("not listening");
    writeFileSync(
      join(artifactDir, "active-turn.json"),
      JSON.stringify({ turnId: "user-7", startedAt: 1, started: true }),
    );
    const connected = await client(result.socketPath);

    const wrong = {
      type: "cmd" as const,
      op: "abort" as const,
      id: newCorrelationId(),
      key: newCommandKey(),
      ifTurnId: "user-6",
    };
    connected.send(wrong);
    await expect(connected.next("nack")).resolves.toMatchObject({
      id: wrong.id,
      code: "precondition_failed",
    });
    expect(ctx.abort).not.toHaveBeenCalled();

    emit("session_before_compact", { signal: new AbortController().signal });
    const held = message("held");
    connected.send(held);
    await connected.next("ack", (ack) => ack.id === held.id);

    const right = {
      ...wrong,
      id: newCorrelationId(),
      key: newCommandKey(),
      ifTurnId: "user-7",
    };
    connected.send(right);
    await expect(
      connected.next("ack", (ack) => ack.id === right.id),
    ).resolves.toMatchObject({ status: "accepted", startedTurn: false });
    await expect(connected.next("nack")).resolves.toMatchObject({
      id: held.id,
      code: "aborted",
    });
    expect(ctx.abort).toHaveBeenCalledTimes(1);
  });

  it("reports state, ping, and invalid commands", async () => {
    const session = { idle: false, confirms: true, throws: false };
    const { result } = await startEndpoint(session);
    if (!result.ok) throw new Error("not listening");
    writeFileSync(
      join(artifactDir, "active-turn.json"),
      JSON.stringify({ turnId: "user-1", startedAt: 1, started: true }),
    );
    writeFileSync(join(artifactDir, "events.ndjson"), "{}\n{}\n");
    const connected = await client(result.socketPath);
    const unknownKey = newCommandKey();

    const state = {
      type: "cmd" as const,
      op: "state" as const,
      id: newCorrelationId(),
      keys: [unknownKey],
    };
    connected.send(state);
    await expect(connected.next("state")).resolves.toEqual({
      type: "state",
      id: state.id,
      sessionLive: true,
      isIdle: false,
      hasPendingMessages: false,
      compacting: false,
      activeTurnId: "user-1",
      eventsSize: 6,
      commands: [{ key: unknownKey, state: "unknown" }],
    });

    const ping = { type: "ping" as const, id: newCorrelationId() };
    connected.send(ping);
    await expect(connected.next("pong")).resolves.toEqual({
      type: "pong",
      id: ping.id,
    });

    connected.writeRaw(`${JSON.stringify({ type: "future_frame" })}\n`);
    const invalidId = newCorrelationId();
    connected.writeRaw(
      `${JSON.stringify({ type: "cmd", op: "message", id: invalidId, key: newCommandKey(), text: "x", deliverAs: "now" })}\n`,
    );
    await expect(connected.next("nack")).resolves.toMatchObject({
      id: invalidId,
      code: "invalid",
    });
    const unsupported = newCorrelationId();
    connected.writeRaw(
      `${JSON.stringify({ type: "cmd", op: "prompt", id: unsupported })}\n`,
    );
    await expect(connected.next("nack")).resolves.toMatchObject({
      id: unsupported,
      code: "unsupported_op",
    });
    expect(connected.closed).toBe(false);
  });
});

describe("child control endpoint limits", () => {
  it("refuses a ninth authenticated parent", async () => {
    const { result } = await startEndpoint();
    if (!result.ok) throw new Error("not listening");
    for (let index = 0; index < 8; index++) await client(result.socketPath);

    const raw = await connectRaw(result.socketPath);
    clients.push(raw);
    const hello = await raw.next("hello");
    const transcript = {
      instance: hello.instance,
      childId: hello.childId,
      childNonce: hello.nonce,
      parentNonce: newNonce(),
      version: 1,
    };
    raw.send({
      type: "auth",
      v: 1,
      nonce: transcript.parentNonce,
      mac: clientProof(key, transcript),
    });

    await expect(raw.next("bye")).resolves.toMatchObject({
      reason: "saturated",
    });
    expect(raw.frames.some((frame) => frame.type === "welcome")).toBe(false);
  });

  it("refuses a message when the hand-off queue is full", async () => {
    const { result, emit } = await startEndpoint();
    if (!result.ok) throw new Error("not listening");
    const connected = await client(result.socketPath);
    emit("session_before_compact", { signal: new AbortController().signal });
    for (let index = 0; index < 16; index++) {
      const queued = message(`queued ${index}`);
      connected.send(queued);
      await expect(
        connected.next("ack", (ack) => ack.id === queued.id),
      ).resolves.toMatchObject({ status: "deferred" });
    }

    const overflow = message("overflow");
    connected.send(overflow);

    await expect(connected.next("nack")).resolves.toMatchObject({
      id: overflow.id,
      code: "not_ready",
    });
    connected.send({
      type: "cmd",
      op: "state",
      id: newCorrelationId(),
      keys: [overflow.key],
    });
    // Refused before the ledger, so a later retry can still dispatch.
    await expect(connected.next("state")).resolves.toMatchObject({
      commands: [{ key: overflow.key, state: "unknown" }],
    });
  });

  it("nacks not_ready when the ledger is saturated", async () => {
    const { result, sendUserMessage } = await startEndpoint(undefined, {
      ledgerCapacity: 1,
    });
    if (!result.ok) throw new Error("not listening");
    const connected = await client(result.socketPath);
    const first = message("fills the ledger");
    connected.send(first);
    await connected.next("ack", (ack) => ack.id === first.id);

    const second = message("no room");
    connected.send(second);

    await expect(connected.next("nack")).resolves.toMatchObject({
      id: second.id,
      key: second.key,
      code: "not_ready",
    });
    expect(sendUserMessage).toHaveBeenCalledTimes(1);
  });

  it("closes an authenticated parent that sends an oversized frame", async () => {
    const { result } = await startEndpoint();
    if (!result.ok) throw new Error("not listening");
    const connected = await client(result.socketPath);

    connected.writeRaw(Buffer.alloc(POST_AUTH_MAX_FRAME_BYTES + 1, 0x61));

    await expect(connected.next("bye")).resolves.toMatchObject({
      reason: "frame_too_large",
    });
    await connected.waitClosed();
  });
});

describe("child control endpoint process lifetime", () => {
  const repoRoot = fileURLToPath(new URL("..", import.meta.url));
  const fixture = join(
    repoRoot,
    "tests/fixtures/control-channel-endpoint-child.mjs",
  );
  const jitiLoader = join(
    repoRoot,
    "node_modules/@earendil-works/pi-coding-agent/dist/core/extensions/jiti-loader.js",
  );

  async function spawnEndpointChild(confirmTimeoutMs: number) {
    // A fresh directory: this process already claimed the shared fixture.
    const childArtifactDir = join(root, "artifacts", "fedcba9876543210");
    const childKey = newChannelKey();
    const bootstrap = writeChildArtifactBootstrap(childArtifactDir, {
      channelKey: childKey,
    });
    const child = spawn(
      process.execPath,
      [
        fixture,
        jitiLoader,
        repoRoot,
        childArtifactDir,
        runtimeDir,
        bootstrap,
        String(confirmTimeoutMs),
      ],
      { stdio: ["pipe", "pipe", "inherit"] },
    );
    const exited = new Promise<{ code: number | null; at: number }>(
      (resolveExit) =>
        child.once("exit", (code) => resolveExit({ code, at: Date.now() })),
    );
    let output = "";
    const result = await new Promise<EndpointOpenResult>(
      (resolveResult, rejectResult) => {
        child.stdout.setEncoding("utf8").on("data", (chunk: string) => {
          output += chunk;
          const line = output.split("\n")[0];
          if (output.includes("\n")) resolveResult(JSON.parse(line!));
        });
        child.once("exit", () => rejectResult(new Error("child exited early")));
      },
    );
    if (!result.ok) throw new Error(result.reason);
    const deadline = setTimeout(() => child.kill("SIGKILL"), 20_000);
    deadline.unref();
    return { child, exited, result, childKey, childArtifactDir };
  }

  async function authenticate(socketPath: string, childKey: Buffer) {
    const connected = await connectClient(socketPath, childKey);
    clients.push(connected.client);
    return connected.client;
  }

  it("exits on its own while an authenticated parent stays connected", async () => {
    const spawned = await spawnEndpointChild(10_000);
    const connected = await authenticate(
      spawned.result.socketPath,
      spawned.childKey,
    );

    // Release the stand-in for Pi; the idle connection must not hold the child.
    spawned.child.stdin!.end();
    const { code } = await spawned.exited;

    expect(code).toBe(0);
    await connected.waitClosed();
    expect(existsSync(channelDescriptorPath(spawned.childArtifactDir))).toBe(
      false,
    );
    expect(existsSync(spawned.result.socketPath)).toBe(false);
  }, 30_000);

  it("stays alive until an outstanding command is answered", async () => {
    const spawned = await spawnEndpointChild(1_500);
    const connected = await authenticate(
      spawned.result.socketPath,
      spawned.childKey,
    );
    const sentAt = Date.now();
    const command = message("outstanding");

    connected.send(command);
    // Let the command arrive, then release the stand-in for Pi: only the
    // outstanding command may keep the child alive now.
    await new Promise((resolveWait) => setTimeout(resolveWait, 100));
    spawned.child.stdin!.end();

    await expect(
      connected.next("ack", () => true, 10_000),
    ).resolves.toMatchObject({ id: command.id, status: "unconfirmed" });
    const { code, at } = await spawned.exited;
    expect(code).toBe(0);
    expect(at - sentAt).toBeGreaterThanOrEqual(1_400);
  }, 30_000);
});

describe("child control endpoint key handling", () => {
  it("wipes its key copy when it closes", async () => {
    const coreKey = newChannelKey();
    const core = new ControlEndpointCore({
      artifactDir,
      childId: CHILD_ID,
      key: coreKey,
      runtimeDir,
      uid,
      wireGeneration: 1,
      instanceId: "0123456789abcdef",
      ledger: new CommandLedger({ now: Date.now }),
      now: Date.now,
      handshakeTimeoutMs: 1_000,
      confirmTimeoutMs: 1_000,
      deferredHoldMs: 1_000,
    });
    await core.ready;

    core.close();

    expect(coreKey.equals(Buffer.alloc(32))).toBe(true);
  });
});

describe("child control endpoint fault isolation", () => {
  it("drops only the client whose frame triggered an internal error", async () => {
    const { result } = await startEndpoint();
    if (!result.ok) throw new Error("not listening");
    const faulty = await client(result.socketPath);
    const healthy = await client(result.socketPath);
    const begin = vi
      .spyOn(CommandLedger.prototype, "begin")
      .mockImplementationOnce(() => {
        throw new Error("ledger bug");
      });

    faulty.send(message("boom"));

    await expect(faulty.next("bye")).resolves.toMatchObject({
      reason: "other",
    });
    begin.mockRestore();
    const ping = { type: "ping" as const, id: newCorrelationId() };
    healthy.send(ping);
    await expect(healthy.next("pong")).resolves.toEqual({
      type: "pong",
      id: ping.id,
    });
  });
});

// ── Bells ───────────────────────────────────────────────────────────────

describe("child control endpoint bells", () => {
  it("coalesces activity to one bell per interval and rings others at once", () => {
    vi.useFakeTimers();
    let rings = 0;
    const bells = new BellCoalescer(() => rings++, {
      now: () => Date.now(),
      setTimer: (callback, ms) => setTimeout(callback, ms),
      clearTimer: (handle) => clearTimeout(handle as NodeJS.Timeout),
    });

    for (let index = 0; index < 5; index++) bells.notify("activity");
    expect(rings).toBe(1);
    vi.advanceTimersByTime(999);
    expect(rings).toBe(1);
    vi.advanceTimersByTime(1);
    expect(rings).toBe(2);

    bells.notify("activity");
    bells.notify("turn_started");
    expect(rings).toBe(3);
    // The completion supersedes the pending activity bell.
    vi.advanceTimersByTime(5_000);
    expect(rings).toBe(3);
    bells.notify("completion");
    bells.notify("completion");
    expect(rings).toBe(5);
  });

  it("rings authenticated parents with the events size after appends", async () => {
    const { result } = await startEndpoint();
    if (!result.ok) throw new Error("not listening");
    const connected = await client(result.socketPath);
    const pending = await connectRaw(result.socketPath);
    clients.push(pending);
    await pending.next("hello");
    writeFileSync(join(artifactDir, "events.ndjson"), "{}\n");

    ringChildControlBell(ownership, "turn_started");
    for (let index = 0; index < 4; index++) {
      ringChildControlBell(ownership, "activity");
    }

    await expect(connected.next("bell")).resolves.toEqual({
      type: "bell",
      seq: 1,
      eventsSize: 3,
    });
    await expect(connected.next("bell", () => true, 1_500)).resolves.toEqual({
      type: "bell",
      seq: 2,
      eventsSize: 3,
    });
    await new Promise((resolveWait) => setTimeout(resolveWait, 100));
    expect(connected.frames.filter((frame) => frame.type === "bell")).toEqual(
      [],
    );
    expect(pending.frames.some((frame) => frame.type === "bell")).toBe(false);
  });
});

// ── Reload and adoption ─────────────────────────────────────────────────

type EndpointModule = typeof import("../src/control-channel-endpoint");

describe("child control endpoint across extension reloads", () => {
  async function registerCopy(
    copy: EndpointModule,
    session: FakeSession,
    wireGeneration?: number,
  ) {
    const fake = createFakePi(session);
    const result = await copy.registerChildControlEndpoint(
      fake.pi as any,
      ownership,
      scope(),
      {
        runtimeDir,
        confirmTimeoutMs: 100,
        ...(wireGeneration === undefined ? {} : { wireGeneration }),
      },
    );
    return { fake, result };
  }

  it("adopts the running endpoint and keeps its connections", async () => {
    const session = { idle: true, confirms: true, throws: false };
    const first = await importFresh<EndpointModule>(
      "../src/control-channel-endpoint",
    );
    const old = await registerCopy(first, session);
    if (!old.result.ok) throw new Error("not listening");
    old.fake.emit("session_start", { reason: "startup" });
    const connected = await client(old.result.socketPath);
    const before = message("before");
    connected.send(before);
    await connected.next("ack", (ack) => ack.id === before.id);

    old.fake.emit("session_shutdown", { reason: "reload" });
    const second = await importFresh<EndpointModule>(
      "../src/control-channel-endpoint",
    );
    expect(second.registerChildControlEndpoint).not.toBe(
      first.registerChildControlEndpoint,
    );
    const next = await registerCopy(second, session);
    next.fake.emit("session_start", { reason: "reload" });

    expect(next.result).toEqual({ ...old.result, adopted: true });
    const after = message("after");
    connected.send(after);
    await expect(
      connected.next("ack", (ack) => ack.id === after.id),
    ).resolves.toMatchObject({ status: "accepted" });
    expect(old.fake.sendUserMessage).toHaveBeenCalledTimes(1);
    expect(next.fake.sendUserMessage).toHaveBeenCalledTimes(1);

    // The adopted ledger still deduplicates keys from before the reload.
    const retry = { ...before, id: newCorrelationId() };
    connected.send(retry);
    await expect(
      connected.next("ack", (ack) => ack.id === retry.id),
    ).resolves.toMatchObject({ status: "duplicate" });
  });

  it("records nothing and still answers key queries before the new session starts", async () => {
    const session = { idle: true, confirms: true, throws: false };
    const load = () =>
      importFresh<EndpointModule>("../src/control-channel-endpoint");
    const old = await registerCopy(await load(), session);
    if (!old.result.ok) throw new Error("not listening");
    old.fake.emit("session_start", { reason: "startup" });
    const connected = await client(old.result.socketPath);
    const before = message("before reload");
    connected.send(before);
    await connected.next("ack", (ack) => ack.id === before.id);

    old.fake.emit("session_shutdown", { reason: "reload" });
    const next = await registerCopy(await load(), session);
    // Bound to the new registration, whose session has not started yet.
    const early = message("too early");
    connected.send(early);
    await expect(connected.next("nack")).resolves.toMatchObject({
      id: early.id,
      code: "not_ready",
    });
    const query = {
      type: "cmd" as const,
      op: "state" as const,
      id: newCorrelationId(),
      keys: [before.key, early.key],
    };
    connected.send(query);
    await expect(connected.next("state")).resolves.toMatchObject({
      id: query.id,
      sessionLive: false,
      activeTurnId: null,
      commands: [
        { key: before.key, state: "handed_off", startedTurn: true },
        { key: early.key, state: "unknown" },
      ],
    });

    next.fake.emit("session_start", { reason: "reload" });
    const retry = { ...early, id: newCorrelationId() };
    connected.send(retry);
    await expect(
      connected.next("ack", (ack) => ack.id === retry.id),
    ).resolves.toMatchObject({ status: "accepted" });
    expect(next.fake.sendUserMessage).toHaveBeenCalledWith("too early", {
      deliverAs: "steer",
      expandPromptTemplates: false,
    });
  });

  it("lets an older copy defer to a newer endpoint in any load order", async () => {
    const session = { idle: true, confirms: true, throws: false };
    const load = () =>
      importFresh<EndpointModule>("../src/control-channel-endpoint");
    // Global (older) copy, then project (newer) copy, then the older again.
    const first = await registerCopy(await load(), session, 1);
    if (!first.result.ok) throw new Error("not listening");
    const newer = await registerCopy(await load(), session, 2);
    if (!newer.result.ok) throw new Error("not listening");
    newer.fake.emit("session_start", { reason: "startup" });
    const connected = await client(newer.result.socketPath);

    const again = await registerCopy(await load(), session, 1);

    expect(again.result).toEqual({ ok: false, reason: "newer_generation" });
    expect(again.fake.pi.on).not.toHaveBeenCalled();
    const command = message("still newer");
    connected.send(command);
    await expect(connected.next("ack")).resolves.toMatchObject({
      key: command.key,
      status: "accepted",
    });
    expect(newer.fake.sendUserMessage).toHaveBeenCalledTimes(1);
    expect(connected.frames.some((frame) => frame.type === "bye")).toBe(false);

    // On the next reload the newer copy re-adopts its own endpoint.
    newer.fake.emit("session_shutdown", { reason: "reload" });
    const readopted = await registerCopy(await load(), session, 2);
    expect(readopted.result).toEqual({ ...newer.result, adopted: true });
  });

  it("takes over an older generation's endpoint and keeps its ledger", async () => {
    const session = { idle: true, confirms: true, throws: false };
    const older = await importFresh<EndpointModule>(
      "../src/control-channel-endpoint",
    );
    const old = await registerCopy(older, session, 1);
    if (!old.result.ok) throw new Error("not listening");
    old.fake.emit("session_start", { reason: "startup" });
    const oldClient = await client(old.result.socketPath);
    const command = message("handed once");
    oldClient.send(command);
    await oldClient.next("ack", (ack) => ack.id === command.id);

    const newer = await importFresh<EndpointModule>(
      "../src/control-channel-endpoint",
    );
    const next = await registerCopy(newer, session, 2);
    if (!next.result.ok) throw new Error("not listening");

    await expect(oldClient.next("bye")).resolves.toMatchObject({
      reason: "other",
    });
    expect(next.result).toMatchObject({
      adopted: false,
      instanceId: old.result.instanceId,
      socketPath: old.result.socketPath,
    });
    next.fake.emit("session_start", { reason: "reload" });
    expect(readChannelDescriptor(artifactDir, uid)).toMatchObject({
      ok: true,
      descriptor: { instanceId: old.result.instanceId },
    });

    const newClient = await client(next.result.socketPath);
    const retry = { ...command, id: newCorrelationId() };
    newClient.send(retry);
    await expect(newClient.next("ack")).resolves.toMatchObject({
      status: "duplicate",
    });
    expect(next.fake.sendUserMessage).not.toHaveBeenCalled();
  });
});

// ── Stale socket sweep ──────────────────────────────────────────────────

describe("stale control socket sweep", () => {
  function staleSocket(path: string): void {
    const script = `require("node:net").createServer().listen(${JSON.stringify(path)}, () => process.kill(process.pid, "SIGKILL"))`;
    spawnSync(process.execPath, ["-e", script]);
    expect(statSync(path).isSocket()).toBe(true);
  }

  it("removes only refused sockets with generated names", async () => {
    const stale = join(runtimeDir, `${"a".repeat(12)}-${"b".repeat(16)}.sock`);
    const oddName = join(runtimeDir, "other.sock");
    const live = join(runtimeDir, `${"c".repeat(12)}-${"d".repeat(16)}.sock`);
    staleSocket(stale);
    staleSocket(oddName);
    const server = createServer((socket) => socket.destroy());
    await new Promise<void>((resolveListen) =>
      server.listen(live, resolveListen),
    );
    try {
      await expect(sweepStaleControlSockets(runtimeDir, uid)).resolves.toEqual([
        stale,
      ]);
      expect(existsSync(stale)).toBe(false);
      expect(existsSync(oddName)).toBe(true);
      expect(existsSync(live)).toBe(true);
    } finally {
      await new Promise((resolveClose) => server.close(resolveClose));
    }
  });

  it("sweeps nothing in a directory that is not private", async () => {
    const shared = join(root, "shared");
    mkdirSync(shared, { mode: 0o755 });
    const stale = join(shared, `${"a".repeat(12)}-${"b".repeat(16)}.sock`);
    staleSocket(stale);

    await expect(sweepStaleControlSockets(shared, uid)).resolves.toEqual([]);
    expect(existsSync(stale)).toBe(true);
  });
});
