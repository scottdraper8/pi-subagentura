/**
 * tmux layout adapter, the full-support reference backend.
 *
 * The managed region is the host pane's original cell. Geometry operations
 * rewrite only that subtree of `window_layout` and apply it with
 * `select-layout` behind a compare-and-swap guard; every other cell keeps its
 * size, position, and order. Membership operations are focus-neutral
 * (`break-pane -d`, `join-pane -d`, `swap-pane -d`), and the engaged guard
 * never moves the pane a user is looking at. Only managed panes move, and
 * every mutation runs behind a guard that fails closed if the window, focus,
 * or zoom changed since it was read. Requires a tmux 3.2 server; floating
 * panes (3.7) and JSON layouts (3.8) are handled when present but never
 * required.
 */

import { assertNever } from "../assert-never";
import {
  type LayoutCapabilities,
  type LayoutOp,
  type PaneCell,
} from "../layout-core";
import {
  LAYOUT_COMMAND_TIMEOUT_MS,
  RESTORE_SYNC_BUDGET_MS,
  refuseAll,
  type AdapterFailure,
  type ApplyRequest,
  type ApplyResult,
  type LayoutAdapter,
  type LayoutHost,
  type LayoutSnapshot,
  type ObserveRequest,
  type ObserveResult,
  type OpOutcome,
  type OpRefusal,
  type RestoreResult,
  type SnapshotRequest,
  type SnapshotResult,
} from "../layout-adapter-contract";
import {
  cellsToSubtree,
  layoutConsistent,
  layoutPanes,
  regionSubtree,
  removePane,
  rewriteRegion,
  serializeLayout,
  type CloseReflow,
  type LayoutNode,
  type Region,
} from "./tmux-layout";

import {
  ALL_NATIVE_LAYOUTS,
  CAS_MISMATCH_MARKER,
  DEFAULT_PARKING_WINDOW_NAME,
  HostGone,
  listPanesArgs,
  parseServerVersion,
  PARKING_OPTION,
  buildObservation,
  decodeSnapshot,
  encodeSnapshot,
  execTmuxRunner,
  failureOf,
  guardedLayoutArgs,
  guardedListArgs,
  parseState,
  reflowFor,
  regionOf,
  restoreTarget,
  route,
  splitFlags,
  tiledPanes,
  tmuxLayoutCapabilities,
  type OutsidePane,
  type PaneRow,
  type SnapshotData,
  type TmuxRunner,
  type TmuxState,
  type TmuxVersion,
} from "./tmux-state";
export {
  TMUX_LAYOUT_MIN_VERSION,
  TMUX_MIRRORED_LAYOUTS_VERSION,
  TMUX_NEXT_REFLOW_VERSION,
  TMUX_FLOATING_PANES_VERSION,
  TmuxCommandError,
  parseTmuxVersion,
  versionAtLeast,
  tmuxLayoutCapabilities,
  execTmuxRunner,
  PARKING_OPTION,
  DEFAULT_PARKING_WINDOW_NAME,
  CAS_MISMATCH_MARKER,
  type TmuxRunner,
  type TmuxVersion,
  type TmuxCommandErrorKind,
} from "./tmux-state";

// ---------------------------------------------------------------------------
// Adapter
// ---------------------------------------------------------------------------

export interface TmuxLayoutAdapterOptions {
  readonly runner?: TmuxRunner;
  readonly parkingWindowName?: string;
  readonly timeoutMs?: number;
  /** Total budget of `restoreSync`; tests shorten it. */
  readonly restoreBudgetMs?: number;
}

type Step =
  | { readonly kind: "refuse"; readonly reason: OpRefusal }
  | { readonly kind: "noop" }
  | {
      readonly kind: "run";
      readonly args: readonly string[];
      /** `select-layout` behind CAS: a marker in stdout means refused. */
      readonly guarded?: boolean;
    };

const REFUSE = (reason: OpRefusal): Step => ({ kind: "refuse", reason });
const RUN = (args: readonly string[], guarded = false): Step => ({
  kind: "run",
  args,
  guarded,
});

interface OpContext {
  readonly state: TmuxState;
  readonly managed: ReadonlySet<string>;
  readonly explicit: ReadonlySet<string>;
  readonly snapshot: SnapshotData | undefined;
  readonly hasSnapshot: boolean;
  readonly caps: LayoutCapabilities;
  readonly parkingWindowName: string;
  readonly reflow: CloseReflow;
}

