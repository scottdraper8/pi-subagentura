/**
 * Control-channel key issuance at interactive launch: the parent writes its
 * copy into the parent-private key directory and hands the child the other
 * copy only through the one-use bootstrap. A disabled channel, a kill switch,
 * or an unsupported platform issues nothing, and a failed spawn removes the
 * parent's copy.
 */
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { channelKeyPath } from "../src/control-channel-paths";
import { controlChannelKeyDirectory } from "../src/control-channel-client";
import {
  CONTROL_CHANNEL_ENV,
  CONTROL_CHANNEL_OPT_OUT_FLAG,
} from "../src/settings";
import { clearSessionScopes, type SessionScope } from "../src/session-scope";
import { createTestSessionScope } from "./session-scope-fixture";
import { importFresh } from "./test-utils";

const MOCK_PANE_ID = "%42";
const MOCK_LOCATION = "sess\t1\t0\n";
const uid = process.getuid!();

type InteractiveTmux = typeof import("../src/interactive-tmux");

let root: string;
let scope: SessionScope;

function installMockExec(scenario: (args: string[]) => string): string[][] {
  const calls: string[][] = [];
  vi.resetModules();
  vi.doMock("node:child_process", () => ({
    execFileSync: (_file: string, args: string[]) => {
      const tmuxArgs = args[0] === "-S" ? args.slice(2) : args;
      calls.push(tmuxArgs);
      return scenario(tmuxArgs);
    },
  }));
  return calls;
}

function tmuxScenario(args: string[]): string {
  if (args[0] === "new-window") return `${MOCK_PANE_ID}\n`;
  if (args[0] === "display-message") return MOCK_LOCATION;
  if (args[0] === "show-options") return "0\n";
  return "";
}

function keyFileFor(artifactDir: string): string {
  return channelKeyPath(controlChannelKeyDirectory(artifactDir)!, artifactDir);
}

function bootstrapEnvelope(artifactDir: string): Record<string, unknown> {
  const name = readdirSync(artifactDir).find((entry) =>
    entry.startsWith(".child-artifact-bootstrap-"),
  );
  if (!name) throw new Error("no bootstrap was written");
  return JSON.parse(readFileSync(join(artifactDir, name), "utf8"));
}

async function launch(
  mod: InteractiveTmux,
  launchScope: SessionScope = scope,
): Promise<ReturnType<InteractiveTmux["launchInteractiveSubagent"]>> {
  return mod.launchInteractiveSubagent({
    sessionScope: launchScope,
    name: "Keyed",
    task: "x",
    cwd: root,
  });
}

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "pi-subagentura-channel-launch-"));
  clearSessionScopes();
  scope = createTestSessionScope({ cwd: root });
  vi.doMock("../src/multiplexer-current-context", () => ({
    resolveCurrentMuxContextAsync: vi.fn(async () => ({
      kind: "ready",
      target: { mux: "tmux", paneId: "%9", server: "/tmp/tmux-1000/default" },
    })),
  }));
  vi.stubEnv("PI_CODING_AGENT_SESSION_DIR", root);
  vi.stubEnv("TMUX", "/tmp/tmux-1000/default,12345,0");
  vi.stubEnv("TMUX_PANE", "%9");
  for (const name of [
    "HERDR_ENV",
    "HERDR_SOCKET_PATH",
    "HERDR_PANE_ID",
    "ZELLIJ",
    "ZELLIJ_SESSION_NAME",
    "ZELLIJ_PANE_ID",
    CONTROL_CHANNEL_ENV,
  ]) {
    vi.stubEnv(name, undefined);
  }
});

afterEach(() => {
  vi.doUnmock("node:child_process");
  vi.doUnmock("../src/multiplexer-current-context");
  vi.unstubAllEnvs();
  clearSessionScopes();
  rmSync(root, { recursive: true, force: true });
});

