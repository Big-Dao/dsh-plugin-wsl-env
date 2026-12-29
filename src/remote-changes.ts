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
import { structuredPatch } from "diff";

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
export type RemoteChangeContent =
  | { kind: "absent" }
  | { kind: "binary" }
  | { kind: "other" }
  | { kind: "too-large"; size: number; oid: string }
  | { kind: "text"; size: number; oid: string; text: string };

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
export type RemoteFileDiff =
  | {
    kind: "text";
    path: string;
    display: string;
    before: boolean;
    after: boolean;
    hunks: RemoteDiffHunk[];
    coarse: boolean;
  }
  | { kind: "binary"; path: string; display: string }
  | { kind: "oversized"; path: string; display: string };

/** A side's text with every line terminated, so the last line compares by content alone. */
function terminated(text: string): string {
  return text === "" || text.endsWith("\n") ? text : `${text}\n`;
}

/** Content lines of a terminated text; empty text is zero lines. */
function diffLines(text: string): string[] {
  return text === "" ? [] : text.slice(0, -1).split("\n");
}

/**
 * Compare two full-file texts with jsdiff's mature structuredPatch. A null
 * side means the file was absent. Exceeding `timeoutMs` degrades to one hunk
 * that deletes every old line and adds every new line.
 *
 * @param before - turn-start text, or null when absent.
 * @param after - turn-end text, or null when absent.
 * @param timeoutMs - line-comparison timeout in milliseconds.
 */
export function compareRemoteText(before: string | null, after: string | null, timeoutMs = 100): RemoteTextComparison {
  const oldText = terminated(before ?? "");
  const newText = terminated(after ?? "");
  const patch = timeoutMs <= 0
    ? undefined
    : structuredPatch("", "", oldText, newText, undefined, undefined, { context: 3, timeout: timeoutMs });
  let hunks: RemoteDiffHunk[];
  let coarse = false;
  if (patch === undefined) {
    coarse = true;
    const oldLines = diffLines(oldText);
    const newLines = diffLines(newText);
    hunks = [{
      oldStart: 1,
      oldLines: oldLines.length,
      newStart: 1,
      newLines: newLines.length,
      lines: [...oldLines.map((line) => `-${line}`), ...newLines.map((line) => `+${line}`)],
    }];
  } else {
    hunks = patch.hunks.map(({ oldStart, oldLines, newStart, newLines, lines }) => ({
      oldStart,
      oldLines,
      newStart,
      newLines,
      lines: [...lines],
    }));
  }
  let added = 0;
  let deleted = 0;
  for (const hunk of hunks) {
    for (const line of hunk.lines) {
      if (line.startsWith("+")) added += 1;
      else if (line.startsWith("-")) deleted += 1;
    }
  }
  return { hunks, coarse, added, deleted };
}

/**
 * Parse complete `git diff-tree -r -M -z --numstat` stdout. Rename records
 * carry an empty path followed by old and new paths; binary records use "-".
 *
 * @param output - complete NUL-terminated numstat output.
 * @returns changed-file entries in git output order.
 */
export function parseRemoteNumstat(output: string): RemoteChangeEntry[] {
  const queue = output.split("\0");
  if (queue.at(-1) !== "") throw new Error("remote numstat output is not NUL-terminated");
  queue.pop();
  const entries: RemoteChangeEntry[] = [];
  while (queue.length > 0) {
    const record = queue.shift() ?? "";
    const first = record.indexOf("\t");
    const second = first < 0 ? -1 : record.indexOf("\t", first + 1);
    if (second < 0) throw new Error(`malformed remote numstat record: ${record}`);
    const addedText = record.slice(0, first);
    const deletedText = record.slice(first + 1, second);
    let target = record.slice(second + 1);
    let oldPath: string | undefined;
    if (target === "") {
      oldPath = queue.shift();
      const renamed = queue.shift();
      if (oldPath === undefined || renamed === undefined) throw new Error("malformed remote numstat rename record");
      target = renamed;
    }
    const binary = addedText === "-";
    const added = binary ? 0 : Number(addedText);
    const deleted = binary ? 0 : Number(deletedText);
    if (!binary && (!Number.isSafeInteger(added) || !Number.isSafeInteger(deleted) || added < 0 || deleted < 0)) {
      throw new Error(`malformed remote numstat counts: ${record}`);
    }
    entries.push({
      path: target,
      ...(oldPath === undefined ? {} : { oldPath }),
      added,
      deleted,
      binary,
    });
  }
  return entries;
}

