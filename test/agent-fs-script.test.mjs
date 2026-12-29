/**
 * End-to-end checks for the agent script's FS frames, driven over the real
 * wire protocol under the local `sh` — no distro needed, so this runs in CI on
 * Linux and in a WSL checkout alike. Windows skips: the agent targets a POSIX
 * shell, and `test/probe/agent.sh` covers the real `wsl.exe` round trip.
 *
 * Not covered here: the host-side request machinery (`test/agent.test.mjs`
 * fakes that transport) and the adapter that maps these ops onto `ctx.fs`.
 *
 *   node test/agent-fs-script.test.mjs
 */
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { spawn, spawnSync } from "node:child_process";
import { createInterface } from "node:readline";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { AGENT_NAME, PROTOCOL_VERSION, encodeB64, encodeExecFrame, encodeFsFrame, encodeFsbFrame, parseAgentLine } from "../lib/agent-protocol.js";
import { WslAgent } from "../lib/agent.js";
import { closeResident } from "./resident-close.mjs";
import { swallowStdinErrors } from "./child-lifecycle.mjs";

const SCRIPT = fileURLToPath(new URL("../agent/wsl-agent.sh", import.meta.url));
const POSIX = process.platform !== "win32";

let passed = 0;
/**
 * Runs one check now, printing its verdict; a throw fails the process exit code.
 * @param {string} name - the check's name.
 * @param {() => void | Promise<void>} fn - the check's assertions.
 */
const check = async (name, fn) => {
  if (!POSIX) return;
  try {
    await fn();
    passed += 1;
    console.log(`PASS  ${name}`);
  } catch (error) {
    console.log(`FAIL  ${name}\n      ${/** @type {Error} */ (error).message}`);
    process.exitCode = 1;
  }
};

/** @type {Array<[string, () => void | Promise<void>]>} */
const checks = [];

/**
 * The parsed protocol messages `parseAgentLine` returns — typed by the protocol
 * module itself now (`src/agent-protocol.ts`, whose build emits the `.d.ts`
 * these imports resolve).
 * @typedef {import("../lib/agent-protocol.js").HelloMessage} HelloMessage
 * @typedef {import("../lib/agent-protocol.js").ResultMessage} ResultMessage
 * @typedef {import("../lib/agent-protocol.js").AgentErrorMessage} AgentErrorMessage
 * @typedef {import("../lib/agent-protocol.js").AgentMessage} AgentMessage
 */

/** One live agent process over a temp directory, driven frame by frame. */
class Harness {
  /**
   * @param {Record<string, string>} [env] - environment entries laid over the
   *   test's own, for the checks that put a stand-in tool on the PATH.
   */
  constructor(env = {}, scriptPath = SCRIPT) {
    this.dir = mkdtempSync(join(tmpdir(), "wsl-agent-fs-"));
    this.child = spawn("sh", [scriptPath], { stdio: ["pipe", "pipe", "pipe"], env: { ...process.env, ...env } });
    swallowStdinErrors(this.child);
    this.stderr = "";
    this.child.stderr.on("data", (chunk) => {
      this.stderr += chunk.toString("utf8");
    });
    this.lines = createInterface({ input: this.child.stdout });
    /** @type {string[]} */
    this.queue = [];
    /** @type {Array<{ resolve: (line: string) => void, reject: (error: Error) => void }>} */
    this.waiters = [];
    /** @type {Error | null} */
    this.closedError = null;
    this.n = 0;
    /** @param {Error} error */
    const failWaiters = (error) => {
      if (this.closedError === null) this.closedError = error;
      while (this.waiters.length > 0) {
        this.waiters.shift()?.reject(this.closedError);
      }
    };
    this.lines.on("line", (line) => {
      const waiter = this.waiters.shift();
      if (waiter) waiter.resolve(line);
      else this.queue.push(line);
    });
    this.lines.on("close", () => {
      const detail = this.stderr.trim();
      const suffix = detail.length > 0 ? `: ${detail}` : "";
      failWaiters(new Error(`agent stdout closed (exitCode=${String(this.child.exitCode)}, signal=${String(this.child.signalCode)})${suffix}`));
    });
    this.child.on("error", (error) => {
      failWaiters(error instanceof Error ? error : new Error(String(error)));
    });
  }

  nextLine() {
    const queued = this.queue.shift();
    if (queued !== undefined) return Promise.resolve(queued);
    if (this.closedError !== null) return Promise.reject(this.closedError);
    return new Promise((resolve, reject) => {
      this.waiters.push({ resolve, reject });
    });
  }

  /** @returns {Promise<string>} the HELLO line, with its version asserted. */
  async hello() {
    const line = await this.nextLine();
    const message = /** @type {HelloMessage} */ (parseAgentLine(line));
    assert.equal(message.type, "hello");
    assert.equal(message.name, AGENT_NAME);
    assert.equal(message.version, PROTOCOL_VERSION);
    // The digest is the script's own content identity; against the real file
    // it must be exactly what a hash of that file reports.
    const expected = createHash("sha256").update(readFileSync(SCRIPT)).digest("hex");
    assert.equal(message.digest, expected);
    return line;
  }

  /**
   * Writes one FS frame and hands back its request id.
   * @param {string} op - the FS op name.
   * @param {string[]} args - the op's wire arguments.
   * @returns {string} the request id the RES will carry.
   */
  fs(op, args) {
    const id = `t${this.n++}`;
    for (const line of encodeFsFrame({ id, op, args, timeoutMs: 30000 })) this.child.stdin.write(`${line}\n`);
    return id;
  }

