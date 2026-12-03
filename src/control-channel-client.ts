/**
 * Parent side of the interactive control channel.
 *
 * The child hosts one Unix-socket endpoint and advertises it in
 * `<artifactDir>/channel.json`; the parent connects as a client, proves the
 * per-child key from its parent-private key directory, and verifies the
 * child's proof before sending any command. The channel is an accelerator,
 * never an authority: bells only request the ordinary owner-scoped artifact
 * poll, which reads from persisted cursors, and pane liveness stays with the
 * multiplexer probe.
 *
 * Delivery rule for callers: a command whose result is `not_sent` wrote no
 * frame, so the caller may fall back to multiplexer input. No other result
 * permits fallback (see controlChannelFallbackAllowed).
 *
 * Deferred commands: the child answers `deferred` when a message waits behind
 * another hand-off, compaction, or a reload, and sends the final outcome
 * within MAX_DEFERRED_OUTCOME_MS. The client keeps waiting only for the
 * ordinary first-reply window (PARENT_ACK_TIMEOUT_MS from the write), then
 * returns `acked`/`deferred` so the caller stays responsive; the final
 * outcome is read later with queryControlChannelState({ keys }).
 */
import { createConnection, type Socket } from "node:net";
import { dirname } from "node:path";
import {
  clientProof,
  COMMAND_KEY_PATTERN,
  PARENT_ACK_TIMEOUT_MS,
  CONTROL_CHANNEL_PROTOCOL,
  ControlFrameDecoder,
  encodeParentFrame,
  MAX_CHANNEL_TURN_ID_LENGTH,
  negotiateVersion,
  newCorrelationId,
  newNonce,
  normalizeCommandText,
  parseChildMessage,
  POST_AUTH_MAX_FRAME_BYTES,
  PRE_AUTH_MAX_FRAME_BYTES,
  verifyServerProof,
  type AckMessage,
  type AckStatus,
  type BellMessage,
  type ByeReason,
  type ChildToParentMessage,
  type ControlCommand,
  type DeliverAs,
  type HandshakeTranscript,
  type HelloMessage,
  type NackCode,
  type NackMessage,
  type ParentToChildMessage,
  type StateReply,
  type WelcomeMessage,
} from "./control-channel-protocol";
import {
  checkOwnedSocket,
  checkPrivateDirectory,
  controlChannelPlatform,
  defaultChannelKeyDirectory,
  readChannelDescriptor,
  readChannelKey,
  type ChannelDescriptor,
} from "./control-channel-paths";
import { debugLog } from "./helpers";
import type { InteractiveSubagentState } from "./interactive-tmux";
import {
  resolveLiveSessionScope,
  type SessionOwnerToken,
} from "./session-scope";
import { isControlChannelEnabled } from "./settings";

// ── Contract ────────────────────────────────────────────────────────────

/** Why no frame was written; the caller may use today's mux behavior. */
export type ControlChannelUnavailableReason =
  | "disabled"
  | "unsupported_platform"
  | "no_key"
  | "no_descriptor"
  | "descriptor_invalid"
  | "connect_failed"
  | "auth_failed"
  | "version_mismatch"
  | "endpoint_saturated";

export interface ControlChannelTimeouts {
  readonly connectMs: number;
  readonly handshakeMs: number;
  /**
   * First-reply wait for a written keyed command. Production uses the
   * protocol's PARENT_ACK_TIMEOUT_MS, which outlasts the child's own
   * confirmation window, so a slow hand-off is answered before this expires.
   */
  readonly ackMs: number;
  /**
   * Window in which a command may connect and write frames, its first try
   * and retries to the same instance. It bounds writes, not reply waits.
   */
  readonly sendDeadlineMs: number;
  readonly stateMs: number;
  /** Bounded wait for a missing descriptor inside the launch window. */
  readonly descriptorWaitMs: number;
  readonly descriptorPollMs: number;
  /** A child younger than this may not have written its descriptor yet. */
  readonly launchWindowMs: number;
}

export const DEFAULT_CONTROL_CHANNEL_TIMEOUTS: ControlChannelTimeouts =
  Object.freeze({
    connectMs: 1_000,
    handshakeMs: 2_000,
    ackMs: PARENT_ACK_TIMEOUT_MS,
    sendDeadlineMs: 10_000,
    stateMs: 2_000,
    descriptorWaitMs: 3_000,
    descriptorPollMs: 100,
    launchWindowMs: 30_000,
  });
export const CONTROL_CHANNEL_RECONNECT_DELAYS_MS: readonly number[] =
  Object.freeze([100, 250, 500]);

/** Requests an owner-scoped artifact poll for the given states. */
export type ControlChannelPollRequester = (
  owner: SessionOwnerToken,
  stateIds: readonly string[],
) => void;

/** Injection seams; production callers pass none of these. */
export interface ControlChannelClientOptions {
  readonly platform?: NodeJS.Platform;
  readonly uid?: number | undefined;
  readonly now?: () => number;
  /** Overrides the persisted setting and kill switches. */
  readonly enabled?: boolean;
  readonly keyDirFor?: (artifactDir: string) => string | undefined;
  readonly timeouts?: Partial<ControlChannelTimeouts>;
  readonly reconnectDelaysMs?: readonly number[];
  readonly requestPoll?: ControlChannelPollRequester;
}

export type ControlChannelCommand =
  | {
      readonly op: "message";
      /** Idempotency key: the same logical command keeps the same key. */
      readonly key: string;
      readonly text: string;
      readonly deliverAs: DeliverAs;
    }
  | { readonly op: "abort"; readonly key: string; readonly ifTurnId?: string };

/**
 * Fallback rule: only `not_sent` permits multiplexer input. `refused` and
 * `rejected` wrote nothing but must not fall back (the state is closing,
 * cancelled, or not live, or the input cannot be framed); every other status
 * may have reached the child.
 */
