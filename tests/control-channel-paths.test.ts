import { createHash } from "node:crypto";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { createServer, type Server } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  CHANNEL_DESCRIPTOR_FILE,
  MAX_SOCKET_PATH_BYTES,
  SOCKET_NAME_PATTERN,
  channelKeyPath,
  checkOwnedSocket,
  checkSocketUnlinkSafety,
  controlChannelPlatform,
  defaultChannelKeyDirectory,
  readChannelDescriptor,
  readChannelKey,
  removeChannelDescriptor,
  removeChannelKey,
  runtimeDirectoryCandidates,
  selectRuntimeDirectory,
  socketFileName,
  socketNameHash,
  socketPathFor,
  unlinkSocketIfSafe,
  writeChannelDescriptor,
  writeChannelKey,
  type ChannelDescriptor,
  type RuntimeDirectoryInputs,
} from "../src/control-channel-paths";

const posix = process.platform !== "win32";
const uid = process.getuid?.() ?? -1;
const instanceId = "0123456789abcdef";
let root: string;
const servers: Server[] = [];

beforeEach(() => {
  // A short root keeps socket paths inside the sun_path budget on macOS.
  root = mkdtempSync(join(posix ? "/tmp" : tmpdir(), "pcc-"));
});

afterEach(async () => {
  await Promise.all(
    servers
      .splice(0)
      .map((server) => new Promise<void>((done) => server.close(() => done()))),
  );
  rmSync(root, { recursive: true, force: true });
});

function inputs(
  overrides: Partial<RuntimeDirectoryInputs> = {},
): RuntimeDirectoryInputs {
  return {
    platform: process.platform,
    uid,
    xdgRuntimeDir: undefined,
    tmpdir: join(root, "tmp"),
    systemTmpdir: join(root, "sys"),
    ...overrides,
  };
}

function prepareRoots(): void {
  mkdirSync(join(root, "tmp"));
  mkdirSync(join(root, "sys"));
}

async function listen(path: string): Promise<void> {
  const server = createServer();
  servers.push(server);
  await new Promise<void>((done, fail) => {
    server.once("error", fail);
    server.listen(path, () => done());
  });
}

describe("control channel platform support", () => {
  it("reports win32 and missing uids as unsupported", () => {
    expect(controlChannelPlatform("win32", 501)).toEqual({
      supported: false,
      reason: "unsupported_platform",
    });
    expect(controlChannelPlatform("linux", undefined)).toEqual({
      supported: false,
      reason: "unsupported_platform",
    });
    expect(controlChannelPlatform("darwin", 501)).toEqual({
      supported: true,
      uid: 501,
    });
  });

  it("does not create runtime directories on unsupported platforms", () => {
    prepareRoots();
    expect(selectRuntimeDirectory(inputs({ platform: "win32" }))).toEqual({
      ok: false,
      reason: "unsupported_platform",
      rejected: [],
    });
    expect(readdirSync(join(root, "tmp"))).toEqual([]);
  });
});

