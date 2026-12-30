/**
 * Session and workspace mode indicators: the persistent header badge, the
 * sidebar row mark, the workspace control mark, and the current-session mode
 * banner. Labels come from the two shipped catalogs; the Host snapshot is the
 * only source of mode truth.
 *
 * Row and workspace marks read the shared snapshot only (`useSnapshot`), so
 * they never trigger a repair POST. The current-session badge and banner use
 * `useAutoRepair`, whose trigger is deduped by the mode store.
 */

import { styles } from "./ui.js";

/** @type {Record<string, string>} */
const TYPE_KEYS = {
  "wsl-a": "mode.type.wslA",
  "wsl-b": "mode.type.wslB",
  "legacy-wsl-a": "mode.type.legacyA",
  "legacy-wsl-b": "mode.type.legacyB",
  invalid: "mode.type.invalid",
  "windows-access": "mode.type.windowsAccess",
  "wsl-on-windows": "mode.type.wslOnWindows",
  windows: "mode.type.windows",
  other: "mode.type.other",
  unknown: "mode.type.unknown",
};
/** @type {Record<string, string>} */
const WORKSPACE_KEYS = {
  "wsl-a": "mode.workspace.wslA",
  "wsl-b": "mode.workspace.wslB",
  windows: "mode.workspace.windows",
  mixed: "mode.workspace.mixed",
  unknown: "mode.workspace.unknown",
};
/** @type {Record<string, string>} */
const MIGRATION_KEYS = {
  migrated: "mode.migration.migrated",
  skipped: "mode.migration.skipped",
  failed: "mode.migration.failed",
  rolledBack: "mode.migration.rolledBack",
  pending: "mode.migration.pending",
  "not-needed": "mode.migration.notNeeded",
  "no-record": "mode.migration.noRecord",
  "not-applicable": "mode.migration.notApplicable",
};
/** @type {Record<string, string>} */
const TAG_KEYS = {
  "multi-directory": "mode.tag.multiDirectory",
  "windows-access": "mode.tag.windowsAccess",
  "wsl-on-windows": "mode.tag.wslOnWindows",
  "bundle-unavailable": "mode.tag.bundleUnavailable",
};
/** @type {Record<string, string>} */
const COMPACT_KEYS = {
  "wsl-a": "mode.compact.wslA",
  "wsl-b": "mode.compact.wslB",
  "legacy-wsl-a": "mode.compact.legacyA",
  "legacy-wsl-b": "mode.compact.legacyB",
  invalid: "mode.compact.invalid",
  "windows-access": "mode.compact.windowsAccess",
  "wsl-on-windows": "mode.compact.wslOnWindows",
  windows: "mode.compact.windows",
  other: "mode.compact.other",
  unknown: "mode.compact.unknown",
};
/** @type {Record<string, string>} */
const TARGET_KEYS = { "wsl-a": "mode.target.wslA", "wsl-b": "mode.target.wslB", host: "mode.target.host" };
/** @type {Record<string, "modeToneA" | "modeToneB" | "modeToneLegacy" | "modeToneWindows" | "modeToneAccess">} */
const TONE_KEYS = {
  "wsl-a": "modeToneA",
  "wsl-b": "modeToneB",
  "legacy-wsl-a": "modeToneLegacy",
  "legacy-wsl-b": "modeToneLegacy",
  invalid: "modeToneLegacy",
  "windows-access": "modeToneAccess",
  "wsl-on-windows": "modeToneA",
  windows: "modeToneWindows",
  other: "modeToneWindows",
  unknown: "modeToneWindows",
};

/**
 * @typedef {object} ModeLabelEntry
 * @property {ClientSessionMode} type - the session's Host classification.
 * @property {{ state?: string, target?: ClientRepairTarget, needed?: boolean }} [repair] - the repair provenance, when present.
 */

/**
 * Localized workspace mode label.
 * @param {ClientTranslate} t - the active translator.
 * @param {ClientWorkspaceMode} mode - the Host workspace classification.
 * @returns {string} the label.
 */
export const workspaceModeText = (t, mode) => t(WORKSPACE_KEYS[mode] ?? "mode.workspace.unknown");

/**
 * Localized workspace migration state label.
 * @param {ClientTranslate} t - the active translator.
 * @param {string | undefined} state - the Host migration state.
 * @returns {string} the label.
 */
export const migrationStateText = (t, state) => t((state === undefined ? undefined : MIGRATION_KEYS[state]) ?? "mode.migration.noRecord");

/**
 * Localized repair target label.
 * @param {ClientTranslate} t - the active translator.
 * @param {ClientRepairTarget | undefined} target - the Host repair target.
 * @returns {string} the label.
 */
