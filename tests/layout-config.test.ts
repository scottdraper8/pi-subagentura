import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { execFileSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createEventBus } from "@earendil-works/pi-coding-agent";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import registerExtension, {
  LayoutPresetRegistrationError as PublicRegistrationError,
  registerSubagentLayoutPreset as publicRegister,
} from "../src/subagent";
import {
  LAYOUT_PRESET_EVENT,
  LAYOUT_PRESET_READY_EVENT,
  LayoutPresetRegistrationError,
  MAX_LAYOUT_PRESET_FILE_BYTES,
  MAX_LAYOUT_PRESETS_PER_FILE,
  bindRuntimeLayoutOverrides,
  clearRuntimeLayoutOverrides,
  getRuntimeLayoutOverrides,
  handleLayoutPresetEvent,
  layoutPresetFilePaths,
  loadLayoutPresetCatalog,
  readLayoutSettingsWithStatus,
  registerLayoutPresetEvents,
  registerSubagentLayoutPreset,
  releaseRuntimeLayoutOverrides,
  resetLayoutPresetRegistrations,
  setRuntimeLayoutOverride,
  toLayoutConfig,
  type LayoutRuntimeOverrideStore,
  type LayoutSettingKey,
} from "../src/layout-config";
import { BUILTIN_PRESETS } from "../src/layout-presets";
import { LAYOUT_FLAG } from "../src/settings";

const SECRET = "private-secret-value";
const OWNER = "parent-session";
const NESTED = "nested-session";

interface Sandbox {
  root: string;
  cwd: string;
  agentDir: string;
}

let sandbox!: Sandbox;

beforeEach(() => {
  const root = mkdtempSync(join(tmpdir(), "subagentura-layout-config-"));
  sandbox = { root, cwd: join(root, "project"), agentDir: join(root, "agent") };
  mkdirSync(join(sandbox.cwd, ".pi"), { recursive: true });
  mkdirSync(sandbox.agentDir, { recursive: true });
});

afterEach(() => {
  resetLayoutPresetRegistrations();
  releaseRuntimeLayoutOverrides(OWNER);
  releaseRuntimeLayoutOverrides(NESTED);
  vi.restoreAllMocks();
  rmSync(sandbox.root, { recursive: true, force: true });
});

function options() {
  return { cwd: sandbox.cwd, agentDir: sandbox.agentDir, owner: OWNER };
}

function api(flag?: unknown) {
  return {
    getFlag: vi.fn((name: string) => (name === LAYOUT_FLAG ? flag : undefined)),
  } as any;
}

function writeSettings(
  scope: "project" | "global",
  values: Record<string, unknown> | string,
): void {
  const path =
    scope === "project"
      ? join(sandbox.cwd, ".pi", "settings-extensions.json")
      : join(sandbox.agentDir, "settings-extensions.json");
  writeFileSync(
    path,
    typeof values === "string"
      ? values
      : JSON.stringify({ "pi-subagentura": values }),
  );
}

function presetPath(scope: "project" | "global"): string {
  return scope === "project"
    ? join(sandbox.cwd, ".pi", "subagentura-layouts.json")
    : join(sandbox.agentDir, "subagentura-layouts.json");
}

function preset(id: string, overrides: Record<string, unknown> = {}) {
  return {
    id,
    label: `Preset ${id}`,
    main: { position: "left", size: 55 },
    agents: { arrangement: "grid", maxVisible: 4 },
    overflow: "park",
    focus: { zoomPromoted: false },
    native: {},
    ...overrides,
  };
}

function writePresets(
  scope: "project" | "global",
  presets: unknown[],
  extra: Record<string, unknown> = {},
): void {
  writeFileSync(
    presetPath(scope),
    JSON.stringify({ schemaVersion: 1, presets, ...extra }),
  );
}

function read(flag?: unknown, onInvalid = vi.fn()) {
  return readLayoutSettingsWithStatus(api(flag), options(), onInvalid).settings;
}

function reports(onInvalid: ReturnType<typeof vi.fn>): string {
  return JSON.stringify(onInvalid.mock.calls);
}

