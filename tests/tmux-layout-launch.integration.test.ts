/**
 * Layouts through the real launch path on a real tmux server: every child is
 * launched with `launchInteractiveSubagent`, the real tmux backend creates
 * its pane where the layout controller says, and the session handlers
 * restore the original arrangement. Every server runs on an automatically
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
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  launchInteractiveSubagent,
  removeInteractiveSubagentState,
  type InteractiveSubagentState,
} from "../src/interactive-tmux";
import type { LayoutHost } from "../src/layout-adapter-contract";
import {
  parseLayout,
  serializeLayout,
} from "../src/layout-adapters/tmux-layout";
import { releaseRuntimeLayoutOverrides } from "../src/layout-config";
import {
  getLayoutController,
  type LayoutController,
} from "../src/layout-controller";
import { setLayoutRuntimeDepsForTests } from "../src/layout-runtime";
import { __resetMuxInstances } from "../src/multiplexer";
import { TMUX_PARKING_WINDOW_OPTION } from "../src/multiplexer-contracts";
import { TmuxMultiplexer } from "../src/multiplexer-tmux";
import { registerSessionHandlers } from "../src/session-handlers";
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
const SOCKET_PREFIX = `pi-subagentura-layout-launch-${process.pid}-${randomBytes(4).toString("hex")}`;
const PANE_COMMAND = "exec sleep 86400";
const OWNER = "layout-launch-owner";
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

function startServer(w: number, h: number): Server {
  const label = `${SOCKET_PREFIX}-${++sequence}`;
  // -f /dev/null keeps the user's configuration out of the private server.
  // Panes run `sleep`, so the launch command typed into them is inert.
  const output = execFileSync(
    "tmux",
    [
      ...["-L", label, "-f", "/dev/null", "new-session", "-d"],
      ...["-s", "main", "-x", `${w}`, "-y", `${h}`, PANE_COMMAND],
      ...[";", "set-option", "-g", "default-command", PANE_COMMAND],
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

function windowLayout(): string {
  const text = tmux(["display-message", "-p", "-t", "%0", "#{window_layout}"]);
  return serializeLayout(parseLayout(text.trim()).root);
}

function hostWindowPanes(): string[] {
  return tmux(["list-panes", "-t", "%0", "-F", "#{pane_id}"])
    .trim()
    .split("\n");
}

function parkedPanes(): string[] {
  return tmux([
    "list-panes",
    "-s",
    "-t",
    "%0",
    "-F",
    `#{pane_id}\t#{${TMUX_PARKING_WINDOW_OPTION}}`,
  ])
    .trim()
    .split("\n")
    .flatMap((line) => {
      const [paneId, parking] = line.split("\t");
      return parking === "%0" ? [paneId!] : [];
    });
}

function paneGeometry(paneId: string): { left: number; width: number } {
  const [left, width] = tmux([
    "display-message",
    "-p",
    "-t",
    paneId,
    "#{pane_left}\t#{pane_width}",
  ])
    .trim()
    .split("\t")
    .map(Number) as [number, number];
  return { left, width };
}

function controller(): LayoutController {
  const found = getLayoutController(OWNER);
  if (found === undefined) throw new Error("no layout controller");
  return found;
}

describeTmux("layouts through the real launch path on tmux", () => {
  let handlers!: Map<string, Function[]>;
  let scope!: SessionScope;
  let ctx!: any;

  beforeEach(() => {
    server = startServer(200, 50);
    root = mkdtempSync(join(tmpdir(), "subagentura-layout-launch-"));
    cwd = join(root, "project");
    mkdirSync(join(cwd, ".pi"), { recursive: true });
    vi.stubEnv("PI_CODING_AGENT_SESSION_DIR", join(root, "sessions"));
    vi.stubEnv("PI_SUBAGENTURA_TMUX_SOCKET", server.label);
    vi.stubEnv("TMUX", `${server.path},${server.pid},0`);
    vi.stubEnv("TMUX_PANE", "%0");
    __resetMuxInstances();
    clearSessionScopes();
    // The test process is not inside the server, so name the host pane; the
    // adapter, the server-instance probe, and the backend stay real.
    setLayoutRuntimeDepsForTests({ resolveHost: async () => host() });
  });

  function enableLayout(): void {
    writeFileSync(
      join(cwd, ".pi", "settings-extensions.json"),
      JSON.stringify({
        "pi-subagentura": {
          layout: "main-stack",
          "layout-restore": "on-close",
        },
      }),
    );
  }

  /** A fresh extension runtime starting the same Pi session. */
  function openSession(reason: string): void {
    handlers = new Map();
    const pi = {
      on: vi.fn((name: string, handler: Function) => {
        handlers.set(name, [...(handlers.get(name) ?? []), handler]);
      }),
      getFlag: vi.fn(() => undefined),
      appendEntry: vi.fn(),
      sendMessage: vi.fn(),
    };
    scope = registerSessionHandlers(pi as any, undefined, true, () => false);
    ctx = {
      cwd,
      ui: { setStatus: vi.fn(), setWidget: vi.fn(), notify: vi.fn() },
      sessionManager: {
        getSessionId: () => OWNER,
        getSessionFile: () => join(root, "session.jsonl"),
        getEntries: () => [],
        getBranch: () => [],
      },
    };
    handlers.get("session_start")![0]!({ reason }, ctx);
  }

  function shutdown(reason: string): unknown {
    return handlers.get("session_shutdown")![0]!({ reason }, ctx);
  }

  afterEach(() => {
    getLayoutController(OWNER)?.dispose();
    releaseRuntimeLayoutOverrides(OWNER);
    setLayoutRuntimeDepsForTests();
    clearSessionScopes();
    __resetMuxInstances();
    vi.unstubAllEnvs();
    try {
      execFileSync("tmux", ["-L", server.label, "kill-server"], {
        stdio: "ignore",
        timeout: 5_000,
      });
    } catch {
      // The server already exited with its last pane.
    }
    // Only a socket file this test created, named by its private label.
    if (server.path.endsWith(`/${server.label}`)) {
      rmSync(server.path, { force: true });
    }
    rmSync(root, { recursive: true, force: true });
  });

  async function launch(name: string): Promise<InteractiveSubagentState> {
    const state = await launchInteractiveSubagent({
      name,
      task: "layout task",
      cwd,
      parentCwd: cwd,
      parentSessionId: OWNER,
      muxPreference: "tmux",
      sessionScope: scope,
    });
    await controller().whenIdle();
    return state;
  }

  it("places agents in the stack, parks overflow, and restores on close", async () => {
    enableLayout();
    openSession("startup");
    const original = windowLayout();
    const states: InteractiveSubagentState[] = [];
    for (const name of ["a", "b", "c", "d"]) states.push(await launch(name));
    const [a, b, c, d] = states as [
      InteractiveSubagentState,
      InteractiveSubagentState,
      InteractiveSubagentState,
      InteractiveSubagentState,
    ];

    expect(new Set(hostWindowPanes())).toEqual(
      new Set(["%0", a.paneId, b.paneId, c.paneId]),
    );
    expect(parkedPanes()).toEqual([d.paneId]);
    for (const state of states) expect(state.layoutManaged).toBe(true);
    // main-stack: Pi keeps the left 60%, agents stack in one right column.
    const pi = paneGeometry("%0");
    expect(pi.left).toBe(0);
    expect(Math.abs(pi.width - 120)).toBeLessThanOrEqual(2);
    for (const state of [a, b, c]) {
      expect(paneGeometry(state.paneId).left).toBe(pi.width + 1);
    }
    expect(controller().status()).toMatchObject({
      presetId: "main-stack",
      mode: "active",
    });

    for (const state of states) {
      removeInteractiveSubagentState(state);
      tmux(["kill-pane", "-t", state.paneId]);
      controller().requestReconcile();
      await controller().whenIdle();
    }
    expect(windowLayout()).toBe(original);
    expect(controller().status().mode).toBe("idle");
  });

  it("kills the managed panes and then restores exactly on a fresh session", async () => {
    enableLayout();
    openSession("startup");
    // An unmanaged pane above Pi must come back byte-identical.
    const above = tmux([
      ...["split-window", "-d", "-v", "-b", "-t", "%0", "-l", "12"],
      ...["-P", "-F", "#{pane_id}"],
    ]).trim();
    const original = windowLayout();
    const states: InteractiveSubagentState[] = [];
    for (const name of ["a", "b", "c", "d"]) states.push(await launch(name));
    expect(hostWindowPanes()).toHaveLength(5);

    await shutdown("new");

    expect(new Set(hostWindowPanes())).toEqual(new Set([above, "%0"]));
    expect(parkedPanes()).toEqual([]);
    expect(windowLayout()).toBe(original);
    expect(getLayoutController(OWNER)).toBeUndefined();
  });

  it("keeps the arrangement and the saved layout across quit, reload, and resume", async () => {
    enableLayout();
    openSession("startup");
    const states: InteractiveSubagentState[] = [];
    for (const name of ["a", "b"]) states.push(await launch(name));
    const arranged = windowLayout();
    const panes = new Set(hostWindowPanes());
    expect(panes).toEqual(new Set(["%0", ...states.map((s) => s.paneId)]));

    for (const [stop, start] of [
      ["quit", "startup"],
      ["reload", "reload"],
      ["resume", "resume"],
    ] as const) {
      // Continuity transitions never restore and never wait.
      expect(shutdown(stop)).toBeUndefined();
      expect(getLayoutController(OWNER)).toBeUndefined();
      expect(windowLayout()).toBe(arranged);
      expect(new Set(hostWindowPanes())).toEqual(panes);
      const saved = JSON.parse(
        readFileSync(join(cwd, ".pi", "subagentura-layout.json"), "utf8"),
      );
      expect(Object.keys(saved.sessions)).toEqual([OWNER]);
      expect(saved.sessions[OWNER].controller.hostInstance).toBe(server.pid);

      openSession(start);
      await vi.waitFor(() => expect(getLayoutController(OWNER)).toBeDefined());
      await controller().whenIdle();
      // The restarted session re-adopts the rehydrated agents in place.
      expect(
        controller()
          .status()
          .assignments.map((entry) => entry.key)
          .sort(),
      ).toEqual(states.map((state) => state.id).sort());
      expect(windowLayout()).toBe(arranged);
    }
  });
});

