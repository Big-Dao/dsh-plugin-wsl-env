/**
 * Parity and fallback-handle contract tests for `WslShellExecutor`'s agent and
 * one-shot paths (#171 items 5 and 6):
 *
 * - `onExpiry: "none"` arms no timeout on either path;
 * - `stdin` reaches the agent request and the one-shot spawn's stdin data;
 * - per-spec `stdoutMaxBytes` reaches both paths (not just `config.maxOutputBytes`);
 * - `forwardEnv` reads host `process.env` on unconfined `spawnSpec` and rides
 *   `bwrap --setenv` (never outer WSLENV) on confined launches;
 * - `sandbox: false` + `sessionSandbox` runs in a `danger-full-access` scope with
 *   no bwrap confinement;
 * - caller mid-flight `AbortSignal` cancellation resolves `{ aborted: true, ... }`
 *   on BOTH paths instead of rejecting on the agent path;
 * - `retryOneShot` proxies `done`/`status`/`observed`/`sandbox`/`readOutput`/`kill`
 *   through one active handle, starts fallback at most once for any consumer,
 *   forwards `kill()` to a fallback that starts later, and never silently drops
 *   an explicit `sessionSandbox: true` scope.
 *
 *   node --test test/agent-exec-parity.test.mjs
 */

import assert from "node:assert/strict";
import test from "node:test";
import { Context } from "@deepseek-ai/cordis";
import { configureAgentBackend } from "../lib/native-agent.js";
import { AgentUnavailableError, SpawnError } from "../lib/agent-errors.js";
import { WslShellExecutor } from "../lib/wsl-shell.js";
import { AGENT_READONLY_PRIVATE_RUN_DIR, prefixPrivateRunDir } from "../lib/bwrap.js";
import { SessionRuntimes } from "../lib/session-runtime.js";

configureAgentBackend("shell");

const DISTRO = "ubuntu";
const WORKSPACE = "\\\\wsl.localhost\\ubuntu\\home\\andy\\proj";
const LINUX_WORKSPACE = "/home/andy/proj";

/** @typedef {import("../lib/wsl-shell.js").ShellExecution} ShellExecutionT */
/** @typedef {import("@deepseek-ai/dsh-subprocess").SubprocessSpawnSpec} SpawnSpecT */
/** @typedef {import("@deepseek-ai/dsh-subprocess").SubprocessHandle} SubprocessHandleT */
/** @typedef {import("../lib/agent-exec.js").AgentExecRequest} AgentExecRequestT */

/**
 * @param {unknown} agent - the fake frame runner.
 * @returns {import("../lib/agent.js").WslAgent} typed as a WslAgent.
 */
const asAgent = (agent) => /** @type {import("../lib/agent.js").WslAgent} */ (agent);

/**
 * @param {unknown} handle - a fake handle.
 * @returns {ShellExecutionT} typed as ShellExecution.
 */
const asShellExecution = (handle) => /** @type {ShellExecutionT} */ (/** @type {unknown} */ (handle));

/**
 * @param {unknown} fn - a fake async factory.
 * @returns {WslShellExecutor["executeOneShot"]} typed as executeOneShot.
 */
const asOneShotFactory = (fn) => /** @type {WslShellExecutor["executeOneShot"]} */ (/** @type {unknown} */ (fn));

/**
 * @param {unknown} handle - a fake subprocess handle.
 * @returns {SubprocessHandleT} typed as SubprocessHandle.
 */
const asSubprocessHandle = (handle) => /** @type {SubprocessHandleT} */ (/** @type {unknown} */ (handle));

/**
 * @param {Partial<import("../lib/wsl-shell.js").ShellExecSpec>} [fields] - partial spec fields.
 * @returns {import("../lib/wsl-shell.js").ShellExecSpec} a spec typed for execute().
 */
const spec = (fields = {}) => /** @type {import("../lib/wsl-shell.js").ShellExecSpec} */ ({
  command: "echo hi",
  workdir: WORKSPACE,
  timeoutMs: 5_000,
  onExpiry: "kill",
  stdoutMaxBytes: 64_000,
  sandboxPolicy: { mode: "workspace-write", workspaceRoot: WORKSPACE },
  ...fields,
});

/**
 * @returns {{ promise: Promise<void>, resolve: () => void }} a void deferred.
 */
function voidDeferred() {
  /** @type {() => void} */
  let resolve = () => {};
  const promise = new Promise((r) => { resolve = () => r(undefined); });
  return { promise, resolve };
}

/**
 * A controllable ShellExecution-shaped handle whose settlement the test drives.
 * @param {{ stdout?: string, stderr?: string }} [init] - initial captured text.
 */
