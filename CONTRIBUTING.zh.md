# 贡献指南

[English](CONTRIBUTING.md)

本文介绍开发循环、pull request 必须通过的检查，以及本仓库采用的约定。

## 前置条件

| 需求 | 说明 |
|---|---|
| Windows 10 或 11 | 插件仅支持 Windows |
| 带至少一个发行版的 WSL2 | `wsl.exe -l -v` 列出已安装的发行版 |
| 发行版内有 `bubblewrap` | `sudo apt install bubblewrap`。缺少它时沙箱会失败关闭。 |
| Node 22.19+ 或 24 | CI 运行的版本。`engines` 要求 `^22.19.0 \|\| >=24.0.0`，即 harness 宿主自身的最低要求。 |

## 工具链

运行时包刻意不包含任何 `dependencies` 字段：它被加载进 DSH 进程，所需的一切都以 peer 包形式提供。从检出目录运行插件无需安装步骤。

开发过程和运行各项检查则确实需要依赖。测试会 import 固定版本的 `@deepseek-ai/*` 包——组合测试运行 loader 的真实 patch 算法，启动测试通过真实的 Loader 启动一行——因此全新检出在检查通过前需要执行一次 `pnpm install`。

这些固定版本是刻意为之，并按角色区分。`@deepseek-ai/*` 的 `devDependencies` 保持精确版本，使检查和 `docs/PEER-PARITY.md` 审计指向同一条可复现的版本线（工具链依赖——typescript、js-yaml、`@types/*`——使用版本范围并手动升级）。`peerDependencies` 是下限——`@deepseek-ai/dsh-*` 包用 `>=`，`@deepseek-ai/cordis` 和 `@deepseek-ai/schemastery` 用 caret——这样发布较新 harness 的应用无需等待插件发版就能继续安装插件。下限仍是有意抬高的，而不是随版本漂移：它在匹配某次 harness 发版的提交中上移，同时重新运行对拍比较和检查链；每周的 peer-canary（`.github/workflows/peer-canary.yml`）会把 `next` dist-tag 解析到临时树中，当版本线越过下限时发出告警。有一个 semver 限制值得了解：下限范围无法指定未来的预发布版本线——`0.2.2-rc.1` 不满足 `>=0.2.1-rc.3`，因为规范只允许预发布版本与自身 `[major, minor, patch]` 元组上的比较器匹配——因此全新的 rc 线在下限抬高前会告警；同一版本线上的 rc 和所有稳定版本从不会告警。

插件继承 peer 类并镜像 peer 协议，因此版本范围并不能说明对拍声明是否成立：每次抬高下限都会重新验证这些声明。

本仓库的脚本由 pnpm 运行，版本通过 `packageManager` 字段锁定（由 corepack 解析）。请把 `pnpm run <script>` 视为参考工具链。

不要新增运行时依赖——理由见上。风格工具也因同样的理由不引入：这里没有 ESLint，也没有 Prettier。通常需要它们完成的检查改用 Node 内建能力实现。`test/style.mjs` 验证 `.editorconfig` 声明的规则，并检查每个 `files` 条目仍匹配受版本控制的内容、每个 `exports` 目标仍然存在。`pnpm test` 中的语法检查使用 Node 自身的解析器。

恰好有三个依赖会运行安装脚本（`@deepseek-ai/dsh-subprocess-local`、`koffi`、`node-pty`——原生部分）；它们被列入 `pnpm-workspace.yaml` 的允许列表，其余依赖不构建任何内容。

## 类型检查

`lint:types` 在 `strict` 下运行 `tsc --noEmit`，用 `checkJs` 检查非生成的内容——`test/**`、`types/*.d.ts`、`scripts/doctor*.mjs` 与 `client/**`（含 `client/types.d.ts`）——类型来自 peer 包自带的 `.d.ts`：不会有任何类型被重复定义。`types/dsh-services.d.ts` 引入服务包随附的 `declare module '@deepseek-ai/cordis'` 增强，因此 `ctx.fs`、`ctx.shell`、`ctx.sandboxPolicy` 等都有类型；该文件自身不声明任何内容，也不会随包发布。

