# 诊断：doctor 与错误码地图

[English](DIAGNOSTICS.md)

本插件产生的每一个拒绝都有名字。本页是这些名字与 doctor 的对照表：
对每个错误码，说明 `doctor`（`pnpm run doctor`，或
`node scripts/doctor.mjs --json`）是否覆盖其前置条件、由哪个检查 id 应答。
每个码的权威含义与修复在 [ARCHITECTURE.md](ARCHITECTURE.md)（错误码一节）；
本页补充诊断维度与 verdict 契约。

## doctor 的裁决

`doctor --json`（schemaVersion 2）以 `verdict: "ready" | "blocked"` 收尾，
阻断 id 列在 `blockers`，按 distro 的细分在 `distroVerdicts`。阻断规则只有
一条不变式：**`fail` 即阻断**——配置感知体现在状态上（缺 systemd 只在
`sessionSandbox: true` 时 fail；`auto` 点名其 per-command 回退，`false`
点名选择退出，两者均为 warn），因此裁决回答的是**生效配置**——应用实际
加载的 profile 层叠加在出厂 preset 之上——而不是出厂默认。`config.effective`
检查报告读到了什么、从哪里读的。有意的选择退出从不构成失败：当所有表面都
关闭隔离（`sandbox: false` 且 `sessionSandbox: false`），沙箱检查发出
**警告**点名 UNCONFINED 状态，并跳过围栏冒烟——醒目，但不阻断。

`verdict: ready` 表示本次运行覆盖的检查在目标 distro、预期 scope 下全部通过，
不保证之后每条命令都成功；smoke 腿
（`functional.exec`、`functional.sandbox`、`functional.fs`）证明链路本身——
帧 I/O、受限围栏、批量 substrate——而不只是前置条件。`functional.exec` /
`functional.fs` 运行 shell agent；当 `auto` 或 `native` 选中 native 二进制时，
`functional.native` 在它之上跑同一条 EXEC 与 FSB 链路。此时 shell agent 是
回退，其失败降为警告并点名原因（未装 GNU `find` 的 BusyBox 会报
`find: unrecognized: -printf`，并给出 `findutils` 的处理办法）——除非配置
钉死 shell agent，或两个后端都答不出，则仍为阻断。前置失败的腿以
`skipped` 报告并点名阻断者；`skipped` 永不阻断。传输层无法担保的读数——
`wsl.exe` 超时或探测中途卡死（多个 distro 并发探测、其中一个正在冷启动时
最常见）——在自动重试一次后报告 `unknown`，detail 点名该次抖动；`unknown`
永不阻断，也不构成配置裁决：`/etc/wsl.conf` 读数抖动说明的是读取失败，
而不是文件损坏。重跑 doctor 即可得到干净答案。

`--fix` 以复验报告收尾：每个修复后都跟着一次对它声称修好的东西的全新探查，
受影响的检查项携带 after 状态，verdict 重算——`ready`，或剩余阻断者。
复验走与其他读数相同的抖动重试；复验仍未应答时，`fix.*` 行记 `unknown`
（空读数不再算作「0 个残留 scope / 0 个无效缓存」），`runtime.scopes` 同样记
`unknown`，`agent.cache` 则保留修复前的裁决，直到读数给出答案。失败的修复在
`fix.*` 行里引用命令输出的末尾（doctor 不另行打印这些输出）。握手探测等
15 秒 HELLO，传输抖动（超时或 wsl.exe 自身报错）重试一次，确定性失败立即
应答。
插件自有状态可自动修复：残留 scope 清扫，以及缓存条目不可执行时清理
agent 缓存（清理后重新握手）。`--fix-owned` 把修复收窄到这两类，且不能与 `--install` 同用。会改写用户或 distro
所有文件的修复（`.wslconfig`、`/etc/wsl.conf`、WSL1 转换、安装 distro）
永不开启自动化；补救文本会写明。

`--bundle <path>` 写出本地 JSON 文件（报告 + 版本 + 生效配置）供 setup
report 附带；`--redact` 把 home 与 DSH 路径替换为 `<redacted-*>` 占位符。
bundle 不含文件内容、环境变量，也没有遥测。写入提示与确认提问走 stderr，
`--json` 的 stdout 只有报告本身。

## 三个入口

doctor 通过三个入口给出同一份报告；侧边栏的 **WSL 环境** 面板经自己的
路由渲染快速摘要与完整只读诊断；只有完整诊断列出可修复项后，用户才可单独
触发 `--fix-owned` 插件状态修复。
同一面板的「插件版本」卡片独立于 doctor：它读取已安装/运行中的插件版本，并提供
经宿主插件管理器执行的一键升级（见 [CONFIGURATION.zh.md](CONFIGURATION.zh.md) 的 `wsl-plugin-update`）。

