import { describe, expect, it } from "vitest";
import { NO_LAYOUT_CAPABILITIES, type LayoutOp } from "../src/layout-core";
import type { LayoutHost } from "../src/layout-adapter-contract";
import {
  HERDR_PARKING_LABEL,
  HerdrLayoutAdapter,
  herdrCapabilitiesFromHelp,
} from "../src/layout-adapters/herdr";
import { LAYOUT_ADAPTERS } from "../src/layout-adapters";
import { herdrCoreLayoutAdapter } from "../src/layout-adapters/herdr-core";
import { FakeHerdr, HERDR_090_PANE_HELP } from "./helpers/fake-herdr";
import { describeLayoutAdapterContract } from "./helpers/layout-adapter-contract-kit";

const SOCKET = "/tmp/herdr-layout-test.sock";

/** Operation tests force parking on; it is off by default. */
function setup(parking = true) {
  const fake = new FakeHerdr();
  const host: LayoutHost = {
    mux: "herdr",
    hostPaneId: "w1:p1",
    server: SOCKET,
  };
  const adapter = new HerdrLayoutAdapter({ runner: fake.runner, parking });
  return { fake, host, adapter };
}

function moves(fake: FakeHerdr): string[][] {
  return fake.calls
    .map((call) => [...call.args])
    .filter((args) => args[1] === "move");
}

describeLayoutAdapterContract("herdr (simulator)", () => {
  const { fake, host, adapter } = setup();
  let anchor = host.hostPaneId;
  return {
    adapter,
    host,
    addPane: () => (anchor = fake.split(anchor)),
    focusState: () => fake.focused(),
  };
});

describe("herdr layout adapter capabilities", () => {
  it("is registered for Herdr while Herdr Core keeps no layout support", async () => {
    expect(LAYOUT_ADAPTERS.herdr).toBeInstanceOf(HerdrLayoutAdapter);
    expect(LAYOUT_ADAPTERS["herdr-core"]).toBe(herdrCoreLayoutAdapter);
    expect(
      await herdrCoreLayoutAdapter.capabilities({
        mux: "herdr-core",
        hostPaneId: "terminal-1",
      }),
    ).toBe(NO_LAYOUT_CAPABILITIES);
  });

  it("negotiates placement and membership from pane help, parking only on opt-in", async () => {
    const { adapter, host, fake } = setup(false);
    const caps = await adapter.capabilities(host);
    expect(caps).toMatchObject({
      placement: "anchor",
      directions: ["right", "down"],
      placementSize: true,
      hiddenCreate: true,
      observe: "membership",
      park: false,
      unpark: false,
      swap: false,
      resize: false,
      zoom: false,
      focus: false,
      applyGeometry: false,
      focusNeutral: true,
      restore: "none",
    });
    // Help is static, needs no server, and is read once.
    await adapter.capabilities(host);
    expect(fake.calls.map((call) => call.args)).toEqual([["pane", "help"]]);
    const agent = fake.split(host.hostPaneId);
    expect(
      (
        await adapter.apply({
          host,
          managed: [agent],
          ops: [{ kind: "park", paneId: agent }],
        })
      ).outcomes[0],
    ).toMatchObject({ status: "refused", reason: "unsupported" });
    expect(moves(fake)).toEqual([]);

    const parking = setup();
    expect(await parking.adapter.capabilities(parking.host)).toMatchObject({
      park: true,
      unpark: true,
    });
    expect(
      herdrCapabilitiesFromHelp(HERDR_090_PANE_HELP, { parking: true }),
    ).toMatchObject({ park: true, unpark: true });
  });

  it("degrades with the command contract it can read", () => {
    const withoutMove = HERDR_090_PANE_HELP.split("\n")
      .filter((line) => !line.includes("pane move"))
      .join("\n");
    expect(herdrCapabilitiesFromHelp(withoutMove)).toMatchObject({
      placement: "anchor",
      observe: "membership",
      park: false,
      unpark: false,
    });
    const withoutList = HERDR_090_PANE_HELP.split("\n")
      .filter((line) => !line.includes("pane list"))
      .join("\n");
    expect(herdrCapabilitiesFromHelp(withoutList)).toMatchObject({
      placement: "anchor",
      observe: "none",
      park: false,
    });
    const splitNoRatio = HERDR_090_PANE_HELP.replace(
      "--direction right|down [--ratio FLOAT]",
      "--direction right|down",
    );
    expect(herdrCapabilitiesFromHelp(splitNoRatio).placementSize).toBe(false);
    const noFocusFlag = HERDR_090_PANE_HELP.replace(
      "[--focus] [--no-focus]",
      "[--focus]",
    );
    expect(herdrCapabilitiesFromHelp(noFocusFlag)).toBe(NO_LAYOUT_CAPABILITIES);
    expect(herdrCapabilitiesFromHelp("")).toBe(NO_LAYOUT_CAPABILITIES);
  });

  it("retries a failed help probe instead of caching no capabilities", async () => {
    const { adapter, host, fake } = setup();
    fake.failing = ["pane", "help"];
    expect(await adapter.capabilities(host)).toBe(NO_LAYOUT_CAPABILITIES);
    fake.failing = undefined;
    expect((await adapter.capabilities(host)).placement).toBe("anchor");
  });

  it("targets the host's Herdr server", async () => {
    const { adapter, host, fake } = setup();
    await adapter.observe({ host, managed: [] });
    const reads = fake.calls.filter((call) => call.args[0] === "pane");
    expect(reads.length).toBeGreaterThan(1);
    for (const call of reads) {
      expect(call.env?.["HERDR_SOCKET_PATH"]).toBe(SOCKET);
    }
  });
});