`test/probe/` 下的探针脚本也在检查范围内。`src/` 下的源码由构建程序本身检查（`strict`、`noEmitOnError`），这比检查它们生成的 JavaScript 严格得多。先检查已发布的产物，因为与固定 peer 的协议漂移会在那里造成实际损害；随后检查测试和探针，它们暴露的错误都是真实的——一个把原始数字固定进 argv 的测试，若干手写的 JSDoc 契约比代码更宽（`wslErrorCode`、`gitSpawnRewrite`）或比其接缝更窄，以及发行版路由文件服务中一个被接受但从未执行的字节窗口上限，发现它是因为某个 fake 向隔离接缝传入了 `"full"` enforcement，而核心自身从不报告该值。

三种做法让检查保持诚实：

- 子类自己的 config 键声明为一个镜像其 `static Config` schema 的类型，并通过一次显式转换读取——这样 schema 与类型只可能以可见的方式发生偏移。
- 测试替身按其模拟的接缝切片（一个 duck `@typedef`）标注类型，并在注入点通过一次有注释的转换到达接缝声明的类型——该转换说明替身代表哪份契约，而不是用 `any` 压掉不匹配。
- 只有在被抑制的错误确实指向真实的上游接缝缺口、行内带有原因，并且该缺口已写成文档时，才允许使用 `@ts-expect-error`——当修复需要上游处理时，写在 `docs/UPSTREAM-*.md` 跟踪文档中（`LocalBashExecutor.spawnSpec` 接缝就有一份）；当诚实修复需要本包做出协议决策时，写在源码注释本身。当前例外是 `spawnSpec` 接缝；它是一项已公开的发现，而不是消音器。

## 构建

插件必须能从裸检出目录加载：harness 没有转译层，Windows 运行时镜像是整棵树的副本，测试运行的是 `lib/*.js` 与 `client.js`——已发布的产物——而不是源码。服务端源码位于 `src/`、构建出的 JavaScript 与声明位于 `lib/`，web 客户端源码位于 `client/`、打包产物为根目录 `client.js`，所有产物保持提交进仓。`pnpm run build`（`scripts/build.mjs`）执行一遍 `tsc -p tsconfig.build.json` 把每个 `src/*.ts` 生成为 `lib/` 下的 JavaScript 与声明（import 指向产物 `./x.js`，`nodenext` 通过 TypeScript 源码解析），随后用 `esbuild` 把 `client/index.js`（及其 `client/*.js` 子模块）打包为规范化的 `client.js`，最后清理 `lib/` 下没有 `src/` 源码归属的声明。

让这一点保持诚实的规则：

- 绝不要编辑 `lib/` 下的生成文件或根目录 `client.js`——`src/` 模块文档或 `client.js` 文件头会指明应编辑的源码，两者一旦偏移，`lint:build` 就会失败。生成产物保持工具链的规范格式；审查模块时分别看 `src/` 和 `client/`。
- `lint:build`（`test/build-freshness.mjs`）强制文件集合闭合——每个 `lib/*.js` 都有对应的 `src/<name>.ts`、每个源码都有两个产物，且根目录包含 `client.js`——然后用同一个构建脚本（`scripts/build.mjs --outDir <临时目录>`）把同一份程序与客户端构建到临时目录，与提交的产物逐字节比较。检查从不写入 `lib/` 或 `client.js`：这是一次检查，不是重建；偏移的补救办法是 `pnpm run build` 加一次提交。它位于 `test:syntax` 之后的检查链中。
- 生成的 `lib/` 与 `client.js` 不直接参与 `checkJs` 检查；`tsconfig.json` 覆盖 `test/**`、`types/*.d.ts`、`scripts/doctor*.mjs` 与 `client/**`（含 `client/types.d.ts`），而 `src/` 由构建程序以 `noEmitOnError` 做类型检查，因此损坏的构建永远不会覆盖产物。
- 每个 JavaScript 导出都带有 `types` 条件（由 `lint:style` 强制），因此下游能解析这些声明；不存在第二套手写类型表面。
- 协议消息联合体及相关类型现在是唯一的定义处：使用方直接 import 它们（`@typedef {import("./agent-protocol.js").AgentMessage} AgentMessage`），而不是重新声明；`lib/agent.js` 和脚本驱动的测试就是这样读取它们。

