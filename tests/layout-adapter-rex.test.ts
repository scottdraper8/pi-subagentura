import { describe, expect, it } from "vitest";
import { NO_LAYOUT_CAPABILITIES, type LayoutOp } from "../src/layout-core";
import type { LayoutHost } from "../src/layout-adapter-contract";
import { LAYOUT_ADAPTERS } from "../src/layout-adapters";
import {
  LayoutCliError,
  type CliRunner,
} from "../src/layout-adapters/membership";
import {
  RexLayoutAdapter,
  rexCapabilitiesFromHelp,
} from "../src/layout-adapters/rex";
import { describeLayoutAdapterContract } from "./helpers/layout-adapter-contract-kit";

const SESSION = "session:01234567-89ab-cdef-0123-456789abcdef";
const SERVER = "unix:///tmp/rex.sock";
const HOST = "block:01234567-89ab-cdef-0123-456789abcdef";
const RUN_HELP = [
  "Usage: rex run [flags] -- COMMAND...",
  "      --cwd DIR          Working directory for the terminal.",
  "      --focus            Focus the new block. Defaults to true.",
  "      --json             Output as JSON.",
  "      --keep-open        Keep the terminal open after its command exits.",
  "      --label TEXT       Label the block.",
  "      --ratio PCT        Give the new block PCT percent of the split.",
  "      --split DIRECTION  Place the new block in DIRECTION relative to the",
  "                         anchor (right, left, above, or below).",
  "  -b, --block BLOCK      Use BLOCK as the split anchor (defaults to focused).",
  "  -s, --session ID       Session to use.",
].join("\n");

let nextBlock = 1;
const block = (): string =>
  `block:${String(nextBlock++).padStart(8, "0")}-0000-4000-8000-000000000000`;

/** In-process `rex` CLI: help text and a block listing with windows. */
class FakeRex {
  help = RUN_HELP;
  windows = new Map<string, string | undefined>([[HOST, "window:1"]]);
  readonly calls: string[][] = [];

  readonly runner: CliRunner = {
    run: async (args) => {
      this.calls.push([...args]);
      if (args[0] === "help") return { stdout: this.help, stderr: "" };
      if (args.includes("ls")) {
        const blocks = [...this.windows].map(([block_id, window_id]) => ({
          block_id,
          ...(window_id === undefined ? {} : { window_id }),
        }));
        return { stdout: JSON.stringify({ blocks }), stderr: "" };
      }
      throw new LayoutCliError("failed");
    },
  };

  split(window = "window:1"): string {
    const id = block();
    this.windows.set(id, window);
    return id;
  }
}

function setup() {
  const fake = new FakeRex();
  const host: LayoutHost = {
    mux: "rex",
    hostPaneId: HOST,
    server: SERVER,
    session: SESSION,
  };
  return { fake, host, adapter: new RexLayoutAdapter({ runner: fake.runner }) };
}

describeLayoutAdapterContract("rex (simulator)", () => {
  const { fake, host, adapter } = setup();
  return { adapter, host, addPane: () => fake.split() };
});

describeLayoutAdapterContract("rex without block windows", () => {
  const { fake, host, adapter } = setup();
  fake.windows.set(HOST, undefined);
  return { adapter, host };
});

