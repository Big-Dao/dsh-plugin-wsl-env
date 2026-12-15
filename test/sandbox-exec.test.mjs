/**
 * Assertion checks for the routed-sandbox handle — the facade that runs a
 * root-plane `bwrap` profile on the warm resident and degrades to the caller's
 * one-shot handle when the agent is out.
 *
 * The behaviour worth pinning is the collected shape the routed callers read:
 * the per-stream tail budgets (the agent enforces ONE cap per request), the
 * translated environment, and exactly-once delegation when the agent is out.
 * Pure shaping over injected collaborators, so every outcome is reachable
 * without a distro.
 *
 *   node test/sandbox-exec.test.mjs
 */
import assert from "node:assert/strict";
import { AgentRequestStateUnknownError, AgentUnavailableError } from "../lib/agent-errors.js";
import { sandboxExecutionHandle } from "../lib/sandbox-exec.js";

/** The profile every check routes. */
const ARGV = ["bwrap", "--ro-bind", "/", "/", "--bind", "/home/andy/proj", "/home/andy/proj", "--", "git", "status"];
/** The Linux working directory. */
const CWD = "/home/andy/proj";
/** Per-stream budgets: stdout is the wire cap, stderr is a narrower tail. */
const CAPS = { stdout: 64_000, stderr: 16_384 };

let passed = 0;
/** @type {Array<[string, () => Promise<void>]>} */
const checks = [];
/**
 * Defers one check.
 * @param {string} name - the check's name.
 * @param {() => Promise<void>} fn - the check's assertions.
 */
const check = (name, fn) => checks.push([name, fn]);

/**
 * A fake resident: records exec options, then resolves or rejects from a script.
 * @param {Array<import("../lib/agent-exec.js").AgentExecResult | Error>} script - outcomes, one per call.
 * @returns {import("../lib/agent-exec.js").AgentExecRunner & { calls: import("../lib/agent-exec.js").AgentExecRequest[] }} the fake runner.
 */
function fakeAgent(script) {
  /** @type {import("../lib/agent-exec.js").AgentExecRequest[]} */
  const calls = [];
  return {
    calls,
    exec(options) {
      calls.push(options);
      const [outcome] = script.splice(0, 1);
      if (outcome === undefined) throw new Error("the fake agent ran out of scripted outcomes");
      if (outcome instanceof Error) return Promise.reject(outcome);
      return Promise.resolve(outcome);
    },
  };
}

/**
 * A fake one-shot handle carrying only what the facade reads.
 * @param {{stdout?: string, stderr?: string}} [texts] - the streams it serves.
 * @returns {import("@deepseek-ai/dsh-subprocess").SubprocessHandle & {terminated: number}} the fake handle.
 */
function fakeFallback(texts = {}) {
  const stdout = texts.stdout ?? "";
  const stderr = texts.stderr ?? "";
  return /** @type {any} */ ({
    terminated: 0,
    collected: {
      stdout: { readFrom: (/** @type {number} */ from) => ({ text: stdout.slice(from), lossy: false, nextOffset: stdout.length }) },
      stderr: { readFrom: (/** @type {number} */ from) => ({ text: stderr.slice(from), lossy: false, nextOffset: stderr.length }) },
    },
    done: Promise.resolve({ exitCode: 0, signal: null }),
    terminate() { this.terminated += 1; },
    waits: 0,
    async waitForExit() { this.waits += 1; return true; },
  });
}

