import { createHash, randomBytes } from "node:crypto";
import {
  closeSync,
  constants,
  fstatSync,
  lstatSync,
  mkdirSync,
  openSync,
  readSync,
  renameSync,
  rmSync,
  unlinkSync,
  writeFileSync,
  writeSync,
  type Stats,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";
import {
  CHANNEL_KEY_BYTES,
  CHILD_ID_PATTERN,
  INSTANCE_ID_PATTERN,
  parseVersionRange,
  type VersionRange,
} from "./control-channel-protocol";
import { parseJsonValue } from "./json-input";

/** Below the 104-byte macOS and 108-byte Linux `sun_path` limits. */
export const MAX_SOCKET_PATH_BYTES = 100;
const SOCKET_HASH_HEX_CHARS = 12;
export const SOCKET_NAME_PATTERN = /^[a-f0-9]{12}-[a-f0-9]{16}\.sock$/;
const SOCKET_NAME_BYTES = SOCKET_HASH_HEX_CHARS + 1 + 16 + ".sock".length;
const RUNTIME_DIR_NAME = "pi-subagentura";
export const CHANNEL_DESCRIPTOR_FILE = "channel.json";
const CHANNEL_DESCRIPTOR_SCHEMA_VERSION = 1;
const MAX_DESCRIPTOR_BYTES = 4096;
const CHANNEL_KEY_DIRECTORY = ".control-channel-keys";
const KEY_NAME_HEX_CHARS = 32;

type ErrnoCode = string | undefined;

function errnoCode(error: unknown): ErrnoCode {
  return (error as NodeJS.ErrnoException | undefined)?.code;
}

/**
 * File system errors (EACCES, ENOTDIR, EPERM, ...) become a reported reason so
 * every check returns a result; anything without an errno code is a bug.
 */
function rethrowUnlessErrno(error: unknown): void {
  if (typeof errnoCode(error) !== "string") throw error;
}

// ── Platform and private directories ────────────────────────────────────

export type PlatformSupport =
  | { readonly supported: true; readonly uid: number }
  | { readonly supported: false; readonly reason: "unsupported_platform" };

/** Unix sockets with uid checks only; Windows named pipes are out of scope. */
export function controlChannelPlatform(
  platform: NodeJS.Platform,
  uid: number | undefined,
): PlatformSupport {
  if (platform === "win32" || uid === undefined) {
    return { supported: false, reason: "unsupported_platform" };
  }
  return { supported: true, uid };
}

export type DirectoryRejection =
  | "path_too_long"
  | "missing_parent"
  | "missing"
  | "symlink"
  | "not_directory"
  | "wrong_owner"
  | "insecure_mode"
  | "io_error";

function privateMetadataRejection(
  metadata: Stats,
  uid: number,
): "wrong_owner" | "insecure_mode" | undefined {
  if (metadata.uid !== uid) return "wrong_owner";
  if ((metadata.mode & 0o077) !== 0) return "insecure_mode";
  return undefined;
}

/** Accepts only a real directory owned by `uid` with no group/other bits. */
export function checkPrivateDirectory(
  path: string,
  uid: number,
): DirectoryRejection | undefined {
  let metadata: Stats;
  try {
    metadata = lstatSync(path);
  } catch (error) {
    if (errnoCode(error) === "ENOENT") return "missing";
    rethrowUnlessErrno(error);
    return "io_error";
  }
  if (metadata.isSymbolicLink()) return "symlink";
  if (!metadata.isDirectory()) return "not_directory";
  return privateMetadataRejection(metadata, uid);
}

/** Creates `path` (not its parents) as 0700, then validates it with lstat. */
export function ensurePrivateDirectory(
  path: string,
  uid: number,
): DirectoryRejection | undefined {
  try {
    mkdirSync(path, { mode: 0o700 });
  } catch (error) {
    const code = errnoCode(error);
    if (code === "ENOENT" || code === "ENOTDIR") return "missing_parent";
    if (code !== "EEXIST") {
      rethrowUnlessErrno(error);
      return "io_error";
    }
  }
  return checkPrivateDirectory(path, uid);
}

// ── Runtime directory selection ─────────────────────────────────────────

export interface RuntimeDirectoryInputs {
  readonly platform: NodeJS.Platform;
  readonly uid: number | undefined;
  readonly xdgRuntimeDir: string | undefined;
  readonly tmpdir: string;
  readonly systemTmpdir: string;
}

export function defaultRuntimeDirectoryInputs(): RuntimeDirectoryInputs {
  return {
    platform: process.platform,
    uid: process.getuid?.(),
    xdgRuntimeDir: process.env.XDG_RUNTIME_DIR,
    tmpdir: tmpdir(),
    systemTmpdir: "/tmp",
  };
}

export function runtimeDirectoryCandidates(
  inputs: Pick<
    RuntimeDirectoryInputs,
    "xdgRuntimeDir" | "tmpdir" | "systemTmpdir"
  >,
  uid: number,
): string[] {
  const candidates: string[] = [];
  if (inputs.xdgRuntimeDir && isAbsolute(inputs.xdgRuntimeDir)) {
    candidates.push(join(inputs.xdgRuntimeDir, RUNTIME_DIR_NAME));
  }
  for (const root of [inputs.tmpdir, inputs.systemTmpdir]) {
    if (isAbsolute(root)) candidates.push(join(root, `pisa-${uid}`));
  }
  return [...new Set(candidates.map((candidate) => resolve(candidate)))];
}

export interface CandidateRejection {
  readonly candidate: string;
  readonly reason: DirectoryRejection;
}

export type RuntimeDirectorySelection =
  | {
      readonly ok: true;
      readonly dir: string;
      readonly rejected: readonly CandidateRejection[];
    }
  | {
      readonly ok: false;
      readonly reason: "unsupported_platform" | "path_too_long" | "unavailable";
      readonly rejected: readonly CandidateRejection[];
    };

function fitsSocketBudget(dir: string): boolean {
  return (
    Buffer.byteLength(dir, "utf8") + 1 + SOCKET_NAME_BYTES <=
    MAX_SOCKET_PATH_BYTES
  );
}

/**
 * Picks the first candidate that fits the socket path budget and is a private
 * directory. On BSD and macOS, socket file modes are not enforced on connect;
 * the 0700 directory is the access boundary.
 */
export function selectRuntimeDirectory(
  inputs: RuntimeDirectoryInputs,
): RuntimeDirectorySelection {
  const platform = controlChannelPlatform(inputs.platform, inputs.uid);
  if (!platform.supported) {
    return { ok: false, reason: platform.reason, rejected: [] };
  }
  const rejected: CandidateRejection[] = [];
  for (const candidate of runtimeDirectoryCandidates(inputs, platform.uid)) {
    const reason = fitsSocketBudget(candidate)
      ? ensurePrivateDirectory(candidate, platform.uid)
      : "path_too_long";
    if (reason === undefined) return { ok: true, dir: candidate, rejected };
    rejected.push({ candidate, reason });
  }
  const allTooLong =
    rejected.length > 0 &&
    rejected.every((rejection) => rejection.reason === "path_too_long");
  return {
    ok: false,
    reason: allTooLong ? "path_too_long" : "unavailable",
    rejected,
  };
}

// ── Socket naming and unlink safety ─────────────────────────────────────

/** First 12 hex chars of sha256 over a domain label and the resolved path. */
export function socketNameHash(artifactDir: string): string {
  return createHash("sha256")
    .update(`pisa/sock/v1\0${resolve(artifactDir)}`, "utf8")
    .digest("hex")
    .slice(0, SOCKET_HASH_HEX_CHARS);
}

export function socketFileName(
  artifactDir: string,
  instanceId: string,
): string {
  if (!INSTANCE_ID_PATTERN.test(instanceId)) {
    throw new Error("Invalid control channel instance id");
  }
  return `${socketNameHash(artifactDir)}-${instanceId}.sock`;
}

export type SocketPathResult =
  | { readonly ok: true; readonly path: string }
  | { readonly ok: false; readonly reason: "path_too_long" };

export function socketPathFor(
  runtimeDir: string,
  artifactDir: string,
  instanceId: string,
): SocketPathResult {
  const path = join(
    resolve(runtimeDir),
    socketFileName(artifactDir, instanceId),
  );
  return Buffer.byteLength(path, "utf8") <= MAX_SOCKET_PATH_BYTES
    ? { ok: true, path }
    : { ok: false, reason: "path_too_long" };
}

export type SocketUnlinkCheck =
  | { readonly safe: true }
  | {
      readonly safe: false;
      readonly reason:
        | "runtime_dir_invalid"
        | "outside_runtime_dir"
        | "bad_name"
        | "missing"
        | "not_socket"
        | "wrong_owner"
        | "io_error";
    };

/**
 * A socket may be unlinked only when it is a direct child of a validated
 * runtime directory, has the generated name shape, is a socket, and is ours.
 */
export function checkSocketUnlinkSafety(
  path: string,
  runtimeDir: string,
  uid: number,
): SocketUnlinkCheck {
  const resolvedDir = resolve(runtimeDir);
  if (checkPrivateDirectory(resolvedDir, uid) !== undefined) {
    return { safe: false, reason: "runtime_dir_invalid" };
  }
  const target = resolve(path);
  if (dirname(target) !== resolvedDir) {
    return { safe: false, reason: "outside_runtime_dir" };
  }
  if (!SOCKET_NAME_PATTERN.test(basename(target))) {
    return { safe: false, reason: "bad_name" };
  }
  const socket = checkOwnedSocket(target, uid);
  return socket.ok ? { safe: true } : { safe: false, reason: socket.reason };
}

export function unlinkSocketIfSafe(
  path: string,
  runtimeDir: string,
  uid: number,
): SocketUnlinkCheck {
  const check = checkSocketUnlinkSafety(path, runtimeDir, uid);
  if (!check.safe) return check;
  try {
    unlinkSync(resolve(path));
  } catch (error) {
    if (errnoCode(error) === "ENOENT")
      return { safe: false, reason: "missing" };
    rethrowUnlessErrno(error);
    return { safe: false, reason: "io_error" };
  }
  return check;
}

export type OwnedSocketCheck =
  | { readonly ok: true }
  | {
      readonly ok: false;
      readonly reason: "missing" | "not_socket" | "wrong_owner" | "io_error";
    };

/** lstat check that `path` is a socket owned by `uid`. */
export function checkOwnedSocket(path: string, uid: number): OwnedSocketCheck {
  let metadata: Stats;
  try {
    metadata = lstatSync(path);
  } catch (error) {
    if (errnoCode(error) === "ENOENT") return { ok: false, reason: "missing" };
    rethrowUnlessErrno(error);
    return { ok: false, reason: "io_error" };
  }
  if (!metadata.isSocket()) return { ok: false, reason: "not_socket" };
  if (metadata.uid !== uid) return { ok: false, reason: "wrong_owner" };
  return { ok: true };
}

// ── Bounded private file reads ──────────────────────────────────────────

export type PrivateFileRejection =
  | "missing"
  | "symlink"
  | "not_file"
  | "wrong_owner"
  | "insecure_mode"
  | "too_large"
  | "io_error";

type PrivateFileRead =
  | { readonly ok: true; readonly bytes: Buffer }
  | { readonly ok: false; readonly reason: PrivateFileRejection };

const NO_FOLLOW_READ_FLAGS =
  constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK;

function openNoFollow(path: string): number | PrivateFileRejection {
  try {
    return openSync(path, NO_FOLLOW_READ_FLAGS);
  } catch (error) {
    const code = errnoCode(error);
    if (code === "ENOENT") return "missing";
    // O_NOFOLLOW reports a final-component symlink as ELOOP (EMLINK on BSD).
    if (code === "ELOOP" || code === "EMLINK") return "symlink";
    rethrowUnlessErrno(error);
    return "io_error";
  }
}

function readUpTo(descriptor: number, limit: number): Buffer {
  const buffer = Buffer.alloc(limit + 1);
  let offset = 0;
  while (offset < buffer.length) {
    const read = readSync(
      descriptor,
      buffer,
      offset,
      buffer.length - offset,
      null,
    );
    if (read === 0) break;
    offset += read;
  }
  return buffer.subarray(0, offset);
}

/** Opens without following links and checks type, owner, mode, and size. */
function readPrivateFile(
  path: string,
  uid: number,
  maxBytes: number,
): PrivateFileRead {
  const descriptor = openNoFollow(path);
  if (typeof descriptor === "string") return { ok: false, reason: descriptor };
  try {
    return readOpenPrivateFile(descriptor, uid, maxBytes);
  } catch (error) {
    rethrowUnlessErrno(error);
    return { ok: false, reason: "io_error" };
  } finally {
    closeSync(descriptor);
  }
}

function readOpenPrivateFile(
  descriptor: number,
  uid: number,
  maxBytes: number,
): PrivateFileRead {
  const metadata = fstatSync(descriptor);
  if (!metadata.isFile()) return { ok: false, reason: "not_file" };
  const rejection = privateMetadataRejection(metadata, uid);
  if (rejection) return { ok: false, reason: rejection };
  if (metadata.size > maxBytes) return { ok: false, reason: "too_large" };
  const bytes = readUpTo(descriptor, maxBytes);
  // The file can grow between fstat and read.
  if (bytes.length > maxBytes) return { ok: false, reason: "too_large" };
  return { ok: true, bytes };
}

// ── Endpoint descriptor ─────────────────────────────────────────────────

export interface ChannelDescriptor {
  readonly schemaVersion: typeof CHANNEL_DESCRIPTOR_SCHEMA_VERSION;
  readonly socketPath: string;
  readonly instanceId: string;
  readonly childId: string;
  readonly pid: number;
  readonly protocol: VersionRange;
}

function socketPathMatches(
  socketPath: unknown,
  instanceId: string,
): socketPath is string {
  if (typeof socketPath !== "string" || !isAbsolute(socketPath)) return false;
  if (Buffer.byteLength(socketPath, "utf8") > MAX_SOCKET_PATH_BYTES) {
    return false;
  }
  const name = basename(socketPath);
  return SOCKET_NAME_PATTERN.test(name) && name.endsWith(`-${instanceId}.sock`);
}

/** Unknown fields are ignored so later writers can extend the descriptor. */
export function parseChannelDescriptor(
  value: unknown,
): ChannelDescriptor | undefined {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return undefined;
  }
  const raw = value as Readonly<Record<string, unknown>>;
  const { socketPath, instanceId, childId, pid } = raw;
  const protocol = parseVersionRange(raw.protocol);
  if (
    raw.schemaVersion !== CHANNEL_DESCRIPTOR_SCHEMA_VERSION ||
    typeof instanceId !== "string" ||
    !INSTANCE_ID_PATTERN.test(instanceId) ||
    !socketPathMatches(socketPath, instanceId) ||
    typeof childId !== "string" ||
    !CHILD_ID_PATTERN.test(childId) ||
    typeof pid !== "number" ||
    !Number.isSafeInteger(pid) ||
    pid < 1 ||
    !protocol
  ) {
    return undefined;
  }
  return {
    schemaVersion: CHANNEL_DESCRIPTOR_SCHEMA_VERSION,
    socketPath,
    instanceId,
    childId,
    pid,
    protocol,
  };
}

