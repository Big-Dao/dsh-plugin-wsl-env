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
 *   3. {@link parseDenyReadsFacts} turns that output into masks plus the
 *      entries that could not be masked, keeping only the outermost entry of
 *      a nested or duplicated run (bubblewrap refuses nested masks).
 *   4. {@link resolveDenyMasks} runs the probe once per `(wslPath, distro,
 *      list)` and keeps the facts for a short TTL, so an entry that appears
 *      after the first probe is picked up when the facts expire. A probe
 *      failure is thrown, never read as "nothing to deny" — a configured deny
 *      list that silently disappears is worse than no boundary.
 *
 * This is a TypeScript source built to `lib/deny-reads.js`; edit THIS file
 * and run `pnpm run build` — the artifact under `lib/` is generated, and
 * `pnpm test` fails when it drifts.
 *
 * @module dsh-plugin-wsl-env/deny-reads
 */

import { isPosixAbsolute, linuxPathContains, normalizeLinuxPath } from "./paths.js";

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

/** What one probe round produced. */
export interface DenyResolved {
  /** The masks the bwrap profile binds. */
  masks: DenyMasks;
  /** The entries the probe skipped, in probe-output order. */
  skipped: DenySkipped[];
}

/** The masks an empty deny list resolves to; the object and both arrays are frozen. */
export const EMPTY_DENY_MASKS: DenyMasks = Object.freeze({
  dirs: Object.freeze([]),
  files: Object.freeze([]),
});

/** A configured denyReads entry that cannot be resolved; the caller surfaces entry and reason. */
export class DenyReadError extends Error {
  /** The entry as configured. */
  readonly entry: string;
  /** Why it was refused. */
  readonly reason: string;

  /**
   * @param entry - the entry as configured.
   * @param reason - the model-facing reason.
   */
  constructor(entry: string, reason: string) {
    super(`Invalid denyReads entry ${JSON.stringify(entry)}: ${reason}`);
    this.name = "DenyReadError";
    this.entry = entry;
    this.reason = reason;
  }
}

/** A probe failure; the caller fails the command closed instead of running un-denied. */
export class DenyReadsProbeError extends Error {
  /**
   * @param message - the model-facing reason.
   */
  constructor(message: string) {
    super(message);
    this.name = "DenyReadsProbeError";
  }
}

/**
 * The reason one configured entry is not a supported path spelling, or
 * undefined when it is acceptable. The one rule both the boot-time validator
 * and the resolver check against, so a list cannot pass one and fail the
 * other.
 *
 * @param value - the configured entry.
 * @returns the reason, or undefined for an acceptable entry.
 */
function invalidEntryReason(value: string): string | undefined {
  if (typeof value !== "string" || value.length === 0 || value.includes("\u0000")) return "must be a non-empty Linux path";
  if (value.includes("\n") || value.includes("\r")) return "must be a single path without line breaks";
  if (value === "~" || value.startsWith("~/")) return undefined;
  if (value.startsWith("~")) return "use ~/... or an absolute Linux path; ~user entries are not supported";
  if (!isPosixAbsolute(value)) return "must be an absolute Linux path or start with ~/";
  return undefined;
}

/**
 * Validate the shape of a row's `denyReads` before any distro is known.
 * Called from the providers' constructors so a typo fails at boot instead of
 * at the first command.
 *
 * @param values - the configured entries, if present.
 * @throws {Error} naming the first entry that is not a supported spelling.
 */
export function validateDenyReadsConfig(values: readonly string[] | undefined): void {
  for (const value of values ?? []) {
    const reason = invalidEntryReason(value);
    if (reason !== undefined) throw new Error(`denyReads: ${reason}, got ${JSON.stringify(value)}`);
  }
}

/**
 * The shell script the probe runs inside the distro. It prints one fact per
 * line per entry: `d <physical directory>`, `f <physical file>`, or — with
 * the entry's index instead of a path — `m` (missing), `o` (exists but is
 * neither directory nor file), `h` (`~` or `~/...` needed but `$HOME` is
 * empty: the entry is skipped, never expanded onto `/`). A symlink resolves
 * through `readlink -f`, so the reported path is the one a reader actually
 * reaches.
 *
 * @returns the `sh -c` body.
 */