check("a successful exec reports the exit code and fills the collected streams", async () => {
  const agent = fakeAgent([{ exitCode: 0, stdout: Buffer.from(" M src/a.ts\n"), stderr: Buffer.alloc(0) }]);
  const handle = sandboxExecutionHandle({
    agent,
    cwd: CWD,
    argv: ARGV,
    env: { GIT_INDEX_FILE: "/mnt/c/Temp/dsh-git/index" },
    caps: CAPS,
    spawnFallback: () => fakeFallback(),
  });
  assert.deepEqual(await handle.done, { exitCode: 0, signal: null });
  assert.equal(handle.collected.stdout?.readFrom(0).text, " M src/a.ts\n");
  assert.equal(agent.calls.length, 1, "the agent ran the command once");
  const call = agent.calls[0];
  assert.ok(call, "the call was recorded");
  assert.equal(call.cwd, CWD);
  assert.deepEqual(call.argv, ARGV);
  assert.equal(call.maxOutputBytes, CAPS.stdout, "the wire cap is the larger stream budget");
  assert.deepEqual(call.env, { GIT_INDEX_FILE: "/mnt/c/Temp/dsh-git/index" }, "the translated environment rides the request");
  assert.equal(call.stdin, undefined, "no stdin payload means none is sent");
});

check("each stream is cut at its own tail budget", async () => {
  const agent = fakeAgent([{
    exitCode: 1,
    stdout: Buffer.alloc(10, 0x61),
    stderr: Buffer.concat([Buffer.alloc(20_000, 0x62), Buffer.from("fatal: the cause\n")]),
    truncated: { stdout: false, stderr: false },
  }]);
  const handle = sandboxExecutionHandle({ agent, cwd: CWD, argv: ARGV, env: {}, caps: CAPS, spawnFallback: () => fakeFallback() });
  await handle.done;
  const stderr = handle.collected.stderr?.readFrom(0);
  assert.equal(stderr?.lossy, true, "over its own budget is lossy");
  assert.equal(stderr?.text.length, CAPS.stderr, "cut at the caller's stderr tail");
  assert.ok(stderr?.text.endsWith("fatal: the cause\n"), "the LAST lines survive the cut");
  assert.equal(handle.collected.stdout?.readFrom(0).lossy, false, "a stream under its budget is intact");
});

check("the agent's own truncation flag reaches the caller", async () => {
  const agent = fakeAgent([{ exitCode: 0, stdout: Buffer.alloc(64_000, 0x61), stderr: Buffer.alloc(0), truncated: { stdout: true, stderr: false } }]);
  const handle = sandboxExecutionHandle({ agent, cwd: CWD, argv: ARGV, env: {}, caps: CAPS, spawnFallback: () => fakeFallback() });
  await handle.done;
  const stdout = handle.collected.stdout?.readFrom(0);
  assert.equal(stdout?.text.length, CAPS.stdout);
  assert.equal(stdout?.lossy, true, "a cut landing exactly on the wire cap is still lossy");
});

check("an agent that is out delegates once to the one-shot handle", async () => {
  const agent = fakeAgent([new AgentUnavailableError("agent is out")]);
  const fallback = fakeFallback({ stdout: "fallback stdout", stderr: "fallback stderr" });
  let built = 0;
  const handle = sandboxExecutionHandle({
    agent,
    cwd: CWD,
    argv: ARGV,
    env: {},
    caps: CAPS,
    spawnFallback: () => { built += 1; return fallback; },
  });
  assert.deepEqual(await handle.done, { exitCode: 0, signal: null });
  assert.equal(built, 1, "the fallback is built at most once");
  assert.equal(handle.collected.stdout?.readFrom(0).text, "fallback stdout", "the delegate's own reader serves the streams");
  assert.equal(handle.collected.stderr?.readFrom(0).text, "fallback stderr");
});

check("a request whose in-flight state is unknown is never replayed one-shot", async () => {
  const unknown = new AgentRequestStateUnknownError("the resident died with the request in flight");
  const agent = fakeAgent([unknown]);
  let built = 0;
  const handle = sandboxExecutionHandle({
    agent,
    cwd: CWD,
    argv: ARGV,
    env: {},
    caps: CAPS,
    spawnFallback: () => { built += 1; return fakeFallback(); },
  });
  await assert.rejects(handle.done, (error) => error === unknown);
  assert.equal(built, 0, "a command that may already have run must not be replayed");
});

