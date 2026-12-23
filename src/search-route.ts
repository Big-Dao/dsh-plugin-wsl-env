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

import { isDeniedReadPath } from "./deny-reads.js";
import type { DenyMasks } from "./deny-reads.js";
import { isPosixAbsolute, linuxPathContains, normalizeLinuxPath, uncToPosix } from "./paths.js";

/** The one program this rewrite passes through to the distro. */
const SEARCH_PROGRAM = "rg";

/**
 * Whether a spawn's program is the ripgrep binary.
 *
 * A bare `argv[0]` is judged by its own name, so the packaged binary's
 * absolute path and any other spelling of `rg` match alike.
 *
 * @param program - the spawn's `argv[0]`.
 * @returns true when the spawn is a ripgrep launch.
 */
export function isSearchProgram(program: unknown): boolean {
  if (typeof program !== "string" || program.length === 0) return false;
  const base = program.slice(Math.max(program.lastIndexOf("/"), program.lastIndexOf("\\")) + 1);
  return base.toLowerCase().replace(/\.exe$/u, "") === SEARCH_PROGRAM;
}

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
export function searchSpawnRewrite({ argv, cwd, wslPath }: { argv: readonly string[], cwd: string, wslPath: string }): { distro: string, linuxCwd: string, rgArgv: string[], wslArgv: string[] } | undefined {
  if (!Array.isArray(argv) || !isSearchProgram(argv[0])) return undefined;
  const named = uncToPosix(cwd);
  if (named === undefined) return undefined;
  const linuxCwd = named.linuxPath.length > 0 ? named.linuxPath : "/";
  // No bare `--` means the tool named no search path; without one, distro-side
  // rg reads the relay fifo on stdin (rg's readable-stdin heuristic) instead of
  // walking the directory. `.` is the working directory — the same directory
  // the packaged binary walked when the host spawned it directly.
  const forwarded = argv.slice(1);
  // The terminator is the one the option grammar leaves: a `--` that is an
  // option's VALUE (`rg -e -- pattern`) is consumed by that option, not a
  // separator, and the tool then named no path.
  const tool = inspectSearchArgv(forwarded).separator >= 0 ? forwarded : [...forwarded, "--", "."];
  const rgArgv = searchArgv(tool);
  return {
    distro: named.distro,
    linuxCwd,
    rgArgv,
    wslArgv: [wslPath, "-d", named.distro, "--cd", linuxCwd, "--exec", ...rgArgv],
  };
}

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
export function searchArgv(toolArgv: readonly string[]): string[] {
  return [SEARCH_PROGRAM, "--no-config", ...toolArgv];
}

/** What one search settles on once its targets are weighed against the denyReads list. */
export type SearchDenyDecision =
  | { kind: "allow" }
  | { kind: "refuse", reason: "denied" | "spelling", path: string }
  | { kind: "exclude", globs: string[] };

/** Short rg flags that consume the next argv word when given alone. */
const RG_SHORT_VALUE_FLAGS = new Set(["A", "B", "C", "E", "M", "T", "d", "e", "f", "g", "j", "m", "r", "t"]);

/** Long rg options that consume the next argv word when given without `=`. */
const RG_LONG_VALUE_FLAGS = new Set([
  "--after-context", "--before-context", "--color", "--colors", "--context",
  "--context-separator", "--dfa-size-limit", "--encoding", "--engine",
  "--field-context-separator", "--field-match-separator", "--file", "--generate",
  "--glob", "--hostname-bin", "--hyperlink-format", "--iglob", "--ignore-file",
  "--max-columns", "--max-count", "--max-depth", "--max-filesize",
  "--path-separator", "--pre", "--pre-glob", "--regex-size-limit", "--regexp",
  "--replace", "--sort", "--sortr", "--threads", "--type", "--type-add",
  "--type-clear", "--type-not",
]);

