import { describe, expect, it } from "vitest";
import { NO_LAYOUT_CAPABILITIES, type LayoutOp } from "../src/layout-core";
import type {
  LayoutHost,
  LayoutSnapshot,
} from "../src/layout-adapter-contract";
import {
  WezTermCommandError,
  WezTermLayoutAdapter,
  parseHelpCommands,
  parseHelpFlags,
  weztermLayoutCapabilities,
  type WezTermRunner,
} from "../src/layout-adapters/wezterm";
import { FakeWezTerm, type FakeWezTermOptions } from "./helpers/fake-wezterm";
import { describeLayoutAdapterContract } from "./helpers/layout-adapter-contract-kit";

const SERVER = "/tmp/pi-wezterm-layout-test.sock";

/**
 * One window: an unmanaged pane on the left (30%) and the host on the
 * right, with the user's focus on the host.
 */
function world(
  options: FakeWezTermOptions = {},
  enablePark = false,
): {
  fake: FakeWezTerm;
  adapter: WezTermLayoutAdapter;
  host: LayoutHost;
  outside: string;
} {
  const fake = new FakeWezTerm(options);
  const hostPaneId = fake.newWindow(120, 40);
  const outside = fake
    .exec(["split-pane", "--pane-id", hostPaneId, "--left", "--percent", "30"])
    .trim();
  fake.click(hostPaneId);
  return {
    fake,
    adapter: new WezTermLayoutAdapter({ runner: fake.runner, enablePark }),
    host: { mux: "wezterm", hostPaneId, server: SERVER },
    outside,
  };
}

/** Split `anchor` the way an agent launch does, then give focus back. */
function addAgent(
  fake: FakeWezTerm,
  anchor: string,
  direction = "--bottom",
  focus = "0",
): string {
  const pane = fake.exec(["split-pane", "--pane-id", anchor, direction]).trim();
  fake.click(focus);
  return pane;
}

async function snapshotOf(
  adapter: WezTermLayoutAdapter,
  host: LayoutHost,
  exclude?: string[],
): Promise<LayoutSnapshot> {
  const result = await adapter.snapshot({
    host,
    ...(exclude === undefined ? {} : { exclude }),
  });
  if (!result.ok) throw new Error(result.reason);
  return result.snapshot;
}

