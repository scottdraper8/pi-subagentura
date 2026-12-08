import fc from "fast-check";
import { describe, expect, it } from "vitest";
import type { LayoutOp } from "../../src/layout-core";
import { BUILTIN_PRESETS } from "../../src/layout-presets";
import { TmuxLayoutAdapter } from "../../src/layout-adapters/tmux";
import {
  cellsToSubtree,
  layoutConsistent,
  layoutPanes,
  normalizeCells,
  parseLayout,
  serializeLayout,
  splitPane,
  type LayoutNode,
} from "../../src/layout-adapters/tmux-layout";
import { FakeTmux } from "../helpers/fake-layout-mux";
import { config } from "../helpers/layout-sim";
import { TmuxLayoutHarness } from "../helpers/tmux-layout-harness";
import { propertyParameters } from "./property-options";

interface SplitStep {
  readonly target: number;
  readonly row: boolean;
  readonly before: boolean;
}

const splitStepArb = fc.record({
  target: fc.nat({ max: 20 }),
  row: fc.boolean(),
  before: fc.boolean(),
});

/** Grow a layout with tmux's own split rules; panes are `%0`, `%1`, ... */
function grow(steps: readonly SplitStep[], w: number, h: number): LayoutNode {
  let root: LayoutNode = { kind: "pane", paneId: "%0", x: 0, y: 0, w, h };
  let next = 1;
  for (const step of steps) {
    const panes = layoutPanes(root);
    const target = panes[step.target % panes.length]!.paneId;
    const grown = splitPane(root, {
      target,
      paneId: `%${next}`,
      kind: step.row ? "row" : "column",
      before: step.before,
    });
    if (grown === undefined) continue;
    root = grown;
    next += 1;
  }
  return root;
}

/** Run a setup split; tiny generated windows may have no room left. */
function trySplit(fake: FakeTmux, args: readonly string[]): string | undefined {
  try {
    return fake
      .exec(["split-window", "-d", ...args, "-P", "-F", "#{pane_id}"])
      .trim();
  } catch {
    // "pane too small": the generated arrangement is simply smaller.
    return undefined;
  }
}

/** Each unmanaged pane's serialized entry, in window order. */
function outside(fake: FakeTmux, region: ReadonlySet<string>): string[] {
  return layoutPanes(fake.paneWindow("%0").root)
    .filter((pane) => !region.has(pane.paneId))
    .map((pane) => serializeLayout(pane).slice(5));
}

describe("tmux layout model properties", () => {
  it("round-trips any tmux-grown layout through its checksummed string", () => {
    fc.assert(
      fc.property(fc.array(splitStepArb, { maxLength: 12 }), (steps) => {
        const root = grow(steps, 200, 60);
        expect(layoutConsistent(root)).toBe(true);
        const text = serializeLayout(root);
        expect(serializeLayout(parseLayout(text).root)).toBe(text);
      }),
      propertyParameters(),
    );
  });

  it("rebuilds any tmux-grown layout from its normalized cells", () => {
    fc.assert(
      fc.property(fc.array(splitStepArb, { maxLength: 12 }), (steps) => {
        const root = grow(steps, 200, 60);
        const cells = normalizeCells(layoutPanes(root), root);
        const area = cells.reduce((sum, c) => sum + c.cols * c.rows, 0);
        expect(area).toBe(200 * 60);
        const order = layoutPanes(root).map((pane) => pane.paneId);
        const rebuilt = cellsToSubtree(cells, root, order)!;
        expect(layoutConsistent(rebuilt)).toBe(true);
        expect(layoutPanes(rebuilt).map((pane) => pane.paneId)).toEqual(order);
        const rects = (node: LayoutNode) =>
          layoutPanes(node)
            .map((p) => `${p.paneId}:${p.x},${p.y},${p.w}x${p.h}`)
            .sort();
        expect(rects(rebuilt)).toEqual(rects(root));
      }),
      propertyParameters(),
    );
  });
});

