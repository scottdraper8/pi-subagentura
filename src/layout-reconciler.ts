/**
 * Pure reconciler: compares a desired layout with an observation and produces
 * the bounded operation batch that moves the managed region toward it. It
 * never emits operations beyond negotiated capabilities, never touches panes
 * outside the managed region, and never corrects observed drift: drift is
 * reported so the engine can adopt it or switch to a manual mode.
 */

import { assertNever } from "./assert-never";
import {
  mainSplitDirection,
  slotSplitDirection,
  supportedDirection,
  type AgentKey,
  type DesiredLayout,
  type Direction,
  type LayoutCapabilities,
  type LayoutEvent,
  type LayoutOp,
  type PaneCell,
} from "./layout-core";
import { compile, fitCount, type HostSize } from "./layout-presets";

export const MAX_OPS_PER_PLAN = 32;

/**
 * What the adapter observed. Geometry is normalized by the adapter: `hostSize`
 * is the managed region's size and `cells` are region-relative with
 * separators folded into neighbouring panes (see `PaneCell`).
 */
export interface Observation {
  readonly hostPaneId: string;
  readonly hostSize: HostSize;
  /** Panes inside the managed region in pane order, including the host. */
  readonly region: readonly string[];
  /** Managed panes in the parking area. */
  readonly parked: readonly string[];
  /** Managed panes alive outside both the region and the parking area. */
  readonly elsewhere: readonly string[];
  /** Region geometry; present only for geometry-observing backends. */
  readonly cells?: readonly PaneCell[];
  readonly zoomed: boolean;
  /** True when the managed region is the whole host window. */
  readonly regionIsWindow: boolean;
  readonly engagedPaneId?: string;
}

/** The arrangement recorded after the last successful apply or adoption. */
export interface AppliedLayout {
  readonly hostSize: HostSize;
  readonly region: readonly string[];
  readonly parked: readonly string[];
  readonly elsewhere: readonly string[];
  readonly cells?: readonly PaneCell[];
  readonly zoomed: boolean;
  readonly native?: string;
  readonly focusSeq?: number;
  readonly zoomSeq?: number;
  readonly restored: boolean;
}

export interface JournalEntry {
  readonly op: LayoutOp;
  readonly outcome: "pending" | "applied" | "failed";
}

export type LayoutDrift =
  | { readonly kind: "geometry" }
  | { readonly kind: "unknown-pane"; readonly paneId: string }
  | { readonly kind: "host-moved" }
  | { readonly kind: "user-zoom" }
  | { readonly kind: "moved-out"; readonly paneId: string }
  | { readonly kind: "moved-in"; readonly paneId: string };

export type LayoutDegradation =
  | "observe-none"
  | "focus-unsafe"
  | "no-park"
  | "no-unpark"
  | "no-swap"
  | "no-geometry"
  | "no-zoom"
  | "no-focus"
  | "no-restore"
  | "restore-blocked"
  | "reservation-pending"
  | "engaged"
  | "foreign-pane"
  | "too-small"
  | "zoomed"
  | "op-limit";

export interface PlanResult {
  readonly ops: readonly LayoutOp[];
  readonly degradations: readonly LayoutDegradation[];
  readonly drift: readonly LayoutDrift[];
}

// ---------------------------------------------------------------------------
// Drift detection
// ---------------------------------------------------------------------------

function managedPanes(desired: DesiredLayout): Map<string, AgentKey> {
  const panes = new Map<string, AgentKey>();
  for (const agent of [...desired.slots, ...desired.parked]) {
    if (agent.paneId !== undefined) panes.set(agent.paneId, agent.key);
  }
  return panes;
}

/** Whether an attempted operation can change the order of region panes. */
function reorders(op: LayoutOp): boolean {
  switch (op.kind) {
    case "park":
    case "unpark":
    case "swap":
    case "resize":
    case "geometry":
    case "native":
    case "restore":
      return true;
    case "zoom":
    case "focus":
      return false;
    default:
      return assertNever(op);
  }
}

