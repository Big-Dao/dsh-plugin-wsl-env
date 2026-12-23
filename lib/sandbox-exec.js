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
import { AgentRequestStateUnknownError, AgentUnavailableError } from "./agent-errors.js";
import { collectedAgentExec } from "./collected-exec.js";
import { withBwrapSetenv } from "./bwrap.js";
/**
 * Run one routed sandbox command through the agent and present it as a
 * collected handle.
 *
 * @param object - the handle's collaborators.
 * @returns the handle (`done`, `collected`, `kill`).
 */
export function sandboxExecutionHandle({ agent, cwd, argv, env, stdin, caps, signal, spawnFallback }) {
    // Only the names the caller actually set, in distro spelling; the agent
    // applies them per request and never inherits the host's environment. The
    // argv is a bwrap profile, so the agent's `env --` prefix would apply them
    // OUTSIDE the namespace, to bwrap itself (#148): they become bwrap's own
    // `--setenv` pairs ahead of the separator, and no env is sent — the same
    // rule as the shell's per-command confinement and its one-shot fallback.
    const requestEnv = {};
    for (const [name, value] of Object.entries(env)) {
        if (typeof value === "string")
            requestEnv[name] = value;
    }
    const confinedArgv = withBwrapSetenv(argv, requestEnv);
    // The agent enforces ONE cap per request; declare the larger budget on the
    // wire and let the shared readers cut each stream to its own budget, so the
    // caller's per-stream contract holds and a stream under its cap is never
    // flagged. A zero ceiling leaves the option off the request altogether.
    const wireCap = Math.max(caps.stdout, caps.stderr);
    return collectedAgentExec({
        agent,
        cwd,
        argv: confinedArgv,
        ...(stdin === undefined ? {} : { stdin }),
        ...(wireCap > 0 ? { maxOutputBytes: wireCap } : {}),
        caps,
        ...(signal === undefined ? {} : { signal }),
        spawnFallback,
        stopDelegate: (delegate) => { delegate.terminate(); },
        onError(error, { fallback }) {
            if (error instanceof AgentUnavailableError && !(error instanceof AgentRequestStateUnknownError))
                return fallback();
            throw error;
        },
    });
}
