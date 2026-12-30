# Execution-host tools: what runs on a selected WSL host

Status: audit against DSH `0.3.0-rc.1`, 2026-12-14.

`exec-host-policy` doesn't move every tool to the selected host. It only rewrites
entries that declare `host: 'bound'`; omitted entries are local-only and are
refused with `HOST_UNSUPPORTED` before policy. `host: 'explicit'` and
`host: 'independent'` entries take no target machine and run under any
selection. The decision is in
[`packages/core/tools/src/pipeline.ts`](https://github.com/deepseek-ai/deepseek-harness/blob/dsh-v0.3.0-rc.1/packages/core/tools/src/pipeline.ts);
the tool-side declaration is in
[`packages/core/tools/src/contracts.ts`](https://github.com/deepseek-ai/deepseek-harness/blob/dsh-v0.3.0-rc.1/packages/core/tools/src/contracts.ts).

## The bound surface

| Tool | Upstream source | Selected WSL host |
|---|---|---|
| `bash` | `packages/shell/tool-bash` | runs in the distro |
| `read`, `write`, `edit`, `apply_patch`, `read_image` | `packages/fs/tool-fs` | runs on the distro filesystem |
| `glob`, `grep` | `packages/fs/tool-fs-search` | runs on the distro filesystem |
| `run_code` | `packages/core/tool-registry-ptc` | runs inside the distro through `ptc-runtime-wsl` (refused while that row is not mounted) |

These are the tools the WSL execution-host example is for. The list is pinned
by Leg 8 of `check:upstream`: it reads each source above and requires
`host: 'bound'` to remain. A future upstream change that turns one of them
local-only fails the gate with a pointer to this document.

## Independent tools

Tools that touch no target machine — planning, questions, todo, jobs, skills,
web search/fetch, workflow, goals, schedules, subagents, team, session
listing/control, the plan mode, Cordis tools, the plugin market, and similar —
declare `host: 'independent'` (or are otherwise target-free) and keep working
under any selection. They are not evidence that the selected host works; they
simply don't consume it.

## Local-only tools

These are in the shipped presets and declare no `host` upstream. The right-hand
column is what a Session gets under a selected WSL host once this plugin's
Layer B rows, `run-code-guard` included, are mounted:

| Tool | Behavior under a selected WSL host |
|---|---|
| `document_convert`, `document_recalculate` | works by default: `run-code-guard` registers them with `host: 'independent'` and wraps `execute`, validates that the output lies inside `officeKit.outputDirectory`, maps it to `/mnt/<drive>/...`, then confirms through the exec-host daemon that the file is visible, readable and byte-size consistent. Parsing still runs in the Windows-host OfficeKit; masked/unreadable drives, non-drive output paths and explicit host inputs from a WSL session fail closed |
| `document_render` | works: the `run-code-guard` row registers it with `host: 'independent'` and it reaches the distro through the routed `ctx.fs` |
| `present` | works: bridged the same way as `document_render` |
| `enter_worktree`, `exit_worktree` (when `tool-worktree` is mounted) and `ctx.worktrees` / pre-start worktree UI | works: `run-code-guard` promotes `enter_worktree` / `exit_worktree` and bridges `ctx.worktrees` (`inspectSource`, `baseBranches`, `create`, `enter`, `exit`, `readMissing`, `restore`, `continueInProject`, `refuseHostInWorktree`, `removeCheckout`); Git runs inside the distro through the exec-host daemon, the pool stays under the remote workspace repository's `.agents/worktrees`, and the local placeholder uses a virtual subpath `<localRoot>/<pool>/<branch>` switched atomically alongside the distro POSIX cwd via `workingDirectory.set` with `plugin:worktree/created` / `entered` records (no extra directories are created on Windows). Creation and restoration require write access (read-only Sessions are refused); local/Layer A keep the upstream implementation and non-WSL hosts remain refused. |
| `lsp` (when the Layer B preset's `lsp-wsl` group is mounted) | works: upstream `dsh-lsp` / `dsh-lsp-stdio` / `dsh-tool-lsp` run in an isolated group, where the plugin's `lsp-fs-wsl` and `lsp-subprocess-wsl` adapters map placeholder workspaces (including worktree subpaths and `host.cwd` propagated by `run-code-guard`) to distro POSIX coordinates, read source files through the exec-host daemon (read-only), and start language servers inside the distro through `wsl.exe` + `bwrap` (read-only root, private writable `/tmp`); non-WSL hosts remain refused. Default servers are `clangd` and `typescript-language-server` (bare commands resolve on the distro PATH, so install them in the distro; edit the group's `servers` in the profile to change them). The `wslEnvironmentPolicy` snapshot from `environment-wsl-config` and the shared `lsp-confinement` cache mirror `interopVisibility`, `networkIsolation: none`, `denyReads`, and `socketIsolation` (including `Balanced` / `Strict` postures) into both `lsp-fs-wsl` (denying direct reads and symlinks targeting denied paths with `FS_READ_DENIED`) and the LSP `bwrap` profile (skipping masks under private `/tmp`; failing closed when masks are unresolved, expired, or probe-failed) |
| `pwsh` (disabled in the WSL preset) | `HOST_UNSUPPORTED` |
| `load_workspace_dependencies` (when the Desktop tool is mounted) | `HOST_UNSUPPORTED`; it returns the Windows-local bundled runtime, not a WSL host runtime |
| `terminal_*`, `user_terminal_*` (no `host` upstream either) | work: bridged to `host: 'independent'` and run through the routed `subprocess-wsl` / `sandbox-wsl` |
| `timeline_*` (`@deepseek-ai/dsh-timeline`, no `host` upstream either) | work: `run-code-guard` promotes them to `host: 'independent'` on WSL execution hosts (covering pre-loaded global registrations via `ToolsService.selectBaseRoot`); non-WSL `ssh-*` hosts remain denied, and the guard steps back automatically once upstream declares `host: 'independent'` |

`run_code` declares `host: 'bound'` upstream, but its program body runs in
whichever `ctx.ptcRuntime` the Host process holds, so on its own a selected
WSL host would move only the nested tool calls while the model-authored code
ran on Windows. The `ptc-runtime-wsl` row closes that gap: it wraps the root
runtime and routes a call whose cwd or sandbox policy resolves to a WSL
workspace (Layer B placeholder or selected WSL host, and Layer A UNC) to an
upstream Node PTC worker started inside the distro by the distro's Node, under
the `bwrap` confinement the Session's policy asks for. The worker's fd 7
control channel crosses `wsl.exe` over stdio, since `wsl.exe` forwards only
stdin/stdout/stderr. While that row is mounted and the upstream worker bundle
resolves, `run-code-guard` lets `run_code` through on a confirmed WSL host and
`wsl_doctor` drops its `exec-host.ptc-runtime` warning. Otherwise `run_code`
stays refused for a Layer B placeholder or a selected WSL host, exactly as
before. The bridged tools above are refused on a non-WSL execution host
(`ssh-*`), and so is `run_code`.

A `danger-full-access` Session skips the per-call `bwrap` profile; on a Layer B
workspace the worker then still runs inside the daemon's outer profile while
`environment-wsl-config` keeps its sandbox on.

For Python/Node work when `ptc-runtime-wsl` is not mounted, use `bash` inside the distro and its own
tools; `document_convert` / `document_recalculate` work through the path-mapping bridge when the
Windows drive is visible by default (parsing still happens in the Windows-host OfficeKit, outside
the WSL sandbox). Under `interopVisibility: masked`, or when parsing must be
confined inside the distro, use a local-host Session or the `preset-wsl` Layer A path.

A tool without a declared host is refused before the plugin's Layer A
providers can serve it. A host-selected Session therefore has a narrower
surface than a `preset-wsl` Session, even when both point at the same distro.

## Third-party plugin tools

Upstream treats every registered tool that omits `ToolDefinition.host` as
local-only: whenever a Session selects any non-local execution host (SSH, WSL,
etc.), calls to that tool are refused with `HOST_UNSUPPORTED` before
`tools/pre-execute` runs. The rule does not look at where a tool comes from, so
it covers built-ins too: the standard preset's `plugin_manager` declares no
`host`.

`dsh-plugin-wsl-env` deliberately does not hardcode or auto-promote third-party
tools to `host: 'independent'` (unlike built-in `present`, `document_render`, `lsp`,
`document_convert`/`document_recalculate` (which only validate and map Windows
OfficeKit output; Office parsing stays on the host) and
`enter_worktree`/`exit_worktree` (scoped to the current remote workspace
repository's `.agents/worktrees`, bridging `ctx.worktrees` pre-start, branch
validation, and lifecycle while materializing empty local placeholder
directories so host-side spawns do not fail with `ENOENT`),
`terminal_*`/`user_terminal_*`, whose underlying providers are owned by this
plugin, and the official built-in `timeline_*` tools, which only read/write
session-log and in-memory projection state without touching the host
filesystem), because third-party tools may touch the Windows host filesystem
without WSL isolation, and hardcoding introduces fragile cross-plugin coupling
and load-order dependencies.

- **For third-party plugin authors**:
  1. Explicitly declare `host: 'independent' | 'bound' | 'explicit'` in
     `defineTool(...)` (use `'independent'` for host-memory or target-free
     tools).
  2. If the plugin needs the active remote directory under Layer B, read
     `workingDirectory.host(session)`; `workingDirectory.get(session)` returns
     the local placeholder path by upstream contract.
- **For users**: `wsl_doctor`'s `exec-host.tool-surface` check reports both
  built-in local-only tools and every other registered tool that omits `host`,
  third-party or built-in. Until a plugin you maintain declares `host` for its
  tools, switch the Session to the local host or use the `preset-wsl` (Layer A)
  path for those tools.

## What this means for this plugin

- **Layer A mode (compatibility path)** (a `\\wsl.localhost\<distro>\...`
  workspace not yet converted to Layer B, `preset-wsl`, or `defaultMode: a`) is
  still the full WSL surface: shell, files, search, terminals, git, picker,
  previews, ports, document tools and `present` all go through the plugin's
  providers.
- **Layer B preset (default)**: the shipped `preset-wsl-exec-host` declares
  `wsl-exec-host` and displays as "Standard mode (WSL)"; it is the default for
  new WSL workspaces and the target of the one-shot Layer A migration. It
  derives from the 0.4.1-alpha.1 `ptc` preset (Agent Mode: `tool-registry-ptc`
  mounted, `run_code` the only directly callable tool) with bound `tool-bash` enabled
  and `tool-pwsh` / `tool-cua` disabled, and no plugin `wsl-shell`/`wsl-fs`/doctor rows; it
  still needs the official exec-host bundle.
- **Layer B mode** (the New Session host option from
  `examples/exec-host-wsl.cordis.patch.yml`) is the official execution-host
  path. On 0.4.1-alpha.1 first add `@deepseek-ai/dsh-client-ui-exec-host` to
  `dsh.profile.bundles`, then add this plugin's WSL provider under
  `insert:`. It covers the bound tools plus every independent tool, and is the
  right choice when the workflow is read/write/edit/bash/glob/grep/run_code.
- Mounting both works, but the Session must still open a WSL workspace for
  `preset-wsl` to select the same distro. Selecting the host does not move the
  local workspace, and it does not make local-only tools fall back to Layer A.
- This plugin declares `host: 'independent'` only for the tools whose
  providers it owns and routes into the distro (`present`, `document_render`
  and the persistent terminal tools), the LSP isolation group (`lsp` tool with
  WSL fs/subprocess adapters), the Office output path bridge
  (`document_convert` / `document_recalculate`, which leaves Windows OfficeKit
  parsing unchanged), the WSL worktree bridge (`enter_worktree` /
  `exit_worktree` and `ctx.worktrees` pre-start and lifecycle, scoped to the current remote workspace repository's
  `.agents/worktrees`), plus the official built-in `timeline_*`
  tools (which touch only session-log and in-memory projection state), and
  promotes nothing else. A third-party tool stays out of Layer B until its own
  plugin declares `host`; a built-in local-only tool becomes host-capable
  upstream (`host: 'bound'`) or it stays out of Layer B.
- The official `execHostPolicy` remote workspace owns host/workspace binding
  itself; this plugin adds no host-selection guard or workspace-mismatch
  doctor check. The tool-surface
  and UI differences above are staged gaps on the way to Layer A parity, not
  the final definition of Layer B; the convergence plan lives at
  `docs/superpowers/plans/2026-12-20-layer-b-convergence.md` in the repository
  (not shipped in the npm package).

The recommendation is therefore explicit: use Layer A for Office
workflows that must be parsed inside WSL isolation (`document_convert` /
`document_recalculate` work in Layer B when the Windows drive is visible, but
parsing still runs on the Windows host) and `preset-wsl`; `enter_worktree` / `exit_worktree` and the `ctx.worktrees` pre-start worktree UI work through the WSL worktree bridge inside the current repository; use Layer B for the bound production
loop; don't pretend the two modes have the same tool surface. `wsl_doctor`
reports this gap as `exec-host.tool-surface` when a confined WSL host is
selected: it lists every tool without a declared host as the Session's Agent
sees it — the built-in local-only tools and anything else, third-party or
built-in — with the remedies (switch host, use Layer A, or declare `host` on a
tool from a plugin you maintain); it also resolves the doctor distro from that
host (`wsl-<distro>` or the display name) when the workspace is local.
