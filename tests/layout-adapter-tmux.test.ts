import { describe, expect, it } from "vitest";
import {
  NO_LAYOUT_CAPABILITIES,
  type LayoutOp,
  type PaneCell,
} from "../src/layout-core";
import type { LayoutHost } from "../src/layout-adapter-contract";
import {
  CAS_MISMATCH_MARKER,
  PARKING_OPTION,
  TMUX_LAYOUT_MIN_VERSION,
  TmuxCommandError,
  TmuxLayoutAdapter,
  parseTmuxVersion,
  tmuxLayoutCapabilities,
  type TmuxRunner,
} from "../src/layout-adapters/tmux";
import {
  layoutPanes,
  serializeLayout,
} from "../src/layout-adapters/tmux-layout";
import { FakeTmux } from "./helpers/fake-layout-mux";
import { TmuxLayoutHarness } from "./helpers/tmux-layout-harness";
import { config, preset } from "./helpers/layout-sim";

const HOST_PANE = "%0";

/** Host on the right of an unmanaged pane: `%1 | %0`. */
function world(version = "3.4"): {
  fake: FakeTmux;
  adapter: TmuxLayoutAdapter;
  host: LayoutHost;
} {
  const fake = new FakeTmux({ version });
  fake.newSession("main", 160, 48);
  fake.exec(["split-window", "-d", "-h", "-b", "-t", HOST_PANE, "-l", "40"]);
  return {
    fake,
    adapter: new TmuxLayoutAdapter({ runner: fake.runner }),
    host: { mux: "tmux", hostPaneId: HOST_PANE, socketName: "pi-test" },
  };
}

function split(fake: FakeTmux, target: string, ...flags: string[]): string {
  return fake
    .exec([
      "split-window",
      "-d",
      ...flags,
      "-t",
      target,
      "-P",
      "-F",
      "#{pane_id}",
    ])
    .trim();
}

async function snapshotOf(adapter: TmuxLayoutAdapter, host: LayoutHost) {
  const result = await adapter.snapshot({ host });
  if (!result.ok) throw new Error(result.reason);
  return result.snapshot;
}

async function observed(
  adapter: TmuxLayoutAdapter,
  host: LayoutHost,
  managed: string[],
  snapshot?: Awaited<ReturnType<typeof snapshotOf>>,
) {
  const result = await adapter.observe({
    host,
    managed,
    ...(snapshot === undefined ? {} : { snapshot }),
  });
  if (!result.ok) throw new Error(result.reason);
  return result.observation;
}

/** The pane's serialized layout entry, as it appears in `window_layout`. */
function unmanagedCell(fake: FakeTmux, paneId: string): string {
  const window = fake.paneWindow(paneId);
  const node = layoutPanes(window.root).find((pane) => pane.paneId === paneId);
  if (node === undefined) throw new Error("pane is not tiled");
  return serializeLayout(node).slice(5);
}

describe("tmux version gating", () => {
  it("parses tmux -V output", () => {
    expect(parseTmuxVersion("tmux 3.4\n")).toEqual({ major: 3, minor: 4 });
    expect(parseTmuxVersion("tmux 3.2a")).toEqual({ major: 3, minor: 2 });
    expect(parseTmuxVersion("tmux next-3.6")).toEqual({ major: 3, minor: 6 });
    expect(parseTmuxVersion("tmux 3.5-rc2")).toEqual({ major: 3, minor: 5 });
    expect(parseTmuxVersion("tmux master")?.major).toBeGreaterThan(3);
    expect(parseTmuxVersion("tmux")).toBeUndefined();
    expect(parseTmuxVersion("screen 4.0")).toBeUndefined();
  });

  it("declares 3.2 as the minimum and gates mirrored layouts", () => {
    expect(TMUX_LAYOUT_MIN_VERSION).toEqual({ major: 3, minor: 2 });
    expect(tmuxLayoutCapabilities({ major: 3, minor: 1 })).toBe(
      NO_LAYOUT_CAPABILITIES,
    );
    expect(tmuxLayoutCapabilities(undefined)).toBe(NO_LAYOUT_CAPABILITIES);
    const caps34 = tmuxLayoutCapabilities({ major: 3, minor: 4 });
    expect(caps34.observe).toBe("geometry");
    expect(caps34.focusNeutral).toBe(true);
    expect(caps34.nativeLayouts).not.toContain("main-vertical-mirrored");
    expect(
      tmuxLayoutCapabilities({ major: 3, minor: 5 }).nativeLayouts,
    ).toContain("main-vertical-mirrored");
  });

  it("degrades to no capabilities when tmux is old or missing", async () => {
    const old = new FakeTmux({ version: "3.1" });
    old.newSession("main");
    const adapter = new TmuxLayoutAdapter({ runner: old.runner });
    const host: LayoutHost = { mux: "tmux", hostPaneId: "%0" };
    expect(await adapter.capabilities(host)).toBe(NO_LAYOUT_CAPABILITIES);
    expect(await adapter.observe({ host, managed: [] })).toEqual({
      ok: false,
      reason: "version",
    });
    const park: LayoutOp = { kind: "park", paneId: "%0" };
    expect(
      (await adapter.apply({ host, ops: [park], managed: [] })).outcomes,
    ).toEqual([{ op: park, status: "refused", reason: "unsupported" }]);
    const missing: TmuxRunner = {
      run: async () => {
        throw new TmuxCommandError("missing");
      },
      runSync: () => {
        throw new TmuxCommandError("missing");
      },
    };
    const none = new TmuxLayoutAdapter({ runner: missing });
    expect(await none.capabilities(host)).toBe(NO_LAYOUT_CAPABILITIES);
  });

  it("validates native hints without trusting them", () => {
    const { adapter } = world();
    expect(adapter.validateNativeHint("main-vertical")).toBe(true);
    expect(adapter.validateNativeHint("main-vertical-mirrored")).toBe(true);
    for (const hint of ["tall:bias=55", "", "tiled;kill-server", 3, null]) {
      expect(adapter.validateNativeHint(hint)).toBe(false);
    }
  });
});

