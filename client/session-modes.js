/**
 * Shared client mode snapshot and current-session repair trigger.
 *
 * The Host is the only source of mode/type truth. Components call the hooks
 * below; sidebar rows and workspace marks use `useSnapshot` only and never
 * call `repair`.
 */
import {
  AUTO_PRESET_ENTRY,
  SESSION_MODES_PATH,
  SESSION_MODES_REPAIR_PATH,
  messageOf,
  service,
} from "./shared.js";

/**
 * @typedef {import("../lib/session-modes.js").SessionModesSnapshot & { ok?: boolean, error?: string }} ModeReply
 * @typedef {{ phase: "idle" | "loading" | "ready" | "refreshing" | "error", data: ModeReply | null, error?: string, revision?: string, repairing: Set<string>, repairErrors: Record<string, string | undefined> }} ModeState
 */

/**
 * Create a mode store bound to the plugin's React runtime.
 * @param {ReactApi} react - the harness React API.
 */
export function createSessionModes(react) {
  const { useState, useEffect, useRef } = react;
  /** @type {Set<() => void>} */
  const listeners = new Set();
  /** @type {ClientServiceHost | undefined} */
  let context;
  /** @type {ReturnType<typeof setTimeout> | undefined} */
  let timer;
  /** @type {Promise<void> | undefined} */
  let currentLoad;
  let dirty = false;
  let seq = 0;
  /** @type {ModeState} */
  let state = {
    phase: "idle", data: null, error: undefined, revision: undefined,
    repairing: new Set(), repairErrors: {},
  };

  const getSnapshot = () => state;

  /**
   * Listen for store updates.
   * @param {() => void} listener - called after every state change.
   * @returns {() => void} disposer removing the listener.
   */
  const subscribe = (listener) => {
    listeners.add(listener);
    return () => { listeners.delete(listener); };
  };

  /**
   * Publish a state patch to every subscriber.
   * @param {Partial<ModeState>} patch - fields replacing the current state.
   */
  const emit = (patch) => {
    state = { ...state, ...patch };
    for (const listener of [...listeners]) listener();
  };

  /** Coalesce session/workspace/settings change bursts into one refresh. */
  function scheduleRefresh() {
    if (timer !== undefined) return;
    timer = setTimeout(() => {
      timer = undefined;
      void load();
    }, 150);
  }

  /**
   * Read the Host snapshot. A load already in flight absorbs concurrent calls
   * and schedules one follow-up read when any caller arrived mid-flight.
   * @returns {Promise<void>} resolution after this read settles.
   */
  function load() {
    if (currentLoad !== undefined) {
      dirty = true;
      return currentLoad;
    }
    if (context === undefined) return Promise.resolve();
    const requestSeq = ++seq;
    emit({ phase: state.data === null ? "loading" : "refreshing", error: undefined });
    currentLoad = (async () => {
      try {
        const response = await fetch(SESSION_MODES_PATH);
        const body = /** @type {ModeReply | undefined} */ (await response.json().catch(() => undefined));
        if (!response.ok || body?.ok !== true) {
          throw new Error(typeof body?.error === "string" ? body.error : `HTTP ${response.status}`);
        }
        if (requestSeq !== seq) return;
        emit({ phase: "ready", data: body, revision: typeof body.revision === "string" ? body.revision : undefined, error: undefined });
      } catch (error) {
        if (requestSeq === seq) emit({ phase: "error", error: messageOf(error) });
      } finally {
        currentLoad = undefined;
        if (dirty) {
          dirty = false;
          scheduleRefresh();
        }
      }
    })();
    return currentLoad;
  }

  /**
   * Persist the selected target for one legacy session. The store refuses to
   * POST unless the snapshot says auto repair, policy, seam and target are all
   * available; the Host remains the enforcement point.
   * @param {string} sessionId - the current session.
   * @returns {Promise<void>} resolution after the POST and refresh.
   */
  function repair(sessionId) {
    const data = state.data;
    const entry = data?.sessions?.find((candidate) => candidate.sessionId === sessionId);
    if (data === null || data === undefined) return Promise.resolve();
    if (data.autoRepair !== true || data.policyAvailable !== true || data.repairSeam?.state !== "active") return Promise.resolve();
    if (entry?.repair?.needed !== true || entry.repair.targetAvailable !== true) return Promise.resolve();
    if (entry.repair.reloadRequired === true) return Promise.resolve();
    if (state.repairing.has(sessionId)) return Promise.resolve();
    const repairing = new Set(state.repairing);
    repairing.add(sessionId);
    emit({ repairing, repairErrors: { ...state.repairErrors, [sessionId]: undefined } });
    return (async () => {
      try {
        const response = await fetch(SESSION_MODES_REPAIR_PATH, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ sessionId }),
        });
        const body = /** @type {{ ok?: boolean, error?: string } | undefined} */ (await response.json().catch(() => undefined));
        if (!response.ok || body?.ok !== true) {
          throw new Error(typeof body?.error === "string" ? body.error : `HTTP ${response.status}`);
        }
      } catch (error) {
        emit({ repairErrors: { ...state.repairErrors, [sessionId]: messageOf(error) } });
      } finally {
        const next = new Set(state.repairing);
        next.delete(sessionId);
        emit({ repairing: next });
        await load();
      }
    })();
  }

  /**
   * Bind the store to the client context before any load.
   * @param {ClientServiceHost} ctx - the client root context.
   */
  const attach = (ctx) => { context = ctx; };

  /**
   * Subscribe to session and workspace list changes; a refresh only runs once
   * the store itself has been loaded at least once.
   * @param {ClientServiceHost} scope - context or scope exposing `sessions`/`workspaces`.
   * @returns {() => void} disposer removing every subscription.
   */
  const watch = (scope) => {
    /** @type {Array<() => void>} */
    const offs = [];
    const sessions = service(scope, "sessions");
    const workspaces = service(scope, "workspaces");
    if (typeof sessions?.list?.subscribe === "function") {
      offs.push(sessions.list.subscribe(() => { if (state.phase !== "idle") scheduleRefresh(); }));
    }
    if (typeof workspaces?.list?.subscribe === "function") {
      offs.push(workspaces.list.subscribe(() => { if (state.phase !== "idle") scheduleRefresh(); }));
    }
    return () => { for (const off of offs) { try { off(); } catch { /* gone */ } } };
  };

  /**
   * Subscribe to auto-preset settings updates so a changed preset refreshes
   * the snapshot. Only events for the auto-preset entry (or its nested id)
   * count.
   * @param {ClientServiceMap["remote"]} remote - the client remote event bus, when exposed.
   * @returns {() => void} disposer removing the event listener.
   */
  const watchSettings = (remote) => {
    const off = remote?.$on?.("settings/document-updated", (ns) => {
      if (typeof ns === "string" && (ns === AUTO_PRESET_ENTRY || ns.endsWith(`/${AUTO_PRESET_ENTRY}`))) {
        if (state.phase !== "idle") scheduleRefresh();
      }
    });
    return typeof off === "function" ? off : () => {};
  };

  /**
   * React hook returning the snapshot and starting the first load on mount.
   * Row and workspace callers use this only; it never triggers repair.
   * @returns {ModeState} the current store snapshot.
   */
  const useSnapshot = () => {
    const [, setVersion] = useState(0);
    useEffect(() => {
      const listener = () => setVersion((value) => value + 1);
      const off = subscribe(listener);
      // A load may finish between this component's render and this
      // subscription (another mounted caller started it); resync so a
      // component mounted into the shared store never stays on the
      // pre-load snapshot.
      setVersion((value) => value + 1);
      if (state.phase === "idle") void load();
      return off;
    }, []);
    return state;
  };

  /**
   * React hook for the current-session badge/banner path: like `useSnapshot`,
   * plus one automatic repair attempt when the snapshot says the session is
   * pending, auto repair is on, policy is available, the seam is active and
   * the target is available.
   * @param {string} sessionId - the current session.
   * @param {boolean} [active] - whether the current session is on screen.
   * @returns {ModeState} the current store snapshot.
   */
  const useAutoRepair = (sessionId, active = true) => {
    const snapshot = useSnapshot();
    const attempted = useRef(false);
    const entry = snapshot.data?.sessions?.find((candidate) => candidate.sessionId === sessionId);
    useEffect(() => { attempted.current = false; }, [sessionId]);
    useEffect(() => {
      if (!active || attempted.current) return;
      if (snapshot.data?.autoRepair !== true || snapshot.data?.policyAvailable !== true
        || snapshot.data?.repairSeam?.state !== "active") return;
      if (entry?.repair?.needed !== true || entry.repair.targetAvailable !== true) return;
      if (entry.repair.reloadRequired === true) return;
      attempted.current = true;
      void repair(sessionId);
    }, [active, sessionId, snapshot.data, entry?.repair?.needed, entry?.repair?.targetAvailable, entry?.repair?.reloadRequired]);
    return snapshot;
  };

  return { attach, getSnapshot, subscribe, load, repair, watch, watchSettings, useSnapshot, useAutoRepair };
}
