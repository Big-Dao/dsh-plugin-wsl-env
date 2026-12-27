# Layer B 演进计划：基于官方底座逐步追平 Layer A

状态：已启动（2026-12-20）。本计划取代把 Layer B 永久限定为“核心工具子集”的旧口径。

## 目标与不可变约束

Layer A 是当前完整的 WSL 集成。Layer B 是基于官方 `ctx.execHosts` /
`ctx.exec-host` / `exec-host-policy` / `client-ui-exec-host` 重建的下一代 WSL
集成，最终目标是在 WSL 工作区中完整具备 Layer A 当前的能力，再成为默认实现；
当前能力缺口只记为阶段限制，不再写成永久产品边界。

不可变约束：

1. **真实 WSL 工作区**：Layer B 的工作区、文件、命令、搜索与 Git 都以目标发行版
   中的真实目录为唯一真源，不接受 Windows 本地项目目录作为 Layer B 工作区；
   Windows 侧只允许上游 workspace registry 必需的空占位目录与元数据。
2. **同一发行版**：历史兼容阶段也要求工作区发行版与 execution host 对应同一发行版；
   不允许跨发行版混用。
3. **不回退到 Windows**：工作区/主机不匹配、host 不可达、发行版停止或提供者卸载时
   必须明确失败或切回 Layer A，不静默在 Windows 执行。
4. **官方底座为骨架**：复用上游 daemon、registry、远程工作区与 host policy；
   插件只补 WSL 特有传输、沙箱、监督、发现、诊断与能力适配，不 fork 协议。
5. **不把上游当前缺口写成终局**：文件树、终端、local-only 工具、`run_code` 本机
   执行边界等全部进入收敛矩阵，逐项关闭或用真实验收门说明进度。

## 上游基线勘误

- `0.3.0-rc.4` 的 `client-ui-exec-host` 仍只是会话主机选项：Session 本地目录不变，
  host 与目录另行选择；该版本无法在插件外强制“工作区就是 WSL 远程目录”。
- 上游 `master` 的 `client-ui-exec-host` 已演进为远程工作区：在 host 上选目录，
  本地只建空占位与 `<id>.json`，该工作区的 Session 只允许这台 host，并在 WSL
  目录执行。插件下一版 pin 应优先消费该模型。
- 因此 B0 先用诊断与路径校验封住错误组合；正式启用强制入口要等下一版 pin 带入
  远程工作区 API，或由插件对旧版明确拒绝并引导使用 Layer A。

## 阶段

| 阶段 | 目标 | 关键交付 | 验收 |
|---|---|---|---|
| B0 当前 | 基线与错误组合封口 | 收敛矩阵；Layer B 路径/工作区诊断；目标 pin 的远程工作区适配；opt-in 组合 | 非 WSL 工作区或跨发行版被报告/拒绝；Layer A 默认行为不变 |
| B1 | 核心文件工作区对齐 | 文件树/预览/diff 读取 WSL 真源；变更/监听；策略统一 | 核心开发流不再需要 Layer A 文件视图 |
| B2 | 界面与终端对齐 | 远程终端、picker、present、端口、后台任务 | UI 体感与 Layer A 对齐 |
| B3 | 模型工具面与安全对齐 | document/LSP/present 的 host-aware 实现；`run_code` 程序本体不落本机；subagent/worktree 继承 | 安全探针证明无静默本机执行 |
| B4 | 稳定性与性能对齐 | 生命周期、升级、性能、多发行版、真机矩阵 | parity matrix 全绿 |
| B5 | 切默认 | Layer B 成默认，Layer A 为兼容回退 | 用户无需选择 A/B |

## B0 工作拆分

1. 新增 `src/exec-host-workspace.ts`：解析 WSL UNC/远端 Linux 路径，识别 Windows
   盘或 `/mnt/<drive>` 真源，给出结构化 `WSL_WORKSPACE_*` 结论。
2. 在 `wsl_doctor` 中报告 `exec-host.workspace`：旧版 host 选择器阶段，选中受限
   WSL host 但 Session 工作区不在同一发行版 WSL 目录时给出可操作告警；新版
   `execHostPolicy` 远程工作区由上游绑定，避免误报。
3. 下一版 pin 时把示例切到远程工作区 API，并加入真正入站守卫（会话启动/工作目录
   变更时拒绝错误 host+workspace）。
