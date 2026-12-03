/**
 * Child side of the parent-child control channel.
 *
 * A validated child whose one-use bootstrap carried a channel key hosts one
 * Unix socket server in the private runtime directory and advertises it in
 * `<artifactDir>/channel.json`. The parent connects, both sides prove the key
 * with the protocol handshake, and the parent can then hand text to Pi, abort
 * the current turn, query state, and receive doorbells after artifact appends.
 *
 * The artifacts stay authoritative: a bell carries only the events file size
 * and never replaces the parent's poll. A hand-off is acknowledged only after
 * this child's own `input` handler observes it, so the guarantee is at most
 * one hand-off per key per child process, not end-to-end exactly-once.
 *
 * Known limits (compaction start race, input transformed by an earlier
 * extension) are reported as `unconfirmed`; see architecture.md §6.6.
 */
import { chmodSync, readdirSync, statSync } from "node:fs";
import {
  createConnection,
  createServer,
  type Server,
  type Socket,
} from "node:net";
import { basename, dirname, join, resolve } from "node:path";
import type {
  ExtensionAPI,
  ExtensionContext,
  InputEvent,
} from "@earendil-works/pi-coding-agent";
import { artifactPath, type SubagentArtifact } from "./artifact";
import {
  childChannelKeyFor,
  type ChildArtifactOwnership,
} from "./child-artifact-ownership";
import { readActiveTurn, type ArtifactAppendKind } from "./child-protocol";
import { markCompletionHumanInput } from "./completion-coordinator";
import {
  CHILD_ID_PATTERN,
  CommandLedger,
  CONTROL_CHANNEL_PROTOCOL,
  DEFERRED_HOLD_TIMEOUT_MS,
  HANDOFF_CONFIRM_TIMEOUT_MS,
  commandPayloadDigest,
  ControlFrameDecoder,
  encodeChildFrame,
  negotiateVersion,
  newInstanceId,
  newNonce,
  parseParentMessage,
  POST_AUTH_MAX_FRAME_BYTES,
  PRE_AUTH_MAX_FRAME_BYTES,
  serverProof,
  verifyClientProof,
  type AbortCommand,
  type BellMessage,
  type ByeReason,
  type ChildToParentMessage,
  type ControlCommand,
  type DecodedFrame,
  type HandshakeTranscript,
  type KeyedCommand,
  type LedgerBeginResult,
  type LedgerOutcome,
  type MessageCommand,
  type NackCode,
  type StateCommand,
} from "./control-channel-protocol";
import {
  checkOwnedSocket,
  checkPrivateDirectory,
  defaultRuntimeDirectoryInputs,
  readChannelDescriptor,
  removeChannelDescriptor,
  selectRuntimeDirectory,
  SOCKET_NAME_PATTERN,
  socketPathFor,
  unlinkSocketIfSafe,
  writeChannelDescriptor,
} from "./control-channel-paths";
import { debugLog } from "./helpers";
import { sessionOwner, type SessionScope } from "./session-scope";

// ── Limits ──────────────────────────────────────────────────────────────

export const CONTROL_CHANNEL_SLOT = Symbol.for("pi-subagentura.controlChannel");
/** Bump when the slot shape or core behavior stops being adoptable. */
export const CONTROL_CHANNEL_WIRE_GENERATION = 1;
const MAX_AUTHENTICATED_CONNECTIONS = 8;
const MAX_UNAUTHENTICATED_CONNECTIONS = 8;
const HANDSHAKE_TIMEOUT_MS = 2_000;
/** Messages waiting for their hand-off, including during compaction. */
const MAX_QUEUED_MESSAGES = 16;
const COMPACTION_SAFETY_CHECK_MS = 120_000;
export const ACTIVITY_BELL_INTERVAL_MS = 1_000;
const MAX_BUFFERED_WRITE_BYTES = 1024 * 1024;
const BLOCKED_WRITE_TIMEOUT_MS = 5_000;
const SWEEP_CONNECT_TIMEOUT_MS = 1_000;
const MAX_SWEEP_PROBES = 64;

// ── Public results ──────────────────────────────────────────────────────

export type EndpointUnavailableReason =
  | "no_key"
  | "unsupported_platform"
  | "path_too_long"
  | "unavailable"
  | "invalid_child_id"
  | "listen_failed"
  | "closed"
  /** A newer package copy owns the endpoint; it re-adopts on its own start. */
  | "newer_generation";

export type EndpointOpenResult =
  | {
      readonly ok: true;
      readonly socketPath: string;
      readonly instanceId: string;
      /** True when this registration rebound an endpoint that kept running. */
      readonly adopted: boolean;
    }
  | { readonly ok: false; readonly reason: EndpointUnavailableReason };

export interface ChildControlEndpointOptions {
  /** A validated private runtime directory; tests inject one here. */
  readonly runtimeDir?: string;
  readonly uid?: number;
  readonly now?: () => number;
  readonly handshakeTimeoutMs?: number;
  readonly confirmTimeoutMs?: number;
  readonly deferredHoldMs?: number;
  /** Ledger size; tests shrink it to reach saturation. */
  readonly ledgerCapacity?: number;
  /** Version stamp of this package copy; tests use it to model upgrades. */
  readonly wireGeneration?: number;
}

// ── Binding: one extension registration's view of Pi ─────────────────

interface SessionSnapshot {
  readonly isIdle: boolean;
  readonly hasPendingMessages: boolean;
}

/**
 * Pi-facing functions from the registration that currently owns the core.
 * The core may come from another package copy, so it calls Pi only here.
 * Each function throws when its runtime is stale or not started yet.
 */
export interface EndpointBinding {
  /** True between this registration's session_start and session_shutdown. */
  isLive(): boolean;
  sendUserMessage(text: string, deliverAs: MessageCommand["deliverAs"]): void;
  abort(): void;
  snapshot(): SessionSnapshot;
  /** Channel messages count as human input for the completion fence. */
  markHumanInput(): void;
}

interface RegistrationBinding extends EndpointBinding {
  ctx: ExtensionContext | undefined;
  live: boolean;
}

