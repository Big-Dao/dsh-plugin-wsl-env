/**
 * Root fs read routing for official remote-workspace placeholder paths.
 *
 *   node --test test/fs-routing-remote.test.mjs
 */
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { getEventListeners } from "node:events";
import { chmodSync, mkdtempSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, posix, sep } from "node:path";
import test from "node:test";
import { FsError } from "@deepseek-ai/dsh-fs";
import { WslRoutingFileSystem } from "../lib/fs-routing.js";
import { FsCodedError } from "../lib/fsio-text.js";
import { resetDenyReadsCache } from "../lib/deny-reads.js";
import { resetWslLspConfinementCache } from "../lib/lsp-confinement.js";
import { WslRemoteWatchPool } from "../lib/remote-watch.js";
import { RemoteWorkspaceMarkerError } from "../lib/remote-workspace-files.js";

const STORE = join(process.platform === "win32" ? "C:\\tmp" : "/tmp", "remote-store");
const PLACEHOLDER = join(STORE, "0123456789abcdef", "project");
const REMOTE_ROOT = "/home/u/project";
const SIGNAL = new AbortController().signal;
const PLACEHOLDER_PREFIX = PLACEHOLDER + sep;
const LARGE_BYTES = Uint8Array.from({ length: 2 * 1024 * 1024 }, (_, index) => index % 256);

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
  /** @type {Array<{ op: string, path: string, offset?: number, length?: number }>} */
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
    /** @param {string} localPath @param {{ offset: number, length: number, signal?: AbortSignal }} range */
    async readByteRange(localPath, range) {
      if (localPath !== PLACEHOLDER && !localPath.startsWith(PLACEHOLDER_PREFIX)) return undefined;
      calls.push({ op: "readByteRange", path: localPath, offset: range.offset, length: range.length });
      const start = Math.min(range.offset, LARGE_BYTES.length);
      const end = Math.min(range.offset + range.length, LARGE_BYTES.length);
      return { location: remoteInfo(localPath), path: remoteInfo(localPath).remotePath, bytes: LARGE_BYTES.slice(start, Math.max(start, end)) };
    },
  };
  const registry = { define() {}, handle() {} };
  const fs = /** @type {any} */ (Object.create(WslRoutingFileSystem.prototype));
  fs.remoteWorkspaceStore = STORE;
  fs.remoteFilesRegistry = registry;
  fs.remoteFiles = router;
  fs.files = { processPath: (/** @type {{ targetKey: string }} */ item) => String(item.targetKey) };
  fs.routeContext = { get: (/** @type {string} */ name) => name === "execHosts" ? registry : undefined };
  return { fs, calls, state, router };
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
  assert.equal(String(listed[0].version), `remote:file:3:${posix.join(REMOTE_ROOT, "src", "a.ts")}`, "the remote version path is POSIX on every host platform");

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
    () => fs.writeText(target(join(PLACEHOLDER, "hello.md")), "changed", { createMode: 0o644 }),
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

test("root fs readByteRange reads true remote windows without failing FS_TOO_LARGE on huge files", async () => {
  const { fs, calls, router } = routerFixture();
  const file = target(join(PLACEHOLDER, "huge.bin"));
  // Reading 10 bytes at the start of a 2 MiB+ file must never ask for the whole prefix cap.
  assert.deepEqual(Array.from(await fs.readByteRange(file, { offset: 0, length: 10 }, SIGNAL)), [0, 1, 2, 3, 4, 5, 6, 7, 8, 9]);
  const deepOffset = 1_500_000;
  const expected = Array.from(LARGE_BYTES.subarray(deepOffset, deepOffset + 7));
  assert.deepEqual(Array.from(await fs.readByteRange(file, { offset: deepOffset, length: 7 }, SIGNAL)), expected);
  assert.deepEqual(Array.from(await fs.readByteRange(file, { offset: LARGE_BYTES.length - 2, length: 50 }, SIGNAL)), [254, 255]);
  assert.deepEqual(Array.from(await fs.readByteRange(file, { offset: LARGE_BYTES.length + 100, length: 10 }, SIGNAL)), []);
  assert.deepEqual(Array.from(await fs.readByteRange(file, { offset: 10, length: 0 }, SIGNAL)), []);
  const rangeCalls = calls.filter((call) => call.op === "readByteRange");
  assert.equal(rangeCalls.length, 5);
  assert.deepEqual(rangeCalls[1] && { offset: rangeCalls[1].offset, length: rangeCalls[1].length }, { offset: deepOffset, length: 7 });
  assert.ok(rangeCalls.every((call) => !("maxBytes" in call)));

  // Non-placeholder paths still fall through to the inherited host backend.
  assert.equal(await router.readByteRange("/tmp/not-remote", { offset: 0, length: 10, signal: SIGNAL }), undefined);
});