4. B0 插件组合探针已加入闭合套件（`exec-host-workspace-guard.sh`：真实
   Cordis + 真实 `ExecHostRegistry` + 编译守卫行）。完整 Desktop/Web 端到端
   探针在下一版 pin 带入官方远程工作区后补：本机 Windows 工作区 + WSL host
   必须被拒或明确切换；WSL 工作区正常执行；host/cwd/distro 不一致不落回本机。

## B1 当前进展（2026-12-20）

已完成并验证的基础：

- `WslRemoteWorkspaceFiles` 通过官方 rc.4 `execHosts.define` + daemon
  `env.files` 提供只读 list/lstat/stat/readText/readBytes/runCommand；真实
  `dsh-exec-host/daemon.js` 组合测试覆盖结果校验、symlink、截断与 rg 输出。
- `RemoteWorkspaceFilesRouter` 解析官方 `<store>/<id>.json`，把本地占位路径
  映射到同发行版 WSL 路径；`fs-routing.remoteWorkspaceStore` 已接入根
  `ctx.fs` 的 stat/lstat/listDir/read/readBytes/readByteRange/streamText，
  写入一律拒绝，watch 以 1 秒轮询远程元数据并触发 `fs/observed`。
- `subprocess-wsl.remoteWorkspaceStore` 已把 `workspace-files.search` 的
  placeholder rg spawn 通过 `exec-host-files.runCommand` 发到 WSL execution
  host；合成 `SubprocessHandle` 暴露 stdout 流、collected stderr 与退出事实。
- 这些路径仅依赖 rc.4 已有 API；官方远程工作区入口仍待下一版 pin。

### 尚未闭合：turn change summary / diff 的宿主依赖

上游 `packages/deliverables/workspace-changes` 不只是 `git` 子进程：
`locateGitWorkspace` 在 Host Node 中 `copyFile`/`mkdtemp`/`rm`，`recorder`
在 Host `fs` 中写 scratch、复制 capture，并直接读取 `workspace.root`；
`capture`/`compare` 也按 Host 路径打开文件。即使把 git spawn 改发到 WSL，
这些 Host `fs` 调用面对远程 Linux 路径仍会失败或退回只读的 Windows 占位。

因此 turn change summary / 交付物 diff 需要专门的远程快照设计（例如插件
拥有的远程 snapshot 服务，或上游提供可注入的远程 workspace-changes 后端），
不能只扩展现有 `gitSpawnRewrite`。在完成前，应把这部分列为 B1 的已知缺口；
文件树、文件预览、搜索与 file-watch 刷新已经走 WSL 真源。

### 远程差异内核已落地，尚待服务接线（2026-12-20）

- `RemoteGitSnapshots`（`5912bc8`）已在 WSL daemon 内用私有 `/tmp` index /
  object store 完成 snapshot、tree diff、blob 读取与清理；真实 daemon + git
  仓库测试覆盖并修复了同尺寸即时编辑的 racily-clean 问题。
- `RemoteChangeRecorder`（`c06925a`）生成 before/after 变更条目与双侧文件内容；
  `compareRemoteText` / `diff()`（`50cdfab`）用 `diff@9.0.0` 生成与上游
  `WorkspaceFileDiff` 同形的 unified hunk，并区分 binary / oversized /
  timeout coarse。
- 后续用户已明确授权插件替代上游服务；`bd0401b` 通过捕获代理调用上游
  `apply()` 保留 Host/Layer A recorder，并注册合并服务，远程占位会话走
  `RemoteChangeRecorder`；`1d9a651` 验证了 turn 事件到 summary/diff 的链路。

### B2–B5 的外部依赖

- 当前 pin 的 rc.4 没有远程工作区入口；上游 master 也还没有发布版本包含
  `exec-host-policy` / 远程 `workspaces` 的兼容承诺。
- `terminal-controller`、local-only 工具（`document_*`、`present`、`lsp`）、
  `run_code` PTC 宿主执行、subagent/worktree 继承仍主要按 Host 会话设计；
  必须在目标 pin 上逐项实现或等待上游可注入 seam，不能靠当前 rc.4 假完成。
- 因此 B5 默认切换（让用户无需理解 A/B）不能在 B2–B4 验收前启用。

## 不在本轮

- 不预写针对未发布 master API 的生产代码；只记录目标契约。
- 不 monkey patch 上游工具或将 local-only 工具强行回退到 Windows。
- 不在 B1-B4 验收前默认启用 Layer B。

## 授权替代后的当前状态（2026-12-20，第 18 轮）

- B1：远程文件 list/stat/lstat/read/search/watch、turn summary/diff 内核与
  `workspaceChanges` 合并服务已经实现，并通过真 daemon、git 与事件流单测；
  仍缺真实远程工作区的 Desktop/Web 端到端验收。
