import { describe, expect, it } from "vitest";
import {
  BUILTIN_PRESETS,
  DEFAULT_PRESET_ID,
  MAX_REGISTERED_PRESETS,
  MAX_VISIBLE_LIMIT,
  RESERVED_PRESET_IDS,
  compile,
  createPresetRegistry,
  fitCount,
  isPresetIdSyntax,
  validatePreset,
  type Cell,
  type LayoutPreset,
} from "../src/layout-presets";

const validInput = {
  id: "wide-review",
  label: "Wide review",
  main: { position: "left", size: 55 },
  agents: { arrangement: "grid", maxVisible: 4, minCols: 40, minRows: 8 },
  overflow: "park",
  focus: { zoomPromoted: false },
  native: { tmux: "main-vertical", kitty: "tall:bias=55" },
};

function builtin(id: string): LayoutPreset {
  const found = BUILTIN_PRESETS.find((preset) => preset.id === id);
  if (found === undefined) throw new Error(`missing ${id}`);
  return found;
}

function errorsOf(input: unknown): unknown {
  const result = validatePreset(input);
  return result.ok ? [] : result.errors;
}

describe("built-in presets", () => {
  it("ships the four documented presets with their caps", () => {
    expect(
      BUILTIN_PRESETS.map((preset) => [
        preset.id,
        preset.main.position,
        preset.main.size,
        preset.agents.arrangement,
        preset.agents.maxVisible,
      ]),
    ).toEqual([
      ["main-stack", "left", 60, "stack", 3],
      ["grid", "left", 50, "grid", 4],
      ["focus", "left", 50, "single", 1],
      ["bottom-strip", "top", 65, "row", 3],
    ]);
    expect(DEFAULT_PRESET_ID).toBe("main-stack");
    expect(Object.isFrozen(builtin("grid").agents)).toBe(true);
  });

  it("reserves built-in ids and off, otherwise matching the validator", () => {
    expect([...RESERVED_PRESET_IDS].sort()).toEqual(
      ["bottom-strip", "focus", "grid", "main-stack", "off"].sort(),
    );
    for (const preset of BUILTIN_PRESETS) {
      expect(errorsOf(preset)).toEqual([{ code: "reserved-id", field: "id" }]);
      const renamed = validatePreset({ ...preset, id: `my-${preset.id}` });
      expect(renamed).toEqual({
        ok: true,
        preset: { ...preset, id: `my-${preset.id}` },
      });
    }
  });
});

describe("isPresetIdSyntax", () => {
  it("matches the validator's id rule without checking reservations", () => {
    for (const id of ["a", "main-stack", "off", `a${"b".repeat(47)}`]) {
      expect(isPresetIdSyntax(id)).toBe(true);
    }
    for (const id of ["", "A", "1a", "-a", "a_b", `a${"b".repeat(48)}`, 7]) {
      expect(isPresetIdSyntax(id)).toBe(false);
      expect(errorsOf({ ...validInput, id })).not.toEqual([]);
    }
  });
});

