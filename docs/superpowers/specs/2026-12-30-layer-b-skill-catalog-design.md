# Layer B skill 目录：同名优先级与宿主 watch

日期：2026-12-30 · 分支：`feat-layer-b-skill-catalog` · 状态：设计已与维护者逐节确认，待实施

「WSL 插件特性完善」的子项目 B。前置：子项目 A（WSL 宿主注册表，#197）与 #195 的 `wsl-host-skills` provider 已在 main。

## 1. 背景与问题

Layer B（`preset-wsl-exec-host`）会话的 skill 目录是两个来源的并集：

- **发行版根** `/home/<user>/.dsh/skills`、`~/.agents/skills`——上游 `skill-filesystem` 在 `hostIsOnlyMachine` 下通过 `discoverExecHostRoots` 到执行宿主上发现，`execHostHomeRoots` 给它们 source `user-dsh` / `user-agents`（rank 400 / 500）。
- **宿主根** `C:\Users\<user>\.dsh\skills`、`…\.agents\skills`——`wsl-host-skills` provider（#195）改标为同样的 source 与 rank。

两个问题（均已对照 `app.asar` 内的 `dsh-skill` 注册表与 `dsh-skill-filesystem` 源码核实）：

1. **同名平局由注册顺序暗中决定。** 注册表在同一层内按 `rank → providerOrder → localOrder` 排序，第一个赢，其余同名各记一条 warn（`skill "x" from user-agents ignored because a higher-priority skill already exists`）。上游 provider 先于插件 provider 注册，所以**发行版根今天就在赢同名**——与文档承诺「Layer B 用户 skill 取自 Windows 宿主」相反，且无文档、无测试。
2. **宿主 skill 变更直到重启都不可见。** 注册表缓存完整的收集结果（`collectCache`），只有 provider 调用 `control.invalidate()` 才失效。#195 把内层 provider 的 `watch` 设为 `false`，没有任何触发点；LIMITATIONS 里「每次查找重新读取」的说法不准确。

## 2. 目标与非目标

**目标**

1. 同名时**宿主根赢**，规则显式、可测、有文档。
2. 宿主 skill 目录的增删改在下一次目录收集时可见。
3. 纠正 LIMITATIONS 的不准确陈述，写明规则与边界。

**非目标**

- 不新增模块、配置键或 cordis 行；不改 `get()`/`list()` 门控与候选改标。
- 不 watch 发行版根（上游明确不 watch 执行宿主上的根）。
- 不做"推送到已打开的对话轮次"（注册表语义是下一次收集生效）。
- 不在 provider 内跨来源去重（需要知道另一个 provider 的结果，耦合越界）。
- 不把优先级做成配置（二元选择，无人需要调节）。

## 3. 方案选择记录

| 方案 | 结论 | 理由 |
|---|---|---|
| 一：rank 显式微调 + 打开上游 watch | **采纳** | 两处各一行改动；正确性可由整数 rank 论证；watch 是上游默认行为 |
| 二：在 provider 内按名字剔除重复 | 否 | 需跨 provider 知道发行版目录内容，要么耦合上游结果、要么在宿主侧越过执行宿主边界去扫发行版 home |
| 三：优先级做成配置项 | 否 | YAGNI |

## 4. 组件与数据流

改动全部落在 [wsl-host-skills.ts](../../../src/wsl-host-skills.ts)。

### 4.1 优先级常量（`relabelCandidate`）

```ts
const USER_DSH_RANK = 399;      // was 400
const USER_AGENTS_RANK = 499;   // was 500
```

**正确性论证**：注册表在 同一层 内按 `rank → providerOrder → localOrder` 取首个；rank 为整数，(399, 400) 与 (499, 500) 之间没有其他值，因此**唯一**被翻转的配对是「宿主 `.dsh` vs 发行版 `.dsh`」与「宿主 `.agents` vs 发行版 `.agents`」。project（100/200）、custom（300）、bundled、以及 `.dsh` 对 `.agents` 的跨根次序全部不变。

### 4.2 打开 watch（`createWslHostSkillsProvider` 构造内层 provider）

```ts
watch: true,   // was false — the upstream default
```

数据流：注册表 `collect` → 我们的 `list()` → `inner.list()` → 上游 `SkillWatchManager.observeRoots(customSkillDirs)` 用 chokidar 监听两个宿主目录（默认 200 ms 稳定阈值，不轮询）→ 目录变更 → `control.invalidate()`——与 `ctx.skills.registerProvider` 传给我们的 control 是同一对象 → 注册表 `invalidateCache()` 丢弃 `collectCache` → 下一次 `collect`（下一轮提示构建 / 下一次 skill 查找）重新 `list()` → 新目录可见。

### 4.3 不变的部分