type Action =
  | { readonly kind: "launch" }
  | { readonly kind: "close"; readonly at: number }
  | { readonly kind: "promote"; readonly at: number }
  | { readonly kind: "park"; readonly at: number }
  | { readonly kind: "idle"; readonly at: number }
  | { readonly kind: "cap"; readonly cap: number }
  | { readonly kind: "wait"; readonly ms: number };

const actionArb: fc.Arbitrary<Action> = fc.oneof(
  { arbitrary: fc.constant<Action>({ kind: "launch" }), weight: 4 },
  {
    arbitrary: fc.nat().map((at): Action => ({ kind: "close", at })),
    weight: 2,
  },
  {
    arbitrary: fc.nat().map((at): Action => ({ kind: "promote", at })),
    weight: 2,
  },
  {
    arbitrary: fc.nat().map((at): Action => ({ kind: "park", at })),
    weight: 1,
  },
  {
    arbitrary: fc.nat().map((at): Action => ({ kind: "idle", at })),
    weight: 1,
  },
  {
    arbitrary: fc
      .integer({ min: 1, max: 4 })
      .map((cap): Action => ({ kind: "cap", cap })),
    weight: 1,
  },
  {
    arbitrary: fc
      .integer({ min: 0, max: 10_000 })
      .map((ms): Action => ({ kind: "wait", ms })),
    weight: 1,
  },
);

async function perform(
  harness: TmuxLayoutHarness,
  action: Action,
  next: () => string,
): Promise<void> {
  const keys = [...harness.panes.keys()];
  const pick = (at: number): string | undefined =>
    keys[at % Math.max(1, keys.length)];
  switch (action.kind) {
    case "launch":
      return harness.launch(next());
    case "close": {
      const key = pick(action.at);
      if (key !== undefined) await harness.close(key);
      return;
    }
    case "promote":
    case "park":
    case "idle": {
      const key = pick(action.at);
      if (key === undefined) return;
      const event =
        action.kind === "promote"
          ? ({ type: "userPromote", key } as const)
          : action.kind === "park"
            ? ({ type: "userPark", key } as const)
            : ({ type: "statusChanged", key, activity: "idle" } as const);
      await harness.step(event, 300);
      return;
    }
    case "cap":
      await harness.step({ type: "setCap", cap: action.cap });
      return;
    case "wait":
      await harness.step({ type: "tick" }, action.ms);
      return;
  }
}

