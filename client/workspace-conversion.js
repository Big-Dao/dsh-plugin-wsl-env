/**
 * Transparent Layer A → B conversion for workspaces added through the shipped
 * workspace flow: a WSL UNC directory is created as a Layer B placeholder when
 * the Host row runs in B mode and the official exec-host service is present.
 */

import { MIGRATIONS_PATH, REMOTE_WORKSPACE_ENTRY_PATH, service, wslUncToHost } from "./shared.js";
import { rawService, replaceMethod } from "./preset-consent.js";

/**
 * Read the host migration status once per add-workspace request. The route is
 * the kill-switch source (`defaultMode`). An explicit unavailable bundle is
 * honored even on a non-2xx answer (the route's 404 carries
 * `officialBundleAvailable: false`); a network failure, non-JSON body, or a
 * body without that field keeps the default B behavior.
 * @param {ClientServiceHost} ctx - client root context.
 * @returns {Promise<{ defaultMode?: string, officialBundleAvailable?: boolean } | undefined>} status.
 */
const migrationStatus = async (ctx) => {
  try {
    const response = await fetch(MIGRATIONS_PATH);
    const body = /** @type {unknown} */ (await response.json().catch(() => undefined));
    if (body === null || typeof body !== "object") return undefined;
    const status = /** @type {{ ok?: unknown, officialBundleAvailable?: unknown }} */ (body);
    // Non-2xx answers still name an unavailable official bundle; honor that
    // explicit field so the add flow stays on Layer A. A 2xx answer is trusted
    // only when it reports ok.
    if (status.officialBundleAvailable === false || (response.ok && status.ok === true)) {
      return /** @type {{ defaultMode?: string, officialBundleAvailable?: boolean }} */ (body);
    }
    return undefined;
  } catch {
    return undefined;
  }
};

/**
 * Wrap `workspaces.create` so the existing Add workspace flow transparently
 * turns a WSL UNC directory into a Layer B placeholder workspace.
 * @param {ClientServiceHost} ctx - client root context.
 * @returns {() => void} disposer.
 */
export function installWorkspaceConversion(ctx) {
  const workspaces = rawService(service(ctx, "workspaces"));
  if (workspaces === undefined || workspaces === null || typeof workspaces !== "object") return () => {};
  if (typeof Reflect.get(workspaces, "create") !== "function") return () => {};
  const original = Reflect.get(workspaces, "create");
  /**
   * @param {unknown} input
   * @returns {Promise<unknown>}
   */
  const wrapped = async (input) => {
    if (input === null || typeof input !== "object" || typeof Reflect.get(input, "path") !== "string") {
      return original.call(workspaces, input);
    }
    const path = Reflect.get(input, "path");
    if (typeof path !== "string" || !wslUncToHost(path)) return original.call(workspaces, input);
    const status = await migrationStatus(ctx);
    if (status !== undefined && (status.defaultMode === "a" || status.officialBundleAvailable !== true)) {
      return original.call(workspaces, input);
    }
    const target = wslUncToHost(path);
    if (target === undefined) return original.call(workspaces, input);
    const response = await fetch(REMOTE_WORKSPACE_ENTRY_PATH, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(target),
    });
    const body = /** @type {{ path?: unknown, error?: unknown } | null} */ (await response.json().catch(() => ({})));
    if (!response.ok || body === null || typeof body !== "object" || typeof body.path !== "string") {
      throw new Error(typeof body?.error === "string" ? body.error : `could not create a Layer B workspace for ${path}`);
    }
    return original.call(workspaces, { ...input, path: body.path });
  };
  return replaceMethod(workspaces, "create", wrapped) ?? (() => {});
}
