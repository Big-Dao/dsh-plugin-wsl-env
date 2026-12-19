/**
 * Concurrency + long-run soak of the two shared-agent implementations, with
 * leak assertions as the point (GitHub issue #153, item 1).
 *
 * The shell resident (`agent/wsl-agent.sh`) and the native binary
 * (`agent/native/linux-x86_64/dsh-wsl-agent`) are driven by the SAME wire
 * frames the host sends — encoded by `lib/agent-protocol.js`, never
 * re-implemented here — flooded onto one resident process and then audited:
 *
 *   1. A warm-up settles the resident, then the FD count (`/proc/<pid>/fd`),
 *      the private run directory (`DSH_AGENT_RUN_DIR`: the `wsl-agent.<pid>.XXXXXX`
 *      dir holding the script snapshot, `out`/`err`, `activity` and the
 *      staging pointer; the native resident stages nothing there) and the
 *      work tree are sampled as the baseline.
 *   2. `DSH_WSL_SOAK_FRAMES` frames (default 120) are pipelined onto stdin
 *      with a sliding window of 32 in flight: a mix of `EXEC`, `FS` list/read,
 *      `FSB` batch, `FS` write-then-delete, in-distro timeout EXECs and PINGs,
 *      plus an abandoned long EXEC every 10th frame — its answer is never
 *      read as a result (the host's AbortSignal shape) and it is cancelled the
 *      way the host cancels: `SIGUSR1` at the HELLO pid for the serial shell agent
 *      (its loop is blocked in `wait`, so a KILL frame would sit in the pipe
 *      until the command ended), a `KILL|<id>` frame for the concurrent
 *      native agent. Its answer is still awaited as a barrier (the agent is
 *      done with the frame), and the frames queued behind it must be answered.
 *   3. Halfway, the resident is restarted host-style: SHUTDOWN, then a fresh
 *      process on the SAME run dir — the protocol has no RESTART frame, and
 *      the host's `close()` + `start()` is exactly this. The exited resident
 *      must have taken its run dir with it before the new one starts, and no
 *      cancelled request may outlive it.
 *   4. After the flood: every answered frame is verified, PING still answers,
 *      the FD count is within ±2 of the baseline (both numbers printed), the
 *      run dir and the work tree hold nothing the baseline did not, no child
 *      or zombie remains under the agent pid, and the resident's cgroup names
 *      exactly the `dsh-wsl-*.scope` units this test process sits in — none
 *      more, since only the session-sandbox path creates one.
 *
 * The zombie rule is strict: after the flood, with no further request, the
 * agent's child list must be empty — processes and zombies alike. It was a
 * concession until 2026-12-15: the shell agent's cancel armed its TERM-grace
 * killer as `( sleep 3; kill -KILL ) &` and never reaped it, so each idle
 * cancel left one `Z sh` until the next request's `wait`. The killer is now
 * double-forked to PID 1 (agent/wsl-agent.sh, cancel_current); this file is
 * red on the single-fork script and must stay so.
 *
 * Measured on Ubuntu WSL x86_64 (2026-12): shell agent 36 ms per EXEC, 35-43 ms
 * per FS read/list, 84 ms per FSB, 195 ms per FS write and 113 ms per FS
 * delete (both fsync + `sync -d`); native agent 1-3 ms per frame, 15 ms per
 * EXEC. At 120 frames (12 cancelled `sleep 30`, 4 timeout EXECs) the shell
 * case runs ~10-15 s and the native case ~3 s; the whole file ~15-20 s, inside
 * the 60 s CI unit-test budget. 200 frames took ~45 s here, which is why 120
 * is the default. Raise it for a longer soak:
 *
 *   node --test --test-timeout=240000 test/agent-soak.test.mjs
 *   DSH_WSL_SOAK_FRAMES=5000 node --test test/agent-soak.test.mjs
 *
 * Skips cleanly (node:test's `skip` option, as `agent-parity.test.mjs` does)
 * off Linux — the assertions read `/proc` and `ps` — and the native half
 * additionally needs x86_64, the only arch the static binary ships for.
 * Only `lib/agent-protocol.js` is imported, so the coverage gate is unaffected.
 */
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { createInterface } from "node:readline";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { encodeExecFrame, encodeFsbFrame, encodeFsFrame, encodeKill, parseAgentLine } from "../lib/agent-protocol.js";
import { shutdownChild, swallowStdinErrors } from "./child-lifecycle.mjs";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const SHELL_AGENT = join(ROOT, "agent", "wsl-agent.sh");
const NATIVE_AGENT = join(ROOT, "agent", "native", "linux-x86_64", "dsh-wsl-agent");
const CAN_READ_PROC = process.platform === "linux" && existsSync("/proc/self/fd");
const CAN_RUN_NATIVE = CAN_READ_PROC && process.arch === "x64" && existsSync(NATIVE_AGENT);
const FRAMES = Math.max(20, Number(process.env.DSH_WSL_SOAK_FRAMES ?? 120) || 120);
/** Frames in flight at once, as a busy host would pipeline them. */
const WINDOW = 32;
/** One abandoned (cancelled) request per this many frames. */
const CANCEL_EVERY = 10;
/** One restarted resident at this fraction of the flood. */
const RESTART_AT = 0.5;
const FD_TOLERANCE = 2;
/** The shell agent's TERM grace arms a detached `sleep 3; kill -KILL` child. */
const CHILD_DRAIN_MS = 4_000;
/** Per-frame answer deadline; the slowest frame is a 500 ms timeout EXEC. */
const ANSWER_TIMEOUT_MS = 30_000;
const WARMUP_FRAMES = 20;

