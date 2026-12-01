# 0.2.3-alpha.3 适配执行计划（2026-12-01）

状态：**执行计划，已裁决、未执行**。承接
[watch-2026-12-01-alpha.3 §7](../../upstream/watch-2026-12-01-alpha.3.md)
的核对产出（2026-12-01 核对完毕，仅成文）。裁决（2026-12-01，maintainer）：
`working_directory` 替换工具行**移除**；全部可选/维护项纳入。本文是带日期的
执行计划，不是现行行为或发布承诺；实现状态以各工作项的显式标注为准，
不得从本表直接推断待办完成。

## 0. 裁决与范围

- **working_directory**：移除替换工具行，对齐上游 Host-only 契约
  （`ed30d274f1`，首发 alpha.1）。模型失去持久 cd；目录移动只经 Host 操作
  （`enter_worktree`/`exit_worktree`、会话工作区选择）；bash `cd` 仅当次命令
  生效。`wsl-cwd-prompt` 显示重写保留。
- **纳入**：W1–W8 全部工作项；真机闭合套件为最终门禁 G1。
- **不做**：peer floor 变更（已在 alpha.3 线）；Layer B / environment-wsl
  推进（按 [NEXT-STEPS-PLAN](../../NEXT-STEPS-PLAN.zh.md) P1/P2 独立轨道）。

核对已确认的实现面事实（计划依据，非待验证项）：

- FS write 帧字节安全：内容 base64 直达 `base64 -d`
  （`src/agent-protocol.ts:173-175`、shell agent `fs_write`
  `agent/wsl-agent.sh:677`），无文本校验，NUL 安全；
  `fsio-agent.writeFileAtomic` 已接受 `string | Uint8Array`
  （`src/fsio-agent.ts:744`），超时预算按 `byteLength` 缩放（:781）。
  **writeBytes 无需协议变更、agent 变更或 native 重建。**
- alpha.3 `FsWriteBytesOutcome` 仅 `{operation, version}`（`bytes` 字段已被
  上游后续提交移除；以 `node_modules/@deepseek-ai/dsh-fs/lib/types/types.d.ts`
  为准）。
- `registerWritableRoot(session, directory)` 返回 dispose；注册进入
  `policy.additionalWritableRoots`，经 `effectiveWritableRoots`
  （`src/provider-common.ts:100-126`）与 `src/writable-roots.ts:180-194`
  的 UNC→Linux 翻译进入 bwrap 绑定。
- 根路由 fs 已转发 `readBytes`/`lstat`/`processPath`
  （`src/fs-routing.ts:297,260,460`），worktree 检测算法可原样跑在路由 fs 上。
- `scripts/build.mjs:85-86` 只清理孤儿 `.d.ts`；删除 src 模块时孤儿 `.js`
  须手删。

## 1. 工作项

规模：S（小）/M（中）/L（大）。每项承诺挂测试或探针（仓库纪律）。
各工作项状态见节内标注（初始：未执行）。

### W1 — open-in-app 探针启发式 + 注释刷新（S）

状态：**已执行（2026-12-01）**。alpha.3 安装上探针输出 "the shipped
launcher also clears the flag upstream" PASS 行、exit 0。

改动面：

- `test/probe/open-in-app-patch.sh:47`：`upstream_fixed` 检测增加新修复形态
  `name.toUpperCase() !== "ELECTRON_RUN_AS_NODE"`（双引号与单引号两种字节
  形态都匹配），保留旧 `delete env.ELECTRON_RUN_AS_NODE` 形态以覆盖 rc 线
  安装；`! grep clearedElectronFlag` 条件不变。
- `cordis.patch.yml` `wsl-open-in-app` 行注释（:241-247）：刷新
  "remains broken until upstream scrubs its own child" → alpha 线（alpha.1+）
  已含上游 flag 修复，rc 线仍坏；插件桥仍拥有 WSL URI 半部。

验收门：alpha.3 安装上运行探针输出 "the shipped launcher also clears the
flag upstream" PASS 行、exit 0；`pnpm test` 绿。
文档：[UPSTREAM-OPEN-IN-APP](../../UPSTREAM-OPEN-IN-APP.md) 状态段已于
2026-12-01 更新，本项不再改；watch §7 项 3 标完成。
依赖：无。提交：独立一个逻辑变更。

### W2 — ARCHITECTURE 错误码表措辞（S，纯文档）

