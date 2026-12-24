# 会话模式修复与类型提示 — 双语文档、自动化门禁与真机交接（2026-12-24）

- 状态：**Task 10 完成并收尾**。Task 10a/10c 双语文档与自动化门禁收尾、Task 10b 按用户确认关闭（已知样本缺口见第 4、5.1 节）均已记录；Task 6 真实 Host probe 通过，Task 10b 用户手动重启后有一次真实审计转换。Task 10b 的逐项 UI 渲染未全部单独留档，样本缺口已如实记录，不把 Task 6 真实 Host probe 当作 Desktop UI 逐项验收。
- 分支与代码：`feat/session-mode-repair`；基线 `7777166f feat: show mode overview in the WSL environment panel`；Task 6 真实 Host probe 的代码提交 `56b37225`（其记录提交 `4d347d04`）。`56b37225..7777166f` 只改 `client/`、`client.js`、`test/` 与 probe 记录，服务端 `src/` 与 `lib/` 未变，因此 Task 6 的 Host seam 证据仍对应该服务端代码；最终 Client 的显示以 Task 10b 的 Desktop 确认为准（第 4、5.1 节）。
- 版本：插件 `0.41.0`；Windows Desktop DSH `0.4.0-alpha.1`（`DeepSeek Harness.exe` FileVersion，ProductVersion `0.4.0.0`）；Windows 镜像 `package.json` 版本 `0.41.0`（`C:\Users\andyz\Documents\deepseek-harness\default-workspace\dsh-plugin-wsl\package.json`，文件时间 2026-12-24 14:26）。10a 未运行 `sync:windows`，也未重启用户正在运行的 Desktop DSH；Task 10b 准备阶段已运行 `pnpm run sync:windows`（exit 0），用户已手动重启（见 5.1）。
- 工作树：`/home/andy/Projects/dsh/plugins/dsh-plugin-wsl-env/.worktrees/session-mode-repair`

## 1. 自动化门禁

下表记录最终自动化门禁证据。`test:browser`、`check:preset-release` 与 `check:upstream` 在代码 `fdf6bd7e` 上实跑通过/按既有基线退出（见各行）；最终 Task 10c 的 docs/注释修正提交只改文档与配置注释，复跑了 `pnpm run build && pnpm test`（794/794）及 `lint:docs`/`lint:links`/`lint:requirements`，未改变 Client/服务端产物，因此未重跑浏览器套件或 upstream 检查。浏览器退出码 1 仅来自第 3 节三个未改动旧文件。

| 命令 | 结果 |
| --- | --- |
| `pnpm run build && pnpm test` | exit 0；style/packaging 17/17；相对链接 816 条 / 135 个文件、0 broken；requirements 32/38 行引用测试（6 行为既有允许项）；文档一致性 36 files / 18 pairs / 0 drift；语法 109/109 模块；构建产物 219 个匹配；`tsc --noEmit` 通过；单元测试 `794/794`（0 fail）。Task 10c 预收尾复跑。 |
| `pnpm run lint:docs` | exit 0；`36 files, 18 pairs, 0 drift(s)`。Task 10c 预收尾复跑。 |
| `pnpm run lint:links` | exit 0；`816 relative links checked in 135 files (10 at the root); 0 broken`。Task 10c 预收尾复跑。 |
| `pnpm run lint:requirements` | exit 0；`32/38 rows cite existing, gate-wired tests`（无单元测试的既有允许行：R14、R19、R20、R21、R22、R25）。Task 10c 预收尾复跑。 |
| `pnpm run check:preset-release` | exit 0；`preset-wsl`、`preset-wsl-exec-host` 与已发布 `@deepseek-ai/dsh-web-app@0.4.0-alpha.1` 快照一致（54 module rows resolvable）。最终门禁预检 `fdf6bd7e`。 |
| `DSH_UPSTREAM_DIR=/tmp/harness-040 pnpm run check:upstream` | exit 0；针对 `dsh 0.4.0-alpha.1` 的 upstream checkout `/tmp/harness-040` 通过（6 disabled rows、12 client slots、spawn 4/4、fsio 4/4、exec-host 9/9、upgrades 11/11）。10a 因默认 checkout 是 `0.3.0-rc.4` 的失败不再是最终状态。最终门禁预检 `fdf6bd7e`。 |
| `pnpm run test:browser` | 功能用例 54/54 通过，退出码 1 仅来自三个未改动既有文件的覆盖率断言（第 3 节），未降低 floor。最终门禁预检 `fdf6bd7e`；本次 docs/注释修正未重跑。 |

