# Layer B 默认与迁移 — 自动化门禁与真机记录（2026-12-24）

- 状态：最终代码通过自动化门禁、浏览器功能用例、Windows 镜像同步和真机 Desktop 主要路径验证；仍未在真机复现的边缘项列在第 5 节。
- 最终代码（分支 `feat/layer-b-default-migration`）：
  - `8214161 test: cover Layer B migration flow`
  - `03aef27 docs: record Layer B migration automation gates`
  - `1b92d41 fix: harden workspace migration durability and compatibility`
- Windows 镜像：2026-12-24 04:20:32 重新同步，exit 0，mirror content verified。

## 1. 最终自动化门禁

| 命令 | 结果 |
| --- | --- |
| `pnpm run build && pnpm test` | exit 0；style 17/17；相对链接 783 条 / 131 个文件、0 broken；requirements 31/37 行引用测试（其余为既有允许项）；文档一致性 36 files / 18 pairs / 0 drift；语法 101/101；构建产物 205 个匹配；`tsc --noEmit` 通过；单元测试 `735/735` |
| `pnpm run check:preset-release` | 通过；`preset-wsl`、`preset-wsl-exec-host` 与已发布 `@deepseek-ai/dsh-web-app@0.4.0-alpha.1` 快照一致（54 module rows resolvable） |
| `pnpm run test:browser` | 功能用例 `45/45` 通过；Node 汇总 `tests 46 / pass 45 / fail 1`，唯一失败来自 `after` 钩子的覆盖率断言（见第 2 节） |

## 2. 浏览器测试与覆盖率

最终运行的客户端覆盖率汇总为 `18 file(s), lines 90.2% (4607/5106), functions 82.9% (372/449)`。

- `client/workspace-conversion.js`: lines 100.0% (44/44)，functions 100.0% (8/8) — 默认 floor 90% / 78%。
- `client/panel.js`: lines 86.4% (642/743)，functions 84.1% (58/69) — floor 85% / 75%。
- 仍低于各自 floor 的 4 个文件均未在本次修改，数值与基线相同：
  - `client/access-mode.js`: lines 84.7% < 85%
  - `client/access-prompt.js`: lines 80.8% < 85%
  - `client/remote-workspace-display.js`: lines 78.1% < 99%
  - `client/windows-paths.js`: lines 91.1% < 95%

**结论**：新增/修改的客户端代码没有新增覆盖率违规，也没有降低任何 floor；`pnpm run test:browser` 的退出码仍为 1，只来自 4 个既有文件的覆盖率下限。浏览器新增用例覆盖：WSL UNC 通过普通 `workspaces.create` 转占位；非 WSL 路径不转换；`defaultMode: "a"` 和 `officialBundleAvailable: false` 保持 A；`remote:execHostOption` 缺失不注册包装；面板迁移卡片的 skipped 原因与 retry POST；bundle 引导与保留 rollback；rolledBack 再次迁移；占位创建失败与状态请求异常。

## 3. Windows 镜像与重启

- Task 11 的首次同步（03:21 左右）已复制运行集，但因既有 `sync-to-windows.sh` 对镜像侧仅有的 `semver`/`yaml` 嵌套 `.bin` 文件产生 `Runtime dependency differs` 误报而以 exit 1 结束；源码侧没有缺文件。
- 最终修复 `1b92d41` 修正了该同步脚本的误报（只在依赖中确有源文件缺失或内容不同时才失败），并在 `test/packaging.test.mjs` 加入回归断言。
- 最终同步在 04:20:32 完成，`pnpm run sync:windows` exit 0，输出 `mirror content verified`；镜像 `package.json` 为 `version 0.41.0`、`engines.dsh >=0.4.0-alpha.1`，`cordis.patch.yml` 同时包含 `wsl-workspace-migration` 与 `wsl-workspace-migration-route` 行。
- DSH Desktop 在 04:24:09 完全退出并重新打开，加载 04:20 同步的最终代码；重新启动后 journal 没有再次迁移或新增条目。同步只修改插件运行时镜像，没有修改 `C:\Users\andyz\.dsh` 用户数据目录。

## 4. 真机 Desktop 验收记录（2026-12-24）

首次真机迁移发生在 04:06:57–04:07:00（journal `startedAt` `2026-12-23T20:06:57.672Z`、`completedAt` `2026-12-23T20:07:00.848Z`）。当时运行的是最终修复前的 Task 11 镜像，旧版 planner 留下了 9 条 Windows-only `skipped`；最终代码启动后清理了这些条目。当前 journal 为 `version: 1`、`migrationVersion: 1`，`entries` 共 14 条：`migrated` 14、`skipped`/`failed`/`rolledBack`/`pending` 均为 0，`completedAt` 保持存在。

