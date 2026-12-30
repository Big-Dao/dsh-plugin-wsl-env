/**
 * Compact WSL sandbox-boundary notice mounted inside the shared permission
 * confirmation dialog (`permission.confirmation.content`, keyed exclusively on
 * `"danger-full-access"`). Upstream `auto-review` owns `key: "auto"` at
 * priority 0, and `ui-slots` throws on duplicate `(key, priority)` entries.
 */

import { isWslUnc, service } from "./shared.js";
import { isRemoteWorkspacePlaceholderPath } from "./preset-consent.js";

/**
 * Determine which WSL sandbox notice applies to a permission confirmation.
 * @param {ClientServiceHost} ctx - client root context.
 * @param {ReturnType<import("./session-modes.js").createSessionModes>} modeStore - shared mode store.
 * @param {"session" | "default" | string} target - whether the confirmation switches a live session or the default.
 * @returns {"session-layer-a" | "session-layer-b" | "default-wsl" | null} notice kind, or null when unrelated to WSL.
 */
export function resolvePermissionWslContext(ctx, modeStore, target) {
  const modeData = modeStore?.getSnapshot?.().data;
  if (target === "session") {
    const byId = service(ctx, "sessions")?.list?.getSnapshot?.()?.byId ?? {};
    const entries = Object.entries(byId);
    const active = entries.find(([, summary]) => (summary?.retainedBy?.mainView ?? 0) > 0)
      ?? (entries.length === 1 ? entries[0] : undefined);
    if (active === undefined) return null;
    const [activeId, summary] = active;
    const modeEntry = modeData?.sessions?.find((candidate) => candidate.sessionId === activeId);
    if (modeEntry?.type === "wsl-b" || modeEntry?.type === "legacy-wsl-b") return "session-layer-b";
    if (modeEntry?.type === "wsl-a" || modeEntry?.type === "legacy-wsl-a" || modeEntry?.type === "wsl-on-windows") {
      return "session-layer-a";
    }
    if (isRemoteWorkspacePlaceholderPath(summary?.localPath) || isRemoteWorkspacePlaceholderPath(summary?.cwd)) {
      return "session-layer-b";
    }
    if (isWslUnc(summary?.cwd)) return "session-layer-a";
    return null;
  }
  if (target === "default") {
    const modeWorkspaces = modeData?.workspaces ?? [];
    if (modeWorkspaces.some((ws) => ws.mode === "wsl-a" || ws.mode === "wsl-b" || ws.mode === "mixed")) {
      return "default-wsl";
    }
    const items = service(ctx, "workspaces")?.list?.getSnapshot?.()?.items ?? [];
    if (items.some((item) => isWslUnc(item?.path) || isRemoteWorkspacePlaceholderPath(item?.path))) {
      return "default-wsl";
    }
    return null;
  }
  return null;
}

/**
 * Bind the permission confirmation WSL notice component to the plugin's React API.
 * @param {ReactApi} react - harness React API.
 * @param {{ useTranslate: (ctx: ClientServiceHost) => ClientTranslate }} deps - translation hook.
 */
export function createPermissionNotice(react, { useTranslate }) {
  const h = react.createElement;

  /**
   * Notice rendered between the risk description and acknowledgement checkbox
   * when enabling `danger-full-access` affects a WSL session or profile.
   * @param {{ ctx: ClientServiceHost, modeStore: ReturnType<import("./session-modes.js").createSessionModes>, preset: string, target: "session" | "default", dismiss: () => void }} props - slot owner props plus plugin context.
   * @returns {unknown} the note element, or null when no WSL workspace is affected.
   */
  function PermissionConfirmationNotice({ ctx, modeStore, target }) {
    const t = useTranslate(ctx);
    modeStore.useSnapshot();
    const kind = resolvePermissionWslContext(ctx, modeStore, target);
    if (kind === null) return null;
    const bodyKey = kind === "session-layer-b"
      ? "permConfirm.sessionLayerB"
      : kind === "session-layer-a"
        ? "permConfirm.sessionLayerA"
        : "permConfirm.defaultWsl";
    return h(
      "div",
      {
        role: "note",
        "data-wsl-permission-notice": "",
        style: {
          margin: "8px 0",
          padding: "8px 10px",
          borderRadius: 8,
          border: "1px solid rgba(245, 158, 11, 0.45)",
          background: "rgba(245, 158, 11, 0.1)",
          fontSize: 12.5,
          lineHeight: 1.45,
        },
      },
      h("div", { style: { fontWeight: 600, marginBottom: 2 } }, t("permConfirm.title")),
      h("div", { style: { opacity: 0.92 } }, t(bodyKey)),
    );
  }

  return { PermissionConfirmationNotice };
}
