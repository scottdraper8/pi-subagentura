/**
 * Herdr layout adapter: anchored placement and membership observation, with
 * focus-neutral parking available behind an opt-in.
 *
 * Herdr splits only right or down (`pane split <id> --direction right|down
 * [--ratio] --no-focus`), and creates hidden panes as `--no-focus` tabs. The
 * managed region is the host pane's tab: `pane layout` names its panes,
 * size, and focused pane, and `pane list` places every other pane of the
 * workspace.
 *
 * Parking is off by default (unverified operations stay placement-only).
 * When enabled, it moves a managed pane into the workspace's `pi-parked` tab
 * (`pane move --tab --split --no-focus`, or `--new-tab` for the first one)
 * and unparking moves it back beside the host or another agent pane; moves
 * inside one workspace keep pane ids. Neither moves the user's focused pane
 * or the host tab's focused pane, and while the user's focus is in another
 * workspace only explicit commands move panes.
 *
 * Disabled on purpose: `pane swap` focuses its source pane and switches to
 * its tab, `pane resize` and `layout.set_split_ratio` take relative amounts
 * rather than cell sizes, and zoom changes what the user sees. Herdr applies
 * no geometry for us, so restore is a validated no-op.
 *
 * Capabilities come from `herdr pane help`, which prints the command
 * contract without contacting a server.
 */

