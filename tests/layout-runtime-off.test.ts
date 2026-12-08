import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// Spy on the full resolver, which also loads the preset catalog.
vi.mock("../src/layout-config", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/layout-config")>();
  return {
    ...actual,
    readLayoutSettingsWithStatus: vi.fn(actual.readLayoutSettingsWithStatus),
  };
});

import { readLayoutSettingsWithStatus } from "../src/layout-config";
import { launchInteractiveSubagent } from "../src/interactive-tmux";
import { getLayoutController } from "../src/layout-controller";
import { setRuntimeLayoutOverride } from "../src/layout-config";
import { activateLayoutSession } from "../src/layout-runtime";
import type { SessionScope } from "../src/session-scope";
import { layoutWorld, type LayoutWorld } from "./helpers/layout-runtime-kit";
import { createTestSessionScope } from "./session-scope-fixture";

let world!: LayoutWorld;
let scope!: SessionScope;

beforeEach(() => {
  world = layoutWorld();
  scope = createTestSessionScope({
    pi: world.pi,
    cwd: world.cwd,
    sessionManager: {
      getSessionId: () => world.owner,
      getEntries: () => [],
    },
  });
  vi.mocked(readLayoutSettingsWithStatus).mockClear();
});

afterEach(() => {
  world.cleanup();
});

const resolve = () =>
  launchInteractiveSubagent({
    name: "child",
    task: "task",
    cwd: world.cwd,
    parentCwd: world.cwd,
    parentSessionId: world.owner,
    muxPreference: "tmux",
    sessionScope: scope,
  });

it.each([
  ["no layout value anywhere", () => undefined],
  [
    "an explicit off in the project file",
    () => world.enable({ layout: "off" }),
  ],
  [
    "an off override above a project preset",
    () => {
      world.enable({ layout: "main-stack" });
      setRuntimeLayoutOverride(world.owner, "layout", "off");
    },
  ],
])("skips the full settings resolution with %s", async (_label, arrange) => {
  arrange();
  activateLayoutSession({
    scope,
    reason: "startup",
    cwd: world.cwd,
    sessionId: world.owner,
  });
  await resolve();
  expect(readLayoutSettingsWithStatus).not.toHaveBeenCalled();
  expect(getLayoutController(world.owner)).toBeUndefined();
});

it("resolves fully once a preset is named", async () => {
  world.enable({ layout: "main-stack" });
  await resolve();
  expect(readLayoutSettingsWithStatus).toHaveBeenCalled();
  expect(getLayoutController(world.owner)).toBeDefined();
});

it("leaves a value it cannot judge to the full resolver", async () => {
  writeFileSync(
    join(world.cwd, ".pi", "settings-extensions.json"),
    JSON.stringify({ "pi-subagentura": { layout: "no-such-preset" } }),
  );
  await resolve();
  expect(readLayoutSettingsWithStatus).toHaveBeenCalled();
  expect(getLayoutController(world.owner)).toBeUndefined();
});

describe("invalid layout values at root session start", () => {
  const start = (onInvalid: (message: string) => void) =>
    activateLayoutSession({
      scope,
      reason: "startup",
      cwd: world.cwd,
      sessionId: world.owner,
      onInvalid,
    });

  it.each([
    ["a malformed flag", () => world.pi.getFlag.mockReturnValue("Not An Id")],
    [
      "an unknown preset id in the flag",
      () => world.pi.getFlag.mockReturnValue("not-installed"),
    ],
    [
      "an invalid persisted layout setting",
      () => world.enable({ layout: "Not An Id" }),
    ],
    [
      "an unknown persisted preset id",
      () => world.enable({ layout: "not-installed" }),
    ],
  ])("warns once for %s", (_label, arrange) => {
    arrange();
    const onInvalid = vi.fn();
    start(onInvalid);
    expect(onInvalid).toHaveBeenCalledTimes(1);
    expect(onInvalid.mock.calls[0]?.[0]).toMatch(/layout/);
    expect(JSON.stringify(onInvalid.mock.calls)).not.toMatch(
      /Not An Id|not-installed/,
    );
    expect(getLayoutController(world.owner)).toBeUndefined();
  });

  it("stays silent for a valid preset and for layouts off", () => {
    const onInvalid = vi.fn();
    start(onInvalid);
    world.enable({ layout: "main-stack" });
    start(onInvalid);
    expect(onInvalid).not.toHaveBeenCalled();
  });
});