### 新增模块

1. 编写 `src/<name>.ts`；import 指向产物（`./x.js`），`nodenext` 会通过 TypeScript 源码解析它。把所有类型移入签名，保留说明文字，并保留每一个导出的名称——包括类型，因为使用方会 import 它们（`import("./paths.js").DistroPath`）。在模块文档末尾写上说明，指明生成的产物。
2. 运行 `pnpm run build`，再运行 `pnpm test`。无需维护排除列表，也没有注册步骤：构建和 `lint:build` 从 `src/` 推导一切，`lib/` 是生成输出——绝不要手工编辑。
3. 如果模块在 Plugins 页面拥有自己的一行，把它的显示元数据添加为 `locale/<name>/en.json` 和 `locale/<name>/zh.json`——各含一对 `meta.title` / `meta.description`——并通过 `exports` 暴露两者（`./<name>/locale/en.json`、`./<name>/locale/zh.json`），该页面会先读取它们，再回退到包的 `description`。bundle 自己的那一对是 `locale/en.json` / `locale/zh.json`，`subprocess`、`picker`、`shell-env` 和 `auto-preset` 各自带有自己的那一对。有一组运行时 catalog 不是 `exports` 条目：`locale/doctor/*.json` 为独立 CLI 的固定骨架提供本地化，由脚本自身从包根目录读取。`files` 已随包发布 `locale/**/*.json`，而 `lint:style` 会让不存在的 `exports` 目标失败。

## 预设副本的同步（`preset-wsl`）

`cordis.patch.yml` 的 `preset-wsl` 是应用自带标准 preset
（`packages/bundle/web-app/presets/standard.patch.yml`）的派生副本：标准模式
的各行挂到发行版的 shell 和文件系统上。应用给自己的 preset 加一行，WSL
会话就缺一行，直到副本重新生成；而 pinned 依赖树里并没有这份 preset 可供
比对，rc.2 新增的 office 工具、内置 skill 根和 subagent 开关因此漏了整条
版本线。

`pnpm run preset:sync`（`scripts/preset-sync.mjs`）把副本钉在一条可复现的
版本线上。`test/fixtures/standard.patch.dsh-<版本>.yml` 是 dev pin 所指
版本的那份上游文件；脚本用 include 自带的 `!!js` 方言解析两份文件，让上游
各行经过副本注明的那几处改动（本插件自己的行、固定的 shell 工具选择），
再逐行、按顺序比对，嵌套组一并比对。`pnpm test` 运行的是同一份检查。快照
的文件名必须等于 `devDependencies` 里 `@deepseek-ai/dsh-fs` 的精确版本，
所以只抬高 pin、不换快照会让检查失败；`--upstream <文件>` 可以指定 harness
源码树里的任意一份 preset，在 pin 移动之前预览差异。

跟随新版本线的步骤：

1. 用新 tag 的 `standard.patch.yml` 替换快照：harness 源码树里是
   `git show <tag>:packages/bundle/web-app/presets/standard.patch.yml`；发布包
   `@deepseek-ai/dsh-web-app` 的 tarball 里带着同一份文件。
2. 运行 `pnpm run preset:sync`，看上游改了什么。
3. 按 `preset-wsl` 行上方的注释重新生成该行。
4. 在同一提交里抬高 pin。

## 开发循环

1. 在发行版内克隆仓库。多数贡献者在那里开发。
2. 修改代码。
3. 运行下面的检查。
4. 如果改动了 `lib/` 下的任何内容，先运行 `pnpm run sync:windows`，再重启 DSH 应用。应用加载 Windows 镜像（见下文），因此不同步就重启只会重新加载旧代码；运行中的进程还会缓存 ES 模块。

