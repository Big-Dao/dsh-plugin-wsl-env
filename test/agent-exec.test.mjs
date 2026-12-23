/**
 * Assertion checks for the agent-backed execution handle: result shaping,
 * timeout/kill semantics, incremental readOutput, and the cwd-failure
 * synthesis. The runner is faked, so this runs everywhere including CI.
 *
 * Not covered here: the real round trip — `test/probe/exec.sh` runs the same
 * handle against a live distro.
 *
 *   node test/agent-exec.test.mjs
 */

import { createCheckHarness } from "./check-harness.mjs";
import assert from "node:assert/strict";
import { AgentUnavailableError, CwdError } from "../lib/agent-errors.js";
import { agentExecutionHandle } from "../lib/agent-exec.js";

const { check, runChecks } = createCheckHarness();

/**
 * A runner resolving after `ms` with the given outcome.
 * @param {{exitCode?: number, stdout?: Buffer, stderr?: Buffer, truncated?: {stdout: boolean, stderr: boolean}, throw?: Error}} outcome
 *   what the fake's exec settles with — a result, or `throw` to reject.
 * @param {number} [ms] - the delay before the outcome settles.
 * @returns {import("../lib/agent-exec.js").AgentExecRunner} the fake runner.
 */
function fakeAgent(outcome, ms = 5) {
  return {
    exec({ signal, onAck }) {
      // The fake dequeues immediately: the ACK fires before the outcome.
      onAck?.();
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => (outcome.throw ? reject(outcome.throw) : resolve(/** @type {import("../lib/agent-exec.js").AgentExecResult} */ (outcome))), ms);
        signal?.addEventListener("abort", () => {
          clearTimeout(timer);
          reject(new Error("aborted"));
        }, { once: true });
      });
    },
  };
}

check("a completed command shapes the result like the one-shot path", async () => {
  const proc = agentExecutionHandle({
    agent: fakeAgent({ exitCode: 0, stdout: Buffer.from("out\n"), stderr: Buffer.from("err\n") }),
    cwd: "/tmp",
    argv: ["true"],
    timeoutMs: 5000,
  });
  const result = await proc.result();
  assert.equal(proc.status, "completed");
  assert.equal(result.exitCode, 0);
  assert.equal(result.signal, null);
  assert.equal(result.timedOut, false);
  assert.equal(result.stdout.text, "out\n");
  assert.equal(result.stderr.text, "err\n");
  // The bash tool's canonical result copies `truncated` unconditionally; an
  // undefined there fails the wire's lossless-JSON snapshot.
  assert.equal(result.stdout.truncated, false);
  assert.equal(result.stderr.truncated, false);
});

check("the per-request environment reaches the agent's frame", async () => {
  /** @type {Record<string, string> | undefined} */
  let seen;
  const proc = agentExecutionHandle({
    agent: {
      exec({ env }) {
        seen = env;
        return Promise.resolve({ exitCode: 0, stdout: Buffer.alloc(0), stderr: Buffer.alloc(0) });
      },
    },
    cwd: "/tmp",
    argv: ["printenv", "DSH_WSL_DISTRO"],
    env: { DSH_SESSION_ID: "s-1", DSH_WSL_DISTRO: "ubuntu" },
  });
  await proc.result();
  assert.deepEqual(seen, { DSH_SESSION_ID: "s-1", DSH_WSL_DISTRO: "ubuntu" }, "the handle forwards the map instead of dropping it");
});

check("the agent's capture-cap flags surface as per-stream truncated, honestly", async () => {
  /** @type {{maxOutputBytes?: number}} */
  const seen = {};
  const proc = agentExecutionHandle({
    agent: {
      exec({ maxOutputBytes }) {
        seen.maxOutputBytes = maxOutputBytes;
        return Promise.resolve({
          exitCode: 0,
          stdout: Buffer.from("cut"),
          stderr: Buffer.alloc(0),
          truncated: { stdout: true, stderr: false },
        });
      },
    },
    cwd: "/tmp",
    argv: ["yes"],
    maxOutputBytes: 64000,
  });
  const result = await proc.result();
  assert.equal(seen.maxOutputBytes, 64000, "the caller's budget reaches the agent");
  assert.equal(result.stdout.truncated, true, "the cut stream reports truncated");
  assert.equal(result.stderr.truncated, false, "the whole stream does not over-report");
});

