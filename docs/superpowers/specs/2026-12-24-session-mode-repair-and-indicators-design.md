# 会话模式自动修复与类型提示设计

- 日期：2026-12-24
- 状态：已批准（2026-12-24）
- 关联设计：[Layer B default and migration](2026-12-24-layer-b-default-and-migration-design.md)
- 本设计修改此前 `docs/LIMITATIONS*.md` / `docs/MIGRATION*.md` 中“旧 pre-A 会话保持 standard、不自动改写”的限制：无效的旧会话改为在打开/解析时自动修复；有效的 A/B 会话和已批准的 access 模式仍然不改写。

## 1. 背景与问题

Layer B 默认和 A/B 工作区迁移已经落地：新的 WSL 工作区默认走 B，`wslWindowsWorkspaces` 中批准的 Windows 路径走 A，`windowsWorkspaces` 中显式批准 Windows 访问的 WSL 路径走 host。迁移逻辑不触碰普通会话的 preset，因此历史上在 WSL UNC 路径下以 `standard`（或没有 preset）创建、并且已经跨过第一次 turn 的会话，受 `agent-preset` 锁定影响仍然无法切到 A。实测 Windows DSH_HOME 的会话分布中有一族这样的旧会话（119 个 `standard` + WSL UNC），它们在打开后仍以 host 预设运行，出现环境不可用或 `GetNamedSecurityInfoW failed` 一类错误；B 占位路径下旧 `standard` 会话也有同样问题。

同时，用户无法从界面上分辨一个工作区/会话属于 B、A、Windows 本地、旧 pre-A、Windows 访问、已批准的 WSL-on-Windows，还是迁移失败/跳过/回滚状态；A/B 会话与工作区不一致时也没有标记。

需要把两个需求合并处理：

1. **旧会话无论如何要能打开并继续使用**：在旧会话被打开/解析时，按当前 cwd 自动修复到可运行的模式，保留会话 ID、历史、标题和 cwd，不能是只读或需要手工确认。
2. **所有类型的工作区和会话都要有常驻、醒目的类型提示**：包括正常类型、旧会话、迁移状态、A/B 不匹配和异常状态。

## 2. 目标与非目标

### 目标

- 按 cwd 和已批准的 access 设置，自动修复无效旧会话；有效的 A/B 会话（即使与工作区 A/B 不同）不做转换。
- 修复只追加正常的 `agent-preset/selected` 事件，不重写 session header、原始日志、会话 ID、标题、cwd 或历史。
- 给 Host 提供统一的工作区/会话分类和快照，Client 只消费这一份分类，不再自行推导一套 A/B/legacy 规则。
- 在所有现有插件插槽中显示类型：会话头、会话侧栏行、新建会话工作区控件、WSL 环境面板，另对需要关注的状态显示当前会话 banner。
- 显示完整类型、迁移状态、A/B 不匹配、转换来源和失败/不可用状态。
- 不批量修复未打开的会话；修复动作只在当前会话打开、解析或 prompt 路径发生。
- 保留现有的 access-mode 操作、preset-consent 流程、迁移 retry/rollback 操作和已批准的 Windows 访问/WSL-on-Windows 例外。

### 非目标

- 不修改 DSH 侧栏的工作区行 UI；DSH 当前没有 per-workspace-row 的插件插槽，工作区类型改由新建会话工作区 mark 和 WSL 面板明示。
- 不改写旧会话 header（DSH header 仍是历史创建时值），也不离线重写 session JSONL/zstd 文件。
- 不自动修复用户自定义 preset 的会话，不在一个运行中的 turn 中途切换环境。
- 不改动已经有效的 A/B 会话，即使它与所属工作区的 A/B 模式不同。
- 不把官方 Execution Host bundle 缺失伪装成可运行 B；没有 B target 时只显示明确状态，不造成错误转换。
- 不改变现有 preset 显示名和创建期 preset-consent 的语义。

## 3. 已确认的行为决策

这些是用户已经确认的决定：

1. 旧会话：**打开时自动转换**，保留 session ID、历史和标题，继续可用；不采用只读、手动确认或 fork/copy。
2. 旧 pre-A `standard` + WSL UNC 的目标是 A（`wsl`）；旧 B 占位 + `standard` 的目标是 B（`wsl-exec-host`）。
3. 类型标识范围：**所有类型始终可见**；异常/旧会话/失败状态使用更醒目的提示。
4. 插槽：会话头常驻 badge、会话侧栏行 mark、新建会话工作区 mark、WSL 环境面板类型总览、当前会话 banner。
5. 分类完整包含：工作区类型、会话类型、迁移状态、A/B 不匹配、转换来源（待转换/已转换/失败）。
6. 自动修复按 cwd 和 access 设置判定，只修无效会话；有效 A/B 的 workspace 不一致只标出，不转换。
7. 架构采用 **Host 统一分类 + Client 快照**（方案 A）。
8. `windowsWorkspaces`、`wslWindowsWorkspaces`、以及自定义 preset 保留为例外，不被自动修复逻辑覆盖。
9. 自动修复默认开启，但提供一个 kill switch；关闭时仍显示待修复类型，不做自动转换。
10. 修复只写一条正常的 `agent-preset/selected` 事件和一个小的类型转换审计记录；不改写 header/原始数据文件。