  /**
   * Send one FS op and resolve with its RES result.
   * @param {string} op - the FS op name.
   * @param {string[]} args - the op's wire arguments.
   * @returns {Promise<ResultMessage & { reason?: string }>} the RES message for this request.
   */
  async call(op, args) {
    const id = this.fs(op, args);
    for (;;) {
      const message = /** @type {AgentMessage} */ (parseAgentLine(await this.nextLine()));
      if (message.type === "fsError" && message.id === id) {
        // Project protocol 7's structured refusal onto the RES shape the
        // existing assertions parse.
        return {
          type: /** @type {const} */ ("result"),
          id,
          exitCode: 1,
          stdout: Buffer.alloc(0),
          stderr: Buffer.from(message.message),
          truncated: { stdout: false, stderr: false },
          reason: message.reason,
        };
      }
      if (message.type !== "result" || message.id !== id) continue;
      return message;
    }
  }

  /**
   * @param {ResultMessage & { reason?: string }} result - the failed RES.
   * @returns {{reason: string, message: string}} the parsed failure.
   */
  static fsFailure(result) {
    return { reason: result.reason ?? "", message: result.stderr.toString("utf8") };
  }

  async close() {
    await closeResident(this.child, this.dir);
  }
}

/** A distro-independent assertion: agent times arrive as `seconds.frac`. */
const TIME_SHAPE = /^\d+(\.\d+)?$/;

/**
 * Runs one EXEC frame through the harness and returns its RES.
 * @param {Harness} agent - the live harness.
 * @param {string[]} argv - the command to run.
 * @param {{ timeoutMs?: number, maxOutputBytes?: number }} [options] - the frame knobs.
 * @returns {Promise<ResultMessage>} the RES line.
 */
const runExec = async (agent, argv, { timeoutMs = 0, maxOutputBytes = 0 } = {}) => {
  const id = `x${agent.n++}`;
  for (const line of encodeExecFrame({ id, cwd: "/", argv, timeoutMs, maxOutputBytes })) agent.child.stdin.write(`${line}\n`);
  for (;;) {
    const message = /** @type {AgentMessage} */ (parseAgentLine(await agent.nextLine()));
    if (message.type === "result" && message.id === id) return message;
  }
};

checks.push(["a listing whose directory loses an entry mid-way still answers", async () => {
  // `find` names an entry that vanished between the directory read and its
  // own stat on stderr and exits 1. The directory is still there and every
  // other entry is in the records: that listing is the right answer, not a
  // failure (the native agent skips the entry for the same reason).
  const bin = mkdtempSync(join(tmpdir(), "wsl-agent-find-"));
  const agent = new Harness({ PATH: `${bin}${process.env.PATH === undefined ? "" : `:${process.env.PATH}`}` });
  try {
    await agent.hello();
    const record = "printf 'f\\t1\\t1\\t2\\t1.0\\t1.0\\t/d/survivor\\0'\n";
    writeFileSync(join(bin, "find"), `#!/bin/sh\n${record}printf "find: '/d/vanished': No such file or directory\\n" >&2\nexit 1\n`, { mode: 0o755 });
    const result = await agent.call("list", [agent.dir]);
    assert.equal(result.exitCode, 0, `a vanished entry must not fail the listing: ${result.stderr.toString("utf8")}`);
    assert.match(result.stdout.toString("latin1"), /\/d\/survivor/, "the entries that are there are listed");
    // Any other diagnostic is still the listing's own failure.
    writeFileSync(join(bin, "find"), `#!/bin/sh\nprintf "find: '/d/locked': Permission denied\\n" >&2\nexit 1\n`, { mode: 0o755 });
    const refused = await agent.call("list", [agent.dir]);
    assert.equal(refused.exitCode, 1);
    assert.equal(Harness.fsFailure(refused).reason, "perm");
  } finally {
    await agent.close();
    rmSync(bin, { recursive: true, force: true });
  }
}]);

checks.push(["HELLO opens the protocol at the host's version", async () => {
  const agent = new Harness();
  try {
    await agent.hello();
  } finally {
    await agent.close();
  }
}]);

