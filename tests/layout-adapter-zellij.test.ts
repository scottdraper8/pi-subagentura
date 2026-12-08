import { describe, expect, it } from "vitest";
import { NO_LAYOUT_CAPABILITIES, type LayoutOp } from "../src/layout-core";
import type {
  LayoutHost,
  LayoutSnapshot,
} from "../src/layout-adapter-contract";
import {
  ZELLIJ_LAYOUT_MIN_VERSION,
  ZellijCommandError,
  ZellijLayoutAdapter,
  parseZellijVersion,
  zellijLayoutCapabilities,
  type ZellijRunner,
} from "../src/layout-adapters/zellij";
import { describeLayoutAdapterContract } from "./helpers/layout-adapter-contract-kit";

const SESSION = "pi-layout-test";

interface Pane {
  id: number;
  tab: number;
  x: number;
  y: number;
  w: number;
  h: number;
  plugin?: boolean;
  focused?: boolean;
  floating?: boolean;
  suppressed?: boolean;
  fullscreen?: boolean;
}

/** `zellij` CLI double: read-only listings; any other command is recorded. */
class FakeZellij {
  version = "zellij 0.44.3";
  extents = true;
  down = false;
  /** Leave `tab_id` out of one listing. */
  omitTabIds?: "panes" | "tabs";
  tabs = [
    { tab_id: 0, position: 0, active: true },
    { tab_id: 1, position: 1, active: false },
    { tab_id: 2, position: 2, active: false },
  ];
  panes: Pane[] = [
    // Status-bar plugin sharing the host's integer id.
    { id: 1, tab: 0, x: 0, y: 39, w: 120, h: 1, plugin: true },
    { id: 0, tab: 0, x: 0, y: 0, w: 40, h: 39 },
    { id: 1, tab: 0, x: 40, y: 0, w: 80, h: 39, focused: true },
  ];
  readonly calls: string[][] = [];
  readonly mutations: string[][] = [];
  private next = 10;

  readonly runner: ZellijRunner = {
    run: async (args, options) => {
      if (options.signal?.aborted === true) {
        throw new ZellijCommandError("aborted");
      }
      return this.exec(args);
    },
    runSync: (args) => this.exec(args),
  };

  exec(args: readonly string[]): string {
    this.calls.push([...args]);
    if (this.down) throw new ZellijCommandError("failed");
    if (args[0] === "--version") return `${this.version}\n`;
    const action = args.slice(args.indexOf("action") + 1);
    if (args[1] !== SESSION) throw new ZellijCommandError("failed");
    if (action[0] === "list-panes") {
      return JSON.stringify(
        this.panes.map((pane) => ({
          id: pane.id,
          is_plugin: pane.plugin === true,
          is_focused: pane.focused === true,
          is_floating: pane.floating === true,
          is_suppressed: pane.suppressed === true,
          is_fullscreen: pane.fullscreen === true,
          exited: false,
          ...(this.omitTabIds === "panes" ? {} : { tab_id: pane.tab }),
          tab_position: pane.tab,
          ...(this.extents
            ? {
                pane_x: pane.x,
                pane_y: pane.y,
                pane_columns: pane.w,
                pane_rows: pane.h,
              }
            : {}),
        })),
      );
    }
    if (action[0] === "list-tabs") {
      return JSON.stringify(
        this.omitTabIds === "tabs"
          ? this.tabs.map(({ tab_id: _id, ...tab }) => tab)
          : this.tabs,
      );
    }
    this.mutations.push([...args]);
    throw new ZellijCommandError("failed");
  }

  /** A pane opened beside the host, as `new-pane --direction down` does. */
  addBesideHost(): string {
    const id = this.next++;
    const host = this.panes.find((pane) => pane.id === 1 && !pane.plugin)!;
    host.h = Math.floor(host.h / 2);
    this.panes.push({
      id,
      tab: 0,
      x: host.x,
      y: host.h,
      w: host.w,
      h: 39 - host.h,
    });
    return String(id);
  }

  add(pane: Omit<Pane, "id" | "x" | "y" | "w" | "h">): string {
    const id = this.next++;
    this.panes.push({ id, x: 0, y: 0, w: 80, h: 20, ...pane });
    return String(id);
  }

