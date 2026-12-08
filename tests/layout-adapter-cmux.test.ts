import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer, type Server } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { NO_LAYOUT_CAPABILITIES, type LayoutOp } from "../src/layout-core";
import type { LayoutHost } from "../src/layout-adapter-contract";
import { LAYOUT_ADAPTERS } from "../src/layout-adapters";
import {
  CmuxLayoutAdapter,
  cmuxCapabilitiesFromMethods,
} from "../src/layout-adapters/cmux";
import { describeLayoutAdapterContract } from "./helpers/layout-adapter-contract-kit";

const WORKSPACE_ID = "01234567-89ab-cdef-0123-456789abcdef";
const HOST_SURFACE_ID = "fedcba98-7654-3210-fedc-ba9876543210";
const HOST_PANE_ID = "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee";
const BASE_METHODS = [
  "system.capabilities",
  "system.identify",
  "surface.create",
  "surface.split",
  "surface.list",
  "surface.close",
  "surface.focus",
  "terminal.paste",
  "surface.send_key",
];
const FOCUS_NEUTRAL_METHODS = [
  ...BASE_METHODS,
  "surface.split_off",
  "pane.swap",
  "pane.resize",
  "pane.break",
  "pane.join",
  "surface.move",
];

interface Surface {
  id: string;
  pane_id: string;
  type: string;
}

/** An in-process cmux v2 socket: one JSON request per connection. */
class FakeCmuxSocket {
  methods = FOCUS_NEUTRAL_METHODS;
  surfaces: Surface[] = [];
  readonly requests: { method: string; params: unknown }[] = [];
  private server: Server | undefined;
  private dir = "";
  path = "";

  reset(methods = FOCUS_NEUTRAL_METHODS): void {
    this.methods = methods;
    this.surfaces = [
      { id: HOST_SURFACE_ID, pane_id: HOST_PANE_ID, type: "terminal" },
    ];
    this.requests.length = 0;
  }

  split(): string {
    const id = randomUUID();
    this.surfaces.push({ id, pane_id: randomUUID(), type: "terminal" });
    return id;
  }

  hidden(): string {
    const id = randomUUID();
    this.surfaces.push({ id, pane_id: HOST_PANE_ID, type: "terminal" });
    return id;
  }

  private handle(method: string, params: Record<string, unknown>): unknown {
    switch (method) {
      case "system.capabilities":
        return { protocol: "cmux-socket", version: 2, methods: this.methods };
      case "surface.list":
        if (params["workspace_id"] !== WORKSPACE_ID) {
          throw new Error("workspace not found");
        }
        return { workspace_id: WORKSPACE_ID, surfaces: this.surfaces };
      default:
        throw new Error(`unexpected ${method}`);
    }
  }

  async start(): Promise<void> {
    this.dir = mkdtempSync(join(tmpdir(), "pi-cmux-layout-"));
    this.path = join(this.dir, "cmux.sock");
    this.server = createServer((socket) => {
      let buffered = "";
      socket.setEncoding("utf8");
      socket.on("data", (chunk) => {
        buffered += chunk;
        const end = buffered.indexOf("\n");
        if (end < 0) return;
        const request = JSON.parse(buffered.slice(0, end)) as {
          id: string;
          method: string;
          params: Record<string, unknown>;
        };
        this.requests.push({ method: request.method, params: request.params });
        try {
          const result = this.handle(request.method, request.params);
          socket.end(
            `${JSON.stringify({ id: request.id, ok: true, result })}\n`,
          );
        } catch (error) {
          socket.end(
            `${JSON.stringify({
              id: request.id,
              ok: false,
              error: { message: (error as Error).message },
            })}\n`,
          );
        }
      });
    });
    await new Promise<void>((resolve) =>
      this.server!.listen(this.path, resolve),
    );
  }

  async stop(): Promise<void> {
    await new Promise<void>((resolve) => this.server?.close(() => resolve()));
    rmSync(this.dir, { recursive: true, force: true });
  }
}

const socket = new FakeCmuxSocket();
beforeAll(() => socket.start());
afterAll(() => socket.stop());

function setup(methods = FOCUS_NEUTRAL_METHODS) {
  socket.reset(methods);
  const host: LayoutHost = {
    mux: "cmux",
    hostPaneId: HOST_SURFACE_ID,
    server: socket.path,
    session: WORKSPACE_ID,
  };
  return { host, adapter: new CmuxLayoutAdapter() };
}

describeLayoutAdapterContract("cmux (socket fixture)", () => {
  const { host, adapter } = setup();
  return { adapter, host, addPane: () => socket.split() };
});