checks.push(["a cancelled write waiting behind a shell command never runs", async () => {
  const dir = mkdtempSync(join(tmpdir(), "wsl-agent-queued-cancel-"));
  const marker = join(dir, "release");
  const target = join(dir, "target");
  const agent = new WslAgent({
    distro: "local",
    scriptPath: SCRIPT,
    idleMs: 0,
    signalable: false,
    spawnTransport: () => spawn("sh", [SCRIPT], { stdio: ["pipe", "pipe", "pipe"] }),
  });
  try {
    const running = agent.exec({ cwd: dir, argv: ["sh", "-c", "while [ ! -e \"$1\" ]; do sleep 0.02; done", "sh", marker] });
    const deadline = Date.now() + 5000;
    while (![...agent.pending.values()].some((request) => request.started)) {
      assert.ok(Date.now() < deadline, "the shell command must start");
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    const controller = new AbortController();
    const write = agent.fs({ op: "write", args: [target, "644", "replace", "-", "unexpected"], signal: controller.signal });
    const queueDeadline = Date.now() + 5000;
    while (agent.pending.size < 2) {
      assert.ok(Date.now() < queueDeadline, "the write must enter the queue");
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    controller.abort(new Error("cancelled"));
    await assert.rejects(write, /cancelled/);
    writeFileSync(marker, "");
    assert.equal((await running).exitCode, 0);
    assert.equal((await agent.fs({ op: "stat", args: [dir] })).exitCode, 0);
    assert.equal(existsSync(target), false);
  } finally {
    writeFileSync(marker, "");
    await agent.close();
    rmSync(dir, { recursive: true, force: true });
  }
}]);

checks.push(["a failed op answers with the structured FSERR line (protocol 7)", async () => {
  const agent = new Harness();
  try {
    await agent.hello();
    const id = agent.fs("stat", [join(agent.dir, "does-not-exist")]);
    for (;;) {
      const line = await agent.nextLine();
      if (line.startsWith(`FSERR|${id}|`)) {
        const [, , reason, encoded] = line.split("|");
        assert.equal(reason, "notfound");
        assert.match(Buffer.from(encoded, "base64").toString("utf8"), /(No such file|not found|cannot stat)/);
        break;
      }
      assert.ok(!line.startsWith(`RES|${id}|`), "a failed op does not also answer with a RES");
    }
  } finally {
    await agent.close();
  }
}]);

checks.push(["stat of a missing path fails with the FSERR notfound reason", async () => {
  const agent = new Harness();
  try {
    await agent.hello();
    const result = await agent.call("stat", [join(agent.dir, "nope")]);
    assert.equal(result.exitCode, 1);
    const failure = Harness.fsFailure(result);
    assert.equal(failure.reason, "notfound");
    assert.match(failure.message, /No such file|not found/);
  } finally {
    await agent.close();
  }
}]);

checks.push(["write replace publishes content through a staging dir that is cleaned up", async () => {
  const agent = new Harness();
  try {
    await agent.hello();
    const target = join(agent.dir, "a.txt");
    const result = await agent.call("write", [target, "644", "replace", "-", "alpha\n"]);
    assert.equal(result.exitCode, 0, result.stderr.toString("utf8"));
    assert.equal(readdirSync(agent.dir).filter((name) => name.includes(".tmpdir")).length, 0, "staging dir must be gone");
    const stat = await agent.call("stat", [target]);
    const [type, mode, size] = stat.stdout.toString("utf8").split("\t");
    assert.equal(type, "f");
    assert.ok(mode !== undefined && size !== undefined, "the stat record is complete");
    assert.equal(parseInt(mode, 8) & 0o777, 0o644, "the mode field is octal text");
    assert.equal(Number(size), "alpha\n".length);
  } finally {
    await agent.close();
  }
}]);

checks.push(["boot sweep leaves a live sibling's temp dir alone and takes a dead pid's", async () => {
  const scratch = mkdtempSync(join(tmpdir(), "wsl-agent-sweep-"));
  try {
    // This test process is the live sibling: its pid is running, so its dir
    // must survive even when nothing inside moved for hours (a resident can
    // sit idle far longer than the mtime window).
    const live = join(scratch, `wsl-agent.${process.pid}.LLLLLL`);
    mkdirSync(live);
    const marker = join(live, "marker");
    writeFileSync(marker, "x");
    const dead = spawnSync(process.execPath, ["-e", ""]);
    assert.ok(dead.pid !== undefined, "the reaped child reports its pid");
    const orphan = join(scratch, `wsl-agent.${dead.pid}.MMMMMM`);
    mkdirSync(orphan);
    const legacy = join(scratch, "wsl-agent.legacy");
    mkdirSync(legacy);
    const old = new Date(Date.now() - 2 * 60 * 60 * 1000);
    for (const p of [live, marker, orphan, legacy]) utimesSync(p, old, old);
    const agent = new Harness({ TMPDIR: scratch, DSH_AGENT_RUN_DIR: scratch });
    try {
      await agent.hello();
      assert.equal(existsSync(live), true, "a live pid's dir survives the boot sweep");
      assert.equal(existsSync(orphan), false, "a dead pid's stale dir is swept");
      assert.equal(existsSync(legacy), false, "an old-pattern stale dir falls back to the mtime rule");
    } finally {
      await agent.close();
    }
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}]);

checks.push(["a cancelled write leaves no staging dir behind", async () => {
  // A stand-in base64 that pauses before every decode widens the window
  // between the staging mkdir and the content landing in it, so the cancel
  // deterministically arrives mid-write.
  const shimDir = mkdtempSync(join(tmpdir(), "wsl-agent-shim-"));
  const realBase64 = spawnSync("sh", ["-c", "command -v base64"], { encoding: "utf8" }).stdout.trim();
  assert.ok(realBase64.length > 0, "the host has a real base64");
  writeFileSync(join(shimDir, "base64"), `#!/bin/sh\n[ "\${1:-}" = "-d" ] && sleep 0.4\nexec '${realBase64}' "$@"\n`, { mode: 0o755 });
  const agent = new Harness({ PATH: `${shimDir}:${process.env.PATH ?? ""}` });
  try {
    await agent.hello();
    const target = join(agent.dir, "big.txt");
    const id = agent.fs("write", [target, "644", "replace", "-", "x".repeat(1024 * 1024)]);
    for (;;) {
      const message = /** @type {AgentMessage} */ (parseAgentLine(await agent.nextLine()));
      if (message.type === "ack" && message.id === id) break;
    }
    const deadline = Date.now() + 15_000;
    let staged = false;
    while (Date.now() < deadline) {
      if (readdirSync(agent.dir).some((name) => name.includes(".tmpdir"))) { staged = true; break; }
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    assert.ok(staged, "precondition: the write reached its staging dir");
    agent.child.kill("SIGUSR1");
    for (;;) {
      const message = /** @type {AgentMessage} */ (parseAgentLine(await agent.nextLine()));
      if ((message.type === "result" || message.type === "fsError") && message.id === id) break;
    }
    assert.equal(readdirSync(agent.dir).filter((name) => name.includes(".tmpdir")).length, 0, "the cancelled write's staging dir must be removed");
  } finally {
    await agent.close();
    rmSync(shimDir, { recursive: true, force: true });
  }
}]);

checks.push(["FS workers run the verified startup snapshot after the source script changes", async () => {
  if (!POSIX) return;
  const scratch = mkdtempSync(join(tmpdir(), "wsl-agent-snapshot-"));
  const copy = join(scratch, "agent.sh");
  copyFileSync(SCRIPT, copy);
  const agent = new Harness({}, copy);
  try {
    await agent.hello();
    // dash reads top-level scripts in 8 KiB chunks; one PING round-trip proves
    // the dispatch loop after HELLO is parsed to EOF before overwriting copy.
    agent.child.stdin.write("PING\n");
    assert.equal((await agent.nextLine()).trim(), "PONG");
    writeFileSync(copy, "printf 'tampered source ran\\n' >&2\nexit 99\n");
    const result = await agent.call("stat", [agent.dir]);
    assert.equal(result.exitCode, 0, "the worker kept running the verified snapshot");
    assert.match(result.stdout.toString(), new RegExp(`^d\\t`, "u"));
  } finally {
    await agent.close();
    rmSync(scratch, { recursive: true, force: true });
  }
}]);

checks.push(["an FS timeout kills a TERM-ignoring descendant of the worker", async () => {
  const shimDir = mkdtempSync(join(tmpdir(), "wsl-agent-shim-"));
  const pidFile = join(shimDir, "stubborn.pid");
  const realBase64 = spawnSync("sh", ["-c", "command -v base64"], { encoding: "utf8" }).stdout.trim();
  assert.ok(realBase64.length > 0, "the host has a real base64");
  // The first decode hangs and leaves a descendant that ignores TERM. The
  // FS worker must own a process group and the timeout's KILL must still land
  // after the worker shell itself has exited.
  writeFileSync(join(shimDir, "base64"), [
    "#!/bin/sh",
    `if [ "\${1:-}" = "-d" ] && [ ! -f '${pidFile}' ]; then`,
    "  sh -c 'trap \"\" TERM; while :; do sleep 1; done' </dev/null >/dev/null 2>&1 &",
    `  printf '%s' "$!" > '${pidFile}'`,
    "  sleep 30",
    "  exit 0",
    "fi",
    `exec '${realBase64}' "$@"`,
    "",
  ].join("\n"), { mode: 0o755 });
  const agent = new Harness({ PATH: `${shimDir}:${process.env.PATH ?? ""}` });
  try {
    await agent.hello();
    const target = join(agent.dir, "stat.txt");
    writeFileSync(target, "x");
    const id = "fs-timeout";
    for (const line of encodeFsFrame({ id, op: "stat", args: [target], timeoutMs: 1000 })) agent.child.stdin.write(`${line}\n`);
    for (;;) {
      const message = /** @type {AgentMessage} */ (parseAgentLine(await agent.nextLine()));
      if ((message.type === "result" || message.type === "fsError") && message.id === id) break;
    }
    const pidDeadline = Date.now() + 8000;
    let pid = Number.NaN;
    while (Date.now() < pidDeadline) {
      try {
        pid = Number(readFileSync(pidFile, "utf8"));
        if (Number.isInteger(pid) && pid > 0) break;
      } catch {
        // The shim writes the file just after spawning the descendant.
      }
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
    assert.ok(Number.isInteger(pid) && pid > 0, "the stubborn descendant started");
    let alive = true;
    const cleanupDeadline = Date.now() + 8000;
    while (Date.now() < cleanupDeadline) {
      try {
        process.kill(pid, 0);
      } catch {
        alive = false;
        break;
      }
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    assert.equal(alive, false, "no TERM-ignoring descendant of the timed-out FS worker may survive the KILL grace");
  } finally {
    await agent.close();
    rmSync(shimDir, { recursive: true, force: true });
  }
}]);

checks.push(["a cwd-failed EXEC consumes its payload so the next frame stays in sync", async () => {
  const agent = new Harness();
  try {
    await agent.hello();
    for (const line of encodeExecFrame({
      id: "badcwd",
      cwd: join(agent.dir, "does-not-exist"),
      argv: ["sh", "-c", "printf should-not-run"],
      timeoutMs: 5000,
      stdin: Buffer.from("SHUTDOWN\n"),
    })) agent.child.stdin.write(`${line}\n`);
    agent.child.stdin.write("PING\n");
    const first = await agent.nextLine();
    const second = await agent.nextLine();
    assert.match(first, /^ERR\|badcwd\|cwd\|/, "the missing cwd is still reported as its own ERR");
    assert.equal(second, "PONG", "the leftover payload lines must not turn into protocol errors or frames");
  } finally {
    await agent.close();
  }
}]);

checks.push(["the shell agent strips NUL bytes from a stdin payload (command substitution)", async () => {
  // Characterization, not aspiration: dash and bash command substitution
  // cannot carry NUL, so the shell backend delivers "a\0b" as "ab". The
  // native agent passes the bytes verbatim — the divergence is documented
  // (LIMITATIONS), and this check pins the shell side's actual behavior.
  const agent = new Harness();
  try {
    await agent.hello();
    const id = `x${agent.n++}`;
    for (const line of encodeExecFrame({ id, cwd: "/", argv: ["cat"], timeoutMs: 0, maxOutputBytes: 0, stdin: Buffer.from("a\0b") })) agent.child.stdin.write(`${line}\n`);
    for (;;) {
      const message = /** @type {AgentMessage} */ (parseAgentLine(await agent.nextLine()));
      if (message.type !== "result" || message.id !== id) continue;
      assert.equal(message.exitCode, 0, message.stderr.toString("utf8"));
      assert.equal(message.stdout.toString("latin1"), "ab", "the NUL byte does not survive the shell backend");
      break;
    }
  } finally {
    await agent.close();
  }
}]);

checks.push(["write no-replace refuses an existing target with the exists reason and keeps its content", async () => {
  const agent = new Harness();
  try {
    await agent.hello();
    const target = join(agent.dir, "a.txt");
    writeFileSync(target, "keep\n", { mode: 0o644 });
    const result = await agent.call("write", [target, "644", "no-replace", "-", "intruder\n"]);
    assert.equal(result.exitCode, 1);
    assert.equal(Harness.fsFailure(result).reason, "exists");
    assert.equal(readFileSync(target, "utf8"), "keep\n");
    assert.equal(readdirSync(agent.dir).filter((name) => name.includes(".tmpdir")).length, 0, "staging dir must be gone");
  } finally {
    await agent.close();
  }
}]);

checks.push(["write refuses a missing parent chain instead of materializing it", async () => {
  const agent = new Harness();
  try {
    await agent.hello();
    const target = join(agent.dir, "deep", "er", "f.txt");
    const result = await agent.call("write", [target, "-", "replace", "-", "nested\n"]);
    assert.notEqual(result.exitCode, 0, "a typo'd parent chain must fail, not be created");
    const { reason } = Harness.fsFailure(result);
    assert.equal(reason, "notfound", "the refusal is the peer's ENOENT dialect");
    assert.equal(existsSync(target), false, "nothing was materialized");
  } finally {
    await agent.close();
  }
}]);

checks.push(["read returns the requested window; a window past EOF is empty", async () => {
  const agent = new Harness();
  try {
    await agent.hello();
    const target = join(agent.dir, "a.txt");
    await agent.call("write", [target, "-", "replace", "-", "hello world\n"]);
    const window = await agent.call("read", [target, "6", "5"]);
    assert.equal(window.stdout.toString("utf8"), "world");
    const past = await agent.call("read", [target, "1000", "5"]);
    assert.equal(past.stdout.length, 0);
    assert.equal(past.exitCode, 0);
  } finally {
    await agent.close();
  }
}]);

checks.push(["a regular-only read refuses a FIFO before tail can block", async () => {
  const agent = new Harness();
  try {
    await agent.hello();
    const fifo = join(agent.dir, "fifo");
    assert.equal(spawnSync("mkfifo", [fifo]).status, 0);
    const result = await agent.call("read", [fifo, "0", "5", "regular"]);
    assert.equal(result.exitCode, 1, "the hint refuses a non-regular target");
    const { reason, message } = Harness.fsFailure(result);
    assert.equal(reason, "io");
    assert.match(message, /not a regular file/);
  } finally {
    await agent.close();
  }
}]);

checks.push(["a hinted read copies the same bytes the streaming read does", async () => {
  // The hinted first window is the speculative one: its byte contract (an
  // in-file window, a window crossing EOF, a window past EOF) must survive
  // the read path's machinery unchanged.
  const agent = new Harness();
  try {
    await agent.hello();
    const target = join(agent.dir, "hinted.txt");
    writeFileSync(target, "hello world");
    const middle = await agent.call("read", [target, "6", "5", "regular"]);
    assert.equal(middle.exitCode, 0, middle.stderr.toString("utf8"));
    assert.equal(middle.stdout.toString("utf8"), "world");
    const crossing = await agent.call("read", [target, "8", "100", "regular"]);
    assert.equal(crossing.exitCode, 0);
    assert.equal(crossing.stdout.toString("utf8"), "rld", "a window crossing EOF ends with the file");
    const past = await agent.call("read", [target, "1000", "5", "regular"]);
    assert.equal(past.exitCode, 0);
    assert.equal(past.stdout.length, 0, "a window past EOF is empty");
  } finally {
    await agent.close();
  }
}]);

checks.push(["the hinted read's open cannot hang: it copies through a non-blocking open", async () => {
  // The swap that matters lands between the type check and the reader's own
  // open — a window no black-box test can stage deterministically, so the
  // mechanism is pinned instead: the hinted branch copies through dd's
  // non-blocking open (a FIFO answers EAGAIN instead of holding a worker),
  // and the low-level branch keeps the historical streaming read.
  const script = readFileSync(SCRIPT, "utf8");
  const readBody = script.slice(script.indexOf("fs_read() {"), script.indexOf("norm_time() {"));
  assert.match(readBody, /iflag=nonblock,count_bytes,skip_bytes/, "the hinted read opens non-blocking");
  assert.match(readBody, /tail -c \+"\$\(\( offset \+ 1 \)\)"/, "the low-level read keeps the streaming tail");
}]);

checks.push(["list reports children with follow types, and keeps dangling symlinks", async () => {
  const agent = new Harness();
  try {
    await agent.hello();
    const dir = join(agent.dir, "proj");
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "a.txt"), "x\n", { flag: "wx" });
    symlinkSync("a.txt", join(dir, "link"));
    symlinkSync("nowhere", join(dir, "broken"));
    const result = await agent.call("list", [dir]);
    assert.equal(result.exitCode, 0, result.stderr.toString("utf8"));
    const records = result.stdout.toString("utf8").split("\0").filter((record) => record.length > 0).map((record) => {
      const parts = record.split("\t");
      const path = parts.slice(6).join("\t");
      return { type: parts[0], size: parts[1], mtime: parts[4], ctime: parts[5], name: path.slice(dir.length + 1) };
    });
    const byName = Object.fromEntries(records.map((record) => [record.name, record]));
    assert.deepEqual(Object.keys(byName).sort(), ["a.txt", "broken", "link"]);
    const aTxt = byName["a.txt"];
    const link = byName.link;
    const broken = byName.broken;
    assert.ok(aTxt !== undefined && link !== undefined && broken !== undefined, "the listing kept all three named entries");
    assert.equal(aTxt.type, "f");
    assert.equal(link.type, "l", "the raw record reports the entry's own type; the adapter resolves the target");
    assert.equal(broken.type, "l", "a dangling symlink is still listed");
    assert.ok(typeof aTxt.mtime === "string" && typeof aTxt.ctime === "string", "the record carries its timestamps");
    assert.match(aTxt.mtime, TIME_SHAPE);
    assert.match(aTxt.ctime, TIME_SHAPE);
  } finally {
    await agent.close();
  }
}]);

checks.push(["realpath resolves a symlinked identity and walks a missing suffix", async () => {
  const agent = new Harness();
  try {
    await agent.hello();
    const dir = join(agent.dir, "proj");
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "real.txt"), "x\n", { flag: "wx" });
    symlinkSync("real.txt", join(dir, "link"));
    const through = await agent.call("realpath", [join(dir, "link")]);
    assert.equal(through.exitCode, 0);
    assert.equal(through.stdout.toString("utf8"), join(dir, "real.txt"), "identity follows the symlink");
    const missing = await agent.call("realpath", [join(dir, "nope", "child.txt")]);
    assert.equal(missing.exitCode, 0);
    assert.equal(missing.stdout.toString("utf8"), join(dir, "nope", "child.txt"), "missing suffix rides the nearest real ancestor");
    const leadingDotDot = await agent.call("realpath", [`${dir}/../missing.txt`]);
    assert.equal(leadingDotDot.exitCode, 1, "a missing leading .. traversal is refused instead of joined lexically");
  } finally {
    await agent.close();
  }
}]);

checks.push(["EXEC and PING still work beside the FS frames", async () => {
  const agent = new Harness();
  try {
    await agent.hello();
    const id = `x${agent.n++}`;
    for (const line of encodeExecFrame({ id, cwd: "/", argv: ["sh", "-c", "echo exec-ok"], timeoutMs: 30000 })) {
      agent.child.stdin.write(`${line}\n`);
    }
    let sawExec = false;
    let sawPong = false;
    agent.child.stdin.write("PING\n");
    for (;;) {
      const message = /** @type {AgentMessage} */ (parseAgentLine(await agent.nextLine()));
      if (message.type === "result" && message.id === id) {
        assert.equal(message.stdout.toString("utf8").trim(), "exec-ok");
        sawExec = true;
      }
      if (message.type === "pong") sawPong = true;
      if (sawExec && sawPong) break;
    }
  } finally {
    await agent.close();
  }
}]);

checks.push(["a symlinked directory as the list target answers with the target's children", async () => {
  const agent = new Harness();
  try {
    await agent.hello();
    const real = join(agent.dir, "real");
    mkdirSync(real, { recursive: true });
    writeFileSync(join(real, "inside.txt"), "x\n", { flag: "wx" });
    symlinkSync(real, join(agent.dir, "link"));
    const result = await agent.call("list", [join(agent.dir, "link")]);
    assert.equal(result.exitCode, 0, result.stderr.toString("utf8"));
    const names = result.stdout.toString("utf8").split("\0").filter((record) => record.length > 0)
      .map((record) => record.split("\t").slice(6).join("\t"))
      .map((path) => path.slice(real.length + 1));
    assert.deepEqual(names, ["inside.txt"], "the link resolves; readdir parity, not an empty answer");
  } finally {
    await agent.close();
  }
}]);

checks.push(["an argv word that does not decode refuses the request, and nothing runs", async () => {
  const agent = new Harness();
  try {
    await agent.hello();
    const id = `x${agent.n++}`;
    agent.child.stdin.write(`EXEC|${id}|${encodeB64("/")}|0|2|0\n`);
    agent.child.stdin.write(`${encodeB64("echo")}\n`);
    agent.child.stdin.write("not!!base64!!\n");
    const message = /** @type {AgentErrorMessage} */ (parseAgentLine(await agent.nextLine()));
    assert.equal(message.type, "agentError", "the refusal is an ERR frame");
    assert.equal(message.id, id);
    assert.equal(message.reason, "protocol", "a decode failure is a contract breach, not a command");
  } finally {
    await agent.close();
  }
}]);

checks.push(["a SETENV key that is not a POSIX identifier is refused; a good key exports", async () => {
  const agent = new Harness();
  try {
    await agent.hello();
    agent.child.stdin.write("SETENV|1bad|QQo=\n");
    const refusal = /** @type {AgentErrorMessage} */ (parseAgentLine(await agent.nextLine()));
    assert.equal(refusal.type, "agentError");
    assert.equal(refusal.id, "", "the refusal is request-less");
    assert.equal(refusal.reason, "protocol");
    agent.child.stdin.write(`SETENV|GOOD_KEY|${encodeB64("ok")}\n`);
    const id = `x${agent.n++}`;
    for (const line of encodeExecFrame({ id, cwd: "/", argv: ["sh", "-c", "printf %s $GOOD_KEY"], timeoutMs: 30000 })) {
      agent.child.stdin.write(`${line}\n`);
    }
    let ackSeen = false;
    for (;;) {
      const message = /** @type {AgentMessage} */ (parseAgentLine(await agent.nextLine()));
      if (message.type === "ack" && message.id === id) ackSeen = true;
      if (message.type === "result" && message.id === id) {
        assert.equal(ackSeen, true);
        assert.equal(message.stdout.toString("utf8"), "ok", "the validated key exported for the request");
        break;
      }
    }
  } finally {
    await agent.close();
  }
}]);

checks.push(["an unknown fs op names the breach, not a missing file", async () => {
  const agent = new Harness();
  try {
    await agent.hello();
    const result = await agent.call("bogus", []);
    assert.notEqual(result.exitCode, 0);
    assert.equal(Harness.fsFailure(result).reason, "protocol", "the reason names the contract breach");
  } finally {
    await agent.close();
  }
}]);

checks.push(["a timed-out EXEC takes the command's descendants with it", async () => {
  // The command backgrounds a shell whose ARGV carries a unique marker and
  // then sleeps far past its own budget. The timeout must answer promptly AND
  // the whole tree must be gone — the pre-process-group behaviour killed only
  // the direct child, orphaning the background shell for its natural life.
  if (!POSIX) return; // the agent and pgrep are POSIX-side
  const agent = new Harness();
  const marker = `wsl-agent-gkill-${process.pid}-${Date.now()}`;
  try {
    await agent.hello();
    const id = `x${agent.n++}`;
    const startedAt = Date.now();
    for (const line of encodeExecFrame({
      id,
      cwd: "/",
      // The inner shell's argv carries the marker, so its survival is
      // observable; the bracket in the probe pattern below keeps pgrep from
      // matching its own command line.
      argv: ["sh", "-c", `sh -c "touch /tmp/${marker} && sleep 60" & sleep 60`],
      timeoutMs: 1200,
    })) {
      agent.child.stdin.write(`${line}\n`);
    }
    for (;;) {
      const message = /** @type {AgentMessage} */ (parseAgentLine(await agent.nextLine()));
      if (message.type === "result" && message.id === id) break;
    }
    const elapsed = Date.now() - startedAt;
    assert.ok(elapsed < 10_000, `the timeout answered after ${elapsed}ms`);
    // The grace is 3s (TERM, then KILL). Poll for the clean tree instead of
    // sleeping a fixed 4.5 s: the teardown is real process time, but it is
    // usually over well before that, and a fixed sleep turns a fast machine
    // into a slow suite.
    const { execFileSync } = await import("node:child_process");
    const survivors = () => execFileSync("sh", ["-c", `pgrep -f "wsl-agent-gki[l]l-${process.pid}-" | wc -l`]).toString().trim();
    const deadline = Date.now() + 5000;
    while (survivors() !== "0" && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    assert.equal(survivors(), "0", "no descendant of the timed-out request survives");
  } finally {
    await agent.close();
    rmSync(`/tmp/${marker}`, { force: true });
  }
}]);

checks.push(["USR1 cancels the running command where it lives", async () => {
  if (!POSIX) return;
  const agent = new Harness();
  try {
    const hello = await agent.hello();
    assert.equal(Number(hello.split("|")[4]), agent.child.pid, "HELLO names the agent shell's PID");
    const id = `x${agent.n++}`;
    const startedAt = Date.now();
    for (const line of encodeExecFrame({ id, cwd: "/", argv: ["sh", "-c", "sleep 30"], timeoutMs: 0 })) agent.child.stdin.write(`${line}\n`);
    for (;;) {
      const message = /** @type {AgentMessage} */ (parseAgentLine(await agent.nextLine()));
      if (message.type === "ack" && message.id === id) break;
    }
    const agentPid = agent.child.pid;
    assert.ok(agentPid !== undefined, "the spawned agent has a pid");
    process.kill(agentPid, "SIGUSR1");
    /** @type {ReturnType<typeof setTimeout> | undefined} */
    let timer;
    const timeout = new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error("USR1 did not end the command within 8s")), 8000);
    });
    /** @type {string} */
    let line;
    for (;;) {
      line = /** @type {string} */ (await Promise.race([agent.nextLine(), timeout]));
      const message = /** @type {AgentMessage} */ (parseAgentLine(line));
      if (message.type === "result" && message.id === id) {
        assert.notEqual(message.exitCode, 0, "the cancelled command reports a non-zero exit");
        break;
      }
    }
    clearTimeout(timer);
    assert.ok(Date.now() - startedAt < 8000, "the signal ended the command promptly");
  } finally {
    await agent.close();
  }
}]);

