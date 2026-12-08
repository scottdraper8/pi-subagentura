import { describe, expect, it } from "vitest";
import {
  LAYOUT_TIMING,
  NO_LAYOUT_CAPABILITIES,
  agentClass,
  agentStatus,
  effectiveCap,
  effectiveConfig,
  initialLayoutState,
  isWorkEnded,
  priorityOrder,
  reduce,
  type LayoutEvent,
} from "../src/layout-core";
import {
  FULL_CAPS,
  HOST,
  HOST_SIZE,
  LayoutHarness,
  applyOp,
  config,
  deepFreeze,
  paneOf,
  preset,
} from "./helpers/layout-sim";

function harness(
  overrides: Parameters<typeof config>[0] = {},
  caps = FULL_CAPS,
): LayoutHarness {
  return new LayoutHarness(config(overrides), caps);
}

function slotKeys(h: LayoutHarness): string[] {
  return [...h.state.slots];
}

describe("layout core: classification and caps", () => {
  it("classifies live, viewer, and descendant kinds", () => {
    expect(agentClass("standalone")).toBe("live");
    expect(agentClass("workflow-agent")).toBe("live");
    expect(agentClass("in-process-viewer")).toBe("viewer");
    expect(agentClass("workflow-viewer")).toBe("viewer");
    expect(agentClass("artifact-viewer")).toBe("viewer");
    expect(agentClass("descendant")).toBe("descendant");
  });

  it("takes the minimum of setting, preset maxVisible, and cells that fit", () => {
    const state = initialLayoutState({ hostPaneId: HOST, hostSize: HOST_SIZE });
    expect(effectiveCap(state, config())).toBe(3);
    expect(effectiveCap(state, config({ cap: 2 }))).toBe(2);
    expect(effectiveCap(state, config({ cap: 12 }))).toBe(3);
    const tiny = initialLayoutState({
      hostPaneId: HOST,
      hostSize: { cols: 60, rows: 10 },
    });
    expect(effectiveCap(tiny, config())).toBe(0);
    const short = initialLayoutState({
      hostPaneId: HOST,
      hostSize: { cols: 200, rows: 14 },
    });
    expect(effectiveCap(short, config())).toBe(2);
  });

  it("reads only the preset's own native hints", () => {
    const h = harness({ backend: "toString" });
    h.launch("a");
    expect(h.desired?.native).toBeUndefined();
    const tmux = harness({ backend: "tmux" });
    tmux.launch("a");
    expect(tmux.desired?.native).toBe("main-vertical");
  });

  it("falls back to the preset maximum for invalid cap settings", () => {
    const state = initialLayoutState({ hostPaneId: HOST, hostSize: HOST_SIZE });
    for (const cap of [Number.NaN, 2.5, 0, -1, 13, Infinity]) {
      expect(effectiveCap(state, config({ cap }))).toBe(3);
    }
    const h = harness({ cap: Number.NaN });
    for (const key of ["a", "b", "c", "d", "e"]) h.launch(key);
    expect(slotKeys(h)).toHaveLength(3);
  });

  it("applies only present, valid policy overrides", () => {
    const h = harness({ restore: "on-close" });
    h.step({ type: "setPolicy", policy: { restore: undefined } });
    expect(effectiveConfig(h.state, h.config).restore).toBe("on-close");
    expect(h.desired?.notices).toEqual([]);
    const invalid = { restore: "sometimes", focus: "follow" } as never;
    const result = h.step({ type: "setPolicy", policy: invalid });
    expect(result.desired.notices).toEqual([{ code: "invalid-policy" }]);
    expect(h.state.overrides).toEqual({ focus: "follow" });
    const badFlag = { settledDemotion: "yes" } as never;
    h.step({ type: "setPolicy", policy: badFlag });
    expect(h.state.overrides).toEqual({ focus: "follow" });
    for (const policy of [null, undefined, "on-idle"]) {
      const missing = h.step({ type: "setPolicy", policy: policy as never });
      expect(missing.desired.notices).toEqual([{ code: "invalid-policy" }]);
    }
    expect(h.state.overrides).toEqual({ focus: "follow" });
  });

  it("uses runtime overrides over configured values", () => {
    const h = harness();
    h.step({ type: "setCap", cap: 1 });
    expect(effectiveCap(h.state, h.config)).toBe(1);
    h.step({ type: "setCap", cap: null });
    expect(effectiveCap(h.state, h.config)).toBe(3);
    h.step({ type: "setPreset", preset: preset("grid") });
    expect(effectiveCap(h.state, h.config)).toBe(4);
    const desired = h.step({ type: "setCap", cap: 13 }).desired;
    expect(desired.notices).toEqual([{ code: "invalid-cap" }]);
  });
});

