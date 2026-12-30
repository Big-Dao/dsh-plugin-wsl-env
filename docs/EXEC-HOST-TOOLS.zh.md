# Execution host 工具面：选中 WSL 主机后哪些工具会真正过去

[English](EXEC-HOST-TOOLS.md)

状态：基于 DSH `0.3.0-rc.1` 的审计，2026-12-14。

`exec-host-policy` 不会把每个工具都搬到选中的主机。它只改写声明了
`host: 'bound'` 的条目；省略 `host` 的条目是本地工具，选中远端后会在 policy
之前以 `HOST_UNSUPPORTED` 拒绝。`host: 'explicit'` / `'independent'` 不接收目标
机器，在选择任何主机时都能运行。判定逻辑见上游
[`packages/core/tools/src/pipeline.ts`](https://github.com/deepseek-ai/deepseek-harness/blob/dsh-v0.3.0-rc.1/packages/core/tools/src/pipeline.ts)，
工具侧声明见
[`packages/core/tools/src/contracts.ts`](https://github.com/deepseek-ai/deepseek-harness/blob/dsh-v0.3.0-rc.1/packages/core/tools/src/contracts.ts)。

## 会随主机走的工具

| 工具 | 上游位置 | 选中 WSL 主机后 |
|---|---|---|
| `bash` | `packages/shell/tool-bash` | 在发行版内执行 |
| `read`、`write`、`edit`、`apply_patch`、`read_image` | `packages/fs/tool-fs` | 读写发行版文件系统 |
| `glob`、`grep` | `packages/fs/tool-fs-search` | 在发行版内搜索 |
| `run_code` | `packages/core/tool-registry-ptc` | 经 `ptc-runtime-wsl` 在发行版内执行（该行未挂载时被拒绝） |

这正是 WSL execution-host 示例覆盖的核心工具集。`check:upstream` 的 Leg 8
会读取上述源码并要求 `host: 'bound'` 仍在；上游若把其中任何一个改成仅本地，
门禁会失败并指向本文。

## independent 工具

不碰目标机器的工具——提问、todo、jobs、skill、web search/fetch、workflow、
goal、schedule、subagent、team、session 列表/控制、plan mode、Cordis 工具、
插件市场等——通常声明 `host: 'independent'`，在任何主机选择下都继续工作。
它们能运行不代表选中的主机可用，只是不消费主机。

## 仅本地工具

随包 preset 中这些工具在上游**没有**声明 `host`。右列是挂载了本插件 Layer B 各 row
（含 `run-code-guard`）的 Session 选中 WSL 主机后得到的行为：

| 工具 | 选中 WSL 主机后的行为 |
|---|---|
| `document_convert`、`document_recalculate` | 默认可用：`run-code-guard` 以 `host: 'independent'` 注册并包装 `execute`，校验输出位于 `officeKit.outputDirectory` 内后映射为 `/mnt/<drive>/...`，再经 exec-host daemon 确认文件可见可读且字节数一致。解析仍由 Windows 宿主 OfficeKit 完成；盘符被遮蔽/不可读、输出非盘符路径、WSL 会话传入显式宿主输入时 fail-closed |
| `document_render` | 可用：`run-code-guard` 以 `host: 'independent'` 注册它，经路由后的 `ctx.fs` 访问发行版文件 |
| `present` | 可用：桥接方式同 `document_render` |
| `enter_worktree`、`exit_worktree`（挂载 `tool-worktree` 时）与 `ctx.worktrees` / 预启动工作树 UI | 可用：`run-code-guard` 提升 `enter_worktree` / `exit_worktree` 并桥接 `ctx.worktrees`（`inspectSource`、`baseBranches`、`create`、`enter`、`exit`、`readMissing`、`restore`、`continueInProject`、`refuseHostInWorktree`、`removeCheckout`）；Git 经 exec-host daemon 在发行版内运行，worktree 池保持在当前远程工作区仓库的 `.agents/worktrees` 内，本地占位符以虚拟子路径 `<localRoot>/<pool>/<branch>` 与发行版 POSIX 路径同步通过 `workingDirectory.set` 原子切换并写入 `plugin:worktree/created` / `entered` 记录（Windows 盘上不创建额外目录）。创建与恢复需要写权限（只读会话拒绝）；本地/Layer A 保留上游原实现，非 WSL 主机继续拒绝。 |
| `lsp`（Layer B preset 已挂载 `lsp-wsl` 组时） | 可用：上游 `dsh-lsp` / `dsh-lsp-stdio` / `dsh-tool-lsp` 在隔离组内，插件的 `lsp-fs-wsl` 与 `lsp-subprocess-wsl` 适配器把工作区占位路径（含 worktree 子路径与 `run-code-guard` 透传的 `host.cwd`）映射为发行版 POSIX 坐标，经 exec-host daemon 只读读取源文件，并用 `wsl.exe` + `bwrap`（只读根、私有可写 `/tmp`）在发行版内启动语言服务器；非 WSL 主机继续拒绝。默认配置 `clangd` 与 `typescript-language-server`（裸命令按发行版 PATH 解析，需在发行版内安装；可在 profile 中修改该组 `servers`）。`environment-wsl-config` 暴露的 `wslEnvironmentPolicy` 与共享的 `lsp-confinement` 缓存会把 `interopVisibility`、`networkIsolation: none`、`denyReads` 与 `socketIsolation`（含 `Balanced` / `Strict` 姿态）完整镜像到 `lsp-fs-wsl`（拒绝读取及指向被遮蔽目标的符号链接，返回 `FS_READ_DENIED`）与 LSP `bwrap` profile（跳过私有 `/tmp` 下路径；掩蔽未解析、过期或探测失败时 fail-closed） |
| `pwsh`（WSL preset 已禁用） | `HOST_UNSUPPORTED` |
| `load_workspace_dependencies`（Desktop 工具挂载时） | `HOST_UNSUPPORTED`；返回的是 Windows 本机内置运行时，不适合 WSL 执行主机 |
| `terminal_*`、`user_terminal_*`（上游同样未声明 `host`） | 可用：桥接为 `host: 'independent'`，经路由后的 `subprocess-wsl` / `sandbox-wsl` 运行 |
| `timeline_*`（`@deepseek-ai/dsh-timeline`，上游同样未声明 `host`） | 可用：`run-code-guard` 在 WSL 执行主机上将其提升为 `host: 'independent'`（含加载前已全局注册的条目，经 `ToolsService.selectBaseRoot` 覆盖）；非 WSL `ssh-*` 继续拒绝，上游补齐 `host: 'independent'` 后自动退让 |

`run_code` 在上游声明了 `host: 'bound'`，但程序本体始终在 Host 进程持有的 `ctx.ptcRuntime`
中运行，因此仅凭选中 WSL 执行主机，只有嵌套工具调用会进入发行版，模型编写的代码却跑在
Windows 上。`ptc-runtime-wsl` 行补上了这一缺口：它包装根运行时，把 cwd 或沙箱策略解析为
WSL 工作区（Layer B 占位目录或选中的 WSL 主机，以及 Layer A UNC）的调用路由到上游 Node
PTC worker——由发行版内的 Node 启动，并受会话策略对应的 `bwrap` 隔离约束。worker 的 fd 7
控制通道经 stdio 穿越 `wsl.exe`，因为 `wsl.exe` 只转发 stdin/stdout/stderr。该行挂载且
上游 worker 包可解析时，`run-code-guard` 放行已确认 WSL 主机上的 `run_code`，`wsl_doctor`
不再输出 `exec-host.ptc-runtime` 告警；否则 `run_code` 在 Layer B 占位目录或选中 WSL
主机时照旧被拒绝。非 WSL 的执行主机（如 `ssh-*`）上，上述桥接工具与 `run_code` 同样被拒。

`danger-full-access` 会话跳过逐次调用的 `bwrap` profile；在 Layer B 工作区上，只要
`environment-wsl-config` 保持沙箱开启，worker 仍在守护进程的外层 profile 内运行。

`ptc-runtime-wsl` 未挂载时，在 WSL 执行主机会话中需要 Python/Node 可用发行版内 `bash` 安装并调用；
`document_convert` / `document_recalculate` 在默认可见 Windows 盘符时可经路径映射桥使用（解析仍发生在 Windows 宿主 OfficeKit，不在 WSL 沙箱内）；启用 `interopVisibility: masked` 或需要完全在发行版内隔离解析时，改用本地 host 或 `preset-wsl` 的 Layer A 路径。

未声明 `host` 的工具在插件 Layer A provider 有机会接手之前就被拒绝。因此
“选中 WSL 主机”的 Session 工具面比 `preset-wsl` Session 更窄，即使两者指向同一
个发行版。

## 第三方插件工具

上游把所有省略 `ToolDefinition.host` 的已注册工具都视为仅本地工具：只要会话选中了
任意非本地执行主机（SSH、WSL 等），这类调用都会在进入 `tools/pre-execute` 之前被
上游直接拒为 `HOST_UNSUPPORTED`。这条规则不区分工具来源，内置工具同样适用：随标准
preset 挂载的 `plugin_manager` 就没有声明 `host`。

`dsh-plugin-wsl-env` 刻意不把第三方工具硬编码或自动提升为 `host: 'independent'`
（不同于 `present`、`document_render`、`lsp`、`document_convert` / `document_recalculate`
（仅校验并映射 Windows OfficeKit 输出，Office 解析仍在宿主）、`enter_worktree` / `exit_worktree`
（仅限当前远程工作区仓库的 `.agents/worktrees`，桥接 `ctx.worktrees` 预启动、分支名校验与生命周期，并在本地物化空占位目录避免宿主进程 `ENOENT`）、
`terminal_*` / `user_terminal_*` 这些底层 provider 由本插件接管的内置工具，以及只读写会话日志与内存投影、不触达宿主文件系统的官方内置
`timeline_*` 工具），因为第三方工具可能直接访问 Windows 宿主文件系统
而绕过 WSL 隔离，且硬编码会引入脆弱的跨插件耦合与加载顺序依赖。

- **给第三方插件作者**：
  1. 在 `defineTool(...)` 中显式声明 `host: 'independent' | 'bound' | 'explicit'`
     （仅依赖宿主内存或与执行主机无关的工具用 `'independent'`）。
  2. 若插件在 Layer B 下需要感知当前远端工作目录，请读取
     `workingDirectory.host(session)`；`workingDirectory.get(session)` 按上游契约
     返回本地占位目录。
- **给用户**：`wsl_doctor` 的 `exec-host.tool-surface` 检查会同时报告内置仅本地
  工具和未声明 `host` 的其他已注册工具（第三方或内置）。在对应插件补齐 `host`
  声明之前，如需使用这些工具，请切回本地主机或改用 `preset-wsl`（Layer A）。

## 对本插件的含义

- **Layer A 模式（兼容路径）**（尚未转换为 Layer B 的 `\\wsl.localhost\<distro>\...`
  工作区 + `preset-wsl`，或 `defaultMode: a`）仍是完整 WSL 面：shell、文件、搜索、
  终端、git、picker、preview、端口、document 与 `present` 都由插件 provider 提供。
- **Layer B preset（默认）**：随包 `preset-wsl-exec-host` 声明 `wsl-exec-host`，
  界面显示为「标准模式（WSL）」，是新建 WSL 工作区的默认模式，也是一次性 Layer A
  迁移的目标。它基于 0.4.1-alpha.1 的 `ptc` preset（Agent Mode：挂载 `tool-registry-ptc`，
  `run_code` 是唯一直接可调用的工具），启用 bound `tool-bash`、禁用
  `tool-pwsh` 与 `tool-cua`，不含插件 `wsl-shell` / `wsl-fs` / doctor 行，仍需要官方 exec-host
  bundle。
- **Layer B 模式**（`examples/exec-host-wsl.cordis.patch.yml` 的 New Session
  主机选择）是官方 execution-host 路径；0.4.1-alpha.1 需先把
  `@deepseek-ai/dsh-client-ui-exec-host` 加入 `dsh.profile.bundles`，再由
  `insert:` 加入本插件的 WSL provider。它覆盖 bound 工具和所有
  independent 工具，适合 read/write/edit/bash/glob/grep/run_code 的主力循环。
- 两者可以同时挂载，但 Session 仍要打开 WSL 工作区，`preset-wsl` 才会选中同一
  发行版；选主机不会移动本地工作区，也不会让仅本地工具回退到 Layer A。
- 本插件只给底层 provider 由自己接管并路由进发行版的工具（`present`、`document_render`
  与持久终端工具）、LSP 隔离组（`lsp` 工具 + WSL fs/subprocess 适配器）、
  Office 输出路径桥（`document_convert` / `document_recalculate`，
  不改变 Windows OfficeKit 解析）、WSL worktree 桥（`enter_worktree` / `exit_worktree` 与 `ctx.worktrees` 预启动及生命周期，
  范围为当前远程工作区仓库的 `.agents/worktrees`）以及只读写会话日志与内存投影的官方内置 `timeline_*` 工具声明
  `host: 'independent'`，不提升其他任何工具：第三方工具
  在它所属的插件声明 `host` 之前不进入 Layer B，内置仅本地工具要么在上游获得
  `host: 'bound'`，要么就不进入 Layer B。
- 官方 `execHostPolicy` 远程工作区自己完成主机/工作区绑定；本插件不再提供
  主机选择守卫或工作区不匹配 doctor 检查。上述工具面与界面差异是走向
  Layer A 对等的阶段缺口，不是 Layer B 的终局定义；收敛计划保存在仓库
  `docs/superpowers/plans/2026-12-20-layer-b-convergence.zh.md`（不随 npm 包分发）。

结论：LSP 已通过 Layer B preset 的 `lsp-wsl` 隔离组在发行版内运行（需在发行版安装对应语言服务器）；
需要完全在 WSL 内隔离解析的 Office 流程仍用 Layer A + `preset-wsl`；
`document_convert` / `document_recalculate` 在 Layer B 默认可见盘符时可用，但 Office 解析仍在
Windows 宿主进行；`enter_worktree` / `exit_worktree` 及 `ctx.worktrees` 预启动工作树 UI 已通过 WSL worktree 桥支持当前仓库工作区内的工作树；核心生产循环用 Layer B；不要把
两种模式的工具面当成同一个。选中受限 WSL host 时，`wsl_doctor` 会以
`exec-host.tool-surface` 报告该缺口：按该 Session 的 Agent 可见的范围，列出所有
未声明 `host` 的工具——内置仅本地工具以及其他任何工具（第三方或内置）——并给出
出路（切换主机、改用 Layer A，或为自己维护的插件中的工具声明 `host`）；本地
工作区时还会从该 host（`wsl-<distro>` 或 displayName）解析 doctor 的 distro。
