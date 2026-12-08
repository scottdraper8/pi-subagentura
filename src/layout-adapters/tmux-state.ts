/**
 * tmux layout adapter building blocks: version gating, the command runner
 * seam, parsing the server state from one `list-panes -a`, snapshots,
 * managed-region observation, and the compare-and-swap command builders.
 * Operation planning and the adapter itself live in tmux.ts.
 */

import { execFile, execFileSync } from "node:child_process";
import { assertNever } from "../assert-never";
import {
  NO_LAYOUT_CAPABILITIES,
  type LayoutCapabilities,
  type PaneCell,
} from "../layout-core";
import {
  isLayoutSnapshot,
  type AdapterFailure,
  type AdapterObservation,
  type LayoutHost,
  type LayoutSnapshot,
  type ManualReason,
} from "../layout-adapter-contract";
// From the contracts leaf, not the tmux backend, so the layout modules stay
// importable wherever the backend itself is replaced.
import {
  TMUX_PARKING_WINDOW_NAME,
  TMUX_PARKING_WINDOW_OPTION,
} from "../multiplexer-contracts";
import {
  intersects,
  layoutPanes,
  normalizeCells,
  parseLayout,
  resolveRegion,
  scaleLayout,
  serializeLayout,
  type CloseReflow,
  type LayoutNode,
  type ParsedLayout,
  type Rect,
  type Region,
} from "./tmux-layout";

// ---------------------------------------------------------------------------
// Versions
// ---------------------------------------------------------------------------

export interface TmuxVersion {
  readonly major: number;
  readonly minor: number;
}

/**
 * Oldest supported tmux: `#{P:}` pane loops, `#{==:}` comparisons, `-l N%`
 * sizes, and `if-shell -F` all predate it. CI runs an older tmux than 3.8.
 */
export const TMUX_LAYOUT_MIN_VERSION: TmuxVersion = { major: 3, minor: 2 };
/**
 * Closed cells give their space to the next sibling from this version
 * (layout_cell_get_neighbour); through 3.7c the previous sibling gets it.
 */
export const TMUX_NEXT_REFLOW_VERSION: TmuxVersion = { major: 3, minor: 8 };
/** Floating panes (legacy `<...>` layout section from 3.7, JSON from 3.8). */
export const TMUX_FLOATING_PANES_VERSION: TmuxVersion = { major: 3, minor: 7 };
/** `main-*-mirrored` native layouts. */
export const TMUX_MIRRORED_LAYOUTS_VERSION: TmuxVersion = {
  major: 3,
  minor: 5,
};

export const BASE_NATIVE_LAYOUTS = [
  "even-horizontal",
  "even-vertical",
  "main-horizontal",
  "main-vertical",
  "tiled",
] as const;
export const MIRRORED_NATIVE_LAYOUTS = [
  "main-horizontal-mirrored",
  "main-vertical-mirrored",
] as const;
export const ALL_NATIVE_LAYOUTS: ReadonlySet<string> = new Set([
  ...BASE_NATIVE_LAYOUTS,
  ...MIRRORED_NATIVE_LAYOUTS,
]);

/** Parse `tmux -V`; development builds count as the newest release. */
export function parseTmuxVersion(output: string): TmuxVersion | undefined {
  const text = output.trim();
  if (/^tmux (master|openbsd-[\d.]+)$/.test(text)) {
    return { major: Number.MAX_SAFE_INTEGER, minor: 0 };
  }
  const match = /^tmux (?:next-)?(\d{1,3})\.(\d{1,3})[a-z]?(?:-rc\d*)?$/.exec(
    text,
  );
  if (match === null) return undefined;
  return { major: Number(match[1]), minor: Number(match[2]) };
}

/** Parse the server's `#{version}` format value (`3.4`, `3.2a`, `next-3.6`). */
export function parseServerVersion(value: string): TmuxVersion | undefined {
  return parseTmuxVersion(`tmux ${value.trim()}`);
}

export function versionAtLeast(
  version: TmuxVersion,
  minimum: TmuxVersion,
): boolean {
  return (
    version.major > minimum.major ||
    (version.major === minimum.major && version.minor >= minimum.minor)
  );
}

