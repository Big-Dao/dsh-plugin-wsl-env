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
import type { AgentExecRunner } from "./agent-exec.js";
/** One collected stream reader. */
export interface CollectedStreamReader {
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
/** The settled subprocess outcome. */
export interface CollectedOutcome {
    /** The exit code, or null when a signal ended the command. */
    exitCode: number | null;
    /** The terminating signal name, or null on a clean exit. */
    signal: string | null;
}
/**
 * The minimum surface of a one-shot delegate. The full `SubprocessHandle`
 * satisfies it; git and search pass their narrower handles.
 */
export interface CollectedDelegate {
    /** Settles with the exit code and signal. */
    done: Promise<CollectedOutcome>;
    /** The collected stream readers. */
    collected: {
        stdout?: CollectedStreamReader | undefined;
        stderr?: CollectedStreamReader | undefined;
    };
    /** Cooperative kill, when the delegate has one. */
    kill?: () => unknown;
    /** Termination verb, when the delegate exposes it instead of kill. */
    terminate?: () => unknown;
    /** Wait for the delegate's managed range to drain, when it has one. */
    waitForExit?: (signal?: AbortSignal) => Promise<boolean>;
}
/** The narrower handle git and search consume: settle, read, optionally kill. */
export interface CollectedRouteHandle {
    /** Settles with the exit code and signal; rejects on a genuine failure. */
    done: Promise<CollectedOutcome>;
    /** The collected stream readers; the delegate's own while it is active. */
    collected: {
        stdout?: CollectedStreamReader | undefined;
        stderr?: CollectedStreamReader | undefined;
    };
    /** Cooperative kill, when the caller offers one. */
    kill?: () => boolean | void;
}
/** The full collected handle returned by the shared lifecycle. */
export interface CollectedExecutionHandle {
    /** Settles with the exit code and signal; rejects on a genuine failure. */
    done: Promise<CollectedOutcome>;
    /** The collected stream readers; the delegate's own while it is active. */
    collected: {
        stdout?: CollectedStreamReader | undefined;
        stderr?: CollectedStreamReader | undefined;
    };
    /** Abort the agent request and stop an active delegate. */
    kill: () => void;
    /** Alias of {@link kill} for the subprocess seam's termination verb. */
    terminate: () => void;
    /**
     * Wait for the command range to drain. A delegated handle answers for its
     * own range; a settled agent request has already drained its whole range.
     *
     * @param signal - optional bound for the wait.
     * @returns true when the range is empty, false when the signal aborted first.
     */
    waitForExit: (signal?: AbortSignal) => Promise<boolean>;
}
/** Per-stream capture budgets; when absent, the whole buffer is readable. */
export interface CollectedStreamCaps {
    /** The stdout budget in bytes. */
    stdout: number;
    /** The stderr budget in bytes. */
    stderr: number;
}
/** A pre-run decision returned by a route's preparation hook. */
export interface CollectedPrepare {
    /** Replace the argv the agent and any fallback receive. */
    argv?: string[];
    /** A settled failure that ends the request without running the agent. */
    outcome?: CollectedOutcome;
}
/** Operations a route's hooks may use while settling one request. */
export interface CollectedExecHelpers<TDelegate extends CollectedDelegate> {
    /**
     * Settle with synthesized stderr, dropping any delegate so reads see it.
     *
     * @param exitCode - the route's dialect exit code.
     * @param stderr - the model-facing diagnostic.
     * @returns the settled outcome.
     */
    settleFailure: (exitCode: number, stderr: string) => CollectedOutcome;
    /**
     * Take a settled delegate's collected streams into the local buffers so the
     * route can transform the output while preserving its lossy flags.
     *
     * @param delegate - the settled one-shot handle.
     */
    adoptDelegate: (delegate: TDelegate) => void;
    /**
     * Run the one-shot fallback with the current argv and post-process it.
     *
     * @returns the fallback's settled outcome.
     */
    fallback: () => Promise<CollectedOutcome>;
}
/** Inputs and route-specific hooks for {@link collectedAgentExec}. */
export interface CollectedExecOptions<TDelegate extends CollectedDelegate> {
    /** The resident runner; throws when it is unavailable. */
    agent: AgentExecRunner;
    /** The Linux working directory. */
    cwd: string;
    /** The initial distro-side argv. */
    argv: string[];
    /** Per-request environment, when the route sends one. */
    env?: Record<string, string>;
    /** The child's entire stdin, when the route sends one. */
    stdin?: Uint8Array;
    /** The agent's capture ceiling, when the route sets one. */
    maxOutputBytes?: number;
    /** Per-stream budgets; omitted to expose the full captured buffer. */
    caps?: CollectedStreamCaps;
    /** The caller's cancellation. */
    signal?: AbortSignal;
    /**
     * Build the one-shot fallback lazily with the current argv (after any
     * preparation hook has rewritten it).
     */
    spawnFallback: (argv: string[]) => TDelegate;
    /** Stop an active delegate; defaults to its cooperative `kill()`. */
    stopDelegate?: (delegate: TDelegate) => void;
    /** Optional pre-run hook, e.g. the search deny guard. */
    prepare?: (signal: AbortSignal, helpers: CollectedExecHelpers<TDelegate>) => Promise<CollectedPrepare | void>;
    /** Transform a captured stdout buffer on both transports. */
    transformStdout?: (buffer: Buffer) => Buffer;
    /**
     * Route-specific error settlement. Throw to propagate a genuine failure;
     * call `helpers.fallback()` for a retryable outage.
     */
    onError: (error: unknown, helpers: CollectedExecHelpers<TDelegate>) => CollectedOutcome | Promise<CollectedOutcome>;
    /**
     * Optional post-processing of the fallback's settled outcome, e.g. relay
     * translation or discovery-output adoption.
     */
    onDelegate?: (delegate: TDelegate, outcome: CollectedOutcome, helpers: CollectedExecHelpers<TDelegate>) => CollectedOutcome | Promise<CollectedOutcome>;
}
/**
 * Build one collected handle around an agent exec and its lazy fallback.
 *
 * @param options - the route's inputs and hooks.
 * @returns the collected handle with shared lifecycle state.
 */
export declare function collectedAgentExec<TDelegate extends CollectedDelegate>(options: CollectedExecOptions<TDelegate>): CollectedExecutionHandle;
