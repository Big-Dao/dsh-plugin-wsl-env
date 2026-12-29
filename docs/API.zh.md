# API 表面

[English](API.md)

已发布的 API 为各编译模块旁生成的 `lib/*.d.ts`（由 `pnpm run build` 保持逐字节最新，出现漂移时 `lint:build` 失败）。消费者可导入的子路径以 `package.json` 的 `exports` 为准，本页提供快速索引。

| 子路径 | 导出 | 说明 |
|---|---|---|
| `.` | — | 宿主机根侧的空操作插件：挂载在裸包名处，用于锚定下方的浏览器客户端（0.21.0 前曾直接解析到执行器自身，现已移至 `./shell`） |
| `./shell` | `WslShellExecutor` | 面向模型的 shell 执行器（`ctx.shell`），挂载在 WSL preset 的隔离 realm 内 |
| `./client` | —（无可导入表面） | 宿主机 Web 客户端加载器为裸包名行加载的浏览器端模块（由 `client/` 经 `pnpm run build` 打包为 `client.js`）：包含「设置 → WSL 环境」独立页面、主机模式警示条与访问模式提示 |
| `./fs` | `WslFileSystem` | 发行版内文件系统提供者（`ctx.fs`） |
| `./index` | `WslShellExecutor`、`WslFileSystem`、`doctorReport`、`effectiveMaskWindowsDrive`、… | 组合根完整具名导出（`doctorReport` 供需要版本化 doctor 报告的集成工具调用） |
| `./fs-routing` | `WslRoutingFileSystem` | 根平面路径坐标路由器 |
| `./wsl` | `defaultShell`、`listDistros`、`shellArgs`、`wslTerminalArgv`、… | `wsl.exe` 互操作基础原语 |
| `./agent` | `WslAgent` | 常驻 agent 传输层 |
| `./subprocess` | `WslSubprocessRuntime` | 终端与子进程运行时 |
| `./preflight` | `wsl-preflight` 行 | 会话启动预检提示（亦在插件加载时以 `startup: true` 执行一次） |
| `./cwd-prompt` | `wsl-cwd-prompt` 行 | 将运行时上下文工作目录改写为发行版 POSIX 路径 |
| `./environment-wsl` | `environment-wsl` 行（可选 `ctx.execHosts` 提供者） | 将单个 WSL 发行版注册到官方 `ctx.execHosts`，按协议 1.0 在 `bwrap` 与可选 systemd user scope 内运行 `@deepseek-ai/dsh-exec-host/daemon.js`（支持 `ripgrepPath`、`killGraceMs`、`denyReads`、`socketIsolation`、`interopVisibility`，托管 Node 引导 `bootstrapNode`/`nodeSource` 与托管 ripgrep 引导 `bootstrapRipgrep`/`ripgrepSource`） |
| `./environment-wsl-config` | `environment-wsl-config` 行（可选发现提供者） | 通过 `wsl.exe -l -q` 自动发现 WSL 发行版并惰性注册 `wsl-<distro>` 执行环境句柄（不覆盖显式 `environment-wsl` 行；透传 `ripgrepPath`、`killGraceMs`、`denyReads`、`socketIsolation`、`interopVisibility`、托管 Node 引导与托管 ripgrep 引导） |
| `./file-reference-wsl` | `file-reference-wsl` 行 | 替换默认 `file-reference-local` 行：宿主机工作区继续走上游本地实现，WSL 工作区经路由后的 `ctx.fs` 由驻留 agent 搜索，沿用相同的索引上限与排序规则 |
| `./wsl-doctor-tool` | `wsl-doctor-tool` 行 | `wsl_doctor` 模型工具：支持按范围（`depth`、`section`）进行进程内诊断 |
| `./wsl-doctor-command` | `wsl-doctor-command` 行 | `/wsl-doctor` UI 命令：启动独立 doctor CLI 并直接在界面渲染结果，不进入模型历史 |
| `./status` | `wsl-status` 行 | 「设置 → WSL 环境」页面 `/api` 状态路由：查询已安装发行版、执行单发行版快速检查、`?distro=<name>&full=1` 完整只读诊断及显式 `POST` 的 `--fix-owned` 插件状态修复；最近结果跨重载持久化，加载时后台复核运行中发行版；`DELETE` 仅清除单个（`?distro=<name>`）或全部本地缓存结果，不探测发行版 |
| `./plugin-update` | `wsl-plugin-update` 行 | 面板 `/api` 版本与升级路由：读取已安装与运行中版本、查询兼容的最新稳定版，并在点击确认后触发一键 `updateBundle` |
| `./policy-route` | `wsl-policy` 行 | 面板 `/api` 策略配置路由：无损读写当前 profile 的 `cordis.patch.yml`（安全档位、`writableRoots`、`denyReads`）并在点击确认后探测发行版工具链缓存 |
| `./session-modes` | `sessionModes` 服务 | 会话/工作区模式分类快照与不合法模式的预挂载修复 seam（包括 pre-WSL `standard` 与不合法 A/B）；导出 `SessionModesService`、`SessionModesSnapshot`、`SessionModeRepairError` 等 |
| `./session-modes-route` | `wsl-session-modes-route` 行 | `GET /api/wsl-env/session-modes` 快照路由与 `POST /api/wsl-env/session-modes/repair` 显式修复路由 |
| `./paths` | `uncToPosix`、`toLinuxPath`、`toWorldPath`、… | Windows UNC 与 Linux POSIX 路径坐标转换工具 |
| `./sandbox-provider` | `WslSandboxProvider` | 根平面 `ctx.sandbox` 提供者：将宿主机盘符根目录委托给随包 `LocalSandboxProvider`，为发行版 UNC 工作区返回发行版侧 `bwrap` profile |
| `./worktree-grants` | `wsl-worktree-grants` 行 | 为 WSL 会话的 linked worktree 经 `ctx.sandboxPolicy` 将共享 `.git` 目录授权为额外可写根 |
| `./picker` | `WslDirectoryPicker` | 感知 WSL 发行版的目录选择器 |
| `./auto-preset` | `auto-preset` 行 | 首次加载与新建会话时的 preset 自动引导 |
| `./open-in-app` | `wsl-open-in-app` 行 | 会话页头菜单的认证路由：通过工作区的 `vscode-remote` URI 启动 VS Code，仅对编辑器子进程清除 `ELECTRON_RUN_AS_NODE` |
| `./shell-env` | `wsl-shell-env` 行 | `DSH_WSL_*` 环境变量与端口事实注册表 |
| `./update-check` | `wsl-update-check` 行 | 每日更新检查（事实存储与宿主委托检查） |