export function channelDescriptorPath(artifactDir: string): string {
  return join(resolve(artifactDir), CHANNEL_DESCRIPTOR_FILE);
}

/** Atomic replace: a reader sees the previous descriptor or this one. */
export function writeChannelDescriptor(
  artifactDir: string,
  descriptor: ChannelDescriptor,
): void {
  const canonical = parseChannelDescriptor(descriptor);
  if (!canonical) throw new Error("Invalid control channel descriptor");
  const path = channelDescriptorPath(artifactDir);
  const temporaryPath = `${path}.${randomBytes(8).toString("hex")}.tmp`;
  try {
    writeFileSync(temporaryPath, JSON.stringify(canonical), {
      encoding: "utf8",
      mode: 0o600,
      flag: "wx",
    });
    renameSync(temporaryPath, path);
  } catch (error) {
    rmSync(temporaryPath, { force: true });
    throw error;
  }
}

export type DescriptorReadResult =
  | { readonly ok: true; readonly descriptor: ChannelDescriptor }
  | { readonly ok: false; readonly reason: PrivateFileRejection | "invalid" };

const strictUtf8 = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

function parseDescriptorBytes(bytes: Buffer): ChannelDescriptor | undefined {
  let text: string;
  try {
    text = strictUtf8.decode(bytes);
  } catch {
    // Fatal decoding throws only for invalid UTF-8.
    return undefined;
  }
  try {
    return parseChannelDescriptor(parseJsonValue(text));
  } catch {
    // JSON.parse throws only SyntaxError for a string argument.
    return undefined;
  }
}

