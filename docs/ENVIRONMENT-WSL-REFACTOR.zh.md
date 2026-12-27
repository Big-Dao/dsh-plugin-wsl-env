# 基于官方 environment provider 的 WSL 重构与上游收纳设计

[English](ENVIRONMENT-WSL-REFACTOR.md)

状态：**已落地为设计与决策记录**（原为 2026-11-30 的设计提案；重构已随 DSH 0.3.0 执行宿主迁移完成，`environment-wsl` provider 见 [ARCHITECTURE](ARCHITECTURE.zh.md)，上游收纳进展见 [UPSTREAM-SEAMS](UPSTREAM-SEAMS.md)）。承接
[Remote SSH 设计](REMOTE-SSH-DESIGN.zh.md) §10 的裁决（SSH not planned），
本文转向：**基于官方 `ctx.environments` provider 模型重构本插件，规避与
官方冲突，并积极推动 WSL 被官方收纳**。中文页为权威；不是发布承诺。
契约依据已核对上游 master 源码（§2）；裁决点见 §8。

**2026-12-13 更新（托管 Node）**：`environment-wsl` 现在会按需把 execution-host
release 固定的 Node 24.22.3 安装到发行版缓存，带 SHA-256 校验与宿主下载回退；
`bootstrapNode: false` 可恢复手动前提。Layer B 的 Node 成本不再是手工安装步骤，
Layer A 仍保持零 Node。

**2026-12-27 更新（托管 ripgrep）**：`environment-wsl` 为守护进程探测 `rg` 并校验
`rg --version` >= 14.0.0；缺失或过旧时按上游 `BOOTSTRAP_RELEASES` 安装固定
`@vscode/ripgrep` 1.18.0 到 `~/.cache/dsh-wsl/environment/ripgrep/`，宿主校验
tarball 的 SHA-512 SRI（上限 64 MiB），发行版侧校验 `package/bin/rg` 的 SHA-256
与 `--version` 后原子发布。`bootstrapRipgrep: false` 可禁用，`ripgrepSource` 可换
镜像；显式绝对路径 `ripgrepPath` 无效时直接报错，自动引导失败仍优雅降级。
Layer A 的 `glob`/`grep` 仍直接使用发行版自带 `rg`。`doctor` 的 `tools.rg`
同时探测版本并说明该引导行为。

**2026-12-12 更新（命名变更）**：DSH `0.3.0-alpha.1` 已将
`@deepseek-ai/dsh-environment` 更名为 `@deepseek-ai/dsh-exec-host`，Cordis
服务 `ctx.environments` 更名为 `ctx.execHosts`，daemon banner 变为
`dsh-exec-host-daemon`。下文保留 2026-11-30 的设计与取证原貌（包名/服务名
按当时版本书写）；插件中的 `environment-wsl` 与 `environment-wsl-config`
已迁移到新包。

## 0. 结论摘要

1. **官方 environment provider 契约开放且简单**：`EnvironmentTransport`
   只有一个 `open(ctx) → EnvironmentChannel`（字节通道）；provider 拥有
   进程启动/关闭，registry 拥有协议。`environment-local` 就是"受管 Node
   进程"的最小实现——**environment-wsl 与它同构**，只是经 `wsl.exe` 进入
   发行版。
2. **两层分离规避冲突**：保留现有 provider 级 WSL 世界（Layer A，
   `ctx.shell`/`ctx.fs`/`ctx.subprocess` 接管 + agent v7 + bwrap），新增
   **environment-wsl provider（Layer B）**注册 WSL 发行版为
   `ctx.environments` handle。`ctx.environments` 是**附加服务，不是行接管**，
   与 Layer A 无行冲突；官方工具若迁到 environments runner，Layer B 接住，
   Layer A 服务其余消费者——插件在迁移中存活。