function createBinding(
  pi: ExtensionAPI,
  scope: SessionScope,
): RegistrationBinding {
  const binding: RegistrationBinding = {
    ctx: undefined,
    live: false,
    isLive: () => binding.live,
    sendUserMessage(text, deliverAs) {
      if (!binding.live) throw new Error("Pi session is not started");
      pi.sendUserMessage(text, { deliverAs, expandPromptTemplates: false });
    },
    abort() {
      requireContext(binding).abort();
    },
    snapshot() {
      const ctx = requireContext(binding);
      return {
        isIdle: ctx.isIdle(),
        hasPendingMessages: ctx.hasPendingMessages(),
      };
    },
    markHumanInput() {
      if (scope.lifecycle === "started") {
        markCompletionHumanInput(sessionOwner(scope));
      }
    },
  };
  return binding;
}

function requireContext(binding: RegistrationBinding): ExtensionContext {
  if (!binding.live || !binding.ctx) {
    throw new Error("Pi session context is unavailable");
  }
  return binding.ctx;
}

// ── Bell coalescing ─────────────────────────────────────────────────────

export interface BellTimers {
  readonly now: () => number;
  readonly setTimer: (callback: () => void, ms: number) => unknown;
  readonly clearTimer: (handle: unknown) => void;
}

const realTimers: BellTimers = {
  now: () => Date.now(),
  setTimer: (callback, ms) => {
    const timer = setTimeout(callback, ms);
    timer.unref();
    return timer;
  },
  clearTimer: (handle) => clearTimeout(handle as NodeJS.Timeout),
};

/**
 * turn_started and completion ring at once; tool activity rings at most once
 * per interval, trailing, so a burst still ends with a bell for its last byte.
 */
export class BellCoalescer {
  readonly #ring: () => void;
  readonly #timers: BellTimers;
  readonly #intervalMs: number;
  #lastRingAt: number | undefined;
  #pending: unknown;

  constructor(
    ring: () => void,
    timers: BellTimers = realTimers,
    intervalMs = ACTIVITY_BELL_INTERVAL_MS,
  ) {
    this.#ring = ring;
    this.#timers = timers;
    this.#intervalMs = intervalMs;
  }

  notify(kind: ArtifactAppendKind): void {
    if (kind !== "activity") {
      this.#cancel();
      this.#fire();
      return;
    }
    if (this.#pending !== undefined) return;
    const now = this.#timers.now();
    const wait =
      this.#lastRingAt === undefined
        ? 0
        : this.#lastRingAt + this.#intervalMs - now;
    if (wait <= 0) {
      this.#fire();
      return;
    }
    this.#pending = this.#timers.setTimer(() => {
      this.#pending = undefined;
      this.#fire();
    }, wait);
  }

  dispose(): void {
    this.#cancel();
  }

  #fire(): void {
    this.#lastRingAt = this.#timers.now();
    this.#ring();
  }

  #cancel(): void {
    if (this.#pending === undefined) return;
    this.#timers.clearTimer(this.#pending);
    this.#pending = undefined;
  }
}

// ── Connections ─────────────────────────────────────────────────────────

type ConnectionPhase = "handshake" | "open" | "closed";

interface Waiter {
  readonly connection: Connection;
  readonly id: string;
  readonly key: string;
  readonly startedAt: number;
}

class Connection {
  phase: ConnectionPhase = "handshake";
  outstanding = 0;
  readonly nonce = newNonce();
  readonly decoder = new ControlFrameDecoder(PRE_AUTH_MAX_FRAME_BYTES);
  #handshakeTimer: NodeJS.Timeout | undefined;
  #blockedTimer: NodeJS.Timeout | undefined;
  #pendingBell: BellMessage | undefined;

  constructor(
    readonly socket: Socket,
    handshakeTimeoutMs: number,
  ) {
    socket.ref();
    this.#handshakeTimer = setTimeout(
      () => this.bye("handshake_timeout"),
      handshakeTimeoutMs,
    );
    this.#handshakeTimer.unref();
    socket.on("drain", () => this.#drained());
  }

  get authenticated(): boolean {
    return this.phase === "open";
  }

