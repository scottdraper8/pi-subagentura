/**
 * Parent-to-child input for interactive sub-agents: channel-first delivery
 * with the multiplexer fallback, turn aborts, the advisory record of recent
 * channel commands, and the live status read from the child. Artifacts and
 * pane liveness stay authoritative; see architecture.md §6.6.
 */

import { assertNever } from "./assert-never";
import {
  controlChannelFallbackAllowed,
  controlChannelSnapshot,
  queryControlChannelState,
  sendControlCommand,
  type ControlChannelClientOptions,
  type ControlChannelRefusal,
  type ControlChannelSnapshot,
  type ControlChannelUnavailableReason,
  type ControlCommandResult,
} from "./control-channel-client";
import {
  COMMAND_LEDGER_TTL_MS,
  MAX_STATE_QUERY_KEYS,
  type CommandOutcomeSummary,
  type DeliverAs,
  type NackCode,
} from "./control-channel-protocol";
import { debugLog } from "./helpers";
import {
  sendCommandToPane,
  type InteractiveSubagentState,
} from "./interactive-tmux";
import { resolveLiveSessionScope } from "./session-scope";
import { isControlChannelEnabled } from "./settings";

function errorCode(error: unknown): string {
  const code = (error as NodeJS.ErrnoException | undefined)?.code;
  return typeof code === "string" ? code : "unknown";
}

/**
 * How the parent's text reaches the child.
 * - `auto` and `steer` travel as Pi steering: while the child runs, Pi
 *   delivers the text after the current tool calls; while it is idle, the
 *   text starts a new turn. The multiplexer fallback types the text and
 *   presses Enter, which Pi treats the same way.
 * - `follow_up` waits until the child's current work finishes. Only the
 *   control channel can express it; it never falls back to keystrokes.
 */
export type InteractiveInputMode = "auto" | "steer" | "follow_up";

export interface InteractiveInput {
  readonly text: string;
  readonly mode: InteractiveInputMode;
  /** Idempotency key for one logical send; the client reuses it on retry. */
  readonly key: string;
}

export type InteractiveChannelUnconfirmedReason =
  | Extract<ControlCommandResult, { status: "unconfirmed" }>["reason"]
  /** The channel call threw; a frame may have been written. */
  | "error";

/**
 * Outcome of one parent send. Only `delivery: "mux"` outcomes typed into the
 * pane, and only after the channel reported that it wrote no frame.
 */
export type InteractiveDeliveryOutcome =
  | {
      readonly outcome: "delivered";
      readonly delivery: "channel";
      /** `deferred`: queued in the child; confirm later by key. */
      readonly ack: "accepted" | "duplicate" | "deferred";
      readonly startedTurn?: boolean;
      readonly instanceId: string;
    }
  | {
      readonly outcome: "delivered";
      readonly delivery: "mux";
      readonly fallbackReason: ControlChannelUnavailableReason;
    }
  | {
      readonly outcome: "mux_failed";
      readonly delivery: "mux";
      readonly fallbackReason: ControlChannelUnavailableReason;
      readonly error: string;
    }
  | {
      readonly outcome: "nacked";
      readonly delivery: "channel";
      readonly code: NackCode;
      readonly instanceId: string;
    }
  | {
      readonly outcome: "unconfirmed";
      readonly delivery: "channel";
      readonly reason: InteractiveChannelUnconfirmedReason;
      readonly instanceId?: string;
    }
  /** The mode needs the channel, which wrote no frame; nothing was typed. */
  | {
      readonly outcome: "channel_required";
      readonly reason: ControlChannelUnavailableReason;
    }
  /** Cancelled, removed, or closing: neither the channel nor the mux. */
  | { readonly outcome: "refused"; readonly reason: ControlChannelRefusal }
  | {
      readonly outcome: "rejected";
      readonly reason: "empty" | "too_large" | "invalid";
    };

/** Injection seams; production callers pass none. */
export interface InteractiveDeliveryOptions {
  readonly client?: ControlChannelClientOptions;
  readonly sendToPane?: (
    state: InteractiveSubagentState,
    command: string,
  ) => void;
  readonly now?: () => number;
}

function deliverAsFor(mode: InteractiveInputMode): DeliverAs {
  switch (mode) {
    case "auto":
    case "steer":
      return "steer";
    case "follow_up":
      return "followUp";
    default:
      return assertNever(mode);
  }
}

/**
 * Cancellation or removal while the channel was trying must not turn into
 * keystrokes for a pane the parent no longer owns.
 */
function muxFallbackRefusal(
  state: InteractiveSubagentState,
): ControlChannelRefusal | undefined {
  if (state.status === "cancelled") return "cancelled";
  // Exited while the channel tried: callers only type into running or idle
  // children, and an exited pane may no longer hold the child's editor.
  if (state.status === "exited") return "not_live";
  const scope = resolveLiveSessionScope(state.sessionOwner);
  return scope?.interactiveStates.get(state.id) === state
    ? undefined
    : "not_live";
}

