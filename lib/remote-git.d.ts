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
declare const blobLocationSchema: zod.ZodUnion<readonly [zod.ZodObject<{
    kind: zod.ZodLiteral<"blob">;
    oid: zod.ZodString;
    size: zod.ZodNumber;
}, zod.core.$strip>, zod.ZodObject<{
    kind: zod.ZodLiteral<"absent">;
}, zod.core.$strip>, zod.ZodObject<{
    kind: zod.ZodLiteral<"other">;
}, zod.core.$strip>]>;
/** Private snapshot locations and resulting tree id on one WSL host. */
export type RemoteGitSnapshot = zod.infer<typeof snapshotSchema>;
/** Collected diff output and truncation fact. */
export type RemoteGitDiff = zod.infer<typeof diffSchema>;
/** Location of one path in a remote snapshot tree. */
export type RemoteGitBlobLocation = zod.infer<typeof blobLocationSchema>;
/** Remote snapshot/diff engine bound to one registered execution host. */
export declare class RemoteGitSnapshots {
    private readonly handle;
    private readonly snapshotRun;
    private readonly diffRun;
    private readonly blobRun;
    private readonly locateRun;
    private readonly cleanupRun;
    /**
     * @param execHosts - official execution-host registry.
     * @param handleName - registered WSL execution-host handle.
     */
    constructor(execHosts: Pick<ExecHostRegistry, "define" | "handle">, handleName: string);
    /** Snapshot the whole worktree into private objects/index on the execution host. */
    snapshot(workspaceRoot: string, signal: AbortSignal): Promise<RemoteGitSnapshot>;
    /** Return `git diff-tree --numstat -z` output between two remote snapshots. */
    diffTrees(root: string, before: RemoteGitSnapshot, after: RemoteGitSnapshot, signal: AbortSignal): Promise<RemoteGitDiff>;
    /** Read one snapshot blob on the execution host, capped by maxBytes. */
    blobText(root: string, snapshot: RemoteGitSnapshot, oid: string, maxBytes: number, signal: AbortSignal): Promise<{
        stdout: string;
        truncated: boolean;
        size?: number | undefined;
    }>;
    /** Locate one path in a remote snapshot tree and return its blob id/size or absent/other. */
    findBlob(root: string, snapshot: RemoteGitSnapshot, path: string, signal: AbortSignal): Promise<RemoteGitBlobLocation>;
    /** Delete one private snapshot scratch directory after diffing. */
    disposeSnapshot(scratch: string, signal: AbortSignal): Promise<{
        removed: boolean;
    }>;
}
export {};
