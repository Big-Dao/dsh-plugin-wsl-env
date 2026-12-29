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

- **Panel one-click retry and mirror-source hint for failed Linux Electron downloads.** The **Settings → WSL Environment** live-health block now renders Electron runtime preparation `error` entries with their failure detail, current download source (`remoteWorkspaces.electronSource`, also exposed on `wslEnvironmentRuntime.electronSource`), a **Retry download** button and a mirror-source hint (including a copyable `electronSource: https://npmmirror.com/mirrors/electron` config line and a reminder that pinned/`electronSha256` SHA-256 verification still applies and restart is needed after editing `cordis.patch.yml`). Retrying calls `POST /api/wsl-env/status?action=runtime-retry&distro=<name>` on `src/status.ts`, which is `application/json`-CSRF-guarded, delegates to `wslEnvironmentRuntime.prepare(distro)` (per-distro single-flight; shared download continues on the Host even if the HTTP caller disconnects) without listing distros or spawning doctor probes, and returns `{ ok, error?, remoteWorkspaces }` so the panel refreshes the phase (`ready` or `error`) and busy flag in one update. Downloading rows also show `(N MB)` progress.
- **Confined write residents run the native Rust binary under `agentBackend: auto` / `native`, and backend-parity gaps close.** `src/agent-confined.ts` (`confinedAgent`) now selects its entry per start inside the exact same `bwrap` `argvPrefix` and mount table: native direct-execs the `ensureNativeBackend` static-musl binary (`expectedDigest` bound to its sha256, `signalable: false` KILL-frame cancel, `serialRequests: false`) and `shell` runs `sh wsl-agent.sh` (`signalable: true` USR1 cancel). Native launches use a slim workspace-root/symlink checklist (`spawnChecklistScript(root, true)` / `runSpawnChecklist({ ..., native: true })`) that omits per-spawn `base64`/`sha256sum` checks. `auto` falls back to the shell confined resident on native preparation failure or when the native cache path is hidden by `maskWindowsDrive` (`/mnt`) or `denyReads` masks (new pure `nativeBinaryHiddenReason` helper); strict `agentBackend: native` refuses shell fallback explicitly. Each confined resident keeps its own `native-verdict` state (per profile/mount table) so native failure followed by shell success demotes native for five minutes only on that profile. Added real-bwrap end-to-end tests (`test/agent-confined-native.test.mjs`) and closed the two declared differential gaps in `test/agent-parity.test.mjs` (§3c output capture budget at wire and canonical bash-handle levels; §3d cancel exit dialect and post-cancel health), declaring the raw wire cancel exit difference (`138` shell vs `143`/`137` native, normalized to `exitCode: null, signal: "SIGTERM"` in `agentExecutionHandle.result()`) in `LIMITATIONS` and `BACKEND-PARITY.md`.
- **Policy Card manages the fixed `allowDevices` allowlist (`["kvm"]`).** `policy-core`, `policy-config`, and `/api/wsl-env/policy` now validate, expose (`presets.devices`), read (including existing single-row manual opt-ins with drift reporting), guard against `!!js` tags, and synchronize `allowDevices` strictly across `preset-wsl.wsl-shell`, `sandbox-wsl`, and `environment-wsl-config` (never `wsl-fs` or `fs-routing`). The **Settings → WSL Environment** Policy Card (`client/policy-card.js`, `client/catalogs.js`) renders a fixed name-only **KVM (/dev/kvm)** chip (no free-text path input) with an inline kernel-attack-surface warning (`enforcement: "partial"`, Layer B `danger-full-access` visibility note) and requires explicit save confirmation when enabling a new device.
- **Layer B LSP integrates `denyReads` / `socketIsolation` confinement and follows worktree `host.cwd`.** A new peer-free `src/lsp-confinement.ts` helper caches resolved confinement masks across `environment-wsl-core`, `lsp-fs-wsl`, and `lsp-subprocess-wsl`, sharing `wslPath` on `wslEnvironmentPolicy`. `lsp-fs-wsl` pre-warms masks asynchronously and refuses denied paths (including intra-workspace symlinks resolving to denied targets) with `FS_READ_DENIED`; `lsp-subprocess-wsl` applies `denyMasks`, `socketMasks` (`Balanced` / `Strict`), `maskInterop`, `maskWindowsDrive`, and `--unshare-net` to the read-only `bwrap` profile (filtering masks under private `/tmp` and failing closed when masks are missing, expired, or probe-failed). `run-code-guard` also propagates active Layer B `host.cwd` bindings via `AsyncLocalStorage` so LSP follows both worktree placeholder subpaths and `host.cwd`-only switches.

