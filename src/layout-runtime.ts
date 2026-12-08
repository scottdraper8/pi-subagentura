/**
 * Layout runtime: wires the layout controller into launches, the poller, and
 * the session lifecycle.
 *
 * Only a root Pi session manages a layout. Its controller is keyed by the
 * parent session id, bound to the pane Pi runs in, and created only while a
 * layout is enabled (or a saved layout still needs restoring). Child Pi
 * processes never create one; when the root manages them they create their
 * own children hidden. In-process sub-agent sessions, which load this
 * extension again in the same process, never touch the parent's controller:
 * their launches run inside an orchestration context and stay unmanaged.
 *
 * With layouts off nothing here creates a controller, writes the layout state
 * file, or changes a launch.
 */

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { assertNever } from "./assert-never";
import { debugLog } from "./helpers";
import type { InteractiveSubagentState } from "./interactive-tmux";
import {
  hashLineageRoot,
  projectLineageStore,
  resolveLineageStorePaths,
} from "./interactive-lineage";
import type { LayoutAdapter, LayoutHost } from "./layout-adapter-contract";
import { execTmuxRunner, route } from "./layout-adapters/tmux-state";
import {
  bindRuntimeLayoutOverrides,
  getRuntimeLayoutOverrides,
  readLayoutSettingsWithStatus,
  releaseRuntimeLayoutOverrides,
  type LayoutSettings,
} from "./layout-config";
import {
  LayoutController,
  createPaneWithPlacement,
  getLayoutController,
  layoutHostFromContext,
  registerLayoutController,
  type LayoutAgentSource,
  type LayoutClock,
  type LayoutControllerNotice,
  type LayoutRestoreSyncResult,
} from "./layout-controller";
import type {
  AgentActivity,
  AgentKind,
  AgentView,
  Placement,
  VisibilityRequest,
} from "./layout-core";
import {
  setLayoutChangeHook,
  updateLayoutGuidance,
  type LayoutChangeOwner,
} from "./layout-hooks";
import { LayoutStateStore, isLayoutStateOwner } from "./layout-state-store";
import type { MuxLaunchContext, PaneRef } from "./multiplexer-contracts";
import { resolveCurrentMuxContextAsync } from "./multiplexer-current-context";
import { getOrchestrationContext } from "./orchestration-context";
import {
  LAYOUT_FLAG,
  LAYOUT_SETTING,
  readFlag,
  readPersistedSettingScopes,
} from "./settings";
import {
  getStartedSessionScopes,
  resolveLiveSessionScope,
  sessionIdForOwner,
  sessionOwner,
  type SessionOwnerToken,
  type SessionScope,
} from "./session-scope";
import type { ParsedSpawnTreeContext } from "./spawn-tree-context";

/**
 * How long a launch waits for a new controller in total: the server-instance
 * probe and the first run share this one budget.
 */
export const LAYOUT_START_TIMEOUT_MS = 1_500;
/** How long a fresh-session shutdown waits for an adapter call to settle. */
export const LAYOUT_SHUTDOWN_IDLE_MS = 1_000;
const HOST_INSTANCE_TIMEOUT_MS = 1_000;
const MAX_DESCENDANT_VIEWS = 64;

// ---------------------------------------------------------------------------
// Injectable dependencies
// ---------------------------------------------------------------------------

export interface LayoutRuntimeDeps {
  /** The pane this Pi process runs in, for controllers created outside a launch. */
  resolveHost(signal?: AbortSignal): Promise<LayoutHost | undefined>;
  /** Server instance identity (the tmux server pid), when cheap to read. */
  hostInstance(host: LayoutHost): Promise<string | undefined>;
  hostInstanceSync(host: LayoutHost): string | undefined;
  /** Adapter override; undefined uses the registry adapter for the host. */
  adapter(host: LayoutHost): LayoutAdapter | undefined;
  clock: LayoutClock | undefined;
  onNotice(owner: string, notice: LayoutControllerNotice): void;
}

const TMUX_PID = /^[1-9][0-9]{0,9}$/u;

function tmuxPidArgs(host: LayoutHost): string[] {
  return [
    ...route(host),
    "display-message",
    "-p",
    "-t",
    host.hostPaneId,
    "#{pid}",
  ];
}

function validPid(output: string): string | undefined {
  const pid = output.trim();
  return TMUX_PID.test(pid) ? pid : undefined;
}

