/**
 * Opt-in authenticated HTTP endpoint for the future "Remote WSL workspace"
 * wizard. It creates only the local placeholder/marker; the client still calls
 * the official workspaces.create({path}) with the returned path to register it.
 * The row is not part of the shipped default composition.
 *
 * @module dsh-plugin-wsl-env/remote-workspace-entry-route
 */
import z from "@deepseek-ai/schemastery";
export declare const name = "wsl-remote-workspaces";
export declare const REMOTE_WORKSPACE_ENTRY_PATH = "/api/wsl-env/remote-workspaces";
interface ConnectionRoute {
    readonly path: string;
    readonly methods: readonly string[];
    readonly requestBody: "buffered" | "streaming";
    readonly fetch: (request: Request) => Promise<Response>;
}
interface ContextFace {
    get?: (name: string) => unknown;
    inject?: (deps: readonly string[], cb: (scope: ContextFace) => void) => unknown;
    effect?: (callback: () => () => void, label?: string) => unknown;
    connection?: {
        readonly fetch?: {
            register?: (route: ConnectionRoute) => () => Promise<void> | void;
        };
    };
}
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
}
/** Build the exact-Fetch POST handler; exported for route-level tests. */
export declare function createRemoteWorkspaceEntryHandler(options: EntryRouteOptions): (request: Request) => Promise<Response>;
/** Mount the opt-in row when a Host connection exposes the route registry. */
export declare function apply(ctx: ContextFace, config?: {
    remoteWorkspaceStore?: string;
    allowedHosts?: string[];
}): void;
export {};
