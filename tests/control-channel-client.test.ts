/**
 * Parent control-channel client against a minimal child endpoint fixture
 * built from the shared protocol and paths modules. Runtime and key
 * directories are injected by parameter.
 */
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { createConnection, createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  closeAllControlChannels,
  closeControlChannel,
  controlChannelKeyDirectory,
  controlChannelFallbackAllowed,
  controlChannelSnapshot,
  DEFAULT_CONTROL_CHANNEL_TIMEOUTS,
  ControlChannelConnection,
  discoverControlChannel,
  maintainControlChannels,
  queryControlChannelState,
  sendControlCommand,
  type ControlChannelClientOptions,
} from "../src/control-channel-client";
import {
  ControlFrameDecoder,
  HANDOFF_CONFIRM_TIMEOUT_MS,
  PARENT_ACK_TIMEOUT_MS,
  newChannelKey,
  newCommandKey,
  newInstanceId,
  newNonce,
  parseParentMessage,
  serverProof,
  type ChildToParentMessage,
} from "../src/control-channel-protocol";
import {
  removeChannelDescriptor,
  socketPathFor,
  writeChannelKey,
  type ChannelDescriptor,
} from "../src/control-channel-paths";
import type { InteractiveSubagentState } from "../src/interactive-tmux";
import {
  clearSessionScopes,
  createSessionScope,
  registerSessionScope,
  sessionOwner,
  type SessionScope,
} from "../src/session-scope";
import {
  startChildControlFixture,
  type ChildControlFixture,
  type ChildFixtureOptions,
} from "./helpers/control-channel-child-fixture";

const uid = process.getuid!();
const cleanups: (() => void | Promise<void>)[] = [];
let runtimeDir: string;
let sessionDir: string;
let scope: SessionScope;

function makeChild(
  id = `child-${newInstanceId()}`,
  ageMs = 60_000,
  registered = true,
) {
  const artifactDir = join(sessionDir, "artifacts", id);
  mkdirSync(artifactDir, { recursive: true, mode: 0o700 });
  const key = newChannelKey();
  const keyDir = controlChannelKeyDirectory(artifactDir)!;
  const state: InteractiveSubagentState = {
    id,
    name: id,
    task: "t",
    paneId: "%1",
    sessionFile: join(sessionDir, `${id}.jsonl`),
    cwd: sessionDir,
    startedAt: Date.now() - ageMs,
    mux: "tmux",
    status: "running",
    attachCommand: "tmux attach",
    selectPaneCommand: "tmux select-pane",
    launchScriptFile: join(artifactDir, "launch.sh"),
    artifactDir,
  };
  if (registered) {
    state.sessionOwner = sessionOwner(scope);
    scope.interactiveStates.set(id, state);
  }
  return { id, artifactDir, key, keyDir, state };
}

type Child = ReturnType<typeof makeChild>;

function issueKey(child: Child, key = child.key): void {
  writeChannelKey(child.keyDir, child.artifactDir, key, uid);
}

function register(child: Child): void {
  child.state.sessionOwner = sessionOwner(scope);
  scope.interactiveStates.set(child.id, child.state);
}

async function startFixture(
  child: Child,
  overrides: Partial<ChildFixtureOptions> = {},
): Promise<ChildControlFixture> {
  const fixture = await startChildControlFixture({
    runtimeDir,
    artifactDir: child.artifactDir,
    childId: child.id,
    key: child.key,
    ...overrides,
  });
  cleanups.push(() => fixture.close());
  return fixture;
}

const fast: ControlChannelClientOptions = {
  enabled: true,
  timeouts: {
    connectMs: 500,
    handshakeMs: 500,
    ackMs: 300,
    sendDeadlineMs: 3_000,
    stateMs: 500,
    descriptorWaitMs: 600,
    descriptorPollMs: 25,
  },
  reconnectDelaysMs: [10, 20, 40],
};

function message(text = "hello child", key = newCommandKey()) {
  return { op: "message" as const, key, text, deliverAs: "steer" as const };
}

beforeEach(() => {
  // Short enough for the 100-byte socket path budget on macOS.
  runtimeDir = mkdtempSync("/tmp/pisa-t-");
  sessionDir = mkdtempSync(join(tmpdir(), "pisa-client-"));
  clearSessionScopes();
  scope = createSessionScope({} as never);
  scope.lifecycle = "started";
  registerSessionScope(scope);
});

afterEach(async () => {
  closeAllControlChannels();
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
  clearSessionScopes();
  rmSync(runtimeDir, { recursive: true, force: true });
  rmSync(sessionDir, { recursive: true, force: true });
});

