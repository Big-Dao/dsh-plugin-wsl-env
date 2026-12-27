/**
 * Opt-in authenticated HTTP endpoint for the future "Remote WSL workspace"
 * wizard. It creates only the local placeholder/marker; the client still calls
 * the official workspaces.create({path}) with the returned path to register it.
 * The row is not part of the shipped default composition.
 *
 * @module dsh-plugin-wsl-env/remote-workspace-entry-route
 */
import { posix } from "node:path";
import z from "@deepseek-ai/schemastery";
import { createRemoteWorkspacePlaceholder, planRemoteWorkspaceEntry, RemoteWorkspaceEntryError } from "./remote-workspace-entry.js";
import { jsonResponse, readJsonPost, type RouteContextFace } from "./http-route.js";
import { resolveWslWorkspaceFilePath } from "./exec-host-files.js";
import { checkLegacyWslRemotePlaceholderWorkspace, normalizeWslNativeDirectoryPath } from "./exec-host-workspace.js";
import { runtimePreparationSnapshots, workspaceChangesDiagnosticSnapshots } from "./environment-wsl-core.js";
import { dirListingArgv, parseDirListing } from "./listing.js";
import { mapRemoteWorkspaceLocalPathSync, resolveRemoteWorkspaceStore } from "./remote-workspace-files.js";
import { distroFromWslHandle } from "./remote-terminal.js";
import { DEFAULT_WSL_PATH, linuxHomePath, runCaptureRaw } from "./wsl.js";
import { resolveWslHostHandle } from "./wsl-host-handle.js";
export const name = "wsl-remote-workspaces";
export const REMOTE_WORKSPACE_ENTRY_PATH = "/api/wsl-env/remote-workspaces";
export const REMOTE_WORKSPACE_BIND_PATH = "/api/wsl-env/remote-workspaces/bind";
export const REMOTE_WORKSPACE_BROWSE_PATH = "/api/wsl-env/remote-workspaces/browse";
export const REMOTE_WORKSPACE_PREPARE_PATH = "/api/wsl-env/remote-workspaces/prepare";
export const REMOTE_WORKSPACE_RESOLVE_PATH = "/api/wsl-env/remote-workspaces/resolve";
export const REMOTE_WORKSPACE_RUNTIME_PATH = "/api/wsl-env/remote-workspaces/runtime";
/** Read-only listing deadline for the lightweight distro-side directory walk. */
const REMOTE_WORKSPACE_BROWSE_TIMEOUT_MS = 30_000;
/** Upper bound on directory rows returned by one browse request. */
const REMOTE_WORKSPACE_BROWSE_MAX_ENTRIES = 10_000;
export const Config = z.object({ remoteWorkspaceStore: z.string().default(""), allowedHosts: z.array(z.string()).default([]), wslPath: z.string().default("wsl.exe") });
export interface EntryRouteOptions { readonly store: string; readonly allowedHosts: readonly string[] | (() => readonly string[]) }
export interface EntryBindOptions { readonly allowedHosts: readonly string[] | (() => readonly string[]); readonly bind: (sessionId: string, host: string, remoteCwd: string) => Promise<void> }
/**
 * Resolve a request's WSL handle against the enabled hosts case-insensitively
 * and return the canonical registered handle. An ambiguous match is a
 * conflict rather than an arbitrary pick.
 * @param host - requested handle (the client may still send the UNC distro's case).
 * @param allowedHosts - configured or registry-derived enabled handles.
 * @returns the canonical handle, or the HTTP refusal.
 */
