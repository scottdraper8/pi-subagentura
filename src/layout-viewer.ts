/**
 * Read-only viewer panes for agents that have no pane of their own.
 *
 * A viewer is a controller-owned layout agent (`in-process-viewer`,
 * `workflow-viewer`, or `artifact-viewer`): the launcher reserves a position
 * with the session's layout controller, creates the pane with that
 * placement, binds it, and releases the reservation in a `finally`, like an
 * interactive launch. The pane runs the viewer script, which renders what
 * the session's feed server (layout-viewer-source.ts) streams.
 *
 * Viewers have no completion protocol and are never written to
 * subagentura-state.json. The engine ranks them below every live agent, and
 * they count against the visible cap. Because the feed lives in the parent
 * process, every viewer closes when its session ends for any reason
 * (including reload), when its source goes away or stays settled for a
 * while, when its viewer stops connecting, or when the gate turns off.
 *
 * Gate: viewers need an active layout plus `layout-viewers`. `in-process`
 * allows in-process jobs and workflow job progress; `all` also allows
 * artifact viewers of process-backed and descendant agents. A process-backed
 * workflow agent also gets an artifact viewer while
 * `layout-workflow-agents=viewer`. With the gate off nothing listens and
 * nothing is created.
 */

import { homedir } from "node:os";
import { assertNever } from "./assert-never";
import { debugLog } from "./helpers";
import type { InteractiveSubagentState } from "./interactive-tmux";
import type { LayoutHost } from "./layout-adapter-contract";
import {
  readLayoutSettingsWithStatus,
  type LayoutSettings,
} from "./layout-config";
import {
  createPaneWithPlacement,
  getLayoutController,
  type LayoutController,
} from "./layout-controller";
import type { AgentKind, AgentView, Placement } from "./layout-core";
import { notifyLayoutChange } from "./layout-hooks";
import {
  ensureSessionLayoutController,
  registerLayoutExtraAgentSource,
  registerLayoutSessionEndHook,
  registerLayoutWorkflowViewerHook,
} from "./layout-runtime";
import {
  ViewerFeedServer,
  artifactSnapshot,
  inProcessJobSnapshot,
  workflowJobSnapshot,
  type ViewerActivity,
  type ViewerFeedSource,
  type ViewerSnapshot,
} from "./layout-viewer-source";
import { getMux } from "./multiplexer";
import {
  safeSegment,
  submitMuxCommand,
  validateMuxLaunchContext,
  type Multiplexer,
  type MuxLaunchContext,
  type PaneRef,
} from "./multiplexer-contracts";
import {
  getStartedSessionScopes,
  sessionOwner,
  type SessionScope,
} from "./session-scope";
import { getWorkflowJobForOwner } from "./workflow-jobs";

/** Viewers one session may have open at once. */
export const MAX_VIEWERS_PER_OWNER = 8;
/** How often sources are read and streamed. */
export const VIEWER_TICK_MS = 500;
/** A viewer that has not authenticated by then is closed. */
export const VIEWER_CONNECT_TIMEOUT_MS = 20_000;
/** How long a viewer stays open after its source settles. */
export const VIEWER_LINGER_MS = 60_000;
/** How often the gate (settings and controller) is re-checked. */
export const VIEWER_GATE_CHECK_MS = 2_000;
/** Consecutive failed source reads after which a viewer is closed. */
export const MAX_VIEWER_SOURCE_FAILURES = 5;
/**
 * An artifact viewer whose content has not changed for this long, with no
 * settle event, is closed: its agent most likely died without one.
 */
export const VIEWER_STALE_MS = 10 * 60_000;

const SAFE_REF = /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/u;
const MAX_DIR_BYTES = 4096;

// ---------------------------------------------------------------------------
// Targets and keys
// ---------------------------------------------------------------------------

export type ViewerKind = "in-process" | "workflow" | "artifact";

export type ViewerTarget =
  | { readonly kind: "in-process"; readonly jobId: string }
  | { readonly kind: "workflow"; readonly workflowId: string }
  | {
      readonly kind: "artifact";
      /** The agent's id; names the viewer. */
      readonly agentId: string;
      /** Absolute artifact directory holding events.ndjson and output.md. */
      readonly artifactDir: string;
      readonly name?: string;
      /** A process-backed workflow agent of this session. */
      readonly workflowAgent?: boolean;
    };