- **独立 CLI**——`node scripts/doctor.mjs [distro] [--all] [--json] [--quick] [--sections host,sandbox,session,conf,net,agent] [--probe-timeout <毫秒>] [--wsl <路径>] [--cmd <路径>] [--fix] [--fix-owned] [--install] [--yes] [--read-only] [--bundle <路径>] [--redact] [--locale <标签>]`
  （与 `--help` 输出同一行）。
  这是权威入口：它**不加载任何 peer 依赖、任何宿主服务**，即使插件的运行时
  本身就是故障源，它也能启动。只 import 纯净、无 peer 的 `lib/` 模块；原先
  挂在 peer 污染模块（`lib/index.js`）后面的唯一 helper 已内联，并由
  `test/doctor.test.mjs` 与 lib 导出对拍防漂移。
  发行版内的读取以合成批次发出：纯读事实一次 `wsl.exe`，systemd 类命令
  另一小批且各自包 `timeout`——每个发行版的探针从十几次启动降到 quick 约 2 次、
  full 约 8 次；修复复查（scope 清扫、缓存清理、bwrap 安装）仍用独立探针，
  卡住的命令只损失自己的时间片。`--probe-timeout <毫秒>` 限定一次批次探针的
  截止时间（缺省仍是共享的 60 秒）：一次截止触发的传输抖动按重试间隔（2 秒）
  再试一次，所以最坏路径是 `2T + 2s`。
  退出码 0 = `ready`，1 = `blocked`，2 = 拒绝（`--read-only` 与
  `--fix`/`--install` 同用、`--fix-owned` 与 `--install` 同用，或对范围化
  运行使用 `--fix`）。
- **`/wsl-doctor` UI 命令**——在输入框输入
  `/wsl-doctor [quick|full|<分区>] [--distro <名称>]`；命令面在宿主侧执行，
  handler 子进程运行独立 CLI，逐项报告直接渲染在 UI 上、不进模型历史
  （无模型回合、零 token）。侧边栏的 **WSL 环境** 面板按发行版运行同源的快速检查，
  结果以状态徽标、编号的待修项与告警列出。每行提供 **快速检查**（doctor 的 quick 范围）
  与 **完整诊断**（完整 doctor，只读）两个检查动作；完整诊断发现可修复的插件自有状态
  （残留 scope 或损坏的 agent 缓存）后，才显示独立的 **修复插件状态** 动作。
  修复以 `--fix-owned` 执行并返回 before → after 结果；不会安装软件包或改写用户配置。
  各动作在结果出现后仍可再次点击。
  行内同时给出上次检查时间、来源（手动或页面加载时的后台复核）与结果结构（各状态
  计数与分区分布）。每个已检查的行可展开查看本次运行执行的全部检查项，按分区分组、逐项带状态与依据；
  快速检查未触及的目录项只以“完整诊断还会运行 N 项”计数，不伪装成结果。最后一次结果存放在本地（`$DSH_HOME/cache/dsh-plugin-wsl-env/status.json`，
  缺省回退到 `~/.dsh`），刷新后仍可见；后台复核只针对正在运行的发行版，并且只
  是快速检查，不会替换“完整诊断”和“修复”的结果，失败时按实际观测覆盖已存的
  快速结果。同一发行版同一种检查在途时，重复请求共用同一次运行；有检查在途时
  “刷新”按钮禁用。每个已检查行可“清除”该发行版的结果，卡片头部可“清除全部”；
  两者经同一路由的 `DELETE` 完成，只删本地存档，不启动 doctor、不枚举发行版。
  手动告警保留各自处理办法；完整诊断与修复是两个独立动作。
  完整诊断仍走上面的入口与 `/wsl-doctor`。没有命令适配器的部署（headless、ACP）中该行是
  no-op，CLI 就是入口。未给 `--distro` 时，handler 从会话当前工作目录解析
  发行版（先读 agent 作用域的 `workingDirectory` 服务，再退回 Session 头部
  记录的 `cwd`）；两者都给不出 WSL UNC 路径时，由 CLI 的生效配置决定，而
  随包预设的 `auto` 会逐个检查**所有**已安装发行版——多发行版机器上是数分钟
  的开销（收窄到单个发行版的 quick 运行只需数秒）。因此 handler 给子进程设了
  时限（解析出发行版时 120 秒、交给配置决定时 60 秒，均低于命令面自身的
  截止时间），并按 `2T + 2s < 预算` 传入 `--probe-timeout`，让一次卡住的探针
  在自己的截止时间内落地为 `unknown`，而不是被外层整体超时掩盖；停摆或未收窄
  的运行会给出消息，说明本次检查的目标与如何收窄。