describe("layout settings precedence", () => {
  it("defaults to layouts off with documented policy defaults", () => {
    const settings = read();
    expect(settings).toMatchObject({
      presetId: "off",
      preset: undefined,
      maxVisible: undefined,
      placement: "newest",
      restore: "on-idle",
      workflowAgents: "off",
      viewers: "off",
      focus: "keep",
    });
    expect(Object.values(settings.sources)).toEqual(Array(7).fill("default"));
    expect(toLayoutConfig(settings)).toBeUndefined();
  });

  const layers = ["flag", "runtime", "project", "global"] as const;
  const ids = {
    flag: "grid",
    runtime: "focus",
    project: "bottom-strip",
    global: "main-stack",
  } as const;
  const matrix = Array.from({ length: 16 }, (_, mask) =>
    layers.filter((_, bit) => (mask & (1 << bit)) !== 0),
  );

  it.each(matrix.map((present) => [present.join("+") || "none", present]))(
    "resolves layout from the highest scope present: %s",
    (_name, present) => {
      const set = new Set(present as readonly string[]);
      if (set.has("runtime")) {
        expect(setRuntimeLayoutOverride(OWNER, "layout", ids.runtime)).toEqual({
          ok: true,
        });
      }
      if (set.has("project")) writeSettings("project", { layout: ids.project });
      if (set.has("global")) writeSettings("global", { layout: ids.global });
      const winner = layers.find((layer) => set.has(layer));
      const settings = read(set.has("flag") ? ids.flag : undefined);
      expect(settings.presetId).toBe(winner ? ids[winner] : "off");
      expect(settings.sources.layout).toBe(winner ?? "default");
    },
  );

  it.each([
    ["layout-max-visible", "5", "4", "3", 5, 4, 3, undefined],
    [
      "layout-placement",
      "oldest",
      "newest",
      "oldest",
      "oldest",
      "newest",
      "oldest",
      "newest",
    ],
    [
      "layout-restore",
      "never",
      "on-close",
      "never",
      "never",
      "on-close",
      "never",
      "on-idle",
    ],
    [
      "layout-workflow-agents",
      "viewer",
      "live",
      "viewer",
      "viewer",
      "live",
      "viewer",
      "off",
    ],
  ] as const)(
    "resolves %s as runtime > project > global > default",
    (
      key,
      runtime,
      project,
      global,
      runtimeValue,
      projectValue,
      globalValue,
      fallback,
    ) => {
      const field = fieldOf(key);
      expect(read()[field]).toBe(fallback);
      writeSettings("global", { [key]: global });
      expect(read()[field]).toBe(globalValue);
      writeSettings("project", { [key]: project });
      expect(read()[field]).toBe(projectValue);
      expect(read().sources[key]).toBe("project");
      setRuntimeLayoutOverride(OWNER, key, runtime);
      expect(read()[field]).toBe(runtimeValue);
      expect(read().sources[key]).toBe("runtime");
    },
  );

  it("treats empty values as unset", () => {
    writeSettings("global", { layout: "grid", "layout-placement": "oldest" });
    writeSettings("project", { layout: "", "layout-placement": "" });
    const onInvalid = vi.fn();
    expect(read(undefined, onInvalid)).toMatchObject({
      presetId: "grid",
      placement: "oldest",
      sources: { layout: "global", "layout-placement": "global" },
    });
    expect(onInvalid).not.toHaveBeenCalled();
  });

  it("treats an empty cap as unset and maps settings to the engine config", () => {
    writeSettings("global", { layout: "grid", "layout-max-visible": "2" });
    writeSettings("project", { "layout-max-visible": "" });
    const settings = read();
    expect(settings.maxVisible).toBe(2);
    expect(toLayoutConfig(settings, "tmux")).toEqual({
      preset: BUILTIN_PRESETS.find((entry) => entry.id === "grid"),
      cap: 2,
      placement: "newest",
      restore: "on-idle",
      focus: "keep",
      settledDemotion: true,
      workflowAgents: "off",
      backend: "tmux",
    });
    writeSettings("global", { layout: "grid" });
    expect(toLayoutConfig(read())).not.toHaveProperty("cap");
  });

  it("reads only the global file without an authoritative cwd", () => {
    writeSettings("project", { layout: "grid" });
    writePresets("project", [preset("project-only")]);
    writeSettings("global", { layout: "focus" });
    const { settings } = readLayoutSettingsWithStatus(api(), {
      agentDir: sandbox.agentDir,
    });
    expect(settings.presetId).toBe("focus");
    expect(layoutPresetFilePaths({ agentDir: sandbox.agentDir })).toEqual([
      { scope: "global", path: presetPath("global") },
    ]);
  });
});

function fieldOf(key: LayoutSettingKey) {
  switch (key) {
    case "layout-max-visible":
      return "maxVisible" as const;
    case "layout-placement":
      return "placement" as const;
    case "layout-restore":
      return "restore" as const;
    case "layout-workflow-agents":
      return "workflowAgents" as const;
    default:
      throw new Error(`unmapped ${key}`);
  }
}

