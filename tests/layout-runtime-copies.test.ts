import { readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { pollArtifactChanges } from "../src/artifact-poller";
import { launchInteractiveSubagent } from "../src/interactive-tmux";
import {
  getLayoutController,
  type LayoutController,
} from "../src/layout-controller";
import { layoutAgentSource } from "../src/layout-runtime";
import { sessionOwner, type SessionScope } from "../src/session-scope";
import { createRootSpawnTreeContext } from "../src/spawn-tree-context";
import {
  HOST,
  layoutWorld,
  type LayoutWorld,
} from "./helpers/layout-runtime-kit";
import { createTestSessionScope } from "./session-scope-fixture";
import { importFresh } from "./test-utils";

// Its own file: loading a second module copy replaces the shared change hook
// for every later test in the same module graph.

let world!: LayoutWorld;
let scope!: SessionScope;

beforeEach(() => {
  world = layoutWorld();
  world.enable();
  scope = createTestSessionScope({
    pi: world.pi,
    cwd: world.cwd,
    sessionManager: {
      getSessionId: () => world.owner,
      getEntries: () => [],
    },
  });
});

afterEach(() => {
  world.cleanup();
});

function controller(): LayoutController {
  const found = getLayoutController(world.owner);
  if (found === undefined) throw new Error("no layout controller");
  return found;
}

const launch = (spawnTreeContext: SessionScope["spawnTreeContext"]) =>
  launchInteractiveSubagent({
    name: "child",
    task: "task",
    cwd: world.cwd,
    parentCwd: world.cwd,
    parentSessionId: world.owner,
    muxPreference: "tmux",
    sessionScope: scope,
    spawnTreeContext,
  });

it("shares descendant classifications with other module copies", async () => {
  const context = createRootSpawnTreeContext(
    world.owner,
    join(world.root, "sessions"),
  );
  scope.spawnTreeContext = context;
  const child = await launch(context);
  await controller().whenIdle();
  const [tree] = readdirSync(
    join(world.root, "sessions", "subagentura", "trees"),
  );
  const nodesDir = join(
    world.root,
    "sessions",
    "subagentura",
    "trees",
    tree!,
    "nodes",
  );
  const childManifest = JSON.parse(
    readFileSync(join(nodesDir, `${child.id}.json`), "utf8"),
  );
  writeFileSync(
    join(nodesDir, "fedcba9876543210.json"),
    JSON.stringify({
      ...childManifest,
      agentId: "fedcba9876543210",
      parentAgentId: child.id,
      ownerSessionId: "child-session",
      pane: { backend: "tmux", paneId: "%78" },
    }),
  );
  // A second copy of the module, as an in-process sub-agent session loads.
  const copy = await importFresh<typeof import("../src/layout-runtime")>(
    "../src/layout-runtime",
  );
  expect(copy.layoutAgentSource).not.toBe(layoutAgentSource);

  await pollArtifactChanges(world.pi, sessionOwner(scope));
  // The copy loaded last owns the shared change hook and runs the lineage
  // read; both copies see its result.
  await vi.waitFor(() => {
    for (const source of [layoutAgentSource, copy.layoutAgentSource]) {
      expect(source(world.owner, HOST)()).toContainEqual(
        expect.objectContaining({
          key: "fedcba9876543210",
          kind: "descendant",
        }),
      );
    }
  });
  copy.setLayoutRuntimeDepsForTests();
  expect(
    layoutAgentSource(world.owner, HOST)().map((view) => view.key),
  ).not.toContain("fedcba9876543210");
});