## 4. 类型模型

### 4.1 工作区类型

工作区类型由工作区默认环境的目录资源推导；这里的“主目录”是与现有迁移逻辑相同的主目录资源，全部目录都会被检查，多目录会额外带标签。

| key | 中文 | English | 含义 |
| --- | --- | --- | --- |
| `wsl-b` | WSL 标准（B） | WSL standard (B) | 主目录是官方 Execution Host 的 B 占位路径 |
| `wsl-a` | WSL 兼容（A） | WSL compatible (A) | 主目录是 WSL UNC 路径 |
| `windows` | Windows 本地 | Windows local | 主目录是 Windows 本地路径 |
| `mixed` | 混合目录 | Mixed folders | 同一工作区的多个目录跨越模式 |
| `unknown` | 未知 | Unknown | 目录资源缺失或无法分类 |

工作区标签：

| key | 中文 | English | 条件 |
| --- | --- | --- | --- |
| `multi-directory` | 多目录 | Multiple folders | 目录资源数量大于 1 |
| `windows-access` | Windows 访问 | Windows access | 主目录在 `windowsWorkspaces` 中，显式选择 host（9p）访问 |
| `wsl-on-windows` | WSL-on-Windows 已批准 | WSL-on-Windows approved | 主目录在 `wslWindowsWorkspaces` 中，显式批准 WSL |
| `bundle-unavailable` | B 不可用 | B unavailable | 工作区为 B 且官方 Execution Host bundle 不可用 |

多目录规则：全部目录同一类别时保留该类并加 `multi-directory`；跨类别时工作区类型为 `mixed`。`mixed` 工作区仍按 journal 记录迁移状态，但不做 A/B 会话不匹配判断（因为无法用一个工作区类型比较）。

### 4.2 迁移状态

迁移状态复用现有 workspace migration journal 作为唯一来源；没有 journal 项时按下表推导。`officialBundleAvailable` 取自现有 workspace migration 服务。

| 状态 | 中文 | 条件 |
| --- | --- | --- |
| `migrated` | 已迁移 | journal 有 `migrated` 项 |
| `skipped` | 迁移跳过 | journal 有 `skipped` 项 |
| `failed` | 迁移失败 | journal 有 `failed` 项 |
| `rolledBack` | 已回滚 | journal 有 `rolledBack` 项 |
| `pending` | 迁移待处理 | journal 有 `pending` 项 |
| `not-needed` | 默认 B（无需迁移） | B 工作区且没有 journal 记录 |
| `no-record` | A 兼容（无迁移记录） | A/混合工作区且没有 journal 记录 |
| `not-applicable` | 不适用 | Windows 工作区且没有 journal 记录 |

B 工作区在官方 bundle 不可用时仍保留其工作区类型，但带 `bundle-unavailable`，不把 B 误报成 A。

### 4.3 会话类型

会话类型由当前有效 preset、cwd、access 设置和 workspace 关系推导。当前有效 preset 取 session projection 里的 `agentPreset`（含默认/未记录时的 registry 默认）；原始 header preset 仅用于 provenance 和转换审计。

| key | 中文 | English | 含义 |
| --- | --- | --- | --- |
| `wsl-b` | WSL 标准（B） | WSL standard (B) | 当前有效模式为 B |
| `wsl-a` | WSL 兼容（A） | WSL compatible (A) | 当前有效模式为 A |
| `legacy-wsl-a` | 旧会话 → A（待转换） | Legacy session → A (pending) | 当前为 host 模式（含默认 host），cwd 需要 A |
| `legacy-wsl-b` | 旧会话 → B（待转换） | Legacy session → B (pending) | 当前为 host 模式（含默认 host），cwd 需要 B |
| `invalid` | 模式需修复 | Mode needs repair | 当前为显式 A/B 等已知模式但不适用于 cwd；host（含默认 host）在 WSL cwd 上归入 `legacy-*`；`repair.target` 给出目标 |
| `windows-access` | Windows 访问（9p） | Windows access (9p) | WSL UNC 路径在 `windowsWorkspaces` 中，当前为 host |
| `wsl-on-windows` | WSL 兼容（Windows 路径） | WSL compatible (Windows path) | Windows 路径在 `wslWindowsWorkspaces` 中，当前为 A |
| `windows` | Windows 本地 | Windows local | Windows 本地路径，当前为 host |
| `other` | 其他预设 | Other preset | 当前为插件未管理的自定义 preset（tooltip 显示 preset id） |
| `unknown` | 未归属/未知 | Unassigned / unknown | cwd 或 preset 无法识别；没有 workspace 时仍按 cwd 分类，但不做不匹配；不自动修复 |