describe("invalid layout settings", () => {
  it.each([
    ["layout", SECRET, "main-stack", "presetId"],
    ["layout", "unknown-preset", "main-stack", "presetId"],
    ["layout-max-visible", "13", "4", "maxVisible"],
    ["layout-max-visible", "0", "4", "maxVisible"],
    ["layout-max-visible", 4, "4", "maxVisible"],
    ["layout-placement", SECRET, "oldest", "placement"],
    ["layout-restore", true, "never", "restore"],
    ["layout-workflow-agents", SECRET, "live", "workflowAgents"],
  ] as const)(
    "skips an invalid project %s and uses the global value",
    (key, invalid, global, field) => {
      writeSettings("project", { [key]: invalid });
      writeSettings("global", { [key]: global });
      const onInvalid = vi.fn();
      const settings = read(undefined, onInvalid);
      expect(String(settings[field])).toBe(global);
      expect(settings.sources[key]).toBe("global");
      expect(onInvalid).toHaveBeenCalledWith(expect.stringContaining(key));
      expect(reports(onInvalid)).not.toContain(SECRET);
      expect(reports(onInvalid)).not.toContain("unknown-preset");
    },
  );

  it("reports a malformed settings file without its contents", () => {
    writeSettings("project", `{${SECRET}`);
    writeSettings("global", { layout: "grid" });
    const onInvalid = vi.fn();
    expect(read(undefined, onInvalid).presetId).toBe("grid");
    expect(onInvalid).toHaveBeenCalledWith(expect.stringContaining("layout"));
    expect(reports(onInvalid)).not.toContain(SECRET);
  });

  it.each(["layout-viewers", "layout-focus"] as const)(
    "ignores the global-only %s at project scope with a warning",
    (key) => {
      const [projectValue, globalValue] =
        key === "layout-viewers" ? ["all", "in-process"] : ["follow", "keep"];
      writeSettings("project", { [key]: projectValue });
      const onInvalid = vi.fn();
      const field = key === "layout-viewers" ? "viewers" : "focus";
      expect(read(undefined, onInvalid)[field]).toBe(
        key === "layout-viewers" ? "off" : "keep",
      );
      expect(onInvalid).toHaveBeenCalledWith(
        expect.stringMatching(new RegExp(`${key}.*global-only`)),
      );
      expect(reports(onInvalid)).not.toContain(projectValue);

      writeSettings("global", { [key]: globalValue });
      const settings = read();
      expect(settings[field]).toBe(globalValue);
      expect(settings.sources[key]).toBe("global");
    },
  );

  it("refuses the global-only workflow viewer value at project scope", () => {
    writeSettings("project", { "layout-workflow-agents": "viewer" });
    const onInvalid = vi.fn();
    expect(read(undefined, onInvalid).workflowAgents).toBe("off");
    expect(onInvalid).toHaveBeenCalledWith(
      expect.stringMatching(/layout-workflow-agents.*value is global-only/),
    );

    writeSettings("global", { "layout-workflow-agents": "viewer" });
    expect(read().workflowAgents).toBe("viewer");
    writeSettings("project", { "layout-workflow-agents": "live" });
    expect(read()).toMatchObject({
      workflowAgents: "live",
      sources: { "layout-workflow-agents": "project" },
    });
  });

  it("never throws for invalid values", () => {
    writeSettings("project", { layout: SECRET, "layout-focus": "follow" });
    expect(read("Not An Id")).toMatchObject({
      presetId: "off",
      sources: { layout: "flag" },
    });
    expect(read().presetId).toBe("off");
  });
});

describe("--subagentura-layout", () => {
  it.each(["Grid", "a_b", "-x", "", true, 3, "x".repeat(49)])(
    "turns layouts off and reports invalid flag syntax %j",
    (value) => {
      writeSettings("project", { layout: "grid" });
      const onInvalid = vi.fn();
      expect(read(value, onInvalid)).toMatchObject({
        presetId: "off",
        sources: { layout: "flag" },
      });
      expect(onInvalid).toHaveBeenCalledTimes(1);
      expect(onInvalid).toHaveBeenCalledWith(
        expect.stringMatching(/--subagentura-layout.*layouts are off/),
      );
    },
  );

  it("turns layouts off for a well-formed unknown preset instead of falling back", () => {
    writeSettings("project", { layout: "grid" });
    setRuntimeLayoutOverride(OWNER, "layout", "focus");
    const onInvalid = vi.fn();
    const settings = read("not-installed", onInvalid);
    expect(settings).toMatchObject({ presetId: "off", preset: undefined });
    expect(settings.sources.layout).toBe("flag");
    expect(onInvalid).toHaveBeenCalledWith(
      expect.stringContaining("--subagentura-layout"),
    );
    expect(reports(onInvalid)).not.toContain("not-installed");
  });

  it("accepts off, built-ins, and file presets", () => {
    writeSettings("global", { layout: "grid" });
    expect(read("off").presetId).toBe("off");
    expect(read("focus").presetId).toBe("focus");
    writePresets("global", [preset("wide-review")]);
    expect(read("wide-review").preset?.label).toBe("Preset wide-review");
  });

  it("treats an unset or false flag as absent", () => {
    writeSettings("global", { layout: "grid" });
    expect(read(undefined).presetId).toBe("grid");
    expect(read(false).presetId).toBe("grid");
  });
});

