/**
 * Zellij layout adapter (partial), for Zellij 0.44 and later.
 *
 * Zellij opens new panes beside its focused pane and has no anchored split,
 * so placement is `focused` (right or down, no size). Membership is observed
 * with `list-panes --json`; geometry is not, and the managed region is the
 * host pane's tab minus the panes that were around it at snapshot time.
 *
 * Everything else needs focus: `new-tab` focuses the new tab (so hidden
 * creation would steal focus and restore it), and moving or resizing a pane
 * acts on the focused pane. The layout never moves focus on its own, so such
 * operations stay off unless an explicit opt-in allows focus changes; no
 * opt-in exists yet, so park, unpark, swap, resize, zoom, and focus stay
 * unsupported and the engine uses placement at creation only. Restore is structural: Zellij re-tiles a
 * closed pane's space itself, so nothing is ever sent.
 *
 * `host.session` names the Zellij session; without a valid one the adapter
 * negotiates no capabilities.
 */

import { execFile, execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { assertNever } from "../assert-never";
import {
  NO_LAYOUT_CAPABILITIES,
  type LayoutCapabilities,
  type LayoutOp,
} from "../layout-core";
import {
  LAYOUT_COMMAND_TIMEOUT_MS,
  RESTORE_SYNC_BUDGET_MS,
  isLayoutSnapshot,
  refuseAll,
  type AdapterFailure,
  type AdapterObservation,
  type ApplyRequest,
  type ApplyResult,
  type LayoutAdapter,
  type LayoutHost,
  type LayoutSnapshot,
  type ManualReason,
  type ObserveRequest,
  type ObserveResult,
  type OpOutcome,
  type OpRefusal,
  type RestoreResult,
  type SnapshotRequest,
  type SnapshotResult,
} from "../layout-adapter-contract";
import { isZellijSessionName } from "../multiplexer-contracts";

// ---------------------------------------------------------------------------
// Runner
// ---------------------------------------------------------------------------

export type ZellijCommandErrorKind =
  | "timeout"
  | "aborted"
  | "missing"
  | "failed";

export class ZellijCommandError extends Error {
  constructor(readonly kind: ZellijCommandErrorKind) {
    super(`zellij command ${kind}`);
  }
}

/** Runs `zellij <args>`; rejects or throws `ZellijCommandError`. */
export interface ZellijRunner {
  run(
    args: readonly string[],
    options: { readonly timeoutMs: number; readonly signal?: AbortSignal },
  ): Promise<string>;
  runSync(
    args: readonly string[],
    options: { readonly timeoutMs: number },
  ): string;
}

const MAX_OUTPUT_BYTES = 4 * 1024 * 1024;

function classify(error: unknown): ZellijCommandError {
  const record = (error ?? {}) as {
    code?: unknown;
    name?: unknown;
    killed?: unknown;
  };
  if (record.name === "AbortError" || record.code === "ABORT_ERR") {
    return new ZellijCommandError("aborted");
  }
  if (record.code === "ENOENT") return new ZellijCommandError("missing");
  if (record.code === "ETIMEDOUT" || record.killed === true) {
    return new ZellijCommandError("timeout");
  }
  return new ZellijCommandError("failed");
}

export const execZellijRunner: ZellijRunner = {
  run(args, options) {
    return new Promise((resolve, reject) => {
      const child = execFile(
        "zellij",
        [...args],
        {
          encoding: "utf8",
          timeout: options.timeoutMs,
          maxBuffer: MAX_OUTPUT_BYTES,
          shell: false,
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
      return execFileSync("zellij", [...args], {
        encoding: "utf8",
        timeout: options.timeoutMs,
        maxBuffer: MAX_OUTPUT_BYTES,
        shell: false,
        stdio: ["ignore", "pipe", "ignore"],
      });
    } catch (error) {
      throw classify(error);
    }
  },
};

class MalformedState extends Error {}
class HostGone extends Error {}

function failureOf(error: unknown): AdapterFailure {
  if (error instanceof ZellijCommandError) {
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
  return "malformed";
}

type ZellijHost = LayoutHost & { readonly session: string };

function validHost(host: LayoutHost): host is ZellijHost {
  return (
    host.mux === "zellij" &&
    /^\d{1,10}$/.test(host.hostPaneId) &&
    isZellijSessionName(host.session)
  );
}

function actionArgs(host: ZellijHost, args: readonly string[]): string[] {
  return ["--session", host.session, "action", ...args];
}

const LIST_PANES = ["list-panes", "--all", "--state", "--tab", "--json"];
const LIST_TABS = ["list-tabs", "--json"];

// ---------------------------------------------------------------------------
// Versions and capabilities
// ---------------------------------------------------------------------------

export interface ZellijVersion {
  readonly major: number;
  readonly minor: number;
  readonly patch: number;
}

/** `list-panes --json` and `list-tabs --json` first shipped in 0.44. */
export const ZELLIJ_LAYOUT_MIN_VERSION: ZellijVersion = {
  major: 0,
  minor: 44,
  patch: 0,
};

export function parseZellijVersion(output: string): ZellijVersion | undefined {
  const match = /^zellij (\d{1,4})\.(\d{1,4})\.(\d{1,4})\b/m.exec(
    output.trim(),
  );
  if (match === null) return undefined;
  return {
    major: Number(match[1]),
    minor: Number(match[2]),
    patch: Number(match[3]),
  };
}

function versionAtLeast(version: ZellijVersion, min: ZellijVersion): boolean {
  if (version.major !== min.major) return version.major > min.major;
  if (version.minor !== min.minor) return version.minor > min.minor;
  return version.patch >= min.patch;
}

/**
 * Capabilities for a probed version: focused placement always (today's
 * visible split), membership observation only when the pane listing
 * carries pane extents. Focus-requiring operations are off; see the module
 * comment.
 */
export function zellijLayoutCapabilities(
  version: ZellijVersion | undefined,
  listingHasExtents: boolean,
): LayoutCapabilities {
  if (
    version === undefined ||
    !versionAtLeast(version, ZELLIJ_LAYOUT_MIN_VERSION)
  ) {
    return NO_LAYOUT_CAPABILITIES;
  }
  return Object.freeze({
    placement: "focused",
    directions: Object.freeze(["right", "down"] as const),
    placementSize: false,
    hiddenCreate: false,
    observe: listingHasExtents ? "membership" : "none",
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
    restore: listingHasExtents ? "structural" : "none",
  });
}

// ---------------------------------------------------------------------------
// State reading
// ---------------------------------------------------------------------------

interface Extent {
  readonly x: number;
  readonly y: number;
  readonly w: number;
  readonly h: number;
}

interface PaneRow {
  readonly paneId: string;
  readonly plugin: boolean;
  readonly tab: TabRef;
  readonly focused: boolean;
  readonly floating: boolean;
  readonly suppressed: boolean;
  readonly fullscreen: boolean;
  readonly extent?: Extent;
}

const MAX_ROWS = 4096;

function parseJsonArray(output: string): unknown[] {
  let value: unknown;
  try {
    value = JSON.parse(output);
  } catch {
    throw new MalformedState("json");
  }
  if (!Array.isArray(value) || value.length > MAX_ROWS) {
    throw new MalformedState("list");
  }
  return value;
}

function integer(value: unknown, min: number): number | undefined {
  if (value === undefined) return undefined;
  const parsed =
    typeof value === "string" && /^\d{1,10}$/.test(value)
      ? Number(value)
      : value;
  if (!Number.isSafeInteger(parsed) || (parsed as number) < min) {
    throw new MalformedState("integer");
  }
  return parsed as number;
}

function bool(value: unknown): boolean {
  if (value === undefined) return false;
  if (typeof value !== "boolean") throw new MalformedState("flag");
  return value;
}

/**
 * A tab as one listing names it: `tab_id`, `tab_position`, or both. Listings
 * do not always carry the id, so tabs compare by id when both sides have
 * one and by position otherwise (as `paneBelongsToTab` in the backend).
 */
interface TabRef {
  readonly id?: string;
  readonly position?: number;
}

function tabRef(id: unknown, position: unknown): TabRef {
  const tabId = integer(id, 0);
  const tabPosition = integer(position, 0);
  if (tabId === undefined && tabPosition === undefined) {
    throw new MalformedState("tab");
  }
  return {
    ...(tabId === undefined ? {} : { id: String(tabId) }),
    ...(tabPosition === undefined ? {} : { position: tabPosition }),
  };
}

function sameTab(a: TabRef, b: TabRef): boolean {
  if (a.id !== undefined && b.id !== undefined) return a.id === b.id;
  return (
    a.position !== undefined &&
    b.position !== undefined &&
    a.position === b.position
  );
}

function parsePanes(output: string): PaneRow[] {
  return parseJsonArray(output).map((row) => {
    if (row === null || typeof row !== "object" || Array.isArray(row)) {
      throw new MalformedState("row");
    }
    const record = row as Record<string, unknown>;
    const x = integer(record["pane_x"], 0);
    const y = integer(record["pane_y"], 0);
    const w = integer(record["pane_columns"], 1);
    const h = integer(record["pane_rows"], 1);
    const paneId = integer(record["id"], 0);
    if (paneId === undefined) throw new MalformedState("id");
    return {
      paneId: String(paneId),
      plugin: bool(record["is_plugin"]),
      tab: tabRef(record["tab_id"], record["tab_position"]),
      focused: bool(record["is_focused"]),
      floating: bool(record["is_floating"]),
      suppressed: bool(record["is_suppressed"]),
      fullscreen: bool(record["is_fullscreen"]),
      ...(x === undefined ||
      y === undefined ||
      w === undefined ||
      h === undefined
        ? {}
        : { extent: { x, y, w, h } }),
    };
  });
}

function parseActiveTabs(output: string): TabRef[] {
  const active: TabRef[] = [];
  for (const row of parseJsonArray(output)) {
    if (row === null || typeof row !== "object" || Array.isArray(row)) {
      throw new MalformedState("tab");
    }
    const record = row as Record<string, unknown>;
    if (bool(record["active"])) {
      active.push(tabRef(record["tab_id"], record["position"]));
    }
  }
  return active;
}

interface ZellijState {
  readonly hostPaneId: string;
  readonly host: PaneRow;
  /** Terminal panes; plugin panes share ids with terminals and are dropped. */
  readonly panes: readonly PaneRow[];
  /** Tiled, visible terminal panes of the host tab in listing order. */
  readonly tiled: readonly PaneRow[];
  readonly activeTabs: readonly TabRef[] | undefined;
  readonly fingerprint: string;
}

function parseState(
  panesOutput: string,
  tabsOutput: string | undefined,
  hostPaneId: string,
): ZellijState {
  const panes = parsePanes(panesOutput).filter((pane) => !pane.plugin);
  if (new Set(panes.map((pane) => pane.paneId)).size !== panes.length) {
    throw new MalformedState("duplicate");
  }
  const host = panes.find((pane) => pane.paneId === hostPaneId);
  if (host === undefined) throw new HostGone();
  const tiled = panes.filter(
    (pane) => sameTab(pane.tab, host.tab) && !pane.floating && !pane.suppressed,
  );
  const activeTabs =
    tabsOutput === undefined ? undefined : parseActiveTabs(tabsOutput);
  const fingerprint = createHash("sha256")
    .update(
      JSON.stringify([
        host.tab,
        tiled.map((pane) => [pane.paneId, pane.focused, pane.fullscreen]),
        panes.map((pane) => [
          pane.paneId,
          pane.tab,
          pane.floating,
          pane.suppressed,
        ]),
        activeTabs ?? null,
      ]),
    )
    .digest("hex")
    .slice(0, 32);
  return { hostPaneId, host, panes, tiled, activeTabs, fingerprint };
}

// ---------------------------------------------------------------------------
// Snapshots and the managed region
// ---------------------------------------------------------------------------

interface SnapshotData {
  readonly tab: TabRef;
  readonly outside: readonly string[];
}

const SNAPSHOT_DATA_VERSION = 1;
const PANE_ID = /^\d{1,10}$/;

function encodeSnapshot(
  hostPaneId: string,
  data: SnapshotData,
): LayoutSnapshot {
  return {
    schemaVersion: 1,
    mux: "zellij",
    hostPaneId,
    data: JSON.stringify({ v: SNAPSHOT_DATA_VERSION, ...data }),
  };
}

function decodeSnapshot(snapshot: LayoutSnapshot): SnapshotData | undefined {
  if (!isLayoutSnapshot(snapshot) || snapshot.mux !== "zellij")
    return undefined;
  let value: unknown;
  let tab: TabRef;
  try {
    value = JSON.parse(snapshot.data);
    const stored = (value as { tab?: unknown } | null)?.tab;
    if (stored === null || typeof stored !== "object") return undefined;
    const { id, position } = stored as Record<string, unknown>;
    if (id !== undefined && (typeof id !== "string" || !PANE_ID.test(id))) {
      return undefined;
    }
    tab = tabRef(id, position);
  } catch {
    // Corrupt persisted data (bad JSON or tab) is an invalid snapshot.
    return undefined;
  }
  if (value === null || typeof value !== "object") return undefined;
  const record = value as Record<string, unknown>;
  const outside = record["outside"];
  if (
    record["v"] !== SNAPSHOT_DATA_VERSION ||
    !Array.isArray(outside) ||
    outside.length > MAX_ROWS ||
    outside.some(
      (paneId) => typeof paneId !== "string" || !PANE_ID.test(paneId),
    )
  ) {
    return undefined;
  }
  return { tab, outside: outside as string[] };
}

type RegionResult =
  | {
      readonly ok: true;
      readonly panes: readonly PaneRow[];
      readonly whole: boolean;
    }
  | {
      readonly ok: false;
      readonly manual: ManualReason;
      readonly panes: readonly PaneRow[];
    };

/**
 * The host and every tiled host-tab pane created after the snapshot; without
 * a snapshot, the host alone.
 */
function regionOf(
  state: ZellijState,
  snapshot: SnapshotData | undefined,
): RegionResult {
  if (state.host.floating || state.host.suppressed) {
    return { ok: false, manual: "floating", panes: [state.host] };
  }
  if (snapshot === undefined) {
    return { ok: true, panes: [state.host], whole: state.tiled.length === 1 };
  }
  const outsideIds = new Set(snapshot.outside);
  const panes = state.tiled.filter((pane) => !outsideIds.has(pane.paneId));
  if (!sameTab(snapshot.tab, state.host.tab)) {
    return { ok: false, manual: "host-window", panes };
  }
  const outside = state.tiled.length - panes.length;
  if (outside !== outsideIds.size) {
    return { ok: false, manual: "structure", panes };
  }
  return { ok: true, panes, whole: outside === 0 };
}

function holding(
  state: ZellijState,
  pane: PaneRow,
  managed: ReadonlySet<string>,
): boolean {
  return (
    !sameTab(pane.tab, state.host.tab) &&
    state.panes
      .filter((candidate) => sameTab(candidate.tab, pane.tab))
      .every((candidate) => managed.has(candidate.paneId))
  );
}

function hostSizeOf(
  panes: readonly PaneRow[],
  host: PaneRow,
): { cols: number; rows: number } {
  const extents = panes.flatMap((pane) =>
    pane.extent === undefined ? [] : [pane.extent],
  );
  if (extents.length !== panes.length || extents.length === 0) {
    if (host.extent === undefined) throw new MalformedState("extent");
    return { cols: host.extent.w, rows: host.extent.h };
  }
  const x = Math.min(...extents.map((e) => e.x));
  const y = Math.min(...extents.map((e) => e.y));
  const right = Math.max(...extents.map((e) => e.x + e.w));
  const bottom = Math.max(...extents.map((e) => e.y + e.h));
  return { cols: right - x, rows: bottom - y };
}

function buildObservation(
  state: ZellijState,
  managed: readonly string[],
  snapshot: SnapshotData | undefined,
): AdapterObservation {
  const resolved = regionOf(state, snapshot);
  const managedSet = new Set(managed);
  const inRegion = new Set(resolved.panes.map((pane) => pane.paneId));
  const parked: string[] = [];
  const elsewhere: string[] = [];
  for (const paneId of managed) {
    if (inRegion.has(paneId)) continue;
    const pane = state.panes.find((candidate) => candidate.paneId === paneId);
    if (pane === undefined) continue;
    (holding(state, pane, managedSet) ? parked : elsewhere).push(paneId);
  }
  const looking = (pane: PaneRow): boolean =>
    pane.focused &&
    (state.activeTabs === undefined
      ? sameTab(pane.tab, state.host.tab)
      : state.activeTabs.some((tab) => sameTab(tab, pane.tab)));
  const engaged = [...managed, state.hostPaneId].find((paneId) => {
    const pane = state.panes.find((candidate) => candidate.paneId === paneId);
    return pane !== undefined && looking(pane);
  });
  return {
    hostPaneId: state.hostPaneId,
    hostSize: hostSizeOf(resolved.panes, state.host),
    region: resolved.panes.map((pane) => pane.paneId),
    parked,
    elsewhere,
    zoomed: state.tiled.some((pane) => pane.fullscreen),
    regionIsWindow: resolved.ok && resolved.whole,
    fingerprint: state.fingerprint,
    ...(engaged === undefined ? {} : { engagedPaneId: engaged }),
    ...(resolved.ok ? {} : { manual: resolved.manual }),
  };
}

function restoreOutcome(
  state: ZellijState,
  snapshot: SnapshotData,
): "noop" | "mismatch" {
  const resolved = regionOf(state, snapshot);
  return resolved.ok &&
    resolved.panes.length === 1 &&
    resolved.panes[0]!.paneId === state.hostPaneId
    ? "noop"
    : "mismatch";
}

// ---------------------------------------------------------------------------
// Adapter
// ---------------------------------------------------------------------------

export interface ZellijLayoutAdapterOptions {
  readonly runner?: ZellijRunner;
  readonly timeoutMs?: number;
  /** Total budget of `restoreSync`; tests shorten it. */
  readonly restoreBudgetMs?: number;
}

export class ZellijLayoutAdapter implements LayoutAdapter {
  readonly mux = "zellij" as const;
  private readonly runner: ZellijRunner;
  private readonly timeoutMs: number;
  private readonly restoreBudgetMs: number;
  private readonly probes = new Map<
    string,
    Promise<LayoutCapabilities | undefined>
  >();

  constructor(options: ZellijLayoutAdapterOptions = {}) {
    this.runner = options.runner ?? execZellijRunner;
    this.timeoutMs = options.timeoutMs ?? LAYOUT_COMMAND_TIMEOUT_MS;
    this.restoreBudgetMs = Math.min(
      options.restoreBudgetMs ?? RESTORE_SYNC_BUDGET_MS,
      RESTORE_SYNC_BUDGET_MS,
    );
  }

  validateNativeHint(_hint: unknown): boolean {
    return false;
  }

  private run(args: readonly string[], signal?: AbortSignal): Promise<string> {
    return this.runner.run(args, {
      timeoutMs: this.timeoutMs,
      ...(signal === undefined ? {} : { signal }),
    });
  }

  /**
   * The probe is cached and shared by every caller, so no caller's signal is
   * passed in; each command is bounded by the runner timeout instead.
   */
  async capabilities(
    host: LayoutHost,
    _signal?: AbortSignal,
  ): Promise<LayoutCapabilities> {
    if (!validHost(host)) return NO_LAYOUT_CAPABILITIES;
    const key = host.session;
    let probe = this.probes.get(key);
    if (probe === undefined) {
      probe = (async () => {
        const [version, listing] = await Promise.all([
          this.run(["--version"]),
          this.run(actionArgs(host, LIST_PANES)),
        ]);
        const state = parseState(listing, undefined, host.hostPaneId);
        return zellijLayoutCapabilities(
          parseZellijVersion(version),
          state.host.extent !== undefined,
        );
      })().catch(() => {
        // An unreachable session or unusable listing degrades this
        // negotiation to no capabilities; it is retried next time.
        this.probes.delete(key);
        return undefined;
      });
      this.probes.set(key, probe);
    }
    return (await probe) ?? NO_LAYOUT_CAPABILITIES;
  }

  private async readState(
    host: ZellijHost,
    signal?: AbortSignal,
  ): Promise<ZellijState> {
    const [panes, tabs] = await Promise.all([
      this.run(actionArgs(host, LIST_PANES), signal),
      // Without the tab listing, engagement falls back to the host's tab.
      this.run(actionArgs(host, LIST_TABS), signal).catch(() => undefined),
    ]);
    return parseState(panes, tabs, host.hostPaneId);
  }

  async snapshot(request: SnapshotRequest): Promise<SnapshotResult> {
    const { host } = request;
    try {
      if (!validHost(host)) return { ok: false, reason: "unsupported" };
      const caps = await this.capabilities(host, request.signal);
      if (caps.observe === "none") return { ok: false, reason: "unsupported" };
      const state = await this.readState(host, request.signal);
      const inside = new Set([state.hostPaneId, ...(request.exclude ?? [])]);
      return {
        ok: true,
        snapshot: encodeSnapshot(state.hostPaneId, {
          tab: state.host.tab,
          outside: state.tiled
            .map((pane) => pane.paneId)
            .filter((paneId) => !inside.has(paneId)),
        }),
      };
    } catch (error) {
      return { ok: false, reason: failureOf(error) };
    }
  }

  async observe(request: ObserveRequest): Promise<ObserveResult> {
    const { host } = request;
    try {
      if (!validHost(host)) return { ok: false, reason: "unsupported" };
      const caps = await this.capabilities(host, request.signal);
      if (caps.observe === "none") return { ok: false, reason: "unsupported" };
      const snapshot =
        request.snapshot === undefined
          ? undefined
          : decodeSnapshot(request.snapshot);
      if (request.snapshot !== undefined && snapshot === undefined) {
        return { ok: false, reason: "malformed" };
      }
      const state = await this.readState(host, request.signal);
      return {
        ok: true,
        observation: buildObservation(state, request.managed, snapshot),
      };
    } catch (error) {
      return { ok: false, reason: failureOf(error) };
    }
  }

  async apply(request: ApplyRequest): Promise<ApplyResult> {
    const { ops, host } = request;
    if (ops.length === 0) return { outcomes: [] };
    if (!validHost(host)) return { outcomes: refuseAll(ops, "unsupported") };
    const caps = await this.capabilities(host, request.signal);
    if (caps.restore === "none")
      return { outcomes: refuseAll(ops, "unsupported") };
    const outcomes: OpOutcome[] = [];
    for (const op of ops) {
      const outcome = await this.applyOne(op, request, host, outcomes.length);
      outcomes.push(outcome);
      if (outcome.status !== "applied") break;
    }
    for (const op of ops.slice(outcomes.length)) {
      outcomes.push({ op, status: "skipped" });
    }
    return { outcomes };
  }

  private async applyOne(
    op: LayoutOp,
    request: ApplyRequest,
    host: ZellijHost,
    index: number,
  ): Promise<OpOutcome> {
    const refused = (reason: OpRefusal | AdapterFailure): OpOutcome => ({
      op,
      status: "refused",
      reason,
    });
    switch (op.kind) {
      case "park":
      case "unpark":
      case "swap":
      case "resize":
      case "geometry":
      case "native":
      case "zoom":
      case "focus":
        // Each needs Zellij focus on the pane; see the module comment.
        return refused("unsupported");
      case "restore":
        break;
      default:
        return assertNever(op);
    }
    if (request.signal?.aborted === true) return refused("aborted");
    if (request.snapshot === undefined) return refused("no-snapshot");
    const snapshot = decodeSnapshot(request.snapshot);
    if (snapshot === undefined) return refused("no-snapshot");
    try {
      const state = await this.readState(host, request.signal);
      if (
        index === 0 &&
        request.expectFingerprint !== undefined &&
        request.expectFingerprint !== state.fingerprint
      ) {
        return refused("stale");
      }
      return restoreOutcome(state, snapshot) === "noop"
        ? { op, status: "applied" }
        : refused("mismatch");
    } catch (error) {
      return refused(failureOf(error));
    }
  }

  restoreSync(host: LayoutHost, snapshot: LayoutSnapshot): RestoreResult {
    try {
      const data = decodeSnapshot(snapshot);
      if (
        !validHost(host) ||
        data === undefined ||
        snapshot.hostPaneId !== host.hostPaneId
      ) {
        return { ok: false, reason: "malformed" };
      }
      const output = this.runner.runSync(actionArgs(host, LIST_PANES), {
        timeoutMs: this.restoreBudgetMs,
      });
      const state = parseState(output, undefined, host.hostPaneId);
      return restoreOutcome(state, data) === "noop"
        ? { ok: true, changed: false }
        : { ok: false, reason: "mismatch" };
    } catch (error) {
      return { ok: false, reason: failureOf(error) };
    }
  }
}

export const zellijLayoutAdapter: LayoutAdapter = new ZellijLayoutAdapter();
