/**
 * WezTerm layout adapter.
 *
 * Capabilities come from the installed CLI's help contract and the fields of
 * `wezterm cli list --format json`; see `weztermLayoutCapabilities` for what
 * is enabled and why the rest is not. By default: placement at creation
 * (`split-pane --pane-id` with a negotiated direction and `--percent`),
 * geometry observation, and structural restore. Parking through
 * `move-pane-to-new-tab` (with focus and zoom on explicit user commands) is
 * implemented but only offered with `enablePark`, until it is verified
 * against a real WezTerm. Hidden creation, unpark, swap, resize, and
 * geometry stay unsupported, and the engine falls back to placement at
 * creation.
 *
 * The managed region is the host pane's original cell. Only managed panes in
 * it are parked, never the host, an unmanaged pane, or the pane the user is
 * looking at, and only while a GUI client reports focus in the host window;
 * each mutation is planned from a fresh read. A park observed to move focus,
 * or whose effect on focus cannot be read back, disables parking for that
 * server.
 */

import { assertNever } from "../assert-never";
import type { LayoutCapabilities, LayoutOp } from "../layout-core";
import {
  LAYOUT_COMMAND_TIMEOUT_MS,
  RESTORE_SYNC_BUDGET_MS,
  refuseAll,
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
  buildObservation,
  decodeSnapshot,
  encodeSnapshot,
  execWezTermRunner,
  featuresFromListing,
  failureOf,
  focusSignature,
  focusVerifiable,
  isEngaged,
  parseHelpCommands,
  parseHelpFlags,
  parsePanes,
  parseState,
  regionOf,
  snapshotData,
  validHost,
  weztermLayoutCapabilities,
  type HostSize,
  type SnapshotData,
  type WezTermFeatures,
  type WezTermRunner,
  type WezTermState,
} from "./wezterm-state";

export {
  SPLIT_DIRECTION_FLAGS,
  WezTermCommandError,
  execWezTermRunner,
  parseHelpCommands,
  parseHelpFlags,
  weztermLayoutCapabilities,
  type WezTermCapabilityOptions,
  type WezTermCommandErrorKind,
  type WezTermFeatures,
  type WezTermRunner,
} from "./wezterm-state";

export interface WezTermLayoutAdapterOptions {
  readonly runner?: WezTermRunner;
  /** Offer parking (off by default; see `WezTermCapabilityOptions`). */
  readonly enablePark?: boolean;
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
      /** Verify afterwards that focus did not move. */
      readonly focusNeutral: boolean;
    };

const REFUSE = (reason: OpRefusal): Step => ({ kind: "refuse", reason });
const RUN = (args: readonly string[], focusNeutral: boolean): Step => ({
  kind: "run",
  args,
  focusNeutral,
});

interface OpContext {
  readonly state: WezTermState;
  readonly managed: ReadonlySet<string>;
  readonly explicit: ReadonlySet<string>;
  readonly snapshot: SnapshotData | undefined;
  readonly hasSnapshot: boolean;
  readonly caps: LayoutCapabilities;
}

function inHostTab(ctx: OpContext, paneId: string): boolean {
  return ctx.state.tabPanes.some((pane) => pane.paneId === paneId);
}

function regionPanes(ctx: OpContext): readonly string[] | OpRefusal {
  if (ctx.hasSnapshot && ctx.snapshot === undefined) return "no-snapshot";
  const resolved = regionOf(ctx.state, ctx.snapshot);
  if (!resolved.ok) return "region";
  return resolved.region.panes.map((pane) => pane.paneId);
}

function parkStep(ctx: OpContext, paneId: string): Step {
  if (!ctx.caps.park) return REFUSE("unsupported");
  if (paneId === ctx.state.hostPaneId) return REFUSE("invalid");
  if (!ctx.managed.has(paneId)) return REFUSE("unmanaged");
  if (!ctx.state.panes.some((pane) => pane.paneId === paneId)) {
    return REFUSE("missing-pane");
  }
  // Without a snapshot the region is the host's own cell: nothing to park.
  const region = regionPanes(ctx);
  if (typeof region === "string") return REFUSE(region);
  if (!region.includes(paneId)) return REFUSE("region");
  // Removing a pane from a zoomed tab changes what the zoom reveals later.
  if (ctx.state.zoomed) return REFUSE("zoomed");
  // A tab switch is only detectable through a client focused in the host
  // window; without one the park cannot be verified, so treat the pane as
  // possibly engaged.
  if (!focusVerifiable(ctx.state)) return REFUSE("engaged");
  const explicit = ctx.explicit.has(paneId);
  if (isEngaged(ctx.state, paneId) && !explicit) return REFUSE("engaged");
  return RUN(
    [
      ...["move-pane-to-new-tab", "--pane-id", paneId],
      ...["--window-id", ctx.state.host.windowId],
    ],
    !explicit,
  );
}