export function reflowFor(version: TmuxVersion | undefined): CloseReflow {
  return version !== undefined &&
    versionAtLeast(version, TMUX_NEXT_REFLOW_VERSION)
    ? "next"
    : "previous";
}

export function tmuxLayoutCapabilities(
  version: TmuxVersion | undefined,
): LayoutCapabilities {
  if (
    version === undefined ||
    !versionAtLeast(version, TMUX_LAYOUT_MIN_VERSION)
  )
    return NO_LAYOUT_CAPABILITIES;
  const mirrored = versionAtLeast(version, TMUX_MIRRORED_LAYOUTS_VERSION);
  return Object.freeze({
    placement: "anchor",
    directions: Object.freeze(["right", "down", "left", "up"] as const),
    placementSize: true,
    hiddenCreate: true,
    observe: "geometry",
    park: true,
    unpark: true,
    swap: true,
    resize: true,
    zoom: true,
    focus: true,
    applyGeometry: true,
    nativeLayouts: Object.freeze([
      ...BASE_NATIVE_LAYOUTS,
      ...(mirrored ? MIRRORED_NATIVE_LAYOUTS : []),
    ]),
    stack: false,
    atomicBatch: false,
    conditionalApply: true,
    focusNeutral: true,
    restore: "exact",
  });
}

// ---------------------------------------------------------------------------
// Command runner
// ---------------------------------------------------------------------------

export type TmuxCommandErrorKind = "timeout" | "aborted" | "missing" | "failed";

/** A tmux invocation failed; never carries tmux output. */
export class TmuxCommandError extends Error {
  constructor(readonly kind: TmuxCommandErrorKind) {
    super(`tmux command ${kind}`);
  }
}

/** Runs `tmux <args>`; tests inject a simulator. */
export interface TmuxRunner {
  run(
    args: readonly string[],
    options: { readonly timeoutMs: number; readonly signal?: AbortSignal },
  ): Promise<string>;
  runSync(
    args: readonly string[],
    options: { readonly timeoutMs: number },
  ): string;
}

export const MAX_OUTPUT_BYTES = 4 * 1024 * 1024;

export function classify(error: unknown): TmuxCommandError {
  const record = (error ?? {}) as {
    code?: unknown;
    name?: unknown;
    killed?: unknown;
    signal?: unknown;
  };
  if (record.name === "AbortError" || record.code === "ABORT_ERR") {
    return new TmuxCommandError("aborted");
  }
  if (record.code === "ENOENT") return new TmuxCommandError("missing");
  if (record.code === "ETIMEDOUT" || record.killed === true) {
    return new TmuxCommandError("timeout");
  }
  return new TmuxCommandError("failed");
}

export const execTmuxRunner: TmuxRunner = {
  run(args, options) {
    return new Promise((resolve, reject) => {
      execFile(
        "tmux",
        [...args],
        {
          encoding: "utf8",
          timeout: options.timeoutMs,
          maxBuffer: MAX_OUTPUT_BYTES,
          ...(options.signal === undefined ? {} : { signal: options.signal }),
        },
        (error, stdout) => {
          if (error) reject(classify(error));
          else resolve(stdout);
        },
      );
    });
  },
  runSync(args, options) {
    try {
      return execFileSync("tmux", [...args], {
        encoding: "utf8",
        timeout: options.timeoutMs,
        maxBuffer: MAX_OUTPUT_BYTES,
        stdio: ["ignore", "pipe", "ignore"],
      });
    } catch (error) {
      throw classify(error);
    }
  },
};

export function route(host: LayoutHost): string[] {
  if (host.server !== undefined) return ["-S", host.server];
  if (host.socketName !== undefined) return ["-L", host.socketName];
  return [];
}

export function failureOf(error: unknown): AdapterFailure {
  if (error instanceof TmuxCommandError) {
    switch (error.kind) {
      case "timeout":
        return "timeout";
      case "aborted":
        return "aborted";
      case "missing":
      case "failed":
        return "command-failed";
      default:
        return assertNever(error.kind);
    }
  }
  // Parse errors, and anything else unexpected in what tmux returned, are
  // reported as a closed reason: adapters never reject.
  return "malformed";
}

