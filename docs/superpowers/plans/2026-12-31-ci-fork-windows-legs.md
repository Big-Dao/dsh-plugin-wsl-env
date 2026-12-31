# CI：fork PR 也跑 Windows unit leg — 实施计划

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:executing-plans (inline; one task) to implement this plan. Steps use checkbox (`- [ ]`) syntax.

**Goal:** 删除 `ci.yml` 里让 fork PR 跳过 Windows unit leg 的 step 级条件，加回归测试锁定，同步三处文档。

**Architecture:** 纯 CI 配置 + 一个读取 yml 原文的回归测试 + 文档。设计文档：[2026-12-31-ci-fork-windows-legs-design.md](../specs/2026-12-31-ci-fork-windows-legs-design.md)。

## Global Constraints

- 不引入 label / `labeled` 触发器；不改 `unit` 以外的 job；`permissions: contents: read` 不变。
- 回归测试用 `node:test`，只读取 `.github/workflows/ci.yml` 原文，不依赖 YAML 库。
- R42 的测试列只能引用已存在的测试文件；Markdown 以换行结尾；中英成对文档 0 drift。
- 不要 `git add -A`；提交信息用仓库 conventional 风格。

---

### Task 1: 删门、加测试、同步文档

**Files:**
- Modify: `.github/workflows/ci.yml:55-70`
- Create: `test/ci-workflow.test.mjs`
- Modify: `docs/RELEASING.md:281-283`、`docs/REQUIREMENTS.zh.md`（R41 之后）、`CHANGELOG.md:30`（`### Changed` 段）

- [ ] **Step 1: 写失败测试** `test/ci-workflow.test.mjs`

```js
/** @file The CI matrix must not gate any leg on the pull request's repository. */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const workflow = readFileSync(join(dirname(fileURLToPath(import.meta.url)), "..", ".github", "workflows", "ci.yml"), "utf8");

test("no step in ci.yml is skipped because a pull request comes from a fork", () => {
  assert.equal(workflow.includes("head.repo.fork"), false, "the fork gate would drop the Windows legs from fork PRs again");
  const unit = workflow.slice(workflow.indexOf("  unit:"), workflow.indexOf("  coverage:"));
  const gated = unit.split("\n").filter((line) => /^\s+if:/.test(line) && line.includes("windows-latest") && line.includes("pull_request"));
  assert.deepEqual(gated, [], "no step-level condition may tie a windows-latest leg to the pull_request event");
});
```

- [ ] **Step 2: 运行确认失败**：`node --test test/ci-workflow.test.mjs` — 预期两条断言都红（当前含 fork 门）。

- [ ] **Step 3: 改 `ci.yml`** — 把 `.github/workflows/ci.yml` 中 `unit` job 的注释块与三处 `if:` 改为：

```yaml
    steps:
      # The Windows legs run on GitHub-hosted `windows-latest`, which this public
      # repository gets at no cost, and this job holds only `contents: read` with no
      # secrets — so every pull request, fork or not, runs the full matrix. The
      # Ubuntu legs already execute the same unreviewed PR code; skipping only the
      # Windows legs bought nothing but the 2026-12-30 Windows-only regression that
      # reached `main` unseen (#195, fixed by #196). If a self-hosted Windows+WSL
      # runner is attached later, gate it by its custom `self-hosted-wsl` label
      # instead of the hosted label — never by fork.
      - uses: actions/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1 # v7.0.1
        with:
          lfs: true
          persist-credentials: false
      - uses: ./.github/actions/setup-pnpm
        with:
          node-version: ${{ matrix.node }}
      - run: pnpm test
```
（`check:preset-release` 那一步及其 `if:` 原样保留。）

- [ ] **Step 4: 运行确认通过**：`node --test test/ci-workflow.test.mjs` — 1/1 pass。

- [ ] **Step 5: 文档**
- `docs/RELEASING.md`：把
  ```text
  If a runner is added later, give it a custom `self-hosted-wsl` label rather than
  the hosted `windows-latest` label, and update every matrix / `runs-on` /
  fork-gate reference in `ci.yml` together.
  ```
  改为
  ```text
  If a runner is added later, give it a custom `self-hosted-wsl` label rather than
  the hosted `windows-latest` label, and gate that runner by its label in `ci.yml`.
  Never re-introduce a fork gate: the hosted legs are free for this public
  repository and the job holds no secrets, so a fork gate only drops Windows
  coverage before merge (#195).
  ```
- `docs/REQUIREMENTS.zh.md`：R41 行之后插入
  ```text
  | R42 | CI 矩阵对每个 PR（含 fork）跑完整 OS 矩阵：`ci.yml` 的 `unit` job 不以 PR 来源仓库为条件跳过 Windows leg；若将来接入 self-hosted Windows+WSL runner，按其 `self-hosted-wsl` label 设门而非按 fork | RELEASING「Repository settings」；CHANGELOG | ①③：`ci.yml` 不含 `head.repo.fork`；`unit` job 内无把 `windows-latest` 与 `pull_request` 绑定的 step 级 `if:` | `ci-workflow.test.mjs` | 托管 runner 分钟数对公开仓库免费；job 仅 `contents: read` 且无 secrets |
  ```
- `CHANGELOG.md` `### Changed` 段（现有同名条目之后）追加
  ```markdown
  - **Fork pull requests now run the Windows unit legs.** `ci.yml` no longer skips its `windows-latest` legs for PRs from forks: the job holds no secrets, the hosted legs are free for this public repository, and the gap let a Windows-only regression reach `main` unseen (#195). A regression test pins the gate shut.
  ```

- [ ] **Step 6: 门禁**：`node test/style.mjs && node scripts/check-doc-consistency.mjs && node scripts/check-requirements.mjs && node scripts/check-links.mjs && node --test test/ci-workflow.test.mjs test/doc-consistency.test.mjs test/lint-rules.test.mjs` — 全部 PASS。

- [ ] **Step 7: 提交**

```bash
git add .github/workflows/ci.yml test/ci-workflow.test.mjs docs/RELEASING.md docs/REQUIREMENTS.zh.md CHANGELOG.md
git commit -m "ci: run the Windows unit legs for fork pull requests too"
```

- [ ] **Step 8:** 推送并开 PR（控制器执行）。
