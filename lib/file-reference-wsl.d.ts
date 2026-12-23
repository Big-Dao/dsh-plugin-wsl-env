/**
 * WSL-aware `ctx.fileReferences` provider for `@` completion.
 *
 * Upstream exposes the service-level contract (`FileReferenceService.list`),
 * not the local provider's filesystem traversal helpers. This provider
 * subclasses `LocalFileReferenceService` so host workspaces keep the upstream
 * implementation, prompt wiring and lifecycle, while WSL workspaces search
 * through the plugin's routed `ctx.fs` (the resident agent on ext4) instead of
 * walking the 9p share from Windows.
 *
 * The index/ranking semantics mirror `@deepseek-ai/dsh-file-reference-local`
 * 0.3.0-rc.1: direct directory queries stay live, bare fuzzy queries share a
 * bounded index, symlinks are skipped, and invalidation lets the stale index
 * answer while its replacement builds behind the caret.
 *
 * This is a TypeScript source built to `lib/file-reference-wsl.js`; edit THIS
 * file and run `pnpm run build` — the artifact under `lib/` is generated, and
 * `pnpm test` fails when it drifts.
 *
 * @module dsh-plugin-wsl-env/file-reference-wsl
 */
import LocalFileReferenceService, { type Config as LocalFileReferenceConfig } from "@deepseek-ai/dsh-file-reference-local";
import z from "@deepseek-ai/schemastery";
import type { FileReferenceCandidate } from "@deepseek-ai/dsh-file-reference";
import type { Context } from "@deepseek-ai/cordis";
import type { FileSystem } from "@deepseek-ai/dsh-fs";
/** Resolved limits and exclusions for one WSL workspace index. */
export interface WslFileSearchConfig {
    /** Maximum ranked candidates returned for one query. */
    maxResults: number;
    /** Maximum indexed files and directories. */
    maxEntries: number;
    /** Directory basenames never traversed or offered. */
    excludedDirectories: readonly string[];
}
/** Upstream-compatible config plus the optional remote-workspace placeholder store. */
export interface WslFileReferenceConfig extends LocalFileReferenceConfig {
    /** Same official remote-workspace store as fs-routing/subprocess; empty leaves upstream local service in charge. */
    remoteWorkspaceStore?: string;
}
/** The subset of `ctx.fs` the WSL search uses. */
type ReferenceFs = Pick<FileSystem, "resolve" | "listDir" | "lstat"> & {
    contains?: FileSystem["contains"];
};
/**
 * Lexically normalize a `/`-separated display directory against the root.
 * Internal `..` segments fold, while escaping above the root is refused.
 *
 * @param displayDirectory - the query text before the fragment.
 * @returns the normalized segments, or undefined when it escapes the root.
 */
export declare function normalizeDisplaySegments(displayDirectory: string): string[] | undefined;
/**
 * Cancellable, reusable fuzzy index rooted at one WSL working directory.
 * Directory-scoped queries list live state; bare fuzzy queries share one
 * bounded traversal. Only the first query waits for that traversal — an
 * invalidated index keeps answering while its replacement builds behind it.
 */
export declare class WslWorkspaceFileSearch {
    private readonly fs;
    private readonly root;
    private readonly config;
    private readonly excludedDirectories;
    private settled;
    private generation;
    private invalidations;
    private disposed;
    /**
     * @param fs - the routed root filesystem; WSL targets run on the resident agent.
     * @param root - the workspace UNC root.
     * @param config - limits and excluded directory basenames.
     */
    constructor(fs: ReferenceFs, root: string, config: WslFileSearchConfig);
    /**
     * Return ranked path candidates for the current token.
     * @param rawQuery - path text following `@` or `@"`.
     * @param signal - cancels this caller's wait without killing a shared index.
     * @returns at most `maxResults` deterministic candidates.
     */
    list(rawQuery: string, signal: AbortSignal): Promise<FileReferenceCandidate[]>;
    /** Mark the index stale so the next bare fuzzy query rebuilds it. */
    invalidate(): void;
    /** Abort traversal and make later queries return no candidates. */
    dispose(): void;
    /**
     * The entries a bare fuzzy query ranks. The first query waits for the
     * traversal; a stale index answers immediately while its replacement builds.
     *
     * @param signal - cancels this caller's wait without killing a shared traversal.
     * @returns indexed paths, at most one invalidation behind the tree.
     */
    private indexFor;
    private ensureIndex;
    /**
     * Read one directory's rows through the routed fs. A subdirectory failure
     * contributes no candidates; a root failure rejects so a live index is never
     * replaced with an empty workspace.
     *
     * @param target - the directory target.
     * @param signal - cancellation.
     * @param root - whether this is the workspace root.
     * @returns the listed rows.
     */
    private readEntries;
    /**
     * Resolve the symlink verdict of one listed row. A UNC row is decided from
     * its key, a flagged row from its flag, and a placeholder row without a flag
     * by an `lstat` probe of the entry itself — the probe never follows the
     * link, so a link out of the workspace is seen and never descended into.
     *
     * @param parent - the directory target that was listed.
     * @param entry - one listed child.
     * @param relative - the child's path relative to the workspace root.
     * @param signal - cancellation.
     * @returns true when the row is a symlink and must be skipped.
     */
    private lstatIsLink;
    private scanWorkspace;
    /**
     * Resolve the display directory without following symlinks, matching the
     * upstream per-segment lstat walk.
     *
     * @param displayDirectory - the query directory text.
     * @param signal - cancellation.
     * @returns the resolved target, or undefined for an escaping/missing/non-directory path.
     */
    private resolveDisplayTarget;
    private listDirectory;
}
type ReferenceAgent = Parameters<LocalFileReferenceService["list"]>[0];
/**
 * File-reference provider routing WSL workspaces to the resident agent's
 * routed filesystem while keeping `LocalFileReferenceService` for host
 * workspaces, prompts, and agent lifecycle handling.
 */
export declare class WslFileReferenceService extends LocalFileReferenceService {
    static inject: string[];
    private readonly wslConfig;
    private readonly remoteWorkspaceStore;
    private readonly wslSearches;
    /**
     * @param ctx - the row's context.
     * @param config - upstream-compatible discovery tunables.
     */
    constructor(ctx: Context, config?: WslFileReferenceConfig);
    list(agent: ReferenceAgent, query: string, signal: AbortSignal): Promise<FileReferenceCandidate[]>;
}
/**
 * The row the loader mounts: register {@link WslFileReferenceService} under
 * the `fileReferences` service name, waiting for an outgoing provider on live
 * recomposition.
 */
export default class WslFileReferenceRow {
    static Config: z<WslFileReferenceConfig>;
    static inject: string[];
    /**
     * @param ctx - the row's context.
     * @param config - upstream-compatible discovery tunables.
     */
    constructor(ctx: Context, config?: WslFileReferenceConfig);
}
export {};
