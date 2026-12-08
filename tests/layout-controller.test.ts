import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { LayoutAdapter, LayoutHost } from "../src/layout-adapter-contract";
import { TmuxLayoutAdapter } from "../src/layout-adapters/tmux";
import { serializeLayout } from "../src/layout-adapters/tmux-layout";
import {
  releaseRuntimeLayoutOverrides,
  setRuntimeLayoutOverride,
} from "../src/layout-config";
import {
  LayoutController,
  MAX_APPLY_TIMEOUT_MS,
  applyTimeoutMs,
  createPaneWithPlacement,
  getLayoutController,
  layoutHostFromContext,
  parseLayoutControllerSnapshot,
  registerLayoutController,
  requestLayoutReconcile,
  type LayoutControllerOptions,
  type LayoutControllerSnapshot,
  type LayoutControllerStore,
} from "../src/layout-controller";
import { UnconfirmedPaneAllocationError } from "../src/multiplexer-contracts";
import { LAYOUT_FLAG } from "../src/settings";
import { FakeTmux } from "./helpers/fake-layout-mux";
import { ControllerDriver, fakePi } from "./helpers/layout-controller-kit";
import { TmuxLayoutHarness } from "./helpers/tmux-layout-harness";
import { config, preset } from "./helpers/layout-sim";

const OWNER = "controller-test-owner";
const HOST: LayoutHost = { mux: "tmux", hostPaneId: "%0", socketName: "sim" };

let root!: string;
let storage!: { cwd: string; agentDir: string };

beforeEach(() => {
  vi.useFakeTimers({ now: 1_000_000 });
  root = mkdtempSync(join(tmpdir(), "subagentura-layout-controller-"));
  storage = { cwd: join(root, "project"), agentDir: join(root, "agent") };
  mkdirSync(join(storage.cwd, ".pi"), { recursive: true });
  mkdirSync(storage.agentDir, { recursive: true });
});

afterEach(() => {
  getLayoutController(OWNER)?.dispose();
  releaseRuntimeLayoutOverrides(OWNER);
  vi.useRealTimers();
  rmSync(root, { recursive: true, force: true });
});

function enable(
  presetId = "main-stack",
  extra: Record<string, string> = {},
): void {
  expect(setRuntimeLayoutOverride(OWNER, "layout", presetId).ok).toBe(true);
  for (const [key, value] of Object.entries(extra)) {
    expect(setRuntimeLayoutOverride(OWNER, key as any, value).ok).toBe(true);
  }
}

/** Count adapter calls by method. */
function counting(adapter: LayoutAdapter): {
  adapter: LayoutAdapter;
  calls: Record<string, number>;
} {
  const calls: Record<string, number> = {};
  const bump = (name: string): void => {
    calls[name] = (calls[name] ?? 0) + 1;
  };
  return {
    calls,
    adapter: {
      mux: adapter.mux,
      capabilities: (...args) => (
        bump("capabilities"),
        adapter.capabilities(...args)
      ),
      validateNativeHint: (hint) => adapter.validateNativeHint(hint),
      snapshot: (request) => (bump("snapshot"), adapter.snapshot(request)),
      observe: (request) => (bump("observe"), adapter.observe(request)),
      apply: (request) => (bump("apply"), adapter.apply(request)),
      restoreSync: (host, snapshot) => (
        bump("restoreSync"),
        adapter.restoreSync(host, snapshot)
      ),
    },
  };
}

interface World {
  fake: FakeTmux;
  driver: ControllerDriver;
  calls: Record<string, number>;
  original: string;
}

function world(
  options: {
    store?: LayoutControllerStore;
    adapter?: (fake: FakeTmux) => LayoutAdapter;
    attach?: boolean;
    /** An unmanaged pane left of the host. */
    unmanaged?: boolean;
    pi?: LayoutControllerOptions["pi"];
    owner?: string;
  } = {},
): World {
  const fake = new FakeTmux();
  const { sessionId } = fake.newSession("main", 160, 48);
  if (options.attach !== false) fake.attach(sessionId);
  if (options.unmanaged === true) {
    fake.exec(["split-window", "-d", "-h", "-b", "-t", "%0", "-l", "40"]);
  }
  const base =
    options.adapter?.(fake) ?? new TmuxLayoutAdapter({ runner: fake.runner });
  const { adapter, calls } = counting(base);
  const driver = new ControllerDriver(fake.runner, HOST, {
    owner: options.owner ?? OWNER,
    storage,
    adapter,
    ...(options.store === undefined ? {} : { store: options.store }),
    ...(options.pi === undefined ? {} : { pi: options.pi }),
  });
  registerLayoutController(driver.controller);
  return { fake, driver, calls, original: layoutOf(fake) };
}

function layoutOf(fake: FakeTmux): string {
  return serializeLayout(fake.paneWindow("%0").root);
}

function hostPanes(fake: FakeTmux): string[] {
  return fake.tiled(fake.paneWindow("%0"));
}

async function settle(driver: ControllerDriver, ms: number): Promise<void> {
  await vi.advanceTimersByTimeAsync(ms);
  await driver.controller.whenIdle();
}

describe("layout controller: off", () => {
  it("does no layout activity at all when settings say off", async () => {
    const { driver, calls, fake } = world();
    await driver.controller.start();
    await driver.launch("a");
    await driver.setActivity("a", "idle");
    requestLayoutReconcile(OWNER, { reason: "test" });
    await settle(driver, 120_000);
    expect(calls).toEqual({});
    expect(driver.placements).toEqual([undefined]);
    // Only the launch itself touched tmux.
    expect(fake.calls.map((argv) => argv[0])).toEqual(["new-window"]);
    const status = driver.controller.status();
    expect(status).toMatchObject({
      enabled: false,
      presetId: "off",
      mode: "off",
      cap: undefined,
      assignments: [],
    });
    expect(driver.controller.promote("a")).toEqual({
      ok: false,
      reason: "off",
      notices: [],
    });
    expect(driver.controller.restoreSync()).toEqual({
      status: "skipped",
      reason: "nothing-to-restore",
    });
  });

  it("stops managing when turned off at runtime and forgets the episode", async () => {
    enable();
    const cleared: number[] = [];
    const store: LayoutControllerStore = {
      load: () => undefined,
      save: () => undefined,
      clear: () => cleared.push(1),
    };
    const { driver, calls } = world({ store });
    await driver.controller.start();
    await driver.launch("a");
    expect(driver.visibleKeys()).toEqual(["a"]);
    expect(driver.controller.setPreset("off").ok).toBe(true);
    await driver.controller.whenIdle();
    const before = { ...calls };
    await driver.launch("b");
    await settle(driver, 120_000);
    expect(calls).toEqual(before);
    expect(cleared).toEqual([1]);
    expect(driver.placements.at(-1)).toBeUndefined();
    expect(driver.controller.status().mode).toBe("off");
  });
});