function makeFakeExecutionHandle({ stdout = "", stderr = "" } = {}) {
  const doneSignal = voidDeferred();
  let outText = stdout;
  let errText = stderr;
  const handle = {
    status: /** @type {"running" | "completed" | "killed"} */ ("running"),
    exitCode: /** @type {number | null} */ (null),
    signal: /** @type {string | null} */ (null),
    sandbox: /** @type {Record<string, unknown> | undefined} */ (undefined),
    killCalls: 0,
    resultCalls: 0,
    readOutputCalls: 0,
    done: doneSignal.promise,
    observed: {
      stdout: { readFrom: (/** @type {number} */ from) => ({ text: outText.slice(from), nextOffset: outText.length, lossy: false }) },
      stderr: { readFrom: (/** @type {number} */ from) => ({ text: errText.slice(from), nextOffset: errText.length, lossy: false }) },
    },
    readOutput() {
      handle.readOutputCalls += 1;
      return { delta: "delta-from-active", lossy: false };
    },
    /**
     * @param {{ exitCode?: number | null, signal?: string | null, stdout?: string, stderr?: string, sandbox?: Record<string, unknown> }} [outcome] - settlement facts.
     */
    settle(outcome = {}) {
      if (handle.status !== "running") return;
      outText = outcome.stdout ?? outText;
      errText = outcome.stderr ?? errText;
      handle.exitCode = outcome.exitCode === undefined ? 0 : outcome.exitCode;
      handle.signal = outcome.signal === undefined ? null : outcome.signal;
      if (outcome.sandbox !== undefined) handle.sandbox = outcome.sandbox;
      handle.status = handle.signal !== null || handle.exitCode === null ? "killed" : "completed";
      doneSignal.resolve();
    },
    kill() {
      handle.killCalls += 1;
      if (handle.status !== "running") return false;
      handle.settle({ exitCode: null, signal: "SIGTERM" });
      return true;
    },
    result() {
      handle.resultCalls += 1;
      return doneSignal.promise.then(() => ({
        exitCode: handle.exitCode,
        signal: handle.signal,
        timedOut: false,
        aborted: false,
        timeoutMs: 5_000,
        stdout: { text: outText, truncated: false },
        stderr: { text: errText, truncated: false },
        ...(handle.sandbox === undefined ? {} : { sandbox: handle.sandbox }),
      }));
    },
  };
  return handle;
}

/**
 * Build a WslShellExecutor with fakes at every external seam.
 * @param {{ sandbox?: boolean, sessionSandbox?: boolean | "auto", forwardEnv?: string[], viaAgent?: boolean, oneShotSpawn?: (spec: SpawnSpecT) => unknown, executionAgent?: { exec: (request: AgentExecRequestT) => Promise<unknown> | unknown }, runtimeAgent?: { exec: (request: AgentExecRequestT) => Promise<unknown> | unknown }, }} [options]
 */
function makeExecutor({ sandbox = true, sessionSandbox = false, forwardEnv, viaAgent = true, oneShotSpawn, executionAgent, runtimeAgent } = {}) {
  const policy = { mode: "workspace-write", workspaceRoot: WORKSPACE };
  const ctx = new Context();
  ctx.provide("sandboxPolicy", { defaultMode: policy.mode, resolve: () => policy });
  ctx.provide("subprocess", {
    spawn: (/** @type {SpawnSpecT} */ spawnSpec) => {
      if (oneShotSpawn === undefined) throw new Error("unexpected real one-shot spawn in test");
      return asSubprocessHandle(oneShotSpawn(spawnSpec));
    },
  });
  const executor = new WslShellExecutor(ctx, WslShellExecutor.Config({
    distro: DISTRO,
    shell: "/bin/zsh",
    sandbox,
    agent: viaAgent,
    sessionSandbox,
    agentBackend: "shell",
    ...(forwardEnv === undefined ? {} : { forwardEnv }),
  }));
  /** @type {Array<{ argv: string[], policy: object }>} */
  const confineCalls = [];
  if (sandbox) {
    executor.sandbox = /** @type {NonNullable<typeof executor.sandbox>} */ (/** @type {unknown} */ ({
      confine: (/** @type {string[]} */ argv, /** @type {object} */ policyObject) => {
        confineCalls.push({ argv, policy: policyObject });
        return Promise.resolve({
          argv: ["/usr/bin/bwrap", "--ro-bind", "/", "/", "--", ...argv],
          enforcement: "partial",
          denialSignatures: ["operation not permitted"],
          runnerFailureRules: [],
          windowsDrive: "visible",
        });
      },
    }));
  }
  /** @type {AgentExecRequestT[]} */
  const agentCalls = [];
  const defaultAgent = {
    exec: (/** @type {AgentExecRequestT} */ request) => {
      agentCalls.push(request);
      return Promise.resolve({ exitCode: 0, stdout: Buffer.alloc(0), stderr: Buffer.alloc(0), truncated: { stdout: false, stderr: false } });
    },
  };
  executor.executionAgent = () => asAgent(executionAgent ?? defaultAgent);
  executor.sessionScopeProbe = async () => "ok";
  /** @type {Array<Record<string, unknown>>} */
  const acquireCalls = [];
  executor.sessionRuntimes = /** @type {typeof executor.sessionRuntimes} */ (/** @type {unknown} */ ({
    acquire: (/** @type {Record<string, unknown>} */ request) => {
      acquireCalls.push(request);
      return {
        key: `k-${acquireCalls.length}`,
        unit: "u",
        agent: asAgent(runtimeAgent ?? defaultAgent),
        distro: String(request.distro),
        wslPath: "wsl.exe",
        refs: 1,
        sessionId: String(request.sessionId ?? ""),
      };
    },
    holds: () => true,
    release: async () => {},
  }));
  return { executor, confineCalls, agentCalls, acquireCalls };
}

