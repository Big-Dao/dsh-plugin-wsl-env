# 下一步计划与方案（2026-11-30）

[English](NEXT-STEPS-PLAN.md)

状态：**执行计划提案，已部分执行**（P0 完成、P1.1 spike go、P1.2 提案已发；
详见 §3 表，PR 骨架等 discussion 回应，P2 条件触发）。综合
[Remote SSH 设计与裁决](REMOTE-SSH-DESIGN.zh.md)（SSH not planned）与
[environment-wsl 重构设计](ENVIRONMENT-WSL-REFACTOR.zh.md)（两层分离 +
上游收纳滩头），把调查结论落成可排序、可验收的下一步。中文页为权威；
不是发布承诺。事实依据见各引用文档的已核对节（SSH §7/§8、重构 §2）。

## 0. 背景与已定裁决

- **SSH：not planned**（官方已做，[SSH §10](REMOTE-SSH-DESIGN.zh.md)）。
- **方向：基于官方 `ctx.environments` provider 模型重构**，两层分离规避
  冲突，积极推动 WSL 被官方收纳（[重构设计](ENVIRONMENT-WSL-REFACTOR.zh.md)）。
- **官方状态（已核对）**：`ctx.environments` 契约开放（transport 只管
  `open→channel`）；environment-local 是 environment-wsl 的直接模板；
  **v0.2.3-alpha.3 桌面 release 已发布**（本机 rc.5 未升级），
  execution-environment API 随 release 发布为实验性、需显式组合，
  **默认桌面组合不挂载、无随包工具消费**；`writeBytes` 支持 SSH 环境 +
  可组合 Native/PTC 工具注册表是迁移铺垫（[重构 §2.4](ENVIRONMENT-WSL-REFACTOR.zh.md)）。
- **官方空白**：无 environment-wsl、无 packages/wsl；ssh provider 家族
  POSIX-only（No Windows endpoint）；#10296 无回应。
- **命名**：保留 `dsh-plugin-wsl-env`（SSH 取消后名实相符）。

## 1. 策略总纲

1. **两层分离**：Layer A（provider 级 WSL 世界，`ctx.shell/fs/subprocess`
   接管 + agent v7 + bwrap）保持并晋升；Layer B（environment-wsl，
   `ctx.environments` 附加注册 + 官方 daemon + confined transport）新增。
   附加服务无行冲突；官方工具迁移时 Layer B 接住、Layer A 服务其余。
2. **滩头优先**：先推 environment-wsl 被官方收纳（无需 workspace 接缝、
   不被 #10296 阻塞、形状与 environment-ssh/local 同构），再并行推
   packages/wsl provider 家族。
3. **增量价值**：官方显式缺失的 **confined transport（bwrap 包 daemon）+
   进程监督（scope/租约/die-with-parent）**——这是收纳的卖点，不是平行竞争。
4. **顺势不逆势**：消费官方 `daemon.js`、不 fork 协议；R2/R3 投资随官方
   工具消费动量调节；官方若自建 environment-wsl，资产并入。
5. **兼容先行**：发布线已移到 0.2.3-alpha.3，**peer 兼容核对是所有新工作
   的前提**（P0.1）。

## 2. 裁决建议（对重构设计 §8 六点）与需确认

| # | 议题 | 推荐解 | 需你确认 |
|---|---|---|---|
| 1 | 两层分离 | **确认**：Layer A 保持 + Layer B 新增 | 方向认可 |
| 2 | 滩头顺序 | **environment-wsl 优先**，packages/wsl 家族并行 | 顺序认可 |
| 3 | Node 前提取舍 | **接受** Layer B 需发行版 Node 24/26；Layer A 零 Node 不变 | 取舍认可 |
| 4 | R1 启动 | **P0.1 兼容核对后即做**低成本 spike | 启动授权 |
| 5 | monorepo 时机 | **R3 再拆**；R0 先内部分层（避免过早 churn） | 时机认可 |
| 6 | 提案署名/渠道 | 以本仓 maintainer 名义发 discussion + PR | **署名/渠道由你定** |