describe("layout preset files", () => {
  it("loads global and project presets with project winning by id", () => {
    writePresets("global", [
      preset("shared", { label: "Global shared" }),
      preset("global-only"),
    ]);
    writePresets("project", [preset("shared", { label: "Project shared" })]);
    const catalog = loadLayoutPresetCatalog(options());
    expect(catalog.get("shared")?.label).toBe("Project shared");
    expect(
      catalog.list().map(({ preset: entry, source }) => [entry.id, source]),
    ).toEqual([
      ...BUILTIN_PRESETS.map((entry) => [entry.id, "builtin"]),
      ["global-only", "global"],
      ["shared", "project"],
    ]);
    writeSettings("project", { layout: "global-only" });
    expect(read().presetId).toBe("global-only");
  });

  it("never lets a file shadow a built-in or reserved id", () => {
    writePresets("project", [preset("grid", { label: SECRET }), preset("off")]);
    const onInvalid = vi.fn();
    const catalog = loadLayoutPresetCatalog(options(), onInvalid);
    expect(catalog.get("grid")).toBe(
      BUILTIN_PRESETS.find((entry) => entry.id === "grid"),
    );
    expect(catalog.get("off")).toBeUndefined();
    expect(onInvalid).toHaveBeenCalledTimes(2);
    expect(onInvalid).toHaveBeenCalledWith(
      expect.stringContaining("reserved-id at id"),
    );
    expect(reports(onInvalid)).not.toContain(SECRET);
  });

  it("skips invalid and duplicate presets individually", () => {
    writePresets("global", [
      preset("first"),
      preset("bad", { main: { position: SECRET, size: 55 } }),
      preset("first", { label: "Duplicate" }),
      preset("second"),
    ]);
    const onInvalid = vi.fn();
    const catalog = loadLayoutPresetCatalog(options(), onInvalid);
    expect(catalog.get("first")?.label).toBe("Preset first");
    expect(catalog.get("second")).toBeDefined();
    expect(catalog.get("bad")).toBeUndefined();
    expect(onInvalid.mock.calls.map(([message]) => message)).toEqual([
      expect.stringMatching(/preset 2 .*invalid-value at main\.position/),
      expect.stringMatching(/preset 3 .*repeats an earlier preset id/),
    ]);
    expect(reports(onInvalid)).not.toContain(SECRET);
  });

  it.each([
    ["invalid JSON", `{"presets": [${SECRET}`, /not valid JSON/],
    ["a non-object", JSON.stringify([SECRET]), /must be an object/],
    [
      "a wrong schema version",
      JSON.stringify({ schemaVersion: 2, presets: [] }),
      /must be an object/,
    ],
    [
      "an unknown top-level property",
      JSON.stringify({ schemaVersion: 1, presets: [], extra: SECRET }),
      /must be an object/,
    ],
    [
      "too many presets",
      JSON.stringify({
        schemaVersion: 1,
        presets: Array.from(
          { length: MAX_LAYOUT_PRESETS_PER_FILE + 1 },
          (_, i) => preset(`p${i}`),
        ),
      }),
      /more than 32 presets/,
    ],
    [
      "an oversized document",
      JSON.stringify({
        schemaVersion: 1,
        presets: [preset("big", { label: "x" })],
        pad: SECRET.repeat(MAX_LAYOUT_PRESET_FILE_BYTES / SECRET.length + 1),
      }),
      /larger than 64 KiB/,
    ],
  ])("skips a file with %s without echoing it", (_name, content, reason) => {
    writeFileSync(presetPath("project"), content);
    writePresets("global", [preset("kept")]);
    const onInvalid = vi.fn();
    const catalog = loadLayoutPresetCatalog(options(), onInvalid);
    expect(catalog.get("kept")).toBeDefined();
    expect(catalog.get("p0")).toBeUndefined();
    expect(onInvalid).toHaveBeenCalledOnce();
    expect(onInvalid).toHaveBeenCalledWith(expect.stringMatching(reason));
    expect(onInvalid).toHaveBeenCalledWith(
      expect.stringContaining("project layout preset file"),
    );
    expect(reports(onInvalid)).not.toContain(SECRET);
  });

  it("accepts exactly the preset and size limits", () => {
    writePresets(
      "global",
      Array.from({ length: MAX_LAYOUT_PRESETS_PER_FILE }, (_, i) =>
        preset(`p${i}`),
      ),
    );
    const onInvalid = vi.fn();
    expect(
      loadLayoutPresetCatalog(options(), onInvalid).get(
        `p${MAX_LAYOUT_PRESETS_PER_FILE - 1}`,
      ),
    ).toBeDefined();
    expect(onInvalid).not.toHaveBeenCalled();
  });

  it("refuses a symlinked preset file", () => {
    const target = join(sandbox.root, "elsewhere.json");
    writeFileSync(
      target,
      JSON.stringify({ schemaVersion: 1, presets: [preset("linked")] }),
    );
    symlinkSync(target, presetPath("project"));
    const onInvalid = vi.fn();
    expect(
      loadLayoutPresetCatalog(options(), onInvalid).get("linked"),
    ).toBeUndefined();
    expect(onInvalid).toHaveBeenCalledWith(
      expect.stringContaining("symbolic link"),
    );
  });

  it("refuses non-regular, foreign-owned, and world-writable files", () => {
    mkdirSync(presetPath("project"));
    writePresets("global", [preset("shared-host")]);
    chmodSync(presetPath("global"), 0o666);
    const onInvalid = vi.fn();
    const catalog = loadLayoutPresetCatalog(options(), onInvalid);
    expect(catalog.get("shared-host")).toBeUndefined();
    expect(onInvalid.mock.calls.map(([message]) => message)).toEqual([
      expect.stringContaining("not a regular file"),
      expect.stringContaining("writable by other users"),
    ]);

    chmodSync(presetPath("global"), 0o644);
    expect(loadLayoutPresetCatalog(options()).get("shared-host")).toBeDefined();
    if (typeof process.getuid === "function") {
      const uid = process.getuid();
      vi.spyOn(process, "getuid").mockReturnValue(uid + 1);
      const foreign = vi.fn();
      expect(
        loadLayoutPresetCatalog(options(), foreign).get("shared-host"),
      ).toBeUndefined();
      expect(foreign).toHaveBeenCalledWith(
        expect.stringContaining("not owned by the current user"),
      );
    }
  });

  it("refuses a FIFO without blocking", () => {
    execFileSync("mkfifo", [presetPath("project")]);
    const onInvalid = vi.fn();
    loadLayoutPresetCatalog(options(), onInvalid);
    expect(onInvalid).toHaveBeenCalledWith(
      expect.stringContaining("not a regular file"),
    );
  });

  it("re-reads preset files on every resolution", () => {
    writeSettings("global", { layout: "later" });
    const onInvalid = vi.fn();
    expect(read(undefined, onInvalid).presetId).toBe("off");
    writePresets("global", [preset("later")]);
    expect(read().presetId).toBe("later");
  });
});