export const targetModeText = (t, target) => t((target === undefined ? undefined : TARGET_KEYS[target]) ?? "mode.target.host");

/**
 * Join the localized workspace tag labels.
 * @param {ClientTranslate} t - the active translator.
 * @param {readonly string[] | undefined} tags - the Host workspace tags.
 * @returns {string} the joined labels.
 */
export const workspaceTagsText = (t, tags) => (tags ?? []).map((tag) => t(TAG_KEYS[tag] ?? "mode.tag.multiDirectory")).join(" · ");

/**
 * Count the Host session entries by type, in first-seen order.
 * @param {readonly { type: ClientSessionMode }[]} sessions - the Host session entries.
 * @returns {Map<ClientSessionMode, number>} counts keyed by session type.
 */
export function countSessionTypes(sessions) {
  /** @type {Map<ClientSessionMode, number>} */
  const counts = new Map();
  for (const session of sessions) counts.set(session.type, (counts.get(session.type) ?? 0) + 1);
  return counts;
}

/**
 * Short label for a sidebar/workspace mark.
 * @param {ClientTranslate} t - the active translator.
 * @param {{ type: ClientSessionMode }} entry - the Host session entry.
 * @returns {string} the compact label.
 */
export const compactModeText = (t, entry) => t(COMPACT_KEYS[entry.type] ?? "mode.compact.unknown");

/**
 * Full session type label, including the invalid-target arrow and the
 * converted suffix.
 * @param {ClientTranslate} t - the active translator.
 * @param {ModeLabelEntry} entry - the Host session entry.
 * @returns {string} the label.
 */
export const sessionTypeText = (t, entry) => {
  let text = t(TYPE_KEYS[entry.type] ?? "mode.type.unknown");
  if (entry.type === "invalid" && entry.repair?.target !== undefined) text += ` → ${targetModeText(t, entry.repair.target)}`;
  if (entry.repair?.state === "converted") text += t("mode.convertedSuffix");
  return text;
};

/**
 * Mismatch explanation for a session whose type differs from its workspace.
 * @param {ClientTranslate} t - the active translator.
 * @param {{ type: ClientSessionMode }} entry - the Host session entry.
 * @returns {string} the localized mismatch text.
 */
export const mismatchText = (t, entry) => t(entry.type === "wsl-a" ? "mode.mismatch.aInB" : "mode.mismatch.bInA");

/**
 * Full banner sentence explaining how a session's environment differs from its
 * workspace's default environment for new sessions.
 * @param {ClientTranslate} t - the active translator.
 * @param {{ type: ClientSessionMode }} entry - the Host session entry.
 * @returns {string} the localized mismatch banner sentence.
 */
export const mismatchBannerText = (t, entry) => t(entry.type === "wsl-a" ? "mode.banner.mismatchA" : "mode.banner.mismatchB");

/**
 * Whether a workspace migration state is noteworthy enough to surface in daily
 * session/workspace chips (healthy, not-needed, migrated, and legacy no-record
 * states stay in the panel/diagnostics instead of cluttering the chrome).
 * @param {string | undefined} state - the Host migration state.
 * @returns {boolean} true for failed, pending, skipped, or rolled-back states.
 */
function isNoteworthyMigration(state) {
  return state === "failed" || state === "pending" || state === "skipped" || state === "rolledBack";
}

/**
 * Whether a session entry represents an ordinary, healthy Windows session that
 * needs no WSL plugin indicator in the main chrome.
 * @param {ClientModeSession} entry - the Host session entry.
 * @returns {boolean} true when the session is healthy Windows.
 */
function isQuietWindowsSession(entry) {
  return entry.type === "windows"
    && entry.mismatch !== true
    && entry.repair?.needed !== true
    && entry.repair?.state !== "converted"
    && entry.repair?.state !== "failed"
    && (entry.workspaceMode === undefined || entry.workspaceMode === "windows")
    && !isNoteworthyMigration(entry.workspaceMigration?.state);
}

/**
 * Whether the session header should add a separate workspace chip beside its
 * session type chip.
 * @param {ClientModeSession} entry - the Host session entry.
 * @returns {boolean} true for mixed workspaces, mismatches, or distinct modes.
 */
function shouldShowWorkspaceChip(entry) {
  if (entry.workspaceMode === undefined) return false;
  if (entry.workspaceMode === "mixed") return true;
  if (entry.mismatch === true) return false;
  if (entry.workspaceMode === entry.type) return false;
  if (entry.type === "legacy-wsl-b" && entry.workspaceMode === "wsl-b") return false;
  if (entry.type === "legacy-wsl-a" && entry.workspaceMode === "wsl-a") return false;
  return true;
}