修复成功后，会话类型变为目标模式对应的类型（A → `wsl-a`，B → `wsl-b`，host → `windows`/`windows-access`），`repair.state` 为 `converted`，`repair.from` 记录来源，UI 用标签后缀或附加标记保留“旧会话已转”的来源。修复失败/目标不可用时，保留当前类型并相应标记 `invalid`/`legacy-*` 与 `repair.state`。

### 4.4 修复状态

会话条目带一个 `repair` 对象：

- `needed`：按策略是否需要修复。
- `target`：`wsl-a`、`wsl-b`、`host`，或缺失。
- `state`：`none`、`pending`、`running`、`converted`、`failed`。
- `from`：原始 preset id（如果有）。
- `at`：转换时间（ISO 字符串）。
- `reason`：失败/待处理的可读原因；不包含消息内容。

`repairLegacySessions`（Host 配置；快照中的 `autoRepair` 是它的只读投影）关闭时，状态可以仍为 `pending`，但不会进入修复；UI 显示“自动修复已关闭”。

### 4.5 A/B 不匹配

只对当前有效模式为 A 或 B 的会话与单一 A/B 工作区比较：

- `A 会话 · B 工作区（不匹配）`：`session.type = wsl-a`（或修复后 A）且 `workspace.mode = wsl-b`。
- `B 会话 · A 工作区（不匹配）`：`session.type = wsl-b` 且 `workspace.mode = wsl-a`。
- `windows-access`、`wsl-on-windows`、Windows 本地、`legacy-*`、`invalid`、`mixed`、`unknown` 不参与不匹配判断。

不匹配不是“无效会话”，不做转换；它只是显示关系。目标修复完成后的旧 A 会话如果位于 B 工作区，会显示 A/B 不匹配，而不是转成 B。

### 4.6 类型规则（允许模式与修复目标）

仅对标准 host（registry host preset）、A（`wsl`）、B（`wsl-exec-host`）三种已知模式应用自动修复；自定义 preset 一律不自动修复。无 preset/未记录按 registry 默认/当前有效 composition 判定，不能假定一定是 host。

| cwd / access 条件 | 有效模式 | 无效已知模式 → 修复目标 |
| --- | --- | --- |
| 普通 WSL UNC | A | host、B → A |
| WSL UNC 在 `windowsWorkspaces` | host、A | B → host |
| B 占位路径 | B（需要官方 bundle） | host、A → B（仅当 B 可用时） |
| Windows 本地（未批准 WSL） | host | A、B → host |
| Windows 本地在 `wslWindowsWorkspaces` | host、A | B → A |
| 未知 cwd、自定义 preset、未知工作区 | — | 不修复 |

补充规则：

- `windowsWorkspaces` 的 WSL UNC 路径上，旧的 host 和 A 都保持原样（A 会被标记为 A，并带工作区 `windows-access` 标签）；只有无效 B 会被转为 host。
- `wslWindowsWorkspaces` 的 Windows 路径上，旧的 host 和 A 都保持原样；无效 B 转 A。
- B 占位路径的修复目标需要 `officialBundleAvailable` 且 B preset 已注册；否则不转换，显示 `B 不可用`（或该会话的 `repair.state = failed/pending`），当前 host 会话仍可打开。
- 目标预设缺失、修复失败或运行中都不能阻塞会话打开；保留当前 agent 并显示错误提示，下次打开重试。
- 运行中的 turn 不切换环境；只有空闲会话在新打开/prompt 之前修复。
- 没有 workspace 成员关系的会话仍按 cwd 分类，但不做不匹配，迁移状态显示为无工作区。

## 5. Host 架构

### 5.1 新增模块与服务

新增 Host 模块：

- `src/session-mode-policy.ts`：纯策略/分类。输入 cwd、当前有效 preset、原始 preset、access 列表、workspace/迁移信息；输出允许模式、修复目标、类型 key、标签、不匹配和待修复状态。
- `src/session-modes-state.ts`：转换审计持久化（见 5.5）。
- `src/session-modes.ts`：Host 服务 `sessionModes`，负责快照、修复入口、resolve 包装和事件协调。
- `src/session-modes-route.ts`：新 HTTP 路由。
- `src/auto-preset.ts`：增加共享的 access policy 服务；修掉与新修复路径的重复提示/重复转换。
- `src/cordis.patch.yml`、包导出和类型声明：挂载新服务/路由和配置。

新增服务/路由：服务名 `sessionModes`，行 id `wsl-session-modes` 与 `wsl-session-modes-route`；配置：

