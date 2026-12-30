/**
 * Tests for the WSL PTC stdio multiplexer: frame codec, bwrap env injection,
 * the host-side bridge (fake launcher), the real launcher end to end on a
 * POSIX host, and the staging helpers.
 *
 *   node --test test/ptc-wsl-bridge.test.mjs
 */
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { EventEmitter } from "node:events";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import test, { mock } from "node:test";
import { Context } from "@deepseek-ai/cordis";
import {
  FRAME_CONTROL,
  FRAME_CONTROL_EOF,
  FRAME_EXIT,
  FRAME_HOST_CONTROL,
  FRAME_HOST_CONTROL_END,
  FRAME_HOST_TERMINATE,
  FRAME_SPAWN_ERROR,
  FRAME_STDERR,
  FRAME_STDOUT,
  PTC_BRIDGE_MAGIC,
  PTC_FRAME_HEADER_BYTES,
  PTC_WRITE_CHUNK_BYTES,
  WSL_PTC_LAUNCHER_DIGEST,
  WSL_PTC_LAUNCHER_SOURCE,
  createPtcFrameDecoder,
  encodePtcFrame,
  injectBwrapControlEnv,
} from "../lib/ptc-wsl-launcher.js";
import { WSL_PTC_ACTIVE_SYMBOL, isWslPtcRuntimeActive, markWslPtcRuntimeActive, spawnWslPtcBridgeProcess } from "../lib/ptc-wsl-bridge.js";
import {
  ptcAssetCacheScript,
  resolveDefaultPtcProcessPath,
  stagePtcLauncher,
  stagePtcProcess,
  validatePtcProcessBundle,
} from "../lib/ptc-wsl-stage.js";

const MAGIC = Buffer.from(PTC_BRIDGE_MAGIC, "utf8");
const json = (/** @type {unknown} */ value) => Buffer.from(JSON.stringify(value), "utf8");

/** Collect decoded frames and errors. */
function collect(/** @type {number | undefined} */ maxFrameBytes) {
  /** @type {Array<[number, string]>} */
  const frames = [];
  /** @type {Error[]} */
  const errors = [];
  const decoder = createPtcFrameDecoder({
    ...(maxFrameBytes === undefined ? {} : { maxFrameBytes }),
    onFrame: (type, payload) => frames.push([type, payload.toString("utf8")]),
    onError: (error) => errors.push(error),
  });
  return { frames, errors, decoder };
}

test("encodePtcFrame lays out type, big-endian length, and payload", () => {
  const frame = encodePtcFrame(FRAME_STDOUT, Buffer.from("hi"));
  assert.equal(frame.length, PTC_FRAME_HEADER_BYTES + 2);
  assert.equal(frame.readUInt8(0), FRAME_STDOUT);
  assert.equal(frame.readUInt32BE(1), 2);
  assert.equal(frame.subarray(PTC_FRAME_HEADER_BYTES).toString(), "hi");
  assert.equal(encodePtcFrame(FRAME_EXIT).length, PTC_FRAME_HEADER_BYTES, "payload defaults to empty");
  assert.throws(() => encodePtcFrame(-1), /invalid frame type/u);
  assert.throws(() => encodePtcFrame(256), /invalid frame type/u);
  assert.throws(() => encodePtcFrame(1.5), /invalid frame type/u);
  assert.throws(() => encodePtcFrame(FRAME_STDOUT, Buffer.alloc(9), 8), /exceeds limit/u);
});

test("the frame decoder tolerates arbitrary chunk splits and reports malformed streams once", () => {
  const stream = Buffer.concat([
    encodePtcFrame(FRAME_STDOUT, Buffer.from("alpha")),
    encodePtcFrame(FRAME_CONTROL_EOF),
    encodePtcFrame(FRAME_STDERR, Buffer.from("beta")),
  ]);
  const whole = collect(undefined);
  whole.decoder.push(stream);
  whole.decoder.end();
  assert.deepEqual(whole.frames, [[FRAME_STDOUT, "alpha"], [FRAME_CONTROL_EOF, ""], [FRAME_STDERR, "beta"]]);
  assert.deepEqual(whole.errors, []);

  const bytewise = collect(undefined);
  for (const byte of stream) bytewise.decoder.push(Uint8Array.of(byte));
  bytewise.decoder.push(new Uint8Array(0));
  bytewise.decoder.end();
  assert.deepEqual(bytewise.frames, whole.frames);

  const truncated = collect(undefined);
  truncated.decoder.push(stream.subarray(0, 8));
  truncated.decoder.end();
  assert.equal(truncated.errors.length, 1);
  assert.match(truncated.errors[0]?.message ?? "", /truncated|incomplete/iu);
  truncated.decoder.push(stream);
  truncated.decoder.end();
  assert.equal(truncated.errors.length, 1, "a failed decoder stays failed");

  const oversize = collect(4);
  const header = Buffer.alloc(PTC_FRAME_HEADER_BYTES);
  header.writeUInt8(FRAME_STDOUT, 0);
  header.writeUInt32BE(5, 1);
  oversize.decoder.push(header);
  assert.equal(oversize.errors.length, 1);
  assert.match(oversize.errors[0]?.message ?? "", /exceeds/u);

  const clean = collect(undefined);
  clean.decoder.end();
  assert.deepEqual(clean.errors, [], "ending on a frame boundary is not an error");
});