### Changed

- **Removed stale `agent-shared.js` and `picker.js` per-module exemptions from `test/coverage-allowlist.json`.** Both modules already exceeded the standard 85/70/60 per-module floors before cleanup. Added `test/picker-branches.test.mjs` covering virtual-root `list` paths, `capability`/`crumbsFor`, `raceAbort` cancellation/truncation, `createDirectory` segment/EEXIST/other-error branches, and `listDistroLevel`/`createDistroDirectory` fallback error classifications, plus an `agent-shared.test.mjs` check that `sharedAgentNativeNote` returns undefined after native recovery — both modules are now policed at the default 85/70/60 floors with wide margin. `scripts/coverage-gate.mjs` gains a test-only `DSH_COVERAGE_ALLOWLIST_PATH` seam so the scoped-entry mechanism check in `test/release-scripts.test.mjs` runs against its own fixture allowlist even when the repo carries zero scoped exemptions.
- **Split `src/environment-wsl-core.ts` (2,848 lines) into eight focused submodules behind an unchanged thin facade, with shared managed-installer primitives.** `environment-wsl-core.ts` now only re-exports the original 49 value exports and 21 type exports (verified byte-identical against the pre-split implementation across export keys, generated shell scripts and error messages). `src/environment-installer-primitives.ts` (peer-free) centralizes the `wsl` argv helpers (`wslCommand`/`wslProbeArgv`), stdin-to-distro copy (`copyStdinToDistro` with EPIPE absorption and chunk caps), bounded HTTP download (`fetchArchiveBytes` with `FETCH_TIMEOUT_MS`, `maxBytes` pre/post checks and optional streaming progress), the shared in-flight single-flight wrapper (`runSingleFlight` with per-caller abort racing and settle eviction), and the common `mktemp` staging / `mv -T` atomic publish shell lines (`managedStageRootLines` / `publishManagedStageLines`). Node (`environment-node-bootstrap.ts`), Electron (`environment-electron-runtime.ts`, peer-free) and ripgrep (`environment-ripgrep-bootstrap.ts`) installers now share those primitives; daemon/bwrap-shim staging (`environment-daemon-stage.ts`), install cache maps and reset hooks (`environment-install-caches.ts`), progress/workspace-changes diagnostics (`environment-diagnostics.ts`) and the bwrap/scope `ExecHostTransport` (`environment-transport.ts`) live in their own modules. Added `test/environment-installer-primitives.test.mjs` and updated module-map and requirement traceability docs.
- **Layer B `watch()` uses a multiplexed in-distro Node `fs.watch` event hub with single-RPC adaptive polling fallback and `denyReads` enforcement.** A new peer-free `src/remote-watch.ts` module shares one Node/Electron `fs.watch` child process per distro (reusing the prepared runtime cached by `environment-wsl-core`) with refcounted directory handles, direct-entry directory watches, parent-watched files (in-place edits, rename-over, deletions, absent creation, directory delete/recreate), burst coalescing, idle shutdown, and zero steady-state daemon RPCs. When the hub cannot arm, `WslRoutingFileSystem.watch()` falls back to a new single-RPC `watchFingerprint` (`src/exec-host-files.ts`, `src/remote-workspace-files.ts`) with non-overlapping idle (`1s–5s`) and error (`2s–15s`) backoff, and refuses direct or symlink-resolved `denyReads` targets with `FS_READ_DENIED` (failing closed with `FS_IO_ERROR` on probe failure).
- **Layer B remote turn snapshots batch tracked seeding, drop per-turn full `repack`, guard non-git trees, and sweep orphan `/tmp` scratches.** `RemoteGitSnapshots.snapshot()` now seeds tracked entries in one `git update-index -z --index-info` call instead of one subprocess per file, keeps zero-copy `objects/info/alternates` instead of running `git repack -a -d -q` every turn, enforces non-git pre-flight limits (default 10,000 unignored files / 128 MiB, cleaning up scratch on rejection), and `RemoteChangeRecorder.finish()` skips `diffTrees` when before and after tree IDs match. `workspace-changes-wsl` also triggers a bounded, one-time-per-host orphan sweep of `/tmp/dsh-wsl-snapshot-*` directories older than 24 hours (skipping live scratches and symlinks).

