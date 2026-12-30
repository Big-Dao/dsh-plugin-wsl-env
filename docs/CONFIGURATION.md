# Configuration

[中文](CONFIGURATION.zh.md)

## Profile patches

Store profile settings in `$DSH_HOME/profiles/<name>/cordis.patch.yml`. Use
[`examples/profile.cordis.patch.yml`](../examples/profile.cordis.patch.yml) as a
starting point; the shipped bundle already mounts `environment-wsl-config` by default. The bundled [`cordis.patch.yml`](../cordis.patch.yml) lists the
rows and values shipped by this plugin.

A profile layer can target a top-level row by `id`. Plugin rows at that level
include `fs-routing`, `directory-picker-wsl`, `subprocess-wsl`, `sandbox-wsl`,
`wsl-shell-env`,
`wsl-preflight`, `auto-preset`, `wsl-cwd-prompt`, `wsl-worktree-grants`,
`wsl-update-check`, `wsl-preset-meta`, `wsl-doctor-command`, `wsl-status`, `wsl-plugin-update`,
`wsl-policy`, `wsl-workspace-migration`, `wsl-session-modes`, `wsl-session-modes-route`, `wsl-env-client-host`, and `preset-wsl`. The `wsl-shell`, `wsl-fs` and
`wsl-doctor-tool` rows are nested inside `preset-wsl.config.plugins`; a profile
entry targeting those ids directly is ignored with a `patch: entry <id> not
found` warning.

> **Visual policy editor**: To configure default `distro`, `sessionSandbox`, `agentBackend`, sandbox postures, `writableRoots` toolchain caches, and `denyReads` without editing YAML by hand, use the **Sandbox & toolchain cache policy** card inside the standalone **Settings → WSL Environment** page (supports probing existing npm / pnpm / yarn / cargo / pip-uv / go caches in a distro one path at a time — a two-path preset such as `cargo` never reports a missing sibling as present — one-click creation of missing `writableRoots` directories (no second confirmation: `mkdir -p` only completes already-granted paths, and a granted path the probe did not see is marked ⚠), and atomically synchronizing `preset-wsl`, `subprocess-wsl`, `fs-routing`, and `sandbox-wsl` while preserving unrelated entries). Restart DeepSeek Harness after saving for provider configs to reload.

A root-level `- id: wsl-shell` / `wsl-fs` entry patches a top-level row that
does not exist in the shipped composition, so it is ignored with a warning.
An entry indented under `- insert:` is a different thing: it adds a real
top-level row, which is how a probe profile can mount these providers without
the preset. The doctor's `config.preset-trap` check only reports the former.

A row's `config` is replaced as a whole. Include any non-default values from
the bundled row that you want to retain. This matters most for `preset-wsl`,
whose config contains the complete preset and its nested plugins.

### WSL as an execution host (default for new WSL workspaces)

Layer B is now the default for WSL workspaces and still relies on the official
Execution Host bundle `@deepseek-ai/dsh-client-ui-exec-host`: the plugin no
longer repeats the official generic rows `exec-host` or `exec-host-policy`,
and only provides the WSL transport, `environment-wsl-config` and placeholder
routing. With the official bundle enabled, the official remote-workspace entry creates
placeholders and Sessions. Without the official bundle, new WSL workspaces stay on Layer A and
automatic migration does not run; old Layer A Sessions and pre-WSL `standard`
Sessions repaired to A on open keep using the WSL-ENV interface (Layer A),
while a B placeholder target is unavailable. The `wsl-workspace-migration` row still mounts: its status route
answers `officialBundleAvailable: false`, the panel shows guidance to enable
the official bundle, rollback remains available, queued rollback requests are
still consumed, and queued retry requests stay queued for a later start. The
`environment-wsl-config` row still activates and stays dormant
until `execHosts` appears, so it does not block enabling or updating the
plugin. No global host dropdown is added to ordinary new sessions.

The client wraps `workspaces.create`: in the default `b` mode, adding a WSL
folder through the normal Add workspace flow creates a Layer B placeholder
workspace; eligible existing Layer A workspaces are migrated once at first
launch. `autoMigrate: false` disables only the automatic batch migration, and
new workspaces still use Layer B; `defaultMode: a` is the operator's emergency
fallback and disables both transparent conversion and automatic migration.
Migration rules, the journal, the CLI and rollback are in
[Layer B migration](MIGRATION.md#layer-b-migration).

### WSL as an execution host (advanced overrides)

[`examples/exec-host-wsl.cordis.patch.yml`](../examples/exec-host-wsl.cordis.patch.yml)
puts WSL distributions on the official `ctx.execHosts` axis. First add
`@deepseek-ai/dsh-client-ui-exec-host` to the profile `package.json`
`dsh.profile.bundles`: that official bundle provides the `exec-host` registry,
SSH discovery, and `exec-host-policy` routing. The plugin only contributes
the `environment-wsl-config` and other WSL rows and no longer repeats those
generic rows. The distro needs `bubblewrap`. When it has no compatible Node, the
provider installs the upstream pinned Node 24.22.3 into
`~/.cache/dsh-wsl/environment/node/`; set `bootstrapNode: false` to require the
distro's own Node instead. Bootstrap detects `uname -m` and libc inside the
distro: glibc x86_64/arm64 select `linux-x64`/`linux-arm64`, while musl x86_64
(such as Alpine) selects the upstream-pinned `linux-x64-musl`; arm64 musl has
no pinned build and fails with a clear remedy. That musl build still
dynamically needs the distro C++ runtime (`libstdc++.so.6` / `libgcc_s.so.1`;
on Alpine run `apk add libstdc++` first); when absent, the bootstrap failure
prints the loader error and that remedy. Extraction prefers `tar` and
falls back to `python3`'s `tarfile` on minimal images without `tar` (the
openSUSE Tumbleweed WSL image ships neither `tar`, `gzip`, nor `unzip`).

The execution-host daemon's `--ripgrep` is automatically installed and verified
too: the provider probes the distro `rg` (or an explicit `ripgrepPath`) and
requires the first line of `rg --version` to report ripgrep 14.0.0 or newer.
When it is missing or older, the provider downloads the upstream-pinned
`@vscode/ripgrep` 1.18.0 package from the npm registry by default (selecting
`linux-x64`, `linux-arm64`, `linux-arm`, `linux-ia32`, `linux-riscv64`, or
`linux-s390x` from `uname -m`), verifies the tarball's SHA-512 SRI on the host
(64 MiB size cap), extracts it in the distro, verifies the SHA-256 and
`--version` of `package/bin/rg`, and atomically publishes it to
`~/.cache/dsh-wsl/environment/ripgrep/<version>/<target>/` (`rg` plus
`executable.sha256`); extraction falls back to `python3` when `tar` is absent. Set `bootstrapRipgrep: false` to disable installation and
`ripgrepSource` to use a mirror (default `https://registry.npmjs.org`). An
explicit absolute `ripgrepPath` that is missing, not executable, or older than 14
fails directly instead of falling back to the managed install. A failed
bootstrap degrades gracefully (the daemon starts without `--ripgrep`). This
bootstrap serves only the Layer B daemon; Layer A `glob`/`grep` still call the
distro `rg` directly.

**V8-compatible runtime for rc.4 Desktop (opt-in)**: rc.4 `dsh-exec-host`
sends frames with `node:v8`; the Windows Desktop Electron V8 is incompatible
with official Linux Node. If selecting an execution host reports
`Unable to deserialize cloned data`, set `daemonRuntime: electron` on the
`environment-wsl-config` row (default remains `node`). Electron mode runs the
daemon through the official Linux Electron executable with
`ELECTRON_RUN_AS_NODE=1`, and fails closed unless its `process.versions.v8`
exactly matches the Host's. `electronVersion` empty follows the Host Electron
version (checksums for 44.11.5 linux-x64/arm64 are built in); other releases
need `electronSha256`. `electronPath` may name an already-installed Electron
binary inside the distro; otherwise the zip is downloaded from `electronSource`
(default GitHub Electron releases), SHA-256 verified, and extracted to
`~/.cache/dsh-wsl/environment/electron/<version>/<arch>/electron` (needs
`unzip` in the distro, falling back to `bsdtar`, `python3`, or Perl's
`IO::Uncompress::Unzip` when it is absent; if none exists, preparation installs `unzip`
as distro root and retries the upload without downloading the archive again; about 220 MB extracted). If the Electron probe
reports missing shared libraries (a minimal Debian, Fedora, openSUSE or Arch lacks glib/GTK/NSS/ALSA),
preparation uses the distro's package manager (`apt-get`, `dnf`, `zypper` or `pacman`) as root through
`wsl.exe -u root`, installs the required runtime packages, and retries the probe; unknown package
managers return a clear failure. Use this only as an opt-in on
rc.4 Desktop where Electron/node:v8 crosses the Host boundary.

`exec-host-policy` pins the Session to the WSL host a person picks in the
New Session option and the model treats it as its only machine. Only tools
that declare execution-host support run there; [EXEC-HOST-TOOLS.md](EXEC-HOST-TOOLS.md)
lists the bound surface and the local-only/bridged tools (`document_*`, `present`, `lsp`, `load_workspace_dependencies`, worktrees). This is a separate path from the
`preset-wsl` shell/fs takeover: the host serves host-aware tools, while the
preset keeps the full WSL surface (shell, files, search, terminals) for the
Session. Both can be mounted together, but the Session's workspace must still
be a `\\wsl.localhost\<distro>\...` path for `preset-wsl` to select the same
distro; the New Session host option alone does not move the local workspace.

Layer B accepts only WSL-native directories: the explicit `environment-wsl`
`cwd` and `workspaceRoot` take an absolute Linux path inside the distro or a
same-distro WSL UNC path; Windows drive paths, foreign UNC shares and
`/mnt/<drive>` are rejected while the transport is created, and same-distro
UNC is normalized to its Linux path. The target and stages are in the repository
Layer B plan `docs/superpowers/plans/2026-12-20-layer-b-convergence.md` (not
shipped in the npm package).
`file-reference-wsl` also reads the same `remoteWorkspaceStore`, so `@` file
references for a remote placeholder workspace use the routed root `ctx.fs`
index; the empty default now points at the same
`$DSH_HOME/data/client-ui-exec-host/workspaces` as the official
`client-ui-exec-host.workspaces` (upstream `LocalFileReferenceService` limits `maxResults`, `maxEntries`, and `excludedDirectories` keep their defaults).
`wsl-shell-env` reads the same key to derive the distro from the placeholder
marker and contributes `DSH_WSL_DISTRO`/home/shell/ports facts.
`wsl-preflight` reads the same key and runs the same bwrap/session-sandbox
startup advisories for remote-placeholder sessions.
`wsl-cwd-prompt` reads the same key to render the remote POSIX cwd and policy
root in model context instead of the Windows placeholder spelling.
`wsl-open-in-app` reads the same key to map a remote placeholder path to its
Remote-WSL editor URI.

#### `environment-wsl-config` / `environment-wsl`