  open(): void {
    this.phase = "open";
    clearTimeout(this.#handshakeTimer);
    this.decoder.setMaxFrameBytes(POST_AUTH_MAX_FRAME_BYTES);
    this.updateRef();
  }

  /** Keep the process alive only while a peer waits on this child. */
  updateRef(): void {
    if (this.phase === "closed") return;
    if (this.phase === "handshake" || this.outstanding > 0) this.socket.ref();
    else this.socket.unref();
  }

  send(message: ChildToParentMessage): void {
    if (this.phase === "closed" || this.socket.destroyed) return;
    const limit =
      this.phase === "open"
        ? POST_AUTH_MAX_FRAME_BYTES
        : PRE_AUTH_MAX_FRAME_BYTES;
    const encoded = encodeChildFrame(message, limit);
    if (!encoded.ok) {
      debugLog("warn", "control_channel_encode_failed", {
        type: message.type,
        reason: encoded.reason,
      });
      return;
    }
    this.socket.write(encoded.bytes);
    this.#watchBackpressure();
  }

  /** Under backpressure only the newest bell is kept; its size subsumes older. */
  sendBell(bell: BellMessage): void {
    if (!this.authenticated) return;
    if (this.socket.writableLength > MAX_BUFFERED_WRITE_BYTES) {
      this.#pendingBell = bell;
      return;
    }
    this.send(bell);
  }

  bye(reason: ByeReason): void {
    if (this.phase === "closed") return;
    this.send({ type: "bye", reason });
    this.close();
    this.socket.end();
    // end() waits for the peer; do not let a silent peer hold the socket.
    setTimeout(() => this.socket.destroy(), 1_000).unref();
  }

  close(): void {
    if (this.phase === "closed") return;
    this.phase = "closed";
    clearTimeout(this.#handshakeTimer);
    clearTimeout(this.#blockedTimer);
    this.#pendingBell = undefined;
    this.socket.unref();
  }

  #watchBackpressure(): void {
    if (this.socket.writableLength <= MAX_BUFFERED_WRITE_BYTES) return;
    if (this.#blockedTimer) return;
    this.#blockedTimer = setTimeout(() => {
      debugLog("warn", "control_channel_peer_blocked");
      this.close();
      this.socket.destroy();
    }, BLOCKED_WRITE_TIMEOUT_MS);
    this.#blockedTimer.unref();
  }

  #drained(): void {
    clearTimeout(this.#blockedTimer);
    this.#blockedTimer = undefined;
    const bell = this.#pendingBell;
    this.#pendingBell = undefined;
    if (bell) this.send(bell);
  }
}

// ── Core ────────────────────────────────────────────────────────────────

interface QueuedMessage {
  readonly key: string;
  readonly command: MessageCommand;
  /** Set once the message was deferred; bounds its wait for the hand-off. */
  holdTimer?: NodeJS.Timeout;
}

/**
 * The single hand-off Pi is processing. `confirming` waits for the input
 * handler; `starting` waits for the agent run the hand-off started, so the
 * next hand-off observes Pi as streaming instead of also starting a run.
 */
interface InFlightHandOff {
  readonly key: string;
  readonly text: string;
  phase: "confirming" | "starting";
  timer: NodeJS.Timeout;
}

export interface CoreInit {
  readonly artifactDir: string;
  readonly childId: string;
  readonly key: Buffer;
  readonly runtimeDir: string;
  readonly uid: number;
  readonly wireGeneration: number;
  readonly instanceId: string;
  readonly ledger: CommandLedger;
  readonly now: () => number;
  readonly handshakeTimeoutMs: number;
  readonly confirmTimeoutMs: number;
  readonly deferredHoldMs: number;
}

/**
 * The process-wide endpoint. It survives extension reloads in the global
 * slot; each registration only rebinds the Pi-facing functions.
 */
export class ControlEndpointCore {
  readonly wireGeneration: number;
  readonly artifactDir: string;
  readonly instanceId: string;
  readonly ledger: CommandLedger;
  readonly server: Server;
  readonly ready: Promise<EndpointOpenResult>;
  socketPath: string | undefined;
  closed = false;
  compacting = false;
  readonly #init: CoreInit;
  readonly #art: SubagentArtifact;
  readonly #connections = new Set<Connection>();
  readonly #waiters = new Map<string, Waiter[]>();
  readonly #queue: QueuedMessage[] = [];
  #inFlight: InFlightHandOff | undefined;
  #pumpScheduled = false;
  readonly #bells: BellCoalescer;
  #binding: EndpointBinding | undefined;
  #sessionStarted = false;
  #listening = false;
  #bellSeq = 0;
  #compactionSignal: AbortSignal | undefined;
  #compactionTimer: NodeJS.Timeout | undefined;
  readonly #onExit = () => this.#removeFiles();

  constructor(init: CoreInit) {
    this.#init = init;
    this.wireGeneration = init.wireGeneration;
    this.artifactDir = init.artifactDir;
    this.instanceId = init.instanceId;
    this.ledger = init.ledger;
    this.#art = artifactPath(
      dirname(init.artifactDir),
      basename(init.artifactDir),
    );
    this.#bells = new BellCoalescer(() => this.#ring());
    this.server = createServer({ allowHalfOpen: false }, (socket) =>
      this.#accept(socket),
    );
    this.server.on("error", () => {
      // Errors before listening reject `ready`; later ones only drop clients.
      debugLog("warn", "control_channel_server_error");
    });
    this.ready = this.#listen();
  }

  // ── Registration hooks ──

  rebind(binding: EndpointBinding): void {
    this.#binding = binding;
  }

  isBound(binding: EndpointBinding): boolean {
    return this.#binding === binding;
  }