describe("layout controller: spawn and close", () => {
  it("places agents up to the cap, parks the overflow, and refills", async () => {
    enable();
    const { driver, fake } = world();
    await driver.controller.start();
    const focus = fake.focusState();
    for (const key of ["a", "b", "c", "d", "e"]) await driver.launch(key);
    // New hidden windows add entries; existing focus never moves.
    expect(fake.focusState()).toMatchObject(focus);
    // Visible agents are protected for the minimum visible time and win
    // priority ties, so the overflow is parked.
    expect(driver.visibleKeys()).toEqual(["a", "b", "c"]);
    expect(driver.stateOf("d")).toBe("parked");
    expect(driver.stateOf("e")).toBe("parked");
    const region = hostPanes(fake);
    expect(region).toHaveLength(4);
    for (const key of ["a", "b", "c"]) {
      expect(region).toContain(driver.pane(key));
    }
    // The episode's first pane starts hidden until a fresh original
    // exists; later ones are placed directly.
    expect(driver.placements[0]).toEqual({ kind: "hidden" });
    expect(driver.placements[1]).toMatchObject({
      kind: "split",
      anchorPaneId: driver.pane("a"),
      direction: "down",
    });
    await driver.close("b");
    // The newest parked agent refills the freed slot.
    expect(driver.visibleKeys()).toEqual(["a", "c", "e"]);
    expect(driver.stateOf("d")).toBe("parked");
    expect(hostPanes(fake)).toContain(driver.pane("e"));
    expect(driver.controller.status()).toMatchObject({
      enabled: true,
      presetId: "main-stack",
      cap: 3,
      mode: "active",
    });
  });

  it("follows preset and cap commands, trimming and refilling", async () => {
    enable();
    const { driver, fake } = world();
    await driver.controller.start();
    for (const key of ["a", "b", "c", "d", "e"]) await driver.launch(key);
    expect(driver.controller.setCap(2)).toEqual({ ok: true, notices: [] });
    await driver.controller.whenIdle();
    expect(driver.visibleKeys()).toHaveLength(2);
    expect(hostPanes(fake)).toHaveLength(3);
    expect(driver.controller.setCap(null).ok).toBe(true);
    await settle(driver, 0);
    expect(driver.visibleKeys()).toHaveLength(3);
    expect(driver.controller.setPreset("grid").ok).toBe(true);
    await settle(driver, 0);
    expect(driver.controller.status()).toMatchObject({
      presetId: "grid",
      cap: 4,
    });
    expect(driver.visibleKeys()).toHaveLength(4);
    expect(driver.controller.setPreset("focus").ok).toBe(true);
    await settle(driver, 0);
    expect(driver.visibleKeys()).toHaveLength(1);
    expect(hostPanes(fake)).toHaveLength(2);
    expect(driver.controller.setCap(0)).toEqual({
      ok: false,
      reason: "invalid-value",
      notices: [],
    });
    expect(driver.controller.setPreset("no-such-preset")).toMatchObject({
      ok: false,
      reason: "invalid-value",
    });
  });

  it("refills by the placement order set at runtime", async () => {
    enable();
    const { driver } = world();
    await driver.controller.start();
    for (const key of ["a", "b", "c", "d", "e"]) await driver.launch(key);
    expect(driver.controller.setPlacement("oldest").ok).toBe(true);
    expect(driver.controller.setPlacement("sideways")).toMatchObject({
      ok: false,
      reason: "invalid-value",
    });
    await driver.close("a");
    expect(driver.stateOf("d")).toBe("visible");
    expect(driver.stateOf("e")).toBe("parked");
    expect(driver.controller.setPlacement("newest").ok).toBe(true);
    await driver.close("b");
    expect(driver.stateOf("e")).toBe("visible");
  });
});

describe("layout controller: user commands", () => {
  it("promotes, swaps, pins, unpins, and parks with explicit panes", async () => {
    enable();
    const { driver, fake } = world();
    await driver.controller.start();
    for (const key of ["a", "b", "c", "d"]) await driver.launch(key);
    expect(driver.stateOf("d")).toBe("parked");
    const promoted = driver.controller.promote("d", 0);
    expect(promoted.ok).toBe(true);
    await driver.controller.whenIdle();
    expect(driver.visibleKeys()[0]).toBe("d");
    expect(hostPanes(fake)).toContain(driver.pane("d"));

    const parkedKey = ["a", "b", "c"].find(
      (key) => driver.stateOf(key) === "parked",
    )!;
    expect(driver.controller.swap("d", parkedKey).ok).toBe(true);
    await driver.controller.whenIdle();
    expect(driver.stateOf(parkedKey)).toBe("visible");
    expect(driver.stateOf("d")).toBe("userParked");

    expect(driver.controller.pin(parkedKey).ok).toBe(true);
    await driver.controller.whenIdle();
    expect(
      driver.controller
        .status()
        .assignments.find((entry) => entry.key === parkedKey)?.status,
    ).toMatchObject({ state: "visible", pinned: true });
    expect(driver.controller.unpin(parkedKey).ok).toBe(true);

    // The engaged pane is parked only because the command names it.
    fake.exec(["select-pane", "-t", driver.pane(parkedKey)]);
    expect(driver.controller.park(parkedKey).ok).toBe(true);
    await driver.controller.whenIdle();
    expect(driver.stateOf(parkedKey)).toBe("userParked");
    expect(hostPanes(fake)).not.toContain(driver.pane(parkedKey));

    expect(driver.controller.promote("nobody")).toEqual({
      ok: false,
      reason: "refused",
      notices: [{ code: "unknown-agent", key: "nobody" }],
    });
  });

  it("refuses pins beyond the cap", async () => {
    enable("focus");
    const { driver } = world();
    await driver.controller.start();
    await driver.launch("a");
    await driver.launch("b");
    expect(driver.controller.pin("b").ok).toBe(true);
    expect(driver.controller.pin("a")).toEqual({
      ok: false,
      reason: "refused",
      notices: [{ code: "pin-limit", key: "a" }],
    });
  });

  it("restores on command and resumes a suspended host", async () => {
    enable();
    const { driver, fake, original } = world();
    await driver.controller.start();
    await driver.launch("a");
    await driver.launch("b");
    expect(driver.controller.restore().ok).toBe(true);
    await driver.controller.whenIdle();
    expect(layoutOf(fake)).toBe(original);
    expect(driver.controller.status().mode).toBe("idle");
    expect(driver.stateOf("a")).toBe("parked");
    // New work starts a new episode and shows agents again.
    await driver.setActivity("a", "idle");
    await driver.setActivity("a", "running");
    expect(driver.stateOf("a")).toBe("visible");
  });
});