状态：**已执行（2026-12-01）**。双语表头已精确区分 FsError/HarnessError
与插件自造码。

改动面（先中文后英文）：

- `docs/ARCHITECTURE.zh.md:345-369` 与 `docs/ARCHITECTURE.md` 对应节：
  表头"插件抛出带错误码的 `FsError`"改为精确表述——`FS_*` 码经 peer
  `FsError`；`SANDBOX_UNAVAILABLE`/`SANDBOX_INVALID_ROOT` 是 peer
  HarnessError 类的码；`FS_OUTSIDE_DISTRO` 标注为插件自造码（不在 peer
  `FS_ERROR_CODES` 词表，工具层只特判 `FS_SANDBOX_DENIED`，其余原样透传，
  行为正确）。

验收门：`lint:docs` 双语一致；`pnpm test` 绿。依赖：无。

### W3 — writeBytes 实现（M）

状态：**已执行（2026-12-01）**。三层实现 + fs-substrate/composition 单测；
传输层未动。

设计决定：

- **纯宿主侧编排**，传输层不动（见 §0 事实）。
- `src/fs-substrate.ts`：新增 `writeBytes(target, data: Uint8Array, expected,
  signal, policy)`，镜像 `writeText`（:249-284）的守卫：not-regular →
  `FS_NOT_REGULAR_FILE`；`replaceIfVersion` 缺失 → `FS_STALE_VERSION`
  "file no longer exists"、版本不符 → "file changed since it was read"；
  `createIfAbsent` 已存在 → `FS_NOT_OBSERVED`。**无 diff basis、无文本
  规范化**；经 `fs.writeFileAtomic(linuxPath, data, {mode, createIfAbsent,
  expectedVersion, signal, agent: mutationAgent})` 发布；结果
  `{operation: existing ? "update" : "create", version: after?.version ??
  "missing:<targetKey>"}`。守卫随 write op 由 agent 在 rename 前再验证。
- `src/wsl-filesystem.ts`：override `writeBytes`，镜像 `writeText`
  （:978-986）：policy 解析 → `checkedTarget` 围栏 → `substrateForTarget`
  → substrate.writeBytes → `peerError` 包装。`FsWriteBytesOutcome` 以
  `import type` 引入。
- `src/fs-routing.ts`：override `writeBytes`，镜像 `writeText`（:329-333）：
  UNC → `(await this.distro()).writeBytes(...)`；盘符 → `super.writeBytes`
  （alpha.3 `LocalFileSystem` 已实现）。

测试：`test/fs-substrate.test.mjs`（live v7 脚本：含 NUL/高位字节的二进制
往返、守卫、distro 侧版本再验证、createIfAbsent no-replace）；
`test/fs-routing.test.mjs`（转发与宿主透传）；`test/composition.test.mjs`
（路由转发 writeBytes）；`test/fsio-agent.test.mjs`（Uint8Array 写用例，
若未覆盖）。

文档：ARCHITECTURE fs 面（双语）、REQUIREMENTS 新承诺、watch §7 项 1；
PEER-PARITY 的 writeBytes 注记由 W8 收口。LIMITATIONS 无既有条目需删。

验收门：`pnpm test` + `test:coverage`（85/84/70）绿。依赖：无。
提交：src + lib 构建产物 + 测试 + 文档，一个逻辑变更。

### W4 — working_directory 替换工具行移除（M）

状态：**已执行（2026-12-01）**。移除清单全部落地；LIMITATIONS 双语记录
cd 语义；CHANGELOG Unreleased/Removed 记录。

移除清单（核对 grep 完备）：

- `cordis.patch.yml`：删顶层 `tool-working-directory` disable 及注释
  （:177-183）；删 insert 的 `wsl-cwd-prompt-tool` 行及注释（:297-304）。
- 删 `src/cwd-prompt-tool.ts`；**手删** `lib/cwd-prompt-tool.js` 与
  `lib/cwd-prompt-tool.d.ts`（build 只清孤儿 .d.ts）。
- `package.json`：删 `./cwd-prompt-tool` export；`test:unit` 与
  `test:coverage` 列表删 `test/cwd-prompt-tool.test.mjs`。
- 删 `test/cwd-prompt-tool.test.mjs`。
- `test/style.mjs:259`：integration 清单删 `src/cwd-prompt-tool.ts`。
- `test/bundle-mount.test.mjs:44`：期望行列表删
  `dsh-plugin-wsl-env/cwd-prompt-tool`。
