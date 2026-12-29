# Changelog

All notable changes to this project are documented here. The format follows
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and this project uses
[Semantic Versioning](https://semver.org/spec/v2.0.0.html).

The reasoning and the measurements behind each entry are in the archived
engineering record,
`docs/archive/engineering-record.zh.md` (archived in git history at `v0.44.0`
and earlier; Chinese — it is history, never a second README). A `§`
reference below points at that record's numbering unless it names another
document: the 0.1.0 entry's `design-history §` references are to
`docs/archive/design-history.zh.md` (archived in git history), which
keeps the superseded designs under the section numbers they had while they
were part of the record.

Releases older than the three most recent minor lines are archived, unchanged,
under `docs/changelog/`: [0.1–0.9](docs/changelog/CHANGELOG-0.1-0.9.md), [0.10–0.19](docs/changelog/CHANGELOG-0.10-0.19.md), [0.20–0.29](docs/changelog/CHANGELOG-0.20-0.29.md), [0.30–0.39](docs/changelog/CHANGELOG-0.30-0.39.md) and [0.40–0.49](docs/changelog/CHANGELOG-0.40-0.49.md).
When a release cuts a fourth minor line, the oldest one moves into the archive
file for its decade (step 2 of [RELEASING.md](docs/RELEASING.md)). Upgrading
across several minor lines? Each older release's Upgrade Notes stay in the
archive for its decade.

## [Unreleased]

### Added

- **Opt-in KVM device passthrough allowlist (`allowDevices`).** `environment-wsl-config` / `environment-wsl`, `wsl-shell` and `sandbox-wsl` accept `allowDevices: ["kvm"]` (default `[]`; fixed names only, never arbitrary device paths, checked via own-property lookup). Before mounting, `src/allowed-devices.ts` verifies inside the distro that `/dev/kvm` exists, is not a symlink and is a physical character device (cached per `(wslPath, distro, devices)` with a 60s TTL; failures are never cached), then `bwrapProfileArgs` appends `--dev-bind /dev/kvm /dev/kvm` after `--dev /dev`; a missing or invalid node, or a failed probe, is skipped with a diagnostic (logged once per fresh probe) and never fails the daemon or command. Layer B passes the device through the outer daemon profile and exposes `allowDevices` on `wslEnvironmentPolicy` so `cwd-prompt` accurately describes KVM passthrough, but the upstream inner `bwrap` still masks it for `workspace-write` / `read-only` sessions, so only `danger-full-access` sessions see KVM there; Layer A `workspace-write` / `read-only` profiles can also receive it. `enforcement` remains `partial`, `sandbox-route` never treats `--dev-bind` as a writable scratch grant, and enabling a device node widens the kernel attack surface.
- **Auto-bound registered Layer B workspaces outside `$HOME` (#189).** `environment-wsl-config` / `environment-wsl` now read `remoteWorkspaceStore` (defaulting to the official placeholder store) and auto-bind registered non-`$HOME` Layer B workspaces into the outer `bwrap` under `workspace-write` after verifying each is a physical non-symlink directory (missing, symlinked, unreadable, or `denyReads`-conflicting entries are skipped non-fatally with a warning). When a newly registered external workspace is accessed and the live daemon is idle (`inFlightRuns === 0`), the owner closes and recycles the channel cleanly so the fresh daemon mounts it; busy daemons are never interrupted mid-flight. `wsl_doctor` (`environment.outer-workspace`) consults the live daemon's `boundRootsForDistro` (or registered placeholders before first open) to avoid false warnings, and `test/probe/native-session.mjs` now prints `nativeBackendFailure()` on unavailable native backend.
- **Schema-to-doc consistency gate (R11), kernel invariant tests, and release walkthrough checklist.** `scripts/check-doc-consistency.mjs` now checks all shipped Schemastery `Config` keys against both `CONFIGURATION.zh.md` and `CONFIGURATION.md` (with `sandboxMode`/`daemonRuntime` in R1 and `allowDevices` in R5b), paired with `test/doc-consistency.test.mjs`, completed `environment-wsl*` / `wsl-remote-workspaces` config tables, expanded `bwrap` kernel-primitive tests (non-`$HOME` mount boundary and supplementary group preservation via `/proc/self/status` `Groups` plus group-owned device access), and the 6-persona + clean-profile checklist in `docs/RELEASING.md` / `docs/RELEASING.zh.md`.

## [0.45.1] - 2026-12-29

This patch release adds the Layer B outer daemon sandbox control in
`Settings → WSL Environment`, aligns prompt/doctor diagnostics and bilingual docs
with outer `bwrap` constraints (#187), and hardens changelog/market release
automation.

### Added

- **Layer B outer daemon sandbox control (`execHostSandboxMode`) in `Settings → WSL Environment` (#187).** `policy-core` and `policy-config` now read and persist `environment-wsl-config.sandboxMode` (`workspace-write` / `read-only` / `danger-full-access`, keeping `daemonRuntime: electron` intact and handling manual `sandbox: false` / explicit `sandbox: true` overrides cleanly). The Policy Card (`client/policy-card.js`, `client/catalogs.js`) exposes a dedicated outer daemon sandbox selector with inline host-risk warnings and a confirmation bar before applying changes.
- **Outer `bwrap` diagnostics and kernel-primitive parity tests.** `wsl_doctor`'s `environment.confined` and `environment.unconfined` findings (`src/environment-watch.ts`) now explicitly document outer `bwrap` limits (`/dev/kvm`, GPU device nodes, `NoNewPrivs` blocking `sudo`, non-`$HOME` paths) and point to `Settings → WSL Environment`, backed by kernel-primitive parity tests in `test/bwrap-security.test.mjs` (`NoNewPrivs` and host `/dev/*` visibility inside vs. outside `bwrap`) and `wslEnvironmentPolicy` ↔ `policyText` parity assertions in `test/environment-wsl.test.mjs`.

### Changed

- **Honest Layer B `danger-full-access` prompt reporting and bilingual documentation (#187).** `environment-wsl-config` exposes `sandboxMode` and `confined` on `wslEnvironmentPolicy`; `cwd-prompt` now reports active outer `bwrap` restrictions (`/dev/kvm`, GPU nodes, `NoNewPrivs` blocking `sudo`, read-only outside `$HOME`, `enforcement: "partial"`) instead of claiming no WSL file fence is applied. Bilingual `README`, `LIMITATIONS`, and `CONFIGURATION` (including the full `environment-wsl-config` / `environment-wsl` key table) are aligned.
- **Changelog archiving, listing declarations, Git LFS, and market pages deployment.** Archived changelog releases older than the three most recent minor lines under `docs/changelog/` (#186); added the DSH Plugin listing declaration and CLI install command (#184, #185); moved shipped native agent binaries to Git LFS and marked compiled outputs as generated in `.gitattributes` (`90b332d3`); added a least-privilege `market-pages-deploy` job to `.github/workflows/release.yml` so GitHub Pages deploys automatically after `market-index-commit` pushes (#183).

### Fixed

- **Policy-core fallback branch coverage and archived-changelog e2e lookup.** Covered `clonePolicy(undefined)` and non-array `writableRootsByDistro` defaults in `test/policy-config.test.mjs` (`2766e59c`), and updated e2e tests to search migration notes across the shipped changelog archive set (#188).

### Verification

- Local gates passed on 2026-12-29: `pnpm test` (847/847 passed, 0 failed, 0 skipped), `pnpm run test:coverage` (119 of 116 shipped modules measured plus 4 allowlisted, all clear 85/70/60 per-module floors; overall 92.77% lines / 85.97% branches / 88.68% functions), `pnpm run test:browser` (57/57 passed; client coverage 19 files, 94.1% lines / 88.7% functions), `pnpm run check:preset-release` (matched `@deepseek-ai/dsh-web-app@0.4.0-rc.1`, 57 module rows resolvable), and `pnpm run probe:sandbox` (43/43 expectations held).
- Hosted gates passed on `3e694ee4`: `CI` run `52432434859` (19/19 non-skipped jobs green, 1 skipped) and `Cloud Desktop WSL Gate` run `52432434587` (`Windows Desktop Harness and WSL plugin` green in 11m36s).
- Manual Windows DSH Desktop end-to-end verification (`session-9707a99e`): switching the Policy Card Layer B outer sandbox to `danger-full-access` removed outer `bwrap` (`NoNewPrivs: 0`, `/dev/kvm` visible on daemon) while keeping ordinary `workspace-write` commands confined by upstream inner `bwrap`, and single-call `danger-full-access` escalation restored `/dev/kvm` and normal `sudo`.
- Local manual closed-app Desktop probe suite (`test/probe/run-all-when-closed.sh --include-fs`) was not run separately on this workstation; hosted `Cloud Desktop WSL Gate` run `52432434587` exercised the Windows Desktop + WSL closed-app probe suite.

## [0.45.0] - 2026-12-28

This minor release adds the Layer B `ctx.worktrees` service bridge, moves the WSL
panel into `Settings → WSL Environment`, and completes the DSH 0.4 cleanup by
removing legacy compatibility paths, deprecated config keys, and committed Rust
`vendor/` artifacts.

> **Upgrade Notes:** This pre-1.0 minor release removes the legacy
> `maskWindowsDrive` (use `interopVisibility`) and `substrate` configuration
> keys, the `./exec-host-workspace-guard` package export, agent protocol v6
> compatibility (protocol v7 only), legacy `toolExecHosts` fallbacks, and the
> old remote-workspace wizard routes. Policy saves automatically drop stale
> `maskWindowsDrive`/`substrate` keys from managed rows. The WSL panel now
> lives under **Settings → WSL Environment** instead of the sidebar.

### Added

- **Layer B `ctx.worktrees` service bridge (`src/wsl-worktree-service.ts`).** Bridges `enter_worktree`, `exit_worktree`, and `ctx.worktrees` for WSL execution hosts: Git runs inside the distro through the exec-host daemon, the pool stays under the current remote workspace repository's `.agents/worktrees`, and `workingDirectory.set` atomically switches both the virtual local placeholder subpath and the distro host cwd while appending `plugin:worktree/created` / `entered` records without creating extra directories on Windows. Pre-start worktree selection/creation, missing-worktree restoration, return-to-project, archive cleanup, and shared Git-directory grants via `worktree-grants` now follow Layer B WSL workspaces.

### Changed

- **WSL panel moved from the sidebar to `Settings → WSL Environment`.** Registered the standalone page under `settings.section` / `settings.section.icon` instead of `sidebar.panellist` / `main`, and extracted the collapsible Layer B migration status card into `client/migration-card.js`.
- **Repository slimming.** Removed committed Rust `vendor/` crates and archived process documents; reproducible native agent builds now materialize `agent/native/crate/vendor` ephemerally via `cargo vendor --locked` in `scripts/native-rebuild.sh` and CI.
- **The remote-workspace file adapter uses upstream `ExecHostFiles`.** `src/exec-host-files.ts` now reads files, metadata and byte windows through `@deepseek-ai/dsh-fs-exec-host` instead of hand-written zod schemas, `execHosts.define` runners and error mapping; the package is declared as an optional peer and dev dependency. The adapter keeps the WSL workspace lexical/physical containment, directory symlink flags and `runCommand` search bridge, while errors are now the peer's `FsError` shapes (`FS_*` codes).
- **Default and per-distro runtime caches are unified.** `WslShellExecutor` keeps every shell probe in one `resolvedShells` map, and `WslFileSystem` keeps publication agents and substrates in `agentInstances` / `agentSubstrates`; both key the pinned distro case-insensitively under its configured spelling. The legacy single-default caches and accessors (`resolvedShell`, `publicationAgent()`, `agentSubstrate()`) are removed.
- **Distro home caching uses one per-distro map.** Removed the legacy scalar `resolvedHome` cache and its special cases from `provider-common`, `WslShellExecutor` and `WslFileSystem`; `distroHome()` reads and writes `resolvedHomes` only, and `processPathFromHostPath()` reads the same map.

### Fixed

- **Shared-policy Layer B placeholder roots normalize on the WSL shell and filesystem planes.** `effectiveWritableRoots()` now maps a same-distro Windows remote-workspace placeholder in `additionalWritableRoots` through its authoritative marker before resolution, so the duplicate workspace root is dropped instead of failing the command with `SANDBOX_INVALID_ROOT` and a different same-distro placeholder becomes its Linux extra root. `wsl-shell` and `wsl-fs` accept and forward `remoteWorkspaceStore` (including the routed filesystem backend), `sandbox-provider` reuses the same normalization, and ordinary Windows paths, foreign-distro placeholders and broken markers still fail closed.
- **The remote-workspace health summary reports bound tools correctly on DSH 0.4.** `remoteWorkspaceHealth()` still checked the legacy `toolExecHosts` service, which upstream renamed to `execHostPolicy`, so the panel showed "Bound tools: unavailable" even while bound tools worked. It now checks `execHostPolicy` (`currentHost`, `setAllowedHosts`, `setCurrentHost`) directly.

### Removed

- **Unused `wsl-windows-paths` config and the old `checkNode` test seam.** The ignored `remoteWorkspaceStore` key is gone from `wsl-windows-paths`'s `Config`, and `createWslEnvironmentTransport` no longer accepts `checkNode`; tests inject `ensureNode` and exercise the real runtime-preparation path.
- **Legacy probe, daemon-staging and confined-handle compatibility.** `detectDistroToolchainCaches` now accepts only `id|rel` probe lines and ignores bare preset ids. `stageEnvironmentDaemon` requires a `// dsh-exec-host-daemon` banner with a positive protocol major and stages only `~/.cache/dsh-wsl/environment/p<major>/<sha256>/daemon-<major>.js`; the bannerless `daemon.js` fallback and the scope shim's legacy path match are gone. The confined-handle map on `execHosts` is read as the current `Map<string, number>` only, with no pre-refcount non-Map compatibility branch.
- **Legacy `toolExecHosts` compatibility.** The plugin targets DSH 0.4's `execHostPolicy` service only. Removed the legacy host-selection fallback from the remote-workspace bind route, `wsl_doctor`'s legacy selection branch and `exec-host.workspace` finding, the `checkLegacyWslExecHostWorkspace` helper, and the `exec-host-workspace-guard` row, module, package export, unit tests and probe. Docs and examples reference `exec-host-policy` only.
- **Legacy host and UI compatibility on the DSH 0.4 line.** Removed the old remote-workspace wizard page, its recovery helper, i18n strings, browser/unit tests and its bind/browse/prepare/runtime HTTP routes; removed the display adapter's `remote.desktopFiles` fallback and string-path `WorkspaceLocation` support; removed the older-host `workingDirectoryHost` projection catches, the `0.2.3-alpha.3` directory-flow priority compatibility, the `workingDirectory.host` / `workingDirectory.setHost` fallbacks, the legacy `$DSH_HOME/remote-workspaces` store read path, and the old picker/remote-workspace fixture branches in the upstream-contract audits.
- **Agent protocol v6 compatibility.** The host now accepts `HELLO.version === 7` only: removed `MIN_PROTOCOL_VERSION`, the version-gated FS fallback paths, the protocol-7 destructive-op refusal checks, and the legacy `dsh-fs|` stderr fallback in host FS error mapping; docs and tests now target protocol 7 only.
- **HMR export-compatibility module splits.** Merged `configured-writable-roots` back into `writable-roots` and `sandbox-profile-distro` back into `sandbox-route`. Removed the v0.36.0 export-baseline fixture and `test/hmr-export-compat.test.mjs`, along with the module-export restriction in the architecture docs.
- **Legacy configuration keys and deprecated-key diagnostics.** Removed the `maskWindowsDrive` boolean alias in favor of `interopVisibility`, removed the `substrate` key (the resident agent is the only filesystem substrate, and no `share` value or boot refusal remains), and removed the doctor's `config.deprecated` check together with its `substrate: share` and empty-`distro` migration scans. Policy saves now drop stale `maskWindowsDrive`/`substrate` keys from managed rows, and the policy card no longer shows the legacy `/mnt` checkbox.

### Verification

- Local gates passed on 2026-12-28: `pnpm test` (843/843 passed, 0 failed, 0 skipped), `pnpm run test:coverage` (119 of 116 shipped modules measured plus 4 allowlisted, all clear 85/70/60 per-module floors; overall 92.76% lines / 85.85% branches / 88.61% functions), `pnpm run test:browser` (56/56 passed; client coverage 93.7% lines / 88.2% functions), `pnpm run check:preset-release`, `check-upstream-contract.mjs` against `dsh 0.4.0-rc.1`, `agent/native/crate/test.mjs` (54/54 passed), `probe:sandbox` (43/43 expectations held), and `peripheral-routes` step 4 mock check (20 passed, 3 auth skipped).
- Hosted gates passed on `666b42a2`: `CI` run `52330808319` (all 19 non-skipped jobs green, including `native agent`, `native packages`, `coverage`, `red-before`, `browser`, Node 22/24 Ubuntu/Windows `unit`, `bwrap` kernel security, containers, and Electron cold start), `Cloud Desktop WSL Gate` run `52330808221` (`Windows Desktop Harness and WSL plugin` green in 11m8s, including Settings → WSL Environment smoke, `peripheral-routes`, bwrap fence, closed-app probe suite, and release gates), and `peer-canary` run `52330820329` (`canary` and `upstream-contract` green; issue `#181` closed).
- Local manual closed-app Desktop probe suite (`test/probe/run-all-when-closed.sh --include-fs`) was not run separately on this workstation; hosted Cloud Desktop WSL Gate `52330808221` exercised the Windows Desktop + WSL closed-app probe suite.

## [0.44.0] - 2026-12-27

This minor release closes the Layer B tool-surface gaps for LSP, Office output mapping
and worktrees, and makes the WSL execution-host runtime bootstrap work across minimal
and musl distros.

### Added

- **Layer B WSL LSP isolation group (`lsp`).**
  `preset-wsl-exec-host` mounts an `lsp-wsl` group (`lsp-fs-wsl`,
  `lsp-subprocess-wsl`, upstream `dsh-lsp`/`dsh-lsp-stdio`/`dsh-tool-lsp`) with
  isolated `fs`, `subprocess` and `lsp` services. `src/lsp-fs-wsl.ts` maps
  remote-workspace placeholders and WSL UNC/POSIX paths to distro targets and
  reads source files read-only through the exec-host daemon;
  `src/lsp-subprocess-wsl.ts` launches configured language servers inside the
  distro through `wsl.exe --cd <cwd> --exec bwrap ...` (read-only root, private
  `/tmp`, explicit env forwarded through `WSLENV`). Defaults are `clangd` and
  `typescript-language-server` from the distro `PATH`; non-WSL hosts, a
  non-empty `denyReads`, and `socketIsolation` other than `off` fail closed, and
  LSP workspaces do not yet follow a worktree-switched cwd. New package exports:
  `./lsp-fs-wsl` and `./lsp-subprocess-wsl`.
- **Office output bridge for `document_convert` / `document_recalculate` on Layer B.**
  `run-code-guard` promotes both tools to `host: "independent"` on WSL execution
  hosts and wraps `execute`: the OfficeKit output must lie inside
  `officeKit.outputDirectory`, is mapped to `/mnt/<drive>/...`, and is probed
  through the exec-host daemon for visibility, readability and byte-size
  agreement. Explicit Windows drive/UNC inputs from a WSL session are refused,
  and a masked/unreadable drive fails closed; parsing still runs in the
  Windows-host OfficeKit.
- **WSL worktree bridge for `enter_worktree` / `exit_worktree`.**
  `run-code-guard` promotes both tools on WSL execution hosts and routes them to
  `src/wsl-worktree.ts`: Git runs inside the distro through the exec-host daemon
  under the Session's sandbox mode, the pool stays under the current remote
  workspace repository's `.agents/worktrees`, and only the Session's host cwd
  switches (the local placeholder stays unchanged; exit is derived from the pool
  path and survives reload/resume). Read-only Sessions, invalid names/`from`,
  duplicate branches/paths, and non-WSL hosts are refused; the pre-start
  worktree panel still does not follow remote paths.
- **Managed ripgrep bootstrap for the Layer B execution-host daemon.**
  `environment-wsl` and `environment-wsl-config` probe `rg --version` and require
  14.0.0 or newer; when it is missing or older they install upstream-pinned
  `@vscode/ripgrep` 1.18.0 from `ripgrepSource` (default
  `https://registry.npmjs.org`), verifying the tarball's SHA-512 SRI and the
  executable's SHA-256 before atomically publishing into
  `~/.cache/dsh-wsl/environment/ripgrep/`. `bootstrapRipgrep: false` disables
  installation and an invalid explicit `ripgrepPath` fails directly. The
  doctor's `tools.rg` row now reports the version and the Layer B fallback.
- **Managed Node bootstrap across more distros.**
  The managed Node installer selects upstream `linux-x64-musl` for x86_64 musl
  distros (with a clear failure for arm64 musl), falls back to `python3`'s
  `tarfile` when `tar` is absent (minimal openSUSE Tumbleweed), and prints the
  loader error plus the `libstdc++` remedy when an Alpine musl Node lacks
  `libstdc++.so.6`/`libgcc_s.so.1`. `environment-wsl-config` also exposes
  `wslEnvironmentPolicy` so the LSP bwrap profile mirrors
  `maskWindowsDrive`/`interopVisibility` and `networkIsolation: none`.
  Multi-distro measurements (8 real x86_64 WSL 2 distros) are recorded in
  `docs/COMPATIBILITY.md`.
- **`wsl_doctor` reports the blocked PTC runtime.**
  A new `exec-host.ptc-runtime` warning explains that `run_code` remains
  fail-closed on confined WSL execution hosts because the PTC program runs in
  the host runtime, with the `bash`/local-host/Layer A remedies.

### Changed

- **DSH `0.4.0-rc.1` compatibility line (covering `0.4.0-alpha.3` and `0.4.0-rc.1`).**
  Dev pins, peer floors, and `engines.dsh` move to `0.4.0-rc.1` (vendor pins:
  Cordis `4.3.0`, `cordis-plugin-include`/`loader` `1.3.0`, Schemastery
  `3.21.0`). npm `next` now names `0.4.0-rc.1` (while `alpha` is
  `0.4.0-alpha.3` and `latest` is `0.3.0-rc.5`), and `release.yml` switches
  `DSH_OFFICIAL_HARNESS_CHANNEL` back to `stable` (where the `0.4.0-rc.1`
  installer is published). `test/fixtures/` moves to `dsh-web-app@0.4.0-rc.1`
  (`standard.patch.yml` and bundle patches are byte-identical to
  `0.4.0-alpha.2`, 0/21 seam source files changed, and no `src/` or `client/`
  runtime changes were required). The two newly reviewed upgrade guides
  (`v0.4.0-alpha.2/transcript-width-variables`,
  `v0.4.0-alpha.3/llm-type-map-declarations`) are added to
  `REVIEWED_UPGRADE_GUIDES`.
- **Optional peers and preset modules for the Layer B tool groups.**
  The package adds optional peer dependencies for `@deepseek-ai/dsh-lsp`,
  `@deepseek-ai/dsh-lsp-stdio`, `@deepseek-ai/dsh-tool-lsp` and the additional
  `@deepseek-ai/dsh-*` services the adapters read, and ships the `lsp-wsl` group
  in the Layer B preset. `check:preset-release` treats those desktop-bundled LSP
  modules as optional instead of requiring them in the published web-app
  manifest.

### Fixed

- **Bridge official `@deepseek-ai/dsh-timeline` tools (`timeline_*`) on Layer B WSL execution hosts and fix pre-load promotion order.**
  Upstream `dsh-timeline` omits `ToolDefinition.host` on `timeline_tree`, `timeline_tasks`, `timeline_pull`, `timeline_read`, and `timeline_reply`, so Layer B sessions refused them with `HOST_UNSUPPORTED` while `allowTodo: false` also masked `todo_write`. `src/run-code-guard.ts` now promotes those 5 session-log-only built-in tools to `host: "independent"` on WSL execution hosts (keeping non-WSL `ssh-*` denied and stepping back automatically once upstream declares `host`), wraps `ToolsService.selectBaseRoot` (seam #30) so pre-loaded global `timeline_*` and `terminal_*`/`user_terminal_*` tools are promoted regardless of load order without double-wrapping `terminal_open`, and updates `EXEC_HOST_TOOLS_NOTE` in `src/cwd-prompt.ts`.
- **Fix both Session-panel Environment warnings on Layer B WSL workspaces.**
  `client/remote-workspace-display.js` now translates `workspaces.environments`, `workspaces.checkResources`, `workspaces.unavailableDirectories`, and `workspaces.updateEnvironment` alongside `sessions.list` and `workspaces.list` (removing the false `不可用` badge and ghost `+1` folder count introduced by DSH 0.4.0's multi-folder environment comparison). `src/subprocess.ts` and `src/git-route.ts` now resolve Layer B placeholder `cwd` values to WSL UNC for `sandboxSpawnRewrite` and `gitSpawnRewrite` (with `forceDiscovery: true` translating `--show-toplevel`, `--git-common-dir`, `--git-dir`, `--absolute-git-dir`, and `--git-path`), fixing `client-ui-forge` "无法读取 Git 信息" under `workspace-write`, `read-only`, and `danger-full-access`.
- **Fix sidebar workspace React `#185` crash and residual `+1` folder mismatch in `ProjectRow`.**
  `client/remote-workspace-display.js` now tracks independent snapshot versions and subscriber buckets for `sessions.list`, `workspaces.list`, `workspaces.environments`, and `workspaces.unavailableDirectories`, deduplicates placeholder `/resolve` lookups by `localPath.toLowerCase()`, and coalesces subscriber notifications on a single re-entrancy-safe microtask so resolving dozens of Layer B sessions for known placeholders never invalidates `workspaces.list.items` or triggers React 19 `Minified React error #185` in `WorkspaceBrowser`. Flushing now also wakes pre-existing `ClientWorkspaceModel.listeners` / `unavailableListeners` and triggers an initial `environments.getSnapshot()` probe so `ui-session-panel` mirrors subscribed before adapter install stay aligned with POSIX paths (no residual `+1`). Added regression gates in `test/remote-workspace-display.test.mjs`, `test/browser/e2e.test.mjs` (60-workspace/80-session React burst + pre-subscribed `ProjectRow`), and `test/probe/web-ui-smoke.mjs` (`sidebar-workspaces`).
- **`bootstrap.sh` no longer depends on `awk` to read probe facts.**
  Minimal openSUSE Tumbleweed images have no `awk`, so the previous parser made
  installed tools (`bwrap`, `rg`, `git`, `inotifywait`) look missing and could
  trigger an unnecessary reinstall. `tool_path` is now pure shell, and a
  regression test runs `bootstrap.sh` on an `awk`-free `PATH`.

### Verification

- Local gates passed on 2026-12-27: `pnpm test` (868 tests: 862 passed,
  6 skipped, 0 failed), `pnpm run test:coverage` (121 shipped modules measured,
  all clear the 85/70/60 per-module floors; overall 92.69% lines / 85.94%
  branches / 87.87% functions), `pnpm run test:browser` (65 tests; client
  coverage 93.5% lines / 88.5% functions), and `pnpm run check:preset-release`.
- Real-machine evidence: a real Desktop Layer B session on 2026-12-27 verified
  `clangd` LSP definition/hover/references with outside-workspace refusal and
  worktree create/enter/exit. Office `document_convert` / `document_recalculate`
  execution, the masked-drive deployment mode and the full multi-distro desktop
  matrix were not exercised while preparing this release, and the closed-app
  real-machine probe suite was not run locally; hosted CI and the tag's
  candidate and post-release smoke gates produce their own evidence.

## [0.43.0] - 2026-12-27

This minor release adapts the plugin to DSH 0.4.0-alpha.2 (raising the peer and
engines.dsh floor to >=0.4.0-alpha.2), aligns Layer B remote file display and
Windows-path previews with explicit hostId addressing, and ships sandbox,
agent, GUI and workspace-migration hardening fixes.

### Changed

- **DSH `0.4.0-alpha.2` compatibility line.** Dev pins, peer floors, and
  `engines.dsh` move to `0.4.0-alpha.2` (vendor pins: Cordis `4.2.2-alpha.4`,
  `cordis-plugin-include`/`loader` `1.2.2-alpha.4`, Schemastery
  `3.20.2-alpha.4`). The `test/fixtures/` snapshot and manifest move to
  `dsh-web-app@0.4.0-alpha.2` (`standard.patch.yml` is byte-identical to
  `0.4.0-alpha.1`). All 15 newly reviewed upgrade guides are recorded in
  `REVIEWED_UPGRADE_GUIDES`, and `auditWorkspaceFilesContract` (seam registry
  row 15) checks the `WorkspaceLocation` / `?host=` contract.
- **Layer B `windows-paths` defers to native POSIX previews on `0.4.0-alpha.2`.**
  `src/windows-paths.ts` installs mapped-drive prompt guidance only for Layer A
  (`isWslUnc(cwd)`) and suppresses it dynamically when
  `workingDirectory.host(session)` carries a non-empty `id`
  (`remoteWorkspaceStore` stays in `Config` for profile compatibility).
  `client/windows-paths.js` skips fetching and rendering when
  `workingDirectoryHost.id` is set or `cwd`/`localPath` is a placeholder.
- **`remote-workspace-display` handles `WorkspaceLocation` and explicit `hostId`.**
  `client/remote-workspace-display.js` preserves `localPath` on rewritten
  `sessions.list` rows, bypasses `/resolve` and rewriting for non-empty
  `target.hostId` and `?host=` resource URLs, wraps `search`, maps `readBytes`
  `options.baseFile`, and unwraps `RemoteResult` / `WorkspaceFileWatchFrame`
  envelopes. `client/index.js` (`wsl-env.openInVSCode`) reads `localPath` when
  it is a placeholder so "Open in VS Code (WSL)" stays available on Layer B
  sessions.
- **`auto-preset` skips subagents during `consider()`.** Prevents attempting
  to switch presets on forked/spawned child sessions that can inherit
  `turn/start` (`subagent-fork-step`, PR #11034).
- **`wsl_doctor` names every registered tool without a declared host under a
  selected WSL host.** The `exec-host.tool-surface` warning used to list only
  the seven built-in local-only tools, so a third-party plugin tool that
  stopped working in Layer B left no diagnostic. It now reads the tool set for
  the calling Agent (`tools.getAll(agent)`) and, after the built-ins, lists
  every other registered tool that omits `ToolDefinition.host`, third-party or
  built-in, with the remedies: switch the Session to the local host, use the
  `preset-wsl` Layer A path, or declare `host` on a tool from a plugin you
  maintain. The WSL execution-host prompt note tells the model not to call or
  retry such tools. `docs/EXEC-HOST-TOOLS.md` now matches the bridged tools:
  `present`, `document_render` and the persistent terminal tools work through
  the WSL bridge, while `run_code` is refused by `run-code-guard`.
- **An oversized output cap is clamped before it reaches an agent.**
  `maxOutputBytes` is cut to 2 GiB on the host (`MAX_OUTPUT_BYTES`) and the
  shell agent clamps it again on its side. A larger value used to break both
  of the agent's comparisons on the cap — dash rejected the number and bash
  overflowed it to a negative byte count — so the capture ceiling silently
  stopped holding (#176 item 2). A ceiling with leading zeros is read as
  decimal too, where it used to be taken as octal.
- **A failing mapped-drive route is no longer retried forever.** The
  Windows-path preview store retried a failing `/api/wsl-env/windows-paths`
  route every 60 seconds for as long as one preview was on screen. It now
  gives up after six failed requests in a row and stays quiet until the last
  preview unmounts or something asks for a refresh (#173 item 5).
- **`docs/API.md` and `docs/API.zh.md` document `/api/wsl-env/policy`**: the
  `revision` a client must echo as `expectedRevision`, the 400 and 409
  responses, the read-only cache probe, and the shape of each response.

### Fixed

- **The onboarding guide copies the narrow bubblewrap install.** The second
  step of the WSL Environment panel's onboarding box told users to run, and
  its copy button copied, `npx dsh-wsl-doctor --fix --install --yes`, which
  also installs four more packages, enables linger and edits the Host's
  `~/.gitconfig`. Both the guide and the copy button now use
  `npx dsh-wsl-doctor --install-only --yes`, the same command the "Install
  bubblewrap" button runs (#173 item 1).
- **`SETENV` values reach the child byte-for-byte on the shell agent.** The
  shell resident read each stored value with `$(cat …)`, which strips every
  trailing newline, so `FOO="a\n\n"` reached a bash child as `a` while the
  native agent delivered the bytes intact (#176 item 1). It now reads the
  value behind a sentinel, and both agents agree.
- **A cancelled native request no longer waits forever on its child.** After
  the TERM→KILL grace the native agent blocked in a synchronous `wait()`;
  a child stuck in an uninterruptible kernel wait (hung 9p/NFS) then held the
  request thread, its `RequestGuard` and the lease watchdog open, so the
  agent never expired (#176 item 3). It now polls `try_wait` for at most 30
  seconds and otherwise reports the request as timed out and releases the
  readers. The shipped `x86_64` and `aarch64` agents are rebuilt from this
  source.
- **`WslAgent.exec()` honours a `VAR=value cmd` word without `env`.** The
  shell wrapper for an `=` in `argv[0]` was computed and then dropped
  whenever `env` was empty, so the bare word went out as a program name and
  failed with ENOENT (#176 item 4).
- **`/wsl-doctor --distro <name>` validates the name like the tool does.** A
  name beginning with `-` or carrying other characters passed straight to
  the doctor CLI's argv on the command path (#176 item 5).
- **The Cloud Desktop WSL Gate's Web UI probe follows the 0.4.0-alpha.1
  workspace flow.** Two of its steps timed out once the Gate moved to DSH
  0.4.0-alpha.1, which renamed the sidebar picker and moved remote workspaces
  into the official execution-host flow. `picker-dialog` waited for a dialog
  named "Select Workspace Directory"; the `directory.browser.web` copy is now
  "Select folder" / "选择文件夹". `remote-workspace-flow` looked for this
  plugin's own "Remote WSL (experimental)" page, which `client/index.js`
  deliberately stops registering once the official bundle offers
  `createWorkspace`; the probe now drives the sidebar's "Add a folder on
  another machine" action, picks the WSL host, types the workspace path into
  the folder browser's path editor, and confirms with "Open". The onboarding
  dismisser treats every dialog of that flow (the host list, the connection
  notice, the host-titled browser) as the probe's own and leaves it open;
  it used to close them as first-run modals because they wear a "Close"
  button too. When the connection fails, the probe now records the connect
  dialog's log, where the Host's own error text is.
- **The Cloud Desktop WSL Gate provisions the Electron runtime's shared
  libraries.** Every Gate run since 2026-12-23 (from `5c11804c`) ended on the
  WSL execution host failing to open: the shipped profile runs
  `daemonRuntime: electron`, the downloaded Electron binary needs
  `libnspr4.so` and its companions, and the Gate's minimal Ubuntu 24.04
  carried none of them. The Gate had been green only because, before #172
  item 6 (`59868357`), a missing library made the plugin install the whole
  set as distro root with no opt-in; that repair is now gated behind
  `autoInstallSystemLibs`, which defaults to false, so the Gate lost the
  libraries it had been relying on. The Gate now installs the plugin's own
  `ELECTRON_APT_PACKAGE_CHOICES` through the `provision-wsl` action's
  `extra-packages` input, under their Ubuntu 24.04 names, next to the
  `unzip` that was already there for the same reason; a test keeps the list
  equal to the plugin's. The shipped defaults are unchanged: a real distro
  without those libraries still gets the remedy text rather than a silent
  root install.
- **Ending a Session stops its runtime scope again.** The stop ran
  `systemctl --user stop --collect <unit>.scope`, but `--collect` is an
  option of `systemctl start` and `systemd-run`, not of `stop`: every
  systemd answers it with "unrecognized option" and exit 1, so the scope
  stayed `active` and whatever the Session left behind in it — a dev
  server, a watcher — outlived the Session. The stop is deliberately
  best-effort and swallows every outcome, so nothing reported it. The flag
  came in with `793b8b3b` (2026-12-23) on the theory that a stopped scope
  whose job failed lingers in the failed list; a scope does not linger,
  because its unit unloads with its last process whatever that process's
  exit status. Both the stop and the stale-scope sweep now issue a plain
  `systemctl --user stop`. Verified on WSL with `test/probe/native-session.mjs`:
  with the flag, 2 of its 10 checks fail (the scope stays `active`, the
  background process survives); without it, all 10 pass.
- **Hardened GUI preset-consent guards and policy-card persistence (#177).**
  Strengthened consent checks and improved policy-card save/error handling so
  failed policy reads or writes surface clearly instead of silently dropping
  state (`a03f7022`).
- **Removed `workspace-write` false refusals (#178).** Aligned sandbox grants,
  path routing and subprocess confinement so legitimate writes inside
  `workspace-write` sessions are no longer rejected spuriously (`0cf98c7b`).
- **Closed remaining release, doctor, coverage-gate and remote-git edge gaps
  (#179).** Tightened edge handling in `scripts/coverage-gate.mjs`,
  `scripts/doctor/fixes.mjs`, `scripts/profile-preset.mjs` and
  `src/remote-git.ts` (`b9691d79`).
- **Aligned resident shell and native agent edge semantics (#180).** Synced
  protocol and error-handling edge cases between `agent/wsl-agent.sh` and
  `agent/native/crate/src/main.rs`, and refreshed reproducible `x86_64` and
  `aarch64` native agent binaries (`53a7e54e`, `c6370210`).
- **Restored missing Layer B migration placeholders.** Existing migration
  records whose placeholder directories were deleted are recreated
  automatically so migrated workspaces stay usable (`1d715395`).
- **Kept the shell resident agent reachable in masked sessions.** Adjusted
  `bwrap` mounts and session-runtime wiring so masked (`maskWindowsDrive` /
  `denyReads`) session runtimes retain access to the shell agent (`ae925dcc`).

### Not fixed

- **The shell agent's reader killer leaves a one-second orphan.** After a
  request that finishes at once, `run_capture` kills the killer subshell but
  not the `sleep` it has already forked (#176 item 5). Harmless in effect
  and left for a follow-up; a test for it is in place and skipped.
