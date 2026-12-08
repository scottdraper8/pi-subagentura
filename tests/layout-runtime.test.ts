import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { pollArtifactChanges } from "../src/artifact-poller";
import {
  registerInProcessJob,
  removeInProcessJob,
  type JobState,
} from "../src/helpers";
import {
  launchInteractiveSubagent,
  registerInteractiveSubagentState,
  removeInteractiveSubagentState,
  type InteractiveLaunchParams,
  type InteractiveSubagentState,
} from "../src/interactive-tmux";
import {
  getLayoutController,
  type LayoutController,
} from "../src/layout-controller";
import { notifyLayoutChange } from "../src/layout-hooks";
import {
  agentViewForState,
  layoutAgentSource,
  registerLayoutExtraAgentSource,
  registerLayoutWorkflowViewerHook,
} from "../src/layout-runtime";
import { layoutStateFilePath } from "../src/layout-state-store";
import { withOrchestrationContext } from "../src/orchestration-context";
import { InteractiveLayoutParams } from "../src/schemas";
import { sessionOwner, type SessionScope } from "../src/session-scope";
import {
  createDescendantSpawnTreeContext,
  createRootSpawnTreeContext,
  parseSpawnTreeContext,
  type ParsedSpawnTreeContext,
} from "../src/spawn-tree-context";
import { registerInteractiveSubagentTools } from "../src/tools/interactive";
import {
  HOST,
  layoutWorld,
  type LayoutWorld,
} from "./helpers/layout-runtime-kit";
import { createTestSessionScope } from "./session-scope-fixture";
import { TmuxLayoutAdapter } from "../src/layout-adapters/tmux";

let world!: LayoutWorld;
let scope!: SessionScope;

function rootScope(overrides: Partial<SessionScope> = {}): SessionScope {
  return createTestSessionScope({
    pi: world.pi,
    cwd: world.cwd,
    sessionManager: {
      getSessionId: () => world.owner,
      getEntries: () => [],
    },
    ...overrides,
  });
}

beforeEach(() => {
  world = layoutWorld();
  scope = rootScope();
});

afterEach(() => {
  world.cleanup();
});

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

function controller(): LayoutController {
  const found = getLayoutController(world.owner);
  if (found === undefined) throw new Error("no layout controller");
  return found;
}

function hostWindowPanes(): string[] {
  return world.fake.tiled(world.fake.paneWindow(HOST.hostPaneId));
}

function stateOf(key: string): string | undefined {
  return controller()
    .status()
    .assignments.find((entry) => entry.key === key)?.status.state;
}

describe("layouts off", () => {
  it("creates no controller and passes today's createPane arguments", async () => {
    const hidden = await launch();
    const visible = await launch({ name: "watch", background: false });

    expect(world.sim.creates).toEqual([
      {
        name: "child",
        cwd: world.cwd,
        background: true,
        context: expect.objectContaining({ kind: "attached", mux: "tmux" }),
        windowName: "child",
        id: hidden.id,
      },
      {
        name: "watch",
        cwd: world.cwd,
        background: false,
        context: expect.objectContaining({ kind: "attached", mux: "tmux" }),
        windowName: "watch",
        id: visible.id,
      },
    ]);
    for (const call of world.sim.creates)
      expect(call).not.toHaveProperty("placement");
    expect(getLayoutController(world.owner)).toBeUndefined();
    expect(existsSync(layoutStateFilePath(world.cwd))).toBe(false);
    expect(hidden.layoutVisibility).toBeUndefined();
    expect(hidden.layoutManaged).toBeUndefined();
  });
});

