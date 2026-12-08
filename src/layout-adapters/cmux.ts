/**
 * cmux layout adapter: anchored placement where cmux promises focus-neutral
 * layout commands, hidden creation, and membership observation.
 *
 * The backend's visible split has always asked for focus (`focus: true`).
 * cmux's socket methods take a `focus` flag, but whether `surface.split`
 * honors `focus: false` depends on the server: early v2 servers were
 * reported to move the workspace's selected pane on splits regardless.
 * cmux made layout commands focus-neutral by default together with
 * `surface.split_off`, so anchored placement (`surface.split` with
 * `focus: false`) is negotiated only when `system.capabilities` advertises
 * both methods; otherwise placement stays the backend default. After each
 * placed split the backend confirms the caller kept focus; if not, it
 * returns focus and latches anchored placement off for that server for the
 * rest of the process, which this adapter then reports. Hidden
 * agents are `surface.create` tabs in the host's pane with `focus: false`.
 *
 * The managed region is every surface of the host's workspace outside the
 * host's own pane, plus the host; managed surfaces in the host's pane are
 * hidden tabs and count as parked. cmux reports no surface sizes, so the
 * host size is nominal.
 *
 * Disabled even when advertised: `pane.swap`, `pane.resize`, `pane.break`,
 * `pane.join`, and `surface.move` address panes rather than surfaces, take
 * relative amounts, or have socket parameters and focus behavior this
 * package has not verified. Restore is a validated no-op.
 */