function allowedWslHost(host: string, allowedHosts: readonly string[]): { handle: string } | { status: number; error: string } {
  const resolved = resolveWslHostHandle(host, allowedHosts);
  if (resolved.ok) return { handle: resolved.handle };
  return { status: resolved.reason === "ambiguous" ? 409 : 403, error: resolved.message };
}
/** Build the exact-Fetch POST handler; exported for route-level tests. */
export function createRemoteWorkspaceEntryHandler(options: EntryRouteOptions): (request: Request) => Promise<Response> {
  return async (request) => {
    const parsed = await readJsonPost(request);
    if (!parsed.ok) return parsed.response;
    const { host, remoteCwd } = (parsed.body ?? {}) as { host?: unknown; remoteCwd?: unknown };
    if (typeof host !== "string" || typeof remoteCwd !== "string") return jsonResponse({ error: "host and remoteCwd must be strings" }, 400);
    const allowedHosts = typeof options.allowedHosts === "function" ? options.allowedHosts() : options.allowedHosts;
    const allowed = allowedWslHost(host, allowedHosts);
    if ("error" in allowed) return jsonResponse({ error: allowed.error }, allowed.status);
    try {
      const plan = planRemoteWorkspaceEntry({ store: options.store, host: allowed.handle, remoteCwd });
      const result = await createRemoteWorkspacePlaceholder(plan);
      return jsonResponse({ path: result.placeholderPath, host: result.host, remoteCwd: result.remoteCwd, created: result.created }, result.created ? 201 : 200);
    } catch (error) {
      if (error instanceof RemoteWorkspaceEntryError) return jsonResponse({ error: error.message, code: error.code }, error.code === "REMOTE_WORKSPACE_CONFLICT" ? 409 : 400);
      return jsonResponse({ error: error instanceof Error ? error.message : String(error) }, 500);
    }
  };
}
/** Build the exact-Fetch session-binding handler. */
export function createRemoteWorkspaceBindHandler(options: EntryBindOptions): (request: Request) => Promise<Response> {
  return async (request) => {
    const parsed = await readJsonPost(request);
    if (!parsed.ok) return parsed.response;
    const { sessionId, host, remoteCwd } = (parsed.body ?? {}) as { sessionId?: unknown; host?: unknown; remoteCwd?: unknown };
    if (typeof sessionId !== "string" || typeof host !== "string" || typeof remoteCwd !== "string") return jsonResponse({ error: "sessionId, host and remoteCwd must be strings" }, 400);
    const allowedHosts = typeof options.allowedHosts === "function" ? options.allowedHosts() : options.allowedHosts;
    const allowed = allowedWslHost(host, allowedHosts);
    if ("error" in allowed) return jsonResponse({ error: allowed.error }, allowed.status);
    let normalizedCwd: string | undefined;
    try {
      const candidate = normalizeWslNativeDirectoryPath(remoteCwd.trim(), distroFromWslHandle(allowed.handle), "remoteCwd");
      normalizedCwd = candidate === undefined ? undefined : (posix.normalize(candidate).replace(/\/+$/u, "") || "/");
    } catch (error) {
      return jsonResponse({ error: error instanceof Error ? error.message : String(error) }, 400);
    }
    if (normalizedCwd === undefined || normalizedCwd === "/") {
      return jsonResponse({ error: "choose a project directory below the distro root" }, 400);
    }
    try { await options.bind(sessionId, allowed.handle, normalizedCwd); return jsonResponse({ ok: true }); }
    catch (error) { return jsonResponse({ error: error instanceof Error ? error.message : String(error) }, 409); }
  };
}

/** Read-only listing contribution for the wizard directory picker. */
export interface EntryBrowseOptions { readonly allowedHosts: readonly string[] | (() => readonly string[]); readonly list: (host: string, path: string | undefined) => Promise<{ path: string; directories: readonly string[] }> }
/** Options for {@link createWslBrowseLister}; the seams are for unit tests. */
export interface WslBrowseListerOptions {
  readonly wslPath?: string;
  readonly timeoutMs?: number;
  readonly home?: (distro: string, signal: AbortSignal) => Promise<string>;
  readonly run?: (argv: string[], signal: AbortSignal) => Promise<string>;
}
/**
 * List one directory through `wsl.exe` without opening the execution-host
 * connection. Opening that connection on a distro without its managed Electron
 * runtime starts a ~220 MB download plus install; the old 30s browse deadline
 * aborted it and discarded the partial download, so Browse could never finish
 * on a fresh distro such as Debian. Directory selection is only a lightweight
 * read, matching the WSL directory picker's own distro-side walk.
 *
 * @param options - optional executable, deadline and test seams.
 * @returns a lister for a `wsl-<distro>` host and optional absolute Linux path.
 */