- `test/composition.test.mjs:96`、`test/cwd-prompt.test.mjs:368`：fixture
  携带的随包 `tool-working-directory` 行移除（alpha.3 随包组合已无此行），
  相应 disable/替换断言删除。
- `src/cwd-prompt.ts` 头注释："第三表面"措辞改为两表面（提示显示 + Host
  操作）；显示重写逻辑不动。

文档（先中文后英文）：

- ARCHITECTURE（zh:75,104,500 / en:84,115,567）：服务表行、应用层列表、
  源码树列删除。
- API（zh:22 / en:23）：export 行删除。
- CONFIGURATION（zh:14 / en:15）：行列表删除。
- LIMITATIONS（双语）：新增 cd 语义说明——不提供模型面持久 cd 工具；
  工作区移动只经 Host 操作；bash cd 仅当次命令生效。
- REQUIREMENTS：若有引用 cwd-prompt-tool 的条目则更新（实现时 grep 确认）。
- CHANGELOG：未发布节记录移除与理由（上游 Host-only 契约）。
- 带日期记录（PEER-ALPHA、REMOTE-SSH-DESIGN、NEXT-STEPS-PLAN 历史、
  watch 事实节）不改写；watch §7 项 2 标"已裁决：移除"。

验收门：`pnpm test` 绿（composition/bundle-mount/cwd-prompt/style/
build-freshness/packaging）；工作树中除带日期记录外零 cwd-prompt-tool
活引用。sync + 重启后会话工具列表无 `working_directory`（G1 覆盖）。
依赖：无（与 W3 顺序执行避免测试 churn）。
注意：本 GUI 会话在 sync + 重启后失去 working_directory——裁决预期。

### W5 — react devDeps 对齐 19.3.x（S）

状态：**已执行（2026-12-01）**。react/react-dom 精确 19.3.1（19.3 线最新）；
test:browser 15/15。

改动面：`package.json` devDependencies react/react-dom 19.1.1 → 精确
19.3.x（宿主 apps/web 声明 ^19.3.1；devDeps 精确版本规则；实现时取
19.3 线最新补丁版）。`pnpm install`；test/browser harness 已用
`createRoot`，不动。

验收门：`pnpm test` + `test:browser` 15/15 绿。依赖：无。

### W6 — locale 新语言元数据（M）

状态：**已执行（2026-12-01）**。6 个元数据目录 × ja/es/fr/de/ru/pt 共 36 文件
+ 36 exports；doctor CLI 目录保持 en/zh（messages.ts 独立机制）；
+locales-examples 扩展到 8 语言。

改动面：

- 补 ja/es/fr/de/ru/pt（上游 `SHIPPED_LOCALE_IDS` 减去已有 en/zh）：
  插件元数据 `locale/<lang>.json`（title/description）+ 行级目录
  （auto-preset、picker、preflight、shell-env、subprocess，键集以各
  `en.json` 为准）。仅元数据/行文案译文，技术标识符不动。
- `package.json` exports：镜像 en/zh 增加 `./locale/<lang>.json` 与
  `./<row>/locale/<lang>.json`。
- `test/locales-examples.test.mjs`：键对等检查扩展到 8 语言。

验收门：locales-examples + packaging（locale catalogs ship）+ `pnpm test`
绿。依赖：无。回退链不变（缺语言回退英文是上游行为，本项只是补齐）。

### W7 — linked worktree gitdir 授权 parity（L）

状态：**已执行（2026-12-01，代码与单测）**。`wsl-worktree-grants` 行 +
9 项单测 + bundle-mount 挂载；真机 enter_worktree 验证归 G1（步骤见 §4）。

设计决定：

- 新行 `wsl-worktree-grants`（`src/worktree-grants.ts`，integration 图层；
  `test/style.mjs` 清单登记），经 `cordis.patch.yml` insert 挂组合根。
  `inject = ["fs", "sandboxPolicy", "workingDirectory"]`（结构化消费；
  peer 仅 `import type`，图层门禁）。
- **生命周期镜像上游** `packages/experimental/sandbox-policy-git/src/index.ts`：
  每会话 Grant WeakMap `{root, directory, dispose}`；事件 `agent/created`、
  `working-directory/access`（waterfall，`next()` 后读）、`session/event`
  `workspace-root/change`（prepend 释放）、`agent/disposed`；lifetime
  AbortController + reads 集合；布局读失败 warn-once；取消的读不决定授权。
