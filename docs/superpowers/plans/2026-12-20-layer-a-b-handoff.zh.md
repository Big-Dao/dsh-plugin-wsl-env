# Layer A / Layer B 特性交接规划

日期：2026-12-20。状态：规划，不改变当前默认行为。

> **UX 优先修订**：普通用户不选择 Layer A/B，也不配置 `runtimeMode`。只选择工作区；系统按工作区类型自动、不可混用地选择内部引擎。此节取代文中任何用户模式开关草案。

## 目标与原则

Layer A（`preset-wsl` / `wsl-shell` / `wsl-fs`）与 Layer B（官方
`exec-host` + `tool-exec-host` + WSL daemon）可以长期并存于仓库，但**同一个
profile、同一个会话只能启用一个执行模式**。共享的只是底层运输与观测能力，
不是两套模型执行面。

1. 一个特性在任一时刻只有一个执行所有者；另一个模式必须显式不可用或
   fail-closed，不能静默回退到本地。
2. 模式由 profile 显式选择（`layer-a` 默认，`layer-b` opt-in）；切换模式需要
   新会话，不做会话中途自动换主。
3. 插件桥接在 Layer B 内只充当兼容适配器，每项都写明退出条件，待上游原生
   能力接管后删除。
4. `fail-closed` 是合法阶段状态，不得把“拒绝”写成“已支持”。

## 接口名称（仅内部技术文档）

- **WSL-ENV 接口**：插件自有的 WSL provider 服务合同（如 `wsl-shell`、`wsl-fs`）；稳定、默认路径。
- **DSH ExecHost 接口（实验）**：官方 `ctx.execHosts` / `tool-exec-host` 执行主机协议；在 rc.4 上仍需插件提供 Electron runtime、占位 marker 与远程桥接适配。

这两个名字用于架构图、技术说明与排障；普通用户界面不显示接口名，仍使用“WSL 文件夹”与“远程 WSL 工作区（实验）”。

## 模式边界

| 维度 | Layer A `layer-a` | Layer B `layer-b` |
|---|---|---|
| 工作区 | `\\wsl.localhost\<distro>\...` | Windows 占位 store + marker |
| 模型执行面 | `preset-wsl` + 插件 `wsl-shell` / `wsl-fs` | 专用 B preset + 官方 bound tools + WSL daemon |
| `ctx.execHosts` | 不启用 / 不出现在 UI | 必需，host 仅来自受限 WSL provider |
| `remoteWorkspaceStore` | 必须为空 | 必填，所有桥接同一值 |
| 写入归属 | 插件 fs-routing | 官方 host-bound 文件工具；插件只做非绑定调用路由 |
| shell | 插件 `wsl-shell` | bound `tool-bash` → daemon bash（`pwsh` 禁用） |
| 冲突策略 | 检测到 B 行/非空 store → 启动或 doctor 拒绝 | 检测到 A preset 或 UNC 工作区绑 host → 拒绝 |

## 特性交接矩阵

| 特性 | A 当前所有者 | B 当前状态 / 临时所有者 | 交接触发与退出条件 | 禁止重叠 |
|---|---|---|---|---|
| Profile 模式选择 | 默认 | 须显式 `layer-b` | 模式守卫落地后由它控制行启停 | 混合配置必须报错，不靠约定 |
| 工作区入口 | auto-preset + WSL UNC | 占位 marker + host 选择 | B 需专用 preset；A 会话不得选 host | A UNC 绑 WSL host 必须拒绝 |
| 文件读取/列目录/stat | 插件 WSL fs | 官方 bound `tool-fs` + daemon | 已真机通过 read/glob；保留 B 契约测试 | B 不得走 A `wsl-fs` |
| grep/搜索/watch | 插件 WSL index/watch | bound grep/glob 已通；watch/索引仍是插件桥接 | 待上游远程搜索/watch 原生接管后删除桥 | 不双订阅同一工作区 watch |
| 写入/edit/apply_patch/delete/move | 插件 WSL fs | 官方 bound 文件工具写 daemon | 需逐项权限、版本、回滚 E2E 后算交接完成 | 占位本地盘绝不直接写 |
| shell | preset `wsl-shell` | B 需专用 preset 的 bound `tool-bash`；标准模式只有 pwsh，不算完成 | `pwd/hostname/ls` 真在 daemon 执行；B preset 不含插件 wsl-shell/fs | 一个会话不出现两套 shell |
| 后台任务/jobs | systemd session scope | 未完成，不得落回 Host job | B 实现远端 job 生命周期/取消/回收并验收 | 不把 Host 后台任务当远程 |
| 终端侧栏 | 插件 subprocess WSL distro | 仅占位路径→远端终端映射 | 待上游远程终端接管；当前只算 A 能力 + B 导航桥 | B 不启动 Layer A provider |
| turn 变更/diff/hunk | 上游 recorder + 插件 fs | 插件 `workspace-changes-wsl` 替代服务按 cwd 分流 | 上游支持远程 workspace recorder 后移除替代行 | 本地/远程 recorder 不双记同一 turn |
| `@` 文件引用 | 插件 WSL index | 插件根 fs 远程索引桥 | 上游 remote workspace index 接管后移除 | 不回退到本地占位索引 |
| `present` / Open in app | 插件 | 占位经根 fs 路由可用；Open in app 映射 Remote-WSL URI | 属插件导航适配，保留 | 不读本地占位假内容 |
| `run_code` / PTC | preset 内 WSL 运行 | **fail-closed** | 真正在 WSL daemon 执行且禁本地回退后才交接 | 拒绝而非 Host 执行 |
| `document_*` / LSP | Layer A WSL 完整面 | **fail-closed** | 上游支持 remote host 或决定永久仅 A | B 不得静默本地运行 |
| subagent / worktree | 继承 A preset | 未实现，须显式不可用 | 继承规则/权限/取消与 A 对等后验收 | 子会话不自动落回 A 或本地 |
| 权限/沙箱/审批 | 插件 WSL policy | daemon bwrap + host-bound 调用 | 两模式共享语义表；B 每项工具补策略测试 | 同一调用不能双重套两套 policy |
| 环境事实/env | UNC 解析 distro | marker 解析 distro（共享 helper） | 单一 resolver 按模式读一种坐标 | 同时给出冲突的 distro/cwd |
| Host 本地普通会话 | 正常保留 | 正常保留 | 不属于 A/B 任一 WSL 执行面 | 不被 takeover |