export type ControlCommandResult =
  /** No frame was written; mux fallback is allowed. */
  | {
      readonly status: "not_sent";
      readonly reason: ControlChannelUnavailableReason;
    }
  /** Nothing was written, and the state must not receive mux input either. */
  | { readonly status: "refused"; readonly reason: ControlChannelRefusal }
  /** The text cannot be framed; nothing was written and no fallback helps. */
  | {
      readonly status: "rejected";
      readonly reason: "empty" | "too_large" | "invalid";
    }
  | {
      readonly status: "acked";
      /**
       * `deferred`: the child queued the message (behind another hand-off,
       * compaction, or a reload) and no final outcome arrived within the
       * first-reply window. Not a failure; query the key for the outcome.
       */
      readonly ack: Exclude<AckStatus, "unconfirmed">;
      readonly startedTurn?: boolean;
      readonly instanceId: string;
      readonly latencyMs: number;
    }
  /** Definitive refusal; `applied` is always false. */
  | {
      readonly status: "nacked";
      readonly code: NackCode;
      readonly instanceId: string;
    }
  /**
   * A frame was written but the outcome is unknown. Never fall back or
   * resend. `child_unconfirmed`: the child handed the text to Pi but did not
   * observe it in time, so it may or may not run.
   */
  | {
      readonly status: "unconfirmed";
      readonly reason:
        | "timeout"
        | "disconnected"
        | "instance_changed"
        | "child_unconfirmed";
      readonly instanceId: string;
    };

/** Why a closing, cancelled, or non-live state gets no command at all. */
export type ControlChannelRefusal = "closed" | "cancelled" | "not_live";

/** The only result that permits the caller's multiplexer fallback. */
export function controlChannelFallbackAllowed(
  result: ControlCommandResult,
): boolean {
  return result.status === "not_sent";
}

export type ControlStateResult =
  | { readonly status: "refused"; readonly reason: ControlChannelRefusal }
  /** Defensive: current endpoints answer state queries even while unbound. */
  | {
      readonly status: "nacked";
      readonly code: NackCode;
      readonly instanceId: string;
    }
  /**
   * `reply.sessionLive === false` (a reload or startup window) means only
   * `commands` and `eventsSize` are current; the session fields are
   * placeholders.
   */
  | {
      readonly status: "ok";
      readonly reply: StateReply;
      readonly instanceId: string;
    }
  | {
      readonly status: "unavailable";
      readonly reason:
        | ControlChannelUnavailableReason
        | "invalid_query"
        | "timeout"
        | "disconnected";
    };

/** Non-authoritative diagnostics for status surfaces. */
export interface ControlChannelSnapshot {
  readonly connected: boolean;
  readonly instanceId?: string;
  readonly lastFailure?: ControlChannelUnavailableReason;
}

interface ResolvedOptions {
  readonly platform: NodeJS.Platform;
  readonly uid: number | undefined;
  readonly now: () => number;
  readonly enabled: boolean | undefined;
  readonly keyDirFor: (artifactDir: string) => string | undefined;
  readonly timeouts: ControlChannelTimeouts;
  readonly reconnectDelaysMs: readonly number[];
  readonly requestPoll: ControlChannelPollRequester | undefined;
}

let defaultPollRequester: ControlChannelPollRequester | undefined;

/** Session handlers install the poller here; the client never imports it. */
export function setControlChannelPollRequester(
  requester: ControlChannelPollRequester | undefined,
): void {
  defaultPollRequester = requester;
}

/** Parent-private key directory for an artifact, or undefined off-layout. */
export function controlChannelKeyDirectory(
  artifactDir: string,
): string | undefined {
  const result = defaultChannelKeyDirectory(artifactDir);
  return result.ok ? result.dir : undefined;
}

function resolveOptions(options: ControlChannelClientOptions): ResolvedOptions {
  return {
    platform: options.platform ?? process.platform,
    uid: "uid" in options ? options.uid : process.getuid?.(),
    now: options.now ?? Date.now,
    enabled: options.enabled,
    keyDirFor: options.keyDirFor ?? controlChannelKeyDirectory,
    timeouts: { ...DEFAULT_CONTROL_CHANNEL_TIMEOUTS, ...options.timeouts },
    reconnectDelaysMs:
      options.reconnectDelaysMs ?? CONTROL_CHANNEL_RECONNECT_DELAYS_MS,
    requestPoll: options.requestPoll ?? defaultPollRequester,
  };
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, ms).unref?.();
  });
}

// ── Connection ──────────────────────────────────────────────────────────

export interface ControlChannelTarget {
  readonly childId: string;
  readonly artifactDir: string;
  readonly keyDir: string;
  readonly uid: number;
}

export type ConnectResult =
  | { readonly ok: true; readonly connection: ControlChannelConnection }
  | { readonly ok: false; readonly reason: ControlChannelUnavailableReason };

export interface ConnectHooks {
  readonly connectTimeoutMs?: number;
  readonly handshakeTimeoutMs?: number;
  onBell?(bell: BellMessage): void;
  /** Called once when an authenticated connection closes for any reason. */
  onClose?(connection: ControlChannelConnection): void;
}

type Reply =
  | {
      readonly kind: "ack";
      readonly ack: AckMessage;
      readonly deferred: boolean;
    }
  | { readonly kind: "nack"; readonly nack: NackMessage }
  | { readonly kind: "state"; readonly state: StateReply }
  | { readonly kind: "pong" }
  | { readonly kind: "closed" }
  | { readonly kind: "timeout"; readonly deferred: boolean };

export type RequestOutcome =
  | {
      readonly written: false;
      readonly reason: "closed" | "invalid" | "too_large";
    }
  | { readonly written: true; readonly reply: Promise<Reply> };

interface PendingReply {
  readonly resolve: (reply: Reply) => void;
  deferred: boolean;
  timer: ReturnType<typeof setTimeout> | undefined;
}

type HandshakePhase =
  | { readonly kind: "hello" }
  | {
      readonly kind: "welcome";
      readonly transcript: HandshakeTranscript;
    };

type HandshakeStep =
  | { readonly kind: "continue"; readonly phase: HandshakePhase }
  | { readonly kind: "done"; readonly result: ConnectResult };

