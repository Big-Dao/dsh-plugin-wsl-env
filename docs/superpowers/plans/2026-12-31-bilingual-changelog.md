# CHANGELOG 中英双语 实施计划

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 让 `CHANGELOG.md` 的 `[Unreleased]` 与 `[0.48.0-alpha.2]` 先中文后英文，并以 `lint:docs` R12 保证之后的每个版本段沿用该格式。

**Architecture:** 语言块用 `### 中文` / `### English` 三级标题，分类降为四级；英文原文逐字保留。新模块 `scripts/check-changelog-bilingual.mjs` 导出纯函数 `auditChangelogBilingual(text, since)`，由 `scripts/check-doc-consistency.mjs` 导入并以 R12 上报。`changelog-section.mjs` 不改逻辑。

**Tech Stack:** Node ESM `.mjs`、`node:test`、`semver`（既有依赖）。

## Global Constraints

- 工具链：本机沙箱用 `export PATH="$HOME/.local/share/fnm/node-versions/v26.14.0/installation/bin:$HOME/.local/share/pnpm/bin:$PATH"`（node v26.14.0，满足 `engines.node` `^22.19.0 || >=24.0.0`）。该设置不进仓库。
- 提交标题为祈使句英文，不加 conventional-commit 前缀，不用 `fix:`（本计划没有 bug 修复）。
- 英文块必须是现有原文逐字保留，只改标题层级（`### Added` → `#### Added`）。
- 中文块为忠实全译：反引号标识符、配置键、路径、错误码、数字、PR 编号与英文侧一致；术语沿用：升级说明 / 新增 / 变更 / 修复 / 验证 / 执行宿主 / 预置 / 会话。
- 行尾一律 LF（`.gitattributes` 已强制）；解析按 `\r?\n` 切行。
- `0.48.0-alpha.1`、`0.47.0`、`0.46.0` 与 `docs/changelog/*.md` 不改。
- 分支 `bilingual-changelog`；不合并、不推送。

---

### Task 1: R12 纯函数模块与单元测试

**Files:**
- Create: `scripts/check-changelog-bilingual.mjs`
- Modify: `test/doc-consistency.test.mjs`
- Modify: `test/coverage-allowlist.json`（`excludedScripts` 加一项）
- Modify: `package.json`（`test:coverage` 的 `--test-coverage-exclude` 加一项）

**Interfaces:**
- Produces: `auditChangelogBilingual(text: string, since?: string): string[]` —— 返回 drift 消息（含 1 起始行号），空数组即合规；`BILINGUAL_SINCE = "0.48.0-alpha.2"`；`main()` 读 `CHANGELOG.md` 打印 `DRIFT  R12  …` 并以退出码 0/1 结束。

- [ ] **Step 1: 写失败测试**

在 `test/doc-consistency.test.mjs` 末尾追加（并在文件头 import 区加 `import { auditChangelogBilingual, BILINGUAL_SINCE } from "../scripts/check-changelog-bilingual.mjs";`）：

```js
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
  const cases = [
    ["missing English block", VALID.replace("### English", "### 英文"), /must carry exactly two blocks/u],
    ["reversed order", VALID.replace("### 中文", "### English").replace("### English\n\nIntro.", "### 中文\n\nIntro."), /must carry exactly two blocks/u],
    ["bullet mismatch", VALID.replace("- a\n", ""), /`新增` lists 2 top-level bullets but `Added` lists 1/u],
    ["unmapped heading", VALID.replace("#### 新增", "#### 其他").replace("#### Added", "#### Fixed"), /`#### 其他` has no English counterpart/u],
    ["no Chinese text", VALID.replace("简介。", "Intro only.").replace("> **升级说明：** 甲。", "> **Note:** zh.").replace("- 甲", "- one").replace("- 乙", "- two").replace("续行不算 bullet", "continuation").replace("> **Upgrade Notes:** a.", "> **Note:** en."), /carries no Chinese text/u],
    ["upgrade notes only on one side", VALID.replace("> **升级说明：** 甲。\n\n", ""), /升级说明.*Upgrade Notes/u],
  ];
  for (const [name, text, expected] of cases) {
    const drifts = auditChangelogBilingual(text);
    assert.equal(drifts.length, 1, `${name}: ${drifts.join(" | ")}`);
    assert.match(drifts[0], expected, name);
  }
});

