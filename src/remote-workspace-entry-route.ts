/**
 * Opt-in authenticated HTTP endpoint for the future "Remote WSL workspace"
 * wizard. It creates only the local placeholder/marker; the client still calls
 * the official workspaces.create({path}) with the returned path to register it.
 * The row is not part of the shipped default composition.
 *
 * @module dsh-plugin-wsl-env/remote-workspace-entry-route
 */
import z from "@deepseek-ai/schemastery";
import { createRemoteWorkspacePlaceholder, defaultRemoteWorkspaceStore, planRemoteWorkspaceEntry, RemoteWorkspaceEntryError } from "./remote-workspace-entry.js";
import { WslRemoteWorkspaceFiles } from "./exec-host-files.js";
import { runtimePreparationSnapshots, workspaceChangesDiagnosticSnapshots } from "./environment-wsl-core.js";
import { mapRemoteWorkspaceLocalPathSync } from "./remote-workspace-files.js";
import { distroFromWslHandle } from "./remote-terminal.js";
export const name = "wsl-remote-workspaces";
export const REMOTE_WORKSPACE_ENTRY_PATH = "/api/wsl-env/remote-workspaces";
export const REMOTE_WORKSPACE_BIND_PATH = "/api/wsl-env/remote-workspaces/bind";
export const REMOTE_WORKSPACE_BROWSE_PATH = "/api/wsl-env/remote-workspaces/browse";
export const REMOTE_WORKSPACE_RESOLVE_PATH = "/api/wsl-env/remote-workspaces/resolve";
export const REMOTE_WORKSPACE_RUNTIME_PATH = "/api/wsl-env/remote-workspaces/runtime";
interface ConnectionRoute { readonly path: string; readonly methods: readonly string[]; readonly requestBody: "buffered" | "streaming"; readonly fetch: (request: Request) => Promise<Response> }
interface ContextFace { get?: (name: string) => unknown; inject?: (deps: readonly string[], cb: (scope: ContextFace) => void) => unknown; effect?: (callback: () => () => void, label?: string) => unknown; connection?: { readonly fetch?: { register?: (route: ConnectionRoute) => () => Promise<void> | void } } }
export const Config = z.object({ remoteWorkspaceStore: z.string().default(""), allowedHosts: z.array(z.string()).default([]) });
export interface EntryRouteOptions { readonly store: string; readonly allowedHosts: readonly string[] | (() => readonly string[]) }
export interface EntryBindOptions { readonly allowedHosts: readonly string[] | (() => readonly string[]); readonly bind: (sessionId: string, host: string, remoteCwd: string) => Promise<void> }
/** Build the exact-Fetch POST handler; exported for route-level tests. */
export function createRemoteWorkspaceEntryHandler(options: EntryRouteOptions): (request: Request) => Promise<Response> {
  const json = (body: unknown, status = 200) => Response.json(body, { status, headers: { "cache-control": "no-store" } });
  return async (request) => {
    if (request.method !== "POST") return json({ error: "method not allowed" }, 405);
    let input: unknown;
    try { input = await request.json(); } catch { return json({ error: "body must be JSON" }, 400); }
    const { host, remoteCwd } = (input ?? {}) as { host?: unknown; remoteCwd?: unknown };
    if (typeof host !== "string" || typeof remoteCwd !== "string") return json({ error: "host and remoteCwd must be strings" }, 400);
    const allowedHosts = typeof options.allowedHosts === "function" ? options.allowedHosts() : options.allowedHosts;
    if (!allowedHosts.includes(host)) return json({ error: `execution host ${JSON.stringify(host)} is not enabled for remote workspaces` }, 403);
    try {
      const plan = planRemoteWorkspaceEntry({ store: options.store, host, remoteCwd });
      const result = await createRemoteWorkspacePlaceholder(plan);
      return json({ path: result.placeholderPath, host: result.host, remoteCwd: result.remoteCwd, created: result.created }, result.created ? 201 : 200);
    } catch (error) {
      if (error instanceof RemoteWorkspaceEntryError) return json({ error: error.message, code: error.code }, error.code === "REMOTE_WORKSPACE_CONFLICT" ? 409 : 400);
      return json({ error: error instanceof Error ? error.message : String(error) }, 500);
    }
  };
}
/** Build the exact-Fetch session-binding handler. */
export function createRemoteWorkspaceBindHandler(options: EntryBindOptions): (request: Request) => Promise<Response> {
  const json = (body: unknown, status = 200) => Response.json(body, { status, headers: { "cache-control": "no-store" } });
  return async (request) => {
    if (request.method !== "POST") return json({ error: "method not allowed" }, 405);
    let input: unknown; try { input = await request.json(); } catch { return json({ error: "body must be JSON" }, 400); }
    const { sessionId, host, remoteCwd } = (input ?? {}) as { sessionId?: unknown; host?: unknown; remoteCwd?: unknown };
    if (typeof sessionId !== "string" || typeof host !== "string" || typeof remoteCwd !== "string") return json({ error: "sessionId, host and remoteCwd must be strings" }, 400);
    const allowedHosts = typeof options.allowedHosts === "function" ? options.allowedHosts() : options.allowedHosts;
    if (!allowedHosts.includes(host)) return json({ error: `execution host ${JSON.stringify(host)} is not enabled for remote workspaces` }, 403);
    try { await options.bind(sessionId, host, remoteCwd); return json({ ok: true }); }
    catch (error) { return json({ error: error instanceof Error ? error.message : String(error) }, 409); }
  };
}

