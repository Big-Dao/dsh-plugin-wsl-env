# Proposal: host-aware PTC runtime for execution hosts (`run_code`)

Status: prepared 2026-12-27 against DSH `0.4.0-rc.1`; not posted upstream.
Superseded on the plugin side (2026-12-30): the `ptc-runtime-wsl` row now runs
the upstream `NodePtcRuntime` worker inside the distro over a stdio multiplexer
for the inherited fd 7 channel, so `run_code` no longer needs this upstream
seam to work on WSL execution hosts — see [EXEC-HOST-TOOLS.md](../EXEC-HOST-TOOLS.md).
The proposal stays here as the record of the gap it was written for.
Companion to [proposal-exec-host-wsl.md](proposal-exec-host-wsl.md).

## English

### Problem

`run_code` declares `host: 'bound'` (`packages/core/tool-registry-ptc/src/index.ts`),
so `tool-exec-host` / `exec-host-policy` route the call to the selected
execution host and pass that host to every nested tool call. The PTC program
body itself, however, runs in `ctx.ptcRuntime` on the originating machine:

- `PtcRuntime` (`packages/ptc-runtime/ptc-runtime/src/types.ts`) has a single
  local `run()` contract and no host/target/transport field;
- `NodePtcRuntime` spawns its worker Node process on the local host
  (`packages/ptc-runtime/ptc-runtime-node/src/worker.ts`);
- the upstream `exec-host-policy` README states explicitly that moving a
  `run_code` call to another host moves only its tool calls, while the program
  code runs in the PTC runtime on this machine.

For a Layer B WSL Session this means a PTC program could read/write Windows
host files and spawn host processes while its nested `bash`/`read`/`write`
calls target WSL — the wrong-tree execution the host axis exists to prevent.
`dsh-plugin-wsl-env` therefore keeps refusing `run_code` for WSL
execution-host Sessions (`src/run-code-guard.ts`) and reports the limitation
in `wsl_doctor` (`exec-host.ptc-runtime`). The plugin's existing exec-host
daemon channel cannot host the PTC runtime safely: its worker runs one
`node:vm` function per run without `require`/`import`/`process`, its
`env.exec` is one-shot argv with complete-stdin and collected output (no
duplex long-lived session), and it has no V8 snapshot/scoped-repl state
retention, image or inspectable-value RPC.

### Proposed change (U1): host-aware PTC runtime seam

1. **Extend the PTC runtime seam** with an optional execution target:
   - `PtcRunRequest` / run options carry the target selected by the
     `run_code` call (`{ host: { id, cwd }, sandbox: SandboxExecutionPolicy }`),
     or the registry selects a host-aware runtime/provider for that target.
   - `PtcRuntime` advertises host support (e.g. `hosts?: 'local' | 'execution'`
     / `supportsExecutionHosts` / a capability probe) and exposes a
     `runOnHost`/transport factory. A runtime that lacks host support must fail
     before evaluating any program code; it must never fall back to running on
     the originating machine.
2. **Route from `tool-registry-ptc`:** after `exec.host` resolution, pass the
   resolved host id/cwd and the effective sandbox policy to the runtime.
   Preserve the existing behavior for local calls. Keep `run_code` bound.
3. **Refactor `NodePtcRuntime` around a transport interface:** extract the
   local worker spawn/stdio framing behind a `PtcWorkerTransport`; keep the
   local implementation as the default. A remote provider (WSL/SSH) can supply
   a transport that launches the same pinned `ptc-runtime-node` worker bundle
   inside the target machine with the same protocol (structured-clone/JSON
   framing, tool bindings callback, cancellation, state/release/state-lost,
   image and inspectable-value marshalling).
4. **WSL transport options (plugin side after U1):**
   - Preferred long-term: extend the official exec-host daemon with a minor
     protocol capability for a trusted-host-plugin-managed persistent duplex
     worker/process session (stdin/stdout frames, cancel, process-group kill,
     byte/rate limits); reuse it for WSL and SSH PTC transports.
   - Interim: the plugin can own the WSL launcher (`wsl.exe -d <distro> --cd
     <cwd> --exec bwrap ... -- node <staged-ptc-worker> --stdio`) once the
     upstream seam exists, following the plugin's existing daemon/Node
     bootstrap and bwrap policy.
