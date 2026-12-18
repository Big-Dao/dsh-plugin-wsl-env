# Remote SSH 功能设计与插件改名评估

[English](REMOTE-SSH-DESIGN.md)

状态：**部分裁决（2026-11-30）**。维护者决定：**不再自建 SSH**——官方
environments-ssh 已发布并快速迭代（证据见 §7 / §8.5），重复投资无必要。
§3–§8 的 SSH 设计转为**存档预案（not planned）**，保留为决策依据；
WSL 深度、方案 D 分层与改名评估仍开放。本文不是发布承诺，中文页为权威。
裁决记录见 §10；实现前须按 §5 复核标注为假设的条目。

**2026-12-12 更新（命名变更）**：DSH `0.3.0-alpha.1` 已将
`@deepseek-ai/dsh-environment` 更名为 `@deepseek-ai/dsh-exec-host`，Cordis
服务 `ctx.environments` 更名为 `ctx.execHosts`；下文保留 2026-11-30
记录中的原始写法。

## 0. 结论摘要（含 2026-11-30 裁决）

> **裁决：不再自建 SSH（§10）。** 官方 SSH environment 已活跃（§8.5），
> SSH 相关设计（§3）与裁决点（§6 原 1/2/4/5/7/9）作废存档。仍开放：
> WSL 深度、方案 D 分层（可选）、改名（§4，动机因 SSH 取消而减弱）。
> 仅保留防御性观察（§8.3 第 4 项 / §9.4），防官方 SSH 绕过 WSL 沙箱围栏。

1. **Remote SSH 可行，且复用度高。** 常驻 agent 协议 v7、bwrap 沙箱构建器、
   fs substrate、spawn 改写与生命周期管理都与传输无关；`WslAgent` 的传输本就
   可注入（[src/agent.ts](../src/agent.ts) 的 `spawnTransport`/`signalTransport`）。
   新增工作集中在四处：SSH 传输层、远端部署、workspace 坐标、配置与 preset 装配。
2. **最大障碍是 workspace 身份，不是执行。** 宿主 `fullyQualifiedWorkspacePath`/
   `realpathNormalize` 要求宿主可解析路径；上游 [远程工作区提案](upstream/proposal-remote-workspaces.md)
   （#10296）是目标形状但**未落地**（2026-11-30 核对：无维护者回应，见 §7）。
   不依赖上游的退路是**本地 stub 目录句柄 + 坐标改写**（§3.3 方案 B），代价是
   继承现有 WSL 的"四方言"问题；社区已有插件以锚点目录独立佐证该形状（§7）。
3. **改名技术上可行，但是破坏性迁移。** npm 包名是安装、升级委托与 profile
   引用的身份；npm 不支持带历史的改名，宿主插件管理器当前无 rename 动作（假设）。
   推荐**保留包名、泛化显示名与描述**（§4 方案 A）；若维护者优先品牌，则在
   SSH 首发时一次性改名并配套迁移发布（方案 B），不做独立兄弟插件（方案 C 否决）。
   **结构性推荐方案 D（Extension Pack / monorepo）**：`dsh-plugin-wsl-env`
   保留名称作为集成/pack 入口，核心机制与各后端拆为成员能力包——既保留名称
   又形成一组，零用户迁移；与 VS Code 的差别是成员不可独立组合（缺上游
   resolver 接缝），组合所有权归 pack（§4.2 方案 D，§4.3）。
4. **官方 SSH environment 已在做（口径修正）**：三个 provider 的 npm latest
   均为 0.2.3-alpha.3（下一个桌面线），宿主无关、快速迭代。SSH 商品化风险
   高于且近于 WSL；**推荐形状 1（confined transport，骑官方动量）优先，
   provider 级 SSH（形状 2）条件触发**（§8.5）。

## 1. 目标与非目标

### 目标

- 从 Windows 桌面应用打开**任意 SSH 可达的 Linux 主机**（云 VM、公司服务器、
  装了 sshd 的 WSL 发行版）上的项目工作区。
- 命令执行、文件读写、搜索、git 快照、GUI 终端全部在远端运行；受限命令由
  **远端 bwrap** 隔离，失败关闭，`enforcement: partial` 的诚实上报不变。
- 保持设计原则（[ROADMAP-1.0](ROADMAP-1.0.md) §3）：**零监听端口、无远端
  daemon**——SSH stdio 上的常驻 agent 是传输，不是服务；卸载即"删远端缓存"。
- 环境跟随坐标：一个进程同时服务 Windows 工作区、WSL 工作区与多个 SSH 主机
  工作区，互不串流。

### 非目标

- 编辑器级远程能力（LSP、调试、IntelliSense）——沿用
  [UPSTREAM-LSP-SEAM](UPSTREAM-LSP-SEAM.md) 的延期决定。
- Windows 远端目标；macOS/Linux 宿主上的本插件（宿主仍限 Windows + WSL2）。
- 密码/键盘交互认证：只支持密钥、ssh-agent、证书；交互提示会楔死 stdio 协议。
- 自动端口转发（VS Code Remote-SSH 的 dev-server 预览）： deferred，见 §5。
- 自实现 ProxyJump/多跳：交给系统 `ssh_config`，插件不解析执行。
- 远端 provisioning（装包、建用户）：doctor 给补救命令，不代跑。

## 2. 复用盘点（已核对源码的事实）

| 组件 | 位置 | SSH 下的复用方式 |
|---|---|---|
| 常驻 agent 生命周期（一次重建、2/4/8s 复活、ACK watchdog、租约、idle 自杀） | [src/agent.ts](../src/agent.ts) | 原样复用。传输已可注入：`spawnTransport`/`signalTransport`（约 222、609–614 行）；单测本就用假传输跑 |
| 线协议 v7（EXEC/ACK/RES/KILL/FS/FSB/FSERR） | [src/agent-protocol.ts](../src/agent-protocol.ts)、[AGENT-PROTOCOL-V7](AGENT-PROTOCOL-V7.md) | 原样复用。行协议跑在 stdio 上，与传输无关；宿主接受 v6–v7 不变 |
| shell agent 脚本 | [agent/wsl-agent.sh](../agent/wsl-agent.sh) | 原样复用（远端需 GNU findutils，BusyBox 不满足——与 WSL 同一约束） |
| native agent（static-musl，x86_64/aarch64） | [agent/native](../agent/native)、[ADR 0002](adr/0002-native-agent.md) | 原样复用。静态二进制无远端依赖；`uname -m` 选架构的逻辑不变 |
| 远端部署脚本（stdin 流式写入 + sha256 校验 + 执行探针） | [src/native-agent.ts](../src/native-agent.ts) 的 `nativeCacheScript`（约 63 行） | **直接复用**：脚本本体与传输无关，只需把 `run`/`copy` 注入边从 `wsl.exe` 换成 `ssh`；缓存路径改到远端 `~/.cache/` 下 |
| HELLO digest 绑定（拒绝过期/半同步部署物） | [src/agent-shared.ts](../src/agent-shared.ts) | 原样复用；脚本与二进制的 sha256 校验语义不变 |
| bwrap profile 构建器（纯函数、无 peer 依赖） | [src/bwrap.ts](../src/bwrap.ts) | 原样复用。远端无 `/mnt` 盘符与 `/run/WSL`，`maskWindowsDrive`/`maskInterop` 在远端 profile 中省略（§3.4） |
| fs substrate（守卫写、原子发布、版本校验） | [src/fs-substrate.ts](../src/fs-substrate.ts)、[src/fsio-agent.ts](../src/fsio-agent.ts)、[src/fsio-text.ts](../src/fsio-text.ts) | 原样复用；FS 帧的远端执行世界由传输决定 |
| 受限常驻 agent 工厂（每策略一个） | [src/agent-confined.ts](../src/agent-confined.ts) | 复用；spawn checklist 在远端跑 |
| 会话 scope（systemd-run --user --scope） | [src/session-scope.ts](../src/session-scope.ts)、[ADR 0001](adr/0001-session-scoped-sandbox.md) | 复用；远端同样需要 systemd PID 1 + linger，`sessionSandbox: auto` 的按命令回退不变 |
| spawn 改写决策（搜索/git/终端） | [src/search-route.ts](../src/search-route.ts)、[src/git-route.ts](../src/git-route.ts)、[src/terminal-route.ts](../src/terminal-route.ts) | 纯坐标函数，需从"distro UNC"扩展为"远端坐标"（§3.3） |
| 按目标缓存的单例 | [src/agent-shared.ts](../src/agent-shared.ts)（键 `(wslPath, distro)`） | 键泛化为 `(backend, target, transportPath)`；每主机一个常驻连接 |
| 服务热替换 | [src/service-takeover.ts](../src/service-takeover.ts) | 原样复用；根平面行所有权不变 |
| 创建时 preset 接缝 | [src/auto-preset-seam.ts](../src/auto-preset-seam.ts)、[src/auto-preset.ts](../src/auto-preset.ts) | 复用 `agents.createSession` 包装；采纳判定从 `isWslUnc` 扩展为远端坐标识别 |
| doctor/preflight/status/面板 | [src/doctor-report.ts](../src/doctor-report.ts)、[src/preflight.ts](../src/preflight.ts)、[src/status.ts](../src/status.ts) | 扩展：新增远端主机检查节（§3.6） |

