# 贡献指南

[English](CONTRIBUTING.md)

本文介绍开发循环、pull request 必须通过的检查，以及本仓库采用的约定。

## 前置条件

| 需求 | 说明 |
|---|---|
| Windows 10 或 11 | 插件仅支持 Windows 宿主环境 |
| 已安装至少一个发行版的 WSL2 | 可通过 `wsl.exe -l -v` 查看已安装的发行版 |
| 发行版内安装 `bubblewrap` | 可通过 `sudo apt install bubblewrap` 安装；缺少该工具时，沙箱将执行失败关闭（fail-closed） |
| Node 22.19+ 或 24 | 与 CI 运行版本一致；`engines` 要求 `^22.19.0 \|\| >=24.0.0`，即 Harness 宿主自身的最低版本要求 |

## 工具链

插件运行在 DSH 宿主进程内：DSH 相关服务由 `peerDependencies` 声明并交给宿主解析；第三方运行依赖在 `dependencies` 中显式声明（当前为 YAML 解析与编辑库 `yaml`、版本比较库 `semver`），由包管理器正常安装。仓库不再维持“零运行时依赖”约束。

但本地开发与运行测试检查仍需安装依赖。测试需要引入固定版本的 `@deepseek-ai/*` 包——例如组合测试会执行 Loader 的真实 patch 算法，启动测试会通过真实 Loader 加载插件行（line）——因此在全新检出仓库后、运行检查前须先执行 `pnpm install`。

随包分发的两个 `dsh-wsl-agent` 二进制由 Git LFS 管理：克隆前先执行一次 `git lfs install`（已有检出则执行 `git lfs pull`）；否则这些路径只是指针文件，所有依赖真实可执行文件的检查——原生 agent 相关测试、探针与 `npm pack`——拿到的都会是指针而非 agent。

版本固定策略按职责分层设计。`@deepseek-ai/*` 的 `devDependencies` 采用精确版本，以确保本地检查与 `docs/PEER-PARITY.md` 审计对应同一条可复现的版本线（`typescript`、`yaml`、`@types/*` 等开发工具链依赖使用版本范围并按需手动升级）。`peerDependencies` 声明最低兼容下限——`@deepseek-ai/dsh-*` 使用 `>=`，`@deepseek-ai/cordis` 与 `@deepseek-ai/schemastery` 使用 `^`——以便发布新版 Harness 的应用无需等待插件同步发版即可继续安装插件。最低下限仍是有意抬高而非随版本漂移：每次匹配 Harness 发版的提交会同步抬高下限，并重新运行对拍核验与完整检查链；每周定期运行的 peer-canary（`.github/workflows/peer-canary.yml`）会将 `next` dist-tag 解析到临时依赖树，在版本线超出下限时发出告警。它的配套检查是 `pnpm run check:upstream`：读取真实的 harness 源码树，核对类型不承诺的私有接缝；每个接缝及其探测器都登记在 `docs/UPSTREAM-SEAMS.md`，由 `lint:docs`（R9）保证登记表完整。采用度按设计没有遥测支撑：`pnpm run adoption:snapshot` 读取公开的 npm downloads API，向 `docs/superpowers/adoption.md` 追加一行带日期的记录——它统计的是 registry 拉取次数（含 CI 与镜像），有意义的只是趋势而非绝对值。需留意一项 semver 规范限制：下限范围无法跨主次补丁元组匹配未来的预发布线（例如未来版本线的首个 rc 不满足 `>=0.4.1-alpha.2`，规范要求预发布版本号必须与比较器具有相同的 `[major, minor, patch]`），因此在新的 rc 线诞生到下限抬高前会触发告警；同一版本线上的 rc 与所有正式版则不会告警。

插件继承 peer 基类并对齐 peer 协议，仅靠语义化版本范围无法保证对拍结论依然成立，因此每次抬高下限都必须重新验证兼容性。

本仓库的脚本统一通过 pnpm 执行，版本号由 `packageManager` 字段锁定并经 Corepack 解析，请以 `pnpm run <script>` 作为标准命令入口。

仓库使用 ESLint（typescript-eslint，`pnpm run lint:style` 通过 `scripts/lint-ts-rules.mjs` 检查 `src/`），未配置 Prettier；其余代码风格与包结构校验由 Node 原生能力实现：`test/style.mjs` 负责校验 `.editorconfig` 规则、验证 `files` 条目是否均有受控文件匹配，以及核对每个 `exports` 目标文件是否存在；`pnpm test` 中的语法检查则直接调用 Node 原生解析器。

整个依赖树中仅有三个包需要执行安装脚本（`@deepseek-ai/dsh-subprocess-local`、`koffi`、`node-pty` 的原生模块部分），它们均已列入 `pnpm-workspace.yaml` 的允许列表，其余依赖不涉及原生构建步骤。

## 类型检查

`lint:types` 在 `strict` 模式下执行 `tsc --noEmit`，并通过 `checkJs` 校验非生成的 JS/TS 文件（包括 `test/**`、`types/*.d.ts`、`scripts/doctor*.mjs`、`scripts/doctor/**/*.mjs` 与 `client/**`，含 `client/types.d.ts`）。类型定义直接复用 peer 包自带的 `.d.ts`，不重复声明。`types/dsh-services.d.ts` 引入了服务包提供的 `declare module '@deepseek-ai/cordis'` 模块增强，使 `ctx.fs`、`ctx.shell`、`ctx.sandboxPolicy` 等上下文服务获得完整类型；该文件本身不声明新类型，也不会随包发布。

