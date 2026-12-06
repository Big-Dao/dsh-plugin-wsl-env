# 需求登记表与追溯矩阵

本文是维护者治理文档，随包发布（在 `files` 清单里，因为 ARCHITECTURE 与
ROADMAP-1.0 的追溯链接指向它）。它把分散在 README 与
docs/ 各篇里的行为承诺登记成带编号的需求条目，并给每条配上验证途径。它不是
第二份「当前状态陈述」——每条需求的权威正文仍在所指向的文档里，本文只回答
三个问题：**有哪些需求、在哪里规定、靠什么验证**。

**基线**：本文核对于 `main` 2026-10-19（基线 0.12.0）；0.22.0（2026-11-08）
复核了 doctor 与更新检查线（新增 R26–R28，R20 的测试文件数随发版刷新）；
R29 的基线为 0.25.0（2026-11-11），R30 的基线为 0.26.0（2026-11-12）。R32 的基线为 0.31.0（2026-12-01）。
R33 的基线为 0.33.0（2026-12-06）；同版复核了 `R12`、`OI-4` 与 `OI-5` 的结项状态。
`0.34.0` 预发版复核了 `R2`、`R5`、`R13`、`R14`、`R16`、`R20` 的现行实现，并增补 `R34`–`R36`。
其余条目仍以上次全表核验为准。每次发版，或 CI 配置、
覆盖率阈值等可核验项变更后，本表须重新核验；一切以仓库现状为准。

维护规则与 [PARITY.md](PARITY.md) 的纪律一致：需求变更与登记表改动进同一笔
变更；新增行为承诺先入表再实现；「验证」列与测试同改。登记表的唯一判定
来源是文档与代码的现状，不是意图。「验证」列引用的测试由
`pnpm run lint:requirements`（`scripts/check-requirements.mjs`，已入
`pnpm test` 门禁链）机械校验：被引测试必须存在且列入 `test:unit` 与
`test:coverage` 两个脚本；ID 不得重复；未引用测试的行为/过程性条目会在
输出中点名保留可见。

## 判尺

一条需求登记为「完备」，需同时具备六个维度，逐条在「依据」列标注：

1. **行为定义**：触发条件 → 行为 → 结果；
2. **异常与拒绝语义**：失败路径、错误码、什么能解除、什么不能；
3. **边界与非目标**：明示不做什么、已知极限写在哪里；
4. **可验证性**：单测 / 真机探针 / parity 方法；
5. **配置面**：默认值与覆盖方式；
6. **环境约束**：支持矩阵与版本钉。

## 登记表

