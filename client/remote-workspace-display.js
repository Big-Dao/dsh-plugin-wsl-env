/** Display adapter: show real WSL paths for remote-placeholder Sessions while
 * keeping official workspaceFiles requests on the internal Windows placeholder. */
import { isRemoteWorkspacePlaceholderPath, rawService, replaceMethod } from "./preset-consent.js";
import { platform, service } from "./shared.js";
export const RESOLVE_PATH = "/api/wsl-env/remote-workspaces/resolve";
/** @typedef {{ localPath: string, remoteCwd: string, host?: string, distro?: string }} RemotePathMapping */
/** @param {{localPath:string,remoteCwd:string}} m @param {string} path */
export function remoteToLocalPath(m, path) {
  const base = m.remoteCwd.length > 1 ? m.remoteCwd.replace(/\/+$/u, "") : m.remoteCwd;
  if (path === base) return m.localPath;
  if (base === "/") {
    if (!path.startsWith("/")) return path;
    const rel = path.slice(1);
    return rel.length === 0 ? m.localPath : m.localPath + "\\" + rel.split("/").join("\\");
  }
  if (path.startsWith(base + "/")) return m.localPath + "\\" + path.slice(base.length + 1).split("/").join("\\");
  return path;
}
/** @param {{localPath:string,remoteCwd:string}} m @param {string} path */
export function localToRemotePath(m, path) {
  if (path.toLowerCase() === m.localPath.toLowerCase()) return m.remoteCwd;
  if (path.toLowerCase().startsWith(m.localPath.toLowerCase() + "\\")) {
    const rel = path.slice(m.localPath.length + 1).split("\\").join("/");
    const base = m.remoteCwd.length > 1 ? m.remoteCwd.replace(/\/+$/u, "") : m.remoteCwd;
    return base === "/" ? "/" + rel : base + "/" + rel;
  }
  return path;
}
/**
 * Translate a displayed native WSL path back to the Windows UNC path a Host
 * desktop action can resolve: `\\wsl.localhost\<distro>\home\...`. The
 * official open-in-app routes and desktopFiles Remote receive Host paths, not
 * the POSIX path the workspace UI shows.
 * @param {RemotePathMapping} m - mapping that produced the displayed path.
 * @param {string} path - displayed native WSL path under m.remoteCwd.
 * @returns {string | undefined} the UNC path, or undefined outside the mapping or without a distro.
 */
export function remoteToWindowsPath(m, path) {
  if (typeof path !== "string" || path.length === 0) return undefined;
  const base = m.remoteCwd.length > 1 ? m.remoteCwd.replace(/\/+$/u, "") : m.remoteCwd;
  if (base.length === 0) return undefined;
  if (path !== base && !path.startsWith(base === "/" ? "/" : base + "/")) return undefined;
  const distro = typeof m.distro === "string" && m.distro.length > 0
    ? m.distro
    : typeof m.host === "string" ? m.host.replace(/^wsl-/iu, "") : "";
  if (distro.length === 0) return undefined;
  const rel = path === base ? "" : path.slice(base.length).replace(/^\/+/u, "");
  const winBase = base.split("/").join("\\");
  return `\\\\wsl.localhost\\${distro}${winBase}${rel.length > 0 ? "\\" + rel.split("/").join("\\") : ""}`;
}
/**
 * @typedef {{ now?: () => number, negativeTtlMs?: number, failureBaseMs?: number, failureMaxMs?: number }} RemoteDisplayOptions
 */
/**
 * Install display and request-path adapters on the raw client services.
 * @param {ClientContext} ctx - client root context.
 * @param {RemoteDisplayOptions} [options] - clock and retry bounds for tests.
 * @returns {() => void} disposer restoring official service objects.
 */
