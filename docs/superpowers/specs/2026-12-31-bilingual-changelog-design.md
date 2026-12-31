# CHANGELOG 中英双语（先中后英）

日期：2026-12-31 · 分支：`bilingual-changelog` · 状态：设计已与维护者确认

## 1. 背景

`CHANGELOG.md` 是纯英文文件。`scripts/changelog-section.mjs` 按 `## [x.y.z]` 切出一个版本段，`release.yml` 把它直接当作 GitHub Release notes。仓库其他社区文档走 `X.md` + `X.zh.md` 成对模式（`lint:docs` 校验 18 对），但 CHANGELOG 不在其中，中文读者没有可读的 release note。

维护者决定：release note 含双语，**同一文档内先中文后英文**；粒度为**按版本段整块**（而非逐条目），范围只覆盖 `[Unreleased]` 与 `[0.48.0-alpha.2]`；更早段落保留发布时的英文原文，`docs/changelog/` 归档不动。

## 2. 目标与非目标

**目标**：`[Unreleased]` 与 `[0.48.0-alpha.2]` 变为先中后英；此后每个版本段沿用该格式并由门禁保证；发布流程与贡献/发布文档同步。

**非目标**：不翻 `0.48.0-alpha.1`、`0.47.0`、`0.46.0` 与 5 个归档；不建 `CHANGELOG.zh.md`；不给 `changelog-section.mjs` 加 `--lang` 开关；不为格式改造本身单独加 CHANGELOG 条目（纯文档/工具变更）。

## 3. 方案选择记录

| 方案 | 结论 | 理由 |
|---|---|---|
| A：按版本段整块先中后英 | **采纳** | 阅读完整；`changelog-section.mjs` 切出的 Release notes 天然先中后英；可按子段落做条目数配对校验 |
| B：逐条目先中后英 | 否 | 现有条目单条最长 2500+ 字符，合并后不可读 |
| C：拆成 `CHANGELOG.md` + `CHANGELOG.zh.md` | 否 | 不是同一文档先中后英；Release notes 需脚本拼接两份 |

## 4. 格式

语言块用三级标题，分类降为四级标题；中文块完整在前，英文块在后；块外除 `## [` 标题行外不得有正文。

```markdown
## [0.48.0-alpha.2] - 2026-12-30

### 中文

<简介>

> **升级说明：** ……

#### 新增
- ……
#### 变更
#### 修复
#### 验证

### English

<intro, unchanged>

> **Upgrade Notes:** ……

#### Added
#### Changed
#### Fixed
#### Verification
```

- 英文块为现有原文逐字保留，只改标题层级。
- 中文块为忠实全译而非摘要：反引号标识符、配置键、路径、错误码、数字、PR 编号与英文侧一致；术语沿用现有中文文档（升级说明 / 新增 / 变更 / 修复 / 验证 / 执行宿主 / 预置）。
- `CHANGELOG.md` 文件头改为双语（先中后英），说明自 `0.48.0-alpha.2` 起的格式、更早段落与归档为英文。

## 5. 门禁 R12

新建 `scripts/check-changelog-bilingual.mjs`：导出纯函数 `auditChangelogBilingual(text, since)` 与 CLI `main`。`scripts/check-doc-consistency.mjs` 导入该函数，以 `R12` 上报 drift。`CHANGELOG.md` **不**加入 `SCOPE_FILES`（避免 R3/R8 对历史版本字面量与 `DSH_*` 名的误报）。

对 `[Unreleased]` 与 `semver ≥ 0.48.0-alpha.2` 的每个版本段检查：

1. 标题行之后恰好两个三级标题块，顺序 `### 中文` → `### English`，块外无正文；
2. 中文块四级标题序列经映射（新增→Added、变更→Changed、修复→Fixed、验证→Verification、安全→Security、废弃→Deprecated、移除→Removed）后与英文块同序同长；未知中文标题报 drift；
3. 每对子段落的顶层 bullet（行首 `- `）数相等；
4. 首个子段落之前的引言，「升级说明」与 `Upgrade Notes` 引用块同有同无；
5. 中文块含 CJK 字符。

平台无关：按 `\r?\n` 切行；版本阈值用 `semver`；只读仓库内 `CHANGELOG.md`；只用 Node 内置 API 与既有依赖。

`test/doc-consistency.test.mjs` 增加夹具用例：合规样例 0 drift；缺英文块、顺序颠倒、bullet 数不等、四级标题不映射、中文块无中文、CRLF 输入各一。

## 6. 发布脚本与文档

- `scripts/changelog-section.mjs` 逻辑不变（按 `\n## [` 切段，切出内容天然先中后英）；只更新文件头注释。
- `CONTRIBUTING.md` / `CONTRIBUTING.zh.md`：CHANGELOG 条目先写 `### 中文` 对应分类，再在 `### English` 镜像一条，R12 校验一致。
- `docs/RELEASING.md` 第 2 步与第 7 节、`docs/RELEASING.zh.md` 摘要对应行：版本段先中后英，Release notes 两语都带。

## 7. 验证

`node scripts/check-doc-consistency.mjs`（0 drift）、`node --test test/doc-consistency.test.mjs test/release-scripts.test.mjs`、`node scripts/changelog-section.mjs 0.48.0-alpha.2`、`pnpm run lint:links`，最后完整 `pnpm test`。工具链用仓库 `engines.node` 范围内的任意 node；本机沙箱用 fnm 管理的 v26.14.0 与 `PNPM_HOME` 的 pnpm，不进仓库。

## 8. 提交

分支 `bilingual-changelog`，四个单一主题提交：设计文档；CHANGELOG 双语化；R12 门禁与测试；CONTRIBUTING / RELEASING 同步。不合并、不推送。