function regionReservations(desired: DesiredLayout): number {
  return desired.reservations.filter(
    (reservation) => reservation.placement.kind !== "hidden",
  ).length;
}

function isKnownPane(
  desired: DesiredLayout,
  hostPaneId: string,
  last: AppliedLayout | undefined,
  paneId: string,
): boolean {
  return (
    paneId === hostPaneId ||
    managedPanes(desired).has(paneId) ||
    desired.ignoredPanes.includes(paneId) ||
    last?.region.includes(paneId) === true
  );
}

/**
 * Credit an observed change to the engine when an attempted operation could
 * explain it. Pending entries were never sent, so they explain nothing.
 */
function credited(
  journal: readonly JournalEntry[],
  match: (op: LayoutOp) => boolean,
): boolean {
  return journal.some(
    (entry) => entry.outcome !== "pending" && match(entry.op),
  );
}

/** Relative order of `panes` after dropping panes absent on either side. */
function commonOrder(
  before: readonly string[],
  after: readonly string[],
  panes: ReadonlySet<string>,
): [string[], string[]] {
  const both = (pane: string): boolean =>
    panes.has(pane) && before.includes(pane) && after.includes(pane);
  return [before.filter(both), after.filter(both)];
}

function sameList(a: readonly string[], b: readonly string[]): boolean {
  return a.length === b.length && a.every((value, index) => value === b[index]);
}

function structuralDrift(
  desired: DesiredLayout,
  observed: Observation,
  last: AppliedLayout,
  journal: readonly JournalEntry[],
): LayoutDrift[] {
  const managed = managedPanes(desired);
  const unknown = observed.region.filter(
    (paneId) => !isKnownPane(desired, observed.hostPaneId, last, paneId),
  );
  // Each reservation that can create a pane in the region may own one new
  // pane until it binds; any further new pane is the user's.
  const drift: LayoutDrift[] = unknown
    .slice(regionReservations(desired))
    .map((paneId) => ({ kind: "unknown-pane", paneId }));
  // While restoring, any pane besides the host and ours blocks the restore,
  // even one adopted earlier; report it so the engine ends the restore.
  if (desired.restore) {
    for (const paneId of observed.region) {
      const blocking =
        paneId !== observed.hostPaneId &&
        !managed.has(paneId) &&
        !drift.some((item) => "paneId" in item && item.paneId === paneId);
      if (blocking) drift.push({ kind: "unknown-pane", paneId });
    }
  }
  const [before, after] = commonOrder(
    last.region,
    observed.region,
    new Set([observed.hostPaneId, ...managed.keys()]),
  );
  const hostMoved =
    before.indexOf(observed.hostPaneId) !== after.indexOf(observed.hostPaneId);
  const layoutOp = (op: LayoutOp): boolean =>
    op.kind === "geometry" || op.kind === "native" || op.kind === "restore";
  if (hostMoved && !credited(journal, layoutOp)) {
    drift.push({ kind: "host-moved" });
  }
  const zoomOp = (op: LayoutOp): boolean =>
    op.kind === "zoom" || op.kind === "restore";
  if (observed.zoomed && !last.zoomed && !credited(journal, zoomOp)) {
    drift.push({ kind: "user-zoom" });
  }
  return drift;
}

function membershipDrift(
  desired: DesiredLayout,
  observed: Observation,
  last: AppliedLayout,
  journal: readonly JournalEntry[],
): LayoutDrift[] {
  const managed = managedPanes(desired);
  const drift: LayoutDrift[] = [];
  for (const paneId of last.region) {
    const out = managed.has(paneId) && observed.elsewhere.includes(paneId);
    const engine = credited(
      journal,
      (op) =>
        (op.kind === "park" && op.paneId === paneId) || op.kind === "restore",
    );
    if (out && !engine) drift.push({ kind: "moved-out", paneId });
  }
  for (const paneId of observed.region) {
    const wasAway =
      last.parked.includes(paneId) || last.elsewhere.includes(paneId);
    const engine = credited(
      journal,
      (op) => op.kind === "unpark" && op.paneId === paneId,
    );
    if (managed.has(paneId) && wasAway && !engine) {
      drift.push({ kind: "moved-in", paneId });
    }
  }
  return drift;
}