checks.push(["a chatty command's capture is bounded at the budget", async () => {
  if (!POSIX) return;
  const agent = new Harness();
  try {
    await agent.hello();
    const result = await runExec(agent, ["sh", "-c", "yes cap"], { timeoutMs: 2000, maxOutputBytes: 1024 });
    assert.equal(result.stdout.length, 1024, "the capture stops at the budget");
    assert.equal(result.truncated.stdout, true, "the cut is reported");
  } finally {
    await agent.close();
  }
}]);

checks.push(["a background descendant does not delay the answer", async () => {
  if (!POSIX) return;
  const agent = new Harness();
  try {
    await agent.hello();
    const startedAt = Date.now();
    const result = await runExec(agent, ["sh", "-c", "sleep 5 & echo done"], { maxOutputBytes: 1024 });
    assert.equal(result.stdout.toString(), "done\n");
    assert.ok(Date.now() - startedAt < 4000, "the capture ends with the command, not the background sleep");
  } finally {
    await agent.close();
  }
}]);

checks.push(["the shell lease is refreshed by PING traffic and expires after silence", async () => {
  if (!POSIX) return;
  const leaseMs = 900;
  const child = spawn("sh", [SCRIPT], {
    env: { ...process.env, DSH_AGENT_LEASE_MS: String(leaseMs) },
    stdio: ["pipe", "pipe", "pipe"],
  });
  const lines = createInterface({ input: child.stdout });
  try {
    const hello = await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("the leased shell agent sent no HELLO")), 3000);
      lines.once("line", (line) => {
        clearTimeout(timer);
        resolve(line);
      });
    });
    assert.match(String(hello), /^HELLO\|/);
    let exited = false;
    child.once("exit", () => { exited = true; });
    for (let index = 0; index < 12; index += 1) {
      child.stdin.write("PING\n");
      const line = await new Promise((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error("the leased shell agent sent no PONG")), 2000);
        lines.once("line", (reply) => {
          clearTimeout(timer);
          resolve(reply);
        });
      });
      assert.equal(line, "PONG");
      await new Promise((resolve) => setTimeout(resolve, 100));
      assert.equal(exited, false, "PING traffic must extend the lease past its original window");
    }
    const code = await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("the shell lease did not expire after silence")), 4000);
      child.once("exit", (exitCode) => {
        clearTimeout(timer);
        resolve(exitCode);
      });
    });
    assert.equal(code, 0, "the idle agent exits cleanly once the last activity is older than the lease");
  } finally {
    child.kill("SIGKILL");
    lines.close();
  }
}]);