describe("layout core: spawning and placement", () => {
  it("places agents beside the main pane, then stacks them", () => {
    const h = harness();
    const first = h.step({
      type: "spawned",
      agent: {
        key: "a",
        kind: "standalone",
        activity: "running",
        visibility: "auto",
      },
    });
    expect(first.state.mode).toBe("active");
    expect(first.desired.reservations).toEqual([
      {
        key: "a",
        placement: {
          kind: "split",
          anchorPaneId: HOST,
          direction: "right",
          sizePercent: 40,
        },
      },
    ]);
    expect(agentStatus(h.state, "a")).toEqual({
      state: "reserved",
      slot: 0,
      pinned: false,
    });
    h.step({ type: "reservationBound", key: "a", paneId: paneOf("a") });
    h.step({
      type: "spawned",
      agent: {
        key: "b",
        kind: "standalone",
        activity: "running",
        visibility: "auto",
      },
    });
    expect(h.desired?.reservations[0]?.placement).toEqual({
      kind: "split",
      anchorPaneId: paneOf("a"),
      direction: "down",
      sizePercent: 50,
    });
  });

  it("parks agents beyond the cap with a hidden placement", () => {
    const h = harness({ cap: 1 });
    h.launch("a");
    const spawn = h.step({
      type: "spawned",
      agent: {
        key: "b",
        kind: "standalone",
        activity: "running",
        visibility: "auto",
      },
    });
    expect(spawn.desired.reservations).toEqual([
      { key: "b", placement: { kind: "hidden" } },
    ]);
    expect(slotKeys(h)).toEqual(["a"]);
  });

  it("omits size hints when placement sizes are unsupported", () => {
    const h = harness(
      {},
      { ...FULL_CAPS, placementSize: false, directions: ["down"] },
    );
    h.step({
      type: "spawned",
      agent: {
        key: "a",
        kind: "standalone",
        activity: "running",
        visibility: "auto",
      },
    });
    expect(h.desired?.reservations[0]?.placement).toEqual({
      kind: "split",
      anchorPaneId: HOST,
      direction: "down",
    });
  });

  it("follows the backend's placement capability", () => {
    const spawnA: LayoutEvent = {
      type: "spawned",
      agent: {
        key: "a",
        kind: "standalone",
        activity: "running",
        visibility: "auto",
      },
    };
    const focused = harness({}, { ...FULL_CAPS, placement: "focused" });
    expect(focused.step(spawnA).desired.reservations[0]?.placement).toEqual({
      kind: "split-focused",
      direction: "right",
      sizePercent: 40,
    });
    focused.step({ type: "reservationBound", key: "a", paneId: paneOf("a") });
    const second = focused.step({
      type: "spawned",
      agent: {
        key: "b",
        kind: "standalone",
        activity: "running",
        visibility: "auto",
      },
    });
    expect(second.desired.reservations[0]?.placement).toEqual({
      kind: "split-focused",
      direction: "right",
      sizePercent: 40,
    });
    const none = harness({}, { ...FULL_CAPS, placement: "none" });
    expect(none.step(spawnA).desired.reservations[0]?.placement).toEqual({
      kind: "default",
    });
  });

  it("creates overflow with the default placement when hidden creation is unsupported", () => {
    const h = harness({ cap: 1 }, { ...FULL_CAPS, hiddenCreate: false });
    h.launch("a");
    const spawn = h.step({
      type: "spawned",
      agent: {
        key: "b",
        kind: "standalone",
        activity: "running",
        visibility: "auto",
      },
    });
    expect(spawn.desired.reservations).toEqual([
      { key: "b", placement: { kind: "default" } },
    ]);
  });

  it("creates new agents hidden while the host is zoomed", () => {
    const h = harness();
    h.launch("a");
    h.step({ type: "zoomChanged", zoomed: true });
    const zoomed = h.step({
      type: "spawned",
      agent: {
        key: "b",
        kind: "standalone",
        activity: "running",
        visibility: "auto",
      },
    });
    expect(zoomed.desired.reservations).toEqual([
      { key: "b", placement: { kind: "hidden" } },
    ]);
    h.step({ type: "zoomChanged", zoomed: false });
    expect(h.state.hostZoomed).toBeUndefined();
    const unzoomed = h.step({
      type: "spawned",
      agent: {
        key: "c",
        kind: "standalone",
        activity: "running",
        visibility: "auto",
      },
    });
    expect(unzoomed.desired.reservations.at(-1)?.placement).toMatchObject({
      kind: "split",
    });
  });

  it("keeps hidden launch requests parked until the user promotes them", () => {
    const h = harness();
    h.launch("a", { visibility: "hidden" });
    expect(agentStatus(h.state, "a")).toEqual({ state: "userParked" });
    h.step({ type: "tick" }, 10_000);
    expect(agentStatus(h.state, "a")).toEqual({ state: "userParked" });
    h.step({ type: "userPromote", key: "a" });
    expect(agentStatus(h.state, "a")).toEqual({
      state: "visible",
      slot: 0,
      pinned: false,
    });
  });

  it("removes an agent whose reservation is released", () => {
    const h = harness();
    h.step({
      type: "spawned",
      agent: {
        key: "a",
        kind: "standalone",
        activity: "running",
        visibility: "auto",
      },
    });
    h.step({ type: "reservationReleased", key: "a" });
    expect(agentStatus(h.state, "a")).toEqual({ state: "closed" });
  });

  it("classifies descendants without managing them", () => {
    const h = harness();
    h.step({
      type: "spawned",
      agent: {
        key: "child",
        kind: "descendant",
        activity: "running",
        visibility: "auto",
        paneId: "%child",
      },
    });
    expect(h.state.mode).toBe("idle");
    expect(h.desired?.ignoredPanes).toEqual(["%child"]);
    expect(h.desired?.slots).toEqual([]);
    expect(h.desired?.parked).toEqual([]);
  });

  it("keeps workflow agents out unless enabled, then behind standalone agents", () => {
    const off = harness();
    off.launch("w", { kind: "workflow-agent" });
    expect(slotKeys(off)).toEqual([]);
    off.step({ type: "userPromote", key: "w" });
    off.step({ type: "tick" }, 60_000);
    expect(slotKeys(off)).toEqual(["w"]);
    const live = harness({ workflowAgents: "live", cap: 1 });
    live.launch("w", { kind: "workflow-agent" });
    expect(slotKeys(live)).toEqual(["w"]);
    live.launch("s", { activity: "idle" });
    live.step({ type: "tick" }, LAYOUT_TIMING.minVisibleMs);
    expect(slotKeys(live)).toEqual(["s"]);
  });
});

