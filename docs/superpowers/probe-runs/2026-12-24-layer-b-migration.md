# Layer B 默认与迁移 — 自动化门禁记录（2026-12-24）

- 状态：**自动化与浏览器覆盖已完成；真机 Desktop 验证 pending**。
- 工作树：`/home/andy/Projects/dsh/plugins/dsh-plugin-wsl-env/.worktrees/layer-b-default-migration`
- 基线提交：`9b20154 fix: point exec-host refusal at Add workspace`
- 自动化测试提交：`8214161 test: cover Layer B migration flow`
- 本记录以紧随其后的 docs 提交入库；真机结果由 controller 在用户重启 DSH Desktop 后补录。

## 1. 自动化门禁

| 命令 | 结果 |
| --- | --- |
| `pnpm run build && pnpm test` | exit 0；style、links、requirements、docs、syntax（101/101）、build freshness（203 artifacts）、`tsc --noEmit` 全部通过；单元测试 `717/717` 通过 |
| `pnpm run lint:docs` | exit 0；`doc consistency: 36 files, 18 pairs, 0 drift(s)` |
| `pnpm run lint:links` | exit 0；`783 relative links checked in 130 files (10 at the root); 0 broken` |
| `pnpm run check:preset-release` | exit 0；`ok: preset-wsl, preset-wsl-exec-host and the snapshot match the published @deepseek-ai/dsh-web-app@0.4.0-alpha.1 (54 module rows resolvable)` |
| `pnpm run test:browser` | 43 个实际浏览器用例全部通过；Node 报告 `tests 44 / pass 43 / fail 1`，失败的 1 项是 `after` 钩子的覆盖率断言（见第 2 节），不是用例失败 |

## 2. 浏览器测试与覆盖率

### 未改动基线（提交 `9b20154`，Task 11 修改之前）

功能用例 `34/34` 通过；`after` 钩子报告的覆盖率违规为：

- `client/access-mode.js`: lines 84.7% < 85%
- `client/access-prompt.js`: lines 80.8% < 85%
- `client/panel.js`: lines 83.7% < 85%
- `client/remote-workspace-display.js`: lines 78.1% < 99%
- `client/windows-paths.js`: lines 91.1% < 95%
- `client/workspace-conversion.js`: lines 59.1% < 90%，functions 33.3% < 78%
- `client total`: lines 89.5% < 90%

### Task 11 修改之后

功能用例 `43/43` 通过（Node 的 `tests 44 / pass 43 / fail 1` 中，1 项失败仍是 `after` 钩子断言）。覆盖率结果：

- `client/workspace-conversion.js`: **lines 100.0%（44/44），functions 100.0%（8/8）**，达到默认 floor（90% / 78%）。
- `client total`: **lines 90.3%（4589/5083），functions 82.6%（370/448）**，达到总 floor（90% / 78%）。
- `client/panel.js`: lines 86.8%，从基线 83.7% 提升并越过 85% floor。
- 仍低于 floor 的 4 个文件与基线完全相同，且均未被本次修改：
  - `client/access-mode.js`: lines 84.7% < 85%
  - `client/access-prompt.js`: lines 80.8% < 85%
  - `client/remote-workspace-display.js`: lines 78.1% < 99%
  - `client/windows-paths.js`: lines 91.1% < 95%

**结论**：新增 `client/workspace-conversion.js` 与新增面板迁移卡片已覆盖到 floor 以上；`pnpm run test:browser` 的退出码仍为 1，只因 4 个未改动的既有文件低于各自 floor。本次没有改低任何 floor，也没有把这些既有失败算作 Task 11 的功能失败。

新增场景覆盖：通过 `services.workspaces.create({ path: WSL })` 断言先 GET `/api/wsl-env/migrations`，再 POST `/api/wsl-env/remote-workspaces` 并使用返回的占位路径；非 WSL 路径不转换；`defaultMode: "a"` 与 `officialBundleAvailable: false` 保持 A；`remote:execHostOption` 缺失时不注册包装；面板对 journal 中 `skipped` 项显示 reason 与“重试跳过项”，点击后 POST `/api/wsl-env/migrations/retry` 并重新读取状态。为守住新文件 function floor，另覆盖了状态路由网络失败/不可解析/非 2xx 时默认 B、占位创建失败抛错，以及包装函数的防御性清理路径。

## 3. Windows 镜像同步