function row(ctx: OpContext, paneId: string): PaneRow | undefined {
  return ctx.state.panes.find((candidate) => candidate.paneId === paneId);
}

function inHostWindow(ctx: OpContext, paneId: string): boolean {
  return ctx.state.windowPanes.some((pane) => pane.paneId === paneId);
}

function engaged(ctx: OpContext, paneId: string): boolean {
  return ctx.state.engaged.has(paneId) && !ctx.explicit.has(paneId);
}

function largestPane(rows: readonly PaneRow[]): PaneRow | undefined {
  return [...rows].sort((a, b) => b.rect.w * b.rect.h - a.rect.w * a.rect.h)[0];
}

function managedRegion(ctx: OpContext): Region | OpRefusal {
  if (ctx.hasSnapshot && ctx.snapshot === undefined) return "no-snapshot";
  const resolved = regionOf(ctx.state, ctx.snapshot);
  return resolved.ok ? resolved.region : "region";
}

function inRegion(region: Region, paneId: string): boolean {
  return region.panes.some((pane) => pane.paneId === paneId);
}

/**
 * A managed pane outside the host window may only be moved from the host's
 * parking window or from a hidden window that holds managed panes alone.
 */
function inHolding(ctx: OpContext, source: PaneRow): boolean {
  if (source.windowId === ctx.state.windowId) return false;
  if (source.parking) return true;
  return ctx.state.panes
    .filter((pane) => pane.windowId === source.windowId)
    .every((pane) => ctx.managed.has(pane.paneId));
}

function outsidePane(ctx: OpContext, source: PaneRow): OutsidePane {
  return {
    paneId: source.paneId,
    windowId: source.windowId,
    allowEngaged: ctx.explicit.has(source.paneId),
  };
}

function guarded(
  ctx: OpContext,
  commands: readonly (readonly string[])[],
  outside: readonly OutsidePane[] = [],
): Step {
  return RUN(guardedListArgs(ctx.state, commands, outside), true);
}

/** The host window must hold still for membership and geometry changes. */
function membershipBlocked(ctx: OpContext): OpRefusal | undefined {
  // break-pane, join-pane, swap-pane, and select-layout all unzoom.
  return ctx.state.zoomed ? "zoomed" : undefined;
}

function parkStep(ctx: OpContext, paneId: string): Step {
  const { state } = ctx;
  if (paneId === state.hostPaneId) return REFUSE("invalid");
  if (!ctx.managed.has(paneId)) return REFUSE("unmanaged");
  if (row(ctx, paneId) === undefined) return REFUSE("missing-pane");
  const region = managedRegion(ctx);
  if (typeof region === "string") return REFUSE(region);
  if (!inRegion(region, paneId)) return REFUSE("region");
  const blocked = membershipBlocked(ctx);
  if (blocked !== undefined) return REFUSE(blocked);
  if (engaged(ctx, paneId)) return REFUSE("engaged");
  const parking = state.panes.filter(
    (candidate) =>
      candidate.parking &&
      candidate.windowId !== state.windowId &&
      !candidate.floating,
  );
  const target = largestPane(
    parking.filter((pane) => pane.windowId === parking[0]?.windowId),
  );
  const move: string[][] =
    target === undefined
      ? [
          [
            ...["break-pane", "-d", "-s", paneId, "-t", `${state.sessionId}:`],
            ...["-n", ctx.parkingWindowName],
          ],
          ["set-option", "-w", "-t", paneId, PARKING_OPTION, state.hostPaneId],
        ]
      : [
          [
            "join-pane",
            "-d",
            target.rect.w >= target.rect.h * 2 ? "-h" : "-v",
            ...["-s", paneId, "-t", target.paneId],
          ],
          ["select-layout", "-t", target.windowId, "tiled"],
        ];
  // tmux gives the freed space to a neighbour that may be outside the
  // region, and which neighbour depends on the server version. Re-applying
  // the region-only layout in the same guarded list is idempotent and keeps
  // every other cell unchanged whatever the server does.
  const fixup = parkedRegionLayout(ctx, region, paneId);
  return guarded(ctx, [
    ...move,
    ["select-layout", "-t", state.hostPaneId, fixup],
  ]);
}