// ---------------------------------------------------------------------------
// State reading
// ---------------------------------------------------------------------------

/** Window option marking a host's shared parking window. */
export const PARKING_OPTION = TMUX_PARKING_WINDOW_OPTION;
export const DEFAULT_PARKING_WINDOW_NAME = TMUX_PARKING_WINDOW_NAME;

const PANE_FIELD_COUNT = 15;

/**
 * Fields for one `list-panes -a` row. The parking tag is compared inside
 * tmux, so other windows' option values (which may hold tabs or newlines)
 * never reach the output; `window_layout` comes last.
 */
function paneFields(hostPaneId: string): string[] {
  return [
    "#{pane_id}",
    "#{pane_index}",
    "#{session_id}",
    "#{window_id}",
    "#{pane_left}",
    "#{pane_top}",
    "#{pane_width}",
    "#{pane_height}",
    "#{pane_active}",
    "#{window_active}",
    "#{session_attached}",
    "#{window_zoomed_flag}",
    "#{pane_floating_flag}",
    `#{?#{==:#{${PARKING_OPTION}},${hostPaneId}},1,0}`,
    "#{window_layout}",
  ];
}

/**
 * One fingerprint entry per pane, expanded by tmux for CAS. `pane_index`
 * carries the list order: tmux 3.8 loops over panes in creation order by
 * default while older versions loop in list order, so the guard matches
 * entries individually instead of comparing the loop output positionally.
 */
export const FINGERPRINT_LOOP =
  "#{P:#{pane_id}=#{pane_index}:#{pane_left}:#{pane_top}:#{pane_width}:#{pane_height}:#{pane_active}_}";

export function listPanesArgs(hostPaneId: string): string[] {
  if (!/^%\d{1,9}$/.test(hostPaneId)) throw new MalformedState("bad host");
  return ["list-panes", "-a", "-F", paneFields(hostPaneId).join("\t")];
}

export class MalformedState extends Error {}

export interface PaneRow {
  readonly paneId: string;
  readonly index: number;
  readonly sessionId: string;
  readonly windowId: string;
  readonly rect: Rect;
  readonly active: boolean;
  /** This row's window is its session's current window. */
  readonly windowActive: boolean;
  readonly attached: boolean;
  readonly engaged: boolean;
  readonly zoomed: boolean;
  readonly floating: boolean;
  /** The window is the host's tagged parking window. */
  readonly parking: boolean;
  readonly layout: string;
}

export function count(value: string): number {
  if (!/^\d{1,6}$/.test(value)) throw new MalformedState("bad number");
  return Number(value);
}

export function parseRow(line: string): PaneRow {
  const fields = line.split("\t");
  if (fields.length !== PANE_FIELD_COUNT) {
    throw new MalformedState("bad pane row");
  }
  const [paneId, index, sessionId, windowId, x, y, w, h, active] = fields as [
    string,
    ...string[],
  ];
  const [windowActive, attached, zoomed, floating, parking, layout] =
    fields.slice(9) as [string, string, string, string, string, string];
  if (
    !/^%\d{1,9}$/.test(paneId) ||
    !/^\$\d{1,9}$/.test(sessionId!) ||
    !/^@\d{1,9}$/.test(windowId!)
  ) {
    throw new MalformedState("bad pane identity");
  }
  return {
    paneId,
    index: count(index!),
    sessionId: sessionId!,
    windowId: windowId!,
    rect: { x: count(x!), y: count(y!), w: count(w!), h: count(h!) },
    active: active === "1",
    windowActive: windowActive === "1",
    attached: count(attached) > 0,
    engaged: active === "1" && windowActive === "1" && count(attached) > 0,
    zoomed: zoomed === "1",
    floating: floating === "1",
    parking: parking === "1",
    layout,
  };
}

