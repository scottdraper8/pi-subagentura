/**
 * Rex layout adapter: anchored placement and, where the server reports
 * block windows, membership observation. Placement only.
 *
 * The backend runs visible agents with `run --split=right --block <anchor>
 * --focus=false`. Other sides (Rex names them left, above, below) and
 * `--ratio` are negotiated from `rex help run`, which needs no server.
 * There is no hidden creation: a block outside the host's window opens a
 * new Rex window, which is what background launches already do.
 *
 * Membership comes from `block ls --json`. Its row fields are not part of
 * the documented contract, so observation is negotiated against the live
 * server: only when the host's row names its `window_id` is the region the
 * set of blocks sharing that window. Rex reports no block sizes, so the
 * host size is nominal. Rex's move, swap, resize, and zoom commands act on
 * visible blocks with undocumented focus behavior, so every operation is
 * disabled and restore is a validated no-op.
 */

import {
  NO_LAYOUT_CAPABILITIES,
  type Direction,
  type LayoutCapabilities,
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
  type RestoreResult,
  type SnapshotRequest,
  type SnapshotResult,
} from "../layout-adapter-contract";
import {
  isRexBlockId,
  isRexServerAddress,
  isRexSessionId,
} from "../multiplexer-contracts";
import {
  HostPaneGone,
  NOMINAL_HOST_SIZE,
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

const SNAPSHOT_KEYS = ["windowId"] as const;
/** Rex's word for each side, as `rex help run` documents `--split`. */
const SIDE_WORDS: ReadonlyMap<string, Direction> = new Map([
  ["right", "right"],
  ["left", "left"],
  ["below", "down"],
  ["above", "up"],
]);
const DIRECTION_ORDER: readonly Direction[] = ["right", "down", "left", "up"];

/**
 * The help entry of one option: its own line (`--flag ...` or `-x, --flag
 * ...`) and any indented continuation lines up to the next option.
 */
function optionEntry(lines: readonly string[], flag: string): string[] {
  const own = new RegExp(`^\\s*(?:-[A-Za-z],\\s*)?--${flag}(?:[\\s=]|$)`);
  const at = lines.findIndex((line) => own.test(line));
  if (at < 0) return [];
  const entry = [lines[at]!];
  for (const line of lines.slice(at + 1)) {
    if (line.trim() === "" || /^\s*-/.test(line)) break;
    entry.push(line);
  }
  return entry;
}

/** The sides named in the `--split` entry's parenthesized value list. */
function splitSides(lines: readonly string[]): Set<Direction> {
  const entry = optionEntry(lines, "split").join(" ");
  const list = /\(([^()]*)\)/.exec(entry)?.[1] ?? "";
  const sides = new Set<Direction>();
  for (const token of list.split(/,|\bor\b/)) {
    const side = SIDE_WORDS.get(token.trim());
    if (side !== undefined) sides.add(side);
  }
  return sides;
}

/** Derive placement capabilities from the `rex help run` contract. */
export function rexCapabilitiesFromHelp(help: string): LayoutCapabilities {
  const lines = help.split(/\r?\n/);
  if (
    !["split", "block", "focus"].every(
      (flag) => optionEntry(lines, flag).length > 0,
    )
  ) {
    return NO_LAYOUT_CAPABILITIES;
  }
  // Only exact side words in the value list count; the backend's own
  // contract already relies on `--split=right`.
  const sides = splitSides(lines);
  const directions = DIRECTION_ORDER.filter(
    (direction) => direction === "right" || sides.has(direction),
  );
  return Object.freeze({
    ...NO_LAYOUT_CAPABILITIES,
    placement: "anchor",
    directions: Object.freeze(directions),
    placementSize: optionEntry(lines, "ratio").length > 0,
    focusNeutral: true,
  });
}

interface RexTarget {
  readonly server: string;
  readonly session: string;
}

function targetOf(host: LayoutHost): RexTarget | undefined {
  return isRexServerAddress(host.server) &&
    isRexSessionId(host.session) &&
    isRexBlockId(host.hostPaneId)
    ? { server: host.server, session: host.session }
    : undefined;
}

interface RexState {
  readonly windowId: string;
  /** Blocks in the host's window, in listing order. */
  readonly region: readonly string[];
  readonly windows: ReadonlyMap<string, string>;
  readonly fingerprint: string;
}

function parseListing(output: string, hostBlockId: string): RexState {
  const blocks = requireJsonRecord(output)["blocks"];
  if (!Array.isArray(blocks)) throw new Error("Malformed Rex block listing");
  const windows = new Map<string, string>();
  for (const block of blocks) {
    if (
      !isRecord(block) ||
      !isRexBlockId(block["block_id"]) ||
      !isScopeId(block["window_id"])
    ) {
      throw new Error("Malformed Rex block row");
    }
    windows.set(block["block_id"], block["window_id"]);
  }
  const windowId = windows.get(hostBlockId);
  if (windowId === undefined) throw new HostPaneGone();
  // Host first, then by id: the server's listing order must not read as
  // drift.
  const region = [
    hostBlockId,
    ...[...windows]
      .filter(
        ([blockId, window]) => window === windowId && blockId !== hostBlockId,
      )
      .map(([blockId]) => blockId)
      .sort(),
  ];
  return {
    windowId,
    region,
    windows,
    fingerprint: JSON.stringify(
      [...windows].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)),
    ),
  };
}