export function createWslBrowseLister(options: WslBrowseListerOptions = {}): (host: string, path: string | undefined) => Promise<{ path: string; directories: string[] }> {
  const wslPath = options.wslPath ?? DEFAULT_WSL_PATH;
  const timeoutMs = options.timeoutMs ?? REMOTE_WORKSPACE_BROWSE_TIMEOUT_MS;
  const home = options.home ?? ((distro: string, signal: AbortSignal) => linuxHomePath(distro, { wslPath, signal }));
  const run = options.run ?? ((argv: string[], signal: AbortSignal) => runCaptureRaw(argv, signal));
  return async (host, requested) => {
    const distro = distroFromWslHandle(host);
    if (distro.length === 0) throw new Error(`execution host ${JSON.stringify(host)} is not a WSL host`);
    // Use a ref'd timer rather than AbortSignal.timeout: Node 22 unrefs that
    // timer, so a standalone lister test (and any otherwise-idle host waiting
    // only for this listing) could see the event loop drain before the deadline.
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(new DOMException("The operation was aborted due to timeout", "TimeoutError")), timeoutMs);
    try {
      const signal = controller.signal;
      let target = requested?.trim() ?? "";
      if (target.length === 0) target = await home(distro, signal);
      const resolved = resolveWslWorkspaceFilePath("/", target);
      const normalized = resolved.length > 1 ? resolved.replace(/\/+$/u, "") || "/" : resolved;
      const stdout = await run([wslPath, "-d", distro, "--exec", ...dirListingArgv(normalized)], signal);
      const { rows } = parseDirListing(stdout, normalized, normalized, REMOTE_WORKSPACE_BROWSE_MAX_ENTRIES);
      return { path: normalized, directories: rows.map((row) => row.name).sort((a, b) => a.localeCompare(b)) };
    } finally {
      clearTimeout(timer);
    }
  };
}
/** Prepare the execution runtime before creating a Session; progress is read from the runtime route. */
export interface EntryPrepareOptions {
  readonly allowedHosts: readonly string[] | (() => readonly string[]);
  readonly prepare: (host: string) => Promise<void>;
}
/** Build the exact-Fetch host-preparation POST handler. */
export function createRemoteWorkspacePrepareHandler(options: EntryPrepareOptions): (request: Request) => Promise<Response> {
  return async (request) => {
    const parsed = await readJsonPost(request);
    if (!parsed.ok) return parsed.response;
    const { host } = (parsed.body ?? {}) as { host?: unknown };
    if (typeof host !== "string") return jsonResponse({ error: "host must be a string" }, 400);
    const allowedHosts = typeof options.allowedHosts === "function" ? options.allowedHosts() : options.allowedHosts;
    const allowed = allowedWslHost(host, allowedHosts);
    if ("error" in allowed) return jsonResponse({ error: allowed.error }, allowed.status);
    try { await options.prepare(allowed.handle); return jsonResponse({ ok: true }); }
    catch (error) { return jsonResponse({ error: error instanceof Error ? error.message : String(error) }, 500); }
  };
}
/** Build the exact-Fetch directory listing handler. */
export function createRemoteWorkspaceBrowseHandler(options: EntryBrowseOptions): (request: Request) => Promise<Response> {
  return async (request) => {
    const parsed = await readJsonPost(request);
    if (!parsed.ok) return parsed.response;
    const { host, path } = (parsed.body ?? {}) as { host?: unknown; path?: unknown };
    if (typeof host !== "string" || (path !== undefined && typeof path !== "string")) return jsonResponse({ error: "host must be a string and path a string when given" }, 400);
    const allowedHosts = typeof options.allowedHosts === "function" ? options.allowedHosts() : options.allowedHosts;
    const allowed = allowedWslHost(host, allowedHosts);
    if ("error" in allowed) return jsonResponse({ error: allowed.error }, allowed.status);
    try { return jsonResponse(await options.list(allowed.handle, path)); }
    catch (error) { return jsonResponse({ error: error instanceof Error ? error.message : String(error) }, 400); }
  };
}

/** Resolve the local placeholder and selected remote directory for one live Session. */
export interface EntryResolveResult { readonly sessionId: string; readonly localPath: string; readonly host: string; readonly remoteCwd: string; readonly distro?: string }
/** Build the exact-Fetch session path lookup handler. */
export function createRemoteWorkspaceResolveHandler(options: { resolve: (sessionId: string, localPath?: string) => Promise<EntryResolveResult | undefined> }): (request: Request) => Promise<Response> {
  return async (request) => {
    const parsed = await readJsonPost(request);
    if (!parsed.ok) return parsed.response;
    const { sessionId, localPath } = (parsed.body ?? {}) as { sessionId?: unknown; localPath?: unknown };
    if (typeof sessionId !== "string" || (localPath !== undefined && typeof localPath !== "string")) return jsonResponse({ error: "sessionId must be a string and localPath a string when given" }, 400);
    try { const value = await options.resolve(sessionId, localPath); return jsonResponse(value ?? { session: null }); }
    catch (error) { return jsonResponse({ error: error instanceof Error ? error.message : String(error) }, 500); }
  };
}

