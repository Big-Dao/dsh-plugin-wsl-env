/**
 * Assertion checks for the distro-side terminal activity observation: the
 * probe builder, the parser, and the transparent handle wrapper that installs
 * the replacement `inspectActivity`. Pure checks run anywhere; script-level
 * checks run under POSIX `sh` with controlled `cat`/`grep` fixtures, plus a
 * live leg against real `/proc` on Linux only.
 *
 *   node test/terminal-activity.test.mjs
 */

import { createCheckHarness } from "./check-harness.mjs";
import { spawn, spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import assert from "node:assert/strict";
import { parseTerminalActivity, TERMINAL_ID_ENV, terminalActivityProbe, wrapTerminalHandle } from "../lib/terminal-activity.js";

const { check, runChecks } = createCheckHarness();

/**
 * @param {number} ms - how long to wait.
 * @returns {Promise<void>} resolves after the delay.
 */
const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

check("the probe targets the distro shell with the id as an argument, never interpolated", () => {
  const id = "probe-$(rm -rf /)-id";
  const probe = terminalActivityProbe(id);
  assert.deepEqual(probe.cwd, "/");
  assert.deepEqual(probe.argv.slice(0, 2), ["sh", "-c"]);
  assert.equal(probe.argv[3], "sh", "the script's own $0");
  assert.equal(probe.argv[4], id, "the id rides as $1");
  const script = probe.argv[2];
  assert.ok(script !== undefined, "the script rides as one argv element");
  assert.equal(script.includes(id), false, "the id is not interpolated into the script text");
  assert.equal(script.includes("[["), false, "POSIX sh only — no bashisms");
  assert.ok(script.includes("grep -F -c -x -- "), "fixed-string, whole-line grep with end-of-options guard");
});

check("parseTerminalActivity maps the three reported states and rejects anything else", () => {
  assert.equal(parseTerminalActivity("busy\n"), "busy");
  assert.equal(parseTerminalActivity("idle\n"), "idle");
  assert.equal(parseTerminalActivity("unknown\n"), "unknown");
  assert.equal(parseTerminalActivity(Buffer.from("idle\n")), "idle");
  assert.equal(parseTerminalActivity(""), undefined);
  assert.equal(parseTerminalActivity("sh: line 1: boom: not found\n"), undefined);
  assert.equal(parseTerminalActivity("0\n"), undefined);
});

check("wrapTerminalHandle forwards methods bound to the real handle", () => {
  /** @type {{pid: number, write(text: string): string}} */
  const handle = {
    pid: 4242,
    /** @param {string} text - the bytes to write. @returns {string} the echoed write. */
    write(text) {
      return `wrote:${this.pid}:${text}`;
    },
  };
  const wrapped = wrapTerminalHandle(/** @type {import("@deepseek-ai/dsh-subprocess").SubprocessTerminalHandle} */ (/** @type {unknown} */ (handle)), async () => ({ state: "idle", revision: 1 }));
  assert.equal(wrapped.pid, 4242, "non-function props pass through");
  assert.equal(wrapped.write("x"), "wrote:4242:x", "methods see the real handle as this");
  assert.notEqual(wrapped, handle);
});

check("wrapTerminalHandle replaces inspectActivity wholesale", async () => {
  const handle = /** @type {import("@deepseek-ai/dsh-subprocess").SubprocessTerminalHandle} */ (/** @type {unknown} */ ({ inspectActivity: async () => ({ state: "unknown", revision: 0 }) }));
  const wrapped = wrapTerminalHandle(handle, async () => ({ state: "idle", revision: 7 }));
  // The controller binds the property off the wrapped object — the replacement
  // must survive exactly that access pattern.
  const bound = wrapped.inspectActivity.bind(wrapped);
  assert.deepEqual(await bound(), { state: "idle", revision: 7 });
});

if (process.platform !== "win32") {
  /**
   * Run the real probe script under POSIX `sh` with optional fake `cat` and/or
   * `grep` programs first on `PATH`. Real `sh` and `tr` (and real `grep` when
   * not faked) run, so quoting, `-F -x --` flags, NUL translation and exit
   * status handling are exercised for real.
   * @param {string} id - the terminal id (`$1`).
   * @param {{ catBody?: string, grepBody?: string, grepMode?: number }} [fakes] - fixture bodies.
   * @returns {{ state: "busy" | "idle" | "unknown" | undefined, stdout: string, stderr: string, dir: string }} the parsed and raw verdicts.
   */
  const runScriptWithFakes = (id, { catBody, grepBody, grepMode } = {}) => {
    const dir = mkdtempSync(join(tmpdir(), "dsh-term-probe-"));
    try {
      if (catBody !== undefined) {
        writeFileSync(join(dir, "cat"), `#!/bin/sh\n${catBody}\n`);
        chmodSync(join(dir, "cat"), 0o755);
      }
      if (grepBody !== undefined) {
        writeFileSync(join(dir, "grep"), `#!/bin/sh\n${grepBody}\n`);
        chmodSync(join(dir, "grep"), grepMode ?? 0o755);
      }
      const probe = terminalActivityProbe(id);
      const res = spawnSync("sh", probe.argv.slice(1), {
        encoding: "utf8",
        timeout: 5_000,
        env: { ...process.env, PATH: `${dir}:${process.env.PATH ?? "/usr/bin:/bin"}` },
      });
      return { state: parseTerminalActivity(res.stdout), stdout: res.stdout, stderr: res.stderr, dir };
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  };

  check("probe script under sh maps n=0 to unknown, n=1 to idle and n>1 to busy", () => {
    const id = "probe-sh-counts";
    const zero = runScriptWithFakes(id, { catBody: "printf 'PATH=/usr/bin\\000HOME=/root\\000'" });
    assert.equal(zero.state, "unknown", "zero marked processes is unknown, never idle");
    const one = runScriptWithFakes(id, { catBody: `printf 'PATH=/usr/bin\\000${TERMINAL_ID_ENV}=${id}\\000'` });
    assert.equal(one.state, "idle", "exactly one marked process is idle at prompt");
    const two = runScriptWithFakes(id, { catBody: `printf '${TERMINAL_ID_ENV}=${id}\\000${TERMINAL_ID_ENV}=${id}\\000'` });
    assert.equal(two.state, "busy", "more than one marked process is busy");
    const partialLine = runScriptWithFakes(id, { catBody: `printf '${TERMINAL_ID_ENV}=${id}-suffix\\000'` });
    assert.equal(partialLine.state, "unknown", "-x requires the whole line, not a prefix match");
  });

  check("probe script reports unknown on grep errors (exit >= 2), non-numeric counts and empty id", () => {
    const id = "probe-sh-errors";
    assert.equal(runScriptWithFakes(id, { grepBody: "printf '1\\n'; exit 2" }).state, "unknown", "exit 2 with a plausible 1 is still an error, not idle");
    assert.equal(runScriptWithFakes(id, { grepBody: "exit 2" }).state, "unknown", "bare grep failure is unknown");
    assert.equal(runScriptWithFakes(id, { grepBody: "printf 'oops\\n'; exit 0" }).state, "unknown", "non-numeric count is unknown");
    assert.equal(runScriptWithFakes(id, { grepBody: "printf '\\n'; exit 0" }).state, "unknown", "empty count is unknown");
    assert.equal(runScriptWithFakes(id, { grepBody: "printf '0\\n'; exit 0" }).state, "unknown", "n=0 is unknown even if grep exited 0");
    assert.equal(runScriptWithFakes(id, { grepBody: "printf '%s\\n' '-1'; exit 0" }).state, "unknown", "negative count is unknown");
    // Unreadable /proc under hidepid: cat fails on every entry and emits nothing.
    assert.equal(runScriptWithFakes(id, { catBody: "exit 1" }).state, "unknown", "unreadable environs yield n=0 -> unknown, not idle");
    // Unexecutable grep (exit 126 from sh) also yields unknown.
    assert.equal(runScriptWithFakes(id, { grepBody: "exit 0", grepMode: 0o644 }).state, "unknown", "grep that cannot execute is unknown");
    // Empty id must never match a bare `DSH_TERMINAL_ID=` line in some process.
    assert.equal(runScriptWithFakes("", { catBody: `printf '${TERMINAL_ID_ENV}=\\000'` }).state, "unknown", "an empty terminal id is unknown");
  });

  check("probe script uses fixed-string grep and is immune to option-looking or hostile ids", () => {
    const regexId = "term[abc].*";
    // If grep treated the id as a regex, `DSH_TERMINAL_ID=terma` would match.
    assert.equal(runScriptWithFakes(regexId, { catBody: `printf '${TERMINAL_ID_ENV}=terma\\000'` }).state, "unknown", "regex metacharacters in the id do not match other ids");
    assert.equal(runScriptWithFakes(regexId, { catBody: `printf '${TERMINAL_ID_ENV}=${regexId}\\000'` }).state, "idle", "the literal id itself matches");
    const dashId = "-rf";
    assert.equal(runScriptWithFakes(dashId, { catBody: `printf '${TERMINAL_ID_ENV}=${dashId}\\000'` }).state, "idle", "an id starting with '-' is not parsed as a grep flag");
    // Hostile command substitution in the id must never execute: `$1` is a
    // positional parameter and the pattern is quoted.
    const sentinelDir = mkdtempSync(join(tmpdir(), "dsh-term-sentinel-"));
    try {
      const marker = join(sentinelDir, "pwned");
      const hostile = `$(touch "${marker}")`;
      const hostileRes = runScriptWithFakes(hostile, { catBody: `printf '${TERMINAL_ID_ENV}=other\\000'` });
      assert.equal(hostileRes.state, "unknown");
      assert.equal(existsSync(marker), false, "no command substitution ran from the terminal id");
      const quotedRes = runScriptWithFakes(`x" ; touch "${marker}" ; echo "`, { catBody: "printf 'nothing\\000'" });
      assert.equal(quotedRes.state, "unknown");
      assert.equal(existsSync(marker), false, "quotes in the id cannot break out of the shell string");
    } finally {
      rmSync(sentinelDir, { recursive: true, force: true });
    }
  });

  check("the live /proc probe reports unknown with no marker, idle for one marked process, busy for two, unknown again after exit", async () => {
    const id = "terminal-activity-live-check";
    const probe = terminalActivityProbe(id);
    const run = () => parseTerminalActivity(spawnSync("sh", probe.argv.slice(1), { encoding: "utf8", timeout: 10_000 }).stdout);
    /**
     * Poll the probe until it reports the wanted state, so a loaded suite cannot
     * fail the check by delaying the mark's exec past a fixed sleep.
     * @param {"busy" | "idle" | "unknown"} want - the state to wait for.
     * @param {number} timeoutMs - the deadline.
     * @returns {Promise<boolean>} whether the state was observed.
     */
    const waitFor = async (want, timeoutMs) => {
      const deadline = Date.now() + timeoutMs;
      while (Date.now() < deadline) {
        if (run() === want) return true;
        await delay(50);
      }
      return run() === want;
    };
    assert.equal(run(), "unknown", "zero marked processes is unknown, not idle");

    // `exec sleep` replaces the shell image in the same pid with the marker in
    // its exec-time environment: exactly ONE marked process, no child of its
    // own. A runtime `export` without exec would not show in /proc/<pid>/environ.
    const first = spawn("sh", ["-c", "exec sleep 8"], { stdio: "ignore", detached: true, env: { ...process.env, [TERMINAL_ID_ENV]: id } });
    let second;
    try {
      assert.equal(await waitFor("idle", 2500), true, "one marked process (shell at prompt equivalent) is idle");
      second = spawn("sh", ["-c", "exec sleep 8"], { stdio: "ignore", detached: true, env: { ...process.env, [TERMINAL_ID_ENV]: id } });
      assert.equal(await waitFor("busy", 2500), true, "two marked processes are busy");
    } finally {
      first.kill("SIGKILL");
      second?.kill("SIGKILL");
    }
    assert.equal(await waitFor("unknown", 2500), true, "once no marked process remains, the probe cannot confirm idle and answers unknown");
  });
}

await runChecks("terminal-activity");
