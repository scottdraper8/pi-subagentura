import { describe, expect, it } from "vitest";
import {
  NO_LAYOUT_CAPABILITIES,
  type DesiredLayout,
  type LayoutCapabilities,
  type LayoutOp,
} from "../src/layout-core";
import {
  MAX_OPS_PER_PLAN,
  detectDrift,
  driftEvents,
  plan,
  recordApplied,
  type AppliedLayout,
  type Observation,
} from "../src/layout-reconciler";
import {
  FULL_CAPS,
  HOST,
  LayoutHarness,
  applyOp,
  config,
  observe,
  paneOf,
} from "./helpers/layout-sim";

function settled(
  keys: readonly string[],
  overrides: Parameters<typeof config>[0] = {},
  caps: LayoutCapabilities = FULL_CAPS,
): LayoutHarness {
  const h = new LayoutHarness(config(overrides), caps);
  for (const key of keys) h.launch(key);
  return h;
}

function desiredOf(h: LayoutHarness): DesiredLayout {
  if (h.desired === undefined) throw new Error("no desired layout");
  return h.desired;
}

function kinds(ops: readonly LayoutOp[]): string[] {
  return ops.map((op) => op.kind);
}

describe("plan: capability gates", () => {
  it("does nothing without observation and reports why", () => {
    const h = settled(["a"]);
    const result = plan(
      desiredOf(h),
      observe(h.world, FULL_CAPS),
      { ...FULL_CAPS, observe: "none" },
      h.last,
      [],
    );
    expect(result).toEqual({
      ops: [],
      degradations: ["observe-none"],
      drift: [],
    });
  });

  it("emits nothing when operations would move focus", () => {
    const h = settled(["a"], {}, { ...FULL_CAPS, focusNeutral: false });
    expect(h.replan()).toEqual({
      ops: [],
      degradations: ["focus-unsafe"],
      drift: [],
    });
  });

  it("emits nothing for idle or suspended hosts", () => {
    const h = settled([]);
    h.step({ type: "tick" });
    expect(h.replan().ops).toEqual([]);
    expect(desiredOf(h).allowMembership).toBe(false);
  });
});