/** Read-only listing contribution for the wizard directory picker. */
export interface EntryBrowseOptions { readonly allowedHosts: readonly string[] | (() => readonly string[]); readonly list: (host: string, path: string | undefined) => Promise<{ path: string; directories: readonly string[] }> }
/** Build the exact-Fetch directory listing handler. */
export function createRemoteWorkspaceBrowseHandler(options: EntryBrowseOptions): (request: Request) => Promise<Response> {
  const json = (body: unknown, status = 200) => Response.json(body, { status, headers: { "cache-control": "no-store" } });
  return async (request) => {
    if (request.method !== "POST") return json({ error: "method not allowed" }, 405);
    let input: unknown; try { input = await request.json(); } catch { return json({ error: "body must be JSON" }, 400); }
    const { host, path } = (input ?? {}) as { host?: unknown; path?: unknown };
    if (typeof host !== "string" || (path !== undefined && typeof path !== "string")) return json({ error: "host must be a string and path a string when given" }, 400);
    const allowedHosts = typeof options.allowedHosts === "function" ? options.allowedHosts() : options.allowedHosts;
    if (!allowedHosts.includes(host)) return json({ error: `execution host ${JSON.stringify(host)} is not enabled for remote workspaces` }, 403);
    try { return json(await options.list(host, path)); }
    catch (error) { return json({ error: error instanceof Error ? error.message : String(error) }, 400); }
  };
}

/** Resolve the local placeholder and selected remote directory for one live Session. */
export interface EntryResolveResult { readonly sessionId: string; readonly localPath: string; readonly host: string; readonly remoteCwd: string; readonly distro?: string }
/** Build the exact-Fetch session path lookup handler. */
export function createRemoteWorkspaceResolveHandler(options: { resolve: (sessionId: string, localPath?: string) => Promise<EntryResolveResult | undefined> }): (request: Request) => Promise<Response> {
  const json = (body: unknown, status = 200) => Response.json(body, { status, headers: { "cache-control": "no-store" } });
  return async (request) => {
    if (request.method !== "POST") return json({ error: "method not allowed" }, 405);
    let input: unknown; try { input = await request.json(); } catch { return json({ error: "body must be JSON" }, 400); }
    const { sessionId, localPath } = (input ?? {}) as { sessionId?: unknown; localPath?: unknown };
    if (typeof sessionId !== "string" || (localPath !== undefined && typeof localPath !== "string")) return json({ error: "sessionId must be a string and localPath a string when given" }, 400);
    try { const value = await options.resolve(sessionId, localPath); return json(value ?? { session: null }); }
    catch (error) { return json({ error: error instanceof Error ? error.message : String(error) }, 500); }
  };
}

