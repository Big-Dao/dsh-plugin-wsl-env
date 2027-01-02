# Upstream seams: the registry and their detectors

Status: living index, opened 2026-12-18 against the `0.3.0-rc.4` pins.
Every place this plugin relies on a fact about the harness that the peer
**types do not promise** — a private method, a frame shape, a row another
package owns, a rule the plugin mirrors — is a seam. A seam breaks silently:
the plugin compiles, the mocked unit tests pass, and the behavior is gone.

This registry answers one question per seam: **what goes red when upstream
moves it?** A detector is one of:

- **`audit*`** — `scripts/check-upstream-contract.mjs` reads the real upstream
  tree (`check:upstream`); the weekly `peer-canary` workflow and the Cloud WSL
  Gate run it against the `next` line, so the seam is checked before a release
  that carries it.
- **`test/…`** — a unit test. With a mocked host it proves the plugin's own
  behavior and **cannot** see upstream drift; where a test imports the real
  peer packages (`peers`), the dev-pin bump re-exercises it.
- **`doctor: <row>`** — a live in-app row (`wsl_doctor`, `doctor-live.ts`) that
  reports the seam active or inactive while the app runs; the only detector
  for seams the installed peers cannot show.
- **`probe: <name>`** — a real-machine or hosted probe.

`lint:docs` (R9) checks this table against the audit list, the `UPSTREAM-*.md`
records and the files named here, so a new audit without a row — or a row whose
detector was deleted — fails `pnpm test`.

## Audited against the real upstream tree