### 运行时镜像

DSH profile 只能链接 Windows 路径。pnpm 会把 `link:\\wsl.localhost\...` 重写成损坏的 `/wsl.localhost/...` 符号链接，因此 harness 无法从发行版检出目录加载插件。

`default-workspace/dsh-plugin-wsl` 下的 Windows 副本是运行时镜像。启动应用前先同步它：

```bash
pnpm run sync:windows
```

镜像目标位于会话工作区之外。在受限 shell 中运行同步的 agent 会被 `workspace-write` 策略拒绝，必须为这一条命令批准更宽的权限。如果不想看到该提示，请从普通发行版终端运行同步。

## pull request 前的检查

| 命令 | 覆盖范围 | 需要 harness |
|---|---|---|
| `pnpm test` | 风格检查、相对链接、需求引用、文档一致性、语法检查、构建一致性、类型检查和单元测试 | 否 |
| `pnpm run lint:links` | README、CONTRIBUTING、AGENTS 和 `docs/**` 中的相对 Markdown 链接 | 否 |
| `pnpm run test:coverage` | 带覆盖率的单元测试，然后逐模块检查：每个 `lib/*.js` 都被测量或列入允许列表，逐模块下限 85/70/60 | 否 |
| `pnpm run test:browser` | 在无头 Chromium 中渲染的 web 客户端：布局、可见性、点击、badge 效果时序、面板列表 | 否；需先执行一次 `pnpm exec playwright install chromium` |
| `pnpm run lint:style` | 风格与 lint 规则 | 否 |
| `pnpm run lint:build` | 构建新鲜度检查：每个 `src/` 与 `client/` 源码都有产物，且提交的 `lib/` 与 `client.js` 字节匹配真实构建 | 否 |
| `pnpm run lint:types` | 对 `test/**`、`types/*.d.ts`、`scripts/doctor*.mjs` 与 `client/**` 的 TypeScript 检查（`tsc --noEmit`） | 否 |
| `pnpm run preset:sync` | `preset-wsl` 与 pinned 版本的标准 preset 快照逐行比对；`pnpm test` 内含同一检查 | 否 |
| `pnpm run e2e:install` | 在临时 `DSH_HOME` 中安装/升级/卸载打包 tarball；“最新已发布版 → 当前版本”leg 会用 overlay 探针启动 profile，断言三个接管实际挂载 | 是；Windows + WSL |
| `pnpm run doctor` | 环境前置项、peer 和缓存（脚本使用 `--json`；`diagnose` 是只读别名） | 否；在发行版内 |
| `pnpm run probe` | 针对真实发行版的文件系统行为 | 是 |
| `pnpm run probe:sandbox` | bubblewrap 隔离了什么、没有隔离什么，含 socket 隔离档位与 strict 的 interop 传输遮蔽 | 否 |
| `pnpm run probe:cache-write` | 通过 per-command profile 与 session runtime 验证可写根授权 | 否；在发行版内 |
| `pnpm run probe:sandbox-shell` | 通过真实启动验证受限执行器 | 是 |
| `pnpm run probe:interop-shell` | 对盘符可执行文件和复制出的可执行文件进行驻留式与一次性互操作，含/不含 `/mnt` 掩码 | 是 |
| `pnpm run probe:terminal` | 终端 provider | 是 |
| `pnpm run probe:substrate` | 通过真实 `wsl.exe` 传输验证 agent 文件系统 substrate | 否；在发行版内 |
| `pnpm run probe:watch` | 针对真实目录的发行版内 watcher | 否；在发行版内 |
| `pnpm run probe:agent` | 驻留式与一次性回退的对拍分支 | 否；在发行版内 |
| `pnpm run probe:exec` | agent 支撑的执行句柄：超时、kill、cwd 失败 | 否；在发行版内 |
| `pnpm run probe:missing-wsl` | 无法启动的 `wslPath` 如何报告 | 是 |
| `pnpm run probe:picker` | 选择器的根层级、拒绝行为和上限 | 是 |
| `pnpm run probe:gui-preview` | 路由后端的 stat、列表与 1 MiB 页读取延迟（p50/p95 预算） | 否；在发行版内 |
| `pnpm run probe:file-reference` | `@` 引用遍历：9p 遍历 vs 发行版的 ext4 | 否；在发行版内 |
| `pnpm run probe:fs-routing` | 根平面路由器：发行版坐标、宿主平面、跨发行版围栏 | 是 |
| `pnpm run probe:mode` | 哪些 POSIX 模式事实能在共享中保留 | 否；Windows Node |
| `pnpm run probe:sandbox-off` | 两个 provider 上文档说明的退出选项 | 是 |
| `pnpm run probe:session-sandbox` | ADR 0001 的原语：user manager、transient scope 生命周期、`/tmp` 共享与 `--unshare-pid` 行为 | 否；在真实 WSL 终端运行，不在 DSH 内 |

