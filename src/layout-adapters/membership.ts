/**
 * Shared pieces of the membership-observing layout adapters (Herdr, cmux,
 * Rex): a closed-failure CLI runner, the snapshot envelope that records only
 * where the host pane lives, and the in-order apply loop. These backends
 * report which panes share the host's tab or window, never cell geometry,
 * and their restore is a validated no-op: they apply no geometry, so once
 * the managed panes are gone the backend has already reflowed the host.
 */

import { execFile } from "node:child_process";
import { assertNever } from "../assert-never";
import type { LayoutOp } from "../layout-core";
import type { HostSize } from "../layout-presets";
import {
  isLayoutSnapshot,
  type AdapterFailure,
  type ApplyRequest,
  type ApplyResult,
  type LayoutHost,
  type LayoutSnapshot,
  type OpOutcome,
  type RestoreResult,
} from "../layout-adapter-contract";
import type { MuxName } from "../multiplexer-contracts";

/**
 * Size reported by backends that cannot measure the host's tab or window:
 * large enough that the visible-agent cap comes from the settings and the
 * preset rather than from cells that fit.
 */
export const NOMINAL_HOST_SIZE: HostSize = Object.freeze({
  cols: 400,
  rows: 120,
});

const MAX_OUTPUT_BYTES = 4 * 1024 * 1024;
/** Kept only for classifying backend error codes; never surfaced. */
const MAX_ERROR_TEXT = 4 * 1024;

export type CliErrorKind = "timeout" | "aborted" | "missing" | "failed";

/** A backend CLI call failed; `detail` is bounded and stays internal. */
export class LayoutCliError extends Error {
  constructor(
    readonly kind: CliErrorKind,
    readonly detail = "",
  ) {
    super(`layout command ${kind}`);
  }
}

export interface CliRunOptions {
  readonly timeoutMs: number;
  readonly signal?: AbortSignal;
  readonly env?: NodeJS.ProcessEnv;
}

export interface CliOutput {
  readonly stdout: string;
  readonly stderr: string;
}

/** Runs one backend CLI command; tests inject a simulator. */
export interface CliRunner {
  run(args: readonly string[], options: CliRunOptions): Promise<CliOutput>;
}

function text(value: unknown): string {
  if (typeof value === "string") return value;
  if (Buffer.isBuffer(value)) return value.toString("utf8");
  return "";
}

export function classifyCliError(
  error: unknown,
  stderr: unknown = "",
): LayoutCliError {
  const record = (error ?? {}) as {
    code?: unknown;
    name?: unknown;
    killed?: unknown;
  };
  if (record.name === "AbortError" || record.code === "ABORT_ERR") {
    return new LayoutCliError("aborted");
  }
  if (record.code === "ENOENT") return new LayoutCliError("missing");
  if (record.code === "ETIMEDOUT" || record.killed === true) {
    return new LayoutCliError("timeout");
  }
  return new LayoutCliError("failed", text(stderr).slice(0, MAX_ERROR_TEXT));
}

export function execCliRunner(file: string): CliRunner {
  return {
    run(args, options) {
      return new Promise((resolve, reject) => {
        try {
          execFile(
            file,
            [...args],
            {
              encoding: "utf8",
              timeout: options.timeoutMs,
              maxBuffer: MAX_OUTPUT_BYTES,
              ...(options.env === undefined ? {} : { env: options.env }),
              ...(options.signal === undefined
                ? {}
                : { signal: options.signal }),
            },
            (error, stdout, stderr) => {
              if (error) reject(classifyCliError(error, stderr));
              else resolve({ stdout: text(stdout), stderr: text(stderr) });
            },
          );
        } catch (error) {
          reject(classifyCliError(error));
        }
      });
    },
  };
}

/** Thrown while reading state when the host pane no longer exists. */
export class HostPaneGone extends Error {}

export function failureOf(error: unknown): AdapterFailure {
  if (error instanceof HostPaneGone) return "host-gone";
  if (error instanceof LayoutCliError) {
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
  if (
    error instanceof Error &&
    (error.name === "AbortError" ||
      (error as { code?: unknown }).code === "ABORT_ERR")
  ) {
    return "aborted";
  }
  // Parse errors and anything unexpected in backend output: never reject.
  return "malformed";
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

export function requireJsonRecord(output: string): Record<string, unknown> {
  const parsed: unknown = JSON.parse(output);
  if (!isRecord(parsed)) throw new Error("Malformed backend response");
  return parsed;
}

/** Conservative id shape for tab, window, and workspace ids in argv. */
const SCOPE_ID = /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/;

export function isScopeId(value: unknown): value is string {
  return typeof value === "string" && SCOPE_ID.test(value);
}

const SNAPSHOT_VERSION = 1;

/** A snapshot recording where the host pane lives (its tab or window). */
export function encodeMembershipSnapshot(
  mux: MuxName,
  hostPaneId: string,
  where: Readonly<Record<string, string>>,
): LayoutSnapshot {
  return {
    schemaVersion: 1,
    mux,
    hostPaneId,
    data: JSON.stringify({ v: SNAPSHOT_VERSION, ...where }),
  };
}

export function decodeMembershipSnapshot(
  snapshot: LayoutSnapshot,
  mux: MuxName,
  keys: readonly string[],
): Record<string, string> | undefined {
  if (!isLayoutSnapshot(snapshot) || snapshot.mux !== mux) return undefined;
  try {
    const value: unknown = JSON.parse(snapshot.data);
    if (!isRecord(value) || value["v"] !== SNAPSHOT_VERSION) return undefined;
    const where: Record<string, string> = {};
    for (const key of keys) {
      const field = value[key];
      if (!isScopeId(field)) return undefined;
      where[key] = field;
    }
    return where;
  } catch {
    // Corrupt snapshot data is simply not a snapshot.
    return undefined;
  }
}

/**
 * The `restoreSync` of a backend that applies no geometry: validate the
 * snapshot and report that nothing needed to change.
 */
export function membershipRestoreSync(
  mux: MuxName,
  keys: readonly string[],
  host: LayoutHost,
  snapshot: LayoutSnapshot,
): RestoreResult {
  const where = decodeMembershipSnapshot(snapshot, mux, keys);
  if (where === undefined || snapshot.hostPaneId !== host.hostPaneId) {
    return { ok: false, reason: "malformed" };
  }
  return { ok: true, changed: false };
}

/**
 * Apply operations in order, stopping at the first one that does not apply
 * and marking the rest skipped.
 */
export async function applyInOrder(
  request: ApplyRequest,
  applyOne: (op: LayoutOp, index: number) => Promise<OpOutcome>,
): Promise<ApplyResult> {
  const outcomes: OpOutcome[] = [];
  for (const op of request.ops) {
    const outcome =
      request.signal?.aborted === true
        ? ({ op, status: "refused", reason: "aborted" } as const)
        : await applyOne(op, outcomes.length);
    outcomes.push(outcome);
    if (outcome.status !== "applied") break;
  }
  for (const op of request.ops.slice(outcomes.length)) {
    outcomes.push({ op, status: "skipped" });
  }
  return { outcomes };
}
