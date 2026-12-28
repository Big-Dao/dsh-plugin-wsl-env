# dsh-plugin-wsl-env 价值说明

[English](VALUE.md)

本文回答一个核心问题：**在 Windows 上用 DeepSeek Harness 开发 WSL 项目，为何值得安装本插件。**
具体功能、安装方法与逐项说明见 [README.zh.md](README.zh.md) 和 [ARCHITECTURE.zh.md](ARCHITECTURE.zh.md)，本文聚焦收益、代价与适用边界。
文中每项主张均指向仓库内可核验的证据；初版基线为 v0.22.0（2026-11-08），并经 2026-12-06 核对（补充 `inotify` 监视、父目录 `fsync` 与 R1–R33 需求数）。

> **一句话定位**：将 WSL 2 发行版接入为 DSH 会话的原生执行环境——命令、文件、终端与目录选择器均在发行版内完成，同时保留 DSH 权限模型与 `bubblewrap` 沙箱，且不在发行版内部署服务或开放端口。

## 1. 没有它时，三处错位

DSH 是 Windows 桌面应用，项目在 WSL 的 ext4 里。不做集成，三件事会同时错位：

| 错位 | 具体表现 | 后果 |
|---|---|---|
| 位置 | 应用只认 `\\wsl.localhost\<distro>\...`，工具却期待 `/home/...` | 路径要来回翻译；9p 共享在大量小文件时明显慢；符号链接与权限位经过共享层后不再保真 |
| 环境 | 命令在 Windows 侧执行 | 发行版的 `PATH`、`nvm`、`cargo`、`pyenv`、rc 配置、原生 `rg` 都用不上；脚本要么找不到解释器，要么静默用了另一个二进制 |
| 安全 | Windows 沙箱的受限令牌到不了 WSL（`wsl.exe` 返回 `Wsl/E_ACCESSDENIED`） | 「能操作 WSL」和「命令有边界」通常只能二选一 |

现成的方案各有代价：直接将 CLI 安装到 WSL 内最简单，但 DSH 是桌面应用，无法直接运行在发行版中；桌面远程（VS Code Remote-WSL、ZCode 等）生态成熟，但需在发行版中部署服务目录、监听端口，且命令无沙箱隔离；若不做集成，则会同时遭遇上述三处错位。
本插件覆盖了这三种方案之外的组合：**桌面应用留在 Windows，执行环境迁入发行版，沙箱边界留在命令外部。**

## 2. 六条价值

### 价值一：第一条命令就在正确的环境里

**机制。** 会话打开发行版目录时，`auto-preset` 自动绑上 `wsl` preset；`wsl-shell` 用发行版配置的登录 shell（不写死 bash）执行 `wsl.exe --exec <shell> -lc <cmd>`。`PATH`、版本管理器、rc 文件因此全部生效。

**可感知的差别。** 不需要先 `source` 什么，也不需要把 `nvm`/`pyenv` 的路径手工告诉模型。模型说「跑一下测试」，用的就是你在那个终端里会用的 `node`、`pnpm`、`cargo`。第一条命令已经是对的，不存在「先热身一条命令把环境带起来」。