describe("tmux observation", () => {
  it("reports the host region in normalized coordinates", async () => {
    const { fake, adapter, host } = world();
    const snapshot = await snapshotOf(adapter, host);
    const agent = split(fake, HOST_PANE, "-h");
    const obs = await observed(adapter, host, [agent], snapshot);
    expect(obs.region).toEqual([HOST_PANE, agent]);
    expect(obs.hostSize).toEqual({ cols: 119, rows: 48 });
    expect(obs.regionIsWindow).toBe(false);
    expect(obs.manual).toBeUndefined();
    const area = obs.cells!.reduce((sum, c) => sum + c.cols * c.rows, 0);
    expect(area).toBe(119 * 48);
    expect(obs.cells!.every((cell) => cell.x >= 0 && cell.y >= 0)).toBe(true);
  });

  it("classifies parked, elsewhere, and engaged panes", async () => {
    const { fake, adapter, host } = world();
    const snapshot = await snapshotOf(adapter, host);
    const a = split(fake, HOST_PANE, "-h");
    const b = split(fake, a, "-v");
    const hidden = fake
      .exec(["new-window", "-d", "-n", "x", "-P", "-F", "#{pane_id}"])
      .trim();
    const park: LayoutOp = { kind: "park", paneId: b };
    const { outcomes } = await adapter.apply({
      host,
      ops: [park],
      managed: [a, b],
      snapshot,
    });
    expect(outcomes[0]!.status).toBe("applied");
    fake.attach("$0");
    const obs = await observed(adapter, host, [a, b, hidden, "%99"], snapshot);
    expect(obs.region).toEqual([HOST_PANE, a]);
    expect(obs.parked).toEqual([b]);
    expect(obs.elsewhere).toEqual([hidden]);
    expect(obs.engagedPaneId).toBe(HOST_PANE);
  });

  it("parses tmux 3.8 JSON layouts into the same observation", async () => {
    const legacy = world("3.4");
    const json = world("3.8");
    const results = [];
    for (const { fake, adapter, host } of [legacy, json]) {
      const snapshot = await snapshotOf(adapter, host);
      const agent = split(fake, HOST_PANE, "-v");
      const { fingerprint: _ignored, ...obs } = await observed(
        adapter,
        host,
        [agent],
        snapshot,
      );
      results.push(obs);
    }
    expect(results[1]).toEqual(results[0]);
  });

  it("switches to manual when the structure outside the region changes", async () => {
    const { fake, adapter, host } = world();
    const snapshot = await snapshotOf(adapter, host);
    split(fake, "%1", "-v");
    const obs = await observed(adapter, host, [], snapshot);
    expect(obs.manual).toBe("structure");
  });

  it("excludes floating panes and goes manual when one overlaps", async () => {
    const { fake, adapter, host } = world("3.8");
    const snapshot = await snapshotOf(adapter, host);
    const window = fake.paneWindow(HOST_PANE).id;
    fake.addFloating(window, { x: 2, y: 2, w: 20, h: 5 });
    expect(
      (await observed(adapter, host, [], snapshot)).manual,
    ).toBeUndefined();
    fake.addFloating(window, { x: 100, y: 2, w: 20, h: 5 });
    const obs = await observed(adapter, host, [], snapshot);
    expect(obs.manual).toBe("floating");
  });

  it("reports a host that left its window and a host that is gone", async () => {
    const { fake, adapter, host } = world();
    const snapshot = await snapshotOf(adapter, host);
    fake.exec(["break-pane", "-d", "-s", HOST_PANE, "-t", "$0:"]);
    expect((await observed(adapter, host, [], snapshot)).manual).toBe(
      "host-window",
    );
    fake.exec(["kill-pane", "-t", HOST_PANE]);
    expect(await adapter.observe({ host, managed: [] })).toEqual({
      ok: false,
      reason: "host-gone",
    });
  });

  it("rejects malformed snapshots and listings", async () => {
    const { adapter, host } = world();
    const snapshot = await snapshotOf(adapter, host);
    expect(
      await adapter.observe({
        host,
        managed: [],
        snapshot: { ...snapshot, data: "{not json" },
      }),
    ).toEqual({ ok: false, reason: "malformed" });
    const garbage: TmuxRunner = {
      run: async (args) =>
        args.includes("#{version}") ? "3.4\n" : "%0\tbroken\n",
      runSync: () => "",
    };
    const broken = new TmuxLayoutAdapter({ runner: garbage });
    expect(await broken.observe({ host, managed: [] })).toEqual({
      ok: false,
      reason: "malformed",
    });
  });
});