```yaml
- id: wsl-session-modes
  name: dsh-plugin-wsl-env/session-modes
  config:
    repairLegacySessions: true
```

`repairLegacySessions` 是 kill switch，默认 `true`。关闭时 Host 不自动修复、Client 不自动触发；类型仍显示，banner 显示自动修复已关闭。`auto-preset` 行继续拥有 `windowsWorkspaces`/`wslWindowsWorkspaces` 配置；它提供一个只读的 `wslAccessPolicy` 服务供新服务消费，避免维护第二份列表。

访问策略服务接口固定为：

- `windowsWorkspaces(): readonly string[]`
- `wslWindowsWorkspaces(): readonly string[]`
- `wslPresetId(): string`
- `hostPresetId(): string | undefined`

Client 在 `auto-preset` settings namespace 变化时刷新模式快照。若该服务缺失（例如操作员禁用了 auto-preset），新服务仍可使用基本分类，但 `policyAvailable = false` 且**不做自动修复**，避免在不知道 access 例外时误覆盖会话；UI 显示策略不可用提示。快照的 `autoRepair` 字段是 `repairLegacySessions` 配置的只读投影，供 Client 决定是否自动触发 repair。

`session-modes` 读取 `workspaceMigration` 服务的 status（`officialBundleAvailable` 和 journal）、`sessionController`、`agentPresets`、`sessionQuery`；使用 `ctx.get("wslAccessPolicy")` 的可选读取。如果某个必需的 Host 服务不可用，服务应降级为不可用/只读状态，而不是导致插件加载失败。`wslAccessPolicy` 缺失时不能猜测 access 例外：与 access 相关的 windows-access/wsl-on-windows/WSL 路径分类标为 unresolved（Client 显示策略不可用），只显示不依赖 access 的 base 类型，并禁用自动修复。

### 5.2 快照数据源与刷新

快照只做分类，**绝不触发修复**。数据来源：

- 工作区：`workspaceRegistry` 的工作区资源；主目录/所有目录用于模式与多目录标签；workspace session membership 用于挂载会话和 workspace 迁移状态。
- 迁移：现有 `workspaceMigration` 服务的 journal 和 `officialBundleAvailable`；不在新模块重复保存迁移状态。
- 会话：现有 Host session list/projection 数据中的有效 `agentPreset`、cwd、origin/父子关系和 session header 的原始 preset；可用的批量 list 优先，避免为快照读取每个 session 的日志。
- 转换：`session-mode-conversions.json` 审计中的最近状态和来源。
- 访问策略：通过 `wslAccessPolicy` 的当前 getter 读取；快照每次请求都按当前 access 列表重新判定，不用过期缓存掩盖 access 变化。

Host 服务可按 session/workspace 事实做缓存并共享进行中的计算；在 session 变化、agent preset 选择、workspace 变化、修复完成、迁移 journal 变化时使相关缓存失效。访问策略变化由当前 getter + Client 刷新覆盖。快照包含 revision，只有内容变化时变化；生成时间仅用于诊断。

快照响应（`GET`）：

```json
{
  "ok": true,
  "version": 1,
  "revision": "2026-12-24T12:00:00.000Z:12",
  "generatedAt": "2026-12-24T12:00:00.000Z",
  "officialBundleAvailable": true,
  "autoRepair": true,
  "policyAvailable": true,
  "workspaces": [
    {
      "workspaceId": "ws-1",
      "title": "project",
      "mode": "wsl-b",
      "tags": ["multi-directory"],
      "migration": { "state": "migrated", "reason": "migrated at 2026-12-01" },
      "sessionCount": 12
    }
  ],
  "sessions": [
    {
      "sessionId": "session-1",
      "workspaceId": "ws-1",
      "workspaceMode": "wsl-b",
      "workspaceMigration": { "state": "migrated", "reason": "migrated at 2026-12-01" },
      "type": "legacy-wsl-a",
      "preset": "standard",
      "mismatch": false,
      "repair": {
        "needed": true,
        "target": "wsl-a",
        "state": "pending",
        "from": "standard"
      }
    }
  ]
}
```

字段说明：

- `type` 是 4.3 的类型 key；`preset` 是当前有效 preset id（可缺省）；原始 header preset 放在 `repair.from`/审计中。
- `workspaceMode` 是会话所属工作区类型（没有 workspace 时缺省）；`workspaceMigration` 是该 workspace 的迁移状态（没有 workspace 时缺省）。
- `repair.state = converted` 时 `repair.from` 保留旧 preset；`at` 来自审计。
- 路由只返回当前 owner 可见的 session/workspace，和现有 routes 的权限方式一致。
- `workspaces` 包含所有可见工作区；`sessions` 包含所有可见会话，Client 据此渲染侧栏会话行，不需要为每个会话再发一次请求。

### 5.3 旧会话修复入口

