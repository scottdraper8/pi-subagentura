import fc from "fast-check";
import { describe, expect, it } from "vitest";
import type {
  DesiredLayout,
  LayoutCapabilities,
  LayoutConfig,
  LayoutEvent,
  LayoutOp,
} from "../../src/layout-core";
import {
  MAX_OPS_PER_PLAN,
  detectDrift,
  plan,
  type JournalEntry,
} from "../../src/layout-reconciler";
import {
  HOST,
  HOST_SIZE,
  LayoutHarness,
  applyOp,
  observe,
  type StepRecord,
  type World,
} from "../helpers/layout-sim";
import {
  AGENT_KEYS,
  capsArb,
  configArb,
  eventArb,
  stepsArb,
} from "./layout-arbitraries";
import { propertyParameters } from "./property-options";

type Steps = readonly (readonly [LayoutEvent, number])[];

function drive(
  config: LayoutConfig,
  caps: LayoutCapabilities,
  steps: Steps,
  separators = false,
): { harness: LayoutHarness; records: StepRecord[] } {
  const harness = new LayoutHarness(config, caps, HOST_SIZE, separators);
  const records = steps.map(([event, advance]) => harness.step(event, advance));
  return { harness, records };
}

function allowed(op: LayoutOp, caps: LayoutCapabilities): boolean {
  switch (op.kind) {
    case "park":
      return caps.park;
    case "unpark":
      return caps.unpark;
    case "swap":
      return caps.swap;
    case "resize":
      return caps.resize;
    case "geometry":
      return caps.applyGeometry;
    case "native":
      return caps.nativeLayouts.includes(op.name);
    case "zoom":
      return caps.zoom;
    case "focus":
      return caps.focus;
    case "restore":
      return caps.restore !== "none";
  }
}

function touchedPanes(op: LayoutOp): string[] {
  switch (op.kind) {
    case "park":
    case "resize":
    case "zoom":
    case "focus":
      return [op.paneId];
    case "unpark":
      return [op.paneId, op.anchorPaneId];
    case "swap":
      return [op.a, op.b];
    case "geometry":
      return op.cells.map((cell) => cell.paneId);
    case "native":
    case "restore":
      return [];
  }
}

function managed(desired: DesiredLayout): Set<string> {
  return new Set(
    [...desired.slots, ...desired.parked].flatMap((agent) =>
      agent.paneId === undefined ? [] : [agent.paneId],
    ),
  );
}

const geometryKinds = new Set(["geometry", "resize", "native"]);
const scenario = fc.tuple(configArb, capsArb, stepsArb);

