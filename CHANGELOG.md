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

## [Unreleased]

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
[LIMITATIONS.md](docs/LIMITATIONS.md).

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

## [0.39.2] - 2026-12-20

This release lets the doctor name two first-run network failures — a Windows
hosts entry that redirects a name the first run needs, and a mirrored-mode
distro left without a route by a VPN adapter — and keeps a confined command
working when the login shell exports `TMPDIR=/var/tmp`. Gates run for it:
the local unit, coverage and browser suites, `pnpm run probe:sandbox`
(42/42), a green `CI` on `main`, and the hosted Cloud Desktop WSL Gate on
`705759b` (the commit this release ships, apart from a test-only commit and
the version bump): 22 closed-app probes, the install, HMR-update and
session-sandbox gates. The local closed-app suite was not re-run; that
hosted run stands for it.

### Added

- **The doctor names a redirected first-run name and the mirrored-with-VPN
  class.** Community report (upstream discussion #11251): a Windows hosts
  entry for `github.com` reaches the distro's answers, so `git clone` fails
  on port 443 while every other name resolves; and under
  `networkingMode=mirrored` a VPN virtual adapter can leave the distro with
  no route at all. `distro.dns` now resolves `github.com` and `nodejs.org`
  (the managed Node download host) after the probe name answers and judges
  each by the address class of its answer — loopback or unspecified means a
  hosts entry points the name at the distro — and when `.wslconfig` asks for
  `mirrored` a dead probe names that class with the NAT switch and
  `wsl.exe --shutdown` as its remedy. The extra lookups sit behind the first
  answer, so a dead resolver still pays one timeout.
- **`.wslconfig` validation follows the WSL documentation as of 2026-12.** The
  known-key lists cover every key the `.wslconfig` reference carries today —
  `kernelModules`, `dnsProxy`, `loadKernelModules`, the `[general]` section
  and the rest — so a documented key no longer warns as unknown, and a
  `networkingMode` value WSL would silently replace with NAT is named.

### Fixed

- **A confined command no longer dies on `EROFS` when the distro's login shell
  exports `TMPDIR=/var/tmp`.** The `workspace-write` profile left `/var/tmp`
  under the read-only root, so a `TMPDIR`-following tool (pnpm, node, rustc,
  `mktemp`) that inherited the common `/var/tmp` value failed inside a sandbox
  that had granted a perfectly good `/tmp`. The profile now mounts `/var/tmp`
  exactly like `/tmp` — a real bind under `realTmp`, a private tmpfs otherwise —
  the mount-level shape systemd's `PrivateTmp` uses: the inherited value points
  at a writable, confined area, honored and still sandboxed. The variable is
  never rewritten, so the `-lc` login shell re-sourcing the user's profile
  cannot undo it the way an `--setenv` would. Kernel tests cover the inherited
  value, a shell-level re-export, the private tmpfs and the read-only refusal.
  The `bwrap-security` suite also stops lying on a host with no writable
  directory outside `/tmp` (such as this plugin's own sandbox running the
  tests): those six tests skip with a named reason, and
  `DSH_REQUIRE_BWRAP_TESTS=1` refuses the skip.

- **The doctor reads `.wslconfig` and the Windows locale again when it runs
  from inside WSL.** Both `cmd.exe` calls embedded a quoted path inside one
  argument; reached through WSL interop the quote comes backslash-escaped
  and cmd.exe fails the command, so a `.wslconfig` that exists was reported
  as "no content (WSL defaults apply)" and the locale fell back to English.
  Paths now travel as their own argv words, and a read that fails is
  reported as unreadable instead of as an empty file.
- **The dead-probe DNS remedy points at a section the document carries.** It
  sent readers to "DNS tunneling notes" in `docs/CONFIGURATION.md`, which
  never existed; it now names the "WSL networking" section.
- **The doctor test suite no longer reads the machine's real Windows
  locale.** The locale probe is the first `cmd.exe` call of a human run, and
  it ran before the `--cmd` test seam was wired, so every human-output case
  consulted the real registry — invisible on an en-US runner, Chinese output
  on a zh-CN Windows. The seam is wired first now, the fake `cmd.exe` answers
  the query (`FAKE_LOCALE`), and a test pins the detected-language path.

### Documentation

- CONFIGURATION gains a "WSL networking" section: hosts entries that reach
  the distro, `networkingMode=mirrored` with a VPN adapter, DNS tunneling,
  and when each of the two WSL files takes effect. LIMITATIONS records that
  a confined command gets only the basic `/dev` nodes and so cannot reach
  the GPU. The CONFIGURATION, LIMITATIONS and REQUIREMENTS notes on the
  doctor's localization said per-check text stays English; they had trailed
  the paired check-text catalog since 2026-12-02 and now describe it.

## [0.39.1] - 2026-12-19

### Fixed

- **`fs_move` now honors `mv` semantics on both resident agents.** Issue
  #154: the shell agent's move published a copy of a symlink's target bytes
  — the link's own identity was lost — and a same-filesystem move was not a
  real rename, so hardlink relations broke. The rewrite makes the move the
  kernel's `rename(2)` inside one filesystem (inode, other links and a
  symlink's identity survive) with a copy+remove fallback across one, the
  requested mode applied best-effort, and `SRCFAIL` still reporting a
  published destination whose source unlink failed. The native agent's
  `rename_move` already had these semantics; parity tests now pin the
  symlink move, the link-to-directory destination, the FIFO and the
  directory-source refusal on both agents.
- **Protocol edge cases fail closed on both agents.** A SETENV value that
  is not strict base64 and any frame declaring more than 4096 items are
  protocol refusals: the shell agent decoded leniently and had no item cap,
  and the native agent now matches. Found by the #154 review; parity tests
  assert the resident terminates on the breach rather than parsing it.
- **The sandbox temp-grant scan is bounded to the bwrap option region.**
  Issue #155: `profileGrantsTemp` scanned the whole command line for
  `--tmpfs`-family literals, so a read-only profile could pick up a writable
  scratch bind from an argument that was never a sandbox option. The scan
  now stops at the option region, and `--remount-ro` still falls back
  correctly.
- **The native agent keeps argument bytes and reports bad write modes.**
  EXEC argv/env words go through `OsString` instead of a lossy UTF-8 decode,
  the FS helpers take `&Path` so file names round-trip without replacement
  characters, and a write mode that does not parse is refused as `io`
  instead of silently defaulting. Parity tests cover non-UTF-8 names, a
  binary write/read round-trip and the refusal itself.
- **Closing a distro watch verifies the loop before signalling it.** The
  watcher recorded the loop's PID at READY and sent TERM unconditionally on
  close; a loop that had already exited left the number free for reuse by
  an unrelated process. The stopper now checks `/proc/<pid>/cmdline` still
  carries the `wsl-watch` marker and the watched path first, degrading to
  the old unconditional kill where `/proc` is absent.
- **The native move's post-publish chmod is best-effort like its peers.** A
  chmod failure after a cross-filesystem copy no longer fails the move —
  matching the shell agent and the native rename path.
- **An idle shell agent no longer accumulates zombie children after a
  cancel.** `wait` returns early when the USR1 cancel trap fires mid-reap —
  even when `CURRENT_PID` is already clear and there is nothing left to
  cancel — so a reader or killer subshell could stay in the agent's table as
  `Z sh` until the next request happened to reap it. The post-command reaps
  now retry through the interruption; the dispatch wait itself is untouched,
  because that interruption IS the cancellation. Found by the soak test's
  idle-children assertion flaking inside the coverage gate.
- **The editor child's environment folds case on the `DSH_` prefix like the
  host.** The host's `scrubbedParentEnv` drops a lowercase `dsh_*` entry too
  (Windows environment names are case-insensitive); the copy `open-in-app`
  applied to the editor child was case-sensitive, so a managed name could
  reach VS Code. Found by the new environment-scrub audit against the real
  harness tree; red-before-green test included.
- **The clean-VM first-run harness would have failed for the wrong reason.**
  `scripts/win11-vm/provision-in-vm.ps1` installed `@deepseek-ai/dsh@alpha`,
  whose current build (`0.3.0-alpha.1`) is *below* the plugin's
  `engines.dsh` floor (`>=0.3.0-rc.1`); the run would have stopped at
  `incompatible-version`, and the README called that "a compatibility fact".
  The guest now installs npm `latest` (which has satisfied the floor since
  `0.3.0-rc.3`), the README says why, and it no longer claims the clock stops
  at a session's first command — the harness ends at doctor `ready`; the
  first model command needs a credential a clean machine does not have and
  stays with the first-use record template.

### Documentation

- **LIMITATIONS declares non-UTF-8 file names unaddressable.** Issue #156:
  the wire protocol is already byte-transparent — every payload is base64 —
  so the boundary is not the agents but the host decoding `list`/`realpath`
  payloads as UTF-8 and the `\\wsl.localhost` UNC namespace itself, which
  cannot represent such names. That is the same class as the documented
  backslash limitation, and the survey of how VS Code Remote and similar
  products handle it says recording the boundary is the standard answer
  when the target namespace cannot express the data.
- **The eleven master-only upgrade guides are reviewed, and the next pin bump
  has a checklist.** Read against this plugin's sources on 2026-12-18: ten
  touch no plugin surface (model catalog and image defaults, the three fork
  changes, the per-Session allowed-host list, the exec-host bundle's
  workspace change, `session/page`, the testkit register and the chat
  snapshot); `exec-host-policy-rename` has been served since 0.39.0; and
  `workflow-ralph-removal` is the one that changes `preset-wsl` — master
  dissolves the `delegation` group, drops `workflow-ptc` / `tool-workflow`
  and adds `progress-updates`, which makes the sandbox's `ptc-runtime`
  refusal dead code at the bump. All eleven enter
  `REVIEWED_UPGRADE_GUIDES` (17/17 against master, zero unreviewed under
  `--strict-upgrades`), the verdicts are in PEER-PARITY's next-line review,
  and `docs/superpowers/plans/2026-12-18-next-line-prep.md` is the
  step-by-step for the day the pins move. No pin changes here.
- **Adoption gets a public-data snapshot, still with no telemetry.** `pnpm run
  adoption:snapshot` (`scripts/adoption-snapshot.mjs`) reads the npm
  downloads API — last week, last month, and the `latest` version's share of
  the month — and appends one dated row to `docs/superpowers/adoption.md`,
  idempotent per day; a failed fetch exits 1 and writes nothing. The count is
  registry fetches (CI and mirrors included), so the log is for trends and
  release pick-up, never a user count. First row, 2026-12-18: 3 878 last
  week, 9 143 last month, `0.39.0` published the same day with no bucket yet.
  The registry's `next` dist-tag still points at the plugin's own
  `0.26.3-rc.0` from 2026-11-17; the maintainer removed the tag on
  2026-12-18 (the registry now carries `latest` and `legacy` only).
- **A release gains a security statement review, with one mechanical guard.**
  RELEASING §3 now carries a five-point list to run once per release before
  the tag: `enforcement` is still `partial` in code and prose; the isolation
  claims match the latest `probe:sandbox` run; the `denyReads` residuals stay
  written down in LIMITATIONS; the confinement keys agree across the four
  rows; SECURITY.md names the line being released. MIGRATION's gate table has
  the row. The one scriptable part is new: `lint:docs` **R10** fails an
  isolation overclaim ("full isolation", "完全隔离", "air-gapped", …) that
  sits in a sentence without a negation or a refusal — the sandbox reports
  `enforcement: partial`, and a sentence that forgets the "not" is a claim
  nobody probed. The guard is red on an injected overclaim and green on the
  current tree, whose existing mentions are all negations.
- **The three execution backends are mapped side by side.** `docs/BACKEND-PARITY.md`
  is the inside-the-plugin counterpart of PEER-PARITY: the native resident, the
  shell resident and the one-shot `wsl.exe --exec` path, one row per behavior
  with the differential or per-backend evidence behind it, the four
  divergences LIMITATIONS owns, and the gaps that have no test. One structural
  fact it records: the confined write resident starts the *shell* script under
  bwrap and never the native binary, so every kernel-enforced mutation goes
  through the shell agent whatever `agentBackend` says — the concrete reason
  shell retirement stays "not planned" (ROADMAP now says so). The declared
  stdin difference is now asserted as a difference in
  `test/agent-parity.test.mjs` (`a\0b\n` verbatim from native, `ab` from the
  shell), so a fix on either side moves a test.
- **The non-root probe path has real-run evidence, and three "not re-checked
  on the `0.3.0` line" statements are settled.** The hosted Cloud WSL Gate
  runs the suite as the distro's root user (#88), so the ordinary-user path —
  unprivileged user namespaces, the user systemd manager and its linger —
  had no run behind it. On 2026-12-18 the ordinary user `andy` ran
  `pnpm run probe:session-sandbox` (11/11) and `pnpm run probe:sandbox`
  (42/42) outside the DSH sandbox on the development machine; the record is
  `docs/superpowers/probe-runs/2026-12-18-non-root-probes.md`, and LIMITATIONS
  and the MIGRATION gate table cite it without letting the hosted gate claim
  more than it does. Against the `0.3.0-rc.4` release commit a source read
  confirms that closing a session view still does not dispose an agent (the
  host controller has no close method; an archive with `stopActivity` stops
  work without disposing), that no notice / banner / toast seam exists by
  name, and that `ui-theme.terminalFontFamily` is still the terminal font
  setting — each stated as what it is: a read or a name search, not a runtime
  measurement.
- **Four upstream seams gain a real-tree audit, and the editor-child scrub
  folds case like the host.** `scripts/check-upstream-contract.mjs` grows
  from nine audits to thirteen. The new ones read a harness checkout for
  seams that until now had only mocked unit tests, which cannot see upstream
  drift: the `sessionController.agents.createSession(request)` frame that
  `auto-preset` wraps (10); the `scrubbedParentEnv` rule `open-in-app` mirrors
  (11); the execution-host selection `wsl_doctor` reads through two shapes
  (12); and the `LocalFileReferenceService` contract `file-reference-wsl`
  subclasses (13). Run against the real tree, audit 11 was red on the plugin
  side: the host drops a lowercase `dsh_*` entry (`key.toUpperCase()`), the
  copy did not, so a managed name could reach the editor child — fixed in
  `launchEnvironment`, with the red-before-green test. The registry
  `docs/UPSTREAM-SEAMS.md` lists every seam with its detector and separates
  the thirteen audited seams from the twelve detected only at runtime, by a
  real-peer test or by a probe; `lint:docs` gained **R9** so an audit without
  a row, a `UPSTREAM-*.md` record outside the registry, a named file that
  does not exist, or a row without a detector fails `pnpm test`.
- **Six stale claims about the DSH peer line are corrected, and `lint:docs`
  now catches the class.** The `@` completion section of LIMITATIONS still
  said references walk the 9p share, although the `file-reference-wsl`
  service-level provider has served WSL workspaces since 0.38.1; it now
  describes the provider, its mirrored index semantics and the disabled
  `file-reference-local` row (likewise in the seam index of
  `docs/upstream/promotion-pack.md` and `promotion-map.md`, and in the
  Remote-SSH design's `@` note). The README install row said npm `latest` is
  still `0.2.2-rc.5` and recommended `@alpha`; on 2026-12-18 `latest` is
  `0.3.0-rc.3` (it satisfies the floor) and the `@alpha` build
  (`0.3.0-alpha.1`) is **below** it. Three LIMITATIONS statements that named
  `0.2.x` as the current harness ("no notice seam in DSH 0.2.1", the terminal
  font on `0.2.2-rc.2`, agent disposal measured through `0.2.2-rc.5`) now say
  what was measured where, and that the `0.3.0` line has not been re-checked.
  `scripts/check-doc-consistency.mjs` gained **R8**: a DSH version literal
  (any prerelease tag, or a stable version right after DSH/dsh/Harness) must
  sit on the `engines.dsh` floor's `major.minor` line unless its paragraph is
  visibly a record (says historical/历史, carries a date, or pins a commit).
  Against the pre-fix tree R8 reports exactly these ten lines; after the fix,
  zero.

## [0.39.0] - 2026-12-18

This release makes WSL mode on native Windows folders an explicit opt-in,
restores native drive paths from WSL-routed Windows workspaces, and follows
DSH `0.3.0-rc.4`.

### Changed

- **Remote WSL wizard lists installed host distros instead of free text.**
  The distro field loads `distros` from `GET /api/wsl-env/status` (installed
  user distros, no doctor run) and renders a select, auto-selecting the first
  when the previous value is unavailable. Loading disables creation; read
  failure shows Retry, and an empty list explains no installed distros were
  found rather than silently offering `ubuntu`. Localized in English/Chinese.
- **Remote WSL page explains what the mode calls.** A concise notice below
  the page heading states that this mode calls DSH's native execution-host and
  tool capabilities, while the plugin connects WSL, prepares the runtime and
  adds experimental bridges. English and Chinese copy are provided; no
  internal host/preset/V8 terminology is shown to ordinary users.
- **Remote wizard recovery decisions are independently tested.**
  Placeholder path normalization/existing-workspace lookup and rollback
  selection (delete a newly created workspace, archive the new session under a
  pre-existing workspace, report rollback failure) now live in a pure client
  module with regression tests and are used by the wizard.
- **The dev pins follow DSH `0.3.0-rc.4`.** The sixteen `dsh-*`
  `devDependencies` and the `pnpm-workspace.yaml` override list moved to
  `0.3.0-rc.4`; the vendor pins and the `>=0.3.0-rc.1` peer floors and
  `engines.dsh` stay unchanged. The release is four commits past rc.3: all
  450 changed manifests differ only in their version, and the only runtime
  changes are `dsh-tool-bash` accepting an omitted `description` at execution
  time and the terminal card model using recorded `meta.cwd` to classify
  description-less bash calls. This plugin reads neither surface directly,
  and `bash-local`, `fs-local`, `dsh-util-file-operations`, `dsh-exec-host`
  and `standard.patch.yml` are unchanged, so no source adaptation was needed.
  The preset snapshot is now
  `test/fixtures/standard.patch.dsh-0.3.0-rc.4.yml`; no new upgrade guides
  ship in this tag. See `docs/PEER-PARITY.md`.
- **`wsl_doctor` accepts both execution-host policy service shapes.** It
  reads the master `execHostPolicy.currentHost(session)` result
  (`{ kind: "exec-host", id, cwd }`) when that service is mounted and keeps
  the rc.4 `toolExecHosts.selectionOf(session)` `{ host }` path as the
  fallback, so the upcoming upstream rename does not silently drop the
  selected-host tool-surface warning or the selected distro resolution.
- **`preset:sync --write` regenerates `preset-wsl` and refuses unverified
  output.** The script renders the upstream standard preset rows with the
  plugin's realm wrapper, own rows and comments intact, then parses the
  result and writes it only when `parityDiffs` is empty. The weekly
  upstream-contract canary now also runs `--strict-upgrades`, so an
  unreviewed upgrade guide is reported as a failure alongside preset drift.

### Fixed

- **Native “Open in app” receives Windows drive paths for Windows-native
  workspaces opened in the WSL preset.** `WslFileSystem.resolve` maps
  `C:\...` to `/mnt/c/...` and its internal `targetKey` is the distro UNC
  `\\wsl.localhost\<distro>\mnt\c\...`; the inherited `processPath` returned
  that UNC to host consumers, so tool results, presented files and the native
  open route sent `\\wsl.localhost\...\mnt\c\...` instead of `C:\...`, and
  `processPathFromHostPath` could not close the `verifyDesktopPath` round
  trip. `WslFileSystem` and `WslRoutingFileSystem` now restore `/mnt/<drive>`
  targets to their native drive spelling via `linuxMountToWindows` (and
  normalize the UNC alias in `processPathFromHostPath`); the internal
  `targetKey` stays UNC for substrate I/O. Covers preview, deliverables and
  native open-in-app on Windows-native workspaces; distro-owned UNC paths keep
  their existing spelling. Pinned by `test/paths.test.mjs` and
  `test/fs-routing.test.mjs`.
- **WSL mode on a native Windows folder now requires a prominent explicit
  consent; the safe default is the host preset.** With `agent-preset-registry`
  `selectedDefault: wsl`, the registry's `defaultId` is `wsl`; the old
  `auto-preset` guard only added WSL to distro folders and passed an omitted
  request through for `C:\...` folders, so a new aivspw session mounted the WSL
  environment and its external-tool opening failed. The client now intercepts
  both session creation and manual WSL-preset selection on a native Windows
  path and shows a blocking amber alert dialog. The WSL button stays disabled
  until the operator ticks the acknowledgement box; the primary button,
  Escape, and the backdrop choose the recommended native preset. Only the
  explicit acknowledgement writes the folder to the new volatile
  `auto-preset.wslWindowsWorkspaces` allowlist, which the host honors and which
  can be revoked in Settings. Without an entry, creation and the live-session
  sweep still rewrite `wsl` to the host preset and respect the registry's
  lock/retry rules; explicit non-WSL choices are kept. Pinned by
  `test/preset-consent.test.mjs` and new `test/auto-preset.test.mjs` cases.

## [0.38.4] - 2026-12-17

This patch release follows DSH `0.3.0-rc.3` and keeps Chat sessions free of
the WSL working-directory prompt.

### Changed

- **The dev pins follow DSH `0.3.0-rc.3`.** The sixteen `dsh-*`
  `devDependencies`, the vendor pins (`cordis` 4.2.1, `cordis-plugin-include`
  and `cordis-plugin-loader` 1.2.1, `schemastery` 3.20.1) and the
  `pnpm-workspace.yaml` override list moved to the `0.3.0-rc.3` line; the
  peer floors and `engines.dsh` stay `>=0.3.0-rc.1`. The line between
  `dsh-v0.3.0-rc.2` and `dsh-v0.3.0-rc.3` is 98 commits (84 non-merge),
  almost all in Computer Use, user questions/approval, and the Chat preset
  and native tool registry. The sixteen packages this plugin reads have no
  `src/` or manifest changes beyond their version strings, and the vendor
  packages only move their package versions. The `standard.patch.yml` preset
  is byte-identical to the rc.2 snapshot, so `preset-wsl` needed no
  regeneration; the fixture is `standard.patch.dsh-0.3.0-rc.3.yml`. The three
  new rc.2-line upgrade guides (`chat-tools`, `computer-use-skill`,
  `cua-default-enabled`) join `REVIEWED_UPGRADE_GUIDES`, and three stale
  slugs no longer present upstream are removed. Upstream now enables
  Computer Use by default and limits Chat to web tools without optional
  runtime context; this plugin sets none of those rows. See
  `docs/PEER-PARITY.md`.

### Fixed

- **WSL Chat sessions no longer get a forced working-directory context.**
  `wsl-cwd-prompt` registered a `required: true` session-scoped
  `working-directory:current` for every WSL UNC agent. DSH `0.3.0-rc.3` makes
  that context optional in Chat and suppresses optional runtime context
  there, but the plugin's narrower required entry overrode it — including
  after a blank Session switched presets, because the registration persists
  in the agent's scope. The entry now renders empty while the live preset is
  `chat` (reading the preset registry first and the Session header as the
  fallback), so the renderer drops it there while standard, WSL and minimal
  presets keep the POSIX working-directory spelling. Pinned by
  `test/cwd-prompt.test.mjs`.

## [0.38.3] - 2026-12-16

This patch release removes a settings read storm that delayed DSH startup and
fixes `wsl_doctor` on a real mounted context.

### Changed

- **The dev pins follow DSH `0.3.0-rc.2`.** The sixteen `dsh-*`
  `devDependencies` and the `pnpm-workspace.yaml` override list moved to the
  `0.3.0-rc.2` npm line. The seam packages this plugin reads are unchanged
  between `dsh-v0.3.0-rc.1` and `dsh-v0.3.0-rc.2`: `bash-local`, `fs-local`,
  `fs-patch`, `fs`, `subprocess*`, `sandbox*`, `file-reference*`,
  `host-directory-picker`, `skill-filesystem` and `llm` have zero `src/`
  changes; `dsh-tools/src/contracts.ts` and
  `dsh-subprocess-local/src/index.ts` each rename one comment link, and
  `dsh-exec-host/lib/daemon.js` changes its banner version only (protocol
  1.0, capabilities `[]`). `check:upstream` passes against an rc.2 tree with
  zero errors: the `spawnSpec` seam is still private at arity 4, the four
  fsio exports stand, the nine `host: 'bound'` tools still route, and the
  standard preset is byte-identical to the rc.1 snapshot, which is replaced by
  `test/fixtures/standard.patch.dsh-0.3.0-rc.2.yml`. The release's one
  upgrade guide (`v0.3.0-rc.1/cua-bundle-retired`) retires a bundle this
  plugin never referenced; the four post-rc.2 guides
  (`agent-testing-register`, `cua-native-cleanup`,
  `pi-ai-1-10-model-catalog`, `pi-image-dimensions`) touch no surface it
  uses. All five join `REVIEWED_UPGRADE_GUIDES`. The manifest floor stays
  `>=0.3.0-rc.1` on purpose: the code is identical on both lines, and a
  higher floor would refuse installs that still run rc.1. Recorded in
  `docs/PEER-PARITY.md`.
- **Six upstream note links follow the `dsh-v0.3.0-rc.2` archive move.**
  The release moved `.agents/notes/implemented/*` to `archived/*`; the
  links in `docs/ENVIRONMENT-WSL-REFACTOR.md` and
  `docs/REMOTE-SSH-DESIGN.md` that pointed at the moved notes (404 on
  `master` since the release) now point at `archived/`.

### Fixed

- **DSH startup no longer stalls on repeated settings profile reads.** Every
  mounted plugin row read the locale through `settings.describe()` while
  installing and again synchronously on every `settings/document-updated`
  event. `describe()` reloads and parses the profile patches and emits those
  events from inside that work, so the callbacks re-entered it across rows.
  The locale wiring now reads settings once per process, listens only for the
  `locale` namespace, and coalesces refresh events into one deferred read.
  Measured on the same Windows host, time from desktop process creation to CUA
  runner creation fell from 55.3 s to 15.2 s, and the startup Inspector
  captures no longer contain the plugin's locale stack.
  `test/messages.test.mjs` pins the single initial read, namespace filter and
  coalesced refresh across rows.
- **`wsl_doctor` no longer fails with
  `cannot get property "doctor" without inject`.** The collector resolver
  read the plain `doctor` property after `ctx.get("doctor")` had reported
  the service absent (the `8917d5c` test seam), but a mounted cordis Context
  answers an undeclared service property by throwing, and `doctor` is
  deliberately not injected, so every call on a real profile died at the
  resolver. The property is now read off a plain-object context only;
  a mounted context falls through to the package's own `doctorReport`.
  The unit contexts were plain objects, which is why 24 checks stayed
  green while production failed — found while verifying this plugin on
  `0.3.0-rc.2`, and independent of that release (cordis is byte-identical
  between rc.1 and rc.2). `test/wsl-doctor-tool.test.mjs` pins the
  mounted-context fallback with a context whose `doctor` getter throws.

## [0.38.2] - 2026-12-16

This patch release ships what the unblinded Cloud Desktop gate found on its
first run in three days: a confined shell resident that could die at its
handshake when left to pick a run directory on a read-only runtime dir, and
the hosted probes that had drifted from the profiles #148 introduced.

### Fixed

- **A confined shell resident no longer dies at its handshake when its
  runtime dir is read-only.** Left to pick its own run directory
  (`DSH_AGENT_RUN_DIR` unset), the script chose a candidate with
  `mkdir -p -m 700`, which succeeds on a directory that already exists even
  on a read-only filesystem; a confined profile binds `/run/user` read-only,
  so the resident picked the runtime dir and then failed at `mktemp` with
  EROFS. The candidate test is now writability (`[ -w ]`), with the state dir
  and `/tmp` as the fallbacks. Found when the unblinded Cloud Desktop gate
  ran `substrate.sh` for the first time since #148: the probe's confined
  profile also lacked the private run dir production mounts
  (`AGENT_PRIVATE_RUN_DIR`) and now carries it. `test/agent-run-dir.test.mjs`
  pins the fallback with a mode-555 runtime dir (red on the old script).
- **Hosted probe fixes the unblinded gate surfaced:** `sandbox.sh` no longer
  expects `test -c` to hold for `/run/WSL` — since #148 strict gives the
  interop directory an empty read-only tmpfs, not `/dev/null`, and the `ls -A`
  check is its contract; `electron-doctor.mjs` accepts the gate's
  `DESKTOP_EXE` (a Windows path, translated to its `/mnt` spelling) and the
  cloud workflow hands that path into the closed-app suite as
  `DSH_DESKTOP_EXE`, so the probe runs instead of skipping on the hosted
  Desktop.

### Gates

- **The Cloud Desktop WSL gate is unblinded.** Every run from `118dc87`
  (2026-12-13) to `dd851a1` died at "Build unsigned Windows Desktop" before
  any probe ran: the hosted runner's MSVC moved to 14.52, whose STL
  hard-errors on the `<experimental/coroutine>` include that the pinned
  `dsh-v0.3.0-rc.1`'s `experimental/app-cast` still uses (STL1011). The STL
  guard is a preprocessor macro, which `cl` takes from its `CL` environment
  variable, so the build step now defines it and the cache recipe is bumped to
  2; `test/cloud-wsl-gate.test.mjs` pins both. The real fix remains bumping
  `HARNESS_REF` to a tag that carries upstream's removal of the include (its
  HEAD already has) — MSVC says the option "will be REMOVED SOON". The gate
  is the only leg that runs the real-host probes added this release
  (`electron-doctor`, `peripheral-routes`), so its three blind days are also
  why those probes have no hosted evidence yet.

## [0.38.1] - 2026-12-16

This patch release repairs three defects the new tests found — a shell
agent that left a zombie per cancelled request, `bootstrap.sh --install`
failing on a freshly imported Arch, and the shipped musl agents no longer
reproducing from the pinned recipe — and closes the testing gaps the
2026-12-15 panel outage exposed: fixes must now ship a test that was red
before them, peer reachability is judged transitively and loaded for real,
the panel routes are mounted on a real `Context`, the doctor runs under the
Desktop's Electron, and the workflows and the host's `DELETE` contract are
asserted instead of assumed.

### Gates

- **The host contract behind the panel's `DELETE` is a canary, not a note.**
  The status row registers `DELETE` for the panel's clear action, while the
  upstream `ConnectionFetchMethod` union is typed `'GET' | 'HEAD' | 'POST'`.
  Verified on 2026-12-15: the runtime takes it (`/api` is a prefix route with
  no method allow-list; the shared handler selects by plain
  `methods.has(request.method)`). `scripts/check-upstream-contract.mjs` gained
  a ninth audit, `auditConnectionFetch`, that goes red the day upstream
  enforces the union at registration — a constant typed with
  `ConnectionFetchMethod` and initialized, the type's name in a value
  position, membership dispatch gone, or `/api` no longer a prefix route —
  so the clear action breaks in a canary instead of in a release.
- **The doctor is exercised under the Desktop's Electron, not only under
  Node.** The panel spawns `process.execPath` — Electron with
  `ELECTRON_RUN_AS_NODE=1` — and every test had run the doctor under plain
  Node from a checkout. `test/probe/electron-doctor.mjs` (new to the
  closed-app suite) packs the checkout into an npm layout under the Windows
  temp directory, runs `doctor --quick` under the real Electron against the
  real `wsl.exe`, and requires parity with a Node run of the same layout.
  Measured 2026-12-15: 26 checks, `ready`, identical ids, and the two
  Windows-only legs (`host.disk`, `distro.unc`) `ok` under Electron where a
  distro-side Node reports `info`. Recorded with it: a LINKED pnpm checkout
  over `\\wsl.localhost` cannot be loaded by the host's Electron —
  `node_modules/<dep>` is a symlink into `.pnpm` that a Windows process
  cannot follow across the share — so a linked checkout must be npm-installed
  or live on the Windows filesystem. The packaging check now also executes
  the shipped CLIs and imports under npm's hoisted layout, not only inside
  the package.
- **The workflows are read as YAML and their decisions asserted**
  (`test/workflows.test.mjs`). A publish only after the candidate smoke and
  only on a tag push; a release never cancelled by a newer tag while an
  ordinary CI run is; the red-before job's full history; the vendor check in
  the native job; every action pinned to a commit; every checkout declaring
  `persist-credentials`, kept only by the one job that pushes to the
  repository; a time budget on every job. Its first run found the
  `pages-market.yml` checkout leaving its token behind; fixed.

### Fixed

- **The shell agent no longer leaves a zombie per cancelled request.**
  `cancel_current` armed its TERM-grace killer as `( sleep 3; kill -KILL ) &`
  and never reaped it: the killer exited after its grace and sat as `Z sh`
  under the resident until the next request's `wait` happened to collect it,
  so an idle agent kept one zombie per cancel (four after the soak). It is now
  double-forked — orphaned to PID 1, which reaps it — because it can neither
  be waited for (that stalls the next request by up to the grace) nor killed
  when a new request arrives (a cancelled command that ignores TERM still
  needs it). Found by `test/agent-soak.test.mjs`, the new soak: a 32-deep
  pipeline of EXEC / FS / FSB / write-delete / timed-out EXEC frames with an
  abandoned `sleep 30` cancel every ten frames and a host-style restart in
  the middle, against the shell agent and the native binary alike; it
  requires a stable fd table, an unchanged run dir and work tree, no scope of
  its own, and — strictly, with no further request — an empty child list
  after the flood. Measured at 120 frames (~21 s): fds 4→4 and 3→3.
- **`bootstrap.sh --install` works on a fresh Arch.** The pacman branch ran
  `pacman -S --noconfirm --needed …` without `-Sy`, so on an imported Arch
  WSL image or a container — an empty package database — it failed with
  "target not found: bubblewrap" and exit 1: the repair path broken on the
  family it claims. `bootstrap-import.sh` had the right form. Found by the
  new `--install` leg of `test/agent-container.mjs`, which now executes the
  script for real in all five distro containers through a `wsl.exe` shim.
  `bootstrap-import.sh` also initializes `header` before its candidate loop,
  so a tarball with no ELF candidate reaches the "unknown ELF machine"
  message instead of dying on `set -u`.
- **The shipped operator scripts have executing tests**
  (`test/shipped-scripts.test.mjs`): `bash -n` over every shell script under
  `scripts/` and `test/probe/` (36 files, none parsed anywhere before);
  `open-wsl-vscode.ps1` through PowerShell's own parser via the WSL interop
  — with `$ErrorActionPreference = 'Stop'`, without which a parse error
  exits 0 — plus its two argument-refusal branches; `diagnose.sh` producing a
  schemaVersion 2 report and refusing `--fix`/`--install` with exit 2; and
  `bootstrap-import.sh`'s argument gate and pre-import refusals, stopping
  before the first side effect.
- **A read-only real-host probe for the peripheral routes**
  (`test/probe/peripheral-routes.mjs`, wired into the cloud gate next to
  `web-ui-smoke` with the same launch URL): the plugin-update GET equals the
  checkout's version, `policy?detect=1` answers with real presets and paths,
  `open-in-app` refuses every malformed request before its launch seam (the
  real "open VS Code" path is deliberately not driven), and `@` references
  traverse through the real shell agent — list, byte-exact read, and a
  missing path answered as null instead of a hang. Without a launch token
  the route steps SKIP (the host's auth contract) and exit 0. Found on the
  way: the open-in-app route answers `GET` with 404, not 405 — the host's
  dispatcher rejects an unregistered method before the handler runs.
- **A skipped check no longer exits 1 on the Windows CI leg.** Four
  script-style suites closed with `if (tally.passed < checks.length)
  process.exitCode = 1`, which ignored the skip count: on Windows, where the
  `#!/bin/sh` fake is skipped, a clean "5 checks pass (1 skipped)" exited 1,
  and the Windows unit job was red on every push from 0.37.1 to 0.38.0 while
  nothing had failed. `test/skip.mjs` now owns the exit code
  (`exitCodeFor`: a skip is a verdict, only a check that neither passed nor
  skipped fails), and `test/skip.test.mjs` pins the contract and refuses the
  bare comparison anywhere in the suite.

- **The shipped musl agents reproduce from the pinned recipe again.** The
  `native packages` CI job had been red on every push from 0.37.1 through
  0.38.0: the committed `dsh-wsl-agent` binaries were rebuilt from a Cargo
  registry mirror, and the registry source directory carries its index hash
  into the binary through panic locations — `mirrors.ustc.edu.cn-<hash>` on a
  mirrored machine, `index.crates.io-<hash>` on the runner — where no
  `--remap-path-prefix` can reach. The crate now builds from a committed
  vendor directory (`.cargo/config.toml`, `agent/native/crate/vendor/`,
  stored byte for byte), which the `$PWD=/build` remap covers completely and
  which no mirror can change. `scripts/native-rebuild.sh` regenerates the
  directory and refuses to build when it is out of step with `Cargo.lock`,
  the CI job verifies the same before building, and `cargo install` runs from
  `$HOME` so the source replacement cannot hide a tool. Both agents were
  rebuilt with the pinned toolchain (rust 1.99.1 + rust-src, cargo-zigbuild
  0.24.1, Zig 0.17.1), pass the 46-check native suite (x86_64 natively,
  aarch64 under qemu), and reproduce byte for byte across build directories.

## [0.38.0] - 2026-12-15

This release hardens the standalone doctor, the confined launch path and the
shell agent against host-side substitution, aligns the shell and native
agents, surfaces filesystem and lifecycle errors the peer can understand, and
adds gates that answer the question the 2026-12-15 panel outage left open:
would the tests a fix brought along have caught the bug? Every `fix:` commit
must now ship a test that is red on its parent, peer reachability is judged
transitively and loaded for real in a zero-peer directory, and the panel
routes are mounted on a real `Context` with the doctor subprocess reached
end to end.

### Security

- **`wsl_doctor` can no longer be pointed at a host option.** The `distro`
  argument travels as `--distro <name>` and is validated as a plain distro
  token before any subprocess starts; the doctor's `.mjs` transport seam only
  arms under `DSH_WSL_DOCTOR_SEAM=1` (#148).
- **The shell agent's private run directory left the shared `/tmp`.** The
  script snapshot its filesystem workers execute, their argv files and the
  staging pointer now live under the user's runtime/state directory (a
  private tmpfs inside a confined resident), and every worker re-verifies its
  snapshot's digest before running; the staging pointer is shape-checked
  before any `rm -rf` (#148).
- **A per-command confined launch applies its environment inside bwrap** (as
  `--setenv`) instead of through an `env` prefix that ran outside the
  namespace, where a forwarded `PATH`/`LD_PRELOAD` could substitute the
  program that builds the sandbox; the resident path forwards exactly the
  names the one-shot path's `WSLENV` admits (#148).
- **The interop and drive masks are read-only tmpfses**, and `/run/WSL` is
  masked only when the distro has it (the probe reports it), so a strict
  profile no longer fails to start on an interop-disabled distro (#148).
- **One-shot launches always name `WSLENV`** — empty when nothing is
  forwarded — so the host's own list never imports its secrets (#148).
- **`rg --pre`, `--hostname-bin` and `--config-path` are refused** on the
  routed search, and `rg -e --` no longer reads `--` as the terminator
  (#148).
- **Scratch binds are narrow:** only below `/tmp`, `/var/tmp`, `/dev/shm` or
  a `/mnt/<drive>` directory, never an area root, never another distro's UNC,
  and never in a `read-only` profile; a foreign-distro UNC argument is left
  untranslated (#148).
- **The native agent cache moved to `~/.local/lib/dsh-wsl/agent/`** (outside
  the one-click `~/.cache` writable root); the binary lands as a non-executable
  temp file, is verified, then moved into place; the copy has a deadline and
  an empty answer is not cached forever (#148).
- **Doctor quoting:** paths interpolated into `sh -c` are single-quoted, the
  smoke temp dir is shape-checked before `rm -rf`, `USERPROFILE` is refused
  when it carries a cmd metacharacter, and `--redact` now also matches the
  JSON-escaped spelling of every home (#148).

### Fixed

- **Shell agent:** the output capture reads at most `maxout + 1` BYTES
  (`iflag=count_bytes`), so line-buffered output is no longer cut short
  while reported untruncated; a failed argv decode consumes the frame's
  stdin line; `cd --` and silenced stdout for the request cwd; `foo..bar`
  is an ordinary name for `realpath`; staging names are cut to 64 bytes on a
  UTF-8 boundary like the native agent (#149).
- **Native agent:** frame item counts are capped before any reservation,
  `EXEC`/`FS`/`FSB` payloads decode strictly, `SETENV` validates its name,
  `read` fills the window across short reads and retries `EINTR`, and a
  poisoned lock no longer cascades. `cargo test` now runs in CI, the release
  gates and `native:rebuild` (#149, #152).
- **Stale session scopes:** the sweep and the doctor report count the
  `environment-wsl` daemon as a live owner, and both run under a `degraded`
  user manager (#149).
- **Lifecycle:** the daemon/Node/ripgrep staging promises are no longer bound
  to the first caller's abort; the stdin copy handles `EPIPE`, has a deadline
  and bounded capture; the archive download is bounded; the doctor collector
  escalates to `SIGKILL` and stops buffering past the cap; the watcher uses a
  `mktemp -d` state dir, kills its heartbeat first and exits when the host
  stops reading; `collectedAgentExec` treats a `0` cap as unbounded and
  releases a cancelled `waitForExit`; `FSB` frames relabel and replay
  read-only batches (#149).
- **Filesystem contract:** `streamText` errors raised during iteration,
  `resolve`/`lstat`/`checkedTarget`/`watch` translation failures and a
  cancelled batch all surface as the peer's `FsError` dialect; `lstat` reads
  host-joined spellings; Linux paths behind a UNC stay case-sensitive in
  world-key comparisons; a move into a Windows drive path reaches the
  substrate as the distro's `/mnt` spelling; `shell-env` and the auto-preset
  wrapper respect teardown (#150).
- **Policy card:** opening the sidebar no longer boots a stopped distro to
  detect caches; probe answers are sequenced and dropped when superseded;
  custom paths no longer wear the missing mark; a partially configured preset
  stays removable; the directory flow's disposers ride the plugin lifetime
  (#151).
- **Doctor:** profile patch scanning parses YAML instead of matching regular
  expressions; the duplicate `runtime.scopes` row and the inverted sandbox
  retry condition are fixed (#151).
- **Gates:** a scoped coverage allowlist entry is policed on its own floors
  and must be measured; `test/style.mjs` reads the LAST suffix (`.ts`, `.rs`,
  `.test.mjs`, `.patch.yml` are checked now); `client/**` triggers the cloud
  gate; three bilingual doc pairs joined the consistency gate (#152).
- **Red-before gate:** every `fix:` commit in a pull request must ship at
  least one test that is red on its parent and green on itself. The gate
  (`scripts/assert-red-before.mjs`, CI job `red-before`) checks the parent
  out into a throwaway worktree with the same `node_modules`, overlays the
  commit's `test/` paths and runs each candidate on both sides; a test that
  is red on both sides is reported as an error and never counted as a
  catcher. It exists because the panel detection outage above passed every
  gate: the fix's tests had never been run against the broken parent.
- **Peer layering is transitive, and the peer-free set is loaded for real.**
  The layering rule only matched `import … from` on a module's own lines, so
  the three re-export facades (`fs.ts`, `shell.ts`, `index.ts`) and
  `wsl-doctor-command.ts` (which borrows the digest from the tool module)
  were classified as core while reaching a peer one hop away — the same
  shape as the outage, one import away from repeating it. Reachability now
  follows imports and re-exports transitively through the shared
  `scripts/peer-graph.mjs`, the four modules are listed as the layer they
  are, and the packaging check imports every peer-free `lib/*.js` in the
  isolated zero-peer directory so the real loader confirms the analyser.
- **The panel routes' mount layer is exercised on a real cordis `Context`.**
  `test/mount-contract.test.mjs` calls the `status`, `policy` and
  `plugin-update` rows' `apply()` through `ctx.inject(["connection"])` with a
  `connection` service that follows the host's registry contract, dispatches
  by the registered path and method (never a hand-written pathname test), and
  reaches the real doctor subprocess through a `PATH`-staged `wsl.exe`
  wrapper — no stubbed handler options. Breaking the registered path or the
  `connection.fetch.register` call turns it red. The same file records the
  verified fate of the status row's `DELETE` under the host's `/api` channel.

## [0.37.1] - 2026-12-15

This patch release fixes live plugin upgrades failing during enable when an
active WSL session keeps the previous release's modules cached.

### Fixed

- **Live plugin upgrades survive a retained old WSL session.** An active WSL
  preset can keep the previous release's modules in the host's module cache;
  new modules that imported exports added to `writable-roots.js` and
  `sandbox-route.js` failed to link (`does not provide an export named ...`),
  so enable failed and the update rolled back. The live-root registration and
  sandbox provenance APIs now live in new modules instead of adding exports to
  modules the old release already loaded, and an export-baseline test guards
  the upgrade rule.

## [0.37.0] - 2026-12-15

This release hardens long-lived agents and runtime lifecycle boundaries, closes
a worktree-grant privilege gap, and replaces more hand-written parsing with
maintained libraries.

### Changed

- **Runtime dependencies are now `yaml` and `semver` for the policy editor,
  profile helper and doctor parsers.** The policy/profile YAML editor preserves
  comments, flow lists and block mappings without corrupting YAML; doctor keeps
  its tolerant parsing and prerelease/range semantics. After upgrading on
  Windows, rerun `pnpm run sync:windows` so its runtime mirror includes the new
  dependencies (the sync copies them and content-verifies the copy).
- **The native agent uses `base64`, `sha2` and `rustix` instead of hand-written
  codecs, SHA-256 and libc FFI.** `Cargo.lock` is committed and rebuilds run
  with `--locked` and a normalized Cargo home path; both shipped musl agents and
  `agent/native/SHASUMS256.txt` were rebuilt.
- **Developer gates use maintained libraries and automatic discovery.** Unit
  and coverage scripts auto-discover `test/*.test.mjs`; `profile-preset` and
  `doctor` CLI parsing uses `node:util.parseArgs`; Markdown links are extracted
  with `mdast`; coverage is read from Node's `lcov` reporter with `lcov-parse`;
  TypeScript hygiene runs through ESLint and `typescript-eslint`. Shared YAML
  row scanners now live in `scripts/yaml-scan.mjs` (included in the package).

### Fixed

- **Agent leases now measure idle time since the last host activity, not a
  fixed lifetime.** Continuous PING traffic or a long-running request no longer
  lets the shell or native agent exit underneath a live host.
- **Shell FS workers execute a private startup snapshot of the verified agent
  script.** Replacing or deleting the source script during a session no longer
  changes the code a worker runs or defeats the HELLO digest.
- **Native FS deadlines are enforced through blocking edge cases.** Expired
  operations are refused after completion, huge timeout arguments are clamped,
  timed reads and cross-filesystem moves open non-blocking and reject FIFO
  sources, and no-replace moves fall back to copy on `EXDEV`.
- **Lifecycle races are closed.** Status refreshes after clear run against a new
  epoch; update-check state is per owning row and old disposers cannot clear a
  replacement's fact or join its registry read; auto-preset wrappers unwind in
  the right order; `distro: "default"` pins are enforced for routed sandbox
  spawns as well.
- **Additional runtime hardening from the review pass.** Workspace roots are
  validated before `wsl-fs` session-runtime binds; aborted agent requests settle
  when a transport exits during final-answer grace; FS workers run in their own
  process group; explicit distro pins cover sandbox, git and search spawns;
  status mutations require JSON and invalidate in-flight commits; update-check
  and auto-preset hot reload state, cwd-failed EXEC framing, and move destination
  guards before publish are fixed.
- **Deny-reads non-ASCII refusals now report a distinct `unicode` reason** with
  an accurate remedy instead of being grouped with unverified mounts.

### Security

- **Worktree auto-grants check row-level `writableRoots` and
  `writableRootsByDistro`.** If an operator-configured root already covers the
  shared Git directory, `wsl-worktree-grants` adds no automatic grant, so a
  session cannot use an existing writable root to forge worktree pointer files.
  The registry follows mounted-row lifetime and per-distro overrides.

## [0.36.0] - 2026-12-14

This release follows DSH `0.3.0-rc.1` and makes a WSL distro a first-class
execution host: managed Node bootstrap, the official host-picker example, a
pinned execution-host tool contract, and doctor coverage for the narrower
Layer B tool surface.

### Changed

- **The optional WSL execution-host providers follow DSH 0.3.0-alpha.1's
  environment → execution-host rename.** `environment-wsl` and
  `environment-wsl-config` now inject `ctx.execHosts` and run
  `@deepseek-ai/dsh-exec-host/daemon.js` (was
  `@deepseek-ai/dsh-environment/daemon.js`); the daemon banner, the
  `environment-watch` service lookup and the doctor detail text moved with
  them, so the providers no longer wait on a service the host no longer
  registers. The optional peer is now `@deepseek-ai/dsh-exec-host`, first
  published in `0.3.0-alpha.1`, and the dev pins plus the standard-preset
  snapshot moved to the `0.3.0-alpha.1` line; the peer floor at that point stayed
  `>=0.2.3-alpha.3`. Recorded in `docs/PEER-PARITY.md` and pinned by
  `test/environment-wsl.test.mjs`.
- **The pins and floors follow DSH 0.3.0-rc.1.** `devDependencies`, the
  `dsh-*` peer floors and `engines.dsh` moved to `0.3.0-rc.1`;
  `cordis@4.2.0` and `schemastery@3.20.0` replace their alpha pins. The two
  tags' seam packages (`bash-local`, `fs-local`, `fs-patch`, `fs`,
  `subprocess*`, `sandbox*`, `exec-host`) are source-identical, and the
  standard preset did not change, so no runtime `src/` adaptation was
  required. The snapshot is now
  `test/fixtures/standard.patch.dsh-0.3.0-rc.1.yml`; the analysis is recorded
  in `docs/PEER-PARITY.md`.
- **The working-directory prompt survives DSH 0.3.0's required context row.**
  `working-directory-context` (added in `0.3.0-alpha.1`) overwrites
  `working-directory:current` from an outermost `system-prompt/assemble`
  listener after its own `next()`. The plugin's defense listener is now
  registered with `prepend: true` and rewrites the final assembly, so a WSL
  session keeps its POSIX path instead of the host UNC spelling in the system
  prompt; a selected execution host's directory also wins over the local cwd
  in both the working-directory and sandbox-policy entries. Pinned by
  `test/cwd-prompt.test.mjs` and documented in
  `docs/UPSTREAM-PROMPT-ADAPTERS.md`.
- **`ctx.sandbox.describe()` no longer names one world's backend for both.**
  `WslSandboxProvider` overrides the new `0.3.0-alpha.1` hook to return
  `undefined`: a policy-less description cannot choose between the host
  platform chain and distro-side `bwrap`, and the inherited local answer
  (`windows-acl` on this host) would be wrong for a distro call.
- **The WSL execution host bootstraps Node and can appear in the official
  host picker.** When a distro's Node is missing or outside
  `^24.22.3 || >=26.13.1`, `environment-wsl` installs the execution-host
  release's pinned Node 24.22.3 into
  `~/.cache/dsh-wsl/environment/node/`, verifying the upstream SHA-256 and
  falling back to a host download + distro upload when the distro cannot reach
  the network. `bootstrapNode: false` restores the old fail-closed behavior.
  `examples/exec-host-wsl.cordis.patch.yml` composes `exec-host` +
  `environment-wsl-config` + `tool-exec-host` + `client-ui-exec-host` so a WSL
  distro is selectable in the New Session host option. Pinned by
  `test/environment-wsl.test.mjs`.
- **The execution-host tool surface is audited and pinned.** Upstream
  `tool-exec-host` moves only `host: 'bound'` tools: bash, read, write, edit,
  apply_patch, read_image, glob, grep and run_code. `document_*`, `present` and
  `lsp` stay local-only and fail with `HOST_UNSUPPORTED` while a WSL host is
  selected, so the guide now separates the full Layer A surface from the
  host-bound Layer B loop. Leg 8 of `check:upstream` reads each bound tool's
  source and fails if the declaration disappears; see
  `docs/EXEC-HOST-TOOLS.md`.
- **`wsl_doctor` reports a narrowed tool surface on a selected WSL host.**
  When the Session's `toolExecHosts` selection is a confined WSL handle and
  local-only tools are registered, the report gains a
  `exec-host.tool-surface` warning naming the affected tools
  (`document_*`, `present`, `lsp`, `pwsh`) and the two remedies: switch to the
  local host, or use the `preset-wsl` Layer A path. Pinned by
  `test/wsl-doctor-tool.test.mjs`.
- **`wsl_doctor` resolves the distro from a selected WSL execution host.**
  With a local (non-UNC) workspace, the tool now falls back to the Session's
  `toolExecHosts` selection: a default `wsl-<distro>` handle or the host's
  display name supplies the doctor distro, so the `exec-host.tool-surface`
  guard is reachable without an explicit `distro` argument. A custom label
  that cannot name a distro still asks for `distro` explicitly.

## [0.35.1] - 2026-12-10

### Fixed

- **Native policy dropdowns stay readable across app and system themes.**
  Policy option rows now carry explicit foreground and background colors from
  the host palette. This keeps them readable when the Desktop host's
  `color-scheme` disagrees with the app theme, including both light and dark
  theme fallbacks. Pinned in `test/browser/e2e.test.mjs`.
- **A locked preset refusal no longer claims the session runs Windows.** A
  profile-layer reload — the model picker and the settings page both rewrite
  `cordis.patch.yml` — remounts the bundle, and the remount sweeps the live
  sessions. During that remount `composedPreset` can still report the
  registry default for a session whose durable header records the WSL
  preset, so the row asked for a switch it did not need, was refused as
  `agent-preset/locked` (the session already had turns), and turned that
  refusal into "commands run in PowerShell" — a false sentence that stayed
  with the session, because the advisory text was frozen at injection. The
  decision now reads the durable `SessionHeader.agentPreset` first, and a
  session already on the target gets no switch attempt and no advisory; the
  advisory's text also re-checks that header on every render, and an empty
  contribution removes the entry, so a session that later runs the WSL
  preset cannot keep the sentence. Pinned in `test/auto-preset.test.mjs`.
- **Residents no longer delete each other's temporary directories.** Every
  agent parks its working directory under the distro's `/tmp` with its pid in
  the name and judges a sibling's directory with `kill -0 <pid>` — a test
  that means something inside one PID namespace only. The confined write
  resident binds the real `/tmp` (so a granted temp-area write lands where
  every reader reads) but still carried the per-command profile's
  `--unshare-pid`: inside its own namespace it was pid 2, it saw every
  sibling's pid as dead, and it and a shell-backed plain or session resident
  deleted each other's LIVE directory. The victim then failed to create its
  next request's output file, or answered with an empty capture — a `read`
  that reported a non-empty file as empty. The write resident's profile now
  passes no `--unshare-pid`, like the session runtime's; the per-command
  profile keeps its own. Reproduced with the real script under both profiles
  and pinned in `test/agent.test.mjs`.
- **A stopped command keeps the output it printed first, on the agent path
  too.** The one-shot path settles a timed-out or killed command with what it
  collected. The resident path rejected at the abort and dropped the agent's
  final answer, which carries exactly that capture — the command is dead by
  then. The execution handle now asks the agent to wait a bounded grace
  (5 seconds) for that answer when the stop is its own, its timeout or
  `kill()`, and resolves with it; an answer that misses the window settles
  the command as before, with empty output. A caller's own cancellation still
  rejects at once. Verified against the real agent script and pinned in
  `test/agent.test.mjs` and `test/agent-exec.test.mjs`.
- **A command's own output is no longer mistaken for `wsl.exe`'s.** The
  relay's `chdir(...) failed` line counts only when it is on stderr and names
  the directory THIS launch asked `--cd` for, so a command that prints a
  captured relay line (a build log, a test fixture) keeps its result instead
  of failing as "could not enter the working directory". A `WSL_E_*` code
  counts only at the end of a line, the way the launcher writes it; a log
  line that quotes one keeps the failed command's own verdict. Pinned in
  `test/shell.test.mjs` and `test/provider.test.mjs`.
- **The resident path runs commands with the upstream output defaults.**
  One-shot, `wsl.exe` carries `dsh-bash-local`'s `ENV_OVERRIDES`
  (`NO_COLOR=1`, `TERM=dumb`, `PAGER=cat`, `GIT_PAGER=cat`) and lists them
  in `WSLENV`, so a distro command never colorizes or pages for the model.
  The resident path sent none of the four: its own Windows environment is
  pinned, and the per-command `env` was built from `forwardEnv`, the call's
  `env` and the managed `DSH_*` facts alone, so a command's output depended
  on whether the resident was up. The defaults now ride every agent command
  with the one-shot precedence — forwarded host values, then the defaults,
  then the call's `env` and the managed facts. Pinned in
  `test/provider.test.mjs`.
- **A move between two distros is refused instead of landing in the wrong
  one.** A move is one rename inside one distro — the source's. Given a
  destination spelled in another distro's share, the substrate applied that
  path to the source's distro, created or overwrote a file there, and
  reported success. `moveFile` now refuses such a pair with
  `FS_OUTSIDE_DISTRO` before the write fence, whose denial would have
  offered a wider permission that only reached the misdirected rename.
  Pinned in `test/fs-decisions.test.mjs` and `test/provider.test.mjs`.
- **`socketIsolation: strict` reaches the rootless container sockets.** The
  strict probe listed the system-level daemon sockets under `/run` only. A
  non-root WSL user's podman, docker and buildkit listen under
  `$XDG_RUNTIME_DIR` instead, so on such a distro `strict` masked no
  container socket while `podman --remote` still reached the user's own
  daemon. The probe now covers those paths as well as `/run/buildkit` and
  `/run/cri-dockerd`. Pinned in `test/socket-isolation.test.mjs` against
  real sockets.
- **A fresh transport gets its own single rebuild.** The agent's one-rebuild
  allowance was reset only on a revival from `dead`, so after any rebuild
  every later transport's first crash counted as a "second" one — dead at
  once, with no rebuild for the read-only requests in flight — and each
  such crash spent a death, four of which leave the agent permanently out
  until the app restarts. A transport that ends without failing a request
  (an idle retirement, a close) now leaves the next one its own rebuild. The
  crash-loop bound is unchanged: a transport that takes a request down with
  it never resets the allowance. Pinned in `test/agent.test.mjs`.
- **The root filesystem routes the extended-length UNC spelling to the
  distro.** `\\?\UNC\wsl.localhost\<distro>\…` is what a Windows API hands
  back for a UNC path (Node's `fs.realpath.native`). `UNC_RE` did not know
  it, so the root-plane router read it as a host path and served the
  distro's files over the 9P share behind the distro backend's back — not
  the fail-closed routing `root-fs-routing.md` promises. The spelling now
  names the distro everywhere a UNC does. Pinned in `test/paths.test.mjs`
  and `test/fs-routing.test.mjs`.

## [0.35.0] - 2026-12-08

User and project skills are discovered inside WSL sessions again, and a skill
root the session cannot read now says so.

### Fixed

- **Skill discovery inside WSL sessions**: `preset-wsl`'s `skill-filesystem`
  lists a root through `wsl-fs`, re-joins each entry's Linux `displayPath`
  with the host's win32 `path.join` and resolves that again; `resolve()`
  refused the drive-less `\home\andy\…` form that join produces, so every
  user and project skill root (`~/.agents/skills`, `~/.dsh/skills`,
  `<repo>/.agents/skills`) was silently skipped while the host-read bundled
  skills kept working. `resolve()` now reads a leading-backslash,
  drive-less path back as the Linux path it came from (`hostJoinedPosixPath`);
  every previously accepted spelling is unchanged. Pinned by the round-trip
  check in `test/provider.test.mjs` (`path.win32` applied on every platform)
  and by `test/skill-filesystem.test.mjs`, which runs the real
  `@deepseek-ai/dsh-skill-filesystem` provider over the plugin filesystem.
  `docs/LIMITATIONS.md` records the contract and the Chokidar boundary.

### Added

- **Preflight names an unreadable skill root in the session**: when a WSL
  session opens, `wsl-preflight` reads the session's skill roots once through
  the preset's own filesystem (the project's `.dsh/skills` and
  `.agents/skills` under the nearest `.git` ancestor, the user's
  `~/.dsh/skills` and `~/.agents/skills`); a root that fails is announced as
  a runtime-context entry with its code and the `/wsl-doctor full` remedy.
  Upstream only logs that failure to the app log, so the session saw nothing
  but a quietly shorter catalog. An absent root is "no skills", not an
  advisory. No new configuration key.
- **Consumer-driven test coverage**: `test/skill-filesystem.test.mjs` (the
  real `@deepseek-ai/dsh-skill-filesystem` provider over the plugin fs, new
  exact-pinned devDependency) and the real-machine probe
  `test/probe/skills.sh`, which replays the upstream discovery sequence —
  including the win32 join — for every root a WSL session scans. The probe
  joins the closed-app suite (19 → 20 entries) and the Cloud WSL Gate.

### Changed

- `CONTRIBUTING.md` / `CONTRIBUTING.zh.md` state the rule this incident
  produced: every replaced service needs a test driven by its real upstream
  consumer; byte parity proves the shape, not the behavior.
- `docs/upstream/promotion-map.md` gains appendix D, the inventory of
  upstream consumers that depend on a `displayPath` resolving again.
- `docs/QUICKSTART.md` / `docs/QUICKSTART.zh.md` say where skills live for a
  WSL session (project `.agents/skills`, and the Windows-side
  `%USERPROFILE%\.agents\skills`; `~/.agents/skills` inside WSL is not
  scanned). `docs/CONFIGURATION.md` / `docs/CONFIGURATION.zh.md` describe the
  preflight's skill-root check; `docs/PEER-PARITY.md` records the FileSystem
  contract cases; the suite-size references in `docs/VALUE.md`,
  `docs/RELEASING.md`, `docs/ARCHITECTURE.md`, `docs/root-fs-routing.md` and
  `docs/ROADMAP-1.0.md` follow the 20-entry suite.

## [0.34.1] - 2026-12-07

Refreshed plugin icon, bilingual README, architecture diagrams and UI
screenshots now ship in the package; full `0.2.3-alpha.4` peer-parity re-walk.

### Changed

- **Packaged branding and docs refresh**: the new `assets/icon.svg`
  (Windows-to-WSL portal motif), the rewritten bilingual `README.md` /
  `docs/README.zh.md`, dark architecture diagrams and updated screenshots
  (including `wsl-panel.png` and `policy-card.png`) are included in the npm
  package and GitHub Release.
- **`docs/PEER-PARITY.md` re-walked against `0.2.3-alpha.4`**: every table row
  re-anchored to `@deepseek-ai/dsh-util-file-operations@0.2.3-alpha.4`
  (where the shared file rules now live), alpha.4 integrity values recorded;
  no string or behavior drift, no source change, peer floor stays
  `>=0.2.3-alpha.3`. `docs/REQUIREMENTS.zh.md` (R16) updated.
- `test/fs-routing.test.mjs` also asserts that `distroContains` treats the
  child path's distro name case-insensitively.

## [0.34.0] - 2026-12-07

Visual sandbox and toolchain cache Policy Card, optional `environment-wsl`
distro registration providers, `sandbox-wsl` security parity and
`networkIsolation`, `sessionSandbox: "auto"` default, DSH `0.2.3-alpha.4`
compatibility, first-run onboarding improvements, and cloud real-host Web UI
gate.

### Added

- **Visual sandbox & toolchain cache policy editor in the WSL sidebar panel**
  (`src/policy-config.ts`, `dsh-plugin-wsl-env/policy-route` at
  `GET`/`POST /api/wsl-env/policy`, `client/policy-card.js`): configure default
  `distro`, `sessionSandbox`, `agentBackend`, security postures (`Standard`,
  `Balanced`, `Strict`, or granular `socketIsolation`, `interopVisibility`,
  `maskWindowsDrive`, `networkIsolation`), toggle curated or custom
  `writableRoots` toolchain caches (with on-demand distro cache detection via
  `?distro=<name>&detect=1` and 2-step confirmed creation of missing cache
  directories via `POST { action: "mkdir" }`), and toggle curated or custom
  `denyReads` credential paths, non-destructively synchronized across
  `preset-wsl` (`wsl-shell`/`wsl-fs`), `subprocess-wsl`, `fs-routing`, and
  `sandbox-wsl` inside the active profile's `cordis.patch.yml`.
- **Root `sandbox-wsl` and `environment-wsl` security parity (`denyReads`,
  `socketIsolation`, `interopVisibility`, `maskWindowsDrive`)**:
  `WslSandboxProvider` (`src/sandbox-provider.ts`) and
  `environment-wsl`/`environment-wsl-config` (`src/environment-wsl-core.ts`,
  `src/environment-wsl.ts`, `src/environment-wsl-config.ts`) now enforce
  synchronized `denyReads` masks, socket isolation (`off` / `session-bus` /
  `strict`), `interopVisibility` (`/mnt` + `/run/WSL` masking), and
  `maskWindowsDrive`, with `src/policy-config.ts` keeping `sandbox-wsl` aligned
  with `preset-wsl`. Creating missing `writableRoots` directories from the
  Policy Card (`client/policy-card.js`, `client/panel.js`) also automatically
  triggers a quick distro status refresh when new directories are created.
- **Cloud WSL real-host Web UI gate & Policy Card smoke check**
  (`.github/workflows/cloud-wsl-gate.yml`, `test/probe/web-ui-smoke.mjs`):
  executes Playwright Chromium against the live Desktop Web UI during the
  cloud Windows+WSL gate (verifying panel entry, Policy Card posture load,
  `Add workspace`, and WSL directory picker) and uploads
  `cloud-web-ui-smoke.txt`.
- **Sandbox bind/mask mount-order invariant** (`src/sandbox-route.ts`):
  `withBinds` now inserts scratch `--bind` mounts before any post-root
  `--ro-bind`, `--ro-bind-try`, `--remount-ro`, or non-`/tmp`/non-`/dev/shm`
  `--tmpfs` overlay so scratch grants never shadow or break `denyReads`,
  `maskWindowsDrive`, socket masks, or read-only subpaths.
- **Git credential helper & SSH isolation diagnostic** (`git.credentials` in
  `scripts/doctor/parsers.mjs`, `scripts/doctor/distro-checks.mjs`,
  `locale/doctor/checks.json`, `client/catalogs.js`, and `src/wsl-doctor-tool.ts`):
  warns when a distro Git credential helper relies on Windows interop under
  confined interop/socket settings or when `~/.ssh` is hidden by `denyReads`.
- **Optional `environment-wsl` and `environment-wsl-config` providers**
  (`dsh-plugin-wsl-env/environment-wsl`,
  `dsh-plugin-wsl-env/environment-wsl-config`, optional peer
  `@deepseek-ai/dsh-environment >=0.2.3-alpha.3`; see
  [API.md](docs/API.md)): registers WSL distros on `ctx.environments`
  using the official `@deepseek-ai/dsh-environment/daemon.js` over stdio
  (supporting protocol 1.0 banner parsing, protocol-major-namespaced staging
  at `~/.cache/dsh-wsl/environment/p<major>/<sha256>/daemon-<major>.js`,
  auto-probed or explicit `--ripgrep`, and clamped combined `killGraceMs`)
  with content-addressed distro caching and sha256 verification, distro Node
  version checks (`^24.22.3 || >=26.13.1`), fail-closed distro `bwrap`
  confinement, and systemd user scope supervision (`sessionSandbox: "auto"`).
  Also pinned `devDependencies` to DSH `0.2.3-alpha.4` (`cordis@4.2.0-alpha.3`,
  `schemastery@3.20.0-alpha.3`) while keeping `peerDependencies` compatible
  with `>=0.2.3-alpha.3`. `environment-wsl-config`
  discovers distros via `wsl.exe -l -q` (excluding `docker-desktop` and
  `docker-desktop-data` by default), tracks additions/removals without displacing
  explicit `environment-wsl` handles, and `environment-watch` reports
  `environment.confined` (`ok`) when every registered handle is confined.
- **`networkIsolation` on `wsl-shell`** (`"inherit"` | `"none"`, default
  `"inherit"`; see [CONFIGURATION.md](docs/CONFIGURATION.md)): passes
  `--unshare-net` consistently across resident, session-runtime, and one-shot
  confined commands (inert under `danger-full-access` and `sandbox: false`;
  `enforcement` remains `partial` while Windows interop is reachable).
- **Peer-free confinement and supervision primitives**: added `unshareNet` and
  `readonlySubpaths` to `bwrapProfileArgs` / `bwrapArgvPrefix`
  (`lib/bwrap.js`, forwarded through `lib/sandbox-core.js` and
  `lib/session-runtime.js`), plus validated `SessionLimits` (`memoryHigh`,
  `memoryMax`, `tasksMax`, `cpuQuota`) on `sessionScopePrefix`
  (`lib/session-scope.js`, `lib/session-runtime.js`).
- **CLI binary entrypoints & bilingual npm metadata**: exposed
  `dsh-plugin-wsl-env`, `dsh-wsl-doctor` (`0755` executable
  `scripts/doctor.mjs`), and `dsh-wsl-preset` (`0755` executable
  `scripts/profile-preset.mjs`) via `package.json` `"bin"`, added
  `--network-isolation` and `--interop-visibility` to
  `scripts/profile-preset.mjs`, and added
  `examples/environment-wsl.cordis.patch.yml`
  as a minimal opt-in template alongside bilingual package keywords.
- **First-run onboarding & panel actions** (`lib/status.js`, `client/`):
  added a 3-step onboarding card, an empty-distro `wsl --install` guide,
  one-click copy buttons on copyable remedy commands (`IssueList` and
  `CheckDetails`), and inline two-step confirmation for **Install bubblewrap**
  (`POST ?action=install`, `--fix --install --yes`) and **Fix system setup**
  (`POST ?action=system`, `--fix --yes` covering `git.win-safe` and
  `session.linger`).
- **Shared internal distro filtering & onboarding doctor checks**: extracted
  `INTERNAL_WSL_DISTROS`, `isInternalWslDistro`, and `partitionWslDistros` in
  `lib/wsl.js` so `picker`, `status`, `doctor` auto selection, and
  `environment-wsl-config` skip `docker-desktop` and `docker-desktop-data` by
  default; added reversible `fix.linger` (`loginctl enable-linger`) in
  `doctor --fix`, `tools.node` daemon Node compatibility verification
  (`^24.22.3 || >=26.13.1`), and Alpine `apk` support in `scripts/bootstrap.sh`.

### Changed

- **Shipped default `sessionSandbox` changed from `true` to `"auto"`** in
  `cordis.patch.yml`, `preflight`, and `doctor` so distros without systemd or
  linger activate immediately and fall back to per-command `bwrap` isolation
  with a non-blocking warning instead of failing startup.
- **Closed remaining `@deepseek-ai/dsh-fs-local@0.2.3-alpha.3` behavioral
  divergences** ([PEER-PARITY.md](docs/PEER-PARITY.md),
  [DIAGNOSTICS.md](docs/DIAGNOSTICS.md)): ordinary distro permission refusals
  (`EACCES`/`EPERM`) now map to `FS_PERMISSION_DENIED` while preserving
  `FS_SANDBOX_DENIED` for mutation read-only-bind denials; `readForEdit` scans
  the full buffer for NUL bytes and uses the `"edit"` error dialect; and
  `editText` on a missing file reports `FS_STALE_VERSION` (`file changed since
  it was read`).
- **Refreshed user and reference documentation** across README, Quickstart,
  Configuration, Limitations, Value, API, Architecture, and Diagnostics pairs.

### Fixed

- **Desktop `app.asar` built-in skills readability**: added `isHostAsarPath`
  (with lexical `.` / `..` traversal guards) in `lib/paths.js` and delegated
  read-only operations (`resolve`, `lstat`, `stat`, `readText`, `streamText`,
  `readBytes`, `readByteRange`, `listDir`) on host `*.asar` paths in
  `WslFileSystem` to `LocalFileSystem`, keeping writes/mutations fail-closed.
- **DSH `>= 0.2.3-alpha.4` `directoryFlow` wiring & `0.2.3-alpha.3` health-check
  compatibility** (`client/directory-flow.js`, `cordis.patch.yml`): added
  `directory-picker-browse-surface`, the unified `directory.browser` Component
  Factory, and `priority: 100` `directoryFlow` slot registrations for
  DSH `>= 0.2.3-alpha.4`, while preserving `0.2.3-alpha.3` priority-0 direct
  occupant detection so it triggers no false-positive `pickerBroken` alert.

## [0.33.0] - 2026-12-06

Credential-path hiding (`denyReads`), off-startup distro warming, resident
`forwardEnv` and single-flight cancellation reliability, formalized native
agent crate with directory `fsync`, modularized `doctor` and `client` sources,
and refreshed repository documentation.

### Added

- **`denyReads`: hide credential paths from a confined session** (opt-in, default
  `[]`). A listed directory is an empty read-only tmpfs to confined commands and
  a listed file cannot be read. The file tools refuse a listed path by its
  physical path — the read, list and search tools and, under `workspace-write`,
  the change tools too (`FS_READ_DENIED`; a search settles with rg's error
  exit) — and a directory listing leaves listed children out. With a list
  configured, a search target must be spelled inside the working directory,
  and the search tools then reach the working directory only. The same list
  goes on `wsl-shell`, `wsl-fs` and `subprocess-wsl`; the three rows do not
  share it. The command plane has a precondition: under the default
  configuration a confined command can still start a Windows program and
  read a listed path through it, so the list holds for commands only with
  `interopVisibility: masked` together with `socketIsolation: strict` — the
  `wsl-shell` row logs a warning at start while a list is set without them.
  An entry whose physical path lies on a case-insensitive file system (a
  Windows drive under `/mnt`, say), or that the distro cannot check, is
  refused: the whole list fails closed with `SANDBOX_INVALID_ROOT`, because
  another letter case of the path would read the same file. Inert under
  `sandbox: false` and `danger-full-access`, and outside
  the root plane (GUI file tree, picker, terminals, `fs-routing`, the root
  `sandbox-wsl` row); `enforcement` stays `partial`. Added `sandbox.deny-reads`
  to the standalone doctor check suite and `--deny-reads` to
  `scripts/profile-preset.mjs` to validate preset synchronization and the
  command-plane prerequisites. See [CONFIGURATION,
  "Hidden paths (denyReads)"](docs/CONFIGURATION.md#hidden-paths-denyreads).

### Changed

- **Application startup no longer waits for — or triggers — a distro boot.**
  The `wsl-shell-env` row warmed the default/pinned distro's environment facts
  with an awaited `wsl.exe -d <distro>` probe inside its async `apply`; the
  loader waits for every row before the app reports ready, so a stopped
  default distro put a WSL VM boot (tens of seconds) on the startup critical
  path. The warm is now fire-and-forget and running-gated: it probes only a
  distro WSL already reports running, and a stopped one keeps its facts absent
  until a session created in it warms them (`resolve` serves facts
  synchronously from the cache and tolerates their absence). The
  `wsl-preflight` load pass (`startup: true`) likewise probes only a running
  distro — a stopped one is left to the session-open check, which runs at the
  moment its commands would boot it anyway. Warm behaviour is unchanged: a
  running distro's facts and load-pass verdict still land at mount, now off
  the activation path.

- **Commands run through the resident agent receive the names listed in
  `forwardEnv`.** The value is taken from the host process environment, as
  `WSLENV` imports it on the one-shot path, and the call's own `env` and the
  managed `DSH_*` facts are laid over it in that order. The managed
  `DSH_HOME` and `DSH_PROFILE_DIR` paths reach the command as
  `/mnt/<drive>/…` on that path too. A custom name in `forwardEnv` used to
  reach only the commands that ran one-shot.

- **A one-shot command escalated to `danger-full-access` reports its sandbox
  facts.** With the sandbox on, such a command now settles with
  `sandbox: { mode: "danger-full-access", denied: false, sessionScope:
  "per-command" }`, as the same command already did through the resident; it
  carried no sandbox fact at all.

- **One caller's cancellation no longer fails the callers waiting with it.**
  The one-time check of a `writableRoots` grant and the cached lookup of the
  distro's `node` are shared between concurrent callers; an abort now settles
  only the caller that aborted, where it used to fail the shared result for
  everyone. Killing a search now interrupts its in-flight `denyReads` check
  instead of waiting for it to finish, the entries the `denyReads` probe
  skipped are logged for searches as they already were for commands and file
  tools, and the root `sandbox-wsl` row asks its own `wslPath` when it expands
  a `~` grant.

- **A confined git command whose arguments contain `--` keeps its scratch
  grants and its path translation.** The root `ctx.sandbox` now places the
  writable scratch binds before bwrap's own option terminator — the first
  `--` — and still translates the host-canonical paths that follow it; with
  an inner `--`, as `git diff -- src` carries, the binds used to land inside
  git's arguments and those paths went untranslated. Only `GIT_INDEX_FILE`
  and `GIT_OBJECT_DIRECTORY` receive a scratch bind: other path-shaped
  `GIT_*` values (`GIT_DIR`, `GIT_CONFIG_GLOBAL`,
  `GIT_ALTERNATE_OBJECT_DIRECTORIES`) no longer widen the sandbox's writable
  surface, and a `..` segment in such a path is folded first.

- **The workspace containment check folds `.` and `..` segments before it
  compares, and reads the legacy `\\wsl$\<distro>` share as the
  `\\wsl.localhost\<distro>` share.** A path such as `ws/../secret` no longer
  passes as lying inside the workspace, and a path spelled through the legacy
  share is no longer taken for one outside it.

- **The `DSH_WSL_DOCTOR` command quotes its `WSLENV` value for the shell.**
  An inherited `WSLENV` that contains shell metacharacters now reaches the
  distro literally instead of being expanded there. `@deepseek-ai/dsh-fs-patch`
  and `@deepseek-ai/dsh-tools` are declared optional peers, so an install no
  longer treats them as required.

- **Port polling no longer keeps the shared resident agent alive forever (`OI-4`).**
  `scanListeningPorts` now sets `touchIdle: false`, `WslAgent` reconciles
  idle timer expiry after non-touching work and exposes `retiredIdle`, and
  `wsl-shell-env` pauses background port polling once a distro's resident
  retires idle until the next foreground `resolve()` / `consider()`.

- **Native agent crate formalized and parent-directory `fsync` aligned (`OI-5`).**
  Moved the native crate from `agent/native/spike/` to `agent/native/crate/`
  (`dsh-wsl-agent` `0.1.0`), added best-effort parent-directory `fsync` on
  `write`, `delete`, and `move` (with `sync_all` on cross-filesystem `move`
  staging) plus numeric window validation on `read` (`PEER-PARITY`), aligned
  `agent/wsl-agent.sh`'s `fs_delete` with `sync -d`, and rebuilt both
  static-musl binaries (`x86_64` and `aarch64`).

- **Modularized `scripts/doctor.mjs` and the `client.js` bundle build.**
  Split `scripts/doctor.mjs` into peer-free acyclic modules under
  `scripts/doctor/` (keeping `scripts/doctor.mjs` as the CLI entrypoint and
  public re-export facade) and split `client.js` into `client/*.{js,d.ts}`,
  deterministically bundled to root `client.js` via `esbuild` in
  `scripts/build.mjs` and checked byte-for-byte by `lint:build`.

- **Refreshed and standardized repository documentation.** Updated the
  architecture, diagnostics, configuration, limitations, contributor, and
  governance docs for the modularized `scripts/doctor/` and `client/` layouts
  and post-`0.32.1` changes, and polished the Chinese documentation for
  technical clarity and conciseness.

### Fixed

- **Cancelled write staging cleanup race in `agent/wsl-agent.sh`.** Staged
  atomic write paths are now recorded before directory creation and swept when
  `SIGUSR1` or a deadline tears down the FS subshell, eliminating orphaned
  staging directories when a write is cancelled mid-flight.

## [0.32.1] - 2026-12-03

A metadata-only patch: everything the plugin market index format needs to
list the package, plus the repository side that publishes the first
community index.

### Added

- **The package can now be listed in a plugin market index.** The reference
  generator lists a version's DSH compatibility from the manifest's
  `engines.dsh`, falling back to the conjunction of its `@deepseek-ai/dsh-*`
  peer ranges; the package now declares `engines.dsh: >=0.2.3-alpha.3`
  explicitly — the same floor its peers already state — so the listed range is
  author-declared rather than synthesized, and market-origin installation,
  which rechecks the source manifest, finds the declaration on 0.32.1 itself.
  It also ships `assets/icon.svg`, declared as `icon`, which an index reads
  for the Discover card (title and description already come from the plugin's
  `locale/*.json` `meta` fields in all eight languages).

- **A community plugin market index**, published through GitHub Pages.
  `market/plugins.txt` is the source list, `market/index.json` the generated
  format-1 index (committed after each regeneration — `market/README.md` has
  the procedure), `scripts/market-regen.sh` clones the harness checkout and
  runs the reference generator against the list, and a `Market pages` workflow
  deploys `market/` to Pages on pushes that touch it.

## [0.32.0] - 2026-12-02

The 0.2.3-alpha.3 adaptation: `writeBytes`, the Host-only workspace
contract, linked-worktree Git-directory grants, and the WSL routing and
probe fixes found while verifying them on the real machine; plus the
doctor's evidence-tight verdicts and the panel's localized, scannable
doctor results.

### Added

- **The WSL panel's doctor results speak the app's language and render as a
  compact table.** The panel follows the harness client `locale` service:
  en/zh catalogs for all chrome, a re-render on language switch, and a zh
  fallback when the service is absent. Check details become an aligned
  status / check / result-remedy table, one row per check, with a localized
  title and one-line description on hover and tinted fail/warn rows;
  findings and repair rows carry localized titles too. At the source,
  `doctor --json` honors `--locale` and the status route passes the app
  language; a paired catalog (`locale/doctor/checks.json`) renders check
  text in the active language while commands, paths and key names stay
  verbatim, and unmatched output falls back to English. English call sites
  and the model-tool path are unchanged.

### Changed

- **The peer canary follows only the `@deepseek-ai/dsh-*` line and runs the
  peer-reading gates.** cordis and schemastery keep their dev pins — each dsh
  package declares its own range for them, and their own `next` dist-tag tracks a
  separate alpha line — and the scratch upgrade runs `lint:build`, `lint:types`
  and `test:unit` instead of the full `pnpm test`. The chain's earlier
  style/links/requirements gates read no peer, and the doc-consistency gate
  compares SUPPORT's floor with a scratch manifest that moves the floor without
  the prose a floor-raising commit carries, so the full chain stopped at that
  gate before the type and unit gates ever ran. Fixes the 2026-11-23 red run that
  rewrote cordis to an alpha and failed on a harness line byte-identical to the
  pinned one.

- **The DSH peer floor moves to `>=0.2.2-rc.5`; the dev pins follow.**
  Re-packed `dsh-fs-local`, `dsh-fs` and `dsh-bash-local` at rc.5 and diffed
  against rc.2: all three shipped `lib/index.js` are byte-identical
  (1035/147/332 lines), so the PEER-PARITY reference table stands unchanged;
  the sha512 integrities are re-recorded and cross-checked against
  `npm view dist.integrity`. The standard preset snapshot is byte-identical
  across rc.2→rc.5, so `preset-wsl` changes only its source-tree comment.
  SUPPORT, MIGRATION, AGENTS, the protocol/seam notes and PARITY name the new
  floor; the weekly canary now reports no delta against the pinned line.

- **The doctor CLI test suite runs in parallel.** The single ~1900-line
  file ran ~100 real-subprocess checks serially and dominated the unit
  run's wall clock. A shared fixture (`test/doctor-fixture.mjs`) now owns
  the fake executables and scratch state, the CLI cases live in six
  section files plus a slimmed core, and the pure parsers/verdict helpers
  moved to a zero-spawn file; all 94 original case names and assertions
  carried over verbatim. `DSH_WSL_DOCTOR_SETTLE_MS` shortens the flake
  settle for the test suite only (production stays 2 s; a non-integer
  value is ignored). Measured: full `pnpm test` 118.5 → 56.5 s, largest
  doctor file 103 → 34 s.
- **The Windows mirror sync copies only the runtime set.** The mirror's
  consumers are the app (`exports` → `lib`, `client.js`,
  `cordis.patch.yml`, `agent/`, `locale/`), the doctor subprocess and the
  open-in-app probe; the full-checkout tar was also copying the dev tree
  and build caches they never read. One EXCLUDES array now drives both
  the tar and the verification diff so copy and verification cannot
  drift. Measured on the real mirror: payload 4179 → 217 files /
  80 → 3.4 MB, verification diff 47.3 → 1.5 s, full sync 164.1 → 7.3 s.
  The additive contract is unchanged; stale copies were removed once by
  hand.

### Removed

- **The `wsl-cwd-prompt-tool` row and the `./cwd-prompt-tool` export.**
  Upstream removed the model-facing `working_directory` tool in
  0.2.3-alpha.1 (`ed30d274f1`): only Host operations move a Session's
  directory, and `workingDirectory.set()` moves the workspace-write boundary
  with it. The replacement row this plugin mounted let the model move that
  boundary by `cd`; the 2026-12-01 adjudication removes it to align with the
  Host-only contract. The `wsl-cwd-prompt` display rewrite stays. A bash `cd`
  lasts for its own command; persistent directory changes ride Host
  operations (`enter_worktree`/`exit_worktree`, the workspace choice).

### Fixed

- **The HMR update gate works on the alpha.3 line again.** Three defects:
  since 0.2.3-alpha.1 the host hmr service watches the `--patch` overlay's
  directory, and chokidar's watch of the host-normalized forward-slash UNC
  dies with EISDIR, taking hmr down (the actual `hmr=never-mounted` cause);
  the gate's FROM/TO pins predated the alpha.3 peer floor (the host refuses
  a plugin whose peer range excludes it); and the manager requires the
  target version to be newer than the installed one, which two commits at
  the same version cannot satisfy. The gate's overlays now generate into
  the Windows-side DSH_HOME (`write_overlay` honors `WRITE_OVERLAY_DIR`
  and returns the directory's own coordinate), the pins refresh to
  alpha.3-compatible commits, and the TO pin rides the 0.32.0 version
  bump.
- **Forward-slash WSL UNC paths route to the distro.** The client's
  resource addresses normalize a UNC to forward slashes
  (`//wsl.localhost/<distro>/...`) before the Host filesystem sees it;
  `isWslUnc`/`uncToPosix` recognized only the backslash spelling, so a
  document link carrying that form fell through to a literal distro path
  and the preview reported "file not found". The UNC pattern now accepts
  both separator styles (and still rejects non-WSL shares and
  single-slash POSIX paths). Regression coverage is persistent: paths
  and fs-routing unit checks, a composition dispatch check across
  resolve/stat/readText/lstat, and a live fs-routing probe leg that
  reads a planted ext4 file through the forward-slash spelling.
- **`probe:all-closed` shows when it finishes.** The launcher spawned a
  detached worker and exited immediately, leaving the terminal no completion
  signal (the verdict only landed in the scratch log). The launcher now
  streams the worker's log live, waits for it, and exits with its verdict;
  the worker stays setsid-detached, so closing the terminal still never
  kills a running suite.
- **The upstream worktree service's path arguments reach the distro in
  distro coordinates.** The service passes the root filesystem's
  host-canonical `processPath` answers (UNC) as git/node argv; the routed
  sandbox spawn translated cwd and environment but not argv, so distro git
  read a UNC as a relative name and created a literal
  `\\wsl.localhost\...` directory. Program arguments after the profile
  separator that are wholly a UNC or a single-value drive path now
  translate; data arguments pass through unchanged.
- **The upstream worktree service works on WSL sessions.** Two defects
  blocked `enter_worktree`: unset `GIT_*` selectors reached the distro as
  empty strings through WSLENV (below), and the service's bare `node`
  command died at the Windows executable lookup (`subprocess-local:
  command "node" was not found on PATH`). The root subprocess now resolves
  a failing bare `node` inside the distro through the login shell
  (`command -v node`, cached per distro), returning the absolute Linux
  path the sandbox fence passes through; a nodeless distro rethrows.
- **Unset `GIT_*` selectors no longer reach the distro as empty strings.**
  `wsl.exe` materializes a WSLENV-listed but unset Windows variable as an
  empty string in the distro, and `GIT_DIR=''` is fatal to git
  (`not a git repository: ''`). The upstream worktree service clears the
  repository selectors with `undefined` values; the one-shot git and routed
  sandbox paths named every `GIT_*` key in WSLENV regardless, so worktree
  scans (which always ride the one-shot transport) failed on every call.
  `translateGitEnv` and `sandboxSpawnRewrite` now name only defined values;
  Node omits undefined env values at spawn, delivering the intended clearing.
- **The native agent binaries build reproducibly across machines (#118).**
  The committed musl binaries embedded six absolute
  `/home/<user>/.rustup/.../library/*.rs` std panic-location paths, so a CI
  build under `/home/runner/...` differed byte-for-byte — the divergence
  started at the ELF entry, not strip or `.comment`. The pinned cargo-zigbuild
  recipe now remaps the rustup sysroot and the workspace to fixed prefixes
  (`--remap-path-prefix=$(rustc --print sysroot)=/rustc`,
  `--remap-path-prefix=$PWD=/build`). A second cause remained: the toolchain
  did not pin `rust-src`, so CI's auto-installed toolchain lacked the component
  and six std `#[track_caller]` locations fell back to the precompiled std's
  `/rustc/<hash>` form while local builds resolved them through rustlib source
  (a 128-byte divergence at the ELF entry). `rust-toolchain.toml` now pins
  `components = ["rust-src"]`. With both fixes the CI pinned build reproduces
  the committed bytes exactly (x86_64 and aarch64), two independent local
  builds are byte-identical, and both pass the 41-check spike suite (aarch64
  under qemu); `SHASUMS256.txt` is updated. The `native-package` gate now
  fails on a build/committed mismatch instead of warning. Also corrected the
  `native` job comment that still pointed at the non-existent
  `agent/native/spike/rust-toolchain.toml` (the pin lives at the repository
  root).

- **A distro session's host-plane sandbox calls now run confined inside the
  distro.** `ctx.sandbox` is served by `lib/sandbox-provider.js`
  (`WslSandboxProvider`, row `sandbox-wsl`): a host workspace is delegated
  unchanged to the shipped `LocalSandboxProvider`, and a
  `\\wsl.localhost\<distro>\...` workspace gets the distro-side `bwrap` profile.
  The root `subprocess` row recognises that argv and launches it over the
  resident agent (one-shot `wsl.exe --exec` when the agent is out), translating
  the spawn's path-shaped `GIT_*` environment and binding a git snapshot's
  private index/object store — the caller's own scratch, not the whole temp
  root. A git program is normalised to the distro's `git`; a program only the
  host can run is refused with `SANDBOX_UNAVAILABLE` and that reason. The
  failure that motivated it: the forge panel's Git status, the worktree
  service, the terminal controller's agent launches and `ptc-runtime` resolve
  the session's policy and call `ctx.sandbox.confine`, so the win32 chain tried
  a windows-acl workspace grant on the 9P share — `GetNamedSecurityInfoW`
  answered Win32 1 (`ERROR_INVALID_FUNCTION`) — and the session panel reported
  `sandbox-local: windows-acl workspace grant failed` (R32).
- **The routed-sandbox spawn now carries the full subprocess handle.** A distro
  workspace's confined spawn (`lib/sandbox-exec.js`) returned a collected handle
  without the seam's `waitForExit`, so the forge panel's `runGit` — which ends
  with `child.terminate(); await child.waitForExit()` — failed with
  `child.waitForExit is not a function`, the panel reported "could not read git
  information", and the per-turn changed-files card (fed by the same git path)
  stayed empty. The handle now implements `waitForExit` (true once the routed
  exec settles, delegated to the one-shot handle when the resident is out,
  `false` on an aborted drain) and `terminate`; `test/sandbox-spawn.test.mjs`
  mounts the real provider with a scripted resident so the seam's members are
  asserted at the boundary that missed them. A separate control channel
  (`stdio.control: "pipe"`, such as the `ptc-runtime` worker protocol) is now
  refused by name: `wsl.exe` forwards no extra file descriptors, and a loud
  refusal beats a silently dead pipe.
- **The hosted Windows + WSL gate pins the plugin's own peer line again.**
  `cloud-wsl-gate.yml` still checked out `dsh-v0.2.2-rc.5` while
  `peerDependencies` required `>=0.2.3-alpha.3`, so `dsh plugin` refused the
  install ("incompatible with dsh 0.2.2-rc.5") and the gate failed at
  "Install and compose local WSL plugin" before any probe ran. The pin now
  names `dsh-v0.2.3-alpha.3`, and `test/cloud-wsl-gate.test.mjs` asserts the
  pinned `HARNESS_VERSION` equals the manifest's `@deepseek-ai/dsh-fs` floor,
  so the two cannot drift apart silently again.

- **Doctor verdicts no longer outrun their evidence.** Five verdicts were
  looser than the checks behind them: `sandbox.bwrap-usable` blamed "the
  kernel" for every failed profile — it now reads
  `max_user_namespaces`, `unprivileged_userns_clone` and
  `apparmor_restrict_unprivileged_userns` in the same spawn and names
  which knob withheld the namespace, each with its own sysctl remedy
  instead of reinstall advice that cannot fix it; `git.win-safe` passed
  on any `safe.directory` entry containing the host string — it now
  trusts only share-wide `//wsl.localhost/*` entries (including the
  `%(prefix)/` spelling recent git writes) and warns that a narrower
  workspace entry leaves the rest of the share untrusted;
  `sandbox.isolation` warns when the probe detects a reachable user bus,
  system bus or container socket even though `off` is the shipped
  default; `sandbox.grants` with no `writableRoots` reports info with the
  toolchain-cache remedy attached instead of a bare ok that hid it from
  the panel's warning list; and `peers.versions` annotates a match past
  the declared major line as a match, not a compatibility claim.
  `host.disk` and `distro.unc` details say "not checked" explicitly inside
  a distro, where they never run. `session.user-manager` keeps accepting
  `degraded` on purpose: the session preflight accepts it, and the doctor
  must not be stricter than the path it diagnoses.

- **The release smokes pin the plugin's own peer line again.** `release.yml`'s
  `DSH_OFFICIAL_HARNESS_VERSION` (the candidate and post-release official-Harness
  smokes) still named `0.2.2-rc.2` while the peer floor had moved to
  `>=0.2.3-alpha.3`, so the 0.32.0 candidate smoke failed at `plugin-add`
  ("incompatible with dsh 0.2.2-rc.2") before anything published — the same
  pin-staleness class the hosted gate hit on 2026-12-01. Both pins now name
  `0.2.3-alpha.3`, and `test/release-scripts.test.mjs` asserts every smoke pin
  equals the manifest's `@deepseek-ai/dsh-fs` floor, so the two cannot drift
  apart silently again.

## [0.31.0] - 2026-11-29

The review-fix wave for the 0.30.0 findings (#122-#132): the write plane
mirrors the command plane's distro fence, both agent entries answer wide byte
window reads identically, the `regular` hint can no longer hang on a
swapped-in FIFO, and the shell-env row's transport is configurable.

### Changed

- **AGENT-PROTOCOL-V7 states the batch-only whole-text read's tradeoff
  (#130).** A whole-text read against a `batch`-only resident (the shell
  agent) deliberately takes two round trips: the single batched frame that
  carried both in v0.29.2 put the window's bytes through base64 twice, and a
  serial dispatch cannot be retracted when the host learns the stat refused —
  the `regular` hint keeps it from hanging, but the read would still run for
  nothing. Documented intent; the serial road was already pinned by test.

### Fixed

- **The file plane mirrors the foreign-distro policy-workspace fence (#122).**
  The command plane has refused a sandbox policy whose workspace names another
  distro since #115, but a confined mutation still built the confined agent
  (or session runtime) for one: `toLinuxPath` strips the UNC's distro name, so
  the foreign tree's Linux spelling was bound read-write inside this distro's
  namespace while the same policy's commands were refused outright.
  `mutationAgent` now refuses such a policy with `FS_OUTSIDE_DISTRO` before
  any bind; the auto path is unchanged, because there the policy root is the
  distro evidence and the mutation runs in the workspace's own distro.
- **Wide range reads answer the same on both agent entries (#123).** The
  native `read` refuses a window over its 16 MiB allocation cap while the
  shell entry streams any window, and `readByteWindow` forwarded the asked
  length raw, so `FileSystem.readByteRange` beyond 16 MiB answered
  `FS_IO_ERROR` on the native entry and returned bytes on the shell one — a
  verdict demotion or backend flip could turn a succeeding read into a
  failure. The host now chunks a wider range at that cap itself (ending at
  the first short chunk), and AGENT-PROTOCOL-V7 documents the bound.
- **The doctor's native-failure note looks up the row's transport (#124).**
  The verdict note was migrated to the per-transport cache keys in #117, but
  the failure-note fallback beside it still read the default `wsl.exe` key
  while failures are recorded under the row's real transport — a custom-
  `wslPath` row silently lost (or misattributed) the reason its reads run on
  the shell entry. The pick now lives in `doctorNativeNote(distro, wslPath)`
  and threads the row's transport through both lookups.
- **The `regular` hint's open cannot hang on a swapped-in FIFO (#125).** Both
  agents judged the type by the path and then opened the path: a target
  replaced between that check and the open — a swap the host's own stat had
  already ruled out — blocked the worker until a writer showed up. The hint
  path now opens non-blocking and judges the opened fd (native: fstat under
  `O_NONBLOCK`; shell: the pre-check plus a `dd iflag=nonblock` copy), so the
  racy open answers EAGAIN as an io failure instead of hanging, with the
  refusal dialect and the low-level streaming read unchanged. Both musl
  binaries were rebuilt with the pinned zigbuild recipe and
  `agent/native/SHASUMS256.txt` regenerated; the full 41-check spike suite
  passes on x86_64 and on aarch64 under qemu. The shell agent's GNU floor
  now names `dd` (LIMITATIONS), and AGENT-PROTOCOL-V7 documents the hint's
  new boundary.
- **The shell-env row's transport is configurable (`wslPath`, #126).** The
  sidebar port scanner addressed the shared resident as `sharedAgent(distro)`
  under the stock `wsl.exe` while the shared agent is keyed per
  `(wslPath, distro)`: a row configured with a custom `wslPath` got a second
  resident per distro (and a second native stage), and on a machine without
  the stock `wsl.exe` every scan failed silently, leaving the panel's port
  list stale forever. The row now carries `wslPath` (default `wsl.exe`, the
  sibling rows' spelling) and threads it through the distro list, the default
  read, the fact probes, the running check and the scan itself — point it at
  the wsl rows' transport and everything shares one resident.
- **A close during a native start is no longer a native verdict (#127).** The
  start settler reported every failure through `onStart({ok:false, native})`,
  and a deliberate `close()` settling an in-flight handshake reported the
  same way — indistinguishable from a real native failure, so the verdict
  went suspect and the next successful shell start demoted a healthy binary
  for five minutes. The close-settled start is now marked, the outcome hook
  stays silent for it (the caller's start still rejects, so nothing hangs),
  and the verdict stays wherever it was. The narrow trigger was a stale idle
  timer firing during a revival handshake on the shared reader.
- **An empty `workspaceRoot` no longer mints a whole-distro grant (#128).**
  `wslWritableRoots` translated the policy's workspace through `toLinuxPath`
  with a `"" → "/"` fallback, so a hand-built
  `{mode:"workspace-write", workspaceRoot:""}` — which no host service can
  mint, but nothing stopped from arriving — produced the distro root as a
  writable slot whose prefix approves every target in the distro, where
  v0.29.2 had failed closed. The workspace slot is now omitted for a blank
  root: the fence grants only the temp areas (and configured extras), and
  the confined process path still fails on its own at bwrap's empty bind.
- **The confined factory's `realShm` reads one way everywhere (#131).** The
  cache key read a non-boolean by truthiness while the `/dev/shm` gate read
  it by nullishness, so `realShm: null` with a real `realTmp` cached an
  "ephemeral" slot over a real-bind profile — and a later genuinely private
  `realShm: false` request received that agent, silently losing the
  isolation it asked for — while `realTmp: 1` bound a real `/tmp` beside a
  private `/dev/shm` against the documented "defaults to realTmp". One
  coerced profile now decides the cache key and the mount table alike:
  a nullish `realShm` follows `realTmp`, anything else is its own truth.
  Unreachable from the typed in-repo callers; reachable from a `.mjs` probe
  calling `lib/` directly.
- **A pre-aborted request no longer boots the resident (#132).** The
  execution handle forwarded an already-aborted caller signal into the
  agent's controller (#108, so the command never ran), but still called
  `agent.exec` unconditionally — whose first step awaits the start, so the
  abort was followed by a cold `wsl.exe`, the whole handshake, and a
  resident left under its idle timer before the refusal. A pre-aborted
  caller now short-circuits to the same settlement a mid-run abort
  produces: the caller's reason propagates, the handle reads killed, and
  the runner is never reached.
- **Session runtimes share one native verdict per (transport, distro)
  (#129).** `spawnSessionAgent` created the verdict fresh per agent
  instance, so sibling runtimes on the same pair never shared demotion
  evidence: a broken native binary cost every new session runtime — and
  every released-then-reacquired one — a failed handshake plus a shell
  fallback, while the shared reader demoted once for five minutes, and the
  docs promised exactly the keying the session runtime lacked. The verdict
  now lives in a process-wide `(wslPath, distro)` map like
  `agent-shared`'s, with a test reset beside it. Strictly better than
  v0.29.2 (which retried native on every start with no fallback) — this
  closes the consistency gap, not a regression.

## [0.30.0] - 2026-11-29

Review fixes across the native entry, the session runtime and the write plane,
plus a checksum gate for the shipped agents (#107-#121). Cross-machine byte
reproducibility of the native agents remains open (#118).

### Fixed

- **Review follow-ups: the `ensureStarted` type, the `realShm` default, and the
  `regular` hint's boundary (#121).** `ensureStarted` narrows through
  `Partial<Pick<WslAgent, "start">>` instead of an `unknown` cast; the
  `realShm` default is parenthesized and the profile comment records that a
  distro without `/dev/shm` fails the resident start (LIMITATIONS now says so,
  with the remedy); and AGENT-PROTOCOL-V7 now states that the hint protects
  only the speculative first window, since continuation and streaming reads
  still open after their own stat.
- **The session runtime applies the shared native-demotion policy (#120).** A
  native start failure used to demote the entry for that runtime's whole life,
  including a distro that was merely still booting; the documented rule (a
  suspicion until the shell entry starts on the same transport and distro, then
  a five-minute demotion) only covered the shared reader. The policy now lives
  in `lib/native-verdict.js`, and both residents use it; the session runtime
  takes an injectable clock so the expiry is tested rather than assumed.
- **`wsl-fs` honors `interopVisibility`, so the command and write planes keep
  one session runtime (#119).** The shell row already let `interopVisibility`
  override `maskWindowsDrive`; the filesystem row read only the boolean. With
  `interopVisibility: masked` on the shell row, the two planes computed
  different runtime keys, created separate scopes and residents, and the write
  profile stopped masking `/mnt`. The filesystem row now has the same key and
  precedence, and the shared-runtime test covers the combination.
- **The committed agents are the pinned recipe's output, and the binary
  attribute no longer hides the spike's sources (#118).** Both targets now link
  through cargo-zigbuild 0.24.1 + Zig 0.17.1 + rustc 1.99.1, so the runner's
  host cc and binutils are no longer part of the shipped bytes; both artifacts
  were rebuilt and pass the 40-check spike suite. The artifacts are recorded in
  `agent/native/SHASUMS256.txt`, which the `native-package` job verifies; that
  job also reports what the pinned build produces, and cross-machine byte
  equality remains open (#118) rather than a red build nobody can act on.
  `.gitattributes` marks only `agent/native/linux-*/dsh-wsl-agent` and the
  ignored spike `target/` as binary, so Rust, JS and README diffs are reviewable
  again. The CI comments now name the real root `rust-toolchain.toml` rather
  than a nonexistent file under `agent/native/spike/`.
- **The native entry and its start verdict are keyed by transport everywhere
  (#117).** `setSessionNativeAgent` now requires the `wslPath` it was prepared
  through, and `scripts/native-wiring-check.mjs` plus the two native probes pass
  it. They used to register under the default `wsl.exe` while acquiring through
  a custom path, so those checks silently exercised the shell agent. The shared
  agent's native verdict is keyed by `(wslPath, distro)` as well, so one
  transport's failed start no longer demotes another transport's entry.
- **A demoted native entry falls back to the shell entry (#111).** A prepared
  entry's script, digest, transport and capability flags now last for that
  start only; a later preparation that declines restores the constructor's
  shell entry instead of spawning native again. The session runtime prepares
  its native entry the same way and declines it after a failed start.
- **The first delete or move starts the mutation agent before its protocol
  check (#112).** `supportsDestructive` reads the HELLO-negotiated version, so
  a cold confined resident was refused as if it were a v6 peer. Both
  destructive paths now start the agent first.
- **Pipelined reads are limited to concurrent residents and carry a regular
  hint (#113).** A serial resident now takes the stat-then-read road, because
  its host queue dispatches the next frame before a refused stat can abort the
  read. The speculative first window names `regular`, and both agents refuse a
  FIFO or device node before opening it.
- **The session-runtime identity includes `wslPath`, and the native entry is
  keyed by transport (#114).** Two providers configured with different
  `wsl.exe` values no longer share one runtime spawned through the first.
- **The shell executor refuses a policy workspace in another distro (#115).**
  Auto mode follows the policy workspace's distro; pinned mode refuses before
  the foreign path can be bound as this distro's own tree.
- **The write resident binds the real `/dev/shm` it grants (#116).** A file
  tool write to the temp area is now visible to the plain stat/read agents,
  matching `/tmp`; per-command profiles keep private tmpfses. Stale routing
  comments about patch/delete/move were also corrected.
- **A failed resident preparation is retried instead of cached for the
  process (#107).** A rejected `prepare()` (the confined spawn checklist on a
  cold distro, a symlinked workspace root, or a missing coreutils helper) left
  its rejected promise in `startPromise`, so every later start returned the
  same failure and confined writes stayed down until the app restarted. A
  failed start now clears the promise and returns to `idle`; `close()` also
  invalidates a preparation still in flight so it cannot spawn into a closed
  agent.
- **An already-aborted caller signal no longer runs the command (#108).** The
  agent-backed execution handle recorded the cancellation but never forwarded
  it into the controller the agent reads, so the command ran and was only
  reported as killed afterwards. The handle now aborts its controller before
  dispatch, matching `search-exec` and `git-exec`.
- **A refused read stat aborts the pipelined read frame (#109).** The stat and
  the first read window are sent together; when the stat refused (a directory,
  a FIFO, a missing file), the read stayed queued and a serial shell resident
  dispatched it anyway. A FIFO then held that resident until its 30 s FS budget
  expired. The read now carries its own controller, aborted by the stat's
  refusal.
- **The WSL write fence and the native read cap cover their edges (#110).**
  `wslWritableRoots` now expresses the policy's workspace and the resolved
  extra roots in the distro coordinate even when the workspace is a host path,
  so the host fence is never narrower than the confined resident's mount table.
  The native agent refuses a read window above 16 MiB instead of allocating it.
  Both musl binaries are rebuilt with the pinned 1.99.1 toolchain.

## [0.29.2] - 2026-11-27

Sandbox boundary, protocol fail-closed and lifecycle fixes
(#100-#105).

### Fixed

- **The sandbox boundary gaps are closed (#102).** Socket and interop masks
  now land after every writable bind, so an ancestor grant (a `/run` grant
  over the D-Bus socket) can no longer re-expose a masked socket.
  `workspace-write` mounts a writable `/dev/shm` tmpfs and the write fence
  grants `/dev/shm` beside `/tmp`, making the documented temp-area semantics
  true on every bwrap version. The confined spawn checklist and the
  per-command confine both verify the workspace root is its own physical
  directory (`pwd -P`), refusing a symlinked root that would widen the rw
  bind to its target; the refusal names the physical path to use. SECURITY
  discloses the 60 s socket-facts TTL window and the resident's
  lifetime-fixed mount table.
- **The native agent refuses truncated frames instead of dispatching them
  (#100).** A host that died mid-frame left the EXEC/FS/FSB readers
  dispatching the partial request — a write missing its content line
  published an empty file over the target. The native agent now answers
  ERR/FSERR with reason `protocol` and exits, matching the shell agent's
  fail-closed shape. Both musl binaries are rebuilt with the pinned 1.99.1
  toolchain.
- **The watcher survives a dead inotifywait and coalesces event storms
  (#101).** The loop held the FIFO's write end itself, so a dead
  `inotifywait` never EOFed the read: the heartbeat kept answering its own
  markers and the documented polling fallback was unreachable — a watch
  over a tree past `max_user_watches` went silently dead. The heartbeat now
  checks the source with `kill -0` and hands over to polling. A build's
  burst also earned one change event per buffered event at 2 Hz, firing for
  minutes after the tree went quiet; after the cooldown the loop reads
  through the next heartbeat and answers the whole window with one event.
- **POSIX absolute paths route to the distro on Windows (#103).** The root
  router's resolve/lstat only recognized WSL UNC inputs, so a POSIX
  absolute path (the displayPath coordinate) fell to the host backend and
  resolved against the process drive (`C:\home\...`). `inputIsDistro` now
  reads POSIX absolutes as distro coordinates on a Windows host, while a
  POSIX host keeps them as host paths. The shipped-but-unwired
  @-completion traversal scripts are POSIX-sh safe (no bash-only
  substitution), the containment pattern works at the distro root, and the
  listing is NUL-terminated so filenames containing newlines survive.
- **Resident lifecycle leaks are fixed (#104).** The handshake stderr
  listener stayed attached for the resident's lifetime and accumulated
  every byte unbounded; it now detaches at settle with a 4000-byte tail.
  The shell agent's temp dir carries its pid and the boot sweep asks
  `kill -0` instead of guessing from mtimes, so an idle-but-live sibling is
  never swept. A cancelled FS write orphaned its staging dir inside the
  target directory; the staging path now rides a file the cancel trap and
  EXIT trap both read. `launchEnvironment` aligns with the host
  `scrubbedParentEnv` rule (credential-shaped keys and `DSH_*`), and
  `portsRefreshMs` is floored at 1 s.
- **Low-severity review findings (#105).** Read-only-bind denials on
  delete/move classify as `FS_SANDBOX_DENIED`, matching the write path. The
  host output budget starts at the agent's ACK, the caller-abort listener
  detaches at settle, and lossy UTF-8 captures are reported truthfully. A
  non-integer HELLO version is refused; a queue-full refusal is an
  `AgentUnavailableError` so the executor falls back. The update check
  single-flights its registry read. Only `GIT_*` names ride `WSLENV`.
  `toLinuxPath` normalizes dot segments. All polled distros share one
  refresh timer. A caller's abort no longer kills the shared home/shell
  probe. The plugin-update panel's POST demands a JSON content-type (the
  open-in-app CSRF posture). The doctor joins its PATH overlay with the
  platform delimiter.
- **The doctor's `run()` settles synchronous spawn failures.** Windows
  `uv_spawn` returns `UV_UNKNOWN` synchronously for a file that is not a PE
  executable, and Node throws from `spawn()` instead of emitting a deferred
  `error` event; that escaped `run()`'s never-throws contract and crashed
  the doctor subprocess with no report. `run()` now catches the synchronous
  throw and settles a failed capture, and the POSIX git fake is no longer
  staged on Windows, where the real git answers.

## [0.29.1] - 2026-11-25

Correctness and performance fixes across the resident agent, the session
runtime, isolation and diagnostics (#72-#78, #85, #89-#91).

### Fixed

- **A command runs when the resident agent is out.** The shell executor's
  one-shot `wsl.exe` fallback only answered a synchronous throw from the agent
  factory. The real `WslAgent.exec` is async, so a dead or backing-off resident,
  or one whose handshake failed, failed the command with the bare refusal
  instead of falling back, as the docs promise. Every refusal that arrives
  asynchronously through `result()` now takes the fallback. A command that was
  already in flight when the resident was lost is the deliberate exception:
  it may have run, so it fails as "state is unknown" and is not executed a
  second time (#72).
- **A command run through the resident agent releases its handle when it
  settles.** The agent-backed handle never called the executor's settlement
  hook, so every confined command kept its handle — captured output included
  — in the executor's fact table for the life of the process, and a background
  process started through the resident reported no sandbox facts. The handle
  now settles exactly where upstream's own one does.
- **A session runtime is released when its session ends.** The shell and
  filesystem providers registered the release as a disposer on the preset's
  realm, but upstream keeps that realm for the process and disposes it only
  when the preset is unregistered — so nothing was released per session. The
  providers now listen for the harness's `agent/disposed`, drop their own
  references for that session, and end it in the registry
  (`SessionRuntimes.releaseSession`); a session resumed under the same id
  acquires a fresh runtime instead of reusing a closed agent. A sweep
  underneath ends a session whose runtimes have been quiet for ten minutes
  with no live agent behind them. Note: Harness 0.2.2-rc.5 disposes an agent
  only at teardown, not when a session view is closed, so on that version a
  session's runtime still lives as long as its agent (#73).
- **Stopping a session scope now stops the scope.** The stop named the unit
  without the `.scope` suffix `systemd-run --scope` adds, so `systemctl
  --user stop` resolved a `.service` that was never loaded and exited 5. An
  empty scope died with its agent anyway; a session that left a background
  process behind kept it. The teardown leg of `test/probe/native-session.mjs`
  was passing vacuously on the same two grounds and now leaves a background
  process in the scope and reads the `.scope` unit back.
- **The native agent handles a stdin payload of any size.** It wrote the
  payload from the request's own thread before the output readers started. A
  child that echoes — `cat` with 1.25 MiB or more on stdin — filled its
  stdout pipe, stopped reading, and the feed blocked with the request's
  timeout queued behind it, until the host watchdog killed the transport
  eighteen seconds in. The feed runs on its own thread, after both readers
  (#74).
- **Native agent filesystem fixes (#78).** Each is pinned by a check in
  `agent/native/spike/test.mjs` that fails against the previous binary:
  - Only mutations take `fs_lock`, and the `ACK` reports the dequeue before
    any lock: a `stat` no longer waits behind a slow write or move.
  - A listing skips an entry that vanished between the directory read and its
    own stat instead of failing as `notfound`; the shell agent's `find` is
    tolerated the same way.
  - The in-distro timeout takes the cancel path's TERM-then-KILL grace
    instead of `KILL` after 100 ms, so a command that cleans up on `TERM`
    can.
  - A `move` on one filesystem is a `rename` (with `renameat2(RENAME_NOREPLACE)`
    for the no-replace guard) instead of a whole-file copy under the lock;
    across filesystems it is still copied.
  - A write sweeps the target's staging directories whose creating process is
    gone. Both agents now stage under `.<base>.<pid>.<token>.tmpdir`, so
    either sweep recognises the other's leftovers.
- **Search and git results cut at the agent's capture cap are reported as
  cut.** On the resident path neither handle read the agent's truncation
  flags, so a result past the cap was parsed as complete — later matches and
  changed files silently missing — and the git handle kept the head of an
  over-budget stream where the one-shot handle keeps the tail. Both handles
  now carry the flags, and a cut keeps the tail (#75).
- **A dead resident is no longer replaced, and the native agent is demoted
  only on evidence (#77).** `sharedAgent()` swapped in a fresh agent as soon
  as the shared one was `dead` — including the two-second backoff window —
  which reset the revival budget and, on any death, retired the native entry
  for the rest of the process. The filesystem provider kept the old instance,
  so commands ran on one agent and file operations on another. There is now
  one instance per distro for the life of the process, and every holder
  addresses it. The native entry is demoted only when it fails a start that
  the shell entry then makes on the same distro, for five minutes, and is
  tried again; a distro that is down fails both entries alike and is not
  held against the native one. A failed native preparation (copy, digest,
  execute check) is no longer cached for the process — the next start
  prepares again — and its reason is kept for the doctor to report.
- **`wsl_doctor` sees a dead resident, and stops warning after a recovery
  (#81).** The merge that folds the live resident into a report required a
  pid, and every path into `dead` clears it, so the resident that was down —
  with file operations failing closed behind it — was reported as the fresh
  probe's `ready`. The merge now fires for any resident this process held; a
  dead one fails the check, and the report's blockers, verdict and per-distro
  verdicts follow. An accepted handshake clears the last failure, so a
  resident that recovered is diagnosed by what it is instead of warning on
  the crash it survived until the app restarted.
- **The port poller follows the sessions and leaves a stopped distro alone
  (#80).** A polling timer, once started for a distro, ran until the row was
  disposed: with no session left using the distro it kept scanning every ten
  seconds and kept the shared resident from ever idling out, and after a
  `wsl --terminate` or `--shutdown` its next `wsl.exe -d <distro>` booted the
  distro back. Polling now stops when no live session works in the distro;
  each round asks WSL which distros are running before it probes, so a
  stopped distro is not probed and `DSH_WSL_PORTS` reads empty for it; and a
  scan still in flight is not overlapped by the next tick.
- **The WSL panel keeps a full diagnosis and a repair across a page load, and
  one check at a time (#79).** The page load's background re-check is a quick
  one; it used to replace a stored full diagnosis or repair sixty seconds
  after the user last opened the panel, dropping the repair button and the
  repair's before → after evidence. The panel no longer queues it for such a
  result, and the route answers a stored full or repaired result as it is to
  a background request that asks anyway (a failed full run is still
  re-checkable). The list read now merges into the rows instead of replacing
  the table, so a check in flight keeps its state, and **刷新** is disabled
  while any check is running. The status route joins requests for the same
  distro and mode into one run, so two doctors no longer sweep one distro
  concurrently. The plugin-update route takes its one-at-a-time lock before
  the version check instead of after it: inside a cold or stale check —
  seconds of registry round trip — two clicks each ran their own removal and
  install.
- **Large file operations no longer stall the host, and symlink-heavy
  directories list in one round trip (#76).** Three independent costs, each
  measured on a real distro with the native agent (median; the previous code
  on the same machine in parentheses):
  - The line splitter joined every arriving chunk into one growing string and
    rescanned it, which is quadratic: a 16 MiB read frame in 64 KiB chunks
    held the host's event loop for 2678 ms. It now keeps a list of chunks,
    searches each once and joins a line once: 83 ms.
  - The stat and the first read window of a whole-file read shared one batched
    frame, which put the window's bytes through base64 twice. The two frames
    now go out back to back instead, so the read is a plain frame and the
    pair still costs one round trip: 26.6 ms → 15.0 ms for 1 MiB.
  - A directory's symlinks were followed one at a time, two round trips each.
    They are now collected and sent in one batched frame per 256 links, stat
    and realpath together: a directory of 200 symlinks went from 136.3 ms to
    6.1 ms. A resident without the batch capability keeps the serial road.
  - A byte-capped read asked for the whole allowance in one request, which
    cancelled the windowing — an edit's diff basis, bounded at 10 MiB, was
    one multi-megabyte frame. Every window is now at most one chunk wide.
- **The packaged native binaries were rebuilt** from the hardened source with
  the pinned toolchain (1.99.1). They were linked with the toolchain's
  self-contained musl objects rather than by the CI job's `musl-gcc`/zig
  linkers; both pass the full 35-check suite (aarch64 under qemu-user), the
  native wiring check and the session-runtime probe.
- **`preset-wsl` is regenerated from the rc.2 standard preset, and a parity
  check keeps it there (#82).** The copy still followed `dsh-v0.2.2-rc.1`
  while the peer pins had moved to rc.2, so every WSL session lacked three
  things the app's own standard mode had: the `tool-office` row, the
  `skill-filesystem` row's `customSkillDirs` (the preset package's bundled
  skills), and `tool-subagent-control`'s `interrupt: false`. All three are
  upstream's, verbatim. `pnpm run preset:sync`
  ([scripts/preset-sync.mjs](https://github.com/Big-Dao/dsh-plugin-wsl-env/blob/main/scripts/preset-sync.mjs))
  compares the row with a committed snapshot of the pinned line's
  `standard.patch.yml` — the dependency tree ships none — row by row and in
  order, nested groups included, and `pnpm test` runs the same check
  (`test/preset-sync.test.mjs`). The snapshot's name is tied to the dev pin,
  so raising the pins without refreshing it fails. Two things worth knowing:
  the `customSkillDirs` expression is evaluated with the root Include's
  `baseUrl` — the same for every row of the composition, this bundle's
  included, which a real-Loader check now pins — and on the Desktop package
  the bundled skills stay unreadable from a distro, because the app's
  `node_modules` sit inside `app.asar`; that root is skipped as absent and is
  documented in LIMITATIONS.
- **The doctor's failure paths stop reporting success they cannot see (#83).**
  Four defects in `scripts/doctor.mjs`, each reached when a fix or a probe
  fails:
  - The recheck after the stale-scope sweep and after the agent-cache purge
    took one un-retried read and never looked at whether it succeeded, so a
    read that timed out or flaked counted as "0 stale" / "0 invalid" and the
    fix was recorded as done. Both now go through the flake-aware probe, and
    a recheck that still does not answer makes the `fix.*` row `unknown`;
    `runtime.scopes` is `unknown` too, while `agent.cache` keeps its
    before-the-fix verdict rather than being cleared on no evidence.
  - A failed fix said "see the output above", and the doctor never printed
    output. The tail of it now rides the `fix.*` row (install, sweep, purge,
    git whitelist), and wsl.exe's error class (`Wsl/Service/WSAETIMEDOUT`)
    is quoted instead of the first 80 characters of a localized sentence.
  - `--fix --install` had no `apt-get update` (a fresh Debian or Ubuntu
    answers `E: Unable to locate package`), gave a whole install the 60 s
    deadline every host command shares (a `dpkg` killed mid-configure is
    left half-configured), and used pacman's `-Sy`, the index-only refresh
    Arch advises against. apt now refreshes the index first, the install
    gets ten minutes, and pacman takes `-S --noconfirm --needed`. The printed
    remedy goes through `sh -c "…"`, which keeps the `&&` inside the distro
    in cmd, PowerShell 5.1 and PowerShell 7 alike. `scripts/bootstrap.sh` and
    the sandbox provider's fail-closed message print and run the same
    command, and the docs that quote it follow.
  - The handshake — a blocking check whose `fail` skips both smoke legs —
    ran on one 5 s attempt with no retry, while the warn-level smoke legs
    had 30 s and a second try. It now waits 15 s for the HELLO and retries a
    transport flake once; a deterministic failure is answered at once.
  - Two smaller ones from the same review: one scope's `pids` no longer leak
    into every following line of the stale-scope report, and the `--bundle`
    note and the confirmation prompt go to stderr, so `--json` output is the
    report alone.
- **The test suite's own gaps close (#84).** Three places where a green line
  did not mean the named behaviour was exercised:
  - The fence around `deleteFile`, `moveFile`, `patchText` and `editText` had
    no test — only `writeText` did — although a test named for it existed and
    proved only that the wrappers reached a stub. A table-driven check now
    refuses every mutation route under workspace-write with a target outside
    every writable root and under read-only with a target inside the
    workspace, asserts `FS_SANDBOX_DENIED` and that the substrate was never
    asked, and runs the same table once under an allowing policy as the
    control. Removing one wrapper's fence fails it.
  - Three checks could not see what they were named for. The PID-namespaced
    resident asserted before the delayed cancel signal could fire (it now
    waits, and fails when a prefixed resident is signalled); the watch check
    asserted only "some error" (it now runs the real `armDistroWatcher` over a
    recording `wsl.exe` and reads back the argv: the distro, the Linux path,
    and the stopper's pid); the workspace-prompt check had no WSL workspace in
    its startup catalog (it now covers a WSL-only catalog, a reorder, and a
    later addition).
  - A check that returned early because the host could not run it printed
    PASS. The script-style suites now defer through a shared `skip()`
    (`test/skip.mjs`), print `SKIP` with the reason and count it in the
    summary. On the Windows CI leg that is one agent check, two native-agent
    checks, three watcher checks and seven provider checks that now say so.
    The honest SKIP surfaced one more: the watcher's pipe-close check skipped
    itself on every host with `inotify-tools`, although its file target never
    starts inotify — it runs there now.
- **A large stdin payload no longer pays a fixed ~100 ms (#86).** A frame
  above one Windows pipe buffer (64 KiB) written to the resident's stdin as
  one `write()` cost about 100 ms before the resident had the rest of it.
  Measured on the production path — Node on the Windows host, `wsl.exe`, the
  native agent — a 68 KiB payload answered in 14 ms with the same binary
  started directly inside the distro and in 114 ms through `wsl.exe`, and it
  was the resident's `ACK` that came late: the frame, not the request, was
  slow to arrive. Neither the piece size nor the reader is the cause; a timer
  turn between pieces removes it. Since a timer turn costs about 10 ms on a
  Windows host, frames between 64 KiB and half a mebibyte now go out in
  60 KiB pieces with a turn between them and every other frame stays the
  single write it was: time to result for a 64 / 96 / 128 / 256 KiB payload
  went from 114 / 115 / 117 / 117 ms to 24 / 32 / 35 / 67 ms, with 512 KiB
  and above unchanged (one write is the faster schedule there). Frames queue
  behind a pieced one in order, and a rebuilt resident gets a fresh queue.
  `test/probe/fs-queue.mjs` prints a `stdin write` row per payload size.
- **A check no longer rewrites the tree it checks (#89).** `lint:build` ran
  the real build over `lib/` and restored it from a snapshot, so a check
  killed midway — Ctrl-C, the watchdog — left the artifacts rewritten and any
  new one behind. It now runs the same build script with `--outDir` into a
  scratch directory and byte-compares what was emitted; nothing under `lib/`
  is written (verified by comparing every file's mtime across a run). The
  same review closed a few smaller gaps in the gates:
  - `lint:links` reads every Markdown file at the package root; seven were
    never scanned (CONTRIBUTING, SECURITY, SUPPORT and CODE_OF_CONDUCT in
    both languages). It also reports a pairing exemption whose counterpart
    has appeared since, and its one exemption — the requirements register —
    states the real reason (it is Chinese-only by decision and does ship).
    The stale copy of that exemption is gone from the style gate.
  - `scripts/doctor.mjs` is named in the type gate's `include` instead of
    reaching it only through a test's import.
  - The doc-consistency scope no longer lists CONTRIBUTING.md twice (its
    summary said 32 files for 31), and its peer-version rule reports the day
    the peer floors stop being release candidates, when it would otherwise
    match nothing and pass in silence.
- **Release and patrol scripts (#87 c, d).** The npm dist-tag now comes from
  the script that already owns the tag/version rule:
  `node scripts/check-release-tag.mjs --dist-tag` answers `next` for ANY
  prerelease segment, where the workflow's list of four identifiers let a
  version such as `0.30.0-preview.1` through to `latest`. The tag check also
  refuses a version that is not `MAJOR.MINOR.PATCH` with an optional
  `-prerelease`. The peer-canary's scratch install turns pnpm's release-age
  window off (`--config.minimum-release-age=0`, as the release workflow's
  install does), so a `next` line published inside the 24-hour window is no
  longer refused and reported as a failed install; and it no longer re-runs
  the composition boot test that `pnpm test` already includes. The publish
  step's change is covered by the workflow-text assertions only — it has not
  run on a release runner.
- **The doctor's per-distro probes go out as composed batches, and one stuck
  probe settles inside the runner's budget (#85).** Every fact the doctor read
  in a distro was its own `wsl.exe` — 15 spawns in the quick profile, 29 in a
  full run — and each spawn's startup delay is the one cost concurrency cannot
  remove. The pure reads now ride one composed `sh` script whose emitters each
  print a `KEY=value` line (multiline readings ride base64), and the
  systemd-class commands — `systemctl --user`, `loginctl`, the stale-scope
  report — ride a small second batch with a `timeout` on each, so a wedged
  user manager costs its own slice instead of the run. A quick run pays two
  in-distro spawns and a full run about eight; the fix rechecks (scope sweep,
  cache purge, bwrap install) keep their standalone probes. The new
  `--probe-timeout <ms>` bounds one batch probe's deadline (the shared 60 s
  default stands without it), and both in-app runners pass it with `2T + 2s`
  strictly below their budget (the 2 s is the flake-retry settle), so a stuck
  probe lands as the row's own `unknown` instead of vanishing under the outer
  kill's generic timeout. The two `wsl.exe --list` spawns of the human-only
  surveys no longer run for `--json`. The composed batch was verified against
  a real distro: 19 facts in one spawn.
- **The doctor and sandbox suites run on Windows too (#89 d).** Both skipped
  themselves whole on `win32` because their fake `wsl.exe` was a `#!/bin/sh`
  script, and Windows cannot execute one — so the platform this plugin runs
  on had no unit coverage of the doctor or the sandbox probe at all.
  Windows resolves the real `System32\wsl.exe` before `PATH`, so no PATH
  fake can shadow it; the fakes are Node scripts now, and the code under
  test grew the one seam that makes that work: the doctor takes
  `--wsl <script.mjs>` / `--cmd <script.mjs>` (a path ending in `.mjs` runs
  under the current runtime), and the sandbox core treats a `.mjs` `wslPath`
  the same way. No production path names a `.mjs`; a nonsensical value fails
  closed at spawn. The doctor suite's two checks that would write the
  runner's real git config through an unfaked `git.exe` defer with `skip()`
  on Windows; everything else — the probe batches, the fault injections, the
  spawn counts — runs there now.
- **The probe suite bounds each probe and cleans up after itself (#90).** The
  four no-boot probes (agent, exec, substrate, watch) share
  `test/probe/probe-env.sh` and `test/probe/check.mjs` now: the distro comes
  from `DSH_WSL_ENV_DISTRO`, then `WSL_DISTRO_NAME`, and a host that names
  neither is refused loudly instead of the embedded Node silently probing a
  distro called "ubuntu"; the fnm PATH fallback and the `check()`/`Skip`
  runner live in one copy. Every probe runs under its own deadline
  (`DSH_WSL_ENV_PROBE_TIMEOUT`, default 900 s) and a timeout is its own
  `FAIL <probe> (timeout …)` verdict — a wedged probe no longer holds the
  suite with nothing on the terminal (the output goes to the detached log).
  Probe scratch directories go through EXIT traps on every exit path, not
  just the happy one; watch's cleanup covers every directory its counter
  handed out (the fixed loop covered six of seven and left one behind per
  run), and the doctor's home-writability probe removes its temp dir when
  the batch is killed halfway. The bundle's `--redact` also replaces the
  DISTRO user's home (it rides the identity row and is not the host's home
  on a real Windows machine — the old split left the distro user name in
  the attachable file). RELEASING.md now states what the launcher
  really does: it closes ordinary Harness processes itself, announcing the
  PIDs, and `--wait-only` keeps the manual-close workflow — it never merely
  "waits until it exits".
- **The web client is under the type gate (#89 e, f).** `client.js` — the
  plugin's 1 800-line browser entry, loaded through the harness's web-client
  loader — was only syntax-checked. `tsc --noEmit` now covers it, and the
  file is typed to zero errors with JSDoc: its wire and state shapes reuse
  the built modules' exported types (`DistroStatusView`,
  `PluginVersionView`, …), and the browser surface it touches is declared
  locally — one `ClientPlatform` sample of `globalThis` — rather than by
  adding a DOM lib, which would have let Node-side code use `document` too.
  No runtime behavior changed; the browser e2e suite and the client's 25
  unit checks pin that. The gate changes around it: the style gate now
  requires every `test/*.test.mjs` on disk to be listed in both unit
  scripts, the three byte-identical fake-resident `close()` copies share
  `test/resident-close.mjs`, and the process-tree check polls for the clean
  tree instead of sleeping a fixed 4.5 s.

### Verification

- `pnpm test`, `pnpm run test:coverage`, `pnpm run test:browser` and
  `pnpm run e2e:install` passed (2026-11-25); the e2e leg upgraded the newest
  published stable (0.29.0) to this version and booted it with all three
  takeovers served by this plugin. The closed-app real-machine probe suite was
  not run while preparing this release; the tag's candidate and post-release
  gates produce their own official-package evidence.

## [0.29.0] - 2026-11-23

WSL panel release: diagnosis and repair are separate actions, with clearer
progress feedback and accessible controls.

### Changed

- **Full diagnosis is read-only.** Repairing plugin-owned state now requires a
  separate explicit action, followed by verification; it does not install
  packages or rewrite Windows configuration.
- **The WSL panel is more concise and accessible.** Detailed guidance starts
  collapsed, and checks/repairs state the current action and possible distro
  startup without inventing progress or elapsed-time estimates. Controls work
  with the keyboard, and status/error updates expose screen-reader semantics.
- **Release workflow hardening.** The workflow default permission is now
  `contents: read`; only the publish job holds `contents: write` and
  `id-token: write`. The `upload-artifact` and `download-artifact` actions are
  pinned to commit SHAs like the other actions. No plugin runtime behavior
  changed.

### Verification

- `pnpm test`, `pnpm run test:coverage`, and `pnpm run test:browser` passed.
  The Windows/WSL real-machine probe suite was not run in this Linux
  environment, which has no WSL or Harness installation.

## [0.28.0] - 2026-11-22

Release-evidence release: the official-package smoke gates publication and
post-release verification end to end on a real runner, the local probe suite
closes the app itself, and the hosted gate's evidence became falsifiable. No
plugin runtime behavior changed.

### Added

- **`pnpm run probe:all-closed` closes ordinary Harness processes itself.**
  The local full-suite entry ends any running Harness (a leftover probe
  instance counts) with a process-tree kill, waits for the exits, and then
  runs the suite; a probe instance that survives the close is refused
  fail-closed, and a failed taskkill surfaces instead of silently sharing the
  machine with the suite. The hosted gate drives the same runner in wait-only
  mode, so its evidence stays synchronous with the step that reads it.

### Changed

- **Release workflows now gate publication and post-release verification
  through official-package smoke evidence.** The existing source compatibility
  gate remains authoritative for full Windows/WSL probe coverage. The
  candidate tarball is packed on Linux so the shipped shell scripts keep their
  executable bits; the official installer resolves from the official CDN's
  exact-version path; the smoke verifies the installed `dsh --version` and
  runs a shell command, a workspace file operation, and a sandbox refusal
  through the tarball-installed plugin on a headless official-CLI boot with
  the plugin's shell executor mounted; `workflow_dispatch` dry-runs the
  candidate path without publishing. Validated end to end by dispatch dry run
  44926384431; hosted WSL provisioning is watchdog-protected against runner
  hangs.

### Fixed

- **The hosted Windows gate's probe evidence is falsifiable.** The suite runs
  against a staged ext4 checkout instead of a silent base64 handoff, requires
  positive probe evidence, derives the suite pass count from the summary, and
  asserts the bwrap marker and dbus prerequisite; documentation claims that
  no real FULL PASS run backed were downgraded. The terminal probe pins
  `/bin/bash` and runs against a prewarmed distro, so first-run provisioning
  output can no longer be mistaken for terminal results.
- **`pnpm run sync:windows` verifies the Windows mirror's content and tolerates
  the drvfs metadata.** The script excludes the untracked agent artifacts
  (`.v2c`, `.video_agent`), skips the utime/chmod/chown calls the `/mnt/c`
  mirror rejects, tolerates the additive mirror's extra files, and fails only
  when a source file is missing or differs. A confined shell's read-only
  `/mnt/c` now reports the `danger-full-access`/plain-terminal remedy instead
  of a tar error.

## [0.27.0] - 2026-11-19

Minor release: harden the opt-in sandbox's process-authority surface and add the diagnostics and panel upgrades around it.

### Added

- **The WSL environment panel now shows the plugin's version and upgrades it
  in one click.** A **插件版本** card reports the installed and running
  versions, asks the host's plugin manager (`listVersions`) for the newest
  installable stable release, and labels a newer compatible release with a
  reminder. **一键升级** posts to the new `wsl-plugin-update` route, which calls
  the host's `updateBundle` only after that click; the panel reports
  `applied`, `restart-required`, rollback, pending build scripts, and a
  `not-updatable`/old-host fallback instead of claiming success. The route
  caches its read for `wsl-plugin-update.cacheMs` (ten minutes by default), and
  the periodic check remains read-only.

- **The WSL environment panel clears stored check results.** Each checked row
  offers **清除** and the card offers **清除全部**: both `DELETE`
  `/api/wsl-env/status` (with or without `?distro=<name>`), which drops the
  in-memory and persisted verdict so the next load shows "not checked" again.
  Clearing is host-local — it lists and probes no distro — so it still works
  when `wsl.exe` or the doctor is unavailable; the panel disables it while a
  check is in flight so an answer cannot restore a cleared row.

- **`socketIsolation` masks the sockets a confined process would use to escape
  the mount profile.** The key applies to the command, write and routed rows
  (`wsl-shell`, `wsl-fs`, `fs-routing`). `off` keeps the previous behavior;
  `session-bus` binds `/dev/null` over `$XDG_RUNTIME_DIR/bus` and
  `$XDG_RUNTIME_DIR/systemd/private`, so `systemd-run --user`/`systemctl --user`
  fail inside the profile; `strict` also masks `/run/dbus/system_bus_socket`,
  the container sockets the distro user can reach, and `/run/WSL` — the WSL
  interop transport — so a Windows executable copied into the workspace fails
  at the host bridge. The doctor's
  `sandbox.isolation` row reports the effective stance and the detected
  surfaces; `pnpm run preset --socket-isolation` (or `--strict`, which also
  enables the `/mnt` mask) writes the nested rows, and the top-level
  `fs-routing` row takes the same value by hand. The masks are a narrowing,
  not a closure: same-user `/proc` and other IPC remain, the distro-wide
  interop switch is still `[interop] enabled=false`, `enforcement` stays
  `partial`, and `pnpm run probe:sandbox` proves the default reaches the user
  manager while both stances do not (and strict blocks a copied PE).

- **The doctor names the effective `workspace-write` writable roots, and a
  real-machine probe proves them.** `sandbox.grants` lists the `writableRoots`
  configured on both nested rows, expands `~`, checks the physical-directory
  rule, names a missing, unreadable or symlinked root with its remedy, and
  warns when `wsl-shell` and `wsl-fs` disagree. `pnpm run probe:cache-write`
  drives the per-command bwrap profile and the session runtime with a temporary
  cache root: the granted directory is writable and an ungranted sibling stays
  `EROFS`.

### Changed

- **The panel's check actions are two fixed buttons: 快速检查 and 完整检查.**
  No row relabels its action to **重新检查** after a result, and the full run
  no longer appears as **修复** when it can repair plugin-owned state. Both
  buttons are present before and after a check, and every click runs the doctor
  again; **完整检查** still performs the `--fix-owned` run and shows its
  before → after rows.

## [0.26.4] - 2026-11-18

Patch release: bound a wedged resident agent's request, localize the remaining
UI text, harden the v7 FS frame, and keep the picker's category level in one
language. Documentation and internal refactors ride along.

### Fixed

- **The picker's first category level no longer mixes two languages.** The
  entries were labelled before `preferredDistro`/`homeOf` awaited, while the
  crumbs were labelled after; if the harness's stored locale preference
  arrived during those awaits, one level rendered half in the default OS
  language and half in the chosen one. Build every label after the awaits so
  one response uses one catalog.
- **Protocol hardening for the v7 FS frame (#55).** Four independent gaps:
  an out-of-order FSB record is now refused as `FS_IO_ERROR` instead of being
  attributed to the next op by line position; the FS budget grows with the
  content a `write`/`move` must handle (30 s base, one second per MiB, ten
  minutes maximum) instead of failing a multi-GB move at a fixed 30 s; the
  directory picker and port survey now pass explicit capture caps instead of
  allowing a transport-sized RES line; and the SETENV section of
  `docs/AGENT-PROTOCOL-V7.md` names the real two-field frame.
- **All plugin-authored UI text follows the harness locale (#50).** The status
  route's errors, the open-in-app route's refusals, the directory picker's
  breadcrumbs and branch labels, and the `/wsl-doctor` command's usage,
  errors, description, and hint were hardcoded Chinese while the rest of the
  plugin followed the Language setting. They now render through
  `src/messages.ts`; a new style check rejects raw CJK literals anywhere under
  `src/` except the catalog, so the next such string fails the gate instead of
  reaching an English-locale user.
- **A written request that is never ACKed no longer hangs the agent queue
  (#49).** The execution watchdog was armed only by the dequeue `ACK`, so a
  resident that stayed alive but stopped dequeuing (a wedged `wait`, a blocked
  stdin pipe) left the request pending forever and the serial queue behind it
  blocked. A separate, looser frame-written ceiling (120 s) now turns that
  state into a transport failure: the resident is killed, the request fails as
  unknown-state/`AgentUnavailableError`, and the caller's usual fallback
  applies. An ACK replaces it with the existing execution budget.

### Changed

- **Release and CI hardening (#52).** The release workflow now compares the
  registry's `dist.integrity` with the local `npm pack` product, not just the
  file count and readme name; the stale `0.2.1-rc.2` entries were removed from
  `minimumReleaseAgeExclude` and the restore condition is recorded; and
  `docs/RELEASING.md` records the deliberate decision to run `npm-publish`
  without required reviewers. The nightly `probes` schedule and its
  `probe-heartbeat` were removed after confirming no self-hosted runner is
  registered for the repository: the manual `probes` dispatch now fails loudly
  when the runner has no WSL topology, and real-machine evidence comes from the
  local closed-app suite (`test/probe/run-all-when-closed.sh --include-fs`).
- **The filesystem and shell providers share their runtime bookkeeping and
  config narrowing (#54).** The two classes kept identical maps for distro
  homes, held session runtimes, the session-runtime preflight, and the `auto`
  verdicts; a semantic change had to be made twice. Those four now live in
  `ProviderRuntimeBook` (`provider-common.ts`), and the 30 repeated
  `this.config as unknown as …` casts collapse to one private `wslConfig`
  accessor per row. No behavior change; the provider, session-runtime, and
  boot suites pin the existing semantics.
- **The takeover report identifies providers by a symbol brand, not
  `instanceof` (#53).** `takeover-report` used to import the three provider
  classes to tell this plugin's `subprocess`/`fs`/`directoryPicker` from the
  shipped ones, which pulled the whole filesystem provider graph — including
  `agent-shared`'s module-load script digest — into every diagnostic surface
  that reads the report, including the preset realm. Each provider now carries
  a `Symbol.for` brand on its prototype and the report compares that, so the
  doctor snapshot loads only the marker module. A static import-graph test
  keeps the provider stack out of `lib/takeover-report.js`.

### Documentation

- **Documentation and comment drift swept, with the peer floor now checked
  mechanically (#51).** SUPPORT advertised the old `0.2.2-rc.1` peer floor;
  `lint:docs` now compares the support page's version literals with
  `package.json` and fails on a stale one. API and CONFIGURATION gained the
  `./open-in-app` / `wsl-open-in-app` surface, CONFIGURATION documents the
  host `directory-picker-browse-surface` row and the command-only scope of
  `/mnt` masking, REQUIREMENTS' R20 test count and R29/R30 baselines are
  current, the roadmap and parity notes state their real baselines, and four
  displaced or duplicated source comments were put back on their declarations.

## [0.26.3] - 2026-11-17

Promotes 0.26.3-rc.0 after the HMR gate passed: a 0.26.1 profile with a live
session upgraded through the plugin manager returned `application: applied`
with no rollback, and after a restart the three takeover services were this
plugin's classes. No code changes since the release candidate; its notes
follow.

## [0.26.3-rc.0] - 2026-11-17

First release candidate for 0.26.3: a live enable or HMR upgrade no longer
rolls back on the three same-name takeovers, the in-app doctor names the
provider that is actually serving them, and the directory picker survives a
WSL that cannot answer.

### Added

- **The in-app doctor names the provider actually serving the three takeover
  services.** `providers.takeover` (the `wsl_doctor` tool, `/wsl-doctor`, and
  the sidebar panel) reports which class serves `subprocess`, `fs`, and
  `directoryPicker`; a failed live takeover — the HMR upgrade that renders
  `service "subprocess" has been registered at <LocalSubprocessRuntime>` and
  rolls back (#39) — now shows as a warning with the restart/install remedy
  instead of a silently healthy report. The standalone CLI cannot observe live
  services, so the row exists only on the in-app surfaces. See
  [DIAGNOSTICS.md](docs/DIAGNOSTICS.md#effective-providers-in-app-only).
- **`test/hot-swap.test.mjs` pins the live same-name swap semantics.** It
  mounts the real `LocalSubprocessRuntime` and the rows the loader actually
  uses against the host's cordis and asserts the states the install path
  depends on: the rejected immediate registration while a live consumer holds
  the provision, the takeover after the release, the idle swap, and the
  deferral of all three takeover rows. A host change that alters the race
  fails this file instead of a user's upgrade. The release gates now also name
  the real-machine HMR update path
  ([MIGRATION.md](docs/MIGRATION.md#gates-a-release-must-clear)).

### Fixed

- **The directory picker browses Windows directories even when WSL is
  unavailable.** `list()` resolved the preferred distro before the host walk;
  on a machine where `wsl.exe` cannot answer (not installed, broken, or a
  failing probe) a Windows folder could not be listed at all. The preferred
  distro is only the dialog's Home affordance, so its failure now falls back to
  the host home while a cancelled call still cancels; distro levels still
  surface their own error. Caught by the Windows CI leg of
  `test/provider-takeover.test.mjs`, which now pins the fallback.
- **The directory picker's one-shot fallback listed an empty directory.**
  `runCapture` strips NUL bytes because `wsl.exe` writes its own diagnostics as
  UTF-16LE, but the fallback feeds it `find -print0` output, whose NUL
  separators are data: every name collapsed into one and the level came back
  empty whenever the resident agent was unavailable (a stopped distro's first
  browse, or an exhausted rebuild budget). The picker now uses
  `runCaptureRaw`, which keeps the separators while the generic capture keeps
  its UTF-16 recovery. Found and pinned by
  `test/provider-takeover.test.mjs`; `test/wsl.test.mjs` pins both capture
  contracts.
- **A live enable or HMR plugin upgrade no longer fails on the three
  same-name takeovers, so the plugin manager no longer rolls the update back
  (#39).** The `subprocess`, `fs`, and `directoryPicker` rows used to register
  their providers immediately; when the outgoing shipped provider was still
  registered — the HMR `updateBundle` window, or a busy-profile enable — cordis
  threw `service "…" has been registered at <…>`, the row entered FAILED, and
  `updateBundle` deleted the target version and reinstalled the old one. The
  rows now mount through `src/service-takeover.ts`:
  they register immediately when the name is free (the cold path, unchanged)
  and otherwise stay active, watch `internal/service` for the slot, and
  register when the outgoing provision releases. The install/update succeeds;
  the takeover lands when the shipped provider drains, or at the next restart
  when a dependent outlives the recomposition. The in-app doctor's
  `providers.takeover` row names whichever provider still serves a name
  ([LIMITATIONS.md](docs/LIMITATIONS.md#enabling-the-plugin-on-a-running-profile)).

## [0.26.2] - 2026-11-17

One theme: a broken distro's failures surface as the program's own —
actionable exit codes and remedies instead of opaque provider errors — while
the doctor's quick pass spots the missing tools before the model does.

### Fixed

- **A search in a distro without ripgrep reports rg's failure, not an opaque
  provider error.** The file-search tool reads rg's exit dialect (`1` = no
  matches, `2` = rg failed), but `search-exec.js` treated only
  `AgentUnavailableError` as a cue: the native resident's `SpawnError` — a
  missing `rg` on the PATH the agent inherits from `wsl.exe`, which never
  holds `~/.local/bin` — rejected `done`, and the tool rendered
  "subprocess failed before reporting an outcome (ripgrep provider failure)".
  The handle now synthesizes the documented shape: exit 127 with a message
  naming the program, the distro, the user-local-PATH cause, and the
  `scripts/bootstrap.sh <distro> --install` remedy. A missing working
  directory becomes rg's error code 2 with the relay-shaped `chdir(...)` line
  — never `1`, which the tool reads as "no matches". The one-shot fallback
  translates the relay's `execvpe(rg) failed: No such file or directory` the
  same way, and pins `WSL_UTF8=1` so that line (and every other relay
  diagnostic) arrives readable. A spawn failure deliberately does not retry
  one-shot: `wsl.exe --cd` does not fail on a missing directory — it warns and
  runs the command in `/` — so the retry could turn a wrong directory into a
  successful empty search. Pinned by `test/search-exec.test.mjs`;
  `docs/LIMITATIONS.md` and `docs/ARCHITECTURE.md` record the failure shapes
  and the PATH fact.

- **A git snapshot on a distro without git reports git's failure instead of a
  silently empty change review.** `git-exec.js` had the same only-
  `AgentUnavailableError` cue: the native resident's `SpawnError` (a missing
  system `git` on the agent's inherited PATH) rejected `done`, and the
  one-shot fallback would have been worse — `wsl.exe --cd <missing>` runs git
  in `/`, where "not a git repository" reads as "no changes". The handle now
  settles a missing program as exit 127 with the bootstrap remedy, a missing
  directory as git's own `fatal: cannot change to ...` at exit 128, and
  post-processes the one-shot relay's `execvpe(git) failed` / `chdir(...)
  failed` lines into the same shapes (that path now pins `WSL_UTF8=1`). The
  relay parsers are shared from `wsl.ts` (`execProgramFailure` joins
  `workdirFailure`); pinned by `test/git-exec.test.mjs` and
  `test/shell.test.mjs`, with `docs/LIMITATIONS.md` and
  `docs/ARCHITECTURE.md` recording the contract.

- **A discovery answer's UNC translation no longer depends on the transport.**
  When the host has no Windows git, the snapshot's sentinel `rev-parse`
  discovery call routes into the distro; with the resident out, the one-shot
  fallback returned that call's Linux absolute paths untranslated, so
  `workspace-changes` resolved them in the host's coordinate system instead of
  `\\wsl.localhost\<distro>`. The fallback now passes the delegated stdout
  through `translateDiscoveryOutput` exactly as the agent path does, carrying
  the delegate's per-stream cut flags over. Pinned by
  `test/git-exec.test.mjs`.

- **The directory picker can no longer create a directory in `/` while
  reporting the requested target.** `createDirectory`'s one-shot fallback ran
  a relative `mkdir -- <name>` under `--cd <parent>`; a parent that vanished
  makes `wsl.exe` warn, run in `/`, and exit 0 — where a writable root (a
  root-default image) turns that into a created `/name` reported as the UNC
  target. The argv now names the absolute target on both transports
  (`distroMkdirArgv`), and the picker maps the agent's `CwdError` /
  `SpawnError` to `DirectoryPickerError` instead of leaking an opaque provider
  error. Pinned by `test/listing.test.mjs`; the peer-bound row itself remains
  probe-covered.

### Changed

- **The doctor's quick pass now includes the optional-tool probe.**
  `tools.rg`, `tools.git` and `tools.inotifywait` ran only in a full scan, so
  a distro without ripgrep surfaced at the model's first `grep`/`glob` and not
  in the sidebar's quick check. One combined in-distro probe (a single
  `wsl.exe`, not three) now answers all three in the quick profile too; a
  missing `rg` warns with the install remedy, and a probe that answers nothing
  reports `info` instead of fabricating "missing". Pinned by
  `test/doctor.test.mjs`; `docs/CONFIGURATION.md`, `docs/QUICKSTART.md` and
  `docs/DIAGNOSTICS.md` describe the quick scope, and the READMEs' `glob`/
  `grep` troubleshooting row names the failure (exit 127) alongside the
  slowness.

## [0.26.1] - 2026-11-16

One theme: the peer self-check now answers for the set the running plugin
actually loads, so a stale tree beside the runtime mirror can no longer fail
it; the README/docs pass that leads with the desktop-app path ships too.

### Fixed

- **The `peers.versions` self-check no longer reports a stale `node_modules`
  above the runtime mirror.** A linked plugin's declared peers are resolved by
  the host's profile projection onto the installation's single copies, but the
  doctor is a separate process: its native lookup walked past the mirror into
  whatever `node_modules` sat above it — after a harness upgrade, the previous
  installation's tree — and failed the check against versions the plugin never
  loads. The in-app spawners now hand the versions this process resolved to the
  doctor in `DSH_WSL_DOCTOR_PEERS`; a present map is authoritative even when it
  is partial or empty, so a peer the host could not resolve is unchecked rather
  than backfilled from the plugin's tree. The standalone CLI, which has no
  projection, counts only a copy at the plugin's own peer position and reports
  peers it cannot see as unchecked instead of failed.
  Pinned by `test/doctor.test.mjs` (host-map preference, malformed-map fallback,
  the peer-position walk, and the collector's hand-off).
  `docs/DIAGNOSTICS.md`, `docs/ARCHITECTURE.md` and `docs/PEER-PARITY.md` record
  the two answers and why they differ.

### Documentation

- **The user-facing docs demonstrate only the desktop app's path.** The
  Windows desktop app ships no `dsh` executable, so the install, verify,
  upgrade, uninstall and troubleshooting steps no longer present the
  `dsh ...` forms of the npm CLI distribution as an alternative — the
  Plugins page, the profile's `package.json` and `cordis.patch.yml`, and the
  doctor surfaces are the only demonstrated way. The CLI keeps one home: the
  README's "Do I need this plugin?" decision table, where it is the
  alternative to this plugin, not a way to use it. MIGRATION's local
  verification block, the ROADMAP-1.0 P1.3 gate, the first-use record
  template, the probe profile headers (the `dsh wslfs ...` lines become the
  real `ELECTRON_RUN_AS_NODE` launch documented in the header of
  `test/probe/run.sh`) and the update-check service comment carry the same
  reality; the CHANGELOG's older entries are history and stay as written.

- **The README pair is now a one-page pitch: a one-line definition that
  names DSH's two delivery forms and the one combination the plugin serves,
  a bilingual without/with diagram pair, a three-step install, and short
  sections that link the owning document for every detail.** The diagrams
  carry the core pain and label the two workspace modes — a Windows
  workspace gets CMD/PowerShell, a WSL workspace only reaches POSIX through
  stateless `wsl.exe` wrappers — and the first "Why this plugin" bullet
  states it. The contrast table, the doctor walkthrough, the configure
  table and the architecture/sandbox detail moved out of the README; the
  CLI install commands moved to QUICKSTART §0, the upgrade/uninstall and
  no-host-patch notes to QUICKSTART §2, the "Why Linux, not PowerShell"
  essay into VALUE's six-sources section, and VALUE also gained a
  Remote-SSH comparison for the Windows host (reach, sshd setup, in-distro
  footprint, sandbox). Anchored headings keep their names, the decision
  table stays, and the sandbox section keeps the `partial` wording. The
  diagram SVGs ship in the tarball. `pnpm test`: 119 pass.

## [0.26.0] - 2026-11-12

One theme: adapted to DeepSeek Harness `0.2.2-rc.2` without patching the host —
installation stays plugin-only, and a WSL workspace gains the durable
open-in-app bridge plus a visible host-mode guard.

### Changed

- **Installation is plugin-only: the plugin no longer patches the installed
  desktop app.** The durable open-in-app bridge lives entirely in the
  `wsl-open-in-app` row; the plugin never edits `resources/app.asar`. That
  simplifies upgrades on both sides: replacing the desktop app cannot drop the
  bridge, and updating the plugin needs only a reinstall and restart — no
  archive re-patch, no post-upgrade re-patch checklist, and no local byte
  patching of the host bundle. The shipped "Open in app" item still inherits
  `ELECTRON_RUN_AS_NODE` and remains an upstream fix; the plugin's
  **在 VS Code 中打开（WSL）** item works on an unpatched archive.
  `test/probe/open-in-app-patch.sh` now only reports the bridge and archive
  state instead of prescribing a patch.

- **Chinese versions of the community documentation.** README, QUICKSTART,
  CONFIGURATION, LIMITATIONS, DIAGNOSTICS, COMPATIBILITY, PERFORMANCE,
  MIGRATION, API, ARCHITECTURE, CONTRIBUTING, SECURITY, SUPPORT,
  CODE_OF_CONDUCT and VALUE now ship with Chinese pages alongside English;
  the npm tarball carries both sides of every pair.

- **Adapted to DeepSeek Harness `0.2.2-rc.2`.** The peer floor moves from
  `>=0.2.2-rc.1` to `>=0.2.2-rc.2` and the dev pins follow the rc.2 line; the
  web client declares the conversation, context-menu and session UI packages
  its new surfaces use. The parity audit was re-walked against the rc.2
  tarballs: `dsh-fs-local` is 1035 lines (its permission/IO arms now route
  through `fsErrorFromErrno`), `dsh-bash-local` is byte-identical, and hashes
  plus line references are in `docs/PEER-PARITY.md`.

### Added

- **A durable open-in-app bridge.** The
  `wsl-open-in-app` row registers `POST /api/wsl-env/open-in-app` on the
  authenticated `/api` channel, and the Session header menu gains
  **在 VS Code 中打开（WSL）**: it converts a WSL UNC workspace to its
  `vscode-remote` URI and launches VS Code with `--folder-uri`, landing in
  Remote-WSL instead of the 9p share. The route scrubs `ELECTRON_RUN_AS_NODE`
  from the editor child's environment only; deleting it from the Host process
  environment breaks Node-mode helpers such as the Windows Job runner. The
  shipped "Open in app" item remains broken until upstream scrubs its own child
  environment. The route refuses every non-WSL path.
  `docs/UPSTREAM-OPEN-IN-APP.md` records the remaining upstream fix.
- **A distro workspace opened without the distro environment is now called out.**
  When a workspace inside a WSL distro runs a non-WSL preset — recorded Windows
  access (9p), a session that became interactive before adoption, or a profile
  without the WSL preset — the session shows a persistent warning above the
  composer naming the consequence (PowerShell commands, 9p file access, no Linux
  toolchain) and the fix that applies: a one-click switch while the session is
  blank, and the `windowsWorkspaces` correction once a turn has started. The
  session header keeps a small **WSL工作区正以Windows模式打开** marker after the warning is
  collapsed, the **WSL environment** panel lists the recorded directories, and
  `auto-preset` logs the state and publishes it as a runtime-context entry so the
  model does not assume a Linux toolchain. The reminder is plugin-owned client UI;
  `docs/UPSTREAM-SESSION-NOTICE.md` still records the general upstream gap.

### Fixed

- **The open-in-app route classifies a rejected launcher.** A launcher that
  throws or rejects now answers the same `502` as a failed spawn instead of
  letting an unhandled rejection escape the request handler.

- **The host-mode advisory and adoption fail open.** A settings read that
  throws is treated like an unavailable record: the web reminder falls back to
  the `wsl` target and warns instead of disappearing. `auto-preset` treats a
  throwing volatile `windowsWorkspaces` getter as an empty record, so a config
  read can neither silence the warning nor fail session creation, and a host
  payload without an agent context still logs the advisory.

- **The creation-time preset binding calls the host's current API again.** The
  host replaced `sessionController.agents.ensureSession(sessionId, cwd, …,
  presetId)` with `agents.createSession({ cwd, agentPreset, … })` in 0.2.1; the
  old wrapper had been silently inactive since, so a distro workspace's first
  mount could still be the host preset until the deferred adoption ran. The row
  now fills `agentPreset` in the create request (forwarding `sessionId` and
  `reusable` untouched), retries with the caller's choice when the preset
  registry refuses the target, and reports its state as the doctor's
  `session.preset-seam` check — a warning instead of a log line when a future
  host changes the shape again.

## [0.25.0] - 2026-11-11

One theme: the model reads its prompt facts in the distro's own terms, and
`workspace-write` can grant the toolchain caches the policy had always
advertised.

### Added

- **`writableRoots` on `wsl-shell` and `wsl-fs`.** `workspace-write` still grants
  only the session workspace and the temp areas by default, but a row can now
  name extra distro directories to bind read-write — the package-manager caches
  npm, pnpm and cargo write under `$HOME`, and a linked worktree's shared Git
  directory. Entries accept `~`/`~/...` and absolute Linux paths, must be
  existing physical directories, and are ignored when already writable inside
  the workspace, `/tmp` or `/dev/shm`, or nested inside another grant. The two
  rows should carry the same list. `pnpm run preset --writable-roots
  '~/.npm,~/.cache'` writes it into both nested rows of the printed block.
  CONFIGURATION documents the cache recipes and the security trade-off.

- **Prompt adapters for the Windows-shaped prompt facts.** A WSL session now
  carries a one-sentence `wsl:shell` note (the shell tool is named `bash` but
  runs the distro's login shell with `-lc`), a POSIX-only `sandbox:policy` line
  built from `ctx.sandboxPolicy` (mode, workspace and `additionalWritableRoots`,
  no UNC path, plus the conditional `partial` enforcement note), and no
  `harness:source` value — the host's `app.asar` Windows path is not a readable
  checkout from the distro. The adapters are temporary and each names the
  upstream change that retires it in
  [docs/UPSTREAM-PROMPT-ADAPTERS.md](docs/UPSTREAM-PROMPT-ADAPTERS.md).

### Changed

- **A ready preflight verdict is log-only.** Only a blocked `wsl-preflight`
  verdict reaches the session's runtime context, and its remedy is marked as
  operator action (ask the user before running anything). "The prerequisite is
  usable" is not a model action; it stays in the host log, which still carries
  the verdict on every session.
- **`ready` no longer promises the next command.** The `wsl_doctor` tool
  description and its ready note say ready covers the checks in that run; the
  older "the first command should succeed" was a step past what the probes
  prove. The doctor and quickstart docs, and both READMEs, state the same.

### Fixed

- **Confined WSL operations now honor the policy's `additionalWritableRoots`.**
  The fence accepted a same-distro UNC extra root while the bwrap profile (and
  the confined-write resident's cache key) dropped it, so an approved write
  failed with `EROFS` or `FS_IO_ERROR`; a Linux-spelled entry was refused by the
  fence even though it is the execution-world spelling. Both sources now resolve
  through `lib/writable-roots.js` into one effective Linux list used by the
  command profile, the confined-write resident and the session runtime, and the
  session-runtime keys include the grants.

## [0.24.0] - 2026-11-10

One theme: the diagnosis becomes something to act on — a sidebar panel
that checks a distro and repairs the plugin-owned state — while the
doctor's catalog is triaged and answers the effective configuration.

### Added

- **A diagnostic status panel with a safe repair action, and a real choice when
  a WSL workspace is added.** The navigation column now carries **WSL
  environment**: the installed distros with an on-demand quick doctor check per
  distro (bwrap, systemd, Linger and the other prerequisites, through the same
  standalone CLI as `/wsl-doctor`). A checked row also offers a full run, labeled
  **修复** when a finding is repairable and **完整检查** otherwise: a `POST` to
  the same authenticated route runs the doctor with `--fix-owned`, sweeps stale
  session scopes and purges a broken agent cache, then re-verifies both and
  answers with the before → after `fix.*` rows. The result names what was
  fixed, what failed re-verification, and what remains manual, so the button
  never promises a fix it cannot apply. Each checked row carries its last check
  time (date and time, with a relative hint), its source (manual or the page-load
  background refresh), and a result structure — per-status totals and
  per-section tallies — so the next action is visible at a glance. The last
  result per distro is persisted under
  `$DSH_HOME/cache/dsh-plugin-wsl-env/status.json` (falling back to `~/.dsh`),
  so a page reload or an app restart still shows it; on load, stored results
  for running distros are re-checked in the background, and a failed
  background run overwrites the stored result exactly as observed. Results are
  never labeled expired. The panel opens no workspace, runs no session, and never installs packages or
  rewrites Windows-owned configuration; a click is the only thing that boots a
  stopped distro. Adding a workspace through the picker now asks once how a
  distro folder is opened — **Remote WSL** (the default) or **Windows access**
  (the folder as a 9p share under the host environment). The choice is
  persisted in the `auto-preset` row's `windowsWorkspaces` volatile field, which
  the auto-preset hook reads so later sessions in that workspace keep the host
  preset; the prompt switches the workspace's blank session before its first
  turn.

- **A checked distro row expands to every check the run executed.** The row
  already showed the failures, the warnings and the per-section tallies; a green
  verdict was still an assertion the user had to trust. **查看检查详情（N 项）**
  now opens the full list, grouped by the doctor's sections (host / sandbox /
  session / conf / net / agent), each row with its status mark, id, evidence and
  (for a non-ok row) its remedy. The catalog rows a quick run never touches are
  counted in one line — "the full run covers N more" — instead of being listed
  as fake results, and the list is part of the persisted view, so a reload keeps
  it. The detail is also carried for `error` rows (empty) and for older stored
  views (defaulted), so a stale cache cannot break the panel.

- **`--fix` repairs the agent cache too, and `--fix-owned` scopes a run to
  plugin-owned state.** A non-executable (or non-runnable) entry under
  `~/.cache/dsh-wsl/agent` is purged and re-inventoried, and a failed handshake
  is re-probed after the purge. `--fix-owned` narrows the fix loop to the stale-scope sweep and the
  cache purge (it implies `--fix`, skips the package install and the Windows
  git whitelist, and refuses `--install`); the sidebar's repair action uses it.

- **Four checks for failure modes the catalog missed.**
  `functional.native` execs the cached native binary and verifies its HELLO
  self-digest against the content-addressed cache directory (`skipped` on a
  fresh machine, `fail` under `agentBackend: native`, `warn` under `auto`);
  `agent.home-writable` creates and executes a temp file under `$HOME` to catch
  a read-only home or a `noexec` mount before the native cache is extracted;
  `host.disk` reads the Windows volume that holds the VHDX (fail < 2 GiB,
  warn < 5 GiB), which `distro.disk` cannot see; `distro.unc` proves Windows can
  read `\\wsl.localhost\<distro>`, the path the GUI file service, picker and
  open-in-app use. `distro.wsl-conf-interop` also probes the WSLInterop binfmt
  handler when interop is **enabled**, so a stale boot that breaks `git.exe` /
  `explorer.exe` is named instead of surfacing as command-not-found.

- **The folder picker starts at a category level, not inside one home directory.**
  It now opens on
  a category level with **Windows 路径** and **WSL 发行版**; the Windows branch
  starts at the drive roots (`C:\`, `D:\`, …) instead of at one account's home
  directory, and the WSL branch lists the installed distros. Every level keeps
  a **工作区** crumb, so either world is one click away. `includeHostHome` now
  gates the Windows branch as a whole.

### Changed

- **The doctor's check catalog was triaged row by row.** The merged rows carry
  their facts together instead of in info-only satellites:
  `host.platform` replaces `host.windows` + `host.wsl` and now fails below the
  WSL 2 build floor (19041); `distro.identity` replaces `distro.shell` +
  `distro.home`; the package family folded into the install remedy (no row) and
  the architecture into `agent.native`; `config.profiles` folded into
  `config.deprecated`. `distro.kernel` is gone. A `substrate: share` profile now
  **fails** the verdict instead of warning: the fs provider throws at
  construction, so the plugin does not boot that profile.

- **The sandbox checks answer the effective configuration.** With
  `sandbox: false` on every row *and* `sessionSandbox: false`, nothing is
  confined, so the doctor no longer blocks on a missing bwrap: `sandbox.bwrap`
  reports a warning that names the UNCONFINED posture, and the usability and
  fence-smoke rows skip with that reason. An explicit opt-out is conspicuous,
  never silent.

- **The agent checks are config-aware too.** `agent.native`, `agent.cache` and
  the new `agent.home-writable` fail only when `agentBackend: native` makes the
  backend mandatory; under `auto` they warn (the shell agent still serves the
  command), and a missing native binary under `shell` is context. A cache entry
  is now probed for **execution**, not just the mode bit: a `noexec` mount and a
  binary that cannot start both count as broken.

- **The Windows entry can run the agent chain.** The doctor translates the
  package root through the distro's automount root (`C:\...` ->
  `/mnt/c/...`, or the configured root), so `agent.handshake`, `functional.exec`
  and `functional.fs` run on the real Windows surface instead of being skipped
  as "the script path is a Windows path"; automount-disabled distros report the
  honest skip. The digest check still reads the script through the host path.

- **The quick profile no longer probes the optional tools** (`rg`, `git`,
  `inotifywait`): they are feature-degradation warnings, not first-command
  prerequisites, and each is a process spawn per distro.

- **The WSL preset reads as a variant of 标准模式 and sits beside it.** The mode
  picker listed `WSL 模式` as a fifth peer; it is now `标准模式（WSL）` with
  `order: 1`, so it appears directly under 标准模式 (equal orders sort by id, and
  `standard` precedes `wsl`). The composition is unchanged.

### Removed

- **The doctor's registry update check is gone.** `update.latest` and its two
  registry GETs were not a diagnosis: the plugin's delegated update service and
  the app's Versions page already answer the question, and the doctor's promise
  is a read-only pass over the machine. `DSH_UPDATE_REGISTRIES` is no longer
  read anywhere (the env-var escape hatch left with the check).

- **The composer's WSL 诊断 pill is gone.** Its menu duplicated the sidebar
  panel's per-distro quick check, which now also lists the numbered failing
  items and the warnings. `/wsl-doctor` itself is unchanged and still runs when
  typed in the composer.

### Fixed

- **The doctor no longer misreads a top-level `insert:` of the WSL providers as
  a nested-row id patch.** `config.preset-trap` matched an indented
  `- id: wsl-shell` / `wsl-fs` line, so probe profiles that deliberately
  `insert:` those rows at the top level were warned about a patch they do not
  have. Only a root-level id entry — the one that truly targets a top-level row
  and matches nothing — is reported now, and the remedy names the `insert:`
  alternative. Verified against the host's profiles: the probe profiles that
  insert these rows at the top level now scan clean.

- **A full doctor run on a BusyBox distro no longer blocks on the shell
  fallback.** The FSB batch failure now decodes its `BAD <op>|<reason>|<base64>`
  payload instead of printing base64, and names the cause: the shell agent's
  GNU `find -printf` floor, which BusyBox lacks (`find: unrecognized: -printf`).
  When `auto`/`native` selects the packaged native agent, the smoke legs over
  the shell agent warn (it is the fallback) while `functional.native` runs the
  same HELLO + EXEC + FSB chain over the cached native binary; the verdict
  stays `ready`. Under `agentBackend: shell`, or when neither backend answers,
  the leg still blocks — with `findutils` as the remedy, not a restart. The
  family probe now knows `apk`, so Alpine's install remedies are `apk add`
  rather than an apt command.

- **A full run with nothing to repair is narrated as a check.** The action is
  the same `--fix-owned` run either way, but the row used to say **修复中…**
  even when the button read **完整检查**: the pill, the busy label and the
  running hint now follow the button's intent (检查中… / 完整检查中… / "正在运行
  完整检查"), so a plain full diagnosis never claims to be repairing anything.

## [0.23.1] - 2026-11-10

### Fixed

- **The distro root refuses cleanly again instead of reaching the Windows
  opener.** 0.23.0 stripped the share root's trailing separator so
  `verifyDesktopPath` would close for `\\wsl.localhost\<distro>`; the check
  passed, then the Host handed that share root to Explorer as
  `file://wsl.localhost/<distro>`, which Windows rejects with a network-error
  dialog. The root keeps the substrate's trailing separator, so the Host-path
  check refuses it with the documented `Path has no verified Host path`; paths
  inside the distro are unaffected. Supporting the root itself needs the opener
  to accept a share root (upstream), and is not claimed here.

## [0.23.0] - 2026-11-10

One headline: the root filesystem answers host spelling where the Host's path
consumers read it, so "Open in app" and "Reveal in file manager" work on WSL
files again.

### Fixed

- **"Open in app" and "Reveal in file manager" work on WSL files again
  (issue #37).** The root router answered `processPath` for a distro target in
  Linux form, while the Host's `verifyDesktopPath` requires
  `processPath(resolve(processPathFromHostPath(hostPath))) === hostPath` and
  `processPathFromHostPath` is the inherited host implementation — a Linux
  answer can never reproduce a UNC host path. Every file gesture routed through
  `session.openWorkspacePath` / `session.workspacePathApplications` (the
  preview header's application menu, the file context menu's "Show in folder",
  the deliverables open route) was refused with `Path has no verified Host
  path`. The router now answers the target's canonical UNC — the same answer the
  session `WslFileSystem` and the
  shipped host backend give — and strips the share root's trailing separator so
  a distro-root workspace closes too. `displayPath` stays Linux and `contains`
  still compares POSIX coordinates. Known cost: the GUI change feed and
  `stat.absolutePath` now carry the UNC spelling, and the client's
  `fileMediaUrl` rejects a `\\`-prefixed path, so relative Markdown images in a
  WSL preview no longer resolve (chat images already had that gap).

- **`/wsl-doctor` no longer spends minutes "executing" and then dies as an
  opaque "operation was aborted".** The command resolved the session's distro
  through its own app-level context, but the `workingDirectory` service lives in
  the *agent's* scope, so the lookup missed: the handler fell back to the
  shipped `auto` configuration, which probes **every** installed distro
  (measured 234 s for the eight on this machine, against ~9 s scoped), and the
  command dispatcher's deadline cut the run off with `This operation was
  aborted` — naming neither the target nor a next step. The handler now reads
  the live cwd from the agent-scoped service, falls back to the Session header's
  `cwd`, and bounds the CLI subprocess — 120 s with a resolved distro, 60 s when
  the configuration has to choose, both below the dispatcher's deadline — so a
  stalled or unscoped run settles with a message naming the target it examined
  and how to narrow it (`--distro <name>`, `quick`, or a section). Three concurrent `/wsl-doctor` sweeps had also saturated `wsl.exe`
  enough that every new WSL agent handshake timed out at 15 s; the scoped run
  removes that load.

- **The `wsl_doctor` tool no longer blocks the Host process while the doctor
  runs.** `doctorReport()` collected the report with `spawnSync`, freezing the
  Host's event loop for up to the two-minute deadline: the tool card sat
  "executing", every other tool stalled behind it, and the call could not be
  cancelled. The collector now spawns the CLI asynchronously, forwards the tool
  call's abort signal (cancellation kills the child), enforces a deadline with
  a bounded post-exit drain window so a grandchild holding the pipes cannot
  stall it, and caps the captured output at 4 MiB. The rejection text now names
  which of those ended the run.

## [0.22.0] - 2026-11-08

One theme: the doctor's report becomes something a human can read and act on —
every check itemized with an explicit status marker, the run reachable as a
global `/wsl-doctor` command that renders outside model history, and the fixed
skeleton localized to the host language.

### Added

- **The `wsl_doctor` tool is interactive: quick first, sections for
  follow-ups, per-section tallies in every answer.** The old shape was one
  blocking call (100 s+ across every distro) that returned a bare verdict
  plus the fail list — the conversation hung and the result said nothing
  about what had been tested. The tool now takes `depth: "quick"` (the
  prerequisites: host facts, the session quartet, bubblewrap — ~10 s in one
  distro, no smokes, no registry, no port survey) and `section` (one of
  host/sandbox/session/conf/net/agent) for focused follow-ups; `depth:
  "full"` stays the complete scan. Every digest carries per-section tallies
  (ok/warn/fail/unknown), so the passed checks are visible instead of
  silent. The CLI mirrors the scoping (`--quick`, `--sections <csv>`, a
  `scope` block in the scoped `--json` report; `--fix` still requires a full
  run). One tool, multiple calls — the progress story is the call sequence,
  because the tool pipeline has no mid-execution event channel (verified
  end-to-end: `dsh-tools` contract, `dsh-session` event map, and the
  conversation UI's surface projection all lack one; to be proposed
  upstream).

- **The doctor's report itemizes every check, and `/wsl-doctor` runs it
  detached from model history.** A scoped run used to say nothing about the
  checks its profile never executed, and a multi-distro report flattened into
  one undifferentiated block. `digestReport` now carries per-distro tallies
  (first-appearance order, the session's distro flagged) and an itemized
  listing — every check with an explicit `[OK]`/`[WARN]`/`[FAIL]`/`[INFO]`/
  `[SKIP]`/`[??]` marker, its title and what it found, the copy-paste remedy
  under every failure; scoped runs surface untouched checks as `[SKIP]` rows
  driven by a check catalog. The `wsl_doctor` tool's structured result field
  is `report` now, and `depth` defaults to `quick`. The new `/wsl-doctor`
  command registers globally and spawns the standalone doctor CLI as a host
  subprocess: the report renders without consuming tokens, and the diagnosis
  still answers when the plugin's own runtime is what is broken. The composer
  button becomes a mode menu (quick/full + the six sections); deployments
  without a command adapter keep the CLI.

- **The doctor's fixed skeleton localizes.** Check catalogs live in
  `locale/doctor/{en,zh}.json`; a `--locale` flag and `DSH_WSL_DOCTOR_LOCALE`
  override exist, and the Windows locale is detected through `reg query`
  (no PowerShell startup). `--json` stays language-independent.
  `installMessagesLocale` falls back to the OS ICU locale when no Settings
  preference was stored, so a provisional-Chinese UI renders Chinese; an
  explicit Settings choice always wins.

### Fixed

- **A transport flake no longer reports a config verdict.** Under the
  doctor's concurrent probing of several distros on one VM, `wsl.exe` calls
  can time out (`Wsl/Service/WSAETIMEDOUT`) or answer from a cold,
  mid-boot distro — and those reads were reported as authoritative `fail`s:
  a static `/etc/wsl.conf` read broken one run and fine the next. Every
  in-distro probe now retries once after a settle delay when a capture smells
  like a flake (execFile deadline, or WSL's own wedged-service error text);
  a flake that survives the retry reports the new `unknown` status — it
  names the flake in its detail, never blocks, and never feeds a config
  verdict. The smoke sessions (EXEC/FSB, the confined fence) retry once on
  failure too, so the most alarming row in the report cannot rest on one
  wedged transport. A one-shot flake recovers invisibly; a persistent one
  earns a rerun remedy, not a false remedy for a healthy machine.

## [0.21.0] - 2026-11-08

One theme: the doctor and the preflight reach the GUI — the readiness probes
run at plugin load, the doctor lands as a composer button and a per-session
`DSH_WSL_DOCTOR` fact, and the bare package name becomes the client host half
that makes both loadable.

### Changed

- **BREAKING: `.` is now the no-op web client host half; the shell executor
  moved to `dsh-plugin-wsl-env/shell`.** The web app's client-modules roster
  only scans Loader rows whose name is an exact package name, so the doctor's
  composer button (declared under `dsh.client`) loads only when the package
  is mounted at its bare name — and the shell executor that used to own `.`
  cannot run at the composition root without shadowing the shipped host
  shell. The bundle's patch layer therefore mounts the bare name as a no-op
  row (`wsl-env-client-host`) that puts the package on the web bundle list,
  while the preset mounts the executor through the explicit `./shell` subpath.
  The doctor button is the plugin's own feature again — the interim
  `dsh-wsl-env-doctor-button` companion bundle is removed. A profile that
  mounted `dsh-plugin-wsl-env` directly for the executor must switch to
  `dsh-plugin-wsl-env/shell`.

### Added

- **The preflight runs at plugin load, not only at session open.** A new
  `startup` key (default `true`) on `wsl-preflight` runs the same `bwrap` and
  session-runtime probes once at mount — install plus restart — against the
  pinned or WSL-default distro, so the verdict is in the log before any
  session opens. A session on that distro repeats only the runtime-context
  entry (a shared single-flight verdict plus per-process dedupe keeps the log
  to one line); other distros keep the session-open check unchanged, and
  `startup: false` restores the old behavior exactly.

- **The doctor entered the GUI.** A new `DSH_WSL_DOCTOR` fact rides every
  distro session: a ready-to-run command that executes the doctor from
  inside the session, using the app's own runtime as Node through interop —
  a GUI user can ask the model for a diagnosis (`sh -c
  "$DSH_WSL_DOCTOR --json"`) without a terminal or a separate Node install.
  The session-start preflight now publishes its verdict on healthy sessions
  too (`WSL preflight: ready — …`), so the transcript reads as a verdict on
  every session start, not only on failures. And a new `wsl_doctor` tool
  (mounted inside `preset-wsl`) lets the model run the doctor itself —
  in-process through `doctorReport()` with the live resident's state merged
  in — returning the verdict, blockers and per-failure remedies to the
  transcript. The whole entry is the plugin's own; the page-level action
  proposed upstream (discussion #12499) was withdrawn the same day as
  unnecessary coupling — the cohesive shape needs no upstream surface.


- **The doctor's verdict closes the loop: green means the first command
  works.** The report moves to schemaVersion 2 — `verdict: ready | blocked`,
  `blockers`, per-distro verdicts and per-check `distro` /
  `blocksFirstCommand` — computed under the **effective configuration** (the
  profile layers the app loads, not the shipped defaults): a missing systemd
  only blocks under `sessionSandbox: true`, while `auto` names its fallback
  and `false` names the opt-out. New checks: the per-distro WSL mode (WSL1
  named as the root cause, with the `--set-version` remedy), `.wslconfig`
  validation with its semantics (the silent-ignore trap, unknown keys,
  memory hazards, `localhostForwarding`), `/etc/wsl.conf` cross-checks
  (boot/interop/automount against the runtime, terminate remedies), the
  disk, the clock and DNS. Three smoke legs prove the chain — one EXEC
  frame, the confined fence (write inside runs, write outside is refused),
  one FSB batch over a temp dir that is cleaned up. `--all` (and the
  effective `auto`/`default` target set) check every installed distro; one
  wedged distro cannot mask the others. `--fix` ends in a re-verified
  report: every fix is followed by a fresh probe, the affected checks carry
  the after state, and the Windows git trust whitelist joins the fixable set
  behind the confirmation gate. `--bundle <path>` writes the attachable
  diagnostic file (`--redact` strips home and DSH paths), deprecated profile
  keys (`substrate: share`, `distro: ''`) are named with their migration, and
  per-phase timings ride the report. The doctor targets every installed
  distro the effective configuration can reach; remedies that would rewrite
  user- or distro-owned files stay manual, and the verdict never upgrades the
  `enforcement: partial` statement. [DIAGNOSTICS.md](docs/DIAGNOSTICS.md)
  maps every error code to its check or its transient class.


- **The plugin's refusal messages follow the harness language.** A new
  `lib/messages.js` catalog renders the `sessionSandbox` preflight verdicts,
  the `bwrap` install and repair hints, and the distro/workdir command errors
  in English or Chinese, selected from the host `locale` entry's `preference`
  field through an optional `settings` injection (the base bundle's service; a
  profile without it, an unset preference, or any other language keeps
  English). The read refreshes on `settings/document-updated`, so switching
  the app's language takes effect without a restart. Commands, config keys
  and file paths stay verbatim in both catalogs. The English templates are the
  shipped texts byte-for-byte, and three groups stay English by design — the
  `FS_*` refusals in `fs-decisions` and the fsio replica (the tool layer
  matches on those strings) and the standalone `scripts/doctor.mjs` — see
  [CONFIGURATION.md — Message language](docs/CONFIGURATION.md#message-language)
  and [LIMITATIONS.md](docs/LIMITATIONS.md).

- **The plugin notices its own updates.** A new `wsl-update-check` row asks the
  app's plugin manager for this package's version list on a slow timer (first
  check 2–10 minutes after startup, then once a day; `intervalMs` configures
  it, floored at one minute, and `enabled: false` stops the check). When the
  stable channel has moved, the managed `DSH_WSL_PLUGIN_UPDATE` variable in
  every distro session carries the fact, deprecation and "requires a newer
  DSH" marks included; every other answer — no host plugin-manager, a linked
  checkout, an unreachable registry — stays silent at debug level. The check
  never fetches on its own and never installs: upgrading stays manual (Plugins
  page, or `dsh plugin add`), then a restart, because the harness has no hot
  reload. `node scripts/doctor.mjs` gained an `update.latest` section that
  asks the same question on demand, `DSH_UPDATE_REGISTRIES` pins or empties
  its registry list.


### Fixed

- **The tool rows mount again: the context reads are declared.** Both tool
  rows (`wsl-cwd-prompt-tool`, `wsl-doctor-tool`) read `ctx.tools` (and the
  `workingDirectory` service) without exporting `inject`, so cordis 4 threw
  `cannot get property "tools" without inject` at activation — the shipped
  `working_directory` tool stayed disabled with no replacement registered.
  Both rows now declare `inject = ["tools", "workingDirectory"]`. The
  `wsl_doctor` tool additionally resolves its collector per call instead of
  reading a `ctx.doctor` service nothing provides: a provided `doctor`
  service through the optional `ctx.get`, else the test seam's `doctor`
  property, else the package's own `doctorReport` — a required inject of a
  nonexistent service would have failed the whole `preset-wsl` mount.

## [0.19.0] - 2026-11-06

One theme: the wire and the doctor catch up with the substrate — protocol v7
(WSL-312), the live-resident report (WSL-313), and the probe/e2e evidence a
behaviour change owes the release notes.

### Added

- **`doctor --wsl <path>` pins the `wsl.exe` every probe uses.** The doctor's
  probes resolved `wsl.exe` from `PATH`, so a PATH race (one probe seeing one
  binary, the next another) could not be ruled out; the flag rebinds every
  probe and `doctorReport` forwards it, and the reject path carries the full
  diagnostics.

- **`./index` is a public subpath.** The composition root's named surface
  (`WslShellExecutor`, `WslFileSystem`, `doctorReport`,
  `effectiveMaskWindowsDrive`, the row factories) is importable as
  `dsh-plugin-wsl-env/index`, so tooling that wants the doctor's report or the
  composition root's symbols no longer reaches into `lib/index.js` by file
  path. The exports map and the generated `lib/index.d.ts` are the contract;
  `docs/API.md` is the tour.

- **Agent protocol v7 (WSL-312): concurrent-ready FS frames, structured
  errors, batched reads, and the peer's patch/delete/move operations.** HELLO
  now advertises capabilities (`conc`, `batch`); failed FS ops answer with the
  structured `FSERR|id|reason|b64` line; the new `FSB` batch frame answers a
  GUI-preview-shaped stat+list+read in one round trip
  (`test/probe/gui-preview-batch.sh` measures it); and the FS vocabulary grows
  `delete`/`move` with the peer's guard dialects. `patchText` applies hunks
  in-process through `@deepseek-ai/dsh-fs-patch` (new peer dependency), so the
  `FS_PATCH_MISMATCH` dialect is the peer's byte-for-byte. Both agent
  implementations ship v7 in lockstep (shell script + native binaries for
  x86_64/aarch64), the host accepts agents 6–7 and gates every v7 frame on the
  negotiated version, and the `0.18.0` declared gap for the peer's three new
  operations is closed. Design: [docs/AGENT-PROTOCOL-V7.md](docs/AGENT-PROTOCOL-V7.md);
  evidence: `agent/native/spike/test.mjs` (28 checks), `test/fs-substrate.test.mjs`
  (17), `test/agent-protocol.test.mjs` (20).

- **The doctor can now report a live resident's failures (WSL-313).** The
  CLI's handshake check states its probe source ("probed: a fresh resident")
  and keeps saying that a live resident's `lastError` is host-private — the
  CLI is a separate process and no IPC is invented. The merge happens only
  where the context is reachable: `doctorReport(distro)` in `lib/index.js`
  collects the shipped script as a subprocess and folds
  `sharedAgent(distro).status()` in via `mergeLiveResidentStatus`
  (`lib/doctor-live.js`) — a snapshot that answers for no resident changes
  nothing; a `dead` live resident fails the check; a `lastError` on a running
  one surfaces as `warn` with deaths/pending named, and the report tally
  follows.

### Changed

- **A failed login-shell probe now refuses the command instead of silently
  running it under bash.** `wsl-shell`'s `shell` key stays empty by default and
  resolves the distro user's login shell (`getent passwd`, then `$SHELL`); when
  both probes fail — a cold distro, a flaky first `wsl.exe` call, a musl distro
  without `getent` — the executor used to answer the literal `bash` for that
  one call, running the command under an interpreter the user never configured
  and telling no one. The resolvers now throw the refusal `runInDistro` used
  before its removal (the distro, both probes, and the `shell:` escape hatch); the failure is
  still not cached, so a retry re-probes; and the tool's self-presentation
  reads `shell` rather than a bash that nothing resolved.

- **`toLinuxPath` no longer accepts a `distro` option.** The mapping is
  coordinate-only and read no pin: the option was forwarded into the function's
  own recursion and never consulted. The signature narrows to
  `{ cwd?: string }`, the seven call sites that passed the pin drop it, and
  every mapping result is unchanged — `test/paths.test.mjs` pins the UNC, drive
  and relative forms without the option.

### Removed

- **`runInDistro`.** The `./wsl` helper had no callers left: the shell
  resolvers and the `shell-env` row probe through their own paths, so what
  remained was dead public surface on a package whose exported names and error
  codes are API. Its refusal wording is not lost — the executor's resolvers
  throw `dsh-plugin-wsl: distro "…" named no usable shell (passwd probe and
  $SHELL both failed)`, which the Changed entry above describes. The ignored
  `toLinuxPath` option went in the same pass.

### Fixed

- **The published name survives a power loss with its contents.** The shell
  agent synced the staged file but not the containing directory, so the
  rename that published a write or a move could vanish on restart while the
  data survived (REVIEW 2026-10-03, still-open 1). After the publish rename —
  both the write path and the move-over path — the agent now fsyncs the
  destination's containing directory (`sync -d`, best effort: sync builds
  without `-d` and filesystems refusing a directory fsync degrade to the
  peer's promise silently). The native agent keeps its file-level `sync_all`
  until its next build; the divergence is declared in `docs/PEER-PARITY.md`
  (divergence 6).
- **A wedged unit-test file now fails in three minutes instead of hanging the
  run.** `node --test` has no per-file deadline, and `--test-timeout` bounds
  only tests a file has registered — a script-style suite that leaves a handle
  alive behind an unsettled top-level await hangs before registration, and the
  runner's "Promise resolution is still pending" message never arrives because
  the loop never drains. `scripts/test-watchdog.mjs` now wraps `test:unit` and
  `test:coverage`: the command runs untouched, and at the 180 s deadline the
  wrapper interrupts the process group (SIGINT, so node prints its
  "Interrupted while running" list naming the still-running file;
  `taskkill /T` on Windows) and exits 124. `DSH_TEST_WATCHDOG_MS` overrides the
  deadline. Observed shape: `test/shell-env.test.mjs` sat 584 s inside a 587 s
  run, so every re-run paid the caller's whole command budget.

- **The coverage gate now proves every shipped module is measured.** Node's
  coverage is load-based: `lib/git-exec.js` and the three peer-bound rows
  (`picker`, `auto-preset`, `subprocess`) had no row at all, so the 96.65%
  headline was computed over 35 of 41 modules. `test/git-exec.test.mjs` — nine
  checks that passed but were in neither gate list — is wired into both, and
  `scripts/coverage-gate.mjs` wraps `test:coverage`: every `lib/*.js` must be
  measured or carry a reason in `test/coverage-allowlist.json`, every measured
  module must clear 85/70/60 (line/branch/function), and a stale allowlist
  entry fails the run. `test/provider.test.mjs` also asserts the
  `lib/shell.js` and `lib/fs.js` re-exports now, so the measured set is 38 of
  41 instead of 35.

- **Two test-harness defects that could hang the gate or misreport it.** The
  `check()` helper in `test/doctor.test.mjs` called its body synchronously
  while two checks were `async`: `PASS` printed before any assertion ran, a
  rejection escaped as an unhandled one, and the fixture cleanup could delete
  the fake `wsl.exe` while `doctorReport` was still spawning it. The helper now
  awaits. The live-agent helpers in `test/fs-substrate.test.mjs` and
  `test/fsio-agent.test.mjs` close in `finally`, and the `close()` methods of
  the three script-backed harnesses bound the SHUTDOWN wait at 2 s and kill on
  timeout, so a failing check cannot leak a `sh` that makes `node --test` wait
  forever.

### Documentation

- **The install steps no longer assume a `dsh` executable.** The Windows
  desktop app ships `DeepSeek Harness.exe` only — the CLI entry lives inside
  `resources/app.asar`, and the probe scripts start it through
  `ELECTRON_RUN_AS_NODE`. The README, QUICKSTART (both languages),
  CONFIGURATION, MIGRATION, ARCHITECTURE, SUPPORT and the first-use template
  now lead with the desktop path (**Plugins** in the sidebar, then **Add
  plugin** — which writes the profile's `package.json` and
  `dsh.profile.bundles`) and label the
  `dsh ...` forms as the CLI distribution's.

- **The README asks whether the plugin is needed before it says how to install
  it.** A harness that can live in the distro — the CLI in a terminal, or
  `dsh web` in a browser — needs no bridge at all, and the new decision table
  says so. It also records the one trap when the two are mixed: `desktop` is
  the Electron app's reserved profile, and the npm CLI refuses to manage that
  profile's plugins.

- **The desktop start line is the executable, not a command.** The installer's
  shortcut launches `DeepSeek Harness.exe` with no arguments, and the GUI opens
  the profile it is configured with — the one the Plugins page writes into.
  `dsh --profile <name>` stays a CLI-distribution line.

## [0.18.0] - 2026-11-05

Track the desktop `0.2.2-rc.1` release: the bundle layer is regenerated from
its shipped patch file, the peer floor moves to the `0.2.2-rc.1` npm line with
the peer-parity re-run the layering rule requires, and the one genuinely broken
path is documented with its operator rule.

### Changed

- **Raised the peer floor and dev pins to the `0.2.2-rc.1` npm line, with the
  peer-parity re-run the layering rule requires.** All ten `@deepseek-ai/dsh-*`
  peers move to `0.2.2-rc.1` (`peerDependencies >=0.2.2-rc.1`), cordis to
  `^4.1.0` with dev pins `4.1.0`, and schemastery to `^3.19.0` — the release's
  own pairing. Two companion fixes rode the move: the `cordis-plugin-*` dev
  pins (`*`) resolved to `1.0.x`, which cordis 4.1.0 breaks at boot (the
  `internal/config` waterfall dereferences a null `parent`; both pins are now
  the release's `1.1.0`), and the `pnpm-workspace.yaml`
  `minimumReleaseAgeExclude` list follows the pins as pnpm rewrites it.
  `src/` changes, all defensive and documented in
  [PEER-PARITY.md](docs/PEER-PARITY.md): the peer's new `patchText`/
  `deleteFile`/`moveFile` operations are refused honestly on the distro side
  (`FS_IO_ERROR` naming the substrate gap — the inherited host implementation
  would target the wrong filesystem) and routed by the usual coordinates
  otherwise; `wslWritableRoots` now honors `additionalWritableRoots` under the
  upstream together-grant contract (a same-distro UNC extra root is granted,
  a Windows-path extra root in a distro workspace fails closed with the
  peer's `SandboxInvalidRootError`). The parity table was re-walked against
  the `0.2.2-rc.1` tarballs: every replicated read/edit string survived
  verbatim, both declared divergences stand, and the line references were
  re-recorded (`dsh-fs-local`'s `lib/index.js` grew 909 → 1048 lines).

### Fixed

- **Adapted to the desktop `0.2.2-rc.1` release.** The `preset-wsl` row is
  regenerated from the release's `standard.patch.yml` (`dsh-v0.2.2-rc.1`):
  `tool-fs` pins `applyPatch: false` (the base `patchText` is the host-side
  implementation and must not quietly cross the 9p share for a distro
  workspace), the removed `tool-subagent-list-agents` row is dropped,
  `tool-subagent` moves from `modelSelectionSettings` to
  `modelSelection` + `modelDiscovery`, and `tool-plugin-manager` follows the
  shipped contextual disable. No `src/` changes were needed: every peer
  symbol the plugin imports survives unchanged in the release's bundled
  copies (`dsh-fs-local` gained patch machinery the preset keeps disabled;
  `dsh-sandbox`'s `writableRoots` now honors `additionalWritableRoots`,
  matching the upstream dialect), and the compatibility audit ran against
  the release's bundled peer copies. The `peerDependencies` floor against
  the freshly published `0.2.2-rc.1` npm line is raised in its own
  commit — the peer-parity re-run the layering rule requires — not in
  this one.
- Documented the one genuinely broken path: **enabling the bundle through
  the GUI on a running profile fails on app `0.2.2-rc.1`** while sessions
  hold the replaced services, because cordis 4.1.0 retains a disposing
  provider's registrations until its dependents drain
  ([UPSTREAM-SERVICE-SWAP.md](docs/UPSTREAM-SERVICE-SWAP.md) — mechanism,
  isolated repro on both version pairs, and upstream remediation
  directions; [LIMITATIONS.md](docs/LIMITATIONS.md) records the
  operator rule: the selection persists and a restart applies it).
  Cold-boot composition is unaffected and verified against the release's
  actual bundle layers.

## [0.17.1] - 2026-11-01

### Fixed

- **The npm package now ships the Chinese user docs** (`QUICKSTART.zh.md`,
  `CONFIGURATION.zh.md`, `LIMITATIONS.zh.md` — added to the files list after
  the packaging link check caught their absence from the 0.17.0 tarball), and
  `package.json`'s Chinese `description` is readable again instead of
  `\uXXXX` escapes (a release-script `ensure_ascii` slip; the parsed value
  was always correct). No shipped-code changes.

## [0.17.0] - 2026-11-01

### Changed

- **Git snapshot spawns are now agent-first with a one-shot fallback.**
  Protocol v6 adds a stdin payload to the EXEC frame (a seventh header field
  flagging one trailing base64 line), which is what lets `workspace-changes`'
  snapshot calls — including `check-ignore -z --stdin` — run on the warm
  resident agent instead of a one-shot `wsl.exe`. Measured on `ubuntu`
  (2026-11-01): ~232 ms per one-shot git call (nearly all `wsl.exe` process
  startup) against ~1.6 ms on the resident — a 6-8 call snapshot saves well
  over a second. The per-stream caps map onto the agent's single wire cap with
  a client-side per-stream slice (`lib/git-exec.js`), and the environment
  rides the agent's per-request `env` (`env --` argv prefix, no `SETENV`
  pollution) carrying only the translated `GIT_*` names. Both agents speak v6
  (the shell agent decodes the payload through command substitution, which
  strips trailing newlines — NUL separators survive; the native binary
  delivers bytes verbatim), so host library and shipped binaries upgrade
  together; the doctor's handshake reports any mismatch.

- **WSL change review no longer requires Windows git.** When
  `resolveExecutable('git')` fails on the host, the provider answers with a
  distro sentinel (`/usr/bin/git`); every workspace-changes spawn — the
  `rev-parse` discovery included — then routes into the distro, and the
  snapshot facade translates the discovery call's absolute-path output lines
  into UNC form (`translateDiscoveryOutput`). A machine with Windows git is
  unchanged (host discovery + `safe.directory` whitelist). The
  `resolveExecutable` override is scoped to the one name and only fires on
  the super's failure.

- **The doctor probes the Windows git trust.** A new `git.win-safe` check
  reports the `safe.directory` whitelist state through interop `git.exe`:
  `ok` when the `\\wsl.localhost` share is whitelisted, a warn with the
  copy-paste remedy when Windows git does not trust it, and an info (nothing
  to do) when there is no Windows git — the distro fallback covers WSL change
  review entirely.

### Documentation

- The architecture and upstream-promotion documents reflect the v6 protocol
  and the shell-menu candidates; the promotion map records the measurement
  that superseded the git one-shot decision.
- The full real-machine suite re-ran 15/0 on 2026-11-01 after the protocol
  change landed, and again after the documentation refresh. The safe.directory
  prerequisite for WSL change review is now documented with its one-time
  remedy.

- **The shell menu now offers host shells instead of a single entry.**
  `terminal-controller`'s `shellCandidates` grows from `[]` to
  `[wsl.exe, powershell, cmd]` while the default profile stays
  `shell: { path: wsl.exe, name: WSL }`. `wsl.exe` dedupes into the default's
  `wsl` kind; `powershell` and `cmd` are launches this terminal really starts —
  host sessions already run PowerShell outright (`hostSessions`), and a manually
  selected shell is titled after itself, which moves the tab-title workaround
  from a user-layer edit into the plugin's own composition
  ([#8769](https://github.com/deepseek-ai/deepseek-harness/discussions/8769)
  remains the real fix for the default entry's title).

## [0.16.0] - 2026-10-31

The schema-validated routing row: the root-plane router stops silently
ignoring a mistyped or wrong-typed distro key, and the first pass of the
community-optimization plan stamps the routing documentation and the 1.0
roadmap with dated, current evidence.

### Changed

- **`fs-routing` row config is now validated at load time.**
  `WslRoutingFileSystem.Config` no longer blindly reuses
  `LocalFileSystem.Config`: it is a `z.intersect` of the host row's schema and
  the distro-side keys (`distro`, `wslPath`, `distroCwd`, `sandbox`,
  `maskWindowsDrive`, `restrictToDistro`, `watchMaxDepth`). The Loader now
  refuses to mount the row when a key fails its schema — previously a typo or
  a wrong type was silently ignored and the distro side ran on defaults. A
  `null` field value still falls back to the schema default, which matches how
  the Loader treats optional keys. Composition tests mount the row through the
  real Loader to assert both the accepted defaults and the rejected values.

### Fixed

- `docs/root-fs-routing.md` claimed a 12-probe suite with no routing probe, a
  unit file outside the test lists, and a 10/10 composition test. All three
  had drifted: the suite is 15 probes with `--include-fs` and includes
  `fs-routing.sh`, `test/fs-routing.test.mjs` entered both test lists on
  2026-10-19 (OI-7), and the composition test is 12/12. A header note stamps
  the 2026-10-31 review.
- `docs/ROADMAP-1.0.md` still described WSL-101 as implemented in the working
  tree; it shipped in 0.13.0, and the status now records which acceptance leg
  has real-machine evidence and which leg (concurrent two-distro) is still
  missing. WSL-104's "routing probe has never been executed" claim is replaced
  by the dated 2026-10-31 single-machine 15/0 result; the metrics row's probe
  count moves to the current 15-with-fs breakdown.

## [0.15.0] - 2026-10-27

The compatibility-matrix release: the support table and its evidence, the
container and nightly legs that keep it current, two fresh-distro first-run
fixes the run surfaced, and the interop stance in one configuration key.

### Changed

- **WSL-310: `scripts/bootstrap-import.sh` — a rootfs tarball becomes a
  plugin-ready distro in one pass.** The command automates the import traps
  the compatibility-matrix run documented: ELF-header architecture detection
  (walking bin/ candidates, tolerant of the SIGPIPE an early-exiting dd
  causes), `wsl --import` with an idempotent already-exists branch, the OOBE
  wedge unstick, `/etc/wsl.conf` with `[boot] systemd` and `[user] default`
  (an imported default-root distro makes the agent run as root), per-family
  package-manager install including `systemd-sysv` — docker-export tarballs
  strip `/sbin/init`, which is what broke the systemd boot chain — Linger as
  root, and a final doctor pass. Verified on Debian 13.5 (systemd family:
  every check green after the one mandated `wsl --shutdown`) and the Alpine
  minirootfs (OpenRC: the non-systemd profile per WSL-201, systemd checks
  reported as the declared degradation).

### Fixed

- **WSL-307: the confined resident's spawn preparation is now a named
  self-heal checklist.** WSL-305 fixed the missing workspace root; the same
  fresh-distro class has more members (no `sh`, no `base64`, no `sha256sum` —
  minirootfs ships almost none of this). The confined factory's `prepare` now
  runs one `sh -c` round trip whose first failing step names itself
  (`workspace-root`, `interpreter`, `base64`, `sha256sum`), and the failure
  reaches the caller as `spawn checklist step '<name>' failed in <distro>`
  instead of a bare handshake code. The root rides as `$1`, never
  interpolated into the script body. Verified end to end on Debian with an
  absent workspace root: the checklist creates it and the first confined
  write lands.

### Fixed

- **WSL-306: a directory name containing a newline lists as one exact row in
  the picker.** The picker's distro-side listing was `ls -1ALp` line-parsed —
  a newline in a name split into two rows or dropped out entirely. The
  listing is now `find -L <dir> -maxdepth 1 -mindepth 1 -type d -print0`
  (NUL-separated, `-type d` filtering in the distro where `-L` resolves
  symlinks), sorted host-side. Busybox find supports every flag — verified on
  alpine:3, debian:stable-slim and fedora:latest with a newline-named
  fixture, and the picker probe now carries that fixture against the real
  composition. The LIMITATIONS entry retires.

### Fixed

- **The nightly sandbox probe no longer crashes when the runner workspace sits
  outside the C: drive.** The probe's bwrap-profile builder imported
  `lib/bwrap.js` by a raw Windows path; on a self-hosted runner whose
  workspace is on another drive the ESM loader rejects the `d:` scheme and
  the first nightly run failed. The import now goes through
  `pathToFileURL` (same hardening applied to the watcher probe).

- **The nightly probes job now tests the WSL topology, not the presence of
  the binary.** The scheduled runs land on GitHub-hosted `windows-latest`
  runners — no self-hosted runner carries that label, so the hosted fleet
  picks the job up — and a hosted Windows image ships `wsl.exe` on PATH with
  no distro behind it. The old `command -v wsl.exe` guard therefore always
  passed, and the sandbox leg died inside wsl.exe itself: the last run
  aborted on the `wslpath` translation with wsl.exe's own UTF-16 "no
  installed distributions" surfacing as null bytes and exit 127 under the
  step's `-e -o pipefail`. The guard now requires the default distro to
  actually launch (`WSL_UTF8=1 wsl.exe -e true`); where it does not, the job
  reports `skip all` — the honest no-op CONTRIBUTING now states. Where a
  default distro does launch, the sandbox probe runs inside it through
  `wsl.exe -e`, which is where the script's header and CONTRIBUTING already
  place it: bubblewrap exists only there, so the leg could never pass from
  Git Bash. The leg also picks up the `USER` resolution its sibling got in
  the preceding fix (that hardening claimed `sandbox.sh` but changed only
  `session-sandbox.sh`; a non-login `wsl.exe -e` shell needs it too). The
  probe holds all 14 expectations under `env -u USER` in a distro.

### Added

- **`scripts/open-wsl-vscode.ps1` — open a WSL folder in VS Code through
  Remote-WSL.** Opening the UNC share in VS Code is the degraded mode: files
  cross 9p, the terminal is PowerShell, extensions run on Windows. The
  helper translates a WSL UNC path (or a Linux path + distro) into the
  `vscode-remote://wsl+<distro>` folder URI, so VS Code's server runs inside
  the distro — local ext4, distro shell, distro extensions. The quickstart
  documents it next to the workspace-opening step.

### Changed

- **The doctor gains a cross-distro sessions view (WSL-309) and marks live
  residents (WSL-313's observable half).** A new survey after the runtime
  checks lists every running distro with its `dsh-wsl-*.scope`, the scope
  state and the resident pids the distro's own cgroup attests — the
  concurrent-sessions coordinate routing made possible, made visible. The
  agent.handshake check now notes when a live resident is already running in
  the surveyed distro (and that its fresh probe cannot read that resident's
  last error). The scope report records resident pids alongside the stale
  verdict. Idle countdowns and lastError stay host-side — no IPC exists, and
  the boundary is documented in LIMITATIONS.

- **The real-machine probes now run nightly on the self-hosted runner.** A
  schedule trigger (21:30 UTC) fires only the `probes` job — every hosted job
  skips the event — so the Tier 1 "probe suite 100%, nightly" metric collects
  its evidence on its own instead of waiting for a manual dispatch. A
  dedicated concurrency group folds a backlog of missed nights (runner
  offline) into the newest run. The probes still require the harness app to
  be closed; a night where it was open reports honestly red.

- **The shell agent now runs in CI inside the non-Ubuntu containers it
  claims to support.** `test/agent-container.mjs` drives the real
  `wsl-agent.sh` over the v5 frames inside `docker run` for
  `debian:stable-slim`, `alpine:3`, `fedora:latest`, `opensuse/tumbleweed`
  and `archlinux` — seven checks each: the HELLO handshake with the
  in-place script digest, PING, EXEC with exit code and both streams, SETENV
  reaching later commands, and the presence of `sha256sum`/`base64` where
  the families actually differ (busybox on Alpine, coreutils elsewhere). The
  `agent-containers` CI job runs one container per matrix leg. 35/35 on
  first execution; this closes the container leg of WSL-202's acceptance.

## [0.14.0] - 2026-10-27

This release fixes the first-run trap the compatibility-matrix run found on a
freshly imported distro, and ships the measured support table the run produced.

### Fixed

- **WSL-305: the confined resident now creates the workspace root before its
  first spawn.** The bwrap profile binds the workspace root and bwrap refuses
  a missing bind source, so on a freshly imported distro the first confined
  write failed with a bare `FS_IO_ERROR: agent exited during handshake
  (code=1)` and a misleading remedy. `agent-confined.js` gained a `prepare`
  hook (workspace-write only — the only mode that binds the root) that runs
  `mkdir -p` on the Linux-spelled root before bwrap runs, idempotently and
  ignoring its own outcome: bwrap stays the authority, and a refusal still
  reaches the caller. That refusal now carries evidence: the handshake
  failure's message includes a bounded tail of the resident's stderr (the
  half-day of diagnosis this cost came from it being swallowed). Three new
  checks cover the prepare hook, its argv, and the stderr ride-on; a
  fresh-root leg in `substrate.sh` exercises the absent-root spawn end to
  end on a real distro.

### Changed

- **Debian is verified end to end, and the run found a first-run trap.**
  The four harness-level probes pass against a `wslfs-debian` profile on a
  freshly imported Debian 13.5, completing the full stack on top of the
  distro-internal suite (`docs/COMPATIBILITY.md`). Getting there surfaced one
  real finding: the confined resident refuses to start when the workspace
  root does not exist yet — the bwrap profile binds the root, bwrap requires
  the bind source to exist, and a fresh distro has nothing to bind. Creating
  the root first turns all ten failing steps green; prior Ubuntu runs had it
  left over from earlier probes. The finding is documented in the matrix page
  with the suggested spawn-preparation fix.

- **The compatibility matrix moves from prose to a measured page.**
  `docs/COMPATIBILITY.md` records the WSL-202 evidence: six real WSL2 distros
  (Ubuntu, Debian 13.5, Fedora 44, openSUSE Tumbleweed, Arch, Alpine 3.22)
  executed the distro-internal probe suite on one machine on 2026-10-26, and
  the page explains the two observed differences instead of hiding them — the
  `session-sandbox` background-survival leg races WSL session teardown on
  three systemd distros (probe artifact, not a plugin claim), and on Alpine
  the same leg fails by declaration, because non-systemd distros get the
  narrower `sessionSandbox: auto` scope exactly as P1.1/WSL-201 promises. The
  page also records the per-distro import traps (Debian OOBE wedge, Alpine
  minirootfs defaulting to root, busybox mktemp, zypper's interactive prompt)
  and the reproduction commands. Not yet measured: real aarch64 hardware, the
  container-image matrix.

- **The aarch64 native agent is executed in CI, not only built.** The
  `native packages` job installs qemu's user-mode emulator and binfmt
  registration (`qemu-user` + `qemu-user-binfmt`; noble has no real
  `qemu-user-static` package) and runs the full
  18-check spike suite under qemu-user against both the freshly built aarch64
  musl binary and the committed `agent/native/linux-aarch64/dsh-wsl-agent` —
  the binary a Windows-on-ARM session would load. User-mode emulation
  exercises every check (the static musl binary and the v5 frames are
  host-OS-free), verified locally first: 18/18 under `qemu-aarch64`, with
  `/proc/self/exe` resolving to the target so the HELLO digest binding holds
  unchanged. This closes the "build-tested only" gap on WSL-202; a run on
  real aarch64 hardware remains open.

## [0.13.2] - 2026-10-26

This release tracks DeepSeek Harness `0.2.1-rc.3`: the peer declarations become
floor ranges so a newer harness installs the plugin unchanged, and the
lockfile's transitive `undici` moves past a security advisory that Dependabot
could not clear on its own.

### Fixed

- **`undici` in the lockfile moves to the security-fixed `8.12.3` via a pnpm
  override.** `undici` rides in only as an exact transitive pin of
  `@deepseek-ai/dsh-http-proxy` — a package upstream controls — so Dependabot's
  security job could resolve no patched version (it reports "the latest
  possible version … is 8.11.2" and fails). `pnpm-workspace.yaml` now carries
  `overrides: { undici: '>=8.12.3' }` (the pnpm 11 settings home; the
  `package.json` `pnpm` field is no longer read), the lockfile swaps the one
  package, and the override comment records that it is retired when upstream
  moves the pin. Nothing under `src/` reads `undici`; the check chain is
  unaffected.

### Changed

- **The peer declarations become floor ranges, so a newer harness installs
  the plugin unchanged.** The `@deepseek-ai/dsh-*` entries in
  `peerDependencies` move from the exact pin to `>=0.2.1-rc.3`, and
  `@deepseek-ai/cordis` / `@deepseek-ai/schemastery` widen from `~` to `^`
  (`^4.0.5`, `^3.18.5`). An app that ships a newer harness release now
  satisfies the peers without waiting for a plugin release — same-line rc
  bumps and every stable release install cleanly; only a brand-new
  prerelease line (`0.2.2-rc.1` against `>=0.2.1-rc.3`) still warns, because
  semver admits a prerelease only against a comparator on its own tuple and
  no range can promise an unpublished line. That residue is what the weekly
  peer-canary is for: it still resolves the `next` dist-tag into a scratch
  tree and flags when the line moves past a floor — the signal to re-run the
  `docs/PEER-PARITY.md` comparison and raise the floor in the commit that
  matches the harness release. The devDependencies keep their exact pins, so
  the gates stay reproducible and the parity audit keeps naming one line.
  `scripts/doctor.mjs` learned the new shapes (`peerSatisfied` now reads `>=`
  and `^`, and its `compareVersions` orders prerelease identifiers by semver
  §11 — `rc.10` above `rc.9`), `scripts/peer-canary.mjs` parses and preserves
  the shapes, and `AGENTS.md`, `CONTRIBUTING.md`, `SUPPORT.md` and
  `docs/PEER-PARITY.md` state the new policy.

- **The dev pin line moves to DeepSeek Harness `0.2.1-rc.3`.** Every
  `@deepseek-ai/dsh-*` pin in `devDependencies` goes from `0.2.1-rc.2` to
  `0.2.1-rc.3` — the release the `next` dist-tag resolves to — and
  `pnpm-lock.yaml` refreshes with it. `@deepseek-ai/cordis` and
  `@deepseek-ai/schemastery` stay at `4.0.5` / `3.18.5`: upstream's `vendor/`
  did not change on this line.

  No module under `src/` changed, and that is the finding. The three peers
  this plugin subclasses or replicates ship byte-identical `lib/index.js`
  files on rc.3 — `dsh-fs-local` (the fsio dialect, still 909 lines), `dsh-fs`
  (the `FsVersion` brand) and `dsh-bash-local` (the spill machinery) — so
  every line reference in `docs/PEER-PARITY.md` still names the same code;
  only the tarballs' digests changed, and the parity doc now carries the
  `0.2.1-rc.3` ones with the re-check dated 2026-10-26. That byte-identity is
  also the evidence behind the new peer floor: the same code answers above
  rc.3. Upstream's release notes for the line are UI- and LLM-side
  (navigation entry customization, analytics, the official `/models`
  listing): the one composition-visible change is a new `entry-customization`
  UI row in the app's own `cordis.patch.yml`, which rides with the app's
  bundle rather than this plugin's layer. `preset-wsl` needed no
  regeneration — `packages/bundle/web-app/presets/standard.patch.yml` is
  byte-identical on rc.3 — and the provenance comment in `cordis.patch.yml`
  now names the rc.3 tree.

## [0.13.1] - 2026-10-19

A patch release restoring `wsl-shell-env`: the component mounts again, and the
managed `DSH_*` facts it contributes now reach commands on the default
resident-agent path.

### Changed

- **Upstream proposals filed.** The session-notice seam
  ([#10263](https://github.com/deepseek-ai/deepseek-harness/discussions/10263)),
  the `spawnSpec` seam (#10261), the fsio export (#10262), the UNC-workspace bug
  (#10260) and the WSL-workspaces RFC (#10264) now point at their discussions;
  the local drafts carry the links.

### Fixed

- **`wsl-shell-env` no longer fails to activate.** The row sweeps the
  live-agent list at mount to warm facts for sessions that opened before it,
  but declared only `shellEnv` in `inject` and read `ctx.agents` as a property.
  Cordis 4 refuses that read — `cannot get property "agents" without inject` —
  so `apply()` rejected and the plugin manager listed the component as 异常
  (`包含的组件 → 异常`), with the whole contribution missing from shell calls.
  The sweep now reads the service through `ctx.get("agents")`, the sanctioned
  access for a service this row does not inject: activation no longer depends
  on an agent loop, and the sweep still runs when one is composed.
  `wsl-preflight` carried the same property read inside a `try`/`catch`, where
  the throw silently disabled its mount sweep; it gets the same fix.
  `test/shell-env.test.mjs` and the real-cordis check in
  `test/preflight.test.mjs` mount both rows against the guard.

- **The managed `DSH_*` namespace now reaches commands on the default
  resident-agent path.** `ShellExecSpec.dshEnv` was forwarded only by the
  one-shot `wsl.exe` fallback; `executeViaAgent` dropped it before
  `agent.exec` — after the mount fix above, the row registered its facts but
  no model shell call could see `DSH_HOME`, `DSH_SESSION_ID` or any
  `DSH_WSL_*` value (`env | grep '^DSH_'` was empty). The handle now carries
  the merged map (`env` first, `dshEnv` last — the same order the one-shot
  path uses) into the agent's `SETENV` frames. `test/agent-exec.test.mjs` and
  `test/provider.test.mjs` pin the frame, and both checks fail against the
  previous build.

## [0.13.0] - 2026-10-19

This release ships the P0/P1 hardening batch: session-scoped `auto`
sandboxing, resident-agent recovery with doctor coverage, the packed-install
E2E, measured GUI-preview and `@`-reference probes, and the docs/community
entry points.

### Added

- **`pnpm run preset` — the `preset-wsl` override helper.** `wsl-shell` and
  `wsl-fs` sit inside `preset-wsl`'s `config.plugins`, so a patch that targets
  them by id is ignored with only a loader warning. The helper prints the
  complete `preset-wsl` block, applies `distro`/`sessionSandbox`/`sandbox`/
  `maskWindowsDrive`/`agentBackend`, and `--check` fails loudly with the exact
  block to paste when a layer carries the nested id patch. See
  [docs/CONFIGURATION.md](docs/CONFIGURATION.md#configure-wsl-shell-and-wsl-fs).

- **Session-notice upstream payload ready.** The exact title, body and `gh`
  command for the session-visible notice proposal are in
  `docs/upstream/proposal-session-notice.md`; it remains unfiled (a maintainer
  action).

- **Configuration stability and migration policy.** `docs/MIGRATION.md` records
  the below-1.0 freeze (new keys preserve behavior, removals refuse at boot with
  a migration, meaning changes get a note), the deprecation path with the
  `substrate: "share"` and `distro: ''` cases, and the release-gate table with
  the manual legs (probe suite, clean machine, aarch64) marked unrun.
  RELEASING and SUPPORT link it.

- **Upstream promotion pack documented.** `docs/upstream/promotion-pack.md`
  records the `packages/wsl/*` layout (ten capability packages plus an
  integration package), the seam/RFC index, what the composition boot test
  covers and its gaps, and the install proof. Promotion stays packaging and
  proof, not a dependency.

- **`@`-reference traversal cost measured; seam deferred.** The Windows walk
  over the WSL share is ~56× the ext4 walk on a 520-entry tree (84.7 ms vs
  1.5 ms) and is now reproducible with `pnpm run probe:file-reference`.
  `docs/UPSTREAM-FILE-REFERENCE-SEAM.md` records the three-function seam, the
  ready (unwired) plugin consumer, and the decision to keep the 9p walk until
  upstream exposes the funnel.

- **Community loop: issue forms, triage targets and a contributor path.**
  Feature-request and setup-report forms (the setup form requires
  `doctor --json`), a chooser that disables blank issues, SUPPORT's P1
  three-business-day target and two-to-four-week cadence, and a
  `good first issue` path in CONTRIBUTING.

- **Quickstart and performance entry pages.** `docs/QUICKSTART.md` is the
  five-minute path (prerequisites, install, first session, Node/Python/Rust/Go
  and monorepo recipes, honest Tier 1/Tier 2 table); `docs/PERFORMANCE.md`
  records the 9p-vs-agent numbers and the GUI-preview baseline with reproduction
  commands. The visual demo is explicitly still missing.

- **GUI-preview latency has a measured baseline.** `pnpm run probe:gui-preview`
  drives the routed backend's `stat`, `listDir` and 1 MiB `readByteRange` with
  p50/p95 budgets (stat 100 ms, listing 500 ms, page 1 s/MiB). On this machine:
  p95 2.7 ms / 5.1 ms / 63.5 ms per MiB. No optimization follows; the
  `workspace-files` row is untouched.

- **LSP seam researched and deferred.** `docs/UPSTREAM-LSP-SEAM.md` records that
  the harness ships `dsh-lsp`/`dsh-lsp-stdio`/`dsh-tool-lsp` but the 0.2.1-rc.2
  base composition mounts none of them, and that a WSL provider needs a
  preset-scoped subprocess provider plus URI translation. The prototype is
  deferred behind an explicit trigger; no LSP claim is made in the README.

- **Peer-upgrade canary.** A weekly workflow resolves the `next` dist-tag of
  every pinned peer, tests that line in a scratch copy (`pnpm test` + the
  composition boot test), and publishes the exact version delta in the run
  summary; a moved line that fails fails the run. `pnpm run canary:peers`
  performs the check locally.

- **The strict profile is documented and probed.** `maskWindowsDrive: true` with
  `sandbox: true` hides `/mnt` from confined profiles; CONFIGURATION describes
  the trade-offs and the visible/masked/disabled interop matrix, and
  `probe:sandbox` now asserts the masked leg (empty `/mnt`, unreachable Windows
  binary, writable workspace). Enforcement stays `partial`; the binfmt content
  escape and the distro-level closure are stated.

- **Install/upgrade/uninstall E2E.** `pnpm run e2e:install` packs the tree,
  installs it into a fresh `%TEMP%` `DSH_HOME`, composes `--dump-config`, removes
  it, and upgrades from the previous minor with a marker proving the profile
  layer survived. `test/packaging.test.mjs` keeps the packed file list honest in
  `pnpm test`.

- **The doctor probes the resident agent.** `agent.handshake` starts the
  shipped shell agent in the distro, reads its HELLO (pid, protocol, script
  digest) and stops it, so a missing or stale agent script is a named check
  instead of a first-command failure. It also reports the agent cache and the
  live/stale `dsh-wsl-*.scope` counts.

- **`pnpm run doctor` — one command for the environment prerequisites.** Reports
  Windows/WSL versions, the distro and its login shell, bubblewrap usability,
  systemd / the user manager / `systemd-run` / Linger, the optional tools, peer
  versions, the native-agent cache, stale `dsh-wsl-*.scope` units and the
  profile-patch trap that silently ignores `wsl-shell`/`wsl-fs` overrides. Each
  failure carries one copy-paste remedy; `--json` is the machine shape, and
  `--fix` only sweeps stale scopes unless `--install` plus a confirmation allows
  a package install. `diagnose` is now the read-only alias.

### Changed

- **`sessionSandbox: auto` — the session runtime is an optimization, not a
  prerequisite.** `wsl-shell` and `wsl-fs` accept `true`, `false` or `"auto"`;
  `auto` uses the systemd user scope when it is available and otherwise falls
  back to the per-command `bwrap` profile — still confined, never unconfined —
  reporting `sessionScope: "session" | "per-command"` in the command result.
  A failed verdict is re-probed at most once a minute, so installing systemd or
  enabling Linger upgrades without an app restart. `true` keeps refusing with
  the existing remedy; `false` is unchanged.

- **The session preflight also checks the session-runtime prerequisites.** It
  now probes systemd as PID 1, the user manager, `systemd-run` and Linger —
  not only `bubblewrap` — when a distro session opens, and publishes the same
  advisory to the session's runtime context as well as the log. `sessionSandbox:
  false` on the `wsl-preflight` row skips the session half. DSH 0.2.1 has no
  session-notice seam; the ask is recorded in
  [docs/UPSTREAM-SESSION-NOTICE.md](docs/UPSTREAM-SESSION-NOTICE.md) and the
  boundary in [docs/LIMITATIONS.md](docs/LIMITATIONS.md#session-start-advisories).
  Advisory only: nothing is installed and fail-closed behavior is unchanged.

- **The distro follows the workspace.** `distro: ''`/`'auto'` now selects the
  distro from the request workdir or target UNC; `'default'` forces WSL's
  default, and an explicit name still pins. Shell, files, root-plane routing,
  the GUI terminal and `shell-env` all use the same rule, and the shared agent,
  substrate, home and session-runtime state are cached per distro. A pinned
  profile still refuses a foreign UNC with `FS_OUTSIDE_DISTRO`. This changes the
  previous meaning of `distro: ''` (WSL's default): set `'default'` to keep that
  posture.

### Fixed

- **A dead resident revives with bounded backoff instead of staying dead for
  the process lifetime.** A failure that spends the one permitted rebuild now
  leaves the agent `dead` with a revival scheduled (2 s, 4 s, 8 s); the next
  call after the delay gets a fresh transport and its own single rebuild, and
  nothing from the dead generation is replayed. After three deaths the state is
  permanent and the refusal names the restart remedy. `status()` exposes the
  live state, pid, last error and pending count for diagnostics.

- **A cancelled command's signal can no longer kill the next one.** The
  out-of-band USR1 carries no request id: a signal meant for a timed-out
  command could land after the agent had moved on, and the next command then
  died with exit 138 but reported `completed`. A host timeout no longer sends
  the signal at all (the in-distro watcher is the one that kills that
  command), and an explicit cancel now waits briefly and is dropped once the
  request answered or a newer request is running.

- **A missing workdir is reported with its path on the native agent.** The
  native agent reports the failed spawn as reason `spawn`, without naming the
  directory; the executor now treats that as its own error class and retries
  the command on the one-shot path, whose `chdir(<path>) failed` warning names
  the directory.

## [0.12.0] - 2026-10-19

The GUI file service keeps the shipped `workspace-files` row: its server-only
replacement dropped the browser `file` resource provider and broke Sidebar
previews. The shipped row now serves WSL paths through `fs-routing`. The
`wsl-shell.maskWindowsDrive` wiring fix ships with it.

### Fixed

- **`wsl-shell.maskWindowsDrive` reaches the per-command sandbox.** The shell
  executor built its `WslSandbox` without the configured key. With
  `sessionSandbox: false` the per-command profile therefore left `/mnt`
  visible after the operator asked for the mask; with `sessionSandbox: true`
  the runtime still masked the drive, but the decorated result reported
  `windowsDrive: "visible"`. The executor now passes the value, matching
  `wsl-fs` and `fs-routing`.

- **Sidebar previews work: the GUI file service keeps the shipped
  `workspace-files` row.** The former `workspace-files-wsl` takeover replaced
  that row with a server-only subclass, which dropped the browser `file`
  resource provider and made every Sidebar preview report "The file resource
  service is unavailable." The shipped row now serves WSL paths through
  `fs-routing`, so the server and client halves stay paired. The trade-off is
  GUI-only: a listing, `stat` or page read takes roughly four to six agent round
  trips instead of one, and a deep page read streams the preceding lines through
  the pipe. The model's file tools, search and `@` references are unaffected.

## [0.11.0] - 2026-10-18

The shared read agent is the native binary (A7): unconfined reads now use the
packaged static-musl agent with the shell as the fallback, cutting 16
concurrent reads from 342-614 ms to 2.4-8.2 ms. The A6 FS measurement and
metrics ship with it.

### Added

- **The shared read agent is native (A7).** `WslAgent` gained an async
  `prepare()` hook; `sharedAgent` uses it to select the packaged native binary
  through `agentBackend` (`auto`/`native`), with the shell as the fallback
  (`shell`, a failed preparation, or a native HELLO/runtime failure; the reads
  never fail closed). The A6 probe measures 16 concurrent shared reads at
  2.4-8.2 ms, down from 342-614 ms on the shell. The native shared agent also
  serves the picker, the subprocess activity probes and the non-session
  command path, so those inherit EXEC concurrency.

- **`WslAgent.metrics()`.** Per-kind queue wait (sent -> ACK), execution time
  (ACK -> settle), in-flight peak, rejected and cancelled counters; the
  47-check lifecycle suite covers the counters and the reset.

- **`test/probe/fs-queue.mjs`.** A live measurement of both FS agents. The A6
  run showed the shared shell reads were the batch bottleneck (16 concurrent
  `stat`/`read`/`list` at 342-614 ms, queue up to 583 ms) while native FS ops
  execute in 0.2-0.3 ms; the A7 run measures the native shared reads at
  2.4-8.2 ms. v6's lock removal only takes 16 native writes from 7.7 ms to
  ~5 ms, so it stays deferred.

### Changed

- **The plan after the A6 measurement: A7 (native shared reads) landed, v6
  deferred.** [`docs/ROADMAP.md`](docs/ROADMAP.md) records the done, next and
  deferred steps; ADR 0002, LIMITATIONS and the READMEs describe the native
  shared reads and the v6 deferral.

- `test/probe/fs-queue.mjs` and the README/LIMITATIONS/ROADMAP describe the
  native shared reads; `test/agent-shared.test.mjs` covers the shell selection.

## [0.10.0] - 2026-10-18

The native in-distro agent is the default session-runtime backend: `agentBackend: auto`
selects the packaged static-musl binary for the distro's architecture, the shipped
shell agent stays as the fallback, and `native`/`shell` keep the strict and forced
modes. The peer line moves to DeepSeek Harness `0.2.1-rc.2`, which is the desktop
app's own version line. No module under `src/` changed, and that is the
finding, not an omission: every peer artifact this plugin subclasses or
replicates is byte-identical to the one shipped for `0.2.0-rc.2`, except one
added field in the `dsh-api-workspace-files` class that `WorkspaceFilesWsl`
extends (and that package's regenerated typert artifacts), so the seams the
code is built on did not move. What did move is the shipped composition — the
standard agent preset — and the plugin's embedded `preset-wsl` is regenerated
from it.

### Added

- **The watcher uses inotify when it can.** With `inotifywait` installed and an
  unbounded directory target, the in-distro watcher now uses recursive inotify
  watches and coalesces events to one callback per 0.5s instead of polling
  `find`. A file target, a positive `watchMaxDepth`, or a missing
  `inotify-tools` keeps the polling fallback, so the backend is optional. The
  polling mtime-old blind spot does not apply to the inotify path.

- **`sessionSandbox` runs one session's commands in one scope.** With the key
  on, the shell executor acquires the runtime for `(distro, workspace,
  policy)` on the first command, reuses it for the session, runs the command
  WITHOUT the per-command bwrap wrap (the runtime's own mounts confine it),
  and releases it from the preset scope's disposer — closing the agent and
  stopping the unit, whose cgroup reaps the session's leftovers. On in the
  shipped preset; requires `agent: true`, systemd as PID 1, a reachable user
  manager, `systemd-run` and `Linger`. The preflight refuses with the remedy
  when one is missing (only a success is cached, so following the remedy
  needs no app restart); set `sessionSandbox: false` for the per-command
  shape. Validated on a live session: `ps -p 1` is systemd, the command's
  cgroup is the `dsh-wsl-*.scope`, a background process and `/tmp` survive
  across commands, and the unit disappears after the session ends.

- **The session-runtime registry.** `src/session-runtime.ts` refcounts one
  agent per `(distro, workspace, policy)`, composes the systemd user scope
  prefix with a bwrap mount profile that avoids a PID namespace (and binds the
  real `/tmp` under `workspace-write`), and tears a runtime down by closing the
  agent and then stopping the scope. `--unshare-pid` is now a profile option
  (default true), and the agent accepts an explicit lease independent of the
  idle close. Tests cover the refcount, the mode-specific mounts, the mask in
  the key, the explicit lease, and the close-then-stop order. It is wired into
  the shell executor behind `sessionSandbox`, with a preflight that refuses
  with a remedy; the filesystem provider's unification is next.

- **The session-scoped sandbox's launcher primitives.** `src/session-scope.ts`
  builds the systemd user unit name, the `systemd-run --user --scope` prefix,
  the stop argv and the preflight probe argv; unit tests pin the shapes and the
  sanitization. ADR 0001 records the runtime-ownership decision the wiring
  still has to make (the agent is a per-distro singleton today). No behavior
  change yet.

- **`docs/VALUE.zh.md` states what the plugin is worth, in Chinese**, for a
  reader deciding whether to install it: the three misalignments it removes,
  six values each with its mechanism and the evidence that backs it, the
  comparison against no integration / desktop remoting / putting the CLI in
  WSL, the costs and limits stated before the sale, how the claims are
  proven, and a rule for when not to use it. It is linked from both readme
  indexes and sits beside the reference docs, never in place of them.

### Changed

- **The peer pins move to the `0.2.1-rc.2` line**: `@deepseek-ai/dsh-*` at
  `0.2.1-rc.2`, `@deepseek-ai/cordis` at `~4.0.5`, `@deepseek-ai/schemastery`
  at `~3.18.5`, with `pnpm-lock.yaml` refreshed. pnpm's release-age policy
  records the exact closure it had to exempt in `pnpm-workspace.yaml`, the way
  the harness repository does. The three seam packages were compared byte for
  byte against the previous pin: `dsh-fs-local`'s `lib/index.js` (the fsio
  dialect this plugin replicates), `dsh-fs`'s, and `dsh-bash-local`'s (the
  spill machinery and the `spawnSpec` seam) are identical files, so every line
  reference in `docs/PEER-PARITY.md` and `docs/UPSTREAM-SPAWN-SEAM.md` still
  names the same code — only the tarballs' digests changed, and
  `docs/PEER-PARITY.md` now carries the `0.2.1-rc.2` ones. `cordis@4.0.5` and
  `schemastery@3.18.5` likewise publish the same bytes as `4.0.4` and
  `3.18.4` except for their manifests. Elsewhere: `dsh-fs@0.2.1-rc.2` drops its
  unpublished `./invariant` export subpath (nothing here imported it),
  `dsh-subprocess-local`'s new code is Linux systemd scope selection (this
  plugin spawns `wsl.exe` from a Windows host), `dsh-api-workspace-files` adds
  one `resource` field to its own lookup registration, and the typert protocol
  gained modules.
- **`preset-wsl` is regenerated from the shipped standard preset.** The rows
  that arrived are the clock-reading `time-context` row, `tool-schedule`, and
  the disabled `tool-plugin-market/tools` row; the rows that left are
  `tool-ralph` and the disabled `subagent_codex` / `subagent_claude_code`
  entries, whose providers the preset no longer declares anywhere. The two
  `tool-subagent` rows drop `backgroundMode`, the plan-mode section's first
  sentence now says the plan is approved *through* `exit_plan_mode`, and
  `persona.suffix` is gone: the host plane's new `working-directory` row
  reports the Session's cwd, so the "Your working directory is …" suffix is no
  longer the mechanism. The three deliberate deviations from the shipped copy
  — the `wsl-env` realm wrapping every row, the fixed shell-tool choice, and
  the preset's identity — are unchanged, and the transformation is now
  `scripts/build-preset-wsl.mjs` (in git history) rather than the
  machine-local generator the block used to name: it takes the shipped file and
  prints the row, and its output is the committed block byte for byte.
- `docs/UPSTREAM-TERMINAL-FONT.md` closes: the `0.2.1-rc.2` line made the
  terminal font a user setting (`--dsh-font-family-terminal` /
  `--dsh-terminal-font-size`), so the hardcoded stack it argued against is now
  only the fallback appended after the user's list.
  `docs/UPSTREAM-TERMINAL-TITLE.md` was re-checked against the new tag and is
  unchanged, including after the terminal controller's 0.2.1 rework: the tab
  title is still built from `shell.name` alone.

### Fixed

- **The GUI file service loads again from a linked install** (`workspace-files-wsl`
  failed to import, and the Desktop host then died on a `write EOF`). The module
  imports `@deepseek-ai/dsh-api-workspace-files` and
  `@deepseek-ai/dsh-typert-protocol` at runtime, but both were declared only as
  dev dependencies. The runtime's linked-plugin resolver routes a bare import
  to the installation package only when the plugin's own manifest lists that
  name under `peerDependencies` (`dsh-app-boot`'s `readPeerNames` /
  `routeLinked`), so the import missed, the entry never activated, and Desktop
  exited 1; the fatal `write EOF` is the shell writing to that already-exited
  host. Both names are peers now, and `test/peers.test.mjs` scans every
  `lib/*.js` import so an undeclared runtime package fails the check chain
  instead of the app.

- **A warm native-agent cache no longer kills the Host on startup.** The
  in-distro copy script prints the cache path and exits *without reading stdin*
  when the digest already matches. `copyBinary` still streamed the packaged
  binary into that closed pipe and left stdin's `error` event unhandled; on
  Windows the write surfaced as `write EOF` and took the Host down before the
  UI could load, so the first run (cold cache) worked and every later start
  crashed. The write error is absorbed now — the exit code and stdout already
  decide the result — and a POSIX regression check runs an early-exit script
  against a payload larger than any pipe buffer.

- **The root-plane router survives its first distro target, and that path now
  has a regression test.** Three defects sat behind the same runtime failure:
  - `WslRoutingFileSystem` kept its state in ES `#private` fields. Cordis
    invokes a service method with a shadow receiver (the traceable proxy
    `ReflectService` builds), and private members do not cross it, so the first
    routed call threw `Cannot read private member #distro from an object whose
    class did not declare it`. The fields are plain now, exactly like the host
    backend's own `config` and `locks`.
  - Constructing the distro backend with the router's context re-registered
    `fs` in the same scope (`service "fs" has been registered`). The backend
    now receives an `fs`-isolated child scope, while `sandboxPolicy` still
    resolves from the parent. The router captures its construction context,
    because `this.ctx` inside a method is the *caller's* context, not its own.
  - The row dropped the `static inject = ["sandboxPolicy"]` declaration the
    shipped `fs-sandbox` row carries, although the backend it constructs reads
    `ctx.sandboxPolicy.defaultMode`. That service is provided by a sibling row,
    not an ancestor, so the fiber could not resolve it and construction failed
    with `cannot get property "sandboxPolicy" without inject`. The declaration
    is restored.

  The `0.2.1-rc.2` line's new `working-directory` row resolves the session cwd
  through the root `ctx.fs`, which is what first exercised the distro branch.
  `test/composition.test.mjs` now boots the takeover row through the Loader
  and drives the whole routing table through the service proxy — distro side
  stubbed at the backend surface, host side over a temp workspace, with the
  policy supplied from a sibling fiber as in the app — so all three defects
  fail the unit suite instead of a session.

- **The GUI file service confines every read to the workspace, not just
  listings.** `stat`, `read` and `readBytes` passed the joined Linux path
  straight to `stat`/`sed`/`tail`, so an absolute path outside the workspace,
  a `..` traversal, a symlink leaving it, or another distro's UNC name were
  served — while `list` already resolved the real path and refused escapes
  with `workspace-file/outside-workspace`. All four ops now share one guard:
  `realpath -L` on the target and the root, then the same root/under-root
  test, so an escape is the same refusal whichever op asks. The new checks
  drive the real `sh` guard against a temp root (absolute sibling, `..`,
  symlink out, symlink in, the root itself) and assert the refusal mapping in
  all three ops.

- **The resident transport owns its generation and its pipes.** Three
  lifecycle leaks shared one cause — state keyed by "the current process"
  instead of by the process that actually emitted the event:
  - Every spawn now owns a generation; its `error`, `exit`, `stdout` and
    `stderr` handlers return unless `this.process` is still that child, so a
    stale exit can no longer settle a newer start, null a newer transport, or
    let a stale watchdog kill it. `handshakeTimer`, the ACK-armed watchdog and
    the frame-cap kill all bind to their own child.
  - `close()` settles the requests it interrupts, fails a start it interrupts,
    and destroys the host's ends of `stdin`/`stdout`/`stderr` after the exit.
    A descendant that inherited a pipe's write end can no longer keep the
    read side — and the fd — open until it exits.
  - The agent's lease and timeout watchdogs now spawn with `/dev/null` stdio,
    so their `sleep` children do not hold the protocol pipes after the agent
    exits. Without this, killing the watchdog subshell left the `sleep` as an
    orphan holding the write ends for up to the full lease window (12 minutes
    at the shipped 720 s), which is what kept a test process alive after every
    check had already passed.

  The fake transport covers the stale-exit and stdio-teardown checks; the real
  `sh` agent is spawned with a 720 s lease and asserted to close its pipes
  immediately after `SHUTDOWN`.

- **Cancellation reaches the command the agent is blocked on.** The stdin loop
  is serial: a `KILL` frame written while a command ran sat in the pipe until
  that command finished, and by then the id no longer matched, so the frame
  was dropped. A request aborted mid-flight kept running to its own timeout; a
  request aborted while queued ran in full later, with its answer discarded as
  noise. Protocol 5 adds the agent shell's PID to `HELLO`; on abort the host
  delivers `SIGUSR1` from a second `wsl.exe`, and the agent's trap kills the
  request's process group — TERM, then KILL after the same 3 s grace the
  timeout watcher uses. A request cancelled while it was still queued stays in
  the pending map and is signalled on its `ACK`, so it is killed the moment it
  becomes the running one; its late `RES` only cleans up. A PID-namespaced
  confined resident is never signalled by its HELLO pid (that PID does not
  exist in the distro and could name an unrelated process) — there the KILL
  frame remains the fallback, and filesystem ops are short by construction.
  The `KILL` frame stays as the fallback everywhere.

  The fake transport covers the started, queued and confined cases; the real
  `sh` agent is asked to run `sleep 30`, receives `USR1` after its ACK, and is
  asserted to answer with a non-zero exit well before the sleep ends.

- **The agent's ACK is emitted only once the request's child exists.** It used
  to be printed just before `run_capture`, i.e. before `CURRENT_PID` was set.
  The host arms its execution watchdog and delivers `USR1` on the ACK, so both
  could race the spawn: a cancellation right after the ACK found an empty
  `CURRENT_PID`, dropped the signal, and the command ran to its own timeout.
  `run_capture` now prints the ACK after `CURRENT_PID=$!`, which is what the
  host's comment always claimed it meant.

- **The GUI page contract no longer returns its EOF probe line.** `pageArgv`
  reads one line past the requested page so EOF is decidable from the yield;
  `distroRead` returned every line it got and derived `lines`/`eof` from the
  probe, so an N-line page carried N+1 lines, a page ending exactly at the file
  reported `eof: false`, and `bytes` added the line count on top of the UTF-8
  length (over-charging CRLF files and refusing pages that fit). The probe is
  split off before counting, `eof` means "no line past the page", and `bytes`
  is the page's own UTF-8 length. Tests cover truncation, exact EOF, and the
  byte cap.

- **The resident's pending queue is bounded.** One resident refuses a request
  past `maxPending` (64 by default) with a clear "requests in flight" error
  instead of growing its map — and the retained frame lines — without bound.
  A single frame's size is still the caller's.

- **The output budget now bounds the capture while the command runs.** The
  agent wrote stdout and stderr to two unbounded files and applied
  `maxOutputBytes` only while encoding the `RES`, so a chatty command could
  fill the distro's `/tmp` — and a huge answer could exceed the 256 MiB frame
  cap and kill the shared agent. With a budget, both streams are captured
  through FIFOs drained by a bounded `dd` reader; the rest is discarded, so
  the files stay within a block or two of the budget. The readers are given a
  one-second grace once the request's own process is gone and then stopped, so
  a background descendant holding the FIFO cannot delay the answer — and the
  grace lets a just-exited command's output reach the file before the reader
  is stopped. The block slack is what distinguishes "exactly at the cap" from
  "cut". The unbounded path (`FS` frames) still writes files directly. Tests
  cover `yes` capped at 1 KiB (`truncated: true`) and `sleep & echo` answered
  without waiting for the background child.

- **Confined file mutations share the session runtime.** With `wsl-fs`
  `sessionSandbox: true` (the shipped preset), a confined `writeText`/`editText`
  acquires the same `(distro, workspace, policy)` runtime as the shell
  executor: one agent, one mount profile, one real `/tmp`, and the same scope
  lifecycle. Reads stay on the plain shared agent; the app-level `fs-routing`
  backend keeps the mode off because it is not session-owned. A failed
  preflight refuses the write with the systemd/linger remedy.

- **A closed watcher signals its loop by PID.** The heartbeat alone cannot
  rely on the pipe closing when the host kills `wsl.exe`, so the loop now
  announces its shell PID (`P <pid>`) before READY and `close()` sends it
  `TERM` through a second `wsl.exe`; the TERM trap removes the stamp. The
  real-machine watch probe now asserts the loop is gone, matching the script's
  own argv rather than the `pgrep` wrapper. This is the fix the probe found
  when the heartbeat-only version was tried on the real transport.

- **A failed port scan keeps the last successful snapshot.** The ports
  environment fact was set to an empty list on any scan failure, which the
  model reads as "nothing is listening". A failed scan (agent out, non-zero
  exit) now leaves the previous list in place and logs a debug line; only a
  successful empty scan produces an empty list.

- **The stale-scope sweep recognizes the native agent.** It looked only for
  `wsl-agent.sh` in the scope's cgroup, so a live native session scope (whose
  agent is `dsh-wsl-agent`) could be stopped at the next session preflight.
  The liveness check now accepts either marker; a scope with only leftover
  background processes is still reaped.

- **The native EXEC timeout is seconds.** The spike read the v5 EXEC frame's
  timeout field as milliseconds, so a 120 s budget killed every command after
  120 ms; longer commands exited 143 on the native session. It now converts
  seconds (`Duration::from_secs`), and the spike's check runs a 300 ms command
  under a 2 s budget so the unit cannot regress silently.

- **The inotify watcher is reaped promptly on close and on a vanished
  directory.** The blocking FIFO read is woken by a one-second marker, so the
  TERM trap runs and the target check reports `E` within a second of the
  directory disappearing. The real-machine probe's close and vanished-target
  checks now pass with `inotify-tools` installed; the pre-watch creation check
  was also corrected (a file created before the watch is not the polling
  mtime blind spot).

- **A closed watcher no longer leaks its distro-side loop.** `close()` kills
  `wsl.exe` but cannot signal the loop inside the distro, and a loop that only
  writes on changes would sleep and poll forever. Each tick now writes an
  ignored `H` heartbeat; a `PIPE` trap turns the closed pipe's SIGPIPE into a
  clean exit through the stamp-removing EXIT trap. The host ignores `H`; the
  real-`sh` check closes the pipe and asserts the loop exits and the stamp is
  gone.

- **A distro target contains only targets in the same distro.** `contains()`
  compared Linux path strings, so another distro's share (or a `..`-bearing
  key) could test as contained when the spelling lined up. It now compares the
  distro coordinate and lexically normalizes the paths; the resolver remains
  the canonicalizer for symlinks.

- **A `notdir` failure reports `FS_NOT_DIRECTORY`.** The wire reason was
  mapped to `FS_NOT_FOUND`, so a path whose parent is a regular file looked
  like a missing path. It now carries the specific code the tool layer already
  knows, so the model gets the right remedy.

- **Stale session scopes are swept.** A hard kill of the app can leave a
  `dsh-wsl-*.scope` and its background processes behind. The session preflight
  now lists those units and stops one only when its cgroup has no
  `wsl-agent.sh`; a live agent means another session still owns it. The sweep
  runs once per distro per process (a failed spawn re-arms it) and is a no-op
  without a user manager. Validated on a live user manager: two
  `dsh-wsl-test-sweep*` scopes with only a `sleep` were stopped while the
  session's own scope (with its live agent) stayed active.

- **`watch()` accepts a file target.** The poll loop treated every
  non-directory as vanished, so `ctx.fs.watch` on a regular file failed
  immediately with "no longer exists". A file is now watched by its
  `mtime:size` fingerprint — a rename-over or an in-place write fires — and a
  removal reports the target as gone. Directory watching is unchanged. A
  real-`sh` check runs the loop against a temp file (READY, a size change, a
  removal).

### Notes

- **The native-session probe.** `test/probe/native-session.mjs` (also in the
  real-machine suite and the self-hosted probes job) exercises the packaged
  native binary end to end: the cache/digest, the session scope, EXEC, FS
  write/read, a KILL that reaps the request group while the agent survives, a
  wrong HELLO digest failing the handshake, and the scope/cache teardown. It
  is 8/8 on the live machine. The probe found two integration bugs, both
  fixed here: a valid cache is now reused instead of rewritten (rewriting a
  binary a live session is running fails with ETXTBSY), and the agent's stdin
  now has an error listener so `close()` after a failed handshake (EPIPE) does
  not crash the host.

- **Static musl packages for x86_64 and aarch64.** The package now ships
  `agent/native/linux-x86_64/dsh-wsl-agent` (static-pie musl, 635,752 bytes,
  sha256 `5920bdd5…`) and `agent/native/linux-aarch64/dsh-wsl-agent` (static
  musl, 535,136 bytes, sha256 `cf7dd150…`), both stripped. One static binary
  runs on glibc and musl distros, so Alpine no longer depends on the shell
  fallback. A CI job builds both (x86_64 via musl-gcc, aarch64 via
  cargo-zigbuild), tests the x86_64 build and uploads the `native-package`
  artifact; the committed binaries are the reviewed result.

- **The native HELLO binds the process to the binary.** The native agent
  hashes `/proc/self/exe` and puts the sha256 in its HELLO digest; the host
  passes the digest it copied into the cache as `expectedDigest`, so a binary
  swapped after the copy check fails the handshake before accepting a request.
  The spike is 18/18 (the new check compares the handshake to the file's
  sha256). The shell agent's script digest is unchanged.

- **The packaged native binary.** `agent/native/linux-x86_64/dsh-wsl-agent`
  ships in the npm `files`; `agentBackend: auto` resolves it for a distro whose
  `uname -m` is x86_64/amd64 (aarch64 is mapped but has no binary yet), with
  `DSH_WSL_AGENT_NATIVE` still the development override. After the sha256 copy
  the host executes the binary once with `</dev/null` and only then selects it,
  so a glibc/musl mismatch falls back to the shell agent. The CI builds the
  spike from source and runs its suite against both that build and the
  committed package binary. The musl and aarch64 builds are the next step.

- Added **`wsl-shell.agentBackend`**: `auto` (the default) uses the native
  in-distro agent when a verified source is available — the development
  override `DSH_WSL_AGENT_NATIVE`, and later the packaged per-arch binary —
  else the shipped shell agent; `native` fails the first command instead of
  falling back; `shell` forces the shell agent. Commands and confined writes
  share the session runtime, so both follow the selection. With no source and
  the default, behavior is unchanged (shell).

- Added the opt-in **native agent host wiring**: `DSH_WSL_AGENT_NATIVE=<host
  path>` makes the session runtime sha256 the binary into
  `~/.cache/dsh-wsl/agent/<sha>/dsh-wsl-agent` (never from `/mnt/c`), verify
  the distro-side digest, and spawn it under the session scope/bwrap with USR1
  off (the native reads KILL frames). The shared FS-read agent, the one-shot
  fallback and the default remain the shell agent; only x86_64 is accepted.
  `scripts/native-wiring-check.mjs` verifies the copy + real runtime + EXEC/FS
  end to end. Packaging/musl/default rollout is still pending.

- Added the **native agent spike** (ADR 0002 stage 2) under
  `agent/native/spike`: a std-only Rust event loop for HELLO/PING/SHUTDOWN/
  SETENV/EXEC/KILL with per-request process groups, plus the FS
  `stat`/`lstat`/`read`/`write`/`list`/`realpath` surface (mode, no-replace,
  expected version, staging + fsync + atomic publication; the `dsh-fs` side
  channel in the RES stderr). Its manual check passes 16/16 (concurrent EXECs,
  KILL without a second `wsl.exe`, timeout group kill, output cut with the pipe
  still drained, FS stat/lstat/read/list/realpath matching the shell,
  write/refusal, side channel, dot-dot refusal, expected-version stale replace,
  setuid mode, EXEC differential). The host wiring remains; the shell agent
  stays the shipped peer.

- Added **ADR 0002 — native in-distro agent (design)**: goals and non-goals,
  language/distribution options (Rust static binaries, copied to the user's
  cache), the v5-compatible spike and v6 concurrency protocol, the event-loop
  process model, the host integration/copy/verify path, the security and test
  matrix, the migration stages, and the triggers that would justify building
  it. Implementation is deferred; the shell agent remains the shipped peer.

- Documented the one-shot fallback's timeout boundary: the host deadline kills
  `wsl.exe`, not the distro-side tree; the session runtime's scope is the
  cleanup path, and a systemd-scoped one-shot is not shipped.


- Gates on the new pins: style 9/9, syntax 7/7 members and 3/3 chain members
  against `schemastery@3.18.5`, build freshness 74 artifacts, `tsc --noEmit`
  clean, unit suite 30/30 files, coverage 98.42% lines / 84.20% branches /
  96.01% functions. The real-machine probes were not re-run: they need
  Windows and WSL, and their peer-verify legs are covered by the byte
  comparison above.

## [0.9.0] - 2026-10-06

A usability round over the sandbox failure path: the failure stops being a
wall the first command walks into, and becomes a message that arrives early
and says how to fix it.

The bwrap refusal now classifies its cause — missing versus
present-but-failing — and prints the direct install command in the distro's
own package family (apt/dnf/pacman/zypper) instead of a hardcoded `apt-get`
line; every consumer composes it from one place. A new `wsl-preflight`
service runs the same shared probe when a distro session opens and surfaces
an unusable bwrap as a warning with the full remedy, moving the discovery
moment ahead of the first failed command — advisory only, never installing.
`pnpm run diagnose` collects a read-only, paste-ready diagnostic report for
issues, and the three bare wsl-probe failures (no distro, no `$HOME`, no
shell) now carry their next steps. The agent probe's parity legs classify
the nested-interop service timeout (`Wsl/Service/WSAETIMEDOUT`, observed on
WSL 3.0.1.0) as SKIP with the evidence attached, so an environment failure
that prevents the comparison reads as what it is instead of a parity
violation.

## [0.8.0] - 2026-10-06

The toolchain's TypeScript story completes (pnpm, a checkJs gate, and 36 of 36
modules with their declarations shipped), and with it three behaviour fixes
land: the byte-window cap is enforced, the agent path's EXEC capture budget is
honoured, and the filesystem's host-path mapping speaks its synchronous
contract.

One theme: the toolchain moves from npm to pnpm. `pnpm-lock.yaml` replaces
`package-lock.json`, CI installs through corepack with
`pnpm install --frozen-lockfile` (the `packageManager` field pins pnpm 11.7.0,
matching the harness repository), and the three dependencies with install
scripts (`@deepseek-ai/dsh-subprocess-local`, `koffi`, `node-pty`) are
allow-listed in `pnpm-workspace.yaml` — pnpm 11 blocks dependency build
scripts by default. With it: `engines` and the CI matrix align with the harness
host's own floor (`^22.19.0 || >=24.0.0`), so the Node 20 legs are gone, and
the per-target lock test drops its unused `withResolvers` gate, a Node 22+ API
that hung those legs on every push.

The unit suite also takes on the integration layer. `test/provider.test.mjs`
boots the REAL `WslShellExecutor` and `WslFileSystem` with substitutes only at
the seams that would reach `wsl.exe` — the agent, the substrate, the
confinement — so the guard chain, the mutation routing, the agent execution
path with its result decoration, the one-shot fallback and the runner-failure
remap are measured: `lib/index.js` goes from 60% lines / 9% functions covered
to 97%/90% when it joins, and measures 97.49% lines / 95.16% functions in the
released tree. The coverage gate's branch threshold moves with it, 85 to 84 —
the newly measured layer's uncovered tail is the distro-resolution branches
(`defaultDistro`'s no-distro throw, `linuxHomePath`'s refusals, the watcher's
real spawn internals) that need a live `wsl.exe`, and RELEASING.md records
the bar for raising it again: cover that tail on the Windows CI legs, or move
the coverage job to `windows-latest`. And the probes join CI: a
`workflow_dispatch` job — named for the self-hosted Windows runner, though it
carries the hosted `windows-latest` label — runs five of them: `sandbox`
unconditionally, since it needs only bubblewrap in the default distro, then
`mode`, `terminal`, `picker` and `missing-wsl` where the harness app is
present. The `sandbox` leg fails, not skips, where bubblewrap is absent, so a
dispatch to a hosted runner is no green no-op. Separately,
`test/probe/run-all-when-closed.sh`'s suite gains the four probes it was
missing — `agent`, `watch`, `substrate`, `exec`.

One more theme: the whole repository comes under a TypeScript check gate.
`tsc --noEmit` under `strict`/`checkJs` now runs as part of `pnpm test` over
`lib/**`, `test/**` and the probe scripts — a scope that narrows to what is
NOT generated once the migration completes, `lib/**` leaving the gate for the
build program below — with the types taken from the peer packages' own
declarations and the service augmentations loaded through
`types/dsh-services.d.ts`. The gate's first pass surfaced the seam work this
package already carries: the private `spawnSpec` the WSL spawn directory needs
(`docs/UPSTREAM-SPAWN-SEAM.md` bridges it) and a synchronous-contract violation
in `processPathFromHostPath`, pending a design decision.

Extending the gate to the tests found real defects the untyped corners had
been hiding: `distroReadBytes` accepted the byte-window cap (both call sites
pass it) but neither documented nor enforced it, so a ranged `readBytes`
asking past the page cap was served instead of refused — upstream refuses a
window the same way it refuses a page. Fixed against the upstream wording and
arithmetic (`lib/workspace-files-wsl.js`), with an absent length now
defaulting to the window cap rather than the whole-file cap, as upstream's
`resolveWindow` defaults it; the refusal is pinned in
`test/workspace-files-wsl.test.mjs`. Two hand-written JSDoc contracts wider
than their code (`gitSpawnRewrite`'s `argv`/`cwd`, `wslErrorCode`'s
`stdout`/`stderr` — both tolerate absence at runtime) and one narrower than
its caller (`uncToPosix`'s path) were corrected to what the functions actually
take. Test doubles are typed as the slice of the seam they script, reaching
the seam's declared type through one documented cast at the injection point —
no `any` and no new `@ts-expect-error` anywhere in the suite.

And the migration's third step opens: `src/agent-protocol.ts` is the first
module whose source is TypeScript. `pnpm run build` (`tsconfig.build.json`)
emits `lib/agent-protocol.js` plus `lib/agent-protocol.d.ts` under the same
export paths, and the artifacts stay committed so a bare checkout remains
loadable and the tarball needs no build step; the new `lint:build` gate
(`test/build-freshness.mjs`) makes `pnpm test` fail the moment a committed
artifact drifts from its source. Generated files are excluded from the
`checkJs` gate — their TypeScript sources are type-checked with
`noEmitOnError` instead, which is strictly stronger. The protocol message
union now has one home: `lib/agent.js` and the script-driven tests import
`AgentMessage` and friends from the protocol module's declarations instead of
restating them.

And the declarations land for every module. A second, declaration-only pass
(`tsconfig.dts.json`, driven by `scripts/build.mjs`) emits `.d.ts` for the
hand-written, JSDoc-typed JavaScript, and every export subpath now carries its
`types` condition — downstream finally sees this plugin's types, verified end
to end (a consumer's wrong call is rejected with the precise signature). The
declaration pass must run against a clean tree: a stale `.d.ts` is resolved as
an input exactly where `./x.js` would be, and re-emitting through it silently
degrades the result — a precise type in `index.d.ts` collapsed to `any` that
way during the migration — so the build deletes the declarations its first
pass does not own before re-emitting, and `lint:build` snapshots the
artifacts, runs the real build, byte-compares and restores the tree.
`lint:style` gained the invariant that keeps the surface from rotting: a
JavaScript export without its `types` sibling fails the gate.

`lib/paths.js` follows as the second migrated module — the path algebra every
other module imports, plus `DistroPath`/`WorldPathOptions`, which consumers
reference through `import("./paths.js").DistroPath`; the TypeScript source
keeps those names, so nothing downstream changes except that they now come
from a checked source. CONTRIBUTING records the per-module checklist this
settled into: write `src/<name>.ts`, add the generated JavaScript to the two
`exclude` lists, build, and let the suite verify the artifact is
behaviourally identical — the `exclude` step lasts only while the tree is
mixed; the finished checklist ends at write, build and test, with no list to
maintain.

Three leaf modules then follow in one pass — `agent-errors` (the two error
classes the executor switches on), `probe-cache` (the verdict policy that
remembers successes and re-probes failures) and `listing` (the picker's pure
helpers, `boundedInsert`'s generic included). Each was verified export-for-
export against its predecessor, and the whitespace-normalized code diff is
tsc's statement reflow and nothing else; every source keeps its module doc
plus a note naming the generated artifact.

The next four carry the decision layer: `fsio-text` (the byte-for-byte
replication of the peer's text mechanics — `FsCodedError` gained a declared
`code` field, and the stream decoder is typed through `node:util`, since
Node's global `TextDecoder` is a value, not a type), `fs-decisions` (the
refusal descriptors, with `Refusal` as an exported interface and `isCoded` as
a real type predicate), and `git-route`/`search-route` (the two spawn
rewrites; their generated artifacts are byte-identical modulo whitespace).
Nine of the thirty-six modules now have TypeScript sources.

Six more follow — `terminal-route`, `preset-choice`, `ports`, `bwrap`,
`agent-confined` and `agent-shared` — and they cross a structural line: a
source may now import a module that is not migrated yet. `rootDirs` merges
`src/` and `lib/` for resolution, so `./agent.js` resolves through the
generated `lib/agent.d.ts` while the emitted specifier stays `./agent.js`;
because that merge also pulls declarations in as program inputs, pass 1 now
emits into a scratch directory the build script copies from, keeping inputs
and outputs disjoint (TS5055 otherwise). `agent-shared`'s generated artifact
is byte-identical even after whitespace normalization; the rest differ only
by tsc's statement reflow. Fifteen of the thirty-six modules are TypeScript.

The mid-size tier follows: `wsl` (the `wsl.exe` interop primitives — its four
option shapes are exported interfaces now), `agent-exec` (the agent-backed
execution handle, whose request/result/runner/handle typedefs the tests and
`search-exec` already imported by name) and `shell-env` (the `DSH_*` fact
contributor, typing the harness registry it contributes through structurally,
as its JSDoc always did). `agent-exec` surfaced one Node typing fact worth
knowing: `Buffer.alloc(0)` infers `Buffer<ArrayBuffer>` while an incoming
`Buffer` is `Buffer<ArrayBufferLike>`, so the accumulators are annotated
`Buffer`. Eighteen of the thirty-six modules are TypeScript now.

Seven small modules follow — `watcher` (the in-distro mtime watch loop and its
protocol, `ChildProcess` and options typed), `sandbox-core`/`sandbox` (the
bwrap probe-and-confine pair; `WslConfined`/`WslSandboxCoreInstance` are
exported interfaces and the two class fields are `declare` so the emitted
JavaScript stays byte-identical), `terminal-activity`, `search-exec`, and the
two entry re-exports `shell`/`fs` (whose artifacts are byte-identical). At
twenty-five of thirty-six, the remaining modules are the large ones: `agent`,
`fs-substrate`, `fsio-agent`, `picker`, `subprocess`, `auto-preset`,
`workspace-files-*`, `file-reference-wsl`, `fs-routing`, and finally `index`.

The route layer follows — `workspace-files-route` (the pure build/parse pairs
for the distro-routed file service), `file-reference-wsl` (the `@`-completion
traversal strategy, with `TraversalDirent`/`FileReferenceTraversal` as
exported interfaces) and `fs-routing` (the root-plane coordinate router).
`fs-routing` is where the compiler re-met the documented upstream seam:
`WslFileSystem.processPathFromHostPath` is async against the `FileSystem`
interface's synchronous contract, so the router's lazy backend is typed as the
concrete class rather than casting the mismatch away — the seam keeps its one
visible `@ts-expect-error` in `index.js`. The port also dropped two dead
imports `fs-routing` had carried since a refactor (`windowsToLinuxMount`,
`linuxJoin`), which the emitted artifact no longer contains. The orphaned
`linuxJoin` doc block above the class — a leftover of that same refactor — is
gone too. Twenty-eight of the thirty-six modules are TypeScript.

`fs-substrate` and `auto-preset` follow — the agent-backed filesystem face
(`ResolvedTarget` exported as an interface, its six instance fields declared
with `declare` so the emitted JavaScript stays byte-identical) and the
preset-adoption plugin (whose harness service slices stay spelled
structurally, and whose `ensureSession` patch carries the `this: unknown`
parameter the JSDoc already documented). Thirty of the thirty-six modules
are TypeScript; the remaining six are `agent`, `fsio-agent`, `picker`,
`subprocess`, `workspace-files-wsl` and `index`.

`picker` follows — the biggest single module migrated so far after the
protocol file itself (494 lines). Its config, the cached distro listing and
the per-distro home map are `declare`d so the emitted JavaScript stays
byte-identical, and the browse capability object stays an inline class field,
which is how the original script wrote it. Thirty-one of the thirty-six
modules are TypeScript.

`subprocess` follows — the composition-level provider behind the GUI's
terminal window, and the last module that overrides a shipped peer class for
the terminal/search routing. Its `spawnTerminal`/`spawn` overrides are checked
against the peer's declared signatures (they pass without a new assertion),
and the two JSDoc casts the script carried (`env`, the stdout collect budget)
are absorbed into the types. Thirty-two of the thirty-six modules are
TypeScript; the last four are `agent`, `fsio-agent`, `workspace-files-wsl`
and `index`.

`agent` follows — the resident in-distro agent's whole lifecycle (756 lines).
Its seven internal methods stay `private`, which surfaced the migration's one
structural seam: a class with private members is nominal, so the declaration
generated for the still-un-migrated `fsio-agent` and the one this source emits
are not interchangeable even though the runtime object is the same class. The
one boundary (`fs-substrate` handing agents to `DistroFs`) crosses it through a
single documented assertion naming the lib-side type; it disappears when
`fsio-agent` migrates. Thirty-three of the thirty-six modules are TypeScript.

`fsio-agent` follows, and with it that seam closes: the lib-side declaration
it used to drag in is gone, so the boundary assertion in `fs-substrate` is
deleted in the same commit — the class is declared once now, and the private
members it keeps are nominal against nothing else. Thirty-four of the
thirty-six modules are TypeScript; `workspace-files-wsl` and `index` remain.

`workspace-files-wsl` follows — the distro-routed GUI file service, with
`WorkspaceFilesWslConfig`/`DistroListing` exported, the row-config read kept
as its one documented double cast (the base class keeps `config` private), and
the `readByteRange` expect-error left exactly where it was: that one is an
open design decision, not a migration artifact. Thirty-five of the thirty-six
modules are TypeScript; `index` is the last one.

`index` closes the migration — the integration layer's two providers, 1400
lines, with both documented upstream seams intact: the private `spawnSpec` a
`wsl.exe` spawn needs, and the `processPathFromHostPath` contract violation,
keep their `@ts-expect-error` carrying the reason. The generated artifact is
proven structurally identical to the hand-written module: an AST comparison
that treats the erased type wrappers (`as`, `@type` casts, parentheses) as
transparent reports only the imports the source no longer needs — a never-used
`fileURLToPath`, the dead `isUnderDistro`, and the type-only `WslAgent` (which
tsc elides; the module still loads through its other edges) — plus tsc's
reflow and one internal rename in `decorateResult`, whose result row now
derives from the handle type instead of a second type parameter. `resolve()`
returns the precise `WslExecSpec` where the JSDoc declared the wider
`ShellExecSpec`. Thirty-six of thirty-six modules are TypeScript.

The transitional scaffolding then retires, nothing left for it to do:
`rootDirs` and the scratch declaration emission existed for a mixed tree
(`src/` sources importing un-migrated `lib/*.js` neighbours), and the
declaration-only second pass (`tsconfig.dts.json`) existed to give the
hand-written JavaScript its `.d.ts`. `pnpm run build` is one `tsc` pass
emitting JavaScript and declarations straight into `lib/`, pruning
declarations no source owns; the `checkJs` gate drops its 35-entry exclude
list and states what is NOT generated — `test/**` and the ambient service
types, with `src/` checked by the build program (`noEmitOnError`); and
`lint:build` enforces the closed corpus (every `lib/*.js` has its
`src/<name>.ts`, every source has both artifacts), so "`lib/` is entirely
generated" is a checked property rather than a convention.

The real-machine probes then re-ran green on the migrated tree — 12 of 12, the
one verification face CI cannot cover (its self-hosted leg is skipped):
filesystem mutation through the throwaway wslfs profile, terminal, mode,
missing-wsl, bwrap, the shell confinement wiring, sandbox-off, picker, agent
protocol, watch, substrate and exec. The run surfaced two defects in the probe
harness itself. `ELECTRON_RUN_AS_NODE` — the flag that boots the harness CLI in
node mode — never crossed the WSL interop boundary: interop hands a Windows
process only the variables `WSLENV` lists, so the inline assignment was dropped
and the app booted as its GUI self, leaving the probe waiting on a process that
would never run; `test/probe/env.sh` lists the flag now, composed with any
`WSLENV` the caller had. And the kill-cleanup check counted every `sleep` in
the distro, which the resident agent's lease watchdog — introduced after the
probes last ran — makes non-zero by construction, alongside in-flight timeout
watchers; the check counts its own command line now, so a kill that really
leaked still fails it. And the suite's live log sits inside the checkout,
where the mirror sync's `tar` read it while it grew — `file changed as we read
it`, exit 1, `set -e` failing the probe before it ran; the sync excludes
`test/probe/.scratch` now, which is run scratch nothing at runtime reads.

One real defect fell out of the type gate's migration notes and closes here:
the agent execution path handed the EXEC frame the volatile wrapper object
where a byte budget belongs. `encodeExecFrame`'s `> 0` test was false on an
object, the frame carried 0, and 0 is the agent's "uncapped" — so the cut at
the caller's per-stream budget that `agent-exec` documents never ran, and a
chatty command cost unbounded distro memory. `src/index.ts` now reads
`config.maxOutputBytes.get()` like every other volatile field, and
`test/provider.test.mjs` pins the resolved number in the frame (the check
fails against the previous artifact). The one-shot path was always correct —
it reads the same field through the upstream executor's own `.get()`.

The second pending seam closes the same way — with an implementation instead
of a note. `WslFileSystem.processPathFromHostPath` was `async` against the
peer interface's synchronous contract, so the consumers that read it without
awaiting (spill-policy's attachment mapping, the session controller's and the
UI's path verification) received a Promise — always truthy, never the
`undefined` they test for — and mapped nothing. It is synchronous now, built
from what is already known: the distro once `distro()` has resolved it (the
pinned config, or the default `wsl.exe` answered by an earlier operation) and
the configured `cwd`, or the resolved home for a relative path. A call that
would have to ask `wsl.exe` — a cold default distro, a relative path before
the home is known — answers `undefined`, the same "no mapping" the ssh
provider gives, so the consumers take their documented refusal path instead of
receiving a bogus value. The value keeps the world spelling the backend keys
on, so their map → resolve → processPath round trip closes exactly as it does
for the host backend. `test/provider.test.mjs` pins the sync value, the round
trip, and both `undefined` cases (the checks fail against the previous
artifact). The `@ts-expect-error` count drops to three: the two remaining
design decisions and the upstream spawn seam.

The last in-code seam note closes by deletion rather than repair. The GUI file
service's `readByteRange` — a method older than the migration, which the type
gate flagged with an expect-error because its host-workspace branch called a
base method that does not exist — turned out to be unreachable: the remote
layer registers exactly the methods a decorated class declares (typert writes
its markers per instance, from the class that carries the decorators), the
base service has no such method, and nothing in the plugin or in the harness
calls it. Ranged reads already go through the wire op they always did —
`readBytes` with `options.range`, which the distro branch serves and the host
branch delegates. The method and its one test line are gone (the range case
stays covered through `readBytes`), and one more expect-error goes with it:
two remain, the exit-4 kind and the upstream spawn seam.

## [0.7.5] - 2026-10-05

One theme: a failed environment probe retries instead of being trusted
forever - the shell placeholder that used to pin bash onto every later
command, and the hardcoded distro name that minted UNC identities.

### Fixed

- **A failed shell probe no longer pins `bash` for the executor's
  lifetime.** `defaultShell` reported the literal `"bash"` when both probes
  failed - a cold distro, a flaky first `wsl.exe` call - and the executor
  cached that placeholder permanently: every later command ran bash on a
  zsh distro, and the shell tool introduced itself as bash. The probes now
  answer `undefined`; the executor caches only a real resolution and falls
  back to bash per call, so the next command retries. `shell-env` follows:
  an unresolved shell simply omits the `DSH_WSL_SHELL` fact instead of
  presenting a guess as the distro's login shell. Alongside, `toWorldPath`
  no longer mints UNC identities under the hardcoded `"Ubuntu"` fallback -
  the pinned distro is a required option now, and every caller passes it.

## [0.7.4] - 2026-10-05

One theme: the 0.2.0 review's engineering debt closes out - the five
open groups land with tests, the bootstrap remedy ships with the
package, and the real-distro probes re-run green on the protocol v4
stack.

### Fixed

- **The bootstrap remedy is shipped with the package.** The refused-write
  and sandbox messages point at `scripts/bootstrap.sh <distro> --install`,
  which the `files` list never packaged - on an npm install the advice was
  a dead end. The script rides in the tarball now (the other two files in
  `scripts/` are CI-only and stay unpackaged). The real-distro probes were
  re-run against the protocol v4 stack: agent 11/11, substrate 8/8, exec
  5/5, watch 6/6.

- **The review's remaining engineering items close out.** A `SETENV` key
  that is not a POSIX identifier is refused with a protocol error instead
  of exporting silently into every later request; an EXEC frame whose argv
  payload fails to decode refuses the request instead of running the
  command with a silent empty word where the host sent text, and a frame
  that ends before its declared argument count exits instead of running
  the op on a partial list; a non-numeric exit code reads as the sentinel
  `-1` (a value no `wait` can produce) instead of `NaN`; an unknown FS op
  maps to `FS_IO_ERROR` - naming the contract breach - instead of posing
  as `FS_NOT_FOUND`; `editText` on a file that never existed reads as
  `FS_NOT_FOUND` (the read path's dialect) while an edit that *lost* its
  file after a read stays `FS_STALE_VERSION`; a symlinked directory as a
  list target answers with the target's children (`find` used to skip its
  starting point and answer empty, exit 0); and the Linux-filename
  backslash identity limit is documented in LIMITATIONS instead of
  waiting as an undocumented wrong answer.

## [0.7.3] - 2026-10-05

One theme: the resident agent stops taking its world on faith - the
handshake now verifies the deployment's content, the agent's lifetime
survives a wedged host only by lease, and the one 9P consumer no row
replacement could reach ships its seam-ready traversal.

### Added

- **The resident agent verifies its own deployment, and outlives a wedged
  host only by lease.** The agent script is read in place from the
  distro-visible path - in the deployed layout a `/mnt/c` mirror - so a
  stale or half-synced runtime copy used to pass the version handshake
  while drifting in behavior. The HELLO line now carries the sha256 of the
  file the distro actually read (protocol v4), and both resident factories
  pin the hash of the copy the package shipped: a mismatch is refused like
  a version mismatch, with the resync command in the message. The agent
  also terminates itself when its host goes silent without ever delivering
  EOF - the wedged-relay case stdin EOF cannot cover: the host forwards a
  client lease (`idleMs` + grace) through the managed `DSH_` namespace, and
  an in-distro watchdog polls an in-flight marker so a long command's
  silence never counts against it (dash has no `read -t`; a marker file is
  the portable form). A boot sweep removes sibling `wsl-agent.*` temp dirs
  no request has touched for an hour - the residue of agents whose host
  died before their exit trap could run.
- **The `@` completion's distro traversal is built and waiting for its seam.**
  The one 9P consumer the takeover series could not reach - the GUI's `@`
  file completion - funnels all workspace traversal through three
  module-internal functions of the upstream `file-reference-local` service,
  so no row replacement can reach them. The plugin now ships the consumer
  side of RFC addendum ① (`lib/file-reference-wsl.js`): a traversal strategy
  that lists a distro workspace through the resident agent with
  `find -printf '%y\t%f'` - keeping readdir's Dirent fidelity, where
  symlinks report neither kind and are skipped instead of resolved through
  like `ls -L` would - replaces the upstream per-segment lstat walk with one
  agent exec, and returns absolutes in the root's own coordinate system,
  which the upstream scan joins children with. Deliberately not wired into
  the composition: with the seam absent, reaching the funnels would mean
  re-implementing the fuzzy ranking engine, the behavior-regression path
  the RFC rules out. The module ships tested; the takeover lands the day
  upstream takes the ~10-line parameter. The RFC addendum now carries the
  concrete interface proposal.

### Fixed

- **The Windows CI legs are green again.** The fs boot test's end-to-end
  legs read `platform is win32` as `the real-distro topology exists`, but
  the CI Windows runners ship wsl.exe with no distro installed - every
  Windows leg since the boot test landed failed there, which kept the
  release gates red through 0.7.0-0.7.2 even after the missing-module
  fix. The guard now asks WSL for its distro list and skips unless the
  test's distro is actually installed.

## [0.7.2] - 2026-10-05

One theme: the root-plane routing lands - and the composition that
silently dropped it and the workspace-files takeover is repaired and
pinned by a test that runs the plugin's real patch file through the
loader's real patch algorithm.

### Added

- **The root-plane filesystem routes by coordinate.** The root `ctx.fs`
  (behind the GUI's change feed and every un-mounted root consumer) is
  replaced by a coordinate-routing variant (`lib/fs-routing.js`): distro UNC
  identities are served by the resident agent - ext4 reads, and real watch
  events for the change feed, which previously never fired on a 9p share -
  while drive paths stay host-native. The root write fence retires with this
  round: the root plane has no write consumers (the model's writes ride the
  preset filesystems, which enforce their own containment). Design note:
  `docs/root-fs-routing.md`.

### Fixed

- **The 0.7.1 composition never mounted what it announced.** The
  `workspace-files` disable, the `fs-sandbox` disable, and both replacement
  rows were written inside a bare `insert:` list — but a patch layer is a
  flat list: an `insert` list is data to append, never nested patches. The
  loader therefore mounted the two disable rows as duplicate-id anonymous
  entries that *shadowed the real upstream rows* (`EntryGroup.update` keys
  rows by id, last occurrence wins): the running app had no root `ctx.fs`
  and no GUI file-tree service at all, while `fs-routing` and
  `workspace-files-wsl` - trapped inside nested `insert:` lists - never
  started. Opening a distro workspace failed accordingly. Both takeovers are
  now top-level entries: disable by id, then append the replacement with a
  bare insert. `test/composition.test.mjs` runs the plugin's actual patch
  file through the loader's actual `applyEntryPatches` over stand-in
  upstream rows, asserting every composed row is a real named entry, ids
  stay unique, the shipped rows are disabled under their own names, and
  both replacements mount - the shape cannot regress silently again.
- The terminal-activity live check marked its shell with a runtime
  `export`, which `/proc/<pid>/environ` never shows (it reflects the
  exec-time block only), so the probe could never count past one and the
  busy assertion failed deterministically. The marker now rides the spawn
  environment - what `wsl.exe` does when it imports `DSH_TERMINAL_ID`
  before `--exec`.

## [0.7.1] - 2026-10-04

One theme: the remaining root-plane 9P consumers move inside the distro -
the GUI file tree and previews, and the workspace-changes git snapshots -
plus the test-infrastructure maturity (a REAL-composition boot test and
the pure text-mechanics refusals under direct unit test) that the
promotion work was built on.

### Added

- **git snapshot commands run the distro's git.** `workspace-changes`
  snapshots a workspace by spawning the host git through
  `ctx.subprocess.spawn` — on a distro workspace that was Windows git
  scanning the full work tree across the 9p share, the most
  metadata-heavy operation there is. Spawns whose working directory names
  a distro and whose argv carries none of the absolute-output discovery
  flags are rewritten into `wsl.exe -d <distro> --cd <linux dir> --exec
  git …` (`lib/git-route.js`). The snapshot is safe to route because it
  already runs in a fully isolated git environment (`GIT_INDEX_FILE` /
  `GIT_OBJECT_DIRECTORY` / `GIT_ALTERNATE_OBJECT_DIRECTORIES` in the
  tool's private scratch — the repository's index, object store, work
  tree, and refs stay unchanged); the route translates those path-shaped
  env values into distro coordinates and forwards them through `WSLENV`.
  Verified against a live distro: the snapshot sequence completes with the
  user's index, object store, and refs untouched.
- **The GUI file tree and previews are served from inside the distro.**
  `workspace-files` - the root-plane consumer behind the GUI's file tree
  and previews - read UNC workspaces through the 9p share. The plugin
  replaces the composition row with a distro-routed variant
  (`lib/workspace-files-wsl.js`): listings, stats, line-paged reads and
  byte windows for a \\wsl.localhost\\<distro> workspace run through the
  resident agent, with the upstream refusals mirrored (not-found,
  outside-workspace, not-directory, not-regular-file, too-large,
  not-text) and `absolutePath` synthesized in the UNC display form so
  the GUI is unchanged. Windows-folder sessions keep the shipped
  host-backed service; the watch stream delegates unchanged.
  (`lib/workspace-files-route.js` holds the pure builders/parsers;
  `test/workspace-files-wsl.test.mjs` covers every wire shape and refusal
  over a fake agent runner.)
- **bootstrap installs and reports git.** The git snapshot routing needs
  git inside the distro; `bootstrap --install` includes it in every
  package manager's list and the report names it alongside ripgrep (the
  snapshot backend for workspace-changes).
- **A REAL-composition boot test.** The plugin's fs row is booted through
  the cordis Loader from a test-only yml composition and asserted against
  a live distro read (`test/fs.boot.test.mjs`), alongside direct unit
  tests for the pure text mechanics' refusal edges
  (`test/fsio-text.test.mjs`).

## [0.7.0] - 2026-10-04

One theme: the 9p share is out of the model's reach. Two changes land together
because they close the same measured gap — the file-search spawn was the one
model-facing I/O path that still crossed the share, in its slow direction
(~2 s per search where the distro's own rg answers in single-digit
milliseconds; `\\wsl.localhost` metadata round trips at ~17 ms per file), and
the share substrate was the configured way back onto that path.

### Added

- **The directory picker lists distro levels from inside the distro.** A level
  under `\\wsl.localhost\<distro>` is served by the resident agent's
  `ls -1ALp` in one round trip — a one-shot `wsl.exe --exec ls` when the
  resident is out, never the host's 9p walk, which paid one metadata round
  trip per entry plus one more per symlink, in the share's slow direction.
  `-L` folds the per-entry symlink stat the host walk used to pay; `-p`'s
  trailing `/` is what the row parser keys on, and a broken link drops out
  exactly as the old per-entry `stat` dropped it. `createDirectory` follows
  the same route (`mkdir` through the agent, one-shot otherwise). The parse
  is the pure `parseLsListing`/`lsListingArgv` pair in `lib/listing.js`
  (`test/listing.test.mjs`); the accepted limitation — a filename containing
  a newline would split into two rows — is documented in LIMITATIONS.md.
- **The file search runs the distro's own rg.** `WslSubprocessRuntime` now
  overrides `spawn` beside `spawnTerminal`: a spawn of the packaged ripgrep
  binary whose working directory names a distro (a `\\wsl.localhost\<distro>`
  UNC — the form every distro workspace search carries) is rewritten into
  `wsl.exe -d <distro> --cd <linux dir> --exec rg …` with every argument
  forwarded verbatim, so the tool reads the distro rg's output format and exit
  codes unchanged. The decision is the peer-free `lib/search-route.js`
  (mirroring `terminal-route.js`), and the rewrite delegates to the shipped
  spawn — the handle still wraps a real host process, so the consumer's output
  budget, spill machinery and teardown all work unchanged. One guard rides
  the rewrite: when the tool named no search path (its pattern rides
  `--regexp=`; a bare `--` is how it spells a path), the rewrite appends
  `-- .` — because `wsl.exe --exec` hands distro-side rg a relay fifo on
  stdin, and rg's readable-stdin heuristic then searches stdin instead of the
  directory. The packaged binary saw a non-readable NUL stdin under the old
  path, which is why the heuristic never fired there. A drive-path
  directory keeps the host binary, which is native there; a distro without rg
  surfaces rg's own "command not found" (exit 127) instead of a silent fall
  back to the share — `npm run bootstrap -- <distro> --install` installs it.
  There is no 9p path left to fall back to, by design. (`test/search-route.test.mjs`.)
- **The search rides the warm resident, not a one-shot spawn.** The rewrite's
  distro command is exec'd by the resident agent — one round trip (~10 ms)
  instead of a `wsl.exe` process startup (~400 ms) per search. The tool's
  handle surface is small (`done` plus `collected`), and `lib/search-exec.js`
  builds exactly that facade: the agent's out state is the lazy fallback cue,
  delegating to the one-shot `wsl.exe --exec` handle inside `done` — never an
  error, never the share. The tool's output budget rides the agent's
  per-stream capture cap; cancellation and `kill()` abort the agent exec and
  settle as the killed outcome the one-shot path reports.
  (`test/search-exec.test.mjs`.)
- **Idle distro terminals are reclaimed.** The controller reclaims an
  unattended terminal after 2 h of observed idleness, but its observation is
  host-side and a distro terminal can never answer it: the shipped
  shell-activity integration is gated to interactive `bash`/`zsh` launched
  directly on a POSIX host, every branch of `inspectActivity` settles on
  `unknown` for a `wsl.exe` terminal, and `unknown` never accumulates idle —
  so distro terminals had to be closed by hand. The terminal is now marked at
  launch (a per-terminal `DSH_TERMINAL_ID` through the existing `WSLENV`
  forwarding) and its `inspectActivity` counts the marked processes through
  the resident agent: exactly one (the shell at its prompt) is idle, more
  than one (a running command or a nested shell) is busy, and the agent
  being out answers `unknown` — reclamation pauses, because a probe that
  cannot answer must not authorize a close. A nested shell keeps the
  terminal busy by design, as does anything a shell's startup files spawn
  with the inherited marker. `terminalIdleReclaim: false` restores
  close-by-hand. (`lib/terminal-activity.js`, `test/terminal-activity.test.mjs`.)

### Breaking changes

- **`substrate: "share"` is refused at construction.** The Windows-side share
  backend was the file tools' opt-out onto the 9p share; the resident agent
  serves every distro read and write, and no file tool crosses the share any
  more. A profile still carrying the value fails to boot with the migration
  (`shareSubstrateRefusal`): delete the `substrate` line or set it to
  `"agent"`. The failure message for an agent that is out
  (`substrateFailure`) no longer offers the share as a way out and names the
  recovery path instead. The share-only plumbing (the symlink retry, the 9p
  publication hooks, and the `agent` and `resolveSymlinks` keys that gated
  them) is removed with this change — `lib/fs-publish.js` with it.

## [0.6.0] - 2026-10-04

One theme: the P2 backlog from the 2026-10-03 review, closed with the same
evidence bar as its P0/P1 — every fix carries a check that fails without it,
and the real-distro probes run green over the changed paths — plus the
import-time regression that backlog carried, caught at the first
sync-and-restart: `watchMaxDepth` was written `z.number().int()`, a member the
pinned schemastery does not publish, which took `wsl-shell` and `wsl-fs` down
in every distro workspace session. The key now uses `z.natural()`, and
`test/syntax.mjs` reads the chained half of the schemastery surface so the
next such member dies in CI instead of in the app.

### Fixed

- **The in-distro watcher no longer fails silently (review M10).** Four defects
  in `lib/watcher.js`, fixed together because they share one loop:
  the stamp file is removed on every way out (EXIT trap; TERM/INT/HUP routed
  through a plain exit so the trap runs); a target that vanishes mid-watch now
  ends the loop with a report through the error channel instead of arming
  forever (`E` protocol line, unit- and probe-tested); the scan's depth is
  boundable through the new `wsl-fs.watchMaxDepth` key (`0`, the default,
  keeps the whole-tree walk); and the loop's stderr is drained continuously
  with its tail kept for error context, so a chatty `sh` can no longer stall
  the watch at the 64 KiB pipe limit.
- **`watchMaxDepth` no longer takes both preset rows down at import (a
  regression the M10 entry above introduced, caught after the first
  sync-and-restart).** The key was written `z.number().int().min(0)`, but the
  pinned schemastery publishes no `int` on any schema instance, and a Config
  schema is a class field — so `lib/index.js` threw
  `TypeError: z.number(...).int is not a function` while it was still being
  imported, the loader left `wsl-shell` and `wsl-fs` fiber-less, and the preset
  audit reported exactly those two rows as `never started`: every session in a
  distro workspace, new or historical, failed at the first message. The key is
  now `z.natural().default(0)` — the pinned spelling of "integer >= 0", the
  idiom `picker` and `auto-preset` already use — and `test/syntax.mjs` now
  reads the chained half of the schemastery surface (a balanced walk that
  survives nested call arguments, string literals and template
  interpolations), so a member the peer does not publish fails the suite
  instead of waiting for the Desktop app. Reproduced and verified in a
  peer-stub harness: the `lib/index.js` import went from the `TypeError` to
  clean with the fix, and the new check fails on the old line.
- **A wedged WSL service can no longer hang a tool call forever (review M11).**
  Every `wsl.exe` resolution call in `lib/wsl.js` now runs under a deadline
  (`DEFAULT_WSL_DEADLINE_MS`, 60 s — generous on purpose for cold boots, `0`
  waits forever), and the deadline kill is named for what it is in the error,
  with the `wsl.exe --shutdown` remedy. Separately, the agent execution path's
  `confine()` now receives the request's abort signal, the same one the
  one-shot path always passed.
- **A timed-out command can no longer leave descendants running (review M12).**
  EXEC requests run as their own session and process group (`setsid`, detected
  at startup with a documented fallback), and the in-distro timeout and KILL
  frames signal the whole group — TERM, then KILL after the grace, descendants
  included. Proven by a new real-script check: a command that backgrounds a
  marked shell and outlives its budget leaves zero survivors.
- **Documentation drift cluster (review M9).** ARCHITECTURE.md's service table
  claimed the share substrate was the default (it is `agent`), pointed at
  `lib/sandbox.js` for `bwrapProfileArgs` (built in `lib/bwrap.js`), and kept
  the long-gone `watch()` refusal in the error-code table; the `substrate`
  schema docstring claimed watches run through the substrate (both substrates
  ride the same `lib/watcher.js` poll loop); PARITY.md now records the rg
  interception as designed-but-never-implemented instead of leaving it
  implied; and the probe checklists (both READMEs, CONTRIBUTING, RELEASING,
  the PR template, CI's comment) list the agent, watch, substrate and exec
  probes that had shipped without being listed anywhere.

### Changed

- **Test structure (review M15).** The sandbox checks run everywhere now:
  the probe-and-confine logic moved to the peer-free `lib/sandbox-core.js`
  (one implementation, still shipped), `lib/sandbox.js` binds it to the peer's
  `SandboxUnavailableError`, and the tests inject a stand-in with the same
  `code` — CI no longer skips them. `FS_SANDBOX_DENIED`'s write-only
  classification carries three unit checks (write denial classified, the same
  signature ignored off the write path, ordinary permission failures keep
  theirs). The probes stopped carrying inline bwrap profiles: `exec.sh` and
  `sandbox.sh` derive their profiles from `lib/bwrap.js` itself, so a profile
  change fails the probe instead of hiding behind a copy. `lib/wsl.js`'s
  spawning half — previously probe-only — gained `test/wsl.test.mjs`.
  `test/probe/agent.sh` is wired as `npm run probe:agent` like its siblings.

## [0.5.0] - 2026-10-04

One theme: telling the truth, in the reader's language. The Plugins page now
renders localized titles and descriptions for every row this bundle owns, the
README runs shallow to deep and carries an Architecture section in both
languages, the tab-title limitation is documented with its upstream proposal,
and the statements `hostSessions` had already falsified are gone.

### Added

- **The plugin page can speak the bundle's language.** The bundle and each of
  its four inserted rows (`subprocess`, `picker`, `shell-env`, `auto-preset`)
  now export localized display metadata — `locale/<lang>.json` with a
  `meta.title` / `meta.description` pair, exposed through `exports` per row —
  which is what the Plugins page reads before falling back to a package.json
  `description`. A Chinese UI now renders Chinese titles and descriptions for
  every row this package owns; previously the rows fell back to raw module
  specifiers (no description at all), and the two official rows it inserts
  keep their upstream English text, which only upstream locale files can fix.
- **docs/UPSTREAM-TERMINAL-TITLE.md — the upstream proposal behind a documented
  limitation, posted as
  [deepseek-ai/deepseek-harness#8769](https://github.com/deepseek-ai/deepseek-harness/discussions/8769).** `subprocess-wsl.hostSessions` routes a Windows-folder session's
  terminal to `powershell.exe`, but the tab still reads `WSL`: the controller
  titles a tab from the composition's single shell profile before the provider
  is consulted, the terminal spawn spec carries no display name, and a plugin
  cannot bridge the gap (a patch layer asserts rather than renames a row's
  module, and disabling the `terminal-controller` row fails web boot — its id
  is what the client's `webTerminals` mount waits behind). The doc records the
  gap, the three closed escape hatches with the web-boot failure that closed
  the second one live, and the smallest upstream change that would close it.
  LIMITATIONS.md gains the matching limitation paragraph with the workarounds
  that do work: double-click rename, and a user-layer `shellCandidates` entry
  whose manual selection is titled after itself.
- **The README carries an Architecture section** (both languages): the two
  mount heights — composition-level `subprocess-wsl` and the preset realm's
  `wsl-shell` / `wsl-fs` — with the per-session terminal routing and the
  command and file execution paths in one diagram and two paragraphs.
  [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) remains the full reference.

### Fixed

- Stale statements that `hostSessions` had already falsified were corrected in
  place: `cordis.patch.yml`'s consequence note and ARCHITECTURE.md's "the
  terminal follows the app configuration" paragraph still described the
  pre-routing behaviour.

## [0.4.0] - 2026-10-03

One theme: the enterprise review's remediation cycle completes. The
security-decision layer gains its own peer-free module and unit tests, the
coverage gate measures every unit file again, the fallback invariant is probed
for real, and the file tools pick up the audit's fixes — a killed write no
longer strands state, large reads stream instead of staging, `/tmp` writes
land where readers read, cross-distro workdirs are refused, the resident's
Windows environment is pinned, and `maskWindowsDrive` offers the interop
mitigation.

### Added

- **The filesystem provider's policy decisions are a peer-free module with
  their own unit tests.** The security-decision layer — which paths are
  refused for naming another distro, which mode denies a mutation outright,
  which write guards refuse which intents, how a substrate failure maps onto
  the surfaced refusal, and whether a mutation routes to the confined
  resident — used to live inline in `lib/index.js`, a file no unit test can
  import. It is now `lib/fs-decisions.js` (pure in, refusal descriptor out,
  byte-identical messages), with `test/fs-decisions.test.mjs` covering every
  branch, and `lib/index.js` delegating at one `FsError` choke point.

### Fixed

- **The fallback invariant is now probed, not just promised.** PARITY.md's
  hard rule — "`agent: false` must behave like the pre-agent release" — cited
  a probe leg that did not exist, and spelled the key as `wsl.agent: 'off'`
  when it is a boolean. `test/probe/agent.sh` now runs the same operations
  through the resident AND through the one-shot `wsl.exe` path and compares
  outcomes: exit code and stdout bytes (including `$`-metacharacters), stderr
  and working directory, and NUL/CRLF binary safety. All three legs pass
  against a real distro; the doc now names the key correctly and describes
  what the probe actually compares.

- **The coverage gate measures every unit file again.** `test:coverage` listed
  six of the sixteen test files — the thresholds (85/85/70) were met by the
  narrowed set while the full suite sat at 82.45% branches, so branch
  regressions anywhere outside the six were invisible to the gate that claimed
  to guard them. The gate now runs the whole unit suite (95.83% lines / 85.95%
  branches / 91.01% functions), which got there the honest way: new tests for
  the seams the audit found dark — the deny-dialect classification,
  aborted-signal mapping, the transport env pin, handshake mismatch, protocol
  garbage, cwd rejections, pre-aborted signals, idle retirement, mid-flight
  over-cap buffers, failed rebuilds, watcher teardown and error paths, the
  cross-distro workdir predicate, staging sweeps, setuid publication, and the
  real-`/tmp` consistency the file tools now have.

- **Reading a large file no longer copies its remainder to a temp file for
  every window.** `fs_read` staged `tail -c +offset` to disk before `head`
  took the requested bytes — so a full read of a 1 GB file performed ~1000
  window round trips AND ~500 GB of aggregate temp-file writes inside the
  distro, and a window that took over 30 seconds died as an opaque
  "distro I/O failure". The remainder now streams through a `tail | head`
  pipe (the request's own bound is the only staging), read failures still
  classify through the same stderr dialect, and windowed reads are verified
  byte-exact including the final partial window.
- **A request the transport cannot deliver now fails its caller instead of
  stranding it.** `writeLines` used to drop a frame silently when the
  `wsl.exe` process was gone (a thin race between exit handling and the next
  request), leaving a pending entry nothing would ever answer — the caller
  waited forever when it had no timeout, and the watchdog had no process
  left to kill. An undeliverable frame now rejects with
  `AgentUnavailableError` ("the agent exited before the request could be
  sent; it never ran"), the rebuild relay fails undeliverable re-sends the
  same way, and `close()` no longer writes `SHUTDOWN` into an ended stdin
  (whose async write-after-end error could crash the process during its own
  shutdown).

- **A confined write to `/tmp` now lands in the distro's real `/tmp`, where
  every reader reads.** The fence grants `/tmp` as a writable root, but the
  confined resident's profile mounted an ephemeral tmpfs over it — so the
  write reported success into a private tmpfs, the read tools (unconfined)
  could not see it, the post-write stat produced a `missing:` version that
  made the next edit fail with `FS_STALE_VERSION`, and the file evaporated
  when the resident retired. The file-writes resident's profile now binds the
  real `/tmp` read-write (`realTmp`, on by default for the confined factory):
  the write lands where the fence said it would, reads and edits agree, and
  user terminals see the file. Commands keep their ephemeral per-run tmpfs —
  the fresh-temp-area property (and its anti-poisoning guarantee) is
  unchanged, so a command still cannot see files the write tools placed in
  `/tmp` — the documented command-vs-tools split, now safe in both
  directions. Verified live: confined write → plain read returns the content;
  a confined `cat` still reports it absent, as documented.

- **A killed write no longer leaves its staging directory in your files.** A
  `KILL`/`SIGTERM` mid-write could not be trapped, so the private 0700
  staging dir (`.<name>.<pid>.<rand>.tmpdir`) sat in the target's own
  directory forever — and listings showed the debris to the model. The EXIT
  trap now removes the in-flight staging along with the agent's temp dir, and
  each write sweeps the target directory's leftovers whose creating agent's
  PID (it rides the name) is no longer running — a live agent's staging is
  left alone, PID reuse included.
- **A write to a typo'd path refuses instead of materializing the chain.**
  The staging `mkdir -p` silently created every missing parent directory and
  reported success, where the peer's Node-fs publication fails `ENOENT` —
  masking model errors as wins. Parents are no longer created: the refusal is
  `FS_NOT_FOUND`, an existing directory stays fine, and a concurrent creator
  of the directory still wins.
- **Setuid, setgid and sticky bits survive an overwrite or edit.** The mode
  was masked to `0o777` at the stat parse and again at the write, so a
  `4755` binary became `755` and a `1777` directory file lost its sticky bit
  — while LIMITATIONS claimed the bits were kept. The full mode now rides
  stat and write end-to-end (`0o7777`), matching the share substrate's
  `chmod --reference` behaviour.

- **A shell command whose workdir names another WSL distro is refused, where
  it used to run in the pinned distro against whatever tree shares the path.**
  `toLinuxPath` strips a `\\wsl.localhost\<name>\…` UNC's distro name, and the
  shell executor never compared it — so a `debian` workspace's commands ran
  inside the pinned `ubuntu`, silently, while the fs side refused the same
  workspace with `FS_OUTSIDE_DISTRO` ("open a session in that distro" — which
  the user had done). The shell now refuses with the fs side's wording, and
  the shell-env facts stay silent for a foreign-distro session instead of
  presenting another distro's home and shell as this session's.

- **The resident agent no longer inherits the Windows environment's WSLENV
  forwarding.** Spawned bare, `wsl.exe` carried this process's whole
  environment with it, and whatever the user's `WSLENV` names — dev machines
  routinely route secrets (`GITHUB_TOKEN/u` is the documented example) — was
  forwarded into the distro, where every model command inherited it. The
  transport's Windows env is now pinned: the essentials `wsl.exe` itself
  needs, the managed `DSH_*` facts, `WSL_UTF8=1`, and a `WSLENV` that names
  only the managed entries with their original flags. Verified live: a secret
  injected on the Windows side with a forwarding flag appears zero times in
  the distro environment. `forwardEnv` remains one-shot-only today — the
  resident path never forwarded it, and the pin keeps that posture instead of
  widening it silently.

### Added

- **`maskWindowsDrive` on `wsl-shell` and `wsl-fs`** — the mitigation knob for
  the interop hole the sandbox has always documented. The confined profile
  mounts an empty tmpfs over `/mnt`, so the Windows drive's files cannot be
  read or exfiltrated by a "sandboxed" command and its executables cannot be
  launched through interop (the path by which such a command reaches your full
  Windows token). Honest limits, stated wherever the key is: binfmt interop
  dispatches on file content, so a command that can write the workspace can
  still write an executable there and run it — enforcement stays `partial`,
  the result's sandbox fact now carries `windowsDrive: "masked" | "visible"`
  so the model can see which posture it runs under, and the only complete
  closure is distro-level (`[interop] enabled=false` in `wsl.conf`). Default
  `false`: the drive stays visible unless you ask for the mask.

## [0.3.0] - 2026-10-03

One theme: the file tools move into the distro. The `substrate: "agent"` I/O
substrate and its kernel-enforced confined writes land together with the
enterprise review that hardened them — the watchdog that killed the shared
agent for a queue it never chose to join, the output captures nothing bounded,
a root listing that sheared the first character off every child's name, and an
overwrite guard that stopped at the host.

### Fixed

- **One file carries one version string, whichever op answered.** `stat` and
  `list` built their versions from different producers: the stat op used the
  distro's `stat` directives (uutils `stat` rounds timestamps to microseconds)
  while the list walk used `find -printf` (nanosecond-exact), so the same file
  yielded two different version strings and a list-derived guard failed
  against its own stat. `fs_stat` now reads through the same `find -printf`
  the list walk uses — one producer, one string — and `find -L`'s habit of
  reporting a dangling link as the link itself is refused the way the `stat`
  it replaced was, so a dangling link still stats to null like the peer's.

- **An overwrite or edit now re-verifies its version distro-side, one syscall
  before the rename.** The module header claimed the mutation guard "survives
  to the write", but the no-replace link guarded only `createIfAbsent`: an
  overwrite or edit checked the version host-side and then published with an
  unconditional `mv -f`, so a concurrent writer (an editor save, `git stash`,
  another session) that landed between the model's stat and the publish was
  silently clobbered with no `FS_STALE_VERSION`. The `write` op now carries
  the version the write was based on (a `replaceIfVersion` guard's version,
  or the stat an edit was read against), and the agent re-verifies it with a
  fresh stat from the SAME producer `fs_stat` uses — refusing with
  `FS_STALE_VERSION` ("file changed since it was read", or "file no longer
  exists") while the concurrent writer's content stays untouched and no
  staging debris is left behind. The window narrows from a host round trip to
  kernel-adjacent — the honest wording, here and in the module headers,
  LIMITATIONS.md and ARCHITECTURE.md, is that only the create case is closed
  outright.

- **The agent command path now enforces the output budget it always
  advertised.** `maxOutputBytes` rode the config schema but nothing else: the
  agent captured a command's whole stdout and stderr and base64ed both into
  one RES line — multi-gigabyte output meant multi-gigabyte dash command
  substitutions in the distro and a multi-gigabyte host line, with the result
  claiming `truncated: false` all the way. The EXEC frame now carries the
  caller's per-stream budget (`wsl-shell`'s `maxOutputBytes`, wired from the
  agent execution path); the agent cuts each stream at it — only the first
  bytes are encoded, so distro AND host memory are bounded — and the RES line
  reports which streams were cut, which the handle surfaces as honest
  per-stream `truncated` flags (a guarded-create synthesis and frames without
  a budget still read `false`). The host also defends itself against a broken
  or hostile agent: the unbounded readline accumulator is replaced with a
  bounded line splitter that kills the transport when one stdout line exceeds
  the protocol cap instead of buffering it whole.

- **A short-budget request queued behind a long one no longer kills the shared
  agent — and an in-flight command is never silently re-run.** Two defects
  shared one root: the host armed each request's watchdog at SUBMISSION and
  let it kill the one `wsl.exe` carrying every pending request, and the
  rebuild relay then replayed all carried frames verbatim. In the default
  configuration the 10 s `DSH_WSL_PORTS` poller (8 s budget, shared agent) did
  exactly this against any command longer than ~21 s: the poll's watchdog
  killed the transport, the command died mid-flight, and the rebuild
  **re-executed it from scratch** — both callers seeing success (measured: a
  killed `sleep 40` ran twice). Three changes close it: the agent answers
  `ACK|<id>` when it dequeues a request and the host arms the watchdog there,
  so queue time never spends a budget (wire protocol v3 — sync the runtime
  copy and restart the app, an old agent fails the handshake loudly instead of
  misbehaving quietly); the rebuild relays only provably read-only FS frames
  (`stat`/`lstat`/`list`/`realpath`/`read`), failing an in-flight EXEC or
  `write` with "its state is unknown — inspect the distro before retrying"
  instead of re-running it; and an abort now addresses the request's CURRENT
  id, so a relayed request's KILL (and map cleanup) can no longer miss. The
  watchdog-vs-queue experiment now ends with the long command executed exactly
  once and the transport alive.
- **A root listing kept every child's name whole.** `listChildren` sliced each
  `find` record at `parent.length + 1`, which against the bare `/` parent
  sheared the first character off every name (`/etc` → `tc`), and a write to a
  listed child then created `/tc`. The exact prefix is stripped instead, and
  the child join owes its own slash, so `listDir` on
  `\\wsl.localhost\<distro>\` names `/etc`, `/home`, `/usr` correctly.

### Added

- **`substrate: "agent"` — the filesystem's in-distro I/O substrate.** `wsl-fs`
  gains a `substrate` key, default `agent`: the file tools are served through
  the resident in-distro agent instead of the 9p share — identities are
  distro-side `realpath`s, symlinks resolve where they live (no retry
  machinery, `/etc/os-release` just works), mode bits are native, and a
  mutation guard survives to the write's no-replace publication — the
  check-then-write window the share documents closes, exactly as on a Linux
  host. `substrate: "share"` is the opt-out that keeps the previous behaviour
  byte for byte. Both substrates fence writes with the same host-side policy
  check, so this changes fidelity and posture, not enforcement. Known
  differences are in LIMITATIONS.md (notably: new files publish at 0600, the
  peer's own POSIX semantics, where the share took the umask 0644), and an
  agent outage fails with `FS_IO_ERROR` naming the substrate rather than
  degrading to share semantics. Layers: FS operation frames on the agent wire
  protocol (v3, `agent/wsl-agent.sh`), fsio-over-agent mechanics
  (`lib/fsio-agent.js`), provider-shaped orchestration (`lib/fs-substrate.js`),
  and the provider branch (`lib/index.js`). The pure text mechanics are
  replicated from upstream pending the fsio export proposed in
  docs/UPSTREAM-FSIO-EXPORT.md. Probed live: `npm run probe:substrate`.
- **Stage two: kernel-enforced confined writes.** On the agent substrate, a
  mutation under a confined policy rides its own long-lived resident — one
  agent per (distro, mode, workspace), spawned inside the bwrap profile that
  binds exactly what the mode grants (`lib/agent-confined.js`, `argvPrefix` on
  the agent wire). The kernel now refuses what the host-side check would have,
  so a check bug cannot become a write outside the workspace; a mount-table
  refusal surfaces as `FS_SANDBOX_DENIED`, the command path's dialect, and a
  distro without usable bwrap refuses confined writes with the bootstrap
  command instead of downgrading. Escalated (`danger-full-access`) writes ride
  the plain resident, and a policy change simply addresses a different key —
  the previous resident retires through its idle timer. Probed live: the
  confined write inside the workspace lands, and the one outside it is refused
  by the kernel (`probe:substrate`).

### Fixed

- **Every mutation on the agent substrate failed: the confined resident's command
  had no program** — `confinedAgent()` built the resident's `argvPrefix` from the
  raw profile arguments, so the transport handed `wsl.exe` a command beginning at
  `--ro-bind` instead of `bwrap --ro-bind`. The resident exited 1 during its
  handshake, and every write, edit and guarded create on `substrate: "agent"`
  failed with `FS_IO_ERROR: the distro file substrate is unavailable: agent exited
  during handshake (code=1 signal=none)` while reads kept working. Both confinement
  sites now assemble the command through the import-free `lib/bwrap.js`, which is
  what `test/agent.test.mjs` asserts; the same bug stayed invisible because
  `test/probe/substrate.sh` inlined a *third*, correct copy of those arguments —
  it now imports the production builder, so the probe fails with the provider.
- **`WslFileSystem` could not build its agent substrate at all: a constructor
  field shadowed the method of the same name** — the constructor's
  `this.agentSubstrate = undefined` (the cache) overwrote the prototype's
  `async agentSubstrate()` (the accessor), so the first file operation that needed
  the agent threw `this.agentSubstrate is not a function`, which is how a GUI
  session failed its turn in the Desktop app. The cache is now
  `this.agentSubstrateInstance`, named after the sibling `this.agentInstance`, and
  `lib/index.js`'s instance fields no longer collide with any class member.
- **A schemastery member the pinned peer does not publish took the `wsl` preset
  down in the Desktop app** — `WslFileSystem.Config` declared
  `substrate: z.enum(["share", "agent"])`, and `@deepseek-ai/schemastery` 3.18.4
  (what every `@deepseek-ai/dsh-*` peer pins as `~3.18.4`) publishes no `enum`. A
  Config schema is a class field, so the call ran while `lib/index.js` was still
  being imported: the loader logs the `TypeError` and leaves that row with no
  fiber, which the preset audit renders as `never started` — naming neither the
  member nor the file, and only for `wsl-shell` and `wsl-fs`, the two rows that
  load `lib/index.js`. The preset therefore failed to activate, so the app
  reported `2 row(s) did not activate` for those two ids. Now
  `z.union(["share", "agent"])`: same `agent` default, and a bad value still
  fails with `expected "share" | "agent" but got "bogus"`. Measured against the
  app's own runtime, both entries import; `test/syntax.mjs` now checks every
  `z.<member>` in `lib/` against the pinned peer's surface, which fails on
  `z.enum` and passes on `z.union`.

## [0.2.0] - 2026-10-03

One theme: the Remote-WSL parity plan (`docs/PARITY.md`) lands, Phases 0–7 —
a resident in-distro agent plus the shell-execution, watch, publication,
ports, terminal-routing and bootstrap work that migrates the seams onto it.
The release closes with the two agent-path breaks that took down every GUI
shell call, both surfacing only through the GUI's wire protocol.

### Fixed

- **`truncated` missing from the agent path's output streams** — the bash tool's
  canonical result copies the field unconditionally (`canonicalBashResult`), so an
  `undefined` failed the wire's lossless-JSON snapshot and EVERY shell tool call
  returned "tool bash returned invalid output: value is not lossless JSON". The
  agent path now always reports `truncated: false` (it never truncates; there are
  no spill files). Regression assertion in `test/agent-exec.test.mjs`.
- **The agent execution path failed every shell call whose request carried an
  absolute UNC workdir** — which is every call a GUI session makes, so the
  harness's own agent session lost its bash tool until the fix. The one-shot
  path converts the spec's workdir inside `argv()` (`toLinuxPath`); the agent
  path carried the workdir as a raw frame field, so the raw UNC reached the
  in-distro `chdir`, the synthesized relay text fired `throwIfWorkdirMissing`,
  and the call died with "could not enter the working directory". The conversion
  now happens at the call site (regression test in `test/shell.test.mjs`).

### Added

- **Phase 5: per-session terminal routing.** `spawnTerminal` now routes on the
  request's directory coordinates (`lib/terminal-route.js`, `subprocess-wsl.hostSessions`,
  default on): a WSL-folder session gets the distro shell, a Windows-folder session gets
  a host `powershell.exe` in its own directory — no more distro terminal at
  `/mnt/<drive>/…` for host sessions. The shell menu stays the single configured profile,
  and every non-`wsl.exe` consumer is untouched. Still limited (LIMITATIONS.md): the
  shell menu is one entry, and directory-less launches land in the distro.
- **Phase 7: developer-loop recipes.** Both READMEs gain a Recipes section: Git
  credential sharing through the Windows Credential Manager, `/mnt/c` 9p
  performance guidance, and the `WSLENV` passthrough policy (prefix-admitted
  `DSH_*`, `/p` translation, `PATH` deliberately excluded).
- **Phase 6: listening-port visibility.** `DSH_WSL_PORTS` joins the managed
  `DSH_*` facts: the ports with a listener inside the distro, comma-separated,
  refreshed every `portsRefreshMs` (default 10s) through the resident agent by
  reading `/proc/net/tcp{,6}` directly — no `ss`, nothing to install. The
  registry's resolve is synchronous by contract, so the snapshot is served
  stale-but-recent; a dev server started moments ago appears on the next
  refresh. Scoped as before: only sessions whose workspace is inside a distro
  see it. Probed live: a real HTTP server appears in the next snapshot.
- **Phase 4: bootstrap.** `npm run bootstrap -- [distro] [--install]` checks the
  distro for bubblewrap (required) plus ripgrep and inotifywait (the optional
  backends later phases prefer), prints the exact copy-paste install command for
  the distro's package family (apt/dnf/pacman/zypper), and with `--install` runs
  it as the distro's root through `wsl.exe -u root` — no sudo prompt inside the
  distro, nothing touches the Windows side. The `SANDBOX_UNAVAILABLE` message now
  names the same command instead of a bare `sudo apt install`. Probed live:
  detect mode on a distro that already has bubblewrap.
- **Phase 3: shell execution through the agent.** `WslShellExecutor` now runs commands
  over the resident agent when it is up (`wsl-shell.agent`, default on): one long-lived
  in-distro process instead of a `wsl.exe` per command, with the timeout enforced
  INSIDE the distro (TERM, then KILL after the grace) instead of against the Windows
  process tree. The confinement argv, the execution-handle shape, the result
  decoration (runner failures, denials, `enforcement: partial`) and the workdir
  failure are all identical to the one-shot path — an out-of-service agent falls back
  to it per call, permanently after the agent's rebuild budget. Probed end-to-end:
  `npm run probe:exec` (confined completion, verbatim shell parsing, in-distro
  timeout, relay-shaped cwd failure, kill). Documented deviation: the agent path has
  no live output streaming — reads after settlement carry the whole stream, and no
  spill files (the protocol line already holds it in memory).
- **Phase 2 (second half, first slice): in-distro publication through the agent.**
  `WslFileSystem` now carries an optional resident agent (`wsl-fs.agent`, default on):
  when available, publication — the replaced file's mode copied onto the staged temp,
  then the atomic rename — is ONE `exec` inside the distro (`lib/fs-publish.js`)
  instead of a `wsl.exe` chmod plus a 9p rename. Any agent failure falls back to the
  legacy two-step path for that call; the flag changes round trips, never what is
  published. Probed: the publication script's mode preservation and creation
  behaviour run in `test/probe/agent.sh` (now 10 checks).
- **Phase 2 (first half): real `watch()`.** `WslFileSystem.watch` now observes from
  inside the distro — a long-lived `wsl.exe` `find -newer` poll loop (`lib/watcher.js`)
  firing the seam's coarse invalidation callback — instead of refusing with
  `FS_IO_ERROR`. Activates on a READY barrier from the loop (a write racing the first
  tick is never invisible), sees creations and deletions (both bump the parent's
  mtime), and cleans up on close. Documented blind spot: files created with an
  mtime older than the stamp (`cp -p`, `tar -x`). Probed end-to-end:
  `npm run probe:watch`. The native-ext4 migration of the remaining fs operations
  stays with Phase 3 of the plan.
- **Phase 1 of the Remote-WSL parity plan (`docs/PARITY.md`): the resident in-distro
  agent.** `agent/wsl-agent.sh` is a dependency-free POSIX shell peer spawned once per
  distro; `lib/agent.js` owns the lifecycle (handshake, lazy start, idle shutdown, one
  rebuild, permanent fallback to the shipped one-shot `wsl.exe` path) and
  `lib/agent-protocol.js` the line protocol (base64 payloads, NUL-safe argv). Not wired
  into the seams yet — the executor and filesystem migrations are the next phases.
  Probed end-to-end against a real distro: `test/probe/agent.sh` (8 checks, including
  binary-safe payloads, an in-distro timeout kill, and a 2 MB single-line response).
  Unit tests cover the codecs and the lifecycle state machine with a fake transport.
- `docs/PARITY.md`: the plan to reach VS Code Remote-WSL-grade experience — a resident
  in-distro agent as the core, with the `fs` and `shell` seams migrated onto it and the
  current 9p/one-shot paths kept as the documented fallback — plus the Phase-0 contract
  audit that shaped it (watch is a coarse invalidation callback; search spawns the
  packaged ripgrep through `ctx.subprocess`, so the interception point is the
  `subprocess-wsl` subclass).

### Changed

- The package description is rewritten in Chinese to state what the plugin does first —
  it makes a WSL distro the session's execution environment — then covers the execution,
  UI, and sandbox aspects in one clause each.
- Chinese text now says “WSL 子系统” instead of “WSL 发行版”, the phrasing Chinese readers
  more commonly use for a WSL distro (`docs/README.zh.md` and the two archived Chinese
  documents; 99 occurrences).

## [0.1.10] - 2026-10-02

Metadata and one documentation addition. No behaviour change.

### Changed

- The package description now covers all four capabilities — commands, the file tools,
  the folder picker, the GUI terminal — and the confinement, instead of naming only two
  of them. It is the line npm shows under the package name in search results.

### Documentation

- The error table in `docs/ARCHITECTURE.md` states exactly what the model sees on a
  filesystem denial: the denial marker and the escalation hint, line for line. It also
  records why that makes `FS_OUTSIDE_DISTRO` worth its own code — a code the tool layer
  does not decorate with those lines.


## [0.1.9] - 2026-10-02

The last test gap from the closure review: the documented opt-out. No runtime change.

### Added

- `npm run probe:sandbox-off` turns the sandbox off on **both** providers and asserts
  what the documentation promises: `sandboxMode` disappears on each of them, a command
  outside any workspace root runs, the shell result claims no sandbox, and a filesystem
  write outside the workspace root is not fenced (`operation=create`). Without it the
  opt-out and a backend that is merely broken would look alike from the outside — which
  is what `probe:missing-wsl` covers. 5 checks.


## [0.1.8] - 2026-10-02

A probe assertion for the one item the closure review had to record as unverifiable.
No runtime change.

### Added

- `npm run probe:sandbox-shell` asserts that a command past its deadline is reported as
  timed out **and leaves no process behind in the distro** (15 checks, up from 13). The
  escalated path is used on purpose: a confined command also dies with its `bwrap`
  parent, so only the unconfined path shows whether the subprocess service's kill
  actually reaches the distro. It does — measured through `ctx.shell` here, and
  directly by killing a `wsl.exe` relay and watching the distro-side `sleep` disappear
  with it (1 process before, 0 after).

### Documentation

- The review's "unverified: orphaned processes after a timeout" item is closed. The
  earlier attempt could not see the process at all, and said so: the agent's own shell
  ran in a separate PID namespace, where `ps` cannot see the distro's processes.


## [0.1.7] - 2026-10-02

One correctness fix and the error-code reference the closure review asked for.

### Fixed

- A command whose working directory could not be entered was reported as a success.
  `wsl.exe --cd <missing>` does not fail: it writes a relay error to stderr, runs the
  command in `/`, and exits 0 — measured directly, and visible in the shell probe's own
  transcript. A build or a write could therefore act on the wrong tree while every
  signal said it worked. `WslShellExecutor` now matches that relay line and fails with
  the directory and the fallback. Both markers are required (the relay prefix and
  `CreateProcessCommon`), so a command printing its own `chdir(...)` message cannot be
  mistaken for it; the matcher also finds the line when it arrives UTF-16 encoded.
  `npm run probe:sandbox-shell` asserts the behaviour end to end, and
  `test/shell.test.mjs` covers the matcher, including a false-positive case.
- The shell probe's own setup ran into this on the first run: it created the workspace
  root while that not-yet-existing root was its workdir, which had "worked" only because
  `mkdir -p` takes an absolute path. The setup now runs from the distro home, and the
  new assertion pins the failure it used to hide.

### Documentation

- `docs/ARCHITECTURE.md` gains an **Error codes** table: what raises each `FS_*` code
  and `SANDBOX_UNAVAILABLE`, what each one means, and what clears it — including that
  `FS_OUTSIDE_DISTRO` cannot be lifted by a wider permission. It also documents the two
  failures that come from `wsl.exe` itself: a missing, stopped or unregistered distro (a
  `WSL_E_*` code on stdout, UTF-16 on some builds, with an empty stderr) and an
  unenterable working directory. Both READMEs' troubleshooting tables now point at it.
- `docs/LIMITATIONS.md` separates the two workdir cases a deleted directory can produce:
  the bind that bubblewrap refuses, and the directory that cannot be entered.


## [0.1.6] - 2026-10-02

Three probes that close coverage gaps a closure review named, the documentation of a
`/tmp` asymmetry, and one clearer error message. No behaviour changed otherwise.

### Added

- `npm run probe:picker` drives the directory picker in a throwaway boot: the root
  level's crumbs, the Windows home, every installed distro, the documented
  `directory-unreadable` refusal for a relative path and for a directory that does not
  exist, and `maxEntries` with its `truncated` flag. Nothing ran `lib/picker.js` before
  this — the unit tests import only `lib/listing.js`.
- `npm run probe:missing-wsl` boots a profile whose `wslPath` cannot start and pins how
  that is reported: the executable is named, `wslPath` is suggested, the failure is not
  dressed up as a sandbox refusal, and no sandbox facts are claimed for a command that
  never ran. The other fail-closed state — `wsl.exe` works but the distro has no
  `bubblewrap` — is asserted in `test/sandbox.test.mjs`, which drives
  `WslSandbox.confine` against a failing probe, because driving that end to end needs a
  distro without `bubblewrap`.
- `npm run probe:mode` runs `test/probe/mode-probe.mjs`, which measures which POSIX-mode
  facts survive the share. The file was cited by `docs/LIMITATIONS.md` and wired into
  no script at all.
- `test/preset-choice.test.mjs` covers the session-preset decision, now that the rule
  is the pure `lib/preset-choice.js`. The frame timing that applies the decision still
  needs the harness, and the test says so.

### Changed

- `runCapture` names the cause when the executable itself cannot start: the message now
  points at `wslPath` and at WSL being installed, the same way it already did for a
  token denied by the Windows sandbox. `npm run probe:missing-wsl` asserts it.

### Documentation

- `docs/LIMITATIONS.md` states the `/tmp` split: a confined command's `/tmp` is a fresh
  tmpfs while the file tools' fence grants the distro's *real* `/tmp`, so both sides can
  write but neither sees the other's files. Hand a file between them through the session
  workspace. `docs/ARCHITECTURE.md` describes the same distinction where it explains the
  fence, including why the Windows temp directory is deliberately not granted to a
  distro session.


## [0.1.5] - 2026-10-02

Three defects from a design-closure review. Two are cases where a documented remedy
could not work, and one where the cause of a failure was invisible.

### Fixed

- A failed sandbox probe was remembered for the process lifetime, so installing
  `bubblewrap` after the app had started changed nothing until a restart — while the
  error told the user to install exactly that. Only a success is cached now; a failure
  is re-probed on the next command, and concurrent first commands share one probe. The
  policy lives in [`lib/probe-cache.js`](lib/probe-cache.js), which is pure, so the
  regression is pinned on every platform including CI
  ([`test/probe-cache.test.mjs`](https://github.com/Big-Dao/dsh-plugin-wsl-env/blob/main/test/probe-cache.test.mjs)).
- `restrictToDistro` refused another distro's share with `FS_SANDBOX_DENIED`. The
  file-tool layer turns that code into a denial marker plus an escalation offer
  (`mapError` in `dsh-tool-fs`), and no wider permission can lift this fence: it is a
  configuration choice, not a sandbox decision. It now reports `FS_OUTSIDE_DISTRO`,
  which the tool layer passes through unchanged, and the message says what to do.
- A command that never started because the distro was missing, stopped or
  unregistered reached the model as a bare non-zero exit. `wsl.exe` writes
  `Wsl/Service/WSL_E_DISTRO_NOT_FOUND` to **stdout** — UTF-16LE on some builds — with
  an empty stderr, so every signature in the plugin missed it. `WslShellExecutor` now
  reads that code (NUL-stripped, so either encoding is found), pins `WSL_UTF8` on its
  own spawn so the text is readable, and fails with the distro name and the remedy.
  Deliberately not a sandbox code: a wider permission cannot create a distro.

### Documentation

- Two statements were wrong and are corrected against measurement. `read-only` does
  not leave `/dev/null` as the only writable path: `bwrap --dev /dev` mounts a fresh
  `/dev`, so `/dev/shm` is writable scratch and only `/tmp` stays read-only. And
  `restrictToDistro` does not refuse `/mnt/c`, which is a directory *inside* the
  distro — it refuses another distro's share.
- The shell row's inherited output budgets (`maxOutputBytes`, `maxSpillBytes`,
  `graceMs`) are listed in [`docs/CONFIGURATION.md`](docs/CONFIGURATION.md); the
  fail-closed bullet in [`docs/LIMITATIONS.md`](docs/LIMITATIONS.md) matches the
  re-probing behaviour, and what the file tools do when a distro stops mid-session is
  stated there too.

### Changed

- `test:unit` gained `test/probe-cache.test.mjs` and `test/sandbox.test.mjs`;
  `test:coverage` gained the pure one. The sandbox test skips itself where the
  `dsh-sandbox` peer is absent, which is the CI case, and
  [`CONTRIBUTING.md`](CONTRIBUTING.md) explains when a test belongs in which list.


### Fixed

- A shell request that names its workdir only **relatively** now lands on the
  distro user's home, joined under it, when no `cwd` is configured — instead of
  riding on the parent's `process.cwd()` fallback, a Windows directory no
  `wsl.exe --cd` accepts. The empty-workdir case already defaulted to the home;
  the relative tail was the one shape the marker missed. Absolute workdirs in
  any coordinate system are unchanged.
- A Windows UNC path outside the WSL share (`\\server\share\...`) is now
  treated as the world path it already is, instead of being joined onto the
  default workdir as if it were relative — which named a file that existed
  nowhere. It also no longer triggers a `wsl.exe` home query it can never need:
  `isRelativeWorldPath` now reports every UNC form, WSL or not, as absolute.

## [0.1.4] - 2026-10-02

Documentation only: a shorter README, and the reference documents it links to.

### Changed

- The README is a quick start now, and nothing else: install, use, configure, the
  sandbox in brief, troubleshooting, development, and an index of the documents. It
  went from 232 lines to 124. Everything that was not part of getting the plugin
  running moved to the document it belongs to — the full configuration table to
  [`docs/CONFIGURATION.md`](docs/CONFIGURATION.md), the limitations to
  [`docs/LIMITATIONS.md`](docs/LIMITATIONS.md), the file layout to
  [`docs/ARCHITECTURE.md`](docs/ARCHITECTURE.md) (the two design rationales were
  already there), and the verification list to
  [`CONTRIBUTING.md`](CONTRIBUTING.md). The Chinese README was rewritten to match,
  section for section, and still does.
- `docs/CONFIGURATION.md`, `docs/LIMITATIONS.md` and `docs/ARCHITECTURE.md` ship in
  the tarball, so a package consumer has the configuration reference and the honest
  list of limitations without the repository.

## [0.1.3] - 2026-10-02

Repository and release engineering. No runtime behaviour changed.

### Added

- `npm run lint:style` ([`test/style.mjs`](https://github.com/Big-Dao/dsh-plugin-wsl-env/blob/main/test/style.mjs)): a dependency-free gate
  over the rules `.editorconfig` states, plus three packaging checks — every `files`
  entry still matches tracked content, every `exports` target exists, and exactly one
  readme candidate sits at the package root. That last one is the regression guard
  for the 0.1.1 readme, and it is why the gate exists at all.
- `npm run test:coverage`, with thresholds of 85% lines, 85% branches and 70%
  functions, using Node's built-in coverage. No coverage dependency was added. The
  spawning half of `lib/wsl.js` and the four service modules are covered by the
  probes instead, which is why the function threshold is lower than the others.
- `.github/workflows/release.yml`: a `v*` tag is checked against `package.json`
  ([`scripts/check-release-tag.mjs`](https://github.com/Big-Dao/dsh-plugin-wsl-env/blob/main/scripts/check-release-tag.mjs)), gated, then
  published with `--provenance` through npm trusted publishing, and the GitHub
  Release is created from the changelog section
  ([`scripts/changelog-section.mjs`](https://github.com/Big-Dao/dsh-plugin-wsl-env/blob/main/scripts/changelog-section.mjs)). No npm token is
  stored in the repository.
- The governance files a public repository is expected to carry:
  [`SECURITY.md`](SECURITY.md), [`CONTRIBUTING.md`](CONTRIBUTING.md),
  [`SUPPORT.md`](SUPPORT.md), [`CODE_OF_CONDUCT.md`](https://github.com/Big-Dao/dsh-plugin-wsl-env/blob/main/CODE_OF_CONDUCT.md),
  `CODEOWNERS`, a pull-request template, bug-report and contact-link issue templates,
  and a Dependabot configuration for the pinned workflow actions.
- [`docs/ARCHITECTURE.md`](docs/ARCHITECTURE.md) describes the plugin as it is
  today — the providers, how they are mounted, the three path coordinate systems, the
  sandbox, the runtime mirror and the test layers — so the current design no longer
  has to be reconstructed from a changelog and a historical record.
- [`docs/RELEASING.md`](docs/RELEASING.md): the release checklist, including the
  operational facts that cost time to learn.
- `docs/archive/README.en.md` (archived in git history): an English index of the
  Chinese archive.
- `.nvmrc` names the Node version the coverage job uses.

### Changed

- The probes no longer carry a user name, a home directory or a distro name.
  [`test/probe/env.sh`](https://github.com/Big-Dao/dsh-plugin-wsl-env/blob/main/test/probe/env.sh) derives them from the machine
  (`%USERPROFILE%`, `%LOCALAPPDATA%`, `WSL_DISTRO_NAME`) and
  [`test/probe/env.mjs`](https://github.com/Big-Dao/dsh-plugin-wsl-env/blob/main/test/probe/env.mjs) does the same for the Node-side probes,
  which learn their own location from `import.meta.url`. The YAML overlays are now
  templates with `@NAME@` placeholders, and the scripts substitute real values into
  generated copies that `.gitignore` keeps out of the tree. The two profile layers
  use `distro: ''` (WSL's default distro) instead of naming one.
- CI runs the unit suite on Windows as well as Linux. The plugin targets Windows, and
  the Windows legs also prove that the LF guarantee in `.gitattributes` holds on the
  platform whose default is CRLF. The workflow gained least-privilege `permissions`,
  a `concurrency` group, timeouts, and actions pinned by commit SHA.
- `package.json`: `packageManager` is gone, because the package has no dependencies
  and npm is the reference toolchain everywhere else; `author` and `publishConfig`
  are set; `prepublishOnly` runs the gates; and `files` ships `CONTRIBUTING.md`,
  `SECURITY.md` and `SUPPORT.md` so a tarball without the repository still says how
  to contribute, report and get help.
- Both READMEs gained a *Contributing and support* section, and list the new gates.

### Fixed

- Corrected the 0.1.2 entry. It had named the npm CLI's readme rule as the cause of
  the 0.1.1 readme mix-up; that rule does not match `.md` names and is not the code
  path that decides a published package's readme, so the entry now records what was
  observed instead of a mechanism that does not hold. The GitHub Release notes for
  v0.1.2 were corrected the same way.
- Six lines in [`lib/index.js`](lib/index.js) were indented with tabs while the rest
  of the file uses spaces, which the new style gate caught.

## [0.1.2] - 2026-10-02

### Fixed

- The npm package page rendered the Chinese README instead of the English one. 0.1.1
  published `README.md` and `README.zh.md` side by side, and the registry answered
  with `readmeFilename: README.zh.md`. Two candidates are enough to make the outcome
  unreliable, and neither obvious rule explains which one won: it is not the tarball's
  entry order (0.1.1's tarball listed `package/README.md` first), and it is not the
  npm CLI's own selection rule (`@npmcli/package-json/lib/normalize.js` globs
  `{README,README.*}` and accepts `/\.m?a?r?k?d?o?w?n$/i`, which does not match a
  `.md` name at all). The registry is picking by a rule this repository should not
  depend on. The translation now lives at `docs/README.zh.md`, which leaves exactly
  one candidate at the package root and removes the question by construction. The
  English header still links to it and `files` still ships it. 0.1.1 remains on the
  registry with the wrong readme; 0.1.2 supersedes it.

## [0.1.1] - 2026-10-02

Documentation only: the README was reorganised for readers and translated into Chinese. No code changed.

### Added

- A Chinese translation of the README, [docs/README.zh.md](docs/README.zh.md), linked from
  the English header (and back). It is a translation, not the second README that
  was removed earlier: that file's problem was genre — it called itself the current
  description while contradicting the English one — whereas these two say the same
  thing section for section, and the English file remains the only statement of
  current state. The Chinese text also ships in the package (`files`), so the
  tarball is readable in either language; npm still renders `README.md`.

### Changed

- The README is reorganised around a reader's path instead of the design log's:
  "What you get", then Install, Using it, Configure, Sandbox, Troubleshooting —
  with the two architecture essays moved to *Design notes* at the end. It gains
  CI/npm/license badges, a section index, a one-paragraph example session, the
  upgrade command, and a nine-row troubleshooting table. The Configure table was
  re-checked against the schemas: it now labels which values the shipped patch sets
  and which are schema defaults, and no longer omits `timeoutMs`/`maxTimeoutMs`
  or `maxEntries`.
- The Chinese README was rewritten in plain technical Chinese. The first pass was
  dense and literary — comma-spliced clauses, dash-heavy sentences, and calques
  such as 能力事实, 布防 and 围栏 used as a verb — which is what makes a translated
  document hard to read even when it is accurate. It now averages 61 characters per
  sentence, keeps the English term beside the Chinese where the term matters
  (`enforcement`, `escalation`, `interop`), and turns the paragraphs that packed
  three probes or three facts into one sentence into lists. The section names are
  plainer too (能做什么 / 使用 / 常见问题 / 设计说明). Nothing factual changed: the
  two READMEs still match section for section.
- The English README then got the same treatment, once the Chinese rewrite made the
  problem obvious in both languages. A single "what has been verified" sentence ran
  to 125 words; the sandbox section explained itself with asides ("and that is the
  honest part", "stated rather than papered over"); and terms such as *composition*,
  *capability fact*, *isolate realm* and *fence* (as a verb) appeared before they
  were explained. The prose now averages 15 words a sentence with a 42-word maximum,
  the verification list is a list, and each term is glossed where it first appears.

## [0.1.0] - 2026-10-02

First release. A WSL distro can be picked as a workspace, read and written
with the model's own file tools, and run commands in; the GUI terminal opens
inside it; commands are confined by a Linux-side sandbox built in the distro;
and the package installs as a bundle that contributes its own profile layer.

### Added

- **Distro-side sandboxing** (`lib/sandbox.js`, and `sandbox: true` on both
  providers): WSL commands are now confined instead of running unconfined. The
  Windows ACL runner can never reach WSL — its restricted token fails `wsl.exe`
  with `Wsl/E_ACCESSDENIED` — so the confinement is built on the host and
  executed *inside* the distro: `wsl.exe … --exec bwrap --ro-bind / / --dev /dev
  --unshare-pid --proc /proc --die-with-parent [--tmpfs /tmp --bind <workspace>
  <workspace>] -- <shell> -lc <cmd>`. The profile arguments, the denial dialect
  (`read-only file system`) and the runner-failure rules mirror
  `@deepseek-ai/dsh-sandbox-local`'s Linux rung, so a denial reads the same
  whether the command ran on a Linux host or in a distro. `WslShellExecutor` and
  `WslFileSystem` advertise the mode through their `sandboxMode` capability fact,
  which brings back the Permissions selector and the denied→escalate flow
  (`danger-full-access` skips the wrap entirely). Enforcement is reported as
  **`partial`**, not `full`: a distro process can still execute a Windows binary
  through interop, which bubblewrap does not govern — measured, not assumed, by
  the probe below. Without `bubblewrap` in the distro the providers fail closed
  with `SANDBOX_UNAVAILABLE`; `sandbox: false` restores the old posture and
  removes the capability fact with it.
- Sandbox probes. `test/probe/sandbox.sh` (`npm run probe:sandbox`) needs no
  harness: it applies the exact profile arguments and asserts what bubblewrap
  governs — a write outside the workspace refused with EROFS, an ephemeral
  sandbox `/tmp`, a read-only `/mnt/c`, and the interop escape, recorded as
  `INFO` because a Linux sandbox cannot govern a Windows process.
  `test/probe/sandbox-shell.sh` (`npm run probe:sandbox-shell`) boots the
  throwaway profile with the executor mounted and drives the same three modes
  through `ctx.shell`, asserting the result's `denied`/`enforcement` facts.
- `WslSubprocessRuntime` (`ctx.subprocess`, subpath
  `dsh-plugin-wsl-env/subprocess`): the GUI's right-sidebar terminal window now
  opens a shell *inside the distro*, in the Session workspace, instead of
  `cmd.exe` in a UNC directory. It is a `LocalSubprocessRuntime` subclass whose
  only override is `spawnTerminal`, so every ordinary command, the host ripgrep
  search and every other subprocess consumer keeps the shipped implementation.
  The `wsl.exe` launch is rewritten to `wsl.exe -d <distro> --cd <linux dir>`,
  with the request's `DSH_*` facts forwarded through `WSLENV`, and the distro's
  own login shell is left to `wsl.exe` unless the provider pins one.
- Terminal probe (`test/probe/terminal.sh`, `npm run probe:terminal`): boots the
  throwaway Web profile with the provider in place, asks for the same
  `spawnTerminal` request the GUI makes, and asserts the distro, the translated
  initial directory, and the forwarded `DSH_SESSION_ID`.

- `WslShellExecutor` (`ctx.shell`): runs every command inside the distro as
  `wsl.exe -d <distro> --cd <linux dir> --exec <shell> -lc <cmd>`, where the
  shell is the distro user's login shell rather than a hardcoded bash. (§3, §12)
- `WslFileSystem` (`ctx.fs`): maps Linux paths onto the distro's UNC share so the
  host fs stack — including the packaged ripgrep — operates on real distro files,
  with Linux paths as the model-facing `displayPath` and the UNC path as the
  opaque `targetKey`. (§3)
- Symlinked paths resolve by asking the distro for `readlink -f` and retrying
  once, which is what makes `/etc/os-release`, `/bin` and `/lib` readable over a
  share that cannot traverse POSIX symlinks. (§10.4)
- `WslDirectoryPicker` (`ctx.directoryPicker`): lists Windows home and every
  installed distro at the root level, so the shipped GUI dialog becomes the
  single workspace picker for host and distro folders alike. It reports
  `kind: 'browse'` — a third kind would invalidate the three Remote verbs that
  require it. (§8)
- `auto-preset`: binds the `wsl` agent preset when a new session's workspace is
  inside a distro, inside the `ensureSession` frame so the very first mount is
  already correct and the host ACL sandbox never touches a 9p path. (§13, §15)
- `shell-env`: contributes `DSH_WSL_DISTRO`, `DSH_WSL_SHELL` and `DSH_WSL_HOME`
  to the managed `DSH_*` namespace, so the model can read the real environment
  instead of inferring it from a tool name. (§14)
- Behavioural probe harness under `test/probe/`, with two throwaway profiles and
  a negative-control run. (§16.5)
### Changed

- `WslFileSystem` fences its mutations by `ctx.sandboxPolicy`: `writeText` and
  `editText` check the policy before any I/O, re-resolve the target so the checked
  identity is the mutated one, refuse `read-only` and anything outside the
  writable roots with `FS_SANDBOX_DENIED`, and refuse nothing at all under
  `danger-full-access`. The writable roots are the workspace plus the temp area of
  the world that workspace lives in — a distro workspace grants the distro's
  `/tmp`, a Windows-folder workspace keeps upstream's `/tmp` + `os.tmpdir()`.
  `@deepseek-ai/dsh-sandbox` returns as a peer: the plugin imports the shared
  `canonicalPath`/`writableRoots` and the runner-failure/diagnostic classifiers
  rather than restating them.
- The README's "one constraint that shapes everything" section is gone: it said
  the plugin inherits `sandboxMode === undefined`, which is no longer true. The
  replacement states the mechanism (Linux bubblewrap inside the distro), the mode
  table, the `partial` enforcement and its interop cause, the `bubblewrap`
  requirement and the fail-closed behaviour.
- An empty `cwd` now means **the distro user's home** in both WSL providers,
  instead of the host path the shipped default resolves to. `WslFileSystem`'s
  default was `process.cwd()` — a Windows directory no `wsl.exe --cd` accepts —
  and `cordis.patch.yml` papered over it with the author's own `/home/andy`, a
  value that is wrong on every other machine. `WslShellExecutor.resolve()` keeps
  the seam's synchronous contract (`ctx.shell.execute(ctx.shell.resolve(…))` is
  called with no `await` in between) and marks the case with an empty `workdir`;
  `execute()` fills it from the distro's `$HOME`, one cached `wsl.exe` query per
  provider instance. Only relative input consults the base at all, so an
  absolute path never pays for the query, and `DSH_WSL_HOME` now takes the POSIX
  home directly (`linuxHomePath`) instead of converting the world path back. The
  `wslfs` probe follows: its profile no longer pins a `cwd`, and `fs-probe.mjs`
  resolves a relative name and asserts it lands under the home the distro itself
  reports — which is the only place that fallback was reachable at all, since the
  tool layer always passes an absolute Session directory.
- The package is now a DSH **bundle**, so installing it applies the layer instead
  of merely dropping code into a profile. `package.json` declares
  `dsh.bundle.patch` → `./cordis.patch.yml`, which is the declaration
  `dsh plugin --profile <name> add dsh-plugin-wsl-env` reads; `private: true` is
  gone (npm refuses to publish it otherwise), and `repository`/`homepage`/`bugs`
  now point at the GitHub repository. The package is plain JS with no
  dependencies, so a published install needs no `allowBuilds` permission and no
  build step. README's Install section follows: create the profile from the Web
  template, `dsh plugin … add`, then `--dump-config`.
- `cordis.patch.yml` is now only the plugin's own layer. The four machine-local
  rows it used to carry — `agent-default-model`, `ui-settings-account`,
  `ui-chat`, `ui-settings` — moved to
  [examples/profile.cordis.patch.yml](examples/profile.cordis.patch.yml), which
  documents what a reader's own `$DSH_HOME/profiles/<name>/cordis.patch.yml` is
  for and what a by-id row override looks like.
- The terminal is bound at the **composition** level, not in the `wsl` preset.
  `dsh-api-terminal-controller` resolves its execution world with
  `agent.ctx.get("subprocess")`, and an Agent's context is created by the agent
  loop under the root realm (`createScope(loopCtx, …)`, `loopCtx` = the
  root-mounted `ctx.agents`), while a preset's isolate realms belong to
  `dsh-agent-preset-registry`'s own context (`createScope(this.owner, …)`). A
  `subprocess` provider inside `preset-wsl` is therefore invisible to the
  terminal window — the registry's `agentPresets.serviceFor(agent, name)` is the
  sanctioned channel for that gap, and the controller does not use it.
  `cordis.patch.yml` consequently disables the shipped `subprocess` row and
  inserts this provider, and configures `terminal-controller` with
  `shell: { path: wsl.exe, name: WSL }` and `shellCandidates: []`.
- `@deepseek-ai/dsh-subprocess-local` is now a declared peer. A linked plugin's
  bare imports are routed through its `peerDependencies` by the runtime's
  resolution interception, so an undeclared peer is not merely untidy — the
  module fails to import with `failed to import`.
- The README is now **current state only**. The five sections describing designs
  that this one replaced — the per-process `DSH_WSL` switch and the three
  abandoned tool-naming routes — moved to
  `docs/archive/design-history.zh.md` (archived in git history), which
  keeps their original numbering and records where each conclusion lives now.
  The README renumbered accordingly; its §0.1 explains the split. The one part of
  the old desktop section that is still current (regenerating the generated
  `preset-wsl` block after an app upgrade) stayed, as §13.9.
- Static review: the manifest now says only what the shipped code does.
  - `main` pointed at `lib/index.js` while `exports["."]` resolved to
    `lib/shell.js`. Only the latter exposes a default export, so a tool that
    read `main` instead of `exports` got a module with no plugin in it.
  - `lib/index.js` re-exported path helpers that nothing could reach: the
    `exports` map does not expose `lib/index.js`, and the helpers already have
    their own `./paths` and `./wsl` subpaths.
  - Dropped an unused `ENV_OVERRIDES` import.
### Known limitations

- The sandbox does not govern WSL interop: a confined distro command can still
  execute a Windows binary from `/mnt/c`, and that process runs outside
  bubblewrap under the ordinary Windows token. Enforcement is therefore reported
  as `partial`, and `npm run probe:sandbox` re-measures the escape. Closing it
  would mean denying execution under `/mnt`, which breaks `/mnt/c/…` Sessions.
- `bubblewrap` must be installed in the distro, and both providers **fail
  closed** without it (`SANDBOX_UNAVAILABLE` rather than a silent unconfined
  run). `sandbox: false` is the documented opt-out. A `workspace-write` profile
  also refuses to bind a workspace root that does not exist, so a Session whose
  workspace directory was deleted reports a runner diagnostic instead of being
  recreated.
- The GUI terminal is an interactive shell and is not wrapped in the sandbox,
  exactly like the shipped terminal provider.
- The runtime mirror's destination lies outside every Session workspace, so the
  sync step of `npm run probe` (and of a manual `sync-to-windows.sh`) needs an
  approved `danger-full-access` escalation when an agent runs it.
- The terminal follows the composition, not the Session: a Session whose
  workspace is a Windows folder gets the same distro terminal, started in that
  folder as `/mnt/<drive>/…`.
- Terminal activity reporting stops at `wsl.exe`, so the controller's unattended
  idle reclamation never fires for these terminals; close the tab to release the
  process.

See the archived record's §7 for the full list, including the 9p
performance caveat, unsupported `watch()`, and the missing executable bit on
freshly created files.
### Removed

- `docs/README.zh.md` stopped being a README: the file moved to
  `docs/archive/engineering-record.zh.md` and left the package's `files` list, so
  npm and GitHub now render exactly one README. The reasoning is under Fixed
  below; nothing was deleted, only renamed out of the slot that made it look
  current.
- Three peer declarations this plugin neither imports nor injects:
  `@deepseek-ai/dsh-sandbox`, `@deepseek-ai/dsh-shell` and
  `@deepseek-ai/dsh-tools`. They were required by the abandoned tool-renaming
  designs (design-history §15/§18), which could only stub the sandbox symbols
  locally (design-history §15.5). The remaining set is checkable in one
  command — `grep -rho 'from "@deepseek-ai/[^"]*"' lib/ | sort -u` — plus
  `@deepseek-ai/dsh-subprocess` (the service `static inject` requires) and
  `@deepseek-ai/cordis`, which every DSH plugin declares.
  (`@deepseek-ai/dsh-sandbox` came back in this same release: the distro-side
  sandbox imports `canonicalPath`/`writableRoots` and the runner diagnostics, so
  the declaration is earned again rather than vestigial — and that same check is
  what surfaced it, by listing the package this entry had removed.)
### Fixed

- `lib/listing.js` built breadcrumbs with the platform-default
  `dirname`/`basename` from `node:path` rather than the `win32` flavour its own
  comments describe. On Linux — where the CI runners run, and where this
  checkout itself lives — a UNC path parses as a single opaque POSIX segment,
  so the ancestry chain collapsed to `['.', <whole path>]` and three
  `test/listing.test.mjs` checks failed. The helpers serve Windows paths only;
  they now call `win32.dirname`/`win32.basename` explicitly, and the suite
  passes on Linux again.

Documentation that a reader would have acted on, and that was no longer true:

- The repository briefly carried two READMEs. `docs/README.zh.md` called itself the
  current description of the plugin while its conclusions had been superseded
  three times over — most sharply by the sandbox work below — which is exactly
  the ambiguity a second README creates. It is now
  `docs/archive/engineering-record.zh.md` (archived in git history):
  the same content, renamed out of the README slot and banner-headed as history,
  with README.md the single statement of current state. Nothing was deleted from
  the record; §0.1 names the conclusions that are now historical.
- §2.1 and §3.4 of that record conclude that "any WSL plugin must run on a
  non-sandboxing provider" and that both providers report `sandboxMode:
  undefined` (§9's recorded self-check prints exactly that). The Windows ACL
  constraint in §2.1 holds and is unchanged; the *conclusion* it drew about our
  own confinement does not, because the sandbox now runs inside the distro — see
  the README's *Sandboxing* section.
- §9.4's three-step install ends with writing the plugin's rows into the profile's
  own `cordis.patch.yml` by hand. The package is a bundle now, so that step is
  gone (and the row set it describes has since gained the sandbox config); the
  current install is in README.md.
- §9.6 and §10.5 claimed the `wsl` and `wsltest` profiles were still available,
  and §13.6 said the same about `envweb`. All three are gone.
- The desktop section documented the superseded `build-desktop-patch.mjs`
  regeneration flow instead of `build-preset-wsl.mjs`.
- §15.5 answered "nothing to do after an app upgrade" while the desktop section
  said the generated preset copy has to be regenerated.
- References to `dsh-wsl-research/` now say it is a machine-local directory that
  is not part of the repository.

- `wsl.exe` was handed the command without `--exec`, so the distro's default
  shell expanded it once first: `$x`, `$?`, `$(...)`, `${...}` and backticks were
  silently eaten. (§11)
- The shell was hardcoded to bash, discarding the PATH and rc setup of a user
  whose login shell is zsh, fish or dash. (§12)
- Guarded creation (`createIfAbsent`) failed with `FS_IO_ERROR`, because the host
  backend publishes it with a hard link and the share rejects hard links with
  `ENOTSUP`; the guard is now checked by this backend and publication is a plain
  rename. (§2.2)
- The managed `DSH_*` namespace never reached the distro. WSL imports only the
  names listed in `WSLENV`, and the executor forwarded a fixed allowlist; it now
  forwards the whole prefix, and marks the two Windows-path facts `DSH_HOME` and
  `DSH_PROFILE_DIR` with `/p` so the distro sees `/mnt/c/...`. (§14.7)
- **Every write to an existing file, and therefore every edit, failed** with
  `EIO: GetFileSecurityW EIO (Win32 1)`. `dsh-fs-local` takes a Windows branch
  whenever the destination exists — to inherit the replaced file's DACL — and a
  9p share carries no Windows security descriptor. Publication now uses the POSIX
  path. (§16)
- Overwriting or editing a file silently dropped its POSIX mode, so editing a
  script made it non-executable: the share ignores a host-side `chmod`, and a
  host-side `stat` always reports 0666. The target's real mode is now copied onto
  the staged temp file inside the distro, where a rename preserves it. (§16.3)
