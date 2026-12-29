/**
 * Tests for the read-only WSL remote workspace file adapter.
 *
 *   node --test test/exec-host-files.test.mjs
 */
import assert from "node:assert/strict";
import { posix } from "node:path";
import test from "node:test";
import { ExecHostError } from "@deepseek-ai/dsh-exec-host";
import { resolveWslWorkspaceFilePath, WslRemoteWorkspaceFiles } from "../lib/exec-host-files.js";

const ROOT = "/home/u/project";
const SIGNAL = new AbortController().signal;
const DIRS = new Set(["/", "/home", "/home/u", ROOT, `${ROOT}/src`, `${ROOT}/dir`]);
const FILES = new Map([[`${ROOT}/readme.md`, "hello"], [`${ROOT}/big`, "x".repeat(99)]]);
const LINKS = new Map([[`${ROOT}/link`, `${ROOT}/readme.md`]]);

const enoent = (/** @type {string} */ path) => Object.assign(new Error(`ENOENT: no such file or directory, ${path}`), { code: "ENOENT" });

/** @param {"file" | "directory" | "symlink"} type @param {number} [size] */
function stats(type, size = 0) {
  return {
    dev: 1n,
    ino: 1n,
    size: BigInt(size),
    mtimeNs: 1n,
    ctimeNs: 1n,
    mode: type === "directory" ? 0o40755n : type === "symlink" ? 0o120777n : 0o100644n,
    isFile: () => type === "file",
    isDirectory: () => type === "directory",
    isSymbolicLink: () => type === "symlink",
  };
}

/** @param {string} path @param {boolean} follow */
function infoOf(path, follow) {
  if (DIRS.has(path)) return stats("directory");
  const linked = LINKS.get(path);
  if (follow && linked !== undefined) path = linked;
  if (LINKS.has(path)) return stats("symlink", 5);
  if (FILES.has(path)) return stats("file", Buffer.byteLength(FILES.get(path) ?? ""));
  throw enoent(path);
}

const virtualFs = {
  /** @param {string} path */
  async realpath(path) {
    if (DIRS.has(path)) return path;
    if (LINKS.has(path)) return LINKS.get(path);
    if (FILES.has(path)) return path;
    throw enoent(path);
  },
  /** @param {string} path @param {{ bigint?: boolean }} [options] */
  async stat(path, options) {
    assert.equal(options?.bigint, true, "fileOperation probes metadata with bigint stats");
    return infoOf(path, true);
  },
  /** @param {string} path */
  async lstat(path) {
    return infoOf(path, false);
  },
  /** @param {string} path */
  async readFile(path) {
    const text = FILES.get(path);
    if (text === undefined) throw enoent(path);
    return Buffer.from(text);
  },
  /** @param {string} path @param {string} flag */
  async open(path, flag) {
    assert.equal(flag, "r", "reads only open read-only handles");
    const text = FILES.get(path);
    if (text === undefined) throw enoent(path);
    const content = Buffer.from(text);
    let cursor = 0;
    let closed = false;
    return {
      async stat() {
        return infoOf(path, true);
      },
      /**
       * @param {Uint8Array} buffer @param {number} offset @param {number} length @param {number | null} position
       */
      async read(buffer, offset, length, position) {
        if (closed) throw new Error("handle closed");
        const start = position === null ? cursor : position;
        const slice = content.subarray(start, Math.min(start + length, content.length));
        buffer.set(slice, offset);
        cursor = start + slice.length;
        return { bytesRead: slice.length };
      },
      async close() { closed = true; },
    };
  },
};

