/**
 * Backend-agnostic layout engine. `reduce` is a pure, deterministic state
 * machine: time is injected, nothing here performs I/O, and the result is a
 * desired layout that the reconciler turns into adapter operations.
 */

import { assertNever } from "./assert-never";
import {
  MAX_VISIBLE_LIMIT,
  fitCount,
  validHostSize,
  type HostSize,
  type LayoutPreset,
} from "./layout-presets";

// ---------------------------------------------------------------------------
// Agents
// ---------------------------------------------------------------------------

export type AgentKey = string;

/**
 * `standalone` and `workflow-agent` are live panes; viewer kinds are
 * controller-owned read-only panes; `descendant` panes belong to managed
 * children and are classified only so they are never mistaken for user panes.
 */
export type AgentKind =
  | "standalone"
  | "workflow-agent"
  | "in-process-viewer"
  | "workflow-viewer"
  | "artifact-viewer"
  | "descendant";

export type AgentClass = "live" | "viewer" | "descendant";
export type AgentActivity = "running" | "idle" | "exited";
/** Launch-time request: `hidden` is promotable only by the user. */
export type VisibilityRequest = "auto" | "visible" | "hidden";

export function agentClass(kind: AgentKind): AgentClass {
  switch (kind) {
    case "standalone":
    case "workflow-agent":
      return "live";
    case "in-process-viewer":
    case "workflow-viewer":
    case "artifact-viewer":
      return "viewer";
    case "descendant":
      return "descendant";
    default:
      return assertNever(kind);
  }
}

/** Controller-derived view of one agent, as reported in `spawned`. */
export interface AgentView {
  readonly key: AgentKey;
  readonly kind: AgentKind;
  readonly activity: AgentActivity;
  readonly visibility: VisibilityRequest;
  readonly paneId?: string;
}

export type Direction = "right" | "down" | "left" | "up";

/**
 * Creation placement. `split-focused` is for backends that can only split
 * their focused pane; `default` means the backend cannot honour any hint
 * and creates the pane wherever it normally would.
 */
export type Placement =
  | {
      readonly kind: "split";
      readonly anchorPaneId: string;
      readonly direction: Direction;
      readonly sizePercent?: number;
    }
  | {
      readonly kind: "split-focused";
      readonly direction: Direction;
      readonly sizePercent?: number;
    }
  | { readonly kind: "hidden" }
  | { readonly kind: "default" };

export type AgentPhase = "visible" | "parked" | "userParked";

export interface AgentEntry {
  readonly key: AgentKey;
  readonly kind: AgentKind;
  readonly seq: number;
  /** Absent while the agent is reserved (launch has not bound a pane). */
  readonly paneId?: string;
  readonly activity: AgentActivity;
  readonly prevActivity: AgentActivity;
  readonly activityAt: number;
  readonly visibility: VisibilityRequest;
  readonly phase: AgentPhase;
  readonly visibleSince?: number;
  readonly pinned: boolean;
  readonly userPromoted: boolean;
  /** Last time a user command or drag showed this agent; counts as work. */
  readonly userShownAt?: number;
  /** Creation placement handed out at reservation time. */
  readonly reservation?: Placement;
}

export type AgentStatus =
  | {
      readonly state: "reserved";
      readonly slot: number | null;
      readonly pinned: boolean;
    }
  | {
      readonly state: "visible";
      readonly slot: number;
      readonly pinned: boolean;
    }
  | { readonly state: "parked"; readonly pinned: boolean }
  | { readonly state: "userParked" }
  | { readonly state: "closed" };

// ---------------------------------------------------------------------------
// Configuration, capabilities, and operations
// ---------------------------------------------------------------------------

export type PlacementOrder = "newest" | "oldest";
export type RestorePolicy = "on-idle" | "on-close" | "never";
export type FocusPolicy = "keep" | "follow";
export type WorkflowAgentMode = "off" | "live" | "viewer";

export interface LayoutPolicy {
  readonly placement: PlacementOrder;
  readonly restore: RestorePolicy;
  readonly focus: FocusPolicy;
  readonly settledDemotion: boolean;
}

export interface LayoutConfig extends LayoutPolicy {
  readonly preset: LayoutPreset;
  /** Visible-agent cap setting; the preset's maxVisible when absent. */
  readonly cap?: number;
  readonly workflowAgents: WorkflowAgentMode;
  /** Backend name used to pick the preset's opaque native hint. */
  readonly backend?: string;
}

/** Session-scoped runtime overrides applied on top of `LayoutConfig`. */
export interface LayoutOverrides {
  readonly preset?: LayoutPreset;
  readonly cap?: number;
  readonly placement?: PlacementOrder;
  readonly restore?: RestorePolicy;
  readonly focus?: FocusPolicy;
  readonly settledDemotion?: boolean;
}

export interface LayoutCapabilities {
  readonly placement: "anchor" | "focused" | "none";
  readonly directions: readonly Direction[];
  readonly placementSize: boolean;
  readonly hiddenCreate: boolean;
  readonly observe: "geometry" | "membership" | "none";
  readonly park: boolean;
  readonly unpark: boolean;
  readonly swap: boolean;
  readonly resize: boolean;
  readonly zoom: boolean;
  readonly focus: boolean;
  readonly applyGeometry: boolean;
  readonly nativeLayouts: readonly string[];
  readonly stack: boolean;
  readonly atomicBatch: boolean;
  readonly conditionalApply: boolean;
  readonly focusNeutral: boolean;
  readonly restore: "exact" | "structural" | "none";
}

export const NO_LAYOUT_CAPABILITIES: LayoutCapabilities = Object.freeze({
  placement: "none",
  directions: Object.freeze([]),
  placementSize: false,
  hiddenCreate: false,
  observe: "none",
  park: false,
  unpark: false,
  swap: false,
  resize: false,
  zoom: false,
  focus: false,
  applyGeometry: false,
  nativeLayouts: Object.freeze([]),
  stack: false,
  atomicBatch: false,
  conditionalApply: false,
  focusNeutral: false,
  restore: "none",
});

/**
 * A pane's rectangle relative to the managed region's top-left corner, in
 * the normalized coordinates of `HostSize`: separators are removed by
 * folding each into the pane to its left or above, so cells tile exactly.
 */
export interface PaneCell {
  readonly paneId: string;
  readonly x: number;
  readonly y: number;
  readonly cols: number;
  readonly rows: number;
}

