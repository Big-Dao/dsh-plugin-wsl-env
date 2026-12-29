/**
 * The `wsl-env` standalone Settings page: plugin version/update card, per-distro
 * diagnostic checks/repairs, and Windows-access workspace management.
 */

import {
  IN_FLIGHT,
  checkedLabel,
  messageOf,
  migrationRequest,
  pluginRequest,
  statusRequest,
} from "./shared.js";
import { readAccess } from "./access-store.js";
import { inspectDirectoryFlowHealth } from "./directory-flow.js";
import {
  countSessionTypes,
  migrationStateText,
  sessionTypeText,
  workspaceModeText,
  workspaceTagsText,
} from "./mode-ui.js";
import { renderMigrationCard } from "./migration-card.js";
import { createPolicyCard } from "./policy-card.js";
import { styles } from "./ui.js";

/**
 * The migration status card's state: the route answer plus loading/busy flags.
 * @typedef {import("./migration-card.js").MigrationState} MigrationState
 */

/**
 * Migration states worth showing inside the panel overview rows.
 * @param {string | undefined} state - the workspace migration state.
 * @returns {boolean} true when the state is actionable or historical.
 */
const isVisibleMigrationState = (state) => state !== undefined && state !== "not-needed" && state !== "not-applicable";

/** Official Electron release base used when the Host omits `electronSource`. */
const DEFAULT_ELECTRON_SOURCE = "https://github.com/electron/electron/releases/download";

/** Example mirror config line copied by the Electron failure hint. */
const MIRROR_CONFIG_LINE = "electronSource: https://npmmirror.com/mirrors/electron";

/**
 * Narrow `remoteWorkspaces.runtime` snapshots into renderable rows.
 * @param {unknown} value - raw `runtime` field.
 * @returns {Array<{ distro: string, phase: string, loadedBytes?: number, message?: string }>} renderable rows.
 */
const runtimeRowsOf = (value) => {
  if (!Array.isArray(value)) return [];
  /** @type {Array<{ distro: string, phase: string, loadedBytes?: number, message?: string }>} */
  const rows = [];
  for (const entry of value) {
    if (entry === null || typeof entry !== "object") continue;
    const record = /** @type {Record<string, unknown>} */ (entry);
    rows.push({
      distro: typeof record.distro === "string" ? record.distro : String(record.distro ?? "default"),
      phase: typeof record.phase === "string" ? record.phase : "unknown",
      ...(typeof record.loadedBytes === "number" && Number.isFinite(record.loadedBytes) ? { loadedBytes: record.loadedBytes } : {}),
      ...(typeof record.message === "string" && record.message.length > 0 ? { message: record.message } : {}),
    });
  }
  return rows;
};

/**
 * One compact runtime summary label (`distro phase`, plus MB while downloading).
 * @param {{ distro: string, phase: string, loadedBytes?: number }} row - row.
 * @returns {string} summary label.
 */
const runtimeSummaryText = (row) => row.phase === "downloading" && row.loadedBytes !== undefined
  ? `${row.distro} ${row.phase} (${Math.round(row.loadedBytes / 1048576)} MB)`
  : `${row.distro} ${row.phase}`;

/**
 * Render the Electron runtime summary plus a failure card per failed distro:
 * error detail, one-click retry button, current source and mirror hint with a
 * copyable `electronSource` config line (still SHA-256-verified on the Host).
 * @param {ReactApi["createElement"]} h - createElement.
 * @param {ClientTranslate} t - translate function.
 * @param {Pick<ReturnType<typeof import("./ui.js").createUi>, "Btn" | "CopyBtn">} buttons - button primitives.
 * @param {{ runtime?: unknown, electronSource?: string } | null} health - runtime health slice.
 * @param {Record<string, boolean>} retryBusy - per-distro in-flight retry flags.
 * @param {(distro: string) => void} onRetry - retry handler.
 * @returns {unknown} runtime health block element.
 */
const renderRuntimeHealthBlock = (h, t, { Btn, CopyBtn }, health, retryBusy, onRetry) => {
  const rows = runtimeRowsOf(health?.runtime);
  const source = typeof health?.electronSource === "string" && health.electronSource.trim().length > 0
    ? health.electronSource
    : DEFAULT_ELECTRON_SOURCE;
  const summary = rows.length > 0 ? rows.map(runtimeSummaryText).join(", ") : t("remoteHealth.none");
  return h(
    "div",
    null,
    h("div", null, `${t("remoteHealth.runtime")}: ${summary}`),
    rows.filter((row) => row.phase === "error").map((row) => {
      const busy = retryBusy[row.distro] === true;
      return h(
        "div",
        { key: `runtime-error-${row.distro}`, role: "alert", style: { ...styles.migrationAlert, marginTop: 6 } },
        h("div", { style: { fontWeight: 600, marginBottom: 4 } }, t("remoteHealth.failedTitle", { distro: row.distro })),
        row.message !== undefined ? h("div", { style: { marginBottom: 6, wordBreak: "break-word" } }, row.message) : null,
        h(
          "div",
          { style: { display: "flex", gap: 8, alignItems: "center", flexWrap: "wrap" } },
          h(Btn, {
            label: busy ? t("remoteHealth.retrying") : t("remoteHealth.retry"),
            small: true,
            primary: true,
            disabled: busy,
            onClick: () => { onRetry(row.distro); },
          }),
          h("span", { style: { wordBreak: "break-all" } }, t("remoteHealth.sourceLabel", { source })),
        ),
        h(
          "div",
          { role: "note", style: { ...styles.policyWarnBox, marginTop: 6 } },
          h("div", null, t("remoteHealth.mirrorHint", { source })),
          h("div", { style: { marginTop: 4 } }, t("remoteHealth.mirrorExampleLabel")),
          h(
            "div",
            { style: { display: "flex", gap: 6, alignItems: "center", flexWrap: "wrap", marginTop: 2 } },
            h("code", { style: { wordBreak: "break-all" } }, MIRROR_CONFIG_LINE),
            h(CopyBtn, { text: MIRROR_CONFIG_LINE, t }),
          ),
        ),
      );
    }),
  );
};