function zoomStep(
  ctx: OpContext,
  op: Extract<LayoutOp, { kind: "zoom" }>,
): Step {
  if (!ctx.caps.zoom) return REFUSE("unsupported");
  // Zooming activates the pane and unzooming changes what the user sees.
  if (!ctx.explicit.has(op.paneId)) return REFUSE("not-explicit");
  if (!inHostTab(ctx, op.paneId)) return REFUSE("region");
  const zoomedPane = ctx.state.tabPanes.find((pane) => pane.zoomed === true);
  if (op.on) {
    if (zoomedPane !== undefined) {
      return zoomedPane.paneId === op.paneId
        ? { kind: "noop" }
        : REFUSE("zoomed");
    }
    return RUN(["zoom-pane", "--pane-id", op.paneId, "--zoom"], false);
  }
  if (zoomedPane === undefined) return { kind: "noop" };
  return RUN(["zoom-pane", "--pane-id", zoomedPane.paneId, "--unzoom"], false);
}

function focusStep(ctx: OpContext, paneId: string): Step {
  if (!ctx.caps.focus) return REFUSE("unsupported");
  if (!ctx.explicit.has(paneId)) return REFUSE("not-explicit");
  if (!inHostTab(ctx, paneId)) return REFUSE("region");
  return RUN(["activate-pane", "--pane-id", paneId], false);
}

/**
 * Structural restore: WezTerm gives a removed pane's space back to its
 * sibling, so once the region holds only the host again its original cell
 * is back and there is nothing to send.
 */
function restoreStep(ctx: OpContext): Step {
  if (ctx.snapshot === undefined) return REFUSE("no-snapshot");
  const resolved = regionOf(ctx.state, ctx.snapshot);
  if (!resolved.ok) return REFUSE("mismatch");
  const panes = resolved.region.panes;
  return panes.length === 1 && panes[0]!.paneId === ctx.state.hostPaneId
    ? { kind: "noop" }
    : REFUSE("mismatch");
}

