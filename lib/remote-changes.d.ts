/**
 * Remote turn-change records built on WSL-hosted git snapshots.
 *
 * Mirrors the shape of `git diff-tree -r -M -z --numstat` and reads each side
 * of a changed file from its private snapshot, so a future remote
 * workspace-changes backend never needs Host filesystem access.
 *
 * @module dsh-plugin-wsl-env/remote-changes
 */
import type { RemoteGitSnapshot, RemoteGitSnapshots } from "./remote-git.js";
/** One changed path between two remote snapshots. */
export interface RemoteChangeEntry {
    /** Slash-separated path relative to the repository root after the turn. */
    path: string;
    /** Old path when git detected a rename. */
    oldPath?: string;
    added: number;
    deleted: number;
    binary: boolean;
}
/** Baseline/after snapshots and the parsed changed-file list of one turn. */
export interface RemoteChangeRecord {
    root: string;
    before: RemoteGitSnapshot;
    after: RemoteGitSnapshot;
    entries: RemoteChangeEntry[];
}
/** One side of a changed file read remotely for diff display. */
export type RemoteChangeContent = {
    kind: "absent";
} | {
    kind: "binary";
} | {
    kind: "other";
} | {
    kind: "too-large";
    size: number;
    oid: string;
} | {
    kind: "text";
    size: number;
    oid: string;
    text: string;
};
/** One unified-diff hunk with three context lines. */
export interface RemoteDiffHunk {
    oldStart: number;
    oldLines: number;
    newStart: number;
    newLines: number;
    lines: string[];
}
/** Coarse-fallback facts and changed-line totals of two texts. */
export interface RemoteTextComparison {
    hunks: RemoteDiffHunk[];
    coarse: boolean;
    added: number;
    deleted: number;
}
/** File-level remote comparison shaped like upstream WorkspaceFileDiff. */
export type RemoteFileDiff = {
    kind: "text";
    path: string;
    display: string;
    before: boolean;
    after: boolean;
    hunks: RemoteDiffHunk[];
    coarse: boolean;
} | {
    kind: "binary";
    path: string;
    display: string;
} | {
    kind: "oversized";
    path: string;
    display: string;
};
/**
 * Compare two full-file texts with jsdiff's mature structuredPatch. A null
 * side means the file was absent. Exceeding `timeoutMs` degrades to one hunk
 * that deletes every old line and adds every new line.
 *
 * @param before - turn-start text, or null when absent.
 * @param after - turn-end text, or null when absent.
 * @param timeoutMs - line-comparison timeout in milliseconds.
 */
export declare function compareRemoteText(before: string | null, after: string | null, timeoutMs?: number): RemoteTextComparison;
/**
 * Parse complete `git diff-tree -r -M -z --numstat` stdout. Rename records
 * carry an empty path followed by old and new paths; binary records use "-".
 *
 * @param output - complete NUL-terminated numstat output.
 * @returns changed-file entries in git output order.
 */
export declare function parseRemoteNumstat(output: string): RemoteChangeEntry[];
/** Records remote turn baselines and produces changed-file metadata/content. */
export declare class RemoteChangeRecorder {
    private readonly git;
    /** @param git - remote snapshot engine bound to the WSL execution host. */
    constructor(git: RemoteGitSnapshots);
    /** Capture a turn baseline. */
    begin(workspaceRoot: string, signal: AbortSignal): Promise<RemoteGitSnapshot>;
    /** Capture the after snapshot, diff both trees and return parsed changes. */
    finish(workspaceRoot: string, before: RemoteGitSnapshot, signal: AbortSignal): Promise<RemoteChangeRecord>;
    /**
     * Read one side of a changed file from its private snapshot object store.
     *
     * @param root - repository root on the execution host.
     * @param record - baseline/after record.
     * @param entry - changed-file entry from {@link record.entries}.
     * @param side - which snapshot to read.
     * @param options - byte cap and cancellation.
     */
    content(root: string, record: RemoteChangeRecord, entry: RemoteChangeEntry, side: "before" | "after", options: {
        maxBytes: number;
        signal: AbortSignal;
    }): Promise<RemoteChangeContent>;
    /**
     * Compare both sides of one changed file into unified-diff hunks. Binary,
     * NUL-containing, or oversized sides return the corresponding no-lines
     * variant instead of decoding arbitrary data.
     *
     * @param root - repository root on the execution host.
     * @param record - baseline/after record.
     * @param entry - changed-file entry from {@link record.entries}.
     * @param options - max file bytes, line-diff timeout and cancellation.
     */
    diff(root: string, record: RemoteChangeRecord, entry: RemoteChangeEntry, options: {
        maxBytes: number;
        diffTimeoutMs?: number;
        signal: AbortSignal;
    }): Promise<RemoteFileDiff>;
    /** Remove both private snapshot scratch directories after the record is no longer needed. */
    dispose(record: RemoteChangeRecord, signal: AbortSignal): Promise<void>;
}
