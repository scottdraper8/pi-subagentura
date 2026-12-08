import { existsSync, readFileSync } from "node:fs";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  launchInteractiveSubagent,
  type InteractiveSubagentState,
} from "../src/interactive-tmux";
import {
  getRuntimeLayoutOverrides,
  setRuntimeLayoutOverride,
} from "../src/layout-config";
import {
  getLayoutController,
  type LayoutController,
} from "../src/layout-controller";
import { layoutStateFilePath } from "../src/layout-state-store";
import { registerSessionHandlers } from "../src/session-handlers";
import { sessionOwner, type SessionScope } from "../src/session-scope";
import {
  HOST,
  layoutWorld,
  type LayoutWorld,
} from "./helpers/layout-runtime-kit";

let world!: LayoutWorld;

beforeEach(() => {
  world = layoutWorld();
});

afterEach(() => {
  getLayoutController("nested-session")?.dispose();
  world.cleanup();
});

interface Session {
  readonly scope: SessionScope;
  start(reason: string, sessionId?: string, sessionFile?: string): void;
  shutdown(reason: string): unknown;
}

function session(pi: any = world.pi): Session {
  const handlers = new Map<string, Function[]>();
  pi.on = vi.fn((name: string, handler: Function) => {
    handlers.set(name, [...(handlers.get(name) ?? []), handler]);
  });
  pi.sendMessage ??= vi.fn();
  const scope = registerSessionHandlers(pi, undefined, true, () => false);
  let ctx: any;
  return {
    scope,
    start(reason, sessionId = world.owner, sessionFile = "/sessions/s.jsonl") {
      ctx = {
        cwd: world.cwd,
        ui: { setStatus: vi.fn(), setWidget: vi.fn(), notify: vi.fn() },
        sessionManager: {
          getSessionId: () => sessionId,
          getSessionFile: () => (sessionFile === "" ? undefined : sessionFile),
          getEntries: () => [],
          getBranch: () => [],
        },
      };
      handlers.get("session_start")![0]!({ reason }, ctx);
    },
    shutdown(reason) {
      return handlers.get("session_shutdown")![0]!({ reason }, ctx);
    },
  };
}

async function activeController(
  owner = world.owner,
): Promise<LayoutController> {
  await vi.waitFor(() => expect(getLayoutController(owner)).toBeDefined());
  const controller = getLayoutController(owner)!;
  await controller.whenIdle();
  return controller;
}

async function launchTwo(
  scope: SessionScope,
): Promise<InteractiveSubagentState[]> {
  const states: InteractiveSubagentState[] = [];
  for (const name of ["a", "b"]) {
    states.push(
      await launchInteractiveSubagent({
        name,
        task: "task",
        cwd: world.cwd,
        parentCwd: world.cwd,
        parentSessionId: world.owner,
        muxPreference: "tmux",
        sessionScope: scope,
      }),
    );
    await getLayoutController(world.owner)?.whenIdle();
  }
  return states;
}

function hostWindowPanes(): string[] {
  return world.fake.tiled(world.fake.paneWindow(HOST.hostPaneId));
}

function savedSessions(): string[] {
  const path = layoutStateFilePath(world.cwd);
  if (!existsSync(path)) return [];
  return Object.keys(JSON.parse(readFileSync(path, "utf8")).sessions);
}

describe("layouts off", () => {
  it("never creates a controller or a layout state file", async () => {
    const root = session();
    root.start("startup");
    await launchTwo(root.scope);
    // Synchronous, as before layouts existed: nothing to wait for.
    expect(root.shutdown("new")).toBeUndefined();
    expect(getLayoutController(world.owner)).toBeUndefined();
    expect(existsSync(layoutStateFilePath(world.cwd))).toBe(false);
  });
});