- **检测 peer-free 重实现**（上游 `linked-worktree.ts` 算法，不 import 该
  实验包）：`<root>/.git` 文件 `gitdir:` 指针 → administration 目录
  （`basename(dirname) === "worktrees"`）→ `common = dirname(dirname(...))`；
  验证 `commondir` 解析回 common、`gitdir` 回指 `<checkout>/.git`、
  common 与 checkout 互不包含、common 持 `HEAD`(file)/`objects`(dir)/
  `refs`(dir)。指针文件 8192 字节上限。全部读经根路由 fs（已转发
  readBytes/lstat/processPath）。
- **forgeable 检查**镜像上游：已有 `additionalWritableRoot` 覆盖
  administration 目录时不注册。
- **WSL 门禁替代上游 win32 门禁**：仅当会话工作区是 distro UNC 时动作
  （distro-route 助手）；注册 common gitdir 的宿主规范 UNC 形态经
  `ctx.sandboxPolicy.registerWritableRoot(session, directory)` →
  `additionalWritableRoots` → `effectiveWritableRoots` → UNC→Linux 翻译 →
  bwrap 绑定。盘符会话 no-op（上游 win32 门禁理由对宿主约束成立）。

测试：`test/worktree-grants.test.mjs`（stand-in fs/policy/workingDirectory：
假 linked-worktree 布局、目录变更的注册/释放、forgeable 跳过、非 UNC
no-op、读失败 warn-once）；composition 行挂载；style 清单。

真机门（G1 或专用探针 `test/probe/worktree-grants.sh`）：distro 会话
`enter_worktree` → 受限 git commit 在 linked worktree 内成功、**无需**手工
`writableRoots`；`exit_worktree` 释放授权。

文档：CONFIGURATION（新行；:69 linked-worktree 操作员 writableRoots 说明
更新为 WSL 自动授权）、ARCHITECTURE 服务表（双语）、LIMITATIONS（双语）、
REQUIREMENTS、watch §7 项 4。

风险：检测读经 agent 往返——保持事件驱动/懒读，不阻塞命令执行；
误报扩大围栏由 forgeable + WSL 门禁 + 授权随工作区释放兜底。
依赖：无硬依赖；建议在 W3/W4 后（组合测试稳定）。

### W8 — PEER-PARITY 完整重走（M，维护）

状态：**已执行（2026-12-01）**。三个 alpha.3 tarball pack + sha512 对
`dist.integrity`；全表行锚重定（fs-local 1050、fs 166、bash-local 332）；
分歧 4/5/8 对 alpha.3 字节复核；delta 节收口为重走记录。

步骤（按该文件 Maintenance 节）：

- `npm pack @deepseek-ai/dsh-fs-local@0.2.3-alpha.3
  @deepseek-ai/dsh-fs@0.2.3-alpha.3 @deepseek-ai/dsh-bash-local@0.2.3-alpha.3`；
  sha512 对 `npm view dist.integrity`；解包逐函数逐字符串走表。
- 重锚行引用（fs-local 1035→1050 行）；更新 Peers 头、pack 命令块、
  integrity 值、带日期重验注记（执行日期）。
- 逐条复核 declared divergences（尤其 4/5/8）仍成立；
  2026-12-01 抽核 delta 节收口进重走后的表（writeBytes 已由 W3 实现，
  注记更新）。

验收门：`pnpm test`（links）绿；证据（sha512、行引用）记录在文件内。
依赖：W3、W4 完成后执行，使 parity 断言反映最终状态。

### W9 — WSLENV 空值转发修复（G1 阻塞项，2026-12-01 发现并执行）

状态：**已执行（2026-12-01）**。G1 的 W7 真机核验中 `enter_worktree` 失败
（`fatal: not a git repository: ''`）；实证定位：`wsl.exe` 将 WSLENV 列出但
未设置的变量在发行版内物化为空串，上游 worktree 以 `undefined` 表达"清除
选择器"，而 `translateGitEnv`/`sandboxSpawnRewrite` 无条件把所有 `GIT_*`
名放入 WSLENV；worktree 的 scan 类调用（stdout pipe）恒走 one-shot 路径，
必中。修复：仅定义值入 WSLENV（Node 在 spawn 时省略 undefined，恰好交付
清除语义）。单测：git-route/sandbox-route 各增一例。既有缺陷，非 W1–W8
引入；修复后需 sync + 重启（或 HMR 热替换）再重试 enter_worktree。