/** The layout after parking `paneId` with its space kept inside the region. */
function parkedRegionLayout(
  ctx: OpContext,
  region: Region,
  paneId: string,
): string {
  const root = ctx.state.layout.root;
  // The host stays, so the region keeps at least one pane.
  const inside = removePane(regionSubtree(root, region), paneId, ctx.reflow)!;
  return serializeLayout(rewriteRegion(root, region, inside));
}

function unparkStep(
  ctx: OpContext,
  op: Extract<LayoutOp, { kind: "unpark" }>,
): Step {
  if (op.paneId === ctx.state.hostPaneId) return REFUSE("invalid");
  if (!ctx.managed.has(op.paneId)) return REFUSE("unmanaged");
  const source = row(ctx, op.paneId);
  if (source === undefined) return REFUSE("missing-pane");
  if (inHostWindow(ctx, op.paneId)) return REFUSE("invalid");
  if (!inHolding(ctx, source)) return REFUSE("region");
  const region = managedRegion(ctx);
  if (typeof region === "string") return REFUSE(region);
  if (!inRegion(region, op.anchorPaneId)) return REFUSE("region");
  const blocked = membershipBlocked(ctx);
  if (blocked !== undefined) return REFUSE(blocked);
  if (engaged(ctx, op.paneId)) return REFUSE("engaged");
  const siblings = ctx.state.panes.filter(
    (pane) => pane.windowId === source.windowId && pane.paneId !== op.paneId,
  );
  const join = [
    ...["join-pane", "-d", ...splitFlags(op.direction)],
    ...["-s", op.paneId, "-t", op.anchorPaneId],
  ];
  const rebalance =
    source.parking && siblings.length > 0
      ? [["select-layout", "-t", source.windowId, "tiled"]]
      : [];
  return guarded(ctx, [join, ...rebalance], [outsidePane(ctx, source)]);
}

function swapStep(ctx: OpContext, a: string, b: string): Step {
  if (a === b) return REFUSE("invalid");
  if (a === ctx.state.hostPaneId || b === ctx.state.hostPaneId) {
    return REFUSE("invalid");
  }
  if (!ctx.managed.has(a) || !ctx.managed.has(b)) return REFUSE("unmanaged");
  const rows = [row(ctx, a), row(ctx, b)];
  if (rows.some((found) => found === undefined)) return REFUSE("missing-pane");
  const region = managedRegion(ctx);
  if (typeof region === "string") return REFUSE(region);
  const outside: OutsidePane[] = [];
  for (const found of rows as PaneRow[]) {
    if (inRegion(region, found.paneId)) continue;
    if (!inHolding(ctx, found)) return REFUSE("region");
    outside.push(outsidePane(ctx, found));
  }
  const blocked = membershipBlocked(ctx);
  if (blocked !== undefined) return REFUSE(blocked);
  if (engaged(ctx, a) || engaged(ctx, b)) return REFUSE("engaged");
  return guarded(ctx, [["swap-pane", "-d", "-s", a, "-t", b]], outside);
}

function resizeStep(
  ctx: OpContext,
  op: Extract<LayoutOp, { kind: "resize" }>,
): Step {
  if (ctx.state.zoomed) return REFUSE("zoomed");
  const region = managedRegion(ctx);
  if (typeof region === "string") return REFUSE(region);
  const pane = region.panes.find((node) => node.paneId === op.paneId);
  if (pane === undefined) return REFUSE("region");
  const rect = region.rect;
  const w = op.cols - (pane.x + pane.w < rect.x + rect.w ? 1 : 0);
  const h = op.rows - (pane.y + pane.h < rect.y + rect.h ? 1 : 0);
  if (!Number.isInteger(w) || !Number.isInteger(h) || w < 1 || h < 1) {
    return REFUSE("invalid");
  }
  return guarded(ctx, [
    ["resize-pane", "-t", op.paneId, "-x", `${w}`, "-y", `${h}`],
  ]);
}

