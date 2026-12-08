import fc from "fast-check";
import { describe, expect, it } from "vitest";
import {
  effectiveCap,
  effectiveConfig,
  initialLayoutState,
  reduce,
  type AgentActivity,
  type AgentEntry,
  type LayoutCapabilities,
  type LayoutConfig,
  type LayoutEvent,
  type LayoutState,
  type ReduceResult,
} from "../../src/layout-core";
import {
  FULL_CAPS,
  HOST,
  HOST_SIZE,
  deepFreeze,
  preset,
} from "../helpers/layout-sim";
import {
  capsArb,
  configArb,
  explicitlyTargets,
  stepsArb,
} from "./layout-arbitraries";
import { propertyParameters } from "./property-options";

interface Transition {
  readonly before: LayoutState;
  readonly event: LayoutEvent;
  readonly result: ReduceResult;
  readonly live: ReadonlySet<string>;
  readonly now: number;
}

function trackLive(live: Set<string>, event: LayoutEvent): void {
  if (event.type === "spawned") live.add(event.agent.key);
  if (event.type === "closed" || event.type === "reservationReleased") {
    live.delete(event.key);
  }
}

function run(
  config: LayoutConfig,
  caps: LayoutCapabilities,
  steps: readonly (readonly [LayoutEvent, number])[],
): Transition[] {
  let state = initialLayoutState({ hostPaneId: HOST, hostSize: HOST_SIZE });
  let now = 0;
  const live = new Set<string>();
  const transitions: Transition[] = [];
  for (const [event, advance] of steps) {
    now += advance;
    const before = deepFreeze(state);
    const result = reduce(before, event, config, caps, now);
    trackLive(live, event);
    transitions.push({ before, event, result, live: new Set(live), now });
    state = result.state;
  }
  return transitions;
}

function entry(state: LayoutState, key: string): AgentEntry | undefined {
  return state.agents.find((agent) => agent.key === key);
}

function eligible(agent: AgentEntry, config: LayoutConfig): boolean {
  if (agent.kind === "descendant") return false;
  if (agent.kind !== "workflow-agent" || agent.userPromoted) return true;
  return config.workflowAgents === "live";
}

const scenario = fc.tuple(configArb, capsArb, stepsArb);