  unbind(binding: EndpointBinding): void {
    if (this.#binding === binding) this.#binding = undefined;
  }

  sessionStarted(): void {
    this.#sessionStarted = true;
    // A replaced session cannot still be compacting the previous one.
    if (this.compacting) this.compactionEnded();
    this.#publishDescriptor();
    this.#schedulePump();
  }

  onInput(
    event: Pick<InputEvent, "source" | "text" | "streamingBehavior">,
  ): void {
    const inFlight = this.#inFlight;
    if (event.source !== "extension" || inFlight?.phase !== "confirming") {
      return;
    }
    if (inFlight.text !== event.text) return;
    clearTimeout(inFlight.timer);
    // No streaming behavior means Pi was idle and starts a new agent run.
    const startedTurn = event.streamingBehavior === undefined;
    try {
      this.#binding?.markHumanInput();
    } catch {
      // The fence is advisory ordering; the hand-off itself already happened.
      debugLog("warn", "control_channel_fence_failed");
    }
    this.#settle(inFlight.key, { state: "handed_off", startedTurn });
    if (!startedTurn) {
      this.#release(inFlight);
      return;
    }
    inFlight.phase = "starting";
    inFlight.timer = setTimeout(
      () => this.#release(inFlight),
      this.#init.confirmTimeoutMs,
    );
    inFlight.timer.unref();
  }

  /** Pi marks itself streaming before it emits before_agent_start. */
  runStarted(): void {
    const inFlight = this.#inFlight;
    if (inFlight?.phase === "starting") this.#release(inFlight);
  }

  compactionStarted(signal: AbortSignal | undefined): void {
    this.compacting = true;
    this.#compactionSignal = signal;
    this.#armCompactionCheck();
  }

  compactionEnded(): void {
    this.compacting = false;
    this.#compactionSignal = undefined;
    clearTimeout(this.#compactionTimer);
    this.#compactionTimer = undefined;
    this.#schedulePump();
  }

  bell(kind: ArtifactAppendKind): void {
    if (this.closed) return;
    this.#bells.notify(kind);
  }

  close(reason: ByeReason = "shutdown"): void {
    if (this.closed) return;
    this.closed = true;
    this.#init.key.fill(0);
    this.#bells.dispose();
    clearTimeout(this.#compactionTimer);
    this.server.close();
    // Settle first so every waiter, including duplicate waiters resolved in a
    // microtask, gets its final reply before the bye.
    const inFlight = this.#inFlight;
    this.#inFlight = undefined;
    if (inFlight) {
      clearTimeout(inFlight.timer);
      if (inFlight.phase === "confirming") {
        this.#settle(inFlight.key, { state: "unconfirmed" });
      }
    }
    for (const queued of this.#queue.splice(0)) {
      clearTimeout(queued.holdTimer);
      this.#settle(queued.key, { state: "failed", code: "not_ready" });
    }
    const connections = [...this.#connections];
    this.#connections.clear();
    queueMicrotask(() => {
      for (const connection of connections) connection.bye(reason);
    });
    this.#removeFiles();
    process.off("exit", this.#onExit);
    const slot = readSlot();
    if (slot === this) writeSlot(undefined);
  }

  // ── Listening and descriptor ──

  async #listen(): Promise<EndpointOpenResult> {
    const target = socketPathFor(
      this.#init.runtimeDir,
      this.artifactDir,
      this.instanceId,
    );
    if (!target.ok) return { ok: false, reason: target.reason };
    // A take-over reuses the instance id, so the old socket path may remain.
    unlinkSocketIfSafe(target.path, this.#init.runtimeDir, this.#init.uid);
    try {
      await new Promise<void>((resolveListen, rejectListen) => {
        this.server.once("error", rejectListen);
        this.server.listen(target.path, () => {
          this.server.off("error", rejectListen);
          resolveListen();
        });
      });
      chmodSync(target.path, 0o600);
    } catch (error) {
      debugLog("warn", "control_channel_listen_failed", {
        reason: "listen_failed",
        code: (error as NodeJS.ErrnoException).code,
      });
      this.closed = true;
      this.#init.key.fill(0);
      this.server.close();
      return { ok: false, reason: "listen_failed" };
    }
    if (this.closed) {
      this.server.close();
      unlinkSocketIfSafe(target.path, this.#init.runtimeDir, this.#init.uid);
      return { ok: false, reason: "closed" };
    }
    this.server.unref();
    this.socketPath = target.path;
    this.#listening = true;
    process.on("exit", this.#onExit);
    this.#publishDescriptor();
    debugLog("info", "control_channel_listen");
    void sweepStaleControlSockets(this.#init.runtimeDir, this.#init.uid, {
      exclude: target.path,
    });
    return {
      ok: true,
      socketPath: target.path,
      instanceId: this.instanceId,
      adopted: false,
    };
  }

  /** Written only once the socket listens and Pi has started a session. */
  #publishDescriptor(): void {
    if (this.closed || !this.#listening || !this.#sessionStarted) return;
    if (!this.socketPath) return;
    try {
      writeChannelDescriptor(this.artifactDir, {
        schemaVersion: 1,
        socketPath: this.socketPath,
        instanceId: this.instanceId,
        childId: this.#init.childId,
        pid: process.pid,
        protocol: CONTROL_CHANNEL_PROTOCOL,
      });
    } catch (error) {
      debugLog("warn", "control_channel_descriptor_failed", {
        code: (error as NodeJS.ErrnoException).code,
      });
    }
  }

  /** Synchronous so it can also run from the process `exit` event. */
  #removeFiles(): void {
    try {
      const current = readChannelDescriptor(this.artifactDir, this.#init.uid);
      if (current.ok && current.descriptor.instanceId === this.instanceId) {
        removeChannelDescriptor(this.artifactDir);
      }
    } catch {
      // Best-effort: cli.mjs removes the descriptor again at process exit.
      debugLog("warn", "control_channel_descriptor_cleanup_failed");
    }
    if (this.socketPath) {
      unlinkSocketIfSafe(
        this.socketPath,
        this.#init.runtimeDir,
        this.#init.uid,
      );
    }
  }

  // ── Connections and handshake ──

  #accept(socket: Socket): void {
    socket.on("error", () => {
      // Peer resets are routine; the close handler releases the connection.
      debugLog("info", "control_channel_socket_error");
    });
    // A connection already told bye stops counting even before it closes.
    const pendingCount = [...this.#connections].filter(
      (connection) => connection.phase === "handshake",
    ).length;
    const connection = new Connection(socket, this.#init.handshakeTimeoutMs);
    if (this.closed || pendingCount >= MAX_UNAUTHENTICATED_CONNECTIONS) {
      connection.bye(this.closed ? "shutdown" : "saturated");
      return;
    }
    this.#connections.add(connection);
    socket.on("close", () => {
      connection.close();
      this.#connections.delete(connection);
    });
    socket.on("data", (chunk: Buffer) => {
      try {
        this.#receive(connection, chunk);
      } catch {
        // A bug triggered by one peer's frame drops that peer, not the child.
        debugLog("error", "control_channel_receive_failed");
        connection.bye("other");
      }
    });
    connection.send({
      type: "hello",
      v: CONTROL_CHANNEL_PROTOCOL,
      instance: this.instanceId,
      childId: this.#init.childId,
      nonce: connection.nonce,
    });
  }

  #receive(connection: Connection, chunk: Buffer): void {
    if (this.closed) return;
    const decoded = connection.decoder.push(chunk);
    for (const frame of decoded.frames) {
      if (connection.phase === "closed") return;
      this.#frame(connection, frame);
    }
    if (decoded.close && connection.phase !== "closed") {
      debugLog("warn", "control_channel_frame_rejected", {
        reason: decoded.close,
      });
      connection.bye(decoded.close);
    }
  }

  #frame(connection: Connection, frame: DecodedFrame): void {
    if (frame.kind === "malformed") {
      debugLog("warn", "control_channel_frame_rejected", {
        reason: frame.reason,
      });
      connection.bye("invalid_frame");
      return;
    }
    const parsed = parseParentMessage(frame.value);
    if (parsed.kind === "ignored") {
      debugLog("info", "control_channel_frame_ignored", { type: parsed.type });
      // Before auth only auth or bye is acceptable, known type or not.
      if (!connection.authenticated) connection.bye("invalid_frame");
      return;
    }
    if (parsed.kind === "invalid") {
      debugLog("warn", "control_channel_frame_rejected", {
        reason: parsed.code,
      });
      if (connection.authenticated && parsed.id !== undefined) {
        connection.send({
          type: "nack",
          id: parsed.id,
          ...(parsed.key === undefined ? {} : { key: parsed.key }),
          code: parsed.code,
          applied: false,
        });
      } else {
        connection.bye("invalid_frame");
      }
      return;
    }
    const message = parsed.message;
    if (message.type === "bye") {
      connection.close();
      connection.socket.end();
      return;
    }
    if (!connection.authenticated) {
      if (message.type === "auth") this.#authenticate(connection, message);
      else connection.bye("invalid_frame");
      return;
    }
    switch (message.type) {
      case "auth":
        connection.bye("invalid_frame");
        return;
      case "ping":
        connection.send({ type: "pong", id: message.id });
        return;
      case "cmd":
        this.#command(connection, message);
        return;
    }
  }

  #authenticate(
    connection: Connection,
    auth: { readonly v: number; readonly nonce: string; readonly mac: string },
  ): void {
    const version = negotiateVersion(CONTROL_CHANNEL_PROTOCOL, {
      min: auth.v,
      max: auth.v,
    });
    if (version !== auth.v) {
      debugLog("warn", "control_channel_version_mismatch");
      connection.bye("version_mismatch");
      return;
    }
    const transcript: HandshakeTranscript = {
      instance: this.instanceId,
      childId: this.#init.childId,
      childNonce: connection.nonce,
      parentNonce: auth.nonce,
      version,
    };
    if (!verifyClientProof(this.#init.key, transcript, auth.mac)) {
      debugLog("warn", "control_channel_auth_failed");
      connection.bye("auth_failed");
      return;
    }
    const open = [...this.#connections].filter((c) => c.authenticated).length;
    if (open >= MAX_AUTHENTICATED_CONNECTIONS) {
      connection.bye("saturated");
      return;
    }
    connection.open();
    connection.send({
      type: "welcome",
      mac: serverProof(this.#init.key, transcript, POST_AUTH_MAX_FRAME_BYTES),
      maxFrame: POST_AUTH_MAX_FRAME_BYTES,
      eventsSize: this.#eventsSize(),
    });
  }

  // ── Commands ──

  #command(connection: Connection, command: ControlCommand): void {
    switch (command.op) {
      case "state":
        this.#state(connection, command);
        return;
      case "message":
      case "abort":
        this.#keyed(connection, command);
        return;
    }
  }

  #keyed(connection: Connection, command: KeyedCommand): void {
    const known = this.ledger.snapshot(command.key) !== undefined;
    if (!known && !this.#admits(command)) {
      this.#nack(connection, command, "not_ready");
      return;
    }
    const begin = this.ledger.begin(command.key, commandPayloadDigest(command));
    switch (begin.kind) {
      case "conflict":
        this.#nack(connection, command, "conflict");
        return;
      case "saturated":
        this.#nack(connection, command, "not_ready");
        return;
      case "duplicate":
        this.#duplicate(connection, command, begin);
        return;
      case "dispatch":
        this.#addWaiter(connection, command);
        if (command.op === "message") this.#message(command);
        else this.#abort(command);
        return;
    }
  }

  /**
   * New keys need a live session, so nothing is recorded during a reload
   * window, and room in the hand-off queue.
   */
  #admits(command: KeyedCommand): boolean {
    if (!this.#binding?.isLive()) return false;
    return !(
      command.op === "message" && this.#queue.length >= MAX_QUEUED_MESSAGES
    );
  }

  /**
   * Hand-offs run one at a time, so each one observes the state the previous
   * one left: a second message to an idle child steers the run the first one
   * started instead of reporting that it started a run as well.
   */
  #message(command: MessageCommand): void {
    const queued: QueuedMessage = { key: command.key, command };
    this.#queue.push(queued);
    this.#pump();
    if (!this.#queue.includes(queued)) return;
    // Never released blindly: an expired hold fails before any hand-off.
    queued.holdTimer = setTimeout(
      () => this.#holdExpired(queued),
      this.#init.deferredHoldMs,
    );
    queued.holdTimer.unref();
    for (const waiter of this.#waiters.get(command.key) ?? []) {
      waiter.connection.send({
        type: "ack",
        id: waiter.id,
        key: command.key,
        status: "deferred",
      });
    }
  }

  #holdExpired(queued: QueuedMessage): void {
    const index = this.#queue.indexOf(queued);
    if (index < 0) return;
    this.#queue.splice(index, 1);
    debugLog("warn", "control_channel_deferred_expired");
    this.#settle(queued.key, { state: "failed", code: "not_ready" });
  }

  #schedulePump(): void {
    if (this.#pumpScheduled) return;
    this.#pumpScheduled = true;
    // A macrotask: Pi finishes queuing the previous text before the next one.
    setImmediate(() => {
      this.#pumpScheduled = false;
      this.#pump();
    });
  }

  #pump(): void {
    if (this.closed || this.compacting || this.#inFlight) return;
    const binding = this.#binding;
    if (!binding?.isLive()) return;
    const next = this.#queue.shift();
    if (!next) return;
    clearTimeout(next.holdTimer);
    this.#handOff(binding, next);
  }

  #handOff(binding: EndpointBinding, queued: QueuedMessage): void {
    const timer = setTimeout(
      () => this.#confirmTimedOut(inFlight),
      this.#init.confirmTimeoutMs,
    );
    timer.unref();
    const inFlight: InFlightHandOff = {
      key: queued.key,
      text: queued.command.text,
      phase: "confirming",
      timer,
    };
    // Set first: Pi can run input handlers before sendUserMessage returns.
    this.#inFlight = inFlight;
    try {
      binding.sendUserMessage(queued.command.text, queued.command.deliverAs);
    } catch {
      // Pi rejected the call synchronously, so nothing reached the session.
      if (this.#inFlight !== inFlight) return;
      this.#settle(queued.key, { state: "failed", code: "not_ready" });
      this.#release(inFlight);
    }
  }

  #confirmTimedOut(inFlight: InFlightHandOff): void {
    if (this.#inFlight !== inFlight || inFlight.phase !== "confirming") return;
    debugLog("warn", "control_channel_handoff_unconfirmed");
    this.#settle(inFlight.key, { state: "unconfirmed" });
    this.#release(inFlight);
  }

  #release(inFlight: InFlightHandOff): void {
    if (this.#inFlight !== inFlight) return;
    clearTimeout(inFlight.timer);
    this.#inFlight = undefined;
    this.#schedulePump();
  }

  #abort(command: AbortCommand): void {
    const binding = this.#binding;
    let activeTurnId: string | null;
    try {
      activeTurnId = this.#activeTurnId(binding);
    } catch {
      // A stale or missing context cannot report or abort the turn.
      this.#settle(command.key, { state: "failed", code: "not_ready" });
      return;
    }
    if (command.ifTurnId !== undefined && command.ifTurnId !== activeTurnId) {
      this.#settle(command.key, {
        state: "failed",
        code: "precondition_failed",
      });
      return;
    }
    try {
      binding?.abort();
    } catch {
      // Same as above: the runtime went stale between the checks.
      this.#settle(command.key, { state: "failed", code: "not_ready" });
      return;
    }
    // Queued messages were never handed to Pi; the abort supersedes them.
    for (const queued of this.#queue.splice(0)) {
      clearTimeout(queued.holdTimer);
      this.#settle(queued.key, { state: "failed", code: "aborted" });
    }
    this.#settle(command.key, { state: "handed_off", startedTurn: false });
  }