describe("layout core: refill, demotion, and hysteresis", () => {
  it("refills a closed slot from the highest-priority parked agent", () => {
    const h = harness({ cap: 2 });
    h.launch("a");
    h.launch("b");
    h.launch("c");
    expect(slotKeys(h)).toEqual(["a", "b"]);
    h.step({ type: "closed", key: "a" });
    expect(slotKeys(h)).toEqual(["b", "c"]);
  });

  it("disables refill when the backend cannot unpark", () => {
    const h = harness({ cap: 1 }, { ...FULL_CAPS, unpark: false });
    h.launch("a");
    h.launch("b");
    h.step({ type: "closed", key: "a" });
    expect(slotKeys(h)).toEqual([]);
    const refused = h.step({ type: "userPromote", key: "b" });
    expect(refused.desired.notices).toEqual([
      { code: "unpark-unavailable", key: "b" },
    ]);
  });

  it("demotes settled agents only after the minimum visible time", () => {
    const h = harness({ cap: 1 });
    h.launch("a");
    h.launch("b");
    expect(slotKeys(h)).toEqual(["a"]);
    h.step({ type: "statusChanged", key: "a", activity: "idle" }, 1_000);
    h.step({ type: "tick" }, LAYOUT_TIMING.debounceMs);
    expect(slotKeys(h)).toEqual(["a"]);
    h.step({ type: "tick" }, LAYOUT_TIMING.minVisibleMs);
    expect(slotKeys(h)).toEqual(["b"]);
    expect(agentStatus(h.state, "a")).toEqual({
      state: "parked",
      pinned: false,
    });
  });

  it("debounces activity flaps shorter than the debounce window", () => {
    const h = harness({ cap: 1 });
    h.launch("a");
    h.launch("b");
    h.step({ type: "tick" }, LAYOUT_TIMING.minVisibleMs);
    h.step({ type: "statusChanged", key: "a", activity: "idle" });
    expect(slotKeys(h)).toEqual(["a"]);
    h.step({ type: "statusChanged", key: "a", activity: "running" }, 50);
    h.step({ type: "tick" }, LAYOUT_TIMING.debounceMs);
    expect(slotKeys(h)).toEqual(["a"]);
  });

  it("keeps the visible agent on priority ties", () => {
    const h = harness({ cap: 1, placement: "newest" });
    h.launch("a");
    h.launch("b");
    h.step({ type: "tick" }, 60_000);
    expect(slotKeys(h)).toEqual(["a"]);
    const order = priorityOrder(h.state, h.config, h.now).map((e) => e.key);
    expect(order).toEqual(["a", "b"]);
  });

  it("orders ties by placement policy", () => {
    const state = deepFreeze({
      ...initialLayoutState({ hostPaneId: HOST, hostSize: HOST_SIZE }),
    });
    const spawn = (key: string): LayoutEvent => ({
      type: "spawned",
      agent: {
        key,
        kind: "standalone",
        activity: "running",
        visibility: "auto",
      },
    });
    const caps = { ...FULL_CAPS };
    let s = reduce(state, spawn("a"), config({ cap: 1 }), caps, 0).state;
    s = reduce(s, { type: "userPark", key: "a" }, config(), caps, 0).state;
    s = reduce(s, spawn("b"), config({ cap: 1 }), caps, 0).state;
    s = reduce(s, { type: "userPark", key: "b" }, config(), caps, 0).state;
    const newest = priorityOrder(s, config(), 0).map((e) => e.key);
    const oldest = priorityOrder(s, config({ placement: "oldest" }), 0).map(
      (e) => e.key,
    );
    expect(newest).toEqual(["b", "a"]);
    expect(oldest).toEqual(["a", "b"]);
  });

  it("never auto-demotes the engaged pane", () => {
    const h = harness({ cap: 1 });
    h.launch("a", { activity: "idle" });
    h.step({ type: "engagedChanged", paneId: paneOf("a") });
    h.launch("b");
    h.step({ type: "tick" }, 120_000);
    expect(slotKeys(h)).toEqual(["a"]);
    expect(isWorkEnded(h.state, h.now)).toBe(false);
  });
});