上述每个脚本都在 `package.json` 中定义。`pnpm test` 按顺序运行 `lint:style`、`lint:links`、`lint:requirements`、`lint:docs`、`test:syntax`、`lint:build`、`lint:types` 和 `test:unit`。`prepublishOnly` 在发布时再次运行 `pnpm test`，因此损坏的检查会在上传前阻止发布。

CI 在 `ubuntu-latest` 和 `windows-latest` 上，用 Node 22 和 24 运行 `pnpm test`；在 Node 24 上运行 `pnpm run test:coverage`，并在安装 Chromium 后于一个 Ubuntu runner 上运行 `pnpm run test:browser`。Windows runner 的存在是因为插件面向 Windows；覆盖率门槛需要 Node 22.8 或更新版本，因此该任务只在一个版本上运行。

`.github/workflows/cloud-wsl-gate.yml` 增加了一道托管 DeepSeek Harness 桌面版与 WSL 门禁。它在目标为 `main`、且改动触及插件源码、组合、探针或该 workflow 的 push/pull request（以及手动 `workflow_dispatch`）时，在 `windows-latest` 上从 upstream tag 构建 unsigned Windows Desktop——构建产物按固定 tag 与 workflow 配方缓存——经 `.github/actions/provision-wsl` 安装 Ubuntu 24.04、第二个 Ubuntu probe 实例、Node 24、systemd 与 `bubblewrap`，通过桌面 app 自带 CLI 创建 `wsl` profile、向 profile 安装当前检出的本地插件并核对组合配置，启动桌面应用的配置化 Web 服务并等待 HTTP 可访问，验证发行版内的 bwrap 工作区围栏，准备 `wslfs` probe profile 后在应用退出时运行 `test/probe/run-all-when-closed.sh --include-fs`。只有每项 probe 都报告 PASS 且没有 SKIP 或 NOT RUN 时，托管门禁才算通过。

当前闭合套件共有 19 项：`run.sh`、`terminal.sh`、`mode.sh`、
`missing-wsl.sh`、`sandbox.sh`、`cache-write.sh`、`sandbox-shell.sh`、
`interop-shell.sh`、`sandbox-off.sh`、`picker.sh`、`two-distro.sh`、
`fs-routing.sh`、`agent.sh`、`agent-restart.sh`、`watch.sh`、
`substrate.sh`、`exec.sh`、`native-session.sh` 和 `auto-preset.sh`。
套件真实验证 Desktop 启动、profile 组合、应用退出后的闭合行为、Linux/Windows
文件路由、resident/native agent、bwrap 边界、Terminal、Picker、多发行版、
watcher失效、session runtime 与自动 preset。工作流即使失败也会上传组合
profile、Desktop 日志、完整 probe 日志和结果，以及 probe report。