`./<name>/locale/*.json` 子路径提供 Plugins 页面显示元数据及运行时消息目录；`./package.json` 导出包清单。

可选 `environment-wsl` / `environment-wsl-config` 行依赖 `@deepseek-ai/dsh-exec-host`，因此这两行实际要求 DSH `>= 0.4.0-rc.1`（清单中的 peer 下限与 `engines.dsh` 保持一致）。发行版内没有兼容 Node 时，provider 会安装 execution-host release 固定的 Node 24.22.3 到 `~/.cache/dsh-wsl/environment/node/`；设置 `bootstrapNode: false` 可要求使用发行版自带二进制。发行版内没有兼容 ripgrep（`rg --version` >= 14.0.0）时，provider 默认从 npm registry 安装上游固定的 `@vscode/ripgrep` 1.18.0 到 `~/.cache/dsh-wsl/environment/ripgrep/`（SHA-512 SRI 与可执行文件 SHA-256 校验）；`bootstrapRipgrep: false` 可禁用，`ripgrepSource` 可替换镜像，显式绝对路径 `ripgrepPath` 无效时直接报错。[`examples/exec-host-wsl.cordis.patch.yml`](../examples/exec-host-wsl.cordis.patch.yml) 在这些 provider 上叠加官方 New Session 主机选择。

稳定性说明：工具名称与错误码属于对外 API（见 [MIGRATION.zh.md](MIGRATION.zh.md)）；各运行时行的配置项定义见 [CONFIGURATION.zh.md](CONFIGURATION.zh.md)。

## 安全与缓存策略

`./policy-route` 注册 `GET`/`POST /api/wsl-env/policy`，经宿主已认证的 connection 通道提供，响应带 `cache-control: no-store`。它读写当前 profile 的 `cordis.patch.yml` 中的策略行。