describe("registerSubagentLayoutPreset", () => {
  it("is exported with its error class from the extension entry point", () => {
    expect(publicRegister).toBe(registerSubagentLayoutPreset);
    expect(PublicRegistrationError).toBe(LayoutPresetRegistrationError);
  });

  it("registers a usable preset and unregisters it", () => {
    const unregister = registerSubagentLayoutPreset(preset("ext-preset"));
    writeSettings("global", { layout: "ext-preset" });
    const settings = read();
    expect(settings.presetId).toBe("ext-preset");
    expect(
      loadLayoutPresetCatalog(options())
        .list()
        .find((entry) => entry.preset.id === "ext-preset")?.source,
    ).toBe("registered");
    unregister();
    unregister();
    expect(read().presetId).toBe("off");
  });

  it.each([...BUILTIN_PRESETS.map((entry) => entry.id), "off"])(
    "rejects the reserved id %s",
    (id) => {
      let error: unknown;
      try {
        registerSubagentLayoutPreset(preset(id));
      } catch (caught) {
        error = caught;
      }
      expect(error).toBeInstanceOf(LayoutPresetRegistrationError);
      expect((error as LayoutPresetRegistrationError).errors).toEqual([
        { code: "reserved-id", field: "id" },
      ]);
    },
  );

  it("throws validator codes without echoing the definition", () => {
    expect(() =>
      registerSubagentLayoutPreset(
        preset("bad-one", { label: `\u0007${SECRET}` }),
      ),
    ).toThrow(/invalid-label at label/);
    expect(() =>
      registerSubagentLayoutPreset(
        preset("bad-one", { label: `\u0007${SECRET}` }),
      ),
    ).not.toThrow(new RegExp(SECRET));
    expect(() => registerSubagentLayoutPreset(SECRET)).toThrow(
      LayoutPresetRegistrationError,
    );
  });

  it("stacks differing definitions with the latest winning", () => {
    const label = () => loadLayoutPresetCatalog(options()).get("dup")?.label;
    const first = registerSubagentLayoutPreset(
      preset("dup", { label: "First" }),
    );
    const second = registerSubagentLayoutPreset(
      preset("dup", { label: "Second" }),
    );
    expect(label()).toBe("Second");
    second();
    expect(label()).toBe("First");
    const third = registerSubagentLayoutPreset(
      preset("dup", { label: "Third" }),
    );
    first();
    expect(label()).toBe("Third");
    third();
    expect(label()).toBeUndefined();
  });

  it("reference-counts identical definitions, one decrement per handle", () => {
    const has = () => loadLayoutPresetCatalog(options()).get("same");
    const parent = registerSubagentLayoutPreset(preset("same"));
    const nested = registerSubagentLayoutPreset(preset("same"));
    nested();
    nested();
    expect(has()).toBeDefined();
    parent();
    expect(has()).toBeUndefined();
  });

  it("lets file presets win over registered presets with the same id", () => {
    registerSubagentLayoutPreset(preset("team", { label: "Registered" }));
    writePresets("global", [preset("team", { label: "From file" })]);
    expect(loadLayoutPresetCatalog(options()).get("team")?.label).toBe(
      "From file",
    );
  });
});

