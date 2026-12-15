/**
 * Process transport, flake-aware wsl.exe wrappers, interactive prompts,
 * and resident/sandbox smoke harnesses.
 */

import { execFile, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { createInterface } from "node:readline/promises";
import { AGENT_NAME, PROTOCOL_VERSION, encodeExecFrame, encodeFsbFrame, parseAgentLine } from "../../lib/agent-protocol.js";
import { bwrapArgvPrefix } from "../../lib/bwrap.js";
import { shQuote, wslErrorClass } from "./parsers.mjs";

let WSL = "wsl.exe";
let CMD = "cmd.exe";

/** Return the active wsl.exe executable path (default wsl.exe). */
export function getWslExe() {
  return WSL;
}

/** Override the active wsl.exe executable path for this run.
 * @param {string} exe - executable path. */
export function setWslExe(exe) {
  WSL = exe;
}

/** Return the active cmd.exe executable path (default cmd.exe). */
export function getCmdExe() {
  return CMD;
}

/** Override the active cmd.exe executable path for this run.
 * @param {string} exe - executable path. */
export function setCmdExe(exe) {
  CMD = exe;
}

export const TIMEOUT_MS = 60_000;
/** Timeout for package-manager installs inside a distro: apt-get / dnf / apk
 * pull repository indexes and packages over the user's network and often need
 * more than the 60 s probe budget; cutting them off leaves the package cache
 * half-configured.
 */
export const INSTALL_TIMEOUT_MS = 600_000;

/**
 * Run one host command (without invoking a shell) with a timeout.
 * @param {string[]} argv - executable and arguments.
 * @param {number} [timeoutMs] - the deadline; a package install passes its own.
 * @returns {Promise<{ ok: boolean, stdout: string, stderr: string, code?: string, timedOut?: boolean }>} the capture.
 */
export function run(argv, timeoutMs = TIMEOUT_MS) {
  return new Promise((settle) => {
    const [file, ...args] = argv;
    if (file === undefined) throw new Error("doctor: empty argv");
    /**
     * @param {Error | null} error - the spawn/exit error, if any.
     * @param {string} stdout - captured stdout.
     * @param {string} stderr - captured stderr.
     */
    const done = (error, stdout, stderr) => {
      const code = error === null ? undefined : /** @type {NodeJS.ErrnoException} */ (error).code ?? "1";
      const timedOut = error !== null && /** @type {NodeJS.ErrnoException & { signal?: string }} */ (error).signal === "SIGTERM";
      settle({ ok: error === null, stdout: stdout ?? "", stderr: stderr ?? "", code, timedOut });
    };
    // The test seam (`--wsl <script.mjs>` / `--cmd <script.mjs>`): Windows
    // resolves the real `System32\wsl.exe`/`cmd.exe` before PATH, so the
    // cross-platform fakes are Node scripts run under this runtime. The seam
    // only arms when the caller set `DSH_WSL_DOCTOR_SEAM=1` (the plugin's
    // collector does, for a scripted fake it pinned itself): a stray `.mjs`
    // reaching this path otherwise runs nothing — it fails closed as a
    // non-executable instead of being executed as Node on the host.
    const scripted = file.endsWith(".mjs") && process.env.DSH_WSL_DOCTOR_SEAM === "1";
    // Some spawn failures throw synchronously rather than reaching `done`:
    // Windows returns UV_UNKNOWN for a file that is not a PE executable, and
    // Node throws it from spawn() instead of emitting a deferred 'error'.
    // Settle those as a failed capture so one bad PATH entry cannot crash the
    // whole report (run() contracts to never throw).
    try {
      execFile(scripted ? process.execPath : file, scripted ? [file, ...args] : args, { encoding: "utf8", timeout: timeoutMs, windowsHide: true, env: { ...process.env, WSL_UTF8: "1" } }, done);
    } catch (error) {
      done(/** @type {Error} */ (error), "", "");
    }
  });
}

/**
 * The spawn argv for one `wsl.exe` invocation, honouring the armed `.mjs` test seam
 * `run()` honours — the two direct `spawn()` sites (the resident handshake and
 * the smoke legs) go through here so every wsl.exe path shares one convention.
 *
 * @param {string} wslExe - the configured `wsl.exe` path.
 * @param {string[]} rest - the argv after the program.
 * @returns {{ file: string, args: string[] }} the spawn's program and argv.
 */
function wslSpawn(wslExe, rest) {
  return wslExe.endsWith(".mjs") && process.env.DSH_WSL_DOCTOR_SEAM === "1" ? { file: process.execPath, args: [wslExe, ...rest] } : { file: wslExe, args: rest };
}

/**
 * Why a recheck's answer cannot be trusted: the deadline fired, wsl.exe
 * reported a wedged service (a transport flake), or the read itself failed —
 * each with the error class or the output's first line.
 *
 * @param {{ stderr: string, stdout: string, code?: string, timedOut?: boolean }} answer - the capture.
 * @returns {string} the reason.
 */
export function unreadReason(answer) {
  const output = `${answer.stderr}\n${answer.stdout}`.replace(/\s+/g, " ").trim();
  const wsl = wslErrorClass(output);
  if (answer.timedOut === true) return `wsl.exe timed out${wsl === undefined ? "" : ` (${wsl})`}`;
  if (isFlake(answer)) return `wsl.exe reported a wedged service${wsl === undefined ? "" : ` (${wsl})`}`;
  const first = output.slice(0, 80);
  return `the read failed${answer.code === undefined ? "" : ` with ${answer.code}`}${first.length > 0 ? `: ${first}` : ""}`;
}

/**
 * Run one `sh -c` script inside the distro.
 * @param {string} distro - the distro name.
 * @param {string} script - the shell script.
 * @returns {Promise<{ ok: boolean, stdout: string, stderr: string, code?: string }>} the capture.
 */
export function inDistro(distro, script, timeoutMs = TIMEOUT_MS) {
  return run([WSL, "-d", distro, "--exec", "sh", "-c", script], timeoutMs);
}


/**
 * Whether one capture smells like a `wsl.exe` transport flake rather than an
 * answer from the distro: the execFile deadline fired, or the output carries
 * WSL's own wedged-service error (`Wsl/Service/WSAETIMEDOUT` and friends —
 * localized text is fine, the error class rides every language). Under the
 * doctor's concurrent probing of several distros on one VM, these flakes
 * arrive exactly when a cold distro is mid-boot, and trusting them produced
 * the wrong class of report: static config (`wsl.conf`, resolv.conf) read as
 * broken when the read itself was the casualty.
 * Only the deadline flag and the output are read, so a bare `{ stdout, stderr }`
 * qualifies too.
 *
 * @param {{ stdout: string, stderr: string, timedOut?: boolean }} answer - the capture.
 * @returns {boolean} true when the capture must not feed a config verdict.
 */
export function isFlake(answer) {
  return answer.timedOut === true || /WSAETIMEDOUT|Wsl\/Service/i.test(`${answer.stderr}\n${answer.stdout}`);
}

/**
 * How long one retry waits for the VM to settle before probing again.
 *
 * The production value is fixed at 2 s: a flake is the transport being wedged,
 * and probing again immediately measures the wedge rather than the recovery.
 * `DSH_WSL_DOCTOR_SETTLE_MS` exists for the test suite only — the doctor's
 * tests drive real subprocesses, and a handful of them exercise a retry, so
 * the wall-clock cost of a full run was dominated by this delay rather than
 * by any check. It is read once at module load, and a value that is not a
 * non-negative integer is ignored (the production delay stands), so a stray
 * environment variable can never turn a real retry into a no-op.
 */
export const FLAKE_SETTLE_MS = (() => {
  const raw = (process.env.DSH_WSL_DOCTOR_SETTLE_MS ?? "").trim();
  if (!/^\d+$/u.test(raw)) return 2_000;
  const parsed = Number(raw);
  return Number.isSafeInteger(parsed) ? parsed : 2_000;
})();

/**
 * One in-distro probe with a transport-flake retry: a capture that smells like
 * a flake is retried once after a settle delay, and the result carries whether
 * the FINAL answer is still untrusted (`flaked`), so a caller can report
 * `unknown` instead of a configuration verdict built on a wedged read.
 * @param {string} distro - the distro name.
 * @param {string} script - the shell script.
 * @param {number} [timeoutMs] - the capture deadline; the default is the shared 60 s one.
 * @returns {Promise<{ ok: boolean, stdout: string, stderr: string, code?: string, timedOut?: boolean, flaked: boolean }>} the capture plus the flake flag.
 */
export async function askDistro(distro, script, timeoutMs = TIMEOUT_MS) {
  const first = await inDistro(distro, script, timeoutMs);
  if (first.ok || !isFlake(first)) return { ...first, flaked: isFlake(first) };
  await new Promise((resolve) => setTimeout(resolve, FLAKE_SETTLE_MS));
  const second = await inDistro(distro, script, timeoutMs);
  return { ...second, flaked: isFlake(second) };
}

/**
 * Map over items with at most `limit` workers running at once, preserving the
 * input order in the results. The distro collection uses this: the distros
 * are independent (the two-distro probe proves the wsl.exe command path is
 * concurrent), and the A5 measurement says the wall clock is real — nine
 * distros cost 151 s sequentially on the Tier 1 machine.
 * @template T, R
 * @param {T[]} items - the items.
 * @param {number} limit - the worker count.
 * @param {(item: T, index: number) => Promise<R>} worker - one item's work.
 * @returns {Promise<R[]>} the results, in input order.
 */
export async function mapWithConcurrency(items, limit, worker) {
  /** @type {R[]} */
  const results = new Array(items.length);
  let next = 0;
  const runners = Array.from({ length: Math.max(1, Math.min(limit, items.length)) }, async () => {
    for (;;) {
      const index = next;
      next += 1;
      if (index >= items.length) return;
      results[index] = await worker(/** @type {T} */ (items[index]), index);
    }
  });
  await Promise.all(runners);
  return results;
}

/** The distro-collection worker count: three concurrent distros keep the
 * wsl.exe fan-out polite while cutting the nine-distro wall clock to about
 * a third. */
export const DISTRO_CONCURRENCY = 3;

/** How long a fresh resident gets to print its HELLO. */
const HELLO_MS = 15_000;

/**
 * A resident probe's verdict: the pid and the digest comparison on success,
 * the reason otherwise — with `flaked` when the reason smells like a transport
 * problem rather than a broken agent.
 *
 * @typedef {object} ResidentVerdict
 * @property {boolean} ok - whether a well-formed HELLO arrived.
 * @property {number} [pid] - the resident's pid, on success.
 * @property {boolean} [digestMatches] - whether the HELLO's digest is the shipped script's, on success.
 * @property {string} [detail] - why not, on failure.
 * @property {boolean} [flaked] - whether the failure is transport-shaped, on failure.
 */

/**
 * Probe a fresh resident: start the shipped shell agent in the distro, read its
 * HELLO, verify the script digest, and stop it. This proves the agent path can
 * start and that the file the distro reads is the one this package shipped.
 *
 * A failure is `flaked` when the HELLO deadline fired, wsl.exe itself failed
 * to spawn or reported its wedged-service error on stderr — the shapes a cold
 * distro mid-boot produces under the doctor's concurrent probing. A wrong
 * first line, another protocol number or an agent that exits on its own are
 * answers, not flakes, and say so.
 *
 * @param {string} distro - the distro to probe.
 * @param {string} scriptPath - the agent script as a Linux path inside the distro.
 * @param {string} [wslExe] - the wsl.exe to spawn.
 * @param {string} [hostPath] - the same script as this host names it, for the digest (defaults to scriptPath).
 * @param {number} [helloMs] - how long the HELLO may take; tests shrink it.
 * @returns {Promise<ResidentVerdict>} the verdict.
 */
function probeResident(distro, scriptPath, wslExe = WSL, hostPath = scriptPath, helloMs = HELLO_MS) {
  return new Promise((settle) => {
    let settled = false;
    /** Everything wsl.exe wrote to stderr: its own errors land here, not in the agent's stdout. */
    let errors = "";
    /** @param {ResidentVerdict} value - the verdict. */
    const finish = (value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      child.kill();
      settle(value);
    };
    const { file: spawnFile, args: spawnArgs } = wslSpawn(wslExe, ["-d", distro, "--exec", "sh", scriptPath]);
    const child = spawn(spawnFile, spawnArgs, {
      stdio: ["pipe", "pipe", "pipe"],
      windowsHide: true,
      env: { ...process.env, WSL_UTF8: "1" },
    });
    const timer = setTimeout(() => finish({ ok: false, detail: `no HELLO within ${Math.round(helloMs / 1000)} s`, flaked: true }), helloMs);
    let buffered = "";
    child.stderr.on("data", (chunk) => { errors += String(chunk); });
    child.stdout.on("data", (chunk) => {
      buffered += String(chunk);
      const newline = buffered.indexOf("\n");
      if (newline < 0 || settled) return;
      const line = buffered.slice(0, newline).trim();
      const [kind, name, version, digest, pid] = line.split("|");
      if (kind !== "HELLO" || name !== AGENT_NAME) {
        finish({ ok: false, detail: `unexpected first line: ${line.slice(0, 80)}`, flaked: false });
        return;
      }
      if (Number(version) !== PROTOCOL_VERSION) {
        finish({ ok: false, detail: `protocol ${version}, expected ${PROTOCOL_VERSION}`, flaked: false });
        return;
      }
      const expected = createHash("sha256").update(readFileSync(hostPath)).digest("hex");
      finish({ ok: true, pid: Number(pid), digestMatches: digest === expected });
    });
    child.on("error", (error) => finish({ ok: false, detail: error.message, flaked: true }));
    child.on("close", () => {
      if (settled) return;
      // 'exit' can fire before the stdio pipes are drained — the HELLO sits
      // in the pipe while the parent-side buffer looks empty (a loaded host
      // widens the window). 'close' fires after the streams flush, so the
      // harvest here sees everything the agent wrote.
      const first = buffered.split("\n")[0]?.trim() ?? "";
      if (first.startsWith("HELLO|")) {
        const [kind, name, version, digest, pid] = first.split("|");
        if (kind === "HELLO" && name === AGENT_NAME && Number(version) === PROTOCOL_VERSION) {
          const expected = createHash("sha256").update(readFileSync(hostPath)).digest("hex");
          finish({ ok: true, pid: Number(pid), digestMatches: digest === expected });
          return;
        }
      }
      // An exit with nothing on stdout is the agent's doing or wsl.exe's;
      // its own stderr error is what tells a wedged service from a broken
      // script, and wsl.exe's error class says more in 80 characters than the
      // localized sentence around it.
      const reason = (wslErrorClass(errors) ?? errors.trim() ?? buffered.trim()).slice(0, 80);
      finish({ ok: false, detail: `agent exited before its HELLO (${reason})`, flaked: isFlake({ stderr: errors, stdout: "" }) });
    });
    child.stdin.end();
  });
}

/**
 * The handshake probe with the retry every other in-distro read gets: an
 * attempt that came back `flaked` is tried once more after the settle delay.
 *
 * The handshake is blocking-level — its `fail` turns the verdict `blocked` and
 * skips both smoke legs — yet it alone ran on one 5-second attempt with no
 * retry, while the warn-level smoke legs had 30 seconds and a second try. A
 * deterministic failure is answered at once: only a transport-shaped one pays
 * for another round trip.
 *
 * @param {string} distro - the distro to probe.
 * @param {string} scriptPath - the agent script as a Linux path inside the distro.
 * @param {string} [wslExe] - the wsl.exe to spawn.
 * @param {string} [hostPath] - the same script as this host names it, for the digest (defaults to scriptPath).
 * @param {{ helloMs?: number, settleMs?: number }} [timing] - the HELLO deadline and the settle delay; tests shrink both.
 * @returns {Promise<ResidentVerdict>} the final attempt's verdict, its detail noting the second try when that one flaked too.
 */
export async function probeHandshake(distro, scriptPath, wslExe = WSL, hostPath = scriptPath, timing = {}) {
  const helloMs = timing.helloMs ?? HELLO_MS;
  const first = await probeResident(distro, scriptPath, wslExe, hostPath, helloMs);
  if (first.ok || !first.flaked) return first;
  await new Promise((resolve) => setTimeout(resolve, timing.settleMs ?? FLAKE_SETTLE_MS));
  const second = await probeResident(distro, scriptPath, wslExe, hostPath, helloMs);
  return second.ok ? { ...second, detail: `the first attempt flaked (${first.detail}); the retry answered` } : second.flaked ? { ...second, detail: `${second.detail} (tried twice)` } : second;
}

/**
 * One smoke session against a fresh resident: spawn it, read the HELLO, run
 * one EXEC round trip (`uname -m`), create a temp dir over the same transport,
 * send one FSB batch (stat + list) against it, remove the dir, shut the
 * resident down. This is the chain the session actually rides — frame I/O and
 * the protocol v7 substrate — not a parallel probe path. Every failure names
 * its leg; a resident that dies mid-smoke fails fast instead of hanging.
 *
 * @param {string} distro - the distro.
 * @param {string[]} residentArgv - the argv that starts the resident: `["sh", script]` for the shell agent, `[binaryPath]` for the native one.
 * @param {string} [wslExe] - the wsl.exe to spawn.
 * @param {string} [expectedDigest] - the sha256 the HELLO self-digest must equal (the native cache directory's name); empty for the shell agent, whose digest is compared separately.
 * @returns {Promise<{ execOk: boolean, execDetail: string, fsOk: boolean, fsDetail: string, digestMatches: boolean, fsError: { op: number, reason: string, message: string } | undefined }>} the leg verdicts.
 */
export function runSmokeLegs(distro, residentArgv, wslExe = WSL, expectedDigest = "") {
  return new Promise((settle) => {
    const { file: spawnFile, args: spawnArgs } = wslSpawn(wslExe, ["-d", distro, "--exec", ...residentArgv]);
    const child = spawn(spawnFile, spawnArgs, {
      stdio: ["pipe", "pipe", "pipe"],
      windowsHide: true,
      env: { ...process.env, WSL_UTF8: "1" },
    });
    let settled = false;
    let buffer = "";
    let helloSeen = false;
    /** Whether the HELLO self-digest matches the expected one (true when none is expected). */
    let digestMatches = true;
    /** The first refused batch operation, decoded — the panel's actual cause. */
    let fsError = /** @type {{ op: number, reason: string, message: string } | undefined} */ (undefined);
    /** @type {Map<string, (line: string) => void>} */
    const waiters = new Map();
    let helloResolve = /** @type {((value: boolean) => void) | undefined} */ (undefined);
    const helloPromise = new Promise((resolve) => { helloResolve = resolve; });
    const timer = setTimeout(() => finish({ execOk: false, execDetail: "the smoke session timed out", fsOk: false, fsDetail: "the smoke session timed out" }), 30_000);
    /** @param {{ execOk: boolean, execDetail: string, fsOk: boolean, fsDetail: string }} value - the leg verdicts. */
    const finish = (value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try { child.stdin.write("SHUTDOWN\n"); } catch { /* the resident may already be gone */ }
      setTimeout(() => {
        try { child.kill(); } catch { /* already gone */ }
        settle({ digestMatches, fsError, ...value });
      }, 150);
    };
    child.stdout.on("data", (chunk) => {
      buffer += String(chunk);
      for (;;) {
        const newline = buffer.indexOf("\n");
        if (newline < 0) break;
        const line = buffer.slice(0, newline).trim();
        buffer = buffer.slice(newline + 1);
        if (line.length === 0) continue;
        const parsed = parseAgentLine(line);
        if (parsed.type === "hello") {
          helloSeen = true;
          if (expectedDigest.length > 0 && parsed.digest !== expectedDigest) digestMatches = false;
          helloResolve?.(true);
          continue;
        }
        if (parsed.type === "ack" || parsed.type === "pong" || parsed.type === "unknown") continue;
        const id = parsed.type === "result" || parsed.type === "agentError" || parsed.type === "fsError" ? parsed.id : "";
        const waiter = waiters.get(id);
        if (waiter !== undefined) {
          waiters.delete(id);
          waiter(line);
        }
      }
    });
    let childGone = false;
    child.on("error", (error) => finish({ execOk: false, execDetail: error.message, fsOk: false, fsDetail: error.message }));
    // A dead resident's pipe surfaces as EPIPE on the write side; the exit
    // handler names the cause, so the write-side error is swallowed.
    child.stdin.on("error", () => { /* named by the exit handler */ });
    child.on("close", () => {
      childGone = true;
      if (settled) return;
      // The same pipe-ordering race the handshake probe guards: a buffered
      // HELLO counts even when the data event has not fired yet.
      if (!helloSeen && buffer.includes("HELLO|")) {
        helloSeen = true;
        helloResolve?.(true);
      }
      if (!settled && waiters.size > 0) finish({ execOk: false, execDetail: "the resident exited mid-smoke", fsOk: false, fsDetail: "the resident exited mid-smoke" });
    });
    /** Send one request and resolve with the reply line that answers it.
     * @param {string} id - the request id.
     * @param {string[]} lines - the frame's lines. */
    const request = (id, lines) => new Promise((resolve) => {
      waiters.set(id, resolve);
      child.stdin.write(`${lines.join("\n")}\n`);
    });
    (async () => {
      // The race's losing timer must be cleared: a live timer keeps the
      // process lingering ~5 s past the report — per invocation.
      await new Promise((resolve) => {
        const wait = setTimeout(resolve, 5000);
        helloPromise.then(() => { clearTimeout(wait); resolve(true); });
      });
      if (!helloSeen) return finish({ execOk: false, execDetail: "no HELLO", fsOk: false, fsDetail: "no HELLO" });
      if (childGone) return finish({ execOk: false, execDetail: "the resident exited mid-smoke", fsOk: false, fsDetail: "the resident exited mid-smoke" });
      const execId = "smoke-exec";
      const execLine = await request(execId, encodeExecFrame({ id: execId, cwd: "/tmp", argv: ["uname", "-m"], timeoutMs: 15_000, maxOutputBytes: 4096 }));
      const execParsed = parseAgentLine(execLine);
      const execAnswer = execParsed.type === "result" ? execParsed.stdout.toString("utf8").trim() : "";
      const execOk = execParsed.type === "result" && execParsed.exitCode === 0 && execAnswer.length > 0;
      const execDetail = execOk
        ? `uname -m answered "${execAnswer}" over the frame round trip`
        : execParsed.type === "result"
          ? `exit ${execParsed.exitCode}: ${execParsed.stderr.toString("utf8").slice(0, 120)}`
          : execParsed.type === "agentError"
            ? `${execParsed.reason}: ${execParsed.message}`
            : `unexpected reply: ${execLine.slice(0, 80)}`;
      const mkId = "smoke-mktemp";
      const mkLine = await request(mkId, encodeExecFrame({ id: mkId, cwd: "/tmp", argv: ["mktemp", "-d", "/tmp/dsh-doctor-smoke-XXXXXXXX"], timeoutMs: 15_000, maxOutputBytes: 4096 }));
      const mkParsed = parseAgentLine(mkLine);
      const dir = mkParsed.type === "result" && mkParsed.exitCode === 0 ? mkParsed.stdout.toString("utf8").trim() : "";
      if (dir.length === 0) {
        return finish({ execOk, execDetail, fsOk: false, fsDetail: "the temp dir for the batch leg could not be created" });
      }
      const fsbId = "smoke-fsb";
      const fsbLine = await request(fsbId, encodeFsbFrame({ id: fsbId, timeoutMs: 15_000, ops: [{ op: "stat", args: [dir] }, { op: "list", args: [dir] }] }));
      const fsbParsed = parseAgentLine(fsbLine);
      const payload = fsbParsed.type === "result" ? fsbParsed.stdout.toString("utf8") : "";
      const fsOk = fsbParsed.type === "result" && fsbParsed.exitCode === 0 && payload.includes("OK 1") && payload.includes("OK 2");
      // A refused batch answers `BAD <op>|<reason>|<base64 message>` inside
      // the RES payload. Decode it here so the report names the cause instead
      // of printing base64 at the user.
      if (!fsOk && fsbParsed.type === "result") {
        const bad = /^BAD (\d+)\|([a-z]+)\|([A-Za-z0-9+/=]+)/.exec(payload);
        if (bad !== null) {
          let message = "";
          try {
            message = Buffer.from(bad[3] ?? "", "base64").toString("utf8").trim();
          } catch {
            // Undecodable payload: the raw head below still names the op.
          }
          fsError = { op: Number(bad[1] ?? 0), reason: bad[2] ?? "io", message };
        }
      }
      const rmId = "smoke-cleanup";
      const rmLine = await request(rmId, encodeExecFrame({ id: rmId, cwd: "/tmp", argv: ["rm", "-rf", dir], timeoutMs: 15_000, maxOutputBytes: 4096 }));
      const rmParsed = parseAgentLine(rmLine);
      const cleanupOk = rmParsed.type === "result" && rmParsed.exitCode === 0;
      const fsDetail = fsOk
        ? `stat + list over ${dir} answered one batch round trip${cleanupOk ? "; the dir is removed" : `; CLEANUP FAILED — ${dir} is left behind`}`
        : fsbParsed.type === "result"
          ? fsError === undefined
            ? `exit ${fsbParsed.exitCode}: ${payload.slice(0, 120)}${cleanupOk ? "" : `; cleanup failed, ${dir} is left behind`}`
            : `operation ${fsError.op} (${fsError.reason}): ${fsError.message.slice(0, 160) || payload.slice(0, 120)}${cleanupOk ? "" : `; cleanup failed, ${dir} is left behind`}`
          : fsbParsed.type === "fsError"
            ? `${fsbParsed.reason}: ${fsbParsed.message}`
            : `unexpected reply: ${fsbLine.slice(0, 80)}`;
      return finish({ execOk, execDetail, fsOk, fsDetail });
    })().catch((error) => finish({ execOk: false, execDetail: /** @type {Error} */ (error).message, fsOk: false, fsDetail: /** @type {Error} */ (error).message }));
  });
}

/**
 * The confined-profile smoke: the shipped bwrap builder's per-command shape,
 * run against a distro temp dir — a write inside the granted root must run,
 * a write outside it (into the read-only-bound /etc) must be refused. These
 * are the two assertions `probe:sandbox` makes, in miniature, so the doctor's
 * verdict covers the fence and not just the binary.
 * @param {string} distro - the distro.
 * @returns {Promise<{ ok: boolean, flaked: boolean, detail: string }>} the fence verdict.
 */
export async function runSandboxSmoke(distro) {
  const dirAnswer = await askDistro(distro, 'd=$(mktemp -d /tmp/dsh-doctor-smoke-XXXXXXXX) && printf %s "$d"');
  const dir = dirAnswer.stdout.trim();
  if (dir.length === 0) return { ok: false, flaked: !dirAnswer.ok && dirAnswer.flaked, detail: "the temp dir for the fence leg could not be created" };
  // The cleanup below runs `rm -rf` on this value: only the shape mktemp
  // prints for the pattern above is ever accepted.
  if (!/^\/tmp\/dsh-doctor-smoke-[A-Za-z0-9]+$/u.test(dir)) {
    return { ok: false, flaked: false, detail: "the temp dir for the fence leg came back malformed" };
  }
  const prefix = bwrapArgvPrefix({ mode: "workspace-write", workspaceRoot: dir }, {});
  const inside = await run([WSL, "-d", distro, "--exec", ...prefix, "sh", "-c", 'printf ok > "$0" && cat "$0"', `${dir}/inside`]);
  const outside = await run([WSL, "-d", distro, "--exec", ...prefix, "sh", "-c", 'printf no > "$0" 2>/dev/null', "/etc/dsh-doctor-smoke-refuse"]);
  const cleanup = await askDistro(distro, `rm -rf -- ${shQuote(dir)}`);
  const flaked = [inside, outside, cleanup].some((answer) => isFlake(answer));
  const insideOk = inside.ok && inside.stdout.trim() === "ok";
  const outsideRefused = !outside.ok;
  const ok = insideOk && outsideRefused;
  return {
    ok,
    flaked,
    detail: `a write inside ${dir} ${insideOk ? "ran" : "was REFUSED (the profile broke)"} and a write to /etc ${outsideRefused ? "was refused" : "RAN (the fence is open)"} — the shipped workspace-write shape${cleanup.ok ? "" : `; CLEANUP FAILED — ${dir} is left behind`}`,
  };
}

/**
 * Ask one yes/no question on the terminal.
 * @param {string} question - the prompt.
 * @param {boolean} yes - skip the prompt when true.
 * @returns {Promise<boolean>} the answer; false without a TTY.
 */
export async function confirm(question, yes) {
  if (yes) return true;
  if (!process.stdin.isTTY) return false;
  // The question goes to stderr: with `--json`, stdout is the report and
  // nothing else, and a prompt is not part of it.
  const rl = createInterface({ input: process.stdin, output: process.stderr });
  try {
    const answer = await rl.question(`${question} [y/N] `);
    return /^y(es)?$/i.test(answer.trim());
  } finally {
    rl.close();
  }
}