describe("launch with an active layout", () => {
  beforeEach(() => world.enable());

  it("reserves before creation, binds the pane, and places it in a slot", async () => {
    const state = await launch();
    await controller().whenIdle();

    expect(world.sim.creates).toHaveLength(1);
    // The first launch of an episode starts hidden until the original
    // arrangement is fresh; the controller then shows it.
    expect(world.sim.creates[0]!.placement).toBeDefined();
    expect(state.layoutVisibility).toBe("auto");
    expect(state.layoutManaged).toBe(true);
    expect(stateOf(state.id)).toBe("visible");
    expect(hostWindowPanes()).toEqual([HOST.hostPaneId, state.paneId]);

    const file = layoutStateFilePath(world.cwd);
    expect(statSync(file).mode & 0o777).toBe(0o600);
    const saved = JSON.parse(readFileSync(file, "utf8"));
    expect(Object.keys(saved.sessions)).toEqual([world.owner]);
    expect(saved.sessions[world.owner].controller.hostInstance).toBe("4242");
  });

  it("parks agents beyond the cap and keeps them alive", async () => {
    const states: InteractiveSubagentState[] = [];
    for (const name of ["a", "b", "c", "d"]) {
      states.push(await launch({ name }));
      await controller().whenIdle();
    }
    const visible = states.filter((state) => stateOf(state.id) === "visible");
    const parked = states.filter((state) => stateOf(state.id) === "parked");
    expect(visible).toHaveLength(3);
    expect(parked).toHaveLength(1);
    for (const state of states)
      expect(world.fake.hasPane(state.paneId)).toBe(true);
    expect(hostWindowPanes()).toHaveLength(4);
  });

  it("maps background to the engine's visibility request", async () => {
    const hidden = await launch({ name: "hidden", background: true });
    const visible = await launch({ name: "visible", background: false });
    expect(hidden.layoutVisibility).toBe("hidden");
    expect(visible.layoutVisibility).toBe("visible");
    expect(agentViewForState(hidden, HOST)).toMatchObject({
      kind: "standalone",
      visibility: "hidden",
      activity: "running",
    });
  });

  it("releases an unbound reservation when pane creation fails", async () => {
    world.sim.failCreate = () => true;
    await expect(launch()).rejects.toThrow(/create failed/);
    await controller().whenIdle();
    expect(controller().status().assignments).toEqual([]);
  });

  it("retries a failed placed creation once without placement", async () => {
    world.sim.failCreate = (call) => call.placement !== undefined;
    const state = await launch();
    expect(world.sim.creates).toHaveLength(2);
    expect(world.sim.creates[0]!.placement).toBeDefined();
    expect(world.sim.creates[1]).not.toHaveProperty("placement");
    // The pane got the launch's own placement, not the layout's.
    expect(state.layoutManaged).toBe(false);
    expect(state.layoutVisibility).toBe("auto");
    await controller().whenIdle();
    expect(stateOf(state.id)).toBe("visible");
  });

  it("bounds the whole first-launch wait by one start budget", async () => {
    const { setLayoutRuntimeDepsForTests, LAYOUT_START_TIMEOUT_MS } =
      await import("../src/layout-runtime");
    setLayoutRuntimeDepsForTests({
      adapter: () => new TmuxLayoutAdapter({ runner: world.fake.runner }),
      // A server-instance probe that never answers.
      hostInstance: () => new Promise<string | undefined>(() => undefined),
    });
    const started = Date.now();
    const state = await launch();
    expect(Date.now() - started).toBeLessThan(LAYOUT_START_TIMEOUT_MS + 500);
    expect(state.layoutVisibility).toBe("auto");
    expect(getLayoutController(world.owner)).toBeDefined();
  });

  it("never fails a launch when the controller cannot be created", async () => {
    const { setLayoutRuntimeDepsForTests } =
      await import("../src/layout-runtime");
    setLayoutRuntimeDepsForTests({
      adapter: () => {
        throw new Error("adapter unavailable");
      },
    });
    const state = await launch();
    expect(state.paneId).toMatch(/^%\d+$/);
    expect(world.sim.creates[0]).not.toHaveProperty("placement");
    expect(getLayoutController(world.owner)).toBeUndefined();
  });

  it("lets only one session manage a host pane", async () => {
    const first = await launch({ name: "first" });
    await controller().whenIdle();
    const other = createTestSessionScope({
      pi: world.pi,
      cwd: world.cwd,
      sessionManager: {
        getSessionId: () => "other-session",
        getEntries: () => [],
      },
    });
    const second = await launch({
      name: "second",
      sessionScope: other,
      parentSessionId: "other-session",
    });
    expect(getLayoutController("other-session")).toBeUndefined();
    expect(world.sim.creates.at(-1)).not.toHaveProperty("placement");
    expect(second.layoutVisibility).toBeUndefined();
    expect(stateOf(first.id)).toBe("visible");
  });

  it("adds registered extra agents, such as viewers, to the agent source", async () => {
    const state = await launch();
    const unregister = registerLayoutExtraAgentSource((owner) =>
      owner === world.owner
        ? [
            {
              key: "viewer-1",
              kind: "in-process-viewer",
              activity: "running",
              visibility: "auto",
              paneId: "%90",
            },
            // A duplicate of a registry agent is ignored.
            {
              key: state.id,
              kind: "artifact-viewer",
              activity: "running",
              visibility: "auto",
            },
          ]
        : [],
    );
    try {
      const views = layoutAgentSource(world.owner, HOST)();
      expect(views.map((view) => [view.key, view.kind])).toEqual([
        [state.id, "standalone"],
        ["viewer-1", "in-process-viewer"],
      ]);
    } finally {
      unregister();
    }
  });

  it("turns on the layout text for the parent's interactive tool", async () => {
    registerInteractiveSubagentTools(world.pi, scope);
    await launch();
    expect(world.pi.tools.get("subagent_interactive").parameters).toBe(
      InteractiveLayoutParams,
    );
  });
});

