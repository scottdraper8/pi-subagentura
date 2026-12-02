/**
 * Safety guard for the opt-in real-kitty suite.
 *
 * The suite talks to a kitty remote-control socket. Pointing it at the
 * developer's own kitty would type into, focus, and close real windows, so the
 * opt-in address must name a disposable instance started by
 * `tests/helpers/kitty-disposable.mjs`. Every check here fails closed: an
 * unsafe configuration throws `KittyIntegrationRefusal`, which fails the suite
 * rather than skipping it.
 */
import { execFileSync } from "node:child_process";
import {
  existsSync,
  lstatSync,
  readFileSync,
  realpathSync,
  statSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";

/**
 * kitty release whose remote-control flags the backend was tested against. The
 * runtime does not check versions; only this opt-in suite refuses older kitty.
 */
export const KITTY_MIN_VERSION = "0.51.1";
export const KITTY_TEST_LISTEN_ON_ENV = "PI_SUBAGENTURA_TEST_KITTY_LISTEN_ON";
export const KITTY_TEST_WINDOW_ID_ENV = "PI_SUBAGENTURA_TEST_KITTY_WINDOW_ID";
/** Written by the disposable-instance helper beside the socket. */
export const KITTY_TEST_MARKER = "pi-subagentura-kitty-test.json";

declare const disposableKitty: unique symbol;

/** Only `assertDisposableKittyTarget` produces this type. */
export interface DisposableKittyTarget {
  readonly server: string;
  readonly windowId: string;
  readonly socketPath: string;
  readonly directory: string;
  readonly [disposableKitty]: true;
}

export interface KittyIntegrationRequest {
  readonly server: string;
  readonly windowId: string;
}

/** An address the suite must never contact, with where it was observed. */
export interface AmbientKittyAddress {
  readonly source: string;
  readonly address: string;
}

export class KittyIntegrationRefusal extends Error {
  constructor(message: string) {
    super(`[kitty integration refused] ${message}`);
    this.name = "KittyIntegrationRefusal";
  }
}

/** Both opt-in variables enable the suite; anything less skips it. */
export function kittyIntegrationRequest(
  env: NodeJS.ProcessEnv,
): KittyIntegrationRequest | undefined {
  const server = env[KITTY_TEST_LISTEN_ON_ENV];
  const windowId = env[KITTY_TEST_WINDOW_ID_ENV];
  if (!server || !windowId) return undefined;
  return { server, windowId };
}

/** Existing temporary-directory roots, resolved through symlinks. */
export function defaultTempRoots(): string[] {
  const roots = new Set<string>();
  for (const candidate of [tmpdir(), "/tmp", "/private/tmp"]) {
    try {
      roots.add(realpathSync(candidate));
    } catch {
      // A missing root simply cannot contain the socket.
    }
  }
  return [...roots];
}

/**
 * Extract `name` from `ps -wwE -o command=` output, which appends the
 * exec-time environment as space-separated `NAME=value` words. macOS exits 0
 * but omits the environment of a process it will not expose, so a missing
 * `PATH=` word means nothing was read. Whitespace makes a value's end
 * ambiguous, so any value that would contain it is refused, not truncated.
 */
export function parsePsEnvironment(output: string, name: string): string[] {
  if (!/(?:^|\s)PATH=/.test(output))
    throw new KittyIntegrationRefusal(
      "ps did not report a process environment (no PATH entry)",
    );
  const pattern = new RegExp(
    `(?:^|\\s)${name}=([^\\n]*?)(?=\\s+[A-Za-z_][A-Za-z0-9_]*=|\\s*$)`,
    "gm",
  );
  return [...output.matchAll(pattern)].map((match) => {
    const value = match[1] ?? "";
    if (/\s/.test(value))
      throw new KittyIntegrationRefusal(
        `an inherited ${name} contains whitespace and cannot be compared safely`,
      );
    return value;
  });
}

function initialEnvironment(pid: number, name: string): string[] {
  if (process.platform === "linux") {
    const entries = readFileSync(`/proc/${pid}/environ`, "latin1").split("\0");
    if (!entries.some((entry) => entry.startsWith("PATH=")))
      throw new KittyIntegrationRefusal(
        `/proc/${pid}/environ has no PATH entry`,
      );
    return entries
      .filter((entry) => entry.startsWith(`${name}=`))
      .map((entry) => entry.slice(name.length + 1));
  }
  if (process.platform === "darwin") {
    const output = execFileSync(
      "ps",
      ["-wwE", "-p", String(pid), "-o", "command="],
      { encoding: "utf8", timeout: 5_000, stdio: ["ignore", "pipe", "pipe"] },
    );
    return parsePsEnvironment(output, name);
  }
  throw new KittyIntegrationRefusal(
    `cannot read inherited environments on ${process.platform}`,
  );
}

/**
 * Every KITTY_LISTEN_ON this test process could have inherited. Test setup
 * scrubs `KITTY_*` from `process.env`, so the exec-time environments of this
 * worker and its parent are read from the operating system instead.
 */
export function ambientKittyAddresses(
  env: NodeJS.ProcessEnv = process.env,
  pids: readonly number[] = [process.pid, process.ppid],
): AmbientKittyAddress[] {
  const found: AmbientKittyAddress[] = [];
  if (env.KITTY_LISTEN_ON)
    found.push({
      source: "in the ambient environment",
      address: env.KITTY_LISTEN_ON,
    });
  for (const pid of pids) {
    let values: string[];
    try {
      values = initialEnvironment(pid, "KITTY_LISTEN_ON");
    } catch (error) {
      if (error instanceof KittyIntegrationRefusal) throw error;
      throw new KittyIntegrationRefusal(
        `cannot read the inherited environment of process ${pid}`,
      );
    }
    const source =
      pid === process.pid
        ? "inherited by this process"
        : `inherited by process ${pid}`;
    for (const address of values) if (address) found.push({ source, address });
  }
  return found;
}

function canonicalSocket(path: string): string | undefined {
  try {
    return join(realpathSync(dirname(path)), basename(path));
  } catch {
    return undefined;
  }
}

function sameFile(left: string, right: string): boolean {
  try {
    const a = statSync(left);
    const b = statSync(right);
    return a.dev === b.dev && a.ino === b.ino;
  } catch {
    return false;
  }
}

function isOwnedPrivate(path: string): boolean {
  const stats = lstatSync(path);
  const uid = process.getuid?.();
  return (uid === undefined || stats.uid === uid) && (stats.mode & 0o022) === 0;
}

/**
 * Validate the opt-in configuration before any kitty command runs.
 *
 * Refusals: an address that is not a `unix:` socket path, a socket outside a
 * dedicated subdirectory of a temp root, any match with an ambient or
 * inherited KITTY_LISTEN_ON (verbatim, canonical path, or same inode), and a
 * socket directory without the helper's marker naming this exact address.
 */
export function assertDisposableKittyTarget(
  request: KittyIntegrationRequest,
  ambient: readonly AmbientKittyAddress[],
  tempRoots: readonly string[] = defaultTempRoots(),
): DisposableKittyTarget {
  const { server, windowId } = request;
  if (!/^[1-9]\d{0,9}$/.test(windowId))
    throw new KittyIntegrationRefusal(
      `${KITTY_TEST_WINDOW_ID_ENV} must be a kitty window id`,
    );
  if (!server.startsWith("unix:/") || /[\0\n]/.test(server))
    throw new KittyIntegrationRefusal(
      `${KITTY_TEST_LISTEN_ON_ENV} must be a unix:/absolute socket path`,
    );
  const socketPath = server.slice("unix:".length);
  if (resolve(socketPath) !== socketPath)
    throw new KittyIntegrationRefusal("the socket path must be normalized");

  const canonicalTest = canonicalSocket(socketPath);
  for (const { source, address } of ambient) {
    const ambientPath = address.startsWith("unix:/")
      ? address.slice("unix:".length)
      : undefined;
    const matches =
      address === server ||
      (ambientPath !== undefined &&
        ((canonicalTest !== undefined &&
          canonicalSocket(ambientPath) === canonicalTest) ||
          sameFile(ambientPath, socketPath)));
    if (matches)
      throw new KittyIntegrationRefusal(
        `the test socket matches the KITTY_LISTEN_ON ${source}; use a disposable kitty`,
      );
  }

  let directory: string;
  try {
    directory = realpathSync(dirname(socketPath));
  } catch {
    throw new KittyIntegrationRefusal("the socket directory does not exist");
  }
  // A direct child of a temp root, as kitty-disposable.mjs creates and stops.
  if (!tempRoots.some((root) => dirname(directory) === root))
    throw new KittyIntegrationRefusal(
      "the socket must be in a dedicated subdirectory of a temporary directory",
    );
  if (!isOwnedPrivate(directory))
    throw new KittyIntegrationRefusal(
      "the socket directory must be owned by this user and not group/world writable",
    );

  const markerPath = join(directory, KITTY_TEST_MARKER);
  let marker: unknown;
  try {
    if (!lstatSync(markerPath).isFile() || !isOwnedPrivate(markerPath))
      throw new Error("not a private regular file");
    marker = JSON.parse(readFileSync(markerPath, "utf8"));
  } catch {
    throw new KittyIntegrationRefusal(
      `missing or unreadable ${KITTY_TEST_MARKER}; start kitty with tests/helpers/kitty-disposable.mjs`,
    );
  }
  if (
    marker === null ||
    typeof marker !== "object" ||
    (marker as { listenOn?: unknown }).listenOn !== server
  )
    throw new KittyIntegrationRefusal(
      `${KITTY_TEST_MARKER} does not name this socket`,
    );

  const canonical = join(directory, basename(socketPath));
  if (!existsSync(canonical) || !lstatSync(canonical).isSocket())
    throw new KittyIntegrationRefusal(
      "no socket is listening at the test address; is the disposable kitty running?",
    );
  return {
    server,
    windowId,
    socketPath: canonical,
    directory,
  } as DisposableKittyTarget;
}

/** Compare dotted numeric versions such as `0.51.1`. */
export function compareKittyVersions(left: string, right: string): number {
  const a = left.split(".").map(Number);
  const b = right.split(".").map(Number);
  for (let index = 0; index < Math.max(a.length, b.length); index++) {
    const difference = (a[index] ?? 0) - (b[index] ?? 0);
    if (difference !== 0) return Math.sign(difference);
  }
  return 0;
}

/** Parse `kitty --version` output such as `kitty 0.51.1 created by ...`. */
export function parseKittyVersion(output: string): string | undefined {
  return /^kitty (\d+\.\d+\.\d+)\b/.exec(output.trim())?.[1];
}