test("injectBwrapControlEnv adds the control marker only to bwrap argv before the separator", () => {
  const plain = ["node", "child.js"];
  assert.deepEqual(injectBwrapControlEnv(plain), plain);
  assert.notEqual(injectBwrapControlEnv(plain), plain, "returns a copy");
  assert.deepEqual(injectBwrapControlEnv([]), []);
  assert.deepEqual(injectBwrapControlEnv(["bwrap", "--unshare-pid"]), ["bwrap", "--unshare-pid"], "no separator, no injection");
  assert.deepEqual(
    injectBwrapControlEnv(["/usr/bin/bwrap", "--proc", "/proc", "--", "node", "x.js"]),
    ["/usr/bin/bwrap", "--proc", "/proc", "--setenv", "DSH_SUBPROCESS_CONTROL", "pipe", "--", "node", "x.js"],
  );
  const already = ["bwrap", "--setenv", "DSH_SUBPROCESS_CONTROL", "pipe", "--", "node"];
  assert.deepEqual(injectBwrapControlEnv(already), already);
  assert.deepEqual(
    injectBwrapControlEnv(["bwrap", "--setenv", "DSH_SUBPROCESS_CONTROL", "--", "node"]),
    ["bwrap", "--setenv", "DSH_SUBPROCESS_CONTROL", "--setenv", "DSH_SUBPROCESS_CONTROL", "pipe", "--", "node"],
    "a dangling --setenv name without a value is not a declaration",
  );
});

test("the launcher source is a stable, digest-addressed ES module", () => {
  assert.match(WSL_PTC_LAUNCHER_DIGEST, /^[0-9a-f]{64}$/u);
  assert.ok(WSL_PTC_LAUNCHER_SOURCE.includes(JSON.stringify(PTC_BRIDGE_MAGIC)));
  assert.ok(WSL_PTC_LAUNCHER_SOURCE.endsWith("\n"));
});

/** A fake `wsl.exe` child whose stdout the test scripts. */
function fakeChild() {
  const child = /** @type {any} */ (new EventEmitter());
  child.stdin = new PassThrough();
  child.stdout = new PassThrough();
  child.stderr = new PassThrough();
  child.killed = [];
  child.kill = (/** @type {string} */ signal) => {
    child.killed.push(signal);
    return true;
  };
  /** @type {Buffer[]} */
  child.stdinChunks = [];
  child.stdin.on("data", (/** @type {Buffer} */ chunk) => child.stdinChunks.push(chunk));
  return child;
}

/** Decode every frame the host wrote to the fake launcher's stdin. */
function stdinFrames(/** @type {any} */ child) {
  const out = collect(undefined);
  out.decoder.push(Buffer.concat(child.stdinChunks));
  return out.frames;
}

/** Spawn the bridge over a fake child, returning both. */
function bridge(/** @type {Record<string, unknown>} */ extra = {}) {
  const child = fakeChild();
  /** @type {{ command?: string, args?: readonly string[], options?: any }} */
  const seen = {};
  const handle = spawnWslPtcBridgeProcess({
    wslPath: "wsl.exe",
    distro: "Ubuntu",
    linuxCwd: "/home/u/proj",
    linuxNodePath: "/usr/bin/node",
    stagedLauncherPath: "/home/u/.cache/dsh-wsl/ptc/launcher/x/launcher.mjs",
    childArgv: ["bwrap", "--", "node", "process.js", "1024"],
    spawnProcess: (command, args, options) => {
      seen.command = command;
      seen.args = args;
      seen.options = options;
      return child;
    },
    ...extra,
  });
  return { child, handle, seen };
}

const tick = () => new Promise((resolve) => setImmediate(resolve));

test("the bridge starts wsl.exe with the launcher argv and a pinned environment", () => {
  const { handle, seen, child } = bridge({ graceMs: 1234.9, hostCwd: "/tmp" });
  assert.equal(seen.command, "wsl.exe");
  const args = [...(seen.args ?? [])];
  assert.deepEqual(args.slice(0, 4), ["-d", "Ubuntu", "--cd", "/home/u/proj"]);
  assert.deepEqual(args.slice(4, 6), ["--exec", "/usr/bin/node"]);
  assert.ok(args.includes("/home/u/.cache/dsh-wsl/ptc/launcher/x/launcher.mjs"));
  assert.equal(args[args.indexOf("--grace-ms") + 1], "1234");
  assert.deepEqual(args.slice(args.indexOf("--") + 1), ["bwrap", "--", "node", "process.js", "1024"]);
  assert.equal(seen.options.windowsHide, true);
  assert.equal(seen.options.cwd, "/tmp");
  assert.equal(seen.options.env.WSL_UTF8, "1");
  assert.equal(seen.options.env.WSLENV, "");
  child.emit("close", 0, null);
  void handle.done.catch(() => {});
});