describe("layout core: explicit commands", () => {
  it("promotes into a requested slot and demotes the lowest-priority agent", () => {
    const h = harness({ cap: 2 });
    h.launch("a");
    h.launch("b");
    h.launch("c");
    h.step({ type: "userPromote", key: "c", slot: 0 });
    expect(slotKeys(h)).toEqual(["c", "b"]);
    h.step({ type: "userPromote", key: "a" });
    expect(slotKeys(h)).toContain("a");
    expect(agentStatus(h.state, "a")).toMatchObject({ state: "visible" });
  });

  it("treats invalid promote slots as appending", () => {
    for (const slot of [-1, 1.5, Number.NaN]) {
      const h = harness({ cap: 3 });
      h.launch("a");
      h.launch("b");
      h.launch("c");
      h.step({ type: "userPark", key: "c" });
      h.step({ type: "userPromote", key: "c", slot });
      expect(slotKeys(h)).toEqual(["a", "b", "c"]);
      h.step({ type: "userPromote", key: "a", slot });
      expect(slotKeys(h)).toEqual(["a", "b", "c"]);
    }
  });

  it("refuses to pin beyond the cap and drops excess pins when the cap shrinks", () => {
    const h = harness({ cap: 2 });
    h.launch("a");
    h.launch("b");
    h.launch("c");
    h.step({ type: "userPin", key: "a", pinned: true });
    h.step({ type: "userPin", key: "b", pinned: true });
    const refused = h.step({ type: "userPin", key: "c", pinned: true });
    expect(refused.desired.notices).toEqual([{ code: "pin-limit", key: "c" }]);
    const refusedPromote = h.step({ type: "userPromote", key: "c" });
    expect(refusedPromote.desired.notices).toEqual([
      { code: "promote-refused", key: "c" },
    ]);
    const shrink = h.step({ type: "setCap", cap: 1 });
    expect(shrink.desired.notices).toEqual([{ code: "pins-dropped" }]);
    expect(h.state.agents.filter((a) => a.pinned)).toHaveLength(1);
    expect(h.state.slots).toHaveLength(1);
  });

  it("pins a parked agent by promoting it first", () => {
    const h = harness({ cap: 1 });
    h.launch("a");
    h.launch("b");
    h.step({ type: "userPin", key: "b", pinned: true });
    expect(agentStatus(h.state, "b")).toEqual({
      state: "visible",
      slot: 0,
      pinned: true,
    });
    h.step({ type: "userPin", key: "b", pinned: false });
    expect(agentStatus(h.state, "b")).toMatchObject({ pinned: false });
  });

  it("parks on request and never auto-promotes the user-parked agent", () => {
    const h = harness();
    h.launch("a");
    h.step({ type: "userPark", key: "a" });
    h.step({ type: "tick" }, 10_000);
    expect(agentStatus(h.state, "a")).toEqual({ state: "userParked" });
    expect(h.desired?.parked).toEqual([
      { key: "a", kind: "standalone", paneId: paneOf("a"), cause: "user" },
    ]);
  });

  it("swaps visible and parked agents and reorders visible agents", () => {
    const h = harness({ cap: 2 });
    h.launch("a");
    h.launch("b");
    h.launch("c");
    h.step({ type: "userSwap", a: "a", b: "b" });
    expect(slotKeys(h)).toEqual(["b", "a"]);
    h.step({ type: "userSwap", a: "c", b: "a" });
    expect(slotKeys(h)).toEqual(["b", "c"]);
    expect(agentStatus(h.state, "a")).toEqual({ state: "userParked" });
    const none = h.step({ type: "userSwap", a: "a", b: "zz" });
    expect(none.desired.notices).toEqual([
      { code: "unknown-agent", key: "zz" },
    ]);
  });

  it("keeps a swapped-out agent parked instead of refilling it", () => {
    const h = harness({ cap: 2 });
    h.launch("c");
    h.launch("a");
    h.step({ type: "statusChanged", key: "c", activity: "idle" }, 10);
    h.launch("b");
    h.step({ type: "statusChanged", key: "b", activity: "idle" }, 10);
    h.step({ type: "tick" }, 10_000);
    expect(new Set(slotKeys(h))).toEqual(new Set(["c", "a"]));
    const swap = h.step({ type: "userSwap", a: "a", b: "b" }, 10);
    expect(new Set(slotKeys(h))).toEqual(new Set(["c", "b"]));
    expect(agentStatus(h.state, "a")).toEqual({ state: "userParked" });
    expect(swap.applied.filter((op) => op.kind === "park")).toEqual([
      { kind: "park", paneId: paneOf("a") },
    ]);
    h.step({ type: "tick" }, 60_000);
    expect(agentStatus(h.state, "a")).toEqual({ state: "userParked" });
  });

  it("requests focus only on explicit promotion with follow focus", () => {
    const keep = harness({ cap: 1 });
    keep.launch("a");
    keep.launch("b");
    keep.step({ type: "userPromote", key: "b" });
    expect(keep.desired?.focus).toBeUndefined();
    const follow = harness({ cap: 1, focus: "follow" });
    follow.launch("a");
    follow.launch("b");
    expect(follow.desired?.focus).toBeUndefined();
    follow.step({ type: "userPromote", key: "b" });
    expect(follow.desired?.focus).toEqual({ paneId: paneOf("b"), seq: 1 });
  });

  it("retires a focus request once its agent leaves the visible slots", () => {
    const h = harness({ cap: 2, focus: "follow" });
    h.launch("a");
    h.launch("b");
    h.step({ type: "userPromote", key: "b" });
    expect(h.state.focusRequest).toEqual({ key: "b", seq: 1 });
    h.step({ type: "userPin", key: "a", pinned: true });
    expect(h.state.focusRequest).toEqual({ key: "b", seq: 1 });
    h.step({ type: "setCap", cap: 1 });
    expect(agentStatus(h.state, "b")).toEqual({
      state: "parked",
      pinned: false,
    });
    expect(h.state.focusRequest).toBeUndefined();
    expect(h.desired?.focus).toBeUndefined();
  });

  it("does not request focus when pinning a parked agent", () => {
    const h = harness({ cap: 1, focus: "follow" });
    h.launch("a");
    h.launch("b");
    const pinned = h.step({ type: "userPin", key: "b", pinned: true });
    expect(agentStatus(h.state, "b")).toMatchObject({
      state: "visible",
      pinned: true,
    });
    expect(pinned.desired.focus).toBeUndefined();
    expect(pinned.applied.some((op) => op.kind === "focus")).toBe(false);
  });

  it("reports unknown agents without changing state", () => {
    const h = harness();
    const before = h.state;
    const result = h.step({ type: "userPark", key: "ghost" });
    expect(result.desired.notices).toEqual([
      { code: "unknown-agent", key: "ghost" },
    ]);
    expect(h.state).toBe(before);
  });
});