describe("layout preset event bus", () => {
  function rootApi(events = createEventBus()) {
    return {
      registerTool: vi.fn(),
      registerMessageRenderer: vi.fn(),
      registerFlag: vi.fn(),
      registerCommand: vi.fn(),
      registerShortcut: vi.fn(),
      getFlag: vi.fn(() => undefined),
      on: vi.fn(),
      events,
    };
  }

  it("registers, replies, and unregisters through pi.events", () => {
    const events = createEventBus();
    const ready = vi.fn();
    events.on(LAYOUT_PRESET_READY_EVENT, ready);
    registerExtension(rootApi(events) as any);
    expect(ready).toHaveBeenCalledWith({ event: LAYOUT_PRESET_EVENT });

    const reply = vi.fn();
    events.emit(LAYOUT_PRESET_EVENT, { preset: preset("bus-preset"), reply });
    expect(reply).toHaveBeenCalledWith({ ok: true, id: "bus-preset" });
    expect(loadLayoutPresetCatalog(options()).get("bus-preset")).toBeDefined();

    events.emit(LAYOUT_PRESET_EVENT, {
      action: "unregister",
      id: "bus-preset",
      reply,
    });
    expect(reply).toHaveBeenLastCalledWith({ ok: true, id: "bus-preset" });
    expect(
      loadLayoutPresetCatalog(options()).get("bus-preset"),
    ).toBeUndefined();
  });

  it("rejects reserved ids and malformed payloads without throwing", () => {
    const bus = {};
    const reply = vi.fn();
    expect(
      handleLayoutPresetEvent({ preset: preset("focus"), reply }, bus),
    ).toEqual({ ok: false, errors: [{ code: "reserved-id", field: "id" }] });
    expect(reply).toHaveBeenCalledWith({
      ok: false,
      errors: [{ code: "reserved-id", field: "id" }],
    });
    expect(handleLayoutPresetEvent(SECRET, bus)).toMatchObject({ ok: false });
    expect(handleLayoutPresetEvent({ action: SECRET }, bus)).toMatchObject({
      ok: false,
    });
    expect(
      handleLayoutPresetEvent(
        { action: "unregister", id: "never-registered" },
        bus,
      ),
    ).toEqual({ ok: false, errors: [{ code: "invalid-id", field: "id" }] });
    const hostile = {
      get preset(): unknown {
        throw new Error(SECRET);
      },
    };
    expect(handleLayoutPresetEvent(hostile, bus)).toEqual({
      ok: false,
      errors: [{ code: "unreadable", field: "preset" }],
    });
    expect(
      handleLayoutPresetEvent(
        {
          preset: preset("reply-throws"),
          reply: () => {
            throw new Error("reply failed");
          },
        },
        bus,
      ),
    ).toEqual({ ok: true, id: "reply-throws" });
  });

  it("keeps one registration per bus and id", () => {
    const bus = {};
    const label = () => loadLayoutPresetCatalog(options()).get("again")?.label;
    handleLayoutPresetEvent({ preset: preset("again", { label: "One" }) }, bus);
    handleLayoutPresetEvent({ preset: preset("again", { label: "One" }) }, bus);
    handleLayoutPresetEvent({ preset: preset("again", { label: "Two" }) }, bus);
    expect(label()).toBe("Two");
    expect(
      handleLayoutPresetEvent({ action: "unregister", id: "again" }, bus),
    ).toEqual({ ok: true, id: "again" });
    expect(label()).toBeUndefined();
  });

  it("keeps a parent bus listener when a nested session loads on another bus", () => {
    const parent = createEventBus();
    const nested = createEventBus();
    registerExtension(rootApi(parent) as any);
    registerLayoutPresetEvents(rootApi(nested) as any);
    const reply = vi.fn();
    parent.emit(LAYOUT_PRESET_EVENT, { preset: preset("parent-bus"), reply });
    expect(reply).toHaveBeenCalledWith({ ok: true, id: "parent-bus" });
    nested.emit(LAYOUT_PRESET_EVENT, { preset: preset("nested-bus"), reply });
    expect(reply).toHaveBeenLastCalledWith({ ok: true, id: "nested-bus" });
  });

  it("lets a nested session release only its own registrations", () => {
    const parent = createEventBus();
    const nested = createEventBus();
    registerLayoutPresetEvents(rootApi(parent) as any);
    registerLayoutPresetEvents(rootApi(nested) as any);
    const has = (id: string) => loadLayoutPresetCatalog(options()).get(id);
    parent.emit(LAYOUT_PRESET_EVENT, { preset: preset("shared-bus") });
    parent.emit(LAYOUT_PRESET_EVENT, { preset: preset("parent-only") });
    nested.emit(LAYOUT_PRESET_EVENT, { preset: preset("shared-bus") });

    const reply = vi.fn();
    nested.emit(LAYOUT_PRESET_EVENT, {
      action: "unregister",
      id: "parent-only",
      reply,
    });
    expect(reply).toHaveBeenCalledWith({
      ok: false,
      errors: [{ code: "invalid-id", field: "id" }],
    });
    nested.emit(LAYOUT_PRESET_EVENT, {
      action: "unregister",
      id: "shared-bus",
    });
    expect(has("shared-bus")).toBeDefined();
    expect(has("parent-only")).toBeDefined();

    const programmatic = registerSubagentLayoutPreset(preset("parent-only"));
    programmatic();
    expect(has("parent-only")).toBeDefined();
    parent.emit(LAYOUT_PRESET_EVENT, {
      action: "unregister",
      id: "shared-bus",
    });
    expect(has("shared-bus")).toBeUndefined();
  });

  it("replaces the previous listener on reload", () => {
    const events = createEventBus();
    const pi = rootApi(events) as any;
    registerLayoutPresetEvents(pi);
    registerLayoutPresetEvents(pi);
    const reply = vi.fn();
    events.emit(LAYOUT_PRESET_EVENT, { preset: preset("once"), reply });
    expect(reply).toHaveBeenCalledOnce();
  });

  it("tolerates hosts without an event bus", () => {
    expect(() => registerLayoutPresetEvents({} as any)).not.toThrow();
  });
});

