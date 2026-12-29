/**
 * Tests for mapping official local remote-workspace placeholders to WSL reads.
 *
 *   node --test test/remote-workspace-files.test.mjs
 */
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, posix } from "node:path";
import test from "node:test";
import { ExecHostError } from "@deepseek-ai/dsh-exec-host";
import { FsError } from "@deepseek-ai/dsh-fs";
import { WslRemoteWorkspaceFiles } from "../lib/exec-host-files.js";
import { listRegisteredWslWorkspaces, listRegisteredWslWorkspacesSync, mapRemoteWorkspaceLocalPath, mapRemoteWorkspaceLocalPathSync, RemoteWorkspaceFilesRouter, RemoteWorkspaceMarkerError } from "../lib/remote-workspace-files.js";

const SIGNAL = new AbortController().signal;

function fixture() {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), "dsh-remote-workspace-files-")));
  const store = join(root, "store");
  const id = "0123456789abcdef";
  const placeholder = join(store, id, "project");
  mkdirSync(join(placeholder, "src"), { recursive: true });
  writeFileSync(join(store, `${id}.json`), JSON.stringify({
    host: "wsl-ubuntu", cwd: "/home/u/project", directory: "project",
  }));
  return { root, store, id, placeholder };
}

const REMOTE_ROOT = "/home/u/project";
const REMOTE_DIRS = new Set(["/", "/home", "/home/u", REMOTE_ROOT, `${REMOTE_ROOT}/src`]);
const REMOTE_FILES = new Map([[`${REMOTE_ROOT}/src/app.ts`, "app"]]);
const REMOTE_LINKS = new Map([[`${REMOTE_ROOT}/src/link`, `${REMOTE_ROOT}/src/app.ts`]]);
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
  if (REMOTE_DIRS.has(path)) return stats("directory");
  const linked = REMOTE_LINKS.get(path);
  if (follow && linked !== undefined) path = linked;
  if (REMOTE_LINKS.has(path)) return stats("symlink", 3);
  if (REMOTE_FILES.has(path)) return stats("file", Buffer.byteLength(REMOTE_FILES.get(path) ?? ""));
  throw enoent(path);
}

