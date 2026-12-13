# Proposal: `environment-wsl` — a confined WSL execution environment provider

Status: filed upstream as
[deepseek-ai/deepseek-harness#14626](https://github.com/deepseek-ai/deepseek-harness/discussions/14626)
(Ideas), 2026-12-01. The posted body is the English section first; the 中文版
follows the divider. This file stays as the record.

> 2026-12-14: the family was renamed `environment-*` → `exec-host-*` in
> `0.3.0-alpha.1`, and the implementation now also covers managed
> Node/ripgrep bootstrap and the execution-host tool surface. The current
> shape is [proposal-exec-host-wsl.md](proposal-exec-host-wsl.md); this file
> remains the record of the original filing.

---

## English

### Summary

The official environment family ships `environment-local`, `environment-ssh` and
`environment-ssh-config`, but no WSL provider. Windows is a first-class desktop
surface, and WSL is the Linux world most of its users have. A WSL distro is
neither an `environment-local` managed Node process (it is a separate Linux
userland) nor an `environment-ssh` destination (no network, no sshd). This
proposal asks for a WSL counterpart with the same shape, and offers the
implementation: `environment-wsl` (one distro) and `environment-wsl-config`
(discovery), both reusing the official daemon and adding the confinement and
supervision the shipped transports explicitly lack.

### The problem

Today, a tool that needs files or programs inside WSL must either go through a
provider-level takeover of `ctx.fs` / `ctx.subprocess` (a whole session-wide
execution world) or run in the host process. The environment family covers the
middle ground — a tool shipping a self-contained function to a remote execution
process — for SSH and for the local host, but not for WSL.

The environment README is explicit that **execution processes are not
sandboxes**: a function's `fs` and `exec` use the execution process's own
permissions. That is an acceptable trade-off for a trusted local machine or a
trusted SSH host, but WSL sits inside the Windows desktop where this plugin
exists precisely to sandbox commands with `bubblewrap`. A WSL provider built on
the shipped transports alone would let tool I/O bypass that fence.

### Proposed shape

Mirror `environment-local` and `environment-ssh`:

| Package | Responsibility |
|---|---|
| `environment-wsl` | One distro: register a handle, stage the official `daemon.js` into the distro, start it through `wsl.exe`, contribute the transport |
| `environment-wsl-config` | Discover installed distros through `wsl.exe -l -q` and contribute a lazy environment per distro |

The transport itself:

1. Resolve the official bundle through
   `@deepseek-ai/dsh-environment/daemon.js` (no fork, no second protocol).
2. Stage it into the distro's content-addressed cache over stdin, verify the
   SHA-256, and start it:
   `wsl.exe -d <distro> --exec bwrap <profile> -- node <daemon> serve --stdio`.
   The bwrap profile binds the session workspace and its writable roots exactly
   like the plugin's command path.
3. Return an `EnvironmentChannel` — `input` from stdout, `output` to stdin,
   `security: { kind: "authenticated-transport" }` (the provider owns the local
   WSL process, the same trust stance as `environment-local`), `ended` from the
   process exit plus stderr, `close` terminating the scope.
4. Optionally run under `systemd-run --user --scope` with a lease, so a dropped
   host connection cannot leave the daemon and its `exec` process groups
   running — the stronger supervision the shipped transports leave to the
   provider.

The daemon needs Node `^24.22.3 || >=26.13.1` inside the distro; the provider
fails with a named error and a bootstrap remedy when it is missing or older.

### What it enables

- A tool function runs inside WSL, under the same bwrap fence as the plugin's
  command path, while its state and result formatting stay on the host.
- When official tools migrate to environment runners, Windows+WSL users get a
  confined remote execution path without a second harness, a mount, or an
  sshd.
- Upstream gains the one arrival the family is missing on Windows; the plugin
  keeps its provider-level WSL world (`ctx.shell`/`ctx.fs`/`ctx.subprocess`)
  for the tools that still need a whole session world.

### Evidence (local prototype, P1.1)

A prototype in this repository's checkout (`test/probe/environment-wsl-spike.mjs`)
boots the official registry and stages the official daemon:

- one `define` function runs `env.exec(["sh", "-c", "printf …"])` and
  `env.fs.readFile("/etc/hostname")`, returning the expected values;
- wrapped in `bwrap --ro-bind / / --dev /dev --proc /proc --die-with-parent
  --bind /tmp /tmp --bind <workspace> <workspace>`, the same function still
  runs, and a write outside the bound workspace fails with **EROFS**;
- the distro's Node is v24.22.3, exactly the daemon's floor;
- nested `bwrap` (the harness itself runs in a confined session) and the
  daemon's worker threads coexist.

This is a local experiment, not a shipped package; it is offered as the
starting point for the PR.

### Non-goals

- No forked daemon, no second wire protocol, no new registry behavior.
- No workspace-identity seam: handles are opaque, as in every other provider.
- No change to the existing providers or to the provider-level WSL world.
- No automatic remote provisioning; the provider names the missing Node and
  the remedy.

### Alternatives considered

| Alternative | Why it is not enough |
|---|---|
| Only `environment-local` with WSL paths | The local transport is a host Node process; it is not the distro's userland and it has no bwrap fence |
| Only `environment-ssh` to a WSL sshd | Requires an sshd, keys and a port inside the distro — the zero-configuration arrival is the point of a WSL provider |
| Put confinement in the registry | The registry should not know about WSL or bwrap; "transports own execution processes" is already the recorded decision |
| A provider-level takeover only (what this plugin does today) | Correct for the session world, but tool-I/O functions in `ctx.environments` would still run unconfined |

### Questions for maintainers

1. Is an `environment-wsl` provider acceptable in `packages/experimental/`?
2. Should confinement live in the provider (this proposal) or in the registry?
   The recorded transport-ownership note points at the provider; we agree.
3. Is the `transport` auth boundary acceptable for WSL, as it is for the
   provider-owned local pipe?
4. Are the names `environment-wsl` / `environment-wsl-config` right, and does
   the WSL counterpart of the ssh-config discovery belong in the same change?

### References

- Upstream: `packages/experimental/environment/README.md`,
  `packages/experimental/environment-ssh/README.md`,
  `packages/experimental/environment-local/src/index.ts`,
  `.agents/notes/implemented/architecture/2026-11-23-environment-transport-process-ownership.md`,
  `docs/subsystems/environment.md`.
- This repository: [environment-wsl refactor design](../ENVIRONMENT-WSL-REFACTOR.zh.md),
  P1.1 spike (`test/probe/environment-wsl-spike.mjs`), and the
  [promotion pack](promotion-pack.md).

---

## 中文版

### 摘要

官方 environment 家族有 `environment-local`、`environment-ssh`、
`environment-ssh-config`，但没有 WSL provider。Windows 是重要桌面面，WSL 是
其用户最常见的 Linux 世界。WSL 发行版既不是 `environment-local` 的受管
Node 进程（它是独立的 Linux 用户态），也不是 `environment-ssh` 的目标
（无网络、无 sshd）。本提案请求一个同形状的 WSL 对应物，并提供实现：
`environment-wsl`（单发行版）+ `environment-wsl-config`（发现），复用官方
daemon，补上随包传输显式缺失的约束与监督。

### 问题

今天，需要 WSL 内文件或程序的工具，要么走 provider 级接管
`ctx.fs`/`ctx.subprocess`（整个会话执行世界），要么在宿主进程里跑。
environment 家族覆盖了中间层——工具把自包含函数投递到远端执行进程——但
只有 SSH 与本地宿主，没有 WSL。

environment README 明确**执行进程不是沙箱**：函数的 `fs` 与 `exec` 用执行
进程自身的权限。对可信的本地机器或可信 SSH 主机可以接受，但 WSL 位于
Windows 桌面之内——本插件存在的意义正是用 `bubblewrap` 约束命令。只基于
随包传输的 WSL provider 会让工具 I/O 绕过这道围栏。

### 提议的形状

对齐 `environment-local` 与 `environment-ssh`：

| 包 | 职责 |
|---|---|
| `environment-wsl` | 单发行版：注册 handle、把官方 `daemon.js` 暂存进发行版、经 `wsl.exe` 启动、贡献 transport |
| `environment-wsl-config` | 经 `wsl.exe -l -q` 发现已安装发行版，每发行版贡献一个懒连接环境 |

transport 本身：

1. 经 `@deepseek-ai/dsh-environment/daemon.js` 解析官方 bundle（不 fork、
   不另造协议）。
2. 经 stdin 流入发行版内容寻址缓存、校验 SHA-256，然后启动：
   `wsl.exe -d <distro> --exec bwrap <profile> -- node <daemon> serve --stdio`。
   bwrap profile 绑定会话工作区与可写根，与插件的命令路径一致。
3. 返回 `EnvironmentChannel`——`input` 接 stdout、`output` 接 stdin、
   `security: { kind: "authenticated-transport" }`（provider 拥有本地 WSL
   进程，与 `environment-local` 同一信任口径）、`ended` 由进程退出加 stderr
   合成、`close` 终止 scope。
4. 可选 `systemd-run --user --scope` + 租约，使宿主连接断开时 daemon 与其
   `exec` 进程组不会残留——随包传输把这项更强监督留给 provider。

daemon 需要发行版内 Node `^24.22.3 || >=26.13.1`；缺失或过旧时 provider 以
命名错误 + bootstrap 补救失败。

### 它能带来什么

- 工具函数在 WSL 内、与插件命令路径同一 bwrap 围栏下运行，状态与结果格式化
  留在宿主。
- 官方工具迁到 environment runner 时，Windows+WSL 用户获得受限的远端执行
  路径，无需第二个 harness、挂载或 sshd。
- 上游补齐家族在 Windows 上缺失的那一种到达；本插件保留 provider 级 WSL
  世界（`ctx.shell`/`ctx.fs`/`ctx.subprocess`）服务仍需整个会话世界的工具。

### 证据（本地原型，P1.1）

本仓检出中的原型（`test/probe/environment-wsl-spike.mjs`）启动官方 registry
并暂存官方 daemon：

- 一个 `define` 函数执行 `env.exec(["sh", "-c", "printf …"])` 与
  `env.fs.readFile("/etc/hostname")`，返回预期值；
- 用 `bwrap --ro-bind / / --dev /dev --proc /proc --die-with-parent
  --bind /tmp /tmp --bind <workspace> <workspace>` 包裹后，同一函数仍可运行，
  而绑定工作区之外的写入以 **EROFS** 失败；
- 发行版 Node 为 v24.22.3，正好等于 daemon 下限；
- 嵌套 `bwrap`（harness 本身运行在受限会话中）与 daemon 的 worker 线程共存。

这是本地实验，不是已发布包；作为 PR 的起点提供。

### 非目标

- 不 fork daemon、不另造线协议、不新增 registry 行为。
- 不引入 workspace 身份接缝：handle 不透明，与其他 provider 一致。
- 不改现有 provider 与 provider 级 WSL 世界。
- 不做自动远端 provisioning；provider 点名缺失的 Node 并给补救。

### 考虑过的替代方案

| 方案 | 为什么不够 |
|---|---|
| 只用 `environment-local` + WSL 路径 | local transport 是宿主 Node 进程，不是发行版用户态，且没有 bwrap 围栏 |
| 只走 `environment-ssh` 到 WSL sshd | 需要发行版内 sshd、密钥与端口——而零配置到达正是 WSL provider 的意义 |
| 把约束放进 registry | registry 不该知道 WSL 或 bwrap；"transport 拥有执行进程"是已记录的决策 |
| 只做 provider 级接管（本插件现状） | 对会话世界正确，但 `ctx.environments` 里的工具 I/O 函数仍会无约束运行 |

### 想请维护者回答的问题

1. `packages/experimental/` 是否接受 `environment-wsl` provider？
2. 约束放 provider（本提案）还是 registry？已记录的 transport 所有权笔记指向
   provider，我们同意。
3. WSL 的 `transport` 认证边界是否可接受，如同 provider-owned local pipe？
4. `environment-wsl` / `environment-wsl-config` 命名是否合适，ssh-config 的
   WSL 对应物是否应放在同一变更里？

### 参考

- 上游：`packages/experimental/environment/README.md`、
  `packages/experimental/environment-ssh/README.md`、
  `packages/experimental/environment-local/src/index.ts`、
  `.agents/notes/implemented/architecture/2026-11-23-environment-transport-process-ownership.md`、
  `docs/subsystems/environment.md`。
- 本仓：[environment-wsl 重构设计](../ENVIRONMENT-WSL-REFACTOR.zh.md)、
  P1.1 spike 脚本 `test/probe/environment-wsl-spike.mjs`、[晋升包](promotion-pack.md)。