/**
 * Whether the panel should display the legacy WSL workspace upgrade card.
 * Fresh users with no legacy workspaces, no migration journal entries, and an
 * available Execution Host bundle never see migration chrome.
 * @param {MigrationState} migration - the migration route state.
 * @param {ClientModeSnapshot | null} modeData - the shared session-modes snapshot.
 * @returns {boolean} true when upgrade controls or errors matter to the user.
 */
function shouldShowMigrationCard(migration, modeData) {
  if (migration.phase === "error") return true;
  if (migration.data !== null && migration.data.ok !== true) return true;
  if (Object.keys(migration.data?.journal?.entries ?? {}).length > 0) return true;
  if (modeData !== null) {
    const hasLegacyWorkspace = modeData.workspaces.some((workspace) => (
      workspace.mode === "wsl-a"
      || workspace.mode === "mixed"
      || workspace.migration.state === "failed"
      || workspace.migration.state === "pending"
      || workspace.migration.state === "skipped"
      || workspace.migration.state === "rolledBack"
      || workspace.tags.includes("bundle-unavailable")
    ));
    if (hasLegacyWorkspace) return true;
    const hasLegacySession = modeData.sessions.some((session) => (
      session.type === "wsl-a"
      || session.type === "legacy-wsl-a"
      || session.type === "legacy-wsl-b"
      || session.type === "invalid"
      || session.mismatch === true
      || session.repair?.needed === true
    ));
    if (hasLegacySession) return true;
    if (migration.data?.officialBundleAvailable === false) {
      const hasWsl = modeData.workspaces.some((workspace) => workspace.mode !== "windows")
        || modeData.sessions.some((session) => session.type !== "windows");
      if (hasWsl) return true;
    }
  } else if (migration.data?.officialBundleAvailable === false && migration.data?.journal !== null) {
    return true;
  }
  return false;
}

/**
 * Bind `WslPanel` to the factory's React runtime and UI primitives.
 * @param {ReactApi} react - the harness React API from `require("react")`.
 * @param {ReturnType<typeof import("./ui.js").createUi>} ui - presentation components.
 * @param {{ useTranslate: (ctx: ClientServiceHost) => ClientTranslate }} deps - translation hook.
 */