describe("tmux operations", () => {
  it("parks into one shared parking window and unparks focus-neutrally", async () => {
    const { fake, adapter, host } = world();
    fake.attach("$0");
    const snapshot = await snapshotOf(adapter, host);
    const a = split(fake, HOST_PANE, "-h");
    const b = split(fake, a, "-v");
    const focus = fake.focusState();
    const ops: LayoutOp[] = [
      { kind: "park", paneId: a },
      { kind: "park", paneId: b },
    ];
    const { outcomes } = await adapter.apply({
      host,
      ops,
      managed: [a, b],
      snapshot,
    });
    expect(outcomes.map((o) => o.status)).toEqual(["applied", "applied"]);
    const parking = fake.paneWindow(a);
    expect(fake.paneWindow(b)).toBe(parking);
    expect(parking.options.get(PARKING_OPTION)).toBe(HOST_PANE);
    expect(parking.name).toBe("subagents");
    expect(fake.calls).toContainEqual([
      "break-pane",
      "-d",
      "-s",
      a,
      "-t",
      "$0:",
      "-n",
      "subagents",
    ]);
    const unpark: LayoutOp = {
      kind: "unpark",
      paneId: b,
      anchorPaneId: HOST_PANE,
      direction: "left",
    };
    const back = await adapter.apply({
      host,
      ops: [unpark],
      managed: [a, b],
      snapshot,
    });
    expect(back.outcomes[0]!.status).toBe("applied");
    expect(fake.calls).toContainEqual([
      "join-pane",
      "-d",
      "-h",
      "-b",
      "-s",
      b,
      "-t",
      HOST_PANE,
    ]);
    expect(fake.tiled(fake.paneWindow(HOST_PANE))).toEqual([
      "%1",
      b,
      HOST_PANE,
    ]);
    expect(fake.focusState()).toEqual({ ...focus, [parking.id]: a });
    expect(fake.calls.some((call) => call[0] === "select-pane")).toBe(false);
  });

  it("keeps a parked pane's space inside the region", async () => {
    for (const version of ["3.4", "3.8"]) {
      // Host above an unmanaged pane; the agent sits between them.
      const fake = new FakeTmux({ version });
      fake.newSession("main", 160, 48);
      split(fake, HOST_PANE, "-v");
      const adapter = new TmuxLayoutAdapter({ runner: fake.runner });
      const host: LayoutHost = { mux: "tmux", hostPaneId: HOST_PANE };
      const snapshot = await snapshotOf(adapter, host);
      const before = unmanagedCell(fake, "%1");
      const a = split(fake, HOST_PANE, "-v");
      const park: LayoutOp = { kind: "park", paneId: a };
      const { outcomes } = await adapter.apply({
        host,
        ops: [park],
        managed: [a],
        snapshot,
      });
      expect(outcomes[0]!.status).toBe("applied");
      expect(unmanagedCell(fake, "%1")).toBe(before);
      expect(fake.paneWindow(a).options.get(PARKING_OPTION)).toBe(HOST_PANE);
    }
  });

  it("never moves the engaged pane unless the user named it", async () => {
    const { fake, adapter, host } = world();
    const snapshot = await snapshotOf(adapter, host);
    const a = split(fake, HOST_PANE, "-h");
    const b = split(fake, a, "-v");
    fake.attach("$0");
    fake.exec(["select-pane", "-t", a]);
    for (const op of [
      { kind: "park", paneId: a },
      { kind: "swap", a, b },
    ] as LayoutOp[]) {
      const { outcomes } = await adapter.apply({
        host,
        ops: [op],
        managed: [a, b],
        snapshot,
      });
      expect(outcomes[0]).toEqual({ op, status: "refused", reason: "engaged" });
    }
    const park: LayoutOp = { kind: "park", paneId: a };
    const explicit = await adapter.apply({
      host,
      ops: [park],
      managed: [a, b],
      snapshot,
      explicitPanes: [a],
    });
    expect(explicit.outcomes[0]!.status).toBe("applied");
  });

  it("refuses membership changes in a zoomed window", async () => {
    const { fake, adapter, host } = world();
    const snapshot = await snapshotOf(adapter, host);
    const a = split(fake, HOST_PANE, "-h");
    fake.exec(["resize-pane", "-Z", "-t", HOST_PANE]);
    const park: LayoutOp = { kind: "park", paneId: a };
    const { outcomes } = await adapter.apply({
      host,
      ops: [park],
      managed: [a],
      snapshot,
    });
    expect(outcomes[0]).toEqual({
      op: park,
      status: "refused",
      reason: "zoomed",
    });
    expect(fake.paneWindow(HOST_PANE).zoomed).toBe(true);
  });

  it("swaps with -d and stops the batch at the first refusal", async () => {
    const { fake, adapter, host } = world();
    const snapshot = await snapshotOf(adapter, host);
    const a = split(fake, HOST_PANE, "-h");
    const b = split(fake, a, "-v");
    const ops: LayoutOp[] = [
      { kind: "swap", a, b },
      { kind: "park", paneId: "%77" },
      { kind: "park", paneId: a },
    ];
    const { outcomes } = await adapter.apply({
      host,
      ops,
      managed: [a, b],
      snapshot,
    });
    expect(outcomes.map((o) => o.status)).toEqual([
      "applied",
      "refused",
      "skipped",
    ]);
    expect(fake.calls).toContainEqual(["swap-pane", "-d", "-s", a, "-t", b]);
    expect(fake.tiled(fake.paneWindow(HOST_PANE))).toEqual([
      "%1",
      HOST_PANE,
      b,
      a,
    ]);
  });

  it("rewrites only the region and keeps other cells byte-identical", async () => {
    const { fake, adapter, host } = world();
    const snapshot = await snapshotOf(adapter, host);
    const a = split(fake, HOST_PANE, "-h");
    const b = split(fake, a, "-v");
    const before = unmanagedCell(fake, "%1");
    const obs = await observed(adapter, host, [a, b], snapshot);
    const { cols, rows } = obs.hostSize;
    const cells: PaneCell[] = [
      { paneId: HOST_PANE, x: 0, y: 0, cols: 70, rows },
      { paneId: a, x: 70, y: 0, cols: cols - 70, rows: 20 },
      { paneId: b, x: 70, y: 20, cols: cols - 70, rows: rows - 20 },
    ];
    const op: LayoutOp = { kind: "geometry", cells };
    const { outcomes } = await adapter.apply({
      host,
      ops: [op],
      managed: [a, b],
      snapshot,
      expectFingerprint: obs.fingerprint,
    });
    expect(outcomes[0]!.status).toBe("applied");
    expect(unmanagedCell(fake, "%1")).toBe(before);
    expect((await observed(adapter, host, [a, b], snapshot)).cells).toEqual(
      cells,
    );
    const layoutCall = fake.calls.find((call) => call[0] === "if-shell")!;
    expect(layoutCall[4]).toMatch(
      /^#\{\?#\{==:#\{=4:window_layout\},[0-9a-f]{4}\},#\{==:#\{m:\*_%1=0:/,
    );
    expect(layoutCall[6]).toBe(`display-message -p ${CAS_MISMATCH_MARKER}`);
  });

  it("refuses geometry when the layout changed under it", async () => {
    const { fake, adapter, host } = world();
    const snapshot = await snapshotOf(adapter, host);
    const a = split(fake, HOST_PANE, "-h");
    const obs = await observed(adapter, host, [a], snapshot);
    const { cols, rows } = obs.hostSize;
    const op: LayoutOp = {
      kind: "geometry",
      cells: [
        { paneId: HOST_PANE, x: 0, y: 0, cols: 70, rows },
        { paneId: a, x: 70, y: 0, cols: cols - 70, rows },
      ],
    };
    const racing: TmuxRunner = {
      run: async (args, options) => {
        // The user resizes between the adapter's read and its select-layout.
        if (args.includes("if-shell")) {
          fake.exec(["resize-pane", "-t", "%1", "-x", "30"]);
        }
        return fake.runner.run(args, options);
      },
      runSync: fake.runner.runSync,
    };
    const raced = new TmuxLayoutAdapter({ runner: racing });
    const result = await raced.apply({
      host,
      ops: [op],
      managed: [a],
      snapshot,
    });
    expect(result.outcomes[0]).toEqual({
      op,
      status: "refused",
      reason: "stale",
    });
    const stale = await adapter.apply({
      host,
      ops: [op],
      managed: [a],
      snapshot,
      expectFingerprint: obs.fingerprint,
    });
    expect(stale.outcomes[0]).toEqual({
      op,
      status: "refused",
      reason: "stale",
    });
  });

  it("refuses geometry that does not tile the region or match its panes", async () => {
    const { fake, adapter, host } = world();
    const snapshot = await snapshotOf(adapter, host);
    const a = split(fake, HOST_PANE, "-h");
    const obs = await observed(adapter, host, [a], snapshot);
    const { cols, rows } = obs.hostSize;
    const bad: LayoutOp[] = [
      {
        kind: "geometry",
        cells: [{ paneId: HOST_PANE, x: 0, y: 0, cols, rows }],
      },
      {
        kind: "geometry",
        cells: [
          { paneId: HOST_PANE, x: 0, y: 0, cols: 10, rows },
          { paneId: a, x: 20, y: 0, cols: cols - 20, rows },
        ],
      },
      // Assigning the host to the right cell would reorder panes.
      {
        kind: "geometry",
        cells: [
          { paneId: a, x: 0, y: 0, cols: 60, rows },
          { paneId: HOST_PANE, x: 60, y: 0, cols: cols - 60, rows },
        ],
      },
    ];
    const reasons = [];
    for (const op of bad) {
      const { outcomes } = await adapter.apply({
        host,
        ops: [op],
        managed: [a],
        snapshot,
      });
      reasons.push(outcomes[0]!.status === "refused" && outcomes[0]!.reason);
    }
    expect(reasons).toEqual(["invalid", "invalid", "order"]);
  });

  it("zooms and focuses only on request", async () => {
    const { fake, adapter, host } = world();
    const a = split(fake, HOST_PANE, "-h");
    const ops: LayoutOp[] = [
      { kind: "zoom", paneId: a, on: true },
      { kind: "zoom", paneId: a, on: true },
      { kind: "zoom", paneId: a, on: false },
      { kind: "focus", paneId: a },
    ];
    const sent = fake.calls.length;
    for (const op of ops) {
      const { outcomes } = await adapter.apply({
        host,
        ops: [op],
        managed: [a],
      });
      expect(outcomes[0]).toEqual({
        op,
        status: "refused",
        reason: "not-explicit",
      });
    }
    const reads = new Set(["list-panes", "display-message"]);
    expect(fake.calls.slice(sent).every((c) => reads.has(c[0]!))).toBe(true);
    const { outcomes } = await adapter.apply({
      host,
      ops,
      managed: [a],
      explicitPanes: [a],
    });
    expect(outcomes.every((o) => o.status === "applied")).toBe(true);
    expect(fake.paneWindow(HOST_PANE).zoomed).toBe(false);
    expect(fake.paneWindow(HOST_PANE).active).toBe(a);
    expect(fake.calls.filter((c) => c[0] === "resize-pane")).toHaveLength(2);
  });

  it("applies native layouts only when the region is the whole window", async () => {
    const lone = new FakeTmux();
    lone.newSession("main", 160, 48);
    const adapter = new TmuxLayoutAdapter({ runner: lone.runner });
    const host: LayoutHost = { mux: "tmux", hostPaneId: HOST_PANE };
    const snapshot = await snapshotOf(adapter, host);
    split(lone, HOST_PANE, "-h");
    const native: LayoutOp = { kind: "native", name: "main-vertical" };
    const ok = await adapter.apply({
      host,
      ops: [native],
      managed: [],
      snapshot,
    });
    expect(ok.outcomes[0]!.status).toBe("applied");
    const shared = world();
    const snap2 = await snapshotOf(shared.adapter, shared.host);
    const refused = await shared.adapter.apply({
      host: shared.host,
      ops: [native, { kind: "native", name: "bogus" }],
      managed: [],
      snapshot: snap2,
    });
    expect(refused.outcomes[0]).toEqual({
      op: native,
      status: "refused",
      reason: "region",
    });
  });

  it("restores the original arrangement exactly, also after a resize", async () => {
    const { fake, adapter, host } = world();
    const snapshot = await snapshotOf(adapter, host);
    const original = serializeLayout(fake.paneWindow(HOST_PANE).root);
    const a = split(fake, HOST_PANE, "-h", "-b");
    const restore: LayoutOp = { kind: "restore" };
    const blocked = await adapter.apply({
      host,
      ops: [restore],
      managed: [a],
      snapshot,
    });
    expect(blocked.outcomes[0]).toEqual({
      op: restore,
      status: "refused",
      reason: "mismatch",
    });
    fake.exec(["kill-pane", "-t", a]);
    // The closed pane's space went to the unmanaged neighbour.
    expect(serializeLayout(fake.paneWindow(HOST_PANE).root)).not.toBe(original);
    const done = await adapter.apply({
      host,
      ops: [restore],
      managed: [],
      snapshot,
    });
    expect(done.outcomes[0]!.status).toBe("applied");
    expect(serializeLayout(fake.paneWindow(HOST_PANE).root)).toBe(original);
    fake.exec(["resize-window", "-t", HOST_PANE, "-x", "200", "-y", "60"]);
    split(fake, HOST_PANE, "-v");
    fake.exec(["kill-pane", "-t", "%3"]);
    expect(adapter.restoreSync(host, snapshot)).toEqual({
      ok: true,
      changed: false,
    });
    fake.exec(["resize-pane", "-t", "%1", "-x", "20"]);
    expect(adapter.restoreSync(host, snapshot)).toEqual({
      ok: true,
      changed: true,
    });
    const root = fake.paneWindow(HOST_PANE).root;
    expect(root.w).toBe(200);
    expect(layoutPanes(root)[0]!.w).toBe(Math.round((200 - 1) * (40 / 159)));
  });

  it("restoreSync refuses mismatches and malformed snapshots without throwing", async () => {
    const { fake, adapter, host } = world();
    const snapshot = await snapshotOf(adapter, host);
    split(fake, HOST_PANE, "-h");
    expect(adapter.restoreSync(host, snapshot)).toEqual({
      ok: false,
      reason: "mismatch",
    });
    expect(adapter.restoreSync(host, { ...snapshot, data: "[]" })).toEqual({
      ok: false,
      reason: "malformed",
    });
    expect(
      adapter.restoreSync({ ...host, hostPaneId: "%5" }, snapshot),
    ).toEqual({ ok: false, reason: "malformed" });
    fake.failWhen = () => true;
    expect(adapter.restoreSync(host, snapshot)).toEqual({
      ok: false,
      reason: "command-failed",
    });
  });

  it("reports sent commands that fail and refuses after abort", async () => {
    const { fake, adapter, host } = world();
    const snapshot = await snapshotOf(adapter, host);
    const a = split(fake, HOST_PANE, "-h");
    fake.failWhen = (argv) => argv[0] === "break-pane";
    const park: LayoutOp = { kind: "park", paneId: a };
    const { outcomes } = await adapter.apply({
      host,
      ops: [park],
      managed: [a],
      snapshot,
    });
    expect(outcomes[0]).toEqual({
      op: park,
      status: "failed",
      reason: "command-failed",
    });
    const controller = new AbortController();
    controller.abort();
    const aborted = await adapter.apply({
      host,
      ops: [park],
      managed: [a],
      signal: controller.signal,
    });
    expect(aborted.outcomes[0]).toEqual({
      op: park,
      status: "refused",
      reason: "aborted",
    });
  });

  it("routes every command to the host's server", async () => {
    const { fake, adapter, host } = world();
    const seen: string[][] = [];
    const spy: TmuxRunner = {
      run: async (args, options) => {
        seen.push([...args]);
        return fake.runner.run(args, options);
      },
      runSync: fake.runner.runSync,
    };
    const routed = new TmuxLayoutAdapter({ runner: spy });
    await routed.observe({ host, managed: [] });
    await routed.observe({
      host: { ...host, server: "/tmp/tmux-1/x" },
      managed: [],
    });
    expect(seen[1]!.slice(0, 2)).toEqual(["-L", "pi-test"]);
    expect(seen[2]!.slice(0, 2)).toEqual(["-S", "/tmp/tmux-1/x"]);
    void adapter;
  });
});

