# 上游观察：0.2.3-alpha.3 线增量简报（2026-12-01）

状态：**上游事实核对记录；§2–§4 已于 2026-12-01 核对完毕（核对仅成文；适配执行状态见 §7 与执行计划）**。检查版本
`dsh-v0.2.3-alpha.3`（上游 master `841f76d3c5`，2026-11-28 发布）；
核对日期 2026-12-01，来源为上游 master git 历史与升级指南。
本文是带日期的增量记录，不是现行行为或发布承诺；已覆盖主题以链接的
权威文档为准，条目状态以各节显式标注为准，不得从本表直接推断待办完成。

## 1. 已覆盖主题（仅链接，不重复陈述）

| 主题 | 权威记录 | 说明 |
|---|---|---|
| alpha.3 框架迁移（cordis 4.2 / include+loader 1.2 / schemastery 3.20） | [PEER-ALPHA-0.2.3](../PEER-ALPHA-0.2.3.zh.md) | 2026-12-01 已应用并同步运行镜像 |
| environments 契约、`runner(handle, …)`、传输进程所有权 | [ENVIRONMENT-WSL-REFACTOR §2](../ENVIRONMENT-WSL-REFACTOR.zh.md)、[environment-wsl 提案](proposal-environment-wsl.md) | 契约 2026-11-30 已核对；提案已发上游 #14626 |
| workspace-root 契约（`working_directory` 移除、`registerWritableRoot`） | [REMOTE-SSH-DESIGN](../REMOTE-SSH-DESIGN.zh.md) 契约表、[NEXT-STEPS-PLAN P0.1](../NEXT-STEPS-PLAN.zh.md) | 已列为跟踪项 |

## 2. Host provider 接缝（状态：已核对 2026-12-01）

上游事实 + 首发版本 + 本插件受影响面。核对入口见 §6。

1. **错误体系**（首发 0.2.2-rc.2）：新增 `SubprocessError`，`Win32Error`
   改为 `HarnessError`（`4ef46e21b1`）；shell/sandbox/subprocess 错误统一
   基于 dsh-error（`690634f5e9`）；sandbox 升级结果与 Windows ACL 失败
   编错误码（`9626ccfae8`）；shell 只把 errno spawn 失败与真实取消归类
   （`088d1f3b04`）。影响 `src/subprocess.ts`、`src/sandbox-provider.ts`
   的错误面与 ARCHITECTURE 错误码表的一致性。
2. **sandbox-policy 重构**（首发 0.2.3-alpha.1）：策略只为 Session 解析
   （`e3cd2edebf`）；授权来自配置与 `registerWritableRoot`，不再读 Git
   布局（`623093c712`）；linked worktree 的 Git 目录授权给在其中工作的
   Session（`9734c86e62`，首发 alpha.3）。影响 writableRoots 与
   sandbox-route 的授权假设。
3. **更弱的 `sandbox_permissions` 请求按 no-op 接受**（首发 alpha.3，
   `2cc4d25bba`、`b0ece668f9`）。影响 sandbox-provider 的升级重试路径：
   弱请求不再报错，插件侧的失败分类与提示需对照。
4. **工具注册表作用域根组合**（破坏性，首发 alpha.3，PR #8882，
   升级指南 `v0.2.3-alpha.2/tool-registry-roots`）。影响
   `src/cwd-prompt-tool.ts` 的注册面。P0.1 已列"可组合工具注册表"
   核对项，本条是其上游事实。
5. **未声明参数拒绝**（首发 alpha.1）：未声明参数在配对/审批前拒绝
   （`efc62d7b06`）；未声明的 `sandbox_permissions` 报 `ToolArgsError`
   （`bb1c5afcb0`）。影响工具 schema 声明面。
6. **fs 写路径**（首发 alpha.3）：`FileSystem` 接缝新增 `writeBytes` 精确字节写
   （`0808eb8248`，供已持有字节的消费方；`write` 工具仍走文本写）；
   `apply_patch` 默认开启并进入 ptc/cordis preset
   （`e0c79d0cd1`、`ed03eb53eb`，指南 `apply-patch-default-on`）。
   影响 fs-routing 的写路径覆盖。P0.1 已列 `writeBytes`/`apply_patch`
   核对项，本条是其上游事实。
7. **工作区只经 Host 操作移动**（首发 alpha.1，`ed30d274f1`）。
   与已跟踪的 workspace-root 契约相关，影响 cwd 处理。
8. **app-boot：bundle 插件行从其 bundle 选定的包加载**（破坏性，
   首发 alpha.3，PR #9038，`1c3c02b9b6`）。影响 auto-preset、
   preset-wsl 与 `cordis.patch.yml` 的组合方式；组合启动探针需覆盖。
