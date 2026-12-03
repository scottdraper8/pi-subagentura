/**
 * Requested artifact polls: bells ask for owner-scoped targeted ticks that
 * coalesce with the interval and reuse the last pane-liveness diagnostic.
 */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  ArtifactPollScheduler,
  pollArtifactChanges,
  requestArtifactPoll,
  type ArtifactPollScope,
} from "../src/artifact-poller";
import {
  appendCompletionEvent,
  appendEvent,
  artifactPath,
} from "../src/artifact";
import type { InteractiveSubagentState } from "../src/interactive-tmux";
import { __setTmuxMultiplexer } from "../src/multiplexer";
import {
  clearSessionScopes,
  createSessionScope,
  registerSessionScope,
  sessionOwner,
  type SessionScope,
} from "../src/session-scope";

const roots: string[] = [];
let scope: SessionScope;

function makeState(id: string): InteractiveSubagentState {
  const root = mkdtempSync(join(tmpdir(), "pi-subagentura-poll-request-"));
  roots.push(root);
  return {
    id,
    name: id,
    task: "t",
    paneId: `%${id}`,
    sessionFile: join(root, "session.jsonl"),
    cwd: root,
    startedAt: Date.now(),
    mux: "tmux",
    status: "running",
    attachCommand: "tmux attach",
    selectPaneCommand: "tmux select-pane",
    launchScriptFile: join(root, "launch.sh"),
    artifactDir: join(root, id),
  };
}

function register(state: InteractiveSubagentState): void {
  state.sessionOwner = sessionOwner(scope);
  scope.interactiveStates.set(state.id, state);
}

function artifactOf(state: InteractiveSubagentState) {
  return artifactPath(state.cwd, state.id);
}

function appendTurnStarted(state: InteractiveSubagentState, turnId: string) {
  appendEvent(artifactOf(state), {
    version: 2,
    eventId: `event-${turnId}`,
    turnId,
    ts: 1,
    type: "turn_started",
    status: "running",
  });
}

function appendDone(state: InteractiveSubagentState, turnId: string): void {
  appendCompletionEvent(artifactOf(state), {
    turnId,
    outcome: "done",
    source: "agent_settled",
  });
}

beforeEach(() => {
  clearSessionScopes();
  scope = createSessionScope({ sendMessage: vi.fn() } as never);
  scope.lifecycle = "started";
  scope.sessionManager = { getSessionId: () => "parent" };
  registerSessionScope(scope);
});

afterEach(() => {
  __setTmuxMultiplexer(undefined);
  clearSessionScopes();
  for (const root of roots.splice(0)) {
    rmSync(root, { recursive: true, force: true });
  }
});

