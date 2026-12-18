/**
 * Shared child-process lifecycle for the agent test suites.
 *
 * Every suite that drives a real resident (shell or native) needs the same
 * three primitives: tolerate EPIPE on a pipe whose peer already exited,
 * wait for an exit that may have fired before the listener attached, and
 * ask the resident to shut down with a bounded SIGKILL fallback. These used
 * to be re-implemented per suite — and the missed-'exit'-event race was
 * found in four of them independently.
 *
 * @module dsh-plugin-wsl-env/test/child-lifecycle
 */

/**
 * @typedef {object} LifecycleChild
 * @property {number | null} exitCode
 * @property {string | null} signalCode
 * @property {{ write(chunk: string): unknown, end(chunk?: string): unknown }} stdin
 * @property {(event: "exit", listener: (...args: unknown[]) => void) => unknown} once
 * @property {(signal?: number | NodeJS.Signals) => unknown} kill
 */

/**
 * @param {{ exitCode: number | null, signalCode: string | null }} child
 * @returns {boolean} whether the child has not exited yet.
 */
export function childAlive(child) {
  return child.exitCode === null && child.signalCode === null;
}

/**
 * A protocol breach can end the resident without draining stdin; the EPIPE
 * a late write earns is teardown noise, not a test signal. Attach once per
 * child, right after spawn.
 * @param {{ stdin: { on(event: "error", listener: (...args: unknown[]) => void): unknown } }} child
 */
export function swallowStdinErrors(child) {
  child.stdin.on("error", () => {});
}

/**
 * Resolve once the child has exited — including an exit that already fired
 * before this call. `killAfterMs` bounds the wait: a resident that ignores
 * its shutdown gets SIGKILL, and the timer is unref'd so it never holds the
 * loop open on its own.
 * @param {LifecycleChild} child
 * @param {number} [killAfterMs]
 * @returns {Promise<void>}
 */
export async function waitChildExit(child, killAfterMs = 2_000) {
  if (!childAlive(child)) return;
  await new Promise((resolve) => {
    // Re-check inside the executor: the exit may land between the outer
    // check and the listener attach, and 'exit' does not replay.
    if (!childAlive(child)) return resolve(undefined);
    const timer = setTimeout(() => {
      try {
        child.kill("SIGKILL");
      } catch {
        // already gone
      }
      resolve(undefined);
    }, killAfterMs);
    timer.unref();
    child.once("exit", () => {
      clearTimeout(timer);
      resolve(undefined);
    });
  });
}

/**
 * Ask a resident to shut down, then wait for its exit under the SIGKILL
 * deadline. Writes nothing to a child that is already gone.
 * @param {LifecycleChild} child
 * @param {string} [line] - the shutdown bytes; the protocol's SHUTDOWN line by default.
 * @param {{ end?: boolean, killAfterMs?: number }} [options] - `end` also closes stdin after the line.
 * @returns {Promise<void>}
 */
export async function shutdownChild(child, line = "SHUTDOWN\n", { end = false, killAfterMs } = {}) {
  if (childAlive(child)) {
    try {
      if (end) child.stdin.end(line);
      else child.stdin.write(line);
    } catch {
      // the pipe died between the liveness check and the write
    }
  }
  await waitChildExit(child, killAfterMs);
}
