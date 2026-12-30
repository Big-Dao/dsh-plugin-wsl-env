# WSL 宿主注册表：统一「是否 WSL 宿主 / 哪个发行版」的判定

日期：2026-12-30 · 分支：`feat-wsl-host-registry` · 状态：设计已与维护者逐节确认，待实施

属于「WSL 插件特性完善」的子项目 A；B「Layer B skill 目录（去重优先级 + 宿主 watch）」与 C「fork PR Windows CI 覆盖」各自独立成文。

## 1. 背景与问题

`environment-wsl` 行注册执行宿主时，只在 **confined** 的情况下给 handle 打标记（`markConfinedWslEnvironment`）。于是：

- 自定义 handle（`handle: my-distro`）在外层 `danger-full-access` 下没有任何记录可查，`wsl-host-skills`、`run-code-guard`、`ptc-runtime-wsl`、`lsp-fs-wsl` 全部识别不出它是 WSL 宿主。
- 「这是不是 WSL 宿主」的判定在 `src/` 里有 4 份变体（上述四个模块各写一遍，逻辑略有出入），外加 6 处裸 `wsl-` 正则（`remote-terminal`、`remote-workspace-entry-route` ×3、`workspace-migration`、`run-code-guard` ×2）。
- 发行版名靠切 `wsl-` 前缀推导（`distroFromWslHandle`），自定义 handle 推不出。`remote-workspace-entry-route` 的 `distroOf` 更让 `displayName` 优先于前缀——而 `displayName` 可以是任意展示名（如「我的 Ubuntu」），此时会拿展示名去开终端。
- `wsl-host-skills` 对没有 `/mnt/<盘符>` 映射的宿主 skill 根静默跳过，会话只看到目录里的无声缺口。

## 2. 目标与非目标

**目标**

1. 每个 WSL handle（不论是否 confined）都登记 `handle → distro`。
2. 一个共享查询替换全部 4 份判定函数与 6 处裸正则。
3. 自定义 handle 在所有消费点完整可用：既识别得出，也解析得出发行版。
4. 无映射根在会话里可见（preflight 提示），同时记一条 warn 日志。

**非目标**

- 不改 `wsl-doctor-tool` 的「是否 confined」语义（它在回答另一个问题，已有 `isConfinedWslHandle`）。
- 不改上游 `execHosts` 契约。
- 不引入 cordis 服务。
- 不做 Layer B 目录去重与 watch（子项目 B），不改 CI（子项目 C）。

## 3. 方案选择记录

| 方案 | 结论 | 理由 |
|---|---|---|
| 一：扩展仓库现有的 symbol 注册表模式 | **采纳** | 与 `CONFINED_HANDLES_SYMBOL` 同一惯用法，零新概念；注册表未挂载时回退前缀约定，零回归 |
| 二：插件自有 cordis 服务 `wslHosts` | 否 | 8 个调用点要改成 inject 作用域并处理挂载顺序，以降风险为目标的重构反而扩大爆炸半径 |
| 三：把 WSL 身份标在 `execHosts` 注册条目上 | 否 | 上游 `ExecHostInfo` 是封闭类型 `{ handle, displayName }`，`list()` 快照也只暴露这两个字段，走通必须先推上游改契约 |

## 4. 架构与组件

### 4.1 注册表（写入侧，[environment-watch.ts](../../../src/environment-watch.ts)）

与现有 confined map 并排，完全复用其模式（`unwrapCordisTarget` + `defineProperty` + 引用计数 + 空 Map 自删）：

- `WSL_HOSTS_SYMBOL = Symbol.for("dsh-plugin-wsl-env.wslHosts")` → `Map<handle, { distro: string }>`。
- `registerWslHost(execHosts, handle, distro): () => void` —— 返回释放器，语义同 `addConfinedHandle`。
- 现有 `CONFINED_HANDLES_SYMBOL` / `markConfinedWslEnvironment` / `isConfinedWslHandle` / `environmentSnapshot` **原样保留**。

### 4.2 写入点（[environment-wsl.ts](../../../src/environment-wsl.ts) `apply`）