describe("layout core: drift and manual modes", () => {
  it("keeps a manual host manual when work resumes after an idle episode", () => {
    const h = harness({ restore: "on-idle" });
    h.launch("a");
    h.launch("b");
    h.step({ type: "tick" }, 10_000);
    applyOp(h.world, { kind: "swap", a: HOST, b: paneOf("a") });
    expect(h.step({ type: "tick" }, 10).state.mode).toBe("manual");
    h.step({ type: "statusChanged", key: "a", activity: "idle" }, 10);
    h.step({ type: "statusChanged", key: "b", activity: "idle" }, 10);
    const ended = h.step({ type: "tick" }, 61_000);
    expect(ended.state.mode).toBe("idle");
    expect(ended.desired.notices).toEqual([{ code: "restore-skipped-manual" }]);
    const resumed = h.step(
      { type: "statusChanged", key: "a", activity: "running" },
      10,
    );
    expect(resumed.state.mode).toBe("manual");
    expect(resumed.plan.ops).toEqual([]);
    expect(h.world.region).toEqual([paneOf("a"), HOST, paneOf("b")]);
  });

  it("starts the next episode manual after a user change while idle", () => {
    const h = harness({ restore: "on-idle" });
    h.launch("a", { activity: "idle" });
    h.step({ type: "tick" }, 61_000);
    h.step({ type: "restoreCompleted" });
    expect(h.state.mode).toBe("idle");
    h.step({ type: "observedDrift", drift: "geometry" });
    expect(h.state.resumeMode).toBe("manual-geometry");
    h.step({ type: "statusChanged", key: "a", activity: "running" });
    expect(h.state.mode).toBe("manual-geometry");
    h.step({ type: "resume" });
    h.step({ type: "statusChanged", key: "a", activity: "idle" }, 10);
    h.step({ type: "tick" }, 61_000);
    h.step({ type: "restoreCompleted" });
    h.step({ type: "observedDrift", drift: "geometry" });
    h.step({ type: "observedDrift", drift: "structural" });
    expect(h.state.resumeMode).toBe("manual");
    h.launch("b");
    expect(h.state.mode).toBe("manual");
    const empty = harness();
    empty.step({ type: "observedDrift", drift: "structural" });
    expect(empty.state.resumeMode).toBeUndefined();
  });

  it("leaves manual on idle when no user-arranged agent is visible", () => {
    const h = harness({ restore: "on-idle" });
    h.launch("a", { activity: "idle" });
    h.step({ type: "observedDrift", drift: "structural" });
    h.step({ type: "userPark", key: "a" });
    const ended = h.step({ type: "tick" }, 61_000);
    expect(ended.state.mode).toBe("idle");
    expect(h.state.resumeMode).toBeUndefined();
    h.step({ type: "userPromote", key: "a" });
    expect(h.state.mode).toBe("active");
  });

  it("clears the sticky manual marker on resume or when every agent closes", () => {
    const h = harness({ restore: "on-idle" });
    h.launch("a", { activity: "idle" });
    h.step({ type: "observedDrift", drift: "structural" });
    h.step({ type: "tick" }, 61_000);
    expect(h.state).toMatchObject({ mode: "idle", resumeMode: "manual" });
    h.step({ type: "resume" });
    expect(h.state.resumeMode).toBeUndefined();
    h.step({ type: "statusChanged", key: "a", activity: "running" });
    expect(h.state.mode).toBe("active");
    const other = harness({ restore: "on-idle" });
    other.launch("a", { activity: "idle" });
    other.step({ type: "observedDrift", drift: "structural" });
    other.step({ type: "tick" }, 61_000);
    other.step({ type: "closed", key: "a" });
    expect(other.state.resumeMode).toBeUndefined();
    other.launch("b");
    expect(other.state.mode).toBe("active");
  });

  it("stops geometry after user resizing but keeps membership", () => {
    const h = harness();
    h.launch("a");
    h.step({ type: "observedDrift", drift: "geometry" });
    expect(h.state.mode).toBe("manual-geometry");
    expect(h.desired).toMatchObject({
      allowMembership: true,
      allowGeometry: false,
      allowOrder: false,
    });
    h.step({ type: "resume" });
    expect(h.state.mode).toBe("active");
  });

  it("parks newcomers and freezes automatic placement in manual mode", () => {
    const h = harness();
    h.launch("a");
    h.step({ type: "observedDrift", drift: "structural" });
    expect(h.state.mode).toBe("manual");
    const spawn = h.step({
      type: "spawned",
      agent: {
        key: "b",
        kind: "standalone",
        activity: "running",
        visibility: "auto",
      },
    });
    expect(spawn.desired.notices).toEqual([
      { code: "hidden-manual", key: "b" },
    ]);
    expect(spawn.desired.reservations).toEqual([
      { key: "b", placement: { kind: "hidden" } },
    ]);
    h.step({ type: "reservationBound", key: "b", paneId: paneOf("b") });
    expect(agentStatus(h.state, "b")).toEqual({
      state: "parked",
      pinned: false,
    });
    h.step({ type: "userPromote", key: "b" });
    expect(agentStatus(h.state, "b")).toMatchObject({ state: "visible" });
  });

  it("adopts user moves as user parks and promotions", () => {
    const h = harness({ cap: 1 });
    h.launch("a");
    h.launch("b");
    h.step({ type: "paneMovedByUser", key: "a", direction: "out" });
    expect(agentStatus(h.state, "a")).toEqual({ state: "userParked" });
    h.step({ type: "paneMovedByUser", key: "a", direction: "in" });
    expect(agentStatus(h.state, "a")).toMatchObject({ state: "visible" });
    expect(agentStatus(h.state, "b")).toMatchObject({ state: "visible" });
    expect(h.state.mode).toBe("manual");
  });

  it("adopts a pane dragged in at a full cap without parking anything", () => {
    const h = harness({ cap: 1 });
    h.launch("a");
    h.launch("b");
    h.step({ type: "userPin", key: "a", pinned: true }, 10);
    expect(h.world.parked).toEqual([paneOf("b")]);
    h.world.parked = [];
    h.world.region.push(paneOf("b"));
    h.world.cells.push({ paneId: paneOf("b"), x: 0, y: 0, cols: 1, rows: 1 });
    const adopted = h.step({ type: "tick" }, 10);
    expect(adopted.plan.drift).toEqual([
      { kind: "moved-in", paneId: paneOf("b") },
    ]);
    expect(h.state.mode).toBe("manual");
    expect(slotKeys(h)).toEqual(["a", "b"]);
    expect(adopted.desired.notices).toEqual([]);
    for (let round = 0; round < 3; round += 1) {
      const next = h.step({ type: "tick" }, 10_000);
      expect(next.plan.ops.filter((op) => op.kind === "park")).toEqual([]);
    }
    expect(h.world.region).toEqual([HOST, paneOf("a"), paneOf("b")]);
  });

  it("never parks a dragged-in pane for an invalid or unchanged cap", () => {
    const h = harness({ cap: 1 });
    h.launch("a");
    h.launch("b");
    h.step({ type: "userPin", key: "a", pinned: true });
    h.step({ type: "paneMovedByUser", key: "b", direction: "in" });
    expect(h.state.mode).toBe("manual");
    expect(slotKeys(h)).toEqual(["a", "b"]);
    const invalid = h.step({ type: "setCap", cap: 0 });
    expect(invalid.desired.notices).toEqual([{ code: "invalid-cap" }]);
    expect(slotKeys(h)).toEqual(["a", "b"]);
    h.step({ type: "setCap", cap: 1 });
    expect(slotKeys(h)).toEqual(["a", "b"]);
    h.step({ type: "setPreset", preset: preset("main-stack") });
    expect(slotKeys(h)).toEqual(["a", "b"]);
    h.step({ type: "setPreset", preset: preset("focus") });
    expect(slotKeys(h)).toEqual(["a"]);
  });

  it("does not trim a manual host to a shrinking window, only to an explicit cap", () => {
    const h = harness();
    h.launch("a");
    h.launch("b");
    h.step({ type: "observedDrift", drift: "structural" });
    h.step({ type: "hostResized", size: { cols: 200, rows: 10 } });
    expect(effectiveCap(h.state, h.config)).toBe(1);
    expect(slotKeys(h)).toEqual(["a", "b"]);
    h.step({ type: "hostResized", size: HOST_SIZE });
    h.step({ type: "setCap", cap: 1 });
    expect(slotKeys(h)).toHaveLength(1);
  });
});