describe("control channel client commands", () => {
  it("authenticates both ways and hands a message off once", async () => {
    const child = makeChild();
    issueKey(child);
    const fixture = await startFixture(child);
    fixture.mode = { kind: "ack", startedTurn: true };

    const result = await sendControlCommand(child.state, message(), fast);

    expect(result).toMatchObject({
      status: "acked",
      ack: "accepted",
      startedTurn: true,
      instanceId: fixture.instanceId,
    });
    expect(fixture.handedOff).toHaveLength(1);
    expect(fixture.handedOff[0]).toMatchObject({
      op: "message",
      text: "hello child",
      deliverAs: "steer",
    });
    expect(controlChannelSnapshot(child.state)).toEqual({
      connected: true,
      instanceId: fixture.instanceId,
    });
  });

  it("retries the same key after a drop and dispatches it once", async () => {
    const child = makeChild();
    issueKey(child);
    const fixture = await startFixture(child);
    fixture.mode = { kind: "drop_after_handoff" };
    const command = message("only once");

    const pending = sendControlCommand(child.state, command, fast);
    await vi.waitFor(() => expect(fixture.handedOff).toHaveLength(1));
    fixture.mode = { kind: "ack" };
    const result = await pending;

    expect(result).toMatchObject({ status: "acked", ack: "duplicate" });
    expect(fixture.received.filter((c) => c.op === "message")).toHaveLength(2);
    expect(fixture.handedOff).toHaveLength(1);
  });

  it("reports unconfirmed instead of resending to a new instance", async () => {
    const child = makeChild();
    issueKey(child);
    const first = await startFixture(child);
    first.mode = { kind: "drop_after_handoff" };

    const pending = sendControlCommand(child.state, message(), {
      ...fast,
      reconnectDelaysMs: [150, 150, 150],
    });
    await vi.waitFor(() => expect(first.handedOff).toHaveLength(1));
    await first.close();
    const second = await startFixture(child);
    const result = await pending;

    expect(result).toEqual({
      status: "unconfirmed",
      reason: "instance_changed",
      instanceId: first.instanceId,
    });
    expect(second.received).toHaveLength(0);
  });

  it("reports unconfirmed when the child never answers", async () => {
    const child = makeChild();
    issueKey(child);
    const fixture = await startFixture(child);
    fixture.mode = { kind: "silent" };

    const result = await sendControlCommand(child.state, message(), fast);

    expect(result).toEqual({
      status: "unconfirmed",
      reason: "timeout",
      instanceId: fixture.instanceId,
    });
    expect(fixture.handedOff).toHaveLength(1);
  });

  it("waits through a deferred ack, or reports the deferral", async () => {
    const child = makeChild();
    issueKey(child);
    const fixture = await startFixture(child);
    fixture.held = true;
    const later = message("later");
    // A wide reply window, so release need not race the client's wait.
    const waiting = sendControlCommand(child.state, later, {
      ...fast,
      timeouts: { ...fast.timeouts, ackMs: 30_000 },
    });
    await vi.waitFor(() =>
      expect(fixture.sent).toContainEqual(
        expect.objectContaining({
          type: "ack",
          key: later.key,
          status: "deferred",
        }),
      ),
    );
    fixture.release();
    await expect(waiting).resolves.toMatchObject({
      status: "acked",
      ack: "accepted",
    });

    fixture.held = true;
    const held = message("held");
    await expect(
      sendControlCommand(child.state, held, fast),
    ).resolves.toMatchObject({ status: "acked", ack: "deferred" });
    await expect(
      queryControlChannelState(child.state, { keys: [held.key] }, fast),
    ).resolves.toMatchObject({
      reply: { commands: [{ key: held.key, state: "pending" }] },
    });
  });

  it("returns a definitive nack without retrying", async () => {
    const child = makeChild();
    issueKey(child);
    const fixture = await startFixture(child);
    fixture.mode = { kind: "nack", code: "precondition_failed" };

    const result = await sendControlCommand(
      child.state,
      { op: "abort", key: newCommandKey(), ifTurnId: "turn-1" },
      fast,
    );

    expect(result).toEqual({
      status: "nacked",
      code: "precondition_failed",
      instanceId: fixture.instanceId,
    });
    expect(fixture.received).toHaveLength(1);
  });

  it("rejects unframeable input before connecting", async () => {
    const child = makeChild();
    issueKey(child);
    const fixture = await startFixture(child);

    await expect(
      sendControlCommand(child.state, message("   "), fast),
    ).resolves.toEqual({ status: "rejected", reason: "empty" });
    await expect(
      sendControlCommand(child.state, message("x".repeat(90_000)), fast),
    ).resolves.toEqual({ status: "rejected", reason: "too_large" });
    await expect(
      sendControlCommand(child.state, message("ok", "short"), fast),
    ).resolves.toEqual({ status: "rejected", reason: "invalid" });
    expect(fixture.handshakes()).toBe(0);
  });

  it("reports a state-query nack as its own result", async () => {
    const child = makeChild();
    issueKey(child);
    const fixture = await startFixture(child);
    fixture.stateNack = "not_ready";

    await expect(
      queryControlChannelState(child.state, {}, fast),
    ).resolves.toEqual({
      status: "nacked",
      code: "not_ready",
      instanceId: fixture.instanceId,
    });
  });

  it("answers state queries with recorded command outcomes", async () => {
    const child = makeChild();
    issueKey(child);
    const fixture = await startFixture(child);
    fixture.eventsSize = 42;
    const key = newCommandKey();
    await sendControlCommand(child.state, message("x", key), fast);

    const result = await queryControlChannelState(
      child.state,
      { keys: [key] },
      fast,
    );

    expect(result).toMatchObject({
      status: "ok",
      instanceId: fixture.instanceId,
      reply: {
        eventsSize: 42,
        commands: [{ key, state: "handed_off", startedTurn: false }],
      },
    });
  });
});