describe("layout controller: drift", () => {
  it("treats a pane the user moved out as parked by the user", async () => {
    enable();
    const { driver, fake } = world();
    await driver.controller.start();
    for (const key of ["a", "b", "c", "d"]) await driver.launch(key);
    fake.exec(["break-pane", "-d", "-s", driver.pane("b")]);
    driver.controller.requestReconcile();
    await driver.controller.whenIdle();
    expect(driver.stateOf("b")).toBe("userParked");
    expect(driver.controller.status().mode).toBe("active");
    // Automatic refill never brings back what the user moved away.
    expect(driver.stateOf("d")).toBe("visible");
    expect(hostPanes(fake)).toContain(driver.pane("d"));
    expect(hostPanes(fake)).not.toContain(driver.pane("b"));
  });

  it("switches to manual on a foreign pane and leaves it alone", async () => {
    enable();
    const { driver, fake } = world();
    await driver.controller.start();
    await driver.launch("a");
    // The user splits the host: a pane the layout does not know.
    const foreign = fake
      .exec(["split-window", "-d", "-v", "-t", "%0", "-P", "-F", "#{pane_id}"])
      .trim();
    driver.controller.requestReconcile();
    await driver.controller.whenIdle();
    expect(driver.controller.status().mode).toBe("manual");
    const before = layoutOf(fake);
    await driver.launch("b");
    expect(driver.stateOf("b")).toBe("parked");
    expect(driver.placements.at(-1)).toEqual({ kind: "hidden" });
    expect(layoutOf(fake)).toBe(before);
    expect(hostPanes(fake)).toContain(foreign);
    expect(
      driver.controller.status().notices.map((notice) => notice.code),
    ).toContain("hidden-manual");

    expect(driver.controller.resume().ok).toBe(true);
    await driver.controller.whenIdle();
    expect(driver.controller.status().mode).not.toBe("idle");
  });

  it("treats a user resize as manual geometry and skips the restore", async () => {
    enable("main-stack", { "layout-restore": "on-close" });
    const { driver, fake } = world();
    await driver.controller.start();
    await driver.launch("a");
    await driver.launch("b");
    fake.exec(["resize-pane", "-t", driver.pane("a"), "-x", "30"]);
    driver.controller.requestReconcile();
    await driver.controller.whenIdle();
    expect(driver.controller.status().mode).toBe("manual-geometry");
    const layoutCommands = () =>
      fake.calls.filter((argv) => argv.includes("select-layout")).length;
    const before = layoutCommands();
    await driver.close("a");
    await driver.close("b");
    expect(driver.controller.status().mode).toBe("idle");
    expect(
      driver.controller.status().notices.map((notice) => notice.code),
    ).toContain("restore-skipped-manual");
    // The restore op never ran.
    expect(layoutCommands()).toBe(before);
    expect(driver.controller.restoreSync()).toEqual({
      status: "skipped",
      reason: "manual",
    });
    // Once idle without agents, the user's arrangement is the new baseline.
    driver.controller.requestReconcile();
    await driver.controller.whenIdle();
    expect(driver.controller.restoreSync()).toEqual({
      status: "skipped",
      reason: "nothing-to-restore",
    });
  });
});

describe("layout controller: restore", () => {
  it("restores the original arrangement once work ends (on-idle)", async () => {
    enable();
    const { driver, fake, original } = world();
    await driver.controller.start();
    await driver.launch("a");
    await driver.launch("b");
    expect(layoutOf(fake)).not.toBe(original);
    await driver.setActivity("a", "idle");
    await driver.setActivity("b", "idle");
    await settle(driver, 59_000);
    expect(driver.controller.status().mode).toBe("active");
    await settle(driver, 2_000);
    expect(driver.controller.status().mode).toBe("idle");
    expect(layoutOf(fake)).toBe(original);
    // Settled agents are parked, never closed, and remain promotable.
    expect(driver.stateOf("a")).toBe("parked");
    expect(driver.controller.promote("a").ok).toBe(true);
    await driver.controller.whenIdle();
    expect(hostPanes(fake)).toContain(driver.pane("a"));
  });

  it("restores after the last agent closes (on-close)", async () => {
    enable("main-stack", { "layout-restore": "on-close" });
    const { driver, fake, original } = world({ unmanaged: true });
    await driver.controller.start();
    await driver.launch("a");
    await driver.launch("b");
    await driver.close("a");
    expect(driver.controller.status().mode).toBe("active");
    await driver.close("b");
    expect(layoutOf(fake)).toBe(original);
    expect(driver.controller.status()).toMatchObject({
      mode: "idle",
      restorePending: false,
    });
  });

  it("restores synchronously only after managed panes are gone", async () => {
    enable();
    const { driver, fake, original, calls } = world({ unmanaged: true });
    await driver.controller.start();
    await driver.launch("a");
    await driver.launch("b");
    driver.controller.dispose();
    expect(driver.controller.restoreSync()).toEqual({
      status: "failed",
      reason: "mismatch",
    });
    await driver.killAll();
    expect(driver.controller.restoreSync()).toMatchObject({
      status: "restored",
    });
    expect(layoutOf(fake)).toBe(original);
    expect(calls["restoreSync"]).toBe(2);
    expect(driver.controller.restoreSync()).toEqual({
      status: "skipped",
      reason: "nothing-to-restore",
    });
  });

  it("skips the synchronous restore after manual changes", async () => {
    enable();
    const { driver, fake, calls } = world();
    await driver.controller.start();
    await driver.launch("a");
    fake.exec(["split-window", "-d", "-v", "-t", "%0"]);
    driver.controller.requestReconcile();
    await driver.controller.whenIdle();
    driver.controller.dispose();
    await driver.killAll();
    expect(driver.controller.restoreSync()).toEqual({
      status: "skipped",
      reason: "manual",
    });
    expect(calls["restoreSync"]).toBeUndefined();
  });

  it("matches the engine harness for the same spawn sequence", async () => {
    enable();
    const { driver, fake } = world();
    await driver.controller.start();
    const reference = new FakeTmux();
    const { sessionId } = reference.newSession("main", 160, 48);
    reference.attach(sessionId);
    const harness = await TmuxLayoutHarness.create(
      reference.runner,
      HOST,
      config({ preset: preset("main-stack"), restore: "on-idle" }),
    );
    for (const key of ["a", "b", "c", "d"]) {
      await driver.launch(key);
      await harness.launch(key);
    }
    expect(hostPanes(fake).length).toBe(hostPanes(reference).length);
    expect(layoutOf(fake)).toBe(layoutOf(reference));
  });
});

