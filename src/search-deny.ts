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

import { resolveDenyMasks } from "./deny-reads.js";
import type { DenyMasks, DenySkipped } from "./deny-reads.js";
import { isPosixAbsolute, normalizeLinuxPath } from "./paths.js";
import { inspectSearchArgv, searchDenyDecision, searchSpellingRefusal, searchTargetSpelling, searchTargets, withSearchGlobs } from "./search-route.js";

/** The program the search runs, when the caller's argv does not say. */
const SEARCH_PROGRAM = "rg";

/** What the search handle does with one guarded argv. */
export type SearchDenyVerdict =
  | { argv: string[] }
  | { refuse: "denied", path: string }
  | { refuse: "spelling", path: string }
  | { refuse: "unresolved", detail: string };

/**
 * The model-facing reason of a failed probe or path resolution.
 *
 * @param error - what the collaborator threw.
 * @returns the error's own message, or its spelling when it carries none.
 */
function failureDetail(error: unknown): string {
  return error instanceof Error && error.message.length > 0 ? error.message : String(error);
}

/**
 * The lexical absolute path of one search target: the working directory with
 * a relative spelling joined on, `.` and `..` resolved without touching the
 * filesystem. The physical path is the distro's answer for THIS path.
 *
 * @param target - the target as rg was given it.
 * @param cwd - the directory the search runs from.
 * @returns the absolute path to resolve.
 */
function targetPath(target: string, cwd: string): string {
  return normalizeLinuxPath(isPosixAbsolute(target) ? target : `${cwd}/${target}`);
}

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
export async function searchDenyGuard(input: {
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
}): Promise<SearchDenyVerdict> {
  const untouched = (): SearchDenyVerdict => ({ argv: [...input.argv] });
  if (input.entries.length === 0) return untouched();
  const toolArgv = input.argv.slice(1);
  const inspection = inspectSearchArgv(toolArgv);
  if (inspection.unsafe !== undefined) return { refuse: "spelling", path: inspection.unsafe };
  // The tool names no path when it wants its working directory searched.
  const named = searchTargets(toolArgv);
  const targets = named.length > 0 ? named : ["."];
  const cwd = normalizeLinuxPath(input.cwd);
  // The letters alone refuse a target outside the working directory or one
  // spelled with a segment rg echoes back — before the distro is asked anything.
  const spellings = targets.map((target) => searchTargetSpelling(target, cwd));
  const stray = targets.find((_, index) => spellings[index] === "stray");
  if (stray !== undefined) return { refuse: "spelling", path: stray };
  // An absolute spelling stands or falls by what the working directory
  // resolves to. That costs one round trip, spent only when a target is
  // spelled that way; a list of relative spellings asks the distro no more
  // than it did before this check existed.
  let physicalCwd: string | undefined;
  if (spellings.includes("absolute")) {
    try {
      physicalCwd = normalizeLinuxPath(await input.resolvePath(cwd, input.signal));
    } catch (error) {
      return { refuse: "unresolved", detail: failureDetail(error) };
    }
    const refused = searchSpellingRefusal(targets, cwd, physicalCwd);
    if (refused !== undefined) return { refuse: "spelling", path: refused };
  }
  let masks: DenyMasks;
  let skipped: DenySkipped[];
  try {
    ({ masks, skipped } = await resolveDenyMasks({
      entries: input.entries,
      wslPath: input.wslPath,
      distro: input.distro,
      run: input.run,
      signal: input.signal,
    }));
  } catch (error) {
    return { refuse: "unresolved", detail: failureDetail(error) };
  }
  if (skipped.length > 0) input.onSkipped?.(skipped);
  // Every entry was skipped — none of them is a directory or a file right
  // now — so there is no path to judge the targets against.
  if (masks.dirs.length === 0 && masks.files.length === 0) return untouched();
  const physical: string[] = [];
  try {
    for (const target of targets) {
      const lexical = targetPath(target, input.cwd);
      physical.push(
        lexical === cwd && physicalCwd !== undefined
          ? physicalCwd
          : normalizeLinuxPath(await input.resolvePath(lexical, input.signal)),
      );
    }
  } catch (error) {
    return { refuse: "unresolved", detail: failureDetail(error) };
  }
  const decision = searchDenyDecision({ targets, physical, cwd, masks, physicalCwd });
  if (decision.kind === "refuse") return { refuse: decision.reason, path: decision.path };
  if (decision.kind === "allow") return untouched();
  return { argv: [input.argv[0] ?? SEARCH_PROGRAM, ...withSearchGlobs(toolArgv, decision.globs)] };
}