`test/probe/` 下的探针脚本同样纳入检查范围。`src/` 下的 TypeScript 源码由构建脚本按 `strict` 与 `noEmitOnError` 直接编译检查，约束比校验编译产物更严格。检查先核验发布构建产物（避免与固定 peer 版本之间的协议漂移造成运行时故障），再校验测试与探针脚本。早期类型检查已实际暴露多类真实缺陷：例如向 argv 硬编码原始数字的测试、部分范围比实现更宽（`wslErrorCode`、`gitSpawnRewrite`）或比边界更窄的手写 JSDoc 契约，以及发行版路由文件服务中一个已声明却未实际生效的字节窗口上限（由于测试替身向边界传入了核心从不返回的 `"full"` enforcement 而被发现）。

三种做法让检查保持诚实：

- 子类自身的配置键声明为与其 `static Config` schema 对齐的类型，并通过一处显式类型转换读取——确保 schema 与类型若发生偏移可立即暴露。
- 测试替身按其所模拟接口的切片类型（duck-typed `@typedef`）标注，并在注入点通过附有注释的显式类型转换对齐目标契约类型——该注释用以说明替身对应的契约，而非用 `any` 掩盖类型不匹配。
- 仅当被抑制的错误确系真实的上游接口边界缺口、行内附带原因说明且已形成文档记录时，才允许使用 `@ts-expect-error`：需上游修复的缺口记录于 `docs/UPSTREAM-*.md` 跟踪文档（例如 `LocalBashExecutor.spawnSpec` 边界缺口）；需由本包做出协议决策的问题则记录在源码注释中。当前唯一例外是 `spawnSpec` 缺口，它是明确公开的问题记录，而非消音抑制手段。

## 构建

插件必须支持从裸检出目录直接加载：Harness 宿主不提供运行时转译层，Windows 运行时镜像是仓库文件的完整副本，而测试直接针对已发布产物 `lib/*.js` 与 `client.js` 执行，而非直接运行源码。服务端源码位于 `src/`，编译输出位于 `lib/`；Web 客户端源码位于 `client/`，打包产物为根目录 `client.js`；所有构建产物均提交进仓。执行 `pnpm run build`（`scripts/build.mjs`）会依次调用 `tsc -p tsconfig.build.json` 将 `src/*.ts` 编译为 `lib/` 下的 JavaScript 与类型声明（import 指向产物 `./x.js`，在 `nodenext` 模式下由 TypeScript 解析至对应源码），再用 `esbuild` 将 `client/index.js`（及其 `client/*.js` 子模块）打包为格式规范的 `client.js`，最后清理 `lib/` 下已无对应 `src/` 源码的残留声明。

确保源码与产物保持一致的规则如下：

- 切勿手工修改 `lib/` 下的生成文件或根目录 `client.js`——`src/` 模块文档与 `client.js` 文件头均标明了对应的源文件，一旦二者出现不一致，`lint:build` 就会失败。生成产物保持工具链的规范格式；审查代码时应查看 `src/` 与 `client/`。
- `lint:build`（`test/build-freshness.mjs`）首先校验文件集合是否闭合（每个 `lib/*.js` 均有对应的 `src/<name>.ts`、每个源文件均有 `.js` 与 `.d.ts` 两个产物、且根目录存在 `client.js`），随后调用同一构建脚本（`scripts/build.mjs --outDir <临时目录>`）重新编译服务端与客户端产物并与仓库中提交的文件逐字节比对。该检查只读不写：若发现产物过期，需执行 `pnpm run build` 并提交更新；它与 `test:syntax` 等其他静态门禁一并由 `scripts/run-static-checks.mjs` 并行执行。
- 编译后的 `lib/` 与 `client.js` 不直接参与 `checkJs` 校验：`tsconfig.json` 覆盖 `test/**`、`types/*.d.ts`、`scripts/doctor*.mjs`、`scripts/doctor/**/*.mjs` 与 `client/**`（含 `client/types.d.ts`），而 `src/` 由构建脚本在 `noEmitOnError` 模式下直接做类型检查，从而保证编译失败时不会覆盖已提交产物。
- 每个 JavaScript 导出条目均附带 `types` 条件（由 `lint:style` 强制校验），以确保下游能正确解析类型声明，避免维护第二套手写类型定义。
- 协议消息联合体及相关类型以单一位置为准：使用方直接引入产物类型（如 `@typedef {import("./agent-protocol.js").AgentMessage} AgentMessage`）而不重复声明；`lib/agent.js` 与脚本驱动的测试均采用此方式读取。

### 新增模块

1. 编写 `src/<name>.ts`；模块内 import 指向产物路径（`./x.js`），`nodenext` 解析策略会自动映射到对应 TypeScript 源码。将完整类型签名写入函数与导出接口，保留必要说明注释与全部导出名称（含类型导出，供使用方通过 `import("./paths.js").DistroPath` 等方式引用），并在文件头或文档末尾注明生成产物路径。
2. 执行 `pnpm run build` 后运行 `pnpm test`。仓库无需手工维护模块注册表或排除列表：构建脚本与 `lint:build` 均从 `src/` 自动推导文件集合。
3. 若模块在 Plugins 页面拥有独立条目，需新增 `locale/<name>/en.json` 与 `locale/<name>/zh.json`（各包含 `meta.title` 与 `meta.description`），并在 `package.json` 的 `exports` 中暴露 `./<name>/locale/en.json` 与 `./<name>/locale/zh.json`（页面优先读取模块本地化文件，缺失时回退至包的 `description`）。目前 bundle 自身使用 `locale/en.json` / `locale/zh.json`，`subprocess`、`picker`、`shell-env` 与 `auto-preset` 各有独立词条目录。另有 `locale/doctor/*.json` 用于独立诊断 CLI 的固定骨架本地化，由脚本直接从包根目录读取，不列入 `exports`。`files` 已包含 `locale/**/*.json`，且 `lint:style` 会在 `exports` 目标缺失时报错。