  remove(id: string): void {
    this.panes = this.panes.filter(
      (pane) => pane.plugin || String(pane.id) !== id,
    );
  }

  focusState(): unknown {
    return [
      this.tabs.map((tab) => tab.active),
      this.panes.map((p) => p.focused),
    ];
  }
}

function world(): {
  fake: FakeZellij;
  adapter: ZellijLayoutAdapter;
  host: LayoutHost;
} {
  const fake = new FakeZellij();
  return {
    fake,
    adapter: new ZellijLayoutAdapter({ runner: fake.runner }),
    host: { mux: "zellij", hostPaneId: "1", session: SESSION },
  };
}

async function snapshotOf(adapter: ZellijLayoutAdapter, host: LayoutHost) {
  const result = await adapter.snapshot({ host });
  if (!result.ok) throw new Error(result.reason);
  return result.snapshot;
}

async function observed(
  adapter: ZellijLayoutAdapter,
  host: LayoutHost,
  managed: string[],
  snapshot?: LayoutSnapshot,
) {
  const result = await adapter.observe({
    host,
    managed,
    ...(snapshot === undefined ? {} : { snapshot }),
  });
  if (!result.ok) throw new Error(result.reason);
  return result.observation;
}

describeLayoutAdapterContract("zellij (simulator)", () => {
  const { fake, adapter, host } = world();
  return {
    adapter,
    host,
    addPane: () => fake.addBesideHost(),
    focusState: () => fake.focusState(),
  };
});

describe("zellij capability negotiation", () => {
  it("offers focused placement and membership observation only", async () => {
    const { adapter, host, fake } = world();
    expect(await adapter.capabilities(host)).toEqual({
      placement: "focused",
      directions: ["right", "down"],
      placementSize: false,
      hiddenCreate: false,
      observe: "membership",
      park: false,
      unpark: false,
      swap: false,
      resize: false,
      zoom: false,
      focus: false,
      applyGeometry: false,
      nativeLayouts: [],
      stack: false,
      atomicBatch: false,
      conditionalApply: false,
      focusNeutral: false,
      restore: "structural",
    });
    expect(adapter.validateNativeHint("main-vertical")).toBe(false);
    expect(fake.mutations).toEqual([]);
  });

  it("gates on the version and the listing's pane extents", async () => {
    expect(parseZellijVersion("zellij 0.44.3\n")).toEqual({
      major: 0,
      minor: 44,
      patch: 3,
    });
    expect(parseZellijVersion("zellij nightly")).toBeUndefined();
    expect(ZELLIJ_LAYOUT_MIN_VERSION).toEqual({
      major: 0,
      minor: 44,
      patch: 0,
    });
    expect(
      zellijLayoutCapabilities({ major: 0, minor: 43, patch: 9 }, true),
    ).toBe(NO_LAYOUT_CAPABILITIES);
    expect(
      zellijLayoutCapabilities({ major: 1, minor: 0, patch: 0 }, true).observe,
    ).toBe("membership");
    const old = world();
    old.fake.version = "zellij 0.43.1";
    expect(await old.adapter.capabilities(old.host)).toBe(
      NO_LAYOUT_CAPABILITIES,
    );
    const bare = world();
    bare.fake.extents = false;
    expect(await bare.adapter.capabilities(bare.host)).toMatchObject({
      placement: "focused",
      observe: "none",
      restore: "none",
    });
    expect(await bare.adapter.snapshot({ host: bare.host })).toEqual({
      ok: false,
      reason: "unsupported",
    });
  });

  it("needs a session, and retries an unreachable one", async () => {
    const { adapter, host, fake } = world();
    for (const bad of [
      { mux: "zellij", hostPaneId: "1" },
      { mux: "zellij", hostPaneId: "1", session: "-flag" },
      { mux: "zellij", hostPaneId: "terminal_1", session: SESSION },
      { mux: "tmux", hostPaneId: "1", session: SESSION },
    ] as LayoutHost[]) {
      expect(await adapter.capabilities(bad)).toBe(NO_LAYOUT_CAPABILITIES);
      expect(
        (
          await adapter.apply({
            host: bad,
            ops: [{ kind: "restore" }],
            managed: [],
          })
        ).outcomes[0],
      ).toMatchObject({ reason: "unsupported" });
    }
    expect(fake.calls).toEqual([]);
    fake.down = true;
    expect(await adapter.capabilities(host)).toBe(NO_LAYOUT_CAPABILITIES);
    fake.down = false;
    expect((await adapter.capabilities(host)).observe).toBe("membership");
  });
});