describe("plan: membership, order, and geometry", () => {
  it("lays out spawned agents and is idempotent", () => {
    const h = settled(["a", "b"]);
    expect(h.world.region).toEqual([HOST, paneOf("a"), paneOf("b")]);
    expect(h.world.cells).toEqual([
      { paneId: HOST, x: 0, y: 0, cols: 144, rows: 60 },
      { paneId: paneOf("a"), x: 144, y: 0, cols: 96, rows: 30 },
      { paneId: paneOf("b"), x: 144, y: 30, cols: 96, rows: 30 },
    ]);
    expect(h.replan()).toEqual({ ops: [], degradations: [], drift: [] });
  });

  it("parks overflow and unparks into the freed slot", () => {
    const h = settled(["a", "b"], { cap: 1 });
    expect(h.world.region).toEqual([HOST, paneOf("a")]);
    expect(h.world.parked).toEqual([paneOf("b")]);
    const record = h.step({ type: "closed", key: "a" });
    expect(kinds(record.applied)).toEqual(["unpark", "geometry"]);
    expect(record.applied[0]).toEqual({
      kind: "unpark",
      paneId: paneOf("b"),
      anchorPaneId: HOST,
      direction: "right",
    });
    expect(h.world.region).toEqual([HOST, paneOf("b")]);
  });

  it("reorders with swaps when the user swaps visible agents", () => {
    const h = settled(["a", "b"]);
    const record = h.step({ type: "userSwap", a: "a", b: "b" });
    expect(record.applied[0]).toEqual({
      kind: "swap",
      a: paneOf("a"),
      b: paneOf("b"),
    });
    expect(h.world.region).toEqual([HOST, paneOf("b"), paneOf("a")]);
    expect(h.replan().ops).toEqual([]);
  });

  it("substitutes park and unpark when swap is unavailable", () => {
    const h = settled(["a", "b"], {}, { ...FULL_CAPS, swap: false });
    const record = h.step({ type: "userSwap", a: "a", b: "b" });
    expect(kinds(record.applied)).toEqual([
      "park",
      "park",
      "unpark",
      "unpark",
      "geometry",
    ]);
    expect(h.world.region).toEqual([HOST, paneOf("b"), paneOf("a")]);
  });

  it("degrades when neither swap nor park and unpark exist", () => {
    const caps = { ...FULL_CAPS, swap: false, unpark: false };
    const h = settled(["a", "b"], {}, caps);
    const record = h.step({ type: "userSwap", a: "a", b: "b" });
    expect(record.plan.degradations).toContain("no-swap");
    expect(record.applied.some((op) => op.kind === "swap")).toBe(false);
  });

  it("uses resize without applyGeometry and native hints when configured", () => {
    const resize = settled(["a"], {}, { ...FULL_CAPS, applyGeometry: false });
    expect(
      resize.world.cells.find((c) => c.paneId === paneOf("a")),
    ).toMatchObject({
      cols: 96,
      rows: 60,
    });
    expect(resize.replan().ops).toEqual([]);
    const native = settled(
      ["a"],
      { backend: "tmux" },
      {
        ...FULL_CAPS,
        applyGeometry: false,
      },
    );
    const record = native.step({ type: "tick" });
    expect(record.applied).toEqual([]);
    expect(native.last?.native).toBe("main-vertical");
  });

  it("reports missing geometry support", () => {
    const caps = { ...FULL_CAPS, applyGeometry: false, resize: false };
    const h = settled(["a"], {}, caps);
    expect(h.replan().degradations).toEqual(["no-geometry"]);
  });

  it("lets explicit restores and parks pass the engaged guard", () => {
    const restore = settled(["a"]);
    restore.step({ type: "engagedChanged", paneId: paneOf("a") });
    const explicit = restore.step({ type: "userRestore" });
    expect(explicit.applied.map((op) => op.kind)).toEqual(["park", "restore"]);
    const user = settled(["a"]);
    user.step({ type: "engagedChanged", paneId: paneOf("a") });
    const record = user.step({ type: "userPark", key: "a" });
    expect(record.applied[0]).toEqual({ kind: "park", paneId: paneOf("a") });
  });

  it("defers an automatic restore park of the engaged pane", () => {
    const h = settled(["a"]);
    h.step({ type: "engagedChanged", paneId: paneOf("a") });
    const desired = desiredOf(h);
    const restoring: DesiredLayout = {
      ...desired,
      mode: "restoring",
      slots: [],
      parked: [
        { key: "a", kind: "standalone", paneId: paneOf("a"), cause: "auto" },
      ],
      allowOrder: false,
      allowGeometry: false,
      restore: true,
    };
    const result = plan(
      restoring,
      observe(h.world, FULL_CAPS),
      FULL_CAPS,
      h.last,
      [],
    );
    expect(result.ops).toEqual([]);
    expect(result.degradations).toEqual(["engaged", "restore-blocked"]);
  });

  it("blocks operations on an outstanding reservation's anchor", () => {
    const h = settled(["a"]);
    h.step({
      type: "spawned",
      agent: {
        key: "b",
        kind: "standalone",
        activity: "running",
        visibility: "auto",
      },
    });
    const result = h.replan();
    expect(result.ops).toEqual([]);
    expect(result.degradations).toContain("reservation-pending");
  });

  it("blocks operations on the focused pane during a focused split", () => {
    const caps = { ...FULL_CAPS, placement: "focused" as const };
    const h = settled([], {}, caps);
    const spawn = h.step({
      type: "spawned",
      agent: {
        key: "c",
        kind: "standalone",
        activity: "running",
        visibility: "auto",
      },
    });
    expect(spawn.desired.reservations[0]?.placement.kind).toBe("split-focused");
    const userParked = {
      key: "x",
      kind: "standalone" as const,
      paneId: "%x",
      cause: "user" as const,
    };
    const waiting = { key: "y", kind: "standalone" as const, paneId: "%y" };
    const desired: DesiredLayout = {
      ...desiredOf(h),
      slots: [waiting],
      parked: [userParked],
    };
    const observation: Observation = {
      ...observe(h.world, caps),
      region: [HOST, "%x"],
      parked: ["%y"],
      engagedPaneId: "%x",
    };
    const result = plan(desired, observation, caps, undefined, []);
    expect(result.ops).toEqual([]);
    expect(result.degradations).toContain("reservation-pending");
  });

  it("stops at the operation limit", () => {
    const h = settled(["a"]);
    const desired = desiredOf(h);
    const many = Array.from({ length: 40 }, (_, index) => ({
      key: `k${index}`,
      kind: "standalone" as const,
      paneId: `%k${index}`,
      cause: "auto" as const,
    }));
    const observation: Observation = {
      ...observe(h.world, FULL_CAPS),
      region: [HOST, ...many.map((agent) => agent.paneId)],
    };
    const result = plan(
      { ...desired, slots: [], parked: many },
      observation,
      FULL_CAPS,
      undefined,
      [],
    );
    expect(result.ops).toHaveLength(MAX_OPS_PER_PLAN);
    expect(result.degradations).toContain("op-limit");
  });
});