test("root fs maps broken or cross-realm placeholder marker errors to FS_IO_ERROR on every file surface", async () => {
  const file = target(join(PLACEHOLDER, "hello.md"));
  const broken = () => new RemoteWorkspaceMarkerError("remote workspace marker 0123456789abcdef.json is missing", "REMOTE_WORKSPACE_UNKNOWN");
  const crossRealm = () => Object.assign(new Error("cross-realm invalid marker"), { name: "RemoteWorkspaceMarkerError", code: "REMOTE_WORKSPACE_INVALID" });

  for (const makeError of [broken, crossRealm]) {
    const { fs, router } = routerFixture();
    router.statPath = async () => { throw makeError(); };
    router.lstatPath = async () => { throw makeError(); };
    router.readText = async () => { throw makeError(); };
    router.readBytes = async () => { throw makeError(); };
    router.readByteRange = async () => { throw makeError(); };
    router.listDirectory = async () => { throw makeError(); };

    const checks = [
      () => fs.stat(file, SIGNAL),
      () => fs.lstat(file.displayPath, { cwd: STORE }, SIGNAL),
      () => fs.readText(file, SIGNAL),
      () => fs.readBytes(file, SIGNAL, 10),
      () => fs.readByteRange(file, { offset: 0, length: 10 }, SIGNAL),
      () => fs.listDir(file, SIGNAL),
    ];
    for (const check of checks) {
      await assert.rejects(check, (/** @type {any} */ error) => error instanceof FsError && error.code === "FS_IO_ERROR" && error.cause !== undefined);
    }
    // streamText consumes an async iterable: errors raised both before returning
    // the iterable and inside iteration must surface as FS_IO_ERROR.
    await assert.rejects(async () => {
      for await (const _chunk of await fs.streamText(file, SIGNAL)) { /* consume */ }
    }, (/** @type {any} */ error) => error instanceof FsError && error.code === "FS_IO_ERROR");
    router.resolve = async () => { throw makeError(); };
    await assert.rejects(async () => {
      const stream = await fs.streamText(file, SIGNAL);
      for await (const _chunk of stream) { /* consume */ }
    }, (/** @type {any} */ error) => error instanceof FsError && error.code === "FS_IO_ERROR");
    await assert.rejects(
      () => fs.writeText(file, "x", { createMode: 0o644 }),
      (/** @type {any} */ error) => error instanceof FsError && error.code === "FS_IO_ERROR",
    );
  }
});

test("root fs streamText maps async daemon failures to FS_IO_ERROR and preserves specific FsCodedError codes", async () => {
  const file = target(join(PLACEHOLDER, "hello.md"));
  const daemonDown = routerFixture();
  daemonDown.router.readText = async () => { throw new Error("exec-host connection closed"); };
  await assert.rejects(async () => {
    const stream = await daemonDown.fs.streamText(file, SIGNAL);
    for await (const _chunk of stream) { /* consume */ }
  }, (/** @type {any} */ error) => error instanceof FsError && error.code === "FS_IO_ERROR" && /exec-host connection closed/u.test(error.message));

  const specific = routerFixture();
  const refusal = new FsCodedError("binary file", "FS_NOT_TEXT");
  specific.router.readText = async () => { throw refusal; };
  await assert.rejects(async () => {
    for await (const _chunk of await specific.fs.streamText(file, SIGNAL)) { /* consume */ }
  }, (/** @type {any} */ error) => error instanceof FsError && error.code === "FS_NOT_TEXT" && error.cause === refusal);
});