checks.push(["the lease watchdog does not hold the protocol pipes after exit", async () => {
  if (!POSIX) return;
  const child = /** @type {import("node:child_process").ChildProcessWithoutNullStreams} */ (spawn("sh", [SCRIPT], {
    env: { ...process.env, DSH_AGENT_LEASE_MS: "720000" },
    stdio: ["pipe", "pipe", "pipe"],
  }));
  try {
    const exited = new Promise((resolve) => child.once("exit", resolve));
    const closed = new Promise((resolve) => child.once("close", () => resolve(true)));
    const hello = await new Promise((resolve, reject) => {
      let buffer = "";
      child.stdout.on("data", (chunk) => {
        buffer += chunk.toString("utf8");
        if (buffer.includes("\n")) resolve(buffer.split("\n")[0] ?? "");
      });
      child.once("error", reject);
    });
    assert.match(hello, /^HELLO\|/);
    child.stdin.write("SHUTDOWN\n");
    await exited;
    /** @type {ReturnType<typeof setTimeout> | undefined} */
    let timer;
    const timeout = new Promise((resolve) => {
      timer = setTimeout(() => resolve(false), 2000);
    });
    const closedInTime = await Promise.race([closed, timeout]);
    clearTimeout(timer);
    assert.equal(closedInTime, true, "an orphaned lease sleep must not keep the pipes open");
  } finally {
    child.stdin.destroy();
    child.stdout.destroy();
    child.stderr.destroy();
    child.kill("SIGKILL");
  }
}]);

