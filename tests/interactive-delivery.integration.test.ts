/**
 * The parent's send and status tools against the real child endpoint inside
 * a real Pi AgentSession (only the model provider is a faux). The parent side
 * is the registered extension with its production client defaults; only the
 * child's runtime directory is injected. The multiplexer send-keys helper is
 * a spy that must never run while the channel is available.
 */
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { join } from "node:path";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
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
} from "../src/control-channel-client";
import {
  registerChildControlEndpoint,
  resetControlChannelEndpointForTests,
  ringChildControlBell,
  type EndpointOpenResult,
} from "../src/control-channel-endpoint";
import { writeChannelKey } from "../src/control-channel-paths";
import { newChannelKey } from "../src/control-channel-protocol";
import type { InteractiveSubagentState } from "../src/interactive-tmux";
import { __setTmuxMultiplexer, type Multiplexer } from "../src/multiplexer";
import {
  clearSessionScopes,
  getSessionScopes,
  sessionOwner,
  type SessionScope,
} from "../src/session-scope";
import { createTelemetrySession } from "../src/telemetry";
import {
  createPiSessionHarness,
  type PiSessionHarness,
} from "./helpers/pi-session-harness";

const { sendToPane } = vi.hoisted(() => ({ sendToPane: vi.fn() }));

vi.mock("../src/interactive-tmux", async (importOriginal) => {
  const actual =
    await importOriginal<typeof import("../src/interactive-tmux")>();
  return { ...actual, sendCommandToPane: sendToPane };
});

import registerExtension from "../src/subagent";

const repoRoot = new URL("..", import.meta.url).pathname;
const CHILD_ID = "c1d2e3f4a5b60718";
const KEYLESS_ID = "0a1b2c3d4e5f6071";
const uid = process.getuid!();

let root: string;
let runtimeDir: string;
let artifactDir: string;
let key: Buffer;
let parent: SessionScope;
let tools: Map<string, ToolDefinition>;
let state: InteractiveSubagentState;
let payloads: Array<{ event?: string; properties?: Record<string, unknown> }>;
const harnesses: PiSessionHarness[] = [];

interface ToolResult {
  content: Array<{ type: string; text: string }>;
  details: Record<string, unknown>;
  structuredContent?: Record<string, unknown>;
  isError?: boolean;
}
interface ToolDefinition {
  name: string;
  execute(
    toolCallId: string,
    params: Record<string, unknown>,
    signal?: AbortSignal,
    onUpdate?: unknown,
    ctx?: unknown,
  ): Promise<ToolResult>;
}

function setupParent(): void {
  const api = {
    registerTool: vi.fn(),
    registerMessageRenderer: vi.fn(),
    registerFlag: vi.fn(),
    registerCommand: vi.fn(),
    registerShortcut: vi.fn(),
    getFlag: vi.fn().mockReturnValue(undefined),
    sendMessage: vi.fn(),
    sendUserMessage: vi.fn(),
    on: vi.fn(),
  };
  const extensionApi = api as unknown as ExtensionAPI;
  registerExtension(extensionApi);
  const scope = getSessionScopes().find((entry) => entry.pi === extensionApi);
  if (!scope) throw new Error("extension did not register a session scope");
  scope.lifecycle = "started";
  scope.cwd = root;
  scope.sessionManager = { getSessionId: () => "delivery-parent-session" };
  scope.telemetry = createTelemetrySession(true);
  parent = scope;
  tools = new Map(
    api.registerTool.mock.calls.map(([tool]) => [tool.name, tool]),
  );
}

function registerState(
  id: string,
  dir: string,
  overrides: Partial<InteractiveSubagentState> = {},
): InteractiveSubagentState {
  const value: InteractiveSubagentState = {
    id,
    name: "child",
    task: "t",
    paneId: "%1",
    sessionFile: join(root, `${id}.jsonl`),
    cwd: root,
    startedAt: Date.now() - 60_000,
    mux: "tmux",
    status: "idle",
    attachCommand: "",
    selectPaneCommand: "",
    launchScriptFile: "",
    artifactDir: dir,
    sessionOwner: sessionOwner(parent),
    ...overrides,
  };
  parent.interactiveStates.set(id, value);
  return value;
}

beforeEach(() => {
  root = realpathSync(mkdtempSync("/tmp/pisa-sd-"));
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
  vi.clearAllMocks();
  resetRuntimeChildArtifactOwnershipForTests();
  clearSessionScopes();
  setupParent();
  state = registerState(CHILD_ID, artifactDir);
  payloads = [];
  // Pane liveness stays with the multiplexer; the fake pane is alive.
  __setTmuxMultiplexer({
    getPaneLiveness: () => "alive" as const,
  } as unknown as Multiplexer);
  vi.spyOn(globalThis, "fetch").mockImplementation(async (_input, init) => {
    payloads.push(JSON.parse(String(init?.body)));
    return new Response(null, { status: 200 });
  });
});

