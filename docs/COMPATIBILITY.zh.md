# 兼容性矩阵

[English](COMPATIBILITY.md)

下表为 [`ROADMAP-1.0.md`](https://github.com/Big-Dao/dsh-plugin-wsl-env/blob/main/docs/ROADMAP-1.0.md)（WSL-202）中支持分级的实测依据。
所有基准测试均于 **2026-10-26** 在同一台宿主机（`x86_64`、Windows 11、WSL 2、内核 6.18）的真实 WSL 2 发行版中执行，探针脚本位于 [`test/probe/`](https://github.com/Big-Dao/dsh-plugin-wsl-env/tree/main/test/probe/)，均在各发行版内部基于全新 `--depth 1` 检出运行。`aarch64` 原生 agent 则随每次推送在 CI 的 `qemu` 环境中执行（见 [`.github/workflows/ci.yml`](https://github.com/Big-Dao/dsh-plugin-wsl-env/blob/main/.github/workflows/ci.yml) 的 `native-package` 作业）；仅采用虚拟机验证属于既定范围决策，详见下文「范围决策」。

## 矩阵

| | Ubuntu（宿主，Tier 1） | Debian 13.5 | Fedora 44 | openSUSE Tumbleweed | Arch | Alpine 3.22 |
|---|---|---|---|---|---|---|
| init | systemd | systemd | systemd | systemd | systemd | busybox/OpenRC |
| libc | glibc | glibc | glibc | glibc | glibc | musl |
| bwrap | 0.12 | 0.12 | 0.12 | 0.13.1 | 0.13.1 | 0.12 |
| node | 24 | 20.19 | 22.23 | 26.12 | 26.12 | 22.23 |
| `sandbox.sh` | 14/14 | 14/14 | 14/14 | 14/14 | 14/14 | 15/15 |
| `agent.sh` | 11/11 | 11/11 | 11/11 | 11/11 | 11/11 | 11/11 |
| `exec.sh` | 5/5 | 5/5 | 5/5 | 5/5 | 5/5 | 5/5 |
| `substrate.sh` | 8/8 | 8/8 | 8/8 | 8/8 | 8/8 | 8/8 |
| `watch.sh` | 7/7 | 7/7 | 7/7 | 7/7 | 7/7 | 5/5 |
| `session-sandbox.sh` | 10p 1s | 10p 1s | 3p 1r 1s | 3p 1r 1s | 3p 1r 1s | 3p 1d 1s |

`p` = 通过，`s` = 跳过，`r` = 竞态，`d` = 已声明限制。按 [`ROADMAP-1.0.md`](https://github.com/Big-Dao/dsh-plugin-wsl-env/blob/main/docs/ROADMAP-1.0.md) 的分级标准：Ubuntu、Debian、Fedora、openSUSE 与 Arch 均为**已支持**；Alpine 在非 `systemd` 约束范围内为**已支持**，启用 `sessionSandbox: auto` 时会自动收窄作用域。

**Debian 已完成端到端验证**：除发行版内部套件外，四个 harness 级探针（`run.sh`、`terminal.sh`、`picker.sh`、`fs-routing.sh`）也已针对 `wslfs-debian` profile 全部通过（2026-10-26），覆盖了宿主机到发行版的完整链路。

随后 `sandbox.sh` 新增了 6 条 `denyReads` 测试（遮蔽 4 条、解析器 1 条、搜索守卫 1 条），于 2026-12-04 在 Ubuntu 宿主机上 37/37 全部通过；表格其余数据仍保持 2026-10-26 实测值未重跑。

**2026-12-15 预检复核**（`node scripts/doctor.mjs --distro <name> --quick --json`，自 Windows 入口对本机 6 个发行版逐个运行，每个 5–15 s）：Debian 13、Fedora 44、openSUSE Tumbleweed、Arch、Alpine 3.22 全部 `ready`，均为 WSL 2，`bwrap` 在每个发行版都存在且只读 profile 可运行（路径 `/usr/bin/bwrap` 或 `/usr/sbin/bwrap`）。会话作用域的差异与矩阵一致：Debian / Fedora / openSUSE 的 systemd 用户管理器在运行（Fedora 为 `degraded`，仍可用，`Linger=yes`）；Alpine 与本机的 Arch 实例没有 systemd，`sessionSandbox: auto` 回退到逐命令 bwrap profile，判定仍为 `ready`——矩阵里 Arch 列的 systemd 结论来自另一个启用了 systemd 的实例，两者并不矛盾。工具层面只有 openSUSE 预装了 `rg` 与 `inotifywait`，其余为 `warn`（搜索回退到 shell `grep`、监听回退到轮询），不阻塞。各发行版内的 Node 版本均不满足 headless 守护进程的要求（`^24.22.3 || >=26.13.1`），该检查为 `info`/`warn`，与插件本身无关。**探针套件本次未重跑**，表格中的通过数仍以原日期为准。

## 首次运行陷阱：工作区根目录缺失

Debian 的 harness 级验证暴露出一个实际问题：**当工作区根目录尚不存在时，受限常驻进程会拒绝启动**。`bwrap` 配置通过 `--bind <root> <root>` 挂载工作区根目录并要求挂载源预先存在，而刚导入的发行版尚未建立探针工作区目录（`~/.dsh-fsprobe`），执行 `mkdir -p` 创建后十项失败步骤随即通过（此前 Ubuntu 未触发仅因早期探针已遗留该目录）。任何依赖首次写入才惰性创建根目录的工作区，在全新发行版上都会遇到同类问题。该问题已于提交 `aa12b49` 修复：受限工厂的 `prepare` 钩子会在启动 `bwrap` 前预先执行 `mkdir -p`；若握手仍失败则会透传常驻进程 `stderr`，同时 `substrate.sh` 已补充全新根目录用例并在 Debian（glibc）和 Alpine（musl）上通过验证。

## 两处已解释的差异

- **`session-sandbox.sh` 后台进程存活校验（Fedora、openSUSE、Arch）**：同为 systemd 发行版，经 `wsl.exe` 驱动时表现分化（Debian 通过，其余三个失败）。原因是探针仅等待 0.5 s，与 WSL 会话拆除发生竞态；这属于探针上下文限制，而非插件能力承诺——插件的后台存活依托 `systemd` transient scope，该探针脚本自身标注为「从 WSL 终端运行」。Alpine 上同一测试则属于**按设计预期不承诺**：无 systemd 时不承诺后台存活，`sessionSandbox: auto` 会声明为更窄的按命令作用域。
- **`watch.sh` 在 Alpine 上为 5/5**：其他发行版走 `inotify` 快速路径的两项测试在 Alpine 上回退为轮询路径。两种路径均属已发布契约并各有对应断言，计数差异仅反映该系统环境下的生效路径，而非保证降级。

## Tier 2 安装注意事项

| 发行版 | 关键配置步骤 |
|---|---|
| Debian | 首次启动若在 OOBE 完成前挂起（`wsl.exe exec` 与 `--terminate` 均可能卡死），请等待状态变为 `Stopped` 后执行 `wsl --terminate <distro>`，再以 `root` 启动以跳过 OOBE；`systemd` 开箱即为 PID 1。 |
| Alpine | 须导入 **minirootfs** tarball（`wsl --import`），勿使用 standard/cloud 镜像；导入后默认用户为 `root`，请创建普通用户并在 `/etc/wsl.conf` 设置 `[user] default=…`（否则 `root` agent 写出的 `0600` 文件普通用户无权读取）；安装 `coreutils util-linux`（BusyBox 版 `mktemp`/`ps` 缺少所需参数）以及用于 `useradd` 的 `shadow`。 |
| Fedora / openSUSE / Arch | `systemd` 开箱即为 PID 1。openSUSE 请使用 `zypper --non-interactive`（裸 `-y` 仍会交互提示）；Arch 请使用 `pacman -S --needed`，索引陈旧时先执行 `pacman -Syu`（避免仅刷新索引的 `-Sy`）。 |

在最小 Alpine 镜像上，若启用 `agentBackend: shell`，shell agent 的批量遍历功能依赖 GNU `findutils`（BusyBox 的 `find` 缺少 `-printf`）；默认 `auto` 优先使用的随包原生二进制无此依赖，仅在显式固定为 `shell` 时需额外安装 `findutils`（`doctor` 会识别报错并提示该包名）。

通用探针依赖为 `bash bubblewrap git nodejs`（Node 20–26 均已验证；插件 `engines` 下限 `>=0.4.1-alpha.1` 仅约束宿主机 Harness 版本）。发行版内部探针运行方式如下：

```sh
git clone --depth 1 https://github.com/Big-Dao/dsh-plugin-wsl-env.git
cd dsh-plugin-wsl-env
for p in sandbox session-sandbox agent exec substrate watch; do bash test/probe/$p.sh; done
```

Harness 级探针（`run.sh`、`terminal.sh`、`picker.sh`、`fs-routing.sh`）须先关闭桌面应用，并使用 `run.sh` 头部说明的临时 `wslfs` profile；测试第二个发行版时复制该 profile 并显式设置其 `distro:` 字段。

## Layer B 运行时引导实测（2026-12-27）

在同一台 Windows x86_64 宿主的 8 个真实 WSL 2 发行版上直接调用插件的已构建导出做只读探测与引导实测：

| 发行版 | libc | systemd | `bwrap` 可用 | 系统 `rg` | 系统 Node |
|---|---|---|---|---|---|
| ubuntu 26.04 | glibc | 是 | 是 | 15.1.0 | PATH 内缺失（仅登录 shell 有） |
| Debian 13 | glibc | 是 | 是 | 缺失 | 20.19.2（不满足范围） |
| alpine-bt 3.24.3 | musl | 否 | 是 | 缺失 | 缺失 |
| Alpine-Test 3.22.2 | musl | 否 | 是 | 缺失 | 22.23.4（不满足范围） |
| FedoraLinux-44 | glibc | 是 | 是 | 缺失 | 22.23.1（不满足范围） |
| openSUSE-Tumbleweed | glibc | 是 | 是 | 15.2.0 | 26.12.0（不满足范围；且无 `tar`/`gzip`/`unzip`） |
| debian-bt 13 | glibc | 是 | 是 | 14.1.1 | 22.23.4（不满足范围） |
| archlinux | glibc | 否 | 是 | 缺失 | 26.12.1（不满足范围） |

- **发现与沙箱**：`listDistros` 按 WSL 顺序返回 8 个发行版且全部归为用户发行版（无 Docker 内部发行版）；`bwrapUsable` 在 8 个发行版均为 `true`。
- **托管 ripgrep**：在 Debian（glibc、有 systemd、无 curl）、alpine-bt（musl、无 systemd、BusyBox）与 archlinux（glibc、无 systemd）上实际走完“宿主下载 → SHA-512 SRI → 上传解包 → 可执行文件 SHA-256 与 `--version` → 原子发布”；三次均得到 `ripgrep 15.0.0`，第二次 `ensureDistroRipgrep` 直接命中缓存。测试后已清理这些发行版内新增的缓存。
- **托管 Node**：Debian 的系统 Node 20.19.2 不满足 `^24.22.3 || >=26.13.1`，走宿主上传回退成功安装固定 Node 24.22.3 并实测 `v24.22.3`。首轮在 Alpine 上暴露出缺陷：`managedNodeBuildForArch` 只选 glibc 目标，导致下载的 `linux-x64` 在 musl 上执行失败；现已按发行版 libc 选择上游固定的 `linux-x64-musl`（arm64 musl 明确失败），并补了检测与测试。重测确认最小 Alpine 的 musl 版 Node 还缺 `libstdc++.so.6` / `libgcc_s.so.1`，须先安装 `libstdc++`（`apk add libstdc++`）才能运行；引导失败现在会打印加载器的缺失库报错与这条 remedy，而不是只报笼统的完整性错误。openSUSE 最小镜像缺少 `tar`，Node 与 ripgrep 的解压现回退到 `python3` `tarfile`，已用无 `tar` 的自定义 PATH 冒烟验证 Node 上传脚本可解压并运行。测试后已清理真实发行版内新增缓存。
- **限制**：官方 Linux Electron 依赖 glibc，Alpine（musl）不能运行 Electron 运行时；在必须使用 `daemonRuntime: electron` 的 rc.4 Desktop 上 Alpine 仍不受支持，需改用 glibc 发行版。openSUSE 缺 `tar` 时 Electron zip 解压可由既有 `python3 -m zipfile` 路径处理，但本轮未下载 220 MB Electron 镜像做端到端实测。Ubuntu 的系统 `node` 只在登录 shell 的 PATH 中，守护进程仍应按需引导托管运行时。

## Layer B 支持基线

Layer B 是新建 WSL 工作区的默认模式，也是一次性 Layer A 迁移的目标。它仍要求
在 DSH 0.4.1-alpha.1 线上启用官方 `@deepseek-ai/dsh-client-ui-exec-host` bundle
（插件只贡献 WSL transport 与占位路由，不提供官方通用 execution-host 行）。
未启用该 bundle 时新 WSL 工作区保持 Layer A，迁移不运行。
`wsl-workspace-migration.autoMigrate: false` 保留新工作区的 Layer B 默认转换但关闭
自动批量迁移；`wsl-workspace-migration.defaultMode: a` 是紧急回退，同时关闭该转换与
自动迁移。上表测量的是两种模式共用的发行版内与 harness 级探针；Layer B 的工具面
缺口见 [LIMITATIONS.zh.md](LIMITATIONS.zh.md)。

## 范围决策

- **虚拟机验证口径（2026-11-30 裁决）**：在虚拟机环境（WSL 2 VM、Windows VM 或 `qemu`）跑通的验证即采信为该验证项「已执行」，不强制物理裸机；但 1.0 路线中其余项目（如 Tier 1 GUI 闭环与净机首用计时）仍须有实际 VM 运行记录方可标为完成，未运行项不得宣称已验证。
- **`aarch64` 仅通过 VM 验证（2026-10-27 裁决）**：CI 每次推送均在 `qemu-user` 下对随包二进制跑完 `aarch64` 测试套件，覆盖全部原生 agent 代码路径；真机唯一增量在于芯片级边缘行为，但当前无法获得可测的 Windows-on-ARM 设备，因此兼容表中将 `aarch64` 维持标记为 `supported (executed in CI)`。
- **Windows 10 不单列验证矩阵（2026-10-27 裁决）**：插件与宿主耦合的全部界面均为 `wsl.exe`、发行版及 UNC 共享，在 WSL 2 模式下 Windows 10 与 Windows 11 的该层语义一致，版本差异属于上游 WSL 本身。上表数据均测自 Windows 11；欢迎反馈 Win10 问题，但暂不单列测试计划。

## 尚未测量

- 由真实 WSL 终端会话驱动的非 systemd 会话作用域场景（探针默认跳过该分支）。
- ~~容器镜像验证~~——已于 2026-10-27 闭合：`test/agent-container.mjs` 已纳入 CI（`agent-containers` 作业），在 `debian:stable-slim`、`alpine:3`、`fedora:latest`、`opensuse/tumbleweed` 与 `archlinux` 五种容器镜像中各运行 7 项测试，校验 shell agent 握手摘要、`PING`、带退出码及双流的 `EXEC`、`SETENV` 以及 `sha256sum`/`base64` 工具可用性（首次即 35/35 通过）。