/** Mount the opt-in row when a Host connection exposes the route registry. */
export function apply(ctx: ContextFace, config: { remoteWorkspaceStore?: string; allowedHosts?: string[] } = {}): void {
  if (typeof ctx.inject !== "function") return;
  ctx.inject(["connection"], (scope) => {
    const connection = scope.connection ?? (scope.get?.("connection") as ContextFace["connection"] | undefined);
    if (connection?.fetch === undefined || typeof connection.fetch.register !== "function") return;
    const configuredHosts = config.allowedHosts ?? [];
    const store = (config.remoteWorkspaceStore ?? "").trim() || defaultRemoteWorkspaceStore();
    const handler = createRemoteWorkspaceEntryHandler({
      store,
      allowedHosts: configuredHosts.length > 0 ? configuredHosts : () => {
        const registry = (ctx.get?.("execHosts") ?? scope.get?.("execHosts")) as { list?: () => { handle?: unknown }[] } | undefined;
        return (registry?.list?.() ?? []).map((entry) => String(entry.handle)).filter((handle) => handle.startsWith("wsl-"));
      },
    });
    const allowedHosts = config.allowedHosts ?? [];
    const hostList = allowedHosts.length > 0 ? allowedHosts : () => {
      const registry = (ctx.get?.("execHosts") ?? scope.get?.("execHosts")) as { list?: () => { handle?: unknown }[] } | undefined;
      return (registry?.list?.() ?? []).map((entry) => String(entry.handle)).filter((handle) => handle.startsWith("wsl-"));
    };
    const dispose = connection.fetch.register({ path: REMOTE_WORKSPACE_ENTRY_PATH, methods: ["POST"], requestBody: "buffered", fetch: handler });
    const bindHandler = createRemoteWorkspaceBindHandler({ allowedHosts: hostList, bind: async (sessionId, host, remoteCwd) => {
      // Resolve lazily: the Host services may mount after this route row.
      const lookup = (name: string) => ctx.get?.(name) ?? scope.get?.(name);
      const sessions = lookup("sessions") as { get?: (id: string) => unknown } | undefined;
      if (typeof sessions?.get !== "function") throw new Error("execution-host session binding is unavailable");
      const session = sessions.get(sessionId); if (session === undefined) throw new Error(`Session ${JSON.stringify(sessionId)} is not live`);
      // Official remote workspaces record both the allowed host list and the
      // Session's current host through execHostPolicy. Keep the legacy
      // toolExecHosts path only for hosts that predate that service.
      const policy = lookup("execHostPolicy") as {
        setAllowedHosts?: (session: unknown, hosts: readonly { kind: "exec-host"; id: string; cwd: string }[]) => void;
        setCurrentHost?: (agent: unknown, host: { kind: "exec-host"; id: string; cwd: string }, signal?: AbortSignal) => Promise<void>;
      } | undefined;
      if (typeof policy?.setAllowedHosts === "function" && typeof policy.setCurrentHost === "function") {
        const agents = lookup("agents") as { get?: (id: string) => unknown } | undefined;
        if (typeof agents?.get !== "function") throw new Error("execution-host session binding is unavailable");
        const agent = agents.get(sessionId);
        if (agent === undefined) throw new Error(`Session ${JSON.stringify(sessionId)} has no live Agent for execution-host binding`);
        const target = { kind: "exec-host" as const, id: host, cwd: remoteCwd };
        policy.setAllowedHosts(session, [target]);
        await policy.setCurrentHost(agent, target);
        return;
      }
      const hosts = lookup("toolExecHosts") as { set?: (session: unknown, target: { host: string; cwd: string }) => Promise<unknown> } | undefined;
      if (typeof hosts?.set !== "function") throw new Error("execution-host session binding is unavailable");
      await hosts.set(session, { host, cwd: remoteCwd });
    } });
    const disposeBind = connection.fetch.register({ path: REMOTE_WORKSPACE_BIND_PATH, methods: ["POST"], requestBody: "buffered", fetch: bindHandler });
    const browseHandler = createRemoteWorkspaceBrowseHandler({ allowedHosts: hostList, list: async (host, path) => {
      const registry = (ctx.get?.("execHosts") ?? scope.get?.("execHosts")) as { list?: () => { handle?: unknown }[]; handle?: (name: string) => unknown; capabilities?: (handle: unknown, options: { signal: AbortSignal }) => Promise<{ home?: string }> } | undefined;
      if (registry === undefined || typeof registry.handle !== "function") throw new Error("execution-host registry is unavailable");
      const root = "/";
      const files = new WslRemoteWorkspaceFiles(registry as never, host, root);
      let target = path?.trim() ?? "";
      if (target.length === 0) {
        const caps = await registry.capabilities?.(registry.handle(host), { signal: AbortSignal.timeout(30000) });
        target = caps?.home ?? "/";
      }
      const listing = await files.listDirectory(target, AbortSignal.timeout(30000));
      return { path: listing.path, directories: listing.entries.filter((entry) => entry.type === "directory").map((entry) => entry.name).sort((a, b) => a.localeCompare(b)) };
    } });
    const disposeBrowse = connection.fetch.register({ path: REMOTE_WORKSPACE_BROWSE_PATH, methods: ["POST"], requestBody: "buffered", fetch: browseHandler });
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
        if (host?.id !== undefined && typeof host.cwd === "string" && typeof localPath === "string" && host.id.startsWith("wsl-")) return resolved(localPath, host.id, host.cwd);
      }
      // Cold sessions are not live yet. Their header cwd still names the placeholder; the marker is authoritative for host/remote cwd.
      if (typeof hint === "string") {
        try { const mapped = mapRemoteWorkspaceLocalPathSync(store, hint); if (mapped !== undefined && mapped.host.startsWith("wsl-")) return resolved(hint, mapped.host, mapped.cwd); } catch { return undefined; }
      }
      return undefined;
    } });
    const disposeResolve = connection.fetch.register({ path: REMOTE_WORKSPACE_RESOLVE_PATH, methods: ["POST"], requestBody: "buffered", fetch: resolveHandler });
    const runtimeHandler = async (request: Request) => {
      if (request.method !== "GET") return Response.json({ error: "method not allowed" }, { status: 405 });
      return Response.json({ runtime: runtimePreparationSnapshots(), workspaceChanges: workspaceChangesDiagnosticSnapshots() }, { headers: { "cache-control": "no-store" } });
    };
    const disposeRuntime = connection.fetch.register({ path: REMOTE_WORKSPACE_RUNTIME_PATH, methods: ["GET"], requestBody: "buffered", fetch: runtimeHandler });
    scope.effect?.(() => () => { void dispose(); void disposeBind(); void disposeBrowse(); void disposeResolve(); void disposeRuntime(); }, `wsl-remote-workspaces: ${REMOTE_WORKSPACE_ENTRY_PATH}`);
  });
}