9. **HMR：`--patch` overlay 随 profile 重载**（首发 alpha.1，
   `b40641aa5a`）。影响开发/调试工作流，非运行时契约。

### 核对结论（2026-12-01，仅成文）

核对基线：本地上游检出停在 `dsh-v0.2.3-alpha.3`（`841f76d3c5`，工作树干净）；
简报所列 26 个短哈希经 `git tag --contains` 全部核实，首发版本与本表一致；
插件 `node_modules` 已安装 alpha.3 全套 peer。逐条结论：

1. **无影响**。插件抛出/透传 peer 错误类（`SandboxUnavailableError`、
   `SandboxInvalidRootError`、`FsError`），不导入 `SubprocessError`/`Win32Error`/
   `HarnessError`；ARCHITECTURE 错误码表与上游无冲突，新增码不进入本表范围。
   `088d1f3b04` 的唯一可观察差异：插件的无码 Error 不再被 tool-bash 包成
   `SUBPROCESS_SPAWN_FAILED`，消息原样到达模型，无需适配。两处既有措辞观察
   （非 alpha.3 引入）：错误码表头"FsError"覆盖了两个实为 HarnessError 的码；
   `FS_OUTSIDE_DISTRO` 是插件自造码，不在 peer 词表（行为正确，仅措辞可精确）。
2. **已兼容**。插件从未依赖"读 Git 布局"授权（rc.5 的 policy 已无自动发现）；
   三个授权消费点共用 `effectiveWritableRoots`（行配置 +
   `policy.additionalWritableRoots`），与 alpha.3 `resolve` 签名兼容。
   parity 缺口：`sandbox-policy-git` 的 win32 门禁（前提"Windows 进程约束忽略
   额外可写根"对本插件的 distro bwrap 不成立）使 Windows+WSL 会话拿不到
   alpha.3 的自动共享 Git 目录授权；可选经 `registerWritableRoot` 镜像，喂给
   既有 P0.1 跟踪项。真机 enter_worktree 行为未验证（源码推得）。
3. **无影响；本条原影响断言纠正**。插件不处理 `sandbox_permissions`（src 零
   命中），`sandbox-provider` 无升级重试路径；升级审批完全在宿主工具层，插件
   只消费解析好的 `sandboxPolicy`。弱请求变 no-op 后按同一 policy 再次约束，
   失败分类与提示仍正确；测试无相关断言需更新。
4. **已兼容**。alpha.3 `ToolsService.register(tool)` 仍在
   （`packages/core/tools/src/index.ts:166`），`INVALID_TOOL_COMPOSITION` 只约束
   根注册表自身；插件两处 `register` 均无 `when`，不用已移除 API。
   `working_directory`/`wsl_doctor` 在 alpha.3 会话可调用（live 验证）。
   组合启动真机探针仍待（需关闭 Harness）。
5. **无影响**。两工具 schema 与 `execute` 消费一致，无 `sandbox_permissions`
   参数；宿主在配对/审批前拒绝未声明参数，不触及插件声明面。
6. **真实缺口（当前默认组合无消费方，不阻塞）**。`FileSystem.writeBytes` 基类
   默认 `FS_IO_ERROR` 拒绝（`packages/fs/fs/src/index.ts:309`），插件 WSL
   provider 未实现，继承拒绝；当前消费方为 experimental im tools 与 ssh
   helper，tool-fs 文本写不受影响。`write`+`apply_patch` 在 WSL 工作区 live
   探针通过（preset-wsl 的 `tool-fs` 行无 `applyPatch` 键，随 `edit` 默认开启）。
   适配项见 §7。
7. **契约张力，需裁决**。`ed30d274f1` 移除模型面 `working_directory` 包
   （`git ls-files` 为空），`workingDirectory.set()` 提交 `workspace-root/change`
   移动写边界；插件 `wsl-cwd-prompt-tool` 复活该工具并把模型 `cd` 传入 `set()`
   ——模型可由此移动工作区写边界，偏离上游"工作区只经 Host 操作移动"
   契约。保留（文档化偏离）/移除/适配，见 §7 裁决项。
8. **无直接影响**。插件 `dependencies`/`optionalDependencies` 为空，dsh-* 仅在
   peer/dev 声明——按指南 bundle 行解析不变（profile 副本或 dsh 自带）。
   组合启动真机探针仍待。
9. **无影响**。只改 apps/cli 的 `--patch` overlay 重载，开发工作流；仓库文档
   未依赖该行为。

## 3. Client 接缝（状态：已核对 2026-12-01）

影响 `client.js`、status、picker 的渲染面；验证入口 `pnpm run test:browser`。

1. **React 19**（首发 alpha.3，PR #9217，指南 `react-19-client-runtime`）。
2. **Client 包动态插件化 + `/client` 子路径导出**（首发 alpha.3，
   PR #9451 等，指南 `client-packages-dynamic-plugins`）：模块表、
   包内 chunk 依赖（`28dfa06cca`）、依赖样式表发布、slot 根上的包样式
   作用域（`897ab671f6`）；`ui-slots` 增强改走 `/client`（`1018cdd66d`）。
