# 配置稳定性与迁移

[English](MIGRATION.md)

本文说明版本升级时可变更的边界、破坏性配置变更的公告与兼容策略，以及发版前须通过的门禁清单。
[RELEASING.md](RELEASING.md#1-decide-the-version) 中的版本升级表规定了版本号规则，本页定义具体的兼容性承诺。

## 1.0 以下版本兼容性约定

包版本在 `1.0.0` 之前，磁盘上的 profile 格式与 peer 依赖约束仍可能在 **minor** 版本中调整，具体遵循以下规则：

- **新增配置键（minor）**：新增键必须提供可维持既有行为的 schema 默认值；若仅凭配置键出现就会改变原有行为，须按 major 形态变更处理。
- **删除或重命名配置键（major，或在 CHANGELOG 中记录的 minor）**：无效的嵌套行补丁仍被禁止——`preset-wsl` 陷阱校验会拒绝被 loader 静默忽略的顶层 `wsl-shell`/`wsl-fs` id 补丁。
- **调整既有配置键语义（附迁移说明的 minor）**：按旧语义编写的 profile 仍能启动时，发布说明须阐明新旧语义差异及保留原行为的配置方式。
- **peer 兼容性按区间声明**：DSH peer 依赖声明最低兼容版本下限，开发依赖则锁定精确版本。新的上游版本线由 [peer canary](https://github.com/Big-Dao/dsh-plugin-wsl-env/blob/main/.github/workflows/peer-canary.yml) 持续验证，支持范围调整会同步写入发布说明。
- **工具名与错误码属于 API 契约**：`FS_OUTSIDE_DISTRO`、`SANDBOX_UNAVAILABLE`、`FS_STALE_VERSION` 以及诊断命令（`doctor`、`diagnose`、`preset`、`bootstrap`）保持名称与语义稳定，更名须走完整的弃用过渡流程。

## 弃用配置值流程

1. **公告阶段**：在引入弃用的 minor 版本中通过 CHANGELOG 与 [CONFIGURATION.zh.md](CONFIGURATION.zh.md) 标明弃用状态，该版本内旧值仍可用。
2. **过渡阶段**：若旧写法无语义歧义，则保留兼容一个 minor 版本；若保留会静默产生错误行为，则在启动时显式拒绝并输出迁移指引。
3. **移除阶段**：在下一个 minor 版本中彻底移除旧写法，并在 CHANGELOG 与发布说明中注明开始拒绝的版本号。

### 案例：`distro: ''`（0.12.0）

`distro: ''` 在早期版本表示「使用 WSL 默认发行版」。自 0.12.0 起空字符串语义调整为 **auto**（跟随请求工作区所属的 UNC 发行版）。按旧配置编写的 profile 虽可启动，但路由行为已变更；doctor 不再为这一历史情形单独输出弃用键检查项。如需保留旧行为，请显式固定为 `default`：

```yaml
# 保留旧行为：所有命令与文件操作均固定在 WSL 默认发行版中执行
- id: preset-wsl
  config:
    plugins:
      # … 完整块；两行须同时设置 …
      - id: wsl-shell
        config:
          distro: default
      - id: wsl-fs
        config:
          distro: default
```

运行 `pnpm run preset --distro default` 可打印上述完整块供手动合并（若直接加 `--out` 会覆盖整个目标文件并丢失其他自定义项），详见 [CONFIGURATION.zh.md](CONFIGURATION.zh.md#配置-wsl-shell-和-wsl-fs)。0.12.0 CHANGELOG 已记录此变更，本节作为长期迁移参考。运行 `doctor` 可在输出中确认生效的发行版模式，`--dump-config` 可查看合成后的最终配置。

## Layer B 迁移

Layer B（`WSL 环境`，preset `wsl-exec-host`）是新建 WSL 工作区的默认模式；
Layer A（`WSL 环境（旧版）`，preset `wsl`）继续服务已有会话，并作为操作员的
紧急回退。

- **新建工作区**：客户端包装 `workspaces.create`。在 `defaultMode` 为 `b` 且官方
  Execution Host bundle 可用时，通过常规「添加工作区」加入的 WSL 目录会创建为
  Layer B 占位工作区；`defaultMode: a` 或缺少该 bundle 时保持 Layer A。
- **首次启动一次性迁移**：加载时等待 WSL execution host 至多约 15 秒（未启用官方
  Execution Host bundle 时不等待），然后把符合条件的旧 Layer A 工作区迁移一次。
  只有至少包含一个 `\\wsl.localhost\...` 或 `\\wsl$\...` 目录资源的 WSL 相关工作区
  才进入判定；完全不涉及 WSL 的工作区归为 `notApplicable`，不写入 journal，不计入
  doctor/面板告警。迁移条件是默认环境恰好只有一个目录资源、该路径是位于发行版根目录
  之下且末段合法的 WSL UNC 目录、对应 `wsl-<distro>` handle 已注册（按大小写不敏感
  匹配到规范 handle；多个大小写变体同时注册且无精确匹配时明确跳过），且占位创建成功。
  涉及 WSL UNC 但不满足条件的其余工作区以 `skipped` 或 `failed` 连同原因记入 journal，
  继续保留 Layer A 资源；这些条目不会被自动重试。
- **Journal 与崩溃续跑**：结果写入
  `$DSH_HOME/data/dsh-plugin-wsl-env/workspace-migration.json`。每个候选在调用
  `setResources` 改写默认环境之前，先把 `before`、目标 `after`、`environmentId`、
  `host`、`remoteCwd` 以显式 `pending` 状态原子写入 journal；写入成功后才改成
  `migrated`，失败则改成 `failed` 并保留 `before`。启动时按当前环境资源对照遗留的
  `pending` 条目：已到 `after` 则提升为 `migrated` 并保留回滚依据；仍停在 `before`
  或资源已变化则标记 `failed` 并保留原因；环境不可读时保持 `pending` 供下次启动继续
  reconcile。存在未解决的 `pending` 时不会写入新的 `completedAt`。面板会显示待处理
  项，doctor 对其记 `warn`。手动 retry / rollback 请求写入同目录的
  `workspace-migration-requests.json`。
- **旧 Layer A 会话保持 Layer A**：工作区迁移只改写默认环境的目录资源，不改 session
  log、header 或 `agentPreset`，旧 Layer A 会话继续按 Layer A 运行；需要修复的会话
  模式由下条的会话模式修复单独处理。已知副作用：旧会话可能在下一个 turn 把新占位目录
  视为额外目录。
- **会话模式修复在打开/解析时运行**：`session-modes` 的预挂载 seam 在解析会话时判断并
  组合目标 preset。判断使用会话的**有效/记录的 preset**（projection、
  `presetForSession`、header 或默认 preset），不只看 header 是否为 `standard`；目标由
  会话 **cwd** 决定，不看工作区类型。需要修复时在 agent 挂载前组合目标 preset，解析后
  追加一次 `agent-preset/selected`，并写入转换审计
  `$DSH_HOME/data/dsh-plugin-wsl-env/session-mode-conversions.json`。header 不被改写
  （pre-WSL `standard` 会话保持 `standard`）；会话 ID、标题与历史保留。工作区迁移与
  回滚本身不改写会话。
- **判定表（按会话 cwd 与当前有效/记录的 preset）**：

| cwd 类型 | 当前 preset | 分类与动作 |
|---|---|---|
| WSL UNC（不在 `windowsWorkspaces`） | host | `legacy-wsl-a` → 修复到 `wsl`（A） |
| WSL UNC（不在 `windowsWorkspaces`） | `wsl`（A） | 有效 `wsl-a`，不转换 |
| WSL UNC（不在 `windowsWorkspaces`） | `wsl-exec-host`（B） | `invalid` → 修复到 `wsl`（A） |
| B 占位 | host | `legacy-wsl-b` → 修复到 `wsl-exec-host`（B；需官方 bundle 可用，否则 `failed`） |
| B 占位 | `wsl-exec-host`（B） | 有效 `wsl-b`，不转换 |
| B 占位 | `wsl`（A） | `invalid` → 修复到 `wsl-exec-host`（B） |
| `windowsWorkspaces` 批准的 WSL UNC | host | 有效 `windows-access`，不转换 |
| `windowsWorkspaces` 批准的 WSL UNC | `wsl`（A） | 有效 `wsl-a`，不转换 |
| `windowsWorkspaces` 批准的 WSL UNC | `wsl-exec-host`（B） | `invalid` → 修复到宿主 preset |
| Windows 本地（未批准） | host | 有效 `windows`，不转换 |
| Windows 本地（未批准） | `wsl` 或 `wsl-exec-host` | `invalid` → 修复到宿主 preset |
| `wslWindowsWorkspaces` 批准的 Windows 路径 | host | 有效 `windows`，不转换 |
| `wslWindowsWorkspaces` 批准的 Windows 路径 | `wsl`（A） | 有效 `wsl-on-windows`，不转换 |
| `wslWindowsWorkspaces` 批准的 Windows 路径 | `wsl-exec-host`（B） | `invalid` → 修复到 `wsl`（A） |
| 任意 cwd | 自定义/其他 preset | 有效 `other`，不修复 |
| 未知 cwd 或 preset | — | `unknown`，不修复 |

  表中 `host` 指宿主默认 preset（通常是 `standard`）。该表适用于 `policyAvailable:
  true` 且 `repairLegacySessions: true`。策略缺失时快照不承诺依赖访问策略的 A/宿主
  修复（相关判定可显示 `unknown`），自动修复不运行，显式 POST 返回
  `POLICY_UNAVAILABLE`。关闭开关时仍需修复的条目显示 `pending`（目标不可用为
  `failed`），显式 POST 返回 `AUTO_REPAIR_DISABLED`。
  B 占位按路径后缀布局识别：路径中包含
  `\data\client-ui-exec-host\workspaces\<16-hex>\<name>` 段序列
  （大小写不敏感、斜杠归一化，不限定根目录）。
  不满足该布局的自定义 `remoteWorkspaceStore` 不在契约内，见
  [LIMITATIONS.zh.md](LIMITATIONS.zh.md#layer-b-远程工作区)。目标为 B
  （`wsl-exec-host`）的修复只有在官方 Execution Host bundle 可用时才执行，否则条目为
  `failed`。
- **A/B 不匹配只标记、不转换**：有效的 A 会话（`wsl`）位于 B 类型工作区，或有效的 B
  会话（`wsl-exec-host`）位于 A 类型工作区时，会话保留其 preset；快照返回
  `mismatch: true`；客户端在会话头徽标与当前会话 banner 可见地显示 A/B 不匹配，
  并在侧栏会话行的可访问标签/tooltip 中暴露。工作区类型不参与修复目标；修复只按
  会话 cwd 与当前 preset 判定（见上表）。
- **不自动改写的情况**：运行中 turn；目标不可用（目标 preset 缺失，或 B 的官方 bundle
  未启用）；自定义/其他 preset；`repairLegacySessions: false`。该开关同时关闭自动修复
  与显式修复 POST（返回 `AUTO_REPAIR_DISABLED`）。
- **状态、重试与回滚**：WSL 环境面板的迁移卡片显示已迁移/跳过/失败/待处理计数及原因，
  为 `migrated` 提供回滚、为 `skipped`/`failed` 提供重试、为 `rolledBack` 提供「再次
  迁移」；未启用官方 bundle 时卡片仍可读取状态并显示启用 bundle 的引导，已迁移工作区
  仍可回滚，CLI 队列中的 rollback 请求仍会被消费，retry 请求保留在队列中等待 bundle
  可用；
  `dsh-wsl-migrate list` 打印 journal，`dsh-wsl-migrate retry <workspaceId>` 与
  `dsh-wsl-migrate rollback <workspaceId>` 只写入请求队列，在下次启动 DeepSeek Harness
  时生效。同样的操作也通过 `GET /api/wsl-env/migrations`、
  `POST /api/wsl-env/migrations/retry`、`POST /api/wsl-env/migrations/rollback`
  提供；重试时若在等待窗口内没有就绪的 WSL host，路由返回 503 与稳定 code
  `WORKSPACE_MIGRATION_BUSY`；未启用官方 bundle 时重试返回 503 与稳定 code
  `WORKSPACE_MIGRATION_BUNDLE_UNAVAILABLE`，不会静默丢弃已入队的请求。回滚只恢复默认
  环境原先的目录资源，不删除占位 marker 与占位目录。
- **退出路径**：`autoMigrate: false` 关闭自动批量迁移，但新工作区仍创建为 Layer B；
  `defaultMode: a` 是操作员的紧急回退，同时禁用透明转 Layer B 与自动迁移。面板与 CLI
  的手动 retry / rollback 仍然可用。

## 发布必须通过的门禁

| 门禁 | 方式 | 运行位置 |
|---|---|---|
| 配置文档与 CHANGELOG 为最新 | 审查 diff；`lint:links` 覆盖交叉引用 | CI |
| `pnpm test` | 风格、链接、需求引用、文档一致性、语法、构建新鲜度、tsc 与单元测试文件 | CI（Node 22/24，Ubuntu + Windows） |
| `pnpm run test:coverage` | 行 85 / 分支 84 / 函数 70 | CI（Node 24，Ubuntu） |
| `pnpm run test:browser` | 无头 Chromium 中的插件 web bundle（布局、点击、badge 时序、远程工作区显示适配器、映射盘预览）以及每个 `client/*.js` 的 V8 行/函数覆盖率下限；安装一次 Chromium | CI（`browser` job，Ubuntu）与发布的 `Gates` |
| peer 版本线受测 | 下限 `>=0.4.1-alpha.2`；`peer-canary` 工作流解析 `next` 并运行临时升级 | CI 定时/手动 |
| 打包安装/升级/卸载 + 启动 | `pnpm run e2e:install`（临时 `DSH_HOME`，0.17.1 → 当前版本，跨 peer 下限抬升，marker；最新已发布版 → 当前版本后用探针启动，断言三个接管都是本插件的类；**宿主关闭路径，不含 HMR 更新**） | 托管（Cloud Gate `release gates` 步骤，2026-11-30）与本机（2026-11-17 含启动 leg 为 13/13；起点从 0.11.0 移至 0.17.1，因为 dsh 0.2.2-rc.1 正确拒绝了精确钉版时期） |
| bundle 停用再启用（同名服务延迟接管） | `test/bundle-toggle.test.mjs` 随每次 `pnpm test` 运行：由 `cordis.patch.yml` 中 `disabled: true` 的行集合绑定接管矩阵，在真实 Cordis `Context` 上验证全部 6 个替代服务的延迟接管，并在真实 `Loader`/`Include` 上跑 32 行挂载→模拟拆层（上游 stub 回位占名）→启用循环并断言 `requiredIds` 全 `ACTIVE`（按释放后时序构造的上游 stub，非真实 `pluginManager.setBundleEnabled`） | 本地与 CI 每次 PR/push（单测腿） |

> 真实开关路径说明（2027-01-02 实测记录）：直接调真实 `pluginManager.setBundleEnabled(name, false)` 会拆除我们的补丁层并让上游本地行回位；在 Cordis 4.1+ / 4.3.x 的排空语义下，上游本地行不走延迟 `provide`，与我们的 WSL 行并发换层时会撞名或等不到依赖排空。实测：CI 探针带会话停用时超过 360s 未返回（run 53269067422）；本机隔离运行无依赖占有时停用在约 1.2–1.8s 返回 `operation-error`（上游三行撞名失败、根服务短暂缺失），紧接着重新启用返回 `applied` 并恢复全部 WSL 接管服务。因此阻塞 CI 不强制真实停用腿；证据见 [UPSTREAM-SERVICE-SWAP.md](UPSTREAM-SERVICE-SWAP.md) 附录。
| HMR 更新路径（运行中 profile） | 临时 `DSH_HOME` 安装上一个已发布版本 → 启动 host 并保留活动会话 → 经插件管理升级到候选版本；断言 `application: applied`、无回滚，重启后 `subprocess`/`fs`/`directoryPicker` 由本插件的类提供（升级当时可能处于延迟接管，`providers.takeover` 为 warn） | 托管（Cloud Gate `release gates` 步骤，2026-11-30）；**2026-11-17 通过**：临时 `DSH_HOME`（web 模板，含 HMR 与 plugin-manager 行）、registry 安装 0.26.1、活动 `standard` 会话，`updateBundle` 到 `0.26.3-rc.0` 得到 `application: applied`、`changed: true`、`restore: null`，重启后三个服务均为本插件的类。本次用 headless web composition，不是桌面 GUI 点击。同一套 harness 换成 Git 固定 commit 依赖后，`dsh.profile.bundles` 丢失 bundle（Git 安装路径的独立问题，不影响 registry 路径）；**2026-11-19 在 0.2.2-rc.5 上用同一对 commit 复验不再复现**，选择在 remove 后写回，重启后三个服务仍为本插件的类（记录：docs/superpowers/probe-runs/2026-11-19-hmr-gate-rc5.md）。记录：docs/superpowers/probe-runs/2026-11-17-hmr-gate.md；可复跑：`bash test/probe/hmr-gate.sh`（独立 `DSH_HOME`，需要 GitHub 访问） |
| 会话级沙箱（ADR 0001） | 在真实 WSL 终端运行 `pnpm run probe:session-sandbox`（systemd user manager；不在 DSH 内，也不在关闭应用套件里） | 托管（Cloud Gate `release gates` 步骤，2026-11-30）与手动；**2026-11-17 为 11 passed / 0 failed / 0 skipped**——在全新 WSL 会话（`wsl.exe -d ubuntu --exec`）中运行，systemd 是 PID 1；探针断言 manager 可达性、linger、transient scope 生命周期、`/tmp` 共享与 `--unshare-pid`。**2026-12-18 以普通用户 `andy`（非 root，#88 的未证明路径）在 DSH 沙箱之外复跑：11 passed / 0 failed / 0 skipped**，同轮 `probe:sandbox` 42/42（记录：docs/superpowers/probe-runs/2026-12-18-non-root-probes.md） |
| 真机探针套件 | `pnpm run probe:all-closed`（本地脱离式运行）或 `test/probe/run-all-when-closed.sh --include-fs --wait-only`（手动关闭兼容模式） | 本机及托管均可运行。本地默认关闭普通 Harness 进程、拒绝残留的 `--profile wslfs` probe 实例并运行全部基础成员；2026-12-20 基础成员为 22 项（传入 `--include-fs` 再加 `run.sh`，共 23 项）。历史证据：2026-10-31 与 2026-11-05 均为 15/15（docs/superpowers/probe-runs/）；套件在 2026-11-06 增至 17 项并于本机通过；2026-11-12 针对 rc.2 宿主再次 17/17；`auto-preset.sh` 于 2026-11-17 加入，随后 `cache-write.sh` 于 2026-11-19 加入。托管 GitHub `windows-latest` Gate 在 run [44850105713](https://github.com/Big-Dao/dsh-plugin-wsl-env/actions/runs/44850105713) 首次产出可证伪的真实 FULL PASS artifact：19 项全部 PASS、0 FAIL/SKIP/NOT RUN。 |
| 干净 Win11 + Ubuntu 首次运行 ≤ 5 分钟 | `scripts/win11-vm/`（Hyper-V + PowerShell Direct）：`New-CleanWin11Vm.ps1` 建机，`Measure-FirstRun.ps1` 收表并写 `docs/performance/first-run-clean-vm.json`；计时止于 doctor `ready`，不含需要凭据的首条模型命令 | **工具就绪（2026-12-08），尚无一次 VM 运行记录**；JSON 落地之日此行改为实测值 |
| `aarch64` 原生校验 | CI 中 `qemu` 下运行原生 agent 检查套件 | **已在 CI 运行**（物理 `aarch64` WSL 不在支持范围内，见 [COMPATIBILITY.zh.md](COMPATIBILITY.zh.md)） |
| 安全声明复核 | [RELEASING.md](RELEASING.md#security-statement-review) 的五点清单：代码与文档中的 `enforcement` 仍为 `partial`；隔离声明与最近一次 `probe:sandbox` 一致；`denyReads` 的残余旁路仍在 LIMITATIONS；隔离相关配置键跨行同步；SECURITY 的支持版本行与本次发布一致 | 每次发布手动执行；`lint:docs` R10 守卫过度承诺措辞 |
| 30 天内无未关闭的 P0 bug | issue tracker | 基于时间；无法从代码检出中断言 |

当前浏览器覆盖率基线（2026-12-24）：`pnpm run test:browser` 的退出码仍为 1，原因仅是
三个未改动的既有 Client 文件低于其既有下限（`client/access-prompt.js`、
`client/remote-workspace-display.js`、`client/windows-paths.js`）；本次会话模式改动
新增/修改的 Client 文件均满足下限，未降低任何 floor。这是既有基线，不是本次回归；
记录见 `docs/superpowers/probe-runs/2026-12-24-session-mode-repair.md`。

干净机器首次运行的计时与 30 天 P0 窗口在有人实际测量前保持未运行；
aarch64 qemu 是 CI 门禁。发布说明不得声称未运行的行，
[ROADMAP-1.0.md](https://github.com/Big-Dao/dsh-plugin-wsl-env/blob/main/docs/ROADMAP-1.0.md#wsl-304--10-readiness) 跟踪 1.0 的遗留项。
跳过其余手动行的发布仍会通过 tag 工作流发布，但其说明会写明执行了哪些门禁。

## 在本地验证迁移

```bash
pnpm run preset --distro default --check <profile>/cordis.patch.yml  # 无嵌套行陷阱
pnpm run doctor --json                                               # 生效的环境事实
pnpm run e2e:install                                                 # 打包安装/升级/卸载全链
```

桌面应用没有 `dsh` 命令，可直接检查 profile 目录下的 `package.json` 与 `cordis.patch.yml` 确认合成状态。

迁移后若启动失败，错误消息应明确指明补救方法；若未提供明确指引，请附上 `doctor --json` 输出提交故障报告。
