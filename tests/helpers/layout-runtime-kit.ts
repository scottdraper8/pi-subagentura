/**
 * A tmux-shaped multiplexer backed by the layout simulator, so the real
 * launch path (`launchInteractiveSubagent`) and the real layout controller
 * run against one simulated server. Records every `createPane` argument.
 */

import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { vi } from "vitest";
import type { LayoutHost } from "../../src/layout-adapter-contract";
import { TmuxLayoutAdapter } from "../../src/layout-adapters/tmux";
import { getLayoutController } from "../../src/layout-controller";
import { releaseRuntimeLayoutOverrides } from "../../src/layout-config";
import type { Placement } from "../../src/layout-core";
import { setLayoutRuntimeDepsForTests } from "../../src/layout-runtime";
import {
  __resetMuxInstances,
  __setTmuxMultiplexer,
} from "../../src/multiplexer";
import type { Multiplexer } from "../../src/multiplexer-contracts";
import { tmuxPlacementSplitArgs } from "../../src/multiplexer-tmux";
import { clearSessionScopes } from "../../src/session-scope";
import { FakeTmux } from "./fake-layout-mux";

export const SERVER = "/tmp/pi-subagentura-layout-sim/default";
export const HOST: LayoutHost = {
  mux: "tmux",
  hostPaneId: "%0",
  server: SERVER,
};

export interface CreatePaneCall {
  readonly name: string;
  readonly cwd: string;
  readonly background: boolean;
  readonly placement?: Placement;
  readonly [key: string]: unknown;
}

export interface SimMux {
  readonly mux: Multiplexer;
  readonly creates: CreatePaneCall[];
  readonly kills: string[];
  /** Fail creations matching this predicate. */
  failCreate?: (call: CreatePaneCall) => boolean;
}

export function simulatedMux(fake: FakeTmux): SimMux {
  const sim: SimMux = {
    creates: [],
    kills: [],
    mux: undefined as unknown as Multiplexer,
  };
  const create = (opts: CreatePaneCall) => {
    sim.creates.push({ ...opts });
    if (sim.failCreate?.(opts) === true) throw new Error("create failed");
    const placement = opts.placement;
    let args: string[];
    let windowName: string | undefined;
    if (placement?.kind === "split" || placement?.kind === "split-focused") {
      args = tmuxPlacementSplitArgs(
        placement,
        { cwd: "/", parentPane: HOST.hostPaneId },
        undefined,
      );
    } else if (placement?.kind === "hidden" || opts.background) {
      windowName = String(opts["windowName"] ?? opts.name);
      args = ["new-window", "-d", "-n", windowName, "-P", "-F", "#{pane_id}"];
    } else {
      args = [
        "split-window",
        "-d",
        "-h",
        "-t",
        HOST.hostPaneId,
        "-P",
        "-F",
        "#{pane_id}",
      ];
    }
    const paneId = fake.exec(args).trim();
    return {
      paneId,
      session: "main",
      server: SERVER,
      ...(windowName === undefined ? {} : { windowName }),
    };
  };
  const mux = {
    name: "tmux",
    capabilities: {},
    isAvailable: () => true,
    createPane: vi.fn(create),
    killPane: vi.fn((paneId: string) => {
      sim.kills.push(paneId);
      if (fake.hasPane(paneId)) fake.exec(["kill-pane", "-t", paneId]);
    }),
    sendKeys: vi.fn(),
    sendEnter: vi.fn(),
    getPaneLiveness: (paneId: string) =>
      fake.hasPane(paneId) ? "alive" : "dead",
    getPaneLivenessAsync: async (paneId: string) =>
      fake.hasPane(paneId) ? "alive" : "dead",
    buildAttachCommands: () => ({
      attachCommand: "attach",
      focusCommand: "focus",
    }),
  } as unknown as Multiplexer;
  (sim as { mux: Multiplexer }).mux = mux;
  return sim;
}

export interface LayoutWorld {
  readonly root: string;
  readonly cwd: string;
  readonly fake: FakeTmux;
  readonly sim: SimMux;
  readonly owner: string;
  /** Pi API stub with flag reads and tool registration. */
  readonly pi: any;
  enable(values?: Record<string, string>): void;
  /** Global settings, for values a project file may not set. */
  enableGlobal(values: Record<string, string>): void;
  cleanup(): void;
}

function globalSettings(): string {
  const agentDir = process.env.PI_CODING_AGENT_DIR;
  if (agentDir === undefined) throw new Error("tests need an agent dir");
  return join(agentDir, "settings-extensions.json");
}

export function layoutWorld(owner = "layout-owner-1"): LayoutWorld {
  const root = mkdtempSync(join(tmpdir(), "subagentura-layout-runtime-"));
  const cwd = join(root, "project");
  mkdirSync(join(cwd, ".pi"), { recursive: true });
  vi.stubEnv("PI_CODING_AGENT_SESSION_DIR", join(root, "sessions"));
  vi.stubEnv("TMUX", `${SERVER},1,0`);
  vi.stubEnv("TMUX_PANE", HOST.hostPaneId);
  const fake = new FakeTmux();
  const { sessionId } = fake.newSession("main", 160, 48);
  fake.attach(sessionId);
  const sim = simulatedMux(fake);
  __setTmuxMultiplexer(sim.mux);
  setLayoutRuntimeDepsForTests({
    adapter: () => new TmuxLayoutAdapter({ runner: fake.runner }),
    hostInstance: async () => "4242",
    hostInstanceSync: () => "4242",
    resolveHost: async () => HOST,
  });
  const tools = new Map<string, any>();
  const pi = {
    tools,
    on: vi.fn(),
    getFlag: vi.fn(() => undefined),
    registerTool: vi.fn((tool: any) => tools.set(tool.name, tool)),
    getActiveTools: vi.fn(() => [...tools.keys()]),
    setActiveTools: vi.fn(),
    appendEntry: vi.fn(),
  };
  return {
    root,
    cwd,
    fake,
    sim,
    owner,
    pi,
    enable(values = { layout: "main-stack" }) {
      writeFileSync(
        join(cwd, ".pi", "settings-extensions.json"),
        JSON.stringify({ "pi-subagentura": values }),
      );
    },
    enableGlobal(values) {
      writeFileSync(
        globalSettings(),
        JSON.stringify({ "pi-subagentura": values }),
      );
    },
    cleanup() {
      rmSync(globalSettings(), { force: true });
      getLayoutController(owner)?.dispose();
      releaseRuntimeLayoutOverrides(owner);
      setLayoutRuntimeDepsForTests();
      __setTmuxMultiplexer(undefined);
      __resetMuxInstances();
      clearSessionScopes();
      vi.unstubAllEnvs();
      rmSync(root, { recursive: true, force: true });
    },
  };
}
