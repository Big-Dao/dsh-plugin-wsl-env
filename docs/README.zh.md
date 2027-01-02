<div align="center">

<img src="../assets/icon.svg" alt="dsh-plugin-wsl-env" width="72" height="72" />

# dsh-plugin-wsl-env

**让 Windows 桌面版 [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness) 直接在 WSL 2 中原生工作** —— 命令、文件系统与 GUI 终端全部运行于发行版内部，桌面应用留在 Windows 侧；默认启用 `bubblewrap` 沙箱与凭据隔离，零后台服务、零开放端口。

[![CI](https://github.com/Big-Dao/dsh-plugin-wsl-env/actions/workflows/ci.yml/badge.svg)](https://github.com/Big-Dao/dsh-plugin-wsl-env/actions/workflows/ci.yml)
[![npm](https://img.shields.io/npm/v/dsh-plugin-wsl-env)](https://www.npmjs.com/package/dsh-plugin-wsl-env)
[![downloads](https://img.shields.io/npm/dm/dsh-plugin-wsl-env)](https://www.npmjs.com/package/dsh-plugin-wsl-env)
[![Listed on DSH Plugin Hub](https://dsh-plugin.org/badges/listed.svg)](https://dsh-plugin.org/zh/plugins/big-dao/dsh-plugin-wsl-env)
[![license](https://img.shields.io/npm/l/dsh-plugin-wsl-env)](../LICENSE)

[English](../README.md) · **中文**

[3 分钟安装](#安装) · [核心亮点](#为什么用这个插件) · [方案对比](#方案对比) · [沙箱与凭据防护](#沙箱) · [性能基准](PERFORMANCE.zh.md)

</div>

| 安装前：命令落入 CMD/PowerShell，文件经 9p 跨界共享 | 安装后：界面留在 Windows，命令、文件与沙箱留在发行版 ext4 |
|---|---|
| ![没有插件：桌面应用全部运行在 Windows——命令落在 CMD/PowerShell，文件经 9p 共享访问发行版](https://raw.githubusercontent.com/Big-Dao/dsh-plugin-wsl-env/main/docs/screenshots/without-plugin.zh.svg) | ![有插件：界面与模型调用留在 Windows，命令与文件进发行版，中间只有一条 stdio 管道](https://raw.githubusercontent.com/Big-Dao/dsh-plugin-wsl-env/main/docs/screenshots/with-plugin.zh.svg) |

**先看 22 秒**：真实录屏——打开 WSL 目录、让模型跑一条命令，再在**轨迹**里看原始 `bash` 工具调用（POSIX 命令，不是 PowerShell）和会话背后的发行版登录 shell： [中文 GIF](https://github.com/Big-Dao/dsh-plugin-wsl-env/blob/main/docs/screenshots/demo.zh.gif) · [英文 GIF](https://github.com/Big-Dao/dsh-plugin-wsl-env/blob/main/docs/screenshots/demo.gif)

---

- **原生 ext4 速度，摆脱 9p 延迟税**（[性能基准](PERFORMANCE.zh.md)）：内置静态 musl 原生 agent 直读写发行版 ext4 —— `stat` p95 **2.7 ms**、目录列举 **5.1 ms**、16 并发读取 **2.4–4.1 ms**、200 符号链接目录 **6.1 ms**；Git 快照单次调用从 **~232 ms 降至 ~1.6 ms**（单次快照节省 >1.4 s）。
- **发行版内内核级沙箱与凭据防护**：默认启用 `bubblewrap` + `systemd` 会话 scope（`sessionSandbox: auto`，不支持时自动回退单命令隔离；缺少 `bwrap` 直接失败关闭不降级）。支持 `denyReads`（隐藏 `~/.ssh`/`.env` 等敏感凭据）、`socketIsolation`、`interopVisibility` 与 `networkIsolation`（`--unshare-net`），且诚实声明 `enforcement: partial`。
- **侧边栏可视化策略面板，告别手写 YAML**：应用内直接切换 `Standard` / `Balanced` / `Strict` 安全档位，自动扫描并一键创建 `writableRoots` 工具链缓存目录（`~/.npm`、`~/.cargo`、`~/.cache` 等），可视化管理 `denyReads` 与一键盘查 / 安装 `bubblewrap`。
- **零后台服务、零开放端口、按会话自动分流**：仅通过一条 `wsl.exe` stdio 管道通信，不部署 `~/.vscode-server` 类守护进程、不占本地端口、不篡改 `app.asar`；同一窗口内 WSL 目录会话自动进入发行版，Windows 目录保持宿主机原生环境。

> **10 秒先验环境（无需克隆仓库、发行版无需 Node.js）**：在 Windows 终端运行 `npx -y dsh-plugin-wsl-env`，即可检查 WSL 2、`bubblewrap` 与 `systemd` 就绪状态。初次上手见 [3 分钟快速入门](QUICKSTART.zh.md)。

## 为什么用这个插件

在 Windows 上用桌面版 AI 编程助手开发 WSL 2 项目，往往会同时踩中三类错位：

1. **Shell 错位**：模型擅长 POSIX shell，Windows 侧的 CMD/PowerShell 引号、路径与工具链（`nvm`、`cargo`、`pyenv`、shell rc）全部失效；即便用 `wsl.exe` 逐条包装命令，也会频繁丢失工作目录与会话状态。
2. **I/O 错位**：通过 `\\wsl.localhost\...`（9p 共享）读写大量小文件延迟显著，且原生符号链接、执行权限位与 `.gitignore` 语义经过共享层后失真；在发行版内运行原生 `rg` 与原生 agent 可彻底消除跨界开销。
3. **安全错位**：Windows 的受限令牌沙箱无法作用于 WSL 进程（`wsl.exe` 报错 `Wsl/E_ACCESSDENIED`），让许多工具只能在「能操作 WSL」与「放弃沙箱」之间二选一；本插件直接把 `bubblewrap` 沙箱搬进发行版内部，并在默认缺失时 fail-closed 拒绝无约束执行。

| 可视化沙箱与工具链缓存策略 | 设置页一键诊断与环境健康度 |
|---|---|
| ![设置页沙箱与工具链缓存策略卡片：一键切换安全档位、配置 writableRoots 与 denyReads](https://raw.githubusercontent.com/Big-Dao/dsh-plugin-wsl-env/main/docs/screenshots/policy-card.png) | ![设置 → WSL 环境页面：发行版诊断状态与 39 项环境检查明细](https://raw.githubusercontent.com/Big-Dao/dsh-plugin-wsl-env/main/docs/screenshots/wsl-panel.png) |
| **目录选择器原生识别 WSL 发行版** | **在当前发行版目录打开 Linux 终端** |
| ![目录选择器直接列出 Windows 路径与已安装 WSL 发行版](https://raw.githubusercontent.com/Big-Dao/dsh-plugin-wsl-env/main/docs/screenshots/picker.png) | ![GUI 终端直接在发行版会话工作区中运行原生 Linux 工具链](https://raw.githubusercontent.com/Big-Dao/dsh-plugin-wsl-env/main/docs/screenshots/terminal.png) |
| **侧边栏直连 ext4 文件树与代码预览** | **`probe:sandbox` 实测沙箱越界拦截** |
| ![GUI 文件树与代码预览通过经路由的根文件系统直连发行版 ext4](https://raw.githubusercontent.com/Big-Dao/dsh-plugin-wsl-env/main/docs/screenshots/preview.png) | ![bubblewrap 沙箱实测全部校验项通过，内核拒绝工作区外越界写入](https://raw.githubusercontent.com/Big-Dao/dsh-plugin-wsl-env/main/docs/screenshots/sandbox.png) |

完整价值论证与权衡分析见 [VALUE.zh.md](VALUE.zh.md)。

## 安装

Windows 桌面端未内置 `dsh` 可执行程序，只需三步即可完成安装与验收（**无需克隆仓库，发行版内无需安装 Node.js**）：

1. **安装插件**：打开桌面端侧边栏 **Plugins → Add plugin**，输入 `dsh-plugin-wsl-env` 并启用。（本插件已同步收录于 DSH Plugin Hub、dsh-plugin-shop 与 DSH Market Pro 等社区市场；若启用了实验性的 **Custom plugin indexes**，也可在 **Discover** 添加自建索引源 `https://big-dao.github.io/dsh-plugin-wsl-env/index.json`，见 [market/README.zh.md](https://github.com/Big-Dao/dsh-plugin-wsl-env/blob/main/market/README.zh.md)。）
   若在有 `dsh` 命令行的主机上（`dsh web` profile），等价命令为：
   ```sh
   dsh plugin --profile web add dsh-plugin-wsl-env
   ```
2. **安装 `bubblewrap` 与推荐工具**（安装后在 **设置 → WSL 环境** 页面点击 **快速检查**，缺少时直接点 **安装 bubblewrap** 并二次确认，或运行 `npx dsh-wsl-doctor --fix --install --yes`，也可在 PowerShell 执行）：
   ```powershell
   wsl.exe -d <distro> -u root -- sh -c "apt-get update -qq && apt-get install -y --no-install-recommends bubblewrap ripgrep git"
   ```
   （将 `<distro>` 替换为目标发行版名称，例如 `Ubuntu`。）
3. **重启并验证**：重启桌面应用后打开 `\\wsl.localhost\<distro>\...` 目录（自动过滤 `docker-desktop` / `docker-desktop-data` 内部发行版）；在输入框运行 `/wsl-doctor` 查看就绪状态，或在 Windows 终端运行免克隆体检命令：
   ```powershell
   npx -y dsh-plugin-wsl-env
   ```

前置条件与可选增强能力：

| 前置条件 | 说明 |
|---|---|
| Windows 10/11 + WSL 2 + 至少 1 个发行版 | `wsl.exe -l -v` 应显示 `VERSION 2`；未安装可执行 `wsl.exe --install` |
| DSH `>= 0.4.1-alpha.2` | 插件预发布版 `0.48.0-alpha.4`（`@next`）面向 DSH `>= 0.4.1-alpha.2`（2027-01-02 核对）；当前 `@deepseek-ai/dsh` 的 `next`/`latest` 仍为 `0.4.0-rc.2`，请使用 `@deepseek-ai/dsh@alpha` 获取 `0.4.1-alpha.2`。仍在 DSH `0.4.0-rc.1–rc.2` 的用户请安装 `dsh-plugin-wsl-env@0.47.0` 或 `@dsh-0.4.0`（见下表） |
| 可选：systemd + Linger（保留后台 dev server） | 默认 `sessionSandbox: auto` 在缺少 systemd/Linger 时自动回退为单命令 `bubblewrap` 隔离；若需后台服务跨命令存活，请在 `/etc/wsl.conf` 设置 `[boot] systemd=true`，执行 `wsl --shutdown` 后运行一次 `loginctl enable-linger "$USER"` |
| 可选：`inotify-tools`（实时文件监听） | 非必须；未安装时自动回退轮询监听 |

### DSH 版本 ↔ 插件版本对照（2027-01-02）

| DSH 版本 | 插件版本 / npm dist-tag | 安装说明 |
|---|---|---|
| `>= 0.4.1-alpha.2` | `0.48.0-alpha.4`（`@next`） | 安装 `dsh-plugin-wsl-env@next`；需配合 `@deepseek-ai/dsh@alpha` 或对应桌面端构建 |
| `0.4.0-rc.1` – `0.4.0-rc.2` | `0.47.0`（`@latest` / `@dsh-0.4.0`） | 安装 `dsh-plugin-wsl-env@0.47.0` 或 `@dsh-0.4.0`（Discover 市场也会自动选择最高兼容版本） |

若已安装 `0.48.0-alpha.4`（或更早的 `0.48.0` 预发布版）需要降级到 `0.47.0`，请先卸载再显式指定版本号安装。

DSH `0.4.1` 仍处预发布期时，`0.48.0` 线只发布到 `@next`；`0.47.0` 继续留在 `@latest` / `@dsh-0.4.0` 服务 DSH `0.4.0-rc.1–rc.2`，待 DSH `0.4.1` 进入 rc/稳定版后再把正式 `0.48.0` 推上 `latest`。

说明：
- 插件绝不修改安装目录中的 `resources/app.asar`，并自动代理读取打包的内置 skill。
- **设置 → WSL 环境** 页面会展示已安装与运行中版本，通过宿主的插件管理器检查更新并提供一键升级；升级通常在重启应用后生效（若宿主报告已通过 HMR 热更新，刷新页面即可）。
- 卸载请在 Plugins 页面移除插件，之后可按需清理发行版内的 `~/.cache/dsh-wsl`。详细操作见 [QUICKSTART.zh.md](QUICKSTART.zh.md)。

用着顺手？点个 Star 能让更多在 Windows 上被 PowerShell 折腾的人找到它；遇到问题就运行 `npx -y dsh-plugin-wsl-env --bundle doctor.json` 导出诊断包再开 issue——这条引导也会出现在 doctor 的 READY 行里，全程不收集任何遥测。

**新建 WSL 工作区默认使用 Layer B。** 启用官方 Execution Host bundle 时，通过常规 **添加工作区** 流程添加 WSL 目录会创建 Layer B（`WSL 环境`）工作区；符合条件的旧 Layer A 工作区会在首次启动时一次性迁移。Layer A（`WSL 环境（旧版）`）继续承载既有 Layer A 会话，并作为操作员的紧急回退（`defaultMode: a`）；需要修复的会话模式在打开时自动修复（包括 pre-WSL `standard` 与不合法 A/B 模式）。一次性迁移只执行一次，跳过或失败的工作区需要手动重试，回滚后的工作区可在面板中再次迁移；普通 Windows 工作区不写入迁移日志。未启用官方 bundle 时面板会给出启用引导，回滚仍可用。详见 [Layer B 迁移](MIGRATION.zh.md#layer-b-迁移)。

## 使用

在桌面端打开任意 WSL 发行版目录作为工作区（例如 `\\wsl.localhost\ubuntu\home\you\project`）：

- **自动识别路由**：目录选择器、Shell 命令、文件读写与搜索自动绑定该发行版，Windows 本地目录会话仍保留在宿主机执行。
- **登录环境与路径统一**：命令在发行版登录 shell 中执行；模型看到的 `/home/you/x` 与桌面端里的 `\\wsl.localhost\ubuntu\home\you\x` 指向同一 ext4 文件。
- **Windows 映射盘预览**：若 Windows 已把某个盘符（例如 `Z:`）映射到该发行版的根目录，插件会自动发现它，并在 WSL 会话中提示模型用映射盘写出可点击的文件链接；历史回复里尚未改写的 WSL 链接也会在正文下方列出对应的 `Z:\…` 路径，点击即通过右侧文档预览打开。没有映射时保持原有 WSL 链接，不影响使用。
- **发行版内 GUI 终端**：点击 **New terminal** 直接在对应发行版与工作目录打开 Linux shell。
- **本地开发服务感知**：模型可通过环境变量（`DSH_WSL_PORTS`）读取发行版监听端口并返回本地调试地址（依托 WSL 2 localhost 转发）。
- **三档权限模型**：支持 `read-only`、`workspace-write`（默认）与 `danger-full-access`。`danger-full-access` 会跳过会话级沙箱；但在默认 Layer B 下，共享 WSL 守护进程（`environment-wsl-config`）仍默认运行在外层 `bwrap`（`workspace-write`）内，如需放开 `/dev/kvm` 或 `sudo`，可在 **设置 → WSL 环境** 的策略卡中调整外层沙箱档位。
- **会话模式标记与自动修复**：会话页头徽标、侧栏会话行、新建会话的工作区标记与当前会话 banner 显示模式及来源，**设置 → WSL 环境** 页面显示每个工作区的模式、迁移状态与会话类型计数。打开/解析会话时会按 cwd 自动修复不合法模式；判断依据是会话当前有效/记录的 preset（projection、`presetForSession`、header 或默认 preset），不只看 `standard` 旧会话。pre-WSL host 会话按 cwd 转到 A/B，不合法的 A/B 同样按 cwd 校正（A 在 Windows 本地或 B 占位、B 在 WSL UNC 或已批准路径等）。修复追加一次 `agent-preset/selected`，不重写 header（pre-WSL `standard` 保持 `standard`），会话 ID、标题与历史保留。已有合法 A/B 会话即使与工作区类型不匹配也不会被转换；A/B 不匹配会在会话头徽标与当前会话 banner 可见地显示，并在侧栏会话行的可访问标签/tooltip 中暴露。运行中 turn、目标缺失、自定义 preset 与 `repairLegacySessions: false` 时不自动改写；该开关也拒绝显式修复 POST。占位路径不带可识别后缀布局（`data\client-ui-exec-host\workspaces\<16-hex>\<name>`）的自定义 `remoteWorkspaceStore` 不在 B 占位识别契约内，详见 [LIMITATIONS.zh.md](LIMITATIONS.zh.md#layer-b-远程工作区)。
- **默认 B 与已批准路径**：新 WSL 工作区默认仍为 Layer B；`windowsWorkspaces` 与 `wslWindowsWorkspaces` 批准的路径保留既有的 host/A 会话，但其中的显式 B 会话属于不合法模式，会被按路径修复（`windowsWorkspaces` → 宿主 preset，`wslWindowsWorkspaces` → A）。许可、回退与完整判定见 [MIGRATION.zh.md](MIGRATION.zh.md#layer-b-迁移) 与 [CONFIGURATION.zh.md](CONFIGURATION.zh.md)。
- **诊断与可视化调优**：通过 **设置 → WSL 环境** 页面查看诊断详情与调整沙箱策略，详见 [DIAGNOSTICS.zh.md](DIAGNOSTICS.zh.md)。

## 需要这个插件吗？

如果您的工作流允许在发行版终端里直接使用 DSH CLI，直接安装 CLI 更为简单，无需本插件（命令见 [QUICKSTART.zh.md](QUICKSTART.zh.md)）。**只有需要保留 Windows 桌面客户端界面时**，才推荐安装本插件：

| 使用场景 | 推荐方案 |
|---|---|
| 仅需终端或浏览器 Web UI | 直接在发行版内安装运行 DSH CLI |
| 使用 Windows 桌面应用，同时要求命令与文件运行在 WSL 发行版内 | **安装本插件** |
| 需要在同一窗口内同时切换 Windows 与 WSL 目录会话 | **安装本插件** |

注意：`desktop` profile 名称由 Electron 桌面应用独占，npm CLI 拒绝直接管理其插件——请统一在应用内 **Plugins** 页面安装管理。详细决策分析见 [VALUE.zh.md](VALUE.zh.md)。

## 方案对比

与其他桌面端连接 WSL 的常见方案对比如下（[完整对照说明](VALUE.zh.md#3-和替代方案的价值对照)）：

| 对比维度 | 裸开 UNC 目录（无插件） | 桌面远程 / 常规桥接（VS Code 等） | `dsh-plugin-wsl-env` |
|---|---|---|---|
| **命令与工具链** | Windows 宿主机 | 发行版内执行 | 发行版登录 shell（原生 `PATH`/`nvm`/`cargo`） |
| **文件 I/O 与搜索** | 经 9p 共享，延迟高、丢 POSIX 语义 | 发行版内原生 | **原生静态 musl agent**（直读 ext4、`stat` 2.7 ms、Git 快照 1.6 ms） |
| **命令内核沙箱** | 无（Windows ACL 到不了 WSL） | 无 | **`bubblewrap` + systemd 会话 scope（fail-closed）** |
| **凭据路径隔离** | 无 | 无 | **支持 `denyReads`（隔离 `.ssh`/`.env`）+ `networkIsolation`** |
| **配置与体检体验** | 手动踩坑 | 手改配置 | **设置页可视化策略卡片 + `/wsl-doctor` 一键体检修复** |
| **发行版常驻服务 / 端口** | 无 | 部署完整服务端、监听端口 | **零服务、零端口**（单条 stdio 管道，仅保留独立 agent 缓存） |
| **卸载清理** | 无 | 手动删除服务端目录 | 移除插件，按需删除 `~/.cache/dsh-wsl` |

> 诚实对比：VS Code Remote-WSL 拥有多年打磨的编辑器重开与服务端生态，直装 CLI 在发行版内最为极简；本插件专注解决的是 **「保留 DSH Windows 桌面 GUI，同时为 WSL 会话提供高性能原生 I/O 与内核沙箱约束」**。

## 配置

推荐优先使用应用内 **设置 → WSL 环境** 页面中的**可视化策略编辑器**：无需手写 YAML，即可直接设置默认发行版、`sessionSandbox`、`agentBackend`、Layer B 守护进程外层沙箱档位（`environment-wsl-config.sandboxMode`）、一键切换安全档位（`Standard` / `Balanced` / `Strict`）、自动探测并一键创建 `writableRoots` 工具链缓存目录，以及勾选 `denyReads` 敏感路径；面板会自动将改动安全同步至 `preset-wsl`（`wsl-shell` / `wsl-fs`）、`subprocess-wsl`、`fs-routing`、`sandbox-wsl` 与 `environment-wsl-config`。

如需通过 CLI 或手工配置覆盖高级选项，设置位于 `$DSH_HOME/profiles/<name>/cordis.patch.yml`：
- `wsl-shell` 与 `wsl-fs` 嵌套在 `preset-wsl` 内，无法仅凭 `id` 局部覆盖，须整块替换（使用 `npx dsh-wsl-preset` 生成完整覆盖块，见 [CONFIGURATION.zh.md](CONFIGURATION.zh.md)）。
- 如需显式配置单发行版 `ctx.execHosts` 提供者（随包默认已挂载 `environment-wsl-config`），见 [CONFIGURATION.zh.md](CONFIGURATION.zh.md)。
- 如需把 WSL 作为官方 execution host（New Session 主机选择），可参考 [`examples/exec-host-wsl.cordis.patch.yml`](../examples/exec-host-wsl.cordis.patch.yml)。
- 全部配置键说明见 [CONFIGURATION.zh.md](CONFIGURATION.zh.md)，默认随包配置模板见 [`cordis.patch.yml`](../cordis.patch.yml)。

## 架构

```text
应用层（每进程共享，按路径坐标自动分流）
├─ directory-picker-wsl、workspace-files、subprocess-wsl
├─ fs-routing：根级文件系统分流（WSL UNC 进发行版，盘符留在宿主）
├─ sandbox-wsl：宿主平面 Git / worktree 的发行版内 bwrap 约束
├─ auto-preset：打开 WSL 目录时自动绑定 wsl preset
├─ session-modes：分类会话/工作区，并在打开时修复不合法模式
└─ environment-wsl / environment-wsl-config（可选，需 DSH ≥ 0.4.1-alpha.2）：注册受限 ctx.execHosts handle

wsl preset（每会话隔离）
├─ wsl-shell：登录 shell 命令执行
└─ wsl-fs：常驻 agent 文件工具（含版本守卫写与受限 bwrap 二次校验）
```

命令与文件操作默认通过发行版内常驻原生 agent（`systemd` user scope + `bubblewrap` profile）执行；WSL UNC 路径交由对应发行版服务，Windows 盘符路径由宿主机处理。完整架构设计、协议与故障排查见 [ARCHITECTURE.zh.md](ARCHITECTURE.zh.md)。

## 沙箱

| 模式 | 发行版内访问与写入范围 |
|---|---|
| `read-only` | 可读取发行版文件（可通过 `denyReads` 屏蔽指定目录或文件）；除新挂载 `/dev` 外全部只读 |
| `workspace-write` | 在 `read-only` 基础上允许写入当前工作区与显式授予的 `writableRoots` |
| `danger-full-access` | 关闭会话级沙箱隔离（需要人工审批提权）。Layer A 下完全无沙箱；默认 Layer B 下仍受 `environment-wsl-config` 外层 `bwrap` 约束，除非在策略卡或配置中放开 |

- **Fail-closed（失败关闭）**：缺少可用 `bubblewrap` 时，受限命令统一以 `SANDBOX_UNAVAILABLE` 拒绝，绝不静默降级为无沙箱运行；agent 中断返回 `FS_IO_ERROR`。
- **诚实的隔离边界（`enforcement: partial`）**：只要发行版仍允许 WSL 互操作调用 `/mnt/c` 下的 Windows 可执行文件，Linux 侧沙箱就无法管辖宿主进程，因此插件始终诚实声明 `enforcement: partial`。
- **进阶加固选项**：可在设置页策略卡片或配置中按需叠加开启 `denyReads`（凭据路径遮蔽）、`interopVisibility: masked` + `socketIsolation: strict`（阻断命令层通过 Windows 互操作或 user systemd socket 逃逸）以及 `networkIsolation: none`（为受限命令挂载 `--unshare-net`）。完整边界说明见 [ARCHITECTURE.zh.md](ARCHITECTURE.zh.md#沙箱)、[SECURITY.zh.md](../SECURITY.zh.md) 与 [CONFIGURATION.zh.md](CONFIGURATION.zh.md#hidden-paths-denyreads)。

## 常见问题

| 现象 | 处理方法 |
|---|---|
| 所有命令均报错 `SANDBOX_UNAVAILABLE` | 在 **设置 → WSL 环境** 页面点击一键 **安装 bubblewrap**，或在发行版内安装 `bubblewrap`；确认风险后亦可配置 `sandbox: false` |
| 首条命令即被拒绝并提示 scope/systemd | 运行 `pnpm run doctor` 检查；在发行版启用 systemd 与 Linger，或保留默认 `sessionSandbox: auto`（设为 `false` 可强制每次命令独立隔离） |
| 发行版内搜索（`glob`/`grep`）较慢或报 127 | 运行 `pnpm run bootstrap <distro>` 按输出安装 `ripgrep`（用户级 `~/.local/bin` 通常不在非交互命令 `PATH` 中） |
| `npm install` / `pnpm add` / `cargo` 报 `EROFS` | 沙箱默认仅授权工作区写入；在 **设置 → WSL 环境 → 策略配置** 中开启对应工具链的 `writableRoots`（如 `~/.npm`、`~/.cache`、`~/.local/share/pnpm`），或手动同步至 `wsl-shell` 与 `wsl-fs`，见 [CONFIGURATION.zh.md](CONFIGURATION.zh.md#工具链缓存与额外可写目录) |
| Plugins 页面安装后看似无刷新提示 | 以 profile 目录 `package.json` 的 `dsh.profile.bundles` 为准：列出 `dsh-plugin-wsl-env` 即已挂载成功 |
| 手动修改 `wsl-shell` / `wsl-fs` 补丁未生效 | 两者嵌套在 `preset-wsl` 内；运行 `pnpm run preset --check <patch>` 获取报错提示的完整块整行替换 |
| 修改源码并重新构建后未生效 | 运行 `pnpm run sync:windows` 更新 Windows 运行副本，然后重启桌面应用 |

更多错误码查询见 [ARCHITECTURE.zh.md](ARCHITECTURE.zh.md#错误码)，已声明的能力边界与限制见 [LIMITATIONS.zh.md](LIMITATIONS.zh.md)。

## 开发

```bash
pnpm install           # 安装开发、测试与运行时依赖（含 yaml 解析/编辑库）
pnpm run build         # 编译 src/ 到 lib/，并打包 client/ 到 client.js（产物提交进仓）
pnpm test              # 运行风格、链接、需求矩阵、文档一致性、语法、构建一致性、类型与单测门禁
pnpm run test:coverage # 运行单元测试并校验覆盖率阈值
pnpm run sync:windows  # 同步到桌面端加载的 Windows 运行时镜像
```

运行与构建环境要求 Node `^22.19.0 || >=24.0.0`；`src/` 为 TypeScript 源码、`client/` 为客户端模块，`lib/` 与根目录 `client.js` 为提交进仓的构建产物（切勿手改）。真机探针套件位于 `test/probe/`，需在 Windows + WSL 2 环境下运行。完整开发约定见 [CONTRIBUTING.zh.md](../CONTRIBUTING.zh.md)。

## 文档

| 文档 | 内容说明 |
|---|---|
| [QUICKSTART.zh.md](QUICKSTART.zh.md) | 3 分钟快速入门、常用配置示例与环境检查 |
| [PERFORMANCE.zh.md](PERFORMANCE.zh.md) | 原生 ext4 agent 对比 9p 共享的实测延迟与复现步骤 |
| [MIGRATION.zh.md](MIGRATION.zh.md) | 版本升级迁移规则与发布质量门禁 |
| [COMPATIBILITY.zh.md](COMPATIBILITY.zh.md) | 已验证的 Windows / WSL / 发行版兼容矩阵 |
| [API.zh.md](API.zh.md) | 包子路径导出接口一览 |
| [CONFIGURATION.zh.md](CONFIGURATION.zh.md) | 全量配置项、安全档位与覆盖方式 |
| [ARCHITECTURE.zh.md](ARCHITECTURE.zh.md) | 服务装配、路径路由、沙箱原理与错误码手册 |
| [LIMITATIONS.zh.md](LIMITATIONS.zh.md) | 行为边界与已知限制 |
| [ROADMAP.md](ROADMAP.md) | 原生 agent 技术路线与后续演进规划 |
| [ROADMAP-1.0.md](https://github.com/Big-Dao/dsh-plugin-wsl-env/blob/main/docs/ROADMAP-1.0.md) | 1.0 里程碑目标与生态推进计划 |
| [VALUE.zh.md](VALUE.zh.md) | 方案定位、收益论证与竞品权衡 |
| [CONTRIBUTING.zh.md](../CONTRIBUTING.zh.md) | 开发循环、质量门禁与真机探针指南 |
| [SECURITY.zh.md](../SECURITY.zh.md) | 安全策略、隔离边界声明与漏洞报告 |
| [SUPPORT.zh.md](../SUPPORT.zh.md) | 版本支持范围与问题反馈渠道 |
| [RELEASING.zh.md](RELEASING.zh.md) | 发版核对清单与发布流程 |

## 社区收录

本项目授权 [DSH Plugin](https://dsh-plugin.org/) 收录本仓库，并在该站展示插件信息。

## 许可

[MIT](../LICENSE) — 欢迎通过 [GitHub Issues](https://github.com/Big-Dao/dsh-plugin-wsl-env/issues) 提交使用反馈、兼容性报告或 Star 支持本项目。
