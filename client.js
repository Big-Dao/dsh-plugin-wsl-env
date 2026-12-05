/**
 * The plugin's web client: the navigation column's status panel and the
 * post-add access-mode prompt.
 *
 * The panel (`WSL 环境`) answers two questions: which distros are installed,
 * and whether one distro's environment is usable. The second answer is the
 * authoritative doctor verdict — the same standalone CLI the `/wsl-doctor`
 * command spawns — fetched from this plugin's own route,
 * `GET /api/wsl-env/status?distro=<name>`. The route lives on the Host
 * connection's authenticated exact-Fetch channel, which is why a browser plugin
 * can reach it without a generated client Remote. Checks run only when asked:
 * probing a stopped distro boots it, so a page load lists without probing.
 *
 * A separate **插件版本** card answers the plugin's own version question over
 * `GET /api/wsl-env/plugin-update`: the installed and running versions, the
 * newest installable stable release, and whether the host plugin manager can
 * perform the update. A newer release raises a visible reminder, and
 * **一键升级** posts to the same route; the route calls the host's
 * `updateBundle` only for that explicit click and the card reports the host's
 * applied/restart-required/rollback outcome.
 *
 * Every distro row offers **快速检查** (the quick doctor) and **完整诊断**
 * (the full doctor, read-only). When a full report identifies plugin-owned
 * state it can repair, the row separately offers **修复插件状态**; that action
 * uses `--fix-owned` and answers with its `fix.*` before → after rows. It never
 * installs packages or rewrites Windows-owned configuration.
 *
 * The last result is persisted Host-side, so a page reload (or an app restart)
 * still shows the last guidance and when it ran. On load, a stored result for
 * a distro that is currently running is re-checked in the background (never a
 * stopped one: a probe boots it); the result is labeled with its source, and
 * a failed background run overwrites the stored result truthfully.
 *
 * A checked row offers **清除** and the card offers **清除全部**: they `DELETE`
 * the same route (with and without `?distro=`), which drops the stored verdict
 * so the next load shows "not checked" again. Clearing is local housekeeping —
 * it lists and probes nothing — and the panel disables it while a check is in
 * flight so an answer cannot arrive after the clear and restore the row.
 *
 * The panel opens no workspace and runs no session: adding a workspace still
 * happens where it always did. The only other surface is the access-mode
 * prompt, which asks once how a newly added distro workspace is opened. Its
 * Windows answer is persisted in this plugin's `auto-preset` row
 * (`windowsWorkspaces`, a volatile Settings field), and that row stops adopting
 * the WSL preset for those directories; the prompt also switches the
 * workspace's blank session back to the host preset so the answer applies
 * before the first turn.
 *
 * Loaded by the harness's web client loader through the `dsh.client`
 * declaration in package.json; the composition's bare-name row
 * (`wsl-env-client-host`, mounting the no-op root export) is what puts this
 * package on the web bundle list.
 */

// The browser surface the client program touches, declared here rather than
// via a DOM lib: the shared type gate runs with Node's globals, and a global
// `window`/`document` there would let Node-side typos pass. One `globalThis`
// sample, cast once, mirrors the harness loader's own delivery: both a browser
// and the VM the client tests load this file in expose `window` and `document`
// as properties of that same object.
/** @typedef {object} ClientStorage
 * @property {(key: string) => string | null} getItem
 * @property {(key: string, value: string) => void} setItem
 */
/** @typedef {{ key?: string, shiftKey?: boolean, preventDefault?: () => void }} ClientKeyEvent */
/** @typedef {{ target?: unknown, currentTarget?: unknown }} ClientMouseEvent */
/** @typedef {{ focus?: () => void, querySelector?: (selector: string) => ClientElement | null, querySelectorAll?: (selector: string) => ArrayLike<ClientElement> }} ClientElement */
/** @typedef {{ load: (module: { id: string, factory: (require: (name: string) => unknown) => unknown }) => void }} ClientModuleLoader */
/**
 * @typedef {object} ClientWindow
 * @property {ClientModuleLoader} __ModuleLoader__
 * @property {ClientStorage} sessionStorage
 */
/**
 * @typedef {object} ClientDocument
 * @property {ClientElement | null} [activeElement]
 * @property {(type: string, listener: (event: ClientKeyEvent) => void) => void} addEventListener
 * @property {(type: string, listener: (event: ClientKeyEvent) => void) => void} removeEventListener
 */
/**
 * @typedef {object} ClientPlatform
 * @property {ClientWindow} window
 * @property {ClientDocument} document
 */
/**
 * The slice of React's API the panel uses. The harness hands the real React
 * through the loader's `require`; no typings ship for it, so this is the
 * contract the client is written against.
 * @typedef {object} ReactApi
 * @property {(type: unknown, props?: Record<string, unknown> | null, ...children: unknown[]) => unknown} createElement
 * @property {<T>(initial: T | (() => T)) => [T, (next: T | ((prev: T) => T)) => void]} useState
 * @property {(effect: () => void | (() => void), deps?: readonly unknown[]) => void} useEffect
 * @property {<T>(initial: T) => { current: T }} useRef
 */
const platform = /** @type {ClientPlatform} */ (/** @type {unknown} */ (globalThis));

// ── The plugin's wire and state shapes ─────────────────────────────────────
// The routes' answers mirror the built modules, so the types come from them;
// the panel's own state shapes are spelled out where the client adds to them.

/** @typedef {import("./lib/status.js").DistroStatusView} DistroStatusView */
/** @typedef {import("./lib/status.js").StatusCheck} StatusCheck */
/** @typedef {import("./lib/status.js").StatusRepair} StatusRepair */
/** @typedef {import("./lib/status.js").StatusWarning} StatusWarning */
/** @typedef {import("./lib/plugin-update.js").PluginVersionView} PluginVersionView */
/** @typedef {import("./lib/plugin-update.js").PluginUpdateReply} PluginUpdateReply */
/** @typedef {import("./lib/plugin-update.js").ChangeApplication} ChangeApplication */
/** @typedef {import("./lib/update-check.js").ListedVersion} ListedVersion */

/**
 * The status route's answers. The `GET` list answer carries the stored rows
 * under `cached`, while a single-check answer carries a boolean there, so the
 * field is the union of both shapes.
 * @typedef {object} ClientStatusReply
 * @property {string[]} [distros]
 * @property {string[]} [running]
 * @property {DistroStatusView[] | boolean} [cached]
 * @property {number} [cleared]
 * @property {string} [distro]
 * @property {DistroStatusView["verdict"]} [verdict]
 * @property {boolean} [full]
 * @property {boolean} [repaired]
 * @property {StatusRepair[]} [repairs]
 * @property {string[]} [repairable]
 * @property {number} [checkedAt]
 * @property {DistroStatusView["failures"]} [failures]
 * @property {StatusWarning[]} [warnings]
 * @property {DistroStatusView["counts"]} [counts]
 * @property {DistroStatusView["sections"]} [sections]
 * @property {StatusCheck[]} [checks]
 * @property {number} [notRun]
 * @property {string[]} [blockers]
 * @property {DistroStatusView["source"]} [source]
 * @property {string} [error]
 */
/**
 * One distro row as the panel keeps it: the last answer plus the panel's own
 * phase. Every verdict field is optional because a row exists before any
 * answer arrives (`{ phase: "checking" }`).
 * @typedef {object} ClientCheckRow
 * @property {string} [phase]
 * @property {string} [distro]
 * @property {DistroStatusView["verdict"]} [verdict]
 * @property {boolean} [full]
 * @property {boolean} [repaired]
 * @property {StatusRepair[]} [repairs]
 * @property {string[]} [repairable]
 * @property {number} [checkedAt]
 * @property {DistroStatusView["failures"]} [failures]
 * @property {StatusWarning[]} [warnings]
 * @property {Partial<DistroStatusView["counts"]>} [counts]
 * @property {DistroStatusView["sections"]} [sections]
 * @property {StatusCheck[]} [checks]
 * @property {number} [notRun]
 * @property {string[]} [blockers]
 * @property {DistroStatusView["source"]} [source]
 * @property {DistroStatusView[] | boolean} [cached]
 * @property {string} [error]
 */
/** The panel's row table, keyed by distro name. @typedef {Record<string, ClientCheckRow | undefined>} ClientCheckTable */
/** One finding row: a failing check or a warning. @typedef {{ id: string, detail?: string, remedy?: string }} ClientFinding */
/** One transient panel notice. @typedef {{ kind: "ok" | "info" | "warn" | "error", text: string }} ClientNotice */
/** The access record the reminder reads. @typedef {{ target: string, paths: string[] }} ClientAccess */
/** The access read's answer: the record, or why it is unavailable. @typedef {{ ok: true, paths: string[], preset: string } | { ok: false, message?: string }} ClientAccessRead */

/**
 * The plugin route's answers: the version view on `GET`, the host's upgrade
 * outcome on `POST`.
 * @typedef {object} ClientPluginReply
 * @property {string} [installed]
 * @property {string} [running]
 * @property {PluginVersionView["status"]} [status]
 * @property {number} [checkedAt]
 * @property {boolean} [cached]
 * @property {boolean} [updateSupported]
 * @property {boolean} [canUpdate]
 * @property {string | null} [registry]
 * @property {ListedVersion} [latest]
 * @property {string} [problem]
 * @property {string} [reason]
 * @property {boolean} [updated]
 * @property {ChangeApplication} [application]
 * @property {string} [from]
 * @property {string} [to]
 * @property {PluginUpdateReply["step"]} [step]
 * @property {string} [restartReason]
 * @property {boolean} [restored]
 * @property {{ code?: string, diagnostic?: string }} [error]
 * @property {readonly string[]} [pendingBuilds]
 * @property {{ code?: string, diagnostic?: string }} [restoreError]
 */
/**
 * The version card's state: the last answer plus the panel's own phase. The
 * panel's `error` is the display string a failed request stores, which is why
 * the route's structured `error` is also allowed here.
 * @typedef {object} ClientPluginState
 * @property {string} [phase]
 * @property {string} [installed]
 * @property {string} [running]
 * @property {PluginVersionView["status"]} [status]
 * @property {number} [checkedAt]
 * @property {boolean} [cached]
 * @property {boolean} [updateSupported]
 * @property {boolean} [canUpdate]
 * @property {string | null} [registry]
 * @property {ListedVersion | null} [latest]
 * @property {string} [problem]
 * @property {string} [reason]
 * @property {string | { code?: string, diagnostic?: string }} [error]
 * @property {ClientPluginReply} [upgrade]
 */

// ── The client services the panel consumes ────────────────────────────────
// The harness's browser services have no declarations visible here, so each
// slice is spelled structurally for exactly what the client reads.

/** @typedef {{ get: (name: string) => unknown }} ClientServiceHost */
/** @typedef {{ message?: string }} ClientServiceError */
/**
 * @typedef {object} ClientSettingsNamespace
 * @property {string} ns
 * @property {number} revision
 * @property {Record<string, unknown>} [value]
 */
/**
 * @typedef {object} ClientSettingsReply
 * @property {boolean} [ok]
 * @property {{ writable?: boolean, namespaces?: ClientSettingsNamespace[] }} [value]
 * @property {ClientServiceError} [error]
 */
/**
 * @typedef {object} ClientSettingsService
 * @property {() => Promise<ClientSettingsReply>} describe
 * @property {(ns: string, patch: Record<string, unknown>, revision: number) => Promise<{ ok?: boolean, error?: ClientServiceError }>} update
 */
/** A preset row from the agent-preset roster. @typedef {{ id?: string, isDefault?: boolean }} ClientPresetEntry */
/**
 * @typedef {object} ClientPresetService
 * @property {(sessionId: string, presetId: string) => Promise<{ ok?: boolean, error?: ClientServiceError }>} select
 * @property {() => Promise<{ ok?: boolean, error?: ClientServiceError, value?: { presets?: ClientPresetEntry[] } }>} list
 */
/** One session summary as the list hook exposes it. @typedef {{ cwd?: string, parentId?: string, origin?: string, blank?: boolean }} ClientSessionSummary */
/** @typedef {{ byId: Record<string, ClientSessionSummary> }} ClientSessionSnapshot */
/** @typedef {{ list: { getSnapshot: () => ClientSessionSnapshot } }} ClientSessionsService */
/** One workspace catalog entry. @typedef {{ workspaceId: string, path: string, sessionIds: string[] }} ClientWorkspaceEntry */
/** @typedef {{ phase?: string, items: ClientWorkspaceEntry[] }} ClientWorkspaceSnapshot */
/**
 * @typedef {object} ClientWorkspacesService
 * @property {{ getSnapshot: () => ClientWorkspaceSnapshot, subscribe: (listener: () => void) => (() => void) }} list
 */
/** The slot's session-list and projection hooks. @typedef {<T>(selector: (state: ClientSessionSnapshot) => T) => T} UseSessions */
/** @typedef {(name: string) => unknown} UseProjection */
/** The props every component this client registers receives. @typedef {{ ctx: ClientContext }} ClientPanelProps */
/** The composer/header reminder components' props. @typedef {{ ctx: ClientContext, sessionId: string, useSessions: UseSessions, useProjection: UseProjection }} ClientReminderProps */
/** Props of one slot's renderer. @typedef {{ size?: number, active?: boolean, sessionId?: string, useSessions?: UseSessions, useProjection?: UseProjection }} ClientSlotProps */
/** @typedef {{ label: string, tone: "ready" | "blocked" | "error" | "idle", title?: string }} ClientPillProps */
/** @typedef {{ label: string, onClick?: () => void, primary?: boolean, disabled?: boolean, small?: boolean }} ClientBtnProps */
/** @typedef {{ title?: unknown, actions?: unknown, children?: unknown }} ClientCardProps */
/**
 * @typedef {object} ClientSlots
 * @property {(name: string, install: () => Generator<unknown, void, unknown>) => void} inject
 * @property {(spec: Record<string, unknown>, render: (props: ClientSlotProps) => unknown) => unknown} register
 */
/** One session-header menu item the client offers. @typedef {{ id: string, label: string, failureLabel: string, run: () => Promise<void> }} ClientMenuItem */
/**
 * @typedef {object} ClientMenuDefinition
 * @property {string} id
 * @property {string} target
 * @property {number} order
 * @property {() => unknown[]} observe
 * @property {(context: { sessionId: string }) => ClientMenuItem[]} resolve
 */
