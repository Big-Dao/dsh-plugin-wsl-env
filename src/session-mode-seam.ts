/**
 * The live state of the pre-mount session-mode repair seam.
 *
 * The seam is host-process state: `session-modes` wraps
 * `sessionController.agents.resolveAgent`, `resolveObservedAgent` and
 * `presetForObservation` so an invalid legacy session composes its target
 * preset before the agent mounts. Whether those methods exist is a property of
 * the running host, not of any file on disk — the standalone doctor CLI cannot
 * see it, exactly as it cannot see a live resident's state. The snapshot and
 * in-app diagnostics read this module singleton and report the state instead
 * of claiming a conversion that cannot happen.
 *
 * `unknown` means the row has not mounted in this process yet (or the feature
 * is disabled); `inactive` means the row mounted but the host exposed no seam,
 * or the seam could not be wrapped.
 *
 * This is a TypeScript source built to `lib/session-mode-seam.js`; edit THIS
 * file and run `pnpm run build`.
 *
 * @module dsh-plugin-wsl-env/session-mode-seam
 */

/** Whether the pre-mount repair seam is available in this process. */
export type SessionModeSeamState = "active" | "inactive" | "unknown";

/** One publication of the seam state. */
export interface SessionModeSeam {
  /** The seam's availability. */
  readonly state: SessionModeSeamState;
  /** The wrapped method, when the seam is active. */
  readonly method?: string;
  /** Why the state is what it is, in one line. */
  readonly reason: string;
  /** When the state was published, in epoch milliseconds. */
  readonly at: number;
}

/** The state before the row mounts; a report that sees it says so instead of guessing. */
let seam: SessionModeSeam = {
  state: "unknown",
  reason: "the session-modes row has not mounted in this process",
  at: 0,
};

/**
 * Publish the seam state for the snapshot and in-app diagnostics.
 *
 * @param state - the availability to record.
 * @param reason - one line explaining the state.
 * @param method - the wrapped method, when active.
 */
export function publishSessionModeSeam(state: SessionModeSeamState, reason: string, method?: string): void {
  seam = { state, reason, at: Date.now(), ...(method === undefined ? {} : { method }) };
}

/**
 * Read the current seam state.
 *
 * @returns the last published state.
 */
export function sessionModeSeam(): SessionModeSeam {
  return seam;
}