describeTmux("layouts off through the real launch path on tmux", () => {
  let scope!: SessionScope;

  beforeEach(() => {
    server = startServer(200, 50);
    root = mkdtempSync(join(tmpdir(), "subagentura-layout-off-"));
    cwd = join(root, "project");
    mkdirSync(join(cwd, ".pi"), { recursive: true });
    vi.stubEnv("PI_CODING_AGENT_SESSION_DIR", join(root, "sessions"));
    vi.stubEnv("PI_SUBAGENTURA_TMUX_SOCKET", server.label);
    vi.stubEnv("TMUX", `${server.path},${server.pid},0`);
    vi.stubEnv("TMUX_PANE", "%0");
    __resetMuxInstances();
    clearSessionScopes();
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
    vi.restoreAllMocks();
    clearSessionScopes();
    __resetMuxInstances();
    vi.unstubAllEnvs();
    try {
      execFileSync("tmux", ["-L", server.label, "kill-server"], {
        stdio: "ignore",
        timeout: 5_000,
      });
    } catch {
      // The server already exited with its last pane.
    }
    if (server.path.endsWith(`/${server.label}`)) {
      rmSync(server.path, { force: true });
    }
    rmSync(root, { recursive: true, force: true });
  });

  it("creates the same panes with the same arguments as without layouts", async () => {
    const createPane = vi.spyOn(TmuxMultiplexer.prototype, "createPane");
    const launchOne = (name: string, background?: boolean) =>
      launchInteractiveSubagent({
        name,
        task: "parity task",
        cwd,
        parentCwd: cwd,
        parentSessionId: OWNER,
        muxPreference: "tmux",
        sessionScope: scope,
        ...(background === undefined ? {} : { background }),
      });
    const hidden = await launchOne("hidden");
    const visible = await launchOne("visible", false);

    const expected = (name: string, background: boolean, id: string) => ({
      name,
      cwd,
      background,
      context: expect.objectContaining({
        kind: "attached",
        mux: "tmux",
        paneId: "%0",
        server: server.path,
      }),
      windowName: name,
      id,
    });
    expect(createPane.mock.calls.map(([opts]) => opts)).toEqual([
      expected("hidden", true, hidden.id),
      expected("visible", false, visible.id),
    ]);
    // Hidden: its own named window. Visible: a split beside Pi.
    expect(hidden.windowName).toBe("hidden");
    expect(hostWindowPanes()).toEqual(["%0", visible.paneId]);
    expect(
      tmux(["display-message", "-p", "-t", hidden.paneId, "#{window_name}"]),
    ).toBe("hidden\n");
    expect(parkedPanes()).toEqual([]);
    expect(getLayoutController(OWNER)).toBeUndefined();
    expect(existsSync(join(cwd, ".pi", "subagentura-layout.json"))).toBe(false);
  });
});