/** @typedef {{ register: (definition: ClientMenuDefinition) => unknown }} ClientContextMenuRegistry */
/** The scope a service injection hands its callback. @typedef {{ get: (name: string) => unknown, effect: (callback: () => unknown, label?: string) => unknown, contextMenus: ClientContextMenuRegistry, sessions: ClientSessionsService }} ClientScope */
/** @typedef {ClientServiceHost & { slots: ClientSlots, inject: (dependencies: readonly string[], callback: (scope: ClientScope) => void) => unknown }} ClientContext */
/** One pending access-mode prompt. @typedef {{ workspaceId: string, path: string }} ClientPromptRequest */
/**
 * The prompt slot shared by the watcher and the overlay occupant.
 * @typedef {object} ClientAccessPrompt
 * @property {ClientPromptRequest | null} value
 * @property {Set<() => void>} listeners
 * @property {() => ClientPromptRequest | null} get
 * @property {(next: ClientPromptRequest | null) => void} set
 * @property {(listener: () => void) => () => void} subscribe
 */
/** The harness locale snapshot: the active language id and a revision that bumps on every change. @typedef {{ active: string, revision: number }} ClientLocaleSnapshot */
/** The harness `locale` service slice this client reads: the active language plus a change subscription. @typedef {{ getLocale: () => ClientLocaleSnapshot, subscribe: (listener: () => void) => () => void }} ClientLocaleService */
/** One catalog translate function: a key plus optional `{name}` template params. @typedef {(key: string, params?: Record<string, unknown>) => string} ClientTranslate */
/** The browser services this client reads, keyed by their registered names. @typedef {{ "remote.settings": ClientSettingsService, "remote.agentPresets": ClientPresetService, sessions: ClientSessionsService, workspaces: ClientWorkspacesService, locale: ClientLocaleService }} ClientServiceMap */

