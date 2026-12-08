/**
 * Viewer panes on a real tmux server: the layout controller places the
 * pane, the real tmux backend creates it and types the launch command into
 * a real shell, and the real viewer script connects to the parent's feed
 * and renders what it streams. Every server runs on an automatically
 * generated private `-L` socket and is killed afterwards; the user's tmux
 * server is never contacted. When tmux is installed these tests fail rather
 * than skip.
 */

import { execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  afterAll,
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest";
import type { JobState } from "../src/helpers";
import type { LayoutHost } from "../src/layout-adapter-contract";
import { releaseRuntimeLayoutOverrides } from "../src/layout-config";
import {
  getLayoutController,
  type LayoutController,
} from "../src/layout-controller";
import {
  ensureSessionLayoutController,
  setLayoutRuntimeDepsForTests,
} from "../src/layout-runtime";
import {
  closeViewer,
  openViewer,
  registerLayoutViewers,
  setLayoutViewerDepsForTests,
  viewerFeedServer,
  viewerKey,
} from "../src/layout-viewer";
import { __resetMuxInstances } from "../src/multiplexer";
import { clearSessionScopes, type SessionScope } from "../src/session-scope";
import { createTestSessionScope } from "./session-scope-fixture";

function installedVersion(): string | undefined {
  try {
    return execFileSync("tmux", ["-V"], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
      timeout: 5_000,
    }).trim();
  } catch {
    // No tmux binary: there is nothing to verify against.
    return undefined;
  }
}

const describeTmux =
  installedVersion() === undefined ? describe.skip : describe;
const SOCKET_PREFIX = `pi-subagentura-layout-viewer-${process.pid}-${randomBytes(4).toString("hex")}`;
const OWNER = "layout-viewer-owner";
const JOB_ID = "0123456789abcdef";
let sequence = 0;

interface Server {
  readonly label: string;
  readonly path: string;
  readonly pid: string;
}

let server!: Server;
let root!: string;
let cwd!: string;

function tmux(args: readonly string[]): string {
  return execFileSync("tmux", ["-L", server.label, ...args], {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
    timeout: 5_000,
  });
}

/**
 * Every private server this file started and has not yet killed. Cleanup
 * kills them from afterEach, afterAll, and, as a backstop for a crashed or
 * timed-out run, the process exit handler.
 */
const liveServers = new Set<string>();

/** The socket tmux uses for `-L label`, from its own default location. */
function socketPathFor(label: string): string {
  const base = process.env.TMUX_TMPDIR || "/tmp";
  return join(base, `tmux-${process.getuid!()}`, label);
}

/** Kill a private server and unlink its socket. Never throws. */
function killServer(label: string): void {
  try {
    execFileSync("tmux", ["-L", label, "kill-server"], {
      stdio: "ignore",
      timeout: 5_000,
    });
  } catch {
    // The server already exited with its last pane, or never started.
  }
  try {
    // Only the socket named by this file's private label.
    rmSync(socketPathFor(label), { force: true });
  } catch {
    // Nothing more can be done from a cleanup path.
  }
  liveServers.delete(label);
}

function killAllServers(): void {
  for (const label of [...liveServers]) killServer(label);
}

process.on("exit", killAllServers);

function startServer(): Server {
  const label = `${SOCKET_PREFIX}-${++sequence}`;
  // Tracked before it exists, so a failure partway still cleans it up.
  liveServers.add(label);
  // -f /dev/null keeps the user's configuration out of the private server.
  // Pi's own pane runs `sleep`; new panes run a plain POSIX shell, so the
  // viewer's launch command really executes.
  const output = execFileSync(
    "tmux",
    [
      ...["-L", label, "-f", "/dev/null", "new-session", "-d"],
      ...["-s", "main", "-x", "200", "-y", "50", "exec sleep 86400"],
      ...[";", "set-option", "-g", "default-shell", "/bin/sh"],
      ...[";", "set-option", "-g", "default-command", "/bin/sh"],
      ...[";", "display-message", "-p", "#{socket_path}\t#{pid}"],
    ],
    { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], timeout: 5_000 },
  ).trim();
  const [path, pid] = output.split("\t") as [string, string];
  return { label, path, pid };
}

function host(): LayoutHost {
  return {
    mux: "tmux",
    hostPaneId: "%0",
    server: server.path,
    socketName: server.label,
  };
}

