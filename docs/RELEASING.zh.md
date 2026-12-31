# 发布流程（中文摘要）

本文是 [RELEASING.md](RELEASING.md) 的中文摘要；完整步骤以英文版为准，修改先落
英文，再同步本摘要的对应行。

## 发布证据三道门禁

```text
Source gate: 每次 PR/main 运行
Candidate gate: 每个 tag 发布前（workflow_dispatch 可空跑，不发布）
Post-release gate: 每个 stable/next tag 在 registry 传播后
```

源码证据不能替代官方包证据：源码门禁通过并不说明已发布的 tarball 正确，候选门
禁与发布后门禁须各自产出官方包 smoke 证据。完整 Windows/WSL 探针覆盖仍以源码兼
容门禁为准。

候选门禁的关键事实：

- 候选 tarball 在 **Ubuntu** 上只打包一次（Windows 文件系统没有 exec 位，Windows
  打包会把随包 shell 脚本打成 0644）；同一个 `.tgz` 作为 `candidate-package` 产
  物上传，Windows smoke 与 publish 均使用这份字节，不重新打包。
- 官方 Harness 安装包从官方 CDN 的精确版本路径解析
  （`download.deepseek.com/dsh-desk/bin/win-x64/<channel>/deepseek-harness-<version>-win-x64.exe`，
  通道由 `DSH_OFFICIAL_HARNESS_CHANNEL` 指定；smoke 默认 `stable`，release 工作流在
  0.4 alpha 线发布期间固定为 `develop`）；
  CDN 不提供官方 checksum，smoke 记录下载文件的 sha256 作为证据而非比对。
  执行前还校验 Authenticode：签名状态必须为 `Valid`，签署者 CN 必须是
  `Hangzhou DeepSeek Artificial Intelligence Co., Ltd.`（可用
  `DSH_OFFICIAL_HARNESS_SIGNER` 覆盖）；下载与静默安装各设 600 秒上限。
- 源码门禁（`pnpm test`、覆盖率、浏览器与原生 agent）在独立的只读 `gates` 任务中与 Windows smoke 并行执行；发布作业仅执行 tarball 校验、npm 发布与 registry 回读，总预算 20 分钟（含最长 10 分钟的传播轮询）。
- smoke 使用 `dsh --version` 校验实际安装版本与目标版本一致；两个 Windows 任务在执行 smoke 前均先通过 `.github/actions/provision-wsl` 安装发行版与 WSL 前置依赖。
- smoke 以 tarball / registry 身份（包名、版本、sha512）标识验证包；`--dump-config` 证明 profile 组合正确挂载插件且无被跳过行；`test/probe/official-smoke-probe.mjs` 在官方 CLI 无头启动下测试经由插件的命令执行、文件操作与沙箱拒绝（覆及挂载插件的 WSL shell 执行器即 provider 级证据，session 运行时路径仍以源码门禁为准），任一失败即 FAIL。
- 发布 dist-tag 由 `scripts/check-release-tag.mjs --dist-tag` 判定：带预发布后缀的版本发往 `next`，其余发往 `latest`；非 `MAJOR.MINOR.PATCH[-pre]` 形式的 tag 将被拒绝。
- 发版前先读 `main` 上最近一次 CI 的结论（`gh run list --workflow=ci.yml --branch main --limit 3`，再用 `gh run view <id> --json jobs` 列出非 success 的 job）：本地门禁绿不代表宿主 CI 绿——0.37.1 与 0.38.0 都是在 `native packages` 与 Windows `unit` 持续红的情况下发出的。`main` 红着不是发版基线：先修 job，或在发版说明里像未运行的手动门禁一样登记例外。
- 打 tag 前做一次安全声明复核（五点清单见英文版 §3 "Security statement review"）：`enforcement` 在代码与文档中仍是 `partial`；隔离声明与最近一次 `probe:sandbox` 一致；`denyReads` 的残余旁路仍写在 LIMITATIONS；隔离相关配置键跨行同步；SECURITY 的支持版本行与本次发布一致。`lint:docs` R10 会拒绝无限定的「full isolation / 完全隔离」。
- 若本版调整了沙箱默认值、内外层 `bwrap`、策略卡或执行主机路由，按英文版 §3 "Pre-release persona and clean-profile check" 过一遍 6 类 WSL 开发者画像走查表，并在空 `cordis.patch.yml` 的干净 profile 下做一次冷启动冒烟（默认挂载 → 撞到边界 → 确认仅靠 UI / 文档配置可解锁 → 恢复默认）。

其余发版步骤（版本号判定、切分变更日志、完整本地验证、真机探针与发布后核验）见 [RELEASING.md](RELEASING.md)。变更日志每个版本段先中文后英文（`### 中文` → `### English`），Release notes 两语都带。