export type LayoutOp =
  | { readonly kind: "park"; readonly paneId: string }
  | {
      readonly kind: "unpark";
      readonly paneId: string;
      readonly anchorPaneId: string;
      readonly direction: Direction;
    }
  | { readonly kind: "swap"; readonly a: string; readonly b: string }
  | {
      readonly kind: "resize";
      readonly paneId: string;
      readonly cols: number;
      readonly rows: number;
    }
  | { readonly kind: "geometry"; readonly cells: readonly PaneCell[] }
  | { readonly kind: "native"; readonly name: string }
  | { readonly kind: "zoom"; readonly paneId: string; readonly on: boolean }
  | { readonly kind: "focus"; readonly paneId: string }
  | { readonly kind: "restore" };

// ---------------------------------------------------------------------------
// State, events, and desired layout
// ---------------------------------------------------------------------------

export type HostMode =
  | "idle"
  | "active"
  | "manual-geometry"
  | "manual"
  | "restoring"
  | "suspended";

type ResumableMode = "active" | "manual-geometry" | "manual" | "restoring";

export interface CommandRequest {
  readonly key: AgentKey;
  readonly seq: number;
}

export interface LayoutState {
  readonly mode: HostMode;
  readonly hostPaneId: string;
  readonly hostSize: HostSize;
  /** Ordered by spawn sequence. */
  readonly agents: readonly AgentEntry[];
  /** Visible (and reserved-visible) agents in slot order. */
  readonly slots: readonly AgentKey[];
  readonly overrides: LayoutOverrides;
  readonly engagedPaneId?: string;
  /** The host window is zoomed; new panes are created hidden meanwhile. */
  readonly hostZoomed?: true;
  readonly nextSeq: number;
  readonly commandSeq: number;
  readonly failures: number;
  readonly suspendedUntil?: number;
  /**
   * Mode to return to: after suspension, or `manual` while an idle host still
   * holds agents the user arranged, so new work cannot undo their edits.
   */
  readonly resumeMode?: ResumableMode;
  readonly focusRequest?: CommandRequest;
  readonly zoomRequest?: CommandRequest;
  /** The current restore was an explicit command, so its parks are the user's. */
  readonly userRestore?: true;
}

export type DriftKind = "geometry" | "structural";

export type LayoutEvent =
  | { readonly type: "spawned"; readonly agent: AgentView }
  | {
      readonly type: "reservationBound";
      readonly key: AgentKey;
      readonly paneId: string;
    }
  | { readonly type: "reservationReleased"; readonly key: AgentKey }
  | {
      readonly type: "statusChanged";
      readonly key: AgentKey;
      readonly activity: AgentActivity;
    }
  | { readonly type: "closed"; readonly key: AgentKey }
  | {
      readonly type: "userPromote";
      readonly key: AgentKey;
      readonly slot?: number;
    }
  | { readonly type: "userSwap"; readonly a: AgentKey; readonly b: AgentKey }
  | {
      readonly type: "userPin";
      readonly key: AgentKey;
      readonly pinned: boolean;
    }
  | { readonly type: "userPark"; readonly key: AgentKey }
  | { readonly type: "userRestore" }
  | { readonly type: "setPreset"; readonly preset: LayoutPreset }
  | { readonly type: "setCap"; readonly cap: number | null }
  | { readonly type: "setPolicy"; readonly policy: Partial<LayoutPolicy> }
  | { readonly type: "observedDrift"; readonly drift: DriftKind }
  | {
      readonly type: "paneMovedByUser";
      readonly key: AgentKey;
      readonly direction: "in" | "out";
    }
  | { readonly type: "engagedChanged"; readonly paneId?: string }
  | { readonly type: "zoomChanged"; readonly zoomed: boolean }
  | { readonly type: "hostResized"; readonly size: HostSize }
  | { readonly type: "workEnded" }
  | { readonly type: "tick" }
  | { readonly type: "applyResult"; readonly ok: boolean }
  | { readonly type: "restoreCompleted" }
  | { readonly type: "resume" };

export type LayoutNoticeCode =
  | "unknown-agent"
  | "pin-limit"
  | "pins-dropped"
  | "promote-refused"
  | "unpark-unavailable"
  | "restore-skipped-manual"
  | "invalid-cap"
  | "invalid-policy"
  | "hidden-manual"
  | "invalid-host-size"
  | "suspended";

export interface LayoutNotice {
  readonly code: LayoutNoticeCode;
  readonly key?: AgentKey;
}

export interface DesiredAgent {
  readonly key: AgentKey;
  readonly kind: AgentKind;
  readonly paneId?: string;
}

export interface DesiredParked extends DesiredAgent {
  /** `user` parks are explicit commands; the engaged guard may defer `auto`. */
  readonly cause: "auto" | "user";
}

export interface DesiredReservation {
  readonly key: AgentKey;
  readonly placement: Placement;
}

export interface PaneRequest {
  readonly paneId: string;
  readonly seq: number;
}

export interface DesiredLayout {
  readonly mode: HostMode;
  readonly preset: LayoutPreset;
  readonly hostPaneId: string;
  readonly hostSize: HostSize;
  readonly cap: number;
  readonly slots: readonly DesiredAgent[];
  readonly parked: readonly DesiredParked[];
  readonly ignoredPanes: readonly string[];
  readonly reservations: readonly DesiredReservation[];
  readonly allowMembership: boolean;
  readonly allowOrder: boolean;
  readonly allowGeometry: boolean;
  readonly restore: boolean;
  readonly native?: string;
  readonly focus?: PaneRequest;
  /** Explicit request to zoom this pane (presets with `zoomPromoted`). */
  readonly zoom?: PaneRequest;
  /** Earliest time a `tick` could change the outcome. */
  readonly wakeAt?: number;
  readonly notices: readonly LayoutNotice[];
}

export interface ReduceResult {
  readonly state: LayoutState;
  readonly desired: DesiredLayout;
}

export const LAYOUT_TIMING = Object.freeze({
  minVisibleMs: 5_000,
  debounceMs: 200,
  workEndedIdleMs: 60_000,
  suspendAfterFailures: 3,
  initialBackoffMs: 1_000,
  maxBackoffMs: 60_000,
});

export function initialLayoutState(host: {
  readonly hostPaneId: string;
  readonly hostSize: HostSize;
}): LayoutState {
  return {
    mode: "idle",
    hostPaneId: host.hostPaneId,
    hostSize: host.hostSize,
    agents: [],
    slots: [],
    overrides: {},
    nextSeq: 0,
    commandSeq: 0,
    failures: 0,
  };
}

// ---------------------------------------------------------------------------
// Policy helpers
// ---------------------------------------------------------------------------

interface Ctx {
  readonly base: LayoutConfig;
  readonly caps: LayoutCapabilities;
  readonly now: number;
  readonly notices: LayoutNotice[];
}

export function effectiveConfig(
  state: LayoutState,
  config: LayoutConfig,
): LayoutConfig {
  return { ...config, ...state.overrides };
}

