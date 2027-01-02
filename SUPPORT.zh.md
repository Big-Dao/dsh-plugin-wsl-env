# 支持政策

[English](SUPPORT.md)

## 支持范围

| 领域 | 支持范围 |
|---|---|
| 操作系统 | Windows 10 与 Windows 11 |
| Linux 侧 | WSL 2 及至少一个发行版；默认会话 runtime 要求 `systemd` 作为 PID 1 且用户管理器已启用 lingering（`loginctl enable-linger`）。若需使用按命令沙箱，请将 `wsl-shell` 与 `wsl-fs` 的 `sessionSandbox` 均设为 `false` |
| DSH 核心包 | `engines.dsh` 与 `peerDependencies` 均声明 `0.4.1-alpha.2` 下限；更高版本需经兼容性验证 |
| 插件版本 | 仅最新正式发布版 |
| Node.js | `^22.19.0 \|\| >=24.0.0`（对齐宿主最低要求） |

DSH 兼容性每周由 `.github/workflows/peer-canary.yml` 自动巡检：解析各依赖 peer 的 `next` 标签安装至临时环境并运行 `pnpm test` 与组合启动测试；若通过会在摘要输出具体版本差异，若失败则说明新版本线尚未验证。

`engines`刻意排除了 Node 20：该版本下限由 Harness 宿主决定，CI 测试矩阵覆盖 Node 22 与 24；权威声明以 `package.json` 的 `engines` 为准。

本插件依赖 Windows 侧的 `wsl.exe` 在发行版内提供执行环境，因此不支持 Linux 宿主机、macOS 宿主机或 WSL 1。

## 获取帮助

请在本仓库提交 GitHub Issue：

https://github.com/Big-Dao/dsh-plugin-wsl-env/issues/new/choose

模板提供 **feature request** 与 **setup report**（需附带 `doctor --json` 输出以直接定位环境前置问题）。安全问题请改用私有公告入口，详见 [SECURITY.zh.md](SECURITY.zh.md)。

**提问与环境报告走 [Discussions](https://github.com/Big-Dao/dsh-plugin-wsl-env/discussions/categories/q-a)**，缺陷走 Issue：前者适合「某个发行版下某工具链不可用」这类环境差异，后者留给有明确错误码、可稳定复现的问题。发环境报告时请附 `npx -y dsh-plugin-wsl-env --bundle doctor.json` 生成的诊断包（含检查结论与生效配置，不含文件内容与环境变量；`--redact` 可再脱敏用户名与路径），发法见置顶帖 [「开始这里」](https://github.com/Big-Dao/dsh-plugin-wsl-env/discussions/142)。

提交缺陷报告或咨询配置问题前，建议先检索已有 issue 并查阅说明文档：[LIMITATIONS.zh.md](docs/LIMITATIONS.zh.md) 记录了已知设计边界，[README.zh.md](docs/README.zh.md#常见问题) 中的「常见问题」表格覆盖了 `SANDBOX_UNAVAILABLE`、缺少 `rg` 等高频场景。

安全漏洞请遵照 [SECURITY.zh.md](SECURITY.zh.md) 私下报告，切勿在公开 issue 中披露利用细节。

## 不支持的范围

- macOS 与非 WSL 2 的 Linux 宿主机；
- 未启用 WSL 2 的 Windows 系统；
- 经过自定义修改的 DSH 构建或 harness 分支版本；
- 插件探测无法识别的发行版（例如 `wsl.exe -l -q` 为空、`$HOME` 为空或非绝对路径、`getent passwd` / `$SHELL` 未能返回绝对 shell 路径，检测逻辑见 `src/wsl.ts`）；
- 未安装 `bubblewrap` 的发行版（受限命令按 fail-closed 策略直接拒绝，不降级为无沙箱运行）；
- `@deepseek-ai/*` 上游核心包的缺陷（请反馈至对应上游仓库）；
- 第三方 npm 镜像同步延迟引发的问题（请切换回官方发布 registry 验证）。

## 兼容性预期

DSH 宿主下限为 `0.4.1-alpha.2`（`engines.dsh`；开发依赖固定于同一版本用于可复现验证），`peerDependencies` 下限与之对齐；Cordis 与 Schemastery 使用 caret 范围。兼容范围下限不自动等同于未来所有大版本均无需适配；若上游接口演进，本插件将发布对应更新版本。

本项目不维护旧版本长期支持（LTS）分支，所有修复仅合入最新版本。

## 分类处理与发布节奏

- **路线图**：公开规划见 [docs/ROADMAP-1.0.md](https://github.com/Big-Dao/dsh-plugin-wsl-env/blob/main/docs/ROADMAP-1.0.md)；对应子项由 #5–#22 追踪。
- **优先级响应目标**：`priority:P1` 报告尽力在 3 个工作日内首次响应；安全报告响应目标见 [SECURITY.zh.md](SECURITY.zh.md)。
- **发版节奏**：积累足够功能或重要修复时发布（通常每 2 至 4 周），发版流水线与门禁见 [docs/RELEASING.md](docs/RELEASING.md)，配置兼容性承诺见 [docs/MIGRATION.zh.md](docs/MIGRATION.zh.md)。
- **适合新手的任务**：`good first issue` 标签用于标记上下文自包含的改进，领取指引见 [Good first issue 与贡献者路径](CONTRIBUTING.zh.md#good-first-issue-与贡献者路径)。

## 一份好的 bug 报告包含什么

执行单条命令即可收集大部分环境现场：`pnpm run diagnose`（检出目录执行，或运行 `bash scripts/diagnose.sh`），输出含 Windows 版本、WSL 状态、发行版信息、内核、包管理族、必备工具版本及 `bwrap` 可用性。提交前请附带下表信息并做好隐私脱敏：

| 信息项 | 获取方式 |
|---|---|
| 环境诊断报告 | 运行 `pnpm run diagnose <distro>`（只读操作；公开提交前请脱敏用户名与路径） |
| 插件版本 | 执行 `npm ls dsh-plugin-wsl-env` 或标明源码 git tag |
| DSH 版本 | 当前使用的 Harness 桌面应用版本号 |
| 生效配置 | 目标 profile 的 `package.json` 与 `cordis.patch.yml` 相关配置行（桌面端无 `dsh` CLI） |
| 沙箱细节（可选） | 在发行版内部执行 `pnpm run probe:sandbox` 的输出（依赖 `bwrap` 与 `lib/bwrap.js`） |
| 预期与实际现象 | 简明说明预期结果与实际异常表现 |
| 最小复现步骤 | 列出精确命令或界面操作路径 |

公开提交前请隐去本机用户名与敏感绝对路径；配置只需粘贴相关插件层片段，无需提交整份配置文件。

## 响应时间

本插件为社区维护的开源项目，暂不提供商业 SLA 服务级别保障；安全漏洞按 [SECURITY.zh.md](SECURITY.zh.md) 中的目标时限优先处理。