describe("rex layout adapter", () => {
  it("is registered for Rex", () => {
    expect(LAYOUT_ADAPTERS.rex).toBeInstanceOf(RexLayoutAdapter);
  });

  it("negotiates split sides and sizes from the run help contract", () => {
    expect(rexCapabilitiesFromHelp(RUN_HELP)).toMatchObject({
      placement: "anchor",
      directions: ["right", "down", "left", "up"],
      placementSize: true,
      hiddenCreate: false,
      observe: "none",
      park: false,
      swap: false,
      resize: false,
      focusNeutral: true,
      restore: "none",
    });
    const rightOnly = RUN_HELP.replace(
      "anchor (right, left, above, or below).",
      "anchor block.",
    ).replace(
      "      --ratio PCT        Give the new block PCT percent of the split.\n",
      "",
    );
    expect(rexCapabilitiesFromHelp(rightOnly)).toMatchObject({
      directions: ["right"],
      placementSize: false,
    });
    // Side names elsewhere in the help do not count.
    expect(
      rexCapabilitiesFromHelp(`${rightOnly}\nSee the list below and above.`)
        .directions,
    ).toEqual(["right"]);
    expect(rexCapabilitiesFromHelp("--json --cwd")).toBe(
      NO_LAYOUT_CAPABILITIES,
    );
    // Unknown or inherited words in the value list enable nothing.
    const odd = RUN_HELP.replace(
      "(right, left, above, or below)",
      "(right, sideways, constructor, toString, up, down)",
    );
    expect(rexCapabilitiesFromHelp(odd).directions).toEqual(["right"]);
    // --ratio counts only on its own option line.
    const proseRatio = RUN_HELP.replace(
      "      --ratio PCT        Give the new block PCT percent of the split.",
      "      --label TEXT       Label shown instead of --ratio sizing.",
    );
    expect(rexCapabilitiesFromHelp(proseRatio).placementSize).toBe(false);
    // Flags named only in prose are not options.
    expect(
      rexCapabilitiesFromHelp("Use --split with --block; see --focus."),
    ).toBe(NO_LAYOUT_CAPABILITIES);
    // A list on the next option's entry is not the split's.
    const misplaced = RUN_HELP.replace(
      "anchor (right, left, above, or below).",
      "anchor.",
    ).replace(
      "Use BLOCK as the split anchor (defaults to focused).",
      "Use BLOCK (left, above, or below).",
    );
    expect(rexCapabilitiesFromHelp(misplaced).directions).toEqual(["right"]);
  });

  it("observes membership only when the server reports the host's window", async () => {
    const { fake, host, adapter } = setup();
    expect((await adapter.capabilities(host)).observe).toBe("membership");
    expect(fake.calls).toContainEqual([
      ...["--autostart=false", "--server", SERVER],
      ...["block", "ls", "--json", "--session", SESSION],
    ]);
    expect(
      (await adapter.capabilities({ mux: "rex", hostPaneId: HOST })).observe,
    ).toBe("none");

    const bare = setup();
    bare.fake.windows.set(HOST, undefined);
    expect((await bare.adapter.capabilities(bare.host)).observe).toBe("none");
    expect(
      await bare.adapter.observe({ host: bare.host, managed: [] }),
    ).toEqual({ ok: false, reason: "unsupported" });
    // Not cached: a server that starts reporting windows is picked up.
    bare.fake.windows.set(HOST, "window:1");
    expect((await bare.adapter.capabilities(bare.host)).observe).toBe(
      "membership",
    );
  });

  it("reports the host window's blocks and managed blocks elsewhere", async () => {
    const { fake, host, adapter } = setup();
    const visible = fake.split();
    const away = fake.split("window:2");
    const user = fake.split();
    const snap = await adapter.snapshot({ host });
    if (!snap.ok) throw new Error(snap.reason);
    const result = await adapter.observe({
      host,
      managed: [visible, away, block()],
      snapshot: snap.snapshot,
    });
    if (!result.ok) throw new Error(result.reason);
    expect(result.observation).toMatchObject({
      region: [HOST, visible, user],
      parked: [],
      elsewhere: [away],
      zoomed: false,
      regionIsWindow: true,
    });
    expect(result.observation.manual).toBeUndefined();

    fake.windows.set(HOST, "window:2");
    const moved = await adapter.observe({
      host,
      managed: [],
      snapshot: snap.snapshot,
    });
    expect(moved.ok && moved.observation.manual).toBe("host-window");
    fake.windows.delete(HOST);
    expect(await adapter.observe({ host, managed: [] })).toEqual({
      ok: false,
      reason: "host-gone",
    });
  });

  it("reports the same region and fingerprint whatever the listing order", async () => {
    const { fake, host, adapter } = setup();
    const managed = [fake.split(), fake.split(), fake.split("window:2")];
    const first = await adapter.observe({ host, managed });
    fake.windows = new Map([...fake.windows].reverse());
    const second = await adapter.observe({ host, managed });
    if (!first.ok || !second.ok) throw new Error("observe failed");
    expect(second.observation.region).toEqual(first.observation.region);
    expect(second.observation.region[0]).toBe(HOST);
    expect(second.observation.fingerprint).toBe(first.observation.fingerprint);
  });

  it("refuses every operation without running Rex", async () => {
    const { fake, host, adapter } = setup();
    const a = fake.split();
    const b = fake.split();
    const calls = fake.calls.length;
    const ops: LayoutOp[] = [
      { kind: "park", paneId: a },
      { kind: "unpark", paneId: a, anchorPaneId: HOST, direction: "right" },
      { kind: "swap", a, b },
      { kind: "resize", paneId: a, cols: 10, rows: 5 },
      { kind: "focus", paneId: a },
    ];
    const { outcomes } = await adapter.apply({
      host,
      managed: [a, b],
      explicitPanes: [a, b],
      ops,
    });
    expect(outcomes.map((outcome) => outcome.status)).toEqual([
      "refused",
      "skipped",
      "skipped",
      "skipped",
      "skipped",
    ]);
    expect(outcomes[0]).toMatchObject({ reason: "unsupported" });
    expect(fake.calls.length).toBe(calls);
  });

  it("degrades without help and restores as a validated no-op", async () => {
    const { fake, host, adapter } = setup();
    fake.help = "";
    expect(await adapter.capabilities(host)).toBe(NO_LAYOUT_CAPABILITIES);
    const snapshot = {
      schemaVersion: 1 as const,
      mux: "rex" as const,
      hostPaneId: HOST,
      data: JSON.stringify({ v: 1, windowId: "window:1" }),
    };
    expect(adapter.restoreSync(host, snapshot)).toEqual({
      ok: true,
      changed: false,
    });
    expect(adapter.restoreSync(host, { ...snapshot, data: '{"v":1}' })).toEqual(
      { ok: false, reason: "malformed" },
    );
  });
});