check("the in-distro timeout reports a killed process with SIGTERM", async () => {
  const proc = agentExecutionHandle({
    // Simulates the agent's own timeout kill: resolves with exit 143 late.
    agent: fakeAgent({ exitCode: 143, stdout: Buffer.alloc(0), stderr: Buffer.alloc(0) }, 200),
    cwd: "/tmp",
    argv: ["sleep", "30"],
    timeoutMs: 30,
  });
  const result = await proc.result();
  assert.equal(result.timedOut, true, "our timer must fire before the agent answers");
  assert.equal(result.exitCode, null);
  assert.equal(result.signal, "SIGTERM");
  assert.equal(proc.status, "killed");
});

check("an already-aborted caller signal never dispatches: settles aborted, no runner call, no resident boot", async () => {
  // #108 made the pre-aborted command not run; the handle still called
  // agent.exec, whose first step awaits the start — so the abort was followed
  // by a cold wsl.exe and a full handshake before the refusal. The runner is
  // skipped entirely, and the handle settles with the same `{ aborted: true }`
  // result shape a mid-flight cancellation resolves with.
  const controller = new AbortController();
  controller.abort(new Error("caller cancelled"));
  /** @type {boolean | undefined} */
  let observed;
  const proc = agentExecutionHandle({
    agent: {
      exec({ signal }) {
        observed = signal?.aborted === true;
        return observed
          ? Promise.reject(signal?.reason)
          : Promise.resolve({ exitCode: 0, stdout: Buffer.from("ran"), stderr: Buffer.alloc(0) });
      },
    },
    cwd: "/tmp",
    argv: ["true"],
    timeoutMs: 1234,
    signal: controller.signal,
  });
  const result = await proc.result();
  assert.equal(result.aborted, true, "a pre-aborted caller reports aborted: true");
  assert.equal(result.timedOut, false);
  assert.equal(result.exitCode, null);
  assert.equal(result.signal, "SIGTERM");
  assert.equal(result.timeoutMs, 1234, "the spec's timeoutMs is echoed even with no deadline");
  assert.equal(observed, undefined, "the runner is not even reached: no dispatch, no boot");
  assert.equal(proc.status, "killed", "the handle reads as killed, the way a mid-run abort does");
  await proc.done;
});

check("the caller signal listener is removed once the command settles", async () => {
  const controller = new AbortController();
  const signal = controller.signal;
  let removed = 0;
  const original = signal.removeEventListener.bind(signal);
  signal.removeEventListener = (type, listener, options) => {
    if (type === "abort") removed += 1;
    return original(type, listener, options);
  };
  const proc = agentExecutionHandle({
    agent: fakeAgent({ exitCode: 0, stdout: Buffer.alloc(0), stderr: Buffer.alloc(0) }),
    cwd: "/tmp",
    argv: ["true"],
    signal,
  });
  await proc.result();
  assert.ok(removed >= 1, "the abort listener must not outlive the command on a long-lived caller signal");
});

check("a capture cut mid-character reports lossy output", async () => {
  // 0xC3 is the lead byte of a two-byte sequence; the cap cut its tail off.
  const cut = Buffer.from([0x61, 0xC3]);
  const proc = agentExecutionHandle({
    agent: fakeAgent({ exitCode: 0, stdout: cut, stderr: Buffer.alloc(0), truncated: { stdout: true, stderr: false } }),
    cwd: "/tmp",
    argv: ["x"],
    maxOutputBytes: 2,
  });
  const result = await proc.result();
  assert.equal(result.stdout.lossy, true, "a replacement character in the cut stream is lossy");
  assert.equal(result.stderr.lossy, false);
  assert.equal(proc.readOutput().lossy, true, "the incremental read reports it too");
});

check("a queued request does not spend the host budget before its ACK", async () => {
  /** @type {(() => void) | undefined} */
  let ack;
  /** @type {((result: import("../lib/agent-exec.js").AgentExecResult) => void) | undefined} */
  let settleExec;
  const runner = {
    exec: (/** @type {import("../lib/agent-exec.js").AgentExecRequest} */ request) => {
      ack = request.onAck;
      return new Promise((resolve) => { settleExec = resolve; });
    },
  };
  const proc = agentExecutionHandle({ agent: runner, cwd: "/tmp", argv: ["true"], timeoutMs: 20 });
  await new Promise((resolve) => setTimeout(resolve, 50));
  assert.equal(typeof ack, "function", "the exec request carries the dequeue hook");
  assert.ok(settleExec !== undefined);
  settleExec({ exitCode: 0, stdout: Buffer.from("ok"), stderr: Buffer.alloc(0) });
  const result = await proc.result();
  assert.equal(result.timedOut, false, "queue time is not the command's budget");
  assert.equal(result.exitCode, 0);
});