/**
 * Map of `--setenv` pairs before the first `--` in an argv.
 * @param {readonly string[]} argv
 * @returns {Map<string, string>}
 */
function bwrapSetenv(argv) {
  const map = new Map();
  const sep = argv.indexOf("--");
  for (let i = 0; i < sep; i += 1) {
    if (argv[i] === "--setenv") {
      map.set(String(argv[i + 1]), String(argv[i + 2]));
      i += 2;
    }
  }
  return map;
}

test("parity 1: onExpiry none passes timeout 0 to agent and never times out on either path, while echoing timeoutMs", async () => {
  /** @type {number | undefined} */
  let agentTimeout;
  const slowAgent = {
    exec: (/** @type {AgentExecRequestT} */ { timeoutMs }) => {
      agentTimeout = timeoutMs;
      return new Promise((resolve) => setTimeout(() => resolve({ exitCode: 0, stdout: Buffer.from("slow-ok\n"), stderr: Buffer.alloc(0), truncated: { stdout: false, stderr: false } }), 60));
    },
  };
  const { executor: agentExec } = makeExecutor({ viaAgent: true, sandbox: false, executionAgent: slowAgent });
  const oneShotSpawn = (/** @type {SpawnSpecT} */ spawnSpec) => {
    let settled = false;
    let resolveDone = (/** @type {{ exitCode: number | null, signal: string | null }} */ _value) => {};
    const done = new Promise((r) => { resolveDone = r; });
    setTimeout(() => {
      if (settled) return;
      settled = true;
      resolveDone({ exitCode: 0, signal: null });
    }, 60);
    return {
      stdin: undefined, stdout: undefined, stderr: undefined, control: undefined,
      collected: { stdout: { readFrom: () => ({ text: settled ? "slow-ok\n" : "", nextOffset: settled ? 8 : 0, lossy: false }) }, stderr: { readFrom: () => ({ text: "", nextOffset: 0, lossy: false }) } },
      done,
      terminate: () => {
        assert.fail("onExpiry: none must never terminate a slow process at its nominal timeoutMs");
      },
      waitForExit: async () => true,
      _spawnSpec: spawnSpec,
    };
  };
  const { executor: osExec } = makeExecutor({ viaAgent: false, sandbox: false, oneShotSpawn });
  // Use a short resolved timeoutMs the old code would have killed at.
  const agentRun = await agentExec.execute(spec({ command: "sleep 0.06", sandboxPolicy: { mode: "danger-full-access", workspaceRoot: WORKSPACE }, timeoutMs: 20, onExpiry: "none" }));
  const agentResult = await agentRun.result();
  const osRun = await osExec.execute(spec({ command: "sleep 0.06", sandboxPolicy: { mode: "danger-full-access", workspaceRoot: WORKSPACE }, timeoutMs: 20, onExpiry: "none" }));
  const osResult = await osRun.result();
  assert.equal(agentTimeout, 0, "agent exec receives timeout 0 (no in-distro kill, no watchdog)");
  assert.equal(agentResult.timedOut, false, "agent path did not kill at 20 ms");
  assert.equal(agentResult.exitCode, 0);
  assert.equal(agentResult.timeoutMs, 20, "agent result echoes resolved timeoutMs even with onExpiry none");
  assert.equal(osResult.timedOut, false, "one-shot path did not kill at 20 ms");
  assert.equal(osResult.exitCode, 0);
  assert.equal(osResult.timeoutMs, 20);
});