Host 在 `sessionController.agents` 上安装 HMR 安全的包装，复用 auto-preset 已有的方法栈风格：

1. **冷会话/解析路径**：包装 `resolveAgent` 和 `resolveObservedAgent`。当策略判断需要修复且会话空闲时，在组装 agent 前给原始 observation 的目标 projection（`agentPreset`）替换为预期 preset，让 session controller 以正确环境组装；之后追加正常 `agent-preset/selected` 事件并写审计。这样第一条消息/工具调用就从正确的环境开始。
2. **已存在空闲 agent**：使用 agent preset registry 的重组接口把空闲 agent 换到目标 preset，再追加事件；不更改 session header。
3. **运行中的会话**：不切换；返回忙碌状态。用户再次打开/空闲后重试。
4. **打开触发**：新路由 `POST /api/wsl-env/session-modes/repair`，body `{ "sessionId": "session-1" }`。当前会话的 Client 组件在快照显示需要修复时调用一次；这保证“打开会话”本身触发修复，而不依赖用户先发消息。路由和 resolve 包装调用同一个串行、幂等的内部修复方法。
5. **不批量修复**：侧栏行和 workspace mark 只渲染，不发起 repair；只有当前打开的会话头/当前会话 banner 触发，而且只在 `autoRepair` 与 `policyAvailable` 为 true 时触发。列表加载不会把全部旧会话转换。
6. **失败语义**：目标 preset 缺失、官方 bundle 不可用、workingDir/tool 组装失败、审计写失败等都不能让会话打不开。修复失败时保留当前已组装的 agent，记录失败状态/日志，返回明确错误给 Client；下次打开可以重试。审计写失败不影响已经追加的会话选择事件，但 provenance 可能缺失。

修复事件的语义是正常会话事件：只追加 `agent-preset/selected`，不重写 header、原始事件、会话 ID、标题或 cwd。它故意绕过 DSH 的“已锁定的 preset 不可手工选择”限制，因为这是旧会话迁移，不是用户手工切换。

修复入口返回：

```json
{
  "ok": true,
  "repaired": true,
  "type": "wsl-a",
  "repair": { "needed": false, "state": "converted", "target": "wsl-a", "from": "standard" },
  "reason": "component error"
}
```

错误使用稳定的 code（例如 `SESSION_NOT_FOUND`、`RUNNING`、`TARGET_UNAVAILABLE`、`AUTO_REPAIR_DISABLED`、`POLICY_UNAVAILABLE`），Client 不解析本地化文本做逻辑。

### 5.4 与现有 auto-preset / access 逻辑的协调

- 新服务复用 `isWslUnc`、`isWindowsAccessWorkspace`、`shouldAdoptWslPreset` 等现有路径/选择判断，但把它们组合进新的“允许模式/修复目标”策略，而不是复制路径正则。
- 修复包装在启动组装时让 auto-preset 的已有 `agent/created` 路径知道“这个 session 正在修复/已被修复”，避免出现两条转换事件、重复 `select` 重试或错误的 host-mode 警告。
- 新建会话仍走现有 `auto-preset` 创建期逻辑与 `preset-consent`；新服务只处理已有会话的无效状态。新建空白会话的 `shouldAdoptWslPreset` 行为不改变（除非为共用的策略模块抽取必要的 helper）。
- 现有的 `AccessModeBanner` 中空白会话切 WSL、忘记 Windows 访问等操作保留；旧会话自动修复后不再同时显示它的 host-mode 锁定警告。`AccessModeBadge` 由新的常驻类型 badge 取代，避免两个常驻 badge。
- 现有迁移 retry/rollback 路由和面板操作保留；快速分类读取同一份 migration journal。

## 6. Client 架构

### 6.1 模式 store

新增 Client 模式 store：`client/session-modes.js`。

- 安装时 `GET /api/wsl-env/session-modes`；按 revision 缓存，给所有组件共享。
- 订阅 `sessions.list` 和 `workspaces.list` 的变化，做防抖刷新；同时刷新 `auto-preset` settings namespace 变化（access 列表）。
- 提供按会话/工作区查询、当前可修复状态和 `repairSession(sessionId)` 动作。修复动作按 sessionId 去重；同一会话在打开时只自动 POST 一次。
- 修复成功应用返回的分类或刷新快照；失败保留错误状态，不循环重试。
- 模式快照是 UI 类型的唯一来源；组件不重新实现 cwd/preset/A-B 判断。
- 加载中/路由失败时显示中性的“模式读取中/模式不可用”状态和重试入口，不影响会话打开；快照暂缺时不发起自动 repair。`policyAvailable = false` 时显示访问策略不可用，不自动修复。

