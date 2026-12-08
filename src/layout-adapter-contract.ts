/**
 * Layout adapter contract: the narrow boundary between the backend-agnostic
 * layout engine and a multiplexer backend. Adapters negotiate capabilities,
 * observe the managed region in the engine's normalized coordinates, apply
 * operation batches with per-operation outcomes, and restore the original
 * arrangement, including a bounded synchronous path for shutdown.
 *
 * Kept outside tsconfig.core.json: the core never imports it.
 */

import type { LayoutCapabilities, LayoutOp } from "./layout-core";
import type { JournalEntry, Observation } from "./layout-reconciler";
import type { MuxName } from "./multiplexer-contracts";

/** Upper bound for one asynchronous backend command. */
export const LAYOUT_COMMAND_TIMEOUT_MS = 5_000;
/** Total budget of `restoreSync`, which blocks the shutdown path. */
export const RESTORE_SYNC_BUDGET_MS = 2_000;

/** The pane Pi runs in and how to reach its multiplexer server. */
export interface LayoutHost {
  readonly mux: MuxName;
  readonly hostPaneId: string;
  /** Server endpoint, such as a tmux socket path (`-S`). */
  readonly server?: string;
  /** Socket label (`tmux -L`) for isolated servers; ignored with `server`. */
  readonly socketName?: string;
  /**
   * Session identity from the attached launch context: the Zellij session
   * name, Herdr socket path, Rex session id, or cmux workspace id.
   */
  readonly session?: string;
}

/**
 * The arrangement taken before the first managed change. `data` is owned by
 * the adapter that produced it, JSON-serializable for the layout state file,
 * and validated again on every use.
 */
export interface LayoutSnapshot {
  readonly schemaVersion: 1;
  readonly mux: MuxName;
  readonly hostPaneId: string;
  readonly data: string;
}

/** Closed reasons a backend call can fail; never carries backend output. */
export type AdapterFailure =
  | "unsupported"
  | "version"
  | "host-gone"
  | "timeout"
  | "aborted"
  | "command-failed"
  | "malformed";

/**
 * Why the observed region cannot be managed: the structure outside it no
 * longer matches the snapshot, a floating pane overlaps it, or the host pane
 * left its original window. Callers treat any reason as structural drift.
 */
export type ManualReason = "structure" | "floating" | "host-window";

export interface AdapterObservation extends Observation {
  /** Opaque value for `ApplyRequest.expectFingerprint`. */
  readonly fingerprint: string;
  readonly manual?: ManualReason;
}

export type ObserveResult =
  | { readonly ok: true; readonly observation: AdapterObservation }
  | { readonly ok: false; readonly reason: AdapterFailure };

export type SnapshotResult =
  | { readonly ok: true; readonly snapshot: LayoutSnapshot }
  | { readonly ok: false; readonly reason: AdapterFailure };

export interface ObserveRequest {
  readonly host: LayoutHost;
  /** Bound agent panes; only these are reported as parked or elsewhere. */
  readonly managed: readonly string[];
  /** Without a snapshot the region is the host pane's current cell. */
  readonly snapshot?: LayoutSnapshot;
  readonly signal?: AbortSignal;
}

export interface SnapshotRequest {
  readonly host: LayoutHost;
  /** Pre-existing agent panes to leave out of the original arrangement. */
  readonly exclude?: readonly string[];
  readonly signal?: AbortSignal;
}

/** Why an operation was refused before anything was sent. */
export type OpRefusal =
  | "unsupported"
  | "invalid"
  | "missing-pane"
  /** The pane is not one of the request's managed panes. */
  | "unmanaged"
  /** Focus and zoom move the user's focus, so they need an explicit command. */
  | "not-explicit"
  | "engaged"
  | "zoomed"
  | "region"
  | "order"
  | "no-snapshot"
  | "mismatch"
  | "stale";

export type OpOutcome =
  | { readonly op: LayoutOp; readonly status: "applied" }
  /**
   * Nothing was sent, either because a guard refused the operation or because
   * reading the current state failed; the backend is unchanged by it.
   */
  | {
      readonly op: LayoutOp;
      readonly status: "refused";
      readonly reason: OpRefusal | AdapterFailure;
    }
  /** Sent but not confirmed; it may have taken effect. */
  | {
      readonly op: LayoutOp;
      readonly status: "failed";
      readonly reason: AdapterFailure;
    }
  /** Not attempted because an earlier operation did not apply. */
  | { readonly op: LayoutOp; readonly status: "skipped" };

