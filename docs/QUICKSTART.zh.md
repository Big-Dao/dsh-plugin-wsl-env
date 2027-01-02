# 快速开始

[English](QUICKSTART.md)

从一台 Windows + WSL 2 机器到可用的 WSL 会话，只需以下步骤。
本页是入口；每条说明都链接到负责该主题的文档。

## 0. 需要这个插件吗？

如果工作流允许将 Harness 完整运行于发行版内，直接在发行版中安装 CLI 更为简单，无需本插件——选型对照见 [README.zh.md](README.zh.md#需要这个插件吗)：

```bash
# 在发行版内执行；CLI 要求 Node >= 24.9
npm install -g @deepseek-ai/dsh
dsh web                       # 浏览器界面，经 WSL 的 localhost 转发访问
dsh headless "run the tests"  # 单任务、输出答案后退出
```

本页其余部分假定桌面应用留在 Windows，由本插件提供 WSL 环境。

## 1. 前置条件

| 环境要求 | 检查方式 | 缺失时处理 |
|---|---|---|
| Windows 10/11，已启用 WSL 2 | `wsl.exe -l -v` 应显示 `VERSION 2` | `wsl.exe --install` |
| 至少 1 个发行版 | 上述列表中包含目标发行版 | `wsl.exe --install -d Ubuntu` |
| `bubblewrap` | `wsl.exe -d <distro> -- which bwrap` | `wsl.exe -d <distro> -u root -- sh -c "apt-get update -qq && apt-get install -y --no-install-recommends bubblewrap ripgrep git"`（或执行 `scripts/bootstrap.sh <distro> --install`，已支持 apt/dnf/pacman/zypper/apk） |
| 可选：systemd + Linger（保留后台 dev server） | `npx -y dsh-plugin-wsl-env`（免克隆）或 `pnpm run doctor`（检出目录） | 默认 `sessionSandbox: auto` 下缺失会自动回退为按命令 `bubblewrap` 隔离；如需后台进程跨命令存活，在 `/etc/wsl.conf` 设置 `[boot] systemd=true`，执行 `wsl --shutdown` 后运行 `loginctl enable-linger "$USER"` |
| Node `^22.19.0` 或 `>=24.0.0` | 仅源码开发与本地构建需要 | 使用已发布插件时，发行版内无需安装 Node |

若不便手动打开终端，可直接使用以下非终端诊断入口：
- **「设置 → WSL 环境」页面**：按发行版显示快速检查与只读 **完整诊断**；仅当完整诊断发现可修复的插件自有状态（残留 scope 或损坏的 agent 缓存）后，才展示独立的 **修复插件状态** 按钮并在修复后复检。
- **`/wsl-doctor [quick|full|<section>]` 命令**：在会话输入框执行，运行宿主侧 CLI 并将结果直接渲染在界面上，不写入模型历史、不消耗 token。
- **`wsl_doctor` 模型工具**：在对话中请求诊断时由模型调用，将结果写入会话上下文。
- **会话启动预检**：每次打开会话时自动执行一次并写入日志，仅在结果为 `blocked` 时进入会话上下文。此外，环境变量 `DSH_WSL_DOCTOR` 自带发行版内直接调用脚本的命令（`sh -c "$DSH_WSL_DOCTOR --json"`）。

独立诊断 CLI（`npx -y dsh-plugin-wsl-env`、`scripts/doctor.mjs`，或在仓库检出目录运行 `pnpm run doctor`）会检查前置条件并以最终裁决收尾：`ready` 表示本次覆盖的检查项均通过（不保证后续每条命令都成功）；`blocked` 会逐项列出阻断原因与可复制的补救命令。发行版的 WSL 版本模式由 doctor 通过 `wsl.exe -l -v` 自动识别，并在自动选目标时自动跳过 `docker-desktop` / `docker-desktop-data` 等内部辅助发行版（仍可用 `--distro` 或 `--all` 显式指定）。默认运行只读，传入 `--fix` 可清理过期 scope、清理损坏的 agent 缓存（均会复检），以及在确认后启用 `session.linger`（`loginctl enable-linger`）和加入 Windows Git 信任目录；`--fix --install` 在确认后安装缺失软件包；`--fix-owned` 将修复严格限定在插件自有状态（即面板的“修复插件状态”行为）。`--bundle <path>` 可导出供排障使用的 JSON 诊断包（配合 `--redact` 脱敏路径）。需要缩小检查范围时，可使用 `--quick`（约 10 秒，仅探查首条命令前置条件与合并的可选工具探测）、`--sections <list>`（逗号分隔的分区清单），或用 `--all` 覆盖全部已安装发行版。报告按发行版分组展示各检查项与显式状态标记，固定界面骨架按宿主语言渲染（可通过 `--locale <tag>` 或 `DSH_WSL_DOCTOR_LOCALE` 覆盖）。

## 2. 安装

桌面应用没有内置 `dsh` 命令；请在侧边栏打开 **Plugins**，点击 **Add plugin**，按精确包名 `dsh-plugin-wsl-env` 安装（在 DSH `>= 0.4.1-alpha.2` 上安装 `0.48.0-alpha.4` 预发布版请填 `dsh-plugin-wsl-env@next`）。该操作会自动写入当前 profile 的 `package.json` 与 `dsh.profile.bundles`。

版本对照（2027-01-02 核对）：

| DSH 版本 | 插件版本 / dist-tag | 说明 |
|---|---|---|
| `>= 0.4.1-alpha.2` | `0.48.0-alpha.4`（`@next`） | 安装 `dsh-plugin-wsl-env@next`（CLI 使用 `@deepseek-ai/dsh@alpha`） |
| `0.4.0-rc.1` – `0.4.0-rc.2` | `0.47.0`（`@latest` / `@dsh-0.4.0`） | 指定 `dsh-plugin-wsl-env@0.47.0` 或 `@dsh-0.4.0`（Discover 市场自动选择最高兼容版本）；从 `0.48.0-alpha.4`（或更早 `0.48.0` 预发布版）降级需先卸载再装 |

若 profile 已覆盖过 preset，请保持覆盖为完整的 `preset-wsl` 配置块——若某个配置层直接按 `id` 指向 `wsl-shell` / `wsl-fs`，运行 `pnpm run preset --check <patch>` 会明确报错。

插件不会修改已安装的 `resources/app.asar`，因此不影响桌面端升级。**设置 → WSL 环境** 页面的「插件版本」卡片可查看已安装与运行中版本、通过宿主插件管理器检查更新并在有新版本时一键升级（也可随时回退至 Plugins 页面重装）。升级将在应用重启后生效；若宿主报告已通过 HMR 应用，刷新页面即可。卸载请直接在 Plugins 页面操作，随后可按需删除 `~/.cache/dsh-wsl`。若此前曾为恢复预览添加过 `workspace-files-wsl` 临时覆盖，升级后请移除：插件已不再挂载该服务行。

## 3. 打开 WSL 工作区

按正常安装快捷方式启动桌面应用（`DeepSeek Harness.exe`，不带额外参数），即打开应用默认配置的 profile（也正是 Plugins 页面写入的目标 profile）。

在 GUI 中通过目录选择器打开 `\\wsl.localhost\<distro>\home\<you>\proj`，或直接输入 UNC 路径。此后会话内的命令执行、文件工具、终端与预览均在目标发行版中运行；打开 Windows 盘符目录则继续使用宿主机环境。同一应用进程可同时打开多个不同发行版，彼此环境互不干扰。

**设置 → WSL 环境** 页面提供按发行版维度的环境管理与诊断：
- **版本与诊断状态**：顶部「插件版本」卡片显示版本与升级入口；下方列出用户可用发行版（自动跳过 `docker-desktop` / `docker-desktop-data` 内部辅助发行版；未检出用户发行版时给出 `wsl --install` 引导），首屏提供三步首次上手引导，每行提供 **快速检查** 与 **完整诊断** 两个只读操作，结果以状态徽标、编号待修项（附一键复制修复命令按钮）与告警呈现，并展示上次检查时间、来源（手动或页面加载后台复核）及各分区状态分布（支持按行或全部清除本地缓存结果，清除不会探测或改动发行版）。
- **受控修复**：完整诊断发现可修复的插件自有状态（残留 session scope 或损坏的 agent 缓存）后显示独立的 **修复插件状态** 按钮并在修复后复检；缺失 `bubblewrap` 时提供二次确认的一键 **安装 bubblewrap** 按钮，存在可逆系统修复（Windows git 信任目录、systemd `session.linger`）时提供二次确认的 **修复系统设置** 按钮（均需明确点击确认后执行；由于检查会拉起已停止的发行版，诊断与修复仅在显式点击后执行）。
- **结果详情与无障碍支持**：首屏仅展示简短摘要，详细说明与行为规则默认折叠；执行期间显示当前操作并提示可能拉起已停止发行版（不展示虚构的进度百分比）。所有控件支持完整键盘操作与读屏语义。

通过 **添加工作区** 初次打开发行版目录时，界面会弹窗询问打开方式：**Remote WSL**（默认，命令、文件与终端均运行在发行版内）或 **Windows 访问**（将其作为普通 Windows UNC 共享经 9p 读写，不启用 Linux 工具链）。该选择记录在 `auto-preset` 行的 `windowsWorkspaces` 中，对该工作区后续新建会话持续生效。

当发行版工作区因故落在非 WSL preset 下时，会话输入框上方会常驻提示警示条：空会话支持一键切换回 WSL preset，已开始的会话支持一键移出 `windowsWorkspaces` 访问记录。

### 在 VS Code 中打开工作区（Remote-WSL）

把 WSL 文件夹当作 Windows UNC 共享打开也可行，但属于降级模式：
文件走 9p，终端是 PowerShell，扩展运行在 Windows 上。完整的
集成方式是 VS Code 的 Remote-WSL——server 运行在发行版内，集成终端
是发行版的 shell，文件操作直接落在本地 ext4 上：

```powershell
# from the plugin checkout:
scripts/open-wsl-vscode.ps1 -Path "\\wsl.localhost\ubuntu\home\me\proj"
# or by hand:
code --folder-uri "vscode-remote://wsl+ubuntu/home/me/proj"
```

要求 PATH 上有 `code` shim（VS Code 安装器会添加），以及
Remote-WSL 扩展。

桌面 GUI 的会话头部菜单还提供 **在 VS Code 中打开（WSL）**：它把会话工作区
转换成同一个 URI，并在清理过的环境里启动编辑器，因此不依赖打过补丁的
`app.asar`。

![The directory picker listing a WSL distro's folders](https://raw.githubusercontent.com/Big-Dao/dsh-plugin-wsl-env/main/docs/screenshots/picker.png)

终端面板运行在同一个发行版中——`uname -a` 返回的是
发行版的内核，而不是 Windows 的：

![The GUI terminal running inside the distro](https://raw.githubusercontent.com/Big-Dao/dsh-plugin-wsl-env/main/docs/screenshots/terminal.png)

侧边栏的预览也能就地渲染 WSL 文件：

![The GUI preview rendering a WSL file](https://raw.githubusercontent.com/Big-Dao/dsh-plugin-wsl-env/main/docs/screenshots/preview.png)

**技能（skills）放在哪里。** WSL 会话里的技能目录由本插件的预设提供，扫描的是：项目内的
`.agents/skills/` 或 `.dsh/skills/`（随仓库，位于发行版内），以及 **Windows 侧** 的
`%USERPROFILE%\.agents\skills\` 与 `%USERPROFILE%\.dsh\skills\`（经 `/mnt/c` 读入发行版）。
每个技能是一个目录，内含带 `name` 与 `description` frontmatter 的 `SKILL.md`。
注意：WSL 内的 `~/.agents/skills` **不会**被扫描——宿主解析的是 Windows 用户目录。
某个根读取失败时，会话开启的预检会在会话里点名该根与错误码；`/wsl-doctor full` 可复查。

## 4. 验证

让模型执行一条测试命令（例如 `pwd && uname -a`），预期返回发行版内的 Linux 工作目录与 Linux 内核信息。若首条命令失败，报错信息会附带对应补救命令；常见配置诊断与排错表见 [CONFIGURATION.zh.md](CONFIGURATION.zh.md#diagnose-configuration-and-refusals) 与 [README.zh.md](README.zh.md#常见问题)。

首次写入提示：若会话策略尚未授予写入权限，沙箱会在写入前请求确认（弹窗会指明具体命令与目标，单次允许是安全的）。在发行版内执行 `loginctl enable-linger <user>` 可避免 user manager 非 lingering 状态引发的重复授权提示。

下列沙箱探针会运行随包 `bubblewrap` profile 实测隔离效果——工作区内部写入正常成功，越界写入以 `EROFS` 拒绝，严格 profile 下 `/mnt` 完全不可见（[`test/probe/sandbox.sh`](https://github.com/Big-Dao/dsh-plugin-wsl-env/blob/main/test/probe/sandbox.sh)）：

该隔离属于部分隔离，而非针对 Windows 宿主的硬边界：Windows interop 仍可从发行版内调用 `/mnt` 之外的宿主程序，详见 [LIMITATIONS.zh.md](LIMITATIONS.zh.md)。

![The sandbox probe: every expectation holds, the kernel refuses what the profile does not grant](https://raw.githubusercontent.com/Big-Dao/dsh-plugin-wsl-env/main/docs/screenshots/sandbox.png)

## 常见配置示例

以下命令均在模型会话的发行版工作区根目录内执行。

### Node / TypeScript

```bash
node -v && pnpm -v
pnpm install
pnpm test
pnpm dev            # a dev server survives the command that started it with sessionSandbox: true
```

#### 让 Node 与 pnpm 进入登录 shell 的 PATH（实测：fnm / nvm）

DSH 在发行版里通过**登录 shell**（`bash -l`）执行命令：它读 `~/.profile`，不读 `~/.zshrc`。只在交互式终端里生效的工具链配置，在会话里就是"命令找不到"——这是本页最容易踩的坑。下面是 2026-12-15 在 Ubuntu（WSL 2）上从零实测的序列。

**版本管理器**：`~/.bashrc` 里的 `eval "$(fnm env)"` 在会话里也生效，只因为 Ubuntu 的 `~/.profile` 会 source `~/.bashrc`——换发行版不要假设这一点。nvm 用户把启动行放进 `~/.profile`：

```bash
export NVM_DIR="$HOME/.nvm"; [ -s "$NVM_DIR/nvm.sh" ] && \. "$NVM_DIR/nvm.sh"
```

**pnpm**：Node 25 起不再捆绑 `corepack`，`corepack enable pnpm` 在新版本上不可用；用 npm 直接装，然后确认它的 bin 目录在**登录 shell** 的 PATH 上：

```bash
npm install -g pnpm        # 实测 21 s
npm config get prefix      # 实测 ~/.npm-global；若其 bin 只在 ~/.zshrc / ~/.bashrc 里，会话里仍找不到 pnpm
echo 'export PATH="'"$HOME"'/.npm-global/bin:$PATH"' >> ~/.profile
```

验证必须在 DSH 会话里做，而不是在终端里：

```bash
command -v node pnpm       # 实测：fnm 的 multishell 路径 / ~/.npm-global/bin/pnpm
node -v && pnpm -v         # 实测 v26.14.0 / 11.7.0
```

两者都指向发行版内的路径后，再回到上面的 `pnpm install`。

冷缓存或安装新依赖时，`workspace-write` 会拦截对 `~/.npm` 或 pnpm store 等工作区外部目录的写入（`EROFS`）。请在 `wsl-shell` 与 `wsl-fs` 上配置相同的 `writableRoots`（如 `~/.npm`、`~/.cache`、`~/.local/share/pnpm`），见 [CONFIGURATION.zh.md](CONFIGURATION.zh.md#工具链缓存与额外可写目录)。

端口扫描（默认每 10 秒刷新一次）捕获到监听端口后，相应端口号会出现在 `DSH_WSL_PORTS` 中；在 Windows 浏览器通过 `http://localhost:<port>` 即可访问。

### Python

```bash
python3 -m venv .venv && . .venv/bin/activate
pip install -r requirements.txt
python -m pytest
```

使用发行版的解释器，而不是 Windows 的：会话的 `python3` 是
发行版 `PATH` 上的那个（包括 pyenv/conda shim）。

#### 用 uv 固定 Python 版本（实测，无 shim）

pyenv 的 shim 只在交互式 shell 里生效（见上面 Node 小节的 `~/.profile` 说明）。`uv` 不需要 shim：它装到 `~/.local/bin`（登录 shell 默认可见），自己管理解释器，会话里直接用项目内的 `.venv/bin/python`。2026-12-15 在 Ubuntu（WSL 2）实测：

```bash
curl -LsSf https://astral.sh/uv/install.sh | sh   # 48 s；装到 ~/.local/bin，无需改 ~/.profile
uv init --name demo --python 3.11                 # --python 决定 requires-python；省略它会钉到系统解释器（实测 >=3.14）
uv venv --python 3.11                             # 1 s；解释器首次下载另计
uv add requests                                   # 7 s
```

在 DSH 会话里**无需 activate**：

```bash
.venv/bin/python -c "import sys; print(sys.executable)"   # 实测：项目内 .venv/bin/python
uv run python -c "import sys; print(sys.executable)"      # 实测：同上
```

`uv` 的缓存在 `~/.cache/uv`、解释器在 `~/.local/share/uv/python`——冷缓存时要把这两个目录加进 `writableRoots`，否则 `workspace-write` 会以 `EROFS` 拒绝下载。

### Rust

```bash
cargo build --release
cargo test
```

target 会针对发行版的架构（x86_64 或 aarch64）原生编译；
不要复用 Windows 的 `target/` 目录。

### Go

```bash
go build ./...
go test ./...
```

模块缓存通常位于发行版用户的 `$GOPATH` 下；其实际位置和底层文件系统
取决于 Go 环境和挂载情况。

### Monorepo

把仓库根目录作为工作区打开后，各子包的构建命令均在同一发行版内执行，`pnpm -r`、`turbo`、`nx` 与 `make` 访问的是同一份 Linux 文件系统。若安装了 `inotifywait`，无深度上限目录的文件监视采用 `inotify`；其余情况回退为轮询。若需排查漏报变更，参见 [CONFIGURATION.zh.md](CONFIGURATION.zh.md) 中的文件监视边界说明。

## 兼容性

以下为如实记录的当前支持状态（而非远期承诺）：「已验证」表示本仓库已运行过真实机器测试，「目标支持」表示设计覆盖但尚未完成全链路验证。

| 层级 | 配置 | 状态 |
|---|---|---|
| 1 | Ubuntu / Debian，systemd，`x86_64` | 已验证。Debian harness 级探针已针对 `wslfs-debian` profile 通过（2026-10-26）。 |
| 2 | Fedora、openSUSE、Arch、Alpine；`aarch64` 原生 agent | 发行版矩阵见 [COMPATIBILITY.zh.md](COMPATIBILITY.zh.md)。CI 在 `qemu` 下运行了 `aarch64` 原生 agent 检查；物理机 `aarch64` WSL 不在支持范围内。 |
| 不支持 | WSL 1、Linux/macOS 宿主机、未启用 WSL 2 的 Windows | 不支持（插件基于宿主机 `wsl.exe` 工作）。 |

启用 `sessionSandbox: auto` 时，缺少 systemd/Linger 的发行版仍会自动回退为按命令粒度的 `bubblewrap` 沙箱，并在结果中声明更窄的沙箱作用域；设为 `true` 时则直接拒绝。沙箱取舍与实测数据见 [CONFIGURATION.zh.md](CONFIGURATION.zh.md#sandbox-and-preflight) 与 [PERFORMANCE.zh.md](PERFORMANCE.zh.md)。

## 演示

上述截图展示了目录选择器、终端、文件预览与沙箱探针的实际运行效果。目前暂未录制 GIF 动图，可参考 [README.zh.md](README.zh.md#常见问题) 及实测命令（`pnpm run probe:sandbox`、`pnpm run probe:gui-preview`）复现验证；其余演示计划由 [ROADMAP-1.0.md](https://github.com/Big-Dao/dsh-plugin-wsl-env/blob/main/docs/ROADMAP-1.0.md#wsl-302--discoverability-and-docs-entry) 持续跟踪。