const DEFAULT_DEPS: LayoutRuntimeDeps = {
  async resolveHost(signal) {
    const current = await resolveCurrentMuxContextAsync(undefined, signal);
    if (current.kind !== "ready") return undefined;
    return layoutHostFromContext({ ...current.target, kind: "attached" });
  },
  async hostInstance(host) {
    if (host.mux !== "tmux") return undefined;
    try {
      return validPid(
        await execTmuxRunner.run(tmuxPidArgs(host), {
          timeoutMs: HOST_INSTANCE_TIMEOUT_MS,
        }),
      );
    } catch (error) {
      debugLog("warn", "layout_host_instance_failed", {
        error: error instanceof Error ? error.message : String(error),
      });
      return undefined;
    }
  },
  hostInstanceSync(host) {
    if (host.mux !== "tmux") return undefined;
    try {
      return validPid(
        execTmuxRunner.runSync(tmuxPidArgs(host), {
          timeoutMs: HOST_INSTANCE_TIMEOUT_MS,
        }),
      );
    } catch (error) {
      debugLog("warn", "layout_host_instance_failed", {
        error: error instanceof Error ? error.message : String(error),
      });
      return undefined;
    }
  },
  adapter: () => undefined,
  clock: undefined,
  onNotice(_owner, notice) {
    debugLog("info", "layout_notice", { code: notice.code });
  },
};

let deps: LayoutRuntimeDeps = DEFAULT_DEPS;

/**
 * Test seam: replace some dependencies. Without arguments, restore the
 * defaults and forget process-wide runtime state (host ownership, pending
 * creations and restores, descendant classifications).
 */
export function setLayoutRuntimeDepsForTests(
  overrides?: Partial<LayoutRuntimeDeps>,
): void {
  deps =
    overrides === undefined ? DEFAULT_DEPS : { ...DEFAULT_DEPS, ...overrides };
  if (overrides !== undefined) return;
  hostOwners().clear();
  creations().clear();
  pendingRestores().splice(0);
  descendants().views.clear();
  descendants().refreshing.clear();
}

// ---------------------------------------------------------------------------
// Ownership
// ---------------------------------------------------------------------------

function scopeSessionId(scope: SessionScope): string | undefined {
  try {
    const id = scope.sessionManager?.getSessionId?.();
    return typeof id === "string" && id.length > 0 ? id : undefined;
  } catch {
    return undefined;
  }
}

/** A scope that may own a layout: the root Pi session, not a child process. */
function isRootScope(scope: SessionScope): boolean {
  return (
    scope.lineageMode !== "child" &&
    scope.spawnTreeContext?.role !== "descendant"
  );
}

/** The live root scope whose session id is `owner`. */
function rootScopeForOwner(owner: string): SessionScope | undefined {
  return getStartedSessionScopes().find(
    (scope) => isRootScope(scope) && scopeSessionId(scope) === owner,
  );
}

function sameHost(a: LayoutHost, b: LayoutHost): boolean {
  return (
    a.mux === b.mux &&
    a.hostPaneId === b.hostPaneId &&
    a.server === b.server &&
    a.socketName === b.socketName &&
    a.session === b.session
  );
}

/**
 * Whether the `layout` setting is plainly off: no flag, override, or
 * persisted value names a preset. Reads only the flag, the owner's runtime
 * overrides, and the settings files, never the preset catalog, so the
 * common layouts-off path stays cheap. A value it cannot judge (another
 * preset id, or one the full resolver would reject) answers false and
 * leaves the decision to `settingsFor`.
 */
function layoutPlainlyOff(
  pi: ExtensionAPI,
  cwd: string | undefined,
  owner: string,
): boolean {
  const flag = readFlag(pi, LAYOUT_FLAG);
  if (flag !== undefined && flag !== false) return flag === "off";
  const candidates = [
    getRuntimeLayoutOverrides(owner)[LAYOUT_SETTING],
    ...readPersistedSettingScopes(
      cwd === undefined ? {} : { cwd },
      LAYOUT_SETTING,
    ).map(({ settings }) => settings[LAYOUT_SETTING]),
  ];
  const written = candidates.find(
    (value) => value !== undefined && value !== "",
  );
  return written === undefined || written === "off";
}

function settingsFor(
  pi: ExtensionAPI,
  cwd: string | undefined,
  owner: string,
  onInvalid?: (message: string) => void,
): LayoutSettings {
  return readLayoutSettingsWithStatus(
    pi,
    { ...(cwd === undefined ? {} : { cwd }), owner },
    onInvalid,
  ).settings;
}

// ---------------------------------------------------------------------------
// Agent source
// ---------------------------------------------------------------------------

function activityOf(
  status: InteractiveSubagentState["status"],
): AgentActivity | undefined {
  switch (status) {
    case "running":
      return "running";
    case "idle":
    case "unknown":
      return "idle";
    case "cancelled":
    case "exited":
      return undefined;
    default:
      return assertNever(status);
  }
}

/**
 * The engine's view of one interactive sub-agent on `host`'s backend, or
 * undefined when it is terminal or lives on another backend or server.
 */
