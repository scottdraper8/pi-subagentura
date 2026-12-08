/**
 * Per-host layout controller: binds the pure engine (`reduce`), the pure
 * reconciler (`plan`), and a layout adapter to one host pane.
 *
 * Every adapter call runs on one serial queue with coalescing: requests while
 * a run is in flight only set a dirty flag, and the next run reads the newest
 * settings, agents, and observation. A run observes, feeds observation and
 * drift events into the engine, plans at most `MAX_OPS_PER_PLAN` operations,
 * applies them with a per-call timeout, and records the re-observed result.
 *
 * Launches never wait for a run: `reserve` is synchronous and I/O-free, and
 * hands out the engine's creation placement. Persistence belongs to the
 * caller through `LayoutControllerStore`; this module performs no file I/O
 * of its own apart from re-reading the layout settings.
 */

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import type { SettingStorageOptions } from "@juanibiapina/pi-extension-settings";
import { debugLog } from "./helpers";
import {
  LAYOUT_TIMING,
  NO_LAYOUT_CAPABILITIES,
  agentClass,
  agentStatus,
  effectiveCap,
  initialLayoutState,
  reduce,
  type AgentActivity,
  type AgentEntry,
  type AgentKey,
  type AgentKind,
  type AgentPhase,
  type AgentStatus,
  type AgentView,
  type DesiredLayout,
  type HostMode,
  type LayoutCapabilities,
  type LayoutConfig,
  type LayoutEvent,
  type LayoutNotice,
  type LayoutNoticeCode,
  type LayoutOp,
  type LayoutState,
  type PaneCell,
  type Placement,
  type VisibilityRequest,
} from "./layout-core";
import { validHostSize, type HostSize } from "./layout-presets";
import {
  MAX_OPS_PER_PLAN,
  driftEvents,
  plan,
  recordApplied,
  type AppliedLayout,
  type JournalEntry,
  type LayoutDegradation,
} from "./layout-reconciler";
import {
  LAYOUT_COMMAND_TIMEOUT_MS,
  isLayoutSnapshot,
  journalFromOutcomes,
  type AdapterFailure,
  type AdapterObservation,
  type LayoutAdapter,
  type LayoutHost,
  type LayoutSnapshot,
  type OpOutcome,
  type RestoreResult,
} from "./layout-adapter-contract";
import { layoutAdapterFor } from "./layout-adapters/index";
import {
  clearRuntimeLayoutOverrides,
  getRuntimeLayoutOverrides,
  readLayoutSettingsWithStatus,
  setRuntimeLayoutOverride,
  toLayoutConfig,
  type LayoutOverrideOwner,
  type LayoutSettings,
} from "./layout-config";
import {
  LAYOUT_MAX_VISIBLE_SETTING,
  LAYOUT_PLACEMENT_SETTING,
  LAYOUT_SETTING,
} from "./settings";
import {
  UnconfirmedPaneAllocationError,
  type MuxLaunchContext,
  type PaneRef,
} from "./multiplexer-contracts";

// ---------------------------------------------------------------------------
// Public types
// ---------------------------------------------------------------------------

/** Injected time source and timers, so tests can drive every timed policy. */
export interface LayoutClock {
  now(): number;
  setTimeout(callback: () => void, ms: number): unknown;
  clearTimeout(handle: unknown): void;
}

export const SYSTEM_LAYOUT_CLOCK: LayoutClock = Object.freeze({
  now: () => Date.now(),
  setTimeout: (callback: () => void, ms: number) => {
    const handle = setTimeout(callback, ms);
    // A pending layout timer must never keep the Pi process alive.
    handle.unref?.();
    return handle;
  },
  clearTimeout: (handle: unknown) => {
    clearTimeout(handle as ReturnType<typeof setTimeout>);
  },
});

/** Current agents from the session registries; read on every run. */
export type LayoutAgentSource = () => readonly AgentView[];

export type LayoutControllerNoticeCode =
  | LayoutNoticeCode
  /** A backend call failed; reported once per run of consecutive failures. */
  | "layout-error"
  /** The backend refused the restore; the episode ended without it. */
  | "restore-unavailable";

export interface LayoutControllerNotice {
  readonly code: LayoutControllerNoticeCode;
  readonly key?: AgentKey;
  readonly at: number;
}

export interface LayoutReservationHints {
  readonly kind?: AgentKind;
  readonly visibility?: VisibilityRequest;
  readonly activity?: AgentActivity;
}

export interface LayoutReservation {
  readonly token: string;
  /** Pass to `createPane`; undefined keeps the launch's own behavior. */
  readonly placement: Placement | undefined;
}

export type LayoutCommandFailure = "off" | "not-ready" | "invalid-value";

export type LayoutCommandResult =
  | {
      readonly ok: true;
      readonly notices: readonly LayoutNotice[];
      /** A `layout` override is stored but the launch flag wins this run. */
      readonly shadowedBy?: "flag";
    }
  | {
      readonly ok: false;
      /** `refused` carries the engine's reason in `notices`. */
      readonly reason: LayoutCommandFailure | "refused";
      readonly notices: readonly LayoutNotice[];
    };

export interface LayoutAssignment {
  readonly key: AgentKey;
  readonly kind: AgentKind;
  readonly paneId?: string;
  readonly status: AgentStatus;
}

export interface LayoutControllerStatus {
  readonly enabled: boolean;
  /** `off`, or the active preset id. */
  readonly presetId: string;
  /** Effective visible-agent cap; undefined while off or not started. */
  readonly cap: number | undefined;
  readonly mode: HostMode | "off";
  /** Which scope supplied each layout setting. */
  readonly sources: LayoutSettings["sources"];
  /** A runtime `layout` override exists but the launch flag wins. */
  readonly shadowedBy?: "flag";
  /** The `layout` setting is unresolvable; the last good one is kept. */
  readonly settingsUnresolved: boolean;
  readonly degradations: readonly LayoutDegradation[];
  readonly notices: readonly LayoutControllerNotice[];
  readonly assignments: readonly LayoutAssignment[];
  readonly suspendedUntil?: number;
  /** An original arrangement exists and managed changes were made since. */
  readonly restorePending: boolean;
}

export type LayoutRestoreSyncResult =
  | { readonly status: "restored"; readonly changed: boolean }
  | {
      readonly status: "skipped";
      readonly reason: "nothing-to-restore" | "no-snapshot" | "manual";
    }
  | {
      readonly status: "failed";
      /** `busy`: an adapter call is still in flight. */
      readonly reason: Extract<RestoreResult, { ok: false }>["reason"] | "busy";
    };

// ---------------------------------------------------------------------------
// Persistence contract
// ---------------------------------------------------------------------------

export const LAYOUT_CONTROLLER_SNAPSHOT_VERSION = 1;

/** Everything the controller needs to continue after reload or resume. */
export interface LayoutControllerSnapshot {
  readonly schemaVersion: typeof LAYOUT_CONTROLLER_SNAPSHOT_VERSION;
  readonly mux: LayoutHost["mux"];
  readonly hostPaneId: string;
  readonly server?: string;
  readonly socketName?: string;
  readonly session?: string;
  /** Identity of the multiplexer server instance, when the caller knows it. */
  readonly hostInstance?: string;
  /** Engine state; reserved (unbound) agents and overrides are never saved. */
  readonly state: LayoutState;
  readonly lastApplied?: AppliedLayout;
  /** The arrangement taken before the first managed change. */
  readonly original?: LayoutSnapshot;
  /** Managed changes were made since `original` was taken. */
  readonly mutated: boolean;
  /** The user changed the arrangement since `original`; skip auto restore. */
  readonly userChanged: boolean;
}

/**
 * Persistence for one controller, implemented by the per-session layout
 * state file. `load` returns untrusted data that the controller validates;
 * `save` and `clear` may throw, which is logged and otherwise ignored.
 */
export interface LayoutControllerStore {
  load(): unknown;
  save(snapshot: LayoutControllerSnapshot): void;
  clear(): void;
}

export interface LayoutControllerOptions {
  /** Root session id: whose runtime overrides and registry slot apply. */
  readonly owner: LayoutOverrideOwner;
  readonly host: LayoutHost;
  readonly pi: ExtensionAPI;
  /** Where persisted settings and preset files live (cwd, agent dir). */
  readonly storage?: SettingStorageOptions;
  readonly agents?: LayoutAgentSource;
  /** Defaults to the registry adapter for `host.mux`. */
  readonly adapter?: LayoutAdapter;
  readonly store?: LayoutControllerStore;
  readonly clock?: LayoutClock;
  /** Per adapter call; defaults to `LAYOUT_COMMAND_TIMEOUT_MS`. */
  readonly timeoutMs?: number;
  /**
   * Identity of the multiplexer server instance (for tmux, the server pid),
   * so a saved state is never applied to a different server that reuses
   * the same socket and pane ids.
   */
  readonly hostInstance?: string;
  readonly onNotice?: (notice: LayoutControllerNotice) => void;
}