export function readChannelDescriptor(
  artifactDir: string,
  uid: number,
): DescriptorReadResult {
  const read = readPrivateFile(
    channelDescriptorPath(artifactDir),
    uid,
    MAX_DESCRIPTOR_BYTES,
  );
  if (!read.ok) return read;
  const descriptor = parseDescriptorBytes(read.bytes);
  return descriptor
    ? { ok: true, descriptor }
    : { ok: false, reason: "invalid" };
}

export function removeChannelDescriptor(artifactDir: string): void {
  rmSync(channelDescriptorPath(artifactDir), { force: true });
}

// ── Parent-private channel key ──────────────────────────────────────────

export type ChannelKeyDirectoryResult =
  | { readonly ok: true; readonly dir: string }
  | { readonly ok: false; readonly reason: "unexpected_layout" };

/**
 * Beside the artifacts root rather than inside it: artifact listing and TTL
 * cleanup treat every directory in that root as an artifact. Only the
 * `<session>/artifacts/<id>` layout has a known parent-private sibling.
 */
export function defaultChannelKeyDirectory(
  artifactDir: string,
): ChannelKeyDirectoryResult {
  const artifactsRoot = dirname(resolve(artifactDir));
  if (basename(artifactsRoot) !== "artifacts") {
    return { ok: false, reason: "unexpected_layout" };
  }
  return { ok: true, dir: join(dirname(artifactsRoot), CHANNEL_KEY_DIRECTORY) };
}

