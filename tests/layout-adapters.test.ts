import { describe, expect, it } from "vitest";
import { NO_LAYOUT_CAPABILITIES } from "../src/layout-core";
import {
  isLayoutSnapshot,
  journalFromOutcomes,
  refuseAll,
} from "../src/layout-adapter-contract";
import { LAYOUT_ADAPTERS, layoutAdapterFor } from "../src/layout-adapters";
import { TmuxLayoutAdapter } from "../src/layout-adapters/tmux";
import type { MuxName } from "../src/multiplexer-contracts";
import { FakeTmux } from "./helpers/fake-layout-mux";
import { describeLayoutAdapterContract } from "./helpers/layout-adapter-contract-kit";

const NONE_BACKENDS: readonly MuxName[] = ["herdr-core", "kitty"];

for (const mux of NONE_BACKENDS) {
  describeLayoutAdapterContract(mux, () => ({
    adapter: LAYOUT_ADAPTERS[mux],
    host: { mux, hostPaneId: "1" },
  }));
}

for (const version of ["3.4", "3.8"]) {
  describeLayoutAdapterContract(`tmux ${version} (simulator)`, () => {
    const fake = new FakeTmux({ version });
    fake.newSession("main", 200, 50);
    fake.exec(["split-window", "-d", "-h", "-b", "-t", "%0", "-l", "40"]);
    fake.attach("$0");
    let anchor = "%0";
    return {
      adapter: new TmuxLayoutAdapter({ runner: fake.runner }),
      host: { mux: "tmux", hostPaneId: "%0" },
      addPane: () => {
        anchor = fake
          .exec([
            "split-window",
            "-d",
            "-v",
            "-t",
            anchor,
            "-P",
            "-F",
            "#{pane_id}",
          ])
          .trim();
        return anchor;
      },
      focusState: () => fake.engaged(),
    };
  });
}

describe("layout adapter registry", () => {
  it("has a row for every backend, with tmux as the only full adapter", async () => {
    expect(Object.keys(LAYOUT_ADAPTERS).sort()).toEqual(
      [
        "cmux",
        "herdr",
        "herdr-core",
        "kitty",
        "rex",
        "tmux",
        "wezterm",
        "zellij",
      ].sort(),
    );
    for (const [mux, adapter] of Object.entries(LAYOUT_ADAPTERS)) {
      expect(adapter.mux).toBe(mux);
      expect(layoutAdapterFor(mux as MuxName)).toBe(adapter);
    }
    for (const mux of NONE_BACKENDS) {
      const caps = await LAYOUT_ADAPTERS[mux].capabilities({
        mux,
        hostPaneId: "1",
      });
      expect(caps).toBe(NO_LAYOUT_CAPABILITIES);
    }
  });
});

describe("adapter contract helpers", () => {
  it("credits only sent operations in the reconciler journal", () => {
    const park = { kind: "park", paneId: "%1" } as const;
    expect(
      journalFromOutcomes([
        { op: park, status: "applied" },
        { op: park, status: "failed", reason: "timeout" },
        { op: park, status: "refused", reason: "engaged" },
        { op: park, status: "skipped" },
      ]).map((entry) => entry.outcome),
    ).toEqual(["applied", "failed", "pending", "pending"]);
    expect(refuseAll([park, park], "unsupported").map((o) => o.status)).toEqual(
      ["refused", "skipped"],
    );
  });

  it("checks persisted snapshot shapes", () => {
    const snapshot = {
      schemaVersion: 1,
      mux: "tmux",
      hostPaneId: "%0",
      data: "{}",
    };
    expect(isLayoutSnapshot(snapshot)).toBe(true);
    for (const bad of [
      null,
      "x",
      { ...snapshot, schemaVersion: 2 },
      { ...snapshot, data: 5 },
      { ...snapshot, data: "x".repeat(70_000) },
      { ...snapshot, hostPaneId: "%".repeat(300) },
    ]) {
      expect(isLayoutSnapshot(bad)).toBe(false);
    }
  });
});
