/**
 * Minimal child endpoint for parent-client tests, built only from the shared
 * protocol and paths modules. It is not the production endpoint: it has no Pi
 * session, and test-controlled modes decide how it answers commands.
 */
import { chmodSync } from "node:fs";
import { createServer, type Server, type Socket } from "node:net";
import {
  CommandLedger,
  CONTROL_CHANNEL_PROTOCOL,
  ControlFrameDecoder,
  commandPayloadDigest,
  encodeChildFrame,
  newInstanceId,
  newNonce,
  parseParentMessage,
  POST_AUTH_MAX_FRAME_BYTES,
  PRE_AUTH_MAX_FRAME_BYTES,
  serverProof,
  verifyClientProof,
  type AbortCommand,
  type AckStatus,
  type ByeReason,
  type ChildToParentMessage,
  type ControlCommand,
  type HandshakeTranscript,
  type KeyedCommand,
  type LedgerOutcome,
  type LedgerSnapshot,
  type MessageCommand,
  type NackCode,
  type ParentToChildMessage,
  type StateCommand,
  type VersionRange,
} from "../../src/control-channel-protocol";
import {
  removeChannelDescriptor,
  socketPathFor,
  writeChannelDescriptor,
  type ChannelDescriptor,
} from "../../src/control-channel-paths";

/**
 * How a hand-off resolves once it starts. Like the endpoint, hand-offs run
 * one at a time; a message that arrives while another is in flight (or while
 * `held`) is answered `deferred` and handed off later.
 */
export type FixtureCommandMode =
  /** Confirm at once. */
  | { readonly kind: "ack"; readonly startedTurn?: boolean }
  /** Confirm after `ms`. */
  | {
      readonly kind: "slow";
      readonly ms: number;
      readonly startedTurn?: boolean;
    }
  /** The child's confirmation window expires: ack unconfirmed after `ms`. */
  | { readonly kind: "unconfirmed"; readonly ms?: number }
  /** New keyed commands are refused with `code`. */
  | { readonly kind: "nack"; readonly code: NackCode }
  /** Hand off but never confirm. */
  | { readonly kind: "silent" }
  /** Hand off, then drop the connection before replying. */
  | { readonly kind: "drop_after_handoff" }
  /** Drop the connection without recording the command, then use `then`. */
  | {
      readonly kind: "drop_before_handoff";
      readonly then?: FixtureCommandMode;
    };

export interface ChildFixtureOptions {
  /** Injected by the test; never read from the environment. */
  readonly runtimeDir: string;
  readonly artifactDir: string;
  readonly childId: string;
  readonly key: Buffer;
  readonly instanceId?: string;
  /** Advertised in the descriptor; also the hello and accepted range unless overridden. */
  readonly protocol?: VersionRange;
  /** Range sent in hello, when it differs from the descriptor. */
  readonly helloProtocol?: VersionRange;
  /** Versions the endpoint accepts in auth; others get bye version_mismatch. */
  readonly authProtocol?: VersionRange;
  /** Unauthenticated connections close after this long (endpoint: 2 s). */
  readonly handshakeTimeoutMs?: number;
  readonly maxFrame?: number;
  readonly maxConnections?: number;
  /** Sign the welcome with this key instead (an impostor endpoint). */
  readonly welcomeKey?: Buffer;
  readonly writeDescriptor?: boolean;
}

export interface ChildControlFixture {
  readonly socketPath: string;
  readonly instanceId: string;
  readonly descriptor: ChannelDescriptor;
  /** Commands received after authentication, in arrival order. */
  readonly received: ControlCommand[];
  /** Keyed commands handed off exactly once by the ledger. */
  readonly handedOff: KeyedCommand[];
  readonly authenticated: () => number;
  readonly handshakes: () => number;
  /** Reasons of every bye the parent sent. */
  readonly byes: ByeReason[];
  /** Every frame the fixture sent after authentication, in order. */
  readonly sent: ChildToParentMessage[];
  mode: FixtureCommandMode;
  /** False models a reload window: state replies carry sessionLive false. */
  bound: boolean;
  /** Queue every hand-off (compaction-like) until release(). */
  held: boolean;
  /** Defensive path: answer state queries with this nack. */
  stateNack: NackCode | undefined;
  /** Turn an `abort` with `ifTurnId` must match. */
  activeTurnId: string | null;
  eventsSize: number;
  release(): void;
  bell(eventsSize?: number): void;
  dropConnections(): void;
  close(): Promise<void>;
}