3. **alpha.2 UI 破坏性指南批量**：`hoc-slot-children-outlet`、
   `slot-class-name-props`、`responsive-standard-props`、`list-item-roots`、
   `factory-content-roots`、`general-settings-group-slots`。
4. **locale 覆盖门禁**（首发 0.2.2-alpha.2，`ed783066e6`、`84edeadc2b`，
   新增 es/fr/de/ru/pt）：上游门禁收紧；本插件 locale 元数据覆盖需对照
   （本仓库已有 `test/locales-examples.test.mjs`）。

### 核对结论（2026-12-01）

四条全部**无影响/已兼容**，无必需适配项。`pnpm run test:browser` 15/15 PASS；
`test/client.test.mjs` + `test/locales-examples.test.mjs` + `test/status.test.mjs`
27/27 PASS。

1. React 19：`client.js` 经 loader 取宿主 React，仅用稳定 hooks API，已移除
   API 零命中；无 react peer，指南类型迁移项不适用。可选：devDeps react
   19.1.1→19.3.x（仅测试保真度）。
2. /client 动态插件化：`./client` 导出与 `__ModuleLoader__` 注册形状已匹配新
   契约；无包内 chunk/样式表/isolation opt-in，三提交不触及；无 ui-slots
   类型增强。
3. alpha.2 UI 六指南：逐条零命中（无 hoc/className/responsive/factory/settings
   依赖；list slot 输出为自有内联样式根，无结构依赖）。真实宿主渲染器的
   item-root 包裹未在隔离 harness 实测，真机 probe 未跑。
4. locale 门禁：仅上游仓库 CI glob 其自有 packages，不扫已安装插件；宿主运行时
   缺语言优雅回退英文，无 boot 失败。可选：补 es/fr/de/ru/pt/ja 元数据译文。

## 4. open-in-app：上游已再修复（状态：已核对 2026-12-01，记录已更新）

核对前 [UPSTREAM-OPEN-IN-APP](../UPSTREAM-OPEN-IN-APP.md) 停留在 2026-11-06，
记录 0.2.2-rc.1 丢失 `ELECTRON_RUN_AS_NODE` 清除逻辑的回归。上游 master
已于 2026-11-07 再修复：`a8ea5fcf81`（启动应用时丢弃继承的
`ELECTRON_RUN_AS_NODE`）+ 测试 `374ab6172a`，**首发 0.2.3-alpha.1**；
rc 线（含 rc.5）不含该修复。当前运行应用已在 alpha.3 线，随包
"Open in app" 预期恢复。本插件 `wsl-open-in-app` 桥不受影响。
核对结果（2026-12-01，原"重跑 probe 并更新记录"动作已完成）：`test/probe/open-in-app-patch.sh` PASS（桥已安装）；
安装 app.asar 字节级确认含新修复形态（`name.toUpperCase() !==
'ELECTRON_RUN_AS_NODE'`，应用版本 0.2.3-alpha.3），无旧 `delete env.` 形态。
**探针启发式过期**：脚本仍以 rc.5 时代字节串 `delete env.ELECTRON_RUN_AS_NODE`
判 upstream_fixed，在 alpha.3 误报"still fails"INFO（exit 0）；启发式更新列
§7。端到端启动未重测。[UPSTREAM-OPEN-IN-APP](../UPSTREAM-OPEN-IN-APP.md) 状态段
已于同日更新：flag 半部上游已解决（alpha.1+），WSL URI 半部仍开放（上游
resolver 无 vscode-remote/folder-uri 处理），插件桥仍是唯一 Remote-WSL 路径。

## 5. environments 家族发布归属（状态：已覆盖，仅补充）

environment / environment-local / environment-ssh / environment-ssh-config
四包（PR #7840，merge `3f5fdd5a2f`）与 runner 句柄变更（PR #9339，
`61060fc11d`）均首发 alpha.3。契约核对以
[ENVIRONMENT-WSL-REFACTOR §2](../ENVIRONMENT-WSL-REFACTOR.zh.md) 为准
（2026-11-30 已核对，与本节一致）；Layer B 推进按
[NEXT-STEPS-PLAN](../NEXT-STEPS-PLAN.zh.md) P1/P2，无新增适配项。

## 6. 建议核对顺序

1. 组合启动探针：app-boot #9038 + 作用域工具注册表（§2.4、§2.8）。
   ——代码级核对完成；真机探针待（需关闭 Harness）。
2. sandbox 面：weaker-mode no-op、错误码分类、worktree 授权
   （§2.1–§2.3）。——已核对（结论见 §2）；enter_worktree 真机待。