/** The custom daemon-side `env.files` surface used by the listing and command runners. */
const fakeFiles = {
  /** @param {string} path */
  async resolve(path) { return { targetKey: `k:${path}`, displayPath: path }; },
  /** @param {{ displayPath: string }} target */
  processPath(target) { return target.displayPath; },
  /** @param {{ displayPath: string }} target */
  async stat(target) {
    try {
      const st = await virtualFs.stat(target.displayPath, { bigint: true });
      return {
        version: `${st.dev}:${st.ino}:${st.size}:${st.mtimeNs}`,
        type: st.isDirectory() ? "directory" : st.isFile() ? "file" : "other",
        size: Number(st.size),
        mode: Number(st.mode),
      };
    } catch (error) {
      if (/** @type {{ code?: unknown }} */ (error).code === "ENOENT") return undefined;
      throw error;
    }
  },
  async listDir() {
    return [
      { name: "src", type: "directory", target: { targetKey: "k", displayPath: "src" } },
      { name: "readme.md", type: "file", size: 12, target: { targetKey: "k", displayPath: "readme.md" } },
    ];
  },
  /** @param {string[]} argv @param {{ cwd?: string }} options */
  async exec(argv, options) { return { exitCode: 0, signal: null, stdout: `${options.cwd}|${argv.join(" ")}`, stderr: "", stdoutTruncated: false, stderrTruncated: false }; },
};

function fakeRegistry() {
  /** @type {Array<{ handle: string, args: any, options: any }>} */
  const calls = [];
  const execHosts = {
    /** @param {string} name */
    handle(name) { return name; },
    /**
     * @param {(...args: any[]) => Promise<unknown>} fn
     * @param {{ result: { parse: (value: unknown) => any } }} options
     */
    define(fn, options) {
      /**
       * @param {string} handle
       * @param {any} args
       * @param {any} runOptions
       */
      return async (handle, args, runOptions) => {
        calls.push({ handle, args, options: runOptions });
        try {
          return options.result.parse(await fn(args, {
            files: fakeFiles,
            fs: virtualFs,
            path: posix,
            platform: "linux",
            cwd: "/",
            limits: { maxMessageBytes: 64 * 1024 * 1024 },
            sandbox: { workspaceRoot: ROOT },
            signal: runOptions.signal,
            exec: fakeFiles.exec,
          }));
        } catch (error) {
          if (error instanceof Error) {
            const code = /** @type {{ code?: unknown }} */ (error).code;
            throw new ExecHostError(error.message, "EXEC_HOST_RUN_FAILED", {
              remote: { name: error.name, message: error.message, ...(typeof code === "string" ? { code } : {}) },
            });
          }
          throw error;
        }
      };
    },
  };
  return { execHosts, calls };
}

test("workspace-relative paths stay inside the WSL root and reject traversal", () => {
  assert.equal(resolveWslWorkspaceFilePath(ROOT, "src/app.ts"), "/home/u/project/src/app.ts");
  assert.equal(resolveWslWorkspaceFilePath(ROOT, "/home/u/project/src/../readme.md"), "/home/u/project/readme.md");
  assert.throws(() => resolveWslWorkspaceFilePath(ROOT, "../secret"), /escapes workspace/u);
  assert.throws(() => resolveWslWorkspaceFilePath(ROOT, "/home/u/other/file"), /escapes workspace/u);
  assert.throws(() => resolveWslWorkspaceFilePath(ROOT, "/home/u/project-other/file"), /escapes workspace/u);
  assert.throws(() => resolveWslWorkspaceFilePath(ROOT, "a\0b"), /NUL/u);
  assert.throws(() => resolveWslWorkspaceFilePath("/mnt/c/project", "a"), /WSL-native/u);
});

