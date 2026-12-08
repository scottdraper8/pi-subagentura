/**
 * WezTerm layout adapter building blocks: the `wezterm cli` runner seam,
 * help-contract feature probing, parsing `list --format json` and
 * `list-clients --format json`, snapshots, and managed-region observation.
 * Operation planning and the adapter itself live in wezterm.ts.
 *
 * WezTerm has no compare-and-swap, so every mutation is planned from a fresh
 * read immediately before it is sent, and the adapter treats the listing as
 * the only source of truth.
 */

import { execFile, execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { assertNever } from "../assert-never";
import {
  NO_LAYOUT_CAPABILITIES,
  type Direction,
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
import { isMuxSocketPath } from "../multiplexer-contracts";

// ---------------------------------------------------------------------------
// Runner
// ---------------------------------------------------------------------------

export type WezTermCommandErrorKind =
  | "timeout"
  | "aborted"
  | "missing"
  | "failed";

export class WezTermCommandError extends Error {
  constructor(readonly kind: WezTermCommandErrorKind) {
    super(`wezterm command ${kind}`);
  }
}

/**
 * Runs `wezterm cli --no-auto-start <args>` against the mux server at
 * `server` (`WEZTERM_UNIX_SOCKET`). Rejects or throws `WezTermCommandError`.
 */
export interface WezTermRunner {
  run(
    args: readonly string[],
    options: {
      readonly server: string;
      readonly timeoutMs: number;
      readonly signal?: AbortSignal;
    },
  ): Promise<string>;
  runSync(
    args: readonly string[],
    options: { readonly server: string; readonly timeoutMs: number },
  ): string;
}

export const MAX_OUTPUT_BYTES = 4 * 1024 * 1024;

export function classify(error: unknown): WezTermCommandError {
  const record = (error ?? {}) as {
    code?: unknown;
    name?: unknown;
    killed?: unknown;
  };
  if (record.name === "AbortError" || record.code === "ABORT_ERR") {
    return new WezTermCommandError("aborted");
  }
  if (record.code === "ENOENT") return new WezTermCommandError("missing");
  if (record.code === "ETIMEDOUT" || record.killed === true) {
    return new WezTermCommandError("timeout");
  }
  return new WezTermCommandError("failed");
}

function cliArgs(args: readonly string[]): string[] {
  return ["cli", "--no-auto-start", ...args];
}

function socketEnv(server: string): NodeJS.ProcessEnv {
  // Plain help and listings: no ANSI styling in probed output.
  return { ...process.env, WEZTERM_UNIX_SOCKET: server, NO_COLOR: "1" };
}

export const execWezTermRunner: WezTermRunner = {
  run(args, options) {
    return new Promise((resolve, reject) => {
      const child = execFile(
        "wezterm",
        cliArgs(args),
        {
          encoding: "utf8",
          timeout: options.timeoutMs,
          maxBuffer: MAX_OUTPUT_BYTES,
          shell: false,
          env: socketEnv(options.server),
          ...(options.signal === undefined ? {} : { signal: options.signal }),
        },
        (error, stdout) => {
          if (error) reject(classify(error));
          else resolve(stdout);
        },
      );
      child?.stdin?.end();
    });
  },
  runSync(args, options) {
    try {
      return execFileSync("wezterm", cliArgs(args), {
        encoding: "utf8",
        timeout: options.timeoutMs,
        maxBuffer: MAX_OUTPUT_BYTES,
        shell: false,
        env: socketEnv(options.server),
        stdio: ["ignore", "pipe", "ignore"],
      });
    } catch (error) {
      throw classify(error);
    }
  },
};

export function failureOf(error: unknown): AdapterFailure {
  if (error instanceof WezTermCommandError) {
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
  if (error instanceof HostGone) return "host-gone";
  // Parse errors and anything else unexpected in what WezTerm returned.
  return "malformed";
}

export class MalformedState extends Error {}
export class HostGone extends Error {}

/** The host must name a numeric pane on a socket path. */
export function validHost(host: LayoutHost): host is LayoutHost & {
  readonly server: string;
} {
  return (
    host.mux === "wezterm" &&
    /^\d{1,10}$/.test(host.hostPaneId) &&
    isMuxSocketPath(host.server)
  );
}

// ---------------------------------------------------------------------------
// Feature probing (help contract plus listing fields)
// ---------------------------------------------------------------------------

export interface WezTermFeatures {
  /** `wezterm cli` subcommands listed by `--help`. */
  readonly commands: ReadonlySet<string>;
  readonly splitFlags: ReadonlySet<string>;
  readonly moveFlags: ReadonlySet<string>;
  readonly zoomFlags: ReadonlySet<string>;
  readonly activateFlags: ReadonlySet<string>;
  /** Every listed pane carries `left_col`, `top_row`, and `size`. */
  readonly geometry: boolean;
  /** Every listed pane carries `is_active`. */
  readonly activeField: boolean;
  /** Every listed pane carries `is_zoomed`. */
  readonly zoomField: boolean;
}

const MAX_HELP_BYTES = 256 * 1024;

/** Subcommand names from the `Commands:` section of clap help output. */
export function parseHelpCommands(output: string): Set<string> {
  const commands = new Set<string>();
  let inCommands = false;
  for (const line of output.slice(0, MAX_HELP_BYTES).split(/\r?\n/)) {
    if (/^\S.*:\s*$/.test(line)) {
      inCommands = /^(?:Commands|SUBCOMMANDS):\s*$/i.test(line);
      continue;
    }
    if (!inCommands) continue;
    // Subcommands sit at exactly two spaces; deeper lines continue a
    // description and may start with any word.
    const match = /^ {2}([a-z][a-z0-9-]{0,63})(?:\s|$)/.exec(line);
    if (match !== null) commands.add(match[1]!);
  }
  return commands;
}

/** Long flags named anywhere in a subcommand's help output. */
export function parseHelpFlags(output: string): Set<string> {
  const flags = new Set<string>();
  const pattern = /(?:^|[\s,[])--([a-z][a-z0-9-]{0,63})\b/gm;
  for (const match of output.slice(0, MAX_HELP_BYTES).matchAll(pattern)) {
    flags.add(`--${match[1]}`);
  }
  return flags;
}

/** `split-pane` flag for each creation direction. */
export const SPLIT_DIRECTION_FLAGS: Readonly<Record<Direction, string>> =
  Object.freeze({
    right: "--right",
    left: "--left",
    down: "--bottom",
    up: "--top",
  });

const DIRECTION_ORDER: readonly Direction[] = ["right", "down", "left", "up"];

export interface WezTermCapabilityOptions {
  /**
   * Allow focus-neutral parking. Off by default: that
   * `move-pane-to-new-tab` leaves the active tab alone is not yet verified
   * against a real WezTerm, and the after-the-fact focus check cannot see
   * every tab switch (GUI focus updates asynchronously).
   */
  readonly parkEnabled?: boolean;
  /** Parking was observed to move focus on this server. */
  readonly parkLatched?: boolean;
}

/**
 * Capabilities from the probed CLI:
 *
 * - placement: `split-pane --pane-id` creation, as today's visible split;
 * - observation of the managed region (geometry when listed);
 * - restore: structural (see `LayoutAdapter.apply`), nothing is sent;
 * - park (opt-in only): `move-pane-to-new-tab --window-id`;
 * - focus and zoom: explicit user commands, offered only while the adapter's
 *   operations are focus-neutral, because the reconciler plans nothing
 *   otherwise.
 *
 * Disabled: hidden creation (whether `spawn` switches tabs is unverified),
 * unpark and swap (`split-pane --move-pane-id` activates the inserted
 * pane), resize and geometry (`adjust-pane-size` acts on the tab's active
 * pane), and native layouts (none exist).
 */
export function weztermLayoutCapabilities(
  features: WezTermFeatures | undefined,
  options: WezTermCapabilityOptions = {},
): LayoutCapabilities {
  if (
    features === undefined ||
    !features.commands.has("list") ||
    !features.commands.has("split-pane")
  ) {
    return NO_LAYOUT_CAPABILITIES;
  }
  const directions = DIRECTION_ORDER.filter((direction) =>
    features.splitFlags.has(SPLIT_DIRECTION_FLAGS[direction]),
  );
  const canPlace =
    directions.length > 0 && features.splitFlags.has("--pane-id");
  const park =
    options.parkEnabled === true &&
    options.parkLatched !== true &&
    features.commands.has("list-clients") &&
    features.commands.has("move-pane-to-new-tab") &&
    features.moveFlags.has("--pane-id") &&
    features.moveFlags.has("--window-id") &&
    features.activeField &&
    features.zoomField;
  const zoom =
    park &&
    features.commands.has("zoom-pane") &&
    features.zoomFlags.has("--pane-id") &&
    features.zoomFlags.has("--zoom") &&
    features.zoomFlags.has("--unzoom");
  const focus =
    park &&
    features.commands.has("activate-pane") &&
    features.activateFlags.has("--pane-id");
  return Object.freeze({
    placement: canPlace ? "anchor" : "none",
    directions: Object.freeze(canPlace ? directions : []),
    placementSize: canPlace && features.splitFlags.has("--percent"),
    hiddenCreate: false,
    observe: features.geometry ? "geometry" : "membership",
    park,
    unpark: false,
    swap: false,
    resize: false,
    zoom,
    focus,
    applyGeometry: false,
    nativeLayouts: Object.freeze([]),
    stack: false,
    atomicBatch: false,
    conditionalApply: false,
    focusNeutral: park,
    restore: "structural",
  });
}

// ---------------------------------------------------------------------------
// State reading
// ---------------------------------------------------------------------------

export interface Rect {
  readonly x: number;
  readonly y: number;
  readonly w: number;
  readonly h: number;
}

export interface WezTermPane {
  readonly paneId: string;
  readonly tabId: string;
  readonly windowId: string;
  /** Tab-relative rectangle; absent when the listing lacks geometry. */
  readonly rect?: Rect;
  readonly size?: { readonly cols: number; readonly rows: number };
  readonly active?: boolean;
  readonly zoomed?: boolean;
}

const MAX_PANES = 4096;

function id(value: unknown): string {
  if (!Number.isSafeInteger(value) || (value as number) < 0) {
    throw new MalformedState("id");
  }
  return String(value);
}

function extent(value: unknown, min: number): number | undefined {
  if (value === undefined) return undefined;
  if (
    !Number.isSafeInteger(value) ||
    (value as number) < min ||
    (value as number) > 100_000
  ) {
    throw new MalformedState("extent");
  }
  return value as number;
}

function flag(value: unknown): boolean | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== "boolean") throw new MalformedState("flag");
  return value;
}

function parseJson(output: string): unknown {
  try {
    return JSON.parse(output);
  } catch {
    throw new MalformedState("json");
  }
}

/** Parse `wezterm cli list --format json`; throws `MalformedState`. */
export function parsePanes(output: string): WezTermPane[] {
  const value = parseJson(output);
  if (!Array.isArray(value) || value.length > MAX_PANES) {
    throw new MalformedState("list");
  }
  const seen = new Set<string>();
  return value.map((row: unknown) => {
    if (row === null || typeof row !== "object" || Array.isArray(row)) {
      throw new MalformedState("row");
    }
    const record = row as Record<string, unknown>;
    const paneId = id(record["pane_id"]);
    if (seen.has(paneId)) throw new MalformedState("duplicate");
    seen.add(paneId);
    const sizeValue = record["size"];
    let size: { cols: number; rows: number } | undefined;
    if (sizeValue !== undefined) {
      if (
        sizeValue === null ||
        typeof sizeValue !== "object" ||
        Array.isArray(sizeValue)
      ) {
        throw new MalformedState("size");
      }
      const sizeRecord = sizeValue as Record<string, unknown>;
      const cols = extent(sizeRecord["cols"], 1);
      const rows = extent(sizeRecord["rows"], 1);
      if (cols === undefined || rows === undefined) {
        throw new MalformedState("size");
      }
      size = { cols, rows };
    }
    const left = extent(record["left_col"], 0);
    const top = extent(record["top_row"], 0);
    const active = flag(record["is_active"]);
    const zoomed = flag(record["is_zoomed"]);
    return {
      paneId,
      tabId: id(record["tab_id"]),
      windowId: id(record["window_id"]),
      ...(size === undefined ? {} : { size }),
      ...(size === undefined || left === undefined || top === undefined
        ? {}
        : { rect: { x: left, y: top, w: size.cols, h: size.rows } }),
      ...(active === undefined ? {} : { active }),
      ...(zoomed === undefined ? {} : { zoomed }),
    };
  });
}

/**
 * Panes focused by attached GUI clients, from `list-clients --format json`;
 * undefined when the listing is unusable.
 */
export function parseFocused(output: string): Set<string> | undefined {
  let value: unknown;
  try {
    value = JSON.parse(output);
  } catch {
    // Unparsable client listings mean focus is unknown, not "no clients".
    return undefined;
  }
  if (!Array.isArray(value) || value.length > 256) return undefined;
  const focused = new Set<string>();
  for (const client of value) {
    if (client === null || typeof client !== "object") return undefined;
    const pane = (client as Record<string, unknown>)["focused_pane_id"];
    if (pane === undefined || pane === null) continue;
    if (!Number.isSafeInteger(pane) || (pane as number) < 0) return undefined;
    focused.add(String(pane));
  }
  return focused;
}

export function featuresFromListing(panes: readonly WezTermPane[]): {
  geometry: boolean;
  activeField: boolean;
  zoomField: boolean;
} {
  const all = (test: (pane: WezTermPane) => boolean): boolean =>
    panes.length > 0 && panes.every(test);
  return {
    geometry: all((pane) => pane.rect !== undefined),
    activeField: all((pane) => pane.active !== undefined),
    zoomField: all((pane) => pane.zoomed !== undefined),
  };
}

export interface WezTermState {
  readonly hostPaneId: string;
  readonly host: WezTermPane;
  readonly panes: readonly WezTermPane[];
  /** The host tab's panes in pane (list) order. */
  readonly tabPanes: readonly WezTermPane[];
  /** Panes GUI clients focus; undefined when unknown. */
  readonly focused: ReadonlySet<string> | undefined;
  readonly zoomed: boolean;
  readonly fingerprint: string;
}

export function parseState(
  listOutput: string,
  clientsOutput: string | undefined,
  hostPaneId: string,
): WezTermState {
  const panes = parsePanes(listOutput);
  const host = panes.find((pane) => pane.paneId === hostPaneId);
  if (host === undefined) throw new HostGone();
  const tabPanes = panes.filter((pane) => pane.tabId === host.tabId);
  const focused =
    clientsOutput === undefined ? undefined : parseFocused(clientsOutput);
  const zoomed = tabPanes.some((pane) => pane.zoomed === true);
  const fingerprint = createHash("sha256")
    .update(
      JSON.stringify([
        host.windowId,
        host.tabId,
        tabPanes.map((pane) => [
          pane.paneId,
          pane.rect ?? null,
          pane.active ?? null,
          pane.zoomed ?? null,
        ]),
        panes.map((pane) => [pane.paneId, pane.tabId]),
        focused === undefined ? null : [...focused].sort(),
      ]),
    )
    .digest("hex")
    .slice(0, 32);
  return { hostPaneId, host, panes, tabPanes, focused, zoomed, fingerprint };
}

/**
 * Whether moving `paneId` could change what the user looks at: a GUI client
 * focuses it, or it is (or may be) its tab's active pane.
 */
export function isEngaged(state: WezTermState, paneId: string): boolean {
  if (state.focused?.has(paneId) === true) return true;
  const pane = state.panes.find((candidate) => candidate.paneId === paneId);
  return pane?.active !== false;
}

/**
 * Whether a focus change can be detected at all: a GUI client reports its
 * focused pane and looks at the host's window. Without that, a tab switch
 * would go unnoticed, so focus-neutral operations are refused.
 */
export function focusVerifiable(state: WezTermState): boolean {
  if (state.focused === undefined || state.focused.size === 0) return false;
  return [...state.focused].some((paneId) =>
    state.panes.some(
      (pane) => pane.paneId === paneId && pane.windowId === state.host.windowId,
    ),
  );
}

/** The focus facts a focus-neutral operation must leave unchanged. */
export function focusSignature(state: WezTermState): string {
  const active = state.tabPanes.find((pane) => pane.active === true);
  return JSON.stringify([
    state.focused === undefined ? null : [...state.focused].sort(),
    active?.paneId ?? null,
    state.zoomed,
  ]);
}

// ---------------------------------------------------------------------------
// Snapshots
// ---------------------------------------------------------------------------

export interface SnapshotData {
  readonly windowId: string;
  readonly tabId: string;
  /** Host-tab panes outside the managed region when it was taken. */
  readonly outside: readonly string[];
  /** The region's size then, when the tab was unzoomed and it was known. */
  readonly size?: HostSize;
}

export interface HostSize {
  readonly cols: number;
  readonly rows: number;
}

export const SNAPSHOT_DATA_VERSION = 1;

export function encodeSnapshot(
  hostPaneId: string,
  data: SnapshotData,
): LayoutSnapshot {
  return {
    schemaVersion: 1,
    mux: "wezterm",
    hostPaneId,
    data: JSON.stringify({ v: SNAPSHOT_DATA_VERSION, ...data }),
  };
}

const NUMERIC_ID = /^\d{1,10}$/;

export function decodeSnapshot(
  snapshot: LayoutSnapshot,
): SnapshotData | undefined {
  if (!isLayoutSnapshot(snapshot) || snapshot.mux !== "wezterm") {
    return undefined;
  }
  let value: unknown;
  try {
    value = JSON.parse(snapshot.data);
  } catch {
    // Corrupt persisted data is reported as an invalid snapshot.
    return undefined;
  }
  if (value === null || typeof value !== "object") return undefined;
  const record = value as Record<string, unknown>;
  const outside = record["outside"];
  const size = decodeSize(record["size"]);
  if (size === null) return undefined;
  if (
    record["v"] !== SNAPSHOT_DATA_VERSION ||
    typeof record["windowId"] !== "string" ||
    !NUMERIC_ID.test(record["windowId"]) ||
    typeof record["tabId"] !== "string" ||
    !NUMERIC_ID.test(record["tabId"]) ||
    !Array.isArray(outside) ||
    outside.length > MAX_PANES ||
    outside.some(
      (paneId) => typeof paneId !== "string" || !NUMERIC_ID.test(paneId),
    )
  ) {
    return undefined;
  }
  return {
    windowId: record["windowId"],
    tabId: record["tabId"],
    outside: outside as string[],
    ...(size === undefined ? {} : { size }),
  };
}

/** A persisted size; undefined when absent, null when invalid. */
function decodeSize(value: unknown): HostSize | undefined | null {
  if (value === undefined) return undefined;
  if (value === null || typeof value !== "object") return null;
  const { cols, rows } = value as Record<string, unknown>;
  const valid = (extent: unknown): extent is number =>
    Number.isSafeInteger(extent) &&
    (extent as number) > 0 &&
    (extent as number) <= 100_000;
  return valid(cols) && valid(rows) ? { cols, rows } : null;
}

/** Snapshot data with `exclude` (pre-existing agent panes) left in the region. */
export function snapshotData(
  state: WezTermState,
  exclude: readonly string[],
): SnapshotData {
  const inside = new Set([state.hostPaneId, ...exclude]);
  const data: SnapshotData = {
    windowId: state.host.windowId,
    tabId: state.host.tabId,
    outside: state.tabPanes
      .map((pane) => pane.paneId)
      .filter((paneId) => !inside.has(paneId)),
  };
  const size = regionSize(state, regionOf(state, data));
  return size === undefined ? data : { ...data, size };
}

/**
 * The managed region's size from the current listing. Undefined while the
 * host tab is zoomed (the listing then describes the zoomed pane, not the
 * region) or when the region spans panes without listed geometry.
 */
export function regionSize(
  state: WezTermState,
  resolved: RegionResult,
): HostSize | undefined {
  if (state.zoomed) return undefined;
  const { region } = resolved;
  if (resolved.ok && region.rect !== undefined) {
    return { cols: region.rect.w, rows: region.rect.h };
  }
  const only = region.panes.length === 1 ? region.panes[0] : undefined;
  return only?.paneId === state.hostPaneId ? only.size : undefined;
}

// ---------------------------------------------------------------------------
// Managed region
// ---------------------------------------------------------------------------

export interface Region {
  /** Region panes in pane order, the host included. */
  readonly panes: readonly WezTermPane[];
  /** Bounding rectangle in tab coordinates, when geometry is known. */
  readonly rect?: Rect;
  /** True when the region is the whole host tab. */
  readonly whole: boolean;
}

export type RegionResult =
  | { readonly ok: true; readonly region: Region }
  | {
      readonly ok: false;
      readonly manual: ManualReason;
      /** Best-effort membership for the observation. */
      readonly region: Region;
    };

function boundingRect(rects: readonly Rect[]): Rect | undefined {
  if (rects.length === 0) return undefined;
  const x = Math.min(...rects.map((rect) => rect.x));
  const y = Math.min(...rects.map((rect) => rect.y));
  const right = Math.max(...rects.map((rect) => rect.x + rect.w));
  const bottom = Math.max(...rects.map((rect) => rect.y + rect.h));
  return { x, y, w: right - x, h: bottom - y };
}

export function intersects(a: Rect, b: Rect): boolean {
  return (
    a.x < b.x + b.w && b.x < a.x + a.w && a.y < b.y + b.h && b.y < a.y + a.h
  );
}

/**
 * Cells in region coordinates with each separator folded into the pane to
 * its left or above, so the cells tile `rect` exactly.
 */
export function normalizeCells(
  panes: readonly WezTermPane[],
  rect: Rect,
): PaneCell[] {
  return panes.flatMap((pane) => {
    const r = pane.rect;
    if (r === undefined) return [];
    return [
      {
        paneId: pane.paneId,
        x: r.x - rect.x,
        y: r.y - rect.y,
        cols: r.w + (r.x + r.w < rect.x + rect.w ? 1 : 0),
        rows: r.h + (r.y + r.h < rect.y + rect.h ? 1 : 0),
      },
    ];
  });
}

/** Cells tile their region exactly: inside it, no overlaps, full area. */
export function tiles(cells: readonly PaneCell[], rect: Rect): boolean {
  let area = 0;
  for (const [index, cell] of cells.entries()) {
    if (
      cell.x < 0 ||
      cell.y < 0 ||
      cell.x + cell.cols > rect.w ||
      cell.y + cell.rows > rect.h
    ) {
      return false;
    }
    for (const other of cells.slice(index + 1)) {
      if (
        cell.x < other.x + other.cols &&
        other.x < cell.x + cell.cols &&
        cell.y < other.y + other.rows &&
        other.y < cell.y + cell.rows
      ) {
        return false;
      }
    }
    area += cell.cols * cell.rows;
  }
  return area === rect.w * rect.h;
}

/**
 * The managed region: the host pane's original cell, holding the host and
 * every host-tab pane created after the snapshot. Without a snapshot it is
 * the host's current cell. WezTerm returns a closed pane's space to its
 * sibling in the split tree, so the cell stays intact while the panes in it
 * tile it and no outside pane overlaps it.
 */
export function regionOf(
  state: WezTermState,
  snapshot: SnapshotData | undefined,
): RegionResult {
  const outsideIds = new Set(snapshot?.outside ?? []);
  const members =
    snapshot === undefined
      ? [state.host]
      : state.tabPanes.filter((pane) => !outsideIds.has(pane.paneId));
  const outside = state.tabPanes.filter(
    (pane) => !members.some((member) => member.paneId === pane.paneId),
  );
  const rect = boundingRect(
    members.flatMap((pane) => (pane.rect === undefined ? [] : [pane.rect])),
  );
  const region: Region = {
    panes: members,
    ...(rect === undefined ? {} : { rect }),
    whole: outside.length === 0,
  };
  const fail = (manual: ManualReason): RegionResult => ({
    ok: false,
    manual,
    region,
  });
  if (snapshot !== undefined) {
    if (
      snapshot.tabId !== state.host.tabId ||
      snapshot.windowId !== state.host.windowId
    ) {
      return fail("host-window");
    }
    // The user closed or moved one of the panes around the region.
    if (outside.length !== outsideIds.size) return fail("structure");
  }
  // A zoomed tab reports no usable geometry; membership still holds.
  if (state.zoomed || rect === undefined) return { ok: true, region };
  if (members.some((pane) => pane.rect === undefined)) return fail("structure");
  if (!tiles(normalizeCells(members, rect), rect)) return fail("structure");
  const overlap = outside.some(
    (pane) => pane.rect !== undefined && intersects(pane.rect, rect),
  );
  return overlap ? fail("structure") : { ok: true, region };
}

/**
 * A tab other than the host's that holds managed panes alone, in the host's
 * window: where parked and hidden agents live.
 */
export function inHolding(
  state: WezTermState,
  pane: WezTermPane,
  managed: ReadonlySet<string>,
): boolean {
  if (pane.tabId === state.host.tabId) return false;
  if (pane.windowId !== state.host.windowId) return false;
  return state.panes
    .filter((candidate) => candidate.tabId === pane.tabId)
    .every((candidate) => managed.has(candidate.paneId));
}

/**
 * The observation, or undefined when the region's size cannot be known: the
 * tab is zoomed (or lacks geometry) and neither an earlier observation
 * (`knownSize`) nor the snapshot recorded it.
 */
export function buildObservation(
  state: WezTermState,
  managed: readonly string[],
  snapshot: SnapshotData | undefined,
  knownSize?: HostSize,
): AdapterObservation | undefined {
  const resolved = regionOf(state, snapshot);
  const { region } = resolved;
  const hostSize = regionSize(state, resolved) ?? knownSize ?? snapshot?.size;
  if (hostSize === undefined) return undefined;
  const managedSet = new Set(managed);
  const inRegion = new Set(region.panes.map((pane) => pane.paneId));
  const parked: string[] = [];
  const elsewhere: string[] = [];
  for (const paneId of managed) {
    if (inRegion.has(paneId)) continue;
    const pane = state.panes.find((candidate) => candidate.paneId === paneId);
    if (pane === undefined) continue;
    (inHolding(state, pane, managedSet) ? parked : elsewhere).push(paneId);
  }
  // Without client focus (no GUI client, or an unusable listing), the host
  // tab's active pane is the best guess at what the user would look at.
  const looking =
    state.focused !== undefined && state.focused.size > 0
      ? state.focused
      : new Set(
          state.tabPanes
            .filter((pane) => pane.active === true)
            .map((p) => p.paneId),
        );
  const engagedPaneId =
    managed.find((paneId) => looking.has(paneId)) ??
    (looking.has(state.hostPaneId) ? state.hostPaneId : undefined);
  const geometry =
    resolved.ok && !state.zoomed && region.rect !== undefined
      ? region.rect
      : undefined;
  return {
    hostPaneId: state.hostPaneId,
    hostSize: { cols: hostSize.cols, rows: hostSize.rows },
    region: region.panes.map((pane) => pane.paneId),
    parked,
    elsewhere,
    ...(geometry === undefined
      ? {}
      : { cells: normalizeCells(region.panes, geometry) }),
    zoomed: state.zoomed,
    regionIsWindow: resolved.ok && region.whole,
    fingerprint: state.fingerprint,
    ...(engagedPaneId === undefined ? {} : { engagedPaneId }),
    ...(resolved.ok ? {} : { manual: resolved.manual }),
  };
}