## 预设副本的同步（`preset-wsl`）

`cordis.patch.yml` 中的 `preset-wsl` 是宿主内置标准 preset（`packages/bundle/web-app/presets/standard.patch.yml`）的派生副本，负责将标准模式下的各服务行挂载到 WSL 发行版的 shell 与文件系统上。若宿主在标准 preset 中新增条目，WSL 会话在同步更新前就会缺少该条目；由于固定版本依赖树中不包含该 preset 文件，此前 `rc.2` 新增的 office 工具、内置 skill 根目录与 subagent 开关便曾漏同步整条版本线。

`pnpm run preset:sync`（`scripts/preset-sync.mjs`）将该副本锁定在可复现的基线版本上。`test/fixtures/standard.patch.dsh-<版本>.yml` 保存了当前 `devDependencies` 固定版本对应的上游文件快照；脚本使用附带的 `!!js` YAML 方言解析两份文件，对上游条目套用副本中注明的所有定制规则（本插件新增行与固定的 shell 工具选择），然后按顺序逐行比对所有配置及嵌套分组。`pnpm test` 也会执行同一校验。快照文件名中的版本号必须与 `devDependencies` 中 `@deepseek-ai/dsh-fs` 的精确版本一致，因此若仅升级固定版本而未更新快照文件，检查将会失败；在调整固定版本前，可通过 `--upstream <文件>` 指定 Harness 源码树中的任意 preset 文件以预览差异。`--write` 会从快照重新生成 `preset-wsl`（保留 realm 包装、插件自有行与说明注释），只有解析回读通过同一套 `parityDiffs` 校验时才写盘。

同步上游新版本的步骤如下：

1. 将快照替换为目标 tag 对应的 `standard.patch.yml`（可取自 Harness 源码树的 `git show <tag>:packages/bundle/web-app/presets/standard.patch.yml`，或直接提取自 `@deepseek-ai/dsh-web-app` 发布包）。
2. 执行 `pnpm run preset:sync -- --upstream <文件>` 预览上游变更差异；对固定快照执行 `pnpm run preset:sync` 查看当前差异。
3. 执行 `pnpm run preset:sync -- --write` 从快照重新生成 `preset-wsl`；脚本校验失败时会拒绝写盘。
4. 在同一提交中同步更新固定版本、快照文件与 `preset-wsl` 注释里的版本号。

## 开发循环

1. 在发行版内克隆仓库（多数开发工作在发行版内完成）。
2. 修改源码（`src/`、`client/`、`scripts/doctor/` 等）。
3. 改动 `src/` 或 `client/` 后运行 `pnpm run build` 重新生成 `lib/` 与 `client.js`。
4. 运行下文的质量门禁。
5. 同步 Windows 运行副本后再重启 DSH 应用（应用从 Windows 镜像加载代码，且运行中进程会缓存 ES 模块）：

### 运行时镜像

由于 pnpm 会将 `link:\\wsl.localhost\...` 重写为断裂的 `/wsl.localhost/...` 符号链接，DSH profile 无法直接从发行版检出目录加载插件。`default-workspace/dsh-plugin-wsl` 下的 Windows 副本作为运行时镜像，启动或重启应用前运行：

```bash
pnpm run sync:windows
```

镜像路径位于会话工作区之外，受限 shell 执行该命令会被 `workspace-write` 策略拒绝并触发权限升级提示；也可直接在普通发行版终端运行。

## pull request 前的检查

