import { assertNever } from "../../src/assert-never";
import {
  initialLayoutState,
  reduce,
  type DesiredLayout,
  type LayoutCapabilities,
  type LayoutConfig,
  type LayoutEvent,
  type LayoutOp,
  type LayoutState,
  type PaneCell,
  type Placement,
} from "../../src/layout-core";
import {
  BUILTIN_PRESETS,
  type HostSize,
  type LayoutPreset,
} from "../../src/layout-presets";
import {
  driftEvents,
  plan,
  recordApplied,
  type AppliedLayout,
  type JournalEntry,
  type Observation,
  type PlanResult,
} from "../../src/layout-reconciler";

export const HOST = "%host";
export const HOST_SIZE: HostSize = { cols: 240, rows: 60 };

export const FULL_CAPS: LayoutCapabilities = {
  placement: "anchor",
  directions: ["right", "down", "left", "up"],
  placementSize: true,
  hiddenCreate: true,
  observe: "geometry",
  park: true,
  unpark: true,
  swap: true,
  resize: true,
  zoom: true,
  focus: true,
  applyGeometry: true,
  nativeLayouts: ["main-vertical", "main-horizontal"],
  stack: false,
  atomicBatch: true,
  conditionalApply: true,
  focusNeutral: true,
  restore: "exact",
};

export function preset(id: string): LayoutPreset {
  const found = BUILTIN_PRESETS.find((candidate) => candidate.id === id);
  if (found === undefined) throw new Error(`unknown preset ${id}`);
  return found;
}

export function config(overrides: Partial<LayoutConfig> = {}): LayoutConfig {
  return {
    preset: preset("main-stack"),
    placement: "newest",
    restore: "on-idle",
    focus: "keep",
    settledDemotion: true,
    workflowAgents: "off",
    ...overrides,
  };
}

export function paneOf(key: string): string {
  return `%${key}`;
}

/** Deep-freeze so a mutating reducer fails loudly in strict-mode modules. */
export function deepFreeze<T>(value: T): T {
  if (typeof value === "object" && value !== null && !Object.isFrozen(value)) {
    Object.freeze(value);
    for (const child of Object.values(value)) deepFreeze(child);
  }
  return value;
}

// ---------------------------------------------------------------------------
// Multiplexer world simulator
// ---------------------------------------------------------------------------

export interface World {
  hostSize: HostSize;
  /**
   * Model one-cell separators like a real multiplexer: stored cells are
   * native (separators excluded) and `observe` normalizes them back, the way
   * an adapter must.
   */
  separators: boolean;
  /** Panes the user created; the engine must never touch them. */
  foreign: string[];
  region: string[];
  parked: string[];
  elsewhere: string[];
  cells: PaneCell[];
  zoomed: boolean;
  activePane: string;
  engagedPaneId?: string;
}

export function createWorld(
  hostSize: HostSize = HOST_SIZE,
  separators = false,
): World {
  return {
    hostSize,
    separators,
    foreign: [],
    region: [HOST],
    parked: [],
    elsewhere: [],
    cells: [{ paneId: HOST, x: 0, y: 0, ...hostSize }],
    zoomed: false,
    activePane: HOST,
  };
}

export function observe(world: World, caps: LayoutCapabilities): Observation {
  return {
    hostPaneId: HOST,
    hostSize: { ...world.hostSize },
    region: [...world.region],
    parked: [...world.parked],
    elsewhere: [...world.elsewhere],
    ...(caps.observe === "geometry"
      ? { cells: world.cells.map((cell) => normalizeCell(world, cell)) }
      : {}),
    zoomed: world.zoomed,
    regionIsWindow: true,
    ...(world.engagedPaneId === undefined
      ? {}
      : { engagedPaneId: world.engagedPaneId }),
  };
}

function dropPane(world: World, paneId: string): void {
  world.region = world.region.filter((pane) => pane !== paneId);
  world.parked = world.parked.filter((pane) => pane !== paneId);
  world.elsewhere = world.elsewhere.filter((pane) => pane !== paneId);
  world.cells = world.cells.filter((cell) => cell.paneId !== paneId);
}