`get()`/`list()` 门控、候选改标（`resourceBase.host`、`/mnt/<盘符>` 路径）、`hostUserSkillRoots`、`hostSkillRootMappingProblems` 与 preflight 提示全部原样。`innerCtx` 的 logger 隔离面已覆盖 `SkillWatchManager` 唯一使用的 `ctx.logger.warn`。

### 4.4 生命周期

内层 provider 的 `disposal` 绑定在同一 `control.signal` 上（上游在 `list()` 中 `this.disposal ??= this.watchManager.dispose()`），行释放时 chokidar 关闭；晚到的文件系统回调被上游 contain。

## 5. 错误处理与边界

| 情形 | 行为 |
|---|---|
| chokidar 监听失败（目录不可读、权限） | 上游捕获并 `ctx.logger.warn("skill-filesystem: failed to watch …")`——落到我们隔离过的 `logger.warn`，`list()` 不受影响；目录仍按无 watch 工作直到下次失效 |
| 变更后重新 `list()` 时根已不存在 | 上游「缺失的根 = 没有 skill，不是故障」：候选为空、`complete` 仍为 true |
| 变更在 `list()` 进行中到达 | `control.invalidate()` 幂等，注册表在当前收集后丢弃缓存 |
| 被淘汰的发行版同名副本 | 注册表记 warn（上游行为，数量与今天相同——被淘汰的一方从宿主换成发行版） |
| `DSH_HOME` / `DSH_AGENTS_HOME` 无映射 | 不变：构造时 warn 一次 + preflight 会话点名（子项目 A） |

**边界**（写入 LIMITATIONS）：

1. **发行版根不 watch**：发行版 `~/.agents/skills` 的变更仍要到下次失效或重启才可见。
2. **首次收集时不存在的宿主根不会被监听**：chokidar 只在 `observeRoots` 时对存在的目录建立监听；用户之后才创建该目录，要等到下一次失效（任何其他变更）或重启。桌面安装下 `.dsh/skills` 由应用创建、`.agents/skills` 在用户装过任何 skill 后即存在，实际很少触发。
3. **生效时机是「下一次收集」**：不是推送到已打开的对话轮次。

## 6. 测试

全部在 [wsl-host-skills.test.mjs](../../../test/wsl-host-skills.test.mjs) 内追加/修改。

**6a. rank**：现有用例 "exposes Windows host user skills…" 的 `rank` 断言 400/500 → 399/499；新增 `it("host roots outrank the distro's same-source roots by one rank step")` 断言 `399 < 400`、`499 < 500`、`499 > 400`，注释指向注册表的 `rank → providerOrder → localOrder` 规则。

**6b. watch（red-before 成立）**：真实临时目录 + `watch: true` + 计数型 `control.invalidate`；首次 `list()` 建立监听后写入一个新 `SKILL.md`，**轮询**等待 `invalidate` 被调用（上限 5 s，不用固定延迟）；再次 `list()` 看到新 skill。用例末尾 abort `control.signal` 让上游关闭 chokidar，`finally` 清理临时目录。chokidar 监听本地临时目录在 Linux/Windows runner 上都可靠（#196 的 `realpathSync.native` 规范化已保证路径一致）。在父提交上 `watch: false` → `invalidate` 恒为 0 → 红。

**6c. 门禁**：`pnpm test` 相关部分、`test:red-before`、`test:coverage`；合并前 PR 自身 CI 的 Windows leg（分支在 base 仓库，真跑）。

## 7. 文档

| 文件 | 改动 |
|---|---|
| [LIMITATIONS.md](../../LIMITATIONS.md) / [LIMITATIONS.zh.md](../../LIMITATIONS.zh.md) | wsl-host-skills 条目：纠正「每次查找重读」→「宿主目录经上游 chokidar 监听，变更在下一次目录收集（下一轮提示）生效」；写明同名规则「宿主根以低 1 的 rank 胜过发行版同源根；被淘汰的发行版副本由注册表记 warn」；三条边界 |
| [ARCHITECTURE.md](../../ARCHITECTURE.md) / [ARCHITECTURE.zh.md](../../ARCHITECTURE.zh.md) | 模块表 wsl-host-skills 行补「watched; host roots outrank same-source distro roots」 |
| [REQUIREMENTS.zh.md](../../REQUIREMENTS.zh.md) | **R41**：Layer B 同名优先级 + 宿主 watch，引用 `wsl-host-skills.test.mjs` |
| [CHANGELOG.md](../../../CHANGELOG.md) | `[Unreleased]`：`### Changed` 一条（同名时宿主赢，原为发行版因注册顺序赢）；`### Fixed` 一条（宿主 skill 变更实时可见，原需重启） |

CONFIGURATION 与两份 README 不动。

## 8. 兼容性与回滚

- 行为变化仅两处，均进 CHANGELOG：同名时胜方从发行版换成宿主；宿主 skill 变更从「重启可见」变为「下次收集可见」。
- 无持久化状态、无新配置；回滚即 revert 合并提交。