/** Proportional tolerance (2%) used when comparing fingerprints. */
const PROPORTION_TOLERANCE = 0.02;

/**
 * Compare proportions so window-size changes renormalize. Multiplexers reflow
 * panes to whole cells, so one cell per side is tolerated on top of the 2%
 * grid.
 */
function nearProportion(
  a: number,
  aExtent: number,
  b: number,
  bExtent: number,
): boolean {
  const slack = PROPORTION_TOLERANCE + 1 / aExtent + 1 / bExtent;
  return Math.abs(a / aExtent - b / bExtent) <= slack;
}

function sameSize(a: HostSize, b: HostSize): boolean {
  return a.cols === b.cols && a.rows === b.rows;
}

/** Same window size: within one cell. Otherwise: proportionally. */
function sameGeometry(
  a: readonly PaneCell[],
  aSize: HostSize,
  b: readonly PaneCell[],
  bSize: HostSize,
): boolean {
  if (a.length !== b.length) return false;
  const exact = sameSize(aSize, bSize);
  const cols = (x: number, y: number): boolean =>
    exact ? Math.abs(x - y) <= 1 : nearProportion(x, aSize.cols, y, bSize.cols);
  const rows = (x: number, y: number): boolean =>
    exact ? Math.abs(x - y) <= 1 : nearProportion(x, aSize.rows, y, bSize.rows);
  return a.every((cell) => {
    const other = b.find((candidate) => candidate.paneId === cell.paneId);
    return (
      other !== undefined &&
      cols(cell.x, other.x) &&
      cols(cell.cols, other.cols) &&
      rows(cell.y, other.y) &&
      rows(cell.rows, other.rows)
    );
  });
}

function geometryDrift(
  desired: DesiredLayout,
  observed: Observation,
  last: AppliedLayout,
  journal: readonly JournalEntry[],
): boolean {
  const managed = new Set(managedPanes(desired).keys());
  const [before, after] = commonOrder(last.region, observed.region, managed);
  if (!sameList(before, after) && !credited(journal, reorders)) return true;
  if (credited(journal, () => true)) return false;
  // Zoom changes every cell; a user zoom is structural drift, and unzooming
  // an engine zoom only undoes the engine's own change.
  if (observed.zoomed || last.zoomed) return false;
  // A pane that closed or arrived reflows its neighbours; that is not drift.
  if (!sameList([...last.region].sort(), [...observed.region].sort())) {
    return false;
  }
  // A window too small for any agent cell reflows to arbitrary rounding.
  const preset = desired.preset;
  if (fitCount(preset, observed.hostSize) === 0) return false;
  if (fitCount(preset, last.hostSize) === 0) return false;
  return (
    observed.cells !== undefined &&
    last.cells !== undefined &&
    !sameGeometry(observed.cells, observed.hostSize, last.cells, last.hostSize)
  );
}

/** Classify observed differences, crediting engine-attempted operations. */
export function detectDrift(
  desired: DesiredLayout,
  observed: Observation,
  last: AppliedLayout,
  journal: readonly JournalEntry[],
): LayoutDrift[] {
  const drift = [
    ...structuralDrift(desired, observed, last, journal),
    ...membershipDrift(desired, observed, last, journal),
  ];
  if (drift.length > 0) return drift;
  return geometryDrift(desired, observed, last, journal)
    ? [{ kind: "geometry" }]
    : [];
}