真机测试集有两个便利入口。`pnpm run probe:all-closed` 在发行版内启动脱离式 worker，自动关闭普通 DeepSeek Harness 进程并运行完整闭合套件（含 `run.sh`）；若发现残留的 `--profile wslfs` probe 实例，worker 会拒绝关闭和继续。launcher 本身留在前台：实时流式输出 worker 日志、等待 worker 结束并以其裁决退出（0 完整通过、1 有失败、2 不完整），终端能确切看到套件何时结束；worker 经 setsid 脱离，关闭终端不会杀死运行中的套件，日志与结果文件仍会写入裁决。维护者可用 `test/probe/run-all-when-closed.sh --include-fs --wait-only` 保留显式手动退出流程。包入口的完整日志和结果写入 `test/probe/.scratch`；只有 19 项全部 PASS 且无 SKIP/NOT RUN 时才是完整通过。托管 Cloud WSL Gate 配置了同一 suite runner，并要求完整日志、结果和 report 文件都进入 artifact，缺失或不完整即失败。静态 contract test 只能发现 workflow 与文件布局漂移，不能证明 runner 实际执行了套件。互操作 shell 矩阵使用 `wslfs` profile、systemd 和 lingering 的用户管理器；当 Windows 互操作或其临时标记无法验证时，它会失败。

**Runner 标签。** Windows 单元矩阵可运行在 GitHub 托管的
`windows-latest`；托管 Cloud WSL Gate 自行准备 WSL。若以后接入自托管
Windows+WSL runner，请使用 `self-hosted-wsl` 等无歧义标签，不要复用托管
`windows-latest` 标签，并同时更新所有 matrix / `runs-on` / fork-gate 引用。

`.github/workflows/ci.yml` 中的 `probes` 任务是另一条独立的手动真机入口：
仅响应 `workflow_dispatch`，可由带 Windows+WSL 能力的自托管 runner 执行，
缺少前置项时以明确的 probe 状态报告，不等同于托管套件通过。该任务不替代
上述 Cloud WSL Gate 的 artifact 与 FULL PASS 要求。

## 新增测试

按测试所需选择层次。

| 层次 | 位置 | 用于 |
|---|---|---|
| 单元测试 | `test/*.test.mjs` | 纯逻辑：路径转换、列表、shell 参数构建、终端辅助函数 |
| 探针 | `test/probe/` | 需要真实发行版、真实 profile 或 bubblewrap 的行为 |

单元测试在 `node --test` 下运行。`package.json` 中的 `test:unit` 和 `test:coverage` 列表显式列出各自的文件；只涉及本仓库的测试应同时出现在两者中。保持两个列表同步且没有重复条目。

两个脚本都在 `scripts/test-watchdog.mjs` 下运行各自的列表，该 watchdog 把整次运行限制在 300 秒内（可用 `DSH_TEST_WATCHDOG_MS` 覆盖）。`node --test` 没有逐文件截止时间，因此一个脚本式文件如果在尚未完成的顶层 await 背后留下活动句柄，就会让检查挂起，直到调用方杀掉它；到达截止时间时，包装器会中断运行，node 的 “Interrupted while running” 列表会指出从未完成的文件。脚本还会传入 `--test-timeout=240000`。在 Node 24 上它只限制文件用 `test()` 注册的测试，模块求值阶段的挂起由 watchdog 覆盖；Node 22 还把脚本式文件的顶层求值整个计入这个时限，所以它必须高于最慢的文件——doctor 套件每次运行要起几十个假进程（两个平台都跑），还要等完抖动重试的真实延迟。

`test:coverage` 还会通过 `scripts/coverage-gate.mjs` 运行该列表。Node 的覆盖率基于加载——没有测试 import 的模块不会有一行记录，因此全局百分比会静默地只衡量一个子集——所以该检查要求每个 `lib/*.js` 都被测量，或在 `test/coverage-allowlist.json` 中列出并说明为何无法被受检查的测试套件加载；每个被测量的模块都要满足 85 行 / 70 分支 / 60 函数的下限。没有测试的新模块会让检查失败，已不存在模块的允许列表条目同样如此。新增测试是首选修复；允许列表让其余仅由探针覆盖的行保持可见，而不是让它们从分母中消失。

import 固定版本 `@deepseek-ai/*` 包的测试也进入同样的列表，无需额外防护——CI 在 `pnpm test` 之前对锁定树运行 `pnpm install --frozen-lockfile`。例如，`test/provider.test.mjs` 覆盖装配后的服务行，`test/composition.test.mjs` 运行 loader 的真实 patch 算法。

