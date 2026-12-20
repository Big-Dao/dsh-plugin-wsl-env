/** Experimental Remote WSL workspace entry. Visible only when the client
 * injects the exec-host browser service, so ordinary profiles stay clean. */
import { service } from "./shared.js";
/**
 * @param {ReactApi} react - harness React API.
 * @param {{ useTranslate: (ctx: ClientContext) => ClientTranslate, Btn: (props: ClientBtnProps) => unknown }} deps - translate hook and button.
 */
export function createRemoteWorkspaceEntry(react, { useTranslate, Btn }) {
  const h = react.createElement; const { useState } = react;
  /** @param {{ ctx: ClientContext }} props */
  function RemoteWorkspaceEntry({ ctx }) {
    const t = /** @type {(key: string) => string} */ (useTranslate(ctx));
    const [distro, setDistro] = useState("ubuntu");
    const [cwd, setCwd] = useState("");
    const [busy, setBusy] = useState(false);
    const [stage, setStage] = useState(/** @type {string | null} */ (null));
    const [error, setError] = useState(/** @type {string | null} */ (null));
    const [done, setDone] = useState(/** @type {string | null} */ (null));
    const [listingPath, setListingPath] = useState(/** @type {string | null} */ (null));
    const [directories, setDirectories] = useState(/** @type {string[]} */ ([]));
    const [browsing, setBrowsing] = useState(false);
    const host = `wsl-${distro.trim()}`;
    const browse = async (/** @type {string | undefined} */ path) => {
      setBrowsing(true); setError(null);
      try {
        const response = await fetch("/api/wsl-env/remote-workspaces/browse", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(path === undefined ? { host } : { host, path }) });
        const body = /** @type {{ path?: string, directories?: unknown, error?: string }} */ (await response.json().catch(() => ({})));
        if (!response.ok || typeof body.path !== "string" || !Array.isArray(body.directories)) throw new Error(body.error ?? t("remoteEntry.browseFailed"));
        setListingPath(body.path); setDirectories(body.directories.filter((entry) => typeof entry === "string")); setCwd(body.path);
      } catch (failure) { setError(failure instanceof Error ? failure.message : String(failure)); }
      finally { setBrowsing(false); }
    };
    const submit = async () => {
      setBusy(true); setError(null); setDone(null);
      const workspaces = service(ctx, "workspaces");
      /** @type {string | undefined} */
      let workspaceId;
      let createdWorkspace = false;
      /** @type {string | undefined} */
      let createdSession;
      try {
        setStage(t("remoteEntry.stage.placeholder"));
        const response = await fetch("/api/wsl-env/remote-workspaces", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ host, remoteCwd: cwd.trim() }) });
        const body = /** @type {{ path?: string, error?: string }} */ (await response.json().catch(() => ({})));
        if (!response.ok || typeof body.path !== "string") throw new Error(body.error ?? t("remoteEntry.failed"));
        const workspacePath = body.path;
        setStage(t("remoteEntry.stage.workspace"));
        if (workspaces === undefined || typeof workspaces.create !== "function") throw new Error(t("remoteEntry.workspacesUnavailable"));
        const normalize = (/** @type {string} */ p) => p.replace(/[\\/]+$/u, "").toLowerCase();
        const existing = (workspaces.list?.getSnapshot?.().items ?? []).find((item) => normalize(item.path) === normalize(workspacePath));
        if (existing !== undefined) workspaceId = existing.workspaceId;
        else { const workspace = await workspaces.create({ path: workspacePath }); workspaceId = workspace.workspaceId; createdWorkspace = true; }
        setStage(t("remoteEntry.stage.session"));
        const sessions = service(ctx, "sessions");
        if (sessions === undefined || typeof sessions.create !== "function") throw new Error(t("remoteEntry.sessionsUnavailable"));
        createdSession = await sessions.create({ workspaceId, agentPreset: "wsl-exec-host" });
        setStage(t("remoteEntry.stage.binding"));
        const bind = await fetch("/api/wsl-env/remote-workspaces/bind", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ sessionId: createdSession, host, remoteCwd: cwd.trim() }) });
        const bound = /** @type {{ error?: string }} */ (await bind.json().catch(() => ({})));
        if (!bind.ok) throw new Error(bound.error ?? t("remoteEntry.failed"));
        setDone(`${t("remoteEntry.done")} ${cwd.trim()}`);
      } catch (failure) {
        let rolledBack = false;
        try {
          if (workspaces !== undefined) {
            if (createdWorkspace && workspaceId !== undefined && typeof workspaces.delete === "function") { rolledBack = Boolean(await workspaces.delete(workspaceId)); }
            else if (!createdWorkspace && createdSession !== undefined && typeof workspaces.archiveSession === "function") { await workspaces.archiveSession(createdSession); rolledBack = true; }
          }
        } catch { rolledBack = false; }
        const message = failure instanceof Error ? failure.message : String(failure);
        setError(rolledBack ? `${message} · ${t("remoteEntry.rolledBack")}` : message);
      }
      finally { setBusy(false); setStage(null); }
    };
    const field = { width: "100%", boxSizing: "border-box", padding: "7px 9px", borderRadius: 8, border: "1px solid rgba(128,128,128,.4)", background: "transparent", color: "inherit", fontSize: 13 };
    return h("div", { style: { padding: "24px 28px", maxWidth: 620 } },
      h("div", { style: { fontSize: 20, fontWeight: 600 } }, t("remoteEntry.title")),
      h("div", { style: { fontSize: 12.5, opacity: .65, marginTop: 4, marginBottom: 18 } }, t("remoteEntry.subtitle")),
      h("label", { style: { display: "block", marginBottom: 12 } }, t("remoteEntry.distro"), h("input", { value: distro, onChange: (/** @type {{ target: { value: string } }} */ e) => setDistro(e.target.value), style: { ...field, marginTop: 4 } })),
      h("label", { style: { display: "block", marginBottom: 12 } }, t("remoteEntry.cwd"), h("div", { style: { display: "flex", gap: 8, marginTop: 4 } }, h("input", { value: cwd, placeholder: "/home/you/project", onChange: (/** @type {{ target: { value: string } }} */ e) => setCwd(e.target.value), style: { ...field, flex: 1 } }), h(Btn, { label: browsing ? t("remoteEntry.browsing") : t("remoteEntry.browse"), disabled: browsing || distro.trim().length === 0, onClick: () => { void browse(undefined); } }))),
      listingPath === null ? null : h("div", { role: "group", "aria-label": t("remoteEntry.browseTitle"), style: { border: "1px solid rgba(128,128,128,.35)", borderRadius: 8, padding: 10, marginBottom: 12 } },
        h("div", { style: { fontFamily: "monospace", fontSize: 12, marginBottom: 8, wordBreak: "break-all" } }, listingPath),
        h("div", { style: { display: "flex", flexDirection: "column", gap: 4, maxHeight: 220, overflowY: "auto" } },
          h("button", { type: "button", onClick: () => { const parent = listingPath.replace(/\/[^/]+\/?$/u, "") || "/"; void browse(parent); }, style: { textAlign: "left", padding: "4px 6px", background: "transparent", color: "inherit", border: "none", cursor: "pointer" } }, `↩ ${t("remoteEntry.parent")}`),
          directories.map((name) => h("button", { key: name, type: "button", onClick: () => { void browse(`${listingPath.replace(/\/$/u, "")}/${name}`); }, style: { textAlign: "left", padding: "4px 6px", background: "transparent", color: "inherit", border: "none", cursor: "pointer" } }, `📁 ${name}`))),
      ),
      h("div", { style: { fontSize: 12, opacity: .65, marginBottom: 14 } }, t("remoteEntry.keepFiles")),
      busy && stage !== null ? h("div", { role: "status", "aria-live": "polite", style: { marginBottom: 10, fontSize: 12.5, opacity: .8 } }, stage) : null,
      error === null ? null : h("div", { role: "alert", style: { color: "var(--dsh-danger, #e06c75)", marginBottom: 12, fontSize: 12.5 } }, error),
      done === null ? null : h("div", { style: { color: "var(--dsh-success, #98c379)", marginBottom: 12, fontSize: 12.5 } }, done),
      h(Btn, { label: busy ? t("remoteEntry.busy") : t("remoteEntry.create"), primary: true, disabled: busy || cwd.trim().length === 0 || distro.trim().length === 0, onClick: () => { void submit(); } }),
      h("div", { style: { fontSize: 11.5, opacity: .5, marginTop: 14 } }, t("remoteEntry.betaNote")),
    );
  }
  return { RemoteWorkspaceEntry };
}