/** Map drift onto engine events; drift is adopted, never corrected. */
export function driftEvents(
  drift: readonly LayoutDrift[],
  desired: DesiredLayout,
): LayoutEvent[] {
  const panes = managedPanes(desired);
  const events: LayoutEvent[] = [];
  let mode: "geometry" | "structural" | undefined;
  for (const item of drift) {
    switch (item.kind) {
      case "geometry":
        mode ??= "geometry";
        break;
      case "unknown-pane":
      case "host-moved":
      case "user-zoom":
        mode = "structural";
        break;
      case "moved-out":
      case "moved-in": {
        const key = panes.get(item.paneId);
        if (key === undefined) break;
        const direction = item.kind === "moved-out" ? "out" : "in";
        events.push({ type: "paneMovedByUser", key, direction });
        break;
      }
      default:
        assertNever(item);
    }
  }
  return mode === undefined
    ? events
    : [{ type: "observedDrift", drift: mode }, ...events];
}

// ---------------------------------------------------------------------------
// Operation planning
// ---------------------------------------------------------------------------

class Builder {
  readonly ops: LayoutOp[] = [];
  readonly degradations = new Set<LayoutDegradation>();
  readonly region: string[];
  readonly blocked: ReadonlySet<string>;

  constructor(
    readonly desired: DesiredLayout,
    readonly observed: Observation,
    readonly caps: LayoutCapabilities,
  ) {
    this.region = [...observed.region];
    // A focused split lands beside whichever pane has focus: the host or
    // the engaged pane.
    const focused = [desired.hostPaneId, observed.engagedPaneId ?? ""];
    this.blocked = new Set(
      desired.reservations.flatMap((reservation) => {
        switch (reservation.placement.kind) {
          case "split":
            return [reservation.placement.anchorPaneId];
          case "split-focused":
            return focused.filter((paneId) => paneId !== "");
          case "hidden":
          case "default":
            return [];
          default:
            return assertNever(reservation.placement);
        }
      }),
    );
  }

  degrade(reason: LayoutDegradation): void {
    this.degradations.add(reason);
  }

  park(paneId: string): void {
    this.ops.push({ kind: "park", paneId });
    this.region.splice(this.region.indexOf(paneId), 1);
  }

  unpark(paneId: string, anchorPaneId: string, direction: Direction): void {
    this.ops.push({ kind: "unpark", paneId, anchorPaneId, direction });
    const anchor = this.region.indexOf(anchorPaneId);
    const after = direction === "right" || direction === "down";
    this.region.splice(after ? anchor + 1 : anchor, 0, paneId);
  }

  swap(a: string, b: string): void {
    this.ops.push({ kind: "swap", a, b });
    const ia = this.region.indexOf(a);
    const ib = this.region.indexOf(b);
    this.region[ia] = b;
    this.region[ib] = a;
  }

  slotPanes(): string[] {
    return this.desired.slots.flatMap((agent) =>
      agent.paneId === undefined ? [] : [agent.paneId],
    );
  }

  observedAnywhere(paneId: string): boolean {
    return (
      this.observed.parked.includes(paneId) ||
      this.observed.elsewhere.includes(paneId)
    );
  }
}

function planParks(b: Builder): void {
  const engaged = b.observed.engagedPaneId;
  for (const agent of b.desired.parked) {
    const paneId = agent.paneId;
    if (paneId === undefined || !b.region.includes(paneId)) continue;
    if (!b.caps.park) b.degrade("no-park");
    else if (b.blocked.has(paneId)) b.degrade("reservation-pending");
    // The engaged guard defers automatic parks; explicit user parks proceed.
    else if (paneId === engaged && agent.cause === "auto") b.degrade("engaged");
    else b.park(paneId);
  }
}

function anchorFor(
  b: Builder,
  slotPanes: readonly string[],
  index: number,
): { anchor: string; direction: Direction } {
  const previous = slotPanes
    .slice(0, index)
    .filter((paneId) => b.region.includes(paneId))
    .at(-1);
  const wanted =
    previous === undefined
      ? mainSplitDirection(b.desired.preset)
      : slotSplitDirection(b.desired.preset, index);
  return {
    anchor: previous ?? b.desired.hostPaneId,
    direction: supportedDirection(wanted, b.caps),
  };
}

