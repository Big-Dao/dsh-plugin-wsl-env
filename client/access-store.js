/**
 * Persistent `remote.settings` reader/writer for the `auto-preset`
 * `windowsWorkspaces` list and blank-session preset switcher.
 */

import { WINDOWS_FIELD, WSL_WINDOWS_FIELD, accessViewOf, service } from "./shared.js";
import { makeT } from "./i18n.js";

// ── Access-mode records ────────────────────────────────────────────────
// The choice lives in the auto-preset row so the host can honor it without
// a plugin-specific client Remote (the Client Remote assembly fixes its
// namespaces at build time). Settings reads/writes go through the shipped
// namespace.

/**
 * Read the current Windows-access paths and the target preset.
 * @param {ClientServiceHost} ctx - client root context.
 * @returns {Promise<ClientAccessRead>} `{ ok: true, paths, preset }`, or the reason the record is unavailable.
 */
export const readAccess = async (ctx) => {
  const t = makeT(ctx);
  const settings = service(ctx, "remote.settings");
  if (settings === undefined) return { ok: false, message: t("service.settingsUnavailable") };
  const describe = await settings.describe();
  const view = accessViewOf(describe);
  if (view === undefined) return { ok: false, message: t("service.autoPresetUnwritable") };
  return { ok: true, paths: view.paths, wslWindows: view.wslWindows, preset: view.preset };
};

/**
 * Persist a complete Windows-access list.
 * @param {ClientServiceHost} ctx - client root context.
 * @param {string[]} paths - the new list.
 * @returns {Promise<string | undefined>} `undefined` on success, or the failure message.
 */
export const writeAccess = async (ctx, paths) => {
  const t = makeT(ctx);
  const settings = service(ctx, "remote.settings");
  if (settings === undefined) return t("service.settingsUnavailable");
  const describe = await settings.describe();
  const view = accessViewOf(describe);
  if (view === undefined) return t("service.autoPresetUnwritable");
  const patch = { [WINDOWS_FIELD]: paths };
  const answer = await settings.update(view.entry.ns, patch, view.entry.revision);
  if (answer.ok !== true) return answer.error?.message ?? t("service.settingsWriteRefused");
  return undefined;
};

/**
 * Persist the complete list of native Windows directories for which the
 * operator explicitly approved WSL mode.
 * @param {ClientServiceHost} ctx - client root context.
 * @param {string[]} paths - the approved directories.
 * @returns {Promise<string | undefined>} undefined on success, or the failure message.
 */
export const writeWslConsent = async (ctx, paths) => {
  const t = makeT(ctx);
  const settings = service(ctx, "remote.settings");
  if (settings === undefined) return t("service.settingsUnavailable");
  const describe = await settings.describe();
  const view = accessViewOf(describe);
  if (view === undefined) return t("service.autoPresetUnwritable");
  const answer = await settings.update(view.entry.ns, { [WSL_WINDOWS_FIELD]: paths }, view.entry.revision);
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
  const presets = service(ctx, "remote.agentPresets");
  const sessions = service(ctx, "sessions");
  const workspaces = service(ctx, "workspaces");
  if (presets === undefined || sessions === undefined || workspaces === undefined) return t("service.sessionsUnavailable");
  const roster = await presets.list();
  if (roster.ok !== true) return roster.error?.message ?? t("service.presetListFailed");
  const entries = Array.isArray(roster.value?.presets) ? roster.value.presets : [];
  const fallback = entries.find((entry) => entry && entry.isDefault === true);
  if (fallback === undefined || typeof fallback.id !== "string") return t("service.hostDefaultMissing");
  const workspace = workspaces.list.getSnapshot().items.find((item) => item.workspaceId === workspaceId);
  if (workspace === undefined) return undefined;
  /** @type {string | undefined} */
  let failure;
  for (const sessionId of workspace.sessionIds) {
    const summary = sessions.list.getSnapshot().byId[sessionId];
    // A blank session still accepts a preset; one that started a turn keeps
    // the history it was produced under, and the host refuses the switch.
    if (summary === undefined || summary.blank !== true) continue;
    const answer = await presets.select(sessionId, fallback.id);
    if (answer.ok !== true && failure === undefined) failure = answer.error?.message ?? t("service.presetSwitchFailed");
  }
  return failure;
};
