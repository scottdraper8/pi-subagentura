import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";

// Needs neither tmux nor Pi, so it lives in the normal unit suite and runs on
// every `npm test` rather than only under `test:tui`.
const guard = fileURLToPath(
  new URL("./terminal-e2e/fixtures/deny-network.cjs", import.meta.url),
);
const temporaryRoots: string[] = [];

const escapePaths = [
  {
    name: "fetch",
    source:
      'fetch("http://127.0.0.1:9").then(() => process.exit(0), () => process.exit(7))',
    kind: "fetch",
  },
  {
    name: "net socket prototype",
    source: 'new (require("node:net").Socket)().connect(9, "127.0.0.1")',
    kind: "node:net.Socket.connect",
  },
  {
    name: "UDP",
    source:
      'require("node:dgram").createSocket("udp4").send("x", 9, "127.0.0.1")',
    kind: "node:dgram.createSocket",
  },
  {
    name: "DNS",
    source: 'require("node:dns").lookup("localhost", () => {})',
    kind: "node:dns.lookup",
  },
  {
    name: "HTTP/2",
    source: 'require("node:http2").connect("http://127.0.0.1:9")',
    kind: "node:http2.connect",
  },
  {
    name: "HTTP",
    source: 'require("node:http").request("http://127.0.0.1:9")',
    kind: "node:http.request",
  },
];

afterEach(() => {
  for (const root of temporaryRoots.splice(0)) {
    rmSync(root, { recursive: true, force: true });
  }
});

function runGuarded(source: string, env: NodeJS.ProcessEnv = {}) {
  const root = mkdtempSync(join(tmpdir(), "subagentura-network-guard-"));
  const log = join(root, "network.ndjson");
  temporaryRoots.push(root);
  const childEnv: NodeJS.ProcessEnv = {
    ...process.env,
    SUBAGENTURA_E2E_NETWORK_LOG: log,
    ...env,
  };
  if (!("SUBAGENTURA_E2E_CONTROL_CHANNEL_DIR" in env)) {
    delete childEnv.SUBAGENTURA_E2E_CONTROL_CHANNEL_DIR;
  }

  const result = spawnSync(
    process.execPath,
    ["--require", guard, "--eval", source],
    {
      encoding: "utf8",
      timeout: 2_000,
      env: childEnv,
    },
  );
  const records = existsSync(log)
    ? readFileSync(log, "utf8")
        .trim()
        .split("\n")
        .filter(Boolean)
        .map((line) => JSON.parse(line))
    : [];
  return { result, records };
}

describe("terminal E2E network guard", () => {
  it.each(escapePaths)("denies $name before transport", ({ source, kind }) => {
    const { result, records } = runGuarded(source);

    expect(result.error).toBeUndefined();
    expect(result.status).not.toBe(0);
    expect(records).toEqual(
      expect.arrayContaining([expect.objectContaining({ kind })]),
    );
  });

  it("records that it armed, so an empty log cannot pass vacuously", () => {
    const { records } = runGuarded("process.exit(0)");

    expect(records).toEqual([
      expect.objectContaining({ kind: "armed", pid: expect.any(Number) }),
    ]);
  });

  it("labels a UNIX socket attempt local so it cannot read as egress", () => {
    const { records } = runGuarded(
      'require("node:net").connect("/tmp/subagentura-e2e-absent.sock")',
    );

    expect(records).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ kind: "node:net.connect", scope: "local" }),
      ]),
    );
  });
});

describe("terminal E2E network guard control channel allowance", () => {
  const socketName = "0123456789ab-0123456789abcdef.sock";
  const runtimeDir = "/tmp/subagentura-guard-runtime";
  const allowance = { SUBAGENTURA_E2E_CONTROL_CHANNEL_DIR: runtimeDir };
  // A missing socket fails with ENOENT after the guard lets the call through.
  const attempt = (call: string) =>
    `const s = ${call}; s.on("error", (e) => process.exit(e.code === "ENOENT" ? 0 : 3));`;

  it.each([
    [
      "net.connect",
      `require("node:net").connect(${JSON.stringify(join(runtimeDir, socketName))})`,
    ],
    [
      "net.createConnection options",
      `require("node:net").createConnection({ path: ${JSON.stringify(join(runtimeDir, socketName))} })`,
    ],
    [
      "Socket.prototype.connect",
      `new (require("node:net").Socket)().connect({ path: ${JSON.stringify(join(runtimeDir, socketName))} })`,
    ],
  ])(
    "allows %s to a generated socket in the injected directory",
    (_name, call) => {
      const { result, records } = runGuarded(attempt(call), allowance);

      expect(result.status, result.stderr).toBe(0);
      expect(records).toEqual([expect.objectContaining({ kind: "armed" })]);
    },
  );

  it.each([
    ["a nested directory", join(runtimeDir, "nested", socketName)],
    ["a sibling directory", join("/tmp/subagentura-guard-other", socketName)],
    ["a traversal", `${runtimeDir}/../subagentura-guard-other/${socketName}`],
    ["a non-generated name", join(runtimeDir, "cmux.sock")],
    ["a relative path", socketName],
  ])("denies a socket in %s", (_name, socketPath) => {
    const { result, records } = runGuarded(
      attempt(`require("node:net").connect(${JSON.stringify(socketPath)})`),
      allowance,
    );

    expect(result.status).not.toBe(0);
    expect(records).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ kind: "node:net.connect", scope: "local" }),
      ]),
    );
  });

  it("denies a generated socket when no runtime directory was injected", () => {
    const { result, records } = runGuarded(
      attempt(
        `require("node:net").connect(${JSON.stringify(join(runtimeDir, socketName))})`,
      ),
    );

    expect(result.status).not.toBe(0);
    expect(records).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ kind: "node:net.connect" }),
      ]),
    );
  });

  it("denies a relative injected runtime directory", () => {
    const { result } = runGuarded(
      attempt(
        `require("node:net").connect(${JSON.stringify(join("runtime", socketName))})`,
      ),
      { SUBAGENTURA_E2E_CONTROL_CHANNEL_DIR: "runtime" },
    );

    expect(result.status).not.toBe(0);
  });

  it.each([
    [
      "TCP loopback",
      'require("node:net").connect(9, "127.0.0.1")',
      "node:net.connect",
    ],
    ["fetch", 'fetch("http://127.0.0.1:9")', "fetch"],
    [
      "TLS to the socket path",
      `require("node:tls").connect({ path: ${JSON.stringify(join(runtimeDir, socketName))} })`,
      "node:tls.connect",
    ],
  ])("keeps %s denied with the allowance armed", (_name, source, kind) => {
    const { records } = runGuarded(`try { ${source} } catch {}`, allowance);

    expect(records).toEqual(
      expect.arrayContaining([expect.objectContaining({ kind })]),
    );
  });
});