function planUnparks(b: Builder): void {
  const slotPanes = b.slotPanes();
  slotPanes.forEach((paneId, index) => {
    if (b.region.includes(paneId) || !b.observedAnywhere(paneId)) return;
    if (!b.caps.unpark) {
      b.degrade("no-unpark");
      return;
    }
    const { anchor, direction } = anchorFor(b, slotPanes, index);
    if (b.blocked.has(anchor) || b.blocked.has(paneId)) {
      b.degrade("reservation-pending");
      return;
    }
    b.unpark(paneId, anchor, direction);
  });
}

function planOrder(b: Builder): void {
  const target = b.slotPanes().filter((paneId) => b.region.includes(paneId));
  const current = b.region.filter((paneId) => target.includes(paneId));
  if (sameList(current, target)) return;
  const engaged = b.observed.engagedPaneId;
  const touched = target.filter((paneId, index) => current[index] !== paneId);
  if (touched.some((paneId) => paneId === engaged)) {
    b.degrade("engaged");
    return;
  }
  if (touched.some((paneId) => b.blocked.has(paneId))) {
    b.degrade("reservation-pending");
    return;
  }
  if (b.caps.swap) {
    target.forEach((paneId, index) => {
      const occupant = b.region.filter((pane) => target.includes(pane))[index];
      if (occupant !== undefined && occupant !== paneId)
        b.swap(occupant, paneId);
    });
    return;
  }
  if (!b.caps.park || !b.caps.unpark) {
    b.degrade("no-swap");
    return;
  }
  substituteMoves(b, target, current);
}

/**
 * Substitute park + unpark from the first misplaced slot onward. The batch is
 * kept only if the predicted order reaches the target; with before-only split
 * directions it cannot, and retrying would oscillate.
 */
function substituteMoves(
  b: Builder,
  target: readonly string[],
  current: readonly string[],
): void {
  const savedOps = b.ops.length;
  const savedRegion = [...b.region];
  const first = target.findIndex((paneId, index) => current[index] !== paneId);
  const moved = target.slice(first);
  for (const paneId of moved) b.park(paneId);
  const slotPanes = b.slotPanes();
  for (const paneId of moved) {
    const { anchor, direction } = anchorFor(
      b,
      slotPanes,
      slotPanes.indexOf(paneId),
    );
    b.unpark(paneId, anchor, direction);
  }
  const reached = b.region.filter((paneId) => target.includes(paneId));
  if (sameList(reached, target)) return;
  b.ops.length = savedOps;
  b.region.splice(0, b.region.length, ...savedRegion);
  b.degrade("no-swap");
}

function targetCells(b: Builder): PaneCell[] | undefined {
  const managed = new Set(b.slotPanes());
  const agents = b.region.filter((paneId) => managed.has(paneId));
  const foreign = b.region.some(
    (paneId) => paneId !== b.desired.hostPaneId && !managed.has(paneId),
  );
  if (foreign || !b.region.includes(b.desired.hostPaneId)) {
    b.degrade("foreign-pane");
    return undefined;
  }
  const cells = compile(b.desired.preset, agents.length, b.observed.hostSize);
  if (cells.length !== agents.length + 1) {
    b.degrade("too-small");
    return undefined;
  }
  return cells.flatMap((cell) => {
    const paneId =
      cell.slot === "main" ? b.desired.hostPaneId : agents[cell.slot];
    if (paneId === undefined) return [];
    const { slot: _slot, ...rect } = cell;
    return [{ paneId, ...rect }];
  });
}

function currentCells(
  b: Builder,
  last: AppliedLayout | undefined,
): { cells: readonly PaneCell[]; size: HostSize } | undefined {
  if (b.ops.length > 0) return undefined;
  if (b.observed.cells !== undefined) {
    return { cells: b.observed.cells, size: b.observed.hostSize };
  }
  return last?.cells === undefined
    ? undefined
    : { cells: last.cells, size: last.hostSize };
}

