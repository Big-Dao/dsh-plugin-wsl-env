/**
 * Authenticated HTTP endpoints for remote WSL workspaces: creating the local
 * placeholder/marker that the official `workspaces.create({ path })` flow
 * registers, and resolving a placeholder path back to its execution host.
 *
 * @module dsh-plugin-wsl-env/remote-workspace-entry-route
 */
import z from "@deepseek-ai/schemastery";
import { type RouteContextFace } from "./http-route.js";
export declare const name = "wsl-remote-workspaces";
export declare const REMOTE_WORKSPACE_ENTRY_PATH = "/api/wsl-env/remote-workspaces";
export declare const REMOTE_WORKSPACE_RESOLVE_PATH = "/api/wsl-env/remote-workspaces/resolve";
export declare const Config: z<Schemastery.ObjectS<NoInfer<{
    remoteWorkspaceStore: z<string, string, "defined">;
    allowedHosts: z<string[], string[], "defined">;
}>>, Schemastery.ObjectT<NoInfer<{
    remoteWorkspaceStore: z<string, string, "defined">;
    allowedHosts: z<string[], string[], "defined">;
}>>, "plain">;
export interface EntryRouteOptions {
    readonly store: string;
    readonly allowedHosts: readonly string[] | (() => readonly string[]);
    /** Names the distro an admitted handle serves; the route then skips the `wsl-<distro>` shape check for it. */
    readonly distroOf?: (host: string) => string;
}
/** Build the exact-Fetch POST handler; exported for route-level tests. */
export declare function createRemoteWorkspaceEntryHandler(options: EntryRouteOptions): (request: Request) => Promise<Response>;
/** Resolve the local placeholder and selected remote directory for one live Session. */
export interface EntryResolveResult {
    readonly sessionId: string;
    readonly localPath: string;
    readonly host: string;
    readonly remoteCwd: string;
    readonly distro?: string;
}
/** Build the exact-Fetch session path lookup handler. */
export declare function createRemoteWorkspaceResolveHandler(options: {
    resolve: (sessionId: string, localPath?: string) => Promise<EntryResolveResult | undefined>;
}): (request: Request) => Promise<Response>;
/** Mount the row when a Host connection exposes the route registry. */
export declare function apply(ctx: RouteContextFace, config?: {
    remoteWorkspaceStore?: string;
    allowedHosts?: string[];
}): void;
