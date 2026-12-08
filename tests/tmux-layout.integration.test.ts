/**
 * tmux layout adapter against real tmux servers, plus differential tests
 * that run the same operation sequences on the simulator and require the
 * same observations and layouts. Every server runs on an automatically
 * generated private `-L` socket and is killed afterwards; the user's tmux
 * server is never contacted. When tmux is installed these tests fail rather
 * than skip.
 */

import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomBytes } from "node:crypto";
import { afterEach, describe, expect, it } from "vitest";
import type { LayoutOp, PaneCell } from "../src/layout-core";
import { compile } from "../src/layout-presets";
import type {
  AdapterObservation,
  LayoutHost,
  LayoutSnapshot,
} from "../src/layout-adapter-contract";
import {
  PARKING_OPTION,
  TmuxLayoutAdapter,
  execTmuxRunner,
  parseTmuxVersion,
  versionAtLeast,
  type TmuxRunner,
} from "../src/layout-adapters/tmux";
import {
  layoutPanes,
  parseLayout,
  serializeLayout,
} from "../src/layout-adapters/tmux-layout";
import { TmuxMultiplexer } from "../src/multiplexer-tmux";
import { FakeTmux } from "./helpers/fake-layout-mux";
import { config, preset } from "./helpers/layout-sim";
import { TmuxLayoutHarness } from "./helpers/tmux-layout-harness";
import { ControllerDriver } from "./helpers/layout-controller-kit";
import {
  releaseRuntimeLayoutOverrides,
  setRuntimeLayoutOverride,
} from "../src/layout-config";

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

const VERSION = installedVersion();
const PARSED = VERSION === undefined ? undefined : parseTmuxVersion(VERSION);
const JSON_LAYOUTS =
  PARSED !== undefined && versionAtLeast(PARSED, { major: 3, minor: 8 });
const SOCKET_PREFIX = `${
  process.env.PI_SUBAGENTURA_TMUX_SOCKET ?? "pi-subagentura-layout"
}-${process.pid}-${randomBytes(4).toString("hex")}`;
/** Socket label and the socket file tmux created for it. */
const sockets: { label: string; path: string }[] = [];
let sequence = 0;

const PANE_COMMAND = "exec sleep 86400";

class RealServer {
  readonly socket = `${SOCKET_PREFIX}-${++sequence}`;

  constructor(w: number, h: number) {
    // -f /dev/null keeps the user's configuration out of the private server.
    const path = execFileSync(
      "tmux",
      [
        ...["-L", this.socket, "-f", "/dev/null", "new-session", "-d"],
        ...["-s", "main", "-x", `${w}`, "-y", `${h}`, PANE_COMMAND],
        ...[";", "set-option", "-g", "default-command", PANE_COMMAND],
        ...[";", "display-message", "-p", "#{socket_path}"],
      ],
      { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], timeout: 5_000 },
    ).trim();
    sockets.push({ label: this.socket, path });
  }

  exec(args: readonly string[]): string {
    return execFileSync("tmux", ["-L", this.socket, ...args], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
      timeout: 5_000,
    });
  }

  get runner(): TmuxRunner {
    return execTmuxRunner;
  }

  get host(): LayoutHost {
    return { mux: "tmux", hostPaneId: "%0", socketName: this.socket };
  }

  windowLayout(target = "%0"): string {
    const text = this.exec([
      "display-message",
      "-p",
      "-t",
      target,
      "#{window_layout}",
    ]);
    return serializeLayout(parseLayout(text.trim()).root);
  }
}

/** The simulator, configured like the installed tmux. */
class SimServer {
  readonly fake = new FakeTmux({ version: JSON_LAYOUTS ? "3.8" : "3.4" });

  constructor(w: number, h: number) {
    this.fake.newSession("main", w, h);
  }

  exec(args: readonly string[]): string {
    return this.fake.exec(args);
  }

  get runner(): TmuxRunner {
    return this.fake.runner;
  }