  /**
   * Answers from the ledger even without a live session, so a parent can
   * confirm an earlier command's outcome during a reload; the session fields
   * are then placeholders marked by sessionLive false.
   */
  #state(connection: Connection, command: StateCommand): void {
    let session:
      | { readonly snapshot: SessionSnapshot; readonly turn: string | null }
      | undefined;
    try {
      const binding = this.#binding;
      if (binding?.isLive()) {
        const snapshot = binding.snapshot();
        session = { snapshot, turn: this.#activeTurnId(binding, snapshot) };
      }
    } catch {
      // A stale context reads as no live session.
      session = undefined;
    }
    connection.send({
      type: "state",
      id: command.id,
      sessionLive: session !== undefined,
      isIdle: session?.snapshot.isIdle ?? false,
      hasPendingMessages: session?.snapshot.hasPendingMessages ?? false,
      compacting: this.compacting,
      activeTurnId: session?.turn ?? null,
      eventsSize: this.#eventsSize(),
      ...(command.keys === undefined
        ? {}
        : { commands: this.ledger.summaries(command.keys) }),
    });
  }

  /** The bound turn while Pi is busy; null when idle or not yet bound. */
  #activeTurnId(
    binding: EndpointBinding | undefined,
    snapshot = binding?.snapshot(),
  ): string | null {
    if (!snapshot) throw new Error("unbound");
    if (snapshot.isIdle) return null;
    const active = readActiveTurn(this.#art);
    return active?.started ? active.turnId : null;
  }

  // ── Replies ──

  #duplicate(
    connection: Connection,
    command: KeyedCommand,
    begin: Extract<LedgerBeginResult, { kind: "duplicate" }>,
  ): void {
    const snapshot = begin.snapshot;
    if (snapshot.state !== "pending") {
      this.#reply(connection, command.id, command.key, snapshot, "duplicate");
      return;
    }
    if (this.#queue.some((queued) => queued.key === command.key)) {
      connection.send({
        type: "ack",
        id: command.id,
        key: command.key,
        status: "deferred",
      });
    }
    // Every waiter on a pending entry gets the same final answer.
    connection.outstanding++;
    connection.updateRef();
    void begin.settled.then((outcome) => {
      connection.outstanding--;
      connection.updateRef();
      this.#reply(connection, command.id, command.key, outcome, "accepted");
    });
  }

  #addWaiter(connection: Connection, command: KeyedCommand): void {
    const waiters = this.#waiters.get(command.key) ?? [];
    waiters.push({
      connection,
      id: command.id,
      key: command.key,
      startedAt: this.#init.now(),
    });
    this.#waiters.set(command.key, waiters);
    connection.outstanding++;
    connection.updateRef();
  }

  #settle(key: string, outcome: LedgerOutcome): void {
    this.ledger.settle(key, outcome);
    const waiters = this.#waiters.get(key) ?? [];
    this.#waiters.delete(key);
    for (const waiter of waiters) {
      waiter.connection.outstanding--;
      waiter.connection.updateRef();
      debugLog("info", "control_channel_command", {
        outcome: outcome.state,
        latencyMs: this.#init.now() - waiter.startedAt,
      });
      this.#reply(waiter.connection, waiter.id, key, outcome, "accepted");
    }
  }

  /**
   * Every waiter and every later duplicate learns the same outcome. An
   * unconfirmed hand-off may or may not run, so it is never dispatched again.
   */
  #reply(
    connection: Connection,
    id: string,
    key: string,
    outcome: LedgerOutcome,
    status: "accepted" | "duplicate",
  ): void {
    switch (outcome.state) {
      case "handed_off":
        connection.send({
          type: "ack",
          id,
          key,
          status,
          startedTurn: outcome.startedTurn,
        });
        return;
      case "failed":
        connection.send({
          type: "nack",
          id,
          key,
          code: outcome.code,
          applied: false,
        });
        return;
      case "unconfirmed":
        connection.send({ type: "ack", id, key, status: "unconfirmed" });
        return;
    }
  }

  #nack(connection: Connection, command: KeyedCommand, code: NackCode): void {
    connection.send({
      type: "nack",
      id: command.id,
      key: command.key,
      code,
      applied: false,
    });
  }

  // ── Bells and compaction ──

  #ring(): void {
    const open = [...this.#connections].filter((c) => c.authenticated);
    if (open.length === 0) return;
    const bell: BellMessage = {
      type: "bell",
      seq: ++this.#bellSeq,
      eventsSize: this.#eventsSize(),
    };
    for (const connection of open) connection.sendBell(bell);
  }

  #eventsSize(): number {
    try {
      return statSync(this.#art.statusFile).size;
    } catch {
      // No events file yet means nothing has been appended.
      return 0;
    }
  }

  /**
   * Never release held messages on a timer alone: Pi reports busy while any
   * compaction runs, so only an aborted compaction or an idle session ends it.
   */
  #armCompactionCheck(): void {
    clearTimeout(this.#compactionTimer);
    this.#compactionTimer = setTimeout(() => {
      this.#compactionTimer = undefined;
      if (!this.compacting) return;
      let idle = false;
      try {
        idle = this.#binding?.snapshot().isIdle ?? false;
      } catch {
        // No live context to ask; keep holding and check again later.
        idle = false;
      }
      if (this.#compactionSignal?.aborted || idle) this.compactionEnded();
      else this.#armCompactionCheck();
    }, COMPACTION_SAFETY_CHECK_MS);
    this.#compactionTimer.unref();
  }
}