describe("runtime layout overrides", () => {
  function memoryStore(initial?: unknown) {
    let saved: unknown = initial;
    const store: LayoutRuntimeOverrideStore & {
      saved: () => unknown;
    } = {
      load: vi.fn(() => saved),
      save: vi.fn((overrides) => {
        saved = overrides;
      }),
      saved: () => saved,
    };
    return store;
  }

  it("validates values before storing them", () => {
    expect(
      setRuntimeLayoutOverride(OWNER, "layout", "unknown-id", options()),
    ).toEqual({ ok: false, reason: "invalid-value" });
    expect(setRuntimeLayoutOverride(OWNER, "layout-max-visible", "")).toEqual({
      ok: false,
      reason: "invalid-value",
    });
    expect(setRuntimeLayoutOverride(OWNER, "bogus" as any, "x")).toEqual({
      ok: false,
      reason: "unknown-key",
    });
    expect(setRuntimeLayoutOverride("", "layout", "grid")).toEqual({
      ok: false,
      reason: "invalid-owner",
    });
    expect(getRuntimeLayoutOverrides(OWNER)).toEqual({});
    writePresets("project", [preset("file-preset")]);
    expect(
      setRuntimeLayoutOverride(OWNER, "layout", "file-preset", options()),
    ).toEqual({ ok: true });
    expect(setRuntimeLayoutOverride(OWNER, "layout-focus", "follow")).toEqual({
      ok: true,
    });
    expect(getRuntimeLayoutOverrides(OWNER)).toEqual({
      layout: "file-preset",
      "layout-focus": "follow",
    });
    expect(read()).toMatchObject({
      presetId: "file-preset",
      focus: "follow",
      sources: { layout: "runtime", "layout-focus": "runtime" },
    });
  });

  it("applies no overrides to reads without an owner", () => {
    setRuntimeLayoutOverride(OWNER, "layout", "grid");
    expect(
      readLayoutSettingsWithStatus(api(), {
        cwd: sandbox.cwd,
        agentDir: sandbox.agentDir,
      }).settings.presetId,
    ).toBe("off");
    expect(getRuntimeLayoutOverrides(undefined)).toEqual({});
  });

  it("clears one or all overrides and persists through the store", () => {
    const store = memoryStore();
    bindRuntimeLayoutOverrides(OWNER, "startup", store);
    setRuntimeLayoutOverride(OWNER, "layout", "grid");
    setRuntimeLayoutOverride(OWNER, "layout-placement", "oldest");
    expect(store.saved()).toEqual({
      layout: "grid",
      "layout-placement": "oldest",
    });
    clearRuntimeLayoutOverrides(OWNER, "layout");
    expect(store.saved()).toEqual({ "layout-placement": "oldest" });
    clearRuntimeLayoutOverrides(OWNER);
    expect(store.saved()).toEqual({});
    expect(read().sources.layout).toBe("default");
  });

  it.each(["startup", "new", "fork", undefined, "unexpected"])(
    "clears overrides and the stored copy on %s",
    (reason) => {
      setRuntimeLayoutOverride(OWNER, "layout", "grid");
      const store = memoryStore({ layout: "focus" });
      bindRuntimeLayoutOverrides(OWNER, reason, store);
      expect(getRuntimeLayoutOverrides(OWNER)).toEqual({});
      expect(store.saved()).toEqual({});
      expect(read().presetId).toBe("off");
    },
  );

  it.each([undefined, {}])(
    "does not write the store when there is nothing to clear (%j)",
    (stored) => {
      const store = memoryStore(stored);
      bindRuntimeLayoutOverrides(OWNER, "startup", store);
      expect(store.save).not.toHaveBeenCalled();
    },
  );

  it.each(["reload", "resume"])("restores stored overrides on %s", (reason) => {
    setRuntimeLayoutOverride(OWNER, "layout", "grid");
    const store = memoryStore({ layout: "focus", "layout-max-visible": "1" });
    bindRuntimeLayoutOverrides(OWNER, reason, store);
    expect(read()).toMatchObject({ presetId: "focus", maxVisible: 1 });
    expect(store.save).not.toHaveBeenCalled();
  });

  it.each(["reload", "resume"])(
    "keeps in-memory overrides on %s without a store",
    (reason) => {
      setRuntimeLayoutOverride(OWNER, "layout", "grid");
      bindRuntimeLayoutOverrides(OWNER, reason);
      expect(read().presetId).toBe("grid");
    },
  );

  it("never lets a nested session's lifecycle touch the parent's overrides", () => {
    const parentStore = memoryStore();
    bindRuntimeLayoutOverrides(OWNER, "startup", parentStore);
    setRuntimeLayoutOverride(OWNER, "layout", "grid");
    vi.mocked(parentStore.save).mockClear();

    const nestedStore = memoryStore({ layout: "focus" });
    bindRuntimeLayoutOverrides(NESTED, "startup", nestedStore);
    setRuntimeLayoutOverride(NESTED, "layout-placement", "oldest");
    clearRuntimeLayoutOverrides(NESTED);
    releaseRuntimeLayoutOverrides(NESTED);

    expect(read()).toMatchObject({ presetId: "grid", placement: "newest" });
    expect(getRuntimeLayoutOverrides(OWNER)).toEqual({ layout: "grid" });
    expect(parentStore.save).not.toHaveBeenCalled();
    expect(nestedStore.saved()).toEqual({});
    setRuntimeLayoutOverride(OWNER, "layout-restore", "never");
    expect(parentStore.saved()).toEqual({
      layout: "grid",
      "layout-restore": "never",
    });
  });

  it("drops malformed and global-only stored overrides with one report", () => {
    const onBind = vi.fn();
    bindRuntimeLayoutOverrides(
      OWNER,
      "resume",
      memoryStore({
        layout: SECRET,
        "layout-restore": 7,
        unknown: "x",
        "layout-viewers": "all",
        "layout-focus": "follow",
        "layout-workflow-agents": "viewer",
        "layout-placement": "oldest",
      }),
      onBind,
    );
    expect(getRuntimeLayoutOverrides(OWNER)).toEqual({
      layout: SECRET,
      "layout-placement": "oldest",
    });
    expect(onBind).toHaveBeenCalledOnce();
    expect(onBind).toHaveBeenCalledWith(
      expect.stringContaining("Ignoring 5 invalid or global-only stored"),
    );
    writeSettings("global", { layout: "grid" });
    const onInvalid = vi.fn();
    const settings = read(undefined, onInvalid);
    expect(settings).toMatchObject({
      presetId: "grid",
      placement: "oldest",
      viewers: "off",
      focus: "keep",
      workflowAgents: "off",
    });
    expect(onInvalid).toHaveBeenCalledWith(
      expect.stringContaining("Ignoring the runtime layout override"),
    );
    expect(reports(onInvalid)).not.toContain(SECRET);

    const shape = vi.fn();
    bindRuntimeLayoutOverrides(OWNER, "resume", memoryStore([SECRET]), shape);
    expect(getRuntimeLayoutOverrides(OWNER)).toEqual({});
    expect(shape).toHaveBeenCalledOnce();
  });

  it("survives store failures", () => {
    const store: LayoutRuntimeOverrideStore = {
      load: () => {
        throw new Error("load failed");
      },
      save: () => {
        throw new Error("save failed");
      },
    };
    expect(() =>
      bindRuntimeLayoutOverrides(OWNER, "reload", store),
    ).not.toThrow();
    expect(setRuntimeLayoutOverride(OWNER, "layout", "grid")).toEqual({
      ok: true,
    });
    expect(read().presetId).toBe("grid");
  });

  it("lets the flag win over a runtime override and says so", () => {
    expect(
      setRuntimeLayoutOverride(OWNER, "layout", "grid", { pi: api("focus") }),
    ).toEqual({ ok: true, shadowedBy: "flag" });
    expect(
      setRuntimeLayoutOverride(OWNER, "layout-placement", "oldest", {
        pi: api("focus"),
      }),
    ).toEqual({ ok: true });
    expect(
      setRuntimeLayoutOverride(OWNER, "layout", "grid", { pi: api() }),
    ).toEqual({ ok: true });
    expect(read("focus")).toMatchObject({
      presetId: "focus",
      sources: { layout: "flag" },
    });
  });
});