describe("layout controller: failures", () => {
  it("suspends after three failures and backs off exponentially", async () => {
    enable();
    const { driver, fake, calls } = world();
    await driver.controller.start();
    for (const key of ["a", "b", "c", "d"]) await driver.launch(key);
    fake.failWhen = (argv) => argv[0] === "join-pane";
    // Refilling the freed slot needs a join that keeps failing.
    await driver.close("a");
    // One notice for the whole streak.
    const codes = () =>
      driver.controller.status().notices.map((notice) => notice.code);
    expect(codes().filter((code) => code === "layout-error")).toHaveLength(1);
    await settle(driver, 1_000);
    await settle(driver, 1_000);
    const status = driver.controller.status();
    expect(status.mode).toBe("suspended");
    expect(codes()).toContain("suspended");
    const firstUntil = status.suspendedUntil!;
    expect(firstUntil - Date.now()).toBeLessThanOrEqual(1_000);
    const applies = calls["apply"];
    // Nothing runs while suspended.
    driver.controller.requestReconcile();
    await driver.controller.whenIdle();
    expect(calls["apply"]).toBe(applies);
    await settle(driver, firstUntil - Date.now());
    const second = driver.controller.status();
    expect(second.mode).toBe("suspended");
    expect(second.suspendedUntil! - Date.now()).toBe(2_000);
    expect(codes().filter((code) => code === "layout-error")).toHaveLength(1);
    fake.failWhen = undefined;
    await settle(driver, 2_000);
    expect(driver.controller.status().mode).toBe("active");
    expect(driver.visibleKeys()).toHaveLength(3);
  });

  it("times out a hung adapter call after five seconds", async () => {
    enable();
    let hangs = 0;
    const { driver } = world({
      adapter: (fake) => {
        const real = new TmuxLayoutAdapter({ runner: fake.runner });
        return {
          mux: "tmux",
          capabilities: (host, signal) => real.capabilities(host, signal),
          validateNativeHint: (hint) => real.validateNativeHint(hint),
          snapshot: (request) => real.snapshot(request),
          observe: (request) =>
            hangs-- > 0 ? new Promise(() => undefined) : real.observe(request),
          apply: (request) => real.apply(request),
          restoreSync: (host, snapshot) => real.restoreSync(host, snapshot),
        };
      },
    });
    await driver.controller.start();
    await driver.launch("a");
    hangs = 1;
    driver.controller.requestReconcile();
    await vi.advanceTimersByTimeAsync(4_999);
    expect(driver.controller.status().notices).toEqual([]);
    await vi.advanceTimersByTimeAsync(1);
    // The abandoned call gets a bounded settle window before the queue moves.
    await vi.advanceTimersByTimeAsync(1_000);
    await driver.controller.whenIdle();
    expect(
      driver.controller.status().notices.map((notice) => notice.code),
    ).toEqual(["layout-error"]);
  });
});

describe("layout controller: queue", () => {
  it("coalesces bursts into one run with the newest state", async () => {
    enable();
    const { driver, calls } = world();
    await driver.controller.start();
    const observes = calls["observe"] ?? 0;
    for (let index = 0; index < 50; index += 1) {
      driver.controller.requestReconcile();
      requestLayoutReconcile(OWNER);
    }
    await driver.controller.whenIdle();
    expect((calls["observe"] ?? 0) - observes).toBeLessThanOrEqual(1);

    // Launches during a run are picked up by one follow-up run.
    const launches = ["a", "b", "c", "d", "e", "f"].map((key) =>
      driver.launchOnly(key),
    );
    await Promise.all(launches);
    await driver.controller.whenIdle();
    expect(driver.visibleKeys()).toHaveLength(3);
    expect(driver.controller.status().assignments).toHaveLength(6);
  });

  it("ignores reconcile requests for other owners", () => {
    expect(() => requestLayoutReconcile("someone-else")).not.toThrow();
    expect(getLayoutController(undefined)).toBeUndefined();
  });
});

describe("layout controller: reservations", () => {
  it("removes the agent when a launch fails before binding", async () => {
    enable();
    const { driver } = world();
    await driver.controller.start();
    await expect(driver.launch("a", { failAll: true })).rejects.toThrow(
      "launch failed",
    );
    await driver.controller.whenIdle();
    expect(driver.controller.status().assignments).toEqual([]);
    expect(driver.placements).toHaveLength(2);
  });

  it("retries a failed placed creation once without placement", async () => {
    enable();
    const { driver, fake } = world();
    await driver.controller.start();
    await driver.launch("a");
    await driver.launch("b", { failPlaced: true });
    expect(driver.placements[1]).toMatchObject({ kind: "split" });
    expect(driver.placements[2]).toBeUndefined();
    // The pane was created elsewhere; the controller brings it in.
    expect(driver.stateOf("b")).toBe("visible");
    expect(hostPanes(fake)).toContain(driver.pane("b"));
  });

  it("never retries an unconfirmed allocation or a default placement", async () => {
    const create = vi.fn(async () => {
      throw new UnconfirmedPaneAllocationError("maybe");
    });
    await expect(
      createPaneWithPlacement({ kind: "hidden" }, create),
    ).rejects.toBeInstanceOf(UnconfirmedPaneAllocationError);
    expect(create).toHaveBeenCalledTimes(1);
    const fails = vi.fn(async () => {
      throw new Error("no");
    });
    await expect(
      createPaneWithPlacement({ kind: "default" }, fails),
    ).rejects.toThrow("no");
    await expect(createPaneWithPlacement(undefined, fails)).rejects.toThrow(
      "no",
    );
    expect(fails).toHaveBeenCalledTimes(2);
  });

  it("keeps a bound agent until the registry has it, then follows the registry", async () => {
    enable();
    const { driver } = world();
    await driver.controller.start();
    const reservation = driver.controller.reserve("a");
    expect(reservation.placement).toEqual({ kind: "hidden" });
    const pane = await driver.create("a", reservation.placement, {});
    driver.controller.bindReservation(reservation.token, pane);
    await driver.controller.whenIdle();
    // Not registered yet, but protected by the reservation.
    expect(driver.stateOf("a")).toBe("visible");
    driver.controller.release(reservation.token);
    await driver.controller.whenIdle();
    // Released before the registry reported it: a short grace keeps it.
    expect(driver.stateOf("a")).toBe("visible");
    await settle(driver, 2_000);
    expect(driver.stateOf("a")).toBeUndefined();
    // Unknown and repeated tokens are ignored.
    driver.controller.bindReservation("nope", pane);
    driver.controller.release(reservation.token);
  });

  it("hands out a hidden placement until the original is taken", async () => {
    enable();
    let snapshotFailures = 1;
    const { driver, fake, original } = world({
      adapter: (fake) => {
        const real = new TmuxLayoutAdapter({ runner: fake.runner });
        return {
          mux: "tmux",
          capabilities: (host, signal) => real.capabilities(host, signal),
          validateNativeHint: (hint) => real.validateNativeHint(hint),
          snapshot: async (request) =>
            snapshotFailures-- > 0
              ? { ok: false, reason: "timeout" }
              : real.snapshot(request),
          observe: (request) => real.observe(request),
          apply: (request) => real.apply(request),
          restoreSync: (host, snapshot) => real.restoreSync(host, snapshot),
        };
      },
    });
    // Not started: no engine state, so the launch keeps its own behavior.
    expect(driver.controller.reserve("x").placement).toBeUndefined();
    await driver.controller.start();
    expect(driver.controller.status().restorePending).toBe(false);
    await driver.launch("a");
    // Created hidden, then brought in once the snapshot existed.
    expect(driver.placements).toEqual([{ kind: "hidden" }]);
    expect(hostPanes(fake)).toContain(driver.pane("a"));
    expect(driver.controller.status().restorePending).toBe(true);
    await driver.close("a");
    expect(layoutOf(fake)).toBe(original);
  });
});