describe("workflow agents", () => {
  const workflowLaunch = () =>
    launch({
      name: "wf",
      background: true,
      completionOwner: "workflow",
      parentSessionId: undefined,
      supervisorOwner: sessionOwner(scope),
    });

  it("stay hidden and unplaced while layout-workflow-agents is off", async () => {
    world.enable({ layout: "main-stack" });
    const state = await workflowLaunch();
    expect(world.sim.creates[0]).toMatchObject({ background: true });
    expect(world.sim.creates[0]).not.toHaveProperty("placement");
    expect(state.layoutVisibility).toBeUndefined();
    expect(getLayoutController(world.owner)).toBeUndefined();
  });

  it("are placed by the layout with layout-workflow-agents=live", async () => {
    world.enable({ layout: "main-stack", "layout-workflow-agents": "live" });
    const state = await workflowLaunch();
    await controller().whenIdle();
    expect(state.layoutVisibility).toBe("auto");
    expect(agentViewForState(state, HOST)?.kind).toBe("workflow-agent");
    expect(stateOf(state.id)).toBe("visible");
  });

  it("are handed to the viewer hook with layout-workflow-agents=viewer", async () => {
    world.enable({ layout: "main-stack" });
    world.enableGlobal({ "layout-workflow-agents": "viewer" });
    const hook = vi.fn();
    const unregister = registerLayoutWorkflowViewerHook(hook);
    try {
      const state = await workflowLaunch();
      expect(hook).toHaveBeenCalledWith(world.owner, state);
      expect(world.sim.creates[0]).not.toHaveProperty("placement");
    } finally {
      unregister();
    }
  });
});

describe("descendants and nested sessions", () => {
  beforeEach(() => world.enable());

  function descendantContext(layoutManaged: boolean): ParsedSpawnTreeContext {
    const sessionRoot = join(world.root, "sessions");
    const artifactDir = join(world.root, "child-artifacts", "abcdef0123456789");
    return parseSpawnTreeContext({
      ...createRootSpawnTreeContext("root-session", sessionRoot),
      role: "descendant",
      currentAgentId: "abcdef0123456789",
      artifactDir,
      depth: 1,
      ...(layoutManaged ? { layoutManaged: true } : {}),
    });
  }

  it("creates a managed child's own children hidden unless asked to show them", async () => {
    const context = descendantContext(true);
    scope = rootScope({ lineageMode: "child", spawnTreeContext: context });
    await launch({ spawnTreeContext: context });
    await launch({ background: true, spawnTreeContext: context });
    await launch({ background: false, spawnTreeContext: context });
    expect(world.sim.creates.map((call) => call.background)).toEqual([
      true,
      true,
      false,
    ]);
    for (const call of world.sim.creates) {
      expect(call).not.toHaveProperty("placement");
    }
    expect(getLayoutController(world.owner)).toBeUndefined();
  });

  it("leaves an unmanaged child's children as requested", async () => {
    const context = descendantContext(false);
    scope = rootScope({ lineageMode: "child", spawnTreeContext: context });
    await launch({ background: false, spawnTreeContext: context });
    expect(world.sim.creates[0]).toMatchObject({ background: false });
  });

  it("marks a managed child's lineage so its descendants stay hidden", async () => {
    const context = createRootSpawnTreeContext(
      world.owner,
      join(world.root, "sessions"),
    );
    scope.spawnTreeContext = context;
    const state = await launch({ spawnTreeContext: context });
    const bootstrap = readdirSync(state.artifactDir).find((name) =>
      name.startsWith(".lineage-bootstrap-"),
    );
    expect(bootstrap).toBeDefined();
    const envelope = JSON.parse(
      readFileSync(join(state.artifactDir, bootstrap!), "utf8"),
    );
    expect(envelope.context).toMatchObject({
      role: "descendant",
      layoutManaged: true,
    });
  });

  it("carries the managed mark through every lineage generation", () => {
    const managed = descendantContext(true);
    const grandchild = createDescendantSpawnTreeContext(
      managed,
      "0123456789abcdef",
      join(world.root, "grandchild", "0123456789abcdef"),
    );
    expect(grandchild.layoutManaged).toBe(true);
    expect(descendantContext(false)).not.toHaveProperty("layoutManaged");
    expect(() =>
      parseSpawnTreeContext({ ...managed, layoutManaged: "yes" }),
    ).toThrow(/layoutManaged/);
  });

  it("never manages launches from an in-process sub-agent session", async () => {
    await withOrchestrationContext({ ownerJobId: "job-1", depth: 1 }, () =>
      launch(),
    );
    expect(world.sim.creates[0]).not.toHaveProperty("placement");
    expect(getLayoutController(world.owner)).toBeUndefined();
  });
});