describe("layout core: work ended and restore", () => {
  it("restores on idle after the idle window and reactivates on new work", () => {
    const h = harness();
    h.launch("a", { activity: "idle" });
    h.step({ type: "tick" }, LAYOUT_TIMING.workEndedIdleMs - 1);
    expect(h.state.mode).toBe("active");
    h.step({ type: "workEnded" }, 1);
    expect(h.state.mode).toBe("restoring");
    expect(h.desired?.restore).toBe(true);
    expect(agentStatus(h.state, "a")).toEqual({
      state: "parked",
      pinned: false,
    });
    h.step({ type: "restoreCompleted" });
    expect(h.state.mode).toBe("idle");
    h.step({ type: "statusChanged", key: "a", activity: "running" });
    expect(h.state.mode).toBe("active");
    expect(slotKeys(h)).toEqual(["a"]);
  });

  it("does not restore away a pane the user just moved in", () => {
    const h = harness();
    h.launch("c", { activity: "exited" });
    h.step({ type: "userPark", key: "c" });
    h.step({ type: "paneMovedByUser", key: "c", direction: "in" }, 61_000);
    expect(h.state.mode).toBe("active");
    expect(agentStatus(h.state, "c")).toMatchObject({ state: "visible" });
    expect(h.desired?.wakeAt).toBe(h.now + LAYOUT_TIMING.minVisibleMs);
    h.step({ type: "tick" }, LAYOUT_TIMING.workEndedIdleMs);
    expect(h.state.mode).toBe("restoring");
  });

  it("treats re-adopting an already visible pane as recent work", () => {
    const h = harness();
    h.launch("d", { activity: "exited" });
    h.step({ type: "paneMovedByUser", key: "d", direction: "in" }, 61_000);
    expect(h.state.mode).toBe("active");
    expect(agentStatus(h.state, "d")).toMatchObject({ state: "visible" });
  });

  it("does not count an engine refill as user work", () => {
    const h = harness({ cap: 1 });
    h.launch("a", { activity: "idle" });
    h.launch("b", { activity: "idle" });
    h.step({ type: "userPromote", key: "a" });
    h.step({ type: "userPromote", key: "b" });
    expect(slotKeys(h)).toEqual(["b"]);
    expect(agentStatus(h.state, "a")).toEqual({
      state: "parked",
      pinned: false,
    });
    h.step({ type: "closed", key: "b" }, 50_000);
    expect(slotKeys(h)).toEqual(["a"]);
    h.step({ type: "tick" }, 10_000);
    expect(h.state.mode).toBe("restoring");
  });

  it("does not end work while an agent is pinned", () => {
    const h = harness();
    h.launch("a", { activity: "idle" });
    h.step({ type: "userPin", key: "a", pinned: true });
    h.step({ type: "tick" }, 120_000);
    expect(h.state.mode).toBe("active");
  });

  it("restores on close only after every agent closes", () => {
    const h = harness({ restore: "on-close" });
    h.launch("a", { activity: "idle" });
    h.step({ type: "tick" }, 120_000);
    expect(h.state.mode).toBe("active");
    h.step({ type: "closed", key: "a" });
    expect(h.state.mode).toBe("restoring");
  });

  it("never restores with the never policy", () => {
    const h = harness({ restore: "never" });
    h.launch("a");
    h.step({ type: "closed", key: "a" });
    expect(h.state.mode).toBe("idle");
    expect(h.desired?.restore).toBe(false);
  });

  it("skips restore after manual edits and says so", () => {
    const h = harness();
    h.launch("a");
    h.step({ type: "observedDrift", drift: "structural" });
    const closed = h.step({ type: "closed", key: "a" });
    expect(h.state.mode).toBe("idle");
    expect(closed.desired.notices).toEqual([
      { code: "restore-skipped-manual" },
    ]);
  });

  it("leaves a restore on resume and upgrades it on a repeated request", () => {
    const h = harness();
    h.launch("a", { activity: "idle" });
    h.step({ type: "tick" }, 61_000);
    expect(h.state).toMatchObject({ mode: "restoring" });
    expect(h.state.userRestore).toBeUndefined();
    h.step({ type: "userRestore" });
    expect(h.state).toMatchObject({ mode: "restoring", userRestore: true });
    expect(h.desired?.parked.map((agent) => agent.cause)).toEqual(["user"]);
    h.step({ type: "resume" });
    expect(h.state.mode).toBe("idle");
    expect(h.state.userRestore).toBeUndefined();
    const busy = harness();
    busy.launch("a");
    busy.step({ type: "userRestore" });
    expect(busy.state.mode).toBe("restoring");
    busy.step({ type: "resume" });
    expect(busy.state.mode).toBe("active");
    expect(busy.state.slots).toEqual(["a"]);
    const empty = harness();
    empty.launch("a");
    empty.step({ type: "closed", key: "a" });
    expect(empty.state.mode).toBe("restoring");
    empty.step({ type: "resume" });
    expect(empty.state.mode).toBe("idle");
  });

  it("restores on explicit request", () => {
    const h = harness();
    h.launch("a");
    h.step({ type: "userRestore" });
    expect(h.state.mode).toBe("restoring");
    expect(h.state.slots).toEqual([]);
    expect(h.desired?.parked.map((agent) => agent.cause)).toEqual(["user"]);
    h.step({ type: "restoreCompleted" });
    expect(h.state.userRestore).toBeUndefined();
  });
});

