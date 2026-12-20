# Layer A / Layer B feature handoff plan

Date: 2026-12-20. Status: plan; current defaults are unchanged.

> **UX-first revision**: ordinary users do not choose Layer A/B or configure
> `runtimeMode`. They choose only a workspace; its type selects one internal
> engine atomically. This supersedes any user-facing mode-switch draft below.

## Goals and principles

Layer A (`preset-wsl` / `wsl-shell` / `wsl-fs`) and Layer B (official
`exec-host` + `tool-exec-host` + WSL daemon) may coexist in the repository, but
one profile and one Session must enable only one execution mode. They share
transport and observability, not two model-facing execution surfaces.

1. Each feature has exactly one execution owner at a time; the other mode must
   be explicitly unavailable or fail closed, never silently fall back local.
2. The profile selects the mode (`layer-a` default, `layer-b` opt-in). Changing
   mode requires a new Session; no mid-session automatic handoff.
3. Plugin bridges inside Layer B are compatibility adapters only. Each one has
   an exit condition and is removed once an upstream native feature takes over.
4. Fail-closed is a valid stage, not a claim of support.

## Interface names (internal technical docs only)

- **WSL-ENV API**: the plugin-owned WSL provider service contract (such as `wsl-shell`, `wsl-fs`); stable and the default path.
- **DSH ExecHost API (experimental)**: the official `ctx.execHosts` / `tool-exec-host` execution-host protocol; on rc.4 it still needs plugin adapters for the Electron runtime, placeholder markers and remote bridges.

Use these names in architecture diagrams, technical notes and troubleshooting only. The ordinary UI keeps "WSL folder" and "Remote WSL workspace (experimental)" and never shows interface names.

## Mode boundary

| Dimension | Layer A `layer-a` | Layer B `layer-b` |
|---|---|---|
| Workspace | `\\wsl.localhost\<distro>\...` | Windows placeholder store + marker |
| Model execution surface | `preset-wsl` + plugin `wsl-shell` / `wsl-fs` | dedicated B preset + official bound tools + WSL daemon |
| `ctx.execHosts` | disabled / absent from UI | required; hosts only from confined WSL provider |
| `remoteWorkspaceStore` | must be empty | required; all bridges share one value |
| Write owner | plugin fs-routing | official host-bound file tools; plugin routes only non-bound consumers |
| Shell | plugin `wsl-shell` | bound `tool-bash` → daemon bash (`pwsh` disabled) |
| Conflict policy | B row/non-empty store → startup or doctor refusal | A preset or UNC workspace bound to host → refusal |

## Feature handoff matrix

| Feature | Current A owner | B status / temporary owner | Handoff trigger and exit condition | Forbidden overlap |
|---|---|---|---|---|
| Profile mode | default | must opt into `layer-b` | mode guard controls row activation | mixed config must error, not rely on convention |
| Workspace entry | auto-preset + WSL UNC | placeholder marker + host choice | B needs dedicated preset; A Session must not select host | WSL host bound to A UNC must be refused |
| File read/list/stat | plugin WSL fs | official bound `tool-fs` + daemon | real Desktop read/glob passed; keep B contract tests | B must not use A `wsl-fs` |
| grep/search/watch | plugin WSL index/watch | bound grep/glob passed; watch/index remain plugin bridge | remove bridge when upstream remote search/watch lands | never double-subscribe watch |
| write/edit/apply_patch/delete/move | plugin WSL fs | official bound tools write through daemon | per-operation permission/version/rollback E2E before complete | placeholder disk is never written directly |
| shell | preset `wsl-shell` | B needs dedicated preset bound `tool-bash`; Windows standard's pwsh is not complete | `pwd/hostname/ls` really execute in daemon; B preset excludes plugin wsl-shell/fs | one Session never has two shells |
| background jobs | systemd session scope | incomplete; must not use a Host job | remote lifecycle/cancel/reclaim implemented and tested | Host background job is not remote |
| terminal sidebar | plugin subprocess WSL distro | only placeholder→remote terminal mapping | upstream remote terminal takes over; today A capability + B navigation bridge | B must not start Layer A provider |
| turn changes/diff/hunk | upstream recorder + plugin fs | plugin `workspace-changes-wsl` merged service routes by cwd | remove replacement once upstream remote recorder lands | never double-record a turn |
| `@` file references | plugin WSL index | plugin root-fs remote index bridge | remove when upstream remote index takes over | no fallback to placeholder index |
| `present` / Open in app | plugin | present through routed root fs; Open in app Remote-WSL URI | plugin navigation adapters stay | never read fake local placeholder content |
| `run_code` / PTC | WSL runtime in preset | **fail-closed** | only after real WSL daemon execution without local fallback | refuse, do not execute on Host |
| `document_*` / LSP | full Layer A WSL surface | **fail-closed** | upstream remote-host support or permanently A-only | never silently run local in B |
| subagent / worktree | inherit A preset | unimplemented; explicitly unavailable | inheritance, policy, cancel parity verified | child never falls back to A or local |
| permissions/sandbox/approval | plugin WSL policy | daemon bwrap + host-bound calls | shared semantics table; per-tool B policy tests | no double policy on one call |
| environment facts/env | UNC resolves distro | marker resolves distro (shared helper) | one resolver reads one coordinate per mode | conflicting distro/cwd never both emitted |
| ordinary Host local Sessions | preserved | preserved | outside both WSL execution modes | not taken over |