已运行 `pnpm run sync:windows`。脚本把运行集复制到了
`/mnt/c/Users/andyz/Documents/deepseek-harness/default-workspace/dsh-plugin-wsl`（本次写入时间 2026-12-24 03:21 左右），但命令以 exit 1 结束：

```text
sync-to-windows: content mismatch after copy
Runtime dependency differs: semver
Runtime dependency differs: yaml
```

排查结果：`diff -rq node_modules/semver` 与 `diff -rq node_modules/yaml` 对 Windows 镜像只报 `Only in .../node_modules/semver: node_modules` / `Only in .../node_modules/yaml: node_modules`。镜像侧的 `node_modules/<dep>/node_modules/.bin/` 下各有一个既有包装脚本（`semver`、`yaml`），源码侧同样路径不存在；两边 `package.json` 的依赖声明与版本一致（`semver 7.8.6`、`yaml 2.9.1`）。因此这是同步脚本在运行时依赖校验中对“仅在目标存在的附加文件”的误报：源码侧运行集已复制完成，复制本身没有缺文件；按镜像 additive 约定未删除镜像中的额外文件。

镜像内容校验：

```text
engines.dsh = >=0.4.0-alpha.1
version = 0.41.0
```

```text
429:    - id: wsl-workspace-migration
430:      name: 'dsh-plugin-wsl-env/workspace-migration'
438:    - id: wsl-workspace-migration-route
439:      name: 'dsh-plugin-wsl-env/workspace-migration-route'
```

本次**没有重启 DSH Desktop**，也**没有修改 Windows 用户数据目录**（`C:\Users\andyz\.dsh`）；同步脚本只写插件运行时镜像。

## 4. 真机 Desktop 手动清单（全部 pending）

**以下 7 项均未验证**：本环境无法操作 Windows Desktop GUI，也不能替用户重启 DSH Desktop。请用户重启 DSH Desktop 后，由 controller 或用户按实际结果补录；本记录不包含任何虚构的真机结果。

- [ ] 1. 启动后读取 `C:\Users\andyz\.dsh\data\dsh-plugin-wsl-env\workspace-migration.json`，确认旧 A 工作区条目为 `migrated` 或 `skipped`，`completedAt` 存在；重复重启不重复迁移。
- [ ] 2. 打开一个旧 A 会话：确认会话 header 的 `agentPreset` 仍为 `wsl`，主目录仍是原 UNC，能继续执行工具。
- [ ] 3. 在迁移后的工作区新建会话：确认 header 为 `agentPreset: wsl-exec-host`，日志有 `workspace-root/change` 的 `host: wsl-<distro>`。
- [ ] 4. 用“添加工作区”选一个 `\\wsl.localhost\<distro>\...` 目录：确认没有生成 UNC 工作区，而是生成 `client-ui-exec-host\workspaces\...` 占位；新会话走 B。
- [ ] 5. 在 WSL 环境面板确认迁移卡片显示计数与跳过原因；对某个工作区试一次 `rollback`，确认新会话回到 A 且占位 marker 未被删除；再试 `retry`。
- [ ] 6. 对多目录/发行版根目录/无官方 bundle 的场景确认跳过并保留 A；确保没有静默数据丢失。
- [ ] 7. `dsh-wsl-migrate list` 能读到同一 journal；`retry`/`rollback` 在下次启动被消费。

## 5. 提交与后续动作

- 自动化测试提交：`8214161 test: cover Layer B migration flow`（`test/browser/e2e.test.mjs`、`test/browser/harness.js`）。
- 本记录随本任务的 docs 提交入库。
- 后续待 controller/user 完成：
  1. 重启 DSH Desktop（`client.js` 与 `lib/` 不会靠 HMR 自动更新），逐项执行第 4 节 7 项检查，并把真实结果、日志路径、失败/跳过项与回滚验证补录到本文件后提交。
  2. 处理 Windows 镜像中仅存在的 `node_modules/semver/node_modules/.bin/semver` 与 `node_modules/yaml/node_modules/.bin/yaml` 包装脚本，或修正 `test/probe/sync-to-windows.sh` 对运行时依赖中“目标侧附加文件”的判定；之后重跑 `pnpm run sync:windows` 确认 exit 0。
  3. 第 2 节列出的 4 个既有客户端覆盖率 floor 问题是基线遗留，需要独立任务决定补测试还是审阅 floor；本次未改动 floor。