export function agentViewForState(
  state: InteractiveSubagentState,
  host: LayoutHost,
): AgentView | undefined {
  if (state.mux !== host.mux) return undefined;
  if (
    host.server !== undefined &&
    state.muxServer !== undefined &&
    state.muxServer !== host.server
  ) {
    return undefined;
  }
  const activity = activityOf(state.status);
  if (activity === undefined || state.paneId.length === 0) return undefined;
  const kind: AgentKind =
    state.completionOwner === "workflow" ? "workflow-agent" : "standalone";
  return {
    key: state.id,
    kind,
    activity,
    visibility: state.layoutVisibility ?? "auto",
    paneId: state.paneId,
  };
}

const DESCENDANTS_KEY = Symbol.for("pi-subagentura.layout-descendants");

interface DescendantState {
  /** Each owner's last classification of its lineage descendants. */
  readonly views: Map<string, readonly AgentView[]>;
  /** Owners with a lineage read in flight. */
  readonly refreshing: Set<string>;
}

/**
 * On globalThis like the controller registry, so the module copies that
 * in-process sub-agent sessions load share one classification per owner.
 */
function descendants(): DescendantState {
  const holder = globalThis as typeof globalThis & {
    [DESCENDANTS_KEY]?: DescendantState;
  };
  return (holder[DESCENDANTS_KEY] ??= {
    views: new Map(),
    refreshing: new Set(),
  });
}

/** Extra agents of an owner, such as controller-owned viewer panes. */
export type LayoutExtraAgentSource = (owner: string) => readonly AgentView[];

let extraAgentSource: LayoutExtraAgentSource | undefined;

/**
 * Add agents that are not interactive registry entries (the viewer panes
 * the viewer launcher opens) to every owner's agent source.
 */
export function registerLayoutExtraAgentSource(
  source: LayoutExtraAgentSource,
): () => void {
  extraAgentSource = source;
  return () => {
    if (extraAgentSource === source) extraAgentSource = undefined;
  };
}

/** Agents of the root session `owner`, read on every controller run. */
export function layoutAgentSource(
  owner: string,
  host: LayoutHost,
): LayoutAgentSource {
  return () => {
    const scope = rootScopeForOwner(owner);
    // Throwing makes the controller skip this run instead of closing every
    // agent while a reload replaces the session scope.
    if (scope === undefined) throw new Error("layout owner is not live");
    const views: AgentView[] = [];
    const known = new Set<string>();
    for (const state of scope.interactiveStates.values()) {
      known.add(state.id);
      const view = agentViewForState(state, host);
      if (view !== undefined) views.push(view);
    }
    for (const view of [
      ...(extraAgentSource?.(owner) ?? []),
      ...(descendants().views.get(owner) ?? []),
    ]) {
      if (known.has(view.key)) continue;
      known.add(view.key);
      views.push(view);
    }
    return views;
  };
}

/**
 * Classify panes of the root's lineage descendants, so a descendant pane the
 * user drags into the host window is never mistaken for an unknown pane.
 */
async function refreshDescendants(
  owner: string,
  scope: SessionScope,
  host: LayoutHost,
): Promise<void> {
  const context = scope.spawnTreeContext;
  if (context === undefined || context.role !== "root") return;
  const { views: classified, refreshing } = descendants();
  if (refreshing.has(owner)) return;
  refreshing.add(owner);
  try {
    const store = await resolveLineageStorePaths(
      context.sessionRoot,
      context.rootId,
    );
    const projection = await projectLineageStore(
      store.nodesDir,
      hashLineageRoot(context.rootId),
      () => false,
    );
    const views: AgentView[] = [];
    for (const manifest of projection.manifests) {
      if (views.length >= MAX_DESCENDANT_VIEWS) break;
      // Direct children have no parent agent; they are registry entries.
      if (manifest.parentAgentId === undefined) continue;
      if (manifest.pane.backend !== host.mux) continue;
      views.push({
        key: manifest.agentId,
        kind: "descendant",
        activity: "running",
        visibility: "hidden",
        paneId: manifest.pane.paneId,
      });
    }
    classified.set(owner, views);
  } catch (error) {
    // A missing or unreadable lineage store keeps the last classification.
    debugLog("warn", "layout_descendants_unavailable", {
      error: error instanceof Error ? error.message : String(error),
    });
  } finally {
    refreshing.delete(owner);
  }
}

// ---------------------------------------------------------------------------
// Controllers
// ---------------------------------------------------------------------------

const CREATION_KEY = Symbol.for("pi-subagentura.layout-controller-creation");
const HOST_OWNERS_KEY = Symbol.for("pi-subagentura.layout-host-owners");

function hostKey(host: LayoutHost): string {
  return JSON.stringify([
    host.mux,
    host.server ?? "",
    host.socketName ?? "",
    host.session ?? "",
    host.hostPaneId,
  ]);
}

/** Which owner manages each host pane: one controller per pane. */
function hostOwners(): Map<string, string> {
  const holder = globalThis as typeof globalThis & {
    [HOST_OWNERS_KEY]?: Map<string, string>;
  };
  return (holder[HOST_OWNERS_KEY] ??= new Map());
}