describe("control channel fallback reasons", () => {
  it.each([
    ["disabled", { enabled: false }],
    ["unsupported_platform", { platform: "win32" as const }],
  ])("reports %s without touching the endpoint", async (reason, extra) => {
    const child = makeChild();
    issueKey(child);
    const fixture = await startFixture(child);

    await expect(
      sendControlCommand(child.state, message(), { ...fast, ...extra }),
    ).resolves.toEqual({ status: "not_sent", reason });
    expect(fixture.handshakes()).toBe(0);
  });

  it("refuses a state without a live owner before connecting", async () => {
    const child = makeChild(undefined, undefined, false);
    issueKey(child);
    const fixture = await startFixture(child);

    await expect(
      sendControlCommand(child.state, message(), {
        ...fast,
        enabled: undefined,
      }),
    ).resolves.toEqual({ status: "refused", reason: "not_live" });
    await expect(
      queryControlChannelState(child.state, {}, fast),
    ).resolves.toEqual({ status: "refused", reason: "not_live" });
    expect(fixture.handshakes()).toBe(0);
    expect(controlChannelSnapshot(child.state)).toEqual({ connected: false });
  });

  it("refuses a cancelled state without creating a channel", async () => {
    const child = makeChild();
    issueKey(child);
    const fixture = await startFixture(child);
    child.state.status = "cancelled";

    const result = await sendControlCommand(child.state, message(), fast);

    expect(result).toEqual({ status: "refused", reason: "cancelled" });
    expect(controlChannelFallbackAllowed(result)).toBe(false);
    await expect(
      queryControlChannelState(child.state, {}, fast),
    ).resolves.toEqual({ status: "refused", reason: "cancelled" });
    expect(fixture.handshakes()).toBe(0);
  });

  it("refuses without fallback when closed before any frame is written", async () => {
    const child = makeChild(undefined, 0);
    issueKey(child);
    let polls = 0;

    // The descriptor wait outlasts the test timeout, so only the close can
    // end it; the clock counts descriptor polls rather than real time.
    const pending = sendControlCommand(child.state, message(), {
      ...fast,
      now: () => {
        polls += 1;
        return Date.now();
      },
      timeouts: {
        ...fast.timeouts,
        descriptorWaitMs: 10 * 60_000,
        sendDeadlineMs: 10 * 60_000,
      },
    });
    await vi.waitFor(() => expect(polls).toBeGreaterThan(3));
    closeControlChannel(child.state);
    const result = await pending;

    expect(result).toEqual({ status: "refused", reason: "closed" });
    expect(controlChannelFallbackAllowed(result)).toBe(false);
  });

  it("honors the environment kill switch through the live owner", async () => {
    const child = makeChild();
    issueKey(child);
    register(child);
    const fixture = await startFixture(child);
    vi.stubEnv("PI_SUBAGENTURA_CONTROL_CHANNEL", "0");
    try {
      await expect(
        sendControlCommand(child.state, message(), {
          ...fast,
          enabled: undefined,
        }),
      ).resolves.toEqual({ status: "not_sent", reason: "disabled" });
    } finally {
      vi.unstubAllEnvs();
    }
    expect(fixture.handshakes()).toBe(0);
  });

  it("reports no_key when the parent never issued a key", async () => {
    const child = makeChild();
    const fixture = await startFixture(child);

    const result = await sendControlCommand(child.state, message(), fast);
    expect(result).toEqual({ status: "not_sent", reason: "no_key" });
    expect(controlChannelFallbackAllowed(result)).toBe(true);
    expect(fixture.handshakes()).toBe(0);
  });

  it("answers an older child at once outside the launch window", async () => {
    const child = makeChild(undefined, 120_000);
    issueKey(child);

    // A wait this long would outlast the test timeout if it applied.
    await expect(
      sendControlCommand(child.state, message(), {
        ...fast,
        timeouts: {
          ...fast.timeouts,
          descriptorWaitMs: 10 * 60_000,
          sendDeadlineMs: 10 * 60_000,
        },
      }),
    ).resolves.toEqual({ status: "not_sent", reason: "no_descriptor" });
    expect(controlChannelSnapshot(child.state).lastFailure).toBe(
      "no_descriptor",
    );
  });

  it("waits a bounded time for a descriptor inside the launch window", async () => {
    const child = makeChild(undefined, 0);
    issueKey(child);
    const fixture = await startFixture(child, { writeDescriptor: false });
    setTimeout(() => {
      void import("../src/control-channel-paths").then((paths) =>
        paths.writeChannelDescriptor(child.artifactDir, fixture.descriptor),
      );
    }, 100);

    await expect(
      sendControlCommand(child.state, message(), fast),
    ).resolves.toMatchObject({ status: "acked", ack: "accepted" });
  });

  it("gives up on a missing descriptor after the bounded wait", async () => {
    const child = makeChild(undefined, 0);
    issueKey(child);
    // A virtual clock: each reading advances it, so the wait ends by count.
    const start = Date.now();
    let clock = start;

    await expect(
      sendControlCommand(child.state, message(), {
        ...fast,
        now: () => (clock += 10),
        timeouts: { ...fast.timeouts, sendDeadlineMs: 10 * 60_000 },
      }),
    ).resolves.toEqual({ status: "not_sent", reason: "no_descriptor" });
    expect(clock - start).toBeGreaterThanOrEqual(
      fast.timeouts!.descriptorWaitMs!,
    );
  });

  it("rejects a descriptor that names another child", async () => {
    const child = makeChild();
    issueKey(child);
    await startFixture(child, { childId: "someone-else" });

    await expect(
      sendControlCommand(child.state, message(), fast),
    ).resolves.toEqual({ status: "not_sent", reason: "descriptor_invalid" });
  });

  it("refuses an endpoint that cannot prove the key", async () => {
    const child = makeChild();
    issueKey(child);
    const fixture = await startFixture(child, { welcomeKey: newChannelKey() });

    await expect(
      sendControlCommand(child.state, message(), fast),
    ).resolves.toEqual({ status: "not_sent", reason: "auth_failed" });
    expect(fixture.received).toHaveLength(0);
  });

  it("reports auth_failed when the child rejects the parent proof", async () => {
    const child = makeChild();
    issueKey(child, newChannelKey());
    const fixture = await startFixture(child);

    await expect(
      sendControlCommand(child.state, message(), fast),
    ).resolves.toEqual({ status: "not_sent", reason: "auth_failed" });
    expect(fixture.authenticated()).toBe(0);
  });

  it("reports version_mismatch and endpoint_saturated", async () => {
    const newer = makeChild();
    issueKey(newer);
    await startFixture(newer, { protocol: { min: 2, max: 3 } });
    await expect(
      sendControlCommand(newer.state, message(), fast),
    ).resolves.toEqual({ status: "not_sent", reason: "version_mismatch" });

    const busy = makeChild();
    issueKey(busy);
    await startFixture(busy, { maxConnections: 0 });
    await expect(
      sendControlCommand(busy.state, message(), fast),
    ).resolves.toEqual({ status: "not_sent", reason: "endpoint_saturated" });
  });

  it("reports connect_failed for a stale socket", async () => {
    const child = makeChild();
    issueKey(child);
    const fixture = await startFixture(child, { writeDescriptor: true });
    const descriptor = fixture.descriptor;
    await fixture.close();
    const { writeChannelDescriptor } =
      await import("../src/control-channel-paths");
    writeChannelDescriptor(child.artifactDir, descriptor);

    await expect(
      sendControlCommand(child.state, message(), fast),
    ).resolves.toEqual({ status: "not_sent", reason: "connect_failed" });
    removeChannelDescriptor(child.artifactDir);
  });
});

