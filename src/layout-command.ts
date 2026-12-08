/**
 * `/subagent-layout`: inspect and change the sub-agent layout at runtime.
 *
 * Settings changes (`use`, `cap`, `placement`) apply as session overrides
 * and, with `--save`, are also written to the global or project settings
 * file through the settings helper. Agent commands act on the session's
 * layout controller. With layouts off nothing here creates a controller,
 * except `use <preset>`, which turns a layout on.
 */

import type {
  ExtensionAPI,
  ExtensionCommandContext,
} from "@earendil-works/pi-coding-agent";
import type { AutocompleteItem } from "@earendil-works/pi-tui";
import {
  setSetting,
  type SettingStorageOptions,
} from "@juanibiapina/pi-extension-settings";
import { assertNever } from "./assert-never";
import { debugLog } from "./helpers";
import {
  clearRuntimeLayoutOverrides,
  loadLayoutPresetCatalog,
  readLayoutSettingsWithStatus,
  setRuntimeLayoutOverride,
  type LayoutSettingKey,
  type LayoutSettings,
} from "./layout-config";
import {
  getLayoutController,
  type LayoutAssignment,
  type LayoutCommandResult,
  type LayoutController,
  type LayoutControllerNoticeCode,
  type LayoutControllerStatus,
} from "./layout-controller";
import { agentClass, type AgentKey, type AgentStatus } from "./layout-core";
import { MAX_VISIBLE_LIMIT, isPresetIdSyntax } from "./layout-presets";
import {
  ensureSessionLayoutController,
  syncLayoutGuidance,
} from "./layout-runtime";
import {
  MAX_VIEWERS_PER_OWNER,
  hasViewer,
  openViewer,
  parseViewerKey,
  viewerKey,
  viewerKindText,
  viewerSourceName,
  type OpenViewerResult,
  type ViewerTarget,
} from "./layout-viewer";
import type {
  AsyncSupervisorItem,
  SupervisorLayoutAction,
  SupervisorLayoutControls,
  SupervisorLayoutResult,
} from "./interactive-supervisor-ui";
import type { SessionScope } from "./session-scope";
import {
  LAYOUT_FLAG,
  LAYOUT_MAX_VISIBLE_SETTING,
  LAYOUT_PLACEMENT_SETTING,
  LAYOUT_PLACEMENT_VALUES,
  LAYOUT_SETTING,
  isGlobalOnlyLayoutValue,
  readFlag,
  readPersistedSettingScopes,
  type PersistedSettingScope,
} from "./settings";
import { registerCommandWithTelemetry } from "./telemetry-operations";

export const LAYOUT_COMMAND_NAME = "subagent-layout";
const SETTINGS_EXTENSION_NAME = "pi-subagentura";
const LAYOUT_OFF = "off";
const CAP_DEFAULT = "default";
/** How long a command waits for the controller to apply its change. */
export const LAYOUT_COMMAND_SETTLE_MS = 2_000;
const MAX_ECHO_CHARS = 48;
const MAX_STATUS_AGENTS = 12;
const MAX_STATUS_NOTICES = 3;

export const LAYOUT_SUBCOMMANDS = [
  "status",
  "presets",
  "reload-presets",
  "use",
  "cap",
  "placement",
  "promote",
  "swap",
  "pin",
  "unpin",
  "park",
  "restore",
  "resume",
] as const;

export type LayoutSubcommand = (typeof LAYOUT_SUBCOMMANDS)[number];

const SUBCOMMAND_HELP: Readonly<Record<LayoutSubcommand, string>> = {
  status: "Show the layout, cap, sources, and agents",
  presets: "List available presets",
  "reload-presets": "Re-read the preset files",
  use: "use <preset|off> [--save global|project]",
  cap: `cap <1-${MAX_VISIBLE_LIMIT}|default> [--save global|project]`,
  placement: "placement <newest|oldest> [--save global|project]",
  promote: "promote <agent> [slot]",
  swap: "swap <agent> <agent>",
  pin: "pin <agent>",
  unpin: "unpin <agent>",
  park: "park <agent>",
  restore: "Restore the original pane arrangement",
  resume: "Manage the layout again after manual changes or failures",
};

export const LAYOUT_COMMAND_USAGE = `Usage: /${LAYOUT_COMMAND_NAME} ${LAYOUT_SUBCOMMANDS.join("|")}`;

export const FLAG_SHADOW_NOTE = `--${LAYOUT_FLAG} sets the layout for this run; the change applies once the flag is gone.`;

export const LAYOUTS_OFF_MESSAGE = `Layouts are off. Turn one on with /${LAYOUT_COMMAND_NAME} use <preset>.`;

// ---------------------------------------------------------------------------
// Parsing
// ---------------------------------------------------------------------------

export type LayoutSaveScope = PersistedSettingScope;
export type LayoutPlacementValue = (typeof LAYOUT_PLACEMENT_VALUES)[number];

export type ParsedLayoutCommand =
  | { readonly kind: "status" }
  | { readonly kind: "presets" }
  | { readonly kind: "reload-presets" }
  | {
      readonly kind: "use";
      readonly preset: string;
      readonly save?: LayoutSaveScope;
    }
  | {
      readonly kind: "cap";
      /** null clears the cap back to the preset's maximum. */
      readonly cap: number | null;
      readonly save?: LayoutSaveScope;
    }
  | {
      readonly kind: "placement";
      readonly placement: LayoutPlacementValue;
      readonly save?: LayoutSaveScope;
    }
  | { readonly kind: "promote"; readonly agent: string; readonly slot?: number }
  | { readonly kind: "swap"; readonly a: string; readonly b: string }
  | { readonly kind: "pin"; readonly agent: string }
  | { readonly kind: "unpin"; readonly agent: string }
  | { readonly kind: "park"; readonly agent: string }
  | { readonly kind: "restore" }
  | { readonly kind: "resume" };

export type LayoutCommandParse =
  | { readonly ok: true; readonly command: ParsedLayoutCommand }
  | { readonly ok: false; readonly error: string };

/** Split on whitespace; double quotes group a name that contains spaces. */
export function tokenizeLayoutArgs(args: string): string[] {
  const tokens: string[] = [];
  const pattern = /"([^"]*)"|(\S+)/gu;
  for (const match of args.matchAll(pattern)) {
    tokens.push(match[1] ?? match[2] ?? "");
  }
  return tokens;
}

function isSubcommand(value: string): value is LayoutSubcommand {
  return LAYOUT_SUBCOMMANDS.some((name) => name === value);
}

/** C0 and C1 controls, DEL, zero-width, and bidirectional formatting. */
const UNSAFE_TEXT =
  /[\u0000-\u001f\u007f-\u009f\u200b-\u200f\u202a-\u202e\u2060-\u2069\ufeff]/u;
const UNSAFE_TEXT_RUN = new RegExp(`${UNSAFE_TEXT.source}+`, "gu");

/** User input echoed in a message: unsafe characters removed, bounded. */
export function echo(value: string): string {
  const clean = [...value.replace(UNSAFE_TEXT_RUN, " ").trim()];
  return clean.length > MAX_ECHO_CHARS
    ? `${clean.slice(0, MAX_ECHO_CHARS - 1).join("")}…`
    : clean.join("");
}

