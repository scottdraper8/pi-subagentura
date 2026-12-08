import { execFileSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  symlinkSync,
  writeFileSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
} from "node:fs";
import { createConnection, type Socket } from "node:net";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { JobState } from "../src/helpers";
import {
  launchInteractiveSubagent,
  type InteractiveLaunchParams,
  type InteractiveSubagentState,
} from "../src/interactive-tmux";
import {
  agentLabel,
  createSupervisorLayout,
  layoutCommandCompletions,
  runLayoutCommand,
} from "../src/layout-command";
import {
  getLayoutController,
  type LayoutController,
} from "../src/layout-controller";
import { TmuxLayoutAdapter } from "../src/layout-adapters/tmux";
import {
  beginLayoutShutdown,
  ensureSessionLayoutController,
  setLayoutRuntimeDepsForTests,
} from "../src/layout-runtime";
import { readLayoutSettingsWithStatus } from "../src/layout-config";
import {
  MAX_VIEWERS_PER_OWNER,
  MAX_VIEWER_SOURCE_FAILURES,
  closeViewer,
  hasViewer,
  listViewers,
  openViewer,
  registerLayoutViewers,
  setLayoutViewerDepsForTests,
  tickOwnerViewers,
  viewerAllowed,
  viewerFeedServer,
  viewerKey,
  type LayoutViewerDeps,
} from "../src/layout-viewer";
import { sessionOwner, type SessionScope } from "../src/session-scope";
import {
  HOST,
  layoutWorld,
  type LayoutWorld,
} from "./helpers/layout-runtime-kit";
import { createTestSessionScope } from "./session-scope-fixture";

const JOB_ID = "0123456789abcdef";
const VIEWER = viewerKey("in-process", JOB_ID);
const CONNECT_TIMEOUT_MS = 10_000;
const LINGER_MS = 30_000;
const STALE_MS = 120_000;
const DEFAULT_SETTINGS: LayoutViewerDeps["settings"] = (target, owner) =>
  readLayoutSettingsWithStatus(target.pi, {
    ...(target.cwd === undefined ? {} : { cwd: target.cwd }),
    owner,
  }).settings;

let world!: LayoutWorld;
let scope!: SessionScope;
let unregister!: () => void;
let socketBase!: string;
let now = 1_000_000;

function job(overrides: Partial<JobState> = {}): JobState {
  return {
    id: JOB_ID,
    status: "running",
    startedAt: 0,
    liveStatus: { turn: 1, output: "live output", usage: {} },
    ...overrides,
  } as unknown as JobState;
}

beforeEach(() => {
  world = layoutWorld();
  scope = createTestSessionScope({
    pi: world.pi,
    cwd: world.cwd,
    sessionManager: {
      getSessionId: () => world.owner,
      getEntries: () => [],
    },
  });
  // Socket paths must stay short; the runtime kit's root is too deep.
  socketBase = mkdtempSync("/tmp/pv-");
  now = 1_000_000;
  setLayoutViewerDepsForTests(testDeps());
  unregister = registerLayoutViewers();
});

function testDeps(
  overrides: Partial<LayoutViewerDeps> = {},
): Partial<LayoutViewerDeps> {
  return {
    baseDir: socketBase,
    now: () => now,
    // Streaming passes run only when a test asks for one.
    tickMs: 3_600_000,
    gateCheckMs: 0,
    connectTimeoutMs: CONNECT_TIMEOUT_MS,
    lingerMs: LINGER_MS,
    staleMs: STALE_MS,
    ...overrides,
  };
}

afterEach(() => {
  unregister();
  setLayoutViewerDepsForTests();
  world.cleanup();
  rmSync(socketBase, { recursive: true, force: true });
});

function enableViewers(
  viewers = "in-process",
  project: Record<string, string> = {},
): void {
  world.enable({ layout: "main-stack", ...project });
  world.enableGlobal({ "layout-viewers": viewers });
}

function controller(): LayoutController {
  const found = getLayoutController(world.owner);
  if (found === undefined) throw new Error("no layout controller");
  return found;
}

function assignment(key: string) {
  return controller()
    .status()
    .assignments.find((entry) => entry.key === key);
}

function launch(
  overrides: Partial<InteractiveLaunchParams> = {},
): Promise<InteractiveSubagentState> {
  return launchInteractiveSubagent({
    name: "child",
    task: "task",
    cwd: world.cwd,
    parentCwd: world.cwd,
    parentSessionId: world.owner,
    muxPreference: "tmux",
    sessionScope: scope,
    ...overrides,
  });
}

