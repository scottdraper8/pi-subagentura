import {
  createHash,
  createHmac,
  randomBytes,
  timingSafeEqual,
} from "node:crypto";
import { assertNever } from "./assert-never";
import { parseJsonValue } from "./json-input";

// ── Limits and identifiers ──────────────────────────────────────────────

export const CONTROL_CHANNEL_PROTOCOL: VersionRange = Object.freeze({
  min: 1,
  max: 1,
});
export const PRE_AUTH_MAX_FRAME_BYTES = 1024;
export const POST_AUTH_MAX_FRAME_BYTES = 512 * 1024;
/** The 64 KiB follow-up cap plus room for the appended completion reminder. */
export const MAX_MESSAGE_TEXT_BYTES = 80 * 1024;
export const MAX_STATE_QUERY_KEYS = 32;
/** Matches MAX_TURN_ID_LENGTH in artifact.ts; that module is not core-scoped. */
export const MAX_CHANNEL_TURN_ID_LENGTH = 256;
export const CHANNEL_KEY_BYTES = 32;

// ── Command timing ──────────────────────────────────────────────────────
// Both sides read these so their timeouts keep this order:
//   HANDOFF_CONFIRM_TIMEOUT_MS < PARENT_ACK_TIMEOUT_MS
//   every deferred ack is followed by a final reply within
//   MAX_DEFERRED_OUTCOME_MS = DEFERRED_HOLD_TIMEOUT_MS + HANDOFF_CONFIRM_TIMEOUT_MS

/**
 * How long the child waits for its own input handler to observe a hand-off
 * before replying `unconfirmed`. Generous: Pi runs input handlers only after
 * slow agent_settled and earlier input handlers finish.
 */
export const HANDOFF_CONFIRM_TIMEOUT_MS = 10_000;
/** Longest a message waits for its hand-off after a `deferred` ack. */
export const DEFERRED_HOLD_TIMEOUT_MS = 60_000;
/**
 * How long the parent waits for the first reply to a keyed command. Every
 * command is answered within the child's confirmation window or deferred.
 */
export const PARENT_ACK_TIMEOUT_MS = HANDOFF_CONFIRM_TIMEOUT_MS + 5_000;
/** After a `deferred` ack, the final ack or nack arrives within this bound. */
export const MAX_DEFERRED_OUTCOME_MS =
  DEFERRED_HOLD_TIMEOUT_MS + HANDOFF_CONFIRM_TIMEOUT_MS;
const DIGEST_BYTES = 32;
const MAX_UINT32 = 0xffff_ffff;
const MAX_PROTOCOL_VERSION = 0xffff;

export const CORRELATION_ID_PATTERN = /^[A-Za-z0-9_-]{8,64}$/;
export const COMMAND_KEY_PATTERN = /^[A-Za-z0-9_-]{16,64}$/;
export const INSTANCE_ID_PATTERN = /^[a-f0-9]{16}$/;
export const CHILD_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
const HEX_DIGEST_PATTERN = /^[a-f0-9]{64}$/;
const CHANNEL_KEY_PATTERN = /^[A-Za-z0-9_-]{43}$/;
const IGNORED_TYPE_LABEL_PATTERN = /^[a-z_]{1,32}$/;

// ── Message model ───────────────────────────────────────────────────────

export interface VersionRange {
  readonly min: number;
  readonly max: number;
}

export type DeliverAs = "steer" | "followUp";
/**
 * `unconfirmed`: the text was handed to Pi, but the child's input handler did
 * not observe it in time. It may or may not run; never resend it.
 */
export type AckStatus = "accepted" | "deferred" | "duplicate" | "unconfirmed";
/** `aborted`: an abort reached the child before this message was handed off. */
export type NackCode =
  | "invalid"
  | "too_large"
  | "conflict"
  | "precondition_failed"
  | "not_ready"
  | "unsupported_op"
  | "aborted";
export type ByeReason =
  | "frame_too_large"
  | "invalid_frame"
  | "version_mismatch"
  | "auth_failed"
  | "handshake_timeout"
  | "saturated"
  | "shutdown"
  | "other";

const DELIVER_AS: readonly DeliverAs[] = ["steer", "followUp"];
const ACK_STATUSES: readonly AckStatus[] = [
  "accepted",
  "deferred",
  "duplicate",
  "unconfirmed",
];
const NACK_CODES: readonly NackCode[] = [
  "invalid",
  "too_large",
  "conflict",
  "precondition_failed",
  "not_ready",
  "unsupported_op",
  "aborted",
];
const BYE_REASONS: readonly ByeReason[] = [
  "frame_too_large",
  "invalid_frame",
  "version_mismatch",
  "auth_failed",
  "handshake_timeout",
  "saturated",
  "shutdown",
  "other",
];

