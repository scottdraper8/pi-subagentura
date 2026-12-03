/**
 * Drives the child control endpoint inside a real Pi AgentSession from the
 * SDK dev dependency. Only the model provider is a faux; prompt(), input
 * handlers, streaming state, steering and follow-up queues, and abort are
 * Pi's own, so the hand-off confirmation is checked against real behavior.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { join } from "node:path";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import {
  acquireRuntimeChildArtifactOwnership,
  CHILD_ARTIFACT_BOOTSTRAP_ENV,
  resetRuntimeChildArtifactOwnershipForTests,
  writeChildArtifactBootstrap,
} from "../src/child-artifact-ownership";
import { registerChildProtocol } from "../src/child-protocol";
import {
  registerChildControlEndpoint,
  resetControlChannelEndpointForTests,
  ringChildControlBell,
  type EndpointOpenResult,
} from "../src/control-channel-endpoint";
import {
  newChannelKey,
  newCommandKey,
  newCorrelationId,
} from "../src/control-channel-protocol";
import {
  connectClient,
  message,
  type TestClient,
} from "./helpers/control-channel-test-client";
import {
  createPiSessionHarness,
  type PiSessionHarness,
} from "./helpers/pi-session-harness";

const repoRoot = new URL("..", import.meta.url).pathname;
const CHILD_ID = "a1b2c3d4e5f60718";

let root: string;
let runtimeDir: string;
let artifactDir: string;
let harness: PiSessionHarness | undefined;
let connected: TestClient | undefined;

beforeEach(() => {
  // Short paths keep the socket within the 100-byte sun_path budget.
  root = realpathSync(mkdtempSync("/tmp/pisa-pi-"));
  runtimeDir = join(root, "run");
  mkdirSync(runtimeDir, { mode: 0o700 });
  artifactDir = join(root, "artifacts", CHILD_ID);
  resetRuntimeChildArtifactOwnershipForTests();
});

afterEach(() => {
  connected?.close();
  connected = undefined;
  harness?.dispose();
  harness = undefined;
  resetControlChannelEndpointForTests();
  resetRuntimeChildArtifactOwnershipForTests();
  rmSync(root, { recursive: true, force: true });
});

/** A real Pi session whose only extension is the child protocol and endpoint. */
async function startChild(): Promise<{
  harness: PiSessionHarness;
  client: TestClient;
}> {
  const key = newChannelKey();
  const previousArtifactDir = process.env.ARTIFACT_DIR;
  process.env.ARTIFACT_DIR = artifactDir;
  process.env[CHILD_ARTIFACT_BOOTSTRAP_ENV] = writeChildArtifactBootstrap(
    artifactDir,
    { channelKey: key },
  );
  let opened: Promise<EndpointOpenResult> | undefined;
  const childExtension = (pi: ExtensionAPI) => {
    const ownership = acquireRuntimeChildArtifactOwnership();
    if (!ownership) throw new Error("child ownership was not acquired");
    registerChildProtocol(pi, ownership, {
      onArtifactAppended: (kind) => ringChildControlBell(ownership, kind),
    });
    const scope = { id: 1, generation: 1, lifecycle: "started" } as any;
    opened = registerChildControlEndpoint(pi, ownership, scope, {
      runtimeDir,
    });
  };
  try {
    harness = await createPiSessionHarness(repoRoot, {
      inlineExtensions: [childExtension],
      bindExtensionLifecycle: true,
    });
  } finally {
    if (previousArtifactDir === undefined) delete process.env.ARTIFACT_DIR;
    else process.env.ARTIFACT_DIR = previousArtifactDir;
    delete process.env[CHILD_ARTIFACT_BOOTSTRAP_ENV];
  }
  const result = await opened;
  if (!result?.ok) throw new Error(`endpoint did not open: ${result?.reason}`);
  connected = (await connectClient(result.socketPath, key)).client;
  return { harness, client: connected };
}

