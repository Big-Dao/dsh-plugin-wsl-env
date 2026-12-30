/**
 * Browser-side harness for the web client.
 *
 * `client.js` is loaded by the harness's web loader and receives React from
 * the host. This page supplies the same two things from a real browser
 * runtime: a `window.__ModuleLoader__` capture and a React module. It then
 * mounts the registered slot components into real DOM containers so the
 * Playwright suite can assert layout, visibility, and click behaviour.
 *
 * Built and injected by `test/browser/e2e.test.mjs`; never shipped.
 */
import React from "react";
import { createRoot } from "react-dom/client";
// Import the client source (not the prebuilt client.js) so esbuild's inline
// source map lets the Chromium coverage gate attribute execution to the
// individual client/*.js modules. `pnpm test`'s build-freshness check still
// verifies that the shipped client.js matches this source byte-for-byte.
import "../../client/index.js";
import { installWorkspaceConversion } from "../../client/workspace-conversion.js";
import { createWindowsPathStore } from "../../client/windows-paths.js";

const WINDOWS_STATUS = {
  distros: [],
  cached: [],
  running: [],
};

/** The module definition `client.js` registered. */
const definition = /** @type {any} */ (window).__moduleDefinition;
if (definition === undefined || definition === null) {
  throw new Error("client.js did not register through window.__ModuleLoader__");
}

/** Calls made by the client, read by the Playwright assertions. */
const records = {
  selects: [],
  updates: [],
  fetches: [],
  modeFetches: [],
  menus: [],
  sessionCreates: [],
  workspaceCreates: [],
  workspaceDeletes: [],
  workspaceArchives: [],
  openedSessions: [],
  desktopOpens: [],
  desktopApplications: [],
  openedFiles: [],
  workspaceFileCalls: [],
  resourceOpens: [],
  checkedResources: [],
  updatedEnvironments: [],
};

/** Live React roots, unmounted before the next scenario. */
const roots = [];
/** The current scenario's workspace-catalog mutator, exposed to Playwright. */
let addWorkspace = (/** @type {{ workspaceId: string, path: string }} */ _item) => {};
/** The current scenario's settings-event emitter, exposed to Playwright. */
let fireSettings = (/** @type {string} */ _ns) => {};
/** Replaces the current scenario's session snapshot and wakes subscribers. */
let setSessions = (/** @type {Record<string, unknown>} */ _byId, /** @type {Record<string, unknown> | undefined} */ _projections) => {};
/** Replaces the current scenario's environments snapshot without waking subscribers. */
let setEnvironments = (/** @type {unknown} */ _next) => {};
/** The live client service map for the current scenario, exposed to Playwright. */
let activeServices;
/** Effect disposers captured from the current scenario (adapters restore what they wrapped). */
let activeDisposers = [];

/** The slot name for each scenario kind. */
const SLOTS = {
  banner: "conversation.input.dock",
  badge: "conversation.session.header.utilities",
  row: "sidebar.session.row.trailing",
  workspaceMark: "conversation.hero.workspace.mark",
  panel: { name: "settings.section", id: "wsl-env" },
  overlay: "shell.overlay",
  modeBanner: { name: "conversation.input.dock", id: "wsl-env.session-mode-banner" },
  permissionNotice: { name: "permission.confirmation.content", key: "danger-full-access" },
  turnTail: "conversation.chat.turnTail",
};

/** Default empty mode snapshot, so scenarios that never render mode marks stay unchanged. */
const DEFAULT_MODE_SNAPSHOT = {
  ok: true,
  autoRepair: true,
  policyAvailable: true,
  repairSeam: { state: "active", reason: "test" },
  workspaces: [],
  sessions: [],
};

const REMOTE_PLACEHOLDER = "C:\\Users\\you\\.dsh\\data\\client-ui-exec-host\\workspaces\\0123456789abcdef\\project";
const REMOTE_CWD = "/home/you/project";