describe("zellij observation", () => {
  it("reports the host's region, extents, focus, and zoom", async () => {
    const { fake, adapter, host } = world();
    const snapshot = await snapshotOf(adapter, host);
    const agent = fake.addBesideHost();
    const obs = await observed(adapter, host, [agent], snapshot);
    expect(obs.region).toEqual([host.hostPaneId, agent]);
    expect(obs.hostSize).toEqual({ cols: 80, rows: 39 });
    expect(obs.cells).toBeUndefined();
    expect(obs.regionIsWindow).toBe(false);
    expect(obs.engagedPaneId).toBe(host.hostPaneId);
    expect(obs.zoomed).toBe(false);
    expect(obs.manual).toBeUndefined();
    fake.panes.find((pane) => String(pane.id) === agent)!.fullscreen = true;
    expect((await observed(adapter, host, [agent], snapshot)).zoomed).toBe(
      true,
    );
    // Focus in an inactive tab is not engagement.
    fake.tabs[0]!.active = false;
    fake.tabs[1]!.active = true;
    expect(
      (await observed(adapter, host, [agent], snapshot)).engagedPaneId,
    ).toBeUndefined();
  });

  it("matches tabs by position when one listing lacks tab ids", async () => {
    for (const omit of ["panes", "tabs"] as const) {
      const { fake, adapter, host } = world();
      fake.omitTabIds = omit;
      const snapshot = await snapshotOf(adapter, host);
      const agent = fake.addBesideHost();
      const hidden = fake.add({ tab: 1 });
      const obs = await observed(adapter, host, [agent, hidden], snapshot);
      expect(obs.region, omit).toEqual([host.hostPaneId, agent]);
      expect(obs.parked).toEqual([hidden]);
      expect(obs.engagedPaneId).toBe(host.hostPaneId);
      expect(obs.manual).toBeUndefined();
      fake.tabs[0]!.active = false;
      fake.tabs[1]!.active = true;
      expect(
        (await observed(adapter, host, [agent], snapshot)).engagedPaneId,
      ).toBeUndefined();
    }
  });

  it("classifies parked and elsewhere panes", async () => {
    const { fake, adapter, host } = world();
    const snapshot = await snapshotOf(adapter, host);
    const hidden = fake.add({ tab: 1 });
    const mixed = fake.add({ tab: 2 });
    fake.add({ tab: 2 });
    const floating = fake.add({ tab: 0, floating: true });
    const obs = await observed(
      adapter,
      host,
      [hidden, mixed, floating, "99"],
      snapshot,
    );
    expect(obs.region).toEqual([host.hostPaneId]);
    expect(obs.parked).toEqual([hidden]);
    expect(obs.elsewhere).toEqual([mixed, floating]);
    expect(obs.manual).toBeUndefined();
  });

  it("goes manual when the panes around the region change or the host moves", async () => {
    const { fake, adapter, host } = world();
    const snapshot = await snapshotOf(adapter, host);
    fake.remove("0");
    expect((await observed(adapter, host, [], snapshot)).manual).toBe(
      "structure",
    );
    const moved = world();
    const snap2 = await snapshotOf(moved.adapter, moved.host);
    moved.fake.panes.find((pane) => pane.id === 1 && !pane.plugin)!.tab = 1;
    expect((await observed(moved.adapter, moved.host, [], snap2)).manual).toBe(
      "host-window",
    );
    const floated = world();
    floated.fake.panes.find((pane) => pane.id === 1 && !pane.plugin)!.floating =
      true;
    expect((await observed(floated.adapter, floated.host, [])).manual).toBe(
      "floating",
    );
  });

  it("fails closed on a gone host, malformed output, and bad snapshots", async () => {
    const { fake, adapter, host } = world();
    const snapshot = await snapshotOf(adapter, host);
    expect(
      await adapter.observe({
        host: { ...host, hostPaneId: "77" },
        managed: [],
      }),
    ).toEqual({ ok: false, reason: "host-gone" });
    for (const data of ["{", "{}", '{"v":1,"tab":"x","outside":[]}']) {
      expect(
        await adapter.observe({
          host,
          managed: [],
          snapshot: { ...snapshot, data },
        }),
      ).toEqual({ ok: false, reason: "malformed" });
    }
    fake.panes.push({ id: -1, tab: 0, x: 0, y: 0, w: 1, h: 1 });
    expect(await adapter.observe({ host, managed: [] })).toEqual({
      ok: false,
      reason: "malformed",
    });
    expect(adapter.restoreSync(host, snapshot)).toEqual({
      ok: false,
      reason: "malformed",
    });
  });
});

