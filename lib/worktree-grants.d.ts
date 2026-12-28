/**
 * Linked-worktree Git-directory grants for WSL sessions — the distro-side
 * mirror of upstream `@deepseek-ai/dsh-sandbox-policy-git` (9734c86e62, first
 * released in 0.2.3-alpha.3). Upstream registers the shared Git directory of
 * a linked worktree through `ctx.sandboxPolicy.registerWritableRoot`, but its
 * win32 gate skips Windows hosts on the premise that "Windows process
 * confinement ignores additional writable directories". That premise does
 * not hold for this plugin: a distro session's confined commands run under
 * the distro's bwrap, which DOES honor the additional roots
 * (`effectiveWritableRoots` → `writable-roots` UNC→Linux translation). So a
 * Windows+WSL session working in a linked worktree created inside the distro
 * gets the same automatic grant here, registered in the host-canonical UNC
 * spelling the policy and the fence already speak.
 *
 * The lifecycle mirrors upstream's: one grant per live Session, read on
 * `agent/created` and after every `working-directory/access`, released on
 * `workspace-root/change` (prepend, before another observer resolves a
 * policy) and on `agent/disposed`. The detection is reimplemented peer-free
 * from upstream's `linked-worktree.ts` algorithm — the experimental package
 * is not a peer — over the root routed filesystem, with explicit win32 path
 * semantics because the coordinates are Windows UNC spellings on every
 * platform this plugin's tests run on.
 *
 * Advisory by construction: a layout read failure warns once per directory
 * and grants nothing; a cancelled read decides nothing. The row never blocks
 * a command — reads ride the same agent the filesystem uses.
 *
 * This is a TypeScript source built to `lib/worktree-grants.js`; edit THIS
 * file and run `pnpm run build` — the artifact under `lib/` is generated,
 * and `pnpm test` fails when it drifts.
 *
 * @module dsh-plugin-wsl-env/worktree-grants
 */
import z from "@deepseek-ai/schemastery";
import type { FileSystem } from "@deepseek-ai/dsh-fs";
export declare const name = "wsl-worktree-grants";
/** Optional configuration for Layer B placeholder resolution. */
export declare const Config: z<Schemastery.ObjectS<NoInfer<{
    remoteWorkspaceStore: z<string, string, "defined">;
}>>, Schemastery.ObjectT<NoInfer<{
    remoteWorkspaceStore: z<string, string, "defined">;
}>>, "plain">;
/** Validated config shape for {@link apply}. */
export interface WorktreeGrantsConfig {
    /** Official remote-workspace placeholder store; empty selects the default store. */
    remoteWorkspaceStore?: string;
}
/**
 * The services the row consumes. Cordis 4 refuses an undeclared read, so all
 * three are named; a composition without one fails this row's activation
 * loudly (a missing service is a composition error, not a degradation).
 */
export declare const inject: string[];
/** The Session identity the grant table keys on; only identity is read. */
type SessionLike = object;
/** The Agent shape the lifecycle events carry. */
interface AgentLike {
    session: SessionLike;
}
/** The working-directory slice: the committed directory of a Session. */
interface WorkingDirectorySlice {
    get: (session: SessionLike) => string;
}
/** The sandbox-policy slice: the session grants and the registration seam. */
interface SandboxPolicySlice {
    resolve: (query?: {
        session?: SessionLike;
    }) => {
        additionalWritableRoots?: readonly string[];
    };
    registerWritableRoot: (session: SessionLike, directory: string) => () => void;
}
/** The cordis context slice this service consumes. */
interface WorktreeGrantsContext {
    fs: FileSystem;
    sandboxPolicy: SandboxPolicySlice;
    workingDirectory: WorkingDirectorySlice;
    get?: (name: string) => unknown;
    logger?: {
        warn?: (message: string) => void;
        debug?: (message: string) => void;
    };
    on: {
        (event: "agent/created", listener: (payload: {
            agent: AgentLike;
            signal?: AbortSignal;
        }) => void | Promise<void>): () => void;
        (event: "working-directory/access", listener: (payload: {
            agent: AgentLike;
            signal?: AbortSignal;
        }, next: () => Promise<string>) => Promise<string>): () => void;
        (event: "session/event", listener: (session: SessionLike, event: {
            type: string;
            data?: {
                cwd?: string;
            };
        }) => void, options?: {
            prepend?: boolean;
        }): () => void;
        (event: "agent/disposed", listener: (payload: {
            agent: AgentLike;
        }) => void): () => void;
    };
    effect: (setup: () => () => void | Promise<void>) => void;
}
/**
 * Resolve a linked worktree's shared Git directory for reuse by callers
 * outside the root lifecycle row (for example, WSL execution-host sandbox
 * grants). Refuses layouts in temp scratch areas and any directory the caller
 * flags as already writable.
 *
 * @param fs - routed filesystem serving `root`.
 * @param root - absolute directory to inspect (UNC coordinate).
 * @param signal - cancellation signal.
 * @param isAlreadyGranted - optional forgery check for the administration dir.
 * @returns canonical shared Git directory (UNC), or undefined.
 */
export declare function findLinkedWorktreeCommonDir(fs: FileSystem, root: string, signal: AbortSignal, isAlreadyGranted?: (administration: string) => Promise<boolean>): Promise<string | undefined>;
/**
 * Mount the grant lifecycle.
 *
 * @param ctx - the cordis context (the composition root, where the routed
 *   filesystem, the sandbox policy, and the working-directory service live).
 */
export declare function apply(ctx: WorktreeGrantsContext, config?: WorktreeGrantsConfig): void;
export {};
