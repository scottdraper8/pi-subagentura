/**
 * The parent client against the real child endpoint inside a real Pi
 * AgentSession (only the model provider is a faux). Both sides use their
 * production modules; only the runtime directory and timeouts are injected.
 */
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
} from "node:fs";
import { createConnection, createServer, type Socket } from "node:net";
import { basename, join } from "node:path";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { requestArtifactPoll } from "../src/artifact-poller";
import {
  acquireRuntimeChildArtifactOwnership,
  CHILD_ARTIFACT_BOOTSTRAP_ENV,
  resetRuntimeChildArtifactOwnershipForTests,
  writeChildArtifactBootstrap,
} from "../src/child-artifact-ownership";
import { registerChildProtocol } from "../src/child-protocol";
import {
  closeAllControlChannels,
  controlChannelKeyDirectory,
  maintainControlChannels,
  queryControlChannelState,
  sendControlCommand,
  type ControlChannelClientOptions,
} from "../src/control-channel-client";
import {
  registerChildControlEndpoint,
  resetControlChannelEndpointForTests,
  ringChildControlBell,
  type EndpointOpenResult,
} from "../src/control-channel-endpoint";
import {
  readChannelDescriptor,
  writeChannelDescriptor,
  writeChannelKey,
} from "../src/control-channel-paths";
import { newChannelKey, newCommandKey } from "../src/control-channel-protocol";
import type { InteractiveSubagentState } from "../src/interactive-tmux";
import {
  clearSessionScopes,
  createSessionScope,
  registerSessionScope,
  sessionOwner,
  type SessionScope,
} from "../src/session-scope";
import {
  createPiSessionHarness,
  type PiSessionHarness,
} from "./helpers/pi-session-harness";

const repoRoot = new URL("..", import.meta.url).pathname;
const CHILD_ID = "c1d2e3f4a5b60718";
const uid = process.getuid!();

let root: string;
let runtimeDir: string;
let artifactDir: string;
let key: Buffer;
let parent: SessionScope;
let state: InteractiveSubagentState;
const harnesses: PiSessionHarness[] = [];
const releases: (() => void)[] = [];

const client: ControlChannelClientOptions = {
  enabled: true,
  timeouts: { ackMs: 5_000 },
};

beforeEach(() => {
  root = realpathSync(mkdtempSync("/tmp/pisa-ce-"));
  runtimeDir = join(root, "run");
  mkdirSync(runtimeDir, { mode: 0o700 });
  artifactDir = join(root, "artifacts", CHILD_ID);
  mkdirSync(artifactDir, { recursive: true, mode: 0o700 });
  key = newChannelKey();
  writeChannelKey(
    controlChannelKeyDirectory(artifactDir)!,
    artifactDir,
    key,
    uid,
  );
  resetRuntimeChildArtifactOwnershipForTests();
  clearSessionScopes();
  parent = createSessionScope({} as never);
  parent.lifecycle = "started";
  registerSessionScope(parent);
  state = {
    id: CHILD_ID,
    name: "child",
    task: "t",
    paneId: "%1",
    sessionFile: join(root, "child.jsonl"),
    cwd: root,
    startedAt: Date.now() - 60_000,
    mux: "tmux",
    status: "running",
    attachCommand: "",
    selectPaneCommand: "",
    launchScriptFile: "",
    artifactDir,
    sessionOwner: sessionOwner(parent),
  };
  parent.interactiveStates.set(CHILD_ID, state);
});

afterEach(() => {
  for (const release of releases.splice(0)) release();
  closeAllControlChannels();
  for (const harness of harnesses.splice(0)) harness.dispose();
  resetControlChannelEndpointForTests();
  resetRuntimeChildArtifactOwnershipForTests();
  clearSessionScopes();
  rmSync(root, { recursive: true, force: true });
});

interface ChildOptions {
  readonly confirmTimeoutMs?: number;
  /** An earlier extension's input handler, ahead of the endpoint's. */
  readonly onInput?: (text: string) => Promise<void> | "handled" | void;
}

