/** Display adapter: show real WSL paths for remote-placeholder Sessions while
 * keeping official workspaceFiles requests on the internal Windows placeholder. */
import { isRemoteWorkspacePlaceholderPath, rawService, replaceMethod } from "./preset-consent.js";
import { service } from "./shared.js";
export const RESOLVE_PATH = "/api/wsl-env/remote-workspaces/resolve";
/** @param {{localPath:string,remoteCwd:string}} m @param {string} path */
export function remoteToLocalPath(m, path) {
  if (path === m.remoteCwd) return m.localPath;
  if (path.startsWith(m.remoteCwd + "/")) return m.localPath + "\\" + path.slice(m.remoteCwd.length + 1).split("/").join("\\");
  return path;
}
/** @param {{localPath:string,remoteCwd:string}} m @param {string} path */
export function localToRemotePath(m, path) {
  if (path === m.localPath) return m.remoteCwd;
  if (path.toLowerCase().startsWith(m.localPath.toLowerCase() + "\\")) return m.remoteCwd + "/" + path.slice(m.localPath.length + 1).split("\\").join("/");
  return path;
}
/**
 * Install display and request-path adapters on the raw client services.
 * @param {ClientContext} ctx - client root context.
 * @returns {() => void} disposer restoring official service objects.
 */