function geometryStep(ctx: OpContext, cells: readonly PaneCell[]): Step {
  if (ctx.state.zoomed) return REFUSE("zoomed");
  const region = managedRegion(ctx);
  if (typeof region === "string") return REFUSE(region);
  const want = new Set(cells.map((cell) => cell.paneId));
  const have = region.panes.map((pane) => pane.paneId);
  if (want.size !== cells.length || want.size !== have.length) {
    return REFUSE("invalid");
  }
  if (!have.every((paneId) => want.has(paneId))) return REFUSE("invalid");
  // select-layout assigns cells to panes in window list order, so the
  // region's subtree must list its panes in that order too.
  const tiled = tiledPanes(ctx.state);
  const regionOrder = tiled.filter((paneId) => want.has(paneId));
  if (cellsToSubtree(cells, region.rect) === undefined)
    return REFUSE("invalid");
  const subtree = cellsToSubtree(cells, region.rect, regionOrder);
  if (subtree === undefined) return REFUSE("order");
  const root = rewriteRegion(ctx.state.layout.root, region, subtree);
  const order = layoutPanes(root).map((pane) => pane.paneId);
  if (!layoutConsistent(root)) return REFUSE("invalid");
  if (order.length !== tiled.length || order.some((p, i) => p !== tiled[i])) {
    return REFUSE("order");
  }
  return layoutStep(ctx.state, root);
}

function layoutStep(state: TmuxState, root: LayoutNode): Step {
  const target = serializeLayout(root);
  if (target === serializeLayout(state.layout.root)) return { kind: "noop" };
  return RUN(guardedLayoutArgs(state, target), true);
}

function nativeStep(ctx: OpContext, name: string): Step {
  if (!ctx.caps.nativeLayouts.includes(name)) return REFUSE("unsupported");
  if (ctx.state.zoomed) return REFUSE("zoomed");
  const region = managedRegion(ctx);
  if (typeof region === "string") return REFUSE(region);
  if (!region.whole) return REFUSE("region");
  return guarded(ctx, [["select-layout", "-t", ctx.state.hostPaneId, name]]);
}

function zoomStep(
  ctx: OpContext,
  op: Extract<LayoutOp, { kind: "zoom" }>,
): Step {
  // Zooming makes the pane active and unzooming changes what the user sees.
  if (!ctx.explicit.has(op.paneId)) return REFUSE("not-explicit");
  if (!inHostWindow(ctx, op.paneId)) return REFUSE("region");
  const active = ctx.state.windowPanes.find((pane) => pane.active);
  if (op.on) {
    if (ctx.state.zoomed) {
      return active?.paneId === op.paneId ? { kind: "noop" } : REFUSE("zoomed");
    }
    return guarded(ctx, [["resize-pane", "-Z", "-t", op.paneId]]);
  }
  if (!ctx.state.zoomed) return { kind: "noop" };
  return guarded(ctx, [["resize-pane", "-Z", "-t", ctx.state.hostPaneId]]);
}

function focusStep(ctx: OpContext, paneId: string): Step {
  if (!ctx.explicit.has(paneId)) return REFUSE("not-explicit");
  if (!inHostWindow(ctx, paneId)) return REFUSE("region");
  return guarded(ctx, [["select-pane", "-t", paneId]]);
}

function restoreStep(ctx: OpContext): Step {
  if (ctx.snapshot === undefined) return REFUSE("no-snapshot");
  const target = restoreTarget(ctx.state, ctx.snapshot);
  if (!target.ok) return REFUSE(target.reason);
  return layoutStep(ctx.state, target.root);
}

export function planStep(ctx: OpContext, op: LayoutOp): Step {
  switch (op.kind) {
    case "park":
      return parkStep(ctx, op.paneId);
    case "unpark":
      return unparkStep(ctx, op);
    case "swap":
      return swapStep(ctx, op.a, op.b);
    case "resize":
      return resizeStep(ctx, op);
    case "geometry":
      return geometryStep(ctx, op.cells);
    case "native":
      return nativeStep(ctx, op.name);
    case "zoom":
      return zoomStep(ctx, op);
    case "focus":
      return focusStep(ctx, op.paneId);
    case "restore":
      return restoreStep(ctx);
    default:
      return assertNever(op);
  }
}

function excludePanes(
  root: LayoutNode,
  exclude: readonly string[],
  reflow: CloseReflow,
): LayoutNode | undefined {
  let next: LayoutNode | undefined = root;
  for (const paneId of exclude) {
    if (next === undefined) return undefined;
    next = removePane(next, paneId, reflow);
  }
  return next;
}

const WINDOW_NAME = /^[A-Za-z0-9][A-Za-z0-9 _.-]{0,63}$/;

export class TmuxLayoutAdapter implements LayoutAdapter {
  readonly mux = "tmux" as const;
  private readonly runner: TmuxRunner;
  private readonly parkingWindowName: string;
  private readonly timeoutMs: number;
  private readonly restoreBudgetMs: number;
  /** Server versions by route; the client binary may differ from it. */
  private readonly versions = new Map<
    string,
    Promise<TmuxVersion | undefined>
  >();

