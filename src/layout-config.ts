/**
 * Layout configuration: resolves the layout settings across launch flag,
 * runtime override, project, global, and default scopes; loads per-scope
 * preset files; and keeps the process-wide preset registry that other
 * extensions reach through `registerSubagentLayoutPreset` or the event bus.
 *
 * Reads are cheap and side-effect free apart from reporting, so callers can
 * re-read on every poller tick. Reports never echo persisted values or file
 * contents.
 */

import { closeSync, constants, fstatSync, openSync, readSync } from "node:fs";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import type { SettingStorageOptions } from "@juanibiapina/pi-extension-settings";
import { assertNever } from "./assert-never";
import { debugLog } from "./helpers";
import { parseJsonValue } from "./json-input";
import type {
  FocusPolicy,
  LayoutConfig,
  PlacementOrder,
  RestorePolicy,
  WorkflowAgentMode,
} from "./layout-core";
import {
  BUILTIN_PRESETS,
  MAX_VISIBLE_LIMIT,
  createPresetRegistry,
  isPresetIdSyntax,
  validatePreset,
  type LayoutPreset,
  type LayoutPresetRegistry,
  type PresetError,
} from "./layout-presets";
import {
  GLOBAL_ONLY_LAYOUT_SETTINGS,
  isGlobalOnlyLayoutValue,
  LAYOUT_FLAG,
  LAYOUT_FOCUS_SETTING,
  LAYOUT_FOCUS_VALUES,
  LAYOUT_MAX_VISIBLE_SETTING,
  LAYOUT_PLACEMENT_SETTING,
  LAYOUT_PLACEMENT_VALUES,
  LAYOUT_RESTORE_SETTING,
  LAYOUT_RESTORE_VALUES,
  LAYOUT_SETTING,
  LAYOUT_VIEWERS_SETTING,
  LAYOUT_VIEWERS_VALUES,
  LAYOUT_WORKFLOW_AGENTS_SETTING,
  LAYOUT_WORKFLOW_AGENTS_VALUES,
  readFlag,
  readPersistedSettingScopes,
  reportInvalidPersistedSetting,
  scopedSettingsPaths,
  type InvalidSettingReporter,
  type PersistedSettingScope,
  type PersistedSettingsScope,
} from "./settings";

export const LAYOUT_PRESET_FILE_NAME = "subagentura-layouts.json";
export const LAYOUT_PRESET_FILE_SCHEMA_VERSION = 1;
export const MAX_LAYOUT_PRESET_FILE_BYTES = 64 * 1024;
export const MAX_LAYOUT_PRESETS_PER_FILE = 32;
/** Event-bus channel other extensions emit on to register presets. */
export const LAYOUT_PRESET_EVENT = "pi-subagentura:layout-preset";
/** Emitted once the listener is attached, so earlier-loaded extensions can re-emit. */
export const LAYOUT_PRESET_READY_EVENT = "pi-subagentura:layout-preset-ready";

const LAYOUT_OFF = "off";
const REDACTED_LAYOUT_VALUE = "<redacted invalid layout value>";
const PRESET_STATE_KEY = "__piSubagenturaLayoutPresets";
const OVERRIDE_STATE_KEY = "__piSubagenturaLayoutOverrideOwners";

// ---------------------------------------------------------------------------
// Settings model
// ---------------------------------------------------------------------------

export type LayoutViewerMode = (typeof LAYOUT_VIEWERS_VALUES)[number];

export const LAYOUT_SETTING_KEYS = [
  LAYOUT_SETTING,
  LAYOUT_MAX_VISIBLE_SETTING,
  LAYOUT_PLACEMENT_SETTING,
  LAYOUT_RESTORE_SETTING,
  LAYOUT_WORKFLOW_AGENTS_SETTING,
  LAYOUT_VIEWERS_SETTING,
  LAYOUT_FOCUS_SETTING,
] as const;

export type LayoutSettingKey = (typeof LAYOUT_SETTING_KEYS)[number];

export type LayoutSettingSource =
  | "flag"
  | "runtime"
  | "project"
  | "global"
  | "default";

export interface LayoutSettings {
  /** `off`, or the id of `preset`. */
  readonly presetId: string;
  /** The active preset; undefined when layout management is off. */
  readonly preset: LayoutPreset | undefined;
  /** Visible-agent cap; undefined means the preset's maxVisible. */
  readonly maxVisible: number | undefined;
  readonly placement: PlacementOrder;
  readonly restore: RestorePolicy;
  readonly workflowAgents: WorkflowAgentMode;
  readonly viewers: LayoutViewerMode;
  readonly focus: FocusPolicy;
  /** Which scope supplied each value. */
  readonly sources: Readonly<Record<LayoutSettingKey, LayoutSettingSource>>;
}

type Parsed<T> =
  | { readonly ok: true; readonly value: T }
  | { readonly ok: false };

interface KeyParser<T> {
  readonly parse: (raw: unknown, catalog: LayoutPresetCatalog) => Parsed<T>;
  readonly detail: string;
}

function enumParser<T extends string>(values: readonly T[]): KeyParser<T> {
  return {
    parse: (raw) => {
      const value = values.find((candidate) => candidate === raw);
      return value === undefined ? { ok: false } : { ok: true, value };
    },
    detail: `must be one of ${values.map((value) => `"${value}"`).join(", ")}`,
  };
}

