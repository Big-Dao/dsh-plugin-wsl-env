# Upstream seam: next-line remote workspaces

Status: 2026-12-20, verified against the explicit `dsh-v0.3.0-rc.4` commit
`22a53e17f6b4c38096bfa655da76c46f2f9887b3` and local `master` source
`9e7a095561` while this plugin stays pinned to `0.3.0-rc.4`.

rc.4 **does ship** `@deepseek-ai/dsh-fs-exec-host` with
`ExecHostFiles.files(handle)`; `tool-fs` and `client-ui-exec-host` already use
it. It is only absent from this plugin's direct dev install graph. rc.4 does
**not** ship `exec-host-policy` or official remote workspaces: its
`client-ui-exec-host` has no `workspaces.ts`, no `Config.workspaces` and drives
the legacy `ctx.toolExecHosts` selection. The audit therefore treats rc.4 as
the legacy remote-workspace shape while still detecting `ExecHostFiles`, and
only requires the modern marker/policy contract when upstream remote
workspace sources exist.

## What the plugin assumes when upstream carries remote workspaces

- `@deepseek-ai/dsh-client-ui-exec-host` requires `Config.workspaces: string`.
  This is the placeholder store users must also put in
  `fs-routing.remoteWorkspaceStore` and
  `subprocess-wsl.remoteWorkspaceStore`.
- `<store>/<id>.json` is a marker containing `host`, `cwd`, `directory`; the
  id is the first 16 hex chars of SHA-256 over `[host, cwd]`; the empty local
  placeholder is `<store>/<id>/<directory>`. `src/remote-workspace-files.ts`
  reads this layout to map UI file paths to the WSL execution host.
- `@deepseek-ai/dsh-exec-host-policy` exposes `setAllowedHosts(session, ...)`,
  `setCurrentHost(agent, ...)` and `currentHost(session)`. The next pin must
  move the B0 admission guard from legacy `toolExecHosts.set()` to this
  service / its official session policy while keeping a compatibility layer
  for the rc.4 line.
- `@deepseek-ai/dsh-fs-exec-host` exposes
  `ExecHostFiles.files(handle): ExecHostFileOperations` in rc.4 too. The
  plugin currently keeps its narrower `execHosts.define` read-only wrappers;
  a later cleanup can migrate to `ExecHostFiles` or keep them as fallback,
  with the contract audited either way.

## Detector

`auditRemoteWorkspaceContract` in `scripts/check-upstream-contract.mjs` turns
red when those source shapes are present upstream but change. Synthetic tests
cover both the legacy absence and a conforming/drifted next-line fixture in
`test/upstream-contract.test.mjs`.

## Next pin checklist

1. Raise the DSH peer/dev pins and update
   `examples/exec-host-wsl.cordis.patch.yml` to `exec-host-policy`,
   `client-ui-exec-host` remote workspace config and the matching placeholder
   store paths.
2. Attach the guard to `execHostPolicy` session placement, keeping the rc.4
   `toolExecHosts.set()` guard only as compatibility while that shape exists.
3. Switch file reads/search to `ExecHostFiles` where available; retain the
   current adapter for rc.4-floor support if the peer floor allows it.
4. Run the Desktop/Web end-to-end probe with `client-ui-exec-host.workspaces`,
   `fs-routing.remoteWorkspaceStore` and
   `subprocess-wsl.remoteWorkspaceStore` pointing at the same store.