describe("layout controller: limited backends", () => {
  it("places at creation only when the backend cannot observe", async () => {
    enable("main-stack", { "layout-restore": "on-close" });
    const { driver, calls } = world({
      adapter: (fake) => {
        const real = new TmuxLayoutAdapter({ runner: fake.runner });
        return {
          mux: "tmux",
          capabilities: async (host, signal) => ({
            ...(await real.capabilities(host, signal)),
            observe: "none",
            restore: "none",
          }),
          validateNativeHint: () => false,
          snapshot: async () => ({ ok: false, reason: "unsupported" }),
          observe: async () => ({ ok: false, reason: "unsupported" }),
          apply: (request) => real.apply(request),
          restoreSync: () => ({ ok: false, reason: "unsupported" }),
        };
      },
    });
    await driver.controller.start();
    await driver.launch("a");
    expect(driver.placements[0]).toMatchObject({ kind: "split" });
    expect(driver.controller.status().degradations).toEqual(["observe-none"]);
    await driver.close("a");
    expect(driver.controller.status().mode).toBe("idle");
    expect(calls["apply"]).toBeUndefined();
    expect(calls["observe"]).toBeUndefined();
  });
});

describe("layout controller: persistence", () => {
  it("saves snapshots and continues from them after reload", async () => {
    enable();
    let saved: LayoutControllerSnapshot | undefined;
    const store: LayoutControllerStore = {
      load: () =>
        saved === undefined ? undefined : JSON.parse(JSON.stringify(saved)),
      save: (snapshot) => {
        saved = snapshot;
      },
      clear: () => {
        saved = undefined;
      },
    };
    const first = world({ store });
    await first.driver.controller.start();
    for (const key of ["a", "b", "c", "d"]) await first.driver.launch(key);
    first.driver.controller.dispose();
    expect(saved).toBeDefined();
    expect(saved!.state.agents).toHaveLength(4);
    expect(saved!.mutated).toBe(true);
    expect(parseLayoutControllerSnapshot(saved, HOST)).toEqual(saved);

    const reloaded = new ControllerDriver(first.fake.runner, HOST, {
      owner: OWNER,
      storage,
      store,
      adapter: new TmuxLayoutAdapter({ runner: first.fake.runner }),
    });
    for (const [key, view] of first.driver.views) reloaded.views.set(key, view);
    for (const [key, pane] of first.driver.panes) reloaded.panes.set(key, pane);
    registerLayoutController(reloaded.controller);
    await reloaded.controller.start();
    expect(reloaded.visibleKeys()).toEqual(first.driver.visibleKeys());
    expect(reloaded.controller.status().restorePending).toBe(true);
    await reloaded.close("a");
    expect(saved!.state.agents).toHaveLength(3);
  });

  it("rejects snapshots for another host or with malformed state", () => {
    expect(parseLayoutControllerSnapshot(undefined, HOST)).toBeUndefined();
    expect(parseLayoutControllerSnapshot({}, HOST)).toBeUndefined();
    const valid = {
      schemaVersion: 1,
      mux: "tmux",
      hostPaneId: "%0",
      socketName: "sim",
      state: {
        mode: "active",
        hostPaneId: "%0",
        hostSize: { cols: 100, rows: 40 },
        agents: [
          {
            key: "a",
            kind: "standalone",
            seq: 3,
            paneId: "%4",
            activity: "running",
            prevActivity: "running",
            activityAt: 5,
            visibility: "auto",
            phase: "visible",
            visibleSince: 5,
            pinned: false,
            userPromoted: false,
          },
        ],
        slots: ["a", "ghost"],
        overrides: { cap: 2 },
        nextSeq: 0,
        commandSeq: 0,
        failures: 0,
      },
      lastApplied: { region: "nope" },
      original: { schemaVersion: 1, mux: "tmux", hostPaneId: "%9", data: "" },
      mutated: true,
      userChanged: true,
    };
    const parsed = parseLayoutControllerSnapshot(valid, HOST);
    expect(parsed).toMatchObject({
      state: { slots: ["a"], overrides: {}, nextSeq: 4 },
      mutated: false,
      userChanged: true,
    });
    expect(parsed?.lastApplied).toBeUndefined();
    expect(parsed?.original).toBeUndefined();
    expect(
      parseLayoutControllerSnapshot({ ...valid, hostPaneId: "%1" }, HOST),
    ).toBeUndefined();
    expect(
      parseLayoutControllerSnapshot(
        { ...valid, state: { ...valid.state, mode: "weird" } },
        HOST,
      ),
    ).toBeUndefined();
  });

  it("ignores an unreadable store", async () => {
    enable();
    const store: LayoutControllerStore = {
      load: () => {
        throw new Error("io");
      },
      save: () => {
        throw new Error("io");
      },
      clear: () => undefined,
    };
    const { driver } = world({ store });
    await driver.controller.start();
    await driver.launch("a");
    expect(driver.stateOf("a")).toBe("visible");
  });
});

describe("layout controller: registry", () => {
  it("replaces and unregisters controllers per owner", async () => {
    const make = () =>
      new LayoutController({ owner: OWNER, host: HOST, pi: fakePi, storage });
    const a = make();
    const b = make();
    const unregister = registerLayoutController(a);
    registerLayoutController(b);
    expect(getLayoutController(OWNER)).toBe(b);
    unregister();
    expect(getLayoutController(OWNER)).toBe(b);
    b.dispose();
    expect(getLayoutController(OWNER)).toBeUndefined();
    expect(b.promote("x")).toMatchObject({ ok: false, reason: "not-ready" });
  });
});

/** The tmux adapter with selected methods replaced. */
function wrapped(
  overrides: (real: TmuxLayoutAdapter) => Partial<LayoutAdapter>,
): (fake: FakeTmux) => LayoutAdapter {
  return (fake) => {
    const real = new TmuxLayoutAdapter({ runner: fake.runner });
    return {
      mux: "tmux",
      capabilities: (host, signal) => real.capabilities(host, signal),
      validateNativeHint: (hint) => real.validateNativeHint(hint),
      snapshot: (request) => real.snapshot(request),
      observe: (request) => real.observe(request),
      apply: (request) => real.apply(request),
      restoreSync: (host, snapshot) => real.restoreSync(host, snapshot),
      ...overrides(real),
    };
  };
}

/** A promise the test opens by hand. */
function gate(): { wait: Promise<void>; open: () => void } {
  let open!: () => void;
  const wait = new Promise<void>((resolve) => {
    open = resolve;
  });
  return { wait, open };
}

const codesOf = (driver: ControllerDriver) =>
  driver.controller.status().notices.map((notice) => notice.code);