const PRESET_PARSER: KeyParser<LayoutPreset | undefined> = {
  parse: (raw, catalog) => {
    if (raw === LAYOUT_OFF) return { ok: true, value: undefined };
    if (!isPresetIdSyntax(raw)) return { ok: false };
    const preset = catalog.get(raw);
    return preset === undefined ? { ok: false } : { ok: true, value: preset };
  },
  detail: `must be "${LAYOUT_OFF}" or the id of a known layout preset`,
};

const MAX_VISIBLE_PATTERN = /^[1-9][0-9]?$/u;

const MAX_VISIBLE_PARSER: KeyParser<number> = {
  parse: (raw) => {
    if (typeof raw !== "string" || !MAX_VISIBLE_PATTERN.test(raw)) {
      return { ok: false };
    }
    const value = Number(raw);
    return value <= MAX_VISIBLE_LIMIT ? { ok: true, value } : { ok: false };
  },
  detail: `must be an integer between 1 and ${MAX_VISIBLE_LIMIT}`,
};

const PLACEMENT_PARSER = enumParser(LAYOUT_PLACEMENT_VALUES);
const RESTORE_PARSER = enumParser(LAYOUT_RESTORE_VALUES);
const WORKFLOW_AGENTS_PARSER = enumParser(LAYOUT_WORKFLOW_AGENTS_VALUES);
const VIEWERS_PARSER = enumParser(LAYOUT_VIEWERS_VALUES);
const FOCUS_PARSER = enumParser(LAYOUT_FOCUS_VALUES);

const LAYOUT_DEFAULTS = {
  placement: "newest",
  restore: "on-idle",
  workflowAgents: "off",
  viewers: "off",
  focus: "keep",
} as const satisfies Pick<
  LayoutSettings,
  "placement" | "restore" | "workflowAgents" | "viewers" | "focus"
>;

function keyParser(key: LayoutSettingKey): KeyParser<unknown> {
  switch (key) {
    case LAYOUT_SETTING:
      return PRESET_PARSER;
    case LAYOUT_MAX_VISIBLE_SETTING:
      return MAX_VISIBLE_PARSER;
    case LAYOUT_PLACEMENT_SETTING:
      return PLACEMENT_PARSER;
    case LAYOUT_RESTORE_SETTING:
      return RESTORE_PARSER;
    case LAYOUT_WORKFLOW_AGENTS_SETTING:
      return WORKFLOW_AGENTS_PARSER;
    case LAYOUT_VIEWERS_SETTING:
      return VIEWERS_PARSER;
    case LAYOUT_FOCUS_SETTING:
      return FOCUS_PARSER;
    default:
      return assertNever(key);
  }
}

export function isLayoutSettingKey(value: unknown): value is LayoutSettingKey {
  return LAYOUT_SETTING_KEYS.some((key) => key === value);
}

/** An empty value means "unset", which the settings panel can write. */
function isUnset(raw: unknown): boolean {
  return raw === undefined || raw === "";
}

// ---------------------------------------------------------------------------
// Resolution
// ---------------------------------------------------------------------------

interface ResolveContext {
  readonly catalog: LayoutPresetCatalog;
  readonly overrides: LayoutRuntimeOverrides;
  readonly scopes: readonly PersistedSettingsScope[];
  readonly onInvalid: InvalidSettingReporter | undefined;
}

interface Resolved<T> {
  readonly value: T;
  readonly source: LayoutSettingSource;
}

function resolvePersisted<T>(
  key: LayoutSettingKey,
  parser: KeyParser<T>,
  context: ResolveContext,
): Resolved<T> | undefined {
  const runtime = context.overrides[key];
  if (!isUnset(runtime)) {
    const parsed = parser.parse(runtime, context.catalog);
    if (parsed.ok) return { value: parsed.value, source: "runtime" };
    report(
      context.onInvalid,
      `Ignoring the runtime ${key} override: it ${parser.detail}.`,
      { setting: key, scope: "runtime" },
    );
  }
  for (const { scope, settings } of context.scopes) {
    const raw = settings[key];
    if (isUnset(raw)) continue;
    if (scope === "project" && isGlobalOnlyLayoutValue(key, raw)) {
      const subject = GLOBAL_ONLY_LAYOUT_SETTINGS.has(key)
        ? "it is"
        : "that value is";
      report(
        context.onInvalid,
        `Ignoring pi-subagentura ${key} in project settings: ${subject} global-only.`,
        { setting: key, scope },
      );
      continue;
    }
    const parsed = parser.parse(raw, context.catalog);
    if (parsed.ok) return { value: parsed.value, source: scope };
    reportInvalidPersistedSetting(
      key,
      REDACTED_LAYOUT_VALUE,
      `${parser.detail}; ignoring this ${scope} candidate`,
      context.onInvalid,
    );
  }
  return undefined;
}

function resolveWithDefault<T>(
  key: LayoutSettingKey,
  parser: KeyParser<T>,
  fallback: T,
  context: ResolveContext,
): Resolved<T> {
  return (
    resolvePersisted(key, parser, context) ?? {
      value: fallback,
      source: "default",
    }
  );
}

/**
 * The flag is checked for syntax first. A malformed value, or a well-formed
 * id that names no known preset, is reported and turns layouts off for the
 * run rather than falling back to a persisted preset the operator did not
 * ask for.
 */