| # | Seam — what the plugin relies on | Plugin side | Detector | Record |
|---|---|---|---|---|
| 1 | `cordis.patch.yml` composes through `applyEntryPatches` with no missing target and no duplicate row id | `cordis.patch.yml` | `auditComposition`; `test/composition.test.mjs` | — |
| 2 | Every row the plugin disables stays an upstream package; one with a `dsh.client` half needs a verified browser compensation (`COMPENSATED_DUAL_FACE_DISABLES`) | `client/`, `cordis.patch.yml` | `auditDisabledRows`; `test/client-server-contract.test.mjs` | — |
| 3 | Client slots, external Factories and context-menu targets exist upstream | `client/` | `auditClientContracts`; `test/client-server-contract.test.mjs` | — |
| 4 | `preset-wsl` wraps the standard preset row for row | `cordis.patch.yml`, `scripts/preset-sync.mjs` | preset parity in `runAudit` (`parityDiffs`); `test/preset-sync.test.mjs` | — |
| 5 | Upgrade guides at or above the peer floor are reviewed | `REVIEWED_UPGRADE_GUIDES` in `scripts/check-upstream-contract.mjs` | `auditUpgradeGuides` | — |
| 6 | `LocalBashExecutor` extends `LocalShellExecutor`, whose `spawnSpec(spec, argv, signal)` is a private 3-arg method matching `SpawnSeamExecutor` | `src/wsl-shell.ts` | `auditSpawnSeam`; `test/sandbox-spawn.test.mjs` | [UPSTREAM-SPAWN-SEAM.md](https://github.com/Big-Dao/dsh-plugin-wsl-env/blob/main/docs/UPSTREAM-SPAWN-SEAM.md) |
| 7 | `fs-local`'s fsio module exports the four helpers the plugin mirrors or calls | `src/fsio-agent.ts`, `src/fsio-text.ts` | `auditFsioMirror`; `test/fsio-parity.test.mjs` (real peers) | [UPSTREAM-FSIO-EXPORT.md](UPSTREAM-FSIO-EXPORT.md), [PEER-PARITY.md](PEER-PARITY.md) |
| 8 | The WSL host example's tools declare `host: 'bound'` so a selected execution host routes them | `examples/`, [EXEC-HOST-TOOLS.md](EXEC-HOST-TOOLS.md) | `auditExecHostTools` | — |
| 9 | `/api` is a prefix route dispatched by plain method membership, and `ConnectionFetchMethod` is a compile-time-only union — the panel's clear action is a `DELETE` | `src/status.ts`, `src/client-host.ts` | `auditConnectionFetch`; `test/mount-contract.test.mjs` | — |
| 10 | `sessionController.agents.createSession(request)` takes one `ApiSessionCreateRequest` naming `cwd` and `agentPreset` | `src/auto-preset.ts`, `src/auto-preset-seam.ts` | `auditSessionCreateSeam`; `doctor: session.preset-seam` (live); `test/auto-preset.test.mjs` | [LIMITATIONS.md](LIMITATIONS.md#session-start-advisories) |
| 11 | The host's `scrubbedParentEnv` rule — the sensitive-name pattern, the `DSH_` prefix and its case folding — equals the copy applied to the editor child | `src/open-in-app.ts` | `auditEnvScrubMirror`; `test/open-in-app.test.mjs` | [UPSTREAM-OPEN-IN-APP.md](UPSTREAM-OPEN-IN-APP.md) |
| 12 | The execution-host selection is read from `execHostPolicy.currentHost(session)` → `{ kind, id }` | `src/wsl-doctor-tool.ts` | `auditExecHostSelection`; `test/wsl-doctor-tool.test.mjs` | — |
| 13 | `LocalFileReferenceService` is an exported class extending `FileReferenceService` with an overridable `list` and the `maxResults` / `maxEntries` / `excludedDirectories` config keys | `src/file-reference-wsl.ts` | `auditFileReferenceContract`; `test/file-reference-wsl.test.mjs` | [UPSTREAM-FILE-REFERENCE-SEAM.md](UPSTREAM-FILE-REFERENCE-SEAM.md) |
| 14 | Remote workspaces keep `Config.workspaces: string`, the `<store>/<id>.json` marker with `host`/`cwd`/`directory` and 16-hex id, `<store>/<id>/<directory>` placeholder layout, `exec-host-policy` `setAllowedHosts`/`setCurrentHost`/`currentHost`, and `ExecHostFiles.files(handle)` | `src/remote-workspace-files.ts`, `src/fs-routing.ts`, `src/subprocess.ts`, `src/exec-host-files.ts` | `auditRemoteWorkspaceContract`; `test/upstream-contract.test.mjs` | [UPSTREAM-REMOTE-WORKSPACE-SEAM.md](UPSTREAM-REMOTE-WORKSPACE-SEAM.md) |
| 15 | `remote:workspaceFiles` RPCs (`read`, `readBytes`, `writeBytes`, `stat`, `changes`, `list`, `search` — `writeBytes` added in DSH `0.4.1-alpha.2` for sidebar file saves) take `location: WorkspaceLocation` (`{ path, hostId? }`), `WorkspaceFileScope` exposes `roots`, and `sessionFileAddress` encodes `?host=<hostId>` | `client/remote-workspace-display.js`, `client/windows-paths.js` | `auditWorkspaceFilesContract`; `test/remote-workspace-display.test.mjs`, `test/upstream-contract.test.mjs` | — |
| 16a | `dsh-fs` re-exports `FsWriteOptions` and requires `options: FsWriteOptions` (with `createMode`) on `writeText` and `writeBytes` | `src/fs-substrate.ts`, `src/wsl-filesystem.ts`, `src/fs-routing.ts`, `src/fsio-agent.ts`, `agent/wsl-agent.sh`, `agent/native/crate/src/main.rs` | `auditFsWriteOptionsContract`; `test/fs-substrate.test.mjs`, `test/upstream-contract.test.mjs` | [PEER-PARITY.md](PEER-PARITY.md) |
| 16b | `AgentPresetRegistry` exposes `@Remote('select') async select(agent, agentPreset): Promise<string>` (replacing `recompose`), appends `agent-preset/selected` itself, and throws `agent-preset/locked` after a session starts | `src/session-modes.ts` | `auditAgentPresetSelectContract`; `test/session-modes.test.mjs`, `test/upstream-contract.test.mjs` | [LIMITATIONS.md](LIMITATIONS.md#layer-b-remote-workspaces) |
| 16c | `OfficeKit.render` takes `location: WorkspaceLocation` over `@Remote` so browser Office previews map placeholder paths while keeping `hostId` and `Blob` payloads intact | `client/remote-workspace-display.js` | `auditOfficeKitRenderContract`; `test/remote-workspace-display.test.mjs`, `test/upstream-contract.test.mjs` | — |
| 16d | `OfficePreview.open` streams over `@Remote({ mode: 'stream' })` taking `request: OfficeOpenRequest` (`readonly hostId?: string`, `readonly path: string`) so native Office previews map placeholder paths while keeping `hostId`, view identity, and streamed frames intact | `client/remote-workspace-display.js` | `auditOfficePreviewOpenContract`; `test/remote-workspace-display.test.mjs`, `test/upstream-contract.test.mjs` | — |
| 16e | `0.4.1-alpha.1` session modes: `PRESET_AVAILABILITIES`, `canonicalId('cordis')` / `unavailable` / `@Remote('label')`, `agentPresetSelectable`, `isCurrentPresetOnlyChoice`, `observeChatUse`, and `ptc.patch.yml` snapshot parity | `cordis.patch.yml`, `src/session-modes.ts`, `src/preset-choice.ts`, `src/auto-preset.ts`, `scripts/preset-sync.mjs` | `auditSessionModesContract`; `test/session-modes.test.mjs`, `test/upstream-contract.test.mjs` | [LIMITATIONS.md](LIMITATIONS.md#layer-b-remote-workspaces) |
| 16f | `permission.confirmation.content` keyed slot (`scope: 'root'`, `entryKey: preset`) and `auto-review`'s exclusive `key: AUTO_PRESET` registration so the plugin registers only `key: "danger-full-access"` | `client/permission-notice.js`, `client/index.js` | `auditPermissionConfirmationSlotContract`; `test/client.test.mjs`, `test/upstream-contract.test.mjs` | [LIMITATIONS.md](LIMITATIONS.md#layer-b-remote-workspaces) |

| 16g | `@deepseek-ai/dsh-ptc-runtime-node` ships a self-contained `./process` worker (`exports["./process"]` → `lib/process.js`), `NodePtcRuntime` injects `fs`/`subprocess`/`sandbox`/`sandboxPolicy` and exposes `resolve`/`run`/`release`/`registerEnvironmentInitializer`, `LaunchConfig` accepts `kind: 'node-script'` + `bootstrapPath`, the worker adopts inherited fd 7 behind `DSH_SUBPROCESS_CONTROL=pipe`, `tool-registry-ptc` declares `host: 'bound'`, `preset-wsl-exec-host` stays row-for-row aligned with `ptc.patch.yml`, and Cordis `Context` declares `use<P extends Component>(plugin: P, ...)` (`src/ptc-runtime-wsl.ts` prefers `use()` with `plugin()` fallback) | `src/ptc-runtime-wsl.ts`, `src/ptc-wsl-bridge.ts`, `src/ptc-wsl-launcher.ts`, `src/ptc-wsl-stage.ts`, `cordis.patch.yml` | `auditPtcRuntimeContract`; `test/ptc-runtime-wsl.test.mjs`, `test/ptc-wsl-bridge.test.mjs`, `test/layer-b-preset.test.mjs`, `test/upstream-contract.test.mjs` | [EXEC-HOST-TOOLS.md](EXEC-HOST-TOOLS.md) |

## Detected only at runtime, by a real-peer test, or by a probe

These seams have no tree audit. Each names the strongest detector it has;
promoting one to `audit*` is the work when its record says upstream is moving.

| # | Seam — what the plugin relies on | Plugin side | Detector | Record |
|---|---|---|---|---|
| 16 | `internal/service` reports a slot released, so a live enable waits for the outgoing provider instead of failing on a duplicate service | `src/service-takeover.ts`, `src/takeover-report.ts` | `doctor: providers.takeover` (live); `test/service-takeover.test.mjs`, `test/provider-takeover.test.mjs`, `test/hot-swap.test.mjs` | [UPSTREAM-SERVICE-SWAP.md](UPSTREAM-SERVICE-SWAP.md) |
| 17 | The terminal controller's spawn frame, `unattendedTimeoutMs` and its after-the-fact `title` stamp | `src/terminal-route.ts`, `src/terminal-activity.ts` | `test/terminal.test.mjs`, `test/terminal-activity.test.mjs`; `probe: terminal` | [UPSTREAM-TERMINAL-TITLE.md](UPSTREAM-TERMINAL-TITLE.md) |
| 18 | The working-directory prompt adapters and the `session.header.cwd` / `agentPreset` projection | `src/cwd-prompt.ts`, `src/preset-choice.ts` | `test/cwd-prompt.test.mjs`, `test/preset-choice.test.mjs` | [UPSTREAM-PROMPT-ADAPTERS.md](UPSTREAM-PROMPT-ADAPTERS.md) |
| 19 | The search tool's argv shape, intercepted so a WSL workspace searches inside the distro | `src/search-exec.ts`, `src/search-route.ts`, `src/search-deny.ts` | `test/search-wiring.test.mjs`, `test/search-route.test.mjs`, `test/search-deny.test.mjs` | [upstream/promotion-map.md](https://github.com/Big-Dao/dsh-plugin-wsl-env/blob/main/docs/upstream/promotion-map.md) |
| 20 | `skill-filesystem` joins the Linux `displayPath` with the host's `path.join` and keeps `customSkillDirs`; `.asar` skill roots are read by host delegation | `src/wsl-filesystem.ts`, `src/paths.ts` | `test/skill-filesystem.test.mjs` (real peers); `probe: skills` | [LIMITATIONS.md](LIMITATIONS.md#bundled-skills) |
| 21 | The worktree service's checkout path is `fs.resolve` → `stat` → `processPath`, compared with a win32 join | `src/worktree-grants.ts` | `test/worktree-grants.test.mjs` | — |
| 22 | `ctx.sandbox.confine` hands the workspace to the distro branch; a refusal rides the upstream `SandboxUnavailableError` template; the git snapshot's private index and object store sit under the host temp root | `src/sandbox-provider.ts`, `src/sandbox-route.ts`, `src/git-route.ts`, `src/git-exec.ts` | `test/sandbox-route.test.mjs`, `test/sandbox-spawn.test.mjs`, `test/git-route.test.mjs`, `test/git-exec.test.mjs`; `probe: sandbox` | [UPSTREAM-SANDBOX-WORLD.md](UPSTREAM-SANDBOX-WORLD.md) |
| 23 | `agent/disposed` releases the session runtime; the measured lines do not dispose an agent when a session view closes | `src/session-runtime.ts`, `src/session-scope.ts`, `src/environment-wsl-core.ts` | `test/session-runtime.test.mjs`, `test/session-scope.test.mjs`, `test/environment-wsl.test.mjs`; `probe: agent-restart` | [UPSTREAM-SESSION-BACKGROUND-KILL.md](https://github.com/Big-Dao/dsh-plugin-wsl-env/blob/main/docs/UPSTREAM-SESSION-BACKGROUND-KILL.md), [UPSTREAM-SESSION-STARTUP.md](UPSTREAM-SESSION-STARTUP.md) |
| 24 | There is no session-notice seam; advisories ride the runtime-context entry | `src/preflight.ts` | `test/preflight.test.mjs` | [UPSTREAM-SESSION-NOTICE.md](UPSTREAM-SESSION-NOTICE.md) |
| 25 | The host's "Open in app" clears `ELECTRON_RUN_AS_NODE` for the editor child | `src/open-in-app.ts` | `test/open-in-app.test.mjs`; `probe: peripheral-routes` | [UPSTREAM-DESKTOP-VERIFY.md](https://github.com/Big-Dao/dsh-plugin-wsl-env/blob/main/docs/UPSTREAM-DESKTOP-VERIFY.md) |
| 26 | Policy Card / `policy-config` writes keep `denyReads`, `socketIsolation` and `interopVisibility` aligned across rows | `src/policy-config.ts`, `src/policy-route.ts` | `test/policy-config.test.mjs`, `test/policy-route.test.mjs`; `probe: peripheral-routes` | — |
| 27 | Mount-time row order: `workspace-files-*`, `file-reference-wsl`, `fs-routing`, then `index` | `src/index.ts`, `src/fs-routing.ts` | `test/mount-contract.test.mjs`, `test/bundle-mount.test.mjs` | — |
| 28 | `agentPresets.list` / `remoteExportList` / `readDocument` / `compositionInventory` return the declared metadata and are plain instance methods the row can wrap; `settings/document-updated` for `agent-preset-registry` makes the client re-read the roster | `src/preset-meta.ts` | `test/preset-meta.test.mjs` | — |
| 29 | `sessionController.agents.resolveAgent` / `resolveObservedAgent` / `presetForObservation` and `agentPresets.presetForSession` / `composedPreset` / `select` compose and record an invalid session's target preset before mount | `src/session-modes.ts`, `src/session-mode-seam.ts`, `src/facade-method-stack.ts` | `doctor: session.mode-seam` (live); `test/session-mode-seam.test.mjs`, `test/session-modes.test.mjs`; `probe: session-mode` | [LIMITATIONS.md](LIMITATIONS.md#layer-b-remote-workspaces); `docs/superpowers/probe-runs/2026-12-24-session-mode-repair.md` |
| 30 | `ToolsService.selectBaseRoot(scope)` returns the scope's base root `{ get, getAll }`, invoked dynamically by `setHosts()` and `selectRoot()` so `run-code-guard` can promote bridged built-ins (`timeline_*`, `terminal_*`, `user_terminal_*`) registered before it loads | `src/run-code-guard.ts`, `src/facade-method-stack.ts` | `test/run-code-guard.test.mjs` (real peers) | — |

## Documented, not detected

- The sidebar terminal font is a DSH user setting (`ui-theme.terminalFontFamily`):
  closed upstream, nothing of this plugin depends on it —
  [UPSTREAM-TERMINAL-FONT.md](https://github.com/Big-Dao/dsh-plugin-wsl-env/blob/main/docs/UPSTREAM-TERMINAL-FONT.md).
- An LSP pair in one execution world: no prototype while the composition does
  not mount LSP — [UPSTREAM-LSP-SEAM.md](UPSTREAM-LSP-SEAM.md).
- The Remote-SSH design inherits these seams and adds its own; it is a plan,
  not a dependency — [REMOTE-SSH-DESIGN.md](https://github.com/Big-Dao/dsh-plugin-wsl-env/blob/main/docs/REMOTE-SSH-DESIGN.md).

## Decision rules

- A new audit lands with a fixture test in
  `test/upstream-contract.test.mjs` that is red on the drift it names, and a
  row here.
- A seam's row is promoted from the second table to the first only with a
  detector that reads the real tree — a mocked test is not a promotion.
- When an audit goes red on the `next` line, the fix is a plugin release that
  updates to the new upstream shape, not a floor bump alone.
