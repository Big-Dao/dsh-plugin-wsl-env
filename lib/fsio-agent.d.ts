/**
 * The distro-side filesystem substrate: fsio's orchestration, run over the
 * agent's FS frames instead of Node's fs on the 9p share.
 *
 * Where `@deepseek-ai/dsh-fs-local` opens paths on the host, this module asks
 * the resident in-distro agent (`agent/wsl-agent.sh`) to stat, list, read and
 * write on ext4 — where symlinks resolve, mode bits stick, and `find` walks
 * the native filesystem. Everything the peer does HOST-side after the bytes
 * arrive stays here, byte-for-byte: the binary NUL sample, the fatal UTF-8
 * decode, the LF normalization, the edit algorithm (see `fsio-text.js`).
 *
 * Coordinate systems: every method takes and returns LINUX paths; `targetKey`
 * identity remains the distro's UNC form (the whole harness keys caches and
 * guards on it), translated at this boundary via `paths.js`. The module is
 * policy-free — the fence lives in the provider — and peer-free, so it is
 * unit-testable in a bare checkout against a scripted agent.
 *
 * This is a TypeScript source built to `lib/fsio-agent.js`; edit THIS file and
 * run `pnpm run build` — the artifact under `lib/` is generated, and `pnpm test`
 * fails when it drifts.
 *
 * @module dsh-plugin-wsl-env/fsio-agent
 */
import type { WslAgent } from "./agent.js";
/**
 * Normalize one agent timestamp ("seconds.frac", 9 or 10 fractional digits
 * depending on whether stat or find produced it) into the peer's nanosecond
 * string: exactly nine fractional digits, no dot.
 *
 * @param value - the wire timestamp.
 * @returns seconds followed by nine fractional digits.
 */
export declare function nanoseconds(value: string): string;
/**
 * The peer's `versionOf`: dev, inode, size and both nanosecond timestamps.
 * Self-consistency within this provider is what versions need. The string's
 * granularity is the file's stat identity, not its bytes: a write that moves
 * size or either timestamp moves the string, while a same-size write that
 * leaves both timestamps untouched does not — the peer's own `versionOf`
 * has exactly the same granularity, so guard comparisons behave alike.
 *
 * @param ingredients - the stat record's identity fields.
 * @returns the opaque version string.
 */
export declare function versionOf({ dev, ino, size, mtimeNs, ctimeNs }: {
    dev: string;
    ino: string;
    size: string | number;
    mtimeNs: string;
    ctimeNs: string;
}): string;
/**
 * Parse one stat record as the agent emits it:
 * `type \t mode \t size \t dev \t ino \t mtime \t ctime`.
 *
 * @param stdout - the op's payload.
 * @returns the parsed row.
 */
export declare function parseStatRecord(stdout: Buffer): {
    type: string;
    mode: number;
    size: number;
    dev: string;
    ino: string;
    version: string;
};
/**
 * One resolved filesystem target: the display spelling the model sees and the
 * UNC identity the operations key on. Lives here because the substrate's
 * operations consume it and the substrate layer builds on this one.
 */
export interface ResolvedTarget {
    /** The canonical Linux path spelling. */
    displayPath: string;
    /** The UNC identity this target keys on. */
    targetKey: string;
}
/**
 * Map one wire reason token onto the peer's `FsErrorCode` vocabulary.
 *
 * The shell and native agents both report the delete/move `requireFile`
 * refusal (`not a regular file`) under the historical `notdir` token, the
 * same token `fs_classify` gives a kernel ENOTDIR. The message disambiguates
 * the two: a target that is not a regular file is the peer's
 * `FS_NOT_REGULAR_FILE`, while a genuine path-component ENOTDIR stays
 * `FS_NOT_DIRECTORY`.
 *
 * @param reason - the agent's reason token (`notfound`, `stale`, …).
 * @param message - the refusal message, when known.
 * @returns the corresponding code; unknown tokens read as I/O failures.
 */