test("parity 2 & 3: spec.stdin and resolved stdoutMaxBytes reach the agent frame (one-shot sends same stdin/cap)", async () => {
  /** @type {AgentExecRequestT | undefined} */
  let frame;
  const recordingAgent = {
    exec: (/** @type {AgentExecRequestT} */ request) => {
      frame = request;
      return Promise.resolve({ exitCode: 0, stdout: Buffer.from("out"), stderr: Buffer.from("err"), truncated: { stdout: false, stderr: false } });
    },
  };
  const { executor } = makeExecutor({ viaAgent: true, sandbox: false, executionAgent: recordingAgent });
  await (await executor.execute(spec({ stdin: "payload\nwith utf8 \u00e9\n", stdoutMaxBytes: 12_345 }))).result();
  assert.ok(frame !== undefined);
  assert.ok(frame.stdin instanceof Uint8Array, "stdin is passed as bytes");
  assert.equal(Buffer.from(frame.stdin).toString("utf8"), "payload\nwith utf8 \u00e9\n");
  assert.equal(frame.maxOutputBytes, 12_345, "per-spec stdoutMaxBytes wins over config.maxOutputBytes");

  // Without spec.stdoutMaxBytes, the configured budget is the fallback.
  await (await executor.execute(spec({}))).result();
  assert.equal(frame?.maxOutputBytes, 64_000, "config.maxOutputBytes is the default when spec omits stdoutMaxBytes");
  assert.equal(frame?.stdin, undefined, "absent stdin stays absent");

  // One-shot side of the same fields via real executeArgv + fake subprocess.spawn.
  /** @type {SpawnSpecT | undefined} */
  let spawnSeen;
  const { executor: osExec } = makeExecutor({
    viaAgent: false,
    sandbox: false,
    oneShotSpawn: (spawnSpec) => {
      spawnSeen = spawnSpec;
      return {
        stdin: undefined, stdout: undefined, stderr: undefined, control: undefined,
        collected: { stdout: { readFrom: () => ({ text: "out", nextOffset: 3, lossy: false }) }, stderr: { readFrom: () => ({ text: "err", nextOffset: 3, lossy: false }) } },
        done: Promise.resolve({ exitCode: 0, signal: null }),
        terminate: () => {},
        waitForExit: async () => true,
      };
    },
  });
  await (await osExec.execute(spec({ stdin: "payload\nwith utf8 \u00e9\n", stdoutMaxBytes: 12_345 }))).result();
  assert.ok(spawnSeen !== undefined);
  assert.deepEqual(spawnSeen.stdio.stdin, { data: "payload\nwith utf8 \u00e9\n" }, "one-shot writes the exact same stdin string");
  const stdoutCollect = /** @type {{ maxBytes: number }} */ (spawnSeen.stdio.stdout);
  assert.equal(stdoutCollect.maxBytes, 12_345, "one-shot stdout collect uses the same per-spec budget");
});

test("parity 4: forwardEnv reads host process.env for unconfined spawnSpec and rides bwrap --setenv (never WSLENV) when confined", async () => {
  const hostName = "DSH_TEST_PARITY_FWD";
  const nulSpecName = "DSH_TEST_PARITY_NUL";
  process.env[hostName] = "from-host-value";
  process.env["BAD:NAME"] = "must-not-forward";
  try {
    const { executor } = makeExecutor({ forwardEnv: [hostName, "BAD:NAME"], sandbox: false });
    const baseSpec = spec({ env: { [nulSpecName]: "a\0b" } });
    const plain = executor.spawnSpec(baseSpec, ["wsl.exe", "-d", DISTRO, "--exec", "/bin/zsh", "-lc", "echo hi"]);
    assert.ok(plain.env !== undefined);
    assert.equal(plain.env[hostName], "from-host-value", "unconfined spawn env carries the host value for the forwardEnv name");
    assert.ok(String(plain.env.WSLENV).split(":").includes(hostName), "unconfined WSLENV names the forwardEnv entry so WSL imports it");
    assert.equal(String(plain.env.WSLENV).split(":").includes("BAD:NAME"), false, "invalid env names never enter WSLENV");
    assert.equal(String(plain.env.WSLENV).split(":").filter((n) => n === hostName).length, 1, "each forwarded name is listed once");

    // Spec-declared value wins over host forwardEnv value, with no duplicate WSLENV entry.
    const override = executor.spawnSpec(spec({ env: { [hostName]: "from-spec" } }), ["wsl.exe", "-d", DISTRO, "--exec", "/bin/zsh", "-lc", "true"]);
    assert.equal(override.env?.[hostName], "from-spec");
    assert.equal(String(override.env?.WSLENV).split(":").filter((n) => n === hostName).length, 1);

    // Confined: variables ride INSIDE bwrap via --setenv; WSLENV stays empty so
    // wsl.exe never applies them to bwrap itself (#169.5 / #148 preserved).
    const hostArgv = executor.argv(baseSpec, DISTRO, "/bin/zsh", ["/usr/bin/bwrap", "--ro-bind", "/", "/", "--", "/bin/zsh", "-lc", "echo hi"]);
    const confined = executor.spawnSpec(baseSpec, hostArgv);
    assert.equal(confined.env?.WSLENV, "", "confined launches import nothing through outer WSLENV");
    const setenv = bwrapSetenv(confined.argv);
    assert.equal(setenv.get(hostName), "from-host-value", "forwardEnv host value is applied inside bwrap via --setenv");
    assert.equal(setenv.has("BAD:NAME"), false);
    assert.equal(setenv.has(nulSpecName), false, "NUL-bearing values are dropped from --setenv too");

    // The resident path also hands the same valid host forwardEnv to unconfined commands.
    const { executor: agentExec } = makeExecutor({ forwardEnv: [hostName, "BAD:NAME"], sandbox: false });
    /** @type {Record<string, string> | undefined} */
    let seenEnv;
    agentExec.executionAgent = () => asAgent({
      exec: (/** @type {AgentExecRequestT} */ request) => {
        seenEnv = request.env;
        return Promise.resolve({ exitCode: 0, stdout: Buffer.alloc(0), stderr: Buffer.alloc(0), truncated: { stdout: false, stderr: false } });
      },
    });
    await (await agentExec.execute(spec({ sandboxPolicy: { mode: "danger-full-access", workspaceRoot: WORKSPACE } }))).result();
    assert.equal(seenEnv?.[hostName], "from-host-value", "agent path forwards the same host forwardEnv value");
    assert.equal(seenEnv?.["BAD:NAME"], undefined, "agent path also drops invalid forwardEnv names instead of throwing");
  } finally {
    delete process.env[hostName];
    delete process.env["BAD:NAME"];
  }
});