function planResizes(
  b: Builder,
  cells: readonly PaneCell[],
  current: readonly PaneCell[] | undefined,
): void {
  for (const cell of cells) {
    if (cell.paneId === b.desired.hostPaneId) continue;
    const now = current?.find((candidate) => candidate.paneId === cell.paneId);
    if (now?.cols === cell.cols && now.rows === cell.rows) continue;
    b.ops.push({
      kind: "resize",
      paneId: cell.paneId,
      cols: cell.cols,
      rows: cell.rows,
    });
  }
}

function planGeometry(b: Builder, last: AppliedLayout | undefined): void {
  if (b.desired.reservations.length > 0) {
    b.degrade("reservation-pending");
    return;
  }
  const cells = targetCells(b);
  if (cells === undefined) return;
  const current = currentCells(b, last);
  const native = b.desired.native;
  if (b.caps.applyGeometry) {
    const same =
      current !== undefined &&
      sameGeometry(cells, b.observed.hostSize, current.cells, current.size);
    if (!same) b.ops.push({ kind: "geometry", cells });
  } else if (
    native !== undefined &&
    b.caps.nativeLayouts.includes(native) &&
    b.observed.regionIsWindow
  ) {
    if (b.ops.length > 0 || last?.native !== native) {
      b.ops.push({ kind: "native", name: native });
    }
  } else if (b.caps.resize) {
    planResizes(b, cells, current?.cells);
  } else {
    b.degrade("no-geometry");
  }
}

function planRequests(b: Builder, last: AppliedLayout | undefined): void {
  const { zoom, focus } = b.desired;
  if (zoom !== undefined && last?.zoomSeq !== zoom.seq) {
    if (!b.caps.zoom) b.degrade("no-zoom");
    else if (b.region.includes(zoom.paneId)) {
      b.ops.push({ kind: "zoom", paneId: zoom.paneId, on: true });
    }
  }
  if (focus !== undefined && last?.focusSeq !== focus.seq) {
    if (!b.caps.focus) b.degrade("no-focus");
    else if (b.region.includes(focus.paneId)) {
      b.ops.push({ kind: "focus", paneId: focus.paneId });
    }
  }
}

function planRestore(b: Builder, last: AppliedLayout | undefined): void {
  if (last?.restored === true) return;
  if (b.caps.restore === "none") {
    b.degrade("no-restore");
    return;
  }
  // Restore only when the region holds just the host again, as in the
  // snapshot; any other pane (ours or the user's) would be clobbered.
  if (b.region.some((paneId) => paneId !== b.desired.hostPaneId)) {
    b.degrade("restore-blocked");
    return;
  }
  b.ops.push({ kind: "restore" });
}

function result(
  ops: readonly LayoutOp[],
  degradations: Iterable<LayoutDegradation>,
  drift: readonly LayoutDrift[] = [],
): PlanResult {
  const reasons = new Set(degradations);
  if (ops.length > MAX_OPS_PER_PLAN) reasons.add("op-limit");
  return {
    ops: ops.slice(0, MAX_OPS_PER_PLAN),
    degradations: [...reasons].sort(),
    drift,
  };
}

/**
 * Plan the next operation batch. Pure and idempotent: once the observation
 * reflects a previous plan's operations, the same desired layout yields no
 * operations. Any drift suppresses operations for this round.
 */
export function plan(
  desired: DesiredLayout,
  observed: Observation,
  caps: LayoutCapabilities,
  lastApplied: AppliedLayout | undefined,
  journal: readonly JournalEntry[],
): PlanResult {
  if (caps.observe === "none") return result([], ["observe-none"]);
  const drift =
    lastApplied === undefined
      ? []
      : detectDrift(desired, observed, lastApplied, journal);
  if (drift.length > 0) return result([], [], drift);
  if (!desired.allowMembership) return result([], []);
  // Without focus-neutral operations only creation-time placement is safe.
  if (!caps.focusNeutral) return result([], ["focus-unsafe"]);
  const b = new Builder(desired, observed, caps);
  // Breaking or joining panes fails or unzooms in a zoomed window, so only
  // explicit requests proceed until the window is unzoomed.
  if (observed.zoomed) {
    b.degrade("zoomed");
    planRequests(b, lastApplied);
    return result(b.ops, b.degradations);
  }
  planParks(b);
  planUnparks(b);
  if (desired.allowOrder) planOrder(b);
  if (desired.allowGeometry) planGeometry(b, lastApplied);
  planRequests(b, lastApplied);
  if (desired.restore) planRestore(b, lastApplied);
  return result(b.ops, b.degradations);
}