function parseSave(
  rest: readonly string[],
  usage: string,
): { ok: true; save?: LayoutSaveScope } | { ok: false; error: string } {
  if (rest.length === 0) return { ok: true };
  if (rest[0] !== "--save" || rest.length !== 2) {
    return { ok: false, error: `Usage: /${LAYOUT_COMMAND_NAME} ${usage}` };
  }
  const scope = rest[1];
  if (scope === "global" || scope === "project")
    return { ok: true, save: scope };
  return { ok: false, error: "--save takes global or project." };
}

const CAP_PATTERN = /^[1-9][0-9]?$/u;

function parseCapValue(raw: string | undefined): number | null | undefined {
  if (raw === CAP_DEFAULT) return null;
  if (raw === undefined || !CAP_PATTERN.test(raw)) return undefined;
  const value = Number(raw);
  return value <= MAX_VISIBLE_LIMIT ? value : undefined;
}

function parseSettingCommand(
  name: "use" | "cap" | "placement",
  rest: readonly string[],
): LayoutCommandParse {
  const usage = SUBCOMMAND_HELP[name];
  const value = rest[0];
  if (value === undefined) {
    return { ok: false, error: `Usage: /${LAYOUT_COMMAND_NAME} ${usage}` };
  }
  const save = parseSave(rest.slice(1), usage);
  if (!save.ok) return save;
  const saved = save.save === undefined ? {} : { save: save.save };
  switch (name) {
    case "use":
      if (value !== LAYOUT_OFF && !isPresetIdSyntax(value)) {
        return {
          ok: false,
          error:
            "Preset ids are lowercase letters, digits, and hyphens, starting with a letter.",
        };
      }
      return { ok: true, command: { kind: "use", preset: value, ...saved } };
    case "cap": {
      const cap = parseCapValue(value);
      if (cap === undefined) {
        return {
          ok: false,
          error: `The cap must be an integer from 1 to ${MAX_VISIBLE_LIMIT}, or ${CAP_DEFAULT}.`,
        };
      }
      return { ok: true, command: { kind: "cap", cap, ...saved } };
    }
    case "placement": {
      const placement = LAYOUT_PLACEMENT_VALUES.find(
        (entry) => entry === value,
      );
      if (placement === undefined) {
        return {
          ok: false,
          error: `Placement must be ${LAYOUT_PLACEMENT_VALUES.join(" or ")}.`,
        };
      }
      return { ok: true, command: { kind: "placement", placement, ...saved } };
    }
    default:
      return assertNever(name);
  }
}

function usageError(name: LayoutSubcommand): LayoutCommandParse {
  return {
    ok: false,
    error: `Usage: /${LAYOUT_COMMAND_NAME} ${SUBCOMMAND_HELP[name]}`,
  };
}

function parseAgentCommand(
  name: "promote" | "swap" | "pin" | "unpin" | "park",
  rest: readonly string[],
): LayoutCommandParse {
  const [first, second] = rest;
  switch (name) {
    case "promote": {
      if (first === undefined || rest.length > 2) return usageError(name);
      if (second === undefined) {
        return { ok: true, command: { kind: "promote", agent: first } };
      }
      const slot = parseCapValue(second);
      if (slot === undefined || slot === null) {
        return {
          ok: false,
          error: `The slot must be an integer from 1 to ${MAX_VISIBLE_LIMIT}.`,
        };
      }
      return { ok: true, command: { kind: "promote", agent: first, slot } };
    }
    case "swap":
      if (first === undefined || second === undefined || rest.length > 2) {
        return usageError(name);
      }
      return { ok: true, command: { kind: "swap", a: first, b: second } };
    case "pin":
    case "unpin":
    case "park":
      if (first === undefined || rest.length > 1) return usageError(name);
      return { ok: true, command: { kind: name, agent: first } };
    default:
      return assertNever(name);
  }
}

export function parseLayoutCommand(args: string): LayoutCommandParse {
  const tokens = tokenizeLayoutArgs(args);
  const [name, ...rest] = tokens;
  if (name === undefined) return { ok: true, command: { kind: "status" } };
  if (!isSubcommand(name)) {
    return {
      ok: false,
      error: `Unknown subcommand "${echo(name)}". ${LAYOUT_COMMAND_USAGE}`,
    };
  }
  switch (name) {
    case "status":
    case "presets":
    case "reload-presets":
    case "restore":
    case "resume":
      if (rest.length > 0) {
        return {
          ok: false,
          error: `/${LAYOUT_COMMAND_NAME} ${name} takes no arguments.`,
        };
      }
      return { ok: true, command: { kind: name } };
    case "use":
    case "cap":
    case "placement":
      return parseSettingCommand(name, rest);
    case "promote":
    case "swap":
    case "pin":
    case "unpin":
    case "park":
      return parseAgentCommand(name, rest);
    default:
      return assertNever(name);
  }
}

// ---------------------------------------------------------------------------
// Agent addressing
// ---------------------------------------------------------------------------

export interface LayoutAgentCandidate {
  readonly key: AgentKey;
  readonly name?: string;
  /** A viewer's source name; labels only, never matched as a name. */
  readonly viewerName?: string;
}

export type LayoutAgentResolution =
  | { readonly ok: true; readonly agent: LayoutAgentCandidate }
  | { readonly ok: false; readonly error: string };

const ID_PREFIX = /^(?:[0-9a-f]{8}|[0-9a-f]{16})$/u;

export function agentLabel(agent: LayoutAgentCandidate): string {
  const viewer = parseViewerKey(agent.key);
  if (viewer !== undefined) {
    const source =
      agent.viewerName ??
      (viewer.kind === "in-process" ? viewer.ref.slice(0, 8) : viewer.ref);
    return `viewer for ${viewerKindText(viewer.kind)} ${echo(source)}`;
  }
  return agent.name === undefined
    ? echo(agent.key)
    : `${echo(agent.name)} (${echo(agent.key.slice(0, 8))})`;
}

/**
 * Resolve an agent by its exact id, an 8- or 16-hex id prefix, or its exact
 * name. A token matching more than one agent is an error that lists them.
 */
export function resolveLayoutAgent(
  token: string,
  candidates: readonly LayoutAgentCandidate[],
): LayoutAgentResolution {
  const exact = candidates.find((candidate) => candidate.key === token);
  if (exact !== undefined) return { ok: true, agent: exact };
  const prefix = ID_PREFIX.test(token);
  const matches = candidates.filter(
    (candidate) =>
      (prefix && candidate.key.startsWith(token)) || candidate.name === token,
  );
  const [only, ...others] = matches;
  if (only !== undefined && others.length === 0) {
    return { ok: true, agent: only };
  }
  if (only === undefined) {
    return {
      ok: false,
      error: `No agent matches "${echo(token)}". Use a name or an 8- or 16-character id prefix.`,
    };
  }
  return {
    ok: false,
    error: `"${echo(token)}" matches ${matches.length} agents: ${matches
      .map(agentLabel)
      .join(", ")}. Use a longer id.`,
  };
}