test("read-only adapter lists, stats, reads text and bytes with a read-only policy", async () => {
  const { execHosts, calls } = fakeRegistry();
  const files = new WslRemoteWorkspaceFiles(/** @type {any} */ (execHosts), "wsl-ubuntu", ROOT);
  const listed = await files.listDirectory("src", SIGNAL);
  assert.equal(listed.path, "/home/u/project/src");
  assert.deepEqual(listed.entries, [
    { name: "src", type: "directory" },
    { name: "readme.md", type: "file", size: 12 },
  ]);
  assert.equal((await files.statPath("missing", SIGNAL)).exists, false);
  assert.equal((await files.statPath("readme.md", SIGNAL)).type, "file");
  assert.equal((await files.lstatPath("link", SIGNAL)).type, "symlink");
  assert.equal((await files.lstatPath("missing", SIGNAL)).exists, false);
  assert.deepEqual(await files.readText("readme.md", { maxBytes: 10, signal: SIGNAL }), {
    kind: "text", path: "/home/u/project/readme.md", text: "hello",
  });
  assert.deepEqual(await files.readText("big", { maxBytes: 10, signal: SIGNAL }), {
    kind: "too-large", path: "/home/u/project/big", size: 99,
  });
  assert.deepEqual(await files.readText("missing", { maxBytes: 10, signal: SIGNAL }), {
    kind: "missing", path: "/home/u/project/missing",
  });
  assert.deepEqual(await files.readBytes("readme.md", { maxBytes: 10, signal: SIGNAL }), {
    path: "/home/u/project/readme.md", bytes: Uint8Array.from(Buffer.from("hello")),
  });
  assert.deepEqual(await files.runCommand(["rg", "--files"], "src", { signal: SIGNAL }), {
    exitCode: 0, signal: null, stdout: "/home/u/project/src|rg --files", stderr: "", stdoutTruncated: false, stderrTruncated: false,
  });
  assert.ok(calls.length > 0);
  for (const call of calls) {
    assert.equal(call.handle, "wsl-ubuntu");
    assert.ok(call.options.sandbox === undefined || call.options.sandbox.mode === "read-only", "no call carries a writable policy");
  }
  const beforeRefusal = calls.length;
  await assert.rejects(() => files.listDirectory("../escape", SIGNAL), /escapes workspace/u);
  await assert.rejects(() => files.readText("../escape", { maxBytes: 10, signal: SIGNAL }), /escapes workspace/u);
  assert.equal(calls.length, beforeRefusal, "a refused path never reaches the remote runner");
  assert.throws(() => new WslRemoteWorkspaceFiles(/** @type {any} */ (execHosts), "wsl-ubuntu", "/mnt/c/project"), /WSL-native/u);
});

test("readByteRange reads bounded byte windows without unbounded readBytes caps", async () => {
  const { execHosts, calls } = fakeRegistry();
  const files = new WslRemoteWorkspaceFiles(/** @type {any} */ (execHosts), "wsl-ubuntu", ROOT);
  const decode = (/** @type {{ bytes: Uint8Array }} */ r) => Buffer.from(r.bytes).toString("utf8");

  assert.equal(decode(await files.readByteRange("readme.md", { offset: 1, length: 3, signal: SIGNAL })), "ell");
  assert.equal(decode(await files.readByteRange("readme.md", { offset: 4, length: 100, signal: SIGNAL })), "o");
  assert.equal(decode(await files.readByteRange("readme.md", { offset: 5, length: 10, signal: SIGNAL })), "");
  assert.equal(decode(await files.readByteRange("readme.md", { offset: 50, length: 10, signal: SIGNAL })), "");
  assert.equal(decode(await files.readByteRange("readme.md", { offset: 0, length: 0, signal: SIGNAL })), "");
  await assert.rejects(() => files.readByteRange("missing", { offset: 0, length: 10, signal: SIGNAL }), (/** @type {any} */ error) => error.code === "FS_NOT_FOUND");
  await assert.rejects(() => files.readByteRange("dir", { offset: 0, length: 10, signal: SIGNAL }), (/** @type {any} */ error) => error.code === "FS_NOT_REGULAR_FILE");
  await assert.rejects(() => files.readByteRange("../outside", { offset: 0, length: 10, signal: SIGNAL }), /escapes workspace/u);
  assert.ok(calls.length > 0);
  for (const call of calls) {
    assert.equal(call.handle, "wsl-ubuntu");
    assert.ok(call.options.sandbox === undefined || call.options.sandbox.mode === "read-only");
  }
});