// ---------------------------------------------------------------------------
// Constants
// ---------------------------------------------------------------------------

/** Host size assumed when the backend cannot observe one. */
export const UNOBSERVED_HOST_SIZE: HostSize = Object.freeze({
  cols: 200,
  rows: 50,
});
/** Idle snapshots are refreshed at most this often. */
export const SNAPSHOT_REFRESH_MS = 5_000;
/** Retry delay after a failure that did not suspend the host. */
const FAILURE_RETRY_MS = LAYOUT_TIMING.initialBackoffMs;
/** Re-negotiate capabilities that came back empty at most this often. */
const RENEGOTIATE_MS = LAYOUT_TIMING.maxBackoffMs;
/** Extra apply time per operation, and the cap on one apply call. */
const APPLY_TIMEOUT_PER_OP_MS = 1_000;
export const MAX_APPLY_TIMEOUT_MS = 20_000;
/** How long an abandoned adapter call may take to settle. */
export const SETTLE_MS = 1_000;
/** How long a released, bound agent waits for the registry to report it. */
export const REGISTRATION_GRACE_MS = 2_000;
/** Runs per drain before the rest is deferred to a timer. */
const MAX_ROUNDS_PER_DRAIN = 4;
const MAX_NOTICES = 16;

/** Refusals that are expected races or guards, not backend failures. */
const BENIGN_REFUSALS: ReadonlySet<string> = new Set([
  "stale",
  "engaged",
  "zoomed",
  "not-explicit",
  "missing-pane",
  "aborted",
]);

/** Restore refusals that retrying can never fix. */
const TERMINAL_RESTORE_REFUSALS: ReadonlySet<string> = new Set([
  "mismatch",
  "no-snapshot",
  "region",
  "unsupported",
  "invalid",
]);

/** Engine notices that mean a command did not take effect. */
const REFUSAL_NOTICES: ReadonlySet<LayoutNoticeCode> = new Set([
  "unknown-agent",
  "pin-limit",
  "promote-refused",
  "unpark-unavailable",
  "invalid-cap",
  "invalid-policy",
  "suspended",
]);

// ---------------------------------------------------------------------------
// Host from the launch context
// ---------------------------------------------------------------------------

/**
 * The layout host for an attached launch context: the pane Pi runs in, the
 * server endpoint, and the session identity every adapter needs to reach
 * its backend. Detached contexts have no host pane, so layouts stay off.
 */
export function layoutHostFromContext(
  context: MuxLaunchContext | undefined,
  hostPaneId?: string,
): LayoutHost | undefined {
  if (context === undefined || context.kind !== "attached") return undefined;
  const paneId = hostPaneId ?? context.paneId;
  if (paneId.length === 0) return undefined;
  const socketName = context.mux === "tmux" ? context.socketName : undefined;
  return {
    mux: context.mux,
    hostPaneId: paneId,
    ...(context.server === undefined ? {} : { server: context.server }),
    ...(socketName === undefined ? {} : { socketName }),
    ...(context.session === undefined ? {} : { session: context.session }),
  };
}

// ---------------------------------------------------------------------------
// Placement fallback for launches
// ---------------------------------------------------------------------------

/**
 * Create a pane with a layout placement, retrying once without it when the
 * placed creation fails. Unconfirmed allocations are never retried, because
 * the first pane may exist. Launches never fail because of layout.
 */
export async function createPaneWithPlacement<
  T extends Pick<PaneRef, "paneId">,
>(
  placement: Placement | undefined,
  create: (placement: Placement | undefined) => T | Promise<T>,
): Promise<T> {
  try {
    return await create(placement);
  } catch (error) {
    if (
      placement === undefined ||
      placement.kind === "default" ||
      error instanceof UnconfirmedPaneAllocationError
    ) {
      throw error;
    }
    debugLog("warn", "layout_placement_failed", {
      placement: placement.kind,
      error: error instanceof Error ? error.message : String(error),
    });
    return create(undefined);
  }
}

// ---------------------------------------------------------------------------
// Controller
// ---------------------------------------------------------------------------

interface ReservationRecord {
  readonly key: AgentKey;
  bound: boolean;
}

function isManagedEntry(entry: AgentEntry): boolean {
  return agentClass(entry.kind) !== "descendant";
}

function isManualMode(mode: HostMode): boolean {
  return mode === "manual" || mode === "manual-geometry";
}

function failureMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export class LayoutController {
  readonly owner: LayoutOverrideOwner;
  readonly host: LayoutHost;
  private readonly pi: ExtensionAPI;
  private readonly storage: SettingStorageOptions;
  private readonly agentSource: LayoutAgentSource | undefined;
  private readonly adapter: LayoutAdapter;
  private readonly store: LayoutControllerStore | undefined;
  private readonly clock: LayoutClock;
  private readonly timeoutMs: number;
  private readonly hostInstance: string | undefined;
  private readonly onNotice:
    | ((notice: LayoutControllerNotice) => void)
    | undefined;

  /** Latest settings read: layouts are on. */
  private enabled = false;
  /**
   * Last good engine configuration. Kept while the `layout` setting is
   * briefly unresolvable, and for the final restore after an explicit off.
   */
  private config: LayoutConfig | undefined;
  private caps: LayoutCapabilities = NO_LAYOUT_CAPABILITIES;
  private capsAt: number | undefined;
  private state: LayoutState | undefined;
  private desired: DesiredLayout | undefined;
  private lastApplied: AppliedLayout | undefined;
  private journal: JournalEntry[] = [];
  private original: LayoutSnapshot | undefined;
  private originalAt = 0;
  /** Bumped per snapshot; an episode may only use a newer one. */
  private originalEpoch = 0;
  private episodeEpoch = 0;
  private snapshotUnsupported = false;
  private mutated = false;
  private userChanged = false;
  private degradations: readonly LayoutDegradation[] = [];
  private notices: LayoutControllerNotice[] = [];
  private failing = false;
  private initFailures = 0;
  private retryAt: number | undefined;
  private readonly reservations = new Map<string, ReservationRecord>();
  /** Released bound agents, protected until the registry reports them. */
  private readonly released = new Map<AgentKey, number>();
  private nextToken = 0;
  private readonly explicitKeys = new Set<AgentKey>();
  private dirty = false;
  private running: Promise<void> | undefined;
  private timer: unknown;
  private inflight: AbortController | undefined;
  private loaded = false;
  /** Layout management ran since the last time it was off. */
  private active = false;
  private lastSaved: string | undefined;
  private disposed = false;

  constructor(options: LayoutControllerOptions) {
    this.owner = options.owner;
    this.host = options.host;
    this.pi = options.pi;
    this.storage = options.storage ?? {};
    this.agentSource = options.agents;
    this.adapter = options.adapter ?? layoutAdapterFor(options.host.mux);
    this.store = options.store;
    this.clock = options.clock ?? SYSTEM_LAYOUT_CLOCK;
    this.timeoutMs = options.timeoutMs ?? LAYOUT_COMMAND_TIMEOUT_MS;
    this.hostInstance = options.hostInstance;
    this.onNotice = options.onNotice;
    this.refreshConfig();
  }

  // -------------------------------------------------------------------------
  // Queue
  // -------------------------------------------------------------------------

  /** Start managing: negotiate, snapshot, and adopt current agents. */
  async start(): Promise<void> {
    this.requestReconcile();
    await this.whenIdle();
  }

  /**
   * Queue a run. Never runs synchronously, so callers on the launch path
   * stay I/O-free; runs requested while one is in flight coalesce into one.
   */
  requestReconcile(): void {
    if (this.disposed) return;
    this.dirty = true;
    if (this.running !== undefined) return;
    this.running = Promise.resolve().then(() => this.drain());
  }

  /**
   * An adapter call has not settled yet. Stays true after `dispose` until
   * the aborted call finishes, bounded by `SETTLE_MS`.
   */
  hasAdapterCallInFlight(): boolean {
    return this.inflight !== undefined;
  }

  /** Resolves once no run is queued or in flight. */
  async whenIdle(): Promise<void> {
    while (this.running !== undefined) await this.running;
  }

  private async drain(): Promise<void> {
    try {
      let rounds = 0;
      while (this.dirty && !this.disposed) {
        if (++rounds > MAX_ROUNDS_PER_DRAIN) {
          // Continue at a timer instead of spinning on a changing host; the
          // timer requests the pending run again.
          this.dirty = false;
          this.retryAt = this.clock.now() + LAYOUT_TIMING.debounceMs;
          this.scheduleWake();
          break;
        }
        this.dirty = false;
        try {
          await this.runOnce();
        } catch (error) {
          debugLog("error", "layout_reconcile_failed", {
            error: failureMessage(error),
          });
        }
        this.finishRun();
      }
    } finally {
      this.running = undefined;
    }
  }

  /**
   * Stop all activity and save the latest state. An adapter call in flight
   * is aborted; `restoreSync` reports `busy` until it settles (bounded by
   * `SETTLE_MS`), so `await whenIdle()` first when the caller can.
   */
  dispose(): void {
    if (this.disposed) return;
    this.save();
    this.disposed = true;
    this.inflight?.abort();
    this.clearTimer();
    unregisterLayoutController(this);
  }

  // -------------------------------------------------------------------------
  // Reservations (launch path: never throws)
  // -------------------------------------------------------------------------

  /**
   * Reserve a layout position for an agent about to launch. Synchronous and
   * I/O-free; with layouts off the placement is undefined and launches keep
   * today's behavior. Always pair with `release` in a `finally`.
   */
  reserve(
    key: AgentKey,
    hints: LayoutReservationHints = {},
  ): LayoutReservation {
    const token = `r${++this.nextToken}`;
    try {
      if (
        this.disposed ||
        !this.enabled ||
        this.config === undefined ||
        this.state === undefined
      ) {
        return { token, placement: undefined };
      }
      if (!this.hasLiveWork()) this.episodeEpoch = this.originalEpoch;
      this.reservations.set(token, { key, bound: false });
      this.released.delete(key);
      const existing = this.findEntry(key);
      this.dispatch({
        type: "spawned",
        agent: {
          key,
          kind: hints.kind ?? "standalone",
          activity: hints.activity ?? "running",
          visibility: hints.visibility ?? "auto",
        },
      });
      const entry = this.findEntry(key);
      const placement =
        existing?.paneId === undefined && entry?.paneId === undefined
          ? this.launchPlacement(entry?.reservation)
          : undefined;
      this.requestReconcile();
      return { token, placement };
    } catch (error) {
      debugLog("error", "layout_reserve_failed", {
        error: failureMessage(error),
      });
      return { token, placement: undefined };
    }
  }

  /** Bound agents or outstanding reservations: an episode is under way. */
  private hasLiveWork(): boolean {
    return (
      this.reservations.size > 0 ||
      (this.state?.agents ?? []).some(
        (entry) => isManagedEntry(entry) && entry.paneId !== undefined,
      )
    );
  }

  /**
   * Visible placements need an original arrangement taken during this
   * episode (or already changed by it) and younger than the refresh
   * interval. Otherwise, when the backend can, new panes start hidden and
   * are shown once a fresh snapshot exists, so neither a stale snapshot nor
   * a managed change ever stands in for the user's arrangement.
   */
  private launchPlacement(
    placement: Placement | undefined,
  ): Placement | undefined {
    if (placement === undefined || placement.kind === "hidden") {
      return placement;
    }
    const exact = this.caps.restore === "exact";
    if (exact && this.needsFreshOriginal() && this.caps.hiddenCreate) {
      if (this.caps.unpark || placement.kind === "default") {
        return { kind: "hidden" };
      }
    }
    this.mutated = true;
    return placement;
  }

  /**
   * Freshness matters only for an `exact` restore, which re-applies the
   * snapshot; a `structural` restore only verifies the region and sends
   * nothing, so one snapshot per episode suffices.
   */
  private needsFreshOriginal(): boolean {
    if (this.snapshotUnsupported || this.caps.restore === "none") return false;
    if (this.mutated || this.caps.restore !== "exact") {
      return this.original === undefined;
    }
    return (
      this.original === undefined ||
      this.originalEpoch <= this.episodeEpoch ||
      this.clock.now() - this.originalAt >= SNAPSHOT_REFRESH_MS
    );
  }

  /** Record the pane a reserved launch created; call right after createPane. */
  bindReservation(token: string, pane: Pick<PaneRef, "paneId">): void {
    try {
      const record = this.reservations.get(token);
      if (record === undefined || record.bound) return;
      record.bound = true;
      if (this.state === undefined || this.config === undefined) return;
      if (this.findEntry(record.key)?.paneId === undefined) {
        this.dispatch({
          type: "reservationBound",
          key: record.key,
          paneId: pane.paneId,
        });
      }
      this.requestReconcile();
    } catch (error) {
      debugLog("error", "layout_bind_failed", { error: failureMessage(error) });
    }
  }

  /**
   * End a reservation. An unbound reservation (failed launch) removes the
   * agent; a bound one stays protected for `REGISTRATION_GRACE_MS` or until
   * the agent registry reports it, whichever comes first.
   */
  release(token: string): void {
    try {
      const record = this.reservations.get(token);
      if (record === undefined) return;
      this.reservations.delete(token);
      if (this.state === undefined || this.config === undefined) return;
      if (record.bound) {
        this.released.set(record.key, this.clock.now() + REGISTRATION_GRACE_MS);
      } else if (this.findEntry(record.key)?.paneId === undefined) {
        this.dispatch({ type: "reservationReleased", key: record.key });
      }
      this.requestReconcile();
    } catch (error) {
      debugLog("error", "layout_release_failed", {
        error: failureMessage(error),
      });
    }
  }

  // -------------------------------------------------------------------------
  // Commands
  // -------------------------------------------------------------------------

  setPreset(presetId: string): LayoutCommandResult {
    if (this.disposed) return { ok: false, reason: "not-ready", notices: [] };
    const result = setRuntimeLayoutOverride(
      this.owner,
      LAYOUT_SETTING,
      presetId,
      { ...this.storage, pi: this.pi },
    );
    if (!result.ok) return { ok: false, reason: "invalid-value", notices: [] };
    const notices = this.changeLimits((next) => ({
      type: "setPreset",
      preset: next.preset,
    }));
    return result.shadowedBy === undefined
      ? { ok: true, notices }
      : { ok: true, notices, shadowedBy: result.shadowedBy };
  }

  /** Set the visible-agent cap, or clear the runtime value with `null`. */
  setCap(cap: number | null): LayoutCommandResult {
    if (this.disposed) return { ok: false, reason: "not-ready", notices: [] };
    if (cap === null) {
      clearRuntimeLayoutOverrides(this.owner, LAYOUT_MAX_VISIBLE_SETTING);
    } else {
      const valid = Number.isInteger(cap)
        ? setRuntimeLayoutOverride(
            this.owner,
            LAYOUT_MAX_VISIBLE_SETTING,
            String(cap),
          )
        : { ok: false as const };
      if (!valid.ok) return { ok: false, reason: "invalid-value", notices: [] };
    }
    const notices = this.changeLimits((next) => ({
      type: "setCap",
      cap: next.cap ?? next.preset.agents.maxVisible,
    }));
    return { ok: true, notices };
  }

  setPlacement(placement: string): LayoutCommandResult {
    if (this.disposed) return { ok: false, reason: "not-ready", notices: [] };
    const result = setRuntimeLayoutOverride(
      this.owner,
      LAYOUT_PLACEMENT_SETTING,
      placement,
    );
    if (!result.ok) return { ok: false, reason: "invalid-value", notices: [] };
    this.refreshConfig();
    if (this.enabled && this.state !== undefined) {
      this.dispatch({ type: "tick" });
    }
    this.requestReconcile();
    return { ok: true, notices: [] };
  }

  promote(key: AgentKey, slot?: number): LayoutCommandResult {
    return this.command(
      [
        slot === undefined
          ? { type: "userPromote", key }
          : { type: "userPromote", key, slot },
      ],
      [key],
    );
  }

  swap(a: AgentKey, b: AgentKey): LayoutCommandResult {
    return this.command([{ type: "userSwap", a, b }], [a, b]);
  }

  pin(key: AgentKey): LayoutCommandResult {
    return this.command([{ type: "userPin", key, pinned: true }], [key]);
  }

  unpin(key: AgentKey): LayoutCommandResult {
    return this.command([{ type: "userPin", key, pinned: false }], []);
  }

  park(key: AgentKey): LayoutCommandResult {
    return this.command([{ type: "userPark", key }], [key]);
  }

  /** Explicit restore: proceeds even after manual changes (the user asked). */
  restore(): LayoutCommandResult {
    const keys =
      this.state?.agents.filter(isManagedEntry).map((entry) => entry.key) ?? [];
    return this.command([{ type: "userRestore" }], keys);
  }

  /** Leave a manual or suspended mode and manage the layout again. */
  resume(): LayoutCommandResult {
    const result = this.command([{ type: "resume" }], []);
    if (result.ok) {
      this.userChanged = false;
      this.failing = false;
      this.retryAt = undefined;
    }
    return result;
  }

  /**
   * Whether the latest settings read found layouts on. No I/O: the settings
   * are re-read on every run, and the poller requests a run each tick.
   */
  get settingsEnabled(): boolean {
    return this.enabled && !this.disposed;
  }

  /** Current status; preset, cap, and sources are resolved fresh. */
  status(): LayoutControllerStatus {
    const state = this.state;
    const read = readLayoutSettingsWithStatus(this.pi, {
      ...this.storage,
      owner: this.owner,
    });
    const keepLast = read.layoutUnresolved && this.config !== undefined;
    const fresh = keepLast
      ? this.config
      : toLayoutConfig(read.settings, this.host.mux);
    const enabled = fresh !== undefined && !this.disposed;
    const overridden =
      getRuntimeLayoutOverrides(this.owner)[LAYOUT_SETTING] !== undefined;
    const assignments =
      state?.agents.map((entry) => ({
        key: entry.key,
        kind: entry.kind,
        ...(entry.paneId === undefined ? {} : { paneId: entry.paneId }),
        status: agentStatus(state, entry.key),
      })) ?? [];
    return {
      enabled,
      presetId: fresh === undefined ? "off" : fresh.preset.id,
      cap:
        fresh === undefined || state === undefined
          ? undefined
          : effectiveCap(state, fresh),
      mode: !enabled ? "off" : (state?.mode ?? "idle"),
      sources: read.settings.sources,
      ...(overridden && read.settings.sources[LAYOUT_SETTING] === "flag"
        ? { shadowedBy: "flag" as const }
        : {}),
      settingsUnresolved: read.layoutUnresolved,
      degradations: [...this.degradations],
      notices: [...this.notices],
      assignments,
      ...(state?.suspendedUntil === undefined
        ? {}
        : { suspendedUntil: state.suspendedUntil }),
      restorePending: this.original !== undefined && this.mutated,
    };
  }

  private command(
    events: readonly LayoutEvent[],
    explicit: readonly AgentKey[],
  ): LayoutCommandResult {
    if (this.disposed) return { ok: false, reason: "not-ready", notices: [] };
    if (!this.enabled || this.config === undefined) {
      return { ok: false, reason: "off", notices: [] };
    }
    if (this.state === undefined) {
      return { ok: false, reason: "not-ready", notices: [] };
    }
    const notices = events.flatMap((event) => this.dispatch(event).notices);
    if (notices.some((notice) => REFUSAL_NOTICES.has(notice.code))) {
      return { ok: false, reason: "refused", notices };
    }
    for (const key of explicit) this.explicitKeys.add(key);
    this.requestReconcile();
    return { ok: true, notices };
  }

  /**
   * Runtime overrides are the source of truth for preset and cap. The engine
   * still sees an explicit `setPreset`/`setCap` against the previous
   * configuration, so a manual host trims to the new cap only on commands;
   * the engine-side override is dropped right after.
   */
  private changeLimits(
    event: (next: LayoutConfig) => LayoutEvent,
  ): readonly LayoutNotice[] {
    const previous = this.config;
    this.refreshConfig();
    const next = this.enabled ? this.config : undefined;
    let notices: readonly LayoutNotice[] = [];
    if (next !== undefined && previous !== undefined && this.state) {
      const result = reduce(
        this.state,
        event(next),
        previous,
        this.caps,
        this.clock.now(),
      );
      this.state = { ...result.state, overrides: {} };
      notices = result.desired.notices;
      this.recordNotices(notices);
      this.dispatch({ type: "tick" });
    }
    this.requestReconcile();
    return notices;
  }

  // -------------------------------------------------------------------------
  // Restore
  // -------------------------------------------------------------------------

  /**
   * Bounded synchronous restore for the shutdown path. Call after managed
   * panes were killed or broken out (the adapter reports `mismatch` while
   * they remain) and after `dispose`. Refuses with `busy` while an adapter
   * call is still in flight, and skips after user changes like the
   * automatic restore. Works while layouts are off when an earlier episode
   * left a restore pending, including one loaded from the store.
   */
  restoreSync(): LayoutRestoreSyncResult {
    this.loadOnce();
    if (!this.mutated) {
      return { status: "skipped", reason: "nothing-to-restore" };
    }
    if (this.original === undefined) {
      return { status: "skipped", reason: "no-snapshot" };
    }
    if (this.isUserArranged()) {
      this.addNotice({ code: "restore-skipped-manual" });
      return { status: "skipped", reason: "manual" };
    }
    if (this.inflight !== undefined)
      return { status: "failed", reason: "busy" };
    let result: RestoreResult;
    try {
      result = this.adapter.restoreSync(this.host, this.original);
    } catch (error) {
      // The contract says never throws; a broken adapter must not break
      // the shutdown path either.
      debugLog("error", "layout_restore_sync_threw", {
        error: failureMessage(error),
      });
      result = { ok: false, reason: "command-failed" };
    }
    if (!result.ok) {
      debugLog("warn", "layout_restore_sync_failed", { reason: result.reason });
      return { status: "failed", reason: result.reason };
    }
    this.original = undefined;
    this.mutated = false;
    this.lastApplied = undefined;
    this.save();
    return { status: "restored", changed: result.changed };
  }

  private isUserArranged(): boolean {
    const state = this.state;
    if (this.userChanged) return true;
    if (state === undefined) return false;
    return (
      isManualMode(state.mode) ||
      (state.mode === "suspended" &&
        state.resumeMode !== undefined &&
        isManualMode(state.resumeMode))
    );
  }

  // -------------------------------------------------------------------------
  // Engine plumbing
  // -------------------------------------------------------------------------

  /**
   * Re-read the settings. An unresolvable `layout` value (unreadable file,
   * preset that vanished) keeps the last good configuration; only a
   * resolved `off` turns layouts off.
   */
  private refreshConfig(): void {
    const read = readLayoutSettingsWithStatus(this.pi, {
      ...this.storage,
      owner: this.owner,
    });
    if (read.layoutUnresolved && this.config !== undefined) {
      debugLog("warn", "layout_settings_kept", { reason: "unresolved" });
      return;
    }
    const next = toLayoutConfig(read.settings, this.host.mux);
    this.enabled = next !== undefined;
    if (next !== undefined) this.config = next;
  }

  private findEntry(key: AgentKey): AgentEntry | undefined {
    return this.state?.agents.find((entry) => entry.key === key);
  }

  private dispatch(event: LayoutEvent): DesiredLayout {
    const state = this.state;
    const config = this.config;
    if (state === undefined || config === undefined) {
      throw new Error("layout controller dispatch without state");
    }
    const result = reduce(state, event, config, this.caps, this.clock.now());
    this.state = result.state;
    this.desired = result.desired;
    if (isManualMode(result.state.mode)) this.userChanged = true;
    this.recordNotices(result.desired.notices);
    return result.desired;
  }

  private recordNotices(notices: readonly LayoutNotice[]): void {
    for (const notice of notices) this.addNotice(notice);
  }

  private addNotice(notice: {
    readonly code: LayoutControllerNoticeCode;
    readonly key?: AgentKey;
  }): void {
    const entry: LayoutControllerNotice = {
      ...notice,
      at: this.clock.now(),
    };
    this.notices = [...this.notices, entry].slice(-MAX_NOTICES);
    try {
      this.onNotice?.(entry);
    } catch (error) {
      debugLog("warn", "layout_notice_listener_failed", {
        error: failureMessage(error),
      });
    }
  }

  private managedPanes(): string[] {
    return (this.state?.agents ?? []).flatMap((entry) =>
      isManagedEntry(entry) && entry.paneId !== undefined ? [entry.paneId] : [],
    );
  }

  private panesFor(keys: Iterable<AgentKey>): string[] {
    return [...keys].flatMap((key) => {
      const paneId = this.findEntry(key)?.paneId;
      return paneId === undefined ? [] : [paneId];
    });
  }

  /** Reconcile the engine's agents with the session registries. */
  private syncAgents(): void {
    if (this.agentSource === undefined || this.state === undefined) return;
    let views: readonly AgentView[];
    try {
      views = this.agentSource();
    } catch (error) {
      debugLog("warn", "layout_agent_source_failed", {
        error: failureMessage(error),
      });
      return;
    }
    const seen = new Set<AgentKey>();
    for (const view of views) {
      if (typeof view.key !== "string" || view.key.length === 0) continue;
      seen.add(view.key);
      this.released.delete(view.key);
      this.syncView(view);
    }
    const now = this.clock.now();
    const reserved = new Set(
      [...this.reservations.values()].map((record) => record.key),
    );
    for (const [key, until] of this.released) {
      if (until <= now) this.released.delete(key);
    }
    for (const entry of this.state.agents) {
      const kept = reserved.has(entry.key) || this.released.has(entry.key);
      if (!seen.has(entry.key) && !kept) {
        this.dispatch({ type: "closed", key: entry.key });
      }
    }
  }

  private syncView(view: AgentView): void {
    const entry = this.findEntry(view.key);
    if (entry === undefined) {
      this.dispatch({ type: "spawned", agent: view });
      return;
    }
    if (entry.paneId === undefined && view.paneId !== undefined) {
      this.dispatch({
        type: "reservationBound",
        key: view.key,
        paneId: view.paneId,
      });
    } else if (
      entry.paneId !== undefined &&
      view.paneId !== undefined &&
      entry.paneId !== view.paneId
    ) {
      // The registry knows the live pane (for example after a reload with a
      // stale saved state); move the agent's identity onto it.
      this.rebindPane(view.key, view.paneId);
    }
    if (entry.activity !== view.activity) {
      this.dispatch({
        type: "statusChanged",
        key: view.key,
        activity: view.activity,
      });
    }
  }

  private rebindPane(key: AgentKey, paneId: string): void {
    const state = this.state;
    if (state === undefined) return;
    this.state = {
      ...state,
      agents: state.agents.map((entry) =>
        entry.key === key ? { ...entry, paneId } : entry,
      ),
    };
    this.journal = [];
  }

  // -------------------------------------------------------------------------
  // One run
  // -------------------------------------------------------------------------

  private async runOnce(): Promise<void> {
    this.refreshConfig();
    if (!this.enabled) {
      await this.windDown();
      return;
    }
    this.active = true;
    this.loadOnce();
    await this.ensureCaps();
    if (this.disposed) return;
    if (this.state === undefined && !(await this.initState())) return;
    this.syncAgents();
    this.dispatch({ type: "tick" });
    const state = this.state;
    if (state === undefined || state.mode === "suspended") return;
    if (!this.hasManagedWork(state)) this.resetBaseline();
    if (this.needsFreshOriginal()) {
      await this.takeOriginal();
      if (this.disposed) return;
    }
    if (!this.hasManagedWork(state)) return;
    if (this.caps.observe === "none") {
      this.degradations = ["observe-none"];
      // Nothing can be parked or restored without observation.
      if (state.mode === "restoring") this.restoreFinished();
      return;
    }
    const observation = await this.observe();
    if (this.disposed || observation === undefined) return;
    await this.reconcile(observation);
  }

  private hasManagedWork(state: LayoutState): boolean {
    return (
      state.mode !== "idle" ||
      state.agents.some(isManagedEntry) ||
      this.reservations.size > 0
    );
  }

  /**
   * Without managed agents the current arrangement is the baseline: an
   * episode that ended without a restore (manual, `never`) leaves the user's
   * arrangement as the new original.
   */
  private resetBaseline(): void {
    this.mutated = false;
    this.userChanged = false;
    this.lastApplied = undefined;
    this.journal = [];
  }

  private async initState(): Promise<boolean> {
    let size = UNOBSERVED_HOST_SIZE;
    if (this.caps.observe !== "none") {
      const seen = await this.observe();
      if (this.disposed || seen === undefined) return false;
      if (validHostSize(seen.hostSize)) size = seen.hostSize;
    }
    this.initFailures = 0;
    if (this.state === undefined) {
      this.state = initialLayoutState({
        hostPaneId: this.host.hostPaneId,
        hostSize: size,
      });
    }
    return true;
  }

  private loadOnce(): void {
    if (this.loaded || this.store === undefined) return;
    this.loaded = true;
    let raw: unknown;
    try {
      raw = this.store.load();
    } catch (error) {
      debugLog("warn", "layout_state_load_failed", {
        error: failureMessage(error),
      });
      return;
    }
    if (raw === undefined || raw === null) return;
    const snapshot = parseLayoutControllerSnapshot(raw, this.host, {
      now: this.clock.now(),
      ...(this.hostInstance === undefined
        ? {}
        : { hostInstance: this.hostInstance }),
    });
    if (snapshot === undefined) {
      debugLog("warn", "layout_state_ignored", { reason: "invalid" });
      return;
    }
    // Engine state only matters while layouts are on; a pending restore
    // matters either way.
    if (this.enabled) {
      this.state = snapshot.state;
      this.lastApplied = snapshot.lastApplied;
    }
    this.original = snapshot.original;
    this.originalEpoch += 1;
    this.mutated = snapshot.mutated;
    this.userChanged = snapshot.userChanged;
    this.lastSaved = JSON.stringify(snapshot);
  }

  private async ensureCaps(): Promise<void> {
    const now = this.clock.now();
    const empty =
      this.caps.observe === "none" && this.caps.placement === "none";
    if (
      this.capsAt !== undefined &&
      (!empty || now - this.capsAt < RENEGOTIATE_MS)
    ) {
      return;
    }
    this.capsAt = now;
    this.caps = await this.call(
      (signal) => this.adapter.capabilities(this.host, signal),
      () => NO_LAYOUT_CAPABILITIES,
    );
  }

  /**
   * Layouts were turned off. Make one final park-and-restore attempt for
   * the running episode (skipped after user changes), then forget the
   * episode. A restore that did not happen stays pending, with the store,
   * so `restoreSync` can still restore at shutdown.
   */
  private async windDown(): Promise<void> {
    this.clearTimer();
    if (!this.active) return;
    const state = this.state;
    const pending = this.mutated && this.original !== undefined;
    if (
      pending &&
      state !== undefined &&
      state.mode !== "suspended" &&
      this.caps.observe !== "none"
    ) {
      if (this.isUserArranged()) {
        this.addNotice({ code: "restore-skipped-manual" });
      } else {
        this.dispatch({ type: "userRestore" });
        const observation = await this.observe();
        if (!this.disposed && observation !== undefined) {
          await this.reconcile(observation);
        }
      }
    }
    this.goDormant();
  }

  private goDormant(): void {
    this.clearTimer();
    this.active = false;
    this.state = undefined;
    this.desired = undefined;
    this.lastApplied = undefined;
    this.journal = [];
    this.degradations = [];
    this.failing = false;
    this.initFailures = 0;
    this.retryAt = undefined;
    this.reservations.clear();
    this.released.clear();
    this.explicitKeys.clear();
    this.capsAt = undefined;
    this.caps = NO_LAYOUT_CAPABILITIES;
    if (this.mutated && this.original !== undefined) return;
    this.original = undefined;
    this.mutated = false;
    this.userChanged = false;
    this.lastSaved = undefined;
    try {
      this.store?.clear();
    } catch (error) {
      debugLog("warn", "layout_state_clear_failed", {
        error: failureMessage(error),
      });
    }
  }

  private async takeOriginal(): Promise<void> {
    const exclude = this.managedPanes();
    const before = this.mutated;
    const result = await this.call(
      (signal) => this.adapter.snapshot({ host: this.host, exclude, signal }),
      (reason) => ({ ok: false, reason }) as const,
    );
    // A visible placement handed out meanwhile makes this snapshot unsafe.
    if (this.mutated && !before) return;
    if (result.ok) {
      this.original = result.snapshot;
      this.originalAt = this.clock.now();
      this.originalEpoch += 1;
      return;
    }
    if (result.reason === "unsupported" || result.reason === "version") {
      this.snapshotUnsupported = true;
      return;
    }
    debugLog("warn", "layout_snapshot_failed", { reason: result.reason });
  }

  private async observe(): Promise<AdapterObservation | undefined> {
    const managed = this.managedPanes();
    const snapshot = this.original;
    const result = await this.call(
      (signal) =>
        this.adapter.observe({
          host: this.host,
          managed,
          ...(snapshot === undefined ? {} : { snapshot }),
          signal,
        }),
      (reason) => ({ ok: false, reason }) as const,
    );
    if (result.ok) return result.observation;
    if (!this.disposed) this.recordFailure("observe", result.reason);
    return undefined;
  }

  /** Feed what the observation says about the host into the engine. */
  private observedEvents(observation: AdapterObservation): void {
    const state = this.state;
    if (state === undefined) return;
    const size = observation.hostSize;
    if (
      validHostSize(size) &&
      (size.cols !== state.hostSize.cols || size.rows !== state.hostSize.rows)
    ) {
      this.dispatch({ type: "hostResized", size });
    }
    if (observation.engagedPaneId !== this.state?.engagedPaneId) {
      this.dispatch(
        observation.engagedPaneId === undefined
          ? { type: "engagedChanged" }
          : { type: "engagedChanged", paneId: observation.engagedPaneId },
      );
    }
    if (observation.zoomed !== (this.state?.hostZoomed === true)) {
      this.dispatch({ type: "zoomChanged", zoomed: observation.zoomed });
    }
    // The region no longer matches the snapshot: structural drift.
    if (observation.manual !== undefined) {
      this.dispatch({ type: "observedDrift", drift: "structural" });
    }
  }

  private async reconcile(observation: AdapterObservation): Promise<void> {
    this.observedEvents(observation);
    this.dispatch({ type: "tick" });
    const desired = this.desired;
    if (desired === undefined) return;
    // Explicit panes cover the commands seen up to this plan; commands
    // accepted while the batch runs keep theirs for the next one.
    const explicitKeys = [...this.explicitKeys];
    try {
      await this.planAndApply(observation, desired, explicitKeys);
    } finally {
      for (const key of explicitKeys) this.explicitKeys.delete(key);
    }
  }

  private async planAndApply(
    observation: AdapterObservation,
    desired: DesiredLayout,
    explicitKeys: readonly AgentKey[],
  ): Promise<void> {
    const planned = plan(
      desired,
      observation,
      this.caps,
      this.lastApplied,
      this.journal,
    );
    this.journal = [];
    this.degradations = planned.degradations;
    if (planned.drift.length > 0 || observation.manual !== undefined) {
      this.adoptDrift(observation, planned.drift, desired);
      return;
    }
    // Restoring after the user changed the arrangement would clobber it;
    // an explicit restore command still proceeds.
    const skipRestore =
      this.isUserArranged() && this.state?.userRestore !== true;
    const restorePlanned = planned.ops.some((op) => op.kind === "restore");
    const ops = planned.ops
      .slice(0, MAX_OPS_PER_PLAN)
      .filter((op) => !(skipRestore && op.kind === "restore"));
    if (ops.length === 0) {
      this.lastApplied = recordApplied(
        observation,
        [],
        desired,
        this.lastApplied,
      );
      this.clearFailures();
      if (restorePlanned && skipRestore) this.skipRestore();
      // Parks are done and the backend cannot restore: end the episode.
      else if (desired.restore && this.caps.restore === "none") {
        this.restoreFinished();
      }
      return;
    }
    await this.applyBatch(
      ops,
      observation,
      desired,
      this.panesFor(explicitKeys),
      restorePlanned && skipRestore,
    );
  }

  private adoptDrift(
    observation: AdapterObservation,
    drift: Parameters<typeof driftEvents>[0],
    desired: DesiredLayout,
  ): void {
    const before = this.shape();
    for (const event of driftEvents(drift, desired)) this.dispatch(event);
    this.lastApplied = recordApplied(
      observation,
      [],
      this.desired ?? desired,
      this.lastApplied,
      { adoptUnknown: true },
    );
    // Replan against the adopted record when adoption changed membership.
    if (this.shape() !== before) this.dirty = true;
  }

  private shape(): string {
    const state = this.state;
    if (state === undefined) return "";
    return JSON.stringify([
      state.mode,
      state.slots,
      state.agents.map((entry) => [entry.key, entry.phase]),
    ]);
  }

  private async applyBatch(
    ops: readonly LayoutOp[],
    observation: AdapterObservation,
    desired: DesiredLayout,
    explicitPanes: readonly string[],
    skipRestoreAfter: boolean,
  ): Promise<void> {
    const managed = this.managedPanes();
    const snapshot = this.original;
    this.mutated = true;
    const result = await this.call(
      (signal) =>
        this.adapter.apply({
          host: this.host,
          ops,
          managed,
          ...(snapshot === undefined ? {} : { snapshot }),
          expectFingerprint: observation.fingerprint,
          ...(explicitPanes.length === 0 ? {} : { explicitPanes }),
          signal,
        }),
      (reason) => ({ outcomes: failAll(ops, reason) }),
      applyTimeoutMs(this.timeoutMs, ops.length),
    );
    if (this.disposed) return;
    const outcomes = normalizeOutcomes(ops, result.outcomes);
    const applied = outcomes.flatMap((outcome) =>
      outcome.status === "applied" ? [outcome.op] : [],
    );
    const stopped = outcomes.find(
      (outcome) => outcome.status !== "applied" && outcome.status !== "skipped",
    );
    if (stopped !== undefined) this.journal = journalFromOutcomes(outcomes);
    const after = await this.observe();
    if (this.disposed) return;
    if (after !== undefined) {
      this.lastApplied = recordApplied(
        after,
        applied,
        desired,
        this.lastApplied,
      );
    }
    if (applied.some((op) => op.kind === "restore")) {
      this.restoreFinished();
    }
    if (stopped === undefined) {
      this.clearFailures();
      if (skipRestoreAfter) this.skipRestore();
      return;
    }
    this.batchStopped(stopped);
  }

  /** A clean run ends a failure streak. */
  private clearFailures(): void {
    this.failing = false;
    this.retryAt = undefined;
    if ((this.state?.failures ?? 0) > 0) {
      this.dispatch({ type: "applyResult", ok: true });
    }
  }

  private batchStopped(stopped: OpOutcome): void {
    if (stopped.status === "applied" || stopped.status === "skipped") return;
    const refused = stopped.status === "refused";
    if (
      refused &&
      stopped.op.kind === "restore" &&
      TERMINAL_RESTORE_REFUSALS.has(stopped.reason)
    ) {
      // The backend can never restore this arrangement; retrying would not
      // help. Read failures (timeouts and the like) are retried instead.
      debugLog("warn", "layout_restore_refused", { reason: stopped.reason });
      this.addNotice({ code: "restore-unavailable" });
      this.restoreFinished();
      return;
    }
    if (refused && BENIGN_REFUSALS.has(stopped.reason)) {
      debugLog("info", "layout_batch_deferred", {
        op: stopped.op.kind,
        reason: stopped.reason,
      });
      // The host changed under the batch: observe again right away.
      if (stopped.reason === "stale" || stopped.reason === "missing-pane") {
        this.dirty = true;
      }
      return;
    }
    this.recordFailure(stopped.op.kind, stopped.reason);
  }

  private recordFailure(step: string, reason: AdapterFailure | string): void {
    debugLog("warn", "layout_step_failed", { step, reason });
    if (!this.failing) {
      this.failing = true;
      this.addNotice({ code: "layout-error" });
    }
    if (this.state === undefined || this.config === undefined) {
      // Not started yet: back off exponentially up to the maximum.
      this.initFailures += 1;
      this.retryAt =
        this.clock.now() +
        Math.min(
          LAYOUT_TIMING.maxBackoffMs,
          FAILURE_RETRY_MS * 2 ** Math.min(this.initFailures - 1, 16),
        );
      return;
    }
    this.dispatch({ type: "applyResult", ok: false });
    this.retryAt =
      this.state.mode === "suspended" || this.state.mode === "idle"
        ? undefined
        : this.clock.now() + FAILURE_RETRY_MS;
  }

  /** End the episode without restoring; the notice says why. */
  private skipRestore(): void {
    this.addNotice({ code: "restore-skipped-manual" });
    if (this.state?.mode === "restoring") {
      this.dispatch({ type: "restoreCompleted" });
    }
  }

  private restoreFinished(): void {
    if (this.state?.mode === "restoring") {
      this.dispatch({ type: "restoreCompleted" });
    }
    this.original = undefined;
    this.mutated = false;
    this.userChanged = false;
    // Retake the baseline promptly for the next episode.
    this.dirty = true;
  }

  // -------------------------------------------------------------------------
  // After a run: persistence and timers
  // -------------------------------------------------------------------------

  private finishRun(): void {
    if (this.disposed) return;
    this.save();
    if (this.active) this.scheduleWake();
  }

  private save(): void {
    if (this.store === undefined || this.state === undefined) return;
    const snapshot = this.snapshot();
    if (snapshot === undefined) return;
    const json = JSON.stringify(snapshot);
    if (json === this.lastSaved) return;
    try {
      this.store.save(snapshot);
      this.lastSaved = json;
    } catch (error) {
      debugLog("warn", "layout_state_save_failed", {
        error: failureMessage(error),
      });
    }
  }

  /** The persistable controller state; undefined while not started. */
  snapshot(): LayoutControllerSnapshot | undefined {
    const state = this.state;
    if (state === undefined) return undefined;
    const {
      overrides: _overrides,
      focusRequest: _focus,
      zoomRequest: _zoom,
      ...rest
    } = state;
    const bound = state.agents.filter((entry) => entry.paneId !== undefined);
    const keys = new Set(bound.map((entry) => entry.key));
    const { server, socketName, session } = this.host;
    return {
      schemaVersion: LAYOUT_CONTROLLER_SNAPSHOT_VERSION,
      mux: this.host.mux,
      hostPaneId: this.host.hostPaneId,
      ...(server === undefined ? {} : { server }),
      ...(socketName === undefined ? {} : { socketName }),
      ...(session === undefined ? {} : { session }),
      ...(this.hostInstance === undefined
        ? {}
        : { hostInstance: this.hostInstance }),
      state: {
        ...rest,
        overrides: {},
        agents: bound.map(({ reservation: _reservation, ...entry }) => entry),
        slots: state.slots.filter((key) => keys.has(key)),
      },
      ...(this.lastApplied === undefined
        ? {}
        : { lastApplied: this.lastApplied }),
      ...(this.original === undefined ? {} : { original: this.original }),
      mutated: this.mutated,
      userChanged: this.userChanged,
    };
  }

  private scheduleWake(): void {
    this.clearTimer();
    const now = this.clock.now();
    const times = [
      this.desired?.wakeAt,
      this.retryAt,
      this.state?.suspendedUntil,
      this.idleRefreshAt(),
      ...this.released.values(),
    ].filter((time): time is number => time !== undefined);
    if (times.length === 0) return;
    const at = Math.min(...times);
    this.timer = this.clock.setTimeout(
      () => {
        this.timer = undefined;
        if (this.retryAt !== undefined && this.clock.now() >= this.retryAt) {
          this.retryAt = undefined;
        }
        this.requestReconcile();
      },
      Math.max(0, at - now),
    );
  }

  /** While idle and unchanged, keep the original fresh for the next launch. */
  private idleRefreshAt(): number | undefined {
    const state = this.state;
    if (
      state === undefined ||
      state.mode !== "idle" ||
      this.mutated ||
      this.snapshotUnsupported ||
      this.caps.restore !== "exact" ||
      this.reservations.size > 0
    ) {
      return undefined;
    }
    return this.original === undefined
      ? this.clock.now() + FAILURE_RETRY_MS
      : this.originalAt + SNAPSHOT_REFRESH_MS;
  }

  private clearTimer(): void {
    if (this.timer === undefined) return;
    this.clock.clearTimeout(this.timer);
    this.timer = undefined;
  }

  /**
   * One adapter call bounded by `timeoutMs` and aborted on dispose. An
   * abandoned call gets up to `SETTLE_MS` to finish before the queue moves
   * on, so backend calls do not overlap.
   */
  private async call<T>(
    run: (signal: AbortSignal) => Promise<T>,
    fail: (reason: AdapterFailure) => T,
    timeoutMs = this.timeoutMs,
  ): Promise<T> {
    const abort = new AbortController();
    this.inflight = abort;
    let timedOut = false;
    const handle = this.clock.setTimeout(() => {
      timedOut = true;
      abort.abort();
    }, timeoutMs);
    const work = run(abort.signal).catch((error: unknown) => {
      // Adapters never reject by contract; treat a broken one as a failure.
      debugLog("warn", "layout_adapter_rejected", {
        error: failureMessage(error),
      });
      return fail("command-failed");
    });
    const aborted = new Promise<"aborted">((resolve) => {
      if (abort.signal.aborted) resolve("aborted");
      abort.signal.addEventListener("abort", () => resolve("aborted"), {
        once: true,
      });
    });
    try {
      const first = await Promise.race([work, aborted]);
      if (first !== "aborted") return first;
      await this.settle(work);
      return fail(timedOut ? "timeout" : "aborted");
    } finally {
      this.clock.clearTimeout(handle);
      if (this.inflight === abort) this.inflight = undefined;
    }
  }

  private async settle(work: Promise<unknown>): Promise<void> {
    let handle: unknown;
    const limit = new Promise<void>((resolve) => {
      handle = this.clock.setTimeout(resolve, SETTLE_MS);
    });
    try {
      await Promise.race([work.then(() => undefined), limit]);
    } finally {
      this.clock.clearTimeout(handle);
    }
  }
}