describe("herdr layout adapter observation", () => {
  it("reports the host tab, parked tabs, and panes elsewhere", async () => {
    const { adapter, host, fake } = setup();
    const visible = fake.split(host.hostPaneId);
    const parked = fake.hidden();
    const mixed = fake.hidden();
    fake.split(mixed);
    const unmanaged = fake.split(host.hostPaneId);
    const result = await adapter.observe({
      host,
      managed: [visible, parked, mixed, "w1:p99"],
    });
    if (!result.ok) throw new Error(result.reason);
    expect(result.observation).toMatchObject({
      hostPaneId: host.hostPaneId,
      hostSize: { cols: 200, rows: 50 },
      region: [host.hostPaneId, unmanaged, visible],
      parked: [parked],
      elsewhere: [mixed],
      zoomed: false,
      regionIsWindow: true,
      engagedPaneId: host.hostPaneId,
    });
    expect(result.observation.cells).toBeUndefined();
    expect(result.observation.manual).toBeUndefined();
  });

  it("flags a host that left its original tab and fails closed", async () => {
    const { adapter, host, fake } = setup();
    const snap = await adapter.snapshot({ host });
    if (!snap.ok) throw new Error(snap.reason);
    const other = fake.hidden();
    fake.tabs[0]!.panes = fake.tabs[0]!.panes.filter((p) => p !== "w1:p1");
    fake.tabOf(other)!.panes.push("w1:p1");
    fake.tabs = fake.tabs.filter((tab) => tab.panes.length > 0);
    fake.activeTab = 0;
    const moved = await adapter.observe({
      host,
      managed: [],
      snapshot: snap.snapshot,
    });
    expect(moved.ok && moved.observation.manual).toBe("host-window");

    expect(
      await adapter.observe({
        host,
        managed: [],
        snapshot: { ...snap.snapshot, data: "{" },
      }),
    ).toEqual({ ok: false, reason: "malformed" });
    expect(
      await adapter.observe({
        host: { ...host, hostPaneId: "w1:p77" },
        managed: [],
      }),
    ).toEqual({ ok: false, reason: "host-gone" });
    fake.failing = ["pane", "list"];
    expect(await adapter.observe({ host, managed: [] })).toEqual({
      ok: false,
      reason: "command-failed",
    });
  });
});