/** A real Pi child running the child protocol and the endpoint. */
async function startChild(options: ChildOptions = {}): Promise<{
  harness: PiSessionHarness;
  instanceId: string;
}> {
  const previousArtifactDir = process.env.ARTIFACT_DIR;
  process.env.ARTIFACT_DIR = artifactDir;
  process.env[CHILD_ARTIFACT_BOOTSTRAP_ENV] = writeChildArtifactBootstrap(
    artifactDir,
    { channelKey: Buffer.from(key) },
  );
  let opened: Promise<EndpointOpenResult> | undefined;
  const earlierInput = (pi: ExtensionAPI) => {
    pi.on("input", async (event) => {
      const verdict = await options.onInput?.(event.text);
      return verdict === "handled"
        ? { action: "handled" as const }
        : { action: "continue" as const };
    });
  };
  const childExtension = (pi: ExtensionAPI) => {
    const ownership = acquireRuntimeChildArtifactOwnership();
    if (!ownership) throw new Error("child ownership was not acquired");
    registerChildProtocol(pi, ownership, {
      onArtifactAppended: (kind) => ringChildControlBell(ownership, kind),
    });
    const scope = { id: 9_001, generation: 1, lifecycle: "started" } as any;
    opened = registerChildControlEndpoint(pi, ownership, scope, {
      runtimeDir,
      ...(options.confirmTimeoutMs === undefined
        ? {}
        : { confirmTimeoutMs: options.confirmTimeoutMs }),
    });
  };
  let harness: PiSessionHarness;
  try {
    harness = await createPiSessionHarness(repoRoot, {
      inlineExtensions: [earlierInput, childExtension],
      bindExtensionLifecycle: true,
    });
  } finally {
    if (previousArtifactDir === undefined) delete process.env.ARTIFACT_DIR;
    else process.env.ARTIFACT_DIR = previousArtifactDir;
    delete process.env[CHILD_ARTIFACT_BOOTSTRAP_ENV];
  }
  harnesses.push(harness);
  const result = await opened;
  if (!result?.ok) throw new Error(`endpoint did not open: ${result?.reason}`);
  return { harness, instanceId: result.instanceId };
}

/** Answers every model request until Pi settles. */
async function drain(session: PiSessionHarness): Promise<void> {
  let answered = 0;
  for (;;) {
    await vi.waitFor(
      () =>
        expect(
          session.contexts.length > answered || session.session.isIdle,
        ).toBe(true),
      { timeout: 5_000 },
    );
    if (session.contexts.length > answered) {
      session.completeNext(`reply ${answered}`);
      answered++;
      continue;
    }
    await session.session.waitForIdle();
    if (session.contexts.length === answered) return;
  }
}

function text(value: string, key = newCommandKey()) {
  return {
    op: "message" as const,
    key,
    text: value,
    deliverAs: "steer" as const,
  };
}