describe("cmux layout adapter", () => {
  it("is registered for cmux", () => {
    expect(LAYOUT_ADAPTERS.cmux).toBeInstanceOf(CmuxLayoutAdapter);
  });

  it("negotiates focus-neutral anchored placement only with the split-off contract", async () => {
    const neutral = setup();
    expect(await neutral.adapter.capabilities(neutral.host)).toMatchObject({
      placement: "anchor",
      directions: ["right", "down", "left", "up"],
      placementSize: false,
      hiddenCreate: true,
      observe: "membership",
      park: false,
      unpark: false,
      swap: false,
      resize: false,
      focusNeutral: true,
      restore: "none",
    });
    const legacy = setup(BASE_METHODS);
    expect(await legacy.adapter.capabilities(legacy.host)).toMatchObject({
      placement: "none",
      directions: [],
      hiddenCreate: true,
      observe: "membership",
      focusNeutral: false,
    });
    expect(socket.requests.map((r) => r.method)).toEqual([
      "system.capabilities",
    ]);
    expect(
      cmuxCapabilitiesFromMethods({ protocol: "cmux-socket", version: 1 }),
    ).toBe(NO_LAYOUT_CAPABILITIES);
    const unaddressed = new CmuxLayoutAdapter();
    expect(
      await unaddressed.capabilities({
        mux: "cmux",
        hostPaneId: HOST_SURFACE_ID,
      }),
    ).toBe(NO_LAYOUT_CAPABILITIES);
  });

  it("observes region membership and hidden tabs in the host pane", async () => {
    const { host, adapter } = setup();
    const visible = socket.split();
    const parked = socket.hidden();
    const user = socket.split();
    const result = await adapter.observe({
      host,
      managed: [visible, parked, randomUUID()],
    });
    if (!result.ok) throw new Error(result.reason);
    expect(result.observation).toMatchObject({
      hostPaneId: HOST_SURFACE_ID,
      region: [HOST_SURFACE_ID, ...[visible, user].sort()],
      parked: [parked],
      elsewhere: [],
      zoomed: false,
      regionIsWindow: true,
    });
    expect(result.observation.hostSize.cols).toBeGreaterThan(0);
    expect(result.observation.cells).toBeUndefined();
  });

  it("reports the same region and fingerprint whatever the listing order", async () => {
    const { host, adapter } = setup();
    const managed = [socket.split(), socket.split(), socket.split()];
    const first = await adapter.observe({ host, managed });
    socket.surfaces.reverse();
    const second = await adapter.observe({ host, managed });
    if (!first.ok || !second.ok) throw new Error("observe failed");
    expect(second.observation.region).toEqual(first.observation.region);
    expect(second.observation.region[0]).toBe(HOST_SURFACE_ID);
    expect(second.observation.fingerprint).toBe(first.observation.fingerprint);
  });

  it("flags a host surface that moved to another pane and fails closed", async () => {
    const { host, adapter } = setup();
    const snap = await adapter.snapshot({ host });
    if (!snap.ok) throw new Error(snap.reason);
    socket.surfaces[0]!.pane_id = randomUUID();
    const moved = await adapter.observe({
      host,
      managed: [],
      snapshot: snap.snapshot,
    });
    expect(moved.ok && moved.observation.manual).toBe("host-window");
    expect(
      await adapter.observe({
        host,
        managed: [],
        snapshot: { ...snap.snapshot, data: "[]" },
      }),
    ).toEqual({ ok: false, reason: "malformed" });
    socket.surfaces = [];
    expect(await adapter.observe({ host, managed: [] })).toEqual({
      ok: false,
      reason: "host-gone",
    });
    expect(
      await adapter.observe({
        host: { ...host, session: "ffffffff-ffff-4fff-8fff-ffffffffffff" },
        managed: [],
      }),
    ).toEqual({ ok: false, reason: "command-failed" });
  });

  it("refuses every operation without sending anything", async () => {
    const { host, adapter } = setup();
    const a = socket.split();
    const b = socket.split();
    socket.requests.length = 0;
    const ops: LayoutOp[] = [
      { kind: "park", paneId: a },
      {
        kind: "unpark",
        paneId: a,
        anchorPaneId: HOST_SURFACE_ID,
        direction: "right",
      },
      { kind: "swap", a, b },
      { kind: "resize", paneId: a, cols: 10, rows: 5 },
      { kind: "restore" },
    ];
    for (const op of ops) {
      const { outcomes } = await adapter.apply({
        host,
        managed: [a, b],
        ops: [op],
      });
      expect(outcomes).toEqual([
        { op, status: "refused", reason: "unsupported" },
      ]);
    }
    expect(socket.requests).toEqual([]);
  });

  it("restores as a validated no-op", async () => {
    const { host, adapter } = setup();
    const snap = await adapter.snapshot({ host });
    if (!snap.ok) throw new Error(snap.reason);
    expect(adapter.restoreSync(host, snap.snapshot)).toEqual({
      ok: true,
      changed: false,
    });
    expect(
      adapter.restoreSync(host, { ...snap.snapshot, mux: "herdr" }),
    ).toEqual({ ok: false, reason: "malformed" });
  });
});