describe("tmux layout loop", () => {
  it("places, parks overflow, refills, and restores the original", async () => {
    const fake = new FakeTmux();
    fake.newSession("main", 200, 50);
    fake.exec(["split-window", "-d", "-v", "-t", HOST_PANE, "-l", "10"]);
    fake.attach("$0");
    const original = serializeLayout(fake.paneWindow(HOST_PANE).root);
    const host: LayoutHost = { mux: "tmux", hostPaneId: HOST_PANE };
    const harness = await TmuxLayoutHarness.create(
      fake.runner,
      host,
      config({ preset: preset("main-stack"), cap: 2 }),
    );
    const bottom = unmanagedCell(fake, "%1");
    for (const key of ["a", "b", "c"]) await harness.launch(key);
    const obs = await harness.observe();
    expect(obs.region).toHaveLength(3);
    // Overflow is created out of view and stays there until a slot frees.
    expect(obs.elsewhere).toEqual([harness.panes.get("c")]);
    expect(unmanagedCell(fake, "%1")).toBe(bottom);
    expect(fake.engaged()).toEqual([HOST_PANE]);
    const failures = harness.steps
      .flatMap((s) => s.outcomes)
      .filter((o) => o.status !== "applied");
    expect(failures).toEqual([]);
    await harness.close("a");
    const refilled = await harness.observe();
    expect(refilled.region).toContain(harness.panes.get("c"));
    expect(refilled.elsewhere).toEqual([]);
    await harness.close("b");
    await harness.close("c");
    await harness.step({ type: "tick" }, 120_000);
    expect(serializeLayout(fake.paneWindow(HOST_PANE).root)).toBe(original);
    expect(fake.engaged()).toEqual([HOST_PANE]);
  });
});