| 命令 | 覆盖范围 | 需要 Harness |
|---|---|---|
| `pnpm test` | 风格检查、相对链接、需求引用、文档一致性、语法检查、构建一致性、类型检查与单元测试 | 否 |
| `pnpm run lint:links` | README、CONTRIBUTING、AGENTS 与 `docs/**` 中的相对 Markdown 链接 | 否 |
| `pnpm run test:coverage` | 带覆盖率采集的单元测试及逐模块门槛校验：每个 `lib/*.js` 均须被覆盖或列入允许列表，逐模块最低要求为 85 行 / 70 分支 / 60 函数 | 否 |
| `pnpm run test:red-before` | "修复前为红"门禁：对 `fix:` 提交、以及同时改动 `src/` 源码与候选测试文件（`test/*.test.mjs` 或 `test/style.mjs`）的提交/区间（不看是否 `Release` 标题），在临时 worktree 检出父提交并覆盖 `test/` 路径，要求至少一个测试"父提交上红、本提交上绿"；两侧都红记为错误而非捕获。仅改测试或仅改 `src/` 未动候选测试的非 `fix:` 提交跳过。CI 在 PR 与 `main` 推送时以整个区间为一个单元执行 | 否；需要完整 git 历史（非浅克隆） |
| `pnpm run test:browser` | 无头 Chromium 下的 Web 客户端测试：布局、可见性、点击交互、badge 状态交接与面板列表 | 否；首次需运行 `pnpm exec playwright install chromium` |
| `pnpm run lint:style` | 代码风格与包结构 lint 规则 | 否 |
| `pnpm run lint:build` | 构建一致性校验：每个 `src/` 与 `client/` 源码均有对应产物，且已提交的 `lib/` 与 `client.js` 与现时构建结果逐字节一致 | 否 |
| `pnpm run lint:types` | 对 `test/**`、`types/*.d.ts`、`scripts/doctor*.mjs`、`scripts/doctor/**/*.mjs` 与 `client/**` 执行 TypeScript 检查（`tsc --noEmit`） | 否 |
| `node test/shipped-scripts.test.mjs` | 交付脚本的执行层测试：shell 脚本 `bash -n`、`open-wsl-vscode.ps1` 的 PowerShell 解析与参数拒绝、`diagnose.sh` 的只读报告与 `--fix` 拒绝、`bootstrap-import.sh` 的参数门与导入前拒绝；`bootstrap.sh --install` 在 `test/agent-container.mjs` 的容器矩阵里真实执行 | 是（含在 `test:unit`）；PowerShell 用例需 WSL interop，否则 SKIP |
| `pnpm run preset:sync` | `preset-wsl` 与固定版本对应的标准 preset 快照逐行比对；`--write` 从快照重新生成并校验通过后才写盘；`pnpm test` 已包含比对检查 | 否 |
| `pnpm run e2e:install` | 在临时 `DSH_HOME` 中测试打包 tarball 的安装、升级与卸载；“最新已发布版 → 当前版本”测试分支通过 overlay 探针启动 profile，验证三项服务接管均已实际挂载 | 是；Windows + WSL |
| `pnpm run doctor` | 检查环境前置条件、peer 依赖与缓存（脚本请使用 `--json`；`diagnose` 为只读别名） | 否；在发行版内运行 |
| `pnpm run probe` | 针对真实发行版的文件系统行为探针 | 是 |
| `pnpm run probe:sandbox` | 核验 `bubblewrap` 隔离范围与边界，包含各 `socketIsolation` 档位及 `strict` 模式的互操作传输遮蔽 | 否 |
| `pnpm run probe:cache-write` | 通过 per-command profile 与 session runtime 验证可写根授权 | 否；在发行版内运行 |
| `pnpm run probe:sandbox-shell` | 通过真实宿主启动验证受限执行器 | 是 |
| `pnpm run probe:interop-shell` | 对盘符位置及复制后可执行文件分别验证驻留式与一次性互操作（含遮蔽与不遮蔽 `/mnt` 两种配置） | 是 |
| `pnpm run probe:terminal` | 终端 provider 探针 | 是 |
| `pnpm run probe:substrate` | 通过真实 `wsl.exe` 传输通道验证 agent 文件系统 substrate | 否；在发行版内运行 |
| `pnpm run probe:watch` | 针对真实目录的发行版内文件监听探针 | 否；在发行版内运行 |
| `pnpm run probe:agent` | 驻留式 agent 与一次性回退路径的对照测试 | 否；在发行版内运行 |
| `pnpm run probe:exec` | agent 驱动的执行句柄测试：超时、信号终止与无效 `cwd` 失败处理 | 否；在发行版内运行 |
| `pnpm run probe:missing-wsl` | 验证无法启动的 `wslPath` 的错误报告行为 | 是 |
| `pnpm run probe:picker` | 验证目录选择器的根层级展示、越权拒绝与条目上限 | 是 |
| `pnpm run probe:gui-preview` | 测量路由后端的 `stat`、目录列表与 1 MiB 页读取延迟（p50/p95 预算） | 否；在发行版内运行 |
| `pnpm run probe:file-reference` | `@` 文件引用遍历对比：9p 跨界遍历与发行版内部 ext4 遍历 | 否；在发行版内运行 |
| `pnpm run probe:fs-routing` | 根平面文件系统路由探针：发行版坐标、宿主平面与跨发行版隔离边界 | 是 |
| `pnpm run probe:mode` | 验证跨文件系统共享时能够保留的 POSIX 权限位属性 | 否；Windows Node |
| `pnpm run probe:sandbox-off` | 验证两个 provider 各自关闭沙箱选项的行为 | 是 |
| `pnpm run probe:session-sandbox` | ADR 0001 原语探针：systemd 用户管理器、transient scope 生命周期、`/tmp` 共享与 `--unshare-pid` 行为 | 否；须在真实 WSL 终端（非 DSH 内）运行 |
| `pnpm run probe:electron-doctor` | 以面板拉起 doctor 的方式——Desktop 的 Electron（`ELECTRON_RUN_AS_NODE=1`）与 npm 安装态布局——对真实发行版运行 `doctor --quick`，要求与纯 Node 运行同一布局的检查集合一致、无 `error`；找不到 Electron 时 SKIP（闭应用套件视为失败） | 是；已安装 DeepSeek Harness Desktop |
| `pnpm run probe:peripheral-routes` | 真机只读探针：plugin-update 版本路由、policy detect、open-in-app 拒绝分支与 `@` 文件引用遍历；无 launch token 时路由步骤 SKIP（宿主 auth 契约）并 exit 0，在 cloud gate 中与 web-ui-smoke 共用带 token 的启动 URL | 是；DSH Web GUI 可达时 |