### Fixed

- **Cross-platform and Node 22 test compatibility after P0–P3 additions.** `test/bwrap-security.test.mjs` LSP mask assertion now accepts either EOF-empty or kernel `EACCES` (`Permission denied`) for `/dev/null`-masked files while asserting denied bytes never leak (matches documented `denyReads` `Permission denied` semantics and real unprivileged-userns bwrap). `test/run-code-guard.test.mjs` canonicalizes the expected `localRoot` with `realpathSync.native` (matching `canonicalExistingPathSync`) (Windows 8.3 `RUNNER~1` short temp paths vs resolved long paths). `test/remote-watch.test.mjs` holds a ref'd interval during tests that await unref'd hub/poll timers against in-memory fake children (Node 22 `beforeExit` cancelled them with `cancelledByParent`). `test/environment-electron-installer.test.mjs` pins fake Electron `process.versions.node` to `"24.22.3"` instead of the host runner's Node version (`v22` CI nodes are outside `DAEMON_NODE_RANGE`). `test/picker-branches.test.mjs` and `test/agent-confined-native.test.mjs` guard POSIX-only fake-executable/`.`mjs` shebang and colon-directory segments to non-Windows hosts while keeping pure stub and string assertions cross-platform.
- **Confined write residents with `maskWindowsDrive: true` bind the shell script into the private run dir.** Previously `confinedAgent` masked `/mnt` without binding the shell script's package directory, so the shell resident could not start when the plugin mirror lived on `/mnt/c`. It now uses the same `entry` subdir bind layout as `SessionRuntimes` (and `AGENT_READONLY_PRIVATE_RUN_DIR` for `read-only` with `maskWindowsDrive: true`).
- **`RemoteGitSnapshots.findBlob()` classifies Git symlinks (`120000`) as `{ kind: "other" }`.** Real `git ls-tree -z -l` emits numeric target lengths rather than `-` for symlink entries; `locateRun` now checks mode `120000` explicitly instead of treating them as regular blobs.
- **The WSL presets follow the OS language when no Settings language was saved.** The settings service always describes the active `locale` entry, with no `preference` field until the user explicitly picks a language. The plugin mistook that present row for an explicit non-Chinese selection and forced the English preset labels on a provisional-Chinese UI (system zh-CN). An absent, non-string, or blank `preference` now uses the same OS ICU fallback as a missing row, while an explicit Chinese or English choice still wins.

### Verification