import {
  NO_LAYOUT_CAPABILITIES,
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
import { isCmuxId, isMuxSocketPath } from "../multiplexer-contracts";
import {
  cmuxNeutralSplitFailed,
  cmuxRequestAsync,
  listedSurfaces,
} from "../multiplexer-cmux";
import {
  HostPaneGone,
  LayoutCliError,
  NOMINAL_HOST_SIZE,
  decodeMembershipSnapshot,
  encodeMembershipSnapshot,
  failureOf,
  membershipRestoreSync,
} from "./membership";

const SNAPSHOT_KEYS = ["workspaceId", "paneId"] as const;

/** One socket request; tests inject an in-process client. */
export interface CmuxClient {
  request(
    server: string,
    method: string,
    params: Record<string, unknown>,
    options: { readonly timeoutMs: number; readonly signal?: AbortSignal },
  ): Promise<Record<string, unknown>>;
}

export const cmuxSocketClient: CmuxClient = {
  request: (server, method, params, options) =>
    cmuxRequestAsync(server, method, params, options.timeoutMs, options.signal),
};

/** Derive capabilities from a `system.capabilities` result. */
export function cmuxCapabilitiesFromMethods(
  result: Record<string, unknown>,
): LayoutCapabilities {
  const methods = result["methods"];
  if (
    result["protocol"] !== "cmux-socket" ||
    result["version"] !== 2 ||
    !Array.isArray(methods) ||
    !methods.includes("surface.list")
  ) {
    return NO_LAYOUT_CAPABILITIES;
  }
  const neutralSplit =
    methods.includes("surface.split") && methods.includes("surface.split_off");
  return Object.freeze({
    ...NO_LAYOUT_CAPABILITIES,
    placement: neutralSplit ? "anchor" : "none",
    directions: neutralSplit
      ? Object.freeze(["right", "down", "left", "up"] as const)
      : NO_LAYOUT_CAPABILITIES.directions,
    hiddenCreate: methods.includes("surface.create"),
    observe: "membership",
    focusNeutral: neutralSplit,
  });
}

interface CmuxState {
  readonly workspaceId: string;
  readonly hostPaneId: string;
  /** The cmux pane (split) holding the host surface. */
  readonly hostSplitId: string;
  readonly surfaces: readonly { id: string; paneId: string }[];
  readonly fingerprint: string;
}

function target(host: LayoutHost): { server: string; workspace: string } {
  if (!isMuxSocketPath(host.server) || !isCmuxId(host.session)) {
    throw new HostPaneGone();
  }
  return { server: host.server, workspace: host.session };
}

export interface CmuxLayoutAdapterOptions {
  readonly client?: CmuxClient;
  readonly timeoutMs?: number;
}

export class CmuxLayoutAdapter implements LayoutAdapter {
  readonly mux = "cmux" as const;
  private readonly client: CmuxClient;
  private readonly timeoutMs: number;
  private readonly negotiated = new Map<string, Promise<LayoutCapabilities>>();

  constructor(options: CmuxLayoutAdapterOptions = {}) {
    this.client = options.client ?? cmuxSocketClient;
    this.timeoutMs = options.timeoutMs ?? LAYOUT_COMMAND_TIMEOUT_MS;
  }

  validateNativeHint(_hint: unknown): boolean {
    return false;
  }

  private request(
    server: string,
    method: string,
    params: Record<string, unknown>,
    signal?: AbortSignal,
  ): Promise<Record<string, unknown>> {
    return this.client
      .request(server, method, params, {
        timeoutMs: this.timeoutMs,
        ...(signal === undefined ? {} : { signal }),
      })
      .catch((error: unknown) => {
        // Transport and server errors are command failures; only replies
        // that fail validation afterwards are malformed.
        if (signal?.aborted === true) throw new LayoutCliError("aborted");
        throw new LayoutCliError(
          error instanceof Error && /timed out/.test(error.message)
            ? "timeout"
            : "failed",
        );
      });
  }

  async capabilities(
    host: LayoutHost,
    signal?: AbortSignal,
  ): Promise<LayoutCapabilities> {
    if (!isMuxSocketPath(host.server) || !isCmuxId(host.session)) {
      return NO_LAYOUT_CAPABILITIES;
    }
    const caps = await this.negotiate(host.server, signal);
    // A placed split that moved focus latches placement off for the server.
    return cmuxNeutralSplitFailed(host.server) && caps.placement !== "none"
      ? Object.freeze({
          ...caps,
          placement: "none",
          directions: NO_LAYOUT_CAPABILITIES.directions,
          focusNeutral: false,
        })
      : caps;
  }

  private negotiate(
    server: string,
    signal?: AbortSignal,
  ): Promise<LayoutCapabilities> {
    const known = this.negotiated.get(server);
    if (known !== undefined) return known;
    const probe = this.request(server, "system.capabilities", {}, signal)
      .then(cmuxCapabilitiesFromMethods)
      .catch(() => {
        // A failed probe degrades this negotiation and is retried next time.
        this.negotiated.delete(server);
        return NO_LAYOUT_CAPABILITIES;
      });
    this.negotiated.set(server, probe);
    return probe;
  }

  private async readState(
    host: LayoutHost,
    signal?: AbortSignal,
  ): Promise<CmuxState> {
    const { server, workspace } = target(host);
    const result = await this.request(
      server,
      "surface.list",
      { workspace_id: workspace },
      signal,
    );
    const surfaces = listedSurfaces(result, workspace).map((row) => {
      if (!isCmuxId(row["pane_id"])) {
        throw new Error("cmux surface row lacks its pane");
      }
      return {
        id: (row["id"] as string).toLowerCase(),
        paneId: row["pane_id"].toLowerCase(),
      };
    });
    const hostRow = surfaces.find(
      (row) => row.id === host.hostPaneId.toLowerCase(),
    );
    if (hostRow === undefined) throw new HostPaneGone();
    return {
      workspaceId: workspace.toLowerCase(),
      hostPaneId: hostRow.id,
      hostSplitId: hostRow.paneId,
      surfaces,
      fingerprint: JSON.stringify(
        surfaces.map((row) => [row.id, row.paneId]).sort(),
      ),
    };
  }

  async snapshot(request: SnapshotRequest): Promise<SnapshotResult> {
    try {
      const caps = await this.capabilities(request.host, request.signal);
      if (caps.observe === "none") return { ok: false, reason: "unsupported" };
      const state = await this.readState(request.host, request.signal);
      return {
        ok: true,
        snapshot: encodeMembershipSnapshot("cmux", request.host.hostPaneId, {
          workspaceId: state.workspaceId,
          paneId: state.hostSplitId,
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
          : decodeMembershipSnapshot(request.snapshot, "cmux", SNAPSHOT_KEYS);
      if (request.snapshot !== undefined && where === undefined) {
        return { ok: false, reason: "malformed" };
      }
      const state = await this.readState(request.host, request.signal);
      const listed = new Map(
        state.surfaces.map((row) => [row.id, row] as const),
      );
      // Host first, then by id: the server's listing order must not read
      // as drift.
      const region = [
        request.host.hostPaneId,
        ...state.surfaces
          .filter((row) => row.paneId !== state.hostSplitId)
          .map((row) => row.id)
          .sort()
          .map((id) => original(request, id)),
      ];
      const parked = request.managed.filter((paneId) => {
        const row = listed.get(paneId.toLowerCase());
        return (
          row !== undefined &&
          row.id !== state.hostPaneId &&
          row.paneId === state.hostSplitId
        );
      });
      const moved =
        where !== undefined &&
        (where["workspaceId"] !== state.workspaceId ||
          where["paneId"] !== state.hostSplitId);
      return {
        ok: true,
        observation: {
          hostPaneId: request.host.hostPaneId,
          hostSize: NOMINAL_HOST_SIZE,
          region,
          parked,
          elsewhere: [],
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

  /** Every operation is disabled; see the module comment. */
  async apply(request: ApplyRequest): Promise<ApplyResult> {
    return { outcomes: refuseAll(request.ops, "unsupported") };
  }

  restoreSync(host: LayoutHost, snapshot: LayoutSnapshot): RestoreResult {
    return membershipRestoreSync("cmux", SNAPSHOT_KEYS, host, snapshot);
  }
}

/** Report managed ids in the caller's spelling (cmux ids are UUIDs). */
function original(request: ObserveRequest, id: string): string {
  return request.managed.find((paneId) => paneId.toLowerCase() === id) ?? id;
}

export const cmuxLayoutAdapter: LayoutAdapter = new CmuxLayoutAdapter();