test("an empty distro falls back to the default WSL distro", () => {
  const { seen, child, handle } = bridge({ distro: "" });
  assert.ok(!(seen.args ?? []).includes("-d"));
  child.emit("close", 0, null);
  void handle.done.catch(() => {});
});

test("framed output, control traffic, and the exit frame reach the handle", async () => {
  const { child, handle } = bridge();
  /** @type {string[]} */
  const control = [];
  handle.control.on("data", (/** @type {Buffer} */ chunk) => control.push(chunk.toString()));
  const stdoutChunks = /** @type {string[]} */ ([]);
  const stderrChunks = /** @type {string[]} */ ([]);
  handle.stdout.on("data", (/** @type {Buffer} */ c) => stdoutChunks.push(c.toString()));
  handle.stderr.on("data", (/** @type {Buffer} */ c) => stderrChunks.push(c.toString()));
  const wire = Buffer.concat([
    MAGIC,
    encodePtcFrame(FRAME_STDOUT, Buffer.from("out")),
    encodePtcFrame(FRAME_STDERR, Buffer.from("err")),
    encodePtcFrame(FRAME_CONTROL, Buffer.from("{\"a\":1}\n")),
  ]);
  // Split mid-banner and mid-frame to exercise reassembly.
  child.stdout.write(wire.subarray(0, 3));
  child.stdout.write(wire.subarray(3, 20));
  child.stdout.write(wire.subarray(20));
  child.stdout.write(Buffer.concat([
    encodePtcFrame(FRAME_CONTROL_EOF),
    encodePtcFrame(FRAME_EXIT, json({ code: 3, signal: null })),
  ]));
  const outcome = await handle.done;
  assert.deepEqual(outcome, { exitCode: 3, signal: null });
  await tick();
  assert.equal(stdoutChunks.join(""), "out");
  assert.equal(stderrChunks.join(""), "err");
  assert.equal(control.join(""), "{\"a\":1}\n");
  child.emit("close", 0, null);
  assert.equal(await handle.waitForExit(), true);
});

test("a signal exit and a malformed exit payload degrade to a null status", async () => {
  const signaled = bridge();
  signaled.child.stdout.write(Buffer.concat([MAGIC, encodePtcFrame(FRAME_EXIT, json({ code: null, signal: "SIGKILL" }))]));
  assert.deepEqual(await signaled.handle.done, { exitCode: null, signal: "SIGKILL" });

  const garbage = bridge();
  garbage.child.stdout.write(Buffer.concat([MAGIC, encodePtcFrame(FRAME_EXIT, Buffer.from("not json"))]));
  assert.deepEqual(await garbage.handle.done, { exitCode: null, signal: null });

  const array = bridge();
  array.child.stdout.write(Buffer.concat([MAGIC, encodePtcFrame(FRAME_EXIT, json([1]))]));
  assert.deepEqual(await array.handle.done, { exitCode: null, signal: null });
});

test("a spawn-error frame rejects done and keeps the errno fields", async () => {
  const { child, handle } = bridge();
  child.stdout.write(Buffer.concat([
    MAGIC,
    encodePtcFrame(FRAME_SPAWN_ERROR, json({ message: "spawn bwrap ENOENT", code: "ENOENT", errno: -2, syscall: "spawn bwrap", path: "bwrap" })),
  ]));
  await assert.rejects(handle.done, (/** @type {any} */ error) => {
    assert.equal(error.message, "spawn bwrap ENOENT");
    assert.equal(error.code, "ENOENT");
    assert.equal(error.errno, -2);
    assert.equal(error.syscall, "spawn bwrap");
    assert.equal(error.path, "bwrap");
    return true;
  });

  const plain = bridge();
  plain.child.stdout.write(Buffer.concat([MAGIC, encodePtcFrame(FRAME_SPAWN_ERROR, Buffer.from("boom text"))]));
  await assert.rejects(plain.handle.done, /boom text/u);

  const empty = bridge();
  empty.child.stdout.write(Buffer.concat([MAGIC, encodePtcFrame(FRAME_SPAWN_ERROR, json({ message: "" }))]));
  await assert.rejects(empty.handle.done, /child failed to spawn/u);

  const blank = bridge();
  blank.child.stdout.write(Buffer.concat([MAGIC, encodePtcFrame(FRAME_SPAWN_ERROR, Buffer.from("   "))]));
  await assert.rejects(blank.handle.done, /child failed to spawn/u);
});