  constructor(options: TmuxLayoutAdapterOptions = {}) {
    this.runner = options.runner ?? execTmuxRunner;
    const name = options.parkingWindowName ?? DEFAULT_PARKING_WINDOW_NAME;
    if (!WINDOW_NAME.test(name)) throw new Error("Invalid parking window name");
    this.parkingWindowName = name;
    this.timeoutMs = options.timeoutMs ?? LAYOUT_COMMAND_TIMEOUT_MS;
    this.restoreBudgetMs = Math.min(
      options.restoreBudgetMs ?? RESTORE_SYNC_BUDGET_MS,
      RESTORE_SYNC_BUDGET_MS,
    );
  }

  validateNativeHint(hint: unknown): boolean {
    return typeof hint === "string" && ALL_NATIVE_LAYOUTS.has(hint);
  }

  /**
   * The version of the server the host pane lives on (`#{version}`, which
   * every supported version has). Gating and the reflow model follow the
   * server, not whichever client binary is on PATH.
   */
  private serverVersion(
    host: LayoutHost,
    signal?: AbortSignal,
  ): Promise<TmuxVersion | undefined> {
    const key = route(host).join("\u0000");
    const known = this.versions.get(key);
    if (known !== undefined) return known;
    const probe = this.runner
      .run(
        [
          ...route(host),
          ...["display-message", "-p", "-t", host.hostPaneId, "#{version}"],
        ],
        {
          timeoutMs: this.timeoutMs,
          ...(signal === undefined ? {} : { signal }),
        },
      )
      .then(parseServerVersion)
      .catch(() => {
        // A failed probe (host gone, server down) degrades this negotiation
        // and is retried next time.
        this.versions.delete(key);
        return undefined;
      });
    this.versions.set(key, probe);
    return probe;
  }

  async capabilities(
    host: LayoutHost,
    signal?: AbortSignal,
  ): Promise<LayoutCapabilities> {
    return tmuxLayoutCapabilities(await this.serverVersion(host, signal));
  }

  private async readState(
    host: LayoutHost,
    signal?: AbortSignal,
  ): Promise<TmuxState> {
    const output = await this.runner.run(
      [...route(host), ...listPanesArgs(host.hostPaneId)],
      {
        timeoutMs: this.timeoutMs,
        ...(signal === undefined ? {} : { signal }),
      },
    );
    return parseState(output, host.hostPaneId);
  }

  private async guarded<T>(
    run: () => Promise<T>,
    fail: (reason: AdapterFailure) => T,
  ): Promise<T> {
    try {
      return await run();
    } catch (error) {
      if (error instanceof HostGone) return fail("host-gone");
      return fail(failureOf(error));
    }
  }

  async snapshot(request: SnapshotRequest): Promise<SnapshotResult> {
    return this.guarded<SnapshotResult>(
      async () => {
        const version = await this.serverVersion(request.host, request.signal);
        if (tmuxLayoutCapabilities(version).observe === "none") {
          return { ok: false, reason: "version" };
        }
        const state = await this.readState(request.host, request.signal);
        const exclude = (request.exclude ?? []).filter(
          (paneId) => paneId !== state.hostPaneId,
        );
        const root = excludePanes(
          state.layout.root,
          exclude,
          reflowFor(version),
        );
        if (root === undefined) return { ok: false, reason: "malformed" };
        return {
          ok: true,
          snapshot: encodeSnapshot(state.hostPaneId, state.windowId, root),
        };
      },
      (reason) => ({ ok: false, reason }),
    );
  }

  async observe(request: ObserveRequest): Promise<ObserveResult> {
    return this.guarded<ObserveResult>(
      async () => {
        const caps = await this.capabilities(request.host, request.signal);
        if (caps.observe === "none") return { ok: false, reason: "version" };
        const snapshot =
          request.snapshot === undefined
            ? undefined
            : decodeSnapshot(request.snapshot);
        if (request.snapshot !== undefined && snapshot === undefined) {
          return { ok: false, reason: "malformed" };
        }
        const state = await this.readState(request.host, request.signal);
        const observation = buildObservation(state, request.managed, snapshot);
        return { ok: true, observation };
      },
      (reason) => ({ ok: false, reason }),
    );
  }

