/** Experimental Remote WSL workspace entry. Visible only when the client
 * injects the exec-host browser service, so ordinary profiles stay clean. */
import { service } from "./shared.js";
import { findExistingRemoteWorkspace, rollbackRemoteWorkspaceWizard } from "./remote-workspace-recovery.js";
/**
 * @param {ReactApi} react - harness React API.
 * @param {{ useTranslate: (ctx: ClientContext) => ClientTranslate, Btn: (props: ClientBtnProps) => unknown }} deps - translate hook and button.
 */
export function createRemoteWorkspaceEntry(react, { useTranslate, Btn }) {
  const h = react.createElement; const { useState, useEffect, useRef } = react;
  /** @param {{ ctx: ClientContext }} props */
  function RemoteWorkspaceEntry({ ctx }) {
    const t = /** @type {(key: string) => string} */ (useTranslate(ctx));
    const alive = useRef(true);
    useEffect(() => {
      alive.current = true;
      return () => { alive.current = false; };
    }, []);
    const [distro, setDistro] = useState("");
    const [installedDistros, setInstalledDistros] = useState(/** @type {string[]} */ ([]));
    const [distroPhase, setDistroPhase] = useState("loading");
    const [distroReload, setDistroReload] = useState(0);
    useEffect(() => {
      let cancelled = false;
      const load = async () => {
        setDistroPhase("loading");
        try {
          const response = await fetch("/api/wsl-env/status");
          const body = /** @type {{ distros?: unknown }} */ (await response.json().catch(() => ({})));
          if (!response.ok || !Array.isArray(body.distros)) throw new Error("installed distro list unavailable");
          const names = body.distros.filter((/** @type {unknown} */ entry) => typeof entry === "string" && entry.length > 0);
          if (cancelled) return;
          setInstalledDistros(names);
          setDistro((previous) => names.includes(previous) ? previous : (names[0] ?? ""));
          setDistroPhase("ready");
        } catch {
          if (!cancelled) { setInstalledDistros([]); setDistro(""); setDistroPhase("error"); }
        }
      };
      void load();
      return () => { cancelled = true; };
    }, [distroReload]);
    const [cwd, setCwd] = useState("");
    const [busy, setBusy] = useState(false);
    const [stage, setStage] = useState(/** @type {string | null} */ (null));
    const [runtime, setRuntime] = useState(/** @type {{ phase?: string, loadedBytes?: number, totalBytes?: number, message?: string } | null} */ (null));
    useEffect(() => {
      if (!busy) return undefined;
      let cancelled = false;
      /** @type {ReturnType<typeof setTimeout> | undefined} */
      let timer;
      const poll = async () => {
        try { const r = await fetch("/api/wsl-env/remote-workspaces/runtime"); const v = /** @type {{ runtime?: Array<{distro?: string, phase?: string, loadedBytes?: number, totalBytes?: number, message?: string}> }} */ (await r.json()); const current = (v.runtime ?? []).find((entry) => entry.distro === (distro.trim() || "default")); if (!cancelled) setRuntime(current ?? null); } catch { /* progress is advisory */ }
        if (!cancelled) timer = setTimeout(() => { void poll(); }, 500);
      };
      void poll();
      return () => { cancelled = true; if (timer !== undefined) clearTimeout(timer); };
    }, [busy, distro]);
    const runtimeError = runtime?.message ?? "";
    const runtimeHintFor = (/** @type {string} */ message) => /ENOSPC|no space|disk full/iu.test(message) ? t("remoteEntry.runtime.hintSpace") : /sha256|checksum|integrity/iu.test(message) ? t("remoteEntry.runtime.hintChecksum") : /fetch failed|ENOTFOUND|ECONNREFUSED|EAI_AGAIN|ETIMEDOUT|timed? ?out|network|socket/iu.test(message) ? t("remoteEntry.runtime.hintNetwork") : "";
    const runtimeHint = runtime?.phase !== "error" ? "" : runtimeHintFor(runtimeError);
    const runtimeLabel = runtime === null ? null : runtime.phase === "downloading" ? `${t("remoteEntry.runtime.downloading")} ${runtime.loadedBytes === undefined ? "" : (runtime.loadedBytes / 1048576).toFixed(1)}${runtime.totalBytes === undefined ? "" : ` / ${(runtime.totalBytes / 1048576).toFixed(1)}`} MB${runtime.totalBytes ? ` (${Math.min(100, Math.floor((runtime.loadedBytes ?? 0) * 100 / runtime.totalBytes))}%)` : ""}` : runtime.phase === "error" ? `${t("remoteEntry.runtime.error")} ${runtimeError}${runtimeHint.length > 0 ? ` — ${runtimeHint}` : ""}` : runtime.phase === "ready" ? t("remoteEntry.runtime.ready") : t(`remoteEntry.runtime.${runtime.phase ?? "checking"}`);
    const [error, setError] = useState(/** @type {string | null} */ (null));
    const [done, setDone] = useState(/** @type {string | null} */ (null));
    const [listingPath, setListingPath] = useState(/** @type {string | null} */ (null));
    const [directories, setDirectories] = useState(/** @type {string[]} */ ([]));
    const [browsing, setBrowsing] = useState(false);
    const browsingRef = useRef(false);
    const browseSeq = useRef(0);
    const host = `wsl-${distro.trim()}`;
    const browse = async (/** @type {string | undefined} */ path) => {
      if (browsing || browsingRef.current) return;
      const seq = ++browseSeq.current;
      browsingRef.current = true;
      setBrowsing(true); setError(null);
      try {
        const response = await fetch("/api/wsl-env/remote-workspaces/browse", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(path === undefined ? { host } : { host, path }) });
        const body = /** @type {{ path?: string, directories?: unknown, error?: string }} */ (await response.json().catch(() => ({})));
        if (!alive.current || seq !== browseSeq.current) return;
        if (!response.ok || typeof body.path !== "string" || !Array.isArray(body.directories)) throw new Error(body.error ?? t("remoteEntry.browseFailed"));
        setListingPath(body.path); setDirectories(body.directories.filter((entry) => typeof entry === "string")); setCwd(body.path);
      } catch (failure) {
        if (!alive.current || seq !== browseSeq.current) return;
        setError(failure instanceof Error ? failure.message : String(failure));
      }
      finally {
        if (alive.current && seq === browseSeq.current) {
          browsingRef.current = false;
          setBrowsing(false);
        }
      }
    };
    const submit = async () => {
      setBusy(true); setError(null); setDone(null); setRuntime(null);
      const workspaces = service(ctx, "workspaces");
      /** @type {string | undefined} */
      let workspaceId;
      let createdWorkspace = false;
      /** @type {string | undefined} */
      let createdSession;
      let preparingRuntime = true;
      try {
        setStage(t("remoteEntry.stage.runtime"));
        const prepare = await fetch("/api/wsl-env/remote-workspaces/prepare", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ host }) });
        const prepared = /** @type {{ error?: string }} */ (await prepare.json().catch(() => ({})));
        if (!prepare.ok) throw new Error(prepared.error ?? t("remoteEntry.failed"));
        preparingRuntime = false;
        setStage(t("remoteEntry.stage.placeholder"));
        const response = await fetch("/api/wsl-env/remote-workspaces", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ host, remoteCwd: cwd.trim() }) });
        const body = /** @type {{ path?: string, remoteCwd?: string, error?: string }} */ (await response.json().catch(() => ({})));
        if (!response.ok || typeof body.path !== "string") throw new Error(body.error ?? t("remoteEntry.failed"));
        const workspacePath = body.path;
        setStage(t("remoteEntry.stage.workspace"));
        if (workspaces === undefined || typeof workspaces.create !== "function") throw new Error(t("remoteEntry.workspacesUnavailable"));
        const existing = findExistingRemoteWorkspace(workspaces.list?.getSnapshot?.(), workspacePath, typeof body.remoteCwd === "string" ? body.remoteCwd : cwd.trim(), host);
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
        const ui = /** @type {ClientServiceMap["uiWorkspace"] | undefined} */ (service(ctx, "uiWorkspace"));
        try { if (typeof ui?.openSession === "function") ui.openSession(createdSession); } catch { /* the session remains available in the workspace list */ }
      } catch (failure) {
        const rolledBack = await rollbackRemoteWorkspaceWizard({ workspaces, createdWorkspace, workspaceId, createdSession });
        const rawMessage = failure instanceof Error ? failure.message : String(failure);
        const hint = preparingRuntime ? runtimeHintFor(rawMessage) : "";
        const message = preparingRuntime ? `${t("remoteEntry.runtime.error")} ${rawMessage}${hint.length > 0 ? ` — ${hint}` : ""}` : rawMessage;
        setError(rolledBack ? `${message} · ${t("remoteEntry.rolledBack")}` : message);
      }
      finally { setBusy(false); setStage(null); }
    };
    const field = { width: "100%", boxSizing: "border-box", padding: "7px 9px", borderRadius: 8, border: "1px solid rgba(128,128,128,.4)", background: "transparent", color: "inherit", fontSize: 13 };
    // Native option rows paint with their own colors; follow the app palette
    // explicitly rather than the popup's system color scheme.
    const optionStyle = { color: "var(--dsw-alias-label-primary, CanvasText)", backgroundColor: "var(--dsw-alias-bg-base, Canvas)" };
    return h("div", { style: { padding: "24px 28px", maxWidth: 620 } },
      h("div", { style: { fontSize: 20, fontWeight: 600 } }, t("remoteEntry.title")),
      h("div", { style: { fontSize: 12.5, opacity: .65, marginTop: 4, marginBottom: 12 } }, t("remoteEntry.subtitle")),
      h("div", { role: "note", style: { fontSize: 12.5, lineHeight: 1.55, marginBottom: 16, padding: "8px 10px", border: "1px solid rgba(128,128,128,.3)", borderRadius: 8, background: "rgba(128,128,128,.08)", whiteSpace: "pre-line" } }, t("remoteEntry.nativeInfo")),
      h("div", { style: { display: "block", marginBottom: 12 } }, t("remoteEntry.distro"),
        distroPhase === "loading"
          ? h("div", { role: "status", style: { ...field, marginTop: 4, opacity: .65 } }, t("remoteEntry.distroLoading"))
          : distroPhase === "error"
            ? h("div", { role: "alert", style: { marginTop: 4, fontSize: 12.5, color: "var(--dsh-danger, #e06c75)" } }, t("remoteEntry.distroFailed"), " ", h(Btn, { label: t("remoteEntry.retry"), onClick: () => setDistroReload((n) => n + 1) }))
            : installedDistros.length === 0
              ? h("div", { role: "status", style: { ...field, marginTop: 4, opacity: .65 } }, t("remoteEntry.distroNone"))
              : h("select", { value: distro, "aria-label": t("remoteEntry.distro"), onChange: (/** @type {{ target: { value: string } }} */ e) => setDistro(e.target.value), style: { ...field, marginTop: 4 } }, installedDistros.map((name) => h("option", { key: name, value: name, style: optionStyle }, name)))),

      h("div", { style: { display: "block", marginBottom: 12 } }, t("remoteEntry.cwd"), h("div", { style: { display: "flex", gap: 8, marginTop: 4 } }, h("input", { value: cwd, "aria-label": t("remoteEntry.cwd"), placeholder: "/home/you/project", onChange: (/** @type {{ target: { value: string } }} */ e) => setCwd(e.target.value), style: { ...field, flex: 1 } }), h(Btn, { label: browsing ? t("remoteEntry.browsing") : t("remoteEntry.browse"), disabled: browsing || distro.trim().length === 0, onClick: () => { void browse(undefined); } }))),
      listingPath === null ? null : h("div", { role: "group", "aria-label": t("remoteEntry.browseTitle"), style: { border: "1px solid rgba(128,128,128,.35)", borderRadius: 8, padding: 10, marginBottom: 12 } },
        h("div", { style: { fontFamily: "monospace", fontSize: 12, marginBottom: 8, wordBreak: "break-all" } }, listingPath),
        h("div", { style: { display: "flex", flexDirection: "column", gap: 4, maxHeight: 220, overflowY: "auto" } },
          h("button", { type: "button", disabled: browsing, onClick: () => { if (browsing) return; const parent = listingPath.replace(/\/[^/]+\/?$/u, "") || "/"; void browse(parent); }, style: { textAlign: "left", padding: "4px 6px", background: "transparent", color: "inherit", border: "none", cursor: browsing ? "default" : "pointer" } }, `↩ ${t("remoteEntry.parent")}`),
          directories.map((name) => h("button", { key: name, type: "button", disabled: browsing, onClick: () => { if (browsing) return; void browse(`${listingPath.replace(/\/$/u, "")}/${name}`); }, style: { textAlign: "left", padding: "4px 6px", background: "transparent", color: "inherit", border: "none", cursor: browsing ? "default" : "pointer" } }, `📁 ${name}`))),
      ),
      h("div", { style: { fontSize: 12, opacity: .65, marginBottom: 14 } }, t("remoteEntry.keepFiles")),
      busy && stage !== null ? h("div", { role: "status", "aria-live": "polite", style: { marginBottom: 10, fontSize: 12.5, opacity: .8 } }, stage) : null,
      busy && runtimeLabel !== null ? h("div", { role: "status", "aria-live": "polite", style: { marginBottom: 10, fontSize: 12.5, opacity: .8 } }, runtimeLabel) : null,
      error === null ? null : h("div", { role: "alert", style: { color: "var(--dsh-danger, #e06c75)", marginBottom: 12, fontSize: 12.5 } }, error),
      done === null ? null : h("div", { style: { color: "var(--dsh-success, #98c379)", marginBottom: 12, fontSize: 12.5 } }, done),
      h(Btn, { label: busy ? t("remoteEntry.busy") : t("remoteEntry.create"), primary: true, disabled: busy || cwd.trim().length === 0 || distro.trim().length === 0, onClick: () => { void submit(); } }),
      h("div", { style: { fontSize: 11.5, opacity: .5, marginTop: 14 } }, t("remoteEntry.betaNote")),
    );
  }
  return { RemoteWorkspaceEntry };
}
