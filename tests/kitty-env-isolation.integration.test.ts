import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  __resetMuxInstances,
  MultiplexerContextUnavailableError,
  resolveMuxForLaunch,
} from "../src/multiplexer";
import { importFresh } from "./test-utils";

// Captured before any test stubs: the developer may run the suite from a
// kitty window, but the routing setup must already have removed its markers.
const inheritedKittyKeys = Object.keys(process.env).filter((key) =>
  key.startsWith("KITTY_"),
);
const helper = fileURLToPath(
  new URL("./helpers/fake-kitty.mjs", import.meta.url),
);
const MUX_MARKERS = [
  "TMUX",
  "TMUX_PANE",
  "PI_SUBAGENTURA_TMUX_SOCKET",
  "ZELLIJ",
  "ZELLIJ_SESSION_NAME",
  "ZELLIJ_PANE_ID",
  "HERDR_ENV",
  "HERDR_PANE_ID",
  "HC_TERMINAL_ID",
  "HC_TERMINAL_SOCKET",
  "REX_SESSION",
  "REX_BLOCK",
  "REX_SERVER",
  "TERM_PROGRAM",
  "WEZTERM_PANE",
  "WEZTERM_UNIX_SOCKET",
  "CMUX_SOCKET_PATH",
  "CMUX_WORKSPACE_ID",
  "CMUX_SURFACE_ID",
];

interface Call {
  argv: string[];
  hasPassword: boolean;
}

let dir: string;
let server: string;

function kittyCalls(): Call[] {
  const file = join(dir, "calls.ndjson");
  if (!existsSync(file)) return [];
  return readFileSync(file, "utf8")
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line) as Call);
}

function tmuxCalls(): string {
  const file = join(dir, "tmux-calls");
  return existsSync(file) ? readFileSync(file, "utf8") : "";
}

/** A kitty window owned by this process, as the fake remote-control state. */
function writeFakeState(windowPid: number): void {
  writeFileSync(
    join(dir, "state.json"),
    JSON.stringify({
      to: server,
      nextWindowId: 10,
      nextTabId: 10,
      osWindows: [
        {
          id: 1,
          is_focused: true,
          tabs: [
            {
              id: 1,
              is_active: true,
              windows: [{ id: 3, pid: windowPid, is_active: true }],
            },
          ],
        },
      ],
    }),
  );
}

/** Simulate a parent process that exported kitty markers to this run. */
function exportKittyMarkers(windowId: string | undefined): void {
  vi.stubEnv("KITTY_WINDOW_ID", windowId);
  vi.stubEnv("KITTY_LISTEN_ON", server);
  vi.stubEnv("KITTY_PID", "1");
  vi.stubEnv("KITTY_RC_PASSWORD", "private password");
}

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "kitty-env-isolation-"));
  const bin = join(dir, "bin");
  mkdirSync(bin);
  symlinkSync(helper, join(bin, "kitty"));
  // An installed tmux that records any contact; auto mode must not reach it
  // while kitty markers are present.
  const tmux = join(bin, "tmux");
  writeFileSync(
    tmux,
    `#!/bin/sh\nprintf '%s\\n' "$*" >> '${join(dir, "tmux-calls")}'\nexit 1\n`,
  );
  chmodSync(tmux, 0o755);
  server = `unix:${join(dir, "kitty.sock")}`;
  writeFakeState(process.pid);
  for (const marker of MUX_MARKERS) vi.stubEnv(marker, undefined);
  // Only the fake kitty, node for its shebang, and system tools are
  // reachable, so an installed kitty can never receive a request.
  vi.stubEnv(
    "PATH",
    [bin, dirname(process.execPath), "/usr/bin", "/bin"].join(delimiter),
  );
  vi.stubEnv("FAKE_KITTY_STATE", join(dir, "state.json"));
});

afterEach(() => {
  vi.unstubAllEnvs();
  __resetMuxInstances();
  rmSync(dir, { recursive: true, force: true });
});

describe("kitty markers exported by the parent process", () => {
  it("are removed by the routing setup before tests run", async () => {
    expect(inheritedKittyKeys).toEqual([]);
    exportKittyMarkers("3");
    vi.stubEnv("KITTY_PUBLIC_KEY", "1:private");
    await importFresh("./setup-routing-env");
    expect(
      Object.keys(process.env).filter((key) => key.startsWith("KITTY_")),
    ).toEqual([]);
  });

  it("let auto mode contact only the fake kitty to verify its window", async () => {
    exportKittyMarkers("3");
    const resolved = await resolveMuxForLaunch();
    expect(resolved.adapter.name).toBe("kitty");
    expect(resolved.context).toEqual({
      kind: "attached",
      mux: "kitty",
      paneId: "3",
      server,
    });
    expect(kittyCalls()).toEqual([
      expect.objectContaining({
        argv: [
          "@",
          `--to=${server}`,
          "--use-password=never",
          "ls",
          "--match=id:3",
        ],
        hasPassword: false,
      }),
    ]);
    expect(tmuxCalls()).toBe("");
  });

  it.each([
    ["stale", "9"],
    ["foreign", "3"],
  ] as const)(
    "block auto launch for a %s kitty window without falling back",
    async (kind, windowId) => {
      // PID 1 is everyone's ancestor; this one is no process of ours.
      if (kind === "foreign") writeFakeState(2_147_483_646);
      exportKittyMarkers(windowId);
      await expect(resolveMuxForLaunch()).rejects.toThrow(
        MultiplexerContextUnavailableError,
      );
      expect(kittyCalls()).toHaveLength(1);
      expect(tmuxCalls()).toBe("");
    },
  );

  it("keep the detached tmux fallback when only a window id is exported", async () => {
    vi.stubEnv("KITTY_WINDOW_ID", "3");
    const resolved = await resolveMuxForLaunch();
    expect(resolved.adapter.name).toBe("tmux");
    expect(resolved.context).toMatchObject({ kind: "detached", mux: "tmux" });
    expect(kittyCalls()).toEqual([]);
  });
});
