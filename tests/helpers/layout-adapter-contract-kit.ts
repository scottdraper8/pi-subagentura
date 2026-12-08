/**
 * Contract test kit every layout adapter must pass. A fixture provides an
 * adapter, a host, and (for adapters that observe) a way to create managed
 * panes. The kit checks capability shape, closed failure handling, per-op
 * outcomes, normalized observations, snapshot round trips, the bounded
 * synchronous restore, and focus neutrality.
 */

import fc from "fast-check";
import { describe, expect, it } from "vitest";
import type {
  Direction,
  LayoutCapabilities,
  LayoutOp,
} from "../../src/layout-core";
import {
  RESTORE_SYNC_BUDGET_MS,
  isLayoutSnapshot,
  type LayoutAdapter,
  type LayoutHost,
  type OpOutcome,
} from "../../src/layout-adapter-contract";
import { propertyParameters } from "../property/property-options";

export interface ContractFixture {
  readonly adapter: LayoutAdapter;
  readonly host: LayoutHost;
  /** Create an agent pane beside the host; adapters that observe need it. */
  readonly addPane?: () => string;
  /** Focus state that no non-focus operation may change. */
  readonly focusState?: () => unknown;
}

const DIRECTIONS: readonly Direction[] = ["right", "down", "left", "up"];
const BOOLEAN_CAPS = [
  "placementSize",
  "hiddenCreate",
  "park",
  "unpark",
  "swap",
  "resize",
  "zoom",
  "focus",
  "applyGeometry",
  "stack",
  "atomicBatch",
  "conditionalApply",
  "focusNeutral",
] as const;

function wellFormed(caps: LayoutCapabilities): void {
  expect(["anchor", "focused", "none"]).toContain(caps.placement);
  expect(["geometry", "membership", "none"]).toContain(caps.observe);
  expect(["exact", "structural", "none"]).toContain(caps.restore);
  for (const key of BOOLEAN_CAPS) expect(typeof caps[key]).toBe("boolean");
  for (const direction of caps.directions) {
    expect(DIRECTIONS).toContain(direction);
  }
  if (caps.placement === "none") expect(caps.directions).toEqual([]);
}

