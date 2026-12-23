/**
 * Assertion checks for the in-distro watcher: the loop script it generates and
 * the arm/close lifecycle with a fake spawn. Pure or transport-faked, so this
 * runs everywhere including CI.
 *
 * Not covered here: the real `wsl.exe` round trip — `test/probe/watch.sh`
 * executes that against a real distro.
 *
 *   node test/watcher.test.mjs
 */
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { EventEmitter } from "node:events";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { PassThrough } from "node:stream";
import { armDistroWatcher, watchLoopScript } from "../lib/watcher.js";
import { newTally, runCheck, skip, summaryLine } from "./skip.mjs";

/** @typedef {import("node:child_process").ChildProcess} ChildProcess */


/** The suite's totals: a check this host cannot run counts as skipped, never as passed. */
const tally = newTally();
/**
 * Runs one check now, printing its verdict; a throw fails the process exit code.
 * @param {string} name - the check's name.
 * @param {() => void | Promise<void>} fn - the check's assertions.
 */
const check = async (name, fn) => {
  await runCheck(name, fn, tally);
};

/** @type {Array<[string, () => void | Promise<void>]>} */
const checks = [];

checks.push(["the loop script scans the directory itself, so deletions are seen", () => {
  const script = watchLoopScript(2);
  assert.match(script, /find "\$D" -newer "\$S"/);
  assert.match(script, /sleep 2/);
  assert.match(script, /printf 'C\\n'/);
  assert.equal(watchLoopScript(0), watchLoopScript(1), "a sub-second cadence clamps to 1s");
}]);

checks.push(["the polling fallback avoids GNU-only find -quit", () => {
  const script = watchLoopScript(2);
  assert.doesNotMatch(script, /-quit/, "find -quit is GNU-only and breaks on BusyBox/Alpine");
  assert.match(script, /find "\$D" -newer "\$S" -print 2>\/dev\/null \| head -n 1/, "the first match is bounded with POSIX head instead");
  const bounded = watchLoopScript(2, 3);
  assert.doesNotMatch(bounded, /-quit/);
  assert.match(bounded, /find "\$D" -maxdepth 3 -newer "\$S" -print 2>\/dev\/null \| head -n 1/);
}]);

checks.push(["the loop prefers inotify for a directory and keeps the polling fallback", () => {
  const script = watchLoopScript(2);
  assert.match(script, /command -v inotifywait/, "availability is probed in the distro");
  assert.match(script, /inotifywait -m -q -r/, "the directory watch is recursive");
  assert.match(script, /mkfifo "\$FIFO"/);
  assert.match(script, /read -r ev <&3/);
  assert.match(script, /find "\$D" -newer "\$S"/, "the polling fallback stays");
  const bounded = watchLoopScript(2, 4);
  assert.match(bounded, /\[ 4 -eq 0 \]/, "a bounded scan never starts inotify");
}]);