凡是存在无 peer 的接缝，优先使用它。`test/sandbox.test.mjs` 针对 `lib/sandbox-core.js` 运行，并用一个替身代替 peer 的 `SandboxUnavailableError` 契约，这样 `lib/sandbox.js` 中只剩一行 peer 绑定。那一行由 harness 探针覆盖——它们启动插件，从而通过 `lib/index.js` 到达 `WslSandbox`——而不是由 `probe:sandbox` 覆盖，后者只从 `lib/bwrap.js` 读取参数构建器。无法在所有环境运行的测试必须自行跳过——打印一行 `SKIP` 并以 0 退出。当障碍只是假件的形态时，优先把假件改成可移植的：sandbox 与 doctor 两套测试经 `.mjs` 接缝用 Node 脚本假件驱动被测代码（doctor 是 `--wsl <脚本.mjs>` / `--cmd <脚本.mjs>`），因为 Windows 解析真实的 `System32` 二进制先于 `PATH`，`#!` 脚本无法遮蔽它们。

脚本式套件里的单条检查经 `test/skip.mjs` 延后：检查体确认本机跑不了时调用 `skip("<原因>")`（它会抛出，其后的代码不再执行），由共享的 `runCheck` 打印带原因的 `SKIP` 行，汇总行（`summaryLine` / `skipNote`）写出 `(N skipped: <原因>)`。不要用提前 `return` 代替——runner 在函数返回后打印 PASS，这样的检查在日志里是绿的，实际从未运行；Windows CI 上宿主真实 cancel 路径的唯一单测曾长期如此。跳过要带具体原因：一次跳过若让某条行为在所有环境都没有单测，应先问这条检查能否改成在所有环境运行（例如把 inotify 目录监听换成文件目标）。

### 浏览器 E2E

`test/browser/e2e.test.mjs` 用 React 打包 `client.js`，并在无头 Chromium 中挂载真实的 slot 组件。它负责 Node 测试套件看不到的内容：计算后的布局、可见性、真实点击，以及跨两个已挂载组件的效果时序（从 banner 到 header badge 的“收起”交接）。它不启动 Desktop shell；失败指向插件的 web bundle，而不是宿主。

先运行一次 `pnpm exec playwright install chromium`，再运行测试套件：`pnpm run test:browser`。CI 的 `browser` 任务在 `ubuntu-latest` 上做同样的事；`pnpm test` 不依赖浏览器，因此没有浏览器的检出仍能运行常规检查。

探针是 shell 脚本，外加它们加载的小型插件文件：同目录下的 `*-probe.mjs` 和 `*-probe.yml`。harness 探针包括 `run.sh`、`terminal.sh`、`sandbox-shell.sh`、`interop-shell.sh`、`picker.sh`、`fs-routing.sh`、`missing-wsl.sh` 和 `sandbox-off.sh`，它们使用一次性 profile，其设置记录在 `test/probe/run.sh` 的文件头中。发行版探针（`substrate.sh`、`watch.sh`、`agent.sh`、`exec.sh`、`cache-write.sh`）不启动 harness：它们从发行版终端运行，并通过 `wsl.exe` 互操作传输驱动驻留 agent；`cache-write.sh` 还会自行启动一个 session runtime scope 与一个 per-command profile，以验证可写根授权。`sandbox.sh` 和 `mode.sh` 既不需要启动 harness，也不需要 profile。

保持探针输出幂等。若干探针会在开始时删除自己的临时文件，因为早先运行遗留的文件会改变结果。

## 已验证的内容

在上面那一次 `pnpm install` 获取固定包之后，`pnpm test` 会运行整个单元测试套件：静态 import 这些包的文件会通过 loader 及其声明类型实际运行服务，`test:syntax` 对每个随包模块执行一遍 `node --check`。Linux 分支上的任何测试都无法触及 Windows + WSL2 拓扑本身：真实的 `wsl.exe`、真实的发行版、真实的 harness 启动。这正是探针填补的缺口；归档记录 §15.4 记录了它曾导致的五轮误诊。