describe("session lifecycle with an active layout", () => {
  beforeEach(() => world.enable());

  it("disposes, waits, kills panes, then restores on new, deleting only its entry", async () => {
    const root = session();
    root.start("startup");
    const controller = await activeController();
    const original = world.fake.layoutString(
      world.fake.paneWindow(HOST.hostPaneId),
    );
    const states = await launchTwo(root.scope);
    expect(hostWindowPanes()).toHaveLength(3);
    // A peer session's entry must survive.
    setRuntimeLayoutOverride("peer-session", "layout", "grid");
    const { LayoutStateStore } = await import("../src/layout-state-store");
    new LayoutStateStore(world.cwd, "peer-session").overrides.save({
      layout: "grid",
    });

    const dispose = vi.spyOn(controller, "dispose");
    const whenIdle = vi.spyOn(controller, "whenIdle");
    const restoreSync = vi.spyOn(controller, "restoreSync");
    const kill = world.sim.mux.killPane as unknown as ReturnType<typeof vi.fn>;
    const pending = root.shutdown("new");
    expect(pending).toBeInstanceOf(Promise);
    await pending;

    const order = (spy: { mock: { invocationCallOrder: number[] } }) =>
      spy.mock.invocationCallOrder[0]!;
    expect(order(dispose)).toBeLessThan(order(whenIdle));
    expect(order(whenIdle)).toBeLessThan(order(kill));
    expect(Math.max(...kill.mock.invocationCallOrder)).toBeLessThan(
      order(restoreSync),
    );
    expect(restoreSync).toHaveReturnedWith({
      status: "restored",
      changed: expect.any(Boolean),
    });
    for (const state of states)
      expect(world.fake.hasPane(state.paneId)).toBe(false);
    expect(
      world.fake.layoutString(world.fake.paneWindow(HOST.hostPaneId)),
    ).toBe(original);
    expect(savedSessions()).toEqual(["peer-session"]);
    expect(getRuntimeLayoutOverrides(world.owner)).toEqual({});
    expect(getLayoutController(world.owner)).toBeUndefined();
  });

  it("keeps panes and the saved layout on quit and re-adopts them on startup", async () => {
    const first = session();
    first.start("startup");
    const controller = await activeController();
    const states = await launchTwo(first.scope);
    const restoreSync = vi.spyOn(controller, "restoreSync");
    expect(first.shutdown("quit")).toBeUndefined();
    expect(restoreSync).not.toHaveBeenCalled();
    for (const state of states)
      expect(world.fake.hasPane(state.paneId)).toBe(true);
    expect(savedSessions()).toEqual([world.owner]);
    expect(getLayoutController(world.owner)).toBeUndefined();

    const next = session();
    next.start("startup");
    const adopted = await activeController();
    expect(adopted).not.toBe(controller);
    await vi.waitFor(() =>
      expect(
        adopted
          .status()
          .assignments.map((entry) => entry.key)
          .sort(),
      ).toEqual(states.map((state) => state.id).sort()),
    );
    expect(hostWindowPanes()).toHaveLength(3);
  });

  it("keeps runtime overrides across reload but clears them on startup", async () => {
    const root = session();
    root.start("startup");
    await activeController();
    expect(setRuntimeLayoutOverride(world.owner, "layout", "grid").ok).toBe(
      true,
    );
    root.shutdown("reload");
    expect(getRuntimeLayoutOverrides(world.owner)).toEqual({ layout: "grid" });

    const reloaded = session();
    reloaded.start("reload");
    expect(getRuntimeLayoutOverrides(world.owner)).toEqual({ layout: "grid" });
    const controller = await activeController();
    expect(controller.status().presetId).toBe("grid");
    reloaded.shutdown("quit");
    expect(getRuntimeLayoutOverrides(world.owner)).toEqual({});

    const restarted = session();
    restarted.start("startup");
    expect(getRuntimeLayoutOverrides(world.owner)).toEqual({});
  });

  it("finishes a restore that was busy at shutdown on the next session start", async () => {
    const root = session();
    root.start("startup");
    const controller = await activeController();
    const original = world.fake.layoutString(
      world.fake.paneWindow(HOST.hostPaneId),
    );
    await launchTwo(root.scope);
    vi.spyOn(controller, "restoreSync").mockReturnValueOnce({
      status: "failed",
      reason: "busy",
    });
    await root.shutdown("fork");
    expect(savedSessions()).toEqual([world.owner]);
    expect(hostWindowPanes()).toHaveLength(1);

    // Even an in-memory (`--no-session`) root drains deferred restores.
    const next = session();
    next.start("fork", "forked-session", "");
    expect(savedSessions()).not.toContain(world.owner);
    expect(
      world.fake.layoutString(world.fake.paneWindow(HOST.hostPaneId)),
    ).toBe(original);
  });

  it("keeps a deferred restore queued while its adapter call is in flight", async () => {
    const root = session();
    root.start("startup");
    const controller = await activeController();
    const original = world.fake.layoutString(
      world.fake.paneWindow(HOST.hostPaneId),
    );
    await launchTwo(root.scope);
    vi.spyOn(controller, "restoreSync").mockReturnValueOnce({
      status: "failed",
      reason: "busy",
    });
    const inFlight = vi
      .spyOn(controller, "hasAdapterCallInFlight")
      .mockReturnValue(true);
    await root.shutdown("fork");

    // Restoring now would race the call: the entry stays saved.
    session().start("fork", "forked-session", "");
    expect(savedSessions()).toContain(world.owner);

    inFlight.mockReturnValue(false);
    session().start("fork", "second-fork", "");
    expect(savedSessions()).not.toContain(world.owner);
    expect(
      world.fake.layoutString(world.fake.paneWindow(HOST.hostPaneId)),
    ).toBe(original);
  });

  it("keeps a deferred restore queued while the owner's controller is being created", async () => {
    const root = session();
    root.start("startup");
    const controller = await activeController();
    const original = world.fake.layoutString(
      world.fake.paneWindow(HOST.hostPaneId),
    );
    await launchTwo(root.scope);
    vi.spyOn(controller, "restoreSync").mockReturnValueOnce({
      status: "failed",
      reason: "busy",
    });
    await root.shutdown("fork");

    const { ensureLayoutController, setLayoutRuntimeDepsForTests } =
      await import("../src/layout-runtime");
    const { TmuxLayoutAdapter } = await import("../src/layout-adapters/tmux");
    let release!: (instance: string) => void;
    setLayoutRuntimeDepsForTests({
      adapter: () => new TmuxLayoutAdapter({ runner: world.fake.runner }),
      hostInstance: () => new Promise((resolve) => (release = resolve)),
      hostInstanceSync: () => "4242",
      resolveHost: async () => HOST,
    });
    // A late launch from the retired session is still creating a controller.
    const creation = ensureLayoutController({
      owner: world.owner,
      pi: world.pi,
      cwd: world.cwd,
      host: HOST,
      scopeOwner: sessionOwner(root.scope),
    });

    session().start("fork", "forked-session", "");
    expect(savedSessions()).toContain(world.owner);

    release("4242");
    await expect(creation).resolves.toBeUndefined();
    session().start("fork", "second-fork", "");
    expect(savedSessions()).not.toContain(world.owner);
    expect(
      world.fake.layoutString(world.fake.paneWindow(HOST.hostPaneId)),
    ).toBe(original);
  });

  it("never registers a controller for a session replaced while its host resolves", async () => {
    const pending: ((host: typeof HOST) => void)[] = [];
    const { setLayoutRuntimeDepsForTests } =
      await import("../src/layout-runtime");
    const { TmuxLayoutAdapter } = await import("../src/layout-adapters/tmux");
    setLayoutRuntimeDepsForTests({
      adapter: () => new TmuxLayoutAdapter({ runner: world.fake.runner }),
      hostInstance: async () => "4242",
      resolveHost: () => new Promise((resolve) => pending.push(resolve)),
    });
    const root = session();
    root.start("startup");
    await vi.waitFor(() => expect(pending).toHaveLength(1));
    // A new session replaces this one before the host is known.
    root.start("new", "replacement-session");
    await vi.waitFor(() => expect(pending).toHaveLength(2));
    for (const resolve of pending) resolve(HOST);
    const replacement = await activeController("replacement-session");
    expect(getLayoutController(world.owner)).toBeUndefined();
    replacement.dispose();
  });

  it("never lets a nested in-process session touch the parent's layout", async () => {
    const root = session();
    root.start("startup");
    const controller = await activeController();
    expect(
      setRuntimeLayoutOverride(world.owner, "layout-placement", "oldest").ok,
    ).toBe(true);
    const dispose = vi.spyOn(controller, "dispose");

    const nestedPi = { ...world.pi, getFlag: vi.fn(() => undefined) };
    const nested = session(nestedPi);
    // In-process sub-agent sessions are in-memory: no session file.
    nested.start("startup", "nested-session", "");
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(getLayoutController("nested-session")).toBeUndefined();
    nested.shutdown("quit");

    expect(dispose).not.toHaveBeenCalled();
    expect(getLayoutController(world.owner)).toBe(controller);
    expect(getRuntimeLayoutOverrides(world.owner)).toEqual({
      "layout-placement": "oldest",
    });
    expect(savedSessions()).not.toContain("nested-session");
  });
});