describe("zellij operations", () => {
  it("refuses every operation that needs focus without sending anything", async () => {
    const { fake, adapter, host } = world();
    const snapshot = await snapshotOf(adapter, host);
    const agent = fake.addBesideHost();
    const ops: LayoutOp[] = [
      { kind: "park", paneId: agent },
      { kind: "unpark", paneId: agent, anchorPaneId: "1", direction: "down" },
      { kind: "swap", a: agent, b: "1" },
      { kind: "resize", paneId: agent, cols: 10, rows: 10 },
      { kind: "geometry", cells: [] },
      { kind: "native", name: "tiled" },
      { kind: "zoom", paneId: agent, on: true },
      { kind: "focus", paneId: agent },
    ];
    for (const op of ops) {
      const { outcomes } = await adapter.apply({
        host,
        ops: [op, { kind: "restore" }],
        managed: [agent],
        snapshot,
        explicitPanes: [agent],
      });
      expect(outcomes).toEqual([
        { op, status: "refused", reason: "unsupported" },
        { op: { kind: "restore" }, status: "skipped" },
      ]);
    }
    expect(fake.mutations).toEqual([]);
  });

  it("restores structurally once the region holds only the host", async () => {
    const { fake, adapter, host } = world();
    const snapshot = await snapshotOf(adapter, host);
    const agent = fake.addBesideHost();
    const restore = { kind: "restore" } as const;
    const apply = (extra: object = {}) =>
      adapter.apply({
        host,
        ops: [restore],
        managed: [agent],
        snapshot,
        ...extra,
      });
    expect((await apply()).outcomes[0]).toMatchObject({ reason: "mismatch" });
    expect(adapter.restoreSync(host, snapshot)).toEqual({
      ok: false,
      reason: "mismatch",
    });
    fake.remove(agent);
    expect((await apply()).outcomes[0]).toEqual({
      op: restore,
      status: "applied",
    });
    expect(adapter.restoreSync(host, snapshot)).toEqual({
      ok: true,
      changed: false,
    });
    expect((await apply({ expectFingerprint: "x" })).outcomes[0]).toMatchObject(
      {
        reason: "stale",
      },
    );
    const fingerprint = (await observed(adapter, host, [], snapshot))
      .fingerprint;
    expect(
      (await apply({ expectFingerprint: fingerprint })).outcomes[0]!.status,
    ).toBe("applied");
    expect(
      (await adapter.apply({ host, ops: [restore], managed: [] })).outcomes[0],
    ).toMatchObject({ reason: "no-snapshot" });
    const controller = new AbortController();
    controller.abort();
    expect(
      (await apply({ signal: controller.signal })).outcomes[0],
    ).toMatchObject({ reason: "aborted" });
    fake.down = true;
    expect((await apply()).outcomes[0]).toMatchObject({
      status: "refused",
      reason: "command-failed",
    });
    expect(adapter.restoreSync(host, snapshot)).toEqual({
      ok: false,
      reason: "command-failed",
    });
    expect(fake.mutations).toEqual([]);
  });
});