const VIEWER_KEY_PREFIX = "viewer-";

function refOf(target: ViewerTarget): string {
  switch (target.kind) {
    case "in-process":
      return target.jobId;
    case "workflow":
      return target.workflowId;
    case "artifact":
      return target.agentId;
    default:
      return assertNever(target);
  }
}

function tagOf(kind: ViewerKind): string {
  switch (kind) {
    case "in-process":
      return "ip";
    case "workflow":
      return "wf";
    case "artifact":
      return "ar";
    default:
      return assertNever(kind);
  }
}

/** The layout agent key of the viewer for `kind` and `ref`. */
export function viewerKey(kind: ViewerKind, ref: string): string {
  return `${VIEWER_KEY_PREFIX}${tagOf(kind)}-${ref}`;
}

const KINDS_BY_TAG: Readonly<Record<string, ViewerKind>> = {
  ip: "in-process",
  wf: "workflow",
  ar: "artifact",
};

/** The kind and source reference a viewer key names, if it is one. */
export function parseViewerKey(
  key: string,
): { readonly kind: ViewerKind; readonly ref: string } | undefined {
  const match = /^viewer-([a-z]{2})-(.+)$/u.exec(key);
  const kind = match === null ? undefined : KINDS_BY_TAG[match[1]!];
  return kind === undefined ? undefined : { kind, ref: match![2]! };
}

/** A readable name for a viewer's kind of source. */
export function viewerKindText(kind: ViewerKind): string {
  switch (kind) {
    case "in-process":
      return "in-process job";
    case "workflow":
      return "workflow";
    case "artifact":
      return "agent";
    default:
      return assertNever(kind);
  }
}

export function viewerAgentKind(kind: ViewerKind): AgentKind {
  switch (kind) {
    case "in-process":
      return "in-process-viewer";
    case "workflow":
      return "workflow-viewer";
    case "artifact":
      return "artifact-viewer";
    default:
      return assertNever(kind);
  }
}

function validTarget(target: ViewerTarget): boolean {
  const ref: unknown = refOf(target);
  if (typeof ref !== "string" || !SAFE_REF.test(ref)) return false;
  if (target.kind !== "artifact") return true;
  const dir: unknown = target.artifactDir;
  return (
    typeof dir === "string" &&
    dir.startsWith("/") &&
    Buffer.byteLength(dir, "utf8") <= MAX_DIR_BYTES &&
    !/[\u0000-\u001f\u007f]/u.test(dir)
  );
}

/** Whether the settings allow a viewer of `target`. */
export function viewerAllowed(
  settings: Pick<LayoutSettings, "preset" | "viewers" | "workflowAgents">,
  target: ViewerTarget,
): boolean {
  if (settings.preset === undefined) return false;
  switch (target.kind) {
    case "in-process":
    case "workflow":
      return settings.viewers !== "off";
    case "artifact":
      return (
        settings.viewers === "all" ||
        (target.workflowAgent === true && settings.workflowAgents === "viewer")
      );
    default:
      return assertNever(target);
  }
}

// ---------------------------------------------------------------------------
// Dependencies
// ---------------------------------------------------------------------------

export interface LayoutViewerDeps {
  controller(scope: SessionScope): Promise<LayoutController | undefined>;
  mux(host: LayoutHost): Multiplexer;
  settings(scope: SessionScope, owner: string): LayoutSettings;
  /** Base directory for feed sockets; undefined picks the temp directory. */
  readonly baseDir: string | undefined;
  readonly nodePath: string;
  now(): number;
  readonly tickMs: number;
  readonly connectTimeoutMs: number;
  readonly lingerMs: number;
  readonly gateCheckMs: number;
  readonly staleMs: number;
}

const DEFAULT_DEPS: LayoutViewerDeps = {
  controller: (scope) => ensureSessionLayoutController(scope),
  mux: (host) => getMux({ preference: host.mux }),
  settings: (scope, owner) =>
    readLayoutSettingsWithStatus(scope.pi, {
      ...(scope.cwd === undefined ? {} : { cwd: scope.cwd }),
      owner,
    }).settings,
  baseDir: undefined,
  nodePath: process.execPath,
  now: () => Date.now(),
  tickMs: VIEWER_TICK_MS,
  connectTimeoutMs: VIEWER_CONNECT_TIMEOUT_MS,
  lingerMs: VIEWER_LINGER_MS,
  gateCheckMs: VIEWER_GATE_CHECK_MS,
  staleMs: VIEWER_STALE_MS,
};

