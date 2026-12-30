# Changelog — 0.40 to 0.49

Archived entries of [CHANGELOG.md](../../CHANGELOG.md) for the 0.40–0.49
minor lines, moved here unchanged when the main changelog dropped below
the three most recent minor lines. Newest first. `§` references point at
the archived engineering record (`docs/archive/engineering-record.zh.md`,
in git history at `v0.44.0` and earlier); see the note at the top of the
main changelog.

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

## [0.42.0] - 2026-12-25

This minor release makes Layer B the default WSL mode and migrates eligible
Layer A workspaces, adds session/workspace mode repair and indicators, requires
DSH 0.4.0-alpha.1, and completes Layer B parity and hardening work across the
sandbox, filesystem, terminal, release and doctor surfaces.

### Added

- **Layer B workspace migration.** The new `wsl-workspace-migration` row
  (`autoMigrate` default `true`, `defaultMode` default `b`,
  `remoteWorkspaceStore` default empty) converts new WSL workspaces to Layer B
  placeholders and migrates eligible existing Layer A workspaces once at
  startup. Outcomes are journaled under
  `$DSH_HOME/data/dsh-plugin-wsl-env/workspace-migration.json`; the WSL
  Environment panel shows migrated/skipped/failed/pending counts and reasons and
  offers retry/rollback (plus "Migrate again" for rolled-back entries),
  `dsh-wsl-migrate list|retry <workspaceId>|rollback
  <workspaceId>` queues manual requests for the next start, and the doctor
  adds a `config.migration` check with en/zh copy. The routes
  `GET /api/wsl-env/migrations`, `POST /api/wsl-env/migrations/retry` and
  `POST /api/wsl-env/migrations/rollback` serve the same state, with
  `503 WORKSPACE_MIGRATION_BUSY` when a retry waits without a ready WSL host
  and `503 WORKSPACE_MIGRATION_BUNDLE_UNAVAILABLE` without the official
  bundle. Ordinary Windows workspaces are `notApplicable` and are not
  journaled; WSL handles match case-insensitively.
- **Session/workspace modes and automatic session-mode repair.** The new
  `wsl-session-modes` row (`repairLegacySessions` default `true`) and
  `wsl-session-modes-route` register the `sessionModes` service, a mode
  snapshot and a pre-mount repair seam. `GET /api/wsl-env/session-modes`
  classifies visible workspaces and sessions (Layer A/B, legacy, invalid,
  Windows local, Windows access, WSL-on-Windows, other, unknown) with
  per-workspace migration state and per-session repair provenance
  (`repair.targetAvailable`, `repairSeam`, `revision`); the snapshot does not
  read each session's full log. On open/resolve the seam repairs an invalid
  session mode by cwd, using the session's effective/recorded preset
  (projection, `presetForSession`, header or the default preset), not only a
  `standard` header: pre-WSL host sessions go to `wsl` (A) for an ordinary
  WSL UNC cwd or to `wsl-exec-host` (B) for a B placeholder when the official
  Execution Host bundle is available, and invalid known A/B modes are
  corrected by cwd (A on a Windows-local or B-placeholder cwd, B on a WSL UNC
  or approved path, and so on). A `windowsWorkspaces` WSL UNC keeps its
  host/A sessions and repairs a B session to the host preset; a
  `wslWindowsWorkspaces` Windows path keeps its host/A sessions and repairs a
  B session to `wsl` (A). Valid A/B sessions, including a session mismatched
  with its workspace type, are not converted; the snapshot reports `mismatch`
  for the UI. When a conversion happens, the seam composes the target before
  mount, appends one `agent-preset/selected`, never rewrites the header (a
  pre-WSL `standard` header stays `standard`), preserves the session ID, title
  and history, and writes the audit to
  `$DSH_HOME/data/dsh-plugin-wsl-env/session-mode-conversions.json`.
  `POST /api/wsl-env/session-modes/repair` (`{sessionId}`) exposes an explicit
  repair with stable codes `AUTO_REPAIR_DISABLED`, `POLICY_UNAVAILABLE`,
  `SEAM_UNAVAILABLE`, `SESSION_NOT_FOUND`, `RUNNING`, `TARGET_UNAVAILABLE`,
  `RESOLVE_FAILED` and `REPAIR_FAILED`. Running turns, missing targets and
  custom/other presets are not rewritten; `repairLegacySessions: false`
  disables both automatic repair and the explicit repair POST. B-placeholder
  detection matches the path segment sequence
  `\data\client-ui-exec-host\workspaces\<16-hex>\<name>` or
  `\remote-workspaces\<16-hex>\<name>` regardless of root; a custom
  `remoteWorkspaceStore` whose placeholders do not carry that layout is
  outside its contract.
- **Mode indicators and seam diagnostics.** The client shows a session-header
  badge, sidebar row mark, workspace mark, current-session banner and a
  workspace/session mode overview in the WSL Environment panel (with en/zh
  labels, a "legacy converted" provenance suffix and an A/B mismatch marker);
  sidebar and panel marks only read the snapshot and never repair. The doctor
  adds an in-app
  `session.mode-seam` row (active → ok, inactive → warn, unknown → info), and
  `pnpm run probe:session-mode` boots a throwaway `DSH_HOME` on the real DSH
  0.4.0-alpha.1 Host and proves a historical `standard` session reopens with
  `recorded=wsl`/`composed=wsl` while the header stays `standard`. Validation
  record: `docs/superpowers/probe-runs/2026-12-24-session-mode-repair.md`;
  Windows Desktop verification was accepted with a documented sample gap (the
  two legacy sample sessions were not separately opened in Desktop; legacy→A
  is covered by the real Host probe).

### Changed

- **Layer B is the default WSL mode.** `preset-wsl-exec-host` (`wsl-exec-host`)
  is displayed as `标准模式（WSL）`, and new WSL workspaces are created as Layer B
  placeholders through the normal Add workspace flow; `preset-wsl` (`wsl`) is
  relabeled `标准模式（WSL 兼容）` as the Layer A compatibility mode. Eligible
  existing Layer A workspaces are migrated once at first launch, while existing
  Layer A sessions stay Layer A (session modes that need repair are repaired
  when opened; see Added). `defaultMode: a` disables transparent conversion and
  automatic migration, and `autoMigrate: false` disables only the automatic
  batch. The historical "Remote WSL (experimental)" page remains a fallback
  for the 0.4 bundle without the official remote-workspace entry.
- **DSH 0.4.0-alpha.1 compatibility line.** The dev pins move to
  `0.4.0-alpha.1` (Cordis `4.2.2-alpha.3`, cordis-plugin-include/loader
  `1.2.2-alpha.3`, Schemastery `3.20.2-alpha.3`), and `engines.dsh` plus
  every `@deepseek-ai/dsh-*` peer floor move to `>=0.4.0-alpha.1`. The two
  WSL presets are regenerated from the published `dsh-web-app` 0.4.0-alpha.1
  standard preset (adding `progress-updates`, dissolving the `delegation`
  group, and dropping the removed workflow tool rows). Associated client
  services use the colon spelling (`remote:settings`, `remote:agentPresets`,
  `remote:workspaceFiles`, `remote:desktopFiles`,
  `remote:execHostOption`), and the WSL directory picker occupies the new
  `workspace.dialogs.directoryFlow` slot for the Edit workspace dialog.

### Fixed

- **Node 22 awaited deadlines keep the event loop alive.** The WSL directory
  picker's per-drive probe timeout and the workspace migration service's
  WSL-host readiness timer no longer `unref()`, so an awaiting caller settles
  normally on Node 22 instead of being cancelled when no other handle remains.
  The coverage gate also merges the per-worker lcov records Node emits for one
  shipped module (normalizing branch block ids by their ordinal on the line),
  measuring the union of every worker instead of the first record. Added server
  and browser coverage for the access prompt, remote-workspace display adapter,
  Windows path store, mode routes and sandbox provider; the Arch Linux Electron
  container test primes the pacman index before exercising the installers.
