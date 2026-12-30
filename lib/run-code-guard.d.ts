/**
 * Fail-closed guard for Host-only tools (`run_code`,
 * `load_workspace_dependencies`) in remote workspaces, plus
 * `host: "independent"` promotion for `present`, `document_render`,
 * the upstream Office file tools (`document_convert`, `document_recalculate`),
 * the persistent terminal tools (`terminal_*`, `user_terminal_*`), and the
 * official built-in Timeline tools (`timeline_*`) on WSL execution hosts.
 * Non-WSL execution hosts (`ssh-*`) still deny promoted tools in
 * `tools/pre-execute` until upstream declares `host: "independent"`.
 *
 * Until the PTC program itself can run inside the execution host, allowing
 * `run_code` from a remote placeholder session would execute model-authored
 * code on Windows while its nested tools target WSL.
 *
 * @module dsh-plugin-wsl-env/run-code-guard
 */
import z from "@deepseek-ai/schemastery";
import type { Context } from "@deepseek-ai/cordis";
/** Loader row identity. */
export declare const name = "run-code-guard";
/** Same placeholder store as fs-routing.\n */
export declare const inject: string[];
/** @param ctx - root context. @param config - placeholder store. */
export declare const Config: z<Schemastery.ObjectS<NoInfer<{
    remoteWorkspaceStore: z<string, string, "defined">;
}>>, Schemastery.ObjectT<NoInfer<{
    remoteWorkspaceStore: z<string, string, "defined">;
}>>, "plain">;
export interface RunCodeGuardConfig {
    remoteWorkspaceStore: string;
}
/** Tools that still operate on the Host process and cannot yet target a remote workspace. */
export declare const REMOTE_LOCAL_ONLY_TOOLS: ReadonlySet<string>;
/**
 * Upstream persistent terminal tools routed through `subprocess-wsl` and
 * `sandbox-wsl` for WSL execution hosts.
 */
export declare const WSL_BRIDGED_TERMINAL_TOOLS: ReadonlySet<string>;
/**
 * Official built-in `@deepseek-ai/dsh-timeline` tools that only read/write
 * session-log and in-memory projection state (no host filesystem access) yet
 * omit `ToolDefinition.host` upstream. Bridged on WSL execution hosts until
 * upstream declares `host: "independent"`.
 */
export declare const WSL_BRIDGED_TIMELINE_TOOLS: ReadonlySet<string>;
/**
 * Tools bridged to `host: "independent"` on WSL execution hosts (`present` and
 * `document_render` read through routed `ctx.fs`; `lsp` runs through the
 * preset's isolated WSL LSP group; Office file tools map their output path;
 * worktree tools use the WSL worktree bridge; terminal tools run through
 * routed `subprocess-wsl` / `sandbox-wsl`; official Timeline tools touch only
 * session-log and in-memory projection state).
 */
export declare const WSL_BRIDGED_HOST_INDEPENDENT_TOOLS: ReadonlySet<string>;
/** Options for {@link promoteToolDefinition}. */
export interface PromoteToolOptions {
    /** Rewrite `terminal_open` arguments before forwarding to the original `execute`. */
    wrapTerminalOpen?: (args: unknown, exec: unknown) => unknown;
    /**
     * Wrap the upstream Office file tools' `execute` so their Windows output
     * path is mapped into the WSL execution world only when it is safely
     * readable there.
     */
    wrapOfficeExecute?: (toolName: string, args: unknown, exec: unknown, callOriginal: (args: unknown, exec: unknown) => unknown) => unknown;
    /** Route `enter_worktree` / `exit_worktree` to the WSL worktree bridge. */
    wrapWorktreeExecute?: (toolName: string, args: unknown, exec: unknown, callOriginal: (args: unknown, exec: unknown) => unknown) => unknown;
    /** Carry the active Layer B `host.cwd` binding into `lsp` queries so worktrees are followed. */
    wrapLspExecute?: (args: unknown, exec: unknown, callOriginal: (args: unknown, exec: unknown) => unknown) => unknown;
    /** Tracks definitions whose `host: "independent"` was added by this guard (not declared natively upstream). */
    promotedHostDefs?: WeakSet<object>;
}
/**
 * Clone a bridged tool definition with `host: "independent"` while preserving
 * prototype, getters, and WeakMap object identity for `ToolStep`. For
 * `terminal_open`, optionally wraps `execute` so POSIX `cwd` arguments map
 * cleanly into Layer B placeholder coordinates or UNC paths.
 */