/** @param {{ statError?: unknown, lstatError?: unknown, readTextError?: unknown, readBytesError?: unknown }} hooks */
function virtualFs(hooks) {
  return {
    /** @param {string} path */
    async realpath(path) {
      if (REMOTE_DIRS.has(path)) return path;
      if (REMOTE_LINKS.has(path)) return REMOTE_LINKS.get(path);
      if (REMOTE_FILES.has(path)) return path;
      throw enoent(path);
    },
    /** @param {string} path @param {{ bigint?: boolean }} [options] */
    async stat(path, options) {
      if (hooks.statError !== undefined && path === `${REMOTE_ROOT}/src/app.ts`) throw hooks.statError;
      assert.equal(options?.bigint, true, "fileOperation probes metadata with bigint stats");
      return infoOf(path, true);
    },
    /** @param {string} path */
    async lstat(path) {
      if (hooks.lstatError !== undefined) throw hooks.lstatError;
      return infoOf(path, false);
    },
    /** @param {string} path */
    async readFile(path) {
      if (hooks.readTextError !== undefined) throw hooks.readTextError;
      const text = REMOTE_FILES.get(path);
      if (text === undefined) throw enoent(path);
      return Buffer.from(text);
    },
    /** @param {string} path @param {string} flag */
    async open(path, flag) {
      if (hooks.readBytesError !== undefined) throw hooks.readBytesError;
      assert.equal(flag, "r");
      const text = REMOTE_FILES.get(path);
      if (text === undefined) throw enoent(path);
      const content = Buffer.from(text);
      let cursor = 0;
      let closed = false;
      return {
        async stat() { return infoOf(path, true); },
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
}

/**
 * @param {{ listDirError?: unknown, statError?: unknown, lstatError?: unknown, readTextError?: unknown, readBytesError?: unknown }} [hooks]
 */
function fakeRegistry(hooks = {}) {
  /** @type {Array<{ handle: string, args: any, options: any }>} */
  const calls = [];
  const fs = virtualFs(hooks);
  const files = {
    /** @param {string} path */
    async resolve(path) { return { targetKey: `k:${path}`, displayPath: path }; },
    /** @param {{ displayPath: string }} target */
    processPath(target) { return target.displayPath; },
    async listDir() {
      if (hooks.listDirError !== undefined) throw hooks.listDirError;
      return [{ name: "app.ts", type: "file", size: 3, target: { targetKey: "k", displayPath: "app.ts" } }];
    },
  };
  return {
    calls,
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
            files,
            fs,
            path: posix,
            platform: "linux",
            cwd: "/",
            limits: { maxMessageBytes: 64 * 1024 * 1024 },
            sandbox: { workspaceRoot: REMOTE_ROOT },
            signal: runOptions.signal,
            exec: async () => ({ exitCode: 0, signal: null, stdout: "", stderr: "", stdoutTruncated: false, stderrTruncated: false }),
          }));
        } catch (error) {
          if (error instanceof ExecHostError) throw error;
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
}

test("maps placeholder paths to their remote WSL paths and rejects invalid markers", async () => {
  const f = fixture();
  try {
    assert.deepEqual(await mapRemoteWorkspaceLocalPath(f.store, f.placeholder), {
      host: "wsl-ubuntu",
      cwd: "/home/u/project",
      directory: "project",
      localRoot: f.placeholder,
      relativePath: "",
      remotePath: "/home/u/project",
    });
    assert.deepEqual(await mapRemoteWorkspaceLocalPath(f.store, join(f.placeholder, "src", "app.ts")), {
      host: "wsl-ubuntu",
      cwd: "/home/u/project",
      directory: "project",
      localRoot: f.placeholder,
      relativePath: "src/app.ts",
      remotePath: "/home/u/project/src/app.ts",
    });
    assert.equal(await mapRemoteWorkspaceLocalPath(f.store, f.store), undefined);
    assert.equal(await mapRemoteWorkspaceLocalPath(f.store, f.root), undefined);
    assert.deepEqual(mapRemoteWorkspaceLocalPathSync(f.store, join(f.placeholder, "src", "app.ts")), await mapRemoteWorkspaceLocalPath(f.store, join(f.placeholder, "src", "app.ts")));
    assert.equal(mapRemoteWorkspaceLocalPathSync(f.store, f.root), undefined);

    writeFileSync(join(f.store, `${f.id}.json`), JSON.stringify({
      host: "wsl-ubuntu", cwd: "/mnt/c/project", directory: "project",
    }));
    await assert.rejects(() => mapRemoteWorkspaceLocalPath(f.store, f.placeholder),
      (error) => error instanceof RemoteWorkspaceMarkerError && error.code === "REMOTE_WORKSPACE_INVALID");

    writeFileSync(join(f.store, `${f.id}.json`), JSON.stringify({
      host: "wsl-ubuntu", cwd: "/home/u/project", directory: "other",
    }));
    await assert.rejects(() => mapRemoteWorkspaceLocalPath(f.store, f.placeholder),
      (error) => error instanceof RemoteWorkspaceMarkerError && error.code === "REMOTE_WORKSPACE_UNKNOWN");

    rmSync(join(f.store, `${f.id}.json`));
    await assert.rejects(() => mapRemoteWorkspaceLocalPath(f.store, f.placeholder),
      (error) => error instanceof RemoteWorkspaceMarkerError && error.code === "REMOTE_WORKSPACE_UNKNOWN");
  } finally {
    rmSync(f.root, { recursive: true, force: true });
  }
});

test("maps an existing path alias and missing descendants under it to the canonical placeholder", async () => {
  const f = fixture();
  const aliasStore = join(f.root, `alias-store-${process.pid}`);
  symlinkSync(f.store, aliasStore, process.platform === "win32" ? "junction" : "dir");
  try {
    const aliasPlaceholder = join(aliasStore, f.id, "project");
    const rootMapping = {
      host: "wsl-ubuntu",
      cwd: "/home/u/project",
      directory: "project",
      localRoot: f.placeholder,
      relativePath: "",
      remotePath: "/home/u/project",
    };
    assert.deepEqual(await mapRemoteWorkspaceLocalPath(f.store, aliasPlaceholder), rootMapping);
    assert.deepEqual(mapRemoteWorkspaceLocalPathSync(f.store, aliasPlaceholder), rootMapping);

    const missing = join(aliasPlaceholder, "missing", "nested.txt");
    const nestedMapping = {
      ...rootMapping,
      relativePath: "missing/nested.txt",
      remotePath: "/home/u/project/missing/nested.txt",
    };
    assert.deepEqual(await mapRemoteWorkspaceLocalPath(f.store, missing), nestedMapping);
    assert.deepEqual(mapRemoteWorkspaceLocalPathSync(f.store, missing), nestedMapping);
    assert.deepEqual(await mapRemoteWorkspaceLocalPath(aliasStore, missing), nestedMapping);
    assert.deepEqual(mapRemoteWorkspaceLocalPathSync(aliasStore, missing), nestedMapping);
  } finally {
    rmSync(aliasStore, { recursive: true, force: true });
    rmSync(f.root, { recursive: true, force: true });
  }
});

test("ancestor .git probes inside the store are not treated as broken placeholders", async () => {
  const f = fixture();
  try {
    const idDirectory = join(f.store, f.id);
    for (const probe of [join(idDirectory, ".git"), join(f.store, ".git"), idDirectory, join(idDirectory, "missing")]) {
      assert.equal(await mapRemoteWorkspaceLocalPath(f.store, probe), undefined, probe);
      assert.equal(mapRemoteWorkspaceLocalPathSync(f.store, probe), undefined, probe);
    }
  } finally {
    rmSync(f.root, { recursive: true, force: true });
  }
});

test("router sends placeholder file operations to the mapped WSL host and root", async () => {
  const f = fixture();
  try {
    const registry = fakeRegistry();
    const router = new RemoteWorkspaceFilesRouter(/** @type {any} */ (registry), f.store);
    const localFile = join(f.placeholder, "src", "app.ts");
    const listed = await router.listDirectory(join(f.placeholder, "src"), SIGNAL);
    assert.equal(listed?.location?.remotePath, "/home/u/project/src");
    assert.deepEqual(listed?.entries.map((entry) => entry.name), ["app.ts"]);
    const text = await router.readText(localFile, { maxBytes: 10, signal: SIGNAL });
    assert.equal(text?.kind, "text");
    assert.equal(text?.text, "app");
    assert.deepEqual(Array.from((await router.readBytes(localFile, { maxBytes: 10, signal: SIGNAL }))?.bytes ?? []), [97, 112, 112]);
    assert.equal((await router.statPath(localFile, SIGNAL))?.exists, true);
    assert.equal((await router.lstatPath(join(f.placeholder, "src", "link"), SIGNAL))?.type, "symlink");
    assert.equal(await router.listDirectory(f.root, SIGNAL), undefined);
    assert.ok(registry.calls.length > 0);
    for (const call of registry.calls) {
      assert.equal(call.handle, "wsl-ubuntu");
      assert.ok(call.options.sandbox === undefined || (call.options.sandbox.mode === "read-only" && call.options.sandbox.workspaceRoot === REMOTE_ROOT));
    }
  } finally {
    rmSync(f.root, { recursive: true, force: true });
  }
});

test("a missing remote file is FS_NOT_FOUND after an exec-host run fails remotely", async () => {
  const f = fixture();
  try {
    const remote = new ExecHostError("cannot list the remote directory", "EXEC_HOST_RUN_FAILED", {
      remote: { name: "FsError", message: "ENOENT: no such file or directory", code: "FS_NOT_FOUND" },
    });
    const registry = fakeRegistry({ listDirError: remote });
    const router = new RemoteWorkspaceFilesRouter(/** @type {any} */ (registry), f.store);
    await assert.rejects(
      () => router.listDirectory(join(f.placeholder, ".dsh", "skills"), SIGNAL),
      (error) => error instanceof FsError
        && error.code === "FS_NOT_FOUND"
        && error.cause === remote,
      "callers must see the remote filesystem code, not the transport wrapper",
    );
  } finally {
    rmSync(f.root, { recursive: true, force: true });
  }
});

test("every remote read failure is normalized to the peer filesystem dialect", async () => {
  const f = fixture();
  try {
    const local = join(f.placeholder, "src", "app.ts");
    /**
     * @param {Record<string, unknown>} hooks
     * @param {(router: RemoteWorkspaceFilesRouter) => Promise<unknown>} call
     * @returns {Promise<unknown>}
     */
    const rejected = async (hooks, call) => {
      const router = new RemoteWorkspaceFilesRouter(/** @type {any} */ (fakeRegistry(hooks)), f.store);
      /** @type {unknown} */
      let caught;
      try { await call(router); } catch (error) { caught = error; }
      return caught;
    };

    const permission = Object.assign(new Error("EACCES: permission denied"), { code: "EACCES" });
    const statFailure = await rejected({ statError: permission }, (router) => router.statPath(local, SIGNAL));
    assert.ok(statFailure instanceof FsError);
    assert.equal(statFailure.code, "FS_PERMISSION_DENIED");
    assert.match(statFailure.message, /permission denied/u);

    const sandbox = new ExecHostError("lstat denied", "EXEC_HOST_RUN_FAILED", {
      remote: { name: "SandboxError", message: "sandbox denied", code: "SANDBOX_DENIED" },
    });
    const lstatFailure = await rejected({ listDirError: sandbox }, (router) => router.listDirectory(join(f.placeholder, "src"), SIGNAL));
    assert.ok(lstatFailure instanceof FsError);
    assert.equal(lstatFailure.code, "FS_SANDBOX_DENIED");
    assert.equal(lstatFailure.message, "sandbox denied");

    const io = Object.assign(new Error("EIO: i/o failure"), { code: "EIO" });
    const textFailure = await rejected({ readTextError: io }, (router) => router.readText(local, { maxBytes: 10, signal: SIGNAL }));
    assert.ok(textFailure instanceof FsError);
    assert.equal(textFailure.code, "FS_IO_ERROR");
    assert.match(textFailure.message, /EIO: i\/o failure/u);

    const bytesFailure = await rejected({ readBytesError: io }, (router) => router.readBytes(local, { maxBytes: 10, signal: SIGNAL }));
    assert.ok(bytesFailure instanceof FsError);
    assert.equal(bytesFailure.code, "FS_IO_ERROR");
    assert.match(bytesFailure.message, /EIO: i\/o failure/u);

    const abortedFailure = await rejected({}, (router) => router.statPath(local, AbortSignal.abort()));
    assert.ok(abortedFailure instanceof FsError);
    assert.equal(abortedFailure.code, "FS_ABORTED");

    const direct = new WslRemoteWorkspaceFiles(/** @type {any} */ (fakeRegistry()), "wsl-ubuntu", "/home/u/project");
    await assert.rejects(() => direct.runCommand([], ".", { signal: SIGNAL }), RangeError);
    await assert.rejects(() => direct.runCommand(["rg", "bad\0arg"], ".", { signal: SIGNAL }), RangeError);
  } finally {
    rmSync(f.root, { recursive: true, force: true });
  }
});

test("listRegisteredWslWorkspaces and sync counterpart collect valid distro markers and skip stale or malformed entries", async () => {
  const f = fixture();
  try {
    // Valid external workspace (case-insensitive distro spelling).
    const extId = "1111111111111111";
    mkdirSync(join(f.store, extId, "opt-repo"), { recursive: true });
    writeFileSync(join(f.store, `${extId}.json`), JSON.stringify({ host: "wsl-Ubuntu", cwd: "/opt/repo", directory: "opt-repo" }));
    // Duplicate of /opt/repo should deduplicate cleanly.
    const dupId = "2222222222222222";
    mkdirSync(join(f.store, dupId, "opt-repo"), { recursive: true });
    writeFileSync(join(f.store, `${dupId}.json`), JSON.stringify({ host: "wsl-ubuntu", cwd: "/opt/repo/", directory: "opt-repo" }));
    // Missing placeholder dir is skipped.
    writeFileSync(join(f.store, "3333333333333333.json"), JSON.stringify({ host: "wsl-ubuntu", cwd: "/srv/gone", directory: "gone" }));
    // Other distro, non-WSL handle, root "/", and corrupt JSON are skipped.
    const debId = "4444444444444444";
    mkdirSync(join(f.store, debId, "deb"), { recursive: true });
    writeFileSync(join(f.store, `${debId}.json`), JSON.stringify({ host: "wsl-debian", cwd: "/opt/deb", directory: "deb" }));
    const sshId = "5555555555555555";
    mkdirSync(join(f.store, sshId, "ssh"), { recursive: true });
    writeFileSync(join(f.store, `${sshId}.json`), JSON.stringify({ host: "ssh-prod", cwd: "/opt/ssh", directory: "ssh" }));
    const rootId = "6666666666666666";
    mkdirSync(join(f.store, rootId, "slash"), { recursive: true });
    writeFileSync(join(f.store, `${rootId}.json`), JSON.stringify({ host: "wsl-ubuntu", cwd: "/", directory: "slash" }));
    writeFileSync(join(f.store, "7777777777777777.json"), "{bad json");

    const expected = ["/opt/repo", "/home/u/project"];
    assert.deepEqual(await listRegisteredWslWorkspaces(f.store, "ubuntu"), expected);
    assert.deepEqual(listRegisteredWslWorkspacesSync(f.store, "Ubuntu"), expected);
    assert.deepEqual(await listRegisteredWslWorkspaces(f.store, "debian"), ["/opt/deb"]);
    assert.deepEqual(await listRegisteredWslWorkspaces(join(f.root, "missing-store"), "ubuntu"), []);
    assert.deepEqual(listRegisteredWslWorkspacesSync(join(f.root, "missing-store"), "ubuntu"), []);
  } finally {
    rmSync(f.root, { recursive: true, force: true });
  }
});