test("parity 5: config.sandbox=false with sessionSandbox does not pass a bwrap policy to sessionRuntimeFor/acquire", async () => {
  const { executor, acquireCalls } = makeExecutor({
    sandbox: false,
    sessionSandbox: true,
    viaAgent: true,
    runtimeAgent: {
      exec: (/** @type {AgentExecRequestT} */ { argv }) => Promise.resolve({ exitCode: 0, stdout: Buffer.from(argv[0] ?? ""), stderr: Buffer.alloc(0), truncated: { stdout: false, stderr: false } }),
    },
  });
  let stubConfineCalls = 0;
  // Even if a test or plugin left a sandbox stub on the instance, sandbox:false wins.
  executor.sandbox = /** @type {NonNullable<typeof executor.sandbox>} */ (/** @type {unknown} */ ({
    confine: (/** @type {string[]} */ argv) => {
      stubConfineCalls += 1;
      return Promise.resolve({ argv: ["/usr/bin/bwrap", "--", ...argv], enforcement: "partial", denialSignatures: [], runnerFailureRules: [], windowsDrive: "visible" });
    },
  }));
  const execution = await executor.execute(spec({ sandboxPolicy: { mode: "workspace-write", workspaceRoot: WORKSPACE } }));
  const result = await execution.result();
  assert.equal(acquireCalls.length, 1, "session runtime was acquired");
  assert.equal(acquireCalls[0]?.mode, "danger-full-access", "acquire receives danger-full-access (no bwrap) when sandbox is off");
  assert.equal(stubConfineCalls, 0, "no per-command bwrap confine ran");
  assert.equal(result.stdout.text, "/bin/zsh", "command ran directly under the distro shell, not wrapped in bwrap");
  assert.equal(result.sandbox, undefined, "sandbox: false reports no sandbox facts, as executeOneShot does");
});

test("item 6: caller mid-flight AbortSignal cancellation resolves the same shape as executeOneShot", async () => {
  // Variant A: agent answers the cancellation's final frame after 5 ms. Variant B: rejects at once.
  const makeAgentVariant = (/** @type {boolean} */ rejectOnAbort) => ({
    exec: (/** @type {AgentExecRequestT} */ { signal }) => new Promise((resolve, reject) => {
      signal?.addEventListener("abort", () => {
        if (rejectOnAbort) reject(signal.reason);
        else setTimeout(() => resolve({ exitCode: 143, stdout: Buffer.from("printed-before"), stderr: Buffer.alloc(0), truncated: { stdout: false, stderr: false } }), 5);
      }, { once: true });
    }),
  });
  for (const rejectOnAbort of [false, true]) {
    const { executor } = makeExecutor({
      viaAgent: true,
      executionAgent: makeAgentVariant(rejectOnAbort),
    });
    const controller = new AbortController();
    const execution = await executor.execute(spec({ timeoutMs: 30_000, signal: controller.signal }));
    await new Promise((resolve) => setTimeout(resolve, 5));
    controller.abort(new Error("user cancelled"));
    const result = await execution.result();
    assert.deepEqual(
      { exitCode: result.exitCode, signal: result.signal, timedOut: result.timedOut, aborted: result.aborted, timeoutMs: result.timeoutMs },
      { exitCode: null, signal: "SIGTERM", timedOut: false, aborted: true, timeoutMs: 30_000 },
      `agent path resolves abort result (rejectOnAbort=${rejectOnAbort})`,
    );
    if (!rejectOnAbort) assert.equal(result.stdout.text, "printed-before", "partial output before abort is kept");
    assert.equal(execution.status, "killed");
  }

  // Real executeOneShot through fake subprocess.spawn for exact shape comparison.
  const oneShotSpawn = (/** @type {SpawnSpecT} */ spawnSpec) => {
    let resolveDone = (/** @type {{ exitCode: number | null, signal: string | null }} */ _value) => {};
    const done = new Promise((r) => { resolveDone = r; });
    spawnSpec.signal?.addEventListener("abort", () => {
      setTimeout(() => resolveDone({ exitCode: null, signal: "SIGTERM" }), 5);
    }, { once: true });
    const stdout = "printed-before";
    return {
      stdin: undefined, stdout: undefined, stderr: undefined, control: undefined,
      collected: {
        stdout: { readFrom: () => ({ text: stdout, nextOffset: stdout.length, lossy: false }) },
        stderr: { readFrom: () => ({ text: "", nextOffset: 0, lossy: false }) },
      },
      done,
      terminate: () => {},
      waitForExit: async () => true,
    };
  };
  const { executor: osExec } = makeExecutor({ viaAgent: false, oneShotSpawn });
  const osController = new AbortController();
  const osExecution = await osExec.execute(spec({ timeoutMs: 30_000, signal: osController.signal }));
  await new Promise((resolve) => setTimeout(resolve, 5));
  osController.abort(new Error("user cancelled"));
  const osResult = await osExecution.result();
  assert.deepEqual(
    { exitCode: osResult.exitCode, signal: osResult.signal, timedOut: osResult.timedOut, aborted: osResult.aborted, timeoutMs: osResult.timeoutMs },
    { exitCode: null, signal: "SIGTERM", timedOut: false, aborted: true, timeoutMs: 30_000 },
    "executeOneShot reference shape",
  );
});