function interactiveCandidates(scope: SessionScope): LayoutAgentCandidate[] {
  return [...scope.interactiveStates.values()]
    .filter(
      (state) =>
        state.status === "running" ||
        state.status === "idle" ||
        state.status === "unknown",
    )
    .map((state) => ({ key: state.id, name: state.name }));
}

/** Layout agents plus live registry agents, deduplicated by key. */
export function layoutAgentCandidates(
  scope: SessionScope,
  assignments: readonly LayoutAssignment[],
): LayoutAgentCandidate[] {
  const byKey = new Map<string, LayoutAgentCandidate>();
  const names = new Map(
    [...scope.interactiveStates.values()].map((state) => [
      state.id,
      state.name,
    ]),
  );
  const owner = sessionIdOf(scope);
  for (const assignment of assignments) {
    const name = names.get(assignment.key);
    const viewerName =
      owner === undefined ? undefined : viewerSourceName(owner, assignment.key);
    byKey.set(assignment.key, {
      key: assignment.key,
      ...(name === undefined ? {} : { name }),
      ...(viewerName === undefined ? {} : { viewerName }),
    });
  }
  for (const candidate of interactiveCandidates(scope)) {
    if (!byKey.has(candidate.key)) byKey.set(candidate.key, candidate);
  }
  return [...byKey.values()];
}

// ---------------------------------------------------------------------------
// Messages
// ---------------------------------------------------------------------------

export function noticeText(
  code: LayoutControllerNoticeCode,
  label?: string,
): string {
  const subject = label ?? "The agent";
  switch (code) {
    case "unknown-agent":
      return `${subject} is not in the layout.`;
    case "pin-limit":
      return "Pins cannot exceed the cap; unpin an agent or raise the cap.";
    case "pins-dropped":
      return "Some pins were dropped to fit the cap.";
    case "promote-refused":
      return `${subject} cannot be shown in the layout.`;
    case "unpark-unavailable":
      return "This backend cannot show a parked pane again; focus it from /subagents instead.";
    case "restore-skipped-manual":
      return "Restore skipped: the pane arrangement was changed by hand.";
    case "invalid-cap":
      return "The cap is not valid.";
    case "invalid-policy":
      return "The placement policy is not valid.";
    case "hidden-manual":
      return `${subject} started hidden because the arrangement was changed by hand; /${LAYOUT_COMMAND_NAME} resume manages it again.`;
    case "invalid-host-size":
      return "The host pane size could not be read.";
    case "suspended":
      return `Layout management is suspended after repeated failures; /${LAYOUT_COMMAND_NAME} resume retries.`;
    case "layout-error":
      return "A layout operation failed.";
    case "restore-unavailable":
      return "The backend could not restore the original arrangement.";
    default:
      return assertNever(code);
  }
}

function sourceText(source: string): string {
  return source === "runtime" ? "session" : source;
}

function badge(status: AgentStatus): string | undefined {
  switch (status.state) {
    case "visible":
      return `slot ${status.slot + 1}`;
    case "reserved":
      return status.slot === null ? "starting" : `slot ${status.slot + 1}`;
    case "parked":
    case "userParked":
      return "parked";
    case "closed":
      return undefined;
    default:
      return assertNever(status);
  }
}

/** Overlay and status badges: `[slot N]`, `[parked]`, `[pinned]`, `[viewer]`. */
export function layoutBadges(assignment: LayoutAssignment): string[] {
  const badges: string[] = [];
  const place = badge(assignment.status);
  if (place !== undefined) badges.push(`[${place}]`);
  if ("pinned" in assignment.status && assignment.status.pinned) {
    badges.push("[pinned]");
  }
  if (agentClass(assignment.kind) === "viewer") badges.push("[viewer]");
  return badges;
}

/** One-line summary: preset, cap, mode, degradation. */
export function layoutSummaryLine(status: LayoutControllerStatus): string {
  const parts = [
    `Layout ${status.presetId}`,
    `cap ${status.cap ?? "-"}`,
    `mode ${status.mode}`,
  ];
  if (status.degradations.length > 0) {
    parts.push(`degraded: ${status.degradations.join(", ")}`);
  }
  if (status.settingsUnresolved) parts.push("settings unresolved");
  return parts.join(" · ");
}

/** Recent notices, newest last; `since` drops older ones. */
export function recentNoticeTexts(
  status: LayoutControllerStatus,
  labelFor: (key: AgentKey) => string,
  since = Number.NEGATIVE_INFINITY,
): string[] {
  const texts: string[] = [];
  for (const notice of status.notices) {
    if (notice.at < since) continue;
    const text = noticeText(
      notice.code,
      notice.key === undefined ? undefined : labelFor(notice.key),
    );
    if (!texts.includes(text)) texts.push(text);
  }
  return texts.slice(-MAX_STATUS_NOTICES);
}

export type LayoutMessageLevel = "info" | "warning" | "error";

export interface LayoutMessage {
  readonly text: string;
  readonly level: LayoutMessageLevel;
}

function info(text: string): LayoutMessage {
  return { text, level: "info" };
}

function warning(text: string): LayoutMessage {
  return { text, level: "warning" };
}

function failure(text: string): LayoutMessage {
  return { text, level: "error" };
}

/** Message for a controller command; `done` describes success. */
export function commandResultMessage(
  result: LayoutCommandResult,
  done: string,
  labelFor: (key: AgentKey) => string,
): LayoutMessage {
  const notes = result.notices.map((notice) =>
    noticeText(
      notice.code,
      notice.key === undefined ? undefined : labelFor(notice.key),
    ),
  );
  if (result.ok) {
    return notes.length === 0
      ? info(done)
      : warning([done, ...notes].join("\n"));
  }
  switch (result.reason) {
    case "off":
      return info(LAYOUTS_OFF_MESSAGE);
    case "not-ready":
      return warning("The layout is not ready yet; try again shortly.");
    case "invalid-value":
      return failure("That value is not valid.");
    case "refused":
      return failure(notes.join("\n") || "The layout refused the change.");
    default:
      return assertNever(result.reason);
  }
}

// ---------------------------------------------------------------------------
// Runtime
// ---------------------------------------------------------------------------

export interface LayoutCommandEnv {
  readonly pi: ExtensionAPI;
  readonly scope: SessionScope;
  /** Bound for waiting on the controller after a change. */
  readonly settleMs?: number;
}

function sessionIdOf(scope: SessionScope): string | undefined {
  try {
    const id = scope.sessionManager?.getSessionId?.();
    return typeof id === "string" && id.length > 0 ? id : undefined;
  } catch {
    // A replaced session manager can throw; treat it as no session.
    return undefined;
  }
}

function storageOf(scope: SessionScope): SettingStorageOptions {
  return scope.cwd === undefined ? {} : { cwd: scope.cwd };
}

function readSettings(env: LayoutCommandEnv, owner: string): LayoutSettings {
  return readLayoutSettingsWithStatus(env.pi, {
    ...storageOf(env.scope),
    owner,
  }).settings;
}