- **Official Harness release smoke targets the channel that publishes the
  pinned build.** `0.4.0-alpha.1` is served from the CDN's `develop` channel;
  the candidate and post-release smoke jobs now pass
  `DSH_OFFICIAL_HARNESS_CHANNEL: "develop"` while `stable` remains the script
  default.
- **Layer B migration durability and compatibility (final review).** Each
  candidate is durably journaled as `pending` with its `before`, `after`,
  environment, host and remote cwd before `setResources` runs; a crash or a
  failed state write is reconciled on the next start so a migrated workspace
  is promoted (never downgraded to skipped) and rollback keeps its original
  resources. `completedAt` is withheld while a pending entry is unresolved,
  and the panel/doctor surface pending entries. The migration row now mounts
  without the official Execution Host bundle: status reports
  `officialBundleAvailable: false`, rollback and the CLI rollback queue keep
  working, queued retries are retained, startup does not wait for a WSL host,
  and the panel shows bundle guidance while keeping rollback available. Only
  workspaces with a WSL UNC directory enter the migration decision; ordinary
  Windows workspaces are `notApplicable`, old stale Windows-only skip entries
  are pruned, and WSL handles resolve case-insensitively to the canonical
  registered handle across migration, entry, bind, browse and prepare routes.
  Rolled-back entries can be migrated again from the panel. Added a real
  `@deepseek-ai/dsh-workspace` `WorkspaceRegistry` + storage-domain integration
  test (test-only dev dependencies) covering migration and rollback resource
  writes, plus pending crash-resume tests.
- **A WSL folder stays Layer A when the migration route names an unavailable
  official bundle.** A 404 from `/api/wsl-env/migrations` carrying
  `officialBundleAvailable: false` no longer creates a Layer B placeholder; a
  failed or unparseable status request keeps the default Layer B conversion.
- **The doctor's Layer B migration check reports rollbacks and speaks
  Chinese.** `config.migration` includes the rolled-back count in its detail
  and localizes its title, details and remedy through
  `locale/doctor/checks.json`.
- **`wsl-doctor-command` activates on Cordis 4.2.2.** Cordis now throws on a
  property read of an uninjected service, so the row's fallback
  `ctx.commands` read failed activation before the sibling `commands` service
  became available. The row now waits through `ctx.inject` and still stays
  inert in headless compositions.