async function observed(
  adapter: WezTermLayoutAdapter,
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

function mutations(fake: FakeWezTerm): string[][] {
  return fake.calls.filter(
    (call) =>
      !["list", "list-clients", "--help"].includes(call[0]!) &&
      !call.includes("--help"),
  );
}

describeLayoutAdapterContract("wezterm (simulator)", () => {
  const { fake, adapter, host } = world();
  let anchor = host.hostPaneId;
  return {
    adapter,
    host,
    addPane: () => {
      anchor = addAgent(fake, anchor);
      return anchor;
    },
    focusState: () => fake.focusState(),
  };
});

describeLayoutAdapterContract("wezterm with parking enabled", () => {
  const { fake, adapter, host } = world({}, true);
  let anchor = host.hostPaneId;
  return {
    adapter,
    host,
    addPane: () => {
      anchor = addAgent(fake, anchor);
      return anchor;
    },
    focusState: () => fake.focusState(),
  };
});

describeLayoutAdapterContract("wezterm without move-pane-to-new-tab", () => {
  const { fake, adapter, host } = world(
    { missingCommands: ["move-pane-to-new-tab"] },
    true,
  );
  let anchor = host.hostPaneId;
  return {
    adapter,
    host,
    addPane: () => {
      anchor = addAgent(fake, anchor);
      return anchor;
    },
    focusState: () => fake.focusState(),
  };
});

describe("wezterm capability negotiation", () => {
  it("parses clap help into subcommands and flags", () => {
    const help = [
      "Usage: wezterm cli [OPTIONS] <COMMAND>",
      "",
      "Commands:",
      "  list                  list windows, tabs and panes",
      "  move-pane-to-new-tab  Move a pane into a new tab",
      "  split-pane            split the current pane.",
      "                        Outputs the pane-id",
      "   continued description line",
      "",
      "Options:",
      "      --no-auto-start  Don't start",
    ].join("\n");
    expect([...parseHelpCommands(help)].sort()).toEqual([
      "list",
      "move-pane-to-new-tab",
      "split-pane",
    ]);
    expect([...parseHelpFlags(help)]).toEqual(["--no-auto-start"]);
    expect(
      parseHelpFlags("  --left  x\n  --percent <PERCENT>\n[--top]"),
    ).toEqual(new Set(["--left", "--percent", "--top"]));
  });

  it("offers placement, geometry, and structural restore by default", async () => {
    const { adapter, host } = world();
    const caps = await adapter.capabilities(host);
    expect(caps).toMatchObject({
      placement: "anchor",
      directions: ["right", "down", "left", "up"],
      placementSize: true,
      // Whether spawn switches tabs is unverified.
      hiddenCreate: false,
      observe: "geometry",
      restore: "structural",
      // Parking is opt-in until verified against a real WezTerm, and the
      // reconciler plans nothing (explicit focus and zoom included) unless
      // operations are focus-neutral, so those flags follow it.
      park: false,
      focusNeutral: false,
      zoom: false,
      focus: false,
      // These would activate the moved or resized pane.
      unpark: false,
      swap: false,
      resize: false,
      applyGeometry: false,
      nativeLayouts: [],
      atomicBatch: false,
      conditionalApply: false,
    });
    expect(adapter.validateNativeHint("tiled")).toBe(false);
  });

  it("offers parking, explicit focus, and zoom only when enabled", async () => {
    const { adapter, host } = world({}, true);
    expect(await adapter.capabilities(host)).toMatchObject({
      hiddenCreate: false,
      park: true,
      focusNeutral: true,
      zoom: true,
      focus: true,
      unpark: false,
    });
  });

  it("negotiates directions, sizes, and parking from the installed CLI", async () => {
    const narrow = world({ missingFlags: ["--left", "--top", "--percent"] });
    expect(await narrow.adapter.capabilities(narrow.host)).toMatchObject({
      placement: "anchor",
      directions: ["right", "down"],
      placementSize: false,
    });
    const noDirections = world({
      missingFlags: ["--left", "--right", "--top", "--bottom"],
    });
    expect(
      await noDirections.adapter.capabilities(noDirections.host),
    ).toMatchObject({ placement: "none", directions: [] });
    for (const options of [
      { missingCommands: ["move-pane-to-new-tab"] },
      { missingFlags: ["--window-id"] },
      { omitFields: ["is_active"] },
      { omitFields: ["is_zoomed"] },
      { missingCommands: ["list-clients"] },
    ] satisfies FakeWezTermOptions[]) {
      const { adapter, host } = world(options, true);
      const caps = await adapter.capabilities(host);
      expect(caps.park, JSON.stringify(options)).toBe(false);
      expect(caps.focusNeutral).toBe(false);
    }
    const membership = world({ omitFields: ["geometry"] });
    expect(
      (await membership.adapter.capabilities(membership.host)).observe,
    ).toBe("membership");
    const noZoom = world({ missingCommands: ["zoom-pane"] }, true);
    expect(await noZoom.adapter.capabilities(noZoom.host)).toMatchObject({
      park: true,
      zoom: false,
      focus: true,
    });
    const noActivate = world({ missingFlags: ["--pane-id"] }, true);
    expect(
      await noActivate.adapter.capabilities(noActivate.host),
    ).toMatchObject({ placement: "none", park: false, focus: false });
    expect(weztermLayoutCapabilities(undefined)).toBe(NO_LAYOUT_CAPABILITIES);
  });

  it("degrades without rejecting and retries an unreachable server", async () => {
    let up = false;
    const fake = new FakeWezTerm();
    const hostPaneId = fake.newWindow(80, 24);
    const runner: WezTermRunner = {
      run: async (args, options) => {
        if (!up) throw new WezTermCommandError("failed");
        return fake.runner.run(args, options);
      },
      runSync: () => {
        throw new WezTermCommandError("timeout");
      },
    };
    const adapter = new WezTermLayoutAdapter({ runner });
    const host: LayoutHost = { mux: "wezterm", hostPaneId, server: SERVER };
    expect(await adapter.capabilities(host)).toBe(NO_LAYOUT_CAPABILITIES);
    up = true;
    expect((await adapter.capabilities(host)).placement).toBe("anchor");
    for (const bad of [
      { mux: "wezterm", hostPaneId } as LayoutHost,
      { mux: "wezterm", hostPaneId: "%1", server: SERVER } as LayoutHost,
      { mux: "wezterm", hostPaneId, server: "relative.sock" } as LayoutHost,
      { mux: "tmux", hostPaneId, server: SERVER } as LayoutHost,
    ]) {
      expect(await adapter.capabilities(bad)).toBe(NO_LAYOUT_CAPABILITIES);
    }
  });
});

describe("wezterm observation", () => {
  it("reports the host's original cell in normalized region coordinates", async () => {
    const { fake, adapter, host, outside } = world();
    const snapshot = await snapshotOf(adapter, host);
    const before = await observed(adapter, host, [], snapshot);
    const a = addAgent(fake, host.hostPaneId, "--right");
    const b = addAgent(fake, a, "--bottom");
    const obs = await observed(adapter, host, [a, b], snapshot);
    expect(obs.region).toEqual([host.hostPaneId, a, b]);
    expect(obs.region).not.toContain(outside);
    expect(obs.hostSize).toEqual(before.hostSize);
    // The region is the host's cell right of the 35-column outside pane.
    expect(obs.hostSize).toEqual({ cols: 84, rows: 40 });
    const cells = obs.cells!;
    expect(cells.map((cell) => cell.paneId)).toEqual(obs.region);
    expect(cells).toEqual([
      { paneId: host.hostPaneId, x: 0, y: 0, cols: 43, rows: 40 },
      { paneId: a, x: 43, y: 0, cols: 41, rows: 21 },
      { paneId: b, x: 43, y: 21, cols: 41, rows: 19 },
    ]);
    expect(obs.regionIsWindow).toBe(false);
    expect(obs.engagedPaneId).toBe(host.hostPaneId);
    expect(obs.manual).toBeUndefined();
    fake.click(b);
    expect(
      (await observed(adapter, host, [a, b], snapshot)).engagedPaneId,
    ).toBe(b);
  });

  it("is the host alone without a snapshot", async () => {
    const { fake, adapter, host } = world();
    const a = addAgent(fake, host.hostPaneId);
    const obs = await observed(adapter, host, [a]);
    expect(obs.region).toEqual([host.hostPaneId]);
    expect(obs.elsewhere).toEqual([a]);
  });

  it("classifies parked, hidden, and elsewhere panes", async () => {
    const { fake, adapter, host } = world();
    const snapshot = await snapshotOf(adapter, host);
    const hidden = fake.exec(["spawn", "--pane-id", host.hostPaneId]).trim();
    const a = addAgent(fake, host.hostPaneId);
    const foreignTab = fake
      .exec(["spawn", "--pane-id", host.hostPaneId])
      .trim();
    const mixed = addAgent(fake, foreignTab, "--right");
    const otherWindow = fake.newWindow(80, 24);
    const obs = await observed(
      adapter,
      host,
      [hidden, a, mixed, otherWindow, "999"],
      snapshot,
    );
    expect(obs.region).toEqual([host.hostPaneId, a]);
    expect(obs.parked).toEqual([hidden]);
    expect(obs.elsewhere).toEqual([mixed, otherWindow]);
  });

  it("goes manual when the panes around the region change or the host moves", async () => {
    const { fake, adapter, host, outside } = world();
    const snapshot = await snapshotOf(adapter, host);
    fake.exec(["kill-pane", "--pane-id", outside]);
    expect((await observed(adapter, host, [], snapshot)).manual).toBe(
      "structure",
    );

    const second = world();
    const snap2 = await snapshotOf(second.adapter, second.host);
    addAgent(second.fake, second.outside, "--bottom");
    const obs = await observed(second.adapter, second.host, [], snap2);
    expect(obs.manual).toBe("structure");
    expect(obs.cells).toBeUndefined();

    const third = world();
    const snap3 = await snapshotOf(third.adapter, third.host);
    third.fake.exec([
      "move-pane-to-new-tab",
      "--pane-id",
      third.host.hostPaneId,
      "--window-id",
      "0",
    ]);
    expect((await observed(third.adapter, third.host, [], snap3)).manual).toBe(
      "host-window",
    );
  });

  it("leaves excluded pre-existing agent panes inside the snapshot's region", async () => {
    const { fake, adapter, host } = world();
    const existing = addAgent(fake, host.hostPaneId, "--right");
    const snapshot = await snapshotOf(adapter, host, [existing]);
    const obs = await observed(adapter, host, [existing], snapshot);
    expect(obs.region).toEqual([host.hostPaneId, existing]);
    expect(obs.manual).toBeUndefined();
  });

  it("observes membership without geometry and reports zoom", async () => {
    const { fake, adapter, host } = world({ omitFields: ["geometry"] });
    const snapshot = await snapshotOf(adapter, host);
    const a = addAgent(fake, host.hostPaneId);
    const obs = await observed(adapter, host, [a], snapshot);
    expect(obs.region).toEqual([host.hostPaneId, a]);
    expect(obs.cells).toBeUndefined();
    expect(obs.hostSize.cols).toBeGreaterThan(0);
    fake.exec(["zoom-pane", "--pane-id", host.hostPaneId, "--zoom"]);
    expect((await observed(adapter, host, [a], snapshot)).zoomed).toBe(true);
  });

  it("fails closed on a gone host, malformed output, and bad snapshots", async () => {
    const { fake, adapter, host } = world();
    const snapshot = await snapshotOf(adapter, host);
    const gone = { ...host, hostPaneId: "77" };
    expect(await adapter.observe({ host: gone, managed: [] })).toEqual({
      ok: false,
      reason: "host-gone",
    });
    expect(await adapter.snapshot({ host: gone })).toEqual({
      ok: false,
      reason: "host-gone",
    });
    for (const data of [
      "\u0000",
      "{}",
      '{"v":1,"windowId":"0","tabId":"x","outside":[]}',
    ]) {
      expect(
        await adapter.observe({
          host,
          managed: [],
          snapshot: { ...snapshot, data },
        }),
      ).toEqual({ ok: false, reason: "malformed" });
    }
    expect(
      await adapter.observe({
        host,
        managed: [],
        snapshot: { ...snapshot, mux: "tmux" },
      }),
    ).toEqual({ ok: false, reason: "malformed" });
    let bad = false;
    const broken: WezTermRunner = {
      run: async (args, options) =>
        bad && args[0] === "list"
          ? '[{"pane_id":"zero"}]'
          : fake.runner.run(args, options),
      runSync: () => "not json",
    };
    const shaky = new WezTermLayoutAdapter({ runner: broken });
    await shaky.capabilities(host);
    bad = true;
    expect(await shaky.observe({ host, managed: [] })).toEqual({
      ok: false,
      reason: "malformed",
    });
    expect(shaky.restoreSync(host, snapshot)).toEqual({
      ok: false,
      reason: "malformed",
    });
  });
});

describe("wezterm operations", () => {
  async function parkWorld(options: FakeWezTermOptions = {}) {
    const w = world(options, true);
    const snapshot = await snapshotOf(w.adapter, w.host);
    const a = addAgent(w.fake, w.host.hostPaneId, "--right");
    const b = addAgent(w.fake, a, "--bottom");
    return { ...w, snapshot, a, b };
  }

  it("parks a managed region pane into a background tab without moving focus", async () => {
    const { fake, adapter, host, snapshot, a, b } = await parkWorld();
    const focus = fake.focusState();
    const before = (await observed(adapter, host, [a, b], snapshot)).cells!;
    const { outcomes } = await adapter.apply({
      host,
      ops: [{ kind: "park", paneId: b }],
      managed: [a, b],
      snapshot,
    });
    expect(outcomes).toEqual([
      { op: { kind: "park", paneId: b }, status: "applied" },
    ]);
    expect(mutations(fake).at(-1)).toEqual([
      "move-pane-to-new-tab",
      "--pane-id",
      b,
      "--window-id",
      "0",
    ]);
    expect(fake.focusState()).toMatchObject({
      focused: (focus as { focused: number }).focused,
      activeTab: (focus as { activeTab: number }).activeTab,
    });
    const obs = await observed(adapter, host, [a, b], snapshot);
    expect(obs.region).toEqual([host.hostPaneId, a]);
    expect(obs.parked).toEqual([b]);
    // The freed space stays inside the region.
    expect(obs.hostSize).toEqual({ cols: 84, rows: 40 });
    expect(obs.cells!.find((cell) => cell.paneId === a)!.rows).toBe(40);
    expect(before.find((cell) => cell.paneId === a)!.rows).toBeLessThan(40);
    expect((await adapter.capabilities(host)).park).toBe(true);
  });

  it("refuses the host, unmanaged, missing, and out-of-region panes", async () => {
    const { fake, adapter, host, outside, snapshot, a } = await parkWorld();
    const otherWindow = fake.newWindow(80, 24);
    const setup = mutations(fake).length;
    const cases: [string, string, string[]][] = [
      [host.hostPaneId, "invalid", [a, host.hostPaneId]],
      [a, "unmanaged", []],
      ["999", "missing-pane", ["999"]],
      [outside, "region", [a, outside]],
      [otherWindow, "region", [otherWindow]],
    ];
    for (const [paneId, reason, managed] of cases) {
      const { outcomes } = await adapter.apply({
        host,
        ops: [{ kind: "park", paneId }],
        managed,
        snapshot,
      });
      expect(outcomes[0], paneId).toMatchObject({ status: "refused", reason });
    }
    // Without a snapshot the region is the host's own cell.
    const { outcomes } = await adapter.apply({
      host,
      ops: [{ kind: "park", paneId: a }],
      managed: [a],
    });
    expect(outcomes[0]).toMatchObject({ status: "refused", reason: "region" });
    const garbled = await adapter.apply({
      host,
      ops: [{ kind: "park", paneId: a }],
      managed: [a],
      snapshot: { ...snapshot, data: "{" },
    });
    expect(garbled.outcomes[0]).toMatchObject({ reason: "no-snapshot" });
    expect(mutations(fake).length).toBe(setup);
  });

  it("never parks the pane the user looks at unless the user named it", async () => {
    const { fake, adapter, host, snapshot, a, b } = await parkWorld();
    fake.click(b);
    const refused = await adapter.apply({
      host,
      ops: [{ kind: "park", paneId: b }],
      managed: [a, b],
      snapshot,
    });
    expect(refused.outcomes[0]).toMatchObject({ reason: "engaged" });
    // `a` is not focused, but the host tab is not the one the client shows:
    // a pane that is its tab's active pane is engaged too.
    const other = fake.exec(["spawn", "--pane-id", host.hostPaneId]).trim();
    fake.click(other);
    fake.click(a);
    fake.click(other);
    const active = await adapter.apply({
      host,
      ops: [{ kind: "park", paneId: a }],
      managed: [a, b],
      snapshot,
    });
    expect(active.outcomes[0]).toMatchObject({ reason: "engaged" });
    expect(
      mutations(fake).filter((c) => c[0] === "move-pane-to-new-tab"),
    ).toEqual([]);
    const explicit = await adapter.apply({
      host,
      ops: [{ kind: "park", paneId: a }],
      managed: [a, b],
      snapshot,
      explicitPanes: [a],
    });
    expect(explicit.outcomes[0]!.status).toBe("applied");
    // An explicit park may move focus; that does not disable parking.
    expect((await adapter.capabilities(host)).park).toBe(true);
  });

  it("refuses to park in a zoomed tab", async () => {
    const { fake, adapter, host, snapshot, a, b } = await parkWorld();
    fake.exec(["zoom-pane", "--pane-id", host.hostPaneId, "--zoom"]);
    const { outcomes } = await adapter.apply({
      host,
      ops: [{ kind: "park", paneId: b }],
      managed: [a, b],
      snapshot,
    });
    expect(outcomes[0]).toMatchObject({ reason: "zoomed" });
  });

  it("refuses operations that would activate a pane and stops the batch", async () => {
    const { fake, adapter, host, snapshot, a, b } = await parkWorld();
    const ops: LayoutOp[] = [
      { kind: "park", paneId: b },
      { kind: "unpark", paneId: b, anchorPaneId: a, direction: "down" },
      { kind: "swap", a, b },
    ];
    const { outcomes } = await adapter.apply({
      host,
      ops,
      managed: [a, b],
      snapshot,
    });
    expect(outcomes.map((outcome) => outcome.status)).toEqual([
      "applied",
      "refused",
      "skipped",
    ]);
    expect(outcomes[1]).toMatchObject({ reason: "unsupported" });
    for (const op of [
      { kind: "resize", paneId: a, cols: 20, rows: 10 },
      { kind: "geometry", cells: [] },
      { kind: "native", name: "tiled" },
    ] satisfies LayoutOp[]) {
      const result = await adapter.apply({
        host,
        ops: [op],
        managed: [a, b],
        snapshot,
        explicitPanes: [a],
      });
      expect(result.outcomes[0]).toMatchObject({ reason: "unsupported" });
    }
    expect(
      mutations(fake).some(
        (call) =>
          call.includes("--move-pane-id") || call[0] === "adjust-pane-size",
      ),
    ).toBe(false);
  });

  it("focuses and zooms only on explicit request", async () => {
    const { fake, adapter, host, snapshot, a, b, outside } = await parkWorld();
    for (const op of [
      { kind: "focus", paneId: a },
      { kind: "zoom", paneId: a, on: true },
    ] satisfies LayoutOp[]) {
      const { outcomes } = await adapter.apply({
        host,
        ops: [op],
        managed: [a, b],
        snapshot,
      });
      expect(outcomes[0]).toMatchObject({ reason: "not-explicit" });
    }
    const focus = await adapter.apply({
      host,
      ops: [{ kind: "focus", paneId: a }],
      managed: [a, b],
      snapshot,
      explicitPanes: [a],
    });
    expect(focus.outcomes[0]!.status).toBe("applied");
    expect(fake.focusedPane()).toBe(Number(a));
    const zoom = await adapter.apply({
      host,
      ops: [
        { kind: "zoom", paneId: a, on: true },
        { kind: "zoom", paneId: a, on: true },
        { kind: "zoom", paneId: b, on: true },
      ],
      managed: [a, b],
      snapshot,
      explicitPanes: [a, b],
    });
    expect(zoom.outcomes.map((outcome) => outcome.status)).toEqual([
      "applied",
      "applied",
      "refused",
    ]);
    expect(zoom.outcomes[2]).toMatchObject({ reason: "zoomed" });
    const unzoom = await adapter.apply({
      host,
      ops: [
        { kind: "zoom", paneId: a, on: false },
        { kind: "zoom", paneId: a, on: false },
      ],
      managed: [a, b],
      snapshot,
      explicitPanes: [a],
    });
    expect(unzoom.outcomes.map((outcome) => outcome.status)).toEqual([
      "applied",
      "applied",
    ]);
    expect(mutations(fake).filter((call) => call[0] === "zoom-pane")).toEqual([
      ["zoom-pane", "--pane-id", a, "--zoom"],
      ["zoom-pane", "--pane-id", a, "--unzoom"],
    ]);
    const outsideFocus = await adapter.apply({
      host,
      ops: [{ kind: "focus", paneId: "999" }],
      managed: [a, b],
      snapshot,
      explicitPanes: ["999"],
    });
    expect(outsideFocus.outcomes[0]).toMatchObject({ reason: "region" });
    expect(outside).toBeDefined();
  });

  it("restores structurally once the region holds only the host", async () => {
    const { fake, adapter, host, snapshot, a, b } = await parkWorld();
    const blocked = await adapter.apply({
      host,
      ops: [{ kind: "restore" }],
      managed: [a, b],
      snapshot,
    });
    expect(blocked.outcomes[0]).toMatchObject({ reason: "mismatch" });
    expect(adapter.restoreSync(host, snapshot)).toEqual({
      ok: false,
      reason: "mismatch",
    });
    const noSnapshot = await adapter.apply({
      host,
      ops: [{ kind: "restore" }],
      managed: [a, b],
    });
    expect(noSnapshot.outcomes[0]).toMatchObject({ reason: "no-snapshot" });
    fake.exec(["kill-pane", "--pane-id", b]);
    fake.exec(["kill-pane", "--pane-id", a]);
    const sent = mutations(fake).length;
    const restored = await adapter.apply({
      host,
      ops: [{ kind: "restore" }],
      managed: [],
      snapshot,
    });
    expect(restored.outcomes[0]!.status).toBe("applied");
    expect(mutations(fake).length).toBe(sent);
    expect(adapter.restoreSync(host, snapshot)).toEqual({
      ok: true,
      changed: false,
    });
    const obs = await observed(adapter, host, [], snapshot);
    expect(obs.hostSize).toEqual({ cols: 84, rows: 40 });
    expect(adapter.restoreSync({ ...host, hostPaneId: "5" }, snapshot)).toEqual(
      { ok: false, reason: "malformed" },
    );
  });

  it("refuses a stale batch, reports failures, and honours abort", async () => {
    const { fake, adapter, host, snapshot, a, b } = await parkWorld();
    const stale = await adapter.apply({
      host,
      ops: [{ kind: "park", paneId: b }],
      managed: [a, b],
      snapshot,
      expectFingerprint: "nope",
    });
    expect(stale.outcomes[0]).toMatchObject({ reason: "stale" });
    const fingerprint = (await observed(adapter, host, [a, b], snapshot))
      .fingerprint;
    fake.failNext = "move-pane-to-new-tab";
    const failed = await adapter.apply({
      host,
      ops: [
        { kind: "park", paneId: b },
        { kind: "park", paneId: a },
      ],
      managed: [a, b],
      snapshot,
      expectFingerprint: fingerprint,
    });
    expect(failed.outcomes.map((outcome) => outcome.status)).toEqual([
      "failed",
      "skipped",
    ]);
    expect(failed.outcomes[0]).toMatchObject({ reason: "command-failed" });
    const controller = new AbortController();
    controller.abort();
    const aborted = await adapter.apply({
      host,
      ops: [{ kind: "park", paneId: b }],
      managed: [a, b],
      snapshot,
      signal: controller.signal,
    });
    expect(aborted.outcomes[0]).toMatchObject({
      status: "refused",
      reason: "aborted",
    });
  });

  it("stops parking on a server where a park moved focus", async () => {
    const w = world({ activatingMove: true }, true);
    const snapshot = await snapshotOf(w.adapter, w.host);
    const a = addAgent(w.fake, w.host.hostPaneId, "--right");
    const b = addAgent(w.fake, a, "--bottom");
    const first = await w.adapter.apply({
      host: w.host,
      ops: [
        { kind: "park", paneId: b },
        { kind: "park", paneId: a },
      ],
      managed: [a, b],
      snapshot,
    });
    expect(first.outcomes.map((outcome) => outcome.status)).toEqual([
      "applied",
      "refused",
    ]);
    expect(first.outcomes[1]).toMatchObject({ reason: "unsupported" });
    expect(await w.adapter.capabilities(w.host)).toMatchObject({
      park: false,
      focusNeutral: false,
    });
  });

  it("routes every command to the host's server", async () => {
    const { fake, adapter, host, snapshot, a, b } = await parkWorld();
    await adapter.apply({
      host,
      ops: [{ kind: "park", paneId: b }],
      managed: [a, b],
      snapshot,
    });
    adapter.restoreSync(host, snapshot);
    expect(new Set(fake.servers)).toEqual(new Set([SERVER]));
  });
});

describe("wezterm parking needs verifiable focus", () => {
  async function setup(options: FakeWezTermOptions) {
    const w = world(options, true);
    const snapshot = await snapshotOf(w.adapter, w.host);
    const a = addAgent(w.fake, w.host.hostPaneId, "--right");
    const b = addAgent(w.fake, a, "--bottom");
    return { ...w, snapshot, a, b };
  }

  it("refuses to park without a reporting GUI client, even when parking would switch tabs", async () => {
    for (const options of [
      { activatingMove: true, noClients: true },
      { activatingMove: true, garbledClients: true },
    ] satisfies FakeWezTermOptions[]) {
      const { fake, adapter, host, snapshot, a, b } = await setup(options);
      const before = fake.focusState();
      const { outcomes } = await adapter.apply({
        host,
        ops: [
          { kind: "park", paneId: b },
          { kind: "park", paneId: a },
        ],
        managed: [a, b],
        snapshot,
      });
      expect(outcomes.map((outcome) => outcome.status)).toEqual([
        "refused",
        "skipped",
      ]);
      expect(outcomes[0]).toMatchObject({ reason: "engaged" });
      expect(
        mutations(fake).filter((call) => call[0] === "move-pane-to-new-tab"),
      ).toEqual([]);
      expect(fake.focusState()).toEqual(before);
    }
  });

  it("refuses to park while the client looks at another window", async () => {
    const { fake, host, snapshot, a, b } = await setup({});
    // The client's focus moves to a second window's pane.
    const other = fake.newWindow(80, 24);
    const elsewhere: WezTermRunner = {
      run: async (args, options) =>
        args[0] === "list-clients"
          ? JSON.stringify([{ focused_pane_id: Number(other) }])
          : fake.runner.run(args, options),
      runSync: (args, options) => fake.runner.runSync(args, options),
    };
    const watched = new WezTermLayoutAdapter({
      runner: elsewhere,
      enablePark: true,
    });
    const { outcomes } = await watched.apply({
      host,
      ops: [{ kind: "park", paneId: b }],
      managed: [a, b],
      snapshot,
    });
    expect(outcomes[0]).toMatchObject({ status: "refused", reason: "engaged" });
  });

  it("latches parking off when focus cannot be read back after a park", async () => {
    const { fake, host, snapshot, a, b } = await setup({});
    let moved = false;
    const runner: WezTermRunner = {
      run: async (args, options) => {
        if (args[0] === "move-pane-to-new-tab" && !args.includes("--help")) {
          moved = true;
        }
        if (moved && args[0] === "list-clients") return "[]";
        return fake.runner.run(args, options);
      },
      runSync: (args, options) => fake.runner.runSync(args, options),
    };
    const adapter = new WezTermLayoutAdapter({ runner, enablePark: true });
    const { outcomes } = await adapter.apply({
      host,
      ops: [
        { kind: "park", paneId: b },
        { kind: "park", paneId: a },
      ],
      managed: [a, b],
      snapshot,
    });
    expect(outcomes.map((outcome) => outcome.status)).toEqual([
      "applied",
      "refused",
    ]);
    expect(outcomes[1]).toMatchObject({ reason: "unsupported" });
    expect(await adapter.capabilities(host)).toMatchObject({
      park: false,
      focusNeutral: false,
      focus: false,
      zoom: false,
    });
  });
});

describe("wezterm observation without client focus or while zoomed", () => {
  it("falls back to the host tab's active pane when no client reports focus", async () => {
    for (const options of [
      { noClients: true },
      { garbledClients: true },
    ] satisfies FakeWezTermOptions[]) {
      const { fake, adapter, host } = world(options);
      const snapshot = await snapshotOf(adapter, host);
      const a = addAgent(fake, host.hostPaneId, "--right");
      expect((await observed(adapter, host, [a], snapshot)).engagedPaneId).toBe(
        host.hostPaneId,
      );
      fake.click(a);
      expect((await observed(adapter, host, [a], snapshot)).engagedPaneId).toBe(
        a,
      );
    }
  });

  it("keeps the region's measured size while the tab is zoomed", async () => {
    const { fake, adapter, host } = world();
    const snapshot = await snapshotOf(adapter, host);
    const a = addAgent(fake, host.hostPaneId, "--right");
    const measured = await observed(adapter, host, [a], snapshot);
    fake.exec(["zoom-pane", "--pane-id", a, "--zoom"]);
    const zoomed = await observed(adapter, host, [a], snapshot);
    expect(zoomed.zoomed).toBe(true);
    expect(zoomed.hostSize).toEqual(measured.hostSize);
    expect(zoomed.cells).toBeUndefined();

    // A fresh adapter falls back to the size recorded in the snapshot.
    const fresh = new WezTermLayoutAdapter({ runner: fake.runner });
    expect((await observed(fresh, host, [a], snapshot)).hostSize).toEqual(
      measured.hostSize,
    );
    // With neither, the zoomed listing is not trusted.
    expect(await fresh.observe({ host, managed: [a] })).toEqual({
      ok: false,
      reason: "unsupported",
    });
    const legacy = {
      ...snapshot,
      data: JSON.stringify({ ...JSON.parse(snapshot.data), size: undefined }),
    };
    expect(
      await fresh.observe({ host, managed: [a], snapshot: legacy }),
    ).toEqual({
      ok: false,
      reason: "unsupported",
    });
    expect(
      await fresh.observe({
        host,
        managed: [a],
        snapshot: {
          ...snapshot,
          data: JSON.stringify({
            ...JSON.parse(snapshot.data),
            size: { cols: 0, rows: 4 },
          }),
        },
      }),
    ).toEqual({ ok: false, reason: "malformed" });
  });
});