/** min(setting or preset.maxVisible, preset.maxVisible, cells that fit). */
export function effectiveCap(state: LayoutState, config: LayoutConfig): number {
  const effective = effectiveConfig(state, config);
  const preset = effective.preset;
  const setting = isValidCap(effective.cap)
    ? effective.cap
    : preset.agents.maxVisible;
  return Math.max(
    0,
    Math.min(
      setting,
      preset.agents.maxVisible,
      fitCount(preset, state.hostSize),
    ),
  );
}

function isValidCap(cap: number | undefined): cap is number {
  return (
    cap !== undefined &&
    Number.isInteger(cap) &&
    cap >= 1 &&
    cap <= MAX_VISIBLE_LIMIT
  );
}

function find(state: LayoutState, key: AgentKey): AgentEntry | undefined {
  return state.agents.find((entry) => entry.key === key);
}

function isManaged(entry: AgentEntry): boolean {
  return entry.kind !== "descendant";
}

/** Explicit user promotion overrides the workflow-agent setting. */
function isEligible(entry: AgentEntry, config: LayoutConfig): boolean {
  if (entry.kind === "descendant") return false;
  if (entry.kind !== "workflow-agent" || entry.userPromoted) return true;
  return config.workflowAgents === "live";
}

export function effectiveActivity(
  entry: AgentEntry,
  now: number,
): AgentActivity {
  return now - entry.activityAt >= LAYOUT_TIMING.debounceMs
    ? entry.activity
    : entry.prevActivity;
}

function isEngagedEntry(state: LayoutState, entry: AgentEntry): boolean {
  return entry.paneId !== undefined && entry.paneId === state.engagedPaneId;
}

/** Lower is stronger. Workflow agents rank below every standalone agent. */
function priorityClass(
  state: LayoutState,
  entry: AgentEntry,
  config: LayoutConfig,
  now: number,
): number {
  if (entry.pinned) return 0;
  if (isEngagedEntry(state, entry)) return 1;
  if (entry.userPromoted) return 2;
  if (entry.visibility === "visible") return 3;
  if (agentClass(entry.kind) === "viewer") return 8;
  const settled =
    config.settledDemotion && effectiveActivity(entry, now) !== "running";
  return 4 + (entry.kind === "workflow-agent" ? 2 : 0) + (settled ? 1 : 0);
}

/** Priority order with hysteresis: visible agents win ties. */
export function priorityOrder(
  state: LayoutState,
  config: LayoutConfig,
  now: number,
): readonly AgentEntry[] {
  const effective = effectiveConfig(state, config);
  const visible = new Set(state.slots);
  const keyed = state.agents.map((entry) => ({
    entry,
    rank: priorityClass(state, entry, effective, now),
    shown: visible.has(entry.key) ? 0 : 1,
    age: effective.placement === "newest" ? -entry.seq : entry.seq,
  }));
  keyed.sort(
    (a, b) =>
      a.rank - b.rank ||
      a.shown - b.shown ||
      a.age - b.age ||
      (a.entry.key < b.entry.key ? -1 : a.entry.key > b.entry.key ? 1 : 0),
  );
  return keyed.map((item) => item.entry);
}

function withEntry(
  state: LayoutState,
  key: AgentKey,
  update: (entry: AgentEntry) => AgentEntry,
): LayoutState {
  return {
    ...state,
    agents: state.agents.map((entry) =>
      entry.key === key ? update(entry) : entry,
    ),
  };
}

function showEntry(entry: AgentEntry, now: number): AgentEntry {
  return entry.phase === "visible"
    ? entry
    : { ...entry, phase: "visible", visibleSince: now };
}

function hideEntry(
  entry: AgentEntry,
  phase: "parked" | "userParked",
): AgentEntry {
  const { visibleSince: _since, ...rest } = entry;
  return phase === "userParked"
    ? { ...rest, phase, pinned: false, userPromoted: false }
    : { ...rest, phase };
}

function clearRequests(state: LayoutState, key: AgentKey): LayoutState {
  const { focusRequest, zoomRequest, ...rest } = state;
  return {
    ...rest,
    ...(focusRequest && focusRequest.key !== key ? { focusRequest } : {}),
    ...(zoomRequest && zoomRequest.key !== key ? { zoomRequest } : {}),
  };
}

function clearStaleRestore(state: LayoutState): LayoutState {
  if (state.userRestore === undefined || state.mode === "restoring") {
    return state;
  }
  const { userRestore: _user, ...rest } = state;
  return rest;
}

/** Requests only apply to visible agents; drop them once the pane leaves. */
function pruneRequests(state: LayoutState): LayoutState {
  const live = (request: CommandRequest | undefined): boolean =>
    request === undefined || state.slots.includes(request.key);
  if (live(state.focusRequest) && live(state.zoomRequest)) return state;
  const { focusRequest, zoomRequest, ...rest } = state;
  return {
    ...rest,
    ...(focusRequest !== undefined && live(focusRequest)
      ? { focusRequest }
      : {}),
    ...(zoomRequest !== undefined && live(zoomRequest) ? { zoomRequest } : {}),
  };
}

function removeAgent(state: LayoutState, key: AgentKey): LayoutState {
  const next = clearRequests(state, key);
  return {
    ...next,
    agents: next.agents.filter((entry) => entry.key !== key),
    slots: next.slots.filter((slotKey) => slotKey !== key),
  };
}

function parkKey(
  state: LayoutState,
  key: AgentKey,
  phase: "parked" | "userParked",
): LayoutState {
  const next = withEntry(state, key, (entry) => hideEntry(entry, phase));
  const cleared = phase === "userParked" ? clearRequests(next, key) : next;
  return { ...cleared, slots: cleared.slots.filter((slot) => slot !== key) };
}

function activate(state: LayoutState): LayoutState {
  if (state.mode === "restoring") return { ...state, mode: "active" };
  if (state.mode !== "idle") return state;
  const { resumeMode, ...rest } = state;
  const manual = resumeMode === "manual" || resumeMode === "manual-geometry";
  return { ...rest, mode: manual ? resumeMode : "active" };
}

function notice(ctx: Ctx, code: LayoutNoticeCode, key?: AgentKey): void {
  ctx.notices.push(key === undefined ? { code } : { code, key });
}

// ---------------------------------------------------------------------------
// Agent lifecycle events
// ---------------------------------------------------------------------------

