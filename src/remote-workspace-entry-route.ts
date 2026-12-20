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
interface ConnectionRoute { readonly path: string; readonly methods: readonly string[]; readonly requestBody: "buffered" | "streaming"; readonly fetch: (request: Request) => Promise<Response> }
interface ContextFace { get?: (name: string) => unknown; inject?: (deps: readonly string[], cb: (scope: ContextFace) => void) => unknown; effect?: (callback: () => () => void, label?: string) => unknown; connection?: { readonly fetch?: { register?: (route: ConnectionRoute) => () => Promise<void> | void } } }
export const Config = z.object({ remoteWorkspaceStore: z.string().default(""), allowedHosts: z.array(z.string()).default([]) });
export interface EntryRouteOptions { readonly store: string; readonly allowedHosts: readonly string[] | (() => readonly string[]) }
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
/** Mount the opt-in row when a Host connection exposes the route registry. */
export function apply(ctx: ContextFace, config: { remoteWorkspaceStore?: string; allowedHosts?: string[] } = {}): void {
  if (typeof ctx.inject !== "function") return;
  ctx.inject(["connection"], (scope) => {
    const connection = scope.connection ?? (scope.get?.("connection") as ContextFace["connection"] | undefined);
    if (connection?.fetch === undefined || typeof connection.fetch.register !== "function") return;
    const configuredHosts = config.allowedHosts ?? [];
    const handler = createRemoteWorkspaceEntryHandler({
      store: (config.remoteWorkspaceStore ?? "").trim() || defaultRemoteWorkspaceStore(),
      allowedHosts: configuredHosts.length > 0 ? configuredHosts : () => {
        const registry = scope.get?.("execHosts") as { list?: () => { handle?: unknown }[] } | undefined;
        return (registry?.list?.() ?? []).map((entry) => String(entry.handle)).filter((handle) => handle.startsWith("wsl-"));
      },
    });
    const dispose = connection.fetch.register({ path: REMOTE_WORKSPACE_ENTRY_PATH, methods: ["POST"], requestBody: "buffered", fetch: handler });
    scope.effect?.(() => () => { void dispose(); }, `wsl-remote-workspaces: ${REMOTE_WORKSPACE_ENTRY_PATH}`);
  });
}
