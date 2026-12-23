/**
 * The read paths an operator denies a confined session, resolved inside the
 * distro into the physical paths a bwrap mask can land on.
 *
 * `workspace-write` leaves the whole home directory readable: a confined
 * command can still read `~/.ssh/id_ed25519` or `~/.git-credentials` and post
 * them out of the sandbox. `denyReads` is the operator's list of paths to
 * hide, and this module is the one source every later surface reads: the
 * sandbox profile masks the resolved paths, the read guard and the search
 * guard compare against them by physical path.
 *
 * The module is peer-free and splits into:
 *
 *   1. {@link validateDenyReadsConfig} checks the configured spellings at
 *      boot, before any distro is known.
 *   2. {@link denyReadsProbeScript} runs inside the distro and reports, per
 *      entry, the physical directory or file that exists there. `~` expands
 *      to the distro's `$HOME`, and `readlink -f` resolves a symlink so the
 *      mask lands on the path a reader actually reaches; with `$HOME` empty,
 *      every `~`/`~/...` entry is reported as skipped rather than probed at `/`.
 *      An entry that exists is also checked for something a mask cannot
 *      survive — another letter case of its path naming the same file, which
 *      is how a case-insensitive file system defeats every plane — and is
 *      reported refused, `c`, when that is found and `u` when the check
 *      itself cannot be run.
 *   3. {@link parseDenyReadsFacts} turns that output into masks, the entries
 *      that could not be masked, and the refused entries, keeping only the
 *      outermost entry of a nested or duplicated run (bubblewrap refuses
 *      nested masks).
 *   4. {@link resolveDenyMasks} runs the probe once per `(wslPath, distro,
 *      list)` and keeps the facts for a short TTL, so an entry that appears
 *      after the first probe is picked up when the facts expire. A probe
 *      failure is thrown, never read as "nothing to deny" — a configured deny
 *      list that silently disappears is worse than no boundary. A refused
 *      entry is thrown as well: the list is the operator's, and masking the
 *      entries that would work while one of them hides nothing would report a
 *      boundary that does not hold.
 *
 * This is a TypeScript source built to `lib/deny-reads.js`; edit THIS file
 * and run `pnpm run build` — the artifact under `lib/` is generated, and
 * `pnpm test` fails when it drifts.
 *
 * @module dsh-plugin-wsl-env/deny-reads
 */
/** The physical paths a resolved deny list hides: directories with their subtrees, files exactly. */
export interface DenyMasks {
    /** The physical directories whose whole subtrees are hidden. */
    readonly dirs: readonly string[];
    /** The physical files hidden by exact path. */
    readonly files: readonly string[];
}
/** One configured entry the probe could not turn into a mask. */
export interface DenySkipped {
    /** The entry as configured. */
    entry: string;
    /** Why the probe skipped it. */
    reason: "missing" | "type" | "home";
}
/**
 * One configured entry that exists but that the probe refused to turn into a
 * mask, because the mask would not hold. Not a skipped entry: nothing was
 * missing, and the list is refused rather than shortened.
 */
export interface DenyRefused {
    /** The entry as configured. */
    entry: string;
    /**
     * `case`: another ASCII letter case of the physical path names the same
     * file system object. `unicode`: a segment has non-ASCII letters the
     * probe's ASCII-only fold cannot verify. `unverified`: the probe could not
     * run the case check at all.
     */
    reason: "case" | "unicode" | "unverified";
}
/** What one probe round produced. */
export interface DenyResolved {
    /** The masks the bwrap profile binds. */
    masks: DenyMasks;
    /** The entries the probe skipped, in probe-output order. */
    skipped: DenySkipped[];
}
/** What one probe round reported, before a caller acts on a refusal. */
export interface DenyFacts extends DenyResolved {
    /** The entries the probe refused, in probe-output order. */
    refused: DenyRefused[];
}
/** The masks an empty deny list resolves to; the object and both arrays are frozen. */
export declare const EMPTY_DENY_MASKS: DenyMasks;
/**
 * A configured denyReads entry the resolver refuses — one that is not a
 * supported spelling, or one that exists but that a mask cannot hold on; the
 * caller surfaces entry and reason.
 */
export declare class DenyReadError extends Error {
    /** The entry as configured. */
    readonly entry: string;
    /** Why it was refused. */
    readonly reason: string;
    /**
     * @param entry - the entry as configured.
     * @param reason - the model-facing reason.
     */
    constructor(entry: string, reason: string);
}
/** A probe failure; the caller fails the command closed instead of running un-denied. */
export declare class DenyReadsProbeError extends Error {
    /**
     * @param message - the model-facing reason.
     */
    constructor(message: string);
}
/**
 * Validate the shape of a row's `denyReads` before any distro is known.
 * Called from the providers' constructors so a typo fails at boot instead of
 * at the first command.
 *
 * @param values - the configured entries, if present.
 * @throws {Error} naming the first entry that is not a supported spelling.
 */