async function settle(controller: LayoutController, ms: number): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  await Promise.race([
    controller.whenIdle(),
    new Promise<void>((resolve) => {
      timer = setTimeout(resolve, ms);
      timer.unref?.();
    }),
  ]);
  if (timer !== undefined) clearTimeout(timer);
}

function flagSet(pi: ExtensionAPI): boolean {
  const flag = readFlag(pi, LAYOUT_FLAG);
  return flag !== undefined && flag !== false;
}

function settingKeyFor(kind: "use" | "cap" | "placement"): LayoutSettingKey {
  switch (kind) {
    case "use":
      return LAYOUT_SETTING;
    case "cap":
      return LAYOUT_MAX_VISIBLE_SETTING;
    case "placement":
      return LAYOUT_PLACEMENT_SETTING;
    default:
      return assertNever(kind);
  }
}

/**
 * Write one setting with the settings helper. The helper replaces an
 * unreadable file with an empty one, so a file that does not parse is
 * refused here instead of overwritten.
 */
export function saveLayoutSetting(
  key: LayoutSettingKey,
  value: string,
  scope: LayoutSaveScope,
  storage: SettingStorageOptions,
): { ok: true } | { ok: false; error: string } {
  if (scope === "project" && isGlobalOnlyLayoutValue(key, value)) {
    return { ok: false, error: `${key} is global-only; use --save global.` };
  }
  if (scope === "project" && storage.cwd === undefined) {
    return {
      ok: false,
      error: "This session has no project directory; use --save global.",
    };
  }
  const target: SettingStorageOptions =
    scope === "project"
      ? { ...storage, scope: "local" }
      : { ...storage, scope: "global" };
  const readable = readPersistedSettingScopes(
    scope === "project" ? storage : { ...storage, scope: "global" },
    key,
  ).some((entry) => entry.scope === scope);
  if (!readable) {
    return {
      ok: false,
      error: `The ${scope} settings file is unreadable or malformed; nothing was saved.`,
    };
  }
  try {
    setSetting(SETTINGS_EXTENSION_NAME, key, value, target);
    return { ok: true };
  } catch (error) {
    debugLog("warn", "layout_setting_save_failed", {
      setting: key,
      scope,
      error: error instanceof Error ? error.message : String(error),
    });
    return { ok: false, error: `Could not write the ${scope} settings file.` };
  }
}

/** Notes about values that win over a saved one. */
function shadowNotes(
  env: LayoutCommandEnv,
  key: LayoutSettingKey,
  save: LayoutSaveScope | undefined,
): string[] {
  const notes: string[] = [];
  if (key === LAYOUT_SETTING && flagSet(env.pi)) notes.push(FLAG_SHADOW_NOTE);
  if (save === "global") {
    const project = readPersistedSettingScopes(storageOf(env.scope), key).find(
      (entry) => entry.scope === "project",
    );
    const raw = project?.settings[key];
    if (raw !== undefined && raw !== "") {
      notes.push(
        `Project settings also set ${key}; the project value wins over the saved global value in new sessions.`,
      );
    }
  }
  return notes;
}

function overrideValue(command: SettingCommand): string {
  switch (command.kind) {
    case "use":
      return command.preset;
    case "cap":
      // The settings helper cannot delete a key; an empty value reads as
      // unset in every scope, so `cap default --save` writes "".
      return command.cap === null ? "" : String(command.cap);
    case "placement":
      return command.placement;
    default:
      return assertNever(command);
  }
}

type SettingCommand = Extract<
  ParsedLayoutCommand,
  { kind: "use" | "cap" | "placement" }
>;

function changeText(command: SettingCommand): string {
  switch (command.kind) {
    case "use":
      return command.preset === LAYOUT_OFF
        ? "Layouts turned off for this session."
        : `Layout set to ${command.preset} for this session.`;
    case "cap":
      return command.cap === null
        ? "Cap cleared; the preset's maximum applies."
        : `Cap set to ${command.cap}.`;
    case "placement":
      return `Placement set to ${command.placement}.`;
    default:
      return assertNever(command);
  }
}

/** After `cap default`: the cap and source that now apply. */
function capClearedText(settings: LayoutSettings): string {
  if (settings.maxVisible !== undefined) {
    const source = settings.sources[LAYOUT_MAX_VISIBLE_SETTING];
    return `Cap cleared for this session; ${settings.maxVisible} from ${sourceText(source)} settings applies.`;
  }
  return settings.preset === undefined
    ? "Cap cleared; the preset's maximum applies."
    : `Cap cleared; the preset maximum (${settings.preset.agents.maxVisible}) applies.`;
}

/** Apply a session override without a controller (layouts off or no host). */
function applyOverride(
  owner: string,
  command: SettingCommand,
  env: LayoutCommandEnv,
): LayoutCommandResult {
  const key = settingKeyFor(command.kind);
  if (command.kind === "cap" && command.cap === null) {
    clearRuntimeLayoutOverrides(owner, key);
    return { ok: true, notices: [] };
  }
  const result = setRuntimeLayoutOverride(owner, key, overrideValue(command), {
    ...storageOf(env.scope),
    pi: env.pi,
  });
  if (!result.ok) return { ok: false, reason: "invalid-value", notices: [] };
  return { ok: true, notices: [] };
}

function applyToController(
  controller: LayoutController,
  command: SettingCommand,
): LayoutCommandResult {
  switch (command.kind) {
    case "use":
      return controller.setPreset(command.preset);
    case "cap":
      return controller.setCap(command.cap);
    case "placement":
      return controller.setPlacement(command.placement);
    default:
      return assertNever(command);
  }
}

function unknownPresetMessage(env: LayoutCommandEnv, id: string): string {
  const ids = loadLayoutPresetCatalog(storageOf(env.scope))
    .list()
    .map((entry) => entry.preset.id);
  return `Unknown layout preset "${echo(id)}". Available: ${ids.join(", ")}, off.`;
}

async function runSettingCommand(
  env: LayoutCommandEnv,
  owner: string,
  command: SettingCommand,
): Promise<LayoutMessage> {
  if (
    command.kind === "use" &&
    command.preset !== LAYOUT_OFF &&
    loadLayoutPresetCatalog(storageOf(env.scope)).get(command.preset) ===
      undefined
  ) {
    return failure(unknownPresetMessage(env, command.preset));
  }
  const key = settingKeyFor(command.kind);
  const lines: string[] = [];
  if (command.save !== undefined) {
    const saved = saveLayoutSetting(
      key,
      overrideValue(command),
      command.save,
      storageOf(env.scope),
    );
    if (!saved.ok) return failure(saved.error);
  }
  const turningOn = command.kind === "use" && command.preset !== LAYOUT_OFF;
  const controller = turningOn
    ? await ensureSessionLayoutController(env.scope)
    : getLayoutController(owner);
  const before = new Set(controller?.status().notices ?? []);
  const result =
    controller === undefined
      ? applyOverride(owner, command, env)
      : applyToController(controller, command);
  if (!result.ok) {
    return commandResultMessage(result, "", (key) => key);
  }
  if (controller !== undefined) {
    await settle(controller, env.settleMs ?? LAYOUT_COMMAND_SETTLE_MS);
  }
  if (command.kind === "use") syncLayoutGuidance(env.scope);
  lines.push(
    command.kind === "cap" && command.cap === null
      ? capClearedText(readSettings(env, owner))
      : changeText(command),
  );
  if (command.save !== undefined) {
    lines.push(`Saved to ${command.save} settings.`);
  }
  const notes = shadowNotes(env, key, command.save);
  if (turningOn && controller === undefined) {
    notes.push(
      "No supported multiplexer pane was found for this session; the layout applies to launches in one.",
    );
  }
  if (
    !turningOn &&
    command.kind !== "use" &&
    readSettings(env, owner).preset === undefined
  ) {
    lines.push("It applies when a layout is on.");
  }
  if (controller !== undefined) {
    const labels = labeler(env.scope, controller.status().assignments);
    for (const notice of controller.status().notices) {
      if (before.has(notice)) continue;
      const text = noticeText(
        notice.code,
        notice.key === undefined ? undefined : labels(notice.key),
      );
      if (!notes.includes(text)) notes.push(text);
    }
  }
  const text = [...lines, ...notes].join("\n");
  return notes.length > 0 ? warning(text) : info(text);
}