describe("tmux adapter over the simulator", () => {
  it("never changes unmanaged cells or focus for any operation batch", async () => {
    const opsArb = (pool: readonly string[]) => {
      const pane = fc.constantFrom(...pool);
      return fc.array(
        fc.oneof(
          pane.map((paneId): LayoutOp => ({ kind: "park", paneId })),
          fc
            .tuple(
              pane,
              pane,
              fc.constantFrom("right", "down", "left", "up" as const),
            )
            .map(([paneId, anchorPaneId, direction]): LayoutOp => ({
              kind: "unpark",
              paneId,
              anchorPaneId,
              direction,
            })),
          fc
            .tuple(pane, pane)
            .map(([a, b]): LayoutOp => ({ kind: "swap", a, b })),
          fc.constant<LayoutOp>({ kind: "restore" }),
        ),
        { maxLength: 6 },
      );
    };
    await fc.assert(
      fc.asyncProperty(
        fc.constantFrom("3.4", "3.8"),
        fc.array(splitStepArb, { minLength: 1, maxLength: 4 }),
        fc.integer({ min: 1, max: 3 }),
        fc.infiniteStream(fc.nat()),
        async (version, outsideSteps, agents, seeds) => {
          const fake = new FakeTmux({ version });
          fake.newSession("main", 220, 60);
          // Unmanaged panes surround the host before the snapshot.
          for (const step of outsideSteps) {
            const tiled = fake.tiled(fake.paneWindow("%0"));
            const target = tiled[step.target % tiled.length]!;
            trySplit(fake, [
              step.row ? "-h" : "-v",
              ...(step.before ? ["-b"] : []),
              "-t",
              target,
            ]);
          }
          const unmanaged = fake.tiled(fake.paneWindow("%0")).slice(1);
          const foreign = fake.newSession("other", 120, 40).paneId;
          const foreignLayout = () =>
            fake.layoutString(fake.paneWindow(foreign));
          const foreignBefore = foreignLayout();
          fake.attach("$0");
          const adapter = new TmuxLayoutAdapter({ runner: fake.runner });
          const host = { mux: "tmux" as const, hostPaneId: "%0" };
          const snap = await adapter.snapshot({ host });
          if (!snap.ok) throw new Error(snap.reason);
          const panes: string[] = [];
          for (let i = 0; i < agents; i += 1) {
            const created = trySplit(fake, ["-h", "-t", "%0"]);
            if (created !== undefined) panes.push(created);
          }
          if (panes.length === 0) return;
          const managed = new Set(panes);
          const region = new Set(["%0", ...panes]);
          const before = outside(fake, region);
          const engaged = fake.engaged();
          const pool = [...panes, "%0", ...unmanaged, foreign];
          const ops = fc.sample(opsArb(pool), {
            numRuns: 1,
            seed: seeds.next().value,
          })[0]!;
          for (const op of ops) {
            const sent = fake.calls.length;
            const { outcomes } = await adapter.apply({
              host,
              ops: [op],
              managed: panes,
              snapshot: snap.snapshot,
            });
            const touched =
              op.kind === "park"
                ? [op.paneId]
                : op.kind === "unpark"
                  ? [op.paneId]
                  : op.kind === "swap"
                    ? [op.a, op.b]
                    : [];
            if (touched.some((paneId) => !managed.has(paneId))) {
              expect(outcomes[0]!.status).toBe("refused");
              const reads = new Set(["list-panes", "display-message"]);
              expect(
                fake.calls.slice(sent).every((call) => reads.has(call[0]!)),
              ).toBe(true);
            }
          }
          expect(outside(fake, region)).toEqual(before);
          expect(fake.engaged()).toEqual(engaged);
          expect(foreignLayout()).toBe(foreignBefore);
          expect(fake.paneWindow(foreign).sessionId).toBe("$1");
        },
      ),
      { ...propertyParameters(), numRuns: 60 },
    );
  });

  it("drives the engine to its layouts and restores the original", async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.constantFrom("3.4", "3.8"),
        fc.constantFrom(...BUILTIN_PRESETS),
        fc.constantFrom("on-idle" as const, "on-close" as const),
        fc.array(actionArb, { maxLength: 14 }),
        async (version, preset, restore, actions) => {
          const fake = new FakeTmux({ version });
          fake.newSession("main", 220, 60);
          fake.exec(["split-window", "-d", "-h", "-b", "-t", "%0", "-l", "40"]);
          fake.attach("$0");
          const original = serializeLayout(fake.paneWindow("%0").root);
          const harness = await TmuxLayoutHarness.create(
            fake.runner,
            { mux: "tmux", hostPaneId: "%0" },
            config({ preset, restore }),
          );
          const unmanaged = () =>
            outside(fake, new Set(["%0", ...harness.managed]));
          const fixed = unmanaged();
          let count = 0;
          const next = () => `k${count++}`;
          for (const action of actions) {
            await perform(harness, action, next);
            expect(unmanaged()).toEqual(fixed);
            expect(fake.engaged()).toEqual(["%0"]);
            expect((await harness.observe()).region).toContain("%0");
          }
          for (const key of [...harness.panes.keys()]) await harness.close(key);
          await harness.step({ type: "tick" }, 120_000);
          const outcomes = harness.steps.flatMap((step) => step.outcomes);
          // The planner and the adapter agree: nothing fails or is invalid.
          expect(
            outcomes.filter(
              (o) =>
                o.status === "failed" ||
                (o.status === "refused" &&
                  ["invalid", "order", "region"].includes(o.reason)),
            ),
          ).toEqual([]);
          expect(harness.steps.some((step) => step.drifted)).toBe(false);
          expect(serializeLayout(fake.paneWindow("%0").root)).toBe(original);
        },
      ),
      { ...propertyParameters(), numRuns: 60 },
    );
  });
});