// ── Process-wide slot ───────────────────────────────────────────────────

interface SlotGlobal {
  [CONTROL_CHANNEL_SLOT]?: unknown;
}

function readSlot(): unknown {
  return (globalThis as typeof globalThis & SlotGlobal)[CONTROL_CHANNEL_SLOT];
}

function writeSlot(value: unknown): void {
  const state = globalThis as typeof globalThis & SlotGlobal;
  if (value === undefined) delete state[CONTROL_CHANNEL_SLOT];
  else state[CONTROL_CHANNEL_SLOT] = value;
}

/** The open endpoint for this artifact, whatever package copy created it. */
function openSlotFor(
  value: unknown,
  artifactDir: string,
): ControlEndpointCore | undefined {
  if (!value || typeof value !== "object") return undefined;
  const slot = value as Partial<ControlEndpointCore>;
  return slot.artifactDir === artifactDir &&
    slot.closed === false &&
    typeof slot.wireGeneration === "number" &&
    typeof slot.rebind === "function"
    ? (value as ControlEndpointCore)
    : undefined;
}

interface InheritedState {
  readonly instanceId: string;
  readonly ledger: CommandLedger;
}

/**
 * An older generation's core (or one for another artifact) is closed; its
 * ledger and instance id carry over when they have the expected shape, so
 * retries stay deduplicated.
 */
