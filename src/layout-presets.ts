/**
 * Layout presets: built-in definitions, the declarative preset validator, an
 * in-memory registry, and the cell compiler. Pure and dependency-free; the
 * `native` hints stay opaque here and are validated by backend adapters.
 */

export type MainPosition = "left" | "right" | "top" | "bottom";
export type AgentArrangement = "stack" | "row" | "grid" | "single";

export interface LayoutPreset {
  readonly id: string;
  readonly label: string;
  readonly main: { readonly position: MainPosition; readonly size: number };
  readonly agents: {
    readonly arrangement: AgentArrangement;
    readonly maxVisible: number;
    readonly minCols: number;
    readonly minRows: number;
  };
  readonly overflow: "park";
  readonly focus: { readonly zoomPromoted: boolean };
  /** Backend name to opaque layout hint; adapters validate the values. */
  readonly native: Readonly<Record<string, string>>;
}

/**
 * Size of the managed region in cells. Multiplexer separator lines are
 * folded into the adjacent panes, so region cells tile it exactly; adapters
 * convert to and from their native coordinates.
 */
export interface HostSize {
  readonly cols: number;
  readonly rows: number;
}

/** A rectangle of the managed region; cells tile it without separators. */
export interface Cell {
  readonly slot: "main" | number;
  readonly x: number;
  readonly y: number;
  readonly cols: number;
  readonly rows: number;
}

export const MAX_VISIBLE_LIMIT = 12;
export const MAIN_MIN_COLS = 20;
export const MAIN_MIN_ROWS = 5;
export const MAX_HOST_EXTENT = 10_000;
export const MAX_REGISTERED_PRESETS = 128;
export const DEFAULT_PRESET_ID = "main-stack";

const DEFAULT_MIN_COLS = 30;
const DEFAULT_MIN_ROWS = 6;

function builtin(
  id: string,
  label: string,
  main: LayoutPreset["main"],
  arrangement: AgentArrangement,
  maxVisible: number,
  native: Readonly<Record<string, string>>,
): LayoutPreset {
  return deepFreeze({
    id,
    label,
    main,
    agents: {
      arrangement,
      maxVisible,
      minCols: DEFAULT_MIN_COLS,
      minRows: DEFAULT_MIN_ROWS,
    },
    overflow: "park",
    focus: { zoomPromoted: false },
    native,
  });
}

export const BUILTIN_PRESETS: readonly LayoutPreset[] = Object.freeze([
  builtin(
    "main-stack",
    "Main with agent stack",
    { position: "left", size: 60 },
    "stack",
    3,
    { tmux: "main-vertical" },
  ),
  builtin(
    "grid",
    "Main with agent grid",
    { position: "left", size: 50 },
    "grid",
    4,
    {},
  ),
  builtin(
    "focus",
    "Main with one focused agent",
    { position: "left", size: 50 },
    "single",
    1,
    {},
  ),
  builtin(
    "bottom-strip",
    "Main above an agent row",
    { position: "top", size: 65 },
    "row",
    3,
    { tmux: "main-horizontal" },
  ),
]);

export const RESERVED_PRESET_IDS: ReadonlySet<string> = new Set([
  "off",
  ...BUILTIN_PRESETS.map((preset) => preset.id),
]);

function deepFreeze<T>(value: T): T {
  if (typeof value === "object" && value !== null) {
    for (const child of Object.values(value)) deepFreeze(child);
    Object.freeze(value);
  }
  return value;
}

// ---------------------------------------------------------------------------
// Validation
// ---------------------------------------------------------------------------

export type PresetErrorCode =
  | "not-object"
  | "unknown-property"
  | "missing-field"
  | "invalid-type"
  | "invalid-id"
  | "reserved-id"
  | "invalid-label"
  | "out-of-range"
  | "invalid-value"
  | "invalid-native"
  | "unreadable"
  | "registry-full";

