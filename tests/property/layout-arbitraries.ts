import fc from "fast-check";
import type {
  AgentActivity,
  Direction,
  LayoutCapabilities,
  LayoutConfig,
  LayoutEvent,
} from "../../src/layout-core";
import { BUILTIN_PRESETS } from "../../src/layout-presets";
import { FULL_CAPS, paneOf } from "../helpers/layout-sim";

export const AGENT_KEYS = ["a", "b", "c", "d", "e"] as const;

const key = fc.constantFrom(...AGENT_KEYS);
const activity = fc.constantFrom<AgentActivity>("running", "idle", "exited");
const presetArb = fc.constantFrom(...BUILTIN_PRESETS);
const mostly = fc.constantFrom(true, true, true, false);

export const capsArb: fc.Arbitrary<LayoutCapabilities> = fc
  .record({
    directions: fc.subarray<Direction>(["right", "down", "left", "up"]),
    placementSize: fc.boolean(),
    hiddenCreate: mostly,
    observe: fc.constantFrom(
      "geometry",
      "geometry",
      "geometry",
      "membership",
      "none",
    ),
    park: mostly,
    unpark: mostly,
    swap: mostly,
    resize: fc.boolean(),
    zoom: fc.boolean(),
    focus: fc.boolean(),
    applyGeometry: mostly,
    focusNeutral: fc.constantFrom(true, true, true, true, false),
    restore: fc.constantFrom("exact", "structural", "none"),
  })
  .map((caps) => ({ ...FULL_CAPS, ...caps }));

export const configArb: fc.Arbitrary<LayoutConfig> = fc.record(
  {
    preset: presetArb,
    cap: fc.oneof(
      fc.integer({ min: 1, max: 3 }),
      fc.integer({ min: 1, max: 12 }),
    ),
    placement: fc.constantFrom("newest", "oldest"),
    restore: fc.constantFrom("on-idle", "on-close", "never"),
    focus: fc.constantFrom("keep", "follow"),
    settledDemotion: fc.boolean(),
    workflowAgents: fc.constantFrom("off", "live", "viewer"),
    backend: fc.constantFrom("tmux", "zellij"),
  },
  {
    requiredKeys: [
      "preset",
      "placement",
      "restore",
      "focus",
      "settledDemotion",
      "workflowAgents",
    ],
  },
);

const spawned = fc
  .record({
    key,
    kind: fc.constantFrom(
      "standalone",
      "standalone",
      "standalone",
      "workflow-agent",
      "in-process-viewer",
      "descendant",
    ),
    activity,
    visibility: fc.constantFrom("auto", "auto", "auto", "visible", "hidden"),
    withPane: fc.boolean(),
  })
  .map(({ withPane, ...agent }): LayoutEvent => ({
    type: "spawned",
    agent:
      withPane || agent.kind === "descendant"
        ? { ...agent, paneId: paneOf(agent.key) }
        : agent,
  }));

const commandEvent: fc.Arbitrary<LayoutEvent> = fc.oneof(
  key.map((k): LayoutEvent => ({ type: "userPromote", key: k })),
  fc
    .tuple(key, fc.integer({ min: 0, max: 4 }))
    .map(([k, slot]): LayoutEvent => ({ type: "userPromote", key: k, slot })),
  fc.tuple(key, key).map(([a, b]): LayoutEvent => ({ type: "userSwap", a, b })),
  fc
    .tuple(key, fc.boolean())
    .map(([k, pinned]): LayoutEvent => ({ type: "userPin", key: k, pinned })),
  key.map((k): LayoutEvent => ({ type: "userPark", key: k })),
  fc.constant<LayoutEvent>({ type: "userRestore" }),
);

const configEvent: fc.Arbitrary<LayoutEvent> = fc.oneof(
  presetArb.map((preset): LayoutEvent => ({ type: "setPreset", preset })),
  fc
    .oneof(fc.integer({ min: 0, max: 13 }), fc.constant(null))
    .map((cap): LayoutEvent => ({ type: "setCap", cap })),
  fc
    .record(
      {
        placement: fc.constantFrom("newest", "oldest"),
        restore: fc.constantFrom("on-idle", "on-close", "never"),
        focus: fc.constantFrom("keep", "follow"),
        settledDemotion: fc.boolean(),
      },
      { requiredKeys: [] },
    )
    .map((policy): LayoutEvent => ({ type: "setPolicy", policy })),
);

