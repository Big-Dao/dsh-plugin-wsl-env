/**
 * An agent-backed implementation of the shell execution handle.
 *
 * `LocalBashExecutor.executeArgv` builds its handle around a subprocess spawn:
 * live output readers with byte offsets, spill files beyond the collect
 * budget, a deadline that kills the Windows process tree. This module builds
 * the SAME handle shape around one agent `exec` — the shape `dsh-tool-bash`
 * consumes, so the tool layer cannot tell which path ran. The deliberate
 * deviations, documented here rather than hidden:
 *
 * - **No spill files; the capture cap is the agent's.** The EXEC frame
 *   carries the caller's per-stream budget and the AGENT cuts stdout and
 *   stderr at it, so a chatty command costs bounded distro memory AND bounded
 *   host memory; the RES line's flags say which streams were cut and the
 *   handle reports them as `truncated: true`. What the budget spares is the
 *   upstream spill machinery: the capture is still whole-in-memory, just
 *   whole-at-a-bounded-size.
 * - **Killed commands report `SIGTERM`**, not a raw exit status: the
 *   in-distro timeout and `kill()` both mean "we stopped it", and upstream
 *   reports its own kills the same way.
 *
 * What a stopped command printed first is NOT a deviation: the one-shot
 * path settles a terminated command with the output it collected, so the
 * agent path keeps it too. The agent answers a stopped request once more —
 * the command is dead by then and its whole capture rides that RES — and
 * the handle waits a bounded grace for that answer instead of rejecting at
 * the abort. A caller's own cancellation also settles as a resolved result
 * (`aborted: true`, `timedOut: false`, `exitCode: null`, `signal: "SIGTERM"`
 * when the stop killed it), matching `executeOneShot`'s cancellation shape.
 *
 * Pure shaping over an injected runner, so the handle semantics are
 * unit-testable without a distro.
 *
 * This is a TypeScript source built to `lib/agent-exec.js`; edit THIS file and
 * run `pnpm run build` — the artifact under `lib/` is generated, and `pnpm test`
 * fails when it drifts.
 *
 * @module dsh-plugin-wsl-env/agent-exec
 */
import { BASH_TIMEOUT_REASON, CwdError } from "./agent-errors.js";
/**
 * How long a command THIS layer stopped — its own timeout, its `kill()` —
 * waits for the agent's final answer. The in-distro watcher rounds the budget
 * up to a whole second, then TERMs the command's process group and KILLs it
 * three seconds later; the answer follows at once, carrying what the command
 * printed before it died. An answer that misses even this window settles the
 * command as it used to: stopped, with empty output.
 */
const FINAL_ANSWER_GRACE_MS = 5_000;
/**
 * Whether decoding these bytes as UTF-8 replaces anything: a capture cut
 * mid-codepoint (or genuinely non-UTF-8 output) reads lossy, exactly as the
 * one-shot path's fatal-decoder probe reports it.
 *
 * @param bytes - the captured slice.
 * @returns true when the text form lost information.
 */
function lossyUtf8(bytes) {
    try {
        new TextDecoder("utf-8", { fatal: true }).decode(bytes);
        return false;
    }
    catch {
        return true;
    }
}
/**
 * A memory-backed output reader in the seam's shape.
 *
 * @param buffer - the complete stream.
 * @returns the reader over it.
 */
function memoryReader(buffer) {
    return {
        readFrom(fromByte) {
            const start = Math.min(fromByte, buffer.length);
            return {
                text: buffer.subarray(start).toString("utf8"),
                lossy: lossyUtf8(buffer.subarray(start)),
                nextOffset: buffer.length,
            };
        },
    };
}
/**
 * Run one command through the agent and present it as an execution handle.
 *
 * @param request - the execution request.
 * @returns the execution handle (`status`, `exitCode`, `signal`, `observed`,
 *   `done`, `readOutput`, `kill`, `result`).
 */