另需你定：**是否升级本机到 0.2.3-alpha.3** 以实测验证 P0.1/P1.1（推荐升级；
升级与否由你决定，不擅自改动运行中的应用）。

## 3. 工作流与阶段

规模：S（小）/M（中）/L（大）。每项承诺须挂测试或探针（仓库纪律）。

### P0 — 基础与兼容（先行，阻塞后续）

| ID | 内容 | 验收门 | 依赖 | 规模 |
|---|---|---|---|---|
| **P0.1** | **peer 线核对与适配评估**：对 0.2.3-alpha.3 跑 peer-canary；核对 workspace-root（`working_directory` 移除、`registerWritableRoot`）、可组合工具注册表、`writeBytes`、`apply_patch` 切换对本插件（cwd-prompt-tool、writableRoots、fs 面）的影响；产出 PEER-PARITY delta 与 peer bump 决策（alpha 线不急于抬 floor，先验证） | canary 绿或 delta 成文；插件在 0.2.3 组合启动探针通过；适配项清单 | 无 | M |
| **P0.2** | **防御性 environment-mount 观察项**：doctor 检测组合挂载 dsh-environment 且无 confined transport → 告警（不阻断），保护 WSL 沙箱姿态 | doctor 检查项 + 假组合单测；DIAGNOSTICS 双语更新 | 无 | S |
| **P0.3** | **R0 图层门禁（门禁优先，2026-12-01 完成）**：`test/style.mjs` 断言运行时 peer 导入只在 provider/integration 图层（core/confinement 保持 peer-free，`import type` 允许）；物理目录拆分延到 R3 monorepo | 门禁生效；`pnpm test` 绿；ARCHITECTURE 记录图层 | P0.1 | S |

### P1 — 滩头 spike 与提案

