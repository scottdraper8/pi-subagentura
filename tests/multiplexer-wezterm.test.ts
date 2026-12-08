import { afterEach, describe, expect, it, vi } from "vitest";
import { importFresh } from "./test-utils";

const socket = "/tmp/wezterm-test.sock";
const parentPane = "7";
const childPane = "8";

afterEach(() => {
  vi.doUnmock("node:child_process");
  vi.restoreAllMocks();
});

describe("WezTermMultiplexer", () => {
  it("reports activity only for one valid attached client", async () => {
    let clientOutput = JSON.stringify([
      { focused_pane_id: Number(childPane) },
      { focused_pane_id: Number(parentPane) },
    ]);
    vi.resetModules();
    vi.doMock("node:child_process", () => ({
      execFileSync: () => "",
      execFile: (
        _file: string,
        _args: string[],
        _options: Record<string, unknown>,
        callback: (error: Error | null, output: string) => void,
      ) => {
        callback(null, clientOutput);
        return { stdin: { end: () => {} } };
      },
    }));
    const { WezTermMultiplexer } = await importFresh<
      typeof import("../src/multiplexer-wezterm")
    >("../src/multiplexer-wezterm");
    const mux = new WezTermMultiplexer();

    expect(await mux.getPaneActivityAsync(childPane, undefined, socket)).toBe(
      "unknown",
    );
    clientOutput = JSON.stringify([{ focused_pane_id: Number(childPane) }]);
    expect(await mux.getPaneActivityAsync(childPane, undefined, socket)).toBe(
      "active",
    );
    clientOutput = JSON.stringify([{ focused_pane_id: Number(parentPane) }]);
    expect(await mux.getPaneActivityAsync(childPane, undefined, socket)).toBe(
      "inactive",
    );
    clientOutput = JSON.stringify([{ focused_pane_id: "8" }]);
    expect(await mux.getPaneActivityAsync(childPane, undefined, socket)).toBe(
      "unknown",
    );
  });

  it("targets the owning socket and supports the child pane lifecycle", async () => {
    const calls: Array<{ args: string[]; options: Record<string, unknown> }> =
      [];
    vi.resetModules();
    vi.doMock("node:child_process", () => ({
      execFileSync: (
        _file: string,
        args: string[],
        options: Record<string, unknown>,
      ) => {
        calls.push({ args, options });
        if (args.includes("spawn")) return `${childPane}\n`;
        if (args.includes("list"))
          return JSON.stringify([{ pane_id: Number(childPane) }]);
        return "";
      },
      execFile: (
        _file: string,
        args: string[],
        options: Record<string, unknown>,
        callback: (error: Error | null, output: string) => void,
      ) => {
        calls.push({ args, options });
        callback(null, args.includes("get-text") ? "one\ntwo\nthree" : "[]");
        return { stdin: { end: () => {} } };
      },
    }));
    const { WezTermMultiplexer } = await importFresh<
      typeof import("../src/multiplexer-wezterm")
    >("../src/multiplexer-wezterm");
    const mux = new WezTermMultiplexer();
    const created = mux.createPane({
      context: {
        kind: "attached",
        mux: "wezterm",
        paneId: parentPane,
        server: socket,
      },
      name: "probe",
      cwd: "/tmp",
      background: true,
    });
    expect(created).toMatchObject({ paneId: childPane, server: socket });
    expect(calls[0]?.args).toContain(parentPane);
    expect(mux.getPaneLiveness(childPane, undefined, socket)).toBe("alive");
    mux.sendKeys(childPane, "echo hello", undefined, socket);
    mux.sendEnter(childPane, undefined, socket);
    expect(calls.at(-2)?.options.input).toBe("echo hello");
    expect(calls.at(-1)?.options.input).toBe("\r");
    const capture = await mux.capturePane(
      { paneId: childPane, server: socket },
      { maxLines: 2, maxBytes: 100 },
    );
    expect(capture).toEqual({ output: "two\nthree", truncated: true });
    mux.killPane(childPane, undefined, socket);
    expect(
      calls.every(
        (call) =>
          (call.options.env as NodeJS.ProcessEnv).WEZTERM_UNIX_SOCKET ===
          socket,
      ),
    ).toBe(true);
  });
});