test("a wrong banner, an unknown frame, and a decoder error each fail the handle", async () => {
  const banner = bridge();
  banner.child.stdout.write(Buffer.from("Welcome to WSL!\n"));
  await assert.rejects(banner.handle.done, /unexpected launcher banner/u);

  const unknown = bridge();
  unknown.child.stdout.write(Buffer.concat([MAGIC, encodePtcFrame(0x7f, Buffer.from("x"))]));
  await assert.rejects(unknown.handle.done, /unknown frame type 0x7f/u);

  const oversize = bridge({ maxFrameBytes: 4 });
  const header = Buffer.alloc(PTC_FRAME_HEADER_BYTES);
  header.writeUInt8(FRAME_STDOUT, 0);
  header.writeUInt32BE(100, 1);
  oversize.child.stdout.write(Buffer.concat([MAGIC, header]));
  await assert.rejects(oversize.handle.done, /exceeds/u);

  const truncated = bridge();
  truncated.child.stdout.write(Buffer.concat([MAGIC, encodePtcFrame(FRAME_STDOUT, Buffer.from("abc")).subarray(0, 6)]));
  truncated.child.stdout.end();
  await assert.rejects(truncated.handle.done);
});

test("the launcher closing early reports where it died, with the stderr tail", async () => {
  const beforeBanner = bridge();
  beforeBanner.child.stderr.write("wsl: cannot find node\n");
  await tick();
  beforeBanner.child.emit("close", 127, null);
  await assert.rejects(beforeBanner.handle.done, /exited before sending protocol banner \(code 127, signal null\): wsl: cannot find node/u);

  const afterBanner = bridge();
  afterBanner.child.stdout.write(MAGIC);
  await tick();
  afterBanner.child.emit("close", null, "SIGTERM");
  await assert.rejects(afterBanner.handle.done, /without exit frame \(code null, signal SIGTERM\)/u);
});

test("a process error rejects done and releases waitForExit", async () => {
  const { child, handle } = bridge();
  child.emit("error", new Error("spawn wsl.exe ENOENT"));
  await assert.rejects(handle.done, /spawn wsl\.exe ENOENT/u);
  assert.equal(await handle.waitForExit(), true);

  const nonError = bridge();
  nonError.child.emit("error", "plain failure");
  await assert.rejects(nonError.handle.done, /plain failure/u);
});

test("control writes are chunked into host-control frames and respect closed pipes", async () => {
  const { child, handle } = bridge();
  const big = Buffer.alloc(PTC_WRITE_CHUNK_BYTES * 2 + 10, 0x61);
  await new Promise((resolve, reject) => handle.control.write(big, (error) => (error ? reject(error) : resolve(undefined))));
  const frames = child.stdinChunks.length === 0 ? [] : stdinFrames(child);
  assert.equal(frames.length, 3);
  assert.ok(frames.every(([type]) => type === FRAME_HOST_CONTROL));
  assert.equal(frames.map(([, body]) => body).join("").length, big.length);

  handle.control.end();
  await new Promise((resolve) => handle.control.once("finish", resolve));
  const withEnd = stdinFrames(child);
  assert.equal(withEnd.at(-1)?.[0], FRAME_HOST_CONTROL_END);

  child.emit("close", 0, null);
  await assert.rejects(handle.done);
  const late = bridge();
  late.child.stdout.write(Buffer.concat([MAGIC, encodePtcFrame(FRAME_EXIT, json({ code: 0, signal: null }))]));
  await late.handle.done;
  late.child.emit("close", 0, null);
  late.handle.control.on("error", () => {});
  await assert.rejects(
    new Promise((resolve, reject) => late.handle.control.write("x", (error) => (error ? reject(error) : resolve(undefined)))),
    /control channel is closed/u,
  );
});

test("a destroyed launcher stdin surfaces as a control write error", async () => {
  const { child, handle } = bridge();
  handle.control.on("error", () => {});
  child.stdin.destroy();
  await assert.rejects(
    new Promise((resolve, reject) => handle.control.write("x", (error) => (error ? reject(error) : resolve(undefined)))),
    /launcher stdin is closed/u,
  );
  const noStdin = bridge();
  noStdin.child.stdin = null;
  noStdin.handle.control.on("error", () => {});
  await assert.rejects(
    new Promise((resolve, reject) => noStdin.handle.control.write("x", (error) => (error ? reject(error) : resolve(undefined)))),
    /stdin is unavailable/u,
  );
});

test("terminate sends one terminate frame and arms a SIGKILL watchdog", () => {
  mock.timers.enable({ apis: ["setTimeout"] });
  try {
    const { child, handle } = bridge({ graceMs: 100 });
    handle.terminate();
    handle.terminate();
    const frames = stdinFrames(child);
    assert.deepEqual(frames.filter(([type]) => type === FRAME_HOST_TERMINATE).length, 1, "terminate is idempotent");
    assert.deepEqual(child.killed, []);
    mock.timers.tick(100 + 1500);
    assert.deepEqual(child.killed, ["SIGKILL"]);
    child.emit("close", null, "SIGKILL");
    void handle.done.catch(() => {});
  } finally {
    mock.timers.reset();
  }
});