function resolveFlagPreset(
  pi: ExtensionAPI,
  catalog: LayoutPresetCatalog,
  onInvalid: InvalidSettingReporter | undefined,
): Resolved<LayoutPreset | undefined> | undefined {
  const raw = readFlag(pi, LAYOUT_FLAG);
  if (raw === undefined || raw === false) return undefined;
  if (raw !== LAYOUT_OFF && !isPresetIdSyntax(raw)) {
    const message = `--${LAYOUT_FLAG} must be "${LAYOUT_OFF}" or a preset id of lowercase letters, digits, and hyphens`;
    debugLog("warn", "layout_flag_invalid", { flag: LAYOUT_FLAG });
    onInvalid?.(`${message}; layouts are off for this run.`);
    return { value: undefined, source: "flag" };
  }
  if (raw === LAYOUT_OFF) return { value: undefined, source: "flag" };
  const preset = catalog.get(raw);
  if (preset !== undefined) return { value: preset, source: "flag" };
  report(
    onInvalid,
    `Unknown layout preset given to --${LAYOUT_FLAG}; layouts are off for this run.`,
    { flag: LAYOUT_FLAG },
  );
  return { value: undefined, source: "flag" };
}

export interface LayoutSettingsOptions extends SettingStorageOptions {
  /** Whose runtime overrides apply; none apply without an owner. */
  readonly owner?: LayoutOverrideOwner;
}

function resolveLayoutSettings(
  pi: ExtensionAPI,
  storageOptions: LayoutSettingsOptions,
  onInvalid: InvalidSettingReporter | undefined,
): LayoutSettings {
  const catalog = loadLayoutPresetCatalog(storageOptions, onInvalid);
  const flagPreset = resolveFlagPreset(pi, catalog, onInvalid);
  const context: ResolveContext = {
    catalog,
    overrides: getRuntimeLayoutOverrides(storageOptions.owner),
    scopes: readPersistedSettingScopes(
      storageOptions,
      LAYOUT_SETTING,
      onInvalid,
    ),
    onInvalid,
  };
  const preset =
    flagPreset ??
    resolveWithDefault(LAYOUT_SETTING, PRESET_PARSER, undefined, context);
  const maxVisible = resolvePersisted(
    LAYOUT_MAX_VISIBLE_SETTING,
    MAX_VISIBLE_PARSER,
    context,
  );
  const placement = resolveWithDefault(
    LAYOUT_PLACEMENT_SETTING,
    PLACEMENT_PARSER,
    LAYOUT_DEFAULTS.placement,
    context,
  );
  const restore = resolveWithDefault(
    LAYOUT_RESTORE_SETTING,
    RESTORE_PARSER,
    LAYOUT_DEFAULTS.restore,
    context,
  );
  const workflowAgents = resolveWithDefault(
    LAYOUT_WORKFLOW_AGENTS_SETTING,
    WORKFLOW_AGENTS_PARSER,
    LAYOUT_DEFAULTS.workflowAgents,
    context,
  );
  const viewers = resolveWithDefault(
    LAYOUT_VIEWERS_SETTING,
    VIEWERS_PARSER,
    LAYOUT_DEFAULTS.viewers,
    context,
  );
  const focus = resolveWithDefault(
    LAYOUT_FOCUS_SETTING,
    FOCUS_PARSER,
    LAYOUT_DEFAULTS.focus,
    context,
  );
  return {
    presetId: preset.value?.id ?? LAYOUT_OFF,
    preset: preset.value,
    maxVisible: maxVisible?.value,
    placement: placement.value,
    restore: restore.value,
    workflowAgents: workflowAgents.value,
    viewers: viewers.value,
    focus: focus.value,
    sources: {
      [LAYOUT_SETTING]: preset.source,
      [LAYOUT_MAX_VISIBLE_SETTING]: maxVisible?.source ?? "default",
      [LAYOUT_PLACEMENT_SETTING]: placement.source,
      [LAYOUT_RESTORE_SETTING]: restore.source,
      [LAYOUT_WORKFLOW_AGENTS_SETTING]: workflowAgents.source,
      [LAYOUT_VIEWERS_SETTING]: viewers.source,
      [LAYOUT_FOCUS_SETTING]: focus.source,
    },
  };
}

export interface LayoutSettingsReadStatus {
  readonly settings: LayoutSettings;
  /**
   * The `layout` setting could not be resolved as written: resolution
   * failed, a settings file could not be read, or the highest-precedence
   * value names a preset that is not available (for example a preset file
   * that is briefly malformed). `settings` then holds what resolution fell
   * back to; a caller already managing a layout should keep its last good
   * configuration rather than treat this as an explicit `off`.
   */
  readonly layoutUnresolved: boolean;
}

/**
 * Resolve the layout settings with precedence flag > runtime override >
 * project > global > default, and report whether the `layout` value was
 * resolved as written. `layout-viewers` and `layout-focus` are global-only;
 * a project value is ignored. Runtime overrides apply only for
 * `storageOptions.owner`. Never throws: a bad `--subagentura-layout` flag
 * turns layouts off for the run, and any failure yields the defaults. Every
 * ignored value goes to the debug log without its contents, and to
 * `onInvalid` when one is given.
 */