describe.skipIf(!posix)("control channel runtime directory", () => {
  it("orders XDG, tmpdir, then system tmp candidates and drops relatives", () => {
    expect(
      runtimeDirectoryCandidates(
        { xdgRuntimeDir: "/run/user/7", tmpdir: "/t", systemTmpdir: "/tmp" },
        7,
      ),
    ).toEqual(["/run/user/7/pi-subagentura", "/t/pisa-7", "/tmp/pisa-7"]);
    expect(
      runtimeDirectoryCandidates(
        { xdgRuntimeDir: "relative", tmpdir: "/tmp", systemTmpdir: "/tmp/" },
        7,
      ),
    ).toEqual(["/tmp/pisa-7"]);
  });

  it("creates the first candidate as a private directory", () => {
    prepareRoots();
    const xdg = join(root, "xdg");
    mkdirSync(xdg);
    const selection = selectRuntimeDirectory(inputs({ xdgRuntimeDir: xdg }));

    expect(selection).toEqual({
      ok: true,
      dir: join(xdg, "pi-subagentura"),
      rejected: [],
    });
    expect(statSync(join(xdg, "pi-subagentura")).mode & 0o777).toBe(0o700);
  });

  it("moves past a missing XDG parent, a 0755 directory, a symlink, and a file", () => {
    prepareRoots();
    const tmpCandidate = join(root, "tmp", `pisa-${uid}`);
    mkdirSync(tmpCandidate, { mode: 0o700 });
    chmodSync(tmpCandidate, 0o755);
    const sysCandidate = join(root, "sys", `pisa-${uid}`);
    symlinkSync(tmpCandidate, sysCandidate);
    const selection = selectRuntimeDirectory(
      inputs({ xdgRuntimeDir: join(root, "missing") }),
    );

    expect(selection).toEqual({
      ok: false,
      reason: "unavailable",
      rejected: [
        {
          candidate: join(root, "missing", "pi-subagentura"),
          reason: "missing_parent",
        },
        { candidate: tmpCandidate, reason: "insecure_mode" },
        { candidate: sysCandidate, reason: "symlink" },
      ],
    });

    rmSync(sysCandidate);
    writeFileSync(sysCandidate, "");
    const fileSelection = selectRuntimeDirectory(inputs());
    expect(fileSelection.rejected.at(-1)).toEqual({
      candidate: sysCandidate,
      reason: "not_directory",
    });
  });

  it("rejects a directory owned by another uid", () => {
    prepareRoots();
    const foreignUid = uid + 1;
    mkdirSync(join(root, "tmp", `pisa-${foreignUid}`), { mode: 0o700 });
    const selection = selectRuntimeDirectory(inputs({ uid: foreignUid }));

    expect(selection.ok).toBe(false);
    expect(selection.rejected).toContainEqual({
      candidate: join(root, "tmp", `pisa-${foreignUid}`),
      reason: "wrong_owner",
    });
  });

  it("falls through a macOS-length tmpdir that exceeds the socket budget", () => {
    prepareRoots();
    const longTmpdir = join(
      root,
      "var/folders/w7/rb49_ygn7gzg9jw4vfzb1dg80000gn/T/extra-length",
    );
    const selection = selectRuntimeDirectory(inputs({ tmpdir: longTmpdir }));

    expect(selection).toEqual({
      ok: true,
      dir: join(root, "sys", `pisa-${uid}`),
      rejected: [
        { candidate: join(longTmpdir, `pisa-${uid}`), reason: "path_too_long" },
      ],
    });
    expect(existsSync(longTmpdir)).toBe(false);
  });

  it("reports path_too_long when every candidate exceeds the budget", () => {
    const long = join(root, "x".repeat(MAX_SOCKET_PATH_BYTES));
    expect(
      selectRuntimeDirectory(inputs({ tmpdir: long, systemTmpdir: long })),
    ).toMatchObject({ ok: false, reason: "path_too_long" });
  });
});

describe.skipIf(!posix)("control channel socket names", () => {
  it("pins the socket name hash", () => {
    expect(socketNameHash("/run/pisa/artifacts/deadbeef")).toBe("625e2c56989a");
  });

  it("names sockets from a defined artifact hash and the instance id", () => {
    const artifactDir = join(root, "artifacts", "child");
    const expectedHash = createHash("sha256")
      .update(`pisa/sock/v1\0${resolve(artifactDir)}`)
      .digest("hex")
      .slice(0, 12);

    expect(socketNameHash(artifactDir)).toBe(expectedHash);
    expect(socketFileName(artifactDir, instanceId)).toBe(
      `${expectedHash}-${instanceId}.sock`,
    );
    expect(socketFileName(artifactDir, instanceId)).toMatch(
      SOCKET_NAME_PATTERN,
    );
    expect(() => socketFileName(artifactDir, "../x")).toThrow(/instance id/);
  });

  it("enforces the socket path byte budget", () => {
    expect(socketPathFor(root, "/a", instanceId)).toMatchObject({ ok: true });
    expect(socketPathFor(join(root, "é".repeat(40)), "/a", instanceId)).toEqual(
      { ok: false, reason: "path_too_long" },
    );
  });
});

