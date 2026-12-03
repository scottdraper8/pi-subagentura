/**
 * The parent's channel key lives as long as the parent may address the
 * child: cancellation removes it, while removal from a session registry keeps
 * it, because scope cleanup also removes children that survive a reload.
 */
import { existsSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { controlChannelKeyDirectory } from "../src/control-channel-client";
import { channelKeyPath, writeChannelKey } from "../src/control-channel-paths";
import { newChannelKey } from "../src/control-channel-protocol";
import {
  cancelInteractiveSubagent,
  cancelInteractiveSubagentByState,
  removeInteractiveSubagentState,
  type InteractiveSubagentState,
} from "../src/interactive-tmux";
import { __setTmuxMultiplexer, type Multiplexer } from "../src/multiplexer";
import {
  clearSessionScopes,
  sessionOwner,
  type SessionScope,
} from "../src/session-scope";
import { createTestSessionScope } from "./session-scope-fixture";

const ID = "0123456789abcdef";
const uid = process.getuid!();
let root: string;
let scope: SessionScope;
let state: InteractiveSubagentState;
let keyFile: string;
const killPane = vi.fn();

beforeEach(() => {
  root = mkdtempSync("/tmp/pisa-kl-");
  const artifactDir = join(root, "session", "artifacts", ID);
  mkdirSync(artifactDir, { recursive: true });
  const keyDir = controlChannelKeyDirectory(artifactDir)!;
  keyFile = channelKeyPath(keyDir, artifactDir);
  writeChannelKey(keyDir, artifactDir, newChannelKey(), uid);
  clearSessionScopes();
  scope = createTestSessionScope({ cwd: root });
  state = {
    id: ID,
    name: "child",
    task: "t",
    paneId: "%3",
    mux: "tmux",
    status: "running",
    sessionFile: join(root, "session", "child.jsonl"),
    cwd: root,
    startedAt: Date.now(),
    attachCommand: "",
    selectPaneCommand: "",
    launchScriptFile: "",
    artifactDir,
    sessionOwner: sessionOwner(scope),
  };
  scope.interactiveStates.set(ID, state);
  killPane.mockClear();
  __setTmuxMultiplexer({
    getPaneLiveness: () => "alive" as const,
    killPane,
    confirmsPaneStop: false,
  } as unknown as Multiplexer);
});

afterEach(() => {
  __setTmuxMultiplexer(undefined);
  clearSessionScopes();
  rmSync(root, { recursive: true, force: true });
});

describe("parent channel key lifetime", () => {
  it("removes the key when the tool cancels the child", () => {
    cancelInteractiveSubagent(ID, "cancel_interactive_subagent", state);

    expect(state.status).toBe("cancelled");
    expect(killPane).toHaveBeenCalled();
    expect(existsSync(keyFile)).toBe(false);
  });

  it("removes the key when a lifecycle transition cancels the child", () => {
    cancelInteractiveSubagentByState(state, { origin: "session_shutdown" });

    expect(killPane).toHaveBeenCalled();
    expect(existsSync(keyFile)).toBe(false);
  });

  it("keeps the key when the state only leaves its registry", () => {
    expect(removeInteractiveSubagentState(state)).toBe(true);

    expect(existsSync(keyFile)).toBe(true);
  });

  it("never fails a cancellation over a state without an artifact layout", () => {
    const loose = { ...state, artifactDir: join(root, "loose", ID) };
    mkdirSync(loose.artifactDir, { recursive: true });

    expect(() =>
      cancelInteractiveSubagentByState(loose, { origin: "session_shutdown" }),
    ).not.toThrow();
    expect(existsSync(keyFile)).toBe(true);
  });
});
