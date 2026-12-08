import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  launchInteractiveSubagent,
  type InteractiveLaunchParams,
  type InteractiveSubagentState,
} from "../src/interactive-tmux";
import { registerInteractiveSupervisor } from "../src/interactive-supervisor-registration";
import type { InteractiveSupervisorComponent } from "../src/interactive-supervisor-ui";
import { getRuntimeLayoutOverrides } from "../src/layout-config";
import {
  FLAG_SHADOW_NOTE,
  cachedLayoutStatus,
  createSupervisorLayout,
  echo,
  layoutCommandCompletions,
  parseLayoutCommand,
  registerLayoutCommand,
  resolveLayoutAgent,
  runLayoutCommand,
  tokenizeLayoutArgs,
  type LayoutMessage,
  type ParsedLayoutCommand,
} from "../src/layout-command";
import {
  getLayoutController,
  registerLayoutController,
  type LayoutController,
} from "../src/layout-controller";
import { layoutStateFilePath } from "../src/layout-state-store";
import type { SessionScope } from "../src/session-scope";
import { LAYOUT_FLAG } from "../src/settings";
import {
  HOST,
  layoutWorld,
  type LayoutWorld,
} from "./helpers/layout-runtime-kit";
import { createTestSessionScope } from "./session-scope-fixture";

let world!: LayoutWorld;
let scope!: SessionScope;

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
});

afterEach(() => {
  world.cleanup();
});

function parsed(args: string): ParsedLayoutCommand {
  const result = parseLayoutCommand(args);
  if (!result.ok) throw new Error(result.error);
  return result.command;
}

async function run(args: string): Promise<LayoutMessage> {
  return runLayoutCommand(
    { pi: world.pi, scope, settleMs: 5_000 },
    parsed(args),
  );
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

function controller(): LayoutController {
  const found = getLayoutController(world.owner);
  if (found === undefined) throw new Error("no layout controller");
  return found;
}

function stateOf(key: string) {
  return controller()
    .status()
    .assignments.find((entry) => entry.key === key)?.status;
}

function hostWindowPanes(): string[] {
  return world.fake.tiled(world.fake.paneWindow(HOST.hostPaneId));
}

function globalSettingsFile(): string {
  return join(process.env.PI_CODING_AGENT_DIR!, "settings-extensions.json");
}

function projectSettingsFile(): string {
  return join(world.cwd, ".pi", "settings-extensions.json");
}

function rmGlobal(): void {
  rmSync(globalSettingsFile(), { force: true });
}

function savedSetting(file: string, key: string): unknown {
  return JSON.parse(readFileSync(file, "utf8"))["pi-subagentura"]?.[key];
}

async function launchAgents(
  names: readonly string[],
): Promise<InteractiveSubagentState[]> {
  const states: InteractiveSubagentState[] = [];
  for (const name of names) {
    states.push(await launch({ name }));
    await controller().whenIdle();
  }
  return states;
}

describe("parsing", () => {
  it("defaults to status and parses every subcommand", () => {
    expect(parsed("")).toEqual({ kind: "status" });
    expect(parsed("status")).toEqual({ kind: "status" });
    expect(parsed("presets")).toEqual({ kind: "presets" });
    expect(parsed("reload-presets")).toEqual({ kind: "reload-presets" });
    expect(parsed("use grid")).toEqual({ kind: "use", preset: "grid" });
    expect(parsed("use off --save global")).toEqual({
      kind: "use",
      preset: "off",
      save: "global",
    });
    expect(parsed("cap 4 --save project")).toEqual({
      kind: "cap",
      cap: 4,
      save: "project",
    });
    expect(parsed("cap default")).toEqual({ kind: "cap", cap: null });
    expect(parsed("placement oldest")).toEqual({
      kind: "placement",
      placement: "oldest",
    });
    expect(parsed("promote a")).toEqual({ kind: "promote", agent: "a" });
    expect(parsed("promote a 2")).toEqual({
      kind: "promote",
      agent: "a",
      slot: 2,
    });
    expect(parsed("swap a b")).toEqual({ kind: "swap", a: "a", b: "b" });
    expect(parsed("pin a")).toEqual({ kind: "pin", agent: "a" });
    expect(parsed("unpin a")).toEqual({ kind: "unpin", agent: "a" });
    expect(parsed("park a")).toEqual({ kind: "park", agent: "a" });
    expect(parsed("restore")).toEqual({ kind: "restore" });
    expect(parsed("resume")).toEqual({ kind: "resume" });
  });

  it("groups quoted names", () => {
    expect(tokenizeLayoutArgs('swap "my agent" other')).toEqual([
      "swap",
      "my agent",
      "other",
    ]);
    expect(parsed('pin "my agent"')).toEqual({
      kind: "pin",
      agent: "my agent",
    });
  });

  it.each([
    ["bogus", /Unknown subcommand "bogus"/],
    ["use", /Usage: \/subagent-layout use/],
    ["use Bad_Id", /lowercase letters/],
    ["use grid --save", /Usage/],
    ["use grid --save team", /global or project/],
    ["use grid extra", /Usage/],
    ["cap 0", /from 1 to 12/],
    ["cap 13", /from 1 to 12/],
    ["cap two", /from 1 to 12/],
    ["placement middle", /newest or oldest/],
    ["promote", /Usage/],
    ["promote a 0", /slot must be/],
    ["swap a", /Usage/],
    ["pin a b", /Usage/],
    ["status now", /takes no arguments/],
  ])("rejects %j", (args, error) => {
    const result = parseLayoutCommand(args);
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error).toMatch(error);
  });

  it("strips control characters from echoed input", () => {
    const result = parseLayoutCommand("\u001b[31mred");
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error).not.toContain("\u001b");
  });
});