function touchesRight(world: World, cell: PaneCell): boolean {
  return cell.x + cell.cols >= world.hostSize.cols;
}

function touchesBottom(world: World, cell: PaneCell): boolean {
  return cell.y + cell.rows >= world.hostSize.rows;
}

/** Adapter-side normalization: give each separator to the pane before it. */
export function normalizeCell(world: World, cell: PaneCell): PaneCell {
  if (!world.separators) return { ...cell };
  return {
    ...cell,
    cols: cell.cols + (touchesRight(world, cell) ? 0 : 1),
    rows: cell.rows + (touchesBottom(world, cell) ? 0 : 1),
  };
}

/** Multiplexer-side application: a separator takes the last column/row. */
function nativeCell(world: World, cell: PaneCell): PaneCell {
  if (!world.separators) return { ...cell };
  return {
    ...cell,
    cols: Math.max(0, cell.cols - (touchesRight(world, cell) ? 0 : 1)),
    rows: Math.max(0, cell.rows - (touchesBottom(world, cell) ? 0 : 1)),
  };
}

function insertAt(
  world: World,
  paneId: string,
  anchor: string,
  direction: string,
): void {
  const index = world.region.indexOf(anchor);
  const after = direction === "right" || direction === "down";
  world.region.splice(after ? index + 1 : index, 0, paneId);
  world.cells.push({ paneId, x: 0, y: 0, cols: 1, rows: 1 });
}

/** Backends that cannot honour a placement create the pane elsewhere. */
export function createPane(
  world: World,
  paneId: string,
  placement: Placement | undefined,
  caps: LayoutCapabilities,
): void {
  const anchor =
    placement?.kind === "split" && caps.placement === "anchor"
      ? placement.anchorPaneId
      : placement?.kind === "split-focused" && caps.placement === "focused"
        ? world.activePane
        : undefined;
  if (
    anchor !== undefined &&
    world.region.includes(anchor) &&
    (placement?.kind === "split" || placement?.kind === "split-focused")
  ) {
    insertAt(world, paneId, anchor, placement.direction);
  } else if (placement?.kind === "hidden" && caps.hiddenCreate) {
    world.parked.push(paneId);
  } else {
    world.elsewhere.push(paneId);
  }
}

export function removePane(world: World, paneId: string): void {
  dropPane(world, paneId);
  if (world.activePane === paneId) world.activePane = HOST;
  if (world.engagedPaneId === paneId) delete world.engagedPaneId;
}

/** Window resizes reflow every pane proportionally, as multiplexers do. */
export function resizeHost(world: World, size: HostSize): void {
  const sx = size.cols / world.hostSize.cols;
  const sy = size.rows / world.hostSize.rows;
  world.cells = world.cells.map((cell) => ({
    paneId: cell.paneId,
    x: Math.round(cell.x * sx),
    y: Math.round(cell.y * sy),
    cols: Math.round(cell.cols * sx),
    rows: Math.round(cell.rows * sy),
  }));
  world.hostSize = { ...size };
}

function swapCells(world: World, a: string, b: string): void {
  const ia = world.region.indexOf(a);
  const ib = world.region.indexOf(b);
  world.region[ia] = b;
  world.region[ib] = a;
  const ca = world.cells.find((cell) => cell.paneId === a);
  const cb = world.cells.find((cell) => cell.paneId === b);
  if (ca === undefined || cb === undefined) return;
  world.cells = world.cells.map((cell) =>
    cell.paneId === a
      ? { ...cb, paneId: a }
      : cell.paneId === b
        ? { ...ca, paneId: b }
        : cell,
  );
}

