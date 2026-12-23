# 设计：Layer B 成为默认并迁移旧 Layer A 工作区

Date: 2026-12-24

## Status

设计已获维护者确认（2026-12-24，按迁移边界、Host 迁移器、透明转 B、渐进切换四节确认）。
尚未实施；实施计划另行编写。本文描述目标行为，不是现行行为。

## 背景与目的

插件同时存在两条 WSL 执行路径：

- **Layer A**：`preset-wsl`（`agentPreset: wsl`）加 `wsl-shell` / `wsl-fs`，工作区是
  `\\wsl.localhost\<distro>\...` 的 UNC 目录。
- **Layer B**：`preset-wsl-exec-host`（`agentPreset: wsl-exec-host`）走官方 execution-host
  与 `exec-host-policy`，工作区是官方 `client-ui-exec-host` 的本地占位目录，Session 的
  `workspace-root/change` 绑定到 `wsl-<distro>`。

DSH 0.4.0-alpha.1 已经带齐 Layer B 的官方基础设施：`exec-host`、`exec-host-policy`、
`client-ui-exec-host` 的远程工作区与 `execHostOption.createWorkspace`/`ensureRemoteWorkspace`
API；Windows Desktop profile 已经用官方占位仓库跑通 `wsl-exec-host` 会话。插件侧仍有 Layer B
功能缺口（后台任务、subagent/worktree 继承、LSP/document、完整终端与部分本地工具），因此目前
不宜删除 Layer A，但可以把 Layer B 设为默认，并在下一次发布前把旧 Layer A 工作区迁过去。

## 目标

1. Windows + WSL 的新工作区默认走 Layer B：从现有“添加工作区”入口选中 WSL 目录时，不再先创建
   UNC 工作区，而是透明创建官方远程占位工作区，新会话使用 `wsl-exec-host`。
2. 插件升级后首次启动时批量迁移旧 Layer A Workspace 到 Layer B，保留 workspace id、标题、
   sessionIds、顺序与置顶/归档状态。
3. 旧 Layer A 会话继续按原样工作：header cwd 仍是 UNC，`agentPreset` 仍是 `wsl`，主工作目录和
   shell/fs provider 都不变。
4. 多目录、发行版根目录、无 `wsl-<distro>` 句柄、官方 exec-host bundle 未启用或
   占位创建失败的工作区不迁移，保留 A 并记录原因；**完全不涉及 WSL 的工作区**（默认环境
   没有任何 `\\wsl.localhost\...`/`\\wsl$\...` WSL UNC 目录资源）归为 `notApplicable`，
   不写入 journal，也不计入 doctor/面板告警。
5. 自动迁移只发生一次；之后的启动不重复迁移，因此用户刻意保留的 A 工作区和旧 A 会话不会被误转。
6. A 仍可在模式菜单手动选择（兼容模式）；不再提供新建 A 工作区的入口。
7. 提供面板/CLI 迁移结果、重试、回滚，以及操作员紧急回退开关。

## 非目标

- 本阶段不删除 Layer A preset、旧占位向导或兼容路由；这些等 Layer B 功能验收后再移除。
- 不迁移旧 A 会话本身：不改 session header、不改 session log、不切 `agentPreset`。
- 不修改官方 `exec-host` / `client-ui-exec-host` / workspace registry 的实现，也不要求上游先发版。
- 不在迁移阶段连接 WSL 或下载 daemon/Electron 运行时；这些只在首次打开新 B 会话时按需准备。
- 不把多目录工作区强行压缩成单目录 B 工作区。
- 不改变 `wsl-exec-host` 和 `wsl` 两个 agent preset id；只调整显示名与默认入口。

## 反目标

以下任一情况都算设计失败：

- 自动迁移静默跳过、静默改写或丢失工作区；失败项在面板、日志和 journal 中都查不到。
- 迁移阻塞 DSH 启动，或在启动时触发 WSL 连接、运行时下载等耗时操作。
- 指向同一 UNC 目录的多个 Workspace 被合并或互相覆盖；workspace id、标题、sessionIds、顺序变化。
- 旧 A 会话被改成 `wsl-exec-host`，或新 B 会话仍落回 `wsl`。
- 回滚时删除占位 marker/目录，导致已经创建的 B 会话无法启动。
- 官方 exec-host bundle 缺失时仍创建 B 工作区，或静默把 B 降级成 A 而不提示。
- 自动迁移重复执行，把用户手动保留的 A 工作区再次转走。

## 约束与事实