/** The server as seen from the host pane, read with one `list-panes -a`. */
export interface TmuxState {
  readonly hostPaneId: string;
  readonly sessionId: string;
  readonly windowId: string;
  readonly zoomed: boolean;
  readonly layout: ParsedLayout;
  /** Every pane on the server, first occurrence of linked windows only. */
  readonly panes: readonly PaneRow[];
  /** Host window panes in list order (the select-layout assignment order). */
  readonly windowPanes: readonly PaneRow[];
  readonly engaged: ReadonlySet<string>;
  /** Attached sessions whose current window is the host window. */
  readonly watched: number;
  /** Floating panes of the host window (pane flag or layout section). */
  readonly floating: ReadonlySet<string>;
  /** One `id=index:left:top:width:height:active_` entry per host window pane. */
  readonly entries: readonly string[];
  readonly fingerprint: string;
}

export function parseState(output: string, hostPaneId: string): TmuxState {
  const rows = output
    .split("\n")
    .filter((line) => line.length > 0)
    .map(parseRow);
  const seen = new Set<string>();
  const panes = rows.filter((row) => {
    if (seen.has(row.paneId)) return false;
    seen.add(row.paneId);
    return true;
  });
  const host = panes.find((row) => row.paneId === hostPaneId);
  if (host === undefined) throw new HostGone();
  const windowPanes = panes
    .filter((row) => row.windowId === host.windowId)
    .sort((a, b) => a.index - b.index);
  const entries = windowPanes.map(
    ({ paneId, index, rect, active }) =>
      `${paneId}=${index}:${rect.x}:${rect.y}:${rect.w}:${rect.h}:${active ? 1 : 0}_`,
  );
  const layout = parseLayout(host.layout);
  return {
    hostPaneId,
    sessionId: host.sessionId,
    windowId: host.windowId,
    zoomed: host.zoomed,
    layout,
    panes,
    windowPanes,
    engaged: new Set(rows.filter((r) => r.engaged).map((r) => r.paneId)),
    watched: rows.filter(
      (r) => r.paneId === hostPaneId && r.windowActive && r.attached,
    ).length,
    floating: new Set([
      ...windowPanes.filter((r) => r.floating).map((r) => r.paneId),
      ...layout.floating.map((pane) => pane.paneId),
    ]),
    entries,
    fingerprint: entries.join(""),
  };
}

export class HostGone extends Error {}

/** The tiled panes of the host window in list order. */
export function tiledPanes(state: TmuxState): string[] {
  return state.windowPanes
    .filter((row) => !state.floating.has(row.paneId))
    .map((r) => r.paneId);
}

// ---------------------------------------------------------------------------
// Snapshots and regions
// ---------------------------------------------------------------------------

export interface SnapshotData {
  readonly windowId: string;
  readonly root: LayoutNode;
}

export const SNAPSHOT_DATA_VERSION = 1;

export function encodeSnapshot(
  hostPaneId: string,
  windowId: string,
  root: LayoutNode,
): LayoutSnapshot {
  return {
    schemaVersion: 1,
    mux: "tmux",
    hostPaneId,
    data: JSON.stringify({
      v: SNAPSHOT_DATA_VERSION,
      windowId,
      layout: serializeLayout(root),
    }),
  };
}

export function decodeSnapshot(
  snapshot: LayoutSnapshot,
): SnapshotData | undefined {
  if (!isLayoutSnapshot(snapshot) || snapshot.mux !== "tmux") return undefined;
  try {
    const parsed: unknown = JSON.parse(snapshot.data);
    if (
      typeof parsed !== "object" ||
      parsed === null ||
      Array.isArray(parsed)
    ) {
      return undefined;
    }
    const value = parsed as Record<string, unknown>;
    if (
      value["v"] !== SNAPSHOT_DATA_VERSION ||
      typeof value["windowId"] !== "string" ||
      !/^@\d{1,9}$/.test(value["windowId"]) ||
      typeof value["layout"] !== "string"
    ) {
      return undefined;
    }
    const layout = parseLayout(value["layout"]);
    const hostKnown = layoutPanes(layout.root).some(
      (pane) => pane.paneId === snapshot.hostPaneId,
    );
    if (layout.format !== "legacy" || !hostKnown) return undefined;
    return { windowId: value["windowId"], root: layout.root };
  } catch {
    // Corrupt snapshot data (bad JSON or layout) is simply not a snapshot.
    return undefined;
  }
}

export type RegionResult =
  | { readonly ok: true; readonly region: Region }
  | { readonly ok: false; readonly manual: ManualReason };