在同一个 `ctx.effect` 内、`execHosts.register(...)` 之后**无条件**调用 `registerWslHost(execHosts, handleName, distro)`；dispose 时一并释放。confined 标记仍按原条件单独维护。

### 4.3 查询侧（新建 `src/wsl-hosts.ts`，纯模块）

只依赖 `Context` 类型，与 `paths.ts` 同级，不是 cordis 行。

- `isWslHost(ctx, handle): boolean` —— 注册表命中 → true；否则 confined 标记命中 → true；否则回退 `/^wsl-/i`。回退保证 `environment-wsl` 行被禁用时行为与今天一致。
- 发行版解析不新造函数：既有的 `provider-common.resolveExecHostDistro(ctx, handle)`（7 处调用共用）改为**注册表优先**，再退 displayName 启发式、再退 `distroFromWslHandle`。新模块只导出注册表读取 `wslHostDistro(ctx, handle)`（仅注册表，未命中 → undefined）供其调用。

> 实施计划阶段的精炼（已与设计意图一致）：`isWslHost` 的回退还包含 confined 标记——它是所有旧谓词的严格超集，保证任何只打 confined 标记的旧夹具零回归。
- `wslHostHandles(ctx): string[]` —— 注册表全部 handle ∪ `execHosts.list()` 中前缀匹配的条目。

所有读取经 `unwrapCordisTarget`；`ctx.get("execHosts")` 为空时三个查询分别退化为前缀 / 前缀 / 空数组。

## 5. 消费点改造

数据流：`environment-wsl.apply` → `registerWslHost` → `execHosts` 上的 symbol Map → 各消费点经 `wsl-hosts.ts` 读取 → 未挂载时回退前缀约定。

| # | 位置 | 现状 | 改为 |
|---|---|---|---|
| 1 | `lsp-fs-wsl.ts` `isWslHost` | 前缀 ∥ confined | 删除，`import { isWslHost }` |
| 2 | `lsp-fs-wsl.ts` `resolveDistro` | displayName 启发式 → 切前缀 | `distroForHandle(this.ctx, handle) ?? 原链` |
| 3 | `ptc-runtime-wsl.ts` `isWslHostId` | 前缀 ∥ confined | 删除，用共享 `isWslHost` |
| 4 | `run-code-guard.ts` 内部 lambda 默认值 | `/^wsl-/` | 默认改为共享 `isWslHost(ctx, ·)`；`options.isWslHost` 注入缝保留 |
| 5 | `run-code-guard.ts` 显式 host 分支 | 裸 `/^wsl-/` | `isWslHost(ctx, explicitHostId)` |
| 6 | `run-code-guard.ts` `isWslHostHandle` | 前缀 ∥ confined ∥ 远程映射 | `isWslHost(ctx, hostId) ∥ (mapped.host === hostId && isWslHost(ctx, mapped.host))`，特有的远程工作区来源保留 |
| 7 | `remote-terminal.ts` `distroFromWslHandle` | 纯函数切前缀 | **保留**作为纯回退，`distroForHandle` 内部调用它；无 ctx 的纯调用点不动 |
| 8 | `remote-workspace-entry-route.ts` 宿主筛选 | 前缀过滤 `list()` | `wslHostHandles(ctx)` |
| 9 | `remote-workspace-entry-route.ts` `distroOf` 及两处裸正则 | displayName → 前缀 | `distroForHandle(ctx, host) ?? displayName`；裸正则 → `isWslHost(ctx, …)` |
| 10 | `workspace-migration.ts` `hasWslHost` | `some(前缀)` | `wslHostHandles(ctx).length > 0` |
| 11 | `provider-common.ts` `resolveExecHostDistro` | displayName → 切前缀 | `wslHostDistro(ctx, h) ?? displayName ?? distroFromWslHandle(h)`——发行版解析的单一来源，7 处调用自动受益 |
| 12 | `wsl-host-handle.ts` `resolveWslHostHandle` | 非 `wsl-` 形状一律 `invalid` | 已注册的任意形状 handle 可解析；形状检查只对未注册名生效 |
| 13 | `run-code-guard.ts` `resolveWslDistroForHost` | 第三份 displayName → 前缀链 | 删除，改调 `resolveExecHostDistro` |