- 当前 peer 下限是 `>=0.4.0-alpha.1`，Cordis 为 `4.2.2-alpha.3`；Cordis 对未 `inject` 的服务
  属性读取直接抛错。新 Host 行必须用 `ctx.inject` 等待服务，不得直接读未注入属性。
- DSH 0.4 的 Workspace 存储为 version 3：Workspace 持有 `defaultEnvironmentId`，环境记录持有
  `resources: [{ kind: 'dir', path }]`；第一个资源是新 Session 的主目录。`workspaceRegistry.environments`
  提供 `mainDirectory` / `setResources`，registry 提供 `create`、`resolveBySession` 等。
- 已有 Session 的 `session.header.cwd` 仍是创建时的目录；`session-environment` 在每个 turn 开始时
  读取其 `environment/change`（或首次补记 workspace 默认环境）并按该环境的资源补充“额外目录”。
  因此原地改 Workspace 默认环境只会影响新会话主目录；旧 A 会话的额外目录列表可能包含新占位路径。
  本设计接受这一已知副作用，不尝试覆盖上游 `session-environment`。
- 官方远程工作区占位仓库默认在 `$DSH_HOME/data/client-ui-exec-host/workspaces`，marker 为
  `<store>/<id>.json`（`host`、`cwd`、`directory`），id 为 `sha256(JSON.stringify([host, cwd]))`
  的前 16 个十六进制字符。插件的 `remote-workspace-files.ts` 已经默认读取这个仓库并兼容旧的
  `$DSH_HOME/remote-workspaces`。
- 插件已有 `planRemoteWorkspaceEntry` / `createRemoteWorkspacePlaceholder`，可以在不连接 WSL 的
  前提下创建同一布局的 marker 与空占位目录；迁移复用这两个函数。
- WSL 执行主机句柄是 `wsl-<distro>`；`environment-wsl-config` 会异步发现并注册这些句柄。
- 官方 Layer B 依赖 `@deepseek-ai/dsh-client-ui-exec-host` bundle（它提供 `exec-host`、
  `exec-host-policy`、`client-ui-exec-host`，并设定 `workspaces` 配置）。官方 bundle 不存在时
  B 会话无法使用。迁移行不把 `execHostOption`（或 `execHosts`）作为 required inject，
  因此 bundle 缺失时行仍会挂载，以保留状态、回滚与请求队列服务。
- 当前客户端已有 `preset-consent` 对占位工作区的 `sessions.create` 强制 `wsl-exec-host`，
  以及 `auto-preset` 对 UNC 工作区选择 `wsl`；这两条在切换后继续保留。

## 设计决策

### D1：Host 端一次性迁移行

新增 `dsh-plugin-wsl-env/workspace-migration`（建议 `src/workspace-migration.ts`），作为根级
Host 行插入 `cordis.patch.yml`，不依赖浏览器连接。它只等待 `workspaceRegistry`；
官方 `execHostOption` / `execHostPolicy` 是否存在通过运行时 `ctx.get` 读取，作为是否允许
自动迁移与 B 创建的前置检查。bundle 缺失时服务仍挂载：`status()` 返回
`officialBundleAvailable: false`，rollback 仍可执行，CLI 队列中的 rollback 请求仍被消费，
retry 请求保留在队列中等待 bundle 可用；启动时不为等待 WSL host 空等，也不创建 B 工作区。
迁移在 DSH 启动完成后异步执行，不阻塞启动。

该行不连接 WSL；创建占位复用插件现有 helper，不调用官方 `execHostOption.createWorkspace`
（那会打开 host 连接并可能在启动阶段触发运行时准备）。运行时准备留给新 B 会话首次打开时。

### D2：迁移候选

一个 Workspace 进入自动迁移，当且仅当：

- 工作区至少包含一个 WSL UNC 目录资源（否则归为 `notApplicable`，不记录）；
- 默认环境的 `resources` 恰好只有一个目录资源；
- 该目录是 WSL UNC（`\\wsl.localhost\<distro>\...` 或 `\\wsl$\<distro>\...`，由插件
  `isWslUnc`/`uncToPosix` 识别）；
- 目录不是发行版根 `/`，且最后一段是普通目录名（不是 `.`、`..` 或 Windows 保留名）；
- `wsl-<distro>` 句柄在 `execHosts` 中已注册（宿主侧按大小写不敏感匹配到规范 handle，
  精确匹配优先，多个歧义变体明确跳过；planner 输出规范 handle，entry route 同样允许并
  回填规范 handle，客户端仍可发送原始 distro 大小写）；
- 插件的占位 plan 能成功生成。

任一条件不满足就跳过并记录原因。多个 Workspace 共享同一 UNC 主目录时各自独立迁移：它们会映射到
同一个占位路径，但 workspaceId、标题、sessionIds 和顺序互不影响，这是 0.4 workspace 模型允许的。