describe.skipIf(!posix)("control channel socket unlink safety", () => {
  function runtimeDir(): string {
    const dir = join(root, "run");
    mkdirSync(dir, { mode: 0o700 });
    return dir;
  }

  it("unlinks only an owned socket with the generated name", async () => {
    const dir = runtimeDir();
    const path = join(dir, socketFileName("/a", instanceId));
    await listen(path);

    expect(checkOwnedSocket(path, uid)).toEqual({ ok: true });
    expect(checkOwnedSocket(path, uid + 1)).toEqual({
      ok: false,
      reason: "wrong_owner",
    });
    expect(unlinkSocketIfSafe(path, dir, uid)).toEqual({ safe: true });
    expect(existsSync(path)).toBe(false);
    expect(unlinkSocketIfSafe(path, dir, uid)).toEqual({
      safe: false,
      reason: "missing",
    });
  });

  it("refuses regular files, symlinks, bad names, and outside paths", async () => {
    const dir = runtimeDir();
    const file = join(dir, socketFileName("/file", instanceId));
    writeFileSync(file, "");
    const badName = join(dir, "server.sock");
    await listen(badName);
    const nested = join(dir, "nested");
    mkdirSync(nested, { mode: 0o700 });
    const outside = join(nested, socketFileName("/n", instanceId));
    await listen(outside);
    const link = join(dir, socketFileName("/link", instanceId));
    symlinkSync(outside, link);

    expect(checkSocketUnlinkSafety(file, dir, uid)).toEqual({
      safe: false,
      reason: "not_socket",
    });
    expect(checkSocketUnlinkSafety(badName, dir, uid)).toEqual({
      safe: false,
      reason: "bad_name",
    });
    expect(checkSocketUnlinkSafety(outside, dir, uid)).toEqual({
      safe: false,
      reason: "outside_runtime_dir",
    });
    expect(unlinkSocketIfSafe(link, dir, uid)).toEqual({
      safe: false,
      reason: "not_socket",
    });
    expect(existsSync(file) && existsSync(link)).toBe(true);
  });

  it("reports a non-directory parent as io_error instead of throwing", () => {
    const file = join(root, "plain-file");
    writeFileSync(file, "");
    const below = join(file, socketFileName("/a", instanceId));

    expect(checkOwnedSocket(below, uid)).toEqual({
      ok: false,
      reason: "io_error",
    });
    expect(checkSocketUnlinkSafety(below, join(file, "run"), uid)).toEqual({
      safe: false,
      reason: "runtime_dir_invalid",
    });
  });

  it("requires the runtime directory itself to be private", async () => {
    const dir = runtimeDir();
    const path = join(dir, socketFileName("/a", instanceId));
    await listen(path);
    chmodSync(dir, 0o755);

    expect(unlinkSocketIfSafe(path, dir, uid)).toEqual({
      safe: false,
      reason: "runtime_dir_invalid",
    });
    expect(checkSocketUnlinkSafety(path, dir, uid + 1)).toEqual({
      safe: false,
      reason: "runtime_dir_invalid",
    });
    expect(existsSync(path)).toBe(true);
  });
});