**结论**：执行与文件面约 80% 的机制不需要改动；SSH 不是第二套实现，而是
同一套机制的第二个传输后端。这与 [晋升地图](upstream/promotion-map.md) 对
`packages/ssh` 家族的同构判断一致。target 抽象同时是 §4.2 方案 D（pack
分层）的第一步：core / backends / providers / integration 的边界在这里成形。

## 3. 架构设计（SSH 存档预案，not planned — 见 §10）

### 3.1 传输抽象

新增纯坐标层 `src/remote-target.ts`（命名待定）：

```ts
type RemoteTarget =
  | { kind: "wsl"; distro: string; wslPath: string }
  | { kind: "ssh"; host: string; sshPath: string };
```

- **WSL 后端**：现有 [src/wsl.ts](../src/wsl.ts) 原语不动。
- **SSH 后端**：新增 `src/ssh.ts`，与 `wsl.ts` 同形（无 DSH 导入）：
  - 可执行文件默认 `ssh.exe`（Windows 10+ 自带 OpenSSH 客户端），`sshPath`
    可覆盖；ENOENT 时给安装补救，不静默回退。
  - 一次性路径：`ssh -T -o BatchMode=yes <host> -- <login shell> -lc <cmd>`，
    登录 shell 语义与 WSL 一次性路径对齐；输出预算、结果装饰、cwd 失败翻译
    与 [src/wsl-shell.ts](../src/wsl-shell.ts) 的 `executeOneShot` 保持同一契约。
  - 常驻路径：`ssh -T -o BatchMode=yes <host> -- <agent argv>`，一条长连接
    承载该主机的全部请求——**多路复用由协议完成，不依赖 ControlMaster**
    （Windows OpenSSH 客户端不支持 ControlMaster，假设，实现前复核； resident
    模型本来就不需要它）。
  - 保活：`ServerAliveInterval`/`ServerAliveCountMax`（默认 15s/3 次，可配），
    防 NAT 空闲断连；`DSH_AGENT_LEASE_MS` 租约机制不变。
  - 认证：`BatchMode=yes` 使密码提示立即失败而非楔死协议；只允许密钥/
    ssh-agent/证书。host key 默认 `StrictHostKeyChecking=yes`（跟随系统
    known_hosts），未知主机失败关闭并给"先手动 ssh 一次"的补救；
    `accept-new` 作为显式可配档位并文档化风险。
  - 断连 = 传输死亡：走现有重建/复活预算；**在途命令与写入以"状态未知"
    失败，绝不重放**（现有语义直接适用）；只读 FS 操作可安全搭乘重建。
- 所有 argv 无 shell 拼接；主机别名来自配置白名单（§3.5），不接受模型
  临时指定的任意主机。

### 3.2 远端部署

复用 `nativeCacheScript` 的模式（stdin 流式写入、内容寻址缓存、digest 校验、
执行探针），新增 shell 脚本的同形部署：

- 缓存根：远端 `~/.cache/dsh-remote/agent/<sha256>/`（与 WSL 的
  `~/.cache/dsh-wsl/` 区分；最终命名随 §4 裁决）。
- shell agent：脚本内容已 digest 绑定，staged 到远端后由 HELLO 校验；
  不用 `sh -s` 注入——常驻 agent 的 stdin 属于协议。
- native：`uname -m` 选 packaged 二进制；static-musl 无 libc 依赖；
  远端内核需支持 user namespaces（bwrap 前提，与 WSL 同一检查）。
- 失败不缓存（现有 probe-cache 语义）：远端刚装好依赖，下一条命令即认可。
- 卸载/修复：doctor `--fix-owned` 的远端对应物只删本插件缓存目录；
  无 daemon、无端口、无 systemd 单元残留（scope 随会话结束清理，现有逻辑）。

### 3.3 workspace 坐标（关键决策）

Windows 宿主采纳 workspace 时要求宿主可解析路径（提案核对版本
0.2.1-rc.2；实现前对当前 pin 0.2.2-rc.5 复核）。三个方案：