describe("readLayoutSettingsWithStatus", () => {
  it("separates an explicit off from a layout value it cannot resolve", () => {
    writeSettings("project", { layout: "off" });
    expect(readLayoutSettingsWithStatus(api(), options())).toMatchObject({
      settings: { presetId: "off" },
      layoutUnresolved: false,
    });
    writeSettings("project", { layout: "vanished" });
    writeSettings("global", { layout: "grid" });
    expect(readLayoutSettingsWithStatus(api(), options())).toMatchObject({
      settings: { presetId: "grid" },
      layoutUnresolved: true,
    });
    writeSettings("project", "{ not json");
    expect(
      readLayoutSettingsWithStatus(api(), options()).layoutUnresolved,
    ).toBe(true);
    writeSettings("project", { layout: "grid" });
    expect(readLayoutSettingsWithStatus(api(), options())).toMatchObject({
      settings: { presetId: "grid" },
      layoutUnresolved: false,
    });
  });

  it("follows the flag and never throws", () => {
    writeSettings("project", { layout: "vanished" });
    expect(readLayoutSettingsWithStatus(api("focus"), options())).toEqual(
      expect.objectContaining({ layoutUnresolved: false }),
    );
    const onInvalid = vi.fn();
    expect(
      readLayoutSettingsWithStatus(api("NOT A PRESET"), options(), onInvalid),
    ).toMatchObject({ settings: { presetId: "off" }, layoutUnresolved: false });
    expect(onInvalid).toHaveBeenCalledTimes(1);
    expect(onInvalid).toHaveBeenCalledWith(
      expect.stringMatching(/--subagentura-layout.*layouts are off/),
    );
    expect(reports(onInvalid)).not.toContain("NOT A PRESET");
    const broken = {
      getFlag: () => {
        throw new Error("boom");
      },
    } as any;
    expect(readLayoutSettingsWithStatus(broken, options())).toMatchObject({
      settings: { presetId: "off" },
      layoutUnresolved: true,
    });
  });
});
