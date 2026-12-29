/**
 * Remote git snapshot/diff primitives for WSL workspaces (B1 diff foundation).
 *
 * All scratch data stays on the execution host: a private index/object store
 * is created under /tmp inside the distro, `git add` writes only there, and
 * diff/blob reads use those private object directories. Host Node never opens
 * the remote work tree. Commands run with danger-full-access solely because
 * the private scratch directory must be writable; every mutating git command
 * carries explicit GIT_INDEX_FILE/GIT_OBJECT_DIRECTORY and optional locks are
 * disabled so the repository's own index/objects are never modified.
 *
 * The workspace is untrusted input: its `.git/config` may name a program to
 * run (`core.fsmonitor`, `filter.<name>.clean/process`, `core.hooksPath`,
 * `diff.<name>.textconv`). With no sandbox around these calls that program
 * would execute at every turn boundary, so no git invocation here loads a
 * config file the workspace controls. System and global config are switched
 * off (`GIT_CONFIG_NOSYSTEM`, `GIT_CONFIG_GLOBAL=/dev/null`, and `HOME` inside
 * the scratch directory for git releases older than 2.32); fsmonitor and hooks
 * are forced off; and the snapshot runs from a private gitdir under the
 * scratch directory whose config holds only the inert `core.*` basics copied
 * from the repository (file mode, symlink, case and line-ending handling).
 * The repository's hooks, filters, fsmonitor, external diff and aliases never
 * run; the work tree, its `.gitignore` and `.git/info/exclude` still apply.
 *
 * Each `execHosts.define` runner is serialized to the daemon as source, so
 * every runner below is self-contained: nothing outside its own body is in
 * scope remotely, and the git guards and inert `core.*` allow-list are spelled
 * out inline in each runner.
 *
 * @module dsh-plugin-wsl-env/remote-git
 */
import { z as zod } from "zod";
import type { ExecHostRegistry } from "@deepseek-ai/dsh-exec-host";
declare const snapshotSchema: zod.ZodObject<{
    root: zod.ZodString;
    gitDir: zod.ZodString;
    objects: zod.ZodString;
    scratch: zod.ZodString;
    tree: zod.ZodString;
}, zod.core.$strip>;
declare const diffSchema: zod.ZodObject<{
    stdout: zod.ZodString;
    truncated: zod.ZodBoolean;
}, zod.core.$strip>;
declare const blobSchema: zod.ZodObject<{
    stdout: zod.ZodString;
    truncated: zod.ZodBoolean;
    size: zod.ZodOptional<zod.ZodNumber>;
}, zod.core.$strip>;
declare const blobLocationSchema: zod.ZodUnion<readonly [zod.ZodObject<{
    kind: zod.ZodLiteral<"blob">;
    oid: zod.ZodString;
    size: zod.ZodNumber;
}, zod.core.$strip>, zod.ZodObject<{
    kind: zod.ZodLiteral<"absent">;
}, zod.core.$strip>, zod.ZodObject<{
    kind: zod.ZodLiteral<"other">;
}, zod.core.$strip>]>;
declare const sweepSchema: zod.ZodObject<{
    scanned: zod.ZodNumber;
    removed: zod.ZodNumber;
}, zod.core.$strip>;
/** Default cap on unignored files allowed in a non-git fallback snapshot. */
export declare const DEFAULT_MAX_NON_GIT_FILES = 10000;
/** Default cap on total unignored regular-file bytes in a non-git fallback snapshot (128 MiB). */
export declare const DEFAULT_MAX_NON_GIT_BYTES: number;
/** Default minimum age before an unreferenced `/tmp/dsh-wsl-snapshot-*` directory is swept (24 hours). */
export declare const DEFAULT_ORPHAN_MAX_AGE_MS: number;
/** Default maximum number of orphan scratch directories removed per sweep pass. */
export declare const DEFAULT_ORPHAN_MAX_REMOVALS = 64;
/** Optional limits governing non-git snapshot guardrails and orphan scratch sweeps. */
export interface RemoteGitSnapshotOptions {
    readonly maxNonGitFiles?: number;
    readonly maxNonGitBytes?: number;
    readonly orphanMaxAgeMs?: number;
    readonly orphanMaxRemovals?: number;
}
/** Options controlling one opportunistic orphan `/tmp/dsh-wsl-snapshot-*` sweep. */
export interface RemoteGitSweepOptions {
    readonly maxAgeMs?: number;
    readonly keep?: readonly string[];
    readonly maxRemovals?: number;
}
/** Summary of one orphan scratch sweep pass. */
export type RemoteGitSweepResult = zod.infer<typeof sweepSchema>;
/** Private snapshot locations and resulting tree id on one WSL host. */
export type RemoteGitSnapshot = zod.infer<typeof snapshotSchema>;
/** Collected diff output and truncation fact. */
export type RemoteGitDiff = zod.infer<typeof diffSchema>;
/** Location of one path in a remote snapshot tree. */
export type RemoteGitBlobLocation = zod.infer<typeof blobLocationSchema>;
/** Remote snapshot/diff engine bound to one registered execution host. */
export declare class RemoteGitSnapshots {
    private readonly handle;
    private readonly maxNonGitFiles;
    private readonly maxNonGitBytes;
    private readonly orphanMaxAgeMs;
    private readonly orphanMaxRemovals;
    private readonly snapshotRun;
    private readonly diffRun;
    private readonly blobRun;
    private readonly locateRun;
    private readonly cleanupRun;
    private readonly sweepOrphansRun;
    /**
     * @param execHosts - official execution-host registry.
     * @param handleName - registered WSL execution-host handle.
     * @param options - optional non-git guardrail and orphan sweep limits.
     */
    constructor(execHosts: Pick<ExecHostRegistry, "define" | "handle">, handleName: string, options?: RemoteGitSnapshotOptions);
    /** Snapshot the whole worktree into private objects/index on the execution host. */
    snapshot(workspaceRoot: string, signal: AbortSignal): Promise<RemoteGitSnapshot>;
    /** Return `git diff-tree --numstat -z` output between two remote snapshots. */
    diffTrees(root: string, before: RemoteGitSnapshot, after: RemoteGitSnapshot, signal: AbortSignal): Promise<RemoteGitDiff>;
    /** Read one snapshot blob on the execution host, capped by maxBytes. */
    blobText(root: string, snapshot: RemoteGitSnapshot, oid: string, maxBytes: number, signal: AbortSignal): Promise<zod.infer<typeof blobSchema>>;
    /** Locate one path in a remote snapshot tree and return its blob id/size or absent/other. */
    findBlob(root: string, snapshot: RemoteGitSnapshot, path: string, signal: AbortSignal): Promise<RemoteGitBlobLocation>;
    /** Delete one private snapshot scratch directory after diffing. */
    disposeSnapshot(scratch: string, signal: AbortSignal): Promise<{
        removed: boolean;
    }>;
    /** Opportunistically sweep stale unreferenced `/tmp/dsh-wsl-snapshot-*` directories. */
    sweepOrphans(options: RemoteGitSweepOptions | undefined, signal: AbortSignal): Promise<RemoteGitSweepResult>;
}
export {};
