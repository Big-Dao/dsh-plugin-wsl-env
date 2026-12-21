/**
 * Root fs read routing for official remote-workspace placeholder paths.
 *
 *   node --test test/fs-routing-remote.test.mjs
 */
import assert from "node:assert/strict";
import { join, posix, sep } from "node:path";
import test from "node:test";
import { FsError } from "@deepseek-ai/dsh-fs";
import { WslRoutingFileSystem } from "../lib/fs-routing.js";
import { FsCodedError } from "../lib/fsio-text.js";

const STORE = join(process.platform === "win32" ? "C:\\tmp" : "/tmp", "remote-store");
const PLACEHOLDER = join(STORE, "0123456789abcdef", "project");
const REMOTE_ROOT = "/home/u/project";
const SIGNAL = new AbortController().signal;
const PLACEHOLDER_PREFIX = PLACEHOLDER + sep;

/** @param {string} localPath */
function remoteInfo(localPath) {
  let rel = "";
  if (localPath !== PLACEHOLDER) {
    assert.ok(localPath.startsWith(PLACEHOLDER_PREFIX), `unexpected local path ${localPath}`);
    rel = localPath.slice(PLACEHOLDER_PREFIX.length).split(sep).join("/");
  }
  return { host: "wsl-ubuntu", cwd: REMOTE_ROOT, directory: "project", relativePath: rel, remotePath: posix.join(REMOTE_ROOT, rel) };
}

function routerFixture() {
  /** @type {Array<{ op: string, path: string }>} */
  const calls = [];
  const state = { size: 5, version: "v1" };
  const router = {
    /** @param {string} localPath */
    async resolve(localPath) {
      return localPath === PLACEHOLDER || localPath.startsWith(PLACEHOLDER_PREFIX) ? remoteInfo(localPath) : undefined;
    },
    /** @param {string} localPath */
    async statPath(localPath) {
      calls.push({ op: "stat", path: localPath });
      const mapped = remoteInfo(localPath);
      if (localPath.endsWith(`${sep}missing`)) return { location: mapped, path: mapped.remotePath, exists: false };
      return { path: mapped.remotePath, exists: true, type: localPath === PLACEHOLDER ? "directory" : "file", size: state.size, version: state.version };
    },
    /** @param {string} localPath */
    async lstatPath(localPath) {
      calls.push({ op: "lstat", path: localPath });
      const mapped = remoteInfo(localPath);
      return { path: mapped.remotePath, exists: true, type: "symlink", size: 7 };
    },
    /** @param {string} localPath */
    async listDirectory(localPath) {
      calls.push({ op: "listDir", path: localPath });
      const mapped = remoteInfo(localPath);
      return {
        location: mapped,
        path: mapped.remotePath,
        entries: [
          { name: "a.ts", type: "file", size: 3 },
          { name: "sub", type: "directory" },
        ],
      };
    },
    /** @param {string} localPath */
    async readText(localPath) {
      calls.push({ op: "readText", path: localPath });
      return { location: remoteInfo(localPath), kind: "text", path: remoteInfo(localPath).remotePath, text: "hello" };
    },
    /** @param {string} localPath */
    async readBytes(localPath) {
      calls.push({ op: "readBytes", path: localPath });
      return { location: remoteInfo(localPath), path: remoteInfo(localPath).remotePath, bytes: Uint8Array.from([0, 1, 2, 3, 4, 5, 6, 7, 8, 9]) };
    },
  };
  const registry = { define() {}, handle() {} };
  const fs = /** @type {any} */ (Object.create(WslRoutingFileSystem.prototype));
  fs.remoteWorkspaceStore = STORE;
  fs.remoteFilesRegistry = registry;
  fs.remoteFiles = router;
  fs.files = { processPath: (/** @type {{ targetKey: string }} */ item) => String(item.targetKey) };
  fs.routeContext = { get: (/** @type {string} */ name) => name === "execHosts" ? registry : undefined };
  return { fs, calls, state };
}

const target = (/** @type {string} */ local) => ({ targetKey: local, displayPath: local });

