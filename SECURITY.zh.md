# 安全政策

[English](SECURITY.md)

## 支持的版本

只有最新发布版本会获得安全修复。

| 版本 | 是否支持 |
|---|---|
| npm 的 `latest` 标签所指向的版本 | 是 |
| 所有更早版本 | 否 |

## 报告漏洞

私下报告疑似漏洞。使用本仓库的 GitHub 私有漏洞报告：

https://github.com/Big-Dao/dsh-plugin-wsl-env/security/advisories/new

如果无法使用该表单，请创建一个普通 issue 请求私下联络渠道（切勿在公开 issue 中填写利用细节），维护者会回复安全的沟通方式。

在修复版本发布前，请勿在公开 issue、discussion 或 pull request 中披露漏洞利用细节。

## 报告应包含的内容

- 所测插件版本（可通过 `npm ls dsh-plugin-wsl-env` 查看，或注明构建 tag）；
- Windows 版本与目标 WSL 发行版信息（可通过 `wsl.exe -l -v` 查看）；
- DSH 版本及所使用的 profile 名称；
- 预期行为与实际表现的差异；
- 可复现该问题的最小示例及精确命令；
- 测试时是否启用沙箱（默认 `sandbox: true`）。

## 响应时间

这些是目标，不是承诺。

| 阶段 | 目标 |
|---|---|
| 确认收到报告 | 3 个工作日内 |
| 初步评估与严重性判定 | 10 个工作日内 |
| 修复，或已记录的缓解措施 | 30 个工作日内 |

如果报告不在范围内，我们会说明并解释原因。

## 披露

确认的漏洞通过常规发布流程修复与披露，而不是单独的安全流程。

- 修复随包的下一个版本发布；上方的“支持的版本”表只覆盖该版本。
- 该版本在 [`CHANGELOG.md`](CHANGELOG.md) 中记录修复，GitHub
  Release 说明取自该节。
- 携带修复的版本发布后，公告会发布在本仓库的 Security 标签页，即私有报告
  提交之处。

不在范围内、或无法确认为漏洞的报告会被关闭，不发布公告。

## 范围

纳入安全范围：

- 插件源码（`src/`、`client/`）及其编译随发产物（`lib/`、`client.js`）；
- 已发布的 npm 包 `dsh-plugin-wsl-env`。

超出范围：

- `@deepseek-ai/` 作用域下的上游 DSH 核心包（请上报对应上游项目）；
- WSL 本身、Windows 内核以及 `bubblewrap`；
- 用户自身的发行版内部配置（如 `sudoers` 规则、自定义挂载文件系统及已安装的解释器）；
- 攻击者已获得用户 Windows 账户或目标发行版账户控制权的前提场景。

## 沙箱隔离按设计为 `partial`

本插件将沙箱隔离等级报告为 `partial`（部分隔离），而非 `full`（完全隔离）。发行版内的进程仍可通过 WSL interop 启动 Windows 可执行程序（如 `/mnt/c/.../*.exe`），此类程序在宿主机侧、脱离 Linux 沙箱运行。