- B2：已实现远程终端（`a9708a4`）、`@` 文件引用（`f04f921`）、`present`
  放行（`1b1f4c9`）、WSL 环境事实（`148f817`）、启动预检（`66bcad9`）、
  模型上下文 POSIX cwd/策略根（`7674433`、`f217a3b` 及可写根映射）。
- B3：`run_code`、`lsp`、`document_*` 在远程会话中 fail-closed
  （`9365765`、`66fdd21`、`1b1f4c9`）；真正把 PTC/文档/LSP 执行迁入 WSL
  尚未实现；subagent/worktree 继承未实现。
- B4/B5：已有第 14 轮远程快照索引确定性修复、pending baseline 清理与
  真 daemon 测试，但还缺完整真机矩阵、性能与默认切换。

## 2026-12-27 缺口收敛进展（第 19–22 轮）

- **document_convert / document_recalculate（已完成 MVP）**：新增
  `src/office-output-bridge.ts`；`run-code-guard` 提升并包装两工具，校验上游
  OfficeKit 输出位于 `officeOutputDirectory` 内后映射为 `/mnt/<drive>/...`，经
  exec-host daemon 探测可见/普通文件且字节数一致；WSL 会话拒绝显式 Windows
  盘符/外部分享 UNC 输入；`maskWindowsDrive` / `interopVisibility` 遮蔽时
  fail-closed。解析仍由 Windows 宿主 OfficeKit 完成，完全隔离的 Office 流程
  仍需 Layer A。
- **enter_worktree / exit_worktree（已完成 MVP）**：新增 `src/wsl-worktree.ts`；
  通过 exec-host daemon Git 在发行版内创建/进入/退出当前远程工作区仓库
  `.agents/worktrees` 内的 worktree，经 `execHostPolicy.setCurrentHost` 切换
  host cwd，本地占位符不变；退出由池路径推导，reload/resume 后仍有效；只读
  会话拒绝创建，非 WSL 主机拒绝。限制：仅当前远程工作区根仓库，预启动/专用
  worktree UI 尚未跟随远程路径。
- **lsp（已完成 MVP）**：新增 `src/lsp-fs-wsl.ts` 与 `src/lsp-subprocess-wsl.ts`，
  在 `preset-wsl-exec-host` 加入 `lsp-wsl` 隔离组（isolate `fs`/`subprocess`/`lsp`），
  挂载上游 `dsh-lsp` / `dsh-lsp-stdio` / `dsh-tool-lsp`；fs 经 exec-host daemon
  只读读取源文件并映射发行版 POSIX URI，subprocess 以 `wsl.exe -d ... --cd ...
  --exec bwrap ...` 在发行版内启动语言服务器（只读根 + 私有 `/tmp`）；默认
  `clangd` / `typescript-language-server` 需在发行版 PATH 安装。后续已让
  `environment-wsl-config` 暴露 `wslEnvironmentPolicy`，LSP bwrap 镜像
  `maskWindowsDrive`/`interopVisibility` 与 `networkIsolation: none`，配置了
  `denyReads` 或非 `off` 的 `socketIsolation` 时 fail-closed。限制：尚未跟随
  worktree 切换后的 host cwd；`denyReads`/socket 策略的完整掩蔽待后续实现。
- **surface（已完成常规面）**：`wsl_doctor` 新增 `exec-host.ptc-runtime` 警告，
  说明 `run_code` 因宿主 PTC 运行时被 fail-closed；提示/诊断/双语文档同步；
  上游 composer preset picker 无按工作区过滤的客户端 seam，预设菜单隐藏仍需
  上游改造。
- **run_code / PTC（上游阻塞）**：`0.4.0-rc.1` 的 `ctx.ptcRuntime` 固定在发起
  机器，exec-host daemon 无持久双向 worker/状态保持，插件无法安全独立承载；
  保持 fail-closed，并新增上游提案
  [`docs/upstream/proposal-ptc-execution-host.md`](../../upstream/proposal-ptc-execution-host.md)。
- **验证**：`pnpm test` 全量通过（859 项，853 通过、6 跳过、0 失败）；
  `pnpm run check:upstream -- --upstream ../deepseek-harness --strict-upgrades`
  通过（exec-host tools 9/9）；`probe:exec-host-workspace` 通过；真实桌面/
  遮蔽模式/真实语言服务器/多发行版矩阵仍待真机验收（`verify`）。