export type PresetField =
  | "preset"
  | "id"
  | "label"
  | "main"
  | "main.position"
  | "main.size"
  | "agents"
  | "agents.arrangement"
  | "agents.maxVisible"
  | "agents.minCols"
  | "agents.minRows"
  | "overflow"
  | "focus"
  | "focus.zoomPromoted"
  | "native";

/** Errors name schema fields only; they never carry input values or keys. */
export interface PresetError {
  readonly code: PresetErrorCode;
  readonly field: PresetField;
}

export type PresetValidation =
  | { readonly ok: true; readonly preset: LayoutPreset }
  | { readonly ok: false; readonly errors: readonly PresetError[] };

const PRESET_ID_PATTERN = /^[a-z][a-z0-9-]{0,47}$/u;
const NATIVE_KEY_PATTERN = /^[a-z][a-z0-9-]{0,31}$/u;
/** C0/C1 controls plus bidi overrides, isolates, and zero-width characters. */
const CONTROL_PATTERN =
  /[\u0000-\u001f\u007f-\u009f\u061c\u200b-\u200f\u202a-\u202e\u2060-\u2069\ufeff]/u;
/** Keys that could reach an object prototype if copied onto a plain object. */
const PROTOTYPE_KEYS: ReadonlySet<string> = new Set([
  "__proto__",
  "constructor",
  "prototype",
]);
const MAX_LABEL_LENGTH = 64;
const MAX_NATIVE_ENTRIES = 16;
const MAX_NATIVE_VALUE_LENGTH = 128;

type Fields = Readonly<Record<string, unknown>>;

class Collector {
  readonly errors: PresetError[] = [];
  add(code: PresetErrorCode, field: PresetField): undefined {
    this.errors.push({ code, field });
    return undefined;
  }
}

function plainObject(value: unknown): Fields | undefined {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return undefined;
  }
  const proto: unknown = Object.getPrototypeOf(value);
  if (proto !== Object.prototype && proto !== null) return undefined;
  // A null prototype keeps an own "__proto__" key inert; it is then rejected
  // as an unknown property because no schema field allows it.
  const fields: Record<string, unknown> = Object.create(null);
  for (const key of Object.keys(value)) {
    const descriptor = Object.getOwnPropertyDescriptor(value, key);
    if (descriptor === undefined || !("value" in descriptor)) return undefined;
    fields[key] = descriptor.value;
  }
  return fields;
}

function objectField(
  input: unknown,
  field: PresetField,
  allowed: readonly string[],
  out: Collector,
): Fields | undefined {
  const fields = plainObject(input);
  if (fields === undefined) return out.add("invalid-type", field);
  if (Object.keys(fields).some((key) => !allowed.includes(key))) {
    out.add("unknown-property", field);
  }
  return fields;
}

function integerField(
  value: unknown,
  field: PresetField,
  min: number,
  max: number,
  out: Collector,
): number | undefined {
  if (value === undefined) return out.add("missing-field", field);
  if (typeof value !== "number" || !Number.isInteger(value)) {
    return out.add("invalid-type", field);
  }
  if (value < min || value > max) return out.add("out-of-range", field);
  return value;
}

function enumField<T extends string>(
  value: unknown,
  field: PresetField,
  allowed: readonly T[],
  out: Collector,
): T | undefined {
  if (value === undefined) return out.add("missing-field", field);
  if (typeof value !== "string") return out.add("invalid-type", field);
  const match = allowed.find((candidate) => candidate === value);
  return match ?? out.add("invalid-value", field);
}

function idField(
  value: unknown,
  reserved: ReadonlySet<string>,
  out: Collector,
): string | undefined {
  if (value === undefined) return out.add("missing-field", "id");
  if (typeof value !== "string") return out.add("invalid-type", "id");
  if (!PRESET_ID_PATTERN.test(value)) return out.add("invalid-id", "id");
  if (reserved.has(value)) return out.add("reserved-id", "id");
  return value;
}