以上脚本均在 `package.json` 中定义。`pnpm test` 先运行 `test:static`（由 `scripts/run-static-checks.mjs` 直接以 `node` 有界并发执行 `lint:style`、`lint:links`、`lint:requirements`、`lint:docs`、`test:syntax`、`lint:build`、`lint:types`，全部跑完后统一报告所有失败项，不再遇第一个错误即停；`lint:style` 内部两步仍按序执行，`DSH_STATIC_CONCURRENCY` 可调整并发数，默认 4），再运行 `test:unit`。`test:syntax` 内部的逐模块 `node --check` 也改为有界并发池执行。`prepublishOnly` 钩子会在发布前再次运行 `pnpm test`，确保任何检查失败均可在上传前阻断发布。

CI 用独立的 `static` 任务在 `ubuntu-latest` 上运行一次静态链（`lint:style`、`lint:links`、`lint:requirements`、`lint:docs`、`test:syntax`、`lint:build`、`lint:types`），单测矩阵（Node 22 与 Node 24 × `ubuntu-latest` 与 `windows-latest`）只运行 `test:unit` 并用 `scripts/test-shard.mjs` 按实测权重的最长作业优先（LPT）装箱把测试文件均分为两个并行任务（独立 VM 执行、显式文件列表，避免 `--test-shard` 哈希装箱把慢文件堆到同一片）；`static` 与各单测分片并行起跑、不互相阻塞启动。此外 CI 在 Node 24 上跑 `pnpm run test:coverage`，并在单个 Ubuntu runner 上缓存并安装 Chromium 后运行 `pnpm run test:browser`。本地与 `prepublishOnly` 仍执行完整的 `pnpm test`（= `test:static` + `test:unit`）。保留 Windows runner 是因为插件面向 Windows 宿主运行；覆盖率门禁依赖 Node 22.8+，因此仅在单个版本上运行。

`.github/workflows/cloud-wsl-gate.yml` 配置了托管版 DeepSeek Harness 桌面端与 WSL 集成门禁。当向 `main` 推送或发起 PR（且改动触及插件源码、组合配置、探针或该工作流本身）或手动触发 `workflow_dispatch` 时，该工作流会在 `windows-latest` 上优先从官方 CDN（`download.deepseek.com`）下载与 `HARNESS_VERSION` 对应的官方预编译 Windows 安装包（预发布版优先 `develop` 频道、正式版优先 `stable` 频道），记录 sha256 并校验官方签名（Authenticode）与 `dsh --version` 版本一致后静默安装；若下载、验签或安装任一步失败（或手动 `workflow_dispatch` 指定 `force_source_build=true`），则回退为按固定 upstream tag 从源码构建未签名的 Windows 桌面端（仅回退源码编译路径使用按 tag 与工作流配置的缓存，官方二进制路径不读写该缓存）；对于 WSL 发行版，门禁优先从 `actions/cache` 还原已配好软件包、`/etc/wsl.conf` 与 linger 的根文件系统 tar 并直接导入，还原或导入校验失败时才运行 `.github/actions/provision-wsl` 完整安装（`apt` 软件包与 `bwrap` 配置）并导出 tar 供后续缓存，第二个 `Ubuntu-24.04` 探针发行版复用同一份基线 tar 直接导入（不再重复 `wsl --export`）；WSL 探针运行时的 `pnpm` store 与 Playwright Chromium 也已开启缓存。随后门禁使用桌面应用自带 CLI 创建 `wsl` profile、安装当前检出目录的本地插件并校验组合配置；启动桌面应用的配置化 Web 服务并等待 HTTP 就绪；验证发行版内的 `bwrap` 工作区隔离；准备 `wslfs` probe profile 并在应用退出后执行 `test/probe/run-all-when-closed.sh --include-fs`。只有当全部探针报告 `PASS` 且无任何 `SKIP` 或 `NOT RUN` 时，托管门禁才算通过。

当前闭合探针套件包含以下 20 项：`run.sh`、`terminal.sh`、`mode.sh`、`missing-wsl.sh`、`sandbox.sh`、`cache-write.sh`、`sandbox-shell.sh`、`interop-shell.sh`、`sandbox-off.sh`、`picker.sh`、`two-distro.sh`、`fs-routing.sh`、`agent.sh`、`agent-restart.sh`、`watch.sh`、`substrate.sh`、`skills.sh`、`exec.sh`、`native-session.sh` 与 `auto-preset.sh`。套件全面验证桌面端启动、profile 组合装配、应用退出后的完整闭合行为、Linux/Windows 文件路由、resident/native agent、bwrap 隔离边界、Terminal、Picker、多发行版共存、文件监听失效、`sessionSandbox` runtime 与自动 preset。无论执行成功与否，工作流均会上传组合后的 profile、桌面端日志、完整探针日志与结果文件以及汇总报告。

