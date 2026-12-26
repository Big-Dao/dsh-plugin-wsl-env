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

import {
  OPEN_IN_APP_PATH,
  PANEL_ID,
  PANEL_ORDER,
  isWslUnc,
  platform,
  service,
} from "./shared.js";
import { createUseTranslate, makeT } from "./i18n.js";
import { createUi } from "./ui.js";
import { createAccessMode } from "./access-mode.js";
import { createModeUi } from "./mode-ui.js";
import { createSessionModes } from "./session-modes.js";
import { createWslPanel } from "./panel.js";
import { createAccessPrompt } from "./access-prompt.js";
import { createPresetConsent, isRemoteWorkspacePlaceholderPath } from "./preset-consent.js";
import { registerDirectoryFlow } from "./directory-flow.js";
import { createRemoteWorkspaceEntry } from "./remote-workspace-entry.js";
import { installRemoteWorkspaceDisplay } from "./remote-workspace-display.js";
import { installWorkspaceConversion } from "./workspace-conversion.js";
import { createWindowsPathsPreview } from "./windows-paths.js";

platform.window.__ModuleLoader__.load({
  id: "dsh-plugin-wsl-env",
  factory(require) {
    const react = /** @type {ReactApi} */ (require("react"));
    const h = react.createElement;
    const useTranslate = createUseTranslate(react);
    const ui = createUi(react);
    const { Btn, WslIcon } = ui;
    const { AccessModeBanner } = createAccessMode(react, { useTranslate, Btn });
    const { SessionModeBadge, SessionRowMode, WorkspaceModeMark, SessionModeBanner } = createModeUi(react, { useTranslate, Btn });
    const WslPanel = createWslPanel(react, ui, { useTranslate });
    const { accessPrompt, AccessPrompt } = createAccessPrompt(react, { useTranslate, Btn });
    const { consentPrompt, PresetConsentPrompt, installPresetConsentGuards } = createPresetConsent(react, { useTranslate, Btn });
    const { RemoteWorkspaceEntry } = createRemoteWorkspaceEntry(react, { useTranslate, Btn });
    const WindowsPathsPreview = createWindowsPathsPreview(react, { useTranslate });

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
      // Create and attach the mode store before any slot component can mount:
      // the first `useSnapshot`/`useAutoRepair` starts its load.
      const modeStore = createSessionModes(react);
      modeStore.attach(ctx);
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
          () => h(WslPanel, { ctx, modeStore }),
        );
      });
      // The host-mode reminder rides the composer dock (a list slot above the
      // composer, alongside the shipped queue/todo/goal docks), so it is
      // visible for the whole conversation without shadowing shipped UI; the
      // session header keeps the persistent mode badge beside it.
      ctx.slots.inject("conversation.input.dock", function* () {
        yield ctx.slots.register(
          { name: "conversation.input.dock", id: "wsl-env.access-mode", order: 90 },
          (props) => h(AccessModeBanner, Object.assign({}, props, { ctx, modeStore })),
        );
        yield ctx.slots.register(
          { name: "conversation.input.dock", id: "wsl-env.session-mode-banner", order: 91 },
          (props) => h(SessionModeBanner, Object.assign({}, props, { ctx, modeStore })),
        );
      });
      ctx.slots.inject("conversation.session.header.utilities", function* () {
        yield ctx.slots.register(
          { name: "conversation.session.header.utilities", id: "wsl-env.session-mode-badge", order: 90 },
          (props) => h(SessionModeBadge, Object.assign({}, props, { ctx, modeStore })),
        );
      });
      ctx.slots.inject("sidebar.session.row.trailing", function* () {
        yield ctx.slots.register(
          { name: "sidebar.session.row.trailing", id: "wsl-env.session-mode-row", order: 20 },
          (props) => h(SessionRowMode, Object.assign({}, props, { ctx, modeStore })),
        );
      });
      ctx.slots.inject("conversation.hero.workspace.mark", function* () {
        yield ctx.slots.register(
          { name: "conversation.hero.workspace.mark", id: "wsl-env.workspace-mode", order: 80 },
          (props) => h(WorkspaceModeMark, Object.assign({}, props, { ctx, modeStore })),
        );
      });
      // Mode snapshot watchers: workspace/session list changes and auto-preset
      // settings updates refresh the shared snapshot once it has loaded.
      ctx.inject(["workspaces"], (scope) => {
        scope.effect(() => modeStore.watch(scope), "wsl-env: mode subscriptions");
      });
      ctx.inject(["remote"], (scope) => {
        scope.effect(() => modeStore.watchSettings(scope.remote ?? service(scope, "remote")), "wsl-env: mode settings");
      });
      // The official Execution Host bundle owns the execHostOption Remote.
      // Its remote-workspace-capable releases already create the workspace
      // page; only the older explicit-host bundle (no createWorkspace) keeps
      // this plugin's own page as fallback. Wait for the service so bundle
      // load order cannot decide whether the fallback appears.
      ctx.inject(["remote:execHostOption"], (scope) => {
        const officialExecHost = service(ctx, "remote:execHostOption");
        if (officialExecHost === undefined || typeof officialExecHost.createWorkspace === "function") return;
        const slotScope = scope?.slots ?? ctx.slots;
        slotScope.inject("sidebar.panellist", function* () {
          yield slotScope.register(
            { name: "sidebar.panellist", id: "wsl-remote-workspace-entry", order: 91, label: makeT(ctx)("remoteEntry.nav") },
            ({ size, active }) => h(WslIcon, { size, active }),
          );
        });
        slotScope.inject("main", function* () {
          yield slotScope.register({ name: "main", key: "wsl-remote-workspace-entry" }, () => h(RemoteWorkspaceEntry, { ctx }));
        });
      });
      // The post-add prompt rides the frame-wide overlay seat.
      ctx.slots.inject("shell.overlay", function* () {
        yield ctx.slots.register(
          { name: "shell.overlay", id: "wsl-access-choice", order: 100 },
          () => h(AccessPrompt, { ctx }),
        );
        yield ctx.slots.register(
          { name: "shell.overlay", id: "wsl-preset-consent", order: 110 },
          () => h(PresetConsentPrompt, { ctx }),
        );
      });
      // Existing replies keep their original Markdown. This additive tail
      // entry lists file links whose WSL paths have a Windows mapped-drive
      // spelling; a click opens that spelling in the normal document preview.
      // It never shadows the shipped deliverables or assistant renderers.
      ctx.slots.inject("conversation.chat.turnTail", function* () {
        yield ctx.slots.register(
          { name: "conversation.chat.turnTail", id: "wsl-env.windows-paths", order: 5 },
          (props) => h(WindowsPathsPreview, Object.assign({}, props, { ctx })),
        );
      });
      // The flow's disposers ride the plugin's own lifetime: a hot reload
      // unregisters the factory and slots instead of leaking the old closure.
      ctx.inject([], (scope) => {
        scope.effect(() => registerDirectoryFlow(ctx), "wsl-env: directory browser");
      });
      // Before a native Windows folder can become a WSL-mode session, the
      // explicit consent modal must be acknowledged. Both the session-create
      // and preset-select client seams are guarded; the host allowlist is the
      // enforcement backstop for approved paths.
      ctx.inject(["sessions", "remote:agentPresets"], (scope) => {
        scope.effect(() => installPresetConsentGuards(ctx, { prompt: consentPrompt }), "wsl-env: Windows WSL consent guard");
      });
      ctx.inject(["sessions", "remote:workspaceFiles", "workspaces", "remote:desktopFiles", "resources"], (scope) => {
        scope.effect(() => installRemoteWorkspaceDisplay(ctx), "wsl-env: remote workspace path display");
      });
      // Adding a WSL folder transparently becomes a Layer B placeholder when
      // the official execution host is present and the Host row runs in B.
      ctx.inject(["workspaces", "remote:execHostOption"], (scope) => {
        scope.effect(() => installWorkspaceConversion(ctx), "wsl-env: transparent Layer B workspace conversion");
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
            const entry = snapshot && snapshot.byId ? snapshot.byId[sessionId] : undefined;
            const targetPath = isRemoteWorkspacePlaceholderPath(entry?.localPath) ? entry?.localPath : entry?.cwd;
            if (!isWslUnc(targetPath) && !isRemoteWorkspacePlaceholderPath(targetPath)) return [];
            return [{
              id: "vscode",
              label: t("menu.open"),
              failureLabel: t("menu.openFailed"),
              run: async () => {
                const answer = await fetch(OPEN_IN_APP_PATH, {
                  method: "POST",
                  headers: { "content-type": "application/json" },
                  body: JSON.stringify({ path: targetPath }),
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