export interface ApplyRequest {
  readonly host: LayoutHost;
  readonly ops: readonly LayoutOp[];
  readonly managed: readonly string[];
  /** Required for `geometry`, `resize`, and `restore` operations. */
  readonly snapshot?: LayoutSnapshot;
  /** Refuse the whole batch when the host window changed since observation. */
  readonly expectFingerprint?: string;
  /**
   * Panes named by an explicit user command. The engaged guard never moves
   * an engaged pane on its own initiative; explicit commands may. Focus and
   * zoom operations are refused unless their pane is listed here.
   */
  readonly explicitPanes?: readonly string[];
  readonly signal?: AbortSignal;
}

export interface ApplyResult {
  /** One outcome per requested operation, in order. */
  readonly outcomes: readonly OpOutcome[];
}

export type RestoreResult =
  | { readonly ok: true; readonly changed: boolean }
  | {
      readonly ok: false;
      readonly reason: AdapterFailure | "mismatch" | "zoomed" | "conflict";
    };

export interface LayoutAdapter {
  readonly mux: MuxName;
  /** Negotiate capabilities; never rejects (degrades to no capabilities). */
  capabilities(
    host: LayoutHost,
    signal?: AbortSignal,
  ): Promise<LayoutCapabilities>;
  /** Validate a preset's opaque native hint for this backend; never throws. */
  validateNativeHint(hint: unknown): boolean;
  snapshot(request: SnapshotRequest): Promise<SnapshotResult>;
  observe(request: ObserveRequest): Promise<ObserveResult>;
  /**
   * Apply in order, stopping at the first refusal or failure; never rejects.
   * Only managed panes are moved, and only between the managed region and
   * the host's parking or hidden windows.
   *
   * A `restore` operation's effect follows the negotiated restore mode:
   *
   * - `exact` (tmux): re-applies the whole-window original arrangement once
   *   the window holds its original panes again, so it also reverts border
   *   drags the user made on unmanaged panes meanwhile.
   * - `structural` (WezTerm, and Zellij when its pane listing reports
   *   extents): only verifies that the managed region holds just the host
   *   again and sends nothing; the backend already returned the freed space
   *   when the agents left, and any other state is refused as `mismatch`.
   * - `none` (Herdr, cmux, Rex, and Zellij without extents): refused as
   *   `unsupported`. The Herdr, cmux, and Rex `restoreSync` only validates
   *   the snapshot and sends nothing: they apply no geometry, so the host
   *   has already reflowed once the agents are gone.
   *
   * Callers must not restore (here or with `restoreSync`) while the host is
   * in a manual or manual-geometry mode.
   *
   * The reconciler plans no operations at all, explicit `focus` and `zoom`
   * included, unless `focusNeutral` is negotiated; adapters therefore only
   * advertise `focus` and `zoom` alongside `focusNeutral`.
   */
  apply(request: ApplyRequest): Promise<ApplyResult>;
  /**
   * Restore synchronously within `RESTORE_SYNC_BUDGET_MS` for the shutdown
   * path, after managed panes were killed or broken out. Same per-mode
   * semantics and manual-mode rule as the `restore` operation (a
   * structural restore answers `{ ok: true, changed: false }` or
   * `mismatch`). Never throws.
   */
  restoreSync(host: LayoutHost, snapshot: LayoutSnapshot): RestoreResult;
}

/** Map outcomes onto the reconciler journal: only sent ops can explain drift. */
export function journalFromOutcomes(
  outcomes: readonly OpOutcome[],
): JournalEntry[] {
  return outcomes.map((outcome) => ({
    op: outcome.op,
    outcome:
      outcome.status === "applied"
        ? "applied"
        : outcome.status === "failed"
          ? "failed"
          : "pending",
  }));
}

const MAX_SNAPSHOT_DATA = 64 * 1024;

/** Shape check for snapshots read back from the layout state file. */
export function isLayoutSnapshot(value: unknown): value is LayoutSnapshot {
  if (typeof value !== "object" || value === null) return false;
  const record = value as Record<string, unknown>;
  return (
    record["schemaVersion"] === 1 &&
    typeof record["mux"] === "string" &&
    typeof record["hostPaneId"] === "string" &&
    record["hostPaneId"].length <= 256 &&
    typeof record["data"] === "string" &&
    record["data"].length <= MAX_SNAPSHOT_DATA
  );
}

/** Outcomes for a batch that is refused as a whole before anything is sent. */
export function refuseAll(
  ops: readonly LayoutOp[],
  reason: OpRefusal | AdapterFailure,
): OpOutcome[] {
  return ops.map((op, index) =>
    index === 0 ? { op, status: "refused", reason } : { op, status: "skipped" },
  );
}