/**
 * Channel first. The multiplexer path (`sendCommandToPane`) runs only when
 * the channel reports `not_sent`, which means no command frame was written
 * for this key; every other result may have reached the child, so falling
 * back could deliver the text twice. `follow_up` never falls back.
 *
 * Only the channel frame's text is made well-formed (lone surrogates become
 * U+FFFD, which the wire protocol requires); the multiplexer fallback types
 * the caller's text unchanged. The channel delivers `/` and `!` prefixes
 * literally, while the multiplexer fallback types them into the editor,
 * where Pi interprets them.
 */
export async function deliverInteractiveInput(
  state: InteractiveSubagentState,
  input: InteractiveInput,
  options: InteractiveDeliveryOptions = {},
): Promise<InteractiveDeliveryOutcome> {
  if (input.text.trim().length === 0) {
    return { outcome: "rejected", reason: "empty" };
  }
  let result: ControlCommandResult;
  try {
    result = await sendControlCommand(
      state,
      {
        op: "message",
        key: input.key,
        text: input.text.toWellFormed(),
        deliverAs: deliverAsFor(input.mode),
      },
      options.client,
    );
  } catch (error) {
    debugLog("warn", "control_channel_send_error", {
      stateId: state.id,
      code: errorCode(error),
    });
    return { outcome: "unconfirmed", delivery: "channel", reason: "error" };
  }
  recordControlCommand(
    state,
    input.key,
    "message",
    input.mode,
    result,
    options,
  );
  if (!controlChannelFallbackAllowed(result) || result.status !== "not_sent") {
    return channelOutcome(result);
  }
  if (input.mode === "follow_up") {
    return { outcome: "channel_required", reason: result.reason };
  }
  return typeIntoPane(state, input.text, result.reason, options);
}

/** The multiplexer fallback, once the channel reported that it wrote nothing. */
function typeIntoPane(
  state: InteractiveSubagentState,
  text: string,
  fallbackReason: ControlChannelUnavailableReason,
  options: InteractiveDeliveryOptions,
): InteractiveDeliveryOutcome {
  const refused = muxFallbackRefusal(state);
  if (refused) return { outcome: "refused", reason: refused };
  try {
    (options.sendToPane ?? sendCommandToPane)(state, text);
  } catch (error) {
    return {
      outcome: "mux_failed",
      delivery: "mux",
      fallbackReason,
      error: error instanceof Error ? error.message : String(error),
    };
  }
  return { outcome: "delivered", delivery: "mux", fallbackReason };
}

function channelOutcome(
  result: ControlCommandResult,
): InteractiveDeliveryOutcome {
  switch (result.status) {
    case "acked":
      return {
        outcome: "delivered",
        delivery: "channel",
        ack: result.ack,
        ...(result.startedTurn === undefined
          ? {}
          : { startedTurn: result.startedTurn }),
        instanceId: result.instanceId,
      };
    case "nacked":
      return {
        outcome: "nacked",
        delivery: "channel",
        code: result.code,
        instanceId: result.instanceId,
      };
    case "unconfirmed":
      return {
        outcome: "unconfirmed",
        delivery: "channel",
        reason: result.reason,
        instanceId: result.instanceId,
      };
    case "refused":
      return { outcome: "refused", reason: result.reason };
    case "rejected":
      return { outcome: "rejected", reason: result.reason };
    case "not_sent":
      // Callers handle not_sent before asking for a channel outcome.
      return { outcome: "channel_required", reason: result.reason };
    default:
      return assertNever(result);
  }
}

export interface InteractiveAbortRequest {
  readonly key: string;
  /** Abort only while this child turn is active. */
  readonly ifTurnId?: string;
}

/** Abort has no keystroke equivalent: without a channel it is refused. */
export type InteractiveAbortOutcome =
  | { readonly outcome: "aborted"; readonly instanceId: string }
  | {
      readonly outcome: "nacked";
      readonly code: NackCode;
      readonly instanceId: string;
    }
  | {
      readonly outcome: "unconfirmed";
      readonly reason: InteractiveChannelUnconfirmedReason;
      readonly instanceId?: string;
    }
  | {
      readonly outcome: "channel_required";
      readonly reason: ControlChannelUnavailableReason;
    }
  | { readonly outcome: "refused"; readonly reason: ControlChannelRefusal }
  | { readonly outcome: "rejected"; readonly reason: "invalid" };