`wsl-host-skills.ts` 的 `defaultIsWslHost` 同样删除改用共享版，`HostUserSkillsOptions.isWslHost` 测试缝保留。

#11–#13 为编写实施计划时核出的遗漏：它们是「发行版名从哪来」与「handle 形状是否合法」的既有枢纽，不改则自定义 handle 在 `sandbox-provider`、`wsl-filesystem`、`wsl-shell`、`wsl-worktree-service` 等处仍会解析错发行版。已知边界：`workspace-migration-plan.ts` 从 UNC 路径按 `wsl-${distro}` 请求 handle，自定义 handle 不会从 UNC 路径被发现。

**两个顺带的行为修正**：

- **#9 发行版名优先级**：注册表（配置的精确 distro）优先，`displayName` 退为第二。修正「展示名被当发行版名开终端」的潜在 bug。
- **#7 纯回退保留**：`distroFromWslHandle` 不删，它就是注册表未挂载时的行为，只是不再是主路径。

## 6. 无映射根提示

### 6.1 单一事实来源（[wsl-host-skills.ts](../../../src/wsl-host-skills.ts)）

把根推导抽成 `hostUserSkillRoots(env, home) → { dsh, agents }`，provider 自身也用它，杜绝两处算法漂移。再导出纯函数：

```ts
hostSkillRootMappingProblems(env, home?, exists = existsSync): string[]
// → ["<root> (no-wsl-mount-mapping)"] 仅当该根 (a) 在宿主上存在 且 (b) windowsToLinuxMount(root) === undefined
```

「存在才报」与 preflight 现有原则一致：缺失的根是「没有 skill」，不是故障。

### 6.2 两处消费

1. **Provider**：`createWslHostSkillsProvider` 构造时调用一次，对每个问题根 `logger.warn`（沿用现有 logger 隔离），不是每次查找重复。
2. **Preflight**（[preflight.ts](../../../src/preflight.ts)）：在 `skillRootProblems` 之后追加检查，门控条件是一个 `distroNative` 布尔值，接线为 **`!isLocalUnc && remoteDistro !== undefined`**——Layer B 会话头部里的 cwd 是一个 Windows 占位路径，须经 remote-workspace store 映射才能通过；裸 POSIX cwd 永远过不了这道 store 门。命中时 `announce(..., "warn", "wsl-preflight-skill-roots-mapping")`，文案说明该根在发行版无映射、本会话被跳过、请把 `DSH_HOME` / `DSH_AGENTS_HOME` 放到 Windows 盘符或使用默认 `%USERPROFILE%` 根。独立的 noticeName 避免与现有 skill-roots 通知互相覆盖。

## 7. 错误处理

| 情形 | 行为 |
|---|---|
| `execHosts` 不存在 / `ctx.get` 抛错 / `unwrapCordisTarget` 抛错 | 视为注册表未挂载：`isWslHost` → 前缀，`wslHostDistro` → undefined（前缀回退由调用方 `resolveExecHostDistro` 承担），`wslHostHandles` → `[]`。与今天完全一致 |
| `defineProperty` 失败（服务对象不可扩展） | `registerWslHost` 返回空释放器；`environment-wsl` 记一条 warn，说明消费者退回前缀约定 |
| 同一 handle 被两行重复注册 | 引用计数 +1，distro 以最后一次写入为准（上游 `register` 本身大概率先拒绝重复 handle） |
| `ptc-runtime-wsl` 原 `isWslHostId` 无 try/catch | 共享版自带，严格更健壮 |
| 注册表命中 vs 前缀 | 注册表优先：自定义 handle 的精确 distro 胜过任何推导，前缀只在无记录时兜底 |

## 8. 测试

**新增 `test/wsl-hosts.test.mjs`**（纯模块）：