## 2. 真实 Host probe（复用 Task 6 证据）

- 证据记录：[2026-12-24-session-mode-probe.md](2026-12-24-session-mode-probe.md)。
- 运行时间：2026-12-24 14:27:28（Asia/Shanghai）；命令 `pnpm run probe:session-mode`；退出码 0；报告文件 `test/probe/session-mode-report.txt`（生成物，已忽略）。
- 关键输出（原文）：

```text
SESSIONMODE seam={"state":"active","reason":"agents.presetForObservation is wrapped; invalid sessions compose the target before mount"} cwd="\\\\wsl.localhost\\ubuntu\\home\\andy\\Projects\\dsh\\plugins\\dsh-plugin-wsl-env\\.worktrees\\session-mode-repair"
SESSIONMODE created="b0cfea8d-d417-4e13-b598-a378258c0417" header="standard" error=null
SESSIONMODE disposed live=false
SESSIONMODE reopened=true header="standard" recorded="wsl" composed="wsl" error=null
SESSIONMODE OK target=wsl header=standard
```

- 已验证：真实 DSH 0.4 Host 中修复 seam 发布 `active`；pre-WSL `standard` 会话被创建、释放后经真实 `resolveAgent` 重开，记录值（`presetForSession`）与组合 preset（`composedPreset`）均为 `wsl`，冻结 header 仍为 `standard`。这证明服务端修复语义，不证明 Desktop UI 的 badge、banner、侧栏/工作区标记或面板显示。
- 本探针只覆盖 pre-WSL `standard` host 会话在 WSL UNC 上修复到 A 的路径；更广的修复范围（有效/记录的 preset 触发、不合法已知 A/B、批准路径上的 B 修复、合法 A/B 的 mismatch 只标记）由 `session-mode-policy` / `session-modes` / `session-modes-route` 单测覆盖；Desktop 渲染的逐项验收未单独留档，按第 4、5.1 节的已知样本缺口处理。
- 隔离：探针使用临时 `DSH_HOME`（复制 `wslfs` probe profile 并 junction 运行时镜像），不触碰用户 `C:\Users\andyz\.dsh` 的 sessions、workspace registry、`storages` 或 `data`；首次未隔离试跑的残留空会话目录已确认并删除，详见 Task 6 记录。
- 10a **没有重新运行** `probe:session-mode`：检查 `tasklist.exe` 时用户的 Windows Desktop DSH 正在运行，而探针要求没有活动 harness（否则 CLI 会把参数交给活动实例而不启动探针）；本任务也禁止重启用户的 Desktop DSH。Task 6 的 seam 证据与服务端代码一致（见上）。
- 失败修复记录：Task 6 记录「初次运行失败与探针修正」两节（`createSession` 返回裸 Agent 无法释放；探针 `apply` 未返回导致 `wslAccessPolicy` 不可见）。最终探针 exit 0；失败时的 `.scratch/session-mode-boot.log` 为空，诊断走结构化日志。本次 10a 没有产生新的探针失败。

## 3. 浏览器覆盖率当前状态（既有基线）

2026-12-24 最终门禁预检（代码 `fdf6bd7e`，Task 10c 预收尾开始前）的 `pnpm run test:browser`：功能用例 54/54 通过，覆盖率 20 files / 91.5% lines / 84.0% functions，退出码仍为 1，且唯一失败来自 `after` 钩子的覆盖率断言——三个**未改动**的既有 Client 文件低于其既有下限：

- `client/access-prompt.js`：lines 80.8% < 85%
- `client/remote-workspace-display.js`：lines 78.1% < 99%
- `client/windows-paths.js`：lines 91.1% < 95%

本次会话模式新增/修改的 Client 文件均满足下限，未降低任何 floor。这是既有基线，不是本次回归。最终代码门禁预检（`fdf6bd7e`）已实跑 `test:browser`；本次最终 docs/仅注释修正不改 Client 产物，未再重跑。该既有覆盖率失败保留记录，不当作本次回归。