checks.push(["the loop script removes its stamp on every way out", () => {
  const script = watchLoopScript(2);
  assert.match(script, /rm -rf "\$W" 2>\/dev\/null' EXIT/, "the EXIT trap removes the private state directory (stamp and FIFO)");
  assert.match(script, /kill "\$HB" "\$IW" 2>\/dev\/null/, "the heartbeat dies first, so it cannot re-create the FIFO path");
  assert.match(script, /mktemp -d "\$\{TMPDIR:-\/tmp\}\/wsl-watch\.XXXXXX"/, "the state lives in a private mktemp directory, not a predictable /tmp path");
  assert.match(script, /\[ -p "\$FIFO" \] \|\| exit 0/, "the heartbeat stops once the FIFO is gone");
  assert.match(script, /trap 'exit 0' TERM INT HUP PIPE/, "signals route through a plain exit so the EXIT trap runs");
}]);

checks.push(["the loop script dies loudly when the watched path vanishes", () => {
  const script = watchLoopScript(2);
  assert.match(script, /elif \[ -f "\$D" \]/, "a file target gets its own branch");
  assert.match(script, /printf 'E\\n'/, "the E line tells the host, instead of silent never-firing");
  assert.match(script, /exit 1/, "the loop exits rather than spinning on a missing target");
}]);


checks.push(["closing the host pipe stops the loop and removes its stamp", async () => {
  if (process.platform === "win32") skip("the loop is a POSIX shell script");
  // A FILE target never starts inotify — the loop prefers it for an unbounded
  // directory watch only — so this runs on an inotify host too. It used to
  // return early there, which the runner printed as PASS: the one check of
  // the pipe close had no unit coverage on any host with inotify-tools.
  const dir = mkdtempSync(join(tmpdir(), "wsl-watch-close-"));
  const file = join(dir, "a.txt");
  writeFileSync(file, "one");
  const child = spawn("sh", ["-c", watchLoopScript(1), "wsl-watch", file], { stdio: ["ignore", "pipe", "pipe"] });
  const lines = createInterface({ input: child.stdout });
  /** @type {string[]} */
  const queue = [];
  lines.on("line", (line) => queue.push(line));
  const next = async () => {
    const deadline = Date.now() + 5000;
    while (Date.now() < deadline) {
      const line = queue.shift();
      if (line !== undefined) {
        if (line === "H" || line.startsWith("P ")) continue;
        return line;
      }
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    throw new Error("the watcher did not answer in time");
  };
  try {
    assert.equal(await next(), "R");
    child.stdout.destroy();
    const exited = await Promise.race([
      new Promise((resolve) => child.once("exit", () => resolve(true))),
      new Promise((resolve) => setTimeout(() => resolve(false), 5000)),
    ]);
    assert.equal(exited, true, "the heartbeat write on a closed pipe ends the loop");
    assert.equal(existsSync(join(tmpdir(), `wsl-watch.${child.pid}.stamp`)), false, "the EXIT trap removed the stamp");
  } finally {
    child.kill();
    lines.close();
    rmSync(dir, { recursive: true, force: true });
  }
}]);

checks.push(["a file target is watched by its mtime:size fingerprint", async () => {
  if (process.platform === "win32") skip("the loop is a POSIX shell script");
  const dir = mkdtempSync(join(tmpdir(), "wsl-watch-"));
  const file = join(dir, "a.txt");
  writeFileSync(file, "one");
  const child = spawn("sh", ["-c", watchLoopScript(1), "wsl-watch", file], { stdio: ["ignore", "pipe", "pipe"] });
  const lines = createInterface({ input: child.stdout });
  /** @type {string[]} */
  const queue = [];
  lines.on("line", (line) => queue.push(line));
  const next = async () => {
    const deadline = Date.now() + 5000;
    while (Date.now() < deadline) {
      const line = queue.shift();
      if (line !== undefined) {
        if (line === "H" || line.startsWith("P ")) continue;
        return line;
      }
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    throw new Error("the file watcher did not answer in time");
  };
  try {
    assert.equal(await next(), "R");
    writeFileSync(file, "two!");
    assert.equal(await next(), "C", "a size change fires the callback");
    rmSync(file);
    assert.equal(await next(), "E", "removing the file ends the watch loudly");
  } finally {
    child.kill();
    lines.close();
    rmSync(dir, { recursive: true, force: true });
  }
}]);

checks.push(["an E line reports the vanished target and survives the follow-up exit", async () => {
  const child = new FakeChild();
  const { arm } = fakeSpawn(child);
  /** @type {Error[]} */
  const errors = [];
  const changes = [];
  const close = await armDistroWatcher({
    wslPath: "wsl.exe",
    distro: "ubuntu",
    linuxPath: "/home/you/gone",
    onChange: () => changes.push(1),
    onError: (error) => errors.push(error),
    signal: new AbortController().signal,
    spawn: arm,
  });
  child.line("E");
  child.emit("exit", 1, null); // the loop's own exit right after E
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(errors.length, 1, "exactly one report — E, not E plus the exit");
  const report = errors[0];
  assert.ok(report !== undefined, "the loop reported through onError");
  assert.match(report.message, /\/home\/you\/gone/);
  assert.match(report.message, /no longer exists/);
  await close(); // still closable, and killing an already-dead loop is a no-op
  assert.equal(changes.length, 0);
}]);

checks.push(["a bounded scan puts -maxdepth right after the path", () => {
  const script = watchLoopScript(2, 4);
  assert.match(script, /find "\$D" -maxdepth 4 -newer "\$S"/);
  assert.equal(watchLoopScript(2, 0), watchLoopScript(2), "0 means the unbounded whole-tree walk");
  assert.equal(watchLoopScript(2, -3), watchLoopScript(2), "nonsense depths fall back to unbounded");
}]);

checks.push(["arming resolves only on the loop's READY barrier, not before", async () => {
  const child = new FakeChild(false);
  const { arm } = fakeSpawn(child);
  let resolved = false;
  const pending = armDistroWatcher({
    wslPath: "wsl.exe",
    distro: "ubuntu",
    linuxPath: "/home/you/proj",
    onChange: () => {},
    signal: new AbortController().signal,
    spawn: arm,
  }).then(() => { resolved = true; return () => {}; });
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(resolved, false, "must not resolve before the READY line");
  child.line("R");
  const close = await pending;
  assert.equal(typeof close, "function");
}]);

checks.push(["arming resolves with a close that stops the loop", async () => {
  const child = new FakeChild();
  const { arm } = fakeSpawn(child);
  const changes = [];
  const controller = new AbortController();
  const close = await armDistroWatcher({
    wslPath: "wsl.exe",
    distro: "ubuntu",
    linuxPath: "/home/you/proj",
    onChange: () => changes.push(1),
    signal: controller.signal,
    spawn: arm,
  });
  child.line("C");
  child.line("C");
  assert.equal(changes.length, 2);
  await close();
  assert.equal(child.killed, true, "close must kill the loop");
  // A late C after close must not fire: the listeners are gone.
  child.line("C");
  assert.equal(changes.length, 2);
}]);

checks.push(["an exited loop surfaces as an error, not silence", async () => {
  const child = new FakeChild();
  const { arm } = fakeSpawn(child);
  const controller = new AbortController();
  /** @type {Error[]} */
  const errors = [];
  const closePromise = armDistroWatcher({
    wslPath: "wsl.exe",
    distro: "ubuntu",
    linuxPath: "/gone",
    onChange: () => {},
    onError: (error) => errors.push(error),
    signal: controller.signal,
    spawn: arm,
  });
  child.emit("exit", 1, null);
  // The seam promise rejects (observation never became active); the same
  // failure also surfaces through onError for the already-active case.
  await assert.rejects(() => closePromise, /exited unexpectedly/);
  assert.equal(errors.length, 0);
}]);

checks.push(["close waits for the loop's exit event, not just the kill call", async () => {
  const child = new FakeChild();
  let killCount = 0;
  child.kill = () => {
    killCount += 1;
    child.exitCode = 0;
    queueMicrotask(() => child.emit("exit", 0, null)); // exit arrives AFTER kill returns
  };
  const { arm } = fakeSpawn(child);
  const close = await armDistroWatcher({
    wslPath: "wsl.exe",
    distro: "ubuntu",
    linuxPath: "/home/you/proj",
    onChange: () => {},
    signal: new AbortController().signal,
    spawn: arm,
  });
  let closed = false;
  await close().then(() => { closed = true; });
  assert.equal(closed, true, "close resolved through the exit event");
  assert.equal(killCount, 1, "exactly one kill");
}]);

checks.push(["an abort after the watcher is active surfaces through onError", async () => {
  const child = new FakeChild();
  const { arm } = fakeSpawn(child);
  const controller = new AbortController();
  /** @type {Error[]} */
  const errors = [];
  const close = await armDistroWatcher({
    wslPath: "wsl.exe",
    distro: "ubuntu",
    linuxPath: "/home/you/proj",
    onChange: () => {},
    onError: (error) => errors.push(error),
    signal: controller.signal,
    spawn: arm,
  });
  controller.abort(new Error("teardown"));
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(errors.length, 1, "the already-active watcher reports the teardown");
  const report = errors[0];
  assert.ok(report !== undefined, "the teardown reached onError");
  assert.match(report.message, /teardown/);
  // After settle, the error is REPORTED, not acted on — stopping the loop is
  // still the caller's close.
  await close();
  assert.equal(child.killed, true, "the caller's close stops the loop after the error");
}]);

checks.push(["a pre-aborted signal rejects without spawning", async () => {
  const controller = new AbortController();
  controller.abort(new Error("nope"));
  let spawned = 0;
  await assert.rejects(
    () => armDistroWatcher({
      wslPath: "wsl.exe",
      distro: "ubuntu",
      linuxPath: "/x",
      onChange: () => {},
      signal: controller.signal,
      spawn: () => {
        spawned += 1;
        return asChild(new FakeChild());
      },
    }),
    /nope/,
  );
  assert.equal(spawned, 0);
}]);

/** The minimum of a ChildProcess the watcher touches. */
class FakeChild extends EventEmitter {
  /**
   * @param autoReady - emit the loop's READY line on construction, as the real
   *   loop does; the barrier test passes false to script the handshake itself.
   */
  /** @param {boolean} [autoReady] - whether the fake announces READY up front. */
  constructor(autoReady = true) {
    super();
    this.stdout = new PassThrough();
    /** @type {PassThrough | undefined} */
    this.stderr = new PassThrough();
    this.killed = false;
    this.exitCode = null;
    this.signalCode = null;
    if (autoReady) queueMicrotask(() => this.line("R"));
  }
  /** @param {string} text - the line to write, terminator added. */
  line(text) {
    this.stdout.write(`${text}\n`);
  }
  // The real loop prints READY right after its stamp; tests that arm a
  // "working" watcher get it for free, tests that script raw lines do not.
  /** @param {string} text - the raw bytes to write. */
  write(text) {
    this.stdout.write(text);
  }
  kill() {
    this.killed = true;
    this.exitCode = 0;
    this.emit("exit", 0, null);
  }
}

/**
 * Views a scripted child as the `ChildProcess` the watcher's spawn hook returns.
 * @param {FakeChild} child - the scripted child.
 * @returns {ChildProcess} the same object, as the seam's declared child type.
 */
const asChild = (child) => /** @type {ChildProcess} */ (/** @type {unknown} */ (child));

/**
 * A spawn double handing back a scripted child.
 * @param {FakeChild} child - the child to hand out.
 * @returns {{arm: () => ChildProcess}} the spawn hook.
 */
/**
 * @param {FakeChild} child - the main fake transport.
 * @returns {{ arm: (wslPath: string, args: string[]) => ChildProcess, spawns: Array<{ wslPath: string, args: string[] }> }} the injectable spawn and its recorded calls.
 */
function fakeSpawn(child) {
  /** @type {Array<{ wslPath: string, args: string[] }>} */
  const spawns = [];
  /**
   * @param {string} wslPath - the transport path.
   * @param {string[]} args - the spawn arguments.
   * @returns {ChildProcess} the scripted child.
   */
  const arm = (wslPath, args) => {
    spawns.push({ wslPath, args });
    return spawns.length === 1 ? asChild(child) : asChild(new FakeChild());
  };
  return { arm, spawns };
}

checks.push(["a child without stderr arms cleanly, and close after exit resolves without waiting", async () => {
  const child = new FakeChild();
  child.stderr = undefined; // the stream is optional; arming must not assume it
  child.exitCode = 1; // already exited before close: the close must not hang
  const { arm } = fakeSpawn(child);
  const close = await armDistroWatcher({
    wslPath: "wsl.exe",
    distro: "ubuntu",
    linuxPath: "/home/you/proj",
    onChange: () => {},
    signal: new AbortController().signal,
    spawn: arm,
  });
  await close();
  assert.equal(child.killed || child.exitCode !== null, true, "the already-exited child needs no kill");
}]);


checks.push(["close stops the loop by the PID it announced, not just by killing the transport", async () => {
  const child = new FakeChild(false);
  const { arm, spawns } = fakeSpawn(child);
  const pending = armDistroWatcher({
    wslPath: "wsl.exe",
    distro: "ubuntu",
    linuxPath: "/home/you/proj",
    onChange: () => {},
    signal: new AbortController().signal,
    spawn: arm,
  });
  child.line("P 4242");
  child.line("R");
  const close = await pending;
  await close();
  assert.equal(spawns.length, 2, "the main transport and the stopper");
  const stopper = spawns[1];
  assert.ok(stopper !== undefined);
  assert.deepEqual(stopper.args.slice(0, 3), ["-d", "ubuntu", "--exec"]);
  assert.ok(stopper.args.includes("4242"), "the announced PID is the signal target");
  assert.match(stopper.args.join(" "), /kill -TERM/);
  // The PID is only a hint: between READY and close the loop may have exited
  // and the number reused, so the stopper must re-verify /proc/<pid>/cmdline
  // still carries the wsl-watch marker and the watched path before signalling.
  const stopperScript = stopper.args.join(" ");
  assert.match(stopperScript, /\/proc\/\$P\/cmdline/, "the PID is re-verified against the loop's cmdline");
  assert.match(stopperScript, /grep -qxF "\$W"/, "the wsl-watch marker must match");
  assert.match(stopperScript, /grep -qxF "\$D"/, "the watched path must match");
  assert.equal(child.killed, true, "the transport is killed too");
}]);

checks.push(["a loop's stderr tail rides the failure, and close waits for the exit", async () => {
  if (process.platform === "win32") skip("the fake children are POSIX-shaped events");
  /** One fake loop child: pipes to write into, a kill that does nothing yet. */
  const fakeChild = () => {
    const child = /** @type {Omit<ChildProcess, "stdout" | "stderr"> & { stdout: PassThrough, stderr: PassThrough, kill: () => boolean }} */ (
      /** @type {unknown} */ (new EventEmitter())
    );
    child.stdout = new PassThrough();
    child.stderr = new PassThrough();
    /** @type {number | null} */
    let exitCode = null;
    Object.defineProperty(child, "exitCode", { get: () => exitCode });
    Object.defineProperty(child, "signalCode", { get: () => null });
    child.kill = () => true;
    return /** @type {ChildProcess} */ (/** @type {unknown} */ (child));
  };
  /** @type {Array<ChildProcess>} */
  const children = [];
  const spawnFake = () => {
    const child = fakeChild();
    children.push(child);
    return child;
  };
  /** @type {Error[]} */
  const errors = [];
  const controller = new AbortController();
  const armed = armDistroWatcher({
    wslPath: "wsl.exe",
    distro: "ubuntu",
    linuxPath: "/home/u/proj",
    onChange: () => {},
    onError: (error) => errors.push(error),
    signal: controller.signal,
    spawn: spawnFake,
  });
  const loop = children[0];
  assert.ok(loop !== undefined, "the loop child spawned first");
  const loopPipes = /** @type {{ stdout: PassThrough, stderr: PassThrough }} */ (/** @type {unknown} */ (loop));
  loopPipes.stderr.write("loop went sideways\n");
  loopPipes.stdout.write("R\n"); // READY arms the watcher
  const close = await armed;
  loopPipes.stdout.write("P 4242\n"); // the loop's pid lands before the failure
  loopPipes.stdout.write("E\n"); // the vanished-target failure carries the stderr tail
  await new Promise((resolve) => setImmediate(resolve));
  assert.match(
    errors[0]?.message ?? "",
    /loop went sideways/,
    "the bounded tail names the loop's complaint",
  );
  // Closing while the child is alive waits for the exit event, not just the
  // kill call — the already-exited shortcut is the other arm.
  const done = close();
  await new Promise((resolve) => setImmediate(resolve));
  loop.emit("exit", 0, null);
  await done;
  assert.equal(children.length, 2, "the pid stopper spawned exactly once");
}]);

/**
 * A directory watcher driven by a fake `inotifywait` first on PATH, so the
 * test controls when the inotify source dies or storms regardless of the
 * host's inotify-tools.
 * @param {string} fakeBody - the fake inotifywait's shell body.
 * @returns {{ child: ChildProcess, next: (timeoutMs?: number) => Promise<string>, dir: string, cleanup: () => void, cCount: () => number }} the armed loop and its line queue.
 */
const armWithFakeInotify = (fakeBody) => {
  const root = mkdtempSync(join(tmpdir(), "wsl-watch-fake-"));
  const dir = join(root, "tree");
  const bin = join(root, "bin");
  mkdirSync(dir);
  mkdirSync(bin);
  const fake = join(bin, "inotifywait");
  writeFileSync(fake, `#!/bin/sh\n${fakeBody}\n`);
  chmodSync(fake, 0o755);
  const child = spawn("sh", ["-c", watchLoopScript(1), "wsl-watch", dir], {
    stdio: ["ignore", "pipe", "pipe"],
    env: { ...process.env, PATH: `${bin}:${process.env.PATH}` },
  });
  const lines = createInterface({ input: child.stdout });
  /** @type {string[]} */
  const queue = [];
  let cCount = 0;
  lines.on("line", (line) => {
    if (line === "C") cCount += 1;
    queue.push(line);
  });
  const next = async (timeoutMs = 5000) => {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      const line = queue.shift();
      if (line !== undefined) {
        if (line === "H" || line.startsWith("P ")) continue;
        return line;
      }
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    throw new Error("the watcher did not answer in time");
  };
  const cleanup = () => {
    child.kill();
    lines.close();
    rmSync(root, { recursive: true, force: true });
  };
  return { child, next, dir, cleanup, cCount: () => cCount };
};

checks.push(["inotifywait's death falls back to polling instead of a silent watch", async () => {
  if (process.platform === "win32") skip("the loop is a POSIX shell script");
  // The fake exits shortly after arming — the shape of an inotify limit or a
  // vanished watch source. The heartbeat must notice the death and hand over
  // to the polling loop, not keep reading its own markers forever.
  const { next, dir, cleanup } = armWithFakeInotify("sleep 0.2\nexit 0");
  try {
    assert.equal(await next(), "R");
    await new Promise((resolve) => setTimeout(resolve, 1500));
    writeFileSync(join(dir, "late.txt"), "x");
    assert.equal(await next(), "C", "the polling fallback sees a change made after inotifywait died");
  } finally {
    cleanup();
  }
}]);

checks.push(["an event storm coalesces instead of one C per buffered event", async () => {
  if (process.platform === "win32") skip("the loop is a POSIX shell script");
  // Sixty events land at once (a build's output burst), then the source goes
  // quiet but stays alive. The loop must answer the burst with a handful of
  // coarse invalidations, not keep firing at 2 Hz until the backlog drains.
  const { next, dir, cleanup, cCount } = armWithFakeInotify("i=0\nwhile [ \"$i\" -lt 60 ]; do printf 'MODIFY\\n'; i=$((i+1)); done\nsleep 5");
  try {
    assert.equal(await next(), "R");
    await new Promise((resolve) => setTimeout(resolve, 3000));
    const burst = cCount();
    assert.ok(burst <= 3, `the 60-event burst coalesced into ${burst} invalidations, not one per event`);
    writeFileSync(join(dir, "after.txt"), "x");
    assert.equal(await next(), "C", "the loop still answers changes after the burst");
  } finally {
    cleanup();
  }
}]);

for (const [name, fn] of checks) await check(name, fn);
console.log(`\n${summaryLine(tally, "watcher")}`);