test("sessionSandbox: true surfaces session runtime AgentUnavailableError instead of falling back to one-shot", async () => {
  let oneShots = 0;
  const { executor } = makeExecutor({
    sessionSandbox: true,
    viaAgent: true,
    runtimeAgent: {
      exec: () => Promise.reject(new AgentUnavailableError("session resident failed handshake: mktemp failed")),
    },
  });
  executor.executeOneShot = asOneShotFactory(async () => {
    oneShots += 1;
    return asShellExecution(makeFakeExecutionHandle());
  });
  let threw;
  const execution = await executor.execute(spec({}));
  await execution.done;
  try {
    await execution.result();
  } catch (error) {
    threw = error;
  }
  assert.ok(threw instanceof AgentUnavailableError, "the session runtime failure propagates to result()");
  assert.equal(oneShots, 0, "no unscoped one-shot retry was spawned");
  assert.equal(execution.status, "killed");

  // Also fail closed when executeViaAgent itself rejects before handle creation
  // with a fallback cue (fresh executor so no cached runtime is reused).
  const fresh = makeExecutor({ sessionSandbox: true, viaAgent: true });
  let syncOneShots = 0;
  fresh.executor.sessionRuntimes = /** @type {typeof executor.sessionRuntimes} */ (/** @type {unknown} */ ({
    acquire: () => { throw new AgentUnavailableError("synchronous scope acquire failure"); },
    holds: () => true,
    release: async () => {},
  }));
  fresh.executor.executeOneShot = asOneShotFactory(async () => {
    syncOneShots += 1;
    return asShellExecution(makeFakeExecutionHandle());
  });
  await assert.rejects(
    () => fresh.executor.execute(spec({})),
    (error) => error instanceof AgentUnavailableError,
    "execute() does not catch a sessionSandbox:true fallback cue to run unscoped one-shot",
  );
  assert.equal(syncOneShots, 0);
  assert.equal(oneShots, 0);
});

test("sessionSandbox: auto still falls back to the confined per-command one-shot on session runtime outage", async () => {
  let oneShots = 0;
  const fallbackHandle = makeFakeExecutionHandle({ stdout: "from-one-shot" });
  fallbackHandle.settle({ exitCode: 0, stdout: "from-one-shot" });
  const { executor } = makeExecutor({
    sessionSandbox: "auto",
    viaAgent: true,
    runtimeAgent: {
      exec: () => Promise.reject(new AgentUnavailableError("session resident unreachable")),
    },
  });
  executor.executeOneShot = asOneShotFactory(async () => {
    oneShots += 1;
    return asShellExecution(fallbackHandle);
  });
  const result = await (await executor.execute(spec({}))).result();
  assert.equal(result.stdout.text, "from-one-shot");
  assert.equal(oneShots, 1, "auto mode still degrades to one-shot");
});

test("retryOneShot proxy: background consumer reading only done/status/observed/sandbox gets the fallback run", async () => {
  let oneShots = 0;
  const fallback = makeFakeExecutionHandle();
  const { executor } = makeExecutor({
    viaAgent: true,
    executionAgent: {
      exec: () => Promise.reject(new AgentUnavailableError("resident is down")),
    },
  });
  executor.executeOneShot = asOneShotFactory(async () => {
    oneShots += 1;
    return asShellExecution(fallback);
  });
  const ex = await executor.execute(spec({ sandboxPolicy: { mode: "workspace-write", workspaceRoot: WORKSPACE } }));
  assert.equal(ex.status, "running", "a failed agent attempt that is about to fall back does not report a premature killed status");
  // Never call result() until after done settles — pure background consumption.
  const doneObserver = ex.done.then(() => ({
    status: ex.status,
    exitCode: ex.exitCode,
    out: ex.observed.stdout.readFrom(0).text,
  }));
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(oneShots, 1, "fallback started eagerly on agent failure without waiting for result()");
  assert.equal(ex.status, "running", "status stays running while fallback runs");

  fallback.settle({
    exitCode: 0,
    stdout: "fallback background stdout\n",
    sandbox: { mode: "workspace-write", denied: false, sessionScope: "per-command" },
  });
  const observed = await doneObserver;
  assert.deepEqual(observed, { status: "completed", exitCode: 0, out: "fallback background stdout\n" });
  assert.deepEqual(ex.sandbox, { mode: "workspace-write", denied: false, sessionScope: "per-command" }, "sandbox getter proxies to the settled fallback handle");
  assert.equal(ex.readOutput().delta, "delta-from-active");
  assert.ok(fallback.readOutputCalls >= 1, "readOutput delegates to the active fallback handle");
  // Calling result() afterwards joins the SAME fallback — never a second spawn.
  const result = await ex.result();
  assert.equal(result.stdout.text, "fallback background stdout\n");
  assert.equal(oneShots, 1, "fallback ran at most once across done, observed, readOutput and result");
});