export function applyOp(world: World, op: LayoutOp): void {
  switch (op.kind) {
    case "park":
      dropPane(world, op.paneId);
      world.parked.push(op.paneId);
      return;
    case "unpark":
      dropPane(world, op.paneId);
      insertAt(world, op.paneId, op.anchorPaneId, op.direction);
      return;
    case "swap":
      swapCells(world, op.a, op.b);
      return;
    case "resize":
      world.cells = world.cells.map((cell) =>
        cell.paneId === op.paneId
          ? nativeCell(world, {
              ...normalizeCell(world, cell),
              cols: op.cols,
              rows: op.rows,
            })
          : cell,
      );
      return;
    case "geometry": {
      // Only the listed panes change; every other cell stays byte-identical.
      const listed = new Set(op.cells.map((cell) => cell.paneId));
      world.cells = [
        ...world.cells.filter((cell) => !listed.has(cell.paneId)),
        ...op.cells.map((cell) => nativeCell(world, cell)),
      ];
      return;
    }
    case "native":
      return;
    case "zoom":
      world.zoomed = op.on;
      world.activePane = op.paneId;
      return;
    case "focus":
      world.activePane = op.paneId;
      return;
    case "restore":
      // Restoring the snapshot over any other pane would destroy it.
      if (world.region.some((paneId) => paneId !== HOST)) {
        throw new Error("restore applied while other panes share the region");
      }
      world.cells = [{ paneId: HOST, x: 0, y: 0, ...world.hostSize }];
      world.zoomed = false;
      return;
    default:
      assertNever(op);
  }
}

// ---------------------------------------------------------------------------
// Simulated user actions (performed directly in the multiplexer)
// ---------------------------------------------------------------------------

export type UserAction =
  | { readonly kind: "split"; readonly at: number }
  | { readonly kind: "swap"; readonly a: number; readonly b: number }
  | { readonly kind: "zoom"; readonly at: number }
  | { readonly kind: "unzoom" }
  | { readonly kind: "dragOut"; readonly at: number }
  | { readonly kind: "dragIn"; readonly at: number };

/** The user-visible effect of an action, used to check it is not undone. */
export type UserEffect =
  | { readonly kind: "none" }
  | { readonly kind: "arranged" }
  | { readonly kind: "movedOut"; readonly paneId: string }
  | { readonly kind: "movedIn"; readonly paneId: string };

function pick<T>(items: readonly T[], at: number): T | undefined {
  return items.length === 0 ? undefined : items[at % items.length];
}

/** Apply a user action; `managed` lists the engine's bound agent panes. */
export function applyUserAction(
  world: World,
  action: UserAction,
  managed: readonly string[],
): UserEffect {
  switch (action.kind) {
    case "split": {
      const anchor = pick(world.region, action.at) ?? HOST;
      const paneId = `%user${world.foreign.length}`;
      world.foreign.push(paneId);
      insertAt(world, paneId, anchor, "right");
      return { kind: "arranged" };
    }
    case "swap": {
      const a = pick(world.region, action.a);
      const b = pick(world.region, action.b);
      if (a === undefined || b === undefined || a === b)
        return { kind: "none" };
      swapCells(world, a, b);
      return { kind: "arranged" };
    }
    case "zoom": {
      const paneId = pick(world.region, action.at);
      if (paneId === undefined || world.zoomed) return { kind: "none" };
      world.zoomed = true;
      world.activePane = paneId;
      return { kind: "arranged" };
    }
    case "unzoom":
      world.zoomed = false;
      return { kind: "none" };
    case "dragOut": {
      const inRegion = world.region.filter((pane) => managed.includes(pane));
      const paneId = pick(inRegion, action.at);
      if (paneId === undefined || world.zoomed) return { kind: "none" };
      dropPane(world, paneId);
      world.elsewhere.push(paneId);
      return { kind: "movedOut", paneId };
    }
    case "dragIn": {
      const away = [...world.parked, ...world.elsewhere].filter((pane) =>
        managed.includes(pane),
      );
      const paneId = pick(away, action.at);
      if (paneId === undefined || world.zoomed) return { kind: "none" };
      dropPane(world, paneId);
      world.region.push(paneId);
      world.cells.push({ paneId, x: 0, y: 0, cols: 1, rows: 1 });
      return { kind: "movedIn", paneId };
    }
    default:
      return assertNever(action);
  }
}

// ---------------------------------------------------------------------------
// Engine + reconciler + simulator harness
// ---------------------------------------------------------------------------

