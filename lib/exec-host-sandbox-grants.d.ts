/** Injectable seams for installing WSL sandbox grants on `execHosts`. */
export interface ExecHostSandboxGrantsOptions {
    /** Resolve a handle to its WSL distro name; return undefined for non-WSL handles. */
    readonly resolveDistro?: (handle: string) => string | undefined;
    /** Resolve configured Linux-absolute `writableRoots` for a distro. */
    readonly resolveConfiguredRoots?: (distro: string, signal?: AbortSignal) => Promise<readonly string[]>;
    /** Resolve a linked worktree's shared `.git` directory (Linux-absolute). */
    readonly resolveWorktreeRoot?: (distro: string, workspaceRoot: string, signal?: AbortSignal) => Promise<string | undefined>;
    /** Ensure a registered non-`$HOME` workspace is bound into the outer daemon before running (#189). */
    readonly ensureOuterWorkspaceRoot?: (request: {
        readonly handle: string;
        readonly distro: string;
        readonly workspaceRoot: string;
        readonly inFlightRuns: number;
        readonly signal?: AbortSignal | undefined;
    }) => Promise<void>;
    /** Cache TTL for linked-worktree discovery per `(distro, workspaceRoot)`. */
    readonly worktreeTtlMs?: number;
    /** Clock seam for tests. */
    readonly now?: () => number;
    /** Optional logger for transient advisory probe failures. */
    readonly logger?: {
        warn?: (message: string) => unknown;
    };
}
/**
 * Wrap `execHosts.define` so every returned runner merges WSL configured
 * `writableRoots` and linked-worktree shared `.git` dirs into
 * `callOptions.sandbox.additionalWritableRoots` on `workspace-write` runs.
 * Non-WSL handles, `read-only`, and `danger-full-access` pass through untouched.
 *
 * @param execHosts - the `ctx.execHosts` registry instance.
 * @param options - distro, configured-roots, and worktree-resolution seams.
 * @returns disposer restoring the wrapper stack, or undefined if `define` is unavailable.
 */
export declare function installExecHostSandboxGrants(execHosts: object, options?: ExecHostSandboxGrantsOptions): (() => void) | undefined;