/** Aborts the child's current turn through the channel only. */
export async function abortInteractiveTurn(
  state: InteractiveSubagentState,
  request: InteractiveAbortRequest,
  options: InteractiveDeliveryOptions = {},
): Promise<InteractiveAbortOutcome> {
  let result: ControlCommandResult;
  try {
    result = await sendControlCommand(
      state,
      {
        op: "abort",
        key: request.key,
        ...(request.ifTurnId === undefined
          ? {}
          : { ifTurnId: request.ifTurnId }),
      },
      options.client,
    );
  } catch (error) {
    debugLog("warn", "control_channel_send_error", {
      stateId: state.id,
      code: errorCode(error),
    });
    return { outcome: "unconfirmed", reason: "error" };
  }
  recordControlCommand(state, request.key, "abort", undefined, result, options);
  return abortOutcome(result);
}

function abortOutcome(result: ControlCommandResult): InteractiveAbortOutcome {
  switch (result.status) {
    case "acked":
      return { outcome: "aborted", instanceId: result.instanceId };
    case "nacked":
      return {
        outcome: "nacked",
        code: result.code,
        instanceId: result.instanceId,
      };
    case "unconfirmed":
      return {
        outcome: "unconfirmed",
        reason: result.reason,
        instanceId: result.instanceId,
      };
    case "not_sent":
      return { outcome: "channel_required", reason: result.reason };
    case "refused":
      return { outcome: "refused", reason: result.reason };
    case "rejected":
      return { outcome: "rejected", reason: "invalid" };
    default:
      return assertNever(result);
  }
}

// ── Recent channel commands (advisory) ─────────────────────────────────

/** What the send itself reported for a command that may have been written. */
export type RecentCommandSendResult =
  | "accepted"
  | "duplicate"
  | "deferred"
  | "nacked"
  | "unconfirmed";

export interface RecentControlCommand {
  readonly key: string;
  readonly op: "message" | "abort";
  readonly mode?: InteractiveInputMode;
  readonly sentAt: number;
  readonly instanceId: string;
  readonly sent: RecentCommandSendResult;
}

/** Enough to confirm the last few sends; the child ledger keeps 10 minutes. */
export const MAX_RECENT_CONTROL_COMMANDS = 8;
const recentControlCommands = new WeakMap<
  InteractiveSubagentState,
  RecentControlCommand[]
>();

function sendResultFor(
  result: ControlCommandResult,
): RecentCommandSendResult | undefined {
  switch (result.status) {
    case "acked":
      return result.ack;
    case "nacked":
    case "unconfirmed":
      return result.status;
    case "not_sent":
    case "refused":
    case "rejected":
      return undefined;
    default:
      return assertNever(result);
  }
}

/** Remembers commands whose frame reached an instance, for status checks. */
function recordControlCommand(
  state: InteractiveSubagentState,
  key: string,
  op: RecentControlCommand["op"],
  mode: InteractiveInputMode | undefined,
  result: ControlCommandResult,
  options: InteractiveDeliveryOptions,
): void {
  const sent = sendResultFor(result);
  if (sent === undefined || !("instanceId" in result)) return;
  const now = (options.now ?? Date.now)();
  const kept = (recentControlCommands.get(state) ?? []).filter(
    (entry) => entry.key !== key && now - entry.sentAt < COMMAND_LEDGER_TTL_MS,
  );
  kept.push({
    key,
    op,
    ...(mode === undefined ? {} : { mode }),
    sentAt: now,
    instanceId: result.instanceId,
    sent,
  });
  recentControlCommands.set(
    state,
    kept.slice(-Math.min(MAX_RECENT_CONTROL_COMMANDS, MAX_STATE_QUERY_KEYS)),
  );
}

/** The child's ledger forgets a key after its TTL, so this view does too. */
export function recentInteractiveControlCommands(
  state: InteractiveSubagentState,
  now: number = Date.now(),
): readonly RecentControlCommand[] {
  return (recentControlCommands.get(state) ?? []).filter(
    (entry) => now - entry.sentAt < COMMAND_LEDGER_TTL_MS,
  );
}

/**
 * The child's record of a recent command. `other_instance`: the endpoint
 * restarted since the send, so its outcome cannot be confirmed (never resend).
 * `not_checked`: the child could not be asked.
 */
export type LiveCommandOutcome =
  | CommandOutcomeSummary["state"]
  | "other_instance"
  | "not_checked";

export interface LiveCommandStatus {
  readonly key: string;
  readonly op: RecentControlCommand["op"];
  readonly mode?: InteractiveInputMode;
  readonly sentAt: number;
  readonly sent: RecentCommandSendResult;
  readonly outcome: LiveCommandOutcome;
  readonly startedTurn?: boolean;
  readonly code?: NackCode;
}

export interface InteractiveLiveSession {
  /** False during a child reload or startup; the other fields are then placeholders. */
  readonly sessionLive: boolean;
  readonly isIdle: boolean;
  readonly hasPendingMessages: boolean;
  readonly compacting: boolean;
  readonly activeTurnId: string | null;
}