export declare function reasonToCode(reason: string, message?: string): string;
/** One `find` listing row, as `listChildren` shapes it. */
interface ChildRow {
    name: string;
    type: string;
    target: {
        displayPath: string;
        targetKey: string;
    };
    version?: string;
    size?: number;
}
/** The stat row `stat` returns. */
interface StatRow {
    type: string;
    mode: number;
    size: number;
    version: string;
}
/**
 * One distro's filesystem face. Owns the agent round trips and the host-side
 * validation; the provider layers the fence on top.
 */
export declare class DistroFs {
    /** The resident in-distro agent. */
    agent: WslAgent;
    /** The pinned distro name, for UNC translation. */
    distro: string;
    /**
     * @param deps - the substrate's collaborators.
     */
    constructor({ agent, distro }: {
        /** The resident in-distro agent. */
        agent: WslAgent;
        /** The pinned distro name, for UNC translation. */
        distro: string;
    });
    /**
     * Run one FS op, mapping an aborted request onto the structured code the
     * provider's callers expect. A mutation may name the agent that must run it
     * — the confined resident whose mount table matches the granted rights —
     * while reads ride the plain resident.
     *
     * @param op - the FS op name (`stat`, `lstat`, `realpath`, `list`, `read`, `write`).
     * @param args - the op's arguments, one wire line each.
     * @param signal - the caller's cancellation.
     * @param agent - the agent that must run the op; the plain resident by default.
     * @returns the op's result.
     */
    private request;
    /**
     * Turn a failed op into the coded error, reading the agent's
     * `dsh-fs|<reason>|<b64 message>` line; a frame without one is a raw I/O
     * fault carrying whatever stderr the agent did produce. On a mutation
     * (write, delete, move), the kernel's read-only-bind denial is classified
     * as the sandbox refusal it is, mirroring the command path's denial
     * signatures.
     *
     * @param op - the failed op (`read`, `write`, `delete`, `move`, …).
     * @param result - the failed round trip's result.
     * @param displayPath - the caller-facing path for the message.
     * @returns the structured failure.
     */
    private fail;
    /**
     * Stat one Linux path, following or not. A missing path is `null`, exactly
     * like the peer's `probe`; everything else that is not found-class is a
     * structured failure.
     *
     * @param linuxPath - the path inside the distro.
     * @param options - the stat flavour.
     * @returns the stat row, or null when the path is absent.
     */
    stat(linuxPath: string, { follow, signal }?: {
        follow?: boolean;
        signal?: AbortSignal;
    }): Promise<StatRow | null>;
    /**
     * The distro-side identity of one path: the strict realpath, or on a missing
     * target the nearest existing ancestor with the missing suffix — the peer's
     * `resolveLocalTarget`, run where the symlinks live.
     *
     * @param linuxPath - the absolute Linux path to resolve.
     * @param signal - cancels the round trip.
     * @returns the canonical Linux path.
     */
    canonicalPath(linuxPath: string, signal?: AbortSignal): Promise<string>;
    /**
     * Resolve one Linux path to the target shape the provider and tooling use:
     * the Linux spelling the model sees and the UNC identity the harness keys on.
     *
     * @param linuxPath - the absolute Linux path to resolve.
     * @param signal - cancels the round trip.
     * @returns the resolved target.
     */
    resolveTarget(linuxPath: string, signal?: AbortSignal): Promise<{
        displayPath: string;
        targetKey: string;
    }>;
    /**
     * List one directory's direct children in name order — one `find` pass in
     * the distro, sorted and shaped host-side like the peer's `listDirectory`.
     * The wire type is the entry's own (lstat): a symlink child then gets one
     * follow-up stat (its target's version and size) plus a realpath (its
     * identity), and a dangling symlink degrades to the peer's `other` with no
     * version — exactly what the peer's null follow-probe produces. Those
     * follow-ups are collected first and sent together, one batched frame per
     * {@link LINKS_PER_BATCH} links: one at a time, a directory of 200 links
     * cost 400 sequential round trips and about half a second to expand in the
     * GUI file tree, where the same 400 operations in one frame took 5 ms.
     *
     * @param target - the resolved directory to list.
     * @param signal - aborts between children.
     * @returns the child rows, name-sorted.
     */
    listChildren(target: ResolvedTarget, signal?: AbortSignal): Promise<ChildRow[]>;
    /**
     * Give the listing's symlink children their targets' identity: the row's
     * type, version and size from a following stat, and its target key from the
     * realpath. A link whose target cannot be stat'ed — dangling, or a record
     * that will not parse — keeps the dangling shape the caller seeded.
     *
     * A batch-capable resident gets every follow-up in one frame per
     * {@link LINKS_PER_BATCH} links; anything else keeps the serial road of one
     * stat and one realpath per link, which is the only one it can serve.
     *
     * @param links - the symlink children, each with the index of its row.
     * @param entries - the rows, updated in place.
     * @param signal - aborts between frames.
     */
    private followLinks;
    /**
     * Stat the target as a regular file or refuse, mirroring the peer's
     * `statRegularFile` messages.
     *
     * @param target - the resolved file.
     * @param verb - the operation name for the messages.
     * @param signal - the caller's cancellation.
     * @returns the stat row of the regular file.
     */
    private statRegularFile;
    /**
     * Read the whole file's bytes through windowed frames.
     *
     * A window is never wider than one frame should be, cap or no cap: with a
     * finite cap the first request used to ask for `maxBytes + 1` bytes at
     * once, which cancelled the windowing — an edit's diff basis, bounded at
     * 10 MiB, arrived as one multi-megabyte frame however the unbounded read
     * was chunked.
     *
     * @param target - the resolved file.
     * @param signal - the caller's cancellation.
     * @param maxBytes - inclusive byte cap on the complete content.
     * @param first - the first window, already read by a caller that sent it
     *   ahead of the stat's answer ({@link readWholePipelined}); the loop then
     *   continues from its end.
     * @returns the file's bytes.
     */
    private readWhole;
    /**
     * Read a whole regular file's bytes, using the pipelined frame order when
     * the resident advertises concurrent frame dispatch.
     *
     * @param target - the resolved file.
     * @param signal - aborts the read.
     * @param verb - operation name for error and abort messages.
     * @returns the complete raw bytes.
     */
    private readRawWhole;
    /**
     * Read a whole regular UTF-8 file, rejecting binaries and invalid UTF-8.
     *
     * @param target - the resolved file.
     * @param signal - aborts the read.
     * @returns the full decoded text, byte-for-byte.
     */
    readWholeText(target: ResolvedTarget, signal?: AbortSignal): Promise<string>;
    /**
     * The single-frame fallback for {@link readWholeText}: one stat, then the
     * windowed read loop (a v6 peer).
     *
     * @param target - the resolved file.
     * @param signal - aborts the read.
     * @param verb - operation name for error and abort messages.
     * @returns the file's bytes.
     */
    private statThenReadWhole;
    /**
     * The concurrent road for {@link readWholeText}: the stat and the first
     * read window go out together, each in its own frame, and neither answer
     * is awaited until both are written. Only a resident that advertises `conc`
     * takes this path; a serial resident gets {@link statThenReadWhole}, because
     * its host queue dispatches the next frame as soon as the stat answers —
     * before this method can observe a refusal and abort the queued read.
     *
     * They used to share one batched frame. That put the window's bytes
     * through base64 twice — once inside the batch's record and once around
     * the whole record stream — for a read of 1 MiB: 40 ms against 25 ms for
     * a plain read frame. Sending the two frames back to back keeps the one
     * host round trip without it: a concurrent resident runs them side by side.
     *
     * The stat is still judged first, and the first read carries the `regular`
     * hint so a concurrent agent refuses a FIFO or device node before opening
     * it. A target that is missing or not a regular file therefore refuses
     * through the stat's own failure and the read cannot block a worker.
     *
     * @param target - the resolved file.
     * @param signal - aborts the read.
     * @param verb - operation name for error and abort messages.
     * @returns the file's bytes.
     */
    private readWholePipelined;
    /**
     * Read a whole regular file as raw bytes, bounded by `maxBytes`.
     *
     * @param target - the resolved file.
     * @param signal - aborts the read.
     * @param maxBytes - inclusive byte cap on the complete content.
     * @returns the full raw content, at most `maxBytes` long.
     */
    readWholeBytes(target: ResolvedTarget, signal: AbortSignal | undefined, maxBytes: number): Promise<Uint8Array>;
    /**
     * Read the bytes at `[offset, offset + length)` of a regular file. A window
     * at or past the end is empty.
     *
     * Windows wider than the native entry's read cap are chunked host-side: the
     * native `read` refuses a window over its allocation cap while the shell
     * entry streams any window, so forwarding `range.length` raw made the same
     * call answer differently per substrate — and an entry switch would turn a
     * succeeding read into a failure. A short chunk is the EOF signal and ends
     * the read, exactly as a short single window always has.
     *
     * @param target - the resolved file.
     * @param range - the byte window.
     * @param signal - aborts the read.
     * @returns the window's bytes.
     */
    readByteWindow(target: ResolvedTarget, range: {
        offset: number;
        length: number;
    }, signal?: AbortSignal): Promise<Uint8Array>;
    /**
     * Stream a whole regular UTF-8 file as decoded text chunks — the binary
     * sample scan and cross-chunk decoding stay host-side, exactly the peer's.
     *
     * @param target - the resolved file.
     * @param signal - aborts the stream.
     * @returns decoded text chunks in file order.
     */
    streamWholeText(target: ResolvedTarget, signal?: AbortSignal): AsyncGenerator<string>;
    /**
     * Publish `content` over `linuxPath` the POSIX way: the agent stages into a
     * private 0700 sibling, fsyncs, chmods, and renames — or hard links for a
     * guarded create. A `replace` publish carrying `expectedVersion` is
     * re-verified by the agent against a fresh stat before the rename. A change
     * after that check can still be overwritten by the rename.
     *
     * @param linuxPath - the target path inside the distro.
     * @param content - the full new content.
     * @param options - the publish options.
     * @returns resolves when the publish landed.
     */
    writeFileAtomic(linuxPath: string, content: string | Uint8Array, { mode, createIfAbsent, expectedVersion, signal, agent }?: {
        /**
         * The mode to publish (omitted keeps the temp's 0600 for a create; the
         * caller passes the incumbent's for an edit).
         */
        mode?: number;
        /**
         * Guarded-create intent: publish with a no-replace link carrying this
         * display path in errors.
         */
        createIfAbsent?: {
            displayPath: string;
        };
        /**
         * The version string this write was based on (a stat-derived one);
         * re-verified distro-side before the rename.
         */
        expectedVersion?: string;
        /** Aborts the write. */
        signal?: AbortSignal;
        /**
         * The agent this mutation rides (the confined resident under a confined
         * policy).
         */
        agent?: WslAgent;
    }): Promise<void>;
    /**
     * Make the transport's negotiated version and capabilities visible before a
     * capability-gated road chooses a frame shape. A cold agent reports version
     * 0 until HELLO; the first request starts it anyway, so starting here costs
     * nothing extra and lets the first read/list use the protocol-7 road.
     *
     * Test doubles that model only `fs`/`fsb` may omit `start`; the runtime guard
     * keeps those doubles valid while production always has the method.
     */
    private ensureStarted;
    /**
     * Whether the resident accepts protocol-7 batch frames.
     *
     * @param agent - the agent to ask; the default resident by default.
     * @returns true when the negotiated version and capabilities allow FSB.
     */
    supportsBatch(agent?: WslAgent): boolean;
    /**
     * Whether the resident can run the stat and the first read window side by
     * side. Only `conc` proves that: a serial resident would dispatch the read
     * before the host could abort it on the stat's refusal.
     *
     * @param agent - the agent to ask; the default resident by default.
     * @returns true when the pipelined read road is safe.
     */
    supportsPipeline(agent?: WslAgent): boolean;
    /**
     * Whether the resident serves the protocol-7 destructive ops
     * (`delete`, `move`) and the structured FSERR channel.
     *
     * @param agent - the agent to ask; the default resident by default.
     * @returns true for a protocol-7 resident.
     */
    supportsDestructive(agent?: WslAgent): boolean;
    /**
     * Run one batched FS frame and parse its per-op records.
     *
     * @param ops - the ordered ops (`stat`, `list`, `read`, …).
     * @param signal - cancels the batch.
     * @param agent - the agent to run it on.
     * @returns one record per op, in order.
     */
    batch(ops: Array<{
        op: string;
        args: string[];
    }>, signal: AbortSignal | undefined, agent?: WslAgent): Promise<Array<{
        ok: true;
        payload: Buffer;
    } | {
        ok: false;
        reason: string;
        message: string;
    }>>;
    /**
     * Remove one regular file through the protocol-7 `delete` op, whose guards
     * mirror the peer's `requireFile`: a vanished file is stale, a non-regular
     * target its own refusal, an expected version re-verified distro-side.
     *
     * @param linuxPath - the resolved Linux path.
     * @param expectedVersion - the version the removal was based on.
     * @param signal - cancels the removal.
     * @param agent - the agent that must run it.
     * @returns resolves when the file is gone.
     */
    removeFile(linuxPath: string, expectedVersion: string | undefined, signal: AbortSignal | undefined, agent?: WslAgent): Promise<void>;
    /**
     * Move one regular file through the protocol-7 `move` op: the destination
     * publishes through the write machinery's staging (atomic rename, or the
     * no-replace link for a guarded create), then the source is removed. A
     * destination that published while the source survived comes back as
     * `sourceFailure` — the peer's two-effect outcome.
     *
     * @param source - the resolved source path.
     * @param destination - the resolved destination path.
     * @param options - the destination mode, publish guard and version guards.
     * @param signal - cancels the move.
     * @param agent - the agent that must run it.
     * @returns the destination's fresh stat row and the source-removal outcome.
     */
    moveAtomic(source: string, destination: string, options: {
        /** The mode to publish at the destination (the source's, in practice). */
        mode: number | undefined;
        /** `no-replace` for a guarded create, otherwise `replace`. */
        guard: "replace" | "no-replace";
        /** The source version the move was based on. */
        sourceVersion?: string;
        /** The destination version the move was based on. */
        destinationVersion?: string;
        /** The source size in bytes, when known, so the budget scales with the copy. */
        size?: number;
        /** Explicit budget override in ms; takes precedence over `size`. */
        timeoutMs?: number;
        signal?: AbortSignal;
        agent?: WslAgent;
    }): Promise<{
        destination: StatRow;
        sourceFailure?: {
            reason: string;
            message: string;
        };
    }>;
    /**
     * Read and decode a file for editing: LF-normalized content plus the style
     * to restore on write-back.
     *
     * @param target - the resolved file.
     * @param signal - aborts the read.
     * @returns the LF-normalized content and its line-ending style.
     */
    readForEdit(target: ResolvedTarget, signal?: AbortSignal): Promise<{
        content: string;
        lineEndings: "LF" | "CRLF";
    }>;
    /**
     * Best-effort overwrite diff basis: `null` whenever the file cannot serve
     * one (binary, at/above the bound, vanished), so the write still succeeds
     * and presentation falls back to a whole-file diff.
     *
     * `known` is the stat the caller already made for its own guard: the write
     * paths read the target once for type, mode and version, and this basis
     * used to stat it a second time on every overwrite. The basis is best
     * effort, so judging the bound from that earlier row (and letting a raced
     * read degrade to null) is within its contract.
     *
     * @param target - the resolved file.
     * @param maxBytes - exclusive upper bound for the held basis.
     * @param signal - cancellation propagates, unlike I/O failure.
     * @param known - the caller's already-fetched stat row, or null when the
     *   target was known absent.
     * @returns the LF-normalized text, or null.
     */
    readTextForDiff(target: ResolvedTarget, maxBytes: number, signal?: AbortSignal, known?: {
        type: string;
        size: number;
    } | null): Promise<string | null>;
}
export {};