describe("control channel connection discipline", () => {
  it("holds the event loop only during the handshake and outstanding replies", async () => {
    const child = makeChild();
    issueKey(child);
    const fixture = await startFixture(child);
    const found = discoverControlChannel(
      child.id,
      child.artifactDir,
      child.keyDir,
      uid,
    );
    if (!found.ok) throw new Error(found.reason);
    const connected = await ControlChannelConnection.connect(
      found.descriptor,
      found.target,
      found.key,
    );
    if (!connected.ok) throw new Error(connected.reason);
    const connection = connected.connection;
    cleanups.push(() => connection.close());
    expect(connection.referenced).toBe(false);

    fixture.mode = { kind: "silent" };
    const outcome = connection.request(
      {
        type: "cmd",
        op: "message",
        id: "correlation-1",
        key: newCommandKey(),
        text: "x",
        deliverAs: "followUp",
      },
      100,
    );
    expect(outcome.written).toBe(true);
    expect(connection.referenced).toBe(true);
    if (outcome.written) {
      await expect(outcome.reply).resolves.toEqual({
        kind: "timeout",
        deferred: false,
      });
    }
    expect(connection.referenced).toBe(false);
  });
});

describe("control channel maintenance and bells", () => {
  it("turns bells into owner-scoped poll requests without moving cursors", async () => {
    const child = makeChild();
    issueKey(child);
    register(child);
    const fixture = await startFixture(child);
    fixture.eventsSize = 0;
    const requestPoll = vi.fn();

    await maintainControlChannels(sessionOwner(scope), {
      ...fast,
      requestPoll,
    });
    expect(fixture.authenticated()).toBe(1);
    expect(requestPoll).not.toHaveBeenCalled();

    fixture.bell(120);
    await vi.waitFor(() =>
      expect(requestPoll).toHaveBeenCalledWith(sessionOwner(scope), [child.id]),
    );
    expect(child.state.eventByteCursor).toBeUndefined();

    requestPoll.mockClear();
    child.state.eventByteCursor = 120;
    fixture.bell(120);
    fixture.bell(130);
    await vi.waitFor(() => expect(requestPoll).toHaveBeenCalledTimes(1));
    expect(child.state.eventByteCursor).toBe(120);
  });

  it("ignores bells for a state no longer registered to its owner", async () => {
    const child = makeChild();
    issueKey(child);
    register(child);
    const fixture = await startFixture(child);
    const requestPoll = vi.fn();
    await maintainControlChannels(sessionOwner(scope), {
      ...fast,
      requestPoll,
    });

    scope.interactiveStates.set(child.id, { ...child.state });
    fixture.bell(500);
    await new Promise((resolve) => setTimeout(resolve, 50));

    expect(requestPoll).not.toHaveBeenCalled();
  });

  it("catches up on connect and after the child disconnects", async () => {
    const child = makeChild();
    issueKey(child);
    register(child);
    const fixture = await startFixture(child);
    fixture.eventsSize = 64;
    const requestPoll = vi.fn();

    await maintainControlChannels(sessionOwner(scope), {
      ...fast,
      requestPoll,
    });
    expect(requestPoll).toHaveBeenCalledTimes(1);

    fixture.dropConnections();
    await vi.waitFor(() => expect(requestPoll).toHaveBeenCalledTimes(2));
    expect(controlChannelSnapshot(child.state).connected).toBe(false);
  });

  it("reconnects across a parent restart through a new owner", async () => {
    const child = makeChild();
    issueKey(child);
    register(child);
    const fixture = await startFixture(child);
    await maintainControlChannels(sessionOwner(scope), fast);
    expect(fixture.authenticated()).toBe(1);

    // Old parent generation goes away; the child keeps listening.
    closeAllControlChannels();
    clearSessionScopes();
    scope = createSessionScope({} as never);
    scope.lifecycle = "started";
    registerSessionScope(scope);
    const rehydrated = { ...child.state, sessionOwner: undefined };
    const restarted = { ...child, state: rehydrated };
    register(restarted);
    const requestPoll = vi.fn();

    await maintainControlChannels(sessionOwner(scope), {
      ...fast,
      requestPoll,
    });
    await vi.waitFor(() => expect(fixture.authenticated()).toBe(1));
    expect(fixture.handshakes()).toBe(2);
    fixture.bell(10);
    await vi.waitFor(() =>
      expect(requestPoll).toHaveBeenCalledWith(sessionOwner(scope), [child.id]),
    );
  });

  it("closes channels when disabled, cancelled, or removed", async () => {
    const enabled = makeChild();
    const cancelled = makeChild();
    const removed = makeChild();
    const fixtures: ChildControlFixture[] = [];
    for (const child of [enabled, cancelled, removed]) {
      issueKey(child);
      register(child);
      fixtures.push(await startFixture(child));
    }
    await maintainControlChannels(sessionOwner(scope), fast);
    expect(fixtures.map((fixture) => fixture.authenticated())).toEqual([
      1, 1, 1,
    ]);

    cancelled.state.status = "cancelled";
    scope.interactiveStates.delete(removed.id);
    await maintainControlChannels(sessionOwner(scope), fast);
    await vi.waitFor(() =>
      expect(fixtures.map((fixture) => fixture.authenticated())).toEqual([
        1, 0, 0,
      ]),
    );

    await maintainControlChannels(sessionOwner(scope), {
      ...fast,
      enabled: false,
    });
    await vi.waitFor(() => expect(fixtures[0]!.authenticated()).toBe(0));
  });

  it("caches no_descriptor and rechecks on the next maintenance pass", async () => {
    const child = makeChild(undefined, 120_000);
    issueKey(child);
    register(child);

    await maintainControlChannels(sessionOwner(scope), fast);
    expect(controlChannelSnapshot(child.state).lastFailure).toBe(
      "no_descriptor",
    );

    const fixture = await startFixture(child);
    await maintainControlChannels(sessionOwner(scope), fast);
    expect(fixture.authenticated()).toBe(1);
  });

  it("backs off repeated connect failures for terminal states only", async () => {
    let now = 1_000_000;
    const clock = { ...fast, now: () => now };
    const running = makeChild();
    const exited = makeChild();
    exited.state.status = "exited";
    const paths = await import("../src/control-channel-paths");
    for (const child of [running, exited]) {
      issueKey(child);
      register(child);
      const fixture = await startFixture(child);
      const descriptor = fixture.descriptor;
      await fixture.close();
      paths.writeChannelDescriptor(child.artifactDir, descriptor);
    }

    // Two failures: the exited state then waits 5 s, then 10 s.
    await maintainControlChannels(sessionOwner(scope), clock);
    now += 5_000;
    await maintainControlChannels(sessionOwner(scope), clock);
    expect(controlChannelSnapshot(exited.state).lastFailure).toBe(
      "connect_failed",
    );
    const live = [
      await startFixture(running),
      await startFixture(exited),
    ] as const;

    now += 5_000;
    await maintainControlChannels(sessionOwner(scope), clock);
    expect(live[0].authenticated()).toBe(1);
    expect(live[1].handshakes()).toBe(0);

    now += 5_000;
    await maintainControlChannels(sessionOwner(scope), clock);
    expect(live[1].authenticated()).toBe(1);
  });

  it("backs off a missing descriptor for terminal states only", async () => {
    let now = 2_000_000;
    const clock = { ...fast, now: () => now };
    const running = makeChild();
    const exited = makeChild();
    exited.state.status = "exited";
    for (const child of [running, exited]) issueKey(child);

    await maintainControlChannels(sessionOwner(scope), clock);
    expect(controlChannelSnapshot(exited.state).lastFailure).toBe(
      "no_descriptor",
    );
    const live = [
      await startFixture(running),
      await startFixture(exited),
    ] as const;

    now += 1_000;
    await maintainControlChannels(sessionOwner(scope), clock);
    expect(live[0].authenticated()).toBe(1);
    expect(live[1].handshakes()).toBe(0);

    now += 4_000;
    await maintainControlChannels(sessionOwner(scope), clock);
    expect(live[1].authenticated()).toBe(1);
  });

  it("resolves an outstanding command as unconfirmed when its channel closes", async () => {
    const child = makeChild();
    issueKey(child);
    register(child);
    const fixture = await startFixture(child);
    fixture.mode = { kind: "silent" };

    const pending = sendControlCommand(child.state, message(), {
      ...fast,
      timeouts: { ...fast.timeouts, ackMs: 5_000 },
    });
    await vi.waitFor(() => expect(fixture.handedOff).toHaveLength(1));
    closeControlChannel(child.state);

    await expect(pending).resolves.toEqual({
      status: "unconfirmed",
      reason: "disconnected",
      instanceId: fixture.instanceId,
    });
  });
});