describe("requestArtifactPoll", () => {
  it("reuses the last liveness diagnostic instead of probing again", async () => {
    const probe = vi.fn(async () => "alive" as const);
    __setTmuxMultiplexer({ getPaneLivenessAsync: probe } as never);
    const state = makeState("bell-child");
    register(state);
    appendTurnStarted(state, "turn-1");

    await pollArtifactChanges(scope.pi, sessionOwner(scope));
    expect(probe).toHaveBeenCalledTimes(1);
    expect(state.status).toBe("running");

    appendDone(state, "turn-1");
    await requestArtifactPoll(sessionOwner(scope), [state.id]);
    await requestArtifactPoll(sessionOwner(scope), [state.id]);

    expect(probe).toHaveBeenCalledTimes(1);
    // The completion was drained with the cached "alive" diagnostic.
    expect(state.status).toBe("idle");
    // Exactly one deterministic completion intent, despite two bell ticks.
    expect(state.pendingDeliveries).toHaveLength(1);

    await pollArtifactChanges(scope.pi, sessionOwner(scope));
    expect(probe).toHaveBeenCalledTimes(2);
  });

  it("drains the log without probing before any full tick", async () => {
    const probe = vi.fn(async () => "dead" as const);
    __setTmuxMultiplexer({ getPaneLivenessAsync: probe } as never);
    const state = makeState("early-bell");
    register(state);
    appendTurnStarted(state, "turn-1");

    await requestArtifactPoll(sessionOwner(scope), [state.id]);

    expect(probe).not.toHaveBeenCalled();
    expect(state.eventByteCursor).toBeGreaterThan(0);
    expect(state.activeTurnId).toBe("turn-1");
    // Status waits for a full tick's probe rather than guessing liveness.
    expect(state.status).toBe("running");
  });

  it("forgets the cached diagnostic when a later probe throws", async () => {
    let fail = false;
    const probe = vi.fn(async () => {
      if (fail) throw new Error("probe failed");
      return "alive" as const;
    });
    __setTmuxMultiplexer({ getPaneLivenessAsync: probe } as never);
    const state = makeState("flaky-probe");
    register(state);
    appendTurnStarted(state, "turn-1");
    await pollArtifactChanges(scope.pi, sessionOwner(scope));
    expect(state.status).toBe("running");

    fail = true;
    await pollArtifactChanges(scope.pi, sessionOwner(scope));
    expect(state.status).toBe("unknown");
    appendDone(state, "turn-1");
    await requestArtifactPoll(sessionOwner(scope), [state.id]);

    // A stale "alive" would have reported idle; without one, status waits.
    expect(state.status).toBe("unknown");
    expect(state.pendingDeliveries).toHaveLength(1);
  });

  it("walks only the requested states", async () => {
    __setTmuxMultiplexer({
      getPaneLivenessAsync: async () => "alive",
    } as never);
    const rung = makeState("rung");
    const quiet = makeState("quiet");
    register(rung);
    register(quiet);
    appendTurnStarted(rung, "turn-r");
    appendTurnStarted(quiet, "turn-q");

    await requestArtifactPoll(sessionOwner(scope), [rung.id]);

    expect(rung.eventByteCursor).toBeGreaterThan(0);
    expect(quiet.eventByteCursor ?? 0).toBe(0);
    await requestArtifactPoll(sessionOwner(scope), "all");
    expect(quiet.eventByteCursor).toBeGreaterThan(0);
  });

  it("debounces bells into one trailing tick over the union", async () => {
    vi.useFakeTimers();
    try {
      const probe = vi.fn(async () => "alive" as const);
      __setTmuxMultiplexer({ getPaneLivenessAsync: probe } as never);
      const first = makeState("first");
      const second = makeState("second");
      register(first);
      register(second);
      appendTurnStarted(first, "turn-a");
      appendTurnStarted(second, "turn-b");
      const owner = sessionOwner(scope);

      const a = requestArtifactPoll(owner, [first.id], { delayMs: 100 });
      const b = requestArtifactPoll(owner, [second.id], { delayMs: 100 });
      expect(first.eventByteCursor ?? 0).toBe(0);

      await vi.advanceTimersByTimeAsync(100);
      await Promise.all([a, b]);

      expect(first.eventByteCursor).toBeGreaterThan(0);
      expect(second.eventByteCursor).toBeGreaterThan(0);
      expect(probe).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });

  it("reruns a bell that arrives during an in-flight full tick", async () => {
    let release!: () => void;
    const blocked = new Promise<void>((resolve) => {
      release = resolve;
    });
    const probe = vi.fn(async () => {
      await blocked;
      return "alive" as const;
    });
    __setTmuxMultiplexer({ getPaneLivenessAsync: probe } as never);
    const state = makeState("rerun");
    register(state);
    const owner = sessionOwner(scope);

    const full = pollArtifactChanges(scope.pi, owner);
    await Promise.resolve();
    // The full tick has not read the log yet, but a bell must still see bytes
    // appended after it started, so it queues a trailing tick.
    const bell = requestArtifactPoll(owner, [state.id]);
    release();
    await full;
    appendTurnStarted(state, "late-turn");
    await bell;

    expect(state.activeTurnId).toBe("late-turn");
    expect(probe).toHaveBeenCalledTimes(1);
  });

  it("ignores an empty targeted request", async () => {
    const probe = vi.fn(async () => "alive" as const);
    __setTmuxMultiplexer({ getPaneLivenessAsync: probe } as never);
    await requestArtifactPoll(sessionOwner(scope), []);
    expect(probe).not.toHaveBeenCalled();
  });
});

describe("ArtifactPollScheduler", () => {
  function manualScheduler() {
    const runs: { scope: ArtifactPollScope; finish: () => void }[] = [];
    const timers: (() => void)[] = [];
    const scheduler = new ArtifactPollScheduler({
      run: (scope) =>
        new Promise<void>((resolve) => {
          runs.push({ scope, finish: resolve });
        }),
      setTimer: (callback) => {
        timers.push(callback);
        return timers.length - 1;
      },
      clearTimer: () => {},
    });
    return { scheduler, runs, timers };
  }

  it("lets an interval request join a covering in-flight tick", async () => {
    const { scheduler, runs } = manualScheduler();
    const first = scheduler.request("all", { joinInFlight: true });
    const second = scheduler.request("all", { joinInFlight: true });
    expect(runs).toHaveLength(1);
    runs[0]!.finish();
    await Promise.all([first, second]);
    expect(runs).toHaveLength(1);
  });

  it("queues an interval request behind a targeted tick as all", async () => {
    const { scheduler, runs } = manualScheduler();
    const bell = scheduler.request(new Set(["a"]));
    const interval = scheduler.request("all", { joinInFlight: true });
    expect(scheduler.queued).toBe("all");
    runs[0]!.finish();
    await bell;
    expect(runs.map((run) => run.scope)).toEqual([new Set(["a"]), "all"]);
    runs[1]!.finish();
    await interval;
  });

  it("starts a delayed request at once when an immediate one arrives", async () => {
    const { scheduler, runs, timers } = manualScheduler();
    const bell = scheduler.request(new Set(["a"]), { delayMs: 100 });
    expect(runs).toHaveLength(0);
    const interval = scheduler.request("all", { joinInFlight: true });
    expect(runs.map((run) => run.scope)).toEqual(["all"]);
    timers[0]!();
    expect(runs).toHaveLength(1);
    runs[0]!.finish();
    await Promise.all([bell, interval]);
  });
});