describe("layout controller: launch path safety", () => {
  it("never throws on the launch path when layouts turn off mid-run", async () => {
    enable();
    let held: ReturnType<typeof gate> | undefined;
    const { driver, fake, original } = world({
      adapter: wrapped((real) => ({
        observe: async (request) => {
          if (held !== undefined) await held.wait;
          return real.observe(request);
        },
      })),
    });
    await driver.controller.start();
    await driver.launch("a");
    held = gate();
    driver.controller.requestReconcile();
    await vi.advanceTimersByTimeAsync(0);
    // The run is blocked in observe; a launch and an explicit off arrive.
    const reservation = driver.controller.reserve("b");
    expect(driver.controller.setPreset("off").ok).toBe(true);
    expect(() =>
      driver.controller.bindReservation(reservation.token, { paneId: "%99" }),
    ).not.toThrow();
    expect(() => driver.controller.release(reservation.token)).not.toThrow();
    const late = driver.controller.reserve("c");
    expect(late.placement).toBeUndefined();
    expect(() => driver.controller.release(late.token)).not.toThrow();
    const pending = held;
    held = undefined;
    pending.open();
    await driver.controller.whenIdle();
    // The explicit off ran a final park-and-restore, then went dormant.
    expect(driver.controller.status().mode).toBe("off");
    expect(layoutOf(fake)).toBe(original);
    expect(driver.controller.status().restorePending).toBe(false);
  });

  it("keeps the episode while the preset is briefly unresolvable", async () => {
    const file = join(storage.cwd, ".pi", "subagentura-layouts.json");
    const good = JSON.stringify({
      schemaVersion: 1,
      presets: [
        {
          id: "mine",
          label: "Mine",
          main: { position: "left", size: 60 },
          agents: { arrangement: "stack", maxVisible: 3 },
          overflow: "park",
        },
      ],
    });
    writeFileSync(file, good);
    expect(setRuntimeLayoutOverride(OWNER, "layout", "mine", storage).ok).toBe(
      true,
    );
    setRuntimeLayoutOverride(OWNER, "layout-restore", "on-close");
    const { driver, fake, original } = world();
    await driver.controller.start();
    await driver.launch("a");
    expect(driver.controller.status().presetId).toBe("mine");
    writeFileSync(file, "{ broken");
    driver.controller.requestReconcile();
    await driver.controller.whenIdle();
    const status = driver.controller.status();
    expect(status).toMatchObject({
      presetId: "mine",
      mode: "active",
      settingsUnresolved: true,
      restorePending: true,
    });
    expect(hostPanes(fake)).toContain(driver.pane("a"));
    writeFileSync(file, good);
    await driver.close("a");
    expect(layoutOf(fake)).toBe(original);
  });

  it("skips the final restore after manual changes and keeps it pending", async () => {
    enable();
    const saved: LayoutControllerSnapshot[] = [];
    let cleared = 0;
    const store: LayoutControllerStore = {
      load: () => saved.at(-1),
      save: (snapshot) => void saved.push(snapshot),
      clear: () => void (cleared += 1),
    };
    const { driver, fake } = world({ store });
    await driver.controller.start();
    await driver.launch("a");
    fake.exec(["resize-pane", "-t", driver.pane("a"), "-x", "30"]);
    driver.controller.requestReconcile();
    await driver.controller.whenIdle();
    const resized = layoutOf(fake);
    expect(driver.controller.setPreset("off").ok).toBe(true);
    await driver.controller.whenIdle();
    expect(driver.controller.status().mode).toBe("off");
    expect(codesOf(driver)).toContain("restore-skipped-manual");
    expect(layoutOf(fake)).toBe(resized);
    // The pending episode and its store entry survive for shutdown.
    expect(cleared).toBe(0);
    expect(driver.controller.status().restorePending).toBe(true);
    expect(driver.controller.restoreSync()).toEqual({
      status: "skipped",
      reason: "manual",
    });
  });

  it("protects a released agent until the registry reports it", async () => {
    enable();
    const { driver } = world();
    await driver.controller.start();
    const reservation = driver.controller.reserve("a");
    const pane = await driver.create("a", reservation.placement, {});
    driver.controller.bindReservation(reservation.token, pane);
    await driver.controller.whenIdle();
    driver.controller.release(reservation.token);
    await driver.controller.whenIdle();
    driver.views.set("a", {
      key: "a",
      kind: "standalone",
      activity: "running",
      visibility: "auto",
      paneId: pane.paneId,
    });
    driver.panes.set("a", pane.paneId);
    await settle(driver, 3_000);
    expect(driver.controller.status().mode).toBe("active");
    expect(driver.stateOf("a")).toBe("visible");
  });
});

describe("layout controller: queue limits", () => {
  it("runs a request deferred by the drain limit at its retry time", async () => {
    enable();
    let pokes = 0;
    let observes = 0;
    let controller!: LayoutController;
    const { driver } = world({
      adapter: wrapped((real) => ({
        observe: async (request) => {
          observes += 1;
          if (pokes > 0) {
            pokes -= 1;
            controller.requestReconcile();
          }
          return real.observe(request);
        },
      })),
    });
    controller = driver.controller;
    await driver.controller.start();
    await driver.launch("a");
    await settle(driver, 6_000);
    const before = observes;
    pokes = 5;
    driver.controller.requestReconcile();
    await driver.controller.whenIdle();
    const during = observes - before;
    expect(during).toBe(4);
    await settle(driver, 200);
    expect(observes - before).toBeGreaterThan(during);
    expect(pokes).toBe(0);
  });

  it("scales the apply timeout with the batch and caps it", () => {
    expect(applyTimeoutMs(5_000, 1)).toBe(6_000);
    expect(applyTimeoutMs(5_000, 32)).toBe(MAX_APPLY_TIMEOUT_MS);
  });

  it("waits for an abandoned call on dispose and refuses restoreSync meanwhile", async () => {
    enable();
    let held: ReturnType<typeof gate> | undefined;
    let applies = 0;
    let overlapping = false;
    let busy = 0;
    const { driver } = world({
      adapter: wrapped((real) => ({
        observe: async (request) => {
          busy += 1;
          if (held !== undefined) await held.wait;
          busy -= 1;
          return real.observe(request);
        },
        apply: async (request) => {
          applies += 1;
          if (busy > 0) overlapping = true;
          return real.apply(request);
        },
      })),
    });
    await driver.controller.start();
    await driver.launch("a");
    held = gate();
    driver.controller.requestReconcile();
    await vi.advanceTimersByTimeAsync(0);
    driver.controller.dispose();
    expect(driver.controller.restoreSync()).toEqual({
      status: "failed",
      reason: "busy",
    });
    await vi.advanceTimersByTimeAsync(1_000);
    await driver.controller.whenIdle();
    held.open();
    await driver.killAll();
    expect(driver.controller.restoreSync()).toMatchObject({
      status: "restored",
    });
    expect(overlapping).toBe(false);
    expect(applies).toBeGreaterThan(0);
  });

  it("saves the latest snapshot on dispose", () => {
    const saved: LayoutControllerSnapshot[] = [];
    enable();
    const { driver } = world({
      store: {
        load: () => undefined,
        save: (snapshot) => void saved.push(snapshot),
        clear: () => undefined,
      },
    });
    return (async () => {
      await driver.controller.start();
      await driver.launch("a");
      const count = saved.length;
      // A state change that no run has saved yet.
      driver.controller.pin("a");
      driver.controller.dispose();
      expect(saved.length).toBe(count + 1);
      expect(saved.at(-1)?.state.agents[0]?.pinned).toBe(true);
    })();
  });

  it("backs off exponentially when the host cannot be observed at start", async () => {
    enable();
    let failing = true;
    let observes = 0;
    const { driver } = world({
      adapter: wrapped((real) => ({
        observe: async (request) => {
          observes += 1;
          return failing
            ? { ok: false, reason: "command-failed" }
            : real.observe(request);
        },
      })),
    });
    await driver.controller.start();
    expect(observes).toBe(1);
    const at = (ms: number) => settle(driver, ms).then(() => observes);
    expect(await at(1_000)).toBe(2);
    expect(await at(1_999)).toBe(2);
    expect(await at(1)).toBe(3);
    expect(await at(4_000)).toBe(4);
    expect(await at(8_000)).toBe(5);
    expect(
      codesOf(driver).filter((code) => code === "layout-error"),
    ).toHaveLength(1);
    failing = false;
    await settle(driver, 16_000);
    expect(driver.controller.status().mode).toBe("idle");
  });
});