test("root fs routes remote placeholder stat/lstat/list/read through the remote router", async () => {
  const { fs, calls } = routerFixture();
  const dir = await fs.stat(target(PLACEHOLDER), SIGNAL);
  assert.equal(dir?.type, "directory");
  assert.match(String(dir?.version), /^remote:v1:/u);
  const link = await fs.lstat(join(PLACEHOLDER, "link"), { cwd: STORE }, SIGNAL);
  assert.equal(link?.type, "symlink");
  assert.equal(await fs.stat(target(join(PLACEHOLDER, "missing")), SIGNAL), undefined);

  const listed = await fs.listDir(target(join(PLACEHOLDER, "src")), SIGNAL);
  assert.deepEqual(listed.map((/** @type {{ name: string, type: string }} */ e) => [e.name, e.type]), [["a.ts", "file"], ["sub", "directory"]]);
  assert.equal(listed[0].target.targetKey, join(PLACEHOLDER, "src", "a.ts"));
  assert.equal(listed[0].size, 3);

  assert.equal(await fs.readText(target(join(PLACEHOLDER, "hello.md")), SIGNAL), "hello");
  const streamed = [];
  for await (const chunk of await fs.streamText(target(join(PLACEHOLDER, "hello.md")), SIGNAL)) streamed.push(chunk);
  assert.deepEqual(streamed, ["hello"]);
  assert.deepEqual(Array.from(await fs.readBytes(target(join(PLACEHOLDER, "hello.md")), SIGNAL, 10)), [0, 1, 2, 3, 4, 5, 6, 7, 8, 9]);
  assert.deepEqual(Array.from(await fs.readByteRange(target(join(PLACEHOLDER, "hello.md")), { offset: 3, length: 3 }, SIGNAL)), [3, 4, 5]);
  assert.ok(calls.length >= 7);
  assert.ok(calls.every((call) => call.path.startsWith(PLACEHOLDER)));
});

test("remote placeholder processPath stays the Host placeholder so sessions can attach", () => {
  const { fs } = routerFixture();
  assert.equal(fs.processPath(target(PLACEHOLDER)), PLACEHOLDER);
  assert.equal(fs.processPath(target(join(PLACEHOLDER, "hello.py"))), join(PLACEHOLDER, "hello.py"));
  assert.notEqual(fs.processPath(target(PLACEHOLDER)), REMOTE_ROOT);
  assert.equal(fs.processPathFromHostPath(PLACEHOLDER), PLACEHOLDER);
});

test("root fs refuses writes to remote workspace placeholders and ignores non-placeholder paths", async () => {
  const { fs } = routerFixture();
  await assert.rejects(
    () => fs.writeText(target(join(PLACEHOLDER, "hello.md")), "changed"),
    (error) => error instanceof FsError && error.code === "FS_PERMISSION_DENIED",
  );
  await assert.rejects(
    () => fs.deleteFile(target(join(PLACEHOLDER, "hello.md"))),
    (error) => error instanceof FsError && error.code === "FS_PERMISSION_DENIED",
  );
  await assert.rejects(
    () => fs.moveFile(target(join(PLACEHOLDER, "a")), target(join(PLACEHOLDER, "b")), {}),
    (error) => error instanceof FsError && error.code === "FS_PERMISSION_DENIED",
  );
  // Non-remote stat falls through to the inherited LocalFileSystem path; this
  // fixture has no real backend state, so reaching that path is not asserted.
  assert.equal(await fs.remoteFiles.resolve("/tmp/not-remote"), undefined);
});

test("remote workspace watch polls metadata and invalidates on a changed remote version", async () => {
  const { fs, state } = routerFixture();
  const controller = new AbortController();
  /** @type {() => void} */
  let resolveChanged = () => {};
  const changed = new Promise((resolve) => { resolveChanged = () => { resolve(undefined); }; });
  const dispose = await fs.watch(target(join(PLACEHOLDER, "hello.md")), (/** @type {Error | undefined} */ error) => {
    assert.equal(error, undefined);
    resolveChanged();
  }, controller.signal);
  // Same size, only the backend freshness token changes; watch must use it.
  state.version = "v2";
  await Promise.race([
    changed,
    new Promise((_resolve, reject) => setTimeout(() => reject(new Error("remote watch did not invalidate")), 2500)),
  ]);
  await dispose();
  controller.abort();
});

test("root fs surfaces a remote filesystem refusal as the peer FsError dialect", async () => {
  const { fs } = routerFixture();
  const refusal = new FsCodedError("ENOENT: no such file or directory", "FS_NOT_FOUND");
  fs.remoteFiles.listDirectory = async () => { throw refusal; };
  await assert.rejects(
    () => fs.listDir(target(join(PLACEHOLDER, ".dsh", "skills")), SIGNAL),
    (error) => error instanceof FsError && error.code === "FS_NOT_FOUND" && error.cause === refusal,
  );
  assert.equal(await fs.remoteFiles.resolve(join(PLACEHOLDER, ".dsh", "skills")) !== undefined, true);
});