/**
 * A raw endpoint that writes several frames in one chunk, so the client must
 * stop dispatching at the frame that ends the handshake or the connection.
 */
async function scriptedEndpoint(
  child: Child,
  script: (
    nonce: string,
    auth?: { nonce: string; v: number },
  ) => {
    readonly hello?: ChildToParentMessage[];
    readonly afterAuth?: ChildToParentMessage[];
  },
  received: unknown[] = [],
  /** Holds each connection's hello until it settles. */
  helloGate?: Promise<void>,
): Promise<ChannelDescriptor> {
  const instanceId = newInstanceId();
  const path = socketPathFor(runtimeDir, child.artifactDir, instanceId);
  if (!path.ok) throw new Error(path.reason);
  const line = (messages: readonly ChildToParentMessage[]) =>
    messages.map((message) => `${JSON.stringify(message)}\n`).join("");
  const server = createServer((socket) => {
    socket.on("error", () => {});
    const nonce = newNonce();
    const hello = () => {
      if (!socket.destroyed) socket.write(line(script(nonce).hello ?? []));
    };
    if (helloGate) void helloGate.then(hello);
    else hello();
    const decoder = new ControlFrameDecoder(1024);
    socket.on("data", (chunk: Buffer) => {
      for (const frame of decoder.push(chunk).frames) {
        if (frame.kind !== "frame") continue;
        const parsed = parseParentMessage(frame.value);
        if (parsed.kind === "message") received.push(parsed.message);
        if (parsed.kind !== "message" || parsed.message.type !== "auth") {
          continue;
        }
        const auth = parsed.message;
        socket.write(line(script(nonce, auth).afterAuth ?? []));
      }
    });
  });
  await new Promise<void>((resolve) => server.listen(path.path, resolve));
  cleanups.push(
    () => new Promise<void>((resolve) => server.close(() => resolve())),
  );
  return {
    schemaVersion: 1,
    socketPath: path.path,
    instanceId,
    childId: child.id,
    pid: process.pid,
    protocol: { min: 1, max: 1 },
  };
}

