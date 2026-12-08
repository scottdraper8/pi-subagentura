/**
 * Drives a `LayoutController` the way the launch path will: reserve, create
 * the pane where the reservation says (the exact argv `createPane` uses for a
 * placement hint), bind, release in `finally`, and report agents through the
 * registry-backed agent source. Works against the tmux simulator and against
 * a real private tmux server.
 */

import type {
  AgentActivity,
  AgentKind,
  AgentView,
  Placement,
  VisibilityRequest,
} from "../../src/layout-core";
import type { LayoutHost } from "../../src/layout-adapter-contract";
import {
  LayoutController,
  createPaneWithPlacement,
  type LayoutControllerOptions,
} from "../../src/layout-controller";
import type { TmuxRunner } from "../../src/layout-adapters/tmux";
import { tmuxPlacementSplitArgs } from "../../src/multiplexer-tmux";

export interface LaunchOptions {
  readonly kind?: AgentKind;
  readonly visibility?: VisibilityRequest;
  /** Make the (first) placed creation fail. */
  readonly failPlaced?: boolean;
  /** Make every creation fail. */
  readonly failAll?: boolean;
}

export const fakePi = {
  getFlag: () => undefined,
} as unknown as LayoutControllerOptions["pi"];

export class ControllerDriver {
  readonly views = new Map<string, AgentView>();
  readonly panes = new Map<string, string>();
  /** Placement each launch passed to pane creation, in order. */
  readonly placements: (Placement | undefined)[] = [];
  readonly controller: LayoutController;

  constructor(
    readonly runner: TmuxRunner,
    readonly host: LayoutHost,
    options: Omit<LayoutControllerOptions, "host" | "pi" | "agents"> & {
      readonly pi?: LayoutControllerOptions["pi"];
    },
  ) {
    this.controller = new LayoutController({
      pi: fakePi,
      ...options,
      host,
      agents: () => [...this.views.values()],
    });
  }

  private socket(): string[] {
    if (this.host.server !== undefined) return ["-S", this.host.server];
    return this.host.socketName === undefined
      ? []
      : ["-L", this.host.socketName];
  }

  private createArgs(key: string, placement: Placement | undefined): string[] {
    if (placement?.kind === "split" || placement?.kind === "split-focused") {
      return tmuxPlacementSplitArgs(
        placement,
        { cwd: "/", parentPane: this.host.hostPaneId },
        undefined,
      );
    }
    return ["new-window", "-d", "-n", `agent-${key}`, "-P", "-F", "#{pane_id}"];
  }

  async create(
    key: string,
    placement: Placement | undefined,
    options: LaunchOptions,
  ): Promise<{ paneId: string }> {
    this.placements.push(placement);
    if (options.failAll === true) throw new Error("launch failed");
    if (options.failPlaced === true && placement !== undefined) {
      throw new Error("placed creation failed");
    }
    const args = [...this.socket(), ...this.createArgs(key, placement)];
    const paneId = (await this.runner.run(args, { timeoutMs: 5_000 })).trim();
    return { paneId };
  }

  /** Launch without waiting for the controller. */
  async launchOnly(key: string, options: LaunchOptions = {}): Promise<void> {
    const kind = options.kind ?? "standalone";
    const visibility = options.visibility ?? "auto";
    const reservation = this.controller.reserve(key, { kind, visibility });
    try {
      const pane = await createPaneWithPlacement(
        reservation.placement,
        (placement) => this.create(key, placement, options),
      );
      this.controller.bindReservation(reservation.token, pane);
      this.panes.set(key, pane.paneId);
      this.views.set(key, {
        key,
        kind,
        activity: "running",
        visibility,
        paneId: pane.paneId,
      });
    } finally {
      this.controller.release(reservation.token);
    }
  }

  async launch(key: string, options: LaunchOptions = {}): Promise<void> {
    await this.launchOnly(key, options);
    await this.controller.whenIdle();
  }

  async setActivity(key: string, activity: AgentActivity): Promise<void> {
    const view = this.views.get(key);
    if (view === undefined) throw new Error(`unknown agent ${key}`);
    this.views.set(key, { ...view, activity });
    this.controller.requestReconcile();
    await this.controller.whenIdle();
  }

  async close(key: string): Promise<void> {
    const paneId = this.panes.get(key);
    if (paneId !== undefined) {
      await this.runner.run([...this.socket(), "kill-pane", "-t", paneId], {
        timeoutMs: 5_000,
      });
    }
    this.panes.delete(key);
    this.views.delete(key);
    this.controller.requestReconcile();
    await this.controller.whenIdle();
  }

  /** Kill every agent pane without telling the controller. */
  async killAll(): Promise<void> {
    for (const paneId of this.panes.values()) {
      await this.runner.run([...this.socket(), "kill-pane", "-t", paneId], {
        timeoutMs: 5_000,
      });
    }
    this.panes.clear();
  }

  pane(key: string): string {
    const paneId = this.panes.get(key);
    if (paneId === undefined) throw new Error(`no pane for ${key}`);
    return paneId;
  }

  stateOf(key: string): string | undefined {
    return this.controller
      .status()
      .assignments.find((assignment) => assignment.key === key)?.status.state;
  }

  visibleKeys(): string[] {
    return this.controller
      .status()
      .assignments.flatMap((assignment) =>
        assignment.status.state === "visible"
          ? [[assignment.status.slot, assignment.key] as const]
          : [],
      )
      .sort((a, b) => a[0] - b[0])
      .map(([, key]) => key);
  }
}