describe("completions", () => {
  const values = (prefix: string) =>
    (layoutCommandCompletions(prefix, scope) ?? []).map((entry) => entry.value);

  it("completes subcommands, preset ids, values, and --save scopes", () => {
    expect(values("")).toContain("status");
    expect(values("")).toHaveLength(13);
    expect(values("p")).toEqual([
      "presets",
      "placement",
      "promote",
      "pin",
      "park",
    ]);
    expect(values("use ")).toEqual([
      "use main-stack",
      "use grid",
      "use focus",
      "use bottom-strip",
      "use off",
    ]);
    expect(values("use g")).toEqual(["use grid"]);
    expect(values("use grid ")).toEqual(["use grid --save"]);
    expect(values("use grid --save ")).toEqual([
      "use grid --save global",
      "use grid --save project",
    ]);
    expect(values("cap ")).toContain("cap 12");
    expect(values("cap ")).toContain("cap default");
    expect(values("placement o")).toEqual(["placement oldest"]);
    expect(layoutCommandCompletions("restore ", scope)).toBeNull();
  });

  it("completes agents by name and id prefix without a controller", async () => {
    const state = await launch({ name: "alpha" });
    expect(values("promote ")).toEqual([
      "promote alpha",
      `promote ${state.id.slice(0, 8)}`,
    ]);
    expect(values("swap alpha ")).toContain("swap alpha alpha");
    expect(values("promote alpha ")).toEqual([]);
    expect(getLayoutController(world.owner)).toBeUndefined();
  });
});

describe("agent addressing", () => {
  const candidates = [
    { key: "0123456789abcdef", name: "alpha" },
    { key: "0123456700000000", name: "beta" },
    { key: "fedcba9876543210", name: "twin" },
    { key: "aaaaaaaa00000000", name: "twin" },
  ];

  it("resolves exact ids, 8- and 16-hex prefixes, and exact names", () => {
    const key = (token: string) => {
      const found = resolveLayoutAgent(token, candidates);
      return found.ok ? found.agent.key : found.error;
    };
    expect(key("0123456789abcdef")).toBe("0123456789abcdef");
    expect(key("fedcba98")).toBe("fedcba9876543210");
    expect(key("beta")).toBe("0123456700000000");
    // Other prefix lengths are not ids.
    expect(key("fedcba9")).toMatch(/No agent matches/);
    expect(key("Alpha")).toMatch(/No agent matches/);
  });

  it("lists the candidates when a token is ambiguous", () => {
    const byName = resolveLayoutAgent("twin", candidates);
    expect(byName).toEqual({
      ok: false,
      error:
        '"twin" matches 2 agents: twin (fedcba98), twin (aaaaaaaa). Use a longer id.',
    });
    const byPrefix = resolveLayoutAgent("01234567", candidates);
    expect(byPrefix.ok).toBe(false);
    if (!byPrefix.ok) {
      expect(byPrefix.error).toContain("alpha (01234567)");
      expect(byPrefix.error).toContain("beta (01234567)");
    }
  });
});