### `GET /api/wsl-env/policy`

成功返回 `{ ok: true, revision, ...policy }`（其中 `presets.devices` 暴露固定设备透传白名单 `["kvm"]`，`policy.allowDevices` 为当前已同步或从单行覆盖读出的列表）。`revision` 是补丁文件原始文本的 SHA-256，客户端保存时必须原样回传（见下）。

带 `?distro=<name>&detect=1` 时是另一种响应：只探测该发行版的工具链缓存并返回 `{ distro, ...探测结果 }`，不含 `revision` 和策略内容。探测只读，不修改任何文件；`distro` 缺失或不在已安装列表中返回 400，探测本身失败返回 502。

### `POST /api/wsl-env/policy`

请求必须带 `content-type: application/json`（否则 415），请求体为 JSON 对象：不带 `action` 时把提交的策略合并进补丁文件；`{ action: "reset", expectedRevision }` 则移除策略覆盖、恢复随包默认值。两种请求都必须带 `expectedRevision`——取自上一次 `GET`（或上一次成功的 `POST`）返回的 `revision`。

- 缺少或为空：400，`{ ok: false, error, code: "POLICY_REVISION_REQUIRED" }`。
- 与磁盘上的当前 `revision` 不一致：409，`{ ok: false, error, code: "POLICY_CONFLICT", revision }`。这说明文件在读取之后被别处改过（宿主、另一个标签页或手工编辑）；此时不会写入任何内容，响应里的 `revision` 是磁盘上的当前值。客户端应重新 `GET`、合并后重试，而不是用旧内容覆盖。
- 成功：`{ ok: true, revision, ...policy }`，`revision` 是写入后的新值，应作为下一次保存的 `expectedRevision`。

写入是原子的（临时文件后重命名），在 Windows 上遇到瞬时占用会按指数退避重试。`revision` 比对与重命名之间不是原子的：宿主恰好在这几毫秒内写同一文件仍可能被覆盖。

## 会话与工作区模式

`./session-modes` 提供 `sessionModes` 服务；`./session-modes-route` 注册下面两个路由。两者都经宿主已认证的 connection 通道提供，响应带 `cache-control: no-store`。

### `GET /api/wsl-env/session-modes`

成功返回 `{ ok: true, ...snapshot }`（`version` 当前为 `1`）。快照只读取 workspace registry、会话列表/header、迁移状态与转换审计，不读取每个会话的完整日志。

- `revision`：对 `officialBundleAvailable`、`autoRepair`、`policyAvailable`、`repairSeam`、`workspaces`、`sessions` 计算的 SHA-256；`generatedAt` 不参与计算，因此仅时间变化时 `revision` 可以不变。`generatedAt` 是本次快照生成时间。
- `officialBundleAvailable`：官方 Execution Host bundle 是否可用（决定 B 目标是否可用）。
- `autoRepair`：`wsl-session-modes.repairLegacySessions` 的生效值。
- `policyAvailable`：`wslAccessPolicy` 服务（由 `auto-preset` 提供）是否可读；为 false 时快照不承诺需要访问策略判断的 A/宿主修复。
- `repairSeam`：`{ state, reason }`，`state` 为 `active`、`inactive` 或 `unknown`；这是宿主进程内的修复 seam 状态，独立 doctor CLI 看不到。
- `workspaces`：`{ workspaceId, title, mode, tags, migration: { state, reason? }, sessionCount }` 的数组。`mode` 为 `wsl-a`、`wsl-b`、`windows`、`mixed` 或 `unknown`；`tags` 为 `multi-directory`、`windows-access`、`wsl-on-windows`、`bundle-unavailable` 的子集；`migration.state` 为迁移 journal 状态或 `not-needed`/`no-record`/`not-applicable`。
- `sessions`：`{ sessionId, workspaceId?, workspaceMode?, workspaceMigration?, type, preset?, mismatch, repair }` 的数组。`type` 为 `wsl-b`、`wsl-a`、`legacy-wsl-a`、`legacy-wsl-b`、`invalid`、`windows-access`、`wsl-on-windows`、`windows`、`other` 或 `unknown`；`preset` 是记录/生效 preset；`mismatch` 表示 A 会话在 B 工作区或 B 会话在 A 工作区（只标记，不触发转换）。
- `repair`：`{ needed, target?, targetAvailable, state, from?, at?, reason? }`。`target` 为 `wsl-a`、`wsl-b` 或 `host`；`targetAvailable` 在 `pending`/`failed` 状态下表示目标 preset 当前可解析且（B 时）官方 bundle 可用，在 `converted` 状态下由转换审计条目合成 `true`（表示转换时的可用性，之后不重新检查，目标即使随后消失也保持 `true`；`targetAvailable` 不写入审计），`none` 时为 `false`；`state` 为 `none`、`pending`、`converted` 或 `failed`（类型声明还包含 `running`，但当前快照与修复响应都不返回它；修复请求在途由客户端单独跟踪）。快照依据最终分类与转换审计给出这些状态。`from` 是 header 记录的原始 preset，`at` 是审计时间戳，`reason` 是可选的记录原因/失败原因。POST 响应中的 `repair` 同形。
- 服务不可用返回 404，快照生成失败返回 500；错误响应为 `{ ok: false, error }`。

