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
export declare const REMOTE_WORKSPACE_PREPARE_PATH = "/api/wsl-env/remote-workspaces/prepare";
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
    wslPath: z<string, string, "defined">;
}>>, Schemastery.ObjectT<NoInfer<{
    remoteWorkspaceStore: z<string, string, "defined">;
    allowedHosts: z<string[], string[], "defined">;
    wslPath: z<string, string, "defined">;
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
export declare function createWslBrowseLister(options?: WslBrowseListerOptions): (host: string, path: string | undefined) => Promise<{
    path: string;
    directories: string[];
}>;
/** Prepare the execution runtime before creating a Session; progress is read from the runtime route. */
export interface EntryPrepareOptions {
    readonly allowedHosts: readonly string[] | (() => readonly string[]);
    readonly prepare: (host: string) => Promise<void>;
}
/** Build the exact-Fetch host-preparation POST handler. */
export declare function createRemoteWorkspacePrepareHandler(options: EntryPrepareOptions): (request: Request) => Promise<Response>;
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
    wslPath?: string;
}): void;
export {};