test("remote workspace directory watch detects in-place child edits and cleans up its abort listener", async () => {
  const { fs, router } = routerFixture();
  const dir = target(join(PLACEHOLDER, "src"));
  let childVersion = "v1";
  router.statPath = /** @type {typeof router.statPath} */ (/** @type {unknown} */ (async (/** @type {string} */ local) => ({
    location: remoteInfo(local),
    path: posix.join(REMOTE_ROOT, "src"),
    exists: true,
    type: "directory",
    version: "dir-v1",
  })));
  router.listDirectory = /** @type {typeof router.listDirectory} */ (/** @type {unknown} */ (async (/** @type {string} */ local) => ({
    location: remoteInfo(local),
    path: posix.join(REMOTE_ROOT, "src"),
    entries: [{ name: "a.ts", type: "file", size: 5, version: childVersion }],
  })));
  const controller = new AbortController();
  let changes = 0;
  /** @type {() => void} */
  let resolveChanged = () => {};
  const changed = new Promise((resolve) => { resolveChanged = () => { resolve(undefined); }; });
  const dispose = await fs.watch(dir, (/** @type {Error | undefined} */ error) => {
    assert.equal(error, undefined);
    changes += 1;
    resolveChanged();
  }, controller.signal);
  assert.equal(getEventListeners(controller.signal, "abort").length, 1, "the watch registers one abort listener");
  // The directory stat and its own version do not change; only an existing
  // child's metadata token moves (same size), the in-place edit case.
  childVersion = "v2";
  await Promise.race([
    changed,
    new Promise((_resolve, reject) => setTimeout(() => reject(new Error("remote directory watch missed the in-place child edit")), 2500)),
  ]);
  assert.equal(changes, 1);
  await dispose();
  assert.equal(getEventListeners(controller.signal, "abort").length, 0, "dispose removes the abort listener");
  controller.abort();
  await new Promise((resolve) => setTimeout(resolve, 50));
  assert.equal(changes, 1, "an abort after dispose cannot fire a stale poll");
});

/** @param {string} _command @param {string[]} args */
function localNodeSpawn(_command, args) {
  const script = args[args.length - 1] ?? "";
  return spawn(process.execPath, ["-e", script], { stdio: ["pipe", "pipe", "pipe"] });
}

/** @param {() => boolean} predicate @param {string} message @param {number} [timeoutMs] */
async function waitFor(predicate, message, timeoutMs = 4000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  throw new Error(message);
}

test("remote workspace watch uses single-RPC watchFingerprint when available and honors pre-abort", async () => {
  const { fs, router, calls } = routerFixture();
  const dir = target(join(PLACEHOLDER, "src"));
  const preAborted = new AbortController();
  preAborted.abort(new Error("cancelled"));
  await assert.rejects(
    () => fs.watch(dir, () => {}, preAborted.signal),
    (/** @type {any} */ error) => error instanceof FsError && error.code === "FS_ABORTED",
  );

  let fp = "dir:v1";
  let fpCalls = 0;
  /** @type {any} */ (router).watchFingerprint = async (/** @type {string} */ local) => {
    fpCalls += 1;
    const mapped = remoteInfo(local);
    return { location: mapped, path: mapped.remotePath, exists: true, type: "directory", fingerprint: fp };
  };
  const controller = new AbortController();
  let changes = 0;
  const dispose = await fs.watch(dir, (/** @type {Error | undefined} */ error) => {
    assert.equal(error, undefined);
    changes += 1;
  }, controller.signal);
  assert.equal(fpCalls, 1);
  assert.equal(calls.length, 0, "single-RPC watchFingerprint skips statPath/listDirectory");
  fp = "dir:v2";
  await waitFor(() => changes === 1, "watchFingerprint poll did not invalidate");
  await dispose();
  controller.abort();
});

test("remote workspace watch uses multiplexed Node hub with zero extra RPCs after initial probe", async () => {
  const root = mkdtempSync(join(tmpdir(), "dsh-routing-hub-"));
  const { fs, router } = routerFixture();
  let fpCalls = 0;
  /** @type {any} */ (router).watchFingerprint = async (/** @type {string} */ local) => {
    fpCalls += 1;
    return { location: remoteInfo(local), path: root, exists: true, type: "directory", fingerprint: "dir:1" };
  };
  fs.remoteWatchPool = new WslRemoteWatchPool({ coalesceMs: 30, idleShutdownMs: 60, spawn: localNodeSpawn });
  const controller = new AbortController();
  let changes = 0;
  try {
    const dispose = await fs.watch(target(join(PLACEHOLDER, "hub-dir")), (/** @type {Error | undefined} */ error) => {
      assert.equal(error, undefined);
      changes += 1;
    }, controller.signal);
    assert.equal(getEventListeners(controller.signal, "abort").length, 1);
    assert.equal(fpCalls, 1);

    const file = join(root, "live.txt");
    writeFileSync(file, "one");
    await waitFor(() => changes >= 1, "hub did not report file creation");
    const afterCreate = changes;
    writeFileSync(file, "two");
    await waitFor(() => changes > afterCreate, "hub did not report file edit");
    const afterEdit = changes;
    unlinkSync(file);
    await waitFor(() => changes > afterEdit, "hub did not report file deletion");
    assert.equal(fpCalls, 1, "event-driven watch performs zero steady-state daemon RPCs");

    await dispose();
    assert.equal(getEventListeners(controller.signal, "abort").length, 0);
    await fs.disposeRemoteWatchers();
  } finally {
    await fs.disposeRemoteWatchers();
    rmSync(root, { recursive: true, force: true });
  }
});

