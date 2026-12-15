/**
 * Recognize one line of `denyReads` probe output. Shared by the runtime
 * resolver and the standalone doctor so both accept the same fact tags.
 *
 * This is a TypeScript source built to `lib/deny-reads-fact.js`; edit THIS
 * file and run `pnpm run build` — the artifact under `lib/` is generated, and
 * `pnpm test` fails when it drifts.
 *
 * @module dsh-plugin-wsl-env/deny-reads-fact
 */

/** One recognized probe fact: a tag followed by a non-empty value. */
export interface DenyReadsFact {
  /** The probe's tag, one of `d`, `f`, `m`, `o`, `h`, `c`, `u`, `n`. */
  tag: string;
  /** The physical path (`d`, `f`) or the entry's index (`m`, `o`, `h`, `c`, `u`, `n`). */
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
export function parseDenyReadsFactLine(raw: string): DenyReadsFact | undefined {
  const line = raw.trim();
  if (line.length === 0) return undefined;
  const space = line.indexOf(" ");
  if (space < 0) return undefined;
  const tag = line.slice(0, space);
  const value = line.slice(space + 1).trim();
  if (value.length === 0) return undefined;
  if (tag === "d" || tag === "f" || tag === "m" || tag === "o" || tag === "h" || tag === "c" || tag === "u" || tag === "n") return { tag, value };
  return undefined;
}
