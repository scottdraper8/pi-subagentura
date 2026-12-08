import { execFileSync, spawn } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { createConnection, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { MAX_OUTPUT_SNAPSHOT_BYTES } from "../src/artifact";
import type { JobState } from "../src/helpers";
import {
  MAX_PENDING_VIEWER_CONNECTIONS,
  MAX_VIEWER_SNAPSHOT_BYTES,
  ViewerFeedServer,
  artifactSnapshot,
  createViewerSocketDir,
  encodeViewerFrame,
  inProcessJobSnapshot,
  readArtifactTail,
  summarizeEventTail,
  workflowJobSnapshot,
  type ViewerSnapshot,
} from "../src/layout-viewer-source";
import {
  MAX_VIEWER_FRAME_BYTES,
  MAX_VIEWER_SOCKET_PATH_BYTES,
} from "../src/layout-viewer-script";
import type { WorkflowJobState } from "../src/workflow-jobs";

let root!: string;
const servers: ViewerFeedServer[] = [];

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "subagentura-viewer-src-"));
});

afterEach(async () => {
  for (const server of servers.splice(0)) await server.close();
  rmSync(root, { recursive: true, force: true });
});

async function startServer(): Promise<ViewerFeedServer> {
  const server = await ViewerFeedServer.start();
  servers.push(server);
  return server;
}

function snapshot(body: string, title = "title"): ViewerSnapshot {
  return { title, status: "running", body, activity: "running" };
}

function tokenOf(bootstrapPath: string): string {
  return JSON.parse(readFileSync(bootstrapPath, "utf8")).token;
}

interface Exchange {
  readonly data: string;
  readonly closed: boolean;
}

/**
 * Send `line` and collect what arrives until the server closes the
 * connection or a whole frame arrives; `timeoutMs` only guards a hang.
 */
function exchange(
  socketPath: string,
  line: string,
  timeoutMs = 5_000,
): Promise<Exchange> {
  return new Promise((resolve) => {
    let data = "";
    const socket = createConnection(socketPath);
    const finish = (closed: boolean): void => {
      clearTimeout(timer);
      socket.removeAllListeners("close");
      socket.destroy();
      resolve({ data, closed });
    };
    const timer = setTimeout(() => finish(false), timeoutMs);
    socket.on("connect", () => socket.write(line));
    socket.on("data", (chunk) => {
      data += chunk.toString("utf8");
      if (data.includes("\n")) finish(false);
    });
    socket.on("error", () => undefined);
    socket.on("close", () => finish(true));
  });
}

function hello(token: unknown): string {
  return `${JSON.stringify({ type: "hello", v: 1, token })}\n`;
}

const mode = (path: string): number => statSync(path).mode & 0o777;

describe("socket directory", () => {
  it("is a private mkdtemp directory with a socket path that fits sun_path", () => {
    const location = createViewerSocketDir();
    try {
      expect(mode(location.dir)).toBe(0o700);
      expect(statSync(location.dir).uid).toBe(process.getuid!());
      expect(Buffer.byteLength(location.socketPath)).toBeLessThanOrEqual(
        MAX_VIEWER_SOCKET_PATH_BYTES,
      );
      expect(MAX_VIEWER_SOCKET_PATH_BYTES).toBeLessThan(104);
    } finally {
      rmSync(location.dir, { recursive: true, force: true });
    }
  });

  it("refuses a base whose socket path would not fit and creates nothing", () => {
    const deep = join(root, "x".repeat(90));
    mkdirSync(deep);
    expect(() => createViewerSocketDir(deep)).toThrow(/too long/);
    expect(execFileSync("ls", ["-A", deep], { encoding: "utf8" })).toBe("");
  });
});

