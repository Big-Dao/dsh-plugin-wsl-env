# Configuration stability and migration

[中文](MIGRATION.zh.md)

What a release may change, how a breaking configuration change is announced and
carried, and which gates a release must clear. The version table in
[RELEASING.md](RELEASING.md#1-decide-the-version) is the source for the bump; this
page is the contract those bumps follow.

## The freeze below 1.0

The package is below `1.0.0`, so the on-disk profile format and the peer pins may
still move in a **minor**. Within that freedom:

- **Adding a configuration key is a minor.** The key must have a schema default
  that preserves the previous behavior; a key that changes behavior by existing
  is a major-shaped change and waits.
- **Removing or renaming a key is a major** *or* a minor recorded in the
  CHANGELOG. Invalid row patches stay forbidden: the `preset-wsl` trap refuses a
  root-level `wsl-shell`/`wsl-fs` id patch that the loader would ignore.
- **Changing a key's meaning is a minor with a migration note**, because a profile
  written for the old meaning keeps booting. The note must say what changed, how
  to keep the old posture, and where the behavior differs.
- **Peer compatibility is ranged.** DSH peer dependencies declare a minimum;
  development dependencies are pinned exactly. A new upstream peer line is
  tested by the [peer canary](https://github.com/Big-Dao/dsh-plugin-wsl-env/blob/main/.github/workflows/peer-canary.yml); changes to
  the tested baseline or supported range belong in the release note.
- **Tool names and error codes are API.** `FS_OUTSIDE_DISTRO`,
  `SANDBOX_UNAVAILABLE`, `FS_STALE_VERSION` and the diagnostic scripts
  (`doctor`, `diagnose`, `preset`, `bootstrap`) keep their names and contracts;
  a rename follows the deprecation path below.

## Deprecating a configuration value

1. **Announce it in the release that introduces the deprecation**: a CHANGELOG
   entry and the row in [CONFIGURATION.md](CONFIGURATION.md). The old value keeps
   working for that release.
2. **Keep the old spelling for one minor** when it is unambiguous. When keeping
   it would silently change behavior, refuse it at boot instead and print the
   migration.
3. **Remove it in the next minor** with another CHANGELOG entry. The release note
   names the version where the refusal appeared.

### Case study: `distro: ''` (0.12.0)

`distro: ''` used to mean "WSL's default distro". 0.12.0 made the empty value
mean **auto**: follow the request workdir's UNC distro. A profile that relied on
the old meaning keeps booting, but now behaves differently. The doctor no
longer emits a separate deprecated-key row for this historical case. The
migration:

```yaml
# keep the old posture: every command in WSL's default distro
- id: preset-wsl
  config:
    plugins:
      # … full block; set on both rows …
      - id: wsl-shell
        config:
          distro: default
      - id: wsl-fs
        config:
          distro: default
```

`pnpm run preset --distro default` prints that block for manual merging.
`--out` replaces the whole destination file, including unrelated overrides;
see [CONFIGURATION.md](CONFIGURATION.md#configure-wsl-shell-and-wsl-fs). The CHANGELOG
entry for 0.12.0 states the change; this page is the durable copy. `doctor`
reports the effective distro mode in its host/distro rows, and `--dump-config`
shows the composed value.

## Layer B migration

Layer B (`WSL environment`, preset `wsl-exec-host`) is the default for new
WSL workspaces; Layer A (`WSL environment (legacy)`, preset `wsl`) keeps
serving existing sessions and is the operator's emergency fallback.

- **New workspaces**: the client wraps `workspaces.create`. When `defaultMode`
  is `b` and the official Execution Host bundle is available, adding a WSL
  folder through the normal Add workspace flow creates a Layer B placeholder
  workspace; with `defaultMode: a` or without that bundle it stays Layer A.
- **One-shot startup migration**: at load the plugin waits up to about 15
  seconds for a WSL execution host (it does not wait when the official
  Execution Host bundle is absent), then migrates eligible old Layer A
  workspaces once. Only WSL-related workspaces — those with at least one
  `\\wsl.localhost\...` or `\\wsl$\...` directory resource — enter the
  decision; a workspace with no WSL reference is `notApplicable`, is not
  written to the journal, and is not counted by the doctor or panel. A
  workspace is eligible only when its default environment has exactly one
  directory resource, that path is a WSL UNC directory below the distro root
  with a valid last path segment, the matching `wsl-<distro>` handle is
  registered (matched case-insensitively to the canonical handle; several
  case variants without an exact match are explicitly skipped), and creating
  its placeholder succeeds. WSL-related workspaces that do not qualify are
  recorded as `skipped` or `failed` with their reason and keep their Layer A
  resources; those entries are not retried automatically.
- **Journal and crash resume**: outcomes are written to
  `$DSH_HOME/data/dsh-plugin-wsl-env/workspace-migration.json`. Before calling
  `setResources` to rewrite a default environment, the candidate is durably
  written as `pending` with its `before`, target `after`, `environmentId`,
  `host` and `remoteCwd`; only a successful write changes it to `migrated`,
  and a failure changes it to `failed` while keeping `before`. Startup
  reconciles leftover `pending` entries against the current environment
  resources: reaching `after` promotes the entry to `migrated` and preserves
  the rollback basis; still at `before` or changed resources mark it `failed`
  with a reason; an unreadable environment leaves it `pending` for the next
  start. A new `completedAt` is withheld while any pending entry is unresolved.
  The panel shows pending entries and the doctor warns about them. Manual
  retry/rollback requests go to `workspace-migration-requests.json` in the
  same directory.
- **Existing Layer A sessions stay Layer A**: workspace migration rewrites only
  the default environment's directory resources. It does not change the
  session log, header or `agentPreset`, so an old Layer A session keeps running
  as Layer A; session modes that need repair are handled separately by the
  session-mode repair below. Known side effect: that old session can treat the
  new placeholder directory as an extra directory on its next turn.
- **Session-mode repair runs when a session is opened/resolved**: the
  `session-modes` pre-mount seam decides from the session's **effective/recorded
  preset** (projection, `presetForSession`, header or the default preset), not
  only whether the header is `standard`; the target follows the session
  **cwd**, not the workspace type. When repair is needed it composes the target
  preset before the agent mounts, appends one `agent-preset/selected` after
  resolution, and writes the conversion audit to
  `$DSH_HOME/data/dsh-plugin-wsl-env/session-mode-conversions.json`. The header
  is never rewritten (a pre-WSL `standard` session stays `standard`); the
  session ID, title and history are preserved. Workspace migration and
  rollback themselves do not rewrite sessions.
- **Decision matrix (by session cwd and current effective/recorded preset)**:

| cwd kind | Current preset | Classification and action |
|---|---|---|
| WSL UNC (not in `windowsWorkspaces`) | host | `legacy-wsl-a` → repair to `wsl` (A) |
| WSL UNC (not in `windowsWorkspaces`) | `wsl` (A) | valid `wsl-a`, no conversion |
| WSL UNC (not in `windowsWorkspaces`) | `wsl-exec-host` (B) | `invalid` → repair to `wsl` (A) |
| B placeholder | host | `legacy-wsl-b` → repair to `wsl-exec-host` (B; needs the official bundle, otherwise `failed`) |
| B placeholder | `wsl-exec-host` (B) | valid `wsl-b`, no conversion |
| B placeholder | `wsl` (A) | `invalid` → repair to `wsl-exec-host` (B) |
| `windowsWorkspaces` WSL UNC | host | valid `windows-access`, no conversion |
| `windowsWorkspaces` WSL UNC | `wsl` (A) | valid `wsl-a`, no conversion |
| `windowsWorkspaces` WSL UNC | `wsl-exec-host` (B) | `invalid` → repair to the host preset |
| Windows local (unapproved) | host | valid `windows`, no conversion |
| Windows local (unapproved) | `wsl` or `wsl-exec-host` | `invalid` → repair to the host preset |
| `wslWindowsWorkspaces` Windows path | host | valid `windows`, no conversion |
| `wslWindowsWorkspaces` Windows path | `wsl` (A) | valid `wsl-on-windows`, no conversion |
| `wslWindowsWorkspaces` Windows path | `wsl-exec-host` (B) | `invalid` → repair to `wsl` (A) |
| any cwd | custom/other preset | valid `other`, no repair |
| unknown cwd or preset | — | `unknown`, no repair |

  `host` is the host default preset (usually `standard`). The matrix applies
  with `policyAvailable: true` and `repairLegacySessions: true`; when the policy
  is missing, the snapshot does not promise A/host repairs that depend on it
  (such decisions may show `unknown`), automatic repair does not run, and the
  explicit POST answers `POLICY_UNAVAILABLE`; with the kill switch, entries
  that still need repair show `pending` (or `failed` when the target is
  unavailable) and the explicit POST answers `AUTO_REPAIR_DISABLED`.
  B-placeholder detection matches the segment sequence
  `\data\client-ui-exec-host\workspaces\<16-hex>\<name>` anywhere in the path
  (case-insensitive,
  slash-normalized, any root). A custom `remoteWorkspaceStore` outside that
  layout is outside the contract; see
  [LIMITATIONS.md](LIMITATIONS.md#layer-b-remote-workspaces). A repair whose
  target is B (`wsl-exec-host`) runs only when the official Execution Host
  bundle is available; otherwise the entry is `failed`.
- **A/B mismatch is marked, not converted**: a valid A session (`wsl`) in a
  B-typed workspace, or a valid B session (`wsl-exec-host`) in an A-typed
  workspace, keeps its preset; the snapshot reports `mismatch: true` and the
  client shows the A/B mismatch visibly in the session-header badge and
  current-session banner and exposes it on the sidebar row through its
  accessible label/tooltip. The workspace type is not a repair input; repair
  follows only the session cwd and current preset (matrix above).
- **Not rewritten automatically**: running turns; unavailable targets (the
  target preset is missing, or B lacks the official bundle); custom/other
  presets; `repairLegacySessions: false`. That switch disables both automatic
  repair and the explicit repair POST (`AUTO_REPAIR_DISABLED`).
- **Status, retry and rollback**: the WSL Environment panel's migration card
  shows migrated/skipped/failed/pending counts and reasons, offers rollback
  for `migrated`, retry for `skipped`/`failed`, and "Migrate again" for
  `rolledBack`; without the official bundle the card still reads status and
  shows guidance to enable the bundle, rollback stays available, queued
  rollback requests are still consumed, and queued retry requests stay queued
  for a later start; `dsh-wsl-migrate list`
  prints the journal, and `dsh-wsl-migrate retry <workspaceId>` /
  `dsh-wsl-migrate rollback <workspaceId>` only queue a request that takes
  effect on the next DeepSeek Harness start. The same operations are exposed as
  `GET /api/wsl-env/migrations`, `POST /api/wsl-env/migrations/retry` and
  `POST /api/wsl-env/migrations/rollback`; a retry that finds no ready WSL host
  within its wait answers 503 with the stable code `WORKSPACE_MIGRATION_BUSY`;
  a retry without the official bundle answers 503 with the stable code
  `WORKSPACE_MIGRATION_BUNDLE_UNAVAILABLE` and does not silently drop a queued
  request.
  Rollback restores only the original default-environment directory resources
  and leaves the placeholder marker and directory in the store.
- **Opting out**: `autoMigrate: false` disables the automatic batch migration
  while new workspaces still use Layer B; `defaultMode: a` is the operator's
  emergency fallback and disables both transparent conversion and automatic
  migration. Manual retry and rollback from the panel or CLI remain available.

## Gates a release must clear

| Gate | How | Runs where |
|---|---|---|
| Config docs and CHANGELOG current | review the diff; `lint:links` covers cross-references | CI |
| `pnpm test` | style, links, requirement citations, doc consistency, syntax, build freshness, tsc, and the unit files | CI (Node 22/24, Ubuntu + Windows) |
| `pnpm run test:coverage` | lines 85 / branches 84 / functions 70 | CI (Node 24, Ubuntu) |
| `pnpm run test:browser` | the plugin web bundle in headless Chromium (layout, clicks, badge timing, remote-workspace display adapters, mapped-drive previews) plus V8 line/function coverage floors for every `client/*.js`; install Chromium once | CI (`browser` job, Ubuntu) and the release `Gates` |
| Peer line tested | floor `>=0.4.1-alpha.2`; the `peer-canary` workflow resolves `next` and runs the scratch upgrade | CI schedule/manual |
| Packed install/upgrade/uninstall + boot | `pnpm run e2e:install` (temp `DSH_HOME`, 0.17.1 → current over the peer raise, marker; newest published stable → current, then a boot-time probe asserts all three takeovers are this plugin's classes; **host-stopped path, not the HMR update**) | hosted (Cloud Gate `release gates` step, 2026-11-30) and local (13/13 on 2026-11-17 with the boot leg; the origin moved 0.11.0 → 0.17.1 because dsh 0.2.2-rc.1 rightly rejects the exact-pin era) |
| Bundle disable then re-enable (same-name deferred takeover) | `test/bundle-toggle.test.mjs` runs on every `pnpm test`: binds the takeover matrix to the `disabled: true` rows in `cordis.patch.yml`, verifies deferred takeover for all 6 replacements on real Cordis `Context` instances, and runs a 32-row mount → simulated layer removal (upstream stubs back on names) → re-enable cycle on real `Loader`/`Include` asserting all `requiredIds` are `ACTIVE` (release-ordered upstream stubs, not real `pluginManager.setBundleEnabled`) | Local and CI on every PR/push (unit legs) |

> Real toggle note (2027-01-02 measurement; evidence in [UPSTREAM-SERVICE-SWAP.md](UPSTREAM-SERVICE-SWAP.md) addendum): calling `pluginManager.setBundleEnabled(name, false)` removes our patch layer and re-activates upstream local rows. Upstream local rows do not defer `provide` under Cordis 4.1+ drain semantics. With a session-holding probe in CI (run 53269067422), disable did not settle within 360s; in isolated runs without held dependents, disable returned `operation-error` in ~1.2–1.8s (three upstream rows failed on names still held by WSL rows), and immediate re-enable returned applied with every WSL provider restored. Blocking CI therefore does not gate on the live disable leg.
| HMR update path (running profile) | install the previous published version in a temp `DSH_HOME`, start the host with a live session, upgrade to the candidate through the plugin manager; assert `application: applied` and no rollback, and after a restart that `subprocess`/`fs`/`directoryPicker` are served by this plugin's classes (the update itself may land deferred, with `providers.takeover` a warn) | hosted (Cloud Gate `release gates` step, 2026-11-30); **passed on 2026-11-17** with a throwaway `DSH_HOME` (web template; HMR and plugin-manager rows present), 0.26.1 from the registry, a live `standard` session, and `updateBundle` to `0.26.3-rc.0`: `application: applied`, `changed: true`, `restore: null`, and after a restart all three services were this plugin's classes. The run used the headless web composition, not the desktop GUI. The same harness with a Git-pinned dependency lost the bundle from `dsh.profile.bundles` (a separate Git-install finding, not the registry path); **rechecked on 0.2.2-rc.5 on 2026-11-19 with the same commit pair and it no longer reproduces** — the selection is written back after remove and all three services stay this plugin's classes after a restart (record: docs/superpowers/probe-runs/2026-11-19-hmr-gate-rc5.md). Record: docs/superpowers/probe-runs/2026-11-17-hmr-gate.md; repeatable gate: `test/probe/hmr-gate.sh` (own `DSH_HOME`, needs GitHub access) |
| Session-scoped sandbox (ADR 0001) | `pnpm run probe:session-sandbox` from a real WSL terminal (systemd user manager; not inside DSH, not in the closed-app suite) | hosted (Cloud Gate `release gates` step, 2026-11-30) and manual; **11 passed / 0 failed / 0 skipped on 2026-11-17** — run in a fresh WSL session (`wsl.exe -d ubuntu --exec`), which sees systemd as PID 1; the probe asserts manager reachability, linger, transient-scope lifetime, `/tmp` sharing and `--unshare-pid`. **Re-run on 2026-12-18 as the ordinary user `andy` (non-root, the unproven path of #88) outside the DSH sandbox: 11 passed / 0 failed / 0 skipped**, with `probe:sandbox` 42/42 in the same round (record: docs/superpowers/probe-runs/2026-12-18-non-root-probes.md) |
| Real-machine probe suite | `pnpm run probe:all-closed` (detached local runner) or `test/probe/run-all-when-closed.sh --include-fs --wait-only` (manual-close compatibility) | Local and hosted runs are both supported. The local default closes ordinary Harness processes, refuses stale `--profile wslfs` probe instances, and runs every base-suite probe; on 2026-12-20 that was 22 probes (23 with `run.sh` under `--include-fs`). Historical evidence: 15/15 on 2026-10-31 and 2026-11-05, grew to 17 probes and passed locally in November, and added `auto-preset.sh` and `cache-write.sh`. GitHub-hosted `windows-latest` run [44850105713](https://github.com/Big-Dao/dsh-plugin-wsl-env/actions/runs/44850105713) first produced verifiable hosted FULL PASS evidence: 19 PASS, 0 FAIL/SKIP/NOT RUN. |
| Clean Win11 + Ubuntu first run ≤ 5 min | `scripts/win11-vm/` (Hyper-V + PowerShell Direct): `New-CleanWin11Vm.ps1` builds the machine, `Measure-FirstRun.ps1` collects the report into `docs/performance/first-run-clean-vm.json`; the clock stops at doctor `ready`, short of the first model command, which needs a credential | **harness ready (2026-12-08), no VM run recorded yet**; the row becomes a measurement the day a JSON lands |
| aarch64 executed | the native 18-check suite under qemu in CI | **run in CI** (physical aarch64 WSL is out of scope; see COMPATIBILITY.md) |
| Security statement review | the five-point list in [RELEASING.md](RELEASING.md#security-statement-review): `enforcement` still `partial` in code and prose; isolation claims match the latest `probe:sandbox` run; the `denyReads` residuals stay in LIMITATIONS; confinement keys stay synchronized across rows; SECURITY's supported-version row names the release | manual, every release; `lint:docs` R10 guards the overclaim phrases |
| No open P0 bug for 30 days | issue tracker | time-based; cannot be asserted from a checkout |

Current browser coverage baseline (2026-12-24): `pnpm run test:browser` still
exits 1 because three untouched pre-existing client files remain below their
existing floors (`client/access-prompt.js`, `client/remote-workspace-display.js`,
`client/windows-paths.js`); the client files added or modified by the
session-mode work meet their floors, and no floor was lowered. This is a
pre-existing baseline, not a regression from this change; record:
`docs/superpowers/probe-runs/2026-12-24-session-mode-repair.md`.

The clean-machine first-run timing and the 30-day P0 window stay unrun until
someone measures them; aarch64 qemu is a CI gate. A release note must not
claim an unrun row, and [ROADMAP-1.0.md](https://github.com/Big-Dao/dsh-plugin-wsl-env/blob/main/docs/ROADMAP-1.0.md#wsl-304--10-readiness)
tracks the 1.0 leftovers. A release that skips the remaining manual rows still
ships through the tag workflow, but its notes say which gates were executed.

## Verifying a migration locally

```bash
pnpm run preset --distro default --check <profile>/cordis.patch.yml  # no nested-row trap
pnpm run doctor --json                                               # effective environment facts
pnpm run e2e:install                                                 # packed install/upgrade/uninstall chain
```

The desktop app has no `dsh` command; the composed state is the profile's
`package.json` and `cordis.patch.yml`, read directly.

A profile that fails to boot after a migration should name the remedy in the
error; if it does not, that is a bug — report it with the `doctor --json` output.
