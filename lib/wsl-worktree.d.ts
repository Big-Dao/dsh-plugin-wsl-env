/**
 * WSL execution-host bridge for the upstream `enter_worktree` / `exit_worktree`
 * tools.
 *
 * The upstream `WorktreeService` treats a worktree as a directory of the local
 * machine and refuses whenever the Session's tool calls run on an execution
 * host. This bridge implements the equivalent workflow for a Layer B WSL
 * Session without forking the upstream service:
 *
 * - Git runs inside the distro through `ctx.execHosts.define` and the
 *   official daemon (`env.exec`), under the Session's sandbox policy.
 * - The worktree pool stays inside the Session's original remote workspace
 *   root (`<workspaceRoot>/.agents/worktrees`), so the placeholder mapping,
 *   remote workspace files and sandbox writable roots keep working.
 * - Entering or exiting switches only the Session's execution-host cwd via
 *   `execHostPolicy.setCurrentHost` (or `workingDirectory.setHost`), leaving
 *   the local placeholder untouched. Exit derives the source checkout from the
 *   pool path, so reload/resume keeps working without a new session record.
 * - Anything outside the WSL execution-host path (local, Layer A, SSH/other
 *   hosts) is either left to the original upstream tool or refused; it never
 *   silently runs Git on the Windows host.
 *
 * @module dsh-plugin-wsl-env/wsl-worktree
 */
import type { ExecHostRegistry } from "@deepseek-ai/dsh-exec-host";
/** Tool names bridged on WSL execution hosts. */
export declare const WSL_WORKTREE_TOOLS: ReadonlySet<string>;
/** Relative pool inside the source repository, matching the upstream default. */
export declare const WORKTREE_POOL_RELATIVE = ".agents/worktrees";
/** Worktree error code shape matching upstream `WorktreeError` codes plus bridge-specific ones. */
export declare class WslWorktreeError extends Error {
    readonly code: string;
    constructor(message: string, code: string, options?: ErrorOptions);
}
/** Host binding slice this bridge needs from the Session's working directory. */
export interface WslWorktreeBinding {
    readonly handleId: string;
    readonly hostCwd: string;
    readonly workspaceRoot: string;
}
/** Minimal service lookup used by the bridge (root Cordis context). */
export interface WorktreeBridgeContext {
    get?: (name: string) => unknown;
}
/** Minimal workingDirectory slice used when `execHostPolicy` is unavailable. */
export interface WorktreeWorkingDirectorySlice {
    host?: (session: unknown) => {
        id?: unknown;
        cwd?: unknown;
    } | undefined;
    get?: (session: unknown) => unknown;
    setHost?: (agent: unknown, host: {
        id: string;
        cwd: string;
    } | null, signal?: AbortSignal) => Promise<unknown>;
}
/** Options for {@link WslWorktreeBridge}. */
export interface WslWorktreeBridgeOptions {
    readonly ctx: WorktreeBridgeContext;
    readonly workingDirectory?: WorktreeWorkingDirectorySlice;
    readonly execHosts: Pick<ExecHostRegistry, "define" | "handle">;
    readonly handleId: string;
    /** Per-Git-command deadline; defaults to 60s. */
    readonly timeoutMs?: number;
}
/** Request accepted by {@link WslWorktreeBridge.enterWorktree}. */
export interface EnterWorktreeInput {
    readonly name?: string;
    readonly from?: string;
}
/** Result shape mirrored from upstream tool-worktree. */
export interface EnteredWorktreeResult {
    readonly path: string;
    readonly branch?: string;
    readonly baseCommit?: string;
    readonly repositoryRoot: string;
    readonly created: boolean;
}
/** Result shape mirrored from the upstream `exit_worktree` schema (no `created` field). */
export interface ExitedWorktreeResult {
    readonly path: string;
    readonly branch?: string;
    readonly baseCommit?: string;
    readonly repositoryRoot: string;
}
/** Whether a value is a safe relative worktree name/branch inside the pool. */
export declare function isRelativeWorktreeName(value: unknown): value is string;
/**
 * Generate a branch/checkout name like upstream `generatedWorktreeName`:
 * `dsh-`, the first eight hexadecimal digits of the first UUID in the Session
 * id, a hyphen, and four random hexadecimal digits.
 */
export declare function generatedWorktreeName(sessionId: unknown): string;
/** Parse NUL-delimited `git worktree list --porcelain -z` output. */
export declare function parseWorktreeList(output: string): Array<{
    path: string;
    fields: string[];
}>;
/** Host-side WSL worktree service bound to one execution-host handle. */
export declare class WslWorktreeBridge {
    private readonly ctx;
    private readonly workingDirectory;
    private readonly handle;
    private readonly handleName;
    private readonly timeoutMs;
    private readonly gitRun;
    private readonly fileRun;
    constructor(options: WslWorktreeBridgeOptions);
    private serviceOf;
    private resolvePolicyMode;
    private runGit;
    private runFile;
    private setHostCwd;
    private repositoryRootOf;
    private poolRegistration;
    private filterOverrides;
    /**
     * Enter an existing pool worktree, or create a new branch/worktree and enter
     * it. Mirrors `enter_worktree` semantics on the WSL execution host.
     */
    enterWorktree(agent: unknown, binding: WslWorktreeBinding, input: EnterWorktreeInput, signal?: AbortSignal): Promise<EnteredWorktreeResult>;
    private assertBinding;
    private requireRepositoryRoot;
    private enterExisting;
    private createCheckout;
    /**
     * Return the Session to the source checkout of the pool worktree that
     * contains its current execution-host directory. The worktree and branch
     * remain.
     */
    exitWorktree(agent: unknown, binding: WslWorktreeBinding, signal?: AbortSignal): Promise<ExitedWorktreeResult>;
}