- Real-machine WSL acceptance on 2026-12-29 (run through WSL interop `wsl.exe` against live distros on this workstation, plus in-distro nested `bwrap` checks): official `test/probe/native-session.mjs` on `ubuntu` passed 10/10 (ELF sha256, systemd scope cgroup, EXEC, FS write/read, KILL group reaping with resident survival, wrong-digest refusal, scope teardown reaping background survivor, cache kept); `confinedAgent` with `agentBackend: auto` on both `ubuntu` (glibc) and `alpine-bt` (Alpine musl BusyBox, no Node/clangd) ran the native ELF inside real `bwrap` and passed NUL stdin preservation, exact FS write/read visibility from outside the resident, kernel refusal of `/etc` writes outside the workspace, and symlink-swap workspace refusal on restart (8/8 checks, scratch dirs removed); real `/usr/bin/clangd` launched by `buildWslLspLaunch` on `ubuntu` inside the `bwrap` read-only profile with `denyReads` + `maskInterop` + `maskWindowsDrive` + `unshareNet` completed LSP `initialize`, returned `publishDiagnostics` for an injected C syntax error, and passed `denyReads`/`/mnt` kernel masking probes while the workspace stayed readable.
- P3 second-batch real-machine acceptance and upstream watch on 2026-12-29 (details in `docs/upstream/watch-2026-12-29-rc.2.md`): non-systemd `probeSessionRuntime` on `alpine-bt` and `archlinux` returned named PID 1 refusals while `bwrapUsable` stayed true (`ubuntu`/`debian-bt` controls `null`); isolated `typescript-language-server@6.1.0` + `typescript@5.9.3` inside `buildWslLspLaunch`'s read-only `bwrap` (`denyReads` + `maskInterop` + `maskWindowsDrive` + `unshareNet`) completed LSP `initialize` and `tsserver` hover (`const value: string`) with `denyReads` masked; Electron cold chain on initially uncached `debian-bt` recorded `phase: "error"` in 485 ms on an unreachable source, then downloaded the real zip from `https://npmmirror.com/mirrors/electron` (123,245,398 bytes in ~10 s) with SHA-256 byte-identical to official pinned `765b846228…` (`verifying -> installing -> ready`), stopped cleanly at the shared-library probe (`libnspr4.so` missing, `autoInstallSystemLibs: false` opt-out honored with remedy message, zero root installs, test cache cleaned), and on `ubuntu` the `POST ?action=runtime-retry` route resolved `ok: true` / `phase: "ready"` in 976 ms. Panel mirror-hint copy calibrated to `~120 MB` download / `~220 MB` extracted. Upstream npm `next: 0.4.0-rc.2` tarballs checked: `dsh-exec-host` moves `daemon.js` to `lib/daemon.js` but preserves `./daemon.js` and `./bootstrap-releases` `exports`, `BOOTSTRAP_RELEASES` stays Node `24.22.3` / ripgrep `1.18.0`, inner `bwrap` still lacks `--dev-bind` and `FileReferenceTraversal` is still unexported; the 10 tracked GitHub discussions remain open with no chosen answer (`#10260`'s 2026-12-29 update is a community repro/candidate patch on `0.4.0-rc.1`, not an official merge).
- Local gates passed on 2026-12-29 after P0–P2 and the allowlist convergence: `pnpm test` (929 total, 921 pass, 0 fail, 8 skipped, 101.7s), `pnpm run test:coverage` (921 pass, 0 fail, 8 skipped; global lines/branches/functions 93.31% / 86.81% / 89.04%; 130/127 shipped modules measured plus 4 full string exemptions, zero scoped per-module exemptions remaining; `agent-shared.js` 100.00/100.00/100.00 and `picker.js` 99.11/89.10/85.00 against the standard 85/70/60 floors), and `pnpm run test:browser` (59/59 pass, client coverage 19 files at 94.3% lines / 89.2% functions — unchanged client bundle since that run).

## [0.46.0] - 2026-12-29