let deps: LayoutViewerDeps = DEFAULT_DEPS;

/**
 * Test seam. Without arguments, restore the defaults and close every
 * viewer this module still tracks.
 */
export function setLayoutViewerDepsForTests(
  overrides?: Partial<LayoutViewerDeps>,
): void {
  if (overrides === undefined) {
    for (const owner of [...owners.keys()]) closeOwnerViewers(owner);
    deps = DEFAULT_DEPS;
    return;
  }
  deps = { ...DEFAULT_DEPS, ...overrides };
}

// ---------------------------------------------------------------------------
// Registry
// ---------------------------------------------------------------------------

interface ViewerRecord {
  readonly id: string;
  readonly owner: string;
  readonly kind: AgentKind;
  readonly mux: Multiplexer;
  readonly pane: PaneRef;
  readonly openedAt: number;
  readonly source: ViewerFeedSource;
  readonly target: ViewerTarget;
  /** The source's own name (workflow or agent name), for labels. */
  readonly name: string | undefined;
  activity: ViewerActivity;
  settledAt: number | undefined;
  /** Consecutive failed source reads. */
  failures: number;
  /** The last content seen, and when it last changed. */
  content: string | undefined;
  changedAt: number;
}

interface OwnerViewers {
  readonly owner: string;
  readonly records: Map<string, ViewerRecord>;
  /** Keys whose open is in flight. */
  readonly opening: Set<string>;
  server: ViewerFeedServer | undefined;
  starting: Promise<ViewerFeedServer> | undefined;
  timer: ReturnType<typeof setInterval> | undefined;
  ticking: boolean;
  gateCheckedAt: number;
  /** The session ended; opens still in flight must not create anything. */
  ended: boolean;
}

/** An open that the session's end overtook. */
class ViewerSessionEnded extends Error {}

const owners = new Map<string, OwnerViewers>();

function ownerViewers(owner: string): OwnerViewers {
  let viewers = owners.get(owner);
  if (viewers === undefined) {
    viewers = {
      owner,
      records: new Map(),
      opening: new Set(),
      server: undefined,
      starting: undefined,
      timer: undefined,
      ticking: false,
      gateCheckedAt: 0,
      ended: false,
    };
    owners.set(owner, viewers);
  }
  return viewers;
}

function scopeSessionId(scope: SessionScope): string | undefined {
  try {
    const id = scope.sessionManager?.getSessionId?.();
    return typeof id === "string" && id.length > 0 ? id : undefined;
  } catch {
    return undefined;
  }
}

/** The live root session whose id is `owner`; child sessions never own viewers. */
function rootScopeForOwner(owner: string): SessionScope | undefined {
  return getStartedSessionScopes().find(
    (scope) =>
      scope.lineageMode !== "child" &&
      scope.spawnTreeContext?.role !== "descendant" &&
      scopeSessionId(scope) === owner,
  );
}

/** Views of `owner`'s open viewers, for the layout's agent source. */
export function viewerAgentViews(owner: string): AgentView[] {
  const viewers = owners.get(owner);
  if (viewers === undefined) return [];
  return [...viewers.records.values()].map((record) => ({
    key: record.id,
    kind: record.kind,
    activity: record.activity,
    visibility: "auto",
    paneId: record.pane.paneId,
  }));
}

/** Ids of `owner`'s open viewers. */
export function listViewers(owner: string): string[] {
  return [...(owners.get(owner)?.records.keys() ?? [])];
}

/** Whether session `owner` has the viewer `id` open. */
export function hasViewer(owner: string, id: string): boolean {
  return owners.get(owner)?.records.has(id) === true;
}

/** The source name of `owner`'s viewer `id`, while it is open. */
export function viewerSourceName(
  owner: string,
  id: string,
): string | undefined {
  return owners.get(owner)?.records.get(id)?.name;
}

/** The feed server of `owner`, while one runs; for tests and diagnostics. */
export function viewerFeedServer(owner: string): ViewerFeedServer | undefined {
  return owners.get(owner)?.server;
}