interface PendingHandshake {
  phase: HandshakePhase;
  readonly descriptor: ChannelDescriptor;
  readonly target: ControlChannelTarget;
  readonly key: Buffer;
  readonly resolve: (result: ConnectResult) => void;
  connected: boolean;
  readonly timers: readonly ReturnType<typeof setTimeout>[];
}

/**
 * One authenticated client connection. The socket keeps the process alive
 * only during the handshake and while replies are outstanding.
 */
export class ControlChannelConnection {
  readonly #socket: Socket;
  readonly #decoder = new ControlFrameDecoder(PRE_AUTH_MAX_FRAME_BYTES);
  readonly #pending = new Map<string, PendingReply>();
  readonly #hooks: ConnectHooks;
  #peerMaxFrame = PRE_AUTH_MAX_FRAME_BYTES;
  #open = false;
  #closed = false;
  #instanceId = "";
  #eventsSize = 0;
  #referenced = true;
  #pendingHandshake: PendingHandshake | undefined;

  private constructor(socket: Socket, hooks: ConnectHooks) {
    this.#socket = socket;
    this.#hooks = hooks;
  }

  get instanceId(): string {
    return this.#instanceId;
  }

  /** Child artifact size when the connection opened; a hint, not a cursor. */
  get welcomeEventsSize(): number {
    return this.#eventsSize;
  }

  get isOpen(): boolean {
    return this.#open && !this.#closed;
  }

  get outstanding(): number {
    return this.#pending.size;
  }

  /** Whether the socket currently holds the event loop open. */
  get referenced(): boolean {
    return this.#referenced;
  }

  static connect(
    descriptor: ChannelDescriptor,
    target: ControlChannelTarget,
    key: Buffer,
    hooks: ConnectHooks = {},
  ): Promise<ConnectResult> {
    return new Promise((resolve) => {
      let socket: Socket;
      try {
        socket = createConnection({ path: descriptor.socketPath });
      } catch (error) {
        debugLog("warn", "control_channel_connect_error", {
          stateId: target.childId,
          error: error instanceof Error ? error.message : String(error),
        });
        resolve(failure("connect_failed"));
        return;
      }
      const connection = new ControlChannelConnection(socket, hooks);
      connection.#handshake(descriptor, target, key, resolve);
    });
  }

