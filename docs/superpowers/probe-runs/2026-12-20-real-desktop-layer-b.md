# Real desktop Layer B bridge smoke — 2026-12-20

## Environment

- Host: Windows 10.0.26300.10253, WSL 3.0.5.0.
- Desktop: running `DeepSeek Harness` window, profile `desktop`,
  `DSH_HOME=C:\Users\andyz\.dsh`.
- Installed bundle dependency is the local link
  `dsh-plugin-wsl-env` 0.39.2 under
  `C:\Users\andyz\Documents\deepseek-harness\default-workspace\dsh-plugin-wsl`.
- That mirror contains the latest local build files including
  `lib/workspace-changes-wsl.js` and `lib/run-code-guard.js`, and its
  `cordis.patch.yml` lists the `remoteWorkspaceStore: ''` defaults.
- The desktop plugin cache was refreshed after the restart:
  `.dsh/cache/dsh-plugin-wsl-env/status.json` timestamp 2026-12-20 15:59 local.

## Observed in the real desktop UI

The DSH window is healthy and the current session is a Layer A WSL session
(header `标准模式（WSL）`). Using the desktop UI, the `WSL 环境` sidebar panel
opened successfully. It showed:

- installed `dsh-plugin-wsl-env` **0.39.2** (local-link build, update check
  unavailable by design for this profile dependency);
- `ubuntu` status **正常**, checked 2026-12-20 15:59:08;
- full diagnosis: **38 ok / 1 warning / 0 failed / 4 info**;
- warning: `sandbox.isolation` is `off`, listing user/system/podman sockets
  (existing security warning, not caused by the Layer B changes);
- host, sandbox, session, config, network and Agent sections all have zero
  failures.

The plugin status cache agrees with the panel: `verdict: "ready"`,
`full: true`, `source: "user"`, counts `ok 38 / warn 1 / fail 0 / info 4`.
The existing Layer A session and its composer remain responsive.

## What was not claimed

A real remote-workspace session could not be created from this desktop:

- rc.4's `client-ui-exec-host` has the old explicit execution-host selector,
  not official remote-workspace creation (`workspaces.ts` / `Config.workspaces`
  absent; confirmed against tag commit `22a53e17f6b4c38096bfa655da76c46f2f9887b3`).
- The profile patch currently has no remote workspace store overrides; all
  bridge rows therefore have `remoteWorkspaceStore: ''` (the shipped default).
- Manually creating a placeholder and opening it as a normal Windows folder
  would run the Host preset for model shell/file tools, not the official
  remote-workspace binding. That would not be a valid Layer B end-to-end test,
  so no such synthetic session was created or reported as passing.

Therefore this run establishes: the synced plugin loads in the real desktop,
its existing WSL environment and diagnostics remain healthy, and the latest
bridge build artifacts are present in the loaded mirror. It does **not**
establish real remote-workspace UI E2E, turn summary/diff UI, or B3 remote
Host-only tool execution; those still need a plugin-owned remote-workspace
entry/session policy or the next upstream release exposing the official API.

## Regression found and fixed during this desktop smoke

While writing this report through the live desktop session, the `apply_patch`
tool failed with `cannot get property "fs" without inject`. The new
`workspace-changes-wsl` row declared `inject = []` (to keep its bundle-mount
shape minimal), while upstream's captured `workspace-changes` handlers close
over the proxy and read `ctx.fs` / `ctx.subprocess` during
`fs/write-intent`. Those reads now go through the sanctioned `ctx.get(...)`
path in commit `ac52cd5`, with a strict Cordis-style regression test
(`test/workspace-changes-wsl-strict.test.mjs`). Full `pnpm test` is 358/358.
The desktop process must be re-synced and restarted once more to load this
fix; this report records the state observed before that restart.

## Post-restart verification

After the user restarted DSH, this paragraph was written through the real
desktop session's file-edit path. `apply_patch` completed without the previous
`cannot get property "fs" without inject` failure, confirming that the
captured upstream `fs/write-intent` path now reads `ctx.fs` through the proxy's
sanctioned `ctx.get(...)` lookup.

## rc.4 legacy-host smoke overlay (prepared, pending restart)