function onSpawned(
  state: LayoutState,
  agent: AgentView,
  ctx: Ctx,
): { state: LayoutState; newcomer?: AgentKey } {
  const existing = find(state, agent.key);
  if (existing !== undefined) {
    const status = onStatus(state, agent.key, agent.activity, ctx);
    return agent.paneId === undefined || existing.paneId !== undefined
      ? { state: status }
      : { state: bindPane(status, agent.key, agent.paneId) };
  }
  const entry: AgentEntry = {
    key: agent.key,
    kind: agent.kind,
    seq: state.nextSeq,
    ...(agent.paneId === undefined ? {} : { paneId: agent.paneId }),
    activity: agent.activity,
    prevActivity: agent.activity,
    activityAt: ctx.now,
    visibility: agent.visibility,
    phase: agent.visibility === "hidden" ? "userParked" : "parked",
    pinned: false,
    userPromoted: false,
  };
  const next = {
    ...state,
    agents: [...state.agents, entry],
    nextSeq: state.nextSeq + 1,
  };
  if (!isManaged(entry)) return { state: next };
  return { state: activate(next), newcomer: agent.key };
}

function bindPane(
  state: LayoutState,
  key: AgentKey,
  paneId: string,
): LayoutState {
  return withEntry(state, key, (entry) => {
    if (entry.paneId !== undefined) return entry;
    const { reservation: _reservation, ...rest } = entry;
    return { ...rest, paneId };
  });
}

function onStatus(
  state: LayoutState,
  key: AgentKey,
  activity: AgentActivity,
  ctx: Ctx,
): LayoutState {
  const entry = find(state, key);
  if (entry === undefined) {
    notice(ctx, "unknown-agent", key);
    return state;
  }
  if (entry.activity === activity) return state;
  const next = withEntry(state, key, (current) => ({
    ...current,
    prevActivity: effectiveActivity(current, ctx.now),
    activity,
    activityAt: ctx.now,
  }));
  return activity === "running" && isManaged(entry) ? activate(next) : next;
}

// ---------------------------------------------------------------------------
// Explicit user commands
// ---------------------------------------------------------------------------

function lowestVictim(
  state: LayoutState,
  ctx: Ctx,
  exclude: AgentKey,
): AgentKey | undefined {
  const visible = new Set(state.slots);
  const ordered = priorityOrder(state, ctx.base, ctx.now);
  return ordered
    .filter(
      (entry) =>
        visible.has(entry.key) && !entry.pinned && entry.key !== exclude,
    )
    .at(-1)?.key;
}

function promoteRequests(
  state: LayoutState,
  key: AgentKey,
  ctx: Ctx,
): LayoutState {
  const config = effectiveConfig(state, ctx.base);
  const seq = state.commandSeq + 1;
  return {
    ...state,
    commandSeq: seq,
    ...(config.focus === "follow" ? { focusRequest: { key, seq } } : {}),
    ...(config.preset.focus.zoomPromoted ? { zoomRequest: { key, seq } } : {}),
  };
}

function placeVisible(
  state: LayoutState,
  key: AgentKey,
  slot: number | undefined,
  ctx: Ctx,
): LayoutState | undefined {
  const cap = effectiveCap(state, ctx.base);
  if (cap === 0) return undefined;
  const target = slot === undefined ? undefined : state.slots[slot];
  const victim =
    state.slots.length < cap
      ? undefined
      : target !== undefined && !find(state, target)?.pinned
        ? target
        : lowestVictim(state, ctx, key);
  if (state.slots.length >= cap && victim === undefined) return undefined;
  const parked =
    victim === undefined ? state : parkKey(state, victim, "parked");
  const at =
    victim === undefined
      ? Math.min(slot ?? parked.slots.length, parked.slots.length)
      : state.slots.indexOf(victim);
  const slots = [...parked.slots];
  slots.splice(at, 0, key);
  return withEntry({ ...parked, slots }, key, (entry) =>
    userShown(showEntry(entry, ctx.now), ctx.now),
  );
}

function userShown(entry: AgentEntry, now: number): AgentEntry {
  return { ...entry, userPromoted: true, userShownAt: now };
}

function moveSlot(
  state: LayoutState,
  key: AgentKey,
  slot: number,
): LayoutState {
  const slots = state.slots.filter((candidate) => candidate !== key);
  slots.splice(Math.min(Math.max(0, slot), slots.length), 0, key);
  return { ...state, slots };
}

/** Slots from commands are untrusted; anything but a valid index appends. */
function validSlot(slot: number | undefined): number | undefined {
  return slot !== undefined && Number.isInteger(slot) && slot >= 0
    ? slot
    : undefined;
}

function promote(
  state: LayoutState,
  key: AgentKey,
  slot: number | undefined,
  ctx: Ctx,
  requests = true,
): LayoutState {
  const entry = find(state, key);
  if (entry === undefined || !isManaged(entry)) {
    notice(ctx, entry === undefined ? "unknown-agent" : "promote-refused", key);
    return state;
  }
  const active = activate(state);
  const index = validSlot(slot);
  if (entry.phase === "visible") {
    const marked = withEntry(active, key, (current) =>
      userShown(current, ctx.now),
    );
    const moved = index === undefined ? marked : moveSlot(marked, key, index);
    return requests ? promoteRequests(moved, key, ctx) : moved;
  }
  if (entry.paneId !== undefined && !ctx.caps.unpark) {
    notice(ctx, "unpark-unavailable", key);
    return state;
  }
  const placed = placeVisible(active, key, index, ctx);
  if (placed === undefined) {
    notice(ctx, "promote-refused", key);
    return state;
  }
  return requests ? promoteRequests(placed, key, ctx) : placed;
}

/**
 * A pane the user moved into the region is adopted as user-promoted. Cap
 * checks apply only to engine-initiated changes, so a full cap escalates the
 * host to manual instead of parking this or any other pane.
 */
function adoptMovedIn(
  state: LayoutState,
  key: AgentKey,
  ctx: Ctx,
): LayoutState {
  const entry = find(state, key);
  if (entry === undefined || !isManaged(entry)) {
    notice(ctx, entry === undefined ? "unknown-agent" : "promote-refused", key);
    return state;
  }
  const active = activate(state);
  const slots =
    entry.phase === "visible" ? active.slots : [...active.slots, key];
  const shown = withEntry({ ...active, slots }, key, (current) =>
    userShown(showEntry(current, ctx.now), ctx.now),
  );
  return slots.length > effectiveCap(shown, ctx.base)
    ? onDrift(shown, "structural", ctx)
    : shown;
}

