/**
 * Tests for mapping official local remote-workspace placeholders to WSL reads.
 *
 *   node --test test/remote-workspace-files.test.mjs
 */
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { ExecHostError } from "@deepseek-ai/dsh-exec-host";
import { FsCodedError } from "../lib/fsio-text.js";
import { mapRemoteWorkspaceLocalPath, mapRemoteWorkspaceLocalPathSync, RemoteWorkspaceFilesRouter, RemoteWorkspaceMarkerError } from "../lib/remote-workspace-files.js";

const SIGNAL = new AbortController().signal;

function fixture() {
  const root = mkdtempSync(join(tmpdir(), "dsh-remote-workspace-files-"));
  const store = join(root, "store");
  const id = "0123456789abcdef";
  const placeholder = join(store, id, "project");
  mkdirSync(join(placeholder, "src"), { recursive: true });
  writeFileSync(join(store, `${id}.json`), JSON.stringify({
    host: "wsl-ubuntu", cwd: "/home/u/project", directory: "project",
  }));
  return { root, store, id, placeholder };
}

/**
 * @param {{ listDirError?: unknown }} [hooks]
 */
function fakeRegistry(hooks = {}) {
  /** @type {Array<{ handle: string, args: any, options: any }>} */
  const calls = [];
  const files = {
    /** @param {string} path */
    async resolve(path) { return { targetKey: path, displayPath: path }; },
    /** @param {{ displayPath: string }} target */
    processPath(target) { return target.displayPath; },
    async listDir() {
      if (hooks.listDirError !== undefined) throw hooks.listDirError;
      return [{ name: "app.ts", type: "file", size: 3, target: { targetKey: "k", displayPath: "app.ts" } }];
    },
    async stat() { return { version: "v1", type: "file", size: 3 }; },
    /** @param {string} path */
    async lstat(path) { return { version: "v1", type: path.endsWith("link") ? "symlink" : "file", size: 3 }; },
    async readText() { return "app"; },
    async readBytes() { return Uint8Array.from([97, 112, 112]); },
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
        return options.result.parse(await fn(args, { files, signal: runOptions.signal }));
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
      relativePath: "",
      remotePath: "/home/u/project",
    });
    assert.deepEqual(await mapRemoteWorkspaceLocalPath(f.store, join(f.placeholder, "src", "app.ts")), {
      host: "wsl-ubuntu",
      cwd: "/home/u/project",
      directory: "project",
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

test("reads placeholders from the legacy plugin store as a fallback", async () => {
  const root = mkdtempSync(join(tmpdir(), "dsh-remote-workspace-legacy-"));
  const previous = process.env.DSH_HOME;
  process.env.DSH_HOME = root;
  try {
    const id = "1111111111111111";
    const legacyStore = join(root, "remote-workspaces");
    const placeholder = join(legacyStore, id, "project");
    mkdirSync(placeholder, { recursive: true });
    writeFileSync(join(legacyStore, `${id}.json`), JSON.stringify({
      host: "wsl-ubuntu", cwd: "/home/u/legacy", directory: "project",
    }));
    const configuredStore = join(root, "data", "client-ui-exec-host", "workspaces");
    const expected = {
      host: "wsl-ubuntu",
      cwd: "/home/u/legacy",
      directory: "project",
      relativePath: "",
      remotePath: "/home/u/legacy",
    };
    assert.deepEqual(await mapRemoteWorkspaceLocalPath(configuredStore, placeholder), expected);
    assert.deepEqual(mapRemoteWorkspaceLocalPathSync(configuredStore, placeholder), expected);
  } finally {
    if (previous === undefined) delete process.env.DSH_HOME;
    else process.env.DSH_HOME = previous;
    rmSync(root, { recursive: true, force: true });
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
    assert.equal(registry.calls.length, 5);
    for (const call of registry.calls) {
      assert.equal(call.handle, "wsl-ubuntu");
      assert.deepEqual(call.options.sandbox, { mode: "read-only", workspaceRoot: "/home/u/project" });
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
      (error) => error instanceof FsCodedError
        && error.code === "FS_NOT_FOUND"
        && error.cause === remote,
      "callers must see the remote filesystem code, not the transport wrapper",
    );
  } finally {
    rmSync(f.root, { recursive: true, force: true });
  }
});
