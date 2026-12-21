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
export const Config = z.object({ remoteWorkspaceStore: z.string().default(""), allowedHosts: z.array(z.string()).default([]) });
/** Build the exact-Fetch POST handler; exported for route-level tests. */
export function createRemoteWorkspaceEntryHandler(options) {
    const json = (body, status = 200) => Response.json(body, { status, headers: { "cache-control": "no-store" } });
    return async (request) => {
        if (request.method !== "POST")
            return json({ error: "method not allowed" }, 405);
        let input;
        try {
            input = await request.json();
        }
        catch {
            return json({ error: "body must be JSON" }, 400);
        }
        const { host, remoteCwd } = (input ?? {});
        if (typeof host !== "string" || typeof remoteCwd !== "string")
            return json({ error: "host and remoteCwd must be strings" }, 400);
        const allowedHosts = typeof options.allowedHosts === "function" ? options.allowedHosts() : options.allowedHosts;
        if (!allowedHosts.includes(host))
            return json({ error: `execution host ${JSON.stringify(host)} is not enabled for remote workspaces` }, 403);
        try {
            const plan = planRemoteWorkspaceEntry({ store: options.store, host, remoteCwd });
            const result = await createRemoteWorkspacePlaceholder(plan);
            return json({ path: result.placeholderPath, host: result.host, remoteCwd: result.remoteCwd, created: result.created }, result.created ? 201 : 200);
        }
        catch (error) {
            if (error instanceof RemoteWorkspaceEntryError)
                return json({ error: error.message, code: error.code }, error.code === "REMOTE_WORKSPACE_CONFLICT" ? 409 : 400);
            return json({ error: error instanceof Error ? error.message : String(error) }, 500);
        }
    };
}
/** Build the exact-Fetch session-binding handler. */
export function createRemoteWorkspaceBindHandler(options) {
    const json = (body, status = 200) => Response.json(body, { status, headers: { "cache-control": "no-store" } });
    return async (request) => {
        if (request.method !== "POST")
            return json({ error: "method not allowed" }, 405);
        let input;
        try {
            input = await request.json();
        }
        catch {
            return json({ error: "body must be JSON" }, 400);
        }
        const { sessionId, host, remoteCwd } = (input ?? {});
        if (typeof sessionId !== "string" || typeof host !== "string" || typeof remoteCwd !== "string")
            return json({ error: "sessionId, host and remoteCwd must be strings" }, 400);
        const allowedHosts = typeof options.allowedHosts === "function" ? options.allowedHosts() : options.allowedHosts;
        if (!allowedHosts.includes(host))
            return json({ error: `execution host ${JSON.stringify(host)} is not enabled for remote workspaces` }, 403);
        try {
            await options.bind(sessionId, host, remoteCwd);
            return json({ ok: true });
        }
        catch (error) {
            return json({ error: error instanceof Error ? error.message : String(error) }, 409);
        }
    };
}
/** Build the exact-Fetch directory listing handler. */
export function createRemoteWorkspaceBrowseHandler(options) {
    const json = (body, status = 200) => Response.json(body, { status, headers: { "cache-control": "no-store" } });
    return async (request) => {
        if (request.method !== "POST")
            return json({ error: "method not allowed" }, 405);
        let input;
        try {
            input = await request.json();
        }
        catch {
            return json({ error: "body must be JSON" }, 400);
        }
        const { host, path } = (input ?? {});
        if (typeof host !== "string" || (path !== undefined && typeof path !== "string"))
            return json({ error: "host must be a string and path a string when given" }, 400);
        const allowedHosts = typeof options.allowedHosts === "function" ? options.allowedHosts() : options.allowedHosts;
        if (!allowedHosts.includes(host))
            return json({ error: `execution host ${JSON.stringify(host)} is not enabled for remote workspaces` }, 403);
        try {
            return json(await options.list(host, path));
        }
        catch (error) {
            return json({ error: error instanceof Error ? error.message : String(error) }, 400);
        }
    };
}
/** Build the exact-Fetch session path lookup handler. */
export function createRemoteWorkspaceResolveHandler(options) {
    const json = (body, status = 200) => Response.json(body, { status, headers: { "cache-control": "no-store" } });
    return async (request) => {
        if (request.method !== "POST")
            return json({ error: "method not allowed" }, 405);
        let input;
        try {
            input = await request.json();
        }
        catch {
            return json({ error: "body must be JSON" }, 400);
        }
        const { sessionId, localPath } = (input ?? {});
        if (typeof sessionId !== "string" || (localPath !== undefined && typeof localPath !== "string"))
            return json({ error: "sessionId must be a string and localPath a string when given" }, 400);
        try {
            const value = await options.resolve(sessionId, localPath);
            return json(value ?? { session: null });
        }
        catch (error) {
            return json({ error: error instanceof Error ? error.message : String(error) }, 500);
        }
    };
}
/** Mount the opt-in row when a Host connection exposes the route registry. */
export function apply(ctx, config = {}) {
    if (typeof ctx.inject !== "function")
        return;
    ctx.inject(["connection"], (scope) => {
        const connection = scope.connection ?? scope.get?.("connection");
        if (connection?.fetch === undefined || typeof connection.fetch.register !== "function")
            return;
        const configuredHosts = config.allowedHosts ?? [];
        const store = (config.remoteWorkspaceStore ?? "").trim() || defaultRemoteWorkspaceStore();
        const handler = createRemoteWorkspaceEntryHandler({
            store,
            allowedHosts: configuredHosts.length > 0 ? configuredHosts : () => {
                const registry = (ctx.get?.("execHosts") ?? scope.get?.("execHosts"));
                return (registry?.list?.() ?? []).map((entry) => String(entry.handle)).filter((handle) => handle.startsWith("wsl-"));
            },
        });
        const allowedHosts = config.allowedHosts ?? [];
        const hostList = allowedHosts.length > 0 ? allowedHosts : () => {
            const registry = (ctx.get?.("execHosts") ?? scope.get?.("execHosts"));
            return (registry?.list?.() ?? []).map((entry) => String(entry.handle)).filter((handle) => handle.startsWith("wsl-"));
        };
        const dispose = connection.fetch.register({ path: REMOTE_WORKSPACE_ENTRY_PATH, methods: ["POST"], requestBody: "buffered", fetch: handler });
        const bindHandler = createRemoteWorkspaceBindHandler({ allowedHosts: hostList, bind: async (sessionId, host, remoteCwd) => {
                // Resolve lazily: the Host services may mount after this route row.
                const lookup = (name) => ctx.get?.(name) ?? scope.get?.(name);
                const sessions = lookup("sessions");
                if (typeof sessions?.get !== "function")
                    throw new Error("execution-host session binding is unavailable");
                const session = sessions.get(sessionId);
                if (session === undefined)
                    throw new Error(`Session ${JSON.stringify(sessionId)} is not live`);
                // Official remote workspaces record both the allowed host list and the
                // Session's current host through execHostPolicy. Keep the legacy
                // toolExecHosts path only for hosts that predate that service.
                const policy = lookup("execHostPolicy");
                if (typeof policy?.setAllowedHosts === "function" && typeof policy.setCurrentHost === "function") {
                    const agents = lookup("agents");
                    if (typeof agents?.get !== "function")
                        throw new Error("execution-host session binding is unavailable");
                    const agent = agents.get(sessionId);
                    if (agent === undefined)
                        throw new Error(`Session ${JSON.stringify(sessionId)} has no live Agent for execution-host binding`);
                    const target = { kind: "exec-host", id: host, cwd: remoteCwd };
                    policy.setAllowedHosts(session, [target]);
                    await policy.setCurrentHost(agent, target);
                    return;
                }
                const hosts = lookup("toolExecHosts");
                if (typeof hosts?.set !== "function")
                    throw new Error("execution-host session binding is unavailable");
                await hosts.set(session, { host, cwd: remoteCwd });
            } });
        const disposeBind = connection.fetch.register({ path: REMOTE_WORKSPACE_BIND_PATH, methods: ["POST"], requestBody: "buffered", fetch: bindHandler });
        const browseHandler = createRemoteWorkspaceBrowseHandler({ allowedHosts: hostList, list: async (host, path) => {
                const registry = (ctx.get?.("execHosts") ?? scope.get?.("execHosts"));
                if (registry === undefined || typeof registry.handle !== "function")
                    throw new Error("execution-host registry is unavailable");
                const root = "/";
                const files = new WslRemoteWorkspaceFiles(registry, host, root);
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
                const sessions = (ctx.get?.("sessions") ?? scope.get?.("sessions"));
                const wd = (ctx.get?.("workingDirectory") ?? scope.get?.("workingDirectory"));
                /** Resolve the distribution name for a Host desktop handoff (the default handle is `wsl-<distro>`). */
                const distroOf = (host) => {
                    try {
                        const registry = (ctx.get?.("execHosts") ?? scope.get?.("execHosts"));
                        const handle = registry?.handle?.(host) ?? host;
                        const display = registry?.get?.(handle)?.displayName?.trim();
                        if (display !== undefined && display.length > 0)
                            return display;
                    }
                    catch { /* fall back to the default handle naming */ }
                    return distroFromWslHandle(host) || undefined;
                };
                const resolved = (localPath, host, remoteCwd) => {
                    const distro = distroOf(host);
                    return distro === undefined ? { sessionId, localPath, host, remoteCwd } : { sessionId, localPath, host, remoteCwd, distro };
                };
                const session = sessions?.get?.(sessionId);
                if (session !== undefined) {
                    const host = wd?.host?.(session);
                    const localPath = wd?.get?.(session);
                    if (host?.id !== undefined && typeof host.cwd === "string" && typeof localPath === "string" && host.id.startsWith("wsl-"))
                        return resolved(localPath, host.id, host.cwd);
                }
                // Cold sessions are not live yet. Their header cwd still names the placeholder; the marker is authoritative for host/remote cwd.
                if (typeof hint === "string") {
                    try {
                        const mapped = mapRemoteWorkspaceLocalPathSync(store, hint);
                        if (mapped !== undefined && mapped.host.startsWith("wsl-"))
                            return resolved(hint, mapped.host, mapped.cwd);
                    }
                    catch {
                        return undefined;
                    }
                }
                return undefined;
            } });
        const disposeResolve = connection.fetch.register({ path: REMOTE_WORKSPACE_RESOLVE_PATH, methods: ["POST"], requestBody: "buffered", fetch: resolveHandler });
        const runtimeHandler = async (request) => {
            if (request.method !== "GET")
                return Response.json({ error: "method not allowed" }, { status: 405 });
            return Response.json({ runtime: runtimePreparationSnapshots(), workspaceChanges: workspaceChangesDiagnosticSnapshots() }, { headers: { "cache-control": "no-store" } });
        };
        const disposeRuntime = connection.fetch.register({ path: REMOTE_WORKSPACE_RUNTIME_PATH, methods: ["GET"], requestBody: "buffered", fetch: runtimeHandler });
        scope.effect?.(() => () => { void dispose(); void disposeBind(); void disposeBrowse(); void disposeResolve(); void disposeRuntime(); }, `wsl-remote-workspaces: ${REMOTE_WORKSPACE_ENTRY_PATH}`);
    });
}