describe("layouts off", () => {
  it("reports off and stays inert for status, settings, and agent commands", async () => {
    await launch({ name: "alpha" });
    const status = await run("status");
    expect(status.text).toMatch(/^Layout off \(default\)\./);
    expect(status.text).toContain("/subagent-layout use <preset>");

    expect((await run("cap 2")).text).toBe(
      "Cap set to 2.\nIt applies when a layout is on.",
    );
    expect((await run("placement oldest")).level).toBe("info");
    expect(getRuntimeLayoutOverrides(world.owner)).toEqual({
      "layout-max-visible": "2",
      "layout-placement": "oldest",
    });
    for (const args of ["promote alpha", "park alpha", "restore", "resume"]) {
      expect((await run(args)).text).toMatch(/^Layouts are off\./);
    }
    expect((await run("use off")).text).toBe(
      "Layouts turned off for this session.",
    );
    expect(getLayoutController(world.owner)).toBeUndefined();
    expect(existsSync(layoutStateFilePath(world.cwd))).toBe(false);
  });

  it("lists presets and reloads preset files without a controller", async () => {
    writeFileSync(join(world.cwd, ".pi", "subagentura-layouts.json"), "{");
    const presets = await run("presets");
    expect(presets.text).toContain("main-stack (builtin)");
    const reload = await run("reload-presets");
    expect(reload.level).toBe("warning");
    expect(reload.text).toMatch(/^Loaded 4 layout presets\./);
    expect(reload.text).not.toContain("{");
    expect(getLayoutController(world.owner)).toBeUndefined();
  });
});

describe("use", () => {
  it("turns a layout on, then off with a final park-and-restore", async () => {
    const on = await run("use main-stack");
    expect(on).toEqual({
      text: "Layout set to main-stack for this session.",
      level: "info",
    });
    expect(controller().status()).toMatchObject({
      enabled: true,
      presetId: "main-stack",
    });
    const [a, b] = await launchAgents(["a", "b"]);
    expect(hostWindowPanes()).toEqual([HOST.hostPaneId, a!.paneId, b!.paneId]);

    const off = await run("use off");
    expect(off.text).toBe("Layouts turned off for this session.");
    expect(controller().status().mode).toBe("off");
    expect(hostWindowPanes()).toEqual([HOST.hostPaneId]);
    expect(world.fake.hasPane(a!.paneId)).toBe(true);
    expect((await run("status")).text).toMatch(/^Layout off \(session\)\./);
  });

  it("refuses an unknown preset and lists the available ones", async () => {
    const result = await run("use nope");
    expect(result.level).toBe("error");
    expect(result.text).toBe(
      'Unknown layout preset "nope". Available: main-stack, grid, focus, bottom-strip, off.',
    );
    expect(getLayoutController(world.owner)).toBeUndefined();
  });

  it("reports that the launch flag shadows the session override", async () => {
    world.pi.getFlag.mockImplementation((name: string) =>
      name === LAYOUT_FLAG ? "off" : undefined,
    );
    const result = await run("use grid");
    expect(result.level).toBe("warning");
    expect(result.text).toContain(`--${LAYOUT_FLAG} sets the layout`);
    expect((await run("status")).text).toContain(
      "the session override is stored but not used",
    );
  });
});

describe("--save", () => {
  it("writes global settings, applies the session override, and warns about a project value", async () => {
    world.enable({ layout: "focus" });
    const result = await run("use grid --save global");
    expect(savedSetting(globalSettingsFile(), "layout")).toBe("grid");
    expect(controller().status().presetId).toBe("grid");
    expect(result.level).toBe("warning");
    expect(result.text).toBe(
      [
        "Layout set to grid for this session.",
        "Saved to global settings.",
        "Project settings also set layout; the project value wins over the saved global value in new sessions.",
      ].join("\n"),
    );
  });

  it("writes project settings without a shadow warning", async () => {
    world.enableGlobal({ "layout-max-visible": "5" });
    const result = await run("cap 2 --save project");
    expect(savedSetting(projectSettingsFile(), "layout-max-visible")).toBe("2");
    expect(result.level).toBe("info");
    const status = await run("status");
    expect(status.text).toContain("cap 2 (session)");
  });

  it("refuses to overwrite a malformed settings file", async () => {
    writeFileSync(globalSettingsFile(), "{ not json");
    const result = await run("placement oldest --save global");
    expect(result).toEqual({
      text: "The global settings file is unreadable or malformed; nothing was saved.",
      level: "error",
    });
    expect(readFileSync(globalSettingsFile(), "utf8")).toBe("{ not json");
    expect(getRuntimeLayoutOverrides(world.owner)).toEqual({});
  });

  it("refuses a project save without a project directory", async () => {
    scope.cwd = undefined;
    const result = await run("cap 2 --save project");
    expect(result.text).toBe(
      "This session has no project directory; use --save global.",
    );
  });
});