test("retryOneShot proxy: concurrent result(), done and observed share one fallback promise", async () => {
  let oneShots = 0;
  const spawnGate = voidDeferred();
  const fallback = makeFakeExecutionHandle({ stdout: "only once" });
  const { executor } = makeExecutor({
    viaAgent: true,
    executionAgent: { exec: () => Promise.reject(new SpawnError("native spawn failed")) },
  });
  executor.executeOneShot = asOneShotFactory(async () => {
    oneShots += 1;
    await spawnGate.promise;
    return asShellExecution(fallback);
  });
  const ex = await executor.execute(spec({}));
  const p1 = ex.result();
  const p2 = ex.result();
  const donePromise = ex.done;
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(oneShots, 1, "concurrent consumers and eager trigger share one fallback start");
  spawnGate.resolve();
  await new Promise((resolve) => setImmediate(resolve));
  fallback.settle({ exitCode: 0, stdout: "only once" });
  const [r1, r2] = await Promise.all([p1, p2, donePromise.then(() => ex.result())]);
  assert.equal(r1.stdout.text, "only once");
  assert.equal(r2.stdout.text, "only once");
  assert.equal(ex.observed.stdout.readFrom(0).text, "only once");
  assert.equal(oneShots, 1, "fallback ran at most once");
  assert.equal(executor.processFacts.size, 0, "no leaked processFacts entries");
});

test("retryOneShot proxy: kill() forwards to the active fallback handle and is idempotent", async () => {
  const installed = voidDeferred();
  const fallback = makeFakeExecutionHandle();
  const { executor } = makeExecutor({
    viaAgent: true,
    executionAgent: { exec: () => Promise.reject(new AgentUnavailableError("resident down")) },
  });
  executor.executeOneShot = asOneShotFactory(async () => {
    installed.resolve();
    return asShellExecution(fallback);
  });
  const ex = await executor.execute(spec({}));
  await installed.promise;
  // Flush microtasks so startFallback's .then installs state.fallbackHandle.
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(ex.status, "running", "fallback is live and running");
  assert.equal(ex.kill(), true, "first kill() succeeds even though agent handle had failed");
  assert.equal(ex.kill(), false, "second kill() is a no-op returning false");
  assert.equal(fallback.killCalls, 1, "kill forwarded to the fallback handle exactly once");
  await ex.done;
  assert.equal(ex.status, "killed");
});

test("retryOneShot proxy: kill() before fallback spawn completes still kills the fallback once it starts", async () => {
  const spawnGate = voidDeferred();
  const enteredGate = voidDeferred();
  const fallback = makeFakeExecutionHandle();
  const { executor } = makeExecutor({
    viaAgent: true,
    executionAgent: { exec: () => Promise.reject(new AgentUnavailableError("resident down")) },
  });
  executor.executeOneShot = asOneShotFactory(async () => {
    enteredGate.resolve();
    await spawnGate.promise;
    return asShellExecution(fallback);
  });
  const ex = await executor.execute(spec({}));
  await enteredGate.promise;
  assert.equal(ex.status, "running", "while fallback is spawning the execution is still live");
  assert.equal(ex.kill(), true, "kill() succeeds while fallback is mid-start");
  assert.equal(ex.status, "killed");
  spawnGate.resolve();
  await ex.done;
  assert.equal(fallback.killCalls, 1, "the late-arriving fallback handle was killed on arrival");
  assert.equal(fallback.status, "killed");
  assert.equal(executor.processFacts.size, 0);
});

test("retryOneShot proxy: kill() while the agent command is running kills it without spawning a fallback", async () => {
  let oneShots = 0;
  const { executor } = makeExecutor({
    viaAgent: true,
    executionAgent: {
      exec: (/** @type {AgentExecRequestT} */ { signal }) => new Promise((_resolve, reject) => {
        signal?.addEventListener("abort", () => reject(new AgentUnavailableError("killed request aborted")), { once: true });
      }),
    },
  });
  executor.executeOneShot = asOneShotFactory(async () => {
    oneShots += 1;
    return asShellExecution(makeFakeExecutionHandle());
  });
  const ex = await executor.execute(spec({}));
  await new Promise((resolve) => setTimeout(resolve, 5));
  assert.equal(ex.kill(), true);
  assert.equal(ex.kill(), false);
  const result = await ex.result();
  await ex.done;
  assert.equal(oneShots, 0, "a user kill on a running agent command is not a fallback cue");
  assert.equal(result.signal, "SIGTERM");
  assert.equal(result.timedOut, false);
  assert.equal(result.aborted, false, "handle.kill() is not caller AbortSignal cancellation");
  assert.equal(ex.status, "killed");
});