describe("validatePreset", () => {
  it("accepts the documented example and returns a fresh frozen copy", () => {
    const result = validatePreset(validInput);
    expect(result).toEqual({ ok: true, preset: validInput });
    if (!result.ok) return;
    expect(result.preset).not.toBe(validInput);
    expect(Object.isFrozen(result.preset.native)).toBe(true);
  });

  it("fills optional fields with defaults", () => {
    const result = validatePreset({
      id: "minimal",
      main: { position: "right", size: 40 },
      agents: { arrangement: "stack", maxVisible: 2 },
    });
    expect(result).toEqual({
      ok: true,
      preset: {
        id: "minimal",
        label: "minimal",
        main: { position: "right", size: 40 },
        agents: {
          arrangement: "stack",
          maxVisible: 2,
          minCols: 30,
          minRows: 6,
        },
        overflow: "park",
        focus: { zoomPromoted: false },
        native: {},
      },
    });
  });

  it.each([
    [null, "not-object", "preset"],
    [[], "not-object", "preset"],
    ["preset", "not-object", "preset"],
    [{ ...validInput, id: undefined }, "missing-field", "id"],
    [{ ...validInput, id: 7 }, "invalid-type", "id"],
    [{ ...validInput, id: "Bad Id" }, "invalid-id", "id"],
    [{ ...validInput, id: "a".repeat(49) }, "invalid-id", "id"],
    [{ ...validInput, id: "off" }, "reserved-id", "id"],
    [{ ...validInput, label: "" }, "invalid-label", "label"],
    [{ ...validInput, label: "x".repeat(65) }, "invalid-label", "label"],
    [{ ...validInput, label: "bad\u001b[31m" }, "invalid-label", "label"],
    [{ ...validInput, main: "left" }, "invalid-type", "main"],
    [
      { ...validInput, main: { position: "middle", size: 50 } },
      "invalid-value",
      "main.position",
    ],
    [
      { ...validInput, main: { position: "left", size: 19 } },
      "out-of-range",
      "main.size",
    ],
    [
      { ...validInput, main: { position: "left", size: 85.5 } },
      "invalid-type",
      "main.size",
    ],
    [
      { ...validInput, agents: { arrangement: "grid", maxVisible: 0 } },
      "out-of-range",
      "agents.maxVisible",
    ],
    [
      { ...validInput, agents: { arrangement: "grid", maxVisible: 13 } },
      "out-of-range",
      "agents.maxVisible",
    ],
    [
      { ...validInput, agents: { arrangement: "grid" } },
      "missing-field",
      "agents.maxVisible",
    ],
    [
      {
        ...validInput,
        agents: { arrangement: "grid", maxVisible: 2, minRows: 2 },
      },
      "out-of-range",
      "agents.minRows",
    ],
    [{ ...validInput, overflow: "close" }, "invalid-value", "overflow"],
    [
      { ...validInput, focus: { zoomPromoted: "yes" } },
      "invalid-type",
      "focus.zoomPromoted",
    ],
    [{ ...validInput, native: [] }, "invalid-type", "native"],
    [{ ...validInput, native: { Tmux: "tiled" } }, "invalid-native", "native"],
    [
      { ...validInput, native: { tmux: "a\u0007" } },
      "invalid-native",
      "native",
    ],
    [{ ...validInput, native: { tmux: 3 } }, "invalid-native", "native"],
  ])("reports %j as %s on %s", (input, code, field) => {
    expect(errorsOf(input)).toContainEqual({ code, field });
  });

  it("rejects unknown properties without echoing keys or values", () => {
    const secret = "sk-secret-value-123";
    const result = validatePreset({
      ...validInput,
      [secret]: secret,
      main: { position: "left", size: 55, [`${secret}-nested`]: true },
      label: `${secret}\u0000`,
    });
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.errors).toEqual(
      expect.arrayContaining([
        { code: "unknown-property", field: "preset" },
        { code: "unknown-property", field: "main" },
        { code: "invalid-label", field: "label" },
      ]),
    );
    expect(JSON.stringify(result)).not.toContain(secret);
  });

  it("rejects prototype keys without polluting prototypes", () => {
    const nested = JSON.parse(
      '{"__proto__": {"id": "evil", "main": {"position": "left", "size": 50},' +
        '"agents": {"arrangement": "grid", "maxVisible": 4}}}',
    );
    expect(errorsOf(nested)).toEqual(
      expect.arrayContaining([
        { code: "unknown-property", field: "preset" },
        { code: "missing-field", field: "id" },
      ]),
    );
    const extra = JSON.parse(
      '{"id": "x", "main": {"position": "left", "size": 50, "__proto__": 1},' +
        '"agents": {"arrangement": "grid", "maxVisible": 4}, "__proto__": 5}',
    );
    expect(errorsOf(extra)).toEqual([
      { code: "unknown-property", field: "preset" },
      { code: "unknown-property", field: "main" },
    ]);
    for (const key of ["constructor", "prototype"]) {
      expect(errorsOf({ ...validInput, [key]: 1 })).toEqual([
        { code: "unknown-property", field: "preset" },
      ]);
      expect(errorsOf({ ...validInput, native: { [key]: "tiled" } })).toEqual([
        { code: "invalid-native", field: "native" },
      ]);
    }
    expect(({} as Record<string, unknown>).id).toBeUndefined();
  });

  it.each(["\u202e", "\u200b", "\u2066", "\ufeff", "\u061c"])(
    "rejects invisible or bidi character %j in labels and hints",
    (character) => {
      expect(errorsOf({ ...validInput, label: `ab${character}cd` })).toEqual([
        { code: "invalid-label", field: "label" },
      ]);
      expect(
        errorsOf({ ...validInput, native: { tmux: `tiled${character}` } }),
      ).toEqual([{ code: "invalid-native", field: "native" }]);
    },
  );

  it("bounds the native map", () => {
    const native = Object.fromEntries(
      Array.from({ length: 17 }, (_, index) => [`b${index}`, "x"]),
    );
    expect(errorsOf({ ...validInput, native })).toEqual([
      { code: "invalid-native", field: "native" },
    ]);
  });

  it("rejects accessors, class instances, and hostile proxies without throwing", () => {
    const accessor = Object.defineProperty({ ...validInput }, "label", {
      enumerable: true,
      get() {
        throw new Error("boom");
      },
    });
    expect(errorsOf(accessor)).toEqual([
      { code: "not-object", field: "preset" },
    ]);
    expect(errorsOf(new Date())).toEqual([
      { code: "not-object", field: "preset" },
    ]);
    const hostile = new Proxy(
      {},
      {
        getPrototypeOf() {
          throw new Error("trap");
        },
      },
    );
    expect(errorsOf(hostile)).toEqual([
      { code: "unreadable", field: "preset" },
    ]);
  });
});