## Staged handoff plan

### H0 — mode guard and vocabulary first

- Keep the internal engine enum, but expose no user switch; workspace type selects one engine atomically at Session creation.
- `layer-a`: require an empty `remoteWorkspaceStore`; disable or omit B-only
  rows (`exec-host`, provider, `tool-exec-host`, `client-ui-exec-host`).
- `layer-b`: require a non-empty store; disable `preset-wsl` and auto-preset's
  WSL selection; mode activates B-only rows.
- doctor adds `mode.mixed`: both execution surfaces enabled is a failure.
- runtime guard in `layer-b`: reject A UNC workspace bound to WSL host; reject
  an A preset on a placeholder Session; retain marker/cwd checks.
- acceptance: pure A, pure B, mixed-refusal configurations; no A regression.

### H1 — minimal self-contained Layer B loop

- Provide a B dedicated standard preset based on rc.4 standard: enable bound
  `tool-bash`, disable `pwsh`, and exclude plugin `wsl-shell` / `wsl-fs`.
- Use the implemented matching-Electron V8 runtime; prove bash
  `pwd/hostname/ls` executes through the `wsl-ubuntu` daemon in a real Session.
- Prove read/write/edit/apply_patch/grep/glob all use host-bound routing with no
  local fallback.
- acceptance: recorded host choice, per-tool exec.host, daemon process, real
  exit output.

### H2 — align change tracking and file bridges

- Verify B write turn summary, hunks, recovery and move-local cleanup.
- Declare `fs-routing` / `subprocess-wsl` shared transport adapters; inventory
  every non-bound consumer (present, references, terminal navigation).
- Keep Host-local recorder behavior tests.
- acceptance: B turn diff parity with A; no real write to placeholder files.

### H3 — navigation, terminal and references wrap-up

- Validate `@` references, terminal path mapping, Open in app, environment
  facts, preflight and cwd prompt in real B Sessions.
- Mark each as permanent plugin adapter or upstream-retired.
- acceptance: no Layer A provider participates in B Session evidence.

### H4 — advanced capability handoff one by one

- Suggested order: background jobs → run_code/PTC → worktree/subagent → LSP →
  document_*.
- Change fail-closed to supported only after real remote implementation and
  permission/cancel/reclaim E2E pass.
- acceptance: no new silent Host execution path.

### H5 — convergence and possible upstream replacement

- Once upstream ships official remote workspaces/exec policy, map the same
  handoff matrix to upstream implementations and retire plugin compatibility
  rows one by one.
- Layer A remains the WSL UNC native workspace mode; it is never B's automatic
  fallback.
- Default cutover is a separate project, not an incidental H0–H4 change.

### Minimal user-visible copy

The add-workspace menu shows two small cards with one line each:

- **WSL folder**: Open an existing WSL directory directly; full features, recommended for daily use.
- **Remote WSL workspace (experimental)**: Connect a project in WSL to DSH; files stay in their original directory and tools run inside WSL. Some features are not supported yet.

After selection, the new-session page keeps only one current-type line, with no internal engine name:

- `WSL folder · tools run in WSL`
- `Remote WSL (experimental) · files stay in WSL · tools run in WSL`

The create wizard can add one line below its title: `Files stay in their WSL directory (no copy or move); tools run inside WSL.` Never show marker, Layer A/B, preset, host or V8 terms.

## User interaction (the only entry)

Users see only "open a WSL folder" and a properly launched "create remote WSL
workspace". Workspace type selects the internal engine and cannot switch during
a Session. UI exposes no A/B mode switch, dual preset choice, Electron/V8 or
`remoteWorkspaceStore` knobs. Developer diagnostics remain out of the normal
path. The remote WSL entry stays behind an experimental gate and is not shown
in ordinary profiles until the main workflow is complete.

First exclusivity guard now landed: once Layer B `remoteWorkspaceStore` is
configured, the legacy host selector refuses a Layer A WSL UNC workspace bound
to an execution host.
