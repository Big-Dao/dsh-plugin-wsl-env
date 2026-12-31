/**
 * Gate test for `scripts/check-doc-consistency.mjs`, including Rule R11
 * (Schemastery Config key coverage across CONFIGURATION docs).
 *
 *   node --test test/doc-consistency.test.mjs
 */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import test from "node:test";
import { auditChangelogBilingual, BILINGUAL_SINCE } from "../scripts/check-changelog-bilingual.mjs";

test("check-doc-consistency passes with zero drift and audits shipped Config schemas (R11)", () => {
  const output = execFileSync(process.execPath, ["scripts/check-doc-consistency.mjs"], {
    encoding: "utf8",
  });
  const match = /doc consistency: \d+ files, \d+ pairs, (\d+) schema keys, 0 drift\(s\)/u.exec(output);
  assert.ok(match, `unexpected output:\n${output}`);
  const keyCount = Number(match[1]);
  assert.ok(keyCount >= 50, `expected >= 50 extracted Config keys for R11, got ${keyCount}`);
});

const VALID = [
  "## [Unreleased]",
  "",
  "### 中文",
  "",
  "简介。",
  "",
  "> **升级说明：** 甲。",
  "",
  "#### 新增",
  "",
  "- 甲",
  "- 乙",
  "  续行不算 bullet",
  "  - 嵌套 bullet 同样计数",
  "",
  "### English",
  "",
  "Intro.",
  "",
  "> **Upgrade Notes:** a.",
  "",
  "#### Added",
  "",
  "- a",
  "- b",
  "  continuation",
  "  - nested bullet counts too",
  "",
  "## [0.47.0] - 2026-12-29",
  "",
  "### Added",
  "",
  "- older sections stay English only",
].join("\n");

test("R12 accepts a Chinese-then-English section and ignores older ones", () => {
  assert.deepEqual(auditChangelogBilingual(VALID), []);
  assert.deepEqual(auditChangelogBilingual(VALID.replace(/\n/gu, "\r\n")), [], "CRLF input is not drift");
});

test("R12 reports each way a section can disagree", () => {
  /** @type {[string, string, RegExp][]} */
  const cases = [
    ["missing English block", VALID.replace("### English", "### 英文"), /must carry exactly two blocks/u],
    ["reversed order", VALID.replace("### 中文", "### English").replace("### English\n\nIntro.", "### 中文\n\nIntro."), /must carry exactly two blocks/u],
    ["bullet mismatch", VALID.replace("- a\n", ""), /`新增` lists 3 bullets but `Added` lists 2/u],
    ["nested bullet mismatch", VALID.replace("  - nested bullet counts too\n", ""), /`新增` lists 3 bullets but `Added` lists 2/u],
    ["unmapped heading", VALID.replace("#### 新增", "#### 其他").replace("#### Added", "#### Fixed"), /`#### 其他` has no English counterpart/u],
    ["no Chinese text", VALID.replace("简介。", "Intro only.").replace("> **升级说明：** 甲。", "> **Note:** zh.").replace("- 甲", "- one").replace("- 乙", "- two").replace("续行不算 bullet", "continuation").replace("嵌套 bullet 同样计数", "nested bullet counts too").replace("> **Upgrade Notes:** a.", "> **Note:** en."), /carries no Chinese text/u],
    ["upgrade notes only on one side", VALID.replace("> **升级说明：** 甲。\n\n", ""), /升级说明.*Upgrade Notes/u],
  ];
  for (const [name, text, expected] of cases) {
    const drifts = auditChangelogBilingual(text);
    assert.equal(drifts.length, 1, `${name}: ${drifts.join(" | ")}`);
    const [first] = drifts;
    assert.ok(first !== undefined, name);
    assert.match(first, expected, name);
  }
});

test("R12 threshold is semver-ordered", () => {
  const text = "## [0.48.0-alpha.1]\n\n### Added\n\n- x\n\n## [0.48.0]\n\n### Added\n\n- y\n";
  const drifts = auditChangelogBilingual(text);
  assert.equal(drifts.length, 1, "alpha.1 predates the cutover; 0.48.0 does not");
  const [first] = drifts;
  assert.ok(first !== undefined, "alpha.1 predates the cutover; 0.48.0 does not");
  assert.match(first, /\[0\.48\.0\]/u);
  assert.equal(BILINGUAL_SINCE, "0.48.0-alpha.2");
});

test("R12 allows an empty Unreleased section and honours the since threshold", () => {
  const emptyUnreleased = "## [Unreleased]\n\n## [0.48.0] - 2027-01-01\n\n### 中文\n\n简介。\n\n### English\n\nIntro.\n";
  assert.deepEqual(auditChangelogBilingual(emptyUnreleased), [], "an empty [Unreleased] is not drift");
  const older = "## [0.47.0] - 2026-12-29\n\n### Added\n\n- English only\n";
  assert.equal(auditChangelogBilingual(older).length, 0, "0.47.0 predates the default cutover");
  assert.equal(auditChangelogBilingual(older, "0.47.0").length, 1, "since=0.47.0 pulls the section into scope");
});