check("the drain wait answers true once the routed command settled", async () => {
  const agent = fakeAgent([{ exitCode: 0, stdout: Buffer.alloc(0), stderr: Buffer.alloc(0) }]);
  const handle = sandboxExecutionHandle({ agent, cwd: CWD, argv: ARGV, env: {}, caps: CAPS, spawnFallback: () => fakeFallback() });
  await handle.done;
  assert.equal(typeof handle.waitForExit, "function", "the seam's drain verb exists on the routed handle");
  assert.equal(await handle.waitForExit(), true, "a settled foreground exec leaves the range empty");
});

check("the drain wait delegates to the one-shot handle", async () => {
  const agent = fakeAgent([new AgentUnavailableError("agent is out")]);
  const fallback = /** @type {any} */ (fakeFallback());
  const handle = sandboxExecutionHandle({ agent, cwd: CWD, argv: ARGV, env: {}, caps: CAPS, spawnFallback: () => fallback });
  await handle.done;
  assert.equal(await handle.waitForExit(), true);
  assert.equal(fallback.waits, 1, "the delegate owns its own range");
});

check("an aborted drain wait answers false without waiting", async () => {
  const agent = fakeAgent([{ exitCode: 0, stdout: Buffer.alloc(0), stderr: Buffer.alloc(0) }]);
  const handle = sandboxExecutionHandle({ agent, cwd: CWD, argv: ARGV, env: {}, caps: CAPS, spawnFallback: () => fakeFallback() });
  await handle.done;
  const controller = new AbortController();
  controller.abort();
  assert.equal(await handle.waitForExit(controller.signal), false);
});

check("a cancelled handle settles as killed instead of running", async () => {
  const agent = fakeAgent([{ exitCode: 0, stdout: Buffer.alloc(0), stderr: Buffer.alloc(0) }]);
  const controller = new AbortController();
  controller.abort();
  const handle = sandboxExecutionHandle({ agent, cwd: CWD, argv: ARGV, env: {}, caps: CAPS, signal: controller.signal, spawnFallback: () => fakeFallback() });
  assert.deepEqual(await handle.done, { exitCode: null, signal: "SIGTERM" });
  assert.equal(agent.calls.length, 0, "an aborted handle never reaches the agent");
});

check("killing after delegation terminates the one-shot handle", async () => {
  const agent = fakeAgent([new AgentUnavailableError("agent is out")]);
  const fallback = /** @type {any} */ (fakeFallback());
  // The delegate's outcome stays pending, so the kill arrives while it runs.
  fallback.done = new Promise(() => {});
  /** @type {(handle: unknown) => void} */
  let delegated = () => {};
  const built = new Promise((resolve) => { delegated = resolve; });
  const handle = sandboxExecutionHandle({
    agent,
    cwd: CWD,
    argv: ARGV,
    env: {},
    caps: CAPS,
    spawnFallback: () => { delegated(fallback); return fallback; },
  });
  void handle.done.catch(() => {});
  await built;
  handle.kill?.();
  await new Promise((resolve) => setTimeout(resolve, 10));
  assert.equal(fallback.terminated, 1, "the delegate's termination verb is the one used");
});

for (const [name, fn] of checks) await runCheck(name, fn);
console.log(`\n${passed}/${checks.length} sandbox exec checks pass`);
if (passed < checks.length) process.exitCode = 1;

/**
 * Runs one check, printing its verdict; a throw fails the process exit code.
 * @param {string} name - the check's name.
 * @param {() => Promise<void>} fn - the check's assertions.
 */
async function runCheck(name, fn) {
  try {
    await fn();
    passed += 1;
    console.log(`PASS  ${name}`);
  } catch (error) {
    console.log(`FAIL  ${name}\n      ${/** @type {Error} */ (error).message}`);
    process.exitCode = 1;
  }
}
