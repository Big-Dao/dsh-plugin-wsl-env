/**
 * Authenticated HTTP endpoints for remote WSL workspaces: creating the local
 * placeholder/marker that the official `workspaces.create({ path })` flow
 * registers, and resolving a placeholder path back to its execution host.
 *
 * @module dsh-plugin-wsl-env/remote-workspace-entry-route
 */
import z from "@deepseek-ai/schemastery";
import { createRemoteWorkspacePlaceholder, planRemoteWorkspaceEntry, RemoteWorkspaceEntryError } from "./remote-workspace-entry.js";
import { jsonResponse, readJsonPost } from "./http-route.js";
import { mapRemoteWorkspaceLocalPathSync, resolveRemoteWorkspaceStore } from "./remote-workspace-files.js";
import { distroFromWslHandle } from "./remote-terminal.js";
import { resolveWslHostHandle } from "./wsl-host-handle.js";
export const name = "wsl-remote-workspaces";
export const REMOTE_WORKSPACE_ENTRY_PATH = "/api/wsl-env/remote-workspaces";
export const REMOTE_WORKSPACE_RESOLVE_PATH = "/api/wsl-env/remote-workspaces/resolve";
export const Config = z.object({ remoteWorkspaceStore: z.string().default(""), allowedHosts: z.array(z.string()).default([]) });
/**
 * Resolve a request's WSL handle against the enabled hosts case-insensitively
 * and return the canonical registered handle. An ambiguous match is a
 * conflict rather than an arbitrary pick.
 * @param host - requested handle (the client may still send the UNC distro's case).
 * @param allowedHosts - configured or registry-derived enabled handles.
 * @returns the canonical handle, or the HTTP refusal.
 */
function allowedWslHost(host, allowedHosts) {
    const resolved = resolveWslHostHandle(host, allowedHosts);
    if (resolved.ok)
        return { handle: resolved.handle };
    return { status: resolved.reason === "ambiguous" ? 409 : 403, error: resolved.message };
}
/** Build the exact-Fetch POST handler; exported for route-level tests. */
export function createRemoteWorkspaceEntryHandler(options) {
    return async (request) => {
        const parsed = await readJsonPost(request);
        if (!parsed.ok)
            return parsed.response;
        const { host, remoteCwd } = (parsed.body ?? {});
        if (typeof host !== "string" || typeof remoteCwd !== "string")
            return jsonResponse({ error: "host and remoteCwd must be strings" }, 400);
        const allowedHosts = typeof options.allowedHosts === "function" ? options.allowedHosts() : options.allowedHosts;
        const allowed = allowedWslHost(host, allowedHosts);
        if ("error" in allowed)
            return jsonResponse({ error: allowed.error }, allowed.status);
        try {
            const plan = planRemoteWorkspaceEntry({ store: options.store, host: allowed.handle, remoteCwd });
            const result = await createRemoteWorkspacePlaceholder(plan);
            return jsonResponse({ path: result.placeholderPath, host: result.host, remoteCwd: result.remoteCwd, created: result.created }, result.created ? 201 : 200);
        }
        catch (error) {
            if (error instanceof RemoteWorkspaceEntryError)
                return jsonResponse({ error: error.message, code: error.code }, error.code === "REMOTE_WORKSPACE_CONFLICT" ? 409 : 400);
            return jsonResponse({ error: error instanceof Error ? error.message : String(error) }, 500);
        }
    };
}
/** Build the exact-Fetch session path lookup handler. */
export function createRemoteWorkspaceResolveHandler(options) {
    return async (request) => {
        const parsed = await readJsonPost(request);
        if (!parsed.ok)
            return parsed.response;
        const { sessionId, localPath } = (parsed.body ?? {});
        if (typeof sessionId !== "string" || (localPath !== undefined && typeof localPath !== "string"))
            return jsonResponse({ error: "sessionId must be a string and localPath a string when given" }, 400);
        try {
            const value = await options.resolve(sessionId, localPath);
            return jsonResponse(value ?? { session: null });
        }
        catch (error) {
            return jsonResponse({ error: error instanceof Error ? error.message : String(error) }, 500);
        }
    };
}
/** Mount the row when a Host connection exposes the route registry. */
export function apply(ctx, config = {}) {
    if (typeof ctx.inject !== "function")
        return;
    ctx.inject(["connection"], (scope) => {
        const connection = scope.connection ?? scope.get?.("connection");
        if (connection?.fetch === undefined || typeof connection.fetch.register !== "function")
            return;
        const configuredHosts = config.allowedHosts ?? [];
        const store = resolveRemoteWorkspaceStore(config.remoteWorkspaceStore);
        const hostList = configuredHosts.length > 0 ? configuredHosts : () => {
            const registry = (ctx.get?.("execHosts") ?? scope.get?.("execHosts"));
            return (registry?.list?.() ?? []).map((entry) => String(entry.handle)).filter((handle) => /^wsl-/iu.test(handle));
        };
        const handler = createRemoteWorkspaceEntryHandler({ store, allowedHosts: hostList });
        const dispose = connection.fetch.register({ path: REMOTE_WORKSPACE_ENTRY_PATH, methods: ["POST"], requestBody: "buffered", fetch: handler });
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
                    if (host?.id !== undefined && typeof host.cwd === "string" && typeof localPath === "string" && /^wsl-/iu.test(host.id))
                        return resolved(localPath, host.id, host.cwd);
                }
                // Cold sessions are not live yet. Their header cwd still names the placeholder; the marker is authoritative for host/remote cwd.
                if (typeof hint === "string") {
                    try {
                        const mapped = mapRemoteWorkspaceLocalPathSync(store, hint);
                        if (mapped !== undefined && /^wsl-/iu.test(mapped.host))
                            return resolved(hint, mapped.host, mapped.remotePath);
                    }
                    catch {
                        return undefined;
                    }
                }
                return undefined;
            } });
        const disposeResolve = connection.fetch.register({ path: REMOTE_WORKSPACE_RESOLVE_PATH, methods: ["POST"], requestBody: "buffered", fetch: resolveHandler });
        scope.effect?.(() => () => { void dispose(); void disposeResolve(); }, `wsl-remote-workspaces: ${REMOTE_WORKSPACE_ENTRY_PATH}`);
    });
}