/** Larger batches get more time, within a hard cap. */
export function applyTimeoutMs(baseMs: number, ops: number): number {
  return Math.min(baseMs + APPLY_TIMEOUT_PER_OP_MS * ops, MAX_APPLY_TIMEOUT_MS);
}

function failAll(
  ops: readonly LayoutOp[],
  reason: AdapterFailure,
): OpOutcome[] {
  // Sent but unconfirmed: any of them may have taken effect.
  return ops.map((op) => ({ op, status: "failed", reason }));
}

/** One outcome per op; a short or malformed reply counts as failed. */
function normalizeOutcomes(
  ops: readonly LayoutOp[],
  outcomes: readonly OpOutcome[],
): OpOutcome[] {
  return ops.map(
    (op, index) =>
      outcomes[index] ?? { op, status: "failed", reason: "malformed" },
  );
}

// ---------------------------------------------------------------------------
// Registry
// ---------------------------------------------------------------------------

const REGISTRY_KEY = Symbol.for("pi-subagentura.layout-controllers");

/**
 * On globalThis so every copy of this module in the process (reloads,
 * in-process sub-agent sessions) shares one owner-keyed registry.
 */
function controllers(): Map<LayoutOverrideOwner, LayoutController> {
  const holder = globalThis as typeof globalThis & {
    [REGISTRY_KEY]?: Map<LayoutOverrideOwner, LayoutController>;
  };
  return (holder[REGISTRY_KEY] ??= new Map());
}