## 分阶段交接计划

### H0 — 模式守卫与术语（先行）

- 保留内部引擎枚举，但不提供用户开关；由工作区类型在创建会话时原子决定。
- `layer-a`：要求 `remoteWorkspaceStore` 为空，B-only 行（exec-host、provider、tool-exec-host、client-ui-exec-host）禁用或不加载。
- `layer-b`：要求非空 store，禁用 `preset-wsl` 与 auto-preset 的 WSL 选择，B-only 行由 mode 统一挂载。
- doctor 增加 `mode.mixed`：发现两套执行面同时启用即 fail。
- 运行时 guard：`layer-b` 下拒绝 Layer A UNC 工作区绑定 WSL host；拒绝占位会话选 A preset；现有 marker/cwd 校验保留。
- 验收：纯 A、纯 B、混合拒绝三套配置测试；A 无回归。

### H1 — Layer B 最小自洽闭环

- 提供 B 专用标准 preset：基于 rc.4 standard，启用 bound `tool-bash`、禁用 `pwsh`，且**不含**插件 `wsl-shell` / `wsl-fs`。
- 使用已实现的 Electron 匹配 V8 runtime；真实会话验证 bash `pwd/hostname/ls` 经 `wsl-ubuntu` daemon 执行。
- 验证 read/write/edit/apply_patch/grep/glob 全走 host-bound，且无本地回退。
- 验收：记录 host 选择、各工具 exec.host、daemon 进程与真实退出输出。

### H2 — 变更记录与文件桥接对齐

- 验证 B 下写入后的 turn summary、hunk、恢复与 move-local 清理。
- 明确 `fs-routing` / `subprocess-wsl` 是共享运输适配器；为每个非绑定消费者（present、引用、终端导航）列出调用路径。
- 保留 Host 本地 recorder 行为测试。
- 验收：B turn diff 与 A 对齐；无占位文件真实写入。

### H3 — 导航/终端/引用收尾

- `@` 引用、终端路径映射、Open in app、环境事实、preflight、cwd prompt 全部以 B 会话真机验证。
- 每项标明插件长期保留还是上游接管后删除。
- 验收：不出现 Layer A provider 参与 B 会话的证据。

### H4 — 高级能力逐项交接

- 顺序建议：后台 jobs → run_code/PTC → worktree/subagent → LSP → document_*。
- 每项只有在 B 远程真实实现 + 权限/取消/回收 E2E 通过后才从 fail-closed 改为 supported；否则保留拒绝并明确文档。
- 验收：无新增 Host 静默执行路径。

### H5 — 收敛与可能的上游替换

- 当上游发布官方远程工作区/执行策略后，以同一交接矩阵映射到上游实现；插件兼容行逐项退役。
- Layer A 继续作为 WSL UNC 原生工作区模式；不作为 B 的自动回退。
- 默认切换需单独立项验收，不在 H0–H4 中顺手改默认。

### 用户可见的极简说明

工作区新增菜单只显示两张小卡片，各一句：

- **WSL 文件夹**：直接打开已有 WSL 目录，功能完整，推荐日常使用。
- **远程 WSL 工作区（实验）**：把 WSL 里的项目接入 DSH，文件仍在原目录；工具在 WSL 中运行，部分功能暂未支持。

选中后，新会话页只保留一行当前类型说明，不出现内部引擎名：

- `WSL 文件夹 · 工具在 WSL 中运行`
- `远程 WSL（实验） · 文件仍在 WSL 原目录 · 工具在 WSL 中运行`

创建向导标题下可加一行：`文件留在 WSL 原目录，不复制、不移动；工具在 WSL 里执行。` 不展示 marker、Layer A/B、preset、host 或 V8 等术语。

## 用户交互（唯一入口）

用户只看到“打开 WSL 文件夹”和通过正式入口创建“远程 WSL 工作区”两种工作区。
工作区类型自动选择内部引擎，会话创建后不可切换；UI 不出现 A/B 模式开关、preset
双选、Electron/V8/remoteWorkspaceStore 等技术项。高级配置仅作为开发者诊断，不进
普通用户路径。远程 WSL 入口在主工作流齐全前只存在于实验门禁，普通 profile 不展示。

当前已落地的第一道互斥守卫：配置 Layer B `remoteWorkspaceStore` 后，旧 host 选择器
拒绝 Layer A 的 WSL UNC 工作区绑定，不再允许两套执行面混用。