describe("agent commands on the simulator", () => {
  beforeEach(() =>
    world.enable({ layout: "main-stack", "layout-max-visible": "2" }),
  );

  it("promotes, parks, pins, unpins, and swaps by name or id", async () => {
    // The minimum visible time keeps the first two agents shown.
    const [a, b, c] = await launchAgents(["a", "b", "c"]);
    expect(stateOf(a!.id)?.state).toBe("visible");
    expect(stateOf(c!.id)?.state).toBe("parked");
    const id8 = c!.id.slice(0, 8);

    expect(await run(`promote ${id8}`)).toEqual({
      text: `Promoted c (${id8}).`,
      level: "info",
    });
    expect(stateOf(c!.id)?.state).toBe("visible");

    expect((await run(`park ${c!.id}`)).text).toBe(`Parked c (${id8}).`);
    expect(stateOf(c!.id)?.state).toBe("userParked");

    expect((await run("pin b")).text).toMatch(/^Pinned b /);
    expect(stateOf(b!.id)).toMatchObject({ pinned: true });
    expect((await run("unpin b")).text).toMatch(/^Unpinned b /);
    expect(stateOf(b!.id)).toMatchObject({ pinned: false });

    const shown = [a!, b!].find(
      (state) => stateOf(state.id)?.state === "visible",
    )!;
    const swap = await run(`swap c ${shown.name}`);
    expect(swap.text).toBe(
      `Swapped c (${id8}) and ${shown.name} (${shown.id.slice(0, 8)}).`,
    );
    expect(stateOf(c!.id)?.state).toBe("visible");
    expect(stateOf(shown.id)?.state).toBe("userParked");

    const status = (await run("status")).text;
    expect(status).toMatch(/^Layout main-stack · cap 2 · mode active/);
    expect(status).toContain(
      `[parked] ${shown.name} (${shown.id.slice(0, 8)})`,
    );
    expect(status).toContain(`] c (${id8})`);
    expect(status).toMatch(/\[slot [12]\] c /);
  });

  it("promotes into a 1-based slot", async () => {
    const [a] = await launchAgents(["a", "b", "c"]);
    await run("promote a 1");
    expect(stateOf(a!.id)).toMatchObject({ state: "visible", slot: 0 });
  });

  it("reports refusals, unknown agents, and ambiguity", async () => {
    await launchAgents(["a", "b", "twin", "twin"]);
    expect((await run("promote zed")).text).toMatch(/^No agent matches "zed"/);
    expect((await run("pin twin")).text).toMatch(/matches 2 agents/);
    await run("pin a");
    await run("pin b");
    const refused = await run("pin twin-nope");
    expect(refused.level).toBe("error");
  });

  it("refuses pins beyond the cap", async () => {
    await launchAgents(["a", "b", "c"]);
    await run("pin a");
    await run("pin b");
    expect(await run("pin c")).toEqual({
      text: "Pins cannot exceed the cap; unpin an agent or raise the cap.",
      level: "error",
    });
  });

  it("changes cap and placement at runtime and restores and resumes", async () => {
    const [a, b, c] = await launchAgents(["a", "b", "c"]);
    expect((await run("cap 3")).text).toBe("Cap set to 3.");
    expect(controller().status().cap).toBe(3);
    for (const state of [a, b, c]) {
      expect(stateOf(state!.id)?.state).toBe("visible");
    }
    expect((await run("placement oldest")).text).toBe(
      "Placement set to oldest.",
    );
    expect((await run("cap default")).text).toBe(
      "Cap cleared for this session; 2 from project settings applies.",
    );
    expect((await run("restore")).text).toBe(
      "Restoring the original arrangement.",
    );
    expect((await run("resume")).text).toBe("Layout management resumed.");
  });
});

