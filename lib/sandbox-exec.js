/**
 * Present one routed `bwrap` spawn as the sandbox handle its caller expects.
 *
 * The routed argv is a DISTRO command: the profile the root-plane sandbox
 * composed, then the caller's program. The resident agent runs it in about
 * 2 ms, where a one-shot `wsl.exe` spends ~230 ms on process startup — and the
 * git routes that made this shape worth supporting call it six to ten times per
 * snapshot. So the agent is the primary path and the one-shot `wsl.exe` launch
 * is the lazy fallback for an agent that is out, exactly as the git and ripgrep
 * routes do it.
 *
 * The handle is collected-only (`done` + `collected`), which is the slice the
 * routed callers read: the forge panel's `runGit`, the worktree runner and
 * `ptc-runtime` all settle on `done` and read `collected`. A caller that needs
 * a live stream is outside this route by construction — the shape only appears
 * when the root-plane sandbox confined a command.
 *
 * This is a TypeScript source built to `lib/sandbox-exec.js`; edit THIS file
 * and run `pnpm run build` — the artifact under `lib/` is generated, and
 * `pnpm test` fails when it drifts.
 *
 * @module dsh-plugin-wsl-env/sandbox-exec
 */
import { AgentUnavailableError } from "./agent-errors.js";
/**
 * Run one routed sandbox command through the agent and present it as a
 * collected handle.
 *
 * @param object - the handle's collaborators.
 * @returns the handle (`done`, `collected`, `kill`).
 */
export function sandboxExecutionHandle({ agent, cwd, argv, env, stdin, caps, signal, spawnFallback }) {
    const state = { delegate: undefined, stdout: undefined, stderr: undefined, lossy: { stdout: false, stderr: false } };
    const controller = new AbortController();
    const onCallerAbort = () => { controller.abort(signal?.reason); };
    if (signal?.aborted)
        controller.abort(signal.reason);
    else
        signal?.addEventListener("abort", onCallerAbort, { once: true });
    // The agent enforces ONE cap per request; declare the larger budget on the
    // wire and cut each stream to its own budget here, so the caller's
    // per-stream contract holds and a stream under its cap is never flagged.
    const wireCap = Math.max(caps.stdout, caps.stderr);
    const reader = (slot) => {
        const cap = slot === "stdout" ? caps.stdout : caps.stderr;
        return {
            readFrom(from) {
                const buffer = state[slot] ?? Buffer.alloc(0);
                const lossy = state.lossy[slot] || buffer.length > cap;
                // The tail, not the head: the one-shot delegate's reader is a tail
                // window, and a failure's cause is its LAST line.
                const visible = lossy ? buffer.subarray(Math.max(0, buffer.length - cap)) : buffer;
                const start = Math.min(from, visible.length);
                return { text: visible.subarray(start).toString("utf8"), lossy, nextOffset: visible.length };
            },
        };
    };
    // Only the names the caller actually set, in distro spelling; the agent
    // applies them per request and never inherits the host's environment.
    const requestEnv = {};
    for (const [name, value] of Object.entries(env)) {
        if (typeof value === "string")
            requestEnv[name] = value;
    }
    const settled = (async () => {
        // An already-aborted caller must not run the command: forward the abort
        // into the controller the agent reads rather than reporting a kill after
        // the fact (the same rule search-exec and git-exec follow).
        if (controller.signal.aborted)
            return { exitCode: null, signal: "SIGTERM" };
        try {
            const result = await agent.exec({
                cwd,
                argv,
                ...(Object.keys(requestEnv).length === 0 ? {} : { env: requestEnv }),
                ...(wireCap > 0 ? { maxOutputBytes: wireCap } : {}),
                ...(stdin === undefined ? {} : { stdin }),
                signal: controller.signal,
            });
            state.stdout = result.stdout;
            state.stderr = result.stderr;
            state.lossy = { stdout: result.truncated?.stdout === true, stderr: result.truncated?.stderr === true };
            return { exitCode: result.exitCode, signal: null };
        }
        catch (error) {
            if (controller.signal.aborted)
                return { exitCode: null, signal: "SIGTERM" };
            if (!(error instanceof AgentUnavailableError))
                throw error;
            // The agent is out: the one-shot wsl.exe launch takes the same argv and
            // the same environment, so the caller cannot tell which path ran it
            // beyond the latency.
            const delegate = spawnFallback();
            state.delegate = delegate;
            if (controller.signal.aborted)
                delegate.terminate();
            return await delegate.done;
        }
        finally {
            signal?.removeEventListener("abort", onCallerAbort);
        }
    })();
    const handle = {
        get collected() {
            if (state.delegate !== undefined)
                return state.delegate.collected;
            return { stdout: reader("stdout"), stderr: reader("stderr") };
        },
        done: settled,
        kill() {
            controller.abort(new Error("killed"));
            state.delegate?.terminate();
        },
        terminate() {
            controller.abort(new Error("killed"));
            state.delegate?.terminate();
        },
        async waitForExit(signal) {
            if (signal?.aborted === true)
                return false;
            if (state.delegate !== undefined)
                return state.delegate.waitForExit(signal);
            // The outcome (killed included) is the whole managed range here; a
            // rejection is a failure the caller already received through `done`.
            await settled.catch(() => { });
            return true;
        },
    };
    return handle;
}
