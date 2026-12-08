/**
 * Feed server and content sources for read-only layout viewer panes.
 *
 * Each root session that opens a viewer gets one feed server: a Unix socket
 * in a fresh `mkdtemp` directory (mode 0700, owned by this user, path short
 * enough for `sun_path`). The directory also holds the materialized viewer
 * script and, per viewer, a one-use mode-0600 bootstrap file (socket path
 * and token) plus a one-use launch wrapper. The command typed into the pane
 * names only the wrapper, so the token never appears in argv, the
 * environment, or shell history.
 *
 * Tokens are 256-bit random values, compared by SHA-256 digest in constant
 * time, and consumed by the first successful hello: a wrong, missing, or
 * reused token closes the connection. After authentication the server only
 * writes; whatever the viewer sends is discarded.
 *
 * Content: in-process job output and workflow progress are read from memory
 * and streamed; they are never written to disk. Process-backed and
 * descendant agents are read from their artifact files with bounded,
 * non-following, non-blocking tail reads. Every frame is secret-redacted,
 * stripped of control characters, and bounded.
 */

import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import {
  chmodSync,
  constants,
  lstatSync,
  mkdtempSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { open, lstat } from "node:fs/promises";
import { createServer, type Server, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MAX_OUTPUT_SNAPSHOT_BYTES } from "./artifact";
import { debugLog, type JobState } from "./helpers";
import {
  MAX_VIEWER_FRAME_BYTES,
  MAX_VIEWER_SOCKET_PATH_BYTES,
  VIEWER_PROTOCOL_VERSION,
  VIEWER_SOURCE,
  stripViewerText,
} from "./layout-viewer-script";
import { sanitizeOutput } from "./notifications";
import type { WorkflowJobState } from "./workflow-jobs";

/** Largest body a frame carries. */
export const MAX_VIEWER_SNAPSHOT_BYTES = 64 * 1024;
/** Largest tail of one artifact file a snapshot shows. */
export const MAX_ARTIFACT_TAIL_BYTES = 48 * 1024;
/**
 * Raw text kept beyond a bound until redaction has run: a secret that
 * straddles the final cut is whole when it is redacted.
 */
export const REDACTION_MARGIN_BYTES = 1024;
/** How long a connection may take to authenticate. */
export const VIEWER_HELLO_TIMEOUT_MS = 5_000;
/** Connections still waiting to authenticate; more are refused. */
export const MAX_PENDING_VIEWER_CONNECTIONS = 32;
/** A viewer that stops reading for this long is disconnected. */
export const VIEWER_STALL_MS = 30_000;
export const MAX_VIEWER_HELLO_BYTES = 512;
const MAX_TITLE_CHARS = 200;
const MAX_STATUS_CHARS = 400;
const MAX_EVENT_LINES = 40;
const MAX_EVENT_FIELD_CHARS = 200;
/** Fallback base directory when the temp directory path is too long. */
const SHORT_BASE_DIR = "/tmp";
const DIR_PREFIX = "pi-sv-";
const SOCKET_NAME = "feed.sock";
const SCRIPT_NAME = "viewer.mjs";

// ---------------------------------------------------------------------------
// Sanitization and bounds
// ---------------------------------------------------------------------------

const KEY_BLOCK =
  /-----BEGIN[\s\w]+KEY-----[\s\S]*?(?:-----END[\s\w]+KEY-----|$)/gu;
const KEY_END = /-----END[\s\w]+KEY-----/gu;

/**
 * Redact key blocks a cut may have left without their other end: a BEGIN
 * line through its END line or the end of the text, and everything before
 * an END line whose BEGIN line was cut away.
 */
function redactKeyBlocks(text: string): string {
  const paired = text.replace(KEY_BLOCK, "[REDACTED]");
  let end = -1;
  for (const match of paired.matchAll(KEY_END)) {
    end = match.index + match[0].length;
  }
  return end === -1 ? paired : `[REDACTED]${paired.slice(end)}`;
}

/**
 * Text safe to stream to a viewer. Terminal sequences, invisible
 * formatting characters, and controls are removed first, so none of them
 * can split a secret and hide it from redaction.
 */
export function sanitizeViewerText(text: string): string {
  return sanitizeOutput(redactKeyBlocks(stripViewerText(text)));
}

/** Drop a leading partial word: everything through the first whitespace. */
function dropHeadFragment(text: string): string {
  const match = /\s/u.exec(text);
  return match === null ? "" : text.slice(match.index + 1);
}

/** Drop a trailing partial word: everything from the last whitespace. */
function dropTailFragment(text: string): string {
  const match = /\s(?=\S*$)/u.exec(text);
  return match === null ? "" : text.slice(0, match.index);
}

/**
 * The sanitized end of `raw`, at most `maxBytes`. Raw text is cut only with
 * `REDACTION_MARGIN_BYTES` to spare, redaction runs, and only then is the
 * result cut to size. After any cut at the head (including `headCut`, a
 * cut made by the caller's read) the leading partial word is dropped, so
 * the tail of a secret whose prefix was cut away never shows.
 */
export function boundedViewerTail(
  raw: string,
  maxBytes: number,
  headCut = false,
): { text: string; truncated: boolean } {
  const keep = Math.max(0, Math.floor(maxBytes)) + REDACTION_MARGIN_BYTES;
  // Every UTF-16 unit is at least one byte, so this keeps at least `keep`.
  const sliced = raw.length > keep ? raw.slice(-keep) : raw;
  const pre = tailUtf8(sliced, keep);
  let text = sanitizeViewerText(pre.text);
  let truncated = headCut || sliced !== raw || pre.truncated;
  if (truncated) text = dropHeadFragment(text);
  const final = tailUtf8(text, maxBytes);
  if (final.truncated) {
    text = dropHeadFragment(final.text);
    truncated = true;
  }
  return { text, truncated };
}

/** The sanitized start of `raw`, at most `maxChars`; see `boundedViewerTail`. */
export function boundedViewerHead(raw: string, maxChars: number): string {
  const keep = Math.max(0, Math.floor(maxChars)) + REDACTION_MARGIN_BYTES;
  let text = sanitizeViewerText(raw.length > keep ? raw.slice(0, keep) : raw);
  if (raw.length > keep) text = dropTailFragment(text);
  const chars = Array.from(text);
  return chars.length <= maxChars
    ? text
    : dropTailFragment(chars.slice(0, maxChars).join(""));
}

/** The last `maxBytes` UTF-8 bytes of `text`, starting on a character. */
export function tailUtf8(
  text: string,
  maxBytes: number,
): { text: string; truncated: boolean } {
  const buffer = Buffer.from(text, "utf8");
  if (buffer.length <= maxBytes) return { text, truncated: false };
  let start = buffer.length - Math.max(0, Math.floor(maxBytes));
  while (start < buffer.length && (buffer[start]! & 0xc0) === 0x80) start++;
  return { text: buffer.subarray(start).toString("utf8"), truncated: true };
}

export type ViewerActivity = "running" | "idle";

/** One rendered view of a source; `body` is the scrolling part. */
export interface ViewerSnapshot {
  readonly title: string;
  readonly status: string;
  readonly body: string;
  /** `idle` once the source settled; the launcher closes it after a while. */
  readonly activity: ViewerActivity;
}

/** Reads the current snapshot; undefined means the source is gone. */
export type ViewerFeedSource = () => Promise<ViewerSnapshot | undefined>;

/** The frame line sent for `snapshot`: sanitized, bounded, one JSON line. */
export function encodeViewerFrame(snapshot: ViewerSnapshot): string {
  const title = boundedViewerHead(snapshot.title, MAX_TITLE_CHARS);
  const status = boundedViewerHead(snapshot.status, MAX_STATUS_CHARS);
  const body = boundedViewerTail(snapshot.body, MAX_VIEWER_SNAPSHOT_BYTES).text;
  return `${JSON.stringify({ t: "frame", title, status, body })}\n`;
}

// ---------------------------------------------------------------------------
// In-memory sources
// ---------------------------------------------------------------------------

/** In-process job: live output while running, the result once settled. */
export function inProcessJobSnapshot(job: JobState): ViewerSnapshot {
  const live = job.liveStatus;
  const running = job.status === "running";
  const parts = [running ? `running, turn ${live.turn}` : job.status];
  if (running && live.activeTool !== undefined) {
    parts.push(`tool ${live.activeTool.name}`);
  }
  const model = job.modelLabel === undefined ? "" : ` ${job.modelLabel}`;
  const output = running ? live.output : (job.result?.output ?? live.output);
  return {
    title: `in-process ${job.id.slice(0, 16)}${model}`,
    status: parts.join(" · "),
    body: boundedViewerTail(output, MAX_VIEWER_SNAPSHOT_BYTES).text,
    activity: running ? "running" : "idle",
  };
}

/** Workflow job: the progress tree held by the parent. */
export function workflowJobSnapshot(job: WorkflowJobState): ViewerSnapshot {
  const snapshot = job.snapshot;
  const parts: string[] = [job.status];
  if (snapshot.currentPhase !== undefined) {
    parts.push(`phase ${snapshot.currentPhase}`);
  }
  parts.push(`${snapshot.agentsSpawned} agents`);
  if (snapshot.runningCount !== undefined) {
    parts.push(`${snapshot.runningCount} running`);
  }
  if (snapshot.errorCount > 0) parts.push(`${snapshot.errorCount} errors`);
  const lines: string[] = [];
  for (const record of snapshot.agentRecords ?? []) {
    const fields = [
      `#${record.agentId}`,
      `[${record.status}]`,
      ...(record.phase === undefined ? [] : [record.phase]),
      ...(record.label === undefined ? [] : [record.label]),
      ...(record.model === undefined ? [] : [`(${record.model})`]),
    ];
    lines.push(fields.join(" "));
  }
  if ((snapshot.agentRecordsOmitted ?? 0) > 0) {
    lines.push(`... ${snapshot.agentRecordsOmitted} earlier agents omitted`);
  }
  if (snapshot.lastMessage !== undefined) {
    lines.push("", snapshot.lastMessage);
  }
  return {
    title: `workflow ${job.name} (${job.id})`,
    status: parts.join(" · "),
    body: boundedViewerTail(lines.join("\n"), MAX_VIEWER_SNAPSHOT_BYTES).text,
    activity: job.status === "running" ? "running" : "idle",
  };
}

// ---------------------------------------------------------------------------
// Artifact sources (safe bounded readers)
// ---------------------------------------------------------------------------

export interface ArtifactTail {
  readonly text: string;
  /** The file holds more than was read. */
  readonly truncated: boolean;
  readonly size: number;
}

/**
 * The last `maxBytes` (at most `MAX_OUTPUT_SNAPSHOT_BYTES`) of a regular
 * file. Symlinks, FIFOs, and other non-files are refused without blocking;
 * a missing file is undefined. Never reads more than the bound.
 */
export async function readArtifactTail(
  path: string,
  maxBytes: number = MAX_ARTIFACT_TAIL_BYTES,
): Promise<ArtifactTail | undefined> {
  const limit = Math.max(
    0,
    Math.min(Math.floor(maxBytes), MAX_OUTPUT_SNAPSHOT_BYTES),
  );
  let handle;
  try {
    handle = await open(
      path,
      constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
    );
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
  try {
    const stat = await handle.stat();
    if (!stat.isFile() || !Number.isSafeInteger(stat.size) || stat.size < 0) {
      throw new Error("artifact is not a regular file");
    }
    const length = Math.min(stat.size, limit);
    const buffer = Buffer.alloc(length);
    let offset = 0;
    while (offset < length) {
      const { bytesRead } = await handle.read(
        buffer,
        offset,
        length - offset,
        stat.size - length + offset,
      );
      if (bytesRead === 0) break;
      offset += bytesRead;
    }
    let start = 0;
    while (start < offset && (buffer[start]! & 0xc0) === 0x80) start++;
    return {
      text: buffer.subarray(start, offset).toString("utf8"),
      truncated: stat.size > length,
      size: stat.size,
    };
  } finally {
    await handle.close();
  }
}

/** A sanitized, then clipped, event field. */
function field(value: unknown): string | undefined {
  if (typeof value !== "string" || value.length === 0) return undefined;
  const text = boundedViewerHead(value, MAX_EVENT_FIELD_CHARS);
  return text.length === 0 ? undefined : text;
}

/** One line per complete event; partial and malformed lines are skipped. */
export function summarizeEventTail(tail: ArtifactTail): {
  lines: string[];
  settled: boolean;
} {
  const records = tail.text.split("\n");
  // A truncated read starts mid-line, and the writer may be mid-append.
  if (tail.truncated) records.shift();
  records.pop();
  const lines: string[] = [];
  let settled = false;
  for (const record of records.slice(-MAX_EVENT_LINES)) {
    let event: Record<string, unknown>;
    try {
      const parsed: unknown = JSON.parse(record);
      if (typeof parsed !== "object" || parsed === null) continue;
      event = parsed as Record<string, unknown>;
    } catch {
      continue;
    }
    const type = field(event.type);
    if (type === undefined) continue;
    settled = type === "completion" || type === "process_exited";
    const parts = [type];
    for (const key of ["status", "tool", "summary", "message"]) {
      const value = field(event[key]);
      if (value !== undefined) parts.push(value);
    }
    lines.push(parts.join(" · "));
  }
  return { lines, settled };
}

/**
 * Process-backed or descendant agent: its recent lifecycle events and the
 * tail of its output, read from the artifact directory. The directory must
 * be a real directory owned by this user; otherwise, or when it no longer
 * exists, the source is gone (undefined).
 */
export async function artifactSnapshot(
  artifactDir: string,
  title: string,
): Promise<ViewerSnapshot | undefined> {
  let stat;
  try {
    stat = await lstat(artifactDir);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
  // A directory that is no longer a real directory of this user is gone.
  if (
    !stat.isDirectory() ||
    (typeof process.getuid === "function" && stat.uid !== process.getuid())
  ) {
    return undefined;
  }
  const readBytes = MAX_ARTIFACT_TAIL_BYTES + REDACTION_MARGIN_BYTES;
  const events = await readArtifactTail(
    join(artifactDir, "events.ndjson"),
    readBytes,
  );
  const output = await readArtifactTail(
    join(artifactDir, "output.md"),
    readBytes,
  );
  const summary =
    events === undefined
      ? { lines: [], settled: false }
      : summarizeEventTail(events);
  // The read itself cut the head of a large file: sanitize, then bound.
  const shown =
    output === undefined
      ? undefined
      : boundedViewerTail(
          output.text,
          MAX_ARTIFACT_TAIL_BYTES,
          output.truncated,
        );
  const body = [
    ...summary.lines,
    ...(shown === undefined
      ? []
      : ["", shown.truncated ? "--- output (tail) ---" : "--- output ---"]),
    ...(shown === undefined ? [] : [shown.text]),
  ].join("\n");
  return {
    title,
    status: summary.settled
      ? "settled"
      : events === undefined
        ? "starting"
        : "running",
    body: boundedViewerTail(body, MAX_VIEWER_SNAPSHOT_BYTES).text,
    activity: summary.settled ? "idle" : "running",
  };
}

// ---------------------------------------------------------------------------
// Socket directory
// ---------------------------------------------------------------------------

export interface ViewerSocketDir {
  readonly dir: string;
  readonly socketPath: string;
}

function assertPrivateDir(dir: string): void {
  const stat = lstatSync(dir);
  if (!stat.isDirectory() || stat.isSymbolicLink()) {
    throw new Error("viewer socket directory is not a directory");
  }
  if ((stat.mode & 0o077) !== 0) {
    throw new Error("viewer socket directory permissions are too broad");
  }
  if (typeof process.getuid === "function" && stat.uid !== process.getuid()) {
    throw new Error("viewer socket directory has the wrong owner");
  }
}

function socketPathFits(base: string): boolean {
  // mkdtemp appends six characters to the prefix.
  const path = join(base, `${DIR_PREFIX}XXXXXX`, SOCKET_NAME);
  return Buffer.byteLength(path, "utf8") <= MAX_VIEWER_SOCKET_PATH_BYTES;
}

/**
 * Create a private socket directory under `base` (default: the temp
 * directory, or `/tmp` when that path is too long for a socket). Throws
 * when no candidate fits or the directory is not private.
 */
export function createViewerSocketDir(base?: string): ViewerSocketDir {
  const candidates = base === undefined ? [tmpdir(), SHORT_BASE_DIR] : [base];
  const chosen = candidates.find(socketPathFits);
  if (chosen === undefined) {
    throw new Error("viewer socket path would be too long");
  }
  const dir = mkdtempSync(join(chosen, DIR_PREFIX));
  try {
    chmodSync(dir, 0o700);
    assertPrivateDir(dir);
  } catch (error) {
    rmSync(dir, { recursive: true, force: true });
    throw error;
  }
  return { dir, socketPath: join(dir, SOCKET_NAME) };
}

// ---------------------------------------------------------------------------
// Feed server
// ---------------------------------------------------------------------------

export interface ViewerLaunchFiles {
  readonly bootstrapPath: string;
  readonly wrapperPath: string;
  /**
   * What to type into the pane. Names only the wrapper; the leading space
   * keeps it out of shells that ignore space-prefixed history entries.
   */
  readonly command: string;
}

interface Channel {
  readonly id: string;
  /** SHA-256 of the token; cleared once claimed. */
  digest: Buffer | undefined;
  readonly bootstrapPath: string;
  readonly wrapperPath: string;
  socket: Socket | undefined;
  /** The last frame written, so unchanged snapshots are not resent. */
  sent: string | undefined;
  /** The newest frame, sent on authentication and after backpressure. */
  latest: string | undefined;
  /** When writes first backed up past the bound; cleared once they drain. */
  stalledSince: number | undefined;
}

export interface ViewerFeedServerOptions {
  /** Base directory for the socket directory; see `createViewerSocketDir`. */
  readonly baseDir?: string;
  /** Interpreter that runs the viewer script. */
  readonly nodePath?: string;
  /**
   * An authenticated viewer disconnected on its own: it exited or its pane
   * was killed. Not called for channels the server ends.
   */
  readonly onDisconnect?: (id: string) => void;
  /** Clock for stall detection. */
  readonly now?: () => number;
  /** How long a backed-up viewer may stay connected. */
  readonly stallMs?: number;
}

function digest(token: string): Buffer {
  return createHash("sha256").update(token, "utf8").digest();
}

function quote(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`;
}

/** Unlink a file this server created; a missing file is fine. */
function removeFile(path: string): void {
  try {
    rmSync(path, { force: true });
  } catch (error) {
    debugLog("warn", "layout_viewer_file_cleanup_failed", {
      error: error instanceof Error ? error.message : String(error),
    });
  }
}

export class ViewerFeedServer {
  readonly dir: string;
  readonly socketPath: string;
  readonly scriptPath: string;
  private readonly nodePath: string;
  private readonly server: Server;
  private readonly channels = new Map<string, Channel>();
  private readonly pending = new Set<Socket>();
  private readonly onDisconnect: ((id: string) => void) | undefined;
  private readonly now: () => number;
  private readonly stallMs: number;
  private readonly exitCleanup = (): void => this.removeDir();
  private closed = false;

  private constructor(
    location: ViewerSocketDir,
    options: ViewerFeedServerOptions,
  ) {
    this.dir = location.dir;
    this.socketPath = location.socketPath;
    this.scriptPath = join(location.dir, SCRIPT_NAME);
    this.nodePath = options.nodePath ?? process.execPath;
    this.onDisconnect = options.onDisconnect;
    this.now = options.now ?? Date.now;
    this.stallMs = options.stallMs ?? VIEWER_STALL_MS;
    this.server = createServer((socket) => this.accept(socket));
    this.server.on("error", (error) => {
      debugLog("warn", "layout_viewer_feed_error", { error: error.message });
    });
  }

  /** Create the private directory, the viewer script, and the socket. */
  static async start(
    options: ViewerFeedServerOptions = {},
  ): Promise<ViewerFeedServer> {
    const feed = new ViewerFeedServer(
      createViewerSocketDir(options.baseDir),
      options,
    );
    try {
      writeFileSync(feed.scriptPath, VIEWER_SOURCE, {
        mode: 0o700,
        flag: "wx",
      });
      await new Promise<void>((resolve, reject) => {
        feed.server.once("error", reject);
        feed.server.listen(feed.socketPath, () => {
          feed.server.off("error", reject);
          resolve();
        });
      });
      chmodSync(feed.socketPath, 0o600);
      // A Pi process that exits without a session shutdown leaves nothing.
      process.once("exit", feed.exitCleanup);
      // The server never keeps the parent process alive on its own.
      feed.server.unref();
      return feed;
    } catch (error) {
      feed.closeSync();
      throw error;
    }
  }

  get isClosed(): boolean {
    return this.closed;
  }

  /**
   * Open a channel for viewer `id`: write its one-use bootstrap (0600) and
   * launch wrapper (0700). The token exists only inside the bootstrap file
   * and as a digest here.
   */
  issue(id: string): ViewerLaunchFiles {
    if (this.closed) throw new Error("viewer feed is closed");
    if (this.channels.has(id)) throw new Error("viewer channel exists");
    const suffix = randomBytes(8).toString("hex");
    const token = randomBytes(32).toString("hex");
    const bootstrapPath = join(this.dir, `b-${suffix}.json`);
    const wrapperPath = join(this.dir, `l-${suffix}.sh`);
    try {
      writeFileSync(
        bootstrapPath,
        JSON.stringify({
          v: VIEWER_PROTOCOL_VERSION,
          socket: this.socketPath,
          token,
        }),
        { encoding: "utf8", mode: 0o600, flag: "wx" },
      );
      writeFileSync(
        wrapperPath,
        [
          "#!/bin/sh",
          `rm -f -- ${quote(wrapperPath)}`,
          `exec ${quote(this.nodePath)} ${quote(this.scriptPath)} ${quote(bootstrapPath)}`,
          "",
        ].join("\n"),
        { encoding: "utf8", mode: 0o700, flag: "wx" },
      );
    } catch (error) {
      removeFile(bootstrapPath);
      removeFile(wrapperPath);
      throw error;
    }
    this.channels.set(id, {
      id,
      digest: digest(token),
      bootstrapPath,
      wrapperPath,
      socket: undefined,
      sent: undefined,
      latest: undefined,
      stalledSince: undefined,
    });
    return {
      bootstrapPath,
      wrapperPath,
      command: ` exec /bin/sh ${quote(wrapperPath)}`,
    };
  }

  has(id: string): boolean {
    return this.channels.has(id);
  }

  /** Bytes queued for `id`'s viewer and not yet taken by the socket. */
  bufferedBytes(id: string): number {
    return this.channels.get(id)?.socket?.writableLength ?? 0;
  }

  /** Connections accepted that have not authenticated yet. */
  pendingConnections(): number {
    return this.pending.size;
  }

  /** Whether `id`'s viewer authenticated and is still connected. */
  connected(id: string): boolean {
    return this.channels.get(id)?.socket !== undefined;
  }

  /** Whether `id`'s token was used (it can never be used again). */
  claimed(id: string): boolean {
    const channel = this.channels.get(id);
    return channel !== undefined && channel.digest === undefined;
  }

  /** Stream `snapshot` to `id`; unchanged frames are not resent. */
  publish(id: string, snapshot: ViewerSnapshot): void {
    const channel = this.channels.get(id);
    if (channel === undefined) return;
    channel.latest = encodeViewerFrame(snapshot);
    this.flush(channel);
  }

  private flush(channel: Channel): void {
    const socket = channel.socket;
    const frame = channel.latest;
    if (socket === undefined || frame === undefined || frame === channel.sent) {
      return;
    }
    // A viewer that stops reading gets the newest frame once it drains, so
    // at most one frame beyond the bound is ever buffered for it. One that
    // stays backed up is disconnected, which closes its viewer.
    if (socket.writableLength > MAX_VIEWER_FRAME_BYTES) {
      const now = this.now();
      channel.stalledSince ??= now;
      if (now - channel.stalledSince >= this.stallMs) socket.destroy();
      return;
    }
    channel.stalledSince = undefined;
    channel.sent = frame;
    socket.write(frame);
  }

  /** Close `id`'s channel: tell the viewer, disconnect, remove its files. */
  end(id: string): void {
    const channel = this.channels.get(id);
    if (channel === undefined) return;
    this.channels.delete(id);
    removeFile(channel.bootstrapPath);
    removeFile(channel.wrapperPath);
    const socket = channel.socket;
    channel.socket = undefined;
    if (socket !== undefined) {
      socket.end(`${JSON.stringify({ t: "end" })}\n`);
      // The viewer exits on the end frame; never wait on one that does not.
      setTimeout(() => socket.destroy(), VIEWER_HELLO_TIMEOUT_MS).unref();
    }
  }

  private accept(socket: Socket): void {
    if (this.closed) {
      socket.destroy();
      return;
    }
    // Unauthenticated connections are bounded; each also has a deadline.
    if (this.pending.size >= MAX_PENDING_VIEWER_CONNECTIONS) {
      socket.destroy();
      return;
    }
    this.pending.add(socket);
    let received = Buffer.alloc(0);
    const timer = setTimeout(() => socket.destroy(), VIEWER_HELLO_TIMEOUT_MS);
    timer.unref();
    const reject = (): void => {
      clearTimeout(timer);
      this.pending.delete(socket);
      socket.destroy();
    };
    const onData = (chunk: Buffer): void => {
      received = Buffer.concat([received, chunk]);
      const newline = received.indexOf(10);
      if (newline === -1) {
        if (received.length > MAX_VIEWER_HELLO_BYTES) reject();
        return;
      }
      socket.off("data", onData);
      clearTimeout(timer);
      this.pending.delete(socket);
      const channel =
        newline <= MAX_VIEWER_HELLO_BYTES
          ? this.authenticate(received.subarray(0, newline))
          : undefined;
      if (channel === undefined) {
        socket.destroy();
        return;
      }
      this.attach(channel, socket);
    };
    socket.on("data", onData);
    socket.on("error", () => socket.destroy());
    socket.on("close", () => {
      clearTimeout(timer);
      this.pending.delete(socket);
    });
  }

  /** The channel whose unused token `line` presents, consuming it. */
  private authenticate(line: Buffer): Channel | undefined {
    let hello: unknown;
    try {
      hello = JSON.parse(line.toString("utf8"));
    } catch {
      return undefined;
    }
    if (typeof hello !== "object" || hello === null) return undefined;
    const { type, v, token } = hello as Record<string, unknown>;
    if (
      type !== "hello" ||
      v !== VIEWER_PROTOCOL_VERSION ||
      typeof token !== "string" ||
      !/^[0-9a-f]{64}$/u.test(token)
    ) {
      return undefined;
    }
    const presented = digest(token);
    let match: Channel | undefined;
    // Compare against every channel so timing reveals nothing about which.
    for (const channel of this.channels.values()) {
      if (
        channel.digest !== undefined &&
        timingSafeEqual(channel.digest, presented) &&
        match === undefined
      ) {
        match = channel;
      }
    }
    if (match === undefined) return undefined;
    match.digest = undefined;
    // The viewer deletes the bootstrap; make sure it is gone either way.
    removeFile(match.bootstrapPath);
    return match;
  }

  private attach(channel: Channel, socket: Socket): void {
    channel.socket = socket;
    // Read-only: anything the viewer sends after the hello is discarded.
    socket.on("data", () => undefined);
    socket.on("drain", () => {
      if (channel.socket === socket) this.flush(channel);
    });
    socket.on("close", () => {
      if (channel.socket !== socket) return;
      channel.socket = undefined;
      if (this.channels.get(channel.id) === channel) {
        this.onDisconnect?.(channel.id);
      }
    });
    this.flush(channel);
  }

  /** Stop listening, disconnect every viewer, and remove the directory. */
  async close(): Promise<void> {
    if (this.closed) return;
    this.closeSync();
    await new Promise<void>((resolve) => {
      if (!this.server.listening) {
        resolve();
        return;
      }
      this.server.close(() => resolve());
    });
  }

  /** Synchronous `close` for shutdown paths that cannot wait. */
  closeSync(): void {
    if (this.closed) return;
    this.closed = true;
    process.off("exit", this.exitCleanup);
    for (const id of [...this.channels.keys()]) this.end(id);
    for (const socket of this.pending) socket.destroy();
    this.pending.clear();
    if (this.server.listening) this.server.close();
    this.removeDir();
  }

  private removeDir(): void {
    try {
      rmSync(this.dir, { recursive: true, force: true });
    } catch (error) {
      debugLog("warn", "layout_viewer_dir_cleanup_failed", {
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }
}