check("readOutput after settlement returns the whole stream once, then nothing", async () => {
  // Documented deviation: the agent path has no live streaming, so the first
  // post-completion read carries everything and the next is empty.
  const proc = agentExecutionHandle({
    agent: fakeAgent({ exitCode: 0, stdout: Buffer.from("a\nb"), stderr: Buffer.from("boom") }),
    cwd: "/tmp",
    argv: ["x"],
    timeoutMs: 5000,
  });
  await proc.done;
  const first = proc.readOutput();
  assert.match(first.delta, /a/);
  assert.match(first.delta, /\[stderr\]/);
  assert.equal(proc.readOutput().delta, "");
});

check("readOutput yields incremental deltas with stderr interleaved", async () => {
  const proc = agentExecutionHandle({
    agent: fakeAgent({ exitCode: 0, stdout: Buffer.from("a\nb"), stderr: Buffer.from("boom") }),
    cwd: "/tmp",
    argv: ["x"],
    timeoutMs: 5000,
  });
  await proc.done;
  const first = proc.readOutput();
  assert.match(first.delta, /a\nb/);
  assert.match(first.delta, /\[stderr\]\nboom/);
});

check("kill reports SIGTERM and settles as killed", async () => {
  const proc = agentExecutionHandle({
    agent: fakeAgent({ exitCode: 0, stdout: Buffer.alloc(0), stderr: Buffer.alloc(0) }, 500),
    cwd: "/tmp",
    argv: ["sleep", "30"],
    timeoutMs: 0,
  });
  assert.equal(proc.kill(), true);
  assert.equal(proc.kill(), false, "a second kill on a settled handle is false");
  const result = await proc.result();
  assert.equal(result.signal, "SIGTERM");
  assert.equal(proc.status, "killed");
});

check("a cwd failure becomes relay-shaped stderr, not a killed process", async () => {
  const error = new CwdError("/gone");
  const proc = agentExecutionHandle({
    agent: fakeAgent({ throw: error }),
    cwd: "/gone",
    argv: ["true"],
    timeoutMs: 5000,
  });
  const result = await proc.result();
  assert.equal(result.exitCode, 1);
  assert.match(result.stderr.text, /chdir\(\/gone\) failed/);
  assert.equal(proc.status, "completed");
});

check("an out-of-service agent propagates for the executor's fallback", async () => {
  const error = new AgentUnavailableError("agent exited again");
  const proc = agentExecutionHandle({
    agent: fakeAgent({ throw: error }),
    cwd: "/tmp",
    argv: ["true"],
    timeoutMs: 5000,
  });
  await assert.rejects(() => proc.result(), (thrown) => thrown === error);
});

/**
 * A runner behaving like the real agent for a request this layer stopped:
 * once the command is dead it answers once more with what the command had
 * printed. `silent` never answers and rejects when the grace runs out.
 * @param {import("../lib/agent-exec.js").AgentExecResult} outcome - the final answer.
 * @param {{silent?: boolean}} [options] - whether to answer at all.
 * @returns {import("../lib/agent-exec.js").AgentExecRunner & {asked: number, grace?: number}} the fake runner.
 */