export declare function promoteToolDefinition<T>(tool: T, cache: WeakMap<object, object>, options?: PromoteToolOptions): T;
/** The host binding `workingDirectory.host(session)` exposes for a selected remote execution host. */
export interface RemoteWorkingDirectoryHost {
    /** The execution-host handle, e.g. `wsl-ubuntu`. */
    id?: string;
    /** The host-side (Linux) working directory. */
    cwd?: string;
}
/** The optional `workingDirectory` service slice this guard consults. */
interface WorkingDirectorySlice {
    get?: (session: unknown) => string | undefined;
    host?: (session: unknown) => RemoteWorkingDirectoryHost | undefined;
    set?: (agent: unknown, path: string, signal?: AbortSignal, host?: {
        id: string;
        cwd: string;
    } | null) => Promise<unknown>;
    setHost?: (agent: unknown, host: {
        id: string;
        cwd: string;
    } | null, signal?: AbortSignal) => Promise<unknown>;
}
/** Options controlling WSL-specific allowances in {@link remoteRunCodeDenial}. */
export interface RemoteRunCodeDenialOptions {
    /** True only when `ptc-runtime-wsl` is active in this composition root. */
    readonly wslPtcActive?: boolean;
    /** Optional host-handle predicate; callers that hold a ctx pass isWslHostHandle, which consults the WSL host registry. The bare default is the wsl-<distro> convention for callers without a context. */
    readonly isWslHost?: (hostId: string) => boolean;
}
/**
 * @param config - remote workspace store path.
 * @param toolName - model tool being invoked.
 * @param cwd - session working directory.
 * @param host - the selected execution host's binding, when one is active.
 * @param localPath - the workingDirectory service's current local path, when different from the header.
 * @param options - optional WSL PTC runtime status.
 * @returns denial reason for a Host-only tool in a remote workspace, otherwise undefined.
 */
export declare function remoteRunCodeDenial(config: RunCodeGuardConfig, toolName: string, cwd: string, host?: RemoteWorkingDirectoryHost, localPath?: string, options?: RemoteRunCodeDenialOptions): string | undefined;
/**
 * Rewrite a POSIX `cwd` passed to `terminal_open` in a Layer B remote-workspace
 * placeholder session so upstream `path.resolve(placeholder, cwd)` lands in the
 * right WSL directory:
 * - inside the remote root -> relative path (kept inside the placeholder);
 * - outside the remote root (e.g. `/tmp`) -> `\\wsl.localhost\<distro>\...`.
 */
export declare function rewriteTerminalOpenArgs(ctx: Context, config: RunCodeGuardConfig, workingDirectory: WorkingDirectorySlice | undefined, args: unknown, exec: unknown): unknown;
/**
 * @param ctx - root context.
 * @param config - row config.
 */
export declare function apply(ctx: Context, config: RunCodeGuardConfig): void;
/** Cordis row wrapper. */
export default class RunCodeGuardRow {
    static Config: z<Schemastery.ObjectS<NoInfer<{
        remoteWorkspaceStore: z<string, string, "defined">;
    }>>, Schemastery.ObjectT<NoInfer<{
        remoteWorkspaceStore: z<string, string, "defined">;
    }>>, "plain">;
    constructor(ctx: Context, config: RunCodeGuardConfig);
}
export {};
