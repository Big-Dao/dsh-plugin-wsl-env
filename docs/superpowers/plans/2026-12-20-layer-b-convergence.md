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

## Out of scope for this round

- Do not pre-write production code against unpublished master APIs; record
  the target contract only.
- Do not monkey-patch upstream tools or force local-only tools back onto
  Windows.
- Do not default-enable Layer B before B1-B4 acceptance.
