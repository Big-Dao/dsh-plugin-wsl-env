# 真实 Host 会话模式修复探针与 seam 诊断（2026-12-24）

- 状态：**通过**。真实 DSH 0.4 Host 上，历史 `standard` 会话在 WSL UNC 工作区经 `resolveAgent` 重开时被修复为 `wsl`，冻结 header 保持 `standard`。
- 分支：`feat/session-mode-repair`
- 代码提交：`56b37225 test: add real session mode repair probe and seam diagnostics`
- 探针记录（本文件）为随后独立提交。
- 工作树：`/home/andy/Projects/dsh/plugins/dsh-plugin-wsl-env/.worktrees/session-mode-repair`

## 门禁与命令

| 命令 | 结果 |
| --- | --- |
| `pnpm run build && pnpm test` | exit 0；style 17/17；TypeScript 检查通过；构建产物 219 个匹配；单元测试 `780/780` |
| `pnpm run probe:session-mode` | exit 0；`session-mode probe passed`；Windows 镜像 `mirror content verified` |

## 真机探针输出

在 Windows 主机上以真实 Desktop CLI 启动（`ELECTRON_RUN_AS_NODE=1`，`--profile wslfs --patch <插件层> --patch <探针 overlay> --no-open --port 0`）。最终报告原文：

```text
SESSIONMODE seam={"state":"active","reason":"agents.presetForObservation is wrapped; invalid sessions compose the target before mount"} cwd="\\\\wsl.localhost\\ubuntu\\home\\andy\\Projects\\dsh\\plugins\\dsh-plugin-wsl-env\\.worktrees\\session-mode-repair"
SESSIONMODE created="b0cfea8d-d417-4e13-b598-a378258c0417" header="standard" error=null
SESSIONMODE disposed live=false
SESSIONMODE reopened=true header="standard" recorded="wsl" composed="wsl" error=null
SESSIONMODE OK target=wsl header=standard
```

证明了三件事：`session-modes` 的预挂载修复 seam 确实在真实 Host 中安装并发布 `active`；历史 `standard` 会话经真实 `resolveAgent` 重开后记录值（`presetForSession`）与组合 preset（`composedPreset`）均为 `wsl`；会话冻结 header 仍为 `standard`，没有被改写。

## 隔离与不触碰用户数据

- 探针不再在用户 `C:\Users\andyz\.dsh` 上启动：脚本把 `wslfs` 探针 profile 复制到一个 `mktemp` 创建的临时 Windows 目录，建立 `profiles/wslfs/node_modules/dsh-plugin-wsl-env` junction 指向运行时镜像，再以该临时目录作为子进程的 `DSH_HOME`。
- 因此 sessions、workspace registry、`storages`、`data`（含插件修复审计）都写入临时 home；成功运行后删除临时 home（先删除 junction 再删目录，避免递归删除触达镜像）。
- 最终运行后核对：`/mnt/c/Users/andyz/.dsh/storages/workspace.json` 仍为 `2026-12-24 12:14:43`、`.dsh/data` 仍为 `04:06:59`、`.dsh/profiles/wslfs/cordis.yml` 仍为 `14:11:44`；`.dsh/sessions` 下没有本轮新增会话目录；临时探针 home 无残留。
- 首次未隔离的试跑曾在用户 `.dsh/sessions` 下留下一个空的会话目录；已确认目录为空后删除，随后改用上述临时 `DSH_HOME`。

## 初次运行失败与探针修正

在隐藏探测层的真实 Host 跑通之前，探针经历了两次修正。两次都只改探针，没有改动 Task 5 的修复语义。

1. **`createSession` 不返回可释放的 Agent。** 首次运行报告 `seam=active`，创建出 `header=standard` 的会话，但 `resolveAgent` 重开仍得到 `recorded=standard composed=standard`。宿主 0.4 的 `sessionController.agents.createSession` 返回 `{ agent, agentPreset }`，其中 `agent` 是裸 `Agent`，可释放的 `AgentHandle` 只由 `ctx.agents.create()` 返回；`agent.dispose?.()` 无操作，所以 agent 仍是活的，`resolveAgent` 返回活实例而没有进入 resume/修复路径。修正：探针改用 `agents.create({ meta: { cwd, agentPreset: "standard" } })` 取得 `AgentHandle`，显式 `await handle.dispose()`，确认 `disposed live=false` 后再调用真实的 `sessionController.agents.resolveAgent(sessionId)`。

2. **`ctx.provide` 的服务要等探针 fiber 激活后才对其他行可见。** 修正 dispose 后修复仍不触发；探针内 `modes.snapshot()` 的诊断显示 `policyAvailable:false`。原因是探针的 `apply` 一直没有返回（它在 apply 内直接运行并 `process.exit`），Cordis 的 fiber 尚未进入 active，`session-modes` 以 `ctx.get()` 默认 strict 读取 `wslAccessPolicy` 时看不到探针提供的服务。修正：`apply` 先 `ctx.provide("wslAccessPolicy", ...)` 后立即返回，把实际检查放到后台 Promise；`apply` 返回后 fiber 激活，服务对 `session-modes` 可见。随后等待 `modes.snapshot().policyAvailable === true` 再创建会话。

诊断行（`.scratch/session-mode-boot.log` 为空，该 Host 的告警走结构化日志）在修正前为：

```text
SESSIONMODE diagnostic={"headerCwd":"\\\\wsl.localhost\\ubuntu\\home\\andy\\Projects\\dsh\\plugins\\dsh-plugin-wsl-env\\.worktrees\\session-mode-repair","wslTarget":{"id":"wsl"},"snapshot":{"policyAvailable":false,"repairSeam":{"state":"active","reason":"agents.presetForObservation is wrapped; invalid sessions compose the target before mount"},"session":{"sessionId":"233457a0-63ee-45e9-af23-c2ab47b8c339","type":"unknown","preset":"standard","mismatch":false,"repair":{"needed":false,"targetAvailable":false,"state":"none"}}}}
```

`wslTarget={"id":"wsl"}` 说明目标 preset 本身可解析；失败点是探针提供的策略服务对 `session-modes` 不可见，而不是宿主缺少目标 preset。

## 边界

- 本记录证明的是这台机器、这个 Windows Desktop 0.4 Host 上真实 `resolveAgent` 路径的修复结果；Task 7+ 的 Client 指示器没有实现，也不在本记录范围内。
- 启动日志里有一条与本次改动无关的既有告警（`hmr` 用 chokidar 直接 watch WSL UNC 根路径报 `EISDIR`，`1 entry did not activate`）；探针报告本身为通过，auto-preset 探针在同样 profile/路径下也会遇到该环境事实。
- 完整探针套件（`pnpm run probe:all-closed`）本轮没有运行；本记录只覆盖新增的 `probe:session-mode`。