### D3：占位创建与原地替换

对每个候选 Workspace：

1. 把 UNC 解析成 `host = wsl-<distro>` 与 POSIX `remoteCwd`；
2. 将 `before`、目标 `after`、`environmentId`、`host`、`remoteCwd` 以显式 `pending` 状态
   原子写入 journal（必须在调用 `setResources` 之前）；目标 `after` 由
   `planRemoteWorkspaceEntry({ store, host, remoteCwd })` 得出；
3. 调用
   `createRemoteWorkspacePlaceholder(plan)`；store 取插件的 `resolveRemoteWorkspaceStore` 默认值；
4. 调用 `workspaceRegistry.environments.setResources(defaultEnvironmentId, [{ kind: 'dir', path: placeholder }])`，
   成功后把 journal 条目改为 `migrated`，失败改为 `failed` 并保留 `before`；
5. 只改默认环境资源；workspace id、标题、sessionIds、顺序、归档/置顶状态保持不变。

占位创建是幂等的；已有相同 host/cwd marker 时复用，不覆盖冲突映射。

### D4：旧会话保持 Layer A

迁移不写 session log、不改 `session.header`、不切 `agentPreset`、不移动 session 归属。旧 A 会话的
`wsl` preset 与其 UNC 主目录继续有效。已知副作用是这些会话在下一轮开始时可能通过
`session-environment` 获得新占位目录作为额外目录；设计接受该副作用并在文档中记录。新会话通过
`preset-consent` 对占位工作区强制 `wsl-exec-host`。

### D5：一次性 journal 与失败隔离

迁移状态写入插件自有的 durable journal（放在 DSH home 下的插件数据目录，不放 cache）。journal
至少记录：

- migrationVersion、startedAt、completedAt；
- 每个 workspaceId 的原资源（before）、占位路径（after）、host/remoteCwd、状态
  （pending / migrated / skipped / failed / rolledBack）、原因与时间。

写入采用原子写。每个 Workspace 独立事务：失败只跳过该项，不影响其它项。每个候选必须先以
`pending` 记录完整回滚依据，再改写资源；`setResources` 成功后才写 `migrated`。启动时 reconcile
遗留 `pending`：当前环境资源已到 `after` 则提升为 `migrated` 保留回滚依据，仍为 `before` 或
已变化则标记 `failed` 并保留原因，环境不可读时保持 `pending`。存在未解决 pending 时不得写入
新的 `completedAt`。全部候选都尝试完后写入 completed；completed 之后不再自动运行。

跳过项和失败项在面板与 doctor 中可见，由用户显式重试；不会在后续启动悄悄反复尝试。

### D6：重试、回滚与 CLI

提供 `dsh-wsl-migrate` CLI（`list` / `retry` / `rollback`）和 WSL 环境面板中的迁移结果区：

- `retry` 对显式选中的 skipped/failed 项重新执行 D3；面板为 `rolledBack` 条目提供“再次迁移”，
  复用 retry 服务；bundle 不可用时 retry/再次迁移给出明确失败并保留 CLI 队列请求，而不是
  静默删除；
- `rollback` 只把默认环境资源恢复为 journal 里的原 UNC，保留占位 marker 与目录，避免破坏已创建的
  B 会话；恢复后新会话回到 A，既有 B 会话按自身 header 继续工作；
- 回滚同样写 journal，并允许再次迁移。
- 状态读取不可用或 `officialBundleAvailable: false` 时，面板优先展示明确的 bundle 引导
  或路由错误（而不是统一的 generic unavailable），同时保留对已迁移工作区的回滚操作。

### D7：新工作区透明转 B

在客户端包装 `workspaces.create`（与现有 `sessions.create` 的 preset guard 同一层，可沿用
`replaceMethod`）：

- 输入 path 是 WSL UNC，且官方 exec-host bundle 可用，且 `defaultMode` 为 `b` 时，先调用插件
  现有的远程占位创建路由（`/api/wsl-env/remote-workspaces`，参数 host + remoteCwd），拿到占位路径，
  再以占位路径调用原 `workspaces.create`；
- 输入已经是占位路径（包括官方 `AddRemoteWorkspace` 流程提交的路径）时直接放行，不重复转换；
- 占位创建失败就报错，不静默退回 A；
- 官方 exec-host bundle 未启用时，保留 A 路径创建并在 WSL 面板提示“启用官方 Execution Host
  bundle 才能使用 Layer B”；这一条是 A 的保留兼容，不是新的 A 入口。