Backed up desktop profile:
`cordis.patch.yml.bak-layer-b-smoke-20261220-1625`.
Appended a marked, removable block enabling only `ubuntu` through
`environment-wsl-config`, plus the rc.4 `tool-exec-host`,
`client-ui-exec-host` and placeholder-aware `exec-host-workspace-guard`.
All bridging rows were pointed at the isolated Windows store
`C:\Users\andyz\.dsh\layer-b-smoke-store`.

Placeholder created for marker id `2b90864b3ac67074`:
`C:\Users\andyz\.dsh\layer-b-smoke-store\2b90864b3ac67074\dsh-plugin-wsl-env`,
standing for `wsl-ubuntu` cwd
`/home/andy/Projects/dsh/plugins/dsh-plugin-wsl-env`. The WSL repository was
not modified. Rollback is restoring the backup profile and removing the smoke
store (and its workspace entry after the test).

First restart with only the manual rows loaded the Host half but not the
browser client: the new-session mode menu still showed only built-in presets.
rc.4's README confirms `@deepseek-ai/dsh-client-ui-exec-host` is a profile
bundle carrying both the Host Remote and the browser option. The profile
`package.json` was backed up as `package.json.bak-layer-b-smoke-20261220-1640`
and that package was appended to `dsh.profile.bundles`; the duplicate manual
rows for `exec-host`, `tool-exec-host` and `client-ui-exec-host` were removed
from the patch overlay. The placeholder was added through the real UI as
workspace `f880a19e-0a48-4c8a-8aef-7372358c4974`, which created
`session-577f5102-b414-4157-bc20-ee4e2256ce8e`. A second restart is required
to load the browser bundle.

Second restart loaded the browser bundle: the real new-session composer showed
the execution-host dropdown (initially `本机`), and Session environment panel
showed a host row. Opening the menu listed only SSH-config hosts plus `本机`,
not `wsl-ubuntu`. Root cause: profile patch top-level entries only override an
existing row; the newly named `environment-wsl-config` and
`exec-host-workspace-guard` entries were ignored because new rows must be
under `- insert:`. The smoke profile now uses two proper insert blocks.
Repository examples carried the same mistake; `examples/environment-wsl...`
and `examples/exec-host-wsl...` were corrected, the execution-host example now
documents adding `@deepseek-ai/dsh-client-ui-exec-host` to
`dsh.profile.bundles`, bilingual configuration/exec-host-tools docs were
updated, and the example composition/style tests now enforce inserted rows.
A third restart is required to load the inserted WSL provider and guard.

## Final real-desktop result and upstream blocker

After the third restart the inserted rows loaded: the host menu listed
`ubuntu` (display name) as well as the SSH hosts. Selecting `ubuntu` opened
rc.4's remote directory browser but it reported `无法连接 ubuntu。请确认它正在运行且可访问`.
A direct plugin transport open from WSL Node succeeded, and Windows Electron
Node direct transport open also succeeded until full ExecHostFiles RPCs were
used. Reproducing `capabilities -> files.resolve -> files.listDir` with the
desktop's own app.asar rc4 packages (`ExecHostRegistry`, `ExecHostFiles`) under
Windows Electron Node gave the concrete error:

`ExecHostError: ... environment-wsl daemon exited with code 1 ...
Unable to deserialize cloned data due to invalid or unsupported version.`

Version evidence:
- Windows Desktop Electron Node: Node 24.22.3, V8
  `15.2.124.45-electron.0`.
- WSL managed official Node: Node 24.22.3, V8 `13.6.233.17-node.63`.
- WSL system Node: Node 26.14.0, V8 14.6; from Windows Electron Node it
  still failed; inside WSL Node, the same transport + ExecHostFiles succeeded
  (`capabilities`, `resolve`, `listDir` returned 206 entries in a probe).
- app.asar and WSL `dsh-exec-host/lib/daemon.js` and the WSL cached
  `daemon-1.js` all have SHA-256
  `87e0bdb9998ba25c3d3fd9f4b68c228c70eb8bfb57e8bb920e58913e712acede`.