function swapKeys(
  state: LayoutState,
  a: AgentKey,
  b: AgentKey,
  ctx: Ctx,
): LayoutState {
  const first = find(state, a);
  const second = find(state, b);
  if (first === undefined || second === undefined) {
    notice(ctx, "unknown-agent", first === undefined ? a : b);
    return state;
  }
  const aSlot = state.slots.indexOf(a);
  const bSlot = state.slots.indexOf(b);
  if (aSlot >= 0 && bSlot >= 0) {
    const slots = [...state.slots];
    slots[aSlot] = b;
    slots[bSlot] = a;
    const swapped = { ...state, slots, commandSeq: state.commandSeq + 1 };
    return withEntry(
      withEntry(swapped, a, (entry) => userShown(entry, ctx.now)),
      b,
      (entry) => userShown(entry, ctx.now),
    );
  }
  if (aSlot < 0 && bSlot < 0) {
    notice(ctx, "promote-refused", a);
    return state;
  }
  const [shown, hidden] = aSlot >= 0 ? [a, b] : [b, a];
  const incoming = shown === a ? second : first;
  if (!isManaged(incoming)) {
    notice(ctx, "promote-refused", hidden);
    return state;
  }
  if (incoming.paneId !== undefined && !ctx.caps.unpark) {
    notice(ctx, "unpark-unavailable", hidden);
    return state;
  }
  const at = state.slots.indexOf(shown);
  // The user chose to hide `shown`; automatic refill must not bring it back.
  const parked = parkKey(activate(state), shown, "userParked");
  const slots = [...parked.slots];
  slots.splice(at, 0, hidden);
  return withEntry({ ...parked, slots }, hidden, (entry) =>
    userShown(showEntry(entry, ctx.now), ctx.now),
  );
}

function pin(
  state: LayoutState,
  key: AgentKey,
  pinned: boolean,
  ctx: Ctx,
): LayoutState {
  const entry = find(state, key);
  if (entry === undefined) {
    notice(ctx, "unknown-agent", key);
    return state;
  }
  if (!pinned || entry.pinned) {
    return withEntry(state, key, (current) => ({ ...current, pinned }));
  }
  const pins = state.agents.filter((candidate) => candidate.pinned).length;
  if (pins >= effectiveCap(state, ctx.base)) {
    notice(ctx, "pin-limit", key);
    return state;
  }
  const shown =
    entry.phase === "visible"
      ? state
      : promote(state, key, undefined, ctx, false);
  if (find(shown, key)?.phase !== "visible") return state;
  return withEntry(shown, key, (current) => ({ ...current, pinned: true }));
}

function startRestore(state: LayoutState, byUser: boolean): LayoutState {
  const parked = state.slots.reduce(
    (current, key) => parkKey(current, key, "parked"),
    state,
  );
  const {
    focusRequest: _focus,
    zoomRequest: _zoom,
    userRestore: _user,
    ...rest
  } = parked;
  return byUser
    ? { ...rest, mode: "restoring", userRestore: true }
    : { ...rest, mode: "restoring" };
}

function onUserRestore(state: LayoutState, ctx: Ctx): LayoutState {
  switch (state.mode) {
    case "active":
    case "manual-geometry":
    case "manual":
      return startRestore(state, true);
    case "suspended":
      notice(ctx, "suspended");
      return state;
    case "restoring":
      // A repeated explicit request upgrades an automatic restore so its
      // parks may pass the engaged-pane guard.
      return { ...state, userRestore: true };
    case "idle":
      return state;
    default:
      return assertNever(state.mode);
  }
}

// ---------------------------------------------------------------------------
// Configuration, drift, and host events
// ---------------------------------------------------------------------------

function onSetCap(
  state: LayoutState,
  cap: number | null,
  ctx: Ctx,
): LayoutState {
  const { cap: _previous, ...overrides } = state.overrides;
  if (cap === null) return { ...state, overrides };
  if (!isValidCap(cap)) {
    notice(ctx, "invalid-cap");
    return state;
  }
  return { ...state, overrides: { ...overrides, cap } };
}

function oneOf<T extends string>(
  value: unknown,
  allowed: readonly T[],
): value is T {
  return allowed.some((candidate) => candidate === value);
}

/** Apply only present, valid policy values; events may come from commands. */
function onSetPolicy(
  state: LayoutState,
  policy: Partial<LayoutPolicy>,
  ctx: Ctx,
): LayoutState {
  // Policies can arrive from commands; a missing object is reported, not thrown.
  const raw: unknown = policy;
  if (typeof raw !== "object" || raw === null) {
    notice(ctx, "invalid-policy");
    return state;
  }
  const { placement, restore, focus, settledDemotion } = policy;
  const valid: LayoutOverrides = {
    ...(oneOf(placement, ["newest", "oldest"]) ? { placement } : {}),
    ...(oneOf(restore, ["on-idle", "on-close", "never"]) ? { restore } : {}),
    ...(oneOf(focus, ["keep", "follow"]) ? { focus } : {}),
    ...(typeof settledDemotion === "boolean" ? { settledDemotion } : {}),
  };
  const present = Object.values(policy).filter((value) => value !== undefined);
  if (present.length !== Object.keys(valid).length) {
    notice(ctx, "invalid-policy");
  }
  return { ...state, overrides: { ...state.overrides, ...valid } };
}

function escalate(mode: HostMode, drift: DriftKind): HostMode {
  switch (mode) {
    case "active":
      return drift === "geometry" ? "manual-geometry" : "manual";
    case "manual-geometry":
    case "restoring":
      return drift === "geometry" ? mode : "manual";
    case "manual":
    case "idle":
    case "suspended":
      return mode;
    default:
      return assertNever(mode);
  }
}

/**
 * A user change while idle still governs the agents that remain: the next
 * episode starts in the escalated manual mode until the user resumes or every
 * agent closes.
 */
function onIdleDrift(state: LayoutState, drift: DriftKind): LayoutState {
  if (!state.agents.some(isManaged)) return state;
  const structural = drift === "structural" || state.resumeMode === "manual";
  return { ...state, resumeMode: structural ? "manual" : "manual-geometry" };
}

function onDrift(state: LayoutState, drift: DriftKind, ctx: Ctx): LayoutState {
  if (state.mode === "restoring" && drift === "structural") {
    // A pane the user put in the region blocks the restore; retrying could
    // never succeed, so end the episode and say why.
    notice(ctx, "restore-skipped-manual");
    return { ...state, mode: "idle" };
  }
  if (state.mode === "idle") return onIdleDrift(state, drift);
  if (state.mode !== "suspended") {
    return { ...state, mode: escalate(state.mode, drift) };
  }
  const resumeMode = escalate(state.resumeMode ?? "active", drift);
  return resumeMode === "idle" || resumeMode === "suspended"
    ? state
    : { ...state, resumeMode };
}

function onApplyResult(state: LayoutState, ok: boolean, ctx: Ctx): LayoutState {
  if (ok) return { ...state, failures: 0 };
  const failures = state.failures + 1;
  if (failures < LAYOUT_TIMING.suspendAfterFailures || state.mode === "idle") {
    return { ...state, failures };
  }
  const exponent = failures - LAYOUT_TIMING.suspendAfterFailures;
  const backoff = Math.min(
    LAYOUT_TIMING.maxBackoffMs,
    LAYOUT_TIMING.initialBackoffMs * 2 ** Math.min(exponent, 16),
  );
  const resumeMode =
    state.mode === "suspended" ? (state.resumeMode ?? "active") : state.mode;
  notice(ctx, "suspended");
  return {
    ...state,
    failures,
    mode: "suspended",
    resumeMode,
    suspendedUntil: ctx.now + backoff,
  };
}