/** Non-authoritative: artifacts and pane liveness remain the source of truth. */
export interface InteractiveLiveStatus {
  readonly channel: ControlChannelSnapshot;
  readonly session?: InteractiveLiveSession;
  /** Why the child could not be asked, when a query was attempted. */
  readonly unavailable?: string;
  readonly recentCommands: readonly LiveCommandStatus[];
}

/**
 * Asks the child over an existing or new channel connection only when that
 * can tell something: the channel is connected, or a recent command awaits
 * confirmation. Never falls back to the multiplexer. Undefined while the
 * owner has the channel disabled, so status output stays as it was.
 */
export async function readInteractiveLiveStatus(
  state: InteractiveSubagentState,
  options: InteractiveDeliveryOptions = {},
): Promise<InteractiveLiveStatus | undefined> {
  if (!controlChannelEnabledFor(state, options)) return undefined;
  const recent = recentInteractiveControlCommands(
    state,
    (options.now ?? Date.now)(),
  );
  const shouldAsk =
    state.status !== "cancelled" &&
    (controlChannelSnapshot(state).connected || recent.length > 0);
  if (!shouldAsk) {
    return {
      channel: controlChannelSnapshot(state),
      recentCommands: recent.map((entry) => liveCommand(entry, undefined)),
    };
  }
  const asked = await askLiveChild(
    state,
    recent.map((entry) => entry.key),
    options,
  );
  return {
    channel: controlChannelSnapshot(state),
    ...(asked.session === undefined ? {} : { session: asked.session }),
    ...(asked.unavailable === undefined
      ? {}
      : { unavailable: asked.unavailable }),
    recentCommands: recent.map((entry) => liveCommand(entry, asked.confirmed)),
  };
}

/** What the child's ledger reported, and which endpoint instance said it. */
interface ConfirmedCommands {
  readonly instanceId: string;
  readonly commands: readonly CommandOutcomeSummary[];
}

interface LiveChildAnswer {
  readonly session?: InteractiveLiveSession;
  readonly unavailable?: string;
  readonly confirmed?: ConfirmedCommands;
}

/** One state query; a failure becomes an `unavailable` reason, never a throw. */
async function askLiveChild(
  state: InteractiveSubagentState,
  keys: readonly string[],
  options: InteractiveDeliveryOptions,
): Promise<LiveChildAnswer> {
  try {
    const result = await queryControlChannelState(
      state,
      keys.length > 0 ? { keys } : {},
      options.client,
    );
    switch (result.status) {
      case "ok":
        return {
          session: {
            sessionLive: result.reply.sessionLive !== false,
            isIdle: result.reply.isIdle,
            hasPendingMessages: result.reply.hasPendingMessages,
            compacting: result.reply.compacting,
            activeTurnId: result.reply.activeTurnId,
          },
          confirmed: {
            instanceId: result.instanceId,
            commands: result.reply.commands ?? [],
          },
        };
      case "nacked":
        return { unavailable: `nack_${result.code}` };
      case "refused":
      case "unavailable":
        return { unavailable: result.reason };
      default:
        return assertNever(result);
    }
  } catch (error) {
    debugLog("warn", "control_channel_state_error", {
      stateId: state.id,
      code: errorCode(error),
    });
    return { unavailable: "error" };
  }
}

function controlChannelEnabledFor(
  state: InteractiveSubagentState,
  options: InteractiveDeliveryOptions,
): boolean {
  if (options.client?.enabled !== undefined) return options.client.enabled;
  const scope = resolveLiveSessionScope(state.sessionOwner);
  return scope ? isControlChannelEnabled(scope.pi, { cwd: scope.cwd }) : false;
}

function liveCommand(
  entry: RecentControlCommand,
  confirmed: ConfirmedCommands | undefined,
): LiveCommandStatus {
  const base = {
    key: entry.key,
    op: entry.op,
    ...(entry.mode === undefined ? {} : { mode: entry.mode }),
    sentAt: entry.sentAt,
    sent: entry.sent,
  };
  if (!confirmed) return { ...base, outcome: "not_checked" };
  if (confirmed.instanceId !== entry.instanceId) {
    return { ...base, outcome: "other_instance" };
  }
  const summary = confirmed.commands.find(
    (command) => command.key === entry.key,
  );
  if (!summary) return { ...base, outcome: "unknown" };
  switch (summary.state) {
    case "handed_off":
      return {
        ...base,
        outcome: summary.state,
        startedTurn: summary.startedTurn,
      };
    case "failed":
      return { ...base, outcome: summary.state, code: summary.code };
    case "pending":
    case "unconfirmed":
    case "unknown":
      return { ...base, outcome: summary.state };
    default:
      return assertNever(summary);
  }
}