export function installRemoteWorkspaceDisplay(ctx, options = {}) {
  const now = typeof options.now === "function" ? options.now : () => Date.now();
  const negativeTtlMs = typeof options.negativeTtlMs === "number" && options.negativeTtlMs >= 0 ? options.negativeTtlMs : 45_000;
  const failureBaseMs = typeof options.failureBaseMs === "number" && options.failureBaseMs > 0 ? options.failureBaseMs : 2_000;
  const failureMaxMs = typeof options.failureMaxMs === "number" && options.failureMaxMs >= failureBaseMs ? options.failureMaxMs : 60_000;
  const rawSessions = rawService(service(ctx, "sessions"));
  const rawFiles = rawService(service(ctx, "remote:workspaceFiles"));
  const rawWorkspaces = rawService(service(ctx, "workspaces"));
  if (rawSessions === undefined || rawSessions === null || typeof rawSessions !== "object" || rawFiles === undefined || rawFiles === null || typeof rawFiles !== "object") return () => {};
  /** @type {Map<string, RemotePathMapping>} */
  const mappings = new Map();
  /** @type {Map<string, RemotePathMapping>} */
  const mappingsByLocalPath = new Map();
  /** @type {Map<string, Promise<void>>} */
  const pending = new Map();
  /** @type {Map<string, Promise<void>>} */
  const pendingByLocalPath = new Map();
  /** @type {Map<string, number>} */
  const negativeUntil = new Map();
  /** @type {Map<string, { failures: number, until: number }>} */
  const failureUntil = new Map();
  /** @type {Set<Function>} */
  const sessionListeners = new Set();
  /** @type {Set<Function>} */
  const workspaceListeners = new Set();
  /** @type {Set<Function>} */
  const envListeners = new Set();
  /** @type {Set<Function>} */
  const unavailListeners = new Set();
  /** @type {Set<"sessions" | "workspaces" | "envs" | "unavail">} */
  const dirtyScopes = new Set();
  let notifyScheduled = false;
  /** @type {ReturnType<typeof setTimeout> | undefined} */
  let notifyTimer;
  let flushing = false;
  let disposed = false;
  const clearNotifyTimer = () => { if (notifyTimer !== undefined) { clearTimeout(notifyTimer); notifyTimer = undefined; } };
  /**
   * Independent snapshot versions per wrapped store so resolving a Session
   * for an already-known placeholder root never invalidates `workspaces.list`
   * (avoiding cascading React #185 re-renders in WorkspaceBrowser).
   */
  let sessionsVersion = 0;
  let workspacesVersion = 0;
  let envsVersion = 0;
  let unavailVersion = 0;
  /** @type {WeakMap<object, { version: number, snapshot: unknown }>} */
  const cachedSnapshots = new WeakMap();
  const originalGetSnapshot = Reflect.get(Reflect.get(rawSessions, "list"), "getSnapshot");
  const workspacesList = rawWorkspaces === undefined || rawWorkspaces === null || typeof rawWorkspaces !== "object"
    ? undefined
    : Reflect.get(rawWorkspaces, "list");
  /** @param {unknown} maybeSet @param {Set<Function>} targets */
  const collectSet = (maybeSet, targets) => {
    if (maybeSet instanceof Set) {
      for (const listener of maybeSet) targets.add(listener);
    }
  };
  const flushNotify = () => {
    clearNotifyTimer();
    notifyScheduled = false;
    if (disposed || dirtyScopes.size === 0) return;
    const scopes = [...dirtyScopes];
    dirtyScopes.clear();
    /** @type {Set<Function>} */
    const targets = new Set();
    if (scopes.includes("sessions")) collectSet(sessionListeners, targets);
    if (scopes.includes("workspaces") || scopes.includes("envs")) {
      collectSet(workspaceListeners, targets);
      collectSet(envListeners, targets);
      // Wake listeners attached directly to ClientWorkspaceModel before this adapter installed (e.g. ui-session-panel mirrors).
      if (workspacesList !== undefined && workspacesList !== null && typeof workspacesList === "object") {
        collectSet(Reflect.get(workspacesList, "listeners"), targets);
      }
    }
    if (scopes.includes("unavail")) {
      collectSet(unavailListeners, targets);
      if (workspacesList !== undefined && workspacesList !== null && typeof workspacesList === "object") {
        collectSet(Reflect.get(workspacesList, "unavailableListeners"), targets);
      }
    }
    flushing = true;
    try {
      for (const listener of targets) {
        try { listener(); } catch { /* one subscriber's failure must not block the rest */ }
      }
    } finally {
      flushing = false;
    }
    if (!disposed && dirtyScopes.size > 0) scheduleNotify([]);
  };
  /** @param {Array<"sessions" | "workspaces" | "envs" | "unavail">} scopes */
  const scheduleNotify = (scopes) => {
    if (disposed) return;
    for (const scope of scopes) dirtyScopes.add(scope);
    if (flushing || dirtyScopes.size === 0) return;
    if (pending.size > 0) {
      if (notifyTimer === undefined) notifyTimer = setTimeout(flushNotify, 16);
      return;
    }
    clearNotifyTimer();
    if (notifyScheduled) return;
    notifyScheduled = true;
    queueMicrotask(flushNotify);
  };
  /**
   * Find the longest mapping whose placeholder root contains a Windows path.
   * @param {string} localPath - Windows path or subpath.
   * @returns {RemotePathMapping | undefined} best matching mapping.
   */
  function findMappingByLocalPath(localPath) {
    const low = localPath.toLowerCase();
    const exact = mappingsByLocalPath.get(low);
    if (exact !== undefined) return exact;
    /** @type {RemotePathMapping | undefined} */
    let best;
    for (const m of mappingsByLocalPath.values()) {
      const mLow = m.localPath.toLowerCase();
      if (low.startsWith(mLow + "\\") && (best === undefined || m.localPath.length > best.localPath.length)) best = m;
    }
    return best;
  }
  /**
   * Resolve one session/workspace mapping at most once at a time. Negative
   * answers are cached briefly, transport/HTTP failures back off
   * exponentially, and subscribers are woken coalesced on a microtask only
   * for the stores whose view actually changed.
   * @param {string} sessionId @param {string} [localPathHint]
   * @returns {Promise<void> | undefined} the shared lookup, when one runs.
   */
  function ensureMapping(sessionId, localPathHint) {
    if (disposed || mappings.has(sessionId)) return undefined;
    const hintKey = typeof localPathHint === "string" ? localPathHint.toLowerCase() : undefined;
    if (hintKey !== undefined && isRemoteWorkspacePlaceholderPath(localPathHint)) {
      const inFlight = pendingByLocalPath.get(hintKey);
      if (inFlight !== undefined) return inFlight;
    }
    const existing = pending.get(sessionId);
    if (existing !== undefined) return existing;
    const current = now();
    const negative = negativeUntil.get(sessionId);
    if (negative !== undefined) {
      if (current < negative) return undefined;
      negativeUntil.delete(sessionId);
    }
    const failure = failureUntil.get(sessionId);
    if (failure !== undefined && current < failure.until) return undefined;
    const request = typeof localPathHint === "string" ? { sessionId, localPath: localPathHint } : { sessionId };
    /** @type {Promise<void>} */
    let promise;
    const clearPending = () => {
      pending.delete(sessionId);
      if (hintKey !== undefined && pendingByLocalPath.get(hintKey) === promise) pendingByLocalPath.delete(hintKey);
    };
    promise = (async () => {
      try {
        const response = await fetch(RESOLVE_PATH, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(request) });
        if (!response || response.ok !== true) throw new Error("resolve failed");
        const raw = await response.json().catch(() => null);
        if (disposed) return;
        if (raw !== null && typeof raw === "object") {
          const value = /** @type {Record<string, unknown>} */ (raw);
          if (value.sessionId === sessionId && typeof value.localPath === "string" && typeof value.remoteCwd === "string") {
            failureUntil.delete(sessionId);
            negativeUntil.delete(sessionId);
            const entry = {
              localPath: value.localPath,
              remoteCwd: value.remoteCwd,
              ...(typeof value.host === "string" ? { host: value.host } : {}),
              ...(typeof value.distro === "string" && value.distro.length > 0 ? { distro: value.distro } : {}),
            };
            const localKey = entry.localPath.toLowerCase();
            /** @type {Array<"sessions" | "workspaces" | "envs" | "unavail">} */
            const scopes = [];
            if (!mappings.has(sessionId)) {
              mappings.set(sessionId, entry);
              sessionsVersion += 1;
              scopes.push("sessions");
            }
            const isNewLocal = !mappingsByLocalPath.has(localKey)
              || (hintKey !== undefined && hintKey !== localKey && !mappingsByLocalPath.has(hintKey));
            if (isNewLocal) {
              mappingsByLocalPath.set(localKey, entry);
              if (hintKey !== undefined) mappingsByLocalPath.set(hintKey, entry);
              workspacesVersion += 1;
              envsVersion += 1;
              unavailVersion += 1;
              scopes.push("workspaces", "envs", "unavail");
            }
            clearPending();
            if (scopes.length > 0) scheduleNotify(scopes);
            return;
          }
        }
        // `{ session: null }` (and any other success that names no mapping)
        // is an ordinary non-WSL session: remember it so every file read does
        // not ask the Host again.
        failureUntil.delete(sessionId);
        negativeUntil.set(sessionId, now() + negativeTtlMs);
      } catch {
        if (disposed) return;
        const previous = failureUntil.get(sessionId);
        const failures = (previous?.failures ?? 0) + 1;
        const delay = Math.min(failureBaseMs * (2 ** Math.min(failures - 1, 30)), failureMaxMs);
        failureUntil.set(sessionId, { failures, until: now() + delay });
      } finally {
        clearPending();
      }
    })();
    pending.set(sessionId, promise);
    if (hintKey !== undefined && !pendingByLocalPath.has(hintKey)) pendingByLocalPath.set(hintKey, promise);
    return promise;
  }
  /** @type {Array<() => void>} */
  const disposers = [];
  /** @param {object} target @param {Set<Function>} bucket */
  const wrapSubscribe = (target, bucket) => {
    const originalSubscribe = Reflect.get(target, "subscribe");
    if (typeof originalSubscribe !== "function") return;
    const undo = replaceMethod(target, "subscribe", function (/** @type {Function} */ listener) {
      bucket.add(listener);
      const unsub = originalSubscribe.call(target, listener);
      return () => { bucket.delete(listener); if (typeof unsub === "function") unsub(); };
    });
    if (undo) disposers.push(undo);
  };
  const list = Reflect.get(rawSessions, "list");
  const snapshotWrap = (/** @type {Function} */ original) => function () {
    const snap = original.call(list); if (snap === null || typeof snap !== "object") return snap;
    const cached = cachedSnapshots.get(snap);
    if (cached !== undefined && cached.version === sessionsVersion) return cached.snapshot;
    /** @type {Record<string, unknown>} */
    const byId = {}; let changed = false;
    for (const [id, row] of Object.entries(snap.byId ?? {})) {
      const r = /** @type {Record<string, unknown>} */ (row);
      const cwd = r.cwd;
      if (isRemoteWorkspacePlaceholderPath(cwd)) {
        const localCwd = typeof cwd === "string" ? cwd : undefined;
        let m = mappings.get(id) ?? (localCwd === undefined ? undefined : findMappingByLocalPath(localCwd));
        if (m === undefined) { ensureMapping(id, localCwd); m = mappings.get(id); }
        else if (!mappings.has(id)) mappings.set(id, m);
        if (m !== undefined) { byId[id] = { ...r, cwd: m.remoteCwd, localPath: r.cwd, projectionValues: { ...(r.projectionValues ?? {}), workingDirectory: m.remoteCwd } }; changed = true; continue; }
      }
      byId[id] = r;
    }
    if (!changed) { cachedSnapshots.set(snap, { version: sessionsVersion, snapshot: snap }); return snap; }
    const projections = /** @type {Record<string, unknown>} */ ({ ...(snap.projectionsBySession ?? {}) });
    for (const [id, val] of Object.entries(projections)) { const m = mappings.get(id); if (m === undefined) continue; const v = /** @type {Record<string, unknown>} */ (val); const vals = v?.values; projections[id] = { ...v, values: { ...(vals !== null && typeof vals === "object" ? vals : {}), workingDirectory: m.remoteCwd } }; }
    const result = { ...snap, byId, projectionsBySession: projections };
    cachedSnapshots.set(snap, { version: sessionsVersion, snapshot: result });
    return result;
  };
  let d = replaceMethod(list, "getSnapshot", snapshotWrap(originalGetSnapshot)); if (d) disposers.push(d);
  wrapSubscribe(list, sessionListeners);
  /** @param {string} localPath */
  const remotePathForLocal = (localPath) => {
    const m = findMappingByLocalPath(localPath);
    return m === undefined ? undefined : localToRemotePath(m, localPath);
  };
  /** @param {string} displayPath */
  const localPathForDisplay = (displayPath) => {
    /** @type {RemotePathMapping | undefined} */
    let best;
    for (const m of mappingsByLocalPath.values()) {
      const mapped = remoteToLocalPath(m, displayPath);
      if (mapped !== displayPath && (best === undefined || m.remoteCwd.length > best.remoteCwd.length)) best = m;
    }
    return best === undefined ? undefined : remoteToLocalPath(best, displayPath);
  };
  /** @param {unknown} resources @param {(path: string) => string | undefined} mapFn */
  const mapResources = (resources, mapFn) => {
    if (!Array.isArray(resources)) return resources;
    let changed = false;
    const next = resources.map((res) => {
      if (res === null || typeof res !== "object") return res;
      const r = /** @type {Record<string, unknown>} */ (res);
      if (typeof r.path !== "string") return res;
      const mapped = mapFn(r.path);
      if (mapped === undefined || mapped === r.path) return res;
      changed = true;
      return { ...r, path: mapped };
    });
    return changed ? next : resources;
  };
  /** @param {string} p */
  const mapEnvResourceToRemote = (p) => {
    if (!isRemoteWorkspacePlaceholderPath(p)) return undefined;
    const existing = remotePathForLocal(p);
    if (existing !== undefined) return existing;
    const key = `env:${p.toLowerCase()}`;
    ensureMapping(key, p);
    const m = mappings.get(key);
    return m === undefined ? undefined : localToRemotePath(m, p);
  };
  // The workspace sidebar reads the hover-card folder from `workspaces.list`,
  // not from a Session summary. Map that separate snapshot too, using a
  // synthetic key with the same authenticated resolve route (cold Sessions
  // already resolve from a local-path hint, so no live Session is required).
  if (workspacesList !== undefined && workspacesList !== null && typeof workspacesList === "object") {
    /** @type {WeakMap<object, { version: number, snapshot: unknown }>} */
    const cachedWorkspaceSnapshots = new WeakMap();
    const originalWorkspaceGetSnapshot = Reflect.get(workspacesList, "getSnapshot");
    if (typeof originalWorkspaceGetSnapshot === "function") {
      const workspaceSnapshotWrap = (/** @type {Function} */ original) => function () {
        const snap = original.call(workspacesList);
        if (snap === null || typeof snap !== "object") return snap;
        const cached = cachedWorkspaceSnapshots.get(snap);
        if (cached !== undefined && cached.version === workspacesVersion) return cached.snapshot;
        const items = Reflect.get(snap, "items");
        if (!Array.isArray(items)) return snap;
        let changed = false;
        const translated = /** @type {unknown[]} */ (items).map((item) => {
          if (item === null || typeof item !== "object") return item;
          const row = /** @type {Record<string, unknown>} */ (item);
          if (typeof row.path !== "string" || !isRemoteWorkspacePlaceholderPath(row.path)) return item;
          const key = `workspace:${String(row.workspaceId)}`;
          let m = mappings.get(key) ?? findMappingByLocalPath(row.path);
          if (m === undefined) {
            ensureMapping(key, row.path);
            m = mappings.get(key);
          }
          if (m === undefined) return item;
          changed = true;
          const remoteHost = typeof m.host === "string" && m.host.length > 0
            ? m.host
            : typeof m.distro === "string" && m.distro.length > 0 ? `wsl-${m.distro}` : undefined;
          return { ...row, path: m.remoteCwd, localPath: row.path, ...(remoteHost === undefined ? {} : { remoteHost }) };
        });
        if (!changed) { cachedWorkspaceSnapshots.set(snap, { version: workspacesVersion, snapshot: snap }); return snap; }
        const result = { ...snap, items: translated };
        cachedWorkspaceSnapshots.set(snap, { version: workspacesVersion, snapshot: result });
        return result;
      };
      d = replaceMethod(workspacesList, "getSnapshot", workspaceSnapshotWrap(originalWorkspaceGetSnapshot)); if (d) disposers.push(d);
      wrapSubscribe(workspacesList, workspaceListeners);
    }
  }
  if (rawWorkspaces !== undefined && rawWorkspaces !== null && typeof rawWorkspaces === "object") {
    // DSH 0.4.0 compares `workspaces.environments` resources against the
    // displayed Session cwd and checks them via `checkResources` /
    // `unavailableDirectories`. Keep all four faces aligned with POSIX paths.
    const envs = Reflect.get(rawWorkspaces, "environments");
    if (envs !== null && typeof envs === "object") {
      /** @type {WeakMap<object, { version: number, snapshot: unknown }>} */
      const cachedEnvs = new WeakMap();
      const origEnvGet = Reflect.get(envs, "getSnapshot");
      if (typeof origEnvGet === "function") {
        d = replaceMethod(envs, "getSnapshot", function () {
          const snap = origEnvGet.call(envs);
          if (!Array.isArray(snap)) return snap;
          const cached = cachedEnvs.get(snap);
          if (cached !== undefined && cached.version === envsVersion) return cached.snapshot;
          let changed = false;
          const translated = snap.map((env) => {
            if (env === null || typeof env !== "object") return env;
            const row = /** @type {Record<string, unknown>} */ (env);
            const mapped = mapResources(row.resources, mapEnvResourceToRemote);
            if (mapped === row.resources) return env;
            changed = true;
            return { ...row, resources: mapped };
          });
          const result = changed ? translated : snap;
          cachedEnvs.set(snap, { version: envsVersion, snapshot: result });
          return result;
        });
        if (d) disposers.push(d);
        wrapSubscribe(envs, envListeners);
        // Kick off resolution for baseline environments already loaded before this adapter installed when a model subscriber is already attached (e.g. ui-session-panel mirrors).
        const wsListeners = workspacesList !== undefined && workspacesList !== null && typeof workspacesList === "object" ? Reflect.get(workspacesList, "listeners") : undefined;
        const wsUnavailListeners = workspacesList !== undefined && workspacesList !== null && typeof workspacesList === "object" ? Reflect.get(workspacesList, "unavailableListeners") : undefined;
        if ((wsListeners instanceof Set && wsListeners.size > 0) || (wsUnavailListeners instanceof Set && wsUnavailListeners.size > 0)) envs.getSnapshot();
      }
    }
    const origCheckResources = Reflect.get(rawWorkspaces, "checkResources");
    if (typeof origCheckResources === "function") {
      d = replaceMethod(rawWorkspaces, "checkResources", async function (/** @type {unknown} */ resources) {
        if (Array.isArray(resources) && pending.size > 0 && resources.some((r) => typeof r?.path === "string" && r.path.startsWith("/"))) {
          await Promise.allSettled([...pending.values()]);
        }
        return origCheckResources.call(rawWorkspaces, mapResources(resources, localPathForDisplay));
      });
      if (d) disposers.push(d);
    }
    const unavail = Reflect.get(rawWorkspaces, "unavailableDirectories");
    if (unavail !== null && typeof unavail === "object") {
      /** @type {WeakMap<object, { version: number, snapshot: unknown }>} */
      const cachedUnavailable = new WeakMap();
      const origUnavailGet = Reflect.get(unavail, "getSnapshot");
      if (typeof origUnavailGet === "function") {
        d = replaceMethod(unavail, "getSnapshot", function () {
          const snap = origUnavailGet.call(unavail);
          if (!(snap instanceof Set)) return snap;
          const cached = cachedUnavailable.get(snap);
          if (cached !== undefined && cached.version === unavailVersion) return cached.snapshot;
          let changed = false;
          const next = new Set();
          for (const p of snap) {
            const remote = typeof p === "string" ? remotePathForLocal(p) : undefined;
            if (remote !== undefined) { next.add(remote); changed = true; continue; }
            if (typeof p === "string" && localPathForDisplay(p) !== undefined) { changed = true; continue; }
            next.add(p);
          }
          const result = changed ? next : snap;
          cachedUnavailable.set(snap, { version: unavailVersion, snapshot: result });
          return result;
        });
        if (d) disposers.push(d);
        wrapSubscribe(unavail, unavailListeners);
      }
    }
    const origUpdateEnv = Reflect.get(rawWorkspaces, "updateEnvironment");
    if (typeof origUpdateEnv === "function") {
      d = replaceMethod(rawWorkspaces, "updateEnvironment", async function (/** @type {unknown} */ environmentId, /** @type {unknown} */ resources, /** @type {unknown[]} */ ...rest) {
        const updated = await origUpdateEnv.call(rawWorkspaces, environmentId, mapResources(resources, localPathForDisplay), ...rest);
        if (updated === null || typeof updated !== "object") return updated;
        const row = /** @type {Record<string, unknown>} */ (updated);
        const mapped = mapResources(row.resources, remotePathForLocal);
        return mapped === row.resources ? updated : { ...row, resources: mapped };
      });
      if (d) disposers.push(d);
    }
    const origInsideInstall = Reflect.get(rawWorkspaces, "insideInstallationDirectory");
    if (typeof origInsideInstall === "function") {
      d = replaceMethod(rawWorkspaces, "insideInstallationDirectory", async function (/** @type {unknown} */ path, /** @type {unknown[]} */ ...rest) {
        const mapped = typeof path === "string" ? (localPathForDisplay(path) ?? path) : path;
        return origInsideInstall.call(rawWorkspaces, mapped, ...rest);
      });
      if (d) disposers.push(d);
    }
  }
  /**
   * The longest mapped remote cwd containing a displayed path wins.
   * @param {string} path - displayed native WSL path.
   * @returns {string | undefined} the Windows UNC path for a Host desktop operation.
   */
  function windowsPathForDisplay(path) {
    let best;
    let bestLength = -1;
    for (const m of mappings.values()) {
      const unc = remoteToWindowsPath(m, path);
      if (unc !== undefined && m.remoteCwd.length > bestLength) { best = unc; bestLength = m.remoteCwd.length; }
    }
    return best;
  }
  // The preview/document controls call the desktopFiles Remote with the
  // native WSL path shown in their file metadata. The Host verifies a Host
  // path, so hand it the equivalent WSL UNC path instead.
  const desktopFiles = rawService(service(ctx, "remote:desktopFiles"));
  if (desktopFiles !== undefined && desktopFiles !== null && typeof desktopFiles === "object") {
    for (const name of ["open", "applications"]) {
      const original = Reflect.get(desktopFiles, name);
      if (typeof original !== "function") continue;
      /**
       * @param {unknown} request
       * @param {...unknown} rest
       */
      const wrapped = async function (request, ...rest) {
        let target = request;
        if (request !== null && typeof request === "object") {
          const row = /** @type {Record<string, unknown>} */ (request);
          if (typeof row.path === "string") {
            const windowsPath = windowsPathForDisplay(row.path);
            if (windowsPath !== undefined) target = { ...row, path: windowsPath };
          }
        }
        return original.call(desktopFiles, target, ...rest);
      };
      d = replaceMethod(desktopFiles, name, wrapped); if (d) disposers.push(d);
    }
  }
  // The directory split button posts to the Host's `/open-in-app/open` route
  // through a bare `fetch` closure. Rewrite only that exact request's mapped
  // directory path; every other request keeps the original fetch untouched.
  const originalFetch = platform.fetch;
  if (typeof originalFetch === "function") {
    const wrappedFetch = async function (/** @type {Parameters<typeof fetch>[0]} */ input, /** @type {Parameters<typeof fetch>[1]} */ init) {
      if (typeof init?.method === "string" && init.method.toUpperCase() === "POST" && typeof init.body === "string") {
        const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
        if (/(?:^|\/)open-in-app\/open(?:[?#]|$)/u.test(url)) {
          try {
            const payload = /** @type {Record<string, unknown>} */ (JSON.parse(init.body));
            if (payload !== null && typeof payload === "object" && typeof payload.path === "string") {
              const windowsPath = windowsPathForDisplay(payload.path);
              if (windowsPath !== undefined) return originalFetch.call(platform, input, { ...init, body: JSON.stringify({ ...payload, path: windowsPath }) });
            }
          } catch { /* the official route classifies a malformed body */ }
        }
      }
      return originalFetch.call(platform, input, init);
    };
    platform.fetch = /** @type {typeof fetch} */ (wrappedFetch);
    disposers.push(() => { if (platform.fetch === wrappedFetch) platform.fetch = originalFetch; });
  }
  /**
   * Detect an explicit `WorkspaceLocation` carrying a non-empty `hostId`.
   * Remote sessions address native POSIX paths directly with `hostId`, so
   * the placeholder adapter must leave them untouched.
   * @param {unknown} target - `WorkspaceLocation`.
   * @returns {boolean} true when `target` names a remote execution host.
   */
  const isRemoteLocation = (target) => {
    if (target === null || typeof target !== "object") return false;
    const hostId = /** @type {Record<string, unknown>} */ (target).hostId;
    return typeof hostId === "string" && hostId.length > 0;
  };
  /**
   * Map a local `WorkspaceLocation` to the placeholder path.
   * @param {RemotePathMapping} m - session mapping.
   * @param {unknown} target - `WorkspaceLocation`.
   * @returns {unknown} translated target when local; original target otherwise.
   */
  const mapTargetToLocal = (m, target) => {
    if (target === null || typeof target !== "object" || isRemoteLocation(target)) return target;
    const record = /** @type {Record<string, unknown>} */ (target);
    if (typeof record.path !== "string") return target;
    return { ...record, path: remoteToLocalPath(m, record.path) };
  };
  /**
   * Map `readBytes` `options.baseFile` when the target is not host-qualified.
   * @param {RemotePathMapping} m - session mapping.
   * @param {unknown} options - raw `readBytes` options argument.
   * @returns {unknown} translated options object, or original value.
   */
  const mapReadBytesOptions = (m, options) => {
    if (options === null || typeof options !== "object") return options;
    const record = /** @type {Record<string, unknown>} */ (options);
    if (typeof record.baseFile !== "string") return options;
    return { ...record, baseFile: remoteToLocalPath(m, record.baseFile) };
  };
  /**
   * Rewrite `absolutePath` / `path` fields on direct payloads, `RemoteResult`
   * envelopes (`{ ok: true, value }`), and `WorkspaceFileWatchFrame` changes
   * (`{ kind: "change", change }`).
   * @param {unknown} value - raw RPC return value or watch frame.
   * @param {RemotePathMapping} m - session mapping.
   * @param {(mapping: RemotePathMapping, path: string) => string} fn - path mapper.
   * @returns {unknown} mapped copy when any field changed, else original value.
   */
  const mapObject = (value, m, fn) => {
    if (typeof value === "string") return fn(m, value);
    if (value === null || typeof value !== "object") return value;
    const record = /** @type {Record<string, unknown>} */ (value);
    let out = record;
    const clone = () => {
      if (out === record) out = { ...record };
      return out;
    };
    for (const key of ["absolutePath", "path"]) {
      const field = record[key];
      if (typeof field === "string") clone()[key] = fn(m, field);
    }
    if (record.ok === true && record.value !== null && typeof record.value === "object") {
      const mappedValue = mapObject(record.value, m, fn);
      if (mappedValue !== record.value) clone().value = mappedValue;
    }
    if (record.kind === "change" && record.change !== null && typeof record.change === "object") {
      const mappedChange = mapObject(record.change, m, fn);
      if (mappedChange !== record.change) clone().change = mappedChange;
    }
    return out;
  };
  for (const name of ["stat", "read", "readBytes", "writeBytes", "list", "search"]) {
    const original = Reflect.get(rawFiles, name);
    if (typeof original !== "function") continue;
    /** @param {string} sessionId @param {unknown} target @param {...unknown} rest */
    const wrapped = async function (sessionId, target, ...rest) {
      if (isRemoteLocation(target)) return original.call(rawFiles, sessionId, target, ...rest);
      ensureMapping(sessionId); const waiting = pending.get(sessionId); if (waiting !== undefined) await waiting;
      const m = mappings.get(sessionId);
      if (m === undefined) return original.call(rawFiles, sessionId, target, ...rest);
      const mappedTarget = mapTargetToLocal(m, target);
      const nextRest = name === "readBytes" && rest.length > 0
        ? [mapReadBytesOptions(m, rest[0]), ...rest.slice(1)]
        : rest;
      const result = await original.call(rawFiles, sessionId, mappedTarget, ...nextRest);
      return mapObject(result, m, localToRemotePath);
    };
    d = replaceMethod(rawFiles, name, wrapped); if (d) disposers.push(d);
  }
  const originalChanges = Reflect.get(rawFiles, "changes");
  if (typeof originalChanges === "function") {
    /** @param {string} sessionId @param {unknown} target @param {unknown} lifetime */
    const wrappedChanges = async function* (sessionId, target, lifetime) {
      if (isRemoteLocation(target)) {
        const stream = await originalChanges.call(rawFiles, sessionId, target, lifetime);
        for await (const frame of stream) yield frame;
        return;
      }
      ensureMapping(sessionId); const waiting = pending.get(sessionId); if (waiting !== undefined) await waiting;
      const m = mappings.get(sessionId);
      const mappedTarget = m === undefined ? target : mapTargetToLocal(m, target);
      const stream = await originalChanges.call(rawFiles, sessionId, mappedTarget, lifetime);
      for await (const frame of stream) yield m === undefined ? frame : mapObject(frame, m, localToRemotePath);
    };
    d = replaceMethod(rawFiles, "changes", wrappedChanges); if (d) disposers.push(d);
  }
  // Optional: DSH 0.4.1-alpha.1 routes Office previews by WorkspaceLocation
  // (`officeKit.render(sessionId, location, priority, signal)`). Wrap it when
  // present — or lazily when `remote:officeKit` mounts after this adapter — so
  // placeholder display paths map back to the Host coordinate and the returned
  // `absolutePath` maps back to the displayed Linux path, while leaving the
  // Blob bytes untouched.
  /**
   * Wrap one method on an optional Remote service immediately when present, or
   * lazily when it mounts after this adapter installs.
   * @param {"remote:officeKit" | "remote:officePreview"} serviceName - optional Remote service key.
   * @param {string} methodName - method name to replace on the raw service object.
   * @param {(raw: object, original: Function) => Function} buildWrapper - builds the replacement method.
   * @param {string} label - effect label for lazy disposal.
   */
  const attachOptionalRemote = (serviceName, methodName, buildWrapper, label) => {
    /** @type {WeakSet<object>} */
    const wrapped = new WeakSet();
    /** @param {unknown} candidate */
    const wrap = (candidate) => {
      const raw = rawService(candidate);
      if (raw === undefined || raw === null || typeof raw !== "object" || wrapped.has(raw)) return undefined;
      const orig = Reflect.get(raw, methodName);
      if (typeof orig !== "function") return undefined;
      const undo = replaceMethod(raw, methodName, buildWrapper(raw, orig));
      if (undo === undefined) return undefined;
      wrapped.add(raw);
      return () => { wrapped.delete(raw); undo(); };
    };
    const immediate = wrap(service(ctx, serviceName));
    if (immediate !== undefined) {
      disposers.push(immediate);
      return;
    }
    const injectFn = Reflect.get(ctx, "inject");
    if (typeof injectFn === "function") {
      const fork = injectFn.call(ctx, [serviceName], (/** @type {ClientScope} */ scope) => {
        const disp = wrap(service(scope, serviceName));
        if (disp !== undefined) scope.effect(() => disp, label);
      });
      if (fork !== null && typeof fork === "object" && typeof Reflect.get(fork, "dispose") === "function") {
        disposers.push(() => { Reflect.get(fork, "dispose").call(fork); });
      }
    }
  };
  attachOptionalRemote(
    "remote:officeKit",
    "render",
    (rawOfficeKit, origRender) => async function (/** @type {string} */ sessionId, /** @type {unknown} */ target, /** @type {unknown[]} */ ...rest) {
      if (isRemoteLocation(target)) return origRender.call(rawOfficeKit, sessionId, target, ...rest);
      ensureMapping(sessionId); const waiting = pending.get(sessionId); if (waiting !== undefined) await waiting;
      const m = mappings.get(sessionId);
      if (m === undefined) return origRender.call(rawOfficeKit, sessionId, target, ...rest);
      const result = await origRender.call(rawOfficeKit, sessionId, mapTargetToLocal(m, target), ...rest);
      return mapObject(result, m, localToRemotePath);
    },
    "wsl-env: remote officeKit path display",
  );
  // Optional: DSH 0.4.1-alpha.1 routes native Office frame-forwarding previews
  // through `officePreview.open(sessionId, request, signal)`, where `request`
  // carries optional `hostId` and absolute `path` alongside view identity.
  // Wrap it immediately or lazily so placeholder display paths map back to the
  // Host coordinate while preserving `hostId`, `address`, `owner`, `revision`,
  // and streamed progress frames untouched.
  attachOptionalRemote(
    "remote:officePreview",
    "open",
    (rawOfficePreview, origOpen) => async function* (/** @type {string} */ sessionId, /** @type {unknown} */ request, /** @type {unknown[]} */ ...rest) {
      if (isRemoteLocation(request)) {
        const stream = await origOpen.call(rawOfficePreview, sessionId, request, ...rest);
        for await (const frame of stream) yield frame;
        return;
      }
      ensureMapping(sessionId); const waiting = pending.get(sessionId); if (waiting !== undefined) await waiting;
      const m = mappings.get(sessionId);
      const mappedRequest = m === undefined ? request : mapTargetToLocal(m, request);
      const stream = await origOpen.call(rawOfficePreview, sessionId, mappedRequest, ...rest);
      for await (const frame of stream) yield frame;
    },
    "wsl-env: remote officePreview path display",
  );
  const hasHostQuery = (/** @type {string} */ address) => {
    const queryIndex = address.indexOf("?");
    if (queryIndex === -1) return false;
    const hashIndex = address.indexOf("#", queryIndex);
    const query = hashIndex === -1 ? address.slice(queryIndex + 1) : address.slice(queryIndex + 1, hashIndex);
    return query.split("&").some((part) => part.startsWith("host=") && part.length > 5);
  };
  // Preview tabs consume a separate `file` resource provider that may have
  // captured the original stat accessor before this adapter installed. Wrap
  // its metadata stream locally; Host processPath and Session cwd stay on the
  // placeholder so workspace attachment continues to validate.
  const rawResources = rawService(service(ctx, "resources"));
  const providers = rawResources === null || rawResources === undefined ? undefined : Reflect.get(rawResources, "providers");
  if (providers instanceof Map && providers.has("file")) {
    const fileProvider = providers.get("file");
    if (fileProvider !== null && typeof fileProvider === "object" && typeof Reflect.get(fileProvider, "open") === "function") {
      const originalOpen = Reflect.get(fileProvider, "open");
      const wrappedProvider = { ...fileProvider, open: (/** @type {string} */ address, /** @type {unknown} */ openContext) => {
        const match = /^dsh-resource:\/\/file\/session\/([^/]+)\//u.exec(address);
        const stream = originalOpen.call(fileProvider, address, openContext);
        if (match === null || hasHostQuery(address)) return stream;
        let sessionId = match[1] ?? "";
        try {
          sessionId = decodeURIComponent(sessionId);
        } catch {
          // A malformed percent escape names no resolvable session: leave
          // the stream untouched instead of throwing from the provider.
          return stream;
        }
        ensureMapping(sessionId);
        return (async function* () {
          const waiting = pending.get(sessionId); if (waiting !== undefined) await waiting;
          const m = mappings.get(sessionId);
          for await (const frame of stream) {
            const value = frame !== null && typeof frame === "object" ? /** @type {Record<string, unknown>} */ (frame).value : undefined;
            if (m !== undefined && frame?.ok === true && value !== null && typeof value === "object" && typeof /** @type {Record<string, unknown>} */ (value).absolutePath === "string") yield { ...frame, value: mapObject(value, m, localToRemotePath) };
            else yield frame;
          }
        })();
      } };
      providers.set("file", wrappedProvider);
      disposers.push(() => { if (providers.get("file") === wrappedProvider) providers.set("file", fileProvider); });
    }
  }
  return () => {
    disposed = true;
    clearNotifyTimer();
    for (const undo of disposers.reverse()) undo();
    dirtyScopes.clear();
    sessionListeners.clear();
    workspaceListeners.clear();
    envListeners.clear();
    unavailListeners.clear();
    mappings.clear();
    mappingsByLocalPath.clear();
    pending.clear();
    pendingByLocalPath.clear();
    negativeUntil.clear();
    failureUntil.clear();
  };
}