上述行为属于明确的设计边界而非安全漏洞。在发行版内运行 `pnpm run probe:sandbox`（需安装 `bubblewrap` 与 `node`）可实地验证该隔离范围；相关说明亦见 [README.zh.md](docs/README.zh.md#沙箱)。

开启严格配置（`maskWindowsDrive: true` 配合 `sandbox: true`，且未被 `interopVisibility: visible` 覆盖）可收敛此访问路径：受限 profile 会用空 `tmpfs` 屏蔽 `/mnt`，阻止从 `/mnt` 路径启动可执行文件（不影响其他挂载点或不受限读取）。但由于 WSL `binfmt_misc` 按文件内容而非路径位置分发执行，复制到工作区内的 Windows PE 程序仍可启动，因此上报等级仍为 `partial`。彻底关闭互操作须在发行版 `/etc/wsl.conf` 中设置 `[interop] enabled=false`。三种状态对比见 [CONFIGURATION.zh.md](docs/CONFIGURATION.zh.md#windows-interop)。

若发现不依赖 Windows interop 的沙箱逃逸、启用 `/mnt` 屏蔽后仍可直接绕过读取、或插件在 interop 可达的情况下错误上报 `full`，请务必提交安全报告。

另一类已知风险可通过配置 `socketIsolation`（默认 `off`）加以收敛：挂载 profile 仅限制文件写权限而非进程通讯能力，默认情况下受限命令仍可通过用户 `systemd` 管理器在沙箱外启动 unit（写宿主用户目录将绕过围栏）或访问容器守护进程 socket。在 `wsl-shell`、`wsl-fs`、`fs-routing` 上启用 `socketIsolation` 后，`session-bus` 会将 `$XDG_RUNTIME_DIR/bus` 与 `$XDG_RUNTIME_DIR/systemd/private` 绑定至 `/dev/null`（使 `systemd-run --user` 失败）；`strict` 还会屏蔽 `/run/dbus/system_bus_socket`、可达容器 socket 与 `/run/WSL`（切断复制入工作区的 PE 程序通往 host bridge 的连接）。`doctor` 的 `sandbox.isolation` 会报告生效档位与探测到的 socket。注意：该机制属于用户级收敛，同用户 `/proc` 与其他 IPC 仍可访问，`enforcement` 仍为 `partial`（完整开关仍是 `/etc/wsl.conf` `[interop] enabled=false` 加 `wsl.exe --shutdown`）。socket 探测事实按 60 秒 TTL 缓存，已启动的受限常驻进程沿用其启动时的挂载表直到闲置退出，变更配置后如需立即生效请重启会话并重跑 `doctor`。具体路径详见 [CONFIGURATION.zh.md](docs/CONFIGURATION.zh.md#socket-isolation)，调查记录见 [value-discovery-2026-11-10.md](https://github.com/Big-Dao/dsh-plugin-wsl-env/blob/main/docs/superpowers/value-discovery-2026-11-10.md)（E4）。与其他安全隐患一样，如发现新的逃逸途径请通过上述私密渠道报告。

另一项可选收敛能力是 `denyReads`（默认关闭）：配置凭证路径名单后，受限命令、文件工具（读/列/搜索及 `workspace-write` 下的写删改）均无法访问名单内路径（配置详见 [CONFIGURATION.zh.md](docs/CONFIGURATION.zh.md#hidden-paths-denyreads)）。该选项仅收敛受限会话的读取范围，不改变 `enforcement: partial` 的定性。

**命令面生效前提**：默认状态下受限命令仍可通过 Windows 程序经 `\\wsl.localhost\<distro>\…` 访问发行版文件（绕过 `bwrap` 挂载命名空间）。要使 `denyReads` 对命令面成立，须同时配置 `interopVisibility: masked`（或发行版关闭 interop 后设为 `disabled`）与 `socketIsolation: strict`；缺其一时 `wsl-shell` 启动将在日志输出 warn 但仍继续运行。其余已知边界如下：

- **两步判定的时间窗竞态**：读、写、搜索三个执行面均先解析物理路径判定、再发起实际操作或执行 `rg`，若后台命令并发在真实目录与指向名单的软链接间快速切换，理论存在绕过窗口；本版本不封堵。
- **大小写不敏感挂载**：若目标落在大小写不敏感文件系统上，大小写变体即同一文件；解析阶段会直接拒绝整份名单而非静默漏防。
- **硬链接与 bind mount**：路径比对无法识别名单外指向同一 inode 的硬链接与 bind mount 别名。
- **Windows interop**：详见上文前提说明；文件工具与搜索守卫不受 interop 影响。
- **`/proc` 可见性**：会话 runtime 未创建独立 PID 命名空间，`/proc` 列出全部进程；WSL 内核 6.18.58.1 上实测沙箱内无法读取同用户外部进程的 `/proc/<pid>/root`、`cwd`、`environ`（`cmdline` 与 `fd` 列表可读），更早内核未经验证。
- **未覆盖平面**：`denyReads` 不处理环境变量中的令牌，不作用于根平面（GUI 文件树、目录选择器、手动终端、`fs-routing`、`sandbox-wsl`），亦不覆盖 MCP、LSP 与宿主机工具。
- **读取守卫遵循部署默认模式**：当部署默认为 `danger-full-access` 或 `wsl-fs` 设为 `sandbox: false` 时，即使单次命令收窄为受限模式，读文件工具仍不受名单限制。

完整沙箱与安全边界见 [docs/LIMITATIONS.zh.md](docs/LIMITATIONS.zh.md#沙箱)。

## 凭据

本仓库禁止提交任何凭据、访问令牌或私钥（包括 npm token、GitHub token 与发行版密码）。若发现仓库内意外泄露此类信息，请立即通过上方的私密报告渠道联系，切勿提交公开 issue。