function answeringAgent(outcome, { silent = false } = {}) {
  const runner = {
    asked: 0,
    /** @type {number | undefined} */
    grace: undefined,
    /**
     * @param {Parameters<import("../lib/agent-exec.js").AgentExecRunner["exec"]>[0]} request - the request.
     * @returns {Promise<import("../lib/agent-exec.js").AgentExecResult>} the final answer, or a rejection.
     */
    exec({ signal, onAck, finalAnswerGraceMs, ownAbort }) {
      onAck?.();
      runner.grace = finalAnswerGraceMs;
      return new Promise((resolve, reject) => {
        // The handle's own budget timer is unref'd, and a real transport's
        // pipes are what keep this process alive until it fires. The fake has
        // none, so one ref'd timer stands in until the request settles.
        const alive = setTimeout(() => reject(new Error("the fake agent was never stopped")), 10_000);
        signal?.addEventListener("abort", () => {
          const reason = signal?.reason instanceof Error ? signal.reason : new Error("aborted");
          // The contract: only a stop that is this layer's own AND carries a
          // grace waits for the final answer; anything else rejects at once.
          if (ownAbort?.() !== true || !(finalAnswerGraceMs !== undefined && finalAnswerGraceMs > 0)) {
            clearTimeout(alive);
            reject(reason);
            return;
          }
          runner.asked += 1;
          if (silent) {
            setTimeout(() => {
              clearTimeout(alive);
              reject(reason);
            }, finalAnswerGraceMs ?? 0);
            return;
          }
          setTimeout(() => {
            clearTimeout(alive);
            resolve(outcome);
          }, 5);
        }, { once: true });
      });
    },
  };
  return runner;
}

check("a command stopped by the timeout keeps what its final answer captured", async () => {
  // The one-shot path settles a terminated command with the output it
  // collected; the agent path used to return nothing.
  const agent = answeringAgent({ exitCode: 143, stdout: Buffer.from("error: boom\n"), stderr: Buffer.from("warning: deprecated\n") });
  const proc = agentExecutionHandle({ agent, cwd: "/tmp", argv: ["sleep", "30"], timeoutMs: 30, finalAnswerGraceMs: 2_000 });
  const result = await proc.result();
  assert.equal(agent.grace, 2_000, "the grace reaches the runner");
  assert.equal(agent.asked, 1, "the runner is told whose stop this is");
  assert.equal(result.timedOut, true);
  assert.equal(result.signal, "SIGTERM", "it is still a stopped command");
  assert.equal(result.exitCode, null);
  assert.equal(result.stdout.text, "error: boom\n", "what it printed first is kept");
  assert.equal(result.stderr.text, "warning: deprecated\n");
  assert.equal(proc.status, "killed");
});

check("a killed command keeps its captured output the same way, under the default grace", async () => {
  const agent = answeringAgent({ exitCode: 143, stdout: Buffer.from("partial output"), stderr: Buffer.alloc(0) });
  const proc = agentExecutionHandle({ agent, cwd: "/tmp", argv: ["sleep", "30"] });
  await new Promise((resolve) => setTimeout(resolve, 10));
  assert.equal(proc.kill(), true);
  const result = await proc.result();
  assert.equal(agent.grace, 5_000, "a caller naming no grace gets the default");
  assert.equal(result.timedOut, false);
  assert.equal(result.signal, "SIGTERM");
  assert.equal(result.stdout.text, "partial output");
});

check("a final answer that misses the grace settles the command stopped, with empty output", async () => {
  const agent = answeringAgent({ exitCode: 143, stdout: Buffer.from("too late"), stderr: Buffer.alloc(0) }, { silent: true });
  const proc = agentExecutionHandle({ agent, cwd: "/tmp", argv: ["sleep", "30"], timeoutMs: 30, finalAnswerGraceMs: 40 });
  const result = await proc.result();
  assert.equal(result.timedOut, true);
  assert.equal(result.signal, "SIGTERM");
  assert.equal(result.stdout.text, "", "nothing was captured in time");
});

check("a caller's mid-flight cancellation resolves aborted:true and keeps the final answer's output", async () => {
  const controller = new AbortController();
  const agent = answeringAgent({ exitCode: 143, stdout: Buffer.from("before abort"), stderr: Buffer.alloc(0) });
  const proc = agentExecutionHandle({ agent, cwd: "/tmp", argv: ["sleep", "30"], signal: controller.signal, finalAnswerGraceMs: 5_000 });
  await new Promise((resolve) => setTimeout(resolve, 10));
  controller.abort(new Error("caller cancelled"));
  const result = await proc.result();
  assert.equal(result.aborted, true);
  assert.equal(result.timedOut, false, "caller cancellation is never classified as timeout");
  assert.equal(result.exitCode, null, "a signal-stopped run reports null exitCode like one-shot");
  assert.equal(result.signal, "SIGTERM");
  assert.equal(result.stdout.text, "before abort", "the one-shot path keeps output printed before abort too");
  assert.equal(agent.asked, 1, "the bounded grace lets the agent deliver what was captured before KILL landed");
  assert.equal(proc.status, "killed", "and reads as the mid-run abort it is");
});

