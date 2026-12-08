import fc from "fast-check";
import { describe, expect, it } from "vitest";
import type { LayoutEvent, LayoutOp, PaneCell } from "../../src/layout-core";
import {
  HOST,
  LayoutHarness,
  applyUserAction,
  type StepRecord,
  type UserAction,
  type UserEffect,
} from "../helpers/layout-sim";
import { capsArb, configArb, stepsArb } from "./layout-arbitraries";
import { propertyParameters } from "./property-options";

const userActionArb: fc.Arbitrary<UserAction> = fc.oneof(
  fc.nat().map((at): UserAction => ({ kind: "split", at })),
  fc
    .tuple(fc.nat(), fc.nat())
    .map(([a, b]): UserAction => ({ kind: "swap", a, b })),
  fc.nat().map((at): UserAction => ({ kind: "zoom", at })),
  fc.constant<UserAction>({ kind: "unzoom" }),
  fc.nat().map((at): UserAction => ({ kind: "dragOut", at })),
  fc.nat().map((at): UserAction => ({ kind: "dragIn", at })),
);

type Item =
  | { readonly engine: readonly [LayoutEvent, number] }
  | { readonly user: UserAction };

const itemsArb: fc.Arbitrary<Item[]> = fc
  .tuple(
    stepsArb,
    fc.array(fc.tuple(fc.nat(), userActionArb), { maxLength: 8 }),
  )
  .map(([steps, actions]) => {
    const items: Item[] = steps.map((engine) => ({ engine }));
    for (const [at, user] of actions) {
      items.splice(at % (items.length + 1), 0, { user });
    }
    return items;
  });

