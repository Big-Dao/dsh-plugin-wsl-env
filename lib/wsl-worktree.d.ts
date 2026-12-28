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
 *   `execHostPolicy.setCurrentHost`, leaving the local placeholder untouched.
 *   Exit derives the source checkout from the pool path, so reload/resume
 *   keeps working without a new session record.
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
/** Options for {@link WslWorktreeBridge}. */
export interface WslWorktreeBridgeOptions {
    readonly ctx: WorktreeBridgeContext;
    readonly execHosts: Pick<ExecHostRegistry, "define" | "handle">;
    readonly handleId: string;
    /** Per-Git-command deadline; defaults to 60s. */
    readonly timeoutMs?: number;
}
/** Worktree blocker codes mirrored from upstream `SessionWorktreeBlocker`. */
export type WslWorktreeBlocker = "outside-writable-root" | "read-only";
/** Source checkout facts mirrored from upstream `WorktreeSource`. */
export interface WslWorktreeSource {
    readonly branch: string | null;
    readonly commit: string | null;
    readonly blocker: WslWorktreeBlocker | null;
}
/** One base branch entry mirrored from upstream `WorktreeBaseBranch`. */
export interface WslWorktreeBaseBranch {
    readonly ref: string;
    readonly name: string;
}
/** One remote default branch entry mirrored from upstream `WorktreeRemoteDefault`. */
export interface WslWorktreeRemoteDefault extends WslWorktreeBaseBranch {
    readonly remote: string;
}
/** One remote branch group mirrored from upstream `WorktreeRemoteBranches`. */
export interface WslWorktreeRemoteBranches {
    readonly name: string;
    readonly repository: string | null;
    readonly branches: readonly WslWorktreeBaseBranch[];
}
/** Base branch listing mirrored from upstream `WorktreeBases`. */
export interface WslWorktreeBases {
    readonly current: WslWorktreeBaseBranch | null;
    readonly defaults: readonly WslWorktreeRemoteDefault[];
    readonly local: readonly WslWorktreeBaseBranch[];
    readonly remotes: readonly WslWorktreeRemoteBranches[];
}
/** Options for {@link WslWorktreeBridge.inspectSource}. */
export interface InspectSourceOptions {
    readonly timeoutMs?: number;
    readonly isCommonDirWritable?: (commonDir: string, additionalWritableRoots: readonly string[] | undefined, signal: AbortSignal | undefined) => Promise<boolean>;
}
/** Options for {@link WslWorktreeBridge.listBaseBranches}. */
export interface ListBaseBranchesOptions {
    readonly timeoutMs?: number;
    readonly maxBaseBranches?: number;
}
/** Options for {@link WslWorktreeBridge.createWorktreeCheckout}. */
export interface WslCreateWorktreeInput {
    readonly name?: string;
    readonly from?: string;
    readonly fetch?: boolean;
    readonly namePrefix?: string;
    readonly poolRelative?: string;
    readonly onPhase?: (phase: "fetch" | "prepare" | "checkout") => void;
    readonly timeoutMs?: number;
    readonly switchDirectory?: (targetRemotePath: string, signal: AbortSignal | undefined, repositoryRoot?: string) => Promise<void>;
}
/** Options for entering or exiting a worktree. */
export interface WslEnterExitOptions {
    readonly poolRelative?: string;
    readonly timeoutMs?: number;
    readonly switchDirectory?: (targetRemotePath: string, signal: AbortSignal | undefined, repositoryRoot?: string) => Promise<void>;
}
/** Target descriptor for {@link WslWorktreeBridge.checkMissingWorktree}. */
export interface WslMissingTarget {
    readonly workspaceRoot: string;
    readonly worktreePath: string;
    readonly branch: string;
    readonly restoring: boolean;
    readonly timeoutMs?: number;
}
/** Target descriptor for {@link WslWorktreeBridge.restoreWorktree}. */
export interface WslRestoreTarget {
    readonly path: string;
    readonly branch: string;
    readonly baseCommit: string;
    readonly repositoryRoot: string;
    readonly poolRelative?: string;
    readonly onPhase?: (phase: "prepare" | "checkout") => void;
    readonly timeoutMs?: number;
}
/** Target descriptor for {@link WslWorktreeBridge.removeCleanWorktree}. */
export interface WslRemoveTarget {
    readonly path: string;
    readonly branch: string;
    readonly repositoryRoot: string;
    readonly poolRelative?: string;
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
/** Whether a value is a safe relative path without traversal, backslashes, colons, or NUL. */
export declare function isRelativeWorktreePath(value: unknown): value is string;
/** Whether a value is a safe relative worktree name/branch inside the pool. */
export declare function isRelativeWorktreeName(value: unknown): value is string;
/**
 * Generate a branch/checkout name like upstream `generatedWorktreeName`:
 * `prefix`, the first eight hexadecimal digits of the first UUID in the Session
 * id, a hyphen, and four random hexadecimal digits.
 */
export declare function generatedWorktreeName(sessionId: unknown, prefix?: string): string;
/**
 * Name the repository a remote address points at, mirrored from upstream
 * `checkout.ts`'s `remoteRepository`.
 */
export declare function remoteRepository(url: string | undefined): string | null;
/** Configured remote entry read from `git remote -v`. */
interface RemoteEntry {
    readonly name: string;
    readonly repository: string | null;
}
/**
 * Select the branches a new worktree can start from out of `git for-each-ref`
 * output, mirrored from upstream `checkout.ts`'s `parseWorktreeBases`.
 */
export declare function parseWorktreeBases(output: string, current: string | null, remotes: readonly RemoteEntry[], query: string, limit: number): WslWorktreeBases;
/** Parse NUL-delimited `git worktree list --porcelain -z` output. */
export declare function parseWorktreeList(output: string): Array<{
    path: string;
    fields: string[];
}>;
/** Host-side WSL worktree service bound to one execution-host handle. */
export declare class WslWorktreeBridge {
    private readonly ctx;
    private readonly handle;
    private readonly handleName;
    private readonly timeoutMs;
    private readonly gitRun;
    private readonly fileRun;
    constructor(options: WslWorktreeBridgeOptions);
    private serviceOf;
    private resolvePolicyForSession;
    private resolvePolicyMode;
    private runGit;
    private runFile;
    private setHostCwd;
    private canonicalizeRemotePath;
    private repositoryRootOf;
    private poolRegistration;
    private filterOverrides;
    /**
     * Inspect the checkout at `binding.hostCwd` inside the distro and decide
     * whether the Session's sandbox permits creating a new worktree there.
     */
    inspectSource(session: unknown, binding: WslWorktreeBinding, options?: InspectSourceOptions, signal?: AbortSignal): Promise<WslWorktreeSource | undefined>;
    /**
     * List base branches for a new worktree in the checkout containing `binding.hostCwd`.
     */
    listBaseBranches(session: unknown, binding: WslWorktreeBinding, query: string, options?: ListBaseBranchesOptions, signal?: AbortSignal): Promise<WslWorktreeBases>;
    /**
     * Validate a candidate branch name against the Session's remote checkout
     * before recording a pre-start worktree request.
     */
    assertNewBranch(session: unknown, binding: WslWorktreeBinding, name: string, options?: {
        timeoutMs?: number;
    }, signal?: AbortSignal): Promise<void>;
    /**
     * Enter an existing pool worktree, or create a new branch/worktree and enter
     * it. Mirrors `enter_worktree` semantics on the WSL execution host.
     */
    enterWorktree(agent: unknown, binding: WslWorktreeBinding, input: EnterWorktreeInput & WslEnterExitOptions, signal?: AbortSignal): Promise<EnteredWorktreeResult>;
    private assertBinding;
    private assertPoolRelative;
    private requireRepositoryRoot;
    /**
     * Enter an existing registered worktree inside the configured pool.
     */
    enterExistingWorktree(agent: unknown, binding: WslWorktreeBinding, name: string, options?: WslEnterExitOptions, signal?: AbortSignal): Promise<EnteredWorktreeResult>;
    private enterExisting;
    /**
     * Fetch one remote-tracking branch without tags, submodules, FETCH_HEAD, or auto-maintenance.
     */
    private fetchRemoteBranch;
    /**
     * Create a new branch and worktree inside the configured pool and switch to it.
     */
    createWorktreeCheckout(agent: unknown, binding: WslWorktreeBinding, input: WslCreateWorktreeInput, signal?: AbortSignal): Promise<EnteredWorktreeResult>;
    private createCheckout;
    /**
     * Return the Session to the source checkout of the pool worktree that
     * contains its current execution-host directory. The worktree and branch
     * remain.
     */
    exitCurrentWorktree(agent: unknown, binding: WslWorktreeBinding, options?: WslEnterExitOptions, signal?: AbortSignal): Promise<ExitedWorktreeResult>;
    exitWorktree(agent: unknown, binding: WslWorktreeBinding, signal?: AbortSignal): Promise<ExitedWorktreeResult>;
    /**
     * Check whether a recorded remote worktree directory is missing or no longer
     * registered with the source repository. Uses `read-only` mode rooted at the
     * source repository so a deleted worktree never breaks bwrap mounts.
     */
    checkMissingWorktree(_session: unknown, target: WslMissingTarget, signal?: AbortSignal): Promise<{
        branchExists: boolean | null;
    } | null>;
    /**
     * Check a removed remote worktree out again at its recorded POSIX path.
     */
    restoreWorktree(agent: unknown, target: WslRestoreTarget, signal?: AbortSignal): Promise<{
        path: string;
        branchRecreated: boolean;
    }>;
    /**
     * Inspect a remote worktree for archive cleanup and remove it without force
     * when clean and still admitted. Runs unconfined (`danger-full-access`) to
     * match upstream archive authorization.
     */
    removeCleanWorktree(target: WslRemoveTarget, signal: AbortSignal | undefined, admit: () => boolean): Promise<boolean>;
}
export {};