/** Raw `remote.workspaceFiles` service behind the display adapter under test. */
const remoteWorkspaceFiles = {
  /** @param {string} sessionId @param {any} path @param {...unknown} rest */
  async stat(sessionId, path, ...rest) {
    records.workspaceFileCalls.push({ method: "stat", sessionId, path, rest });
    const raw = typeof path === "string" ? path : path?.path;
    if (typeof raw === "string" && raw.endsWith("envelope.txt")) {
      return { ok: true, value: { path: raw, absolutePath: raw, kind: "file" } };
    }
    return { path: raw, absolutePath: raw, kind: "file" };
  },
  /** @param {string} sessionId @param {string} path @param {...unknown} rest */
  async read(sessionId, path, ...rest) {
    records.workspaceFileCalls.push({ method: "read", sessionId, path, rest });
    const raw = typeof path === "string" ? path : path?.path;
    return { path: raw, text: "hello" };
  },
  /** @param {string} sessionId @param {any} path @param {...unknown} rest */
  async readBytes(sessionId, path, ...rest) {
    records.workspaceFileCalls.push({ method: "readBytes", sessionId, path, rest });
    const raw = typeof path === "string" ? path : path?.path;
    return { path: raw, bytes: [1, 2, 3] };
  },
  /** @param {string} sessionId @param {string} path @param {...unknown} rest */
  async list(sessionId, path, ...rest) {
    records.workspaceFileCalls.push({ method: "list", sessionId, path, rest });
    // A primitive passthrough proves mapped results outside objects/strings stay intact.
    return null;
  },
  /** @param {string} sessionId @param {unknown} target @param {...unknown} rest */
  async search(sessionId, target, ...rest) {
    records.workspaceFileCalls.push({ method: "search", sessionId, path: target, rest });
    return { path: typeof target === "string" ? target : target?.path, matches: [] };
  },
  /** @param {string} sessionId @param {any} path @param {...unknown} rest */
  async *changes(sessionId, path, ...rest) {
    records.workspaceFileCalls.push({ method: "changes", sessionId, path, rest });
    const raw = typeof path === "string" ? path : path?.path;
    if (typeof raw === "string" && raw.endsWith("envelope.txt")) {
      yield { kind: "change", change: { path: raw, absolutePath: raw } };
      return;
    }
    yield { ok: true, absolutePath: raw };
    yield "plain-frame";
  },
};

/**
 * One JSON response.
 * @param {unknown} body - the payload.
 * @param {number} [status] - HTTP status.
 * @returns {Response} the response.
 */
const json = (body, status = 200) => new Response(JSON.stringify(body), {
  status,
  headers: { "content-type": "application/json" },
});

/**
 * The settings service for one scenario.
 * @param {any} config - the scenario config.
 * @returns {any} the service, or undefined when it should be absent.
 */
const settingsService = (config) => {
  if (config.settings === "missing") return undefined;
  return {
    describe: async () => {
      if (config.settings === "throws") throw new Error("settings host unavailable");
      return {
        ok: true,
        value: {
          writable: true,
          namespaces: [{
            ns: "auto-preset",
            revision: 7,
            value: {
              windowsWorkspaces: config.paths ?? [],
              preset: config.target ?? "wsl",
            },
          }],
        },
      };
    },
    update: async (/** @type {string} */ ns, /** @type {Record<string, unknown>} */ patch, /** @type {unknown} */ revision) => {
      records.updates.push({ ns, patch, revision });
      return config.update === "refuse"
        ? { ok: false, error: { message: "配置只读" } }
        : { ok: true };
    },
  };
};

/**
 * Build the stand-in client root context for one scenario.
 * @param {any} config - the scenario config.
 * @returns {{ ctx: any, registrations: Array<{ spec: any, render: any }>, menus: any[] }} the context and what it captured.
 */