describe.skipIf(!posix)("control channel descriptor", () => {
  function artifactDir(): string {
    const dir = join(root, "artifacts", "deadbeef");
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    return dir;
  }

  function descriptor(dir: string): ChannelDescriptor {
    return {
      schemaVersion: 1,
      socketPath: join(root, socketFileName(dir, instanceId)),
      instanceId,
      childId: "deadbeef",
      pid: 1234,
      protocol: { min: 1, max: 1 },
    };
  }

  it("writes atomically with mode 0600 and reads it back", () => {
    const dir = artifactDir();
    writeChannelDescriptor(dir, descriptor(dir));

    expect(readdirSync(dir)).toEqual([CHANNEL_DESCRIPTOR_FILE]);
    expect(statSync(join(dir, CHANNEL_DESCRIPTOR_FILE)).mode & 0o777).toBe(
      0o600,
    );
    expect(readChannelDescriptor(dir, uid)).toEqual({
      ok: true,
      descriptor: descriptor(dir),
    });
    writeChannelDescriptor(dir, { ...descriptor(dir), pid: 99 });
    expect(readChannelDescriptor(dir, uid)).toMatchObject({
      ok: true,
      descriptor: { pid: 99 },
    });
    removeChannelDescriptor(dir);
    expect(readChannelDescriptor(dir, uid)).toEqual({
      ok: false,
      reason: "missing",
    });
  });

  it("ignores unknown fields and rejects invalid content", () => {
    const dir = artifactDir();
    const path = join(dir, CHANNEL_DESCRIPTOR_FILE);
    const write = (content: string | Buffer) => {
      rmSync(path, { force: true });
      writeFileSync(path, content, { mode: 0o600 });
    };
    write(JSON.stringify({ ...descriptor(dir), future: true }));
    expect(readChannelDescriptor(dir, uid)).toEqual({
      ok: true,
      descriptor: descriptor(dir),
    });
    for (const content of [
      "{not json",
      Buffer.from([0x7b, 0xff, 0x7d]),
      JSON.stringify({ ...descriptor(dir), schemaVersion: 2 }),
      JSON.stringify({ ...descriptor(dir), instanceId: "fedcba9876543210" }),
      JSON.stringify({ ...descriptor(dir), socketPath: "relative.sock" }),
      JSON.stringify({ ...descriptor(dir), pid: 0 }),
      JSON.stringify({ ...descriptor(dir), protocol: { min: 2, max: 1 } }),
      JSON.stringify({ ...descriptor(dir), childId: "../x" }),
    ]) {
      write(content);
      expect(readChannelDescriptor(dir, uid)).toEqual({
        ok: false,
        reason: "invalid",
      });
    }
  });

  it("rejects symlinks, broad modes, foreign owners, size, and non-files", () => {
    const dir = artifactDir();
    const path = join(dir, CHANNEL_DESCRIPTOR_FILE);
    const target = join(root, "target.json");
    writeFileSync(target, JSON.stringify(descriptor(dir)), { mode: 0o600 });
    symlinkSync(target, path);
    expect(readChannelDescriptor(dir, uid)).toEqual({
      ok: false,
      reason: "symlink",
    });

    rmSync(path);
    writeFileSync(path, JSON.stringify(descriptor(dir)), { mode: 0o600 });
    expect(readChannelDescriptor(dir, uid + 1)).toEqual({
      ok: false,
      reason: "wrong_owner",
    });
    chmodSync(path, 0o644);
    expect(readChannelDescriptor(dir, uid)).toEqual({
      ok: false,
      reason: "insecure_mode",
    });

    rmSync(path);
    writeFileSync(path, " ".repeat(4097), { mode: 0o600 });
    expect(readChannelDescriptor(dir, uid)).toEqual({
      ok: false,
      reason: "too_large",
    });

    rmSync(path);
    mkdirSync(path, { mode: 0o700 });
    expect(readChannelDescriptor(dir, uid)).toEqual({
      ok: false,
      reason: "not_file",
    });
  });

  it("reports unreadable files and non-directory parents as io_error", () => {
    const dir = artifactDir();
    const path = join(dir, CHANNEL_DESCRIPTOR_FILE);
    writeChannelDescriptor(dir, descriptor(dir));
    chmodSync(path, 0o000);
    // Root bypasses permission bits, so EACCES is only observable otherwise.
    if (uid !== 0) {
      expect(readChannelDescriptor(dir, uid)).toEqual({
        ok: false,
        reason: "io_error",
      });
    }
    const file = join(root, "plain-file");
    writeFileSync(file, "");
    expect(readChannelDescriptor(file, uid)).toEqual({
      ok: false,
      reason: "io_error",
    });
  });

  it("refuses to write an invalid descriptor", () => {
    const dir = artifactDir();
    expect(() =>
      writeChannelDescriptor(dir, { ...descriptor(dir), pid: -1 }),
    ).toThrow(/Invalid control channel descriptor/);
    expect(readdirSync(dir)).toEqual([]);
  });
});