const hostEvent: fc.Arbitrary<LayoutEvent> = fc.oneof(
  fc
    .constantFrom("geometry", "structural")
    .map((drift): LayoutEvent => ({ type: "observedDrift", drift })),
  fc
    .tuple(key, fc.constantFrom("in", "out"))
    .map(([k, direction]): LayoutEvent => ({
      type: "paneMovedByUser",
      key: k,
      direction,
    })),
  fc
    .option(key)
    .map((k): LayoutEvent =>
      k === null
        ? { type: "engagedChanged" }
        : { type: "engagedChanged", paneId: paneOf(k) },
    ),
  fc
    .record({
      cols: fc.integer({ min: 0, max: 400 }),
      rows: fc.integer({ min: 0, max: 120 }),
    })
    .map((size): LayoutEvent => ({ type: "hostResized", size })),
  fc.boolean().map((zoomed): LayoutEvent => ({ type: "zoomChanged", zoomed })),
  fc.constant<LayoutEvent>({ type: "workEnded" }),
  fc.constant<LayoutEvent>({ type: "tick" }),
  fc.boolean().map((ok): LayoutEvent => ({ type: "applyResult", ok })),
  fc.constant<LayoutEvent>({ type: "restoreCompleted" }),
  fc.constant<LayoutEvent>({ type: "resume" }),
);

/** Spawn and bind together, as the controller does for most launches. */
const launch = spawned.map((event): LayoutEvent[] =>
  event.type === "spawned" && event.agent.paneId === undefined
    ? [
        event,
        {
          type: "reservationBound",
          key: event.agent.key,
          paneId: paneOf(event.agent.key),
        },
      ]
    : [event],
);

export const eventArb: fc.Arbitrary<LayoutEvent> = fc.oneof(
  { arbitrary: spawned, weight: 6 },
  {
    arbitrary: key.map((k): LayoutEvent => ({
      type: "reservationBound",
      key: k,
      paneId: paneOf(k),
    })),
    weight: 6,
  },
  {
    arbitrary: key.map((k): LayoutEvent => ({
      type: "reservationReleased",
      key: k,
    })),
    weight: 1,
  },
  {
    arbitrary: fc.tuple(key, activity).map(([k, a]): LayoutEvent => ({
      type: "statusChanged",
      key: k,
      activity: a,
    })),
    weight: 5,
  },
  {
    arbitrary: key.map((k): LayoutEvent => ({ type: "closed", key: k })),
    weight: 2,
  },
  { arbitrary: commandEvent, weight: 6 },
  {
    arbitrary: fc
      .constantFrom("geometry", "structural")
      .map((drift): LayoutEvent => ({ type: "observedDrift", drift })),
    weight: 1,
  },
  { arbitrary: configEvent, weight: 2 },
  { arbitrary: hostEvent, weight: 3 },
);

export const advanceArb = fc.constantFrom(0, 0, 50, 250, 1_000, 5_100, 61_000);

const groupArb: fc.Arbitrary<LayoutEvent[]> = fc.oneof(
  { arbitrary: launch, weight: 2 },
  { arbitrary: eventArb.map((event) => [event]), weight: 5 },
);

export const stepsArb: fc.Arbitrary<(readonly [LayoutEvent, number])[]> = fc
  .array(fc.tuple(groupArb, advanceArb), { minLength: 1, maxLength: 40 })
  .map((groups) =>
    groups.flatMap(([events, advance]) =>
      events.map((event, index) => [event, index === 0 ? advance : 0] as const),
    ),
  );

/** Events that explicitly target `k` and may legitimately change its placement. */
export function explicitlyTargets(event: LayoutEvent, k: string): boolean {
  switch (event.type) {
    case "userPromote":
    case "userPark":
    case "userPin":
    case "paneMovedByUser":
      return event.key === k;
    case "userSwap":
      return event.a === k || event.b === k;
    case "userRestore":
      return true;
    default:
      return false;
  }
}