function onResume(state: LayoutState, ctx: Ctx): LayoutState {
  const { suspendedUntil: _until, resumeMode: _resume, ...rest } = state;
  switch (state.mode) {
    case "manual":
    case "manual-geometry":
    case "suspended":
      return { ...rest, mode: "active", failures: 0 };
    case "idle":
      return { ...rest, failures: 0 };
    case "restoring": {
      // Without remaining work, resuming would only restore again.
      const work = state.agents.some(isManaged) && !isWorkEnded(state, ctx.now);
      return { ...state, mode: work ? "active" : "idle", failures: 0 };
    }
    case "active":
      return { ...state, failures: 0 };
    default:
      return assertNever(state.mode);
  }
}

function onHostResized(
  state: LayoutState,
  size: HostSize,
  ctx: Ctx,
): LayoutState {
  if (!validHostSize(size)) {
    notice(ctx, "invalid-host-size");
    return state;
  }
  return { ...state, hostSize: { cols: size.cols, rows: size.rows } };
}

function onEngaged(
  state: LayoutState,
  paneId: string | undefined,
): LayoutState {
  const { engagedPaneId: _previous, ...rest } = state;
  return paneId === undefined ? rest : { ...rest, engagedPaneId: paneId };
}

interface Applied {
  readonly state: LayoutState;
  readonly newcomer?: AgentKey;
}

function applyAgentEvent(
  state: LayoutState,
  event: LayoutEvent,
  ctx: Ctx,
): Applied | undefined {
  switch (event.type) {
    case "spawned":
      return onSpawned(state, event.agent, ctx);
    case "reservationBound":
      return { state: bindPane(state, event.key, event.paneId) };
    case "reservationReleased":
    case "closed":
      return { state: removeAgent(state, event.key) };
    case "statusChanged":
      return { state: onStatus(state, event.key, event.activity, ctx) };
    case "userPromote":
      return { state: promote(state, event.key, event.slot, ctx) };
    case "userSwap":
      return { state: swapKeys(state, event.a, event.b, ctx) };
    case "userPin":
      return { state: pin(state, event.key, event.pinned, ctx) };
    case "userPark":
      return { state: userPark(state, event.key, ctx) };
    case "paneMovedByUser":
      return event.direction === "out"
        ? { state: userPark(state, event.key, ctx) }
        : { state: adoptMovedIn(state, event.key, ctx) };
    default:
      return undefined;
  }
}

function userPark(state: LayoutState, key: AgentKey, ctx: Ctx): LayoutState {
  const entry = find(state, key);
  if (entry === undefined) {
    notice(ctx, "unknown-agent", key);
    return state;
  }
  return isManaged(entry) ? parkKey(state, key, "userParked") : state;
}

function applyHostEvent(
  state: LayoutState,
  event: LayoutEvent,
  ctx: Ctx,
): LayoutState {
  switch (event.type) {
    case "userRestore":
      return onUserRestore(state, ctx);
    case "setPreset":
      return {
        ...state,
        overrides: { ...state.overrides, preset: event.preset },
      };
    case "setCap":
      return onSetCap(state, event.cap, ctx);
    case "setPolicy":
      return onSetPolicy(state, event.policy, ctx);
    case "observedDrift":
      return onDrift(state, event.drift, ctx);
    case "engagedChanged":
      return onEngaged(state, event.paneId);
    case "zoomChanged": {
      const { hostZoomed: _zoomed, ...rest } = state;
      return event.zoomed ? { ...rest, hostZoomed: true } : rest;
    }
    case "hostResized":
      return onHostResized(state, event.size, ctx);
    case "applyResult":
      return onApplyResult(state, event.ok, ctx);
    case "restoreCompleted":
      return state.mode === "restoring"
        ? { ...state, mode: "idle", failures: 0 }
        : state;
    case "resume":
      return onResume(state, ctx);
    case "workEnded":
    case "tick":
      // Timed policies are re-evaluated by `lifecycle` on every event.
      return state;
    case "spawned":
    case "reservationBound":
    case "reservationReleased":
    case "statusChanged":
    case "closed":
    case "userPromote":
    case "userSwap":
    case "userPin":
    case "userPark":
    case "paneMovedByUser":
      return state;
    default:
      return assertNever(event);
  }
}

// ---------------------------------------------------------------------------
// Timed lifecycle: suspension expiry, work ended, restore
// ---------------------------------------------------------------------------

/** Showing an agent by user command or drag counts as recent work. */
function lastWorkAt(entry: AgentEntry): number {
  return Math.max(entry.activityAt, entry.userShownAt ?? entry.activityAt);
}

/** Every managed agent idle or exited for the full idle window. */
export function isWorkEnded(state: LayoutState, now: number): boolean {
  const managed = state.agents.filter(isManaged);
  return (
    managed.length > 0 &&
    managed.every(
      (entry) =>
        entry.paneId !== undefined &&
        entry.activity !== "running" &&
        !entry.pinned &&
        !isEngagedEntry(state, entry) &&
        now - lastWorkAt(entry) >= LAYOUT_TIMING.workEndedIdleMs,
    )
  );
}

function endEpisode(
  state: LayoutState,
  policy: RestorePolicy,
  ctx: Ctx,
): LayoutState {
  if (state.mode === "manual") {
    if (policy !== "never") notice(ctx, "restore-skipped-manual");
    // Only visible agents the user arranged need protecting from new work.
    const sticky = state.slots.length > 0;
    return sticky
      ? { ...state, mode: "idle", resumeMode: "manual" }
      : { ...state, mode: "idle" };
  }
  return policy === "never"
    ? { ...state, mode: "idle" }
    : startRestore(state, false);
}

function lifecycle(state: LayoutState, ctx: Ctx): LayoutState {
  let next = state;
  if (
    next.mode === "suspended" &&
    next.suspendedUntil !== undefined &&
    ctx.now >= next.suspendedUntil
  ) {
    const { suspendedUntil: _until, resumeMode, ...rest } = next;
    next = { ...rest, mode: resumeMode ?? "active" };
  }
  if (
    next.mode === "idle" &&
    next.resumeMode !== undefined &&
    !next.agents.some(isManaged)
  ) {
    const { resumeMode: _sticky, ...rest } = next;
    next = rest;
  }
  if (
    next.mode !== "active" &&
    next.mode !== "manual-geometry" &&
    next.mode !== "manual"
  ) {
    return next;
  }
  const policy = effectiveConfig(next, ctx.base).restore;
  if (!next.agents.some(isManaged)) return endEpisode(next, policy, ctx);
  if (policy === "on-idle" && isWorkEnded(next, ctx.now)) {
    return endEpisode(next, policy, ctx);
  }
  return next;
}