function labeler(
  scope: SessionScope,
  assignments: readonly LayoutAssignment[],
): (key: AgentKey) => string {
  const candidates = layoutAgentCandidates(scope, assignments);
  return (key) => {
    const found = candidates.find((candidate) => candidate.key === key);
    return agentLabel(found ?? { key });
  };
}

/** The controller for agent commands; never created while layouts are off. */
async function activeController(
  env: LayoutCommandEnv,
  owner: string,
): Promise<LayoutController | undefined> {
  const existing = getLayoutController(owner);
  if (existing !== undefined) return existing;
  if (readSettings(env, owner).preset === undefined) return undefined;
  return ensureSessionLayoutController(env.scope);
}

type AgentCommand = Extract<
  ParsedLayoutCommand,
  { kind: "promote" | "swap" | "pin" | "unpin" | "park" | "restore" | "resume" }
>;

async function runAgentCommand(
  env: LayoutCommandEnv,
  owner: string,
  command: AgentCommand,
): Promise<LayoutMessage> {
  const controller = await activeController(env, owner);
  if (controller === undefined || !controller.status().enabled) {
    return info(LAYOUTS_OFF_MESSAGE);
  }
  const assignments = controller.status().assignments;
  const candidates = layoutAgentCandidates(env.scope, assignments);
  const labels = labeler(env.scope, assignments);
  const resolve = (token: string) => resolveLayoutAgent(token, candidates);
  let result: LayoutCommandResult;
  let done: string;
  switch (command.kind) {
    case "promote":
    case "pin":
    case "unpin":
    case "park": {
      const agent = resolve(command.agent);
      if (!agent.ok) return failure(agent.error);
      const label = agentLabel(agent.agent);
      const key = agent.agent.key;
      if (command.kind === "promote") {
        result =
          command.slot === undefined
            ? controller.promote(key)
            : controller.promote(key, command.slot - 1);
        done =
          command.slot === undefined
            ? `Promoted ${label}.`
            : `Promoted ${label} to slot ${command.slot}.`;
      } else if (command.kind === "pin") {
        result = controller.pin(key);
        done = `Pinned ${label}.`;
      } else if (command.kind === "unpin") {
        result = controller.unpin(key);
        done = `Unpinned ${label}.`;
      } else {
        result = controller.park(key);
        done = `Parked ${label}.`;
      }
      break;
    }
    case "swap": {
      const a = resolve(command.a);
      if (!a.ok) return failure(a.error);
      const b = resolve(command.b);
      if (!b.ok) return failure(b.error);
      if (a.agent.key === b.agent.key) {
        return failure("Swap needs two different agents.");
      }
      result = controller.swap(a.agent.key, b.agent.key);
      done = `Swapped ${agentLabel(a.agent)} and ${agentLabel(b.agent)}.`;
      break;
    }
    case "restore":
      result = controller.restore();
      done = "Restoring the original arrangement.";
      break;
    case "resume":
      result = controller.resume();
      done = "Layout management resumed.";
      break;
    default:
      return assertNever(command);
  }
  if (result.ok) {
    await settle(controller, env.settleMs ?? LAYOUT_COMMAND_SETTLE_MS);
  }
  return commandResultMessage(result, done, labels);
}

function statusSourcesLine(settings: LayoutSettings): string {
  const cap =
    settings.maxVisible === undefined
      ? "preset maximum"
      : `${settings.maxVisible} (${sourceText(settings.sources[LAYOUT_MAX_VISIBLE_SETTING])})`;
  return `Settings: layout ${settings.presetId} (${sourceText(settings.sources[LAYOUT_SETTING])}) · cap ${cap} · placement ${settings.placement} (${sourceText(settings.sources[LAYOUT_PLACEMENT_SETTING])})`;
}

/** The `status` text; reads the settings but never creates a controller. */
export function layoutStatusText(
  env: LayoutCommandEnv,
  owner: string,
): LayoutMessage {
  const read = readLayoutSettingsWithStatus(env.pi, {
    ...storageOf(env.scope),
    owner,
  });
  const settings = read.settings;
  const controller = getLayoutController(owner);
  const status = controller?.status();
  const lines: string[] = [];
  if (status === undefined || !status.enabled) {
    lines.push(
      settings.preset === undefined
        ? `Layout off (${sourceText(settings.sources[LAYOUT_SETTING])}).`
        : `Layout ${settings.presetId}: not started in this session.`,
    );
  } else {
    lines.push(layoutSummaryLine(status));
  }
  lines.push(statusSourcesLine(settings));
  if (status?.shadowedBy === "flag") {
    lines.push(
      `--${LAYOUT_FLAG} sets the layout for this run; the session override is stored but not used.`,
    );
  }
  if (status?.enabled === true) {
    const labels = labeler(env.scope, status.assignments);
    const agents = status.assignments.filter(
      (entry) => entry.status.state !== "closed",
    );
    if (agents.length > 0) lines.push("Agents:");
    for (const entry of agents.slice(0, MAX_STATUS_AGENTS)) {
      lines.push(`  ${layoutBadges(entry).join(" ")} ${labels(entry.key)}`);
    }
    if (agents.length > MAX_STATUS_AGENTS) {
      lines.push(`  … ${agents.length - MAX_STATUS_AGENTS} more`);
    }
    if (status.suspendedUntil !== undefined) {
      lines.push(noticeText("suspended"));
    }
    for (const text of recentNoticeTexts(status, labels)) {
      lines.push(`Notice: ${text}`);
    }
  } else if (settings.preset === undefined) {
    lines.push(`Turn one on with /${LAYOUT_COMMAND_NAME} use <preset>.`);
  }
  return info(lines.join("\n"));
}

function presetsText(env: LayoutCommandEnv, owner: string): LayoutMessage {
  const active = readSettings(env, owner).presetId;
  const lines = loadLayoutPresetCatalog(storageOf(env.scope))
    .list()
    .map(({ preset, source }) => {
      const marker = preset.id === active ? "*" : " ";
      return `${marker} ${preset.id} (${source}) · ${echo(preset.label)} · max ${preset.agents.maxVisible}`;
    });
  return info(["Layout presets:", ...lines].join("\n"));
}