describe("supervisor layout bridge", () => {
  it("is empty and inert while layouts are off", async () => {
    const state = await launch({ name: "alpha" });
    const layout = createSupervisorLayout(scope, world.owner);
    expect(layout.controls.active()).toBe(false);
    expect(layout.statusLines()).toEqual([]);
    expect(
      layout.controls.badges({ state, depth: 0, actionable: true }),
    ).toEqual([]);
    expect(await layout.controls.act({ kind: "cap", delta: 1 })).toMatchObject({
      text: expect.stringMatching(/^Layouts are off/),
    });
    expect(getLayoutController(world.owner)).toBeUndefined();
  });

  it("shows badges and a status line and runs overlay actions", async () => {
    world.enable({ layout: "main-stack", "layout-max-visible": "1" });
    const [a, b] = await launchAgents(["a", "b"]);
    const layout = createSupervisorLayout(scope, world.owner, 5_000);
    const row = (state: InteractiveSubagentState) => ({
      state,
      depth: 0,
      actionable: true,
    });
    expect(layout.controls.active()).toBe(true);
    expect(layout.controls.badges(row(a!))).toEqual(["[slot 1]"]);
    expect(layout.controls.badges(row(b!))).toEqual(["[parked]"]);
    expect(layout.statusLines()).toEqual([
      "Layout main-stack · cap 1 · mode active",
    ]);

    expect(
      (await layout.controls.act({ kind: "promote", item: row(b!) })).text,
    ).toMatch(/^Promoted b /);
    expect(layout.controls.badges(row(b!))).toEqual(["[slot 1]"]);
    await layout.controls.act({ kind: "toggle-pin", item: row(b!) });
    expect(layout.controls.badges(row(b!))).toEqual(["[slot 1]", "[pinned]"]);
    await layout.controls.act({ kind: "toggle-pin", item: row(b!) });
    expect(layout.controls.badges(row(b!))).toEqual(["[slot 1]"]);
    await layout.controls.act({ kind: "swap", a: row(b!), b: row(a!) });
    expect(layout.controls.badges(row(a!))).toEqual(["[slot 1]"]);
    expect(layout.controls.badges(row(b!))).toEqual(["[parked]"]);
    await layout.controls.act({ kind: "park", item: row(a!) });
    expect(layout.controls.badges(row(a!))).toEqual(["[parked]"]);

    expect((await layout.controls.act({ kind: "cap", delta: 1 })).text).toBe(
      "Cap set to 2.",
    );
    expect((await layout.controls.act({ kind: "cycle-preset" })).text).toBe(
      "Layout set to grid.",
    );
    expect(layout.statusLines()[0]).toMatch(/^Layout grid · cap 2/);
    const job = { id: "job-1" } as never;
    expect(
      (
        await layout.controls.act({
          kind: "promote",
          item: { kind: "in-process", job, depth: 0, actionable: true },
        })
      ).text,
    ).toBe(
      "Viewers are off. Set layout-viewers to in-process or all in the global settings to open one.",
    );
  });

  it("shows recent notices in the status line only", async () => {
    world.enable({ layout: "main-stack", "layout-max-visible": "1" });
    await launchAgents(["a", "b"]);
    await run("pin a");
    await run("pin b");
    const layout = createSupervisorLayout(scope, world.owner);
    const now = Date.now();
    expect(layout.statusLines(now)[1]).toBe(
      "Layout notice: Pins cannot exceed the cap; unpin an agent or raise the cap.",
    );
    expect(layout.statusLines(now + 120_000)).toHaveLength(1);
  });
});

describe("registration", () => {
  it("registers /subagent-layout with completions and notifies the result", async () => {
    const commands = new Map<string, any>();
    const pi = {
      ...world.pi,
      registerCommand: vi.fn((name: string, options: unknown) =>
        commands.set(name, options),
      ),
    };
    registerLayoutCommand(pi as never, scope);
    const command = commands.get("subagent-layout");
    expect(command.getArgumentCompletions("res")).toEqual([
      expect.objectContaining({ value: "restore" }),
      expect.objectContaining({ value: "resume" }),
    ]);
    const notify = vi.fn();
    await command.handler("cap 99", { ui: { notify } });
    expect(notify).toHaveBeenCalledWith(
      "The cap must be an integer from 1 to 12, or default.",
      "error",
    );
    await command.handler("", { ui: { notify } });
    expect(notify).toHaveBeenLastCalledWith(
      expect.stringMatching(/^Layout off/),
      "info",
    );
  });
});