// ---------------------------------------------------------------------------
// Automatic slot assignment
// ---------------------------------------------------------------------------

function isAutoMode(mode: HostMode): boolean {
  return mode === "active" || mode === "manual-geometry";
}

function enforcePinLimit(
  state: LayoutState,
  cap: number,
  ctx: Ctx,
): LayoutState {
  const pinned = priorityOrder(state, ctx.base, ctx.now).filter(
    (entry) => entry.pinned,
  );
  if (pinned.length <= cap) return state;
  notice(ctx, "pins-dropped");
  const dropped = new Set(pinned.slice(cap).map((entry) => entry.key));
  return {
    ...state,
    agents: state.agents.map((entry) =>
      dropped.has(entry.key) ? { ...entry, pinned: false } : entry,
    ),
  };
}

function isProtected(state: LayoutState, entry: AgentEntry, ctx: Ctx): boolean {
  return (
    entry.pinned ||
    isEngagedEntry(state, entry) ||
    !ctx.caps.park ||
    ctx.now - (entry.visibleSince ?? ctx.now) < LAYOUT_TIMING.minVisibleMs
  );
}

function selectVisible(
  state: LayoutState,
  cap: number,
  ctx: Ctx,
  newcomer: AgentKey | undefined,
): Set<AgentKey> {
  const config = effectiveConfig(state, ctx.base);
  const ranked = priorityOrder(state, ctx.base, ctx.now).filter((entry) =>
    isEligible(entry, config),
  );
  const selected = new Set<AgentKey>();
  for (const entry of ranked) {
    if (selected.size >= cap) break;
    if (entry.phase === "visible" && isProtected(state, entry, ctx)) {
      selected.add(entry.key);
    }
  }
  for (const entry of ranked) {
    if (selected.size >= cap) break;
    const promotable =
      entry.phase === "visible" ||
      (entry.phase === "parked" && (ctx.caps.unpark || entry.key === newcomer));
    if (promotable) selected.add(entry.key);
  }
  return selected;
}

function applySelection(
  state: LayoutState,
  selected: ReadonlySet<AgentKey>,
  ctx: Ctx,
): LayoutState {
  const incoming = priorityOrder(state, ctx.base, ctx.now)
    .map((entry) => entry.key)
    .filter((key) => selected.has(key) && !state.slots.includes(key));
  const slots: AgentKey[] = [];
  for (const key of state.slots) {
    if (selected.has(key)) slots.push(key);
    else {
      // Refill takes the demoted agent's position so survivors keep order.
      const replacement = incoming.shift();
      if (replacement !== undefined) slots.push(replacement);
    }
  }
  slots.push(...incoming);
  const shown = new Set(slots);
  return {
    ...state,
    slots,
    agents: state.agents.map((entry) => {
      if (shown.has(entry.key)) return showEntry(entry, ctx.now);
      return entry.phase === "visible" ? hideEntry(entry, "parked") : entry;
    }),
  };
}

/**
 * Automatic modes select visible agents by priority. Other modes change
 * membership only through explicit commands, so they trim to the cap only
 * when the user changed the cap or preset.
 */
function rebalance(
  state: LayoutState,
  ctx: Ctx,
  newcomer: AgentKey | undefined,
  explicitCap: boolean,
): LayoutState {
  const cap = effectiveCap(state, ctx.base);
  const pinned = enforcePinLimit(state, cap, ctx);
  if (isAutoMode(pinned.mode)) {
    return applySelection(
      pinned,
      selectVisible(pinned, cap, ctx, newcomer),
      ctx,
    );
  }
  if (!explicitCap || pinned.slots.length <= cap) return pinned;
  const keep = new Set(
    priorityOrder(pinned, ctx.base, ctx.now)
      .filter((entry) => entry.phase === "visible")
      .slice(0, cap)
      .map((entry) => entry.key),
  );
  return applySelection(pinned, keep, ctx);
}

// ---------------------------------------------------------------------------
// Creation placement
// ---------------------------------------------------------------------------

/** Split direction that places the first agent beside the main pane. */
export function mainSplitDirection(preset: LayoutPreset): Direction {
  switch (preset.main.position) {
    case "left":
      return "right";
    case "right":
      return "left";
    case "top":
      return "down";
    case "bottom":
      return "up";
    default:
      return assertNever(preset.main.position);
  }
}

/** Split direction for slot `slot` anchored to the previous slot's pane. */
export function slotSplitDirection(
  preset: LayoutPreset,
  slot: number,
): Direction {
  switch (preset.agents.arrangement) {
    case "stack":
    case "single":
      return "down";
    case "row":
      return "right";
    case "grid":
      return slot % 2 === 1 ? "right" : "down";
    default:
      return assertNever(preset.agents.arrangement);
  }
}

/** Prefer a supported direction on the same side (after or before) as wanted. */
export function supportedDirection(
  wanted: Direction,
  caps: LayoutCapabilities,
): Direction {
  if (caps.directions.length === 0 || caps.directions.includes(wanted)) {
    return wanted;
  }
  const after = wanted === "right" || wanted === "down";
  const sameSide = caps.directions.find(
    (direction) => (direction === "right" || direction === "down") === after,
  );
  return sameSide ?? caps.directions[0] ?? wanted;
}

function creationPlacement(
  state: LayoutState,
  key: AgentKey,
  ctx: Ctx,
): Placement {
  const slot = state.slots.indexOf(key);
  const unseen: Placement = ctx.caps.hiddenCreate
    ? { kind: "hidden" }
    : { kind: "default" };
  // A zoomed host would hide a visible split anyway, and splitting may unzoom.
  if (slot < 0 || state.hostZoomed === true) return unseen;
  const preset = effectiveConfig(state, ctx.base).preset;
  const anchor = state.slots
    .slice(0, slot)
    .map((candidate) => find(state, candidate)?.paneId)
    .filter((paneId): paneId is string => paneId !== undefined)
    .at(-1);
  const direction = supportedDirection(
    anchor === undefined
      ? mainSplitDirection(preset)
      : slotSplitDirection(preset, slot),
    ctx.caps,
  );
  const size = ctx.caps.placementSize
    ? { sizePercent: anchor === undefined ? 100 - preset.main.size : 50 }
    : {};
  switch (ctx.caps.placement) {
    case "anchor":
      return {
        kind: "split",
        anchorPaneId: anchor ?? state.hostPaneId,
        direction,
        ...size,
      };
    case "focused": {
      // The focused pane is the host in practice, not the previous agent.
      const beside = supportedDirection(mainSplitDirection(preset), ctx.caps);
      const mainSize = ctx.caps.placementSize
        ? { sizePercent: 100 - preset.main.size }
        : {};
      return { kind: "split-focused", direction: beside, ...mainSize };
    }
    case "none":
      return { kind: "default" };
    default:
      return assertNever(ctx.caps.placement);
  }
}

