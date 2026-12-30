# Architecture

[中文](ARCHITECTURE.zh.md)

This file describes the plugin as it is today. It covers what the code does and
where each piece lives. The reasoning behind the design, including the designs that
were rejected, is recorded in [`CHANGELOG.md`](../CHANGELOG.md) and Git history.

## What "provider" means here

DSH exposes its capabilities as services. The model-facing tools (`bash`, `read`,
`write`, `edit`, `glob`, `grep`) consume those services. They never touch a
filesystem or a shell directly.

This plugin supplies WSL-backed implementations of three of them and takes
over a fourth (`ctx.sandbox`, where a host-plane call about a distro workspace
is refused explicitly instead of failing on Windows ACL internals), replacing
four app-level rows (`subprocess`, `sandbox`, `fs-sandbox`,
`directory-picker`), and adds the smaller integrations listed below.

## The four service providers

| Service | Class | File | What it does |
|---|---|---|---|
| `ctx.shell` | `WslShellExecutor` | [`lib/wsl-shell.js`](../lib/wsl-shell.js) | Runs each command in the distro's login shell over the resident in-distro agent (the default), wrapped in a distro-side `bwrap` sandbox; while the agent is out, or with `agent: false`, the same command falls back to one `wsl.exe -d <distro> --cd <linux dir> --exec <login shell> -lc <cmd>` process; a command that was already running when the resident died is the exception — it fails as "state is unknown" and is not run again. |
| `ctx.fs` | `WslFileSystem` | [`lib/wsl-filesystem.js`](../lib/wsl-filesystem.js) | Serves WSL-routed file operations through the resident in-distro agent; the former Windows-side share substrate is retired (see below). |
| `ctx.subprocess` | `WslSubprocessRuntime` | [`lib/subprocess.js`](../lib/subprocess.js) | Opens the GUI terminal inside the distro, in the session workspace, and rewrites the file-search and git-snapshot spawns into the distro (see below). |
| `ctx.sandbox` (root plane) | `WslSandboxProvider` | [`lib/sandbox-provider.js`](../lib/sandbox-provider.js) | Splits by the policy workspace: a host root is delegated unchanged to the shipped `LocalSandboxProvider` (platform chain, windows-acl grants, ACL diagnosis skill); a distro UNC root gets the distro-side `bwrap` profile (`partial`), which the root `subprocess` row launches inside the distro. See [Sandbox](#sandbox). |

`WslShellExecutor` extends the shipped `LocalBashExecutor`, and `WslFileSystem`
extends the shipped `LocalFileSystem`. Only the parts that need a distro are
overridden.

## The root-plane filesystem takeover

The root `ctx.fs` is session-less, so it cannot be served from an agent preset.
The layer replaces its shipped row outright with a subclass that routes by
coordinate:

| Service | Class | File | What it does |
|---|---|---|---|
| `ctx.fs` (root plane) | `WslRoutingFileSystem` | [`lib/fs-routing.js`](../lib/fs-routing.js) | The root filesystem, routed by coordinate: a distro UNC identity is served inside the distro (inotify where available, polling otherwise), Layer B placeholders read over the WSL execution host and prefer the multiplexed per-distro [`lib/remote-watch.js`](../lib/remote-watch.js) Node `fs.watch` event hub (zero steady-state RPCs, falling back to single-RPC adaptive polling), and a drive path stays host-native. Replaces the shipped `fs-sandbox` row, whose write fence has no root-plane consumers — the model's writes ride the preset filesystems. [`root-fs-routing.md`](root-fs-routing.md) is the design. |

The GUI file tree and previews keep the shipped `workspace-files` row. Its
client half is the browser `file` resource provider the Sidebar previews need,
so replacing the row with a server-only subclass would drop it; the shipped
service reads WSL paths through the routed root filesystem instead. The cost is
extra `ctx.fs` round trips per listing, `stat` or page read (see
[LIMITATIONS](LIMITATIONS.md)).

The takeover is composition-level for the mirror-image reason the terminal is
(see below): no session identity reaches the root filesystem. It is a top-level
`disabled:` entry targeting the shipped row plus a bare `insert:` list holding
the replacement — because a `disabled` written *inside* an insert list is not a
patch but a duplicate-id data row, and a nested `insert:` is never interpreted at
all. [`cordis.patch.yml`](../cordis.patch.yml) carries the full row list, and
`test/composition.test.mjs` runs the file through the real patch algorithm to
keep the shape honest. The replacement rows mount through
[`lib/service-takeover.js`](../lib/service-takeover.js): they register their
providers immediately when the service name is free, and otherwise stay active
until the outgoing provision releases, so a live enable or HMR upgrade
completes instead of colliding (see [UPSTREAM-SERVICE-SWAP.md](UPSTREAM-SERVICE-SWAP.md)).

## The smaller integrations

| Subpath | Class or name | File | What it does |
|---|---|---|---|
| `dsh-plugin-wsl-env/picker` | `WslDirectoryPicker` | [`lib/picker.js`](../lib/picker.js) | The folder picker's two worlds: a category root with a Windows branch (starting at the drives) and a WSL branch (one row per installed distro); distro levels list from inside the distro (the resident's `find`, one-shot `wsl.exe` when it is out). |
| `dsh-plugin-wsl-env/file-reference-wsl` | `WslFileReferenceService` | [`lib/file-reference-wsl.js`](../lib/file-reference-wsl.js) | Replaces the shipped `file-reference-local` row: host workspaces delegate to upstream `LocalFileReferenceService`; WSL workspaces use a bounded, invalidatable index over the routed `ctx.fs` (the resident agent on ext4), preserving upstream ranking and symlink/hidden/excluded rules. |
| `dsh-plugin-wsl-env/auto-preset` | `auto-preset` | [`lib/auto-preset.js`](../lib/auto-preset.js) | Chooses the environment preset by workspace coordinate: binds `wsl` for an eligible distro directory; for a native Windows directory or Windows-access directory it permits `wsl` only when the operator explicitly approved that path in the client's blocking consent dialog (`wslWindowsWorkspaces`), otherwise it replaces `wsl` with the host preset before the first mount and corrects live sessions. Explicit non-WSL choices are preserved. The row is also the single provider of the `wslAccessPolicy` service (`wslPresetId`, `hostPresetId`, `windowsWorkspaces`, `wslWindowsWorkspaces`), which `session-modes` reads. |
| `dsh-plugin-wsl-env/preset-meta` | `wsl-preset-meta` | [`lib/preset-meta.js`](../lib/preset-meta.js) | Localizes the shipped display copy of the two WSL presets: on a non-Chinese UI `preset-wsl` / `preset-wsl-exec-host` show their shipped Chinese name and description in English, operator-authored metadata passes through untouched, and a locale switch emits `settings/document-updated` so the client re-reads the roster. |
| `dsh-plugin-wsl-env/ptc-runtime-wsl` | `ptc-runtime-wsl` | [`lib/ptc-runtime-wsl.js`](../lib/ptc-runtime-wsl.js) | Wraps the root `ctx.ptcRuntime` so `run_code` executes inside a WSL distro: a call whose cwd or sandbox policy resolves to a Layer A UNC workspace or a Layer B execution host is routed to a per-distro upstream `NodePtcRuntime` whose worker runs under the plugin's `bwrap` confinement (a Layer B `danger-full-access` call stays inside the daemon's outer profile). `wsl.exe` forwards only stdin/stdout/stderr, so the worker's inherited fd 7 control channel is recreated by a stdio multiplexer: an in-distro launcher ([`lib/ptc-wsl-launcher.js`](../lib/ptc-wsl-launcher.js)) and its host handle ([`lib/ptc-wsl-bridge.js`](../lib/ptc-wsl-bridge.js)). The worker bundle and launcher are staged content-addressed under `~/.cache/dsh-wsl/ptc` ([`lib/ptc-wsl-stage.js`](../lib/ptc-wsl-stage.js)). Windows workspaces pass through unchanged. While the row is mounted and the upstream worker bundle resolves, `run-code-guard`, `wsl_doctor` and the prompt note treat `run_code` as available on confirmed WSL hosts; otherwise it stays refused. |
| `dsh-plugin-wsl-env/shell-env` | `wsl-shell-env` | [`lib/shell-env.js`](../lib/shell-env.js) | Contributes `DSH_WSL_DISTRO`, `DSH_WSL_SHELL`, `DSH_WSL_HOME` and `DSH_WSL_PORTS` to the managed `DSH_*` namespace, choosing the session workspace's distro (default/pinned facts are probed at mount; other distros are warmed when their session appears). The port list is a snapshot per active distro, refreshed every `portsRefreshMs` (10000 by default), so a server started moments ago may not be listed yet. |
| `dsh-plugin-wsl-env/preflight` | `wsl-preflight` | [`lib/preflight.js`](../lib/preflight.js) | Runs the environment advisory at session start — and, with `startup: true` (the default), once at plugin load — surfacing the doctor-style verdict as a non-gating warning. |
| `dsh-plugin-wsl-env/wsl-host-skills` | `wsl-host-user-skills` | [`lib/wsl-host-skills.js`](../lib/wsl-host-skills.js) | Registers a `ctx.skills` provider that exposes Windows-host user skills (`~/.dsh/skills`, `~/.agents/skills`) to Layer B WSL-only-machine lookups, delegating discovery to the real upstream filesystem provider and relabelling each candidate with the WSL execution-host handle and its `/mnt/<drive>/…` path. Host roots are watched and outrank same-source distro roots by one rank step (399/499 vs 400/500). Standard, switchable and non-WSL lookups are untouched. |
| `dsh-plugin-wsl-env/worktree-grants` | `wsl-worktree-grants` | [`lib/worktree-grants.js`](../lib/worktree-grants.js) | Linked-worktree shared Git-directory grants for WSL sessions: the distro-side mirror of upstream `sandbox-policy-git` (whose win32 gate skips Windows hosts while this plugin's distro bwrap honors additional writable roots). Registers through `ctx.sandboxPolicy.registerWritableRoot`, following and releasing with the Session's directory; advisory, never blocks a command. |
| `dsh-plugin-wsl-env/update-check` | `wsl-update-check` | [`lib/update-check.js`](../lib/update-check.js) | Asks the app's plugin manager about a newer stable release about once a day and carries the fact in `DSH_WSL_PLUGIN_UPDATE`; never fetches on its own. |
| `dsh-plugin-wsl-env/plugin-update` | `wsl-plugin-update` | [`lib/plugin-update.js`](../lib/plugin-update.js) | The Settings → WSL Environment page's version and upgrade route (`GET`/`POST /api/wsl-env/plugin-update`): reports the installed/running plugin versions and the newest installable stable release from the host plugin manager's `listVersions`, cached for `cacheMs`; `POST` calls `updateBundle` only after a click in the page and reports the host's restart, rollback, or refusal outcome. |
| `dsh-plugin-wsl-env/policy-route` | `wsl-policy` | [`lib/policy-route.js`](../lib/policy-route.js) | The Settings → WSL Environment page's security and cache policy route (`GET`/`POST /api/wsl-env/policy`): reads and non-destructively updates the active profile's `cordis.patch.yml`, synchronizing `writableRoots`, `denyReads`, `allowDevices` (only across `wsl-shell`, `sandbox-wsl`, and `environment-wsl-config`), and sandbox posture settings across `preset-wsl`, `subprocess-wsl`, `fs-routing`, `sandbox-wsl`, and `environment-wsl-config`, and probes distro toolchain cache directories on request. |
| `dsh-plugin-wsl-env/session-modes` | `sessionModes` | [`lib/session-modes.js`](../lib/session-modes.js) | The session/workspace mode snapshot and the pre-mount repair seam for invalid modes (including pre-WSL `standard` and invalid A/B). Classifies every visible workspace and session from `workspaceRegistry`, the session list/headers, migration status and `wslAccessPolicy`; wraps `sessionController.agents` `resolveAgent`, `resolveObservedAgent` and `presetForObservation` to compose the target preset before the agent mounts when the session's effective/recorded preset (projection, `presetForSession`, header or default) is invalid for its cwd, not only a `standard` header — e.g. pre-WSL host sessions go to A/B by cwd, `windowsWorkspaces`/`wslWindowsWorkspaces` keep host/A and repair B to the host preset/A, and valid A/B (even mismatched with the workspace) is not converted — then appends one `agent-preset/selected` and writes the conversion audit at `$DSH_HOME/data/dsh-plugin-wsl-env/session-mode-conversions.json`. It never rewrites the header and never switches a session with an open turn. `repairLegacySessions` (default true) disables automatic repair and the explicit repair POST. |
| `dsh-plugin-wsl-env/session-modes-route` | `wsl-session-modes-route` | [`lib/session-modes-route.js`](../lib/session-modes-route.js) | The `GET /api/wsl-env/session-modes` snapshot and `POST /api/wsl-env/session-modes/repair` explicit repair routes; responses carry `cache-control: no-store`, and fields/error codes are in [API.md](API.md#session-and-workspace-modes). |
| `dsh-plugin-wsl-env/cwd-prompt` | `wsl-cwd-prompt` | [`lib/cwd-prompt.js`](../lib/cwd-prompt.js) | Rewrites the runtime context's working-directory entry to the distro's POSIX form; adds the one-sentence `wsl:shell` note; replaces `sandbox:policy` with a POSIX-only rendering; and suppresses the host `harness:source` value in WSL sessions. The last three are temporary adapters tracked in [UPSTREAM-PROMPT-ADAPTERS.md](UPSTREAM-PROMPT-ADAPTERS.md). |
| `dsh-plugin-wsl-env/wsl-doctor-tool` | `wsl-doctor-tool` | [`lib/wsl-doctor-tool.js`](../lib/wsl-doctor-tool.js) | The `wsl_doctor` model tool: the doctor in-process (merging the live resident's state), scoped by `depth`/`section`, rendered as the itemized digest. |
| `dsh-plugin-wsl-env/wsl-doctor-command` | `wsl-doctor-command` | [`lib/wsl-doctor-command.js`](../lib/wsl-doctor-command.js) | The `/wsl-doctor` UI command: spawns the standalone doctor CLI as a host subprocess and renders the same digest detached from model history. |
| `dsh-plugin-wsl-env/status` | `wsl-status` | [`lib/status.js`](../lib/status.js) | The Settings → WSL Environment page's route (`GET /api/wsl-env/status`): lists installed distros and runs one distro's quick doctor; `GET ?distro=<name>&full=1` runs a full read-only diagnosis; an explicit `POST` runs `--fix-owned` to repair plugin-owned state and re-verify it, and `POST ?action=runtime-retry&distro=<name>` retries runtime preparation via the per-distro single-flight `wslEnvironmentRuntime` service and returns fresh `remoteWorkspaces` (`runtime`, `electronSource`) snapshots. `DELETE` clears one stored result (`?distro=<name>`) or every result, without probing a distro. Answered over the Host connection's authenticated exact-Fetch channel; the last result per distro is persisted under `$DSH_HOME/cache/dsh-plugin-wsl-env/status.json` and stored results for running distros are refreshed in the background. |
| `dsh-plugin-wsl-env` (bare name) | `wsl-env-client-host` | [`lib/client-host.js`](../lib/client-host.js) | The deliberate no-op host half whose bare-name mount lets the web client roster serve `./client`: the standalone Settings → WSL Environment page and the post-add access-mode prompt. |

Three path and interop helpers import no DSH package.
[`lib/paths.js`](../lib/paths.js) translates paths.
[`lib/listing.js`](../lib/listing.js) builds directory listings and breadcrumbs.
[`lib/wsl.js`](../lib/wsl.js) holds the `wsl.exe` interop primitives.

[`lib/provider-common.js`](../lib/provider-common.js) is provider glue rather
than a peer-free helper: it imports `@deepseek-ai/dsh-sandbox` and shares distro
resolution, home caching, runtime selection and writable-root translation
between the shell and filesystem providers.

## How the pieces are mounted

[`cordis.patch.yml`](../cordis.patch.yml) is the bundle layer. It is a top-level
YAML array of patch entries; the desktop app applies it as one layer through
its sidebar **Plugins** page (**Add plugin**) and records it in the profile's
`dsh.profile.bundles`.

The environment is per session, not per process:

| Row | Mounted | Why there |
|---|---|---|
| `wsl-shell`, `wsl-fs` | inside `preset-wsl`, an agent preset with isolate realms | so one process can serve a Windows workspace and a distro workspace at the same time |
| `subprocess-wsl` | at the app level, called the composition; the shipped `subprocess` row is disabled | because no session identity reaches the terminal controller, see below |
| `workspace-files` | shipped, not replaced | its client half is the browser `file` resource provider the Sidebar previews need; it reads WSL paths through the routed root filesystem |
| `fs-routing` | at the app level; the shipped `fs-sandbox` row is disabled | the root `ctx.fs` is session-less, and its write fence has no root-plane consumers |
| `directory-picker-wsl`, `wsl-shell-env`, `auto-preset`, `wsl-preset-meta`, `wsl-preflight`, `wsl-host-skills`, `wsl-update-check`, `wsl-cwd-prompt`, `wsl-doctor-command`, `wsl-status`, `wsl-plugin-update`, `wsl-policy`, `wsl-session-modes`, `wsl-session-modes-route`, `wsl-env-client-host` | at the app level | they answer questions that are not scoped to a single preset; `shell-env` resolves its facts per session workspace, and the advisory/diagnosis rows must answer even when a session never opens |
| `wsl-doctor-tool` | inside `preset-wsl` (model-facing) | the tool surface follows the preset: a session on a Windows folder keeps the shipped tools |
| `ptc-runtime-wsl` | at the app level, beside `run-code-guard` | it wraps the root `ctx.ptcRuntime`, which no preset isolate realm owns, so `run_code` reaches a distro from either WSL preset while Windows sessions pass through |

`wsl-session-modes` and `wsl-session-modes-route` are app-level for the same reason:
the repair seam wraps the host's `sessionController.agents`, and the snapshot and
routes answer across every workspace and session without relying on a preset
isolate realm. The repair takes effect as an `agent-preset/selected` event.

The preset mount requires the isolate realms. Without them the registry rejects the
providers with `Preset services require isolate realms: shell, fs`.

### Why the terminal provider is app-level

An agent preset runs its services in an isolate realm. The preset registry creates
that realm under its own context, with `createScope(this.owner, ...)`. The agent
loop creates the Agent context under the root realm, with
`createScope(loopCtx, ...)`.

The terminal controller resolves its execution world with
`agent.ctx.get("subprocess")`, which looks in the second tree. A provider mounted in
the first tree is therefore invisible to it. The registry ships
`agentPresets.serviceFor(agent, name)` for this gap, and the terminal controller
does not use it.

So the layer disables the shipped `subprocess` row and inserts
`dsh-plugin-wsl-env/subprocess` in its place at the app level. The subclass
overrides two methods: `spawnTerminal` rewrites a `wsl.exe` launch into
`wsl.exe -d <distro> --cd <linux dir>`, and `spawn()` rewrites two kinds of
launches into the distro — the file-search tool's packaged ripgrep and git
snapshot commands (each agent-first on the warm resident — the resident
protocol carries a git call's stdin, and a one-shot call costs ~230 ms of `wsl.exe` startup
against the resident's ~2 ms — with the one-shot `wsl.exe --exec` handle as
the fallback when the agent is out). A distro without rg or git does not
degrade into a silent fallback: the search handle translates the resident's
spawn failure into exit 127 with the bootstrap remedy, and a missing working
directory into rg's error code 2 (`1` means "no matches" and is never reused);
the snapshot handle uses the same 127 shape for a missing git and git's own
`fatal: cannot change to ...` (exit 128) for a missing directory, so a
snapshot cannot read as "no changes". `lib/search-exec.js` and
`lib/git-exec.js` own those translations. When the HOST has no git,
`resolveExecutable` answers git with a distro sentinel path, and the snapshot
command's discovery call (`rev-parse --show-toplevel ...`) routes too, its
absolute-path output translated back into UNC form — so full WSL change review
works without Windows git. Both spawn decisions are pure coordinate functions
(`lib/search-route.js`, `lib/git-route.js`); every other `spawn()` — including
the one-shot fallback's own `wsl.exe -lc <command>` (the default agent path
carries the command over the resident instead of spawning) — reaches the shipped
implementation untouched, as do the pwsh executor and the LSP host.

The terminal's execution world follows the session (`hostSessions`, default on):
a WSL-folder session runs the distro shell, a Windows-folder session runs
`powershell.exe` in its own directory. What still follows the app configuration
is the shell menu's DEFAULT entry and its title, both derived from the
composition's single `WSL` shell profile — so a new tab reads `WSL` whatever it
runs, including a host session's PowerShell. The menu also lists host
candidates (`powershell`, `cmd`; `wsl.exe` dedupes into the default), and a
manually selected shell is titled after itself. See [LIMITATIONS.md](LIMITATIONS.md) and
[UPSTREAM-TERMINAL-TITLE.md](UPSTREAM-TERMINAL-TITLE.md).

## Path coordinates

Three coordinate systems appear in the code:

| System | Example | Used by |
|---|---|---|
| Linux inside the distro | `/home/you/proj/a.ts` | commands, `ctx.shell` |
| The distro's UNC share | `\\wsl.localhost\ubuntu\home\you\proj\a.ts` | the harness's path identities (`ctx.fs` target keys), the picker and terminal routing — a coordinate, not an I/O path: no file tool reads or writes through the share |
| The Windows filesystem | `C:\Users\you\...`, or `/mnt/c/Users/you/...` from inside | sessions opened on a Windows folder |

[`lib/paths.js`](../lib/paths.js) converts between them. It is pure: it imports no
DSH package and performs no I/O. Its containment helpers decide whether a target
path sits under a writable root. The filesystem fence uses them.

## The filesystem substrate

`wsl-fs` serves `ctx.fs` on one I/O substrate: the resident in-distro agent.
The former Windows-side share backend and its `substrate` configuration key
are gone; no file tool crosses the 9p share. The substrate's facts:

- **Reads, writes, identities** run through the resident on the filesystem
  backing the distro path, typically ext4 for distro-owned files. Symlink and
  mode behavior also depends on that filesystem; identities use distro-side
  `realpath` and publication uses the kernel's rename or link.
- **Guarded writes** carry their intent to the publication: a `createIfAbsent`
  publishes with a no-replace link, closing the check-then-write window for
  creates outright; an overwrite, edit, patch, delete or move carries its
  expected version into the operation and the agent re-verifies it before the
  rename or removal (`moveFile` checks both endpoints). A mismatch returns
  `FS_STALE_VERSION`, but a change after that check can still be overwritten.
- **Kernel enforcement** is stage two: a mutation runs on a confined resident —
  one long-lived agent per (distro, policy), whose bwrap profile binds exactly
  what the mode grants — so the kernel refuses what the check would have, and a
  check bug cannot become a write outside the workspace. Like the session
  runtime, the write resident builds no PID namespace of its own (its profile
  passes no `--unshare-pid`): it binds the distro's real `/tmp`, and the
  agents judge each other's temporary directories by pid, which is comparable
  inside one PID namespace only. Escalated writes
  (`danger-full-access`) ride the plain resident. A kernel refusal carries
  `FS_SANDBOX_DENIED`, the same dialect as the command path.
- **Confined write entry per start**: inside the same `bwrap` `argvPrefix` and
  mount table, `confinedAgent` (`src/agent-confined.ts`) selects its entry on
  every start from `agentBackend` — `shell` runs `sh wsl-agent.sh`
  (`signalable: true`, serial requests, `USR1` cancel); `native` direct-execs
  the digest-verified static-musl binary (`expectedDigest` is the binary's
  sha256, `signalable: false` so cancel rides `KILL` frames, concurrent frame
  loop); `auto` prefers native and falls back to shell when native preparation
  fails, while the native entry is suspect/demoted on that confined profile
  (per-instance `native-verdict` accounting: shell succeeding after a native
  failure demotes for five minutes), or when the cached native path is hidden
  by `maskWindowsDrive` (`/mnt`) or `denyReads` masks. Strict `native` refuses
  explicitly in each of those cases instead of falling back to shell. Under
  `workspace-write` both entries re-verify the physical non-symlink workspace
  root before every start (the native checklist drops `base64`/`sha256sum`);
  with `maskWindowsDrive: true` the shell package directory is ro-bound into
  the private run dir's `entry` subdir before `/mnt` is hidden, so the shell
  fallback still starts when the package lives on a Windows drive.
- **New files** publish 0600 — the host backend's own POSIX publication
  semantics, as on a Linux host.
- **Agent outage** fails closed: `FS_IO_ERROR` naming the substrate and the
  recovery path. There is no fallback I/O; a distro without usable bwrap
  refuses confined mutations with the bootstrap command, the same closed
  failure the command path has.

Writes fence with the same host-side policy the command path's sandbox
describes — `WslFileSystem.checkedTarget`, over the same writable list; the
command path itself is confined by the distro-side profile and never calls it —
and the substrate does not change what `sandboxMode` reports. The wire protocol
the substrate speaks is documented in
[`agent/wsl-agent.sh`](../agent/wsl-agent.sh); the orchestration layers are
[`lib/fsio-agent.js`](../lib/fsio-agent.js) (fsio's mechanics over the FS
frames), [`lib/fs-substrate.js`](../lib/fs-substrate.js) (the provider-shaped
operations, including the write/edit guard orchestration), and
[`lib/fsio-text.js`](../lib/fsio-text.js) (the pure text mechanics, replicated
from upstream pending the export proposed in
[UPSTREAM-FSIO-EXPORT.md](UPSTREAM-FSIO-EXPORT.md)).

## Sandbox

### Why the Windows runner cannot be used

On Windows, DSH confines commands with `dsh-sandbox-windows-acl`. It uses a
restricted, low-integrity Windows token and a write allowlist.

That token cannot reach WSL. `wsl.exe` fails with `Wsl/E_ACCESSDENIED`, and
`\\wsl.localhost\<distro>` reports access denied. Both work normally outside the
sandbox.

### What the plugin does instead

The plugin builds a `bubblewrap` profile on the Windows side and hands the
resulting argv to the distro — over the resident agent by default, or to
`wsl.exe --exec` on the one-shot fallback. The confinement is created inside the
distro, and the argv is the same either way:

```text
wsl.exe -d <distro> --cd <linux dir> --exec bwrap \
  --ro-bind / / --dev /dev --unshare-pid --proc /proc --die-with-parent \
  [--tmpfs /tmp --tmpfs /dev/shm --bind <workspace> <workspace> [--bind <root> <root> ...]]  [--tmpfs /mnt --dir /mnt/wsl --ro-bind-try /mnt/wsl/resolv.conf /mnt/wsl/resolv.conf --remount-ro /mnt]  [--tmpfs <dir> --remount-ro <dir> ...] [--ro-bind /dev/null <file> ...]  --  <shell> -lc <cmd>
```

By default the profile wraps the session's resident agent ONCE, under
`systemd-run --user --scope`, and the command argv is the shell line itself:
`bwrap … --die-with-parent --bind /tmp /tmp --bind /dev/shm /dev/shm --bind <workspace> <workspace> -- sh agent.sh`.
There is no `--unshare-pid` and no per-command tmpfs, so background processes
survive, `/tmp` and `/dev/shm` are the distro's real temp areas, and `ps` sees
the session. The per-command argv above is what `sessionSandbox: false` (and the
one-shot fallback) still runs.

These are the same arguments DSH's Linux runner uses (`dsh-sandbox-local`), so the
behaviour and the error messages match a Linux host. The function
`bwrapProfileArgs` in [`lib/bwrap.js`](../lib/bwrap.js) builds them — the
peer-free builder every confinement site composes from. The trailing
`[--tmpfs /mnt …]` is the interop mask: when `interopVisibility` is `masked` or
`disabled`, the Windows drives are shadowed by an empty tmpfs in every
confined profile, and only
WSL's generated `/mnt/wsl/resolv.conf` is re-bound read-only so the default
`/etc/resolv.conf` symlink keeps resolving and confined commands keep DNS. The
Windows drive files cannot be read or exfiltrated and its executables cannot
be launched through interop. The mask is off when the stance is `visible` (the default);
[CONFIGURATION.md](CONFIGURATION.md) lists the row keys, and
`lib/sandbox-core.js` states its honest ceiling.

The optional `--bind <root> <root>` pairs come from the row's `writableRoots`
and the shared policy's `additionalWritableRoots`. `lib/writable-roots.js`
resolves them (`~` expansion, UNC/Linux spelling), drops entries already
writable under the workspace, `/tmp` or `/dev/shm` and entries nested inside
another grant, then checks once per process that each remaining root is an
existing physical directory. The same effective list goes into the command
profile, the confined-write resident and the session runtime — and into their
cache keys, because the mount table is fixed for an agent's lifetime.

| Mode | What a command inside the distro can do |
|---|---|
| `read-only` | read the whole distro (a `denyReads` list can hide paths from this — see CONFIGURATION); a fresh `/dev` is mounted writable, so `/dev/null` and `/dev/shm` work, and nothing else does |
| `workspace-write` | the above, plus the session workspace and any explicitly granted roots are writable; `/tmp` and `/dev/shm` are the distro's real temp areas in the session runtime, and fresh tmpfses in the per-command profile (`sessionSandbox: false`) |
| `danger-full-access` | no sandbox; used for an approved wider-permission request |

`WslFileSystem` checks writes against the same policy and the same writable list,
with one deliberate translation: for a session inside a distro the temp roots are the
distro's own `/tmp` and `/dev/shm`, and the Windows temp directory is *not* granted,
because it lies outside the execution world the policy describes. That avoids a
mismatch where `bash` could write `/tmp` but the write tool could not. In the
per-command profile (`sessionSandbox: false`) the command's temp areas are fresh
tmpfses; the shipped session runtime shares the distro's real `/tmp` and
`/dev/shm` — see [LIMITATIONS.md](LIMITATIONS.md). The provider's mutation surface is
`writeText`, `writeBytes`, `editText`, `patchText`, `deleteFile` and `moveFile`; each runs
through `checkedTarget`, so the fence covers every mutation the provider can
serve. Both providers report their mode through `sandboxMode`. The tool layer
and the Permissions selector read that value.

**Socket isolation.** `bwrapProfileArgs` also accepts `socketMasks`: existing
socket paths bound `/dev/null` after the read-only root, plus `maskInterop`,
which mounts an empty tmpfs over `/run/WSL` — the WSL interop transport. The
confined providers (`wsl-shell`, `wsl-fs`, `fs-routing`) resolve them from
their `socketIsolation` stance — `session-bus` masks
the user systemd manager's bus and private socket, `strict` adds the system bus
and the container sockets the distro user can reach; `strict` also sets the
interop mask, so a copied PE fails at the host bridge. The masks close the
process-authority path the mount profile leaves open; they do not change the
file hierarchy, and same-user `/proc` and other IPC remain (the interop
closure for the rest of the distro is still `[interop] enabled=false`). The
in-distro probe that finds the paths lives in `lib/socket-isolation.js`; a
probe failure refuses the command instead of running unmasked.

**Read masking.** `bwrapProfileArgs` also accepts `denyMasks`: the physical paths
the `denyReads` list on the three rows resolves to. `lib/deny-reads.js` resolves
the list inside the distro — each entry goes through `readlink -f` for its
physical path and type, in one `wsl.exe --exec sh -c` round trip, cached for 60
seconds per (`wslPath`, distro, list). The script prints one fact per entry:
`d`/`f` with the physical path; `m`/`o`/`h` with the index, for a skipped entry.
An entry that resolves to an existing directory or file also passes two checks
before it is reported `d`/`f`: `c` when changing the ASCII letter case of one
segment of the physical path still answers the same `stat -c %d:%i` — the path
lies on a case-insensitive file system, where a mask covers one spelling only;
`u` when the check cannot run — no usable `stat` or `tr` in the distro (the
script self-tests them first), no `dev:ino`, a physical path with a line
break, a carriage return, or leading or trailing spaces or tabs, or a check
that fails partway. `c` and `u` carry the index too; the
resolver throws `DenyReadError` for the first refused entry of the list, which
`effectiveDenyMasks` maps to `SandboxInvalidRootError` (`SANDBOX_INVALID_ROOT`):
the whole list is refused and the confined operation does not run. Each directory adds
`--tmpfs <dir> --remount-ro <dir>` and becomes an empty read-only directory;
each file adds `--ro-bind /dev/null <file>` and reads as `Permission denied`.
The masks come after every writable bind, so they win over a grant that contains
them; the same masks go into the command profile, the confined write resident
and the session runtime, and into the cache keys of the latter two. A probe that
fails or reports incomplete output refuses the confined operation with
`SANDBOX_UNAVAILABLE` instead of running unmasked. The list acts on three
planes: commands on `wsl-shell`; the file tools on `wsl-fs`, whose read and
mutation entries report `FS_READ_DENIED` by physical path and whose `listDir`
filters out listed children; and searches on `subprocess-wsl`, checked by
`lib/search-deny.js` before rg starts. The checks on the latter two compare
physical paths on the host because the resident agent that serves the file tools
and the searches is unconfined and follows a symlink, while a confined command
can still plant a symlink to a listed path in the workspace. `FS_READ_DENIED` is
a plugin-owned code and the tool layer special-cases only `FS_SANDBOX_DENIED`,
so this refusal carries no "wider permission" offer. The search guard spells a
listed path inside the search scope as an exclude — a glob anchored relative to
the working directory (`!/<relative>/**` for a directory, `!/<relative>` for a
file) — inserted after the tool's own `--glob=` and before the `--`: in ripgrep
a later `--glob` rule beats an earlier one, and after the `--` it would be read
as a path to search; when the argv carries `--iglob` the excludes are spelled
`--iglob=` as well, making them case-insensitive too. The one-shot fallback runs
the same argv with the excludes.
A search is refused with rg's error code 2 when a target is itself a listed
path, when its spelling defeats the exclude (it leaves the working directory, or
contains `..`, a doubled slash or a `./` segment in the middle, or it is spelled
absolutely while the working directory is reached through a symlink), or when
the check itself cannot run (the list probe fails, or a target's physical path
cannot be resolved). The masks are a narrowing: they do not touch tokens in
environment variables or the root plane, and `enforcement` still reports
`partial`. **The command plane has a precondition**: the masks act inside bwrap's
mount namespace only, and under the default configuration a confined command can
still read the distro's files through a Windows program; the list holds for
commands only with `interopVisibility: masked` and `socketIsolation: strict` —
see [CONFIGURATION](CONFIGURATION.md#hidden-paths-denyreads).

### The root plane's `ctx.sandbox`

The profiles above are assembled by the two model-facing command paths
themselves: `dsh-tool-bash` reads `ctx.shell.sandboxMode` and
`ctx.sandboxPolicy` and never asks `ctx.sandbox`. **Host-plane** rows do ask:
the forge panel's Git status (`inspectCheckout`), the worktree service, the
terminal controller's agent launches and `ptc-runtime` all resolve the
session's workspace with `ctx.sandboxPolicy.resolve({ session })` and hand it
to `ctx.sandbox.confine`. For a distro session that root is
`\\wsl.localhost\<distro>\...`; the shipped windows-acl chain tried to
materialize a write grant on the 9P share, `GetNamedSecurityInfoW` answered
Win32 1 (`ERROR_INVALID_FUNCTION`), and the command never ran — the session
panel reported it as `sandbox-local: windows-acl workspace grant failed`.

`WslSandboxProvider` ([`lib/sandbox-provider.js`](../lib/sandbox-provider.js),
a `LocalSandboxProvider` subclass that overrides `confine` only) moves that path
into the distro:

- a **host workspace** goes to the parent class unchanged — platform chain,
  windows-acl grants and the ACL diagnosis skill;
- a **distro UNC workspace** gets the distro-side argv
  `bwrap … -- <program> <args>`, the same profile the model's own commands get
  (`partial`, the same denial dialect and runner-failure rules). The root
  `sandbox-wsl` row carries no `denyReads`, so this profile has no read masks.
  The program is normalized first: a git executable (host path, bare name, or
  the `DISTRO_GIT_SENTINEL` the root subprocess falls back to) becomes the
  distro's `git`, an absolute Linux path passes through, and any other program
  — a `powershell.exe`, anything host-only — is refused with `SANDBOX_UNAVAILABLE`
  and that reason.
  A bare `node` whose host lookup fails is resolved INSIDE the distro by the
  root subprocess (a login-shell `command -v node`, so fnm/nvm installs
  resolve); the absolute Linux path passes through the fence, which is how
  the upstream worktree service's `nodeCommand` works on WSL sessions. A
  distro without node rethrows the original lookup error.

The root `subprocess` row recognizes the returned argv and launches it
([`lib/sandbox-route.js`](../lib/sandbox-route.js),
[`lib/sandbox-exec.js`](../lib/sandbox-exec.js)): the resident agent runs it in
the distro, and an agent that is out falls back to one-shot
`wsl.exe -d <distro> --cd <linux cwd> --exec bwrap …`. Program arguments
after the separator that are WHOLLY host coordinates (a UNC or a
single-value drive path) translate into distro paths — the upstream worktree
service puts the root filesystem's UNC `processPath` answers straight into
git/node argv; command strings merely containing a coordinate, multi-value
lists, and flag values pass through byte for byte. The spawn's path-shaped
`GIT_*` environment values are translated into distro spelling, and a git
snapshot's private index/object store — created under the host temp root — is
inserted into the profile as `--bind`s, so only the directories those callers
declared are granted. A caller that asks for a live stream (`pipe`/`inherit`
stdio) takes the one-shot path directly.

Its keys are in [CONFIGURATION.md](CONFIGURATION.md#other-top-level-rows); the
limits are in [LIMITATIONS.md](LIMITATIONS.md#the-sandbox); the upstream seam
that is still missing is in
[UPSTREAM-SANDBOX-WORLD.md](UPSTREAM-SANDBOX-WORLD.md).

### Reported enforcement

`WslSandbox` reports `enforcement: partial`, not `full`. A process inside the
distro can still run a Windows program through WSL interop, for example
`/mnt/c/.../*.exe`. Bubblewrap does not govern that process.

The `masked` and `disabled` `interopVisibility` stances shadow the Windows
drives under `/mnt` in confined commands (only WSL's
`/mnt/wsl/resolv.conf` stays readable), a narrowing rather than a closure. Other
surfaces and unrestricted file reads are not covered by the mask, and `binfmt`
interop dispatches on file *content*, so a command
that can write the workspace can still write a PE there and have it launched as
a Windows process. Either way the provider reports `partial`. Disabling WSL
interop requires a separate distro-level change (`[interop] enabled=false` in
`wsl.conf`); the `disabled` stance does not make that change. The mask is
reported on the result's sandbox fact as `windowsDrive: "masked"` (or
`"visible"`), but that is this plugin's own extra field: the pinned harness's
sandbox type and its model-facing notes carry `mode`, `denied`, `enforcement` and
`runnerFailed` only, so the field reaches the result and the tests, not the
model.

`pnpm run probe:sandbox` demonstrates the boundary on your machine and records it as
`INFO`.

### Failure mode

The providers fail closed. Without a usable `bwrap` in the distro, `WslSandbox`
throws `SandboxUnavailableError`, and every confined command reports
`SANDBOX_UNAVAILABLE`. Nothing runs unconfined and silently. The string
`read-only file system` is classified as a denial, so the tool layer can offer the
wider-permission path.

A failed probe is **not** remembered: only a success is cached for the process
lifetime, so a `bubblewrap` installed while the app runs is believed on the next
command. See [`lib/probe-cache.js`](../lib/probe-cache.js).

A command that never started because the distro itself is missing, stopped or
unregistered is reported separately: `wsl.exe` puts a `WSL_E_*` code on stdout with
an empty stderr, and `WslShellExecutor` turns that into an error naming the distro
and the remedy instead of a bare non-zero exit. It is deliberately not a sandbox
code, because a wider permission cannot create a distro.

Set `sandbox: false` on either provider to opt out. Commands then run unconfined,
and `sandboxMode` returns `undefined`.

## Error codes

The plugin raises peer error classes with a code the tool layer maps: `FS_*`
codes ride `FsError`, while `SANDBOX_UNAVAILABLE`/`SANDBOX_INVALID_ROOT` ride
the peer's HarnessError classes (`SandboxUnavailableError`/
`SandboxInvalidRootError`); `wsl.exe`'s own failures are named as well. Every
code the plugin itself raises appears below — a model sees the code, and a
reader asking what refused them finds it here. `FS_OUTSIDE_DISTRO` and
`FS_READ_DENIED` are plugin-owned codes, absent from the peer's `FS_ERROR_CODES`
vocabulary: the tool layer special-cases only `FS_SANDBOX_DENIED` and passes
every other code
through unchanged, which is the correct behavior. Codes the shipped host stack
raises behind a drive path pass through `lib/fs-routing.js` unchanged and are
the peer's, not this table's; the GUI file service is the shipped
`workspace-files` row, so its wire refusals are the peer's own dialect,
described after the table.

| Code | Raised by | Meaning | What clears it |
|---|---|---|---|
| `SANDBOX_UNAVAILABLE` | `WslSandbox.confine`; `effectiveDenyMasks` (the command and confined-write planes) | the requested mode cannot be enforced: no usable `bwrap` in the distro; or `denyReads` is configured and the list could not be resolved — the distro's path facts cannot be read, or come back incomplete | install `bubblewrap` there (a failed probe is re-run, so no restart is needed), or set `sandbox: false`. For a list that cannot be resolved, repair the distro access or clear `denyReads`; the text rides the upstream template and suggests `danger-full-access`, which only removes the command's confinement and is not a remedy |
| `SANDBOX_INVALID_ROOT` | `effectiveWritableRoots` (both providers); `effectiveDenyMasks` | an entry in `writableRoots` or `additionalWritableRoots` is malformed, names another world, or fails the one-time physical-directory check; or the `denyReads` list swallows the workspace (the session could not see its own workspace) or one of the `writableRoots` entries; or an entry of the list is refused by the probe — its physical path lies on a case-insensitive file system (another letter case is the same file), or the distro cannot run that check (the message starts with `Invalid denyReads entry`) | fix the entry; create the directory inside the distro first, use an absolute Linux path or `~/...`, and use the physical directory rather than a symlink. For a list conflict, remove that list entry or that grant; for a refused entry, move the path into the distro's own file system or remove it, and install `stat` and `tr` where the distro lacks them |
| `FS_SANDBOX_DENIED` | `WslFileSystem.checkedTarget`, and `lib/fsio-agent.js` (a write the confined resident's mount table refused, classified from the kernel's `read-only file system`) | the file-effect policy refused the write: `read-only`, or a target outside the writable roots — or the kernel refused it at the resident's profile | a wider permission for that one call, or a session workspace that contains the target |
| `FS_OUTSIDE_DISTRO` | `WslFileSystem.worldPath`; `WslFileSystem.mutationAgent` (a mutation whose policy workspace belongs to another distro, refused before any bind — the command plane's guard mirrored); `WslFileSystem.moveFile` (a move whose endpoints belong to two distros) | `worldPath`: `distro` is fixed (`default` or a name), `restrictToDistro` is on, and the path names **another distro**'s share — with `distro: ''`/`auto` a UNC target is served by its own distro, so the fence has nothing foreign to refuse. `mutationAgent`: the sandbox policy's workspace belongs to another distro. `moveFile`: the two endpoints belong to different distros, and a move is one rename inside a single distro. A configuration fence, not a sandbox decision | set `distro` to `''`/`auto` (the default), or open a session in that distro; for mutations also align the policy's workspace with the session distro. A wider permission does **not** lift it; to move across distros, copy the content and delete the original |
| `FS_READ_DENIED` | the read entries of `WslFileSystem` (`stat`, `lstat`, `readText`, `streamText`, `readBytes`, `readByteRange`, `listDir`, `watch`) and its mutation entries (`writeText`, `writeBytes`, `editText`, `patchText`, `deleteFile`, and both ends of a `moveFile`; the mutation entries guard only under `workspace-write`) | the path is hidden from this session by `denyReads` — an operator's configuration choice, compared by physical path; two texts (`cannot read` / `cannot modify`) | not a fence refusal: a wider permission mode is not the remedy. Ask the user to run the step themselves, or to change `denyReads` |
| `FS_NOT_OBSERVED` | `lib/fs-substrate.js` (`writeText`, `writeBytes`; the agent's `exists` conclusion, mapped in `lib/fsio-agent.js`) | a guarded create (`createIfAbsent`) targeted a file that exists and had not been read first | read the file, then overwrite with the version guard or edit it |
| `FS_STALE_VERSION` | `lib/fs-substrate.js` (`writeText`, `writeBytes`, `editText`; the agent's `stale` conclusion, mapped in `lib/fsio-agent.js`) | the version the caller holds no longer matches: the file changed, or is gone | read it again and retry with the fresh version |
| `FS_PERMISSION_DENIED` | `lib/fsio-agent.js` (the agent's `perm` reason for distro `EACCES`/`EPERM`; read-only-bind denials on mutations still take `FS_SANDBOX_DENIED` first) | ordinary POSIX/filesystem permission refusal in the distro (distinct from a sandbox read-only-bind denial) | check the target file or directory permissions, ownership, and mount options inside the distro |
| `FS_IO_ERROR` | the filesystem stack: `lib/fs-decisions.js` (the substrate is unavailable), `lib/fsio-agent.js` (a `loop`/`io` reason or a malformed record), `lib/wsl-filesystem.js` (a path that cannot be mapped, or a `SandboxUnavailableError`), and `WslFileSystem.watch` | the catch-all I/O failure — most often the resident agent is out or the distro returned an I/O error, the "agent outage fails closed" case above. A watch target outside the selected distro is the narrow one; when the `denyReads` probe fails, the read and mutation entries report this code too, with a message carrying `denyReads: could not read the distro's path facts`; so they do when the probe refuses an entry (the refused entry's `SandboxInvalidRootError` reaches `peerError` the same way), with the `Invalid denyReads entry` reason in the message | get the resident back (check `wsl.exe -l -v`, then restart the session); for a watch, aim it at a distro path — the watch itself runs where the files live (`lib/watcher.js`); for a failed `denyReads` probe, repair the distro access or clear `denyReads` |
| `FS_NOT_FOUND` | `lib/fsio-agent.js` (the agent's `notfound`/`notdir` conclusion or an empty path), and the host filesystem stack behind a drive path | the path does not exist — the ordinary answer | — |
| `FS_NOT_REGULAR_FILE` | `lib/fsio-agent.js`, `lib/fs-substrate.js` | the target is not a regular file where one is required: a directory, symlink or device on a read, or a non-file target on a write | point the call at a regular file |
| `FS_NOT_DIRECTORY` | `lib/fsio-agent.js` (`listChildren`) | the target is not a directory, so there are no children to list | list a directory |
| `FS_NOT_TEXT` | `lib/fsio-agent.js`, `lib/fsio-text.js` | the content is not UTF-8 text: a NUL sample (binary) or a decode failure | not a policy refusal — read text, or use a command for binary content |
| `FS_TOO_LARGE` | `lib/fsio-agent.js` | the content exceeds the byte cap the caller's operation carries | read a byte range (`WslFileSystem.readByteRange`) instead of the whole file, or raise the cap |
| `FS_ABORTED` | `lib/fsio-agent.js`, `lib/fsio-text.js` | the caller's signal was aborted before or during the operation | not a refusal — the caller cancelled; a fresh call clears it |
| `FS_EDIT_NOT_FOUND` | `lib/fsio-text.js` (`applyLiteralEdit`) | `old_string` was empty, or matched nothing in the file | give an `old_string` the file actually contains |
| `FS_AMBIGUOUS_EDIT` | `lib/fsio-text.js` (`applyLiteralEdit`) | `old_string` matched more than once and `replace_all` was not set | make `old_string` unique, or set `replace_all` |
| `FS_PATCH_MISMATCH` | `lib/fs-substrate.js` (`patchText`; the agent's record dialect, `docs/AGENT-PROTOCOL-V7.md`) | a hunk's `oldLines` no longer match the file at the lines the hunks name — the text drifted between the caller's read and the patch | re-read the file and rebuild the hunks against the fresh text |
| `FS_SAME_TARGET` | `lib/fs-substrate.js` (`moveFile`) | `moveFile`'s source and destination resolve to the same file | give two distinct paths, or drop the call |

The GUI file service keeps the shipped `workspace-files` row, so its wire
refusals are the peer's `workspace-file/*` dialect (plus `gateway/bad-request`
for a malformed page request), not this plugin's `FsError` codes. The plugin
supplies the routed `ctx.fs`; an agent outage reaches the service as
`FS_IO_ERROR` and the peer maps it.

A search refusal is not in the table either: when the `denyReads` guard on the
`subprocess-wsl` row refuses a search, it ends with rg's error code 2 and the
reason on stderr, rendered in the app's language.

Two failures come from `wsl.exe` itself rather than from a code of ours, and both used
to be invisible:

| Failure | How it arrives | What the plugin does |
|---|---|---|
| the distro is missing, stopped or unregistered | a `Wsl/Service/WSL_E_*` code on **stdout**, UTF-16 on some builds, with an empty stderr and exit 255 | `WslShellExecutor` reads the code with the NULs stripped and fails with the distro name and the remedy. Deliberately not a sandbox code: a wider permission cannot create a distro |
| the working directory cannot be entered | a relay line on stderr, exit **0**, and the command runs in `/` | `WslShellExecutor` fails with the directory and the fallback, instead of reporting a success that acted on the wrong tree |


What the model actually sees on a filesystem denial is two lines the tool layer
prepends: `[sandbox: file access denied under <mode> mode]`, then
`[sandbox: escalation available — retry this exact operation once with
sandbox_permissions (the narrowest wider mode that suffices) + justification; the
approval prompt asks the user]`. A code that is not `FS_SANDBOX_DENIED` gets neither
line — which is the reason `FS_OUTSIDE_DISTRO` and `FS_READ_DENIED` have their
own codes.

## The runtime mirror

The checkout lives inside the distro. A DSH profile can only link a Windows path,
and pnpm rewrites `link:\\wsl.localhost\...` into a broken
`/wsl.localhost/...` symlink. The harness therefore cannot load the plugin from a
distro checkout.

The Windows copy at `default-workspace/dsh-plugin-wsl` is a runtime mirror.
[`test/probe/sync-to-windows.sh`](https://github.com/Big-Dao/dsh-plugin-wsl-env/blob/main/test/probe/sync-to-windows.sh) keeps it in
step with the checkout, and `pnpm run sync:windows` runs that script.

The mirror carries no development `node_modules` by design: the harness's
linked-plugin resolution projects the peers the manifest declares onto the
installation's single copies, so the mirror and the running app share one peer
set; third-party runtime `dependencies` (currently `yaml` and `semver`) are copied into the
mirror's own `node_modules` by the sync script because the host routes only
peer packages. A separate
process (the doctor child, `DSH_WSL_DOCTOR`) has no such resolution, so the
in-app surfaces hand the peer versions this process resolved to the doctor.
That hand-off is authoritative even when only some peers resolved: a missing
peer is unchecked, not read back from a copy beside the plugin. A stale
`node_modules` above the mirror — the tree an earlier harness installation
leaves behind — neither feeds the runtime nor counts in the check.

## Test layers

| Layer | Location | Needs a harness |
|---|---|---|
| Style and packaging checks | [`test/style.mjs`](https://github.com/Big-Dao/dsh-plugin-wsl-env/blob/main/test/style.mjs) | no |
| Syntax pass | [`test/syntax.mjs`](https://github.com/Big-Dao/dsh-plugin-wsl-env/blob/main/test/syntax.mjs) | no |
| Build consistency | [`test/build-freshness.mjs`](https://github.com/Big-Dao/dsh-plugin-wsl-env/blob/main/test/build-freshness.mjs) | no; it re-runs the real build and byte-compares committed `lib/` and `client.js`, so it also catches orphans under `lib/` |
| Type check | `tsc --noEmit` over `test/**`, `types/*.d.ts`, `scripts/doctor*.mjs`, and `client/**` (`src/` is checked by the build itself) | no |
| Unit tests | `test/*.test.mjs` | no |
| Requirements matrix | [`scripts/check-requirements.mjs`](https://github.com/Big-Dao/dsh-plugin-wsl-env/blob/main/scripts/check-requirements.mjs) | no; every cited test must exist and stay wired |
| Doc consistency | [`scripts/check-doc-consistency.mjs`](https://github.com/Big-Dao/dsh-plugin-wsl-env/blob/main/scripts/check-doc-consistency.mjs) | no; repeated facts, doctor surface and bilingual pair completeness |
| Sandbox probe | [`test/probe/sandbox.sh`](https://github.com/Big-Dao/dsh-plugin-wsl-env/blob/main/test/probe/sandbox.sh) | no; it applies the profile arguments directly |
| Harness probes | [`test/probe/run.sh`](https://github.com/Big-Dao/dsh-plugin-wsl-env/blob/main/test/probe/run.sh), `terminal.sh`, `sandbox-shell.sh`, `interop-shell.sh`, `picker.sh`, `fs-routing.sh`, `missing-wsl.sh`, `sandbox-off.sh`, `native-session.sh` | yes: Windows, WSL2, a mounted profile, and a linked checkout |
| Distro probes | [`test/probe/substrate.sh`](https://github.com/Big-Dao/dsh-plugin-wsl-env/blob/main/test/probe/substrate.sh), `watch.sh`, `agent.sh`, `exec.sh`, `session-sandbox.sh`, `cache-write.sh`, `gui-preview.sh`, `file-reference-9p.sh` | Windows and WSL2, but no harness boot and no profile: they run from a distro terminal with Node available, reaching `wsl.exe` through interop |
| Host probe | [`test/probe/mode.sh`](https://github.com/Big-Dao/dsh-plugin-wsl-env/blob/main/test/probe/mode.sh) | Windows Node, no harness |
| Probe plugins | the `*-probe.mjs` and `*-probe.yml` files in `test/probe/` (plus standalone measurers such as `gui-preview.mjs`, `native-session.mjs`, `fs-probe.mjs`, `fs-queue.mjs`) | loaded or invoked by the scripts above |

`pnpm test` runs `lint:style`, `lint:links`, `lint:requirements`, `lint:docs`,
`test:syntax`, `lint:build`, `lint:types` and `test:unit`, in that order.
[`test/probe/run-all-when-closed.sh`](https://github.com/Big-Dao/dsh-plugin-wsl-env/blob/main/test/probe/run-all-when-closed.sh)
waits for the app to exit and then runs the whole real-machine suite once —
`--include-fs` prepends `run.sh`.

The unit tests come in two kinds: most import only Node builtins, while
[`test/composition.test.mjs`](https://github.com/Big-Dao/dsh-plugin-wsl-env/blob/main/test/composition.test.mjs),
[`test/fs.boot.test.mjs`](https://github.com/Big-Dao/dsh-plugin-wsl-env/blob/main/test/fs.boot.test.mjs),
[`test/fsio-agent.test.mjs`](https://github.com/Big-Dao/dsh-plugin-wsl-env/blob/main/test/fsio-agent.test.mjs) and
[`test/provider.test.mjs`](https://github.com/Big-Dao/dsh-plugin-wsl-env/blob/main/test/provider.test.mjs) import
pinned `@deepseek-ai/*` development dependencies (the composition and boot tests run
the loader's real patch algorithm). One `pnpm install` reproduces that tree before
the first run; the runtime `dependencies` include the `yaml` parser/editor and
are installed with the package. CI runs
`pnpm test` on Linux and Windows, on Node 22 and 24, and `pnpm run test:coverage` on
Node 24 only — the threshold flags need Node 22.8. Node 20 is absent on purpose:
`engines` requires `^22.19.0 || >=24.0.0`, the harness host's own floor. Local
harness probes remain real-machine steps. The hosted
`.github/workflows/cloud-wsl-gate.yml` provisions Ubuntu and implements the
20-entry closed-app suite after the Desktop process exits; it is accepted as
suite evidence only after a run uploads a complete log/results artifact with
every entry PASS and no SKIP or NOT RUN.

The probe scripts share [`test/probe/env.sh`](https://github.com/Big-Dao/dsh-plugin-wsl-env/blob/main/test/probe/env.sh), which derives
the Windows user, the distro name and the UNC spelling of the checkout from the
machine, and [`test/probe/env.mjs`](https://github.com/Big-Dao/dsh-plugin-wsl-env/blob/main/test/probe/env.mjs) for the Node-side probes.
No probe carries a user name, and the YAML overlays are templates with `@NAME@`
placeholders that the scripts substitute into generated copies.

## File layout

`lib/` and root `client.js` are generated outputs: each server module's source is
`src/<name>.ts` and the web client's sources live under `client/` (`client/index.js`
entry), built by `pnpm run build` into `lib/<name>.{js,d.ts}` and `client.js`.
Never edit built outputs by hand — `lint:build` fails when committed bytes drift
from a real build, and also fails on an orphan in either direction under `lib/`.

The modules' logical layers (R0): **core** (mechanics with no runtime peer
dependency: paths, bwrap, the agent protocol, the fsio mechanics, the doctor
collectors), **confinement** (sandbox / scope / isolation), **provider** (the
`ctx.shell`/`ctx.fs`/`ctx.subprocess` takeovers), **environment** (the official
`ctx.execHosts` integration) and **integration** (panel, doctor, prompt
adapters). The style gate's layering check lets only provider/integration
modules import `@deepseek-ai/*` at runtime; core/confinement runtime imports
stay peer-free (`import type` is allowed — it creates no runtime dependency).
The physical directory split waits for the R3 monorepo; the gate locks the
dependency direction first.

```text
src/<name>.ts         the sources — edit THESE; each builds to lib/<name>.{js,d.ts}
client/               web client sources — edit THESE; builds to root client.js
agent/wsl-agent.sh    the resident in-distro agent (POSIX sh, coreutils only)
cordis.patch.yml      the bundle configuration layer (dsh.bundle), commented
examples/             one machine-local profile layer, for comparison
locale/               the Plugins-page display metadata (title/description)
scripts/              the build (build.mjs), doctor CLI (doctor.mjs + doctor/*.mjs),
                      release helpers (check-release-tag.mjs, changelog-section.mjs),
                      and distro-side bootstrap installer (bootstrap.sh)
test/                 unit tests, the style/build/type gates, and the probes
docs/                 this file, the configuration and limitation references,
                      the release checklist, and the archived designs
```

The modules, in alphabetical order:

```text
src/agent-confined.ts        the confined residents' factory (one per policy)
src/agent-errors.ts          the error a resident outage rejects with
src/agent-exec.ts            the agent-backed shell execution handle
src/agent-protocol.ts        the wire protocol codecs (pure)
src/agent-shared.ts          the per-distro resident shared by every provider
src/agent.ts                 the resident in-distro agent's host side
src/allowed-devices.ts       in-distro verification and non-fatal diagnostics for
                             the default-off allowDevices passthrough allowlist
src/auto-preset-seam.ts      live state of auto-preset's creation-time createSession
                             seam for the in-app doctor
src/auto-preset.ts           per-session environment selection
src/bwrap.ts                 the bwrap command line every confinement site
                             assembles (no imports, so a bare checkout can
                             assert it)
src/client-host.ts           the bare-name host half — a deliberate no-op that
                             anchors the browser client
src/collected-exec.ts        the shared collected-handle lifecycle: lazy
                             fallback, tail readers, cancellation and drain
src/cwd-prompt.ts            rewrites the working directory; applies the temporary
                             prompt adapters to the distro's POSIX form
src/deny-reads.ts            in-distro denyReads resolution, case-folding check,
                             mask deduplication, and TTL cache
src/deny-reads-fact.ts       the probe fact-line recognizer shared by the
                             runtime resolver and the standalone doctor
src/distro-route.ts          the pure distro-mode selector (pinned / workspace /
                             default) shared by shell, fs, preflight and env
src/doctor-live.ts           merges the live resident's status into a collected
                             doctor report
src/doctor-process.ts        the bounded doctor subprocess collector shared by the
                             report and command runners
src/doctor-report.ts         in-process doctor collector used by the tool
src/environment-watch.ts     in-app doctor watch for a mounted ctx.execHosts
                             registry with confined/unconfined handle status.
                             Also records every WSL handle with its distro
                             (confined or not) for the shared queries in
                             wsl-hosts.ts.
src/environment-daemon-stage.ts
                             daemon/bwrap-shim content-addressed staging,
                             protocol banner parse, Node range check
src/environment-diagnostics.ts
                             runtime preparation progress and workspace-changes
                             recorder diagnostics
src/environment-electron-runtime.ts
                             Linux Electron archive upload/bootstrap, opt-in root
                             dependencies, and Host V8 runtime verification
src/environment-install-caches.ts
                             shared installer cache maps and test reset hooks
src/environment-installer-primitives.ts
                             shared wsl argv, stdin copy, bounded fetch,
                             single-flight, and atomic mktemp/mv -T shell lines
src/environment-node-bootstrap.ts
                             distro Node probe and managed Node download/upload
                             bootstrap (curl with host upload fallback)
src/environment-ripgrep-bootstrap.ts
                             distro ripgrep probe and managed SHA-512/SHA-256
                             ripgrep package bootstrap
src/environment-transport.ts runtime preparation and confined bwrap + scope
                             ExecHostTransport (graceful close and kill timers)
src/environment-wsl-config.ts automatic WSL distro discovery provider for
                             ctx.execHosts (lazy registration + cleanup)
src/environment-wsl-core.ts  thin facade re-exporting the environment core
                             submodules above (unchanged public surface)
src/environment-wsl-schema.ts shared Schemastery schema and option builder for
                             environment-wsl and environment-wsl-config
src/environment-wsl.ts       explicit single-distro ctx.execHosts provider
src/exec-host-workspace.ts   WSL workspace path normalization (pure)
src/exec-host-files.ts       read-only WSL workspace file adapter over
                             upstream ExecHostFiles, with containment and search
src/exec-host-sandbox-grants.ts
                             WSL execHosts additionalWritableRoots injector
src/facade-method-stack.ts   HMR-safe combined wrapper stack for host facade
                             methods, shared across module instances
src/file-reference-wsl.ts    WSL-aware ctx.fileReferences provider: host
                             workspaces use upstream local search, WSL uses routed fs
src/fs-decisions.ts          the filesystem provider's policy decisions (pure,
                             unit-testable in a bare checkout)
src/fs-routing.ts            WslRoutingFileSystem, the root-plane ctx.fs
src/fs-substrate.ts          the agent substrate's provider-shaped operations
src/fs.ts                    the ctx.fs subpath entry point
src/fsio-agent.ts            fsio's mechanics over the agent's FS frames
src/fsio-text.ts             the peer's pure text mechanics, replicated pending
                             the upstream fsio export (UPSTREAM-FSIO-EXPORT.md)
src/git-exec.ts              the agent-backed execution handle for the
                             git-snapshot spawn
src/git-route.ts             which git spawns belong inside the distro (pure)
src/http-route.ts            peer-free HTTP JSON helpers and route context faces
src/index.ts                 public provider exports
src/listing.ts               pure directory listing and breadcrumb helpers
src/messages.ts              the en/zh message catalogs and the host-locale wiring
src/native-agent.ts          native binary selection and preparation
src/native-verdict.ts        pure clock-injected cooldown policy deciding when a
                             demoted native agent may be retried
src/open-in-app.ts           authenticated route launching VS Code via
                             vscode-remote URI with ELECTRON_RUN_AS_NODE scrubbed
src/owned-path.ts            HOME-subpath symlink guards for plugin caches
src/paths.ts                 pure conversion between the three path formats
src/peer-versions.ts         host-resolved peer versions handed to the standalone
                             doctor CLI
src/picker.ts                WslDirectoryPicker (ctx.directoryPicker)
src/plugin-update.ts         the panel's version and one-click upgrade route
src/policy-config.ts         peer-free policy validator, non-destructive YAML
src/policy-core.ts           pure runtime-agnostic policy defaults, presets and helpers
                             patch editor, and distro toolchain cache detector
src/policy-route.ts          the panel's security/cache policy route over /api
src/ports.ts                 the listening-port snapshot behind DSH_WSL_PORTS
src/preflight.ts             session-start environment advisories
src/preset-choice.ts         whether a new session adopts the WSL preset (pure)
src/preset-meta.ts           localized display metadata for the WSL presets
src/probe-cache.ts           which probe verdicts may be remembered (pure)
src/provider-common.ts       distro, home, runtime and writable-root helpers
src/provider-marker.ts       Symbol.for prototype brand identifying plugin-owned
                             root-plane providers
src/ptc-runtime-wsl.ts       root-plane run_code runtime: routes WSL targets to a
                             per-distro upstream NodePtcRuntime
src/ptc-wsl-bridge.ts        host-side stdio multiplexer handle and the active marker
src/ptc-wsl-launcher.ts      frame protocol and the in-distro fd 7 launcher source
src/ptc-wsl-stage.ts         worker bundle resolution and content-addressed staging
src/remote-workspace-entry-route.ts opt-in authenticated placeholder creation route
src/remote-workspace-entry.ts plan/create idempotent remote-workspace placeholders
src/remote-workspace-files.ts map official placeholder paths to WSL reads
src/remote-search.ts         remote-workspace rg SubprocessHandle bridge
src/remote-terminal.ts       remote-workspace placeholder → WSL terminal route
src/remote-watch.ts          peer-free multiplexed in-distro Node fs.watch hub and adaptive polling fallback
src/remote-git.ts            WSL-hosted private git snapshots/diff/blob reads
src/remote-changes.ts        remote turn-change records and numstat parsing
src/workspace-changes-wsl.ts upstream local recorder + remote WSL workspaceChanges
src/workspace-migration-core.ts Layer A → B workspace migration runner, pending-entry reconciliation and rollback
src/workspace-migration-plan.ts candidate workspace migration planner
src/workspace-migration-state.ts migration journal and retry/rollback request persistence
src/workspace-migration.ts    Host row: startup migration, request queue and readiness wait
src/workspace-migration-route.ts HTTP route for migration status, retry and rollback
src/wsl-host-handle.ts       case-insensitive WSL execution-host handle resolution
src/run-code-guard.ts        fail-closed Host-only guard and WSL tool bridges
src/office-output-bridge.ts  Office output path mapping + daemon visibility probe for WSL
src/wsl-worktree.ts          Layer B worktree bridge: daemon Git + host cwd switching
src/wsl-worktree-service.ts  Layer B ctx.worktrees service bridge (pre-start, lifecycle, archive cleanup)
src/lsp-confinement.ts      peer-free LSP confinement mask cache and worktree call context
src/lsp-fs-wsl.ts            isolated fs adapter for the Layer B WSL LSP group
src/lsp-subprocess-wsl.ts    isolated subprocess adapter for the Layer B WSL LSP group
src/sandbox-core.ts          the probe-and-confinement core, free of DSH peers
src/sandbox-exec.ts          agent-backed collected handle (with one-shot
                             fallback) for routed root-plane bwrap spawns
src/sandbox-provider.ts      WslSandboxProvider (ctx.sandbox), two-world root-plane
                             sandbox routing host vs distro UNC roots
src/sandbox-route.ts         pure rewrite, distro provenance marker and GIT_*
                             scratch-bind injection for root-plane bwrap spawns
src/sandbox.ts               the distro-side bwrap confinement shared by both
                             providers, bound to the peer's failure type
src/search-deny.ts           pre-rg denyReads search guard (spelling checks,
                             physical-path checks, exclude globs)
src/search-exec.ts           the agent-backed execution handle for a search
src/search-route.ts          which execution world a search spawn belongs to (pure)
src/service-takeover.ts      deferred same-name service registration avoiding
                             HMR/recomposition collisions
src/session-mode-coordination.ts
                             process-wide registry of sessions owned by an
                             active session-mode repair
src/session-mode-policy.ts   the pure session and workspace mode classification policy
src/session-mode-seam.ts     live state of the pre-mount session-mode repair
                             seam for diagnostics
src/session-modes-state.ts   the atomic session mode conversion audit journal
src/session-modes.ts         Host row: mode snapshot service, session-mode repair seam and audit
src/session-modes-route.ts   HTTP route for the mode snapshot and session-mode repair
src/session-runtime.ts       shared session runtime and agent lifecycle
src/session-scope.ts         systemd scope creation and cleanup
src/shell-env.ts             registers the DSH_WSL_* environment variables
src/shell.ts                 the ctx.shell subpath entry point
src/socket-isolation.ts      the socket facts probe and the /dev/null masks a
                             confined command's stance binds
src/state-io.ts              peer-free DSH_HOME resolver and atomic JSON writer
src/status.ts                the panel's route (distro list, one distro's
                             quick doctor, and the --fix-owned repair over /api)
src/subprocess.ts            WslSubprocessRuntime (ctx.subprocess), the GUI
                             terminal window
src/takeover-report.ts       in-app doctor check reporting the active provider for
                             subprocess, fs, directoryPicker and sandbox
src/terminal-activity.ts     the distro-side activity probe for idle terminal
                             reclamation
src/terminal-route.ts        which execution world a terminal launch belongs to (pure)
src/update-check.ts          the once-a-day update notice (fact store +
                             host-delegated check)
src/watcher.ts               in-distro file watching for WslFileSystem.watch
src/windows-path-core.ts     pure WSL <-> mapped Windows drive conversion shared by host and browser
src/windows-paths.ts         mapped-drive detection, authenticated view route, and prompt guidance
src/worktree-grants.ts       distro-side linked-worktree shared .git writable-root
                             grants via ctx.sandboxPolicy
src/writable-roots.ts        writableRoots / additionalWritableRoots resolution,
                             filtering, physical-directory check, and live
                             configured-roots registration
src/wsl-doctor-command.ts    the `/wsl-doctor` UI command row (spawns the
                             standalone doctor CLI)
src/wsl-doctor-tool.ts       the `wsl_doctor` model tool row (in-process diagnosis)
src/wsl-filesystem.ts        WslFileSystem (ctx.fs)
src/wsl-hosts.ts             WSL host registry queries (isWslHost / wslHostDistro / wslHostHandles)
src/wsl-host-skills.ts       Windows-host user skills for Layer B WSL-only lookups
src/wsl-shell.ts             WslShellExecutor (ctx.shell)
src/wsl.ts                   wsl.exe interop primitives (no DSH imports)
src/yaml-scan.ts             read-only YAML AST row scanners shared by the
                             preset helper, doctor and policy editor
```

`package.json` publishes a subset of this tree: the `files` list is the contract, and
`pnpm run lint:style` fails if an entry stops matching tracked content.

## Where the reasoning lives

- [`CHANGELOG.md`](../CHANGELOG.md) records what changed in each release. It also
  names the documentation a reader would have acted on that is no longer true.
- [`REQUIREMENTS.zh.md`](REQUIREMENTS.zh.md) is the requirements register: every
  documented behaviour commitment numbered, with where it is specified and what
  verifies it, plus the open items (Chinese, maintainer-facing, shipped in the
  npm package).
- [`README.md`](../README.md) and [`docs/README.zh.md`](README.zh.md) are the
  current-state statement; the Chinese README is authoritative and the English
  file is its translation (see the documentation map).

## Diagnostics

`pnpm run doctor` (and `pnpm run diagnose`) is the operator-facing entry
point over everything above: it probes the Windows/WSL versions, the distro
and its shell, bubblewrap, systemd/Linger, the peer floor, a fresh agent
handshake and the stale session scopes, and reports the versioned
`doctorReport` structure (`scripts/doctor.mjs`, `lib/doctor-live.js`) with a
remedy per failure. The same report answers through three surfaces: this
standalone CLI (peer-free by design, so it starts when the plugin's own
runtime is broken), the `/wsl-doctor` UI command (spawns the CLI host-side,
renders detached from model history), and the `wsl_doctor` model tool
(in-process, merging the live resident's state through `lib/doctor-live.js`).
The Settings → WSL Environment page renders the quick digest and a full read-only diagnosis;
repairable plugin-owned findings are repaired only after the user separately
starts `--fix-owned`. A run can be scoped (`--quick`, `--sections <csv>` on the CLI; `depth` /
`section` on the tool), and the report itemizes every check grouped by
distro. See [DIAGNOSTICS.md](DIAGNOSTICS.md) for the surfaces and the
verdict contract.