真机闭合套件提供两个常用运行入口：`pnpm run probe:all-closed` 会在发行版内启动脱离终端的后台 worker，自动关闭常规 DeepSeek Harness 进程并运行闭合探针套件（`SUITE` 默认 21 项，`--include-fs` 加 `run.sh` 共 22 项；若检测到残留的 `--profile wslfs` 探针实例，worker 将拒绝关闭并中止执行）。套件默认以 `DSH_WSL_ENV_PROBE_JOBS=3` 分车道有界并行（设为 `1` 恢复旧版全串行顺序执行）：启动共享 `wslfs` profile 的 Harness 探针与 `mode.sh`（写入 `run.sh` 探测根下的 `~/.dsh-fsprobe/mode`）在单一串行通道依次执行；经审计无 Harness 启动、无全局 `pkill` 且临时路径互不重叠的发行版侧探针进入并发池（按耗时降序起跑）并与串行通道重叠执行；内部含 `pkill -f wsl-agent` 的 `agent-restart.sh` 作为独占收尾在两条通道全部汇合后单独运行。各探针输出先写独立临时文件，由主进程作为唯一写入者整块汇总，日志与结果格式不变，末尾额外打印耗时前 8 的探针（`slowest probes (wall time):`）。启动器自身留驻前台：实时流式输出 worker 日志、等待执行完成并以其裁决状态码退出（`0` 为全部通过、`1` 为存在失败、`2` 为执行不完整），便于终端精确感知测试结束时机；后台 worker 通过 `setsid` 脱离会话，即使关闭终端也不会中断运行，且日志与结果文件仍会按规范写入最终裁决。维护者也可使用 `test/probe/run-all-when-closed.sh --include-fs --wait-only` 保持显式手动退出等待流程。包入口的完整日志与结果写入 `test/probe/.scratch`，只有套件全部条目 `PASS`（22/22，或不含 `run.sh` 时的 21/21）且无 `SKIP`/`NOT RUN` 时方可视为完全通过。`sync-to-windows.sh` 在 `rsync -rc` 成功（退出码 0）时直接信任其校验和同步结果、不再对 `/mnt/c` 镜像做第二次全树逐字节 `diff -rq`（`DOCS_RUNTIME` 与 `RUNTIME_DEPS` 仍独立校验；`DSH_SYNC_FULL_DIFF=1` 可强制全量 `diff`），同时修复了此前未检查 `rsync` 退出码的问题——`rsync` 非零退出现在直接判同步失败，不再被后续比对静默掩盖。托管 Cloud WSL Gate 调用同一套 suite runner，并强制要求完整日志、结果文件与报告全部上传至构建产物，缺项或不完整均判定失败。静态契约测试仅能捕获工作流与文件布局漂移，不能替代套件实际执行通过的结论。互操作 shell 矩阵测试依赖 `wslfs` profile、systemd 及启用 lingering 的用户管理器；当 Windows 互操作或临时目录标记无法验证时，该项将报告失败。

**Runner 标签。** Windows 单元测试矩阵运行在 GitHub 托管的 `windows-latest`；托管 Cloud WSL Gate 由工作流自行装配 WSL 环境。若未来接入自托管 Windows + WSL runner，请使用如 `self-hosted-wsl` 等无歧义标签，切勿复用托管的 `windows-latest` 标签，并同步更新所有 matrix、`runs-on` 及 fork-gate 引用。

`.github/workflows/ci.yml` 中的 `probes` 任务是另一条独立的手动真机入口，仅响应 `workflow_dispatch`，可在具备 Windows + WSL 能力的自托管 runner 上执行；当环境缺少前置条件时会输出明确状态，不等同于托管套件通过，也不能替代上述 Cloud WSL Gate 的构建产物留存与 `FULL PASS` 要求。

## 新增测试

请依据验证对象选择对应的测试层次：

| 层次 | 位置 | 适用范围 |
|---|---|---|
| 单元测试 | `test/*.test.mjs` | 纯逻辑与契约校验：路径转换、列表过滤、shell 参数构建、终端辅助函数等 |
| 探针 | `test/probe/` | 依赖真实发行版、真实 profile 或 `bubblewrap` 环境的集成行为 |

单元测试由 `node --test` 驱动。`package.json` 中的 `test:unit` 与 `test:coverage` 显式列出各自测试文件；仅依赖本仓库的单元测试应同时纳入两个脚本列表，并保持列表同步、无重复条目。

两个脚本均通过 `scripts/test-watchdog.mjs` 运行，由看门狗将单次总耗时限制在 300 秒以内（可通过 `DSH_TEST_WATCHDOG_MS` 覆盖）。由于 `node --test` 本身不设单文件超时截止时间，若某个独立脚本型测试在未完成的顶层 `await` 后残留活动句柄，整次测试就会一直挂起直至超时被外部终止；到达截止时间时，包装脚本会中断执行并借助 Node 的 `Interrupted while running` 输出定位尚未完成的文件。脚本同时向驱动进程传入 `--test-timeout=240000`：在 Node 24 下，该超时仅约束经 `test()` 注册的用例，模块求值阶段的挂起由看门狗兜底；在 Node 22 下，该超时覆盖独立脚本文件的整个顶层求值阶段，因此必须高于单个最慢测试文件的实际耗时（例如 doctor 套件每次运行需在多组平台参数下启动数十个模拟进程，并完整等待带抖动退避的真实重试延迟）。

`test:coverage` 额外通过 `scripts/coverage-gate.mjs` 校验覆盖率门槛。Node 的覆盖率统计遵循按需加载原则——未被测试引入的模块不会产生任何记录，从而可能导致全局均值虚高——因此门槛脚本要求每个 `lib/*.js` 都必须实测覆盖率，或已在 `test/coverage-allowlist.json` 中登记并说明为何无法在单测套件中加载；所有被测量模块均须满足 85 行 / 70 分支 / 60 函数的最低要求。未配对测试的新增模块或对应文件已删除的旧允许列表条目都会导致校验失败。补充单元测试是首选方案；允许列表仅用于显式标记需由真机探针覆盖的模块，避免其悄然脱离分母统计。

引入固定版本 `@deepseek-ai/*` 包的测试同样纳入上述列表，无需额外条件保护——CI 在执行 `pnpm test` 前会依据锁定文件运行 `pnpm install --frozen-lockfile`。例如 `test/provider.test.mjs` 覆盖装配后的服务行，`test/composition.test.mjs` 直接执行 Loader 的真实 patch 算法。

