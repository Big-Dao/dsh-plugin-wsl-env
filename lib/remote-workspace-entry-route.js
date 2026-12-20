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
export const name = "wsl-remote-workspaces";
export const REMOTE_WORKSPACE_ENTRY_PATH = "/api/wsl-env/remote-workspaces";
export const REMOTE_WORKSPACE_BIND_PATH = "/api/wsl-env/remote-workspaces/bind";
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
/** Mount the opt-in row when a Host connection exposes the route registry. */
export function apply(ctx, config = {}) {
    if (typeof ctx.inject !== "function")
        return;
    ctx.inject(["connection"], (scope) => {
        const connection = scope.connection ?? scope.get?.("connection");
        if (connection?.fetch === undefined || typeof connection.fetch.register !== "function")
            return;
        const configuredHosts = config.allowedHosts ?? [];
        const handler = createRemoteWorkspaceEntryHandler({
            store: (config.remoteWorkspaceStore ?? "").trim() || defaultRemoteWorkspaceStore(),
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
        const sessions = (ctx.get?.("sessions") ?? scope.get?.("sessions"));
        const hosts = (ctx.get?.("toolExecHosts") ?? scope.get?.("toolExecHosts"));
        const bindHandler = createRemoteWorkspaceBindHandler({ allowedHosts: hostList, bind: async (sessionId, host, remoteCwd) => {
                if (typeof sessions?.get !== "function" || typeof hosts?.set !== "function")
                    throw new Error("execution-host session binding is unavailable");
                const session = sessions.get(sessionId);
                if (session === undefined)
                    throw new Error(`Session ${JSON.stringify(sessionId)} is not live`);
                await hosts.set(session, { host, cwd: remoteCwd });
            } });
        const disposeBind = connection.fetch.register({ path: REMOTE_WORKSPACE_BIND_PATH, methods: ["POST"], requestBody: "buffered", fetch: bindHandler });
        scope.effect?.(() => () => { void dispose(); void disposeBind(); }, `wsl-remote-workspaces: ${REMOTE_WORKSPACE_ENTRY_PATH}`);
    });
}