describe("layout controller: refusals", () => {
  for (const reason of ["stale", "missing-pane"] as const) {
    it(`re-observes right away after a ${reason} refusal`, async () => {
      enable();
      let refuse = false;
      let observes = 0;
      const { driver, fake } = world({
        adapter: wrapped((real) => ({
          observe: (request) => {
            observes += 1;
            return real.observe(request);
          },
          apply: async (request) => {
            if (!refuse) return real.apply(request);
            refuse = false;
            return {
              outcomes: request.ops.map((op, index) =>
                index === 0
                  ? { op, status: "refused" as const, reason }
                  : { op, status: "skipped" as const },
              ),
            };
          },
        })),
      });
      await driver.controller.start();
      for (const key of ["a", "b", "c", "d"]) await driver.launch(key);
      refuse = true;
      const before = observes;
      // Refilling the freed slot needs an unpark; the first try is refused.
      await driver.close("a");
      expect(refuse).toBe(false);
      // Observe, re-observe after the batch, then the immediate rerun.
      expect(observes - before).toBeGreaterThanOrEqual(4);
      expect(hostPanes(fake)).toContain(driver.pane("d"));
      expect(codesOf(driver)).not.toContain("layout-error");
    });
  }

  it("retries a restore that failed to read and ends one that is refused", async () => {
    enable("main-stack", { "layout-restore": "on-close" });
    let reason: string | undefined = "timeout";
    const { driver, fake, original } = world({
      adapter: wrapped((real) => ({
        apply: async (request) => {
          const restore = request.ops.find((op) => op.kind === "restore");
          if (restore === undefined || reason === undefined) {
            return real.apply(request);
          }
          const rest = await real.apply({
            ...request,
            ops: request.ops.filter((op) => op !== restore),
          });
          const refused = { op: restore, status: "refused", reason } as const;
          reason = reason === "timeout" ? undefined : reason;
          return { outcomes: [...rest.outcomes, refused as any] };
        },
      })),
    });
    await driver.controller.start();
    await driver.launch("a");
    await driver.close("a");
    expect(codesOf(driver)).toContain("layout-error");
    expect(driver.controller.status().mode).toBe("restoring");
    await settle(driver, 1_000);
    expect(layoutOf(fake)).toBe(original);
    expect(driver.controller.status().mode).toBe("idle");

    reason = "mismatch";
    await driver.launch("b");
    await driver.close("b");
    expect(codesOf(driver)).toContain("restore-unavailable");
    expect(driver.controller.status()).toMatchObject({
      mode: "idle",
      restorePending: false,
    });
  });

  it("names explicit panes only for accepted commands, once", async () => {
    enable();
    const explicit: (readonly string[] | undefined)[] = [];
    const { driver, fake } = world({
      adapter: wrapped((real) => ({
        apply: (request) => {
          explicit.push(request.explicitPanes);
          return real.apply(request);
        },
      })),
    });
    await driver.controller.start();
    for (const key of ["a", "b"]) await driver.launch(key);
    expect(driver.controller.promote("nobody").ok).toBe(false);
    explicit.length = 0;
    fake.exec(["select-pane", "-t", driver.pane("a")]);
    expect(driver.controller.park("a").ok).toBe(true);
    await driver.controller.whenIdle();
    expect(explicit[0]).toEqual([driver.pane("a")]);
    explicit.length = 0;
    await driver.launch("c");
    expect(explicit.every((panes) => panes === undefined)).toBe(true);
  });
});

describe("layout controller: original arrangement", () => {
  it("starts hidden after a restore and restores the new baseline", async () => {
    enable("main-stack", { "layout-restore": "on-close" });
    const { driver, fake } = world();
    await driver.controller.start();
    await driver.launch("a");
    await driver.close("a");
    await driver.launch("b");
    expect(driver.placements.map((placement) => placement?.kind)).toEqual([
      "hidden",
      "hidden",
    ]);
    expect(hostPanes(fake)).toContain(driver.pane("b"));
  });

  it("keeps a resize the user made just before the episode", async () => {
    enable("main-stack", { "layout-restore": "on-close" });
    const { driver, fake, original } = world({ unmanaged: true });
    await driver.controller.start();
    fake.exec(["resize-pane", "-t", "%1", "-x", "30"]);
    const userLayout = layoutOf(fake);
    expect(userLayout).not.toBe(original);
    await vi.advanceTimersByTimeAsync(50);
    await driver.launch("a");
    expect(hostPanes(fake)).toContain(driver.pane("a"));
    await driver.close("a");
    expect(layoutOf(fake)).toBe(userLayout);
  });

  it("refreshes the idle snapshot on its own timer", async () => {
    enable();
    const { driver, calls } = world();
    await driver.controller.start();
    const before = calls["snapshot"] ?? 0;
    await settle(driver, 5_000);
    await settle(driver, 5_000);
    expect((calls["snapshot"] ?? 0) - before).toBe(2);
  });
});