describe("layout core: agent status", () => {
  it("reports every agent state with its slot and pin", () => {
    const h = harness({ cap: 2 });
    expect(agentStatus(h.state, "a")).toEqual({ state: "closed" });
    h.step({
      type: "spawned",
      agent: {
        key: "a",
        kind: "standalone",
        activity: "running",
        visibility: "auto",
      },
    });
    expect(agentStatus(h.state, "a")).toEqual({
      state: "reserved",
      slot: 0,
      pinned: false,
    });
    h.step({ type: "reservationBound", key: "a", paneId: paneOf("a") });
    h.step({ type: "userPin", key: "a", pinned: true });
    expect(agentStatus(h.state, "a")).toEqual({
      state: "visible",
      slot: 0,
      pinned: true,
    });
    h.launch("b");
    h.step({
      type: "spawned",
      agent: {
        key: "c",
        kind: "standalone",
        activity: "running",
        visibility: "auto",
      },
    });
    expect(agentStatus(h.state, "c")).toEqual({
      state: "reserved",
      slot: null,
      pinned: false,
    });
    h.step({ type: "reservationBound", key: "c", paneId: paneOf("c") });
    expect(agentStatus(h.state, "b")).toEqual({
      state: "visible",
      slot: 1,
      pinned: false,
    });
    expect(agentStatus(h.state, "c")).toEqual({
      state: "parked",
      pinned: false,
    });
    h.step({ type: "userPark", key: "b" });
    expect(agentStatus(h.state, "b")).toEqual({ state: "userParked" });
    h.step({ type: "closed", key: "b" });
    expect(agentStatus(h.state, "b")).toEqual({ state: "closed" });
  });

  it("reports unmanaged descendants as parked rather than reserved", () => {
    const h = harness();
    h.step({
      type: "spawned",
      agent: {
        key: "d",
        kind: "descendant",
        activity: "running",
        visibility: "auto",
      },
    });
    expect(agentStatus(h.state, "d")).toEqual({
      state: "parked",
      pinned: false,
    });
  });
});