test("watchFingerprint returns a compact single-RPC fingerprint for files, dirs and missing paths", async () => {
  const dir = `${ROOT}/src`;
  let childVersion = "v1";
  let childSize = 12;
  let childSymlink = false;
  /** @type {Array<{ handle: string, args: any, options: any }>} */
  const calls = [];
  const execHosts = {
    /** @param {string} name */
    handle(name) { return name; },
    /**
     * @param {(...args: any[]) => Promise<unknown>} fn
     * @param {{ result: { parse: (value: unknown) => any } }} options
     */
    define(fn, options) {
      /** @param {string} handle @param {any} args @param {any} runOptions */
      return async (handle, args, runOptions) => {
        calls.push({ handle, args, options: runOptions });
        try {
          return options.result.parse(await fn(args, {
            files: {
              /** @param {string} path */
              async resolve(path) { return { targetKey: `k:${path}`, displayPath: path }; },
              /** @param {{ displayPath: string }} target */
              processPath(target) {
                if (target.displayPath === `${ROOT}/escape`) return "/etc/passwd";
                return target.displayPath;
              },
              /** @param {{ displayPath: string }} target */
              async stat(target) {
                if (target.displayPath === `${ROOT}/missing`) return undefined;
                if (target.displayPath === dir) return { version: "dir-v1", type: "directory", size: 4096, mode: 0o40755 };
                if (target.displayPath === `${ROOT}/readme.md`) return { version: childVersion, type: "file", size: childSize, mode: 0o100644 };
                return undefined;
              },
              async listDir() {
                return [
                  { name: "a.ts", type: "file", size: childSize, version: childVersion, target: { targetKey: "k", displayPath: "a.ts" } },
                ];
              },
            },
            fs: {
              /** @param {string} path */
              async realpath(path) { return path; },
              /** @param {string} path */
              async lstat(path) {
                return { isSymbolicLink: () => childSymlink && path.endsWith("/a.ts") };
              },
            },
            path: posix,
            platform: "linux",
            cwd: "/",
            limits: { maxMessageBytes: 64 * 1024 * 1024 },
            sandbox: { workspaceRoot: ROOT },
            signal: runOptions.signal,
          }));
        } catch (error) {
          if (error instanceof Error) {
            const code = /** @type {{ code?: unknown }} */ (error).code;
            throw new ExecHostError(error.message, "EXEC_HOST_RUN_FAILED", {
              remote: { name: error.name, message: error.message, ...(typeof code === "string" ? { code } : {}) },
            });
          }
          throw error;
        }
      };
    },
  };

  const files = new WslRemoteWorkspaceFiles(/** @type {any} */ (execHosts), "wsl-ubuntu", ROOT);
  const fileSnap1 = await files.watchFingerprint("readme.md", SIGNAL);
  assert.equal(calls.length, 1, "file watchFingerprint uses one RPC");
  assert.equal(fileSnap1.exists, true);
  assert.equal(fileSnap1.type, "file");
  assert.equal(calls[0]?.options.sandbox.mode, "read-only");

  childVersion = "v2";
  const fileSnap2 = await files.watchFingerprint("readme.md", SIGNAL);
  assert.notEqual(fileSnap2.fingerprint, fileSnap1.fingerprint);

  const dirSnap1 = await files.watchFingerprint("src", SIGNAL);
  assert.equal(dirSnap1.exists, true);
  assert.equal(dirSnap1.type, "directory");
  assert.equal(calls.length, 3, "dir watchFingerprint uses one RPC");

  childVersion = "v3";
  const dirSnap2 = await files.watchFingerprint("src", SIGNAL);
  assert.notEqual(dirSnap2.fingerprint, dirSnap1.fingerprint, "child version edit moves dir fingerprint");

  childSize = 99;
  const dirSnap3 = await files.watchFingerprint("src", SIGNAL);
  assert.notEqual(dirSnap3.fingerprint, dirSnap2.fingerprint, "child size edit moves dir fingerprint");

  childSymlink = true;
  const dirSnap4 = await files.watchFingerprint("src", SIGNAL);
  assert.notEqual(dirSnap4.fingerprint, dirSnap3.fingerprint, "child symlink flag moves dir fingerprint");

  const missing = await files.watchFingerprint("missing", SIGNAL);
  assert.deepEqual(missing, { path: `${ROOT}/missing`, exists: false, fingerprint: `missing:${ROOT}/missing` });

  await assert.rejects(() => files.watchFingerprint("../outside", SIGNAL), /escapes workspace/u);
  await assert.rejects(
    () => files.watchFingerprint("escape", SIGNAL),
    (/** @type {any} */ error) => error.code === "FS_IO_ERROR",
  );
  for (const call of calls) {
    assert.equal(call.options.sandbox.mode, "read-only");
  }
});