describe("plan: explicit requests and restore", () => {
  it("focuses only for explicit follow-focus promotions, once", () => {
    const h = settled(["a", "b"], { cap: 1, focus: "follow" });
    expect(h.world.activePane).toBe(HOST);
    const record = h.step({ type: "userPromote", key: "b" });
    expect(record.applied.at(-1)).toEqual({
      kind: "focus",
      paneId: paneOf("b"),
    });
    expect(h.replan().ops).toEqual([]);
    const noFocus = settled(
      ["a", "b"],
      { cap: 1, focus: "follow" },
      {
        ...FULL_CAPS,
        focus: false,
      },
    );
    const degraded = noFocus.step({ type: "userPromote", key: "b" });
    expect(degraded.plan.degradations).toContain("no-focus");
  });

  it("ends a restore that a user's own pane blocks instead of retrying it", () => {
    const h = settled(["a"]);
    h.world.region.push("%user");
    h.world.cells.push({ paneId: "%user", x: 0, y: 0, cols: 1, rows: 1 });
    expect(h.step({ type: "tick" }).state.mode).toBe("manual");
    const restore = h.step({ type: "userRestore" });
    expect(restore.plan.drift).toEqual([
      { kind: "unknown-pane", paneId: "%user" },
    ]);
    expect(restore.applied).toEqual([]);
    expect(h.state.mode).toBe("idle");
    expect(h.desired?.notices).toEqual([{ code: "restore-skipped-manual" }]);
    expect(h.world.region).toContain("%user");
    expect(h.step({ type: "tick" }, 10_000).applied).toEqual([]);
    expect(h.state.mode).toBe("idle");
  });

  it("holds membership and geometry while the window is zoomed", () => {
    const h = settled(["a", "b"], { cap: 1, focus: "follow" });
    h.world.zoomed = true;
    if (h.last !== undefined) h.last = { ...h.last, zoomed: true };
    const record = h.step({ type: "userPromote", key: "b" });
    expect(record.plan.degradations).toEqual(["zoomed"]);
    expect(record.applied).toEqual([]);
    h.world.zoomed = false;
    const after = h.step({ type: "tick" });
    expect(after.plan.drift).toEqual([]);
    expect(after.applied.map((op) => op.kind)).toEqual([
      "park",
      "unpark",
      "geometry",
      "focus",
    ]);
  });

  it("parks managed panes before restoring, then stops", () => {
    const h = settled(["a"], { restore: "on-close" });
    const record = h.step({ type: "userRestore" });
    expect(kinds(record.applied)).toEqual(["park", "restore"]);
    expect(h.replan().ops).toEqual([]);
    const none = settled(["a"], {}, { ...FULL_CAPS, restore: "none" });
    expect(none.step({ type: "userRestore" }).plan.degradations).toEqual([
      "no-restore",
    ]);
    const blocked = settled(["a"], {}, { ...FULL_CAPS, park: false });
    expect(blocked.step({ type: "userRestore" }).plan.degradations).toEqual([
      "no-park",
      "restore-blocked",
    ]);
  });
});