describe("preset registry", () => {
  it("lists built-ins first and registered presets by id", () => {
    const registry = createPresetRegistry();
    registry.register({ ...validInput, id: "zeta" });
    registry.register({ ...validInput, id: "alpha" });
    expect(registry.list().map((preset) => preset.id)).toEqual([
      "main-stack",
      "grid",
      "focus",
      "bottom-strip",
      "alpha",
      "zeta",
    ]);
    expect(registry.get("grid")).toBe(builtin("grid"));
    expect(registry.get("missing")).toBeUndefined();
  });

  it("cannot shadow built-ins", () => {
    const registry = createPresetRegistry();
    const result = registry.register({ ...validInput, id: "grid" });
    expect(result).toEqual({
      ok: false,
      errors: [{ code: "reserved-id", field: "id" }],
    });
    expect(registry.get("grid")).toBe(builtin("grid"));
  });

  it("restores the earlier definition when a shadowing one is removed", () => {
    const registry = createPresetRegistry();
    const global = registry.register({ ...validInput, label: "Global" });
    const project = registry.register({ ...validInput, label: "Project" });
    if (!global.ok || !project.ok) throw new Error("registration failed");
    expect(registry.get("wide-review")?.label).toBe("Project");
    project.unregister();
    expect(registry.get("wide-review")?.label).toBe("Global");
    project.unregister();
    expect(registry.get("wide-review")?.label).toBe("Global");
    global.unregister();
    expect(registry.get("wide-review")).toBeUndefined();
  });

  it("bounds the number of registrations", () => {
    const registry = createPresetRegistry();
    for (let index = 0; index < MAX_REGISTERED_PRESETS; index += 1) {
      expect(registry.register({ ...validInput, id: `p${index}` }).ok).toBe(
        true,
      );
    }
    expect(registry.register({ ...validInput, id: "overflow" })).toEqual({
      ok: false,
      errors: [{ code: "registry-full", field: "preset" }],
    });
  });
});