/** Mount the opt-in row when a Host connection exposes the route registry. */
export function apply(ctx: RouteContextFace, config: { remoteWorkspaceStore?: string; allowedHosts?: string[]; wslPath?: string } = {}): void {
  if (typeof ctx.inject !== "function") return;
  ctx.inject(["connection"], (scope) => {
    const connection = scope.connection ?? (scope.get?.("connection") as RouteContextFace["connection"] | undefined);
    if (connection?.fetch === undefined || typeof connection.fetch.register !== "function") return;
    const configuredHosts = config.allowedHosts ?? [];
    const store = resolveRemoteWorkspaceStore(config.remoteWorkspaceStore);
    const hostList = configuredHosts.length > 0 ? configuredHosts : () => {
      const registry = (ctx.get?.("execHosts") ?? scope.get?.("execHosts")) as { list?: () => { handle?: unknown }[] } | undefined;
      return (registry?.list?.() ?? []).map((entry) => String(entry.handle)).filter((handle) => /^wsl-/iu.test(handle));
    };
    const handler = createRemoteWorkspaceEntryHandler({ store, allowedHosts: hostList });
    const dispose = connection.fetch.register({ path: REMOTE_WORKSPACE_ENTRY_PATH, methods: ["POST"], requestBody: "buffered", fetch: handler });
    const bindHandler = createRemoteWorkspaceBindHandler({ allowedHosts: hostList, bind: async (sessionId, host, remoteCwd) => {
      // Resolve lazily: the Host services may mount after this route row.
      const lookup = (name: string) => ctx.get?.(name) ?? scope.get?.(name);
      const sessions = lookup("sessions") as { get?: (id: string) => unknown } | undefined;
      if (typeof sessions?.get !== "function") throw new Error("execution-host session binding is unavailable");
      const session = sessions.get(sessionId); if (session === undefined) throw new Error(`Session ${JSON.stringify(sessionId)} is not live`);
      const wd = lookup("workingDirectory") as { get?: (session: unknown) => string | undefined } | undefined;
      if (typeof wd?.get !== "function") throw new Error("execution-host session workspace verification is unavailable");
      const localPath = wd.get(session);
      if (typeof localPath !== "string" || localPath.trim().length === 0) {
        throw new Error(`Session ${JSON.stringify(sessionId)} has no workspace directory to verify`);
      }
      const mapped = mapRemoteWorkspaceLocalPathSync(store, localPath);
      if (mapped === undefined) {
        throw new Error(`Session ${JSON.stringify(sessionId)} workspace is not a remote-workspace placeholder`);
      }
      const verdict = checkLegacyWslRemotePlaceholderWorkspace({
        host,
        hostDistro: distroFromWslHandle(host),
        marker: mapped,
        remoteCwd,
      });
      if (!verdict.ok) throw new Error(verdict.detail);
      // Official remote workspaces record both the allowed host list and the
      // Session's current host through execHostPolicy. Keep the legacy
      // toolExecHosts path only for hosts that predate that service.
      type AllowedHost = { kind: "exec-host"; id: string; cwd: string };
      const policy = lookup("execHostPolicy") as {
        allowedHosts?: (session: unknown) => readonly AllowedHost[];
        currentHost?: (session: unknown) => AllowedHost | undefined;
        setAllowedHosts?: (session: unknown, hosts: readonly AllowedHost[]) => void;
        setCurrentHost?: (agent: unknown, host: AllowedHost, signal?: AbortSignal) => Promise<void>;
      } | undefined;
      if (typeof policy?.setAllowedHosts === "function" && typeof policy.setCurrentHost === "function") {
        const agents = lookup("agents") as { get?: (id: string) => unknown } | undefined;
        if (typeof agents?.get !== "function") throw new Error("execution-host session binding is unavailable");
        const agent = agents.get(sessionId);
        if (agent === undefined) throw new Error(`Session ${JSON.stringify(sessionId)} has no live Agent for execution-host binding`);
        const target = { kind: "exec-host" as const, id: host, cwd: remoteCwd };
        const priorCurrent = typeof policy.currentHost === "function" ? policy.currentHost(session) : undefined;
        const previousAllowed: readonly AllowedHost[] = typeof policy.allowedHosts === "function"
          ? [...policy.allowedHosts(session)]
          : priorCurrent !== undefined && priorCurrent.kind === "exec-host" ? [priorCurrent] : [];
        policy.setAllowedHosts(session, [target]);
        try {
          await policy.setCurrentHost(agent, target);
        } catch (error) {
          try { policy.setAllowedHosts(session, previousAllowed); } catch { /* preserve switch error */ }
          throw error;
        }
        return;
      }
      const hosts = lookup("toolExecHosts") as { set?: (session: unknown, target: { host: string; cwd: string }) => Promise<unknown> } | undefined;
      if (typeof hosts?.set !== "function") throw new Error("execution-host session binding is unavailable");
      await hosts.set(session, { host, cwd: remoteCwd });
    } });
    const disposeBind = connection.fetch.register({ path: REMOTE_WORKSPACE_BIND_PATH, methods: ["POST"], requestBody: "buffered", fetch: bindHandler });
    const browseHandler = createRemoteWorkspaceBrowseHandler({
      allowedHosts: hostList,
      list: createWslBrowseLister({ wslPath: config.wslPath?.trim() || undefined }),
    });
    const disposeBrowse = connection.fetch.register({ path: REMOTE_WORKSPACE_BROWSE_PATH, methods: ["POST"], requestBody: "buffered", fetch: browseHandler });
    const prepareHandler = createRemoteWorkspacePrepareHandler({
      allowedHosts: hostList,
      prepare: async (host) => {
        const lookup = (name: string) => ctx.get?.(name) ?? scope.get?.(name);
        const runtime = lookup("wslEnvironmentRuntime") as { prepare?: (distro: string, signal?: AbortSignal) => Promise<void> } | undefined;
        // A custom composition may mount the provider without this helper;
        // creation still proceeds and its transport prepares on first use.
        if (runtime === undefined || typeof runtime.prepare !== "function") return;
        const distro = distroFromWslHandle(host);
        if (distro.length === 0) throw new Error(`execution host ${JSON.stringify(host)} is not a WSL host`);
        await runtime.prepare(distro);
      },
    });
    const disposePrepare = connection.fetch.register({ path: REMOTE_WORKSPACE_PREPARE_PATH, methods: ["POST"], requestBody: "buffered", fetch: prepareHandler });
    const resolveHandler = createRemoteWorkspaceResolveHandler({ resolve: async (sessionId, hint) => {
      const sessions = (ctx.get?.("sessions") ?? scope.get?.("sessions")) as { get?: (id: string) => unknown } | undefined;
      const wd = (ctx.get?.("workingDirectory") ?? scope.get?.("workingDirectory")) as { get?: (session: unknown) => string | undefined; host?: (session: unknown) => { id?: string; cwd?: string } | undefined } | undefined;
      /** Resolve the distribution name for a Host desktop handoff (the default handle is `wsl-<distro>`). */
      const distroOf = (host: string): string | undefined => {
        try {
          const registry = (ctx.get?.("execHosts") ?? scope.get?.("execHosts")) as { handle?: (name: string) => unknown; get?: (handle: unknown) => { displayName?: string } | undefined } | undefined;
          const handle = registry?.handle?.(host) ?? host;
          const display = registry?.get?.(handle)?.displayName?.trim();
          if (display !== undefined && display.length > 0) return display;
        } catch { /* fall back to the default handle naming */ }
        return distroFromWslHandle(host) || undefined;
      };
      const resolved = (localPath: string, host: string, remoteCwd: string): EntryResolveResult => {
        const distro = distroOf(host);
        return distro === undefined ? { sessionId, localPath, host, remoteCwd } : { sessionId, localPath, host, remoteCwd, distro };
      };
      const session = sessions?.get?.(sessionId);
      if (session !== undefined) {
        const host = wd?.host?.(session); const localPath = wd?.get?.(session);
        if (host?.id !== undefined && typeof host.cwd === "string" && typeof localPath === "string" && /^wsl-/iu.test(host.id)) return resolved(localPath, host.id, host.cwd);
      }
      // Cold sessions are not live yet. Their header cwd still names the placeholder; the marker is authoritative for host/remote cwd.
      if (typeof hint === "string") {
        try { const mapped = mapRemoteWorkspaceLocalPathSync(store, hint); if (mapped !== undefined && /^wsl-/iu.test(mapped.host)) return resolved(hint, mapped.host, mapped.cwd); } catch { return undefined; }
      }
      return undefined;
    } });
    const disposeResolve = connection.fetch.register({ path: REMOTE_WORKSPACE_RESOLVE_PATH, methods: ["POST"], requestBody: "buffered", fetch: resolveHandler });
    const runtimeHandler = async (request: Request) => {
      if (request.method !== "GET") return jsonResponse({ error: "method not allowed" }, 405);
      return jsonResponse({ runtime: runtimePreparationSnapshots(), workspaceChanges: workspaceChangesDiagnosticSnapshots() });
    };
    const disposeRuntime = connection.fetch.register({ path: REMOTE_WORKSPACE_RUNTIME_PATH, methods: ["GET"], requestBody: "buffered", fetch: runtimeHandler });
    scope.effect?.(() => () => { void dispose(); void disposeBind(); void disposeBrowse(); void disposePrepare(); void disposeResolve(); void disposeRuntime(); }, `wsl-remote-workspaces: ${REMOTE_WORKSPACE_ENTRY_PATH}`);
  });
}