describe.skipIf(!posix)("control channel key storage", () => {
  const key = Buffer.alloc(32, 9);

  function layout() {
    const artifactDir = join(root, "session", "artifacts", "deadbeef");
    mkdirSync(artifactDir, { recursive: true, mode: 0o700 });
    const keyDir = defaultChannelKeyDirectory(artifactDir);
    if (!keyDir.ok) throw new Error(keyDir.reason);
    return { artifactDir, keyDir: keyDir.dir };
  }

  it("derives a key directory only for the artifacts layout", () => {
    expect(defaultChannelKeyDirectory("/s/artifacts/child")).toEqual({
      ok: true,
      dir: "/s/.control-channel-keys",
    });
    for (const artifactDir of ["/s/other/child", "/artifacts", "/s/child"]) {
      expect(defaultChannelKeyDirectory(artifactDir)).toEqual({
        ok: false,
        reason: "unexpected_layout",
      });
    }
  });

  it("keeps the key directory beside the artifacts root", () => {
    const { artifactDir, keyDir } = layout();
    expect(keyDir).toBe(join(root, "session", ".control-channel-keys"));
    expect(channelKeyPath(keyDir, artifactDir)).toMatch(
      /\/\.control-channel-keys\/[a-f0-9]{32}\.key$/,
    );
    expect(channelKeyPath(keyDir, `${artifactDir}-2`)).not.toBe(
      channelKeyPath(keyDir, artifactDir),
    );
  });

  it("writes exclusively with private modes and reads it back", () => {
    const { artifactDir, keyDir } = layout();
    const path = writeChannelKey(keyDir, artifactDir, key, uid);

    expect(statSync(keyDir).mode & 0o777).toBe(0o700);
    expect(statSync(path).mode & 0o777).toBe(0o600);
    expect(readChannelKey(keyDir, artifactDir, uid)).toEqual({ ok: true, key });
    expect(() => writeChannelKey(keyDir, artifactDir, key, uid)).toThrow(
      /EEXIST/,
    );
    expect(removeChannelKey(keyDir, artifactDir, uid)).toEqual({
      removed: true,
    });
    expect(readChannelKey(keyDir, artifactDir, uid)).toEqual({
      ok: false,
      reason: "missing",
    });
    expect(removeChannelKey(keyDir, artifactDir, uid)).toEqual({
      removed: false,
      reason: "missing",
    });
  });

  it("removes only an owned regular key file in a private directory", () => {
    const { artifactDir, keyDir } = layout();
    const path = writeChannelKey(keyDir, artifactDir, key, uid);
    expect(removeChannelKey(keyDir, artifactDir, uid + 1)).toEqual({
      removed: false,
      reason: "insecure_directory",
    });
    chmodSync(keyDir, 0o755);
    expect(removeChannelKey(keyDir, artifactDir, uid)).toEqual({
      removed: false,
      reason: "insecure_directory",
    });
    chmodSync(keyDir, 0o700);
    rmSync(path);
    const target = join(root, "target.key");
    writeFileSync(target, key, { mode: 0o600 });
    symlinkSync(target, path);
    expect(removeChannelKey(keyDir, artifactDir, uid)).toEqual({
      removed: false,
      reason: "not_file",
    });
    expect(existsSync(target)).toBe(true);
    expect(removeChannelKey(join(root, "nope"), artifactDir, uid)).toEqual({
      removed: false,
      reason: "missing",
    });
  });

  it("reports unreadable key files and non-directory parents as io_error", () => {
    const { artifactDir, keyDir } = layout();
    const path = writeChannelKey(keyDir, artifactDir, key, uid);
    chmodSync(path, 0o000);
    if (uid !== 0) {
      expect(readChannelKey(keyDir, artifactDir, uid)).toEqual({
        ok: false,
        reason: "io_error",
      });
    }
    const file = join(root, "plain-file");
    writeFileSync(file, "");
    expect(readChannelKey(join(file, "keys"), artifactDir, uid)).toEqual({
      ok: false,
      reason: "io_error",
    });
    expect(removeChannelKey(join(file, "keys"), artifactDir, uid)).toEqual({
      removed: false,
      reason: "io_error",
    });
  });

  it("reports a missing directory and rejects bad key lengths", () => {
    const { artifactDir, keyDir } = layout();
    expect(readChannelKey(keyDir, artifactDir, uid)).toEqual({
      ok: false,
      reason: "missing",
    });
    expect(() =>
      writeChannelKey(keyDir, artifactDir, Buffer.alloc(31), uid),
    ).toThrow(/32 bytes/);
  });

  it("rejects an insecure or foreign key directory", () => {
    const { artifactDir, keyDir } = layout();
    writeChannelKey(keyDir, artifactDir, key, uid);
    expect(readChannelKey(keyDir, artifactDir, uid + 1)).toEqual({
      ok: false,
      reason: "insecure_directory",
    });
    chmodSync(keyDir, 0o755);
    expect(readChannelKey(keyDir, artifactDir, uid)).toEqual({
      ok: false,
      reason: "insecure_directory",
    });
    expect(() => writeChannelKey(keyDir, `${artifactDir}-2`, key, uid)).toThrow(
      /insecure_mode/,
    );
  });

  it("rejects symlinked, broad-mode, and wrongly sized key files", () => {
    const { artifactDir, keyDir } = layout();
    mkdirSync(keyDir, { mode: 0o700 });
    const path = channelKeyPath(keyDir, artifactDir);
    const target = join(root, "stolen.key");
    writeFileSync(target, key, { mode: 0o600 });
    symlinkSync(target, path);
    expect(readChannelKey(keyDir, artifactDir, uid)).toEqual({
      ok: false,
      reason: "symlink",
    });
    expect(() => writeChannelKey(keyDir, artifactDir, key, uid)).toThrow();

    const cases: [Buffer, number, string][] = [
      [key, 0o644, "insecure_mode"],
      [Buffer.alloc(31), 0o600, "invalid_size"],
      [Buffer.alloc(33), 0o600, "too_large"],
    ];
    for (const [content, mode, reason] of cases) {
      rmSync(path);
      writeFileSync(path, content, { mode: 0o600 });
      chmodSync(path, mode);
      expect(readChannelKey(keyDir, artifactDir, uid)).toEqual({
        ok: false,
        reason,
      });
    }
  });
});