const createCtx = (config) => {
  /** @type {Array<{ spec: any, render: any }>} */
  const registrations = [];
  /** @type {any[]} */
  const menus = [];
  const settings = settingsService(config);
  const workspaceServices = config.workspaceServices === true;
  const workspaceCreateEnabled = workspaceServices && config.workspacesCreate !== false;
  /** @type {{ phase: string, items: Array<{ workspaceId: string, path: string }> }} */
  const snapshot = config.workspaceSnapshot ?? { phase: "ready", items: [] };
  /** @type {Set<() => void>} */
  const workspaceListeners = new Set();
  /** @type {Set<() => void>} */
  const sessionListeners = new Set();
  /** @type {Set<(...args: unknown[]) => void>} */
  const settingsListeners = new Set();
  /** @type {ClientServiceMap["remote"]} */
  const remote = {
    $on: (event, listener) => {
      if (event !== "settings/document-updated") return () => {};
      settingsListeners.add(listener);
      return () => settingsListeners.delete(listener);
    },
  };
  let sessionSnapshot = { byId: config.sessions ?? {}, ...(config.sessionProjections === undefined ? {} : { projectionsBySession: config.sessionProjections }) };
  /** Replace the session snapshot object and notify subscribers, as a new Host projection would. */
  const setSessions = (/** @type {Record<string, unknown>} */ byId, /** @type {Record<string, unknown> | undefined} */ projectionsBySession) => {
    sessionSnapshot = { byId, ...(projectionsBySession === undefined ? {} : { projectionsBySession }) };
    for (const listener of [...sessionListeners]) listener();
  };
  const sessionsService = {
    list: {
      getSnapshot: () => sessionSnapshot,
      subscribe: (/** @type {() => void} */ listener) => {
        sessionListeners.add(listener);
        return () => sessionListeners.delete(listener);
      },
    },
    create: async (/** @type {Record<string, unknown>} */ options) => {
      records.sessionCreates.push(options);
      if (config.sessionCreate === "refuse") throw new Error("session create refused");
      return config.createdSessionId ?? `s-remote-${records.sessionCreates.length}`;
    },
  };
  /** @type {unknown[]} */
  let environmentsSnapshot = config.environmentsSnapshot === undefined ? [] : config.environmentsSnapshot;
  const setEnvironments = (/** @type {unknown} */ next) => {
    environmentsSnapshot = /** @type {unknown[]} */ (next);
  };
  /** @type {Set<string>} */
  let unavailableSnapshot = config.unavailableSnapshot instanceof Set ? config.unavailableSnapshot : new Set(config.unavailableSnapshot ?? []);
  /** @type {Set<() => void>} */
  const unavailableListeners = new Set();
  const workspacesService = {
    list: {
      listeners: workspaceListeners,
      unavailableListeners,
      getSnapshot: () => snapshot,
      subscribe: (/** @type {() => void} */ listener) => {
        workspaceListeners.add(listener);
        return () => workspaceListeners.delete(listener);
      },
    },
    ...(workspaceServices ? {
      environments: {
        getSnapshot: () => environmentsSnapshot,
        subscribe: (/** @type {() => void} */ listener) => {
          workspaceListeners.add(listener);
          return () => workspaceListeners.delete(listener);
        },
      },
      unavailableDirectories: {
        getSnapshot: () => unavailableSnapshot,
        subscribe: (/** @type {() => void} */ listener) => {
          unavailableListeners.add(listener);
          return () => unavailableListeners.delete(listener);
        },
      },
      checkResources: async (/** @type {unknown} */ resources) => {
        records.checkedResources.push(resources);
        return true;
      },
      updateEnvironment: async (/** @type {string} */ environmentId, /** @type {unknown} */ resources, /** @type {unknown} */ options) => {
        records.updatedEnvironments.push(options === undefined ? { environmentId, resources } : { environmentId, resources, options });
        return config.updateEnvironmentRaw === undefined ? { environmentId, resources } : config.updateEnvironmentRaw;
      },
      insideInstallationDirectory: async (/** @type {string} */ path) => path === REMOTE_PLACEHOLDER,
    } : {}),
    ...(workspaceCreateEnabled ? {
      create: async (/** @type {{ path: string }} */ options) => {
        records.workspaceCreates.push(options.path);
        const workspace = {
          workspaceId: config.createdWorkspaceId ?? `w-remote-${records.workspaceCreates.length}`,
          path: options.path,
          title: "project",
          sessionIds: [],
        };
        snapshot.items.push(workspace);
        for (const listener of workspaceListeners) listener();
        return workspace;
      },
    } : {}),
    ...(workspaceServices ? {
      delete: async (/** @type {string} */ workspaceId) => {
        records.workspaceDeletes.push(workspaceId);
        const index = snapshot.items.findIndex((item) => item.workspaceId === workspaceId);
        if (index >= 0) snapshot.items.splice(index, 1);
        for (const listener of workspaceListeners) listener();
        return true;
      },
      archiveSession: async (/** @type {string} */ sessionId) => {
        records.workspaceArchives.push(sessionId);
        return true;
      },
    } : {}),
  };
  const services = {
    // A stand-in harness `locale` service when the scenario names a language;
    // absent keeps the client's historical Chinese fallback.
    ...(config.locale === undefined ? {} : {
      locale: {
        getLocale: () => ({ active: config.locale, revision: 0 }),
        subscribe: () => () => {},
      },
    }),
    workspaces: workspacesService,
    ...(workspaceServices ? {
      sessions: sessionsService,
      "remote:workspaceFiles": remoteWorkspaceFiles,
      ...(config.officeKit === true ? {
        "remote:officeKit": {
          async render(/** @type {string} */ sessionId, /** @type {any} */ location, /** @type {unknown} */ priority) {
            records.officeKitRenders = records.officeKitRenders ?? [];
            records.officeKitRenders.push({ sessionId, location, priority });
            return { ok: true, value: { absolutePath: location.hostId ? location.path : `${REMOTE_PLACEHOLDER}\\doc.docx`, data: new Blob(["%PDF-1.4"], { type: "application/pdf" }) } };
          },
        },
      } : {}),
      ...(config.officePreview === true ? {
        "remote:officePreview": {
          async *open(/** @type {string} */ sessionId, /** @type {any} */ request) {
            records.officePreviewOpens = records.officePreviewOpens ?? [];
            records.officePreviewOpens.push({ sessionId, request });
            yield { kind: "stage", stage: "document" };
            yield { kind: "opened", document: { documentId: "d1" } };
          },
        },
      } : {}),
      ...(config.resources === true ? {
        resources: {
          providers: new Map([["file", {
            /** @param {string} address */
            async *open(address) {
              records.resourceOpens.push(address);
              yield { ok: true, value: { absolutePath: `${REMOTE_PLACEHOLDER}\\src\\app.ts`, kind: "file" } };
              yield { ok: false, reason: "not-found" };
            },
          }]]),
        },
      } : {}),
      ...(config.execHostOption === "missing" ? {} : {
        "remote:execHostOption": config.execHostOption ?? {},
      }),
      uiWorkspace: {
        openSession: (/** @type {string} */ id) => records.openedSessions.push(id),
      },
      ...(config.desktopFiles === true ? {
        "remote:desktopFiles": {
          open: async (/** @type {unknown} */ request) => {
            records.desktopOpens.push(request);
            return { ok: true };
          },
          applications: async (/** @type {unknown} */ request) => {
            records.desktopApplications.push(request);
            return { ok: true };
          },
        },
      } : {}),
    } : {}),
    "remote:agentPresets": {
      list: async () => ({ ok: true, value: { presets: config.presets ?? [{ id: "standard", isDefault: true }] } }),
      select: async (/** @type {string} */ sessionId, /** @type {string} */ preset) => {
        records.selects.push([sessionId, preset]);
        return config.select === "refuse"
          ? { ok: false, error: { message: "preset 已锁定" } }
          : { ok: true };
      },
    },
    remote,
    ...(settings === undefined ? {} : { "remote:settings": settings }),
  };
  /** @type {Array<() => void>} */
  const effectDisposers = [];
  const ctx = {
    slots: {
      register: (/** @type {any} */ spec, /** @type {any} */ render) => {
        registrations.push({ spec, render });
        return { spec };
      },
      inject: (/** @type {string} */ _name, /** @type {() => Generator<any, void, unknown>} */ install) => {
        for (const entry of install()) void entry;
      },
    },
    get: (/** @type {string} */ name) => services[name],
    inject: (/** @type {string[]} */ names, /** @type {(scope: any) => void} */ install) => {
      const effect = (/** @type {() => unknown} */ callback) => {
        const disposer = callback();
        if (typeof disposer === "function") effectDisposers.push(/** @type {() => void} */ (disposer));
      };
      const scope = { get: (/** @type {string} */ name) => services[name], effect };
      if (names.includes("contextMenus")) {
        install({
          contextMenus: {
            register: (/** @type {any} */ options) => {
              menus.push(options);
              return () => {};
            },
          },
          sessions: services.sessions ?? { list: { getSnapshot: () => sessionSnapshot } },
          effect,
        });
        return;
      }
      if (names.includes("workspaces")) {
        // Cordis only invokes an injection callback once every named service
        // exists. Only the conversion injection names `remote:execHostOption`,
        // so an explicitly absent official service must suppress it.
        if (names.includes("remote:execHostOption") && services["remote:execHostOption"] === undefined) return;
        install(scope);
        return;
      }
      if (names.includes("remote")) {
        install({ ...scope, remote });
        return;
      }
      if (names.includes("remote:officeKit")) {
        if (services["remote:officeKit"] !== undefined) install(scope);
        else {
          records.officeKitInject = (/** @type {any} */ candidate) => {
            services["remote:officeKit"] = candidate;
            install(scope);
          };
        }
        return { dispose() { records.officeKitInjectDisposed = true; } };
      }
      if (names.includes("remote:officePreview")) {
        if (services["remote:officePreview"] !== undefined) install(scope);
        else {
          records.officePreviewInject = (/** @type {any} */ candidate) => {
            services["remote:officePreview"] = candidate;
            install(scope);
          };
        }
        return { dispose() { records.officePreviewInjectDisposed = true; } };
      }
      if (workspaceServices && (names.includes("sessions") || names.includes("remote:workspaceFiles") || names.includes("remote:execHostOption"))) install(scope);
    },
  };
  /** @param {{ workspaceId: string, path: string }} item - one newly added workspace. */
  const addWorkspace = (item) => {
    snapshot.items.push(item);
    for (const listener of workspaceListeners) listener();
  };
  /** @param {string} ns - the settings namespace that changed. */
  const emitSettings = (ns) => {
    for (const listener of [...settingsListeners]) listener(ns);
  };
  return { ctx, registrations, menus, addWorkspace, emitSettings, setSessions, setEnvironments, services, disposers: effectDisposers };
};