test("sessionRuntime read-only prefix mounts the shm private run tmpfs that prefixPrivateRunDir finds", async () => {
  /** @type {string[][]} */
  const prefixes = [];
  const registry = new SessionRuntimes(/** @type {ConstructorParameters<typeof SessionRuntimes>[0]} */ (/** @type {unknown} */ ({
    spawnAgent: (/** @type {{ argvPrefix: string[] }} */ opts) => {
      prefixes.push(opts.argvPrefix);
      return { close: async () => {} };
    },
    stopScope: () => {},
  })));
  const entry = registry.acquire({ distro: DISTRO, workspaceRoot: LINUX_WORKSPACE, mode: "read-only", sessionId: "s-ro" });
  const prefix = prefixes[0];
  assert.ok(prefix !== undefined);
  assert.ok(prefix.includes(AGENT_READONLY_PRIVATE_RUN_DIR));
  assert.ok(prefix.includes("--tmpfs"));
  assert.equal(prefixPrivateRunDir(prefix), AGENT_READONLY_PRIVATE_RUN_DIR, "DSH_AGENT_RUN_DIR wiring will point the resident script at this writable tmpfs");
  await registry.release(entry.key);
});

test("caller abort carrying BASH_TIMEOUT reason is classified as aborted, not timedOut", async () => {
  const { executor } = makeExecutor({ sandbox: false });
  const caller = new AbortController();
  executor.executionAgent = () => asAgent({
    exec: (/** @type {AgentExecRequestT} */ { signal, isTimeout }) => new Promise((_resolve, reject) => {
      signal?.addEventListener("abort", () => {
        if (isTimeout?.() === true) reject(new Error("unexpected timeout flag"));
        else reject(signal.reason);
      }, { once: true });
    }),
  });
  const ex = await executor.execute(spec({ signal: caller.signal, timeoutMs: 60_000 }));
  caller.abort(new Error("BASH_TIMEOUT"));
  const result = await ex.result();
  assert.equal(result.aborted, true, "caller cancellation stays aborted even with BASH_TIMEOUT message");
  assert.equal(result.timedOut, false, "caller cancellation is never misclassified as timedOut");
});

test("pre-aborted caller signal rejects execute() with the caller reason without booting agent or fallback", async () => {
  for (const label of ["user cancelled", "BASH_TIMEOUT"]) {
    const { executor } = makeExecutor({ sandbox: false });
    let agentCalls = 0;
    let oneShots = 0;
    executor.executionAgent = () => {
      agentCalls += 1;
      throw new Error("should not resolve executionAgent");
    };
    executor.executeOneShot = asOneShotFactory(async () => {
      oneShots += 1;
      return asShellExecution(makeFakeExecutionHandle());
    });
    const caller = new AbortController();
    const reason = new Error(label);
    caller.abort(reason);
    await assert.rejects(
      () => executor.execute(spec({ signal: caller.signal, timeoutMs: 60_000 })),
      (error) => error === reason,
      `pre-aborted execute() rejects with exact reason (${label})`,
    );
    assert.equal(agentCalls, 0, "pre-aborted execute() never touches executionAgent");
    assert.equal(oneShots, 0, "pre-aborted execute() never falls back to executeOneShot");
  }
});

test("caller abort during executionAgent preparation rejects execute() with caller reason and no fallback", async () => {
  const { executor } = makeExecutor({ sandbox: false });
  let execCalls = 0;
  let oneShots = 0;
  const caller = new AbortController();
  const reason = new Error("BASH_TIMEOUT");
  executor.executionAgent = () => asAgent(new Promise((resolve) => {
    caller.abort(reason);
    resolve(asAgent({
      exec: () => {
        execCalls += 1;
        return Promise.resolve({ exitCode: 0, stdout: Buffer.alloc(0), stderr: Buffer.alloc(0), truncated: { stdout: false, stderr: false } });
      },
    }));
  }));
  executor.executeOneShot = asOneShotFactory(async () => {
    oneShots += 1;
    return asShellExecution(makeFakeExecutionHandle());
  });
  await assert.rejects(
    () => executor.execute(spec({ signal: caller.signal, timeoutMs: 60_000 })),
    (error) => error === reason,
    "mid-preparation abort rejects execute() with exact caller reason",
  );
  assert.equal(execCalls, 0, "mid-preparation abort never dispatches agent.exec");
  assert.equal(oneShots, 0, "mid-preparation abort never falls back to executeOneShot");
});

test("caller abort after done and before first result() read does not alter agent result", async () => {
  const { executor } = makeExecutor({ sandbox: false });
  const caller = new AbortController();
  executor.executionAgent = () => asAgent({
    exec: () => Promise.resolve({ exitCode: 0, stdout: Buffer.from("done-ok"), stderr: Buffer.alloc(0), truncated: { stdout: false, stderr: false } }),
  });
  const ex = await executor.execute(spec({ signal: caller.signal, timeoutMs: 60_000 }));
  await ex.done;
  caller.abort(new Error("late cancel"));
  const result = await ex.result();
  assert.equal(result.exitCode, 0);
  assert.equal(result.aborted, false);
  assert.equal(result.timedOut, false);
  assert.equal(result.stdout.text, "done-ok");
});