Layer B `environment-wsl-config` (auto-discovers installed WSL distros) and `environment-wsl` (explicit single distro) share the keys below. When overriding `environment-wsl-config` manually in profile `cordis.patch.yml`, keep `daemonRuntime: electron` (Cordis replaces a row's `config` whole without deep merging); the **Settings → WSL Environment** Policy Card syncs the 8 shared policy keys plus the outer `sandboxMode` while preserving that default.

| Key | Default / shipped | Description |
|---|---|---|
| `wslPath` | `wsl.exe` | Path to the `wsl.exe` executable. |
| `distro` | `''` | `environment-wsl` only: required target WSL distro name. |
| `handle` | `''` | `environment-wsl` only: custom `execHosts` handle (empty defaults to `wsl-<distro>`). Fully supported: every plugin row resolves the handle's distro through the host registry. |
| `displayName` | `''` | `environment-wsl` only: custom UI display label (empty defaults to distro name). |
| `cwd` | `''` | `environment-wsl` only: default WSL-native working directory inside the distro (empty defaults to distro `$HOME`). |
| `workspaceRoot` | `''` | `environment-wsl` only: explicit outer `bwrap` writable root (empty defaults to `cwd` or distro `$HOME`). |
| `sandbox` | `true` (shipped) | Wrap the daemon inside an outer `bwrap`; setting `false` is equivalent to `sandboxMode: danger-full-access` and disables the missing-`bwrap` fail-closed check. |
| `sandboxMode` | `workspace-write` (shipped) | Outer daemon `bwrap` mode: `workspace-write`, `read-only`, or `danger-full-access`. Setting `danger-full-access` removes the outer `bwrap` (allowing `danger-full-access` sessions to reach `/dev/kvm`, `sudo`, and paths outside `$HOME`); confined sessions still run inside the upstream inner `bwrap`, but outer-only hardening no longer applies to Layer B and `doctor` reports `environment.unconfined`. |
| `sessionSandbox` | `auto` (shipped) | Persistent systemd user scope stance for the daemon: `auto`, `true`, or `false`. |
| `daemonRuntime` | Host-detected; shipped `electron` | Daemon runtime: `electron` (matches Desktop Electron V8) or `node`. Keep `electron` explicitly when overriding manually. |
| `autoInstallSystemLibs` | `false` | Allow root package-manager installation of missing Electron runtime system libraries; off by default. |
| `electronPath` | `''` | Preinstalled Linux Electron binary path inside the distro; empty provisions the pinned release. |
| `electronVersion` | `''` | Override the pinned Electron version when bootstrapping. |
| `electronSha256` | `''` | Expected SHA-256 hex digest when overriding Electron version or mirror. |
| `electronSource` | `https://github.com/electron/electron/releases/download` | Electron release download base URL (the ~120 MB download / ~220 MB extracted Linux Electron zip is fetched by the Host from `BASE/v<version>/electron-v<version>-<target>.zip` under this base). May point to a mirror base with the same directory layout (for example `https://npmmirror.com/mirrors/electron`); restart DSH after editing. The archive SHA-256 (pinned or `electronSha256`) is always verified, so a mirror cannot substitute bytes. When the first download fails, the **Settings → WSL Environment** live-health region shows the error detail, a one-click **Retry download** button (`POST /api/wsl-env/status?action=runtime-retry&distro=<name>`, single-flighted through `wslEnvironmentRuntime`), the current source and a copyable `electronSource` mirror config line. |
| `writableRoots` | `[]` | Extra writable directories for the outer `bwrap` and `execHosts.define()` (synced with `wsl-shell` / `wsl-fs` / `sandbox-wsl`). |
| `writableRootsByDistro` | `{}` | Per-distro overrides of `writableRoots` (an empty list grants nothing extra in that distro). |
| `readonlySubpaths` | `[]` | Physical Linux subpaths inside the workspace or writable roots re-bound read-only with `--ro-bind` under `workspace-write`. |
| `remoteWorkspaceStore` | `''` | Official remote-workspace placeholder store path (empty selects the default store); outer `bwrap` auto-binds registered Layer B workspaces outside `$HOME` after verifying each is a physical non-symlink directory (missing, symlinked, or `denyReads`-conflicting entries skip non-fatally with a warning, and newly registered workspaces recycle an idle daemon automatically). |
| `allowDevices` | `[]` | Optional device passthrough allowlist; accepts only `["kvm"]` today (mapped to the distro's physical `/dev/kvm` character device) and is off by default; manageable from the **Settings → WSL Environment** Policy Card (fixed allowlist toggle with inline risk warning and confirmation bar), synced across `environment-wsl-config`, `wsl-shell`, and `sandbox-wsl`. Before binding, the node is verified inside the distro as an existing, non-symlink character device; only then is `--dev-bind /dev/kvm /dev/kvm` appended after `--dev /dev`. A missing, symlinked or non-character node is skipped with a diagnostic log line and never fails the daemon. In Layer B the upstream inner `bwrap` still applies its hard-coded `--dev /dev` to `workspace-write` / `read-only` sessions, so the outer passthrough is visible only to `danger-full-access` sessions; exposing a device node increases the kernel attack surface reachable by the confined process, and `enforcement` stays `partial`. |
| `denyReads` | `[]` | Sensitive distro paths masked by the outer `bwrap` (applies to Layer B only while the outer layer is active). |
| `socketIsolation` | `off` | Socket masking stance in the outer `bwrap`: `off`, `session-bus`, or `strict` (applies to Layer B only while the outer layer is active). |
| `interopVisibility` | unset; effective default `visible` | WSL interop visibility in the outer `bwrap`: `visible`, `masked`, or `disabled` (applies to Layer B only while the outer layer is active). |
| `networkIsolation` | `inherit` | Network namespace policy for the outer `bwrap`: `inherit` or `none` (applies to Layer B only while the outer layer is active). |
| `nodePath` | `node` | Explicit in-distro Node executable path or command name. |
| `bootstrapNode` | `true` (shipped) | Auto-install the upstream-pinned Node 24.22.3 when no compatible Node exists. |
| `nodeSource` | `https://nodejs.org/dist` | Node tarball download mirror base URL when `bootstrapNode` is enabled. |
| `daemonPath` | `''` | Explicit path to upstream `daemon.js` (empty resolves from installed `@deepseek-ai/dsh-exec-host`). |
| `bootstrapRipgrep` | `true` (shipped) | Auto-install the upstream-pinned `@vscode/ripgrep` 1.18.0 when no compatible `rg` (>= 14.0.0) exists. |
| `ripgrepPath` | `''` | Explicit in-distro `rg` path or command name; empty auto-probes. |
| `ripgrepSource` | `https://registry.npmjs.org` | npm registry base URL for bootstrapping pinned `@vscode/ripgrep`. |
| `include` | `[]` | `environment-wsl-config` only: optional distro allowlist; empty includes all discovered distros. |
| `exclude` | `["docker-desktop", "docker-desktop-data"]` | `environment-wsl-config` only: distros skipped during discovery. |
| `pollIntervalMs` | `0` | `environment-wsl-config` only: background refresh interval in ms; `0` discovers once on mount. |
| `killGraceMs` | `2000` | Additional grace (ms) added to caller `killGraceMs` before `SIGKILL` on daemon shutdown. |

In the tables below, **shipped** marks a value explicitly set in the bundled
row. Other values are schema defaults. An omitted key uses the schema default.

## Configure `wsl-shell` and `wsl-fs`

These rows are nested inside `preset-wsl`. Use the helper to change their
settings:

```bash
pnpm run preset --distro Ubuntu --session-sandbox false
# Or run directly without cloning when installed via npm/DSH:
npx dsh-wsl-preset --distro Ubuntu --session-sandbox false
```

Supported edits are `--distro`, `--session-sandbox`, `--sandbox`,
`--mask-windows-drive`, `--interop-visibility`, `--network-isolation`, `--socket-isolation`, `--strict`, `--agent-backend`, `--deny-reads` and
`--writable-roots`, `--display-name`, and `--description`. Without `--out`, the helper
prints the full `preset-wsl` block to merge into the profile manually. Use
`pnpm run preset --check <file>` to detect profile layers that target nested
rows directly; on detecting them it prints the block to use. `--out` replaces
the entire destination file, including other overrides, even when it already
contains a `preset-wsl` row. It refuses to replace an existing file without
that row unless you pass `--force`. Prefer manual merging for existing profiles.

To edit the preset manually, replace the entire `preset-wsl` row. Its config is
not deep-merged: preserve `id`, `order`, and every item in `plugins`. Copy the
current block from the profile's `cordis.patch.yml`, then change the nested
values. Re-copy it after a plugin upgrade that changes the preset.

### Preset display name

`preset-wsl` and the Layer B `preset-wsl-exec-host` declarations carry
Chinese `name`/`description` copy. The upstream preset registry does not translate
user-authored metadata, so the plugin's own `wsl-preset-meta` row displays those
**shipped Chinese labels** in English on a non-Chinese UI (for example
`WSL environment`); a Chinese UI keeps them as declared, and switching the
language refreshes the picker and session header without a restart. Operator-authored
`name`/`description` values are never rewritten. To pin custom display copy, run
`pnpm run preset --display-name 'WSL environment' --description '…'` to generate
the full-row override block (all other keys still need to carry the preset's complete
config as described above).

### `wsl-shell`

| Key | Default / shipped value | Description |
|---|---|---|
| `distro` | `''` (shipped) | Empty or `auto` follows the request workdir's distro. `default` selects WSL's default distro; a name pins commands to that distro. |
| `shell` | `''` | Empty resolves the distro user's login shell (`getent passwd`, then `$SHELL`). When both probes fail the command errors out instead of running under another shell — set an absolute Linux path here to pin one. |
| `loginShell` | `true` (shipped) | Use login semantics for POSIX shells. Non-POSIX shells use their own command form. |
| `agent` | `true` | Use the resident agent. If it is unavailable, commands use the one-shot `wsl.exe` path. Set `false` to always use that path. Cwd and sandbox refusals are returned directly. |
| `agentBackend` | `auto` (shipped) | `auto` selects the packaged static-musl binary at `agent/native/linux-<arch>/dsh-wsl-agent` or the `DSH_WSL_AGENT_NATIVE` override; otherwise it uses the shell agent. `native` fails if it cannot prepare; `shell` forces the shell agent. Applies to commands, shared reads, and all confined writes (both session runtimes and per-policy confined write residents when session runtime is off or falls back): a confined write resident re-selects its entry on every start and runs either the native binary directly or `sh wsl-agent.sh` under the exact same `bwrap` profile. When the native cache path is masked by `denyReads` or `interopVisibility: masked` (`/mnt`), `auto` falls back to the shell confined resident while `native` refuses explicitly. |
| `sessionSandbox` | `false`; shipped `auto` | `auto` (shipped default) runs the session in a persistent systemd user scope when systemd and Linger are ready, and falls back to per-command `bwrap` confinement otherwise. `true` requires the scope strictly (`agent: true`, systemd as PID 1, `systemd-run`, and `loginctl enable-linger <user>`). `false` always uses a per-command sandbox. The result reports `sessionScope: 'session'` or `'per-command'`. |
| `sandbox` | `true` | Confine commands with `bwrap`. A missing or unusable `bwrap` fails closed. `false` runs commands without confinement. |
| `interopVisibility` | Unset; effective default is `visible` | `visible`, `masked`, or `disabled`. See [Windows interop](#windows-interop). |
| `socketIsolation` | `off` | Which socket surfaces a confined process cannot reach: `off`, `session-bus`, or `strict`. See [Socket isolation](#socket-isolation). |
| `networkIsolation` | `inherit` | Network namespace policy for confined commands: `inherit` (share the distro network stack) or `none` (pass `--unshare-net` to `bwrap`, leaving loopback only). Applied identically across resident, one-shot fallback, and session-runtime profiles; with `sessionSandbox` active, `none` derives its own session runtime. Inert under `danger-full-access` and `sandbox: false`. While Windows interop stays reachable, `enforcement` remains `partial`. |
| `denyReads` | `[]` | Distro paths hidden from a confined session (`~` allowed). Commands see an empty read-only directory or a file whose content cannot be read — a plane that takes `interopVisibility: masked` plus `socketIsolation: strict` as its precondition, so under the default configuration only the direct read is stopped; the read and list tools report `FS_READ_DENIED` for a listed path, and the search tool refuses a search whose target is one. The listed paths have to lie on the distro's own file system; a path on the Windows drive is refused. Write the same list on `wsl-shell`, `wsl-fs` and `subprocess-wsl`; the three rows do not follow each other. See [Hidden paths (denyReads)](#hidden-paths-denyreads). |
| `allowDevices` | `[]` | Optional device passthrough allowlist; accepts only `["kvm"]` today and is off by default; manageable from the **Settings → WSL Environment** Policy Card and synced across `environment-wsl-config`, `wsl-shell`, and `sandbox-wsl`. Each name is first verified inside the distro as an existing, non-symlink physical character device, then bound with `--dev-bind` after `--dev /dev`; a missing or invalid node is skipped with a diagnostic instead of failing the command. Applied consistently to per-command profiles, the resident agent, session runtimes and the one-shot fallback (Layer A `workspace-write` / `read-only` commands see the device; `danger-full-access` already skips `bwrap`). Exposing a device node widens the kernel attack surface; `enforcement` stays `partial`. Not offered on `wsl-fs` / `fs-routing`. |
| `writableRoots` | `[]` | Extra distro directories granted read-write under `workspace-write` (`~` allowed), for toolchain caches and the like. A linked worktree's shared Git directory is granted automatically by the `wsl-worktree-grants` row since 2026-12-01 (mirroring upstream `sandbox-policy-git`); manual entries still work. Each entry must be an existing physical directory; entries already inside the workspace, `/tmp` or `/dev/shm`, or nested inside another grant, are ignored. Put the same list on `wsl-fs`. On a multi-distro machine, `writableRootsByDistro` overrides this list per distro (an empty list grants that distro nothing extra); write the same mapping on `wsl-fs` and `sandbox-wsl`. Before adding its automatic grant, `wsl-worktree-grants` checks these row-level grants too: when an existing `writableRoots` entry already covers the shared Git directory, it adds nothing, because the session could then forge the worktree pointers through that existing writable root. See [Toolchain caches](#toolchain-caches-and-extra-writable-roots). |
| `remoteWorkspaceStore` | `''` (shipped) | Official remote-workspace placeholder store, the same path as `fs-routing` / `sandbox-wsl`; empty selects the default store. Used only to normalize a shared-policy `additionalWritableRoots` entry that names a same-distro Layer B Windows placeholder through its marker into the Linux path; ordinary Windows paths, another distro's placeholder and a broken marker still fail closed. |
| `cwd` | `''` | Default workdir. Empty uses the distro user's home. |
| `timeoutMs` / `maxTimeoutMs` | `120000` / `600000` (shipped) | Default per-call timeout and the maximum timeout a call may request. |
| `wslPath` | `wsl.exe` | Path to `wsl.exe`. |
| `hostCwd` | Unset | Windows workdir for the `wsl.exe` process. Defaults to `%SystemRoot%` when available. |
| `forwardEnv` | `[]` | Additional host environment names to forward through `WSLENV`. See [Environment forwarding](#environment-forwarding). |

### `wsl-fs`

| Key | Default / shipped value | Description |
|---|---|---|
| `distro` | `''` (shipped) | Empty or `auto` follows the target path's distro. `default` selects WSL's default distro; a name pins the filesystem. |
| `restrictToDistro` | `true` (shipped) | With a pinned distro, refuse paths in another distro's share with `FS_OUTSIDE_DISTRO`. |
| `sandbox` | `true` | Check writes against the sandbox policy. Confined writes fail closed if `bwrap` is unavailable. |
| `sessionSandbox` | `false`; shipped `auto` | Use the same session runtime as `wsl-shell`. `auto` (shipped default) falls back to a per-policy confined resident when the session runtime is unavailable. |
| `interopVisibility` | Unset; effective default is `visible` | `visible`, `masked`, or `disabled`. Same key as on `wsl-shell`; applies to confined writes and their session runtime. Keep both rows' effective value equal, or the command and write planes get separate runtimes. See [Windows interop](#windows-interop). |
| `socketIsolation` | `off` | Same stance as on `wsl-shell`; the confined write resident and its session runtime use it. Keep the command, write and routing rows equal. See [Socket isolation](#socket-isolation). |
| `denyReads` | `[]` | Distro paths hidden from this row's file tools (`~` allowed). The read and list tools report `FS_READ_DENIED` for a listed path and the mutation tools refuse it too; `listDir` omits listed children. The confined write resident carries the same masks, so it shares the command plane's mount table. An entry on a case-insensitive file system (a Windows drive, say) is refused. Write the same list on `wsl-shell`, `wsl-fs` and `subprocess-wsl`; the three rows do not follow each other. See [Hidden paths (denyReads)](#hidden-paths-denyreads). |
| `writableRoots` | `[]` | Same key and rules as on `wsl-shell`. Confined writes and commands must see one mount table, so configure the same list on both rows; the per-distro `writableRootsByDistro` mapping must also stay identical across `wsl-shell`, this row and `sandbox-wsl`. See [Toolchain caches](#toolchain-caches-and-extra-writable-roots). |
| `remoteWorkspaceStore` | `''` (shipped) | Same official remote-workspace placeholder store as `wsl-shell`. Normalizes a same-distro Layer B Windows placeholder writable root in the shared policy into its Linux path; every other Windows path still fails closed. |
| `cwd` | `''` | Base directory for relative paths. Empty uses the distro user's home. |
| `watchMaxDepth` | `0` | Watch the full tree. A positive depth uses bounded polling and can miss changes below the bound until a change above it triggers the callback. |
| `wslPath` | `wsl.exe` | Path to `wsl.exe`. |
| `diffBasisMaxBytes` | `10485760` | UTF-8 byte limit per side of an overwrite diff. Larger files are written without a diff. |

### Toolchain caches and extra writable roots

The default `workspace-write` grants only the session workspace and the temp
areas (`/tmp`, the distro's real `/tmp` under the session runtime). npm, pnpm,
cargo and friends keep their package caches under `$HOME`, so installing a
dependency that is not already cached fails with `EROFS`. Configure the same
list on the **nested** `wsl-shell` and `wsl-fs` rows (confined commands
dispatched through `ctx.sandbox` also need the same list on `sandbox-wsl`);
`pnpm run preset --writable-roots '~/.npm,~/.cache'` writes both into the
printed `preset-wsl` block, or edit the block by hand:

```yaml
              - id: wsl-shell
                config:
                  writableRoots: ['~/.npm', '~/.cache', '~/.local/share/pnpm']
              - id: wsl-fs
                config:
                  writableRoots: ['~/.npm', '~/.cache', '~/.local/share/pnpm']
```

Rules:

- `~` and `~/...` expand against the distro user's home; every other entry must
  be an absolute Linux path.
- The directory must already exist and must be a physical directory (symlinks
  are refused). Create it with `mkdir -p` first, or let one unconfined command
  create it. The Policy Card's **Create missing dirs** action likewise requires
  every path segment from the expanded root to the target to be a real
  directory; a link on the final segment or any ancestor is refused and no
  directory is created through it.
- Entries already inside the workspace, `/tmp` or `/dev/shm`, or nested inside
  another grant, are ignored: they are already writable, and binding them would
  only add a symlink-redirection risk.
- Keep both rows equal; otherwise commands and confined writes can see
  different mount tables, and the session runtime keys diverge.
- It applies only to `workspace-write`. `read-only` ignores it, and
  `danger-full-access` does not go through the sandbox at all.
- Security boundary: executable content in a granted directory (for example a
  package cache's binaries) can be used by a later build or command. This is an
  explicit narrowing of the sandbox, not a way to turn it off; `enforcement`
  stays `partial`.
- The shared `sandboxPolicy.additionalWritableRoots` is honored too (same-distro
  UNC or Linux spelling); a same-distro Layer B Windows placeholder path is
  normalized to its Linux path through the `remoteWorkspaceStore` marker. The
  shared policy applies to the whole profile; when the same profile also
  serves Windows sessions, prefer the plugin key above.

**Per-distro overrides (`writableRootsByDistro`).** The `writableRoots` list
above is shared: every distro without its own entry uses it. On a machine with
several distros the cache usually exists in only one of them, while the runtime
checks every granted root's physical presence in each distro and refuses that
distro's entire set of confined commands and file writes when one is missing —
a shared list would make the other distros unusable for the whole session. All
three writable-root rows accept per-distro overrides:

```yaml
writableRoots: ['~/.npm']                       # shared list: every distro without its own entry
writableRootsByDistro: {"ubuntu":["~/.npm","~/.cache"],"Debian":[]}
```

Rules:

- The key is a distro name (letters, digits, `.`, `_`, `-`); the value is a list
  of Linux paths or `~/...` under the same rules as `writableRoots`. Names
  match exactly first and case-insensitively after that.
- A distro named in the map uses its own list **verbatim**, with no merge into
  the shared list; **an empty list grants that distro nothing extra** (the
  workspace, `/tmp` and `/dev/shm` stay writable).
- A distro without an entry falls back to the shared `writableRoots`.
- Write the same mapping on `wsl-shell`, `wsl-fs` and `sandbox-wsl` (the same
  rule as `writableRoots`); when the lists they resolve for that distro differ,
  the doctor warns just as it does for the shared list.
- The sidebar policy card's cache section applies the same semantics through
  its **Path scope** selector: **All distros (shared list)** edits the shared
  list, **Only `<distro>`** edits that distro's override, and **Use the shared
  list** removes that distro's override.

The doctor's `sandbox.grants` row resolves the roots per distro (a distro's
own override when present, otherwise the shared list), lists each row's
configured roots, the `~`-expanded absolute paths, and the physical check
result, and warns when the rows differ; it creates no directory and edits no
configuration. A distro missing one of its granted roots turns that check into
a **blocker** (verdict `blocked`), and the message states that the distro's
confined commands and file writes are refused. `pnpm run probe:cache-write`
proves the same path on a real machine — the granted root is writable, an
ungranted sibling stays `EROFS` — for both the per-command profile and the
session runtime.

### `fs-routing`

This top-level row serves root-level `ctx.fs` calls. It routes distro UNC paths
to the agent-backed filesystem and drive paths to the host filesystem. Its
distro settings are independent of `wsl-fs`.
The Loader validates the host and distro settings before mounting this row;
values rejected by the schema prevent the router from starting. A `null`
field value uses its schema default.

| Key | Default / shipped value | Description |
|---|---|---|
| `distro` | `''` (shipped) | Empty or `auto` routes each UNC path to its named distro. `default` selects WSL's default distro; a name pins the route. |
| `wslPath` | `wsl.exe` (shipped) | Path to `wsl.exe`, used to resolve the default distro. |
| `sandbox` | `true` (shipped) | Check routed mutations against `ctx.sandboxPolicy`; fail closed if `bwrap` is unavailable. The row reports `sandboxMode: undefined` whether the fence is enabled or disabled. |
| `interopVisibility` | Unset; effective default is `visible` | WSL interop visibility (`visible`, `masked`, or `disabled`) for confined routed writes and their session runtime. See [Windows interop](#windows-interop). |
| `socketIsolation` | `off` (shipped) | Same stance for the routed root's per-policy confined resident. See [Socket isolation](#socket-isolation). |
| `restrictToDistro` | `true` (shipped) | Refuse paths in another distro's share when `distro` is pinned. |
| `watchMaxDepth` | `0` (shipped) | Watch the full tree. A positive depth uses bounded polling. |
| `remoteWorkspaceStore` | `''` | Remote-workspace placeholder store. Empty selects the same `$DSH_HOME/data/client-ui-exec-host/workspaces` as the official bundle (or `~/.dsh/data/client-ui-exec-host/workspaces`); set an explicit path to override. Root `ctx.fs` routes stat/lstat/list/reads under its placeholders to the WSL execution host and refuses writes; `watch()` prefers a multiplexed per-distro in-distro Node `fs.watch` event hub (zero steady-state daemon RPCs, enforcing `denyReads` with `FS_READ_DENIED` and fail-closed `FS_IO_ERROR` on probe failure) and falls back to single-RPC adaptive-backoff polling (`1s–5s`) when unavailable. Ordinary local paths and WSL UNC are unaffected. |
| `distroCwd` | `''` | Default distro workdir; empty uses the distro user's home. |
| `cwd` | `process.cwd()` | Working directory for the host filesystem backend. |
| `diffBasisMaxBytes` | `10485760` | Shared overwrite-diff limit for the host and routed backends. |

The root router is app-level, not session-owned, so it does not use
`sessionSandbox`.

### Picker and terminal rows

| Row | Key | Default / shipped value | Description |
|---|---|---|---|
| `directory-picker-wsl` | `preferredDistro` | `''` (shipped) | Distro shown first and used for the Home location. |
| | `includeHostHome` | `true` (shipped) | Offer the Windows path branch; its walk starts at the drive roots. |
| | `maxEntries` | `1000` (shipped) | Maximum entries returned for one directory. |
| | `wslPath` | `wsl.exe` | Path to `wsl.exe`. |
| | `distroCacheMs` | `5000` | Cache lifetime for the distro list. |
| `subprocess-wsl` | `distro` | `''` (shipped) | Empty or `auto` follows the launch directory's distro. `default` selects WSL's default; a name pins the distro. |
| | `shell` | `''` | Shell to pin inside the distro. Empty lets `wsl.exe` select the login shell. |
| | `loginShell` | `true` | Login semantics for a pinned shell. |
| | `hostSessions` | `true` | A session opened on a Windows folder gets host PowerShell in that folder. WSL-folder sessions use the distro shell. Set `false` to use the composition-owned terminal for every session. |
| | `terminalIdleReclaim` | `true` | Reclaim idle distro terminals based on their marked processes. An unknown activity state pauses reclamation. |
| | `cwd` | `''` | Fallback launch directory when none is supplied. |
| | `wslPath` | `wsl.exe` | Path to `wsl.exe`. |
| | `hostCwd` | Unset | Windows workdir for the `wsl.exe` process. Defaults to `%SystemRoot%` when available. |
| | `forwardEnv` | `[]` | Additional host environment names to forward through `WSLENV`. |
| | `denyReads` | `[]` | The list the search tool uses; write the same one as `wsl-shell` and `wsl-fs`. See [Hidden paths (denyReads)](#hidden-paths-denyreads). |
| | `remoteWorkspaceStore` | `''` | Same official remote-workspace placeholder store as `fs-routing`; when non-empty, `workspace-files.search` runs `rg` for a placeholder cwd read-only through that workspace's registered WSL execution host instead of searching the empty Windows placeholder. Requires the mounted `execHosts` registry. |

The bundle also inserts the host row `directory-picker-browse-surface`
(`@deepseek-ai/dsh-client-ui-directory-picker-browse`). It supplies the
browser dialog itself; `directory-picker-wsl` supplies the backend that dialog
calls, so disabling the picker row does not remove the dialog. The host row
takes no configuration.

### Other top-level rows

| Row | Key | Default | Description |
|---|---|---|---|
| `workspace-changes-wsl` | `remoteWorkspaceStore` | `''` | Official remote-workspace placeholder store. When non-empty, remote-placeholder sessions record turns, summaries and file diffs with the WSL-hosted `RemoteChangeRecorder`; Host sessions keep the upstream `workspace-changes` recorder. Upstream limits (`timeoutMs`, `outputMaxBytes`, `maxFiles`, `maxFileBytes`, `diffTimeoutMs`) keep their defaults. |
| `wsl-remote-workspaces` | `remoteWorkspaceStore` | `''` | Official remote-workspace placeholder store path; empty selects the default store for the remote-workspace placeholder creation and session-resolution HTTP endpoints. |
| | `allowedHosts` | `[]` | Optional allowlist of permitted WSL handles; empty derives enabled handles from the live `execHosts` registry. |
| `run-code-guard` | `remoteWorkspaceStore` | `''` | Fail-closed denial of `load_workspace_dependencies` and unbridged `document_*` for remote-placeholder sessions, and of `run_code` unless `ptc-runtime-wsl` is mounted and has proven the Session's host is a WSL host (a broken marker or a non-WSL host such as `ssh-*` keeps `run_code` refused); `present` and `document_render` work through the routed `ctx.fs`; on WSL execution hosts `lsp` is allowed through the preset's `lsp-wsl` isolation group while non-WSL hosts stay refused; `document_convert` / `document_recalculate` map outputs to `/mnt/<drive>/...` through the Office output bridge (validated inside `officeKit.outputDirectory`, explicit host inputs refused, daemon read probe) and fail closed when the drive is masked; `enter_worktree` / `exit_worktree` and the `ctx.worktrees` pre-start/lifecycle bridge run daemon Git inside the current remote workspace repository's `.agents/worktrees`, atomically switch the local placeholder subpath and host cwd, and record `plugin:worktree/*` events (non-WSL hosts refused). Host sessions are unchanged. |
| `ptc-runtime-wsl` | `enabled` | `true` | Runs `run_code` inside the WSL distro. The row wraps the root `ptcRuntime`: a call whose cwd or sandbox policy resolves to a Layer A UNC workspace or a Layer B execution host runs in a per-distro upstream Node PTC worker under the `bwrap` confinement the Session's policy asks for (a Layer B `danger-full-access` call still runs inside the daemon's outer profile when `environment-wsl-config` keeps its sandbox on). Windows workspaces pass through unchanged. `false` restores the upstream host runtime and `run_code` is refused again on WSL execution hosts. |
| | `wslPath` | `wsl.exe` | Path to `wsl.exe`; falls back to the `wslEnvironmentPolicy` value when the row leaves it empty. |
| | `nodePath` | `node` | Node executable inside the distro that starts the worker; the live `environment-wsl-config` value wins when set. |
| | `bootstrapNode` | `true` | Install the pinned managed Node when the distro's Node is missing or unsupported; the live `environment-wsl-config` value wins when set. |
| | `nodeSource` | `https://nodejs.org/dist` | Mirror base used by the managed Node bootstrap. |
| | `ptcBootstrapPath` | `''` | Explicit host path to the upstream `@deepseek-ai/dsh-ptc-runtime-node` worker bundle (`lib/process.js`). Empty resolves it from the installed DSH host; when it cannot be resolved the row stays inactive (with a warning) and `run_code` remains refused. |
| | `remoteWorkspaceStore` | `''` | Official remote-workspace placeholder store used to recognise Layer B workspaces; empty selects the default store. The live `wslEnvironmentPolicy` value wins when set. |
| `wsl-worktree-grants` | `remoteWorkspaceStore` | `''` | Remote-workspace placeholder store path; empty selects the default store, enabling linked-worktree shared Git directory auto-grants for both Layer A UNC and Layer B placeholder sessions. |
| `wsl-workspace-migration` | `autoMigrate` | `true` (shipped) | Runs the automatic batch migration of old Layer A workspaces once at first launch; `false` disables only that automatic batch, and new workspaces still use Layer B. The row still mounts without the official bundle so status, rollback and the request queue keep working. |
| | `defaultMode` | `b` (shipped) | `b` is the default; `a` is the operator's emergency fallback and disables transparent conversion to Layer B and automatic migration. |
| | `remoteWorkspaceStore` | `''` (shipped) | Same official remote-workspace placeholder store path as `fs-routing` / `subprocess-wsl`. |
| `wsl-session-modes` | `repairLegacySessions` | `true` (shipped) | Repairs an invalid session mode by cwd on open/resolve. The trigger uses the session's effective/recorded preset (projection, `presetForSession`, header or the default preset), not only whether the header is `standard`; the target follows the session cwd, not the workspace type; see [MIGRATION.md](MIGRATION.md#layer-b-migration) for the full matrix. `windowsWorkspaces`/`wslWindowsWorkspaces` paths keep existing host/A sessions, but an explicit B session there is invalid and is repaired by path (to the host preset / to A). The repair appends one `agent-preset/selected`, never rewrites the header (a pre-WSL `standard` session stays `standard`), and preserves the session ID, title and history; valid A/B sessions, even mismatched with the workspace, are not converted. `false` disables both automatic repair and the explicit repair POST (`AUTO_REPAIR_DISABLED`); sessions keep their current mode and show pending/auto-repair-off hints. Running turns, unavailable targets and custom/other presets are not rewritten. B-placeholder detection matches the path suffix layout `...\data\client-ui-exec-host\workspaces\<16-hex>\<name>` (any root); a custom `remoteWorkspaceStore` outside that layout is not covered. The row also provides the `sessionModes` service and the `session.mode-seam` doctor row. |
| `auto-preset` | `preset` | `wsl` | Preset to bind when a session workspace is inside a distro. Only an eligible distro directory, or a native Windows directory explicitly approved by the user in the client's prominent consent dialog, may use it; unapproved paths are rewritten to the host preset even when the registry's selected default is `wsl`. Explicit non-WSL choices are preserved. |
| | `attempts` | `6` | Number of attempts to bind the preset. |
| | `retryMs` | `150` | Delay between attempts, in milliseconds. |
| | `windowsWorkspaces` | `[]` | Distro directories opened for Windows access (UNC paths). Sessions under them keep the host preset; the add-workspace prompt writes here, and Settings can change it back. A session in one of them is called out above the composer and in the **WSL environment** panel, with the way back to the distro environment. |
| | `wslWindowsWorkspaces` | `[]` | Native Windows directories explicitly approved for WSL mode after ticking the acknowledgement in the blocking consent dialog. Only the client's explicit WSL choice writes here; remove an entry in Settings to revoke approval and make the prompt appear again. |
| `wsl-status` | `cacheMs` | `15000` | How long one distro's verdict stays fresh in memory, in milliseconds (the last result is persisted separately). |
| | `timeoutMs` | `90000` | Deadline for one check or repair run, in milliseconds. The doctor's `--probe-timeout` is derived from it (`2T + 2s` below the budget), so a stuck probe settles into its own verdict instead of vanishing under the outer kill. |
| | `wslPath` | `wsl.exe` | `wsl.exe` used to list the distros. |
| `wsl-open-in-app` | `executable` | `''` | Editor executable for the session-header "open in app" action. Empty resolves VS Code from its usual Windows install locations, then `Code.exe` on `PATH`. |
| | `watchMs` | `1500` | Early-failure watch window per launch, in milliseconds; an editor that exits inside it is reported as a launch failure. |
| `wsl-preflight` | `distro` | `''` | Distro to check. Empty or `auto` follows the session workspace. |
| | `wslPath` | `wsl.exe` | Path to `wsl.exe`. |
| | `sandbox` | `true` | Run the session-start `bwrap` check. |
| | `sessionSandbox` | `auto` | Also check systemd, the user manager, `systemd-run`, and Linger; `auto` warns with the per-command fallback note when missing, `true` requires them strictly. Set false when the profile does not use a session runtime. |
| | `startup` | `true` | Also run the same checks once at plugin load — install + restart — against the pinned or WSL-default distro, so the verdict is in the log before any session opens. Only a distro WSL reports running is probed: the load pass never boots a stopped distro; the session-open check covers it. |
| `wsl-shell-env` | `distro` | `''` | Distro used to populate the `DSH_WSL_*` environment facts. |
| | `portsRefreshMs` | `10000` | Listening-port snapshot interval, in milliseconds; floored at 1000 — smaller values are treated as 1000. |
| | `wslPath` | `wsl.exe` | The `wsl.exe` this row's probes and port scans run through. Set it to the same transport the `wsl-shell`/`wsl-fs` rows use, so the scans share those rows' resident instead of forking a second one per distro under the stock executable. |
| `wsl-cwd-prompt` | `enabled` | `true` (shipped) | Rewrite the runtime context's working-directory entry to the distro's POSIX form. |
| `wsl-windows-paths` | `enabled` | `true` | Detect Windows drive letters mapped to WSL roots (`Win32_MappedLogicalDisk`), publish the current view at `GET /api/wsl-env/windows-paths`, add one runtime-context note for WSL sessions, and let the below-answer preview strip list the Windows drive spelling of links in existing replies. Disabling it removes both the note and the mapped-link strip. |
| | `refreshMs` | `5000` | How long the Host reuses one detection result, in milliseconds; the browser's `refresh=1` forces a probe. |
| | `probeTimeoutMs` | `8000` | Timeout for one PowerShell probe, in milliseconds. A failed probe keeps the previous good mappings and records `error`; with no mapping the strip stays hidden. |
| `wsl-update-check` | `enabled` | `true` | Whether the plugin checks the app's plugin manager for a newer stable release. The result is served as `DSH_WSL_PLUGIN_UPDATE`; the background check never installs (the panel's one-click upgrade is a separate explicit POST). |
| | `intervalMs` | `86400000` | Check interval, in milliseconds (first check 2–10 minutes after startup); floored at one minute. |
| `wsl-plugin-update` | `cacheMs` | `600000` | How long the panel's version answer stays fresh, in milliseconds. The card shows the installed/running plugin versions and the newest installable stable release; **一键升级** calls the host plugin manager's `updateBundle` only on a click. |
| `sandbox-wsl` | `wslPath` | `wsl.exe` | The `wsl.exe` the distro-side `bwrap` probe and the workspace bind's physical check spawn. |
| | `writableRoots` | `[]` | Extra write grants for a distro workspace under `workspace-write`; use the same list as `wsl-shell`/`wsl-fs`, and the same `writableRootsByDistro` mapping for per-distro overrides. A git snapshot's scratch is not here — the spawn's environment declares it and it is granted automatically. |
| | `denyReads` | `[]` | Distro paths hidden from confined commands dispatched through `ctx.sandbox`; kept synchronized with `wsl-shell`/`wsl-fs`/`subprocess-wsl`. |
| | `allowDevices` | `[]` | Device passthrough allowlist for confined commands dispatched through `ctx.sandbox` (`workspace-write` / `read-only`); accepts only `["kvm"]` today and is off by default; synced by the **Settings → WSL Environment** Policy Card. Verification and skip diagnostics match `wsl-shell`; exposing a device node widens the kernel attack surface. |
| | `socketIsolation` | `'off'` | Socket masking stance inside distro `bwrap` (`off` / `session-bus` / `strict`). |
| | `interopVisibility` | Unset; effective default is `visible` | WSL interop visibility (`visible` / `masked` / `disabled`). |
| | `runnerCommand` | `[]` | The host chain's runner override, forwarded unchanged to the shipped `LocalSandboxProvider`; non-empty skips the platform-chain selection and its probes, and then `runnerFailureSignatures` is required. |
| | `runnerFailureSignatures` | `[]` | The stderr substrings a host runner prints when it refuses its own profile; required with `runnerCommand`. |
| | `probeTimeoutMs` | `5000` | Per-probe timeout for the host chain, in milliseconds. |

The GUI file tree and previews use the bundled `workspace-files` row through
`fs-routing`; they do not use a separate WSL provider row. To change its
peer-defined limits, override `workspace-files` by id in the profile layer.

## Shared command settings

The shell row inherits output and process settings from
`@deepseek-ai/dsh-bash-local`:

| Key | Default | Description |
|---|---|---|
| `maxOutputBytes` | `64000` | Per-stream captured output limit. The agent enforces this limit inside the distro and marks truncated results. |
| `maxSpillBytes` | `67108864` | Per-stream spill-file limit on the one-shot path. |
| `graceMs` | `3000` | Grace period between SIGTERM and SIGKILL. |

With `agent: true`, captured output is limited inside the distro and no spill
file is written. `maxSpillBytes` and `graceMs` apply when `agent: false` or
when the resident agent is unavailable and execution uses one-shot `wsl.exe`.

### zsh/fnm recipe for model-run commands

Commands run as `<shell> -lc`, so `~/.zshrc` is never read — see
[LIMITATIONS](LIMITATIONS.md#shell-startup-semantics-wsl-shell) for why. Put
fnm's hook in `~/.zprofile` instead, with a fallback for the sandbox, where
`/run` is read-only and fnm cannot create its multishell symlink directory:

```zsh
# ~/.zprofile — fnm for non-interactive login shells (mirrors the ~/.zshrc hook)
path=("$HOME/.local/share/fnm" $path)  # the fnm binary itself
_fnm_env="$(command -v fnm &>/dev/null && fnm env --shell zsh 2>/dev/null)" && eval "$_fnm_env"
if [[ -z "${FNM_MULTISHELL_PATH:-}" || ! -e "${FNM_MULTISHELL_PATH}/bin/node" ]]; then
  path=("$HOME/.local/share/fnm/aliases/default/bin" $path)  # sandbox fallback
fi
unset _fnm_env
```

Interactive terminals keep the hook in `~/.zshrc` and are unaffected; the
`aliases/default` fallback only takes over where the multishell link cannot
exist.

## Environment forwarding

WSL imports a host environment variable only when its name is listed in
`WSLENV`. The providers forward `NO_COLOR`, `TERM`, `PAGER`, `GIT_PAGER`,
`LANG`, `LC_ALL`, and managed `DSH_*` names by default. `forwardEnv` adds names
to that list; `PATH` is never forwarded.

For `wsl-shell`, `forwardEnv` applies to both paths. The one-shot `wsl.exe`
path lists the names in `WSLENV`, and WSL imports them from the `wsl.exe`
process's environment. On the resident path the executor takes each name's
value from the host process environment and hands it to the resident agent
with every command; the call's own `env` is laid over those values and the
managed `DSH_*` facts last — the same precedence on both paths. The resident
agent process's own environment carries none of these names: only the managed
`DSH_*` facts (`pinnedWindowsEnv` in `lib/agent.js`), the forwarded values
travel per command. The `subprocess-wsl` setting applies to its WSL launches.

## Distro selection

For command and terminal rows, an empty `distro` or `distro: auto` follows
the request's UNC workdir. When the request does not name a distro, WSL's
default distro is used. For `wsl-fs`, `auto` follows each target path. For
`fs-routing`, each UNC target selects its own distro.

`distro: default` always selects WSL's default distro. A distro name pins the
row to that distro. With `restrictToDistro: true`, a path in another distro's
share is refused with `FS_OUTSIDE_DISTRO`. The Windows drive mounted at
`/mnt/c` is inside the selected distro and is not rejected by this fence.

## Windows interop

`interopVisibility` controls whether `/mnt` is masked for confined commands
and confined writes; it does not itself disable Windows interop. If unset,
the effective value is `visible`.

| Value | Effect |
|---|---|
| `visible` | Leaves `/mnt` visible. Confined commands can read Windows files and launch Windows executables through WSL interop. |
| `masked` | Mounts an empty tmpfs over `/mnt` in confined profiles and re-binds WSL's generated `/mnt/wsl/resolv.conf` read-only. Commands cannot access the Windows drives or other mounts under `/mnt`, while the default `/etc/resolv.conf` symlink still resolves; unrestricted file reads are not covered. |
| `disabled` | Applies the same `/mnt` mask as `masked`; it does not disable interop or edit `wsl.conf`. Configure the distro separately as described below. |

**The mask is a command-path boundary, not a filesystem boundary.** Confined
commands cannot see the Windows drives or other mounts under `/mnt` (only WSL's
`/mnt/wsl/resolv.conf` is the exception); the file tools' unrestricted read side still
reaches `/mnt/c` through the shared read agent (the "Unrestricted read" row
below is the same fact, stated per surface). Do not read `masked` as "the
distro cannot reach Windows".

`/mnt/wsl/resolv.conf` is WSL's own generated DNS configuration, not a Windows
drive. The default `/etc/resolv.conf` is a symlink to it, so a bare tmpfs over
all of `/mnt` made the link dangle and every confined command lost name
resolution. The confined profile therefore re-binds just that file read-only
inside an empty `/mnt/wsl` directory; the rest of `/mnt/wsl`, `/mnt/wslg`, and
every Windows drive stay hidden, so their Windows programs cannot be read or
launched.

The other way round, `visible` (the default) means a confined command can read
any file of the distro through a Windows program, a path on the `denyReads`
list included — the precondition for the list to hold on the command plane is
at the top of [Hidden paths (denyReads)](#hidden-paths-denyreads).

Both `wsl-shell` and `wsl-fs` accept the key; keep the two rows' value equal,
or the command and write planes compute different session runtime keys and
create separate scopes and residents.

### Three scenarios across four surfaces

What a setting changes depends on which surface acts. Confined commands run
in the `wsl-shell` sandbox; confined writes are checked by the `wsl-fs`
write sandbox; unrestricted file reads go through the shared read agent and
are not sandbox-governed; a Windows-side host operation is anything that
ends up executing on Windows.

| Surface | `visible` (default) | `masked` | distro-level `enabled=false` |
|---|---|---|---|
| Confined command (`wsl-shell`) | reads Windows files and launches Windows executables under `/mnt` | `/mnt` is an empty tmpfs in the profile (only `/mnt/wsl/resolv.conf` is re-bound read-only): Windows drive path operations fail while DNS keeps working | interop is refused by the distro itself; `/mnt` visibility still follows the mask above |
| Confined write (`wsl-fs`) | the write policy checks the target; `/mnt` visibility plays no role | the same mask applies to the write profile | unchanged — the write boundary was never interop-dependent |
| Unrestricted read (shared read agent) | reads `/mnt` freely | **not covered**: the mask lives in confined profiles only, the read agent still sees `/mnt` | **not governed by the plugin** |
| Windows-side host operation | reachable through `/mnt` | **still reachable**: `binfmt_misc` dispatches by file content, so a Windows executable copied into the workspace runs anyway (`enforcement: partial`) | the only real closure — and it is a manual `wsl.conf` step |

Masking affects real workflows on purpose: a script living under a Windows
path (a checkout under `/mnt/c`, tools on the Windows `PATH`) can no longer
be read or run by confined commands — move it into the distro or grant the
visible stance. Masking never deletes anything: the tmpfs shadows the view
inside one confined profile; the files on `/mnt/c` are untouched.

Masking narrows access; it does not close interop. WSL can still run a Windows
executable written into the workspace because `binfmt_misc` dispatches by file
content. Enforcement therefore remains `partial`, and results report
`windowsDrive: 'masked'`. To disable interop for the distro, add this section
to `/etc/wsl.conf`:

```ini
[interop]
enabled=false
```

Then run `wsl.exe --shutdown`. This distro-level change is required to close
interop.

To apply the masked profile to both nested rows:

```bash
pnpm run preset --sandbox true --mask-windows-drive true
```

Merge the printed block into the profile. The `visible` and `masked` behavior
is covered by `test/probe/interop-shell.sh` for both resident and one-shot
commands. The distro-level disabled state requires a manual check because it
changes WSL configuration.

## WSL networking

The distro's network is decided by two files WSL owns: `/etc/wsl.conf` inside
the distro (the `[network]` section) and `.wslconfig` in the Windows user
profile (the `[wsl2]` section). The plugin does not edit either — the doctor
reads them and reports — but their faults show up as plugin faults first: the
first run's `npm install`, `git clone` and bootstrap installs fail. The
remedies on the doctor's `distro.dns` and `config.wslconfig` rows point here.

The two files take effect at different moments: `/etc/wsl.conf` is read when
the distro starts, so `wsl.exe --terminate <distro>` and re-entering is
enough; `.wslconfig` is read when the VM starts, so run `wsl.exe --shutdown`
(it ends every running distro).

### One name resolves to a loopback address

Entries in the Windows hosts file (`C:\Windows\System32\drivers\etc\hosts`)
apply inside the distro too. Proxies, download accelerators and ad-blocking
tools often write `127.0.0.1` or `0.0.0.0` entries there; when one of them
names `github.com`, `nodejs.org` or the distro's mirror, the shape of
the fault is **one name unreachable**: every other name resolves, connections
to that one fail — under the default NAT mode the distro's `127.0.0.1` is the
distro itself, where nothing listens.

Read the answer inside the distro:

```bash
getent hosts github.com
getent hosts nodejs.org
```

An answer of `127.x.x.x`, `::1` or `0.0.0.0` means a hosts entry points the
name at the distro itself. Remove or correct that entry in the Windows hosts
file, then run `wsl.exe --shutdown`. Under `networkingMode=mirrored` the entry
does not appear in the distro's `/etc/hosts` and applies anyway (measured
2026-12-19), so go by the answer, not by whether `/etc/hosts` carries it.

WSL generates `/etc/hosts` and `/etc/resolv.conf` for the distro by default,
governed by the `[network]` section of `/etc/wsl.conf`. To maintain
`/etc/hosts` yourself, turn generation off:

```ini
[network]
generateHosts=false
```

The doctor's `distro.dns` row makes the same judgment: it resolves
`deb.debian.org`, then — once that answers — `github.com` and `nodejs.org`
(the managed Node download host), judges each by the address class of its
answer, and names the redirected one.

### No route under `mirrored` mode

In the `[wsl2]` section of `%USERPROFILE%\.wslconfig`, `networkingMode`
decides how the distro joins the network; the default is `NAT`. `mirrored`
(Windows 11 22H2 and later) mirrors the host's network interfaces into the
distro; with a VPN up, the VPN's virtual adapter is mirrored too and the
distro can be left without a route — Windows is online while no name resolves
inside the distro. Confirm that Windows is online, then run
`getent hosts deb.debian.org` in the distro: the first working and the second
failing is this class. Switch back to the default:

```ini
[wsl2]
networkingMode=NAT
```

This too takes effect only after `wsl.exe --shutdown`. A value other than
`none`, `nat`, `mirrored` or `consomme` is not an error — WSL runs NAT
(`bridged` is deprecated) — and the doctor's `config.wslconfig` row names
such a value. When the file asks for `mirrored` and the probe name does not
resolve, the `distro.dns` row names this class together with the remedy above.

### DNS tunneling

Since Windows 11 22H2 `dnsTunneling` is on by default: DNS requests from the
distro do not travel as network packets but are answered by Windows, so the
nameserver in `/etc/resolv.conf` is `10.255.255.254` (changeable through
`dnsTunnelingIpAddress` in `[experimental]`). Seeing it is not a sign of a
hijack.

## Socket isolation

`socketIsolation` on the confined rows — `wsl-shell` (commands), `wsl-fs`
(confined writes) and `fs-routing` (the routed root) — decides which socket
surfaces a confined process cannot reach. The mount profile confines file
effects, not process authority: without this key a command can still ask the
user's systemd manager to start a unit outside the fence (the escape in
[SECURITY.md](../SECURITY.md)), or use a container daemon socket.

| Value | Effect |
|---|---|
| `off` (default) | Nothing masked. The documented `enforcement: partial` includes this path. |
| `session-bus` | Masks `$XDG_RUNTIME_DIR/bus` and `$XDG_RUNTIME_DIR/systemd/private`; `systemd-run --user` and `systemctl --user` fail inside the command. |
| `strict` | Adds `/run/dbus/system_bus_socket`, the container sockets (`docker`, `podman`, `containerd`, `crio`, `buildkit`) that exist and are reachable by the distro user — the system-level paths under `/run` and the rootless daemons' sockets under `$XDG_RUNTIME_DIR` — and shadows `/run/WSL`, the WSL interop transport, so a Windows executable fails to start inside the profile. |

The paths are resolved inside the distro and bound `/dev/null`; a path that
does not exist is not masked. The key applies to every confined profile:
`wsl-shell` commands, the `wsl-fs` write resident, and the routed root's
per-policy resident. The filesystem rows run this plugin's fsio protocol,
never model-authored commands, but the masks keep one mount table across the
command and write planes and defend the resident if that protocol is ever
compromised. Keep the three rows equal.

The masks are a narrowing, not a closure: same-user `/proc` and other IPC
remain, so `enforcement` stays `partial`. `strict` additionally hides the WSL
interop transport; a PE copied into the workspace still exists but its
`/init` cannot reach the host bridge, so it fails at `connect`. That is not
the distro-wide closure: other distro processes and the Windows side still
interop, and `[interop] enabled=false` in `/etc/wsl.conf` plus `wsl.exe
--shutdown` remains the complete switch. `strict` breaks `systemctl --user`,
D-Bus, container clients and Windows-program launches inside confined
processes; `off` keeps the previous behavior.

`pnpm run probe:sandbox` measures the stances: the default profile reaches the
user manager, `session-bus` refuses `systemd-run --user` and masks the user
bus and private socket, and `strict` also masks the system bus, the reachable
container sockets and `/run/WSL`, and blocks a copied Windows executable. The
doctor's `sandbox.isolation` row reports the effective stance and the detected
surfaces. Configure it on the command and write rows:

```yaml
              - id: wsl-shell
                config:
                  socketIsolation: session-bus
              - id: wsl-fs
                config:
                  socketIsolation: session-bus
```

For the routed root, set the same value on the top-level `fs-routing` row:

```yaml
- id: fs-routing
  config:
    socketIsolation: session-bus
```

`pnpm run preset --socket-isolation session-bus` writes the two nested rows;
`pnpm run preset --strict` sets `socketIsolation: strict` and
`interopVisibility: masked` there. It does not rewrite the top-level `fs-routing`
row; add that by hand when the routed root is in use.

## Hidden paths (denyReads)

The mount profile constrains writes. A confined command runs as the distro user,
so under `read-only` it can still read the private key in `~/.ssh` and post it
out. `denyReads` is a list, off by default, of paths the operator hides from a
confined session. It is a **narrowing** of the sandbox, not a closure:
`enforcement` stays `partial`, and the boundaries are in
[LIMITATIONS](LIMITATIONS.md#the-sandbox) and
[SECURITY](../SECURITY.md#sandbox-enforcement-is-partial-by-design).

**The conclusion first: a list of paths alone does not hold for commands under
the default configuration.** By default Windows interop is visible
(`interopVisibility` unset, `socketIsolation` `off`). A confined command then
cannot read a listed file itself, but it can start a Windows program; the
program reads the distro's files through `\\wsl.localhost\<distro>\…`, a path
that does not go through bwrap's mount namespace, so neither the masks nor the
file checks reach it. Measured: in a profile that masks a key directory, `cat`
reports `No such file` while `powershell.exe` in the same profile prints the
file. The list holds for commands only when both of these are true:

- `interopVisibility: masked` — the Windows drives under `/mnt` are hidden as a whole (only WSL's generated `/mnt/wsl/resolv.conf` stays readable), so the drive's
  `.exe` files are out of reach. Or interop is closed in the distro
  (`[interop] enabled=false` in `/etc/wsl.conf`, then `wsl.exe --shutdown`)
  and this row declares `interopVisibility: disabled`;
- `socketIsolation: strict` — `/run/WSL` is shadowed, so a PE copied into the
  workspace cannot connect to the interop bridge.

**The recommended recipe is therefore "the same list on three rows, plus this
pair".** The command plane's precondition is the pair on the `wsl-shell` row.
The `wsl-fs` row has both keys under the same names and takes the same pair —
with the two rows' effective values unequal, commands and writes get a runtime
each (see [Windows interop](#windows-interop)); when the routed root is in
use, `fs-routing` takes `socketIsolation: strict` as well. `pnpm run preset
--strict` writes exactly this pair to the two nested rows. Running
`pnpm run preset --strict --deny-reads '~/.ssh,~/.aws'` writes that pair and applies the same `denyReads` list across `wsl-shell`, `wsl-fs`, and a matching top-level `subprocess-wsl` row in one step:

```yaml
              - id: wsl-shell
                config:
                  interopVisibility: masked
                  socketIsolation: strict
                  denyReads: ['~/.ssh', '~/.aws']
              - id: wsl-fs
                config:
                  interopVisibility: masked
                  socketIsolation: strict
                  denyReads: ['~/.ssh', '~/.aws']
```

```yaml
- id: subprocess-wsl
  config:
    denyReads: ['~/.ssh', '~/.aws']
```

The pair has a cost: confined commands cannot use `/mnt/<drive>`, and D-Bus and
container clients inside them fail; by the same two-rows-equal rule, confined
writes do not see `/mnt` either. Reads are unaffected. The details are in
[Windows interop](#windows-interop) and [Socket isolation](#socket-isolation).
Without the pair, `denyReads` is still a narrowing: commands cannot read a
listed path directly, and the file tools and the search tool refuse it as
usual — but a command can read it through a Windows program. When the
`wsl-shell` row starts with a non-empty list and either half missing, it logs
one warning to the app log naming which half is missing; it runs as
configured and does not refuse to start.

The list is not shared automatically. The `wsl-shell`, `wsl-fs` and
`subprocess-wsl` rows each read their own copy, so write the same list on all
three; with only one row configured, the other two planes are not protected —
with only `wsl-shell` configured, the read and search tools still read a listed
path. Each row owns one plane:

| Row | Owns | A listed path |
|---|---|---|
| `wsl-shell` | confined commands | a directory is an empty read-only directory, a file cannot be read (`Permission denied`). No explanatory text. Under the default configuration only the direct read is stopped — see the top of this section |
| `wsl-fs` | the file tools | the read and mutation entries report `FS_READ_DENIED`; `listDir` omits listed children |
| `subprocess-wsl` | the search tool | a target inside the list: the whole search is refused; a listed path inside the search scope: excluded from the search |

The recommended list holds credential paths only: `~/.ssh`, `~/.aws`,
`~/.config/gh`, `~/.git-credentials`, `~/.netrc`, `~/.kube`, `~/.azure`,
`~/.config/gcloud`, `~/.docker/config.json`. The example above shows only the
first two; write the whole list and keep the three rows equal. The listed paths
have to lie on the distro's own file system (see the rule below on
case-insensitive mounts). Running `pnpm run preset --strict --deny-reads '~/.ssh,~/.aws'`
writes all three rows and the hardened prerequisites in one step. The
recommended list leaves out `~/.npmrc` on purpose: it also holds the registry
configuration, and hiding it would break dependency installs.

Rules:

- An empty list is free: nothing is probed, no mount argument is added, no
  extra round trip is made, and the search path is unchanged byte for byte.
  The command and file-tool planes apply only in confined modes — a row with
  `sandbox: false` probes nothing, masks nothing and refuses nothing (the
  search plane ignores the mode, see below). Once the list resolves to masks,
  each file-tool read or mutation pays one extra round trip to resolve the
  physical path, and so does each search target — plus one more for the
  working directory when a target is spelled absolutely.
- An entry is `~`, `~/...` (expanded against the distro user's home) or an
  absolute Linux path. A UNC path, a drive path, a relative path and the
  `~user` spelling fail when the row starts; the message starts with
  `denyReads:`. Each entry is resolved inside the distro to its physical path
  (a symlink is followed to its target), and listed paths are normalized both
  when resolved and when compared (`.` and `..` segments and doubled slashes
  collapse); of nested or duplicated entries only the outermost is kept.
- An entry that does not exist in the distro, or is neither a directory nor a
  regular file, is skipped and logged (debug level,
  `denyReads skipped entries for <distro>: …` — invisible at the default log
  level); a `~` entry is skipped as well when `$HOME` is empty inside the
  distro. The `doctor` (`sandbox.deny-reads`) checks three-row parity,
  `interopVisibility: masked` / `interopVisibility: disabled` +
  `socketIsolation: strict`, and any refused or skipped entries. The probe's result is cached
  for 60 seconds per (`wslPath`, distro, list); the next resolution after that
  probes again, and an entry that has appeared by then is picked up. A resident
  that is already running keeps the mount table it started with until it idles
  out or the session ends.
- **An entry on a case-insensitive file system is refused.** When the entry's
  physical path lies on a case-insensitive mount — WSL2's `/mnt/<drive>`
  (drvfs/9p), and exFAT, NTFS or CIFS/SMB too — another letter case
  (`/mnt/c/wINDOWS/SYSTEM32`) is the same file, and neither the masks nor the
  path comparison can stop it, so the resolver refuses the entry instead of
  masking it. The common trigger: `~/.ssh` is a symlink to the Windows side.
  The resolver checks this inside the distro with `stat` and `tr`, segment by
  segment, so the list gains a dependency on those two commands; an entry
  whose check cannot be run is refused as well: the distro has no such
  command, the file system reports no device and inode number, the physical
  path cannot be reported truthfully on one line (a line break, a carriage
  return, or leading or trailing spaces or tabs), or the case check fails
  partway. **The whole list is refused**, not just that entry: a
  confined command is rejected with `SANDBOX_INVALID_ROOT` and does not run;
  the file tools' reads and mutations get `FS_IO_ERROR` with the refusal's
  reason in the message — for paths outside the list too, since the list can
  no longer be told apart; every search is refused. All three name the entry
  (`Invalid denyReads entry "<entry>": …`). The remedy: move the path into the
  distro's own file system (ext4 and the like), or remove the entry; install
  `stat` and `tr` where the distro lacks them. A physical path containing
  non-ASCII letters is refused separately as `unicode`: the probe folds ASCII
  case only, so it cannot prove that such a segment has no case alias; rename
  or move it to a pure ASCII spelling. In other words, **a credential path on
  the Windows side cannot be hidden with `denyReads` in this version**.
  To keep it from commands, hide the whole drive with
  `interopVisibility: masked`; the file tools and the search tool do not hide
  paths on the Windows drive.
- A list that cannot be resolved fails closed; nothing falls back to running
  without the masks. When the distro's path facts cannot be read or come back
  incomplete, a command is refused with `SANDBOX_UNAVAILABLE` and does not run,
  the read and mutation tools get `FS_IO_ERROR` (the message carries
  `denyReads: could not read the distro's path facts`), and the search is
  refused. Repair the distro access, or clear `denyReads`.
- Two configuration conflicts refuse a confined command or confined write with
  `SANDBOX_INVALID_ROOT`: the list swallows the workspace (the session could not
  see its own workspace), or a `writableRoots` entry lies inside a listed path.
  The `wsl-fs` row also checks the workspace's physical path (falling back to
  the literal spelling when it cannot be resolved yet). The reverse is
  allowed — a listed path inside the workspace or a writable root — and the
  mask wins over the grant that contains it.
- The file tools compare **physical paths** (after symlinks are resolved), so a
  symlink planted in the workspace cannot lead around the list. `listDir` omits
  listed children: when the parent is not itself listed, listed directories,
  files and symlinks pointing into a listed path disappear from the listing
  while their siblings stay; listing a listed directory itself still reports
  `FS_READ_DENIED`. The refusal text is fixed English and starts with
  `cannot read` or `cannot modify`.
- The mutation entries (writes, edits, patches, deletions, and both ends of a
  move) refuse a listed target before anything is read or written — also a
  target that does not exist yet and would be created inside a listed
  directory — but only under `workspace-write`. A per-call `danger-full-access`
  policy lifts the mutation guard — an edit of a listed file then returns its
  before and after content — while a per-call widening does not affect the read
  guard: reads follow the deployment's default mode.
- **The read tools' list check follows the deployment's default mode, not the
  single call.** A read has no per-call policy. In a deployment whose default
  is `danger-full-access` (or whose `wsl-fs` row has `sandbox: false`), a
  session that narrows one **command** to `workspace-write` or `read-only` —
  that command carries the masks — still has read tools that are not bound by
  the list: the model can read a listed file with a read tool and write what it
  read into a confined command.
- **The check and the operation are two steps, on all three planes — read,
  change and search — and this version does not close that window.** The guard
  resolves the target's physical path and compares it first; only afterwards is
  anything read or written. The search guard decides before rg starts, and rg
  follows a symlink given on the command line. A model that uses a background
  command to flip a workspace directory at speed between a real directory and a
  symlink into a listed one can get a read, a change or a search to land inside
  the list some of the time.
- The search check ignores the permission mode: in a `danger-full-access`
  session a search whose target is a listed path is refused all the same. With
  the list on, a search target must be spelled canonically inside the working
  directory: a relative spelling without `..`, doubled slashes or a `./` segment
  in the middle, or an absolute spelling equal to the working directory or
  below it. When the working directory itself is reached through a symlink,
  absolute spellings are refused — use a relative one. In other words, **the
  search tool can only search inside the working directory**. A search is
  refused as a whole when its arguments carry something that widens the walk or
  the read — `-L`/`--follow`, `-f`/`--file`, `--ignore-file`, or a positional
  argument before `--`. The refusal text says "to search elsewhere, use a
  command"; that holds only in a confined mode AND with the command plane's
  precondition met (the top of this section): a command in a
  `danger-full-access` session has no masks, and under the default
  configuration a command can still read through a Windows program.
- Interactive and file-tree root surfaces remain unaffected. The `fs-routing` row has no `denyReads` key, so the GUI file tree, directory picker, and terminals opened by the user still read listed paths; meanwhile, the root `sandbox-wsl` row now enforces synchronized `denyReads`, `socketIsolation`, and `interopVisibility` for confined `ctx.sandbox` commands.

`pnpm run probe:sandbox` measures the masks on a real machine: a listed
directory is empty and read-only, a listed file cannot be read, and the mask
wins over a writable grant that contains it.

## Sandbox and preflight

`sandbox: true` is the default for `wsl-shell`, `wsl-fs`, and
`fs-routing`. Confined commands and mutations require a usable `bwrap` inside
the distro. If it is missing or unusable, commands fail with
`SANDBOX_UNAVAILABLE` and writes fail with `FS_IO_ERROR`; neither operation
falls back to an unconfined run. The error distinguishes a missing package from
a present but unusable `bwrap`.

Install the prerequisite with the bootstrap helper:

```bash
scripts/bootstrap.sh <distro> --install
```

Without `--install`, the helper performs a read-only check. On apt-based
distros, the direct install command is (the package index is refreshed first —
a freshly installed Debian or Ubuntu has none; the `sh -c "…"` quotes keep the
`&&` inside the distro when the line is pasted into cmd, PowerShell 5.1 or
PowerShell 7 alike):

```bash
wsl.exe -d <distro> -u root -- sh -c "apt-get update -qq && apt-get install -y --no-install-recommends bubblewrap"
```

The `wsl-preflight` row runs these checks when a session opens, and — with
`startup: true`, the default — once at plugin load against the pinned or
WSL-default distro, so an install plus restart already carries the verdict in
the log; a session on that distro then repeats only the runtime-context entry.
The load pass probes only a distro WSL reports running — a probe boots a
stopped distro, and application startup must not pay a VM boot for an
advisory; a stopped distro is covered by the same checks at session open.
It also checks
the session-runtime prerequisites when `sessionSandbox` is `auto` or `true`, and
reads the session's skill roots once through this preset's filesystem (the
project's `.dsh/skills` and `.agents/skills`, the user's `~/.dsh/skills` and
`~/.agents/skills`): upstream only logs a root it cannot read to the app log,
while the session sees nothing but a quietly shorter catalog, so the preflight
names the failing root and its code in the session; an absent root is "no
skills", not an advisory. The warning is
advisory: it does not install packages or change the providers' fail-closed
behavior. Set `sandbox: false` on this row or remove it to silence the
preflight warning. Set `sessionSandbox: false` when the profile does not use a
session runtime.

Setting `sandbox: false` on `wsl-shell` or `wsl-fs` runs commands or writes
without confinement; their `sandboxMode` becomes `undefined`. The tool layer
reports that no sandbox is active. On `fs-routing`, the setting disables the
mutation fence; that row reports `sandboxMode: undefined` either way. When
every surface opts out — `sandbox: false` on all three rows *and*
`sessionSandbox: false` — the doctor still reports it, as a **warning** that
names the unconfined posture and skips the fence smoke; the opt-out never
blocks the verdict.

Under the default Layer B mode, `environment-wsl-config` adds an outer `bwrap`
around the shared daemon (`sandboxMode: workspace-write` by default). Even when
a single session switches to `danger-full-access`, that outer `bwrap` still
hides `/dev/kvm` and GPU device nodes, blocks `sudo` via `NoNewPrivs`, and
leaves unbound paths read-only (registered Layer B workspaces outside `$HOME`
that verify as physical non-symlink directories are auto-bound into the outer
`bwrap`, recycling an idle daemon when newly added; unregistered paths remain
read-only unless listed in `writableRoots` or the outer layer is disabled). If only `/dev/kvm` is needed while
keeping the outer `bwrap` fence, toggle **KVM (/dev/kvm)** under "Device
passthrough (allowDevices)" in the **Settings → WSL Environment** Policy Card,
or set `allowDevices: ["kvm"]` on
`environment-wsl-config` instead (visible only to `danger-full-access`
sessions); to remove the outer layer in Layer B,
change "Layer B daemon outer sandbox" in the **Settings → WSL Environment**
Policy Card, or set `sandboxMode: danger-full-access` (keeping
`daemonRuntime: electron`) in `cordis.patch.yml` as documented under
[`environment-wsl-config`](#environment-wsl-config--environment-wsl). After
removing the outer layer, confined sessions still run inside the upstream
daemon's inner `bwrap`, but outer-only hardening (`denyReads`,
`socketIsolation`, `interopVisibility` masking, and `networkIsolation`) no
longer applies to Layer B and `doctor` reports `environment.unconfined`.

### Message language

All plugin-authored UI text follows the harness app's Language setting: the
status panel's route errors, the open-in-app route's refusals, the directory
picker's labels, the `/wsl-doctor` command text, and the refusal and remedy
messages (the `sessionSandbox` preflight verdicts, the `bwrap` install and
repair hints, and the distro/workdir command errors). The preference is read
from the host `locale` entry's `preference` field through the host settings
service, and a language switch takes effect without a restart.
Chinese (`zh`, including `zh-CN` and `zh-Hans` tags) and English ship; every
other language renders English. A profile without the settings service, or
one whose user never picked a language, falls back to the process's ICU
default locale — the OS UI language in the desktop app — so a zh-CN Windows
with a provisional-Chinese UI still renders Chinese; an explicit Settings
choice always wins over that fallback. The web client's status panel,
host-mode reminder, and add-workspace access prompt follow the same rule via
the harness `locale` service (rendering English or Chinese via
`client/catalogs.js`, defaulting to English for other languages and falling back
to Chinese when the service is absent). Commands, config keys and file paths
inside a message are never translated. Two message groups stay English by
design: the `FS_*` refusal texts in `fs-decisions` and the fsio replica (the
tool layer matches on those strings byte-for-byte). The standalone
`scripts/doctor.mjs` follows the Windows locale — Chinese renders Chinese,
every other language English; override with `--locale <tag>` or
`DSH_WSL_DOCTOR_LOCALE`: its fixed skeleton comes from the catalogs under
`locale/doctor/`, and each check's title, detail and remedy is rendered after
matching the paired patterns in `locale/doctor/checks.json` — a text no
pattern matches stays English. `--json` renders in that language only when a
`--locale` override is given (the panel passes its active language); the
`wsl_doctor` model tool passes none and always outputs English.

## Diagnose configuration and refusals

In a session the model can run the diagnosis itself: the `wsl_doctor` tool
(mounted inside `preset-wsl`) calls the doctor in-process and returns the
verdict as an itemized listing — every check with an explicit status marker,
grouped by distro, the copy-paste remedy under every failure — the user just
asks for a diagnosis. The tool is interactive by design: `depth: "quick"` (the
default) runs the prerequisites only (~10 s in one distro: host facts, the
session sandbox quartet, bubblewrap, and one combined optional-tool probe —
rg/git/inotifywait — no smokes, no port
survey) and is the right first call; `section` narrows a follow-up to one area
(`host`, `sandbox`, `session`, `conf`, `net`, `agent`); `depth: "full"` is
the complete scan and answers for everything. The `/wsl-doctor` command (the
`wsl-doctor-command` row, registered when the deployment has a commands
registry) runs the same diagnosis host-side — grammar
`[quick|full|<section>] [--distro <name>]` — and renders the same digest in
the UI, detached from model history. The CLI mirrors the same
scoping: `--quick` and `--sections <csv>` bound what a run probes, and a
scoped `--json` report carries its `scope` so a verdict always names the
scope it answers for (`--fix` still requires a full run).
`DSH_WSL_DOCTOR` additionally carries a ready-to-run command that executes
the doctor script from inside the distro (the app's own runtime as Node,
through interop) — run it as `sh -c "$DSH_WSL_DOCTOR --json"`. And
`pnpm run doctor` is the one-command environment check: Windows/WSL versions,
the per-distro WSL mode, `.wslconfig` and `/etc/wsl.conf` cross-checks, the
disk, the clock, DNS, the distro and its shell, bubblewrap, systemd/Linger,
the peer floor, a fresh agent handshake, stale session scopes, the known
profile-patch trap — each failure with a copyable remedy.
The run ends in a verdict (`ready` or `blocked`) computed under the effective
configuration: `--json` is the machine contract (schemaVersion 2), `--fix`
re-verifies what it fixed (the plugin-owned stale-scope sweep and agent-cache
purge are automatic; packages need `--fix --install` and an explicit
confirmation; `--fix-owned` restricts a run to the plugin-owned two;
`--install-only` installs only the bubblewrap package with root privileges
and skips the other packages, `session.linger`, Windows git `safe.directory`
and the scope/cache sweeps — it is what the sidebar install action uses and
refuses `--fix-owned` or `--read-only`), `--all`
checks every installed distro, `--bundle
<path>` writes the attachable diagnostic file (`--redact` strips the paths),
and `--locale <tag>` (or `DSH_WSL_DOCTOR_LOCALE`) selects the skeleton
language without re-probing. `--yes` skips the confirmation prompt (not the
confirmation gate itself), and `--read-only` refuses to run together with
`--fix`, `--install` or `--install-only`. `--wsl <path>` replaces the `wsl.exe` the whole run
probes with, and `--cmd <path>` the `cmd.exe` the Windows-side reads use; a
path ending in `.mjs` runs as a Node script under the current runtime — the
seam the tests drive their fakes through, since Windows resolves the real
`System32` binaries before `PATH`.
See [DIAGNOSTICS.md](DIAGNOSTICS.md) for the verdict contract and the
error-code map. Whether a row override applied, read from the profile's
`cordis.patch.yml` and the Plugins page: the desktop app has no `dsh` command,
so the composed profile has no command-line view.
The standalone **Settings → WSL Environment** page renders the same quick digest over
`GET /api/wsl-env/status`; `?distro=<name>&full=1` runs a full read-only
diagnosis. When it finds repairable plugin-owned state, a separate `POST` to
the same route runs `--fix-owned`, sweeping stale session scopes or purging a
broken agent cache, then re-verifies both. When the managed Electron runtime preparation is in `error`, the live-health block shows a one-click **Retry download** (`POST ?action=runtime-retry&distro=<name>`, requires `application/json`) with a mirror-source hint and copyable `electronSource` config line. Each row states when the check ran, its source (manual or background) and its
result structure (per-status totals and per-section tallies). The last result
per distro is stored at `$DSH_HOME/cache/dsh-plugin-wsl-env/status.json`
(`~/.dsh/...` when the host names no home), so a page reload or app restart
still shows it. On load, a stored result for a distro that is currently
running is re-checked in the background with a quick check; a failed
background run overwrites the stored result, while a **full diagnosis** or a
**repair** result is never replaced by the background re-check. Nothing is
labeled expired — each checked row offers
**清除** and the card offers **清除全部**; both `DELETE` the same route
(optionally with `?distro=`) to drop the stored verdict without enumerating,
probing or modifying a distro. Deleting the file still resets the panel's
history equivalently. Every row offers **快速检查** and **完整诊断**: both are
read-only. When the full report finds repairable plugin-owned state (stale
session scopes or a broken agent cache), a separate **修复插件状态** action
runs `--fix-owned` and re-verifies it. Check actions remain available after a
result; every other warning keeps its manual remedy. Repair never installs
packages or rewrites Windows-owned or user configuration.
Above the distro rows, the **Plugin version** card reads the installed and
running plugin versions and the newest installable stable release; its
**一键升级** button posts to `/api/wsl-env/plugin-update`, and only that click
asks the host plugin manager's `updateBundle` to install.
Use `scripts/bootstrap.sh <distro>` to inspect distro prerequisites.

| Symptom | Result | Action |
|---|---|---|
| Command sandbox unavailable | `SANDBOX_UNAVAILABLE`; message distinguishes missing or unusable `bwrap`. | Install `bubblewrap`, repair user namespaces, or set `sandbox: false` on `wsl-shell`. |
| Confined write unavailable | `FS_IO_ERROR` with the `bwrap` remedy. | Install or repair `bubblewrap`; to disable the fence, set `sandbox: false` on `wsl-fs` or `fs-routing`. |
| A read or a mutation targets a path in the `denyReads` list | `FS_READ_DENIED`; the text starts with `cannot read` or `cannot modify`. | It is the operator's list, not a workspace fence: a wider permission mode is not the remedy. Ask the user to run the step themselves, or to change `denyReads`. |
| With `denyReads` configured, commands, reads or searches fail | A command reports `SANDBOX_UNAVAILABLE`, the read and mutation tools report `FS_IO_ERROR`, with a message carrying `denyReads: could not read the distro's path facts`; the search is refused. | Repair the distro access, or clear `denyReads`. See [Hidden paths (denyReads)](#hidden-paths-denyreads). |
| A `denyReads` entry lies on a case-insensitive file system (a Windows drive, say), contains non-ASCII letters, or the distro cannot check it | A command reports `SANDBOX_INVALID_ROOT` with `Invalid denyReads entry "<entry>": it resolves to a path on a case-insensitive file system…` (for non-ASCII letters the message explains the ASCII-only check cannot verify it; `…could not confirm…` when the check could not run); the read and mutation tools report `FS_IO_ERROR` with the same sentence in the message, for paths outside the list too; the search is refused. | Move the path into the distro's own file system under a pure ASCII spelling, or remove the entry; the distro needs `stat` and `tr`. |
| A confined command reports `SANDBOX_INVALID_ROOT` and the message mentions `denyReads` | The workspace or a `writableRoots` entry lies inside a listed path (the message starts with `Invalid workspace directory` or `Invalid additional writable directory`). | Remove that `denyReads` entry, or that grant. See [Hidden paths (denyReads)](#hidden-paths-denyreads). |
| The app log carries `wsl-shell: denyReads is set, but the list does not hold for commands` | This is the `wsl-shell` row's warning at start, not a failure: a list is configured, but `interopVisibility` is not `masked`/`disabled` or `socketIsolation` is not `strict`, so a command can still read the distro's files through a Windows program. | Set the pair as the recipe at the top of [Hidden paths (denyReads)](#hidden-paths-denyreads) does, or accept the narrowing. |
| File operations fail while the distro is stopped | `FS_IO_ERROR`: distro substrate unavailable. | Start the distro. If the agent remains unavailable, restart the session. |
| Command cannot start in the selected distro | `WSL_E_*` code naming the distro. | Start that distro or change `distro`. Wider permissions do not resolve a stopped distro. |
| `wsl.exe` cannot start | Error names the executable and the row's `wslPath`. | Correct `wslPath` and confirm WSL is installed. |
| WSL hangs during a command | Command reaches its deadline without completion. | Retry once, then run `wsl.exe --shutdown` and reopen the session. |
| A watched change does not notify | Polling can miss changes that preserve the observed metadata; no error is guaranteed. | Check the watcher limits in [LIMITATIONS.md](LIMITATIONS.md). |
| A path in another distro is refused | `FS_OUTSIDE_DISTRO`. | Use `distro: ''` or `auto` to follow the workspace, or open the session in the target distro. |

See [ARCHITECTURE.md — Error codes](ARCHITECTURE.md#error-codes) for the full
error reference and [LIMITATIONS.md](LIMITATIONS.md) for the design boundaries.