3. fs 写路径：`writeBytes`、`apply_patch` 路由（§2.6）。——已核对；
   `writeBytes` 缺口列 §7。
4. Client 渲染：`pnpm run test:browser`（§3）。——15/15 PASS（2026-12-01）。
5. open-in-app probe 重跑（§4）。——已跑（PASS）；启发式过期误报，
   端到端启动未重测。

周度 `peer-canary` 照常；本简报不替代 [PEER-PARITY](../PEER-PARITY.md)
delta 与 peer bump 决策。

## 7. 适配与裁决项清单（2026-12-01 核对产出）

代码适配未执行；执行计划见
[2026-12-01 alpha.3 适配执行计划](../superpowers/plans/2026-12-01-alpha3-adaptation.md)
（已裁决：项 2 移除替换工具行；全部可选/维护项纳入）。

**缺口/契约项（按 P0.1 安排）**

1. `writeBytes`：WSL provider 继承基类 `FS_IO_ERROR` 拒绝（§2.6）。实现
   `wsl-filesystem` 字节写与 `fs-routing` 委托（agent 字节写路径），挂测试。
   当前默认组合无消费方，不阻塞。**已执行（2026-12-01，计划 W3）**：
   纯宿主侧编排（传输已字节安全），substrate/围栏/路由三层 + 单测。
2. `working_directory` 契约裁决（§2.7）：上游已移除模型面工具，`set()` 移动
   工作区写边界；插件复活该工具。**已裁决（2026-12-01）：移除替换工具行**，
   对齐 Host-only 契约。**已执行（2026-12-01，计划 W4）**。
3. open-in-app 探针启发式（§4）：`test/probe/open-in-app-patch.sh` 增加新
   filter 形态检测；顺带刷新 `cordis.patch.yml` `wsl-open-in-app` 行注释的
   过期"remains broken"措辞。**已执行（2026-12-01，计划 W1）**。

**可选对齐（非阻塞）**

4. linked worktree gitdir 授权 parity（§2.2）：可选经 `registerWritableRoot`
   在 distro 侧镜像共享 Git 目录授权，或维持文档化的操作员 `writableRoots`
   模型；喂给既有 P0.1 跟踪项。**已执行（2026-12-01，计划 W7）**：
   `wsl-worktree-grants` 行，真机 enter_worktree 验证归 G1。
5. devDeps react/react-dom 19.1.1→19.3.x（§3.1，仅测试保真度）。
6. locale/ 补 es/fr/de/ru/pt/ja 元数据译文（§3.4）。
7. ARCHITECTURE 错误码表措辞（§2.1）：表头"FsError"覆盖两个 HarnessError 码；
   `FS_OUTSIDE_DISTRO` 插件自造码标注。

**维护/真机待办**

8. PEER-PARITY 完整重走：alpha.3 delta 抽核已记录（字符串存活、1035→1050 行，
   见该文件 2026-12-01 节），行引用未重锚，pack tarball 字节对拍待做。
   **已执行（2026-12-01，计划 W8）**：tarball sha512 对 integrity、全表行锚
   重定、分歧复核，见 PEER-PARITY 重走节。
9. 真机探针（需关闭 Harness，会话内不可跑）：组合启动（§2.4/§2.8）、
   enter_worktree（§2.2）、open-in-app 端到端启动（§4）、闭合探针套件 19 项。
   **套件与 enter_worktree 已通过（2026-12-01）**：第四轮 FULL PASS 19/19，
   W7 授权真机核验 PASS，见
   [G1 记录](../superpowers/probe-runs/2026-12-01-alpha3-adaptation-g1.md)；
   open-in-app 端到端已核验（随包项启动正常、开 UNC 文件夹；插件项落
   Remote-WSL）——G1 全部通过。

## 参考

- 上游升级指南目录：<https://github.com/deepseek-ai/deepseek-harness/tree/master/docs/upgrade-guide>
- environment 决策记录：<https://github.com/deepseek-ai/deepseek-harness/blob/master/.agents/notes/implemented/architecture/2026-11-04-environment.zh.md>、
  <https://github.com/deepseek-ai/deepseek-harness/blob/master/.agents/notes/implemented/architecture/2026-11-23-environment-transport-process-ownership.zh.md>、
  <https://github.com/deepseek-ai/deepseek-harness/blob/master/.agents/notes/implemented/architecture/2026-11-26-environment-runner-selects-handle.zh.md>
- 上游 release：[dsh-v0.2.3-alpha.3](https://github.com/deepseek-ai/deepseek-harness/releases/tag/dsh-v0.2.3-alpha.3)
- 本文 commit 短哈希均指上游 `deepseek-ai/deepseek-harness` master 历史，
  首发版本以 `git tag --contains` 核对（2026-12-01）。