export function denyReadsProbeScript(): string {
  return [
    "i=0",
    'for p in "$@"; do',
    '  case "$p" in "~"|"~/"*) [ -n "${HOME:-}" ] || p="" ;; esac',
    '  case "$p" in "~") p="${HOME:-}";; "~/"*) p="${HOME:-}/${p#\\~/}";; esac',
    "  if [ -z \"$p\" ]; then printf 'h %s\\n' \"$i\"",
    "  else",
    '    t=$(readlink -f -- "$p" 2>/dev/null) || t="$p"',
    "    if [ -d \"$t\" ]; then printf 'd %s\\n' \"$t\"",
    "    elif [ -f \"$t\" ]; then printf 'f %s\\n' \"$t\"",
    "    elif [ -e \"$t\" ]; then printf 'o %s\\n' \"$i\"",
    "    else printf 'm %s\\n' \"$i\"",
    "    fi",
    "  fi",
    "  i=$((i+1))",
    "done",
  ].join("\n");
}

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
export function denyReadsProbeArgv(wslPath: string, distro: string, entries: readonly string[]): string[] {
  return [wslPath, ...(distro.length > 0 ? ["-d", distro] : []), "--exec", "sh", "-c", denyReadsProbeScript(), "wsl-deny-reads", ...entries];
}

/** One fact the parser recognizes: a `d`/`f`/`m`/`o`/`h` tag followed by a value. */
interface FactLine {
  /** The probe's tag. */
  tag: string;
  /** The physical path (`d`, `f`) or the entry's index (`m`, `o`, `h`). */
  value: string;
}

/**
 * The probe fact on one output line, or undefined for a line the parser
 * ignores: blank, no tag-value separator, or a foreign tag — foreign text
 * stays ignored rather than becoming a fact.
 *
 * @param raw - one line of the probe's stdout.
 * @returns the tag and value, or undefined when the line is not a fact.
 */
function factLine(raw: string): FactLine | undefined {
  const line = raw.trim();
  if (line.length === 0) return undefined;
  const space = line.indexOf(" ");
  if (space < 0) return undefined;
  const tag = line.slice(0, space);
  const value = line.slice(space + 1).trim();
  if (value.length === 0) return undefined;
  if (tag === "d" || tag === "f" || tag === "m" || tag === "o" || tag === "h") return { tag, value };
  return undefined;
}

/**
 * Parse the probe's lines into masks and skipped entries, then keep only the
 * outermost mask of a nested or duplicated run: directories are sorted by
 * length ascending and an entry inside an already-kept directory is dropped,
 * and a file inside (or equal to) a kept directory is dropped with it —
 * bubblewrap refuses a mask nested inside another, and a nested mask adds no
 * hiding.
 *
 * @param text - the probe's stdout.
 * @param entries - the configured entries, which the per-index facts name.
 * @returns the masks and the skipped entries, in probe-output order.
 */
export function parseDenyReadsFacts(text: string, entries: readonly string[]): DenyResolved {
  const dirs: string[] = [];
  const files: string[] = [];
  const skipped: DenySkipped[] = [];
  for (const raw of text.split(/\r?\n/u)) {
    const fact = factLine(raw);
    if (fact === undefined) continue;
    if (fact.tag === "d") dirs.push(normalizeLinuxPath(fact.value));
    else if (fact.tag === "f") files.push(normalizeLinuxPath(fact.value));
    else {
      const index = Number(fact.value);
      const entry = Number.isInteger(index) ? entries[index] : undefined;
      if (entry !== undefined) {
        skipped.push({ entry, reason: fact.tag === "m" ? "missing" : fact.tag === "o" ? "type" : "home" });
      }
    }
  }
  const keptDirs: string[] = [];
  for (const dir of [...new Set(dirs)].sort((a, b) => a.length - b.length || a.localeCompare(b))) {
    if (keptDirs.some((kept) => linuxPathContains(dir, kept))) continue;
    keptDirs.push(dir);
  }
  const keptFiles = [...new Set(files)].filter((file) => !keptDirs.some((kept) => linuxPathContains(file, kept)));
  keptDirs.sort((a, b) => a.localeCompare(b));
  keptFiles.sort((a, b) => a.localeCompare(b));
  return { masks: { dirs: keptDirs, files: keptFiles }, skipped };
}

/**
 * Whether a Linux path is denied: under (or equal to) a denied directory, or
 * exactly a denied file. The input is normalized first, so a caller holding a
 * spelling with redundant separators or dot segments still matches.
 *
 * @param linuxPath - the path being read, in Linux form.
 * @param masks - the resolved masks.
 * @returns true when the path is hidden.
 */
