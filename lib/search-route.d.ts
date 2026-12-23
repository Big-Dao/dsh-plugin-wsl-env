/**
 * Which execution world a file-search spawn belongs to, and the `wsl.exe`
 * argv it becomes there.
 *
 * `dsh-tool-fs-search` spawns the packaged ripgrep binary through
 * `ctx.subprocess` with the session workspace as the working directory. Left
 * alone, that spawn runs the Windows binary over the distro's 9p share — the
 * one model-facing I/O path that still crossed the share, and in the slow
 * direction: measured at ~17 ms per file of metadata round trips where the
 * distro's own ext4 answers in microseconds. The interception point is the
 * subprocess provider's `spawn`, and the decision lives here — pure,
 * peer-free, and unit-testable, mirroring `terminal-route.js`.
 *
 * The rewrite is deliberately narrow. A spawn is intercepted only when the
 * working directory NAMES the distro outright — a `\\wsl.localhost\<distro>`
 * UNC — because that is the form a distro session's search carries and the
 * only one that resolves without an async distro query: `spawn` hands back
 * its handle synchronously, so the override must stay synchronous. A Windows
 * drive directory keeps the host binary, which is native there and touches
 * no share; anything else passes through untouched, exactly as before.
 *
 * The rewritten argv forwards every rg argument verbatim, so the tool reads
 * the output format and exit codes of the distro's own rg. One addition is
 * made: when the tool named no search path — its pattern rides `--regexp=`,
 * and a bare `--` separator is exactly how it spells an explicit path — the
 * rewrite appends `-- .`. Reason: `wsl.exe --exec` hands the distro-side rg a
 * relay FIFO for stdin, and rg's readable-stdin heuristic then searches stdin
 * (instantly empty) instead of walking the working directory; the packaged
 * binary under the old path saw a non-readable NUL stdin and walked it. An
 * explicit path makes the search deterministic on either transport.
 *
 * The distro-side binary must therefore exist — `scripts/bootstrap.sh` reports
 * it — and a distro without one surfaces rg's own "command not found" instead
 * of a silent fall-back to the share.
 *
 * The same module holds the denyReads decision a routed search settles before
 * rg starts (`lib/search-deny.js` runs it): {@link searchTargets} reads the
 * targets off the tool's fixed argument shape, {@link searchDenyDecision}
 * weighs them against the operator's list, and {@link withSearchGlobs} spells
 * the result as arguments. Measured facts of ripgrep 15.1.0 shape them. A
 * `--glob` that matches later wins, so an exclude must come after the tool's
 * own `--glob=` and — being an option — before the `--` that starts the paths.
 * A glob is matched against the path relative to rg's own — physical — working
 * directory and reads `*`, `?`, `[` and `{` as syntax, so a leading `/`
 * anchors an exclude at the top level (`!/creds` spares `sub/creds` where
 * `!creds` would not) and a denied path's own characters are escaped. A
 * symlink named on the command line is followed and walked under its given
 * name, so a target is judged by its physical path but excluded under the name
 * rg walks it by. And rg names what it walks by the target's own spelling, so
 * an exclude relates only to a spelling it can be matched against: a target
 * spelled outside the working directory or with a segment rg echoes back
 * (`..`, a doubled slash, a `./`) is refused whatever the directory is, and an
 * absolute spelling is refused when the working directory is reached through a
 * symlink ({@link searchSpellingRefusal} decides) — never searched unchecked.
 *
 * This is a TypeScript source built to `lib/search-route.js`; edit THIS file
 * and run `pnpm run build` — the artifact under `lib/` is generated, and
 * `pnpm test` fails when it drifts.
 *
 * @module dsh-plugin-wsl-env/search-route
 */