### W10 — worktree 服务的 node 解析（G1 阻塞项，2026-12-01 发现并执行）

状态：**已执行（2026-12-01）**。W9 修复后 `enter_worktree` 进展到
prepareDirectory，暴露第二个既有缺口：上游 worktree 的 `nodeCommand`
默认裸名 `node`，桌面 Windows 宿主 PATH 无 node。修复：root subprocess
的 `resolveExecutable` 在宿主查找失败时经发行版登录 shell 解析 node
（`command -v node`，按 distro 缓存、失败不缓存），返回绝对 Linux 路径
穿过围栏；无 node 的发行版原样重抛。单测：provider-takeover 增一例
（解析/缓存/无 node 重抛）。既有缺陷，非 W1–W8 引入。

### W11 — routed spawn 的 argv 坐标翻译（G1 阻塞项，2026-12-01 发现并执行）

状态：**已执行（2026-12-01）**。W10 生效后 `enter_worktree` 进展到
`git worktree add`，暴露第三层既有缺口：worktree 服务把 UNC `processPath`
答案放进 git/node argv，routed spawn 只翻译 cwd/env 不翻译 argv → distro
git 把 UNC 当相对名创建怪物目录。修复：`sandboxSpawnRewrite` 对分隔符后
**整段**为 UNC/单值盘符路径的程序参数做坐标翻译（数据参数原样穿过）。
单测：sandbox-route 增一例。既有缺陷，非 W1–W8 引入。

### W12 — probe:all-closed 完成可观测（2026-12-01，用户反馈）

状态：**已执行（2026-12-01）**。launcher 原先 setsid 后立即 exit 0，
终端无完成信号。改为前台 `tail --pid` 流式日志 + wait worker + 传播退出码；
worker 仍 setsid 脱离（关终端不杀套件）。CONTRIBUTING 双语更新。

### W13 — 正斜杠 UNC 路由（2026-12-01，用户报告文档链接失败）

状态：**已执行（2026-12-01）**。会话内点击文档链接报"文件不存在"。
排查实证：服务端路由对 POSIX 绝对路径 + UNC cwd 解析正确（scratch
实测）；客户端资源地址往返无损，但把 UNC 归一化为正斜杠
（`//wsl.localhost/...`），`isWslUnc`/`uncToPosix` 只认反斜杠形态 →
该形态落入 distro 后被当字面路径 → notFound。修复：`paths.ts` UNC_RE
双分隔符形态（仍拒非 WSL share 与单斜杠 POSIX）。单测：paths/fs-routing
各增例；scratch 实测正斜杠 UNC lstat/resolve 命中。

### W14 — HMR 门禁修复（2026-12-01，用户裁决：现在修）

状态：**已执行（2026-12-01）**。实测定位三重根因：① alpha.3（b40641aa5a）hmr 服务
watch --patch overlay 目录，chokidar 对宿主归一化的正斜杠 UNC watch
抛 EISDIR → hmr 服务崩溃 → `never-mounted`（新 pin 本地实测仍复现，
证明非仅 pin 问题）；② FROM/TO pin 早于 alpha.3 peer floor；③ 管理器
要求目标版本新于已装版本（两 commit 同 0.31.0 不满足）。修复：
`write_overlay` 支持 `WRITE_OVERLAY_DIR`（返回路径随目录坐标），
HMR 门禁 overlay 生成到 Windows 侧 DSH_HOME/overlays；pin 刷新到
4422fee（FROM，0.31.0）/6e6dbba（TO，0.32.0 版本准备提交）。
本地实测：hmr 挂载恢复、版本检查通过（0.31.0→0.32.0）；最终更新 leg
受本地 GitHub HTTPS 不稳定阻塞（连接重置/超时，SSH 正常），由托管
runner 验证（其 GitHub 访问稳定）。**托管验证通过（2026-12-01，运行
46677986607，head 5676f93）**：hmr=present、update applied、UPDATE OK +
VERIFY OK，闭合套件 19/19、install E2E、session-sandbox 全 PASS；
证据见 [G1 记录](../probe-runs/2026-12-01-alpha3-adaptation-g1.md)
5676f93 轮节。

## 2. 顺序与提交策略