checks.push(["a malformed single-FS path is rejected instead of decoded to empty", async () => {
  if (!POSIX) return;
  const agent = new Harness();
  try {
    await agent.hello();
    const id = `malformed-${agent.n++}`;
    agent.child.stdin.write(`FS|${id}|stat|30|1\n%%%not-valid-base64%%%\n`);
    for (;;) {
      const line = await agent.nextLine();
      if (line.startsWith(`FSERR|${id}|protocol|`)) break;
      if (line.startsWith(`ERR|${id}|`) || line.startsWith(`RES|${id}|`)) {
        assert.fail(`malformed FS path did not fail protocol-closed: ${line}`);
      }
    }
  } finally {
    await agent.close();
  }
}]);

checks.push(["a malformed read window is a protocol refusal, not an empty answer", async () => {
  if (!POSIX) return;
  const agent = new Harness();
  try {
    await agent.hello();
    const file = "/etc/hostname";
    // A non-numeric max, a non-numeric offset, and a non-positive max each
    // refuse with the protocol class; the host always sends numerics, so any
    // of these arriving is a frame the agent should name, not obey.
    // The frame encoder base64-encodes the args itself: the raw spellings
    // here are what the agent's b64dec will see.
    /** @type {Array<[string, string, string]>} */
    const windows = [
      ["0", "not-a-number", "max is not a number"],
      ["soon", "1024", "offset is not a number"],
      ["0", "0", "max must be positive"],
    ];
    for (const [offset, max, fragment] of windows) {
      const result = await agent.call("read", [file, offset, max]);
      const failure = Harness.fsFailure(result);
      assert.equal(failure.reason, "protocol", `the class is protocol for ${fragment}`);
      assert.match(failure.message, new RegExp(fragment));
    }
  } finally {
    await agent.close();
  }
}]);