  get host(): LayoutHost {
    return { mux: "tmux", hostPaneId: "%0", socketName: "sim" };
  }

  windowLayout(target = "%0"): string {
    return serializeLayout(this.fake.paneWindow(target).root);
  }
}

type Server = RealServer | SimServer;

afterEach(() => {
  for (const { label, path } of sockets.splice(0)) {
    try {
      execFileSync("tmux", ["-L", label, "kill-server"], {
        stdio: "ignore",
        timeout: 5_000,
      });
    } catch {
      // The server already exited with its last pane.
    }
    // Only a socket file this test created, named by its private label.
    if (path.endsWith(`/${label}`)) rmSync(path, { force: true });
  }
});

async function observe(
  server: Server,
  adapter: TmuxLayoutAdapter,
  managed: readonly string[],
  snapshot: LayoutSnapshot,
): Promise<AdapterObservation> {
  const result = await adapter.observe({
    host: server.host,
    managed,
    snapshot,
  });
  if (!result.ok) throw new Error(`observe failed: ${result.reason}`);
  return result.observation;
}

function split(server: Server, target: string, ...flags: string[]): string {
  return server
    .exec([
      "split-window",
      "-d",
      ...flags,
      "-t",
      target,
      "-P",
      "-F",
      "#{pane_id}",
    ])
    .trim();
}

interface Trace {
  readonly original: string;
  readonly observations: AdapterObservation[];
  readonly layouts: string[];
  readonly statuses: string[][];
  /** Windows tagged as this host's parking window after each step. */
  readonly parkingWindows: number[];
}

/**
 * A scripted sequence of placements and adapter operations: an unmanaged pane
 * above the host, three agents, parking into the shared window, unparking,
 * swapping, a compiled geometry, and an exact restore.
 */
async function scriptedOps(server: Server): Promise<Trace> {
  const adapter = new TmuxLayoutAdapter({ runner: server.runner });
  const { host } = server;
  split(server, "%0", "-v", "-b", "-l", "12");
  const trace: Trace = {
    original: server.windowLayout(),
    observations: [],
    layouts: [],
    statuses: [],
    parkingWindows: [],
  };
  const snap = await adapter.snapshot({ host });
  if (!snap.ok) throw new Error(snap.reason);
  const snapshot = snap.snapshot;
  const a = split(server, "%0", "-h", "-l", "40%");
  const b = split(server, a, "-v");
  const c = split(server, b, "-v");
  const managed = [a, b, c];
  const record = async (ops: readonly LayoutOp[]): Promise<void> => {
    const result = await adapter.apply({ host, ops, managed, snapshot });
    trace.statuses.push(result.outcomes.map((o) => o.status));
    trace.observations.push(await observe(server, adapter, managed, snapshot));
    trace.layouts.push(server.windowLayout());
    const tags = server.exec([
      "list-windows",
      "-a",
      "-F",
      `#{${PARKING_OPTION}}`,
    ]);
    trace.parkingWindows.push(
      tags.split("\n").filter((tag) => tag === "%0").length,
    );
  };
  await record([]);
  await record([
    { kind: "park", paneId: c },
    { kind: "park", paneId: b },
  ]);
  await record([
    { kind: "unpark", paneId: b, anchorPaneId: a, direction: "down" },
    { kind: "swap", a, b },
  ]);
  const obs = trace.observations.at(-1)!;
  const cells = compile(preset("main-stack"), 2, obs.hostSize);
  const agents = obs.region.filter((paneId) => paneId !== "%0");
  const target: PaneCell[] = cells.map(({ slot, ...rect }) => ({
    paneId: slot === "main" ? "%0" : agents[slot]!,
    ...rect,
  }));
  await record([{ kind: "geometry", cells: target }]);
  await record([
    { kind: "unpark", paneId: c, anchorPaneId: "%0", direction: "left" },
  ]);
  for (const paneId of managed) server.exec(["kill-pane", "-t", paneId]);
  await record([{ kind: "restore" }]);
  return trace;
}

