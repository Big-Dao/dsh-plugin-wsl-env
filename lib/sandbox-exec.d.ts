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
import type { AgentExecRunner } from "./agent-exec.js";
import type { SubprocessHandle } from "@deepseek-ai/dsh-subprocess";
/** One collected stream reader. */
export interface SandboxStreamReader {
    /**
     * Read from a byte offset.
     * @param from - the first byte to return.
     * @returns the text, its lossiness, and the next offset.
     */
    readFrom: (from: number) => {
        text: string;
        lossy: boolean;
        nextOffset: number;
    };
}
/**
 * The slice of a subprocess handle the routed callers read.
 *
 * Structurally the seam's collected slice; the full `SubprocessHandle` is the
 * one-shot fallback's, so the route's declarable type stays this narrow.
 */
export interface SandboxExecutionHandle {
    /** Settles with the exit code and signal; rejects on a genuine failure. */
    done: Promise<{
        exitCode: number | null;
        signal: string | null;
    }>;
    /** The collected stream readers; the one-shot fallback's own while it runs. */
    collected: {
        stdout?: SandboxStreamReader | undefined;
        stderr?: SandboxStreamReader | undefined;
    };
    /** Cooperative kill. */
    kill?: () => boolean | void;
    /** The seam's own termination verb; the same channel as {@link kill}. */
    terminate?: () => void;
    /**
     * The seam's drain wait. A routed command is one foreground exec, so a
     * settled outcome means the managed range is empty; a delegated one-shot
     * handle answers for its own range.
     *
     * @param signal - optional bound for the wait.
     * @returns true when the range is empty, false when the signal aborted first.
     */
    waitForExit: (signal?: AbortSignal) => Promise<boolean>;
}
/** Per-stream capture budgets the caller declared on its `stdio` spec. */
interface SandboxStreamCaps {
    /** The stdout budget in bytes. */
    stdout: number;
    /** The stderr budget in bytes. */
    stderr: number;
}
/**
 * Run one routed sandbox command through the agent and present it as a
 * collected handle.
 *
 * @param object - the handle's collaborators.
 * @returns the handle (`done`, `collected`, `kill`).
 */
export declare function sandboxExecutionHandle({ agent, cwd, argv, env, stdin, caps, signal, spawnFallback }: {
    /** The {@link WslAgent}-like runner; throws `AgentUnavailableError` when out. */
    agent: AgentExecRunner;
    /** The Linux working directory. */
    cwd: string;
    /** The distro-side argv (the bwrap profile, then the caller's program). */
    argv: string[];
    /** The request's resolved environment, already in distro spelling. */
    env: Record<string, string | undefined>;
    /** The child's entire stdin, or undefined for none. */
    stdin?: Uint8Array;
    /** Per-stream capture budgets from the caller's `stdio` spec. */
    caps: SandboxStreamCaps;
    /** The caller's cancellation. */
    signal?: AbortSignal;
    /**
     * Builds the one-shot handle this facade delegates to when the agent is out;
     * called at most once, lazily.
     */
    spawnFallback: () => SubprocessHandle;
}): SandboxExecutionHandle;
export {};