/** Make `controller` the one `requestLayoutReconcile(owner)` reaches. */
export function registerLayoutController(
  controller: LayoutController,
): () => void {
  const registry = controllers();
  const previous = registry.get(controller.owner);
  if (previous !== undefined && previous !== controller) previous.dispose();
  registry.set(controller.owner, controller);
  return () => unregisterLayoutController(controller);
}

function unregisterLayoutController(controller: LayoutController): void {
  const registry = controllers();
  if (registry.get(controller.owner) === controller) {
    registry.delete(controller.owner);
  }
}

export function getLayoutController(
  owner: LayoutOverrideOwner | undefined,
): LayoutController | undefined {
  return owner === undefined ? undefined : controllers().get(owner);
}

export interface LayoutReconcileHint {
  readonly reason?: string;
  readonly key?: AgentKey;
}

/**
 * Hook sites call this when agents spawn, settle, or close. A no-op without
 * a registered controller (layouts off, child sessions, detached hosts).
 */
export function requestLayoutReconcile(
  owner: LayoutOverrideOwner | undefined,
  _hint?: LayoutReconcileHint,
): void {
  getLayoutController(owner)?.requestReconcile();
}

// ---------------------------------------------------------------------------
// Snapshot validation
// ---------------------------------------------------------------------------