// ---------------------------------------------------------------------------
// Sources
// ---------------------------------------------------------------------------

function sourceFor(owner: string, target: ViewerTarget): ViewerFeedSource {
  switch (target.kind) {
    case "in-process":
      return async () => {
        const job = rootScopeForOwner(owner)?.inProcessJobs.get(target.jobId);
        return job === undefined ? undefined : inProcessJobSnapshot(job);
      };
    case "workflow":
      return async () => {
        const scope = rootScopeForOwner(owner);
        const job =
          scope === undefined
            ? undefined
            : getWorkflowJobForOwner(target.workflowId, sessionOwner(scope));
        return job === undefined ? undefined : workflowJobSnapshot(job);
      };
    case "artifact": {
      const label = target.name ?? target.agentId;
      const title = `agent ${label} (${target.agentId.slice(0, 16)})`;
      return async () => {
        // A workflow agent's viewer ends with its registry entry.
        if (
          target.workflowAgent === true &&
          rootScopeForOwner(owner)?.interactiveStates.has(target.agentId) !==
            true
        ) {
          return undefined;
        }
        return artifactSnapshot(target.artifactDir, title);
      };
    }
    default:
      return assertNever(target);
  }
}

function sourceName(
  scope: SessionScope,
  target: ViewerTarget,
): string | undefined {
  switch (target.kind) {
    case "in-process":
      return undefined;
    case "workflow":
      return getWorkflowJobForOwner(target.workflowId, sessionOwner(scope))
        ?.name;
    case "artifact":
      return target.name;
    default:
      return assertNever(target);
  }
}

// ---------------------------------------------------------------------------
// Opening
// ---------------------------------------------------------------------------

export type OpenViewerFailure =
  /** The target is malformed. */
  | "invalid"
  /** No live root session has this id. */
  | "no-session"
  /** Layouts are off, or the session has no controller. */
  | "layout-off"
  /** The viewer settings do not allow this viewer. */
  | "viewers-off"
  | "limit"
  /** The job, workflow, or artifact does not exist. */
  | "not-found"
  /** The host cannot be addressed for a new pane. */
  | "unsupported"
  | "failed";

export type OpenViewerResult =
  | { readonly ok: true; readonly id: string; readonly existing: boolean }
  | { readonly ok: false; readonly reason: OpenViewerFailure };

function fail(reason: OpenViewerFailure): OpenViewerResult {
  return { ok: false, reason };
}

/** The attached launch context of the controller's host pane. */
function launchContextFor(host: LayoutHost): MuxLaunchContext | undefined {
  const context = {
    kind: "attached",
    mux: host.mux,
    paneId: host.hostPaneId,
    ...(host.server === undefined ? {} : { server: host.server }),
    ...(host.socketName === undefined ? {} : { socketName: host.socketName }),
    ...(host.session === undefined ? {} : { session: host.session }),
  } as MuxLaunchContext;
  try {
    validateMuxLaunchContext(host.mux, context);
    return context;
  } catch {
    // A host this module cannot address gets no viewer, never a guess.
    return undefined;
  }
}

async function feedFor(viewers: OwnerViewers): Promise<ViewerFeedServer> {
  if (viewers.server !== undefined && !viewers.server.isClosed) {
    return viewers.server;
  }
  viewers.starting ??= ViewerFeedServer.start({
    ...(deps.baseDir === undefined ? {} : { baseDir: deps.baseDir }),
    nodePath: deps.nodePath,
    onDisconnect: (id) => {
      const record = viewers.records.get(id);
      if (record !== undefined) closeRecord(viewers, record, true);
    },
  });
  try {
    const server = await viewers.starting;
    if (viewers.ended) {
      server.closeSync();
      throw new ViewerSessionEnded();
    }
    viewers.server = server;
    return server;
  } finally {
    viewers.starting = undefined;
  }
}

/**
 * Open a read-only viewer pane for `target` in `owner`'s layout. Resolves
 * with the existing viewer when one is open. Never throws; with the gate
 * off nothing is created.
 */