check("a caller's mid-flight cancellation resolves aborted:true even when the runner rejects at once", async () => {
  const controller = new AbortController();
  const proc = agentExecutionHandle({
    agent: fakeAgent({ exitCode: 0, stdout: Buffer.alloc(0), stderr: Buffer.alloc(0) }, 5_000),
    cwd: "/tmp",
    argv: ["sleep", "30"],
    timeoutMs: 60_000,
    signal: controller.signal,
  });
  await new Promise((resolve) => setTimeout(resolve, 10));
  controller.abort(new Error("caller cancelled"));
  const result = await proc.result();
  assert.deepEqual(
    { exitCode: result.exitCode, signal: result.signal, timedOut: result.timedOut, aborted: result.aborted },
    { exitCode: null, signal: "SIGTERM", timedOut: false, aborted: true },
  );
  assert.equal(proc.status, "killed");
});

check("a timeout that fired first is not reclassified by a later caller abort", async () => {
  const controller = new AbortController();
  const agent = answeringAgent({ exitCode: 143, stdout: Buffer.from("partial"), stderr: Buffer.alloc(0) });
  const proc = agentExecutionHandle({ agent, cwd: "/tmp", argv: ["sleep", "30"], timeoutMs: 20, signal: controller.signal, finalAnswerGraceMs: 60 });
  await new Promise((resolve) => setTimeout(resolve, 30));
  controller.abort(new Error("late cancel"));
  const result = await proc.result();
  assert.equal(result.timedOut, true, "timeout was the first cause");
  assert.equal(result.aborted, false, "timedOut and aborted stay mutually exclusive");
  assert.equal(proc.status, "killed");
});

check("onExpiry none passes timeout 0 to the agent, arms no budget timer, and still echoes timeoutMs", async () => {
  /** @type {number | undefined} */
  let seenTimeout;
  const proc = agentExecutionHandle({
    agent: {
      exec({ timeoutMs }) {
        seenTimeout = timeoutMs;
        return new Promise((resolve) => setTimeout(() => resolve({ exitCode: 0, stdout: Buffer.from("slow ok"), stderr: Buffer.alloc(0) }), 50));
      },
    },
    cwd: "/tmp",
    argv: ["sleep", "0.05"],
    timeoutMs: 10,
    onExpiry: "none",
  });
  const result = await proc.result();
  assert.equal(seenTimeout, 0, "timeout 0 disables the in-distro watcher and agent watchdog");
  assert.equal(result.timedOut, false, "the 10 ms budget never armed a kill timer");
  assert.equal(result.timeoutMs, 10, "the resolved timeoutMs is echoed unchanged");
  assert.equal(result.exitCode, 0);
  assert.equal(result.stdout.text, "slow ok");
  assert.equal(proc.status, "completed");
});

check("stdin bytes are forwarded to the agent request", async () => {
  /** @type {Uint8Array | undefined} */
  let seenStdin;
  const proc = agentExecutionHandle({
    agent: {
      exec({ stdin }) {
        seenStdin = stdin;
        return Promise.resolve({ exitCode: 0, stdout: stdin === undefined ? Buffer.alloc(0) : Buffer.from(stdin), stderr: Buffer.alloc(0) });
      },
    },
    cwd: "/tmp",
    argv: ["cat"],
    stdin: Buffer.from("hello stdin\n", "utf8"),
  });
  const result = await proc.result();
  assert.ok(seenStdin !== undefined);
  assert.equal(Buffer.from(seenStdin).toString("utf8"), "hello stdin\n");
  assert.equal(result.stdout.text, "hello stdin\n");
});

check("a grace of 0 keeps the immediate rejection", async () => {
  const agent = answeringAgent({ exitCode: 143, stdout: Buffer.from("dropped"), stderr: Buffer.alloc(0) });
  const proc = agentExecutionHandle({ agent, cwd: "/tmp", argv: ["sleep", "30"], timeoutMs: 30, finalAnswerGraceMs: 0 });
  const result = await proc.result();
  assert.equal(agent.grace, undefined, "0 opts the request out");
  assert.equal(result.timedOut, true);
  assert.equal(result.stdout.text, "");
});

await runChecks("agent-exec");