describe("layout controller: owners and settings", () => {
  it("reports a flag that shadows a runtime preset", async () => {
    const pi = {
      getFlag: (name: string) => (name === LAYOUT_FLAG ? "grid" : undefined),
    } as unknown as LayoutControllerOptions["pi"];
    const { driver } = world({ pi });
    await driver.controller.start();
    const result = driver.controller.setPreset("focus");
    expect(result).toMatchObject({ ok: true, shadowedBy: "flag" });
    const status = driver.controller.status();
    expect(status).toMatchObject({
      presetId: "grid",
      shadowedBy: "flag",
      sources: { layout: "flag" },
    });
  });

  it("runs two owners side by side", async () => {
    enable();
    const other = "controller-test-other";
    try {
      setRuntimeLayoutOverride(other, "layout", "focus");
      const first = world();
      const second = world({ owner: other });
      await first.driver.controller.start();
      await second.driver.controller.start();
      for (const key of ["a", "b"]) {
        await first.driver.launch(key);
        await second.driver.launch(key);
      }
      expect(first.driver.visibleKeys()).toEqual(["a", "b"]);
      expect(second.driver.visibleKeys()).toHaveLength(1);
      expect(getLayoutController(OWNER)).toBe(first.driver.controller);
      expect(getLayoutController(other)).toBe(second.driver.controller);
      second.driver.controller.dispose();
      expect(getLayoutController(OWNER)).toBe(first.driver.controller);
    } finally {
      releaseRuntimeLayoutOverrides(other);
    }
  });
});

describe("layout controller: saved state", () => {
  it("clamps stored times, rejects duplicate panes, and matches the server", () => {
    const now = 5_000;
    const agent = (key: string, paneId: string) => ({
      key,
      kind: "standalone",
      seq: 0,
      paneId,
      activity: "running",
      prevActivity: "running",
      activityAt: now * 10,
      visibility: "auto",
      phase: "parked",
      pinned: false,
      userPromoted: false,
    });
    const snapshot = (agents: unknown[], extra = {}) => ({
      schemaVersion: 1,
      mux: "tmux",
      hostPaneId: "%0",
      socketName: "sim",
      hostInstance: "pid-1",
      state: {
        mode: "suspended",
        hostPaneId: "%0",
        hostSize: { cols: 100, rows: 40 },
        agents,
        slots: [],
        nextSeq: 1,
        commandSeq: 0,
        failures: 3,
        suspendedUntil: now * 1_000,
      },
      mutated: false,
      userChanged: false,
      ...extra,
    });
    const parsed = parseLayoutControllerSnapshot(
      snapshot([agent("a", "%1")]),
      HOST,
      { now, hostInstance: "pid-1" },
    );
    expect(parsed?.state.agents[0]?.activityAt).toBe(now);
    expect(parsed?.state.suspendedUntil).toBe(now + 60_000);
    expect(
      parseLayoutControllerSnapshot(
        snapshot([agent("a", "%1"), agent("b", "%1")]),
        HOST,
        { now },
      ),
    ).toBeUndefined();
    expect(
      parseLayoutControllerSnapshot(snapshot([]), HOST, {
        now,
        hostInstance: "pid-2",
      }),
    ).toBeUndefined();
    expect(
      parseLayoutControllerSnapshot(snapshot([]), { ...HOST, socketName: "x" }),
    ).toBeUndefined();
  });

  it("prefers the registry's pane when a saved state disagrees", async () => {
    enable();
    let saved: LayoutControllerSnapshot | undefined;
    const first = world({
      store: {
        load: () => undefined,
        save: (snapshot) => void (saved = snapshot),
        clear: () => undefined,
      },
    });
    await first.driver.controller.start();
    await first.driver.launch("a");
    first.driver.controller.dispose();
    const stale = JSON.parse(JSON.stringify(saved));
    stale.state.agents[0].paneId = "%77";
    const reloaded = new ControllerDriver(first.fake.runner, HOST, {
      owner: OWNER,
      storage,
      store: {
        load: () => stale,
        save: () => undefined,
        clear: () => undefined,
      },
      adapter: new TmuxLayoutAdapter({ runner: first.fake.runner }),
    });
    for (const [key, view] of first.driver.views) reloaded.views.set(key, view);
    for (const [key, pane] of first.driver.panes) reloaded.panes.set(key, pane);
    registerLayoutController(reloaded.controller);
    await reloaded.controller.start();
    const assignment = reloaded.controller.status().assignments[0];
    expect(assignment).toMatchObject({
      key: "a",
      paneId: first.driver.pane("a"),
    });
  });
});

describe("layout controller: hosts and restore modes", () => {
  it("builds the layout host from an attached launch context", () => {
    expect(
      layoutHostFromContext({
        kind: "attached",
        mux: "tmux",
        paneId: "%3",
        server: "/tmp/tmux-1/default",
        socketName: "work",
      }),
    ).toEqual({
      mux: "tmux",
      hostPaneId: "%3",
      server: "/tmp/tmux-1/default",
      socketName: "work",
    });
    expect(
      layoutHostFromContext({
        kind: "attached",
        mux: "zellij",
        paneId: "4",
        session: "main",
      }),
    ).toEqual({ mux: "zellij", hostPaneId: "4", session: "main" });
    expect(
      layoutHostFromContext(
        {
          kind: "attached",
          mux: "cmux",
          paneId: "surface:1",
          server: "/tmp/cmux.sock",
          session: "workspace:2",
        },
        "surface:9",
      ),
    ).toEqual({
      mux: "cmux",
      hostPaneId: "surface:9",
      server: "/tmp/cmux.sock",
      session: "workspace:2",
    });
    expect(
      layoutHostFromContext({ kind: "detached", mux: "tmux" }),
    ).toBeUndefined();
    expect(layoutHostFromContext(undefined)).toBeUndefined();
  });

  it("places directly and restores by verification with a structural restore", async () => {
    enable("main-stack", { "layout-restore": "on-close" });
    const sent: string[] = [];
    const { driver, fake, calls } = world({
      adapter: wrapped((real) => ({
        capabilities: async (host, signal) => ({
          ...(await real.capabilities(host, signal)),
          restore: "structural",
        }),
        apply: async (request) => {
          sent.push(...request.ops.map((op) => op.kind));
          // Verify-only: report the restore applied without sending it.
          const restore = request.ops.find((op) => op.kind === "restore");
          const rest = await real.apply({
            ...request,
            ops: request.ops.filter((op) => op !== restore),
          });
          return {
            outcomes:
              restore === undefined
                ? rest.outcomes
                : [...rest.outcomes, { op: restore, status: "applied" }],
          };
        },
      })),
    });
    await driver.controller.start();
    const snapshots = calls["snapshot"] ?? 0;
    await driver.launch("a");
    expect(driver.placements[0]).toMatchObject({ kind: "split" });
    await driver.close("a");
    expect(sent).toContain("restore");
    expect(driver.controller.status()).toMatchObject({
      mode: "idle",
      restorePending: false,
    });
    // No idle refresh timer for a structural restore.
    const after = calls["snapshot"] ?? 0;
    await settle(driver, 30_000);
    expect((calls["snapshot"] ?? 0) - after).toBeLessThanOrEqual(1);
    expect(after - snapshots).toBeLessThanOrEqual(1);
    expect(hostPanes(fake)).toEqual(["%0"]);
  });
});
