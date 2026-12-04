/**
 * The denyReads check one distro search runs before rg starts.
 *
 * The file-search tools spawn rg through the root `subprocess` row, and the
 * routed search (`lib/search-route.js`, `lib/search-exec.js`) runs it on the
 * plain resident. No sandbox profile stands between that rg and the distro's
 * files, so without a check the search tool is a second way to read what
 * `denyReads` hides from the confined planes: a `grep` that names the home
 * directory as its path reads `~/.ssh` as readily as any file tool, once an
 * `include` broad enough reaches hidden files.
 *
 * {@link searchDenyGuard} runs three checks, cheapest and most certain first:
 *
 *   - A target spelled so that no exclude could be written for it is refused.
 *     An exclude is matched against paths relative to rg's own — physical —
 *     working directory, and it never fires for a target outside it or for one
 *     spelled with `..`, a doubled slash or a `./` segment — rg echoes those
 *     into the names it gives files. Refusing is the only honest answer:
 *     running such a search would read the listed paths it covers. The
 *     letters of the target decide this, so it asks the distro nothing.
 *   - An absolute spelling is refused when the working directory is reached
 *     through a symlink. rg names such a target's files by the spelling it was
 *     given, which the exclude — matched against the physical directory —
 *     never relates to. The guard resolves the working directory once to
 *     find out, and spends that round trip only when a target is spelled
 *     absolutely; a relative spelling never needs it.
 *   - A target that is itself a listed path refuses the search. The guard
 *     judges every explicit target by the path it resolves to inside the
 *     distro — the way the file tools do — because rg follows a symlink given
 *     on the command line: a link planted in the workspace would otherwise
 *     lead the search straight into a listed directory under an innocent
 *     name.
 *   - A listed path inside a target becomes an exclude argument. rg names
 *     what it walks by the target's own spelling, so the exclude is written
 *     on that spelling — `lib/search-route.js` holds the rule and the
 *     ripgrep facts behind it.
 *
 * Fail-closed, like every other denyReads surface. A list that cannot be
 * resolved, or a target whose physical path the distro will not answer, is
 * never read as "nothing to hide": the search is refused, and the caller
 * reports it in rg's own error dialect instead of running an unchecked
 * search. An empty list mounts no guard at all — no probe, no round trip, no
 * argument — so a profile without `denyReads` searches exactly as before.
 *
 * Pure orchestration over injected collaborators (the probe runner and the
 * path resolver), so every verdict is unit-testable without a distro.
 *
 * This is a TypeScript source built to `lib/search-deny.js`; edit THIS file
 * and run `pnpm run build` — the artifact under `lib/` is generated, and
 * `pnpm test` fails when it drifts.
 *
 * @module dsh-plugin-wsl-env/search-deny
 */
import type { DenySkipped } from "./deny-reads.js";
/** What the search handle does with one guarded argv. */
export type SearchDenyVerdict = {
    argv: string[];
} | {
    refuse: "denied";
    path: string;
} | {
    refuse: "spelling";
    path: string;
} | {
    refuse: "unresolved";
    detail: string;
};
/**
 * Check one search against the denyReads list before rg runs.
 *
 * The checks run cheapest and most certain first. The letters of each target
 * are judged on the host before anything asks the distro. The working
 * directory is resolved only when a target is spelled absolutely, since only
 * then does its spelling depend on what the directory is; the list is probed
 * next, and a target's own physical path is resolved only when there is a
 * listed path to compare it with.
 *
 * @param input - the search, the list and the two collaborators that answer
 *   from the distro.
 * @returns the argv to run, or the refusal and its reason.
 */
export declare function searchDenyGuard(input: {
    /** The distro-side argv: rg and its arguments, `--` included. */
    argv: readonly string[];
    /** The directory the search runs from. */
    cwd: string;
    /** The configured denyReads entries. */
    entries: readonly string[];
    /** The `wsl.exe` path, part of the probe's cache key. */
    wslPath: string;
    /** The distro the search runs in. */
    distro: string;
    /** Runs the in-distro probe; see `lib/deny-reads.js`. */
    run: (argv: string[]) => Promise<string>;
    /** Resolves one absolute Linux path to the path a reader actually reaches. */
    resolvePath: (linuxPath: string, signal?: AbortSignal) => Promise<string>;
    /** Optional observer for entries skipped during the in-distro probe. */
    onSkipped?: (skipped: readonly DenySkipped[]) => void;
    /** The caller's cancellation. */
    signal?: AbortSignal | undefined;
}): Promise<SearchDenyVerdict>;