checks.push(["long UTF-8 filenames write cleanly and truncate staging_base at UTF-8 boundaries", async () => {
  if (!POSIX) return;
  const agent = new Harness();
  try {
    await agent.hello();
    // 61 ASCII + 3-byte "中" = 64 bytes exact before "x", and 62 ASCII + "中" crosses byte 64.
    const exact64 = `${"a".repeat(61)}中x.txt`;
    const split64 = `${"a".repeat(62)}中x.txt`;
    for (const name of [exact64, split64]) {
      const target = join(agent.dir, name);
      const result = await agent.call("write", [target, "644", "replace", "-", "ok\n"]);
      assert.equal(result.exitCode, 0, result.stderr.toString("utf8"));
      assert.equal(readdirSync(agent.dir).filter((entry) => entry.includes(".tmpdir")).length, 0, "staging dir must be cleaned up");
    }
    const stagingProbe = spawnSync("sh", [
      "-c",
      'eval "$(sed -n "/^staging_base()/,/^}/p" "$1")"; printf "%s\\n%s\\n" "$(staging_base "$2")" "$(staging_base "$3")"',
      "sh",
      SCRIPT,
      exact64,
      split64,
    ], { encoding: "utf8" });
    assert.equal(stagingProbe.status, 0, stagingProbe.stderr);
    const [cutExact, cutSplit] = stagingProbe.stdout.trim().split(/\r?\n/);
    assert.equal(Buffer.byteLength(cutExact ?? "", "utf8"), 64, "exact 64-byte UTF-8 boundary keeps all 64 bytes");
    assert.equal(cutExact, `${"a".repeat(61)}中`);
    assert.equal(cutSplit, "a".repeat(62), "mid-character boundary drops the partial UTF-8 character");
  } finally {
    await agent.close();
  }
}]);