/** Another owner's live controller already manages `host`. */
function hostTaken(host: LayoutHost, owner: string): boolean {
  const holder = hostOwners().get(hostKey(host));
  if (holder === undefined || holder === owner) return false;
  const controller = getLayoutController(holder);
  return controller !== undefined && sameHost(controller.host, host);
}

function creations(): Map<string, Promise<LayoutController | undefined>> {
  const holder = globalThis as typeof globalThis & {
    [CREATION_KEY]?: Map<string, Promise<LayoutController | undefined>>;
  };
  return (holder[CREATION_KEY] ??= new Map());
}

/** `work`'s value, or undefined once `ms` elapse or it rejects. */
function withTimeout<T>(work: Promise<T>, ms: number): Promise<T | undefined> {
  return new Promise<T | undefined>((resolve) => {
    const timer = setTimeout(() => resolve(undefined), Math.max(0, ms));
    timer.unref?.();
    void work.then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      () => {
        clearTimeout(timer);
        resolve(undefined);
      },
    );
  });
}

function newController(
  owner: string,
  pi: ExtensionAPI,
  cwd: string,
  host: LayoutHost,
  hostInstance: string | undefined,
): LayoutController {
  const adapter = deps.adapter(host);
  const clock = deps.clock;
  return new LayoutController({
    owner,
    host,
    pi,
    storage: { cwd },
    agents: layoutAgentSource(owner, host),
    store: new LayoutStateStore(cwd, owner).controller,
    ...(adapter === undefined ? {} : { adapter }),
    ...(clock === undefined ? {} : { clock }),
    ...(hostInstance === undefined ? {} : { hostInstance }),
    onNotice: (notice) => deps.onNotice(owner, notice),
  });
}

interface EnsureControllerOptions {
  readonly owner: string;
  readonly pi: ExtensionAPI;
  readonly cwd: string;
  readonly host: LayoutHost;
  /** The session generation that asked; a stale one never registers. */
  readonly scopeOwner: SessionOwnerToken;
}

/**
 * The owner's controller for `host`, creating, registering, and starting one
 * when needed. Concurrent callers share one creation, and the whole wait,
 * the server-instance probe plus the first run, is bounded by one
 * `LAYOUT_START_TIMEOUT_MS`; a probe that misses it leaves the instance
 * unknown. The creating session must still be live, under the same session
 * id, before the controller is registered and after its first run, or it is
 * disposed. A controller already bound to another host (a launch into a
 * different backend) is never replaced: that launch stays unmanaged. Never
 * throws.
 */
export async function ensureLayoutController(
  options: EnsureControllerOptions,
): Promise<LayoutController | undefined> {
  const { owner, host } = options;
  const existing = getLayoutController(owner);
  if (existing !== undefined) {
    return sameHost(existing.host, host) ? existing : undefined;
  }
  const pending = creations().get(owner);
  if (pending !== undefined) {
    const controller = await pending;
    return controller !== undefined && sameHost(controller.host, host)
      ? controller
      : undefined;
  }
  const deadline = Date.now() + LAYOUT_START_TIMEOUT_MS;
  const stillOwner = (): boolean => {
    const scope = resolveLiveSessionScope(options.scopeOwner);
    return scope !== undefined && scopeSessionId(scope) === owner;
  };
  const creation = (async () => {
    try {
      const hostInstance = await withTimeout(
        deps.hostInstance(host),
        deadline - Date.now(),
      );
      if (!stillOwner()) return undefined;
      const current = getLayoutController(owner);
      if (current !== undefined) {
        return sameHost(current.host, host) ? current : undefined;
      }
      if (hostTaken(host, owner)) return undefined;
      const controller = newController(
        owner,
        options.pi,
        options.cwd,
        host,
        hostInstance,
      );
      registerLayoutController(controller);
      hostOwners().set(hostKey(host), owner);
      await withTimeout(controller.start(), deadline - Date.now());
      if (!stillOwner()) {
        controller.dispose();
        return undefined;
      }
      return controller;
    } catch (error) {
      debugLog("error", "layout_controller_create_failed", {
        error: error instanceof Error ? error.message : String(error),
      });
      return undefined;
    }
  })();
  creations().set(owner, creation);
  try {
    return await creation;
  } finally {
    if (creations().get(owner) === creation) creations().delete(owner);
  }
}

/**
 * The controller for a root session's own pane, creating it when needed:
 * for commands and the supervisor overlay, which run outside a launch. Works
 * while layouts are off, so a command can turn them on. Undefined for child
 * sessions, detached Pi processes, and sessions without an id.
 */