type Rec = Record<string, unknown>;

const MAX_SAVED_AGENTS = 256;
const MAX_SAVED_PANES = 512;
const MAX_ID_LENGTH = 256;

const AGENT_KINDS: readonly AgentKind[] = [
  "standalone",
  "workflow-agent",
  "in-process-viewer",
  "workflow-viewer",
  "artifact-viewer",
  "descendant",
];
const ACTIVITIES: readonly AgentActivity[] = ["running", "idle", "exited"];
const VISIBILITIES: readonly VisibilityRequest[] = [
  "auto",
  "visible",
  "hidden",
];
const PHASES: readonly AgentPhase[] = ["visible", "parked", "userParked"];
const MODES: readonly HostMode[] = [
  "idle",
  "active",
  "manual-geometry",
  "manual",
  "restoring",
  "suspended",
];

function isRec(value: unknown): value is Rec {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function id(value: unknown): string | undefined {
  return typeof value === "string" &&
    value.length > 0 &&
    value.length <= MAX_ID_LENGTH
    ? value
    : undefined;
}

function finite(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value)
    ? value
    : undefined;
}

function count(value: unknown): number | undefined {
  return Number.isSafeInteger(value) && (value as number) >= 0
    ? (value as number)
    : undefined;
}

function member<T extends string>(
  value: unknown,
  allowed: readonly T[],
): T | undefined {
  return allowed.find((candidate) => candidate === value);
}