export function channelKeyPath(keyDir: string, artifactDir: string): string {
  const name = createHash("sha256")
    .update(`pisa/key/v1\0${resolve(artifactDir)}`, "utf8")
    .digest("hex")
    .slice(0, KEY_NAME_HEX_CHARS);
  return join(resolve(keyDir), `${name}.key`);
}

/** Exclusive create; an existing key file is never overwritten. */
export function writeChannelKey(
  keyDir: string,
  artifactDir: string,
  key: Buffer,
  uid: number,
): string {
  if (key.length !== CHANNEL_KEY_BYTES) {
    throw new Error("Control channel key must be 32 bytes");
  }
  const rejection = ensurePrivateDirectory(resolve(keyDir), uid);
  if (rejection) {
    throw new Error(`Control channel key directory rejected: ${rejection}`);
  }
  const path = channelKeyPath(keyDir, artifactDir);
  const flags =
    constants.O_WRONLY |
    constants.O_CREAT |
    constants.O_EXCL |
    constants.O_NOFOLLOW;
  const descriptor = openSync(path, flags, 0o600);
  let written = false;
  try {
    let offset = 0;
    while (offset < key.length) {
      offset += writeSync(descriptor, key, offset, key.length - offset);
    }
    written = true;
  } finally {
    closeSync(descriptor);
    // This call created the file, so a short key is ours to remove; a
    // truncated key would otherwise fail every later read.
    if (!written) rmSync(path, { force: true });
  }
  return path;
}