export async function ensureSessionLayoutController(
  scope: SessionScope,
  signal?: AbortSignal,
): Promise<LayoutController | undefined> {
  try {
    const owner = scopeSessionId(scope);
    if (
      owner === undefined ||
      !isRootScope(scope) ||
      scope.lifecycle !== "started" ||
      getOrchestrationContext() !== undefined
    ) {
      return undefined;
    }
    const existing = getLayoutController(owner);
    if (existing !== undefined) return existing;
    // Capture the generation before waiting: a new session_start while the
    // host resolves must not get a controller registered for the old id.
    const scopeOwner = sessionOwner(scope);
    const host = await deps.resolveHost(signal);
    if (
      host === undefined ||
      scope.cwd === undefined ||
      resolveLiveSessionScope(scopeOwner) !== scope ||
      scopeSessionId(scope) !== owner
    ) {
      return undefined;
    }
    return await ensureLayoutController({
      owner,
      pi: scope.pi,
      cwd: scope.cwd,
      host,
      scopeOwner,
    });
  } catch (error) {
    debugLog("warn", "layout_session_controller_failed", {
      error: error instanceof Error ? error.message : String(error),
    });
    return undefined;
  }
}

/** Re-read whether a layout is active and update the tool's parameter text. */
export function syncLayoutGuidance(scope: SessionScope): void {
  const owner = scopeSessionId(scope);
  if (owner === undefined || !isRootScope(scope)) return;
  const controller = getLayoutController(owner);
  const enabled =
    controller !== undefined
      ? controller.status().enabled
      : !layoutPlainlyOff(scope.pi, scope.cwd, owner) &&
        settingsFor(scope.pi, scope.cwd, owner).preset !== undefined;
  updateLayoutGuidance(scope.pi, enabled);
}

// ---------------------------------------------------------------------------
// Launch
// ---------------------------------------------------------------------------

export interface LaunchLayoutRequest {
  readonly scope: SessionScope;
  /** Parent session id: whose controller and settings apply. */
  readonly owner: string | undefined;
  readonly context: MuxLaunchContext;
  /** The tool's `background`; undefined lets an active layout decide. */
  readonly background: boolean | undefined;
  readonly workflow: boolean;
  readonly spawnTreeContext: ParsedSpawnTreeContext | undefined;
  /** Settings location when the scope has no authoritative cwd. */
  readonly cwd: string;
}

export interface LaunchLayoutReservation {
  /** Pass to `createPane`; undefined keeps the launch's own behavior. */
  readonly placement: Placement | undefined;
  /** Create with the placement, retrying once without it on failure. */
  create<T extends Pick<PaneRef, "paneId">>(
    create: (placement: Placement | undefined) => T | Promise<T>,
  ): T | Promise<T>;
  /** Record the created pane; call right after `createPane` returns. */
  bind(pane: Pick<PaneRef, "paneId">): void;
  /**
   * The placement the created pane actually used: undefined before
   * creation, without a layout, or after the retry without placement.
   */
  applied(): Placement | undefined;
  /** End the reservation; always call in a `finally`. */
  release(): void;
}

export interface LaunchLayout {
  /** `background` for `createPane` when it gets no placement. */
  readonly background: boolean;
  /** The engine's visibility request; set only for managed launches. */
  readonly visibility?: VisibilityRequest;
  /** The child's own children are created hidden. */
  readonly managesChild: boolean;
  reserve(agentId: string): LaunchLayoutReservation;
  /** After registration: hand-off point for agents shown as viewers. */
  launched(state: InteractiveSubagentState): void;
}

const NO_RESERVATION: LaunchLayoutReservation = {
  placement: undefined,
  create: (create) => create(undefined),
  bind: () => undefined,
  applied: () => undefined,
  release: () => undefined,
};

function unmanaged(background: boolean): LaunchLayout {
  return {
    background,
    managesChild: false,
    reserve: () => NO_RESERVATION,
    launched: () => undefined,
  };
}

export type LayoutWorkflowViewerHook = (
  owner: string,
  state: InteractiveSubagentState,
) => void;

let workflowViewerHook: LayoutWorkflowViewerHook | undefined;

/**
 * Called for each process-backed workflow agent launched while
 * `layout-workflow-agents=viewer`; the viewer launcher registers here.
 */
export function registerLayoutWorkflowViewerHook(
  hook: LayoutWorkflowViewerHook,
): () => void {
  workflowViewerHook = hook;
  return () => {
    if (workflowViewerHook === hook) workflowViewerHook = undefined;
  };
}

function viewerCandidate(owner: string, background: boolean): LaunchLayout {
  return {
    ...unmanaged(background),
    launched: (state) => {
      try {
        workflowViewerHook?.(owner, state);
      } catch (error) {
        debugLog("warn", "layout_viewer_hook_failed", {
          error: error instanceof Error ? error.message : String(error),
        });
      }
    },
  };
}