- rc.4 `dsh-exec-host/lib/index.js` and `daemon.js` use `node:v8`
  serialize/deserialize for their frames.

Thus the WSL provider, daemon and bwrap transport work; the failure is the
upstream rc.4 exec-host wire encoding not being compatible between Electron's
V8 and official Linux Node V8. This is not fixable in the current plugin rows
without replacing the upstream protocol/transport. The rc.4 legacy host
selector therefore cannot be used as a real Desktop Layer B entry yet.

Cleanup: restored desktop `cordis.patch.yml` and `package.json` from the
saved backups, removed the generated test workspace entry and test session,
removed the smoke placeholder store, removed the temporary mirror shim and
probe scripts. Backups are kept under the profile directory.

## Follow-up: matching Electron V8 runtime works without a custom V8 fork

The Electron incompatibility can be avoided by running the WSL daemon under
the official Linux Electron binary's Node mode instead of an official Node
distribution. A cached Linux Electron 44.10.2 reports Node 24.22.2 / V8
`15.2.124.45-electron.0`, the exact V8 build reported by the Desktop
Electron 44.11.5 Host. A temporary `ELECTRON_RUN_AS_NODE=1` wrapper around
that binary, used as `nodePath` in an isolated reproducer, made the Windows
Host's full `ExecHostRegistry.capabilities -> ExecHostFiles.resolve ->
listDir` flow succeed and return 206 entries for `/home/andy`. The probe was
removed afterwards; normal plugin runtime support for a pinned Electron
runtime is not implemented yet and must not spoof Node's version gate.

## Electron runtime resolves the V8 blocker in a real Desktop session

The opt-in `daemonRuntime: electron` implementation (commit `b506692`) was
provisioned with official Linux Electron 44.11.5 (SHA-256 checked, extracted
at `~/.cache/dsh-wsl/environment/electron/44.11.5/linux-x64/electron`) and
loaded through a rollback-safe desktop smoke overlay.

Real desktop results after restart:

- The host menu listed `ubuntu`; selecting it opened the remote directory
  browser at `/home/andy`, showing real directories (`Documents`, `Projects`,
  etc.) instead of "cannot connect".
- Entering `/home/andy/Projects/dsh/plugins/dsh-plugin-wsl-env` in the browser
  listed the real repository files. Clicking Open committed the selection;
  the draft header showed `ubuntu · /home/andy/Projects/dsh/plugins/…`.
- The placeholder-aware guard accepted the matching `wsl-ubuntu` marker.
- A real session titled `Layer B Desktop Smoke Test` was created in workspace
  `9ff54b5b-8bc3-4f82-ae18-ba09e657fdb7`; session file
  `session-c1b685b3-fd42-41c2-90f9-940288848fc9/session.v4.jsonl.zstd` persisted.
- The model's read-only report confirmed: remote cwd
  `/home/andy/Projects/dsh/plugins/dsh-plugin-wsl-env`, hostname `AZLW` from
  remote `/proc/sys/kernel/hostname`, repository inventory via glob/read,
  `package.json` name `dsh-plugin-wsl-env` version `0.39.2`, and grep found
  `daemonRuntime` in `src/environment-wsl-config.ts`. No files were modified.
- Active systemd scope command evidence:
  `bwrap ... -- env ELECTRON_RUN_AS_NODE=1
  /home/andy/.cache/dsh-wsl/environment/electron/44.11.5/linux-x64/electron
  /home/andy/.cache/dsh-wsl/environment/p1/87e0.../daemon-1.js serve --stdio --ripgrep /usr/bin/rg`.

Remaining real UI gap found by the same session: the rc.4 desktop standard
preset exposes `pwsh`, `terminal_open`, `run_code` and other local-only tools,
not a bound `bash`; those calls were refused for host `wsl-ubuntu`, so the
requested bash `pwd/hostname/ls` portion did not run. The model succeeded with
bound `read`/`grep`/`glob`. This is a tool-surface gap, separate from the now
working Electron V8 file transport.

At the time of writing the smoke overlay/profile edits remain loaded only for
inspection of this live session; restore the `.bak-electron-runtime-20261220`
files and remove the smoke store/workspace/session when done.