/**
 * Long options that widen traversal, read arbitrary files from disk, or run
 * a program: `--pre`/`--hostname-bin` execute their value (unsandboxed — the
 * routed rg runs on the plain resident), `--config-path` reads a file that
 * may configure any of these. (ripgrep 15 takes no `--config-path`; its
 * config file is the one `RIPGREP_CONFIG_PATH` names, which every routed
 * argv forgoes with `--no-config` — see {@link searchArgv}. The name stays
 * so an older or wrapped rg that does take it is still refused.)
 */
const RG_UNSAFE_LONG_FLAGS = new Set(["--follow", "--file", "--ignore-file", "--pre", "--hostname-bin", "--config-path"]);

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
export function inspectSearchArgv(toolArgv: readonly string[]): SearchArgvInspection {
  let separator = -1;
  let hasIglob = false;
  let unsafe: string | undefined;
  const noteUnsafe = (token: string): void => {
    if (unsafe === undefined) unsafe = token;
  };
  for (let index = 0; index < toolArgv.length; index += 1) {
    const token = toolArgv[index];
    if (token === undefined) continue;
    if (token === "--") {
      separator = index;
      break;
    }
    if (token.startsWith("--")) {
      const eq = token.indexOf("=");
      const name = eq < 0 ? token : token.slice(0, eq);
      if (name === "--iglob") hasIglob = true;
      if (RG_UNSAFE_LONG_FLAGS.has(name)) noteUnsafe(token);
      if (eq < 0 && RG_LONG_VALUE_FLAGS.has(name)) index += 1;
      continue;
    }
    if (token.startsWith("-") && token.length > 1) {
      let consumesNext = false;
      for (let pos = 1; pos < token.length; pos += 1) {
        const flag = token[pos];
        if (flag === undefined) break;
        if (flag === "L" || flag === "f") noteUnsafe(token);
        if (RG_SHORT_VALUE_FLAGS.has(flag)) {
          if (pos === token.length - 1) consumesNext = true;
          break;
        }
      }
      if (consumesNext) index += 1;
      continue;
    }
    noteUnsafe(token);
  }
  return { separator, hasIglob, ...(unsafe === undefined ? {} : { unsafe }) };
}

/**
 * The search targets of one rg argument vector (the program left off): the
 * segments after the real `--` terminator. The tool spells an explicit path
 * with a bare `--`, so an empty result means it named none and rg walks its
 * working directory.
 *
 * @param toolArgv - rg's arguments, without the program.
 * @returns the paths after `--`, in order.
 */
export function searchTargets(toolArgv: readonly string[]): string[] {
  const { separator } = inspectSearchArgv(toolArgv);
  return separator < 0 ? [] : toolArgv.slice(separator + 1);
}

/**
 * Whether a path's segments include one rg would echo into the names it gives
 * the files it walks: an empty one (`src//x`), `.` (`src/./x`) or `..`
 * (`src/../src/x`). An exclude is matched by its own letters, so no such name
 * can be covered. The caller strips the spelling's legitimate edges first.
 *
 * @param body - the spelling without its edges.
 * @returns true when a segment is empty, `.` or `..`.
 */
