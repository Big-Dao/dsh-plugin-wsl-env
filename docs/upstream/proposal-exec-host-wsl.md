# Proposal: `exec-host-wsl` — a confined WSL execution-host provider

Status: prepared 2026-12-14 against DSH `0.3.0-rc.1`; this updates the shape
filed as [deepseek-ai/deepseek-harness#14626](https://github.com/deepseek-ai/deepseek-harness/discussions/14626)
(2026-12-01, when the family was still named `environment-*`). Not posted from
this session. English first; 中文 follows the divider.

---

## English

### Summary

The execution-host family ships `exec-host-local`, `exec-host-ssh` and
`exec-host-ssh-config`, but no WSL provider. Windows is a first-class desktop
surface, and WSL is the Linux world most of its users have. A WSL distro is
neither an `exec-host-local` managed Node process (it is a separate Linux
userland) nor an `exec-host-ssh` destination (no network, no sshd).

This proposal asks for the missing counterpart, `exec-host-wsl` plus
`exec-host-wsl-config`, with the same provider/transport shape as the shipped
family, and offers the implementation already exercised in
`dsh-plugin-wsl-env`: the official daemon, managed Node/ripgrep, distro-side
`bubblewrap`, and optional systemd-scope supervision.

It also asks for one small companion change in `tool-exec-host`: selected-host
calls should not silently narrow the model's tool surface just because a tool
has not declared `host: 'bound'` yet.

### The problem

On Windows, a tool that needs files or programs inside WSL has three options:

1. a provider-level takeover of `ctx.fs` / `ctx.subprocess` / `ctx.sandbox`,
   which is a whole session-wide execution world (what this plugin does today);
2. run in the host process, which is the wrong filesystem and the wrong
   toolchain;
3. an execution host, which is the middle ground the `exec-host` family was
   introduced for.

There is no WSL provider for (3). The family's own README notes that execution
processes are not sandboxes: their `fs` and `exec` use the daemon machine's
permissions. That is acceptable for a trusted local process or SSH host, but
WSL sits inside the Windows desktop where this plugin exists to fence commands
with `bubblewrap`. A WSL provider built from the shipped transports alone
would let tool I/O bypass that fence.

### Proposed shape

Mirror `exec-host-local` / `exec-host-ssh`:

| Package | Responsibility |
|---|---|
| `@deepseek-ai/dsh-exec-host-wsl` | One distro: register the handle, stage the official `daemon.js`, start it through `wsl.exe`, contribute the transport |
| `@deepseek-ai/dsh-exec-host-wsl-config` | Discover installed distros through `wsl.exe -l -q` and contribute a lazy host for each |

The transport:

1. Resolve the official `@deepseek-ai/dsh-exec-host/daemon.js` — no fork, no
   second wire protocol.
2. Stage it into the distro's content-addressed cache over stdin, verify the
   SHA-256, and start it:
   `wsl.exe -d <distro> --exec bwrap <profile> -- node <daemon> serve --stdio`.
   The profile binds the workspace and its writable roots exactly like the
   plugin's command path; `--die-with-parent`, PID and network namespaces stay
   available.
3. Return an `ExecHostChannel` over the process pipes:
   `security: { kind: "authenticated-transport" }` because the provider owns
   the local `wsl.exe` process, the same trust stance as `exec-host-local`;
   `ended` from the process exit plus stderr; `close` terminating the scope.
4. Optionally run the daemon under `systemd-run --user --scope` with a lease,
   so a dropped host connection cannot leave the daemon and its `exec` process
   groups running. This is the stronger supervision the shipped transports
   leave to the provider.
5. Install the daemon's runtime on demand. `exec-host-ssh` already installs
   `BOOTSTRAP_RELEASES` Node and ripgrep; WSL should reuse the same pinned
   releases instead of requiring a distro `node`:
   - target: `linux-x64` / `linux-arm64` from `process.arch` via `uname -m`;
   - cache: `~/.cache/dsh-wsl/exec-host/daemon/<sha256>/daemon-<major>.js`
     and `~/.cache/dsh-wsl/exec-host/node/<version>/`;
   - verify the release SHA-256; if the distro cannot download, fetch on the
     host and stream the archive to the distro's `tar`.

The current `0.3.0-rc.1` daemon speaks protocol 1.0 and carries no optional
capabilities, so the provider can be added without a protocol bump.

### Integration with the host picker

`@deepseek-ai/dsh-client-ui-exec-host` is already generic over
`ctx.execHosts`: it lists the registry, browses a host's directories through
`ExecHostFiles`, and records the selection through `ctx.toolExecHosts`. Its
shipped bundle inserts `exec-host-ssh-config`, so a WSL composition needs
either:

- a profile patch that inserts `exec-host` + `exec-host-wsl-config` +
  `tool-exec-host` + the existing `client-ui-exec-host` row, skipping the SSH
  config provider; this is what
  `examples/exec-host-wsl.cordis.patch.yml` in `dsh-plugin-wsl-env` does; or
- a first-class `client-ui-exec-host-wsl` bundle, if the family prefers one
  bundle per provider.

The first is enough to prove the integration today; the second is a packaging
choice for upstream.

### Companion request: do not narrow the tool surface silently

`tool-exec-host` only routes tools that declare `host: 'bound'`; a selected
host refuses other tools with `HOST_UNSUPPORTED`. In the `0.3.0-rc.1` tree the
bound surface is bash, read, write, edit, apply_patch, read_image, glob, grep
and run_code. `document_render`/`document_convert`/`document_recalculate`,
`present` and `lsp` are local-only, so choosing a WSL host silently makes them
unavailable even though their work is exactly the kind a remote filesystem can
serve.

Two changes are worth considering:

1. **Mark the filesystem/document tools `host: 'bound'`** where their
   implementation already goes through `exec.files`/`exec.host`; the
   `exec-host-fs` counterpart already provides the same guarded
   `fileOperation` semantics. `lsp` is harder because its stdio process
   belongs to the same execution world; upstream would need an execution-host
   LSP transport, but it is the same missing pair `packages/ssh` solved for
   SSH.
2. **Add a host-fallback mode** to `tool-exec-host` (for example
   `unsupported: 'local'`) so a tool that did not declare `host: 'bound'` runs
   on the local machine instead of failing. This is a policy question, not a
   mechanism: falling back silently can produce the wrong-tree execution the
   host axis exists to prevent. If a fallback is added, it must be explicit in
   the prompt and in the result.

The plugin currently diagnoses the gap (`exec-host.tool-surface` in
`wsl_doctor`) and documents the two modes. Upstream support would be better
than a permanent warning.

### Evidence

The plugin's implementation is already exercised against `0.3.0-rc.1`:

- `dsh-plugin-wsl-env`'s `environment-wsl`/`-config` share the same
  registry/transport shape; a real-daemon composition test runs `exec`, `fs`
  and `origin` RPCs over a fake `wsl.exe` on every unit run.
- `test/environment-wsl.test.mjs` covers daemon staging, protocol banner,
  Node bootstrap (SHA-256, distro download, host-upload fallback), bwrap
  composition, systemd scope, and teardown — 18/18 checks.
- The full plugin suite is 220/220 on `0.3.0-rc.1`, and
  `check:upstream --strict-upgrades` passes with 9/9 bound tool sources.
- `examples/exec-host-wsl.cordis.patch.yml` composes the registry, WSL
  discovery, `tool-exec-host` and the existing host picker; the only
  plugin-specific piece is the transport.

This is a local prototype, not a published upstream package; the proposal is
the packaging and the missing policy, not a second implementation.

### Non-goals

- No forked daemon, no second wire protocol, no registry change.
- No workspace-identity seam: handles stay opaque, as in the rest of the
  family.
- No change to the plugin-level WSL world; Layer A stays for the tools that
  need a whole session world.
- No automatic remote provisioning beyond the pinned runtime the daemon needs;
  the provider names a missing runtime and the remedy.

### Alternatives considered

| Alternative | Why it is not enough |
|---|---|
| Only `exec-host-local` with WSL paths | The local transport is a host Node process; it is not the distro userland and has no bwrap fence |
| Only `exec-host-ssh` to a WSL sshd | Requires sshd, keys and a port inside the distro — zero-configuration arrival is the point |
| Put confinement in the registry | The registry should not know about WSL or bwrap; transports own execution processes |
| A provider-level takeover only (what this plugin does today) | Correct for the session world, but tool functions in `ctx.execHosts` still run unconfined |
| A permanent `HOST_UNSUPPORTED` warning | It tells the user the tool is gone; it does not make the tool usable |

### Questions for maintainers

1. Should the packages live beside `exec-host-local`/`exec-host-ssh`, and
   should the WSL provider ship a bundle or rely on a profile patch?
2. Is `systemd-run --user --scope` supervision acceptable in the provider, or
   should the registry own a generic lease/supervisor?
3. For the tool surface: prefer marking the document tools `host: 'bound'`,
   or add an explicit local-fallback policy to `tool-exec-host`? The plugin can
   implement either side but cannot change upstream defaults alone.
4. Should managed Node/ripgrep installation move into a shared helper used by
   both `exec-host-ssh` and `exec-host-wsl`, rather than being duplicated?

---

## 中文

### 摘要

官方 execution-host 家族已有 `exec-host-local`、`exec-host-ssh` 和
`exec-host-ssh-config`，但没有 WSL provider。Windows 是桌面主场景，而 WSL 是
大多数 Windows 用户的 Linux 世界。一个 WSL 发行版既不是 `exec-host-local` 的
托管 Node 进程（它是独立的 Linux userland），也不是 `exec-host-ssh` 的目标
（没有网络，也没有 sshd）。

本提案请求补齐 `exec-host-wsl` 与 `exec-host-wsl-config`，保持与现有 provider
家族同形，并给出 `dsh-plugin-wsl-env` 已经验证过的实现：官方 daemon、托管
Node/ripgrep、发行版内 `bubblewrap`、可选 systemd scope 监督。

同时请求 `tool-exec-host` 做一个小配套改动：选中远端 host 时，不应因为某个工具
尚未声明 `host: 'bound'` 就静默缩小模型可见的工具面。

### 问题

在 Windows 上，需要 WSL 内文件或程序的工具只有三种选择：

1. 接管 `ctx.fs` / `ctx.subprocess` / `ctx.sandbox`（本插件当前做法），即整个
   session 级的执行世界；
2. 在宿主进程运行，文件系统和工具链都不对；
3. 使用 execution host，即 `exec-host` 家族本来要覆盖的中间层。

目前没有 WSL provider。上游自己的 README 明确说 execution process 不是沙箱：
它的 `fs`/`exec` 用 daemon 机器的权限。对可信本机或 SSH 可以接受，但 WSL 位于
Windows 桌面内，本插件存在的意义就是用 `bubblewrap` 围栏命令；只靠随包 transport
的 WSL provider 会让工具 I/O 绕过这道围栏。

### 建议形态

对齐 `exec-host-local` / `exec-host-ssh`：

| 包 | 职责 |
|---|---|
| `@deepseek-ai/dsh-exec-host-wsl` | 单个发行版：注册 handle、部署官方 `daemon.js`、经 `wsl.exe` 启动、提供 transport |
| `@deepseek-ai/dsh-exec-host-wsl-config` | 通过 `wsl.exe -l -q` 发现发行版，为每个发行版惰性注册一个 host |

Transport 需要：

1. 解析官方 `@deepseek-ai/dsh-exec-host/daemon.js`，不 fork、不引入第二套协议。
2. 通过 stdin 部署到发行版的内容寻址缓存，校验 SHA-256，然后启动：
   `wsl.exe -d <distro> --exec bwrap <profile> -- node <daemon> serve --stdio`。
   profile 绑定工作区与可写根，与插件的命令路径一致；`--die-with-parent`、
   PID/网络 namespace 都可保留。
3. 返回 `ExecHostChannel`：`security: { kind: "authenticated-transport" }`
   （与 `exec-host-local` 相同，provider 拥有本地 `wsl.exe` 进程）；`ended`
   来自进程退出与 stderr；`close` 终止 scope。
4. 可选在 `systemd-run --user --scope` 下运行 daemon 并带 lease，避免宿主连接
   断开后 daemon 与其 `exec` 进程组残留；这是随包 transport 留给 provider 的
   监督能力。
5. 按需安装运行时。`exec-host-ssh` 已用 `BOOTSTRAP_RELEASES` 安装 Node/ripgrep；
   WSL 应复用同一组固定 release，而不是要求发行版预装 `node`：
   - 目标：由 `uname -m` 得到 `linux-x64` / `linux-arm64`；
   - 缓存：`~/.cache/dsh-wsl/exec-host/daemon/<sha256>/daemon-<major>.js`
     与 `~/.cache/dsh-wsl/exec-host/node/<version>/`；
   - 校验 release SHA-256；发行版不能下载时，在宿主下载后经 stdin 送入发行版
     `tar`。

`0.3.0-rc.1` 的 daemon 是协议 1.0，且没有可选 capability，因此无需协议升级。

### 与 Host 选择 UI 的集成

`@deepseek-ai/dsh-client-ui-exec-host` 本身已经对 `ctx.execHosts` 通用：列 host、
通过 `ExecHostFiles` 浏览目录、通过 `ctx.toolExecHosts` 记录选择。它随包的 bundle
会插入 `exec-host-ssh-config`，所以 WSL 组合要么：

- 用 profile patch 插入 `exec-host` + `exec-host-wsl-config` +
  `tool-exec-host` + 现有 `client-ui-exec-host`，跳过 SSH config；本插件的
  `examples/exec-host-wsl.cordis.patch.yml` 已这样做；要么
- 上游提供 `client-ui-exec-host-wsl` bundle。

前者足以证明集成可行；后者是打包选择。

### 配套请求：不要静默缩小工具面

`tool-exec-host` 只路由声明 `host: 'bound'` 的工具；其他工具在选中 host 后以
`HOST_UNSUPPORTED` 拒绝。`0.3.0-rc.1` 的 bound 面是 bash、read、write、edit、
apply_patch、read_image、glob、grep、run_code。`document_*`、`present`、`lsp`
是仅本地工具，选中 WSL host 后会静默不可用，尽管它们的工作正是远端文件系统能
承担的。

建议两条路：

1. 把已经走 `exec.files`/`exec.host` 的文件/文档工具标为 `host: 'bound'`；
   `exec-host-fs` 已有同样的 `fileOperation` 语义。`lsp` 较难，因为它的 stdio
   进程也属于同一执行世界，需要 execution-host LSP transport——这正是
   `packages/ssh` 已经解决过的成对问题。
2. 给 `tool-exec-host` 增加显式的 host fallback（例如 `unsupported: 'local'`），
   让未声明 `host: 'bound'` 的工具回到本地而不是失败。这是策略问题，不是机制
   问题：静默 fallback 可能制造 host 轴本来要避免的 wrong-tree 执行；若增加，
   必须在 prompt 和结果里显式说明。

本插件目前用 `wsl_doctor` 的 `exec-host.tool-surface` 诊断该缺口，并把两种模式
写进文档；上游支持比永久告警更好。

### 证据

插件实现已在 `0.3.0-rc.1` 上验证：

- `environment-wsl`/`-config` 使用同一套 registry/transport 形态；真实 daemon
  组合测试在每次单测中通过假 `wsl.exe` 跑 `exec`、`fs`、`origin` RPC。
- `test/environment-wsl.test.mjs` 覆盖 daemon 部署、协议 banner、Node 引导
  （SHA-256、发行版下载、宿主上传回退）、bwrap 组合、systemd scope 与 teardown，
  18/18。
- 插件完整套件在 `0.3.0-rc.1` 上 220/220；
  `check:upstream --strict-upgrades` 通过，bound 工具源码 9/9。
- `examples/exec-host-wsl.cordis.patch.yml` 组成了 registry、WSL 发现、
  `tool-exec-host` 与现有 host picker；插件特有部分只有 transport。

这是本地原型，不是已发布的上游包；提案请求的是打包形态与缺失策略，不是第二套
实现。

### 非目标

- 不 fork daemon、不引入第二套 wire protocol、不改 registry。
- 不引入 workspace identity seam：handle 保持不透明。
- 不改插件级 WSL 世界；需要完整 session 世界的工具仍走 Layer A。
- 除 daemon 需要的固定运行时外，不做自动远端 provisioning；缺运行时给出命名
  错误与补救。

### 备选方案

| 方案 | 不足 |
|---|---|
| 只用 `exec-host-local` + WSL 路径 | 本地 transport 是宿主 Node 进程，不是发行版 userland，也没有 bwrap 围栏 |
| 只用 `exec-host-ssh` 连 WSL sshd | 需要 sshd、密钥和端口，失去零配置接入的意义 |
| 把围栏放进 registry | registry 不应知道 WSL/bwrap；execution process 归 transport 所有 |
| 只做插件级 takeover | 对整个 session 正确，但 `ctx.execHosts` 里的工具函数仍未围栏 |
| 永久 `HOST_UNSUPPORTED` 告警 | 只是告诉用户工具没了，没让工具可用 |

### 请维护者回答

1. 包是否放在 `exec-host-local`/`exec-host-ssh` 旁？WSL provider 是否配 bundle，
   还是靠 profile patch？
2. `systemd-run --user --scope` 监督放在 provider，还是 registry 提供通用
   lease/supervisor？
3. 工具面：优先把 document 工具标 `host: 'bound'`，还是给 `tool-exec-host`
   增加显式本地 fallback？插件可以配合实现任一侧，但改不了上游默认值。
4. 托管 Node/ripgrep 是否抽成共享 helper，供 `exec-host-ssh` 与
   `exec-host-wsl` 共用？
