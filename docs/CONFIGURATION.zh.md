# 配置

[English](CONFIGURATION.md)

## Profile patch

profile 设置存放在 `$DSH_HOME/profiles/<name>/cordis.patch.yml`。可以用
[`examples/profile.cordis.patch.yml`](../examples/profile.cordis.patch.yml)
作为起点；随包默认已挂载 `environment-wsl-config`。随包的
[`cordis.patch.yml`](../cordis.patch.yml) 列出了本插件附带的行和值。

profile 层可以按 `id` 指向顶层行。这一层的插件行包括 `fs-routing`、
`directory-picker-wsl`、`subprocess-wsl`、`sandbox-wsl`、`wsl-shell-env`、`wsl-preflight`、
`auto-preset`、`wsl-cwd-prompt`、`wsl-worktree-grants`、`wsl-update-check`、
`wsl-preset-meta`、`wsl-doctor-command`、`wsl-status`、`wsl-plugin-update`、`wsl-policy`、`wsl-workspace-migration`、`wsl-session-modes`、`wsl-session-modes-route`、`wsl-env-client-host` 和 `preset-wsl`。
`wsl-shell`、`wsl-fs` 与 `wsl-doctor-tool` 嵌套在
`preset-wsl.config.plugins` 内；直接按这些 id 配置的 profile 条目会被忽略，
并产生 `patch: entry <id> not found` 警告。

> **可视化配置入口**：日常修改默认发行版、`sessionSandbox`、`agentBackend`、安全档位、`writableRoots` 与 `denyReads`，可以直接在 **设置 → WSL 环境** 独立页面的 **沙箱与工具链缓存策略** 卡片中调整并保存（支持一键探测发行版内已存在的 npm / pnpm / yarn / cargo / pip-uv / go 缓存目录（按每条路径如实上报，`cargo` 这类双路径预设不会把缺失的一条报为存在）、一键创建缺失的 `writableRoots` 目录（无需二次确认：`mkdir -p` 只补齐已授权路径，已授权但探测不到的路径会以 ⚠ 标出），以及一键同步 `preset-wsl`、`subprocess-wsl`、`fs-routing` 与 `sandbox-wsl` 四处配置并保留其他个人条目）。修改保存后重启 DeepSeek Harness 生效。

根级的 `- id: wsl-shell` / `wsl-fs` 条目会去 patch 一个在随包组合里并不存在的
顶层行，因此被忽略并给出告警；缩进在 `- insert:` 下的条目是另一回事——它会新增
一个真实的顶层行，探针 profile 正是用这种方式在不启用 preset 的情况下挂载这两个
provider。doctor 的 `config.preset-trap` 只报告前者。

一行的 `config` 是整体替换。如果你想保留随包行中的非默认值，
必须把它们一并写入。这对 `preset-wsl` 尤其重要：
它的 config 包含完整的 preset 及其嵌套插件。

### WSL 作为 execution host（新工作区默认）

Layer B 现在是 WSL 工作区的默认模式，仍依赖官方 Execution Host bundle
`@deepseek-ai/dsh-client-ui-exec-host`：插件不再重复插入官方通用行
`exec-host` 或 `exec-host-policy`，只提供 WSL transport、
`environment-wsl-config`、占位路由等 WSL 特有部分。启用官方 bundle
时，官方的远程工作区入口负责创建占位和会话。未启用官方 bundle 时新 WSL 工作区保持 Layer A，自动迁移不运行；旧 Layer A 会话与
打开时修复到 A 的 pre-WSL `standard` 会话继续使用 WSL-ENV 接口（Layer A），B 占位
目标因缺少官方 bundle 不可用。`wsl-workspace-migration` 行仍会挂载：状态路由返回
`officialBundleAvailable: false`，面板显示启用官方 bundle 的引导，已迁移工作区仍可
回滚，CLI 队列中的 rollback 请求仍会被消费，retry 请求保留在队列中等待 bundle 可用。
`environment-wsl-config` 行照常启用，但在 `execHosts`
出现之前保持休眠，因此不会阻塞插件启用或升级。普通新会话默认不会出现全局 host 下拉。