function allPanes(): string[] {
  return tmux(["list-panes", "-a", "-F", "#{pane_id}"]).trim().split("\n");
}

function capture(paneId: string): string {
  return tmux(["capture-pane", "-p", "-t", paneId]);
}

function job(output: string): JobState {
  return {
    id: JOB_ID,
    status: "running",
    startedAt: 0,
    liveStatus: { turn: 1, output, usage: {} },
  } as unknown as JobState;
}

describeTmux("viewer panes on tmux", () => {
  let scope!: SessionScope;
  let unregister: (() => void) | undefined;
  let socketBase!: string;

  beforeEach(() => {
    server = startServer();
    root = mkdtempSync(join(tmpdir(), "subagentura-layout-viewer-"));
    cwd = join(root, "project");
    mkdirSync(join(cwd, ".pi"), { recursive: true });
    socketBase = mkdtempSync("/tmp/pv-");
    vi.stubEnv("PI_CODING_AGENT_SESSION_DIR", join(root, "sessions"));
    vi.stubEnv("PI_SUBAGENTURA_TMUX_SOCKET", server.label);
    vi.stubEnv("TMUX", `${server.path},${server.pid},0`);
    vi.stubEnv("TMUX_PANE", "%0");
    __resetMuxInstances();
    clearSessionScopes();
    // The test process is not inside the server, so name the host pane; the
    // adapter, the backend, and the viewer process stay real.
    setLayoutRuntimeDepsForTests({ resolveHost: async () => host() });
    setLayoutViewerDepsForTests({ baseDir: socketBase, tickMs: 100 });
    unregister = registerLayoutViewers();
    writeFileSync(
      join(cwd, ".pi", "settings-extensions.json"),
      JSON.stringify({ "pi-subagentura": { layout: "main-stack" } }),
    );
    writeFileSync(
      join(process.env.PI_CODING_AGENT_DIR!, "settings-extensions.json"),
      JSON.stringify({ "pi-subagentura": { "layout-viewers": "in-process" } }),
    );
    scope = createTestSessionScope({
      pi: { getFlag: () => undefined } as never,
      cwd,
      sessionManager: {
        getSessionId: () => OWNER,
        getEntries: () => [],
      },
    });
  });

  afterEach(() => {
    // The servers go first and unconditionally: a failed step below, or a
    // beforeEach that failed partway, must never leave one running.
    killAllServers();
    const failures: unknown[] = [];
    const attempt = (step: () => void): void => {
      try {
        step();
      } catch (error) {
        failures.push(error);
      }
    };
    attempt(() => {
      const remove = unregister;
      unregister = undefined;
      remove?.();
    });
    attempt(() => setLayoutViewerDepsForTests());
    attempt(() => getLayoutController(OWNER)?.dispose());
    attempt(() => releaseRuntimeLayoutOverrides(OWNER));
    attempt(() => setLayoutRuntimeDepsForTests());
    attempt(() => clearSessionScopes());
    attempt(() => __resetMuxInstances());
    attempt(() => vi.unstubAllEnvs());
    attempt(() =>
      rmSync(
        join(process.env.PI_CODING_AGENT_DIR!, "settings-extensions.json"),
        { force: true },
      ),
    );
    if (root !== undefined) {
      attempt(() => rmSync(root, { recursive: true, force: true }));
    }
    if (socketBase !== undefined) {
      attempt(() => rmSync(socketBase, { recursive: true, force: true }));
    }
    if (failures.length > 0) throw failures[0];
  });

  afterAll(() => {
    killAllServers();
    process.off("exit", killAllServers);
  });

  async function controller(): Promise<LayoutController> {
    const found = await ensureSessionLayoutController(scope);
    if (found === undefined) throw new Error("no layout controller");
    return found;
  }

  async function openJobViewer(output: string): Promise<string> {
    const layout = await controller();
    scope.inProcessJobs.set(JOB_ID, job(output));
    const opened = await openViewer(OWNER, {
      kind: "in-process",
      jobId: JOB_ID,
    });
    expect(opened).toEqual({
      ok: true,
      id: viewerKey("in-process", JOB_ID),
      existing: false,
    });
    await layout.whenIdle();
    const paneId = layout
      .status()
      .assignments.find(
        (entry) => entry.key === viewerKey("in-process", JOB_ID),
      )?.paneId;
    if (paneId === undefined) throw new Error("viewer pane not bound");
    return paneId;
  }

  it("opens a viewer pane that renders the streamed job output and closes it", async () => {
    const paneId = await openJobViewer("VIEWER-MARKER-ONE");
    await vi.waitFor(
      () => expect(capture(paneId)).toContain("VIEWER-MARKER-ONE"),
      {
        timeout: 10_000,
        interval: 100,
      },
    );
    const feed = viewerFeedServer(OWNER)!;
    expect(feed.claimed(viewerKey("in-process", JOB_ID))).toBe(true);
    // The viewer consumed its one-use bootstrap and wrapper.
    expect(
      readdirSync(feed.dir).filter((name) => /^[bl]-/u.test(name)),
    ).toEqual([]);
    const layout = await controller();
    expect(
      layout.status().assignments.find((entry) => entry.paneId === paneId)
        ?.status.state,
    ).toBe("visible");

    // Streamed from memory: the job's new output reaches the pane, with the
    // escape character stripped so nothing is interpreted by the terminal.
    scope.inProcessJobs.set(
      JOB_ID,
      job("VIEWER-MARKER-ONE\nSTREAMED-TWO \u001b]2;hijacked\u0007 done"),
    );
    await vi.waitFor(() => expect(capture(paneId)).toContain("STREAMED-TWO"), {
      timeout: 10_000,
      interval: 100,
    });
    expect(
      tmux(["display-message", "-p", "-t", paneId, "#{pane_title}"]),
    ).not.toContain("hijacked");

    // Frames redraw in place: many updates leave no scrollback behind, and
    // neither the history nor the screen ever shows a token.
    for (let update = 0; update < 20; update++) {
      scope.inProcessJobs.set(
        JOB_ID,
        job(
          Array.from(
            { length: 80 },
            (_, line) => `update ${update} line ${line}`,
          ).join("\n"),
        ),
      );
      await new Promise((resolve) => setTimeout(resolve, 120));
    }
    await vi.waitFor(
      () => expect(capture(paneId)).toContain("update 19 line 79"),
      { timeout: 10_000, interval: 100 },
    );
    expect(
      tmux(["display-message", "-p", "-t", paneId, "#{history_size}"]).trim(),
    ).toBe("0");
    const history = tmux(["capture-pane", "-p", "-S", "-", "-t", paneId]);
    expect(history).not.toMatch(/[0-9a-f]{64}/u);
    expect(tmux(["capture-pane", "-p", "-S", "-", "-t", "%0"])).not.toMatch(
      /[0-9a-f]{64}/u,
    );

    // Keystrokes are ignored: the viewer keeps running and rendering.
    tmux(["send-keys", "-t", paneId, "-l", "typed input"]);
    tmux(["send-keys", "-t", paneId, "Enter"]);
    await new Promise((resolve) => setTimeout(resolve, 300));
    expect(allPanes()).toContain(paneId);
    expect(capture(paneId)).not.toContain("typed input");

    expect(closeViewer(viewerKey("in-process", JOB_ID))).toBe(true);
    expect(allPanes()).not.toContain(paneId);
    expect(existsSync(feed.dir)).toBe(false);
  });

  it("exits with the feed when the job goes away", async () => {
    const paneId = await openJobViewer("SHORT-LIVED");
    await vi.waitFor(() => expect(capture(paneId)).toContain("SHORT-LIVED"), {
      timeout: 10_000,
      interval: 100,
    });
    scope.inProcessJobs.delete(JOB_ID);
    await vi.waitFor(() => expect(allPanes()).not.toContain(paneId), {
      timeout: 10_000,
      interval: 100,
    });
    expect(viewerFeedServer(OWNER)).toBeUndefined();
  });

  it("closes the viewer when the user kills its pane", async () => {
    const paneId = await openJobViewer("KILLED-BY-USER");
    const feed = viewerFeedServer(OWNER)!;
    await vi.waitFor(
      () => expect(feed.connected(viewerKey("in-process", JOB_ID))).toBe(true),
      { timeout: 10_000, interval: 100 },
    );
    tmux(["kill-pane", "-t", paneId]);
    await vi.waitFor(() => expect(viewerFeedServer(OWNER)).toBeUndefined(), {
      timeout: 10_000,
      interval: 100,
    });
    expect(existsSync(feed.dir)).toBe(false);
  });
});