import type { DenyMasks } from "./deny-reads.js";
/**
 * Whether a spawn's program is the ripgrep binary.
 *
 * A bare `argv[0]` is judged by its own name, so the packaged binary's
 * absolute path and any other spelling of `rg` match alike.
 *
 * @param program - the spawn's `argv[0]`.
 * @returns true when the spawn is a ripgrep launch.
 */
export declare function isSearchProgram(program: unknown): boolean;
/**
 * The distro-side rewrite of one search spawn, when it belongs in the distro.
 *
 * Two argv forms come back for one decision. `rgArgv` is the distro command
 * itself (`rg` and its arguments) — what the resident agent execs. `wslArgv`
 * is the same command wrapped for a one-shot `wsl.exe --exec` launch — the
 * fallback transport for when the agent is out. The working directory becomes
 * the `--cd` the distro starts in; `wsl.exe` itself must start in a Windows
 * directory, so the caller supplies its own host cwd when applying `wslArgv`.
 *
 * @param object - the spawn's inputs.
 * @returns the rewrite, or undefined when the spawn is not a distro search and
 *   must run exactly as the shipped implementation would run it.
 */
export declare function searchSpawnRewrite({ argv, cwd, wslPath }: {
    argv: readonly string[];
    cwd: string;
    wslPath: string;
}): {
    distro: string;
    linuxCwd: string;
    rgArgv: string[];
    wslArgv: string[];
} | undefined;
/**
 * The distro-side argv of one search: `rg`, `--no-config`, then the tool's own
 * arguments.
 *
 * ripgrep 15 has no `--config-path` option; it reads the file named by
 * `RIPGREP_CONFIG_PATH` unless `--no-config` is on the command line. That
 * file may carry `--iglob` (which outranks the excludes the deny guard adds),
 * `--follow` or `--pre`, none of which {@link inspectSearchArgv} or the
 * guard ever sees — so every routed rg, on either transport, opts out.
 *
 * @param toolArgv - rg's arguments as the tool spelled them, `--` included.
 * @returns the argv the distro's rg runs with.
 */
export declare function searchArgv(toolArgv: readonly string[]): string[];
/** What one search settles on once its targets are weighed against the denyReads list. */
export type SearchDenyDecision = {
    kind: "allow";
} | {
    kind: "refuse";
    reason: "denied" | "spelling";
    path: string;
} | {
    kind: "exclude";
    globs: string[];
};
/** Summary of one rg argument vector (program omitted) up to its option terminator. */
export interface SearchArgvInspection {
    /** Index of the real `--` option terminator, or -1 when absent. */
    separator: number;
    /** Whether the argv carries `--iglob`, which outranks `--glob` in ripgrep. */
    hasIglob: boolean;
    /** First argument that would widen traversal or bypass the separator, if any. */
    unsafe?: string;
}
/**
 * Scan rg's options (program omitted) up to the real `--` terminator.
 *
 * Unlike a bare `indexOf("--")`, this tracks value-taking options so an option
 * value equal to `"--"` (for example `-e --`) is not mistaken for the
 * terminator. It also notes `--iglob` (which overrides `--glob` regardless of
 * position in ripgrep) and flags options or pre-separator positionals that
 * would read outside the checked targets (`-L`/`--follow`, `-f`/`--file`,
 * `--ignore-file`, or a positional before `--`).
 *
 * @param toolArgv - rg's arguments, without the program.
 * @returns the separator position, `--iglob` presence, and any unsafe token.
 */
export declare function inspectSearchArgv(toolArgv: readonly string[]): SearchArgvInspection;
/**
 * The search targets of one rg argument vector (the program left off): the
 * segments after the real `--` terminator. The tool spells an explicit path
 * with a bare `--`, so an empty result means it named none and rg walks its
 * working directory.
 *
 * @param toolArgv - rg's arguments, without the program.
 * @returns the paths after `--`, in order.
 */