## 4. Task 10b Windows Desktop 手动验收（已按用户确认收尾）

2026-12-24，用户手动重启候选 Windows Desktop 并做了手动检查，随后明确接受当前验证结果以收尾。本文件留档的证据与边界如下；10a 没有打开任何用户会话或修改用户数据，10c 的只读检查也没有打开会话或修改任何文件。

- 备份与 `pnpm run sync:windows`（exit 0）已在 Task 10b 准备阶段完成（第 5 节）。
- Task 6 真实 Host probe 通过（第 2 节）：真实 DSH 0.4 Host 中 seam 为 `active`，pre-WSL `standard` 会话经真实 `resolveAgent` 重开后 `recorded=wsl`/`composed=wsl`，header 仍为 `standard`。这覆盖 legacy→A 的服务端修复路径，不是 Desktop UI 观察。
- 用户手动重启后，用户审计出现 `session-8feed721-8e80-4172-a911-49b4762b504f` 的 `wsl` → `standard`/`host` 自动修复（5.1）。
- 原本列出的四个样本已是有效模式，没有产生新转换（5.1）。

**已知样本缺口**：`Greeting`（`session-e6fe8f3d-4272-4336-9053-ed31a0158da2`）与 `列出文件`（`session-6843937f-8de6-44d0-a26b-539627f5a17e`）未在 Desktop 中单独打开，因此不声称其打开后的 UI（来源 badge、banner 等）已被观察。legacy→A 的修复行为由 Task 6 真实 Host probe 覆盖；这两个样本的 Desktop UI 观察保留为已知样本缺口。

原计划的其余验收项（会话头/侧栏/工作区标记、面板与迁移状态、当前会话 banner、A/B 不匹配、运行中 turn、kill switch、性能、诊断）未逐项单独留档；本文件只以本节与 5.1 的可核实证据为准。

## 5. Task 10b 样本与备份（只读检查结果）

检查时间：2026-12-24 15:4x（Asia/Shanghai）。只读取了每个会话 `session.v4.jsonl.zstd` 的第一行 header 与 `storages/workspace.json` / `data/dsh-plugin-wsl-env/workspace-migration.json`；没有打开会话内容，没有修改任何文件。检查时 `C:\Users\andyz\.dsh\data\dsh-plugin-wsl-env\session-mode-conversions.json` 不存在。

候选样本（workspace/title 取自 workspace registry；cwd 为 header 记录）：

| 类别 | 会话 ID | 工作区标题 | 记录的 preset | cwd | 说明 |
|---|---|---|---|---|---|
| `standard` + WSL UNC | `session-0e38a620-5377-44e3-a886-7b91c46fca41` | `dsh-wsl-test` | `standard` | `\\wsl.localhost\ubuntu\home\andy\test\dsh-wsl-test` | 该工作区已迁移到 B（占位），预期打开时转 A 并显示 A/B 不匹配 |
| `standard` + WSL UNC | `session-6ec743b0-694d-4b9a-8d3d-02b98661e98b` | `dsh-wsl-test` | `standard` | 同上 | 同类；另有 `session-6843937f-8de6-44d0-a26b-539627f5a17e`、`session-804d3ee9-af50-47c2-b122-f225f68a2354`、`session-a25fe5fc-3d6a-4473-8a67-6bcd1ccd2f06` |
| `standard` + B 占位 | `session-c325d96c-baa0-44cc-aadc-33b5c2457268` | `remote-wsl`（未登记在 `workspace.sessionIds`） | `standard` | `C:\Users\andyz\.dsh\data\client-ui-exec-host\workspaces\fab45fd6c628fc5b\remote-wsl` | 唯一 `standard` + B 占位会话；**未登记到 workspace registry**，UI 侧栏可能看不到；已登记的 `remote-wsl` 会话只有 `wsl-exec-host` |
| Windows 本地 | `session-2f90a1e3-fea8-4329-9e38-eaa2782f99bf` | `default-workspace` | `standard` | `C:\Users\andyz\Documents\deepseek-harness\default-workspace` | 非批准路径；该样本为 host，应保持 Windows 本地且不修复；若构造 A/B 会话则按矩阵修复到宿主 preset（见下一行） |
| 不合法 A 在未批准 Windows 本地 | `session-30a63c89-fa5e-4692-ba20-95520f8edd40` | `default-workspace` | `wsl` | `C:\Users\andyz\Documents\deepseek-harness\default-workspace` | `wsl`（A）在未批准 Windows 本地 cwd 上为不合法模式，按策略应修复到宿主 preset；另有 `session-5080e465-4268-4f9d-befd-d18c995f3559`（`zyty`）、`session-bfd1f16c-1f2c-4f51-afcd-bf1807c73008`、`session-f017da49-f291-453e-a5d0-aa971f6512da`、`session-8feed721-8e80-4172-a911-49b4762b504f`（`project1`） |
| 批准的 Windows 路径（WSL-on-Windows） | `session-dc6fff25-6adb-4bdf-85e6-9d06e8c54b07` | `aivspw` | `wsl` | `C:\Users\andyz\Projects\aivspw` | `profiles/desktop/cordis.patch.yml` 的 `auto-preset.config.wslWindowsWorkspaces` 含该路径；应显示 WSL-on-Windows 且不修复。同目录还有 8 个 `standard` 会话可验证「不修复」；该路径上的 B 会话按策略修复到 A（现有样本没有 B，需受控构造） |
| Windows 访问 | — | — | — | — | 当前 desktop profile 未配置 `windowsWorkspaces`，没有样本；若配置受控样本，host/A 应保留（`windows-access`/`wsl-a`），B 修复到宿主 preset |
| 迁移失败/跳过/已回滚工作区 | — | — | — | — | 当前 `workspace-migration.json` 共 14 条，全部 `migrated`（备份 `workspace-migration.json.bak-layer-b-probe-20261224-042248` 同样 14 条 `migrated`）；没有此类工作区样本 |