export function readLayoutSettingsWithStatus(
  pi: ExtensionAPI,
  storageOptions: LayoutSettingsOptions = {},
  onInvalid?: InvalidSettingReporter,
): LayoutSettingsReadStatus {
  let settings: LayoutSettings;
  try {
    settings = resolveLayoutSettings(pi, storageOptions, onInvalid);
  } catch (error) {
    debugLog("warn", "layout_settings_read_failed", {
      error: error instanceof Error ? error.message : String(error),
    });
    return { settings: defaultLayoutSettings(), layoutUnresolved: true };
  }
  if (settings.sources[LAYOUT_SETTING] === "flag") {
    return { settings, layoutUnresolved: false };
  }
  let unreadable = false;
  const scopes = readPersistedSettingScopes(
    storageOptions,
    LAYOUT_SETTING,
    () => {
      unreadable = true;
    },
  );
  const written = [
    getRuntimeLayoutOverrides(storageOptions.owner)[LAYOUT_SETTING],
    ...scopes.map(({ settings: values }) => values[LAYOUT_SETTING]),
  ].find((value) => !isUnset(value));
  const missing =
    written !== undefined &&
    written !== LAYOUT_OFF &&
    settings.presetId !== written;
  return { settings, layoutUnresolved: unreadable || missing };
}

export function defaultLayoutSettings(): LayoutSettings {
  return {
    presetId: LAYOUT_OFF,
    preset: undefined,
    maxVisible: undefined,
    ...LAYOUT_DEFAULTS,
    sources: {
      [LAYOUT_SETTING]: "default",
      [LAYOUT_MAX_VISIBLE_SETTING]: "default",
      [LAYOUT_PLACEMENT_SETTING]: "default",
      [LAYOUT_RESTORE_SETTING]: "default",
      [LAYOUT_WORKFLOW_AGENTS_SETTING]: "default",
      [LAYOUT_VIEWERS_SETTING]: "default",
      [LAYOUT_FOCUS_SETTING]: "default",
    },
  };
}

/** The engine configuration, or undefined when layout management is off. */
export function toLayoutConfig(
  settings: LayoutSettings,
  backend?: string,
): LayoutConfig | undefined {
  if (settings.preset === undefined) return undefined;
  return {
    preset: settings.preset,
    ...(settings.maxVisible === undefined ? {} : { cap: settings.maxVisible }),
    placement: settings.placement,
    restore: settings.restore,
    focus: settings.focus,
    settledDemotion: true,
    workflowAgents: settings.workflowAgents,
    ...(backend === undefined ? {} : { backend }),
  };
}

function report(
  onInvalid: InvalidSettingReporter | undefined,
  message: string,
  data: Record<string, unknown>,
): void {
  debugLog("warn", "layout_setting_ignored", data);
  onInvalid?.(message);
}

// ---------------------------------------------------------------------------
// Preset files
// ---------------------------------------------------------------------------

export type LayoutPresetSource =
  | "builtin"
  | PersistedSettingScope
  | "registered";

export interface LayoutPresetCatalogEntry {
  readonly preset: LayoutPreset;
  readonly source: LayoutPresetSource;
}

export interface LayoutPresetCatalog {
  get(id: string): LayoutPreset | undefined;
  /** Built-ins first, then the winning definition of each other id by id. */
  list(): readonly LayoutPresetCatalogEntry[];
}

/** Preset files in precedence order: project, then global. */
export function layoutPresetFilePaths(
  storageOptions: SettingStorageOptions = {},
): readonly { scope: PersistedSettingScope; path: string }[] {
  return scopedSettingsPaths(storageOptions, LAYOUT_PRESET_FILE_NAME);
}

/**
 * Built-ins, then project file presets, then global file presets, then
 * programmatically registered presets; the first definition of an id wins.
 * Built-in ids are reserved by the validator, so nothing shadows them.
 */
export function loadLayoutPresetCatalog(
  storageOptions: SettingStorageOptions = {},
  onInvalid?: InvalidSettingReporter,
): LayoutPresetCatalog {
  const entries = new Map<string, LayoutPresetCatalogEntry>();
  const add = (preset: LayoutPreset, source: LayoutPresetSource): void => {
    if (!entries.has(preset.id)) entries.set(preset.id, { preset, source });
  };
  for (const preset of BUILTIN_PRESETS) add(preset, "builtin");
  for (const { scope, path } of layoutPresetFilePaths(storageOptions)) {
    for (const preset of readLayoutPresetFile(path, scope, onInvalid)) {
      add(preset, scope);
    }
  }
  for (const preset of presetRegistry().list()) add(preset, "registered");
  const all = [...entries.values()];
  const builtinCount = BUILTIN_PRESETS.length;
  const ordered = [
    ...all.slice(0, builtinCount),
    ...all
      .slice(builtinCount)
      .sort((a, b) => (a.preset.id < b.preset.id ? -1 : 1)),
  ];
  return {
    get: (id) => entries.get(id)?.preset,
    list: () => ordered,
  };
}

type FileRead =
  | { readonly ok: true; readonly text: string }
  | { readonly ok: false; readonly reason: string | undefined };

/**
 * Open without following a final symlink, then check the opened file itself:
 * a regular file, owned by this user, not writable by others, and within the
 * size bound. A missing file is not an error.
 */