| ID | 需求（一句话） | 权威规格 | 依据 | 验证 | 残差 |
|---|---|---|---|---|---|
| R1 | 命令在发行版内执行：`wsl.exe -d <distro> --cd <linux dir> --exec <login shell> -lc <cmd>`，登录 shell 不硬编码 | README「Using it」；ARCHITECTURE「The four service providers」「Failure mode」 | ①②④⑤⑥：命令形态与 `-lc` 语义成文；`WSL_E_*`（stdout/UTF-16/exit 255）与 cwd 回退 exit-0 两类陷阱显式转报错；agent/one-shot 双路径定义 | `shell.test.mjs`、`wsl.test.mjs`、`agent-exec.test.mjs`；probe:sandbox-shell；probe:agent 三条 on/off 对比腿 | — |
| R2 | 文件工具读写真实发行版文件：单一 agent 基座（ext4），share 基座不复存在；Desktop `*.asar` 内置 skill 仅只读委托宿主 `LocalFileSystem` | ARCHITECTURE「The filesystem substrate」；LIMITATIONS 首节与「内置 skill」节 | ①②③⑤：读/写/身份在 ext4、原生符号链接与 mode 位；`createIfAbsent` no-replace 关闭 TOCTOU、版本随写 op 下发并在 rename 前复核（`FS_STALE_VERSION`）；`writeBytes` 精确字节写经同一守卫与原子发布（无解码、无 diff basis，NUL 安全）；`isHostAsarPath` 仅允许只读操作委托宿主 `LocalFileSystem`（写删改对 `.asar` fail-closed）；新文件 0600、agent 失联 fail-closed 均为明文；0600 与反斜杠文件名为已声明极限 | `fs-substrate.test.mjs`、`fsio-agent.test.mjs`、`agent-fs-script.test.mjs`、`paths.test.mjs`、`provider.test.mjs`（守卫链）、`fs.boot.test.mjs`；probe:substrate 8/8 | 目录 fsync 尽力执行（拒绝目录 fsync 的文件系统静默降级至对端承诺，见 LIMITATIONS） |
| R3 | 会话级环境绑定：distro 目录自动绑 `wsl` preset，Windows 目录保持原生 | ARCHITECTURE「How the pieces are mounted」；README「Architecture」 | ①②④：触发条件与 isolate realms 机制成文；registry/agent-loop 两棵树不相交的设计约束可复核 | `preset-choice.test.mjs`、`auto-preset.test.mjs`；doctor `session.preset-seam` | 猴补上游 `agents.createSession` 的接缝风险已转 promotion-map 跟踪；doctor 暴露其 active/inactive（非本仓可独立修） |
| R4 | GUI 终端按会话路由：WSL 目录会话得发行版 shell，Windows 目录会话得 PowerShell（`hostSessions`） | ARCHITECTURE「Why the terminal provider is app-level」；LIMITATIONS 终端诸条 | ①②③⑤：路由判定、无目录启动落发行版、idle/busy/unknown 三态回收（`unknown` 必须暂停回收）逐项规定；tab 标题极限给出根因、上游提案与用户缓解 | `terminal.test.mjs`（terminalRoute 判定）、`terminal-activity.test.mjs`；probe:terminal | tab 标题读 `WSL`（UPSTREAM-TERMINAL-TITLE）；host 终端 unknown 不回收——均为已声明边界 |
| R5 | 目录选择器分层为 Windows 路径与 WSL 发行版两支，默认过滤 Docker Desktop 内部辅助发行版并列出用户发行版及其层级 | README「Install」；CONFIGURATION `directory-picker-wsl` 行 | ①②③⑤：根级列表、`includeHostHome`/`maxEntries`/`preferredDistro`、基于 `partitionWslDistros` 的内部辅助发行版过滤（仅当无用户发行版时回退）、常驻 out 时 one-shot 回退；换行符文件名极限的边界论证闭合（`/` 不可能出现在名字里） | `listing.test.mjs`（`maxEntries` 封顶、行解析）、`provider-takeover.test.mjs`（`preferredDistro` 领位、`includeHostHome: false`、内部发行版过滤与回退）、`wsl.test.mjs`（`partitionWslDistros`）；probe:picker | — |
| R6 | 端口可见性：`DSH_WSL_PORTS` 按节奏经常驻 agent 刷新 | README「Using it」；CONFIGURATION「`wsl-shell-env`」表 | ①⑤：机制（`/proc/net/tcp{,6}` 扫描）、`portsRefreshMs` 默认 10s、不阻止常驻 agent 空闲回收及与 WSL2 localhost 转发的关系（平台行为）成文 | `ports.test.mjs`（解析层与 `touchIdle: false`）、`agent.test.mjs`（空闲不延寿）、`shell-env.test.mjs`（闲置暂停与唤醒） | 常驻 agent 空闲回收后后台轮询暂停，下次前台活动或 shell 调用时恢复（见 LIMITATIONS） |
| R7 | 模型可见的发行版事实与 WSLENV 政策：受管 `DSH_*` 前缀准入，`PATH` 刻意不转发 | README「Using it」「Recipes」 | ①②③：两个 Windows 路径变量带 `/p` 翻译、`PATH` 不转发的理由成文；传输环境钉死 essentials+`DSH_*`+过滤后 WSLENV；shell 解析失败则省略事实而非报假值（宁可缺报不误报） | `terminal.test.mjs`（`/p` 翻译）、`agent.test.mjs`（传输环境 WSLENV 钉死为受管项）、`provider.test.mjs`（探针失败重试、不钉占位符）、`shell-env.test.mjs`（假 `wsl.exe` 下挂载/清扫/resolve 双路径与 doctorFact/windowsToPosix） | 已闭合（原残差：`lib/shell-env.js` 无单测、覆盖率报告不含该模块）：`test:coverage` 实测该模块 行 97.7%/分支 83.6%/函数 92.9%，逐模块地板（85/70/60）达标，`coverage-allowlist` 豁免已撤；未覆盖项仅为需在驻 agent 的端口扫描成功臂（探针层） |
| R8 | 权限三档（read-only / workspace-write / danger-full-access）与提权提议流 | README「Sandbox」表；ARCHITECTURE「Error codes」 | ①②：三档行为逐档成表；模型可见两行前缀逐字给出；`FS_SANDBOX_DENIED` 可提权而 `FS_OUTSIDE_DISTRO` 不可，且区分理由明文（宽权限开不出另一个发行版） | `fs-decisions.test.mjs`、`provider.test.mjs`、`fsio-agent.test.mjs`（分类） | — |
| R9 | bubblewrap 沙箱：与 Linux runner 同参数、fail-closed、`enforcement: partial` 诚实上报 | ARCHITECTURE「Sandbox」全节；SECURITY「Sandbox enforcement is `partial` by design」 | ①②③⑤⑥：选型依据（ACL 令牌触不到 WSL）、探针失败不缓存、interop 洞 + `maskWindowsDrive` 收窄及其自身极限（binfmt 按内容分发）、完全关闭唯一路径（`wsl.conf`）、`sandbox: false` 退出——行为到边界到逃生门完整成链 | `sandbox.test.mjs`、`probe-cache.test.mjs`；probe:sandbox、probe:sandbox-off | interop 使 enforcement 恒为 partial——已声明的设计边界 |
| R10 | 文件搜索跑发行版自身的 rg，绝不跨 9p share | PARITY「Contract audit」第 2 条；LIMITATIONS「glob 和 grep」条 | ①②③：拦截点与参数逐字转发成文；缺 rg 浮出 exit 127 附 bootstrap 指引（常驻 agent 的 spawn 失败与一次性回退的 `execvpe` 失败都翻译为该形状）；工作目录缺失用 rg 的错误码 2，不复用「无匹配」的 1；grep 回退被拒绝且理由明文（不读 `.gitignore`，非 rg 替身） | `search-route.test.mjs`、`search-exec.test.mjs` | — |
| R11 | watch()：inotify 优先（无界目录），轮询回退；粗粒度失效 | PARITY「Contract audit」第 1 条；LIMITATIONS watch 两条 | ①②③：契约向上追溯到宿主接缝（`changed()` 无载荷 → 粗粒度失效即可）；inotify 递归且 0.5s 合并、文件/限深/无 inotify-tools 回退轮询；更旧 mtime 盲区只属轮询路径、`watchMaxDepth` 旋钮、目标消失响亮报错成文 | `watcher.test.mjs`；probe:watch（无 inotify 时 7/7；装 inotify-tools 后盲区检查改为期望事件） | 轮询回退的 mtime 盲区已声明；inotify 路径依赖发行版的 inotify-tools |
| R12 | share 基座退役：携带 `substrate: "share"` 的 profile 在 boot 被拒并附迁移 | README/CONFIGURATION/LIMITATIONS 三处一致 | ①②⑤：旧值处置与用户所见成文，迁移指引内嵌 | `fs-decisions.test.mjs`（拒绝消息与迁移指引文案）、`fs.boot.test.mjs`（Loader boot 期拒绝） | — |
| R13 | 会话级 systemd scope：命令共享后台进程/真实 `/tmp`/`ps`，scope 随会话结束停止；默认 `sessionSandbox: "auto"` 在缺失 systemd/linger 时平滑回退按命令隔离并给非阻断提示 | ADR 0001；README/CONFIGURATION/LIMITATIONS 的 `sessionSandbox` 条 | ①②③⑤：scope 生命周期（agent 为主进程、refcount、dispose stop）、默认 `sessionSandbox: "auto"` 优雅回退、`false` 退出与 `true` 严格拒绝、systemd/linger/systemd-run 四项预检与缓存策略成文；`/tmp` 与后台进程的保真边界限定在 runtime 开时 | `session-scope.test.mjs`、`session-runtime.test.mjs`、`preflight.test.mjs`、`provider.test.mjs`；真机会话验证（active scope、跨命令后台/`/tmp`、会话结束 0 units） | 硬崩溃可能留下 stale scope（启动清扫未随发，入 LIMITATIONS）；受限写入已共享 runtime，读仍走无约束共享 agent，根级 fs-routing 不持有 session runtime |
| R14 | bootstrap：bwrap/ripgrep 等的就地体检与安装（覆盖 `apt-get`/`dnf`/`pacman`/`zypper`/`apk` 五大包管理器家族） | README「Install」「Troubleshooting」；CONFIGURATION | ①②⑤：`--install` 与只读体检两式、五家族检测与包命令、体检对象、错误消息补救指引成文 | 0.7.4 起脚本随包（`files` 收录，补救指引在 npm 安装下可用） | 脚本本身无 CI 腿（真机排错路径覆盖） |
| R15 | 错误码方言：每个 `FS_*` 码给出抛出者、含义、解除条件；`wsl.exe` 自身失败显式收编 | ARCHITECTURE「Error codes」表 | ①②：逐码三列成表；两类历史隐形失败（UTF-16 stdout、cwd 回退 exit 0）收编；`FS_OUTSIDE_DISTRO` 独立成码的理由明文 | `fs-decisions.test.mjs`、`fsio-agent.test.mjs`、`fs-substrate.test.mjs`、`provider.test.mjs`（断言码与消息） | — |
| R16 | 对端 parity 合同：fsio 文本机制逐字节复刻钉死的对端版本，闭合 `@deepseek-ai/dsh-fs-local@0.2.3-alpha.3` 行为差异 | PEER-PARITY 全文 | ①④⑥：钉版、验证方法（npm pack 逐函数比对）、验证日期、已闭合差异（`EACCES`/`EPERM`→`FS_PERMISSION_DENIED`、`readForEdit` 全量扫描 NUL 与 `edit` 方言、缺失文件 `editText`→`FS_STALE_VERSION`）、刻意分歧逐条声明、bump 钉版即重跑的维护规则 | `fsio-agent.test.mjs`、`fs-substrate.test.mjs`、`fsio-text.test.mjs`；对端比对为手动方法 | 钉版升级后需重跑比对（维护规则） |
| R17 | 常驻 agent 协议：帧写出后的 ACK 握手超时与 ACK 计时执行看门狗、只读帧才重放、逐流输出上限、sha256 部署校验、租约存活、进程组两段杀 | CHANGELOG 0.3.0/0.6.0/0.7.3；PARITY Phase 1/Phase 3 | ①②④：每条健壮性属性有规格出处与实证记录；「EXEC/变异 FS 帧禁止盲重发」是写明的不变量 | `agent-protocol.test.mjs`（HELLO 版本+摘要）、`agent.test.mjs`、`agent-exec.test.mjs`（truncated 旗标）、`agent-fs-script.test.mjs`；probe:agent、probe:exec | — |
| R18 | 配置面：每键默认值成文；层组合语义（整行替换、不深合并、后层胜） | CONFIGURATION；`cordis.patch.yml` 头注 | ⑤：随发键成表、未列表键点名；覆盖方式的正确心智模型（整行替换）成文 | `composition.test.mjs`（层组合）；`style.mjs`（`files` 契约） | — |
| R19 | 非目标集：不做什么与为什么 | LIMITATIONS 开篇原则；PARITY「Not applicable」 | ③：已知极限入册；不适用项「记下来免得像遗漏」 | —（文档性） | — |
| R20 | 验证策略：三层（fake → 真脚本过真线 → 真机探针）+ CI 矩阵 + 覆盖率阈值 | ARCHITECTURE「Test layers」；README「Development」 | ④：CI 在 Node 22/24 × Linux/Windows 上跑 `pnpm test`，`pnpm run test:coverage` 只在 Node 24 上跑（门槛旗标需 Node 22.8）；Node 20 有意排除（`engines` 下限）；覆盖率阈值 85/84/70（行/分支/函数），测量集合覆盖 `test/` 下全部 82 个单测文件（与 `test:unit` 一致，由 `test/style.mjs` 双向守门），且 `lib/*.js` 必须逐个实测或带理由豁免 | `pnpm test`、`pnpm run test:coverage`；CI（ci.yml） | 真机验证依赖 Windows 和可用的 WSL 发行版；非功能无量化目标（OI-1） |
| R21 | 安全过程：范围内外、响应时限、partial 属设计边界、凭据政策 | SECURITY 全文 | ②③⑥：范围、3/10/30 个工作日时限（标注「目标非合同」）、partial 定性、凭据零容忍成文 | —（过程性） | — |
| R22 | 支持矩阵：Windows 10/11 + WSL2 + Node `^22.19.0 \|\| >=24.0.0` + peer 版本范围 | SUPPORT 全文 | ⑥：支持与不受支持清单、peer 范围及精确开发依赖成文；Node 20 在范围外（理由见 SUPPORT，`engines` 为准） | `peerDependencies`、`devDependencies` 与 `engines`（`package.json`）；CI 矩阵（ci.yml） | 新 peer 版本仍需验证 |
| R23 | 根平面 `ctx.fs` 按坐标路由：发行版 UNC 由发行版内 agent 服务（inotify 或轮询 watch），盘符路径留在宿主；接替随发的 `fs-sandbox` 行 | README「Architecture」；ARCHITECTURE「The root-plane filesystem takeover」；CONFIGURATION `fs-routing` 行；root-fs-routing.md（设计） | ①②③⑤：路由判定与接替理由（写围栏在根平面无消费者）成文；`distro` 的 `auto`/`default`/pin 三态、每个 UNC 目标由自身 distro 服务、pin 下拒外来路径，以及 `distroCwd`/`restrictToDistro`/`sandbox`/`maskWindowsDrive`/`watchMaxDepth` 逐键成表，且自成一行、不与会话级行联动；`sandbox` 失败关闭成文 | `fs-routing.test.mjs`（纯谓词与路径助手）、`provider.test.mjs`（per-distro substrate/worldPath） | 类本体无单测（需 DSH peers 与实机）；由组合测试与真机探针覆盖 |
| R24 | GUI 文件树与预览在发行版内服务：沿用随包 `workspace-files` 行（server/client 成对），经根级 `fs-routing` 读写 distro UNC；盘符 scope 交宿主 | README「Architecture」；ARCHITECTURE「The root-plane filesystem takeover」；CONFIGURATION `workspace-files` 行 | ①②③⑤：沿用官方 server/client，浏览器 `file` provider 不丢，预览可用；路由与宿主/发行版 scope 成文；容量键由官方行承载、可覆盖；较直连多 4–6 次往返及其取舍在 LIMITATIONS 成文 | `fs-routing.test.mjs`、组合测试（`workspace-files` 保持启用、接管行不存在） | — |
| R25 | 安装/卸载/升级流：四步安装、幂等陷阱及补救、ES 模块重启须知 | README「Install」「Troubleshooting」 | ①③：每步预期输出、`add` 幂等性陷阱的补救（先 remove 再 add）、pnpm UNC 链接极限成文 | 人工步骤，无自动化（依赖真实 Windows 桌面应用 + WSL；打包链路由 `e2e:install` 覆盖） | 无自动化守护 |
| R26 | 诊断三入口同一份逐项报告：独立 CLI、`/wsl-doctor` UI 命令（宿主侧、不进模型历史）、`wsl_doctor` 模型工具（进程内合并常驻状态）；报告按 distro 分组逐项带显式状态标记与失败修复；`--quick`/`--sections`（工具侧 `depth`/`section`）收窄范围且未运行项显式列为跳过 | DIAGNOSTICS「The surfaces」；README「Install」；CONFIGURATION「Diagnose configuration and refusals」 | ①②④：三入口的分工与边界成文；范围化报告携带 `scope`、`--fix` 要求完整运行成文；逐项化与跳过行的形态由 parity 测试钉住 | `wsl-doctor-tool.test.mjs`（digest/渲染/CHECK_CATALOG parity）、`wsl-doctor-command.test.mjs`（语法/handler/子进程面）、`doctor.test.mjs`（CLI 采集） | 真机多 distro 报告依赖实机；报告形态的宿主渲染（命令面 UI）无单测 |
| R27 | doctor CLI 独立性：不加载 peer 依赖与宿主服务，插件运行时本身损坏时仍可诊断；固定骨架本地化（Windows 区域设置检测，`--locale`/`DSH_WSL_DOCTOR_LOCALE` 覆盖），逐项事实保持英文，`--json` 语言无关 | DIAGNOSTICS「The surfaces」；CONFIGURATION「Message language」；LIMITATIONS「消息本地化」条 | ①②④：peer-free 内联与防漂移对拍成文；catalog 键 parity 与占位符行为有测试 | `doctor.test.mjs`（inlining parity、locale catalog、检测与覆盖） | 语言检测需 Windows registry（非 Windows 上回退英文，`run` 不抛错） |
| R28 | 每日更新检查经宿主插件管理器委托，不自取；事实进 `DSH_WSL_PLUGIN_UPDATE`；`wsl-update-check.enabled: false` 可关闭；面板的「插件版本」卡片显示已安装/运行中版本、升级提醒与显式一键升级（`wsl-plugin-update`：GET 只读检查，POST 才调用 `updateBundle`） | README「Install」；QUICKSTART「Install」；CONFIGURATION `wsl-update-check` / `wsl-plugin-update` 行 | ①②⑤：委托路径、TTL、关闭开关、检查只读与点击安装的边界成文 | `update-check.test.mjs`、`plugin-update.test.mjs` | doctor 不再自行查询 registry：更新提示只走这条委托路径；一键升级依赖宿主 `updateBundle`，旧宿主/链接安装按 LIMITATIONS 手动升级 |
| R29 | `workspace-write` 的额外可写目录：`writableRoots`（两行同列表）与共享 `additionalWritableRoots` 解析为同一组 Linux 根，经一次物理目录检查后绑定进命令、受限写入 resident 与 session runtime；已被工作区/临时区覆盖或嵌套的条目不绑定 | CONFIGURATION「工具链缓存与额外可写目录」；ARCHITECTURE「Sandbox」；LIMITATIONS「workspace-write 默认不授予…」 | ①②③⑤⑥：`~` 展开、UNC/Linux 拼写、跨发行版/盘符拒绝、together-grant、cached key、安全代价与 `partial` 成文 | `writable-roots.test.mjs`、`agent.test.mjs`（bwrap argv）、`provider.test.mjs`（围栏与命令两条路径）、`session-runtime.test.mjs`（key 与前缀）；probe:sandbox 的授权根腿；`doctor.test.mjs`（`sandbox.grants`）；`test/probe/cache-write.sh`（真机，per-command 与 session runtime） | 真机端到端 `pnpm install` 尚未纳入探针套件；`additionalWritableRoots` 的宿主会话语义仍由上游策略决定 |
| R30 | 发行版工作区落在非 WSL 环境时可见：会话内常驻警示（空白会话可一键切换、已开始则修正 `windowsWorkspaces`）、页头 **WSL工作区正以Windows模式打开** 标记、面板列出 Windows 访问目录，且 `auto-preset` 以日志与模型运行时上下文说明 PowerShell/9p 环境 | README「Using it」；QUICKSTART「Open a WSL workspace」；CONFIGURATION `auto-preset` 行；UPSTREAM-SESSION-NOTICE.md | ①②③⑤：判定口径（UNC 工作区 + 投影 preset 与 `auto-preset.preset` 不同）、两种成因与各自动作、投影缺失时不猜测、子代理不重复播报成文 | `auto-preset.test.mjs`（宿主侧告警与子代理/锁定/预设缺失分支）、`preset-choice.test.mjs`（访问目录判定）、`client.test.mjs`（加载器级警示状态机：显示/隐藏、切换/收起/忘记动作、badge 同步、面板目录列表）；`test/browser/` 下的 Chromium 套件覆盖布局、可见性、点击与 badge 时序 | Desktop 外壳的真实装配仍靠真机探针；通用 notice 接缝仍缺（UPSTREAM-SESSION-NOTICE） |
| R31 | 受限 profile 的 socket 面隔离：`socketIsolation`（`wsl-shell`/`wsl-fs`/`fs-routing`）的 `off`/`session-bus`/`strict`；`session-bus` 遮蔽 `$XDG_RUNTIME_DIR/bus` 与 `$XDG_RUNTIME_DIR/systemd/private`，`strict` 追加 `/run/dbus/system_bus_socket`、可达的容器 socket 与 `/run/WSL`（interop 传输，复制进工作区的 PE 在 host bridge 处失败）；默认 `off`，`enforcement` 仍为 `partial`；doctor `sandbox.isolation` 报告档位与探测面，`preset --socket-isolation`/`--strict` 写入嵌套行 | CONFIGURATION「Socket isolation」；SECURITY「Sandbox enforcement is partial」；LIMITATIONS「挂载 profile 不管辖进程权限」 | ①③⑤：默认不破坏、两档遮蔽面、三行一致、`strict` 代价与残余（同用户 `/proc`、interop）成文 | `socket-isolation.test.mjs`、`sandbox.test.mjs`、`session-runtime.test.mjs`、`provider.test.mjs`、`agent.test.mjs`（confined key）、`doctor.test.mjs`（`sandbox.isolation`）、`profile-preset.test.mjs`；`probe:sandbox` 的 socket 腿与 strict interop 腿 | 不关闭同用户 `/proc` / interop；顶层 `fs-routing` 行需手工同步，`fs`/`routing` 的 fsio agent 不执行模型命令 |
| R32 | 根 `ctx.sandbox` 按工作区坐标分世界：宿主根原样委托随包 `LocalSandboxProvider`（平台链、windows-acl 授权、ACL 诊断 skill 不变）；发行版 UNC 根返回发行版侧 `bwrap` profile（`partial`、同一拒绝方言与 runner 失败规则），由根 `subprocess` 行经驻留 agent 执行，agent 不在时一次性 `wsl.exe --exec`；git 程序归一化为 distro 的 `git`、绝对 Linux 程序保留、仅宿主程序以 `SANDBOX_UNAVAILABLE` 拒绝；spawn 的 `GIT_*` 路径值译为 distro 拼写，git 快照 scratch 以 `--bind` 插入，`pipe`/`inherit` stdio 走一次性路径 | ARCHITECTURE「Sandbox」；CONFIGURATION `sandbox-wsl` 行；LIMITATIONS「根 `ctx.sandbox` 的发行版支路」；UPSTREAM-SANDBOX-WORLD.md | ①②③⑤：分世界判定、程序归一化与拒绝、路由与回退、scratch 授予边界、`partial` 与延迟代价成文 | `sandbox-provider.test.mjs`、`sandbox-route.test.mjs`、`sandbox-exec.test.mjs`、`composition.test.mjs`、`bundle-mount.test.mjs`、`takeover-report.test.mjs` | 终端控制器的 agent 终端仍送宿主 shell 并被拒绝；`pipe`/`inherit` 调用方多付一次性启动；真机面板行为未覆盖 |
| R33 | 受限会话的读取遮蔽：`denyReads`（`wsl-shell`/`wsl-fs`/`subprocess-wsl` 三行各写一份名单，默认 `[]`，彼此没有联动）——名单内的目录对受限命令是空的只读 tmpfs、文件盖 `/dev/null`，遮蔽位于可写绑定之后并进入会话运行时与受限写入常驻的 key；文件工具的八个读取入口与变更入口（`workspace-write` 下）按物理路径拒绝名单内的目标（`FS_READ_DENIED`，文案两种），`listDir` 不列出名单内的子项；搜索工具对落在名单内的目标以 rg 的错误码 2 拒绝，目标写法不规范（含工作目录经由符号链接到达时的绝对写法）或不安全的 rg 参数时同样拒绝，否则追加锚定的排除参数；探测失败或返回不完整即失败关闭（`SANDBOX_UNAVAILABLE`；文件工具为 `FS_IO_ERROR`；搜索被拒绝），条目非法或工作区/`writableRoots` 落在名单路径之内即 `SANDBOX_INVALID_ROOT`；物理路径落在大小写不敏感文件系统上的条目、或发行版里核对不了的条目同样被拒（整份名单失败关闭，名单因此依赖发行版里的 `stat` 与 `tr`）；命令面以 `wsl-shell` 行的 `interopVisibility: masked`（或 `disabled`）加 `socketIsolation: strict` 为前提，缺时该行启动 warn 但照常运行（已由 `doctor` 的 `sandbox.deny-reads` 与 `profile-preset --deny-reads` 校验并提示）；被跳过的条目进应用日志；`sandbox: false`、`danger-full-access` 与根平面不受影响，`enforcement` 仍为 `partial` | CONFIGURATION「Hidden paths (denyReads)」；ARCHITECTURE「错误码」；LIMITATIONS「沙箱」；SECURITY「沙箱隔离按设计为 partial」；DIAGNOSTICS 的错误码地图 | ①③⑤⑥：默认不破坏（空名单零开销）、三行一致、失败关闭、按物理路径比对成文；命令面的前提、大小写不敏感挂载上的条目被拒、对发行版内 `stat`/`tr` 的依赖成文 | `deny-reads.test.mjs`、`sandbox.test.mjs`、`session-runtime.test.mjs`、`agent.test.mjs`、`provider.test.mjs`、`fs-decisions.test.mjs`、`search-route.test.mjs`、`search-deny.test.mjs`、`search-exec.test.mjs`、`search-wiring.test.mjs`、`doctor.test.mjs`（`sandbox.deny-reads`）、`profile-preset.test.mjs`（`--deny-reads`）；`probe:sandbox` 的 6 条 denyReads 腿 | 不处理环境变量里的令牌；根平面（GUI 文件树、目录选择器、终端、`fs-routing`、根 `sandbox-wsl`）不隐藏；命令面没有提示文字；读、改、搜索三个面的两步判定窗口本版不封堵；路径比对认不出硬链接与 bind mount 别名；会话 runtime 不建 PID 命名空间（`/proc`），更老的 WSL 内核未验证；读文件工具的检查跟部署默认模式；被跳过的条目只进 debug 日志；搜索工具只能搜工作目录之内且不看权限模式 |
| R34 | 上游 `ctx.environments` 受限 WSL 传输：`environment-wsl` 与 `environment-wsl-config` 按需启用，复用 `@deepseek-ai/dsh-environment/daemon.js` 并落盘内容寻址二进制缓存与 sha256 校验，强制校验发行版 Node 版本（`^24.22.3 \|\| >=26.13.1`），施加发行版内 `bwrap` 围栏（fail-closed）与 `sessionSandbox: "auto"` scope 监督，`environment-watch` 上报 `environment.confined`，`doctor` `tools.node` 提前检查 Node 兼容性并提供最小示例片段 | API；CONFIGURATION；ARCHITECTURE；DIAGNOSTICS；[`examples/environment-wsl.cordis.patch.yml`](../examples/environment-wsl.cordis.patch.yml) | ①②⑤⑥：schema 与发现过滤规则、Node 版本门禁、cache sha256 校验、围栏 fail-closed 与 watch 报告状态均成文 | `environment-wsl.test.mjs`、`doctor-fix.test.mjs`、`doctor-pure.test.mjs`、`locales-examples.test.mjs` | 真机端到端依赖 profile 显式挂载 `@deepseek-ai/dsh-environment` 与发行版内核版本达标的 Node（`tools.node` 提前告警） |
| R35 | `networkIsolation`（`inherit` \| `none`，`wsl-shell` 与 `environment-wsl*` 通过 `bwrap --unshare-net` 隔离网络命名空间）、`readonlySubpaths`（可写区子路径只读覆盖）与 systemd scope 资源上限 `SessionLimits`（`memoryHigh`/`memoryMax`/`tasksMax`/`cpuQuota`） | CONFIGURATION `wsl-shell` 表；SECURITY；ARCHITECTURE | ①③⑤：参数校验、常驻/会话/一次性三条执行路径一致传入、`danger-full-access` 与 `sandbox: false` 惰性边界及 `enforcement: partial` 诚实上报均成文 | `sandbox.test.mjs`、`session-scope.test.mjs`、`session-runtime.test.mjs`、`provider.test.mjs`、`profile-preset.test.mjs`、`environment-wsl.test.mjs`；`probe:sandbox` 的 `--unshare-net` 与 `readonlySubpaths` 腿 | `networkIsolation: "none"` 不阻断 Windows interop，宿主侧访问能力不变；`SessionLimits` 依赖 systemd cgroup v2 控制器 |
| R36 | 首次上手体验、受控一键修复与双语通俗文案：全表面一致隐藏 Docker Desktop 内部辅助发行版（显式指定仍可选）、面板提供三步引导、空发行版安装提示、待修命令一键复制、行内二次确认的 **安装 bubblewrap**（`POST ?action=install`）与 **修复系统设置**（`POST ?action=system`，含 `doctor --fix` 可逆 `fix.linger`）、全局命令 `dsh-wsl-preset` 与通俗易懂的 CLI/面板检查文案 | README「Install」；QUICKSTART；DIAGNOSTICS；CONFIGURATION | ①②④⑤：各修复动作的二次确认边界（非隐式改系统/安装）、`repairable` / `installable` / `systemRepairable` 路由字段分离、内部发行版过滤与回退规则及中英文严格对齐成文 | `wsl.test.mjs`、`status.test.mjs`、`doctor-fix.test.mjs`、`doctor-pure.test.mjs`、`profile-preset.test.mjs`、`packaging.test.mjs`、`client.test.mjs`；`test/browser/` Chromium E2E 套件 | `install` / `system` 与 `fix.linger` 的真机安装包与 systemd 效果依赖真实 WSL 与 root 权限 |

