/**
 * The in-process "a session-mode repair owns this session" registry.
 *
 * `session-modes` begins a repair when the pre-mount seam composes a different
 * preset for a legacy session. `auto-preset`'s existing `agent/created` path
 * reads the same registry and skips its own conversion and host-mode advisory
 * for that session while the repair is active, so one opening never produces
 * two conversion attempts or a misleading warning.
 *
 * The registry is host-process state keyed by session id. A re-entrant begin is
 * reference-counted: nested resolves (for example a repair triggered from the
 * repair route resolving the same session) do not end the marker early.
 *
 * This is a TypeScript source built to `lib/session-mode-coordination.js`; edit
 * THIS file and run `pnpm run build`.
 *
 * @module dsh-plugin-wsl-env/session-mode-coordination
 */

const KEY = Symbol.for("dsh-plugin-wsl-env/sessionModeRepairState");

interface RepairState {
  readonly active: Map<string, number>;
}

/** Read (or initialize) the process-wide repair registry. */
const state = (): RepairState => {
  const root = globalThis as Record<symbol, unknown>;
  let current = root[KEY] as RepairState | undefined;
  if (current === undefined) {
    current = { active: new Map() };
    Object.defineProperty(root, KEY, { value: current, configurable: true });
  }
  return current;
};

/**
 * Mark a session as owned by an active repair.
 *
 * @param sessionId - the session being repaired.
 */
export function beginSessionRepair(sessionId: string): void {
  const active = state().active;
  active.set(sessionId, (active.get(sessionId) ?? 0) + 1);
}

/**
 * Release one repair marker for a session.
 *
 * @param sessionId - the session whose repair ended.
 */
export function endSessionRepair(sessionId: string): void {
  const active = state().active;
  const next = (active.get(sessionId) ?? 0) - 1;
  if (next > 0) active.set(sessionId, next);
  else active.delete(sessionId);
}

/**
 * Whether a session-mode repair currently owns this session.
 *
 * @param sessionId - the session to test.
 * @returns true while at least one repair marker is held.
 */
export function isSessionRepairActive(sessionId: string): boolean {
  return (state().active.get(sessionId) ?? 0) > 0;
}