describe("feed server files", () => {
  it("materializes the viewer, the socket, and one-use launch files privately", async () => {
    const server = await startServer();
    expect(mode(server.dir)).toBe(0o700);
    expect(mode(server.scriptPath)).toBe(0o700);
    expect(mode(server.socketPath)).toBe(0o600);
    const files = server.issue("viewer-ip-a");
    expect(mode(files.bootstrapPath)).toBe(0o600);
    expect(mode(files.wrapperPath)).toBe(0o700);
    const token = tokenOf(files.bootstrapPath);
    expect(token).toMatch(/^[0-9a-f]{64}$/);
    // The token lives only in the bootstrap: never in argv or the command.
    expect(files.command).not.toContain(token);
    expect(readFileSync(files.wrapperPath, "utf8")).not.toContain(token);
    expect(files.command).toBe(` exec /bin/sh '${files.wrapperPath}'`);
    expect(readFileSync(files.wrapperPath, "utf8")).toContain(
      files.bootstrapPath,
    );
  });

  it("removes the channel's files on end and the directory on close", async () => {
    const server = await startServer();
    const files = server.issue("viewer-ip-a");
    server.end("viewer-ip-a");
    expect(existsSync(files.bootstrapPath)).toBe(false);
    expect(existsSync(files.wrapperPath)).toBe(false);
    await server.close();
    expect(existsSync(server.dir)).toBe(false);
    expect(() => server.issue("viewer-ip-b")).toThrow(/closed/);
  });
});

describe("feed authentication", () => {
  it("streams to a viewer with the right token and consumes the token", async () => {
    const server = await startServer();
    const files = server.issue("viewer-ip-a");
    const token = tokenOf(files.bootstrapPath);
    server.publish("viewer-ip-a", snapshot("hello from the job"));
    const first = await exchange(server.socketPath, hello(token));
    expect(first.data).toContain("hello from the job");
    expect(server.claimed("viewer-ip-a")).toBe(true);
    // The server removes the bootstrap even when the viewer did not.
    expect(existsSync(files.bootstrapPath)).toBe(false);

    const reused = await exchange(server.socketPath, hello(token));
    expect(reused).toEqual({ data: "", closed: true });
  });

  it("rejects wrong, missing, malformed, and oversized hellos", async () => {
    const server = await startServer();
    const files = server.issue("viewer-ip-a");
    server.publish("viewer-ip-a", snapshot("secret body"));
    const wrong = "0".repeat(64);
    for (const line of [
      hello(wrong),
      hello(undefined),
      hello("ABC"),
      `${JSON.stringify({ type: "hello", v: 2, token: tokenOf(files.bootstrapPath) })}\n`,
      "not json\n",
      "x".repeat(2048),
    ]) {
      const result = await exchange(server.socketPath, line);
      expect(result).toEqual({ data: "", closed: true });
    }
    // Failed attempts never burn the real token.
    expect(server.claimed("viewer-ip-a")).toBe(false);
    const ok = await exchange(
      server.socketPath,
      hello(tokenOf(files.bootstrapPath)),
    );
    expect(ok.data).toContain("secret body");
  });

  it("never accepts one viewer's token for another channel", async () => {
    const server = await startServer();
    const a = server.issue("viewer-ip-a");
    server.issue("viewer-ip-b");
    server.publish("viewer-ip-a", snapshot("for a"));
    server.publish("viewer-ip-b", snapshot("for b"));
    const result = await exchange(
      server.socketPath,
      hello(tokenOf(a.bootstrapPath)),
    );
    expect(result.data).toContain("for a");
    expect(result.data).not.toContain("for b");
    expect(server.claimed("viewer-ip-b")).toBe(false);
  });

  it("sends unchanged frames once and ignores what the viewer writes", async () => {
    const server = await startServer();
    const files = server.issue("viewer-ip-a");
    const token = tokenOf(files.bootstrapPath);
    const frames: string[] = [];
    const socket = createConnection(server.socketPath);
    socket.on("data", (chunk) => frames.push(chunk.toString("utf8")));
    await new Promise<void>((resolve) => socket.on("connect", resolve));
    socket.write(hello(token));
    await vi.waitFor(() => expect(server.connected("viewer-ip-a")).toBe(true));
    server.publish("viewer-ip-a", snapshot("one"));
    server.publish("viewer-ip-a", snapshot("one"));
    await new Promise<void>((resolve, reject) =>
      socket.write("anything at all\n".repeat(100), (error) =>
        error ? reject(error) : resolve(),
      ),
    );
    server.publish("viewer-ip-a", snapshot("two"));
    // Frames arrive in order, so a repeated "one" would precede "two".
    await vi.waitFor(() => expect(frames.join("")).toContain('"two"'));
    const lines = frames.join("").trim().split("\n");
    expect(lines.map((line) => JSON.parse(line).body)).toEqual(["one", "two"]);
    expect(server.connected("viewer-ip-a")).toBe(true);
    socket.destroy();
  });
});

