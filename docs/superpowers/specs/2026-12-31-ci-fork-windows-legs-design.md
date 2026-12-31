# CI：fork PR 也跑 Windows unit leg

日期：2026-12-31 · 分支：`ci-fork-windows-legs` · 状态：设计已与维护者确认，待实施

「WSL 插件特性完善」的子项目 C。

## 1. 背景

`ci.yml` 的 `unit` job 在 `checkout` / `setup-pnpm` / `pnpm test` 三步上有同一个 step 级条件：

```yaml
if: ${{ matrix.os != 'windows-latest' || github.event_name != 'pull_request' || github.event.pull_request.head.repo.fork == false }}
```

来自 fork 的 PR 因此跳过两条 Windows leg（只跑 3–4 秒的空 job）。注释写的目的是"在接入 self-hosted Windows+WSL runner 之前，不让未审查的 PR 代码跑在共享机器上"，但：

- 仓库是 **public**，Windows leg 跑在 GitHub 托管的 `windows-latest` 上，分钟数免费，没有共享机器可保护；仓库也没有注册任何 self-hosted runner。
- `ci.yml` 没有任何 secrets，且 `permissions: contents: read`。
- 同一 PR 的 Ubuntu leg 一直在 fork PR 上执行同样的 `pnpm test`（任意 PR 代码 + 只读 token）。只跳过 Windows leg 不减少任何攻击面。

唯一的实际效果是丢掉合并前的 Windows 覆盖：#195 的 Windows 专属红灯就是这样漏到 `main` 的（#196 修复）。

## 2. 目标与非目标

**目标**：所有 PR（含 fork）跑完整 OS 矩阵；加一道回归测试防止门被加回；同步文档。

**非目标**：不引入 label 门控或 `labeled` 触发器；不改其他 job；不接入 self-hosted runner。

## 3. 方案选择记录

| 方案 | 结论 | 理由 |
|---|---|---|
| A：删除 fork 门 | **采纳** | 门保护的资源今天不存在；零流程改动；覆盖自动恢复 |
| B：`run-windows` label 门控 | 否 | 多一个触发器、一个 label、一步人工操作，仍是在保护不存在的东西 |
| C：手动 `workflow_dispatch` | 否 | 临时手段，易遗漏 |

## 4. 改动

### 4.1 `.github/workflows/ci.yml`

删除三处 step 级 `if:`，注释块改为：

```yaml
      # The Windows legs run on GitHub-hosted `windows-latest`, which this public
      # repository gets at no cost, and this job holds only `contents: read` with no
      # secrets — so every pull request, fork or not, runs the full matrix. The
      # Ubuntu legs already execute the same unreviewed PR code; skipping only the
      # Windows legs bought nothing but the 2026-12-30 Windows-only regression that
      # reached `main` unseen (#195, fixed by #196). If a self-hosted Windows+WSL
      # runner is attached later, gate it by its custom `self-hosted-wsl` label
      # instead of the hosted label — never by fork.
```

### 4.2 回归测试 `test/ci-workflow.test.mjs`（新）

读取 `ci.yml` 原文，断言：(a) 不含 `head.repo.fork`；(b) `unit` job 内没有同时出现 `windows-latest` 与 `pull_request` 的 `if:` 行。它是 R42 的测试引用。

### 4.3 文档

- `docs/RELEASING.md` "Repository settings the workflow cannot verify" 段最后一句：把 "update every matrix / `runs-on` / fork-gate reference in `ci.yml` together" 改为 "gate that runner by its label in `ci.yml` — never re-introduce a fork gate: hosted legs are free and the job has no secrets"。
- `docs/REQUIREMENTS.zh.md` **R42**：CI 策略——所有 PR（含 fork）跑完整 OS 矩阵；引用 `ci-workflow.test.mjs`。
- `CHANGELOG.md` `[Unreleased]` `### Changed`：一条。

## 5. 验证

新测试绿；`lint:style` / `check-requirements` / `check-links` / `check-doc-consistency` 绿。PR 来自 base 仓库，Windows leg 本来就会跑；fork 场景的保证是结构性的（条件已不存在）加测试锁定。