/**
 * Bind the four mode-indicator components to the factory's React runtime.
 * @param {ReactApi} react - the harness React API from `require("react")`.
 * @param {{ useTranslate: (ctx: ClientServiceHost) => ClientTranslate, Btn: (props: ClientBtnProps) => unknown }} deps - translation hook and button primitive.
 * @returns {{ SessionModeBadge: (props: ClientModeProps) => unknown, SessionRowMode: (props: ClientModeMarkProps) => unknown, WorkspaceModeMark: (props: ClientModeMarkProps) => unknown, SessionModeBanner: (props: ClientModeProps) => unknown }} the components.
 */
export function createModeUi(react, { useTranslate, Btn }) {
  const h = react.createElement;
  const { useState, useEffect } = react;

  /**
   * The tooltip text joining every noteworthy environment fact the entry carries.
   * @param {ClientTranslate} t - the active translator.
   * @param {ClientModeSession} entry - the host session entry.
   * @returns {string} the tooltip.
   */
  const titleOf = (t, entry) => {
    const migrationState = entry.workspaceMigration?.state;
    return [
      sessionTypeText(t, entry),
      entry.workspaceMode !== undefined && shouldShowWorkspaceChip(entry) ? workspaceModeText(t, entry.workspaceMode) : null,
      isNoteworthyMigration(migrationState) ? migrationStateText(t, migrationState) : null,
      entry.mismatch === true ? mismatchText(t, entry) : null,
    ].filter((part) => part !== null).join(" · ");
  };

  /**
   * The persistent session-header mode badge. It runs the current-session
   * auto-repair path; the store dedupes the request per session.
   * @param {ClientModeProps} props - slot props plus the client root context and mode store.
   * @returns {unknown} the badge, or null for an ordinary healthy Windows session.
   */
  function SessionModeBadge({ ctx, sessionId, modeStore }) {
    const t = useTranslate(ctx);
    const snapshot = modeStore.useAutoRepair(sessionId, true);
    const entry = snapshot.data?.sessions?.find((candidate) => candidate.sessionId === sessionId);
    if (entry === undefined) {
      const loading = snapshot.phase !== "error" && snapshot.phase !== "ready";
      return h("span", { style: { ...styles.modeChip, ...styles.modeChipMuted }, title: t(loading ? "mode.type.loading" : "mode.type.unavailable") },
        t(loading ? "mode.type.loading" : "mode.type.unavailable"));
    }
    if (isQuietWindowsSession(entry)) return null;
    const title = titleOf(t, entry);
    const migrationState = entry.workspaceMigration?.state;
    return h("span", { style: styles.modeBadge, title, "aria-label": title },
      h("span", { style: { ...styles.modeChip, ...styles[TONE_KEYS[entry.type] ?? "modeToneWindows"] } }, sessionTypeText(t, entry)),
      entry.workspaceMode !== undefined && shouldShowWorkspaceChip(entry) ? h("span", { style: styles.modeChipMuted }, workspaceModeText(t, entry.workspaceMode)) : null,
      entry.mismatch === true ? h("span", { style: styles.modeChipWarning }, mismatchText(t, entry)) : null,
      isNoteworthyMigration(migrationState) ? h("span", { style: styles.modeChipMuted }, migrationStateText(t, migrationState)) : null,
    );
  }

  /**
   * The compact sidebar session-row mark. Snapshot-only: never repairs.
   * @param {ClientModeMarkProps} props - slot props plus the client root context and mode store.
   * @returns {unknown} the mark, or null for quiet Windows / custom / absent sessions.
   */
  function SessionRowMode({ ctx, sessionId, modeStore }) {
    const t = useTranslate(ctx);
    const snapshot = modeStore.useSnapshot();
    const entry = snapshot.data?.sessions?.find((candidate) => candidate.sessionId === sessionId);
    if (entry === undefined || isQuietWindowsSession(entry)) return null;
    if (entry.type === "other" && entry.mismatch !== true && entry.repair?.needed !== true) return null;
    const title = titleOf(t, entry);
    return h("span", {
      style: { ...styles.modeRowMark, ...styles[TONE_KEYS[entry.type] ?? "modeToneWindows"] },
      title,
      "aria-label": title,
    }, compactModeText(t, entry));
  }

  /**
   * The workspace control mark in the conversation hero. Snapshot-only: never
   * repairs.
   * @param {ClientModeMarkProps} props - slot props plus the client root context and mode store.
   * @returns {unknown} the mark, or null for quiet Windows / absent workspaces.
   */
  function WorkspaceModeMark({ ctx, sessionId, modeStore }) {
    const t = useTranslate(ctx);
    const snapshot = modeStore.useSnapshot();
    const entry = snapshot.data?.sessions?.find((candidate) => candidate.sessionId === sessionId);
    const workspace = entry?.workspaceId === undefined
      ? undefined
      : snapshot.data?.workspaces?.find((candidate) => candidate.workspaceId === entry.workspaceId);
    if (workspace === undefined) return null;
    const tags = workspaceTagsText(t, workspace.tags);
    const showMigration = isNoteworthyMigration(workspace.migration?.state);
    if (workspace.mode === "windows" && tags.length === 0 && !showMigration) return null;
    const text = [
      workspaceModeText(t, workspace.mode),
      showMigration ? migrationStateText(t, workspace.migration.state) : "",
      tags,
    ].filter((part) => part.length > 0).join(" · ");
    const title = [workspace.title, text].filter((part) => typeof part === "string" && part.length > 0).join(" — ");
    return h("span", { style: styles.modeWorkspaceMark, title }, text);
  }

  /**
   * The current-session mode banner. It uses the same deduped auto-repair path
   * as the header badge and offers a manual retry after a failed conversion.
   * @param {ClientModeProps} props - slot props plus the client root context and mode store.
   * @returns {unknown} the banner, or null when every mode fact is healthy.
   */
  function SessionModeBanner({ ctx, sessionId, modeStore }) {
    const t = useTranslate(ctx);
    const snapshot = modeStore.useAutoRepair(sessionId, true);
    const [dismissed, setDismissed] = useState(false);
    // A collapse belongs to one session; switching sessions asks again.
    useEffect(() => { setDismissed(false); }, [sessionId]);
    if (dismissed) return null;
    const entry = snapshot.data?.sessions?.find((candidate) => candidate.sessionId === sessionId);
    const data = snapshot.data;
    /** @type {string | null} */
    let text = null;
    let retry = false;
    if (data !== null) {
      if (data.policyAvailable !== true) text = t("mode.banner.policyUnavailable");
      else if (entry?.repair?.needed === true && data.repairSeam?.state === "inactive") text = t("mode.banner.seamUnavailable");
      else if (entry?.repair?.needed === true && data.autoRepair !== true) text = t("mode.banner.autoDisabled");
      else if (data.officialBundleAvailable === false && (entry?.workspaceMode === "wsl-b" || entry?.type === "wsl-b" || entry?.type === "legacy-wsl-b")) {
        text = t("mode.banner.bundleUnavailable");
      } else if (snapshot.repairing?.has(sessionId) === true) text = t("mode.repair.running");
      else if (entry?.repair?.state === "failed") {
        if (entry.repair.reloadRequired === true) {
          text = t("mode.banner.lockedReload");
          retry = false;
        } else {
          text = t("mode.banner.failed");
          retry = entry.repair.targetAvailable === true && data.autoRepair === true && data.policyAvailable === true;
        }
      } else if (entry?.repair?.needed === true) {
        text = t("mode.banner.pending", { target: targetModeText(t, entry.repair.target) });
      } else if (entry?.mismatch === true) text = mismatchBannerText(t, entry);
      else if (entry?.repair?.state === "converted") {
        text = t("mode.banner.converted", { target: targetModeText(t, entry.repair.target) });
      } else if (entry?.workspaceMigration?.state === "failed") text = t("mode.banner.migrationFailed");
      else if (entry?.workspaceMigration?.state === "pending") text = t("mode.banner.migrationPending");
      else if (typeof entry?.changeCaptureError === "string" && entry.changeCaptureError.length > 0) {
        text = t("mode.banner.changeCaptureFailed", { detail: entry.changeCaptureError });
      }
    }
    if (text === null) return null;
    return h("div", { role: "status", style: styles.accessBanner },
      h("div", { style: styles.accessBannerBody },
        h("div", { style: styles.accessBannerTitle }, t("mode.banner.title")),
        h("div", { style: styles.accessBannerText }, text),
      ),
      h("div", { style: styles.accessBannerActions },
        retry ? h(Btn, { label: t("mode.banner.retry"), small: true, disabled: snapshot.repairing?.has(sessionId) === true, onClick: () => { void modeStore.repair(sessionId); } }) : null,
        h(Btn, { label: t("mode.banner.collapse"), small: true, onClick: () => setDismissed(true) }),
      ),
    );
  }

  return { SessionModeBadge, SessionRowMode, WorkspaceModeMark, SessionModeBanner };
}