test("remote workspace watch falls back to polling when hub arm fails", async () => {
  const { fs, router } = routerFixture();
  let fp = "dir:a";
  let fpCalls = 0;
  const missingRoot = join(tmpdir(), `dsh-no-such-watch-${Date.now()}-${Math.random().toString(16).slice(2)}`);
  /** @type {any} */ (router).watchFingerprint = async (/** @type {string} */ local) => {
    fpCalls += 1;
    return { location: remoteInfo(local), path: missingRoot, exists: true, type: "directory", fingerprint: fp };
  };
  fs.remoteWatchPool = new WslRemoteWatchPool({ coalesceMs: 30, idleShutdownMs: 60, spawn: localNodeSpawn });
  const controller = new AbortController();
  let changes = 0;
  try {
    const dispose = await fs.watch(target(join(PLACEHOLDER, "fallback-dir")), (/** @type {Error | undefined} */ error) => {
      assert.equal(error, undefined);
      changes += 1;
    }, controller.signal);
    fp = "dir:b";
    await waitFor(() => changes >= 1, "fallback poll did not invalidate after hub ENOENT");
    assert.ok(fpCalls >= 2, "fallback polled watchFingerprint");
    await dispose();
  } finally {
    await fs.disposeRemoteWatchers();
  }
});

test("remote workspace watch enforces denyReads (direct and symlink-resolved) and fails closed on probe errors", async () => {
  const scratch = mkdtempSync(join(tmpdir(), "dsh-routing-deny-"));
  const fakeWsl = join(scratch, "fake-wsl.mjs");
  const modeFile = join(scratch, "mode.txt");
  writeFileSync(
    fakeWsl,
    [
      'import { readFileSync } from "node:fs";',
      `const mode = readFileSync(${JSON.stringify(modeFile)}, "utf8").trim();`,
      'if (mode === "fail") { process.stderr.write("probe exploded\\n"); process.exit(1); }',
      'process.stdout.write("d /home/u/project/.ssh\\n");',
    ].join("\n"),
  );
  chmodSync(fakeWsl, 0o755);
  resetDenyReadsCache();
  resetWslLspConfinementCache();

  try {
    writeFileSync(modeFile, "ok");
    const { fs, router } = routerFixture();
    const policy = {
      sandbox: true,
      sandboxMode: "workspace-write",
      wslPath: fakeWsl,
      denyReads: ["~/.ssh"],
      socketIsolation: "off",
      interopVisibility: "visible",
      networkIsolation: "inherit",
    };
    const registry = fs.remoteFilesRegistry;
    fs.routeContext = {
      get: (/** @type {string} */ name) => {
        if (name === "execHosts") return registry;
        if (name === "wslEnvironmentPolicy") return policy;
        return undefined;
      },
    };
    /** @type {string} */
    let resolvedPath = "/home/u/project/.ssh/id_rsa";
    /** @type {any} */ (router).watchFingerprint = async (/** @type {string} */ local) => ({
      location: remoteInfo(local),
      path: resolvedPath,
      exists: true,
      type: "file",
      fingerprint: "v1",
    });

    // Direct denied path.
    await assert.rejects(
      () => fs.watch(target(join(PLACEHOLDER, ".ssh", "id_rsa")), () => {}, SIGNAL),
      (/** @type {any} */ error) => error instanceof FsError && /** @type {string} */ (error.code) === "FS_READ_DENIED",
    );

    // Symlink alias inside workspace resolving to a denied target.
    resolvedPath = "/home/u/project/.ssh/id_rsa";
    await assert.rejects(
      () => fs.watch(target(join(PLACEHOLDER, "alias.txt")), () => {}, SIGNAL),
      (/** @type {any} */ error) => error instanceof FsError && /** @type {string} */ (error.code) === "FS_READ_DENIED",
    );

    // Probe failure fails closed as FS_IO_ERROR.
    resetDenyReadsCache();
    resetWslLspConfinementCache();
    writeFileSync(modeFile, "fail");
    resolvedPath = "/home/u/project/src/ok.ts";
    await assert.rejects(
      () => fs.watch(target(join(PLACEHOLDER, "src", "ok.ts")), () => {}, SIGNAL),
      (/** @type {any} */ error) => error instanceof FsError && error.code === "FS_IO_ERROR",
    );
  } finally {
    resetDenyReadsCache();
    resetWslLspConfinementCache();
    rmSync(scratch, { recursive: true, force: true });
  }
});