/** @typedef {import("../lib/agent-protocol.js").HelloMessage} HelloMessage */
/** @typedef {{ exitCode: number, stdout: Buffer, stderr: Buffer, truncated: { stdout: boolean, stderr: boolean }, reason?: string }} AgentResult */

/**
 * Minimal stdio driver: the frame codecs and the line parser come from
 * `lib/agent-protocol.js`; this class only keeps the pending map.
 */
class SoakSession {
  /**
   * @param {string} command - executable path.
   * @param {string[]} args - command arguments.
   * @param {Record<string, string>} env - isolated environment.
   */
  constructor(command, args, env) {
    this.child = spawn(command, args, { stdio: ["pipe", "pipe", "pipe"], env: { ...process.env, ...env } });
    swallowStdinErrors(this.child);
    this.stderrChunks = /** @type {Buffer[]} */ ([]);
    this.child.stderr.on("data", (chunk) => this.stderrChunks.push(chunk));
    /** @type {Map<string, { resolve: (r: AgentResult) => void, reject: (e: Error) => void, ack: () => void }>} */
    this.pending = new Map();
    /** Abandoned requests, kept only until their late answer lands: the
     *  audit must not start while the agent still runs a cancelled frame. */
    this.late = new Map();
    /** @type {Array<() => void>} */
    this.pongWaiters = [];
    this.lines = createInterface({ input: this.child.stdout });
    this.hello = /** @type {Promise<HelloMessage>} */ (new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        reject(new Error(`agent did not emit HELLO within 5s: ${Buffer.concat(this.stderrChunks).toString("utf8")}`));
      }, 5_000);
      timer.unref();
      this.lines.on("line", (line) => {
        if (line.startsWith("FSERR|")) {
          const [, id = "", reason = "", msgB64 = ""] = line.split("|");
          const entry = this.pending.get(id) ?? this.late.get(id);
          if (entry === undefined) return;
          this.pending.delete(id);
          this.late.delete(id);
          entry.resolve({ exitCode: 1, stdout: Buffer.alloc(0), stderr: Buffer.from(`dsh-fs|${reason}|${msgB64}\n`), truncated: { stdout: false, stderr: false }, reason });
          return;
        }
        const msg = parseAgentLine(line);
        if (msg === undefined) return;
        if (msg.type === "hello") {
          clearTimeout(timer);
          resolve(msg);
        } else if (msg.type === "pong") {
          this.pongWaiters.shift()?.();
        } else if (msg.type === "ack") {
          // An abandoned request's ACK is expected noise: nobody waits for it.
          (this.pending.get(msg.id) ?? this.late.get(msg.id))?.ack();
        } else if (msg.type === "result" || msg.type === "agentError") {
          const entry = this.pending.get(msg.id) ?? this.late.get(msg.id);
          if (entry === undefined) return;
          this.pending.delete(msg.id);
          this.late.delete(msg.id);
          if (msg.type === "result") entry.resolve({ exitCode: msg.exitCode, stdout: msg.stdout, stderr: msg.stderr, truncated: msg.truncated });
          else entry.reject(new Error(`${msg.reason}: ${msg.message}`));
        }
      });
      this.child.once("error", (err) => { clearTimeout(timer); reject(err); });
      this.child.once("exit", (code) => {
        clearTimeout(timer);
        reject(new Error(`agent exited (${code}) before HELLO`));
        for (const entry of this.pending.values()) entry.reject(new Error(`agent exited (${code})`));
        this.pending.clear();
      });
    }));
  }

  /**
   * @param {number} [timeoutMs]
   * @returns {Promise<void>}
   */
  ping(timeoutMs = 3_000) {
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("PING timed out")), timeoutMs);
      timer.unref();
      this.pongWaiters.push(() => { clearTimeout(timer); resolve(); });
      this.child.stdin.write("PING\n");
    });
  }

  /**
   * Send one frame; its id is the one the encoded lines carry.
   * @param {string[]} lines - the encoded frame.
   * @param {string} id - the frame's request id.
   * @returns {{ result: Promise<AgentResult>, acked: Promise<void> }}
   */
  send(lines, id) {
    let acked = () => {};
    const ackedPromise = new Promise((resolve) => { acked = () => resolve(undefined); });
    const result = new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`request ${id} timed out`));
      }, ANSWER_TIMEOUT_MS);
      timer.unref();
      this.pending.set(id, {
        resolve: (res) => { clearTimeout(timer); resolve(res); },
        reject: (err) => { clearTimeout(timer); reject(err); },
        ack: acked,
      });
    });
    this.child.stdin.write(`${lines.join("\n")}\n`);
    return { result, acked: ackedPromise };
  }

  /**
   * Stop reading a request's answer — the AbortSignal shape. Its later RES
   * is no longer the caller's business; it is still awaited by the flood so
   * the audit starts only once the agent has finished with the frame.
   * @param {string} id - the request to abandon.
   */
  abandon(id) {
    const entry = this.pending.get(id);
    if (entry === undefined) return;
    this.pending.delete(id);
    this.late.set(id, entry);
  }

  /** @param {string} id */
  kill(id) {
    this.child.stdin.write(`${encodeKill(id)}\n`);
  }

  /** Close host-style: SHUTDOWN, then SIGKILL after a grace. @returns {Promise<void>} */
  async close() {
    await shutdownChild(this.child, "SHUTDOWN\n", { end: true });
    this.lines.close();
  }
}