export function planStep(ctx: OpContext, op: LayoutOp): Step {
  switch (op.kind) {
    case "park":
      return parkStep(ctx, op.paneId);
    case "unpark":
    case "swap":
    case "resize":
    case "geometry":
    case "native":
      // Each would activate a pane; see weztermLayoutCapabilities.
      return REFUSE("unsupported");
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

export class WezTermLayoutAdapter implements LayoutAdapter {
  readonly mux = "wezterm" as const;
  private readonly runner: WezTermRunner;
  private readonly timeoutMs: number;
  private readonly restoreBudgetMs: number;
  private readonly features = new Map<
    string,
    Promise<WezTermFeatures | undefined>
  >();
  /** Servers where a park was observed to move focus. */
  private readonly parkLatched = new Set<string>();
  private readonly enablePark: boolean;
  /** Last region size read from an unzoomed listing, per server and host. */
  private readonly regionSizes = new Map<string, HostSize>();

  constructor(options: WezTermLayoutAdapterOptions = {}) {
    this.runner = options.runner ?? execWezTermRunner;
    this.enablePark = options.enablePark === true;
    this.timeoutMs = options.timeoutMs ?? LAYOUT_COMMAND_TIMEOUT_MS;
    this.restoreBudgetMs = Math.min(
      options.restoreBudgetMs ?? RESTORE_SYNC_BUDGET_MS,
      RESTORE_SYNC_BUDGET_MS,
    );
  }

  validateNativeHint(_hint: unknown): boolean {
    // WezTerm has no named layouts.
    return false;
  }

  private run(
    server: string,
    args: readonly string[],
    signal?: AbortSignal,
  ): Promise<string> {
    return this.runner.run(args, {
      server,
      timeoutMs: this.timeoutMs,
      ...(signal === undefined ? {} : { signal }),
    });
  }

  /**
   * Probe the help contract and listing fields once per server. The probe is
   * shared by every caller, so no caller's signal is passed in; each command
   * is bounded by the runner timeout instead.
   */
  private probe(server: string): Promise<WezTermFeatures | undefined> {
    const known = this.features.get(server);
    if (known !== undefined) return known;
    const help = async (args: readonly string[]): Promise<Set<string>> => {
      try {
        return parseHelpFlags(await this.run(server, args));
      } catch {
        // A subcommand without usable help offers no flags, which disables
        // whatever depends on them.
        return new Set();
      }
    };
    const subHelp = (
      commands: ReadonlySet<string>,
      command: string,
    ): Promise<Set<string>> =>
      commands.has(command)
        ? help([command, "--help"])
        : Promise.resolve(new Set<string>());
    const probe = (async (): Promise<WezTermFeatures> => {
      const [commandsHelp, listing] = await Promise.all([
        this.run(server, ["--help"]),
        this.run(server, ["list", "--format", "json"]),
      ]);
      const commands = parseHelpCommands(commandsHelp);
      const [splitFlags, moveFlags, zoomFlags, activateFlags] =
        await Promise.all([
          subHelp(commands, "split-pane"),
          subHelp(commands, "move-pane-to-new-tab"),
          subHelp(commands, "zoom-pane"),
          subHelp(commands, "activate-pane"),
        ]);
      return {
        commands,
        splitFlags,
        moveFlags,
        zoomFlags,
        activateFlags,
        ...featuresFromListing(parsePanes(listing)),
      };
    })().catch(() => {
      // An unreachable server or unusable listing degrades this negotiation
      // and is retried next time.
      this.features.delete(server);
      return undefined;
    });
    this.features.set(server, probe);
    return probe;
  }

  async capabilities(
    host: LayoutHost,
    _signal?: AbortSignal,
  ): Promise<LayoutCapabilities> {
    if (!validHost(host)) return weztermLayoutCapabilities(undefined);
    return weztermLayoutCapabilities(await this.probe(host.server), {
      parkEnabled: this.enablePark,
      parkLatched: this.parkLatched.has(host.server),
    });
  }

  private async readState(
    host: LayoutHost & { readonly server: string },
    signal?: AbortSignal,
  ): Promise<WezTermState> {
    const [list, clients] = await Promise.all([
      this.run(host.server, ["list", "--format", "json"], signal),
      // Focus is optional for observation; parking checks it separately.
      this.run(host.server, ["list-clients", "--format", "json"], signal).catch(
        () => undefined,
      ),
    ]);
    return parseState(list, clients, host.hostPaneId);
  }

  async snapshot(request: SnapshotRequest): Promise<SnapshotResult> {
    const { host } = request;
    try {
      if (!validHost(host)) return { ok: false, reason: "unsupported" };
      const caps = await this.capabilities(host, request.signal);
      if (caps.observe === "none") return { ok: false, reason: "unsupported" };
      const state = await this.readState(host, request.signal);
      const exclude = (request.exclude ?? []).filter(
        (paneId) => paneId !== state.hostPaneId,
      );
      return {
        ok: true,
        snapshot: encodeSnapshot(
          state.hostPaneId,
          snapshotData(state, exclude),
        ),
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
      const key = `${host.server}\u0000${host.hostPaneId}`;
      const observation = buildObservation(
        state,
        request.managed,
        snapshot,
        this.regionSizes.get(key),
      );
      // Zoomed with no earlier size: the engine holds operations until the
      // tab is unzoomed and the region can be measured.
      if (observation === undefined) {
        return { ok: false, reason: "unsupported" };
      }
      if (!state.zoomed) this.regionSizes.set(key, observation.hostSize);
      return { ok: true, observation };
    } catch (error) {
      return { ok: false, reason: failureOf(error) };
    }
  }

  async apply(request: ApplyRequest): Promise<ApplyResult> {
    const { ops, host } = request;
    if (ops.length === 0) return { outcomes: [] };
    if (!validHost(host)) return { outcomes: refuseAll(ops, "unsupported") };
    const caps = await this.capabilities(host, request.signal);
    if (caps.observe === "none") {
      return { outcomes: refuseAll(ops, "unsupported") };
    }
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
    host: LayoutHost & { readonly server: string },
    index: number,
  ): Promise<OpOutcome> {
    if (request.signal?.aborted === true) {
      return { op, status: "refused", reason: "aborted" };
    }
    let state: WezTermState;
    let step: Step;
    try {
      // Re-read the capabilities: an earlier op may have latched parking off.
      const caps = await this.capabilities(host, request.signal);
      state = await this.readState(host, request.signal);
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
        },
        op,
      );
    } catch (error) {
      // Nothing was sent: reading or planning failed.
      return { op, status: "refused", reason: failureOf(error) };
    }
    if (step.kind === "refuse") {
      return { op, status: "refused", reason: step.reason };
    }
    if (step.kind === "noop") return { op, status: "applied" };
    try {
      await this.run(host.server, step.args, request.signal);
    } catch (error) {
      return { op, status: "failed", reason: failureOf(error) };
    }
    if (step.focusNeutral) await this.verifyFocus(host, state, request.signal);
    return { op, status: "applied" };
  }

  /**
   * Fail safe if WezTerm ever moves focus on a park: stop parking on this
   * server rather than trust the operation again.
   */
  private async verifyFocus(
    host: LayoutHost & { readonly server: string },
    before: WezTermState,
    signal?: AbortSignal,
  ): Promise<void> {
    try {
      const after = await this.readState(host, signal);
      if (
        focusVerifiable(after) &&
        focusSignature(after) === focusSignature(before)
      ) {
        return;
      }
    } catch {
      // Unverifiable counts as unsafe: fall through to the latch.
    }
    this.parkLatched.add(host.server);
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
      const output = this.runner.runSync(["list", "--format", "json"], {
        server: host.server,
        timeoutMs: this.restoreBudgetMs,
      });
      const state = parseState(output, undefined, host.hostPaneId);
      const resolved = regionOf(state, data);
      if (!resolved.ok) return { ok: false, reason: "mismatch" };
      const panes = resolved.region.panes;
      return panes.length === 1 && panes[0]!.paneId === host.hostPaneId
        ? { ok: true, changed: false }
        : { ok: false, reason: "mismatch" };
    } catch (error) {
      return { ok: false, reason: failureOf(error) };
    }
  }
}

export const weztermLayoutAdapter: LayoutAdapter = new WezTermLayoutAdapter();