describe("layout reconciler properties", () => {
  it("emits only negotiated operations on managed panes, bounded per plan", () => {
    fc.assert(
      fc.property(scenario, ([config, caps, steps]) => {
        for (const { desired, plan: result } of drive(config, caps, steps)
          .records) {
          expect(result.ops.length).toBeLessThanOrEqual(MAX_OPS_PER_PLAN);
          if (caps.observe === "none" || !caps.focusNeutral) {
            expect(result.ops).toEqual([]);
          }
          const panes = managed(desired);
          for (const op of result.ops) {
            expect(allowed(op, caps)).toBe(true);
            for (const paneId of touchedPanes(op)) {
              expect(paneId === HOST || panes.has(paneId)).toBe(true);
            }
            if (op.kind === "swap") {
              expect([op.a, op.b]).not.toContain(HOST);
            }
          }
        }
      }),
      propertyParameters(),
    );
  });

  it("never mistakes its own operations for drift and replans to nothing", () => {
    fc.assert(
      fc.property(scenario, ([config, caps, steps]) => {
        const { harness, records } = drive(config, caps, steps);
        for (const record of records) {
          expect(record.plan.drift).toEqual([]);
        }
        const last = records.at(-1);
        if (last === undefined || last.plan.degradations.includes("op-limit")) {
          return;
        }
        expect(harness.replan()).toEqual({ ...last.plan, ops: [] });
      }),
      propertyParameters(),
    );
  });

  it("converges when the multiplexer draws separators between panes", () => {
    fc.assert(
      fc.property(scenario, ([config, caps, steps]) => {
        // Separator rounding is only meaningful on usable window sizes.
        const usable = steps.map(([event, advance]) =>
          event.type === "hostResized"
            ? ([
                {
                  ...event,
                  size: {
                    cols: Math.max(20, event.size.cols),
                    rows: Math.max(5, event.size.rows),
                  },
                },
                advance,
              ] as const)
            : ([event, advance] as const),
        );
        const { harness, records } = drive(config, caps, usable, true);
        for (const record of records) {
          expect(record.plan.drift).toEqual([]);
          if (record.plan.degradations.includes("op-limit")) continue;
          const again = harness.replan();
          expect(again.drift).toEqual([]);
          expect(again.ops.filter((op) => geometryKinds.has(op.kind))).toEqual(
            [],
          );
        }
        for (let round = 0; round < 3; round += 1) {
          const settled = harness.step({ type: "tick" }, 61_000);
          if (round > 0) expect(settled.applied).toEqual([]);
        }
      }),
      propertyParameters(),
    );
  });

  it("emits no geometry after drift until resume or the episode ends", () => {
    fc.assert(
      fc.property(scenario, ([config, caps, steps]) => {
        let frozen = false;
        for (const { event, state, applied } of drive(config, caps, steps)
          .records) {
          if (event.type === "observedDrift" && state.mode !== "idle") {
            frozen = state.mode !== "active";
          }
          // Restoring or idle ends the episode; later work starts a new one.
          const ended = state.mode === "idle" || state.mode === "restoring";
          if (event.type === "resume" || ended) frozen = false;
          if (frozen && state.mode !== "suspended") {
            expect(applied.filter((op) => geometryKinds.has(op.kind))).toEqual(
              [],
            );
          }
        }
      }),
      propertyParameters(),
    );
  });

  it("never moves focus without an explicit user command", () => {
    fc.assert(
      fc.property(scenario, ([config, caps, steps]) => {
        let explicit = 0;
        let focusOps = 0;
        for (const record of drive(config, caps, steps).records) {
          const { event, applied } = record;
          if (event.type === "userPromote" || event.type === "userPin") {
            explicit += 1;
          }
          const moves = applied.filter(
            (op) => op.kind === "focus" || op.kind === "zoom",
          );
          focusOps += moves.length;
          expect(focusOps).toBeLessThanOrEqual(explicit);
          if (record.activeAfter !== record.activeBefore) {
            expect(moves.length).toBeGreaterThan(0);
          }
        }
      }),
      propertyParameters(),
    );
  });

  it("settles to no operations once events stop", () => {
    fc.assert(
      fc.property(scenario, ([config, caps, steps]) => {
        const { harness } = drive(config, caps, steps);
        const tail: number[] = [];
        for (let round = 0; round < 40; round += 1) {
          const wake = harness.desired?.wakeAt;
          const advance =
            wake === undefined ? 1_000 : Math.max(1, wake - harness.now);
          const record = harness.step({ type: "tick" }, advance);
          tail.push(record.applied.length);
        }
        expect(tail.slice(-10)).toEqual(new Array(10).fill(0));
      }),
      propertyParameters(),
    );
  });

  it("reaches restore after every agent closes", () => {
    fc.assert(
      fc.property(scenario, ([config, caps, steps]) => {
        const { harness } = drive(config, caps, steps);
        harness.step({ type: "resume" });
        const episode =
          harness.state.mode === "active" &&
          harness.state.agents.some((agent) => agent.kind !== "descendant");
        for (const key of AGENT_KEYS) harness.step({ type: "closed", key });
        const restore = harness.state.overrides.restore ?? config.restore;
        if (episode) {
          expect(harness.state.mode).toBe(
            restore === "never" ? "idle" : "restoring",
          );
        }
        if (harness.state.mode !== "restoring") return;
        expect(harness.desired?.restore).toBe(true);
        const capable =
          caps.observe !== "none" &&
          caps.focusNeutral &&
          caps.restore !== "none";
        expect(harness.last?.restored === true).toBe(capable);
        harness.step({ type: "restoreCompleted" });
        expect(harness.state.mode).toBe("idle");
      }),
      propertyParameters(),
    );
  });

  it("credits partially applied batches to the engine, never the user", () => {
    const failure = fc.record({
      at: fc.nat(),
      effect: fc.constantFrom("none", "full", "stray"),
    });
    fc.assert(
      fc.property(
        scenario,
        eventArb,
        failure,
        ([config, caps, steps], next, fail) => {
          const { harness } = drive(config, caps, steps);
          const desired = harness.reduceOnly(next);
          const before = observe(harness.world, caps);
          const batch = plan(desired, before, caps, harness.last, []);
          if (batch.ops.length === 0 || batch.drift.length > 0) return;
          const failed = fail.at % batch.ops.length;
          const world: World = structuredClone(harness.world);
          batch.ops.slice(0, failed).forEach((op) => applyOp(world, op));
          const failedOp = batch.ops[failed];
          if (failedOp !== undefined)
            partialEffect(world, failedOp, fail.effect);
          const journal: JournalEntry[] = batch.ops.map((op, index) => ({
            op,
            outcome:
              index < failed
                ? "applied"
                : index === failed
                  ? "failed"
                  : "pending",
          }));
          const after = observe(world, caps);
          if (harness.last === undefined) return;
          expect(detectDrift(desired, after, harness.last, journal)).toEqual(
            [],
          );
        },
      ),
      propertyParameters(),
    );
  });
});

function partialEffect(world: World, op: LayoutOp, effect: string): void {
  if (effect === "full") applyOp(world, op);
  if (effect === "stray" && (op.kind === "park" || op.kind === "unpark")) {
    // A move that lost its target leaves the pane in some other window.
    world.region = world.region.filter((pane) => pane !== op.paneId);
    world.parked = world.parked.filter((pane) => pane !== op.paneId);
    world.cells = world.cells.filter((cell) => cell.paneId !== op.paneId);
    world.elsewhere.push(op.paneId);
  }
}
