import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import registerExtension from "../src/subagent";
import {
  CHILD_ARTIFACT_BOOTSTRAP_ENV,
  resetRuntimeChildArtifactOwnershipForTests,
  writeChildArtifactBootstrap,
} from "../src/child-artifact-ownership";
import {
  registerChildControlEndpoint,
  ringChildControlBell,
} from "../src/control-channel-endpoint";
import { newChannelKey } from "../src/control-channel-protocol";

// The real endpoint would listen in the default runtime directory; these
// tests check only the wiring. Endpoint behavior has its own suite.
vi.mock("../src/control-channel-endpoint", () => ({
  registerChildControlEndpoint: vi.fn(async () => ({
    ok: false,
    reason: "no_key",
  })),
  ringChildControlBell: vi.fn(),
}));

function mockApi() {
  return {
    registerTool: vi.fn(),
    registerMessageRenderer: vi.fn(),
    registerCommand: vi.fn(),
    registerShortcut: vi.fn(),
    registerFlag: vi.fn(),
    getFlag: vi.fn(),
    on: vi.fn(),
  };
}

let root: string;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "pi-subagentura-control-wiring-"));
  vi.mocked(registerChildControlEndpoint).mockClear();
  vi.mocked(ringChildControlBell).mockClear();
  resetRuntimeChildArtifactOwnershipForTests();
});

afterEach(() => {
  vi.unstubAllEnvs();
  resetRuntimeChildArtifactOwnershipForTests();
  rmSync(root, { recursive: true, force: true });
});

describe("child control endpoint registration", () => {
  it("registers the endpoint with the child session scope", () => {
    const artifactDir = join(root, "child");
    vi.stubEnv("ARTIFACT_DIR", artifactDir);
    vi.stubEnv(
      CHILD_ARTIFACT_BOOTSTRAP_ENV,
      writeChildArtifactBootstrap(artifactDir, { channelKey: newChannelKey() }),
    );
    const api = mockApi();

    registerExtension(api as any);

    expect(registerChildControlEndpoint).toHaveBeenCalledTimes(1);
    const [pi, ownership, scope] = vi.mocked(registerChildControlEndpoint).mock
      .calls[0]!;
    expect(pi).toBe(api);
    expect(ownership.artifactDir).toContain("child");
    expect(scope).toMatchObject({ lifecycle: expect.any(String) });

    // Child protocol appends ring the endpoint for this ownership.
    const settled = api.on.mock.calls.find(
      ([name]) => name === "agent_settled",
    )?.[1] as (event: unknown, ctx: unknown) => void;
    settled({}, { sessionManager: {} });
    expect(ringChildControlBell).toHaveBeenCalledWith(ownership, "completion");
  });

  it("keeps a parent session free of the child endpoint", () => {
    vi.stubEnv("ARTIFACT_DIR", "");
    vi.stubEnv(CHILD_ARTIFACT_BOOTSTRAP_ENV, "");

    registerExtension(mockApi() as any);

    expect(registerChildControlEndpoint).not.toHaveBeenCalled();
  });

  it("starts the child even when endpoint registration throws", () => {
    const artifactDir = join(root, "child");
    vi.stubEnv("ARTIFACT_DIR", artifactDir);
    vi.stubEnv(
      CHILD_ARTIFACT_BOOTSTRAP_ENV,
      writeChildArtifactBootstrap(artifactDir, { channelKey: newChannelKey() }),
    );
    vi.mocked(registerChildControlEndpoint).mockImplementationOnce(() => {
      throw new Error("listen exploded");
    });
    const api = mockApi();

    expect(() => registerExtension(api as any)).not.toThrow();
    expect(api.registerTool).toHaveBeenCalled();
  });
});
