# 架构

[English](ARCHITECTURE.md)

本文件说明插件当前的实际架构与实现状态，涵盖各模块的功能职责及代码布局。
有关设计权衡与被否决方案的历史推演，请参阅 [`CHANGELOG.md`](../CHANGELOG.md) 与 Git 历史记录。

## 这里的“provider”指什么

DSH 以统一服务接口的形式对外提供系统能力。面向模型的工具（`bash`、`read`、`write`、`edit`、`glob`、`grep`）均通过这些服务执行操作，不直接访问底层文件系统或 shell。

本插件为其三项核心服务提供 WSL 后端实现，并接管第四项服务（`ctx.sandbox`：使宿主侧对发行版工作区的隔离请求返回明确规范拒绝，而非 Windows ACL 内部错误）。整体共替换四项应用层配置行（`subprocess`、`sandbox`、`fs-sandbox`、`directory-picker`），并附带下文列出的专项集成模块。

## 四个服务提供者

| 服务 | 类 | 文件 | 作用 |
|---|---|---|---|
| `ctx.shell` | `WslShellExecutor` | [`lib/wsl-shell.js`](../lib/wsl-shell.js) | 在发行版登录 shell 中执行命令。默认经由驻留发行版内的 agent 在 `bwrap` 沙箱中运行；当 agent 不可用或配置 `agent: false` 时，回退为单次 `wsl.exe -d <distro> --cd <linux dir> --exec <login shell> -lc <cmd>` 进程。若驻留 agent 在命令执行中途异常退出，当前命令以“状态未知”失败且不自动重试。 |
| `ctx.fs` | `WslFileSystem` | [`lib/wsl-filesystem.js`](../lib/wsl-filesystem.js) | 通过驻留发行版内的 agent 处理路由至 WSL 的文件操作；早期基于 Windows 共享的后端已退役（见下文）。 |
| `ctx.subprocess` | `WslSubprocessRuntime` | [`lib/subprocess.js`](../lib/subprocess.js) | 在发行版内的会话工作区中启动 GUI 终端，并将文件搜索与 Git 快照的子进程调用重定向至发行版内执行（见下文）。 |
| `ctx.sandbox`（根平面） | `WslSandboxProvider` | [`lib/sandbox-provider.js`](../lib/sandbox-provider.js) | 按策略工作区所属环境分流：宿主路径工作区原样委托内置 `LocalSandboxProvider`（沿用平台链路、windows-acl 授权及 ACL 诊断 skill）；发行版 UNC 工作区返回发行版侧 `bwrap` profile（`partial`），由根平面 `subprocess` 在发行版内启动。详见[沙箱](#沙箱)。 |

`WslShellExecutor` 继承自内置 `LocalBashExecutor`，`WslFileSystem` 继承自内置 `LocalFileSystem`，仅覆写需要接入 WSL 发行版的相关方法。

## 根平面的文件系统接管

根级 `ctx.fs` 不归属任何特定会话，因此无法通过 agent preset 提供服务。插件通过按路径坐标路由的子类在组合层整体替换了宿主内置的对应配置行：

| 服务 | 类 | 文件 | 作用 |
|---|---|---|---|
| `ctx.fs`（根平面） | `WslRoutingFileSystem` | [`lib/fs-routing.js`](../lib/fs-routing.js) | 按路径坐标路由的根文件系统：发行版 UNC 标识交由发行版内服务（优先使用 inotify，不支持时回退轮询），Layer B 占位路径经 WSL execution host 读取，其 `watch()` 优先使用按发行版复用的 [`lib/remote-watch.js`](../lib/remote-watch.js) 发行版内 Node `fs.watch` 事件中心（零稳态 RPC，不可用时回退单 RPC 自适应轮询），盘符路径保持宿主原生行为。该实现替代了内置 `fs-sandbox` 行——后者的写入围栏在根平面并无调用方，模型的写入均经由 preset 文件系统。设计详情见 [`root-fs-routing.md`](root-fs-routing.md)。 |

GUI 文件树与预览功能继续沿用内置 `workspace-files` 行。由于其客户端组件同时充当侧边栏预览所需的浏览器 `file` 资源提供者，若用纯服务端子类替换该行会导致客户端部分失效；因此内置服务改为直接通过经路由的根文件系统访问 WSL 路径，代价是每次目录列表、`stat` 或分页读取会增加数次 `ctx.fs` 往返调用（见 [LIMITATIONS.zh.md](LIMITATIONS.zh.md)）。

此项接管发生在组合层，原因与终端服务恰好对称（见下文）：根文件系统调用不携带会话上下文。配置形式为：使用顶层 `disabled:` 条目禁用内置配置行，再通过独立 `insert:` 列表注入替换行——若将 `disabled` 写在 `insert` 列表*内部*，它会被视为一条 ID 重复的数据行而非 patch 指令；而嵌套的 `insert:` 本身不会被解析。完整配置列表由 [`cordis.patch.yml`](../cordis.patch.yml) 维护，`test/composition.test.mjs` 会使用 Loader 的真实 patch 算法校验该文件，确保持久结构一致。替换行通过 [`lib/service-takeover.js`](../lib/service-takeover.js) 完成注册：目标服务名空闲时立即挂载，若被占用则保持活跃并等待旧提供者释放后再接管，从而保证热启用或 HMR 升级时平稳切换而不发生冲突（见 [UPSTREAM-SERVICE-SWAP.md](UPSTREAM-SERVICE-SWAP.md)）。

## 较小的集成

| 子路径 | 类或名称 | 文件 | 作用 |
|---|---|---|---|
| `dsh-plugin-wsl-env/picker` | `WslDirectoryPicker` | [`lib/picker.js`](../lib/picker.js) | 双环境目录选择器：呈现聚合根视图，包含 Windows 分支（各磁盘盘符）与 WSL 分支（各已安装发行版）；发行版目录层级在内部直接枚举（优先调用驻留 agent 的目录遍历能力，不可用时回退单次 `wsl.exe`）。 |
| `dsh-plugin-wsl-env/file-reference-wsl` | `WslFileReferenceService` | [`lib/file-reference-wsl.js`](../lib/file-reference-wsl.js) | 替换随发的 `file-reference-local` 行：宿主机工作区委托给上游 `LocalFileReferenceService`；WSL 工作区经路由后的 `ctx.fs`（发行版内驻留 agent 读取 ext4）维护有界、可失效的索引，沿用上游排序以及符号链接、隐藏项与排除目录规则。 |
| `dsh-plugin-wsl-env/auto-preset` | `auto-preset` | [`lib/auto-preset.js`](../lib/auto-preset.js) | 按工作区坐标选择环境 preset：合规发行版目录绑定 `wsl`；Windows 原生目录或 Windows 访问目录只有在操作者通过客户端阻塞式同意对话框明确批准该路径（`wslWindowsWorkspaces`）后才允许 `wsl`，否则在首次挂载前改用宿主 preset 并纠正实时会话。显式选择的其他非 WSL preset 保持不变。该行同时是唯一的 `wslAccessPolicy` 服务提供者（`wslPresetId`、`hostPresetId`、`windowsWorkspaces`、`wslWindowsWorkspaces`），供 `session-modes` 读取。 |
| `dsh-plugin-wsl-env/preset-meta` | `wsl-preset-meta` | [`lib/preset-meta.js`](../lib/preset-meta.js) | 本地化两个 WSL preset 的随包显示文案：非中文界面把 `preset-wsl` / `preset-wsl-exec-host` 的随包中文名称与描述显示为英文，操作者自定义的元数据保持原样；语言切换时通过 `settings/document-updated` 触发客户端重读 roster。 |
| `dsh-plugin-wsl-env/ptc-runtime-wsl` | `ptc-runtime-wsl` | [`lib/ptc-runtime-wsl.js`](../lib/ptc-runtime-wsl.js) | 包装根 `ctx.ptcRuntime`，让 `run_code` 在 WSL 发行版内执行：cwd 或沙箱策略解析为 Layer A UNC 工作区或 Layer B 执行主机的调用，会路由到按发行版隔离的上游 `NodePtcRuntime`，其 worker 在插件的 `bwrap` 隔离内运行（Layer B 的 `danger-full-access` 调用仍处于守护进程外层 profile 之内）。`wsl.exe` 只转发 stdin/stdout/stderr，因此 worker 继承的 fd 7 控制通道由 stdio 复用器重建：发行版内启动器（[`lib/ptc-wsl-launcher.js`](../lib/ptc-wsl-launcher.js)）与宿主侧句柄（[`lib/ptc-wsl-bridge.js`](../lib/ptc-wsl-bridge.js)）。worker 包与启动器按内容寻址部署到 `~/.cache/dsh-wsl/ptc`（[`lib/ptc-wsl-stage.js`](../lib/ptc-wsl-stage.js)）。Windows 工作区原样透传。该行挂载且上游 worker 包可解析时，`run-code-guard`、`wsl_doctor` 与提示词说明会把已确认 WSL 主机上的 `run_code` 视为可用；否则继续拒绝。 |
| `dsh-plugin-wsl-env/shell-env` | `wsl-shell-env` | [`lib/shell-env.js`](../lib/shell-env.js) | 向受管 `DSH_*` 命名空间注入 `DSH_WSL_DISTRO`、`DSH_WSL_SHELL`、`DSH_WSL_HOME` 与 `DSH_WSL_PORTS`，并按工作区确定目标发行版（默认及固定发行版信息在挂载时探测，其余发行版在相应会话创建时按需预热）。端口列表为各活跃发行版的快照，按 `portsRefreshMs`（默认 10000 ms）周期刷新，刚启动的监听端口可能存在短暂延迟。 |
| `dsh-plugin-wsl-env/preflight` | `wsl-preflight` | [`lib/preflight.js`](../lib/preflight.js) | 在会话启动时运行环境检查——若 `startup: true`（默认开启），也会在插件加载时运行一次——将 doctor 检查结果作为非阻断警告输出。 |
| `dsh-plugin-wsl-env/wsl-host-skills` | `wsl-host-user-skills` | [`lib/wsl-host-skills.js`](../lib/wsl-host-skills.js) | 注册 `ctx.skills` 提供者，把 Windows 宿主用户 skill（`~/.dsh/skills`、`~/.agents/skills`）暴露给 Layer B 的 WSL 唯一机器查找：发现与解析委托真实上游文件系统提供者，再把候选改标为 WSL 执行宿主 handle 与 `/mnt/<盘符>/…` 路径。宿主根被监听，并以 399/499 对 400/500 的 rank 胜过发行版同源根。标准、可切换主机与非 WSL 查找不受影响。 |
| `dsh-plugin-wsl-env/worktree-grants` | `wsl-worktree-grants` | [`lib/worktree-grants.js`](../lib/worktree-grants.js) | 为 WSL 会话中的 Git linked worktree 授权共享 Git 目录写入权限：对应上游 `sandbox-policy-git` 在发行版侧的实现（上游受 `win32` 平台判断限制跳过宿主执行，而本插件的发行版 bwrap 支持登记额外可写根）。通过 `ctx.sandboxPolicy.registerWritableRoot` 注册并随会话生命周期同步释放；该机制仅作权限建议，不阻断命令运行。 |
| `dsh-plugin-wsl-env/update-check` | `wsl-update-check` | [`lib/update-check.js`](../lib/update-check.js) | 大约每日一次通过宿主 `pluginManager` 查询是否存在新稳定版，并将提示写入 `DSH_WSL_PLUGIN_UPDATE`；插件自身不直接发起网络抓取。 |
| `dsh-plugin-wsl-env/plugin-update` | `wsl-plugin-update` | [`lib/plugin-update.js`](../lib/plugin-update.js) | 「设置 → WSL 环境」页面版本与升级接口（`GET`/`POST /api/wsl-env/plugin-update`）：经由宿主 `pluginManager` 的 `listVersions` 查询已安装/运行中版本与最新稳定版并按 `cacheMs` 缓存；仅在用户显式点击升级触发 `POST` 时才调用 `updateBundle`，并回报宿主的重启、回滚或拒绝状态。 |
| `dsh-plugin-wsl-env/policy-route` | `wsl-policy` | [`lib/policy-route.js`](../lib/policy-route.js) | 「设置 → WSL 环境」页面策略配置接口（`GET`/`POST /api/wsl-env/policy`）：无损读写当前 profile 的 `cordis.patch.yml`，将安全档位、`writableRoots`、`denyReads` 与固定设备透传白名单 `allowDevices`（仅同步 `wsl-shell` / `sandbox-wsl` / `environment-wsl-config`）对齐写入 `preset-wsl`（`wsl-shell` / `wsl-fs`）、`subprocess-wsl`、`fs-routing`、`sandbox-wsl` 与 `environment-wsl-config`，并按需探测发行版内已存在的工具链缓存目录。 |
| `dsh-plugin-wsl-env/session-modes` | `sessionModes` | [`lib/session-modes.js`](../lib/session-modes.js) | 会话/工作区模式分类快照与不合法模式的预挂载修复 seam（包括 pre-WSL `standard` 与不合法 A/B）。从 `workspaceRegistry`、会话列表/header、迁移状态与 `wslAccessPolicy` 分类每个可见工作区与会话；包装 `sessionController.agents` 的 `resolveAgent`、`resolveObservedAgent` 与 `presetForObservation`，在 agent 挂载前为需要修复的会话组合目标 preset——判断使用会话有效/记录的 preset（projection、`presetForSession`、header 或默认 preset）与 cwd，不只看 `standard` header；例如 pre-WSL host 在 WSL UNC/B 占位 → A/B，`windowsWorkspaces`/`wslWindowsWorkspaces` 保留 host/A 而把 B 分别修复到宿主 preset/A；合法 A/B（即使与工作区类型不匹配）不转换。追加一次 `agent-preset/selected` 并写入转换审计 `$DSH_HOME/data/dsh-plugin-wsl-env/session-mode-conversions.json`；不重写 header、不切换运行中的 turn。`repairLegacySessions`（默认 true）同时关闭自动修复与显式修复 POST。 |
| `dsh-plugin-wsl-env/session-modes-route` | `wsl-session-modes-route` | [`lib/session-modes-route.js`](../lib/session-modes-route.js) | `GET /api/wsl-env/session-modes` 快照与 `POST /api/wsl-env/session-modes/repair` 显式修复路由；响应 `cache-control: no-store`，错误码与字段见 [API.zh.md](API.zh.md#会话与工作区模式)。 |
| `dsh-plugin-wsl-env/cwd-prompt` | `wsl-cwd-prompt` | [`lib/cwd-prompt.js`](../lib/cwd-prompt.js) | 将运行时提示词上下文中的工作目录改写为发行版 POSIX 路径，附加 `wsl:shell` 环境说明，将 `sandbox:policy` 替换为纯 POSIX 视图，并在 WSL 会话中屏蔽宿主的 `harness:source` 值。后三项属于临时适配逻辑，跟踪于 [UPSTREAM-PROMPT-ADAPTERS.md](UPSTREAM-PROMPT-ADAPTERS.md)。 |
| `dsh-plugin-wsl-env/wsl-doctor-tool` | `wsl-doctor-tool` | [`lib/wsl-doctor-tool.js`](../lib/wsl-doctor-tool.js) | `wsl_doctor` 模型工具：在插件进程内执行诊断（合并活跃驻留 agent 状态），支持 `depth`/`section` 过滤并渲染逐项摘要。 |
| `dsh-plugin-wsl-env/wsl-doctor-command` | `wsl-doctor-command` | [`lib/wsl-doctor-command.js`](../lib/wsl-doctor-command.js) | `/wsl-doctor` UI 命令：作为宿主子进程启动独立 doctor CLI，并在与模型对话历史隔离的面板中展示诊断摘要。 |
| `dsh-plugin-wsl-env/status` | `wsl-status` | [`lib/status.js`](../lib/status.js) | 「设置 → WSL 环境」页面环境状态接口（`GET /api/wsl-env/status`）：列举已安装发行版并对单发行版运行快速检查；`GET ?distro=<名称>&full=1` 执行完整只读诊断；显式 `POST` 以 `--fix-owned` 修复插件自有状态并复核，`POST ?action=runtime-retry&distro=<名称>` 通过按发行版单飞的 `wslEnvironmentRuntime` 服务重试运行环境准备并返回最新 `remoteWorkspaces`（含 `runtime` 与 `electronSource`）快照；`DELETE` 清除单个（`?distro=<名称>`）或全部缓存结果且不触发探测。响应经宿主已认证的 exact-Fetch 通道返回；各发行版最新结果持久化至 `$DSH_HOME/cache/dsh-plugin-wsl-env/status.json`，运行中发行版的缓存结果会在后台刷新。 |
| `dsh-plugin-wsl-env`（裸包名） | `wsl-env-client-host` | [`lib/client-host.js`](../lib/client-host.js) | 无操作占位宿主端模块：通过裸包名挂载使 Web 客户端清单能够暴露 `./client`，提供「设置 → WSL 环境」独立页面及新增后的访问模式提示。 |

另有三个纯粹的路径与互操作基础模块不依赖任何 DSH peer 包：
[`lib/paths.js`](../lib/paths.js) 负责多坐标系路径转换；
[`lib/listing.js`](../lib/listing.js) 负责构建目录列表与面包屑导航；
[`lib/wsl.js`](../lib/wsl.js) 封装 `wsl.exe` 互操作调用原语。

[`lib/provider-common.js`](../lib/provider-common.js) 则是各服务提供者间的公共胶水层，而非无依赖基础模块：它引入了 `@deepseek-ai/dsh-sandbox`，用于在 shell 与文件系统提供者间复用发行版解析、home 目录缓存、运行时模式选择及可写根路径转换逻辑。

## 各部件如何挂载

[`cordis.patch.yml`](../cordis.patch.yml) 定义了插件的 bundle 组合层。它是顶层 YAML patch 条目数组；桌面应用通过侧边栏 **Plugins** 页面（**Add plugin**）将其作为配置层加载，并写入 profile 的 `dsh.profile.bundles`。

环境实例按会话隔离而非按进程全局绑定：

| 配置行 | 挂载位置 | 设计原因 |
|---|---|---|
| `wsl-shell`、`wsl-fs` | 位于 `preset-wsl` 内（带隔离域的 agent preset） | 使单个 DSH 进程能够同时承载 Windows 工作区与 WSL 发行版工作区 |
| `subprocess-wsl` | 位于应用层（组合根平面），禁用内置 `subprocess` 行 | 会话上下文无法传递至终端控制器（见下文） |
| `workspace-files` | 保留宿主内置行不替换 | 其客户端半边提供侧边栏预览所需的浏览器 `file` 资源服务；后端通过经路由的根文件系统读取 WSL 路径 |
| `fs-routing` | 位于应用层，禁用内置 `fs-sandbox` 行 | 根平面 `ctx.fs` 无会话归属，且内置写围栏在根平面无调用方 |
| `directory-picker-wsl`、`wsl-shell-env`、`auto-preset`、`wsl-preset-meta`、`wsl-preflight`、`wsl-host-skills`、`wsl-update-check`、`wsl-cwd-prompt`、`wsl-doctor-command`、`wsl-status`、`wsl-plugin-update`、`wsl-policy`、`wsl-session-modes`、`wsl-session-modes-route`、`wsl-env-client-host` | 位于应用层 | 服务职责跨越单一 preset 边界：`shell-env` 按会话工作区动态解析环境变量，而提示、诊断与面板入口在无活跃会话时也必须可用 |
| `wsl-doctor-tool` | 位于 `preset-wsl` 内（面向模型） | 工具面随 preset 切换：Windows 目录会话继续保留宿主内置工具集 |
| `ptc-runtime-wsl` | 应用层，紧随 `run-code-guard` | 它包装根 `ctx.ptcRuntime`，而根服务不属于任何 preset isolate realm，因此两种 WSL preset 的 `run_code` 都能进入发行版，Windows 会话则原样透传 |

`wsl-session-modes` 与 `wsl-session-modes-route` 同样位于应用层：修复 seam 需要包装宿主 `sessionController.agents`，模式快照与路由要跨全部工作区和会话回答，不依赖 preset 隔离域；修复最终以 `agent-preset/selected` 事件生效。

preset 挂载依赖隔离域支持；若缺失隔离域，registry 会以 `Preset services require isolate realms: shell, fs` 报错拒绝注册。

### 终端提供者为何位于应用层

agent preset 在各自隔离域中运行服务：preset registry 通过 `createScope(this.owner, ...)` 创建自身域上下文，而 agent loop 则在根域下通过 `createScope(loopCtx, ...)` 创建 Agent 运行时上下文。

终端控制器通过 `agent.ctx.get("subprocess")` 解析执行环境，该查找位于第二棵上下文树中，因此挂载在第一棵树内的 preset 服务对其不可见（虽然 registry 提供了 `agentPresets.serviceFor(agent, name)` 桥接接口，但终端控制器并未调用）。

为此，组合层禁用了内置 `subprocess` 行，并在应用层原位插入 `dsh-plugin-wsl-env/subprocess`。该子类覆写两个核心方法：`spawnTerminal` 将 `wsl.exe` 启动参数改写为 `wsl.exe -d <distro> --cd <linux dir>`；`spawn()` 将两类子进程重定向至发行版内执行——文件搜索（内置 ripgrep）与 Git 快照命令（两者均优先复用已预热的驻留 agent：驻留协议支持直接经 stdin 传输 Git 参数，将单次 `wsl.exe` 约 230 ms 的冷启动开销降至约 2 ms；当 agent 不可用时回退至单次 `wsl.exe --exec`）。当目标发行版缺少 `rg` 或 `git` 时，插件不会静默回退到其他路径：搜索句柄将驻留 agent 的执行失败映射为退出码 `127` 并附带安装指引，工作目录缺失则映射为 ripgrep 的错误码 `2`（避免占用表示“无匹配”的 `1`）；快照句柄对缺少 Git 同样返回 `127`，对缺失工作目录则返回 Git 原生的 `fatal: cannot change to ...`（退出码 `128`），防止将错误静默解释为“无变更”。上述两类错误映射分别由 `lib/search-exec.js` 与 `lib/git-exec.js` 实现。即使宿主未安装 Git，`resolveExecutable` 也会为 Git 返回发行版哨兵路径，`rev-parse --show-toplevel` 等发现调用随之路由至发行版执行，输出的绝对路径再还原为 UNC 形式，从而无需 Windows 本地 Git 即可完整支持 WSL 变更审阅。两类 spawn 路由决策均为纯坐标计算函数（`lib/search-route.js`、`lib/git-route.js`）；其余所有 `spawn()` 调用（包含一次性回退自身的 `wsl.exe -lc <command>`，默认路径经驻留 agent 直接承载命令而非生成宿主子进程，以及 PowerShell 执行器和 LSP 宿主）均原样透传给内置实现。

终端的执行环境随会话所在位置动态切换（`hostSessions` 默认开启）：位于 WSL 目录的会话运行发行版 shell，位于 Windows 目录的会话则在对应目录中运行 `powershell.exe`。目前仍受限于宿主配置的是终端新建菜单中的默认条目及其标签页标题——两者均读取自组合层唯一的 `WSL` shell profile，因此无论底层实际启动何种 shell（包括宿主会话的 PowerShell），新标签页默认标题均显示为 `WSL`。菜单中其余明确列出的候选终端（`powershell`、`cmd` 等，`wsl.exe` 已合并去重至默认项）在手动选择时则会以各自名称命名。详见 [LIMITATIONS.zh.md](LIMITATIONS.zh.md) 与 [UPSTREAM-TERMINAL-TITLE.md](UPSTREAM-TERMINAL-TITLE.md)。

## 路径坐标

代码中涉及三套路径坐标体系：

| 体系 | 示例 | 主要使用场景 |
|---|---|---|
| 发行版内部 POSIX 路径 | `/home/you/proj/a.ts` | 发行版内命令、`ctx.shell` |
| 发行版 UNC 路径 | `\\wsl.localhost\ubuntu\home\you\proj\a.ts` | Harness 路径标识（`ctx.fs` 路由键）、选择器与终端路由（仅作寻址标识，文件工具不通过该 9p 共享进行读写 I/O） |
| Windows 本地路径 | `C:\Users\you\...`（发行版内对应 `/mnt/c/Users/you/...`） | 在 Windows 本地目录开启的会话 |

[`lib/paths.js`](../lib/paths.js) 负责上述坐标间的相互转换。该模块保持纯粹无副作用：不引入任何 DSH 包，也不执行 I/O；其提供的路径包含关系辅助函数用于判定目标路径是否位于授权可写根目录之下，供文件系统写入围栏调用。

## 文件系统 substrate

`wsl-fs` 通过单一 I/O 底座提供 `ctx.fs` 服务：驻留发行版内的 agent。早期基于 Windows 共享路径的后端及其 `substrate` 配置键已彻底移除，所有文件工具均不再经由 9p 共享执行读写。该底座的核心语义如下：

- **读取、写入与路径解析**全部由驻留 agent 在发行版内部文件系统（发行版自有目录通常为 ext4）上直接执行。符号链接解析与权限位语义遵循底层文件系统特性；路径规范化采用发行版侧 `realpath`，原子落盘采用内核 `rename` 或 `link`。
- **版本守卫写入**将并发校验下沉至落盘原子操作：`createIfAbsent` 采用不可替换的硬链接（`link`）创建文件，从根源上消除新建阶段“先检查后写入（TOCTOU）”的竞态窗口；覆盖、编辑、patch、删除与移动操作均携带期望版本号，agent 在执行 `rename` 或删除前重新核验（`moveFile` 同时核验源端与目标端）。版本不匹配时返回 `FS_STALE_VERSION`；不过自核验完成之后发生的极短暂外部变更仍存在被覆盖的理论窗口。
- **内核级沙箱强制**构成第二道防线：受限变更请求均交由专用的受限常驻 agent 执行（按 `(distro, 策略)` 组合维护长生命周期实例，其 bwrap profile 精确绑定当前策略授予的可写路径）。该 agent 与会话运行时一样不建立独立的 PID 命名空间（profile 不带 `--unshare-pid`）：它绑定发行版真实的 `/tmp`，而各个 agent 以 PID 判断彼此临时目录的属主是否存活，PID 只有在同一个命名空间内才可比。若应用层路径校验存在疏漏，内核挂载约束仍会拦截工作区之外的越权写入；仅当权限升级至 `danger-full-access` 时变更才转由非受限常驻 agent 执行。内核拦截统一向上返回 `FS_SANDBOX_DENIED`，与命令执行路径保持同一错误方言。受限写入驻留在每次启动时按 `agentBackend` 在**同一份 `bwrap` `argvPrefix`** 下选择入口：`shell` 运行 `sh wsl-agent.sh`（`signalable: true`、串行请求、`USR1` 取消）；`native` 直接 exec 经摘要校验的原生二进制（`expectedDigest` 绑定二进制 sha256，`signalable: false` 走 `KILL` 帧、支持并发帧与 `KILL` 读取）；`auto` 优先原生，在原生准备失败、原生启动后进入怀疑/降级期（各受限策略独立 `native-verdict` 记账，shell 随后成功才降级 5 分钟）或原生缓存路径被 `maskWindowsDrive`（`/mnt`）/ `denyReads` 遮蔽时回退 shell，严格 `native` 在这些情况下显式拒绝而不回退 shell。`workspace-write` 下两种入口每次启动前都会重跑工作区物理非符号链接检查（原生精简检查不再要求 `base64`/`sha256sum`）；`maskWindowsDrive: true` 会把包内 shell 脚本目录只读绑定进私有运行目录的 `entry` 子目录（先于 `/mnt` 遮蔽挂载），确保包位于 Windows 盘时 shell 回退也能启动。
- **新建文件默认权限**为 `0600`，与 DSH Linux 宿主后端保持一致的 POSIX 落盘语义。
- **agent 异常中断时失败关闭**：直接返回 `FS_IO_ERROR` 并指明底座状态及恢复方式，不降级至其他回退 I/O 路径；若发行版缺少可用的 `bwrap`，受限变更请求将携带 `bubblewrap` 安装指令直接拒绝，保持与命令路径一致的 fail-closed 行为。

应用层写入围栏复用与命令路径一致的宿主侧策略（`WslFileSystem.checkedTarget` 基于相同的有效可写根列表校验目标；命令路径本身则由发行版侧 bwrap profile 在内核层直接约束，不调用 `checkedTarget`），且底座实现不改变对外上报的 `sandboxMode` 值。底座线协议定义于 [`agent/wsl-agent.sh`](../agent/wsl-agent.sh) 与 [`AGENT-PROTOCOL-V7.md`](AGENT-PROTOCOL-V7.md)；上层编排由 [`lib/fsio-agent.js`](../lib/fsio-agent.js)（在 FS 帧协议之上构建 fsio 原语）、[`lib/fs-substrate.js`](../lib/fs-substrate.js)（面向服务接口的操作与版本守卫编排）及 [`lib/fsio-text.js`](../lib/fsio-text.js)（纯文本编辑原语；在上游正式导出该模块前暂时内嵌副本，详见 [UPSTREAM-FSIO-EXPORT.md](UPSTREAM-FSIO-EXPORT.md)）共同承担。

## 沙箱

### 为什么不能使用 Windows runner

在 Windows 宿主上，DSH 使用 `dsh-sandbox-windows-acl` 约束命令执行，其机制依赖受限的低完整性 Windows 令牌与写入允许列表。

该受限令牌无法跨越边界访问 WSL 发行版：`wsl.exe` 调用返回 `Wsl/E_ACCESSDENIED`，访问 `\\wsl.localhost\<distro>` 则报告拒绝访问，而两者在脱离沙箱时均可正常运行。

### 插件的发行版内实现方案

插件改为在 Windows 侧构造 `bubblewrap` 隔离参数，并将生成的 argv 交由发行版执行——默认经由驻留 agent，或在回退路径中通过单次 `wsl.exe --exec` 执行。两种路径在发行版内创建的沙箱参数完全一致：

```text
wsl.exe -d <distro> --cd <linux dir> --exec bwrap \
  --ro-bind / / --dev /dev --unshare-pid --proc /proc --die-with-parent \
  [--tmpfs /tmp --tmpfs /dev/shm --bind <workspace> <workspace> [--bind <root> <root> ...]]  [--tmpfs /mnt --dir /mnt/wsl --ro-bind-try /mnt/wsl/resolv.conf /mnt/wsl/resolv.conf --remount-ro /mnt]  [--tmpfs <dir> --remount-ro <dir> ...] [--ro-bind /dev/null <file> ...]  --  <shell> -lc <cmd>
```

在默认配置下，该 profile 仅在 `systemd-run --user --scope` 下包裹会话驻留 agent 一次，命令执行时的实际 argv 仅为：
`bwrap … --die-with-parent --bind /tmp /tmp --bind /dev/shm /dev/shm --bind <workspace> <workspace> -- sh agent.sh`。
此时不再启用 `--unshare-pid` 与单命令隔离的 tmpfs，因此后台进程可以存活，`/tmp` 与 `/dev/shm` 直接对应发行版真实的临时目录，且 `ps` 可观测同会话进程；而上述单命令 `argv` 形式仍用于 `sessionSandbox: false` 及一次性回退路径。

上述挂载与命名空间参数对齐 DSH Linux runner（`dsh-sandbox-local`），从而确保沙箱行为及拒绝提示与 Linux 原生环境一致。参数统一由无 peer 依赖的 [`lib/bwrap.js`](../lib/bwrap.js) 中的 `bwrapProfileArgs` 构造，供所有隔离入口共享调用。末尾的 `[--tmpfs /mnt …]` 是互操作遮蔽：当 `interopVisibility` 为 `masked` 或 `disabled` 时，将在每个受限 profile 中以空 tmpfs 遮蔽 `/mnt`，并只读回绑 WSL 生成的 `/mnt/wsl/resolv.conf`——否则默认的 `/etc/resolv.conf` 软链会悬空、受限命令全部丢失 DNS；Windows 盘符里的数据仍被遮蔽，受限命令无法读取或外泄，也不能通过互操作启动其中的 `.exe`（`visible`（默认）不遮蔽；配置项详见 [CONFIGURATION.zh.md](CONFIGURATION.zh.md)，真实有效上限详见 `lib/sandbox-core.js`）。

可选参数 `--bind <root> <root>` 来自配置项 `writableRoots` 与共享策略的 `additionalWritableRoots`。[`lib/writable-roots.js`](../lib/writable-roots.js) 负责解析所有条目（支持 `~` 展开及 UNC/Linux 路径格式）、剔除已位于工作区、`/tmp` 或 `/dev/shm` 内或被其他授权包含的冗余路径，并对每个进程执行一次物理目录存在性校验。最终生成同一份有效可写根列表，分别注入命令 profile、受限写入驻留 agent 与会话运行时，并纳入后两者的缓存键中（因为挂载视图在 agent 生命周期内固定不变）。

| 模式 | 发行版内命令的访问权限 |
|---|---|
| `read-only` | 可读取整个发行版（受 `denyReads` 配置遮蔽的路径除外，见 CONFIGURATION）；仅重新挂载的 `/dev` 支持写入（如 `/dev/null` 与 `/dev/shm`），其余目录均为只读 |
| `workspace-write` | 在只读范围基础上，开放会话工作区及显式授予的 `writableRoots`；会话运行时下 `/tmp` 与 `/dev/shm` 为发行版真实临时区，单命令模式（`sessionSandbox: false`）下为独立临时 tmpfs |
| `danger-full-access` | 不启用沙箱隔离，用于经用户审批的更高权限调用 |

`WslFileSystem` 使用同一策略与有效可写根列表校验写入操作，但存在一项有意差异：针对发行版内的会话，允许写入的临时根目录限定为发行版自身的 `/tmp` 与 `/dev/shm`，而不会授予 Windows 临时目录，避免与发行版执行环境边界混淆（从而消除 `bash` 可写 `/tmp` 而写入工具不可写的不一致）。在单命令 profile（`sessionSandbox: false`）下，命令侧使用独立临时 tmpfs，而文件提供者遵循内置会话运行时的共享临时目录语义（见 [LIMITATIONS.zh.md](LIMITATIONS.zh.md)）。受策略围栏约束的变更接口包括 `writeText`、`writeBytes`、`editText`、`patchText`、`deleteFile` 与 `moveFile`，全部经由 `checkedTarget` 检查，覆盖所有受管变更操作。`WslShellExecutor` 与 `WslFileSystem` 均通过 `sandboxMode` 对外上报当前模式，供工具层与权限选择器读取。

**Socket 隔离。** `bwrapProfileArgs` 另支持两项参数：`socketMasks`（在只读根挂载之后将已存在的 socket 路径绑定至 `/dev/null`）与 `maskInterop`（在 `/run/WSL` 上挂载空 tmpfs 以遮蔽 WSL 互操作传输通道）。三处受限提供者（`wsl-shell`、`wsl-fs`、`fs-routing`）依据各自的 `socketIsolation` 档位解析目标路径：`session-bus` 遮蔽用户 systemd 用户的 D-Bus 与私有 socket，`strict` 进一步追加系统 D-Bus 及发行版用户可访问的容器 socket。该机制通过挂载命名空间阻断进程对敏感通信路径的访问，但不改变文件权限位；同用户 `/proc`、常规互操作与其余 IPC 通道不受影响。发行版内探测这些 socket 路径的逻辑位于 `lib/socket-isolation.js`；若探测失败，命令将直接拒绝执行而不会降级为无遮蔽运行。

**读取遮蔽（`denyReads`）。** `bwrapProfileArgs` 还接收 `denyMasks`，即三处配置行上 `denyReads` 名单经解析后的物理路径。[`lib/deny-reads.js`](../lib/deny-reads.js) 通过单次 `wsl.exe --exec sh -c` 往返在发行版内对每条配置执行 `readlink -f` 获取物理路径并判定类型（结果按 `wslPath`、发行版与名单缓存 60 秒）。脚本对每个条目输出单行探测事实：`d`/`f` 后跟物理路径，`m`/`o`/`h` 后跟序号表示跳过。对于已解析出的现有目录或文件，还须通过两项额外验证才可输出 `d`/`f`：首先将物理路径某一分段改写 ASCII 大小写并对比 `stat -c %d:%i`，若仍指向同一对象则报告 `c`（说明目标位于大小写不敏感文件系统，单路径遮蔽无法保证生效）；若缺少可用的 `stat` 或 `tr`（脚本首部自检）、无法获取 `dev:ino`、路径包含换行符/回车符/首尾空白制表符或校验中途失败，则报告 `u`。出现 `c` 或 `u` 时，解析器会对首个违规条目抛出 `DenyReadError`，经 `effectiveDenyMasks` 转换为 `SandboxInvalidRootError`（`SANDBOX_INVALID_ROOT`）：整份名单被拒绝且受限操作中止执行。合法条目按顺序处理：目录追加 `--tmpfs <dir> --remount-ro <dir>`（变为空置只读目录），文件追加 `--ro-bind /dev/null <file>`（读取返回 `Permission denied`）。所有遮蔽挂载均排在可写绑定之后以覆盖上层目录授权，并同步注入命令 profile、受限写入驻留 agent 与会话运行时（同样进入后两者的缓存键）。若探测失败或输出不完整，受限操作一律以 `SANDBOX_UNAVAILABLE` 拒绝，绝不无遮蔽放行。`denyReads` 在以下三个执行层面协同生效：`wsl-shell` 的命令执行、`wsl-fs` 的文件工具（读写与变更入口按物理路径拒绝并报 `FS_READ_DENIED`，`listDir` 过滤隐藏子项）以及 `subprocess-wsl` 的搜索调用（由 `lib/search-deny.js` 在启动 ripgrep 前检查）。后两个层面的校验在宿主侧按物理路径完成（负责服务文件工具与搜索的驻留 agent 本身不受 bwrap 约束，会跟随符号链接；但受限命令仍可在工作区内部创建指向受保护路径的符号链接）。由于 `FS_READ_DENIED` 属于插件扩展错误码而非内置权限拒绝码（工具层仅针对 `FS_SANDBOX_DENIED` 显示提权提示），因此该拒绝不会引导模型请求放宽权限。搜索守卫会将落入搜索范围的隐藏路径转化为相对工作目录的锚定排除参数（目录为 `!/<相对路径>/**`，文件为 `!/<相对路径>`），插入内置 `--glob=` 参数之后、`--` 分隔符之前（在 ripgrep 中，后写的 `--glob` 规则优先于先写规则，而置于 `--` 之后会被当作搜索路径；若 argv 含 `--iglob` 则同步生成大小写不敏感的 `--iglob=` 排除项），一次性回退路径同样沿用该过滤后 argv。当搜索目标本身命中遮蔽名单、参数写法导致排除规则无法可靠生效（例如越出工作目录、含 `..`、连续斜杠、中间 `./` 段或工作目录经符号链接进入时的绝对路径写法）或前置校验失败（名单探测失败、无法获取物理路径）时，搜索直接以 ripgrep 错误码 `2` 终止。总体而言，读取遮蔽属于收窄手段：不拦截环境变量中的凭证令牌，不作用于根平面，`enforcement` 仍保持 `partial`。**命令层面另有前提条件**：由于 `bwrap` 遮蔽仅作用于挂载命名空间，默认配置下受限命令仍可借助 Windows 互操作程序读取发行版文件；若需在命令层严格成立，必须同步配置 `interopVisibility: masked` 与 `socketIsolation: strict`，详见 [CONFIGURATION](CONFIGURATION.zh.md#hidden-paths-denyreads)。

### 根组合层的 `ctx.sandbox`

上述模型侧命令沙箱由工具调用层自行装配：`dsh-tool-bash` 仅读取 `ctx.shell.sandboxMode` 与 `ctx.sandboxPolicy`，不经过 `ctx.sandbox`。而**宿主平面**的服务行（包括 forge 面板 Git 状态 `inspectCheckout`、worktree 服务、终端控制器 agent 启动与 `ptc-runtime`）则通过 `ctx.sandboxPolicy.resolve({ session })` 获取工作区后调用 `ctx.sandbox.confine`。发行版会话对应的根路径为 `\\wsl.localhost\<distro>\...`；内置 `windows-acl` 实现会在 9p 共享上尝试写入 ACL 授权，导致 `GetNamedSecurityInfoW` 返回 Win32 错误码 `1`（`ERROR_INVALID_FUNCTION`）并使启动中止，会话面板曾报错 `sandbox-local: windows-acl workspace grant failed`。

[`lib/sandbox-provider.js`](../lib/sandbox-provider.js) 中的 `WslSandboxProvider` 继承内置 `LocalSandboxProvider` 并覆写 `confine`，将发行版工作区路由至发行版内部约束：

- **宿主工作区**原样委托父类处理，完全保留原有的平台链路、windows-acl 授权与 ACL 诊断 skill。
- **发行版 UNC 工作区**生成发行版侧的 `bwrap … -- <program> <args>` 参数列表，与模型命令共享相同策略（`partial` 隔离程度、统一拒绝方言及 runner 故障语义）；根平面 `sandbox-wsl` 行未配置 `denyReads`，不执行读取遮蔽。执行前先对目标程序做归一化处理：Git 可执行程序（无论宿主路径、裸命令名还是根 `subprocess` 回退使用的 `DISTRO_GIT_SENTINEL`）统一映射为发行版内 `git`，Linux 绝对路径原样保留；其余只能在宿主运行的可执行程序（如 `powershell.exe`）直接返回 `SANDBOX_UNAVAILABLE` 并附明确原因。当宿主查找裸名 `node` 失败时，根 `subprocess` 会在发行版登录 shell 中通过 `command -v node` 解析（支持 fnm/nvm 等用户目录安装路径），所得绝对 Linux 路径直接透传穿过沙箱边界——使上游 worktree 服务的 `nodeCommand` 能力在 WSL 会话中正常可用；若发行版内也无 `node`，则原样抛出查找失败错误。

返回的 argv 由根平面 `subprocess` 行（[`lib/sandbox-route.js`](../lib/sandbox-route.js)、[`lib/sandbox-exec.js`](../lib/sandbox-exec.js)）识别并调度：优先交由驻留 agent 在发行版内执行，agent 不可用时回退至单次 `wsl.exe -d <distro> --cd <linux cwd> --exec bwrap …`。分隔符之后的程序参数若整段为宿主路径坐标（UNC 或单值盘符路径），会自动转换为发行版路径（以兼容上游 worktree 服务直接将 `processPath` 的 UNC 结果传入 Git/Node 参数的做法）；内嵌坐标子串的命令字符串、多值列表及命令行标志值则保持原样透传。此外，子进程环境中的 `GIT_*` 路径变量也会自动转换为发行版路径格式；Git 快照在宿主临时目录创建的私有 index/object 存储目录会以 `--bind` 挂载进沙箱（仅限调用方显式声明的目录），使 diff 快照能在围栏内顺畅完成。要求流式 stdio（`pipe` 或 `inherit`）的调用方则直接走一次性执行路径。

相关配置项见 [CONFIGURATION.zh.md](CONFIGURATION.zh.md#其他顶层行)，功能限制见 [LIMITATIONS.zh.md](LIMITATIONS.zh.md#沙箱)，尚待对齐的上游接口边界见 [UPSTREAM-SANDBOX-WORLD.md](UPSTREAM-SANDBOX-WORLD.md)。

### 上报的隔离强度

`WslSandbox` 始终对外上报 `enforcement: partial` 而非 `full`，原因在于发行版内部进程仍可通过 WSL interop 执行 `/mnt/c/.../*.exe` 等 Windows 可执行文件，`bubblewrap` 无法管辖宿主侧创建的 Windows 进程。

将 `interopVisibility` 设为 `masked`/`disabled` 会在受限命令的挂载视图中遮蔽 `/mnt` 下的 Windows 盘（仅只读保留 WSL 的 `/mnt/wsl/resolv.conf`），但这仅收窄暴露面而非彻底封锁：其他访问面与非受限的文件读取不受影响，且 Linux 内核的 `binfmt` 互操作依据文件*内容*分派执行，具备工作区写权限的命令仍可写入 PE 可执行文件并作为 Windows 进程启动。因此，提供者均保持上报 `partial`。彻底禁用 WSL 互操作需修改发行版级配置文件 `wsl.conf`（`[interop] enabled=false`），`disabled` 选项不会代为修改该系统配置。遮蔽状态会在执行结果的 sandbox 信息中上报为 `windowsDrive: "masked"`（或 `"visible"`），但该扩展字段仅存在于结果对象与测试断言中——当前固定版本 Harness 的 sandbox 类型及模型侧注记仅传递 `mode`、`denied`、`enforcement` 与 `runnerFailed`，不会传入模型上下文。

执行 `pnpm run probe:sandbox` 可在本地环境中演示该能力边界，并以 `INFO` 级别记录互操作逃逸行为。

### 失败模式

两项沙箱提供者均采用 fail-closed 设计。当发行版中缺少可用 `bwrap` 时，`WslSandbox` 抛出 `SandboxUnavailableError`，所有受限命令统一报错 `SANDBOX_UNAVAILABLE`，绝不静默降级为无沙箱执行。错误输出中的 `read-only file system` 会归类为沙箱拒绝，以便工具层引导模型按规范申请放宽权限。

探测失败的结果**不会**写入缓存：进程生命周期内仅缓存成功状态，因此在应用运行期间补装 `bubblewrap` 后，下一条命令即可立即生效（见 [`lib/probe-cache.js`](../lib/probe-cache.js)）。

因目标发行版缺失、已停止运行或未注册而无法启动命令时，将触发独立错误处理：`wsl.exe` 会在 stdout 输出 `WSL_E_*` 错误码而 stderr 为空，`WslShellExecutor` 会将其解析为明确指明发行版名称与恢复步骤的错误信息，而非输出无意义的裸非零退出码。该错误刻意不归入沙箱错误码体系，避免误导模型通过申请更高权限来解决发行版不存在的问题。

在任意提供者配置 `sandbox: false` 可关闭对应沙箱功能；关闭后命令将不受约束执行，`sandboxMode` 返回 `undefined`。

## 错误码

插件向上抛出带错误码的 peer 错误实例并由工具层统一映射：`FS_*` 错误码经 `FsError` 包装，`SANDBOX_UNAVAILABLE` 与 `SANDBOX_INVALID_ROOT` 经 peer 的 `HarnessError` 子类（`SandboxUnavailableError` / `SandboxInvalidRootError`）包装，`wsl.exe` 自身故障也有独立错误归类。下表汇总了插件自身可能抛出的全部错误码，供模型及排查权限拒绝时对照。其中 `FS_OUTSIDE_DISTRO` 与 `FS_READ_DENIED` 为插件扩展错误码，未包含在 peer 的 `FS_ERROR_CODES` 词表中：工具层仅会针对 `FS_SANDBOX_DENIED` 附带提权引导，其余错误码均按原有语义透传。盘符路径经 [`lib/fs-routing.js`](../lib/fs-routing.js) 委托宿主文件系统栈所产生的错误属于宿主 peer 层，不列入本表；GUI 文件服务沿用内置 `workspace-files` 行，其通信拒绝对话遵循内置 `workspace-file/*` 协议方言（详见表后说明）。

| 错误码 | 抛出方 | 含义 | 解除方式 |
|---|---|---|---|
| `SANDBOX_UNAVAILABLE` | `WslSandbox.confine`；`effectiveDenyMasks`（命令与受限写入层面） | 请求的沙箱模式无法强制生效：发行版缺少可用 `bwrap`；或配置了 `denyReads` 但路径事实探测失败或结果不完整 | 在发行版内安装 `bubblewrap`（探测失败不缓存，安装后立即生效），或配置 `sandbox: false`。若为 `denyReads` 解析失败，请修复发行版访问状态或清空 `denyReads`（工具层固定模板可能会提示放宽至 `danger-full-access`，该方式仅跳过沙箱检查，并非修复原因） |
| `SANDBOX_INVALID_ROOT` | `effectiveWritableRoots`（两项提供者）；`effectiveDenyMasks` | `writableRoots` 或 `additionalWritableRoots` 条目格式错误、指向跨环境路径或未通过物理目录存在性校验；或 `denyReads` 遮蔽范围覆盖了工作区或某个 `writableRoots` 条目；或遮蔽条目未通过内核核对（位于大小写不敏感文件系统上导致改写大小写仍为同一对象，或发行版环境缺少核对能力，错误信息以 `Invalid denyReads entry` 开头） | 修正路径条目：请先创建目录，使用绝对 Linux 路径或 `~/...` 语法，且须使用真实物理目录而非符号链接。若与遮蔽名单冲突，请移除对应名单项或多余授权。若遮蔽条目被拒，请将该文件迁入发行版原生文件系统或移除该项；若发行版缺少 `stat` 或 `tr`，请安装 GNU coreutils |
| `FS_SANDBOX_DENIED` | `WslFileSystem.checkedTarget`；`lib/fsio-agent.js`（受限驻留 agent 挂载表拦截写入，依据内核 `read-only file system` 映射） | 文件策略拒绝了写入操作：当前处于 `read-only` 模式，目标路径超出有效可写根范围，或被驻留 agent 的内核沙箱挂载表拦截 | 在合规场景下为该操作申请更宽权限模式，或将目标目录纳入会话工作区/授权根 |
| `FS_OUTSIDE_DISTRO` | `WslFileSystem.worldPath`；`WslFileSystem.mutationAgent`（当策略工作区归属另一发行版时，先于绑定检查拒绝写入，与命令层面守卫口径一致）；`WslFileSystem.moveFile`（移动的两端分属不同发行版时拒绝） | `worldPath` 拒绝：`distro` 已固定（`default` 或指定名称）且 `restrictToDistro` 开启，而访问目标指向**另一发行版**（当 `distro: ''`/`auto` 时，UNC 目标按各自发行版路由，不触发此限制）。`mutationAgent` 拒绝：策略工作区归属其他发行版。`moveFile` 拒绝：源与目标分属两个发行版，而移动是在单一发行版内的一次重命名。三者均属于配置边界限制而非沙箱模式拒绝 | 将 `distro` 设为默认自动路由（`''` / `auto`），或切换至目标所属发行版打开会话；变更操作另须保证策略工作区与会话发行版一致。放宽权限模式**无法**绕过此限制；跨发行版移动请改为复制内容后删除原文件 |
| `FS_READ_DENIED` | `WslFileSystem` 的读取入口（`stat`、`lstat`、`readText`、`streamText`、`readBytes`、`readByteRange`、`listDir`、`watch`）与变更入口（`writeText`、`writeBytes`、`editText`、`patchText`、`deleteFile`、`moveFile` 的源/目的路径；变更入口仅在 `workspace-write` 下校验） | 目标路径命中本会话的 `denyReads` 隐藏名单（按物理路径比对，错误提示分为 `cannot read` 与 `cannot modify` 两种） | 此为配置层主动隐藏策略而非沙箱权限不足，放宽沙箱模式无法解除。请由用户自行处理该文件，或按需调整 `denyReads` 配置 |
| `FS_NOT_OBSERVED` | `lib/fs-substrate.js`（`writeText`、`writeBytes`；对应 agent 的 `exists` 返回结果，于 `lib/fsio-agent.js` 映射） | 受守卫的新建请求（`createIfAbsent`）指向一个已存在且此前未曾读取的文件 | 先读取该文件确认内容与版本，再使用受版本守卫的覆盖或编辑操作 |
| `FS_STALE_VERSION` | `lib/fs-substrate.js`（`writeText`、`writeBytes`、`editText`；对应 agent 的 `stale` 返回结果，于 `lib/fsio-agent.js` 映射） | 调用方持有的文件版本已过期（文件在读取后被外部修改或已删除） | 重新读取文件获取最新内容与版本号后重试 |
| `FS_PERMISSION_DENIED` | `lib/fsio-agent.js`（发行版 `EACCES`/`EPERM` 映射为 `perm` 原因；变更路径上的只读挂载拒绝仍优先归类为 `FS_SANDBOX_DENIED`） | 发行版内核或文件系统拒绝常规访问权限（非沙箱只读挂载边界所致） | 核查发行版内文件或目录的 POSIX 权限、属主及 WSL 挂载权限 |
| `FS_IO_ERROR` | 文件系统栈：`lib/fs-decisions.js`（底座不可用）、`lib/fsio-agent.js`（`loop`/`io` 或畸形响应记录）、`lib/wsl-filesystem.js`（无法映射的路径或 `SandboxUnavailableError`）及 `WslFileSystem.watch` | 兜底 I/O 故障：最常见原因为驻留 agent 不可用或发行版返回底层 I/O 错误（即上述 fail-closed 行为）。另常见于监听目标超出所选发行版范围、或配置 `denyReads` 时探测发行版路径事实失败（附带 `denyReads: could not read the distro's path facts`）以及名单校验被拒（映射自 `SandboxInvalidRootError`，附带 `Invalid denyReads entry` 详情） | 通过 `wsl.exe -l -v` 核查发行版状态并重启会话以恢复驻留 agent；目录/文件监听目标须位于发行版内（监听逻辑运行在 [`lib/watcher.js`](../lib/watcher.js)）；`denyReads` 相关故障请修复发行版连通性或清空/修正名单配置 |
| `FS_NOT_FOUND` | `lib/fsio-agent.js`（agent 返回 `notfound`/`notdir` 或空路径）及宿主盘符文件栈 | 目标路径不存在（常规文件缺失响应） | — |
| `FS_NOT_REGULAR_FILE` | `lib/fsio-agent.js`、`lib/fs-substrate.js` | 在要求普通文件的操作中遇到了目录、符号链接或设备节点 | 将操作目标修正为普通文件 |
| `FS_NOT_DIRECTORY` | `lib/fsio-agent.js`（`listChildren`） | 目标路径不是目录，无法枚举子项 | 对有效目录路径执行列目录操作 |
| `FS_NOT_TEXT` | `lib/fsio-agent.js`、`lib/fsio-text.js` | 文件内容非有效 UTF-8 文本（抽样检测到 NUL 字节或解码失败） | 非策略拒绝：请仅读取文本文件，二进制内容请改用命令行工具处理 |
| `FS_TOO_LARGE` | `lib/fsio-agent.js` | 文件体积超出本次操作允许读取的字节上限 | 改用分段读取（`WslFileSystem.readByteRange`）替代全量读取，或调高调用方字节限制 |
| `FS_ABORTED` | `lib/fsio-agent.js`、`lib/fsio-text.js` | 调用方传入的 `AbortSignal` 在操作前或执行过程中触发中止 | 非权限拒绝，由调用方主动取消；重新发起操作即可 |
| `FS_EDIT_NOT_FOUND` | `lib/fsio-text.js`（`applyLiteralEdit`） | `old_string` 为空或在目标文件中未找到匹配片段 | 提供文件中确实存在的 `old_string` 内容 |
| `FS_AMBIGUOUS_EDIT` | `lib/fsio-text.js`（`applyLiteralEdit`） | `old_string` 在文件中出现多处匹配且未启用 `replace_all` | 补充上下文使 `old_string` 唯一，或设置 `replace_all: true` |
| `FS_PATCH_MISMATCH` | `lib/fs-substrate.js`（`patchText`；参考 `docs/AGENT-PROTOCOL-V7.md`） | patch hunk 中的 `oldLines` 与指定行号位置的当前文件内容不匹配（文件在读取与提交之间已发生变化） | 重新读取最新文件内容并据此重构 patch hunk |
| `FS_SAME_TARGET` | `lib/fs-substrate.js`（`moveFile`） | `moveFile` 的源路径与目标路径解析指向同一个实体文件 | 指定两个不同的路径，或取消无意义的移动操作 |

GUI 文件服务沿用内置 `workspace-files` 行，因此其接口拒绝报错遵循宿主 peer 自身的 `workspace-file/*` 方言（格式错误的分页请求则返回 `gateway/bad-request`），而不直接抛出本插件的 `FsError`；不过插件作为底层经路由 `ctx.fs` 提供方，当 agent 发生中断时仍会上报 `FS_IO_ERROR` 并交由宿主服务转译。

搜索工具的拦截同样不经上表：`subprocess-wsl` 的 `denyReads` 守卫拦截搜索请求时，直接以 ripgrep 错误码 `2` 终止并将说明写入 stderr，提示语言随应用配置切换。

此外还有两类故障源自 `wsl.exe` 自身机制（过去常以静默或误判形式出现，现由插件显式捕获并翻译）：

| 故障类型 | 底层表现 | 插件处理策略 |
|---|---|---|
| 发行版缺失、已停止或未注册 | 通过 **stdout** 输出 `Wsl/Service/WSL_E_*` 错误码（部分版本为 UTF-16 编码），stderr 为空且退出码 `255` | `WslShellExecutor` 自动剥离 NUL 字节并解析该错误码，抛出指明发行版名称与修复建议的明确报错；刻意不归为沙箱错误，防止提示通过提权绕过 |
| 无法进入目标工作目录 | stderr 打印单行中继警告但命令退出码为 **0**，且命令实际在根目录 `/` 中执行 | `WslShellExecutor` 主动识别该错误信息并按目录切换失败报错，附带恢复方案，杜绝将错误路径上的执行结果误报为成功 |

在文件系统写入被拒绝时，模型上下文会前置展示工具层注入的两行说明：`[sandbox: file access denied under <mode> mode]` 与 `[sandbox: escalation available — retry this exact operation once with sandbox_permissions (the narrowest wider mode that suffices) + justification; the approval prompt asks the user]`。若错误码不是 `FS_SANDBOX_DENIED`，工具层不会附加这两行提示——这也是插件专门区分 `FS_OUTSIDE_DISTRO` 与 `FS_READ_DENIED` 错误码的设计原因。

## 运行时镜像

仓库源码位于 WSL 发行版内。由于 DSH profile 只能链接 Windows 本地路径，而 pnpm 会将 `link:\\wsl.localhost\...` 重写为失效的 `/wsl.localhost/...` 符号链接，Harness 宿主无法直接从发行版检出目录加载插件。

插件通过位于 `default-workspace/dsh-plugin-wsl` 的 Windows 副本作为运行时镜像；执行 `pnpm run sync:windows`（底层调用 [`test/probe/sync-to-windows.sh`](https://github.com/Big-Dao/dsh-plugin-wsl-env/blob/main/test/probe/sync-to-windows.sh)）即可将发行版工作树同步至该镜像目录。

运行时镜像按设计不携带开发用的 `node_modules`：Harness 在加载链接插件时会把清单声明的 peer 依赖解析到安装目录下的唯一宿主副本，从而确保镜像与主进程共享同一套 peer 实例；第三方运行时 `dependencies`（当前为 `yaml` 与 `semver`）则由同步脚本复制到镜像自己的 `node_modules`，因为宿主只转发 peer 包。由于独立子进程（doctor CLI、`DSH_WSL_DOCTOR`）不经过宿主加载器解析，应用内入口会将当前进程实际解析出的 peer 版本快照显式传递给 doctor；即使部分 peer 未加载，该传递结果仍作为权威依据（缺失项记为 `unchecked`），不再回退扫描插件目录旁的残留依赖目录。镜像目录上方若存在历史遗留的旧 `node_modules`（例如宿主升级前遗留），既不参与运行时模块解析，也不纳入健康检查范围。

## 测试分层

| 分层 | 位置 | 需要 Harness |
|---|---|---|
| 风格与打包校验 | [`test/style.mjs`](https://github.com/Big-Dao/dsh-plugin-wsl-env/blob/main/test/style.mjs) | 否 |
| 语法校验 | [`test/syntax.mjs`](https://github.com/Big-Dao/dsh-plugin-wsl-env/blob/main/test/syntax.mjs) | 否 |
| 构建一致性 | [`test/build-freshness.mjs`](https://github.com/Big-Dao/dsh-plugin-wsl-env/blob/main/test/build-freshness.mjs) | 否；在临时目录重跑真实构建并与仓库 `lib/`、`client.js` 逐字节比对，可同时捕获 `lib/` 中的残留孤立文件 |
| 类型检查 | 对 `test/**`、`types/*.d.ts`、`scripts/doctor*.mjs`、`scripts/doctor/**/*.mjs` 与 `client/**` 运行 `tsc --noEmit`（`src/` 由构建编译阶段直接检查） | 否 |
| 单元测试 | `test/*.test.mjs` | 否 |
| 需求追踪核验 | [`scripts/check-requirements.mjs`](https://github.com/Big-Dao/dsh-plugin-wsl-env/blob/main/scripts/check-requirements.mjs) | 否；确保每条已引用测试文件真实存在并接入执行链路 |
| 文档一致性 | [`scripts/check-doc-consistency.mjs`](https://github.com/Big-Dao/dsh-plugin-wsl-env/blob/main/scripts/check-doc-consistency.mjs) | 否；校验重复事实参数、doctor CLI 契约及双语文档标题与键值对齐 |
| 沙箱探针 | [`test/probe/sandbox.sh`](https://github.com/Big-Dao/dsh-plugin-wsl-env/blob/main/test/probe/sandbox.sh) | 否；直接基于生成的 `bwrap` 参数进行实机验证 |
| Harness 探针 | [`test/probe/run.sh`](https://github.com/Big-Dao/dsh-plugin-wsl-env/blob/main/test/probe/run.sh)、`terminal.sh`、`sandbox-shell.sh`、`interop-shell.sh`、`picker.sh`、`fs-routing.sh`、`missing-wsl.sh`、`sandbox-off.sh`、`native-session.sh` | 是；需 Windows、WSL2、已装配 profile 与链接的插件目录 |
| 发行版探针 | [`test/probe/substrate.sh`](https://github.com/Big-Dao/dsh-plugin-wsl-env/blob/main/test/probe/substrate.sh)、`watch.sh`、`agent.sh`、`exec.sh`、`session-sandbox.sh`、`cache-write.sh`、`gui-preview.sh`、`file-reference-9p.sh` | 仅需 Windows 与 WSL2（无需启动 Harness 或 profile）；直接在配好 Node 的发行版终端中运行并经互操作通道调用 `wsl.exe` |
| 宿主探针 | [`test/probe/mode.sh`](https://github.com/Big-Dao/dsh-plugin-wsl-env/blob/main/test/probe/mode.sh) | 仅需 Windows Node，无需 Harness |
| 探针辅助模块 | `test/probe/` 下的 `*-probe.mjs`、`*-probe.yml` 以及独立测试器（`gui-preview.mjs`、`native-session.mjs`、`fs-probe.mjs`、`fs-queue.mjs`） | 由上述脚本按需加载调用 |

执行 `pnpm test` 将按序运行 `lint:style`、`lint:links`、`lint:requirements`、`lint:docs`、`test:syntax`、`lint:build`、`lint:types` 与 `test:unit`。
[`test/probe/run-all-when-closed.sh`](https://github.com/Big-Dao/dsh-plugin-wsl-env/blob/main/test/probe/run-all-when-closed.sh) 会在应用退出后运行完整真机探针套件（传入 `--include-fs` 时将 `run.sh` 置于首位执行）。

单元测试分为两类：多数用例仅依赖 Node 内置模块；少数集成单测（[`test/composition.test.mjs`](https://github.com/Big-Dao/dsh-plugin-wsl-env/blob/main/test/composition.test.mjs)、[`test/fs.boot.test.mjs`](https://github.com/Big-Dao/dsh-plugin-wsl-env/blob/main/test/fs.boot.test.mjs)、[`test/fsio-agent.test.mjs`](https://github.com/Big-Dao/dsh-plugin-wsl-env/blob/main/test/fsio-agent.test.mjs) 与 [`test/provider.test.mjs`](https://github.com/Big-Dao/dsh-plugin-wsl-env/blob/main/test/provider.test.mjs)）会引入固定版本的 `@deepseek-ai/*` 开发依赖以验证真实 Loader patch 算法及服务契约。在首次检查前运行一次 `pnpm install` 即可建立测试树；运行时 `dependencies` 包含 `yaml` 解析/编辑库，随包安装。CI 在 Linux 与 Windows 上分别通过 Node 22 与 Node 24 执行 `pnpm test`，并在 Node 24 上执行 `pnpm run test:coverage`（阈值特性需 Node 22.8+）。由于 `engines` 明确要求 `^22.19.0 || >=24.0.0`（对应 Harness 宿主最低版本），Node 20 已主动移除支持。针对真实桌面端与 WSL 的集成校验由托管工作流 `.github/workflows/cloud-wsl-gate.yml` 负责自动装配 Ubuntu 环境并在桌面应用退出后执行 19 项闭合探针套件；仅当工作流归档了完整日志与结果文件且全部 19 项均为 `PASS`（无 `SKIP`/`NOT RUN`）时，方构成有效的真机通过证据。

各 shell 探针脚本共用 [`test/probe/env.sh`](https://github.com/Big-Dao/dsh-plugin-wsl-env/blob/main/test/probe/env.sh)（自动推导当前机器的 Windows 用户名、默认发行版与检出目录的 UNC 路径）；Node 探针脚本则共用 [`test/probe/env.mjs`](https://github.com/Big-Dao/dsh-plugin-wsl-env/blob/main/test/probe/env.mjs)。所有探针均不硬编码个人信息，YAML overlay 模板以 `@NAME@` 占位符形式保存，在运行期动态替换为本机配置。

## 文件布局

`lib/` 与根目录 `client.js` 均为构建产物：服务端模块源码位于 `src/<name>.ts`，客户端模块源码位于 `client/<name>.js`（入口为 `client/index.js`），执行 `pnpm run build` 后分别生成 `lib/<name>.{js,d.ts}` 与 `client.js`。切勿直接手工编辑上述产物——若仓库提交字节与真实构建结果不一致，或 `lib/` 中出现残留孤立文件，`lint:build` 均会报错失败。

模块按逻辑职责划分为五层（详见 R0 架构演进规划）：**core**（无运行时 peer 依赖的基础机制：路径转换、bwrap 参数构造、agent 协议、fsio 原语与 doctor 采集器）、**confinement**（沙箱、scope 与隔离边界）、**provider**（`ctx.shell`、`ctx.fs`、`ctx.subprocess` 等核心服务接管）、**environment**（官方 `ctx.execHosts` 扩展集成）与 **integration**（UI 面板、doctor 命令/工具与提示词适配）。`test/style.mjs` 中的图层门禁仅允许 `provider` 与 `integration` 层在运行时导入 `@deepseek-ai/*` 包；`core` 与 `confinement` 必须保持运行时 peer-free（允许不生成运行时导入的 `import type`）。物理目录拆分将留待 R3 monorepo 阶段推进，现阶段先通过静态规则门禁锁定依赖方向。

```text
src/<name>.ts         the sources — edit THESE; each builds to lib/<name>.{js,d.ts}
client/               web client sources — edit THESE; builds to root client.js
agent/wsl-agent.sh    the resident in-distro agent (POSIX sh, coreutils only)
cordis.patch.yml      the bundle configuration layer (dsh.bundle), commented
examples/             one machine-local profile layer, for comparison
locale/               the Plugins-page display metadata (title/description)
scripts/              the build (build.mjs), doctor CLI (doctor.mjs + doctor/*.mjs),
                      release helpers (check-release-tag.mjs, changelog-section.mjs),
                      and distro-side bootstrap installer (bootstrap.sh)
test/                 unit tests, the style/build/type gates, and the probes
docs/                 this file, the configuration and limitation references,
                      the release checklist, and the archived designs
```

模块按字母顺序排列：

```text
src/agent-confined.ts        the confined residents' factory (one per policy)
src/agent-errors.ts          the error a resident outage rejects with
src/agent-exec.ts            the agent-backed shell execution handle
src/agent-protocol.ts        the wire protocol codecs (pure)
src/agent-shared.ts          the per-distro resident shared by every provider
src/agent.ts                 the resident in-distro agent's host side
src/allowed-devices.ts       in-distro verification and non-fatal diagnostics for
                             the default-off allowDevices passthrough allowlist
src/auto-preset-seam.ts      live state of auto-preset's creation-time createSession
                             seam for the in-app doctor
src/auto-preset.ts           per-session environment selection
src/bwrap.ts                 the bwrap command line every confinement site
                             assembles (no imports, so a bare checkout can
                             assert it)
src/client-host.ts           the bare-name host half — a deliberate no-op that
                             anchors the browser client
src/collected-exec.ts        the shared collected-handle lifecycle: lazy
                             fallback, tail readers, cancellation and drain
src/cwd-prompt.ts            rewrites the working directory; applies the temporary
                             prompt adapters to the distro's POSIX form
src/deny-reads.ts            in-distro denyReads resolution, case-folding check,
                             mask deduplication, and TTL cache
src/deny-reads-fact.ts       the probe fact-line recognizer shared by the
                             runtime resolver and the standalone doctor
src/distro-route.ts          the pure distro-mode selector (pinned / workspace /
                             default) shared by shell, fs, preflight and env
src/doctor-live.ts           merges the live resident's status into a collected
                             doctor report
src/doctor-process.ts        the bounded doctor subprocess collector shared by the
                             report and command runners
src/doctor-report.ts         in-process doctor collector used by the tool
src/environment-watch.ts     in-app doctor watch for a mounted ctx.execHosts
                             registry with confined/unconfined handle status.
                             并把每个 WSL handle 及其发行版（不论是否 confined）
                             登记到注册表，供 wsl-hosts.ts 的共享查询读取。
src/environment-daemon-stage.ts
                             daemon/bwrap-shim content-addressed staging,
                             protocol banner parse, Node range check
src/environment-diagnostics.ts
                             runtime preparation progress and workspace-changes
                             recorder diagnostics
src/environment-electron-runtime.ts
                             Linux Electron archive upload/bootstrap, opt-in root
                             dependencies, and Host V8 runtime verification
src/environment-install-caches.ts
                             shared installer cache maps and test reset hooks
src/environment-installer-primitives.ts
                             shared wsl argv, stdin copy, bounded fetch,
                             single-flight, and atomic mktemp/mv -T shell lines
src/environment-node-bootstrap.ts
                             distro Node probe and managed Node download/upload
                             bootstrap (curl with host upload fallback)
src/environment-ripgrep-bootstrap.ts
                             distro ripgrep probe and managed SHA-512/SHA-256
                             ripgrep package bootstrap
src/environment-transport.ts runtime preparation and confined bwrap + scope
                             ExecHostTransport (graceful close and kill timers)
src/environment-wsl-config.ts automatic WSL distro discovery provider for
                             ctx.execHosts (lazy registration + cleanup)
src/environment-wsl-core.ts  thin facade re-exporting the environment core
                             submodules above (unchanged public surface)
src/environment-wsl-schema.ts shared Schemastery schema and option builder for
                             environment-wsl and environment-wsl-config
src/environment-wsl.ts       explicit single-distro ctx.execHosts provider
src/exec-host-workspace.ts   WSL workspace path normalization (pure)
src/exec-host-files.ts       read-only WSL workspace file adapter over
                             upstream ExecHostFiles, with containment and search
src/exec-host-sandbox-grants.ts
                             WSL execHosts additionalWritableRoots injector
src/facade-method-stack.ts   HMR-safe combined wrapper stack for host facade
                             methods, shared across module instances
src/file-reference-wsl.ts    WSL-aware ctx.fileReferences provider: host
                             workspaces use upstream local search, WSL uses routed fs
src/fs-decisions.ts          the filesystem provider's policy decisions (pure,
                             unit-testable in a bare checkout)
src/fs-routing.ts            WslRoutingFileSystem, the root-plane ctx.fs
src/fs-substrate.ts          the agent substrate's provider-shaped operations
src/fs.ts                    the ctx.fs subpath entry point
src/fsio-agent.ts            fsio's mechanics over the agent's FS frames
src/fsio-text.ts             the peer's pure text mechanics, replicated pending
                             the upstream fsio export (UPSTREAM-FSIO-EXPORT.md)
src/git-exec.ts              the agent-backed execution handle for the
                             git-snapshot spawn
src/git-route.ts             which git spawns belong inside the distro (pure)
src/http-route.ts            peer-free HTTP JSON helpers and route context faces
src/index.ts                 public provider exports
src/listing.ts               pure directory listing and breadcrumb helpers
src/messages.ts              the en/zh message catalogs and the host-locale wiring
src/native-agent.ts          native binary selection and preparation
src/native-verdict.ts        pure clock-injected cooldown policy deciding when a
                             demoted native agent may be retried
src/open-in-app.ts           authenticated route launching VS Code via
                             vscode-remote URI with ELECTRON_RUN_AS_NODE scrubbed
src/owned-path.ts            HOME-subpath symlink guards for plugin caches
src/paths.ts                 pure conversion between the three path formats
src/peer-versions.ts         host-resolved peer versions handed to the standalone
                             doctor CLI
src/picker.ts                WslDirectoryPicker (ctx.directoryPicker)
src/plugin-update.ts         the panel's version and one-click upgrade route
src/policy-config.ts         peer-free policy validator, non-destructive YAML
src/policy-core.ts           pure runtime-agnostic policy defaults, presets and helpers
                             patch editor, and distro toolchain cache detector
src/policy-route.ts          the panel's security/cache policy route over /api
src/ports.ts                 the listening-port snapshot behind DSH_WSL_PORTS
src/preflight.ts             session-start environment advisories
src/preset-choice.ts         whether a new session adopts the WSL preset (pure)
src/preset-meta.ts           localized display metadata for the WSL presets
src/probe-cache.ts           which probe verdicts may be remembered (pure)
src/provider-common.ts       distro, home, runtime and writable-root helpers
src/provider-marker.ts       Symbol.for prototype brand identifying plugin-owned
                             root-plane providers
src/ptc-runtime-wsl.ts       root-plane run_code runtime: routes WSL targets to a
                             per-distro upstream NodePtcRuntime
src/ptc-wsl-bridge.ts        host-side stdio multiplexer handle and the active marker
src/ptc-wsl-launcher.ts      frame protocol and the in-distro fd 7 launcher source
src/ptc-wsl-stage.ts         worker bundle resolution and content-addressed staging
src/remote-workspace-entry-route.ts opt-in authenticated placeholder creation route
src/remote-workspace-entry.ts plan/create idempotent remote-workplace placeholders
src/remote-workspace-files.ts map official placeholder paths to WSL reads
src/remote-search.ts         remote-workspace rg SubprocessHandle bridge
src/remote-terminal.ts       remote-workspace placeholder → WSL terminal route
src/remote-watch.ts          peer-free multiplexed in-distro Node fs.watch hub and adaptive polling fallback
src/remote-git.ts            WSL-hosted private git snapshots/diff/blob reads
src/remote-changes.ts        remote turn-change records and numstat parsing
src/workspace-changes-wsl.ts upstream local recorder + remote WSL workspaceChanges
src/workspace-migration-core.ts Layer A → B workspace migration runner, pending-entry reconciliation and rollback
src/workspace-migration-plan.ts candidate workspace migration planner
src/workspace-migration-state.ts migration journal and retry/rollback request persistence
src/workspace-migration.ts    Host row: startup migration, request queue and readiness wait
src/workspace-migration-route.ts HTTP route for migration status, retry and rollback
src/wsl-host-handle.ts       case-insensitive WSL execution-host handle resolution
src/run-code-guard.ts        fail-closed Host-only guard and WSL tool bridges
src/office-output-bridge.ts  Office output path mapping + daemon visibility probe for WSL
src/wsl-worktree.ts          Layer B worktree bridge: daemon Git + host cwd switching
src/wsl-worktree-service.ts  Layer B ctx.worktrees service bridge (pre-start, lifecycle, archive cleanup)
src/lsp-confinement.ts      peer-free LSP confinement mask cache and worktree call context
src/lsp-fs-wsl.ts            isolated fs adapter for the Layer B WSL LSP group
src/lsp-subprocess-wsl.ts    isolated subprocess adapter for the Layer B WSL LSP group
src/sandbox-core.ts          the probe-and-confinement core, free of DSH peers
src/sandbox-exec.ts          agent-backed collected handle (with one-shot
                             fallback) for routed root-plane bwrap spawns
src/sandbox-provider.ts      WslSandboxProvider (ctx.sandbox), two-world root-plane
                             sandbox routing host vs distro UNC roots
src/sandbox-route.ts         pure rewrite, distro provenance marker and GIT_*
                             scratch-bind injection for root-plane bwrap spawns
src/sandbox.ts               the distro-side bwrap confinement shared by both
                             providers, bound to the peer's failure type
src/search-deny.ts           pre-rg denyReads search guard (spelling checks,
                             physical-path checks, exclude globs)
src/search-exec.ts           the agent-backed execution handle for a search
src/search-route.ts          which execution world a search spawn belongs to (pure)
src/service-takeover.ts      deferred same-name service registration avoiding
                             HMR/recomposition collisions
src/session-mode-coordination.ts
                             process-wide registry of sessions owned by an
                             active session-mode repair
src/session-mode-policy.ts   the pure session and workspace mode classification policy
src/session-mode-seam.ts     live state of the pre-mount session-mode repair
                             seam for diagnostics
src/session-modes-state.ts   the atomic session mode conversion audit journal
src/session-modes.ts         Host row: mode snapshot service, session-mode repair seam and audit
src/session-modes-route.ts   HTTP route for the mode snapshot and session-mode repair
src/session-runtime.ts       shared session runtime and agent lifecycle
src/session-scope.ts         systemd scope creation and cleanup
src/shell-env.ts             registers the DSH_WSL_* environment variables
src/shell.ts                 the ctx.shell subpath entry point
src/socket-isolation.ts      the socket facts probe and the /dev/null masks a
                             confined command's stance binds
src/state-io.ts              peer-free DSH_HOME resolver and atomic JSON writer
src/status.ts                the panel's route (distro list, one distro's
                             quick doctor, and the --fix-owned repair over /api)
src/subprocess.ts            WslSubprocessRuntime (ctx.subprocess), the GUI
                             terminal window
src/takeover-report.ts       in-app doctor check reporting the active provider for
                             subprocess, fs, directoryPicker and sandbox
src/terminal-activity.ts     the distro-side activity probe for idle terminal
                             reclamation
src/terminal-route.ts        which execution world a terminal launch belongs to (pure)
src/update-check.ts          the once-a-day update notice (fact store +
                             host-delegated check)
src/watcher.ts               in-distro file watching for WslFileSystem.watch
src/windows-path-core.ts     pure WSL <-> mapped Windows drive conversion shared by host and browser
src/windows-paths.ts         mapped-drive detection, authenticated view route, and prompt guidance
src/worktree-grants.ts       distro-side linked-worktree shared .git writable-root
                             grants via ctx.sandboxPolicy
src/writable-roots.ts        writableRoots / additionalWritableRoots resolution,
                             filtering, physical-directory check, and live
                             configured-roots registration
src/wsl-doctor-command.ts    the `/wsl-doctor` UI command row (spawns the
                             standalone doctor CLI)
src/wsl-doctor-tool.ts       the `wsl_doctor` model tool row (in-process diagnosis)
src/wsl-filesystem.ts        WslFileSystem (ctx.fs)
src/wsl-hosts.ts             WSL host registry queries (isWslHost / wslHostDistro / wslHostHandles)
src/wsl-host-skills.ts       Windows-host user skills for Layer B WSL-only lookups
src/wsl-shell.ts             WslShellExecutor (ctx.shell)
src/wsl.ts                   wsl.exe interop primitives (no DSH imports)
src/yaml-scan.ts             read-only YAML AST row scanners shared by the
                             preset helper, doctor and policy editor
```

`package.json` 仅随包发布仓库树中的指定子集；`files` 列表即发布契约，一旦其中条目不再匹配任何受跟踪文件，`pnpm run lint:style` 将直接报错失败。

## 推理记录在哪里

- [`CHANGELOG.md`](../CHANGELOG.md) 记录每次发布的版本变更，并在迁移段落明确指出此前已失效或变更的行为描述。
- [`REQUIREMENTS.zh.md`](REQUIREMENTS.zh.md) 是面向维护者的需求追踪矩阵（中文，随 npm 包发布）：为每项成文的行为承诺分配编号，记录其规范来源与验证方式，并跟踪待完成事项。
- [`docs/README.zh.md`](README.zh.md) 与 [`README.md`](../README.md) 反映插件当前的最新状态。

## 诊断

`pnpm run doctor`（及其只读别名 `pnpm run diagnose`）提供覆盖上述全链路能力的运维诊断入口。工具会自动探测 Windows/WSL 版本、发行版及登录 shell、`bubblewrap`、systemd/Linger 状态、peer 版本下限、新 agent 握手与残留会话 scope，并输出带有版本号的结构化 `doctorReport`（入口 `scripts/doctor.mjs` 及其 `scripts/doctor/*.mjs` 子模块，进程内采集由 `lib/doctor-live.js` 承担），同时为每项异常附带可操作的修复建议。同一套诊断契约面向三个入口提供服务：无 peer 依赖的独立 CLI（确保插件自身运行时受损时仍可诊断排查）、`/wsl-doctor` UI 命令（在宿主侧派生 CLI 子进程并与模型对话历史隔离渲染）以及 `wsl_doctor` 模型工具（在进程内通过 `lib/doctor-live.js` 合并活跃驻留 agent 状态）。侧边栏环境面板也会基于同一接口展示快速摘要与完整只读诊断报告，发现可修复状态后由用户显式确认再触发 `--fix-owned` 插件自有状态修复。诊断支持按范围裁剪执行（CLI 支持 `--quick` 与 `--sections <csv>`，模型工具支持 `depth` 与 `section`），并按发行版分组输出逐项判定结论。各入口用法与判定契约详见 [DIAGNOSTICS.zh.md](DIAGNOSTICS.zh.md)。