function labelField(
  value: unknown,
  fallback: string | undefined,
  out: Collector,
): string | undefined {
  if (value === undefined) return fallback;
  if (typeof value !== "string") return out.add("invalid-type", "label");
  const label = value.trim();
  if (
    label.length === 0 ||
    label.length > MAX_LABEL_LENGTH ||
    CONTROL_PATTERN.test(label)
  ) {
    return out.add("invalid-label", "label");
  }
  return label;
}

function mainField(
  value: unknown,
  out: Collector,
): LayoutPreset["main"] | undefined {
  if (value === undefined) return out.add("missing-field", "main");
  const fields = objectField(value, "main", ["position", "size"], out);
  if (fields === undefined) return undefined;
  const position = enumField(
    fields.position,
    "main.position",
    ["left", "right", "top", "bottom"],
    out,
  );
  const size = integerField(fields.size, "main.size", 20, 85, out);
  if (position === undefined || size === undefined) return undefined;
  return { position, size };
}

function agentsField(
  value: unknown,
  out: Collector,
): LayoutPreset["agents"] | undefined {
  if (value === undefined) return out.add("missing-field", "agents");
  const fields = objectField(
    value,
    "agents",
    ["arrangement", "maxVisible", "minCols", "minRows"],
    out,
  );
  if (fields === undefined) return undefined;
  const arrangement = enumField(
    fields.arrangement,
    "agents.arrangement",
    ["stack", "row", "grid", "single"],
    out,
  );
  const maxVisible = integerField(
    fields.maxVisible,
    "agents.maxVisible",
    1,
    MAX_VISIBLE_LIMIT,
    out,
  );
  const minCols = integerField(
    fields.minCols ?? DEFAULT_MIN_COLS,
    "agents.minCols",
    10,
    200,
    out,
  );
  const minRows = integerField(
    fields.minRows ?? DEFAULT_MIN_ROWS,
    "agents.minRows",
    3,
    100,
    out,
  );
  if (
    arrangement === undefined ||
    maxVisible === undefined ||
    minCols === undefined ||
    minRows === undefined
  ) {
    return undefined;
  }
  return { arrangement, maxVisible, minCols, minRows };
}

function focusField(
  value: unknown,
  out: Collector,
): LayoutPreset["focus"] | undefined {
  if (value === undefined) return { zoomPromoted: false };
  const fields = objectField(value, "focus", ["zoomPromoted"], out);
  if (fields === undefined) return undefined;
  const zoomPromoted = fields.zoomPromoted ?? false;
  if (typeof zoomPromoted !== "boolean") {
    return out.add("invalid-type", "focus.zoomPromoted");
  }
  return { zoomPromoted };
}

function nativeField(
  value: unknown,
  out: Collector,
): Readonly<Record<string, string>> | undefined {
  if (value === undefined) return {};
  const fields = plainObject(value);
  if (fields === undefined) return out.add("invalid-type", "native");
  const entries = Object.entries(fields);
  if (entries.length > MAX_NATIVE_ENTRIES) {
    return out.add("invalid-native", "native");
  }
  const native: Record<string, string> = {};
  for (const [key, hint] of entries.sort(([a], [b]) => compareText(a, b))) {
    if (
      !NATIVE_KEY_PATTERN.test(key) ||
      PROTOTYPE_KEYS.has(key) ||
      typeof hint !== "string" ||
      hint.length === 0 ||
      hint.length > MAX_NATIVE_VALUE_LENGTH ||
      CONTROL_PATTERN.test(hint)
    ) {
      return out.add("invalid-native", "native");
    }
    native[key] = hint;
  }
  return native;
}

const PRESET_KEYS = [
  "id",
  "label",
  "main",
  "agents",
  "overflow",
  "focus",
  "native",
];