Client 文件职责固定为：`client/session-modes.js`（store/fetch/refresh/repair/类型查询）、`client/mode-ui.js`（会话头 badge、侧栏行 mark、工作区 mark、当前会话 banner）、`client/panel.js`（扩展现有迁移卡片为模式总览）、`client/access-mode.js`（吸收/移除旧 `AccessModeBadge`、协调 access banner）、`client/catalogs.js`（en/zh 文案）、`client/index.js`（安装 store 和注册组件）、`client/ui.js`（复用/补充主题 tone 与样式）。现有 `preset-consent.js` 的语义不重写，只在需要时复用通用 helper。

### 6.2 类型提示插槽

| 插槽 | 显示内容 | 说明 |
| --- | --- | --- |
| `conversation.session.header.utilities` | 当前会话类型（常驻）+ workspace 类型/不匹配/迁移状态标记；完整 tooltip | 取代旧 host-mode 常驻 badge；所有类型都显示，不可关闭 |
| `sidebar.session.row.trailing` | 紧凑会话类型 mark：A/B/旧/Win/访问/需修复，带颜色和可访问名称 | 行组件只读，不触发修复；tooltip 给完整类型、工作区类型和迁移状态 |
| `conversation.hero.workspace.mark` | 新建会话工作区类型（+迁移状态/标签）；非交互 | 只读、phrasing content；不调用 repair |
| `sidebar.panellist` 的 WSL 环境面板 | 工作区类型总览（所有工作区）+会话类型汇总/图例 | 扩展现有迁移卡片；现有迁移 retry/rollback 保留 |
| `conversation.input.dock` | 当前会话模式 banner | 仅显示需要关注的状态；banner 可收起，类型 badge 仍常驻 |

侧栏工作区行没有插件插槽，因此不直接标类型；这个限制由新建会话工作区 mark 和 WSL 面板两种工作区提示覆盖。

`sidebar.session.row.trailing` 在鼠标悬停时按 DSH 该插槽的既有规则隐藏；当前会话头的类型 badge 始终显示，面板也提供全量列表，因此悬停期间不是唯一的类型入口。

### 6.3 当前会话 banner

按优先级显示（同一时刻只显示当前会话最相关的一组提示；普通匹配 A/A、B/B 只显示 badge）：

1. `repairLegacySessions = false` 且 `repair.needed`：自动修复已关闭。
2. `repair.state = failed`：自动转换失败，显示原因并提供重试入口。
3. `repair.state = pending/running` 且目标存在：旧会话正在/等待转换。
4. 官方 bundle 不可用导致的 B 上下文：B 不可用，说明需要官方 Execution Host bundle。
5. A/B 不匹配：说明当前会话保留 A/B 原模式，而新会话按工作区模式运行。
6. workspace 迁移失败/待处理：显示迁移失败/待处理摘要；具体原因在面板/journal 中。
7. 自动转换完成：类型 badge 常驻“旧会话已转”来源；当客户端观察到会话从 pending 变为 converted 时显示一次可收起提示。

现有 `AccessModeBanner` 的特殊动作（空白会话切 WSL、忘记已记录的 Windows 访问）保留；与新 banner 协调后，已经自动修复的旧会话不再出现 host-mode 警告。`AccessModeBanner` 继续负责它独有的 access 操作，不重复显示新 banner 已覆盖的旧会话锁定提示。

### 6.4 面板模式总览

把现有 WSL 环境面板的工作区迁移卡片扩展为模式总览卡片：

- 按类型列出所有可见工作区，包含工作区标题、类型、标签、迁移状态；失败/待处理等可带原因。
- 显示会话类型计数和图例（B、A、旧待转换/已转换、Windows 访问、Windows 本地、需修复、其他/未知）；不要求一次列出所有会话。
- 保留原有迁移 retry/rollback 操作；它们与工作区类型/迁移状态共用同一份模式 store/迁移状态来源，避免出现两套互相矛盾的状态。
- 面板从模式 store 读取分类；加载失败显示错误和重试，不影响现有迁移操作。

### 6.5 显示与无障碍

- 类型用文字 + 颜色区分，不能只靠颜色；badge/行 mark 有完整可访问名称/title。
- 使用现有 DSH 主题 token，不写死浅色/深色配色；B、A、旧会话/修复、Windows 访问、Windows 本地使用可区分色调，异常/不匹配用 warning/danger 变体。
- 所有新文案同时进入 en 和 zh catalogs；其他 locale 回退英文。
- banner 使用 status/alert 语义；可收起，但类型 badge 不可关闭。
- 行 mark 为紧凑形式，完整类型文本放在 tooltip/aria label 中；若行宽不足，用字母/短标签，不省略可访问名称。

### 6.6 与现有 access/preset UI 的关系

- `preset-consent` 的新建会话提示、空白会话切换、Windows 访问选择逻辑保留，不在本设计中重写。
- `AccessModeBadge` 的 host-mode 常驻显示并入新的类型 badge；`AccessModeBanner` 的 action 逻辑保留。
- 旧会话自动修复后的 host-mode 告警不再显示；Windows 访问、WSL-on-Windows 等显式选择按类型显示，不被当作旧会话。
- 现有迁移状态由 workspaceMigration/journal 保持唯一来源，新面板不重新计算迁移结果。