describe("layout core: failures and timing", () => {
  it("suspends after repeated failures with exponential backoff", () => {
    const h = harness();
    h.launch("a");
    h.step({ type: "applyResult", ok: false });
    h.step({ type: "applyResult", ok: false });
    const third = h.step({ type: "applyResult", ok: false });
    expect(third.desired.notices).toEqual([{ code: "suspended" }]);
    expect(h.state).toMatchObject({
      mode: "suspended",
      suspendedUntil: h.now + 1_000,
    });
    expect(h.desired?.allowMembership).toBe(false);
    h.step({ type: "tick" }, 1_000);
    expect(h.state.mode).toBe("active");
    h.step({ type: "applyResult", ok: false });
    expect(h.state).toMatchObject({
      mode: "suspended",
      suspendedUntil: h.now + 2_000,
    });
    h.step({ type: "resume" });
    expect(h.state).toMatchObject({ mode: "active", failures: 0 });
  });

  it("reports the next time a tick could change the outcome", () => {
    const h = harness();
    h.launch("a");
    expect(h.desired?.wakeAt).toBe(h.now + LAYOUT_TIMING.debounceMs);
  });

  it("ignores invalid host sizes", () => {
    const h = harness();
    const result = h.step({ type: "hostResized", size: { cols: 0, rows: 10 } });
    expect(result.desired.notices).toEqual([{ code: "invalid-host-size" }]);
    expect(h.state.hostSize).toEqual(HOST_SIZE);
  });

  it("is deterministic and never mutates its input", () => {
    const state = deepFreeze(
      initialLayoutState({ hostPaneId: HOST, hostSize: HOST_SIZE }),
    );
    const event: LayoutEvent = {
      type: "spawned",
      agent: {
        key: "a",
        kind: "standalone",
        activity: "running",
        visibility: "auto",
      },
    };
    const first = reduce(state, event, config(), NO_LAYOUT_CAPABILITIES, 5);
    const second = reduce(state, event, config(), NO_LAYOUT_CAPABILITIES, 5);
    expect(first).toEqual(second);
  });
});