function managed(
  controller: LayoutController,
  kind: AgentKind,
  visibility: VisibilityRequest,
  background: boolean,
): LaunchLayout {
  return {
    background,
    visibility,
    managesChild: true,
    launched: () => undefined,
    reserve(agentId) {
      const { token, placement } = controller.reserve(agentId, {
        kind,
        visibility,
        activity: "running",
      });
      let released = false;
      let used: Placement | undefined;
      let created = false;
      return {
        placement,
        create: (create) => {
          const tracked = async (attempt: Placement | undefined) => {
            const pane = await create(attempt);
            used = attempt;
            created = true;
            return pane;
          };
          return placement === undefined
            ? create(undefined)
            : createPaneWithPlacement(placement, tracked);
        },
        bind: (pane) => controller.bindReservation(token, pane),
        applied: () => (created ? used : undefined),
        release: () => {
          if (released) return;
          released = true;
          controller.release(token);
        },
      };
    },
  };
}

function launchVisibility(
  background: boolean | undefined,
  workflow: boolean,
): VisibilityRequest {
  if (workflow || background === undefined) return "auto";
  return background ? "hidden" : "visible";
}

function prepareFailed(error: unknown, background: boolean): LaunchLayout {
  debugLog("warn", "layout_launch_prepare_failed", {
    error: error instanceof Error ? error.message : String(error),
  });
  return unmanaged(background);
}

/**
 * Decide how a launch interacts with the layout. Unmanaged launches return
 * synchronously and keep today's `createPane` arguments exactly; only a
 * managed launch waits, boundedly, for its controller. Never throws:
 * launches never fail because of layout.
 */
export function prepareLaunchLayout(
  request: LaunchLayoutRequest,
): LaunchLayout | Promise<LaunchLayout> {
  const background = request.background !== false;
  try {
    // In-process sub-agent sessions never touch the parent's controller.
    if (getOrchestrationContext() !== undefined) return unmanaged(background);
    const context = request.spawnTreeContext;
    if (context?.role === "descendant" || !isRootScope(request.scope)) {
      // Children of an agent the root's layout manages start out of view
      // unless the caller explicitly asks to see them.
      return unmanaged(
        context?.layoutManaged === true && request.background === undefined
          ? true
          : background,
      );
    }
    const owner = request.owner;
    if (owner === undefined || !isLayoutStateOwner(owner)) {
      return unmanaged(background);
    }
    const host = layoutHostFromContext(request.context);
    if (host === undefined) return unmanaged(background);
    const cwd = request.scope.cwd ?? request.cwd;
    if (layoutPlainlyOff(request.scope.pi, cwd, owner)) {
      return unmanaged(background);
    }
    const settings = settingsFor(request.scope.pi, cwd, owner);
    if (settings.preset === undefined) return unmanaged(background);
    if (request.workflow && settings.workflowAgents !== "live") {
      return settings.workflowAgents === "viewer"
        ? viewerCandidate(owner, background)
        : unmanaged(background);
    }
    const kind: AgentKind = request.workflow ? "workflow-agent" : "standalone";
    const visibility = launchVisibility(request.background, request.workflow);
    return ensureLayoutController({
      owner,
      pi: request.scope.pi,
      cwd,
      host,
      scopeOwner: sessionOwner(request.scope),
    }).then(
      (controller) => {
        if (controller === undefined) return unmanaged(background);
        updateLayoutGuidance(request.scope.pi, true);
        return managed(controller, kind, visibility, background);
      },
      (error: unknown) => prepareFailed(error, background),
    );
  } catch (error) {
    return prepareFailed(error, background);
  }
}

// ---------------------------------------------------------------------------
// Change notifications (registries and the poller)
// ---------------------------------------------------------------------------

function ownerSessionId(owner: LayoutChangeOwner): string | undefined {
  if (owner === undefined) return undefined;
  if (typeof owner === "string") return owner;
  return sessionIdForOwner(owner as SessionOwnerToken);
}

setLayoutChangeHook((owner, reason) => {
  const sessionId = ownerSessionId(owner);
  const controller = getLayoutController(sessionId);
  if (controller === undefined || sessionId === undefined) return;
  controller.requestReconcile();
  if (reason !== "tick") return;
  const scope = rootScopeForOwner(sessionId);
  if (scope === undefined) return;
  // Settings are re-read on every tick: the controller's run re-reads them,
  // and the tool text follows the result.
  updateLayoutGuidance(scope.pi, controller.status().enabled);
  void refreshDescendants(sessionId, scope, controller.host);
});

// ---------------------------------------------------------------------------
// Session lifecycle
// ---------------------------------------------------------------------------

interface PendingRestore {
  readonly owner: string;
  readonly cwd: string;
  readonly host: LayoutHost;
  /** The disposed controller whose adapter call made the restore busy. */
  readonly controller?: LayoutController;
}