- [x] **1. 迁移 journal 与幂等性**：14 个工作区已迁移并指向 `C:\Users\andyz\.dsh\data\client-ui-exec-host\workspaces\<hash>\<name>` 占位目录；旧版 9 条 Windows-only `skipped` 已清理；04:24 最终重启后 journal 时间戳/内容不再变化，没有重复迁移。
- [x] **2a. 旧 A 会话 header 未被改写**：`--wsl.localhost-ubuntu-home-andy-Projects-dsh-plugins-dsh-plugin-wsl-env--` 下 288 个会话 header 中，217 个仍是 `agentPreset: wsl`（另 71 个为 `standard`），cwd 全部仍是原 WSL UNC；例如 `session-6e3dd911-70cc-49b4-91a3-d9713011b4e6` 仍为 `wsl` + `\\wsl.localhost\ubuntu\home\andy\Projects\dsh\plugins\dsh-plugin-wsl-env`。
- [ ] **2b. 旧 A `wsl` 会话继续执行工具**：本次真机验证没有重新在旧 `wsl` 会话里发起新工具调用；旧 `standard` 会话的差异见第 5 节。
- [x] **3. 迁移后新会话走 B**：`dsh-plugin-wsl-env` 的 `session-3d16127c-ac28-4e82-8b0b-c3a30ecd3b19` 与 `dsh-wsl-test` 的 `session-4820cd68-9523-48eb-92af-9edff0a09c8b` 均为 `agentPreset: wsl-exec-host`、cwd 为占位路径；日志包含 `workspace-root/change`，`host.id` 为 `wsl-ubuntu`。
- [x] **4. 普通“添加工作区”透明转 B**：添加 `\\wsl.localhost\ubuntu\home\andy\test\layer-b-probe-20261224` 后，新工作区 `bb41d156-003b-4d67-81b6-7e96f39ec1bb`（标题 `layer-b-probe-20261224`）`defaultEnvironmentId` 为 `1c2311d6-a6b2-434a-b191-b75609f02e6e`，默认环境指向占位目录 `client-ui-exec-host\workspaces\e7651b49d9448d42\layer-b-probe-20261224`；官方 marker 为 `{host: wsl-ubuntu, cwd: /home/andy/test/layer-b-probe-20261224}`，占位目录存在；其新会话 `9e4a09fb-fc7f-4bd8-a532-d6644bd56da5` 为 `wsl-exec-host`。
- [x] **5. 面板回滚后再次迁移**：用户通过 WSL 环境面板对 `dsh-wsl-test` 执行了 rollback 和再次迁移；最终 journal 条目为 `migrated`，`updatedAt` 从原来的 `2026-12-23T20:06:59Z` 变为 `2026-12-24T02:20:33.602Z`；占位目录与官方 marker 仍存在（未删除）；随后 10:46 新建的会话为 `wsl-exec-host`。
- [ ] **6. 多目录/发行版根目录/缺官方 bundle 的真机跳过场景**：本次真实 registry 中没有符合条件的待测 workspace；这些场景由 planner/core/row/route 与浏览器测试覆盖，真实 registry 未再构造。
- [x] **7a. CLI 读取同一 journal**：在 Windows 镜像运行 `DSH_HOME=C:\Users\andyz\.dsh node scripts/migrate.mjs list`，得到 14 行（全部 `migrated`）。
- [ ] **7b. CLI 队列在下次启动被消费**：未单独通过 CLI 入队并重启验证；面板 rollback/retry 已真机验证，CLI 入队与启动消费由自动化测试覆盖。

用户确认：在 `dsh-wsl-test` 中新建会话正常。用户原有 5 个会话在迁移/回滚前就已存在，header 为 `agentPreset: standard` + WSL UNC，并非 Layer A 的 `wsl` 会话；其中 `session-6843937f-8de6-44d0-a26b-539627f5a17e` 的 `GetNamedSecurityInfoW failed (Win32 1)` 可追溯到 2026-11-09 的旧日志，不是本次回滚/再次迁移产生。迁移和回滚按设计不改写旧会话；该边界已补充到中英文 `docs/LIMITATIONS` 与 `docs/MIGRATION`。用户决定保持“不改旧会话”的设计。

验证前的数据备份：`C:\Users\andyz\.dsh\storages\workspace.json.bak-layer-b-probe-20261224-042248` 与 `C:\Users\andyz\.dsh\data\dsh-plugin-wsl-env\workspace-migration.json.bak-layer-b-probe-20261224-042248`。

## 5. 已知限制与未覆盖项

1. **旧 pre-A `standard` 会话**：早于 WSL 预设、`agentPreset: standard` 且 cwd 为 WSL UNC 的会话不属于 Layer A；迁移/回滚不改写它们，仍可能触发宿主 `standard` 预设的 WSL UNC sandbox 错误。使用新会话；本次设计不重写它们（已文档化）。
2. **4 个既有客户端覆盖率下限**：`access-mode.js`、`access-prompt.js`、`remote-workspace-display.js`、`windows-paths.js` 的失败与本次改动无关，需要独立任务处理。
3. **真机跳过场景**：多目录/发行版根目录/无官方 bundle 未在真实 registry 构造；自动化测试覆盖。
4. **CLI 队列启动消费**：自动化测试覆盖，未单独做真实 Desktop 重启验证。
5. **旧 A `wsl` 会话工具执行**：header 保留已核对，但本次未重新发起工具调用。

## 6. 提交与后续

- 自动化测试提交：`8214161`（浏览器用例与 harness）。
- 自动记录提交：`03aef27`。
- 最终修复：`1b92d41`（pending/crash resume、bundle 缺失服务、notApplicable、host 大小写、真实 registry/崩溃续跑测试、rolledBack 再次迁移与 bundle 引导）。
- 本记录与 `docs/LIMITATIONS`、`docs/MIGRATION` 的 pre-A 会话说明为后续 docs 提交。
- 运行中的 Windows 镜像已与最终代码同步；最终代码没有在真机验证后继续变更。