function reloadPresets(env: LayoutCommandEnv, owner: string): LayoutMessage {
  const problems: string[] = [];
  const catalog = loadLayoutPresetCatalog(storageOf(env.scope), (message) =>
    problems.push(message),
  );
  getLayoutController(owner)?.requestReconcile();
  const count = catalog.list().length;
  const text = [`Loaded ${count} layout presets.`, ...problems].join("\n");
  return problems.length > 0 ? warning(text) : info(text);
}

/** Run one parsed command and describe the outcome. */
export async function runLayoutCommand(
  env: LayoutCommandEnv,
  command: ParsedLayoutCommand,
): Promise<LayoutMessage> {
  const owner = sessionIdOf(env.scope);
  if (owner === undefined) {
    return failure("Layout commands need an active Pi session.");
  }
  switch (command.kind) {
    case "status":
      return layoutStatusText(env, owner);
    case "presets":
      return presetsText(env, owner);
    case "reload-presets":
      return reloadPresets(env, owner);
    case "use":
    case "cap":
    case "placement":
      return runSettingCommand(env, owner, command);
    case "promote":
    case "swap":
    case "pin":
    case "unpin":
    case "park":
    case "restore":
    case "resume":
      return runAgentCommand(env, owner, command);
    default:
      return assertNever(command);
  }
}

// ---------------------------------------------------------------------------
// Supervisor overlay
// ---------------------------------------------------------------------------

/** Notices older than this stay out of the overlay status line. */
export const SUPERVISOR_NOTICE_WINDOW_MS = 60_000;

export interface SupervisorLayout {
  readonly controls: SupervisorLayoutControls;
  /** Re-read the controller status; call off the render path. */
  refresh(): void;
  /** Footer lines; empty while layouts are off. */
  statusLines(now?: number): string[];
}

/** How long one status read serves the overlay and completions. */
export const LAYOUT_STATUS_CACHE_MS = 1_000;

const statusCache = new WeakMap<
  LayoutController,
  { readonly status: LayoutControllerStatus; readonly at: number }
>();

/**
 * The controller's status, read at most once per refresh tick. While the
 * controller's last settings read found layouts off it answers undefined
 * without reading anything; the controller re-reads the settings itself on
 * every poller tick, so turning a layout on is noticed within one tick.
 */
export function cachedLayoutStatus(
  controller: LayoutController | undefined,
  force = false,
  now = Date.now(),
): LayoutControllerStatus | undefined {
  if (controller === undefined || !controller.settingsEnabled) return undefined;
  const cached = statusCache.get(controller);
  if (
    !force &&
    cached !== undefined &&
    now - cached.at < LAYOUT_STATUS_CACHE_MS
  ) {
    return cached.status;
  }
  const status = controller.status();
  statusCache.set(controller, { status, at: now });
  return status;
}

/**
 * The layout agent a supervisor row stands for. In-process jobs and
 * workflows have no pane, so their rows map to their viewer's key; an
 * interactive row maps to its artifact viewer while one is open.
 */
function supervisorItemAgent(
  item: AsyncSupervisorItem,
  owner: string | undefined,
): LayoutAgentCandidate {
  switch (item.kind) {
    case "in-process":
      return { key: viewerKey("in-process", item.job.id) };
    case "workflow":
      return { key: viewerKey("workflow", item.job.id), name: item.job.name };
    case undefined:
    case "interactive": {
      const viewer = viewerKey("artifact", item.state.id);
      return {
        key:
          owner !== undefined && hasViewer(owner, viewer)
            ? viewer
            : item.state.id,
        name: item.state.name,
      };
    }
    default:
      return assertNever(item);
  }
}

/**
 * What `p` opens a viewer of when the row is not in the layout: in-process
 * jobs and workflows, this session's process-backed workflow agents, and
 * descendants that are not registry entries. Standalone agents never get
 * one; they are live panes.
 */
function supervisorViewerTarget(
  item: AsyncSupervisorItem,
  scope: SessionScope | undefined,
): ViewerTarget | undefined {
  switch (item.kind) {
    case "in-process":
      return { kind: "in-process", jobId: item.job.id };
    case "workflow":
      return { kind: "workflow", workflowId: item.job.id };
    case undefined:
    case "interactive": {
      const state = item.state;
      const registered = scope?.interactiveStates.has(state.id) === true;
      if (registered && state.completionOwner !== "workflow") return undefined;
      if (typeof state.artifactDir !== "string") return undefined;
      return {
        kind: "artifact",
        agentId: state.id,
        artifactDir: state.artifactDir,
        name: state.name,
        ...(registered ? { workflowAgent: true } : {}),
      };
    }
    default:
      return assertNever(item);
  }
}

function supervisorItemLabel(item: AsyncSupervisorItem): string {
  switch (item.kind) {
    case "in-process":
      return `job ${echo(item.job.id.slice(0, 8))}`;
    case "workflow":
      return `workflow ${echo(item.job.name)}`;
    case undefined:
    case "interactive":
      return agentLabel({ key: item.state.id, name: item.state.name });
    default:
      return assertNever(item);
  }
}

/** The answer to `p` on a row that opened (or tried to open) a viewer. */
export function viewerOpenMessage(
  opened: OpenViewerResult,
  label: string,
  target: ViewerTarget,
  status: AgentStatus | undefined,
): LayoutMessage {
  if (opened.ok) {
    if (opened.existing) return info(`A viewer for ${label} is already open.`);
    return status?.state === "visible"
      ? info(`Opened a viewer for ${label} in slot ${status.slot + 1}.`)
      : info(
          `Opened a viewer for ${label}; it is parked until a slot frees. Press p again to show it.`,
        );
  }
  switch (opened.reason) {
    case "viewers-off":
      return info(
        `Viewers are off. Set layout-viewers to ${
          target.kind === "artifact" ? "all" : "in-process or all"
        } in the global settings to open one.`,
      );
    case "layout-off":
      return info(LAYOUTS_OFF_MESSAGE);
    case "not-found":
      return info(`${label} has nothing to view.`);
    case "limit":
      return info(
        `At most ${MAX_VIEWERS_PER_OWNER} viewers can be open; close one first.`,
      );
    case "unsupported":
      return warning("This multiplexer host cannot open viewer panes.");
    case "invalid":
    case "no-session":
    case "failed":
      return warning(`The viewer for ${label} could not be opened.`);
    default:
      return assertNever(opened.reason);
  }
}

function result(message: LayoutMessage): SupervisorLayoutResult {
  return { text: message.text, level: message.level };
}

/** The state one supervisor overlay's layout controls share. */
interface SupervisorLayoutState {
  readonly scope: SessionScope | undefined;
  readonly sessionId: string | undefined;
  readonly settleMs: number;
  snapshot: LayoutControllerStatus | undefined;
}

function supervisorController(
  state: SupervisorLayoutState,
): LayoutController | undefined {
  return state.sessionId === undefined
    ? undefined
    : getLayoutController(state.sessionId);
}

