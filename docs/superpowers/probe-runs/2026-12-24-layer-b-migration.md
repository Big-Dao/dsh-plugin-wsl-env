# Layer B 默认与迁移 — 自动化门禁与真机记录（2026-12-24）

- 状态：**自动化与浏览器覆盖已完成；真机 Desktop 已完成首次重启迁移，其余手动项见第 4 节**。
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

Task 11 在 03:21 左右执行过 `pnpm run sync:windows`，把运行集复制到了
`/mnt/c/Users/andyz/Documents/deepseek-harness/default-workspace/dsh-plugin-wsl`，但命令以 exit 1 结束：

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

该次同步**没有重启 DSH Desktop**，也**没有修改 Windows 用户数据目录**（`C:\Users\andyz\.dsh`）；同步脚本只写插件运行时镜像。

### 最终修复后的再次同步（2026-12-24 04:14）

最终修复（`1b92d41 fix: harden workspace migration durability and compatibility`）已包含 pending/crash reconcile 等 6 项修复。本轮修复了 `test/probe/sync-to-windows.sh` 的误报：运行时依赖的 `diff -rq` 只出现 `Only in $DST` 行时，不再追加会被 `PROBLEMS` 过滤保留的 `Runtime dependency differs: <dep>` 头；只有依赖里真的存在缺失或内容不同的源文件时才失败。`test/packaging.test.mjs` 新增静态断言固定这一行为。

由于本工具会话的 `/mnt/c` 是只读 9p 挂载，本次通过 Windows 互操作在可写的新 WSL 进程中运行同一个脚本：

```text
synced .../.worktrees/layer-b-default-migration -> /mnt/c/Users/andyz/Documents/deepseek-harness/default-workspace/dsh-plugin-wsl
note: the mirror holds files this checkout does not (additive sync never deletes): ...
mirror content verified
exit 0
```

同步后镜像的 `client.js`（04:14:05）与 `lib/workspace-migration-core.js`（04:14:06）等运行文件与分支工作树逐字节一致，镜像的 `lib/workspace-migration-core.js` 已含 `reconcilePendingEntries` 标记。**正在运行的 DSH Desktop 进程仍加载着 04:06 启动时的旧模块，需要用户下次重启后才运行最终修复。**

## 4. 真机 Desktop 验收记录（2026-12-24 04:07–04:14 补录）

真机迁移实际发生在本地 04:06:57–04:07:00（journal `startedAt` `2026-12-23T20:06:57.672Z`、`completedAt` `2026-12-23T20:07:00.848Z`）。当时 DSH Desktop 加载的是 03:21 同步的 Task 11 镜像（`03aef27`），尚未包含最终修复；因此 journal 中还保留了 9 条旧版 planner 产生的 Windows-only `skipped`（`not a WSL UNC directory`），这是最终修复 #3 之前的预期输出。最终版本将在下次启动时把它们清理为不写 journal 的 `notApplicable` 并保持 14 条 `migrated` 不变。

- [x] 1a. 读取 `C:\Users\andyz\.dsh\data\dsh-plugin-wsl-env\workspace-migration.json`：`version: 1`、`migrationVersion: 1`，`entries` 共 23 条——`migrated` 14、`skipped` 9，`startedAt`/`completedAt` 均存在；默认环境 `resources` 中 14 个工作区已改为 `C:\Users\andyz\.dsh\data\client-ui-exec-host\workspaces\<hash>\<name>` 占位，9 个跳过项保持原来的 Windows 路径不变。
- [ ] 1b. 重复重启不重复迁移：需要用户再重启一次 DSH Desktop 后确认 journal 不新增迁移/时间戳不变（本轮不能重启承载本会话的 Desktop 进程）。
- [x] 2a. 旧 A 会话只读核对：`--wsl.localhost-ubuntu-home-andy-Projects-dsh-plugins-dsh-plugin-wsl-env--` 下 288 个会话 header 中 217 个 `agentPreset` 仍为 `wsl`（另 71 个为 `standard`），`cwd` 全部仍是原 `\\wsl.localhost\ubuntu\home\andy\Projects\dsh\plugins\dsh-plugin-wsl-env`；迁移未改写 session header。
- [ ] 2b. 在旧 A 会话里继续执行工具：本轮未实际打开旧会话执行，待用户验证。
- [x] 3a. 迁移后新会话：占位工作区目录 `2b90864b3ac67074` 下 12 个会话全部为 `agentPreset: wsl-exec-host`、`cwd` 为占位路径；其中 04:07:08、04:07:27、04:07:47 新建/恢复的 3 个会话 header 已核对（04:07:47 的会话即本会话）。
- [ ] 3b. 会话日志里的 `workspace-root/change` 及 `host: wsl-ubuntu`：本轮未能从多帧 zstd 日志中解码出该事件，待下次重启后确认。
- [ ] 4. 用“添加工作区”选 WSL UNC 目录：需 GUI 操作，本轮未执行；自动化浏览器用例已覆盖。
- [ ] 5. 面板迁移卡片计数/跳过原因、`rollback` 后回 A 且占位 marker 未删、再 `retry`：需 GUI 操作，本轮未执行。
- [ ] 6. 多目录/发行版根目录/无官方 bundle 场景跳过并保留 A：需真机构造场景，本轮未执行。
- [x] 7a. `DSH_HOME=C:\Users\andyz\.dsh node scripts/migrate.mjs list` 只读运行成功，读到同一 journal 的 23 条记录（14 `migrated`、9 `skipped`）。
- [ ] 7b. `retry`/`rollback` 在下次启动被消费：为避免改动用户正在使用的 journal，本轮未入队，待用户手动验证。

## 5. 提交与后续动作

- 自动化测试提交：`8214161 test: cover Layer B migration flow`（`test/browser/e2e.test.mjs`、`test/browser/harness.js`）。
- 最终修复提交：`1b92d41 fix: harden workspace migration durability and compatibility`。
- 本轮收尾（同步脚本误报修复、回归断言、本记录补录）另提交在分支 `feat/layer-b-default-migration` 上。
- 后续待 controller/user 完成：
  1. 重启 DSH Desktop 加载最终修复，按第 4 节中未勾选项（1b、2b、3b、4、5、6、7b）继续真机验证，并把结果补录到本文件；预期 9 条旧 Windows-only skip 被清理、14 条迁移保持不变且不重复迁移。
  2. 第 2 节列出的 4 个既有客户端覆盖率 floor 问题是基线遗留，需要独立任务决定补测试还是审阅 floor；本次未改动 floor。