/**
 * @param {number} pid
 * @returns {number} open FDs, or -1 when /proc cannot be read.
 */
function fdCount(pid) {
  try {
    return readdirSync(`/proc/${pid}/fd`).length;
  } catch {
    return -1;
  }
}

/**
 * Sample the FD count until two readings 100 ms apart agree (a settled
 * process), bounded at 3 s; the last reading is returned.
 * @param {number} pid
 * @returns {number}
 */
function settledFdCount(pid) {
  let last = fdCount(pid);
  const deadline = Date.now() + 3_000;
  for (;;) {
    spawnSync("sleep", ["0.1"]);
    const now = fdCount(pid);
    if (now === last || Date.now() > deadline) return now;
    last = now;
  }
}

/**
 * @param {number} pid
 * @returns {string} the `ps --ppid` output (pid, stat, comm), empty when none.
 */
function childrenOf(pid) {
  const out = spawnSync("ps", ["--ppid", String(pid), "-o", "pid=,stat=,comm="], { encoding: "utf8" });
  return out.status === 0 ? out.stdout.trim() : "";
}

/**
 * Children that still run (a zombie has exited and only awaits reaping).
 * @param {number} pid
 * @returns {string} the live `ps --ppid` lines, empty when none.
 */
function liveChildrenOf(pid) {
  // `ps -o stat=` spells a zombie `Z` plus optional flags (`Zs`); a running
  // child is `S`, `Ss`, `R`, … — anything not starting with `Z`.
  return childrenOf(pid).split("\n").filter((line) => {
    const state = line.trim().split(/\s+/)[1];
    return state !== undefined && !state.startsWith("Z");
  }).join("\n");
}

/**
 * The `dsh-wsl-*.scope` units a process belongs to, from its cgroup. Only the
 * session-sandbox path (`src/session-runtime.ts`) starts such a scope; the
 * unit-test path spawns the resident directly, so the audit is that the
 * resident never lands in one. The raw count is printed for the log only: on
 * a developer's machine other DSH sessions come and go during the soak.
 * @param {number} pid
 * @returns {string[]} matching cgroup lines.
 */
function scopesOf(pid) {
  try {
    return readFileSync(`/proc/${pid}/cgroup`, "utf8").split("\n").filter((line) => /dsh-wsl-[^/]*\.scope/u.test(line));
  } catch {
    return [];
  }
}