describe("control channel frame dispatch boundaries", () => {
  const bell: ChildToParentMessage = { type: "bell", seq: 1, eventsSize: 9 };

  it("drops frames that follow a failed handshake in the same chunk", async () => {
    const child = makeChild();
    const descriptor = await scriptedEndpoint(child, (nonce) => ({
      hello: [
        {
          type: "hello",
          v: { min: 1, max: 1 },
          instance: newInstanceId(),
          childId: child.id,
          nonce,
        },
        bell,
      ],
    }));
    const onBell = vi.fn();

    const result = await ControlChannelConnection.connect(
      descriptor,
      {
        childId: child.id,
        artifactDir: child.artifactDir,
        keyDir: child.keyDir,
        uid,
      },
      child.key,
      { onBell },
    );

    expect(result).toEqual({ ok: false, reason: "auth_failed" });
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(onBell).not.toHaveBeenCalled();
  });

  it("flushes its bye before closing a failed handshake", async () => {
    const child = makeChild();
    const received: unknown[] = [];
    let instance = "";
    const descriptor = await scriptedEndpoint(
      child,
      (nonce) => ({
        hello: [
          {
            type: "hello",
            v: { min: 2, max: 2 },
            instance,
            childId: child.id,
            nonce,
          },
        ],
      }),
      received,
    );
    instance = descriptor.instanceId;

    const result = await ControlChannelConnection.connect(
      descriptor,
      {
        childId: child.id,
        artifactDir: child.artifactDir,
        keyDir: child.keyDir,
        uid,
      },
      child.key,
    );

    expect(result).toEqual({ ok: false, reason: "version_mismatch" });
    await vi.waitFor(() =>
      expect(received).toEqual([{ type: "bye", reason: "version_mismatch" }]),
    );
  });

  it("drops a bell that arrives after bye in the same chunk", async () => {
    const child = makeChild();
    let instance = "";
    const descriptor = await scriptedEndpoint(child, (nonce, auth) => {
      if (!auth) {
        return {
          hello: [
            {
              type: "hello",
              v: { min: 1, max: 1 },
              instance,
              childId: child.id,
              nonce,
            },
          ],
        };
      }
      const transcript = {
        instance,
        childId: child.id,
        childNonce: nonce,
        parentNonce: auth.nonce,
        version: auth.v,
      };
      return {
        afterAuth: [
          {
            type: "welcome",
            mac: serverProof(child.key, transcript, 4096),
            maxFrame: 4096,
            eventsSize: 0,
          },
          bell,
          { type: "bye", reason: "shutdown" },
          bell,
        ],
      };
    });
    instance = descriptor.instanceId;
    const onBell = vi.fn();
    const onClose = vi.fn();

    const result = await ControlChannelConnection.connect(
      descriptor,
      {
        childId: child.id,
        artifactDir: child.artifactDir,
        keyDir: child.keyDir,
        uid,
      },
      child.key,
      { onBell, onClose },
    );

    expect(result.ok).toBe(true);
    await vi.waitFor(() => expect(onClose).toHaveBeenCalledTimes(1));
    expect(onBell).toHaveBeenCalledTimes(1);
  });
});