describe("drift detection", () => {
  function baseline(): {
    h: LayoutHarness;
    desired: DesiredLayout;
    last: AppliedLayout;
    obs: Observation;
  } {
    const h = settled(["a", "b", "c"], { cap: 2 });
    if (h.last === undefined) throw new Error("no applied layout");
    return {
      h,
      desired: desiredOf(h),
      last: h.last,
      obs: observe(h.world, FULL_CAPS),
    };
  }

  it("flags unknown panes, host moves, and user zoom as structural", () => {
    const { desired, last, obs } = baseline();
    const unknown = { ...obs, region: [...obs.region, "%user"] };
    expect(detectDrift(desired, unknown, last, [])).toEqual([
      { kind: "unknown-pane", paneId: "%user" },
    ]);
    const moved = { ...obs, region: [paneOf("a"), HOST, paneOf("b")] };
    expect(detectDrift(desired, moved, last, [])).toContainEqual({
      kind: "host-moved",
    });
    expect(detectDrift(desired, { ...obs, zoomed: true }, last, [])).toEqual([
      { kind: "user-zoom" },
    ]);
    expect(
      driftEvents([{ kind: "geometry" }, { kind: "user-zoom" }], desired),
    ).toEqual([{ type: "observedDrift", drift: "structural" }]);
  });

  it("exempts one new pane per outstanding split reservation", () => {
    const { desired, last, obs } = baseline();
    const split = {
      key: "x",
      placement: {
        kind: "split" as const,
        anchorPaneId: HOST,
        direction: "right" as const,
      },
    };
    const pending = { ...desired, reservations: [split] };
    const one = { ...obs, region: [...obs.region, "%new"] };
    expect(detectDrift(pending, one, last, [])).toEqual([]);
    const two = { ...obs, region: [...obs.region, "%new", "%user"] };
    expect(detectDrift(pending, two, last, [])).toEqual([
      { kind: "unknown-pane", paneId: "%user" },
    ]);
    const hidden = {
      ...desired,
      reservations: [{ key: "x", placement: { kind: "hidden" as const } }],
    };
    expect(detectDrift(hidden, one, last, [])).toEqual([
      { kind: "unknown-pane", paneId: "%new" },
    ]);
  });

  it("keeps exempted panes out of the record until they bind or are adopted", () => {
    const { desired, last, obs } = baseline();
    const split = {
      key: "x",
      placement: {
        kind: "split" as const,
        anchorPaneId: HOST,
        direction: "right" as const,
      },
    };
    const pending = { ...desired, reservations: [split] };
    const fresh: Observation = {
      ...obs,
      region: [...obs.region, "%new"],
      cells: [
        ...(obs.cells ?? []),
        { paneId: "%new", x: 0, y: 0, cols: 1, rows: 1 },
      ],
    };
    const recorded = recordApplied(fresh, [], pending, last);
    expect(recorded.region).not.toContain("%new");
    expect(recorded.cells?.map((cell) => cell.paneId)).not.toContain("%new");
    const unbound = { ...desired, reservations: [] };
    expect(detectDrift(unbound, fresh, recorded, [])).toEqual([
      { kind: "unknown-pane", paneId: "%new" },
    ]);
    const adopted = recordApplied(fresh, [], pending, last, {
      adoptUnknown: true,
    });
    expect(adopted.region).toContain("%new");
  });

  it("maps user moves to user park and promote events", () => {
    const { desired, last, obs } = baseline();
    const out = {
      ...obs,
      region: [HOST, paneOf("a")],
      elsewhere: [paneOf("b")],
    };
    const outDrift = detectDrift(desired, out, last, []);
    expect(outDrift).toEqual([{ kind: "moved-out", paneId: paneOf("b") }]);
    expect(driftEvents(outDrift, desired)).toEqual([
      { type: "paneMovedByUser", key: "b", direction: "out" },
    ]);
    const into = {
      ...obs,
      region: [...obs.region, paneOf("c")],
      parked: [],
    };
    const inDrift = detectDrift(desired, into, last, []);
    expect(inDrift).toEqual([{ kind: "moved-in", paneId: paneOf("c") }]);
    expect(driftEvents(inDrift, desired)).toEqual([
      { type: "paneMovedByUser", key: "c", direction: "in" },
    ]);
  });

  it("flags user resizes and reorders as geometry drift", () => {
    const { desired, last, obs } = baseline();
    const cells = (obs.cells ?? []).map((cell) =>
      cell.paneId === HOST ? { ...cell, cols: cell.cols - 30 } : cell,
    );
    expect(detectDrift(desired, { ...obs, cells }, last, [])).toEqual([
      { kind: "geometry" },
    ]);
    const reordered = { ...obs, region: [HOST, paneOf("b"), paneOf("a")] };
    expect(detectDrift(desired, reordered, last, [])).toEqual([
      { kind: "geometry" },
    ]);
  });

  it("credits unzooming an engine zoom instead of reporting geometry drift", () => {
    const { desired, last, obs } = baseline();
    const zoomedLast = {
      ...last,
      zoomed: true,
      cells: [{ paneId: paneOf("a"), x: 0, y: 0, ...obs.hostSize }],
    };
    expect(detectDrift(desired, obs, zoomedLast, [])).toEqual([]);
  });

  it("detects a four-row user drag in a small window", () => {
    const h = new LayoutHarness(config(), FULL_CAPS, { cols: 80, rows: 24 });
    h.launch("a");
    h.launch("b");
    expect(h.world.cells).toEqual([
      { paneId: HOST, x: 0, y: 0, cols: 48, rows: 24 },
      { paneId: paneOf("a"), x: 48, y: 0, cols: 32, rows: 12 },
      { paneId: paneOf("b"), x: 48, y: 12, cols: 32, rows: 12 },
    ]);
    h.world.cells = h.world.cells.map((cell) =>
      cell.paneId === paneOf("a")
        ? { ...cell, rows: 16 }
        : cell.paneId === paneOf("b")
          ? { ...cell, y: 16, rows: 8 }
          : cell,
    );
    const record = h.step({ type: "tick" });
    expect(record.plan.drift).toEqual([{ kind: "geometry" }]);
    expect(h.state.mode).toBe("manual-geometry");
  });

  it("tolerates one cell of rounding at the same window size", () => {
    const { desired, last, obs } = baseline();
    const nudged = (obs.cells ?? []).map((cell) =>
      cell.paneId === HOST ? { ...cell, cols: cell.cols - 1 } : cell,
    );
    expect(detectDrift(desired, { ...obs, cells: nudged }, last, [])).toEqual(
      [],
    );
  });

  it("skips geometry comparison when the window is too small for agents", () => {
    const { desired, last, obs } = baseline();
    const tiny: Observation = {
      ...obs,
      hostSize: { cols: 30, rows: 6 },
      cells: (obs.cells ?? []).map((cell) => ({ ...cell, x: 0, cols: 3 })),
    };
    expect(detectDrift(desired, tiny, last, [])).toEqual([]);
  });

  it("renormalizes proportions when the host window resizes", () => {
    const { desired, last, obs } = baseline();
    const scale = (value: number): number => Math.round(value * 1.5);
    const resized: Observation = {
      ...obs,
      hostSize: { cols: scale(obs.hostSize.cols), rows: obs.hostSize.rows },
      cells: (obs.cells ?? []).map((cell) => ({
        ...cell,
        x: scale(cell.x),
        cols: scale(cell.cols),
      })),
    };
    expect(detectDrift(desired, resized, last, [])).toEqual([]);
  });

  it("credits engine-attempted operations instead of the user", () => {
    const { h, desired, last } = baseline();
    const ops: LayoutOp[] = [
      { kind: "park", paneId: paneOf("b") },
      {
        kind: "unpark",
        paneId: paneOf("c"),
        anchorPaneId: HOST,
        direction: "right",
      },
      { kind: "swap", a: paneOf("c"), b: paneOf("a") },
    ];
    for (const op of ops) applyOp(h.world, op);
    const after = observe(h.world, FULL_CAPS);
    const journal = ops.map((op) => ({ op, outcome: "failed" as const }));
    expect(detectDrift(desired, after, last, journal)).toEqual([]);
    expect(detectDrift(desired, after, last, []).length).toBeGreaterThan(0);
  });

  it("does not credit journal entries that were never attempted", () => {
    const { h, desired, last } = baseline();
    applyOp(h.world, { kind: "swap", a: paneOf("a"), b: paneOf("b") });
    const after = observe(h.world, FULL_CAPS);
    const swap: LayoutOp = { kind: "swap", a: paneOf("a"), b: paneOf("b") };
    expect(
      detectDrift(desired, after, last, [{ op: swap, outcome: "pending" }]),
    ).toEqual([{ kind: "geometry" }]);
    expect(
      detectDrift(desired, after, last, [{ op: swap, outcome: "failed" }]),
    ).toEqual([]);
    const park: LayoutOp = { kind: "park", paneId: paneOf("b") };
    h.world.region = h.world.region.filter((pane) => pane !== paneOf("b"));
    h.world.elsewhere.push(paneOf("b"));
    const moved = observe(h.world, FULL_CAPS);
    expect(
      detectDrift(desired, moved, last, [{ op: park, outcome: "pending" }]),
    ).toContainEqual({ kind: "moved-out", paneId: paneOf("b") });
  });

  it("records explicit request markers and restored state", () => {
    const h = settled(["a"]);
    const desired = {
      ...desiredOf(h),
      focus: { paneId: paneOf("a"), seq: 4 },
      zoom: { paneId: paneOf("a"), seq: 5 },
      restore: true,
    };
    const ops: LayoutOp[] = [
      { kind: "zoom", paneId: paneOf("a"), on: true },
      { kind: "focus", paneId: paneOf("a") },
      { kind: "restore" },
    ];
    const obs = observe(h.world, NO_LAYOUT_CAPABILITIES);
    const applied = recordApplied(obs, ops, desired, undefined);
    expect(applied).toMatchObject({ focusSeq: 4, zoomSeq: 5, restored: true });
    expect(applied.cells).toBeUndefined();
    const resized = recordApplied(
      obs,
      [{ kind: "resize", paneId: paneOf("a"), cols: 10, rows: 5 }],
      desired,
      applied,
    );
    expect(resized.cells).toEqual([
      { paneId: paneOf("a"), x: 0, y: 0, cols: 10, rows: 5 },
    ]);
  });
});