function takeOver(
  value: unknown,
  artifactDir: string,
): InheritedState | undefined {
  if (!value || typeof value !== "object") return undefined;
  const slot = value as Record<string, unknown>;
  if (typeof slot.close === "function") {
    (slot.close as (reason: ByeReason) => void)("other");
  }
  writeSlot(undefined);
  const ledger = slot.ledger as Partial<CommandLedger> | undefined;
  if (
    slot.artifactDir !== artifactDir ||
    typeof slot.instanceId !== "string" ||
    typeof ledger?.begin !== "function" ||
    typeof ledger.settle !== "function" ||
    typeof ledger.snapshot !== "function" ||
    typeof ledger.summaries !== "function"
  ) {
    return undefined;
  }
  return { instanceId: slot.instanceId, ledger: ledger as CommandLedger };
}

function currentCore(): ControlEndpointCore | undefined {
  const value = readSlot();
  if (!value || typeof value !== "object") return undefined;
  const core = value as Partial<ControlEndpointCore>;
  return core.closed === false ? (value as ControlEndpointCore) : undefined;
}

/** Child-protocol append hook: rings the process endpoint, if any. */
export function ringChildControlBell(
  ownership: ChildArtifactOwnership,
  kind: ArtifactAppendKind,
): void {
  const core = currentCore();
  if (core?.artifactDir === ownership.artifactDir) core.bell(kind);
}

// ── Registration ────────────────────────────────────────────────────────

type RuntimeDirResult =
  | { readonly ok: true; readonly dir: string; readonly uid: number }
  | { readonly ok: false; readonly reason: EndpointUnavailableReason };

function resolveRuntimeDir(
  options: ChildControlEndpointOptions,
): RuntimeDirResult {
  const uid = options.uid ?? process.getuid?.();
  if (process.platform === "win32" || uid === undefined) {
    return { ok: false, reason: "unsupported_platform" };
  }
  if (options.runtimeDir !== undefined) {
    const dir = resolve(options.runtimeDir);
    return checkPrivateDirectory(dir, uid) === undefined
      ? { ok: true, dir, uid }
      : { ok: false, reason: "unavailable" };
  }
  const selection = selectRuntimeDirectory(defaultRuntimeDirectoryInputs());
  return selection.ok
    ? { ok: true, dir: selection.dir, uid }
    : { ok: false, reason: selection.reason };
}

function unavailable(
  reason: EndpointUnavailableReason,
): Promise<EndpointOpenResult> {
  debugLog(
    reason === "no_key" || reason === "newer_generation" ? "info" : "warn",
    "control_channel_listen_failed",
    { reason },
  );
  return Promise.resolve({ ok: false, reason });
}

/**
 * Opens (or adopts) this child's endpoint. Children whose bootstrap carried
 * no key register nothing, so older parents see exactly today's behavior.
 */
export function registerChildControlEndpoint(
  pi: ExtensionAPI,
  ownership: ChildArtifactOwnership,
  scope: SessionScope,
  options: ChildControlEndpointOptions = {},
): Promise<EndpointOpenResult> {
  const key = childChannelKeyFor(ownership);
  if (!key) return unavailable("no_key");
  // Every path that does not hand the key to a new core wipes this copy.
  const discard = (reason: EndpointUnavailableReason) => {
    key.fill(0);
    return unavailable(reason);
  };
  const childId = basename(ownership.artifactDir);
  if (!CHILD_ID_PATTERN.test(childId)) return discard("invalid_child_id");
  const runtime = resolveRuntimeDir(options);
  if (!runtime.ok) return discard(runtime.reason);

  const wireGeneration =
    options.wireGeneration ?? CONTROL_CHANNEL_WIRE_GENERATION;
  const existing = openSlotFor(readSlot(), ownership.artifactDir);
  // Pi can load a global and a project copy in either order on every start
  // or reload. Only a strictly newer generation takes over; an older copy
  // registers nothing and leaves the newer endpoint to its own registration.
  if (existing && existing.wireGeneration > wireGeneration) {
    return discard("newer_generation");
  }
  const binding = createBinding(pi, scope);
  registerEndpointHooks(pi, binding);
  if (existing?.wireGeneration === wireGeneration) {
    key.fill(0);
    existing.rebind(binding);
    debugLog("info", "control_channel_adopted");
    return existing.ready.then((result) =>
      result.ok ? { ...result, adopted: true } : result,
    );
  }
  const core = startEndpointCore(
    { artifactDir: ownership.artifactDir, childId, key, wireGeneration },
    runtime,
    options,
  );
  core.rebind(binding);
  return core.ready;
}