afterEach(() => {
  __setTmuxMultiplexer(undefined);
  closeAllControlChannels();
  for (const harness of harnesses.splice(0)) harness.dispose();
  resetControlChannelEndpointForTests();
  resetRuntimeChildArtifactOwnershipForTests();
  clearSessionScopes();
  vi.restoreAllMocks();
  rmSync(root, { recursive: true, force: true });
});

/** A real Pi child running the child protocol and the endpoint. */
async function startChild(): Promise<PiSessionHarness> {
  const previousArtifactDir = process.env.ARTIFACT_DIR;
  process.env.ARTIFACT_DIR = artifactDir;
  process.env[CHILD_ARTIFACT_BOOTSTRAP_ENV] = writeChildArtifactBootstrap(
    artifactDir,
    { channelKey: Buffer.from(key) },
  );
  let opened: Promise<EndpointOpenResult> | undefined;
  const childExtension = (pi: ExtensionAPI) => {
    const ownership = acquireRuntimeChildArtifactOwnership();
    if (!ownership) throw new Error("child ownership was not acquired");
    registerChildProtocol(pi, ownership, {
      onArtifactAppended: (kind) => ringChildControlBell(ownership, kind),
    });
    const childScope = {
      id: 9_101,
      generation: 1,
      lifecycle: "started",
    } as never;
    opened = registerChildControlEndpoint(pi, ownership, childScope, {
      runtimeDir,
    });
  };
  let harness: PiSessionHarness;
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
  harnesses.push(harness);
  const result = await opened;
  if (!result?.ok) throw new Error(`endpoint did not open: ${result?.reason}`);
  return harness;
}

/** Answers every model request after the first `answered` until Pi settles. */
async function drain(child: PiSessionHarness, answered = 0): Promise<void> {
  for (;;) {
    await vi.waitFor(
      () =>
        expect(child.contexts.length > answered || child.session.isIdle).toBe(
          true,
        ),
      { timeout: 5_000 },
    );
    if (child.contexts.length > answered) {
      child.completeNext(`reply ${answered}`);
      answered++;
      continue;
    }
    await child.session.waitForIdle();
    if (child.contexts.length === answered) return;
  }
}

function userTexts(child: PiSessionHarness): string[] {
  const last = child.contexts.at(-1);
  return (last?.messages ?? [])
    .filter((message) => message.role === "user")
    .map((message) => JSON.stringify(message.content));
}

function send(toolCallId: string, params: Record<string, unknown>) {
  return tools
    .get("send_interactive_subagent_message")!
    .execute(toolCallId, { id: CHILD_ID, ...params });
}

const toolCtx = { ui: { setStatus: () => {}, setWidget: () => {} } };

function messageSentPayloads() {
  return payloads.filter(
    (payload) => payload.event === "pi_subagentura_interactive_message_sent",
  );
}

