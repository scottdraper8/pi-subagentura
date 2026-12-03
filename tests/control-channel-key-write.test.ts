/**
 * A key write that fails after the exclusive create leaves no truncated key
 * behind for later reads to trip over.
 */
import { existsSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { importFresh } from "./test-utils";

let root: string | undefined;

afterEach(() => {
  vi.doUnmock("node:fs");
  if (root) rmSync(root, { recursive: true, force: true });
});

it("removes a partially written key file when the write fails", async () => {
  root = mkdtempSync(join(tmpdir(), "pisa-key-write-"));
  const keyDir = join(root, ".control-channel-keys");
  const artifactDir = join(root, "artifacts", "0123456789abcdef");
  vi.doMock("node:fs", async (importOriginal) => {
    const actual = await importOriginal<typeof import("node:fs")>();
    let calls = 0;
    return {
      ...actual,
      // One short write, then a failure: a truncated file on disk.
      writeSync: (fd: number, buffer: Buffer, offset: number) => {
        if (calls++ > 0) throw new Error("disk full");
        return actual.writeSync(fd, buffer, offset, 5);
      },
    };
  });
  const paths = await importFresh<
    typeof import("../src/control-channel-paths")
  >("../src/control-channel-paths");

  expect(() =>
    paths.writeChannelKey(
      keyDir,
      artifactDir,
      Buffer.alloc(32, 7),
      process.getuid!(),
    ),
  ).toThrow(/disk full/);

  expect(existsSync(paths.channelKeyPath(keyDir, artifactDir))).toBe(false);
  expect(readdirSync(keyDir)).toEqual([]);
});
