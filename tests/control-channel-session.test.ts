/**
 * Session wiring for the parent control channel: reconnect after rehydrate,
 * bell-driven targeted ticks that reuse the last liveness diagnostic, and
 * channel teardown on shutdown, removal, and cancellation.
 */
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  appendEvent,
  appendInteractiveState,
  artifactPath,
  eventLogEndOffset,
} from "../src/artifact";
import { pollArtifactChanges } from "../src/artifact-poller";
import {
  closeAllControlChannels,
  controlChannelKeyDirectory,
  controlChannelSnapshot,
  maintainControlChannels,
} from "../src/control-channel-client";
import { writeChannelKey } from "../src/control-channel-paths";
import { newChannelKey, newInstanceId } from "../src/control-channel-protocol";
import {
  cancelInteractiveSubagent,
  removeInteractiveSubagentState,
  type InteractiveSubagentState,
} from "../src/interactive-tmux";
import { __setTmuxMultiplexer } from "../src/multiplexer";
import { registerSessionHandlers } from "../src/session-handlers";
import {
  clearSessionScopes,
  sessionOwner,
  type SessionScope,
} from "../src/session-scope";
import {
  startChildControlFixture,
  type ChildControlFixture,
} from "./helpers/control-channel-child-fixture";

const uid = process.getuid!();
const SESSION_ID = "parent-session";
let root: string;
let runtimeDir: string;
const fixtures: ChildControlFixture[] = [];

interface Started {
  readonly handlers: Map<string, Function[]>;
  readonly pi: Record<string, unknown>;
  readonly scope: SessionScope;
}

function startParent(): Started {
  const handlers = new Map<string, Function[]>();
  const pi = {
    on: vi.fn((name: string, handler: Function) => {
      handlers.set(name, [...(handlers.get(name) ?? []), handler]);
    }),
    appendEntry: vi.fn(),
    getFlag: vi.fn(() => undefined),
    sendMessage: vi.fn(),
    sendUserMessage: vi.fn(),
  };
  const scope = registerSessionHandlers(pi as never);
  const ctx = {
    cwd: root,
    ui: { setStatus: vi.fn(), setWidget: vi.fn(), notify: vi.fn() },
    sessionManager: {
      getSessionId: () => SESSION_ID,
      getEntries: () => [],
      getBranch: () => [],
    },
  };
  handlers.get("session_start")![0]({ reason: "startup" }, ctx);
  return { handlers, pi, scope };
}

async function persistedChild(): Promise<{
  id: string;
  artifactDir: string;
  fixture: ChildControlFixture;
}> {
  const id = `child-${newInstanceId()}`;
  const artifactDir = join(root, "session", "artifacts", id);
  mkdirSync(artifactDir, { recursive: true, mode: 0o700 });
  const key = newChannelKey();
  writeChannelKey(
    controlChannelKeyDirectory(artifactDir)!,
    artifactDir,
    key,
    uid,
  );
  appendInteractiveState(root, {
    id,
    paneId: `%${id}`,
    mux: "tmux",
    artifactDir,
    sessionFile: join(root, `${id}.jsonl`),
    parentSessionId: SESSION_ID,
    eventByteCursor: 0,
    pendingDeliveries: [],
    deliveryReceipts: [],
  });
  const fixture = await startChildControlFixture({
    runtimeDir,
    artifactDir,
    childId: id,
    key,
  });
  fixtures.push(fixture);
  return { id, artifactDir, fixture };
}

function stateOf(scope: SessionScope, id: string): InteractiveSubagentState {
  const state = scope.interactiveStates.get(id);
  if (!state) throw new Error(`state ${id} was not rehydrated`);
  return state;
}

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "pisa-session-"));
  runtimeDir = mkdtempSync("/tmp/pisa-s-");
  clearSessionScopes();
  (globalThis as any).__piSubagenturaInteractivePollerHandle = undefined;
});

afterEach(async () => {
  clearInterval((globalThis as any).__piSubagenturaInteractivePollerHandle);
  (globalThis as any).__piSubagenturaInteractivePollerHandle = undefined;
  closeAllControlChannels();
  for (const fixture of fixtures.splice(0)) await fixture.close();
  __setTmuxMultiplexer(undefined);
  clearSessionScopes();
  rmSync(root, { recursive: true, force: true });
  rmSync(runtimeDir, { recursive: true, force: true });
});

