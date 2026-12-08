import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  LAYOUT_STATE_LOCK_NAME,
  LayoutStateStore,
  MAX_LAYOUT_STATE_FILE_BYTES,
  MAX_LAYOUT_STATE_SESSIONS,
  layoutStateFilePath,
} from "../src/layout-state-store";
import type { LayoutControllerSnapshot } from "../src/layout-controller";

let cwd!: string;

beforeEach(() => {
  cwd = mkdtempSync(join(tmpdir(), "subagentura-layout-store-"));
});

afterEach(() => {
  rmSync(cwd, { recursive: true, force: true });
});

const snapshot = (paneId: string) =>
  ({
    schemaVersion: 1,
    hostPaneId: paneId,
  }) as unknown as LayoutControllerSnapshot;

function file(): any {
  return JSON.parse(readFileSync(layoutStateFilePath(cwd), "utf8"));
}

describe("layout state store", () => {
  it("writes a 0600 file keyed by session and never reads into the prototype", () => {
    const store = new LayoutStateStore(cwd, "session-a");
    store.controller.save(snapshot("%0"));
    store.overrides.save({ layout: "grid" });

    expect(statSync(layoutStateFilePath(cwd)).mode & 0o777).toBe(0o600);
    expect(file()).toMatchObject({
      schemaVersion: 1,
      sessions: {
        "session-a": {
          controller: { hostPaneId: "%0" },
          overrides: { layout: "grid" },
        },
      },
    });
    expect(store.read("controller")).toEqual(snapshot("%0"));
    expect(store.overrides.load()).toEqual({ layout: "grid" });
    // Atomic publication leaves neither temporary files nor the lock.
    expect(readdirSync(join(cwd, ".pi")).sort()).toEqual([
      "subagentura-layout.json",
    ]);
  });

  it("changes and deletes only its own entry", () => {
    const a = new LayoutStateStore(cwd, "session-a");
    const b = new LayoutStateStore(cwd, "session-b");
    a.controller.save(snapshot("%1"));
    b.controller.save(snapshot("%2"));
    b.overrides.save({ layout: "focus" });

    a.deleteEntry();
    expect(Object.keys(file().sessions)).toEqual(["session-b"]);
    expect(b.read("controller")).toEqual(snapshot("%2"));

    b.controller.clear();
    expect(file().sessions["session-b"]).toEqual({
      overrides: { layout: "focus" },
      updatedAt: expect.any(Number),
    });
    // An entry left with nothing is removed, and so is an empty file.
    b.overrides.save({});
    expect(existsSync(layoutStateFilePath(cwd))).toBe(false);
  });

  it("treats malformed, oversized, symlinked, and hostile files as untrusted", () => {
    const path = layoutStateFilePath(cwd);
    mkdirSync(join(cwd, ".pi"), { recursive: true });
    const store = new LayoutStateStore(cwd, "session-a");
    for (const content of [
      "{not json",
      JSON.stringify({ schemaVersion: 2, sessions: {} }),
      JSON.stringify({ schemaVersion: 1, sessions: [] }),
      "x".repeat(MAX_LAYOUT_STATE_FILE_BYTES + 1),
    ]) {
      writeFileSync(path, content);
      expect(store.read("controller")).toBeUndefined();
      expect(store.hasEntry()).toBe(false);
    }
    writeFileSync(
      path,
      `{"schemaVersion":1,"sessions":{"__proto__":{"controller":1},"bad key":{"controller":2},"session-a":"string","session-b":{"controller":{"x":1}}}}`,
    );
    expect(store.read("controller")).toBeUndefined();
    expect(new LayoutStateStore(cwd, "session-b").read("controller")).toEqual({
      x: 1,
    });
    expect(({} as any).controller).toBeUndefined();
    // A rewrite keeps valid peers and drops keys that can never be owners.
    store.overrides.save({ layout: "grid" });
    expect(Object.keys(file().sessions).sort()).toEqual([
      "session-a",
      "session-b",
    ]);

    const target = join(cwd, "elsewhere.json");
    writeFileSync(
      target,
      JSON.stringify({
        schemaVersion: 1,
        sessions: { "session-a": { controller: 1 } },
      }),
    );
    rmSync(path);
    symlinkSync(target, path);
    expect(store.read("controller")).toBeUndefined();
  });

  it("never overwrites a file it cannot read whole or a newer schema", () => {
    const path = layoutStateFilePath(cwd);
    mkdirSync(join(cwd, ".pi"), { recursive: true });
    const store = new LayoutStateStore(cwd, "session-a");
    for (const content of [
      JSON.stringify({ schemaVersion: 2, sessions: { other: { x: 1 } } }),
      JSON.stringify({ schemaVersion: 1, sessions: [] }),
      "{not json",
      "x".repeat(MAX_LAYOUT_STATE_FILE_BYTES + 1),
    ]) {
      writeFileSync(path, content);
      expect(() => store.controller.save(snapshot("%0"))).toThrow(
        /not overwriting/,
      );
      expect(() => store.overrides.save({ layout: "grid" })).toThrow(
        /not overwriting/,
      );
      expect(() => store.deleteEntry()).toThrow(/not overwriting/);
      expect(readFileSync(path, "utf8")).toBe(content);
    }
  });

  it("evicts the oldest sessions to stay under the read cap", () => {
    const bulk = "x".repeat(200 * 1024);
    for (let i = 0; i < 8; i++) {
      new LayoutStateStore(cwd, `session-${i}`).overrides.save({
        layout: bulk,
      });
    }
    const size = statSync(layoutStateFilePath(cwd)).size;
    expect(size).toBeLessThanOrEqual(MAX_LAYOUT_STATE_FILE_BYTES);
    const keys = Object.keys(file().sessions);
    expect(keys).toContain("session-7");
    expect(keys).not.toContain("session-0");
    expect(keys.length).toBeLessThan(8);
    // An entry that cannot fit even alone is refused, leaving the file as is.
    const before = readFileSync(layoutStateFilePath(cwd), "utf8");
    expect(() =>
      new LayoutStateStore(cwd, "session-big").overrides.save({
        layout: "x".repeat(MAX_LAYOUT_STATE_FILE_BYTES),
      }),
    ).toThrow(/size limit/);
    expect(readFileSync(layoutStateFilePath(cwd), "utf8")).toBe(before);
  });

  it("refuses owners that could not key an entry", () => {
    const store = new LayoutStateStore(cwd, "__proto__");
    expect(store.read("controller")).toBeUndefined();
    expect(() => store.controller.save(snapshot("%0"))).toThrow(/owner/);
    expect(existsSync(layoutStateFilePath(cwd))).toBe(false);
  });

  it("keeps the newest sessions and always its own", () => {
    for (let i = 0; i < MAX_LAYOUT_STATE_SESSIONS + 3; i++) {
      new LayoutStateStore(cwd, `session-${i}`).overrides.save({
        layout: "grid",
      });
    }
    const keys = Object.keys(file().sessions);
    expect(keys).toHaveLength(MAX_LAYOUT_STATE_SESSIONS);
    expect(keys).toContain(`session-${MAX_LAYOUT_STATE_SESSIONS + 2}`);
    expect(keys).not.toContain("session-0");
  });

  it("serializes writers through the project lock and fails closed while held", () => {
    mkdirSync(join(cwd, ".pi"), { recursive: true });
    const lock = join(cwd, ".pi", LAYOUT_STATE_LOCK_NAME);
    // A live owner (this process) holds the lock: writers wait, then fail.
    writeFileSync(lock, JSON.stringify({ pid: process.pid, token: "held" }));
    const store = new LayoutStateStore(cwd, "session-a");
    expect(() => store.controller.save(snapshot("%0"))).toThrow(
      /timed out acquiring layout state lock/,
    );
    expect(existsSync(layoutStateFilePath(cwd))).toBe(false);
    // A dead owner's lock is recovered.
    writeFileSync(
      lock,
      JSON.stringify({ pid: 2 ** 22 + 12345, token: "dead" }),
    );
    store.controller.save(snapshot("%0"));
    expect(store.read("controller")).toEqual(snapshot("%0"));
    expect(existsSync(lock)).toBe(false);
  });
});