**被替换的服务，必须有真实上游消费者驱动的测试。** 字节对账（`test/preset-sync.test.mjs` 对预设行、PEER-PARITY 对 fsio 导出）只证明形状一致，不证明能用：2026-12-08 之前 `preset-wsl` 里的 `skill-filesystem` 行与上游逐字节相同，但会话中所有用户级与项目级技能根都被静默跳过——上游把 `listDir` 返回的 Linux `displayPath` 用宿主 win32 `path.join` 拼接后再 `resolve`，插件拒绝了这种无盘符形式。因此每个被本插件替换的服务，至少要有一个测试以真实上游包为驱动（范例：`test/skill-filesystem.test.mjs` 用真实 `@deepseek-ai/dsh-skill-filesystem` provider 经插件 fs 做发现），并在 `docs/upstream/promotion-map.md` 附录 D 登记 `displayPath` 往返契约的消费者。

若存在不依赖 peer 包的接口边界，应优先直接测试该无依赖模块。例如 `test/sandbox.test.mjs` 直接面向 `lib/sandbox-core.js` 运行，并通过测试替身模拟 peer 的 `SandboxUnavailableError` 契约，从而使 `lib/sandbox.js` 仅保留一行 peer 绑定胶水代码；该绑定行改由真实启动插件的 Harness 探针覆盖（经 `lib/index.js` 到达 `WslSandbox`），而非由仅读取 `lib/bwrap.js` 参数构造器的 `probe:sandbox` 覆盖。无法在所有环境运行的测试必须显式跳过——输出一行 `SKIP` 并以状态码 `0` 退出。当兼容性障碍仅源于测试替身的形态时，应优先改为跨平台可移植实现：例如 sandbox 与 doctor 两套测试通过 `.mjs` 接缝传入 Node 脚本替身来驱动被测逻辑（doctor 使用 `--wsl <脚本.mjs>` / `--cmd <脚本.mjs>`），原因在于 Windows 解析真实 `System32` 二进制文件的优先级高于 `PATH`，shebang（`#!`）脚本无法对其形成有效遮蔽。

脚本型测试套件中的单条检查项通过 `test/skip.mjs` 延迟跳过：当检查函数确认当前环境不具备运行条件时，调用 `skip("<原因>")`（函数将抛出异常并中止后续步骤），由共享的 `runCheck` 打印带原因的 `SKIP` 行，并在汇总行（`summaryLine` / `skipNote`）中输出 `(N skipped: <原因>)`。切勿使用提前 `return` 代替跳过——测试运行器在函数正常返回后会打印 `PASS`，导致从未执行的用例在日志中误报通过（Windows CI 上针对宿主真实取消路径的唯一单测曾长期因此失真）。每次跳过都必须附带明确原因；若某次跳过导致一项行为在所有环境中均失去单测覆盖，应先评估能否将检查改写为跨平台可执行（例如将依赖 `inotify` 的目录监听测试改为面向文件目标的测试）。

### 浏览器 E2E

`test/browser/e2e.test.mjs` 结合 React 打包测试客户端 `client.js`，并在无头 Chromium 中挂载真实的界面 slot 组件，专门覆盖 Node 单测无法验证的渲染与交互行为：实际计算布局、元素可见性、真实点击事件以及跨两个已挂载组件的状态交接时序（例如从提示横幅 banner 到顶部标题栏 badge 的“收起”交互切换）。该套件不启动桌面端壳程序，测试失败直接反映插件 Web 客户端打包产物的问题而非宿主问题。

首次运行前请先执行 `pnpm exec playwright install chromium`，随后执行 `pnpm run test:browser`。CI 的 `browser` 任务会在 `ubuntu-latest` 上运行同一套件；由于 `pnpm test` 不包含浏览器测试，未安装浏览器的本地环境仍可正常完成全部常规检查。

探针本身为 shell 脚本，并配合同目录下的小型测试插件文件（`*-probe.mjs` 与 `*-probe.yml`）运行。其中 Harness 探针包括 `run.sh`、`terminal.sh`、`sandbox-shell.sh`、`interop-shell.sh`、`picker.sh`、`fs-routing.sh`、`missing-wsl.sh` 与 `sandbox-off.sh`，共用临时隔离 profile（初始化配置见 `test/probe/run.sh` 文件头）。纯发行版探针（`substrate.sh`、`watch.sh`、`agent.sh`、`exec.sh`、`cache-write.sh`）无需启动 Harness，可直接从发行版终端通过 `wsl.exe` 互操作通道驱动驻留 agent（`cache-write.sh` 还会自行创建 `sessionSandbox` scope 与 per-command profile 以验证可写根授权）。`sandbox.sh` 与 `mode.sh` 则既不依赖 Harness 启动，也无需加载任何 profile。

编写探针时须确保输出幂等：若干探针会在执行开始前主动清理自身的临时文件，避免历史运行的残留状态干扰当次结果。

## 已验证的内容

执行 `pnpm install` 拉取固定依赖树后，运行 `pnpm test` 即可验证全部单元测试套件：静态引入 peer 包的测试会通过真实 Loader 及其类型声明实际运行服务逻辑，`test:syntax` 会对每一个随包分发的模块执行 `node --check`。在纯 Linux 环境中运行的测试无法覆盖完整的 Windows + WSL2 运行拓扑（真实 `wsl.exe`、真实发行版与真实 Harness 启动流程），这正是真机探针所要弥补的测试边界——归档记录 `docs/archive/` §15.4 曾记载由此导致的五轮误诊。