checks.push(["an FS frame declaring more arguments than the cap is refused as protocol and ends the agent", async () => {
  const agent = new Harness();
  try {
    await agent.hello();
    const id = "t-over";
    // Header only, same as the FSB check: the count trips the cap before any
    // argument line is read.
    const header = encodeFsFrame({ id, op: "list", args: Array.from({ length: 4097 }, () => "x") })[0];
    agent.child.stdin.write(`${header}\n`);
    const message = /** @type {AgentMessage} */ (parseAgentLine(await agent.nextLine()));
    assert.equal(message.type, "fsError");
    if (message.type !== "fsError") return;
    assert.equal(message.id, id);
    assert.equal(message.reason, "protocol");
    // The breach ends the resident, matching the native agent's `break` —
    // but it may already be gone by the time the FSERR line is read.
    if (agent.child.exitCode === null) await new Promise((resolve) => agent.child.once("exit", resolve));
  } finally {
    await agent.close();
  }
}]);

checks.push(["an FSB frame declaring more operations than the cap is refused as protocol and ends the agent", async () => {
  const agent = new Harness();
  try {
    await agent.hello();
    const id = "t-over";
    // Only the header is needed: the declared count trips the cap before the
    // agent reads a single OP record, so the payload lines never have to fit
    // the pipe.
    const header = encodeFsbFrame({ id, ops: Array.from({ length: 4097 }, () => ({ op: "stat", args: ["/"] })) })[0];
    agent.child.stdin.write(`${header}\n`);
    const message = /** @type {AgentMessage} */ (parseAgentLine(await agent.nextLine()));
    assert.equal(message.type, "fsError");
    if (message.type !== "fsError") return;
    assert.equal(message.id, id);
    assert.equal(message.reason, "protocol");
    if (agent.child.exitCode === null) await new Promise((resolve) => agent.child.once("exit", resolve));
  } finally {
    await agent.close();
  }
}]);

for (const [name, fn] of checks) await check(name, fn);
console.log(`\n${passed} agent fs script checks pass${POSIX ? "" : " (skipped: not a POSIX shell host)"}`);
