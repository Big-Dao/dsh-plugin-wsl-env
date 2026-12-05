# 配置

[English](CONFIGURATION.md)

## Profile patch

profile 设置存放在 `$DSH_HOME/profiles/<name>/cordis.patch.yml`。可以用
[`examples/profile.cordis.patch.yml`](../examples/profile.cordis.patch.yml)
作为起点。随包的
[`cordis.patch.yml`](../cordis.patch.yml) 列出了本插件附带的行和值。

profile 层可以按 `id` 指向顶层行。这一层的插件行包括 `fs-routing`、
`directory-picker-wsl`、`subprocess-wsl`、`sandbox-wsl`、`wsl-shell-env`、`wsl-preflight`、
`auto-preset`、`wsl-cwd-prompt`、`wsl-worktree-grants`、`wsl-update-check`、
`wsl-doctor-command`、`wsl-status`、`wsl-plugin-update`、`wsl-env-client-host` 和 `preset-wsl`。
`wsl-shell`、`wsl-fs` 与 `wsl-doctor-tool` 嵌套在
`preset-wsl.config.plugins` 内；直接按这些 id 配置的 profile 条目会被忽略，
并产生 `patch: entry <id> not found` 警告。

根级的 `- id: wsl-shell` / `wsl-fs` 条目会去 patch 一个在随包组合里并不存在的
顶层行，因此被忽略并给出告警；缩进在 `- insert:` 下的条目是另一回事——它会新增
一个真实的顶层行，探针 profile 正是用这种方式在不启用 preset 的情况下挂载这两个
provider。doctor 的 `config.preset-trap` 只报告前者。

一行的 `config` 是整体替换。如果你想保留随包行中的非默认值，
必须把它们一并写入。这对 `preset-wsl` 尤其重要：
它的 config 包含完整的 preset 及其嵌套插件。

在下表中，**shipped** 表示该值在随包行中被显式设置。
其他值是 schema 默认值。省略的键使用 schema 默认值。

## 配置 `wsl-shell` 和 `wsl-fs`

这两行嵌套在 `preset-wsl` 内。使用辅助脚本修改它们的设置：

```bash
pnpm run preset --distro Ubuntu --session-sandbox false
```

支持的修改是 `--distro`、`--session-sandbox`、`--sandbox`、
`--mask-windows-drive`、`--socket-isolation`、`--strict`、`--agent-backend`
和 `--writable-roots`。不带 `--out` 时，辅助脚本
把完整的 `preset-wsl` 块打印出来，供你手动合并进 profile。
使用 `pnpm run preset --check <file>` 可以检测直接指向嵌套行的
profile 层；检测到时会打印应使用的块。`--out` 会整体替换目标文件，
包括其中的其他覆盖，即使它已经包含 `preset-wsl` 行。
在不包含该行的文件已存在时，替换会被拒绝，除非传入 `--force`。
对已有 profile 建议手动合并。

要手动编辑 preset，需替换整个 `preset-wsl` 行。它的 config
不做深度合并：保留 `id`、`order` 以及 `plugins` 中的每一项。
从 profile 的 `cordis.patch.yml` 复制当前块，再修改嵌套的值。
插件升级改变了 preset 后要重新复制。

### `wsl-shell`