test("the watchdog is cleared when the launcher closes and ignores kill failures", () => {
  mock.timers.enable({ apis: ["setTimeout"] });
  try {
    const cleared = bridge({ graceMs: 50 });
    cleared.handle.terminate();
    cleared.child.emit("close", 0, null);
    void cleared.handle.done.catch(() => {});
    mock.timers.tick(5000);
    assert.deepEqual(cleared.child.killed, []);

    const throwing = bridge({ graceMs: 50 });
    throwing.child.kill = () => {
      throw new Error("already gone");
    };
    throwing.handle.terminate();
    mock.timers.tick(5000);
    throwing.child.emit("close", 0, null);
    void throwing.handle.done.catch(() => {});

    const afterClose = bridge();
    afterClose.child.emit("close", 0, null);
    void afterClose.handle.done.catch(() => {});
    afterClose.handle.terminate();
    assert.equal(afterClose.child.stdinChunks.length, 0, "terminate after close writes nothing");
  } finally {
    mock.timers.reset();
  }
});

test("the active marker is ref-counted on the unwrapped root and ignores non-objects", () => {
  assert.equal(isWslPtcRuntimeActive(undefined), false);
  assert.equal(isWslPtcRuntimeActive(null), false);
  assert.equal(isWslPtcRuntimeActive(42), false);
  markWslPtcRuntimeActive(/** @type {any} */ (42))();
  const root = {};
  const child = { root };
  const releaseA = markWslPtcRuntimeActive(child);
  const releaseB = markWslPtcRuntimeActive(root);
  assert.equal(isWslPtcRuntimeActive(child), true);
  assert.equal(isWslPtcRuntimeActive(root), true);
  releaseA();
  releaseA();
  assert.equal(isWslPtcRuntimeActive(root), true);
  releaseB();
  assert.equal(isWslPtcRuntimeActive(root), false);
});

test("the active marker uses Cordis's root symbol without requiring root injection", () => {
  // Regression: inside a running Cordis runtime, reading `ctx.root` on a
  // context proxy throws `cannot get property "root" without inject`, which
  // broke every turn on the ptc-based Layer B preset. A strict proxy models
  // that trap: a string `root` read throws while Cordis's global root symbol
  // and symbol writes stay allowed.
  const strictRoot = {};
  const strictProxy = new Proxy(strictRoot, {
    /** @param {object} target @param {string | symbol} prop @param {unknown} receiver */
    get(target, prop, receiver) {
      if (prop === Symbol.for("cordis.root")) return strictProxy;
      if (prop === "root") throw new Error('cannot get property "root" without inject');
      return Reflect.get(target, prop, receiver);
    },
    /** @param {object} target @param {string | symbol} prop @param {unknown} value */
    set(target, prop, value) { return Reflect.set(target, prop, value, target); },
  });
  const strictChild = new Proxy({}, {
    /** @param {object} _target @param {string | symbol} prop */
    get(_target, prop) {
      if (prop === Symbol.for("cordis.root")) return strictProxy;
      if (prop === "root") throw new Error('cannot get property "root" without inject');
      return undefined;
    },
    /** @param {object} _target @param {string | symbol} _prop @param {unknown} _value */
    set(_target, _prop, _value) { return false; },
  });
  assert.throws(() => /** @type {Record<string, unknown>} */ (strictChild).root, /cannot get property "root" without inject/u);
  const releaseStrict = markWslPtcRuntimeActive(strictChild);
  try {
    assert.equal(isWslPtcRuntimeActive(strictProxy), true, "the marker is visible through the strict root");
    assert.equal(isWslPtcRuntimeActive(strictChild), true);
    assert.equal(/** @type {Record<symbol, unknown>} */ (strictRoot)[WSL_PTC_ACTIVE_SYMBOL], 1, "the count lives on the composition root");
  } finally {
    releaseStrict();
  }
  assert.equal(isWslPtcRuntimeActive(strictProxy), false, "releasing the last holder clears the root marker");
  assert.equal(/** @type {Record<symbol, unknown>} */ (strictRoot)[WSL_PTC_ACTIVE_SYMBOL], undefined);

  // Real Cordis contexts: the symbol root is shared across child scopes.
  const root = new Context();
  const child = root.extend({});
  const release = markWslPtcRuntimeActive(child);
  try {
    assert.equal(isWslPtcRuntimeActive(root), true, "the marker is visible from the root context");
    assert.equal(isWslPtcRuntimeActive(child), true, "and from a child context");
    assert.equal(isWslPtcRuntimeActive(root.extend({})), true, "and from sibling scopes of the same root");
    assert.equal(/** @type {Record<symbol, unknown>} */ (/** @type {unknown} */ (root))[WSL_PTC_ACTIVE_SYMBOL], 1, "the count lives on the composition root");
  } finally {
    release();
  }
  assert.equal(isWslPtcRuntimeActive(root), false, "releasing the last holder clears the root marker");
  assert.equal(/** @type {Record<symbol, unknown>} */ (/** @type {unknown} */ (root))[WSL_PTC_ACTIVE_SYMBOL], undefined);
});