describe("parent client against the real child endpoint", () => {
  it("hands off a message, answers a retry as a duplicate, and reports it by key", async () => {
    const child = await startChild();
    const command = text("hello from the parent");

    const first = await sendControlCommand(state, command, client);
    const retry = await sendControlCommand(state, command, client);
    const status = await queryControlChannelState(
      state,
      { keys: [command.key, newCommandKey()] },
      client,
    );
    await drain(child.harness);

    expect(first).toMatchObject({
      status: "acked",
      ack: "accepted",
      startedTurn: true,
      instanceId: child.instanceId,
    });
    expect(retry).toMatchObject({
      status: "acked",
      ack: "duplicate",
      startedTurn: true,
    });
    expect(status).toMatchObject({
      status: "ok",
      instanceId: child.instanceId,
      reply: {
        sessionLive: true,
        commands: [
          { key: command.key, state: "handed_off", startedTurn: true },
          { state: "unknown" },
        ],
      },
    });
  });

  it("reports a hand-off the child never observed as child_unconfirmed", async () => {
    await startChild({
      confirmTimeoutMs: 200,
      onInput: (value) => (value === "swallowed" ? "handled" : undefined),
    });
    const command = text("swallowed");

    const result = await sendControlCommand(state, command, client);
    const retry = await sendControlCommand(state, command, client);

    for (const outcome of [result, retry]) {
      expect(outcome).toMatchObject({
        status: "unconfirmed",
        reason: "child_unconfirmed",
      });
    }
  });

  it("aborts only the turn named by ifTurnId", async () => {
    const child = await startChild();
    await sendControlCommand(state, text("long turn"), client);
    await vi.waitFor(() => expect(child.harness.contexts).toHaveLength(1));
    const turnId = await vi.waitFor(async () => {
      const reply = await queryControlChannelState(state, {}, client);
      if (reply.status !== "ok" || reply.reply.activeTurnId === null) {
        throw new Error("turn not bound yet");
      }
      return reply.reply.activeTurnId;
    });

    const mismatch = await sendControlCommand(
      state,
      { op: "abort", key: newCommandKey(), ifTurnId: `${turnId}-other` },
      client,
    );
    expect(mismatch).toMatchObject({
      status: "nacked",
      code: "precondition_failed",
    });
    expect(child.harness.session.agent.signal?.aborted).toBe(false);

    const matching = await sendControlCommand(
      state,
      { op: "abort", key: newCommandKey(), ifTurnId: turnId },
      client,
    );
    expect(matching).toMatchObject({ status: "acked", ack: "accepted" });
    expect(child.harness.session.agent.signal?.aborted).toBe(true);
    child.harness.completeNext("late");
    await child.harness.session.waitForIdle();
  });

  it("turns bells into targeted artifact polls that drain the child's log", async () => {
    const child = await startChild();
    const requested: string[][] = [];
    await maintainControlChannels(sessionOwner(parent), {
      ...client,
      requestPoll: (owner, ids) => {
        requested.push([...ids]);
        void requestArtifactPoll(owner, ids);
      },
    });

    await sendControlCommand(state, text("start a turn"), client);

    await vi.waitFor(() => expect(requested).toContainEqual([CHILD_ID]));
    // The poller, not the bell, advanced the cursor and bound the turn.
    await vi.waitFor(() => expect(state.activeTurnId).toBeTypeOf("string"));
    expect(state.eventByteCursor).toBeGreaterThan(0);
    await drain(child.harness);
  });

  it("reports a graceful endpoint restart mid-hand-off as child_unconfirmed", async () => {
    const blocked = await blockedChild();
    const pending = sendControlCommand(state, text("blocked"), {
      ...client,
      timeouts: { ackMs: 20_000 },
    });
    await blocked.reached;

    // A clean shutdown settles the in-flight hand-off before saying bye.
    resetControlChannelEndpointForTests();

    await expect(pending).resolves.toEqual({
      status: "unconfirmed",
      reason: "child_unconfirmed",
      instanceId: blocked.child.instanceId,
    });
  });

  it("refuses to resend to a restarted endpoint with a new instance", async () => {
    const blocked = await blockedChild();
    // A crash looks like a dropped connection with no reply; a proxy in
    // front of the endpoint lets the test cut it without the endpoint's
    // orderly close.
    const proxy = await proxyEndpoint();
    const pending = sendControlCommand(state, text("blocked"), {
      ...client,
      timeouts: { ackMs: 20_000, sendDeadlineMs: 10_000 },
      reconnectDelaysMs: [200, 400, 800, 1_600, 3_200],
    });
    await blocked.reached;

    proxy.crash();
    // The child process restarts: same artifact dir and key, new instance.
    resetControlChannelEndpointForTests();
    blocked.release();
    blocked.child.harness.dispose();
    harnesses.splice(harnesses.indexOf(blocked.child.harness), 1);
    resetRuntimeChildArtifactOwnershipForTests();
    const second = await startChild();

    expect(second.instanceId).not.toBe(blocked.child.instanceId);
    await expect(pending).resolves.toEqual({
      status: "unconfirmed",
      reason: "instance_changed",
      instanceId: blocked.child.instanceId,
    });
  });
});

/** A child whose earlier input handler holds the text "blocked". */
async function blockedChild() {
  let seen!: () => void;
  const reached = new Promise<void>((resolve) => {
    seen = resolve;
  });
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  releases.push(release);
  const child = await startChild({
    onInput: (value) => {
      if (value !== "blocked") return;
      seen();
      return gate;
    },
  });
  return { child, reached, release };
}

/**
 * Rewrites channel.json to a proxy socket in another private directory with
 * the same instance id, so the client still authenticates to the endpoint.
 */
async function proxyEndpoint(): Promise<{ crash(): void }> {
  const read = readChannelDescriptor(artifactDir, uid);
  if (!read.ok) throw new Error(read.reason);
  const proxyDir = join(root, "proxy");
  mkdirSync(proxyDir, { mode: 0o700 });
  const path = join(proxyDir, basename(read.descriptor.socketPath));
  const sockets = new Set<Socket>();
  const server = createServer((downstream) => {
    const upstream = createConnection({ path: read.descriptor.socketPath });
    for (const socket of [downstream, upstream]) {
      sockets.add(socket);
      socket.on("error", () => {});
      socket.on("close", () => {
        downstream.destroy();
        upstream.destroy();
      });
    }
    downstream.pipe(upstream);
    upstream.pipe(downstream);
  });
  await new Promise<void>((resolve) => server.listen(path, resolve));
  chmodSync(path, 0o600);
  writeChannelDescriptor(artifactDir, { ...read.descriptor, socketPath: path });
  releases.push(() => server.close());
  return {
    crash() {
      server.close();
      for (const socket of sockets) socket.destroy();
    },
  };
}