统计（485 个会话 header）：`standard` + WSL UNC 119 个；`standard` + B 占位 1 个；`standard` + Windows 本地 30 个；`wsl` + Windows 本地 6 个（其中 1 个是已批准 `aivspw` 的 WSL-on-Windows，5 个是未批准路径上的不合法 A）；`wsl-exec-host` + B 占位 55 个；`wsl` + WSL UNC 252 个；以及少量无 preset/其他 cwd。未发现 B 在 WSL UNC、B 在批准路径或 A 在 B 占位的样本。

备份位置（10b 打开样本前执行；不要备份整个 `.dsh`）：

- 所选样本的会话目录（如 `C:\Users\andyz\.dsh\sessions\--wsl.localhost-ubuntu-home-andy-test-dsh-wsl-test--\session-0e38a620-...\`，含 `session.v4.jsonl.zstd`）；只备份将打开的样本，不要批量打开 119 个旧会话。
- `C:\Users\andyz\.dsh\storages\workspace.json`
- `C:\Users\andyz\.dsh\data\dsh-plugin-wsl-env\workspace-migration.json`
- `C:\Users\andyz\.dsh\data\dsh-plugin-wsl-env\session-mode-conversions.json`（检查时尚不存在；10b 一旦触发修复就会生成，需在开始前与变更后分别记录）
- 若要执行 kill switch 测试：`C:\Users\andyz\.dsh\profiles\desktop\cordis.patch.yml` 与 `C:\Users\andyz\.dsh\cordis.patch.yml`（`repairLegacySessions` 的关闭/恢复改动；恢复后确认没有残留）。
- 10b 应记录每个备份的完整路径与时间；备份放在 `.dsh` 之外或确认 DSH 不扫描的目录。

## 5.1 Task 10b 真机证据与收尾记录（含已知样本缺口）

本节记录已核实的只读检查结果与用户手动重启后的审计；Task 10b 已按用户确认收尾，但 `Greeting`/`列出文件` 未在 Desktop 中单独打开，作为已知样本缺口。不做任何未经观察的 badge/面板渲染断言。

- **Task 6 真实 Host probe 已通过**：seam `active`，pre-WSL `standard` 会话经真实 `resolveAgent` 重开后 `recorded=wsl`/`composed=wsl`，header 仍为 `standard`（第 2 节；[2026-12-24-session-mode-probe.md](2026-12-24-session-mode-probe.md)）。
- **用户手动重启后的转换审计**：2026-12-24 只读检查 `C:\Users\andyz\.dsh\data\dsh-plugin-wsl-env\session-mode-conversions.json`，只有一个条目：
  - `session-8feed721-8e80-4172-a911-49b4762b504f`：`fromPreset: "wsl"` → `toPreset: "standard"`、`mode: "host"`、`state: "converted"`、`updatedAt: "2026-12-24T09:05:40.607Z"`（Asia/Shanghai 17:05:40）；cwd `C:\Users\andyz\sources\test\project1`。对应「A 在未批准 Windows 本地 → 宿主 preset」的修复路径。
  - 该会话的 header 仍为 `agentPreset: "wsl"`；日志中在该审计时间点追加了一条 `agent-preset/selected`（`agentPreset: "standard"`，事件时间 `09:05:40.597Z`）。该审计证明服务端修复在用户的 Windows Desktop 上实际运行并写入审计；不证明任何 UI 渲染。
- **原本列出的四个样本没有产生新的转换**（审计中没有它们的新条目；会话日志显示其有效/记录 preset 已合法）：
  - `session-0e38a620-5377-44e3-a886-7b91c46fca41`（`standard` + WSL UNC）：日志已有 `agent-preset/selected: wsl`，有效 A，无需修复。
  - `session-c325d96c-baa0-44cc-aadc-33b5c2457268`（`standard` + B 占位）：日志已有 `agent-preset/selected: wsl-exec-host`，有效 B，无需修复。
  - `session-dc6fff25-6adb-4bdf-85e6-9d06e8c54b07`（批准的 Windows 路径）：日志已有 `agent-preset/selected: standard`，有效 Windows，无需修复。
  - `session-2f90a1e3-fea8-4329-9e38-eaa2782f99bf`（Windows 本地）：header `standard`、无额外 selection，有效 Windows 本地，无需修复。
- **真正的旧会话候选（已知样本缺口；未在 Desktop 单独打开）**：
  - `session-e6fe8f3d-4272-4336-9053-ed31a0158da2`（`Greeting`，`dsh-plugin-wsl-env` 工作区）：header `agentPreset: "standard"`，无任何 `agent-preset/selected` 事件；cwd 为 WSL UNC。
  - `session-6843937f-8de6-44d0-a26b-539627f5a17e`（`列出文件`，`dsh-wsl-test` 工作区）：最后一次 `agent-preset/selected` 为 `standard`，cwd 为 WSL UNC。
  - 这两个会话未在 Desktop 中单独打开，审计中仍没有它们的条目；不声称它们转换后的 UI（来源 badge 等）已被观察。legacy→A 的服务端修复路径由 Task 6 真实 Host probe 覆盖（第 2 节），但这两个会话的 Desktop UI 观察保留为已知样本缺口。
- **Task 10b 收尾**：用户已在候选 Desktop 上手动检查并接受当前验证结果；除上述样本缺口外，本文件不添加未经留档的逐项渲染结论。

## 6. 本次确认的限制与决策（已写入双语文档）

- **自定义 `remoteWorkspaceStore` 不在模式识别契约内**：B 占位识别按路径后缀布局匹配——路径中包含 `\data\client-ui-exec-host\workspaces\<16-hex>\<name>` 或 `\remote-workspaces\<16-hex>\<name>` 段序列（大小写不敏感、斜杠归一化，不限定根目录）。不满足该布局的自定义 store 下的 B 会话可能被错误分类（例如判为 `invalid` 并指向宿主目标）；依赖自动修复时请让 store 保持该后缀布局。已写入 LIMITATIONS.zh.md / LIMITATIONS.md，并在 API、CONFIGURATION、README、CHANGELOG 与 REQUIREMENTS 中交叉引用。
- **修复响应形状与 revision**：`POST /api/wsl-env/session-modes/repair` 成功为 `{ ok: true, repaired, type, repair, reason? }`；当前成功路径固定 `repaired: true`，是否转换以 `repair.state`/`type` 为准；顶层 `reason` 在 `repair.reason` 存在时镜像同一值（可选）。`repair` 的 provenance/state 取自最终分类与转换审计；快照 `revision` 是 `officialBundleAvailable`、`autoRepair`、`policyAvailable`、`repairSeam`、`workspaces`、`sessions` 的 SHA-256（不包含 `generatedAt`）。`repair.state` 的 `running` 在类型声明中但当前快照/修复响应不返回（修复请求在途由客户端单独跟踪）；`repair.targetAvailable` 在 `pending`/`failed` 为当前可用性，在 `converted` 是由转换审计条目合成的 `true`（表示转换时的可用性，不重新检查，目标随后消失也保持 `true`；不写入审计），`none` 为 `false`。已写入 API.zh.md / API.md 与 DIAGNOSTICS。
- **旧「pre-A 会话保持原样」说法已替换，自动修复范围按源码修正**：LIMITATIONS/MIGRATION 现在说明修复依据是会话当前有效/记录的 preset（projection、`presetForSession`、header 或默认 preset），不限于 header 为 `standard` 的 pre-WSL 会话；不合法已知 A/B（A 在 Windows 本地/B 占位，B 在 WSL UNC/批准路径）也按 cwd 修复。`windowsWorkspaces`/`wslWindowsWorkspaces` 保留既有 host/A 会话，但 B 分别修复到宿主 preset/A；合法 A/B（即使与工作区类型不匹配）只标记 mismatch、不转换。运行中 turn、目标缺失、自定义 preset 不自动改写；`repairLegacySessions: false` 同时关闭自动修复与显式修复 POST。CHANGELOG 的 "existing sessions stay Layer A" 也已限定为既有 Layer A 会话。
- **浏览器覆盖率基线与 Lint**：既有三个未改动文件低于 floor 的现状记录在 MIGRATION 两个语言与本文第 3 节，不是本次回归；未降低 floor。
- **诊断**：`session.mode-seam`（active → ok、inactive → warn、unknown → info；独立 CLI 不可见）、审计路径 `$DSH_HOME/data/dsh-plugin-wsl-env/session-mode-conversions.json`、`repairSeam` 字段与常见失败（bundle 缺失、seam 不活跃、policy 缺失、运行中、审计写入失败）已写入 DIAGNOSTICS 两个语言。
- **依赖与产物**：未新增运行时依赖；未手改 `lib/` 或 `client.js`；无生产代码改动。

## 7. 未验证与后续

- **Task 10b 已按用户确认收尾**（第 4、5.1 节）；`Greeting`/`列出文件` 未在 Desktop 中单独打开，是已知样本缺口；legacy→A 由 Task 6 真实 Host probe 覆盖。
- **本次预收尾未重新运行 `probe:session-mode`**（用户 Desktop DSH 仍在运行，见第 2 节）；Task 6 的探针证据仍有效。`test:browser` 也未在本次 docs/注释修正重跑（见第 1、3 节）。
- **最终 Task 10c 收尾提交已完成**；代码门禁在 `fdf6bd7e` 实跑通过（见第 1、3 节），最终 docs/注释改动复跑 `pnpm run build && pnpm test` 与 docs 检查。`test:browser`/`check:preset-release`/`check:upstream` 不因 docs-only 改动重跑；这些门禁结果不是 UI 逐项验收证据。
- **`pnpm run sync:windows` 已在 Task 10b 准备阶段运行（exit 0），用户已手动重启并检查候选 Desktop**；见第 4 节与 5.1。
- **`cordis.patch.yml` 行注释已修正**：`wsl-session-modes` 与 `wsl-session-modes-route` 上方注释不再写着修复 seam/POST「added by the next task」，改为当前实现说明；仅注释改动。
- **已知样本缺口**：`Greeting`（`session-e6fe8f3d-4272-4336-9053-ed31a0158da2`）与 `列出文件`（`session-6843937f-8de6-44d0-a26b-539627f5a17e`）未在 Desktop 中单独打开；不声称其打开后的 UI 已被观察，legacy→A 由真实 Host probe 覆盖（5.1）。
- **10b 可用的不足样本**：没有已登记的 `standard` + B 占位会话；没有 `windowsWorkspaces` 配置；当前真实迁移 journal 没有 skipped/failed/rolledBack 工作区。A 在未批准 Windows 本地 → 宿主 preset 的修复已由用户打开 `session-8feed721` 产生审计（5.1）；但没有 B 在 WSL UNC、B 在批准路径或 A 在 B 占位的样本。这些类别已如实记录为无可用样本，不当作已验证。