function area(cells: readonly Cell[]): number {
  return cells.reduce((sum, cell) => sum + cell.cols * cell.rows, 0);
}

describe("compile", () => {
  it("tiles main-stack as a left main pane and a right column", () => {
    expect(compile(builtin("main-stack"), 3, { cols: 200, rows: 50 })).toEqual([
      { slot: "main", x: 0, y: 0, cols: 120, rows: 50 },
      { slot: 0, x: 120, y: 0, cols: 80, rows: 17 },
      { slot: 1, x: 120, y: 17, cols: 80, rows: 17 },
      { slot: 2, x: 120, y: 34, cols: 80, rows: 16 },
    ]);
  });

  it("tiles grid, bottom-strip, and focus presets exactly", () => {
    const host = { cols: 240, rows: 60 };
    const grid = compile(builtin("grid"), 3, host);
    expect(grid.map(({ slot, x, y }) => [slot, x, y])).toEqual([
      ["main", 0, 0],
      [0, 120, 0],
      [1, 180, 0],
      [2, 120, 30],
    ]);
    const strip = compile(builtin("bottom-strip"), 2, host);
    expect(strip).toEqual([
      { slot: "main", x: 0, y: 0, cols: 240, rows: 39 },
      { slot: 0, x: 0, y: 39, cols: 120, rows: 21 },
      { slot: 1, x: 120, y: 39, cols: 120, rows: 21 },
    ]);
    expect(compile(builtin("focus"), 3, host)).toHaveLength(2);
    for (const cells of [grid, strip]) expect(area(cells)).toBe(240 * 60);
  });

  it("places the main pane on the right or bottom when requested", () => {
    const result = validatePreset({
      ...validInput,
      main: { position: "right", size: 50 },
      agents: { arrangement: "row", maxVisible: 2 },
    });
    if (!result.ok) throw new Error("invalid fixture");
    expect(compile(result.preset, 1, { cols: 100, rows: 20 })).toEqual([
      { slot: "main", x: 50, y: 0, cols: 50, rows: 20 },
      { slot: 0, x: 0, y: 0, cols: 50, rows: 20 },
    ]);
  });

  it("falls back to fewer slots below minimum cell sizes", () => {
    const stack = builtin("main-stack");
    expect(compile(stack, 3, { cols: 200, rows: 14 })).toHaveLength(3);
    expect(compile(stack, 3, { cols: 60, rows: 50 })).toEqual([
      { slot: "main", x: 0, y: 0, cols: 60, rows: 50 },
    ]);
    expect(compile(stack, 0, { cols: 80, rows: 20 })).toEqual([
      { slot: "main", x: 0, y: 0, cols: 80, rows: 20 },
    ]);
    expect(compile(stack, 2, { cols: 0, rows: 20 })).toEqual([]);
    expect(compile(stack, 2, { cols: 1.5, rows: 20 })).toEqual([]);
  });

  it("never compiles more slots than the global visible limit", () => {
    const huge = {
      ...builtin("main-stack"),
      agents: { arrangement: "row", maxVisible: 1_000, minCols: 1, minRows: 1 },
    } as const;
    const cells = compile(huge, 1_000, { cols: 10_000, rows: 100 });
    expect(cells).toHaveLength(MAX_VISIBLE_LIMIT + 1);
    expect(compile(huge, Number.NaN, { cols: 100, rows: 100 })).toHaveLength(1);
    expect(compile(huge, -5, { cols: 100, rows: 100 })).toHaveLength(1);
  });

  it("reports how many agent cells fit", () => {
    expect(fitCount(builtin("main-stack"), { cols: 200, rows: 50 })).toBe(3);
    expect(fitCount(builtin("grid"), { cols: 110, rows: 50 })).toBe(1);
    expect(fitCount(builtin("grid"), { cols: 300, rows: 50 })).toBe(4);
    expect(fitCount(builtin("main-stack"), { cols: 0, rows: 0 })).toBe(0);
  });
});