/** Records remote turn baselines and produces changed-file metadata/content. */
export class RemoteChangeRecorder {
  /** @param git - remote snapshot engine bound to the WSL execution host. */
  constructor(private readonly git: RemoteGitSnapshots) {}

  /** Capture a turn baseline. */
  async begin(workspaceRoot: string, signal: AbortSignal): Promise<RemoteGitSnapshot> {
    return this.git.snapshot(workspaceRoot, signal);
  }

  /** Capture the after snapshot, diff both trees and return parsed changes. */
  async finish(workspaceRoot: string, before: RemoteGitSnapshot, signal: AbortSignal): Promise<RemoteChangeRecord> {
    const after = await this.git.snapshot(workspaceRoot, signal);
    if (before.tree === after.tree) return { root: after.root, before, after, entries: [] };
    try {
      const diff = await this.git.diffTrees(after.root, before, after, signal);
      if (diff.truncated) throw new Error("remote change record: diff-tree stdout was truncated");
      return { root: after.root, before, after, entries: parseRemoteNumstat(diff.stdout) };
    } catch (error) {
      // The run signal may already be aborted; snapshot removal must run under
      // its own fresh timeout signal or the scratch directory leaks.
      await this.git.disposeSnapshot(after.scratch, AbortSignal.timeout(5_000)).catch(() => {});
      throw error;
    }
  }

  /**
   * Read one side of a changed file from its private snapshot object store.
   *
   * @param root - repository root on the execution host.
   * @param record - baseline/after record.
   * @param entry - changed-file entry from {@link record.entries}.
   * @param side - which snapshot to read.
   * @param options - byte cap and cancellation.
   */
  async content(
    root: string,
    record: RemoteChangeRecord,
    entry: RemoteChangeEntry,
    side: "before" | "after",
    options: { maxBytes: number; signal: AbortSignal },
  ): Promise<RemoteChangeContent> {
    if (entry.binary) return { kind: "binary" };
    const path = side === "before" ? entry.oldPath ?? entry.path : entry.path;
    const snapshot = side === "before" ? record.before : record.after;
    const location = await this.git.findBlob(root, snapshot, path, options.signal);
    if (location.kind === "absent" || location.kind === "other") return { kind: location.kind };
    if (location.size > options.maxBytes) return { kind: "too-large", size: location.size, oid: location.oid };
    const blob = await this.git.blobText(root, snapshot, location.oid, options.maxBytes, options.signal);
    if (blob.truncated) return { kind: "too-large", size: location.size, oid: location.oid };
    return { kind: "text", size: location.size, oid: location.oid, text: blob.stdout };
  }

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
  async diff(
    root: string,
    record: RemoteChangeRecord,
    entry: RemoteChangeEntry,
    options: { maxBytes: number; diffTimeoutMs?: number; signal: AbortSignal },
  ): Promise<RemoteFileDiff> {
    const display = entry.path;
    if (entry.binary) return { kind: "binary", path: entry.path, display };
    const before = await this.content(root, record, entry, "before", options);
    const after = await this.content(root, record, entry, "after", options);
    if (before.kind === "too-large" || after.kind === "too-large") return { kind: "oversized", path: entry.path, display };
    if (before.kind === "binary" || after.kind === "binary" || before.kind === "other" || after.kind === "other") {
      return { kind: "binary", path: entry.path, display };
    }
    const beforeText = before.kind === "text" ? before.text : null;
    const afterText = after.kind === "text" ? after.text : null;
    if (beforeText?.includes("\0") || afterText?.includes("\0")) return { kind: "binary", path: entry.path, display };
    const comparison = compareRemoteText(beforeText, afterText, options.diffTimeoutMs ?? 100);
    return {
      kind: "text",
      path: entry.path,
      display,
      before: beforeText !== null,
      after: afterText !== null,
      hunks: comparison.hunks,
      coarse: comparison.coarse,
    };
  }

  /** Remove both private snapshot scratch directories after the record is no longer needed. */
  async dispose(record: RemoteChangeRecord, signal: AbortSignal): Promise<void> {
    const scratches = [...new Set([record.before.scratch, record.after.scratch])];
    const results = await Promise.allSettled(scratches.map((scratch) => this.git.disposeSnapshot(scratch, signal)));
    const failed = results.find((result): result is PromiseRejectedResult => result.status === "rejected");
    if (failed !== undefined) throw failed.reason;
  }
}