3. **本插件的增量价值 = 官方显式缺失的两件事**：confined transport
   （bwrap 包 daemon）与进程监督（systemd scope + 租约 + die-with-parent）。
   官方 local/ssh provider 均**不沙箱、无远端监督**；environment-wsl 补上。
4. **上游收纳走 environment-wsl 滩头，门槛低于 packages/wsl provider 家族**：
   environment provider **不需要 workspace 身份接缝**（handle 不透明），
   不被 #10296 阻塞；形状与 environment-ssh/local 完全一致，附加无冲突。
   先推 environment-wsl 被收纳，再并行推 provider 家族（packages/wsl）。
5. **代价**：environment-wsl 需发行版内有 Node `^24.22.3 || >=26.13.1`
   （官方 daemon 前提）——与本插件零 Node 的 agent 不同。Layer A 保持零
   Node；Layer B 接受 Node 前提，doctor/bootstrap 覆盖。

## 1. 目标与非目标

### 目标

- 把本插件重构为**与官方 environment 家族同构**的形状：共享 core +
  environment-wsl provider + （可选）environment-wsl-config 发现 +
  provider 级 WSL 世界 + 薄集成。
- environment-wsl 成为**官方 `packages/experimental/environment-wsl` 的
  候选实现**，以 confined transport + 监督 + 发行版发现 + onboarding 为
  上游增量价值。
- 规避冲突：不另造函数投递协议（消费官方 `daemon.js`）；不接管
  `ctx.environments` 会拥有的行；两层各自可独立挂载。
- 保持 Layer A（今天的活路径）全程可用、可维护、可晋升。

### 非目标

- 不做 SSH（[SSH 设计 §10](REMOTE-SSH-DESIGN.zh.md) 已裁决 not planned）。
- 不 fork 官方 daemon 协议；不自建 node:v8 对端。
- 不要求官方先落地 #10296（Layer B 不依赖它）。
- 不替代 Layer A 的 agent v7（shell 命令 + FS 帧）——两层执行单元不同，
  不可互替（§3.3）。

## 2. 官方契约（2026-11-30 已核对 master 源码）

### 2.1 registry 与 transport