5. **Security and lifecycle requirements:**
   - Run the worker under the same WSL bwrap policy as commands; sandbox
     profile binds the workspace and writable roots, masks `denyReads` /
     Windows drives when configured.
   - No silent local fallback; an unavailable distro/bwrap/runtime fails with
     a structured error before program code runs.
   - Cancellation propagates to the remote process group; `release`,
     `stateOwner`, session/host/mode/watch changes discard remote state;
     memory and output caps are enforced on both ends.
   - Nested tool calls still go through the originating tools pipeline with
     `parent` host inheritance; origin callbacks carry only JSON/RPC data.
   - Image/file paths returned to the model are translated to WSL/POSIX
     coordinates or rejected if unreadable.

### Acceptance tests

- Local `run_code` behavior unchanged with the refactored transport.
- A selected execution host with a non-host-aware runtime fails closed before
  any program evaluation; no host-side fs/process side effects.
- Fake WSL transport + fake tool registry: a program runs inside the remote
  worker, nested calls inherit the WSL host, cancellation kills its process
  group, and state is released on host/session changes.
- Real WSL daemon smoke: `run_code` program creates a file only inside the
  distro workspace; nested `bash`/`read`/`write` execute there; a program
  attempting host file access is confined/denied by the remote bwrap policy.
- `wsl_doctor` drops `exec-host.ptc-runtime` once the runtime advertises host
  support and the plugin transport is available.

---

## 中文

### 问题

`run_code` 在上游声明 `host: 'bound'`，因此 execution host 路由会把调用与嵌套工具调用指向选中主机；但 PTC 程序本体仍在发起机器的 `ctx.ptcRuntime` 中运行（`PtcRuntime` 无 host/transport 字段，`NodePtcRuntime` 在本机 spawn worker）。在 Layer B WSL 会话中这会形成“程序体在 Windows 宿主、嵌套工具在 WSL”的错误执行世界，因此本插件 `run-code-guard` 继续拒绝 `run_code`，`wsl_doctor` 以 `exec-host.ptc-runtime` 报告该限制。现有 exec-host daemon 的 worker（一次性 `node:vm`、无持久双向 stdio、无状态保持/图片与 inspectable RPC）无法安全承载 PTC 运行时。

### 建议（U1）

1. 扩展 PTC 运行时 seam：`PtcRunRequest` / run 选项携带解析后的执行目标与沙箱策略；运行时显式声明 host 能力；不支持时在程序代码执行前 fail-closed，绝不回退到本机运行。
2. `tool-registry-ptc` 将 `exec.host` 目标传给运行时；本地调用保持现有行为。
3. 将 `NodePtcRuntime` 的 worker 启动/stdio 协议抽象为 `PtcWorkerTransport`，本地实现为默认；远端 provider 在目标机内启动同一 pinned worker bundle，复用同一协议（工具绑定回调、取消、state/release/state-lost、图片与 inspectable 值）。
4. WSL 侧优先扩展官方 exec-host daemon minor 能力（受信任插件管理的持久双向 worker/进程会话）；过渡期可由插件自带 `wsl.exe + bwrap` launcher。
5. 安全/生命周期要求：与命令相同的 WSL bwrap 策略（workspace、writableRoots、denyReads/盘符遮蔽）；无静默本机回退；取消传播至远端进程组；状态按 Agent 归属并在 host/session/mode 变化时清理；嵌套调用继续经 tools pipeline 并继承 host；返回的图片/路径转换为 WSL 坐标或拒绝。

### 验收

- 本地 `run_code` 行为不变。
- 选中执行主机但运行时不支持 host 时，在任何程序代码执行前 fail-closed，且宿主无副作用。
- 假 WSL transport 集成测试：程序在远端 worker 内运行、嵌套调用继承 WSL host、取消杀掉进程组、状态在 host/session 变化时释放。
- 真机 WSL smoke：程序只在发行版工作区内创建文件，嵌套 `bash`/`read`/`write` 落在发行版内，尝试访问宿主机文件被远端 bwrap 拒绝。
- 插件 transport 可用且运行时声明 host 支持后，`wsl_doctor` 移除 `exec-host.ptc-runtime` 告警。
