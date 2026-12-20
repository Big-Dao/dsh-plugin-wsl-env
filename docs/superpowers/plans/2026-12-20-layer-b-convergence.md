# Layer B evolution plan: reach Layer A parity on the official foundation

Status: started (2026-12-20). This plan replaces the earlier wording that
permanently limited Layer B to a "core tool subset".

## Goal and invariants

Layer A is the current complete WSL integration. Layer B is the next-generation
WSL integration rebuilt on the official `ctx.execHosts` / `ctx.exec-host` /
`exec-host-policy` / `client-ui-exec-host` foundation. Its end state is full
parity with Layer A in a WSL workspace, then becoming the default; current
gaps are staged limitations, not permanent product boundaries.

Invariants:

1. **Real WSL workspace**: the workspace, files, commands, search and Git use
   the target distro's real directory as the sole source of truth. A Windows
   local project directory is never a Layer B workspace; a Windows-side empty
   placeholder and metadata remain only where the upstream workspace registry
   requires them.
2. **Same distro**: even the legacy compatibility phase requires the workspace
   distro and execution host to name the same distro; never mix two distros.
3. **No Windows fallback**: a mismatched workspace/host, unreachable host,
   stopped distro or unloaded provider fails explicitly or returns to Layer A,
   never silently executing on Windows.
4. **Official foundation first**: reuse the upstream daemon, registry, remote
   workspace and host policy. The plugin adds only WSL transport, confinement,
   supervision, discovery, diagnostics and capability adapters; it does not
   fork the protocol.
5. **Current upstream gaps are not the end state**: file tree, terminal,
   local-only tools and local `run_code` execution all enter the convergence
   matrix and are closed one by one with real acceptance gates.

## Upstream baseline correction

- In `0.3.0-rc.4`, `client-ui-exec-host` is only a Session host option: the
  local Session directory stays put while host and directory are chosen
  separately. That release cannot enforce "the workspace is the remote WSL
  directory" outside the plugin.
- Upstream `master` has evolved `client-ui-exec-host` into remote workspaces:
  pick a directory on the host, create only an empty local placeholder and
  `<id>.json`, and bind Sessions of that workspace to that host and WSL
  directory. The next plugin pin should consume that model.
- Therefore B0 starts with diagnostics and path validation to fence off bad
  combinations. Enabling the enforcing entry waits for the next pin to bring
  the remote-workspace API, or the plugin explicitly rejects the old version
  and points to Layer A.

## Stages

| Stage | Goal | Key delivery | Acceptance |
|---|---|---|---|
| B0 current | Baseline and bad-combination fence | convergence matrix; Layer B path/workspace diagnostic; target-pin remote-workspace adaptation; opt-in composition | non-WSL or cross-distro workspaces reported/rejected; Layer A default unchanged |
| B1 | Align core file workspace | file tree/preview/diff read the real WSL source; changes/watch; unified policy | core development no longer needs Layer A file views |
| B2 | Align UI and terminals | remote terminal, picker, present, ports, background tasks | UI experience matches Layer A |
| B3 | Align model tools and security | host-aware document/LSP/present; `run_code` program itself does not run on Windows; subagent/worktree inheritance | security probes prove no silent local execution |
| B4 | Align stability and performance | lifecycle, upgrades, performance, multi-distro, real-machine matrix | full parity matrix green |
| B5 | Default cutover | Layer B becomes default, Layer A the compatibility fallback | users no longer choose A/B |

## B0 work breakdown

1. Add `src/exec-host-workspace.ts`: parse WSL UNC/remote Linux paths, detect
   Windows-drive or `/mnt/<drive>` truth, return structured `WSL_WORKSPACE_*`
   results.
2. Report `exec-host.workspace` in `wsl_doctor`: in the legacy host-selection
   phase, a confined WSL host paired with a Session workspace outside the same
   distro's WSL directory gets an actionable warning. The newer
   `execHostPolicy` remote workspace binds itself upstream and is not falsely
   reported.
3. At the next pin, move the example to the remote-workspace API and add the
   real admission guard (reject wrong host+workspace at Session start and on
   working-directory changes).
4. The B0 plugin-composition probe is now in the closed-app suite
   (`exec-host-workspace-guard.sh`: real Cordis + real `ExecHostRegistry` +
   compiled guard row). The full Desktop/Web end-to-end probe follows once
   the next pin brings official remote workspaces: a local Windows workspace
   + WSL host is rejected or clearly switched away; a WSL workspace executes;
   host/cwd/distro mismatch never falls back locally.

## B1 progress (2026-12-20)

Implemented and verified:

