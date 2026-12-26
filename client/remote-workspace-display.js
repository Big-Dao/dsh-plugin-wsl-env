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
  if (path === m.localPath) return m.remoteCwd;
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
  /** @type {Map<string, Promise<void>>} */
  const pending = new Map();
  /** @type {Map<string, number>} */
  const negativeUntil = new Map();
  /** @type {Map<string, { failures: number, until: number }>} */
  const failureUntil = new Map();
  /** @type {Set<Function>} */
  const listeners = new Set();
  let disposed = false;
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
  const notify = () => {
    for (const listener of [...listeners]) {
      try { listener(); } catch { /* one subscriber's failure must not block the rest */ }
    }
  };
  /**
   * Resolve one session/workspace mapping at most once at a time. Negative
   * answers are cached briefly, transport/HTTP failures back off
   * exponentially, and subscribers are woken only when a mapping really
   * appeared, never after a negative or failed lookup.
   * @param {string} sessionId @param {string} [localPathHint]
   * @returns {Promise<void> | undefined} the shared lookup, when one runs.
   */
  function ensureMapping(sessionId, localPathHint) {
    if (disposed || mappings.has(sessionId)) return undefined;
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
    const promise = (async () => {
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
            if (!mappings.has(sessionId)) {
              mappings.set(sessionId, {
                localPath: value.localPath,
                remoteCwd: value.remoteCwd,
                ...(typeof value.host === "string" ? { host: value.host } : {}),
                ...(typeof value.distro === "string" && value.distro.length > 0 ? { distro: value.distro } : {}),
              });
              mappingVersion += 1;
              notify();
            }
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
        pending.delete(sessionId);
      }
    })();
    pending.set(sessionId, promise);
    return promise;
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
        if (m !== undefined) { byId[id] = { ...r, cwd: m.remoteCwd, localPath: r.cwd, projectionValues: { ...(r.projectionValues ?? {}), workingDirectory: m.remoteCwd } }; changed = true; continue; }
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
  const originalSubscribe = Reflect.get(list, "subscribe");
  if (typeof originalSubscribe === "function") {
    d = replaceMethod(list, "subscribe", function (/** @type {Function} */ listener) {
      listeners.add(listener);
      const unsub = originalSubscribe.call(list, listener);
      return () => { listeners.delete(listener); if (typeof unsub === "function") unsub(); };
    }); if (d) disposers.push(d);
  }
  // The workspace sidebar reads the hover-card folder from `workspaces.list`,
  // not from a Session summary. Map that separate snapshot too, using a
  // synthetic key with the same authenticated resolve route (cold Sessions
  // already resolve from a local-path hint, so no live Session is required).
  const workspacesList = rawWorkspaces === undefined || rawWorkspaces === null || typeof rawWorkspaces !== "object"
    ? undefined
    : Reflect.get(rawWorkspaces, "list");
  if (workspacesList !== undefined && workspacesList !== null && typeof workspacesList === "object") {
    /** @type {WeakMap<object, { version: number, snapshot: unknown }>} */
    const cachedWorkspaceSnapshots = new WeakMap();
    const originalWorkspaceGetSnapshot = Reflect.get(workspacesList, "getSnapshot");
    if (typeof originalWorkspaceGetSnapshot === "function") {
      const workspaceSnapshotWrap = (/** @type {Function} */ original) => function () {
        const snap = original.call(workspacesList);
        if (snap === null || typeof snap !== "object") return snap;
        const cached = cachedWorkspaceSnapshots.get(snap);
        if (cached !== undefined && cached.version === mappingVersion) return cached.snapshot;
        const items = Reflect.get(snap, "items");
        if (!Array.isArray(items)) return snap;
        let changed = false;
        const translated = /** @type {unknown[]} */ (items).map((item) => {
          if (item === null || typeof item !== "object") return item;
          const row = /** @type {Record<string, unknown>} */ (item);
          if (typeof row.path !== "string" || !isRemoteWorkspacePlaceholderPath(row.path)) return item;
          const key = `workspace:${String(row.workspaceId)}`;
          ensureMapping(key, row.path);
          const m = mappings.get(key);
          if (m === undefined) return item;
          changed = true;
          const remoteHost = typeof m.host === "string" && m.host.length > 0
            ? m.host
            : typeof m.distro === "string" && m.distro.length > 0 ? `wsl-${m.distro}` : undefined;
          return { ...row, path: m.remoteCwd, localPath: row.path, ...(remoteHost === undefined ? {} : { remoteHost }) };
        });
        if (!changed) { cachedWorkspaceSnapshots.set(snap, { version: mappingVersion, snapshot: snap }); return snap; }
        const result = { ...snap, items: translated };
        cachedWorkspaceSnapshots.set(snap, { version: mappingVersion, snapshot: result });
        return result;
      };
      d = replaceMethod(workspacesList, "getSnapshot", workspaceSnapshotWrap(originalWorkspaceGetSnapshot)); if (d) disposers.push(d);
      const originalWorkspaceSubscribe = Reflect.get(workspacesList, "subscribe");
      if (typeof originalWorkspaceSubscribe === "function") {
        d = replaceMethod(workspacesList, "subscribe", function (/** @type {Function} */ listener) {
          listeners.add(listener);
          const unsub = originalWorkspaceSubscribe.call(workspacesList, listener);
          return () => { listeners.delete(listener); if (typeof unsub === "function") unsub(); };
        }); if (d) disposers.push(d);
      }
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
  const rawRemote = rawService(service(ctx, "remote"));
  const desktopFiles = rawService(service(ctx, "remote:desktopFiles")
    ?? (rawRemote !== null && rawRemote !== undefined && typeof rawRemote === "object" ? Reflect.get(rawRemote, "desktopFiles") : undefined));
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
   * On DSH 0.4.0-alpha.2+, remote sessions address native POSIX paths directly
   * with `hostId`, so the placeholder adapter must leave them untouched.
   * @param {unknown} target - legacy string path or `WorkspaceLocation`.
   * @returns {boolean} true when `target` names a remote execution host.
   */
  const isRemoteLocation = (target) => {
    if (target === null || typeof target !== "object") return false;
    const hostId = /** @type {Record<string, unknown>} */ (target).hostId;
    return typeof hostId === "string" && hostId.length > 0;
  };
  /**
   * Map a legacy string path or local `WorkspaceLocation` to the placeholder path.
   * @param {RemotePathMapping} m - session mapping.
   * @param {unknown} target - legacy string path or `WorkspaceLocation`.
   * @returns {unknown} translated target when local; original target otherwise.
   */
  const mapTargetToLocal = (m, target) => {
    if (typeof target === "string") return remoteToLocalPath(m, target);
    if (target === null || typeof target !== "object" || isRemoteLocation(target)) return target;
    const record = /** @type {Record<string, unknown>} */ (target);
    if (typeof record.path !== "string") return target;
    return { ...record, path: remoteToLocalPath(m, record.path) };
  };
  /**
   * Map `readBytes` `options.baseFile` when the target is not host-qualified.
   * @param {RemotePathMapping} m - session mapping.
   * @param {unknown} options - raw `readBytes` options argument.
   * @param {boolean} remoteHost - true when `target.hostId` is non-empty.
   * @returns {unknown} translated options object, or original value.
   */
  const mapReadBytesOptions = (m, options, remoteHost) => {
    if (remoteHost || options === null || typeof options !== "object") return options;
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
  for (const name of ["stat", "read", "readBytes", "list", "search"]) {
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
        ? [mapReadBytesOptions(m, rest[0], false), ...rest.slice(1)]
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
    for (const undo of disposers.reverse()) undo();
    listeners.clear();
    mappings.clear();
    pending.clear();
    negativeUntil.clear();
    failureUntil.clear();
  };
}
