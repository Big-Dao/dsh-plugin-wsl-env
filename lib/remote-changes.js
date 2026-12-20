/**
 * Remote turn-change records built on WSL-hosted git snapshots.
 *
 * Mirrors the shape of `git diff-tree -r -M -z --numstat` and reads each side
 * of a changed file from its private snapshot, so a future remote
 * workspace-changes backend never needs Host filesystem access.
 *
 * @module dsh-plugin-wsl-env/remote-changes
 */
/**
 * Parse complete `git diff-tree -r -M -z --numstat` stdout. Rename records
 * carry an empty path followed by old and new paths; binary records use "-".
 *
 * @param output - complete NUL-terminated numstat output.
 * @returns changed-file entries in git output order.
 */
export function parseRemoteNumstat(output) {
    const queue = output.split("\0");
    if (queue.at(-1) !== "")
        throw new Error("remote numstat output is not NUL-terminated");
    queue.pop();
    const entries = [];
    while (queue.length > 0) {
        const record = queue.shift() ?? "";
        const first = record.indexOf("\t");
        const second = first < 0 ? -1 : record.indexOf("\t", first + 1);
        if (second < 0)
            throw new Error(`malformed remote numstat record: ${record}`);
        const addedText = record.slice(0, first);
        const deletedText = record.slice(first + 1, second);
        let target = record.slice(second + 1);
        let oldPath;
        if (target === "") {
            oldPath = queue.shift();
            const renamed = queue.shift();
            if (oldPath === undefined || renamed === undefined)
                throw new Error("malformed remote numstat rename record");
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
    git;
    /** @param git - remote snapshot engine bound to the WSL execution host. */
    constructor(git) {
        this.git = git;
    }
    /** Capture a turn baseline. */
    async begin(workspaceRoot, signal) {
        return this.git.snapshot(workspaceRoot, signal);
    }
    /** Capture the after snapshot, diff both trees and return parsed changes. */
    async finish(workspaceRoot, before, signal) {
        const after = await this.git.snapshot(workspaceRoot, signal);
        try {
            const diff = await this.git.diffTrees(after.root, before, after, signal);
            if (diff.truncated)
                throw new Error("remote change record: diff-tree stdout was truncated");
            return { root: after.root, before, after, entries: parseRemoteNumstat(diff.stdout) };
        }
        catch (error) {
            await this.git.disposeSnapshot(after.scratch, signal).catch(() => { });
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
    async content(root, record, entry, side, options) {
        if (entry.binary)
            return { kind: "binary" };
        const path = side === "before" ? entry.oldPath ?? entry.path : entry.path;
        const snapshot = side === "before" ? record.before : record.after;
        const location = await this.git.findBlob(root, snapshot, path, options.signal);
        if (location.kind === "absent" || location.kind === "other")
            return { kind: location.kind };
        if (location.size > options.maxBytes)
            return { kind: "too-large", size: location.size, oid: location.oid };
        const blob = await this.git.blobText(root, snapshot, location.oid, options.maxBytes, options.signal);
        if (blob.truncated)
            return { kind: "too-large", size: location.size, oid: location.oid };
        return { kind: "text", size: location.size, oid: location.oid, text: blob.stdout };
    }
    /** Remove both private snapshot scratch directories after the record is no longer needed. */
    async dispose(record, signal) {
        const results = await Promise.allSettled([
            this.git.disposeSnapshot(record.before.scratch, signal),
            this.git.disposeSnapshot(record.after.scratch, signal),
        ]);
        const failed = results.find((result) => result.status === "rejected");
        if (failed !== undefined)
            throw failed.reason;
    }
}
