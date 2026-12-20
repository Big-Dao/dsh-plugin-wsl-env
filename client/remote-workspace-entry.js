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
    const [error, setError] = useState(/** @type {string | null} */ (null));
    const [done, setDone] = useState(/** @type {string | null} */ (null));
    const submit = async () => {
      setBusy(true); setError(null); setDone(null);
      try {
        const host = `wsl-${distro.trim()}`;
        const response = await fetch("/api/wsl-env/remote-workspaces", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ host, remoteCwd: cwd.trim() }) });
        const body = /** @type {{ path?: string, error?: string }} */ (await response.json().catch(() => ({})));
        if (!response.ok || typeof body.path !== "string") throw new Error(body.error ?? t("remoteEntry.failed"));
        const workspaces = service(ctx, "workspaces");
        if (workspaces === undefined || typeof workspaces.create !== "function") throw new Error(t("remoteEntry.workspacesUnavailable"));
        const workspace = await workspaces.create({ path: body.path });
        const sessions = service(ctx, "sessions");
        if (sessions === undefined || typeof sessions.create !== "function") throw new Error(t("remoteEntry.sessionsUnavailable"));
        const sessionId = await sessions.create({ workspaceId: workspace.workspaceId, agentPreset: "wsl-exec-host" });
        const bind = await fetch("/api/wsl-env/remote-workspaces/bind", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ sessionId, host, remoteCwd: cwd.trim() }) });
        const bound = /** @type {{ error?: string }} */ (await bind.json().catch(() => ({})));
        if (!bind.ok) throw new Error(bound.error ?? t("remoteEntry.failed"));
        setDone(t("remoteEntry.done"));
      } catch (failure) { setError(failure instanceof Error ? failure.message : String(failure)); }
      finally { setBusy(false); }
    };
    const field = { width: "100%", boxSizing: "border-box", padding: "7px 9px", borderRadius: 8, border: "1px solid rgba(128,128,128,.4)", background: "transparent", color: "inherit", fontSize: 13 };
    return h("div", { style: { padding: "24px 28px", maxWidth: 620 } },
      h("div", { style: { fontSize: 20, fontWeight: 600 } }, t("remoteEntry.title")),
      h("div", { style: { fontSize: 12.5, opacity: .65, marginTop: 4, marginBottom: 18 } }, t("remoteEntry.subtitle")),
      h("label", { style: { display: "block", marginBottom: 12 } }, t("remoteEntry.distro"), h("input", { value: distro, onChange: (/** @type {{ target: { value: string } }} */ e) => setDistro(e.target.value), style: { ...field, marginTop: 4 } })),
      h("label", { style: { display: "block", marginBottom: 12 } }, t("remoteEntry.cwd"), h("input", { value: cwd, placeholder: "/home/you/project", onChange: (/** @type {{ target: { value: string } }} */ e) => setCwd(e.target.value), style: { ...field, marginTop: 4 } })),
      h("div", { style: { fontSize: 12, opacity: .65, marginBottom: 14 } }, t("remoteEntry.keepFiles")),
      error === null ? null : h("div", { style: { color: "var(--dsh-danger, #e06c75)", marginBottom: 12, fontSize: 12.5 } }, error),
      done === null ? null : h("div", { style: { color: "var(--dsh-success, #98c379)", marginBottom: 12, fontSize: 12.5 } }, done),
      h(Btn, { label: busy ? t("remoteEntry.busy") : t("remoteEntry.create"), primary: true, disabled: busy || cwd.trim().length === 0 || distro.trim().length === 0, onClick: () => { void submit(); } }),
      h("div", { style: { fontSize: 11.5, opacity: .5, marginTop: 14 } }, t("remoteEntry.betaNote")),
    );
  }
  return { RemoteWorkspaceEntry };
}