- 注册表引用计数：注册 → 释放 → Map 自删；两行同 handle 计 2、释放一次仍在。
- `isWslHost`：自定义 handle 注册后为 true；未挂载时回退前缀；`ctx.get` 抛错 → 回退。
- `distroForHandle`：注册表精确 distro 优先于前缀推导；未知 handle → undefined。
- `wslHostHandles`：注册表 ∪ `list()` 前缀条目，自定义 handle 出现。
- 不可扩展的 `execHosts` → 空释放器，查询全部回退。

**red-before（修复必须带红过的测试）**：

- `test/environment-wsl.test.mjs`：`handle: "my-distro"` + `danger-full-access` → 仍被登记。
- 各消费点在现有测试文件追加「自定义 handle」用例：`remote-terminal`、`remote-workspace-entry-route`（含 **`displayName: "我的 Ubuntu"` 不再被当发行版名**）、`workspace-migration-*`、`run-code-guard`、`ptc-runtime-wsl`、`wsl-host-skills`（走默认谓词、不用注入缝）；`lsp-fs-wsl` 无专属文件 → 新建 `test/lsp-fs-wsl.test.mjs`。
- `test/wsl-host-skills.test.mjs`：`hostSkillRootMappingProblems` 三态（存在且无映射 → 报；缺失 → 不报；有映射 → 不报）；provider 构造时 warn 恰好一次，多次 `list()` 不重复。
- `test/preflight.test.mjs`：distro-native 会话 + 无映射根 → 以 `wsl-preflight-skill-roots-mapping` 名字 announce；Host 会话 → 不发该通知。

**门禁**：`pnpm test`、`pnpm run test:coverage`、`pnpm run test:red-before`，合并前手动 `workflow_dispatch` 一次 `ci.yml` 让 Windows leg 真跑（子项目 C 落地前的临时手段）。

## 9. 文档

| 文件 | 改动 |
|---|---|
| [ARCHITECTURE.md](../../ARCHITECTURE.md) / [ARCHITECTURE.zh.md](../../ARCHITECTURE.zh.md) | 布局清单加 `src/wsl-hosts.ts`（纯模块，不是 cordis 行）；`environment-watch` 描述补第二张 symbol 注册表 |
| [LIMITATIONS.md](../../LIMITATIONS.md) / [LIMITATIONS.zh.md](../../LIMITATIONS.zh.md) | wsl-host-skills 条目：补「自定义 handle 经注册表识别」；补「无映射根由 preflight 点名」 |
| [CONFIGURATION.md](../../CONFIGURATION.md) | `handle` 行：补「完全支持：所有消费点经插件注册表解析发行版」 |
| [REQUIREMENTS.zh.md](../../REQUIREMENTS.zh.md) | 新增 **R40**：WSL 宿主注册表（判定 + 发行版解析 + 无映射根提示），引用上述测试文件 |
| [CHANGELOG.md](../../../CHANGELOG.md) | `[Unreleased]`：`### Fixed` 两条（自定义 handle 处处可用、displayName 不再误作发行版名）；`### Added` 一条（无映射根会话提示） |

两份 README 不动（无用户可见的新配置键）。

## 10. 兼容性与回滚

- 注册表未挂载时三个查询的行为与今天逐一相同，这是零回归的保证。
- 行为变化仅三处，全部进 CHANGELOG：自定义 handle 被识别且可解析发行版；`distroOf` 优先级；无映射根提示。
- 无持久化状态：symbol Map 随进程生存，回滚即 revert 合并提交。

## 11. 实施顺序建议

1. `environment-watch.ts` 注册表 + `test/wsl-hosts.test.mjs` 对应的查询模块 `src/wsl-hosts.ts`。
2. `environment-wsl.ts` 写入点 + red-before 用例。
3. 消费点逐个切换（每点补用例），最后删 `distroFromWslHandle` 以外的重复谓词。
4. `wsl-host-skills.ts` 根推导抽取 + `hostSkillRootMappingProblems` + provider warn + preflight 门控。
5. `pnpm run build` 重新生成 `lib/`，跑全部门禁，更新文档与 CHANGELOG。