function parsePreset(
  input: unknown,
  reserved: ReadonlySet<string>,
): PresetValidation {
  const out = new Collector();
  const fields = plainObject(input);
  if (fields === undefined) {
    return { ok: false, errors: [{ code: "not-object", field: "preset" }] };
  }
  if (Object.keys(fields).some((key) => !PRESET_KEYS.includes(key))) {
    out.add("unknown-property", "preset");
  }
  const id = idField(fields.id, reserved, out);
  const label = labelField(fields.label, id, out);
  const main = mainField(fields.main, out);
  const agents = agentsField(fields.agents, out);
  if (fields.overflow !== undefined && fields.overflow !== "park") {
    out.add("invalid-value", "overflow");
  }
  const focus = focusField(fields.focus, out);
  const native = nativeField(fields.native, out);
  if (
    out.errors.length > 0 ||
    id === undefined ||
    label === undefined ||
    main === undefined ||
    agents === undefined ||
    focus === undefined ||
    native === undefined
  ) {
    return { ok: false, errors: out.errors };
  }
  const preset: LayoutPreset = {
    id,
    label,
    main,
    agents,
    overflow: "park",
    focus,
    native,
  };
  return { ok: true, preset: deepFreeze(preset) };
}

/**
 * Validate an untrusted declarative preset. Never throws and never echoes
 * input values: errors carry closed codes and schema field names only.
 */
export function validatePreset(input: unknown): PresetValidation {
  try {
    return parsePreset(input, RESERVED_PRESET_IDS);
  } catch {
    // Hostile inputs (proxies, throwing traps) are reported, not propagated.
    return { ok: false, errors: [{ code: "unreadable", field: "preset" }] };
  }
}

/** Whether `value` has preset id syntax; reserved ids are not checked here. */
export function isPresetIdSyntax(value: unknown): value is string {
  return typeof value === "string" && PRESET_ID_PATTERN.test(value);
}