describe("tmux managed-region enforcement", () => {
  /** Host right of a user pane, plus a second session someone else owns. */
  async function guardedWorld() {
    const { fake, adapter, host } = world();
    const other = fake.newSession("other", 160, 48);
    const snapshot = await snapshotOf(adapter, host);
    const a = split(fake, HOST_PANE, "-h");
    const b = split(fake, a, "-v");
    return { fake, adapter, host, snapshot, user: "%1", other, a, b };
  }

  const MUTATIONS = new Set(["list-panes", "display-message"]);

  it("refuses to move the host, unmanaged panes, or other sessions' panes", async () => {
    const { fake, adapter, host, snapshot, user, other, a, b } =
      await guardedWorld();
    await adapter.apply({
      host,
      ops: [{ kind: "park", paneId: b }],
      managed: [a, b],
      snapshot,
    });
    const before = serializeLayout(fake.paneWindow(HOST_PANE).root);
    const cases: [LayoutOp, string][] = [
      [{ kind: "park", paneId: user }, "unmanaged"],
      [{ kind: "park", paneId: HOST_PANE }, "invalid"],
      [{ kind: "park", paneId: other.paneId }, "unmanaged"],
      [{ kind: "swap", a: HOST_PANE, b: other.paneId }, "invalid"],
      [{ kind: "swap", a, b: user }, "unmanaged"],
      [{ kind: "swap", a, b: other.paneId }, "unmanaged"],
      [
        { kind: "unpark", paneId: b, anchorPaneId: user, direction: "down" },
        "region",
      ],
      [
        {
          kind: "unpark",
          paneId: other.paneId,
          anchorPaneId: HOST_PANE,
          direction: "down",
        },
        "unmanaged",
      ],
      [
        {
          kind: "unpark",
          paneId: a,
          anchorPaneId: HOST_PANE,
          direction: "down",
        },
        "invalid",
      ],
    ];
    for (const [op, reason] of cases) {
      const sent = fake.calls.length;
      const { outcomes } = await adapter.apply({
        host,
        ops: [op],
        managed: [a, b],
        snapshot,
      });
      expect(outcomes[0]).toEqual({ op, status: "refused", reason });
      expect(fake.calls.slice(sent).every((c) => MUTATIONS.has(c[0]!))).toBe(
        true,
      );
    }
    expect(serializeLayout(fake.paneWindow(HOST_PANE).root)).toBe(before);
    expect(fake.paneWindow(other.paneId).id).toBe(other.windowId);
  });

  it("refuses a managed pane that sits in someone else's window", async () => {
    const { fake, adapter, host, snapshot, other, a } = await guardedWorld();
    // A managed pane the user dragged into another session's window.
    fake.exec(["join-pane", "-d", "-s", a, "-t", other.paneId]);
    const unpark: LayoutOp = {
      kind: "unpark",
      paneId: a,
      anchorPaneId: HOST_PANE,
      direction: "right",
    };
    const { outcomes } = await adapter.apply({
      host,
      ops: [unpark],
      managed: [a],
      snapshot,
    });
    expect(outcomes[0]).toEqual({
      op: unpark,
      status: "refused",
      reason: "region",
    });
  });

  it("swaps a visible agent with a parked one", async () => {
    const { fake, adapter, host, snapshot, a, b } = await guardedWorld();
    await adapter.apply({
      host,
      ops: [{ kind: "park", paneId: b }],
      managed: [a, b],
      snapshot,
    });
    const swap: LayoutOp = { kind: "swap", a, b };
    const { outcomes } = await adapter.apply({
      host,
      ops: [swap],
      managed: [a, b],
      snapshot,
    });
    expect(outcomes[0]!.status).toBe("applied");
    expect(fake.paneWindow(b).id).toBe(fake.paneWindow(HOST_PANE).id);
    expect(fake.paneWindow(a).options.get(PARKING_OPTION)).toBe(HOST_PANE);
  });
});