来源：[environment/src/types.ts](https://github.com/deepseek-ai/deepseek-harness/blob/master/packages/experimental/environment/src/types.ts)、
[environment README](https://github.com/deepseek-ai/deepseek-harness/blob/master/packages/experimental/environment/README.md)、
[子系统设计](https://github.com/deepseek-ai/deepseek-harness/blob/master/docs/subsystems/environment.md)。

- `ctx.environments.register(info, transport)`：`info = {handle, displayName}`；
  返回 disposer。`environments/change` 无载荷事件，消费者重读 `list()`。
- `EnvironmentTransport.open(context) → EnvironmentChannel`：
  - `context = {signal, killGraceMs, confirm?}`；
  - `channel = {input: Readable（daemon→host 字节）, output: Writable
    （host→daemon）, security: {kind: 'authenticated-transport'},
    ended: Promise<Error>, close()}`。
  - **provider 拥有进程启动/关闭/持久化；registry 拥有协议与每注册一条
    缓存连接**。
- `define(fn, {result, handlers}) → runner(handle, args, {signal})`：
  函数源码投递到 daemon，node:vm worker 执行，origin RPC 回调宿主；
  逐调用选 handle（11-26 笔记）。
- daemon：单文件 dependency-free bundle，经
  `@deepseek-ai/dsh-environment/daemon.js` 导出；`node daemon.js serve
  --stdio`；远端 Node `^24.22.3 || >=26.13.1`；node:v8 结构化克隆帧。

### 2.2 environment-local（environment-wsl 的直接模板）

来源：[environment-local/src/index.ts](https://github.com/deepseek-ai/deepseek-harness/blob/master/packages/experimental/environment-local/src/index.ts)。

```ts
inject = ['environments', 'subprocess']
daemon = import.meta.resolve('@deepseek-ai/dsh-environment/daemon.js')
transport.open = async (ctx) => {
  const exe = await ctx.subprocess.resolveExecutable(node)
  const child = ctx.subprocess.spawn({
    argv: [exe, daemon, 'serve', '--stdio'], cwd, graceMs,
    env: { ELECTRON_RUN_AS_NODE: '1' }, stdio: pipes })
  return { input: child.stdout, output: child.stdin,
    security: { kind: 'authenticated-transport' },
    ended: child.done.then(...), close: () => child.terminate() }
}
ctx.effect(() => ctx.environments.register({handle, displayName}, transport))
```

**environment-wsl 只需把这条 spawn 换成经 `wsl.exe` 进入发行版、并把
daemon 包进 bwrap + scope**——其余契约逐字相同。

### 2.3 官方家族的形状（收纳要对齐的 conventions）

`registry（dsh-environment）+ environment-ssh（单主机）+
environment-ssh-config（OpenSSH 别名发现）+ environment-local（本地）`。
对应 WSL：`environment-wsl（单发行版）+ environment-wsl-config（发行版
发现，wsl.exe -l -q）`。发现 provider 懒连接、跟随列表变更、不评估
`Match exec`（ssh-config 同款纪律）。

### 2.4 发布状态（2026-11-30 核对，修正"未发布"口径）

[官方 release v0.2.3-alpha.3](https://github.com/deepseek-ai/deepseek-harness/releases/tag/dsh-v0.2.3-alpha.3)
**已发布**（本机仍为 0.2.2-rc.5，未升级）。核对结论：

- release notes 明列"添加**实验性执行环境接口**，插件可逐次选择本地或 SSH
  环境执行函数并回调，执行使用环境自身权限"；并"调整文件系统 API，新增
  `writeBytes`，支持在本地、沙箱及 **SSH 环境**中原样写入字节"；"原工具
  执行器改为**可组合的 Native/PTC 注册表**"
  （[11-19 笔记](https://github.com/deepseek-ai/deepseek-harness/blob/master/.agents/notes/implemented/architecture/2026-11-19-composable-tool-registries.md)）。
- **但默认桌面组合不挂载 registry**：该 tag 的 web-app / base
  `cordis.patch.yml` 中 "environment" 命中均为 Python/进程 env 与提示词
  Environment 节，**非 `ctx.environments` 行**。
- 该 tag 的 [environment README](https://github.com/deepseek-ai/deepseek-harness/blob/dsh-v0.2.3-alpha.3/packages/experimental/environment/README.md)
  仍明言："experimental and requires explicit composition; existing tools
  keep their current execution providers" 与 "**No shipped tool or profile
  consumes this capability**"。

**含义**：execution-environment API 已随 release 发布（实验性、需显式组合），
升级后用户可组合它，但 bash/文件工具默认仍走 provider；`writeBytes` 支持
SSH 环境 + 可组合工具注册表是**工具向 environments 迁移的铺垫**。Layer B
价值仍潜伏至工具消费，但滩头时机已到（API 已发布、迁移机制已就位）。

## 3. 重构架构

### 3.1 两层分离

| 层 | 服务面 | 执行单元 | 沙箱 | 上游对应 | 现状 |
|---|---|---|---|---|---|
| **Layer A：provider 级 WSL 世界** | `ctx.shell`/`ctx.fs`/`ctx.subprocess` 接管 | agent v7（shell 命令 + FS 帧） | bwrap fail-closed | `packages/wsl` provider 家族（ssh 同构） | 今天的活路径，保持 |
| **Layer B：environment-wsl provider** | `ctx.environments` 注册（附加） | 官方 daemon.js（node:vm 函数投递） | **bwrap 包 daemon + scope**（官方缺失） | `packages/experimental/environment-wsl` | 新增，收纳滩头 |

**无行冲突**：`ctx.environments` 是附加服务，Layer B 不 disable/insert
任何随包行；Layer A 的根平面接管不变。官方工具迁到 environments runner
时，Layer B 接住函数 I/O，Layer A 服务仍走 provider 的消费者。

### 3.2 environment-wsl transport 设计

复用 [src/wsl.ts](../src/wsl.ts) 原语、[src/bwrap.ts](../src/bwrap.ts)
构建器、[src/session-scope.ts](../src/session-scope.ts)、
[src/native-agent.ts](../src/native-agent.ts) 的 `nativeCacheScript` 部署模式：

1. **daemon 部署**：把官方 `daemon.js` bundle 经 stdin 流式写入发行版
   `~/.cache/dsh-wsl/environment/<sha>/daemon.js`（内容寻址 + digest 校验，
   复用 nativeCacheScript 形状）；首行元数据 + 全量 sha256 双校验
   （对齐 environment-ssh 的 bootstrap 纪律）。
2. **Node 解析**：发行版内 `node` 版本须满足 `^24.22.3 || >=26.13.1`；
   缺失/过旧 → 命名错误 + bootstrap 补救（doctor 检查项）。
3. **confined spawn**：
   ```text
   wsl.exe -d <distro> --cd <linux cwd> --exec \
     systemd-run --user --scope [scope opts] \
     bwrap <workspace-write profile> --die-with-parent -- \
     node <cached daemon.js> serve --stdio
   ```
   - bwrap profile 绑定会话工作区 + writableRoots（与 Layer A 同一策略
     来源）；`writableRootsByDistro` 有该发行版条目时只绑定那份列表（空列表
     表示该发行版不额外授权），未配置则回退共享 `writableRoots`。daemon 的
     全部 fs/exec 在进程级被 mount namespace 约束。
   - scope + die-with-parent + 租约 → 比官方更强的监督（官方无远端监督）。
   - `sessionSandbox: auto` 回退按命令 profile（无 systemd 时），与
     Layer A 同语义。
4. **channel**：`input = wsl.exe stdout`，`output = wsl.exe stdin`，
   `security = {kind: 'authenticated-transport'}`（本地 WSL 边界，
   provider 拥有进程，与 environment-local 同一信任口径），`ended` 由
   进程退出 + stderr 合成，`close()` 终止 scope/进程。
5. **注册**：`ctx.environments.register({handle: 'wsl-<distro>',
   displayName: '<distro>'}, transport)`，经 `ctx.effect`。

**诚实口径**：node:vm 不是安全边界，但 bwrap 在**进程级**约束 daemon，
故全部 run 被 confine；`enforcement: partial` 不变（同用户 /proc/IPC 仍在）。
不声称 full。

### 3.3 执行单元不可互替（保持两层的原因）

官方 daemon 协议（node:v8 函数投递）≠ agent v7（shell 命令 + FS 帧）。
**environment-wsl 不给出会话级 bash/文件世界**——它给工具 I/O 函数执行；
Layer A 才给会话世界。两层服务不同消费者，长期共存；这正是规避冲突的
结构：官方做函数 I/O 层，我们做会话世界 + 官方函数的 confinement。

### 3.4 共享 core 与代码分层（R0）

`src/` 重组为（import 边界门禁：core 不得导入 peer/backend）：

```text
core/        wsl.ts 原语、paths、distro 发现、bwrap 构建器、probe-cache、
             nativeCacheScript 部署模式（peer-free 机制）
confinement/ sandbox-core、session-scope、socket-isolation、writable-roots
provider/    Layer A：wsl-shell、wsl-filesystem、fs-routing、subprocess、
             agent v7（agent.ts/agent-protocol/agent-shared/native-agent）
environment/ Layer B：environment-wsl transport、environment-wsl-config
integration/ cordis.patch.yml、preset、面板、doctor、preflight、client
```

此即 [SSH 设计 §4.2 方案 D](REMOTE-SSH-DESIGN.zh.md) 的 D0 分层，**重新
以官方对齐为动机**（不再绑定 SSH）。 monorepo 化（D1）在 R3。

## 4. 上游收纳路径

### 4.1 为什么 environment-wsl 是更低门槛的滩头

| 维度 | environment-wsl（Layer B） | packages/wsl provider 家族（Layer A） |
|---|---|---|
| workspace 身份接缝 | **不需要**（handle 不透明） | 需要 #10296（仍阻塞） |
| 与官方行的关系 | 附加服务，无接管冲突 | 接管根平面行，需 service-swap 接缝 |
| 形状先例 | environment-ssh/local 已存在，逐字同构 | ssh provider 家族同构，但 Windows 宿主无先例 |
| 增量价值 | confined transport + 监督（官方显式缺失） | 完整会话世界 + 沙箱 |
| 收纳阻力 | 低 | 高 |

**策略**：先推 environment-wsl 被官方收纳（滩头），建立贡献者信任与
代码归属；再并行推 packages/wsl provider 家族与 #10296。

### 4.2 具体动作

1. **提案**：向上游发起 discussion "environment-wsl: confined WSL
   execution environments"，附 environment-local 同构实现 + bwrap/scope
   增量 + 探针证据；引用本仓 promotion-pack 与 agent/sandbox 资产。
2. **PR-ready 包装**：`packages/experimental/environment-wsl` +
   `environment-wsl-config` + 共享 core，各带 manifest/exports/测试；
   组合测试用假 `wsl.exe` + 真 daemon stdio（对齐官方 fake-openssh 模式）。
3. **消费官方 daemon**：经 `@deepseek-ai/dsh-environment/daemon.js` 导出，
   不 fork；peer 声明与宿主一致；版本兼容失败关闭（对齐
   `ENVIRONMENT_SSH_DAEMON_INCOMPATIBLE` 形状）。
4. **并行**：packages/wsl provider 家族晋升（promotion-pack 已规划）；
   #10296 持续跟进（Layer A 的 POSIX 身份）。
5. **命名对齐**：experimental/environment-wsl conventions；本插件 npm 名
   `dsh-plugin-wsl-env` 保持（WSL 聚焦确认），集成包承载两层。

### 4.3 若官方自己做 environment-wsl

今天无迹象（无 environment-wsl 包）。若官方启动：本插件的 confinement/
scope/发现/onboarding 资产仍可并入（增量价值不消失）；Layer A 保持。
滩头策略本身就是"成为官方实现或并入官方实现"，不是平行竞争。

## 5. 分阶段与验收

| 阶段 | 内容 | 验收门 |
|---|---|---|
| **R0 分层** | §3.4 core/confinement/provider/environment/integration 重组 + import 边界门禁；Layer A 行为不变 | `pnpm test` 全绿；Layer A 探针无回归；边界门禁生效 |
| **R1 spike** | environment-wsl transport：部署官方 daemon + confined spawn + 注册；对真 registry 协议跑通一个函数 run | go/no-go：一个 `define` 函数经 wsl.exe+bwrap 在发行版执行并返回；Node 前提 doctor 检查；bwrap 约束探针（daemon 写工作区外被拒） |
| **R2 硬化** | confinement/监督硬化（scope 清理、租约、auto 回退）；environment-wsl-config 发现；doctor/onboarding；防御性 environment-mount 观察项 | 每发行版 verdict 闭环；断连/取消语义探针；发现跟随列表变更 |
| **R3 收纳** | monorepo 拆分（D1）；上游提案 + PR-ready 包；packages/wsl 家族并行晋升 | 提案提交；PR-ready 包过组合测试；Layer A 晋升材料就位 |

R1 是否决点：若官方 daemon 无法在 bwrap 内正常服务（如 worker 线程与
mount namespace 冲突），记录并停止 Layer B，Layer A 不受影响。
R2/R3 投资强度随官方动量（environments 进桌面 bundle + 工具消费）调节。

## 6. 风险与开放问题

| 项 | 性质 | 处理 |
|---|---|---|
| 发行版 Node 前提 | 官方 daemon 需 Node 24/26，重于零 Node agent | doctor/bootstrap 覆盖；Layer A 保持零 Node；文档化取舍 |
| node:v8 格式耦合 | Node 24/26 同格式，未来版本可能断 | 消费官方 bundle + 版本失败关闭；不自行维护对端 |
| bwrap 与 daemon worker 兼容性 | 未验证 | R1 探针先行（mount namespace 内 worker 线程/exec） |
| registry 已发布但默认不挂载、无消费者 | API 随 0.2.3-alpha.3 发布（实验性），默认组合不挂载、tag README 明言无随包工具消费（§2.4） | Layer B 价值潜伏至工具消费；writeBytes SSH + 可组合工具注册表是迁移铺垫；R1 低成本 spike，R2/R3 随官方动量 |
| 官方自建 environment-wsl | 今天无迹象 | 滩头=成为或并入；资产可转移（§4.3） |
| Layer A 与 Layer B 沙箱策略一致性 | 两层共用 writableRoots 来源 | core 统一策略解析；避免两套围栏漂移 |
| daemon 绕过 ctx.sandbox 的函数级语义 | node:vm 非边界 | bwrap 进程级 confine；诚实 partial；doctor 观察项防无 confinement 挂载 |

## 7. 与既有裁决的关系

- [SSH 设计 §10](REMOTE-SSH-DESIGN.zh.md)：SSH not planned——本文不做 SSH。
- [SSH 设计 §4 方案 D](REMOTE-SSH-DESIGN.zh.md)：pack/monorepo 分层在此
  **重新以官方对齐为动机**；命名结论不变（保留 `dsh-plugin-wsl-env`）。
- [SSH 设计 §8.3 confined transport](REMOTE-SSH-DESIGN.zh.md)：从"SSH 远期
  选项"转为 **WSL 收纳滩头的核心**（environment-wsl）。
- 防御性 environment-mount 观察项（SSH 设计 §8.3 第 4 项）并入 R2。

## 8. 待维护者裁决

1. **两层分离**：确认 Layer A 保持 + Layer B（environment-wsl）新增的
   重构方向？
2. **滩头顺序**：先推 environment-wsl 收纳（低门槛），再并行 packages/wsl
   家族？还是直接推 provider 家族？
3. **Node 前提取舍**：接受 Layer B 的发行版 Node 前提（Layer A 零 Node
   不变）？
4. **R1 启动**：是否立即做 environment-wsl spike（低成本 go/no-go）？
5. **monorepo 时机**：R3 拆分，还是 R0 后即拆？
6. **提案署名/渠道**：以本仓 maintainer 名义发起 discussion + PR？

## 参考

- 官方契约：[environment types.ts](https://github.com/deepseek-ai/deepseek-harness/blob/master/packages/experimental/environment/src/types.ts)、
  [environment README](https://github.com/deepseek-ai/deepseek-harness/blob/master/packages/experimental/environment/README.md)、
  [environment-local src](https://github.com/deepseek-ai/deepseek-harness/blob/master/packages/experimental/environment-local/src/index.ts)、
  [environment-ssh README](https://github.com/deepseek-ai/deepseek-harness/blob/master/packages/experimental/environment-ssh/README.md)、
  [子系统设计](https://github.com/deepseek-ai/deepseek-harness/blob/master/docs/subsystems/environment.md)
- [Remote SSH 设计与裁决](REMOTE-SSH-DESIGN.zh.md)（§10 SSH not planned、
  §4 方案 D、§8 environment 评估）
- [晋升包](upstream/promotion-pack.md)（packages/wsl 布局）、
  [晋升地图](upstream/promotion-map.md)（ssh 家族同构）
- [架构](ARCHITECTURE.zh.md)、[ADR 0001 会话沙箱](adr/0001-session-scoped-sandbox.md)、
  [ADR 0002 原生 agent](adr/0002-native-agent.md)