function compareText(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

// ---------------------------------------------------------------------------
// Registry
// ---------------------------------------------------------------------------

export type RegisterPresetResult =
  | { readonly ok: true; readonly id: string; readonly unregister: () => void }
  | {
      readonly ok: false;
      readonly errors: readonly PresetError[];
    };

export interface LayoutPresetRegistry {
  get(id: string): LayoutPreset | undefined;
  /** Built-ins first, then registered presets ordered by id. */
  list(): readonly LayoutPreset[];
  /** Later registrations of the same id shadow earlier ones until removed. */
  register(input: unknown): RegisterPresetResult;
}

interface RegistryEntry {
  readonly token: object;
  readonly preset: LayoutPreset;
}

export function createPresetRegistry(): LayoutPresetRegistry {
  const entries = new Map<string, RegistryEntry[]>();
  const count = (): number =>
    [...entries.values()].reduce((sum, stack) => sum + stack.length, 0);
  const latest = (id: string): LayoutPreset | undefined =>
    entries.get(id)?.at(-1)?.preset;
  return {
    get(id) {
      return BUILTIN_PRESETS.find((preset) => preset.id === id) ?? latest(id);
    },
    list() {
      const custom = [...entries.keys()]
        .sort(compareText)
        .flatMap((id) => latest(id) ?? []);
      return [...BUILTIN_PRESETS, ...custom];
    },
    register(input) {
      const validation = validatePreset(input);
      if (!validation.ok) return validation;
      if (count() >= MAX_REGISTERED_PRESETS) {
        return {
          ok: false,
          errors: [{ code: "registry-full", field: "preset" }],
        };
      }
      const { preset } = validation;
      const entry: RegistryEntry = { token: {}, preset };
      entries.set(preset.id, [...(entries.get(preset.id) ?? []), entry]);
      const unregister = (): void => {
        const remaining = (entries.get(preset.id) ?? []).filter(
          (candidate) => candidate.token !== entry.token,
        );
        if (remaining.length === 0) entries.delete(preset.id);
        else entries.set(preset.id, remaining);
      };
      return { ok: true, id: preset.id, unregister };
    },
  };
}

// ---------------------------------------------------------------------------
// Cell compilation
// ---------------------------------------------------------------------------

interface Rect {
  readonly x: number;
  readonly y: number;
  readonly cols: number;
  readonly rows: number;
}

export function validHostSize(size: HostSize): boolean {
  return [size.cols, size.rows].every(
    (extent) =>
      Number.isInteger(extent) && extent > 0 && extent <= MAX_HOST_EXTENT,
  );
}

/** Split `total` into `parts` integers that differ by at most one. */
function evenSplit(total: number, parts: number): number[] {
  const base = Math.floor(total / parts);
  const extra = total % parts;
  return Array.from({ length: parts }, (_, index) =>
    index < extra ? base + 1 : base,
  );
}

function sliceAlong(rect: Rect, parts: number, axis: "cols" | "rows"): Rect[] {
  let offset = 0;
  return evenSplit(rect[axis], parts).map((extent) => {
    const slice =
      axis === "cols"
        ? { x: rect.x + offset, y: rect.y, cols: extent, rows: rect.rows }
        : { x: rect.x, y: rect.y + offset, cols: rect.cols, rows: extent };
    offset += extent;
    return slice;
  });
}

function arrangeAgents(
  area: Rect,
  count: number,
  arrangement: AgentArrangement,
): Rect[] {
  switch (arrangement) {
    case "single":
    case "stack":
      return sliceAlong(area, count, "rows");
    case "row":
      return sliceAlong(area, count, "cols");
    case "grid": {
      const columns = Math.ceil(Math.sqrt(count));
      const rowCount = Math.ceil(count / columns);
      return sliceAlong(area, rowCount, "rows").flatMap((band, index) =>
        sliceAlong(band, Math.min(columns, count - index * columns), "cols"),
      );
    }
  }
}

function splitMain(
  preset: LayoutPreset,
  host: HostSize,
): { main: Rect; agents: Rect } {
  const horizontal =
    preset.main.position === "left" || preset.main.position === "right";
  const total = horizontal ? host.cols : host.rows;
  const mainExtent = Math.round((total * preset.main.size) / 100);
  const agentExtent = total - mainExtent;
  const mainFirst =
    preset.main.position === "left" || preset.main.position === "top";
  const along = (start: number, extent: number): Rect =>
    horizontal
      ? { x: start, y: 0, cols: extent, rows: host.rows }
      : { x: 0, y: start, cols: host.cols, rows: extent };
  return mainFirst
    ? { main: along(0, mainExtent), agents: along(mainExtent, agentExtent) }
    : { main: along(agentExtent, mainExtent), agents: along(0, agentExtent) };
}

function compileExact(
  preset: LayoutPreset,
  count: number,
  host: HostSize,
): Cell[] | undefined {
  if (preset.agents.arrangement === "single" && count > 1) return undefined;
  const { main, agents } = splitMain(preset, host);
  if (main.cols < MAIN_MIN_COLS || main.rows < MAIN_MIN_ROWS) return undefined;
  const cells = arrangeAgents(agents, count, preset.agents.arrangement);
  const fits = cells.every(
    (cell) =>
      cell.cols >= preset.agents.minCols && cell.rows >= preset.agents.minRows,
  );
  if (!fits) return undefined;
  return [
    { slot: "main", ...main },
    ...cells.map((cell, slot) => ({ slot, ...cell })),
  ];
}

/**
 * Compile `count` agent slots into cells that exactly tile the managed region.
 * Falls back to fewer slots when cells would violate minimum sizes; the result
 * always has a main cell unless the host size is invalid.
 */
export function compile(
  preset: LayoutPreset,
  count: number,
  host: HostSize,
): Cell[] {
  if (!validHostSize(host)) return [];
  // Unvalidated programmatic presets must not widen the search beyond the cap.
  const limit = Math.min(count, preset.agents.maxVisible, MAX_VISIBLE_LIMIT);
  for (let slots = Math.floor(limit); slots > 0; slots -= 1) {
    const cells = compileExact(preset, slots, host);
    if (cells !== undefined) return cells;
  }
  return [{ slot: "main", x: 0, y: 0, cols: host.cols, rows: host.rows }];
}

/** Largest number of agent cells (up to maxVisible) that fit the host. */
export function fitCount(preset: LayoutPreset, host: HostSize): number {
  return Math.max(
    0,
    compile(preset, preset.agents.maxVisible, host).length - 1,
  );
}
