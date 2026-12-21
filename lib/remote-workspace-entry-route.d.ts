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
export declare const REMOTE_WORKSPACE_BIND_PATH = "/api/wsl-env/remote-workspaces/bind";
export declare const REMOTE_WORKSPACE_BROWSE_PATH = "/api/wsl-env/remote-workspaces/browse";
export declare const REMOTE_WORKSPACE_RESOLVE_PATH = "/api/wsl-env/remote-workspaces/resolve";
export declare const REMOTE_WORKSPACE_RUNTIME_PATH = "/api/wsl-env/remote-workspaces/runtime";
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
export interface EntryBindOptions {
    readonly allowedHosts: readonly string[] | (() => readonly string[]);
    readonly bind: (sessionId: string, host: string, remoteCwd: string) => Promise<void>;
}
/** Build the exact-Fetch POST handler; exported for route-level tests. */
export declare function createRemoteWorkspaceEntryHandler(options: EntryRouteOptions): (request: Request) => Promise<Response>;
/** Build the exact-Fetch session-binding handler. */
export declare function createRemoteWorkspaceBindHandler(options: EntryBindOptions): (request: Request) => Promise<Response>;
/** Read-only listing contribution for the wizard directory picker. */
export interface EntryBrowseOptions {
    readonly allowedHosts: readonly string[] | (() => readonly string[]);
    readonly list: (host: string, path: string | undefined) => Promise<{
        path: string;
        directories: readonly string[];
    }>;
}
/** Build the exact-Fetch directory listing handler. */
export declare function createRemoteWorkspaceBrowseHandler(options: EntryBrowseOptions): (request: Request) => Promise<Response>;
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
/** Mount the opt-in row when a Host connection exposes the route registry. */
export declare function apply(ctx: ContextFace, config?: {
    remoteWorkspaceStore?: string;
    allowedHosts?: string[];
}): void;
export {};