/** Child to parent, first frame on a connection. `nonce` is the child nonce. */
export interface HelloMessage {
  readonly type: "hello";
  readonly v: VersionRange;
  readonly instance: string;
  readonly childId: string;
  readonly nonce: string;
}

/** Parent to child. `nonce` is the parent nonce; `mac` is the client proof. */
export interface AuthMessage {
  readonly type: "auth";
  readonly v: number;
  readonly nonce: string;
  readonly mac: string;
}

/** Child to parent. `mac` is the server proof, which covers `maxFrame`. */
export interface WelcomeMessage {
  readonly type: "welcome";
  readonly mac: string;
  readonly maxFrame: number;
  readonly eventsSize: number;
}

export interface MessageCommand {
  readonly type: "cmd";
  readonly op: "message";
  readonly id: string;
  readonly key: string;
  readonly text: string;
  readonly deliverAs: DeliverAs;
}

export interface AbortCommand {
  readonly type: "cmd";
  readonly op: "abort";
  readonly id: string;
  readonly key: string;
  readonly ifTurnId?: string;
}

export interface StateCommand {
  readonly type: "cmd";
  readonly op: "state";
  readonly id: string;
  readonly keys?: readonly string[];
}

export type ControlCommand = MessageCommand | AbortCommand | StateCommand;
export type KeyedCommand = MessageCommand | AbortCommand;
type CommandOp = ControlCommand["op"];
const COMMAND_OPS: readonly CommandOp[] = ["message", "abort", "state"];

export interface PingMessage {
  readonly type: "ping";
  readonly id: string;
}

export interface PongMessage {
  readonly type: "pong";
  readonly id: string;
}

export interface ByeMessage {
  readonly type: "bye";
  readonly reason: ByeReason;
}

export interface AckMessage {
  readonly type: "ack";
  readonly id: string;
  readonly key: string;
  readonly status: AckStatus;
  /** Whether the hand-off started a new child turn, when known. */
  readonly startedTurn?: boolean;
}

export interface NackMessage {
  readonly type: "nack";
  readonly id: string;
  readonly key?: string;
  readonly code: NackCode;
  readonly applied: false;
}

export type CommandOutcomeSummary =
  | {
      readonly key: string;
      readonly state: "pending" | "unconfirmed" | "unknown";
    }
  | {
      readonly key: string;
      readonly state: "handed_off";
      readonly startedTurn: boolean;
    }
  | { readonly key: string; readonly state: "failed"; readonly code: NackCode };

export interface StateReply {
  readonly type: "state";
  readonly id: string;
  /**
   * False while no Pi session is bound (startup, reload): the session fields
   * are then placeholders and only `commands` and `eventsSize` are current.
   * Absent means live.
   */
  readonly sessionLive?: boolean;
  readonly isIdle: boolean;
  readonly hasPendingMessages: boolean;
  readonly compacting: boolean;
  readonly activeTurnId: string | null;
  readonly eventsSize: number;
  readonly commands?: readonly CommandOutcomeSummary[];
}

export interface BellMessage {
  readonly type: "bell";
  readonly seq: number;
  readonly eventsSize: number;
}

export type ParentToChildMessage =
  | AuthMessage
  | ControlCommand
  | PingMessage
  | ByeMessage;
export type ChildToParentMessage =
  | HelloMessage
  | WelcomeMessage
  | AckMessage
  | NackMessage
  | StateReply
  | BellMessage
  | PongMessage
  | ByeMessage;

type ParentMessageType = ParentToChildMessage["type"];
type ChildMessageType = ChildToParentMessage["type"];
const PARENT_MESSAGE_TYPES: readonly ParentMessageType[] = [
  "auth",
  "cmd",
  "ping",
  "bye",
];
const CHILD_MESSAGE_TYPES: readonly ChildMessageType[] = [
  "hello",
  "welcome",
  "ack",
  "nack",
  "state",
  "bell",
  "pong",
  "bye",
];

export type InvalidFrameCode = "invalid" | "too_large" | "unsupported_op";

export type ParseResult<T> =
  | { readonly kind: "message"; readonly message: T }
  /** A well-formed frame of a type this version does not know. */
  | { readonly kind: "ignored"; readonly type: string }
  | {
      readonly kind: "invalid";
      readonly code: InvalidFrameCode;
      readonly id?: string;
      readonly key?: string;
    };

// ── Field parsers ───────────────────────────────────────────────────────

type FrameRecord = Readonly<Record<string, unknown>>;

function asRecord(value: unknown): FrameRecord | undefined {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as FrameRecord)
    : undefined;
}

function includes<T extends string>(
  values: readonly T[],
  value: unknown,
): value is T {
  return (
    typeof value === "string" && (values as readonly string[]).includes(value)
  );
}

function patternString(value: unknown, pattern: RegExp): string | undefined {
  return typeof value === "string" && pattern.test(value) ? value : undefined;
}