const PENDING_KEY = Symbol.for("pi-subagentura.layout-pending-restores");
/** Deferred restores kept at once; the oldest is dropped beyond this. */
const MAX_PENDING_RESTORES = 4;

function pendingRestores(): PendingRestore[] {
  const holder = globalThis as typeof globalThis & {
    [PENDING_KEY]?: PendingRestore[];
  };
  return (holder[PENDING_KEY] ??= []);
}

function storedHost(raw: unknown): LayoutHost | undefined {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    return undefined;
  }
  const value = raw as Record<string, unknown>;
  const text = (key: string): string | undefined => {
    const field = value[key];
    return typeof field === "string" && field.length > 0 && field.length <= 512
      ? field
      : undefined;
  };
  const mux = text("mux");
  const hostPaneId = text("hostPaneId");
  if (mux === undefined || hostPaneId === undefined) return undefined;
  const server = text("server");
  const socketName = text("socketName");
  const session = text("session");
  return {
    mux: mux as LayoutHost["mux"],
    hostPaneId,
    ...(server === undefined ? {} : { server }),
    ...(socketName === undefined ? {} : { socketName }),
    ...(session === undefined ? {} : { session }),
  };
}

/**
 * Restore a layout saved by an ended session (its panes are already gone),
 * then delete its entry. The controller validates the stored snapshot
 * against the host and server instance before anything is sent.
 */
function restoreStoredLayout(
  pi: ExtensionAPI,
  owner: string,
  cwd: string,
  knownHost?: LayoutHost,
): LayoutRestoreSyncResult | undefined {
  const store = new LayoutStateStore(cwd, owner);
  const host = knownHost ?? storedHost(store.read("controller"));
  let result: LayoutRestoreSyncResult | undefined;
  if (host !== undefined) {
    const controller = newController(
      owner,
      pi,
      cwd,
      host,
      deps.hostInstanceSync(host),
    );
    try {
      result = controller.restoreSync();
    } finally {
      controller.dispose();
    }
  }
  store.deleteEntry();
  return result;
}

/**
 * The owner still has work against the host: a controller being created,
 * or an adapter call of its disposed or live controller that has not
 * settled. Restoring now would race that work.
 */
function restoreBlocked(entry: PendingRestore): boolean {
  return (
    creations().has(entry.owner) ||
    entry.controller?.hasAdapterCallInFlight() === true ||
    getLayoutController(entry.owner)?.hasAdapterCallInFlight() === true
  );
}