function assignReservation(
  state: LayoutState,
  ctx: Ctx,
  newcomer: AgentKey | undefined,
): LayoutState {
  if (newcomer === undefined) return state;
  const entry = find(state, newcomer);
  if (entry === undefined || entry.paneId !== undefined) return state;
  const reservation = creationPlacement(state, newcomer, ctx);
  return withEntry(state, newcomer, (current) => ({ ...current, reservation }));
}

// ---------------------------------------------------------------------------
// Desired layout
// ---------------------------------------------------------------------------

function desiredAgent(entry: AgentEntry): DesiredAgent {
  return {
    key: entry.key,
    kind: entry.kind,
    ...(entry.paneId === undefined ? {} : { paneId: entry.paneId }),
  };
}

function paneRequest(
  state: LayoutState,
  request: CommandRequest | undefined,
): PaneRequest | undefined {
  if (request === undefined) return undefined;
  const entry = find(state, request.key);
  return entry?.paneId !== undefined && entry.phase === "visible"
    ? { paneId: entry.paneId, seq: request.seq }
    : undefined;
}

function wakeAt(state: LayoutState, ctx: Ctx): number | undefined {
  const times: number[] = [];
  for (const entry of state.agents.filter(isManaged)) {
    times.push(entry.activityAt + LAYOUT_TIMING.debounceMs);
    times.push(lastWorkAt(entry) + LAYOUT_TIMING.workEndedIdleMs);
    if (entry.visibleSince !== undefined) {
      times.push(entry.visibleSince + LAYOUT_TIMING.minVisibleMs);
    }
  }
  if (state.suspendedUntil !== undefined) times.push(state.suspendedUntil);
  const future = times.filter((time) => time > ctx.now);
  return future.length === 0 ? undefined : Math.min(...future);
}

function buildDesired(state: LayoutState, ctx: Ctx): DesiredLayout {
  const config = effectiveConfig(state, ctx.base);
  const visible = state.slots.flatMap((key) => {
    const entry = find(state, key);
    return entry === undefined ? [] : [desiredAgent(entry)];
  });
  const managed = state.agents.filter(isManaged);
  // Own keys only: a backend named like an Object.prototype member must not
  // pick up an inherited value.
  const native =
    config.backend !== undefined &&
    Object.hasOwn(config.preset.native, config.backend)
      ? config.preset.native[config.backend]
      : undefined;
  const focus = paneRequest(state, state.focusRequest);
  const zoom = paneRequest(state, state.zoomRequest);
  const wake = wakeAt(state, ctx);
  return {
    mode: state.mode,
    preset: config.preset,
    hostPaneId: state.hostPaneId,
    hostSize: state.hostSize,
    cap: effectiveCap(state, ctx.base),
    slots: visible,
    parked: managed
      .filter((entry) => entry.phase !== "visible")
      .map((entry) => ({
        ...desiredAgent(entry),
        cause:
          entry.phase === "userParked" || state.userRestore === true
            ? "user"
            : "auto",
      })),
    ignoredPanes: state.agents.flatMap((entry) =>
      !isManaged(entry) && entry.paneId !== undefined ? [entry.paneId] : [],
    ),
    reservations: managed.flatMap((entry) =>
      entry.paneId === undefined && entry.reservation !== undefined
        ? [{ key: entry.key, placement: entry.reservation }]
        : [],
    ),
    allowMembership: state.mode !== "idle" && state.mode !== "suspended",
    allowOrder: state.mode === "active",
    allowGeometry: state.mode === "active",
    restore: state.mode === "restoring",
    ...(native === undefined ? {} : { native }),
    ...(focus === undefined ? {} : { focus }),
    ...(zoom === undefined ? {} : { zoom }),
    ...(wake === undefined ? {} : { wakeAt: wake }),
    notices: [...ctx.notices],
  };
}

export function agentStatus(state: LayoutState, key: AgentKey): AgentStatus {
  const entry = find(state, key);
  if (entry === undefined) return { state: "closed" };
  const slot = state.slots.indexOf(key);
  if (entry.paneId === undefined && isManaged(entry)) {
    return {
      state: "reserved",
      slot: slot < 0 ? null : slot,
      pinned: entry.pinned,
    };
  }
  switch (entry.phase) {
    case "visible":
      return { state: "visible", slot, pinned: entry.pinned };
    case "parked":
      return { state: "parked", pinned: entry.pinned };
    case "userParked":
      return { state: "userParked" };
    default:
      return assertNever(entry.phase);
  }
}

/** Tell the user why a new agent did not appear: the host is manual. */
function noticeHiddenByManual(
  state: LayoutState,
  newcomer: AgentKey | undefined,
  ctx: Ctx,
): void {
  if (newcomer === undefined || state.mode !== "manual") return;
  const entry = find(state, newcomer);
  if (entry?.phase === "parked") notice(ctx, "hidden-manual", newcomer);
}

/** An invalid or no-op cap or preset command must never park anything. */
function changedLimits(
  before: LayoutState,
  after: LayoutState,
  config: LayoutConfig,
): boolean {
  return (
    effectiveCap(before, config) !== effectiveCap(after, config) ||
    effectiveConfig(before, config).preset.id !==
      effectiveConfig(after, config).preset.id
  );
}

/**
 * Apply one event. Deterministic for equal inputs; never mutates `state`.
 * Observed drift only changes the host mode or adopts user placement; it never
 * produces corrective desired changes.
 */
export function reduce(
  state: LayoutState,
  event: LayoutEvent,
  config: LayoutConfig,
  caps: LayoutCapabilities,
  now: number,
): ReduceResult {
  const ctx: Ctx = { base: config, caps, now, notices: [] };
  const applied = applyAgentEvent(state, event, ctx) ?? {
    state: applyHostEvent(state, event, ctx),
  };
  const timed = lifecycle(applied.state, ctx);
  const explicitCap =
    (event.type === "setCap" || event.type === "setPreset") &&
    changedLimits(state, applied.state, config);
  const balanced = rebalance(timed, ctx, applied.newcomer, explicitCap);
  const placed = clearStaleRestore(
    pruneRequests(assignReservation(balanced, ctx, applied.newcomer)),
  );
  noticeHiddenByManual(placed, applied.newcomer, ctx);
  return { state: placed, desired: buildDesired(placed, ctx) };
}