describe("feed bounds", () => {
  it("refuses unauthenticated connections beyond the pending limit", async () => {
    const server = await startServer();
    const files = server.issue("viewer-ip-a");
    server.publish("viewer-ip-a", snapshot("still served"));
    const idle: Socket[] = [];
    for (let index = 0; index < MAX_PENDING_VIEWER_CONNECTIONS; index++) {
      const socket = createConnection(server.socketPath);
      socket.on("error", () => undefined);
      await new Promise<void>((resolve) => socket.on("connect", resolve));
      idle.push(socket);
    }
    await vi.waitFor(() =>
      expect(server.pendingConnections()).toBe(MAX_PENDING_VIEWER_CONNECTIONS),
    );
    const refused = await exchange(
      server.socketPath,
      hello(tokenOf(files.bootstrapPath)),
    );
    expect(refused).toEqual({ data: "", closed: true });
    expect(server.claimed("viewer-ip-a")).toBe(false);
    for (const socket of idle) socket.destroy();
    await vi.waitFor(() => expect(server.pendingConnections()).toBe(0));
    const served = await exchange(
      server.socketPath,
      hello(tokenOf(files.bootstrapPath)),
    );
    expect(served.data).toContain("still served");
  });

  it("buffers a bounded amount for a viewer that stops reading, then drops it", async () => {
    let now = 0;
    const disconnected: string[] = [];
    const server = await ViewerFeedServer.start({
      now: () => now,
      stallMs: 1_000,
      onDisconnect: (id) => disconnected.push(id),
    });
    servers.push(server);
    const files = server.issue("viewer-ip-a");
    const client = createConnection(server.socketPath);
    await new Promise<void>((resolve) => client.on("connect", resolve));
    client.write(hello(tokenOf(files.bootstrapPath)));
    await vi.waitFor(() => expect(server.connected("viewer-ip-a")).toBe(true));
    client.pause();
    let peak = 0;
    for (let index = 0; index < 64; index++) {
      server.publish(
        "viewer-ip-a",
        snapshot(`${index} ${"x".repeat(MAX_VIEWER_SNAPSHOT_BYTES - 16)}`),
      );
      peak = Math.max(peak, server.bufferedBytes("viewer-ip-a"));
      await new Promise((resolve) => setImmediate(resolve));
    }
    // The bound plus at most one frame, however much is published.
    expect(peak).toBeGreaterThan(MAX_VIEWER_FRAME_BYTES);
    expect(peak).toBeLessThanOrEqual(
      MAX_VIEWER_FRAME_BYTES + MAX_VIEWER_SNAPSHOT_BYTES + 1024,
    );
    expect(disconnected).toEqual([]);
    now += 1_000;
    server.publish("viewer-ip-a", snapshot("after the stall"));
    await vi.waitFor(() => expect(disconnected).toEqual(["viewer-ip-a"]));
    expect(server.connected("viewer-ip-a")).toBe(false);
    client.destroy();
  });
});