platform.window.__ModuleLoader__.load({
  id: "dsh-plugin-wsl-env",
  factory(require) {
    const React = /** @type {ReactApi} */ (require("react"));
    const h = React.createElement;
    const useState = React.useState;
    const useEffect = React.useEffect;
    const useRef = React.useRef;

    /** The plugin's status route (checks on GET, repair on POST, clear on DELETE); the row registers this exact path. */
    const STATUS_PATH = "/api/wsl-env/status";
    /** The plugin version/upgrade route: GET reads, POST performs the confirmed upgrade. */
    const PLUGIN_UPDATE_PATH = "/api/wsl-env/plugin-update";
    /** The launch route for opening a distro workspace in VS Code through Remote-WSL. */
    const OPEN_IN_APP_PATH = "/api/wsl-env/open-in-app";
    /** Sidebar panel id and order: below the shipped plugin/schedule entries. */
    const PANEL_ID = "wsl-env";
    const PANEL_ORDER = 25;
    /** Profile entry id of the row whose volatile field carries the access choice. */
    const AUTO_PRESET_ENTRY = "auto-preset";
    const WINDOWS_FIELD = "windowsWorkspaces";
    const UNC_RE = /^\\\\wsl(?:\.localhost|\$)\\([^\\]+)(?:\\([\s\S]*))?$/i;

    /**
     * Resolve one browser service by its registered name.
     * @template {keyof ClientServiceMap} Name
     * @param {ClientServiceHost} ctx - client root context.
     * @param {Name} name - the service's registered name.
     * @returns {ClientServiceMap[Name] | undefined} the service, or undefined when the host provides none.
     */
    const service = (ctx, name) => {
      try {
        return /** @type {ClientServiceMap[Name] | undefined} */ (ctx.get(name));
      } catch (error) {
        return undefined;
      }
    };

    /**
     * One error's message, whatever value was thrown.
     * @param {unknown} error - the thrown value.
     * @returns {string} its message, or the value stringified.
     */
    const messageOf = (error) => (error && typeof (/** @type {ClientServiceError} */ (error)).message === "string"
      ? /** @type {{ message: string }} */ (error).message
      : String(error));

    // ── Localization ───────────────────────────────────────────────────────
    // The panel follows the harness app's language through the client `locale`
    // service: it reads the active language and re-renders on every change. The
    // plugin ships Chinese and English catalogs (the same pair `src/messages.ts`
    // ships for the host); any other active language renders English. When the
    // service is absent — a profile without it, or the loader/browser test
    // stand-ins — the panel keeps its historical Chinese, so nothing regresses.
    //
    // Only plugin-authored text is cataloged. The doctor's per-check `detail`
    // and `remedy` stay the report's own English: they carry copy-paste commands
    // and raw evidence (see scripts/doctor.mjs), so the panel frames them with a
    // localized label rather than translating them. The understandability win is
    // the localized check title + one-line description and section name below,
    // which turn a bare id like `sandbox.bwrap-usable` into something readable.

    /** The English catalog: panel chrome, doctor framing, and per-check text. @type {Record<string, string>} */
    const en = {
      "panel.title": "WSL Environment",
      "panel.subtitle": "View WSL distro status and manage the plugin version.",
      "card.plugin": "Plugin version",
      "card.env": "Distros & environment",
      "card.access": "Windows-access workspaces",
      "btn.refresh": "Refresh",
      "btn.refreshing": "Refreshing…",
      "btn.clearAll": "Clear all",
      "btn.clear": "Clear",
      "btn.quick": "Quick check",
      "btn.quickRunning": "Quick check…",
      "btn.backgroundRunning": "Background check…",
      "btn.full": "Full diagnosis",
      "btn.fullRunning": "Full diagnosis…",
      "btn.repair": "Repair plugin state ({n})",
      "btn.repairRunning": "Repairing…",
      "btn.checkUpdate": "Check for updates",
      "btn.checkingUpdate": "Checking…",
      "btn.upgrade": "One-click upgrade",
      "btn.upgrading": "Upgrading…",
      "pill.unchecked": "Not checked",
      "pill.quickRunning": "Quick check…",
      "pill.fullRunning": "Full diagnosis…",
      "pill.fullRunningTitle": "Running the read-only full diagnosis",
      "pill.repairing": "Repairing…",
      "pill.repairingTitle": "Repairing plugin-owned state and re-verifying",
      "pill.refreshing": "Re-checking…",
      "pill.refreshingTitle": "The panel is re-checking the last result in the background",
      "pill.error": "Cannot check",
      "pill.ready": "Ready",
      "pill.blockedCount": "Blocked · {n}",
      "pill.blocked": "Blocked",
      "pill.warn": "Warnings",
      "pill.checkFailed": "Check failed",
      "pill.installedTitle": "Installed plugin version",
      "pill.upgradable": "Update {version}",
      "pill.upgradableTitle": "A new plugin version is available",
      "pill.running": "Running {version}",
      "pill.runningTitle": "Restart DSH to run the new version",
      "pill.hasUpdate": "Update available",
      "pill.current": "Up to date",
      "pill.cannotCheck": "Cannot check",
      "hint.unchecked": "Not checked yet: choose Quick check or Full diagnosis. A check may start a stopped distro.",
      "hint.checking": "Starting the distro (if stopped) and running the quick check…",
      "hint.fullChecking": "Starting the distro (if stopped) and running the read-only full diagnosis…",
      "hint.repairing": "Starting the distro (if stopped), repairing plugin-owned state and re-verifying…",
      "hint.envHelpSummary": "About checks & repair",
      "hint.envHelp": "“Quick check” verifies the first command's prerequisites; “Full diagnosis” runs the whole doctor. Both are read-only. Only after a full report finds repairable plugin-owned state (a stale session scope, a broken agent cache) does a separate “Repair plugin state” button appear; the repair re-verifies and shows before → after. Repair never installs packages or rewrites Windows configuration; other warnings are handled manually by their own remedy. A check starts a stopped distro, so it runs only on click; the page-load background re-check targets running distros only, never overwrites a “Full diagnosis” or “Repair” result, and a failure overwrites truthfully with a “background” source. “Clear” drops this distro's locally stored result and “Clear all” drops every result; neither probes nor changes a distro, but a check is needed again afterwards.",
      "hint.loading": "Loading…",
      "hint.envUnavailable": "The status route is unavailable (a Web connection is required).",
      "hint.noDistros": "No distros found.",
      "hint.findingsRepairable": "Items tagged “auto-repairable” can be handled by “Repair plugin state”; the rest need their own remedy applied manually.",
      "hint.findingsManual": "None of the items above is auto-repairable; apply each remedy manually. Auto-repair only covers stale session scopes and a broken agent cache.",
      "hint.notRun": "This was a quick check, covering only the first command's prerequisites; a full diagnosis runs {n} more (agent path, tools, network, configuration, and so on).",
      "summary.attempt": "Attempted:",
      "summary.last": "Last check:",
      "summary.unknownTime": "unknown time",
      "summary.fullRepaired": "Full diagnosis · repaired",
      "summary.full": "Full diagnosis",
      "summary.quick": "Quick check",
      "summary.source": "Source: {source}",
      "summary.sourceBackground": "background",
      "summary.sourceUser": "manual",
      "summary.cached": "cached result",
      "summary.refreshing": "Re-checking in background…",
      "summary.noChecks": "No checks to summarize",
      "summary.checkIncomplete": "The check did not complete",
      "summary.sections": "Sections:",
      "summary.noVerdict": "no verdict",
      "summary.sep": ", ",
      "status.ok": "ok",
      "status.warn": "warn",
      "status.fail": "fail",
      "status.unknown": "unknown",
      "status.info": "info",
      "status.skipped": "skipped",
      "time.now": "just now",
      "time.minutes": "{n} min ago",
      "time.hours": "{n} h ago",
      "time.days": "{n} d ago",
      "time.stamp": "{stamp} ({relative})",
      "issues.failHeading": "To fix ({n})",
      "issues.warnHeading": "Warnings ({n})",
      "issues.fixable": "auto-repairable",
      "issues.remedySep": "; ",
      "repair.heading": "Repair actions ({n})",
      "details.collapse": "Hide check details",
      "details.expand": "Show check details ({n})",
      "details.remedyPrefix": " fix: {remedy}",
      "details.groupCount": "{name} ({n})",
      "details.colStatus": "Status",
      "details.colCheck": "Check",
      "details.colResult": "Result / remedy",
      "section.host": "Host",
      "section.sandbox": "Sandbox",
      "section.session": "Session",
      "section.conf": "Config",
      "section.net": "Network",
      "section.agent": "Agent",
      "section.other": "Other",
      "section.host.desc": "Windows and global checks",
      "section.sandbox.desc": "bwrap confinement and writable roots",
      "section.session.desc": "systemd user session and scopes",
      "section.conf.desc": "WSL and plugin configuration",
      "section.net.desc": "DNS and networking",
      "section.agent.desc": "Resident agent path and smokes",
      "section.other.desc": "Checks outside the sections above",
      "mark.ok": "ok",
      "mark.warn": "warn",
      "mark.fail": "fail",
      "mark.unknown": "unknown (transport flake — rerun for a verdict)",
      "mark.skipped": "skipped",
      "mark.info": "info",
      "notice.fullRepairable": "Full diagnosis complete: {repairable} plugin-state item(s) can be repaired; click “Repair plugin state” to run them separately, and handle the other {manual} by their remedies.",
      "notice.fullManual": "Full diagnosis complete: {n} item(s) need the remedies below; no plugin state is auto-repairable.",
      "notice.fullClean": "Full diagnosis complete in {distro}; nothing to handle.",
      "notice.repairPartial": "Plugin-state repair complete: fixed {fixed} in {distro}; {remaining} still need the remedies below.",
      "notice.repairDone": "Plugin-state repair complete: fixed {fixed} in {distro}; the re-check passed.",
      "notice.repairUnverified": "Attempted {n} repair(s), but the re-check did not pass; continue with the remedies below.",
      "notice.repairNone": "No auto-repairable plugin state found; {n} item(s) need their remedies applied manually.",
      "notice.repairEmpty": "Plugin-state repair and re-check complete in {distro}.",
      "notice.repairFailed": "Plugin-state repair failed: {message}",
      "notice.clearAllDone": "Cleared every stored result ({n}); the distros need checking again.",
      "notice.clearAllEmpty": "No stored results.",
      "notice.clearOneDone": "Cleared the stored result for {distro}; check again when needed.",
      "notice.clearOneEmpty": "No stored result found for {distro}.",
      "notice.clearFailed": "Clearing stored results failed: {message}",
      "notice.switchFailed": "Switch failed: {message} (if the WSL preset is not composed, run /wsl-doctor to check)",
      "notice.httpError": "The route returned {status}",
      "plugin.loading": "Reading version info…",
      "plugin.updating": "Upgrading through the host plugin manager…",
      "plugin.refreshing": "Checking for updates…",
      "plugin.error": "The version route is unavailable: {error}",
      "plugin.errorFallback": "no response",
      "plugin.latest": "Latest stable {version}",
      "plugin.published": "published {date}",
      "plugin.incompatible": "requires a newer DSH",
      "plugin.deprecated": "deprecated: {note}",
      "plugin.current": "Up to date (checked {when})",
      "plugin.currentSimple": "Up to date",
      "plugin.unavailable": "Cannot check for updates: {reason}",
      "plugin.unavailableFallback": "the host gave no reason",
      "plugin.notChecked": "Updates not checked yet",
      "plugin.installed": "Installed {version}",
      "plugin.updateInstalled": "Currently installed {version}",
      "plugin.updatePeriod": ". ",
      "plugin.updateRunning": " (running {version})",
      "plugin.updateUnknown": "unknown",
      "plugin.updateIncompatible": "This version requires a newer DSH; upgrade DeepSeek Harness first.",
      "plugin.updateDeprecated": "This version is marked deprecated: {note}.",
      "plugin.updateUnsupported": "This host's plugin manager does not support one-click upgrade; upgrade on the Plugins page.",
      "plugin.updateSupported": "The upgrade installs and enables through the host plugin manager; refresh the page or restart DSH as prompted afterwards.",
      "plugin.bannerTitle": "Plugin version {version} available",
      "plugin.notUpdatableHint": "The current install is not a profile dependency the registry can replace (for example a linked install or a local mirror); use the Plugins page install path, or sync the local copy and restart DSH.",
      "plugin.helpSummary": "About version checks & upgrades",
      "plugin.help": "Version checks delegate to the host's plugin manager (the same source as the Plugins page): registry, deprecation marks, and DSH/peer compatibility. One-click upgrade runs only on click and never installs automatically; refresh the page or restart DSH as prompted afterwards. When automatic upgrade is unavailable, install the new version manually on the Plugins page.",
      "upgrade.applied": "Upgraded to {target}; refresh the page to load the new panel.",
      "upgrade.restart": "Installed {target}; still running {running}, effective after restarting DSH.",
      "upgrade.overridden": "Installed {target}; a higher-priority profile config overrides the bundle selection — check the config and restart DSH.",
      "upgrade.newVersion": "the new version",
      "upgrade.oldVersion": "the old version",
      "upgrade.failed": "Upgrading to {target} failed: {reason}. {tail}{builds}",
      "upgrade.hostIncomplete": "the host did not complete the upgrade",
      "upgrade.rolledBack": "Rolled back to the previous version.",
      "upgrade.rollbackFailed": "The rollback also failed: {error}; confirm the current state on the Plugins page.",
      "upgrade.removeFailed": "Removing the old version failed; confirm the current state on the Plugins page.",
      "upgrade.notInstalled": "The target version was not installed.",
      "upgrade.pendingBuilds": " Approve the dependency scripts on the Plugins page: {names}.",
      "upgrade.incomplete": "The upgrade request did not complete: {message}. The plugin may be restarting; refresh the page and confirm the version.",
      "access.empty": "No distro directories opened as Windows access.",
      "access.hint": "These distro directories open as Windows shares (9p): their sessions keep the host preset, commands run through PowerShell, and there is no Linux toolchain; the persistent in-session banner can switch back to WSL mode in one click. This list lives in auto-preset's windowsWorkspaces and can also be edited in Settings.",
      "banner.title": "This session runs in Windows host mode",
      "banner.text": "This workspace is inside WSL distro {distro} but is not using the WSL environment: commands run through Windows PowerShell, file access crosses the 9p share, and there is no Linux toolchain.",
      "banner.recorded": "This directory is recorded as “Windows access”.",
      "banner.switch": "Switch to WSL mode",
      "banner.openLater": "Open with WSL from now on",
      "banner.locked": "This session is locked to host mode; choose WSL mode when starting a new session.",
      "banner.collapse": "Collapse",
      "banner.switchedButWriteFailed": "Switched, but recording the access mode failed: {failure}",
      "banner.recordedOk": "Recorded: new sessions in this workspace will use WSL mode; this session stays in host mode.",
      "banner.writeFailed": "Write failed: {message}",
      "banner.cwdUnknown": "The working directory is unknown",
      "banner.wslFallback": "WSL",
      "badge.text": "WSL workspace open in Windows mode",
      "badge.title": "This workspace is inside WSL distro {distro}, but the session runs in Windows host mode (PowerShell, 9p share, no Linux toolchain).",
      "prompt.aria": "Choose how to open the WSL workspace",
      "prompt.title": "This folder is inside a WSL distro",
      "prompt.body": "Choose how to open it. The default is Remote WSL: commands, files, and terminals all run inside the distro.",
      "prompt.remote": "Remote WSL (recommended)",
      "prompt.windows": "Windows access (via the 9p share)",
      "prompt.foot": "Windows access opens the folder as a plain Windows share: it does not enable the distro execution environment, reads and writes cross 9p and are slower, but suit using only the Windows toolchain. The choice is recorded in the plugin config and applies to new sessions in this workspace too.",
      "menu.open": "Open in VS Code (WSL)",
      "menu.openFailed": "Opening in VS Code failed",
      "menu.openHttpFailed": "Open failed (HTTP {status})",
      "service.settingsUnavailable": "The settings service is unavailable",
      "service.autoPresetUnwritable": "The auto-preset config is not writable (or not composed)",
      "service.settingsWriteRefused": "The settings write was refused",
      "service.sessionsUnavailable": "The session service is unavailable",
      "service.presetSwitchFailed": "The preset switch failed",
      "service.presetListFailed": "Cannot read the preset roster",
      "service.hostDefaultMissing": "The host default preset was not found",
      "check.host.platform.title": "Windows and WSL",
      "check.host.platform.desc": "The Windows build and WSL version the host runs.",
      "check.host.distros.title": "Installed distros",
      "check.host.distros.desc": "The distros WSL reports as installed.",
      "check.host.disk.title": "Host disk",
      "check.host.disk.desc": "Free space on the Windows drive holding the distro.",
      "check.peers.versions.title": "Peer versions",
      "check.peers.versions.desc": "The resolved @deepseek-ai peer packages against the plugin's ranges.",
      "check.git.win-safe.title": "Windows git trust",
      "check.git.win-safe.desc": "Whether Windows git trusts the \\\\wsl.localhost share (safe.directory).",
      "check.distro.present.title": "Distro present",
      "check.distro.present.desc": "Whether the configured distro is actually installed.",
      "check.distro.reachable.title": "Distro reachable",
      "check.distro.reachable.desc": "Whether wsl.exe can run a command in the distro.",
      "check.distro.identity.title": "Login shell and home",
      "check.distro.identity.desc": "The default user's shell and home directory inside the distro.",
      "check.distro.wsl-mode.title": "WSL mode",
      "check.distro.wsl-mode.desc": "Whether the distro runs under WSL 2 (vs WSL 1).",
      "check.distro.unc.title": "Windows share",
      "check.distro.unc.desc": "Whether the \\\\wsl.localhost UNC share for the distro is reachable.",
      "check.distro.clock.title": "Clock",
      "check.distro.clock.desc": "Clock skew between the distro and the Windows host.",
      "check.distro.disk.title": "Disk",
      "check.distro.disk.desc": "Free space inside the distro's filesystem.",
      "check.distro.dns.title": "DNS",
      "check.distro.dns.desc": "Whether /etc/resolv.conf exists and name resolution works.",
      "check.distro.wsl-conf-boot.title": "/etc/wsl.conf [boot]",
      "check.distro.wsl-conf-boot.desc": "Whether systemd is enabled as PID 1 in the distro.",
      "check.distro.wsl-conf-interop.title": "/etc/wsl.conf [interop]",
      "check.distro.wsl-conf-interop.desc": "Windows interop and appendWindowsPath settings.",
      "check.distro.wsl-conf-automount.title": "/etc/wsl.conf [automount]",
      "check.distro.wsl-conf-automount.desc": "How Windows drives are automounted inside the distro.",
      "check.sandbox.bwrap.title": "bubblewrap",
      "check.sandbox.bwrap.desc": "Whether the bwrap sandbox binary is installed in the distro.",
      "check.sandbox.bwrap-usable.title": "bubblewrap usability",
      "check.sandbox.bwrap-usable.desc": "Whether bwrap can actually run a confined profile (kernel namespaces).",
      "check.sandbox.deny-reads.title": "Hidden paths",
      "check.sandbox.deny-reads.desc": "Whether denyReads is synced across wsl-shell, wsl-fs, and subprocess-wsl with its command-plane prerequisites.",
      "check.sandbox.isolation.title": "Socket isolation",
      "check.sandbox.isolation.desc": "Whether the agent socket is isolated from the confined command.",
      "check.sandbox.grants.title": "Writable roots",
      "check.sandbox.grants.desc": "Which roots the sandbox binds read-write for the session.",
      "check.session.systemd.title": "systemd as PID 1",
      "check.session.systemd.desc": "Whether systemd runs as PID 1, required for session scopes.",
      "check.session.user-manager.title": "systemd user manager",
      "check.session.user-manager.desc": "Whether a systemd user manager is reachable for the login user.",
      "check.session.systemd-run.title": "systemd-run",
      "check.session.systemd-run.desc": "Whether systemd-run is present to create session scopes.",
      "check.session.linger.title": "Linger",
      "check.session.linger.desc": "Whether the user manager outlives the login session (lingering).",
      "check.runtime.scopes.title": "Session scopes",
      "check.runtime.scopes.desc": "Checks whether past sessions left process groups (systemd scopes) uncleaned. Result meanings: “no leftover” = nothing to clean, normal; “N in use” = N active groups; “N leftover/stale” = N stale groups the repair can sweep.",
      "check.config.effective.title": "Effective configuration",
      "check.config.effective.desc": "The plugin rows and values this profile actually composes.",
      "check.config.deprecated.title": "Deprecated keys",
      "check.config.deprecated.desc": "Config keys that are deprecated and should be migrated.",
      "check.config.preset-trap.title": "Nested row patches",
      "check.config.preset-trap.desc": "Preset/include nesting that can silently shadow plugin rows.",
      "check.config.wslconfig.title": ".wslconfig",
      "check.config.wslconfig.desc": "The global Windows .wslconfig settings affecting the distro.",
      "check.agent.native.title": "Native agent",
      "check.agent.native.desc": "Whether the native resident agent binary is usable for this arch.",
      "check.agent.cache.title": "Agent cache",
      "check.agent.cache.desc": "The extracted agent cache under ~/.cache/dsh-wsl/agent.",
      "check.agent.handshake.title": "Agent handshake",
      "check.agent.handshake.desc": "Whether the resident agent completes its protocol handshake.",
      "check.agent.home-writable.title": "Home writability",
      "check.agent.home-writable.desc": "Whether the distro home is writable for the agent cache.",
      "check.functional.exec.title": "Smoke: EXEC",
      "check.functional.exec.desc": "A real command through the resident agent's EXEC path.",
      "check.functional.fs.title": "Smoke: FSB batch",
      "check.functional.fs.desc": "A real filesystem batch through the agent's FSB path.",
      "check.functional.native.title": "Smoke: native agent",
      "check.functional.native.desc": "A real command through the native resident agent.",
      "check.functional.sandbox.title": "Smoke: confined profile",
      "check.functional.sandbox.desc": "A real command under the bwrap confined profile.",
      "check.providers.takeover.title": "WSL service takeovers",
      "check.providers.takeover.desc": "Whether the plugin's providers took over the shipped services.",
      "check.tools.rg.title": "ripgrep (rg)",
      "check.tools.rg.desc": "Optional: the fs-search tool; missing it falls back to shell grep.",
      "check.tools.git.title": "git",
      "check.tools.git.desc": "Optional: change review; missing it falls back to file-tool edits.",
      "check.tools.inotifywait.title": "inotifywait",
      "check.tools.inotifywait.desc": "Optional: the file watcher; missing it falls back to polling.",
      "check.fix.scopes.title": "Swept stale scopes",
      "check.fix.scopes.desc": "The repair stopped stale session scopes and re-counted them.",
      "check.fix.cache.title": "Purged the agent cache",
      "check.fix.cache.desc": "The repair purged the broken agent cache and re-inventoried it.",
      "check.fix.git-trust.title": "Git trust whitelist",
      "check.fix.git-trust.desc": "The repair added the WSL share to Windows git safe.directory.",
      "check.fix.install.title": "Package installation",
      "check.fix.install.desc": "The repair installed missing packages (only with --install).",
    };

    /** The Chinese catalog; every key mirrors `en`. @type {Record<string, string>} */
    const zh = {
      "panel.title": "WSL 环境",
      "panel.subtitle": "查看 WSL 发行版状态并管理插件版本。",
      "card.plugin": "插件版本",
      "card.env": "发行版与环境状态",
      "card.access": "Windows 访问工作区",
      "btn.refresh": "刷新",
      "btn.refreshing": "刷新中…",
      "btn.clearAll": "清除全部",
      "btn.clear": "清除",
      "btn.quick": "快速检查",
      "btn.quickRunning": "快速检查中…",
      "btn.backgroundRunning": "后台检查中…",
      "btn.full": "完整诊断",
      "btn.fullRunning": "完整诊断中…",
      "btn.repair": "修复插件状态（{n}）",
      "btn.repairRunning": "修复中…",
      "btn.checkUpdate": "检查更新",
      "btn.checkingUpdate": "检查中…",
      "btn.upgrade": "一键升级",
      "btn.upgrading": "升级中…",
      "pill.unchecked": "未检查",
      "pill.quickRunning": "快速检查中…",
      "pill.fullRunning": "完整诊断中…",
      "pill.fullRunningTitle": "正在运行只读的完整诊断",
      "pill.repairing": "修复中…",
      "pill.repairingTitle": "正在修复插件自有状态并复检",
      "pill.refreshing": "复核中…",
      "pill.refreshingTitle": "面板正在后台复核上次结果",
      "pill.error": "无法检查",
      "pill.ready": "正常",
      "pill.blockedCount": "异常 · {n} 项",
      "pill.blocked": "异常",
      "pill.warn": "有告警",
      "pill.checkFailed": "检查失败",
      "pill.installedTitle": "已安装的插件版本",
      "pill.upgradable": "可升级 {version}",
      "pill.upgradableTitle": "发现新的插件版本",
      "pill.running": "运行中 {version}",
      "pill.runningTitle": "重启 DSH 后运行新版本",
      "pill.hasUpdate": "有更新",
      "pill.current": "已是最新",
      "pill.cannotCheck": "无法检查",
      "hint.unchecked": "尚未检查：选择快速检查或完整诊断。检查可能启动已停止的发行版。",
      "hint.checking": "正在启动发行版（若已停止）并运行快速检查…",
      "hint.fullChecking": "正在启动发行版（若已停止）并运行只读的完整诊断…",
      "hint.repairing": "正在启动发行版（若已停止），修复插件自有状态并复检…",
      "hint.envHelpSummary": "检查与修复说明",
      "hint.envHelp": "“快速检查”验证首条命令的前置项；“完整诊断”运行完整 doctor，二者均只读。完整诊断发现可修复的插件自有状态（残留 session scope、损坏的 agent 缓存）后，才显示独立的“修复插件状态”按钮；修复后复检并显示 before→after。修复不安装软件包、不改写 Windows 配置；其余告警按各自处理办法手动处理。检查会启动已停止的发行版，所以只在点击时执行；页面加载的后台复核只针对正在运行的发行版，不会覆盖“完整诊断”和“修复”的结果，失败会按实际观测覆盖并标为“后台”来源。“清除”删除该发行版本机保存的检测结果，“清除全部”清空所有结果；两者都不探测、不修改发行版，但清除后需再次检查。",
      "hint.loading": "加载中…",
      "hint.envUnavailable": "状态接口不可用（需要 Web 连接）。",
      "hint.noDistros": "没有发现发行版。",
      "hint.findingsRepairable": "标有“可自动修复”的项可由“修复插件状态”处理；其余项目需按处理办法手动处理。",
      "hint.findingsManual": "以上项目没有可自动修复项，需按各自处理办法手动处理。自动修复只覆盖残留 session scope 与损坏的 agent 缓存。",
      "hint.notRun": "本次是快速检查，只覆盖首条命令的前置项；完整诊断还会运行 {n} 项（agent 链路、工具、网络、配置等）。",
      "summary.attempt": "尝试检查：",
      "summary.last": "上次检查：",
      "summary.unknownTime": "时间未知",
      "summary.fullRepaired": "完整诊断 · 已修复",
      "summary.full": "完整诊断",
      "summary.quick": "快速检查",
      "summary.source": "来源：{source}",
      "summary.sourceBackground": "后台",
      "summary.sourceUser": "手动",
      "summary.cached": "缓存结果",
      "summary.refreshing": "后台复核中…",
      "summary.noChecks": "没有可汇总的检查项",
      "summary.checkIncomplete": "检查未能完成",
      "summary.sections": "分区：",
      "summary.noVerdict": "无结论",
      "summary.sep": "、",
      "status.ok": "通过",
      "status.warn": "告警",
      "status.fail": "失败",
      "status.unknown": "未知",
      "status.info": "信息",
      "status.skipped": "跳过",
      "time.now": "刚刚",
      "time.minutes": "{n} 分钟前",
      "time.hours": "{n} 小时前",
      "time.days": "{n} 天前",
      "time.stamp": "{stamp}（{relative}）",
      "issues.failHeading": "待修项（{n}）",
      "issues.warnHeading": "告警（{n}）",
      "issues.fixable": "可自动修复",
      "issues.remedySep": "；",
      "repair.heading": "修复动作（{n}）",
      "details.collapse": "收起检查详情",
      "details.expand": "查看检查详情（{n} 项）",
      "details.remedyPrefix": " 处理：{remedy}",
      "details.groupCount": "{name}（{n}）",
      "details.colStatus": "状态",
      "details.colCheck": "检查项",
      "details.colResult": "结果 / 处理",
      "section.host": "宿主",
      "section.sandbox": "沙箱",
      "section.session": "会话",
      "section.conf": "配置",
      "section.net": "网络",
      "section.agent": "Agent",
      "section.other": "其他",
      "section.host.desc": "Windows 与全局检查",
      "section.sandbox.desc": "bwrap 隔离与可写根",
      "section.session.desc": "systemd 用户会话与 scope",
      "section.conf.desc": "WSL 与插件配置",
      "section.net.desc": "DNS 与网络",
      "section.agent.desc": "驻留 agent 链路与冒烟",
      "section.other.desc": "未归入上述分区的检查",
      "mark.ok": "通过",
      "mark.warn": "告警",
      "mark.fail": "失败",
      "mark.unknown": "未知（传输抖动——重跑以获得裁决）",
      "mark.skipped": "跳过",
      "mark.info": "信息",
      "notice.fullRepairable": "完整诊断完成：发现 {repairable} 项插件状态可修复；点击“修复插件状态”可单独执行，其他 {manual} 项按处理办法手动处理。",
      "notice.fullManual": "完整诊断完成：发现 {n} 项需按下方处理办法处理；没有可自动修复的插件状态。",
      "notice.fullClean": "已在 {distro} 完成完整诊断，未发现待处理项。",
      "notice.repairPartial": "插件状态修复完成：已在 {distro} 修复 {fixed} 项；仍有 {remaining} 项需按下方处理办法手动处理。",
      "notice.repairDone": "插件状态修复完成：已在 {distro} 修复 {fixed} 项；复检通过。",
      "notice.repairUnverified": "已尝试修复 {n} 项，但复检未通过；请按下方处理办法继续处理。",
      "notice.repairNone": "未发现可自动修复的插件状态；{n} 项需按下方处理办法手动处理。",
      "notice.repairEmpty": "已在 {distro} 完成插件状态修复与复检。",
      "notice.repairFailed": "插件状态修复失败：{message}",
      "notice.clearAllDone": "已清除全部检测结果（{n} 项）；发行版需要再次检查。",
      "notice.clearAllEmpty": "没有已保存的检测结果。",
      "notice.clearOneDone": "已清除 {distro} 的检测结果；需要时可再次检查。",
      "notice.clearOneEmpty": "没有找到 {distro} 已保存的检测结果。",
      "notice.clearFailed": "清除检测结果失败：{message}",
      "notice.switchFailed": "切换失败：{message}（若 WSL preset 未装配，请运行 /wsl-doctor 检查）",
      "notice.httpError": "接口返回 {status}",
      "plugin.loading": "正在读取版本信息…",
      "plugin.updating": "正在通过宿主插件管理器升级…",
      "plugin.refreshing": "正在检查更新…",
      "plugin.error": "版本接口不可用：{error}",
      "plugin.errorFallback": "未响应",
      "plugin.latest": "最新稳定版 {version}",
      "plugin.published": "发布于 {date}",
      "plugin.incompatible": "需要更高的 DSH 版本",
      "plugin.deprecated": "已弃用：{note}",
      "plugin.current": "已是最新（检查于 {when}）",
      "plugin.currentSimple": "已是最新",
      "plugin.unavailable": "无法检查更新：{reason}",
      "plugin.unavailableFallback": "宿主未提供原因",
      "plugin.notChecked": "尚未检查更新",
      "plugin.installed": "已安装 {version}",
      "plugin.updateInstalled": "当前安装 {version}",
      "plugin.updatePeriod": "。",
      "plugin.updateRunning": "（运行中 {version}）",
      "plugin.updateUnknown": "未知",
      "plugin.updateIncompatible": "该版本要求更高的 DSH，请先升级 DeepSeek Harness。",
      "plugin.updateDeprecated": "该版本已被标记为弃用：{note}。",
      "plugin.updateUnsupported": "当前宿主的插件管理器不支持一键升级；请在 Plugins 页升级。",
      "plugin.updateSupported": "升级通过宿主插件管理器安装并启用；完成后按提示刷新页面或重启 DSH。",
      "plugin.bannerTitle": "插件新版本 {version} 可用",
      "plugin.notUpdatableHint": "当前安装不是可由 registry 替换的 profile 依赖（例如链接安装或本地镜像）；请改用 Plugins 页的安装路径，或同步本地副本后重启 DSH。",
      "plugin.helpSummary": "版本检查与升级说明",
      "plugin.help": "版本检查委托给宿主的插件管理器（与 Plugins 页同源）：读取 registry、弃用标记与 DSH/peer 兼容性。一键升级只在点击后执行，不会自动安装；完成后按提示刷新页面或重启 DSH。无法自动升级时，请在 Plugins 页手动安装新版本。",
      "upgrade.applied": "已升级到 {target}；刷新页面后加载新版本的面板。",
      "upgrade.restart": "已安装 {target}；当前仍运行 {running}，重启 DSH 后生效。",
      "upgrade.overridden": "已安装 {target}；profile 中更高优先级的配置覆盖了 bundle 选择，请检查配置后重启 DSH。",
      "upgrade.newVersion": "新版本",
      "upgrade.oldVersion": "旧版本",
      "upgrade.failed": "升级到 {target} 失败：{reason}。{tail}{builds}",
      "upgrade.hostIncomplete": "宿主未完成升级",
      "upgrade.rolledBack": "已回滚到原版本。",
      "upgrade.rollbackFailed": "回滚也失败：{error}；请在 Plugins 页确认当前状态。",
      "upgrade.removeFailed": "移除旧版本失败；请在 Plugins 页确认当前状态。",
      "upgrade.notInstalled": "未安装目标版本。",
      "upgrade.pendingBuilds": " 需在 Plugins 页批准依赖脚本：{names}。",
      "upgrade.incomplete": "升级请求未完成：{message}。插件可能正在重启；请刷新页面后确认版本。",
      "access.empty": "没有以 Windows 访问方式打开的发行版目录。",
      "access.hint": "这些发行版目录按 Windows 共享（9p）打开：其中的会话保留宿主 preset，命令走 PowerShell，没有 Linux 工具链；会话内的常驻警示条可一键切回 WSL 模式。此列表存放在 auto-preset 的 windowsWorkspaces 中，也可在设置里修改。",
      "banner.title": "当前会话运行在 Windows 宿主模式",
      "banner.text": "此工作区在 WSL 发行版 {distro} 内，但没有使用 WSL 环境：命令走 Windows PowerShell，文件访问经 9p 共享，没有 Linux 工具链。",
      "banner.recorded": "该目录记录为“Windows 访问”。",
      "banner.switch": "切换为 WSL 模式",
      "banner.openLater": "以后用 WSL 打开",
      "banner.locked": "本会话已固定为宿主模式；新建会话时选择 WSL 模式。",
      "banner.collapse": "收起",
      "banner.switchedButWriteFailed": "已切换，但写入访问方式失败：{failure}",
      "banner.recordedOk": "已记录：本工作区新开的会话将使用 WSL 模式；本会话仍保持宿主模式。",
      "banner.writeFailed": "写入失败：{message}",
      "banner.cwdUnknown": "工作目录未知",
      "banner.wslFallback": "WSL",
      "badge.text": "WSL工作区正以Windows模式打开",
      "badge.title": "此工作区在 WSL 发行版 {distro} 内，但当前会话运行在 Windows 宿主模式（PowerShell、9p 共享，没有 Linux 工具链）。",
      "prompt.aria": "选择 WSL 工作区的打开方式",
      "prompt.title": "这个文件夹在 WSL 发行版内",
      "prompt.body": "选择打开方式。默认 Remote WSL：命令、文件与终端都在发行版内运行。",
      "prompt.remote": "Remote WSL（推荐）",
      "prompt.windows": "Windows 访问（经 9p 共享）",
      "prompt.foot": "Windows 访问把该文件夹当作普通 Windows 共享打开：不启用发行版执行环境，读写经过 9p，较慢，但适合只想用 Windows 工具链的场景。选择会记录到插件配置，之后在该工作区新建的会话同样生效。",
      "menu.open": "在 VS Code 中打开（WSL）",
      "menu.openFailed": "在 VS Code 中打开失败",
      "menu.openHttpFailed": "打开失败（HTTP {status}）",
      "service.settingsUnavailable": "设置服务不可用",
      "service.autoPresetUnwritable": "auto-preset 配置不可写（或未装配）",
      "service.settingsWriteRefused": "设置写入被拒绝",
      "service.sessionsUnavailable": "会话服务不可用",
      "service.presetSwitchFailed": "preset 切换失败",
      "service.presetListFailed": "无法读取 preset 清单",
      "service.hostDefaultMissing": "找不到宿主默认 preset",
      "check.host.platform.title": "Windows 与 WSL",
      "check.host.platform.desc": "宿主运行的 Windows 版本与 WSL 版本。",
      "check.host.distros.title": "已安装发行版",
      "check.host.distros.desc": "WSL 报告为已安装的发行版。",
      "check.host.disk.title": "宿主磁盘",
      "check.host.disk.desc": "承载发行版的 Windows 驱动器剩余空间。",
      "check.peers.versions.title": "Peer 版本",
      "check.peers.versions.desc": "已解析的 @deepseek-ai peer 包与插件声明范围的对照。",
      "check.git.win-safe.title": "Windows git 信任",
      "check.git.win-safe.desc": "Windows git 是否信任 \\\\wsl.localhost 共享（safe.directory）。",
      "check.distro.present.title": "发行版存在",
      "check.distro.present.desc": "配置的发行版是否确实已安装。",
      "check.distro.reachable.title": "发行版可达",
      "check.distro.reachable.desc": "wsl.exe 能否在该发行版中运行命令。",
      "check.distro.identity.title": "登录 shell 与 home",
      "check.distro.identity.desc": "发行版内默认用户的 shell 与 home 目录。",
      "check.distro.wsl-mode.title": "WSL 模式",
      "check.distro.wsl-mode.desc": "该发行版运行于 WSL 2（还是 WSL 1）。",
      "check.distro.unc.title": "Windows 共享",
      "check.distro.unc.desc": "该发行版的 \\\\wsl.localhost UNC 共享是否可达。",
      "check.distro.clock.title": "时钟",
      "check.distro.clock.desc": "发行版与 Windows 宿主之间的时钟偏差。",
      "check.distro.disk.title": "磁盘",
      "check.distro.disk.desc": "发行版文件系统内的剩余空间。",
      "check.distro.dns.title": "DNS",
      "check.distro.dns.desc": "/etc/resolv.conf 是否存在以及域名解析是否正常。",
      "check.distro.wsl-conf-boot.title": "/etc/wsl.conf [boot]",
      "check.distro.wsl-conf-boot.desc": "发行版是否启用 systemd 作为 PID 1。",
      "check.distro.wsl-conf-interop.title": "/etc/wsl.conf [interop]",
      "check.distro.wsl-conf-interop.desc": "Windows 互操作与 appendWindowsPath 设置。",
      "check.distro.wsl-conf-automount.title": "/etc/wsl.conf [automount]",
      "check.distro.wsl-conf-automount.desc": "Windows 驱动器在发行版内的自动挂载方式。",
      "check.sandbox.bwrap.title": "bubblewrap 沙箱程序",
      "check.sandbox.bwrap.desc": "发行版内是否安装了 bwrap 沙箱程序。",
      "check.sandbox.bwrap-usable.title": "bubblewrap 可用性",
      "check.sandbox.bwrap-usable.desc": "bwrap 能否真正运行受限 profile（内核命名空间）。",
      "check.sandbox.deny-reads.title": "隐藏路径",
      "check.sandbox.deny-reads.desc": "denyReads 是否在 wsl-shell、wsl-fs 与 subprocess-wsl 间同步，且满足命令面前置条件。",
      "check.sandbox.isolation.title": "套接字隔离",
      "check.sandbox.isolation.desc": "agent 套接字是否与受限命令隔离。",
      "check.sandbox.grants.title": "可写根",
      "check.sandbox.grants.desc": "沙箱为本会话以读写方式绑定的根目录。",
      "check.session.systemd.title": "systemd 作为 PID 1",
      "check.session.systemd.desc": "systemd 是否作为 PID 1 运行（会话 scope 所需）。",
      "check.session.user-manager.title": "systemd 用户管理器",
      "check.session.user-manager.desc": "登录用户是否有可达的 systemd 用户管理器。",
      "check.session.systemd-run.title": "systemd-run",
      "check.session.systemd-run.desc": "是否存在用于创建会话 scope 的 systemd-run。",
      "check.session.linger.title": "Linger",
      "check.session.linger.desc": "用户管理器是否在登录会话结束后继续存活（lingering）。",
      "check.runtime.scopes.title": "会话 scope",
      "check.runtime.scopes.desc": "检查过往会话有没有留下没清理的进程分组（systemd scope）。结果含义：no leftover＝没有残留，正常、无需处理；N in use＝有 N 个正在使用的分组；N leftover/stale＝有 N 个残留，可用「修复插件状态」清理。",
      "check.config.effective.title": "生效配置",
      "check.config.effective.desc": "本 profile 实际装配的插件行与取值。",
      "check.config.deprecated.title": "已弃用键",
      "check.config.deprecated.desc": "已弃用、应迁移的配置键。",
      "check.config.preset-trap.title": "嵌套行补丁",
      "check.config.preset-trap.desc": "可能静默遮蔽插件行的 preset/include 嵌套。",
      "check.config.wslconfig.title": ".wslconfig",
      "check.config.wslconfig.desc": "影响发行版的全局 Windows .wslconfig 设置。",
      "check.agent.native.title": "Native agent",
      "check.agent.native.desc": "本架构下 native 驻留 agent 二进制是否可用。",
      "check.agent.cache.title": "Agent 缓存",
      "check.agent.cache.desc": "~/.cache/dsh-wsl/agent 下已解包的 agent 缓存。",
      "check.agent.handshake.title": "Agent 握手",
      "check.agent.handshake.desc": "驻留 agent 是否完成协议握手。",
      "check.agent.home-writable.title": "Home 可写性",
      "check.agent.home-writable.desc": "发行版 home 是否可写以存放 agent 缓存。",
      "check.functional.exec.title": "冒烟：EXEC",
      "check.functional.exec.desc": "经驻留 agent EXEC 链路运行的一条真实命令。",
      "check.functional.fs.title": "冒烟：FSB 批处理",
      "check.functional.fs.desc": "经 agent FSB 链路运行的一次真实文件系统批处理。",
      "check.functional.native.title": "冒烟：native agent",
      "check.functional.native.desc": "经 native 驻留 agent 运行的一条真实命令。",
      "check.functional.sandbox.title": "冒烟：受限 profile",
      "check.functional.sandbox.desc": "在 bwrap 受限 profile 下运行的一条真实命令。",
      "check.providers.takeover.title": "WSL 服务接管",
      "check.providers.takeover.desc": "插件 provider 是否已接管随包服务。",
      "check.tools.rg.title": "ripgrep（rg）",
      "check.tools.rg.desc": "可选：fs-search 工具；缺失时回退到 shell grep。",
      "check.tools.git.title": "git",
      "check.tools.git.desc": "可选：变更审阅；缺失时回退到文件工具编辑。",
      "check.tools.inotifywait.title": "inotifywait",
      "check.tools.inotifywait.desc": "可选：文件监视器；缺失时回退到轮询。",
      "check.fix.scopes.title": "清扫残留 scope",
      "check.fix.scopes.desc": "修复停止残留会话 scope 并重新计数。",
      "check.fix.cache.title": "清理 agent 缓存",
      "check.fix.cache.desc": "修复清理损坏的 agent 缓存并重新盘点。",
      "check.fix.git-trust.title": "Git 信任白名单",
      "check.fix.git-trust.desc": "修复将 WSL 共享加入 Windows git safe.directory。",
      "check.fix.install.title": "软件包安装",
      "check.fix.install.desc": "修复安装缺失软件包（仅在 --install 时）。",
    };

    /**
     * Render one catalog template in a dictionary, substituting `{name}` params.
     * A key the dictionary lacks falls back to English, then to the key itself,
     * so a missing translation never blanks the UI.
     * @param {Record<string, string>} dict - the active dictionary.
     * @param {string} key - the catalog key.
     * @param {Record<string, unknown>} [params] - the template params.
     * @returns {string} the rendered text.
     */
    const renderTemplate = (dict, key, params) => {
      const template = dict[key] ?? en[key] ?? key;
      return template.replace(/\{(\w+)\}/g, (match, /** @type {string} */ name) => {
        const value = params === undefined ? undefined : params[name];
        return value === undefined ? match : String(value);
      });
    };

    /**
     * Map the harness active language onto a shipped catalog: `zh*` renders
     * Chinese, everything else English (the plugin ships only en/zh).
     * @param {string} active - the locale service's active language id.
     * @returns {Record<string, string>} the dictionary to render in.
     */
    const dictFor = (active) => (/^zh/iu.test(active) ? zh : en);

    /**
     * A translate function for the current language, without a subscription.
     * Used where a hook is not available (the session-header menu resolve).
     * @param {ClientServiceHost} ctx - client root context.
     * @returns {ClientTranslate} the translate function.
     */
    const makeT = (ctx) => {
      const locale = service(ctx, "locale");
      const dict = dictFor(locale === undefined ? "zh" : locale.getLocale().active);
      return (key, params) => renderTemplate(dict, key, params);
    };

    /**
     * A translate function that follows the harness locale: it re-renders the
     * calling component on every language change. Without the locale service it
     * keeps the historical Chinese so the loader/browser stand-ins do not drift.
     * @param {ClientServiceHost} ctx - client root context.
     * @returns {ClientTranslate} the translate function.
     */
    const useTranslate = (ctx) => {
      const locale = service(ctx, "locale");
      const [, setRevision] = useState(0);
      useEffect(() => {
        if (locale === undefined) return undefined;
        return locale.subscribe(() => { setRevision((previous) => previous + 1); });
      }, [locale]);
      const dict = dictFor(locale === undefined ? "zh" : locale.getLocale().active);
      return (key, params) => renderTemplate(dict, key, params);
    };

    /**
     * The localized title for a check id. A catalog miss renders the key itself,
     * so that case falls back to the report's own title (or the id) instead of
     * leaking a raw `check.…title` key into the panel.
     * @param {ClientTranslate} t - the active translate function.
     * @param {string} id - the check id.
     * @param {string} [fallback] - the report's title, when it carries one.
     * @returns {string} the localized title, or the fallback/id.
     */
    const checkTitle = (t, id, fallback) => {
      const key = `check.${id}.title`;
      const text = t(key);
      return text === key ? (fallback ?? id) : text;
    };

    /**
     * The localized one-line description for a check id, or "" when the catalog
     * has no entry (an unknown id stays understandable through its title alone).
     * @param {ClientTranslate} t - the active translate function.
     * @param {string} id - the check id.
     * @returns {string} the description, or empty.
     */
    const checkDesc = (t, id) => {
      const key = `check.${id}.desc`;
      const text = t(key);
      return text === key ? "" : text;
    };

    /**
     * The localized section name, falling back to the raw id for an unknown one.
     * @param {ClientTranslate} t - the active translate function.
     * @param {string} section - the doctor section id.
     * @returns {string} the localized name.
     */
    const sectionName = (t, section) => {
      const key = `section.${section}`;
      const text = t(key);
      return text === key ? section : text;
    };

    /** @type {(value: unknown) => value is string} */
    const isWslUnc = (value) => typeof value === "string" && UNC_RE.test(value);

    /**
     * @param {string} value - a workspace path.
     * @returns {string} the comparable form: separators unified, trailing ones dropped, lowercased.
     */
    const normalize = (value) => value.trim().replace(/[\\/]+$/, "").replace(/\//g, "\\").toLowerCase();

    /**
     * @param {unknown} a - one path.
     * @param {unknown} b - the other path.
     * @returns {boolean} whether both are strings naming the same path.
     */
    const samePath = (a, b) => typeof a === "string" && typeof b === "string" && normalize(a) === normalize(b);

    /**
     * Fetch one exact route and decode its JSON answer.
     * @template Reply
     * @param {string} path - the route's absolute path.
     * @param {string} query - the query string, including `?`, or empty.
     * @param {string} [method] - `GET` to read, `POST` to act, `DELETE` to clear.
     * @param {ClientTranslate} [t] - localizes the transport fallback when the body carries no error.
     * @returns {Promise<Reply>} the decoded body.
     * @throws with the route's own error message. The status routes answer a
     *   string `error`; the plugin route answers a structured one, which this
     *   transport has never rendered as anything but its string form.
     */
    const jsonRequest = async (path, query, method = "GET", t) => {
      const answer = await fetch(path + (query ?? ""), method === "GET"
        ? { method }
        : { method, headers: { "content-type": "application/json" } });
      const body = /** @type {Reply} */ (await answer.json().catch(() => ({})));
      const fallback = t === undefined ? `HTTP ${answer.status}` : t("notice.httpError", { status: answer.status });
      if (!answer.ok) throw new Error(/** @type {{ error?: string }} */ (body).error ?? fallback);
      return body;
    };

    /**
     * The doctor route: list/quick/full read-only checks on GET, the explicit
     * plugin-owned repair on POST, and clearing stored results on DELETE.
     * @param {string} query - the query string, including `?`, or empty.
     * @param {string} [method] - `GET` for a check, `POST` for repair,
     *   `DELETE` to clear one distro's result (named by `distro`) or all.
     * @param {ClientTranslate} [t] - localizes the transport fallback.
     * @returns {Promise<ClientStatusReply>} the decoded body.
     */
    const statusRequest = (query, method = "GET", t) => jsonRequest(STATUS_PATH, query, method, t);

    /**
     * The plugin version route: read on GET, confirmed one-click upgrade on POST.
     * @param {string} query - the query string, including `?`, or empty.
     * @param {string} [method] - `GET` for a check, `POST` for the upgrade.
     * @param {ClientTranslate} [t] - localizes the transport fallback.
     * @returns {Promise<ClientPluginReply>} the decoded body.
     */
    const pluginRequest = (query, method = "GET", t) => jsonRequest(PLUGIN_UPDATE_PATH, query, method, t);

    // ── Access-mode records ────────────────────────────────────────────────
    // The choice lives in the auto-preset row so the host can honor it without
    // a plugin-specific client Remote (the Client Remote assembly fixes its
    // namespaces at build time). Settings reads/writes go through the shipped
    // namespace.

    /**
     * Find the auto-preset settings view and its Windows-access paths.
     * @param {ClientSettingsReply} describe - the `settings.describe` answer.
     * @returns {{ entry: ClientSettingsNamespace, paths: string[], preset: string } | undefined} the namespace view and the paths it currently carries.
     */
    const accessViewOf = (describe) => {
      if (!describe || describe.ok !== true) return undefined;
      const value = describe.value;
      if (!value || value.writable !== true || !Array.isArray(value.namespaces)) return undefined;
      // The composed entry id is the patch row id (`auto-preset`); a profile that
      // nests the bundle under an include may qualify it, so accept that shape too.
      const entry = value.namespaces.find((row) => row
        && (row.ns === AUTO_PRESET_ENTRY || row.ns.endsWith("/" + AUTO_PRESET_ENTRY)));
      if (entry === undefined) return undefined;
      const configured = /** @type {unknown[]} */ (entry.value && Array.isArray(entry.value[WINDOWS_FIELD]) ? entry.value[WINDOWS_FIELD] : []);
      // The row's `preset` field is the preset auto-preset adopts for distro
      // workspaces; the reminder compares the session's projection against it.
      const preset = entry.value && typeof entry.value.preset === "string" ? entry.value.preset : "";
      return { entry, paths: /** @type {string[]} */ (configured.filter((path) => typeof path === "string")), preset };
    };

    /**
     * Read the current Windows-access paths and the target preset.
     * @param {ClientServiceHost} ctx - client root context.
     * @returns {Promise<ClientAccessRead>} `{ ok: true, paths, preset }`, or the reason the record is unavailable.
     */
    const readAccess = async (ctx) => {
      const t = makeT(ctx);
      const settings = service(ctx, "remote.settings");
      if (settings === undefined) return { ok: false, message: t("service.settingsUnavailable") };
      const describe = await settings.describe();
      const view = accessViewOf(describe);
      if (view === undefined) return { ok: false, message: t("service.autoPresetUnwritable") };
      return { ok: true, paths: view.paths, preset: view.preset };
    };

    /**
     * Persist a complete Windows-access list.
     * @param {ClientServiceHost} ctx - client root context.
     * @param {string[]} paths - the new list.
     * @returns {Promise<string | undefined>} `undefined` on success, or the failure message.
     */
    const writeAccess = async (ctx, paths) => {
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

    // ── The host-mode reminder ─────────────────────────────────────────────
    // A distro workspace can run the host preset without the operator meaning
    // to: it was recorded as Windows access (9p), the session began before
    // auto-preset could switch it, or the profile composes no WSL preset. In
    // each case the session runs PowerShell with 9p file access while its path
    // still says "WSL"; the composer dock carries a persistent warning with the
    // fix that actually applies, and the session header keeps a quiet badge after
    // the warning is collapsed.

    /** The preset auto-preset adopts when the row does not name one. */
    const PRESET_FALLBACK = "wsl";

    /**
     * Whether a workspace is one of the recorded Windows-access directories or
     * below one (whole-segment, case-insensitive, like the host's comparison).
     * @param {string} cwd - the session workspace.
     * @param {readonly string[]} paths - the configured directories.
     * @returns {boolean} true when the workspace opted out of the distro environment.
     */
    const isWindowsAccessPath = (cwd, paths) => {
      const target = normalize(cwd);
      return paths.some((entry) => {
        if (typeof entry !== "string" || entry.trim() === "") return false;
        const base = normalize(entry);
        return target === base || target.startsWith(base + "\\");
      });
    };

    /**
     * The distro a UNC workspace names.
     * @param {unknown} cwd - the session workspace.
     * @returns {string | undefined} the distro name, or undefined for a non-UNC path.
     */
    const distroOf = (cwd) => {
      const match = typeof cwd === "string" ? UNC_RE.exec(cwd) : null;
      return match === null ? undefined : match[1];
    };

    /**
     * The reminder state for one session, or null when its environment is right.
     * A missing projection and a matching preset both mean "nothing to say": the
     * banner never guesses an environment.
     * @param {{ cwd?: string, preset?: unknown, target: string, paths?: string[], subagent?: boolean }} input - the session workspace, its projected preset, the configured target preset, the Windows-access list, and subagent membership.
     * @returns {{ target: string, windowsAccess: boolean } | null} `{ target, windowsAccess }` for a distro workspace on a non-WSL preset.
     */
    const hostModeOf = ({ cwd, preset, target, paths, subagent }) => {
      if (subagent === true || !isWslUnc(cwd)) return null;
      if (typeof preset !== "string" || preset === "" || preset === target) return null;
      return { target, windowsAccess: isWindowsAccessPath(cwd, paths ?? []) };
    };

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
     * @returns {{ summary: ClientSessionSummary | undefined, state: { target: string, windowsAccess: boolean } | null }} the session summary and the reminder state (null while loading or correct).
     */
    const useHostMode = (ctx, sessionId, useSessions, useProjection) => {
      const summary = useSessions((state) => state.byId[sessionId]);
      const preset = useProjection("agentPreset");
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
      }, [cwd, preset]);

      const subagent = summary?.parentId !== undefined || summary?.origin === "subagent";
      return {
        summary,
        state: access === null
          ? null
          : hostModeOf({ cwd, preset, target: access.target, paths: access.paths, subagent }),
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

      useEffect(() => {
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
        setBusy(true);
        setNotice(null);
        try {
          const presets = service(ctx, "remote.agentPresets");
          if (presets === undefined) throw new Error(t("service.sessionsUnavailable"));
          const answer = await presets.select(sessionId, state.target);
          if (answer.ok !== true) throw new Error(answer.error?.message ?? t("service.presetSwitchFailed"));
          // The projection flips to the WSL preset and the banner unmounts; also
          // drop the recorded Windows-access path so later sessions start right.
          if (state.windowsAccess && summary?.cwd !== undefined) {
            const current = await readAccess(ctx);
            if (current.ok === true) {
              const failure = await writeAccess(ctx, current.paths.filter((entry) => !samePath(entry, summary.cwd)));
              if (failure !== undefined) setNotice({ kind: "warn", text: t("banner.switchedButWriteFailed", { failure }) });
            }
          }
        } catch (error) {
          setNotice({ kind: "error", text: t("notice.switchFailed", { message: messageOf(error) }) });
        } finally {
          setBusy(false);
        }
      };

      /** Drop the recorded Windows-access directory; this session keeps its history. */
      const forgetWindowsAccess = async () => {
        setBusy(true);
        setNotice(null);
        try {
          const cwd = summary?.cwd;
          if (typeof cwd !== "string") throw new Error(t("banner.cwdUnknown"));
          const current = await readAccess(ctx);
          if (current.ok !== true) throw new Error(current.message);
          const failure = await writeAccess(ctx, current.paths.filter((entry) => !samePath(entry, cwd)));
          if (failure !== undefined) throw new Error(failure);
          setRemoved(true);
          setNotice({ kind: "ok", text: t("banner.recordedOk") });
        } catch (error) {
          setNotice({ kind: "error", text: t("banner.writeFailed", { message: messageOf(error) }) });
        } finally {
          setBusy(false);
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
            ? h("span", { style: styles.hint }, t("banner.locked"))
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
          title: t("badge.title", { distro: distroOf(summary?.cwd) ?? t("banner.wslFallback") }),
        },
        t("badge.text"),
      );
    }

    /**
     * Switch one workspace's still-blank sessions to the host default preset.
     * @param {ClientServiceHost} ctx - client root context.
     * @param {string} workspaceId - the workspace whose sessions to revisit.
     * @returns {Promise<string | undefined>} the first failure message, or undefined when every eligible session moved.
     */
    const switchWorkspaceSessions = async (ctx, workspaceId) => {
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

    // ── Presentation primitives ────────────────────────────────────────────

    const styles = {
      panel: {
        boxSizing: "border-box",
        height: "100%",
        overflowY: "auto",
        padding: "24px 28px 40px",
        fontSize: 13,
        lineHeight: 1.55,
      },
      inner: {
        maxWidth: 780,
        margin: "0 auto",
        display: "flex",
        flexDirection: "column",
        gap: 18,
      },
      title: { fontSize: 20, fontWeight: 600, letterSpacing: 0.2 },
      titleRow: { display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap" },
      subtitle: { fontSize: 12, opacity: 0.6, marginTop: 2 },
      updateBanner: {
        display: "flex",
        alignItems: "center",
        gap: 12,
        padding: "10px 14px",
        borderRadius: 10,
        border: "1px solid rgba(224, 176, 74, 0.55)",
        background: "rgba(224, 176, 74, 0.12)",
        fontSize: 12,
        lineHeight: 1.45,
      },
      updateBannerBody: { flex: 1, minWidth: 0, display: "flex", flexDirection: "column", gap: 2 },
      updateBannerTitle: { fontWeight: 600, fontSize: 12.5 },
      updateBannerText: { opacity: 0.82, wordBreak: "break-word" },
      versionValue: { fontFamily: "var(--dsh-font-family-code, ui-monospace, monospace)", fontWeight: 600 },
      card: {
        border: "1px solid rgba(128, 128, 128, 0.28)",
        borderRadius: 10,
        padding: "14px 16px",
        display: "flex",
        flexDirection: "column",
        gap: 10,
      },
      cardHead: {
        display: "flex",
        alignItems: "center",
        gap: 8,
        justifyContent: "space-between",
      },
      cardTitle: { fontSize: 13, fontWeight: 600 },
      hint: { fontSize: 12, opacity: 0.7 },
      row: {
        display: "flex",
        flexDirection: "column",
        gap: 6,
        padding: "8px 10px",
        borderRadius: 6,
        border: "1px solid rgba(128, 128, 128, 0.16)",
      },
      // Three actions can share the row with the distro name and its pill; let
      // them wrap instead of overflowing a narrow sidebar.
      rowHead: { display: "flex", alignItems: "center", gap: 10, flexWrap: "wrap" },
      rowName: { flex: "1 1 120px", minWidth: 0, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" },
      empty: { fontSize: 12, opacity: 0.55, padding: "4px 2px" },
      notice: { fontSize: 12, color: "#ff8f6b" },
      noticeOk: { fontSize: 12, color: "#5ecf86" },
      noticeInfo: { fontSize: 12, opacity: 0.7 },
      detail: { fontSize: 12, opacity: 0.8, display: "flex", flexDirection: "column", gap: 3 },
      repair: { fontSize: 12, wordBreak: "break-word" },
      failure: { fontSize: 12, opacity: 0.85, wordBreak: "break-word" },
      warning: { fontSize: 12, opacity: 0.75, wordBreak: "break-word" },
      accessBanner: {
        display: "flex",
        alignItems: "flex-start",
        gap: 10,
        margin: "0 12px 8px",
        padding: "8px 12px",
        borderRadius: 8,
        border: "1px solid rgba(224, 176, 74, 0.55)",
        background: "rgba(224, 176, 74, 0.12)",
        fontSize: 12,
        lineHeight: 1.45,
        pointerEvents: "auto",
      },
      accessBannerBody: { flex: 1, minWidth: 0, display: "flex", flexDirection: "column", gap: 3 },
      accessBannerTitle: { fontWeight: 600 },
      accessBannerText: { opacity: 0.85, wordBreak: "break-word" },
      accessBannerActions: { display: "flex", alignItems: "center", gap: 6, flexWrap: "wrap", justifyContent: "flex-end" },
      accessBadge: {
        display: "inline-flex",
        alignItems: "center",
        padding: "1px 8px",
        borderRadius: 999,
        fontSize: 11,
        border: "1px solid rgba(224, 176, 74, 0.55)",
        background: "rgba(224, 176, 74, 0.12)",
        color: "#e0b04a",
        whiteSpace: "nowrap",
        cursor: "default",
      },
      code: { fontFamily: "var(--dsh-font-family-code, ui-monospace, monospace)", opacity: 0.9 },
      fixableTag: { fontSize: 11, color: "#5ecf86", marginLeft: 4, marginRight: 4 },
      summary: { display: "flex", flexDirection: "column", gap: 3, fontSize: 12 },
      summaryLine: { display: "flex", flexWrap: "wrap", gap: 10, alignItems: "center" },
      summaryMuted: { opacity: 0.7 },
      refreshTag: { fontSize: 12, color: "#e0b04a" },
      countOk: { color: "#5ecf86" },
      countWarn: { color: "#e0b04a" },
      countFail: { color: "#ff8f6b" },
      sectionChip: { border: "1px solid rgba(128, 128, 128, 0.2)", borderRadius: 4, padding: "0 5px", fontSize: 11.5 },
      checkDetails: { display: "flex", flexDirection: "column", gap: 4, marginTop: 2 },
      detailToggle: {
        alignSelf: "flex-start",
        padding: 0,
        border: "none",
        background: "transparent",
        color: "inherit",
        opacity: 0.65,
        fontSize: 12,
        cursor: "pointer",
        textDecoration: "underline",
        textUnderlineOffset: 2,
      },
      checkBody: {
        display: "flex",
        flexDirection: "column",
        gap: 6,
        borderLeft: "2px solid rgba(128, 128, 128, 0.22)",
        paddingLeft: 8,
      },
      checkMark: { display: "inline-block", width: 14 },
      checkRemedy: { opacity: 0.6 },
      // The compact aligned table: one row per check, evidence in its own
      // column, the one-line description on hover. Fixed layout keeps the
      // columns aligned across sections and wraps long remedies in place.
      checkTable: { width: "100%", borderCollapse: "collapse", tableLayout: "fixed", fontSize: 12 },
      checkTh: { textAlign: "left", fontWeight: 600, opacity: 0.6, fontSize: 11, padding: "2px 6px", borderBottom: "1px solid rgba(128, 128, 128, 0.25)" },
      checkTd: { padding: "3px 6px", verticalAlign: "top", borderBottom: "1px solid rgba(128, 128, 128, 0.10)", wordBreak: "break-word", opacity: 0.9 },
      checkSectionCell: { padding: "7px 6px 2px", fontWeight: 600, opacity: 0.7, fontSize: 11, letterSpacing: 0.3 },
      checkRowFail: { background: "rgba(255, 143, 107, 0.08)" },
      checkRowWarn: { background: "rgba(224, 176, 74, 0.08)" },
    };

    /** Verdict colors: ready / blocked / error / idle. @type {Record<"ready" | "blocked" | "error" | "idle", { fg: string, bg: string }>} */
    const verdictColors = {
      ready: { fg: "#5ecf86", bg: "rgba(94, 207, 134, 0.14)" },
      blocked: { fg: "#ff8f6b", bg: "rgba(255, 143, 107, 0.14)" },
      error: { fg: "#e0b04a", bg: "rgba(224, 176, 74, 0.14)" },
      idle: { fg: "inherit", bg: "rgba(128, 128, 128, 0.14)" },
    };

    /**
     * One status pill.
     * @param {ClientPillProps} props - label, tone, and optional tooltip.
     * @returns {unknown} the pill element.
     */
    function Pill({ label, tone, title }) {
      const color = verdictColors[tone] ?? verdictColors.idle;
      return h(
        "span",
        {
          title,
          style: {
            padding: "1px 8px",
            borderRadius: 999,
            fontSize: 11.5,
            lineHeight: "18px",
            whiteSpace: "nowrap",
            color: color.fg,
            background: color.bg,
          },
        },
        label,
      );
    }

    /**
     * One neutral button; the caller supplies emphasis.
     * @param {ClientBtnProps} props - label, click handler, and optional emphasis/disabled.
     * @returns {unknown} the button element.
     */
    function Btn({ label, onClick, primary, disabled, small }) {
      return h(
        "button",
        {
          type: "button",
          onClick,
          disabled: disabled === true,
          style: {
            padding: small === true ? "3px 9px" : "6px 12px",
            borderRadius: 6,
            fontSize: small === true ? 12 : 12.5,
            border: "1px solid rgba(128, 128, 128, 0.35)",
            background: primary === true ? "rgba(86, 132, 255, 0.18)" : "transparent",
            color: "inherit",
            opacity: disabled === true ? 0.5 : 1,
            cursor: disabled === true ? "default" : "pointer",
            whiteSpace: "nowrap",
          },
        },
        label,
      );
    }

    /**
     * The sidebar glyph: a terminal window.
     * @param {{ size?: number, active?: boolean }} props - requested size and selection state.
     * @returns {unknown} the icon element.
     */
    function WslIcon({ size, active }) {
      const edge = typeof size === "number" ? size : 16;
      return h(
        "svg",
        {
          width: edge,
          height: edge,
          viewBox: "0 0 16 16",
          fill: "none",
          stroke: "currentColor",
          strokeWidth: 1.4,
          strokeLinecap: "round",
          strokeLinejoin: "round",
          opacity: active === true ? 1 : 0.85,
          "aria-hidden": "true",
        },
        h("rect", { x: 1.6, y: 2.4, width: 12.8, height: 11.2, rx: 2 }),
        h("path", { d: "M4.4 6.2l2.1 1.8-2.1 1.8" }),
        h("path", { d: "M8.6 9.8h3.1" }),
      );
    }

    /**
     * A titled card.
     * @param {ClientCardProps} props - title, optional head actions, and children.
     * @returns {unknown} the card element.
     */
    function Card({ title, actions, children }) {
      return h(
        "section",
        { style: styles.card },
        h("div", { style: styles.cardHead }, h("h2", { style: { ...styles.cardTitle, margin: 0 } }, title), actions ?? null),
        children,
      );
    }

    /**
     * The pill for one distro's check state.
     * @param {{ state?: ClientCheckRow, t: ClientTranslate }} props - the cached check state, if any, and the translate function.
     * @returns {unknown} the pill element.
     */
    function CheckPill({ state, t }) {
      if (state === undefined || state.phase === undefined) return h(Pill, { label: t("pill.unchecked"), tone: "idle" });
      if (state.phase === "checking") return h(Pill, { label: t("pill.quickRunning"), tone: "idle" });
      if (state.phase === "fullChecking") {
        return h(Pill, {
          label: t("pill.fullRunning"),
          tone: "idle",
          title: t("pill.fullRunningTitle"),
        });
      }
      if (state.phase === "repairing") return h(Pill, { label: t("pill.repairing"), tone: "idle", title: t("pill.repairingTitle") });
      if (state.phase === "refreshing") return h(Pill, { label: t("pill.refreshing"), tone: "idle", title: t("pill.refreshingTitle") });
      if (state.phase === "error") return h(Pill, { label: t("pill.error"), tone: "error" });
      if (state.verdict === "ready") return h(Pill, { label: t("pill.ready"), tone: "ready" });
      if (state.verdict === "blocked") {
        const count = Array.isArray(state.failures) ? state.failures.length : 0;
        const label = count > 0 ? t("pill.blockedCount", { n: count }) : state.cached === true ? t("pill.blocked") : t("pill.warn");
        return h(Pill, { label, tone: "blocked" });
      }
      return h(Pill, { label: t("pill.checkFailed"), tone: "error" });
    }

    /**
     * A numbered list of doctor findings.
     * @param {{ heading: string, items?: ClientFinding[], severity?: string, repairable?: string[], t: ClientTranslate }} props - heading, findings, whether they block, the ids the explicit repair can repair, and the translate function.
     * @returns {unknown} the list, or null when there is nothing to show.
     */
    function IssueList({ heading, items, severity, repairable, t }) {
      if (!Array.isArray(items) || items.length === 0) return null;
      return h(
        "div",
        null,
        h("div", { style: { opacity: 0.7, marginBottom: 2 } }, heading),
        items.map((item, index) => {
          const title = checkTitle(t, String(item.id));
          return h(
            "div",
            {
              key: `${String(item.id ?? "item")}-${String(index)}`,
              style: severity === "warn" ? styles.warning : styles.failure,
            },
            h("span", { style: { opacity: 0.6, marginRight: 4 } }, `${String(index + 1)}.`),
            title !== item.id ? h("span", { style: { fontWeight: 600, marginRight: 4 } }, title) : null,
            h("span", { style: styles.code }, item.id),
            Array.isArray(repairable) && repairable.includes(item.id)
              ? h("span", { style: styles.fixableTag }, t("issues.fixable"))
              : null,
            " — ",
            item.detail ? `${item.detail}${item.remedy ? t("issues.remedySep") : ""}` : "",
            item.remedy ?? "",
          );
        }),
      );
    }

    /**
     * The repair action's rows: what the doctor did, with its status mark.
     * @param {{ items?: StatusRepair[], t: ClientTranslate }} props - the `fix.*` rows the repair answered with, and the translate function.
     * @returns {unknown} the list, or null when the run has no repair rows.
     */
    function RepairList({ items, t }) {
      if (!Array.isArray(items) || items.length === 0) return null;
      return h(
        "div",
        null,
        h("div", { style: { opacity: 0.7, marginBottom: 2 } }, t("repair.heading", { n: items.length })),
        items.map((item, index) => h(
          "div",
          {
            key: `${String(item.id ?? "fix")}-${String(index)}`,
            style: styles.detail,
          },
          h(
            "div",
            { style: styles.repair },
            h("span", { style: { opacity: 0.6, marginRight: 4 } }, item.status === "ok" ? "✓" : "!"),
            h("span", { style: { fontWeight: 600, marginRight: 4 } }, item.title || checkTitle(t, String(item.id))),
            h("span", { style: styles.code }, String(item.id ?? "")),
            " — ",
            String(item.detail ?? ""),
          ),
          item.remedy === undefined ? null : h("div", { style: styles.warning }, String(item.remedy)),
        )),
      );
    }

    /**
     * The expandable per-check detail: every check the run executed, grouped
     * by the doctor's section order, with its status and evidence. A green row
     * is an assertion ("normal"), and this list is what backs it; a blocked row
     * shows the same rows the failures came from, so nothing is hidden. The
     * catalog rows a quick run never executed are counted in one line instead
     * of listed as fake "not run" checks.
     * @param {{ state: ClientCheckRow, t: ClientTranslate }} props - the cached check state and the translate function.
     * @returns {unknown} the toggle and, open, the grouped list.
     */
    function CheckDetails({ state, t }) {
      const [open, setOpen] = useState(false);
      const checks = Array.isArray(state?.checks) ? state.checks : [];
      if (checks.length === 0) return null;
      const order = ["host", "sandbox", "session", "conf", "net", "agent"];
      const groups = order
        .map((section) => ({ section, rows: checks.filter((row) => row.section === section) }))
        .filter((group) => group.rows.length > 0);
      const other = checks.filter((row) => !order.includes(row.section));
      if (other.length > 0) groups.push({ section: "other", rows: other });
      /**
       * @param {string} status - the doctor's check status.
       * @returns {string} the status mark.
       */
      const mark = (status) => status === "ok" ? "✓" : status === "fail" ? "✗" : status === "warn" ? "!" : status === "unknown" ? "?" : status === "skipped" ? "-" : "i";
      /**
       * @param {string} status - the doctor's check status.
       * @returns {Record<string, unknown>} the mark's color for that status.
       */
      const tone = (status) => status === "ok" ? styles.countOk : status === "fail" ? styles.countFail : status === "warn" || status === "unknown" ? styles.countWarn : styles.summaryMuted;
      /**
       * The localized status word for a mark's tooltip.
       * @param {string} status - the doctor's check status.
       * @returns {string} the localized label.
       */
      const markLabel = (status) => t(`mark.${status}`) === `mark.${status}` ? status : t(`mark.${status}`);
      return h(
        "div",
        { style: styles.checkDetails },
        h("button", {
          type: "button",
          "aria-expanded": open,
          onClick: () => setOpen((previous) => !previous),
          style: styles.detailToggle,
        }, open ? t("details.collapse") : t("details.expand", { n: checks.length })),
        open
          ? h(
            "div",
            { style: styles.checkBody },
            h(
              "table",
              { style: styles.checkTable },
              h("colgroup", null,
                h("col", { style: { width: 30 } }),
                h("col", { style: { width: 220 } }),
                h("col", null),
              ),
              h("thead", null,
                h("tr", null,
                  h("th", { style: styles.checkTh, scope: "col" }, t("details.colStatus")),
                  h("th", { style: styles.checkTh, scope: "col" }, t("details.colCheck")),
                  h("th", { style: styles.checkTh, scope: "col" }, t("details.colResult")),
                ),
              ),
              h("tbody", null,
                groups.flatMap((group) => [
                  h("tr", { key: `${group.section}-head` },
                    h("td", { style: styles.checkSectionCell, colSpan: 3, title: t(`section.${group.section}.desc`) }, t("details.groupCount", { name: sectionName(t, group.section), n: group.rows.length })),
                  ),
                  ...group.rows.map((row) => {
                    const desc = checkDesc(t, String(row.id));
                    const rowTone = row.status === "fail" ? styles.checkRowFail
                      : row.status === "warn" || row.status === "unknown" ? styles.checkRowWarn
                        : undefined;
                    return h(
                      "tr",
                      { key: row.id, style: rowTone },
                      h("td", { style: styles.checkTd },
                        h("span", { style: { ...styles.checkMark, ...tone(row.status) }, title: markLabel(row.status) }, mark(row.status)),
                      ),
                      h("td", { style: styles.checkTd },
                        h("span", { style: { fontWeight: 600 }, title: desc === "" ? undefined : desc }, row.title || checkTitle(t, String(row.id))),
                        h("span", { style: { ...styles.code, opacity: 0.5, marginLeft: 4, fontSize: 11 } }, String(row.id)),
                      ),
                      h("td", { style: styles.checkTd },
                        row.detail ? String(row.detail) : "",
                        row.remedy ? h("span", { style: styles.checkRemedy }, t("details.remedyPrefix", { remedy: String(row.remedy) })) : null,
                      ),
                    );
                  }),
                ]),
              ),
            ),
            typeof state.notRun === "number" && state.notRun > 0
              ? h("div", { style: styles.hint }, t("hint.notRun", { n: state.notRun }))
              : null,
          )
          : null,
      );
    }

    /**
     * Format a check timestamp with a relative hint.
     * @param {number} at - epoch milliseconds.
     * @param {ClientTranslate} t - the active translate function.
     * @returns {string} the display label.
     */
    const checkedLabel = (at, t) => {
      const date = new Date(at);
      const now = Date.now();
      const minutes = Math.max(0, Math.floor((now - at) / 60_000));
      const relative = minutes < 1
        ? t("time.now")
        : minutes < 60
          ? t("time.minutes", { n: minutes })
          : minutes < 1440
            ? t("time.hours", { n: Math.floor(minutes / 60) })
            : t("time.days", { n: Math.floor(minutes / 1440) });
      const stamp = `${date.toLocaleDateString()} ${date.toLocaleTimeString()}`;
      return t("time.stamp", { stamp, relative });
    };

    /**
     * The result's structure: when the check ran and how its rows landed.
     * @param {{ state: ClientCheckRow, t: ClientTranslate }} props - the cached check state and the translate function.
     * @returns {unknown} the summary block.
     */
    function ResultSummary({ state, t }) {
      const counts = state.counts ?? {};
      const statuses = [
        [t("status.ok"), counts.ok, styles.countOk],
        [t("status.warn"), counts.warn, styles.countWarn],
        [t("status.fail"), counts.fail, styles.countFail],
        [t("status.unknown"), counts.unknown, styles.countWarn],
        [t("status.info"), counts.info, styles.summaryMuted],
        [t("status.skipped"), counts.skipped, styles.summaryMuted],
      ].filter(([, n]) => typeof n === "number" && n > 0);
      const sections = Array.isArray(state.sections) ? state.sections : [];
      const separator = t("summary.sep");
      return h(
        "div",
        { style: styles.summary },
        h(
          "div",
          { style: styles.summaryLine },
          h("span", { style: styles.summaryMuted }, state.verdict === "error" ? t("summary.attempt") : t("summary.last")),
          h("span", null, typeof state.checkedAt === "number" ? checkedLabel(state.checkedAt, t) : t("summary.unknownTime")),
          h("span", { style: styles.summaryMuted }, state.full === true
            ? (state.repaired === true ? t("summary.fullRepaired") : t("summary.full"))
            : t("summary.quick")),
          h("span", { style: styles.summaryMuted }, t("summary.source", { source: state.source === "background" ? t("summary.sourceBackground") : t("summary.sourceUser") })),
          state.cached === true ? h("span", { style: styles.summaryMuted }, t("summary.cached")) : null,
          state.phase === "refreshing" ? h("span", { style: styles.refreshTag }, t("summary.refreshing")) : null,
        ),
        state.verdict === "error" ? null : h(
          "div",
          { style: styles.summaryLine },
          statuses.map(([label, n, color]) => h("span", { key: String(label), style: color }, `${String(label)} ${String(n)}`)),
          statuses.length === 0 ? h("span", { style: styles.summaryMuted }, t("summary.noChecks")) : null,
        ),
        state.verdict === "error" || sections.length === 0 ? null : h(
          "div",
          { style: styles.summaryLine },
          h("span", { style: styles.summaryMuted }, t("summary.sections")),
          sections.map((section) => {
            const parts = [];
            if (section.ok > 0) parts.push(`${t("status.ok")} ${String(section.ok)}`);
            if (section.warn > 0) parts.push(`${t("status.warn")} ${String(section.warn)}`);
            if (section.fail > 0) parts.push(`${t("status.fail")} ${String(section.fail)}`);
            if (section.unknown > 0) parts.push(`${t("status.unknown")} ${String(section.unknown)}`);
            return h(
              "span",
              { key: section.section, style: styles.sectionChip, title: t(`section.${section.section}.desc`) },
              h("span", { style: { opacity: 0.7, marginRight: 4 } }, sectionName(t, section.section)),
              parts.length > 0 ? parts.join(separator) : t("summary.noVerdict"),
            );
          }),
        ),
      );
    }

    // ── The panel ──────────────────────────────────────────────────────────

    /**
     * The row phases in which a request is still in flight: a list read must
     * leave such a row alone (see `loadDistros`).
     * @type {Set<string | undefined>}
     */
    const IN_FLIGHT = new Set(["checking", "fullChecking", "repairing", "refreshing"]);

    /**
     * The WSL environment page: the installed distros, their quick verdicts, and
     * the directories recorded for Windows access.
     * @param {ClientPanelProps} props - the client root context.
     * @returns {unknown} the page element.
     */
    function WslPanel({ ctx }) {
      const t = useTranslate(ctx);
      const [phase, setPhase] = useState("loading");
      const [distros, setDistros] = useState(/** @type {string[]} */ ([]));
      const [checks, setChecks] = useState(/** @type {ClientCheckTable} */ ({}));
      const [notice, setNotice] = useState(/** @type {ClientNotice | null} */ (null));
      const [accessPaths, setAccessPaths] = useState(/** @type {string[] | null} */ (null));
      const [plugin, setPlugin] = useState(/** @type {ClientPluginState} */ ({ phase: "loading" }));

      /** Re-read the Windows-access record (best effort; the panel still works without it). */
      const loadAccessPaths = async () => {
        try {
          const current = await readAccess(ctx);
          setAccessPaths(current.ok === true ? current.paths : []);
        } catch {
          setAccessPaths([]);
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
          setPlugin({ phase: "ready", ...answer });
        } catch (error) {
          setPlugin((previous) => ({ ...previous, phase: "error", error: messageOf(error) }));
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
        setChecks((previous) => {
          const current = previous[distro];
          if (current === undefined || current.phase === "refreshing") return previous;
          return { ...previous, [distro]: { ...current, phase: "refreshing" } };
        });
        try {
          const answer = await statusRequest(`?distro=${encodeURIComponent(distro)}&refresh=1&background=1`, "GET", t);
          setChecks((previous) => ({ ...previous, [distro]: { phase: "done", ...answer } }));
        } catch (error) {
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
        setPhase("loading");
        setNotice(null);
        try {
          const answer = await statusRequest("", "GET", t);
          setDistros(Array.isArray(answer.distros) ? answer.distros : []);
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
      }, []);

      /**
       * Run the quick check against one distro.
       * @param {string} distro - the distro to check.
       */
      const check = async (distro) => {
        setNotice(null);
        setChecks((previous) => ({ ...previous, [distro]: { phase: "checking" } }));
        try {
          const answer = await statusRequest(`?distro=${encodeURIComponent(distro)}&refresh=1`, "GET", t);
          setChecks((previous) => ({ ...previous, [distro]: { phase: "done", ...answer } }));
        } catch (error) {
          setChecks((previous) => ({ ...previous, [distro]: { phase: "error", error: messageOf(error) } }));
        }
      };

      /**
       * Run a full, read-only doctor report.
       * @param {string} distro - the distro to run against.
       */
      const fullCheck = async (distro) => {
        setNotice(null);
        setChecks((previous) => ({ ...previous, [distro]: { ...previous[distro], phase: "fullChecking" } }));
        try {
          const answer = await statusRequest(`?distro=${encodeURIComponent(distro)}&full=1`, "GET", t);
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
          setChecks((previous) => ({ ...previous, [distro]: { ...previous[distro], phase: "error", error: messageOf(error) } }));
        }
      };

      /**
       * Run the explicit plugin-owned repair after a full report identifies
       * repairable findings.
       * @param {string} distro - the distro to repair.
       */
      const repair = async (distro) => {
        setNotice(null);
        setChecks((previous) => ({ ...previous, [distro]: { ...previous[distro], phase: "repairing" } }));
        try {
          const answer = await statusRequest(`?distro=${encodeURIComponent(distro)}`, "POST", t);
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
          setChecks((previous) => ({ ...previous, [distro]: { ...previous[distro], phase: "done" } }));
          setNotice({ kind: "error", text: t("notice.repairFailed", { message: messageOf(error) }) });
        }
      };

      /**
       * Drop stored detection results through the status route. Clearing is
       * host-local housekeeping: it lists and probes nothing, so it works even
       * when `wsl.exe` or the doctor is unavailable. The rows are removed only
       * after the route confirms, so a failed request leaves the last result
       * visible with the reason.
       * @param {string | null} distro - the distro whose result is cleared, or null for all.
       */
      const clearResults = async (distro) => {
        setNotice(null);
        const query = distro === null ? "" : `?distro=${encodeURIComponent(distro)}`;
        try {
          const answer = await statusRequest(query, "DELETE", t);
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
        return state !== undefined
          && (state.phase === "checking" || state.phase === "fullChecking" || state.phase === "repairing" || state.phase === "refreshing");
      });
      const hasAnyResult = distros.some((distro) => checks[distro] !== undefined);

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
            phase === "loading"
              ? h("div", { style: styles.empty }, t("hint.loading"))
              : phase === "error"
                ? h("div", { style: styles.empty }, t("hint.envUnavailable"))
                : distros.length === 0
                  ? h("div", { style: styles.empty }, t("hint.noDistros"))
                  : distros.map((distro) => {
                    const state = checks[distro];
                    const done = state !== undefined && state.phase === "done";
                    const checking = state !== undefined && state.phase === "checking";
                    const fullChecking = state !== undefined && state.phase === "fullChecking";
                    const refreshing = state !== undefined && state.phase === "refreshing";
                    const repairing = state !== undefined && state.phase === "repairing";
                    const busy = checking || fullChecking || repairing || refreshing;
                    const hasResult = state !== undefined && (state.phase === "done" || state.phase === "error");
                    const repairable = Array.isArray(state?.repairable) ? state.repairable : [];
                    const canRepair = done && state.full === true && repairable.length > 0;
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
                        canRepair
                          ? h(Btn, {
                            label: repairing ? t("btn.repairRunning") : t("btn.repair", { n: repairable.length }),
                            small: true,
                            disabled: busy,
                            onClick: () => { void repair(distro); },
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
                      state === undefined
                        ? h("div", { style: styles.hint }, t("hint.unchecked"))
                        : state.phase === "checking"
                          ? h("div", { role: "status", "aria-live": "polite", "aria-atomic": "true", style: styles.hint }, t("hint.checking"))
                          : state.phase === "fullChecking"
                            ? h("div", { role: "status", "aria-live": "polite", "aria-atomic": "true", style: styles.hint }, t("hint.fullChecking"))
                            : state.phase === "repairing"
                              ? h("div", { role: "status", "aria-live": "polite", "aria-atomic": "true", style: styles.hint }, t("hint.repairing"))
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
          ),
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

    // ── The access-mode prompt ─────────────────────────────────────────────

    /** One pending prompt, shared by the watcher and the overlay occupant. @type {ClientAccessPrompt} */
    const accessPrompt = {
      value: null,
      listeners: new Set(),
      get() { return accessPrompt.value; },
      set(next) {
        accessPrompt.value = next;
        for (const listener of accessPrompt.listeners) listener();
      },
      subscribe(listener) {
        accessPrompt.listeners.add(listener);
        return () => { accessPrompt.listeners.delete(listener); };
      },
    };

    /**
     * The modal that asks how a newly added distro workspace is opened.
     * @param {ClientPanelProps} props - the client root context.
     * @returns {unknown} the modal, or null while nothing is pending.
     */
    function AccessPrompt({ ctx }) {
      const t = useTranslate(ctx);
      const [request, setRequest] = useState(accessPrompt.get());
      const [busy, setBusy] = useState(false);
      const [error, setError] = useState(/** @type {string | null} */ (null));
      const dialogRef = useRef(/** @type {ClientElement | null} */ (null));

      useEffect(() => accessPrompt.subscribe(() => {
        setRequest(accessPrompt.get());
        setError(null);
        setBusy(false);
      }), []);

      // A modal that owns the keyboard: focus moves to the recommended choice
      // when it opens, Tab/Shift+Tab cycle its buttons instead of walking into
      // the page behind it, and closing returns focus where it was. Escape and
      // the backdrop keep taking the default: Remote WSL. Nothing is written,
      // which is exactly what "keep the default" means for this record.
      useEffect(() => {
        if (request === null) return undefined;
        const previous = platform.document.activeElement ?? null;
        const dialog = dialogRef.current;
        /** @returns {ClientElement[]} the dialog's enabled buttons, in DOM order. */
        const focusables = () => Array.from(dialog?.querySelectorAll?.("button:not([disabled])") ?? []);
        const first = focusables()[0];
        first?.focus?.();
        /** @param {ClientKeyEvent} event - the key event on the document. */
        const onKey = (event) => {
          if (event.key === "Escape") {
            accessPrompt.set(null);
            return;
          }
          if (event.key !== "Tab") return;
          const items = focusables();
          if (items.length === 0) return;
          const active = platform.document.activeElement ?? null;
          const index = active === null ? -1 : items.indexOf(active);
          const backwards = event.shiftKey === true;
          const next = index < 0
            ? items[backwards ? items.length - 1 : 0]
            : items[(index + (backwards ? -1 : 1) + items.length) % items.length];
          if (next !== undefined) {
            event.preventDefault?.();
            next.focus?.();
          }
        };
        platform.document.addEventListener("keydown", onKey);
        return () => {
          platform.document.removeEventListener("keydown", onKey);
          previous?.focus?.();
        };
      }, [request]);

      if (request === null) return null;

      const close = () => { accessPrompt.set(null); };

      const chooseWindows = async () => {
        setBusy(true);
        setError(null);
        try {
          const current = await readAccess(ctx);
          const paths = current.ok === true ? current.paths : [];
          if (current.ok !== true) throw new Error(current.message);
          const next = paths.some((entry) => samePath(entry, request.path))
            ? paths
            : [...paths, request.path];
          const failure = await writeAccess(ctx, next);
          if (failure !== undefined) throw new Error(failure);
          const switchFailure = await switchWorkspaceSessions(ctx, request.workspaceId);
          if (switchFailure !== undefined) throw new Error(switchFailure);
          accessPrompt.set(null);
        } catch (reason) {
          setError(messageOf(reason));
        } finally {
          setBusy(false);
        }
      };

      return h(
        "div",
        {
          /** @param {ClientMouseEvent} event - the click on the backdrop. */
          onClick: (event) => { if (event.target === event.currentTarget) close(); },
          style: {
            position: "fixed",
            inset: 0,
            zIndex: 1000,
            pointerEvents: "auto",
            background: "rgba(0, 0, 0, 0.45)",
            display: "flex",
            alignItems: "center",
            justifyContent: "center",
            padding: 24,
          },
        },
        h(
          "div",
          {
            ref: dialogRef,
            role: "dialog",
            "aria-modal": "true",
            "aria-label": t("prompt.aria"),
            style: {
              width: 480,
              maxWidth: "100%",
              display: "flex",
              flexDirection: "column",
              gap: 12,
              padding: "18px 20px 16px",
              borderRadius: 12,
              background: "var(--dsh-bg, #1f1f1f)",
              color: "inherit",
              border: "1px solid rgba(128, 128, 128, 0.35)",
              boxShadow: "0 16px 48px rgba(0, 0, 0, 0.5)",
              fontSize: 13,
            },
          },
          h("div", { style: { fontSize: 15, fontWeight: 600 } }, t("prompt.title")),
          h("div", { style: { fontSize: 12, opacity: 0.6, wordBreak: "break-all" } }, request.path),
          h(
            "div",
            { style: { fontSize: 12.5, opacity: 0.85 } },
            t("prompt.body"),
          ),
          error === null ? null : h("div", { style: styles.notice }, error),
          h(
            "div",
            { style: { display: "flex", flexDirection: "column", gap: 8, marginTop: 4 } },
            h(Btn, {
              label: t("prompt.remote"),
              primary: true,
              disabled: busy,
              onClick: close,
            }),
            h(Btn, {
              label: t("prompt.windows"),
              disabled: busy,
              onClick: () => { void chooseWindows(); },
            }),
          ),
          h(
            "div",
            { style: { fontSize: 11.5, opacity: 0.5 } },
            t("prompt.foot"),
          ),
        ),
      );
    }

    /**
     * Watch for newly added WSL workspaces and raise the access-mode prompt.
     * Existing workspaces are the baseline: startup restoration must not ask
     * again for a workspace the operator already opened.
     * @param {ClientServiceHost} ctx - client root context.
     * @returns {(() => void) | undefined} a disposer owned by the plugin fiber.
     */
    const watchWorkspaces = (ctx) => {
      const workspaces = service(ctx, "workspaces");
      if (workspaces === undefined) return undefined;
      /** @type {Set<string> | undefined} */
      let known;
      const consider = () => {
        const snapshot = workspaces.list.getSnapshot();
        if (snapshot.phase !== "ready" || !Array.isArray(snapshot.items)) return;
        const ids = new Set(snapshot.items.map((item) => item.workspaceId));
        if (known === undefined) {
          known = ids;
          return;
        }
        for (const item of snapshot.items) {
          if (known.has(item.workspaceId)) continue;
          if (!isWslUnc(item.path)) continue;
          accessPrompt.set({ workspaceId: item.workspaceId, path: item.path });
          break;
        }
        known = ids;
      };
      consider();
      return workspaces.list.subscribe(consider);
    };

    return {
      inject: ["slots"],
      /** @param {ClientContext} ctx - the client root context. */
      apply(ctx) {
        // Sidebar panel: icon in the navigation column, page in the main seat.
        ctx.slots.inject("sidebar.panellist", function* () {
          yield ctx.slots.register(
            {
              name: "sidebar.panellist",
              id: PANEL_ID,
              order: PANEL_ORDER,
              label: makeT(ctx)("panel.title"),
            },
            ({ size, active }) => h(WslIcon, { size, active }),
          );
        });
        ctx.slots.inject("main", function* () {
          yield ctx.slots.register(
            { name: "main", key: PANEL_ID },
            () => h(WslPanel, { ctx }),
          );
        });
        // The host-mode reminder rides the composer dock (a list slot above the
        // composer, alongside the shipped queue/todo/goal docks), so it is
        // visible for the whole conversation without shadowing shipped UI; the
        // session header keeps a quiet badge after it is collapsed.
        ctx.slots.inject("conversation.input.dock", function* () {
          yield ctx.slots.register(
            { name: "conversation.input.dock", id: "wsl-env.access-mode", order: 90 },
            (props) => h(AccessModeBanner, Object.assign({}, props, { ctx })),
          );
        });
        ctx.slots.inject("conversation.session.header.utilities", function* () {
          yield ctx.slots.register(
            { name: "conversation.session.header.utilities", id: "wsl-env.access-mode-badge", order: 90 },
            (props) => h(AccessModeBadge, Object.assign({}, props, { ctx })),
          );
        });
        // The post-add prompt rides the frame-wide overlay seat.
        ctx.slots.inject("shell.overlay", function* () {
          yield ctx.slots.register(
            { name: "shell.overlay", id: "wsl-access-choice", order: 100 },
            () => h(AccessPrompt, { ctx }),
          );
        });
        // Session-header menu: open a distro workspace in VS Code through
        // Remote-WSL. The shipped "Open in app" item launches the same editor,
        // but a WSL UNC workspace opens there as a plain 9p folder; this route
        // builds the `vscode-remote` URI instead. The Host row also clears
        // ELECTRON_RUN_AS_NODE, so the shipped item stops failing.
        ctx.inject(["contextMenus", "sessions"], (scope) => {
          scope.effect(() => scope.contextMenus.register({
            id: "wsl-env.openInVSCode",
            target: "sessionHeader",
            order: 505,
            observe: () => [scope.sessions.list],
            resolve: ({ sessionId }) => {
              const t = makeT(ctx);
              const snapshot = scope.sessions.list.getSnapshot();
              const cwd = snapshot && snapshot.byId ? snapshot.byId[sessionId]?.cwd : undefined;
              if (!isWslUnc(cwd)) return [];
              return [{
                id: "vscode",
                label: t("menu.open"),
                failureLabel: t("menu.openFailed"),
                run: async () => {
                  const answer = await fetch(OPEN_IN_APP_PATH, {
                    method: "POST",
                    headers: { "content-type": "application/json" },
                    body: JSON.stringify({ path: cwd }),
                  });
                  const body = /** @type {{ error?: string }} */ (await answer.json().catch(() => ({})));
                  if (!answer.ok) throw new Error(body.error ?? t("menu.openHttpFailed", { status: answer.status }));
                },
              }];
            },
          }), "wsl-env: open workspace in VS Code");
        });
        // The workspace catalog activates independently of this module; the
        // prompt watcher waits for it instead of sampling a missing service.
        ctx.inject(["workspaces"], (scope) => {
          scope.effect(() => {
            const stop = watchWorkspaces(scope);
            return () => { if (typeof stop === "function") stop(); };
          }, "wsl-env: workspace access prompt");
        });
      },
    };
  },
});