/**
 * Creates the process-wide core, taking over an older generation's ledger
 * and instance id so its keys keep their outcomes, and installs it in the
 * slot. The core owns `key` from here on.
 */
function startEndpointCore(
  identity: {
    readonly artifactDir: string;
    readonly childId: string;
    readonly key: Buffer;
    readonly wireGeneration: number;
  },
  runtime: Extract<RuntimeDirResult, { ok: true }>,
  options: ChildControlEndpointOptions,
): ControlEndpointCore {
  const inherited = takeOver(readSlot(), identity.artifactDir);
  const now = options.now ?? Date.now;
  const core = new ControlEndpointCore({
    ...identity,
    runtimeDir: runtime.dir,
    uid: runtime.uid,
    instanceId: inherited?.instanceId ?? newInstanceId(),
    ledger:
      inherited?.ledger ??
      new CommandLedger({
        now,
        ...(options.ledgerCapacity === undefined
          ? {}
          : { capacity: options.ledgerCapacity }),
      }),
    now,
    handshakeTimeoutMs: options.handshakeTimeoutMs ?? HANDSHAKE_TIMEOUT_MS,
    confirmTimeoutMs: options.confirmTimeoutMs ?? HANDOFF_CONFIRM_TIMEOUT_MS,
    deferredHoldMs: options.deferredHoldMs ?? DEFERRED_HOLD_TIMEOUT_MS,
  });
  writeSlot(core);
  return core;
}

/**
 * Events reach the core only while this registration is the bound one, so a
 * second loaded package copy cannot confirm the same hand-off twice.
 */
function registerEndpointHooks(
  pi: ExtensionAPI,
  binding: RegistrationBinding,
): void {
  const bound = (): ControlEndpointCore | undefined => {
    const core = currentCore();
    return core?.isBound(binding) ? core : undefined;
  };
  const capture = (_event: unknown, ctx: ExtensionContext): void => {
    binding.ctx = ctx;
  };
  pi.on("session_start", (_event, ctx) => {
    binding.ctx = ctx;
    binding.live = true;
    bound()?.sessionStarted();
  });
  pi.on("session_shutdown", (event) => {
    binding.ctx = undefined;
    binding.live = false;
    const core = bound();
    if (!core) return;
    if (event.reason === "quit") core.close("shutdown");
    else core.unbind(binding);
  });
  pi.on("input", (event, ctx) => {
    binding.ctx = ctx;
    bound()?.onInput(event);
    return { action: "continue" as const };
  });
  pi.on("session_before_compact", (event, ctx) => {
    binding.ctx = ctx;
    bound()?.compactionStarted(event.signal);
  });
  pi.on("session_compact", (_event, ctx) => {
    binding.ctx = ctx;
    bound()?.compactionEnded();
  });
  pi.on("session_compact_failed", (_event, ctx) => {
    binding.ctx = ctx;
    bound()?.compactionEnded();
  });
  pi.on("before_agent_start", (_event, ctx) => {
    binding.ctx = ctx;
    bound()?.runStarted();
  });
  pi.on("agent_start", (_event, ctx) => {
    binding.ctx = ctx;
    bound()?.runStarted();
  });
  pi.on("turn_start", capture);
  pi.on("agent_settled", capture);
}

/** Closes and forgets the process endpoint. Tests only. */
export function resetControlChannelEndpointForTests(): void {
  const value = readSlot();
  if (value && typeof value === "object") {
    const slot = value as { close?: (reason: ByeReason) => void };
    slot.close?.("shutdown");
  }
  writeSlot(undefined);
}

// ── Stale socket sweep ──────────────────────────────────────────────────

type ProbeResult = "live" | "stale" | "unknown";

function probeSocket(path: string, timeoutMs: number): Promise<ProbeResult> {
  return new Promise((resolveProbe) => {
    const socket = createConnection({ path });
    const finish = (result: ProbeResult) => {
      clearTimeout(timer);
      socket.destroy();
      resolveProbe(result);
    };
    const timer = setTimeout(() => finish("unknown"), timeoutMs);
    timer.unref();
    socket.unref();
    socket.once("connect", () => finish("live"));
    socket.once("error", (error: NodeJS.ErrnoException) =>
      finish(error.code === "ECONNREFUSED" ? "stale" : "unknown"),
    );
  });
}

export interface StaleSweepOptions {
  readonly exclude?: string;
  readonly connectTimeoutMs?: number;
  readonly maxProbes?: number;
}

/**
 * Removes sockets no process listens on (connect fails with ECONNREFUSED).
 * Only generated socket names in the validated runtime directory qualify, and
 * every unlink goes through checkSocketUnlinkSafety. On macOS a full accept
 * backlog also refuses connections; see architecture.md §6.6.
 */
export async function sweepStaleControlSockets(
  runtimeDir: string,
  uid: number,
  options: StaleSweepOptions = {},
): Promise<string[]> {
  const dir = resolve(runtimeDir);
  if (checkPrivateDirectory(dir, uid) !== undefined) return [];
  let names: string[];
  try {
    names = readdirSync(dir).filter((name) => SOCKET_NAME_PATTERN.test(name));
  } catch {
    // The directory vanished or became unreadable; nothing to sweep.
    return [];
  }
  const removed: string[] = [];
  const exclude =
    options.exclude === undefined ? undefined : resolve(options.exclude);
  for (const name of names.slice(0, options.maxProbes ?? MAX_SWEEP_PROBES)) {
    const path = join(dir, name);
    if (path === exclude || !checkOwnedSocket(path, uid).ok) continue;
    const probe = await probeSocket(
      path,
      options.connectTimeoutMs ?? SWEEP_CONNECT_TIMEOUT_MS,
    );
    if (probe !== "stale") continue;
    if (unlinkSocketIfSafe(path, dir, uid).safe) removed.push(path);
  }
  if (removed.length > 0) {
    debugLog("info", "control_channel_stale_sockets_removed", {
      count: removed.length,
    });
  }
  return removed;
}