This minor release adds opt-in KVM device passthrough (`allowDevices`), auto-binds registered non-`$HOME` Layer B workspaces in the outer `bwrap` with safe idle daemon recycling (#189), and adds schema-to-doc, kernel-invariant, and release-automation guards.

### Added

- **Opt-in KVM device passthrough allowlist (`allowDevices`).** `environment-wsl-config` / `environment-wsl`, `wsl-shell` and `sandbox-wsl` accept `allowDevices: ["kvm"]` (default `[]`; fixed names only, never arbitrary device paths, checked via own-property lookup). Before mounting, `src/allowed-devices.ts` verifies inside the distro that `/dev/kvm` exists, is not a symlink and is a physical character device (cached per `(wslPath, distro, devices)` with a 60s TTL; failures are never cached), then `bwrapProfileArgs` appends `--dev-bind /dev/kvm /dev/kvm` after `--dev /dev`; a missing or invalid node, or a failed probe, is skipped with a diagnostic (logged once per fresh probe) and never fails the daemon or command. Layer B passes the device through the outer daemon profile and exposes `allowDevices` on `wslEnvironmentPolicy` so `cwd-prompt` accurately describes KVM passthrough, but the upstream inner `bwrap` still masks it for `workspace-write` / `read-only` sessions, so only `danger-full-access` sessions see KVM there; Layer A `workspace-write` / `read-only` profiles can also receive it. `enforcement` remains `partial`, `sandbox-route` never treats `--dev-bind` as a writable scratch grant, and enabling a device node widens the kernel attack surface.
- **Auto-bound registered Layer B workspaces outside `$HOME` (#189).** `environment-wsl-config` / `environment-wsl` now read `remoteWorkspaceStore` (defaulting to the official placeholder store) and auto-bind registered non-`$HOME` Layer B workspaces into the outer `bwrap` under `workspace-write` after verifying each is a physical non-symlink directory (missing, symlinked, unreadable, or `denyReads`-conflicting entries are skipped non-fatally with a warning). When a newly registered external workspace is accessed and the live daemon is idle (`inFlightRuns === 0`), the owner closes and recycles the channel cleanly so the fresh daemon mounts it; busy daemons are never interrupted mid-flight. `wsl_doctor` (`environment.outer-workspace`) consults the live daemon's `boundRootsForDistro` (or registered placeholders before first open) to avoid false warnings, and `test/probe/native-session.mjs` now prints `nativeBackendFailure()` on unavailable native backend.
- **Schema-to-doc consistency gate (R11), kernel invariant tests, and release walkthrough checklist.** `scripts/check-doc-consistency.mjs` now checks all shipped Schemastery `Config` keys against both `CONFIGURATION.zh.md` and `CONFIGURATION.md` (with `sandboxMode`/`daemonRuntime` in R1 and `allowDevices` in R5b), paired with `test/doc-consistency.test.mjs`, completed `environment-wsl*` / `wsl-remote-workspaces` config tables, expanded `bwrap` kernel-primitive tests (non-`$HOME` mount boundary and supplementary group preservation via `/proc/self/status` `Groups` plus group-owned device access), and the 6-persona + clean-profile checklist in `docs/RELEASING.md` / `docs/RELEASING.zh.md`.

### Fixed

- **Release workflow `market-pages-deploy` dispatch.** Passed `--repo "$GITHUB_REPOSITORY"` to `gh workflow run pages-market.yml --ref main` in `.github/workflows/release.yml` so the checkout-less job dispatches GitHub Pages deployment reliably after `market-index-commit` pushes (`691ce551`).

### Verification

- Local gates passed on 2026-12-29: `pnpm test` (862/862 passed, 0 failed, 0 skipped), `pnpm run test:coverage` (120 of 117 shipped modules measured plus 4 allowlisted, all clear 85/70/60 per-module floors; overall 92.88% lines / 86.04% branches / 88.56% functions), `pnpm run test:browser` (57/57 passed; client coverage 19 files, 94.1% lines / 88.7% functions), `lint:docs` (36 files, 18 pairs, 218 schema keys, 0 drifts), `pnpm run check:preset-release` (matched `@deepseek-ai/dsh-web-app@0.4.0-rc.1`, 57 module rows resolvable), and `pnpm run probe:sandbox` (43/43 expectations held).
- Hosted gates passed on `82c926eb`: `CI` run `52449783571` (19/19 non-skipped jobs green, 1 skipped: `real-machine probes (Windows, WSL when present)`) and `Cloud Desktop WSL Gate` run `52449783641` (`Windows Desktop Harness and WSL plugin` green in 11m5s).
- Pre-release security statement review and 6-persona / clean-profile walkthrough completed (`enforcement: "partial"`; `SECURITY.md` tracks npm `latest`; `docs/RELEASING.md` / `docs/RELEASING.zh.md` updated).
- Local manual closed-app Desktop probe suite (`test/probe/run-all-when-closed.sh --include-fs`) was not run separately on this workstation; hosted `Cloud Desktop WSL Gate` run `52449783641` exercised the Windows Desktop + WSL closed-app probe suite.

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