/** Unmount every root and clear the page before the next scenario. */
const clear = () => {
  for (const root of roots.splice(0)) root.unmount();
  for (const dispose of activeDisposers.splice(0).reverse()) dispose();
  document.body.innerHTML = "";
  records.selects.length = 0;
  records.updates.length = 0;
  records.fetches.length = 0;
  records.modeFetches.length = 0;
  records.menus.length = 0;
  records.sessionCreates.length = 0;
  records.workspaceCreates.length = 0;
  records.workspaceDeletes.length = 0;
  records.workspaceArchives.length = 0;
  records.openedSessions.length = 0;
  records.desktopOpens.length = 0;
  records.desktopApplications.length = 0;
  records.openedFiles.length = 0;
  records.workspaceFileCalls.length = 0;
  records.resourceOpens.length = 0;
  activeServices = undefined;
};

/**
 * Mount one scenario.
 * @param {any} [config] - summary/preset/paths/settings and the slots to mount.
 * @returns {{ slots: string[], menus: number }} what was mounted.
 */
const render = (config = {}) => {
  clear();
  const wanted = config.slots ?? ["banner"];
  const summary = config.summary ?? {};
  const projection = { value: config.preset ?? "standard" };
  const execHostProjection = { value: config.execHost ?? null };
  const sessionId = config.sessionId ?? "s1";
  /** @type {any} */
  const props = {
    sessionId,
    useSessions: (/** @type {(state: any) => any} */ selector) => selector({ byId: { [sessionId]: summary } }),
    useProjection: (/** @type {string} */ name) => name === "workingDirectoryHost" ? execHostProjection.value : projection.value,
    turn: config.turnText === undefined ? undefined : {
      data: {
        get: (/** @type {string} */ key) => key === "turn-tail"
          ? { closing: { blocks: [{ kind: "text", text: config.turnText }] } }
          : undefined,
      },
    },
    openFile: (/** @type {string} */ path) => records.openedFiles.push(path),
  };
  let statusFailuresRemaining = config.statusFailures ?? 0;
  let windowsPathsFailuresRemaining = config.windowsPathsFailures ?? 0;
  /** @type {{ url: string, method: string, body: unknown }[]} */
  window.fetch = async (/** @type {any} */ input, /** @type {any} */ init = {}) => {
    const url = String(input);
    if (url === "/api/wsl-env/session-modes" || url === "/api/wsl-env/session-modes/repair") {
      // Mode traffic is recorded separately: many older scenarios assert the
      // exact list of access/panel requests and must not see mode reads.
      records.modeFetches.push({ url, method: init.method ?? "GET", body: init.body ?? null });
      if (url === "/api/wsl-env/session-modes/repair") {
        if (config.modeRepair === "error") return json({ ok: false, error: "repair failed" }, 500);
        if (typeof config.modeRepairDelayMs === "number") await new Promise((resolve) => setTimeout(resolve, config.modeRepairDelayMs));
        return json({ ok: true, repaired: true });
      }
      if (config.modeSnapshot === "error") return json({ ok: false, error: "mode snapshot unavailable" }, 500);
      if (config.modeSnapshot === "invalid") return new Response("not json", { status: 200, headers: { "content-type": "text/plain" } });
      if (typeof config.modeSnapshotDelayMs === "number") await new Promise((resolve) => setTimeout(resolve, config.modeSnapshotDelayMs));
      return json(config.modeSnapshot ?? DEFAULT_MODE_SNAPSHOT);
    }
    records.fetches.push({ url, method: init.method ?? "GET", body: init.body ?? null });
    if (url.startsWith("/api/wsl-env/plugin-update")) {
      const method = String(init.method ?? "GET").toUpperCase();
      if (method === "POST") {
        return json(config.pluginUpdate ?? {
          updated: true,
          application: "applied",
          from: "0.26.4",
          to: "0.27.0",
          step: "install",
          installed: "0.27.0",
          running: "0.26.4",
          checkedAt: 5,
        });
      }
      return json(config.plugin ?? {
        installed: "0.26.4",
        running: "0.26.4",
        status: "current",
        checkedAt: 1,
        cached: false,
        updateSupported: true,
        canUpdate: false,
      });
    }
    if (url === "/api/wsl-env/migrations" || url.startsWith("/api/wsl-env/migrations/")) {
      const method = String(init.method ?? "GET").toUpperCase();
      if (method === "POST") return json({ ok: true });
      if (config.migrationFailure === "network") throw new Error("migration status route unreachable");
      if (config.migrationFailure === "invalid") {
        return new Response("not json", { status: 200, headers: { "content-type": "text/plain" } });
      }
      return json(config.migration ?? {
        ok: true,
        defaultMode: "b",
        autoMigrate: true,
        officialBundleAvailable: true,
        journal: null,
      }, config.migrationHttpStatus ?? 200);
    }
    if (url.startsWith("/api/wsl-env/status")) {
      if (statusFailuresRemaining > 0) {
        statusFailuresRemaining -= 1;
        return json({ error: "status unavailable" }, 503);
      }
      const parsedStatusUrl = new URL(url, "http://harness");
      const method = String(init.method ?? "GET").toUpperCase();
      const distro = parsedStatusUrl.searchParams.get("distro");
      if (method === "POST" && parsedStatusUrl.searchParams.get("action") === "runtime-retry") {
        if (typeof config.runtimeRetryDelayMs === "number") {
          await new Promise((resolve) => setTimeout(resolve, config.runtimeRetryDelayMs));
        }
        const queued = Array.isArray(config.runtimeRetries) ? config.runtimeRetries.shift() : undefined;
        return json(queued ?? config.runtimeRetry ?? { ok: true });
      }
      // A DELETE clears the stored verdict; a POST is the explicit repair; a
      // GET with full=1 is a read-only full doctor; other GETs check or list.
      if (method === "DELETE") {
        return json(config.clear ?? (distro === null ? { cleared: 1 } : { cleared: 1, distro }));
      }
      if (method === "POST") {
        if (typeof config.repairDelayMs === "number") {
          await new Promise((resolve) => setTimeout(resolve, config.repairDelayMs));
        }
        return json(config.repair ?? config.status ?? WINDOWS_STATUS);
      }
      if (new URL(url, "http://harness").searchParams.get("full") === "1") {
        if (typeof config.fullDelayMs === "number") {
          await new Promise((resolve) => setTimeout(resolve, config.fullDelayMs));
        }
        return json(config.full ?? config.statusFor?.[distro] ?? config.status ?? WINDOWS_STATUS);
      }
      if (distro !== null) return json(config.statusFor?.[distro] ?? config.status ?? WINDOWS_STATUS);
      return json(config.status ?? WINDOWS_STATUS);
    }
    if (url === "/api/wsl-env/open-in-app") return json(config.openInApp ?? { ok: true });
    if (url === "/api/wsl-env/windows-paths" || url.startsWith("/api/wsl-env/windows-paths?")) {
      if (windowsPathsFailuresRemaining > 0) {
        windowsPathsFailuresRemaining -= 1;
        return json({ error: "mapping route unavailable" }, 503);
      }
      return json(config.windowsPaths ?? { checkedAt: 42, mappings: [] });
    }
    if (url === "/api/wsl-env/remote-workspaces") {
      const parsed = typeof init.body === "string" ? JSON.parse(init.body) : {};
      if (typeof config.remoteCreateDelayMs === "number") {
        await new Promise((resolve) => setTimeout(resolve, config.remoteCreateDelayMs));
      }
      if (config.remoteCreate === "refuse") return json({ error: "placing the remote workspace failed" }, 500);
      if (config.remoteCreate === "invalid") {
        return new Response("not json", { status: 201, headers: { "content-type": "text/plain" } });
      }
      return json(config.remoteCreate ?? {
        path: REMOTE_PLACEHOLDER,
        host: parsed.host,
        remoteCwd: parsed.remoteCwd ?? REMOTE_CWD,
        created: true,
      }, 201);
    }
    if (url === "/api/wsl-env/remote-workspaces/resolve") {
      const parsed = typeof init.body === "string" ? JSON.parse(init.body) : {};
      if (typeof config.resolveDelayMs === "number") await new Promise((resolve) => setTimeout(resolve, config.resolveDelayMs));
      if (resolveFailuresRemaining > 0) {
        resolveFailuresRemaining -= 1;
        return json({ error: "resolve route unavailable" }, 503);
      }
      if (config.resolveMode === "negative") return json({ sessionId: "another-session" });
      if (config.resolveMode === "delay") {
        return json({ sessionId: parsed.sessionId, localPath: parsed.localPath ?? REMOTE_PLACEHOLDER, host: "wsl-ubuntu", remoteCwd: REMOTE_CWD, distro: "Ubuntu" });
      }
      if (config.resolveMode === "distroOnly") {
        return json({ sessionId: parsed.sessionId, localPath: parsed.localPath ?? REMOTE_PLACEHOLDER, remoteCwd: REMOTE_CWD, distro: "Ubuntu" });
      }
      if (config.resolveMap && typeof parsed.localPath === "string") {
        const mappedCwd = config.resolveMap[parsed.localPath] ?? config.resolveMap[parsed.localPath.toLowerCase()];
        if (typeof mappedCwd === "string") {
          return json({
            sessionId: parsed.sessionId,
            localPath: parsed.localPath,
            host: "wsl-ubuntu",
            remoteCwd: mappedCwd,
            distro: "Ubuntu",
          });
        }
      }
      return json({
        sessionId: parsed.sessionId,
        localPath: parsed.localPath ?? REMOTE_PLACEHOLDER,
        host: "wsl-ubuntu",
        remoteCwd: REMOTE_CWD,
        distro: "Ubuntu",
      });
    }
    if (url.startsWith("/api/wsl-env/policy")) {
      const method = String(init.method ?? "GET").toUpperCase();
      const search = new URL(url, "http://harness").searchParams;
      if (method === "GET" && search.get("detect") === "1") {
        const distro = search.get("distro") ?? "";
        return json(config.policyDetect ?? {
          distro,
          detectedPresets: ["npm", "cargo"],
          detectedPaths: ["~/.npm", "~/.cargo/registry", "~/.cargo/git"],
        });
      }
      if (method === "GET" && config.policyLoadFailure === true) {
        return json({ error: "Policy backend unavailable" }, 503);
      }
      if (method === "POST") {
        const parsed = typeof init.body === "string" ? JSON.parse(init.body) : {};
        if (parsed.action === "mkdir") {
          const paths = Array.isArray(parsed.paths) ? parsed.paths : [];
          return json(config.policyMkdir ?? {
            ok: true,
            distro: parsed.distro ?? "",
            created: paths.slice(0, 1),
            existing: paths.slice(1),
            rejected: [],
          });
        }
        if (parsed.action === "reset") {
          return json(config.policyReset ?? {
            ok: true,
            restartHint: true,
            policy: {
              distro: "",
              sessionSandbox: "auto",
              agentBackend: "auto",
              execHostSandboxMode: "workspace-write",
              writableRoots: [],
              denyReads: [],
              allowDevices: [],
              socketIsolation: "off",
              interopVisibility: "visible",
              networkIsolation: "inherit",
            },
            posture: "standard",
            patchPath: "C:\\\\Users\\\\you\\\\.dsh\\\\profiles\\\\default\\\\cordis.patch.yml",
            hasOverrides: false,
            drifts: [],
            nestedRowIds: [],
          });
        }
        return json(config.policySave ?? {
          ok: true,
          restartHint: true,
          policy: parsed,
          posture: "custom",
          patchPath: "C:\\\\Users\\\\you\\\\.dsh\\\\profiles\\\\default\\\\cordis.patch.yml",
          hasOverrides: true,
          drifts: [],
          nestedRowIds: [],
        });
      }
      return json(config.policyView ?? {
        policy: {
          distro: "",
          sessionSandbox: "auto",
          agentBackend: "auto",
          execHostSandboxMode: "workspace-write",
          writableRoots: [],
          denyReads: [],
          allowDevices: [],
          socketIsolation: "off",
          interopVisibility: "visible",
          networkIsolation: "inherit",
        },
        posture: "standard",
        patchPath: "C:\\\\Users\\\\you\\\\.dsh\\\\profiles\\\\default\\\\cordis.patch.yml",
        writable: true,
        hasOverrides: false,
        drifts: [],
        nestedRowIds: [],
      });
    }
    return json({ error: `unexpected fetch ${url}` }, 500);
  };
  const client = definition.factory((/** @type {string} */ name) => {
    if (name === "react") return React;
    throw new Error(`unexpected require(${name})`);
  });
  const created = createCtx(config);
  const { ctx, registrations } = created;
  addWorkspace = created.addWorkspace;
  fireSettings = created.emitSettings;
  setSessions = created.setSessions;
  setEnvironments = created.setEnvironments;
  activeServices = created.services;
  activeDisposers = created.disposers;
  let resolveFailuresRemaining = typeof config.resolveFailures === "number" ? config.resolveFailures : 0;
  /** @type {{ getSnapshot: () => unknown, subscribe: (fn: () => void) => () => void } | undefined} */
  let preEnvMirror;
  /** @type {{ getSnapshot: () => ReadonlySet<string>, subscribe: (fn: () => void) => () => void } | undefined} */
  let preUnavailMirror;
  if (config.sidebarWorkspaces === true) {
    // Mirror ui-session-panel subscribing to environments/unavailableDirectories
    // BEFORE installRemoteWorkspaceDisplay runs.
    const ws = created.services.workspaces;
    let envMirrorVal = ws.environments.getSnapshot();
    const envMirrorListeners = new Set();
    const offEnv = ws.environments.subscribe(() => {
      envMirrorVal = ws.environments.getSnapshot();
      for (const fn of [...envMirrorListeners]) fn();
    });
    activeDisposers.push(offEnv);
    preEnvMirror = {
      getSnapshot: () => envMirrorVal,
      subscribe: (fn) => { envMirrorListeners.add(fn); return () => envMirrorListeners.delete(fn); },
    };
    let unavailMirrorVal = ws.unavailableDirectories.getSnapshot();
    const unavailMirrorListeners = new Set();
    const offUnavail = ws.unavailableDirectories.subscribe(() => {
      unavailMirrorVal = ws.unavailableDirectories.getSnapshot();
      for (const fn of [...unavailMirrorListeners]) fn();
    });
    activeDisposers.push(offUnavail);
    preUnavailMirror = {
      getSnapshot: () => unavailMirrorVal,
      subscribe: (fn) => { unavailMirrorListeners.add(fn); return () => unavailMirrorListeners.delete(fn); },
    };
  }
  client.apply(ctx);
  records.menus.push(...created.menus);
  const mounted = [];
  if (config.sidebarWorkspaces === true && preEnvMirror !== undefined && preUnavailMirror !== undefined) {
    const ws = created.services.workspaces;
    const sess = created.services.sessions;
    const stats = { browserRenders: 0, crashed: null };
    /** @type {any} */ (window).__E2E__.sidebarStats = stats;
    // Mirror upstream ui-workspace stores.ts retainAccountKeys, which allocates
    // new groupExpansion/sessionOrderByAccount objects on every workspaces.items change.
    let viewState = { groupExpansion: {}, sessionOrderByAccount: {} };
    const viewListeners = new Set();
    const viewStore = {
      getSnapshot: () => viewState,
      subscribe: (fn) => { viewListeners.add(fn); return () => viewListeners.delete(fn); },
      retainAccountKeys: (keys) => {
        viewState = {
          groupExpansion: Object.fromEntries(Object.entries(viewState.groupExpansion).filter(([k]) => keys.includes(k))),
          sessionOrderByAccount: Object.fromEntries(Object.entries(viewState.sessionOrderByAccount).filter(([k]) => keys.includes(k))),
        };
        for (const fn of [...viewListeners]) fn();
      },
    };
    class SidebarBoundary extends React.Component {
      constructor(p) {
        super(p);
        this.state = { error: null };
      }
      static getDerivedStateFromError(error) {
        return { error };
      }
      componentDidCatch(error) {
        stats.crashed = String(error?.message ?? error);
      }
      render() {
        if (this.state.error) return React.createElement("div", { "data-slot-crashed": "sidebar.workspaces" }, String(this.state.error));
        return this.props.children;
      }
    }
    function WorkspaceBrowserProbe() {
      stats.browserRenders += 1;
      const wsSnap = React.useSyncExternalStore(
        (fn) => ws.list.subscribe(fn),
        () => ws.list.getSnapshot(),
      );
      const sessSnap = React.useSyncExternalStore(
        (fn) => sess.list.subscribe(fn),
        () => sess.list.getSnapshot(),
      );
      React.useSyncExternalStore(viewStore.subscribe, viewStore.getSnapshot);
      const items = React.useMemo(() => wsSnap.items.map((item) => ({ ...item })), [wsSnap.items]);
      React.useEffect(() => {
        viewStore.retainAccountKeys(items.map((item) => item.workspaceId));
      }, [items]);
      return React.createElement(
        "div",
        { "data-sidebar-list-area": "" },
        React.createElement("div", { "data-session-count": String(Object.keys(sessSnap.byId ?? {}).length) }),
        ...items.map((item) => React.createElement("div", { key: item.workspaceId, "data-row-key": `workspace:${item.workspaceId}`, "data-path": item.path }, item.title ?? item.workspaceId)),
      );
    }
    function ProjectRowProbe() {
      const targetSessionId = config.activeSessionId ?? "s-0";
      const wsSnap = React.useSyncExternalStore((fn) => ws.list.subscribe(fn), () => ws.list.getSnapshot());
      const sessSnap = React.useSyncExternalStore((fn) => sess.list.subscribe(fn), () => sess.list.getSnapshot());
      const envs = React.useSyncExternalStore(preEnvMirror.subscribe, preEnvMirror.getSnapshot);
      const unavail = React.useSyncExternalStore(preUnavailMirror.subscribe, preUnavailMirror.getSnapshot);
      const createdIn = sessSnap.byId?.[targetSessionId]?.cwd;
      const workspace = wsSnap.items.find((item) => item.sessionIds?.includes(targetSessionId));
      const resources = envs.find((row) => row.environmentId === workspace?.defaultEnvironmentId)?.resources ?? [];
      const others = createdIn === undefined ? [] : resources.filter((r) => r.path !== createdIn);
      const isUnavailable = createdIn !== undefined && unavail.has(createdIn);
      return React.createElement("div", {
        "data-project-row-probe": "",
        "data-cwd": createdIn ?? "",
        "data-extra-count": String(others.length),
        "data-unavailable": isUnavailable ? "true" : "false",
      }, `${createdIn ?? ""}${others.length > 0 ? ` +${others.length}` : ""}`);
    }
    const container = document.createElement("div");
    container.id = "slot-sidebar-workspaces";
    document.body.append(container);
    const root = createRoot(container);
    root.render(React.createElement(
      React.Fragment,
      null,
      React.createElement(SidebarBoundary, null, React.createElement(WorkspaceBrowserProbe)),
      React.createElement(ProjectRowProbe),
    ));
    roots.push(root);
    mounted.push("sidebarWorkspaces");
  }
  for (const kind of wanted) {
    const slot = /** @type {Record<string, string | { name: string, key?: string, id?: string }>} */ (SLOTS)[kind];
    const name = typeof slot === "string" ? slot : slot?.name;
    const registration = registrations.find((entry) => {
      if (entry.spec.name !== name) return false;
      if (typeof slot === "string") return true;
      if (slot?.key !== undefined) return entry.spec.key === slot.key;
      if (slot?.id !== undefined) return entry.spec.id === slot.id;
      return true;
    });
    if (registration === undefined) throw new Error(`no registration for ${typeof slot === "string" ? name : `${name}[${slot?.key ?? slot?.id ?? "any"}]`}`);
    const container = document.createElement("div");
    container.id = `slot-${kind}`;
    document.body.append(container);
    const root = createRoot(container);
    root.render(registration.render(kind === "panel"
      ? { close: () => {} }
      : kind === "permissionNotice"
        ? { preset: "danger-full-access", target: "session", dismiss: () => {}, ...(config.permissionProps ?? {}) }
        : props));
    roots.push(root);
    mounted.push(kind);
  }
  return { slots: mounted, menus: records.menus.length };
};

/** @type {any} */ (window).__E2E__ = {
  render,
  clear,
  records,
  /** @param {{ workspaceId: string, path: string }} item - add one workspace and notify subscribers. */
  addWorkspace: (item) => addWorkspace(item),
  /** @param {string} ns - the settings namespace that changed. */
  fireSettings: (ns) => fireSettings(ns),
  /** @param {Record<string, unknown>} byId @param {Record<string, unknown>} [projectionsBySession] */
  setSessions: (byId, projectionsBySession) => setSessions(byId, projectionsBySession),
  /** @param {unknown} next */
  setEnvironments: (next) => setEnvironments(next),
  getServices: () => activeServices,
  createWindowsPathStore,
  // Exposed so the browser suite can cover the defensive guards that a real
  // Cordis injection never reaches (missing catalog, missing create seam, a
  // create method the wrapper cannot replace).
  installWorkspaceConversion,
};