/** Resolve the managed region; without a snapshot it is the host's cell. */
export function regionOf(
  state: TmuxState,
  snapshot: SnapshotData | undefined,
): RegionResult {
  if (snapshot !== undefined && snapshot.windowId !== state.windowId) {
    return { ok: false, manual: "host-window" };
  }
  const resolved = resolveRegion(
    state.layout.root,
    snapshot?.root ?? state.layout.root,
    state.hostPaneId,
  );
  if (!resolved.ok) return { ok: false, manual: "structure" };
  const rect = resolved.region.rect;
  const floatingRects: Rect[] = [
    ...state.windowPanes.filter((row) => row.floating).map((row) => row.rect),
    ...state.layout.floating,
  ];
  const overlap = floatingRects.some((floating) => intersects(floating, rect));
  if (overlap) return { ok: false, manual: "floating" };
  return { ok: true, region: resolved.region };
}

export function buildObservation(
  state: TmuxState,
  managed: readonly string[],
  snapshot: SnapshotData | undefined,
): AdapterObservation {
  const resolved = regionOf(state, snapshot);
  const rect: Rect = resolved.ok ? resolved.region.rect : state.layout.root;
  const inRegion = new Set(
    (resolved.ok ? resolved.region.panes : layoutPanes(state.layout.root)).map(
      (pane) => pane.paneId,
    ),
  );
  const region = tiledPanes(state).filter((paneId) => inRegion.has(paneId));
  const nodes = layoutPanes(state.layout.root).filter((pane) =>
    inRegion.has(pane.paneId),
  );
  const byId = new Map(state.panes.map((row) => [row.paneId, row]));
  const parked: string[] = [];
  const elsewhere: string[] = [];
  for (const paneId of managed) {
    const row = byId.get(paneId);
    if (row === undefined || inRegion.has(paneId)) continue;
    const parking = row.windowId !== state.windowId && row.parking;
    (parking ? parked : elsewhere).push(paneId);
  }
  const engagedManaged = managed.find((paneId) => state.engaged.has(paneId));
  const engagedPaneId =
    engagedManaged ??
    (state.engaged.has(state.hostPaneId) ? state.hostPaneId : undefined);
  return {
    hostPaneId: state.hostPaneId,
    hostSize: { cols: rect.w, rows: rect.h },
    region,
    parked,
    elsewhere,
    cells: orderCells(normalizeCells(nodes, rect), region),
    zoomed: state.zoomed,
    regionIsWindow: resolved.ok && resolved.region.whole,
    fingerprint: state.fingerprint,
    ...(engagedPaneId === undefined ? {} : { engagedPaneId }),
    ...(resolved.ok ? {} : { manual: resolved.manual }),
  };
}

export function orderCells(
  cells: readonly PaneCell[],
  order: readonly string[],
): PaneCell[] {
  return [...cells].sort(
    (a, b) => order.indexOf(a.paneId) - order.indexOf(b.paneId),
  );
}

/** The original layout fitted to the current window, if the panes match. */
export function restoreTarget(
  state: TmuxState,
  snapshot: SnapshotData,
):
  | { readonly ok: true; readonly root: LayoutNode }
  | { readonly ok: false; readonly reason: "mismatch" | "zoomed" } {
  if (state.zoomed) return { ok: false, reason: "zoomed" };
  if (snapshot.windowId !== state.windowId) {
    return { ok: false, reason: "mismatch" };
  }
  const original = layoutPanes(snapshot.root).map((pane) => pane.paneId);
  const current = tiledPanes(state);
  const same =
    original.length === current.length &&
    original.every((paneId, index) => paneId === current[index]);
  if (!same) return { ok: false, reason: "mismatch" };
  const { w, h } = state.layout.root;
  const root =
    snapshot.root.w === w && snapshot.root.h === h
      ? snapshot.root
      : scaleLayout(snapshot.root, w, h);
  return root === undefined
    ? { ok: false, reason: "mismatch" }
    : { ok: true, root };
}

// ---------------------------------------------------------------------------
// Commands
// ---------------------------------------------------------------------------

export const CAS_MISMATCH_MARKER = "pi-subagentura-layout-cas-mismatch";