登记覆盖面：上表登记 README 与 docs/ 中对外成文的行为承诺（含随发的服务面）。
**有意未接线**的模块不设条目——`lib/file-reference-wsl.js`（`@` 补全的发行版侧
遍历）按 ARCHITECTURE 的说明 built but deliberately unwired，没有对外承诺可登记；
其单测仍留在 `test:unit` 与 `test:coverage` 清单内。

## 开放事项

登记时发现的、尚未构成需求条目的缺口。编号 OI-*，解决后在本表记归属。

| # | 事项 | 性质 | 出处 |
|---|---|---|---|
| OI-1 | 非功能无量化目标：冷启动上界、常驻 agent 内存上界、watch 通知延迟上界均无规定 | 决策待定（开发工具语境可辩护，企业语境缺口） | 本表 R20 残差 |
| OI-3 | 默认翻转（substrate、协议 v3→v4）无灰度、无遥测；迁移安全押在 boot 拒绝与响亮错误上 | OSS 取舍，企业语境缺口 | CHANGELOG 0.3.0 / 0.7.3 |

OI-4 已解决：`src/ports.ts` 为端口扫描传入 `touchIdle: false`，`src/agent.ts` 增加 `reconcileIdleTimer()` 与 `retiredIdle`，`src/shell-env.ts` 在常驻 agent 因闲置退出后暂停后台轮询并于下次 `resolve()` 恢复。
OI-5 已解决：`agent/native/crate/src/main.rs`（`sync_dir` + 跨文件系统 `move` 的 `sync_all`）与 `agent/wsl-agent.sh`（`write`/`move`/`delete` 后的 `sync -d`）已对齐，两个随发 musl 二进制已重编。
OI-7 已解决（2026-10-19）：`test/fs-routing.test.mjs` 已进入 `test:unit` 与
`test:coverage` 两个清单；新增的 `test/distro-route.test.mjs` 也同步加入。

OI-1 至 OI-3 属流程决策而非文档补课；OI-4 与 OI-5 工程项均已解决。
OI-6（工作区未提交三件套）已随 `6e6128a`（0.8.0）解决，自本表移除。