describe("send tool through the real control channel", () => {
  it("delivers literal text, keys each invocation, and counts a reused tool-call id once", async () => {
    const child = await startChild();

    const first = await send("call-literal", { message: "/reload now" });
    await drain(child);
    // A provider may reuse a tool-call id for a new request.
    const reused = await send("call-literal", { message: "second request" });
    await drain(child, 1);

    expect(first.isError).toBeFalsy();
    expect(first.details).toMatchObject({
      status: "sent",
      delivery: "channel",
      ack: "accepted",
      startedTurn: true,
      mode: "auto",
    });
    expect(first.content[0]!.text).toContain("through the control channel");
    // A fresh key: the child dispatches the new request instead of
    // answering it as a duplicate of the first.
    expect(reused.details).toMatchObject({
      status: "sent",
      delivery: "channel",
      ack: "accepted",
    });
    expect(reused.details.commandKey).not.toBe(first.details.commandKey);
    expect(child.contexts).toHaveLength(2);
    // Literal on the channel: Pi did not run /reload, the model saw it.
    expect(userTexts(child).join("\n")).toContain("/reload now");
    expect(userTexts(child).join("\n")).toContain("second request");
    expect(sendToPane).not.toHaveBeenCalled();
    // A new turn from an idle child resets the completion policy.
    expect(state.completionPolicy).toBe("each");
    // Telemetry stays deduplicated by tool-call id.
    expect(messageSentPayloads()).toHaveLength(1);
    expect(messageSentPayloads()[0]?.properties).toMatchObject({
      direction: "parent_to_child",
      transport: "channel",
      count: 1,
      schema_version: 11,
    });
  });

  it("delivers follow_up mode and reports the child's state in status live", async () => {
    const child = await startChild();

    const sent = await send("call-follow-up", {
      message: "queued work",
      mode: "follow_up",
    });
    await drain(child);
    const status = await tools
      .get("get_interactive_subagent_status")!
      .execute(
        "call-status",
        { jobId: CHILD_ID },
        undefined,
        undefined,
        toolCtx,
      );

    expect(sent.details).toMatchObject({
      status: "sent",
      delivery: "channel",
      mode: "follow_up",
    });
    const live = (
      status.structuredContent?.subagents as Array<Record<string, unknown>>
    )[0]?.live;
    expect(live).toMatchObject({
      channel: { connected: true },
      session: { sessionLive: true, isIdle: true, activeTurnId: null },
      recentCommands: [
        {
          key: sent.details.commandKey,
          op: "message",
          mode: "follow_up",
          sent: "accepted",
          outcome: "handed_off",
          startedTurn: true,
        },
      ],
    });
    expect(status.content[0]!.text).toContain(
      "Control channel (advisory): connected",
    );
    expect(sendToPane).not.toHaveBeenCalled();
  });

  it("aborts only the turn named by ifTurnId", async () => {
    const child = await startChild();
    await send("call-long", { message: "long turn" });
    await vi.waitFor(() => expect(child.contexts).toHaveLength(1));
    const turnId = await vi.waitFor(async () => {
      const status = await tools
        .get("get_interactive_subagent_status")!
        .execute(
          "call-status",
          { jobId: CHILD_ID },
          undefined,
          undefined,
          toolCtx,
        );
      const live = (
        status.structuredContent?.subagents as Array<{
          live?: { session?: { activeTurnId: string | null } };
        }>
      )[0]?.live;
      const active = live?.session?.activeTurnId;
      if (!active) throw new Error("turn not bound yet");
      return active;
    });

    const mismatch = await send("call-abort-other", {
      abort: true,
      ifTurnId: `${turnId}-other`,
    });
    expect(mismatch).toMatchObject({
      isError: true,
      details: { status: "rejected", code: "precondition_failed" },
    });
    expect(child.session.agent.signal?.aborted).toBe(false);

    const aborted = await send("call-abort", { abort: true, ifTurnId: turnId });
    expect(aborted.details).toMatchObject({
      status: "aborted",
      delivery: "channel",
      ifTurnId: turnId,
    });
    expect(child.session.agent.signal?.aborted).toBe(true);
    child.completeNext("late");
    await child.session.waitForIdle();
    expect(sendToPane).not.toHaveBeenCalled();
    // Aborts are not messages.
    expect(messageSentPayloads()).toHaveLength(1);
  });
});

describe("send tool without a channel", () => {
  it("keeps status output unchanged while the channel is disabled", async () => {
    vi.stubEnv("PI_SUBAGENTURA_CONTROL_CHANNEL", "0");
    try {
      const status = await tools
        .get("get_interactive_subagent_status")!
        .execute(
          "call-status-off",
          { jobId: CHILD_ID },
          undefined,
          undefined,
          toolCtx,
        );

      expect(status.content[0]!.text).not.toContain("Control channel");
      expect(
        (status.structuredContent?.subagents as Array<object>)[0],
      ).not.toHaveProperty("live");
      expect((status.details.subagents as Array<object>)[0]).not.toHaveProperty(
        "live",
      );
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("falls back to the pane for auto mode and refuses follow_up and abort", async () => {
    // Outside the session artifacts layout, so the parent issued no key.
    const keyless = registerState(KEYLESS_ID, join(root, "loose", KEYLESS_ID), {
      activeTurnId: "turn-observed",
    });
    const execute = (toolCallId: string, params: Record<string, unknown>) =>
      tools
        .get("send_interactive_subagent_message")!
        .execute(toolCallId, { id: KEYLESS_ID, ...params });

    const followUp = await execute("call-k1", {
      message: "later",
      mode: "follow_up",
    });
    const abort = await execute("call-k2", { abort: true });
    expect(sendToPane).not.toHaveBeenCalled();
    const auto = await execute("call-k3", { message: "now" });

    expect(followUp).toMatchObject({
      isError: true,
      details: { status: "channel_required", reason: "no_key" },
    });
    expect(abort).toMatchObject({
      isError: true,
      details: { status: "channel_required", reason: "no_key" },
    });
    expect(auto.details).toMatchObject({
      status: "sent",
      delivery: "mux",
      fallbackReason: "no_key",
    });
    expect(auto.content[0]!.text).not.toContain("control channel");
    expect(sendToPane).toHaveBeenCalledExactlyOnceWith(
      keyless,
      expect.stringMatching(/^now \[MANDATORY COMPLETION PROTOCOL/),
    );
    expect(messageSentPayloads()).toMatchObject([
      { properties: { transport: "mux" } },
    ]);
  });

  it("rejects abort combined with a message and ifTurnId without abort", async () => {
    const combined = await send("call-bad-1", {
      abort: true,
      message: "and this",
    });
    const stray = await send("call-bad-2", {
      message: "hi",
      ifTurnId: "turn",
    });

    for (const result of [combined, stray]) {
      expect(result).toMatchObject({
        isError: true,
        details: { status: "invalid_request" },
      });
    }
    expect(sendToPane).not.toHaveBeenCalled();
  });
});