## 7. 数据安全、失败处理与边界

- **无批量修改**：快照/分类是只读操作；repair 只发生在 opener/当前打开/显式路由/resolve 路径，列表加载不会转变全部旧会话。
- **历史保留**：修复只追加一条正常的 preset 选择事件；session header、原始日志、会话 ID、标题、cwd 和用户历史保留。
- **审计**：转换审计路径为 `$DSH_HOME/data/dsh-plugin-wsl-env/session-mode-conversions.json`，结构为带 version 的 entries 记录（sessionId、fromPreset、toPreset、mode、state、reason、updatedAt）。使用原子写入，权限沿用插件数据文件的 0600 约定；审计写失败只降级 provenance，不丢弃已应用的会话选择事件。
- **幂等/并发**：同一 session 的修复串行化；resolve 包装和 Client 打开触发竞争时只追加一次有效转换。已经转换/已目标模式不再追加。
- **运行中会话**：不切换；保持当前 agent，banner/状态给出忙碌/待处理提示。
- **目标缺失**：B 需要官方 bundle；A/host 目标依赖 preset 注册。目标缺失时不改写，显示明确原因，不把会话卡在无法打开的状态。
- **访问策略缺失**：服务仍能给出不依赖 access 的基本分类，但与 access 有关的 windows-access/wsl-on-windows/WSL 路径标为 unresolved，`policyAvailable = false` 且不自动修复，防止忽略 `windowsWorkspaces`/`wslWindowsWorkspaces` 时误覆盖。
- **兼容性**：若 Host 没有 resolver seam，分类/UI 仍可工作，修复被禁用并在面板/诊断中报告（与现有 auto-preset seam 诊断一致）。不支持 `< 0.4` 的 DSH 版本。
- **权限**：新路由使用现有 owner/remoteAccess 过滤，与 migration routes 相同的连接认证方式；快照只包含本用户可见的会话/工作区。

## 8. 测试与验收

### 8.1 单元/集成测试

- 纯策略：cwd/access 的所有组合、legacy/invalid/other/unknown、目标缺失、多目录、标签推导、迁移状态默认值、A/B 不匹配、会话类型 key。
- Host 分类：使用 fake workspace/session/migration 数据验证快照字段、包含所有可见工作区/会话、不会触发修复；验证缓存失效、访问策略变化、policyAvailable=false、official bundle 不可用。
- Host 修复：fake/真实 session controller seam 下验证 legacy A/B 在首次组装前换上目标、只追加一次 selection 事件、header/history/ID/title/cwd 不变、运行中跳过、目标缺失/失败时不阻塞、审计写入/失败、`repairLegacySessions=false`（快照 `autoRepair=false`）、并发幂等。
- 审计状态：原子写入、损坏/缺失文件恢复、失败状态记录、首次成功覆盖失败状态。
- 路由：GET/POST 响应形状、权限过滤、错误 code。

### 8.2 真实 Host 探针

在真实 DSH 0.4 会话/agent-preset 组合上增加或扩展 probe，至少验证：

1. 一个历史创建为 `standard`（或没有 preset）且 cwd 为 WSL UNC 的会话，在通过 `resolveAgent`/`resolveObservedAgent` 打开时以 A 组装并追加正常 `agent-preset/selected` 事件；
2. session header 仍为原值，session ID、事件历史、标题和 cwd 不变；
3. 并发/重复打开只产生一条转换事件；
4. Windows 本地、B 占位和批准 access 方向的目标/异常路径不会误转换。

这个 probe 是修复 seam 的验收门槛：如果真实 Host 无法通过 observation projection 在组装前换 preset，必须先回报并调整到可验证的路径，不能把未验证的包装当作成功。分类/UI 测试可以在 probe 前后独立进行。

### 8.3 Client 测试与浏览器测试

- store：fetch/缓存/刷新、route 失败降级、settings/access 刷新、修复 action 去重和失败、`repairLegacySessions` 关闭（快照 `autoRepair=false`）。
- 组件：会话头 badge、行 mark、workspace mark、面板总览、当前会话 banner 的所有类型/迁移状态/不匹配/来源/失败分支；所有文案 en/zh；仅行/工作区组件不触发修复；当前会话只触发一次修复；与旧 AccessModeBadge/Banner 不重复。
- 浏览器测试覆盖新 Client 文件并保持现有覆盖 floor，不降低任何覆盖率门槛；`pnpm run build && pnpm test` 全绿。

### 8.4 真实机器验收