import { assertNever } from "../assert-never";
import {
  NO_LAYOUT_CAPABILITIES,
  type Direction,
  type LayoutCapabilities,
  type LayoutOp,
} from "../layout-core";
import {
  LAYOUT_COMMAND_TIMEOUT_MS,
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
import { isHerdrPaneId } from "../multiplexer-herdr";
import {
  HostPaneGone,
  LayoutCliError,
  applyInOrder,
  decodeMembershipSnapshot,
  encodeMembershipSnapshot,
  execCliRunner,
  failureOf,
  isRecord,
  isScopeId,
  membershipRestoreSync,
  requireJsonRecord,
  type CliRunner,
} from "./membership";

const SNAPSHOT_KEYS = ["workspaceId", "tabId"] as const;
const SPLIT_DIRECTIONS: readonly Direction[] = ["right", "down"];
const MAX_SOCKET_PATH = 4096;
/** Tab label for parked agents; plain text in Herdr's tab strip. */
export const HERDR_PARKING_LABEL = "pi-parked";

/**
 * Derive capabilities from the `herdr pane help` command contract. Parking
 * is offered only when `parking` is set: the moves are focus-neutral in
 * Herdr 0.9.0's source but unverified against a live server, so the
 * default is placement and observation only.
 */
export function herdrCapabilitiesFromHelp(
  help: string,
  options: { readonly parking?: boolean } = {},
): LayoutCapabilities {
  const lines = help.split(/\r?\n/);
  const line = (...needles: string[]): string | undefined =>
    lines.find((candidate) =>
      needles.every((needle) => candidate.includes(needle)),
    );
  const split = line("herdr pane split", "--direction", "--no-focus");
  if (split === undefined) return NO_LAYOUT_CAPABILITIES;
  const offered = /--direction\s+([a-z|]+)/.exec(split)?.[1]?.split("|") ?? [];
  const directions = SPLIT_DIRECTIONS.filter((d) => offered.includes(d));
  if (directions.length === 0) return NO_LAYOUT_CAPABILITIES;
  const observe =
    line("herdr pane list", "--workspace") !== undefined &&
    line("herdr pane layout", "--pane") !== undefined;
  const moves =
    options.parking === true &&
    observe &&
    line("herdr pane move", "--new-tab", "--workspace", "--no-focus") !==
      undefined &&
    line(
      "herdr pane move",
      "--tab",
      "--split",
      "--target-pane",
      "--no-focus",
    ) !== undefined;
  return Object.freeze({
    ...NO_LAYOUT_CAPABILITIES,
    placement: "anchor",
    directions: Object.freeze(directions),
    placementSize: split.includes("--ratio"),
    hiddenCreate: true,
    observe: observe ? "membership" : "none",
    park: moves,
    unpark: moves,
    focusNeutral: true,
  });
}

interface PaneRow {
  readonly paneId: string;
  readonly tabId: string;
  readonly focused: boolean;
}

interface HerdrState {
  readonly hostPaneId: string;
  readonly workspaceId: string;
  readonly tabId: string;
  readonly zoomed: boolean;
  readonly cols: number;
  readonly rows: number;
  /** Host tab panes in layout order. */
  readonly region: readonly string[];
  /** The host tab's own focused pane, shown whenever the tab is. */
  readonly tabFocusedPaneId: string;
  readonly panes: ReadonlyMap<string, PaneRow>;
  /** Whether the host's workspace holds the user's focused pane. */
  readonly workspaceFocused: boolean;
  readonly fingerprint: string;
}

function resultOf(output: string): Record<string, unknown> {
  const result = requireJsonRecord(output)["result"];
  if (!isRecord(result)) throw new Error("Malformed herdr response");
  return result;
}

function dimension(value: unknown): number {
  if (!Number.isInteger(value) || (value as number) < 0) {
    throw new Error("Malformed herdr layout area");
  }
  return value as number;
}

function parseLayout(output: string, hostPaneId: string) {
  const layout = resultOf(output)["layout"];
  if (
    !isRecord(layout) ||
    !isScopeId(layout["workspace_id"]) ||
    !isScopeId(layout["tab_id"]) ||
    typeof layout["zoomed"] !== "boolean" ||
    !isRecord(layout["area"]) ||
    !Array.isArray(layout["panes"])
  ) {
    throw new Error("Malformed herdr layout");
  }
  const region = layout["panes"].map((pane) => {
    if (!isRecord(pane) || !isHerdrPaneId(pane["pane_id"])) {
      throw new Error("Malformed herdr layout pane");
    }
    return pane["pane_id"];
  });
  if (!region.includes(hostPaneId) || new Set(region).size !== region.length) {
    throw new Error("Malformed herdr layout panes");
  }
  const tabFocusedPaneId = layout["focused_pane_id"];
  if (!isHerdrPaneId(tabFocusedPaneId) || !region.includes(tabFocusedPaneId)) {
    throw new Error("Malformed herdr layout focus");
  }
  return {
    workspaceId: layout["workspace_id"],
    tabId: layout["tab_id"],
    zoomed: layout["zoomed"],
    cols: dimension(layout["area"]["width"]),
    rows: dimension(layout["area"]["height"]),
    region,
    tabFocusedPaneId,
  };
}

function parsePaneList(
  output: string,
  workspaceId: string,
): Map<string, PaneRow> {
  const panes = resultOf(output)["panes"];
  if (!Array.isArray(panes)) throw new Error("Malformed herdr pane list");
  const rows = new Map<string, PaneRow>();
  for (const pane of panes) {
    if (
      !isRecord(pane) ||
      !isHerdrPaneId(pane["pane_id"]) ||
      !isScopeId(pane["tab_id"]) ||
      pane["workspace_id"] !== workspaceId ||
      (pane["focused"] !== undefined && typeof pane["focused"] !== "boolean")
    ) {
      throw new Error("Malformed herdr pane list row");
    }
    rows.set(pane["pane_id"], {
      paneId: pane["pane_id"],
      tabId: pane["tab_id"],
      focused: pane["focused"] === true,
    });
  }
  return rows;
}

function isPaneNotFound(error: unknown): boolean {
  return (
    error instanceof LayoutCliError &&
    error.kind === "failed" &&
    /"code"\s*:\s*"pane_not_found"/.test(error.detail)
  );
}

/** An existing parking tab to join, and the pane to split beside. */
interface ParkingTab {
  readonly tabId: string;
  readonly anchorPaneId: string;
}

interface Ctx {
  readonly state: HerdrState;
  readonly caps: LayoutCapabilities;
  readonly managed: ReadonlySet<string>;
  readonly explicit: ReadonlySet<string>;
  readonly parkingTab?: ParkingTab;
}

type Step =
  | { readonly kind: "refuse"; readonly reason: OpRefusal }
  | { readonly kind: "run"; readonly args: readonly string[] };

const REFUSE = (reason: OpRefusal): Step => ({ kind: "refuse", reason });

function engaged(ctx: Ctx, paneId: string): boolean {
  return (
    ctx.state.panes.get(paneId)?.focused === true && !ctx.explicit.has(paneId)
  );
}

/**
 * With the user's focus in another workspace, nothing tells which of this
 * workspace's tabs they return to, so only explicit commands move panes.
 */
function focusUnknown(ctx: Ctx, paneId: string): boolean {
  return !ctx.state.workspaceFocused && !ctx.explicit.has(paneId);
}

/**
 * A pane outside the host tab is parked when it sits in another tab of the
 * host's workspace that holds managed panes only.
 */
function inHolding(ctx: Ctx, row: PaneRow): boolean {
  if (row.tabId === ctx.state.tabId) return false;
  return [...ctx.state.panes.values()]
    .filter((pane) => pane.tabId === row.tabId)
    .every((pane) => ctx.managed.has(pane.paneId));
}

function parkStep(ctx: Ctx, paneId: string): Step {
  const { state } = ctx;
  if (paneId === state.hostPaneId) return REFUSE("invalid");
  if (!ctx.managed.has(paneId)) return REFUSE("unmanaged");
  if (!state.panes.has(paneId)) return REFUSE("missing-pane");
  if (!state.region.includes(paneId)) return REFUSE("region");
  // Herdr refuses to move panes out of a zoomed tab.
  if (state.zoomed) return REFUSE("zoomed");
  if (focusUnknown(ctx, paneId)) return REFUSE("not-explicit");
  // The host tab's focused pane is what the tab shows the user next.
  if (paneId === state.tabFocusedPaneId && !ctx.explicit.has(paneId)) {
    return REFUSE("engaged");
  }
  if (engaged(ctx, paneId)) return REFUSE("engaged");
  const join = ctx.parkingTab;
  return {
    kind: "run",
    args:
      join === undefined
        ? [
            ...["pane", "move", paneId, "--new-tab"],
            ...["--workspace", state.workspaceId],
            ...["--label", HERDR_PARKING_LABEL, "--no-focus"],
          ]
        : [
            ...["pane", "move", paneId, "--tab", join.tabId],
            ...["--split", "down", "--target-pane", join.anchorPaneId],
            "--no-focus",
          ],
  };
}

function unparkStep(ctx: Ctx, op: Extract<LayoutOp, { kind: "unpark" }>): Step {
  const { state } = ctx;
  if (op.paneId === state.hostPaneId) return REFUSE("invalid");
  if (!ctx.managed.has(op.paneId)) return REFUSE("unmanaged");
  const row = state.panes.get(op.paneId);
  if (row === undefined) return REFUSE("missing-pane");
  if (state.region.includes(op.paneId)) return REFUSE("invalid");
  if (!inHolding(ctx, row)) return REFUSE("region");
  // Only the host or an agent pane anchors a managed pane, never a user's.
  if (
    op.anchorPaneId !== state.hostPaneId &&
    !ctx.managed.has(op.anchorPaneId)
  ) {
    return REFUSE("unmanaged");
  }
  if (!state.region.includes(op.anchorPaneId)) return REFUSE("region");
  if (!ctx.caps.directions.includes(op.direction)) {
    return REFUSE("unsupported");
  }
  if (state.zoomed) return REFUSE("zoomed");
  if (focusUnknown(ctx, op.paneId)) return REFUSE("not-explicit");
  // Moving the focused pane, or the last pane of the tab the user is
  // looking at, would change what the user sees.
  if (engaged(ctx, op.paneId)) return REFUSE("engaged");
  // The core's unpark carries no size, so Herdr's default 0.5 ratio applies.
  return {
    kind: "run",
    args: [
      ...["pane", "move", op.paneId, "--tab", state.tabId],
      ...["--split", op.direction, "--target-pane", op.anchorPaneId],
      "--no-focus",
    ],
  };
}

function planStep(ctx: Ctx, op: LayoutOp): Step {
  switch (op.kind) {
    case "park":
      return ctx.caps.park ? parkStep(ctx, op.paneId) : REFUSE("unsupported");
    case "unpark":
      return ctx.caps.unpark ? unparkStep(ctx, op) : REFUSE("unsupported");
    case "swap":
    case "resize":
    case "geometry":
    case "native":
    case "zoom":
    case "focus":
    case "restore":
      return REFUSE("unsupported");
    default:
      return assertNever(op);
  }
}

function moveOutcome(op: LayoutOp, stdout: string): OpOutcome {
  let move: unknown;
  try {
    move = resultOf(stdout)["move_result"];
  } catch {
    // The move was sent; an unreadable reply leaves its effect unknown.
    return { op, status: "failed", reason: "malformed" };
  }
  if (!isRecord(move) || typeof move["changed"] !== "boolean") {
    return { op, status: "failed", reason: "malformed" };
  }
  if (move["changed"]) return { op, status: "applied" };
  // Herdr answered without changing anything.
  return {
    op,
    status: "refused",
    reason: move["reason"] === "zoomed_tab" ? "zoomed" : "invalid",
  };
}

export interface HerdrLayoutAdapterOptions {
  readonly runner?: CliRunner;
  readonly timeoutMs?: number;
  /** Offer park and unpark (`pane move --no-focus`); off by default. */
  readonly parking?: boolean;
}

export class HerdrLayoutAdapter implements LayoutAdapter {
  readonly mux = "herdr" as const;
  private readonly runner: CliRunner;
  private readonly timeoutMs: number;
  private readonly parking: boolean;
  private help: Promise<LayoutCapabilities> | undefined;

  constructor(options: HerdrLayoutAdapterOptions = {}) {
    this.runner = options.runner ?? execCliRunner("herdr");
    this.timeoutMs = options.timeoutMs ?? LAYOUT_COMMAND_TIMEOUT_MS;
    this.parking = options.parking === true;
  }

  validateNativeHint(_hint: unknown): boolean {
    return false;
  }

  private run(host: LayoutHost, args: string[], signal?: AbortSignal) {
    const socket = host.server ?? host.session;
    const env =
      socket !== undefined &&
      socket.length > 0 &&
      socket.length <= MAX_SOCKET_PATH &&
      !socket.includes("\0")
        ? { ...process.env, HERDR_SOCKET_PATH: socket }
        : undefined;
    return this.runner.run(args, {
      timeoutMs: this.timeoutMs,
      ...(env === undefined ? {} : { env }),
      ...(signal === undefined ? {} : { signal }),
    });
  }

  capabilities(
    host: LayoutHost,
    signal?: AbortSignal,
  ): Promise<LayoutCapabilities> {
    if (this.help !== undefined) return this.help;
    const probe = this.run(host, ["pane", "help"], signal)
      .then(({ stdout, stderr }) =>
        herdrCapabilitiesFromHelp(`${stdout}\n${stderr}`, {
          parking: this.parking,
        }),
      )
      .catch(() => {
        // A failed probe degrades this negotiation and is retried next time.
        this.help = undefined;
        return NO_LAYOUT_CAPABILITIES;
      });
    this.help = probe;
    return probe;
  }

  private async readState(
    host: LayoutHost,
    signal?: AbortSignal,
  ): Promise<HerdrState> {
    if (!isHerdrPaneId(host.hostPaneId)) throw new HostPaneGone();
    let layoutOutput: string;
    try {
      layoutOutput = (
        await this.run(
          host,
          ["pane", "layout", "--pane", host.hostPaneId],
          signal,
        )
      ).stdout;
    } catch (error) {
      if (isPaneNotFound(error)) throw new HostPaneGone();
      throw error;
    }
    const layout = parseLayout(layoutOutput, host.hostPaneId);
    const { stdout } = await this.run(
      host,
      ["pane", "list", "--workspace", layout.workspaceId],
      signal,
    );
    const panes = parsePaneList(stdout, layout.workspaceId);
    if (panes.get(host.hostPaneId)?.tabId !== layout.tabId) {
      throw new Error("Herdr layout and pane list disagree");
    }
    const placement = [...panes.values()]
      .map((pane) => `${pane.paneId}@${pane.tabId}`)
      .sort();
    return {
      hostPaneId: host.hostPaneId,
      ...layout,
      panes,
      workspaceFocused: [...panes.values()].some((pane) => pane.focused),
      fingerprint: JSON.stringify([
        layout.tabId,
        layout.zoomed,
        layout.region,
        placement,
      ]),
    };
  }

  /**
   * An earlier parking tab of this workspace that still holds managed panes
   * only, so parked agents share one tab. Any failure parks into a new tab.
   */
  private async parkingTab(
    host: LayoutHost,
    state: HerdrState,
    managed: ReadonlySet<string>,
    signal?: AbortSignal,
  ): Promise<ParkingTab | undefined> {
    let tabs: unknown;
    try {
      const { stdout } = await this.run(
        host,
        ["tab", "list", "--workspace", state.workspaceId],
        signal,
      );
      tabs = resultOf(stdout)["tabs"];
    } catch {
      // Without a readable tab list, parking opens a new tab.
      return undefined;
    }
    if (!Array.isArray(tabs)) return undefined;
    for (const tab of tabs) {
      if (
        !isRecord(tab) ||
        tab["label"] !== HERDR_PARKING_LABEL ||
        !isScopeId(tab["tab_id"]) ||
        tab["tab_id"] === state.tabId
      ) {
        continue;
      }
      const panes = [...state.panes.values()].filter(
        (pane) => pane.tabId === tab["tab_id"],
      );
      if (panes.length > 0 && panes.every((pane) => managed.has(pane.paneId))) {
        return { tabId: tab["tab_id"], anchorPaneId: panes[0]!.paneId };
      }
    }
    return undefined;
  }

  async snapshot(request: SnapshotRequest): Promise<SnapshotResult> {
    try {
      const caps = await this.capabilities(request.host, request.signal);
      if (caps.observe === "none") return { ok: false, reason: "unsupported" };
      const state = await this.readState(request.host, request.signal);
      return {
        ok: true,
        snapshot: encodeMembershipSnapshot("herdr", state.hostPaneId, {
          workspaceId: state.workspaceId,
          tabId: state.tabId,
        }),
      };
    } catch (error) {
      return { ok: false, reason: failureOf(error) };
    }
  }

  async observe(request: ObserveRequest): Promise<ObserveResult> {
    try {
      const caps = await this.capabilities(request.host, request.signal);
      if (caps.observe === "none") return { ok: false, reason: "unsupported" };
      const where =
        request.snapshot === undefined
          ? undefined
          : decodeMembershipSnapshot(request.snapshot, "herdr", SNAPSHOT_KEYS);
      if (request.snapshot !== undefined && where === undefined) {
        return { ok: false, reason: "malformed" };
      }
      const state = await this.readState(request.host, request.signal);
      const managed = new Set(request.managed);
      const ctx: Ctx = { state, caps, managed, explicit: new Set() };
      const parked: string[] = [];
      const elsewhere: string[] = [];
      for (const paneId of managed) {
        const row = state.panes.get(paneId);
        if (row === undefined || row.tabId === state.tabId) continue;
        (inHolding(ctx, row) ? parked : elsewhere).push(paneId);
      }
      const focused = [...state.panes.values()].find((pane) => pane.focused);
      const engagedPaneId =
        focused !== undefined &&
        (managed.has(focused.paneId) || focused.paneId === state.hostPaneId)
          ? focused.paneId
          : undefined;
      const moved =
        where !== undefined &&
        (where["workspaceId"] !== state.workspaceId ||
          where["tabId"] !== state.tabId);
      return {
        ok: true,
        observation: {
          hostPaneId: state.hostPaneId,
          hostSize: { cols: state.cols, rows: state.rows },
          region: state.region,
          parked,
          elsewhere,
          zoomed: state.zoomed,
          regionIsWindow: true,
          fingerprint: state.fingerprint,
          ...(engagedPaneId === undefined ? {} : { engagedPaneId }),
          ...(moved ? { manual: "host-window" as const } : {}),
        },
      };
    } catch (error) {
      return { ok: false, reason: failureOf(error) };
    }
  }

  async apply(request: ApplyRequest): Promise<ApplyResult> {
    if (request.ops.length === 0) return { outcomes: [] };
    const caps = await this.capabilities(request.host, request.signal);
    if (caps.observe === "none") {
      return { outcomes: refuseAll(request.ops, "unsupported") };
    }
    const managed = new Set(request.managed);
    const explicit = new Set(request.explicitPanes ?? []);
    return applyInOrder(request, async (op, index) => {
      // Unsupported kinds are refused before reading any state.
      if (
        !(op.kind === "park" && caps.park) &&
        !(op.kind === "unpark" && caps.unpark)
      ) {
        return { op, status: "refused", reason: "unsupported" };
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
        const parkingTab =
          op.kind === "park"
            ? await this.parkingTab(
                request.host,
                state,
                managed,
                request.signal,
              )
            : undefined;
        step = planStep(
          {
            state,
            caps,
            managed,
            explicit,
            ...(parkingTab === undefined ? {} : { parkingTab }),
          },
          op,
        );
      } catch (error) {
        // Nothing was sent: reading the current state failed.
        return { op, status: "refused", reason: failureOf(error) };
      }
      if (step.kind === "refuse") {
        return { op, status: "refused", reason: step.reason };
      }
      try {
        const { stdout } = await this.run(
          request.host,
          [...step.args],
          request.signal,
        );
        return moveOutcome(op, stdout);
      } catch (error) {
        return { op, status: "failed", reason: failureOf(error) };
      }
    });
  }

  restoreSync(host: LayoutHost, snapshot: LayoutSnapshot): RestoreResult {
    return membershipRestoreSync("herdr", SNAPSHOT_KEYS, host, snapshot);
  }
}

export const herdrLayoutAdapter: LayoutAdapter = new HerdrLayoutAdapter();