/**
 * @returns {number | undefined} count of `dsh-wsl-*.scope` units, undefined when no user manager.
 */
function scopeCount() {
  const out = spawnSync("systemctl", ["--user", "list-units", "dsh-wsl-*.scope", "--no-legend", "--plain"], { encoding: "utf8" });
  if (out.status !== 0) return undefined;
  return out.stdout.split("\n").filter((line) => line.includes(".scope")).length;
}

/**
 * Sorted listing of a directory tree (relative paths), for before/after diffs.
 * @param {string} dir
 * @returns {string[]}
 */
function tree(dir) {
  /**
   * @param {string} at
   * @param {string} prefix
   * @returns {string[]}
   */
  const walk = (at, prefix) => readdirSync(at, { withFileTypes: true })
    .sort((a, b) => a.name.localeCompare(b.name))
    .flatMap((entry) => (entry.isDirectory() ? walk(join(at, entry.name), `${prefix}${entry.name}/`) : [`${prefix}${entry.name}`]));
  // The shell resident's private dir is named after its pid: a restarted
  // resident gets a new name for the same shape, so compare it masked.
  return walk(dir, "").map((entry) => entry.replace(/^wsl-agent\.\d+\.[A-Za-z0-9]+\//u, "wsl-agent.<pid>/"));
}

/**
 * @param {string} label
 * @param {number} before
 * @param {number} after
 */
function assertFd(label, before, after) {
  console.log(`[soak] ${label}: fd count before=${before} after=${after}`);
  assert.ok(before >= 0 && after >= 0, `${label}: /proc/<pid>/fd readable`);
  assert.ok(Math.abs(after - before) <= FD_TOLERANCE, `${label}: fd count drifted ${before} -> ${after} (tolerance ±${FD_TOLERANCE})`);
}

/**
 * One flood half: send `count` frames of the mix through a sliding window and
 * verify every answered one.
 * @param {SoakSession} session
 * @param {string} work
 * @param {number} count
 * @param {number} offset - frame index offset (unique ids across halves).
 * @param {"shell" | "native"} kind
 */
async function flood(session, work, count, offset, kind) {
  const seed = join(work, "seed.txt");
  /** @type {Promise<unknown>[]} */
  const checks = [];
  let cancelled = 0;
  for (let k = 0; k < count; k += 1) {
    const i = offset + k;
    // Sliding window: never more than WINDOW unanswered frames on the wire.
    if (session.pending.size >= WINDOW) {
      await Promise.race([...session.pending.values()].map((entry) => new Promise((resolve) => {
        const original = entry.resolve;
        entry.resolve = (res) => { original(res); resolve(res); };
      })));
    }
    if (i % CANCEL_EVERY === CANCEL_EVERY - 1) {
      // Abandoned long EXEC: the answer is never read; once it runs it is
      // cancelled the way the host does it, and the frames queued behind
      // it must still be answered.
      const id = `x${i}`;
      const sent = session.send(encodeExecFrame({ id, cwd: work, argv: ["sh", "-c", "sleep 30"] }), id);
      checks.push(sent.acked.then(async () => {
        session.abandon(id);
        cancelled += 1;
        if (kind === "shell") {
          const pid = session.child.pid;
          assert.ok(pid !== undefined);
          process.kill(pid, "SIGUSR1");
        } else {
          session.kill(id);
        }
        // The cancelled request's answer is not read as a result; it is
        // awaited as a barrier: the agent is done with the frame.
        const answer = await sent.result;
        assert.notEqual(answer.exitCode, 0, `cancelled request ${id} did not die`);
      }));
      continue;
    }
    if (i % 7 === 6) {
      checks.push(session.ping(ANSWER_TIMEOUT_MS));
      continue;
    }
    switch (i % 4) {
      case 0:
        checks.push(session.send(encodeExecFrame({ id: `e${i}`, cwd: work, argv: ["sh", "-c", `printf 'exec-${i}\\n'`] }), `e${i}`).result.then((r) => {
          assert.equal(r.exitCode, 0, `EXEC ${i}`);
          assert.equal(r.stdout.toString(), `exec-${i}\n`);
        }));
        break;
      case 1:
        checks.push(session.send(encodeFsFrame({ id: `r${i}`, op: "read", args: [seed, "0", "8"] }), `r${i}`).result.then((r) => assert.equal(r.stdout.toString(), "seed-ok\n", `FS read ${i}`)));
        checks.push(session.send(encodeFsFrame({ id: `l${i}`, op: "list", args: [work] }), `l${i}`).result.then((r) => assert.ok(r.stdout.toString("utf8").includes("seed.txt"), `FS list ${i}`)));
        break;
      case 2:
        checks.push(session.send(encodeFsbFrame({ id: `b${i}`, ops: [{ op: "stat", args: [seed] }, { op: "read", args: [seed, "0", "7"] }, { op: "list", args: [work] }] }), `b${i}`).result.then((r) => {
          assert.equal(r.exitCode, 0, `FSB ${i}`);
          const lines = r.stdout.toString("utf8").split("\n").filter((line) => line.length > 0);
          assert.equal(lines.length, 3, `FSB ${i} records`);
          assert.ok(lines.every((line) => line.startsWith("OK ")), `FSB ${i} all ok: ${lines.join(" ")}`);
        }));
        break;
      default: {
        const target = join(work, `soak-${i}.tmp`);
        const write = session.send(encodeFsFrame({ id: `w${i}`, op: "write", args: [target, "644", "no-replace", "-", `payload-${i}`] }), `w${i}`);
        checks.push(write.result.then((r) => {
          assert.equal(r.exitCode, 0, `FS write ${i}: ${r.stderr.toString()}`);
          return session.send(encodeFsFrame({ id: `d${i}`, op: "delete", args: [target, "-"] }), `d${i}`).result;
        }).then((r) => assert.equal(r.exitCode, 0, `FS delete ${i}: ${r.stderr.toString()}`)));
        break;
      }
    }
    if (i % 25 === 24) {
      // In-distro timeout: the agent's own watcher kills the process group.
      checks.push(session.send(encodeExecFrame({ id: `t${i}`, cwd: work, argv: ["sh", "-c", "sleep 5"], timeoutMs: 500 }), `t${i}`).result.then((r) => assert.notEqual(r.exitCode, 0, `timeout EXEC ${i}`)));
    }
  }
  const floodStart = Date.now();
  const settled = await Promise.allSettled(checks);
  const failed = settled.filter((outcome) => outcome.status === "rejected");
  assert.deepEqual(failed.map((outcome) => String(outcome.reason)), [], "every answered frame verified");
  assert.equal(session.pending.size, 0, "no request left unanswered");
  assert.equal(session.late.size, 0, "every cancelled frame settled");
  console.log(`[soak] ${kind}: ${count} frames (${cancelled} cancelled) answered in ${Date.now() - floodStart} ms`);
}

/**
 * @param {"shell" | "native"} kind
 * @param {string} command
 * @param {string[]} args
 * @param {boolean} canRun
 * @param {string} reason
 */
function soakCase(kind, command, args, canRun, reason) {
  test(`${kind} resident survives a pipelined EXEC/FS/FSB soak, a restart and cancels without leaking fds, files or children`, { skip: canRun ? false : reason }, async () => {
    if (!CAN_READ_PROC) return;
    const root = mkdtempSync(join(tmpdir(), `dsh-agent-soak-${kind}-`));
    const runDir = join(root, "run");
    const work = join(root, "work");
    mkdirSync(runDir);
    mkdirSync(work);
    writeFileSync(join(work, "seed.txt"), "seed-ok\n");
    const scopesBefore = scopeCount();
    const start = () => new SoakSession(command, args, { DSH_AGENT_RUN_DIR: runDir });

    let session = start();
    try {
      const hello = await session.hello;
      assert.equal(hello.name, "wsl-agent");
      assert.equal(session.child.pid, hello.pid, "the HELLO pid is the spawned process");
      // Warm-up: the snapshot copy, the worker re-exec and a request have all
      // happened by now; the fd table is what the resident rests at.
      for (let i = 0; i < WARMUP_FRAMES; i += 1) await session.send(encodeFsFrame({ id: `warm${i}`, op: "stat", args: [join(work, "seed.txt")] }), `warm${i}`).result;
      await session.ping();
      const pidBefore = session.child.pid;
      assert.ok(pidBefore !== undefined);
      const fdBefore = settledFdCount(pidBefore);
      const runBefore = tree(runDir);
      console.log(`[soak] ${kind}: pid=${pidBefore} fd before=${fdBefore} run dir before=${JSON.stringify(runBefore)}`);
      assert.equal(new Set(runBefore.map((entry) => entry.split("/")[0])).size, kind === "shell" ? 1 : 0, "the run dir holds the shell resident's private dir only (native stages nothing)");

      const half = Math.ceil(FRAMES * RESTART_AT);
      await flood(session, work, half, 0, kind);
      // The flood returns on the last answer, and the shell resident answers
      // one command before it removes its inflight marker, so a run dir read
      // right then can show the marker of a request that is already answered.
      // A PONG is read only after that dispatch returned. Native stages
      // nothing, so the barrier costs it one frame.
      await session.ping();
      assert.deepEqual(tree(runDir), runBefore, "the run dir did not grow during the first half");
      assert.deepEqual(tree(work), ["seed.txt"], "work tree clean after the first half");

      // Host-style restart: the old resident exits and takes its run dir with
      // it. Its cancelled requests' detached killers (3 s sleep, then KILL)
      // must have exited by themselves first — a request that outlived its
      // cancel shows here as a live child.
      for (let i = 0; i < CHILD_DRAIN_MS / 100 && liveChildrenOf(pidBefore).length > 0; i += 1) spawnSync("sleep", ["0.1"]);
      assert.equal(liveChildrenOf(pidBefore), "", `restart: a cancelled request outlives the agent: ${childrenOf(pidBefore)}`);
      await session.close();
      assert.ok(session.child.exitCode === 0, `restart: the resident exited cleanly (${session.child.exitCode}/${session.child.signalCode})`);
      assert.deepEqual(tree(runDir), [], "restart: the exited resident removed its private run dir");
      assert.deepEqual(tree(work), ["seed.txt"], "restart: work tree clean");

      session = start();
      const hello2 = await session.hello;
      assert.notEqual(hello2.pid, hello.pid, "a restart is a new process");
      const pidAfter = session.child.pid;
      assert.ok(pidAfter !== undefined);
      const fdMid = settledFdCount(pidAfter);
      console.log(`[soak] ${kind}: restarted pid=${pidAfter} fd=${fdMid}`);
      assert.ok(Math.abs(fdMid - fdBefore) <= FD_TOLERANCE, `restart: fd count ${fdBefore} -> ${fdMid}`);

      await flood(session, work, FRAMES - half, half, kind);
      const fdAfter = settledFdCount(pidAfter);
      assertFd(kind, fdBefore, fdAfter);

      // After the flood, with NO further request: every cancelled request's
      // process is gone within the grace, and nothing — process or zombie —
      // remains under the agent. Until 2026-12-15 the shell agent armed its
      // TERM-grace killer as `( sleep 3; kill -KILL ) &` and never reaped it,
      // so each idle cancel left one `Z sh` until the next request's `wait`;
      // the killer is now double-forked to PID 1, and this assertion is what
      // keeps it that way (red on the single-fork script).
      for (let i = 0; i < CHILD_DRAIN_MS / 100 && (liveChildrenOf(pidAfter).length > 0 || childrenOf(pidAfter).length > 0); i += 1) spawnSync("sleep", ["0.1"]);
      assert.equal(liveChildrenOf(pidAfter), "", `a cancelled request outlives its cancel: ${childrenOf(pidAfter)}`);
      const children = childrenOf(pidAfter);
      console.log(`[soak] ${kind}: children after drain, idle: ${JSON.stringify(children)}`);
      assert.equal(children, "", "no child process or zombie remains under the idle agent after a cancel");

      assert.deepEqual(tree(runDir), runBefore, "the run dir did not grow");
      assert.deepEqual(tree(work), ["seed.txt"], "no temp file or staging dir left in the work tree");
      // The resident inherits this test's cgroup and must have started no
      // scope of its own (a run from inside a DSH session sits in that
      // session's scope already; on CI both sides are empty).
      assert.deepEqual(scopesOf(pidAfter), scopesOf(process.pid), "the unit-test resident starts no dsh-wsl-*.scope of its own");
      if (scopesBefore === undefined) {
        console.log(`[soak] ${kind}: no user systemd manager here; the unit-test path creates no dsh-wsl-*.scope`);
      } else {
        const scopesAfter = scopeCount();
        console.log(`[soak] ${kind}: dsh-wsl-*.scope on this manager before=${scopesBefore} after=${scopesAfter} (other sessions' units; none is this test's)`);
      }
      await session.ping();
    } finally {
      await session.close();
      rmSync(root, { recursive: true, force: true });
    }
  });
}

soakCase("shell", "sh", [SHELL_AGENT], CAN_READ_PROC, "/proc and a POSIX sh are required (Linux)");
soakCase("native", NATIVE_AGENT, [], CAN_RUN_NATIVE, "Linux x86_64 native binary required");