Windows Desktop 上使用现有旧会话和测试数据验证，具体样本包括：`standard` + WSL UNC（例如 dsh-wsl-test 的旧会话）、`standard` + B 占位、Windows 本地、`wslWindowsWorkspaces` 批准路径、`windowsWorkspaces` 批准路径、迁移失败/跳过/回滚工作区，以及新建 A/B 会话。

验证前备份所选的会话原始文件、workspace registry 和转换审计；验证转换为 append-only 部分。验收点：

- 打开旧会话后自动转到正确模式并可以继续发消息/使用工具，历史、ID、标题完整；UI 显示“旧会话已转”来源和 A/B 工作区不匹配（如适用）。
- 只打开当前会话触发修复；仅浏览会话列表不会批量修改。
- 新会话仍按 Layer B 默认 / 批准例外正确创建。
- 所有类型标识出现在所有约定插槽；面板列出所有工作区类型/迁移状态；A/B 不匹配、B 不可用、自动修复关闭和运行中提示正确。
- `repairLegacySessions` 开关、目标可用性、失败回退和诊断行为符合预期。
- 快照分类在约 480 个会话的当前环境下性能可接受，不扫描每个会话日志。

### 8.5 文档与构建验收

- 按第 9 节更新所有相关中英文档；运行文档/链接/风格/类型/构建/preset-release 检查。
- 桌面同步使用 `pnpm run sync:windows`，重启 DSH 后验证；推送后用 `git ls-remote` 确认。

## 9. 文档更新

实现时至少更新：

- `docs/LIMITATIONS.md` / `LIMITATIONS.zh.md`：移除“旧 pre-A standard 会话不自动改写”的旧说明，改为本设计的自动修复规则、运行中/目标缺失/自定义/批准 access 例外。
- `docs/MIGRATION.md` / `MIGRATION.zh.md`：补充旧会话打开时自动修复、保留历史、A/B 不匹配和转换审计。
- `docs/CONFIGURATION.md` / `CONFIGURATION.zh.md`：新增 `repairLegacySessions` kill switch。
- `docs/API.md` / `API.zh.md`：新增模式快照和 repair 路由/shape/错误 code。
- `docs/ARCHITECTURE.md` / `ARCHITECTURE.zh.md`：按新的 src 模块和 Host/Client 分类架构更新模块清单。
- `docs/DIAGNOSTICS.md` / `DIAGNOSTICS.zh.md`：记录转换审计、seam/policy 不可用和常见失败诊断。
- README（中文/English）：补充类型提示与旧会话兼容性的用户说明。
- `CHANGELOG.md`：记录此功能。
- 如果新增 preset/service 导出或 peer 依赖，更新对应的 preset/peer parity 文档和包导出清单。
- 原 Layer B 设计/迁移文档中关于“旧会话保持原样”的旧结论由本设计明确限定为“有效的 A/B 与已批准 access 会话保持原样”。

## 10. 实现顺序（高层次）

1. 共享策略模块、类型/迁移模型、访问策略服务、单元测试。
2. Host `session-modes` 分类快照、缓存/旧会话 source 数据、GET 路由和测试（只读，不修复）。
3. Host resolve 包装、Client 打开触发的 repair POST、审计、并发/幂等、真实 Host probe。
4. Client 模式 store、四种常驻类型提示（header/row/workspace/panel）、banner、access-mode 整合、文案/无障碍和 Client 测试。
5. 真实桌面验证（备份旧会话样本）、文档更新、全量验证。

## 11. 风险与缓解

- **DSH 内部 seam 变化**：先跑真实 0.4 probe；保留 seam 状态诊断；无法修复时仅分类/提示，不声称已转换。0.4 是当前支持的最低版本，升级时探测。
- **错误改写旧会话**：只对策略明确判定的无效会话做 append；有效 A/B/批准 access/运行中/自定义不动；审计记录来源；样本验证前备份。
- **UI 提示噪声**：正常匹配只显示常驻 badge；banner 仅异常/不匹配/失败/转换；可收起但不能隐藏常驻类型。
- **性能**：快照批量读取 workspace/session list projection，不读每个日志；缓存事实并在变化时失效；访问列表按请求读取；对约 480 个会话做真实性能检查。
- **重复/漏转换**：修复按 session 串行、幂等；Client 只对当前会话自动触发一次；resolve 与打开路由共用内部方法；测试覆盖竞争。
- **用户数据保护**：转换仅 append 正常事件，不重写 header/原始文件；审计写失败不影响转换；真实测试前备份所选样本与 registry/审计。
- **现有 access 流程回归**：保留 preset-consent、blank-session switch、忘记 Windows access、迁移操作；更新/新增测试并验证不重复警告。

## 12. 开放问题

无。用户已确认自动修复策略、类型范围、插槽、架构（Host 统一分类 + Client 快照）、访问例外和转换数据安全边界。具体 label 字体/色值使用现有主题 token 在实现计划中落地；不改变本设计的行为和显示位置。