export async function openViewer(
  owner: string,
  target: ViewerTarget,
): Promise<OpenViewerResult> {
  if (!validTarget(target)) return fail("invalid");
  const id = viewerKey(target.kind, refOf(target));
  if (hasViewer(owner, id) || owners.get(owner)?.opening.has(id) === true) {
    return { ok: true, id, existing: true };
  }
  try {
    const scope = rootScopeForOwner(owner);
    if (scope === undefined) return fail("no-session");
    const settings = deps.settings(scope, owner);
    if (settings.preset === undefined) return fail("layout-off");
    if (!viewerAllowed(settings, target)) return fail("viewers-off");
    const viewers = owners.get(owner);
    if (
      (viewers?.records.size ?? 0) + (viewers?.opening.size ?? 0) >=
      MAX_VIEWERS_PER_OWNER
    ) {
      return fail("limit");
    }
    const source = sourceFor(owner, target);
    const first = await source();
    if (first === undefined) return fail("not-found");
    return await launchViewer({ owner, scope, id, target, source, first });
  } catch (error) {
    debugLog("warn", "layout_viewer_open_failed", {
      error: error instanceof Error ? error.message : String(error),
    });
    return fail("failed");
  }
}

/** One viewer open that passed the checks in `openViewer`. */
interface ViewerLaunch {
  readonly owner: string;
  readonly scope: SessionScope;
  readonly id: string;
  readonly target: ViewerTarget;
  readonly source: ViewerFeedSource;
  readonly first: ViewerSnapshot;
}

async function launchViewer(launch: ViewerLaunch): Promise<OpenViewerResult> {
  const { owner, id } = launch;
  const viewers = ownerViewers(owner);
  if (hasViewer(owner, id) || viewers.opening.has(id)) {
    return { ok: true, id, existing: true };
  }
  viewers.opening.add(id);
  try {
    const controller = await deps.controller(launch.scope);
    assertViewersLive(viewers);
    if (controller === undefined || !controller.settingsEnabled) {
      return fail("layout-off");
    }
    const context = launchContextFor(controller.host);
    if (context === undefined) return fail("unsupported");
    await openViewerPane(launch, viewers, controller, context);
    ensureTimer(viewers);
    notifyLayoutChange(owner, "registered");
    return { ok: true, id, existing: false };
  } catch (error) {
    if (error instanceof ViewerSessionEnded) return fail("no-session");
    throw error;
  } finally {
    viewers.opening.delete(id);
    retireIfEmpty(viewers);
  }
}

function assertViewersLive(viewers: OwnerViewers): void {
  if (viewers.ended) throw new ViewerSessionEnded();
}

/**
 * Create the viewer's pane in its reserved place, register its record, and
 * type the launch command. Undoes all of it when any step fails.
 */
async function openViewerPane(
  launch: ViewerLaunch,
  viewers: OwnerViewers,
  controller: LayoutController,
  context: MuxLaunchContext,
): Promise<void> {
  const { id, first } = launch;
  const mux = deps.mux(controller.host);
  const feed = await feedFor(viewers);
  const kind = viewerAgentKind(launch.target.kind);
  const files = feed.issue(id);
  const reservation = controller.reserve(id, {
    kind,
    visibility: "auto",
    activity: first.activity,
  });
  let pane: PaneRef | undefined;
  let record: ViewerRecord | undefined;
  // The launch command is still current while this open's record stands.
  const current = (): void => {
    if (viewers.ended || viewers.records.get(id) !== record) {
      throw new ViewerSessionEnded();
    }
  };
  try {
    pane = await createViewerPane(launch, mux, context, reservation.placement);
    controller.bindReservation(reservation.token, pane);
    assertViewersLive(viewers);
    record = newViewerRecord(launch, kind, mux, pane);
    viewers.records.set(id, record);
    feed.publish(id, first);
    await submitLaunch(mux, pane, files.command, current);
    current();
  } catch (error) {
    viewers.records.delete(id);
    feed.end(id);
    if (pane !== undefined) killQuietly(mux, pane);
    throw error;
  } finally {
    controller.release(reservation.token);
  }
}

function createViewerPane(
  launch: ViewerLaunch,
  mux: Multiplexer,
  context: MuxLaunchContext,
  reserved: Placement | undefined,
): Promise<PaneRef> {
  const name = safeSegment(`viewer-${refOf(launch.target).slice(0, 16)}`);
  return createPaneWithPlacement(reserved, (placement) =>
    mux.createPane({
      name,
      cwd: launch.scope.cwd ?? homedir(),
      // Without a placement a viewer starts out of view, never as a split.
      background: true,
      context,
      windowName: name,
      ...(placement === undefined ? {} : { placement }),
    }),
  );
}