function processPendingRestores(pi: ExtensionAPI): void {
  const queue = pendingRestores();
  const pending = queue.splice(0);
  for (const entry of pending) {
    if (restoreBlocked(entry)) {
      // Left for a later root start; the queue is bounded where it grows.
      queue.push(entry);
      debugLog("info", "layout_deferred_restore", { status: "deferred" });
      continue;
    }
    try {
      const result = restoreStoredLayout(
        pi,
        entry.owner,
        entry.cwd,
        entry.host,
      );
      debugLog("info", "layout_deferred_restore", {
        status: result?.status ?? "skipped",
      });
    } catch (error) {
      debugLog("warn", "layout_deferred_restore_failed", {
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }
}

export interface LayoutSessionStart {
  readonly scope: SessionScope;
  readonly reason: string | undefined;
  readonly cwd: string | undefined;
  readonly sessionId: string | undefined;
  /**
   * The session is not persisted, like the in-memory sessions in-process
   * sub-agents run in. Such a session never starts managing on its own; a
   * launch from it can still create a controller when it is a real root.
   */
  readonly ephemeral?: boolean;
  readonly onInvalid?: (message: string) => void;
}

/**
 * Root `session_start`, before rehydrate: finish restores an earlier fresh
 * transition could not complete, and bind this session's runtime overrides
 * to its entry in the layout state file.
 */
export function beginLayoutSession(start: LayoutSessionStart): void {
  const { scope, sessionId, cwd } = start;
  if (!isRootScope(scope) || cwd === undefined) return;
  try {
    // Every root start drains the restores that are no longer busy, even
    // when only in-memory (`--no-session`) sessions follow.
    processPendingRestores(scope.pi);
    if (sessionId === undefined || !isLayoutStateOwner(sessionId)) return;
    bindRuntimeLayoutOverrides(
      sessionId,
      start.reason,
      new LayoutStateStore(cwd, sessionId).overrides,
      start.onInvalid,
    );
  } catch (error) {
    debugLog("warn", "layout_session_begin_failed", {
      error: error instanceof Error ? error.message : String(error),
    });
  }
}

/**
 * Root `session_start`, after rehydrate: adopt a saved layout (startup,
 * reload, resume) or start managing when a layout is enabled. The controller
 * is created in the background; nothing happens with layouts off and no
 * saved state.
 */
export function activateLayoutSession(start: LayoutSessionStart): void {
  const { scope, sessionId, cwd } = start;
  if (!isRootScope(scope) || cwd === undefined || sessionId === undefined) {
    return;
  }
  if (!isLayoutStateOwner(sessionId) || start.ephemeral === true) return;
  try {
    // The one read at root start that reports ignored values to the TUI;
    // the poll tick and commands re-read them with debug logging only.
    const enabled =
      !layoutPlainlyOff(scope.pi, cwd, sessionId) &&
      settingsFor(scope.pi, cwd, sessionId, start.onInvalid).preset !==
        undefined;
    updateLayoutGuidance(scope.pi, enabled);
    const saved =
      start.reason === "startup" ||
      start.reason === "reload" ||
      start.reason === "resume"
        ? new LayoutStateStore(cwd, sessionId).read("controller") !== undefined
        : false;
    if (!enabled && !saved) return;
    void ensureSessionLayoutController(scope);
  } catch (error) {
    debugLog("warn", "layout_session_activate_failed", {
      error: error instanceof Error ? error.message : String(error),
    });
  }
}

export type LayoutSessionEndHook = (
  owner: string,
  reason: string | undefined,
) => void;

let sessionEndHook: LayoutSessionEndHook | undefined;

/**
 * Called first whenever a root session's layout is retired, for every
 * reason: the viewer launcher closes the session's viewer panes here,
 * before the controller is disposed or the original arrangement restored.
 */
export function registerLayoutSessionEndHook(
  hook: LayoutSessionEndHook,
): () => void {
  sessionEndHook = hook;
  return () => {
    if (sessionEndHook === hook) sessionEndHook = undefined;
  };
}

export interface LayoutShutdown {
  /** Bounded wait for an in-flight adapter call; fresh transitions only. */
  readonly ready: Promise<void> | undefined;
  /** Run after the session's panes were killed. Never throws. */
  finish(): void;
}

/**
 * Start retiring a session's layout. Every transition disposes the
 * controller, which saves its state. Fresh transitions (`new`, `fork`) then
 * restore the original arrangement once the session's panes are gone and
 * delete only this session's entry; `quit`, `reload`, and `resume` keep the
 * file for the next start. Runtime overrides are released except on reload,
 * whose next start reloads them.
 */
export function beginLayoutShutdown(input: {
  readonly scope: SessionScope;
  readonly reason: string | undefined;
  readonly cwd: string | undefined;
  /** False on the synchronous `session_start` replacement path. */
  readonly wait: boolean;
}): LayoutShutdown | undefined {
  const { scope, reason, cwd } = input;
  const owner = scopeSessionId(scope);
  if (owner === undefined || !isRootScope(scope)) return undefined;
  try {
    sessionEndHook?.(owner, reason);
  } catch (error) {
    debugLog("warn", "layout_session_end_hook_failed", {
      error: error instanceof Error ? error.message : String(error),
    });
  }
  const fresh = reason === "new" || reason === "fork";
  const controller = getLayoutController(owner);
  if (controller === undefined && !fresh && reason === "reload") {
    return undefined;
  }
  let ready: Promise<void> | undefined;
  try {
    controller?.dispose();
    if (controller !== undefined && fresh && input.wait) {
      ready = withTimeout(controller.whenIdle(), LAYOUT_SHUTDOWN_IDLE_MS).then(
        () => undefined,
      );
    }
  } catch (error) {
    debugLog("warn", "layout_shutdown_dispose_failed", {
      error: error instanceof Error ? error.message : String(error),
    });
  }
  descendants().views.delete(owner);
  return {
    ready,
    finish() {
      try {
        if (fresh && cwd !== undefined && isLayoutStateOwner(owner)) {
          finishFreshShutdown(scope.pi, owner, cwd, controller);
        }
      } catch (error) {
        debugLog("warn", "layout_shutdown_restore_failed", {
          error: error instanceof Error ? error.message : String(error),
        });
      }
      if (reason !== "reload") releaseRuntimeLayoutOverrides(owner);
    },
  };
}

function finishFreshShutdown(
  pi: ExtensionAPI,
  owner: string,
  cwd: string,
  controller: LayoutController | undefined,
): void {
  const store = new LayoutStateStore(cwd, owner);
  if (controller === undefined) {
    if (store.hasEntry()) restoreStoredLayout(pi, owner, cwd);
    return;
  }
  const result = controller.restoreSync();
  debugLog("info", "layout_shutdown_restore", {
    status: result.status,
    ...(result.status === "restored" ? {} : { reason: result.reason }),
  });
  if (result.status === "failed" && result.reason === "busy") {
    // Finish on the next session start, from the saved state.
    const pending = pendingRestores();
    pending.push({ owner, cwd, host: controller.host, controller });
    pending.splice(0, Math.max(0, pending.length - MAX_PENDING_RESTORES));
    return;
  }
  store.deleteEntry();
}
