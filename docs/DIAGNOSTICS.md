# Diagnostics: the doctor and the error-code map

[中文](DIAGNOSTICS.zh.md)

Every refusal this plugin produces is named. This page is the map between
those names and the doctor: for each error code, whether the `doctor`
(`pnpm run doctor`, or `node scripts/doctor.mjs --json`) covers its
precondition, and which check id answers for it. The authoritative meaning
and remedy of each code live in [ARCHITECTURE.md](ARCHITECTURE.md#error-codes);
this page adds the diagnostics dimension and the verdict contract.

## The doctor's verdict

`doctor --json` (schemaVersion 2) ends in `verdict: "ready" | "blocked"`
with the blocking ids in `blockers`, and a per-distro breakdown in
`distroVerdicts`. The blocking rule has one invariant: **a `fail` blocks** —
config-awareness lives in the statuses (a missing systemd only fails under
`sessionSandbox: true`; `auto` names its per-command fallback and `false`
names the opt-out, both as warnings), so the verdict answers under the
**effective configuration** — the profile layers the app loads, overlaid on
the shipped preset — not the shipped defaults. The `config.effective` check
reports what was read and from where.

`verdict: ready` means every check this run covered passed in the target The human-readable output follows a READY verdict with one line asking for feedback (the repository link — text only, **no telemetry**); a BLOCKED verdict does not print it, because that run has fixes to apply.
distro(s) under the expected scope; it is not a promise about a later
command. The smoke legs (`functional.exec`,
`functional.sandbox`, `functional.fs`) prove the chain itself — frame I/O,
the confined fence, the batched substrate — not just the prerequisites.
`functional.exec` / `functional.fs` run the shell agent; when `auto` or
`native` selects the native binary, `functional.native` runs the same EXEC and
FSB chain over it. The shell agent is then the fallback, so its failures are
warnings and name their cause (a BusyBox distro without GNU `find` reports
`find: unrecognized: -printf` and the `findutils` remedy) — unless the shell
agent is the configured backend, or neither backend answers, where the leg
blocks. A leg whose prerequisite failed reports `skipped` with the blocker
named; `skipped` never blocks. A read the transport could not vouch for — `wsl.exe`
timed out or wedged mid-probe, common when several distros are probed
concurrently and one of them is cold-booting — reports `unknown` after one
automatic retry, names the flake in its detail, and never blocks or feeds a
config verdict: a flaked read of `/etc/wsl.conf` says the read failed, never
that the file is broken. Rerun the doctor for a clean answer.

The `config.migration` check reads the one-shot Layer B migration journal at
`$DSH_HOME/data/dsh-plugin-wsl-env/workspace-migration.json`. It reports
`info` when no journal exists, `warn` when the journal is unreadable or any
workspace is `skipped`, `failed`, or an unresolved `pending`, and `ok`
otherwise; the detail carries the migrated/skipped/failed/rolled-back counts
(plus a `pending` count when any exists) and up to three skipped, failed or
pending workspace reasons. Its remedy points to the WSL Environment panel and
`dsh-wsl-migrate retry <workspaceId>`. The migration runs automatically once at
startup and does not retry skipped or failed workspaces by itself; see
[MIGRATION.md](MIGRATION.md#layer-b-migration).

`--fix` ends in a re-verified report: every fix is followed by a fresh probe
of what it claims to have fixed, the affected checks carry the after state,
and the verdict is recomputed — `ready`, or the remaining blockers. The
recheck takes the same flake retry as every other read, and a recheck that
still does not answer makes the `fix.*` row `unknown` (an empty read is no
longer counted as "0 stale scopes" or "0 invalid cache entries");
`runtime.scopes` is `unknown` too, while `agent.cache` keeps its
before-the-fix verdict until a read answers. A failed fix quotes the tail of
the command's output in its `fix.*` row (the doctor prints none of it
elsewhere). The handshake probe waits 15 s for a HELLO and retries a
transport flake once (a timeout or wsl.exe's own error); a deterministic
failure is answered at once. The
plugin-owned state is repaired automatically: the stale-scope sweep and a
purge of the agent cache when an entry is not executable (the handshake is
re-probed after the purge). `--fix-owned` narrows a repair to exactly those two
and cannot be combined with `--install` or `--install-only`. `--install-only`
installs only the bubblewrap package with root privileges, skipping the
other packages, `session.linger`, Windows git `safe.directory` and the
scope/cache sweeps (the sidebar install action uses this narrow mode).
Remedies that rewrite user- or
distro-owned files (`.wslconfig`,
`/etc/wsl.conf`, a WSL1 conversion, installing a distro) are never automated;
the remedy text says so.

`--bundle <path>` writes a local JSON file (report + versions + effective
configuration) for a setup report; `--redact` replaces home and DSH paths
with `<redacted-*>` placeholders. The bundle contains no file contents, no
environment variables, and no telemetry. The note that it was written and the
confirmation prompts go to stderr; with `--json`, stdout is the report alone.

## The surfaces

The doctor answers through three surfaces with one report; the sidebar's
**WSL environment** panel renders the quick digest and a full read-only report
over its own route. Only after a full report identifies repairable plugin-owned
state can the user separately trigger `--fix-owned`. The same panel's **Plugin
version** card is separate from the doctor: it reads the
installed/running plugin versions and offers the one-click upgrade through the
host plugin manager ([CONFIGURATION](CONFIGURATION.md), `wsl-plugin-update`).

- **The standalone CLI** — `node scripts/doctor.mjs [distro] [--all] [--json] [--quick] [--sections host,sandbox,session,conf,net,agent] [--probe-timeout <ms>] [--wsl <path>] [--cmd <path>] [--fix] [--fix-owned] [--install] [--install-only] [--yes] [--read-only] [--bundle <path>] [--redact] [--locale <tag>]`
  (the same line `--help` prints).
  The authoritative surface: it loads **no peer dependency and no host
  service**, so it still starts when the plugin's own runtime is the thing
  that is broken. Only pure, peer-free `lib/` modules are imported; the one
  helper that used to live behind a peer-tainted module (`lib/index.js`) is
  inlined and drift-pinned against the lib export by `test/doctor.test.mjs`.
  The in-distro reads go out as composed batches: the pure reads in one
  `wsl.exe`, the systemd-class commands in a small batch of their own, each
  under its own `timeout` — a distro's probes drop from a dozen-plus spawns
  to about 2 in the quick profile and 8 in a full run. The fix rechecks (the
  scope sweep, the cache purge, the bwrap install) keep their standalone
  probes, so a hung command costs its own slice. `--probe-timeout <ms>`
  bounds one batch probe's deadline (the shared 60 s default stands without
  it); a deadline hit is a transport flake, retried once after the 2 s settle,
  so the worst path is `2T + 2s`.
  Exit 0 = `ready`, 1 = `blocked`, 2 = refused
  (`--read-only` with `--fix`/`--install`/`--install-only`, `--fix-owned` with
  `--install`/`--install-only`, or `--fix` on a scoped run).
- **The `/wsl-doctor` UI command** — typing
  `/wsl-doctor [quick|full|<section>] [--distro <name>]` in the composer — the commands
  registry executes it host-side, the handler spawns the standalone CLI, and
  the itemized report renders detached from model history (no model turn, no
  tokens). The **Settings → WSL Environment** page runs the same quick
  check per distro through the authenticated status route, showing a badge with
  numbered failing items and warnings. Every row offers **快速检查** (the quick
  doctor scope) and **完整诊断** (the full doctor, read-only). When that report
  finds repairable plugin-owned state — stale scopes or a broken agent cache —
  the row separately offers **修复插件状态**. It uses `--fix-owned` and
  answers with before → after repair rows; it never installs packages or
  rewrites user configuration. Actions can be run again after a result. The row also states when the check ran, its source
  (manual or the page-load background refresh), and how its results landed —
  per-status totals and per-section tallies. Each checked row expands to the
  full list of checks that run executed, grouped by section with each status
  and its evidence; the catalog rows a quick run never touched are counted
  (`N more in the full run`), not listed as results. The last result is stored locally
  (`$DSH_HOME/cache/dsh-plugin-wsl-env/status.json`, falling back to `~/.dsh`)
  so a reload still shows it; a background refresh runs only for distros that
  are already up and is always a quick check — it never replaces a full
  diagnosis or a repair result — and a failed one replaces the stored quick
  result as observed. Requests for the same distro and mode while one is
  running share that run, and **刷新** is disabled while any check is in flight.
  Each checked row offers **清除** and the card offers **清除全部**; both
  `DELETE` the same route, dropping the local store without starting a doctor
  run or enumerating a distro. Manual warnings keep their remedies. Without a command adapter (headless, ACP) the row is a no-op and
  the CLI is the surface. Without `--distro` the handler names the distro from
  the session's live working directory (the agent-scoped `workingDirectory`
  service first, then the Session header's `cwd`); when neither yields a WSL
  UNC path the CLI's effective configuration decides, and the shipped `auto`
  probes **every** installed distro — a sweep that costs minutes on a machine
  with several (a scoped quick run is seconds). The handler therefore bounds
  the subprocess (120 s when it has a distro, 60 s when the configuration has
  to choose, both below the command dispatcher's own deadline) and passes
  `--probe-timeout` so that `2T + 2s` stays below the budget — a stuck probe
  settles into its own `unknown` verdict instead of vanishing under the outer
  kill — so a stalled or
  unscoped run settles with a message naming the target it examined and how to
  narrow it.
- **The `wsl_doctor` model tool** — in-process via `doctorReport()`, so the
  live resident's state merges in. The collection is asynchronous: the doctor
  subprocess never blocks the Host, the tool call's cancellation kills it, and
  a two-minute deadline plus a bounded drain window settle a run whose child
  never reports. This is the only surface that depends on the model path; use
  the command or the CLI when the plugin's runtime itself is under suspicion.

The panel follows the app language in two layers. The panel's own chrome reads the
active language through the client `locale` service and re-renders immediately on a
switch. The doctor's titles/details/remedies are localized **at the source**: the
status route passes the active language as `--locale`, and the doctor renders the
English output into that language through a paired catalog
(`locale/doctor/checks.json` — an English match pattern plus its Chinese render,
with `{param}` holes capturing the dynamic values); the panel displays the result
directly. Commands, paths, and config key names (such as `wsl.exe`,
`socketIsolation`, `~/.local/lib/dsh-wsl/agent`) stay verbatim inside the translation;
an output no pattern matches falls back to English, so a call-site wording change
degrades to English rather than to a wrong translation. The model-tool path passes
no `--locale` and stays English. Chinese and English ship; any other language falls
back to English. After a language switch a cached result keeps its check-time
language until a re-check produces a fresh one. For understandability, the expanded
check details are a compact aligned table grouped by section (status · check ·
result/remedy), one row per check with a localized title (instead of a bare id), the
one-line explanation on hover, a localized tooltip on each status mark, and
fail/warn rows tinted by color.

The quick profile carries the optional-tool probe (`tools.rg`, `tools.git`,
`tools.inotifywait`; `rg` also probes `rg --version`, reporting `warn` when it
is missing or older than 14.0.0 and naming the pinned ripgrep 1.18.0 that the
Layer B daemon bootstraps on demand, `bootstrapRipgrep: false` to require the
distro `rg`, while Layer A still calls the distro `rg` directly), the
`tools.node` compatibility check
(`^24.22.3 || >=26.13.1` for headless DSH daemon mode: `info` when absent, `warn`
when an unsupported version is installed; both name the managed Node 24.22.3
bootstrap that `environment-wsl` performs on demand, and `bootstrapNode: false`
as the way to require the distro binary), and `git.credentials` (checks whether
a distro Git credential helper pointing to a Windows `.exe` / `/mnt/...` binary
is unreachable under confined interop/socket settings or whether `~/.ssh` is
hidden by `denyReads`: `warn`/`ok`/`info`) in one combined spawn, so a missing
`rg`, mismatched `node`, or conflicting Git credential helper is visible in the
panel before the model's first `grep`/`glob`, `git push`, or daemon launch;
those ids live in the `host` section, and the quick scope covers them.
When `--fix` runs without `--fix-owned`, confirmed reversible system fixes also
cover `fix.linger` (`loginctl enable-linger` when systemd is PID 1) alongside
`fix.git-trust`.

Two checks are surface-dependent by construction: `session.preset-seam` reports
whether `auto-preset` could wrap the host's `agents.createSession`, and
`session.mode-seam` reports whether `session-modes` has wrapped
`agents.resolveAgent`, `resolveObservedAgent` and `presetForObservation`. Both
are host-process state, so the standalone CLI cannot see them; the command, the
panel and the model tool merge the rows in. A missing row in a CLI report means
"not observable from a subprocess", not "the seam is fine".

`peers.versions` is surface-dependent for the same reason: it asks which peer
copies this process loads. The host runtime projects a linked plugin's declared
peers onto the installation's single copies, so the same plugin can load the
app's versions while a separate Node process resolves something else. Before
the check learned the plugin's peer position, the standalone CLI's native
lookup walked past the mirror into an older `node_modules` above it — the tree
an earlier harness installation left behind — and compared that tree's
versions. It now stops at the first position that declares the peer (the
plugin's own), counts the copy there, and reports every other peer as
unchecked, never as a failure. The in-app surfaces (panel, `/wsl-doctor`,
`wsl_doctor`) instead hand the versions this process resolved to the doctor
child in `DSH_WSL_DOCTOR_PEERS`. A present variable is authoritative even when
the map is partial or empty: the peers it omits could not be resolved by the
host, so they are unchecked rather than looked up again in the plugin's
physical tree.

### Effective providers (in-app only)

The three root-plane takeovers (`subprocess`, `fs`, `directoryPicker`) can fail
to activate on a live recomposition — a HMR plugin upgrade is the common case
([UPSTREAM-SERVICE-SWAP.md](UPSTREAM-SERVICE-SWAP.md)). The standalone CLI runs
in its own process and cannot see them, so the in-app surfaces (the `wsl_doctor`
tool, `/wsl-doctor`, and the Settings → WSL Environment page) append `providers.takeover`: it
names the class serving each service. `ok` means this plugin's providers serve
all three; `warn` names the shipped provider still in place and carries the
restart remedy. A deferred takeover — the plugin's row waiting for an outgoing
provision to release (`src/service-takeover.ts`) — is exactly this warning, and
it clears by itself when the old provider drains; if it persists, restarting
the app applies the takeover. A context that cannot see any of the three (a
preset realm, the standalone run) adds no row.

### Environment registry (in-app only)

The shipped `ctx.execHosts` transports are not sandboxes: a function's fs
and exec use the execution process's own permissions (upstream
`docs/subsystems/exec-host.md`). A composition that mounts the registry
while a WSL session is active — and this plugin registers no confined WSL
transport yet — lets tool I/O bypass the bwrap fence. The standalone CLI cannot
see services, so the in-app surfaces append `environment.unconfined`: `warn`
means the registry is mounted and unconfined, the detail states the bypass
risk, and the remedy names removing that bundle or waiting for the confined
environment-wsl transport. No row appears when the registry is absent or the
context cannot observe services.

### Execution-host tool surface (in-app only)

When a Session has selected a confined WSL execution host, `wsl_doctor` also
checks the registered tool set as that Session's Agent sees it. The
`exec-host.tool-surface` (`warn`) row names every registered tool that omits
`ToolDefinition.host`, all of which will fail with `HOST_UNSUPPORTED` under that
selection: the built-in local-only tools (`document_*`, `present`, `lsp`,
`pwsh`, `load_workspace_dependencies`, less the ones this plugin bridges to
`host: 'independent'`) and any other tool, third-party or built-in. It also
lists the remedies: switch the Session to the local host, use the
`preset-wsl` Layer A path for those tools, or declare
`host: 'independent' | 'bound' | 'explicit'` on a tool from a plugin you
maintain. When `run_code` is registered and a confined WSL host is selected
and `ptc-runtime-wsl` is not active, `exec-host.ptc-runtime` (`warn`) adds
that upstream declares the tool host-bound while its program body would run
in the Host runtime and its nested tool calls target the execution host, so
`run-code-guard` fails closed for WSL execution-host Sessions; the remedies
are `bash` inside the distro, switching to the local host or `preset-wsl`
(Layer A), or mounting `ptc-runtime-wsl`. While `ptc-runtime-wsl` is active
the row is absent, since `run_code` then runs inside the distro. The tool-surface row is absent when no WSL host is selected or the tool set
contains only host-bound/independent/explicit tools. `wsl_doctor` also resolves the
distro from that selected host when the local workspace is not a WSL path: the
default `wsl-<distro>` handle or the host's display name supplies it, and a
custom label that cannot name a distro still asks for an explicit `distro`.
See [EXEC-HOST-TOOLS.md](EXEC-HOST-TOOLS.md).

## The map

Class legend:

- **environment** — a machine state the doctor probes; `doctor` green covers
  it.
- **policy** — a per-call decision (the sandbox fence, the distro fence);
  the doctor proves the fence's shape, the call decides the case.
- **data** — caller- or data-transient; no machine precondition exists, so
  no doctor check claims it.

| Code | Class | Doctor checks | In one line |
|---|---|---|---|
| `SANDBOX_UNAVAILABLE` | environment | `sandbox.bwrap`, `sandbox.bwrap-usable`, `sandbox.deny-reads` (probe failure/short output), `functional.sandbox` | the requested confinement cannot be enforced: no usable bubblewrap, a configured `socketIsolation` probe could not answer, or a configured `denyReads` list could not be resolved — the distro's path facts cannot be read, or come back with a line count that does not match the entries; repair the distro access, or clear `denyReads` |
| `FS_SANDBOX_DENIED` | policy | `functional.sandbox` (the fence shape) | the file-effect policy refused the write, or the kernel refused it at the resident's profile |
| `SANDBOX_INVALID_ROOT` | configuration | `sandbox.grants` (the `writableRoots` shape and per-distro physical directory), `sandbox.deny-reads` (list syntax, refused entries, and `writableRoots` overlap; `additionalWritableRoots` and workspace physical checks still run on use) | an extra writable root is malformed, names another world, or fails the physical-directory check; or the `denyReads` list conflicts with the workspace or a `writableRoots` entry — that path lies inside a listed path; or an entry of the list is refused by the probe — its physical path lies on a case-insensitive file system (another letter case is the same file), or the distro cannot run that check. A malformed list entry (a UNC, drive or relative path) fails row startup and is flagged by the `doctor` check. Writable roots are resolved per distro (`writableRootsByDistro` overrides the shared `writableRoots`); a distro missing one of its granted roots makes the `doctor`'s `sandbox.grants` a blocker (verdict `blocked`) |
| `FS_OUTSIDE_DISTRO` | policy | `config.effective` (the effective `distro`) | the path names another distro's share while the fence is pinned, or the mutation's policy workspace belongs to another distro |
| `FS_READ_DENIED` | policy | — (decided per call by physical path; three-row sync and prerequisites live in `sandbox.deny-reads`) | the path is hidden by the `denyReads` list: an operator's configuration choice, decided per call by physical path, beyond the doctor's verdict; the meaning and the remedy are in [ARCHITECTURE.md](ARCHITECTURE.md#error-codes) |
| `FS_PERMISSION_DENIED` | data | — | the distro refused ordinary POSIX permissions (`EACCES`/`EPERM`, distinct from a sandbox read-only-bind `FS_SANDBOX_DENIED`) |
| `FS_IO_ERROR` | environment | `distro.reachable`, `distro.disk`, `host.disk`, `agent.handshake`, `agent.home-writable`, `functional.exec`, `functional.fs` | the catch-all: an agent outage, a wedged distro, a full disk, an unmappable path |
| `FS_NOT_FOUND` | data | — | the path does not exist — the ordinary answer |
| `FS_NOT_REGULAR_FILE` | data | — | a directory, symlink or device where a regular file is required |
| `FS_NOT_DIRECTORY` | data | — | a list was asked of a non-directory |
| `FS_NOT_TEXT` | data | — | the content is not UTF-8 text |
| `FS_TOO_LARGE` | data | — | the content exceeds the caller's byte cap |
| `FS_ABORTED` | data | — | the caller's own signal cancelled the call |
| `FS_NOT_OBSERVED` | data | — | a guarded create targeted a file that existed unread |
| `FS_STALE_VERSION` | data | — | the caller's version is stale; re-read and retry |
| `FS_EDIT_NOT_FOUND` | data | — | the literal edit matched nothing |
| `FS_AMBIGUOUS_EDIT` | data | — | the literal edit matched more than once |
| `FS_PATCH_MISMATCH` | data | — | the hunks no longer match the file; rebuild them |
| `FS_SAME_TARGET` | data | — | a move whose source and destination are the same file |
| `AgentUnavailableError` | environment | `agent.handshake`, `agent.native`, `agent.cache`, `agent.home-writable`, `functional.exec`, `functional.native` | the execution layer's revival budget is spent; the named state says so |

The agent's structured FS reasons (`notfound`, `notdir`, `perm`, `loop`,
`stale`, `io`) map onto the codes above at `lib/fsio-agent.js`; the wire
dialect itself is [AGENT-PROTOCOL-V7.md](AGENT-PROTOCOL-V7.md).

## Session-mode repair

The `wsl-session-modes` row classifies every visible workspace (A/B/Windows/mixed) and session (A/B, pre-WSL legacy, needs repair, Windows access, WSL-on-Windows, Windows local, other, unknown), and repairs an invalid mode when the session is opened/resolved: it decides from the session's effective/recorded preset (projection, `presetForSession`, header or the default preset) and cwd, not only whether the header is `standard`. When repair is needed it composes the target before the agent mounts: pre-WSL host sessions go to A/B by cwd; invalid known A/B modes are corrected by cwd; `windowsWorkspaces`/`wslWindowsWorkspaces` keep host/A sessions and repair B to the host preset/A. A valid A/B session (including one mismatched with its workspace type) is not converted and is only reflected by the snapshot `mismatch` and UI markers. The snapshot (`GET /api/wsl-env/session-modes`, fields in [API.md](API.md#session-and-workspace-modes)) exposes each session's `repair` provenance (`needed`, `target`, `targetAvailable`, `state`, `from`/`at`/`reason`) and `repairSeam`; the UI markers and troubleshooting read from it. `repair.targetAvailable` is current availability for `pending`/`failed`, a synthesized `true` derived from the converted audit entry for `converted` (reflecting conversion-time availability and not rechecked, so it stays `true` if the target later disappears; it is not stored in the audit), and `false` for `none`.

The conversion audit lives at `$DSH_HOME/data/dsh-plugin-wsl-env/session-mode-conversions.json` (`version` 1; per session ID it records `fromPreset?`, `toPreset`, `mode` (`wsl-a`/`wsl-b`/`host`), `state` (`converted`/`failed`), `reason?`, `updatedAt`; written atomically). An unsupported version or unreadable file is treated as no audit. If a conversion succeeds but the audit cannot be written, the log carries a warning and the snapshot cannot show the `converted` provenance (the session is already valid and no longer needs repair).

The `session.mode-seam` check is appended by the in-app surfaces: active → ok, inactive → warn (with the remedy to update the plugin/host and restart), unknown → info; the standalone CLI cannot see the seam inside the host process, and a missing row does not mean the seam is fine.

### Common failures

| Observation | Meaning | Action |
|---|---|---|
| `repairSeam.state` is `inactive`; doctor `session.mode-seam` is warn | The host's `sessionController.agents` exposes no `resolveAgent`/`resolveObservedAgent`/`presetForObservation`, wrapping failed, or the `session-modes` row was disposed | Update the plugin/host so the seam exists, then restart; the repair POST answers `SEAM_UNAVAILABLE` |
| `repairSeam.state` is `unknown`; doctor is info | The `session-modes` row has not mounted in this process | Confirm the profile loads the plugin row; not seeing it from the standalone CLI is expected |
| `policyAvailable: false` | The `wslAccessPolicy` service (provided by `auto-preset`) is unavailable, so access exceptions and the host preset cannot be decided | Restore the `auto-preset` row and restart; the repair POST answers `POLICY_UNAVAILABLE` and repairs that need the policy do not happen |
| `repair.targetAvailable: false` or `repair.state: failed` | The target preset is missing, or B is unavailable because the official Execution Host bundle is not enabled; `reason` names the cause (for example `B unavailable: official Execution Host bundle is not enabled`) | Enable the official bundle or load the target preset; the repair POST answers `TARGET_UNAVAILABLE` |
| The repair POST answers `RUNNING` (409) | The session has an open turn; the repair does not switch a running turn | Reopen or retry after the turn ends |
| `autoRepair: false`; the repair POST answers `AUTO_REPAIR_DISABLED` | `repairLegacySessions: false` (kill switch; disables both automatic repair and the explicit repair POST) | Restore `true` and restart; meanwhile sessions needing repair show pending/auto-repair-off hints |
| The repair POST answers `SESSION_NOT_FOUND`, `RESOLVE_FAILED` or `REPAIR_FAILED` | The session does not exist, resolution failed or returned no header, or it still needs repair after resolution | Check that the session still exists, the target preset, and the host logs |
| The session is valid but `repair.state` is `none` with no "legacy converted" provenance | The conversion audit is missing or could not be written (the log has a `session-modes` warning) | Check the directory and permissions of `$DSH_HOME/data/dsh-plugin-wsl-env/session-mode-conversions.json`; an already valid session is not repaired again |

## When the doctor is green but a call still fails

That is the **policy** and **data** classes doing their jobs: a refusal the
doctor cannot predict because it depends on the call, not the machine. A
configured `socketIsolation` probe failure is an environment refusal the
doctor does not preflight: the command names the stance and the remedy, and
`pnpm run probe:sandbox` is the verification. A configured `denyReads` list is preflighted by `sandbox.deny-reads` for three-row parity, command-plane prerequisites, probe reachability, and case-insensitive mount refusals, warning about potential `SANDBOX_UNAVAILABLE` / `SANDBOX_INVALID_ROOT` failures; because those checks warn without blocking startup (and a path can still be swapped for a `/mnt` symlink after the 60 s TTL cache expires, or a session workspace can lie inside a listed directory), confined commands still fail closed at runtime with the named remedy. Beyond those cases, a call that fails repeatedly with an **environment**-class code while the doctor says `ready` is a bug — file it
with the `doctor --bundle` output (a
[setup report](https://github.com/Big-Dao/dsh-plugin-wsl-env/blob/main/.github/ISSUE_TEMPLATE/setup_report.yml)
carries it).

One more is not a failure, and appears in both the app log and `sandbox.deny-reads`: when the `wsl-shell`
row starts with a non-empty list and without `interopVisibility: masked` (or
`disabled`) together with `socketIsolation: strict`, it logs a warning
(`wsl-shell: denyReads is set, but the list does not hold for commands`) and `doctor` warns naming
which half is missing. The list then does not hold on the command plane — a
command can still read the distro's files through a Windows program — and the
fix is in [CONFIGURATION](CONFIGURATION.md#hidden-paths-denyreads).