function touched(op: LayoutOp): string[] {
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

function foreignCells(h: LayoutHarness): PaneCell[] {
  return h.world.cells
    .filter((cell) => h.world.foreign.includes(cell.paneId))
    .map((cell) => ({ ...cell }))
    .sort((a, b) => (a.paneId < b.paneId ? -1 : 1));
}

function hostRank(
  region: readonly string[],
  common: ReadonlySet<string>,
): number {
  return region.filter((pane) => common.has(pane)).indexOf(HOST);
}

/** Run one engine step and check the engine left the user's panes alone. */
function checkedStep(
  h: LayoutHarness,
  event: LayoutEvent,
  advance: number,
): StepRecord {
  const cellsBefore = foreignCells(h);
  const regionBefore = [...h.world.region];
  const record = h.step(event, advance);
  for (const op of record.applied) {
    for (const paneId of touched(op)) {
      expect(h.world.foreign).not.toContain(paneId);
    }
  }
  const after = h.world.region;
  const foreign = (region: readonly string[]): string[] =>
    region.filter((pane) => h.world.foreign.includes(pane));
  expect(foreign(after)).toEqual(foreign(regionBefore));
  if (event.type !== "hostResized") {
    expect(foreignCells(h)).toEqual(cellsBefore);
  }
  const common = new Set(regionBefore.filter((pane) => after.includes(pane)));
  expect(hostRank(after, common)).toBe(hostRank(regionBefore, common));
  return record;
}

function undoes(op: LayoutOp, effect: UserEffect): boolean {
  switch (effect.kind) {
    case "none":
      return false;
    case "arranged":
      return ["swap", "geometry", "resize", "native"].includes(op.kind);
    case "movedOut":
      return op.kind === "unpark" && op.paneId === effect.paneId;
    case "movedIn":
      return op.kind === "park" && op.paneId === effect.paneId;
  }
}

const ARRANGING_OPS = new Set(["swap", "geometry", "native", "resize"]);

/**
 * Tracks whether a detected user arrangement is still in force. It ends only
 * on an explicit resume or restore, or when the episode ends: restoring, or
 * idle with none of our panes left in the region. This is judged from the
 * simulated multiplexer, not from the engine's own markers.
 */
class ArrangementFreeze {
  active = false;

  observe(h: LayoutHarness, record: StepRecord): void {
    const { event, state } = record;
    const ours = new Set(
      state.agents.flatMap((agent) =>
        agent.kind !== "descendant" && agent.paneId !== undefined
          ? [agent.paneId]
          : [],
      ),
    );
    const vacated = !h.world.region.some((paneId) => ours.has(paneId));
    const ended =
      state.mode === "restoring" || (state.mode === "idle" && vacated);
    if (event.type === "resume" || event.type === "userRestore" || ended) {
      this.active = false;
    }
    if (this.active) {
      expect(record.applied.filter((op) => ARRANGING_OPS.has(op.kind))).toEqual(
        [],
      );
    }
  }

  arranged(record: StepRecord, h: LayoutHarness): void {
    const mode = h.state.mode;
    if (
      record.plan.drift.length > 0 ||
      mode === "manual" ||
      mode === "manual-geometry"
    ) {
      this.active = true;
    }
  }
}

describe("layout properties under user actions", () => {
  it("adopts user changes and never undoes them or touches the user's panes", () => {
    fc.assert(
      fc.property(configArb, capsArb, itemsArb, (config, caps, items) => {
        const h = new LayoutHarness(config, caps);
        const freeze = new ArrangementFreeze();
        for (const item of items) {
          if ("engine" in item) {
            freeze.observe(h, checkedStep(h, item.engine[0], item.engine[1]));
            continue;
          }
          const managed = h.state.agents.flatMap((agent) =>
            agent.kind !== "descendant" && agent.paneId !== undefined
              ? [agent.paneId]
              : [],
          );
          const effect = applyUserAction(h.world, item.user, managed);
          const follow: LayoutEvent[] = [
            { type: "zoomChanged", zoomed: h.world.zoomed },
            { type: "tick" },
            { type: "tick" },
          ];
          for (const event of follow) {
            const record = checkedStep(h, event, 10);
            freeze.observe(h, record);
            if (effect.kind === "arranged") freeze.arranged(record, h);
            expect(record.applied.filter((op) => undoes(op, effect))).toEqual(
              [],
            );
          }
        }
      }),
      propertyParameters(),
    );
  });

  it("keeps a structural user arrangement through idle and new work", () => {
    const structural = fc.constantFrom<readonly UserAction[]>(
      [{ kind: "swap", a: 0, b: 1 }],
      [{ kind: "zoom", at: 1 }, { kind: "unzoom" }],
    );
    fc.assert(
      fc.property(
        configArb,
        capsArb,
        fc.integer({ min: 1, max: 4 }),
        structural,
        fc.constantFrom(0, 5_000, 61_000),
        (config, caps, count, actions, pause) => {
          const h = new LayoutHarness({ ...config, restore: "on-idle" }, caps);
          const keys = ["a", "b", "c", "d"].slice(0, count);
          for (const key of keys) h.launch(key);
          h.step({ type: "tick" }, 6_000);
          const freeze = new ArrangementFreeze();
          for (const action of actions) {
            const managed = h.state.agents.flatMap((agent) =>
              agent.paneId === undefined ? [] : [agent.paneId],
            );
            const effect = applyUserAction(h.world, action, managed);
            for (const event of [
              { type: "zoomChanged", zoomed: h.world.zoomed },
              { type: "tick" },
            ] as const) {
              const record = checkedStep(h, event, 10);
              freeze.observe(h, record);
              if (effect.kind === "arranged") freeze.arranged(record, h);
            }
          }
          const later: LayoutEvent[] = [
            ...keys.map((key): LayoutEvent => ({
              type: "statusChanged",
              key,
              activity: "idle",
            })),
            { type: "tick" },
            { type: "workEnded" },
            ...keys.map((key): LayoutEvent => ({
              type: "statusChanged",
              key,
              activity: "running",
            })),
            { type: "tick" },
            { type: "tick" },
          ];
          for (const event of later) {
            const advance = event.type === "workEnded" ? 61_000 : pause;
            freeze.observe(h, checkedStep(h, event, advance));
          }
        },
      ),
      propertyParameters(),
    );
  });
});
