/**
 * Persistent `remote:settings` reader/writer for the `auto-preset`
 * `windowsWorkspaces` list and blank-session preset switcher.
 */

import {
  PRESET_FALLBACK,
  WINDOWS_FIELD,
  WSL_EXEC_HOST_PRESET,
  WSL_WINDOWS_FIELD,
  accessViewOf,
  isNonWorkspacePreset,
  service,
} from "./shared.js";
import { makeT } from "./i18n.js";

// ── Access-mode records ────────────────────────────────────────────────
// The choice lives in the auto-preset row so the host can honor it without
// a plugin-specific client Remote (the Client Remote assembly fixes its
// namespaces at build time). Settings reads/writes go through the shipped
// namespace.

/**
 * @typedef {{ ok: true, paths: string[], wslWindows: string[], preset: string, revision: number, ns: string } | { ok: false, message?: string }} ClientAccessSnapshot
 */

/**
 * Read the current Windows-access paths, the target preset, and the settings
 * revision they were read at. A write must carry that exact revision back so
 * the settings service can reject a stale update instead of losing one.
 * @param {ClientServiceHost} ctx - client root context.
 * @returns {Promise<ClientAccessSnapshot>} the record with its revision, or the reason it is unavailable.
 */
export const readAccess = async (ctx) => {
  const t = makeT(ctx);
  const settings = service(ctx, "remote:settings");
  if (settings === undefined) return { ok: false, message: t("service.settingsUnavailable") };
  const describe = await settings.describe();
  const view = accessViewOf(describe);
  if (view === undefined) return { ok: false, message: t("service.autoPresetUnwritable") };
  return {
    ok: true,
    paths: view.paths,
    wslWindows: view.wslWindows,
    preset: view.preset,
    revision: view.entry.revision,
    ns: view.entry.ns,
  };
};

/**
 * Persist a complete Windows-access list against the revision observed when
 * it was read. A conflict is returned to the caller: re-describing here would
 * silently overwrite a concurrent update.
 * @param {ClientServiceHost} ctx - client root context.
 * @param {string[]} paths - the new list.
 * @param {{ revision: number, ns: string }} [base] - revision and namespace from readAccess.
 * @returns {Promise<string | undefined>} `undefined` on success, or the failure message.
 */
export const writeAccess = async (ctx, paths, base) => {
  const t = makeT(ctx);
  const settings = service(ctx, "remote:settings");
  if (settings === undefined) return t("service.settingsUnavailable");
  if (!base || typeof base.revision !== "number" || typeof base.ns !== "string") return t("service.autoPresetUnwritable");
  const patch = { [WINDOWS_FIELD]: paths };
  const answer = await settings.update(base.ns, patch, base.revision);
  if (answer.ok !== true) return answer.error?.message ?? t("service.settingsWriteRefused");
  return undefined;
};

/**
 * Persist the complete list of native Windows directories for which the
 * operator explicitly approved WSL mode, against the revision observed when
 * the list was read.
 * @param {ClientServiceHost} ctx - client root context.
 * @param {string[]} paths - the approved directories.
 * @param {{ revision: number, ns: string }} [base] - revision and namespace from readAccess.
 * @returns {Promise<string | undefined>} undefined on success, or the failure message.
 */
export const writeWslConsent = async (ctx, paths, base) => {
  const t = makeT(ctx);
  const settings = service(ctx, "remote:settings");
  if (settings === undefined) return t("service.settingsUnavailable");
  if (!base || typeof base.revision !== "number" || typeof base.ns !== "string") return t("service.autoPresetUnwritable");
  const answer = await settings.update(base.ns, { [WSL_WINDOWS_FIELD]: paths }, base.revision);
  if (answer.ok !== true) return answer.error?.message ?? t("service.settingsWriteRefused");
  return undefined;
};

/**
 * Switch one workspace's still-blank sessions to the host default preset.
 * @param {ClientServiceHost} ctx - client root context.
 * @param {string} workspaceId - the workspace whose sessions to revisit.
 * @returns {Promise<string | undefined>} the first failure message, or undefined when every eligible session moved.
 */
export const switchWorkspaceSessions = async (ctx, workspaceId) => {
  const t = makeT(ctx);
  const presets = service(ctx, "remote:agentPresets");
  const sessions = service(ctx, "sessions");
  const workspaces = service(ctx, "workspaces");
  if (presets === undefined || sessions === undefined || workspaces === undefined) return t("service.sessionsUnavailable");
  const roster = await presets.list();
  if (roster.ok !== true) return roster.error?.message ?? t("service.presetListFailed");
  const entries = Array.isArray(roster.value?.presets) ? roster.value.presets : [];
  const eligible = entries.filter((entry) => entry && typeof entry.id === "string"
    && entry.id.length > 0
    && entry.id !== PRESET_FALLBACK
    && entry.id !== WSL_EXEC_HOST_PRESET
    && !isNonWorkspacePreset(entry.id));
  const fallback = eligible.find((entry) => entry.isDefault === true)
    ?? eligible.find((entry) => entry.id === "ptc")
    ?? eligible[0]
    ?? { id: "ptc" };
  const fallbackId = typeof fallback?.id === "string" ? fallback.id : "ptc";
  const workspace = workspaces.list.getSnapshot().items.find((item) => item.workspaceId === workspaceId);
  if (workspace === undefined) return undefined;
  /** @type {string | undefined} */
  let failure;
  for (const sessionId of workspace.sessionIds) {
    const summary = sessions.list.getSnapshot().byId[sessionId];
    // A blank session still accepts a preset; one that started a turn keeps
    // the history it was produced under, and the host refuses the switch.
    if (summary === undefined || summary.blank !== true) continue;
    const answer = await presets.select(sessionId, fallbackId);
    if (answer.ok !== true && failure === undefined) failure = answer.error?.message ?? t("service.presetSwitchFailed");
  }
  return failure;
};