/** Assume proportional reflow when the window size changed unobserved. */
function rescale(
  cells: readonly PaneCell[],
  from: HostSize,
  to: HostSize,
): PaneCell[] {
  const sx = to.cols / Math.max(1, from.cols);
  const sy = to.rows / Math.max(1, from.rows);
  return cells.map((cell) => ({
    paneId: cell.paneId,
    x: Math.round(cell.x * sx),
    y: Math.round(cell.y * sy),
    cols: Math.round(cell.cols * sx),
    rows: Math.round(cell.rows * sy),
  }));
}

function resized(
  cells: readonly PaneCell[] | undefined,
  op: Extract<LayoutOp, { kind: "resize" }>,
): PaneCell[] {
  const old = cells?.find((cell) => cell.paneId === op.paneId);
  return [
    ...(cells ?? []).filter((cell) => cell.paneId !== op.paneId),
    {
      paneId: op.paneId,
      x: old?.x ?? 0,
      y: old?.y ?? 0,
      cols: op.cols,
      rows: op.rows,
    },
  ];
}

function nextCells(
  observed: Observation,
  ops: readonly LayoutOp[],
  previous: AppliedLayout | undefined,
): readonly PaneCell[] | undefined {
  if (observed.cells !== undefined) return observed.cells;
  let cells =
    previous?.cells === undefined
      ? undefined
      : rescale(previous.cells, previous.hostSize, observed.hostSize);
  for (const op of ops) {
    if (op.kind === "geometry") cells = [...op.cells];
    if (op.kind === "resize") cells = resized(cells, op);
  }
  return cells;
}

/**
 * Record the arrangement after `applied` operations succeeded and the host was
 * re-observed, carrying explicit-request markers so they are not replayed.
 */
export interface RecordOptions {
  /**
   * Adopt panes that are not yet known (after reporting drift). Otherwise
   * unknown panes stay out of the record so an unbound reservation's
   * exemption cannot make a user's pane permanently known.
   */
  readonly adoptUnknown?: boolean;
}

export function recordApplied(
  observed: Observation,
  applied: readonly LayoutOp[],
  desired: DesiredLayout,
  previous: AppliedLayout | undefined,
  options: RecordOptions = {},
): AppliedLayout {
  const keep = (paneId: string): boolean =>
    options.adoptUnknown === true ||
    isKnownPane(desired, observed.hostPaneId, previous, paneId);
  const has = (kind: LayoutOp["kind"]): boolean =>
    applied.some((op) => op.kind === kind);
  const native = applied.findLast((op) => op.kind === "native");
  const keepNative = !has("geometry") && previous?.native !== undefined;
  const cells = nextCells(observed, applied, previous)?.filter((cell) =>
    keep(cell.paneId),
  );
  const focusSeq = has("focus") ? desired.focus?.seq : previous?.focusSeq;
  const zoomSeq = has("zoom") ? desired.zoom?.seq : previous?.zoomSeq;
  const nativeName =
    native?.kind === "native"
      ? native.name
      : keepNative
        ? previous?.native
        : undefined;
  return {
    hostSize: observed.hostSize,
    region: observed.region.filter(keep),
    parked: [...observed.parked],
    elsewhere: [...observed.elsewhere],
    zoomed: observed.zoomed,
    restored:
      has("restore") || (desired.restore && previous?.restored === true),
    ...(cells === undefined ? {} : { cells }),
    ...(nativeName === undefined ? {} : { native: nativeName }),
    ...(focusSeq === undefined ? {} : { focusSeq }),
    ...(zoomSeq === undefined ? {} : { zoomSeq }),
  };
}