describe("tmux guards fail closed", () => {
  function racing(fake: FakeTmux, change: () => void): TmuxRunner {
    return {
      run: async (args, options) => {
        if (args.includes("if-shell")) change();
        return fake.runner.run(args, options);
      },
      runSync: fake.runner.runSync,
    };
  }

  it("refuses when focus, zoom, or an outside pane changes before apply", async () => {
    const scenarios: [
      string,
      (fake: FakeTmux, a: string, b: string) => void,
    ][] = [
      ["focus moves", (fake, a) => fake.exec(["select-pane", "-t", a])],
      [
        "window zooms",
        (fake) => fake.exec(["resize-pane", "-Z", "-t", HOST_PANE]),
      ],
      ["session attaches", (fake) => fake.attach("$0")],
    ];
    const kinds = ["park", "swap"] as const;
    for (const [, change] of scenarios) {
      for (const kind of kinds) {
        const { fake, adapter, host } = world();
        const snapshot = await snapshotOf(adapter, host);
        const a = split(fake, HOST_PANE, "-h");
        const b = split(fake, a, "-v");
        const raced = new TmuxLayoutAdapter({
          runner: racing(fake, () => change(fake, a, b)),
        });
        const before = serializeLayout(fake.paneWindow(HOST_PANE).root);
        const op: LayoutOp =
          kind === "park" ? { kind, paneId: b } : { kind, a, b };
        const { outcomes } = await raced.apply({
          host,
          ops: [op],
          managed: [a, b],
          snapshot,
        });
        expect(outcomes[0]).toEqual({ op, status: "refused", reason: "stale" });
        expect(serializeLayout(fake.paneWindow(HOST_PANE).root)).toBe(before);
      }
    }
  });

  it("refuses to unpark a pane the user just started looking at", async () => {
    const { fake, adapter, host } = world();
    fake.attach("$0");
    const snapshot = await snapshotOf(adapter, host);
    const a = split(fake, HOST_PANE, "-h");
    const b = split(fake, a, "-v");
    await adapter.apply({
      host,
      ops: [
        { kind: "park", paneId: a },
        { kind: "park", paneId: b },
      ],
      managed: [a, b],
      snapshot,
    });
    const parking = fake.paneWindow(a);
    const raced = new TmuxLayoutAdapter({
      runner: racing(fake, () => {
        fake.exec(["select-window", "-t", parking.id]);
        fake.exec(["select-pane", "-t", a]);
      }),
    });
    const unpark: LayoutOp = {
      kind: "unpark",
      paneId: a,
      anchorPaneId: HOST_PANE,
      direction: "right",
    };
    const { outcomes } = await raced.apply({
      host,
      ops: [unpark],
      managed: [a, b],
      snapshot,
    });
    expect(outcomes[0]).toEqual({
      op: unpark,
      status: "refused",
      reason: "stale",
    });
    expect(fake.paneWindow(a)).toBe(parking);
  });
});

