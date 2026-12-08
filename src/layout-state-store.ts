/**
 * Per-session layout state file: `<cwd>/.pi/subagentura-layout.json`.
 *
 * One file per project holds a map keyed by parent session id. Each entry
 * stores that session's layout controller snapshot and its runtime layout
 * overrides. Writes take a lock with the same protocol as the interactive
 * state file, publish atomically with mode 0600, and touch only the caller's
 * own entry; other sessions' entries are carried over byte-for-byte as
 * parsed JSON. Everything read back is untrusted: the controller and the
 * override binding validate their parts again.
 */

import { randomUUID } from "node:crypto";
import {
  closeSync,
  constants,
  fstatSync,
  openSync,
  readSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { withProjectStateLock } from "./artifact";
import { debugLog } from "./helpers";
import type { LayoutRuntimeOverrideStore } from "./layout-config";
import type {
  LayoutControllerSnapshot,
  LayoutControllerStore,
} from "./layout-controller";

export const LAYOUT_STATE_FILE_NAME = "subagentura-layout.json";
export const LAYOUT_STATE_LOCK_NAME = "subagentura-layout.lock";
export const LAYOUT_STATE_SCHEMA_VERSION = 1;
export const MAX_LAYOUT_STATE_FILE_BYTES = 1024 * 1024;
/** Entries kept per file; the least recently updated others go first. */
export const MAX_LAYOUT_STATE_SESSIONS = 32;

const SESSION_KEY = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/u;

type EntryPart = "controller" | "overrides";

interface SessionEntry {
  controller?: unknown;
  overrides?: unknown;
  updatedAt?: unknown;
}

type Sessions = Map<string, SessionEntry>;

type FileRead =
  | { readonly kind: "missing" }
  | { readonly kind: "ok"; readonly sessions: Sessions }
  | { readonly kind: "invalid"; readonly reason: string };

export function layoutStateFilePath(cwd: string): string {
  return join(cwd, ".pi", LAYOUT_STATE_FILE_NAME);
}

export function isLayoutStateOwner(owner: unknown): owner is string {
  return typeof owner === "string" && SESSION_KEY.test(owner);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** One bounded descriptor read; symlinks and non-files are refused. */
function readBounded(file: string): string | FileRead {
  let fd: number;
  try {
    fd = openSync(
      file,
      constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
    );
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "ENOENT"
      ? { kind: "missing" }
      : { kind: "invalid", reason: "unreadable" };
  }
  try {
    const metadata = fstatSync(fd);
    if (!metadata.isFile()) return { kind: "invalid", reason: "unreadable" };
    if (metadata.size > MAX_LAYOUT_STATE_FILE_BYTES) {
      return { kind: "invalid", reason: "oversized" };
    }
    const buffer = Buffer.alloc(metadata.size);
    let offset = 0;
    while (offset < metadata.size) {
      const read = readSync(fd, buffer, offset, metadata.size - offset, null);
      if (read <= 0) break;
      offset += read;
    }
    return buffer.subarray(0, offset).toString("utf8");
  } catch {
    return { kind: "invalid", reason: "unreadable" };
  } finally {
    closeSync(fd);
  }
}

function readLayoutStateFile(cwd: string): FileRead {
  const content = readBounded(layoutStateFilePath(cwd));
  if (typeof content !== "string") return content;
  let parsed: unknown;
  try {
    parsed = JSON.parse(content);
  } catch {
    return { kind: "invalid", reason: "malformed" };
  }
  if (
    !isRecord(parsed) ||
    parsed["schemaVersion"] !== LAYOUT_STATE_SCHEMA_VERSION ||
    !isRecord(parsed["sessions"])
  ) {
    return { kind: "invalid", reason: "unsupported" };
  }
  const sessions: Sessions = new Map();
  for (const [key, value] of Object.entries(parsed["sessions"])) {
    // Keys that could never be an owner (including `__proto__`) are dropped.
    if (!isLayoutStateOwner(key) || !isRecord(value)) continue;
    sessions.set(key, {
      ...(value["controller"] === undefined
        ? {}
        : { controller: value["controller"] }),
      ...(value["overrides"] === undefined
        ? {}
        : { overrides: value["overrides"] }),
      ...(typeof value["updatedAt"] === "number"
        ? { updatedAt: value["updatedAt"] }
        : {}),
    });
  }
  return { kind: "ok", sessions };
}

function updatedAt(entry: SessionEntry): number {
  return typeof entry.updatedAt === "number" && Number.isFinite(entry.updatedAt)
    ? entry.updatedAt
    : 0;
}

function writeLayoutStateFile(
  cwd: string,
  sessions: Sessions,
  keep: string,
): void {
  const file = layoutStateFilePath(cwd);
  if (sessions.size === 0) {
    rmSync(file, { force: true });
    return;
  }
  const others = [...sessions.keys()]
    .filter((key) => key !== keep)
    .sort((a, b) => updatedAt(sessions.get(a)!) - updatedAt(sessions.get(b)!));
  while (sessions.size > MAX_LAYOUT_STATE_SESSIONS && others.length > 0) {
    sessions.delete(others.shift()!);
  }
  const serialize = () =>
    `${JSON.stringify({
      schemaVersion: LAYOUT_STATE_SCHEMA_VERSION,
      sessions: Object.fromEntries(sessions),
    })}\n`;
  let content = serialize();
  // Stay readable: evict the least recently updated other sessions until the
  // file fits the read cap, and refuse an entry that cannot fit on its own.
  while (
    Buffer.byteLength(content, "utf8") > MAX_LAYOUT_STATE_FILE_BYTES &&
    others.length > 0
  ) {
    sessions.delete(others.shift()!);
    content = serialize();
  }
  if (Buffer.byteLength(content, "utf8") > MAX_LAYOUT_STATE_FILE_BYTES) {
    throw new Error("layout state entry exceeds the file size limit");
  }
  const tmp = `${file}.${process.pid}.${randomUUID()}.tmp`;
  let renamed = false;
  try {
    writeFileSync(tmp, content, { mode: 0o600 });
    renameSync(tmp, file);
    renamed = true;
  } finally {
    if (!renamed) rmSync(tmp, { force: true });
  }
}

/**
 * One session's view of the layout state file. `controller` and `overrides`
 * implement the controller and runtime-override persistence contracts; an
 * entry left with neither part is removed.
 */
export class LayoutStateStore {
  readonly controller: LayoutControllerStore;
  readonly overrides: LayoutRuntimeOverrideStore;

  constructor(
    readonly cwd: string,
    readonly owner: string,
  ) {
    this.controller = {
      load: () => this.read("controller"),
      save: (snapshot: LayoutControllerSnapshot) =>
        this.write("controller", snapshot),
      clear: () => this.write("controller", undefined),
    };
    this.overrides = {
      load: () => this.read("overrides"),
      save: (overrides) =>
        this.write(
          "overrides",
          Object.keys(overrides).length === 0 ? undefined : overrides,
        ),
    };
  }

  /** The stored part, or undefined when absent or unreadable. */
  read(part: EntryPart): unknown {
    if (!isLayoutStateOwner(this.owner)) return undefined;
    const file = readLayoutStateFile(this.cwd);
    if (file.kind === "invalid") {
      debugLog("warn", "layout_state_file_ignored", { reason: file.reason });
      return undefined;
    }
    if (file.kind === "missing") return undefined;
    return file.sessions.get(this.owner)?.[part];
  }

  hasEntry(): boolean {
    if (!isLayoutStateOwner(this.owner)) return false;
    const file = readLayoutStateFile(this.cwd);
    return file.kind === "ok" && file.sessions.has(this.owner);
  }

  /** Remove this session's entry and nothing else. */
  deleteEntry(): void {
    this.mutate((entry) => {
      delete entry.controller;
      delete entry.overrides;
    });
  }

  private write(part: EntryPart, value: unknown): void {
    this.mutate((entry) => {
      if (value === undefined) delete entry[part];
      else entry[part] = value;
    });
  }

  private mutate(change: (entry: SessionEntry) => void): void {
    if (!isLayoutStateOwner(this.owner)) {
      throw new Error("invalid layout state owner");
    }
    withProjectStateLock(
      this.cwd,
      LAYOUT_STATE_LOCK_NAME,
      () => this.mutateLocked(change),
      "layout state lock",
    );
  }

  private mutateLocked(change: (entry: SessionEntry) => void): void {
    const file = readLayoutStateFile(this.cwd);
    if (file.kind === "invalid") {
      // Another version's schema, or a file that cannot be read whole, may
      // hold other sessions' state: never replace it with this entry alone.
      debugLog("warn", "layout_state_write_refused", { reason: file.reason });
      throw new Error(`layout state file is ${file.reason}; not overwriting`);
    }
    const sessions: Sessions = file.kind === "ok" ? file.sessions : new Map();
    const existing = sessions.get(this.owner);
    const entry: SessionEntry = { ...existing };
    change(entry);
    if (entry.controller === undefined && entry.overrides === undefined) {
      if (existing === undefined) return;
      sessions.delete(this.owner);
    } else {
      entry.updatedAt = Date.now();
      sessions.set(this.owner, entry);
    }
    writeLayoutStateFile(this.cwd, sessions, this.owner);
  }
}