function refreshSupervisorSnapshot(
  state: SupervisorLayoutState,
  force: boolean,
): void {
  try {
    const status = cachedLayoutStatus(supervisorController(state), force);
    state.snapshot = status?.enabled === true ? status : undefined;
  } catch (error) {
    debugLog("warn", "layout_supervisor_status_failed", {
      error: error instanceof Error ? error.message : String(error),
    });
    state.snapshot = undefined;
  }
}

function supervisorLabelFor(
  state: SupervisorLayoutState,
): (key: AgentKey) => string {
  return (key) => {
    const name = state.scope?.interactiveStates.get(key)?.name;
    const viewerName =
      state.sessionId === undefined
        ? undefined
        : viewerSourceName(state.sessionId, key);
    return agentLabel({
      key,
      ...(name === undefined ? {} : { name }),
      ...(viewerName === undefined ? {} : { viewerName }),
    });
  };
}

async function actOnSupervisorLayout(
  state: SupervisorLayoutState,
  action: SupervisorLayoutAction,
): Promise<SupervisorLayoutResult> {
  const { scope, sessionId } = state;
  const active = supervisorController(state);
  if (active === undefined || !active.settingsEnabled) {
    return result(info(LAYOUTS_OFF_MESSAGE));
  }
  if (action.kind === "promote" && sessionId !== undefined) {
    const opened = await openSupervisorViewer(
      state,
      active,
      sessionId,
      action.item,
    );
    if (opened !== undefined) return result(opened);
  }
  const labelFor = supervisorLabelFor(state);
  const outcome = runSupervisorAction(active, action, labelFor, {
    pi: scope?.pi,
    storage: scope === undefined ? {} : storageOf(scope),
    owner: sessionId,
  });
  if (outcome.result.ok) await settle(active, state.settleMs);
  refreshSupervisorSnapshot(state, true);
  return result(
    outcome.message ??
      commandResultMessage(outcome.result, outcome.done, labelFor),
  );
}

/**
 * `p` on a row that is not in the layout opens its viewer, when it can have
 * one; undefined leaves the row to the ordinary promote.
 */
async function openSupervisorViewer(
  state: SupervisorLayoutState,
  active: LayoutController,
  owner: string,
  item: AsyncSupervisorItem,
): Promise<LayoutMessage | undefined> {
  const key = supervisorItemAgent(item, owner).key;
  const inLayout = active
    .status()
    .assignments.some((entry) => entry.key === key);
  const target = inLayout
    ? undefined
    : supervisorViewerTarget(item, state.scope);
  if (target === undefined) return undefined;
  const opened = await openViewer(owner, target);
  if (opened.ok) await settle(active, state.settleMs);
  refreshSupervisorSnapshot(state, true);
  const status = opened.ok
    ? state.snapshot?.assignments.find((entry) => entry.key === opened.id)
        ?.status
    : undefined;
  return viewerOpenMessage(opened, supervisorItemLabel(item), target, status);
}

function supervisorLayoutLines(
  state: SupervisorLayoutState,
  now: number,
): string[] {
  const { snapshot } = state;
  if (snapshot === undefined) return [];
  const lines = [layoutSummaryLine(snapshot)];
  const notices = recentNoticeTexts(
    snapshot,
    supervisorLabelFor(state),
    now - SUPERVISOR_NOTICE_WINDOW_MS,
  );
  if (notices.length > 0) lines.push(`Layout notice: ${notices.join(" ")}`);
  return lines;
}

/**
 * Layout controls for one supervisor overlay. The controller status is
 * snapshotted by `refresh`, so rendering never reads settings files; with
 * layouts off the snapshot is empty and the overlay shows nothing extra.
 */
export function createSupervisorLayout(
  scope: SessionScope | undefined,
  sessionId: string | undefined,
  settleMs = LAYOUT_COMMAND_SETTLE_MS,
): SupervisorLayout {
  const state: SupervisorLayoutState = {
    scope,
    sessionId,
    settleMs,
    snapshot: undefined,
  };
  refreshSupervisorSnapshot(state, true);
  return {
    controls: {
      active: () => state.snapshot !== undefined,
      badges: (item) => {
        const key = supervisorItemAgent(item, sessionId).key;
        const assignment = state.snapshot?.assignments.find(
          (entry) => entry.key === key,
        );
        return assignment === undefined ? [] : layoutBadges(assignment);
      },
      act: (action) => actOnSupervisorLayout(state, action),
    },
    refresh: () => refreshSupervisorSnapshot(state, false),
    statusLines: (now = Date.now()) => supervisorLayoutLines(state, now),
  };
}

interface SupervisorActionContext {
  readonly pi: ExtensionAPI | undefined;
  readonly storage: SettingStorageOptions;
  readonly owner: string | undefined;
}

interface SupervisorOutcome {
  readonly result: LayoutCommandResult;
  readonly done: string;
  /** Replaces the result message, for answers that need no controller call. */
  readonly message?: LayoutMessage;
}

const NO_CHANGE: LayoutCommandResult = {
  ok: false,
  reason: "refused",
  notices: [],
};

function runSupervisorAction(
  controller: LayoutController,
  action: SupervisorLayoutAction,
  labelFor: (key: AgentKey) => string,
  context: SupervisorActionContext,
): SupervisorOutcome {
  const status = controller.status();
  const assignment = (key: AgentKey) =>
    status.assignments.find((entry) => entry.key === key);
  const notInLayout = (key: AgentKey): SupervisorOutcome => ({
    result: NO_CHANGE,
    done: "",
    message: info(noticeText("unknown-agent", labelFor(key))),
  });
  switch (action.kind) {
    case "promote":
    case "park":
    case "toggle-pin": {
      const key = supervisorItemAgent(action.item, context.owner).key;
      const entry = assignment(key);
      if (entry === undefined) return notInLayout(key);
      const label = labelFor(key);
      if (action.kind === "promote") {
        return { result: controller.promote(key), done: `Promoted ${label}.` };
      }
      if (action.kind === "park") {
        return { result: controller.park(key), done: `Parked ${label}.` };
      }
      const pinned = "pinned" in entry.status && entry.status.pinned;
      return pinned
        ? { result: controller.unpin(key), done: `Unpinned ${label}.` }
        : { result: controller.pin(key), done: `Pinned ${label}.` };
    }
    case "swap": {
      const a = supervisorItemAgent(action.a, context.owner).key;
      const b = supervisorItemAgent(action.b, context.owner).key;
      if (assignment(a) === undefined) return notInLayout(a);
      if (assignment(b) === undefined) return notInLayout(b);
      return {
        result: controller.swap(a, b),
        done: `Swapped ${labelFor(a)} and ${labelFor(b)}.`,
      };
    }
    case "cycle-preset": {
      const ids = loadLayoutPresetCatalog(context.storage)
        .list()
        .map((entry) => entry.preset.id);
      const next = ids[(ids.indexOf(status.presetId) + 1) % ids.length];
      if (next === undefined) {
        return { result: NO_CHANGE, done: "", message: info("No presets.") };
      }
      const changed = controller.setPreset(next);
      const done = `Layout set to ${next}.`;
      return changed.ok && changed.shadowedBy === "flag"
        ? {
            result: changed,
            done,
            message: warning(`${done}\n${FLAG_SHADOW_NOTE}`),
          }
        : { result: changed, done };
    }
    case "cap":
      return capAction(controller, status, action.delta, context);
    default:
      return assertNever(action);
  }
}