export declare function searchTargets(toolArgv: readonly string[]): string[];
/**
 * What the letters of one search target settle about its spelling, before
 * anything is asked of the distro: `"relative"` (a relative path inside the
 * working directory, without a stray segment), `"absolute"` (an absolute path
 * inside the working directory as spelled, without a stray segment), or
 * `"stray"` (no exclude can be written against it, whatever the working
 * directory resolves to).
 */
export type SearchSpelling = "relative" | "absolute" | "stray";
/**
 * Sort one search target's spelling by its letters alone.
 *
 * A relative spelling may carry one leading `./` and one trailing `/`; `.` and
 * `./` are the working directory itself. An absolute spelling must be the
 * working directory or lie below it, written without a trailing `/` — the
 * root's own slash is its only empty segment — and is not settled yet: see
 * {@link searchSpellingRefusal}.
 *
 * @param target - the target as rg was given it.
 * @param cwd - the directory the search runs from.
 * @returns how the spelling stands on its own.
 */
export declare function searchTargetSpelling(target: string, cwd: string): SearchSpelling;
/**
 * The first target whose spelling no exclude can be written against, or
 * undefined when every target may be searched.
 *
 * A stray spelling is refused outright. An absolute spelling is settled by
 * what the working directory resolves to: rg matches an exclude against paths
 * relative to its own — physical — working directory, and names an absolute
 * target's files by the spelling it was given. With `/home/u/proj` a symlink
 * to `/mnt/data/proj`, rg names the file `/home/u/proj/src/x` while it matches
 * against `/mnt/data/proj`, and an exclude never fires (measured on ripgrep
 * 15.1.0). So an absolute spelling stands only while the working directory is
 * its own physical path; until that is known it is refused too — the rule
 * fails closed. A relative spelling never depends on it.
 *
 * @param targets - the targets as rg was given them.
 * @param cwd - the directory the search runs from.
 * @param physicalCwd - the path the working directory resolves to inside the
 *   distro, or undefined while that has not been resolved.
 * @returns the target to refuse, or undefined.
 */
export declare function searchSpellingRefusal(targets: readonly string[], cwd: string, physicalCwd: string | undefined): string | undefined;
/**
 * Weigh one search's targets against the resolved denyReads masks.
 *
 * A target whose spelling no exclude can be written against refuses the
 * search first — no probe has run yet at that point in the caller. Then a
 * target whose physical path is itself hidden refuses the whole search. Both
 * are named by the spelling the model gave. Otherwise every denied directory
 * or file that lies inside a target becomes one exclude: a directory as
 * `!/<path>/**`, a file as `!/<path>`, directories first, each group sorted
 * and deduplicated. A search that touches nothing listed is allowed as it
 * stands.
 *
 * @param object - the targets as rg was given them, their physical paths in
 *   the same order, the working directory and what it resolves to, and the
 *   resolved masks.
 * @returns the decision.
 */
export declare function searchDenyDecision({ targets, physical, cwd, masks, physicalCwd }: {
    /** The search targets as rg was given them; `["."]` stands for the default. */
    targets: readonly string[];
    /** The physical path of each target, one per target. */
    physical: readonly string[];
    /** The directory the search runs from. */
    cwd: string;
    /**
     * The path the working directory resolves to inside the distro. An absolute
     * target is accepted only when this is the working directory's own path, and
     * is refused while it is not known; see {@link searchSpellingRefusal}.
     */
    physicalCwd?: string;
    /** The resolved denyReads masks. */
    masks: DenyMasks;
}): SearchDenyDecision;
/**
 * Spell the excludes as rg arguments: one `--glob=` per glob, inserted after
 * every argument the tool passed — its own `--glob=` includes included, which
 * a later rule overrides — and before the `--` that starts the paths, where
 * rg would read them as paths to search instead.
 *
 * @param toolArgv - rg's arguments, without the program.
 * @param globs - the excludes to add.
 * @returns the arguments with the excludes in place.
 */
export declare function withSearchGlobs(toolArgv: readonly string[], globs: readonly string[]): string[];
