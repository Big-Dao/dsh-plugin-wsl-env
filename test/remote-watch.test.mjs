/**
 * Unit and real-process tests for the peer-free Layer B multiplexed watcher
 * hub, runtime cache, and adaptive polling fallback.
 *
 *   node --test test/remote-watch.test.mjs
 */
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { EventEmitter, getEventListeners } from "node:events";
import { mkdirSync, mkdtempSync, renameSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import test from "node:test";
import {
  buildRemoteWatchSpawn,
  getCachedWslWatchRuntime,
  rememberWslWatchRuntime,
  resetWslWatchRuntimeCache,
  startAdaptiveRemotePoll,
  WslRemoteWatchHub,
  WslRemoteWatchPool,
} from "../lib/remote-watch.js";

/** @typedef {import("node:child_process").ChildProcess} ChildProcess */

/** @param {string} _command @param {string[]} args @returns {ChildProcess} */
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

/** @returns {{ child: ChildProcess, stdin: PassThrough, stdout: PassThrough, stderr: PassThrough, killed: () => boolean, emitExit: (code: number | null) => void }} */
function createFakeChild() {
  const emitter = /** @type {ChildProcess & { stdin: PassThrough, stdout: PassThrough, stderr: PassThrough }} */ (
    /** @type {unknown} */ (new EventEmitter())
  );
  emitter.stdin = new PassThrough();
  emitter.stdout = new PassThrough();
  emitter.stderr = new PassThrough();
  let wasKilled = false;
  /** @type {number | null} */
  let exitCode = null;
  Object.defineProperty(emitter, "exitCode", { get: () => exitCode });
  Object.defineProperty(emitter, "signalCode", { get: () => null });
  emitter.kill = () => {
    wasKilled = true;
    return true;
  };
  return {
    child: emitter,
    stdin: emitter.stdin,
    stdout: emitter.stdout,
    stderr: emitter.stderr,
    killed: () => wasKilled,
    emitExit: (code) => {
      exitCode = code;
      emitter.emit("exit", code, null);
    },
  };
}

test("watch runtime cache normalizes distro casing and isolates wslPath", () => {
  resetWslWatchRuntimeCache();
  try {
    assert.equal(getCachedWslWatchRuntime("wsl.exe", "Ubuntu"), undefined);
    rememberWslWatchRuntime("", "Ubuntu", { nodeBinary: "/opt/node", runtimePrefix: ["env", "A=1"] });
    const cached = getCachedWslWatchRuntime("wsl.exe", "ubuntu");
    assert.deepEqual(cached, { nodeBinary: "/opt/node", runtimePrefix: ["env", "A=1"] });
    assert.equal(getCachedWslWatchRuntime("custom-wsl.exe", "Ubuntu"), undefined);
    assert.equal(getCachedWslWatchRuntime("wsl.exe", ""), undefined);
    rememberWslWatchRuntime("wsl.exe", "", { nodeBinary: "/opt/node", runtimePrefix: [] });
    rememberWslWatchRuntime("wsl.exe", "Debian", { nodeBinary: "  ", runtimePrefix: [] });
    assert.equal(getCachedWslWatchRuntime("wsl.exe", "Debian"), undefined);
    if (cached !== undefined) {
      const mutablePrefix = /** @type {string[]} */ (cached.runtimePrefix);
      mutablePrefix.push("MUTATED=1");
    }
    assert.deepEqual(getCachedWslWatchRuntime("wsl.exe", "Ubuntu")?.runtimePrefix, ["env", "A=1"]);
  } finally {
    resetWslWatchRuntimeCache();
  }
});

test("buildRemoteWatchSpawn covers wsl.exe, .mjs seam, node, electron, and sh fallback", () => {
  const nativeFallback = buildRemoteWatchSpawn({ wslPath: "wsl.exe", distro: "Ubuntu", script: "1" });
  assert.equal(nativeFallback.command, "wsl.exe");
  assert.deepEqual(nativeFallback.args.slice(0, 6), ["-d", "Ubuntu", "--exec", "sh", "-c", 'if command -v node >/dev/null 2>&1; then exec node -e "$1"; fi; exit 127']);
  assert.equal(nativeFallback.args[6], "dsh-wsl-watch");
  assert.equal(nativeFallback.args[7], "1");

  const nodeSpec = buildRemoteWatchSpawn({
    wslPath: "wsl.exe",
    distro: "Ubuntu",
    runtime: { nodeBinary: "/usr/bin/node", runtimePrefix: [] },
    script: "2",
  });
  assert.equal(nodeSpec.command, "wsl.exe");
  assert.deepEqual(nodeSpec.args, ["-d", "Ubuntu", "--exec", "/usr/bin/node", "-e", "2"]);

  const electronSpec = buildRemoteWatchSpawn({
    wslPath: "/tmp/fake-wsl.mjs",
    distro: "Debian",
    runtime: { nodeBinary: "/opt/electron/electron", runtimePrefix: ["env", "ELECTRON_RUN_AS_NODE=1"] },
    script: "3",
  });
  assert.equal(electronSpec.command, process.execPath);
  assert.deepEqual(electronSpec.args, [
    "/tmp/fake-wsl.mjs", "-d", "Debian", "--exec", "env", "ELECTRON_RUN_AS_NODE=1", "/opt/electron/electron", "-e", "3",
  ]);
});

test("WslRemoteWatchPool multiplexes dir and file watches on one child with coalescing and idle shutdown", async () => {
  const root = mkdtempSync(join(tmpdir(), "dsh-rwatch-"));
  const sub = join(root, "sub");
  mkdirSync(sub);
  const fileA = join(root, "a.txt");
  const fileMissing = join(root, "future.txt");
  writeFileSync(fileA, "one");

  let spawns = 0;
  /** @type {ChildProcess[]} */
  const children = [];
  const pool = new WslRemoteWatchPool({
    coalesceMs: 40,
    heartbeatMs: 60_000,
    idleShutdownMs: 60,
    spawn: (cmd, args) => {
      spawns += 1;
      const child = localNodeSpawn(cmd, args);
      children.push(child);
      return child;
    },
  });

  const controller = new AbortController();
  let dirHits = 0;
  let fileHits = 0;
  let missingHits = 0;
  /** @type {Error[]} */
  const errors = [];

  try {
    const stopDir = await pool.watch({
      wslPath: "wsl.exe",
      distro: "Ubuntu",
      linuxPath: root,
      kind: "directory",
      onChange: () => { dirHits += 1; },
      onError: (err) => { errors.push(err); },
      signal: controller.signal,
    });
    const stopFile = await pool.watch({
      wslPath: "wsl.exe",
      distro: "Ubuntu",
      linuxPath: fileA,
      kind: "file",
      onChange: () => { fileHits += 1; },
      onError: (err) => { errors.push(err); },
      signal: controller.signal,
    });
    const stopMissing = await pool.watch({
      wslPath: "wsl.exe",
      distro: "Ubuntu",
      linuxPath: fileMissing,
      kind: "file",
      onChange: () => { missingHits += 1; },
      onError: (err) => { errors.push(err); },
      signal: controller.signal,
    });
    assert.equal(spawns, 1, "all watches for one distro share one hub process");

    // In-place edit on watched file.
    writeFileSync(fileA, "two");
    await waitFor(() => fileHits >= 1 && dirHits >= 1, "in-place edit did not trigger file and dir watches");

    // Atomic rename-over replacement.
    const beforeRename = fileHits;
    const staging = join(root, "a.tmp");
    writeFileSync(staging, "three");
    renameSync(staging, fileA);
    await waitFor(() => fileHits > beforeRename, "rename-over did not trigger file watch");

    // Deletion and recreation of watched file.
    const beforeDelete = fileHits;
    unlinkSync(fileA);
    await waitFor(() => fileHits > beforeDelete, "delete did not trigger file watch");
    const beforeRecreate = fileHits;
    writeFileSync(fileA, "reborn");
    await waitFor(() => fileHits > beforeRecreate, "recreate did not trigger file watch");

    // Initially absent file creation.
    writeFileSync(fileMissing, "born");
    await waitFor(() => missingHits >= 1, "creation of initially absent file did not trigger watch");

    // Burst coalescing on directory watch (20 writes).
    const beforeBurst = dirHits;
    for (let i = 0; i < 20; i += 1) {
      writeFileSync(join(root, `burst-${i}.txt`), String(i));
    }
    await waitFor(() => dirHits > beforeBurst, "burst writes did not trigger dir watch");
    await new Promise((resolve) => setTimeout(resolve, 180));
    const burstDelta = dirHits - beforeBurst;
    assert.ok(burstDelta <= 4, `expected 20-write burst to coalesce, saw ${burstDelta} invalidations`);

    // Delete and recreate a watched subdirectory.
    let subHits = 0;
    const stopSub = await pool.watch({
      wslPath: "wsl.exe",
      distro: "Ubuntu",
      linuxPath: sub,
      kind: "directory",
      onChange: () => { subHits += 1; },
      onError: (err) => { errors.push(err); },
      signal: controller.signal,
    });
    rmSync(sub, { recursive: true, force: true });
    await waitFor(() => subHits >= 1, "deleting watched directory did not trigger watch");
    await new Promise((resolve) => setTimeout(resolve, 80));
    const afterSubDelete = subHits;
    mkdirSync(sub);
    await new Promise((resolve) => setTimeout(resolve, 80));
    writeFileSync(join(sub, "after.txt"), "ok");
    await waitFor(() => subHits > afterSubDelete, "recreated directory did not re-attach and report new file");

    // Disposing one subscription keeps the others alive.
    await stopFile();
    const beforeAfterStop = dirHits;
    writeFileSync(join(root, "keepalive.txt"), "yes");
    await waitFor(() => dirHits > beforeAfterStop, "disposing one watch broke sibling watch");

    await stopDir();
    await stopMissing();
    await stopSub();
    await stopSub(); // idempotent

    // Idle shutdown cleanly exits the shared child process.
    const firstChild = children[0];
    assert.ok(firstChild !== undefined);
    await waitFor(() => firstChild.exitCode !== null || firstChild.signalCode !== null, "hub child did not exit after idle shutdown");
    assert.deepEqual(errors, []);
  } finally {
    await pool.dispose();
    rmSync(root, { recursive: true, force: true });
  }
});

test("WslRemoteWatchHub handles ENOENT add errors, unexpected exit failover, and clean respawn", async () => {
  const root = mkdtempSync(join(tmpdir(), "dsh-rwatch-err-"));
  const missingParent = join(root, "no-such-dir", "file.txt");
  /** @type {ChildProcess[]} */
  const children = [];
  const hub = new WslRemoteWatchHub({
    wslPath: "wsl.exe",
    distro: "Ubuntu",
    coalesceMs: 30,
    heartbeatMs: 60_000,
    idleShutdownMs: 60_000,
    spawn: (cmd, args) => {
      const child = localNodeSpawn(cmd, args);
      children.push(child);
      return child;
    },
  });
  const signal = new AbortController().signal;
  try {
    await assert.rejects(
      () => hub.watch({ linuxPath: missingParent, kind: "file", onChange: () => {}, onError: () => {}, signal }),
      (/** @type {Error & { code?: string }} */ error) => error.code === "ENOENT",
    );

    /** @type {Error[]} */
    const seen = [];
    const stop = await hub.watch({
      linuxPath: root,
      kind: "directory",
      onChange: () => {},
      onError: (err) => { seen.push(err); },
      signal,
    });
    const firstChild = children[0];
    assert.ok(firstChild !== undefined);
    firstChild.kill("SIGKILL");
    await waitFor(() => seen.length === 1, "unexpected child exit did not notify active subscriber once");
    await new Promise((resolve) => setTimeout(resolve, 60));
    assert.equal(seen.length, 1);
    await stop();

    // Subsequent watch respawns a fresh hub child cleanly.
    const stop2 = await hub.watch({
      linuxPath: root,
      kind: "directory",
      onChange: () => {},
      onError: () => {},
      signal,
    });
    assert.ok(children.length >= 2, "expected hub to respawn after unexpected exit");
    await stop2();
  } finally {
    await hub.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test("WslRemoteWatchHub handles pre-abort, mid-start abort, start timeout, and close kill escalation", async () => {
  // Keep one ref'd handle alive: hub start timers are unref'd and fake children
  // are in-memory PassThroughs, which would otherwise let Node 22's runner hit
  // `beforeExit` while awaiting the start-timeout rejection.
  const keepAlive = setInterval(() => {}, 1_000);
  try {
    const preAborted = new AbortController();
    preAborted.abort(new Error("already cancelled"));
    let spawnCalls = 0;
    const hubPre = new WslRemoteWatchHub({
      wslPath: "wsl.exe",
      distro: "Ubuntu",
      spawn: () => {
        spawnCalls += 1;
        return createFakeChild().child;
      },
    });
    await assert.rejects(
      () => hubPre.watch({ linuxPath: "/x", kind: "file", onChange: () => {}, onError: () => {}, signal: preAborted.signal }),
      /already cancelled/u,
    );
    assert.equal(spawnCalls, 0);

    // Mid-start abort terminates without leaking the child.
    const midFake = createFakeChild();
    const hubMid = new WslRemoteWatchHub({
      wslPath: "wsl.exe",
      distro: "Ubuntu",
      closeGraceMs: 30,
      spawn: () => midFake.child,
    });
    const midAbort = new AbortController();
    const midPromise = hubMid.watch({ linuxPath: "/x", kind: "file", onChange: () => {}, onError: () => {}, signal: midAbort.signal });
    midAbort.abort(new Error("cancelled during start"));
    await assert.rejects(() => midPromise, /cancelled during start/u);
    assert.equal(midFake.killed(), true, "close escalation kills unresponsive child");

    // Start timeout fails cleanly with stderr tail.
    const hungFake = createFakeChild();
    const hubTimeout = new WslRemoteWatchHub({
      wslPath: "wsl.exe",
      distro: "Ubuntu",
      startTimeoutMs: 40,
      spawn: () => hungFake.child,
    });
    const timeoutPromise = hubTimeout.watch({ linuxPath: "/x", kind: "file", onChange: () => {}, onError: () => {}, signal: new AbortController().signal });
    hungFake.stderr.write("boom on boot\n");
    await assert.rejects(() => timeoutPromise, /boom on boot/u);
    assert.equal(hungFake.killed(), true);

    // Fake child ignores invalid JSON, handles hb, routes error to active sub, and handles spawn error.
    const errFake = createFakeChild();
    const hubMsg = new WslRemoteWatchHub({
      wslPath: "wsl.exe",
      distro: "Ubuntu",
      idleShutdownMs: 60_000,
      spawn: () => errFake.child,
    });
    const addPromise = hubMsg.watch({
      linuxPath: "/y",
      kind: "file",
      onChange: () => {},
      onError: (err) => { activeErrors.push(err); },
      signal: new AbortController().signal,
    });
    /** @type {Error[]} */
    const activeErrors = [];
    errFake.stdout.write("not json\n");
    errFake.stdout.write('{"type":"hello","pid":1}\n');
    await new Promise((resolve) => setTimeout(resolve, 20));
    errFake.stdout.write('{"type":"hb"}\n');
    errFake.stdout.write('{"type":"ready","id":1}\n');
    await addPromise;
    errFake.stdout.write('{"type":"error","id":1,"code":"EIO","message":"disk vanished"}\n');
    await waitFor(() => activeErrors.length === 1, "active sub error was not delivered");
    assert.match(activeErrors[0]?.message ?? "", /disk vanished/u);
    await hubMsg.close();
    await Promise.all([hubPre.close(), hubMid.close(), hubTimeout.close()]).catch(() => {});
  } finally {
    clearInterval(keepAlive);
  }
});

test("watch hub and pool dispose armed and pending subscriptions on signal abort and remove abort listeners", async () => {
  const keepAlive = setInterval(() => {}, 1_000);
  /** @type {Array<Record<string, any>>} */
  const ops = [];
  let holdAckForPath = "";
  const fake = createFakeChild();
  let buf = "";
  fake.stdin.on("data", (chunk) => {
    buf += String(chunk);
    let idx;
    while ((idx = buf.indexOf("\n")) !== -1) {
      const line = buf.slice(0, idx);
      buf = buf.slice(idx + 1);
      if (line.length === 0) continue;
      const msg = JSON.parse(line);
      ops.push(msg);
      if (msg.op === "add" && msg.path !== holdAckForPath) {
        queueMicrotask(() => fake.stdout.write(`${JSON.stringify({ type: "ready", id: msg.id })}\n`));
      }
      if (msg.op === "shutdown") {
        queueMicrotask(() => fake.emitExit(0));
      }
    }
  });
  const pool = new WslRemoteWatchPool({
    idleShutdownMs: 60_000,
    spawn: () => {
      queueMicrotask(() => fake.stdout.write(`${JSON.stringify({ type: "hello" })}\n`));
      return fake.child;
    },
  });
  /** @param {string} path */
  const lastAddId = (path) => [...ops].reverse().find((m) => m.op === "add" && m.path === path)?.id;

  try {
    // 1. Abort after `ready` (armed) disposes the sub, sends remove, drops the listener.
    const sigA = new AbortController();
    let changesA = 0;
    const stopA = await pool.watch({
      wslPath: "wsl.exe", distro: "Ubuntu", linuxPath: "/tmp/watch-a", kind: "file",
      onChange: () => { changesA += 1; }, onError: () => {}, signal: sigA.signal,
    });
    const idA = lastAddId("/tmp/watch-a");
    assert.ok(typeof idA === "number");
    assert.equal(getEventListeners(sigA.signal, "abort").length, 1, "one armed abort listener");
    fake.stdout.write(`${JSON.stringify({ type: "change", id: idA })}\n`);
    await waitFor(() => changesA === 1, "armed change callback did not fire");
    sigA.abort(new Error("session closed"));
    await waitFor(() => ops.some((m) => m.op === "remove" && m.id === idA), "armed abort did not send remove");
    assert.equal(getEventListeners(sigA.signal, "abort").length, 0, "abort listener removed on signal abort");
    fake.stdout.write(`${JSON.stringify({ type: "change", id: idA })}\n`);
    await new Promise((resolve) => setTimeout(resolve, 40));
    assert.equal(changesA, 1, "no onChange after signal abort");
    await stopA();
    assert.equal(ops.filter((m) => m.op === "remove" && m.id === idA).length, 1, "dispose after abort is idempotent");

    // 2. Abort while awaiting `ready` rejects watch and cleans maps + listener.
    holdAckForPath = "/tmp/watch-pending";
    const sigB = new AbortController();
    const pB = pool.watch({
      wslPath: "wsl.exe", distro: "Ubuntu", linuxPath: "/tmp/watch-pending", kind: "directory",
      onChange: () => {}, onError: () => {}, signal: sigB.signal,
    });
    const assertionB = assert.rejects(pB, /cancel pending/u);
    await waitFor(() => lastAddId("/tmp/watch-pending") !== undefined, "pending add was not sent");
    sigB.abort(new Error("cancel pending"));
    await assertionB;
    const idB = lastAddId("/tmp/watch-pending");
    assert.ok(ops.some((m) => m.op === "remove" && m.id === idB), "pending abort sent remove");
    assert.equal(getEventListeners(sigB.signal, "abort").length, 0);
    holdAckForPath = "";

    // 3. Returned disposer removes the abort listener without aborting the signal.
    const sigC = new AbortController();
    const stopC = await pool.watch({
      wslPath: "wsl.exe", distro: "Ubuntu", linuxPath: "/tmp/watch-c", kind: "file",
      onChange: () => {}, onError: () => {}, signal: sigC.signal,
    });
    assert.equal(getEventListeners(sigC.signal, "abort").length, 1);
    await stopC();
    assert.equal(sigC.signal.aborted, false);
    assert.equal(getEventListeners(sigC.signal, "abort").length, 0);

    // 4. Per-sub error and child-exit cleanup also detach external signal listeners.
    const sigD = new AbortController();
    const errsD = [];
    await pool.watch({
      wslPath: "wsl.exe", distro: "Ubuntu", linuxPath: "/tmp/watch-d", kind: "file",
      onChange: () => {}, onError: (err) => { errsD.push(err); }, signal: sigD.signal,
    });
    const idD = lastAddId("/tmp/watch-d");
    assert.equal(getEventListeners(sigD.signal, "abort").length, 1);
    fake.stdout.write(`${JSON.stringify({ type: "error", id: idD, message: "watch boom" })}\n`);
    await waitFor(() => errsD.length === 1, "per-sub error callback did not fire");
    assert.equal(getEventListeners(sigD.signal, "abort").length, 0, "per-sub error removed abort listener");

    const sigE = new AbortController();
    const errsE = [];
    await pool.watch({
      wslPath: "wsl.exe", distro: "Ubuntu", linuxPath: "/tmp/watch-e", kind: "file",
      onChange: () => {}, onError: (err) => { errsE.push(err); }, signal: sigE.signal,
    });
    assert.equal(getEventListeners(sigE.signal, "abort").length, 1);
    fake.emitExit(1);
    await waitFor(() => errsE.length === 1, "child exit onError did not fire");
    assert.equal(getEventListeners(sigE.signal, "abort").length, 0, "child exit removed abort listener");
  } finally {
    clearInterval(keepAlive);
    await pool.dispose();
  }
});

test("startAdaptiveRemotePoll applies idle backoff, resets on change, backs off on error, and cleans listeners", async () => {
  // Poll timers are unref'd in production; hold one ref'd handle for the test.
  const keepAlive = setInterval(() => {}, 1_000);
  const controller = new AbortController();
  const preAborted = new AbortController();
  try {
    preAborted.abort();
    const disposePre = startAdaptiveRemotePoll({
      probe: async () => "v1",
      initial: "v1",
      onChange: () => { throw new Error("should not fire"); },
      onError: () => { throw new Error("should not fire"); },
      signal: preAborted.signal,
    });
    await disposePre();

    let state = "v1";
    let shouldFail = false;
    let probes = 0;
    let changes = 0;
    let errors = 0;
    /** @type {number[]} */
    const timestamps = [];
    const dispose = startAdaptiveRemotePoll({
      probe: async () => {
        probes += 1;
        timestamps.push(Date.now());
        if (shouldFail) throw new Error("transient failure");
        return state;
      },
      initial: "v1",
      onChange: () => { changes += 1; },
      onError: () => { errors += 1; },
      signal: controller.signal,
      pollStepsMs: [20, 60, 120],
      errorStepsMs: [40, 120],
    });
    try {
      assert.equal(getEventListeners(controller.signal, "abort").length, 1);

      await waitFor(() => probes >= 3, "idle backoff probes did not fire");
      shouldFail = true;
      await waitFor(() => errors >= 1, "error callback did not fire");
      const errCount = errors;
      shouldFail = false;
      state = "v2";
      await waitFor(() => changes >= 1, "change after error did not reset and report");
      assert.ok(errCount >= 1);
      assert.ok(timestamps.length >= 4);
    } finally {
      await dispose();
    }
    assert.equal(getEventListeners(controller.signal, "abort").length, 0);
    const probesAfterDispose = probes;
    await new Promise((resolve) => setTimeout(resolve, 80));
    assert.equal(probes, probesAfterDispose, "disposed poll must not run again");
  } finally {
    clearInterval(keepAlive);
  }
});