function newViewerRecord(
  launch: ViewerLaunch,
  kind: AgentKind,
  mux: Multiplexer,
  pane: PaneRef,
): ViewerRecord {
  const { first } = launch;
  const now = deps.now();
  return {
    id: launch.id,
    owner: launch.owner,
    kind,
    mux,
    pane,
    openedAt: now,
    source: launch.source,
    target: launch.target,
    name: sourceName(launch.scope, launch.target),
    activity: first.activity,
    settledAt: first.activity === "idle" ? now : undefined,
    failures: 0,
    content: undefined,
    changedAt: now,
  };
}

async function submitLaunch(
  mux: Multiplexer,
  pane: PaneRef,
  command: string,
  assertCurrent: () => void,
): Promise<void> {
  if (mux.sendLaunchCommand !== undefined) {
    await mux.sendLaunchCommand(
      pane.paneId,
      command,
      pane.server,
      assertCurrent,
    );
    return;
  }
  submitMuxCommand(
    mux,
    pane.paneId,
    command,
    pane.session,
    ...(pane.server === undefined ? [] : ([pane.server] as [string])),
  );
}

function killQuietly(mux: Multiplexer, pane: PaneRef): void {
  try {
    mux.killPane(
      pane.paneId,
      pane.session,
      ...(pane.server === undefined ? [] : [pane.server]),
    );
  } catch (error) {
    // The pane may already be gone; the viewer exits with its feed anyway.
    debugLog("warn", "layout_viewer_kill_failed", {
      error: error instanceof Error ? error.message : String(error),
    });
  }
}

// ---------------------------------------------------------------------------
// Closing
// ---------------------------------------------------------------------------

function closeRecord(
  viewers: OwnerViewers,
  record: ViewerRecord,
  notify: boolean,
): void {
  if (viewers.records.get(record.id) !== record) return;
  viewers.records.delete(record.id);
  viewers.server?.end(record.id);
  killQuietly(record.mux, record.pane);
  if (notify) notifyLayoutChange(viewers.owner, "removed");
  retireIfEmpty(viewers);
}

/** Stop the timer and the feed once nothing is open or opening. */
function retireIfEmpty(viewers: OwnerViewers): void {
  if (viewers.ended) {
    shutDownOwner(viewers);
    return;
  }
  if (viewers.records.size > 0 || viewers.opening.size > 0) return;
  if (viewers.starting !== undefined) return;
  shutDownOwner(viewers);
}

/** Stop the timer, close the feed, and forget the session's entry. */
function shutDownOwner(viewers: OwnerViewers): void {
  if (viewers.timer !== undefined) clearInterval(viewers.timer);
  viewers.timer = undefined;
  viewers.server?.closeSync();
  viewers.server = undefined;
  if (owners.get(viewers.owner) === viewers) owners.delete(viewers.owner);
}

/** Close viewer `id` in whichever session has it open. */
export function closeViewer(id: string): boolean {
  for (const viewers of owners.values()) {
    const record = viewers.records.get(id);
    if (record !== undefined) {
      closeRecord(viewers, record, true);
      return true;
    }
  }
  return false;
}