describe("frames", () => {
  it("are bounded, redacted, and free of control characters", () => {
    const secret = `sk-${"a".repeat(30)}`;
    const body = `${"line\n".repeat(40 * 1024)}\x1b[31m${secret}\r\n\u009b2Jdone\ttab`;
    const frame = encodeViewerFrame({
      title: "t\x1b]0;evil\x07",
      status: "s\r",
      body,
      activity: "running",
    });
    expect(frame.endsWith("\n")).toBe(true);
    const parsed = JSON.parse(frame);
    expect(Buffer.byteLength(parsed.body)).toBeLessThanOrEqual(
      MAX_VIEWER_SNAPSHOT_BYTES,
    );
    expect(parsed.body).toContain("[REDACTED]");
    expect(parsed.body).not.toContain(secret);
    expect(parsed.body.endsWith("\n[REDACTED]\ndone\ttab")).toBe(true);
    expect(parsed.body.startsWith("line\n")).toBe(true);
    expect(parsed.title).toBe("t");
    for (const text of [parsed.title, parsed.status, parsed.body]) {
      expect(text).not.toMatch(/[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/u);
    }
  });
});

describe("in-memory sources", () => {
  it("renders an in-process job's live output and its result", () => {
    const job = {
      id: "0123456789abcdef",
      status: "running",
      modelLabel: "model-x",
      liveStatus: {
        turn: 3,
        activeTool: { name: "bash", args: { command: "secret args" } },
        output: "streaming output",
        usage: {},
      },
    } as unknown as JobState;
    const running = inProcessJobSnapshot(job);
    expect(running).toMatchObject({
      title: "in-process 0123456789abcdef model-x",
      status: "running, turn 3 · tool bash",
      body: "streaming output",
      activity: "running",
    });
    expect(JSON.stringify(running)).not.toContain("secret args");
    const done = inProcessJobSnapshot({
      ...job,
      status: "done",
      result: { isError: false, output: "final answer", usage: {} },
    } as unknown as JobState);
    expect(done).toMatchObject({ body: "final answer", activity: "idle" });
  });

  it("renders a workflow job's progress tree", () => {
    const job = {
      id: "wf_0123456789",
      name: "review",
      status: "running",
      snapshot: {
        agentsSpawned: 2,
        errorCount: 1,
        tokensSpent: 0,
        phases: ["scan"],
        currentPhase: "scan",
        runningCount: 1,
        lastMessage: "scanning files",
        agentRecords: [
          { agentId: 1, status: "done", phase: "scan", label: "a" },
          { agentId: 2, status: "running", model: "m" },
        ],
      },
    } as unknown as WorkflowJobState;
    expect(workflowJobSnapshot(job)).toEqual({
      title: "workflow review (wf_0123456789)",
      status: "running · phase scan · 2 agents · 1 running · 1 errors",
      body: "#1 [done] scan a\n#2 [running] (m)\n\nscanning files",
      activity: "running",
    });
  });
});

describe("artifact readers", () => {
  it("reads a bounded tail that starts on a character", async () => {
    const path = join(root, "output.md");
    writeFileSync(path, "é".repeat(100_000));
    const tail = await readArtifactTail(path, 1001);
    expect(tail?.truncated).toBe(true);
    expect(tail?.size).toBe(200_000);
    expect(Buffer.byteLength(tail!.text)).toBeLessThanOrEqual(1001);
    expect(tail!.text).not.toContain("�");
    expect(tail!.text).toMatch(/^é+$/u);
  });

  it("never reads more than MAX_OUTPUT_SNAPSHOT_BYTES", async () => {
    const path = join(root, "big.md");
    writeFileSync(path, Buffer.alloc(MAX_OUTPUT_SNAPSHOT_BYTES + 4096, 0x61));
    const tail = await readArtifactTail(path, Number.MAX_SAFE_INTEGER);
    expect(tail?.text.length).toBe(MAX_OUTPUT_SNAPSHOT_BYTES);
    expect(tail?.truncated).toBe(true);
  });

  it("refuses symlinks and FIFOs without blocking, and reports missing files", async () => {
    const target = join(root, "target.md");
    writeFileSync(target, "private");
    const link = join(root, "link.md");
    symlinkSync(target, link);
    await expect(readArtifactTail(link)).rejects.toThrow();
    const fifo = join(root, "fifo");
    execFileSync("mkfifo", [fifo]);
    await expect(readArtifactTail(fifo)).rejects.toThrow(/regular file/);
    await expect(readArtifactTail(join(root, "missing"))).resolves.toBe(
      undefined,
    );
  });

  it("summarizes complete events and skips partial and malformed lines", () => {
    const summary = summarizeEventTail({
      text: [
        'ial":"cut"}',
        JSON.stringify({ type: "turn_started", status: "running" }),
        "{malformed",
        JSON.stringify({
          type: "tool_activity",
          status: "running",
          tool: "bash",
          summary: "ls",
        }),
        JSON.stringify({ type: "completion", status: "done" }),
        '{"type":"partial',
      ].join("\n"),
      truncated: true,
      size: 10_000,
    });
    expect(summary).toEqual({
      lines: [
        "turn_started · running",
        "tool_activity · running · bash · ls",
        "completion · done",
      ],
      settled: true,
    });
  });

  it("builds a snapshot from a private artifact directory", async () => {
    const dir = join(root, "artifact");
    mkdirSync(dir, { mode: 0o700 });
    writeFileSync(
      join(dir, "events.ndjson"),
      `${JSON.stringify({ type: "turn_started", status: "running" })}\n`,
    );
    writeFileSync(join(dir, "output.md"), "partial answer");
    expect(await artifactSnapshot(dir, "agent a")).toEqual({
      title: "agent a",
      status: "running",
      body: "turn_started · running\n\n--- output ---\npartial answer",
      activity: "running",
    });
    expect(await artifactSnapshot(join(root, "gone"), "x")).toBeUndefined();
    const link = join(root, "link-dir");
    symlinkSync(dir, link);
    // No longer a real directory: the source is gone.
    await expect(artifactSnapshot(link, "x")).resolves.toBeUndefined();
  });
});

describe("viewer script", () => {
  function runViewer(
    server: ViewerFeedServer,
    bootstrapPath: string,
  ): {
    output: () => string;
    stderr: () => string;
    exited: Promise<number | null>;
  } {
    const child = spawn(process.execPath, [server.scriptPath, bootstrapPath], {
      stdio: ["pipe", "pipe", "pipe"],
    });
    let out = "";
    let err = "";
    child.stdout.on("data", (chunk) => (out += chunk.toString("utf8")));
    child.stderr.on("data", (chunk) => (err += chunk.toString("utf8")));
    const exited = new Promise<number | null>((resolve) =>
      child.on("exit", (code) => resolve(code)),
    );
    return { output: () => out, stderr: () => err, exited };
  }

  async function until(check: () => boolean, ms = 5_000): Promise<void> {
    const deadline = Date.now() + ms;
    while (!check()) {
      if (Date.now() > deadline) throw new Error("timed out");
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
  }

  it("claims its bootstrap, renders stripped frames, and exits when the feed ends", async () => {
    const server = await startServer();
    const files = server.issue("viewer-ip-a");
    const viewer = runViewer(server, files.bootstrapPath);
    await until(() => server.claimed("viewer-ip-a"));
    expect(existsSync(files.bootstrapPath)).toBe(false);
    server.publish("viewer-ip-a", snapshot("first line\nsecond"));
    await until(() => viewer.output().includes("second"));
    expect(viewer.output()).toContain("first line");
    expect(viewer.output()).not.toMatch(/[\u001b\r]/u);
    server.end("viewer-ip-a");
    expect(await viewer.exited).toBe(0);
  });

  it("exits when the feed closes", async () => {
    const server = await startServer();
    const files = server.issue("viewer-ip-a");
    const viewer = runViewer(server, files.bootstrapPath);
    await until(() => server.connected("viewer-ip-a"));
    await server.close();
    expect(await viewer.exited).toBe(0);
  });

  it("refuses a bootstrap with broad permissions, a symlink, or a reused path", async () => {
    const server = await startServer();
    const broad = server.issue("viewer-ip-a");
    chmodSync(broad.bootstrapPath, 0o644);
    const refused = runViewer(server, broad.bootstrapPath);
    expect(await refused.exited).toBe(2);
    expect(refused.stderr()).toMatch(/permissions are too broad/);
    expect(server.claimed("viewer-ip-a")).toBe(false);

    const real = server.issue("viewer-ip-b");
    const link = join(server.dir, "link.json");
    symlinkSync(real.bootstrapPath, link);
    const viaLink = runViewer(server, link);
    expect(await viaLink.exited).toBe(2);
    expect(viaLink.stderr()).toMatch(/bootstrap unavailable/);

    const first = runViewer(server, real.bootstrapPath);
    await until(() => server.connected("viewer-ip-b"));
    const second = runViewer(server, real.bootstrapPath);
    expect(await second.exited).toBe(2);
    server.end("viewer-ip-b");
    expect(await first.exited).toBe(0);
  });
});