describe("herdr layout adapter operations", () => {
  it("parks into a new tab and unparks beside an anchor without moving focus", async () => {
    const { adapter, host, fake } = setup();
    const agent = fake.split(host.hostPaneId);
    const before = fake.focused();
    const park = await adapter.apply({
      host,
      managed: [agent],
      ops: [{ kind: "park", paneId: agent }],
    });
    expect(park.outcomes.map((o) => o.status)).toEqual(["applied"]);
    expect(moves(fake).at(-1)).toEqual([
      ...["pane", "move", agent, "--new-tab", "--workspace", "w1"],
      ...["--label", HERDR_PARKING_LABEL, "--no-focus"],
    ]);
    expect(fake.tabOf(agent)!.id).not.toBe(fake.tabs[0]!.id);
    const parked = await adapter.observe({ host, managed: [agent] });
    expect(parked.ok && parked.observation.parked).toEqual([agent]);

    const unpark = await adapter.apply({
      host,
      managed: [agent],
      ops: [
        {
          kind: "unpark",
          paneId: agent,
          anchorPaneId: host.hostPaneId,
          direction: "down",
        },
      ],
    });
    expect(unpark.outcomes.map((o) => o.status)).toEqual(["applied"]);
    expect(moves(fake).at(-1)).toEqual([
      ...["pane", "move", agent, "--tab", fake.tabs[0]!.id],
      ...["--split", "down", "--target-pane", host.hostPaneId, "--no-focus"],
    ]);
    expect(fake.tabs[0]!.panes).toEqual([host.hostPaneId, agent]);
    expect(fake.focused()).toEqual(before);
  });

  it("refuses unmanaged, out-of-region, engaged, and zoomed panes without sending", async () => {
    const { adapter, host, fake } = setup();
    const agent = fake.split(host.hostPaneId);
    const user = fake.split(host.hostPaneId);
    const away = fake.hidden();
    const shared = fake.hidden();
    fake.split(shared);
    const refusal = async (op: LayoutOp, managed: string[]) => {
      const { outcomes } = await adapter.apply({ host, managed, ops: [op] });
      expect(outcomes).toHaveLength(1);
      expect(outcomes[0]!.status).toBe("refused");
      return outcomes[0]!.status === "refused" ? outcomes[0]!.reason : "";
    };
    const unpark = (paneId: string, anchorPaneId = host.hostPaneId) =>
      ({ kind: "unpark", paneId, anchorPaneId, direction: "right" }) as const;

    expect(await refusal({ kind: "park", paneId: user }, [agent])).toBe(
      "unmanaged",
    );
    expect(
      await refusal({ kind: "park", paneId: host.hostPaneId }, [agent]),
    ).toBe("invalid");
    expect(await refusal({ kind: "park", paneId: away }, [away])).toBe(
      "region",
    );
    expect(await refusal({ kind: "park", paneId: "w1:p99" }, ["w1:p99"])).toBe(
      "missing-pane",
    );
    expect(await refusal(unpark(shared), [shared])).toBe("region");
    expect(await refusal(unpark(away, shared), [away, shared])).toBe("region");
    // A user's pane never anchors an agent, even inside the host tab.
    expect(await refusal(unpark(away, user), [away])).toBe("unmanaged");
    expect(await refusal(unpark(agent), [agent])).toBe("invalid");
    expect(
      await refusal(
        {
          kind: "unpark",
          paneId: away,
          anchorPaneId: agent,
          direction: "left",
        },
        [away, agent],
      ),
    ).toBe("unsupported");

    fake.focusPane(agent);
    expect(await refusal({ kind: "park", paneId: agent }, [agent])).toBe(
      "engaged",
    );
    const explicit = await adapter.apply({
      host,
      managed: [agent],
      explicitPanes: [agent],
      ops: [{ kind: "park", paneId: agent }],
    });
    expect(explicit.outcomes[0]!.status).toBe("applied");
    fake.focusPane(host.hostPaneId);
    fake.focusPane(away);
    expect(await refusal(unpark(away), [away])).toBe("engaged");
    fake.focusPane(host.hostPaneId);

    fake.tabs[0]!.zoomed = true;
    expect(await refusal({ kind: "park", paneId: user }, [user])).toBe(
      "zoomed",
    );
    expect(await refusal(unpark(away), [away])).toBe("zoomed");
    fake.tabs[0]!.zoomed = false;
    expect(moves(fake)).toHaveLength(1);
  });

  it("refuses operations Herdr cannot do focus-neutrally before reading state", async () => {
    const { adapter, host, fake } = setup();
    const a = fake.split(host.hostPaneId);
    const b = fake.split(a);
    await adapter.capabilities(host);
    const calls = fake.calls.length;
    const ops: LayoutOp[] = [
      { kind: "swap", a, b },
      { kind: "resize", paneId: a, cols: 10, rows: 10 },
      { kind: "zoom", paneId: a, on: true },
      { kind: "focus", paneId: a },
      { kind: "native", name: "tiled" },
      { kind: "geometry", cells: [] },
      { kind: "restore" },
    ];
    for (const op of ops) {
      const { outcomes } = await adapter.apply({
        host,
        managed: [a, b],
        explicitPanes: [a, b],
        ops: [op, { kind: "park", paneId: a }],
      });
      expect(outcomes).toEqual([
        { op, status: "refused", reason: "unsupported" },
        { op: { kind: "park", paneId: a }, status: "skipped" },
      ]);
    }
    expect(fake.calls.length).toBe(calls);
  });

  it("moves only on explicit commands while focus is in another workspace", async () => {
    const { adapter, host, fake } = setup();
    const agent = fake.split(host.hostPaneId);
    const away = fake.hidden();
    fake.workspaceActive = false;
    const park = { kind: "park", paneId: agent } as const;
    const unpark = {
      kind: "unpark",
      paneId: away,
      anchorPaneId: host.hostPaneId,
      direction: "right",
    } as const;
    for (const op of [park, unpark]) {
      expect(
        (await adapter.apply({ host, managed: [agent, away], ops: [op] }))
          .outcomes[0],
      ).toEqual({ op, status: "refused", reason: "not-explicit" });
    }
    expect(moves(fake)).toEqual([]);
    const explicit = await adapter.apply({
      host,
      managed: [agent, away],
      explicitPanes: [agent, away],
      ops: [park, unpark],
    });
    expect(explicit.outcomes.map((o) => o.status)).toEqual([
      "applied",
      "applied",
    ]);
  });

  it("never parks the pane the host tab shows focused", async () => {
    const { adapter, host, fake } = setup();
    const agent = fake.split(host.hostPaneId);
    const away = fake.hidden();
    // The user looks at another tab; the host tab remembers the agent.
    fake.focusPane(agent);
    fake.focusPane(away);
    expect(fake.focused().paneId).toBe(away);
    const park = { kind: "park", paneId: agent } as const;
    expect(
      (await adapter.apply({ host, managed: [agent, away], ops: [park] }))
        .outcomes[0],
    ).toEqual({ op: park, status: "refused", reason: "engaged" });
    expect(moves(fake)).toEqual([]);
  });

  it("joins an existing parking tab instead of opening another", async () => {
    const { adapter, host, fake } = setup();
    const first = fake.split(host.hostPaneId);
    const second = fake.split(host.hostPaneId);
    const managed = [first, second];
    for (const paneId of managed) {
      const { outcomes } = await adapter.apply({
        host,
        managed,
        ops: [{ kind: "park", paneId }],
      });
      expect(outcomes[0]!.status).toBe("applied");
    }
    const parkingTab = fake.tabOf(first)!;
    expect(parkingTab.label).toBe(HERDR_PARKING_LABEL);
    expect(moves(fake).at(-1)).toEqual([
      ...["pane", "move", second, "--tab", parkingTab.id],
      ...["--split", "down", "--target-pane", first, "--no-focus"],
    ]);
    expect(parkingTab.panes).toEqual([first, second]);
    const observed = await adapter.observe({ host, managed });
    expect(observed.ok && observed.observation.parked).toEqual(managed);

    // A parking tab that gained a user's pane is not joined.
    const third = fake.split(host.hostPaneId);
    fake.split(first);
    await adapter.apply({
      host,
      managed: [...managed, third],
      ops: [{ kind: "park", paneId: third }],
    });
    expect(moves(fake).at(-1)).toContain("--new-tab");
    fake.failing = ["tab", "list"];
    const fourth = fake.split(host.hostPaneId);
    const fallback = await adapter.apply({
      host,
      managed: [fourth],
      ops: [{ kind: "park", paneId: fourth }],
    });
    expect(fallback.outcomes[0]!.status).toBe("applied");
    expect(moves(fake).at(-1)).toContain("--new-tab");
  });

  it("checks the fingerprint, reads unchanged replies, and reports failures", async () => {
    const { adapter, host, fake } = setup();
    const agent = fake.split(host.hostPaneId);
    const park = { kind: "park", paneId: agent } as const;
    const stale = await adapter.apply({
      host,
      managed: [agent],
      ops: [park],
      expectFingerprint: "old",
    });
    expect(stale.outcomes[0]).toMatchObject({ reason: "stale" });
    const observed = await adapter.observe({ host, managed: [agent] });
    if (!observed.ok) throw new Error(observed.reason);
    const fresh = await adapter.apply({
      host,
      managed: [agent],
      ops: [park],
      expectFingerprint: observed.observation.fingerprint,
    });
    expect(fresh.outcomes[0]!.status).toBe("applied");

    const runner = {
      run: async (args: readonly string[]) =>
        args[1] === "move"
          ? { stdout: reply, stderr: "" }
          : fake.runner.run(args, { timeoutMs: 1 }),
    };
    let reply = JSON.stringify({
      result: { move_result: { changed: false, reason: "zoomed_tab" } },
    });
    const replying = new HerdrLayoutAdapter({ runner, parking: true });
    const unpark = {
      kind: "unpark",
      paneId: agent,
      anchorPaneId: host.hostPaneId,
      direction: "right",
    } as const;
    expect(
      (await replying.apply({ host, managed: [agent], ops: [unpark] }))
        .outcomes[0],
    ).toEqual({ op: unpark, status: "refused", reason: "zoomed" });
    reply = "not json";
    expect(
      (await replying.apply({ host, managed: [agent], ops: [unpark] }))
        .outcomes[0],
    ).toEqual({ op: unpark, status: "failed", reason: "malformed" });
    fake.failing = ["pane", "move"];
    expect(
      (await adapter.apply({ host, managed: [agent], ops: [unpark] }))
        .outcomes[0],
    ).toEqual({ op: unpark, status: "failed", reason: "command-failed" });
  });

  it("restores as a validated no-op", () => {
    const { adapter, host } = setup();
    const snapshot = {
      schemaVersion: 1 as const,
      mux: "herdr" as const,
      hostPaneId: host.hostPaneId,
      data: JSON.stringify({ v: 1, workspaceId: "w1", tabId: "w1:t1" }),
    };
    expect(adapter.restoreSync(host, snapshot)).toEqual({
      ok: true,
      changed: false,
    });
    expect(
      adapter.restoreSync({ ...host, hostPaneId: "w1:p2" }, snapshot),
    ).toEqual({ ok: false, reason: "malformed" });
    expect(adapter.restoreSync(host, { ...snapshot, mux: "tmux" })).toEqual({
      ok: false,
      reason: "malformed",
    });
  });
});