function socketDirs(): string[] {
  return readdirSync(socketBase);
}

async function openJobViewer(): Promise<string> {
  scope.inProcessJobs.set(JOB_ID, job());
  const opened = await openViewer(world.owner, {
    kind: "in-process",
    jobId: JOB_ID,
  });
  if (!opened.ok) throw new Error(`viewer not opened: ${opened.reason}`);
  await controller().whenIdle();
  return opened.id;
}

function bootstrapOf(): string {
  const feed = viewerFeedServer(world.owner);
  if (feed === undefined) throw new Error("no feed");
  const name = readdirSync(feed.dir).find((entry) => entry.startsWith("b-"));
  if (name === undefined) throw new Error("no bootstrap");
  return join(feed.dir, name);
}

/** Authenticate like the viewer script would, from the bootstrap file. */
async function connectViewer(): Promise<Socket> {
  const { socket, token } = JSON.parse(readFileSync(bootstrapOf(), "utf8"));
  const client = createConnection(socket);
  await new Promise<void>((resolve) => client.on("connect", resolve));
  client.write(`${JSON.stringify({ type: "hello", v: 1, token })}\n`);
  const feed = viewerFeedServer(world.owner)!;
  for (let i = 0; i < 100 && !feed.connected(VIEWER); i++) {
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  return client;
}

describe("gate", () => {
  it("creates nothing while viewers are off", async () => {
    world.enable({ layout: "main-stack" });
    scope.inProcessJobs.set(JOB_ID, job());
    expect(
      await openViewer(world.owner, { kind: "in-process", jobId: JOB_ID }),
    ).toEqual({ ok: false, reason: "viewers-off" });
    expect(world.sim.creates).toEqual([]);
    expect(world.sim.mux.sendKeys).not.toHaveBeenCalled();
    expect(viewerFeedServer(world.owner)).toBeUndefined();
    expect(socketDirs()).toEqual([]);
    expect(getLayoutController(world.owner)).toBeUndefined();
  });

  it("creates nothing while layouts are off, even with viewers on", async () => {
    world.enableGlobal({ "layout-viewers": "all" });
    scope.inProcessJobs.set(JOB_ID, job());
    expect(
      await openViewer(world.owner, { kind: "in-process", jobId: JOB_ID }),
    ).toEqual({ ok: false, reason: "layout-off" });
    expect(world.sim.creates).toEqual([]);
    expect(socketDirs()).toEqual([]);
  });

  it("allows each kind by the viewer and workflow-agent settings", () => {
    const preset = {} as never;
    const ip = { kind: "in-process", jobId: "a" } as const;
    const artifact = {
      kind: "artifact",
      agentId: "a",
      artifactDir: "/x",
    } as const;
    const workflowAgent = { ...artifact, workflowAgent: true } as const;
    const allowed = (
      viewers: "off" | "in-process" | "all",
      workflowAgents: "off" | "live" | "viewer",
    ) =>
      [ip, artifact, workflowAgent].map((target) =>
        viewerAllowed({ preset, viewers, workflowAgents }, target),
      );
    expect(allowed("off", "off")).toEqual([false, false, false]);
    expect(allowed("in-process", "off")).toEqual([true, false, false]);
    expect(allowed("all", "off")).toEqual([true, true, true]);
    expect(allowed("off", "viewer")).toEqual([false, false, true]);
    expect(
      viewerAllowed(
        { preset: undefined, viewers: "all", workflowAgents: "viewer" },
        ip,
      ),
    ).toBe(false);
  });

  it("refuses targets that are malformed or missing without creating panes", async () => {
    enableViewers("all");
    expect(
      await openViewer(world.owner, {
        kind: "artifact",
        agentId: "a",
        artifactDir: "relative/dir",
      }),
    ).toEqual({ ok: false, reason: "invalid" });
    expect(
      await openViewer(world.owner, { kind: "in-process", jobId: "../x" }),
    ).toEqual({ ok: false, reason: "invalid" });
    expect(
      await openViewer(world.owner, { kind: "in-process", jobId: JOB_ID }),
    ).toEqual({ ok: false, reason: "not-found" });
    expect(
      await openViewer("another-owner", { kind: "in-process", jobId: JOB_ID }),
    ).toEqual({ ok: false, reason: "no-session" });
    expect(world.sim.creates).toEqual([]);
    expect(socketDirs()).toEqual([]);
  });
});

describe("open and close", () => {
  beforeEach(() => enableViewers());

  it("reserves, creates with the layout placement, binds, and launches the viewer", async () => {
    const id = await openJobViewer();
    expect(id).toBe(VIEWER);
    expect(world.sim.creates).toHaveLength(1);
    expect(world.sim.creates[0]).toMatchObject({
      name: `viewer-${JOB_ID}`,
      background: true,
      // The first pane of an episode starts hidden until the controller
      // has a fresh snapshot of the original arrangement, then is shown.
      placement: { kind: expect.stringMatching(/^(hidden|split)$/u) },
    });
    const sendKeys = vi.mocked(world.sim.mux.sendKeys!);
    expect(sendKeys).toHaveBeenCalledTimes(1);
    const [paneId, command] = sendKeys.mock.calls[0]!;
    expect(command).toMatch(/^ exec \/bin\/sh '\/.+\/l-[0-9a-f]{16}\.sh'$/u);
    const token = JSON.parse(readFileSync(bootstrapOf(), "utf8")).token;
    expect(command).not.toContain(token);
    expect(statSync(bootstrapOf()).mode & 0o777).toBe(0o600);
    expect(world.sim.mux.sendEnter).toHaveBeenCalledWith(
      paneId,
      "main",
      expect.any(String),
    );
    expect(assignment(VIEWER)).toMatchObject({
      kind: "in-process-viewer",
      paneId,
      status: { state: "visible" },
    });
    expect(hasViewer(world.owner, VIEWER)).toBe(true);
    expect(listViewers(world.owner)).toEqual([VIEWER]);
  });

  it("answers an open viewer instead of opening a second one", async () => {
    await openJobViewer();
    expect(
      await openViewer(world.owner, { kind: "in-process", jobId: JOB_ID }),
    ).toEqual({ ok: true, id: VIEWER, existing: true });
    expect(world.sim.creates).toHaveLength(1);
  });

  it("closes: kills the pane, removes the feed, and leaves the layout", async () => {
    await openJobViewer();
    const paneId = assignment(VIEWER)!.paneId!;
    const dir = viewerFeedServer(world.owner)!.dir;
    expect(closeViewer(VIEWER)).toBe(true);
    expect(world.sim.kills).toEqual([paneId]);
    expect(existsSync(dir)).toBe(false);
    expect(socketDirs()).toEqual([]);
    controller().requestReconcile();
    await controller().whenIdle();
    expect(assignment(VIEWER)).toBeUndefined();
    expect(closeViewer(VIEWER)).toBe(false);
  });

  it("kills the pane and drops the viewer when the launch command fails", async () => {
    vi.mocked(world.sim.mux.sendKeys!).mockImplementationOnce(() => {
      throw new Error("send failed");
    });
    scope.inProcessJobs.set(JOB_ID, job());
    expect(
      await openViewer(world.owner, { kind: "in-process", jobId: JOB_ID }),
    ).toEqual({ ok: false, reason: "failed" });
    expect(world.sim.kills).toHaveLength(1);
    expect(hasViewer(world.owner, VIEWER)).toBe(false);
    expect(socketDirs()).toEqual([]);
  });

  it("refuses more than the per-session limit", async () => {
    for (let index = 0; index < MAX_VIEWERS_PER_OWNER; index++) {
      const id = `${index}`.padStart(16, "0");
      scope.inProcessJobs.set(id, job({ id }));
      expect(
        await openViewer(world.owner, { kind: "in-process", jobId: id }),
      ).toMatchObject({ ok: true });
    }
    scope.inProcessJobs.set(JOB_ID, job());
    expect(
      await openViewer(world.owner, { kind: "in-process", jobId: JOB_ID }),
    ).toEqual({ ok: false, reason: "limit" });
  });
});

describe("priority and cap", () => {
  it("ranks viewers below live agents and counts them against the cap", async () => {
    // A manual clock, shared with the viewers, steps past the engine's
    // minimum visible time.
    setLayoutRuntimeDepsForTests({
      adapter: () => new TmuxLayoutAdapter({ runner: world.fake.runner }),
      hostInstance: async () => "4242",
      hostInstanceSync: () => "4242",
      resolveHost: async () => HOST,
      clock: {
        now: () => now,
        setTimeout: () => undefined,
        clearTimeout: () => undefined,
      },
    });
    enableViewers("in-process", { "layout-max-visible": "2" });
    const a = await launch({ name: "a" });
    await openJobViewer();
    expect(assignment(a.id)?.status.state).toBe("visible");
    expect(assignment(VIEWER)?.status.state).toBe("visible");

    now += 60_000;
    const b = await launch({ name: "b" });
    await controller().whenIdle();
    expect(assignment(b.id)?.status.state).toBe("visible");
    expect(assignment(VIEWER)?.status.state).toBe("parked");
    expect(controller().status().cap).toBe(2);
  });
});

describe("streaming lifecycle", () => {
  beforeEach(() => enableViewers());

  it("closes the viewer when its source goes away", async () => {
    await openJobViewer();
    scope.inProcessJobs.delete(JOB_ID);
    await tickOwnerViewers(world.owner);
    expect(hasViewer(world.owner, VIEWER)).toBe(false);
    expect(world.sim.kills).toHaveLength(1);
  });

  it("closes a settled source after the linger time", async () => {
    await openJobViewer();
    await connectViewer();
    scope.inProcessJobs.set(JOB_ID, job({ status: "done" }));
    await tickOwnerViewers(world.owner);
    expect(hasViewer(world.owner, VIEWER)).toBe(true);
    now += LINGER_MS;
    await tickOwnerViewers(world.owner);
    expect(hasViewer(world.owner, VIEWER)).toBe(false);
  });

  it("closes a viewer that never authenticates, and keeps one that did", async () => {
    await openJobViewer();
    now += CONNECT_TIMEOUT_MS;
    await tickOwnerViewers(world.owner);
    expect(hasViewer(world.owner, VIEWER)).toBe(false);

    await openJobViewer();
    const client = await connectViewer();
    now += CONNECT_TIMEOUT_MS;
    await tickOwnerViewers(world.owner);
    expect(hasViewer(world.owner, VIEWER)).toBe(true);
    client.destroy();
  });

  it("streams the source and closes when the viewer disconnects", async () => {
    await openJobViewer();
    const client = await connectViewer();
    let received = "";
    client.on("data", (chunk) => (received += chunk.toString("utf8")));
    scope.inProcessJobs.set(
      JOB_ID,
      job({
        liveStatus: { turn: 2, output: "newer output", usage: {} },
      } as never),
    );
    await tickOwnerViewers(world.owner);
    await vi.waitFor(() => expect(received).toContain("newer output"));
    client.destroy();
    await vi.waitFor(() => expect(hasViewer(world.owner, VIEWER)).toBe(false));
    expect(world.sim.kills).toHaveLength(1);
  });

  it("closes viewers once the gate turns off", async () => {
    await openJobViewer();
    world.enableGlobal({ "layout-viewers": "off" });
    await tickOwnerViewers(world.owner);
    expect(hasViewer(world.owner, VIEWER)).toBe(false);
  });
});

describe("session end", () => {
  beforeEach(() => enableViewers());

  function endSession(): void {
    beginLayoutShutdown({
      scope,
      reason: "reload",
      cwd: world.cwd,
      wait: false,
    })?.finish();
  }

  it("creates nothing when the session ends while an open waits", async () => {
    let release!: () => void;
    const waiting = new Promise<void>((resolve) => (release = resolve));
    setLayoutViewerDepsForTests(
      testDeps({
        controller: async (target) => {
          await waiting;
          return ensureSessionLayoutController(target);
        },
      }),
    );
    scope.inProcessJobs.set(JOB_ID, job());
    const opening = openViewer(world.owner, {
      kind: "in-process",
      jobId: JOB_ID,
    });
    await new Promise((resolve) => setTimeout(resolve, 10));
    endSession();
    release();
    expect(await opening).toEqual({ ok: false, reason: "no-session" });
    expect(world.sim.creates).toEqual([]);
    expect(hasViewer(world.owner, VIEWER)).toBe(false);
    expect(socketDirs()).toEqual([]);
  });

  it("removes the pane when the session ends while the command is sent", async () => {
    vi.mocked(world.sim.mux.sendKeys!).mockImplementationOnce(() =>
      endSession(),
    );
    scope.inProcessJobs.set(JOB_ID, job());
    expect(
      await openViewer(world.owner, { kind: "in-process", jobId: JOB_ID }),
    ).toEqual({ ok: false, reason: "no-session" });
    expect(world.sim.creates).toHaveLength(1);
    const created = vi.mocked(world.sim.mux.createPane).mock.results[0]!;
    expect(world.sim.kills).toContain((await created.value).paneId);
    expect(hasViewer(world.owner, VIEWER)).toBe(false);
    expect(socketDirs()).toEqual([]);
  });

  for (const reason of ["reload", "quit", "new"]) {
    it(`closes every viewer and removes the feed on ${reason}`, async () => {
      await openJobViewer();
      const dir = viewerFeedServer(world.owner)!.dir;
      const shutdown = beginLayoutShutdown({
        scope,
        reason,
        cwd: world.cwd,
        wait: false,
      });
      shutdown?.finish();
      expect(hasViewer(world.owner, VIEWER)).toBe(false);
      expect(world.sim.kills).toHaveLength(1);
      expect(existsSync(dir)).toBe(false);
    });
  }
});

describe("source health", () => {
  let artifactDir!: string;
  const AGENT = "fedcba9876543210";
  const KEY = viewerKey("artifact", AGENT);

  beforeEach(async () => {
    // No viewer process connects here; keep the connect timeout out of it.
    setLayoutViewerDepsForTests(testDeps({ connectTimeoutMs: 100 * STALE_MS }));
    enableViewers("all");
    artifactDir = join(world.root, "artifact");
    mkdirSync(artifactDir, { mode: 0o700 });
    writeFileSync(
      join(artifactDir, "events.ndjson"),
      `${JSON.stringify({ type: "turn_started", status: "running" })}\n`,
    );
    expect(
      await openViewer(world.owner, {
        kind: "artifact",
        agentId: AGENT,
        artifactDir,
      }),
    ).toMatchObject({ ok: true });
  });

  it("closes a viewer whose source keeps failing", async () => {
    rmSync(join(artifactDir, "events.ndjson"));
    execFileSync("mkfifo", [join(artifactDir, "events.ndjson")]);
    for (let tick = 1; tick < MAX_VIEWER_SOURCE_FAILURES; tick++) {
      await tickOwnerViewers(world.owner);
      expect(hasViewer(world.owner, KEY)).toBe(true);
    }
    await tickOwnerViewers(world.owner);
    expect(hasViewer(world.owner, KEY)).toBe(false);
  });

  it("treats a directory that is no longer private as gone", async () => {
    const other = join(world.root, "other");
    mkdirSync(other, { mode: 0o700 });
    rmSync(artifactDir, { recursive: true });
    symlinkSync(other, artifactDir);
    await tickOwnerViewers(world.owner);
    expect(hasViewer(world.owner, KEY)).toBe(false);
  });

  it("closes an artifact viewer whose files stop changing without settling", async () => {
    await tickOwnerViewers(world.owner);
    now += STALE_MS - 1;
    writeFileSync(join(artifactDir, "output.md"), "progress");
    await tickOwnerViewers(world.owner);
    now += STALE_MS - 1;
    await tickOwnerViewers(world.owner);
    expect(hasViewer(world.owner, KEY)).toBe(true);
    now += 1;
    await tickOwnerViewers(world.owner);
    expect(hasViewer(world.owner, KEY)).toBe(false);
  });
});

describe("sessions and labels", () => {
  beforeEach(() => enableViewers("all"));

  it("reports a viewer only to the session that opened it", async () => {
    await openJobViewer();
    expect(hasViewer(world.owner, VIEWER)).toBe(true);
    expect(hasViewer("another-session", VIEWER)).toBe(false);
    expect(listViewers("another-session")).toEqual([]);
    // Another session's overlay maps the same row to the job, not the viewer.
    const other = createTestSessionScope({
      pi: world.pi,
      cwd: world.cwd,
      sessionManager: {
        getSessionId: () => "another-session",
        getEntries: () => [],
      },
    });
    const layout = createSupervisorLayout(other, "another-session", 5_000);
    expect(
      layout.controls.badges({
        kind: "in-process",
        job: job(),
        depth: 0,
        actionable: true,
      }),
    ).toEqual([]);
  });

  it("labels viewers by their source's kind and name", async () => {
    const dir = join(world.root, "agent-artifact");
    mkdirSync(dir, { mode: 0o700 });
    await openJobViewer();
    expect(
      await openViewer(world.owner, {
        kind: "artifact",
        agentId: "fedcba9876543210",
        artifactDir: dir,
        name: "reviewer",
      }),
    ).toMatchObject({ ok: true });
    await controller().whenIdle();
    const status = await runLayoutCommand(
      { pi: world.pi, scope, settleMs: 5_000 },
      { kind: "status" },
    );
    expect(status.text).toContain("viewer for in-process job 01234567");
    expect(status.text).toContain("viewer for agent reviewer");
    expect(status.text).not.toContain("viewer-ar-");
    expect(agentLabel({ key: viewerKey("workflow", "wf_0123456789") })).toBe(
      "viewer for workflow wf_0123456789",
    );
    expect(
      agentLabel({
        key: viewerKey("workflow", "wf_0123456789"),
        viewerName: "nightly review",
      }),
    ).toBe("viewer for workflow nightly review");
  });
});

describe("scheduled passes", () => {
  beforeEach(() => enableViewers());

  it("logs instead of rejecting when a scheduled pass fails", async () => {
    let fail = false;
    setLayoutViewerDepsForTests(
      testDeps({
        tickMs: 5,
        settings: (target, owner) => {
          if (fail) throw new Error("settings unavailable");
          return DEFAULT_SETTINGS(target, owner);
        },
      }),
    );
    scope.inProcessJobs.set(JOB_ID, job());
    await openViewer(world.owner, { kind: "in-process", jobId: JOB_ID });
    fail = true;
    // An unhandled rejection from the interval would fail this test.
    await new Promise((resolve) => setTimeout(resolve, 60));
    expect(hasViewer(world.owner, VIEWER)).toBe(true);
  });
});

describe("overlay", () => {
  const row = () => ({
    kind: "in-process" as const,
    job: job(),
    depth: 0,
    actionable: true,
  });

  it("opens a viewer with p, then promotes it, and shows its badges", async () => {
    enableViewers("in-process", { "layout-max-visible": "1" });
    const a = await launch({ name: "a" });
    scope.inProcessJobs.set(JOB_ID, job());
    const layout = createSupervisorLayout(scope, world.owner, 5_000);
    expect(layout.controls.badges(row())).toEqual([]);

    const opened = await layout.controls.act({ kind: "promote", item: row() });
    expect(opened.text).toBe(
      "Opened a viewer for job 01234567; it is parked until a slot frees. Press p again to show it.",
    );
    expect(layout.controls.badges(row())).toEqual(["[parked]", "[viewer]"]);

    const promoted = await layout.controls.act({
      kind: "promote",
      item: row(),
    });
    expect(promoted.text).toBe("Promoted viewer for in-process job 01234567.");
    expect(layout.controls.badges(row())).toEqual(["[slot 1]", "[viewer]"]);
    expect(assignment(a.id)?.status.state).toBe("parked");
  });

  it("reports a visible slot when the viewer fits", async () => {
    enableViewers();
    await ensureSessionLayoutController(scope);
    scope.inProcessJobs.set(JOB_ID, job());
    const layout = createSupervisorLayout(scope, world.owner, 5_000);
    expect(
      (await layout.controls.act({ kind: "promote", item: row() })).text,
    ).toBe("Opened a viewer for job 01234567 in slot 1.");
  });

  it("offers open viewers whole in command completions", async () => {
    enableViewers();
    await openJobViewer();
    const values = layoutCommandCompletions("promote ", scope)?.map(
      (item) => item.value,
    );
    expect(values).toContain(`promote ${VIEWER}`);
    expect(values).not.toContain("promote viewer-i");
  });

  it("leaves standalone rows to the ordinary promote", async () => {
    enableViewers("all");
    const a = await launch({ name: "a" });
    const layout = createSupervisorLayout(scope, world.owner, 5_000);
    const result = await layout.controls.act({
      kind: "promote",
      item: { state: a, depth: 0, actionable: true },
    });
    expect(result.text).toMatch(/^Promoted a /);
    expect(listViewers(world.owner)).toEqual([]);
  });
});

describe("workflow agents in viewer mode", () => {
  it("get an artifact viewer that ends with the agent", async () => {
    world.enable({ layout: "main-stack" });
    world.enableGlobal({ "layout-workflow-agents": "viewer" });
    const state = await launch({
      name: "wf",
      background: true,
      completionOwner: "workflow",
      parentSessionId: undefined,
      supervisorOwner: sessionOwner(scope),
    });
    const key = viewerKey("artifact", state.id);
    await vi.waitFor(() => expect(hasViewer(world.owner, key)).toBe(true));
    await controller().whenIdle();
    expect(assignment(key)).toMatchObject({ kind: "artifact-viewer" });

    scope.interactiveStates.delete(state.id);
    await tickOwnerViewers(world.owner);
    expect(hasViewer(world.owner, key)).toBe(false);
  });
});
