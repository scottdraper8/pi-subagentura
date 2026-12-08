/**
 * End-to-end layout loop over the tmux adapter: the layout engine reduces
 * events, the reconciler plans against the adapter's observation, and the
 * adapter applies the plan to a tmux server (the simulator or a real private
 * server).
 * Panes are created with the exact `split-window` argv `createPane` uses for
 * a placement hint.
 */

import {
  initialLayoutState,
  reduce,
  type AgentActivity,
  type DesiredLayout,
  type LayoutCapabilities,
  type LayoutConfig,
  type LayoutEvent,
  type LayoutOp,
  type LayoutState,
  type Placement,
} from "../../src/layout-core";
import {
  driftEvents,
  plan,
  recordApplied,
  type AppliedLayout,
} from "../../src/layout-reconciler";
import {
  journalFromOutcomes,
  type AdapterObservation,
  type LayoutHost,
  type LayoutSnapshot,
  type OpOutcome,
} from "../../src/layout-adapter-contract";
import {
  TmuxLayoutAdapter,
  type TmuxRunner,
} from "../../src/layout-adapters/tmux";
import { tmuxPlacementSplitArgs } from "../../src/multiplexer-tmux";

export interface HarnessStep {
  readonly event: LayoutEvent;
  readonly desired: DesiredLayout;
  readonly ops: readonly LayoutOp[];
  readonly outcomes: readonly OpOutcome[];
  readonly drifted: boolean;
}

export class TmuxLayoutHarness {
  state: LayoutState;
  desired?: DesiredLayout;
  last?: AppliedLayout;
  now = 1_000;
  readonly panes = new Map<string, string>();
  readonly steps: HarnessStep[] = [];

  private constructor(
    readonly runner: TmuxRunner,
    readonly adapter: TmuxLayoutAdapter,
    readonly host: LayoutHost,
    readonly config: LayoutConfig,
    readonly caps: LayoutCapabilities,
    readonly snapshot: LayoutSnapshot,
    observation: AdapterObservation,
  ) {
    this.state = initialLayoutState({
      hostPaneId: host.hostPaneId,
      hostSize: observation.hostSize,
    });
  }

  static async create(
    runner: TmuxRunner,
    host: LayoutHost,
    config: LayoutConfig,
  ): Promise<TmuxLayoutHarness> {
    const adapter = new TmuxLayoutAdapter({ runner });
    const caps = await adapter.capabilities(host);
    const snap = await adapter.snapshot({ host });
    if (!snap.ok) throw new Error(`snapshot failed: ${snap.reason}`);
    const seen = await adapter.observe({
      host,
      managed: [],
      snapshot: snap.snapshot,
    });
    if (!seen.ok) throw new Error(`observe failed: ${seen.reason}`);
    return new TmuxLayoutHarness(
      runner,
      adapter,
      host,
      config,
      caps,
      snap.snapshot,
      seen.observation,
    );
  }

  get managed(): string[] {
    return [...this.panes.values()];
  }

  async observe(): Promise<AdapterObservation> {
    const result = await this.adapter.observe({
      host: this.host,
      managed: this.managed,
      snapshot: this.snapshot,
    });
    if (!result.ok) throw new Error(`observe failed: ${result.reason}`);
    return result.observation;
  }

  private reduce(event: LayoutEvent): DesiredLayout {
    const result = reduce(this.state, event, this.config, this.caps, this.now);
    this.state = result.state;
    this.desired = result.desired;
    return result.desired;
  }

  /** Reduce, observe, plan, then adopt drift or apply through the adapter. */
  async step(event: LayoutEvent, advanceMs = 0): Promise<HarnessStep> {
    this.now += advanceMs;
    let desired = this.reduce(event);
    const observed = await this.observe();
    if (observed.manual !== undefined) {
      desired = this.reduce({ type: "observedDrift", drift: "structural" });
    }
    const planned = plan(desired, observed, this.caps, this.last, []);
    if (planned.drift.length > 0 || observed.manual !== undefined) {
      for (const follow of driftEvents(planned.drift, desired)) {
        desired = this.reduce(follow);
      }
      this.last = recordApplied(observed, [], desired, this.last, {
        adoptUnknown: true,
      });
      const record = { event, desired, ops: [], outcomes: [], drifted: true };
      this.steps.push(record);
      return record;
    }
    const { outcomes } = await this.adapter.apply({
      host: this.host,
      ops: planned.ops,
      managed: this.managed,
      snapshot: this.snapshot,
      expectFingerprint: observed.fingerprint,
    });
    const applied = journalFromOutcomes(outcomes)
      .filter((entry) => entry.outcome === "applied")
      .map((entry) => entry.op);
    if (applied.some((op) => op.kind === "restore")) {
      desired = this.reduce({ type: "restoreCompleted" });
    }
    this.last = recordApplied(
      await this.observe(),
      applied,
      desired,
      this.last,
    );
    const record = {
      event,
      desired,
      ops: planned.ops,
      outcomes,
      drifted: false,
    };
    this.steps.push(record);
    return record;
  }

  private createArgs(name: string, placement: Placement | undefined): string[] {
    if (placement?.kind === "split" || placement?.kind === "split-focused") {
      return tmuxPlacementSplitArgs(
        placement,
        { cwd: "/", parentPane: this.host.hostPaneId },
        undefined,
      );
    }
    return ["new-window", "-d", "-n", name, "-P", "-F", "#{pane_id}"];
  }

  private socket(): string[] {
    if (this.host.server !== undefined) return ["-S", this.host.server];
    return this.host.socketName === undefined
      ? []
      : ["-L", this.host.socketName];
  }

  /** Spawn, create the pane where the reservation says, then bind it. */
  async launch(
    key: string,
    activity: AgentActivity = "running",
  ): Promise<void> {
    await this.step({
      type: "spawned",
      agent: { key, kind: "standalone", activity, visibility: "auto" },
    });
    const entry = this.state.agents.find((agent) => agent.key === key);
    const args = [
      ...this.socket(),
      ...this.createArgs(`agent-${key}`, entry?.reservation),
    ];
    const paneId = (await this.runner.run(args, { timeoutMs: 5_000 })).trim();
    this.panes.set(key, paneId);
    await this.step({ type: "reservationBound", key, paneId });
  }

  async close(key: string): Promise<void> {
    const paneId = this.panes.get(key);
    if (paneId === undefined) return;
    await this.runner.run([...this.socket(), "kill-pane", "-t", paneId], {
      timeoutMs: 5_000,
    });
    this.panes.delete(key);
    await this.step({ type: "closed", key });
  }
}