export function isDeniedReadPath(linuxPath: string, masks: DenyMasks): boolean {
  const path = normalizeLinuxPath(linuxPath);
  return masks.dirs.some((dir) => linuxPathContains(path, normalizeLinuxPath(dir))) || masks.files.some((file) => path === normalizeLinuxPath(file));
}

/**
 * The first writable root that is equal to or inside a denied path — a root
 * the sandbox would bind writable over a hidden path, undoing the deny. There
 * is no such root when undefined.
 *
 * @param masks - the resolved masks.
 * @param roots - the effective writable roots, in their configured order.
 * @returns the conflicting root, or undefined.
 */
export function denyReadsConflict(masks: DenyMasks, roots: readonly string[]): string | undefined {
  for (const root of roots) {
    const path = normalizeLinuxPath(root);
    if (masks.dirs.some((dir) => linuxPathContains(path, normalizeLinuxPath(dir))) || masks.files.some((file) => path === normalizeLinuxPath(file))) return root;
  }
  return undefined;
}

/**
 * How long resolved facts stay fresh. An entry the model creates after the
 * first confined command (`~/.aws/credentials`, a mounted secret) is masked
 * only when the facts expire; the TTL bounds that window while still keeping
 * a burst of commands to one probe.
 */
export const DENY_FACTS_TTL_MS = 60_000;

/** The successful facts, keyed by the exact transport + distro + list; a failure is not remembered. */
const factsCache = new Map<string, { at: number, pending: Promise<DenyResolved> }>();

/** Test hook: forget the remembered facts. */
export function resetDenyReadsCache(): void {
  factsCache.clear();
}

/**
 * Resolve the denyReads entries into the physical masks for one distro,
 * running the in-distro probe once per `(wslPath, distro, list)` and
 * re-running it after {@link DENY_FACTS_TTL_MS} so an entry that appears
 * later is masked too.
 *
 * @param options - the configured entries, transport, distro and host runner.
 * @returns the masks and the skipped entries.
 * @throws {DenyReadError} naming the first entry that is not a supported spelling.
 * @throws {DenyReadsProbeError} when the probe cannot answer or reports fewer
 *   entries than the list names.
 */
export async function resolveDenyMasks(options: {
  entries: readonly string[];
  wslPath: string;
  distro: string;
  run: (argv: string[]) => Promise<string>;
  signal?: AbortSignal | undefined;
}): Promise<DenyResolved> {
  if (options.entries.length === 0) return { masks: EMPTY_DENY_MASKS, skipped: [] };
  for (const entry of options.entries) {
    const reason = invalidEntryReason(entry);
    if (reason !== undefined) throw new DenyReadError(entry, reason);
  }
  options.signal?.throwIfAborted();
  const key = `${options.wslPath}\u0000${options.distro}\u0000${options.entries.join("\u0000")}`;
  const now = Date.now();
  const cached = factsCache.get(key);
  let pending: Promise<DenyResolved>;
  if (cached === undefined || now - cached.at >= DENY_FACTS_TTL_MS) {
    pending = options.run(denyReadsProbeArgv(options.wslPath, options.distro, options.entries)).then((text) => {
      // The script prints exactly one fact line per entry, so a count that
      // falls short means truncated or foreign output that would silently
      // shrink the deny list. Failing closed keeps such an output out of the
      // cache: every caller sharing this key runs un-denied for a whole TTL
      // otherwise, and the loss would carry no signal at all.
      const recognized = text.split(/\r?\n/u).filter((raw) => factLine(raw) !== undefined).length;
      if (recognized !== options.entries.length) {
        throw new Error(`the probe reported ${recognized} of ${options.entries.length} entries`);
      }
      return parseDenyReadsFacts(text, options.entries);
    });
    const record = { at: now, pending };
    factsCache.set(key, record);
    pending.catch(() => {
      if (factsCache.get(key) === record) factsCache.delete(key);
    });
  } else {
    pending = cached.pending;
  }
  let resolved: DenyResolved;
  try {
    resolved = await pending;
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    throw new DenyReadsProbeError(`denyReads: could not read the distro's path facts (${reason}); fix the distro access or clear denyReads to accept the partial boundary`);
  }
  options.signal?.throwIfAborted();
  return resolved;
}