const describeTmux = VERSION === undefined ? describe.skip : describe;

describeTmux(`tmux layout adapter on ${VERSION ?? "no tmux"}`, () => {
  it("negotiates full capabilities on supported versions", async () => {
    const server = new RealServer(160, 48);
    const caps = await new TmuxLayoutAdapter().capabilities(server.host);
    expect(PARSED).toBeDefined();
    expect(caps.observe).toBe("geometry");
    expect(caps.applyGeometry).toBe(true);
  });

  it("runs the scripted operations and restores the original exactly", async () => {
    const server = new RealServer(160, 48);
    const trace = await scriptedOps(server);
    expect(trace.statuses.flat().every((status) => status === "applied")).toBe(
      true,
    );
    // Both parks share one parking window.
    expect(trace.observations[1]!.parked).toHaveLength(2);
    expect(trace.parkingWindows[1]).toBe(1);
    const restored = trace.layouts.at(-1)!;
    expect(
      layoutPanes(parseLayout(restored).root).map((p) => p.paneId),
    ).toEqual(["%1", "%0"]);
    expect(restored).toBe(trace.original);
  });

  it("keeps unmanaged cells byte-identical through geometry", async () => {
    const server = new RealServer(240, 60);
    const adapter = new TmuxLayoutAdapter();
    split(server, "%0", "-h", "-b", "-l", "50");
    const snap = await adapter.snapshot({ host: server.host });
    if (!snap.ok) throw new Error(snap.reason);
    const a = split(server, "%0", "-h");
    const b = split(server, a, "-v");
    const entry = (): string => {
      const root = parseLayout(
        server
          .exec(["display-message", "-p", "-t", "%0", "#{window_layout}"])
          .trim(),
      ).root;
      return serializeLayout(layoutPanes(root).find((p) => p.paneId === "%1")!);
    };
    const before = entry();
    const obs = await observe(server, adapter, [a, b], snap.snapshot);
    const compiled = compile(preset("grid"), 2, obs.hostSize);
    expect(compiled).toHaveLength(3);
    const cells = compiled.map(({ slot, ...rect }) => ({
      paneId: slot === "main" ? "%0" : [a, b][slot]!,
      ...rect,
    }));
    const { outcomes } = await adapter.apply({
      host: server.host,
      ops: [{ kind: "geometry", cells }],
      managed: [a, b],
      snapshot: snap.snapshot,
      expectFingerprint: obs.fingerprint,
    });
    expect(outcomes[0]!.status).toBe("applied");
    expect(entry()).toBe(before);
    expect(
      (await observe(server, adapter, [a, b], snap.snapshot)).cells,
    ).toEqual(cells);
  });

  it("keeps a parked pane's space inside the region", async () => {
    const server = new RealServer(160, 48);
    const adapter = new TmuxLayoutAdapter();
    split(server, "%0", "-v");
    const snap = await adapter.snapshot({ host: server.host });
    if (!snap.ok) throw new Error(snap.reason);
    const entry = (): string =>
      serializeLayout(
        layoutPanes(parseLayout(server.windowLayout()).root).find(
          (pane) => pane.paneId === "%1",
        )!,
      );
    const before = entry();
    const a = split(server, "%0", "-v");
    const { outcomes } = await adapter.apply({
      host: server.host,
      ops: [{ kind: "park", paneId: a }],
      managed: [a],
      snapshot: snap.snapshot,
    });
    expect(outcomes[0]!.status).toBe("applied");
    expect(entry()).toBe(before);
    const tag = server
      .exec(["display-message", "-p", "-t", a, `#{${PARKING_OPTION}}`])
      .trim();
    expect(tag).toBe("%0");
  });

  it("refuses a stale compare-and-swap on a real server", async () => {
    const server = new RealServer(160, 48);
    const adapter = new TmuxLayoutAdapter();
    const snap = await adapter.snapshot({ host: server.host });
    if (!snap.ok) throw new Error(snap.reason);
    const a = split(server, "%0", "-h");
    const obs = await observe(server, adapter, [a], snap.snapshot);
    server.exec(["resize-pane", "-t", a, "-x", "30"]);
    const { cols, rows } = obs.hostSize;
    const op: LayoutOp = {
      kind: "geometry",
      cells: [
        { paneId: "%0", x: 0, y: 0, cols: 100, rows },
        { paneId: a, x: 100, y: 0, cols: cols - 100, rows },
      ],
    };
    const racing: TmuxRunner = {
      run: async (args, options) => {
        if (args.includes("if-shell"))
          server.exec(["resize-pane", "-t", a, "-x", "40"]);
        return execTmuxRunner.run(args, options);
      },
      runSync: execTmuxRunner.runSync,
    };
    const raced = new TmuxLayoutAdapter({ runner: racing });
    const { outcomes } = await raced.apply({
      host: server.host,
      ops: [op],
      managed: [a],
      snapshot: snap.snapshot,
    });
    expect(outcomes[0]).toEqual({ op, status: "refused", reason: "stale" });
  });

  it("restores synchronously after managed panes are killed", async () => {
    const server = new RealServer(160, 48);
    const adapter = new TmuxLayoutAdapter();
    split(server, "%0", "-h", "-l", "60");
    const original = server.windowLayout();
    const snap = await adapter.snapshot({ host: server.host });
    if (!snap.ok) throw new Error(snap.reason);
    const a = split(server, "%1", "-v", "-b");
    const b = split(server, "%0", "-h", "-b");
    expect(adapter.restoreSync(server.host, snap.snapshot)).toEqual({
      ok: false,
      reason: "mismatch",
    });
    // The new-session/fork order: kill managed panes first, then restore.
    server.exec(["kill-pane", "-t", a]);
    server.exec(["kill-pane", "-t", b]);
    // The user also dragged the border while agents were running.
    server.exec(["resize-pane", "-t", "%1", "-x", "40"]);
    expect(server.windowLayout()).not.toBe(original);
    const started = Date.now();
    expect(adapter.restoreSync(server.host, snap.snapshot)).toEqual({
      ok: true,
      changed: true,
    });
    expect(Date.now() - started).toBeLessThan(2_000);
    expect(server.windowLayout()).toBe(original);
  });

  it("detects a user resize as geometry drift and leaves it alone", async () => {
    const server = new RealServer(200, 50);
    const harness = await TmuxLayoutHarness.create(
      server.runner,
      server.host,
      config({ preset: preset("main-stack"), cap: 3 }),
    );
    await harness.launch("a");
    await harness.launch("b");
    const pane = harness.panes.get("a")!;
    server.exec(["resize-pane", "-t", pane, "-y", "10"]);
    const settled = server.windowLayout();
    const step = await harness.step({ type: "tick" }, 1_000);
    expect(step.drifted).toBe(true);
    expect(harness.state.mode).toBe("manual-geometry");
    await harness.step({ type: "tick" }, 1_000);
    expect(server.windowLayout()).toBe(settled);
  });

  it("creates panes where the placement hint says, without moving focus", () => {
    const server = new RealServer(160, 48);
    const socketPath = server
      .exec(["display-message", "-p", "-t", "%0", "#{socket_path}"])
      .trim();
    const mux = new TmuxMultiplexer({
      kind: "attached",
      mux: "tmux",
      paneId: "%0",
      server: socketPath,
    });
    const down = mux.createPane({
      name: "below",
      cwd: "/",
      background: true,
      placement: {
        kind: "split",
        anchorPaneId: "%0",
        direction: "down",
        sizePercent: 25,
      },
    });
    expect(down.windowName).toBeUndefined();
    const geometry = server
      .exec([
        "display-message",
        "-p",
        "-t",
        down.paneId,
        "#{pane_top} #{pane_height}",
      ])
      .trim();
    expect(geometry).toBe(`${48 - 12} 12`);
    const hidden = mux.createPane({
      name: "hidden",
      cwd: "/",
      background: false,
      placement: { kind: "hidden" },
    });
    // Hidden panes share the host's parking window and are addressed by pane.
    expect(hidden.windowName).toBeUndefined();
    const second = mux.createPane({
      name: "second",
      cwd: "/",
      background: true,
      placement: { kind: "hidden" },
    });
    const windowOf = (paneId: string): string =>
      server
        .exec(["display-message", "-p", "-t", paneId, "#{window_id}"])
        .trim();
    expect(windowOf(second.paneId)).toBe(windowOf(hidden.paneId));
    expect(
      server
        .exec([
          "display-message",
          "-p",
          "-t",
          hidden.paneId,
          `#{${PARKING_OPTION}}:#{window_name}`,
        ])
        .trim(),
    ).toBe("%0:subagents");
    const active = server
      .exec(["display-message", "-p", "-t", "main", "#{pane_id}"])
      .trim();
    expect(active).toBe("%0");
  });

  it.runIf(JSON_LAYOUTS)(
    "goes manual when a tmux 3.8 floating pane overlaps",
    async () => {
      const server = new RealServer(160, 48);
      const adapter = new TmuxLayoutAdapter();
      split(server, "%0", "-h", "-b", "-l", "60");
      const snap = await adapter.snapshot({ host: server.host });
      if (!snap.ok) throw new Error(snap.reason);
      server.exec([
        "new-pane",
        "-d",
        "-t",
        "%0",
        "-X",
        "0",
        "-Y",
        "0",
        "-x",
        "10",
        "-y",
        "5",
      ]);
      expect(
        (await observe(server, adapter, [], snap.snapshot)).manual,
      ).toBeUndefined();
      server.exec([
        "new-pane",
        "-d",
        "-t",
        "%0",
        "-X",
        "100",
        "-Y",
        "5",
        "-x",
        "20",
        "-y",
        "5",
      ]);
      expect((await observe(server, adapter, [], snap.snapshot)).manual).toBe(
        "floating",
      );
    },
  );
});