describe("tmux server version and robustness", () => {
  it("gates on the server version, not the client binary", async () => {
    for (const [client, server, caps] of [
      ["tmux 3.8", "3.4", true],
      ["tmux 3.4", "3.1", false],
    ] as const) {
      const fake = new FakeTmux({ version: server });
      fake.newSession("main", 160, 48);
      split(fake, HOST_PANE, "-h", "-b", "-l", "40");
      const runner: TmuxRunner = {
        run: async (args, options) =>
          args[0] === "-V" ? `${client}\n` : fake.runner.run(args, options),
        runSync: fake.runner.runSync,
      };
      const adapter = new TmuxLayoutAdapter({ runner });
      const host: LayoutHost = { mux: "tmux", hostPaneId: HOST_PANE };
      const negotiated = await adapter.capabilities(host);
      expect(negotiated.observe === "geometry").toBe(caps);
      if (!caps) continue;
      // Agent left of the host: tmux 3.4 gives its space to the user pane.
      const snapshot = await snapshotOf(adapter, host);
      const before = unmanagedCell(fake, "%1");
      const a = split(fake, HOST_PANE, "-h", "-b");
      const { outcomes } = await adapter.apply({
        host,
        ops: [{ kind: "park", paneId: a }],
        managed: [a],
        snapshot,
      });
      expect(outcomes[0]!.status).toBe("applied");
      expect(unmanagedCell(fake, "%1")).toBe(before);
    }
  });

  it("never rejects or throws on corrupt snapshot data", async () => {
    const { adapter, host } = world();
    const snapshot = await snapshotOf(adapter, host);
    for (const data of [
      "null",
      "[]",
      "5",
      '"text"',
      '{"v":1,"windowId":5,"layout":"x"}',
      '{"v":1,"windowId":"@0","layout":null}',
      '{"v":1,"windowId":"@0","layout":"0000,1x1,0,0,0"}',
    ]) {
      const bad = { ...snapshot, data };
      expect(
        await adapter.observe({ host, managed: [], snapshot: bad }),
      ).toEqual({
        ok: false,
        reason: "malformed",
      });
      const restore: LayoutOp = { kind: "restore" };
      const { outcomes } = await adapter.apply({
        host,
        ops: [restore],
        managed: [],
        snapshot: bad,
      });
      expect(outcomes[0]).toEqual({
        op: restore,
        status: "refused",
        reason: "no-snapshot",
      });
      expect(adapter.restoreSync(host, bad)).toEqual({
        ok: false,
        reason: "malformed",
      });
    }
  });

  it("maps any restoreSync failure to a closed reason and honours its deadline", async () => {
    const { fake, host } = world();
    const healthy = new TmuxLayoutAdapter({ runner: fake.runner });
    const snapshot = await snapshotOf(healthy, host);
    const exploding = new TmuxLayoutAdapter({
      runner: {
        run: fake.runner.run,
        runSync: () => {
          throw new TypeError("unexpected");
        },
      },
    });
    expect(exploding.restoreSync(host, snapshot)).toEqual({
      ok: false,
      reason: "malformed",
    });
    split(fake, HOST_PANE, "-h");
    fake.exec(["kill-pane", "-t", "%2"]);
    fake.exec(["resize-pane", "-t", "%1", "-x", "20"]);
    let calls = 0;
    const slow = new TmuxLayoutAdapter({
      restoreBudgetMs: 30,
      runner: {
        run: fake.runner.run,
        runSync: (args, options) => {
          calls += 1;
          Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 40);
          return fake.runner.runSync(args, options);
        },
      },
    });
    expect(slow.restoreSync(host, snapshot)).toEqual({
      ok: false,
      reason: "timeout",
    });
    expect(calls).toBe(1);
  });

  it("reads parking tags without trusting other windows' option values", async () => {
    const { fake, adapter, host } = world();
    const snapshot = await snapshotOf(adapter, host);
    const a = split(fake, HOST_PANE, "-h");
    const stray = fake
      .exec(["new-window", "-d", "-n", "x", "-P", "-F", "#{pane_id}"])
      .trim();
    fake.paneWindow(stray).options.set(PARKING_OPTION, "%0\tbroken\nrow");
    await adapter.apply({
      host,
      ops: [{ kind: "park", paneId: a }],
      managed: [a],
      snapshot,
    });
    const obs = await observed(adapter, host, [a, stray], snapshot);
    expect(obs.parked).toEqual([a]);
    expect(obs.elsewhere).toEqual([stray]);
  });

  it("handles tmux 3.7 floating panes in the legacy layout", async () => {
    const { fake, adapter, host } = world("3.7");
    const snapshot = await snapshotOf(adapter, host);
    const window = fake.paneWindow(HOST_PANE).id;
    fake.addFloating(window, { x: 2, y: 2, w: 20, h: 5 });
    expect(fake.layoutString(fake.paneWindow(HOST_PANE))).toMatch(
      /<20x5,2,2,\d+>$/,
    );
    const a = split(fake, HOST_PANE, "-v");
    const obs = await observed(adapter, host, [a], snapshot);
    expect(obs.manual).toBeUndefined();
    expect(obs.region).toEqual([HOST_PANE, a]);
    fake.addFloating(window, { x: 100, y: 2, w: 20, h: 5 });
    expect((await observed(adapter, host, [a], snapshot)).manual).toBe(
      "floating",
    );
  });

  it("rejects parking window names tmux would have to escape", () => {
    expect(() => new TmuxLayoutAdapter({ parkingWindowName: "it's" })).toThrow(
      "Invalid parking window name",
    );
  });
});