export function agentExecutionHandle({ agent, cwd, argv, timeoutMs = 0, onExpiry = "kill", stdin, maxOutputBytes = 0, env, signal, finalAnswerGraceMs, onStarted, onSettled }) {
    // Our own controller is the kill channel; the caller's signal races it.
    const controller = new AbortController();
    let timedOut = false;
    let killed = false;
    let callerAborted = false;
    const budgetMs = onExpiry === "none" ? 0 : timeoutMs;
    let budgetTimer;
    const disarmBudget = () => {
        if (budgetTimer !== undefined)
            clearTimeout(budgetTimer);
        budgetTimer = undefined;
    };
    const onCallerAbort = () => {
        // First cause wins: a caller signal arriving after our timeout or kill()
        // must not reclassify a timed-out or killed run as `aborted`.
        if (killed || timedOut || callerAborted)
            return;
        callerAborted = true;
        disarmBudget();
        controller.abort(signal?.reason);
    };
    if (signal) {
        // An already-aborted caller must not run the command: forward the abort
        // into the controller the agent reads, exactly as search-exec and
        // git-exec do. Reporting the run as killed after it happened is too late.
        if (signal.aborted)
            onCallerAbort();
        else
            signal.addEventListener("abort", onCallerAbort, { once: true });
    }
    // The budget starts at the agent's dequeue ACK, mirroring the agent-side
    // watchdog: time spent queued behind an earlier request never spends this
    // command's budget.
    const armBudget = () => {
        if (budgetMs <= 0 || budgetTimer !== undefined || controller.signal.aborted)
            return;
        budgetTimer = setTimeout(() => {
            if (killed || callerAborted || controller.signal.aborted)
                return;
            timedOut = true;
            controller.abort(new Error(BASH_TIMEOUT_REASON));
        }, budgetMs);
        budgetTimer.unref?.();
    };
    // An already-aborted caller must not pay the resident boot: agent.exec's
    // first step awaits the start, so between the abort and the refusal sat a
    // cold wsl.exe and the whole handshake — the wasted-work residue behind
    // #108's fix (#132). The short-circuit settles as a stopped command without
    // dispatching anything, and `callerAborted` classifies it as `aborted: true`.
    const settle = signal?.aborted === true
        ? Promise.resolve({ ok: false, error: signal.reason instanceof Error ? signal.reason : new Error("aborted") })
        : agent.exec({
            cwd,
            argv,
            timeoutMs: budgetMs,
            maxOutputBytes,
            env,
            ...(stdin === undefined ? {} : { stdin }),
            signal: controller.signal,
            onAck: armBudget,
            ...(finalAnswerGraceMs === 0 ? {} : { finalAnswerGraceMs: finalAnswerGraceMs ?? FINAL_ANSWER_GRACE_MS }),
            ownAbort: () => timedOut || killed || callerAborted,
            isTimeout: () => timedOut,
        }).then((result) => ({ ok: true, result }), (error) => {
            // A workdir the distro cannot enter is the command's own failure, not
            // the agent's: synthesize the relay-shaped stderr the one-shot path
            // produces, so the executor's `workdirFailure` check reports it the
            // same way. An agent that is actually OUT propagates for fallback.
            if (error instanceof CwdError) {
                return {
                    ok: true,
                    result: {
                        exitCode: 1,
                        stdout: Buffer.alloc(0),
                        stderr: Buffer.from(`<3>WSL: CreateProcessCommon: chdir(${error.linuxPath}) failed: No such file or directory`, "utf8"),
                    },
                };
            }
            return { ok: false, error };
        });
    let stdout = Buffer.alloc(0);
    let stderr = Buffer.alloc(0);
    /** The agent's per-stream capture-cap flags, surfaced as `truncated`. */
    let stdoutTruncated = false;
    let stderrTruncated = false;
    let exitOutcome = { exitCode: null, signal: "SIGTERM" };
    let settleError;
    const done = settle.then(({ ok, result, error }) => {
        disarmBudget();
        signal?.removeEventListener("abort", onCallerAbort);
        if (ok) {
            stdout = result.stdout;
            stderr = result.stderr;
            stdoutTruncated = result.truncated?.stdout === true;
            stderrTruncated = result.truncated?.stderr === true;
            // The distro timeout and kill() both mean "we stopped it"; a genuine
            // exit keeps its code.
            if (timedOut || killed || callerAborted)
                exitOutcome = { exitCode: null, signal: "SIGTERM" };
            else
                exitOutcome = { exitCode: result.exitCode, signal: null };
        }
        else if (timedOut || killed || callerAborted) {
            // OUR stop (the in-distro timeout, kill(), or the caller's AbortSignal):
            // the agent's rejection is the abort plumbing, not a failure — settle as
            // the killed outcome the one-shot path reports for the same situation.
            // For `callerAborted` `result()` then reports `aborted: true` and
            // `timedOut: false` instead of rejecting with an AbortError.
            stdout = Buffer.alloc(0);
            stderr = Buffer.alloc(0);
        }
        else {
            // A genuinely out-of-service agent propagates — that one is the
            // executor's fallback cue — and other transport failures keep their
            // own error as infrastructure failures.
            settleError = error;
        }
        return exitOutcome;
    });
    const stdoutReader = () => memoryReader(stdout);
    const stderrReader = () => memoryReader(stderr);
    let stdoutOffset = 0;
    let stderrOffset = 0;
    const proc = {
        status: "running",
        exitCode: null,
        signal: null,
        observed: {
            get stdout() { return stdoutReader(); },
            get stderr() { return stderrReader(); },
        },
        done: done.then(() => {
            proc.status = exitOutcome.signal !== null || exitOutcome.exitCode === null ? "killed" : "completed";
            proc.exitCode = exitOutcome.exitCode;
            proc.signal = exitOutcome.signal;
            onSettled?.(proc, settleError);
        }),
        readOutput() {
            const out = stdoutReader().readFrom(stdoutOffset);
            const err = stderrReader().readFrom(stderrOffset);
            stdoutOffset = out.nextOffset;
            stderrOffset = err.nextOffset;
            const separator = out.text.length > 0 && !out.text.endsWith("\n") ? "\n" : "";
            return {
                delta: out.text + (err.text.length > 0 ? `${separator}[stderr]\n${err.text}` : ""),
                lossy: out.lossy || err.lossy,
            };
        },
        kill() {
            if (proc.status !== "running")
                return false;
            // Upstream marks the handle killed SYNCHRONOUSLY, before the process is
            // observed to die — the second kill() must already be a no-op.
            proc.status = "killed";
            killed = true;
            disarmBudget();
            controller.abort(new Error("killed"));
            return true;
        },
        result() {
            return proc.done.then(() => {
                // The spawn-equivalent failure (the agent being out) rejects here,
                // exactly like upstream's `running.done` rejection carried by result().
                if (settleError !== undefined)
                    throw settleError;
                // `truncated` is REQUIRED by the bash tool's canonical result — it
                // copies the field unconditionally, and an `undefined` fails the wire's
                // lossless-JSON snapshot ("value is not lossless JSON"). The agent's
                // capture-cap flags are what make it TRUE instead of a perma-lie.
                const output = (bytes, truncated) => ({ text: bytes.toString("utf8"), lossy: lossyUtf8(bytes), truncated });
                return {
                    exitCode: proc.exitCode,
                    signal: proc.signal,
                    timedOut,
                    aborted: callerAborted && !timedOut,
                    timeoutMs,
                    stdout: output(stdout, stdoutTruncated),
                    stderr: output(stderr, stderrTruncated),
                };
            });
        },
    };
    onStarted?.(proc);
    return proc;
}