describeTmux("simulator versus real tmux", () => {
  it("agrees on every observation of the scripted operations", async () => {
    const real = await scriptedOps(new RealServer(160, 48));
    const sim = await scriptedOps(new SimServer(160, 48));
    expect(sim.statuses).toEqual(real.statuses);
    expect(sim.layouts).toEqual(real.layouts);
    expect(sim.observations).toEqual(real.observations);
  });

  for (const presetId of ["main-stack", "grid", "bottom-strip", "focus"]) {
    it(`agrees on the ${presetId} layout loop`, async () => {
      const run = async (server: Server) => {
        server.exec(["split-window", "-d", "-h", "-t", "%0", "-l", "30"]);
        const harness = await TmuxLayoutHarness.create(
          server.runner,
          server.host,
          config({ preset: preset(presetId), cap: 3, restore: "on-close" }),
        );
        const seen: unknown[] = [];
        const note = async () => {
          const { fingerprint, ...obs } = await harness.observe();
          seen.push({ obs, fingerprint, layout: server.windowLayout() });
        };
        for (const key of ["a", "b", "c", "d"]) {
          await harness.launch(key);
          await note();
        }
        await harness.step({ type: "userPromote", key: "d" }, 6_000);
        await note();
        await harness.close("a");
        await note();
        for (const key of ["b", "c", "d"]) await harness.close(key);
        await harness.step({ type: "tick" }, 120_000);
        await note();
        const outcomes = harness.steps.flatMap((step) =>
          step.outcomes.map((o) => `${o.op.kind}:${o.status}`),
        );
        return { seen, outcomes };
      };
      const real = await run(new RealServer(200, 50));
      const sim = await run(new SimServer(200, 50));
      expect(sim.outcomes).toEqual(real.outcomes);
      expect(sim.seen).toEqual(real.seen);
    });
  }
});