export type ChannelKeyReadResult =
  | { readonly ok: true; readonly key: Buffer }
  | {
      readonly ok: false;
      readonly reason:
        | PrivateFileRejection
        | "invalid_size"
        | "insecure_directory";
    };

export function readChannelKey(
  keyDir: string,
  artifactDir: string,
  uid: number,
): ChannelKeyReadResult {
  const dirRejection = checkPrivateDirectory(resolve(keyDir), uid);
  if (dirRejection === "missing" || dirRejection === "io_error") {
    return { ok: false, reason: dirRejection };
  }
  if (dirRejection) return { ok: false, reason: "insecure_directory" };
  const read = readPrivateFile(
    channelKeyPath(keyDir, artifactDir),
    uid,
    CHANNEL_KEY_BYTES,
  );
  if (!read.ok) return read;
  if (read.bytes.length !== CHANNEL_KEY_BYTES) {
    return { ok: false, reason: "invalid_size" };
  }
  return { ok: true, key: read.bytes };
}

export type ChannelKeyRemoval =
  | { readonly removed: true }
  | {
      readonly removed: false;
      readonly reason:
        | "missing"
        | "insecure_directory"
        | "not_file"
        | "wrong_owner"
        | "io_error";
    };

/**
 * Removes only a regular key file owned by `uid` inside a private key
 * directory. lstat and unlink never follow the final path component.
 */
export function removeChannelKey(
  keyDir: string,
  artifactDir: string,
  uid: number,
): ChannelKeyRemoval {
  const dirRejection = checkPrivateDirectory(resolve(keyDir), uid);
  if (dirRejection === "missing" || dirRejection === "io_error") {
    return { removed: false, reason: dirRejection };
  }
  if (dirRejection) return { removed: false, reason: "insecure_directory" };
  const path = channelKeyPath(keyDir, artifactDir);
  try {
    const metadata = lstatSync(path);
    if (!metadata.isFile()) return { removed: false, reason: "not_file" };
    if (metadata.uid !== uid) return { removed: false, reason: "wrong_owner" };
    unlinkSync(path);
    return { removed: true };
  } catch (error) {
    if (errnoCode(error) === "ENOENT")
      return { removed: false, reason: "missing" };
    rethrowUnlessErrno(error);
    return { removed: false, reason: "io_error" };
  }
}