  async apply(request: ApplyRequest): Promise<ApplyResult> {
    const { ops } = request;
    if (ops.length === 0) return { outcomes: [] };
    let caps: LayoutCapabilities;
    let reflow: CloseReflow;
    try {
      const version = await this.serverVersion(request.host, request.signal);
      caps = tmuxLayoutCapabilities(version);
      reflow = reflowFor(version);
    } catch (error) {
      return { outcomes: refuseAll(ops, failureOf(error)) };
    }
    if (caps.observe === "none") {
      return { outcomes: refuseAll(ops, "unsupported") };
    }
    const outcomes: OpOutcome[] = [];
    for (const op of ops) {
      const outcome = await this.applyOne(
        op,
        request,
        caps,
        reflow,
        outcomes.length,
      );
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
    caps: LayoutCapabilities,
    reflow: CloseReflow,
    index: number,
  ): Promise<OpOutcome> {
    if (request.signal?.aborted === true) {
      return { op, status: "refused", reason: "aborted" };
    }
    let step: Step;
    try {
      const state = await this.readState(request.host, request.signal);
      if (
        index === 0 &&
        request.expectFingerprint !== undefined &&
        request.expectFingerprint !== state.fingerprint
      ) {
        return { op, status: "refused", reason: "stale" };
      }
      step = planStep(
        {
          state,
          managed: new Set(request.managed),
          explicit: new Set(request.explicitPanes ?? []),
          snapshot:
            request.snapshot === undefined
              ? undefined
              : decodeSnapshot(request.snapshot),
          hasSnapshot: request.snapshot !== undefined,
          caps,
          parkingWindowName: this.parkingWindowName,
          reflow,
        },
        op,
      );
    } catch (error) {
      // Nothing was sent: reading or planning failed.
      if (error instanceof HostGone) {
        return { op, status: "refused", reason: "host-gone" };
      }
      return { op, status: "refused", reason: failureOf(error) };
    }
    return this.execute(op, step, request);
  }

  private async execute(
    op: LayoutOp,
    step: Step,
    request: ApplyRequest,
  ): Promise<OpOutcome> {
    if (step.kind === "refuse") {
      return { op, status: "refused", reason: step.reason };
    }
    if (step.kind === "noop") return { op, status: "applied" };
    try {
      const output = await this.runner.run(
        [...route(request.host), ...step.args],
        {
          timeoutMs: this.timeoutMs,
          ...(request.signal === undefined ? {} : { signal: request.signal }),
        },
      );
      if (step.guarded === true && output.includes(CAS_MISMATCH_MARKER)) {
        return { op, status: "refused", reason: "stale" };
      }
      return { op, status: "applied" };
    } catch (error) {
      return { op, status: "failed", reason: failureOf(error) };
    }
  }

  restoreSync(host: LayoutHost, snapshot: LayoutSnapshot): RestoreResult {
    try {
      return this.restoreWithin(
        host,
        snapshot,
        Date.now() + this.restoreBudgetMs,
      );
    } catch (error) {
      if (error instanceof HostGone) return { ok: false, reason: "host-gone" };
      return { ok: false, reason: failureOf(error) };
    }
  }

  private restoreWithin(
    host: LayoutHost,
    snapshot: LayoutSnapshot,
    deadline: number,
  ): RestoreResult {
    const data = decodeSnapshot(snapshot);
    if (data === undefined || snapshot.hostPaneId !== host.hostPaneId) {
      return { ok: false, reason: "malformed" };
    }
    const run = (args: readonly string[]): string | undefined => {
      const left = deadline - Date.now();
      if (left <= 0) return undefined;
      return this.runner.runSync([...route(host), ...args], {
        timeoutMs: left,
      });
    };
    const output = run(listPanesArgs(host.hostPaneId));
    if (output === undefined) return { ok: false, reason: "timeout" };
    const state = parseState(output, host.hostPaneId);
    const target = restoreTarget(state, data);
    if (!target.ok) return { ok: false, reason: target.reason };
    const step = layoutStep(state, target.root);
    if (step.kind !== "run") return { ok: true, changed: false };
    const result = run(step.args);
    if (result === undefined) return { ok: false, reason: "timeout" };
    return result.includes(CAS_MISMATCH_MARKER)
      ? { ok: false, reason: "conflict" }
      : { ok: true, changed: true };
  }
}

export const tmuxLayoutAdapter: LayoutAdapter = new TmuxLayoutAdapter();