function ids(value: unknown): string[] | undefined {
  if (!Array.isArray(value) || value.length > MAX_SAVED_PANES) return undefined;
  const parsed = value.map(id);
  return parsed.every((item): item is string => item !== undefined)
    ? parsed
    : undefined;
}

function hostSize(value: unknown): HostSize | undefined {
  if (!isRec(value)) return undefined;
  const size = { cols: value["cols"], rows: value["rows"] } as HostSize;
  return validHostSize(size) ? { cols: size.cols, rows: size.rows } : undefined;
}

function optional<T>(
  value: unknown,
  parse: (raw: unknown) => T | undefined,
): { ok: true; value: T | undefined } | { ok: false } {
  if (value === undefined) return { ok: true, value: undefined };
  const parsed = parse(value);
  return parsed === undefined ? { ok: false } : { ok: true, value: parsed };
}

function parseAgent(value: unknown, now: number): AgentEntry | undefined {
  if (!isRec(value)) return undefined;
  const key = id(value["key"]);
  const kind = member(value["kind"], AGENT_KINDS);
  const seq = count(value["seq"]);
  // Reservations never survive a reload: their launch is gone.
  const paneId = id(value["paneId"]);
  const activity = member(value["activity"], ACTIVITIES);
  const prevActivity = member(value["prevActivity"], ACTIVITIES);
  const activityAt = finite(value["activityAt"]);
  const visibility = member(value["visibility"], VISIBILITIES);
  const phase = member(value["phase"], PHASES);
  const visibleSince = optional(value["visibleSince"], finite);
  const userShownAt = optional(value["userShownAt"], finite);
  const pinned = value["pinned"];
  const userPromoted = value["userPromoted"];
  if (
    key === undefined ||
    kind === undefined ||
    seq === undefined ||
    paneId === undefined ||
    activity === undefined ||
    prevActivity === undefined ||
    activityAt === undefined ||
    visibility === undefined ||
    phase === undefined ||
    !visibleSince.ok ||
    !userShownAt.ok ||
    typeof pinned !== "boolean" ||
    typeof userPromoted !== "boolean"
  ) {
    return undefined;
  }
  return {
    key,
    kind,
    seq,
    paneId,
    activity,
    prevActivity,
    // Times from the store are untrusted: never in the future.
    activityAt: Math.min(activityAt, now),
    visibility,
    phase,
    ...(visibleSince.value === undefined
      ? {}
      : { visibleSince: Math.min(visibleSince.value, now) }),
    pinned,
    userPromoted,
    ...(userShownAt.value === undefined
      ? {}
      : { userShownAt: Math.min(userShownAt.value, now) }),
  };
}

