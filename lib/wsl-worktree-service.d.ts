/**
 * Bridge the upstream `ctx.worktrees` service for Layer B WSL remote-workspace
 * sessions without forking `@deepseek-ai/dsh-experimental-worktree`.
 *
 * Local Windows, Layer A UNC, and non-WSL execution-host sessions delegate
 * straight through to the upstream implementation. For Layer B WSL sessions,
 * every worktree path is represented coherently in both worlds:
 * - Local placeholder coordinate: `<localRoot>/<pool>/<branch>` (empty
 *   placeholder directory materialized on Windows disk so host-side tools and
 *   adapters launching with `cwd = workingDirectory.get(session)` never fail
 *   with `ENOENT`, and pruned when empty after archive cleanup).
 * - Distro POSIX coordinate: `<workspaceRoot>/<pool>/<branch>`.
 *
 * Switching moves both coordinates atomically through
 * `workingDirectory.set(agent, localPath, signal, { id, cwd })`, and appends
 * the upstream `plugin:worktree/created` or `plugin:worktree/entered` record
 * via `@deepseek-ai/dsh-session-store`.
 *
 * @module dsh-plugin-wsl-env/wsl-worktree-service
 */
import type { Context } from "@deepseek-ai/cordis";
import { WslWorktreeBridge } from "./wsl-worktree.js";
/** Upstream `WorktreeError` constructor discovered from the live service instance. */
export type WorktreeErrorCtor = new (message: string, code: string, options?: ErrorOptions) => Error;
/** Minimal `workingDirectory` slice needed by the worktree service bridge. */
export interface WorktreeWorkingDirectorySlice {
    get?: (session: unknown) => string | undefined;
    host?: (session: unknown) => {
        id?: string;
        cwd?: string;
    } | undefined;
    set?: (agent: unknown, path: string, signal?: AbortSignal, host?: {
        id: string;
        cwd: string;
    } | null) => Promise<unknown>;
}
/** Options for {@link installWslWorktreeServiceBridge}. */
export interface InstallWslWorktreeServiceBridgeOptions {
    readonly ctx: Context;
    readonly worktrees: object;
    readonly remoteWorkspaceStore: string;
    readonly workingDirectory: WorktreeWorkingDirectorySlice;
    readonly isWslHostHandle: (hostId: string, headerCwd: string, localPath: string | undefined) => boolean;
    readonly getBridge: (handleId: string) => WslWorktreeBridge | undefined;
}
/** Map a remote worktree POSIX path back into the local placeholder subtree. */
export declare function localPathForRemoteWorktree(localRoot: string, workspaceRoot: string, repositoryRoot: string, targetRemotePath: string): string;
/**
 * Materialize an empty local placeholder directory for a Layer B WSL worktree
 * so host-side subprocesses spawned with `cwd = workingDirectory.get(session)`
 * do not fail with `ENOENT`. Rejects paths that escape `localRoot` before or
 * after symlink resolution.
 */
export declare function ensureLocalWorktreePlaceholderDir(localRoot: string, localPath: string): Promise<void>;
/**
 * Best-effort cleanup of an empty local placeholder directory and its empty
 * ancestors beneath `localRoot` (never removing `localRoot` itself).
 */
export declare function cleanupEmptyLocalWorktreePlaceholderDir(localRoot: string, localPath: string): Promise<void>;
/**
 * Append a `plugin:worktree/created` or `plugin:worktree/entered` record to the
 * live Session log through the host's singleton `@deepseek-ai/dsh-session-store`.
 */
export declare function recordWorktreePluginEvent(session: unknown, type: "plugin:worktree/created" | "plugin:worktree/entered", data: Record<string, unknown>): void;
/**
 * Discover the live `WorktreeService`'s `WorktreeError` constructor without side
 * effects by calling `retry({}, true)` and inspecting the thrown error.
 */
export declare function discoverWorktreeErrorCtor(worktrees: unknown): WorktreeErrorCtor | undefined;
/**
 * Wrap a {@link WslWorktreeError} into the host `WorktreeService`'s live
 * `WorktreeError` class so upstream `instanceof WorktreeError` checks succeed.
 */
export declare function asHostWorktreeError(error: unknown, ctor: WorktreeErrorCtor | undefined): unknown;
/** Install HMR-safe stacked wrappers on the live `ctx.worktrees` service. */
export declare function installWslWorktreeServiceBridge(options: InstallWslWorktreeServiceBridgeOptions): () => void;