export function createWslPanel(react, ui, { useTranslate }) {
  const h = react.createElement;
  const { useState, useEffect, useRef } = react;
  const PolicyCard = createPolicyCard(react, ui);
  const {
    Pill,
    Btn,
    CopyBtn,
    Card,
    CheckPill,
    IssueList,
    RepairList,
    CheckDetails,
    ResultSummary,
  } = ui;

  /**
   * The WSL environment page: the installed distros, their quick verdicts, and
   * the directories recorded for Windows access.
   * @param {ClientPanelProps & { modeStore: ClientModeStore }} props - the client root context and the shared mode store.
   * @returns {unknown} the page element.
   */
  function WslPanel({ ctx, modeStore }) {
    const t = useTranslate(ctx);
    const [phase, setPhase] = useState("loading");
    const [distros, setDistros] = useState(/** @type {string[]} */ ([]));
    const [internalDistros, setInternalDistros] = useState(/** @type {string[]} */ ([]));
    const [checks, setChecks] = useState(/** @type {ClientCheckTable} */ ({}));
    const [confirmAction, setConfirmAction] = useState(/** @type {{ distro: string, kind: "install" | "system", items?: string[] } | null} */ (null));
    const [notice, setNotice] = useState(/** @type {ClientNotice | null} */ (null));
    const [accessPaths, setAccessPaths] = useState(/** @type {string[] | null} */ (null));
    const [plugin, setPlugin] = useState(/** @type {ClientPluginState} */ ({ phase: "loading" }));
    const [migration, setMigration] = useState(/** @type {MigrationState} */ ({ phase: "loading", data: null, busy: false }));
    const [migrationExpanded, setMigrationExpanded] = useState(false);
    const [remoteHealth, setRemoteHealth] = useState(/** @type {{ hosts?: unknown, runtime?: unknown, electronSource?: string, fileBridge?: unknown, toolBridge?: unknown, workspaceChanges?: unknown } | null} */ (null));
    const [runtimeRetry, setRuntimeRetry] = useState(/** @type {Record<string, boolean>} */ ({}));
    const alive = useRef(true);
    const requestSeq = useRef(/** @type {Map<string, number>} */ (new Map()));
    const listEpoch = useRef(0);
    const listSeq = useRef(0);
    const checksRef = useRef(checks);
    checksRef.current = checks;

    useEffect(() => {
      alive.current = true;
      return () => { alive.current = false; };
    }, []);
    const modeSnapshot = modeStore.useSnapshot();

    /** @param {string} distro */
    const nextSeq = (distro) => {
      const next = (requestSeq.current.get(distro) ?? 0) + 1;
      requestSeq.current.set(distro, next);
      return next;
    };
    /** @param {string} distro @param {number} seq */
    const isCurrentSeq = (distro, seq) => requestSeq.current.get(distro) === seq;
    /** @param {string} distro */
    const isBusyDistro = (distro) => {
      const state = checksRef.current[distro];
      return state !== undefined && IN_FLIGHT.has(state.phase);
    };

    /** Re-read the Windows-access record (best effort; the panel still works without it). */
    const loadAccessPaths = async () => {
      try {
        const current = await readAccess(ctx);
        if (!alive.current) return;
        setAccessPaths(current.ok === true ? current.paths : []);
      } catch {
        if (alive.current) setAccessPaths([]);
      }
    };

    /**
     * Retry one distro's daemon runtime preparation via `wslEnvironmentRuntime`
     * (`POST ?action=runtime-retry`). Updates health snapshots with the Host's
     * post-preparation state and surfaces success or the failure reason.
     * @param {string} distro - target distro name.
     */
    const retryElectronRuntime = async (distro) => {
      setRuntimeRetry((previous) => ({ ...previous, [distro]: true }));
      try {
        const answer = await statusRequest(`?action=runtime-retry&distro=${encodeURIComponent(distro)}`, "POST", t);
        if (!alive.current) return;
        if (answer.remoteWorkspaces !== undefined && answer.remoteWorkspaces !== null) {
          setRemoteHealth(answer.remoteWorkspaces);
        }
        if (answer.ok === true) {
          setNotice({ kind: "ok", text: t("remoteHealth.retryOk", { distro }) });
        } else {
          const detail = typeof answer.error === "string" && answer.error.length > 0 ? answer.error : t("remoteHealth.unknownError");
          setNotice({ kind: "error", text: t("remoteHealth.retryFailed", { distro, detail }) });
        }
      } catch (error) {
        if (!alive.current) return;
        setNotice({ kind: "error", text: t("remoteHealth.retryFailed", { distro, detail: messageOf(error) }) });
      } finally {
        if (alive.current) {
          setRuntimeRetry((previous) => {
            const next = { ...previous };
            delete next[distro];
            return next;
          });
        }
      }
    };

    /**
     * Read the plugin version route. The first load and any load after the
     * host's cache TTL ask the host's plugin-manager for a fresh answer; a
     * click forces one. The installed version stays visible while a later
     * check fails, so the card never turns into a bare error.
     * @param {boolean} [refresh] - whether to bypass the host's version cache.
     */
    const loadPlugin = async (refresh = false) => {
      setPlugin((previous) => ({
        ...previous,
        phase: previous.phase === "ready" || previous.phase === "error" ? "refreshing" : "loading",
      }));
      try {
        const answer = await pluginRequest(refresh ? "?refresh=1" : "", "GET", t);
        if (!alive.current) return;
        setPlugin({ phase: "ready", ...answer });
      } catch (error) {
        if (!alive.current) return;
        setPlugin((previous) => ({ ...previous, phase: "error", error: messageOf(error) }));
      }
    };

    /**
     * Read the workspace migration status. An unavailable route leaves the
     * card with its fallback text; the rest of the panel keeps working.
     */
    const loadMigration = async () => {
      try {
        const answer = await migrationRequest("", "GET", t);
        if (alive.current) setMigration({ phase: "ready", data: answer, busy: false });
      } catch (error) {
        if (alive.current) setMigration({ phase: "error", data: null, busy: false, error: messageOf(error) });
      }
    };

    /**
     * Run one retry or rollback and reload the status. A failed request
     * surfaces an error notice and clears the busy flag, so the button never
     * goes silent.
     * @param {"retry" | "rollback"} action - the action to run.
     * @param {string} workspaceId - the workspace entry to retry or roll back.
     */
    const actMigration = async (action, workspaceId) => {
      setNotice(null);
      setMigration((previous) => ({ ...previous, busy: true }));
      try {
        const answer = action === "retry"
          ? await migrationRequest("/retry", "POST", t, { workspaceIds: [workspaceId] })
          : await migrationRequest("/rollback", "POST", t, { workspaceId });
        if (!alive.current) return;
        if (answer?.ok !== true) {
          const reason = typeof answer?.error === "string" && answer.error.length > 0
            ? answer.error
            : t("migration.unavailable");
          setNotice({ kind: "error", text: reason });
          return;
        }
        await loadMigration();
      } catch (error) {
        if (alive.current) setNotice({ kind: "error", text: messageOf(error) || t("migration.unavailable") });
      } finally {
        if (alive.current) setMigration((previous) => ({ ...previous, busy: false }));
      }
    };

    /**
     * Perform the confirmed one-click upgrade. The host decides whether the
     * latest release can replace the installed one and reports every step;
     * a lost response means the plugin may already be restarting, so the
     * panel says so instead of claiming failure.
     */
    const upgrade = async () => {
      setNotice(null);
      setPlugin((previous) => ({ ...previous, phase: "updating" }));
      try {
        const answer = await pluginRequest("", "POST", t);
        if (!alive.current) return;
        if (answer.updated === true) {
          setPlugin((previous) => ({
            ...previous,
            phase: "ready",
            status: "current",
            installed: typeof answer.installed === "string" ? answer.installed : previous.installed,
            running: typeof answer.running === "string" ? answer.running : previous.running,
            checkedAt: typeof answer.checkedAt === "number" ? answer.checkedAt : Date.now(),
            cached: false,
            canUpdate: false,
            latest: undefined,
            upgrade: answer,
          }));
          const target = typeof answer.to === "string" ? answer.to : t("upgrade.newVersion");
          const running = typeof answer.running === "string" ? answer.running : "";
          setNotice({
            kind: answer.application === "applied" ? "ok" : "info",
            text: answer.application === "restart-required"
              ? t("upgrade.restart", { target, running: running || t("upgrade.oldVersion") })
              : answer.application === "overridden"
                ? t("upgrade.overridden", { target })
                : t("upgrade.applied", { target }),
          });
        } else {
          const reason = answer.error?.diagnostic ?? answer.error?.code ?? t("upgrade.hostIncomplete");
          const restoreFailure = answer.restoreError?.diagnostic ?? answer.restoreError?.code;
          const tail = answer.restored === true
            ? t("upgrade.rolledBack")
            : restoreFailure !== undefined
              ? t("upgrade.rollbackFailed", { error: restoreFailure })
              : answer.step === "remove"
                ? t("upgrade.removeFailed")
                : t("upgrade.notInstalled");
          const builds = Array.isArray(answer.pendingBuilds) && answer.pendingBuilds.length > 0
            ? t("upgrade.pendingBuilds", { names: answer.pendingBuilds.join(t("summary.sep")) })
            : "";
          setPlugin((previous) => ({ ...previous, phase: "ready", upgrade: answer }));
          setNotice({ kind: "error", text: t("upgrade.failed", { target: answer.to ?? t("upgrade.newVersion"), reason, tail, builds }) });
        }
      } catch (error) {
        if (!alive.current) return;
        setPlugin((previous) => ({ ...previous, phase: "ready" }));
        setNotice({
          kind: "info",
          text: t("upgrade.incomplete", { message: messageOf(error) }),
        });
      }
    };

    /**
     * Re-check one already-running distro without the user asking. The row
     * keeps its previous summary until the answer arrives; a doctor failure
     * comes back as a normal error verdict (and is stored), while a
     * transport failure leaves the row with the reason it has no result.
     * @param {string} distro - the distro to re-check.
     */
    const refreshBackground = async (distro) => {
      if (!alive.current) return;
      const seq = nextSeq(distro);
      listEpoch.current += 1;
      setChecks((previous) => {
        const current = previous[distro];
        if (current === undefined || current.phase === "refreshing") return previous;
        return { ...previous, [distro]: { ...current, phase: "refreshing" } };
      });
      try {
        const answer = await statusRequest(`?distro=${encodeURIComponent(distro)}&refresh=1&background=1`, "GET", t);
        if (!alive.current || !isCurrentSeq(distro, seq)) return;
        setChecks((previous) => ({ ...previous, [distro]: { phase: "done", ...answer } }));
      } catch (error) {
        if (!alive.current || !isCurrentSeq(distro, seq)) return;
        setChecks((previous) => ({ ...previous, [distro]: { ...previous[distro], phase: "error", error: messageOf(error) } }));
      }
    };

    /**
     * Load the distro list and the stored results.
     * @param {boolean} [allowBackground] - whether running distros' stored results may be
     *   re-checked in the background (the initial load only, not a manual
     *   refresh: a refresh is a list read, not a probe).
     */
    const loadDistros = async (allowBackground = false) => {
      if (!alive.current) return;
      const seq = ++listSeq.current;
      setPhase("loading");
      setNotice(null);
      try {
        const answer = await statusRequest("", "GET", t);
        if (!alive.current || seq !== listSeq.current) return;
        setDistros(Array.isArray(answer.distros) ? answer.distros : []);
        setInternalDistros(Array.isArray(answer.internalDistros) ? answer.internalDistros : []);
        setRemoteHealth(answer.remoteWorkspaces !== null && typeof answer.remoteWorkspaces === "object" ? answer.remoteWorkspaces : null);
        const stored = Array.isArray(answer.cached) ? answer.cached : [];
        // The list read MERGES into the rows: one whose check is still in
        // flight keeps its state. Replacing the whole table reset such a
        // row to its stored result, which re-enabled the row's buttons (a
        // second doctor could start beside the first) and let the first
        // check's late answer land over whatever had replaced it.
        setChecks((previous) => {
          /** @type {ClientCheckTable} */
          const next = {};
          for (const [distro, state] of Object.entries(previous)) {
            if (state !== undefined && IN_FLIGHT.has(state.phase)) next[distro] = state;
          }
          for (const entry of stored) {
            if (next[entry.distro] === undefined) next[entry.distro] = { phase: "done", ...entry, cached: true };
          }
          return next;
        });
        setPhase("ready");
        if (allowBackground) {
          const running = new Set(Array.isArray(answer.running) ? answer.running : []);
          for (const entry of stored) {
            // A result from the last minute is already current; an error is
            // not retried automatically (the row's check button is the way
            // back), so a persistent failure cannot spin on every load.
            const recent = typeof entry.checkedAt === "number" && Date.now() - entry.checkedAt < 60_000;
            // A full diagnosis or a repair is the user's own result. A
            // background re-check is a QUICK one: it would drop the repair
            // button and the repair's before → after evidence, sixty
            // seconds after the user last opened the panel. (The route
            // answers such a stored result as it is, for a client that
            // asks anyway.)
            const userOwn = entry.full === true || entry.repaired === true;
            if (running.has(entry.distro) && entry.verdict !== "error" && !recent && !userOwn) void refreshBackground(entry.distro);
          }
        }
      } catch (error) {
        if (!alive.current || seq !== listSeq.current) return;
        setPhase("error");
        setNotice({ kind: "error", text: messageOf(error) });
      }
    };

    useEffect(() => {
      // The first load may refresh stored results for running distros; the
      // manual 刷新 button only re-reads the list. The version read is
      // separate: it may consult the registry once, while the distro list
      // starts nothing.
      void loadDistros(true);
      void loadAccessPaths();
      void loadPlugin();
      void loadMigration();
    }, []);

    /**
     * Run the quick check against one distro.
     * @param {string} distro - the distro to check.
     */
    const check = async (distro) => {
      if (!alive.current || isBusyDistro(distro)) return;
      const seq = nextSeq(distro);
      listEpoch.current += 1;
      setNotice(null);
      setChecks((previous) => ({ ...previous, [distro]: { phase: "checking" } }));
      try {
        const answer = await statusRequest(`?distro=${encodeURIComponent(distro)}&refresh=1`, "GET", t);
        if (!alive.current || !isCurrentSeq(distro, seq)) return;
        setChecks((previous) => ({ ...previous, [distro]: { phase: "done", ...answer } }));
      } catch (error) {
        if (!alive.current || !isCurrentSeq(distro, seq)) return;
        setChecks((previous) => ({ ...previous, [distro]: { phase: "error", error: messageOf(error) } }));
      }
    };

    /**
     * Run a full, read-only doctor report.
     * @param {string} distro - the distro to run against.
     */
    const fullCheck = async (distro) => {
      if (!alive.current || isBusyDistro(distro)) return;
      const seq = nextSeq(distro);
      listEpoch.current += 1;
      setNotice(null);
      setChecks((previous) => ({ ...previous, [distro]: { ...previous[distro], phase: "fullChecking" } }));
      try {
        const answer = await statusRequest(`?distro=${encodeURIComponent(distro)}&full=1`, "GET", t);
        if (!alive.current || !isCurrentSeq(distro, seq)) return;
        setChecks((previous) => ({ ...previous, [distro]: { phase: "done", ...answer } }));
        const repairable = Array.isArray(answer.repairable) ? answer.repairable.length : 0;
        const remaining = (Array.isArray(answer.failures) ? answer.failures.length : 0)
          + (Array.isArray(answer.warnings) ? answer.warnings.length : 0);
        setNotice({
          kind: remaining === 0 ? "ok" : "info",
          text: repairable > 0
            ? t("notice.fullRepairable", { repairable, manual: Math.max(0, remaining - repairable) })
            : remaining > 0
              ? t("notice.fullManual", { n: remaining })
              : t("notice.fullClean", { distro }),
        });
      } catch (error) {
        if (!alive.current || !isCurrentSeq(distro, seq)) return;
        setChecks((previous) => ({ ...previous, [distro]: { ...previous[distro], phase: "error", error: messageOf(error) } }));
      }
    };

    /**
     * Run the explicit plugin-owned repair after a full report identifies
     * repairable findings.
     * @param {string} distro - the distro to repair.
     */
    /**
     * Run a repair/install/system-fix action against one distro.
     * @param {string} distro - the distro to act on.
     * @param {"owned" | "install" | "system"} [kind] - action mode.
     */
    const runRepairAction = async (distro, kind = "owned") => {
      if (!alive.current || isBusyDistro(distro)) return;
      const seq = nextSeq(distro);
      listEpoch.current += 1;
      setNotice(null);
      setConfirmAction(null);
      const pendingPhase = kind === "install" ? "installing" : kind === "system" ? "systemFixing" : "repairing";
      const query = kind === "owned"
        ? `?distro=${encodeURIComponent(distro)}`
        : `?distro=${encodeURIComponent(distro)}&action=${encodeURIComponent(kind)}`;
      setChecks((previous) => ({ ...previous, [distro]: { ...previous[distro], phase: pendingPhase } }));
      try {
        const answer = await statusRequest(query, "POST", t);
        if (!alive.current || !isCurrentSeq(distro, seq)) return;
        setChecks((previous) => ({ ...previous, [distro]: { phase: "done", ...answer } }));
        const rows = Array.isArray(answer.repairs) ? answer.repairs : [];
        const fixed = rows.filter((row) => row.status === "ok").length;
        const remaining = (Array.isArray(answer.failures) ? answer.failures.length : 0)
          + (Array.isArray(answer.warnings) ? answer.warnings.length : 0);
        setNotice({
          kind: fixed > 0 || remaining === 0 ? "ok" : "info",
          text: fixed > 0 && remaining > 0
            ? t("notice.repairPartial", { distro, fixed, remaining })
            : fixed > 0
              ? t("notice.repairDone", { distro, fixed })
              : rows.length > 0
                ? t("notice.repairUnverified", { n: rows.length })
                : remaining > 0
                  ? t("notice.repairNone", { n: remaining })
                  : t("notice.repairEmpty", { distro }),
        });
      } catch (error) {
        if (!alive.current || !isCurrentSeq(distro, seq)) return;
        setChecks((previous) => ({ ...previous, [distro]: { ...previous[distro], phase: "done" } }));
        setNotice({ kind: "error", text: t("notice.repairFailed", { message: messageOf(error) }) });
      }
    };

    /** @param {string} distro - the distro to repair. */
    const repair = (distro) => runRepairAction(distro, "owned");

    /**
     * Drop stored detection results through the status route. Clearing is
     * host-local housekeeping: it lists and probes nothing, so it works even
     * when `wsl.exe` or the doctor is unavailable. The rows are removed only
     * after the route confirms, so a failed request leaves the last result
     * visible with the reason.
     * @param {string | null} distro - the distro whose result is cleared, or null for all.
     */
    const clearResults = async (distro) => {
      if (!alive.current) return;
      setNotice(null);
      const seq = distro === null ? 0 : nextSeq(distro);
      const epoch = ++listEpoch.current;
      const query = distro === null ? "" : `?distro=${encodeURIComponent(distro)}`;
      const current = () => alive.current && (distro === null ? epoch === listEpoch.current : isCurrentSeq(distro, seq));
      try {
        const answer = await statusRequest(query, "DELETE", t);
        if (!current()) return;
        const cleared = typeof answer.cleared === "number" ? answer.cleared : 0;
        setChecks((previous) => {
          if (distro === null) return {};
          if (previous[distro] === undefined) return previous;
          const next = { ...previous };
          delete next[distro];
          return next;
        });
        setNotice({
          kind: "ok",
          text: distro === null
            ? cleared > 0
              ? t("notice.clearAllDone", { n: cleared })
              : t("notice.clearAllEmpty")
            : cleared > 0
              ? t("notice.clearOneDone", { distro })
              : t("notice.clearOneEmpty", { distro }),
        });
      } catch (error) {
        if (!current()) return;
        setNotice({ kind: "error", text: t("notice.clearFailed", { message: messageOf(error) }) });
      }
    };

    const latest = plugin.latest !== null && typeof plugin.latest === "object" ? plugin.latest : undefined;
    const pluginAvailable = plugin.status === "available" && latest !== undefined && typeof latest.version === "string";
    const pluginBusy = plugin.phase === "loading" || plugin.phase === "refreshing" || plugin.phase === "updating";
    const runningDiffers = typeof plugin.installed === "string"
      && typeof plugin.running === "string"
      && plugin.installed !== plugin.running;
    const published = latest !== undefined && typeof latest.publishedAt === "string"
      && !Number.isNaN(new Date(latest.publishedAt).getTime())
      ? new Date(latest.publishedAt).toLocaleDateString()
      : undefined;
    /** @type {string} */
    let pluginStatusLine;
    if (plugin.phase === "loading") {
      pluginStatusLine = t("plugin.loading");
    } else if (plugin.phase === "updating") {
      pluginStatusLine = t("plugin.updating");
    } else if (plugin.phase === "refreshing") {
      pluginStatusLine = t("plugin.refreshing");
    } else if (plugin.phase === "error") {
      pluginStatusLine = t("plugin.error", { error: plugin.error ?? t("plugin.errorFallback") });
    } else if (pluginAvailable && latest !== undefined) {
      const parts = [t("plugin.latest", { version: latest.version })];
      if (published !== undefined) parts.push(t("plugin.published", { date: published }));
      if (latest.incompatible !== undefined) parts.push(t("plugin.incompatible"));
      if (typeof latest.deprecated === "string") parts.push(t("plugin.deprecated", { note: latest.deprecated }));
      pluginStatusLine = parts.join(t("issues.remedySep"));
    } else if (plugin.status === "current") {
      pluginStatusLine = typeof plugin.checkedAt === "number" ? t("plugin.current", { when: checkedLabel(plugin.checkedAt, t) }) : t("plugin.currentSimple");
    } else if (plugin.status === "unavailable") {
      pluginStatusLine = t("plugin.unavailable", { reason: plugin.reason ?? t("plugin.unavailableFallback") });
    } else {
      pluginStatusLine = t("plugin.notChecked");
    }
    const updateText = latest === undefined ? "" : [
      t("plugin.updateInstalled", { version: plugin.installed ?? t("plugin.updateUnknown") })
        + (runningDiffers ? t("plugin.updateRunning", { version: plugin.running }) : "")
        + t("plugin.updatePeriod"),
      latest.incompatible !== undefined
        ? t("plugin.updateIncompatible")
        : typeof latest.deprecated === "string"
          ? t("plugin.updateDeprecated", { note: latest.deprecated })
          : plugin.updateSupported !== true
            ? t("plugin.updateUnsupported")
            : t("plugin.updateSupported"),
    ].join("");
    // A clear must not race an in-flight check: the late answer would put
    // the row back. Any busy row therefore blocks "clear all", and each
    // row's own clear is disabled while that row is busy.
    const busyAny = distros.some((distro) => {
      const state = checks[distro];
      return state !== undefined && IN_FLIGHT.has(state.phase);
    });
    const hasAnyResult = distros.some((distro) => checks[distro] !== undefined);
    const pickerHealth = inspectDirectoryFlowHealth(ctx);
    const modeData = modeSnapshot.data;
    const modeRows = modeData === null
      ? []
      : modeData.workspaces.length === 0
        ? [h("div", { style: styles.hint }, t("mode.panel.noWorkspaces"))]
        : modeData.workspaces.map((workspace) => {
          const parts = [workspaceModeText(t, workspace.mode)];
          if (isVisibleMigrationState(workspace.migration.state)) parts.push(migrationStateText(t, workspace.migration.state));
          if (workspace.tags.length > 0) parts.push(workspaceTagsText(t, workspace.tags));
          return h("div", { key: workspace.workspaceId, style: styles.detail },
            `${workspace.title} — ${parts.join(" · ")}`,
          );
        });
    const sessionRows = modeData === null
      ? []
      : [...countSessionTypes(modeData.sessions).entries()].map(([type, count]) => {
        const label = sessionTypeText(t, { type, repair: { needed: false, state: "none" } });
        return h("span", { key: type, style: styles.modeChipMuted }, `${count} × ${label}`);
      });
    const showMigrationCard = shouldShowMigrationCard(migration, modeData);
    const modeSection = h("details", { style: { marginTop: 10 } },
      h("summary", { style: { ...styles.hint, cursor: "pointer" } }, t("mode.panel.title")),
      h("div", { style: { ...styles.detail, gap: 6, marginTop: 6 } },
        modeData === null
          ? h("div", { style: styles.hint }, modeSnapshot.phase === "error" ? t("mode.panel.error") : t("mode.panel.loading"))
          : h("div", null,
            h("div", { style: styles.hint }, t("mode.panel.workspaces")),
            ...modeRows,
            h("div", { style: { ...styles.hint, marginTop: 6 } }, t("mode.panel.sessions")),
            h("div", { style: { display: "flex", gap: 4, flexWrap: "wrap" } }, ...sessionRows),
          ),
        modeData?.policyAvailable === false || modeData?.repairSeam?.state === "inactive"
          ? h("div", { style: styles.hint },
            modeData?.policyAvailable === false ? t("mode.banner.policyUnavailable") : "",
            modeData?.repairSeam?.state === "inactive" ? t("mode.banner.seamUnavailable") : "",
          )
          : null,
        modeSnapshot.phase === "error"
          ? h(Btn, { label: t("mode.panel.retry"), small: true, onClick: () => { void modeStore.load(); } })
          : null,
      ),
    );

    return h(
      "div",
      { style: styles.panel },
      h(
        "div",
        { style: styles.inner },
        h(
          "header",
          null,
          h(
            "div",
            { style: styles.titleRow },
            h("div", { style: styles.title }, t("panel.title")),
            typeof plugin.installed === "string" ? h(Pill, { label: `v${plugin.installed}`, tone: "idle", title: t("pill.installedTitle") }) : null,
            pluginAvailable ? h(Pill, { label: t("pill.upgradable", { version: latest.version }), tone: "blocked", title: t("pill.upgradableTitle") }) : null,
          ),
          h("div", { style: styles.subtitle }, t("panel.subtitle")),
        ),
        pickerHealth.ok ? null : h(
          "div",
          { role: "alert", style: styles.updateBanner },
          h(
            "div",
            { style: styles.updateBannerBody },
            h("div", { style: styles.updateBannerText }, t("panel.pickerBroken", { missing: pickerHealth.missing.join(t("summary.sep")) })),
          ),
        ),
        pluginAvailable ? h(
          "div",
          { style: styles.updateBanner },
          h(
            "div",
            { style: styles.updateBannerBody },
            h("div", { style: styles.updateBannerTitle }, t("plugin.bannerTitle", { version: latest.version })),
            h("div", { style: styles.updateBannerText }, updateText),
          ),
          plugin.canUpdate === true
            ? h(Btn, {
              label: plugin.phase === "updating" ? t("btn.upgrading") : t("btn.upgrade"),
              primary: true,
              disabled: pluginBusy,
              onClick: () => { void upgrade(); },
            })
            : null,
        ) : null,
        notice === null ? null : h("div", {
          role: notice.kind === "error" ? "alert" : "status",
          "aria-live": notice.kind === "error" ? "assertive" : "polite",
          style: notice.kind === "ok" ? styles.noticeOk : notice.kind === "info" ? styles.noticeInfo : styles.notice,
        }, notice.text),
        h(
          Card,
          {
            title: t("card.plugin"),
            actions: h(Btn, {
              label: plugin.phase === "updating" ? t("btn.upgrading") : plugin.phase === "refreshing" ? t("btn.checkingUpdate") : t("btn.checkUpdate"),
              small: true,
              disabled: pluginBusy,
              onClick: () => { void loadPlugin(true); },
            }),
          },
          h(
            "div",
            { style: styles.row },
            h(
              "div",
              { style: styles.rowHead },
              h("span", { style: styles.rowName, title: "dsh-plugin-wsl-env" }, "dsh-plugin-wsl-env"),
              typeof plugin.installed === "string" ? h("span", { style: styles.versionValue }, t("plugin.installed", { version: plugin.installed })) : null,
              runningDiffers ? h(Pill, { label: t("pill.running", { version: plugin.running }), tone: "blocked", title: t("pill.runningTitle") }) : null,
              pluginAvailable ? h(Pill, { label: t("pill.hasUpdate"), tone: "blocked" }) : null,
              plugin.status === "current" ? h(Pill, { label: t("pill.current"), tone: "ready" }) : null,
              plugin.status === "unavailable" ? h(Pill, { label: t("pill.cannotCheck"), tone: "idle" }) : null,
            ),
            h("div", { style: styles.detail }, h("span", { style: { wordBreak: "break-word" } }, pluginStatusLine)),
          ),
          plugin.status === "unavailable" && plugin.problem === "not-updatable"
            ? h("div", { style: styles.hint }, t("plugin.notUpdatableHint"))
            : pluginAvailable && plugin.updateSupported !== true
              ? h("div", { style: styles.hint }, t("plugin.updateUnsupported"))
              : null,
          h("details", null,
            h("summary", { style: { ...styles.hint, cursor: "pointer" } }, t("plugin.helpSummary")),
            h("div", { style: styles.hint }, t("plugin.help")),
          ),
        ),
        h(
          Card,
          {
            title: t("card.env"),
            actions: h(
              "div",
              { style: styles.titleRow },
              h(Btn, {
                label: t("btn.clearAll"),
                small: true,
                disabled: phase !== "ready" || !hasAnyResult || busyAny,
                onClick: () => { void clearResults(null); },
              }),
              h(Btn, {
                label: phase === "loading" ? t("btn.refreshing") : t("btn.refresh"),
                small: true,
                // A list read while a row's check is in flight would show
                // that row's stale stored result under re-enabled buttons.
                disabled: phase !== "ready" || busyAny,
                onClick: () => { void loadDistros(false); void loadAccessPaths(); },
              }),
            ),
          },
          h("details", null,
            h("summary", { style: { ...styles.hint, cursor: "pointer" } }, t("hint.envHelpSummary")),
            h("div", { style: styles.hint }, t("hint.envHelp")),
          ),
          remoteHealth === null ? null : h("div", { style: { marginTop: 12, padding: "10px 12px", border: "1px solid rgba(128,128,128,.3)", borderRadius: 8, fontSize: 12.5 }, role: "region", "aria-label": t("remoteHealth.title") },
            h("div", { style: { fontWeight: 600, marginBottom: 6 } }, t("remoteHealth.title")),
            h("div", null, `${t("remoteHealth.hosts")}: ${Array.isArray(remoteHealth.hosts) && remoteHealth.hosts.length > 0 ? remoteHealth.hosts.join(", ") : t("remoteHealth.none")}`),
            renderRuntimeHealthBlock(h, t, { Btn, CopyBtn }, remoteHealth, runtimeRetry, (distro) => { void retryElectronRuntime(distro); }),
            h("div", null, `${t("remoteHealth.fileBridge")}: ${remoteHealth.fileBridge === true ? t("remoteHealth.available") : t("remoteHealth.unavailable")} · ${t("remoteHealth.toolBridge")}: ${remoteHealth.toolBridge === true ? t("remoteHealth.available") : t("remoteHealth.unavailable")}`),
            Array.isArray(remoteHealth.workspaceChanges) && remoteHealth.workspaceChanges.length > 0 ? h("div", { style: { marginTop: 6, wordBreak: "break-word" } }, `${t("remoteHealth.changes")}: ${remoteHealth.workspaceChanges.map((entry) => `${String(entry.sessionId)} → ${String(entry.stage)}${typeof entry.error === "string" ? ` (${entry.error})` : ""}`).join(" | ")}`) : null,
          ),
          phase === "ready" && (!hasAnyResult || distros.length === 0)
            ? h(
              "div",
              { style: styles.onboardingBox },
              h("div", { style: { fontWeight: 600 } }, t("onboarding.summary")),
              h("div", null, t("onboarding.step1"), h(CopyBtn, { text: "wsl --install", t })),
              h("div", null, t("onboarding.step2"), h(CopyBtn, { text: "npx dsh-wsl-doctor --install-only --yes", t })),
              h("div", null, t("onboarding.step3")),
            )
            : h("details", null,
              h("summary", { style: { ...styles.hint, cursor: "pointer" } }, t("onboarding.summary")),
              h("div", { style: styles.onboardingBox },
                h("div", null, t("onboarding.step1"), h(CopyBtn, { text: "wsl --install", t })),
                h("div", null, t("onboarding.step2"), h(CopyBtn, { text: "npx dsh-wsl-doctor --install-only --yes", t })),
                h("div", null, t("onboarding.step3")),
              ),
            ),
          phase === "loading"
            ? h("div", { style: styles.empty }, t("hint.loading"))
            : phase === "error"
              ? h("div", { style: styles.empty }, t("hint.envUnavailable"))
              : distros.length === 0
                ? h(
                  "div",
                  { style: styles.empty },
                  h("div", null, t("hint.noDistros")),
                  h("div", { style: styles.hint }, t("hint.emptyInstallGuide"), h(CopyBtn, { text: "wsl --install", t })),
                  internalDistros.length > 0
                    ? h("div", { style: styles.hint }, t("hint.internalSkipped", { names: internalDistros.join(t("summary.sep")) }))
                    : null,
                )
                : distros.map((distro) => {
                  const state = checks[distro];
                  const done = state !== undefined && state.phase === "done";
                  const checking = state !== undefined && state.phase === "checking";
                  const fullChecking = state !== undefined && state.phase === "fullChecking";
                  const refreshing = state !== undefined && state.phase === "refreshing";
                  const repairing = state !== undefined && state.phase === "repairing";
                  const installing = state !== undefined && state.phase === "installing";
                  const systemFixing = state !== undefined && state.phase === "systemFixing";
                  const busy = checking || fullChecking || repairing || installing || systemFixing || refreshing;
                  const hasResult = state !== undefined && (state.phase === "done" || state.phase === "error");
                  const repairable = Array.isArray(state?.repairable) ? state.repairable : [];
                  const systemRepairable = Array.isArray(state?.systemRepairable) ? state.systemRepairable : [];
                  const canRepair = done && state.full === true && repairable.length > 0;
                  const canInstall = done && state.installable === true;
                  const canSystemFix = done && systemRepairable.length > 0;
                  const pendingConfirm = confirmAction !== null && confirmAction.distro === distro ? confirmAction : null;
                  const findings = done
                    ? (Array.isArray(state.failures) ? state.failures.length : 0)
                      + (Array.isArray(state.warnings) ? state.warnings.length : 0)
                    : 0;
                  return h(
                    "div",
                    { key: distro, style: styles.row, "aria-busy": busy },
                    h(
                      "div",
                      { style: styles.rowHead },
                      h("span", { style: styles.rowName, title: distro }, distro),
                      h(CheckPill, { state, t }),
                      h(Btn, {
                        label: checking ? t("btn.quickRunning") : refreshing ? t("btn.backgroundRunning") : t("btn.quick"),
                        small: true,
                        primary: state === undefined,
                        disabled: busy,
                        onClick: () => { void check(distro); },
                      }),
                      h(Btn, {
                        label: fullChecking ? t("btn.fullRunning") : t("btn.full"),
                        small: true,
                        disabled: busy,
                        onClick: () => { void fullCheck(distro); },
                      }),
                      canInstall
                        ? h(Btn, {
                          label: installing ? t("btn.installing") : t("btn.installBwrap"),
                          small: true,
                          primary: true,
                          disabled: busy,
                          onClick: () => { setConfirmAction({ distro, kind: "install" }); },
                        })
                        : null,
                      canRepair
                        ? h(Btn, {
                          label: repairing ? t("btn.repairRunning") : t("btn.repair", { n: repairable.length }),
                          small: true,
                          disabled: busy,
                          onClick: () => { void repair(distro); },
                        })
                        : null,
                      canSystemFix
                        ? h(Btn, {
                          label: systemFixing ? t("btn.fixingSystem") : t("btn.fixSystem", { n: systemRepairable.length }),
                          small: true,
                          disabled: busy,
                          onClick: () => { setConfirmAction({ distro, kind: "system", items: systemRepairable }); },
                        })
                        : null,
                      hasResult
                        ? h(Btn, {
                          label: t("btn.clear"),
                          small: true,
                          disabled: busy,
                          onClick: () => { void clearResults(distro); },
                        })
                        : null,
                    ),
                    pendingConfirm === null ? null : h(
                      "div",
                      { style: styles.confirmBar },
                      h(
                        "span",
                        null,
                        pendingConfirm.kind === "install"
                          ? t("confirm.installPrompt", { distro })
                          : t("confirm.systemPrompt", { distro, items: (pendingConfirm.items ?? []).join(t("summary.sep")) }),
                      ),
                      h(Btn, {
                        label: pendingConfirm.kind === "install" ? t("btn.confirmInstall") : t("btn.confirmSystem"),
                        small: true,
                        primary: true,
                        disabled: busy,
                        onClick: () => { void runRepairAction(distro, pendingConfirm.kind); },
                      }),
                      h(Btn, {
                        label: t("btn.cancel"),
                        small: true,
                        disabled: busy,
                        onClick: () => { setConfirmAction(null); },
                      }),
                    ),
                    state === undefined
                      ? h("div", { style: styles.hint }, t("hint.unchecked"))
                      : state.phase === "checking"
                        ? h("div", { role: "status", "aria-live": "polite", "aria-atomic": "true", style: styles.hint }, t("hint.checking"))
                        : state.phase === "fullChecking"
                          ? h("div", { role: "status", "aria-live": "polite", "aria-atomic": "true", style: styles.hint }, t("hint.fullChecking"))
                          : state.phase === "repairing"
                            ? h("div", { role: "status", "aria-live": "polite", "aria-atomic": "true", style: styles.hint }, t("hint.repairing"))
                            : state.phase === "installing"
                              ? h("div", { role: "status", "aria-live": "polite", "aria-atomic": "true", style: styles.hint }, t("hint.installing"))
                              : state.phase === "systemFixing"
                                ? h("div", { role: "status", "aria-live": "polite", "aria-atomic": "true", style: styles.hint }, t("hint.systemFixing"))
                          : state.phase === "error"
                            ? h("div", { role: "alert", "aria-live": "assertive", style: styles.detail }, h("span", { style: styles.failure }, state.error))
                            : h(
                              "div",
                              { style: styles.detail },
                              h(ResultSummary, { state, t }),
                              state.verdict === "error"
                                ? h("span", { style: styles.failure }, state.error ?? t("summary.checkIncomplete"))
                                : null,
                              h(RepairList, { items: state.repairs, t }),
                              h(IssueList, {
                                heading: t("issues.failHeading", { n: Array.isArray(state.failures) ? state.failures.length : 0 }),
                                items: state.failures,
                                severity: "fail",
                                repairable: canRepair ? repairable : [],
                                t,
                              }),
                              h(IssueList, {
                                heading: t("issues.warnHeading", { n: Array.isArray(state.warnings) ? state.warnings.length : 0 }),
                                items: state.warnings,
                                severity: "warn",
                                repairable: canRepair ? repairable : [],
                                t,
                              }),
                              findings > 0
                                ? h("div", { style: styles.hint }, canRepair
                                  ? t("hint.findingsRepairable")
                                  : t("hint.findingsManual"))
                                : null,
                              h(CheckDetails, { state, t }),
                            ),
                  );
                }),
          phase === "ready" && distros.length > 0 && internalDistros.length > 0
            ? h("div", { style: styles.hint }, t("hint.internalSkipped", { names: internalDistros.join(t("summary.sep")) }))
            : null,
          modeSection,
        ),
        showMigrationCard ? renderMigrationCard({
          h,
          ui: { Card, Pill, Btn },
          migration,
          expanded: migrationExpanded,
          onToggleExpanded: () => setMigrationExpanded((previous) => !previous),
          onAction: actMigration,
          t,
        }) : null,
        h(PolicyCard, {
          distros,
          onDirsCreated: (/** @type {string} */ distro) => {
            // A directory-creation probe must not race an in-flight check for
            // the same distro or start a second one beside it.
            if (isBusyDistro(distro)) return;
            void check(distro);
          },
          t,
        }),
        // The audit half of the reminder: the directories whose sessions keep
        // the host preset. The composer banner is the moment-of-use warning;
        // this list is how the choice stays visible after it is collapsed.
        h(
          Card,
          { title: t("card.access") },
          accessPaths === null
            ? h("div", { style: styles.empty }, t("hint.loading"))
            : accessPaths.length === 0
              ? h("div", { style: styles.empty }, t("access.empty"))
              : accessPaths.map((path) => h(
                "div",
                { key: path, style: styles.row },
                h(
                  "div",
                  { style: styles.rowHead },
                  h("span", { style: styles.rowName, title: path }, path),
                ),
              )),
          h(
            "div",
            { style: styles.hint },
            t("access.hint"),
          ),
        ),
      ),
    );
  }

  return WslPanel;
}
