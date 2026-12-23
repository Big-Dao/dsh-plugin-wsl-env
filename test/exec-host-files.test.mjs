/**
 * Tests for the read-only WSL remote workspace file adapter.
 *
 *   node --test test/exec-host-files.test.mjs
 */
import assert from "node:assert/strict";
import { posix } from "node:path";
import test from "node:test";
import { resolveWslWorkspaceFilePath, WslRemoteWorkspaceFiles } from "../lib/exec-host-files.js";

const ROOT = "/home/u/project";
const SIGNAL = new AbortController().signal;

function fakeRegistry() {
  /** @type {Array<{ handle: string, args: any, options: any }>} */
  const calls = [];
  const files = {
    /** @param {string} path */
    async resolve(path) { return { targetKey: `k:${path}`, displayPath: path }; },
    /** @param {{ displayPath: string }} target */
    processPath(target) { return target.displayPath; },
    async listDir() {
      return [
        { name: "src", type: "directory", target: { targetKey: "k", displayPath: "src" } },
        { name: "readme.md", type: "file", size: 12, target: { targetKey: "k", displayPath: "readme.md" } },
      ];
    },
    /** @param {{ displayPath: string }} target */
    async stat(target) {
      if (target.displayPath.endsWith("missing")) return undefined;
      return { version: "v1", type: target.displayPath.endsWith("dir") ? "directory" : "file", size: target.displayPath.endsWith("big") ? 99 : 5 };
    },
    /** @param {string} path */
    async lstat(path) {
      if (path.endsWith("missing")) return undefined;
      return { version: "v1", type: path.endsWith("link") ? "symlink" : "file", size: 5 };
    },
    async readText() { return "hello"; },
    /** The bounded read the adapter must use: "hello" fits any cap these tests set. */
    async readBytes() { return Uint8Array.from(Buffer.from("hello")); },
    /** @param {string[]} argv @param {{ cwd?: string }} options */
    async exec(argv, options) { return { exitCode: 0, signal: null, stdout: `${options.cwd}|${argv.join(" ")}`, stderr: "", stdoutTruncated: false, stderrTruncated: false }; },
  };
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
        const fs = {
          /** @param {string} p */
          async realpath(p) { return p; },
          /** @param {string} p */
          async lstat(p) { return { isSymbolicLink: () => String(p).endsWith("link") }; },
          /** @param {string} p @param {string} flag */
          async open(p, flag) {
            assert.equal(flag, "r", "range reads only open read-only handles");
            const content = Buffer.from("hello");
            let closed = false;
            return {
              /**
               * @param {Uint8Array} buffer @param {number} offset @param {number} length @param {number} position
               */
              async read(buffer, offset, length, position) {
                if (closed) throw new Error("handle closed");
                const slice = content.subarray(position, Math.min(position + length, content.length));
                buffer.set(slice, offset);
                return { bytesRead: slice.length, buffer };
              },
              async close() { closed = true; },
            };
          },
        };
        return options.result.parse(await fn(args, { files, exec: files.exec, fs, path: { join: posix.join }, signal: runOptions.signal }));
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
  assert.equal(calls.length, 10);
  for (const call of calls) {
    assert.equal(call.handle, "wsl-ubuntu");
    assert.deepEqual(call.options.sandbox, { mode: "read-only", workspaceRoot: ROOT });
    assert.equal(call.options.signal, SIGNAL);
  }
  await assert.rejects(() => files.listDirectory("../escape", SIGNAL), /escapes workspace/u);
  assert.equal(calls.length, 10, "a refused path never reaches the remote runner");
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
  assert.equal(calls.length, 7);
  for (const call of calls) {
    assert.equal(call.handle, "wsl-ubuntu");
    assert.deepEqual(call.options.sandbox, { mode: "read-only", workspaceRoot: ROOT });
    assert.equal(call.options.signal, SIGNAL);
    assert.equal(call.args.root, ROOT);
  }
});
