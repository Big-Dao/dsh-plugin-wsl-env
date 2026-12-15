/**
 * Shared lifecycle and capture state for the collected handles built around
 * one resident-agent exec: lazy one-shot fallback, per-stream tail readers,
 * cancellation, failure settlement and delegated wait/drain.
 *
 * Callers supply only their route-specific pieces: a preflight (the search
 * deny guard), failure dialect and relay translation (git/search), stdout
 * shaping (git discovery), and the fallback handle factory.
 *
 * This is a TypeScript source built to `lib/collected-exec.js`; edit THIS file
 * and run `pnpm run build` — the artifact under `lib/` is generated, and
 * `pnpm test` fails when it drifts.
 *
 * @module dsh-plugin-wsl-env/collected-exec
 */
/**
 * Build one collected handle around an agent exec and its lazy fallback.
 *
 * @param options - the route's inputs and hooks.
 * @returns the collected handle with shared lifecycle state.
 */
export function collectedAgentExec(options) {
    const state = { delegate: undefined, stdout: undefined, stderr: undefined, lossy: { stdout: false, stderr: false } };
    const controller = new AbortController();
    const onCallerAbort = () => { controller.abort(options.signal?.reason); };
    if (options.signal?.aborted)
        controller.abort(options.signal.reason);
    else
        options.signal?.addEventListener("abort", onCallerAbort, { once: true });
    const stopDelegate = options.stopDelegate ?? ((delegate) => { delegate.kill?.(); });
    let currentArgv = options.argv;
    /**
     * The stream reader. With caps, keep the tail and report either the
     * delegate's cut flag or a local overflow; without caps, expose the whole
     * buffer and report only the agent's own truncation flag.
     *
     * @param slot - the stream to read.
     * @returns the reader for that stream.
     */
    const reader = (slot) => ({
        readFrom(from) {
            const buffer = state[slot] ?? Buffer.alloc(0);
            // A cap of `0` means NO cap (the subprocess and git routes spell it so);
            // read literally it emptied every non-empty stream and flagged it lossy.
            const cap = options.caps === undefined ? 0 : slot === "stdout" ? options.caps.stdout : options.caps.stderr;
            if (!(cap > 0)) {
                const start = Math.min(from, buffer.length);
                return { text: buffer.subarray(start).toString("utf8"), lossy: state.lossy[slot], nextOffset: buffer.length };
            }
            const lossy = state.lossy[slot] || buffer.length > cap;
            const visible = lossy ? buffer.subarray(Math.max(0, buffer.length - cap)) : buffer;
            const start = Math.min(from, visible.length);
            return { text: visible.subarray(start).toString("utf8"), lossy, nextOffset: visible.length };
        },
    });
    /**
     * Settle with synthesized stderr, dropping any delegate so reads see the
     * local buffers.
     *
     * @param exitCode - the route's dialect exit code.
     * @param stderr - the model-facing diagnostic.
     * @returns the settled outcome.
     */
    const settleFailure = (exitCode, stderr) => {
        state.delegate = undefined;
        state.stdout = Buffer.alloc(0);
        state.stderr = Buffer.from(stderr, "utf8");
        state.lossy = { stdout: false, stderr: false };
        return { exitCode, signal: null };
    };
    /**
     * Take the delegate's collected streams over into the local buffers.
     *
     * @param delegate - the settled one-shot handle.
     */
    const adoptDelegate = (delegate) => {
        const stdout = delegate.collected.stdout?.readFrom(0);
        const stderr = delegate.collected.stderr?.readFrom(0);
        state.delegate = undefined;
        const rawStdout = Buffer.from(stdout?.text ?? "", "utf8");
        state.stdout = options.transformStdout === undefined ? rawStdout : options.transformStdout(rawStdout);
        state.stderr = Buffer.from(stderr?.text ?? "", "utf8");
        state.lossy = { stdout: stdout?.lossy === true, stderr: stderr?.lossy === true };
    };
    const helpers = {
        settleFailure,
        adoptDelegate,
        fallback: () => fallbackImpl(),
    };
    /**
     * Delegate one agent-unavailable request to the one-shot handle.
     *
     * @returns the settled fallback outcome.
     */
    async function fallbackImpl() {
        const delegate = options.spawnFallback(currentArgv);
        state.delegate = delegate;
        if (controller.signal.aborted)
            stopDelegate(delegate);
        const outcome = await delegate.done;
        return options.onDelegate === undefined ? outcome : await options.onDelegate(delegate, outcome, helpers);
    }
    const settled = (async () => {
        try {
            if (controller.signal.aborted)
                return { exitCode: null, signal: "SIGTERM" };
            if (options.prepare !== undefined) {
                const prepared = await options.prepare(controller.signal, helpers);
                if (controller.signal.aborted)
                    return { exitCode: null, signal: "SIGTERM" };
                if (prepared?.outcome !== undefined)
                    return prepared.outcome;
                if (prepared?.argv !== undefined)
                    currentArgv = prepared.argv;
            }
            if (controller.signal.aborted)
                return { exitCode: null, signal: "SIGTERM" };
            const result = await options.agent.exec({
                cwd: options.cwd,
                argv: currentArgv,
                ...(options.env === undefined ? {} : { env: options.env }),
                ...(options.maxOutputBytes === undefined ? {} : { maxOutputBytes: options.maxOutputBytes }),
                ...(options.stdin === undefined ? {} : { stdin: options.stdin }),
                signal: controller.signal,
            });
            state.stdout = options.transformStdout === undefined ? result.stdout : options.transformStdout(result.stdout);
            state.stderr = result.stderr;
            state.lossy = { stdout: result.truncated?.stdout === true, stderr: result.truncated?.stderr === true };
            return { exitCode: result.exitCode, signal: null };
        }
        catch (error) {
            if (controller.signal.aborted)
                return { exitCode: null, signal: "SIGTERM" };
            return await options.onError(error, helpers);
        }
        finally {
            options.signal?.removeEventListener("abort", onCallerAbort);
        }
    })();
    const kill = () => {
        controller.abort(new Error("killed"));
        if (state.delegate !== undefined)
            stopDelegate(state.delegate);
    };
    return {
        get collected() {
            if (state.delegate !== undefined)
                return state.delegate.collected;
            return { stdout: reader("stdout"), stderr: reader("stderr") };
        },
        done: settled,
        kill,
        terminate: kill,
        async waitForExit(waitSignal) {
            if (waitSignal?.aborted === true)
                return false;
            if (state.delegate !== undefined) {
                return state.delegate.waitForExit === undefined ? true : await state.delegate.waitForExit(waitSignal);
            }
            if (waitSignal === undefined) {
                await settled.catch(() => { });
                return true;
            }
            // The resident path settles when the agent answers; a caller that stops
            // waiting meanwhile must be released at once, not at the agent's pace.
            return await new Promise((resolveWait) => {
                const onAbort = () => resolveWait(false);
                waitSignal.addEventListener("abort", onAbort, { once: true });
                settled.catch(() => { }).then(() => {
                    waitSignal.removeEventListener("abort", onAbort);
                    resolveWait(true);
                });
            });
        },
    };
}