describe("control channel session wiring", () => {
  it("reconnects after rehydrate and drains bells without new mux probes", async () => {
    const probe = vi.fn(async () => "alive" as const);
    __setTmuxMultiplexer({
      getPaneLiveness: () => "alive",
      getPaneLivenessAsync: probe,
    } as never);
    const child = await persistedChild();

    const { scope } = startParent();
    await vi.waitFor(() => expect(child.fixture.authenticated()).toBe(1));
    const state = stateOf(scope, child.id);

    await pollArtifactChanges(scope.pi, sessionOwner(scope));
    expect(probe).toHaveBeenCalledTimes(1);

    const art = artifactPath(join(root, "session", "artifacts"), child.id);
    appendEvent(art, {
      version: 2,
      eventId: "event-bell-turn",
      turnId: "bell-turn",
      ts: 1,
      type: "turn_started",
      status: "running",
    });
    child.fixture.bell(eventLogEndOffset(art));

    await vi.waitFor(() => expect(state.activeTurnId).toBe("bell-turn"));
    expect(state.eventByteCursor).toBe(eventLogEndOffset(art));
    // The bell-triggered tick reused the full tick's liveness diagnostic.
    expect(probe).toHaveBeenCalledTimes(1);
  });

  it("closes the owner's channels at session shutdown", async () => {
    __setTmuxMultiplexer({
      getPaneLiveness: () => "alive",
      getPaneLivenessAsync: async () => "alive",
    } as never);
    const child = await persistedChild();
    const { handlers, scope } = startParent();
    await vi.waitFor(() => expect(child.fixture.authenticated()).toBe(1));
    const state = stateOf(scope, child.id);

    handlers.get("session_shutdown")![0](
      { reason: "quit" },
      { cwd: root, sessionManager: { getSessionId: () => SESSION_ID } },
    );

    await vi.waitFor(() => expect(child.fixture.authenticated()).toBe(0));
    expect(controlChannelSnapshot(state).connected).toBe(false);
  });

  it("closes every remaining channel when the last scope shuts down", async () => {
    __setTmuxMultiplexer({
      getPaneLiveness: () => "alive",
      getPaneLivenessAsync: async () => "alive",
    } as never);
    const child = await persistedChild();
    const { handlers, scope } = startParent();
    await vi.waitFor(() => expect(child.fixture.authenticated()).toBe(1));
    // A straggler neither removal nor any per-owner close can reach.
    const state = stateOf(scope, child.id);
    scope.interactiveStates.delete(child.id);
    state.sessionOwner = { id: 9_999, generation: 1 };

    handlers.get("session_shutdown")![0](
      { reason: "quit" },
      { cwd: root, sessionManager: { getSessionId: () => SESSION_ID } },
    );

    await vi.waitFor(() => expect(child.fixture.authenticated()).toBe(0));
  });

  it("closes a channel when its state is removed", async () => {
    __setTmuxMultiplexer({
      getPaneLiveness: () => "alive",
      getPaneLivenessAsync: async () => "alive",
    } as never);
    const child = await persistedChild();
    const { scope } = startParent();
    await vi.waitFor(() => expect(child.fixture.authenticated()).toBe(1));

    expect(removeInteractiveSubagentState(stateOf(scope, child.id))).toBe(true);

    await vi.waitFor(() => expect(child.fixture.authenticated()).toBe(0));
  });

  it("closes a channel when the child is cancelled", async () => {
    const killPane = vi.fn();
    __setTmuxMultiplexer({
      confirmsPaneStop: true,
      getPaneLiveness: () => "alive",
      getPaneLivenessAsync: async () => "alive",
      killPane,
    } as never);
    const child = await persistedChild();
    const { scope } = startParent();
    await vi.waitFor(() => expect(child.fixture.authenticated()).toBe(1));
    const state = stateOf(scope, child.id);

    cancelInteractiveSubagent(child.id, "cancel_interactive_subagent", state);

    expect(killPane).toHaveBeenCalled();
    expect(state.status).toBe("cancelled");
    await vi.waitFor(() => expect(child.fixture.authenticated()).toBe(0));
    // A cancelled child is never reconnected by maintenance.
    await maintainControlChannels(sessionOwner(scope));
    expect(child.fixture.authenticated()).toBe(0);
  });
});