test("R12 threshold is semver-ordered", () => {
  const text = "## [0.48.0-alpha.1]\n\n### Added\n\n- x\n\n## [0.48.0]\n\n### Added\n\n- y\n";
  const drifts = auditChangelogBilingual(text);
  assert.equal(drifts.length, 1, "alpha.1 predates the cutover; 0.48.0 does not");
  assert.match(drifts[0], /\[0\.48\.0\]/u);
  assert.equal(BILINGUAL_SINCE, "0.48.0-alpha.2");
});
```

注意「no Chinese text」用例：中文块里除标题行外的所有中文都换成英文，并把英文侧的 Upgrade Notes 同步改成 Note 以保持配对，这样只剩一条 drift。

- [ ] **Step 2: 运行确认失败**

Run: `node --test test/doc-consistency.test.mjs`
Expected: FAIL —— `Cannot find module .../scripts/check-changelog-bilingual.mjs`。

- [ ] **Step 3: 写模块**

```js
/**
 * R12 — every release-note section is written Chinese first, then English.
 *
 * A section at or above BILINGUAL_SINCE (and `## [Unreleased]`) carries exactly
 * two H3 blocks, `### 中文` then `### English`, and nothing else. Each H4
 * subsection pairs through H4_ZH_TO_EN with the same order and the same number
 * of top-level bullets; the intro's 升级说明 / Upgrade Notes blockquote is on
 * both sides or neither. Older sections stay as published, in English.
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
  const headings = [];
  lines.forEach((line, index) => {
    const match = /^## \[([^\]]+)\]/u.exec(line);
    if (match) headings.push({ version: match[1], line: index + 1 });
  });
  return headings.map((heading, index) => {
    const end = headings[index + 1]?.line ?? lines.length + 1;
    return { version: heading.version, line: heading.line, lines: lines.slice(heading.line, end - 1) };
  });
}

/**
 * Parse a section body into its leading text and H3 blocks; each block into its
 * leading text and H4 subsections with a top-level bullet count.
 * @param {string[]} lines - the section's body lines.
 * @param {number} offset - the 1-based line number of the section heading.
 */