interface Peer {
  readonly socket: Socket;
  readonly decoder: ControlFrameDecoder;
  phase: "hello" | "open";
  transcript?: HandshakeTranscript;
  handshakeTimer?: ReturnType<typeof setTimeout>;
}

export async function startChildControlFixture(
  options: ChildFixtureOptions,
): Promise<ChildControlFixture> {
  const instanceId = options.instanceId ?? newInstanceId();
  const path = socketPathFor(
    options.runtimeDir,
    options.artifactDir,
    instanceId,
  );
  if (!path.ok) throw new Error("fixture socket path too long");
  const protocol = options.protocol ?? CONTROL_CHANNEL_PROTOCOL;
  const authProtocol =
    options.authProtocol ?? options.helloProtocol ?? protocol;
  const maxFrame = options.maxFrame ?? POST_AUTH_MAX_FRAME_BYTES;
  const ledger = new CommandLedger({ now: Date.now });
  const peers = new Set<Peer>();
  let handshakes = 0;
  let bellSeq = 0;

  const descriptor: ChannelDescriptor = {
    schemaVersion: 1,
    socketPath: path.path,
    instanceId,
    childId: options.childId,
    pid: process.pid,
    protocol,
  };

  const fixture: ChildControlFixture = {
    socketPath: path.path,
    instanceId,
    descriptor,
    received: [],
    handedOff: [],
    byes: [],
    sent: [],
    authenticated: () =>
      [...peers].filter((peer) => peer.phase === "open").length,
    handshakes: () => handshakes,
    mode: { kind: "ack" },
    bound: true,
    held: false,
    stateNack: undefined,
    activeTurnId: null,
    eventsSize: 0,
    release() {
      fixture.held = false;
      pump();
    },
    bell(eventsSize = fixture.eventsSize) {
      fixture.eventsSize = eventsSize;
      for (const peer of peers) {
        if (peer.phase === "open") {
          send(peer, { type: "bell", seq: ++bellSeq, eventsSize });
        }
      }
    },
    dropConnections() {
      for (const peer of peers) peer.socket.destroy();
    },
    async close() {
      fixture.dropConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
      removeChannelDescriptor(options.artifactDir);
    },
  };

  function send(peer: Peer, message: ChildToParentMessage): void {
    const encoded = encodeChildFrame(message, POST_AUTH_MAX_FRAME_BYTES);
    if (!encoded.ok) throw new Error(`fixture cannot encode ${message.type}`);
    if (peer.phase === "open") fixture.sent.push(message);
    if (!peer.socket.destroyed) peer.socket.write(encoded.bytes);
  }

  function closeWith(peer: Peer, reason: ByeReason): void {
    send(peer, { type: "bye", reason });
    peer.socket.end();
  }

  function onAuth(peer: Peer, message: ParentToChildMessage): void {
    const transcript = peer.transcript;
    if (message.type === "bye") {
      fixture.byes.push(message.reason);
      peer.socket.end();
      return;
    }
    if (message.type !== "auth" || !transcript) {
      closeWith(peer, "auth_failed");
      return;
    }
    if (message.v < authProtocol.min || message.v > authProtocol.max) {
      closeWith(peer, "version_mismatch");
      return;
    }
    const verified = {
      ...transcript,
      parentNonce: message.nonce,
      version: message.v,
    };
    if (!verifyClientProof(options.key, verified, message.mac)) {
      closeWith(peer, "auth_failed");
      return;
    }
    // Like the endpoint, the connection limit counts authenticated peers.
    if (fixture.authenticated() >= (options.maxConnections ?? 8)) {
      closeWith(peer, "saturated");
      return;
    }
    clearTimeout(peer.handshakeTimer);
    peer.phase = "open";
    peer.decoder.setMaxFrameBytes(maxFrame);
    send(peer, {
      type: "welcome",
      mac: serverProof(options.welcomeKey ?? options.key, verified, maxFrame),
      maxFrame,
      eventsSize: fixture.eventsSize,
    });
  }

  interface Waiter {
    readonly peer: Peer;
    readonly id: string;
  }
  const waiters = new Map<string, Waiter[]>();
  const queue: MessageCommand[] = [];
  let inFlight: string | undefined;

  function onCommand(peer: Peer, command: ControlCommand): void {
    fixture.received.push(command);
    if (command.op === "state") {
      onState(peer, command);
      return;
    }
    if (fixture.mode.kind === "drop_before_handoff") {
      fixture.mode = fixture.mode.then ?? fixture.mode;
      peer.socket.destroy();
      return;
    }
    if (fixture.mode.kind === "nack" && !ledger.snapshot(command.key)) {
      send(peer, nack(command.id, command.key, fixture.mode.code));
      return;
    }
    const begin = ledger.begin(command.key, commandPayloadDigest(command));
    switch (begin.kind) {
      case "conflict":
        send(peer, nack(command.id, command.key, "conflict"));
        return;
      case "saturated":
        send(peer, nack(command.id, command.key, "not_ready"));
        return;
      case "duplicate":
        onDuplicate(peer, command, begin.snapshot, begin.settled);
        return;
      case "dispatch":
        waiters.set(command.key, [{ peer, id: command.id }]);
        if (command.op === "abort") onAbort(command);
        else onMessage(command);
        return;
    }
  }

  function onState(peer: Peer, command: StateCommand): void {
    if (fixture.stateNack) {
      send(peer, nack(command.id, undefined, fixture.stateNack));
      return;
    }
    send(peer, {
      type: "state",
      id: command.id,
      sessionLive: fixture.bound,
      isIdle: fixture.activeTurnId === null,
      hasPendingMessages: queue.length > 0,
      compacting: fixture.held,
      activeTurnId: fixture.bound ? fixture.activeTurnId : null,
      eventsSize: fixture.eventsSize,
      ...(command.keys ? { commands: ledger.summaries(command.keys) } : {}),
    });
  }

  function onMessage(command: MessageCommand): void {
    queue.push(command);
    pump();
    if (!queue.includes(command)) return;
    for (const waiter of waiters.get(command.key) ?? []) {
      send(waiter.peer, ack(waiter.id, command.key, "deferred"));
    }
  }

  function pump(): void {
    if (fixture.held || inFlight !== undefined) return;
    const next = queue.shift();
    if (next) handOff(next);
  }

  function handOff(command: MessageCommand): void {
    const mode = fixture.mode;
    inFlight = command.key;
    fixture.handedOff.push(command);
    const finish = (outcome: LedgerOutcome) => {
      if (inFlight !== command.key) return;
      inFlight = undefined;
      settle(command.key, outcome);
      // A macrotask, like the endpoint, before the next hand-off starts.
      setImmediate(pump);
    };
    switch (mode.kind) {
      case "ack":
        finish({ state: "handed_off", startedTurn: mode.startedTurn ?? false });
        return;
      case "slow":
        setTimeout(
          () =>
            finish({
              state: "handed_off",
              startedTurn: mode.startedTurn ?? false,
            }),
          mode.ms,
        );
        return;
      case "unconfirmed":
        setTimeout(() => finish({ state: "unconfirmed" }), mode.ms ?? 0);
        return;
      case "drop_after_handoff":
        ledger.settle(command.key, { state: "handed_off", startedTurn: false });
        inFlight = undefined;
        for (const waiter of waiters.get(command.key) ?? []) {
          waiter.peer.socket.destroy();
        }
        waiters.delete(command.key);
        return;
      case "silent":
      case "nack":
      case "drop_before_handoff":
        return;
    }
  }

  function onAbort(command: AbortCommand): void {
    if (
      command.ifTurnId !== undefined &&
      command.ifTurnId !== fixture.activeTurnId
    ) {
      settle(command.key, { state: "failed", code: "precondition_failed" });
      return;
    }
    // Queued messages were never handed off; the abort supersedes them.
    for (const queued of queue.splice(0)) {
      settle(queued.key, { state: "failed", code: "aborted" });
    }
    settle(command.key, { state: "handed_off", startedTurn: false });
  }

  function settle(key: string, outcome: LedgerOutcome): void {
    ledger.settle(key, outcome);
    const pending = waiters.get(key) ?? [];
    waiters.delete(key);
    for (const waiter of pending) reply(waiter, key, outcome, "accepted");
  }

  function reply(
    waiter: Waiter,
    key: string,
    outcome: LedgerOutcome,
    status: "accepted" | "duplicate",
  ): void {
    switch (outcome.state) {
      case "handed_off":
        send(waiter.peer, {
          ...ack(waiter.id, key, status),
          startedTurn: outcome.startedTurn,
        });
        return;
      case "failed":
        send(waiter.peer, nack(waiter.id, key, outcome.code));
        return;
      case "unconfirmed":
        send(waiter.peer, ack(waiter.id, key, "unconfirmed"));
        return;
    }
  }

  /**
   * A settled duplicate gets the original outcome; a pending one waits for
   * it, answering deferred first while the message is still queued.
   */
  function onDuplicate(
    peer: Peer,
    command: KeyedCommand,
    snapshot: LedgerSnapshot,
    settled: Promise<LedgerOutcome>,
  ): void {
    const waiter = { peer, id: command.id };
    if (snapshot.state !== "pending") {
      reply(waiter, command.key, snapshot, "duplicate");
      return;
    }
    if (queue.some((queued) => queued.key === command.key)) {
      send(peer, ack(command.id, command.key, "deferred"));
    }
    void settled.then((outcome) =>
      reply(waiter, command.key, outcome, "accepted"),
    );
  }

  function onFrame(peer: Peer, value: unknown): void {
    const parsed = parseParentMessage(value);
    if (parsed.kind === "ignored") return;
    if (parsed.kind === "invalid") {
      // A correlated command gets a nack; anything else ends the connection.
      if (peer.phase === "open" && parsed.id !== undefined) {
        send(peer, {
          type: "nack",
          id: parsed.id,
          ...(parsed.key === undefined ? {} : { key: parsed.key }),
          code: parsed.code,
          applied: false,
        });
      } else {
        closeWith(peer, "invalid_frame");
      }
      return;
    }
    const message = parsed.message;
    if (peer.phase === "hello") {
      onAuth(peer, message);
      return;
    }
    if (message.type === "cmd") onCommand(peer, message);
    else if (message.type === "ping")
      send(peer, { type: "pong", id: message.id });
    else if (message.type === "bye") {
      fixture.byes.push(message.reason);
      peer.socket.end();
    }
  }

  const server: Server = createServer((socket) => {
    handshakes++;
    const peer: Peer = {
      socket,
      decoder: new ControlFrameDecoder(PRE_AUTH_MAX_FRAME_BYTES),
      phase: "hello",
    };
    socket.on("error", () => {
      /* the parent may disconnect at any point */
    });
    socket.on("close", () => {
      clearTimeout(peer.handshakeTimer);
      peers.delete(peer);
    });
    peers.add(peer);
    peer.handshakeTimer = setTimeout(() => {
      if (peer.phase === "hello") closeWith(peer, "handshake_timeout");
    }, options.handshakeTimeoutMs ?? 2_000);
    peer.handshakeTimer.unref();
    const nonce = newNonce();
    peer.transcript = {
      instance: instanceId,
      childId: options.childId,
      childNonce: nonce,
      parentNonce: "0".repeat(64),
      version: protocol.max,
    };
    send(peer, {
      type: "hello",
      v: options.helloProtocol ?? protocol,
      instance: instanceId,
      childId: options.childId,
      nonce,
    });
    socket.on("data", (chunk: Buffer) => {
      const result = peer.decoder.push(chunk);
      for (const frame of result.frames) {
        if (socket.writableEnded) return;
        if (frame.kind === "frame") onFrame(peer, frame.value);
        else closeWith(peer, "invalid_frame");
      }
      if (result.close && !socket.writableEnded) {
        closeWith(peer, "frame_too_large");
      }
    });
  });

  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(path.path, () => resolve());
  });
  server.unref();
  chmodSync(path.path, 0o600);
  if (options.writeDescriptor !== false) {
    writeChannelDescriptor(options.artifactDir, descriptor);
  }
  return fixture;
}

function nack(
  id: string,
  key: string | undefined,
  code: NackCode,
): ChildToParentMessage {
  return {
    type: "nack",
    id,
    ...(key === undefined ? {} : { key }),
    code,
    applied: false,
  };
}

function ack(
  id: string,
  key: string,
  status: AckStatus,
): Extract<ChildToParentMessage, { type: "ack" }> {
  return { type: "ack", id, key, status };
}