插件自带的 “Remote WSL (experimental)” 向导从正常 UI 隐藏/退役；保留内部占位路由给透明转换和
迁移使用，避免现有“添加工作区”、官方远程工作区入口、插件旧向导三套流程并存。

### D8：双轨界面与 preset id

- `wsl-exec-host`（Layer B）显示名改为“标准模式（WSL）”，作为唯一推荐 WSL 模式；
- `wsl`（Layer A）显示名改为“标准模式（WSL 兼容）”，仅在旧 A 会话和迁移跳过/回滚后的 A 工作区
  中保留，模式菜单仍可手动选择，但普通“添加工作区”不再创建 UNC A 工作区；
- 两个 agent preset id 保持不变，避免破坏已有 session 与 profile；
- `auto-preset` 对旧 UNC 工作区仍选 `wsl`；`preset-consent` 对占位工作区继续强制
  `wsl-exec-host`；
- 目录选择器与面板文案同步说明 B 是默认路径，A 是兼容。

### D9：操作员回退开关

迁移行配置提供：

- `autoMigrate`（默认 `true`）：关闭时不做自动批量迁移，但新工作区仍按 B 创建；
- `defaultMode`（`b` 默认，可显式设 `a`）：设为 `a` 时禁用透明转 B 与自动迁移，让新 WSL 目录
  继续走 A，作为紧急回退；默认不改产品方向。

开关不替代 A 的手动模式入口；A 仍可供旧会话/排障使用。

### D10：分阶段切换

本阶段只做 D1–D9；不删除 A preset、不删除旧占位向导/兼容路由。下一阶段在 Layer B 功能验收后
再清理 A，当前 `docs/LIMITATIONS.md` 中列出的 B 缺口（后台任务、subagent/worktree 继承、
LSP/document、完整终端、部分本地工具、多发行版/架构验证）是下一阶段的验收门槛。

## 数据流（迁移）

1. DSH 启动 → 插件根行加载 → `workspace-migration` 等待 `workspaceRegistry` 与相关服务；
2. 读取 journal，reconcile 遗留 `pending`；若已完成本轮迁移则退出；
3. 读取 Workspace 列表，按 D2 过滤（非 WSL 工作区归为 notApplicable）；
4. 对每个候选项，D3 先写 `pending`，再创建占位并 `setResources`，然后写 `migrated`/`failed`；
5. 写 journal；全部尝试完成且无未解决 pending 后写 completed；
6. 面板/doctor 读取 journal 展示结果；`dsh-wsl-migrate` 可重试/回滚。

## 风险与已知限制

- 旧 A 会话在主目录不变的前提下，可能把迁移后的占位目录视为额外目录；这是上游
  `session-environment` 的既有行为，本设计不绕过。
- 迁移不连接 WSL，因此不会验证目标发行版当前可连接；只要句柄已注册且 UNC 路径可识别就可迁移，
  真正连接失败会留到新 B 会话启动时暴露。
- B 仍缺少 A 的部分能力；因此 A 必须保留双轨，默认切换不能等同于删除 A。
- 迁移状态以 journal 为准；如果用户清空插件数据目录，已完成的迁移可能被视为未完成。文档需要
  明确该路径与清理后果。

## 测试与验收

- 单元：D2 过滤与 notApplicable、D3 幂等与冲突、D5 pending 写入顺序/崩溃续跑/原子 journal、
  D6 回滚保留 marker 与 rolledBack 再次迁移、D7 透明创建与失败路径、D8 preset 选择、D9 配置开关、
  bundle 缺失时的状态/回滚/队列保留、小写 UNC 的大小写不敏感 handle 解析。
- 集成：真实 0.4 workspace registry（`@deepseek-ai/dsh-workspace` 的 `WorkspaceRegistry`）+
  临时存储；迁移与回滚真的改写/恢复 workspace 默认环境 resources；迁移后 workspace id/标题/
  sessionIds/顺序不变；旧 A 会话可打开且仍是 `wsl`；新会话进入 `wsl-exec-host`。
- 真机 Desktop（Windows + WSL 2 + 0.4.0-alpha.1）：旧 A workspace 数据启动迁移、添加工作区透明转
  B、多目录/根目录/无句柄/官方 bundle 缺失跳过、回滚、官方远程工作区入口不重复转换。
- 文档：中英文 README、CONFIGURATION、MIGRATION、LIMITATIONS、COMPATIBILITY、ARCHITECTURE、
  PEER-PARITY、CHANGELOG、DIAGNOSTICS 与新迁移指南；先中文后英文。
- 完成前运行 `pnpm run build && pnpm test`，并对照 `RELEASING` 走 minor 发布流程。