客户端会包装 `workspaces.create`：在默认的 `b` 模式下，通过常规「添加工作区」加入的
WSL 目录会直接创建为 Layer B 占位工作区；符合条件的旧 Layer A 工作区在首次启动时
一次性迁移。`autoMigrate: false` 只关闭自动批量迁移，新工作区仍走 Layer B；
`defaultMode: a` 是操作员的紧急回退，同时关闭透明转 Layer B 与自动迁移。迁移规则、
journal、CLI 与回滚见 [Layer B 迁移](MIGRATION.zh.md#layer-b-迁移)。

### WSL 作为 execution host（高级覆盖）

[`examples/exec-host-wsl.cordis.patch.yml`](../examples/exec-host-wsl.cordis.patch.yml)
把 WSL 发行版接入官方 `ctx.execHosts` 轴。必须先把
`@deepseek-ai/dsh-client-ui-exec-host` 加入 profile `package.json` 的
`dsh.profile.bundles`：该官方 bundle 提供 `exec-host` 注册表、SSH 发现以及
`exec-host-policy` 路由；插件只补充
`environment-wsl-config` 等 WSL 行，不再重复插入
这些通用行。发行版需要 `bubblewrap`；没有兼容 Node 时，provider 会按上游固定
release 安装 Node 24.22.3 到 `~/.cache/dsh-wsl/environment/node/`；设置
`bootstrapNode: false` 可禁用该行为。引导会在发行版内探测 `uname -m` 与 libc：
x86_64/arm64 的 glibc 选 `linux-x64`/`linux-arm64`，x86_64 的 musl（如 Alpine）
选上游固定的 `linux-x64-musl`；arm64 musl 没有固定构建，会给出明确失败。该 musl
构建仍动态依赖发行版 C++ 运行库（`libstdc++.so.6` / `libgcc_s.so.1`，Alpine 需
先 `apk add libstdc++`），缺失时引导失败会打印加载器报错与 remedy。解压
优先用 `tar`，精简镜像缺少 `tar` 时回退到 `python3` 的 `tarfile`（openSUSE
Tumbleweed 的最小 WSL 镜像实测没有 `tar`/`gzip`/`unzip`）。

执行主机守护进程的 `--ripgrep` 也会自动安装与校验：provider 先探测发行版内
`rg`（或显式 `ripgrepPath`）并要求 `rg --version` 首行为 ripgrep 14.0.0 及以上；
缺失或过旧时默认从 npm registry 下载上游 `BOOTSTRAP_RELEASES` 固定的
`@vscode/ripgrep` 1.18.0 包（按 `uname -m` 选择 `linux-x64` / `linux-arm64` /
`linux-arm` / `linux-ia32` / `linux-riscv64` / `linux-s390x`），在宿主校验 tarball
的 SHA-512 SRI（大小上限 64 MiB），解压到发行版后校验 `package/bin/rg` 的
SHA-256 与 `--version`，再原子发布到
`~/.cache/dsh-wsl/environment/ripgrep/<version>/<target>/`（`rg` 与
`executable.sha256`）；缺少 `tar` 时同样回退到 `python3` 解包。`bootstrapRipgrep: false` 可禁用自动安装；`ripgrepSource`
可替换镜像（默认 `https://registry.npmjs.org`）。显式配置的绝对路径
`ripgrepPath` 若缺失、不可执行或版本低于 14 会直接报错，不会回退到托管安装；
自动引导失败时保持优雅降级（守护进程不带 `--ripgrep` 启动）。该引导只服务
Layer B 守护进程，Layer A 的 `glob`/`grep` 仍直接调用发行版 `rg`。

**rc.4 Desktop 的 V8 兼容运行时（opt-in）**：rc.4 `dsh-exec-host` 用
`node:v8` 传帧，Windows Desktop 的 Electron V8 与官方 Linux Node 不兼容；
若选择 execution host 后出现 `Unable to deserialize cloned data`，可在
`environment-wsl-config` 上设置 `daemonRuntime: electron`。默认仍是 `node`。
Electron 模式用官方 Linux Electron 的 `ELECTRON_RUN_AS_NODE=1` 运行 daemon，
启动前强制比较其 `process.versions.v8` 与 Host 完全一致；不匹配会 fail-closed，
不会伪装版本。`electronVersion` 为空时跟随 Host Electron 版本（当前
44.11.5 的 linux-x64/arm64 包校验和内置）；其他版本需提供 `electronSha256`。
`electronPath` 可指定发行版内已安装的 Electron 可执行文件；否则从
`electronSource`（默认 GitHub Electron releases）下载 zip、校验 SHA-256 后解压到
`~/.cache/dsh-wsl/environment/electron/<version>/<arch>/electron`（目标发行版需有
`unzip`；没有 `unzip` 时依次回退到 `bsdtar`、`python3` 或 Perl 的
`IO::Uncompress::Unzip`；若这些工具都不存在，准备流程会通过 `wsl.exe -u root`
安装 `unzip` 并重试上传，不会重新下载安装包。约 220 MB 解压体积）。若探测 Electron 时报告缺少共享库
（最小化 Debian/Fedora/openSUSE/Arch 默认没有 glib/GTK/NSS/ALSA），准备流程会通过
`wsl.exe -u root` 按发行版选择 `apt-get`、`dnf`、`zypper` 或 `pacman` 安装所需运行库并重试探测；
无法识别的包管理器会返回明确的失败信息。该模式只在需要跨 Electron/node:v8 的 rc.4
Desktop 上 opt-in。

`exec-host-policy` 把人在 New Session 里选中的 WSL 主机固定为会话的唯一机器；只有声明支持 execution host 的工具会走该主机，具体清单与本插件桥接/仅本地工具（`document_*`、`present`、`lsp`、`load_workspace_dependencies` 等）见 [EXEC-HOST-TOOLS.zh.md](EXEC-HOST-TOOLS.zh.md)。它与
`preset-wsl` 的 shell/fs takeover 是两条独立路径：前者服务宿主感知工具，后者继续
为整个 WSL 会话提供 shell、文件、搜索、终端等完整表面。两者可以同时存在，但
Session 的工作区仍须是 `\\wsl.localhost\<distro>\...` 路径，`preset-wsl` 才会选中
同一发行版；New Session 的主机选项本身不会移动本地工作区。

Layer B 只接受 WSL 原生目录：显式 `environment-wsl` 的 `cwd` 与
`workspaceRoot` 可用发行版内 Linux 绝对路径或同发行版 WSL UNC；Windows 盘路径、
跨发行版 UNC 和 `/mnt/<drive>` 会在创建 transport 时被拒绝，同发行版 UNC 会
归一化回 Linux 路径。收敛目标与阶段见仓库内的 Layer B 计划
`docs/superpowers/plans/2026-12-20-layer-b-convergence.zh.md`（不随 npm 包分发）。
`file-reference-wsl` 也读取同名的 `remoteWorkspaceStore`，使远程占位工作区的
`@` 文件引用通过根 `ctx.fs` 的远程索引取数；空配置现在指向与官方
`client-ui-exec-host.workspaces` 相同的 `$DSH_HOME/data/client-ui-exec-host/workspaces`（上游 `LocalFileReferenceService` 限额 `maxResults`、`maxEntries`、`excludedDirectories` 保持默认值）。
`wsl-shell-env` 的同名键也会从占位 marker 推导发行版，为远程会话提供
`DSH_WSL_DISTRO` / home / shell / ports 等环境事实。
`wsl-preflight` 读取同名键，对远程占位会话执行与 WSL UNC 会话相同的
bwrap / session-sandbox 启动前检查。
`wsl-cwd-prompt` 读取同名键，把远程会话的模型上下文 cwd/策略根显示为
marker 指定的远端 POSIX 路径。
`wsl-open-in-app` 读取同名键，把远程占位路径映射为对应的 Remote-WSL 编辑器 URI。

#### `environment-wsl-config` / `environment-wsl`

Layer B 的 `environment-wsl-config`（自动发现全部已安装 WSL 发行版）与 `environment-wsl`（显式单发行版）共享下表字段。手工在 profile `cordis.patch.yml` 覆盖 `environment-wsl-config` 时须保留 `daemonRuntime: electron`（Cordis 对单行 `config` 整块替换，不深度合并）；**设置 → WSL 环境** 策略卡会自动同步 8 个共享策略键及外层 `sandboxMode` 并保留该默认值。

| 键 | 默认 / shipped 值 | 说明 |
|---|---|---|
| `wslPath` | `wsl.exe` | 调用的 `wsl.exe` 可执行文件路径。 |
| `distro` | `''` | 仅 `environment-wsl`：必填的目标 WSL 发行版名称。 |
| `handle` | `''` | 仅 `environment-wsl`：自定义 `execHosts` handle（留空默认为 `wsl-<distro>`）。 |
| `displayName` | `''` | 仅 `environment-wsl`：自定义界面显示名称（留空默认为发行版名称）。 |
| `cwd` | `''` | 仅 `environment-wsl`：发行版内默认 WSL 原生工作目录（留空默认为发行版 `$HOME`）。 |
| `workspaceRoot` | `''` | 仅 `environment-wsl`：显式指定外层 `bwrap` 可写根（留空默认取 `cwd` 或发行版 `$HOME`）。 |
| `sandbox` | `true`（shipped） | 是否用外层 `bwrap` 包装守护进程；设为 `false` 与 `sandboxMode: danger-full-access` 等价，且禁用 `bwrap` 缺失 fail-closed。 |
| `sandboxMode` | `workspace-write`（shipped） | 外层守护进程 `bwrap` 档位：`workspace-write`、`read-only` 或 `danger-full-access`。设为 `danger-full-access` 时关闭外层 `bwrap`（允许 `danger-full-access` 会话访问 `/dev/kvm`、`sudo` 及 `$HOME` 外路径），普通受限会话仍受上游内层 `bwrap` 约束，但仅外层生效的加固不再作用于 Layer B，且 `doctor` 报 `environment.unconfined`。 |
| `sessionSandbox` | `auto`（shipped） | 守护进程持久 systemd user scope 策略：`auto`、`true` 或 `false`。 |
| `daemonRuntime` | 宿主判定；shipped 为 `electron` | 守护进程运行时：`electron`（与 Desktop Electron V8 匹配）或 `node`。手工覆盖时须显式保留 `electron`。 |
| `autoInstallSystemLibs` | `false` | 缺失 Electron 运行时系统库时是否允许通过发行版包管理器（root）自动安装；默认关闭。 |
| `electronPath` | `''` | 预装 Linux Electron 二进制路径；留空自动下载并安装固定版本。 |
| `electronVersion` | `''` | 引导时覆盖固定 Electron 版本号。 |
| `electronSha256` | `''` | 覆盖 Electron 版本或镜像时校验用的预期 SHA-256 十六进制摘要。 |
| `electronSource` | `https://github.com/electron/electron/releases/download` | Electron 发行包下载基址（Linux Electron 首次下载压缩包约 120 MB、解压后约 220 MB，由宿主侧拉取该基址下的 `v<version>/electron-v<version>-<target>.zip`）。可换成符合相同目录结构的镜像基址（例如 `https://npmmirror.com/mirrors/electron`），修改后需重启 DSH；压缩包仍会按内置固定或 `electronSha256` 的 SHA-256 校验，镜像站无法替换内容。首次下载失败时，**设置 → WSL 环境** 页面的「当前健康」区域会显示失败详情、一键「重试下载」按钮（走 `POST /api/wsl-env/status?action=runtime-retry&distro=<name>`，按发行版单飞复用 `wslEnvironmentRuntime`）以及当前下载源与镜像配置行提示（可复制 `electronSource` 配置行）。 |
| `writableRoots` | `[]` | 外层 `bwrap` 与 `execHosts.define()` 额外授权的可写目录（与 `wsl-shell` / `wsl-fs` / `sandbox-wsl` 同步）。 |
| `writableRootsByDistro` | `{}` | 按发行版覆盖 `writableRoots`（空列表表示该发行版不额外授权）。 |
| `readonlySubpaths` | `[]` | 在 `workspace-write` 下位于工作区或可写根内、重新以 `--ro-bind` 设为只读的物理 Linux 子路径。 |
| `remoteWorkspaceStore` | `''` | 官方远程工作区占位仓库路径（空值使用默认位置）；外层 `bwrap` 启动时会据此自动绑定位于 `$HOME` 之外、已注册且通过物理非符号链接校验的 Layer B 工作区（缺失、软链或与 `denyReads` 冲突的条目只跳过并打日志，新增外部工作区会在守护进程空闲时自动回收重启）。 |
| `allowDevices` | `[]` | 可选设备透传白名单，目前只接受 `["kvm"]`（映射到发行版物理 `/dev/kvm` 字符设备），默认关闭；可在 **设置 → WSL 环境** 策略卡中按固定白名单开关管理（开启时显示风险提示并需确认保存），同步写入 `environment-wsl-config`、`wsl-shell` 与 `sandbox-wsl`。挂载前在发行版内校验目标存在、不是符号链接且为字符设备，校验通过才在 `--dev /dev` 后追加 `--dev-bind /dev/kvm /dev/kvm`；缺失、软链或非字符设备只跳过并向日志输出诊断，不会让守护进程启动失败。Layer B 下上游内层 `bwrap` 仍对 `workspace-write` / `read-only` 会话套硬编码 `--dev /dev`，因此外层透传只对 `danger-full-access` 会话可见；开放设备节点会增加受限进程可触达的内核攻击面，`enforcement` 仍为 `partial`。 |
| `denyReads` | `[]` | 在外层 `bwrap` 中遮蔽的发行版敏感路径（仅外层开启时作用于 Layer B）。 |
| `socketIsolation` | `off` | 外层 `bwrap` 的 socket 遮蔽档位：`off`、`session-bus` 或 `strict`（仅外层开启时作用于 Layer B）。 |
| `interopVisibility` | 未设置；有效默认值为 `visible` | 外层 `bwrap` 的 WSL 互操作可见性：`visible`、`masked` 或 `disabled`（仅外层开启时作用于 Layer B）。 |
| `networkIsolation` | `inherit` | 外层 `bwrap` 网络命名空间策略：`inherit` 或 `none`（仅外层开启时作用于 Layer B）。 |
| `nodePath` | `node` | 显式发行版内 Node 可执行文件路径或命令名。 |
| `bootstrapNode` | `true`（shipped） | 缺失兼容 Node 时自动安装上游固定 Node 24.22.3。 |
| `nodeSource` | `https://nodejs.org/dist` | 启用 `bootstrapNode` 时下载 Node 压缩包的镜像基址。 |
| `daemonPath` | `''` | 显式指定上游 `daemon.js` 路径（留空从已安装的 `@deepseek-ai/dsh-exec-host` 解析）。 |
| `bootstrapRipgrep` | `true`（shipped） | 缺失兼容 `rg`（>= 14.0.0）时自动安装上游固定 `@vscode/ripgrep` 1.18.0。 |
| `ripgrepPath` | `''` | 显式发行版内 `rg` 路径或命令名；留空自动探测。 |
| `ripgrepSource` | `https://registry.npmjs.org` | 引导固定版本 `@vscode/ripgrep` 时使用的 npm 源基址。 |
| `include` | `[]` | 仅 `environment-wsl-config`：可选的发行版白名单；为空表示纳入全部已发现发行版。 |
| `exclude` | `["docker-desktop", "docker-desktop-data"]` | 仅 `environment-wsl-config`：跳过的发行版列表。 |
| `pollIntervalMs` | `0` | 仅 `environment-wsl-config`：后台周期刷新间隔（毫秒）；`0` 表示仅挂载时发现一次。 |
| `killGraceMs` | `2000` | 关闭守护进程时在调用方 `killGraceMs` 之外附加的 `SIGKILL` 宽限（毫秒）。 |

在下表中，**shipped** 表示该值在随包行中被显式设置。
其他值是 schema 默认值。省略的键使用 schema 默认值。

## 配置 `wsl-shell` 和 `wsl-fs`

这两行嵌套在 `preset-wsl` 内，建议使用辅助脚本修改其配置：

```bash
pnpm run preset --distro Ubuntu --session-sandbox false
# 已通过 npm/DSH 插件安装时也可免克隆直接执行：
npx dsh-wsl-preset --distro Ubuntu --session-sandbox false
```

支持的修改选项包括 `--distro`、`--session-sandbox`、`--sandbox`、
`--mask-windows-drive`、`--interop-visibility`、`--network-isolation`、`--socket-isolation`、`--strict`、`--agent-backend`、
`--writable-roots`、`--deny-reads`、`--display-name` 与 `--description`。不带 `--out` 时，脚本将完整的 `preset-wsl` 配置块打印到标准输出，供手动合并进 profile。使用 `pnpm run preset --check <file>` 可检测直接按 `id` 指向嵌套行的常见错误并输出修正建议。注意：`--out` 会整体替换目标文件并覆盖其他无关配置（若目标文件已存在且未包含 `preset-wsl`，须额外传入 `--force`），已有配置建议手动合并。

手动编辑 preset 时必须整行替换 `preset-wsl`，其 `config` 不会做深度合并：须完整保留 `id`、`order` 与 `plugins` 数组中的所有条目。推荐先从当前 profile 的 `cordis.patch.yml` 复制完整块后再调整嵌套值，且每次插件升级更新默认 preset 后都应重新对齐。

### Preset 显示名

`preset-wsl` 与 Layer B 的 `preset-wsl-exec-host` 在声明中带有中文 `name`/`description`。
上游 preset registry 不会翻译用户声明的元数据，因此插件自带的 `wsl-preset-meta` 行会在
非中文界面把这两组**随包中文文案**显示为英文（例如 `Standard mode (WSL)`）；
中文界面保持原样，切换语言后无需重启即可刷新选择器与会话标题。
操作者自行写入的定制 `name`/`description` 不会被改写，如需固定自定义显示文案，
可运行 `pnpm run preset --display-name 'Standard mode (WSL)' --description '…'`
生成整行覆盖块（其余键仍按上文要求完整保留）。

### `wsl-shell`

| 键 | 默认 / shipped 值 | 说明 |
|---|---|---|
| `distro` | `''`（shipped） | 空或 `auto` 跟随请求工作目录所属的发行版。`default` 选择 WSL 默认发行版；给出名字则把命令固定到该发行版。 |
| `shell` | `''` | 空则解析发行版用户的登录 shell（先 `getent passwd`，再 `$SHELL`）。两条探测都失败时命令直接报错，而不是落到另一个 shell——在此设置绝对 Linux 路径可固定一个。 |
| `loginShell` | `true`（shipped） | 对 POSIX shell 使用登录语义。非 POSIX shell 使用各自的命令形式。 |
| `agent` | `true` | 使用常驻 agent。不可用时，命令走一次性的 `wsl.exe` 路径。设为 `false` 则总是走该路径。Cwd 与沙箱拒绝会被直接返回。 |
| `agentBackend` | `auto`（shipped） | `auto` 选择包内 `agent/native/linux-<arch>/dsh-wsl-agent` 的静态 musl 二进制或 `DSH_WSL_AGENT_NATIVE` 覆盖；否则使用 shell agent。`native` 在准备失败时报错；`shell` 强制使用 shell agent。适用于命令、共享读取以及所有受限写入（会话 runtime 和未启用/回退时的按策略受限写入驻留均包含）：受限写入在每次启动时于同一 `bwrap` profile 内直接运行原生二进制或 `sh wsl-agent.sh`；原生缓存路径若被 `denyReads` 或 `interopVisibility: masked` 的 `/mnt` 遮蔽，`auto` 回退到 shell 驻留，`native` 则显式拒绝。 |
| `sessionSandbox` | `false`；shipped 为 `auto` | `auto`（shipped 默认）在 systemd 与 Linger 就绪时把会话跑在持久的 systemd user scope 中，否则自动回退为按命令 `bwrap` 隔离。`true` 严格要求会话 scope（要求 `agent: true`、systemd 为 PID 1、`systemd-run` 与 `loginctl enable-linger <user>`）。`false` 始终使用按命令沙箱。结果会报告 `sessionScope: 'session'` 或 `'per-command'`。 |
| `sandbox` | `true` | 用 `bwrap` 约束命令。`bwrap` 缺失或不可用时关闭（fail closed）。`false` 则不加约束地运行命令。 |
| `interopVisibility` | 未设置；有效默认值为 `visible` | `visible`、`masked` 或 `disabled`。见 [Windows interop](#windows-interop)。 |
| `socketIsolation` | `off` | 受限进程不能触达的 socket 面：`off`、`session-bus` 或 `strict`。见 [Socket isolation](#socket-isolation)。 |
| `networkIsolation` | `inherit` | 受限命令的网络命名空间策略：`inherit`（共享发行版网络栈）或 `none`（向 `bwrap` 传入 `--unshare-net`，沙箱内仅保留 loopback）。在按命令沙箱、一次性回退和会话 runtime 上行为一致；启用 `none` 且 `sessionSandbox` 激活时会按隔离网络派生独立 runtime；在 `danger-full-access` 或 `sandbox: false` 下不生效。若未关闭互操作，Windows 互操作进程仍拥有宿主网络，`enforcement` 仍为 `partial`。 |
| `denyReads` | `[]` | 对受限会话隐藏的发行版路径（`~` 可用）。命令看到的是空的只读目录或读不出内容的文件——这一面以 `interopVisibility: masked` 加 `socketIsolation: strict` 为前提，默认配置下只挡得住直接读取；读文件、列目录工具对名单内的路径报 `FS_READ_DENIED`，搜索工具拒绝目标落在名单里的搜索。条目要落在发行版自己的文件系统上，Windows 盘上的路径会被拒绝。`wsl-shell`、`wsl-fs`、`subprocess-wsl` 三行写同一份名单，彼此没有联动。见 [Hidden paths (denyReads)](#hidden-paths-denyreads)。 |
| `allowDevices` | `[]` | 可选设备透传白名单，目前只接受 `["kvm"]`，默认关闭；可在 **设置 → WSL 环境** 策略卡中管理并同步到 `environment-wsl-config`、`wsl-shell` 与 `sandbox-wsl`。每个名字先在发行版内校验为存在、非符号链接的物理字符设备，再在 `--dev /dev` 后追加 `--dev-bind`；缺失或无效节点只跳过并输出诊断，不会让命令失败。按命令 profile、驻留 agent、会话 runtime 与一次性回退路径都会应用该透传（Layer A 的 `workspace-write` / `read-only` 命令可见设备；`danger-full-access` 本就跳过 `bwrap`）；开放设备节点会扩大内核攻击面，`enforcement` 仍为 `partial`。本键不在 `wsl-fs` / `fs-routing` 上提供。 |
| `writableRoots` | `[]` | `workspace-write` 下额外可写的发行版目录（`~` 可用），用于工具链缓存等。linked worktree 的共享 Git 目录自 2026-12-01 起由 `wsl-worktree-grants` 行自动授权（镜像上游 `sandbox-policy-git`），无需手工条目；手工条目仍有效。条目必须是已存在的物理目录；已在工作区、`/tmp`、`/dev/shm` 内或嵌套在另一条授权内的条目会被忽略。`wsl-fs` 上应配置同一列表。多发行版机器可用 `writableRootsByDistro` 按发行版覆盖（空列表表示该发行版不额外授权），同一映射也要写到 `wsl-fs` 与 `sandbox-wsl`。`wsl-worktree-grants` 在自动授权前会检查这些行级授权：若已有 `writableRoots` 覆盖共享 Git 目录，就不再添加授权，避免会话能通过既有可写根伪造 worktree 指针。见[工具链缓存](#工具链缓存与额外可写目录)。 |
| `remoteWorkspaceStore` | `''`（shipped） | 官方远程工作区占位仓库，与 `fs-routing` / `sandbox-wsl` 使用同一路径；空值选择默认位置。仅用于把共享策略 `additionalWritableRoots` 中指向同一发行版的 Layer B Windows 占位路径经 marker 归一化为 Linux 路径；普通 Windows 路径、其他发行版的占位或损坏的 marker 仍按原规则失败关闭。 |
| `cwd` | `''` | 默认工作目录。空则使用发行版用户家目录。 |
| `timeoutMs` / `maxTimeoutMs` | `120000` / `600000`（shipped） | 默认的单次调用超时，以及一次调用可请求的最大超时。 |
| `wslPath` | `wsl.exe` | `wsl.exe` 的路径。 |
| `hostCwd` | 未设置 | `wsl.exe` 进程的 Windows 工作目录。可用时默认为 `%SystemRoot%`。 |
| `forwardEnv` | `[]` | 额外通过 `WSLENV` 转发的宿主环境变量名。见 [环境变量转发](#环境变量转发)。 |

### `wsl-fs`

| 键 | 默认 / shipped 值 | 说明 |
|---|---|---|
| `distro` | `''`（shipped） | 空或 `auto` 跟随目标路径所属的发行版。`default` 选择 WSL 默认发行版；给出名字则固定文件系统。 |
| `restrictToDistro` | `true`（shipped） | 固定发行版时，以 `FS_OUTSIDE_DISTRO` 拒绝属于其他发行版共享的路径。 |
| `sandbox` | `true` | 按沙箱策略检查写入。`bwrap` 不可用时，受限写入关闭（fail closed）。 |
| `sessionSandbox` | `false`; shipped 为 `auto` | 使用与 `wsl-shell` 相同的会话 runtime。`auto`（shipped 默认）在会话 runtime 不可用时回退到按策略约束的常驻 agent。 |
| `interopVisibility` | 未设置；有效默认值为 `visible` | `visible`、`masked` 或 `disabled`。与 `wsl-shell` 的键同义；受限写入及其 session runtime 使用它。两行的值必须一致，否则命令与写入会各自拿到一个 runtime。见 [Windows interop](#windows-interop)。 |
| `socketIsolation` | `off` | 与 `wsl-shell` 同义的 socket 姿态；受限写入 resident 与其 session runtime 使用。命令、写入与路由三行应保持一致。见 [Socket isolation](#socket-isolation)。 |
| `denyReads` | `[]` | 对本行的文件工具隐藏的发行版路径（`~` 可用）。读文件、列目录工具对名单内的路径报 `FS_READ_DENIED`，变更工具同样拒绝；列目录不列出名单内的子项。落在大小写不敏感文件系统（如 Windows 盘）上的条目会被拒绝。受限写入 resident 带上同一份遮蔽，与命令共用挂载表。`wsl-shell`、`wsl-fs`、`subprocess-wsl` 三行写同一份名单，彼此没有联动。见 [Hidden paths (denyReads)](#hidden-paths-denyreads)。 |
| `writableRoots` | `[]` | 与 `wsl-shell` 的键同义、同规则。受限写入与命令必须看到同一挂载表，因此两行应配置同一个列表；按发行版覆盖的 `writableRootsByDistro` 也要与 `wsl-shell`（以及 `sandbox-wsl`）保持同一份映射。见[工具链缓存](#工具链缓存与额外可写目录)。 |
| `remoteWorkspaceStore` | `''`（shipped） | 与 `wsl-shell` 使用同一官方远程工作区占位仓库；用于把共享策略中同一发行版的 Layer B Windows 占位可写根归一化为 Linux 路径，其他 Windows 路径仍失败关闭。 |
| `cwd` | `''` | 相对路径的基准目录。空则使用发行版用户家目录。 |
| `watchMaxDepth` | `0` | 监视整棵树。正值深度使用有界轮询，可能遗漏边界以下的变更，直到边界之上发生变更触发回调。 |
| `wslPath` | `wsl.exe` | `wsl.exe` 的路径。 |
| `diffBasisMaxBytes` | `10485760` | 覆盖写入 diff 每一侧的 UTF-8 字节上限。更大的文件不带 diff 直接写入。 |

### 工具链缓存与额外可写目录

`workspace-write` 默认仅授权会话工作区与临时目录（`/tmp`，开启会话 runtime 时使用发行版真实 `/tmp`）。npm、pnpm、cargo 等工具常将包缓存写入 `$HOME` 下，导致安装未缓存依赖时触发 `EROFS`。为**嵌套的** `wsl-shell` 与 `wsl-fs` 两行配置同一组额外目录即可解决（经 `ctx.sandbox` 下发的受限命令还要在 `sandbox-wsl` 上配置同一列表；可通过 `pnpm run preset --writable-roots '~/.npm,~/.cache'` 生成，或手动填入）：

```yaml
              - id: wsl-shell
                config:
                  writableRoots: ['~/.npm', '~/.cache', '~/.local/share/pnpm']
              - id: wsl-fs
                config:
                  writableRoots: ['~/.npm', '~/.cache', '~/.local/share/pnpm']
```

规则说明：

- `~` 与 `~/...` 按发行版用户家目录展开，其余条目须为绝对 Linux 路径。
- 目录必须已存在且为物理目录（符号链接将被拒绝）；请提前 `mkdir -p` 或在无沙箱命令中创建。策略卡的“创建缺失目录”同样要求从展开后的根目录到目标为止每一段都不是符号链接；只把最后一段指向外部也会被拒绝，且不会创建任何目录。
- 已包含在工作区、`/tmp`、`/dev/shm` 内或嵌套在其他授权条目下的路径会被自动去重忽略，避免无意义的 symlink 重定向风险。
- `wsl-shell` 与 `wsl-fs` 两行的有效列表必须一致，否则命令与受限写入会挂载不同视图并各自派生独立的 session runtime。
- 该配置仅对 `workspace-write` 生效，`read-only` 会忽略它，`danger-full-access` 则不启用沙箱。
- 安全边界：授权目录内的可执行内容（如包缓存里的二进制或脚本）可被后续构建读取执行；这属于**显式收敛**的可写边界，并非关闭沙箱，`enforcement` 仍为 `partial`。
- 宿主共享的 `sandboxPolicy.additionalWritableRoots` 同样有效（支持同发行版 UNC 或 Linux 路径）；指向同一发行版的 Layer B Windows 占位路径会经 `remoteWorkspaceStore` 的 marker 归一化为 Linux 路径。该策略作用域覆盖整个 profile；若同一 profile 并存 Windows 与 WSL 会话，优先使用上述插件键更为安全。

**按发行版覆盖（`writableRootsByDistro`）。** 上面的 `writableRoots` 是共享列表：所有没有单独配置的发行版都用它。多发行版机器上，缓存通常只在一个发行版里存在，而运行时会对每个发行版逐一校验授权目录的物理存在性，缺一个就拒绝该发行版的全部受限命令与文件写入——共享列表会让其它发行版整会话不可用。因此三处可写根行都支持按发行版覆盖：

```yaml
writableRoots: ['~/.npm']                       # 共享列表：所有未单独配置的发行版
writableRootsByDistro: {"ubuntu":["~/.npm","~/.cache"],"Debian":[]}
```

规则：

- 键是发行版名（字母、数字、`.`、`_`、`-`）；值是 Linux 路径或 `~/...`，条目规则与 `writableRoots` 相同；名字先按精确匹配，再按大小写不敏感匹配。
- 映射里有条目的发行版使用该列表**原样**生效，不再叠加共享列表；**空列表表示该发行版不额外授权任何目录**（工作区、`/tmp`、`/dev/shm` 仍可写）。
- 没有条目的发行版回退到共享 `writableRoots`。
- 同一份映射要同时写在 `wsl-shell`、`wsl-fs` 与 `sandbox-wsl` 三处（与 `writableRoots` 同规则）；每处解析出的该发行版列表不一致时，`doctor` 会像共享列表一样告警。
- 侧栏策略卡片的缓存小节按同一语义提供「路径作用域」选择器：选「所有发行版（共享列表）」编辑共享列表，选「仅 `<发行版>`」编辑该发行版的覆盖列表，「改用共享列表」删除该发行版的覆盖。

`doctor` 的 `sandbox.grants` 会按发行版解析可写根（该发行版有覆盖就用覆盖，否则用共享列表），展示各行配置路径、展开后的绝对路径及物理目录校验结果，并在各行不一致时告警（不会主动建目录或改写配置）。某个发行版缺授权目录时该项是 blocker（裁决 `blocked`），文案说明该发行版的受限命令与文件写入会被拒绝。`pnpm run probe:cache-write` 可在真机上同时覆盖 per-command profile 与 session runtime 两条链路，验证授权目录可写而兄弟目录保持 `EROFS`。

### `fs-routing`

这个顶层行为根级 `ctx.fs` 调用提供服务。它把发行版 UNC 路径
路由到 agent 支撑的文件系统，把盘符路径路由到宿主文件系统。它的
发行版设置独立于 `wsl-fs`。
Loader 在挂载该行之前会校验宿主和发行版设置；
被 schema 拒绝的值会阻止路由器启动。字段值为 `null`
时使用其 schema 默认值。

| 键 | 默认 / shipped 值 | 说明 |
|---|---|---|
| `distro` | `''`（shipped） | 空或 `auto` 把每条 UNC 路径路由到其命名的发行版。`default` 选择 WSL 默认发行版；给出名字则固定路由。 |
| `wslPath` | `wsl.exe`（shipped） | `wsl.exe` 的路径，用于解析默认发行版。 |
| `sandbox` | `true`（shipped） | 按 `ctx.sandboxPolicy` 检查被路由的变更；`bwrap` 不可用时关闭（fail closed）。无论该围栏启用与否，该行都报告 `sandboxMode: undefined`。 |
| `interopVisibility` | 未设置；有效默认值为 `visible` | 受限的被路由写入及其 session runtime 的 WSL interop 可见性（`visible`、`masked` 或 `disabled`）。见 [Windows interop](#windows-interop)。 |
| `socketIsolation` | `off`（shipped） | 路由根平面按策略创建的受限 resident 使用同一 socket 姿态。见 [Socket isolation](#socket-isolation)。 |
| `restrictToDistro` | `true`（shipped） | `distro` 被固定时，拒绝属于其他发行版共享的路径。 |
| `watchMaxDepth` | `0`（shipped） | 监视整棵树。正值深度使用有界轮询。 |
| `remoteWorkspaceStore` | `''` | 远程工作区占位 store；空值使用与官方一致的 `$DSH_HOME/data/client-ui-exec-host/workspaces`（未设 DSH_HOME 时为 `~/.dsh/data/client-ui-exec-host/workspaces`），显式路径可覆盖。根 `ctx.fs` 对其中占位路径的 stat/lstat/list/读取改走 WSL execution host，写操作拒绝，watch 优先使用按发行版复用的发行版内 Node `fs.watch` 事件中心（零稳态 daemon RPC，并执行 `denyReads` 校验；探测失败或命中掩码时分别报 `FS_IO_ERROR` / `FS_READ_DENIED`），不可用时回退单 RPC 自适应退避轮询（1s–5s）；普通本地路径与 WSL UNC 不受影响。 |
| `distroCwd` | `''` | 默认发行版工作目录；空则使用发行版用户家目录。 |
| `cwd` | `process.cwd()` | 宿主文件系统后端的工作目录。 |
| `diffBasisMaxBytes` | `10485760` | 宿主与被路由后端共享的覆盖写入 diff 上限。 |

根路由器是应用层的，不属于会话，因此不使用
`sessionSandbox`。

### 选择器与终端行

| 行 | 键 | 默认 / shipped 值 | 说明 |
|---|---|---|---|
| `directory-picker-wsl` | `preferredDistro` | `''`（shipped） | 首位展示的发行版，也是 Home 位置使用的发行版。 |
| | `includeHostHome` | `true`（shipped） | 提供 Windows 路径分支；该分支从驱动器根开始。 |
| | `maxEntries` | `1000`（shipped） | 单个目录返回的最大条目数。 |
| | `wslPath` | `wsl.exe` | `wsl.exe` 的路径。 |
| | `distroCacheMs` | `5000` | 发行版列表的缓存时长。 |
| `subprocess-wsl` | `distro` | `''`（shipped） | 空或 `auto` 跟随启动目录所属的发行版。`default` 选择 WSL 默认；给出名字则固定发行版。 |
| | `shell` | `''` | 在发行版内固定的 shell。空则由 `wsl.exe` 选择登录 shell。 |
| | `loginShell` | `true` | 固定 shell 时的登录语义。 |
| | `hostSessions` | `true` | 在 Windows 文件夹上打开的会话，会在该文件夹中获得宿主 PowerShell。WSL 文件夹会话使用发行版 shell。设为 `false` 则所有会话都使用 composition 拥有的终端。 |
| | `terminalIdleReclaim` | `true` | 依据被标记的进程回收空闲的发行版终端。活动状态未知时暂停回收。 |
| | `cwd` | `''` | 未提供启动目录时的回退目录。 |
| | `wslPath` | `wsl.exe` | `wsl.exe` 的路径。 |
| | `hostCwd` | 未设置 | `wsl.exe` 进程的 Windows 工作目录。可用时默认为 `%SystemRoot%`。 |
| | `forwardEnv` | `[]` | 额外通过 `WSLENV` 转发的宿主环境变量名。 |
| | `denyReads` | `[]` | 搜索工具用的名单；与 `wsl-shell`、`wsl-fs` 写同一份。见 [Hidden paths (denyReads)](#hidden-paths-denyreads)。 |
| | `remoteWorkspaceStore` | `''` | 与 `fs-routing` 相同的官方远程工作区占位目录仓库路径；非空时 `workspace-files.search` 对占位 cwd 的 `rg` 通过该工作区注册的 WSL execution host 只读执行，不会在 Windows 空占位目录搜索。需同时挂载 `execHosts`。 |

随包还会注入宿主行 `directory-picker-browse-surface`
（`@deepseek-ai/dsh-client-ui-directory-picker-browse`）。它提供浏览器里的
对话框本体；`directory-picker-wsl` 提供该对话框调用的后端，所以禁用选择器
行并不会移除对话框。宿主行不接受配置。

### 其他顶层行

| 行 | 键 | 默认值 | 说明 |
|---|---|---|---|
| `workspace-changes-wsl` | `remoteWorkspaceStore` | `''` | 官方远程工作区占位仓库路径；非空时远程占位会话的 turn 变更记录、summary 与文件 diff 使用 WSL 内 `RemoteChangeRecorder`，Host 本地会话仍使用上游 `workspace-changes` recorder。其余 `timeoutMs`、`outputMaxBytes`、`maxFiles`、`maxFileBytes`、`diffTimeoutMs` 继续按上游默认值生效。 |
| `wsl-remote-workspaces` | `remoteWorkspaceStore` | `''` | 官方远程工作区占位仓库路径；空值使用默认位置，服务远程工作区占位创建与会话路径解析 HTTP 端点。 |
| | `allowedHosts` | `[]` | 可选的允许 WSL handle 白名单；为空时从实时 `execHosts` 注册表推导已启用 handle。 |
| `run-code-guard` | `remoteWorkspaceStore` | `''` | 远程占位会话中 fail-closed 拒绝 `load_workspace_dependencies` 与未桥接的 `document_*`；`run_code` 仅在 `ptc-runtime-wsl` 已挂载并证实该会话的主机为 WSL 主机时放行（标记损坏或 `ssh-*` 等非 WSL 主机仍拒绝 `run_code`）；`present`、`document_render` 通过已路由的 `ctx.fs` 可用；`lsp` 在 WSL 执行主机上放行（由 preset 的 `lsp-wsl` 隔离组提供发行版内语言服务器），非 WSL 主机继续拒绝；`document_convert` / `document_recalculate` 在 WSL 执行主机上经输出路径桥映射为 `/mnt/<drive>/...`（校验在 `officeKit.outputDirectory` 内、拒绝显式宿主输入、daemon 实读校验），盘符被遮蔽时 fail-closed；`enter_worktree` / `exit_worktree` 与 `ctx.worktrees` 预启动/生命周期经 WSL worktree 桥在当前远程工作区仓库的 `.agents/worktrees` 内运行 daemon Git，原子切换本地占位子路径与 host cwd 并写入 `plugin:worktree/*` 记录（非 WSL 主机拒绝）。Host 会话不受影响。 |
| `ptc-runtime-wsl` | `enabled` | `true` | 在 WSL 发行版内运行 `run_code`。该行包装根 `ptcRuntime`：cwd 或沙箱策略解析为 Layer A UNC 工作区或 Layer B 执行主机的调用，会在按发行版隔离的上游 Node PTC worker 中执行，并受会话策略对应的 `bwrap` 隔离约束（`environment-wsl-config` 保持沙箱开启时，Layer B 的 `danger-full-access` 调用仍在守护进程外层 profile 内运行）。Windows 工作区原样透传。设为 `false` 恢复上游宿主运行时，`run_code` 在 WSL 执行主机上重新被拒绝。 |
| | `wslPath` | `wsl.exe` | `wsl.exe` 路径；留空时沿用 `wslEnvironmentPolicy` 的值。 |
| | `nodePath` | `node` | 在发行版内启动 worker 的 Node 可执行文件；`environment-wsl-config` 设置了有效值时以其为准。 |
| | `bootstrapNode` | `true` | 发行版 Node 缺失或不受支持时安装固定版本的托管 Node；`environment-wsl-config` 设置了有效值时以其为准。 |
| | `nodeSource` | `https://nodejs.org/dist` | 托管 Node 引导下载所用的镜像基址。 |
| | `ptcBootstrapPath` | `''` | 上游 `@deepseek-ai/dsh-ptc-runtime-node` worker 包（`lib/process.js`）的显式宿主路径。留空则从已安装的 DSH 宿主解析；无法解析时该行保持未激活（输出警告），`run_code` 继续被拒绝。 |
| | `remoteWorkspaceStore` | `''` | 用于识别 Layer B 工作区的官方远程工作区占位仓库路径；空值使用默认位置。`wslEnvironmentPolicy` 设置了有效值时以其为准。 |
| `wsl-worktree-grants` | `remoteWorkspaceStore` | `''` | 官方远程工作区占位仓库路径；为空时使用默认位置，同时覆盖 Layer A UNC 与 Layer B 占位 linked worktree 的共享 Git 目录自动授权。 |
| `wsl-workspace-migration` | `autoMigrate` | `true`（shipped） | 首次启动时自动批量迁移旧 Layer A 工作区；设为 false 只关闭自动批量迁移，新工作区仍创建为 Layer B。该行在官方 bundle 缺失时仍挂载，以保留状态、回滚与请求队列服务。 |
| | `defaultMode` | `b`（shipped） | `b` 为默认；`a` 是操作员紧急回退，禁用透明转 Layer B 与自动迁移。 |
| | `remoteWorkspaceStore` | `''`（shipped） | 与 `fs-routing` / `subprocess-wsl` 使用同一官方远程工作区占位仓库路径。 |
| `wsl-session-modes` | `repairLegacySessions` | `true`（shipped） | 打开/解析会话时按 cwd 修复不合法模式；判断使用会话当前有效/记录的 preset（projection、`presetForSession`、header 或默认 preset），不只看 header 是否为 `standard`；目标按 cwd 决定，完整判定表见 [MIGRATION.zh.md](MIGRATION.zh.md#layer-b-迁移)。`windowsWorkspaces`/`wslWindowsWorkspaces` 批准的路径保留既有 host/A 会话，但显式 B 会话会被按路径修复（分别到宿主 preset / A）。修复追加一次 `agent-preset/selected`，不重写 header（pre-WSL `standard` 保持 `standard`），会话 ID、标题与历史保留；合法 A/B 会话（即使与工作区类型不匹配）不转换。`false` 同时关闭自动修复与显式修复 POST（`AUTO_REPAIR_DISABLED`），会话保持当前模式并显示待修复/自动关闭提示。运行中 turn、目标不可用与自定义/其他 preset 不自动改写。B 占位识别按路径后缀布局 `...\data\client-ui-exec-host\workspaces\<16-hex>\<name>`（与实际根目录无关）；不在该布局的自定义 `remoteWorkspaceStore` 不在契约内。该行同时提供 `sessionModes` 服务与 `session.mode-seam` doctor 行。 |
| `auto-preset` | `preset` | `wsl` | 会话工作区位于发行版内时绑定的 preset。只有合规的发行版目录，或用户在客户端醒目的同意对话框中明确批准的 Windows 原生目录，才可以使用它；未批准的路径即使注册表选中默认是 `wsl` 也会改用宿主 preset。显式选择的其他非 WSL preset 保持不变。 |
| | `attempts` | `6` | 绑定 preset 的尝试次数。 |
| | `retryMs` | `150` | 两次尝试之间的延迟，单位毫秒。 |
| | `windowsWorkspaces` | `[]` | 以 Windows 访问方式打开的发行版目录（UNC 路径）。这些路径下的会话保留宿主 preset；添加工作区时的访问方式选择会写入这里，设置页可改回。落在这些目录的会话会在输入框上方与 **WSL 环境** 面板中被点明，并提供回到发行版环境的办法。 |
| | `wslWindowsWorkspaces` | `[]` | 在阻塞式同意对话框中勾选确认、明确批准使用 WSL 模式的 Windows 原生目录。只有客户端里明确的 WSL 选择才会写入；在设置页移除条目即可撤销，之后会重新弹出确认。 |
| `wsl-status` | `cacheMs` | `15000` | 单个发行版判定在内存中的新鲜时间，单位毫秒（最后一次结果另行持久化）。 |
| | `timeoutMs` | `90000` | 单次检查或修复运行的死线，单位毫秒。doctor 的 `--probe-timeout` 由它推导（`2T + 2s` 低于该预算），一次卡住的探针在自己的截止时间内落地，而不是被外层整体杀掉。 |
| | `wslPath` | `wsl.exe` | 列出发行版用的 `wsl.exe`。 |
| `wsl-open-in-app` | `executable` | `''` | 会话页头“在应用中打开”动作使用的编辑器可执行文件。空则从常见的 Windows 安装位置解析 VS Code，再回退到 `PATH` 上的 `Code.exe`。 |
| | `watchMs` | `1500` | 每次启动的早期失败观察窗口，单位毫秒；编辑器在该窗口内退出会报告为启动失败。 |
| `wsl-preflight` | `distro` | `''` | 要检查的发行版。空或 `auto` 跟随会话工作区。 |
| | `wslPath` | `wsl.exe` | `wsl.exe` 的路径。 |
| | `sandbox` | `true` | 运行会话启动时的 `bwrap` 检查。 |
| | `sessionSandbox` | `auto` | 同时检查 systemd、user manager、`systemd-run` 和 Linger；`auto` 下缺失时降级提示回退按命令隔离，`true` 严格要求。profile 不使用会话 runtime 时设为 false。 |
| | `startup` | `true` | 插件加载时（即安装 + 重启后）对 pin 的或 WSL 默认发行版预先运行同一组检查，让判定在任何会话打开之前就出现在日志里。只探测 WSL 报告已在运行的发行版：加载期探测从不启动停止的发行版，停止的发行版由会话打开时的检查覆盖。 |
| `wsl-shell-env` | `distro` | `''` | 用于填充 `DSH_WSL_*` 环境事实的发行版。 |
| | `portsRefreshMs` | `10000` | 监听端口快照的刷新间隔，单位毫秒；下限 1000，更小的值按 1000 处理。 |
| | `wslPath` | `wsl.exe` | 本行探测与端口扫描使用的 `wsl.exe`。与 `wsl-shell`/`wsl-fs` 行的自定义 transport 保持一致时，扫描复用同一驻留，而不是在默认可执行文件下每个 distro 再起一个。 |
| `wsl-cwd-prompt` | `enabled` | `true`（shipped） | 把 runtime context 的工作目录条目改写为发行版的 POSIX 形式。 |
| `wsl-windows-paths` | `enabled` | `true` | 自动发现 Windows 映射到 WSL 根目录的盘符（`Win32_MappedLogicalDisk`），在 `GET /api/wsl-env/windows-paths` 发布当前视图；为 WSL 会话追加一条运行上下文提示，并让正文下方的预览条列出旧链接对应的 Windows 盘路径。关闭后不改写提示、不列出映射链接。 |
| | `refreshMs` | `5000` | 映射表在 Host 内存中的复用时间，单位毫秒；浏览器请求带 `refresh=1` 时强制重新探测。 |
| | `probeTimeoutMs` | `8000` | 单次 PowerShell 探测的超时，单位毫秒。探测失败保留上一次成功的映射，只记录 `error`；没有映射时不显示预览条。 |
| `wsl-update-check` | `enabled` | `true` | 插件是否向应用的插件管理器查询更新的稳定版。结果经 `DSH_WSL_PLUGIN_UPDATE` 送达；后台检查从不安装（面板的一键升级是独立的显式 POST）。 |
| | `intervalMs` | `86400000` | 检查间隔，单位毫秒（启动后 2–10 分钟首查）；下限一分钟。 |
| `wsl-plugin-update` | `cacheMs` | `600000` | 面板内版本答案的新鲜时间，单位毫秒。卡片显示已安装/运行中的插件版本与最新的可安装稳定版；「一键升级」只在点击时调用宿主插件管理器的 `updateBundle`。 |
| `sandbox-wsl` | `wslPath` | `wsl.exe` | 发行版侧 `bwrap` 探测与工作区物理目录检查使用的 `wsl.exe`。 |
| | `writableRoots` | `[]` | 发行版工作区在 `workspace-write` 下的额外可写目录；与 `wsl-shell`/`wsl-fs` 用同一列表，按发行版覆盖的 `writableRootsByDistro` 也用同一份映射。git 快照的 scratch 不在这里——它由 spawn 的环境声明并自动授予。 |
| | `denyReads` | `[]` | 对经 `ctx.sandbox` 下发的受限命令隐藏的发行版路径；与 `wsl-shell`/`wsl-fs`/`subprocess-wsl` 保持同步。 |
| | `allowDevices` | `[]` | 经 `ctx.sandbox` 下发的受限命令（`workspace-write` / `read-only`）的设备透传白名单，目前只接受 `["kvm"]`，默认关闭；可由 **设置 → WSL 环境** 策略卡统一同步，校验与跳过诊断规则同 `wsl-shell`，开放设备节点会增加内核攻击面。 |
| | `socketIsolation` | `'off'` | 发行版 `bwrap` 的套接字掩蔽策略（`off` / `session-bus` / `strict`）。 |
| | `interopVisibility` | 未设置；有效默认值为 `visible` | Windows interop 可见性（`visible` / `masked` / `disabled`）。 |
| | `runnerCommand` | `[]` | 宿主链的 runner 覆盖，原样转发给随包的 `LocalSandboxProvider`；非空时跳过平台链选择与探测，此时 `runnerFailureSignatures` 必须同时给出。 |
| | `runnerFailureSignatures` | `[]` | 宿主 runner 自行拒绝 profile 时打印的 stderr 子串，与 `runnerCommand` 配套。 |
| | `probeTimeoutMs` | `5000` | 宿主链每次功能性探测的超时，单位毫秒。 |

GUI 文件树和预览通过 `fs-routing` 使用随包的 `workspace-files` 行；
它们不使用单独的 WSL 提供者行。要修改其 peer 定义的限额，
在 profile 层按 id 覆盖 `workspace-files`。

## 共享的命令设置

shell 行从 `@deepseek-ai/dsh-bash-local` 继承输出与进程设置：

| 键 | 默认值 | 说明 |
|---|---|---|
| `maxOutputBytes` | `64000` | 每条流的捕获输出上限。agent 在发行版内执行该限制，并标记被截断的结果。 |
| `maxSpillBytes` | `67108864` | 一次性路径上每条流的 spill 文件上限。 |
| `graceMs` | `3000` | SIGTERM 与 SIGKILL 之间的宽限期。 |

`agent: true` 时，输出在发行版内被限制，且不写 spill 文件。
`maxSpillBytes` 和 `graceMs` 适用于 `agent: false`，或常驻 agent
不可用而改走一次性 `wsl.exe` 的情况。

### 模型运行命令的 zsh/fnm 配置示例

由于命令以 `<shell> -lc` 非交互方式启动，不会加载 `~/.zshrc`（原因见 [LIMITATIONS.zh.md](LIMITATIONS.zh.md)）。请将 `fnm` 初始化放入 `~/.zprofile`，并为沙箱提供只读回退（沙箱中 `/run` 只读，导致 `fnm` 无法创建 multishell 符号链接目录）：

```zsh
# ~/.zprofile — fnm for non-interactive login shells (mirrors the ~/.zshrc hook)
path=("$HOME/.local/share/fnm" $path)  # the fnm binary itself
_fnm_env="$(command -v fnm &>/dev/null && fnm env --shell zsh 2>/dev/null)" && eval "$_fnm_env"
if [[ -z "${FNM_MULTISHELL_PATH:-}" || ! -e "${FNM_MULTISHELL_PATH}/bin/node" ]]; then
  path=("$HOME/.local/share/fnm/aliases/default/bin" $path)  # sandbox fallback
fi
unset _fnm_env
```

交互式终端仍继续读取 `~/.zshrc`，`aliases/default` 仅在 multishell 路径缺失时兜底接管。

## 环境变量转发

只有名字列在 `WSLENV` 中的宿主环境变量才会被 WSL 导入。各提供者
默认转发 `NO_COLOR`、`TERM`、`PAGER`、`GIT_PAGER`、`LANG`、`LC_ALL`
以及托管的 `DSH_*` 名字。`forwardEnv` 向该列表追加名字；
`PATH` 永远不会被转发。

对 `wsl-shell` 而言，`forwardEnv` 在两条路径上都生效。一次性 `wsl.exe` 路径把这些名字列进
`WSLENV`，由 WSL 从 `wsl.exe` 进程的环境导入。常驻路径由执行器从宿主进程环境里取出同名的值，随每一条
命令交给常驻 agent；这次调用的 `env` 叠在这些值之上，托管的 `DSH_*` 事实最后叠加，两条路径的优先级
相同。常驻 agent 进程自身的环境不带这些名字——它只带托管的 `DSH_*`（`lib/agent.js` 的
`pinnedWindowsEnv`），转发值是逐条命令传的。`subprocess-wsl` 的设置作用于它的 WSL 启动。

## 发行版选择

对命令与终端行而言，空的 `distro` 或 `distro: auto` 跟随
请求的 UNC 工作目录。当请求未指明发行版时，使用 WSL 的
默认发行版。对 `wsl-fs`，`auto` 跟随每个目标路径。对
`fs-routing`，每条 UNC 目标各自选择自己的发行版。

`distro: default` 总是选择 WSL 的默认发行版。给出发行版名字则把该行
固定到那个发行版。`restrictToDistro: true` 时，属于其他发行版共享的路径
会被以 `FS_OUTSIDE_DISTRO` 拒绝。挂载在 `/mnt/c` 的 Windows 盘
位于所选发行版之内，不会被这个围栏拒绝。

## Windows interop

`interopVisibility` 控制是否对受限命令与受限写入遮蔽 `/mnt`；
它本身不会禁用 Windows interop。未设置时有效值为 `visible`。

| 值 | 效果 |
|---|---|
| `visible` | 保持 `/mnt` 可见。受限命令可以读取 Windows 文件，并通过 WSL interop 启动 Windows 可执行文件。 |
| `masked` | 在受限 profile 中，把空的 tmpfs 挂载到 `/mnt` 上，并只读回绑 WSL 生成的 `/mnt/wsl/resolv.conf`。命令无法访问 `/mnt` 下的 Windows 盘与其他挂载，但默认的 `/etc/resolv.conf` 软链仍可解析；不受限的文件读取不在覆盖范围内。 |
| `disabled` | 施加与 `masked` 相同的 `/mnt` 遮蔽；它不会禁用 interop，也不会修改 `wsl.conf`。请按下文单独配置发行版。 |

**遮蔽是命令路径的边界，不是文件系统的边界。** 受限命令看不见 `/mnt` 下的 Windows 盘与其他挂载（仅 WSL 的 `/mnt/wsl/resolv.conf` 例外），
但文件工具的非受限读取面仍会经共享读 agent 访问 `/mnt/c`（下文“非受限
文件读取”一行是同一事实的分面表述）。不要把 `masked` 理解为“发行版无法
触达 Windows”。

`/mnt/wsl/resolv.conf` 是 WSL 自己生成的 DNS 配置，不是 Windows 盘。默认
`/etc/resolv.conf` 是指向它的软链，整棵 `/mnt` 都被空 tmpfs 遮住时软链会
悬空，受限命令因而全部丢失域名解析。受限 profile 因此会在空的 `/mnt/wsl`
目录里以只读方式回绑这个文件；`/mnt/wsl` 里的其他内容、`/mnt/wslg` 以及
各 Windows 盘仍然不可见，无法读取或启动其中的 Windows 程序。

反过来看 `visible`（默认）：它意味着受限命令可以借 Windows 程序读发行版里的任何
文件，配了 `denyReads` 的路径也不例外——名单要在命令面成立，前提见
[Hidden paths (denyReads)](#hidden-paths-denyreads)。

`wsl-shell` 与 `wsl-fs` 都可以设置该键；两行的值必须一致，否则命令与写入
会算出不同的 session runtime key，各自创建一个 scope 与常驻 agent。

### 三个场景 × 四个作用面

设置改变什么，取决于哪个面在起作用。受限命令运行在 `wsl-shell`
沙箱中；受限写入由 `wsl-fs` 的写入沙箱检查；非受限文件读取走共享读
agent，不受沙箱管辖；Windows 侧宿主操作指最终在 Windows 上执行的任何
东西。

| 作用面 | `visible`（默认） | `masked` | 发行版级 `enabled=false` |
|---|---|---|---|
| 受限命令（`wsl-shell`） | 可读 Windows 文件、经 `/mnt` 启动 Windows 可执行文件 | profile 中 `/mnt` 是空 tmpfs（仅只读保留 `/mnt/wsl/resolv.conf`）：Windows 盘路径操作失败，DNS 仍可用 | interop 由发行版自身拒绝；`/mnt` 可见性仍遵循上方的遮蔽设置 |
| 受限写入（`wsl-fs`） | 写入策略检查目标；`/mnt` 可见性不起作用 | 同样的遮蔽作用于写入 profile | 不变——写入边界从来不依赖 interop |
| 非受限读取（共享读 agent） | 自由读 `/mnt` | **不在覆盖范围**：遮蔽只存在于受限 profile 中，读 agent 仍能看到 `/mnt` | **不归插件管辖** |
| Windows 侧宿主操作 | 可经 `/mnt` 到达 | **仍然可达**：`binfmt_misc` 按文件内容分发，被拷进工作区的 Windows 可执行文件照样运行（`enforcement: partial`） | 唯一真正的关闭手段——且是手工的 `wsl.conf` 步骤 |

遮蔽刻意影响真实工作流：放在 Windows 路径下的脚本（`/mnt/c` 下的
检出、Windows `PATH` 上的工具）不再能被受限命令读取或执行——把它移进
发行版，或改用 `visible` 姿态。遮蔽不会删除任何东西：tmpfs 只遮蔽单个
受限 profile 内的视图，`/mnt/c` 上的文件原样保留。

遮蔽只是收窄访问，并不关闭 interop。WSL 仍能运行被写入工作区的
Windows 可执行文件，因为 `binfmt_misc` 按文件内容分发。
因此强制级别仍是 `partial`，结果会报告 `windowsDrive: 'masked'`。
要在该发行版上禁用 interop，把下面这段加进 `/etc/wsl.conf`：

```ini
[interop]
enabled=false
```

然后运行 `wsl.exe --shutdown`。要关闭 interop，必须做这一发行版级修改。

要对两个嵌套行都应用 masked profile：

```bash
pnpm run preset --sandbox true --mask-windows-drive true
```

把打印出的块合并进 profile。`visible` 与 `masked` 的行为
由 `test/probe/interop-shell.sh` 对常驻与一次性两种命令都有覆盖。
发行版级的 disabled 状态需要手动检查，因为它会改动 WSL 配置。

## WSL 网络

发行版的网络由两份 WSL 自己的文件决定：发行版里的 `/etc/wsl.conf`
（`[network]` 段）和 Windows 用户目录下的 `.wslconfig`（`[wsl2]` 段）。插件不修改
这两份文件，doctor 只读取并报告；它们出问题时却最先表现成插件故障——首次运行的
`npm install`、`git clone` 与 bootstrap 安装失败。doctor 的 `distro.dns` 与
`config.wslconfig` 两行的修复命令指向本节。

两份文件的生效时机不同：`/etc/wsl.conf` 在发行版启动时读取，
`wsl.exe --terminate <发行版>` 后重新进入即可；`.wslconfig` 在 VM 启动时读取，
要运行 `wsl.exe --shutdown`（它会结束所有正在运行的发行版）。

### 某个域名解析到回环地址

Windows 的 hosts 文件（`C:\Windows\System32\drivers\etc\hosts`）里的条目对发行版
同样生效。代理、加速器、去广告一类的工具常往里写 `127.0.0.1` 或 `0.0.0.0` 的条目，
其中恰好有 `github.com`、`nodejs.org` 或发行版的镜像域名时，故障形态是
**只有个别域名不通**：其他域名照常解析，连到它的请求却失败——默认的 NAT 模式下，
发行版里的 `127.0.0.1` 是发行版自己，那里没有东西在监听。

在发行版里看应答：

```bash
getent hosts github.com
getent hosts nodejs.org
```

应答是 `127.x.x.x`、`::1` 或 `0.0.0.0`，就是 hosts 里有一条把它指向了发行版自己。
到 Windows 的 hosts 文件里删掉或改正那一条，再运行 `wsl.exe --shutdown`。
`networkingMode=mirrored` 下这条记录不出现在发行版的 `/etc/hosts` 里，但照样生效
（2026-12-19 实测），所以以应答为准，不以 `/etc/hosts` 里有没有为准。

WSL 默认为发行版生成 `/etc/hosts` 与 `/etc/resolv.conf`，由 `/etc/wsl.conf` 的
`[network]` 段控制。要完全自己维护 `/etc/hosts`，关掉生成：

```ini
[network]
generateHosts=false
```

doctor 的 `distro.dns` 行做的是同一个判断：先解析 `deb.debian.org`，有应答后再解析
`github.com` 与 `nodejs.org`（托管 Node 的下载源），按应答的地址类别判定，点名被重定向的
域名。

### `mirrored` 模式下发行版没有路由

`%USERPROFILE%\.wslconfig` 的 `[wsl2]` 段里，`networkingMode` 决定发行版的接入方式，
默认 `NAT`。`mirrored`（Windows 11 22H2 起）把宿主的网卡镜像进发行版；宿主连着 VPN
时，VPN 的虚拟网卡一并镜像进来，发行版可能因此没有路由——Windows 本身在线，
发行版里却任何域名都解析不了。先确认 Windows 能上网，再在发行版里运行
`getent hosts deb.debian.org`：前者通、后者不通，就是这一类。切回默认模式：

```ini
[wsl2]
networkingMode=NAT
```

同样要运行 `wsl.exe --shutdown` 才生效。值写成 `none`、`nat`、`mirrored`、`consomme`
以外的内容时 WSL 不报错，直接按 NAT 运行（`bridged` 已弃用）；doctor 的
`config.wslconfig` 行会指出这样的值。`distro.dns` 行在文件写的是 `mirrored` 而探测
域名解析不了时，会把这一类连同上面的补救一起给出。

### DNS 隧道

Windows 11 22H2 起 `dnsTunneling` 默认开启：发行版里的 DNS 请求不走网络包，交给
Windows 解析，`/etc/resolv.conf` 里的 nameserver 因此是 `10.255.255.254`
（`[experimental]` 段的 `dnsTunnelingIpAddress` 可改）。看到它不必怀疑被劫持。

## Socket isolation

受限行上的 `socketIsolation`——`wsl-shell`（命令）、`wsl-fs`（受限写入）与
`fs-routing`（路由根平面）——决定受限进程不能触达哪些 socket 面。挂载 profile
约束的是文件效果，不是进程权限：没有这个键，命令仍可请用户的 systemd 管理器在
围栏外启动 unit（[SECURITY.zh.md](../SECURITY.zh.md) 记录的逃逸），或使用容器
守护进程的 socket。

| 值 | 效果 |
|---|---|
| `off`（默认） | 不遮蔽。文档化的 `enforcement: partial` 已包含这条路径。 |
| `session-bus` | 遮蔽 `$XDG_RUNTIME_DIR/bus` 与 `$XDG_RUNTIME_DIR/systemd/private`；命令内的 `systemd-run --user`、`systemctl --user` 失败。 |
| `strict` | 追加 `/run/dbus/system_bus_socket`、发行版用户可触达的容器 socket（`docker`、`podman`、`containerd`、`crio`、`buildkit`，既包括 `/run` 下的系统级路径，也包括 `$XDG_RUNTIME_DIR` 下 rootless 守护进程的 socket），并遮蔽 `/run/WSL`——WSL interop 传输——profile 内的 Windows 可执行文件因此无法启动。 |

路径在发行版内解析后以 `/dev/null` 绑定；不存在的路径不遮蔽。该键作用于
每个受限 profile：`wsl-shell` 命令、`wsl-fs` 写入 resident 与路由根平面的
按策略 resident。文件行运行本插件的 fsio 协议，不执行模型编写的命令，但遮蔽
让命令面与写面保持同一张挂载表，并在该协议被攻破时保护 resident。三行应保持
一致。

遮蔽是收窄，不是关闭：同用户 `/proc` 与其他 IPC 仍在，因此 `enforcement`
仍是 `partial`。`strict` 额外遮蔽 WSL interop 传输；被复制进工作区的 PE
仍然存在，但它的 `/init` 连不到 host bridge，执行在 `connect` 处失败。这不是
整发行版关闭：其他 distro 进程与 Windows 侧仍可 interop，完整开关仍是
`/etc/wsl.conf` 的 `[interop] enabled=false` 加 `wsl.exe --shutdown`。
`strict` 会打断受限进程内的 `systemctl --user`、D-Bus、容器客户端与 Windows
程序启动；`off` 保持原行为。

`pnpm run probe:sandbox` 实测各档位：默认 profile 可达用户管理器，
`session-bus` 拒绝 `systemd-run --user` 并遮蔽总线与 private socket，
`strict` 还遮蔽系统总线、可达的容器 socket 与 `/run/WSL`，并阻止复制出的
Windows 可执行文件。doctor 的 `sandbox.isolation` 行报告生效档位与探测到的
面。在命令与写入行上配置：

```yaml
              - id: wsl-shell
                config:
                  socketIsolation: session-bus
              - id: wsl-fs
                config:
                  socketIsolation: session-bus
```

路由根平面使用顶层 `fs-routing` 行上的同一值：

```yaml
- id: fs-routing
  config:
    socketIsolation: session-bus
```

`pnpm run preset --socket-isolation session-bus` 写入两个嵌套行；
`pnpm run preset --strict` 在那里设置 `socketIsolation: strict` 与
`interopVisibility: masked`。它不重写顶层 `fs-routing` 行；使用路由根平面时需
手工添加。

## Hidden paths (denyReads)

挂载 `bwrap` profile 仅限制写入权限：受限命令默认以发行版当前用户运行，因此在 `read-only` 模式下仍能读取 `~/.ssh` 等敏感文件中的私钥。`denyReads` 是默认关闭的屏蔽名单，启用后受限会话无法访问所列路径。该机制属于沙箱边界的**显式收敛**而非完全封闭，`enforcement` 仍声明为 `partial`，边界细节见 [LIMITATIONS.zh.md](LIMITATIONS.zh.md#沙箱) 与 [SECURITY.zh.md](../SECURITY.zh.md#沙箱隔离按设计为-partial)。

**核心前提：若仅配置 `denyReads` 名单，默认配置下的命令执行面仍可绕过。** 默认状态下 Windows 互操作可见（`interopVisibility` 未设、`socketIsolation` 为 `off`），受限命令虽无法直接读取名单内路径，却能启动 Windows 程序经 `\\wsl.localhost\<distro>\…` 访问发行版文件（该路径绕过 `bwrap` 挂载命名空间）。实测同一沙箱中 `cat` 报 `No such file`，而 `powershell.exe` 可原样输出目标文件内容。要让屏蔽对命令面有效，须同时满足：

- `interopVisibility: masked`（屏蔽 `/mnt` 使磁盘上的 `.exe` 不可达；或在发行版 `/etc/wsl.conf` 设 `[interop] enabled=false` 并运行 `wsl.exe --shutdown`，同时在配置中声明 `interopVisibility: disabled`）；
- `socketIsolation: strict`（屏蔽 `/run/WSL`，切断复制入工作区的 PE 可执行文件通往 host bridge 的连接）。

**推荐配置为「三行同步写入同一名单，并启用上述互操作与 socket 约束」。** 命令面的前置条件依赖 `wsl-shell` 的配置；`wsl-fs` 须配置一致的值以免命令与写入各自派生不同的 session runtime（见 [Windows interop](#windows-interop)）；使用根路由时 `fs-routing` 也应设 `socketIsolation: strict`。运行 `pnpm run preset --strict --deny-reads '~/.ssh,~/.aws'` 可一次性将这对约束与同一 `denyReads` 名单写入 `wsl-shell`、`wsl-fs` 及顶层 `subprocess-wsl`：

```yaml
              - id: wsl-shell
                config:
                  interopVisibility: masked
                  socketIsolation: strict
                  denyReads: ['~/.ssh', '~/.aws']
              - id: wsl-fs
                config:
                  interopVisibility: masked
                  socketIsolation: strict
                  denyReads: ['~/.ssh', '~/.aws']
```

```yaml
- id: subprocess-wsl
  config:
    denyReads: ['~/.ssh', '~/.aws']
```

该组合约束会影响互操作体验：受限命令将无法访问 `/mnt/<drive>`，其中的 D-Bus 与容器客户端也会失效；受限写入同样屏蔽 `/mnt`，但不影响普通文件读取（详见 [Windows interop](#windows-interop) 与 [Socket isolation](#socket-isolation)）。未启用该组合时，`denyReads` 仍会屏蔽命令直接读取以及文件工具/搜索的访问，只是无法约束通过 Windows 程序发起的绕过；`wsl-shell` 启动时检测到缺少任一前提会在应用日志中记录一条 warn，但不阻断启动。

配置名单不自动跨行同步：`wsl-shell`、`wsl-fs` 与 `subprocess-wsl` 分别读取各自配置，仅配一行则其余两个执行面不生效：

| 行 | 作用域 | 对名单路径的处理 |
|---|---|---|
| `wsl-shell` | 受限命令 | 目录挂载为空的只读目录，文件挂载 `/dev/null` 或无法读取（`Permission denied`）；不输出提示文案；默认配置下仅防直接读取 |
| `wsl-fs` | 文件工具 | 读取与变更入口均以 `FS_READ_DENIED` 拒绝，`listDir` 过滤名单内子项 |
| `subprocess-wsl` | 搜索工具 | 搜索目标命中名单则整次拒绝；位于搜索范围内的名单目录将被排除 |

建议名单仅包含纯凭证路径：`~/.ssh`、`~/.aws`、`~/.config/gh`、`~/.git-credentials`、`~/.netrc`、`~/.kube`、`~/.azure`、`~/.config/gcloud`、`~/.docker/config.json`（上文示例仅演示前两项，实际建议三行同步写全；不要加入 `~/.npmrc`，以免屏蔽镜像源配置影响依赖安装）。名单中的路径须位于发行版自有文件系统上；可执行 `pnpm run preset --strict --deny-reads '~/.ssh,~/.aws'` 同步生成全套配置。

规则详情：

- **空名单零开销**：未配置或为空列表时，不触发探测、不追加挂载或搜索参数。`sandbox: false` 的行不执行 `denyReads`（搜索守卫除外）。配置生效后，每次文件读/写多一次物理路径解析，每次搜索对目标多一次（使用绝对目标时另加一次工作目录）路径解析。
- **路径格式与展开**：允许 `~`、`~/...`（按发行版用户家目录展开）或绝对 Linux 路径；UNC 路径、Windows 盘符、相对路径及 `~user` 写法在行启动时即报错（`denyReads:` 前缀）。每个条目在发行版内解析为物理路径并折叠 `.`、`..` 与冗余斜杠；重复或被包含的条目自动去重，仅保留最外层。
- **缺省条目与缓存**：发行版内不存在、非常规文件/目录或 `$HOME` 为空时的 `~` 条目会被跳过，并在应用日志记录 debug 级信息（`denyReads skipped entries for <distro>: …`）。`doctor` 的 `sandbox.deny-reads` 会检查三行名单一致性、`interopVisibility` / `socketIsolation` 前置开关及被跳过或拒绝的条目。探测结果按 `(wslPath, distro, list)` 缓存 60 秒；已在运行的常驻进程保留启动时挂载表直到空闲退出或会话结束。
- **大小写不敏感挂载拒绝整份名单**：若物理路径位于大小写不敏感的文件系统（如 `/mnt/<drive>`、`exFAT`、`NTFS`、`CIFS/SMB`，常见诱因是 `~/.ssh` 软链接指向 Windows 目录），大小写变体即可绕过路径匹配与挂载屏蔽。解析器在发行版内借助 `stat` 与 `tr` 逐段检查（无法校验或缺少 `stat`/`tr`、路径含换行/回车/首尾空白同样拒绝；物理路径含非 ASCII 字母时也会单独以 `unicode` 原因拒绝，因为 ASCII 大小写折叠无法证明该段不存在大小写别名），发现问题时**拒绝整份名单**：受限命令报 `SANDBOX_INVALID_ROOT`，文件工具所有读写均报 `FS_IO_ERROR`，搜索一律拒绝，并在报错中点名问题条目。解决方法：将目录迁入发行版 ext4、改用纯 ASCII 路径或移出名单；缺乏工具则安装 `stat` 与 `tr`。目前 Windows 侧凭证无法通过 `denyReads` 屏蔽，命令侧请使用 `interopVisibility: masked`。
- **探测失败按 fail closed 处理**：无法读取发行版路径事实时，受限命令报 `SANDBOX_UNAVAILABLE`，文件工具报 `FS_IO_ERROR`（`denyReads: could not read the distro's path facts`），搜索被拒。修复发行版访问或清空 `denyReads` 即可恢复。
- **配置冲突拒绝**：名单覆盖当前工作区或包含 `writableRoots` 条目时，受限命令与受限写入均报 `SANDBOX_INVALID_ROOT`；反之允许工作区或可写根内部包含被屏蔽的子路径（屏蔽优先级更高）。
- **物理路径判重与权限模式规则**：文件工具按 `realpath` 比较目标，工作区内软链接无法绕过；`listDir` 自动隐去父目录下的受控子项；变更操作在 `workspace-write` 下拦截名单目录内的新建/写/删/改，单次提权至 `danger-full-access` 会解除该次变更守卫；读取守卫始终遵循部署默认模式，而搜索守卫无视权限模式（即使处于 `danger-full-access` 会话，命中名单或非规范工作区外搜索目标仍被拒绝，且若工作目录经软链接到达须使用相对路径）。`-L`/`--follow`、`-f`/`--file`、`--ignore-file` 及 `--` 前的位置参数会导致搜索直接拒绝。
- **两步判定与根平面边界**：路径解析与实际读写/启动 `rg` 之间存在极短两步时间窗（本版不封堵）；GUI 文件树、目录选择器、用户终端与 `fs-routing` 不受 `denyReads` 约束，而根平面 `sandbox-wsl` 现已通过策略配置与 `wsl-shell`/`wsl-fs` 同步应用 `denyReads`、`socketIsolation` 与 `interopVisibility`。

`pnpm run probe:sandbox` 会实测验证上述遮蔽行为与优先级覆盖关系。

## 沙箱与预检

`wsl-shell`、`wsl-fs` 和 `fs-routing` 的默认值都是 `sandbox: true`。
受限命令与变更要求发行版内有可用的 `bwrap`。缺失或不可用时，
命令以 `SANDBOX_UNAVAILABLE` 失败，写入以 `FS_IO_ERROR` 失败；
两种操作都不会回退到无约束运行。错误信息会区分
包缺失与 `bwrap` 存在但不可用两种情况。

用 bootstrap 辅助脚本安装该前置依赖：

```bash
scripts/bootstrap.sh <distro> --install
```

不带 `--install` 时，辅助脚本只做只读检查。在基于 apt 的
发行版上，直接安装命令是（先刷新软件包索引——新装的 Debian/Ubuntu 还没有
索引；`sh -c "…"` 的引号让 `&&` 留在发行版内，cmd、PowerShell 5.1 与
PowerShell 7 粘贴执行都一样）：

```bash
wsl.exe -d <distro> -u root -- sh -c "apt-get update -qq && apt-get install -y --no-install-recommends bubblewrap"
```

会话打开时，`wsl-preflight` 行会运行这些检查；`startup: true`（默认）时，
插件加载阶段还会对 pin 的或 WSL 默认发行版预先运行同一组检查，因此安装加
重启之后判定就已经出现在日志里，该发行版上的会话只会重复注入运行时上下文条目。
加载期检查只探测 WSL 报告已在运行的发行版——探测会启动停止的发行版，
应用启动不应为一条仅供参考的判定付出一次 VM 启动；停止的发行版由会话打开时
的同一组检查覆盖。
`sessionSandbox` 为 `auto` 或 `true` 时，它还会检查会话 runtime 的前置条件。
它还会经本预设的文件系统读取一次会话的技能根（项目 `.dsh/skills`、`.agents/skills`，以及用户 `~/.dsh/skills`、`~/.agents/skills`）：上游只把读取失败的根写进应用日志，会话看到的只是目录里悄悄少了几项，预检会把失败的根与错误码作为同一条提示注入会话；缺失的根视为「没有技能」，不提示。
该警告仅供参考：它不会安装软件包，也不会改变提供者关闭（fail-closed）
的行为。在该行设置 `sandbox: false` 或移除该行可让预检警告静音。
profile 不使用会话 runtime 时，设置 `sessionSandbox: false`。

在 `wsl-shell` 或 `wsl-fs` 上设置 `sandbox: false` 后，命令或写入
将无约束地运行；其 `sandboxMode` 变为 `undefined`。工具层
会报告没有沙箱生效。在 `fs-routing` 上，该设置会禁用变更围栏；
无论开关如何，该行都报告 `sandboxMode: undefined`。当所有表面都选择
退出——三行均为 `sandbox: false` 且 `sessionSandbox: false`——doctor
仍会以**警告**点名无约束状态并跳过围栏冒烟；该选择退出永不阻断裁决。

在默认 Layer B 下，`environment-wsl-config` 另有一层包住共享守护进程的外层 `bwrap`（默认 `sandboxMode: workspace-write`）。即使单个会话切到 `danger-full-access`，外层 `bwrap` 仍会屏蔽 `/dev/kvm` 与 GPU 设备节点、以 `NoNewPrivs` 阻断 `sudo` 并让未绑定路径保持只读（已注册且校验为物理非符号链接目录的 `$HOME` 外 Layer B 工作区会自动绑定进外层 `bwrap`，并在空闲时自动回收重启；未注册路径仍保持只读，除非加入 `writableRoots` 或关闭外层）。若仅需 `/dev/kvm` 且希望保留外层围栏，可在 **设置 → WSL 环境** 策略卡的「设备透传白名单（allowDevices）」中勾选 KVM，或在 `environment-wsl-config` 中改配 `allowDevices: ["kvm"]`（仅对 `danger-full-access` 会话可见）；如需整体放开外层，请在 **设置 → WSL 环境** 策略卡调整「Layer B 守护进程外层沙箱」，或在 `cordis.patch.yml` 中按 [`environment-wsl-config`](#environment-wsl-config--environment-wsl) 小节设置 `sandboxMode: danger-full-access`（须保留 `daemonRuntime: electron`）；关闭外层后，普通受限会话仍受上游守护进程内层 `bwrap` 保护，但外层独有加固项（`denyReads`、`socketIsolation`、`interopVisibility` 遮蔽、`networkIsolation` 隔离）不再作用于 Layer B，`doctor` 会提示 `environment.unconfined`。

### 消息语言

插件自有界面与提示文案遵循 Harness 应用的语言设置，涵盖：状态面板路由错误、`open-in-app` 路由拒绝信息、目录选择器标签、`/wsl-doctor` 命令输出，以及预检、安装、`bwrap` 修复与发行版/工作目录错误提示。系统通过宿主 `settings` 服务的 `locale` 条目读取偏好，切换后立即生效无需重启；内置支持中文（含 `zh-CN`、`zh-Hans`）与英文，其余语言回退为英文。若 profile 未挂载 `settings` 服务或未手动选过语言，则自动回退至进程 ICU 默认区域设置（桌面端即系统界面语言），显式配置始终优先于回退值。

Web 客户端（状态面板、主机模式提示与访问方式弹窗）同样通过宿主 `locale` 服务跟随应用语言（内置 `client/catalogs.js` 中英词典，缺失该服务时保留中文以兼容独立测试替身）。消息文本中的命令行、配置键名与文件路径保持不译；`fs-decisions` 中的 `FS_*` 错误文本与 `fsio` 复刻信息按设计固定为英文（工具层会逐字节匹配）。独立诊断 CLI（`scripts/doctor.mjs`）跟随 Windows 区域设置，中文渲染中文、其余语言渲染英文（可通过 `--locale <tag>` 或 `DSH_WSL_DOCTOR_LOCALE` 覆盖）：固定输出骨架来自 `locale/doctor/` 下的词典，逐项检查的标题、依据与修复命令按 `locale/doctor/checks.json` 的成对模式匹配后渲染，对不上任何模式的条目保持英文。`--json` 只在给出 `--locale` 覆盖时按该语言渲染（面板会传入当前语言），`wsl_doctor` 模型工具不传覆盖、始终输出英文。

## 诊断配置问题与拒绝

对话过程中可随时让模型调用 `wsl_doctor` 工具（随 `preset-wsl` 挂载）或手动运行 `/wsl-doctor` 命令与独立 CLI：
- **`wsl_doctor` 模型工具**：默认 `depth: "quick"`（约 10 秒，涵盖宿主机事实、会话沙箱四件套、`bwrap` 与合并的可选工具探测，不跑冒烟与端口扫描）适合作为首轮排查；后续可通过 `section`（`host` / `sandbox` / `session` / `conf` / `net` / `agent`）收窄追踪，或传入 `depth: "full"` 运行全量检查。
- **`/wsl-doctor [quick|full|<section>] [--distro <name>]`**：在宿主机侧运行同样诊断并将清单直接渲染到界面，不进入模型上下文。未显式传 `--distro` 时尝试从工作目录解析发行版；未命中且生效配置为 `auto` 时会遍历全部已安装发行版（受 `60s` / `120s` 命令预算限制并提示使用 `--distro` 收窄）。
- **独立 CLI（`pnpm run doctor`）与 `DSH_WSL_DOCTOR`**：支持 `--quick`、`--sections <csv>`、`--all`、`--fix`（自动清理过期 scope 与异常缓存后复检）、`--fix-owned`（仅限插件自有状态）、`--install`（确认后装包）、`--install-only`（仅以 root 安装 bubblewrap 软件包，不再附带其他软件包、`session.linger`、Windows git `safe.directory` 或 scope/缓存清理；供侧边栏「安装 bubblewrap」与 `status?action=install` 使用）、`--bundle <path>`（配 `--redact` 脱敏）、`--locale <tag>`、`--yes`、`--read-only`、`--wsl <path>`、`--cmd <path>`（其中 `.mjs` 结尾作为 Node 测试替身运行）。裁决合同与错误码对照见 [DIAGNOSTICS.zh.md](DIAGNOSTICS.zh.md)。
- **「设置 → WSL 环境」页面**：通过 `GET /api/wsl-env/status` 呈现快检摘要与 `?distro=<name>&full=1` 完整只读诊断；发现残留 scope 或损坏缓存后解锁一键 `--fix-owned` 修复（`POST`）及按行/全部清理本地结果（`DELETE` 仅清 `$DSH_HOME/cache/dsh-plugin-wsl-env/status.json`，不触发探测）。Electron 运行环境准备失败时，健康区域提供一键「重试下载」（`POST ?action=runtime-retry&distro=<name>`，JSON `content-type` 必需）和镜像源提示（`electronSource` 配置行一键复制，含 SHA-256 校验仍生效的说明）。页面加载时仅在后台复核运行中发行版（不覆写完整诊断/修复记录）。顶部「插件版本」卡片通过 `/api/wsl-env/plugin-update` 查看版本并确认触发宿主 `updateBundle` 一键升级。

如需直接确认某项配置是否生效，查看当前 profile 的 `cordis.patch.yml` 与桌面端 Plugins 页面即可；也可使用 `scripts/bootstrap.sh <distro>` 检查前置工具依赖。

| 现象 | 结果 | 处理 |
|---|---|---|
| 命令沙箱不可用 | `SANDBOX_UNAVAILABLE`；消息区分 `bwrap` 缺失或不可用。 | 安装 `bubblewrap`、修复用户命名空间，或在 `wsl-shell` 上设置 `sandbox: false`。 |
| 受限写入不可用 | `FS_IO_ERROR`，附带 `bwrap` 补救方法。 | 安装或修复 `bubblewrap`；要禁用围栏，在 `wsl-fs` 或 `fs-routing` 上设置 `sandbox: false`。 |
| 读文件或改动的路径在 `denyReads` 名单内 | `FS_READ_DENIED`，文案以 `cannot read` 或 `cannot modify` 开头。 | 这是操作者的名单，不是工作区围栏：放宽权限模式解决不了。请用户自己执行这一步，或修改 `denyReads`。 |
| 配置了 `denyReads` 后命令、读文件或搜索失败 | 命令报 `SANDBOX_UNAVAILABLE`，读文件与变更工具报 `FS_IO_ERROR`，消息带 `denyReads: could not read the distro's path facts`；搜索被拒绝。 | 修复发行版访问，或清空 `denyReads`。见 [Hidden paths (denyReads)](#hidden-paths-denyreads)。 |
| `denyReads` 里的条目落在大小写不敏感的文件系统上（如 Windows 盘）、物理路径含非 ASCII 字母，或发行版里核对不了 | 命令报 `SANDBOX_INVALID_ROOT`，消息是 `Invalid denyReads entry "<条目>": it resolves to a path on a case-insensitive file system…`（含非 ASCII 字母时说明 ASCII-only 检查无法核对；无法检查时是 `…could not confirm…`）；读文件与变更工具报 `FS_IO_ERROR`，消息里带着同一句，名单外的路径也一样；搜索被拒绝。 | 把这个路径挪进发行版自己的文件系统并改用纯 ASCII 拼写，或删掉这条；发行版里要有 `stat` 和 `tr`。 |
| 受限命令报 `SANDBOX_INVALID_ROOT`，消息提到 `denyReads` | 工作区或 `writableRoots` 的条目落在名单路径之内（消息以 `Invalid workspace directory` 或 `Invalid additional writable directory` 开头）。 | 删掉那条 `denyReads` 条目，或那项授权。见 [Hidden paths (denyReads)](#hidden-paths-denyreads)。 |
| 应用日志里有 `wsl-shell: denyReads is set, but the list does not hold for commands` | 这是 `wsl-shell` 行启动时的 warn，不是失败：配了名单，但 `interopVisibility` 不是 `masked`/`disabled`，或 `socketIsolation` 不是 `strict`，命令仍可经 Windows 程序读发行版文件。 | 按 [Hidden paths (denyReads)](#hidden-paths-denyreads) 开头的配方设这一对，或者接受这个收窄。 |
| 发行版已停止时文件操作失败 | `FS_IO_ERROR`：发行版 substrate 不可用。 | 启动该发行版。若 agent 仍不可用，重启会话。 |
| 命令无法在所选发行版中启动 | `WSL_E_*` 错误码，指明发行版。 | 启动该发行版或修改 `distro`。更宽的权限无法解决发行版已停止的问题。 |
| `wsl.exe` 无法启动 | 错误指明可执行文件与该行的 `wslPath`。 | 修正 `wslPath`，并确认已安装 WSL。 |
| 命令执行中 WSL 挂起 | 命令到达截止时间仍未完成。 | 重试一次；仍不行则运行 `wsl.exe --shutdown` 并重新打开会话。 |
| 被监视的变更没有通知 | 轮询可能遗漏保留所观察元数据的变更；不保证报错。 | 查看 [LIMITATIONS.md](LIMITATIONS.md) 中的监视器限制。 |
| 其他发行版的路径被拒绝 | `FS_OUTSIDE_DISTRO`。 | 使用 `distro: ''` 或 `auto` 跟随工作区，或在目标发行版中打开会话。 |

完整错误参考见 [ARCHITECTURE.zh.md](ARCHITECTURE.zh.md#错误码)，设计边界见 [LIMITATIONS.zh.md](LIMITATIONS.zh.md)。
