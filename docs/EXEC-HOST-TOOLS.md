# Execution-host tools: what runs on a selected WSL host

Status: audit against DSH `0.3.0-rc.1`, 2026-12-14.

`tool-exec-host` doesn't move every tool to the selected host. It only rewrites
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
| `run_code` | `packages/core/tool-registry-ptc` | the PTC root runs on the host |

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

These are in the shipped presets and do **not** declare `host: 'bound'`:

| Tool | Behavior under a selected WSL host |
|---|---|
| `document_render`, `document_convert`, `document_recalculate` | `HOST_UNSUPPORTED` |
| `present` | `HOST_UNSUPPORTED` |
| `lsp` (when mounted) | `HOST_UNSUPPORTED` |
| `pwsh` (disabled in the WSL preset) | `HOST_UNSUPPORTED` |
| `load_workspace_dependencies` (when the Desktop tool is mounted) | `HOST_UNSUPPORTED`; it returns the Windows-local bundled runtime, not a WSL host runtime |

For Python/Node work on a WSL execution-host Session, use `bash` inside the distro and its own
tools; for document workflows that need the bundled Office runtime, use a local-host Session or
the `preset-wsl` Layer A path.

`tool-exec-host` refuses the call before the plugin's Layer A providers can
serve it. A host-selected Session therefore has a narrower surface than a
`preset-wsl` Session, even when both point at the same distro.

## What this means for this plugin

- **Layer A mode (compatibility path)** (a `\\wsl.localhost\<distro>\...`
  workspace not yet converted to Layer B, `preset-wsl`, or `defaultMode: a`) is
  still the full WSL surface: shell, files, search, terminals, git, picker,
  previews, ports, document tools and `present` all go through the plugin's
  providers.
- **Layer B preset (default)**: the shipped `preset-wsl-exec-host` declares
  `wsl-exec-host` and displays as "Standard mode (WSL)"; it is the default for
  new WSL workspaces and the target of the one-shot Layer A migration. It
  derives from the 0.4.0-alpha.1 standard preset with bound `tool-bash` enabled
  and `tool-pwsh` disabled, and no plugin `wsl-shell`/`wsl-fs`/doctor rows; it
  still needs the official exec-host bundle. `examples/layer-b-preset.cordis.patch.yml`
  is explanatory only.
- **Layer B mode** (the New Session host option from
  `examples/exec-host-wsl.cordis.patch.yml`) is the official execution-host
  path. On 0.4.0-alpha.1 first add `@deepseek-ai/dsh-client-ui-exec-host` to
  `dsh.profile.bundles`, then add this plugin's WSL provider and guard under
  `insert:`. It covers the bound tools plus every independent tool, and is the
  right choice when the workflow is read/write/edit/bash/glob/grep/run_code.
- Mounting both works, but the Session must still open a WSL workspace for
  `preset-wsl` to select the same distro. Selecting the host does not move the
  local workspace, and it does not make local-only tools fall back to Layer A.
- Do not patch upstream tool definitions from this plugin. A local-only tool
  becomes host-capable upstream (`host: 'bound'`) or it stays out of Layer B.
- On the rc.4 legacy host-selection shape, the `exec-host-workspace-guard` row
  permits a confined WSL host only with a WSL-native workspace of the same
  distro (rejecting Windows paths, `/mnt/<drive>`, cross-distro workspaces and
  non-POSIX remote cwd), before `toolExecHosts.set()` records the selection;
  `wsl_doctor` also reports `exec-host.workspace`. The next-line
  `execHostPolicy` remote workspace owns this binding itself. The tool-surface
  and UI differences above are staged gaps on the way to Layer A parity, not
  the final definition of Layer B; the convergence plan lives at
  `docs/superpowers/plans/2026-12-20-layer-b-convergence.md` in the repository
  (not shipped in the npm package).

The recommendation is therefore explicit: use Layer A for document/LSP/present
workflows and `preset-wsl`; use Layer B for the bound production loop; don't
pretend the two modes have the same tool surface. `wsl_doctor` reports this gap
as `exec-host.tool-surface` when a confined WSL host is selected, naming the
affected tools and both ways out; it also resolves the doctor distro from that
host (`wsl-<distro>` or the display name) when the workspace is local.