function parseAgents(value: unknown, now: number): AgentEntry[] | undefined {
  if (!Array.isArray(value) || value.length > MAX_SAVED_AGENTS) {
    return undefined;
  }
  const agents: AgentEntry[] = [];
  const keys = new Set<string>();
  const panes = new Set<string>();
  for (const raw of value) {
    const agent = parseAgent(raw, now);
    if (
      agent === undefined ||
      agent.paneId === undefined ||
      keys.has(agent.key) ||
      panes.has(agent.paneId)
    ) {
      return undefined;
    }
    keys.add(agent.key);
    panes.add(agent.paneId);
    agents.push(agent);
  }
  return agents;
}

/** Keep slots and phases consistent: visible exactly when slotted. */
function alignSlots(
  agents: readonly AgentEntry[],
  slots: readonly string[],
): { agents: AgentEntry[]; slots: string[] } {
  const visible = new Set(
    agents
      .filter((entry) => entry.phase === "visible")
      .map((entry) => entry.key),
  );
  const kept = [...new Set(slots)].filter((key) => visible.has(key));
  const slotted = new Set(kept);
  return {
    slots: kept,
    agents: agents.map((entry) => {
      if (entry.phase !== "visible" || slotted.has(entry.key)) return entry;
      const { visibleSince: _since, ...rest } = entry;
      return { ...rest, phase: "parked" };
    }),
  };
}

function parseState(
  value: unknown,
  host: LayoutHost,
  now: number,
): LayoutState | undefined {
  if (!isRec(value)) return undefined;
  const mode = member(value["mode"], MODES);
  const size = hostSize(value["hostSize"]);
  const agents = parseAgents(value["agents"], now);
  const slots = ids(value["slots"]);
  const nextSeq = count(value["nextSeq"]);
  const commandSeq = count(value["commandSeq"]);
  const failures = count(value["failures"]);
  const suspendedUntil = optional(value["suspendedUntil"], finite);
  const engaged = optional(value["engagedPaneId"], id);
  const resumeMode = optional(value["resumeMode"], (raw) =>
    member(raw, ["active", "manual-geometry", "manual", "restoring"] as const),
  );
  if (
    mode === undefined ||
    value["hostPaneId"] !== host.hostPaneId ||
    size === undefined ||
    agents === undefined ||
    slots === undefined ||
    nextSeq === undefined ||
    commandSeq === undefined ||
    failures === undefined ||
    !suspendedUntil.ok ||
    !engaged.ok ||
    !resumeMode.ok
  ) {
    return undefined;
  }
  const aligned = alignSlots(agents, slots);
  const maxSeq = Math.max(-1, ...aligned.agents.map((entry) => entry.seq));
  return {
    mode,
    hostPaneId: host.hostPaneId,
    hostSize: size,
    agents: aligned.agents,
    slots: aligned.slots,
    overrides: {},
    ...(engaged.value === undefined ? {} : { engagedPaneId: engaged.value }),
    ...(value["hostZoomed"] === true ? { hostZoomed: true as const } : {}),
    nextSeq: Math.max(nextSeq, maxSeq + 1),
    commandSeq,
    failures,
    ...(suspendedUntil.value === undefined
      ? {}
      : {
          suspendedUntil: Math.min(
            suspendedUntil.value,
            now + LAYOUT_TIMING.maxBackoffMs,
          ),
        }),
    ...(resumeMode.value === undefined ? {} : { resumeMode: resumeMode.value }),
    ...(value["userRestore"] === true ? { userRestore: true as const } : {}),
  };
}

function parseCell(value: unknown): PaneCell | undefined {
  if (!isRec(value)) return undefined;
  const paneId = id(value["paneId"]);
  const [x, y, cols, rows] = ["x", "y", "cols", "rows"].map((field) =>
    count(value[field]),
  );
  if (
    paneId === undefined ||
    x === undefined ||
    y === undefined ||
    cols === undefined ||
    rows === undefined
  ) {
    return undefined;
  }
  return { paneId, x, y, cols, rows };
}

function parseApplied(value: unknown): AppliedLayout | undefined {
  if (!isRec(value)) return undefined;
  const size = hostSize(value["hostSize"]);
  const region = ids(value["region"]);
  const parked = ids(value["parked"]);
  const elsewhere = ids(value["elsewhere"]);
  const cells = optional(value["cells"], (raw) => {
    if (!Array.isArray(raw) || raw.length > MAX_SAVED_PANES) return undefined;
    const parsed = raw.map(parseCell);
    return parsed.every((cell): cell is PaneCell => cell !== undefined)
      ? parsed
      : undefined;
  });
  const native = optional(value["native"], id);
  const focusSeq = optional(value["focusSeq"], count);
  const zoomSeq = optional(value["zoomSeq"], count);
  if (
    size === undefined ||
    region === undefined ||
    parked === undefined ||
    elsewhere === undefined ||
    !cells.ok ||
    !native.ok ||
    !focusSeq.ok ||
    !zoomSeq.ok ||
    typeof value["zoomed"] !== "boolean" ||
    typeof value["restored"] !== "boolean"
  ) {
    return undefined;
  }
  return {
    hostSize: size,
    region,
    parked,
    elsewhere,
    zoomed: value["zoomed"],
    restored: value["restored"],
    ...(cells.value === undefined ? {} : { cells: cells.value }),
    ...(native.value === undefined ? {} : { native: native.value }),
    ...(focusSeq.value === undefined ? {} : { focusSeq: focusSeq.value }),
    ...(zoomSeq.value === undefined ? {} : { zoomSeq: zoomSeq.value }),
  };
}

export interface ParseSnapshotOptions {
  /** Clamp stored times against this clock reading. */
  readonly now?: number;
  /** Reject a snapshot saved for a different server instance. */
  readonly hostInstance?: string;
}

/**
 * Validate a stored controller snapshot for `host`. Anything malformed, or
 * saved for another backend, server, socket, server instance, or host pane,
 * is rejected whole; an invalid `lastApplied` or `original` is dropped on
 * its own. Stored times are clamped so they never lie in the future.
 */
export function parseLayoutControllerSnapshot(
  value: unknown,
  host: LayoutHost,
  options: ParseSnapshotOptions = {},
): LayoutControllerSnapshot | undefined {
  if (!isRec(value)) return undefined;
  const instance = value["hostInstance"];
  if (
    value["schemaVersion"] !== LAYOUT_CONTROLLER_SNAPSHOT_VERSION ||
    value["mux"] !== host.mux ||
    value["hostPaneId"] !== host.hostPaneId ||
    value["server"] !== host.server ||
    value["socketName"] !== host.socketName ||
    value["session"] !== host.session ||
    (instance !== undefined && typeof instance !== "string") ||
    (options.hostInstance !== undefined &&
      instance !== undefined &&
      instance !== options.hostInstance)
  ) {
    return undefined;
  }
  const state = parseState(value["state"], host, options.now ?? Date.now());
  if (state === undefined) return undefined;
  const lastApplied = parseApplied(value["lastApplied"]);
  const original = value["original"];
  const validOriginal =
    isLayoutSnapshot(original) &&
    original.mux === host.mux &&
    original.hostPaneId === host.hostPaneId
      ? original
      : undefined;
  const { server, socketName, session } = host;
  return {
    schemaVersion: LAYOUT_CONTROLLER_SNAPSHOT_VERSION,
    mux: host.mux,
    hostPaneId: host.hostPaneId,
    ...(server === undefined ? {} : { server }),
    ...(socketName === undefined ? {} : { socketName }),
    ...(session === undefined ? {} : { session }),
    ...(typeof instance === "string" ? { hostInstance: instance } : {}),
    state,
    ...(lastApplied === undefined ? {} : { lastApplied }),
    ...(validOriginal === undefined ? {} : { original: validOriginal }),
    mutated: value["mutated"] === true && validOriginal !== undefined,
    userChanged: value["userChanged"] === true,
  };
}