顺序：**W1 → W2 → W3 → W4 → W5 → W6 → W7 → W8 → G1**。
理由：独立小修先行；writeBytes 与移除顺序执行避免 fs/composition 测试
churn；W8 在代码工作完成后收口 parity；G1 在 sync + 重启后。

- 一次提交一个逻辑变更；提交说明写明改动、原因、检查结果。
- 每个提交前 `pnpm test` 绿；src 变更后 `pnpm run build`，lib 产物随提交。
- 推送后 `git ls-remote` 确认远端前进，再查 CI（AGENTS.md）。
- W7 若探针需迭代，优先单提交带探针证据；确需拆分时检测/生命周期与
  探针/文档各一个逻辑变更。

## 3. 验证纪律

- 每提交 `pnpm test`（风格/链接/需求/文档一致/语法/构建一致/类型/单测）；
  `test:coverage` 85/84/70；W5/W6 后 `test:browser`。
- 双语文档先中文后英文；新承诺入 REQUIREMENTS；`lint:docs` 守成对一致。
- `lib/` 由 build 生成、逐字节守门，禁止手改（W4 的孤儿产物删除除外，
  那是删除不是编辑）。
- 真机证据只认闭合套件 FULL PASS；任何运行时断言前先
  `pnpm run sync:windows` + 重启 DSH。

## 4. G1 — 真机闭合门禁（需关闭 Harness，会话外执行）

W1–W8 完成后：`pnpm run build` → `pnpm run sync:windows` → 重启 DSH →
**会话外**运行 `pnpm run probe:all-closed`（自动关闭普通 Harness 进程；
19 项探针；FULL PASS = 全 PASS 且无 SKIP/NOT RUN）。

覆盖：组合启动（app-boot #9038 + 作用域注册表，watch §2.4/§2.8）、
enter_worktree + worktree 授权（W7）、open-in-app 端到端启动（alpha.3
随包项，watch §4）、writeBytes live 消费（如有可用消费方）。

W7 真机步骤（闭合套件之外的人工核验，记录入 probe-runs）：在 distro 内
`git worktree add` 一个 linked worktree → 会话 `enter_worktree` 进入 →
受限 `git commit`（写共享 Git 目录）成功、**无需**手工 `writableRoots` →
`exit_worktree` 后该目录不再可写。

**G1 执行状态（2026-12-01 16:50，已通过）**：第四轮闭合套件
**FULL PASS 19/19**（最终代码含 W11/W12）；W7 真机核验 PASS
（enter_worktree → 授权出现 → 受限 commit f16f26b → exit 释放 → 清理）。
证据：[G1 真机门禁记录](../probe-runs/2026-12-01-alpha3-adaptation-g1.md)。
open-in-app 端到端已核验（随包项正常启动开 UNC 文件夹；插件项落
Remote-WSL）——G1 全部通过。
证据：profile dump、Desktop 日志、完整结果、各 probe report →
`docs/superpowers/probe-runs/` 带日期记录。
cloud-gate pin 已随 peer 下限在 alpha.3（`test/cloud-wsl-gate.test.mjs`）。

## 5. 风险与回滚

- W4 移除模型面能力：CHANGELOG + LIMITATIONS 文档化；回滚 = revert 提交
  （工具行恢复）。
- W7 检测误报扩大围栏：forgeable + WSL 门禁 + 随工作区释放；单测 + 探针门。
- W3 二进制写：守卫镜像 peer；NUL 安全传输已证实；覆盖率门。
- W6 译文：仅元数据；回退链不变。
- 周度 `peer-canary` 照常；本计划不动 peer floor。

## 参考

- [watch-2026-12-01-alpha.3 §7](../../upstream/watch-2026-12-01-alpha.3.md)（核对产出）
- [NEXT-STEPS-PLAN P0.1](../../NEXT-STEPS-PLAN.zh.md)、[PEER-ALPHA-0.2.3](../../PEER-ALPHA-0.2.3.zh.md)
- [PEER-PARITY](../../PEER-PARITY.md)（Maintenance 节）、[AGENT-PROTOCOL-V7](../../AGENT-PROTOCOL-V7.md)
- 上游源码（本地检出 `dsh-v0.2.3-alpha.3`）：
  `packages/experimental/sandbox-policy-git/src/index.ts`、`linked-worktree.ts`、
  `packages/fs/fs/src/index.ts`（writeBytes 基类）、`packages/fs/fs-local/src/index.ts`
