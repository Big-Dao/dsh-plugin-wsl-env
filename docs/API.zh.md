# API 表面

[English](API.md)

已发布的 API 为各编译模块旁生成的 `lib/*.d.ts`（由 `pnpm run build` 保持逐字节最新，出现漂移时 `lint:build` 失败）。消费者可导入的子路径以 `package.json` 的 `exports` 为准，本页提供快速索引。

| 子路径 | 导出 | 说明 |
|---|---|---|
| `.` | — | 宿主机根侧的空操作插件：挂载在裸包名处，用于锚定下方的浏览器客户端（0.21.0 前曾直接解析到执行器自身，现已移至 `./shell`） |
| `./shell` | `WslShellExecutor` | 面向模型的 shell 执行器（`ctx.shell`），挂载在 WSL preset 的隔离 realm 内 |
| `./client` | —（无可导入表面） | 宿主机 Web 客户端加载器为裸包名行加载的浏览器端模块（由 `client/` 经 `pnpm run build` 打包为 `client.js`）：包含侧边栏状态面板、主机模式警示条与访问模式提示 |
| `./fs` | `WslFileSystem` | 发行版内文件系统提供者（`ctx.fs`） |
| `./index` | `WslShellExecutor`、`WslFileSystem`、`doctorReport`、`effectiveMaskWindowsDrive`、… | 组合根完整具名导出（`doctorReport` 供需要版本化 doctor 报告的集成工具调用） |
| `./fs-routing` | `WslRoutingFileSystem` | 根平面路径坐标路由器 |
| `./wsl` | `defaultShell`、`listDistros`、`shellArgs`、`wslTerminalArgv`、… | `wsl.exe` 互操作基础原语 |
| `./agent` | `WslAgent` | 常驻 agent 传输层 |
| `./subprocess` | `WslSubprocessRuntime` | 终端与子进程运行时 |
| `./preflight` | `wsl-preflight` 行 | 会话启动预检提示（亦在插件加载时以 `startup: true` 执行一次） |
| `./cwd-prompt` | `wsl-cwd-prompt` 行 | 将运行时上下文工作目录改写为发行版 POSIX 路径 |
| `./environment-wsl` | `environment-wsl` 行（可选 `ctx.execHosts` 提供者） | 将单个 WSL 发行版注册到官方 `ctx.execHosts`，按协议 1.0 在 `bwrap` 与可选 systemd user scope 内运行 `@deepseek-ai/dsh-exec-host/daemon.js`（支持 `ripgrepPath`、`killGraceMs`、`denyReads`、`socketIsolation`、`interopVisibility`，以及 `bootstrapNode`/`nodeSource` 托管 Node 引导） |
| `./environment-wsl-config` | `environment-wsl-config` 行（可选发现提供者） | 通过 `wsl.exe -l -q` 自动发现 WSL 发行版并惰性注册 `wsl-<distro>` 执行环境句柄（不覆盖显式 `environment-wsl` 行；透传 `ripgrepPath`、`killGraceMs`、`denyReads`、`socketIsolation`、`interopVisibility` 与托管 Node 引导） |
| `./file-reference-wsl` | `traversalArgv`、`parseTraversalListing`、`FileReferenceTraversal`、… | `@` 补全用的发行版侧文件遍历策略（纯库，已构建并测试但尚未接入组合行，详见 ARCHITECTURE） |
| `./wsl-doctor-tool` | `wsl-doctor-tool` 行 | `wsl_doctor` 模型工具：支持按范围（`depth`、`section`）进行进程内诊断 |
| `./wsl-doctor-command` | `wsl-doctor-command` 行 | `/wsl-doctor` UI 命令：启动独立 doctor CLI 并直接在界面渲染结果，不进入模型历史 |
| `./status` | `wsl-status` 行 | 侧边栏面板 `/api` 状态路由：查询已安装发行版、执行单发行版快速检查、`?distro=<name>&full=1` 完整只读诊断及显式 `POST` 的 `--fix-owned` 插件状态修复；最近结果跨重载持久化，加载时后台复核运行中发行版；`DELETE` 仅清除单个（`?distro=<name>`）或全部本地缓存结果，不探测发行版 |
| `./plugin-update` | `wsl-plugin-update` 行 | 面板 `/api` 版本与升级路由：读取已安装与运行中版本、查询兼容的最新稳定版，并在点击确认后触发一键 `updateBundle` |
| `./policy-route` | `wsl-policy` 行 | 面板 `/api` 策略配置路由：无损读写当前 profile 的 `cordis.patch.yml`（安全档位、`writableRoots`、`denyReads`）并在点击确认后探测发行版工具链缓存 |
| `./paths` | `uncToPosix`、`toLinuxPath`、`toWorldPath`、… | Windows UNC 与 Linux POSIX 路径坐标转换工具 |
| `./sandbox-provider` | `WslSandboxProvider` | 根平面 `ctx.sandbox` 提供者：将宿主机盘符根目录委托给随包 `LocalSandboxProvider`，为发行版 UNC 工作区返回发行版侧 `bwrap` profile |
| `./worktree-grants` | `wsl-worktree-grants` 行 | 为 WSL 会话的 linked worktree 经 `ctx.sandboxPolicy` 将共享 `.git` 目录授权为额外可写根 |
| `./picker` | `WslDirectoryPicker` | 感知 WSL 发行版的目录选择器 |
| `./auto-preset` | `auto-preset` 行 | 首次加载与新建会话时的 preset 自动引导 |
| `./open-in-app` | `wsl-open-in-app` 行 | 会话页头菜单的认证路由：通过工作区的 `vscode-remote` URI 启动 VS Code，仅对编辑器子进程清除 `ELECTRON_RUN_AS_NODE` |
| `./shell-env` | `wsl-shell-env` 行 | `DSH_WSL_*` 环境变量与端口事实注册表 |
| `./update-check` | `wsl-update-check` 行 | 每日更新检查（事实存储与宿主委托检查） |

`./<name>/locale/*.json` 子路径提供 Plugins 页面显示元数据及运行时消息目录；`./package.json` 导出包清单。

可选 `environment-wsl` / `environment-wsl-config` 行依赖 `@deepseek-ai/dsh-exec-host`；该包自 DSH `0.3.0-alpha.1` 起才发布，因此这两行实际要求 DSH `>= 0.3.0-rc.1`（清单中的 peer 下限与 `engines.dsh` 保持一致）。发行版内没有兼容 Node 时，provider 会安装 execution-host release 固定的 Node 24.22.3 到 `~/.cache/dsh-wsl/environment/node/`；设置 `bootstrapNode: false` 可要求使用发行版自带二进制。[`examples/exec-host-wsl.cordis.patch.yml`](../examples/exec-host-wsl.cordis.patch.yml) 在这些 provider 上叠加官方 New Session 主机选择。

稳定性说明：工具名称与错误码属于对外 API（见 [MIGRATION.zh.md](MIGRATION.zh.md)）；各运行时行的配置项定义见 [CONFIGURATION.zh.md](CONFIGURATION.zh.md)。