- **P2 concurrency, compatibility and hygiene hardening (issue #174).**
  Sandbox/daemon probes: shared single-flight probes (`sandbox-core`,
  `sandbox-provider`, `environment-wsl-core`, `environment-wsl-config`,
  `stageBwrapShim`, daemon/node resolution) no longer bind the first caller's
  `AbortSignal`; each waiter races its own signal, including on cached
  branches. `bwrap` skips deny masks already covered by an ancestor tmpfs mask
  (`/mnt`, `/run/WSL`); `deny-reads` fails closed when `readlink -f` fails and
  rejects all control characters; user-systemd sockets canonicalize with
  `readlink -f`; `worktree-grants.within()` compares case-sensitively on ext4;
  `ports` reads IPv4/IPv6 tables independently; the bwrap scope-shim detector
  stops at `--` and recognizes bannerless `daemon.js` launches.
  Services and routing: `session-scope` stops with `--collect`, and
  `stopSessionScope()` is awaited with a bounded deadline; the preflight skill
  notice no longer overwrites the blocking `wsl-preflight` warning; shell-env
  recognizes remote workspace placeholders; plugin-update discards stale
  refresh results after an upgrade; subprocess/git routes support piped UNC
  git/search output, forward `LC_ALL`, refuse cross-distro UNC targets, leave
  explicit PowerShell/CMD terminal choices alone and fall back to `sh -lc` for
  non-POSIX shells; `run-code-guard` catches `RemoteWorkspaceMarkerError` and
  checks `workingDirectory.host`; preset path comparisons fold `..` and keep
  ext4 case sensitivity; preset-meta/auto-preset serialize locale/roster
  refresh, stop retries on dispose and withdraw injected `systemPrompt`
  contexts.
  Agents and filesystem: `wsl-agent.sh` and the native crate reject malformed
  FSB records and non-octal modes, create stdin/staging temp files with
  `mktemp` inside the private run directory, keep a separate stderr capture
  file, preserve the EXIT status through cleanup, avoid GNU-only `find`
  predicate injection, `dd iflag=count_bytes` and `realpath -L`, and drain
  bounded output portably; `WslAgent` drops cancelled-before-ACK watchdogs,
  queues `SHUTDOWN` at frame boundaries, poisons transports on overlong lines,
  and `native-verdict` clears suspicion when both entries fail during an
  outage; `agent-confined` re-verifies the run directory symlink guard on every
  start. `fsio-agent` distinguishes non-regular-file refusals and fails closed
  on truncated FSB batches; `fs-substrate` always forwards `.version` and
  preserves delete error codes; `moveFile` converts both endpoints before
  distro/deny checks; `fs-routing` uses POSIX remote joins and `watch()` cleans
  abort listeners and detects in-place directory edits; `paths` treats
  `//server/share` as foreign UNC and folds separators; remote-git snapshots
  are self-contained (survive `.git` becoming non-git and vice versa) with
  strict runner path validation; `picker` bounds parallel drive probes with
  timeouts/cancellation and tolerates bad symlinks; `watcher` uses a
  BusyBox-compatible poll fallback.
  CLI/CI and repo hygiene: `profile-preset` writes temp files in the target
  directory (no cross-filesystem `EXDEV`) and refuses lossy overwrites without
  `--force`; `open-wsl-vscode.ps1` handles `\\wsl$\`, percent-encoded URIs,
  safe `code.cmd` argv and clears `ELECTRON_RUN_AS_NODE`; `bootstrap-import.sh`
  validates ELF magic before reading `e_machine` and uses `grep -Fqx --`;
  doctor redacts `%USERPROFILE%`/Windows user paths, tightens git-trust and
  non-root linger handling, deterministically merges profiles with
  `fs-routing` below the sandbox row, strips NUL/`*` markers and rejects an
  all-invalid `--sections`; `provision-wsl` passes inputs through env/positional
  parameters instead of raw expression interpolation; release/cloud workflows
  parse `npm pack --json` for both npm 11 and npm 12; the tracked dangling
  `.claude/skills/writing-beats` symlink and unrelated `skills-lock.json` were
  removed, screenshot and script modes corrected, `dropElectronRunAsNode`
  matches case-insensitively, `scripts/build.mjs` escapes tabs through a
  literal-aware scanner (`scripts/escape-tabs.mjs`) instead of a global
  replace, and the coverage gate matches paths against the allowlist. Large
  refactors (splitting `agent.ts`/`environment-wsl-core.ts` and a unified
  single-flight primitive) remain follow-up work.
- **P1 status/policy-route and Web client hardening (issue #173).**
  `POST /api/wsl-env/status?action=install` now runs the doctor with a narrow
  `--install-only` flag that installs only the bubblewrap package as root and
  skips the other packages, `session.linger`, Windows git `safe.directory`,
  and scope/cache sweeps; its outer timeout is 660 s (600 s install window +
  60 s buffer). The policy route serializes async read/compare/write with a
  real promise-chain mutex keyed by a SHA-256 revision of the raw patch file:
  POST requires `expectedRevision`, returns 409 `POLICY_CONFLICT` with the
  current revision on stale writes, retries transient Windows rename locks,
  refuses to overwrite or strip `!!js`-tagged managed keys, reports the
  missing `sandbox-wsl.writableRootsByDistro` drift, and keeps `wsl-preflight`
  and `wsl-shell-env` in sync for `distro`/`sessionSandbox`. `PolicyCard`
  aligns the `maskWindowsDrive` control with `interopVisibility`, clears
  `detecting` when `scope`/`detectDistro` changes mid-probe, and guards async
  state updates after unmount. Web client consent guards inject
  `remote.agentPresets` and resolve `access.preset` before comparing the
  selected preset; the remote workspace display negative-caches, backs off and
  dedupes lookups (fixing root-path joining and malformed `decodeURIComponent`
  handling); `windows-paths` shares one request/cache/retry timer with
  exponential backoff across previews and memoizes markdown parsing;
  `access-store` sends the read-time settings revision instead of
  re-describing, and panel/access-mode/access-prompt/remote-workspace-entry
  add unmount guards, busy mutexes and request/session sequence checks.
- **P1 resident-agent, protocol and execution-contract hardening (issue #171).**
  Native `read_bounded` now drains pipe-buffered stdout/stderr written just
  before exit instead of dropping output on `WouldBlock` when `finished` flips.
  Both agents align fs/EXEC/SETENV semantics: Rust no longer reports a timeout
  after a committed write, rejects malformed/NUL `cwd` base64 and NUL/reserved
  `SETENV` names, does not follow symlinks when applying `fs_move` modes and
  reports `lstat` metadata for moved dangling links; the shell agent refuses
  directory replacement in `fs_write`, reaps cancelled `EXEC` children and
  bounded readers, propagates `fs_realpath` permission errors, and scopes
  `SETENV` to child environments instead of exporting into its own shell.
  Native agents are rebuilt with the pinned musl toolchain and refreshed
  `SHASUMS256.txt`. `nativeCacheScript` trial-runs the staged binary before
  publishing the cache entry, and `copyBinary` settles on `close`. `WslAgent`
  gates writes on `state === "ready"`, rejects re-entrant `HELLO`, fails fast
  on startup `ERR`, keeps stdio until `close` to drain final frames, guards
  rebuild failures by generation/close state, and maps an empty `RES` exit code
  to `-1`. `executeViaAgent`/`executeOneShot` agree on `onExpiry: "none"`,
  stdin, per-call stdout caps, `forwardEnv`, unconfined `sessionSandbox`, and
  abort settlement; `retryOneShot` proxies `done`/`observe`/`kill` to the
  fallback handle. `read-only` session sandboxes mount a private tmpfs
  (`/dev/shm/.dsh-wsl-agent`) for the resident run directory, `sessionSandbox:
  true` no longer silently downgrades, and the terminal-activity probe reports
  `unknown` (never `idle`) when the marker count is zero or unreadable.
- **P1 filesystem routing, lifecycle and managed-runtime hardening (issue #172).**
  `DistroFs.listChildren` derives names and canonical `targetKey`s from the
  agent-reported physical path, keeping `denyReads` filtering intact through
  symlinked or non-normalized parent paths, and `restrictToDistro` now guards
  every `FsTarget` read/write path with the same refusal as `watch()`.
  `WslRoutingFileSystem.readByteRange` performs a real bounded range read
  instead of demanding `offset + length >= fileSize`, and remote marker
  failures map to `FS_IO_ERROR` (including `streamText`). Remote change
  snapshots from no-tool turns and replaced baselines are disposed and cleanup
  uses a fresh `AbortSignal.timeout(5_000)`. Cordis 4 traceable proxies are
  unwrapped to their original service and wrapper stacks live on shared
  `Symbol.for` keys, surviving out-of-order HMR unload; `environment-watch`
  confined handles are reference-counted; config discovery `refresh()` is
  serialized, isolates per-distro failures and aborts on disposal. Managed
  Node/Electron installs are single-flight, unpack into sibling temp dirs with
  `trap` cleanup and atomic publish, validate staged binaries before rename,
  and never run `pacman -Syu`; root system-library installation is opt-in via
  `autoInstallSystemLibs` (default `false`). Daemon `close()` honours
  `graceMs` before escalating signals, clears timers after settle, stops the
  scope on early pipe exits, bounds and unrefs `defaultStopScope()`, settles
  on `close`, and keeps the trailing 4 KB of stderr.
- **P0 release, packaging and native-agent hardening (issue #170).**
  `release.yml` `market-index` is split into a read-only generation job
  (`contents: read`, `persist-credentials: false`, no token, version derived from
  `$GITHUB_REF_NAME`) and a `market-index-commit` job (`contents: write`) that
  runs no external code, refuses symlinks, validates `index.json` and commits only
  the validated `market/` output. `scripts/market-regen.sh` fetches and verifies a
  pinned 40-hex harness commit (`HARNESS_PIN` or `DSH_MARKET_HARNESS_SHA`) instead of
  moving `master`. `post-release-package-smoke` drops to `permissions: contents: read`
  with no `GH_TOKEN`; failure reporting moved to a separate `gh`-only
  `post-release-package-smoke-report` job with `contents: write` / `issues: write`.
  `@deepseek-ai/dsh-workspace-changes` moves from exact-pinned `dependencies` to
  `peerDependencies` (`>=0.3.0-rc.4`, optional) + `devDependencies` (`0.3.0-rc.4`),
  joining `peer-canary` upgrades, with `test/style.mjs` now rejecting host
  `@deepseek-ai/*` packages in `dependencies` and the Windows/cloud mirrors copying
  exactly `diff`, `semver`, `yaml` and `zod`. `agent/native/SHASUMS256.txt` now ships
  in the tarball, is checked with `sha256sum -c` in `release.yml` `gates`, and is
  enforced by `src/native-agent.ts` before deploying the built-in binary to a distro.

- **P0 security hardening across the Layer A sandbox and the Layer B execution host (issues #169 and #168).**
  Layer A (#169): profile grants are replayed in order so a read-only scratch bind can no
  longer shadow a writable one; `/var/tmp` joins the temp roots, the forgeable-path list and
  the write fence; `writableRoots` rejects `/` and `/./` spellings and compares normalized
  path keys. The session-runtime cache key no longer collides between a root list and a
  socket list; a one-shot confined run moves forwarded variables into `bwrap --setenv`
  inside the namespace so `PATH`/`LD_PRELOAD` never apply to `bwrap` itself; socket probes
  validate their output. `rg` invocations carry `--no-config` everywhere, the value-flag
  table covers `--hyperlink-format` and `--generate`, and `bootstrap-import.sh --user`
  strictly validates the name and passes arguments positionally.
  Layer B (#168): UNC workspace paths are normalized before drive-mount and distro checks
  (`..\..` can no longer smuggle `/mnt/<drive>`); the remote-workspace bind route demands
  `application/json`, normalizes and refuses root/relative/drive-mount/NUL cwds, proves the
  Session's placeholder belongs to the requested `(host, remoteCwd)`, and rolls the
  allowed-host list back when the switch fails. Remote file reads resolve through the
  physical path so symlinks inside a remote workspace cannot escape its root, and reads are
  bounded instead of trusting a size probe. Placeholder creation validates the directory
  name against Windows-hostile names, uses a `randomUUID` temp marker with hard-link
  publication and non-recursive cleanup. Writable grants are de-nested (a grant inside the
  workspace or another grant is dropped) and the plugin's own environment cache is re-bound
  read-only when a writable grant covers it. Remote git snapshots and reads run from a
  private gitdir with system/global config disabled, fsmonitor and hooks forced off, only
  inert `core.*` keys copied through `git config --null --list`, and repository objects
  joined through `objects/info/alternates` — the workspace's hooks, filters, fsmonitor,
  external diff and aliases never execute.

## [0.41.0] - 2026-12-23

This minor release makes the Remote WSL first-run path work on fresh Debian, Fedora, openSUSE and Arch installations, keeps multi-distro workspaces distinct, and leaves `environment-wsl-config` active without the optional exec-host bundle.

### Fixed

- **The Remote WSL wizard no longer reuses another distro's workspace for the same path.**
  Workspace snapshots display native WSL cwds, so two distros with the same path (for example
  Fedora and openSUSE both using `/home/andy/tests/sth`) looked identical and the wizard could
  reuse the first distro's workspace. Displayed rows now retain their placeholder path and host;
  reuse requires the exact placeholder or the same host, otherwise a new workspace is created
  and binding no longer fails with `WSL_WORKSPACE_DISTRO_MISMATCH`.
- **Execution-host Sessions guide users and the model away from local-only tools.**
  `load_workspace_dependencies` joined the `wsl_doctor` `exec-host.tool-surface` warning,
  the `EXEC-HOST-TOOLS` documentation, and the remote-placeholder guard. A Session bound
  to a WSL execution host now receives a system-prompt note not to call
  `load_workspace_dependencies`, `document_*`, `present`, or `lsp`, and to use distro-native
  tools or the Layer A `preset-wsl` path instead.
- **Remote WSL directory browsing no longer triggers the first-use runtime download.**
  The wizard's Browse action listed directories by opening the execution-host connection;
  on a distro without the managed Electron runtime (such as Debian) that started the
  download and install, exceeded the 30-second browse deadline, and discarded the
  download on every retry (`The operation was aborted due to timeout`). Browsing now
  uses the same lightweight distro-side `wsl.exe find` walk as the WSL directory picker;
  creating a workspace explicitly prepares the selected distro's runtime first and
  shows phase plus byte/percentage progress in the wizard. The `wsl-remote-workspaces`
  row accepts a matching `wslPath` override.
- **Electron runtime preparation installs missing Linux system libraries across distro families.**
  After downloading, probing Electron on a fresh Debian or Fedora failed because glib, GTK, NSS,
  ALSA and related shared libraries were absent. Probe failures naming missing shared libraries now
  run the distro package manager (`apt-get`, `dnf`, `zypper`, or `pacman`) as distro root through
  `wsl.exe -u root`, showing a system-library phase in the wizard before retrying the probe.
  Unknown package managers keep the original probe error with a manual instruction.
- **Managed Electron runtime installs on minimal Debian without `unzip`.**
  A fresh Debian userspace has no `unzip` command, so the managed Electron install
  failed after downloading the archive. Extraction now prefers `unzip` and falls back
  to `bsdtar`, `python3 -m zipfile`, or Perl's `IO::Uncompress::Unzip` with archive
  path validation and executable modes; when none exists at all (such as the minimal
  Debian container image), preparation installs `unzip` as distro root and retries the
  upload without re-downloading. The staging-script error prefix is generic instead of
  calling every upload failure an environment-daemon stage failure. A new CI matrix runs
  the real upload/extraction and dependency scripts in `debian:stable-slim`,
  `fedora:latest`, `opensuse/tumbleweed`, and `archlinux` with no preinstalled desktop
  libraries; Arch uses a full `pacman -Syu` so the package database and system stay in sync.
- **The bundle loads without the official Execution Host bundle again.**
  `environment-wsl-config` no longer requires `execHosts` as a top-level
  inject, which left the row pending and blocked enabling or upgrading the
  plugin on profiles without `@deepseek-ai/dsh-client-ui-exec-host`. The row
  now activates immediately and waits for `execHosts` through `ctx.inject`:
  discovery attaches when the service appears and is disposed when it leaves.

## [0.40.1] - 2026-12-22

This patch release hardens the experimental Remote WSL workspace flow and its browser and real-Desktop release gates.

### Fixed

- **Remote-workspace placeholders reached through Windows aliases still map.**
  A short path, junction or symlinked ancestor could disagree with the async
  realpath of the placeholder store, so file operations fell back to the
  internal local placeholder. Mapping now canonicalizes the existing prefix of
  the local path (leaving missing trailing segments lexical) for both the async
  and synchronous routes; missing files beneath an aliased placeholder keep
  their native WSL mapping too.

- **The Remote WSL wizard's controls expose clean accessible names.**
  The distro and project-directory labels wrapped the Retry, Browse and Create
  buttons, so assistive technology read the whole surrounding label as the
  button name. The wrappers are now non-label containers and the directory
  input carries its own `aria-label`, leaving each control with its intended
  name.

- **The Remote WSL distro dropdown follows the app palette.** Its native
  `<option>` rows inherited the popup's system color scheme, so option text
  and background clashed with the app's light/dark theme. Each option now sets
  the host `--dsw-alias-label-primary` text and `--dsw-alias-bg-base` background
  tokens, matching the policy card's dropdowns.

- **Native Open in app actions work on execution-host workspaces again.** The
  display adapter shows remote workspaces and their files with native WSL
  paths, but the official `/open-in-app/open` route and `desktopFiles` Remote
  require a path the Windows Host can resolve; they failed with
  `path.openError`. The adapter now translates a displayed remote path back to
  its `\\wsl.localhost\<distro>\...` UNC spelling before those calls, while
  leaving local and ordinary WSL UNC paths untouched. The remote-workspace
  resolve route reports the distro name so custom execution-host handles map
  correctly too.

- **Execution-host workspace hover cards show the native WSL folder.** The
  remote-workspace display adapter mapped each Session's `cwd`, but the
  sidebar's workspace row reads `workspaces.list`; its hover card kept showing
  the internal Windows placeholder. The adapter now maps that snapshot too,
  caches it for `useSyncExternalStore`, and notifies workspace subscribers when
  the mapping resolves. The preset guards and remote-workspace wizard accept
  both the stored placeholder and the displayed POSIX path.

- **Missing WSL skill roots stay silent, and real failures keep their code.**
  `WslRemoteWorkspaceFiles` passed the registry's `EXEC_HOST_RUN_FAILED`
  wrapper through unchanged, so the preflight treated an absent
  `<project>/.dsh/skills` as an unreadable root and announced that user and
  project skills were undiscoverable. The adapter now unwraps the daemon's
  remote code into a coded filesystem error (the root router maps it to the
  peer's `FsError`), mirroring upstream `ExecHostFiles.runError`:
  `FS_NOT_FOUND` / `FS_NOT_DIRECTORY` mean "no skills there", while other
  remote filesystem failures keep their own `FS_*` code and `cause`.

- **`systemctl --user` works inside scoped WSL execution-host commands.** The
  official daemon wraps each command in `bwrap --unshare-pid`; inside the
  persistent systemd user scope, the new PID namespace made the user manager's
  local-transport authentication fail with `No data available`. When the
  transport runs under that scope it now stages a content-addressed `bwrap`
  shim first on the daemon's PATH; only the daemon's own command runner loses
  `--unshare-pid` (ordinary user `bwrap` calls pass through), and the scope
  cgroup owns cleanup. The per-command fallback without a scope keeps the
  upstream PID namespace.

- **Creating a remote WSL workspace works on DSH 0.3.0-rc.4 again.**
  A short-lived preset refresh had copied `progress-updates` and the
  flattened subagent rows from upstream `master`, which is ahead of the
  released rc.4 app. The rc.4 app does not ship
  `@deepseek-ai/dsh-progress-updates`, so mounting `wsl-exec-host` failed
  with `agent-preset/invalid: progress-updates
  (@deepseek-ai/dsh-progress-updates): never started`. `preset-wsl`,
  `preset-wsl-exec-host` and the rc.4 snapshot now mirror the released
  `dsh-v0.3.0-rc.4` standard preset again (the `delegation` group with
  `workflow-ptc` / `tool-workflow`, no `progress-updates`); master-only
  preset rows wait for the next published line. A new
  `check:preset-release` CI gate compares the snapshot and both WSL
  presets' mounted modules with the published `@deepseek-ai/dsh-web-app`
  tarball for the pinned line; `test/published-preset.test.mjs` keeps an
  offline manifest-backed guard so a preset row that the released host
  cannot resolve fails the unit suite.

- **Confined sessions keep DNS when the Windows drive is masked.**
  `interopVisibility: masked` / `maskWindowsDrive: true` shadowed all of
  `/mnt` with an empty tmpfs, including WSL's own generated
  `/mnt/wsl/resolv.conf`. The default `/etc/resolv.conf` symlink then dangled
  and every confined command lost name resolution. The profile now re-binds
  that generated file read-only after masking `/mnt`; the Windows drives and
  the rest of `/mnt/wsl` stay hidden (#161).

- **The WSL presets show English copy on a non-Chinese UI.**
  The preset registry returns user-authored `name`/`description` verbatim, so
  `preset-wsl` and `preset-wsl-exec-host` appeared in Chinese in an English
  Harness. The new `wsl-preset-meta` row presents their shipped Chinese labels
  in English when the app locale is not Chinese (for example
  `Standard mode (WSL)`) and asks the client to reload the roster when the
  language changes. Operator-customized metadata stays untouched, and
  `pnpm run preset` now accepts `--display-name` and `--description` to pin
  that copy while replacing the whole preset row (#160).

- **Placeholders under the official store keep the experimental WSL preset.**
  The client-side placeholder check only matched the legacy
  `remote-workspaces\<id>\<dir>` shape, so sessions created in the new official
  `data\client-ui-exec-host\workspaces\<id>\<dir>` store fell back to the
  standard preset and ran `bash` on Windows PowerShell while file tools still
  read WSL. Both store shapes are now recognized, so new sessions and preset
  selection use `wsl-exec-host`.
- **The WSL-folder prompt no longer uses the ambiguous name “Remote WSL”.**
  Its recommended choice is now **Run inside WSL** / **在 WSL 内运行**, which
  opens the stable `wsl` preset (standard mode (WSL)), not the experimental
  remote-workspace preset. The experimental execution-host preset is renamed
  **标准模式（WSL 执行主机・实验）** to separate the two concepts in the UI.
- **Ancestor `.git` probes inside the remote-workspace store no longer fail a turn.**
  Git-root and skill discovery may look at `<store>/<id>/.git` or
  `<store>/.git` while walking up from a placeholder. These are not broken
  placeholders: the mapper now leaves them for the ordinary local filesystem
  (where they are absent) instead of throwing a marker-directory mismatch.
- **Remote WSL session binding prefers the official `execHostPolicy` API.**
  The experimental remote-workspace route now records both the Session's
  allowed execution host and its current host through
  `setAllowedHosts()` / `setCurrentHost()` when the newer official policy
  service is mounted. Hosts that only expose the legacy `toolExecHosts`
  service keep working through the existing fallback.
- **The default remote-workspace store now matches the official bundle.**
  Empty `remoteWorkspaceStore` resolves to
  `$DSH_HOME/data/client-ui-exec-host/workspaces`. Placeholders already
  registered under the old plugin `$DSH_HOME/remote-workspaces` remain readable
  through a compatibility fallback, so existing workspaces keep working.
- **The plugin no longer duplicates the official Execution Host rows.**
  `cordis.patch.yml` no longer inserts `exec-host` or `tool-exec-host`; the
  official Execution Host bundle supplies those generic rows. The plugin's
  own remote-workspace page now waits for an older official
  `remote.execHostOption` without `createWorkspace` and stays hidden when no
  official bundle is enabled or when the newer official entry is available.
- **The official remote-workspace entry replaces the plugin's duplicate entry.**
  When the official Execution Host client mounts a remote-workspace-capable
  `execHostOption` Remote (one with `createWorkspace`), the plugin no longer
  registers its own sidebar page. Older DSH releases without that capability
  keep the plugin fallback.
- **WSL UNC workspaces no longer select the experimental Remote WSL preset.**
  On a real `\\wsl.localhost\<distro>\...` workspace the `wsl-exec-host`
  preset cannot bind a WSL execution host, so it silently sent bound tools to
  Windows PowerShell. Creating or selecting it now fails with a visible
  explanation instead of silently substituting a preset the operator did not
  choose: use the Layer A WSL preset, or create a remote workspace from the
  “Remote WSL (experimental)” sidebar entry. The host-mode reminder also respects a real
  `workingDirectoryHost` binding and, when an existing session stays unbound on
  the experimental preset, explains that it has no execution-host binding
  instead of showing only the generic warning.

### Added

- **Mapped Windows drives become clickable preview links.** The new `wsl-windows-paths` row detects drive letters mapped to WSL distribution roots, serves the live view at `GET /api/wsl-env/windows-paths`, and gives WSL sessions one runtime-context note naming the mapped drive for user-facing Markdown links. The chat adds an additive strip under each completed reply for links whose WSL spellings were not rewritten: each chip shows the mapped `Z:\…` path and opens it in the ordinary right-sidebar document preview. The root `fs-routing` resolver now also keeps explicit Windows drive/UNC inputs on the host backend when the session cwd is a WSL UNC, so a mapped preview path does not get sent to the Linux backend. No mapping or a failed probe leaves links unchanged.

- **Peer floor and hosted pins match the rc.4 dev pins.**
  The weekly canary (#162/#163) found that, while the dev pins were already
  rc.4, `engines.dsh` and every `dsh-*` peer floor still said
  `>=0.3.0-rc.1` and the hosted gate/smoke pins lagged behind. The floors
  moved to `>=0.3.0-rc.4`; the gate, release smoke and docs pins were aligned
  to rc.4. The rc.4 snapshot and WSL presets stay on the released rc.4 row
  set (see Fixed above).

- **The browser and real-Desktop gates now cover the Remote WSL workspace
  flow.** `test:browser` enforces per-file V8 line/function floors for every
  `client/*.js`; the Cloud Desktop WSL Gate enables the official rc.4
  `client-ui-exec-host` bundle and drives the plugin's Remote WSL wizard to
  create a remote workspace and Session; CI preserves lcov and browser coverage
  artifacts; and the release workflow waits for the tagged commit's main CI
  run to finish green.

## [0.40.0] - 2026-12-21

This release is new development against DSH's new experimental interfaces —
the official `execHosts` / bound-tools execution-host protocol and its
remote-workspace seams exposed in DSH `0.3.0-rc.4`. The plugin now ships an
opt-in "Remote WSL (experimental)" workspace flow with a staged wizard, remote
file/search/terminal/change bridges, and a managed Linux Electron runtime,
while the stable WSL-ENV path is unchanged. Because these DSH interfaces are
experimental, the remote-workspace flow stays opt-in and labelled
experimental; its validation scope and remaining limits are recorded in
[LIMITATIONS.md](../LIMITATIONS.md).

### Added

- **WSL environment panel displays experimental remote-workspace health.**
  When the status list response carries `remoteWorkspaces`, the panel shows
  registered WSL hosts, latest Electron runtime phase, file/bound-tool bridge
  availability and latest workspace-change recorder stages/errors. Labels are
  localized in English and Chinese; older hosts without the optional field
  render no extra region.
- **Status health now includes workspace-change recorder diagnostics.**
  The optional `remoteWorkspaces` summary returned by `/api/wsl-env/status`
  carries `workspaceChanges` (latest stage/error/entry count per Session), in
  addition to hosts, runtime preparation and file/tool bridge availability.
  This exposes a failed or skipped remote turn capture through the existing
  health data source instead of only a separate runtime route.
- **Desktop workspace-change diagnostics are readable without Host memory access.**
  On Electron Host, the recorder's latest non-secret stages are atomically
  written to `$DSH_HOME/cache/dsh-plugin-wsl-env/workspace-changes-status.json`
  (or an explicit `DSH_WSL_DIAGNOSTIC_FILE` override). Node test processes stay
  in memory unless the override is set. The file contains only Session id,
  stage, bounded error text, optional entry count and timestamps. Write failures
  are advisory and never fail a turn.
- **Remote workspace-change recorder exposes its latest diagnostic stage.**
  `GET /api/wsl-env/remote-workspaces/runtime` now also returns
  `workspaceChanges`: per-Session latest in-memory stage among turn-start-seen,
  state-created/state-unavailable, baseline-starting/ready/failed,
  finish-starting, record-appended(entry count), or a bounded error message.
  This makes a silent missing turn card diagnosable without reading Host logs;
  no file contents or credentials are stored, and nothing is written to disk.
- **Status reports experimental remote-workspace bridge health.**
  The distro-list response of `/api/wsl-env/status` optionally includes
  `remoteWorkspaces`: registered `wsl-*` host handles, the latest managed
  Electron runtime preparation state per distro, and booleans for root file
  routing and bound-tool selection. It reads in-process state only and never
  starts a daemon or runs doctor probes. Unit checks cover present and missing
  optional services.
- **Successful remote workspace creation opens the bound session.** After
  marker, workspace, Session, and host binding all succeed, the wizard uses
  the public `uiWorkspace.openSession(sessionId)` navigation seam. If that
  optional service is unavailable the success result remains and the session
  stays reachable from the workspace list.
- **Managed Electron runtime preparation is observable in the wizard.**
  The transport now reports checking/downloading byte progress/verifying/
  installing/probing/ready/error events; `GET /api/wsl-env/remote-workspaces/runtime`
  exposes them. While creating, the remote workspace wizard polls and shows
  download MB/percentage and phase-specific failures. Default fetch streams
  the archive so progress is live; cache hits report ready without download.
  Progress is advisory in-memory state and never blocks preparation.
- **Remote workspace wizard shows stages and recovers from partial failure.**
  Creation reports placeholder → workspace registration → session creation →
  host binding. Retrying reuses an existing workspace at the same placeholder
  path. If binding fails, a workspace newly created by this attempt is deleted;
  if the workspace pre-existed, the new session is archived/hidden. Errors and
  rollback outcome are surfaced without leaking internals.
- **Remote workspace directory browsing route and wizard picker.**
  Authenticated `POST /api/wsl-env/remote-workspaces/browse` lists direct
  subdirectories on an enabled WSL host through the read-only execution-host
  adapter, starting from its home. The experimental wizard adds a Browse button
  to navigate child folders and parent directory, filling the chosen path.
- **Experimental ExecHost interface is installed and discoverable by default.**
  The shipped bundle now mounts `exec-host`, `environment-wsl-config` with
  `daemonRuntime: electron`, `tool-exec-host`, the remote-workspace creation/
  binding routes, the marker guard, and the dedicated `wsl-exec-host` preset.
  The plugin's own client shows a "Remote WSL (experimental)" sidebar page in
  ordinary installs (no upstream `client-ui-exec-host` browser bundle, hence no
  global host dropdown polluting Layer A). Stable WSL folders still use the
  plugin's default WSL-ENV path. Directory-picker UX and real install-state
  desktop validation remain in progress.
- **Automatic exec-host binding for wizard-created Sessions.**
  The opt-in route adds `POST /api/wsl-env/remote-workspaces/bind`; it looks up
  the live Session and commits `toolExecHosts.set(session,{host,cwd})` under
  the marker guard and registered `wsl-*` host allowlist. The browser wizard
  calls it after creating the `wsl-exec-host` Session.
- **Internal default remote workspace store across bridge rows.**
  Empty `remoteWorkspaceStore` now resolves to `$DSH_HOME/remote-workspaces`
  (or `~/.dsh/remote-workspaces`) for fs routing, subprocess search/terminal,
  workspace changes, file references, shell env, preflight, cwd prompt,
  open-in-app and run-code guard; only paths under that placeholder store are
  affected. The guard schema defaults to the same store, while explicit empty
  on a direct guard call still disables it. Ordinary local/WSL UNC behavior is
  unchanged.
- **Zero-configuration defaults for the remote workspace route.**
  `defaultRemoteWorkspaceStore()` resolves `$DSH_HOME/remote-workspaces` (or
  `~/.dsh/remote-workspaces`), and the opt-in creation route defaults its
  allowlist to `wsl-*` hosts actually registered in `ctx.execHosts`; explicit
  `allowedHosts` still narrows it. Bridge rows must still share this store and
  ordinary profiles do not mount the route yet.
- **Experimental Remote WSL workspace wizard UI (first pass).**
  `client/remote-workspace-entry.js` exposes a dedicated sidebar entry only
  when `remote.execHostOption` is mounted. It asks for a WSL distro and native
  project directory, calls `POST /api/wsl-env/remote-workspaces`, then registers
  the returned placeholder with official `workspaces.create({path})`. After registering the placeholder it creates an experimental Session with
  `agentPreset: "wsl-exec-host"`, so the user does not select a preset or host
  by hand. Slots are not exposed in ordinary Layer A profiles; directory
  picker integration, Host route auto-configuration and real UI validation
  remain TODO.
- **Remote WSL workspace entry service foundation.** New internal
  `remote-workspace-entry` module plans a deterministic placeholder from a
  WSL host and native project directory, rejects Windows/`/mnt`/foreign hosts,
  and idempotently creates the empty local placeholder with an atomically
  written marker; conflicting mappings fail without overwriting. UI wizard,
  workspace registration and session binding are not wired yet.
- **Opt-in remote workspace creation route.** `remote-workspace-entry-route` registers authenticated `POST /api/wsl-env/remote-workspaces` only when explicitly mounted; it accepts `{host, remoteCwd}` for configured allowlisted WSL hosts, creates the placeholder via the entry service, and returns the local path for the client to register with `workspaces.create({path})`.
- **Experimental Layer B dedicated preset.** `examples/layer-b-preset.cordis.patch.yml`
  derives from the pinned rc.4 standard preset with bound `tool-bash` enabled
  and `tool-pwsh` disabled, and contains no plugin `wsl-shell`/`wsl-fs`/doctor
  rows. Opt in only with the official exec-host bundle for remote WSL
  placeholders; the ordinary Layer A default is unchanged.
- **Opt-in matching-Electron V8 runtime for rc.4 WSL execution hosts.**
  `environment-wsl-config` and `environment-wsl` accept `daemonRuntime:
  "electron"`, `electronPath`, `electronVersion`, `electronSha256` and
  `electronSource`. Electron mode runs daemon.js under a Linux Electron binary
  with `ELECTRON_RUN_AS_NODE=1` and fails closed unless its V8 build exactly
  matches the Desktop Host (and its Node satisfies the daemon range). Missing
  runtimes can be downloaded from official Electron releases with SHA-256
  verification (44.11.5 linux-x64/arm64 pinned) and extracted into the WSL
  cache. Default `daemonRuntime: "node"` behavior is unchanged.
- **Legacy WSL host selector can bind remote-workspace placeholders (B0 bridge).**
  `exec-host-workspace-guard` accepts `remoteWorkspaceStore`; a placeholder
  marker matching the selected confined WSL host and a remote cwd inside the
  marker root are admitted for rc.4's old host selector, while ordinary
  Windows workspaces, wrong hosts and escaping cwds remain refused.
- **Open in app for remote workspaces (B2).** `wsl-open-in-app` accepts
  `remoteWorkspaceStore`; a placeholder path inside the store maps to its
  marker host's `vscode-remote://wsl+<distro>/<remotePath>` folder URI while
  ordinary host paths keep the previous allow-list.
- **Remote workspaceChanges releases records when a Session moves local (B4).**
  `workspace-root/change` out of `remoteWorkspaceStore` forgets the remote
  recorder, disposes recorded and pending snapshots and prevents remote
  re-creation for that Session until another remote cwd is observed.
- **Remote workspace POSIX cwd/policy prompt (B2).** `wsl-cwd-prompt` accepts
  `remoteWorkspaceStore`; remote placeholder sessions get the marker's real
  remote POSIX path in the working-directory and sandbox-policy context
  instead of the Windows placeholder spelling. Additional writable roots
  under the same placeholder store are mapped to their remote POSIX paths too.
- **Remote workspace startup preflight (B2).** `wsl-preflight` accepts
  `remoteWorkspaceStore`; sessions opening on a remote placeholder resolve
  their WSL distro from the marker/execution host and run the same bwrap and
  session-sandbox advisories as WSL UNC sessions.
- **Remote workspace WSL environment facts (B2).** `wsl-shell-env` accepts
  `remoteWorkspaceStore`; placeholder cwds resolve their distro from the
  execution-host displayName/default handle, so `DSH_WSL_DISTRO`, home/shell,
  ports and doctor facts are contributed just like a WSL UNC workspace.
- **`present` enabled for remote WSL workspaces (B2).** rc.4 present reads
  through routed `ctx.fs` and records artifacts served via `workspaceFiles`, so
  it no longer enters the Host-only deny set; `run_code`, `lsp` and
  `document_*` remain fail-closed.
- **Fail-closed guard extended to all Host-only tools for remote WSL sessions
  (B3).** Besides `run_code`, `present`, `lsp` and `document_*` now return the
  explicit deny decision for remote placeholder Sessions instead of running
  against the Host; Host sessions and all other tools remain unchanged.
- **Fail-closed `run_code` guard for remote WSL workspaces (B3).**
  The new `run-code-guard` row uses `tools/pre-execute` to deny `run_code`
  only when the Session's placeholder cwd maps into `remoteWorkspaceStore`;
  host sessions and every other tool pass unchanged. This avoids model-authored
  PTC code running on Windows before PTC can execute inside the execution host.
- **Plugin-owned `workspaceChanges` replacement for rc.4 (authorized).**
  Disables the shipped `workspace-changes` row and mounts
  `workspace-changes-wsl`: upstream `apply()` is executed behind a capture
  proxy so Host/Layer A sessions keep the exact shipped recorder, while a
  merged service serves remote workspace placeholder sessions from
  `RemoteChangeRecorder` (git snapshots, summaries, file diffs, cleanup).
- **Remote fs freshness tokens fixed for same-size edits (B1).** The WSL file
  adapter now preserves the daemon's FsInfo/FsPathInfo/listing version token.
  Root `ctx.fs` remote-versions and the polling remote watch use that token
  instead of path/type/size, so a same-size content rewrite invalidates
  previews and change feeds; real-daemon and watch tests cover it.
- **Remote workspace `@` file references (B2).** `file-reference-wsl` accepts
  `remoteWorkspaceStore`; placeholder cwds now use the routed fuzzy index via
  root `ctx.fs` instead of the upstream local traversal over the empty
  directory. Directory-scoped queries use generic fs containment for local
  placeholder targets while UNC targets keep distro-coordinate checks.
- **Remote workspace terminal routing (B2).** `WslSubprocessRuntime.spawnTerminal`
  now maps an official remote-workspace placeholder cwd through its marker to
  the registered WSL distro and real remote directory instead of opening a
  host PowerShell/empty placeholder terminal. The distro comes from the
  execution-host displayName or the default `wsl-<distro>` handle; an
  unresolvable host fails loud.
- **Remote file diff hunks using jsdiff.** `compareRemoteText` mirrors
  upstream's unified-hunk shape with three context lines, added/deleted counts
  and timeout-to-coarse fallback using the mature `diff@9.0.0` library.
  `RemoteChangeRecorder.diff` reads both sides remotely, returns binary or
  oversized no-lines variants, and produces hunks for modified/added files;
  a real daemon test validates before/after booleans and hunk bodies.
- **Remote turn-change records and file-side content (B1 diff).** `RemoteChangeRecorder`
  builds baseline/after snapshots on the WSL host, parses `diff-tree --numstat -z`
  including binary and rename records, locates each changed path in its private
  snapshot tree, reads before/after text with byte caps, and cleans both scratch
  directories. Real-daemon tests verify added/modified sides and absent-before
  semantics without any Host filesystem access.
- **WSL-hosted private git snapshot/diff core (B1 diff foundation).**
  `RemoteGitSnapshots` defines daemon-side snapshot/diff/blob/cleanup functions
  over official exec-host runs. Snapshot creates a private `/tmp` index/object
  store inside the distro, seeds it from the repository index, captures the
  whole worktree and returns the tree id; diff-tree reads from both private
  object sets; blob reads enforce a byte cap. Repository index/objects remain
  untouched; a real daemon + git repository test verifies snapshots, numstat
  diff, blob text and scratch cleanup.
- **Next-line remote-workspace contract canary.** `check-upstream-contract`
  now audits upstream's remote workspace sources when present: `Config.workspaces`,
  the `<store>/<id>.json` marker/layout used by the placeholder router,
  `exec-host-policy` `setAllowedHosts`/`setCurrentHost`/`currentHost`, and
  `ExecHostFiles.files(handle)`. rc.4 remains the accepted legacy shape; the
  first upstream release carrying remote workspaces gets checked before pin.
- **Remote file-watch refresh test and recorded B1 diff gap.** The root fs
  remote route now has a polling invalidation test. The convergence plan
  records that upstream workspace-changes still performs Host `fs` scratch
  writes/captures around git, so remote turn change summaries/diffs need a
  dedicated remote snapshot design rather than a git spawn rewrite alone.
- **Remote workspace search through the WSL execution host.** `subprocess-wsl` /
  `subprocess` accepts `remoteWorkspaceStore`; ripgrep spawns whose cwd is an
  official remote-workspace placeholder run `rg` read-only through the mapped
  WSL `ctx.execHosts` handle via a synthetic `SubprocessHandle` (stdout stream,
  collected stderr, exit/signal facts, truncation marked incomplete). The
  adapter also exposes `runCommand` over the official daemon `env.exec` API;
  workspace search no longer walks the empty Windows placeholder.
- **Root `ctx.fs` reads remote-workspace placeholders from WSL.** The top-level
  `fs-routing` row accepts `remoteWorkspaceStore` (same path as the official
  `client-ui-exec-host.workspaces`). For placeholder paths it now routes
  stat/lstat/listDir/readText/streamText/readBytes/readByteRange through
  `RemoteWorkspaceFilesRouter`, synthesizes stable versions, watches by
  bounded polling, and refuses all root-plane mutations with
  `FS_PERMISSION_DENIED` so files never appear only on the Windows placeholder.
- **Remote-workspace placeholder router for WSL file reads (B1).** Reads the
  official `<store>/<id>.json` marker, rejects missing/malformed markers,
  mismatched placeholder directories and non-WSL native cwd, maps local
  placeholder-relative paths to the same WSL host root and forwards
  list/stat/readText/readBytes through the read-only adapter with one adapter
  cached per host+cwd. Paths outside the store return undefined so local
  workspaces keep their normal reader.
- **Read-only WSL remote workspace file adapter (B1 foundation).** A new
  `exec-host-files` module defines daemon-side list/stat/readText/readBytes
  functions through the official rc.4 `execHosts.define` + `env.files` API,
  validates WSL-native roots, confines relative/absolute requests to the
  workspace, caps text/byte reads and always runs with a read-only sandbox
  policy. A real `dsh-exec-host/daemon.js` stdio composition test now proves
  list/stat/text/bytes round-trips, truncation and traversal refusal without a
  fake registry. This is the transport-ready base for file-tree/preview/diff wiring.
- **B0 Layer B workspace-guard composition probe.** The closed-app suite now
  mounts the compiled `exec-host-workspace-guard` row in a real Cordis Context
  with the real `ExecHostRegistry`, proving a Windows workspace is refused
  before `toolExecHosts.set()` records it, an aligned WSL workspace is
  accepted, and local/non-WSL selections stay outside the guard.
- **`environment-wsl` rejects Windows-backed configured directories.** Explicit
  `cwd` and `workspaceRoot` must be WSL-native Linux paths or same-distro WSL
  UNC paths; Windows drive paths and `/mnt/<drive>` fail before the transport
  is created. Same-distro UNC is normalized to its Linux path.
- **Layer B convergence plan and the first WSL-workspace admission guard.**
  Added the staged A→B convergence plan and pure workspace-binding checks.
  On the legacy host-selection shape, the new `exec-host-workspace-guard`
  row rejects a confined WSL host paired with a Windows workspace, an
  `/mnt/<drive>` project, a different distro, or a non-POSIX remote cwd
  before `toolExecHosts.set()` records it; `wsl_doctor` also reports the same
  `exec-host.workspace` issue. The opt-in exec-host example mounts the guard.
  The newer remote-workspace policy shape owns that binding itself and is not
  misreported. Layer A is unchanged.

### Fixed

- **Explicit Windows paths keep the host backend under a WSL cwd.** Root `fs-routing` now sends a drive-letter path (`Z:\…`, `C:\…`) or a non-WSL UNC share to the host `LocalFileSystem` even when the Session cwd is a distro UNC; only a relative path inherits the cwd. Previously `resolve` / `lstat` sent those explicit host paths to the distro backend, which cannot resolve drive letters, so a mapped-drive file path failed with `no entry` in a WSL workspace.
- **Remote change recording passes the native WSL cwd to snapshot finish.**
  Desktop diagnostics showed baseline succeeded, then `finish-starting` failed
  with `workspaceRoot "C:\\Users\\...\\remote-workspaces\\..." is a Windows
  path, not a WSL-native directory`: `record()` passed the placeholder
  `turn.cwd` to `RemoteChangeRecorder.finish`. `TurnState` now keeps the mapped
  `remoteCwd`, baseline and finish both use it, while the summary keeps the
  placeholder cwd for the client display adapter.

- **Remote turn snapshots now capture non-git workspaces without touching the project.**
  When `git rev-parse` reports that the remote workspace is not a repository,
  `RemoteGitSnapshots` creates a private bare gitdir inside its existing
  `/tmp/dsh-wsl-snapshot-*` scratch directory and snapshots with
  `--git-dir/--work-tree` plus the private index/object directory. diff-tree,
  cat-file and ls-tree use that private GIT_DIR. No `.git` is created in the
  user's folder and ordinary git repositories keep the original path.
  Isolated real-WSL validation found modified a.txt and added b.txt, read the
  before blob, and confirmed no project `.git`; desktop turn-card acceptance
  still required.

- **Preview metadata is mapped in the client resource provider, not Host processPath.**
  The display adapter now wraps the `file` resource provider's metadata stream
  for remote-placeholder sessions and maps `value.absolutePath` to the native
  WSL path. Host `processPath` and Session cwd remain the placeholder, so
  workspace attachment validation stays intact while preview tabs no longer
  display the internal Windows path. Regression covers the installed stream.

- **Runtime preparation reports final ready state and actionable failures.**
  Managed installer now emits `ready` after verified installation completes;
  regression test covers phases and per-distro snapshots. Wizard error hints
  distinguish network/proxy failures, insufficient disk space, and checksum
  mismatches while retaining the original diagnostic message.

- **Host `processPath` remains the placeholder path.** A temporary change made
  it return the remote POSIX path to fix preview metadata, but real wizard
  acceptance showed `session/workspace-attach-failed`: new sessions derived
  `/home/...` and could not attach to the registered placeholder workspace.
  The global override was reverted; native remote paths stay in the display
  adapter and marker layer instead.

- **Remote path mapping works for cold sessions too.** The resolve route now
  accepts the placeholder cwd from the client snapshot as a fallback hint;
  when the Session is not live it reads the marker's host and native cwd.
  Live Sessions still use the Host `workingDirectory.host` projection first.

- **Remote workspace file listing returned the real directory entries.**
  The display adapter now passes actual wrapped functions to `replaceMethod`
  for `workspaceFiles.list/stat/read/readBytes/changes` (it previously assigned
  the wrapper factory itself, so the UI awaited a function instead of a
  listing). Regression test runs the installed adapter and asserts entries and
  bidirectional paths.

- **Remote workspace display no longer blanks the sidebar workspace list.**
  The transformed Sessions snapshot is now cached per underlying snapshot and
  mapping resolution, so `getSnapshot` stays referentially stable for
  `useSyncExternalStore`. Rebuilding it on every read after a remote mapping
  resolved made the workspace browser re-render indefinitely.

- **Remote workspace file sidebar displays the native WSL path.**
  A client display adapter resolves each remote placeholder Session's real
  `workingDirectoryHost` through the authenticated resolve route, projects the
  Session working directory as `/home/...`, and translates `workspaceFiles`
  inputs/outputs between that displayed path and the internal Windows
  placeholder. Ordinary local and WSL UNC Sessions are untouched.

- **Remote placeholder sessions automatically select the experimental
  ExecHost preset.** Client guards recognize DSH-managed `remote-workspaces`
  placeholders: creation forces `agentPreset: "wsl-exec-host"`, and UI preset
  selections for `standard`/`wsl` are redirected to it. This prevents the
  Desktop frontend default from reverting a bound remote session to Windows
  `pwsh`. Regression tests cover create and select paths.

- **Wizard session binding no longer captures Host services too early.**
  The bind route now resolves `sessions` and `toolExecHosts` from the Host
  context per request instead of caching their values when the route mounts;
  this fixes `execution-host session binding is unavailable` in the real
  Desktop wizard. Regression test covers services becoming ready after mount.
- **Example profile patches now use rc.4 `insert:` syntax.** New rows in
  `examples/environment-wsl.cordis.patch.yml` and
  `examples/exec-host-wsl.cordis.patch.yml` are inserted properly instead of
  being ignored as missing top-level overrides. The execution-host example now
  documents adding `@deepseek-ai/dsh-client-ui-exec-host` to
  `dsh.profile.bundles`, because rc.4 needs both its Host Remote and browser
  option; the example test validates inserted rows as well as overrides.

- **All plugin-owned distro cache writes now refuse symlinked ancestors.** A
  shared HOME-subpath guard covers native-agent staging, environment daemon
  staging and managed Node download/upload caches, not only the doctor purge.
  Real POSIX tests prove a linked ancestor fails before any cache file is
  created and a physical cache still installs; managed Node versions and
  guard identifiers are validated before shell interpolation.
- **Destructive plugin cleanup refuses symlinked ancestors.** The doctor's
  `--fix-owned` cache purge now checks every segment below `$HOME` before
  removing `~/.local/lib/dsh-wsl/agent`; a link at any segment refuses the
  purge, preserves the cache and reports a link-safe remedy instead of
  recommending `rm -rf` through it.
- **Creating missing `writableRoots` directories now checks every ancestor.**
  A symlink at an intermediate segment rejects the path without creating
  anything beneath it; the final target is no longer the only checked segment.
  Real POSIX-shell tests also caught and fixed `~/...` failing to strip its
  prefix, which previously created a literal `~` directory below `$HOME`
  instead of expanding to the user's home.
- **An empty cache probe now gives actionable guidance for a cold install.** When
  no preset cache directory exists yet, the policy card tells the operator to select
  the needed toolchain presets, create the missing directories, then save. The old
  wording claimed the first install would create them, which fails because those
  `$HOME` paths are read-only under the default `workspace-write` profile.