describe("layout engine properties", () => {
  it("never shows more agents than the effective cap in automatic modes", () => {
    fc.assert(
      fc.property(scenario, ([config, caps, steps]) => {
        for (const { result } of run(config, caps, steps)) {
          const cap = effectiveCap(result.state, config);
          const { mode } = result.state;
          expect(result.desired.cap).toBe(cap);
          // User drags may exceed the cap only by escalating out of automatic modes.
          if (mode === "active" || mode === "manual-geometry") {
            expect(result.state.slots.length).toBeLessThanOrEqual(cap);
          }
          expect(new Set(result.state.slots).size).toBe(
            result.state.slots.length,
          );
          for (const agent of result.state.agents) {
            expect(agent.phase === "visible").toBe(
              result.state.slots.includes(agent.key),
            );
          }
        }
      }),
      propertyParameters(),
    );
  });

  it("keeps every live agent and drops every closed one", () => {
    fc.assert(
      fc.property(scenario, ([config, caps, steps]) => {
        for (const { result, live } of run(config, caps, steps)) {
          const keys = result.state.agents.map((agent) => agent.key).sort();
          expect(keys).toEqual([...live].sort());
        }
      }),
      propertyParameters(),
    );
  });

  it("never auto-parks pinned agents or auto-promotes user-parked agents", () => {
    fc.assert(
      fc.property(scenario, ([config, caps, steps]) => {
        for (const { before, event, result } of run(config, caps, steps)) {
          for (const previous of before.agents) {
            const next = entry(result.state, previous.key);
            if (next === undefined || explicitlyTargets(event, previous.key)) {
              continue;
            }
            if (
              previous.pinned &&
              previous.phase === "visible" &&
              next.pinned
            ) {
              expect(next.phase).toBe("visible");
            }
            if (previous.phase === "userParked") {
              expect(next.phase).toBe("userParked");
            }
          }
        }
      }),
      propertyParameters(),
    );
  });

  it("always adopts panes the user moves into the region", () => {
    fc.assert(
      fc.property(scenario, ([config, caps, steps]) => {
        for (const { event, result } of run(config, caps, steps)) {
          if (event.type !== "paneMovedByUser" || event.direction !== "in") {
            continue;
          }
          const moved = entry(result.state, event.key);
          if (moved === undefined || moved.kind === "descendant") continue;
          expect(moved.phase).toBe("visible");
        }
      }),
      propertyParameters(),
    );
  });

  it("never shows a user-swapped-out agent again without a user command", () => {
    fc.assert(
      fc.property(scenario, ([config, caps, steps]) => {
        const swappedOut = new Set<string>();
        for (const { before, event, result } of run(config, caps, steps)) {
          for (const key of swappedOut) {
            const next = entry(result.state, key);
            if (next?.phase === "visible") {
              expect(explicitlyTargets(event, key)).toBe(true);
            }
            if (next === undefined || explicitlyTargets(event, key)) {
              swappedOut.delete(key);
            }
          }
          if (event.type !== "userSwap") continue;
          // A real swap exchanges a visible agent for a hidden one.
          const shownA = before.slots.includes(event.a);
          const shownB = before.slots.includes(event.b);
          if (shownA === shownB) continue;
          const [out, into] = shownA ? [event.a, event.b] : [event.b, event.a];
          const exchanged =
            !result.state.slots.includes(out) &&
            result.state.slots.includes(into);
          if (exchanged) swappedOut.add(out);
        }
      }),
      propertyParameters(),
    );
  });

  it("keeps a swapped-out agent hidden when activity would favour it", () => {
    const activityArb = fc.constantFrom<AgentActivity>("running", "idle");
    fc.assert(
      fc.property(
        configArb,
        fc.array(fc.tuple(fc.constantFrom("a", "b", "c"), activityArb), {
          maxLength: 8,
        }),
        (base, updates) => {
          const caps = FULL_CAPS;
          const config = { ...base, preset: preset("main-stack"), cap: 2 };
          const events: [LayoutEvent, number][] = [
            ...["a", "b", "c"].flatMap((key): [LayoutEvent, number][] => [
              [
                {
                  type: "spawned",
                  agent: {
                    key,
                    kind: "standalone",
                    activity: "running",
                    visibility: "auto",
                  },
                },
                0,
              ],
              [{ type: "reservationBound", key, paneId: `%${key}` }, 0],
            ]),
            [{ type: "statusChanged", key: "b", activity: "idle" }, 6_000],
            [{ type: "userSwap", a: "a", b: "c" }, 6_000],
            ...updates.map(([key, activity]): [LayoutEvent, number] => [
              { type: "statusChanged", key, activity },
              6_000,
            ]),
            [{ type: "tick" }, 6_000],
          ];
          const transitions = run(config, caps, events);
          const swap = transitions.find((t) => t.event.type === "userSwap");
          if (swap === undefined) throw new Error("scenario lost its swap");
          expect(swap.result.state.slots).toContain("c");
          expect(swap.result.state.slots).not.toContain("a");
          for (const { event, result } of transitions.slice(
            transitions.indexOf(swap) + 1,
          )) {
            expect(explicitlyTargets(event, "a")).toBe(false);
            expect(result.state.slots).not.toContain("a");
          }
        },
      ),
      propertyParameters(),
    );
  });

  it("leaves no free slot while an eligible parked agent can be shown", () => {
    fc.assert(
      fc.property(scenario, ([config, caps, steps]) => {
        if (!caps.unpark) return;
        for (const { result } of run(config, caps, steps)) {
          const { state } = result;
          if (state.mode !== "active" && state.mode !== "manual-geometry") {
            continue;
          }
          if (state.slots.length >= effectiveCap(state, config)) continue;
          const effective = effectiveConfig(state, config);
          const waiting = state.agents.filter(
            (agent) => agent.phase === "parked" && eligible(agent, effective),
          );
          expect(waiting).toEqual([]);
        }
      }),
      propertyParameters(),
    );
  });

  it("is deterministic and never mutates its input", () => {
    fc.assert(
      fc.property(scenario, ([config, caps, steps]) => {
        for (const { before, event, result, now } of run(config, caps, steps)) {
          expect(reduce(before, event, config, caps, now)).toEqual(result);
        }
      }),
      propertyParameters(),
    );
  });

  it("only changes host mode to manual through drift and leaves it only by resume or a new episode", () => {
    fc.assert(
      fc.property(scenario, ([config, caps, steps]) => {
        for (const { before, event, result } of run(config, caps, steps)) {
          const was = before.mode;
          const is = result.state.mode;
          const manual = (mode: string): boolean =>
            mode === "manual" || mode === "manual-geometry";
          if (!manual(was) && manual(is)) {
            const sticky = was === "idle" && before.resumeMode !== undefined;
            const drag = event.type === "paneMovedByUser";
            expect(
              event.type === "observedDrift" ||
                drag ||
                was === "suspended" ||
                sticky,
            ).toBe(true);
          }
          if (was === "manual" && is === "active") {
            expect(event.type).toBe("resume");
          }
          if (was === "idle" && before.resumeMode !== undefined) {
            expect(is).not.toBe("active");
          }
        }
      }),
      propertyParameters(),
    );
  });
});
