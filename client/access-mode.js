/**
 * Host-mode composer banner and session-header badge warning when a WSL UNC
 * workspace runs under the host preset instead of the distro preset.
 */

import {
  PRESET_FALLBACK,
  distroOf,
  hostModeOf,
  isWslUnc,
  messageOf,
  platform,
  samePath,
  service,
} from "./shared.js";
import { readAccess, writeAccess } from "./access-store.js";
import { styles } from "./ui.js";

/**
 * Bind `AccessModeBanner` and `AccessModeBadge` to the factory's React
 * runtime and isolated dismissal listener set.
 * @param {ReactApi} react - the harness React API from `require("react")`.
 * @param {{ useTranslate: (ctx: ClientServiceHost) => ClientTranslate, Btn: (props: ClientBtnProps) => unknown }} deps - translation hook and button primitive.
 */
export function createAccessMode(react, { useTranslate, Btn }) {
  const h = react.createElement;
  const { useState, useEffect, useRef } = react;

  /**
   * The sessionStorage key that collapses the warning for one session.
   * @param {string} sessionId - the session the warning belongs to.
   * @returns {string} the storage key.
   */
  const dismissedKey = (sessionId) => "wsl-env.access-mode.dismissed:" + String(sessionId);

  /** Reminder components that must re-read the collapse fact when it changes. @type {Set<() => void>} */
  const dismissedListeners = new Set();

  /**
   * Subscribe to collapse changes so a badge that is already mounted updates
   * when the banner's "收起" button records the dismissal.
   * @param {() => void} listener - called after the dismissal fact changes.
   * @returns {() => void} the unsubscribe function.
   */
  const subscribeDismissed = (listener) => {
    dismissedListeners.add(listener);
    return () => { dismissedListeners.delete(listener); };
  };

  /**
   * Whether the operator collapsed the reminder for this session.
   * @param {string} sessionId - the session to ask about.
   * @returns {boolean} true when the warning was dismissed in this browser session.
   */
  const readDismissed = (sessionId) => {
    try {
      return platform.window.sessionStorage.getItem(dismissedKey(sessionId)) === "1";
    } catch {
      return false;
    }
  };

  /**
   * Collapse the reminder for this session only; a new session asks again.
   * @param {string} sessionId - the session to collapse.
   */
  const rememberDismissed = (sessionId) => {
    try {
      platform.window.sessionStorage.setItem(dismissedKey(sessionId), "1");
    } catch {
      /* a browser without storage keeps the reminder visible */
    }
    for (const listener of dismissedListeners) listener();
  };

  /**
   * Follow one session's host-mode state.
   * @param {ClientServiceHost} ctx - client root context.
   * @param {string} sessionId - the active session.
   * @param {UseSessions} useSessions - the slot's session-list hook.
   * @param {UseProjection} useProjection - the slot's projection hook.
   * @returns {{ summary: ClientSessionSummary | undefined, state: { target: string, windowsAccess: boolean, execHostPreset: boolean } | null }} the session summary and the reminder state (null while loading or correct).
   */
  const useHostMode = (ctx, sessionId, useSessions, useProjection) => {
    const summary = useSessions((state) => state.byId[sessionId]);
    const preset = useProjection("agentPreset");
    let execHost;
    try {
      execHost = useProjection("workingDirectoryHost");
    } catch {
      // Older hosts may not expose the execution-host projection; without it
      // the reminder keeps its historical preset-only behavior.
      execHost = null;
    }
    const cwd = summary?.cwd;
    const [access, setAccess] = useState(/** @type {ClientAccess | null} */ (null));

    useEffect(() => {
      let live = true;
      // Read the record only when the projection already says "not the WSL
      // preset": a normal distro session never pays the settings round trip.
      if (!isWslUnc(cwd) || typeof preset !== "string" || preset === "" || preset === PRESET_FALLBACK) {
        setAccess(null);
        return () => { live = false; };
      }
      void (async () => {
        /** @type {ClientAccessRead} */
        let answer;
        try {
          answer = await readAccess(ctx);
        } catch {
          // A settings read that throws is the same "record unavailable"
          // state as one that answers `ok: false`: warn visibly with the
          // fallback target instead of leaving the session silent.
          answer = { ok: false };
        }
        if (!live) return;
        setAccess(answer.ok === true
          ? {
            target: typeof answer.preset === "string" && answer.preset !== "" ? answer.preset : PRESET_FALLBACK,
            paths: answer.paths,
          }
          : { target: PRESET_FALLBACK, paths: [] });
      })();
      return () => { live = false; };
    }, [cwd, preset, sessionId]);

    const subagent = summary?.parentId !== undefined || summary?.origin === "subagent";
    return {
      summary,
      state: access === null
        ? null
        : hostModeOf({ cwd, preset, target: access.target, paths: access.paths, subagent, execHost }),
    };
  };

  /**
   * The persistent composer-dock warning for a distro workspace running the
   * host environment. The primary action is the one that works for this
   * session: a blank session can be switched in place; a session that already
   * started a turn keeps its history, so the durable fix is the access record.
   * @param {ClientReminderProps} props - slot standard props plus the client root context.
   * @returns {unknown} the warning bar, or null when the environment is right or collapsed.
   */
  function AccessModeBanner({ ctx, sessionId, useSessions, useProjection }) {
    const t = useTranslate(ctx);
    const { summary, state } = useHostMode(ctx, sessionId, useSessions, useProjection);
    const [dismissed, setDismissed] = useState(() => readDismissed(sessionId));
    const [removed, setRemoved] = useState(false);
    const [busy, setBusy] = useState(false);
    const [notice, setNotice] = useState(/** @type {ClientNotice | null} */ (null));
    const alive = useRef(true);
    const actionSeq = useRef(0);
    const sessionRef = useRef(sessionId);
    sessionRef.current = sessionId;

    useEffect(() => {
      alive.current = true;
      return () => { alive.current = false; };
    }, []);

    useEffect(() => {
      // A session switch retires every in-flight action and any busy flag the
      // previous session left behind.
      actionSeq.current += 1;
      setBusy(false);
      const sync = () => { setDismissed(readDismissed(sessionId)); };
      sync();
      setRemoved(false);
      setNotice(null);
      return subscribeDismissed(sync);
    }, [sessionId]);

    if (state === null || dismissed) return null;
    const blank = summary?.blank === true;

    /** Switch this blank session to the configured WSL preset, in place. */
    const switchToWsl = async () => {
      if (!alive.current) return;
      const targetSession = sessionId;
      const seq = ++actionSeq.current;
      const isCurrent = () => alive.current && actionSeq.current === seq && sessionRef.current === targetSession;
      setBusy(true);
      setNotice(null);
      try {
        const presets = service(ctx, "remote:agentPresets");
        if (presets === undefined) throw new Error(t("service.sessionsUnavailable"));
        const answer = await presets.select(sessionId, state.target);
        if (answer.ok !== true) throw new Error(answer.error?.message ?? t("service.presetSwitchFailed"));
        if (!isCurrent()) return;
        // The projection flips to the WSL preset and the banner unmounts; also
        // drop the recorded Windows-access path so later sessions start right.
        if (state.windowsAccess && summary?.cwd !== undefined) {
          const access = await readAccess(ctx);
          if (!isCurrent()) return;
          if (access.ok === true) {
            const failure = await writeAccess(ctx, access.paths.filter((entry) => !samePath(entry, summary.cwd)), { revision: access.revision, ns: access.ns });
            if (!isCurrent()) return;
            if (failure !== undefined) setNotice({ kind: "warn", text: t("banner.switchedButWriteFailed", { failure }) });
          }
        }
      } catch (error) {
        if (isCurrent()) setNotice({ kind: "error", text: t("notice.switchFailed", { message: messageOf(error) }) });
      } finally {
        if (isCurrent()) setBusy(false);
      }
    };

    /** Drop the recorded Windows-access directory; this session keeps its history. */
    const forgetWindowsAccess = async () => {
      if (!alive.current) return;
      const targetSession = sessionId;
      const seq = ++actionSeq.current;
      const isCurrent = () => alive.current && actionSeq.current === seq && sessionRef.current === targetSession;
      setBusy(true);
      setNotice(null);
      try {
        const cwd = summary?.cwd;
        if (typeof cwd !== "string") throw new Error(t("banner.cwdUnknown"));
        const access = await readAccess(ctx);
        if (!isCurrent()) return;
        if (access.ok !== true) throw new Error(access.message);
        const failure = await writeAccess(ctx, access.paths.filter((entry) => !samePath(entry, cwd)), { revision: access.revision, ns: access.ns });
        if (!isCurrent()) return;
        if (failure !== undefined) throw new Error(failure);
        setRemoved(true);
        setNotice({ kind: "ok", text: t("banner.recordedOk") });
      } catch (error) {
        if (isCurrent()) setNotice({ kind: "error", text: t("banner.writeFailed", { message: messageOf(error) }) });
      } finally {
        if (isCurrent()) setBusy(false);
      }
    };

    const collapse = () => {
      rememberDismissed(sessionId);
      setDismissed(true);
    };

    return h(
      "div",
      { role: "status", style: styles.accessBanner },
      h(
        "div",
        { style: styles.accessBannerBody },
        h("div", { style: styles.accessBannerTitle }, t("banner.title")),
        h("div", { style: styles.accessBannerText },
          t("banner.text", { distro: distroOf(summary?.cwd) ?? t("banner.wslFallback") }),
          state.windowsAccess ? t("banner.recorded") : null),
        state.execHostPreset
          ? h("div", { style: styles.accessBannerText }, t("banner.execHostUnbound"))
          : null,
        notice === null ? null : h(
          "div",
          { style: notice.kind === "ok" ? styles.noticeOk : styles.notice },
          notice.text,
        ),
      ),
      h(
        "div",
        { style: styles.accessBannerActions },
        blank && !busy
          ? h(Btn, { label: t("banner.switch"), primary: true, onClick: () => { void switchToWsl(); } })
          : null,
        !blank && state.windowsAccess && !removed && !busy
          ? h(Btn, { label: t("banner.openLater"), onClick: () => { void forgetWindowsAccess(); } })
          : null,
        !blank && !state.windowsAccess
          ? h("span", { style: styles.hint }, t(state.execHostPreset ? "banner.execHostLocked" : "banner.locked"))
          : null,
        h(Btn, { label: t("banner.collapse"), small: true, onClick: collapse }),
      ),
    );
  }

  /**
   * The quiet session-header marker that survives collapsing the banner.
   * @param {ClientReminderProps} props - slot standard props plus the client root context.
   * @returns {unknown} the badge, or null when the environment is right or the banner shows.
   */
  function AccessModeBadge({ ctx, sessionId, useSessions, useProjection }) {
    const t = useTranslate(ctx);
    const { summary, state } = useHostMode(ctx, sessionId, useSessions, useProjection);
    const [dismissed, setDismissed] = useState(() => readDismissed(sessionId));
    useEffect(() => {
      const sync = () => { setDismissed(readDismissed(sessionId)); };
      sync();
      return subscribeDismissed(sync);
    }, [sessionId]);
    if (state === null || !dismissed) return null;
    return h(
      "span",
      {
        style: styles.accessBadge,
        title: t(state.execHostPreset ? "badge.execHostTitle" : "badge.title", { distro: distroOf(summary?.cwd) ?? t("banner.wslFallback") }),
      },
      t("badge.text"),
    );
  }

  return { AccessModeBanner, AccessModeBadge };
}