### `POST /api/wsl-env/session-modes/repair`

请求体必须是 `application/json` 对象，且 `sessionId` 为非空字符串，否则返回 400。服务通过真实解析路径（与打开会话相同）解析该会话，再由最终分类与审计给出结果。

成功返回 200：`{ ok: true, repaired, type, repair, reason? }`。

- `repaired` 为布尔值；当前实现在成功路径上固定返回 `true`（无论本次实际追加事件还是会话已经无需修复），是否真正转换以 `repair.state` 与 `type` 为准。
- `type` 是最终分类，`repair` 与快照同形；存在 `repair.reason` 时，顶层 `reason` 镜像同一个值（可选）。
- 状态码与错误形状：错误响应通常为 `{ ok: false, error }`；由 `SessionModeRepairError` 产生的会话修复错误另带稳定 `code`。400 表示请求体不是带非空 `sessionId` 的 JSON 对象；404 表示服务不可用或 `SESSION_NOT_FOUND`（解析器报告 `session/not-found`）；409 表示 `RUNNING`（会话有未结束的 turn）；503 表示服务缺少 `repairSession`，或以下稳定码：`AUTO_REPAIR_DISABLED`（`repairLegacySessions: false`）、`POLICY_UNAVAILABLE`（`wslAccessPolicy` 不可用）、`SEAM_UNAVAILABLE`（修复 seam 未安装或 `resolveAgent` 不可用）、`RESOLVE_FAILED`（解析失败或结果无 header）、`TARGET_UNAVAILABLE`（目标 preset 缺失或 B 的 bundle 未启用）、`REPAIR_FAILED`（无记录 preset，或解析后仍需要修复）；500 表示未预期异常。400/404（服务不可用）/500 与缺少 `repairSession` 的 503 响应没有稳定 `code`。

发生转换时，修复只通过 `session-modes` 的 seam 追加一次 `agent-preset/selected` 事件并写入转换审计（`$DSH_HOME/data/dsh-plugin-wsl-env/session-mode-conversions.json`），不重写 header 或原始日志。自动修复针对分类器判定为需要修复的会话（依据有效/记录的 preset 与 cwd，不只看 header 是否为 `standard`）；运行中 turn、目标不可用与自定义/其他 preset 不自动改写。批准的路径保留既有 host/A 会话，但 `windowsWorkspaces` 上的 B 会话按路径修复到宿主 preset，`wslWindowsWorkspaces` 上的 B 会话修复到 A。合法的 A/B 会话（即使与工作区类型不匹配）不转换，只通过快照 `mismatch` 标记。B 占位识别按路径后缀布局 `...\data\client-ui-exec-host\workspaces\<16-hex>\<name>`（与实际根目录无关）；不满足该布局的自定义 `remoteWorkspaceStore` 不在契约内。边界见 [LIMITATIONS.zh.md](LIMITATIONS.zh.md#layer-b-远程工作区)，判定表见 [MIGRATION.zh.md](MIGRATION.zh.md#layer-b-迁移)，诊断见 [DIAGNOSTICS.zh.md](DIAGNOSTICS.zh.md)。
