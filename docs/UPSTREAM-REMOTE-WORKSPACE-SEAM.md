# Upstream seam: remote workspaces

Status: 2026-12-29, verified against the plugin's `0.4.1-alpha.1` pin.

The pin ships `@deepseek-ai/dsh-fs-exec-host` with `ExecHostFiles.files(handle)`,
`@deepseek-ai/dsh-client-ui-exec-host` with the remote-workspace placeholder
store, and `@deepseek-ai/dsh-exec-host-policy` with `setAllowedHosts`,
`setCurrentHost` and `currentHost`. No compatibility path remains for the
earlier host-selector service: the guard module, its probe and export, the
bind route's fallback, and `wsl_doctor`'s legacy selection branch are removed.

## What the plugin assumes upstream carries

- `@deepseek-ai/dsh-client-ui-exec-host` requires `Config.workspaces: string`.
  This is the placeholder store users must also put in
  `fs-routing.remoteWorkspaceStore` and
  `subprocess-wsl.remoteWorkspaceStore`.
- `<store>/<id>.json` is a marker containing `host`, `cwd`, `directory`; the
  id is the first 16 hex chars of SHA-256 over `[host, cwd]`; the empty local
  placeholder is `<store>/<id>/<directory>`. `src/remote-workspace-files.ts`
  reads this layout to map UI file paths to the WSL execution host.
- `@deepseek-ai/dsh-exec-host-policy` exposes `setAllowedHosts(session, ...)`,
  `setCurrentHost(agent, ...)` and `currentHost(session)`.
  `src/wsl-worktree.ts` calls `setCurrentHost`; `src/wsl-doctor-tool.ts` reads
  `currentHost`.
- `@deepseek-ai/dsh-fs-exec-host` exposes
  `ExecHostFiles.files(handle): ExecHostFileOperations`. `src/exec-host-files.ts`
  uses it for file reads, metadata and byte windows, adding only the WSL
  workspace containment (lexical and physical), the directory symlink flags and
  `runCommand`; the helper is declared as a peer/dev dependency, and the
  contract remains audited.

## Detector

`auditRemoteWorkspaceContract` in `scripts/check-upstream-contract.mjs` turns
red when those source shapes change. Synthetic tests cover a conforming and
drifted fixture in
`test/upstream-contract.test.mjs`. `auditExecHostSelection` requires
`execHostPolicy.currentHost(session)` to keep its signature and the
`{ kind, id }` selection shape.

## Next pin checklist

1. Raise the DSH peer/dev pins and update
   `examples/exec-host-wsl.cordis.patch.yml` to `exec-host-policy`,
   `client-ui-exec-host` remote workspace config and the matching placeholder
   store paths.
2. Keep remote-workspace binding and selection on `execHostPolicy` only; do not
   reintroduce a fallback to a removed host-selector service.
3. Keep file reads/metadata on `ExecHostFiles`; recheck the WSL containment,
   link-flag listing and `runCommand` additions when the helper shape moves.
4. Run the Desktop/Web end-to-end probe with `client-ui-exec-host.workspaces`,
   `fs-routing.remoteWorkspaceStore` and
   `subprocess-wsl.remoteWorkspaceStore` pointing at the same store.