- **`wsl_doctor` 模型工具**——经 `doctorReport()` 进程内采集，会合并常驻
  agent 的实时状态。采集是异步的：doctor 子进程不再阻塞宿主，工具调用的取消
  会杀掉它，而两分钟时限加上有界的管道排空窗口，能让子进程不再报告时也有
  结论。这是唯一依赖模型链路的入口；怀疑插件运行时本身时，用命令或 CLI。

面板跟随应用语言显示，分两层：面板自身的界面文案经客户端 `locale` 服务读取当前
语言、切换时即时重渲染；doctor 的标题/详情/处理则在**源头**按语言产出——状态路由把
当前语言经 `--locale` 传给 doctor，doctor 用配对词典 `locale/doctor/checks.json`
（英文匹配模式 + 中文渲染，`{param}` 捕获动态值）把英文原文渲染为对应语言，面板直接
显示。命令、路径、配置键名（如 `wsl.exe`、`socketIsolation`、`~/.cache/dsh-wsl/agent`）
在译文中保持原样；未被任何模式匹配的输出回退英文，因此调用点措辞变化只会降级为英文、
不会译错。模型工具路径不传 `--locale`，始终英文。随包提供中/英两套，其他语言回退英文。
切换语言后，缓存结果保持检查时的语言，重检即生成新语言结果。为便于理解，展开的检查
详情是按分区对齐的紧凑表格（状态 · 检查项 · 结果/处理），每个检查项一行、显示本地化
标题（而非裸 id），一句话说明悬停可见，状态标记带本地化提示，失败/告警行按色突出。

quick 档在一次合并探测中带上可选工具（`tools.rg`、`tools.git`、
`tools.inotifywait`），因此缺少 `rg` 会在模型第一次 `grep`/`glob` 之前就出现在
面板里；这些 id 属于 `host` 分区，也在 quick 档的覆盖范围内。

`peers.versions` 也按入口而异，因为它问的是本进程实际加载的对等包版本。宿主
运行时会把链接插件声明的 peer 投影到安装处的同一份副本上，所以同一份插件在
应用内加载的是应用自带的版本，而独立 Node 进程解析到的可能完全不同。修复前，
独立 CLI 的原生查找会越过镜像、落进其上方的旧 `node_modules`——上一次
harness 安装留下的树——并比较那棵树的版本。现在查找在第一个声明该 peer 的
位置（插件自身）停止，只计入那里的副本，其余记作 unchecked，而不是失败。
应用内入口（面板、`/wsl-doctor`、`wsl_doctor`）则把本进程解析出的版本经
`DSH_WSL_DOCTOR_PEERS` 交给 doctor 子进程；该变量一旦出现就是权威答案，即使
映射为空或只有部分项——缺失项说明宿主没有解析到，doctor 记作 unchecked，不再
回退到插件目录旁的本地副本。

### 生效的 provider（仅 in-app）

三个根面接管（`subprocess`、`fs`、`directoryPicker`）可能在运行中的重组里
激活失败——HMR 插件升级是最常见的情形
（[UPSTREAM-SERVICE-SWAP.md](UPSTREAM-SERVICE-SWAP.md)）。独立 CLI 在自己的
进程里运行、看不到这些服务，因此 in-app 入口（`wsl_doctor` 工具、
`/wsl-doctor`、侧栏面板）会追加 `providers.takeover` 行，列出每个服务当前由
哪个类提供：`ok` 表示三个都由本插件的 provider 提供；`warn` 会点名仍在位上的
随包 provider，并带上重启的补救。接管处于延迟状态（本插件的行在等旧提供者
释放，见 `src/service-takeover.ts`）正是这条警告；旧 provider 释放后它会自行
消失，若一直存在，重启应用即完成接管。看不到任何一个服务的上下文（preset
realm、独立 CLI 运行）不会加这一行。

### environment 注册表（仅 in-app）

官方 `ctx.environments` 的随包传输不是沙箱：函数里的 fs/exec 用执行进程
自身的权限（见 upstream `docs/subsystems/environment.md`）。若某个组合在
WSL 会话活跃时挂载了该注册表、而本插件还没有注册受限的 WSL 传输，工具
I/O 就可能绕过 bwrap 围栏。独立 CLI 看不到服务，因此 in-app 入口会追加
`environment.unconfined`：`warn` 表示注册表已挂载且未受限，detail 说明
绕过风险，remedy 给出移除该 bundle 或等待受限 environment-wsl 传输的建议。
注册表未挂载、或上下文看不到服务时，这一行不出现。