describe("control channel discovery and handshake negatives", () => {
  it("rejects a symlinked channel.json", async () => {
    const child = makeChild();
    issueKey(child);
    const fixture = await startFixture(child, { writeDescriptor: false });
    const elsewhere = join(sessionDir, "descriptor.json");
    writeFileSync(elsewhere, JSON.stringify(fixture.descriptor), {
      mode: 0o600,
    });
    symlinkSync(elsewhere, join(child.artifactDir, "channel.json"));

    await expect(
      sendControlCommand(child.state, message(), fast),
    ).resolves.toEqual({ status: "not_sent", reason: "descriptor_invalid" });
    expect(fixture.handshakes()).toBe(0);
  });

  it("rejects a socket in a directory others can enter", async () => {
    const child = makeChild();
    issueKey(child);
    const fixture = await startFixture(child);
    chmodSync(runtimeDir, 0o755);

    await expect(
      sendControlCommand(child.state, message(), fast),
    ).resolves.toEqual({ status: "not_sent", reason: "descriptor_invalid" });
    expect(fixture.handshakes()).toBe(0);
  });

  it("rejects a descriptor whose socket path is not a socket", async () => {
    const child = makeChild();
    issueKey(child);
    const fixture = await startFixture(child);
    const descriptor = fixture.descriptor;
    await fixture.close();
    writeFileSync(descriptor.socketPath, "", { mode: 0o600 });
    const paths = await import("../src/control-channel-paths");
    paths.writeChannelDescriptor(child.artifactDir, descriptor);

    await expect(
      sendControlCommand(child.state, message(), fast),
    ).resolves.toEqual({ status: "not_sent", reason: "descriptor_invalid" });
  });

  it("answers a hello with no common version with bye version_mismatch", async () => {
    const child = makeChild();
    issueKey(child);
    const fixture = await startFixture(child, {
      helloProtocol: { min: 2, max: 2 },
    });

    await expect(
      sendControlCommand(child.state, message(), fast),
    ).resolves.toEqual({ status: "not_sent", reason: "version_mismatch" });
    await vi.waitFor(() => expect(fixture.byes).toEqual(["version_mismatch"]));
    expect(fixture.authenticated()).toBe(0);
  });

  it("maps a bye version_mismatch answer to auth to version_mismatch", async () => {
    const child = makeChild();
    issueKey(child);
    const fixture = await startFixture(child, {
      authProtocol: { min: 2, max: 2 },
    });

    await expect(
      sendControlCommand(child.state, message(), fast),
    ).resolves.toEqual({ status: "not_sent", reason: "version_mismatch" });
    expect(fixture.received).toHaveLength(0);
  });

  it("reports saturation when the endpoint refuses after auth", async () => {
    const child = makeChild();
    issueKey(child);
    const fixture = await startFixture(child, { maxConnections: 1 });
    await expect(
      sendControlCommand(child.state, message(), fast),
    ).resolves.toMatchObject({ status: "acked" });
    const found = discoverControlChannel(
      child.id,
      child.artifactDir,
      child.keyDir,
      uid,
    );
    if (!found.ok) throw new Error(found.reason);

    const second = await ControlChannelConnection.connect(
      found.descriptor,
      found.target,
      found.key,
    );

    expect(second).toEqual({ ok: false, reason: "endpoint_saturated" });
    expect(fixture.handshakes()).toBe(2);
    expect(fixture.authenticated()).toBe(1);
  });

  it("answers a duplicate of a pending key deferred, then accepted", async () => {
    const child = makeChild();
    issueKey(child);
    const fixture = await startFixture(child);
    fixture.mode = { kind: "slow", ms: 150 };
    const command = message("slow hand-off");

    const [first, second] = await Promise.all([
      sendControlCommand(child.state, command, fast),
      sendControlCommand(child.state, command, fast),
    ]);

    expect(first).toMatchObject({ status: "acked", ack: "accepted" });
    expect(second).toMatchObject({ status: "acked", ack: "accepted" });
    expect(fixture.handedOff).toHaveLength(1);
  });
});

describe("child fixture endpoint contract", () => {
  function rawSession(path: string) {
    const socket = createConnection({ path });
    const lines: unknown[] = [];
    let buffered = "";
    socket.setEncoding("utf8");
    socket.on("data", (chunk: string) => {
      buffered += chunk;
      let newline = buffered.indexOf("\n");
      while (newline !== -1) {
        lines.push(JSON.parse(buffered.slice(0, newline)));
        buffered = buffered.slice(newline + 1);
        newline = buffered.indexOf("\n");
      }
    });
    const closed = new Promise<void>((resolve) => socket.on("close", resolve));
    cleanups.push(() => {
      socket.destroy();
    });
    return { socket, lines, closed };
  }

  it("closes a malformed frame with bye invalid_frame", async () => {
    const child = makeChild();
    const fixture = await startFixture(child);
    const raw = rawSession(fixture.socketPath);

    raw.socket.write("{not json\n");
    await raw.closed;

    expect(raw.lines.at(-1)).toEqual({ type: "bye", reason: "invalid_frame" });
  });

  it("closes an unauthenticated connection after the handshake timeout", async () => {
    const child = makeChild();
    const fixture = await startFixture(child, { handshakeTimeoutMs: 50 });
    const raw = rawSession(fixture.socketPath);

    await raw.closed;

    expect(raw.lines[0]).toMatchObject({ type: "hello" });
    expect(raw.lines.at(-1)).toEqual({
      type: "bye",
      reason: "handshake_timeout",
    });
  });
});

describe("child fixture hand-off serialization", () => {
  it("defers a message queued behind an in-flight hand-off", async () => {
    const child = makeChild();
    issueKey(child);
    const fixture = await startFixture(child);
    fixture.mode = { kind: "slow", ms: 80 };
    const first = message("first");
    const second = message("second");

    const results = await Promise.all([
      sendControlCommand(child.state, first, fast),
      sendControlCommand(child.state, second, fast),
    ]);

    expect(results.map((result) => result.status)).toEqual(["acked", "acked"]);
    const acks = fixture.sent.filter((frame) => frame.type === "ack");
    expect(
      acks.map((frame) => [
        frame.key === first.key ? "first" : "second",
        frame.status,
      ]),
    ).toEqual([
      ["second", "deferred"],
      ["first", "accepted"],
      ["second", "accepted"],
    ]);
    expect(fixture.handedOff.map((command) => command.key)).toEqual([
      first.key,
      second.key,
    ]);
  });
});