function supported(op: LayoutOp, caps: LayoutCapabilities): boolean {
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

function stopsAtFirstFailure(outcomes: readonly OpOutcome[]): void {
  const first = outcomes.findIndex((outcome) => outcome.status !== "applied");
  if (first < 0) return;
  expect(outcomes[first]!.status).not.toBe("skipped");
  for (const outcome of outcomes.slice(first + 1)) {
    expect(outcome.status).toBe("skipped");
  }
}

const opArb = (panes: readonly string[]): fc.Arbitrary<LayoutOp> => {
  const pane = fc.constantFrom(...panes, "%9999");
  const direction = fc.constantFrom(...DIRECTIONS);
  return fc.oneof(
    pane.map((paneId): LayoutOp => ({ kind: "park", paneId })),
    fc
      .tuple(pane, pane, direction)
      .map(([paneId, anchorPaneId, d]): LayoutOp => ({
        kind: "unpark",
        paneId,
        anchorPaneId,
        direction: d,
      })),
    fc.tuple(pane, pane).map(([a, b]): LayoutOp => ({ kind: "swap", a, b })),
    fc.constantFrom<LayoutOp>(
      { kind: "native", name: "tiled" },
      { kind: "native", name: "not-a-layout" },
      { kind: "restore" },
    ),
  );
};

export function describeLayoutAdapterContract(
  name: string,
  setup: () => ContractFixture | Promise<ContractFixture>,
): void {
  describe(`layout adapter contract: ${name}`, () => {
    it("negotiates well-formed capabilities without rejecting", async () => {
      const { adapter, host } = await setup();
      const caps = await adapter.capabilities(host);
      wellFormed(caps);
      for (const layout of caps.nativeLayouts) {
        expect(adapter.validateNativeHint(layout)).toBe(true);
      }
    });

    it("validates arbitrary native hints without throwing", async () => {
      const { adapter } = await setup();
      fc.assert(
        fc.property(fc.anything(), (hint) => {
          expect(typeof adapter.validateNativeHint(hint)).toBe("boolean");
        }),
        propertyParameters(),
      );
    });

    it("observes in normalized region coordinates or fails closed", async () => {
      const fixture = await setup();
      const { adapter, host } = fixture;
      const caps = await adapter.capabilities(host);
      const snap = await adapter.snapshot({ host });
      const managed =
        caps.observe === "none" ? [] : [fixture.addPane?.() ?? ""];
      const result = await adapter.observe({
        host,
        managed: managed.filter(Boolean),
        ...(snap.ok ? { snapshot: snap.snapshot } : {}),
      });
      if (caps.observe === "none") {
        expect(result.ok).toBe(false);
        expect(snap.ok).toBe(false);
        return;
      }
      expect(snap.ok && isLayoutSnapshot(snap.snapshot)).toBe(true);
      if (!result.ok) throw new Error(`observe failed: ${result.reason}`);
      const obs = result.observation;
      expect(obs.hostPaneId).toBe(host.hostPaneId);
      expect(obs.region).toContain(host.hostPaneId);
      const all = [...obs.region, ...obs.parked, ...obs.elsewhere];
      expect(new Set(all).size).toBe(all.length);
      for (const paneId of [...obs.parked, ...obs.elsewhere]) {
        expect(managed).toContain(paneId);
      }
      if (caps.observe === "geometry") {
        const cells = obs.cells ?? [];
        expect(cells.map((cell) => cell.paneId).sort()).toEqual(
          [...obs.region].sort(),
        );
        const area = cells.reduce((sum, c) => sum + c.cols * c.rows, 0);
        expect(area).toBe(obs.hostSize.cols * obs.hostSize.rows);
        for (const cell of cells) {
          expect(cell.x + cell.cols).toBeLessThanOrEqual(obs.hostSize.cols);
          expect(cell.y + cell.rows).toBeLessThanOrEqual(obs.hostSize.rows);
        }
      }
    });

    it("answers every operation with one ordered outcome and never rejects", async () => {
      const fixture = await setup();
      const { adapter, host } = fixture;
      const caps = await adapter.capabilities(host);
      const panes =
        caps.observe === "none"
          ? [host.hostPaneId]
          : [host.hostPaneId, fixture.addPane!(), fixture.addPane!()];
      const snap = await adapter.snapshot({ host });
      const before = fixture.focusState?.();
      await fc.assert(
        fc.asyncProperty(
          fc.array(opArb(panes), { maxLength: 4 }),
          async (ops) => {
            const { outcomes } = await adapter.apply({
              host,
              ops,
              managed: panes.slice(1),
              ...(snap.ok ? { snapshot: snap.snapshot } : {}),
            });
            expect(outcomes.map((outcome) => outcome.op)).toEqual(ops);
            stopsAtFirstFailure(outcomes);
            outcomes.forEach((outcome) => {
              if (!supported(outcome.op, caps)) {
                expect(outcome.status).not.toBe("applied");
              }
            });
            if (before !== undefined) {
              expect(fixture.focusState!()).toEqual(before);
            }
          },
        ),
        { ...propertyParameters(), numRuns: 25 },
      );
      expect(
        (await adapter.apply({ host, ops: [], managed: [] })).outcomes,
      ).toEqual([]);
    });

    it("restores synchronously within its budget without throwing", async () => {
      const { adapter, host } = await setup();
      const snap = await adapter.snapshot({ host });
      const snapshot = snap.ok
        ? snap.snapshot
        : {
            schemaVersion: 1 as const,
            mux: adapter.mux,
            hostPaneId: host.hostPaneId,
            data: "{}",
          };
      const started = Date.now();
      const result = adapter.restoreSync(host, snapshot);
      expect(Date.now() - started).toBeLessThan(RESTORE_SYNC_BUDGET_MS + 500);
      expect(typeof result.ok).toBe("boolean");
      if (snap.ok) expect(result).toEqual({ ok: true, changed: false });
      const garbage = adapter.restoreSync(host, {
        ...snapshot,
        data: "\u0000",
      });
      expect(garbage.ok).toBe(false);
    });
  });
}