`test/probe/sandbox.sh` 不需要 harness：它使用 `lib/sandbox.js` 构建的相同参数，断言 bubblewrap 隔离了什么、没有隔离什么，并把互操作逃逸记为 `INFO`，因为 Linux 沙箱无法管辖 Windows 进程。harness 探针启动一个绑定到该发行版的一次性 profile：

- 文件系统探针断言写入路径和写入检查——在策略根之外写入以及在 `read-only` 模式下写入都返回 `FS_SANDBOX_DENIED`，而 `danger-full-access` 是获准的升级方式，其写入被断言确实落地；
- shell 探针通过 `ctx.shell` 驱动全部三种模式，并检查工具层返回的拒绝分类；
- 终端探针断言发行版、起始目录，以及通过 `WSLENV` 转发的 `DSH_*` 变量。

该一次性 profile 的设置步骤位于 `test/probe/run.sh` 的文件头；harness 探针共享它创建的那一个 profile。

在 Windows 11 + WSL2（Ubuntu 26.04）上已验证以下内容：

- 各服务的接线、UNC 路径处理和选择器行为；
- 插件在真实 profile 中端到端挂载；
- 仅 WSL 的无头 profile 中一次真实的模型回合：`write → chmod → read → edit → execute`，可执行位在编辑后保留；
- 在一次性 Web 启动和日常 GUI profile 中的终端 provider；
- 沙箱的四种方式：在发行版内测量参数、文件系统写入检查、shell 路径（`enforcement: partial`，拒绝分类正确），以及日常 GUI profile——在那里，agent 自身会话在会话工作区之外的写入会在发行版内被拒绝，随后更宽权限的请求成功。

当前的单元测试和覆盖率测试列表在 `package.json` 中；探针断言和前置条件在各脚本中。验证结果描述的是已测试的环境，不能替代重新运行适用的检查。

## Good first issue 与贡献者路径

仓库会用 `good first issue` 标记自包含的改动。典型形式：

- 在 README 与 QUICKSTART 的中英两侧添加一条配方或排障条目（链接检查会守护它；一次提交）；
- 在 `test/probe/` 下新增遵循现有 `*-report.txt` 形式的探针报告夹具；
- 修复 issue 模板措辞、交叉引用，或补上 `docs/ARCHITECTURE.md` 中缺失的错误码行。

要认领一个 issue，请在 issue 下评论。打开 PR 前运行 `pnpm test`（若改动 `lib/`，再运行 `pnpm run test:coverage`），然后做一次逻辑提交，并在提交正文中记录检查结果——约定见下文。探针需要真实的 Windows + WSL 机器；单元测试、文档和打包改动不需要。

## 提交与 pull request 约定

- 使用祈使句主题行：`Fix the npm readme`，而不是 `Fixed` 或 `Fixes`。
- 不要使用 conventional-commit 前缀。不要写 `feat:`、`fix:` 或 `chore:`。
- 在正文中解释原因。改了什么在 diff 中已经可见。
- 行为变更需在 `## [Unreleased]` 下添加 `CHANGELOG.md` 条目。文档或注释改动不需要。
- 一次提交只包含一个主题。
- 在 pull request 中说明你如何测试。相关时粘贴探针输出。
- 社区常用文档成对存在；英文与中文两侧逐节对应。范围包括 README、QUICKSTART、CONFIGURATION、LIMITATIONS、DIAGNOSTICS、COMPATIBILITY、PERFORMANCE、MIGRATION、API、ARCHITECTURE、CONTRIBUTING、SECURITY、SUPPORT、CODE_OF_CONDUCT、VALUE。

## 报告缺陷与安全问题

缺陷请开 GitHub issue：

https://github.com/Big-Dao/dsh-plugin-wsl-env/issues

安全问题请私下报告。请遵循 [SECURITY.zh.md](SECURITY.zh.md)，不要开公开 issue。