describe("control-channel key issuance at launch", () => {
  it("issues a key to the parent key directory and the one-use bootstrap only", async () => {
    installMockExec(tmuxScenario);
    const mod = await importFresh<InteractiveTmux>("../src/interactive-tmux");

    const state = await launch(mod);

    const keyFile = keyFileFor(state.artifactDir);
    const parentKey = readFileSync(keyFile);
    expect(parentKey).toHaveLength(32);
    expect(keyFile.startsWith(state.artifactDir)).toBe(false);
    const envelope = bootstrapEnvelope(state.artifactDir);
    expect(envelope.channelKey).toBe(parentKey.toString("base64url"));
    // Never in the launch script, its environment, or argv.
    const script = readFileSync(state.launchScriptFile, "utf8");
    expect(script).not.toContain(parentKey.toString("base64url"));
    expect(script).not.toContain(parentKey.toString("hex"));
  });

  it.each([
    [
      "the persisted setting",
      () => {
        mkdirSync(join(root, ".pi"), { recursive: true });
        writeFileSync(
          join(root, ".pi", "settings-extensions.json"),
          JSON.stringify({ "pi-subagentura": { "control-channel": "false" } }),
        );
        return scope;
      },
    ],
    [
      "the environment kill switch",
      () => {
        vi.stubEnv(CONTROL_CHANNEL_ENV, "0");
        return scope;
      },
    ],
    [
      "the launch flag",
      () => {
        clearSessionScopes();
        const pi = {
          getFlag: (name: string) =>
            name === CONTROL_CHANNEL_OPT_OUT_FLAG ? true : undefined,
        } as unknown as ExtensionAPI;
        return createTestSessionScope({ cwd: root, pi });
      },
    ],
  ])("issues no key when %s disables the channel", async (_name, disable) => {
    const launchScope = disable();
    installMockExec(tmuxScenario);
    const mod = await importFresh<InteractiveTmux>("../src/interactive-tmux");

    const state = await launch(mod, launchScope);

    expect(existsSync(keyFileFor(state.artifactDir))).toBe(false);
    expect(bootstrapEnvelope(state.artifactDir)).not.toHaveProperty(
      "channelKey",
    );
    // The child still launches exactly as before.
    expect(state.status).toBe("running");
  });

  it("removes the parent's key when the spawn fails after issuing it", async () => {
    const calls = installMockExec((args) => {
      if (args[0] === "send-keys") throw new Error("pane went away");
      return tmuxScenario(args);
    });
    const mod = await importFresh<InteractiveTmux>("../src/interactive-tmux");

    await expect(launch(mod)).rejects.toThrow(/send-keys/);

    const keyDir = join(
      readdirSync(root, { recursive: true, withFileTypes: true }).find(
        (entry) =>
          entry.isDirectory() && entry.name === ".control-channel-keys",
      )!.parentPath,
      ".control-channel-keys",
    );
    expect(readdirSync(keyDir)).toEqual([]);
    expect(calls.some((args) => args[0] === "kill-pane")).toBe(true);
  });
});

describe("control-channel key issuance at launch: registration failure", () => {
  it("removes the parent's key and the child's bootstrap", async () => {
    const calls = installMockExec(tmuxScenario);
    scope.interactiveStates.set = () => {
      throw new Error("registration refused");
    };
    const mod = await importFresh<InteractiveTmux>("../src/interactive-tmux");

    await expect(launch(mod)).rejects.toThrow(/registration refused/);

    const keyParent = readdirSync(root, {
      recursive: true,
      withFileTypes: true,
    }).find(
      (entry) => entry.isDirectory() && entry.name === ".control-channel-keys",
    )!.parentPath;
    expect(readdirSync(join(keyParent, ".control-channel-keys"))).toEqual([]);
    const artifactDir = readdirSync(join(keyParent, "artifacts"))[0]!;
    expect(
      readdirSync(join(keyParent, "artifacts", artifactDir)).filter((name) =>
        name.startsWith(".child-artifact-bootstrap-"),
      ),
    ).toEqual([]);
    expect(calls.some((args) => args[0] === "kill-pane")).toBe(true);
  });
});

describe("issueControlChannelKey", () => {
  function artifactDir(): string {
    const dir = join(root, "session", "artifacts", "0123456789abcdef");
    mkdirSync(dir, { recursive: true });
    return dir;
  }

  it("issues nothing on an unsupported platform or without a uid", async () => {
    const { issueControlChannelKey } = await import("../src/interactive-tmux");
    const dir = artifactDir();

    expect(
      issueControlChannelKey(scope, dir, { platform: "win32", uid }),
    ).toBeUndefined();
    expect(
      issueControlChannelKey(scope, dir, { platform: "linux", uid: undefined }),
    ).toBeUndefined();
    expect(existsSync(keyFileFor(dir))).toBe(false);
  });

  it("issues nothing outside the session artifacts layout", async () => {
    const { issueControlChannelKey } = await import("../src/interactive-tmux");
    const dir = join(root, "elsewhere", "0123456789abcdef");
    mkdirSync(dir, { recursive: true });

    expect(issueControlChannelKey(scope, dir)).toBeUndefined();
  });

  it("degrades to no key when the key directory is unsafe", async () => {
    const { issueControlChannelKey } = await import("../src/interactive-tmux");
    const dir = artifactDir();
    const keyDir = controlChannelKeyDirectory(dir)!;
    mkdirSync(keyDir, { mode: 0o700 });
    chmodSync(keyDir, 0o755);

    expect(issueControlChannelKey(scope, dir)).toBeUndefined();
    expect(readdirSync(keyDir)).toEqual([]);
  });

  it("returns the issued key and removes its file on request", async () => {
    const { issueControlChannelKey } = await import("../src/interactive-tmux");
    const dir = artifactDir();

    const issued = issueControlChannelKey(scope, dir);

    expect(issued?.key).toHaveLength(32);
    expect(readFileSync(keyFileFor(dir)).equals(issued!.key)).toBe(true);
    issued!.remove();
    expect(existsSync(keyFileFor(dir))).toBe(false);
    // A second removal is harmless.
    issued!.remove();
  });
});
