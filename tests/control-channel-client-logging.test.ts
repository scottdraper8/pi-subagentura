/** Debug events the client logs for authentication and version failures. */
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type * as Helpers from "../src/helpers";

const { debugLog } = vi.hoisted(() => ({ debugLog: vi.fn() }));
vi.mock("../src/helpers", async (importOriginal) => ({
  ...(await importOriginal<typeof Helpers>()),
  debugLog,
}));

import {
  closeAllControlChannels,
  controlChannelKeyDirectory,
  maintainControlChannels,
} from "../src/control-channel-client";
import { writeChannelKey } from "../src/control-channel-paths";
import { newChannelKey, newInstanceId } from "../src/control-channel-protocol";
import type { InteractiveSubagentState } from "../src/interactive-tmux";
import {
  clearSessionScopes,
  createSessionScope,
  registerSessionScope,
  sessionOwner,
  type SessionScope,
} from "../src/session-scope";
import {
  startChildControlFixture,
  type ChildControlFixture,
  type ChildFixtureOptions,
} from "./helpers/control-channel-child-fixture";

const uid = process.getuid!();
let runtimeDir: string;
let sessionDir: string;
let scope: SessionScope;
const fixtures: ChildControlFixture[] = [];

beforeEach(() => {
  debugLog.mockClear();
  runtimeDir = mkdtempSync("/tmp/pisa-l-");
  sessionDir = mkdtempSync(join(tmpdir(), "pisa-log-"));
  clearSessionScopes();
  scope = createSessionScope({} as never);
  scope.lifecycle = "started";
  registerSessionScope(scope);
});

afterEach(async () => {
  closeAllControlChannels();
  for (const fixture of fixtures.splice(0)) await fixture.close();
  clearSessionScopes();
  rmSync(runtimeDir, { recursive: true, force: true });
  rmSync(sessionDir, { recursive: true, force: true });
});

async function childWith(
  overrides: Partial<ChildFixtureOptions>,
): Promise<InteractiveSubagentState> {
  const id = `child-${newInstanceId()}`;
  const artifactDir = join(sessionDir, "artifacts", id);
  mkdirSync(artifactDir, { recursive: true, mode: 0o700 });
  const key = newChannelKey();
  writeChannelKey(
    controlChannelKeyDirectory(artifactDir)!,
    artifactDir,
    key,
    uid,
  );
  const state = {
    id,
    artifactDir,
    status: "running",
    startedAt: Date.now() - 60_000,
    sessionOwner: sessionOwner(scope),
  } as InteractiveSubagentState;
  scope.interactiveStates.set(id, state);
  fixtures.push(
    await startChildControlFixture({
      runtimeDir,
      artifactDir,
      childId: id,
      key,
      ...overrides,
    }),
  );
  return state;
}

it("logs auth and version failures under their own events, once", async () => {
  const impostor = await childWith({ welcomeKey: newChannelKey() });
  const newer = await childWith({ authProtocol: { min: 2, max: 2 } });
  let now = 1_000;
  const options = { enabled: true, now: () => now };

  await maintainControlChannels(sessionOwner(scope), options);
  now += 60_000;
  await maintainControlChannels(sessionOwner(scope), options);

  const events = debugLog.mock.calls.filter(([, event]) =>
    String(event).startsWith("control_channel_"),
  );
  expect(
    events.filter(([, event]) => event === "control_channel_auth_failed"),
  ).toEqual([
    ["warn", "control_channel_auth_failed", { stateId: impostor.id }],
  ]);
  expect(
    events.filter(([, event]) => event === "control_channel_version_mismatch"),
  ).toEqual([
    ["warn", "control_channel_version_mismatch", { stateId: newer.id }],
  ]);
  expect(JSON.stringify(events)).not.toMatch(/"mac"|"nonce"|"key"/);
});