describe("supervisor overlay registration", () => {
  async function renderOverlay(): Promise<string> {
    let handler: ((args: string, ctx: unknown) => Promise<void>) | undefined;
    registerInteractiveSupervisor(
      {
        registerCommand: (_name: string, command: { handler: any }) => {
          handler = command.handler;
        },
        registerShortcut: vi.fn(),
      } as never,
      scope,
    );
    let rendered = "";
    const custom = vi.fn(async (factory: Function) => {
      const component = factory(
        { requestRender: vi.fn() },
        undefined,
        undefined,
        vi.fn(),
      ) as InteractiveSupervisorComponent;
      rendered = component.render(160).join("\n");
      component.dispose();
      return { kind: "close" };
    });
    await handler?.("", {
      ui: { custom, notify: vi.fn() },
      sessionManager: { getSessionId: () => world.owner },
    });
    return rendered;
  }

  it("shows badges and the layout status line from the session's controller", async () => {
    world.enable({ layout: "main-stack", "layout-max-visible": "1" });
    await launchAgents(["a", "b"]);
    const rendered = await renderOverlay();
    expect(rendered).toContain("[slot 1] [registry]");
    expect(rendered).toContain("[parked] [registry]");
    expect(rendered).toContain("│ Layout main-stack · cap 1 · mode active");
    expect(rendered).toContain("│ Layout: p promote");
  });

  it("shows no badges, help, or status line while layouts are off", async () => {
    await launch({ name: "alpha" });
    const rendered = await renderOverlay();
    expect(rendered).toContain("alpha");
    expect(rendered).not.toMatch(/\[slot|\[parked\]|Layout/);
    expect(getLayoutController(world.owner)).toBeUndefined();
  });
});

describe("edge cases", () => {
  function fakeState(id: string, name: string): InteractiveSubagentState {
    return { id, name, status: "running" } as InteractiveSubagentState;
  }

  /** A registered controller that never settles. */
  function stuckController(cap: number | undefined): LayoutController {
    const stub = {
      owner: world.owner,
      settingsEnabled: true,
      status: () => ({
        enabled: true,
        presetId: "main-stack",
        cap,
        mode: "active",
        sources: {},
        settingsUnresolved: false,
        degradations: [],
        notices: [],
        assignments: [],
        restorePending: false,
      }),
      setPreset: vi.fn(() => ({ ok: true, notices: [] })),
      setCap: vi.fn(() => ({ ok: true, notices: [] })),
      whenIdle: () => new Promise<void>(() => undefined),
      requestReconcile: vi.fn(),
      dispose: vi.fn(() => unregister()),
    } as unknown as LayoutController;
    const unregister = registerLayoutController(stub);
    return stub;
  }

  const values = (prefix: string) =>
    (layoutCommandCompletions(prefix, scope) ?? []).map((entry) => entry.value);

  it("offers only safe names as completions, always with the id prefix", () => {
    scope.interactiveStates.set(
      "1111111111111111",
      fakeState("1111111111111111", "\u001b[31mevil"),
    );
    scope.interactiveStates.set(
      "2222222222222222",
      fakeState("2222222222222222", "zero\u200bwidth"),
    );
    scope.interactiveStates.set(
      "3333333333333333",
      fakeState("3333333333333333", "bidi\u202eoff"),
    );
    scope.interactiveStates.set(
      "4444444444444444",
      fakeState("4444444444444444", "safe-name"),
    );
    expect(values("pin ")).toEqual([
      "pin 11111111",
      "pin 22222222",
      "pin 33333333",
      "pin safe-name",
      "pin 44444444",
    ]);
  });

  it("keeps quoted names when rebuilding the completed arguments", () => {
    scope.interactiveStates.set(
      "1111111111111111",
      fakeState("1111111111111111", "my agent"),
    );
    scope.interactiveStates.set(
      "2222222222222222",
      fakeState("2222222222222222", "other"),
    );
    expect(values('swap "my agent" o')).toEqual(['swap "my agent" other']);
    expect(values('swap "my ag')).toEqual([]);
  });

  it("strips bidi and zero-width characters and truncates on code points", () => {
    expect(echo("a\u202eb\u200bc\u2066d")).toBe("a b c d");
    const long = "😀".repeat(60);
    const echoed = echo(long);
    expect([...echoed]).toHaveLength(48);
    expect(echoed.endsWith("😀…")).toBe(true);
  });

  it("reports the cap and source that apply after cap default", async () => {
    world.enableGlobal({ "layout-max-visible": "5" });
    expect((await run("cap default")).text).toBe(
      "Cap cleared for this session; 5 from global settings applies.\nIt applies when a layout is on.",
    );
    world.enable({ layout: "grid" });
    rmGlobal();
    expect((await run("cap default")).text).toBe(
      "Cap cleared; the preset maximum (4) applies.",
    );
  });

  it("keeps +/- within the preset maximum", async () => {
    world.enable({ layout: "main-stack" });
    await launchAgents(["a"]);
    const layout = createSupervisorLayout(scope, world.owner, 5_000);
    expect(controller().status().cap).toBe(3);
    expect(await layout.controls.act({ kind: "cap", delta: 1 })).toEqual({
      text: "Cap is already at the preset maximum (3).",
      level: "info",
    });
    expect((await layout.controls.act({ kind: "cap", delta: -1 })).text).toBe(
      "Cap set to 2.",
    );
    expect((await layout.controls.act({ kind: "cap", delta: 1 })).text).toBe(
      "Cap set to 3.",
    );
    await run("cap 1");
    expect((await layout.controls.act({ kind: "cap", delta: -1 })).text).toBe(
      "Cap is already 1.",
    );
  });

  it("refuses +/- while the cap is unknown", async () => {
    const stub = stuckController(undefined);
    const layout = createSupervisorLayout(scope, world.owner, 10);
    expect((await layout.controls.act({ kind: "cap", delta: 1 })).text).toBe(
      "The cap is not known until the layout starts.",
    );
    expect(stub.setCap).not.toHaveBeenCalled();
  });

  it("reports the launch flag when L changes a preset it shadows", async () => {
    world.pi.getFlag.mockImplementation((name: string) =>
      name === LAYOUT_FLAG ? "main-stack" : undefined,
    );
    await launch({ name: "a" });
    await controller().whenIdle();
    const layout = createSupervisorLayout(scope, world.owner, 5_000);
    expect(layout.controls.active()).toBe(true);
    expect(await layout.controls.act({ kind: "cycle-preset" })).toEqual({
      text: `Layout set to grid.\n${FLAG_SHADOW_NOTE}`,
      level: "warning",
    });
  });

  it.each([
    ["an array root", "[]"],
    ["a non-object section", JSON.stringify({ "pi-subagentura": "x" })],
    ["invalid JSON", "{"],
  ])("refuses to save over a global file with %s", async (_label, text) => {
    writeFileSync(globalSettingsFile(), text);
    const result = await run("use grid --save global");
    expect(result.text).toBe(
      "The global settings file is unreadable or malformed; nothing was saved.",
    );
    expect(readFileSync(globalSettingsFile(), "utf8")).toBe(text);
  });

  it("refuses to save over a malformed project file", async () => {
    writeFileSync(projectSettingsFile(), "[1,");
    const result = await run("cap 2 --save project");
    expect(result.text).toBe(
      "The project settings file is unreadable or malformed; nothing was saved.",
    );
    expect(readFileSync(projectSettingsFile(), "utf8")).toBe("[1,");
  });

  it("returns from use off within the bound when the controller never idles", async () => {
    const stub = stuckController(3);
    const started = Date.now();
    const result = await runLayoutCommand(
      { pi: world.pi, scope, settleMs: 50 },
      parsed("use off"),
    );
    expect(result.text).toBe("Layouts turned off for this session.");
    expect(stub.setPreset).toHaveBeenCalledWith("off");
    expect(Date.now() - started).toBeLessThan(2_000);
  });

  it("reads no status in the overlay while layouts are off", async () => {
    await run("use main-stack");
    await run("use off");
    const off = controller();
    const status = vi.spyOn(off, "status");
    const layout = createSupervisorLayout(scope, world.owner);
    for (let tick = 0; tick < 3; tick++) layout.refresh();
    expect(layout.controls.active()).toBe(false);
    expect(layout.statusLines()).toEqual([]);
    expect(values("promote ")).toEqual([]);
    expect(cachedLayoutStatus(off)).toBeUndefined();
    expect(status).not.toHaveBeenCalled();
  });

  it("serves completions from one status read per tick", async () => {
    world.enable({ layout: "main-stack" });
    await launchAgents(["a"]);
    const status = vi.spyOn(controller(), "status");
    values("pin ");
    values("pin a");
    values("swap a ");
    expect(status.mock.calls.length).toBeLessThanOrEqual(1);
  });
});