`test/probe/sandbox.sh` 不依赖 Harness，直接复用 `lib/sandbox.js` 构造的参数列表，验证 `bubblewrap` 实际隔离与未隔离的系统资源边界，并将 Windows 互操作逃逸记为 `INFO`（Linux 沙箱无法管辖宿主 Windows 进程）。其余 Harness 探针会启动绑定目标发行版的临时隔离 profile：

- 文件系统探针验证路径白名单与写入拒绝行为：向策略根目录之外写入以及在 `read-only` 模式下写入均返回 `FS_SANDBOX_DENIED`，而按规范升级至 `danger-full-access` 模式后写入可正常落盘；
- shell 探针通过 `ctx.shell` 依次驱动三种沙箱模式，并核验工具层返回的拒绝分类码；
- 终端探针验证发行版分配、初始工作目录以及经由 `WSLENV` 转发的 `DSH_*` 环境变量。

上述临时隔离 profile 的构建逻辑位于 `test/probe/run.sh` 文件头，供所有 Harness 探针共享使用。

在 Windows 11 + WSL2（Ubuntu 26.04）上已验证以下内容：

- 各服务的接线、UNC 路径处理和选择器行为；
- 插件在真实 profile 中端到端挂载；
- 仅 WSL 的无头 profile 中一次真实的模型回合：`write → chmod → read → edit → execute`，可执行位在编辑后保留；
- 在一次性 Web 启动和日常 GUI profile 中的终端 provider；
- 沙箱的四种方式：在发行版内测量参数、文件系统写入检查、shell 路径（`enforcement: partial`，拒绝分类正确），以及日常 GUI profile——在那里，agent 自身会话在会话工作区之外的写入会在发行版内被拒绝，随后更宽权限的请求成功。

当前的单元测试和覆盖率测试列表在 `package.json` 中；探针断言和前置条件在各脚本中。验证结果描述的是已测试的环境，不能替代重新运行适用的检查。

## Good first issue 与贡献者路径

仓库通过 `good first issue` 标签标记上下文自包含的改进项，常见任务包括：

- 在 README 与 QUICKSTART 的中英文文档中补充一条常见配置示例或故障排查条目（由 `lint:links` 校验链接完整性）；
- 在 `test/probe/` 中新增符合 `*-report.txt` 规范的探针报告夹具；
- 完善 issue 模板措辞、文档交叉引用，或在 [ARCHITECTURE.zh.md](docs/ARCHITECTURE.zh.md#错误码) / [ARCHITECTURE.md](docs/ARCHITECTURE.md#error-codes) 补齐遗漏的错误码说明。

认领前请先在对应 issue 下留言说明。提交 PR 前确保本地通过 `pnpm test`（若修改运行时或构建产物还须通过 `pnpm run test:coverage`），保持单一逻辑变更并在 commit 正文说明检验结果。真机探针依赖 Windows + WSL 环境；单元测试、文档与打包校验无需真机。

## 提交与 pull request 约定

- 使用祈使句英文标题（如 `Fix the npm readme`），不使用 `Fixed` / `Fixes` 等过去式或第三人称单数，也不添加 conventional-commit 前缀（不写 `feat:`、`chore:`）。唯一的例外是 bug 修复：使用 `fix:` 或 `fix(scope):` 前缀，因为它会触发"修复前为红"门禁——该提交必须至少附带一个在父提交上失败、在本提交上通过的测试，否则 CI 失败。修复与测试分属两个提交时，以整个 PR 为一个单元判定。门禁无法裁决**仅改测试代码**的修复（它会把 `test/` 下的改动整体覆盖到父提交，连修复一起带过去）；这类提交不用 `fix:` 前缀，并在正文说明由哪条 CI 腿裁决。此外，只要提交或 PR 区间**同时改动了 `src/` 与候选测试文件**，即使标题写成 `Release ...` 也会被当作修复判定（防止把修复混进发版提交绕过门禁）；只改 `src/` 而未动候选测试的重构不会被要求补红测试。
- 正文重点说明修改原因、设计权衡与检验方法（具体改了哪些文件从 diff 可直接查看）。
- 涉及运行行为或配置变更时，须同步在 `CHANGELOG.md` 的 `## [Unreleased]` 节添加条目（纯文档与注释改动无需添加）：先写在 `### 中文` 块对应的 `#### 新增 / 变更 / 修复` 小节，再在 `### English` 块的 `#### Added / Changed / Fixed` 镜像一条；`lint:docs` 的 R12 会拒绝两侧不一致的版本段。
- 每次提交保持单一逻辑主题。
- 提交 PR 时说明已运行的检查范围，并在涉及运行时变更时附带探针测试摘要。
- 社区核心文档保持中英文双语成对（覆盖 README、QUICKSTART、CONFIGURATION、LIMITATIONS、DIAGNOSTICS、COMPATIBILITY、PERFORMANCE、MIGRATION、API、ARCHITECTURE、CONTRIBUTING、SECURITY、SUPPORT、CODE_OF_CONDUCT、VALUE），修改先落中文再对齐英文，并保持标题结构一一对应。

## 报告缺陷与安全问题

功能缺陷或改进建议请提交 GitHub Issue：

https://github.com/Big-Dao/dsh-plugin-wsl-env/issues

安全漏洞请勿提交公开 issue，请遵照 [SECURITY.zh.md](SECURITY.zh.md) 通过私密渠道上报。