**证据。** [README「使用」](README.zh.md#使用)；`test/shell.test.mjs`、`test/preset-choice.test.mjs`；`pnpm run probe:sandbox-shell`。

### 价值二：文件是发行版的真实文件

**机制。** 读、写、搜索都经常驻 agent 落在 ext4 上：原生符号链接、原生 mode 位、发行版自己的 `rg`。GUI 文件树与预览同样由发行版内部提供。搜索参数逐字转发给发行版的 `rg`，结果、输出格式、退出码都是 rg 自己的，且遵守该目录的 `.gitignore`。

**可感知的差别。** `chmod +x`、`ln -s`、git hook、按内容分发的工具，行为与 Linux 主机一致；`glob`/`grep` 不再跨 9p 慢桥，也不再用 Windows 侧那份 rg 去读 Linux 目录。文件夹里的 `/home/you/x` 与 GUI 里的 `\\wsl.localhost\ubuntu\home\you\x` 是同一个文件，不是副本。

**证据。** [ARCHITECTURE「文件系统 substrate」](ARCHITECTURE.zh.md#文件系统-substrate)、[LIMITATIONS.zh.md](LIMITATIONS.zh.md)；`test/search-route.test.mjs`、`test/search-exec.test.mjs`、`test/fs-substrate.test.mjs`；`pnpm run probe:substrate`（8/8）。已知边界见第 4 节：新文件 0600 权限、含反斜杠文件名限制、`inotify` 优先 / 轮询回退的文件监视策略。

### 价值三：默认启用沙箱，缺失即显式拒绝

**机制。** 会话内的受限命令均运行在同一个 `systemd` user scope 下的 `bubblewrap` 挂载隔离环境中（共享会话内后台进程、真实 `/tmp` 与 `ps` 视图），并在会话结束时销毁该 scope；三档权限（`read-only` / `workspace-write` / `danger-full-access`）逐级生效；文件写入遵循同一权限策略，且受限模式下的写入还会受到 `bwrap` 内核层二次拒绝。缺少可用 `bwrap` 时，命令直接返回 `SANDBOX_UNAVAILABLE`，不降级为无沙箱执行。

**可感知的差别。** 受限命令和写入受到工作区策略约束，但这不是完整隔离：Windows interop 等途径仍可能越过 Linux 侧的写入边界。被拒绝时，模型收到一次「用刚好够用的权限重试」的提议，而不是直接要 `danger-full-access`。审计时能拿到当时实际执行的模式和拒绝原因；在显式 pin 发行版的配置里，文件工具遇到跨发行版路径时由 `FS_OUTSIDE_DISTRO` 拒绝，且放宽权限也解不开。

**诚实边界。** 上报是 `enforcement: partial`，因为发行版内的进程仍可通过 interop 启动 Windows 程序；`interopVisibility: masked` 收窄这个洞（`/mnt` 在受限视图里消失），但 binfmt 按内容分发，所以它仍不是闭合；完全关闭要在发行版层面设 `[interop] enabled=false`。插件不把 partial 说成 full。

**证据。** [ARCHITECTURE「沙箱」](ARCHITECTURE.zh.md#沙箱)、[SECURITY](../SECURITY.zh.md)；`test/sandbox.test.mjs`、`test/fs-decisions.test.mjs`；`pnpm run probe:sandbox`、`pnpm run probe:sandbox-off`。

### 价值四：一个进程，两种会话，工具箱不变

**机制。** 组合层按路径坐标路由：发行版 UNC 路径交给 agent 实现，盘符路径留给宿主后端；GUI 终端按会话路由，WSL 目录会话得到发行版 shell，Windows 目录会话仍是 PowerShell；`wsl-shell`/`wsl-fs` 挂在 preset 层，所以环境按会话生效。

**可感知的差别。** 不需要为 WSL 单开一个应用或 profile，也不需要把整个应用切成「WSL 模式」。同一个窗口里，开 Windows 文件夹的会话不受影响，开 `\\wsl.localhost\...` 的会话自动进入发行版。换项目只是换一个打开的文件夹。模型侧尤其重要：插件只新增 `wsl_doctor` 一个模型工具（另有 `/wsl-doctor` 命令）；其余现有工具的名字、参数、返回语义不变，变的只是它们实际作用的世界。

**证据。** [README「架构」](README.zh.md#架构)、[docs/root-fs-routing.md](root-fs-routing.md)；`test/composition.test.mjs`、`test/terminal.test.mjs`、`test/fs.boot.test.mjs`。

### 价值五：不装服务、不开端口、没有残留

**机制。** 发行版里没有安装任何服务，也没有监听端口；插件替换 DSH 的服务实现，并新增 `wsl_doctor` 工具与 `/wsl-doctor` 命令。文件操作与命令走发行版内按 distro 缓存的常驻 agent——它是传输层，不注册系统服务，agent 脚本在握手时校验 sha256。

**可感知的差别。** 不会多出 `~/.vscode-server` 这类目录，不会和本机端口冲突，卸载后发行版里没有需要手动清理的服务端目录。WSL 升级或发行版重启后，下一次调用重建传输；只有 agent 在「有请求在飞」时死亡才可能耗尽它的一次重建额度（见 [LIMITATIONS](LIMITATIONS.zh.md)），这是已声明的边界，不是日常路径。

**注意区分。** 「不装服务」不等于「零依赖」：bubblewrap 是默认路径的硬依赖；默认 `sessionSandbox: auto` 在 systemd 为 PID 1 且 user manager 已 `enable-linger` 时启用会话 runtime（临时 scope，不是安装的常驻服务），缺失时自动回退按命令 `bubblewrap` 隔离。ripgrep、git、inotify-tools 由 `pnpm run bootstrap` 体检。插件不把这些工具打包进来，也不在发行版里安装常驻服务。

**证据。** [README「方案对比」](README.zh.md#方案对比)；`agent/wsl-agent.sh`、`test/agent.test.mjs`；`scripts/bootstrap.sh`。

### 价值六：模型拿到事实，不用猜

**机制。** 会话环境向模型暴露 `DSH_WSL_DISTRO`、`DSH_WSL_SHELL`、`DSH_WSL_HOME`、`DSH_WSL_PORTS`；端口按约 10 秒的节奏刷新。错误码按抛出者分门别类（`FS_OUTSIDE_DISTRO`、`SANDBOX_UNAVAILABLE`、`FS_STALE_VERSION` 等），每条都说明谁拒绝、怎么解除。会话打开时若缺工具，直接给出该发行版的安装命令。

**可感知的差别。** 模型能说出它启动的 dev server 的确切地址（WSL2 把 localhost 转发给 Windows，浏览器可直接打开）；路径拒绝、沙箱缺失、文件过期各有各的码，排错不用从「命令失败了」开始猜。这减少的是往返次数，不只是错误信息的好看程度。

**证据。** [ARCHITECTURE「错误码」](ARCHITECTURE.zh.md#错误码)、[README「常见问题」](README.zh.md#常见问题)；`test/ports.test.mjs`、`test/preflight.test.mjs`、`test/terminal.test.mjs`。

### 为什么是 Linux，而不是 PowerShell

价值一的底层论据：多数编程 agent 的训练材料以 Linux 为主，开源工具链也大多先在 Linux 上构建和测试。让 agent 在 Windows shell 里工作，等于要求它在每次调用时做一层翻译：

- **训练先验。** 示例、CI 脚本、Dockerfile 和大多数公开答案用的是 POSIX shell 和 GNU 工具；模型的第一反应是 `bash`，不是 PowerShell。
- **工具链支持。** Node、Python、Rust、Go、C/C++ 和多数构建系统先在 Linux 上验证。Windows 支持往往是移植，引号、路径、换行和文件锁都不一样。
- **Shell 语义。** PowerShell 和 `cmd` 在引号、转义、管道、环境变量、退出码和路径分隔符上都与 POSIX 不同。混用两套语法，很容易产生看起来像模型犯的低级错误。
- **环境漂移。** Windows 侧的 PowerShell 版本、执行策略、PATH 和已装工具因人而异；Linux 环境更容易复现和容器化。

结果是更多失败的命令、更多重试，以及更多时间花在语法而不是任务上。生成的代码也一样：shell 片段、构建命令和 CI 风格的一行命令通常按 POSIX 编写，发行版才是它们原样运行的地方。真实的 Linux 登录 shell 去掉了这层翻译。现代 PowerShell 和 Windows 原生工具在缩小差距，但默认先验和多数项目脚本仍然假设 POSIX。

本插件把 GUI 留在 Windows，只把执行环境移进发行版，让 agent 得到它的训练和工具链都假设的那个 shell。

## 3. 和替代方案的价值对照

| | 不做集成（Windows 侧开 UNC） | 桌面远程（VS Code Remote-WSL 等） | 把 CLI 装进 WSL | 本插件 |
|---|---|---|---|---|
| 命令环境 | Windows | 发行版 | 发行版 | 发行版 |
| 文件语义 | 9p 共享，慢且丢 POSIX 细节 | 发行版内，原生 | 发行版内，原生 | 发行版内，原生（ext4） |
| 命令沙箱 | Windows 沙箱到不了 WSL | 无 | 取决于 CLI | 发行版内 bubblewrap + systemd 会话 scope |
| 发行版内安装 | 无 | 一个服务目录 | 整个工具 | 无自有服务（依赖系统工具） |
| 端口 | 无 | 监听一个端口 | 无 | 无 |
| 卸载残留 | 无 | 手动删服务目录 | 删工具 | 无 |
| 适用前提 | 能接受慢与语义丢失 | 用 VS Code / 对应桌面端 | 工具能整个搬进 WSL | Windows + DSH GUI + WSL2 |

**别人更强的地方要直说。** 桌面远程重开工作区是即时的，服务常驻；VS Code 的远程有多年生产打磨。CLI 装进 WSL 则完全不需要桥接。本插件不试图在这些维度取胜，它只解决一个组合：**DSH 在 Windows 上，项目在 WSL 里，命令要有沙箱。**

### 与 Remote-SSH 的对照（Windows 宿主）

Remote-SSH 也能在 Windows 上连 WSL 发行版（VS Code 连本机 WSL 更常用 Remote-WSL 扩展，不经 SSH；这里单说 Remote-SSH）。它要求发行版内运行 sshd，与本插件的差别集中在几行：

| | Remote-SSH 到 WSL | 本插件 |
|---|---|---|
| 到达范围 | 任意 SSH 主机（云主机、远程服务器） | 仅本机 WSL 2 发行版 |
| 前置配置 | 发行版内装 openssh-server、配密钥；WSL NAT 下 IP 随重启变化，需端口转发或镜像网络 | 无——插件页安装即用 |
| 网络 | sshd 监听端口 | 经 wsl.exe 的 stdio，无端口、无监听 |
| 发行版内足迹 | `~/.vscode-server`（按版本累积，需维护） | 一个内容寻址 agent 缓存 |
| 命令沙箱 | 无 | bubblewrap + DSH 权限档位 |

**Remote-SSH 更强的地方照直说**：目标机器不是本机 WSL（云主机、公司服务器）时它是正确工具，且宿主不限 Windows。本插件只覆盖本机发行版这一种到达——代价是换来零网络配置、发行版内无服务端、命令有沙箱。

## 4. 代价、边界与不适用

价值是收益减代价。下面这些是安装前就该知道的：

- **bubblewrap 是硬依赖。** 默认路径没有它，每条受限命令都失败（这是有意的 fail-closed）；受限的文件写入同样需要它。默认 `sessionSandbox: auto` 在 systemd 与 `enable-linger` 就绪时启用会话 runtime，缺失时自动回退至按命令 `bwrap`；仅在显式设为 `true` 时强制要求并拒绝。`pnpm run bootstrap <distro>` 会体检并给出安装命令。
- **enforcement 是 partial。** interop 让发行版内的进程仍能启动 Windows 程序。`interopVisibility: masked` 只是收窄；完全关闭要靠 `wsl.conf` 的 `[interop] enabled=false`。需要「对 Windows 侧也绝对隔离」的场景，本插件给不了。
- **两套 `/tmp`。** `workspace-write` 下，会话 runtime 中的命令与文件工具使用发行版真实的 `/tmp`；关闭会话 runtime 后，命令使用私有 tmpfs，文件工具仍使用真实 `/tmp`，两者互相看不见。跨边界的文件要走会话工作区。
- **watch 优先 inotify，轮询回退。** 无界目录且装了 `inotify-tools` 时用递归 inotify，按 0.5s 合并为粗粒度失效；文件目标、限深目录或缺少工具时回退轮询，原地 `cp -p`、恢复目录 mtime 的解包等极端情形仍可能漏报。
- **文件名含反斜杠无法寻址**，因为 UNC 显示形式就是身份。改名是唯一工作法。
- **新文件默认权限为 `0600`**（沿用宿主后端发布语义），如需可执行权限需自行执行 `chmod`。写入发布经原子 rename 完成并尽力对父目录执行 `fsync`（不支持目录 `fsync` 的文件系统会静默降级）。
- **平台与版本约束。** 仅支持 Windows + WSL2，Node `^22.19.0 || >=24.0.0`；DSH peer 声明版本下限，开发依赖固定精确版本，上游升级后需重新验证。
- **不适用场景。** 适合完全运行在 WSL 内的纯 CLI 工作流；需要 VS Code 远程编辑能力（IntelliSense、调试器、扩展插件）的场景；需要企业级强隔离或多租户的场景；项目主体位于 Windows 盘符下的场景（插件可工作，但收益不明显）。

上述条款并非“待修复缺陷”，而是明确的设计边界，每条原因均记入 [LIMITATIONS.zh.md](LIMITATIONS.zh.md)。**清晰界定边界本身即是工程价值**——避免“设计不做”被误认为“能力遗漏”。

## 5. 价值如何被证明

| 验证维度 | 依据 |
|---|---|
| 每次提交 | `pnpm test`：风格规范、相对链接、需求映射、文档一致性、语法、构建逐字节一致、`tsc --noEmit`、全量单元测试 |
| 覆盖率 | `pnpm run test:coverage`，门限为 85% 行 / 84% 分支 / 70% 函数 |
| 真机套件 | 本机或 GitHub 托管的闭合探针套件（`test/probe/run-all-when-closed.sh --include-fs`），覆盖沙箱边界、驻留/一次性对拍、文件系统 substrate、终端、目录选择器、多发行版与会话 runtime |
| CI 矩阵 | 在 Node 22 / 24 × Linux / Windows 上运行 `pnpm test`，在 Node 24 上运行覆盖率，Cloud WSL Gate 在托管 `windows-latest` 上运行 20 项闭合探针套件 |
| 上游契约 | 与固定 peer 版本逐字节比对，见 [PEER-PARITY.md](PEER-PARITY.md)、[upstream/promotion-map.md](https://github.com/Big-Dao/dsh-plugin-wsl-env/blob/main/docs/upstream/promotion-map.md) |
| 需求追溯 | [REQUIREMENTS.zh.md](REQUIREMENTS.zh.md) 中登记的 33 条需求（R1–R33）与验证矩阵 |

托管 GitHub `windows-latest` 门禁已实现
`.github/workflows/cloud-wsl-gate.yml` 的闭合套件入口；仅当运行结果包含完整日志与产物、全部条目为 PASS 且无 SKIP / NOT RUN 时，才采信为真机门禁证据。

## 6. 决策规则

**同时满足以下条件时建议安装：**

1. 在 Windows 上使用 DeepSeek Harness 桌面客户端；
2. 项目位于 WSL 2 发行版的 ext4 目录中，且希望模型直接在 Linux 环境中工作；
3. 需要对命令施加沙箱边界，并接受在发行版内安装 `bubblewrap`。

**满足以下任一条件时不建议安装：**

- 工作流可完全运行于 WSL 内的纯 CLI——直接安装 WSL 内置 CLI 更轻量；
- 需要 IDE 级远程开发能力（断点调试、IntelliSense、扩展插件）；
- 需要对 Windows interop 也做到绝对隔离；
- 项目主体位于 Windows 盘符且不依赖 Linux 工具链。

## 7. 证据索引

| 关注主题 | 参考文档 |
|---|---|
| 功能、安装与基本配置 | [README.zh.md](README.zh.md) / [English README](../README.md) |
| 挂载装配、路径坐标与沙箱设计 | [ARCHITECTURE.zh.md](ARCHITECTURE.zh.md) |
| 行为边界与不保证事项 | [LIMITATIONS.zh.md](LIMITATIONS.zh.md) |
| 全部配置项说明 | [CONFIGURATION.zh.md](CONFIGURATION.zh.md) |
| 与 VS Code Remote-WSL 的对比审计 | [PARITY.md](https://github.com/Big-Dao/dsh-plugin-wsl-env/blob/main/docs/PARITY.md) |
| 与上游 fsio 行为的逐字节合同 | [PEER-PARITY.md](PEER-PARITY.md) |
| 安全边界与漏洞报告渠道 | [SECURITY.zh.md](../SECURITY.zh.md) |