function readPresetFileText(path: string): FileRead {
  let fd: number | undefined;
  try {
    fd = openSync(
      path,
      constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | constants.O_NONBLOCK,
    );
    const stat = fstatSync(fd);
    if (!stat.isFile()) return { ok: false, reason: "is not a regular file" };
    if (typeof process.getuid === "function" && stat.uid !== process.getuid()) {
      return { ok: false, reason: "is not owned by the current user" };
    }
    if ((stat.mode & 0o002) !== 0) {
      return { ok: false, reason: "is writable by other users" };
    }
    if (stat.size > MAX_LAYOUT_PRESET_FILE_BYTES) {
      return { ok: false, reason: tooLarge() };
    }
    // One spare byte detects a file that grew after fstat.
    const buffer = Buffer.alloc(stat.size + 1);
    let offset = 0;
    while (offset < buffer.length) {
      const read = readSync(fd, buffer, offset, buffer.length - offset, null);
      if (read === 0) break;
      offset += read;
    }
    if (offset > stat.size) {
      return { ok: false, reason: "changed while it was being read" };
    }
    return { ok: true, text: buffer.subarray(0, offset).toString("utf8") };
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ENOENT" || code === "ENOTDIR") {
      return { ok: false, reason: undefined };
    }
    if (code === "ELOOP" || code === "EMLINK") {
      return { ok: false, reason: "is a symbolic link" };
    }
    return { ok: false, reason: "could not be read" };
  } finally {
    if (fd !== undefined) {
      try {
        closeSync(fd);
      } catch {
        // The contents are already bounded in memory; nothing to recover.
      }
    }
  }
}

function tooLarge(): string {
  return `is larger than ${MAX_LAYOUT_PRESET_FILE_BYTES / 1024} KiB`;
}

function presetErrorSummary(errors: readonly PresetError[]): string {
  return errors.map((error) => `${error.code} at ${error.field}`).join(", ");
}

/**
 * Load one preset file. A file that cannot be read safely or does not match
 * `{ "schemaVersion": 1, "presets": [...] }` is skipped whole; individual
 * invalid or duplicate presets are skipped one by one. Reports name the scope,
 * the preset index, and closed validator codes, never file contents.
 */
export function readLayoutPresetFile(
  path: string,
  scope: PersistedSettingScope,
  onInvalid?: InvalidSettingReporter,
): LayoutPreset[] {
  const label = `${scope} layout preset file ${LAYOUT_PRESET_FILE_NAME}`;
  const skipFile = (reason: string): LayoutPreset[] => {
    report(onInvalid, `Ignoring the ${label}: it ${reason}.`, {
      scope,
      reason,
    });
    return [];
  };
  const read = readPresetFileText(path);
  if (!read.ok) return read.reason === undefined ? [] : skipFile(read.reason);
  let document: unknown;
  try {
    document = parseJsonValue(read.text);
  } catch {
    return skipFile("is not valid JSON");
  }
  const presets = presetList(document);
  if (presets === undefined) {
    return skipFile(
      `must be an object with only "schemaVersion": ${LAYOUT_PRESET_FILE_SCHEMA_VERSION} and a "presets" array`,
    );
  }
  if (presets.length > MAX_LAYOUT_PRESETS_PER_FILE) {
    return skipFile(`has more than ${MAX_LAYOUT_PRESETS_PER_FILE} presets`);
  }
  const loaded: LayoutPreset[] = [];
  presets.forEach((input, index) => {
    const validation = validatePreset(input);
    if (!validation.ok) {
      report(
        onInvalid,
        `Ignoring preset ${index + 1} in the ${label}: ${presetErrorSummary(validation.errors)}.`,
        { scope, index, errors: validation.errors },
      );
      return;
    }
    if (loaded.some((preset) => preset.id === validation.preset.id)) {
      report(
        onInvalid,
        `Ignoring preset ${index + 1} in the ${label}: it repeats an earlier preset id.`,
        { scope, index },
      );
      return;
    }
    loaded.push(validation.preset);
  });
  return loaded;
}

function presetList(document: unknown): readonly unknown[] | undefined {
  if (
    typeof document !== "object" ||
    document === null ||
    Array.isArray(document)
  ) {
    return undefined;
  }
  const keys = Object.keys(document);
  const record = document as Record<string, unknown>;
  if (
    keys.length !== 2 ||
    record.schemaVersion !== LAYOUT_PRESET_FILE_SCHEMA_VERSION ||
    !Array.isArray(record.presets)
  ) {
    return undefined;
  }
  return record.presets;
}

// ---------------------------------------------------------------------------
// Programmatic and event-bus registration
// ---------------------------------------------------------------------------

/**
 * One stacked definition of an id. Identical definitions share an entry and
 * count their holders; the entry leaves the registry with its last holder.
 */
interface PresetEntry {
  readonly preset: LayoutPreset;
  readonly holders: Set<object>;
  readonly remove: () => void;
}

interface BusRegistration {
  readonly preset: LayoutPreset;
  readonly release: () => void;
}

interface PresetGlobalState {
  readonly registry: LayoutPresetRegistry;
  readonly entries: Map<string, PresetEntry[]>;
  /** Registrations made through each event bus, by preset id. */
  readonly busRegistrations: WeakMap<object, Map<string, BusRegistration>>;
  /** One listener per bus: its unsubscribe, or true when the bus gave none. */
  readonly subscriptions: WeakMap<object, (() => void) | true>;
}

/**
 * The registry lives on globalThis so registrations survive extension reloads
 * and are shared by every copy of this module in the process, including the
 * copies that in-process sub-agent sessions load with their own event bus.
 */
function presetState(): PresetGlobalState {
  const state = globalThis as typeof globalThis & {
    [PRESET_STATE_KEY]?: PresetGlobalState;
  };
  return (state[PRESET_STATE_KEY] ??= {
    registry: createPresetRegistry(),
    entries: new Map(),
    busRegistrations: new WeakMap(),
    subscriptions: new WeakMap(),
  });
}