/**
 * Quote one argument for tmux's command parser inside an if-shell branch.
 * Single quotes disable `$` expansion and escapes on every supported
 * version; values are pane, window, and session ids, option names, layout
 * strings, and validated window names, none of which contain a quote.
 */
export function quote(value: string): string {
  if (value.includes("'") || /[\n\r]/.test(value)) {
    throw new MalformedState("unquotable tmux argument");
  }
  return `'${value}'`;
}

/** A pane outside the host window that a guarded command list moves. */
export interface OutsidePane {
  readonly paneId: string;
  readonly windowId: string;
  /** Named by an explicit command, so being engaged does not stop it. */
  readonly allowEngaged: boolean;
}

/**
 * Empty when `pane` is still in its window and (unless allowed) not the
 * active pane of an attached session's current window; `X` otherwise.
 * Loops over every session, window, and pane, since a format cannot
 * address a pane outside its target directly.
 */
function outsideTerm(pane: OutsidePane): string {
  const engaged =
    "#{?#{pane_active},#{?#{window_active},#{?#{session_attached},X,},},}";
  const where = `#{?#{==:#{window_id},${pane.windowId}},${pane.allowEngaged ? "" : engaged},X}`;
  const loop = `#{S:#{W:#{P:#{?#{==:#{pane_id},${pane.paneId}},${where},}}}}`;
  return `#{==:${loop},}`;
}

/**
 * Compare-and-swap guard, evaluated against the host pane. It holds only if,
 * since the observation:
 * - the legacy layout's four-hex checksum prefix is unchanged (tmux 3.8 JSON
 *   layouts have none);
 * - every host window pane keeps its index, geometry, and active flag, and
 *   no pane appeared (each entry is matched on its own, because tmux 3.8
 *   loops over panes in creation order and older versions in list order);
 * - the window's zoom flag is unchanged;
 * - the same number of attached sessions are looking at the host window;
 * - each pane outside the window is where it was and not newly engaged.
 * No value contains a comma or glob character, so no raw layout string
 * appears inside `#{==:...}`.
 */
export function casCondition(
  state: TmuxState,
  outside: readonly OutsidePane[] = [],
): string {
  const watched = `#{S:#{W:#{?#{==:#{window_id},${state.windowId}},#{?#{window_active},#{?#{session_attached},1,},},}}}`;
  const terms = [
    ...state.entries.map((entry) => `#{m:*_${entry}*,_${FINGERPRINT_LOOP}}`),
    `#{==:#{window_panes},${state.entries.length}}`,
    `#{==:#{window_zoomed_flag},${state.zoomed ? 1 : 0}}`,
    `#{==:${watched},${"1".repeat(state.watched)}}`,
    ...outside.map(outsideTerm),
  ];
  const all = `#{==:${terms.join("")},${"1".repeat(terms.length)}}`;
  const checksum = state.layout.checksum;
  return checksum === undefined
    ? all
    : `#{?#{==:#{=4:window_layout},${checksum}},${all},0}`;
}

/** `select-layout` behind the CAS guard, as one tmux invocation. */
export function guardedLayoutArgs(state: TmuxState, layout: string): string[] {
  return guardedListArgs(state, [
    ["select-layout", "-t", state.hostPaneId, layout],
  ]);
}

/**
 * A command list that runs only if the host window (and every listed pane
 * outside it) is still as observed; otherwise tmux prints the marker.
 */
export function guardedListArgs(
  state: TmuxState,
  commands: readonly (readonly string[])[],
  outside: readonly OutsidePane[] = [],
): string[] {
  return [
    "if-shell",
    "-F",
    "-t",
    state.hostPaneId,
    casCondition(state, outside),
    commands
      .map(([name, ...args]) => [name, ...args.map(quote)].join(" "))
      .join(" ; "),
    `display-message -p ${CAS_MISMATCH_MARKER}`,
  ];
}

export function splitFlags(
  direction: "right" | "down" | "left" | "up",
): string[] {
  switch (direction) {
    case "right":
      return ["-h"];
    case "left":
      return ["-h", "-b"];
    case "down":
      return ["-v"];
    case "up":
      return ["-v", "-b"];
    default:
      return assertNever(direction);
  }
}