- `WslRemoteWorkspaceFiles` uses the official rc.4 `execHosts.define` +
  daemon `env.files` APIs for read-only list/lstat/stat/readText/readBytes and
  `runCommand`; the real `dsh-exec-host/daemon.js` composition test covers
  result validation, symlinks, truncation and rg output.
- `RemoteWorkspaceFilesRouter` reads the official `<store>/<id>.json` marker
  and maps local placeholder paths to the same distro's WSL paths.
  `fs-routing.remoteWorkspaceStore` now serves root `ctx.fs`
  stat/lstat/listDir/read/readBytes/readByteRange/streamText, refuses every
  mutation and watches remote metadata by 1-second polling into `fs/observed`.
- `subprocess-wsl.remoteWorkspaceStore` routes `workspace-files.search`
  placeholder rg spawns through `exec-host-files.runCommand` on the WSL
  execution host; the synthetic `SubprocessHandle` exposes a stdout stream,
  collected stderr and exit facts.
- These paths use only APIs available in rc.4; the official remote-workspace
  entry still waits for the next pin.

### Open gap: host coupling in turn change summaries / diffs

Upstream `packages/deliverables/workspace-changes` is not just a `git`
subprocess: `locateGitWorkspace` performs Host Node `copyFile`/`mkdtemp`/`rm`,
`recorder` writes scratch and captured copies with Host `fs` and opens
`workspace.root` directly, and capture/compare open Host paths. Routing git
spawns to WSL alone does not fix those Host filesystem calls, which still fail
or fall back to the read-only Windows placeholder for remote Linux roots.

Turn change summaries and deliverable diffs therefore need a dedicated remote
snapshot design (for example a plugin-owned remote snapshot service, or an
upstream-injectable remote workspace-changes backend). They cannot be fixed
by extending the existing `gitSpawnRewrite`. Until that lands, record this as
the remaining B1 gap: file tree, preview, search and file-watch refresh
already read the WSL source.

### Remote diff core landed; service wiring remains (2026-12-20)

- `RemoteGitSnapshots` (`5912bc8`) performs snapshot, tree-diff, blob reads and
  cleanup inside a WSL daemon using a private `/tmp` index/object store; a real
  daemon + git test covers it and fixed the racily-clean same-size edit case.
- `RemoteChangeRecorder` (`c06925a`) produces changed-file entries and both
  file sides; `compareRemoteText` / `diff()` (`50cdfab`) use `diff@9.0.0` to
  emit unified hunks shaped like upstream `WorkspaceFileDiff`, distinguishing
  binary, oversized and coarse timeout fallback.
- After explicit user authorization the plugin now replaces that service:
  `bd0401b` captures upstream `apply()` behind a proxy (Host/Layer A keeps its
  recorder) and provides one merged service whose remote-placeholder sessions
  use `RemoteChangeRecorder`; `1d9a651` verifies the turn-event to summary/diff
  chain.

### External dependencies of B2–B5

- The pinned rc.4 has no remote-workspace entry point; upstream master has also
  not published a release that promises `exec-host-policy` / remote
  `workspaces` compatibility.
- `terminal-controller`, local-only tools (`document_*`, `present`, `lsp`),
  `run_code` PTC host execution and subagent/worktree inheritance are still
  designed around Host sessions. Each needs implementation against the target
  pin or an upstream injectable seam; the current rc.4 cannot honestly finish
  them.
- Therefore B5 default cutover cannot be enabled before B2–B4 acceptance.

## Out of scope for this round

- Do not pre-write production code against unpublished master APIs; record
  the target contract only.
- Do not monkey-patch upstream tools or force local-only tools back onto
  Windows.
- Do not default-enable Layer B before B1-B4 acceptance.

## Current status after authorized replacement (2026-12-20, round 18)

- B1: remote file list/stat/lstat/read/search/watch, turn summary/diff core
  and the merged `workspaceChanges` service are implemented and tested with a
  real daemon/git repository plus event-flow tests. Real remote-workspace
  Desktop/Web end-to-end acceptance is still outstanding.
- B2: remote terminal (`a9708a4`), `@` references (`f04f921`), `present`
  allowlist (`1b1f4c9`), WSL environment facts (`148f817`), startup preflight
  (`66bcad9`) and model POSIX cwd/policy roots (`7674433`, `f217a3b`).
- B3: `run_code`, `lsp`, `document_*` fail closed in remote sessions
  (`9365765`, `66fdd21`, `1b1f4c9`); true remote PTC/document/LSP execution
  and subagent/worktree inheritance are still unimplemented.
- B4/B5: deterministic remote snapshot index refresh and pending-baseline
  cleanup landed, but full real-machine matrix, performance and default
  cutover remain.