const posixOnly = process.platform === "win32" ? { skip: "the launcher runs inside a POSIX distro" } : {};

test("the real launcher multiplexes fd 7 end to end", posixOnly, async () => {
  const dir = mkdtempSync(join(tmpdir(), "dsh-ptc-launcher-"));
  try {
    const launcher = join(dir, "launcher.mjs");
    const worker = join(dir, "worker.mjs");
    writeFileSync(launcher, WSL_PTC_LAUNCHER_SOURCE);
    writeFileSync(worker, [
      "import { Socket } from 'node:net';",
      "if (process.env.DSH_SUBPROCESS_CONTROL !== 'pipe') process.exit(9);",
      "const control = new Socket({ fd: 7, readable: true, writable: true, allowHalfOpen: true });",
      "process.stdout.write('hello-out');",
      "process.stderr.write('hello-err');",
      "control.on('data', (chunk) => { control.write('ECHO:' + chunk.toString()); });",
      "control.on('end', () => { control.end(); setTimeout(() => process.exit(4), 20); });",
      "control.write('READY');",
      "",
    ].join("\n"));
    const handle = spawnWslPtcBridgeProcess({
      wslPath: "wsl.exe",
      distro: "",
      linuxCwd: dir,
      linuxNodePath: process.execPath,
      stagedLauncherPath: launcher,
      childArgv: [process.execPath, worker],
      graceMs: 500,
      spawnProcess: (_command, args) => {
        const rest = args.slice(args.indexOf(launcher));
        return /** @type {any} */ (spawn(process.execPath, rest, { stdio: ["pipe", "pipe", "pipe"], cwd: dir }));
      },
    });
    let out = "";
    let err = "";
    let control = "";
    handle.stdout.on("data", (/** @type {Buffer} */ c) => { out += c.toString(); });
    handle.stderr.on("data", (/** @type {Buffer} */ c) => { err += c.toString(); });
    handle.control.on("data", (/** @type {Buffer} */ c) => { control += c.toString(); });
    await new Promise((resolve) => {
      const wait = setInterval(() => {
        if (control.includes("READY")) {
          clearInterval(wait);
          resolve(undefined);
        }
      }, 10);
    });
    handle.control.write("PING");
    await new Promise((resolve) => {
      const wait = setInterval(() => {
        if (control.includes("ECHO:PING")) {
          clearInterval(wait);
          resolve(undefined);
        }
      }, 10);
    });
    handle.control.end();
    const outcome = await handle.done;
    assert.deepEqual(outcome, { exitCode: 4, signal: null });
    assert.equal(out, "hello-out");
    assert.equal(err, "hello-err");
    assert.equal(await handle.waitForExit(), true);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("the real launcher reports spawn errors and honours terminate", posixOnly, async () => {
  const dir = mkdtempSync(join(tmpdir(), "dsh-ptc-launcher-"));
  try {
    const launcher = join(dir, "launcher.mjs");
    writeFileSync(launcher, WSL_PTC_LAUNCHER_SOURCE);
    const runLauncher = (/** @type {string[]} */ childArgv) => spawnWslPtcBridgeProcess({
      wslPath: "wsl.exe",
      distro: "",
      linuxCwd: dir,
      linuxNodePath: process.execPath,
      stagedLauncherPath: launcher,
      childArgv,
      graceMs: 200,
      spawnProcess: (_command, args) =>
        /** @type {any} */ (spawn(process.execPath, args.slice(args.indexOf(launcher)), { stdio: ["pipe", "pipe", "pipe"], cwd: dir })),
    });

    const missing = runLauncher(["/nonexistent/dsh-ptc-binary"]);
    await assert.rejects(missing.done, (/** @type {any} */ error) => error.code === "ENOENT");

    const empty = runLauncher([]);
    await assert.rejects(empty.done, /missing child command/u);

    const sleeper = runLauncher([process.execPath, "-e", "setTimeout(() => {}, 60000)"]);
    await tick();
    await new Promise((resolve) => setTimeout(resolve, 150));
    sleeper.terminate();
    const outcome = await sleeper.done;
    assert.equal(outcome.signal, "SIGTERM");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("ptcAssetCacheScript validates its inputs and guards the cache path", () => {
  const digest = "a".repeat(64);
  const script = ptcAssetCacheScript("process", "process.js", digest);
  assert.match(script, /\.cache\/dsh-wsl\/ptc\/process\/a{64}/u);
  assert.match(script, /sha256sum/u);
  assert.match(script, /digest-mismatch/u);
  assert.match(ptcAssetCacheScript("launcher", "launcher.mjs", digest), /ptc\/launcher\//u);
  assert.throws(() => ptcAssetCacheScript("process", "process.js", "xyz"), /Invalid PTC asset sha256/u);
  assert.throws(() => ptcAssetCacheScript("process", "../evil.js", digest), /Invalid PTC asset file name/u);
  assert.throws(() => ptcAssetCacheScript("process", "a b.js", digest), /Invalid PTC asset file name/u);
});

test("validatePtcProcessBundle demands the worker entry symbols", () => {
  validatePtcProcessBundle("openInheritedControlChannel(); runNodeMain();", "p.js");
  validatePtcProcessBundle(Buffer.from("openInheritedControlChannel runNodeMain"), "p.js");
  assert.throws(() => validatePtcProcessBundle("", "p.js"), /not a valid PTC worker bundle/u);
  assert.throws(() => validatePtcProcessBundle("   ", "p.js"), /"p\.js"/u);
  assert.throws(() => validatePtcProcessBundle("runNodeMain only", "p.js"), /openInheritedControlChannel/u);
});

test("resolveDefaultPtcProcessPath prefers the explicit path and reports an unresolvable package", () => {
  assert.equal(resolveDefaultPtcProcessPath({ bootstrapPath: "  /opt/process.js  " }), "/opt/process.js".replace("/opt", "/opt"));
  const dir = mkdtempSync(join(tmpdir(), "dsh-ptc-resolve-"));
  try {
    const anchor = join(dir, "package.json");
    const found = resolveDefaultPtcProcessPath({ bootstrapPath: "", searchAnchors: ["", anchor] });
    assert.equal(typeof found, "string");
  } catch (error) {
    assert.match(/** @type {Error} */ (error).message, /could not resolve @deepseek-ai\/dsh-ptc-runtime-node\/process/u);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("stagePtcProcess hashes, validates, and copies the bundle through the injected runner", async () => {
  /** @type {Array<{ script: string, bytes: Buffer }>} */
  const calls = [];
  const bundle = Buffer.from("// openInheritedControlChannel runNodeMain\n");
  const staged = await stagePtcProcess({
    distro: "Ubuntu",
    bootstrapPath: "/host/process.js",
    readSource: async (path) => {
      assert.equal(path, "/host/process.js");
      return bundle;
    },
    copy: async (script, bytes) => {
      calls.push({ script, bytes });
      return "/home/u/.cache/dsh-wsl/ptc/process/abc/process.js\n";
    },
  });
  assert.equal(staged, "/home/u/.cache/dsh-wsl/ptc/process/abc/process.js");
  assert.equal(calls.length, 1);
 assert.deepEqual(calls[0]?.bytes, bundle);
 assert.match(calls[0]?.script ?? "", /ptc\/process\//u);
  assert.match(calls[0]?.script ?? "", /\/process\.mjs"/u, "the worker is staged as .mjs so Node never re-detects its module format");

  await assert.rejects(
    stagePtcProcess({ distro: "Ubuntu", bootstrapPath: "/host/bad.js", readSource: async () => Buffer.from("nope"), copy: async () => "/x" }),
    /not a valid PTC worker bundle/u,
  );
  await assert.rejects(
    stagePtcProcess({ distro: "Ubuntu", bootstrapPath: "/host/p.js", readSource: async () => bundle, copy: async () => "  \n" }),
    /returned an empty PTC process path/u,
  );
});

test("stagePtcLauncher stages the digest-addressed launcher and honours abort", async () => {
  /** @type {string[]} */
  const scripts = [];
  const path = await stagePtcLauncher({
    distro: "Ubuntu",
    copy: async (script, bytes) => {
      scripts.push(script);
      assert.equal(bytes.toString("utf8"), WSL_PTC_LAUNCHER_SOURCE);
      return "/home/u/.cache/dsh-wsl/ptc/launcher/d/launcher.mjs";
    },
  });
  assert.equal(path, "/home/u/.cache/dsh-wsl/ptc/launcher/d/launcher.mjs");
  assert.ok(scripts[0]?.includes(WSL_PTC_LAUNCHER_DIGEST));
  await assert.rejects(
    stagePtcLauncher({ distro: "Ubuntu", copy: async () => "" }),
    /returned an empty PTC launcher path/u,
  );
});

/** A fake `wsl.exe` (`.mjs` seam) that drains stdin and prints a staged path, logging each run. */
function fakeStagingWsl(/** @type {string} */ dir, /** @type {string} */ name, /** @type {string} */ failMarker) {
  const wslPath = join(dir, name);
  const log = join(dir, `${name}.log`);
  writeFileSync(wslPath, [
    "import { appendFileSync, existsSync } from 'node:fs';",
    `appendFileSync(${JSON.stringify(log)}, 'run\\n');`,
    "process.stdin.resume();",
    "process.stdin.on('end', () => {",
    `  if (existsSync(${JSON.stringify(failMarker)})) { console.error('distro refused the copy'); process.exit(1); }`,
    "  console.log(process.argv.includes('-d') ? '/home/u/.cache/dsh-wsl/ptc/asset/x/file\\n' : '');",
    "});",
    "",
  ].join("\n"));
  const runs = () => (existsSync(log) ? readFileSync(log, "utf8").trim().split("\n").filter(Boolean).length : 0);
  return { wslPath, runs, log };
}

test("the default staging path is single-flight per distro and caches the staged path", async () => {
  const { resetEnvironmentDaemonCacheForTests } = await import("../lib/environment-install-caches.js");
  resetEnvironmentDaemonCacheForTests();
  const dir = mkdtempSync(join(tmpdir(), "dsh-ptc-stage-cache-"));
  try {
    const { wslPath, runs } = fakeStagingWsl(dir, "wsl.mjs", join(dir, "fail"));
    const first = await Promise.all([
      stagePtcLauncher({ distro: "Ubuntu", wslPath }),
      stagePtcLauncher({ distro: "Ubuntu", wslPath }),
      stagePtcLauncher({ distro: "ubuntu", wslPath }),
    ]);
    assert.deepEqual(first, ["/home/u/.cache/dsh-wsl/ptc/asset/x/file", "/home/u/.cache/dsh-wsl/ptc/asset/x/file", "/home/u/.cache/dsh-wsl/ptc/asset/x/file"]);
    assert.equal(runs(), 1, "concurrent callers share one copy");
    assert.equal(await stagePtcLauncher({ distro: "Ubuntu", wslPath }), "/home/u/.cache/dsh-wsl/ptc/asset/x/file");
    assert.equal(runs(), 1, "a settled copy is reused without another distro round trip");

    // A different distro and a different transport are different cache entries.
    await stagePtcLauncher({ distro: "Debian", wslPath });
    const other = fakeStagingWsl(dir, "wsl2.mjs", join(dir, "fail"));
    await stagePtcLauncher({ distro: "Ubuntu", wslPath: other.wslPath });
    assert.equal(runs(), 2);
    assert.equal(other.runs(), 1);
  } finally {
    resetEnvironmentDaemonCacheForTests();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a failed copy is evicted so a retry reaches the distro again, and an aborted caller copies nothing", async () => {
  const { resetEnvironmentDaemonCacheForTests } = await import("../lib/environment-install-caches.js");
  resetEnvironmentDaemonCacheForTests();
  const dir = mkdtempSync(join(tmpdir(), "dsh-ptc-stage-retry-"));
  try {
    const marker = join(dir, "fail");
    const { wslPath, runs } = fakeStagingWsl(dir, "wsl.mjs", marker);
    writeFileSync(marker, "");
    await assert.rejects(stagePtcLauncher({ distro: "Ubuntu", wslPath }), /distro refused the copy|failed/u);
    assert.equal(runs(), 1);
    rmSync(marker);
    assert.equal(await stagePtcLauncher({ distro: "Ubuntu", wslPath }), "/home/u/.cache/dsh-wsl/ptc/asset/x/file");
    assert.equal(runs(), 2, "the failure was not cached");

    const controller = new AbortController();
    controller.abort(new Error("caller went away"));
    resetEnvironmentDaemonCacheForTests();
    await assert.rejects(stagePtcLauncher({ distro: "Ubuntu", wslPath, signal: controller.signal }), /caller went away/u);
    assert.equal(runs(), 2, "an aborted caller never starts a copy");
  } finally {
    resetEnvironmentDaemonCacheForTests();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("stagePtcProcess reads the bundle from disk and stages it through the default transport", async () => {
  const { resetEnvironmentDaemonCacheForTests } = await import("../lib/environment-install-caches.js");
  resetEnvironmentDaemonCacheForTests();
  const dir = mkdtempSync(join(tmpdir(), "dsh-ptc-stage-proc-"));
  try {
    const bundle = join(dir, "process.js");
    writeFileSync(bundle, "// openInheritedControlChannel runNodeMain\n");
    const { wslPath, runs } = fakeStagingWsl(dir, "wsl.mjs", join(dir, "fail"));
    const staged = await stagePtcProcess({ distro: "Ubuntu", wslPath, bootstrapPath: bundle });
    assert.equal(staged, "/home/u/.cache/dsh-wsl/ptc/asset/x/file");
    assert.equal(runs(), 1);
    await assert.rejects(stagePtcProcess({ distro: "Ubuntu", wslPath: join(dir, "missing-wsl.mjs") }), /could not resolve @deepseek-ai\/dsh-ptc-runtime-node\/process/u);
  } finally {
    resetEnvironmentDaemonCacheForTests();
    rmSync(dir, { recursive: true, force: true });
  }
});
