# dsh-plugin-wsl-env

[English](../README.md) · **中文**

[![CI](https://github.com/Big-Dao/dsh-plugin-wsl-env/actions/workflows/ci.yml/badge.svg)](https://github.com/Big-Dao/dsh-plugin-wsl-env/actions/workflows/ci.yml)
[![npm](https://img.shields.io/npm/v/dsh-plugin-wsl-env)](https://www.npmjs.com/package/dsh-plugin-wsl-env)
[![license](https://img.shields.io/npm/l/dsh-plugin-wsl-env)](../LICENSE)

本插件为 Windows 桌面版 [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness) 提供 WSL 2 原生执行环境：命令、文件系统与终端均直接运行于目标发行版内，桌面客户端留在 Windows 侧。无需在发行版内部署后台服务或开放网络端口，受限命令默认在 `bubblewrap` 沙箱中执行。

**实测亮点**（[性能基准](PERFORMANCE.zh.md)）：
- **零 9p 性能税**：常驻原生 agent 直接读写 ext4，`stat` p95 **2.7 ms**、目录列举 **5.1 ms**、16 并发读取 **2.4–4.1 ms**；Git 快照单次调用由 **~232 ms 降至 ~1.6 ms**（单次快照节省 >1.4 s）。
- **零常驻服务端、零开放端口**：仅通过 `wsl.exe` stdio 管道通信，发行版内无守护进程与端口冲突；支持 Desktop 安装包直接读取内置 skill（`app.asar`）。
- **开箱即用、默认沙箱**：`sessionSandbox: auto` 在支持 systemd 时复用会话 scope，缺失时自动安全回退为按命令 `bubblewrap` 隔离（fail-closed）。

![没有插件：桌面应用全部运行在 Windows——命令落在 CMD/PowerShell，文件经 9p 共享访问发行版](screenshots/without-plugin.zh.svg)

![有插件：界面与模型调用留在 Windows，命令与文件进发行版，中间只有一条 stdio 管道](screenshots/with-plugin.zh.svg)

![在目录选择器中直接浏览 WSL 发行版并打开 Linux 终端](screenshots/terminal.png)

**初次使用？** 3 分钟上手指南见 [QUICKSTART.zh.md](QUICKSTART.zh.md)。

## 为什么用这个插件

在不迁移项目目录、不部署发行版后台服务、不降低沙箱隔离的前提下，让 Windows 桌面应用直接在 WSL 2 环境中工作。

- **原生 POSIX 执行**：相比 CMD/PowerShell 或通过 `wsl.exe` 逐条包装命令（易丢失环境与状态），插件在持久的发行版会话中直接运行脚本。
- **完整登录环境**：命令运行于发行版登录 shell，`PATH`、`nvm`、`cargo`、`pyenv` 与 shell 配置文件均正常生效。
- **零常驻服务**：发行版内无守护进程、不监听端口，仅保留 `~/.cache/dsh-wsl/agent/` 缓存目录。
- **默认沙箱隔离**：受限命令默认经 `bubblewrap` 执行；缺少 `bwrap` 时直接拒绝执行，不降级为无沙箱模式。
- **按会话自动分流**：WSL 目录会话路由至对应发行版，Windows 目录会话留在宿主机，可在同一进程中共存。
- **GUI 深度集成**：目录选择器列出已安装发行版，终端在发行版内打开，模型可读取监听端口。

完整论证（Linux 环境优势、收益与代价权衡）见 [VALUE.zh.md](VALUE.zh.md)。

## 安装

Windows 桌面应用没有内置 `dsh` 可执行程序；只需三步即可在应用内完成安装与验证（**无需克隆本仓库**）：

1. **安装插件**：打开桌面端侧边栏 **Plugins** → **Add plugin**，输入 `dsh-plugin-wsl-env` 并启用。（若启用了实验性的 **Custom plugin indexes**，也可在 **Discover** 添加索引源 `https://big-dao.github.io/dsh-plugin-wsl-env/index.json`，见 [market/README.zh.md](https://github.com/Big-Dao/dsh-plugin-wsl-env/blob/main/market/README.zh.md)。）
2. **在发行版内安装 `bubblewrap` 与推荐工具**（安装插件后可在侧边栏 **WSL 环境** 面板点击 **快速检查**，缺少 `bubblewrap` 时通过二次确认的 **安装 bubblewrap** 按钮安装，或按面板提供的一键复制命令/`npx dsh-wsl-doctor --fix --install --yes` 执行；将 `<distro>` 替换为目标发行版，如 `Ubuntu`）：
   ```powershell
   wsl.exe -d <distro> -u root -- sh -c "apt-get update -qq && apt-get install -y --no-install-recommends bubblewrap ripgrep git"
   ```
3. **重启并验证**：重启桌面应用后打开 `\\wsl.localhost\<distro>\...` 目录（面板与自动选择会自动跳过 `docker-desktop` / `docker-desktop-data` 内部辅助发行版）；在会话输入框运行 `/wsl-doctor` 查看 `ready` / `blocked` 诊断结果，或在 Windows 终端直接运行免克隆诊断命令：
   ```powershell
   npx -y dsh-plugin-wsl-env
   ```

其余前置条件（发行版内无需安装 Node.js）：

| 前置条件 | 说明 |
|---|---|
| Windows 10/11 + WSL 2 + 至少 1 个发行版 | `wsl.exe -l -v` 应显示 `VERSION 2`；未安装时执行 `wsl.exe --install` |
| 可选：systemd + Linger（保留后台 dev server） | 默认 `sessionSandbox: auto` 下，缺省 systemd/Linger 时会自动回退为按命令 `bubblewrap` 隔离；若需后台进程跨命令存活，在 `/etc/wsl.conf` 设置 `[boot] systemd=true`，执行 `wsl --shutdown` 后运行一次 `loginctl enable-linger "$USER"` |
| 可选：`inotify-tools`（实时文件监听） | 非必须；缺省时自动使用轮询监听 |

说明：
- 插件不修改已安装的 `resources/app.asar`，并自动代理读取打包的内置 skill。
- 侧边栏 **WSL 环境** 面板可查看已安装与运行中版本，通过宿主的插件管理器检查更新，并在有新稳定版时提供一键升级（仍可随时通过 Plugins 页面重新安装）。升级在应用重启后生效；若宿主报告已通过 HMR 应用，刷新页面即可。
- 卸载请在 Plugins 页面操作，之后可按需删除发行版内的 `~/.cache/dsh-wsl`。详见 [QUICKSTART.zh.md](QUICKSTART.zh.md)。

## 使用

在桌面应用中打开发行版目录作为工作区，例如 `\\wsl.localhost\ubuntu\home\you\project`：

- 命令与文件操作自动路由至工作区所属发行版。
- 命令运行于发行版登录 shell；`/home/you/x` 与 `\\wsl.localhost\ubuntu\home\you\x` 指向同一文件。
- **New terminal** 在对应发行版及工作区目录下启动 shell。
- 模型可读取发行版监听端口并返回本地开发服务器地址（由 WSL 2 转发到 `localhost`）。
- 权限模式包括 `read-only`、`workspace-write`（默认）和 `danger-full-access`；仅 `danger-full-access` 关闭沙箱。
- 可通过侧边栏 **WSL 环境** 面板按发行版执行诊断，详见 [DIAGNOSTICS.zh.md](DIAGNOSTICS.zh.md)。

## 需要这个插件吗？

若工作流允许将 Harness 完整运行于发行版内，直接在发行版中安装 CLI 更简单，无需本插件（命令见 [QUICKSTART.zh.md](QUICKSTART.zh.md)）。仅当需要保留 Windows 桌面客户端时才需安装本插件：

| 场景 | 推荐方案 |
|---|---|
| 终端或浏览器界面即可满足 | 在发行版内直接使用 CLI |
| 使用 Windows 桌面应用，同时要求命令与文件运行于发行版 | 本插件 |
| 同一会话需同时访问 Windows 与 WSL 目录 | 本插件 |

注意：`desktop` profile 名称由 Electron 桌面应用独占，npm CLI 拒绝管理其插件；请始终使用应用内 Plugins 页面管理插件。完整对比见 [VALUE.zh.md](VALUE.zh.md)。

## 方案对比

| | 桌面远程方案（VS Code、ZCode 等） | 本插件 |
|---|---|---|
| 发行版内组件 | 后台服务目录 | 内容寻址的独立 agent 缓存文件 |
| 网络连接 | 需监听端口 | 无端口，通过 stdio 通信 |
| 命令沙箱 | 无 | `bubblewrap` |
| 卸载清理 | 删除后台服务目录 | 删除缓存目录 |

桌面远程生态更成熟，发行版内直装 CLI 更轻量；本插件专注于「保留 Windows 桌面应用，同时对 WSL 命令施加沙箱约束」这一场景。

## 配置

配置位于 `$DSH_HOME/profiles/<name>/cordis.patch.yml` 的对应服务行中。`wsl-shell` 与 `wsl-fs` 嵌套在 `preset-wsl` 内，无法按 `id` 单独覆盖，须整行替换 `preset-wsl`（可用 `npx dsh-wsl-preset` 生成完整覆盖块，详见 [CONFIGURATION.zh.md](CONFIGURATION.zh.md)）；如按需启用官方 `ctx.environments` 受限 WSL 传输，可参考最小示例 [`examples/environment-wsl.cordis.patch.yml`](../examples/environment-wsl.cordis.patch.yml)。完整配置项与示例见 [CONFIGURATION.zh.md](CONFIGURATION.zh.md)，默认随包配置见 [`cordis.patch.yml`](../cordis.patch.yml)。

## 架构

```text
应用层（每进程）
├─ directory-picker-wsl、workspace-files、subprocess-wsl
├─ fs-routing：根级文件系统按路径分流
└─ auto-preset：会话打开发行版目录时绑定 wsl preset

wsl preset（每会话）
├─ wsl-shell：命令执行
└─ wsl-fs：文件操作
```

命令执行与文件操作均通过发行版内常驻 agent（`systemd` user scope + `bubblewrap` profile）完成；WSL UNC 路径路由至对应发行版，Windows 盘符路径由宿主机处理。架构细节见 [ARCHITECTURE.zh.md](ARCHITECTURE.zh.md)。

## 沙箱

| 模式 | 权限范围 |
|---|---|
| `read-only` | 可读取发行版文件系统（可通过 `denyReads` 屏蔽指定敏感路径，见 CONFIGURATION.zh.md）；除新挂载的 `/dev` 外全部只读 |
| `workspace-write` | 在 `read-only` 基础上允许写入当前工作区与配置的 `writableRoots` |
| `danger-full-access` | 不启用沙箱 |

缺少 `bubblewrap` 时，受限命令返回 `SANDBOX_UNAVAILABLE` 并拒绝执行。由于发行版内进程仍可通过 `/mnt/c` 启动 Windows 程序，隔离级别声明为 `partial`。详见 [ARCHITECTURE.zh.md](ARCHITECTURE.zh.md#沙箱) 与 [SECURITY.zh.md](../SECURITY.zh.md)。

可选配置 `denyReads`（默认关闭）用于在受限会话的命令、文件工具（读/写）与搜索中屏蔽敏感路径。默认配置下命令侧仍可能经 Windows 互操作程序绕过，如需约束命令侧，须同时启用 `interopVisibility: masked` 与 `socketIsolation: strict`，详见 [CONFIGURATION.zh.md](CONFIGURATION.zh.md#hidden-paths-denyreads)。

## 常见问题

| 现象 | 处理方法 |
|---|---|
| 每条命令均报 `SANDBOX_UNAVAILABLE` | 在发行版内安装 `bubblewrap`，或配置 `sandbox: false` |
| 会话在首条命令前即被拒绝 | 运行 `pnpm run doctor` 检查环境；启用 systemd 与 Linger，或将 `wsl-shell`、`wsl-fs` 的 `sessionSandbox` 设为 `auto` 或 `false` |
| 发行版内 `glob`、`grep` 较慢或退出码为 127（缺少 `rg`） | 运行 `pnpm run bootstrap <distro>` 并按输出命令安装 `ripgrep`（`~/.local/bin` 下的用户级安装通常不在命令 `PATH` 中） |
| `npm install` / `pnpm add` 报 `EROFS` | 沙箱默认仅授权工作区写入；请在 `wsl-shell` 和 `wsl-fs` 中配置相同的 `writableRoots`（如 `~/.npm`、`~/.cache`、`~/.local/share/pnpm`），见 [CONFIGURATION.zh.md](CONFIGURATION.zh.md#工具链缓存与额外可写目录) |
| Plugins 页面安装完成后无反馈 | 以 profile 下的 `package.json` 与 `dsh.profile.bundles` 为准：列出插件即表示安装成功 |
| 针对 `wsl-shell` / `wsl-fs` 的 profile 补丁未生效 | 两者嵌套在 `preset-wsl` 内；运行 `pnpm run preset --check <patch>`，根据报错输出的完整块进行覆盖 |
| 修改源码并重新构建后未生效 | 运行 `pnpm run sync:windows` 同步到 Windows 运行副本，然后重启应用 |

更多错误码见 [ARCHITECTURE.zh.md](ARCHITECTURE.zh.md#错误码)，行为边界与已知限制见 [LIMITATIONS.zh.md](LIMITATIONS.zh.md)。

## 开发

```bash
pnpm install           # 安装开发依赖
pnpm run build         # 编译 src/ 到 lib/，并打包 client/ 到 client.js（产物均提交进仓）
pnpm test              # 风格、链接、需求引用、文档一致性、语法、构建一致性、类型与单元测试
pnpm run test:coverage # 运行单元测试并校验覆盖率阈值
pnpm run sync:windows  # 同步到应用加载的 Windows 运行副本
```

Node 要求 `^22.19.0 || >=24.0.0`；`src/` 为 TypeScript、`client/` 为客户端模块，`lib/` 与 `client.js` 为提交进仓的构建产物。真机探针仅在 Windows + WSL 环境下运行。详见 [CONTRIBUTING.zh.md](../CONTRIBUTING.zh.md) 与 `test/probe/`。

## 文档

| 文档 | 说明 |
|---|---|
| [QUICKSTART.zh.md](QUICKSTART.zh.md) | 快速入门、常见配置示例与兼容性 |
| [PERFORMANCE.zh.md](PERFORMANCE.zh.md) | ext4 agent 对比 9p 共享的实测延迟与复现方式 |
| [MIGRATION.zh.md](MIGRATION.zh.md) | 版本迁移规则与发布门禁 |
| [COMPATIBILITY.zh.md](COMPATIBILITY.zh.md) | 已验证的 Windows/WSL/发行版兼容矩阵与支持范围 |
| [API.zh.md](API.zh.md) | 子路径导出一览 |
| [CONFIGURATION.zh.md](CONFIGURATION.zh.md) | 全部配置项说明及覆盖方式 |
| [ARCHITECTURE.zh.md](ARCHITECTURE.zh.md) | 服务装配、路径路由、沙箱机制与错误码 |
| [LIMITATIONS.zh.md](LIMITATIONS.zh.md) | 行为边界与已知限制 |
| [ROADMAP.md](ROADMAP.md) | 原生 agent 技术路线与推迟项 |
| [ROADMAP-1.0.md](ROADMAP-1.0.md) | 1.0 目标与生态推进计划 |
| [VALUE.zh.md](VALUE.zh.md) | 设计定位与方案权衡 |
| [CONTRIBUTING.zh.md](../CONTRIBUTING.zh.md) | 开发流程、质量门禁与真机探针 |
| [SECURITY.zh.md](../SECURITY.zh.md) | 安全策略与私密漏洞报告 |
| [SUPPORT.zh.md](../SUPPORT.zh.md) | 支持范围与反馈渠道 |
| [RELEASING.md](RELEASING.md) | 发版检查清单 |

## 许可

MIT，见 [LICENSE](../LICENSE)。