export interface StepRecord {
  readonly event: LayoutEvent;
  readonly before: LayoutState;
  readonly state: LayoutState;
  readonly desired: DesiredLayout;
  readonly plan: PlanResult;
  readonly applied: readonly LayoutOp[];
  readonly activeBefore: string;
  readonly activeAfter: string;
}

export class LayoutHarness {
  state: LayoutState;
  desired: DesiredLayout | undefined;
  world: World;
  last: AppliedLayout | undefined;
  now = 1_000;

  constructor(
    readonly config: LayoutConfig,
    readonly caps: LayoutCapabilities,
    hostSize: HostSize = HOST_SIZE,
    separators = false,
  ) {
    this.state = initialLayoutState({ hostPaneId: HOST, hostSize });
    this.world = createWorld(hostSize, separators);
  }

  reduceOnly(event: LayoutEvent): DesiredLayout {
    const result = reduce(this.state, event, this.config, this.caps, this.now);
    this.state = result.state;
    this.desired = result.desired;
    return result.desired;
  }

  private worldEffects(event: LayoutEvent): void {
    switch (event.type) {
      case "reservationBound": {
        const entry = this.state.agents.find((a) => a.key === event.key);
        if (entry === undefined || entry.paneId !== undefined) return;
        removePane(this.world, event.paneId);
        createPane(this.world, event.paneId, entry.reservation, this.caps);
        return;
      }
      case "spawned": {
        const paneId = event.agent.paneId;
        const known = this.state.agents.some((a) => a.key === event.agent.key);
        if (paneId === undefined || known) return;
        removePane(this.world, paneId);
        this.world.parked.push(paneId);
        return;
      }
      case "closed":
      case "reservationReleased": {
        const entry = this.state.agents.find((a) => a.key === event.key);
        if (entry?.paneId !== undefined) removePane(this.world, entry.paneId);
        return;
      }
      case "engagedChanged":
        if (event.paneId === undefined) delete this.world.engagedPaneId;
        else this.world.engagedPaneId = event.paneId;
        return;
      case "hostResized":
        if (event.size.cols > 0 && event.size.rows > 0) {
          resizeHost(this.world, event.size);
        }
        return;
      default:
        return;
    }
  }

  /** Reduce, plan, then adopt drift or apply the planned operations. */
  step(event: LayoutEvent, advanceMs = 0): StepRecord {
    this.now += advanceMs;
    const before = this.state;
    this.worldEffects(event);
    const desired = this.reduceOnly(event);
    const observation = observe(this.world, this.caps);
    const result = plan(desired, observation, this.caps, this.last, []);
    const activeBefore = this.world.activePane;
    if (result.drift.length > 0) {
      for (const follow of driftEvents(result.drift, desired)) {
        this.reduceOnly(follow);
      }
      this.last = recordApplied(observation, [], desired, this.last, {
        adoptUnknown: true,
      });
    } else {
      for (const op of result.ops) applyOp(this.world, op);
      this.last = recordApplied(
        observe(this.world, this.caps),
        result.ops,
        desired,
        this.last,
      );
    }
    return {
      event,
      before,
      state: this.state,
      desired,
      plan: result,
      applied: result.drift.length > 0 ? [] : result.ops,
      activeBefore,
      activeAfter: this.world.activePane,
    };
  }

  replan(journal: readonly JournalEntry[] = []): PlanResult {
    if (this.desired === undefined) throw new Error("no desired layout yet");
    return plan(
      this.desired,
      observe(this.world, this.caps),
      this.caps,
      this.last,
      journal,
    );
  }

  /** Spawn and bind an agent the way the controller would. */
  launch(key: string, overrides: Partial<SpawnOptions> = {}): void {
    this.step({
      type: "spawned",
      agent: {
        key,
        kind: overrides.kind ?? "standalone",
        activity: overrides.activity ?? "running",
        visibility: overrides.visibility ?? "auto",
      },
    });
    this.step({ type: "reservationBound", key, paneId: paneOf(key) });
  }
}

interface SpawnOptions {
  kind: "standalone" | "workflow-agent" | "in-process-viewer" | "descendant";
  activity: "running" | "idle" | "exited";
  visibility: "auto" | "visible" | "hidden";
}