describe("WezTermMultiplexer layout placement", () => {
  async function capture(): Promise<{
    calls: string[][];
    mux: import("../src/multiplexer-wezterm").WezTermMultiplexer;
  }> {
    const calls: string[][] = [];
    vi.resetModules();
    vi.doMock("node:child_process", () => ({
      execFileSync: (_file: string, args: string[]) => {
        calls.push(args);
        if (args.includes("list"))
          return JSON.stringify([{ pane_id: Number(childPane), tab_id: 3 }]);
        return args.includes("spawn") || args.includes("split-pane")
          ? `${childPane}\n`
          : "";
      },
      execFile: () => ({ stdin: { end: () => {} } }),
    }));
    const { WezTermMultiplexer } = await importFresh<
      typeof import("../src/multiplexer-wezterm")
    >("../src/multiplexer-wezterm");
    return { calls, mux: new WezTermMultiplexer() };
  }

  const context = {
    kind: "attached",
    mux: "wezterm",
    paneId: parentPane,
    server: socket,
  } as const;
  const tail = ["--cwd", "/tmp", "--", "bash", "--noprofile", "--norc", "-i"];
  const cli = ["cli", "--no-auto-start"];

  it("keeps today's argv without a hint or with a default hint", async () => {
    const { calls, mux } = await capture();
    for (const placement of [undefined, { kind: "default" } as const]) {
      for (const background of [false, true]) {
        mux.createPane({
          context,
          name: "probe",
          cwd: "/tmp",
          background,
          ...(placement === undefined ? {} : { placement }),
        });
      }
    }
    const creates = calls.filter((args) => !args.includes("list"));
    expect(creates).toEqual([
      [...cli, "split-pane", "--pane-id", parentPane, "--right", ...tail],
      [...cli, "spawn", "--pane-id", parentPane, ...tail],
      [...cli, "split-pane", "--pane-id", parentPane, "--right", ...tail],
      [...cli, "spawn", "--pane-id", parentPane, ...tail],
    ]);
  });

  it("splits the hinted anchor in the hinted direction and size", async () => {
    const { calls, mux } = await capture();
    const cases = [
      [
        {
          kind: "split",
          anchorPaneId: "9",
          direction: "down",
          sizePercent: 40,
        },
        ["--pane-id", "9", "--bottom", "--percent", "40"],
      ],
      [
        { kind: "split", anchorPaneId: "9", direction: "left" },
        ["--pane-id", "9", "--left"],
      ],
      [
        { kind: "split", anchorPaneId: "9", direction: "up" },
        ["--pane-id", "9", "--top"],
      ],
      [
        { kind: "split-focused", direction: "right", sizePercent: 35 },
        ["--pane-id", parentPane, "--right", "--percent", "35"],
      ],
    ] as const;
    for (const [placement, flags] of cases) {
      const created = mux.createPane({
        context,
        name: "probe",
        cwd: "/tmp",
        background: true,
        placement,
      });
      expect(created).toEqual({ paneId: childPane, server: socket });
      expect(calls.at(-1)).toEqual([...cli, "split-pane", ...flags, ...tail]);
    }
  });

  it("creates hidden panes in a background tab and validates hints", async () => {
    const { calls, mux } = await capture();
    const created = mux.createPane({
      context,
      name: "probe",
      cwd: "/tmp",
      background: false,
      windowName: "agent-tab",
      placement: { kind: "hidden" },
    });
    expect(created).toEqual({
      paneId: childPane,
      server: socket,
      windowName: "agent-tab",
    });
    expect(calls[0]).toEqual([
      ...cli,
      "spawn",
      "--pane-id",
      parentPane,
      ...tail,
    ]);
    expect(calls.at(-1)).toEqual([
      ...cli,
      "set-tab-title",
      "--tab-id",
      "3",
      "agent-tab",
    ]);
    const before = calls.length;
    for (const placement of [
      { kind: "split", anchorPaneId: "%1", direction: "right" },
      {
        kind: "split",
        anchorPaneId: "9",
        direction: "right",
        sizePercent: 100,
      },
      { kind: "split-focused", direction: "down", sizePercent: 2.5 },
    ] as const) {
      expect(() =>
        mux.createPane({
          context,
          name: "probe",
          cwd: "/tmp",
          background: false,
          placement,
        }),
      ).toThrow(/Invalid WezTerm/);
    }
    expect(calls.length).toBe(before);
  });
});