| ID | 内容 | 验收门 | 依赖 | 规模 |
|---|---|---|---|---|
| **P1.1** | **R1 environment-wsl spike（2026-12-01 完成，go）**：测试 harness 启动官方 registry，staged `daemon.js` 经 stdio 跑通 `env.exec`/`env.fs`；bwrap 包裹 daemon 后工作区外写入被 EROFS 拒绝 | **go**：函数执行返回；EROFS 约束探针通过；发行版 Node v24.22.3 满足 daemon 下限 | P0.3 | M |
| **P1.2** | **上游提案（已发 [#14626](https://github.com/deepseek-ai/deepseek-harness/discussions/14626)）+ PR-ready 骨架（暂缓）**：discussion "environment-wsl: confined WSL execution environments"（附 environment-local 同构实现 + bwrap/scope 增量 + 探针证据）；`environment-wsl` + `environment-wsl-config` + core 包骨架，组合测试用假 wsl.exe + 真 daemon stdio；**PR 骨架按维护者决定暂缓，等 discussion 回应** | 提案已提交；骨架按回应再启动；引用 promotion-pack 资产 | P1.1 绿 | M |

> P1.1 的 spike 用**发行版内直接 spawn + `/tmp` 暂存**验证协议与约束；生产传输的
> `wsl.exe` 启动、`~/.cache` 暂存与 systemd scope/租约留到 P1.2/P2。spike 脚本：
> `test/probe/environment-wsl-spike.mjs`（`--confined` 跑 bwrap 约束探针）。

### P2 — 硬化与收纳（条件触发：官方工具消费/桌面挂载动量）

| ID | 内容 | 验收门 | 依赖 | 规模 |
|---|---|---|---|---|
| **P2.1** | **R2 硬化**：confinement/监督（scope 清理、租约、`sessionSandbox: auto` 回退）；environment-wsl-config 发行版发现（懒连接、跟随列表变更）；doctor/onboarding 闭环；断连/取消语义探针 | 每发行版 verdict 闭环；断连"状态未知不重放"探针；发现跟随变更；覆盖率门槛 | P1.2 | L |
| **P2.2** | **R3 monorepo + 收纳**：packages/* 拆分（D1，单产物 bundling）；上游 PR；packages/wsl provider 家族晋升并行；#10296 跟进 | PR-ready 包过组合测试；提案/PR 提交；Layer A 晋升材料就位；发布门禁 | P2.1 | L |

### 并行维护（全程）

- **Layer A 维护**：探针/VM 基线保持绿；P0.1 适配项落地；workspace-root
  契约适配（cwd-prompt-tool、registerWritableRoot）。
- **晋升材料**：promotion-pack 按 packages/wsl 与 environment-wsl 双轨刷新。
- **观察触发器**（[SSH §9.4](REMOTE-SSH-DESIGN.zh.md)）：官方桌面挂载
  registry / 工具消费 → 加码 P2；官方自建 environment-wsl → 转并入。

## 4. 关键风险与否决点

| 风险 | 处理 / 否决点 |
|---|---|
| P0.1 发现破坏性 peer 变化 | 先适配再建新层；适配项独立提交，不混入重构 |
| **R1：daemon 无法在 bwrap 内服务**（worker 线程 vs mount namespace） | **否决点**：记录并停止 Layer B；Layer A 不受影响 |
| 发行版 Node 前提重于零 Node agent | doctor/bootstrap 覆盖；Layer A 保持零 Node；文档化取舍 |
| node:v8 格式版本耦合 | 消费官方 bundle + 版本失败关闭；不自维护对端 |
| registry 无消费者，Layer B 价值潜伏 | P1 低成本 spike；P2 随动量，不提前重投 |
| 官方自建 environment-wsl | 滩头=成为或并入；confinement/scope/发现资产可转移 |
| 两层沙箱策略漂移 | core 统一 writableRoots 解析；单一围栏来源 |

## 5. 验证与门禁纪律

- 每阶段 `pnpm test`（风格/链接/需求/文档一致/语法/构建一致/类型/单测）+
  `test:coverage`（85/84/70）；新行为挂单测或真机探针。
- 构建产物 `lib/` 由 `pnpm run build` 生成，`lint:build` 逐字节守门；
  改源码后同步 `sync:windows` 并重启 DSH 再验证。
- 双语文档先中文后英文；新承诺入 REQUIREMENTS 登记册。
- peer 抬 floor 仅在匹配 Harness 发版的提交，重跑对拍与完整检查。
- 真机证据：闭合探针套件全 PASS 才算数（VM 运行计为运行）。

## 6. 立即行动清单（确认后本周）

1. 你确认 §2 推荐解 + 署名/渠道 + 是否升级本机。
2. **P0.1**：跑 peer-canary 对 0.2.3-alpha.3，产出 delta 与适配清单。
   （scratch 核对已完成，发现见 [PEER-ALPHA-0.2.3](PEER-ALPHA-0.2.3.zh.md)：
   完整框架迁移 + cordis-plugin-include 1.2 API 适配；src 构建干净。）
3. **P0.2**：doctor environment-mount 观察项（S，可并行）。
4. **P0.3（完成）**：R0 图层门禁（风格门禁断言）；物理拆分延到 R3。
5. **P1.1**：environment-wsl spike（go/no-go）——本计划的关键验证。
6. 据 P1.1 结果决定 P1.2 提案与 P2 投资强度。

## 参考

- [Remote SSH 设计与裁决](REMOTE-SSH-DESIGN.zh.md)（§10 SSH not planned、
  §7/§8 上游核对、§9 风险预案）
- [environment-wsl 重构设计](ENVIRONMENT-WSL-REFACTOR.zh.md)（§2 官方契约、
  §3 两层架构、§4 收纳路径、§8 裁决点）
- [晋升包](upstream/promotion-pack.md)、[晋升地图](upstream/promotion-map.md)
- [架构](ARCHITECTURE.zh.md)、[迁移政策](MIGRATION.zh.md)、
  [诊断](DIAGNOSTICS.zh.md)、[需求登记](REQUIREMENTS.zh.md)