## 地图

类别图例：

- **environment**——doctor 探查的机器状态；doctor 绿即覆盖。
- **policy**——按调用决定（沙箱围栏、distro 围栏）；doctor 证明围栏形状，
  调用决定具体情形。
- **data**——调用方或数据瞬态；不存在机器前置条件，因此没有 doctor 检查
  认领它。

| 码 | 类别 | doctor 检查 | 一句话 |
|---|---|---|---|
| `SANDBOX_UNAVAILABLE` | environment | `sandbox.bwrap`、`sandbox.bwrap-usable`、`sandbox.deny-reads`（探测失败/残缺）、`functional.sandbox` | 所请求的隔离无法强制：无可用 bubblewrap，配置的 `socketIsolation` 探针无法回答，或配置的 `denyReads` 名单解析失败——读不到发行版里的路径事实，或返回的行数与条目数不符；修复发行版访问，或清空 `denyReads` |
| `FS_SANDBOX_DENIED` | policy | `functional.sandbox`（围栏形状） | 文件效果策略拒绝了写入，或内核在驻留 agent 的 profile 处拒绝 |
| `SANDBOX_INVALID_ROOT` | configuration | `sandbox.grants`（`writableRoots` 的格式与物理目录）、`sandbox.deny-reads`（名单语法、被拒条目及与 `writableRoots` 的重叠；`additionalWritableRoots` 与工作区物理判定仍按首次使用） | 额外可写目录格式错误、指向另一个世界，或未通过物理目录检查；或 `denyReads` 名单与工作区、`writableRoots` 的条目冲突——工作区或该条目落在名单路径之内；或名单里的条目被探测拒绝——物理路径落在大小写不敏感的文件系统上（换个字母大小写就是同一个文件），或发行版里做不了这项核对。名单条目本身不合格式（UNC、盘符、相对路径）在行启动与 `doctor` 检查中都会被标出 |
| `FS_OUTSIDE_DISTRO` | policy | `config.effective`（生效的 `distro`） | 围栏钉死时路径指向另一 distro 的共享；或变更所带沙箱策略的 workspace 属另一 distro |
| `FS_READ_DENIED` | policy | —（每次调用按物理路径判定；配置同步与前置开关见 `sandbox.deny-reads`） | 该路径被 `denyReads` 名单隐藏：操作者的配置选择，按物理路径比对、每次调用时决定，doctor 的 verdict 预测不了；含义与修复见 [ARCHITECTURE.zh.md](ARCHITECTURE.zh.md#错误码) |
| `FS_IO_ERROR` | environment | `distro.reachable`、`distro.disk`、`host.disk`、`agent.handshake`、`agent.home-writable`、`functional.exec`、`functional.fs` | 兜底：agent 失联、distro 僵死、磁盘满、无法映射的路径 |
| `FS_NOT_FOUND` | data | — | 路径不存在——普通答案 |
| `FS_NOT_REGULAR_FILE` | data | — | 需要常规文件处出现了目录、符号链接或设备 |
| `FS_NOT_DIRECTORY` | data | — | 对非目录发起列表 |
| `FS_NOT_TEXT` | data | — | 内容不是 UTF-8 文本 |
| `FS_TOO_LARGE` | data | — | 内容超出调用方携带的字节上限 |
| `FS_ABORTED` | data | — | 调用方自己的信号取消了调用 |
| `FS_NOT_OBSERVED` | data | — | 受守卫的创建命中了存在但未读过的文件 |
| `FS_STALE_VERSION` | data | — | 调用方版本过期；重读后重试 |
| `FS_EDIT_NOT_FOUND` | data | — | 字面编辑没有命中 |
| `FS_AMBIGUOUS_EDIT` | data | — | 字面编辑命中多处 |
| `FS_PATCH_MISMATCH` | data | — | hunk 与文件不再吻合；按新文本重建 |
| `FS_SAME_TARGET` | data | — | move 的源与目的地解析为同一文件 |
| `AgentUnavailableError` | environment | `agent.handshake`、`agent.native`、`agent.cache`、`agent.home-writable`、`functional.exec`、`functional.native` | 执行层的复活预算耗尽；具名状态会说明 |

agent 的结构化 FS 原因（`notfound`、`notdir`、`perm`、`loop`、`stale`、
`io`）在 `lib/fsio-agent.js` 映射到上表各码；线上方言本身见
[AGENT-PROTOCOL-V7.md](AGENT-PROTOCOL-V7.md)。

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