describe("control channel outcomes from the merged endpoint protocol", () => {
  it("waits the protocol's parent ack window by default", () => {
    expect(DEFAULT_CONTROL_CHANNEL_TIMEOUTS.ackMs).toBe(PARENT_ACK_TIMEOUT_MS);
    expect(DEFAULT_CONTROL_CHANNEL_TIMEOUTS.ackMs).toBeGreaterThan(
      HANDOFF_CONFIRM_TIMEOUT_MS,
    );
  });

  it("reports the child's unconfirmed ack without fallback, also on retry", async () => {
    const child = makeChild();
    issueKey(child);
    const fixture = await startFixture(child);
    fixture.mode = { kind: "unconfirmed", ms: 20 };
    const command = message("maybe");

    const result = await sendControlCommand(child.state, command, fast);
    const retry = await sendControlCommand(child.state, command, fast);

    for (const outcome of [result, retry]) {
      expect(outcome).toEqual({
        status: "unconfirmed",
        reason: "child_unconfirmed",
        instanceId: fixture.instanceId,
      });
      expect(controlChannelFallbackAllowed(outcome)).toBe(false);
    }
    expect(fixture.handedOff).toHaveLength(1);
  });

  it("surfaces a queued message cleared by abort as nacked aborted", async () => {
    const child = makeChild();
    issueKey(child);
    const fixture = await startFixture(child);
    fixture.held = true;
    const options = {
      ...fast,
      timeouts: { ...fast.timeouts, ackMs: 2_000 },
    };

    const queued = sendControlCommand(child.state, message("queued"), options);
    await vi.waitFor(() =>
      expect(fixture.sent.some((frame) => frame.type === "ack")).toBe(true),
    );
    const abort = await sendControlCommand(
      child.state,
      { op: "abort", key: newCommandKey() },
      options,
    );

    expect(abort).toMatchObject({ status: "acked", ack: "accepted" });
    await expect(queued).resolves.toEqual({
      status: "nacked",
      code: "aborted",
      instanceId: fixture.instanceId,
    });
    expect(fixture.handedOff).toHaveLength(0);
  });

  it("passes sessionLive through while the child is unbound", async () => {
    const child = makeChild();
    issueKey(child);
    const fixture = await startFixture(child);
    fixture.bound = false;

    await expect(
      queryControlChannelState(child.state, {}, fast),
    ).resolves.toMatchObject({
      status: "ok",
      reply: { sessionLive: false, activeTurnId: null },
    });
  });
});

describe("control channel command deadline", () => {
  it("gives a retried frame the full ack window past the deadline", async () => {
    const child = makeChild();
    issueKey(child);
    const fixture = await startFixture(child);
    fixture.mode = {
      kind: "drop_before_handoff",
      then: { kind: "slow", ms: 400 },
    };

    const result = await sendControlCommand(child.state, message(), {
      ...fast,
      timeouts: { ...fast.timeouts, sendDeadlineMs: 300, ackMs: 1_000 },
      reconnectDelaysMs: [10, 20],
    });

    expect(result).toMatchObject({ status: "acked", ack: "accepted" });
    expect(fixture.received).toHaveLength(2);
    expect(fixture.handedOff).toHaveLength(1);
  });

  it("bounds connect plus handshake by the deadline and never writes late", async () => {
    const child = makeChild();
    issueKey(child);
    const received: unknown[] = [];
    let instance = "";
    let openHelloGate!: () => void;
    const helloGate = new Promise<void>((resolve) => {
      openHelloGate = resolve;
    });
    const descriptor = await scriptedEndpoint(
      child,
      (nonce, auth) => {
        if (!auth) {
          return {
            hello: [
              {
                type: "hello",
                v: { min: 1, max: 1 },
                instance,
                childId: child.id,
                nonce,
              },
            ],
          };
        }
        const transcript = {
          instance,
          childId: child.id,
          childNonce: nonce,
          parentNonce: auth.nonce,
          version: auth.v,
        };
        return {
          afterAuth: [
            {
              type: "welcome",
              mac: serverProof(child.key, transcript, 4096),
              maxFrame: 4096,
              eventsSize: 0,
            },
          ],
        };
      },
      received,
      helloGate,
    );
    instance = descriptor.instanceId;
    const { writeChannelDescriptor } =
      await import("../src/control-channel-paths");
    writeChannelDescriptor(child.artifactDir, descriptor);

    // The hello waits on the gate, so the deadline must end the attempt.
    const result = await sendControlCommand(child.state, message(), {
      ...fast,
      timeouts: {
        ...fast.timeouts,
        connectMs: 1_000,
        handshakeMs: 2_000,
        sendDeadlineMs: 150,
      },
    });

    expect(result).toEqual({ status: "not_sent", reason: "connect_failed" });
    expect(received).toEqual([]);
    openHelloGate();
    // The background handshake completes, but no command frame follows.
    await vi.waitFor(() =>
      expect(received).toEqual([expect.objectContaining({ type: "auth" })]),
    );
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(received).toHaveLength(1);
  });
});