function isNonNegativeInteger(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

function isUint32(value: unknown): value is number {
  return isNonNegativeInteger(value) && value <= MAX_UINT32;
}

function isProtocolVersion(value: unknown): value is number {
  return (
    isNonNegativeInteger(value) && value >= 1 && value <= MAX_PROTOCOL_VERSION
  );
}

function turnId(value: unknown): string | undefined {
  return typeof value === "string" &&
    value.length > 0 &&
    value.length <= MAX_CHANNEL_TURN_ID_LENGTH &&
    value.isWellFormed()
    ? value
    : undefined;
}

function message<T>(value: T): ParseResult<T> {
  return { kind: "message", message: value };
}

function invalid<T>(
  code: InvalidFrameCode = "invalid",
  id?: string,
  key?: string,
): ParseResult<T> {
  return {
    kind: "invalid",
    code,
    ...(id === undefined ? {} : { id }),
    ...(key === undefined ? {} : { key }),
  };
}

function ignored<T>(type: string): ParseResult<T> {
  return {
    kind: "ignored",
    type: IGNORED_TYPE_LABEL_PATTERN.test(type) ? type : "unknown",
  };
}

export function parseVersionRange(value: unknown): VersionRange | undefined {
  const record = asRecord(value);
  if (!record) return undefined;
  const { min, max } = record;
  if (!isProtocolVersion(min) || !isProtocolVersion(max) || min > max) {
    return undefined;
  }
  return { min, max };
}

/** Highest version both ranges support, or undefined when they are disjoint. */
export function negotiateVersion(
  local: VersionRange,
  remote: VersionRange,
): number | undefined {
  const high = Math.min(local.max, remote.max);
  const low = Math.max(local.min, remote.min);
  return high >= low ? high : undefined;
}

// ── Parent to child parsers ─────────────────────────────────────────────

function parseAuth(record: FrameRecord): ParseResult<AuthMessage> {
  const nonce = patternString(record.nonce, HEX_DIGEST_PATTERN);
  const mac = patternString(record.mac, HEX_DIGEST_PATTERN);
  if (!isProtocolVersion(record.v) || !nonce || !mac) return invalid();
  return message({ type: "auth", v: record.v, nonce, mac });
}

/** Validates free text without changing it; senders normalize first. */
function messageText(
  value: unknown,
):
  | { readonly ok: true; readonly text: string }
  | { readonly ok: false; readonly code: "invalid" | "too_large" } {
  if (typeof value !== "string" || !value.isWellFormed()) {
    return { ok: false, code: "invalid" };
  }
  if (value.trim().length === 0) return { ok: false, code: "invalid" };
  if (Buffer.byteLength(value, "utf8") > MAX_MESSAGE_TEXT_BYTES) {
    return { ok: false, code: "too_large" };
  }
  return { ok: true, text: value };
}

function parseMessageCommand(
  record: FrameRecord,
  id: string,
): ParseResult<MessageCommand> {
  const key = patternString(record.key, COMMAND_KEY_PATTERN);
  if (!key) return invalid("invalid", id);
  if (!includes(DELIVER_AS, record.deliverAs))
    return invalid("invalid", id, key);
  const text = messageText(record.text);
  if (!text.ok) return invalid(text.code, id, key);
  return message({
    type: "cmd",
    op: "message",
    id,
    key,
    text: text.text,
    deliverAs: record.deliverAs,
  });
}

function parseAbortCommand(
  record: FrameRecord,
  id: string,
): ParseResult<AbortCommand> {
  const key = patternString(record.key, COMMAND_KEY_PATTERN);
  if (!key) return invalid("invalid", id);
  if (record.ifTurnId === undefined) {
    return message({ type: "cmd", op: "abort", id, key });
  }
  const ifTurnId = turnId(record.ifTurnId);
  if (ifTurnId === undefined) return invalid("invalid", id, key);
  return message({ type: "cmd", op: "abort", id, key, ifTurnId });
}

function stateQueryKeys(value: unknown): readonly string[] | undefined {
  if (!Array.isArray(value) || value.length > MAX_STATE_QUERY_KEYS) {
    return undefined;
  }
  const keys: string[] = [];
  for (const entry of value) {
    const key = patternString(entry, COMMAND_KEY_PATTERN);
    if (!key) return undefined;
    keys.push(key);
  }
  return keys;
}

function parseStateCommand(
  record: FrameRecord,
  id: string,
): ParseResult<StateCommand> {
  if (record.keys === undefined)
    return message({ type: "cmd", op: "state", id });
  const keys = stateQueryKeys(record.keys);
  if (!keys) return invalid("invalid", id);
  return message({ type: "cmd", op: "state", id, keys });
}

function parseCommand(record: FrameRecord): ParseResult<ControlCommand> {
  const id = patternString(record.id, CORRELATION_ID_PATTERN);
  if (!id) return invalid();
  const op = record.op;
  if (typeof op !== "string") return invalid("invalid", id);
  if (!includes(COMMAND_OPS, op)) {
    return invalid(
      "unsupported_op",
      id,
      patternString(record.key, COMMAND_KEY_PATTERN),
    );
  }
  switch (op) {
    case "message":
      return parseMessageCommand(record, id);
    case "abort":
      return parseAbortCommand(record, id);
    case "state":
      return parseStateCommand(record, id);
    default:
      return assertNever(op);
  }
}

function parseCorrelated<T>(
  record: FrameRecord,
  build: (id: string) => T,
): ParseResult<T> {
  const id = patternString(record.id, CORRELATION_ID_PATTERN);
  return id ? message(build(id)) : invalid();
}

function parseBye(record: FrameRecord): ParseResult<ByeMessage> {
  if (typeof record.reason !== "string") return invalid();
  const reason = includes(BYE_REASONS, record.reason) ? record.reason : "other";
  return message({ type: "bye", reason });
}

/** Parses a decoded frame received by the child. */
export function parseParentMessage(
  value: unknown,
): ParseResult<ParentToChildMessage> {
  const record = asRecord(value);
  if (!record || typeof record.type !== "string") return invalid();
  const type = record.type;
  if (!includes(PARENT_MESSAGE_TYPES, type)) return ignored(type);
  switch (type) {
    case "auth":
      return parseAuth(record);
    case "cmd":
      return parseCommand(record);
    case "ping":
      return parseCorrelated(record, (id) => ({ type: "ping", id }));
    case "bye":
      return parseBye(record);
    default:
      return assertNever(type);
  }
}

// ── Child to parent parsers ─────────────────────────────────────────────

function parseHello(record: FrameRecord): ParseResult<HelloMessage> {
  const v = parseVersionRange(record.v);
  const instance = patternString(record.instance, INSTANCE_ID_PATTERN);
  const childId = patternString(record.childId, CHILD_ID_PATTERN);
  const nonce = patternString(record.nonce, HEX_DIGEST_PATTERN);
  if (!v || !instance || !childId || !nonce) return invalid();
  return message({ type: "hello", v, instance, childId, nonce });
}

function parseWelcome(record: FrameRecord): ParseResult<WelcomeMessage> {
  const mac = patternString(record.mac, HEX_DIGEST_PATTERN);
  const { maxFrame, eventsSize } = record;
  if (
    !mac ||
    !isUint32(maxFrame) ||
    maxFrame < PRE_AUTH_MAX_FRAME_BYTES ||
    !isNonNegativeInteger(eventsSize)
  ) {
    return invalid();
  }
  return message({ type: "welcome", mac, maxFrame, eventsSize });
}

function parseAck(record: FrameRecord): ParseResult<AckMessage> {
  const id = patternString(record.id, CORRELATION_ID_PATTERN);
  const key = patternString(record.key, COMMAND_KEY_PATTERN);
  const { status, startedTurn } = record;
  if (!id || !key || !includes(ACK_STATUSES, status)) return invalid();
  if (startedTurn === undefined) {
    return message({ type: "ack", id, key, status });
  }
  if (typeof startedTurn !== "boolean") return invalid();
  return message({ type: "ack", id, key, status, startedTurn });
}

function parseNack(record: FrameRecord): ParseResult<NackMessage> {
  const id = patternString(record.id, CORRELATION_ID_PATTERN);
  if (!id || !includes(NACK_CODES, record.code) || record.applied !== false) {
    return invalid();
  }
  const base = { type: "nack", id, code: record.code, applied: false } as const;
  if (record.key === undefined) return message(base);
  const key = patternString(record.key, COMMAND_KEY_PATTERN);
  return key ? message({ ...base, key }) : invalid();
}

type SummaryState = CommandOutcomeSummary["state"];
const SUMMARY_STATES: readonly SummaryState[] = [
  "pending",
  "unconfirmed",
  "unknown",
  "handed_off",
  "failed",
];

function commandSummary(value: unknown): CommandOutcomeSummary | undefined {
  const record = asRecord(value);
  const key = patternString(record?.key, COMMAND_KEY_PATTERN);
  if (!record || !key || !includes(SUMMARY_STATES, record.state)) {
    return undefined;
  }
  const state = record.state;
  switch (state) {
    case "pending":
    case "unconfirmed":
    case "unknown":
      return { key, state };
    case "handed_off":
      return typeof record.startedTurn === "boolean"
        ? { key, state, startedTurn: record.startedTurn }
        : undefined;
    case "failed":
      return includes(NACK_CODES, record.code)
        ? { key, state, code: record.code }
        : undefined;
    default:
      return assertNever(state);
  }
}

function commandSummaries(
  value: unknown,
): readonly CommandOutcomeSummary[] | undefined {
  if (!Array.isArray(value) || value.length > MAX_STATE_QUERY_KEYS) {
    return undefined;
  }
  const summaries: CommandOutcomeSummary[] = [];
  for (const entry of value) {
    const summary = commandSummary(entry);
    if (!summary) return undefined;
    summaries.push(summary);
  }
  return summaries;
}

function parseStateReply(record: FrameRecord): ParseResult<StateReply> {
  const id = patternString(record.id, CORRELATION_ID_PATTERN);
  const { isIdle, hasPendingMessages, compacting, eventsSize } = record;
  const activeTurnId =
    record.activeTurnId === null ? null : turnId(record.activeTurnId);
  if (
    !id ||
    typeof isIdle !== "boolean" ||
    typeof hasPendingMessages !== "boolean" ||
    typeof compacting !== "boolean" ||
    activeTurnId === undefined ||
    !isNonNegativeInteger(eventsSize)
  ) {
    return invalid();
  }
  const reply: StateReply = {
    type: "state",
    id,
    isIdle,
    hasPendingMessages,
    compacting,
    activeTurnId,
    eventsSize,
  };
  const { sessionLive } = record;
  if (sessionLive !== undefined && typeof sessionLive !== "boolean") {
    return invalid();
  }
  const withSession: StateReply =
    sessionLive === undefined ? reply : { ...reply, sessionLive };
  if (record.commands === undefined) return message(withSession);
  const commands = commandSummaries(record.commands);
  return commands ? message({ ...withSession, commands }) : invalid();
}

function parseBell(record: FrameRecord): ParseResult<BellMessage> {
  const { seq, eventsSize } = record;
  if (!isNonNegativeInteger(seq) || !isNonNegativeInteger(eventsSize)) {
    return invalid();
  }
  return message({ type: "bell", seq, eventsSize });
}

/** Parses a decoded frame received by the parent. */
export function parseChildMessage(
  value: unknown,
): ParseResult<ChildToParentMessage> {
  const record = asRecord(value);
  if (!record || typeof record.type !== "string") return invalid();
  const type = record.type;
  if (!includes(CHILD_MESSAGE_TYPES, type)) return ignored(type);
  switch (type) {
    case "hello":
      return parseHello(record);
    case "welcome":
      return parseWelcome(record);
    case "ack":
      return parseAck(record);
    case "nack":
      return parseNack(record);
    case "state":
      return parseStateReply(record);
    case "bell":
      return parseBell(record);
    case "pong":
      return parseCorrelated(record, (id) => ({ type: "pong", id }));
    case "bye":
      return parseBye(record);
    default:
      return assertNever(type);
  }
}

// ── Framing ─────────────────────────────────────────────────────────────

const NEWLINE = 0x0a;

export type DecodedFrame =
  | { readonly kind: "frame"; readonly value: unknown }
  | {
      readonly kind: "malformed";
      readonly reason: "invalid_utf8" | "invalid_json";
    };

export interface DecodeResult {
  readonly frames: readonly DecodedFrame[];
  /** Set when the peer must be sent `bye` and disconnected. */
  readonly close?: "frame_too_large";
}

function isBlankLine(line: Uint8Array): boolean {
  return line.every((byte) => byte === 0x20 || byte === 0x09 || byte === 0x0d);
}

/**
 * Byte-split NDJSON: lines are split on 0x0A before UTF-8 decoding, so a
 * multi-byte character split across reads never reaches the decoder in pieces.
 * A byte-order mark is kept, which makes the frame malformed JSON.
 */
export class ControlFrameDecoder {
  #pending: Buffer[] = [];
  #pendingBytes = 0;
  #maxFrameBytes: number;
  #closed = false;
  readonly #utf8 = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

  constructor(maxFrameBytes: number) {
    this.#maxFrameBytes = maxFrameBytes;
  }

  get bufferedBytes(): number {
    return this.#pendingBytes;
  }

  get closed(): boolean {
    return this.#closed;
  }

  /** Raise the limit after authentication; it applies to the buffered tail. */
  setMaxFrameBytes(maxFrameBytes: number): void {
    this.#maxFrameBytes = maxFrameBytes;
  }

  push(chunk: Uint8Array): DecodeResult {
    if (this.#closed) return { frames: [] };
    const frames: DecodedFrame[] = [];
    let start = 0;
    let newline = chunk.indexOf(NEWLINE, start);
    while (newline !== -1) {
      const lineBytes = this.#pendingBytes + newline - start;
      if (lineBytes > this.#maxFrameBytes) return this.#close(frames);
      const line = Buffer.concat([
        ...this.#pending,
        chunk.subarray(start, newline),
      ]);
      this.#pending = [];
      this.#pendingBytes = 0;
      const frame = this.#decodeLine(line);
      if (frame) frames.push(frame);
      start = newline + 1;
      newline = chunk.indexOf(NEWLINE, start);
    }
    const tail = chunk.subarray(start);
    if (this.#pendingBytes + tail.length > this.#maxFrameBytes) {
      return this.#close(frames);
    }
    if (tail.length > 0) {
      // Copy: callers may reuse their read buffer after push returns.
      this.#pending.push(Buffer.from(tail));
      this.#pendingBytes += tail.length;
    }
    return { frames };
  }

  #close(frames: DecodedFrame[]): DecodeResult {
    this.#closed = true;
    this.#pending = [];
    this.#pendingBytes = 0;
    return { frames, close: "frame_too_large" };
  }

  #decodeLine(line: Buffer): DecodedFrame | undefined {
    if (isBlankLine(line)) return undefined;
    let text: string;
    try {
      text = this.#utf8.decode(line);
    } catch {
      // Fatal decoding throws only for invalid UTF-8; report it per frame.
      return { kind: "malformed", reason: "invalid_utf8" };
    }
    try {
      return { kind: "frame", value: parseJsonValue(text) };
    } catch {
      // JSON.parse throws only SyntaxError for a string argument.
      return { kind: "malformed", reason: "invalid_json" };
    }
  }
}

export type EncodeResult =
  | { readonly ok: true; readonly bytes: Buffer }
  | { readonly ok: false; readonly reason: "invalid" | "too_large" };

function encodeParsed<T>(
  parsed: ParseResult<T>,
  maxFrameBytes: number,
): EncodeResult {
  if (parsed.kind !== "message") {
    const tooLarge = parsed.kind === "invalid" && parsed.code === "too_large";
    return { ok: false, reason: tooLarge ? "too_large" : "invalid" };
  }
  const bytes = Buffer.from(`${JSON.stringify(parsed.message)}\n`, "utf8");
  if (bytes.length - 1 > maxFrameBytes)
    return { ok: false, reason: "too_large" };
  return { ok: true, bytes };
}

/**
 * Encodes the canonical form of an outgoing frame. The receiver's own parser
 * validates it first, so a peer is never sent a frame it must reject.
 */
export function encodeParentFrame(
  value: ParentToChildMessage,
  maxFrameBytes: number,
): EncodeResult {
  return encodeParsed(parseParentMessage(value), maxFrameBytes);
}

export function encodeChildFrame(
  value: ChildToParentMessage,
  maxFrameBytes: number,
): EncodeResult {
  return encodeParsed(parseChildMessage(value), maxFrameBytes);
}

export type NormalizedText =
  | { readonly ok: true; readonly text: string }
  | { readonly ok: false; readonly reason: "empty" | "too_large" };

/** Replaces lone surrogates with U+FFFD and enforces the wire text bounds. */
export function normalizeCommandText(text: string): NormalizedText {
  const wellFormed = text.toWellFormed();
  if (wellFormed.trim().length === 0) return { ok: false, reason: "empty" };
  if (Buffer.byteLength(wellFormed, "utf8") > MAX_MESSAGE_TEXT_BYTES) {
    return { ok: false, reason: "too_large" };
  }
  return { ok: true, text: wellFormed };
}

/** JSON escapes one control byte as `\u00XX`; nothing well-formed grows more. */
const MAX_JSON_ESCAPE_EXPANSION = 6;
const MESSAGE_ENVELOPE_BYTES = Buffer.byteLength(
  `${JSON.stringify({
    type: "cmd",
    op: "message",
    id: "i".repeat(64),
    key: "k".repeat(64),
    text: "",
    deliverAs: "followUp",
  } satisfies MessageCommand)}\n`,
  "utf8",
);

/** Upper bound for an encoded message command carrying `textBytes` of text. */
export function messageCommandFrameBound(textBytes: number): number {
  return MESSAGE_ENVELOPE_BYTES + MAX_JSON_ESCAPE_EXPANSION * textBytes;
}

// ── Keys, identifiers, and authentication ───────────────────────────────

export function newChannelKey(): Buffer {
  return randomBytes(CHANNEL_KEY_BYTES);
}

export function encodeChannelKey(key: Buffer): string {
  assertChannelKey(key);
  return key.toString("base64url");
}

export function parseChannelKey(value: unknown): Buffer | undefined {
  if (typeof value !== "string" || !CHANNEL_KEY_PATTERN.test(value)) {
    return undefined;
  }
  const key = Buffer.from(value, "base64url");
  // Reject non-canonical trailing bits so one key has exactly one encoding.
  return key.length === CHANNEL_KEY_BYTES && key.toString("base64url") === value
    ? key
    : undefined;
}

function assertChannelKey(key: Buffer): void {
  if (key.length !== CHANNEL_KEY_BYTES) {
    throw new Error("Control channel key must be 32 bytes");
  }
}

export function newNonce(): string {
  return randomBytes(DIGEST_BYTES).toString("hex");
}

export function newInstanceId(): string {
  return randomBytes(8).toString("hex");
}

export function newCorrelationId(): string {
  return randomBytes(12).toString("base64url");
}

export function newCommandKey(): string {
  return randomBytes(24).toString("base64url");
}

function uint32(value: number): Buffer {
  const bytes = Buffer.alloc(4);
  bytes.writeUInt32BE(value);
  return bytes;
}

/** Domain label followed by 4-byte big-endian length-prefixed fields. */
function transcript(label: string, fields: readonly Buffer[]): Buffer {
  const parts: Buffer[] = [Buffer.from(`${label}\0`, "utf8")];
  for (const field of fields) parts.push(uint32(field.length), field);
  return Buffer.concat(parts);
}

function hexDigest(value: string, name: string): Buffer {
  if (!HEX_DIGEST_PATTERN.test(value)) {
    throw new Error(`Invalid control channel ${name}`);
  }
  return Buffer.from(value, "hex");
}

export interface HandshakeTranscript {
  readonly instance: string;
  readonly childId: string;
  readonly childNonce: string;
  readonly parentNonce: string;
  readonly version: number;
}

const CLIENT_PROOF_LABEL = "pisa/ch/v1/client";
const SERVER_PROOF_LABEL = "pisa/ch/v1/server";

function handshakeFields(t: HandshakeTranscript): Buffer[] {
  if (!isProtocolVersion(t.version)) {
    throw new Error("Invalid control channel version");
  }
  return [
    Buffer.from(t.instance, "utf8"),
    Buffer.from(t.childId, "utf8"),
    hexDigest(t.childNonce, "child nonce"),
    hexDigest(t.parentNonce, "parent nonce"),
    uint32(t.version),
  ];
}

/** Exact bytes the parent's `auth.mac` authenticates. */
export function clientProofInput(t: HandshakeTranscript): Buffer {
  return transcript(CLIENT_PROOF_LABEL, handshakeFields(t));
}

/** Exact bytes the child's `welcome.mac` authenticates, including maxFrame. */
export function serverProofInput(
  t: HandshakeTranscript,
  maxFrame: number,
): Buffer {
  if (!isUint32(maxFrame)) throw new Error("Invalid control channel maxFrame");
  return transcript(SERVER_PROOF_LABEL, [
    ...handshakeFields(t),
    uint32(maxFrame),
  ]);
}

function hmac(key: Buffer, input: Buffer): Buffer {
  assertChannelKey(key);
  return createHmac("sha256", key).update(input).digest();
}

/** The parent's `auth.mac`. */
export function clientProof(key: Buffer, t: HandshakeTranscript): string {
  return hmac(key, clientProofInput(t)).toString("hex");
}

/** The child's `welcome.mac`; binds the advertised frame limit. */
export function serverProof(
  key: Buffer,
  t: HandshakeTranscript,
  maxFrame: number,
): string {
  return hmac(key, serverProofInput(t, maxFrame)).toString("hex");
}

function macMatches(expected: Buffer, received: unknown): boolean {
  if (typeof received !== "string" || !HEX_DIGEST_PATTERN.test(received)) {
    return false;
  }
  const actual = Buffer.from(received, "hex");
  // timingSafeEqual throws on a length mismatch; check first.
  return actual.length === expected.length && timingSafeEqual(actual, expected);
}

export function verifyClientProof(
  key: Buffer,
  t: HandshakeTranscript,
  mac: unknown,
): boolean {
  return macMatches(hmac(key, clientProofInput(t)), mac);
}

export function verifyServerProof(
  key: Buffer,
  t: HandshakeTranscript,
  maxFrame: number,
  mac: unknown,
): boolean {
  if (!isUint32(maxFrame)) return false;
  return macMatches(hmac(key, serverProofInput(t, maxFrame)), mac);
}

function sha256(label: string, fields: readonly string[]): Buffer {
  const encoded = fields.map((field) => Buffer.from(field, "utf8"));
  return createHash("sha256").update(transcript(label, encoded)).digest();
}

/** Identifies a command's effect; a reused key with another digest conflicts. */
export function commandPayloadDigest(command: KeyedCommand): string {
  switch (command.op) {
    case "message":
      return sha256("pisa/ch/v1/payload", [
        command.op,
        command.deliverAs,
        command.text,
      ]).toString("hex");
    case "abort":
      return sha256("pisa/ch/v1/payload", [
        command.op,
        command.ifTurnId === undefined ? "-" : `+${command.ifTurnId}`,
      ]).toString("hex");
    default:
      return assertNever(command);
  }
}

// ── Command ledger ──────────────────────────────────────────────────────

export const COMMAND_LEDGER_CAPACITY = 256;
export const COMMAND_LEDGER_TTL_MS = 10 * 60 * 1000;
/** Longer than the parent's 10 s retry window; live retries stay recorded. */
export const COMMAND_LEDGER_MIN_EVICTION_AGE_MS = 30 * 1000;

export type LedgerOutcome =
  | { readonly state: "handed_off"; readonly startedTurn: boolean }
  | { readonly state: "failed"; readonly code: NackCode }
  /** Handed to Pi, but the input confirmation timed out. Never re-dispatched. */
  | { readonly state: "unconfirmed" };
export type LedgerSnapshot = { readonly state: "pending" } | LedgerOutcome;

export type LedgerBeginResult =
  /** Recorded as pending; the caller performs the single hand-off. */
  | { readonly kind: "dispatch" }
  | {
      readonly kind: "duplicate";
      readonly snapshot: LedgerSnapshot;
      /** Resolves for every waiter once the original entry settles. */
      readonly settled: Promise<LedgerOutcome>;
    }
  | { readonly kind: "conflict" }
  /** Every entry is pending or settled too recently to evict safely. */
  | { readonly kind: "saturated" };

interface LedgerEntry {
  readonly digest: string;
  snapshot: LedgerSnapshot;
  settledAt: number | undefined;
  readonly settled: Promise<LedgerOutcome>;
  readonly resolve: (outcome: LedgerOutcome) => void;
}

export interface CommandLedgerOptions {
  readonly now: () => number;
  readonly capacity?: number;
  readonly ttlMs?: number;
}

/**
 * Records each key before the hand-off so a retried key is dispatched at most
 * once per ledger. Pending entries never expire or get evicted: forgetting one
 * would let a retry dispatch the same command twice.
 */
export class CommandLedger {
  readonly #entries = new Map<string, LedgerEntry>();
  readonly #now: () => number;
  readonly #capacity: number;
  readonly #ttlMs: number;

  constructor(options: CommandLedgerOptions) {
    this.#now = options.now;
    this.#capacity = options.capacity ?? COMMAND_LEDGER_CAPACITY;
    this.#ttlMs = options.ttlMs ?? COMMAND_LEDGER_TTL_MS;
  }

  get size(): number {
    return this.#entries.size;
  }

  begin(key: string, digest: string): LedgerBeginResult {
    this.#prune();
    const existing = this.#entries.get(key);
    if (existing) {
      if (existing.digest !== digest) return { kind: "conflict" };
      return {
        kind: "duplicate",
        snapshot: existing.snapshot,
        settled: existing.settled,
      };
    }
    if (this.#entries.size >= this.#capacity && !this.#evictOldestSettled()) {
      return { kind: "saturated" };
    }
    const { promise, resolve } = Promise.withResolvers<LedgerOutcome>();
    this.#entries.set(key, {
      digest,
      snapshot: { state: "pending" },
      settledAt: undefined,
      settled: promise,
      resolve,
    });
    return { kind: "dispatch" };
  }

  /** Settles a pending entry; false when the key is unknown or already settled. */
  settle(key: string, outcome: LedgerOutcome): boolean {
    const entry = this.#entries.get(key);
    if (!entry || entry.snapshot.state !== "pending") return false;
    entry.snapshot = outcome;
    entry.settledAt = this.#now();
    // Re-insert so settled entries iterate in settlement order for eviction.
    this.#entries.delete(key);
    this.#entries.set(key, entry);
    entry.resolve(outcome);
    return true;
  }

  snapshot(key: string): LedgerSnapshot | undefined {
    this.#prune();
    return this.#entries.get(key)?.snapshot;
  }

  pendingKeys(): string[] {
    return [...this.#entries]
      .filter(([, entry]) => entry.snapshot.state === "pending")
      .map(([key]) => key);
  }

  summaries(keys: readonly string[]): CommandOutcomeSummary[] {
    this.#prune();
    return keys.map((key) => summarize(key, this.#entries.get(key)?.snapshot));
  }

  #prune(): void {
    const now = this.#now();
    for (const [key, entry] of this.#entries) {
      if (
        entry.settledAt !== undefined &&
        now - entry.settledAt >= this.#ttlMs
      ) {
        this.#entries.delete(key);
      }
    }
  }

  /** Settled entries iterate in settlement order, so the first is the oldest. */
  #evictOldestSettled(): boolean {
    const now = this.#now();
    for (const [key, entry] of this.#entries) {
      if (entry.settledAt === undefined) continue;
      if (now - entry.settledAt < COMMAND_LEDGER_MIN_EVICTION_AGE_MS) {
        return false;
      }
      this.#entries.delete(key);
      return true;
    }
    return false;
  }
}

function summarize(
  key: string,
  snapshot: LedgerSnapshot | undefined,
): CommandOutcomeSummary {
  if (!snapshot) return { key, state: "unknown" };
  switch (snapshot.state) {
    case "pending":
      return { key, state: "pending" };
    case "handed_off":
      return { key, state: "handed_off", startedTurn: snapshot.startedTurn };
    case "failed":
      return { key, state: "failed", code: snapshot.code };
    case "unconfirmed":
      return { key, state: "unconfirmed" };
    default:
      return assertNever(snapshot);
  }
}