function parseBlocks(lines, offset) {
  const preamble = [];
  const blocks = [];
  let block = null;
  let subsection = null;
  lines.forEach((line, index) => {
    const at = offset + index + 1;
    const h3 = /^### (.+?)\s*$/u.exec(line);
    const h4 = /^#### (.+?)\s*$/u.exec(line);
    if (h3) {
      block = { title: h3[1], line: at, preamble: [], subsections: [] };
      blocks.push(block);
      subsection = null;
      return;
    }
    if (!block) {
      if (line.trim()) preamble.push(line);
      return;
    }
    if (h4) {
      subsection = { title: h4[1], line: at, bullets: 0 };
      block.subsections.push(subsection);
      return;
    }
    if (subsection && /^- /u.test(line)) subsection.bullets += 1;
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
  const drifts = [];
  for (const section of splitChangelogSections(text)) {
    const parsed = semver.valid(section.version);
    const inScope =
      section.version === "Unreleased" || (parsed !== null && semver.gte(parsed, since));
    if (!inScope) continue;
    const tag = `CHANGELOG.md:${section.line}: [${section.version}]`;
    const { preamble, blocks } = parseBlocks(section.lines, section.line);
    if (preamble.length > 0) {
      drifts.push(`${tag} text outside the two blocks (line ${section.line + 1}): move it under ${ZH_BLOCK} or ${EN_BLOCK}`);
    }
    const found = blocks.map((b) => `### ${b.title}`).join(", ") || "nothing";
    if (blocks.length !== 2 || blocks[0].title !== "中文" || blocks[1].title !== "English") {
      drifts.push(`${tag} must carry exactly two blocks, ${ZH_BLOCK} then ${EN_BLOCK}; found ${found}`);
      continue;
    }
    const [zh, en] = blocks;
    const zhText = section.lines
      .slice(zh.line - section.line, en.line - section.line)
      .filter((line) => !/^#/u.test(line)) // headings are Chinese by construction
      .join("\n");
    if (!/[\u4e00-\u9fff]/u.test(zhText)) drifts.push(`${tag} ${ZH_BLOCK} carries no Chinese text`);
    const notes = (lines, re) => lines.some((line) => re.test(line));
    if (notes(zh.preamble, /升级说明/u) !== notes(en.preamble, /Upgrade Notes/u)) {
      drifts.push(`${tag} the 升级说明 / Upgrade Notes blockquote is on one side only`);
    }
    if (zh.subsections.length !== en.subsections.length) {
      drifts.push(`${tag} ${ZH_BLOCK} has ${zh.subsections.length} subsections but ${EN_BLOCK} has ${en.subsections.length}`);
      continue;
    }
    zh.subsections.forEach((sub, index) => {
      const other = en.subsections[index];
      const expected = H4_ZH_TO_EN[sub.title];
      if (expected === undefined) {
        drifts.push(`${tag}:${sub.line} \`#### ${sub.title}\` has no English counterpart (known: ${Object.keys(H4_ZH_TO_EN).join(" / ")})`);
      } else if (other.title !== expected) {
        drifts.push(`${tag}:${sub.line} \`#### ${sub.title}\` pairs with \`#### ${expected}\` but the English block has \`#### ${other.title}\` there`);
      }
      if (sub.bullets !== other.bullets) {
        drifts.push(`${tag}:${sub.line} \`${sub.title}\` lists ${sub.bullets} top-level bullets but \`${other.title}\` lists ${other.bullets}`);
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
```

「reversed order」用例会同时触发 `found` 检查（第一个块不是 中文），所以期望是 `must carry exactly two blocks`；模块不需要单独的顺序分支。

- [ ] **Step 4: 运行确认通过**

Run: `node --test test/doc-consistency.test.mjs`
Expected: 4 tests pass（原有 1 个 + 新增 3 个）。

Run: `node scripts/check-changelog-bilingual.mjs; echo $?`
Expected: 打印 `[Unreleased]` 与 `[0.48.0-alpha.2]` 两条 `must carry exactly two blocks` drift，退出码 1（Task 2 会变绿）。

- [ ] **Step 5: 覆盖率白名单两处同步**

`test/coverage-allowlist.json` 的 `excludedScripts` 里 `"scripts/changelog-section.mjs"` 一行之后加：

```json
    "scripts/check-changelog-bilingual.mjs": "dev tool: the R12 changelog gate, run by lint:docs outside the coverage run; its pure function is fixture-tested in test/doc-consistency.test.mjs",
```

`package.json` 的 `test:coverage` 中 `--test-coverage-exclude='scripts/changelog-section.mjs'` 之后加 ` --test-coverage-exclude='scripts/check-changelog-bilingual.mjs'`。

Run: `node --test test/release-scripts.test.mjs`
Expected: PASS（白名单与 exclude 列表双向一致）。

- [ ] **Step 6: 提交**

```bash
git add scripts/check-changelog-bilingual.mjs test/doc-consistency.test.mjs test/coverage-allowlist.json package.json
git commit -m "Add the R12 bilingual changelog audit" -m "Pure auditChangelogBilingual(text, since) with fixture tests; the docs gate wires it in a later commit."
```

---

### Task 2: CHANGELOG.md 双语化

**Files:**
- Modify: `CHANGELOG.md:1-69`（文件头、`[Unreleased]`、`[0.48.0-alpha.2]`）

**Interfaces:**
- Consumes: Task 1 的 `auditChangelogBilingual` 作为验收门。

- [ ] **Step 1: 文件头改为先中后英**

把第 1–22 行（`# Changelog` 到 "Upgrade Notes stay in the archive for its decade."）替换为：`# 更新日志 / Changelog`，三段中文（Keep a Changelog 与 Semver 说明、§ 引用说明、归档与升级说明；第三段末尾加「自 `0.48.0-alpha.2` 起（含 `[Unreleased]`），每个版本段先中文后英文：`### 中文` 块在前，`### English` 块在后；更早段落与 `docs/changelog/` 归档保留发布时的英文原文。」），空行，`---`，空行，再接现有英文三段原样（英文第三段末尾同样加 `From 0.48.0-alpha.2 on (Unreleased included) every section is written Chinese first, then English: a \`### 中文\` block, then an \`### English\` block; earlier sections and the docs/changelog/ archives stay as published, in English.`）。中文段的 Keep a Changelog 链接用 `https://keepachangelog.com/zh-CN/1.1.0/`，归档链接与英文段相同。

- [ ] **Step 2: `[Unreleased]` 改为先中后英**

结构：

```markdown
## [Unreleased]

### 中文

#### 新增

- **无 `/mnt/<盘符>` 映射的宿主 skill 根会在会话里点名。** ……

#### 变更

- **fork PR 现在也跑 Windows unit leg。** ……
- **同名 Layer B skill 现在解析到 Windows 宿主副本。** ……

#### 修复

- ……（4 条）

### English

#### Added

- （原第 28 行原文）

#### Changed

- （原第 32–33 行原文）

#### Fixed

- （原第 37–40 行原文）
```

每条中文都是对应英文条目的全译，首句加粗（`**……。**`），标识符、路径、错误码、`#195`、`(399 vs 400, 499 vs 500)` 等原样保留。

- [ ] **Step 3: `[0.48.0-alpha.2]` 改为先中后英**

`## [0.48.0-alpha.2] - 2026-12-30` 下：`### 中文` → 简介段（全译第 44 行）→ `> **升级说明：**`（全译第 46 行）→ `#### 新增`（第 50、52 行两条的全译）→ `#### 变更`（第 56、57 行）→ `#### 修复`（第 61 行）→ `#### 验证`（第 65–69 行，保留 `   - ` 缩进子项，数字与命令逐字保留）；然后 `### English` → 第 44、46 行原文 → `#### Added`（第 50–52 行原文）→ `#### Changed`（第 56–57）→ `#### Fixed`（第 61）→ `#### Verification`（第 65–69）。第 71 行 `## [0.48.0-alpha.1]` 及以后不动。

- [ ] **Step 4: 验收**

Run: `node scripts/check-changelog-bilingual.mjs; echo $?`
Expected: `changelog bilingual: 0 drift(s)`，退出码 0。

Run: `node scripts/changelog-section.mjs 0.48.0-alpha.2 | head -5`
Expected: 第一行 `### 中文`，第三行是中文简介开头。

- [ ] **Step 5: 提交**

```bash
git add CHANGELOG.md
git commit -m "Write the changelog Chinese first, then English" -m "Unreleased and 0.48.0-alpha.2 carry a ### 中文 block before the unchanged ### English text; earlier sections and the archives stay as published."
```

---

### Task 3: 把 R12 接进 lint:docs

**Files:**
- Modify: `scripts/check-doc-consistency.mjs:1-60`（头注释）、`:576-582`（R12 调用）

- [ ] **Step 1: 先确认未接线时 lint:docs 是绿的**

Run: `node scripts/check-doc-consistency.mjs`
Expected: `doc consistency: 36 files, 18 pairs, N schema keys, 0 drift(s)`。

- [ ] **Step 2: 接线**

头注释 ` * Scope:` 段的 `and the shipped` 行所在的句子末尾加 ` CHANGELOG.md is read by R12 only.`；规则列表 ` * - R11 …` 之后加：

```js
 * - R12 changelog bilingual — every `## [` section at or above
 *   `0.48.0-alpha.2` (and Unreleased) is a `### 中文` block followed by an
 *   `### English` block with the same H4 subsections in the same order and the
 *   same bullet counts. The audit lives in scripts/check-changelog-bilingual.mjs.
```

在 `import semver from "semver";` 之后加：

```js
import { auditChangelogBilingual } from "./check-changelog-bilingual.mjs";
```

在 `for (const line of drifts) console.log(\`DRIFT  \${line}\`);` 之前加：

```js
// R12 — release notes are Chinese first, then English.
for (const drift of auditChangelogBilingual(read(join(ROOT, "CHANGELOG.md")))) {
  report("R12", drift);
}
```

- [ ] **Step 3: 验证**

Run: `node scripts/check-doc-consistency.mjs`
Expected: 末行仍是 `doc consistency: 36 files, 18 pairs, N schema keys, 0 drift(s)`（CHANGELOG 不进 SCOPE_FILES，文件数不变）。

Run: `node --test test/doc-consistency.test.mjs`
Expected: 4 tests pass。

- [ ] **Step 4: 提交**

```bash
git add scripts/check-doc-consistency.mjs
git commit -m "Run the R12 changelog audit in lint:docs"
```

---

### Task 4: changelog-section.mjs 注释

**Files:**
- Modify: `scripts/changelog-section.mjs:1-11`

- [ ] **Step 1: 更新头注释**

在 ` * is missing, which is what catches "version bumped, changelog forgotten".` 之后加：

```js
 *
 * A bilingual section (R12: every version from 0.48.0-alpha.2 on) comes out as
 * written, `### 中文` first, then `### English`; the Release notes carry both.
```

- [ ] **Step 2: 验证**

Run: `node --test test/release-scripts.test.mjs`
Expected: PASS（提取逻辑未改）。

- [ ] **Step 3: 提交**

```bash
git add scripts/changelog-section.mjs
git commit -m "Document the bilingual section in changelog-section"
```

---

### Task 5: CONTRIBUTING 与 RELEASING 同步

**Files:**
- Modify: `CONTRIBUTING.md:525-526`
- Modify: `CONTRIBUTING.zh.md:215`
- Modify: `docs/RELEASING.md:20-33`（第 2 步）、`docs/RELEASING.md:365`（第 7 节）
- Modify: `docs/RELEASING.zh.md:39`

- [ ] **Step 1: CONTRIBUTING.md**

把 `- Add a \`CHANGELOG.md\` entry under \`## [Unreleased]\` for a behaviour change. A` 与下一行 `  change to documentation or to comments does not need one.` 替换为：

```markdown
- Add a `CHANGELOG.md` entry under `## [Unreleased]` for a behaviour change, first
  under the matching `#### 新增 / 变更 / 修复` subsection of the `### 中文` block,
  then mirrored under `#### Added / Changed / Fixed` of the `### English` block;
  `lint:docs` (R12) rejects a section whose blocks disagree. A change to
  documentation or to comments does not need one.
```

- [ ] **Step 2: CONTRIBUTING.zh.md**

把 `- 涉及运行行为或配置变更时，须同步在 \`CHANGELOG.md\` 的 \`## [Unreleased]\` 节添加条目（纯文档与注释改动无需添加）。` 替换为：

```markdown
- 涉及运行行为或配置变更时，须同步在 `CHANGELOG.md` 的 `## [Unreleased]` 节添加条目（纯文档与注释改动无需添加）：先写在 `### 中文` 块对应的 `#### 新增 / 变更 / 修复` 小节，再在 `### English` 块的 `#### Added / Changed / Fixed` 镜像一条；`lint:docs` 的 R12 会拒绝两侧不一致的版本段。
```

- [ ] **Step 3: docs/RELEASING.md**

第 2 步第 3 项 `3. Add a one-line introduction …` 之后插入一项，原第 4、5 项顺延为 5、6：

```markdown
4. Every section from `0.48.0-alpha.2` on is written Chinese first, then English:
   a `### 中文` block (「新增 / 变更 / 修复 / 验证」 as `####` headings) followed
   by an `### English` block (`#### Added / Changed / Fixed / Verification`). Write
   the Chinese side first, then mirror it; `lint:docs` (R12) fails when the blocks
   disagree.
```

第 7 节 `The notes summarise the changelog section. Mention anything a user must do, such as` 改为 `The notes are the changelog section as written, Chinese first, then English. Mention` 并在下一行行首插入 `anything a user must do, such as`（原下一行开头重复的 `a new required configuration key.` 保留在第二行）。

- [ ] **Step 4: docs/RELEASING.zh.md**

第 39 行句末追加：`变更日志每个版本段先中文后英文（\`### 中文\` → \`### English\`），Release notes 两语都带。`

- [ ] **Step 5: 验证**

Run: `node scripts/check-doc-consistency.mjs && node scripts/check-links.mjs`
Expected: `0 drift(s)`；`lint:links` PASS（CONTRIBUTING 属 R5 成对文件，标题数未变）。

- [ ] **Step 6: 提交**

```bash
git add CONTRIBUTING.md CONTRIBUTING.zh.md docs/RELEASING.md docs/RELEASING.zh.md
git commit -m "Tell contributors and releasers the changelog is bilingual"
```

---

### Task 6: 全量门禁

- [ ] **Step 1: `pnpm test`**

Run: `pnpm test 2>&1 | tail -30`
Expected: `lint:style`、`lint:links`、`lint:requirements`、`lint:docs`、`test:syntax`、`lint:build`、`lint:types`、`test:unit` 全绿。若 pnpm 12.9.1 对 `packageManager: pnpm@11.7.0` 报错，如实记录并以 `npx pnpm@11.7.0 test` 复跑。

- [ ] **Step 2: 汇总提交**

Run: `git log --oneline main..HEAD`
Expected: 6 个提交（设计文档 + Task 1–5 各一）。