const CONTROLLER_OWNER = "tmux-layout-controller-integration";

describeTmux("layout controller on a real tmux server", () => {
  afterEach(() => {
    releaseRuntimeLayoutOverrides(CONTROLLER_OWNER);
  });

  let settingsRoot: string | undefined;

  afterEach(() => {
    if (settingsRoot !== undefined) {
      rmSync(settingsRoot, { recursive: true, force: true });
    }
    settingsRoot = undefined;
  });

  function controller(server: Server, restore = "on-close") {
    settingsRoot = mkdtempSync(join(tmpdir(), "subagentura-layout-tmux-"));
    const storage = {
      cwd: join(settingsRoot, "project"),
      agentDir: join(settingsRoot, "agent"),
    };
    mkdirSync(join(storage.cwd, ".pi"), { recursive: true });
    mkdirSync(storage.agentDir, { recursive: true });
    setRuntimeLayoutOverride(CONTROLLER_OWNER, "layout", "main-stack");
    setRuntimeLayoutOverride(CONTROLLER_OWNER, "layout-restore", restore);
    return new ControllerDriver(server.runner, server.host, {
      owner: CONTROLLER_OWNER,
      storage,
      adapter: new TmuxLayoutAdapter({ runner: server.runner }),
    });
  }

  function region(server: Server): string[] {
    return server
      .exec(["list-panes", "-t", "%0", "-F", "#{pane_id}"])
      .trim()
      .split("\n");
  }

  it("parks overflow, refills, and restores the original exactly", async () => {
    const server = new RealServer(160, 48);
    split(server, "%0", "-h", "-b", "-l", "40");
    const original = server.windowLayout();
    const driver = controller(server);
    await driver.controller.start();
    for (const key of ["a", "b", "c", "d", "e"]) await driver.launch(key);
    expect(driver.visibleKeys()).toEqual(["a", "b", "c"]);
    expect(region(server)).toHaveLength(5);
    for (const key of ["d", "e"]) {
      expect(driver.stateOf(key)).toBe("parked");
      expect(region(server)).not.toContain(driver.pane(key));
    }
    await driver.close("b");
    expect(driver.stateOf("e")).toBe("visible");
    expect(region(server)).toContain(driver.pane("e"));
    for (const key of ["a", "c", "d", "e"]) await driver.close(key);
    expect(driver.controller.status().mode).toBe("idle");
    expect(server.windowLayout()).toBe(original);
    driver.controller.dispose();
  });

  it("leaves a user resize alone and skips the restore", async () => {
    const server = new RealServer(160, 48);
    const driver = controller(server);
    await driver.controller.start();
    await driver.launch("a");
    await driver.launch("b");
    server.exec(["resize-pane", "-t", driver.pane("a"), "-x", "30"]);
    driver.controller.requestReconcile();
    await driver.controller.whenIdle();
    expect(driver.controller.status().mode).toBe("manual-geometry");
    const resized = server.windowLayout();
    driver.controller.requestReconcile();
    await driver.controller.whenIdle();
    expect(server.windowLayout()).toBe(resized);
    driver.controller.dispose();
    await driver.killAll();
    expect(driver.controller.restoreSync()).toEqual({
      status: "skipped",
      reason: "manual",
    });
  });

  it("restores synchronously after the managed panes are killed", async () => {
    const server = new RealServer(160, 48);
    split(server, "%0", "-v", "-b", "-l", "12");
    const original = server.windowLayout();
    const driver = controller(server, "on-idle");
    await driver.controller.start();
    for (const key of ["a", "b", "c", "d"]) await driver.launch(key);
    driver.controller.dispose();
    expect(driver.controller.restoreSync()).toEqual({
      status: "failed",
      reason: "mismatch",
    });
    await driver.killAll();
    expect(driver.controller.restoreSync()).toMatchObject({
      status: "restored",
    });
    expect(server.windowLayout()).toBe(original);
  });
});