/**
 * +/- in the overlay. The effective cap is already bounded by the preset's
 * maximum and by how many cells fit the host; raising past either would
 * change a setting without changing the layout, so it is refused.
 */
function capAction(
  controller: LayoutController,
  status: LayoutControllerStatus,
  delta: 1 | -1,
  context: SupervisorActionContext,
): SupervisorOutcome {
  const refuse = (text: string): SupervisorOutcome => ({
    result: NO_CHANGE,
    done: "",
    message: info(text),
  });
  const current = status.cap;
  if (current === undefined) {
    return refuse("The cap is not known until the layout starts.");
  }
  if (delta < 0) {
    if (current <= 1) return refuse("Cap is already 1.");
    return {
      result: controller.setCap(current - 1),
      done: `Cap set to ${current - 1}.`,
    };
  }
  const settings =
    context.pi === undefined
      ? undefined
      : readLayoutSettingsWithStatus(context.pi, {
          ...context.storage,
          ...(context.owner === undefined ? {} : { owner: context.owner }),
        }).settings;
  const presetMax = settings?.preset?.agents.maxVisible ?? MAX_VISIBLE_LIMIT;
  if (current >= presetMax) {
    return refuse(`Cap is already at the preset maximum (${presetMax}).`);
  }
  const setting = settings?.maxVisible ?? presetMax;
  if (current < setting) {
    return refuse(
      `Cap is already at the most panes that fit the host (${current}).`,
    );
  }
  return {
    result: controller.setCap(current + 1),
    done: `Cap set to ${current + 1}.`,
  };
}

// ---------------------------------------------------------------------------
// Completions
// ---------------------------------------------------------------------------

function item(value: string, label: string, description?: string) {
  return description === undefined
    ? { value, label }
    : { value, label, description };
}

function completeFrom(
  head: string,
  partial: string,
  options: readonly { label: string; description?: string }[],
): AutocompleteItem[] {
  return options
    .filter((option) => option.label.startsWith(partial))
    .map((option) =>
      item(`${head}${option.label}`, option.label, option.description),
    );
}

/** Names offered as completions: one token with nothing unsafe to paste. */
const UNSAFE_COMPLETION = new RegExp(`[\\s"]|${UNSAFE_TEXT.source}`, "u");

function agentOptions(scope: SessionScope): { label: string }[] {
  const owner = sessionIdOf(scope);
  const assignments =
    cachedLayoutStatus(getLayoutController(owner))?.assignments ?? [];
  return layoutAgentCandidates(scope, assignments).flatMap((candidate) => {
    // Viewer keys are not hex ids; they are offered whole.
    const prefix = candidate.key.slice(0, 8);
    const labels = [ID_PREFIX.test(prefix) ? prefix : candidate.key];
    if (
      candidate.name !== undefined &&
      !UNSAFE_COMPLETION.test(candidate.name)
    ) {
      labels.unshift(candidate.name);
    }
    return labels.map((label) => ({ label }));
  });
}

function settingValueOptions(
  name: "use" | "cap" | "placement",
  scope: SessionScope,
): { label: string; description?: string }[] {
  switch (name) {
    case "use":
      return [
        ...loadLayoutPresetCatalog(storageOf(scope))
          .list()
          .map(({ preset }) => ({
            label: preset.id,
            description: echo(preset.label),
          })),
        { label: LAYOUT_OFF, description: "Turn layouts off" },
      ];
    case "cap":
      return [
        ...Array.from({ length: MAX_VISIBLE_LIMIT }, (_, index) => ({
          label: String(index + 1),
        })),
        { label: CAP_DEFAULT, description: "Use the preset's maximum" },
      ];
    case "placement":
      return LAYOUT_PLACEMENT_VALUES.map((label) => ({ label }));
    default:
      return assertNever(name);
  }
}

/**
 * Argument completions. Pi replaces the whole argument text with the chosen
 * value, so each value repeats the tokens before the one being completed.
 */
export function layoutCommandCompletions(
  prefix: string,
  scope: SessionScope,
): AutocompleteItem[] | null {
  // Raw tokens keep their quotes, so the rebuilt head matches what was typed.
  const raw = [...prefix.matchAll(/"[^"]*"?|\S+/gu)].map((match) => match[0]);
  const last = raw.at(-1);
  const openQuote =
    last !== undefined &&
    last.startsWith('"') &&
    (last.length === 1 || !last.endsWith('"'));
  const partial =
    last !== undefined && (openQuote || !/\s$/u.test(prefix))
      ? (raw.pop() ?? "")
      : "";
  const head = raw.length === 0 ? "" : `${raw.join(" ")} `;
  const [name, ...rest] = raw.map((token) =>
    token.length >= 2 && token.startsWith('"') && token.endsWith('"')
      ? token.slice(1, -1)
      : token,
  );
  let options: readonly { label: string; description?: string }[];
  if (name === undefined) {
    options = LAYOUT_SUBCOMMANDS.map((label) => ({
      label,
      description: SUBCOMMAND_HELP[label],
    }));
  } else if (name === "use" || name === "cap" || name === "placement") {
    if (rest.length === 0) options = settingValueOptions(name, scope);
    else if (rest.length === 1) options = [{ label: "--save" }];
    else if (rest.length === 2 && rest[1] === "--save") {
      options = [{ label: "global" }, { label: "project" }];
    } else options = [];
  } else if (
    (name === "promote" && rest.length === 0) ||
    (name === "swap" && rest.length < 2) ||
    ((name === "pin" || name === "unpin" || name === "park") &&
      rest.length === 0)
  ) {
    options = agentOptions(scope);
  } else {
    options = [];
  }
  const items = completeFrom(head, partial, options);
  return items.length === 0 ? null : items;
}

// ---------------------------------------------------------------------------
// Registration
// ---------------------------------------------------------------------------

/** Register `/subagent-layout` for a root session. No LLM tool exists. */
export function registerLayoutCommand(
  pi: ExtensionAPI,
  scope: SessionScope,
): void {
  if (typeof pi.registerCommand !== "function") return;
  registerCommandWithTelemetry(pi, LAYOUT_COMMAND_NAME, {
    description:
      "Show or change the sub-agent layout: status, presets, use, cap, placement, promote, swap, pin, park, restore, resume",
    getArgumentCompletions: (prefix) => {
      try {
        return layoutCommandCompletions(prefix, scope);
      } catch (error) {
        debugLog("warn", "layout_completion_failed", {
          error: error instanceof Error ? error.message : String(error),
        });
        return null;
      }
    },
    handler: async (args: string, ctx: ExtensionCommandContext) => {
      const parsed = parseLayoutCommand(args);
      const message = parsed.ok
        ? await runLayoutCommand({ pi, scope }, parsed.command)
        : failure(parsed.error);
      ctx.ui.notify(message.text, message.level);
    },
  });
}