describe("poller ticks", () => {
  beforeEach(() => world.enable());

  it("request one reconcile per tick and classify lineage descendants", async () => {
    const context = createRootSpawnTreeContext(
      world.owner,
      join(world.root, "sessions"),
    );
    scope.spawnTreeContext = context;
    const child = await launch({ spawnTreeContext: context });
    await controller().whenIdle();
    // A grandchild manifest as the child process would write it.
    const nodes = readdirSync(
      join(world.root, "sessions", "subagentura", "trees"),
    );
    expect(nodes).toHaveLength(1);
    const nodesDir = join(
      world.root,
      "sessions",
      "subagentura",
      "trees",
      nodes[0]!,
      "nodes",
    );
    const childManifest = JSON.parse(
      readFileSync(join(nodesDir, `${child.id}.json`), "utf8"),
    );
    const { writeFileSync } = await import("node:fs");
    writeFileSync(
      join(nodesDir, "0123456789abcdef.json"),
      JSON.stringify({
        ...childManifest,
        agentId: "0123456789abcdef",
        parentAgentId: child.id,
        ownerSessionId: "child-session",
        pane: { backend: "tmux", paneId: "%77" },
      }),
    );

    const reconcile = vi.spyOn(controller(), "requestReconcile");
    await pollArtifactChanges(world.pi, sessionOwner(scope));
    expect(reconcile).toHaveBeenCalled();
    await vi.waitFor(() => {
      const views = layoutAgentSource(world.owner, HOST)();
      expect(views).toContainEqual(
        expect.objectContaining({
          key: "0123456789abcdef",
          kind: "descendant",
          paneId: "%77",
        }),
      );
    });
    // The direct child stays a standalone agent.
    expect(
      layoutAgentSource(world.owner, HOST)().find((v) => v.key === child.id),
    ).toMatchObject({ kind: "standalone" });
  });

  it("nudge the controller when registries change", async () => {
    const state = await launch();
    await controller().whenIdle();
    const reconcile = vi.spyOn(controller(), "requestReconcile");
    removeInteractiveSubagentState(state);
    expect(reconcile).toHaveBeenCalledTimes(1);
    registerInteractiveSubagentState(state, scope);
    expect(reconcile).toHaveBeenCalledTimes(2);
    const job = { id: "job-1", status: "running" } as JobState;
    expect(registerInProcessJob(job, sessionOwner(scope))).toBe(true);
    expect(removeInProcessJob("job-1", sessionOwner(scope))).toBe(true);
    expect(reconcile).toHaveBeenCalledTimes(4);
  });

  it("is a no-op without a controller", () => {
    expect(() => notifyLayoutChange(sessionOwner(scope), "tick")).not.toThrow();
    expect(getLayoutController(world.owner)).toBeUndefined();
  });

  it("drops terminal and foreign-backend agents from the layout's view", () => {
    const base = {
      id: "a1",
      paneId: "%5",
      mux: "tmux",
      status: "running",
    } as InteractiveSubagentState;
    expect(agentViewForState(base, HOST)?.activity).toBe("running");
    expect(agentViewForState({ ...base, status: "idle" }, HOST)?.activity).toBe(
      "idle",
    );
    expect(
      agentViewForState({ ...base, status: "exited" }, HOST),
    ).toBeUndefined();
    expect(
      agentViewForState({ ...base, status: "cancelled" }, HOST),
    ).toBeUndefined();
    expect(agentViewForState({ ...base, mux: "zellij" }, HOST)).toBeUndefined();
    expect(
      agentViewForState({ ...base, muxServer: "/tmp/other" }, HOST),
    ).toBeUndefined();
  });
});