function userTexts(session: PiSessionHarness): string[] {
  return session.sessionManager
    .getEntries()
    .filter(
      (entry: any) =>
        entry.type === "message" && entry.message?.role === "user",
    )
    .map((entry: any) =>
      entry.message.content
        .filter((part: any) => part.type === "text")
        .map((part: any) => part.text)
        .join(""),
    );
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

async function ackFor(client: TestClient, id: string) {
  return client.next(
    "ack",
    (ack) => ack.id === id && ack.status !== "deferred",
    15_000,
  );
}

async function activeTurnId(client: TestClient): Promise<string | null> {
  const query = {
    type: "cmd" as const,
    op: "state" as const,
    id: newCorrelationId(),
  };
  client.send(query);
  const state = await client.next("state", (reply) => reply.id === query.id);
  return state.activeTurnId;
}

describe("child control endpoint in a real Pi session", () => {
  it("serializes hand-offs to an idle child so only the first starts a run", async () => {
    const { harness: child, client } = await startChild();
    const commands = [
      message("first idle message", "steer"),
      message("second message", "followUp"),
      message("third message", "steer"),
    ];

    for (const command of commands) client.send(command);
    const acks = [];
    for (const command of commands) acks.push(await ackFor(client, command.id));
    await drain(child);

    expect(acks.map((ack) => [ack.status, ack.startedTurn])).toEqual([
      ["accepted", true],
      ["accepted", false],
      ["accepted", false],
    ]);
    // Pi delivers steering before follow-ups; each text reaches it once.
    expect(userTexts(child).sort()).toEqual(
      ["first idle message", "second message", "third message"].sort(),
    );
    expect(child.contexts.length).toBeGreaterThanOrEqual(2);
  });

  it("steers and queues follow-ups into a running turn", async () => {
    const { harness: child, client } = await startChild();
    const start = message("start a turn");
    client.send(start);
    await expect(ackFor(client, start.id)).resolves.toMatchObject({
      startedTurn: true,
    });
    await vi.waitFor(() => expect(child.contexts).toHaveLength(1));

    const steer = message("steer it", "steer");
    const followUp = message("then follow up", "followUp");
    client.send(steer);
    client.send(followUp);

    await expect(ackFor(client, steer.id)).resolves.toMatchObject({
      status: "accepted",
      startedTurn: false,
    });
    await expect(ackFor(client, followUp.id)).resolves.toMatchObject({
      status: "accepted",
      startedTurn: false,
    });
    expect(child.session.isIdle).toBe(false);
    await drain(child);
    expect(userTexts(child)).toEqual([
      "start a turn",
      "steer it",
      "then follow up",
    ]);
  });

  it("answers a retried key as a duplicate without a second hand-off", async () => {
    const { harness: child, client } = await startChild();
    const command = message("only once");
    client.send(command);
    await ackFor(client, command.id);

    const retry = { ...command, id: newCorrelationId() };
    client.send(retry);

    await expect(ackFor(client, retry.id)).resolves.toMatchObject({
      status: "duplicate",
      startedTurn: true,
    });
    await drain(child);
    expect(userTexts(child)).toEqual(["only once"]);
  });

  it("aborts only the turn named by ifTurnId", async () => {
    const { harness: child, client } = await startChild();
    const start = message("long turn");
    client.send(start);
    await ackFor(client, start.id);
    await vi.waitFor(() => expect(child.contexts).toHaveLength(1));
    // The child protocol binds the persisted turn id on a deferred tick.
    const turnId = await vi.waitFor(async () => {
      const bound = await activeTurnId(client);
      if (bound === null) throw new Error("turn not bound yet");
      return bound;
    });

    const mismatch = {
      type: "cmd" as const,
      op: "abort" as const,
      id: newCorrelationId(),
      key: newCommandKey(),
      ifTurnId: `${turnId}-other`,
    };
    client.send(mismatch);
    await expect(client.next("nack")).resolves.toMatchObject({
      id: mismatch.id,
      code: "precondition_failed",
    });
    expect(child.session.isIdle).toBe(false);
    const runSignal = child.session.agent.signal;
    expect(runSignal?.aborted).toBe(false);

    const matching = {
      ...mismatch,
      id: newCorrelationId(),
      key: newCommandKey(),
      ifTurnId: turnId,
    };
    client.send(matching);
    await expect(ackFor(client, matching.id)).resolves.toMatchObject({
      status: "accepted",
      startedTurn: false,
    });
    expect(runSignal?.aborted).toBe(true);
    // The faux provider ignores the abort signal; a real provider ends its
    // stream. End it here, after which Pi must not start another request.
    child.completeNext("late");
    await child.session.waitForIdle();
    expect(child.session.isIdle).toBe(true);
    expect(child.contexts).toHaveLength(1);
    await expect(activeTurnId(client)).resolves.toBeNull();
  });
});
