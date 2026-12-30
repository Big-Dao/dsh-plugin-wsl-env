# 诊断：doctor 与错误码地图

[English](DIAGNOSTICS.md)

本插件返回的每一种拒绝均对应明确的错误码。本页提供错误码与 `doctor` 检查项之间的映射：针对每个错误码，说明 `doctor`（通过 `pnpm run doctor` 或 `node scripts/doctor.mjs --json` 运行）是否覆盖其前置条件，以及由哪一个检查 ID 报告。各错误码的完整定义与修复方案见 [ARCHITECTURE.zh.md](ARCHITECTURE.zh.md#错误码)，本页重点阐述诊断入口与裁决契约。

## doctor 的裁决

`doctor --json`（`schemaVersion: 2`）以 `verdict: "ready" | "blocked"` 收尾：所有阻断项 ID 列于 `blockers`，按发行版汇总的明细位于 `distroVerdicts`。裁决遵守单一不变式：**仅 `fail` 构成阻断**。各项检查会根据**实际生效配置**（将应用加载的 profile 层叠加在出厂 preset 之上，具体读取来源与结果见 `config.effective` 检查）调整状态——例如缺少 `systemd` 仅在 `sessionSandbox: true` 时计为 `fail`，在 `auto`（回退至按命令隔离）与 `false`（显式关闭）下均计为 `warn`。主动关闭隔离不构成阻断：当所有执行面都关闭沙箱（`sandbox: false` 且 `sessionSandbox: false`）时，沙箱检查发出醒目的 **warn**（提示 `UNCONFINED`）并跳过围栏冒烟测试，不会阻断使用。

`verdict: ready` 代表本次执行涵盖的所有检查在目标发行版与选定作用域下均通过（不代表后续每条用户命令均不会失败）。人类可读输出在 READY 之后追加一行反馈引导（仓库链接，仅文案，**不收集任何遥测**）；BLOCKED 时不出现，那里只有修复建议。冒烟测试（`functional.exec`、`functional.sandbox`、`functional.fs`）直接验证帧 I/O、受限围栏与批量 substrate 通路。其中 `functional.exec` / `functional.fs` 验证 shell agent；若 `auto` 或 `native` 选中原生二进制，`functional.native` 会复验同一 EXEC 与 FSB 链路（此时 shell agent 作为回退路径，仅在缺少 GNU `find -printf` 时降级为告警并提示安装 `findutils`，除非配置锁定 `shell` 或两个后端均失败）。前置条件失败的冒烟测试记为 `skipped` 并指明阻断项；`skipped` 不构成阻断。对于因 `wsl.exe` 超时或并发冷启动卡顿导致的未确定读取，doctor 在自动重试一次后记为 `unknown`（在详情中注明传输抖动）；`unknown` 不构成阻断，也不等同于配置损坏（例如 `/etc/wsl.conf` 读取超时仅表示该次读取失败），重新运行 doctor 即可获取确定结论。

`config.migration` 检查读取 `$DSH_HOME/data/dsh-plugin-wsl-env/workspace-migration.json` 中
的一次性 Layer B 迁移日志：没有日志时报告 `info`；日志不可读，或存在 `skipped` /
`failed` / 未解决的 `pending` 工作区时报告 `warn`；其余情况报告 `ok`。详情包含已迁移、
已跳过、已失败、已回滚的计数（存在待处理项时追加 `pending` 计数），以及至多三个
跳过、失败或待处理工作区的原因；补救建议指向 WSL 环境面板与
`dsh-wsl-migrate retry <workspaceId>`。迁移只在启动时自动执行一次，不会自行重试跳过
或失败的工作区；详见 [MIGRATION.zh.md](MIGRATION.zh.md#layer-b-迁移)。

`--fix` 会在修复完成后执行闭环复检：每项修复动作后均重新探测对应状态，原地更新受影响检查项的修复后结论并重算总裁决（`ready` 或剩余阻断项）。复检同样遵循抖动重试策略；若复检仍未获得应答，`fix.*` 行记 `unknown`（不再把空读取误判为已清零），`runtime.scopes` 同步记 `unknown`，`agent.cache` 则保留修复前裁决直到重新读取成功。修复失败时，对应 `fix.*` 行会在尾部附带命令末尾输出摘要；握手探测等待 15 秒 HELLO（传输抖动重试一次，确定性失败立即报错）。
自动修复仅覆盖插件自有状态（清理过期 scope 与清理不可执行的 agent 缓存并重探握手）；`--fix-owned` 严格限定为这两类安全操作且不得与 `--install` 或 `--install-only` 同用。`--install-only` 仅以 root 权限安装 bubblewrap 软件包，不附带其他软件包、`session.linger`、Windows git `safe.directory` 或 scope/缓存清理（侧边栏「安装 bubblewrap」使用的就是它）。在 `--fix` 且不带 `--fix-owned` 时，确认后还会为正在运行 systemd 的发行版启用用户级 `session.linger`（`fix.linger`，运行 `loginctl enable-linger` 并复检）及添加 Windows git `safe.directory`（`fix.git-trust`）；需要修改宿主机或发行版核心配置（`.wslconfig`、`/etc/wsl.conf`、WSL 1 升级或安装发行版）的条目永不自动执行，仅在 `remedy` 中给出命令。

传入 `--bundle <path>` 可导出仅含检查报告、版本号与生效配置的本地 JSON 文件（不含文件内容、环境变量或任何遥测数据），供排障附件使用；加传 `--redact` 会把家目录与 DSH 路径替换为 `<redacted-*>` 占位符。写入通知与交互确认均输出到 `stderr`，保持 `--json` 的 `stdout` 纯净可机读。

## 三个入口

doctor 通过三个入口输出同源报告；**设置 → WSL 环境** 页面经专用状态路由提供快速摘要与完整只读诊断，仅当完整诊断检测到可修复的插件自有状态时，才允许单独触发 `--fix-owned` 插件状态修复。页面顶部的「插件版本」卡片独立读取已安装与运行中版本，并通过宿主插件管理器执行一键升级（详见 [CONFIGURATION.zh.md](CONFIGURATION.zh.md) 中的 `wsl-plugin-update`）。

- **独立 CLI**——`node scripts/doctor.mjs [distro] [--all] [--json] [--quick] [--sections host,sandbox,session,conf,net,agent] [--probe-timeout <毫秒>] [--wsl <路径>] [--cmd <路径>] [--fix] [--fix-owned] [--install] [--install-only] [--yes] [--read-only] [--bundle <路径>] [--redact] [--locale <标签>]`
  （与 `--help` 输出保持逐字一致）。
  这是最底层的权威入口：不加载任何 peer 依赖或宿主服务，即使插件运行时本身出现故障也能独立启动。实现拆分为 `scripts/doctor/*.mjs` 纯模块，仅导入无 peer 依赖的 `lib/` 工具；原处于 `lib/index.js` 的配置辅助函数已内联到解析模块，并由 `test/doctor.test.mjs` 保证与主导出一致。发行版侧查询拆成两组批量脚本执行：纯读取合入一次 `wsl.exe`，`systemd` 类命令合入另一批并分别包裹 `timeout`，将单发行版启动开销降至 quick 约 2 次、full 约 8 次；修复后的复检与软件包安装则独立执行以免相互阻塞。`--probe-timeout <毫秒>` 限定单次批量探针超时（默认 60 秒；遇抖动重试一次的最坏总耗时为 `2T + 2s`）。退出码含义：`0` 表示 `ready`，`1` 表示 `blocked`，`2` 表示参数组合被拒绝（如 `--read-only` 配 `--fix`/`--install`/`--install-only`、`--fix-owned` 配 `--install`/`--install-only`，或部分分区运行搭配 `--fix`）。
- **`/wsl-doctor` UI 命令**——在对话输入框运行 `/wsl-doctor [quick|full|<分区>] [--distro <名称>]`；由宿主机命令面直接派生独立 doctor CLI，并将结构化结果直接呈现在界面上，不写入模型上下文、不消耗 token。**设置 → WSL 环境** 页面调用同源检查：每行提供 **快速检查**（对应 `quick` 范围）与 **完整诊断**（完整只读检查）两个入口；仅当完整诊断检出残留 scope 或损坏的 agent 缓存后，才出现独立的 **修复插件状态** 按钮并在执行后复检（始终返回修复前后对照结果，绝不安装包或修改用户配置）；结果出现后各按钮仍可重复触发。每行卡片展示上次检查时间、触发来源（手动或页面加载后台复核）、各状态计数及分区分布，展开后按分区分组展示已执行检查的详细依据与补救步骤（quick 模式下未运行项仅汇总提示需完整诊断的数量）。最近一次结果持久化于 `$DSH_HOME/cache/dsh-plugin-wsl-env/status.json`（默认回退至 `~/.dsh`）：页面加载时仅对运行中发行版执行后台快速复核，绝不覆盖「完整诊断」或「修复」结果；后台复核失败时按实测状态更新快检记录。同发行版同类型检查在途时自动复用，在途期间「刷新」按钮禁用。支持按行「清除」或头部「清除全部」（经 `DELETE` 仅清理本地缓存，不拉起或探测发行版）。在无命令注册表的部署（headless、ACP）中 `/wsl-doctor` 为空操作，此时请直接使用独立 CLI。未指定 `--distro` 时，命令会先尝试从当前工作目录解析发行版；若解析失败（如打开的是 Windows 目录），则交由生效配置决定——由于默认配置为 `auto`，将扫描全部已安装发行版（多发行版机器可能耗时数分钟）。因此命令面为子进程设置了总时限（解析出单一发行版时 120 秒、未解析出时 60 秒），并按 `2T + 2s < 预算` 计算 `--probe-timeout`，使卡住的探针能及时降级为 `unknown` 并提示如何通过 `--distro` 收窄范围，而非整次运行挂死后被静默强杀。
- **`wsl_doctor` 模型工具**——调用进程内 `doctorReport()` 并融合运行中共享/常驻 agent 的实时健康状态。采用异步子进程采集，支持工具取消信号立即终止子进程，并在 2 分钟总预算后附带有限管道排空窗口确保按时返回。这是唯一依赖插件模型通道的入口；怀疑插件运行时本身异常时，请使用 `/wsl-doctor` 或独立 CLI。

面板的多语言呈现分两层处理：客户端界面文案通过宿主 `locale` 服务跟随应用语言切换；doctor 每项检查的标题、详情与修复建议则在**产出侧**通过 `--locale` 驱动 `locale/doctor/checks.json`（英文模板匹配模式 + 中文译文渲染，`{param}` 保留动态参数）本地化后交由面板渲染。命令行参数、路径及配置键（如 `wsl.exe`、`socketIsolation`、`~/.local/lib/dsh-wsl/agent`）保持原文；未命中模式的条目安全回退为英文原文。模型工具入口始终不传 `--locale`、保持英文。内置支持中文与英文，其余语言回退为英文。切换应用语言后，已有缓存保持检查当时的语言，重新运行检查即可刷新语言；展开后的检查详情以分区对齐表格展示本地化标题、状态提示与悬停说明，失败和告警条目按色高亮。

`quick` 模式在单次合并探测中携带可选工具检查（`tools.rg`、`tools.git`、`tools.inotifywait`；`rg` 同时探测 `rg --version`，缺失时记为 `warn`，版本低于 14.0.0 时也记为 `warn`，详情说明 Layer B 守护进程会按需引导固定 ripgrep 1.18.0，`bootstrapRipgrep: false` 可要求使用发行版自带 `rg`，而 Layer A 仍直接调用发行版 `rg`）、用于无头 `dsh-exec-host` 守护进程的 `tools.node` 版本核验（`^24.22.3 || >=26.13.1`；普通插件路径不依赖发行版内 Node 时记为 `info`，不匹配范围时记为 `warn`；两者都说明 `environment-wsl` 会按需引导固定 Node 24.22.3，`bootstrapNode: false` 可要求使用发行版自带二进制）以及 `git.credentials`（检测发行版内 Windows `.exe` / `/mnt/...` 凭据助手是否在受限 interop/socket 下不可达，或 `~/.ssh` 是否被 `denyReads` 隐藏；按实际隔离姿态记为 `warn`/`ok`/`info`），隶属 `host` 分区，以便在模型首次执行搜索或推送前即暴露相关风险。

有两个检查按执行环境本身而存在：`session.preset-seam` 报告 `auto-preset` 能否包装宿主的 `agents.createSession`；`session.mode-seam` 报告 `session-modes` 的预挂载修复 seam 是否已包装 `agents.resolveAgent`、`resolveObservedAgent` 与 `presetForObservation`。两者都是宿主进程状态，独立 CLI 看不到；命令、面板与模型工具会在报告里合并这些行。CLI 报告中缺少某行表示“子进程观察不到”，不是“seam 正常”。

`peers.versions` 检查随执行环境而异。宿主机加载链接插件时会按声明投影同一份安装版本，而独立 Node CLI 早前会一路向上穿透到旧 `node_modules` 导致误报版本不匹配。当前查找会在声明该 peer 的首个包位置（即插件自身）停止；应用内入口（面板、`/wsl-doctor`、`wsl_doctor`）还会通过 `DSH_WSL_DOCTOR_PEERS` 传递宿主实际解析的版本映射（该变量存在即作为权威依据，未解析出的 peer 标记为 unchecked，不再回退读取本地旧副本）。

### 生效的 provider（仅应用内）

热更新或运行中重组组合（HMR 升级，见 [UPSTREAM-SERVICE-SWAP.md](UPSTREAM-SERVICE-SWAP.md)）时，三个根级接管服务（`subprocess`、`fs`、`directoryPicker`）可能因旧服务暂未释放而延迟接管。独立 CLI 看不到宿主内存服务，因此仅有应用内入口会追加 `providers.takeover` 检查行：三个均为本插件类时报 `ok`，仍有随包默认类占用时记 `warn` 并提示等待释放或重启应用。未包含上述服务的上下文不显示此行。

### `environment` 注册表（仅应用内）

官方 `ctx.execHosts` 的随包默认传输未加沙箱（直接以宿主/执行进程权限读写运行，见上游 `docs/subsystems/exec-host.md`）。若当前组合挂载了该注册表而尚未配备受限 WSL 传输，工具 I/O 可能绕过 `bwrap` 围栏。仅应用内入口会追加 `environment.unconfined` 行：检测到未受限挂载时记 `warn` 并提示移除该 bundle 或等待受限 `environment-wsl` 传输接入；未挂载时隐藏该行。

当 Session 选中了受限 WSL execution host 时，`wsl_doctor` 还会按该 Session 的 Agent 可见的范围检查已注册工具集：`exec-host.tool-surface`（`warn`）列出在该选择下会以 `HOST_UNSUPPORTED` 失败的所有未声明 `ToolDefinition.host` 的工具——内置仅本地工具（`document_*`、`present`、`lsp`、`pwsh`、`load_workspace_dependencies`，扣除本插件已桥接为 `host: 'independent'` 的那些）以及其他任何工具（第三方或内置），并给出出路——把 Session 切回本地主机、这些工具改用 `preset-wsl` 的 Layer A 路径，或为自己维护的插件中的工具声明 `host: 'independent' | 'bound' | 'explicit'`。`exec-host.ptc-runtime`（`warn`）在 `run_code` 已注册、选中受限 WSL host 且 `ptc-runtime-wsl` 未激活时提示：上游将该工具声明为 bound，但程序本体会在宿主运行时执行、嵌套工具调用却指向执行主机，因此 `run-code-guard` 在 WSL execution-host 会话对其 fail-closed；出路是改用发行版内 `bash`、切回本地主机或 `preset-wsl`（Layer A），或挂载 `ptc-runtime-wsl`。`ptc-runtime-wsl` 激活时不出现该行，因为此时 `run_code` 已在发行版内运行。未选中 WSL host、或工具集只含 bound/independent/explicit 工具时不出现 `exec-host.tool-surface` 行。本地工作区不是 WSL 路径时，`wsl_doctor` 还会从选中的 WSL host 解析 distro：默认 `wsl-<distro>` handle 或 host 的 displayName 提供名称；无法命名 distro 的自定义标签仍要求显式传 `distro`。详见 [EXEC-HOST-TOOLS.zh.md](EXEC-HOST-TOOLS.zh.md)。

## 地图

类别图例：

- **environment**——doctor 负责探测的运行环境状态；只要 doctor 检查通过即可保证前提就绪。
- **policy**——按具体调用参数动态判定（沙箱隔离边界、发行版范围边界）；doctor 仅验证配置形态正确，具体允许或拒绝由每次调用实际决定。
- **data**——调用方传参或数据的瞬时状态；不涉及持久前置环境，因此不对应任何 doctor 检查项。

| 错误码 | 类别 | 对应 doctor 检查 | 说明 |
|---|---|---|---|
| `SANDBOX_UNAVAILABLE` | environment | `sandbox.bwrap`、`sandbox.bwrap-usable`、`sandbox.deny-reads`（探测失败或输出不完整）、`functional.sandbox` | 请求的沙箱隔离无法强制生效：缺少可用的 `bubblewrap`、配置的 `socketIsolation` 探测无法返回结果，或 `denyReads` 名单解析失败（读取不到发行版路径事实或返回行数与配置项数不符）；请修复发行版访问状态或清空 `denyReads` |
| `FS_SANDBOX_DENIED` | policy | `functional.sandbox`（验证围栏形态） | 文件权限策略拒绝了写入，或被受限常驻 agent 的内核挂载表拦截 |
| `SANDBOX_INVALID_ROOT` | configuration | `sandbox.grants`（`writableRoots` 语法与按发行版的物理目录核验）、`sandbox.deny-reads`（名单格式、违规条目及与 `writableRoots` 重叠校验；`additionalWritableRoots` 与工作区物理判定在首次使用时检查） | 额外可写目录配置格式错误、指向跨环境路径或未通过物理目录存在性校验；或 `denyReads` 名单覆盖了工作区或某个 `writableRoots` 条目；或遮蔽条目未通过内核核对（位于大小写不敏感文件系统上，或发行版缺少校验能力）。不合规范的名单条目（UNC、盘符或相对路径）会在配置行启动与 `doctor` 检查中标出。可写根按发行版解析（`writableRootsByDistro` 覆盖共享 `writableRoots`），某发行版缺授权目录时 `doctor` 的 `sandbox.grants` 报 blocker（裁决 `blocked`） |
| `FS_OUTSIDE_DISTRO` | policy | `config.effective`（生效的 `distro` 值） | 配置固定为特定发行版且启用隔离时，目标路径指向另一发行版共享；或变更请求携带的沙箱策略工作区归属另一发行版 |
| `FS_READ_DENIED` | policy | —（每次调用按物理路径动态判定；配置同步与前置开关见 `sandbox.deny-reads`） | 该路径被 `denyReads` 名单隐藏：属于操作者配置策略，每次调用按物理路径实时比对，doctor 无法预先判定；具体含义与解除方式见 [ARCHITECTURE.zh.md](ARCHITECTURE.zh.md#错误码) |
| `FS_PERMISSION_DENIED` | data | — | 发行版返回常规权限拒绝（`EACCES`/`EPERM`，与沙箱只读挂载导致的 `FS_SANDBOX_DENIED` 区分） |
| `FS_IO_ERROR` | environment | `distro.reachable`、`distro.disk`、`host.disk`、`agent.handshake`、`agent.home-writable`、`functional.exec`、`functional.fs` | 兜底 I/O 故障：常驻 agent 失联、发行版无响应、磁盘空间耗尽或路径无法映射 |
| `FS_NOT_FOUND` | data | — | 目标路径不存在（常规缺失响应） |
| `FS_NOT_REGULAR_FILE` | data | — | 在要求普通文件的操作中遇到了目录、符号链接或设备节点 |
| `FS_NOT_DIRECTORY` | data | — | 对非目录路径发起列目录操作 |
| `FS_NOT_TEXT` | data | — | 文件内容非有效 UTF-8 文本 |
| `FS_TOO_LARGE` | data | — | 文件体积超出本次调用携带的字节上限 |
| `FS_ABORTED` | data | — | 调用方通过中止信号主动取消了操作 |
| `FS_NOT_OBSERVED` | data | — | 受守卫的新建操作指向已存在但此前未读取过的文件 |
| `FS_STALE_VERSION` | data | — | 调用方持有的文件版本已过期；需重新读取后重试 |
| `FS_EDIT_NOT_FOUND` | data | — | 字面文本替换未找到匹配内容 |
| `FS_AMBIGUOUS_EDIT` | data | — | 字面文本替换命中多处匹配 |
| `FS_PATCH_MISMATCH` | data | — | patch hunk 与目标文件当前内容不再匹配；需按新内容重建 hunk |
| `FS_SAME_TARGET` | data | — | move 的源与目的地解析为同一文件 |
| `AgentUnavailableError` | environment | `agent.handshake`、`agent.native`、`agent.cache`、`agent.home-writable`、`functional.exec`、`functional.native` | 执行层的复活预算耗尽；具名状态会说明 |

agent 的结构化 FS 原因（`notfound`、`notdir`、`perm`、`loop`、`stale`、
`io`）在 `lib/fsio-agent.js` 映射到上表各码；线上方言本身见
[AGENT-PROTOCOL-V7.md](AGENT-PROTOCOL-V7.md)。

## 会话模式修复

`wsl-session-modes` 行分类每个可见工作区（A/B/Windows/混合）与会话（A/B、pre-WSL 旧会话、需修复、Windows 访问、WSL-on-Windows、Windows 本地、其他、未知），并在打开/解析时修复不合法模式：判断使用会话的有效/记录 preset（projection、`presetForSession`、header 或默认 preset）与 cwd，不只看 header 是否为 `standard`。需要修复时在 agent 挂载前组合目标 preset：pre-WSL host 按 cwd 转到 A/B；不合法的已知 A/B 按 cwd 校正；`windowsWorkspaces`/`wslWindowsWorkspaces` 保留 host/A 会话，B 分别修复到宿主 preset/A。合法 A/B 会话（包括与工作区类型不匹配的）不转换，只在快照 `mismatch` 与 UI 标记中体现。快照（`GET /api/wsl-env/session-modes`，字段见 [API.zh.md](API.zh.md#会话与工作区模式)）给出每个会话的 `repair` 来源（`needed`、`target`、`targetAvailable`、`state`、`from`/`at`/`reason`）与 `repairSeam`，是 UI 标记与排障的依据。其中 `repair.targetAvailable` 在 `pending`/`failed` 是当前可用性，在 `converted` 由转换审计条目合成 `true`（表示转换时的可用性，不重新检查，目标随后消失也保持 `true`；不写入审计），`none` 为 `false`。

转换审计位于 `$DSH_HOME/data/dsh-plugin-wsl-env/session-mode-conversions.json`（`version` 1；按会话 ID 记录 `fromPreset?`、`toPreset`、`mode`（`wsl-a`/`wsl-b`/`host`）、`state`（`converted`/`failed`）、`reason?`、`updatedAt`；原子写入）。版本不符或文件损坏按“无审计”处理；转换成功但审计写入失败时日志会记录告警，快照无法显示 `converted` 来源（会话已有效，不再需要修复）。

`session.mode-seam` 检查由应用内入口追加：active → ok，inactive → warn（带更新插件/Host 并重启的补救），unknown → info；独立 CLI 看不到宿主进程内的 seam，缺行不等于正常。

### 常见失败

| 观察 | 含义 | 处理 |
|---|---|---|
| `repairSeam.state` 为 `inactive`；doctor `session.mode-seam` 为 warn | 宿主 `sessionController.agents` 未暴露 `resolveAgent`/`resolveObservedAgent`/`presetForObservation`，或包装失败、`session-modes` 行已卸载 | 更新插件/Host 使 seam 可用后重启；修复 POST 返回 `SEAM_UNAVAILABLE` |
| `repairSeam.state` 为 `unknown`；doctor 为 info | `session-modes` 行尚未在本进程安装 | 确认 profile 已加载该插件行；独立 CLI 看不到属正常 |
| `policyAvailable: false` | `wslAccessPolicy`（由 `auto-preset` 提供）不可用，访问例外与宿主 preset 不可判定 | 恢复 `auto-preset` 行并重启；修复 POST 返回 `POLICY_UNAVAILABLE`，需要策略判定的修复不会发生 |
| `repair.targetAvailable: false` 或 `repair.state: failed` | 目标 preset 缺失，或 B 目标在官方 Execution Host bundle 未启用时不可用；`reason` 给出具体原因（如 `B unavailable: official Execution Host bundle is not enabled`） | 启用官方 bundle 或加载目标 preset；修复 POST 返回 `TARGET_UNAVAILABLE` |
| 修复 POST 返回 `RUNNING`（409） | 会话有未结束的 turn；修复不会切换运行中的 turn | 等 turn 结束后重开或重试 |
| `autoRepair: false`；修复 POST 返回 `AUTO_REPAIR_DISABLED` | `repairLegacySessions: false`（kill switch；同时关闭自动修复与显式修复 POST） | 恢复为 `true` 并重启；期间旧会话显示待修复/自动关闭提示 |
| 修复 POST 返回 `SESSION_NOT_FOUND`、`RESOLVE_FAILED` 或 `REPAIR_FAILED` | 会话不存在、解析失败或无 header、解析后仍无效 | 检查会话是否仍存在、目标 preset 与 Host 日志 |
| 会话已有效但 `repair.state` 为 `none`，没有“旧会话已转”来源 | 转换审计缺失或写入失败（日志有 `session-modes` 告警） | 检查 `$DSH_HOME/data/dsh-plugin-wsl-env/session-mode-conversions.json` 的目录与权限；已有效的会话不会再被修复 |

## doctor 绿但调用仍失败

那是 **policy** 与 **data** 类别在正常工作：doctor 无法预测取决于调用而非
机器的拒绝。配置的 `socketIsolation` 探针失败是 doctor 不预检的
environment 类拒绝：命令会点名档位与补救，`pnpm run probe:sandbox` 是验证。
配置的 `denyReads` 名单在 `sandbox.deny-reads` 下预检三行同步、命令面前置开关、探测可达性与大小写不敏感挂载拒绝，并以 **warn** 提醒潜在的 `SANDBOX_UNAVAILABLE` / `SANDBOX_INVALID_ROOT`；由于这些问题在预设层面只作提示而不阻断启动（若路径是在 60 秒 TTL 缓存过期后才被替换成 `/mnt` 符号链接，或工作区本身落在名单目录内），运行时命令仍会按设计失败关闭并给出具名补救。此外若某项**environment** 类错误码反复出现而 doctor 全绿，那是缺陷——附上
`doctor --bundle` 输出提报
（[setup report](https://github.com/Big-Dao/dsh-plugin-wsl-env/blob/main/.github/ISSUE_TEMPLATE/setup_report.yml)
会携带它）。

还有一条不是失败，只在应用日志与 `sandbox.deny-reads` 里可见：`wsl-shell` 行带着非空名单启动、却没有同时设
`interopVisibility: masked`（或 `disabled`）与 `socketIsolation: strict` 时，会记一条 warn
（`wsl-shell: denyReads is set, but the list does not hold for commands`），`doctor` 也会以 `warn` 点名缺的是
哪一个。此时名单对命令面不成立——命令仍可经 Windows 程序读发行版文件——处理办法见
[CONFIGURATION](CONFIGURATION.zh.md#hidden-paths-denyreads)。