export interface RexLayoutAdapterOptions {
  readonly runner?: CliRunner;
  readonly timeoutMs?: number;
}

export class RexLayoutAdapter implements LayoutAdapter {
  readonly mux = "rex" as const;
  private readonly runner: CliRunner;
  private readonly timeoutMs: number;
  private help: Promise<LayoutCapabilities> | undefined;
  /** Hosts whose server reports block windows. */
  private readonly observable = new Map<string, Promise<boolean>>();

  constructor(options: RexLayoutAdapterOptions = {}) {
    this.runner = options.runner ?? execCliRunner("rex");
    this.timeoutMs = options.timeoutMs ?? LAYOUT_COMMAND_TIMEOUT_MS;
  }

  validateNativeHint(_hint: unknown): boolean {
    return false;
  }

  private async run(args: string[], signal?: AbortSignal): Promise<string> {
    const { stdout } = await this.runner.run(args, {
      timeoutMs: this.timeoutMs,
      ...(signal === undefined ? {} : { signal }),
    });
    return stdout;
  }

  private placement(signal?: AbortSignal): Promise<LayoutCapabilities> {
    if (this.help !== undefined) return this.help;
    const probe = this.run(["help", "run"], signal)
      .then(rexCapabilitiesFromHelp)
      .catch(() => {
        // A failed probe degrades this negotiation and is retried next time.
        this.help = undefined;
        return NO_LAYOUT_CAPABILITIES;
      });
    this.help = probe;
    return probe;
  }

  private readState(
    host: LayoutHost,
    target: RexTarget,
    signal?: AbortSignal,
  ): Promise<RexState> {
    return this.run(
      [
        ...["--autostart=false", "--server", target.server],
        ...["block", "ls", "--json", "--session", target.session],
      ],
      signal,
    ).then((output) => parseListing(output, host.hostPaneId));
  }

  private observes(
    host: LayoutHost,
    target: RexTarget,
    signal?: AbortSignal,
  ): Promise<boolean> {
    const key = `${target.server}\n${target.session}\n${host.hostPaneId}`;
    const known = this.observable.get(key);
    if (known !== undefined) return known;
    const probe = this.readState(host, target, signal).then(
      () => true,
      () => {
        // Rows without windows, or an unreachable server: retry next time.
        this.observable.delete(key);
        return false;
      },
    );
    this.observable.set(key, probe);
    return probe;
  }

  async capabilities(
    host: LayoutHost,
    signal?: AbortSignal,
  ): Promise<LayoutCapabilities> {
    const caps = await this.placement(signal);
    const target = targetOf(host);
    if (caps.placement === "none" || target === undefined) return caps;
    return (await this.observes(host, target, signal))
      ? Object.freeze({ ...caps, observe: "membership" })
      : caps;
  }

  private async observedState(
    host: LayoutHost,
    signal?: AbortSignal,
  ): Promise<RexState | "unsupported"> {
    const target = targetOf(host);
    if (target === undefined) return "unsupported";
    const caps = await this.capabilities(host, signal);
    if (caps.observe === "none") return "unsupported";
    return this.readState(host, target, signal);
  }

  async snapshot(request: SnapshotRequest): Promise<SnapshotResult> {
    try {
      const state = await this.observedState(request.host, request.signal);
      if (state === "unsupported") return { ok: false, reason: state };
      return {
        ok: true,
        snapshot: encodeMembershipSnapshot("rex", request.host.hostPaneId, {
          windowId: state.windowId,
        }),
      };
    } catch (error) {
      return { ok: false, reason: failureOf(error) };
    }
  }

  async observe(request: ObserveRequest): Promise<ObserveResult> {
    try {
      const where =
        request.snapshot === undefined
          ? undefined
          : decodeMembershipSnapshot(request.snapshot, "rex", SNAPSHOT_KEYS);
      if (request.snapshot !== undefined && where === undefined) {
        return { ok: false, reason: "malformed" };
      }
      const state = await this.observedState(request.host, request.signal);
      if (state === "unsupported") return { ok: false, reason: state };
      const elsewhere = request.managed.filter((blockId) => {
        const window = state.windows.get(blockId);
        return window !== undefined && window !== state.windowId;
      });
      const moved = where !== undefined && where["windowId"] !== state.windowId;
      return {
        ok: true,
        observation: {
          hostPaneId: request.host.hostPaneId,
          hostSize: NOMINAL_HOST_SIZE,
          region: state.region,
          parked: [],
          elsewhere,
          zoomed: false,
          regionIsWindow: true,
          fingerprint: state.fingerprint,
          ...(moved ? { manual: "host-window" as const } : {}),
        },
      };
    } catch (error) {
      return { ok: false, reason: failureOf(error) };
    }
  }

  /** Placement only: every operation is disabled. */
  async apply(request: ApplyRequest): Promise<ApplyResult> {
    return { outcomes: refuseAll(request.ops, "unsupported") };
  }

  restoreSync(host: LayoutHost, snapshot: LayoutSnapshot): RestoreResult {
    return membershipRestoreSync("rex", SNAPSHOT_KEYS, host, snapshot);
  }
}

export const rexLayoutAdapter: LayoutAdapter = new RexLayoutAdapter();
