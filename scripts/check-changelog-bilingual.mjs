/**
 * R12 — every release-note section is written Chinese first, then English.
 *
 * A section at or above BILINGUAL_SINCE (and `## [Unreleased]`) carries exactly
 * two H3 blocks, `### 中文` then `### English`, and nothing else. Each H4
 * subsection pairs through H4_ZH_TO_EN with the same order and the same number
 * of bullets at every indentation level; the intro's 升级说明 / Upgrade Notes
 * blockquote is on both sides or neither. Older sections stay as published, in
 * English. A section with no blocks and no text (the empty `## [Unreleased]`
 * left by a release) is allowed.
 *
 * Pure text in, messages out, so the rule is tested with fixtures and stays
 * platform-independent: lines split on CRLF or LF, versions compared with semver.
 */
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import semver from "semver";

export const BILINGUAL_SINCE = "0.48.0-alpha.2";
export const ZH_BLOCK = "### 中文";
export const EN_BLOCK = "### English";

/** Chinese H4 headings and the English heading each one pairs with. */
export const H4_ZH_TO_EN = {
  新增: "Added",
  变更: "Changed",
  修复: "Fixed",
  验证: "Verification",
  安全: "Security",
  废弃: "Deprecated",
  移除: "Removed",
};

/**
 * Split a changelog into `## [version]` sections with 1-based line numbers.
 * @param {string} text - the whole file.
 * @returns {{ version: string, line: number, lines: string[] }[]} the body lines after each heading.
 */
export function splitChangelogSections(text) {
  const lines = text.split(/\r?\n/u);
  /** @type {{ version: string, line: number }[]} */
  const headings = [];
  lines.forEach((line, index) => {
    const match = /^## \[([^\]]+)\]/u.exec(line);
    if (match) headings.push({ version: match[1] ?? "", line: index + 1 });
  });
  return headings.map((heading, index) => {
    /** @type {{ version: string, line: number } | undefined} */
    const next = headings[index + 1];
    const end = next?.line ?? lines.length + 1;
    return { version: heading.version, line: heading.line, lines: lines.slice(heading.line, end - 1) };
  });
}

/** @typedef {{ title: string, line: number, preamble: string[], subsections: Subsection[] }} Block */
/** @typedef {{ title: string, line: number, bullets: number }} Subsection */
/**
 * Parse a section body into its leading text and H3 blocks; each block into its
 * leading text and H4 subsections with a bullet count at every indentation level.
 * @param {string[]} lines - the section's body lines.
 * @param {number} offset - the 1-based line number of the section heading.
 * @returns {{ preamble: string[], blocks: Block[] }}
 */
function parseBlocks(lines, offset) {
  /** @type {string[]} */
  const preamble = [];
  /** @type {Block[]} */
  const blocks = [];
  /** @type {Block | null} */
  let block = null;
  /** @type {Subsection | null} */
  let subsection = null;
  lines.forEach((line, index) => {
    const at = offset + index + 1;
    const h3 = /^### (.+?)\s*$/u.exec(line);
    const h4 = /^#### (.+?)\s*$/u.exec(line);
    if (h3) {
      block = { title: h3[1] ?? "", line: at, preamble: [], subsections: [] };
      blocks.push(block);
      subsection = null;
      return;
    }
    if (!block) {
      if (line.trim()) preamble.push(line);
      return;
    }
    if (h4) {
      const next = { title: h4[1] ?? "", line: at, bullets: 0 };
      subsection = next;
      block.subsections.push(next);
      return;
    }
    if (subsection && /^\s*- /u.test(line)) subsection.bullets += 1;
    else if (!subsection && line.trim()) block.preamble.push(line);
  });
  return { preamble, blocks };
}

/**
 * Audit a changelog text. Every section at or above `since`, plus Unreleased,
 * must be a `### 中文` block followed by an `### English` block.
 * @param {string} text - the whole CHANGELOG.md.
 * @param {string} [since] - the first bilingual version.
 * @returns {string[]} drift messages with 1-based line numbers; empty when clean.
 */
export function auditChangelogBilingual(text, since = BILINGUAL_SINCE) {
  /** @type {string[]} */
  const drifts = [];
  for (const section of splitChangelogSections(text)) {
    const parsed = semver.valid(section.version);
    const inScope =
      section.version === "Unreleased" || (parsed !== null && semver.gte(parsed, since));
    if (!inScope) continue;
    const tag = `CHANGELOG.md:${section.line}: [${section.version}]`;
    const { preamble, blocks } = parseBlocks(section.lines, section.line);
    if (blocks.length === 0 && preamble.length === 0) continue; // an empty section is allowed
    if (preamble.length > 0) {
      drifts.push(`${tag} text outside the two blocks (line ${section.line + 1}): move it under ${ZH_BLOCK} or ${EN_BLOCK}`);
    }
    const found = blocks.map((b) => `### ${b.title}`).join(", ") || "nothing";
    if (blocks.length !== 2 || blocks[0]?.title !== "中文" || blocks[1]?.title !== "English") {
      drifts.push(`${tag} must carry exactly two blocks, ${ZH_BLOCK} then ${EN_BLOCK}; found ${found}`);
      continue;
    }
    const [zh, en] = /** @type {[Block, Block]} */ (blocks);
    const zhText = section.lines
      .slice(zh.line - section.line, en.line - section.line)
      .filter((line) => !/^#/u.test(line)) // headings are Chinese by construction
      .join("\n");
    if (!/[\u4e00-\u9fff]/u.test(zhText)) drifts.push(`${tag} ${ZH_BLOCK} carries no Chinese text`);
    /** @type {(lines: string[], re: RegExp) => boolean} */
    const notes = (lines, re) => lines.some((line) => re.test(line));
    if (notes(zh.preamble, /升级说明/u) !== notes(en.preamble, /Upgrade Notes/u)) {
      drifts.push(`${tag} the 升级说明 / Upgrade Notes blockquote is on one side only`);
    }
    if (zh.subsections.length !== en.subsections.length) {
      drifts.push(`${tag} ${ZH_BLOCK} has ${zh.subsections.length} subsections but ${EN_BLOCK} has ${en.subsections.length}`);
      continue;
    }
    zh.subsections.forEach((sub, index) => {
      const other = /** @type {Subsection} */ (en.subsections[index]);
      const expected = /** @type {string | undefined} */ (/** @type {Record<string, string>} */ (H4_ZH_TO_EN)[sub.title]);
      if (expected === undefined) {
        drifts.push(`${tag}:${sub.line} \`#### ${sub.title}\` has no English counterpart (known: ${Object.keys(H4_ZH_TO_EN).join(" / ")})`);
      } else if (other.title !== expected) {
        drifts.push(`${tag}:${sub.line} \`#### ${sub.title}\` pairs with \`#### ${expected}\` but the English block has \`#### ${other.title}\` there`);
      }
      if (sub.bullets !== other.bullets) {
        drifts.push(`${tag}:${sub.line} \`${sub.title}\` lists ${sub.bullets} bullets but \`${other.title}\` lists ${other.bullets}`);
      }
    });
  }
  return drifts;
}

export function main() {
  const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
  const drifts = auditChangelogBilingual(readFileSync(join(ROOT, "CHANGELOG.md"), "utf8"));
  for (const drift of drifts) console.log(`DRIFT  R12  ${drift}`);
  console.log(`changelog bilingual: ${drifts.length} drift(s)`);
  process.exit(drifts.length === 0 ? 0 : 1);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) main();
