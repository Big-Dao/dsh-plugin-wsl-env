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
  readFrom: (from: number) => { text: string, lossy: boolean, nextOffset: number };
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
  collected: { stdout?: CollectedStreamReader | undefined, stderr?: CollectedStreamReader | undefined };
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
  collected: { stdout?: CollectedStreamReader | undefined, stderr?: CollectedStreamReader | undefined };
  /** Cooperative kill, when the caller offers one. */
  kill?: () => boolean | void;
}

/** The full collected handle returned by the shared lifecycle. */
export interface CollectedExecutionHandle {
  /** Settles with the exit code and signal; rejects on a genuine failure. */
  done: Promise<CollectedOutcome>;
  /** The collected stream readers; the delegate's own while it is active. */
  collected: { stdout?: CollectedStreamReader | undefined, stderr?: CollectedStreamReader | undefined };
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
  onDelegate?: (
    delegate: TDelegate,
    outcome: CollectedOutcome,
    helpers: CollectedExecHelpers<TDelegate>,
  ) => CollectedOutcome | Promise<CollectedOutcome>;
}

/**
 * Build one collected handle around an agent exec and its lazy fallback.
 *
 * @param options - the route's inputs and hooks.
 * @returns the collected handle with shared lifecycle state.
 */
export function collectedAgentExec<TDelegate extends CollectedDelegate>(
  options: CollectedExecOptions<TDelegate>,
): CollectedExecutionHandle {
  const state: {
    delegate: TDelegate | undefined;
    stdout: Buffer | undefined;
    stderr: Buffer | undefined;
    lossy: { stdout: boolean, stderr: boolean };
  } = { delegate: undefined, stdout: undefined, stderr: undefined, lossy: { stdout: false, stderr: false } };
  const controller = new AbortController();
  const onCallerAbort = (): void => { controller.abort(options.signal?.reason); };
  if (options.signal?.aborted) controller.abort(options.signal.reason);
  else options.signal?.addEventListener("abort", onCallerAbort, { once: true });

  const stopDelegate = options.stopDelegate ?? ((delegate: TDelegate): void => { delegate.kill?.(); });
  let currentArgv = options.argv;

  /**
   * The stream reader. With caps, keep the tail and report either the
   * delegate's cut flag or a local overflow; without caps, expose the whole
   * buffer and report only the agent's own truncation flag.
   *
   * @param slot - the stream to read.
   * @returns the reader for that stream.
   */
  const reader = (slot: "stdout" | "stderr"): CollectedStreamReader => ({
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
  const settleFailure = (exitCode: number, stderr: string): CollectedOutcome => {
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
  const adoptDelegate = (delegate: TDelegate): void => {
    const stdout = delegate.collected.stdout?.readFrom(0);
    const stderr = delegate.collected.stderr?.readFrom(0);
    state.delegate = undefined;
    const rawStdout = Buffer.from(stdout?.text ?? "", "utf8");
    state.stdout = options.transformStdout === undefined ? rawStdout : options.transformStdout(rawStdout);
    state.stderr = Buffer.from(stderr?.text ?? "", "utf8");
    state.lossy = { stdout: stdout?.lossy === true, stderr: stderr?.lossy === true };
  };

  const helpers: CollectedExecHelpers<TDelegate> = {
    settleFailure,
    adoptDelegate,
    fallback: () => fallbackImpl(),
  };

  /**
   * Delegate one agent-unavailable request to the one-shot handle.
   *
   * @returns the settled fallback outcome.
   */
  async function fallbackImpl(): Promise<CollectedOutcome> {
    const delegate = options.spawnFallback(currentArgv);
    state.delegate = delegate;
    if (controller.signal.aborted) stopDelegate(delegate);
    const outcome = await delegate.done;
    return options.onDelegate === undefined ? outcome : await options.onDelegate(delegate, outcome, helpers);
  }

  const settled = (async (): Promise<CollectedOutcome> => {
    try {
      if (controller.signal.aborted) return { exitCode: null, signal: "SIGTERM" };
      if (options.prepare !== undefined) {
        const prepared = await options.prepare(controller.signal, helpers);
        if (controller.signal.aborted) return { exitCode: null, signal: "SIGTERM" };
        if (prepared?.outcome !== undefined) return prepared.outcome;
        if (prepared?.argv !== undefined) currentArgv = prepared.argv;
      }
      if (controller.signal.aborted) return { exitCode: null, signal: "SIGTERM" };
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
    } catch (error) {
      if (controller.signal.aborted) return { exitCode: null, signal: "SIGTERM" };
      return await options.onError(error, helpers);
    } finally {
      options.signal?.removeEventListener("abort", onCallerAbort);
    }
  })();

  const kill = (): void => {
    controller.abort(new Error("killed"));
    if (state.delegate !== undefined) stopDelegate(state.delegate);
  };

  return {
    get collected() {
      if (state.delegate !== undefined) return state.delegate.collected;
      return { stdout: reader("stdout"), stderr: reader("stderr") };
    },
    done: settled,
    kill,
    terminate: kill,
    async waitForExit(waitSignal) {
      if (waitSignal?.aborted === true) return false;
      if (state.delegate !== undefined) {
        return state.delegate.waitForExit === undefined ? true : await state.delegate.waitForExit(waitSignal);
      }
      if (waitSignal === undefined) {
        await settled.catch(() => {});
        return true;
      }
      // The resident path settles when the agent answers; a caller that stops
      // waiting meanwhile must be released at once, not at the agent's pace.
      return await new Promise<boolean>((resolveWait) => {
        const onAbort = (): void => resolveWait(false);
        waitSignal.addEventListener("abort", onAbort, { once: true });
        settled.catch(() => {}).then(() => {
          waitSignal.removeEventListener("abort", onAbort);
          resolveWait(true);
        });
      });
    },
  };
}