function presetRegistry(): LayoutPresetRegistry {
  return presetState().registry;
}

function sameValue(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (typeof a !== "object" || typeof b !== "object") return false;
  if (a === null || b === null) return false;
  const left = a as Record<string, unknown>;
  const right = b as Record<string, unknown>;
  const keys = Object.keys(left);
  return (
    keys.length === Object.keys(right).length &&
    keys.every(
      (key) => Object.hasOwn(right, key) && sameValue(left[key], right[key]),
    )
  );
}

type Acquired =
  | { readonly ok: true; readonly release: () => void }
  | { readonly ok: false; readonly errors: readonly PresetError[] };

/**
 * Hold a validated preset. A deep-equal definition already registered for the
 * id gains a holder; a different one stacks on top (latest wins) and the
 * earlier definition returns when it is released. Each release is one-shot.
 */
function acquirePreset(preset: LayoutPreset): Acquired {
  const state = presetState();
  const stack = state.entries.get(preset.id) ?? [];
  let entry = stack.find((candidate) => sameValue(candidate.preset, preset));
  if (entry === undefined) {
    const result = state.registry.register(preset);
    if (!result.ok) return result;
    entry = { preset, holders: new Set(), remove: result.unregister };
    state.entries.set(preset.id, [...stack, entry]);
  }
  const held = entry;
  const holder = {};
  held.holders.add(holder);
  const release = (): void => {
    if (!held.holders.delete(holder) || held.holders.size > 0) return;
    held.remove();
    const remaining = (state.entries.get(preset.id) ?? []).filter(
      (candidate) => candidate !== held,
    );
    if (remaining.length === 0) state.entries.delete(preset.id);
    else state.entries.set(preset.id, remaining);
  };
  return { ok: true, release };
}

export type LayoutPresetRegistrationResult =
  | { readonly ok: true; readonly id: string; readonly unregister: () => void }
  | { readonly ok: false; readonly errors: readonly PresetError[] };

/**
 * Register a preset. Every call returns its own one-shot unregister handle;
 * see `acquirePreset` for how identical and differing definitions combine.
 */
export function registerLayoutPreset(
  definition: unknown,
): LayoutPresetRegistrationResult {
  const validation = validatePreset(definition);
  if (!validation.ok) return validation;
  const acquired = acquirePreset(validation.preset);
  if (!acquired.ok) return acquired;
  return { ok: true, id: validation.preset.id, unregister: acquired.release };
}

export class LayoutPresetRegistrationError extends Error {
  readonly errors: readonly PresetError[];

  constructor(errors: readonly PresetError[]) {
    super(`Invalid sub-agent layout preset: ${presetErrorSummary(errors)}`);
    this.name = "LayoutPresetRegistrationError";
    this.errors = errors;
  }
}

/**
 * Public registration API. Validates `definition` with the declarative preset
 * rules (built-in ids and `off` are reserved) and returns an unregister
 * function. Throws `LayoutPresetRegistrationError`, whose message carries
 * validator codes and field names only.
 */
export function registerSubagentLayoutPreset(definition: unknown): () => void {
  const result = registerLayoutPreset(definition);
  if (!result.ok) throw new LayoutPresetRegistrationError(result.errors);
  return result.unregister;
}

export type LayoutPresetEventResult =
  | { readonly ok: true; readonly id: string }
  | { readonly ok: false; readonly errors: readonly PresetError[] };

/**
 * Handle one `pi-subagentura:layout-preset` payload received on `bus`:
 * `{ preset, reply? }` or `{ action: "register", preset, reply? }` registers;
 * `{ action: "unregister", id, reply? }` removes. `reply` receives the result.
 * A bus holds at most one registration per id: re-emitting the same
 * definition is a no-op, a different one replaces it, and `unregister` only
 * removes what that bus registered. Never throws: bus handler errors would
 * otherwise reach the host console.
 */
