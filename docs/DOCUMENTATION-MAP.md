# 仓库文档地图

本文面向仓库维护者，梳理文档的用途、依赖关系和时效；不随 npm 包发布。
配置和行为以当前代码、`cordis.patch.yml` 与 `package.json` 为准；带日期的
实测、提案和历史记录只证明当时的情况，不应覆盖现行行为说明。

## 事实权威表

一类事实只归一个文件所有；其余文档只链接或摘要，不得与之矛盾。
双语成对时先写中文、再对齐英文（规则见下节）；`lint:docs` 守下表中标明的机械项。

| 事实类 | 权威 |
|---|---|
| 配置项语义、默认值、合法值 | [CONFIGURATION.zh.md](CONFIGURATION.zh.md)；随包值看 [`cordis.patch.yml`](../cordis.patch.yml) |
| doctor 的 CLI 表面（flags、sections、env） | [DIAGNOSTICS.zh.md](DIAGNOSTICS.zh.md) 的概要行；flags 与 `scripts/doctor.mjs --help` 逐字对齐（`lint:docs` 守门），实现拆分为 `scripts/doctor/*.mjs`（`scripts/doctor.mjs` 为入口与转发层），sections/env 目前靠人工核对 |
| doctor 检查项清单 | [DIAGNOSTICS.zh.md](DIAGNOSTICS.zh.md)；README、CONFIGURATION、ARCHITECTURE 中的枚举是摘要，不得与之矛盾 |
| 前置条件与兼容矩阵 | [COMPATIBILITY.zh.md](COMPATIBILITY.zh.md) |
| 限制与不承诺 | [LIMITATIONS.zh.md](LIMITATIONS.zh.md) |
| 错误码 | [ARCHITECTURE.zh.md](ARCHITECTURE.zh.md#错误码) |
| API 表面 | [API.zh.md](API.zh.md)（英文页 [API](API.md)；事实来源仍是 `package.json` 的 `exports` 与 `lib/*.d.ts`） |
| 性能测量 | [PERFORMANCE.zh.md](PERFORMANCE.zh.md) |
| 配置迁移与发布门禁 | [MIGRATION.zh.md](MIGRATION.zh.md) |
| 安全与支持政策 | [SECURITY.zh.md](../SECURITY.zh.md)、[SUPPORT.zh.md](../SUPPORT.zh.md) |
| 需求追溯 | [REQUIREMENTS.zh.md](REQUIREMENTS.zh.md)（只引用权威说明与测试，不另立实现规范） |

## 用户入口与行为契约

- [中文 README](README.zh.md) 与 [README](../README.md) 对应；
  [快速开始](QUICKSTART.zh.md) 给出安装与首用步骤（英文页 [QUICKSTART](QUICKSTART.md)）。
- [配置](CONFIGURATION.zh.md) 解释配置项、默认值和覆盖方式（英文页
  [CONFIGURATION](CONFIGURATION.md)）；[限制](LIMITATIONS.zh.md) 记录未实现或
  不能保证的行为（英文页 [LIMITATIONS](LIMITATIONS.md)）。
  社区常用文档保持双语成对；修改先落中文，再对齐英文。新文档落地时先写中文，
  再同步英文页。范围：README、QUICKSTART、
  CONFIGURATION、LIMITATIONS、DIAGNOSTICS、COMPATIBILITY、PERFORMANCE、MIGRATION、
  API、ARCHITECTURE、CONTRIBUTING、SECURITY、SUPPORT、CODE_OF_CONDUCT、VALUE。
- [安全政策](../SECURITY.zh.md) 定义漏洞报告与沙箱威胁边界（英文页
  [SECURITY](../SECURITY.md)）。
- [架构](ARCHITECTURE.zh.md) 描述服务、路由、协议与验证分层（英文页
  [ARCHITECTURE](ARCHITECTURE.md)）；[根文件系统路由](root-fs-routing.md) 补充
  路径坐标和组合层设计，仍仅有英文。
- [兼容性](COMPATIBILITY.zh.md) 和 [性能](PERFORMANCE.zh.md) 保存带环境、日期的
  测量（英文页 [COMPATIBILITY](COMPATIBILITY.md)、[PERFORMANCE](PERFORMANCE.md)）；
  [迁移](MIGRATION.zh.md) 说明升级与配置兼容规则（英文页
  [MIGRATION](MIGRATION.md)）。
- [API 表面](API.zh.md) 按子路径列出包的导出（英文页 [API](API.md)）；权威是
  `package.json` 的 `exports` 与生成的 `lib/*.d.ts`，本文只是索引。
- [诊断](DIAGNOSTICS.zh.md) 给出 doctor 的 verdict 契约与错误码→检查项地图
  （英文页 [DIAGNOSTICS](DIAGNOSTICS.md)）；各码的权威含义在 ARCHITECTURE。
- [价值说明](VALUE.zh.md) 汇总用途与取舍（英文页 [VALUE](VALUE.md)）；
  [需求追溯](REQUIREMENTS.zh.md) 将行为承诺关联到权威说明和测试。需求表不是
  第二份实现规范。

## 开发、发布与支持

- [贡献指南](../CONTRIBUTING.zh.md) 说明环境、检查和探针（英文页
  [CONTRIBUTING](../CONTRIBUTING.md)）；[AGENTS.md](../AGENTS.md) 是本仓库的
  代理协作规则。
- [.github/workflows/cloud-wsl-gate.yml](../.github/workflows/cloud-wsl-gate.yml)
  记录托管 Windows Desktop + WSL 的端到端基线：upstream tag 构建的 unsigned
  Desktop、Ubuntu/第二 Ubuntu 实例、Node/systemd/bubblewrap、当前检出的插件、桌面
  bundled CLI、组合配置、Desktop/Web 就绪、工作区围栏与退出应用后的闭合
  probe suite。upstream pin 跟随插件 peer 下限（当前 `dsh-v0.2.3-alpha.3`），
  `test/cloud-wsl-gate.test.mjs` 断言 pin 与 `package.json` 下限同线。
  本机入口 `pnpm run probe:all-closed` 自动关闭普通 Harness
  进程并脱离运行完整套件；残留 probe 实例会 fail closed。
  完整套件有 19 项；只有全部 PASS 且没有 SKIP/NOT RUN 才算
  FULL PASS，证据包括 profile dump、Desktop 日志、完整结果和各 probe report；
  修复或 workflow 尚未产出该证据时不得描述托管 run 为套件已通过。
- [发布流程](RELEASING.md) 定义版本、tag、发布和核验步骤；
  [中文摘要](RELEASING.zh.md) 只覆盖三道门禁的要点，完整步骤以英文版为准；
  [变更日志](../CHANGELOG.md) 按版本记录变更，不反向改写历史条目。
- [企业级探针门禁设计](superpowers/specs/2026-11-21-enterprise-probe-gate-design.md)
  是源码、候选包与发布后三道门禁的规范设计；
  [实施计划](superpowers/plans/2026-11-21-enterprise-probe-gate.md) 是带日期的
  操作历史，不是规范行为。
- [支持政策](../SUPPORT.zh.md)、[行为准则](../CODE_OF_CONDUCT.zh.md)（英文页
  [SUPPORT](../SUPPORT.md)、[CODE_OF_CONDUCT](../CODE_OF_CONDUCT.md)）、
  [许可证](../LICENSE) 和 [PR 模板](../.github/PULL_REQUEST_TEMPLATE.md)
  分别约束支持、协作、授权和提交信息。
- [技术路线](ROADMAP.md) 跟踪原生 agent；[1.0 路线](ROADMAP-1.0.md)
  记录产品计划、验收及进度。计划中的历史基线不代表当前实现。
- [社区优化实施计划](superpowers/plans/2026-10-31-community-optimization.md)
  按阶段组织文档审查、首用验证、真机证据和社区反馈；产品进度仍以 1.0 路线为准。
- [2026-11-06 自治开发与测试规划](superpowers/plans/2026-11-06-autonomous-dev-test-plan.md)
  与 [企业级审查规划](superpowers/plans/2026-11-06-enterprise-grade-plan.md) 是当日两轮
  无人值守运行的执行计划；[首轮记录](superpowers/runs/2026-11-06-autonomous-run.md) 和
  [次轮记录](superpowers/runs/2026-11-06-enterprise-grade-run.md) 记实际结果。计划与
  运行记录都是带日期的历史，不改写产品现状；未逐篇列出的
  `docs/superpowers/` 计划、运行与探针记录同理。
- [2026-11-07 Doctor 闭环运行规划](superpowers/plans/2026-11-07-doctor-closed-loop.md)
  是 WSL-316（doctor 商业级达标）的执行计划；契约以
  [issue #35](https://github.com/Big-Dao/dsh-plugin-wsl-env/issues/35) 为准，
  [真机记录](superpowers/probe-runs/2026-11-07-doctor-real-machine.md) 记两轮实测。
- [2026-12-01 alpha.3 适配执行计划](superpowers/plans/2026-12-01-alpha3-adaptation.md)
  是 [alpha.3 增量简报](upstream/watch-2026-12-01-alpha.3.md) §7 核对产出的
  执行计划（已执行 W1–W12）：writeBytes、working_directory 移除、探针启发式、
  worktree 授权 parity、PEER-PARITY 重走等，真机闭合套件为最终门禁。
  其 G1 真机证据见
  [2026-12-01 G1 门禁记录](superpowers/probe-runs/2026-12-01-alpha3-adaptation-g1.md)
  （第四轮套件 FULL PASS + worktree 授权核验）。
- [`denyReads` 设计](superpowers/specs/2026-12-03-deny-reads-design.md) 是受限
  会话读取遮蔽的规范设计，已裁决（2026-12-03）；[实施计划](superpowers/plans/2026-12-03-deny-reads.md)
  是带日期的操作历史，实现状态以计划顶部的「执行状态」表为准。
- [插件诊断入口提案](upstream/proposal-plugin-diagnostics.md) 已**撤回**
  （discussion #12499 同日关闭）：内聚实现落在 `wsl_doctor` 工具与
  `DSH_WSL_DOCTOR` 事实，文件保留为带日期的记录。
- [Remote-WSL 对照](PARITY.md) 是阶段性契约审计；
  [peer 对拍](PEER-PARITY.md) 记录指定版本的字节和行为对照。

## 设计决定与上游材料

- ADR：[会话级沙箱](adr/0001-session-scoped-sandbox.md)、
  [原生 agent](adr/0002-native-agent.md)。ADR 解释决策时的背景；
  [原生 agent crate](../agent/native/crate/README.md) 描述随发的静态 musl 原生 agent 构建配方与套件。
  ADR 不是每个决定都写，触发条件满足其一才写：推翻既有决策；被否方案
  花过实际验证成本（spike、实测）；未来 agent 会话可能“好心改进”的刻意
  设计。命名与纯实现细节不写，理由留在 commit message。草稿可由会话内的
  agent 整理，但理由必须来自真实讨论过的内容，由人裁决后提交。
- 协议设计：[Agent protocol v7](AGENT-PROTOCOL-V7.md)（WSL-312 的 v7 增量；
  当前 `PROTOCOL_VERSION = 7`，最低接受 6）。
- [Remote SSH 设计与改名评估](REMOTE-SSH-DESIGN.zh.md)（英文页
  [REMOTE-SSH-DESIGN](REMOTE-SSH-DESIGN.md)）2026-11-30 部分裁决：**SSH
  not planned**（官方已在做，见其 §10），SSH 设计为存档预案；WSL 深度与
  改名评估仍开放。不是现行行为或发布承诺。
- [基于官方 environment provider 的 WSL 重构与上游收纳](ENVIRONMENT-WSL-REFACTOR.zh.md)
  （英文页 [ENVIRONMENT-WSL-REFACTOR](ENVIRONMENT-WSL-REFACTOR.md)）是
  SSH 裁决后的转向提案（2026-11-30，待裁决）：两层分离 + environment-wsl
  confined transport + 上游收纳滩头。不是现行行为或发布承诺。
- [下一步计划与方案](NEXT-STEPS-PLAN.zh.md)（英文页
  [NEXT-STEPS-PLAN](NEXT-STEPS-PLAN.md)）是上述调查的执行计划提案
  （2026-11-30）：P0 兼容/分层 → P1 滩头 spike/提案 → P2 硬化收纳。
  P0 与 P1.1 spike 已完成，P1.2 提案已发上游（#14626，PR 骨架暂缓）；
  P2 条件触发。不是现行行为或发布承诺。
- [P0.1 peer 核对：0.2.3-alpha.3 适配发现](PEER-ALPHA-0.2.3.zh.md)（英文页
  [PEER-ALPHA-0.2.3](PEER-ALPHA-0.2.3.md)）是 scratch 验证发现（2026-11-30）：
  完整 alpha 框架配方 + include 1.2 API 适配清单；2026-12-01 已应用并同步运行镜像。
- 上游接口记录：[文件引用](UPSTREAM-FILE-REFERENCE-SEAM.md)、
  [fsio 导出](UPSTREAM-FSIO-EXPORT.md)、[LSP](UPSTREAM-LSP-SEAM.md)、
  [Open in app](UPSTREAM-OPEN-IN-APP.md)、
  [桌面打开校验](UPSTREAM-DESKTOP-VERIFY.md)、
  [会话后台任务被杀](UPSTREAM-SESSION-BACKGROUND-KILL.md)、
  [会话通知](UPSTREAM-SESSION-NOTICE.md)、
  [启动耗时随会话历史增长](UPSTREAM-SESSION-STARTUP.md)、
  [提示适配](UPSTREAM-PROMPT-ADAPTERS.md)、
  [沙箱执行世界](UPSTREAM-SANDBOX-WORLD.md)、
  [同名服务热替换](UPSTREAM-SERVICE-SWAP.md)、
  [spawnSpec](UPSTREAM-SPAWN-SEAM.md)、[终端字体](UPSTREAM-TERMINAL-FONT.md)、
  [终端标题](UPSTREAM-TERMINAL-TITLE.md)。每篇的检查版本和状态应单独核对。
- 上游材料：[晋升地图](upstream/promotion-map.md)、
  [晋升包](upstream/promotion-pack.md)、[UNC 问题草稿](upstream/issue-unc-validation.md)、
  [远程工作区提案](upstream/proposal-remote-workspaces.md)、
  [沙箱执行世界提案](upstream/proposal-sandbox-world.md)、
  [environment-wsl 提案（已发 #14626）](upstream/proposal-environment-wsl.md)、
  [2026-12-01 alpha.3 增量简报](upstream/watch-2026-12-01-alpha.3.md)、
  [会话通知提案](upstream/proposal-session-notice.md)、
  [同名服务热替换提案](upstream/proposal-service-swap.md)、
  [WSL 工作区 RFC](upstream/rfc-wsl-workspaces.md)、
  [Open in app 排查记录](upstream-open-in-app-bug.md)。它们是调查或提交材料，
  不等同于上游已接受的接口或当前发布承诺。增量简报是带日期的上游事实
  核对记录，其"待核对"条目不代表插件侧适配已完成。

## 历史和辅助材料

- [2026-10-03 审查](archive/REVIEW-2026-10-03.md) 是有日期的历史审查，不是当前缺陷清单。
- [归档索引](archive/README.md) 和 [英文索引](archive/README.en.md) 指向
  [设计历史](archive/design-history.zh.md) 与
  [工程记录](archive/engineering-record.zh.md)；保留原始时间背景。
- `.agent/` 下的技能目录与技能目录快照是 agent 工具生成的本地状态，已在
  `.gitignore` 中忽略、不入库；[writing-beats](../.agents/skills/writing-beats/SKILL.md)
  是本仓库中的辅助技能。它们不定义插件的运行行为。

## 维护关系

实现或默认值变更时，须先更新中文配置、架构与限制文档，再同步英文版本，并复核双语 README、快速开始、需求矩阵及支持政策。改动 `src/` 或 `client/` 后须运行 `pnpm run build` 重新产出 `lib/` 与根目录 `client.js`。协议或 peer 下限调整时同步检查对拍文档、ADR、上游记录与发版指南；历史实测保留原始环境与日期，不得将旧数据改写为新验证。提交前务必通过 `pnpm test`，涉及运行行为变更还须按贡献指南补齐真机探针。

## 发布包链接

仓库内的 `lint:links` 检查工作树中的相对链接，不检查 npm 包内容或页面锚点。
`test/packaging.test.mjs` 根据 `npm pack --dry-run --ignore-scripts --json`
的清单检查随包 Markdown 中的相对链接。常用文档与快速开始的截图随包发布；
不随包发布的源码、测试和历史资料链接指向 GitHub 的 `main` 分支，需要联网，
其内容可能随分支更新，不是特定发布版本的快照。该检查不验证外部链接或锚点。