export function installRemoteWorkspaceDisplay(ctx) {
  const rawSessions = rawService(service(ctx, "sessions"));
  const rawFiles = rawService(service(ctx, "remote.workspaceFiles"));
  if (rawSessions === undefined || rawSessions === null || typeof rawSessions !== "object" || rawFiles === undefined || rawFiles === null || typeof rawFiles !== "object") return () => {};
  /** @type {Map<string, {localPath:string,remoteCwd:string}>} */
  const mappings = new Map();
  /** @type {Map<string, Promise<void>>} */
  const pending = new Map();
  /** @type {Set<Function>} */
  const listeners = new Set();
  /**
   * Bumped whenever a mapping resolves. The wrapped snapshot is cached per
   * original snapshot and mapping version: React's useSyncExternalStore
   * requires getSnapshot to return the same object until something changed,
   * and rebuilding the object on every read would make the workspace sidebar
   * re-render forever.
   */
  let mappingVersion = 0;
  /** @type {WeakMap<object, { version: number, snapshot: unknown }>} */
  const cachedSnapshots = new WeakMap();
  const originalGetSnapshot = Reflect.get(Reflect.get(rawSessions, "list"), "getSnapshot");
  /** @param {string} sessionId @param {string} [localPathHint] */
  function ensureMapping(sessionId, localPathHint) {
    if (mappings.has(sessionId) || pending.has(sessionId)) return;
    const request = typeof localPathHint === "string" ? { sessionId, localPath: localPathHint } : { sessionId };
    const p = fetch(RESOLVE_PATH, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(request) })
      .then((r) => r.ok ? r.json() : undefined)
      .then((v) => { const value = /** @type {Record<string, unknown>} */ (v); if (value && value.sessionId === sessionId && typeof value.localPath === "string" && typeof value.remoteCwd === "string") { if (!mappings.has(sessionId)) mappingVersion += 1; mappings.set(sessionId, { localPath: value.localPath, remoteCwd: value.remoteCwd }); } })
      .catch(() => {}).finally(() => { pending.delete(sessionId); for (const listener of listeners) { try { listener(); } catch {} } });
    pending.set(sessionId, p);
  }
  /** @type {Array<() => void>} */
  const disposers = [];
  const list = Reflect.get(rawSessions, "list");
  const snapshotWrap = (/** @type {Function} */ original) => function () {
    const snap = original.call(list); if (snap === null || typeof snap !== "object") return snap;
    const cached = cachedSnapshots.get(snap);
    if (cached !== undefined && cached.version === mappingVersion) return cached.snapshot;
    /** @type {Record<string, unknown>} */
    const byId = {}; let changed = false;
    for (const [id, row] of Object.entries(snap.byId ?? {})) {
      const r = /** @type {Record<string, unknown>} */ (row);
      const cwd = r.cwd;
      if (isRemoteWorkspacePlaceholderPath(cwd)) {
        ensureMapping(id, typeof cwd === "string" ? cwd : undefined); const m = mappings.get(id);
        if (m !== undefined) { byId[id] = { ...r, cwd: m.remoteCwd, projectionValues: { ...(r.projectionValues ?? {}), workingDirectory: m.remoteCwd } }; changed = true; continue; }
      }
      byId[id] = r;
    }
    if (!changed) { cachedSnapshots.set(snap, { version: mappingVersion, snapshot: snap }); return snap; }
    const projections = /** @type {Record<string, unknown>} */ ({ ...(snap.projectionsBySession ?? {}) });
    for (const [id, val] of Object.entries(projections)) { const m = mappings.get(id); if (m === undefined) continue; const v = /** @type {Record<string, unknown>} */ (val); const vals = v?.values; projections[id] = { ...v, values: { ...(vals !== null && typeof vals === "object" ? vals : {}), workingDirectory: m.remoteCwd } }; }
    const result = { ...snap, byId, projectionsBySession: projections };
    cachedSnapshots.set(snap, { version: mappingVersion, snapshot: result });
    return result;
  };
  let d = replaceMethod(list, "getSnapshot", snapshotWrap(originalGetSnapshot)); if (d) disposers.push(d);
  d = replaceMethod(list, "subscribe", (/** @type {Function} */ original) => function (/** @type {Function} */ listener) { listeners.add(listener); const unsub = original.call(list, listener); return () => { listeners.delete(listener); if (typeof unsub === "function") unsub(); }; }); if (d) disposers.push(d);
  const mapObject = (/** @type {unknown} */ value, /** @type {Record<string,string>} */ m, /** @type {Function} */ fn) => {
    if (typeof value === "string") return fn(m, value);
    if (value !== null && typeof value === "object") { let out = value; for (const key of ["absolutePath", "path"]) { const field = /** @type {Record<string, unknown>} */ (value)[key]; if (typeof field === "string") { if (out === value) out = { ...value }; /** @type {Record<string, unknown>} */ (out)[key] = fn(m, field); } } return out; }
    return value;
  };
  for (const name of ["stat", "read", "readBytes", "list"]) {
    const original = Reflect.get(rawFiles, name);
    if (typeof original !== "function") continue;
    /** @param {string} sessionId @param {unknown} path @param {...unknown} rest */
    const wrapped = async function (sessionId, path, ...rest) {
      ensureMapping(sessionId); const waiting = pending.get(sessionId); if (waiting !== undefined) await waiting; let p = path;
      const m = mappings.get(sessionId); if (m !== undefined && typeof path === "string") p = remoteToLocalPath(m, path);
      const result = await original.call(rawFiles, sessionId, p, ...rest);
      return m === undefined ? result : mapObject(result, m, localToRemotePath);
    };
    d = replaceMethod(rawFiles, name, wrapped); if (d) disposers.push(d);
  }
  const originalChanges = Reflect.get(rawFiles, "changes");
  if (typeof originalChanges === "function") {
    /** @param {string} sessionId @param {unknown} path @param {unknown} lifetime */
    const wrappedChanges = async function* (sessionId, path, lifetime) {
      ensureMapping(sessionId); const waiting = pending.get(sessionId); if (waiting !== undefined) await waiting; const m = mappings.get(sessionId); const p = m && typeof path === "string" ? remoteToLocalPath(m, path) : path; const stream = await originalChanges.call(rawFiles, sessionId, p, lifetime);
      for await (const frame of stream) yield m === undefined ? frame : mapObject(frame, m, localToRemotePath);
    };
    d = replaceMethod(rawFiles, "changes", wrappedChanges); if (d) disposers.push(d);
  }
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
        if (match === null) return stream;
        const sessionId = decodeURIComponent(match[1] ?? ""); ensureMapping(sessionId);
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
  return () => { for (const undo of disposers.reverse()) undo(); listeners.clear(); mappings.clear(); pending.clear(); };
}