**方案 A — 上游 RemoteWorkspace 描述符（目标形状）。**
[#10296](upstream/proposal-remote-workspaces.md) 落地后，workspace 携带
`{ scheme: "ssh", host, root, cwd }`，模型可见坐标即远端 POSIX，校验走配对
fs provider。这是唯一能消除"四方言"的方案，但**不作为依赖**（设计原则 5：
upstream-ready, not upstream-dependent）。

**方案 B — 本地 stub 目录句柄（推荐退路）。**

- picker 的 SSH 分支经远端常驻 agent 浏览目录（`find`，与 WSL 分支同形）；
  选中后在本地创建 stub 目录，如 `%DSH_HOME%/remote/<host>/<project>/`，
  内含标记文件 `.dsh-remote.json`（`host`、`remoteRoot`、创建时间）。
- workspace = stub 路径：宿主 realpath 校验通过（目录真实存在）；
  preset 采纳判定识别标记文件（扩展 [src/preset-choice.ts](../src/preset-choice.ts)
  的 `isWslUnc` 门）。
- **stub 是坐标，不是 I/O 路径**——与今天 UNC 的哲学完全一致：没有任何
  文件工具经 stub 读写；所有 provider 的坐标函数把 stub 映射为远端 POSIX。
- 模型可见 cwd 由现有 [src/cwd-prompt.ts](../src/cwd-prompt.ts) 适配器改写为
  远端 POSIX（扩展，不新发明机制）；姊妹 `cwd-prompt-tool` 适配器已于
  2026-12-01 随上游 Host-only 工作区契约移除。
- 代价（必须文档化）：
  - 继承四方言问题：`grep` 收到绝对 POSIX 路径仍会被宿主 win32 规范化
    （提案实测表中的 `C:\home\...` 症状）；GUI 标题/最近列表显示 stub 路径。
  - **`@` 补全需要自己的服务级 provider**：上游遍历走宿主 `node:fs`，只会
    走到空 stub——比 WSL 的 9p 慢走更糟。WSL 插件自 0.38.1 起的
    `file-reference-wsl` 行给出了形状：继承上游 `LocalFileReferenceService`，
    把 WSL 工作区改经插件 fs 检索；Remote-SSH 变体要在自己的 fs 上做同样的事，
    在此之前 `@` 补全不可用
    （[UPSTREAM-FILE-REFERENCE-SEAM](UPSTREAM-FILE-REFERENCE-SEAM.md)）。
  - stub 目录被用户删除 → 会话以命名错误失败关闭，给重建补救。

**方案 C — WSL 内 sshfs 挂载（否决为默认）。**
远端经 sshfs 挂到某发行版 `/mnt/ssh/<host>`，workspace 用现成 UNC 坐标，
realpath/`@` 补全可走（9p+sshfs，慢）。引入 sshfs/fuse 依赖与挂载生命周期，
违反"零额外原生依赖"的现状；仅列为 A 不可得且 B 的 `@` 限制不可接受时的备选。

**决策：B 为退路，A 为目标。** 坐标层实现为纯函数（扩展
[src/paths.ts](../src/paths.ts) 或新增 `remote-paths.ts`），A 落地时只换
坐标来源，provider 不动。

### 3.4 沙箱

- 同一份 `bwrapProfileArgs` 在远端组装；`read-only`/`workspace-write`/
  `danger-full-access` 语义不变；受限写入仍走每（目标、策略）一个的受限
  常驻 agent，内核强制，`FS_SANDBOX_DENIED` 方言不变。
- **`enforcement: partial` 不变**：远端虽无 WSL interop，但同用户 `/proc`、
  IPC 与进程权限路径仍在——与上游 Linux runner 同一诚实口径，禁止声称 full。
- `maskWindowsDrive`/`maskInterop` 在远端无对象（无盘符挂载、无 `/run/WSL`）：
  配置校验对 SSH 会话给出"无效键"警告，不静默忽略。
- `socketIsolation`（session-bus/strict）探针在远端跑；探针失败拒绝命令，
  不无遮蔽运行（现有失败关闭语义）。
- 远端无 bwrap → `SANDBOX_UNAVAILABLE` + 远端包管理器补救命令；
  `sandbox: false` 显式退出约束的语义不变。
- `writableRoots`：远端 POSIX 路径，`~` 在远端展开，物理目录检查在远端跑
  （复用 [src/writable-roots.ts](../src/writable-roots.ts) 的解析，检查边换传输）。
- 跨世界围栏：`FS_OUTSIDE_DISTRO` 的语义泛化为"目标属于另一个执行世界"
  （另一发行版**或另一主机**）；错误码保持不变以免破坏模型可见契约，
  消息点名主机，[ARCHITECTURE](ARCHITECTURE.zh.md) 错误码表同步更新措辞。

### 3.5 配置与 preset 装配

**单 preset 泛化（推荐）**：不复制第二份 260 行标准 preset
（[cordis.patch.yml](../cordis.patch.yml) 的 `preset-wsl`，约 324 行起）——
那会让 `preset:sync` 门禁维护两份上游快照。改为：

- preset id 保持 `wsl`（用户配置契约，[MIGRATION](MIGRATION.zh.md) 冻结政策），
  显示名更新为"标准模式（WSL / SSH）"；描述同步。
- `wsl-shell`/`wsl-fs` 行 id 保持（id patch 本就有陷阱，不改 id）；provider
  内部按坐标分派传输后端：distro UNC → WSL，stub 标记 → SSH。类名可保留
  （内部泛化），对外子路径导出不变。
- 新增配置块（minor，保持默认值；默认 **SSH 关闭**）：

```yaml
- id: wsl-shell
  name: 'dsh-plugin-wsl-env/shell'
  config:
    # …现有键不变…
    ssh:
      # 显式白名单；空 = SSH 禁用。只连接列出的主机。
      hosts: []            # 例: ["dev-vm", "build-server"]（ssh_config 别名或 user@host）
      sshPath: ssh.exe
      connectTimeoutMs: 15000
      serverAliveInterval: 15
      strictHostKeyChecking: true   # false = accept-new（文档化风险）
      agentBackend: auto            # 与 WSL 同义：native/shell/auto
      sessionSandbox: auto          # 远端 systemd 不可控，默认 auto 更诚实
      sandbox: true
      writableRoots: []
```

- **主机白名单是硬围栏**：SSH 是网络出口，WSL 没有的这个边界必须显式建立。
  防止提示注入诱导模型连接任意主机；白名单外主机在坐标解析层即拒绝。
  文档同时说明：沙箱不限制命令自身的网络出口（与 WSL 一致），`ssh other`
  写在命令里仍能跑——这是 partial 的一部分，不夸大。
- 主机来源只支持显式列表；读取 `~/.ssh/config` 的 Host 别名作为**候选展示**
  （picker/面板），连接仍要求白名单命中。不解析通配符执行。
- shell-env：SSH 会话贡献 `DSH_SSH_HOST`、`DSH_SSH_HOME`、`DSH_SSH_PORTS`
  （命名随 §4 裁决）；WSL 会话的 `DSH_WSL_*` 不变。端口快照复用
  [src/ports.ts](../src/ports.ts) 的远端执行。

### 3.6 GUI、picker 与诊断

- **picker**：分类根新增 "SSH hosts" 分支（与 Windows/WSL 并列），每个
  白名单主机一行；层级浏览经远端 agent；`kind: 'browse'` 不变（wire 协议
  只认 native/browse，第三种会废掉三个 Remote 动词——工程记录 §8 的教训）。
- **status 面板**：`/api/wsl-env/status` 扩展主机条目（路由名随 §4 裁决），
  每主机 quick/full doctor；已存结果缓存键从 distro 泛化为 target。
- **doctor 新增检查节**（远端）：`ssh.reachable`（BatchMode 握手）、
  `ssh.host-key`、`remote.uname`、`remote.bwrap`、`remote.systemd`/linger、
  `remote.findutils`、`remote.disk`、agent 缓存与 digest。verdict 契约
  （ready/blocked + 逐项补救）不变；[DIAGNOSTICS](DIAGNOSTICS.zh.md) 双语更新。
- **preflight**：SSH 会话开始时跑远端 quick 探测，警告经现有
  runtime-context 条目可见（不阻断）。
- **open-in-app**：现有 `vscode-remote://wsl+<distro>/<path>` 自然扩展为
  `vscode-remote://ssh-remote+<host>/<path>`（VS Code Remote-SSH URI），
  `ELECTRON_RUN_AS_NODE` 清理逻辑不变。
- **终端标题**：DEFAULT 条目标题的已知限制
  （[UPSTREAM-TERMINAL-TITLE](UPSTREAM-TERMINAL-TITLE.md)）同样适用，不新承诺。

### 3.7 安全边界（新增面）

- 远端主机是**可信计算基**：插件不防御恶意远端（与 VS Code Remote-SSH 同一
  信任模型）；[SECURITY](../SECURITY.zh.md) 增补远端威胁模型节。
- 凭据不经插件：无密码处理、无密钥读取；argv 与日志不含秘密。
- stub 标记文件被篡改 → 解析出的主机仍须命中白名单，否则失败关闭。
- 部署物 digest 绑定防过期/篡改（现有 HELLO 机制）；远端缓存目录 0700。
- 漏洞报告渠道不变（GitHub 私有漏洞报告）。

### 3.8 测试与验证

- **单测**（直接跑 `lib/*.js`，现有边界）：假 ssh 传输（复用假传输模式）；
  坐标映射纯函数；白名单围栏；BatchMode/StrictHostKeyChecking argv 断言；
  部署脚本 digest；断连时在途写"状态未知"、只读搭乘重建。
- **探针**：新增 `test/probe/ssh-*.sh`。**Tier 1 目标零云成本：Windows →
  WSL 内 sshd** 就是真实 SSH 路径，复用现有 VM 基线（19 项闭合套件的机器）；
  容器矩阵（现有 agent-containers job）加 sshd 腿覆盖非 Ubuntu 家族。
- **对拍**：agent 路 vs 一次性回退 parity（照抄 WSL probe 的三项）；
  受限/非受限 profile 的远端沙箱探针。
- **性能**：RTT 主导（WSL ~2ms → SSH 10–200ms）；FSB 批量帧已存在；
  GUI 预览预算须按远端重测，[PERFORMANCE](PERFORMANCE.zh.md) 新增 SSH 节，
  不沿用 WSL 数字。
- 覆盖率门槛 85/84/70 不变；[REQUIREMENTS](REQUIREMENTS.zh.md) 新增 SSH-*
  需求条目，每条承诺挂测试或探针。

### 3.9 分阶段与验收

| 阶段 | 内容 | 验收门 |
|---|---|---|
| S0 spike | ssh 传输 + 常驻 agent 在 WSL sshd 上握手；测量 RTT/吞吐 | go/no-go：协议 v7 在 ssh 上逐帧对拍通过；延迟数字记录 |
| S1 执行 | shell exec + 一次性回退 + 远端沙箱；坐标方案 B；preset 泛化 | 白名单内主机首命令在正确目录、沙箱下运行；白名单外拒绝；断连语义探针 |
| S2 文件 | fs substrate + 根平面路由 + GUI 预览 | 守卫写/版本校验/受限内核强制在远端逐项探针；预览预算重测 |
| S3 表面 | picker/面板/doctor/preflight/open-in-app | 每主机 verdict 闭环；`@` 限制文档化 |
| S4 发布 | 双语文档 + 需求矩阵 + 探针矩阵 + 迁移说明 | `pnpm test` + 覆盖率 + 闭合套件全绿；CHANGELOG/MIGRATION 更新 |

S0 是否决点：若 ssh 传输上的协议对拍失败且无法在现有生命周期内修复，
停止并记录，不进入 S1。

## 4. 改名评估

### 4.1 身份清单（已核对）

| 身份 | 位置 | 改名影响 |
|---|---|---|
| npm 包名 `dsh-plugin-wsl-env` | [package.json](../package.json)（第 2 行） | **安装/升级身份**。更新检查经宿主 `pluginManager.listVersions` 按包名委托（[src/update-check.ts](../src/update-check.ts) 的 `PACKAGE`，第 37 行）；旧安装永远看不到新包版本，无自动迁移 |
| profile bundles 引用 + 20 处子路径 | profile 的 `dsh.profile.bundles`；[cordis.patch.yml](../cordis.patch.yml) | 旧 profile 层指向旧包名；新包安装后旧层行解析失败 → 插件行被跳过。用户须删旧装新 |
| API 路由 `/api/wsl-env/{status,plugin-update,open-in-app}` | [src/status.ts](../src/status.ts)、[src/plugin-update.ts](../src/plugin-update.ts)、[src/open-in-app.ts](../src/open-in-app.ts) + [client.js](../client.js) | 包内契约（client 与 host 同包发布），可整体改，无外部消费者 |
| 缓存目录 `$DSH_HOME/cache/dsh-plugin-wsl-env/` | [src/status.ts](../src/status.ts)（约 86 行） | 只读诊断缓存，可弃置或一次性迁移 |
| `DSH_WSL_*` 环境变量 | [src/shell-env.ts](../src/shell-env.ts) | **模型可见契约**；提示词/脚本可能依赖。改名须双写过渡或保留 |
| `wsl_doctor` 工具 / `/wsl-doctor` 命令 | [src/wsl-doctor-tool.ts](../src/wsl-doctor-tool.ts)、[src/wsl-doctor-command.ts](../src/wsl-doctor-command.ts) | 模型/用户可见；保留旧名或别名过渡 |
| provider 标记 `Symbol.for("dsh-plugin-wsl-env/provider")` | [src/provider-marker.ts](../src/provider-marker.ts)（第 22 行） | 进程内身份，随包整体改，无外部影响 |
| preset id `wsl`、行 id `wsl-shell`/`wsl-fs` | [cordis.patch.yml](../cordis.patch.yml) | 用户配置契约；[MIGRATION](MIGRATION.zh.md) 冻结政策：移除需启动拒绝，语义变化需迁移说明 |
| locale 显示名 "WSL execution environment" | [locale/en.json](../locale/en.json)、[locale/zh.json](../locale/zh.json) | 纯展示，可自由改 |
| 运行镜像 `default-workspace/dsh-plugin-wsl` + 同步脚本 | [test/probe/sync-to-windows.sh](../test/probe/sync-to-windows.sh) | 仅开发侧 |
| GitHub 仓库名/URL、npm provenance | [package.json](../package.json) repository/homepage/bugs；各文档链接 | 仓库改名有 GitHub 重定向；**npm 包名无重定向** |
| `@deepseek-ai/*` peer 依赖 | [package.json](../package.json) | 不受影响 |

### 4.2 选项

**方案 A — 保留包名，泛化显示名（推荐基线）。**
locale 标题改为"Remote Linux environment (WSL + SSH)"一类；description/
keywords 增加 ssh/remote/linux；README/VALUE 更新定位。内部泛化
（target 抽象、坐标层）照常进行，与外部名解耦。
- 收益：零迁移成本；更新委托链、profile 引用、模型可见契约全部稳定。
- 代价：包名语义偏窄，发现性略差；"wsl-env"作为品牌名继续承载远程语义。

**方案 B — 改名（如 `dsh-plugin-remote-env` / `dsh-plugin-linux-env`）。**
可行，但是一次破坏性迁移，必须配套：
1. 旧名最后一版发布 deprecation 说明 + `npm deprecate` 指向新包；
2. 新包延续版本线（1.0 已取消，继续 0.x）；CHANGELOG/MIGRATION 写明
   "卸载旧包、安装新包、profile 层替换"的手动步骤；
3. 更新检查无法跨包名——旧用户不会收到任何升级提示，迁移公告只能走
   README/issue/旧版 deprecation 文本；
4. 宿主插件管理器无 rename/alias 动作（当前工具表面核实；上游是否支持
   包名迁移作为假设保留）；
5. `DSH_WSL_*`、`wsl_doctor`、preset id 保留旧名或双名过渡，避免二次破坏；
6. 仓库改名用 GitHub 重定向；文档链接批量更新。
- 收益：名实相符，远程品牌一次到位。
- 代价：全体用户手动重装 + 文档/链接/脚本 churn；**应在 SSH 首发时一次完成**，
  避免"先改名后加 SSH"或"先加 SSH 后改名"的两次迁移。

**方案 C — 独立兄弟插件 `dsh-plugin-ssh-env`（否决）。**
根平面行（`fs-routing`、`subprocess`、picker）只能有一个所有者；两个插件
disable/insert 同一批随包行会相撞。共享核心需要发布独立 core 包（打破
当前单包形态）或复制代码（违背逐字节对拍门禁）。不推荐。
注意与方案 D 的区别：C 是两个**独立组合的完整插件**争抢同一批行；
D 是**单一组合所有者 + 内部能力分层**，不相撞。

**方案 D — Extension Pack / monorepo 重构（保留包名作为集成入口）。**

借鉴 VS Code Remote Development 的**打包形状**：`dsh-plugin-wsl-env` 保留
名称，作为集成/pack 入口；核心机制与各后端拆为成员包，形成一组。与 VS Code
的关键差别：DSH 没有稳定的 remote-authority/resolver 接缝，根平面行只能有
一个所有者——因此成员是**能力包**（提供 provider 工厂与机制），不是可独立
安装、独立组合的完整插件；组合所有权归 pack。

已核对的安装事实（2026-11-30，本机 profile 与 [test/e2e/install.sh](../test/e2e/install.sh)）：

- profile 以 `dsh.profile.bundles` + `dependencies` 记录 bundle：desktop
  profile 从 registry 安装 `dsh-plugin-wsl-env: 0.31.0`，探针 profile 用
  `link:` 指向 Windows 运行镜像。`plugin add` 是本地 pnpm 调用——**常规
  dependencies 随包由 pnpm 解析**，pack 可以经 dependencies 带入成员。
- 宿主严格校验插件的 `@deepseek-ai/*` peer 声明（0.2.2-rc.1 起）；成员包
  应不声明第三方 peer，或保持与宿主一致。宿主是否对非 bundle 的依赖包也做
  peer 校验：假设，D2 前复核。
- link 模式镜像按设计不带 `node_modules`，只投影 peer（[ARCHITECTURE](ARCHITECTURE.zh.md)
  运行时镜像节）——成员独立发布（D2）时开发镜像须逐成员 link + 同步；
  单一发布产物（D0/D1）不改变现有工作流。

分三档推进：

- **D0 内部分层（现在做，零迁移）**：`src/` 重组为 core（peer-free 机制：
  paths、agent-protocol、bwrap、fsio-text、probe-cache 等）、backends
  （`wsl.ts` / 新增 `ssh.ts` + target 事实）、providers（peer-bound 服务
  实现）、integration（patch、preset、面板、doctor、client）。新增 import
  边界门禁（core 不得导入 peer 或 backend）。单包（运行时依赖正常声明）、镜像不变。
  §3.1 的 target 抽象就是 D0 的第一步；边界与
  [晋升包](upstream/promotion-pack.md) 已记录的 `packages/wsl/*` 拆分对齐，
  将来晋升直接搬包。
- **D1 monorepo 单产物**：pnpm workspace 拆 `packages/*`（core /
  remote-wsl / remote-ssh / providers / integration），各包独立 manifest、
  `exports`、测试与 `lint:build`；发布的 integration 产物**打包成员代码**，
  保持单 tarball 安装。发布仍单 tag；覆盖率、
  peer-canary、style 门禁按包拆分或聚合。
- **D2 成员独立发布（条件触发）**：core 与 backend 发布到 npm，integration
  以 dependencies 带入（pnpm 解析，形状已核对）；版本 lockstep，pack 钉死
  成员版本。代价：发布顺序先成员后 integration；开发镜像多 link；
  `updateBundle` 是否连带更新依赖、宿主对依赖包的 peer 校验均须复核。
  触发条件：上游接受晋升，或出现"独立安装 SSH"的真实需求**且** resolver
  接缝就位——否则独立安装的成员是降级体验（无根路由、无 picker）。

命名：integration 保持 `dsh-plugin-wsl-env`；成员建议 `dsh-remote-core` /
`dsh-remote-wsl` / `dsh-remote-ssh`（或加 scope）；仓库可只增 `packages/`
不改名，或改名 `dsh-remote`（GitHub 重定向）。preset id、行 id、
`DSH_WSL_*`、`wsl_doctor` 全部不变——用户零迁移。

与 VS Code Remote Development 的对照：

| VS Code Remote Development | 本插件方案 D |
|---|---|
| extension pack 是空壳，成员各自独立安装 | pack 是集成入口，成员是能力包；单一组合所有者 |
| 每个成员对稳定核心 API 注册 resolver | 无此接缝；根平面行由 pack 接管，成员提供工厂 |
| 每窗口只激活一个 remote authority | 环境跟随坐标，多目标单进程并存（现有多 distro 路由已更强） |
| 成员可独立使用 | resolver 接缝就位前成员不可独立组合（降级：无根路由/picker） |

### 4.3 推荐

- **命名默认 A**（保留包名）：npm 改名的迁移成本（无自动迁移、委托链断裂、
  profile 失效）大于语义收益；显示名与描述足以承载"远程"定位。
- **结构推荐 D 路径**：D0 可独立推进（target 抽象即第一步，不再绑定 SSH），
  D1 与晋升包工作对齐，D2 等触发条件。这以零用户迁移满足"保留名称、形成一组"。
- **B 与 D 互斥**：采用 D 后无需改 npm 名；若仍想要远程品牌，可改仓库名
  （GitHub 重定向）而 npm integration 名不变。B 仅在维护者明确放弃 D 时
  与 SSH 首发绑定执行。
- **C 否决**（独立兄弟插件争抢根平面行）。
- 无论 A/B/D：内部命名（target 抽象、缓存目录、新 env 变量）现在就按
  "remote" 语义设计，避免将来二次重构；`DSH_WSL_*` 与 `wsl_doctor` 保持稳定。

## 5. 风险与开放问题（实现前复核）

| 项 | 性质 | 处理 |
|---|---|---|
| #10296 / #10260 上游状态 | **2026-11-30 已核对：未落地** | #10296 无维护者回应；master workspace 路径契约不变；详见 §7。坐标方案 B 不受影响 |
| workspace 采纳校验行为（0.2.2-rc.5） | 2026-11-30 已核对 master 与 rc.5：契约不变（§7） | pin 移动时于 S0 复核 `fullyQualifiedWorkspacePath`/`realpathNormalize` |
| Windows OpenSSH 客户端能力（ControlMaster、版本碎片） | 假设：无 ControlMaster | 设计不依赖它；S0 实测 ssh.exe 版本矩阵 |
| 远端 bwrap/userns 可用性 | 云镜像常缺 | 失败关闭 + bootstrap 补救；COMPATIBILITY 增补远端矩阵 |
| SSH RTT 主导延迟 | 10–200ms vs WSL ~2ms | S0 测量；FSB 批量已有；预览预算重测后再承诺 |
| `@` 补全在方案 B 下不可用 | 硬限制 | LIMITATIONS 显式记录；接缝落地触发接线 |
| 端口转发（dev-server 预览） | deferred | 本地转发会开监听 socket，与"零监听端口"原则冲突；须单独裁决后再设计 |
| 远端主机时钟/编码/locale 差异 | 未测 | doctor 增补检查；UTF-8 假设与 WSL 同口径 |
| pack 成员依赖解析 / `updateBundle` 连带更新 / 非 bundle 包 peer 校验 | 前者已核对（pnpm 随包解析 dependencies）；后两者未验证 | D2 前复核；D0/D1 不受影响 |

## 6. 待维护者裁决

SSH 相关裁决点（原 1/2/4/5/7/9）随 §10 决定**作废**。仍开放：

- **命名与结构**（原 3）：A（保留包名——SSH 取消后 `dsh-plugin-wsl-env`
  重新名实相符，A 更明确）+ D0→D1→D2（可选，服务可维护性/晋升）？
  成员命名？仓库是否改名？
- **D2 触发条件**（原 6）：是否写入路线图作为成员独立发布门槛？
- **doctor 观察项**（原 8，改）：environment 挂载检测作为 **WSL 保护项**
  （非 SSH 开发）何时落地？

## 7. 上游进展核对（2026-11-30，已验证）

核对来源：上游 master 分支源码与架构笔记、npm registry、本机 0.2.2-rc.5
桌面 bundle（经 Electron-as-node 读取 asar）。

| 项 | 状态 | 证据 |
|---|---|---|
| #10296 RemoteWorkspace 接缝 | **未落地，无维护者回应**。2026-10-19 发起，仅 1 条评论——作者本人 2026-11-14 的插件更新通告；无 answered 标记 | [discussion #10296](https://github.com/deepseek-ai/deepseek-harness/discussions/10296) |
| workspace 路径契约 | master `paths.ts` 仍是 `fullyQualifiedWorkspacePath` + 宿主 `realpathNormalize`；随包 dsh-workspace 0.2.2-rc.5 无 `RemoteWorkspace`/`environmentResolver` 符号 | [master paths.ts](https://github.com/deepseek-ai/deepseek-harness/blob/master/packages/workspace/workspace/src/paths.ts) |
| session environment resolver（晋升地图第 3 项） | **仍无正式接缝**。preset registry 以 `selectedDefault` 解析默认，不按坐标；`createSession` 包装仍是必需 | [declarative-agent-presets 笔记](https://github.com/deepseek-ai/deepseek-harness/blob/master/.agents/notes/implemented/architecture/2026-09-18-declarative-agent-presets.md) |
| `packages/ssh` 家族 | 成熟（ssh / ssh-helper-runtime / fs-ssh / subprocess-ssh / sandbox-ssh），**仍 POSIX-only 本地端**，无 Windows transport；不在桌面 bundle | [ssh README](https://github.com/deepseek-ai/deepseek-harness/blob/master/packages/ssh/README.md) |
| **`ctx.environments`（新方向）** | 实验包 `dsh-environment` + `environment-ssh` 已实现（笔记 2026-11-04 / 11-23 / 11-26）：工具把自包含 JS 函数发到远端 daemon（node:vm worker 池）执行，SSH transport 跑 `daemon.js serve --stdio`，严格 host key 校验，无监听端口。**尚无随包工具消费**；远端代码绕过 `ctx.sandbox`。npm：latest 0.0.1-rc.1、next 0.0.1-rc.2、alpha 0.2.3-alpha.3；**三个 provider 的 npm latest 均为 0.2.3-alpha.3**。**0.2.3-alpha.3 桌面 release 已发布**（本机 rc.5 未升级）；API 随 release 发布为实验性、需显式组合，**默认桌面组合不挂载、tag README 明言无随包工具消费**（见[重构设计 §2.4](ENVIRONMENT-WSL-REFACTOR.zh.md)）。**影响评估见 §8，SSH 投资重排见 §8.5** | [environment 笔记](https://github.com/deepseek-ai/deepseek-harness/blob/master/.agents/notes/implemented/architecture/2026-11-04-environment.md) |
| workspace-files 的远程铺垫 | 2026-11-20 笔记：root 外目录链接按 `displayPath` 下降判定，明言"SSH backend relays from the remote host"——GUI 文件服务在为远程 backend 铺路（利好本插件根路由） | [笔记](https://github.com/deepseek-ai/deepseek-harness/blob/master/.agents/notes/implemented/architecture/2026-11-20-workspace-directory-links-outside-root.md) |
| workspace-root 契约变化 | 2026-11-03 笔记：模型面 `working_directory` 工具与 delegation `cwd` 参数移除；`dsh-working-directory` 拥有可移动目录；新增 `registerWritableRoot` host-plugin 接缝。相关包已在 rc.5 bundle——**本插件须跟踪的 peer 契约变化**（PEER-PARITY/canary），与 SSH 无关但影响 cwd-prompt-tool 与 writableRoots | [笔记](https://github.com/deepseek-ai/deepseek-harness/blob/master/.agents/notes/implemented/architecture/2026-11-03-session-workspace-root.md) |
| 社区 SSH 插件 | 至少 4 个已发布：januory/dsh-remote-workspaces（SFTP + ssh2 exec）、mingtxin/dsh-remote-workstation（SFTP + **本地锚点目录**——独立佐证方案 B）、Yan-Zero/dsh-remote-ssh（工具路由 + 远端 harness 隧道）、@greatbaby/dsh-fleet（完整远端 harness）。未见远端侧 bwrap 等价命令沙箱 | [januory](https://findharness.com/zh/plugins/januory-dsh-remote-workspaces)、[mingtxin](https://findharness.com/zh/plugins/mingtxin-dsh-remote-workstation)、[Yan-Zero](https://www.dshplugin.store/plugin/Yan-Zero/dsh-remote-ssh)、[fleet](https://www.npmjs.com/package/@greatbaby/dsh-fleet) |

**对本设计的含义**：

1. 方案 A（上游接缝）仍阻塞；**方案 B（stub 句柄）是今天唯一可落地的
   无接缝路径**，社区锚点目录实践独立佐证其形状。
2. `ctx.environments` 是上游自己的远程执行方向，但属于**工具 I/O 函数投递**
   层，不是 provider 执行世界，且绕过沙箱——不替代也不冲突于本设计的
   provider 级 + bwrap 路径；列为观察项，若将来随包消费并暴露 provider
   接缝再评估对齐。
3. D2 触发条件不变；D0 分层不受上游进展影响，可立即推进。
4. workspace-root 契约变化建议另开 PEER-PARITY 核对，不混入 SSH 工作项。

## 8. environment 家族影响评估（2026-11-30，已核对）

对象：上游实验性 `ctx.environments` 家族——`dsh-environment`（registry）、
`dsh-environment-ssh`（单主机）、`dsh-environment-ssh-config`（OpenSSH 别名
发现）、`dsh-environment-local`（本地受管 Node 进程）；三篇笔记：
[2026-11-04 函数 I/O 与 origin 回调](https://github.com/deepseek-ai/deepseek-harness/blob/master/.agents/notes/implemented/architecture/2026-11-04-environment.md)、
[2026-11-23 transport 拥有进程](https://github.com/deepseek-ai/deepseek-harness/blob/master/.agents/notes/implemented/architecture/2026-11-23-environment-transport-process-ownership.md)、
[2026-11-26 runner 按调用选 handle](https://github.com/deepseek-ai/deepseek-harness/blob/master/.agents/notes/implemented/architecture/2026-11-26-environment-runner-selects-handle.md)。
状态：implemented（master），实验性、需显式组合；**不在 0.2.2-rc.5 桌面
bundle，无随包工具消费**。（2026-10-12 headless-environment-auth 笔记说的是
凭据存储，与本家族无关，不在此评估。）

### 8.1 契约要点

| 要点 | 内容 |
|---|---|
| 执行单元 | 工具把自包含 JS 函数源码投递到远端 daemon，node:vm worker 池执行；origin RPC 回调宿主状态；结果经 zod 校验 |
| transport 契约 | provider 经 `ctx.environments.register({handle, displayName}, transport)` 注册；**transport 拥有进程启动/关闭/持久化**；registry 拥有协议与每注册一条缓存连接 |
| 进程模型（11-23） | 每连接一个新 `daemon.js serve --stdio` 进程；无驻留 listener、无 socket 命名/权限/启动锁；断连在途 run 以未知结果失败、**绝不重放** |
| handle 选择（11-26） | runner 第一参数是 handle，按调用解析注册——支持 `read(filename, host)` 式逐调用选环境；definition 只哈希 `[source, methods]`，与 handle 无关 |
| 部署 | 单文件 dependency-free daemon bundle；远端需 Node `^24.22.3 \|\| >=26.13.1`；SSH stdin 上传 + digest 校验 + 目录锁 + hardlink 原子发布；只自动升级识别出的旧版，新版/不识别的失败关闭 |
| host key | `ssh -G` 读有效配置；已知 key 严格校验，变更永不自动重信；未知 key 经 accept-new 取到临时文件，须 pinned fingerprint 或人工 `confirm`；自管 knownHostsFile（`$DSH_HOME/state/environment-ssh/`），不动用户自己的 known_hosts |
| 显式限制 | **执行进程不是沙箱**：fs/exec 不应用会话沙箱策略（含 local provider）；无远端进程监督（网络断连未报告时 exec 组残留、SIGKILL daemon 留孤儿）；无心跳；远端登录 stdout 会污染协议通道 |

### 8.2 与本插件的异同

**收敛（相互佐证，可直接借鉴）**：

- transport 拥有进程 + stdio 通道 + 每目标一条缓存连接 ≈ 本插件 agent-shared
  单例与传输注入；
- 断连"状态未知、绝不重放" ≈ `AgentRequestStateUnknownError` 语义；
- digest 绑定部署物 + 内容寻址缓存 ≈ HELLO digest + `nativeCacheScript`；
- 严格 host key + 人工信任确认 ≈ §3.1 设计；其 `ssh -G` + accept-new 临时取
  key + pinned/confirm 流程比本草案更完整，**S1 直接借鉴**；
- 能力包 + 薄 provider 的家族形状 ≈ 方案 D 分层（上游先例）；
  environment-ssh-config 的别名发现（不评估 `Match exec`、文件变更重读、
  懒连接）与 §3.5 候选展示设计一致。

**分歧（本插件的差异化，保持）**：

| 维度 | ctx.environments | 本插件 |
|---|---|---|
| 执行单元 | JS 函数投递（工具 I/O 层） | shell 命令 + FS 帧（provider 执行世界） |
| 沙箱 | **显式绕过 ctx.sandbox** | bwrap fail-closed，受限写内核强制 |
| 远端依赖 | Node 24/26 + 单文件 daemon | POSIX sh + coreutils（shell agent）或 static-musl 二进制（native），零 Node |
| 进程监督 | 无远端监督，孤儿风险 | systemd scope + 租约 + die-with-parent |
| workspace 身份 | 不涉及（handle 不透明，工具自选） | 坐标路由 + stub 句柄（方案 B） |
| 序列化 | node:v8 结构化克隆（Node 版本耦合，24/26 同格式） | 行协议 + base64（版本无关） |

### 8.3 影响与行动

1. **现行 WSL 线：零即时影响。** 实验包不在桌面 bundle，bash/文件/PTC 仍走
   `ctx.fs`/`ctx.subprocess`；provider 接管仍是唯一活路径。不加依赖、不重写。
2. **SSH 设计（S0–S4）：不依赖、可借鉴。** S1 的 host-key 信任流与远端部署
   原子安装直接借鉴 environment-ssh 的已验证模式（`ssh -G`、accept-new 临时
   取 key、pinned/confirm、目录锁 + hardlink 发布、登录 stdout 污染防护）；
   本设计的 BatchMode/scope/lease 选择被其限制清单反向佐证。
3. **战略机会（条件触发，现在不做）**：registry 的 transport 契约开放。若
   将来随包工具消费 `ctx.environments`，本插件可注册 **WSL/SSH confined
   transport**——把 daemon 包在 bwrap + systemd scope 里启动，补上其显式
   缺失的沙箱与监督，成为"受限环境 provider"。代价：远端 Node 前提、
   node:v8 版本耦合。触发条件：桌面组合挂载 registry 且有工具消费。
4. **安全风险（须监控）**：若未来随包工具经 environments 在 WSL 会话里写
   文件，写入将**绕过本插件的 bwrap 围栏**——对用户是安全回归。doctor 增补
   观察项：检测组合是否挂载 dsh-environment；挂载且无 confined transport
   时告警（不阻断）。peer-canary/PEER-PARITY 跟踪 dsh-environment 进入桌面
   bundle 的版本。
5. **preset 接缝的远期影响**：11-26 的逐调用 handle 选择意味着工具可不经
   会话 preset 直接选环境——auto-preset/createSession 包装的覆盖面将来可能
   收窄；届时坐标路由需映射到 handle 选择（每 distro/host 一个 handle）。
   现在无消费者，不动。
6. **方案 D 佐证**：environment 家族（registry + ssh + ssh-config + local）
   正是"能力包 + 薄 provider"形状，D0/D1 分层与上游同构。

### 8.4 裁决点（并入 §6）

- 是否把"confined environment transport"列为远期工作项（触发条件见 8.3）？
- doctor 的 environment 挂载观察项是否随 SSH S3 一起落地？

### 8.5 SSH 投资重排：官方 SSH environment 是活跃事实（2026-11-30 修正）

修正前述口径：官方**确实在做 SSH environment**，且不是远期设想——
`dsh-environment-ssh` / `-ssh-config` / `-local` 三个 provider 的 npm
**latest 均为 0.2.3-alpha.3**；**该版本已是发布的桌面 release**（本机
0.2.2-rc.5 未升级），11 月一个月内三篇架构笔记迭代。但默认桌面组合不挂载
registry、无随包工具消费（[重构设计 §2.4](ENVIRONMENT-WSL-REFACTOR.zh.md)）。
其 transport
经 `ctx.subprocess` spawn ssh，源码未见 POSIX 宿主限制——**Windows 宿主
可用性待 S0 实测，但无结构性障碍**。因此"官方没有 Windows SSH 动作"过强：
准确表述是官方没有 Windows SSH **provider 家族**（packages/ssh 仍
POSIX-only），但 **environments-ssh 路线是官方、已发布、宿主无关的**。

**风险重估**：SSH 部分的商品化风险**高于且近于** WSL 部分。S0/S1 计划自建
的 ssh 传输/信任/部署层，与官方已发布、快速迭代的实现重叠；若官方把随包
工具迁到 environments runner（11-26 逐调用 handle + "Session-selected
host" 已是铺垫），provider 级 SSH 世界可能被绕过。WSL 侧官方无
environment-wsl provider，近期无竞争。

**两个集成形状（须裁决）**：

- **形状 1（互补，顺势）**：本插件注册 confined environment transport
  （bwrap + scope 包官方 daemon）；SSH 到达 = 官方 environments-ssh +
  本插件 confinement + 坐标/身份 + onboarding。骑官方动量，不重复造传输。
  前提：桌面组合挂载 registry 且有工具消费。
- **形状 2（provider 世界，逆势）**：继续自建 provider 级 SSH（bash/文件/
  终端全会话世界 + 沙箱 + stub 身份）。这是今天唯一"打开远端项目并工作"
  的完整体验（environments 尚无随包工具消费），但与官方动量平行，重复
  投资风险高。

**诚实的协议区别**：environments 协议（node:v8 函数投递）≠ agent v7
（shell 命令 + FS 帧）。**组合官方 environments-ssh 并不直接给出会话级
bash/文件世界**——它给的是工具 I/O 函数执行。两层不可互替；形状 1 的价值
随官方工具消费增长，形状 2 的价值在官方未覆盖会话世界时存在。

**S0 重排**：先实测 (a) environment-ssh 在 Windows 宿主的可用性；
(b) 0.2.3 桌面线是否组合 registry/provider、是否有工具消费。据此裁决
形状 1/2 投资顺序，再决定是否自建 provider 级 SSH 传输。

**推荐**：优先形状 1（confined transport）+ WSL 深度；provider 级 SSH
（形状 2）列为条件触发——仅当官方长期不覆盖会话级远程世界、且用户需要
"打开远端项目"的完整体验时投入。§3 的 provider 级 SSH 设计保留为形状 2
预案，不立即执行。

## 9. 官方实现风险：会不会白做

结论：**风险真实，但结构是"薄适配器退役 + 深资产可转移/可上游"，不是整体
白做**；且截至今日没有官方做 Windows+WSL 的迹象。缓解靠定位（上游候选/
互补者/平台化），不靠赌官方不做。

### 9.1 官方立场（2026-11-30 已核对）

- 上游 `packages/` **无 wsl 目录**；ssh 家族明言 POSIX host → POSIX remote，
  限制节写 "**No Windows endpoint**, automatic provisioning, reconnect or
  replay is supplied"——是限制，不是决定（[dsh-ssh README](https://github.com/deepseek-ai/deepseek-harness/blob/master/packages/ssh/ssh/README.md)）。
  **但这仅指 provider 家族**：官方 environments-ssh 路线宿主无关、已发布
  于 0.2.3 alpha 线（§8.5）——"官方不做 Windows SSH"不成立。
- #10296（Windows 远程 workspace 接缝）发起 6 周无维护者回应（§7）。
- 官方唯一活跃的远程新方向是 `ctx.environments`（实验、Node daemon、
  **绕过沙箱**、无消费者）——与本插件 provider 级 + bwrap + 零 Node 是
  不同取舍（§8）。
- workspace-files 在为远程 backend 铺路（displayPath 下降判定），说明官方
  GUI 层在准备远程，但执行世界 provider 层没有 Windows 实现。

### 9.2 资产贬值分析

| 资产 | 官方 WSL/SSH 落地后 | 性质 |
|---|---|---|
| createSession 包装、cwd-prompt 适配器、stub 坐标（方案 B） | 被正式接缝取代而退役 | **薄适配器，本就设计为可弃**（UPSTREAM-PROMPT-ADAPTERS、晋升地图第 3 项已标最脆弱） |
| agent 生命周期、协议 v7、bwrap fail-closed、fs substrate 守卫、scope/lease | 与官方 ssh 家族同构，可整体并入 | 深资产；promotion-pack 已规划 `packages/wsl/*` |
| doctor/onboarding 闭环、探针/VM 验证体系、兼容矩阵、双语文档/需求追溯 | 官方短期难做到同等验证纪律 | 差异化 + 可转移 |
| 多目标坐标路由、诚实 partial 沙箱口径 | 官方若走 environments 路线，沙箱正是其缺口 | 互补位（§8.3 confined transport） |

### 9.3 三条"不白做"路径

1. **上游候选而非平行竞争者**：promotion-pack/RFC/接缝提案已就位；官方若
   决定做 Windows WSL，推动本插件成为 `packages/wsl` 实现。被官方采纳 =
   资产变现，不是白做。
2. **互补位**：官方若走 environments 路线（当前唯一活跃方向），本插件做
   confined environment provider（bwrap + scope 包 daemon），补其显式缺失
   的沙箱与监督——互补而非零和。
3. **平台化（方案 D）**：core/agent/sandbox/doctor 是后端无关能力包；即便
   WSL 到达被商品化，资产在 SSH、容器与未来后端上复用。

### 9.4 观察触发器与转向预案

| 信号 | 动作 |
|---|---|
| `packages/wsl` 出现 / #10296 获维护者回应 / ssh 家族加 Windows transport | 加速晋升合并；独立 SSH 表面投资暂停，转向沙箱深度 + onboarding |
| environments provider 已发布于 0.2.3 alpha 线（latest=0.2.3-alpha.3）；观察桌面组合挂载 + 工具消费 | 挂载且有消费：落地 §8.5 形状 1 confined transport + doctor 监控，暂停形状 2 provider 级 SSH；长期无消费：形状 2 仍是唯一完整远程体验 |
| 官方发布带沙箱、onboarding 完善的成熟 Windows+WSL/SSH | 独立存在价值收缩——转上游维护或企业验证/合规 niche |

### 9.5 诚实告诫

若官方做出**带沙箱、onboarding 完善**的成熟 Windows+WSL/SSH 体验，插件的
独立存在价值确实会收缩。缓解不是赌官方不做，而是：投资集中在接缝无关的
深资产、薄适配器保持可弃、晋升通道保持打开。当前设计已按这三条执行
（方案 B 纯函数坐标层、D0 分层、promotion-pack）。

## 10. 裁决记录（2026-11-30，维护者决定）

- **SSH：not planned。** 理由：官方 `dsh-environment-ssh` / `-ssh-config` /
  `-local` 已发布于 0.2.3-alpha.3（下一个桌面线）、宿主无关、11 月三篇笔记
  快速迭代（§7 / §8.5）——充分证明官方在做 SSH，自建无必要。**形状 1
  （confined transport）与形状 2（provider 级 SSH 世界）均不再作为功能
  推进**；§3 设计存档，触发条件变化时再议。
- **保留防御性观察（非 SSH 开发，属 WSL 保护）**：doctor 检测组合是否挂载
  dsh-environment——挂载且无 confined transport 时告警，防 WSL 会话写入
  绕过 bwrap 围栏（§8.3 第 4 项）；peer-canary / PEER-PARITY 跟踪 environment
  进入桌面 bundle 的版本（§9.4）。
- **仍开放**：WSL 深度（官方无 environment-wsl provider，近期无竞争）；
  方案 D 分层（可选，服务可维护性与晋升，不再是 SSH 前提）；改名评估
  （§4——SSH 取消后包名重新名实相符，方案 A 保留包名更明确）。
- **工作不白做**：SSH 调研产出上游全景（§7 / §8）、pack 与改名评估（§4）、
  官方风险预案（§9）；target 抽象思路仍可用于 WSL 内部整理与晋升包。
- **后继设计**：[基于官方 environment provider 的 WSL 重构与上游收纳](ENVIRONMENT-WSL-REFACTOR.zh.md)
  （2026-11-30 提案）——Layer B environment-wsl 承接 confined transport
  方向，作为上游收纳滩头。

## 参考

- [远程工作区提案](upstream/proposal-remote-workspaces.md)（#10296，WSL+SSH 的 POSIX 身份）
- [晋升地图](upstream/promotion-map.md)（与 `packages/ssh` 家族的同构映射）
- [晋升包](upstream/promotion-pack.md)（`packages/wsl/*` 拆分布局，方案 D 的边界依据）
- [UNC 校验问题](upstream/issue-unc-validation.md)（#10260）
- [架构](ARCHITECTURE.zh.md)、[根文件系统路由](root-fs-routing.md)
- [ADR 0001 会话级沙箱](adr/0001-session-scoped-sandbox.md)、[ADR 0002 原生 agent](adr/0002-native-agent.md)
- [Agent protocol v7](AGENT-PROTOCOL-V7.md)
- 上游 environment 家族：[dsh-environment README](https://github.com/deepseek-ai/deepseek-harness/blob/master/packages/experimental/environment/README.md)、[environment-ssh README](https://github.com/deepseek-ai/deepseek-harness/blob/master/packages/experimental/environment-ssh/README.md)（§8 契约依据）
- [价值说明](VALUE.zh.md)（与 Remote-SSH 的现有对照）
- [迁移政策](MIGRATION.zh.md)、[限制](LIMITATIONS.zh.md)