export function handleLayoutPresetEvent(
  data: unknown,
  bus: object,
): LayoutPresetEventResult {
  let result: LayoutPresetEventResult;
  let reply: unknown;
  try {
    const payload =
      typeof data === "object" && data !== null && !Array.isArray(data)
        ? (data as Record<string, unknown>)
        : undefined;
    reply = payload?.reply;
    result = applyLayoutPresetEvent(payload, bus);
  } catch {
    // Hostile payloads (throwing getters) are reported, not propagated.
    result = { ok: false, errors: [{ code: "unreadable", field: "preset" }] };
  }
  if (!result.ok) {
    debugLog("warn", "layout_preset_event_rejected", { errors: result.errors });
  }
  if (typeof reply === "function") {
    try {
      reply(result);
    } catch (error) {
      debugLog("warn", "layout_preset_event_reply_failed", {
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }
  return result;
}

function busRegistrations(bus: object): Map<string, BusRegistration> {
  const state = presetState();
  let registrations = state.busRegistrations.get(bus);
  if (registrations === undefined) {
    registrations = new Map();
    state.busRegistrations.set(bus, registrations);
  }
  return registrations;
}

function applyLayoutPresetEvent(
  payload: Record<string, unknown> | undefined,
  bus: object,
): LayoutPresetEventResult {
  if (payload === undefined) {
    return { ok: false, errors: [{ code: "not-object", field: "preset" }] };
  }
  const registrations = busRegistrations(bus);
  const action = payload.action ?? "register";
  if (action === "unregister") {
    const id = payload.id;
    const existing = isPresetIdSyntax(id) ? registrations.get(id) : undefined;
    if (!isPresetIdSyntax(id) || existing === undefined) {
      return { ok: false, errors: [{ code: "invalid-id", field: "id" }] };
    }
    registrations.delete(id);
    existing.release();
    return { ok: true, id };
  }
  if (action !== "register") {
    return { ok: false, errors: [{ code: "invalid-value", field: "preset" }] };
  }
  const validation = validatePreset(payload.preset);
  if (!validation.ok) return validation;
  const { preset } = validation;
  const existing = registrations.get(preset.id);
  if (existing !== undefined && sameValue(existing.preset, preset)) {
    return { ok: true, id: preset.id };
  }
  // Acquire before releasing so the id never disappears in between.
  const acquired = acquirePreset(preset);
  if (!acquired.ok) return acquired;
  registrations.set(preset.id, { preset, release: acquired.release });
  existing?.release();
  return { ok: true, id: preset.id };
}

/**
 * Listen for presets from other extensions on `pi.events`. Each bus has one
 * listener: loading again on the same bus (reload) replaces it, while a load
 * on a different bus (an in-process sub-agent session) adds its own and leaves
 * the parent's untouched. After attaching, emits the ready event so extensions
 * that loaded earlier can re-emit their presets.
 */
export function registerLayoutPresetEvents(pi: ExtensionAPI): void {
  const events = (pi as Partial<ExtensionAPI>).events;
  if (!events || typeof events.on !== "function") return;
  const { subscriptions } = presetState();
  const previous = subscriptions.get(events);
  if (typeof previous === "function") previous();
  if (previous !== true) {
    const unsubscribe: unknown = events.on(LAYOUT_PRESET_EVENT, (data) => {
      handleLayoutPresetEvent(data, events);
    });
    subscriptions.set(
      events,
      typeof unsubscribe === "function" ? (unsubscribe as () => void) : true,
    );
  }
  if (typeof events.emit === "function") {
    events.emit(LAYOUT_PRESET_READY_EVENT, { event: LAYOUT_PRESET_EVENT });
  }
}

/** @internal Test isolation: drop every registration and listener record. */
export function resetLayoutPresetRegistrations(): void {
  const state = presetState();
  for (const stack of [...state.entries.values()]) {
    for (const entry of stack) entry.remove();
  }
  delete (globalThis as typeof globalThis & { [PRESET_STATE_KEY]?: unknown })[
    PRESET_STATE_KEY
  ];
}

// ---------------------------------------------------------------------------
// Runtime overrides
// ---------------------------------------------------------------------------

/** Raw override values keyed by setting, parsed like persisted values. */
export type LayoutRuntimeOverrides = Readonly<
  Partial<Record<LayoutSettingKey, string>>
>;

/**
 * Identifies whose overrides these are: the root Pi session's parent session
 * id. Overrides are kept per owner because in-process sub-agent sessions load
 * this extension again in the same process; their lifecycle must never touch
 * the parent's overrides.
 */
export type LayoutOverrideOwner = string;

/**
 * Persistence for one owner's overrides; the per-session layout state file
 * implements it. `load` returns untrusted data, which is validated here.
 */
export interface LayoutRuntimeOverrideStore {
  load(): unknown;
  save(overrides: LayoutRuntimeOverrides): void;
}

interface OwnerOverrides {
  overrides: LayoutRuntimeOverrides;
  store?: LayoutRuntimeOverrideStore;
}

function overrideOwners(): Map<LayoutOverrideOwner, OwnerOverrides> {
  const state = globalThis as typeof globalThis & {
    [OVERRIDE_STATE_KEY]?: Map<LayoutOverrideOwner, OwnerOverrides>;
  };
  return (state[OVERRIDE_STATE_KEY] ??= new Map());
}

function ownerState(owner: LayoutOverrideOwner): OwnerOverrides {
  const owners = overrideOwners();
  let state = owners.get(owner);
  if (state === undefined) {
    state = { overrides: {} };
    owners.set(owner, state);
  }
  return state;
}

function isOwner(owner: unknown): owner is LayoutOverrideOwner {
  return typeof owner === "string" && owner.length > 0;
}

export function getRuntimeLayoutOverrides(
  owner: LayoutOverrideOwner | undefined,
): LayoutRuntimeOverrides {
  if (!isOwner(owner)) return {};
  return overrideOwners().get(owner)?.overrides ?? {};
}

function saveOverrides(state: OwnerOverrides): void {
  try {
    state.store?.save(state.overrides);
  } catch (error) {
    // The in-memory override still applies; only reload survival is lost.
    debugLog("warn", "layout_override_save_failed", {
      error: error instanceof Error ? error.message : String(error),
    });
  }
}

function commitOverrides(
  owner: LayoutOverrideOwner,
  overrides: LayoutRuntimeOverrides,
): void {
  const state = ownerState(owner);
  state.overrides = Object.freeze({ ...overrides });
  saveOverrides(state);
}

const EMPTY_CATALOG: LayoutPresetCatalog = {
  get: () => undefined,
  list: () => [],
};

export interface LayoutOverrideContext extends SettingStorageOptions {
  /** Lets the result report that the launch flag shadows a `layout` override. */
  readonly pi?: ExtensionAPI;
}

export type SetLayoutOverrideResult =
  | { readonly ok: true; readonly shadowedBy?: "flag" }
  | {
      readonly ok: false;
      readonly reason: "invalid-owner" | "unknown-key" | "invalid-value";
    };

/**
 * Set an override for `owner`. The value is validated like a persisted value;
 * `layout` must be `off` or a preset currently in the catalog. When the
 * `--subagentura-layout` flag is set, a `layout` override is stored but
 * reported as `shadowedBy: "flag"` because the flag wins for this run.
 */
export function setRuntimeLayoutOverride(
  owner: LayoutOverrideOwner,
  key: LayoutSettingKey,
  value: string,
  context: LayoutOverrideContext = {},
): SetLayoutOverrideResult {
  if (!isOwner(owner)) return { ok: false, reason: "invalid-owner" };
  if (!isLayoutSettingKey(key)) return { ok: false, reason: "unknown-key" };
  const catalog =
    key === LAYOUT_SETTING ? loadLayoutPresetCatalog(context) : EMPTY_CATALOG;
  if (isUnset(value) || !keyParser(key).parse(value, catalog).ok) {
    return { ok: false, reason: "invalid-value" };
  }
  commitOverrides(owner, { ...getRuntimeLayoutOverrides(owner), [key]: value });
  const flag =
    context.pi === undefined ? undefined : readFlag(context.pi, LAYOUT_FLAG);
  if (key === LAYOUT_SETTING && flag !== undefined && flag !== false) {
    return { ok: true, shadowedBy: "flag" };
  }
  return { ok: true };
}

/** Clear one of `owner`'s overrides, or all of them when `key` is omitted. */
export function clearRuntimeLayoutOverrides(
  owner: LayoutOverrideOwner,
  key?: LayoutSettingKey,
): void {
  if (!isOwner(owner)) return;
  if (key === undefined) {
    commitOverrides(owner, {});
    return;
  }
  const { [key]: _removed, ...rest } = getRuntimeLayoutOverrides(owner);
  commitOverrides(owner, rest);
}

/**
 * Bind `owner`'s override store when its session starts. Overrides survive
 * only reload and resume: those load the store's overrides, or keep the
 * in-memory ones when no store is given. Every other reason (startup, new,
 * fork, unknown) clears the owner's overrides and, when the store holds
 * anything, its persisted copy. Other owners are never touched.
 */
export function bindRuntimeLayoutOverrides(
  owner: LayoutOverrideOwner,
  reason: string | undefined,
  store?: LayoutRuntimeOverrideStore,
  onInvalid?: InvalidSettingReporter,
): void {
  if (!isOwner(owner)) return;
  const state = ownerState(owner);
  if (store === undefined) delete state.store;
  else state.store = store;
  const continuing = reason === "reload" || reason === "resume";
  if (continuing && store === undefined) return;
  const loaded = store === undefined ? undefined : loadStored(store);
  if (continuing) {
    state.overrides = Object.freeze(parseStoredOverrides(loaded, onInvalid));
    return;
  }
  const hadOverrides = Object.keys(state.overrides).length > 0;
  state.overrides = Object.freeze({});
  if (hadOverrides || !isEmptyStored(loaded)) saveOverrides(state);
}

/**
 * Forget `owner`'s in-memory overrides and store binding, for example when its
 * session ends for good. Persisted overrides are left to the store.
 */
export function releaseRuntimeLayoutOverrides(
  owner: LayoutOverrideOwner,
): void {
  if (isOwner(owner)) overrideOwners().delete(owner);
}

function loadStored(store: LayoutRuntimeOverrideStore): unknown {
  try {
    return store.load();
  } catch (error) {
    debugLog("warn", "layout_override_load_failed", {
      error: error instanceof Error ? error.message : String(error),
    });
    return undefined;
  }
}

function isEmptyStored(loaded: unknown): boolean {
  return (
    loaded === undefined ||
    loaded === null ||
    (typeof loaded === "object" &&
      !Array.isArray(loaded) &&
      Object.keys(loaded).length === 0)
  );
}

/**
 * Keep known keys with bounded string values. The store lives in the project
 * directory, so values a project file may not select are dropped as well.
 * Values are checked against their key on every read, which also covers a
 * preset that has since disappeared.
 */
function parseStoredOverrides(
  loaded: unknown,
  onInvalid: InvalidSettingReporter | undefined,
): LayoutRuntimeOverrides {
  if (isEmptyStored(loaded)) return {};
  if (typeof loaded !== "object" || loaded === null || Array.isArray(loaded)) {
    report(onInvalid, "Ignoring stored layout overrides: invalid shape.", {
      scope: "runtime",
    });
    return {};
  }
  const overrides: Partial<Record<LayoutSettingKey, string>> = {};
  let ignored = 0;
  for (const [key, value] of Object.entries(loaded)) {
    if (
      isLayoutSettingKey(key) &&
      typeof value === "string" &&
      value.length <= 64 &&
      !isGlobalOnlyLayoutValue(key, value)
    ) {
      overrides[key] = value;
    } else {
      ignored += 1;
    }
  }
  if (ignored > 0) {
    report(
      onInvalid,
      `Ignoring ${ignored} invalid or global-only stored layout ${ignored === 1 ? "override" : "overrides"}.`,
      { scope: "runtime", ignored },
    );
  }
  return overrides;
}