| 键 | 默认 / shipped 值 | 说明 |
|---|---|---|
| `distro` | `''`（shipped） | 空或 `auto` 跟随请求工作目录所属的发行版。`default` 选择 WSL 默认发行版；给出名字则把命令固定到该发行版。 |
| `shell` | `''` | 空则解析发行版用户的登录 shell（先 `getent passwd`，再 `$SHELL`）。两条探测都失败时命令直接报错，而不是落到另一个 shell——在此设置绝对 Linux 路径可固定一个。 |
| `loginShell` | `true`（shipped） | 对 POSIX shell 使用登录语义。非 POSIX shell 使用各自的命令形式。 |
| `agent` | `true` | 使用常驻 agent。不可用时，命令走一次性的 `wsl.exe` 路径。设为 `false` 则总是走该路径。Cwd 与沙箱拒绝会被直接返回。 |
| `agentBackend` | `auto`（shipped） | `auto` 选择包内 `agent/native/linux-<arch>/dsh-wsl-agent` 的静态 musl 二进制或 `DSH_WSL_AGENT_NATIVE` 覆盖；否则使用 shell agent。`native` 在准备失败时报错；`shell` 强制使用 shell agent。适用于命令、受限写入和共享读取。 |
| `sessionSandbox` | `false`；shipped 为 `true` | `true` 把会话跑在一个持久的 systemd user scope 中。要求 `agent: true`、systemd 为 PID 1（`/etc/wsl.conf` 中 `[boot] systemd=true`）、一个 user manager、`systemd-run` 和 Linger（`loginctl enable-linger <user>`）。`false` 使用按命令的沙箱。`auto` 在可用时使用 scope，否则按命令约束。结果会报告 `sessionScope: 'session'` 或 `'per-command'`。 |
| `sandbox` | `true` | 用 `bwrap` 约束命令。`bwrap` 缺失或不可用时关闭（fail closed）。`false` 则不加约束地运行命令。 |
| `interopVisibility` | 未设置；有效默认值为 `visible` | `visible`、`masked` 或 `disabled`。设置后优先于 `maskWindowsDrive`。见 [Windows interop](#windows-interop)。 |
| `maskWindowsDrive` | `false` | 对受限命令，在 `/mnt` 上挂载空的 tmpfs。见 [Windows interop](#windows-interop)。 |
| `socketIsolation` | `off` | 受限进程不能触达的 socket 面：`off`、`session-bus` 或 `strict`。见 [Socket isolation](#socket-isolation)。 |
| `denyReads` | `[]` | 对受限会话隐藏的发行版路径（`~` 可用）。命令看到的是空的只读目录或读不出内容的文件——这一面以 `interopVisibility: masked` 加 `socketIsolation: strict` 为前提，默认配置下只挡得住直接读取；读文件、列目录工具对名单内的路径报 `FS_READ_DENIED`，搜索工具拒绝目标落在名单里的搜索。条目要落在发行版自己的文件系统上，Windows 盘上的路径会被拒绝。`wsl-shell`、`wsl-fs`、`subprocess-wsl` 三行写同一份名单，彼此没有联动。见 [Hidden paths (denyReads)](#hidden-paths-denyreads)。 |
| `writableRoots` | `[]` | `workspace-write` 下额外可写的发行版目录（`~` 可用），用于工具链缓存等。linked worktree 的共享 Git 目录自 2026-12-01 起由 `wsl-worktree-grants` 行自动授权（镜像上游 `sandbox-policy-git`），无需手工条目；手工条目仍有效。条目必须是已存在的物理目录；已在工作区、`/tmp`、`/dev/shm` 内或嵌套在另一条授权内的条目会被忽略。`wsl-fs` 上应配置同一列表。见[工具链缓存](#工具链缓存与额外可写目录)。 |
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
| `sessionSandbox` | `false`；shipped 为 `true` | 使用与 `wsl-shell` 相同的会话 runtime。`auto` 在会话 runtime 不可用时回退到按策略约束的常驻 agent。 |
| `maskWindowsDrive` | `false` | 对受限变更隐藏 `/mnt`。读取不受影响。 |
| `interopVisibility` | 未设置；有效默认值为 `visible` | `visible`、`masked` 或 `disabled`。与 `wsl-shell` 的键同义，设置后优先于本行的 `maskWindowsDrive`；受限写入及其 session runtime 使用它。两行的有效值必须一致，否则命令与写入会各自拿到一个 runtime。见 [Windows interop](#windows-interop)。 |
| `socketIsolation` | `off` | 与 `wsl-shell` 同义的 socket 姿态；受限写入 resident 与其 session runtime 使用。命令、写入与路由三行应保持一致。见 [Socket isolation](#socket-isolation)。 |
| `denyReads` | `[]` | 对本行的文件工具隐藏的发行版路径（`~` 可用）。读文件、列目录工具对名单内的路径报 `FS_READ_DENIED`，变更工具同样拒绝；列目录不列出名单内的子项。落在大小写不敏感文件系统（如 Windows 盘）上的条目会被拒绝。受限写入 resident 带上同一份遮蔽，与命令共用挂载表。`wsl-shell`、`wsl-fs`、`subprocess-wsl` 三行写同一份名单，彼此没有联动。见 [Hidden paths (denyReads)](#hidden-paths-denyreads)。 |
| `writableRoots` | `[]` | 与 `wsl-shell` 的键同义、同规则。受限写入与命令必须看到同一挂载表，因此两行应配置同一个列表。见[工具链缓存](#工具链缓存与额外可写目录)。 |
| `substrate` | `agent`（shipped） | 文件操作使用发行版内 agent。旧值 `share` 在启动时被拒绝。 |
| `cwd` | `''` | 相对路径的基准目录。空则使用发行版用户家目录。 |
| `watchMaxDepth` | `0` | 监视整棵树。正值深度使用有界轮询，可能遗漏边界以下的变更，直到边界之上发生变更触发回调。 |
| `wslPath` | `wsl.exe` | `wsl.exe` 的路径。 |
| `diffBasisMaxBytes` | `10485760` | 覆盖写入 diff 每一侧的 UTF-8 字节上限。更大的文件不带 diff 直接写入。 |

### 工具链缓存与额外可写目录

默认的 `workspace-write` 只授予会话工作区和临时区（`/tmp`，会话 runtime 下是
发行版的真实 `/tmp`）。npm、pnpm、cargo 等把包缓存写在 `$HOME` 下，所以安装一个
尚未缓存的依赖会以 `EROFS` 失败。给**嵌套的** `wsl-shell` 和 `wsl-fs` 两行配置
同一组目录即可；用 `pnpm run preset --writable-roots '~/.npm,~/.cache'` 可以把
它们写进打印出的 `preset-wsl` 块，或手工在块内添加：

```yaml
              - id: wsl-shell
                config:
                  writableRoots: ['~/.npm', '~/.cache', '~/.local/share/pnpm']
              - id: wsl-fs
                config:
                  writableRoots: ['~/.npm', '~/.cache', '~/.local/share/pnpm']
```

规则：

- `~` 和 `~/...` 按发行版用户家目录展开；其他条目必须是绝对 Linux 路径。
- 目录必须已经存在，且必须是物理目录（symlink 会被拒绝）。先 `mkdir -p`，
  或让一次不受限命令创建它。
- 已经位于工作区、`/tmp`、`/dev/shm` 内，或嵌套在另一条授权内的条目会被忽略：
  它们本来就已可写，绑定它们只会增加 symlink 重定向的风险。
- 两行必须一致；否则命令和受限写入可能看到不同的挂载表，会话 runtime 也会按
  不同的 key 各建一份。
- 只影响 `workspace-write`。`read-only` 忽略它；`danger-full-access` 本来就不
  经过沙箱。
- 安全边界：授权目录里的可执行内容（例如包缓存里的二进制）可以被后续构建或
  命令使用。这是**显式收窄**沙箱，不是关闭沙箱；`enforcement` 仍是 `partial`。
- 共享的 `sandboxPolicy.additionalWritableRoots` 也会被插件采用（同发行版 UNC
  或 Linux 拼写），但它作用于整个 profile；同一 profile 里还有 Windows 会话时，
  用上面的插件键更安全。

doctor 的 `sandbox.grants` 行会列出两行配置的根、`~` 展开后的绝对路径与物理
检查结果，并在两行列表不一致时告警；它不创建目录，也不修改配置。
`pnpm run probe:cache-write` 在真机上验证授予根可写、未授予的兄弟目录仍为
`EROFS`，覆盖 per-command profile 与 session runtime 两种形态。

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
| `maskWindowsDrive` | `false`（shipped） | 对受限的被路由变更隐藏 `/mnt`。 |
| `socketIsolation` | `off`（shipped） | 路由根平面按策略创建的受限 resident 使用同一 socket 姿态。见 [Socket isolation](#socket-isolation)。 |
| `restrictToDistro` | `true`（shipped） | `distro` 被固定时，拒绝属于其他发行版共享的路径。 |
| `watchMaxDepth` | `0`（shipped） | 监视整棵树。正值深度使用有界轮询。 |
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

随包还会注入宿主行 `directory-picker-browse-surface`
（`@deepseek-ai/dsh-client-ui-directory-picker-browse`）。它提供浏览器里的
对话框本体；`directory-picker-wsl` 提供该对话框调用的后端，所以禁用选择器
行并不会移除对话框。宿主行不接受配置。

### 其他顶层行

| 行 | 键 | 默认值 | 说明 |
|---|---|---|---|
| `auto-preset` | `preset` | `wsl` | 会话工作区位于发行版内时绑定的 preset。操作者的显式选择会被保留。 |
| | `attempts` | `6` | 绑定 preset 的尝试次数。 |
| | `retryMs` | `150` | 两次尝试之间的延迟，单位毫秒。 |
| | `windowsWorkspaces` | `[]` | 以 Windows 访问方式打开的发行版目录（UNC 路径）。这些路径下的会话保留宿主 preset；添加工作区时的访问方式选择会写入这里，设置页可改回。落在这些目录的会话会在输入框上方与 **WSL 环境** 面板中被点明，并提供回到发行版环境的办法。 |
| `wsl-status` | `cacheMs` | `15000` | 单个发行版判定在内存中的新鲜时间，单位毫秒（最后一次结果另行持久化）。 |
| | `timeoutMs` | `90000` | 单次检查或修复运行的死线，单位毫秒。doctor 的 `--probe-timeout` 由它推导（`2T + 2s` 低于该预算），一次卡住的探针在自己的截止时间内落地，而不是被外层整体杀掉。 |
| | `wslPath` | `wsl.exe` | 列出发行版用的 `wsl.exe`。 |
| `wsl-open-in-app` | `executable` | `''` | 会话页头“在应用中打开”动作使用的编辑器可执行文件。空则从常见的 Windows 安装位置解析 VS Code，再回退到 `PATH` 上的 `Code.exe`。 |
| | `watchMs` | `1500` | 每次启动的早期失败观察窗口，单位毫秒；编辑器在该窗口内退出会报告为启动失败。 |
| `wsl-preflight` | `distro` | `''` | 要检查的发行版。空或 `auto` 跟随会话工作区。 |
| | `wslPath` | `wsl.exe` | `wsl.exe` 的路径。 |
| | `sandbox` | `true` | 运行会话启动时的 `bwrap` 检查。 |
| | `sessionSandbox` | `true` | 同时检查 systemd、user manager、`systemd-run` 和 Linger。profile 不使用会话 runtime 时设为 false。 |
| | `startup` | `true` | 插件加载时（即安装 + 重启后）对 pin 的或 WSL 默认发行版预先运行同一组检查，让判定在任何会话打开之前就出现在日志里。只探测 WSL 报告已在运行的发行版：加载期探测从不启动停止的发行版，停止的发行版由会话打开时的检查覆盖。 |
| `wsl-shell-env` | `distro` | `''` | 用于填充 `DSH_WSL_*` 环境事实的发行版。 |
| | `portsRefreshMs` | `10000` | 监听端口快照的刷新间隔，单位毫秒；下限 1000，更小的值按 1000 处理。 |
| | `wslPath` | `wsl.exe` | 本行探测与端口扫描使用的 `wsl.exe`。与 `wsl-shell`/`wsl-fs` 行的自定义 transport 保持一致时，扫描复用同一驻留，而不是在默认可执行文件下每个 distro 再起一个。 |
| `wsl-cwd-prompt` | `enabled` | `true`（shipped） | 把 runtime context 的工作目录条目改写为发行版的 POSIX 形式。 |
| `wsl-update-check` | `enabled` | `true` | 插件是否向应用的插件管理器查询更新的稳定版。结果经 `DSH_WSL_PLUGIN_UPDATE` 送达；后台检查从不安装（面板的一键升级是独立的显式 POST）。 |
| | `intervalMs` | `86400000` | 检查间隔，单位毫秒（启动后 2–10 分钟首查）；下限一分钟。 |
| `wsl-plugin-update` | `cacheMs` | `600000` | 面板内版本答案的新鲜时间，单位毫秒。卡片显示已安装/运行中的插件版本与最新的可安装稳定版；「一键升级」只在点击时调用宿主插件管理器的 `updateBundle`。 |
| `sandbox-wsl` | `wslPath` | `wsl.exe` | 发行版侧 `bwrap` 探测与工作区物理目录检查使用的 `wsl.exe`。 |
| | `writableRoots` | `[]` | 发行版工作区在 `workspace-write` 下的额外可写目录；与 `wsl-shell`/`wsl-fs` 用同一列表。git 快照的 scratch 不在这里——它由 spawn 的环境声明并自动授予。 |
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

### 模型运行命令的 zsh/fnm 配方

命令以 `<shell> -lc` 运行，因此 `~/.zshrc` 永远不会被读取——原因见
[LIMITATIONS](LIMITATIONS.md#shell-startup-semantics-wsl-shell)。把 fnm 的
hook 放进 `~/.zprofile`，并为沙箱准备一个回退——沙箱中 `/run` 是只读的，
fnm 无法创建它的 multishell 符号链接目录：

```zsh
# ~/.zprofile — fnm for non-interactive login shells (mirrors the ~/.zshrc hook)
path=("$HOME/.local/share/fnm" $path)  # the fnm binary itself
_fnm_env="$(command -v fnm &>/dev/null && fnm env --shell zsh 2>/dev/null)" && eval "$_fnm_env"
if [[ -z "${FNM_MULTISHELL_PATH:-}" || ! -e "${FNM_MULTISHELL_PATH}/bin/node" ]]; then
  path=("$HOME/.local/share/fnm/aliases/default/bin" $path)  # sandbox fallback
fi
unset _fnm_env
```

交互式终端仍使用 `~/.zshrc` 中的 hook，不受影响；
`aliases/default` 回退只在 multishell 链接无法存在时接管。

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
它本身不会禁用 Windows interop。未设置时，`maskWindowsDrive: false`
给出 `visible` 行为。

| 值 | 效果 |
|---|---|
| `visible` | 保持 `/mnt` 可见。受限命令可以读取 Windows 文件，并通过 WSL interop 启动 Windows 可执行文件。 |
| `masked` | 在受限 profile 中，把空的 tmpfs 挂载到 `/mnt` 上。命令无法访问 `/mnt` 下的路径；其他挂载与不受限的文件读取不在覆盖范围内。 |
| `disabled` | 施加与 `masked` 相同的 `/mnt` 遮蔽；它不会禁用 interop，也不会修改 `wsl.conf`。请按下文单独配置发行版。 |

**遮蔽是命令路径的边界，不是文件系统的边界。** 受限命令看不见 `/mnt`，
但文件工具的非受限读取面仍会经共享读 agent 访问 `/mnt/c`（下文“非受限
文件读取”一行是同一事实的分面表述）。不要把 `masked` 理解为“发行版无法
触达 Windows”。

反过来看 `visible`（默认）：它意味着受限命令可以借 Windows 程序读发行版里的任何
文件，配了 `denyReads` 的路径也不例外——名单要在命令面成立，前提见
[Hidden paths (denyReads)](#hidden-paths-denyreads)。

`maskWindowsDrive: true` 等价于 `interopVisibility: masked`。
设置了 `interopVisibility` 时，它优先于
`maskWindowsDrive`。`wsl-shell` 与 `wsl-fs` 都可以设置该键；两行的
有效值必须一致，否则命令与写入会算出不同的 session runtime key，
各自创建一个 scope 与常驻 agent。

### 三个场景 × 四个作用面

设置改变什么，取决于哪个面在起作用。受限命令运行在 `wsl-shell`
沙箱中；受限写入由 `wsl-fs` 的写入沙箱检查；非受限文件读取走共享读
agent，不受沙箱管辖；Windows 侧宿主操作指最终在 Windows 上执行的任何
东西。

| 作用面 | `visible`（默认） | `masked` | 发行版级 `enabled=false` |
|---|---|---|---|
| 受限命令（`wsl-shell`） | 可读 Windows 文件、经 `/mnt` 启动 Windows 可执行文件 | profile 中 `/mnt` 是空 tmpfs：其下的路径操作失败 | interop 由发行版自身拒绝；`/mnt` 可见性仍遵循上方的遮蔽设置 |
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
| `strict` | 追加 `/run/dbus/system_bus_socket`、发行版用户可触达的容器 socket（`docker`、`podman`、`containerd`、`crio`），并遮蔽 `/run/WSL`——WSL interop 传输——profile 内的 Windows 可执行文件因此无法启动。 |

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
`maskWindowsDrive: true`。它不重写顶层 `fs-routing` 行；使用路由根平面时需
手工添加。

## Hidden paths (denyReads)

挂载 profile 约束的是写。受限命令以发行版用户身份运行，`read-only` 模式下也能读出
`~/.ssh` 里的私钥并发出去。`denyReads` 是一份默认关闭的名单：操作者把密钥路径列进去
之后，受限会话就看不到它们。它是对沙箱的**收窄**，不是闭合——`enforcement` 仍是
`partial`，边界见 [LIMITATIONS](LIMITATIONS.zh.md#沙箱) 与
[SECURITY.zh.md](../SECURITY.zh.md#沙箱隔离按设计为-partial)。

**先看结论：只列路径的话，命令这一面在默认配置下挡不住。** 默认时 Windows interop 可见
（`interopVisibility` 未设、`socketIsolation` 为 `off`）。这时受限命令虽然读不到名单里的
文件，却可以启动 Windows 程序；Windows 程序经 `\\wsl.localhost\<发行版>\…` 读发行版里的
文件，这条路不看 bwrap 的挂载命名空间，遮蔽和文件检查都管不到。实测：遮蔽了密钥目录的
profile 里 `cat` 报 `No such file`，同一 profile 里的 `powershell.exe` 把文件内容原样输出。
要让名单对命令成立，必须同时满足两点：

- `interopVisibility: masked`——`/mnt` 整个藏起来，盘上的 `.exe` 够不着。或者在发行版里
  关闭 interop（`/etc/wsl.conf` 的 `[interop] enabled=false`，再 `wsl.exe --shutdown`），
  并把本行声明为 `interopVisibility: disabled`；
- `socketIsolation: strict`——`/run/WSL` 被遮住，复制进工作区的 PE 连不上 interop 桥。

**推荐配方因此是「三行同一份名单，加上这一对」。** 命令面的前提是 `wsl-shell` 行上的这一对；
`wsl-fs` 行有同名的两个键，要设同一对值——两行有效值不一致时命令与写入各拿一个 runtime
（见 [Windows interop](#windows-interop)）；使用路由根平面时，`fs-routing` 的 `socketIsolation`
也取 `strict`。`pnpm run preset --strict` 写到两个嵌套行的正是这一对
（`maskWindowsDrive: true` 等价于 `interopVisibility: masked`）；直接运行 `pnpm run preset --strict --deny-reads '~/.ssh,~/.aws'` 会一次性写齐这一对开关并把同一份 `denyReads` 名单写入 `wsl-shell`、`wsl-fs` 与顶层 `subprocess-wsl` 行：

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

这一对有代价：受限命令用不了 `/mnt/<盘符>`，命令里的 D-Bus 与容器客户端会失败；按两行
一致的规则，受限写入同样看不到 `/mnt`，读取不受影响。细节见 [Windows interop](#windows-interop) 与
[Socket isolation](#socket-isolation)。不配这一对时 `denyReads` 仍是收窄：命令直接读不到
名单里的路径，文件工具与搜索照常拒绝，只是命令可以经 Windows 程序读到。`wsl-shell` 行
带着非空名单启动、却缺其中任意一个时，会往应用日志记一条 warn，点名缺的是哪一个；它照常
运行，不拒绝启动。

名单不自动联动。`wsl-shell`、`wsl-fs`、`subprocess-wsl` 三行各读自己的一份，要写同一份
名单；只配一行时，另外两个面不设防——例如只配 `wsl-shell`，读文件与搜索工具仍能读到
名单内的路径。三行各管一个面：

| 行 | 管什么 | 对名单内的路径 |
|---|---|---|
| `wsl-shell` | 受限命令 | 目录是空的只读目录，文件读不出内容（`Permission denied`）。没有提示文字。默认配置下只挡得住直接读取，见本节开头 |
| `wsl-fs` | 文件工具 | 读入口与变更入口报 `FS_READ_DENIED`；`listDir` 不列出名单内的子项 |
| `subprocess-wsl` | 搜索工具 | 目标落在名单里：整次搜索被拒；名单路径在搜索范围内：排除出搜索 |

推荐名单只收纯凭据路径：`~/.ssh`、`~/.aws`、`~/.config/gh`、`~/.git-credentials`、
`~/.netrc`、`~/.kube`、`~/.azure`、`~/.config/gcloud`、`~/.docker/config.json`。上面
的示例只写了前两项，把这份名单写全，三行保持一致。名单里的路径要落在发行版自己的文件
系统上（见下面关于大小写不敏感挂载的一条）。用 `pnpm run preset --strict --deny-reads '~/.ssh,~/.aws'`
一条命令即可同步写入上述三行与硬化的前置开关。推荐名单不含 `~/.npmrc`：它同时存着镜像源
配置，挡了会影响依赖安装。

规则：

- 空名单零开销：不探测、不加挂载参数、不多一次往返，搜索路径逐字节不变。命令与文件
  工具只在受限模式生效，`sandbox: false` 的行不探测、不遮蔽、不拒绝（搜索面不看模式，
  见下）。名单解析出遮蔽后，读文件工具每次读或变更多一次取物理路径的往返；搜索的每个
  目标多一次，有绝对写法的目标时再多一次工作目录的解析。
- 条目可以是 `~`、`~/...`（按发行版用户的家目录展开）或绝对 Linux 路径。UNC、盘符
  路径、相对路径和 `~user` 写法在行启动时报错，消息以 `denyReads:` 开头。每个条目在
  发行版内解析成物理路径（符号链接跟随到目标），名单路径在解析与比较时都会归一化
  （折叠 `.`、`..` 与连续斜杠）；嵌套或重复的条目只保留最外层。
- 条目在发行版里不存在，或不是目录、普通文件时跳过，并记进应用日志（debug 级，
  `denyReads skipped entries for <distro>: …`——默认日志级别下看不到）；发行版里 `$HOME`
  为空时，`~` 开头的条目同样跳过。`doctor`（`sandbox.deny-reads`）会核对三行名单是否一致、是否配齐 `interopVisibility: masked` / `interopVisibility: disabled` 与 `socketIsolation: strict`，以及发行版内是否有被拒绝或跳过的条目。探测结果按
  （`wslPath`、发行版、名单）缓存 60 秒，60 秒后的下一次解析会重新探测，届时已经出现的
  条目会被纳入。已在运行的常驻保留它启动时的挂载表，直到它闲置退出或会话结束。
- **落在大小写不敏感的文件系统上的条目会被拒绝。** 条目解析到的物理路径若在大小写不敏感
  的挂载上——WSL2 的 `/mnt/<盘符>`（drvfs/9p），也包括 exFAT、NTFS、CIFS/SMB——换个字母
  大小写（`/mnt/c/wINDOWS/SYSTEM32`）就是同一个文件，遮蔽和按路径的比对都拦不住，所以
  解析器不遮它，而是拒绝。常见触发：`~/.ssh` 是指向 Windows 一侧的符号链接。解析器在
  发行版里用 `stat`、`tr` 逐段核对，因此名单多出对这两个命令的依赖；做不了核对的条目
  同样拒绝：发行版里没有这两个命令、文件系统报不出设备号与 inode、物理路径没法在一行
  里如实报告（含换行、回车，或首尾是空格/制表符），或核对中途失败。**被拒的是整份名单**，不是只跳过那
  一条：受限命令以 `SANDBOX_INVALID_ROOT` 拒绝、不运行；文件工具的读与变更得到
  `FS_IO_ERROR`，消息里带着拒绝的理由——名单外的路径也一样，因为名单已经没法判断；
  搜索全部被拒。三处都点名条目（`Invalid denyReads entry "<条目>": …`）。补救：把路径挪进
  发行版自己的文件系统（ext4 之类），或删掉这条；发行版里没有 `stat`、`tr` 就装上。
  也就是说，**Windows 一侧的密钥路径这一版不能用 `denyReads` 藏**。要在命令面挡住它，
  用 `interopVisibility: masked` 把整个盘藏起来；文件工具与搜索不藏 Windows 盘上的路径。
- 名单解析失败时失败关闭，不退回到没有遮蔽的执行。发行版里的路径事实读不到，或返回
  不完整时，命令以 `SANDBOX_UNAVAILABLE` 拒绝、不运行；读文件与变更工具得到
  `FS_IO_ERROR`（消息带 `denyReads: could not read the distro's path facts`）；搜索
  被拒绝。修复发行版访问，或清空 `denyReads`。
- 两种配置冲突让受限命令与受限写入以 `SANDBOX_INVALID_ROOT` 拒绝：名单吞掉工作区（会话
  会看不到自己的工作区）；`writableRoots` 的条目落在名单路径之内。`wsl-fs` 行还会按
  工作区的物理路径核对（解析不可用时退回只比字面写法的检查）。反过来，名单路径落在
  工作区或可写根之内是允许的，遮蔽压过包含它的授权。
- 文件工具的判定按**物理路径**比对（符号链接解析之后），在工作区里建一个指向名单路径
  的符号链接绕不过去。`listDir` 不列出名单内的子项：父目录不在名单里时，名单内的
  目录、文件和指向名单路径的符号链接从列表里消失，兄弟项保留；列名单目录本身仍报
  `FS_READ_DENIED`。拒绝文案是固定的英文，以 `cannot read` 或 `cannot modify` 开头。
- 变更入口（写入、编辑、patch、删除、移动的源与目的地）在任何读取或写入之前同样拒绝
  名单内的目标——目标还不存在、只是要建在名单内的目录里也一样——但只在 `workspace-write`
  下设守卫。单次 `danger-full-access` 策略会解除变更守卫——此时对名单内文件的一次编辑
  会带回它的修改前后内容；读取守卫不受单次放宽影响，读取按部署的默认模式判断。
- **读文件工具的名单检查跟部署的默认模式，不看单次调用。** 读没有每次调用的策略。部署
  默认是 `danger-full-access`（或 `wsl-fs` 行 `sandbox: false`）时，会话即使把一次**命令**
  收窄到 `workspace-write`/`read-only`——那条命令带着遮蔽——读文件工具也不受名单约束：
  模型可以用读文件工具读出名单内的文件，再写进一条受限命令。
- **判定与实际操作是两步，读、改、搜索三个面都有这个窗口，本版不封堵。** 守卫先取目标
  的物理路径再比对，之后才真的去读、去写；搜索守卫在 rg 启动之前判定，而 rg 会跟随命令
  行上给出的符号链接。模型若用后台命令在工作区里把一个目录在真实目录与指向名单目录的
  符号链接之间来回切换，有概率让一次读取、变更或搜索落在名单内。
- 搜索的检查不看权限模式，`danger-full-access` 会话里目标落在名单内的搜索同样被拒。
  名单开启后，搜索目标必须规范地落在工作目录之内：相对写法不含 `..`、连续斜杠和路径
  中间的 `./` 段，绝对写法等于工作目录或在其内；工作目录经由符号链接到达时，绝对写法
  一律被拒，改用相对写法。也就是说，**搜索工具只能搜工作目录之内**。搜索参数里出现会
  扩大遍历或读取范围的东西——`-L`/`--follow`、`-f`/`--file`、`--ignore-file`，或 `--`
  之前出现位置参数——整次搜索被拒绝。拒绝文案里“要搜别处请用命令”这句话，只在受限
  模式下、并且命令面的前提（本节开头）成立时才对：`danger-full-access` 会话里的命令
  没有遮蔽，默认配置下命令还能经 Windows 程序读。
- 根平面不受影响。`fs-routing` 行和根 `sandbox-wsl` 行没有这个键，GUI 文件树、目录
  选择器、人开的终端照常能读到名单内的路径。

`pnpm run probe:sandbox` 实测这组遮蔽：名单目录为空且只读，名单文件读不出，遮蔽压过
包含它的可写授权。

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
`sessionSandbox: true` 时，它还会检查会话 runtime 的前置条件。
该警告仅供参考：它不会安装软件包，也不会改变提供者关闭（fail-closed）
的行为。在该行设置 `sandbox: false` 或移除该行可让预检警告静音。
profile 不使用会话 runtime 时，设置 `sessionSandbox: false`。

在 `wsl-shell` 或 `wsl-fs` 上设置 `sandbox: false` 后，命令或写入
将无约束地运行；其 `sandboxMode` 变为 `undefined`。工具层
会报告没有沙箱生效。在 `fs-routing` 上，该设置会禁用变更围栏；
无论开关如何，该行都报告 `sandboxMode: undefined`。当所有表面都选择
退出——三行均为 `sandbox: false` 且 `sessionSandbox: false`——doctor
仍会以**警告**点名无约束状态并跳过围栏冒烟；该选择退出永不阻断裁决。

### 消息语言

插件自作的 UI 文本全部跟随 harness 应用的语言设置：状态面板的路由错误、
open-in-app 路由的拒绝、目录选择器的标签、`/wsl-doctor` 命令文本，以及拒绝
与修复消息（`sessionSandbox` 预检判定、`bwrap` 的安装与修复提示、发行版/
工作目录命令错误）。偏好经宿主 settings 服务从 `locale` 条目的 `preference`
字段读取，切换语言无需重启应用。
内置中文（`zh`，含 `zh-CN`、`zh-Hans` 标签）与英文；其他语言渲染英文。
没有 settings 服务的 profile、或用户从未在设置中选过语言的情况，回退到
进程的 ICU 默认区域设置——桌面应用中即操作系统 UI 语言——因此临时渲染为
中文界面的 zh-CN Windows 仍显示中文；显式的设置选择始终优先于该回退。
一个例外：web 客户端的状态面板与添加工作区的访问方式弹窗目前使用纯中文
静态文案（未接入消息 catalog）；它们渲染的路由数据仍遵循上述规则。
消息内的命令、配置键与文件路径一律不翻译。两组消息按设计保持英文：
`fs-decisions` 中的 `FS_*` 拒绝文本与 fsio 复刻（工具层按字节匹配这些
字符串）。独立运行的 `scripts/doctor.mjs` 自带 catalog：固定骨架按宿主
语言渲染——从 Windows 区域设置检测，可用 `--locale <标签>` 或
`DSH_WSL_DOCTOR_LOCALE` 覆盖——而逐项检查的标题、详情与修复保持英文
（修复文本携带可复制的命令），`--json` 保持语言无关。

## 诊断配置问题与拒绝

在会话中模型可以自行运行诊断：`wsl_doctor` 工具（挂载在 `preset-wsl` 内）
进程内调用 doctor，以逐项清单返回判定——每个检查带显式状态标记、按 distro
分组、失败项下附可复制的修复——用户只要请求诊断即可。该工具按设计是交互式
的：`depth: "quick"`（默认）只跑前置项（单 distro 约 10 秒：宿主事实、会话
沙箱四件套、bubblewrap，以及一次合并的可选工具探测——rg/git/inotifywait——
无冒烟、无端口勘察），是正确的
首次调用；`section` 把跟进收窄到一个区域（`host`、`sandbox`、`session`、
`conf`、`net`、`agent`）；`depth: "full"` 是完整扫描，对所有检查负责。
`/wsl-doctor` 命令（`wsl-doctor-command` 行，部署具有命令注册表时注册）在
宿主侧运行同样的诊断——语法 `[quick|full|<分区>] [--distro <名称>]`——并把
同样的清单渲染在 UI 上，不进模型历史。CLI 镜像同样的范围控制：`--quick` 与
`--sections <csv>` 限定一次运行探测什么，范围化的 `--json` 报告携带其
`scope`，裁决总是指明它回答的范围（`--fix` 仍要求完整运行）。
`DSH_WSL_DOCTOR` 还携带一条现成命令，可在发行版内执行 doctor 脚本（以应用
自身的运行时当 Node、经 interop）——运行方式为 `sh -c "$DSH_WSL_DOCTOR --json"`。
`pnpm run doctor` 是一键环境体检：Windows/WSL 版本、每个发行版的 WSL 模式、
`.wslconfig` 与 `/etc/wsl.conf` 交叉核对、磁盘、时钟、DNS、发行版及其 shell、
bubblewrap、systemd/Linger、peer 下限、新 agent 握手、残留会话 scope、已知的
profile 补丁与废弃键陷阱——每个失败附可复制的修复。运行以生效配置下计算的
裁决（`ready` 或 `blocked`）收尾：`--json` 是机器契约（schemaVersion 2），
`--fix` 复核它修过的项（插件自有的残留 scope 清扫与 agent 缓存清理是
自动的；安装软件包需要 `--fix --install` 并显式确认；`--fix-owned` 把运行
限定在插件自有的这两类），`--all` 检查每个已装发行版，`--bundle <路径>` 写出可附加的诊断文件
（`--redact` 脱敏路径），`--locale <标签>`（或 `DSH_WSL_DOCTOR_LOCALE`）
无需重新探测即可选择骨架语言。`--yes` 跳过确认提示（不跳过确认门本身），
`--read-only` 拒绝与 `--fix` 或 `--install` 同用。`--wsl <路径>` 替换整次
运行探测所用的 `wsl.exe`，`--cmd <路径>` 替换 Windows 侧读取用的 `cmd.exe`；
以 `.mjs` 结尾的路径会作为 Node 脚本在当前运行时下执行——这是测试驱动假件
的接缝，因为 Windows 解析真实的 `System32` 二进制先于 `PATH`。
判定契约与错误码地图见 [DIAGNOSTICS.zh.md](DIAGNOSTICS.zh.md)。
某行的覆盖是否生效，直接查看 profile 的 `cordis.patch.yml` 与 Plugins 页面：
桌面应用没有 `dsh` 命令，合成后的 profile 没有命令行视图。
侧边栏的 **WSL 环境** 面板经 `GET /api/wsl-env/status` 渲染同一份快速摘要；
`?distro=<名称>&full=1` 运行完整只读诊断，发现插件自有状态可修复时，才显示独立的
修复动作。该动作以 `POST` 提交同一路由，使用 `--fix-owned` 清扫残留 session scope、
清理损坏的 agent 缓存并逐一复检。行内显示上次检查时间、来源（手动或后台）与结果结构（各状态计数与分区分布）。
每个发行版的最后一次结果存放在 `$DSH_HOME/cache/dsh-plugin-wsl-env/status.json`
（宿主未指定 home 时为 `~/.dsh/...`），页面刷新或应用重启后仍可见。加载时会对
正在运行的发行版在后台做一次快速复核；后台失败会覆盖已存结果，但“完整诊断”和
“修复”的结果不会被后台复核替换。不标记“已过期”——每个
已检查行提供“清除”、卡片头部提供“清除全部”，经同一路由的 `DELETE`（可带
`?distro=`）删除本地保存的结果，不枚举、不探测也不修改发行版；直接删除该文件
仍可等效重置面板历史。每行提供“快速检查”和“完整诊断”两个只读检查动作；完整
诊断发现可修复项后，单独显示“修复插件状态”，并在修复后复检。检查按钮在结果出现
后仍可再次点击。修复只处理插件自有状态（残留 session scope、损坏的 agent 缓存）；
其余告警保留各自的手动处理办法。它不会安装软件包，也不会改写 Windows 或用户所有的配置。
在发行版行上方，「插件版本」卡片读取已安装与运行中的插件版本及最新的可安装稳定版；
它的「一键升级」提交到 `/api/wsl-env/plugin-update`，只有这次点击会调用宿主插件
管理器的 `updateBundle` 执行安装。
使用 `scripts/bootstrap.sh <distro>` 检查发行版前置依赖。

| 现象 | 结果 | 处理 |
|---|---|---|
| 命令沙箱不可用 | `SANDBOX_UNAVAILABLE`；消息区分 `bwrap` 缺失或不可用。 | 安装 `bubblewrap`、修复用户命名空间，或在 `wsl-shell` 上设置 `sandbox: false`。 |
| 受限写入不可用 | `FS_IO_ERROR`，附带 `bwrap` 补救方法。 | 安装或修复 `bubblewrap`；要禁用围栏，在 `wsl-fs` 或 `fs-routing` 上设置 `sandbox: false`。 |
| 读文件或改动的路径在 `denyReads` 名单内 | `FS_READ_DENIED`，文案以 `cannot read` 或 `cannot modify` 开头。 | 这是操作者的名单，不是工作区围栏：放宽权限模式解决不了。请用户自己执行这一步，或修改 `denyReads`。 |
| 配置了 `denyReads` 后命令、读文件或搜索失败 | 命令报 `SANDBOX_UNAVAILABLE`，读文件与变更工具报 `FS_IO_ERROR`，消息带 `denyReads: could not read the distro's path facts`；搜索被拒绝。 | 修复发行版访问，或清空 `denyReads`。见 [Hidden paths (denyReads)](#hidden-paths-denyreads)。 |
| `denyReads` 里的条目落在大小写不敏感的文件系统上（如 Windows 盘），或发行版里核对不了 | 命令报 `SANDBOX_INVALID_ROOT`，消息是 `Invalid denyReads entry "<条目>": it resolves to a path on a case-insensitive file system…`（核对不了时是 `…could not confirm…`）；读文件与变更工具报 `FS_IO_ERROR`，消息里带着同一句，名单外的路径也一样；搜索被拒绝。 | 把这个路径挪进发行版自己的文件系统，或删掉这条；发行版里要有 `stat` 和 `tr`。 |
| 受限命令报 `SANDBOX_INVALID_ROOT`，消息提到 `denyReads` | 工作区或 `writableRoots` 的条目落在名单路径之内（消息以 `Invalid workspace directory` 或 `Invalid additional writable directory` 开头）。 | 删掉那条 `denyReads` 条目，或那项授权。见 [Hidden paths (denyReads)](#hidden-paths-denyreads)。 |
| 应用日志里有 `wsl-shell: denyReads is set, but the list does not hold for commands` | 这是 `wsl-shell` 行启动时的 warn，不是失败：配了名单，但 `interopVisibility` 不是 `masked`/`disabled`，或 `socketIsolation` 不是 `strict`，命令仍可经 Windows 程序读发行版文件。 | 按 [Hidden paths (denyReads)](#hidden-paths-denyreads) 开头的配方设这一对，或者接受这个收窄。 |
| 发行版已停止时文件操作失败 | `FS_IO_ERROR`：发行版 substrate 不可用。 | 启动该发行版。若 agent 仍不可用，重启会话。 |
| 命令无法在所选发行版中启动 | `WSL_E_*` 错误码，指明发行版。 | 启动该发行版或修改 `distro`。更宽的权限无法解决发行版已停止的问题。 |
| `wsl.exe` 无法启动 | 错误指明可执行文件与该行的 `wslPath`。 | 修正 `wslPath`，并确认已安装 WSL。 |
| 命令执行中 WSL 挂起 | 命令到达截止时间仍未完成。 | 重试一次；仍不行则运行 `wsl.exe --shutdown` 并重新打开会话。 |
| 被监视的变更没有通知 | 轮询可能遗漏保留所观察元数据的变更；不保证报错。 | 查看 [LIMITATIONS.md](LIMITATIONS.md) 中的监视器限制。 |
| 其他发行版的路径被拒绝 | `FS_OUTSIDE_DISTRO`。 | 使用 `distro: ''` 或 `auto` 跟随工作区，或在目标发行版中打开会话。 |

完整错误参考见 [ARCHITECTURE.md — Error codes](ARCHITECTURE.md#error-codes)，
设计边界见 [LIMITATIONS.md](LIMITATIONS.md)。