  #handshake(
    descriptor: ChannelDescriptor,
    target: ControlChannelTarget,
    key: Buffer,
    resolve: (result: ConnectResult) => void,
  ): void {
    const socket = this.#socket;
    const connectMs = this.#hooks.connectTimeoutMs ?? 1_000;
    const handshakeMs = this.#hooks.handshakeTimeoutMs ?? 2_000;
    const handshake: PendingHandshake = {
      phase: { kind: "hello" },
      descriptor,
      target,
      key,
      resolve,
      connected: false,
      timers: [
        setTimeout(() => this.#failHandshake(), connectMs + handshakeMs),
        setTimeout(() => {
          if (!handshake.connected) this.#failHandshake();
        }, connectMs),
      ],
    };
    for (const timer of handshake.timers) timer.unref?.();
    this.#pendingHandshake = handshake;
    socket.once("connect", () => {
      handshake.connected = true;
    });
    socket.on("error", () => {
      /* reported through close; errors never escape into the parent */
    });
    socket.once("close", () => {
      this.#failHandshake();
      this.#onClosed();
    });
    socket.on("data", (chunk: Buffer) => this.#onData(chunk));
  }

  /**
   * Frames after a failed handshake or a close are dropped, including the
   * rest of the chunk that carried the failure.
   */
  #onData(chunk: Buffer): void {
    for (const message of this.#decode(chunk)) {
      const handshake = this.#pendingHandshake;
      if (handshake) {
        const step = this.#handshakeStep(handshake, message);
        if (step.kind === "continue") handshake.phase = step.phase;
        else this.#finishHandshake(step.result);
      } else if (this.isOpen) {
        this.#onMessage(message);
      } else {
        return;
      }
    }
  }

  #failHandshake(): void {
    this.#finishHandshake(failure("connect_failed"));
  }

  #finishHandshake(result: ConnectResult): void {
    const handshake = this.#pendingHandshake;
    if (!handshake) return;
    this.#pendingHandshake = undefined;
    for (const timer of handshake.timers) clearTimeout(timer);
    // Flush any bye this step wrote before the socket goes away.
    if (!result.ok) this.#endGracefully();
    handshake.resolve(result);
  }

  #handshakeStep(
    handshake: PendingHandshake,
    message: ChildToParentMessage,
  ): HandshakeStep {
    const { phase, descriptor, target, key } = handshake;
    if (message.type === "bye") {
      return { kind: "done", result: failure(byeFailure(message.reason)) };
    }
    if (phase.kind === "hello" && message.type === "hello") {
      return this.#answerHello(message, descriptor, target, key);
    }
    if (phase.kind === "welcome" && message.type === "welcome") {
      return { kind: "done", result: this.#acceptWelcome(message, phase, key) };
    }
    return { kind: "done", result: failure("auth_failed") };
  }

  #answerHello(
    hello: HelloMessage,
    descriptor: ChannelDescriptor,
    target: ControlChannelTarget,
    key: Buffer,
  ): HandshakeStep {
    if (
      hello.instance !== descriptor.instanceId ||
      hello.childId !== target.childId
    ) {
      return { kind: "done", result: failure("auth_failed") };
    }
    const version = negotiateVersion(CONTROL_CHANNEL_PROTOCOL, hello.v);
    if (version === undefined) {
      this.#write({ type: "bye", reason: "version_mismatch" });
      return { kind: "done", result: failure("version_mismatch") };
    }
    const transcript: HandshakeTranscript = {
      instance: hello.instance,
      childId: hello.childId,
      childNonce: hello.nonce,
      parentNonce: newNonce(),
      version,
    };
    this.#write({
      type: "auth",
      v: version,
      nonce: transcript.parentNonce,
      mac: clientProof(key, transcript),
    });
    return { kind: "continue", phase: { kind: "welcome", transcript } };
  }

  #acceptWelcome(
    welcome: WelcomeMessage,
    phase: Extract<HandshakePhase, { kind: "welcome" }>,
    key: Buffer,
  ): ConnectResult {
    if (
      !verifyServerProof(key, phase.transcript, welcome.maxFrame, welcome.mac)
    ) {
      this.#write({ type: "bye", reason: "auth_failed" });
      return failure("auth_failed");
    }
    this.#open = true;
    this.#instanceId = phase.transcript.instance;
    this.#eventsSize = welcome.eventsSize;
    this.#peerMaxFrame = welcome.maxFrame;
    this.#decoder.setMaxFrameBytes(POST_AUTH_MAX_FRAME_BYTES);
    this.#updateRef();
    return { ok: true, connection: this };
  }

  #decode(chunk: Buffer): ChildToParentMessage[] {
    const result = this.#decoder.push(chunk);
    const messages: ChildToParentMessage[] = [];
    for (const frame of result.frames) {
      if (frame.kind === "malformed") {
        debugLog("warn", "control_channel_frame_rejected", {
          reason: frame.reason,
        });
        continue;
      }
      const parsed = parseChildMessage(frame.value);
      if (parsed.kind === "message") messages.push(parsed.message);
      else if (parsed.kind === "invalid") {
        debugLog("warn", "control_channel_frame_rejected", {
          reason: parsed.code,
        });
      }
    }
    if (result.close) {
      debugLog("warn", "control_channel_frame_rejected", {
        reason: result.close,
      });
      this.#write({ type: "bye", reason: result.close });
      this.#endGracefully();
    }
    return messages;
  }

  #onMessage(message: ChildToParentMessage): void {
    switch (message.type) {
      case "ack":
        this.#settleAck(message);
        return;
      case "nack":
        this.#settle(message.id, { kind: "nack", nack: message });
        return;
      case "state":
        this.#settle(message.id, { kind: "state", state: message });
        return;
      case "pong":
        this.#settle(message.id, { kind: "pong" });
        return;
      case "bell":
        // A bell racing a close is dropped; the close requests its own catch-up.
        if (this.isOpen) this.#hooks.onBell?.(message);
        return;
      case "bye":
        this.#destroy();
        return;
      case "hello":
      case "welcome":
        debugLog("warn", "control_channel_frame_rejected", {
          reason: "unexpected_handshake",
        });
        return;
      default:
        assertUnreachable(message);
    }
  }

  #settleAck(ack: AckMessage): void {
    if (ack.status !== "deferred") {
      const pending = this.#pending.get(ack.id);
      this.#settle(ack.id, {
        kind: "ack",
        ack,
        deferred: pending?.deferred ?? false,
      });
      return;
    }
    const pending = this.#pending.get(ack.id);
    if (pending) pending.deferred = true;
  }

  #settle(id: string, reply: Reply): void {
    const pending = this.#pending.get(id);
    if (!pending) return;
    this.#pending.delete(id);
    clearTimeout(pending.timer);
    this.#updateRef();
    pending.resolve(reply);
  }

  /**
   * Writes `message` and waits for its correlated reply. `written: false`
   * means no byte of this frame reached the socket.
   */
  request(
    message: Extract<ParentToChildMessage, { id: string }>,
    timeoutMs: number,
  ): RequestOutcome {
    if (!this.isOpen) return { written: false, reason: "closed" };
    const encoded = encodeParentFrame(message, this.#peerMaxFrame);
    if (!encoded.ok) return { written: false, reason: encoded.reason };
    const { promise, resolve } = Promise.withResolvers<Reply>();
    const pending: PendingReply = {
      resolve,
      deferred: false,
      timer: undefined,
    };
    pending.timer = setTimeout(() => {
      this.#settle(message.id, { kind: "timeout", deferred: pending.deferred });
    }, timeoutMs);
    pending.timer.unref?.();
    this.#pending.set(message.id, pending);
    this.#updateRef();
    this.#socket.write(encoded.bytes);
    return { written: true, reply: promise };
  }

  /** Graceful close: tell the child, then release every waiter. */
  close(reason: ByeReason = "shutdown"): void {
    if (this.#closed) return;
    this.#write({ type: "bye", reason });
    this.#endGracefully();
  }

  /** Ends after queued writes flush; a peer that never closes is destroyed. */
  #endGracefully(): void {
    this.#socket.end();
    setTimeout(() => this.#socket.destroy(), 1_000).unref?.();
    this.#onClosed();
  }

  #write(message: ParentToChildMessage): void {
    if (this.#closed || this.#socket.destroyed) return;
    const encoded = encodeParentFrame(message, PRE_AUTH_MAX_FRAME_BYTES);
    if (encoded.ok) this.#socket.write(encoded.bytes);
  }

  #destroy(): void {
    this.#socket.destroy();
    this.#onClosed();
  }

  #onClosed(): void {
    if (this.#closed) return;
    this.#closed = true;
    const wasOpen = this.#open;
    for (const [id, pending] of [...this.#pending]) {
      this.#pending.delete(id);
      clearTimeout(pending.timer);
      pending.resolve({ kind: "closed" });
    }
    this.#socket.unref();
    this.#referenced = false;
    if (wasOpen) this.#hooks.onClose?.(this);
  }

  /** Referenced during the handshake and while replies are outstanding. */
  #updateRef(): void {
    if (this.#closed) return;
    const wanted = !this.#open || this.#pending.size > 0;
    if (wanted === this.#referenced) return;
    if (wanted) this.#socket.ref();
    else this.#socket.unref();
    this.#referenced = wanted;
  }
}

function failure(reason: ControlChannelUnavailableReason): ConnectResult {
  return { ok: false, reason };
}

function byeFailure(reason: ByeReason): ControlChannelUnavailableReason {
  switch (reason) {
    case "saturated":
      return "endpoint_saturated";
    case "version_mismatch":
      return "version_mismatch";
    case "auth_failed":
      return "auth_failed";
    default:
      return "connect_failed";
  }
}

function assertUnreachable(value: never): void {
  debugLog("warn", "control_channel_frame_rejected", {
    reason: `unhandled_${String((value as { type?: unknown }).type)}`,
  });
}

// ── Target discovery ────────────────────────────────────────────────────

type Discovery =
  | {
      readonly ok: true;
      readonly descriptor: ChannelDescriptor;
      readonly target: ControlChannelTarget;
      readonly key: Buffer;
    }
  | { readonly ok: false; readonly reason: ControlChannelUnavailableReason };

/**
 * Key first: without a parent key the parent never issued a channel, so the
 * descriptor is not consulted. The descriptor must name this child, and its
 * socket must be ours inside a private directory.
 */
export function discoverControlChannel(
  childId: string,
  artifactDir: string,
  keyDir: string,
  uid: number,
): Discovery {
  const key = readChannelKey(keyDir, artifactDir, uid);
  if (!key.ok) return { ok: false, reason: "no_key" };
  const read = readChannelDescriptor(artifactDir, uid);
  if (!read.ok) {
    return {
      ok: false,
      reason:
        read.reason === "missing" ? "no_descriptor" : "descriptor_invalid",
    };
  }
  const descriptor = read.descriptor;
  if (descriptor.childId !== childId) {
    return { ok: false, reason: "descriptor_invalid" };
  }
  if (
    negotiateVersion(CONTROL_CHANNEL_PROTOCOL, descriptor.protocol) ===
    undefined
  ) {
    return { ok: false, reason: "version_mismatch" };
  }
  if (checkPrivateDirectory(dirname(descriptor.socketPath), uid)) {
    return { ok: false, reason: "descriptor_invalid" };
  }
  const socket = checkOwnedSocket(descriptor.socketPath, uid);
  if (!socket.ok) {
    return {
      ok: false,
      reason:
        socket.reason === "missing" ? "connect_failed" : "descriptor_invalid",
    };
  }
  return {
    ok: true,
    descriptor,
    key: key.key,
    target: { childId, artifactDir, keyDir, uid },
  };
}

// ── Registry ────────────────────────────────────────────────────────────

interface ChannelEntry {
  readonly state: InteractiveSubagentState;
  connection: ControlChannelConnection | undefined;
  connecting: Promise<ConnectResult> | undefined;
  lastFailure: ControlChannelUnavailableReason | undefined;
  failures: number;
  nextAttemptAt: number;
  closed: boolean;
}

const entries = new Map<InteractiveSubagentState, ChannelEntry>();
const MAX_BACKOFF_MS = 5 * 60 * 1000;
const MAINTENANCE_INTERVAL_MS = 5_000;

function entryFor(state: InteractiveSubagentState): ChannelEntry {
  let entry = entries.get(state);
  if (!entry) {
    entry = {
      state,
      connection: undefined,
      connecting: undefined,
      lastFailure: undefined,
      failures: 0,
      nextAttemptAt: 0,
      closed: false,
    };
    entries.set(state, entry);
  }
  return entry;
}

function sameOwner(
  left: SessionOwnerToken | undefined,
  right: SessionOwnerToken,
): boolean {
  return left?.id === right.id && left.generation === right.generation;
}

/** True only while the exact state object is registered to a live owner. */
function isRegisteredLive(state: InteractiveSubagentState): boolean {
  const scope = resolveLiveSessionScope(state.sessionOwner);
  return scope?.interactiveStates.get(state.id) === state;
}

function isLiveState(entry: ChannelEntry): boolean {
  return isRegisteredLive(entry.state);
}

function requestCatchUp(
  entry: ChannelEntry,
  options: ResolvedOptions,
  eventsSize: number | undefined,
): void {
  const owner = entry.state.sessionOwner;
  if (!owner || !options.requestPoll || !isLiveState(entry)) return;
  // A size hint can only skip a poll, never move a cursor.
  if (
    eventsSize !== undefined &&
    eventsSize <= (entry.state.eventByteCursor ?? 0)
  ) {
    return;
  }
  debugLog("info", "control_channel_bell_poll", { stateId: entry.state.id });
  options.requestPoll(owner, [entry.state.id]);
}

function isTerminal(state: InteractiveSubagentState): boolean {
  return state.status === "exited" || state.status === "cancelled";
}

/** Logged once per change of reason; never keys, nonces, or MACs. */
function logConnectFailure(
  state: InteractiveSubagentState,
  reason: ControlChannelUnavailableReason,
): void {
  switch (reason) {
    case "auth_failed":
      debugLog("warn", "control_channel_auth_failed", { stateId: state.id });
      return;
    case "version_mismatch":
      debugLog("warn", "control_channel_version_mismatch", {
        stateId: state.id,
      });
      return;
    default:
      debugLog("info", "control_channel_connect_failed", {
        stateId: state.id,
        code: reason,
      });
  }
}

function scheduleRetry(
  entry: ChannelEntry,
  reason: ControlChannelUnavailableReason,
  options: ResolvedOptions,
): void {
  if (entry.lastFailure !== reason) logConnectFailure(entry.state, reason);
  entry.lastFailure = reason;
  entry.failures++;
  const now = options.now();
  switch (reason) {
    case "unsupported_platform":
      entry.nextAttemptAt = Number.POSITIVE_INFINITY;
      return;
    case "endpoint_saturated":
      entry.nextAttemptAt = now;
      return;
    case "no_descriptor":
    case "connect_failed":
      // A live child is rechecked every pass (an older child never writes a
      // descriptor); an exited one is unlikely to come back, so back off.
      entry.nextAttemptAt = isTerminal(entry.state)
        ? now + backoff(entry.failures)
        : now;
      return;
    default:
      entry.nextAttemptAt = now + backoff(entry.failures);
  }
}

function backoff(failures: number): number {
  const exponent = Math.min(Math.max(failures - 1, 0), 16);
  return Math.min(MAINTENANCE_INTERVAL_MS * 2 ** exponent, MAX_BACKOFF_MS);
}

function availability(
  entry: ChannelEntry,
  options: ResolvedOptions,
):
  | { readonly ok: true; readonly uid: number; readonly keyDir: string }
  | { readonly ok: false; readonly reason: ControlChannelUnavailableReason } {
  const platform = controlChannelPlatform(options.platform, options.uid);
  if (!platform.supported) return { ok: false, reason: platform.reason };
  if (!isEnabled(entry, options)) return { ok: false, reason: "disabled" };
  const keyDir = options.keyDirFor(entry.state.artifactDir);
  if (keyDir === undefined) return { ok: false, reason: "no_key" };
  return { ok: true, uid: platform.uid, keyDir };
}

/**
 * Without a live owner the flag and persisted settings cannot be read, so the
 * kill switches cannot be honored; such a state never uses the channel.
 */
function isEnabled(entry: ChannelEntry, options: ResolvedOptions): boolean {
  if (options.enabled !== undefined) return options.enabled;
  const scope = resolveLiveSessionScope(entry.state.sessionOwner);
  return scope ? isControlChannelEnabled(scope.pi, { cwd: scope.cwd }) : false;
}

/** One connection attempt; concurrent callers share it. */
function connectEntry(
  entry: ChannelEntry,
  options: ResolvedOptions,
): Promise<ConnectResult> {
  if (entry.connection?.isOpen) {
    return Promise.resolve({ ok: true, connection: entry.connection });
  }
  entry.connecting ??= attemptConnect(entry, options).finally(() => {
    entry.connecting = undefined;
  });
  return entry.connecting;
}

async function attemptConnect(
  entry: ChannelEntry,
  options: ResolvedOptions,
): Promise<ConnectResult> {
  const available = availability(entry, options);
  if (!available.ok) {
    if (available.reason !== "disabled") {
      scheduleRetry(entry, available.reason, options);
    }
    return available;
  }
  const found = discoverControlChannel(
    entry.state.id,
    entry.state.artifactDir,
    available.keyDir,
    available.uid,
  );
  if (!found.ok) {
    scheduleRetry(entry, found.reason, options);
    return found;
  }
  const result = await ControlChannelConnection.connect(
    found.descriptor,
    found.target,
    found.key,
    {
      connectTimeoutMs: options.timeouts.connectMs,
      handshakeTimeoutMs: options.timeouts.handshakeMs,
      onBell: (bell) => requestCatchUp(entry, options, bell.eventsSize),
      onClose: (connection) => onConnectionClosed(entry, connection, options),
    },
  );
  if (!result.ok) {
    scheduleRetry(entry, result.reason, options);
    return result;
  }
  const connection = result.connection;
  if (entry.closed) {
    connection.close();
    return failure("disabled");
  }
  if (!connection.isOpen) {
    // Closed between the welcome and this continuation; its catch-up ran.
    scheduleRetry(entry, "connect_failed", options);
    return failure("connect_failed");
  }
  entry.connection = connection;
  entry.lastFailure = undefined;
  entry.failures = 0;
  entry.nextAttemptAt = 0;
  debugLog("info", "control_channel_connected", { stateId: entry.state.id });
  requestCatchUp(entry, options, connection.welcomeEventsSize);
  return result;
}

function onConnectionClosed(
  entry: ChannelEntry,
  connection: ControlChannelConnection,
  options: ResolvedOptions,
): void {
  if (entry.connection === connection) entry.connection = undefined;
  else if (entry.connection !== undefined) return;
  if (entry.closed) return;
  // The child may have appended before it went away; drain once.
  requestCatchUp(entry, options, undefined);
}

function inLaunchWindow(
  state: InteractiveSubagentState,
  options: ResolvedOptions,
): boolean {
  return options.now() - state.startedAt < options.timeouts.launchWindowMs;
}

/**
 * Connection for a command. A cached `no_descriptor` outside the launch
 * window answers at once (older children never write a descriptor); inside
 * the window a bounded wait covers a child that is still starting.
 */
async function connectionForCommand(
  entry: ChannelEntry,
  options: ResolvedOptions,
  deadline: number,
): Promise<ConnectResult> {
  if (entry.connection?.isOpen) {
    return { ok: true, connection: entry.connection };
  }
  const launching = inLaunchWindow(entry.state, options);
  if (entry.lastFailure === "no_descriptor" && !launching) {
    const available = availability(entry, options);
    return available.ok ? failure("no_descriptor") : available;
  }
  let result = await beforeDeadline(
    connectEntry(entry, options),
    deadline,
    options,
  );
  if (result.ok || result.reason !== "no_descriptor" || !launching) {
    return result;
  }
  const waitUntil = Math.min(
    options.now() + options.timeouts.descriptorWaitMs,
    deadline,
  );
  while (!result.ok && result.reason === "no_descriptor") {
    if (entry.closed || options.now() >= waitUntil) return result;
    await delay(options.timeouts.descriptorPollMs);
    result = await beforeDeadline(
      connectEntry(entry, options),
      deadline,
      options,
    );
  }
  return result;
}

/**
 * Connect plus handshake never outlive the command's deadline. The attempt
 * itself keeps running, so a late success still serves the next command.
 */
function beforeDeadline(
  attempt: Promise<ConnectResult>,
  deadline: number,
  options: ResolvedOptions,
): Promise<ConnectResult> {
  const remaining = deadline - options.now();
  if (remaining <= 0) return Promise.resolve(failure("connect_failed"));
  let timer: ReturnType<typeof setTimeout> | undefined;
  const expired = new Promise<ConnectResult>((resolve) => {
    timer = setTimeout(() => resolve(failure("connect_failed")), remaining);
    timer.unref?.();
  });
  return Promise.race([attempt, expired]).finally(() => clearTimeout(timer));
}

// ── Public API ──────────────────────────────────────────────────────────

/** Checked before any entry exists, so a refused state never connects. */
function refusal(
  state: InteractiveSubagentState,
): ControlChannelRefusal | undefined {
  if (state.status === "cancelled") return "cancelled";
  if (!isRegisteredLive(state)) return "not_live";
  return undefined;
}

/**
 * Sends one logical command, retrying the same key only against the
 * instance that first received a frame. See the module comment for the
 * fallback rule.
 */
export async function sendControlCommand(
  state: InteractiveSubagentState,
  command: ControlChannelCommand,
  clientOptions: ControlChannelClientOptions = {},
): Promise<ControlCommandResult> {
  const options = resolveOptions(clientOptions);
  const refused = refusal(state);
  if (refused) return { status: "refused", reason: refused };
  if (!isValidCommand(command))
    return { status: "rejected", reason: "invalid" };
  let text: string | undefined;
  if (command.op === "message") {
    const normalized = normalizeCommandText(command.text);
    if (!normalized.ok)
      return { status: "rejected", reason: normalized.reason };
    text = normalized.text;
  }
  const entry = entryFor(state);
  const started = options.now();
  const deadline = started + options.timeouts.sendDeadlineMs;
  const result = await sendWithRetries(entry, command, text, options, deadline);
  logCommand(state, command.op, result, options.now() - started);
  return result;
}

function isValidCommand(command: ControlChannelCommand): boolean {
  if (!COMMAND_KEY_PATTERN.test(command.key)) return false;
  if (command.op === "message") {
    return command.deliverAs === "steer" || command.deliverAs === "followUp";
  }
  return (
    command.ifTurnId === undefined ||
    (command.ifTurnId.length > 0 &&
      command.ifTurnId.length <= MAX_CHANNEL_TURN_ID_LENGTH &&
      command.ifTurnId.isWellFormed())
  );
}

interface SendProgress {
  /** Instance that received the first written frame for this key. */
  instanceId: string | undefined;
  readonly started: number;
}

async function sendWithRetries(
  entry: ChannelEntry,
  command: ControlChannelCommand,
  text: string | undefined,
  options: ResolvedOptions,
  deadline: number,
): Promise<ControlCommandResult> {
  const progress: SendProgress = {
    instanceId: undefined,
    started: options.now(),
  };
  for (let reconnects = 0; ; reconnects++) {
    const result = await sendOnce(
      entry,
      command,
      text,
      options,
      deadline,
      progress,
    );
    if (result) return result;
    const wait = options.reconnectDelaysMs[reconnects];
    const instanceId = progress.instanceId;
    if (wait === undefined || options.now() + wait >= deadline) {
      return instanceId === undefined
        ? { status: "not_sent", reason: "connect_failed" }
        : { status: "unconfirmed", reason: "disconnected", instanceId };
    }
    await delay(wait);
  }
}

/** Removed or cancelled while the command was in flight: never fall back. */
function closedResult(
  entry: ChannelEntry,
  progress: SendProgress,
): ControlCommandResult | undefined {
  if (!entry.closed) return undefined;
  return progress.instanceId === undefined
    ? { status: "refused", reason: "closed" }
    : {
        status: "unconfirmed",
        reason: "disconnected",
        instanceId: progress.instanceId,
      };
}

/** One write and wait; undefined means reconnect and retry the same key. */
async function sendOnce(
  entry: ChannelEntry,
  command: ControlChannelCommand,
  text: string | undefined,
  options: ResolvedOptions,
  deadline: number,
  progress: SendProgress,
): Promise<ControlCommandResult | undefined> {
  const closed = closedResult(entry, progress);
  if (closed) return closed;
  const connected = await connectionForCommand(entry, options, deadline);
  const closedWhileConnecting = closedResult(entry, progress);
  if (closedWhileConnecting) return closedWhileConnecting;
  const instanceId = progress.instanceId;
  if (!connected.ok) {
    return instanceId === undefined
      ? { status: "not_sent", reason: connected.reason }
      : undefined;
  }
  const connection = connected.connection;
  if (instanceId !== undefined && connection.instanceId !== instanceId) {
    // Another endpoint instance has a different ledger: a resend could
    // dispatch the command twice.
    return { status: "unconfirmed", reason: "instance_changed", instanceId };
  }
  if (options.now() >= deadline) {
    // The deadline bounds writes, not waits: no new frame once it passed.
    return instanceId === undefined
      ? { status: "not_sent", reason: "connect_failed" }
      : { status: "unconfirmed", reason: "disconnected", instanceId };
  }
  // Every written frame gets the full first-reply window, even on a retry
  // late in the deadline, so a slow child is never misreported.
  const outcome = connection.request(
    commandFrame(command, text),
    options.timeouts.ackMs,
  );
  if (!outcome.written) {
    if (outcome.reason === "closed") return undefined;
    // Encoding is deterministic, so this fails before any frame is written.
    return instanceId === undefined
      ? { status: "rejected", reason: outcome.reason }
      : { status: "unconfirmed", reason: "disconnected", instanceId };
  }
  progress.instanceId ??= connection.instanceId;
  const reply = await outcome.reply;
  return commandResult(
    reply,
    progress.instanceId,
    options.now() - progress.started,
  );
}

function commandFrame(
  command: ControlChannelCommand,
  text: string | undefined,
): ControlCommand {
  const id = newCorrelationId();
  if (command.op === "message") {
    return {
      type: "cmd",
      op: "message",
      id,
      key: command.key,
      text: text ?? command.text,
      deliverAs: command.deliverAs,
    };
  }
  return {
    type: "cmd",
    op: "abort",
    id,
    key: command.key,
    ...(command.ifTurnId === undefined ? {} : { ifTurnId: command.ifTurnId }),
  };
}

/** Undefined means the connection closed first: retry the same key. */
function commandResult(
  reply: Reply,
  instanceId: string,
  latencyMs: number,
): ControlCommandResult | undefined {
  switch (reply.kind) {
    case "ack":
      if (reply.ack.status === "unconfirmed") {
        return {
          status: "unconfirmed",
          reason: "child_unconfirmed",
          instanceId,
        };
      }
      return {
        status: "acked",
        ack: reply.ack.status,
        ...(reply.ack.startedTurn === undefined
          ? {}
          : { startedTurn: reply.ack.startedTurn }),
        instanceId,
        latencyMs,
      };
    case "nack":
      return { status: "nacked", code: reply.nack.code, instanceId };
    case "timeout":
      return reply.deferred
        ? { status: "acked", ack: "deferred", instanceId, latencyMs }
        : { status: "unconfirmed", reason: "timeout", instanceId };
    case "closed":
      return undefined;
    case "state":
    case "pong":
      return { status: "unconfirmed", reason: "timeout", instanceId };
    default:
      return assertNeverReply(reply);
  }
}

function assertNeverReply(reply: never): never {
  throw new Error(`Unhandled control channel reply: ${JSON.stringify(reply)}`);
}

function logCommand(
  state: InteractiveSubagentState,
  op: ControlChannelCommand["op"],
  result: ControlCommandResult,
  latencyMs: number,
): void {
  if (result.status === "not_sent") {
    debugLog("info", "control_channel_fallback", {
      stateId: state.id,
      reason: result.reason,
    });
    return;
  }
  debugLog("info", "control_channel_command", {
    stateId: state.id,
    op,
    outcome:
      result.status === "acked"
        ? result.ack
        : result.status === "nacked"
          ? `nack_${result.code}`
          : result.status === "unconfirmed"
            ? `unconfirmed_${result.reason}`
            : result.status,
    latencyMs,
  });
}

/**
 * Asks the child for its live state and, optionally, the recorded outcome of
 * earlier command keys. Read-only, so it retries once after a disconnect.
 */
export async function queryControlChannelState(
  state: InteractiveSubagentState,
  query: { readonly keys?: readonly string[] } = {},
  clientOptions: ControlChannelClientOptions = {},
): Promise<ControlStateResult> {
  const options = resolveOptions(clientOptions);
  const refused = refusal(state);
  if (refused) return { status: "refused", reason: refused };
  const entry = entryFor(state);
  for (let attempt = 0; attempt < 2; attempt++) {
    const connected = await connectionForCommand(
      entry,
      options,
      options.now() + options.timeouts.stateMs,
    );
    if (entry.closed) return { status: "refused", reason: "closed" };
    if (!connected.ok) {
      return { status: "unavailable", reason: connected.reason };
    }
    const outcome = connected.connection.request(
      {
        type: "cmd",
        op: "state",
        id: newCorrelationId(),
        ...(query.keys === undefined ? {} : { keys: [...query.keys] }),
      },
      options.timeouts.stateMs,
    );
    if (!outcome.written) {
      if (outcome.reason === "closed") continue;
      return { status: "unavailable", reason: "invalid_query" };
    }
    const result = stateResult(
      await outcome.reply,
      connected.connection.instanceId,
    );
    if (result) return result;
  }
  return { status: "unavailable", reason: "disconnected" };
}

/** Undefined for a connection that closed first: the query may retry. */
function stateResult(
  reply: Reply,
  instanceId: string,
): ControlStateResult | undefined {
  switch (reply.kind) {
    case "state":
      return { status: "ok", reply: reply.state, instanceId };
    case "nack":
      return { status: "nacked", code: reply.nack.code, instanceId };
    case "closed":
      return undefined;
    case "ack":
    case "pong":
    case "timeout":
      return { status: "unavailable", reason: "timeout" };
    default:
      return assertNeverReply(reply);
  }
}

export function controlChannelSnapshot(
  state: InteractiveSubagentState,
): ControlChannelSnapshot {
  const entry = entries.get(state);
  const connection = entry?.connection;
  return {
    connected: connection?.isOpen ?? false,
    ...(connection?.isOpen ? { instanceId: connection.instanceId } : {}),
    ...(entry?.lastFailure ? { lastFailure: entry.lastFailure } : {}),
  };
}

/**
 * Opens channels for an owner's live states and closes channels for states
 * that left the registry, were cancelled, or after the setting turned off.
 * Fire-and-forget from the 5 s interval; the promise is for tests.
 */
export async function maintainControlChannels(
  owner: SessionOwnerToken,
  clientOptions: ControlChannelClientOptions = {},
): Promise<void> {
  const options = resolveOptions(clientOptions);
  const scope = resolveLiveSessionScope(owner);
  for (const entry of [...entries.values()]) {
    if (sameOwner(entry.state.sessionOwner, owner) && !isLiveState(entry)) {
      closeEntry(entry);
    }
  }
  if (!scope) return;
  const enabled =
    options.enabled ?? isControlChannelEnabled(scope.pi, { cwd: scope.cwd });
  if (!enabled) {
    closeControlChannelsForOwner(owner);
    return;
  }
  const attempts: Promise<ConnectResult>[] = [];
  const now = options.now();
  for (const state of scope.interactiveStates.values()) {
    if (state.status === "cancelled") {
      closeControlChannel(state);
      continue;
    }
    const entry = entryFor(state);
    if (entry.connection?.isOpen || entry.connecting) continue;
    if (now < entry.nextAttemptAt) continue;
    attempts.push(connectEntry(entry, { ...options, enabled }));
  }
  await Promise.all(attempts);
}

function closeEntry(entry: ChannelEntry): void {
  entry.closed = true;
  entries.delete(entry.state);
  const connection = entry.connection;
  entry.connection = undefined;
  connection?.close();
}

/** Closes the state's channel; outstanding commands resolve unconfirmed. */
export function closeControlChannel(state: InteractiveSubagentState): void {
  const entry = entries.get(state);
  if (entry) closeEntry(entry);
}

export function closeControlChannelsForOwner(owner: SessionOwnerToken): void {
  for (const entry of [...entries.values()]) {
    if (sameOwner(entry.state.sessionOwner, owner)) closeEntry(entry);
  }
}

export function closeAllControlChannels(): void {
  for (const entry of [...entries.values()]) closeEntry(entry);
}