/** Close every viewer of `owner` and remove its feed. Never throws. */
export function closeOwnerViewers(owner: string): void {
  const viewers = owners.get(owner);
  if (viewers === undefined) return;
  // Opens still in flight see this and create nothing more.
  viewers.ended = true;
  for (const record of [...viewers.records.values()]) {
    try {
      closeRecord(viewers, record, false);
    } catch (error) {
      debugLog("warn", "layout_viewer_close_failed", {
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }
  retireIfEmpty(viewers);
}

// ---------------------------------------------------------------------------
// Streaming
// ---------------------------------------------------------------------------

function ensureTimer(viewers: OwnerViewers): void {
  if (viewers.timer !== undefined || viewers.records.size === 0) return;
  viewers.timer = setInterval(() => {
    tickViewers(viewers).catch((error: unknown) => {
      debugLog("warn", "layout_viewer_tick_failed", {
        error: error instanceof Error ? error.message : String(error),
      });
    });
  }, deps.tickMs);
  // Viewers never keep the Pi process alive.
  viewers.timer.unref?.();
}

/** Close the viewers the gate no longer allows. */
function enforceGate(viewers: OwnerViewers): void {
  const scope = rootScopeForOwner(viewers.owner);
  const controller = getLayoutController(viewers.owner);
  let settings: LayoutSettings | undefined;
  if (scope !== undefined && controller?.settingsEnabled === true) {
    settings = deps.settings(scope, viewers.owner);
  }
  for (const record of [...viewers.records.values()]) {
    if (settings === undefined || !viewerAllowed(settings, record.target)) {
      closeRecord(viewers, record, true);
    }
  }
}

/** One streaming pass: read sources, publish, and close what ended. */
async function tickViewers(viewers: OwnerViewers): Promise<void> {
  if (viewers.ticking) return;
  viewers.ticking = true;
  try {
    const now = deps.now();
    if (now - viewers.gateCheckedAt >= deps.gateCheckMs) {
      viewers.gateCheckedAt = now;
      enforceGate(viewers);
    }
    for (const record of [...viewers.records.values()]) {
      await tickRecord(viewers, record, now);
    }
  } finally {
    viewers.ticking = false;
  }
}

async function tickRecord(
  viewers: OwnerViewers,
  record: ViewerRecord,
  now: number,
): Promise<void> {
  let snapshot;
  try {
    snapshot = await record.source();
  } catch (error) {
    // A briefly unreadable source keeps its frame; one that keeps failing
    // is closed.
    debugLog("warn", "layout_viewer_source_failed", {
      error: error instanceof Error ? error.message : String(error),
    });
    record.failures += 1;
    if (record.failures >= MAX_VIEWER_SOURCE_FAILURES) {
      closeRecord(viewers, record, true);
    }
    return;
  }
  record.failures = 0;
  if (viewers.records.get(record.id) !== record) return;
  if (snapshot === undefined) {
    closeRecord(viewers, record, true);
    return;
  }
  const content = `${snapshot.status}\n${snapshot.body}`;
  if (content !== record.content) {
    record.content = content;
    record.changedAt = now;
  } else if (
    record.target.kind === "artifact" &&
    snapshot.activity === "running" &&
    now - record.changedAt >= deps.staleMs
  ) {
    closeRecord(viewers, record, true);
    return;
  }
  if (snapshot.activity !== record.activity) {
    record.activity = snapshot.activity;
    record.settledAt = snapshot.activity === "idle" ? now : undefined;
    notifyLayoutChange(viewers.owner, "status");
  }
  if (
    record.settledAt !== undefined &&
    now - record.settledAt >= deps.lingerMs
  ) {
    closeRecord(viewers, record, true);
    return;
  }
  const feed = viewers.server;
  if (feed === undefined) return;
  feed.publish(record.id, snapshot);
  if (
    !feed.claimed(record.id) &&
    now - record.openedAt >= deps.connectTimeoutMs
  ) {
    closeRecord(viewers, record, true);
  }
}

/** Run one streaming pass for `owner` now; for tests. */
export async function tickOwnerViewers(owner: string): Promise<void> {
  const viewers = owners.get(owner);
  if (viewers !== undefined) await tickViewers(viewers);
}

// ---------------------------------------------------------------------------
// Registration
// ---------------------------------------------------------------------------

function workflowAgentViewer(
  owner: string,
  state: InteractiveSubagentState,
): void {
  void openViewer(owner, {
    kind: "artifact",
    agentId: state.id,
    artifactDir: state.artifactDir,
    name: state.name,
    workflowAgent: true,
  }).then((result) => {
    if (!result.ok) {
      debugLog("info", "layout_workflow_viewer_skipped", {
        reason: result.reason,
      });
    }
  });
}

/**
 * Install the viewer launcher into the layout runtime: viewer panes join
 * the layout's agents, process-backed workflow agents get viewers while
 * `layout-workflow-agents=viewer`, and a session's viewers close when it
 * ends. Returns a function that removes all three hooks.
 */
export function registerLayoutViewers(): () => void {
  const removers = [
    registerLayoutExtraAgentSource(viewerAgentViews),
    registerLayoutWorkflowViewerHook(workflowAgentViewer),
    registerLayoutSessionEndHook((owner) => closeOwnerViewers(owner)),
  ];
  return () => {
    for (const remove of removers) remove();
  };
}