function hasStraySegment(body: string): boolean {
  return body.split("/").some((segment) => segment === "" || segment === "." || segment === "..");
}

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
export function searchTargetSpelling(target: string, cwd: string): SearchSpelling {
  if (!isPosixAbsolute(target)) {
    if (target === "." || target === "./") return "relative";
    const body = target.replace(/^\.\//u, "").replace(/\/$/u, "");
    return body.length > 0 && !hasStraySegment(body) ? "relative" : "stray";
  }
  const directory = normalizeLinuxPath(cwd);
  if (target === "/") return directory === "/" ? "absolute" : "stray";
  if (!linuxPathContains(target, directory)) return "stray";
  return hasStraySegment(target.slice(1)) ? "stray" : "absolute";
}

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
export function searchSpellingRefusal(targets: readonly string[], cwd: string, physicalCwd: string | undefined): string | undefined {
  const directory = normalizeLinuxPath(cwd);
  const absoluteStands = physicalCwd !== undefined && normalizeLinuxPath(physicalCwd) === directory;
  for (const target of targets) {
    const spelling = searchTargetSpelling(target, directory);
    if (spelling === "stray" || (spelling === "absolute" && !absoluteStands)) return target;
  }
  return undefined;
}

/**
 * Escape the characters a glob reads as syntax, so a denied path is matched by
 * the letters it is made of: unescaped, `d[1]/**` is a character class that
 * matches `d1/` and leaves `d[1]` itself searched. `/` stays the separator.
 *
 * @param path - the path relative to the working directory.
 * @returns the path with `\`, `*`, `?`, `[`, `]`, `{` and `}` escaped.
 */
function escapeGlob(path: string): string {
  return path.replace(/[\\*?\[\]{}]/gu, (char) => `\\${char}`);
}

/**
 * The anchored glob that excludes one denied path from one target's walk. The
 * caller has established that the path lies strictly below the target and
 * that the target's spelling is one an exclude can be matched against.
 *
 * The glob is written where rg will look for it: the denied path is first
 * mapped back onto the target's own spelling — rg walks a symlink given on
 * the command line under the name it was given, not under the path it
 * resolves to — and then spelled relative to the working directory.
 *
 * @param denied - the denied path, normalized.
 * @param target - the target as rg was given it.
 * @param base - the target's physical path, normalized.
 * @param cwd - the working directory, normalized.
 * @returns the glob that excludes the path itself; a directory exclusion
 *   appends `**`.
 */
function searchExclusion(denied: string, target: string, base: string, cwd: string): string {
  // The caller has ruled out a target that is itself denied, so the denied
  // path always lies strictly below the base. When `base === "/"` the root
  // itself is the leading slash, so `denied` already carries it.
  const suffix = base === "/" ? denied : denied.slice(base.length);
  const walked = normalizeLinuxPath(isPosixAbsolute(target) ? `${target}${suffix}` : `${cwd}/${target}${suffix}`);
  // Inside the working directory rg names the file by this relative path,
  // whichever plain spelling named the target.
  return `!/${escapeGlob(walked.slice(cwd.length).replace(/^\//u, ""))}`;
}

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
export function searchDenyDecision({ targets, physical, cwd, masks, physicalCwd }: {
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
}): SearchDenyDecision {
  const directory = normalizeLinuxPath(cwd);
  const stray = searchSpellingRefusal(targets, directory, physicalCwd);
  if (stray !== undefined) return { kind: "refuse", reason: "spelling", path: stray };
  for (const [index, path] of physical.entries()) {
    if (isDeniedReadPath(path, masks)) return { kind: "refuse", reason: "denied", path: targets[index] ?? path };
  }
  const excludesFor = (denied: readonly string[], suffix: string): string[] => {
    const globs = new Set<string>();
    for (const path of denied) {
      const normalized = normalizeLinuxPath(path);
      for (const [index, target] of targets.entries()) {
        const base = physical[index];
        if (base === undefined) continue;
        const root = normalizeLinuxPath(base);
        if (linuxPathContains(normalized, root)) globs.add(`${searchExclusion(normalized, target, root, directory)}${suffix}`);
      }
    }
    return [...globs].sort((left, right) => left.localeCompare(right));
  };
  const globs = [...excludesFor(masks.dirs, "/**"), ...excludesFor(masks.files, "")];
  return globs.length === 0 ? { kind: "allow" } : { kind: "exclude", globs };
}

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
export function withSearchGlobs(toolArgv: readonly string[], globs: readonly string[]): string[] {
  const { separator, hasIglob } = inspectSearchArgv(toolArgv);
  // In ripgrep's OverrideBuilder, `--iglob` outranks `--glob` regardless of
  // command-line order; emit `--iglob=` excludes whenever `--iglob` is present.
  const option = hasIglob ? "--iglob" : "--glob";
  const flags = globs.map((glob) => `${option}=${glob}`);
  return separator < 0 ? [...toolArgv, ...flags] : [...toolArgv.slice(0, separator), ...flags, ...toolArgv.slice(separator)];
}