export declare function validateDenyReadsConfig(values: readonly string[] | undefined): void;
/**
 * The shell script the probe runs inside the distro. It prints one fact per
 * line per entry: `d <physical directory>`, `f <physical file>`, or — with the
 * entry's index instead of a path — one of five verdicts that name no path:
 *
 *   - `m` (missing), `o` (exists but is neither directory nor file) and `h`
 *     (`~` or `~/...` needed but `$HOME` is empty) skip the entry: nothing is
 *     masked, so no mask can be defeated.
 *   - `c` refuses an entry that exists: changing the ASCII letter case of one
 *     segment of its physical path still names the same file system object
 *     (`stat -c %d:%i` answers alike). The mask lands on one spelling, and on
 *     a case-insensitive file system — a Windows drive under `/mnt`, exFAT,
 *     NTFS, a network share — the same file stays reachable under another, on
 *     every plane.
 *   - `u` refuses an entry that exists when that check cannot be run: the
 *     distro has no usable `stat` or `tr`, `stat` reports no device and inode
 *     number, the physical path cannot be reported truthfully on one line
 *     (it contains any ASCII control character — line break, vertical tab or
 *     form feed included — or begins or ends with a space — the parser would
 *     read it back altered), the physical path exists but `readlink -f`
 *     cannot canonicalize it, or the fold's `tr` fails partway.
 *     `n` is a separate refusal for non-ASCII letters: ASCII case folding
 *     cannot prove such a segment has no case alias, and naming that cause is
 *     more useful than lumping it with missing tools. A check that did not
 *     run is never reported as "nothing found".
 *
 * A symlink resolves through `readlink -f`, so a reported path is the one a
 * reader actually reaches. When `readlink -f` fails, a path that still exists
 * (or is a symlink) is refused as unverified instead of masked under its raw
 * spelling; only a path that provably does not exist is reported missing. The
 * body is POSIX `sh` — the distro's may be dash or BusyBox ash — and uses
 * nothing beyond `[`, `case`, parameter expansion, `command -v`, and the
 * `printf`, `readlink`, `tr` and `stat` commands.
 *
 * @returns the `sh -c` body.
 */
export declare function denyReadsProbeScript(): string;
/**
 * The argv of the in-distro deny-reads probe, exported for tests and
 * diagnostics. The entries ride as `sh -c` arguments, so a path with spaces,
 * quotes or `$` survives untouched.
 *
 * @param wslPath - the `wsl.exe` path.
 * @param distro - the distro to probe; empty skips the `-d` flag.
 * @param entries - the configured denyReads entries, in configured order.
 * @returns the argv.
 */
export declare function denyReadsProbeArgv(wslPath: string, distro: string, entries: readonly string[]): string[];
/**
 * Parse the probe's lines into masks, skipped entries and refused entries,
 * then keep only the outermost mask of a nested or duplicated run:
 * directories are sorted by length ascending and an entry inside an
 * already-kept directory is dropped, and a file inside (or equal to) a kept
 * directory is dropped with it — bubblewrap refuses a mask nested inside
 * another, and a nested mask adds no hiding. A refused entry adds no mask;
 * whether that refuses the whole list is the resolver's decision, so this
 * function stays pure and throws nothing.
 *
 * @param text - the probe's stdout.
 * @param entries - the configured entries, which the per-index facts name.
 * @returns the masks, the skipped entries and the refused entries, each in
 *   probe-output order.
 */
export declare function parseDenyReadsFacts(text: string, entries: readonly string[]): DenyFacts;
/**
 * Whether a Linux path is denied: under (or equal to) a denied directory, or
 * exactly a denied file. The input is normalized first, so a caller holding a
 * spelling with redundant separators or dot segments still matches.
 *
 * @param linuxPath - the path being read, in Linux form.
 * @param masks - the resolved masks.
 * @returns true when the path is hidden.
 */
export declare function isDeniedReadPath(linuxPath: string, masks: DenyMasks): boolean;
/**
 * The first writable root that is equal to or inside a denied path — a root
 * the sandbox would bind writable over a hidden path, undoing the deny. There
 * is no such root when undefined.
 *
 * @param masks - the resolved masks.
 * @param roots - the effective writable roots, in their configured order.
 * @returns the conflicting root, or undefined.
 */
export declare function denyReadsConflict(masks: DenyMasks, roots: readonly string[]): string | undefined;
/**
 * How long resolved facts stay fresh. An entry the model creates after the
 * first confined command (`~/.aws/credentials`, a mounted secret) is masked
 * only when the facts expire; the TTL bounds that window while still keeping
 * a burst of commands to one probe.
 */
export declare const DENY_FACTS_TTL_MS = 60000;
/** Test hook: forget the remembered facts. */
export declare function resetDenyReadsCache(): void;
/**
 * Resolve the denyReads entries into the physical masks for one distro,
 * running the in-distro probe once per `(wslPath, distro, list)` and
 * re-running it after {@link DENY_FACTS_TTL_MS} so an entry that appears
 * later is masked too.
 *
 * A refused entry refuses the whole list: one entry that a mask cannot hold
 * on would leave the list reporting a boundary that does not exist. The
 * refusal is a fact like any other — it is remembered for the TTL, so a
 * misconfigured list does not probe the distro on every call, and the next
 * resolution after that probes again. A probe that cannot answer is not
 * remembered at all.
 *
 * @param options - the configured entries, transport, distro and host runner.
 * @returns the masks and the skipped entries.
 * @throws {DenyReadError} naming the first entry that is not a supported
 *   spelling, or that the probe refused.
 * @throws {DenyReadsProbeError} when the probe cannot answer or reports fewer
 *   entries than the list names.
 */
export declare function resolveDenyMasks(options: {
    entries: readonly string[];
    wslPath: string;
    distro: string;
    run: (argv: string[]) => Promise<string>;
    signal?: AbortSignal | undefined;
}): Promise<DenyResolved>;
