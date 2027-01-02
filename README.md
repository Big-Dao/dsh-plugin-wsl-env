<div align="center">

<img src="assets/icon.svg" alt="dsh-plugin-wsl-env" width="72" height="72" />

# dsh-plugin-wsl-env

**Run the Windows [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness) desktop app natively inside WSL 2** — commands, files, and the GUI terminal execute inside your distro while the UI stays on Windows, sandboxed with `bubblewrap` and credential isolation, with zero in-distro servers or open ports.

[![CI](https://github.com/Big-Dao/dsh-plugin-wsl-env/actions/workflows/ci.yml/badge.svg)](https://github.com/Big-Dao/dsh-plugin-wsl-env/actions/workflows/ci.yml)
[![npm](https://img.shields.io/npm/v/dsh-plugin-wsl-env)](https://www.npmjs.com/package/dsh-plugin-wsl-env)
[![downloads](https://img.shields.io/npm/dm/dsh-plugin-wsl-env)](https://www.npmjs.com/package/dsh-plugin-wsl-env)
[![Listed on DSH Plugin Hub](https://dsh-plugin.org/badges/listed.svg)](https://dsh-plugin.org/plugins/big-dao/dsh-plugin-wsl-env)
[![license](https://img.shields.io/npm/l/dsh-plugin-wsl-env)](LICENSE)

**English** · [中文](docs/README.zh.md)

[3-minute install](#install) · [Highlights](#why-this-plugin) · [Comparison](#how-it-compares) · [Sandbox & denyReads](#sandbox) · [Benchmarks](docs/PERFORMANCE.md)

</div>

| Before: commands hit CMD/PowerShell and files cross a 9p share | After: desktop UI stays on Windows; commands, files & sandbox live in ext4 |
|---|---|
| ![Without the plugin: the desktop app runs entirely on Windows — commands land in CMD/PowerShell, files reach the distro over a 9p share](https://raw.githubusercontent.com/Big-Dao/dsh-plugin-wsl-env/main/docs/screenshots/without-plugin.svg) | ![With the plugin: the GUI and model calls stay on Windows, commands and files run in the distro, joined by one stdio pipe](https://raw.githubusercontent.com/Big-Dao/dsh-plugin-wsl-env/main/docs/screenshots/with-plugin.svg) |

---

**See it in 22 seconds** — a real capture: open a WSL folder, ask for one command, then read the raw `bash` tool call in **Trajectory** (a POSIX command, not PowerShell) and the distro login shell behind the session: [GIF](https://github.com/Big-Dao/dsh-plugin-wsl-env/blob/main/docs/screenshots/demo.gif) · [Chinese GIF](https://github.com/Big-Dao/dsh-plugin-wsl-env/blob/main/docs/screenshots/demo.zh.gif)

- **Native ext4 speed without the 9p tax** ([benchmarks](docs/PERFORMANCE.md)): the built-in static musl resident agent reads and writes ext4 directly — `stat` p95 **2.7 ms**, `listDir` **5.1 ms**, 16 concurrent reads **2.4–4.1 ms**, 200-symlink listing **6.1 ms**; Git snapshot calls drop from **~232 ms → ~1.6 ms** (saving >1.4 s per snapshot).
- **In-distro kernel sandboxing & credential hiding**: confined sessions run under `bubblewrap` + a `systemd` user scope (`sessionSandbox: auto`, failing back to per-command isolation automatically and failing closed if `bwrap` is missing). Supports `denyReads` (hide `~/.ssh`, `.env`, etc.), `socketIsolation`, `interopVisibility`, and `networkIsolation` (`--unshare-net`), while honestly reporting `enforcement: partial`.
- **Visual sidebar Policy Card — no hand-editing YAML**: switch `Standard` / `Balanced` / `Strict` postures, auto-detect and authorize `writableRoots` toolchain caches (`~/.npm`, `~/.cargo`, `~/.cache`, etc.), toggle `denyReads` rules, and check/install `bubblewrap` right in the sidebar.
- **Zero daemon install, zero open ports, mixed-workspace safe**: communicates over a single `wsl.exe` stdio pipe, leaves no `~/.vscode-server` directory, opens no listening ports, and preserves `app.asar` built-in skills; distro folders run in WSL while Windows folders stay native in the same process.

> **10-second precheck (no repo clone, no Node.js needed in WSL)**: run `npx -y dsh-plugin-wsl-env` from a Windows terminal to check WSL 2, `bubblewrap`, and `systemd` readiness right now. New users: start with [docs/QUICKSTART.md](docs/QUICKSTART.md).

## Why this plugin

Developing a WSL 2 repository with a Windows desktop coding agent normally triggers three mismatches at once:

1. **Shell mismatch**: models are trained on POSIX, not CMD/PowerShell — quoting, paths, and `nvm`/`cargo`/`pyenv`/rc files break on Windows, while naive `wsl.exe` command wrappers lose `cwd` and shell state on every call.
2. **I/O & search mismatch**: reading small files across `\\wsl.localhost\...` (9p) is slow and strips POSIX symlinks, executable bits, and native `rg` `.gitignore` handling. Running the native agent and distro `rg` inside Linux eliminates the boundary tax.
3. **Sandbox mismatch**: Windows restricted ACL tokens cannot touch WSL (`wsl.exe` fails with `Wsl/E_ACCESSDENIED`), forcing tools to choose between working on WSL and disabling sandboxing. This plugin moves `bubblewrap` confinement inside the distro and fails closed when unavailable.

| Visual sandbox & cache policy card | Settings one-click diagnostics & health |
|---|---|
| ![Settings sandbox and toolchain cache policy card: posture presets, writableRoots, and denyReads](https://raw.githubusercontent.com/Big-Dao/dsh-plugin-wsl-env/main/docs/screenshots/policy-card.png) | ![Settings → WSL Environment page showing distro health and full diagnostic check details](https://raw.githubusercontent.com/Big-Dao/dsh-plugin-wsl-env/main/docs/screenshots/wsl-panel.png) |
| **Picker lists installed WSL distros** | **Native Linux terminal opens in the session** |
| ![The directory picker listing Windows paths and installed WSL distros](https://raw.githubusercontent.com/Big-Dao/dsh-plugin-wsl-env/main/docs/screenshots/picker.png) | ![The GUI terminal running native Linux toolchains inside the distro workspace](https://raw.githubusercontent.com/Big-Dao/dsh-plugin-wsl-env/main/docs/screenshots/terminal.png) |
| **Sidebar file tree & code preview from ext4** | **`probe:sandbox` kernel confinement verified** |
| ![The GUI file tree and code preview served directly from distro ext4](https://raw.githubusercontent.com/Big-Dao/dsh-plugin-wsl-env/main/docs/screenshots/preview.png) | ![Live bubblewrap sandbox probe passing all checks and blocking out-of-workspace writes](https://raw.githubusercontent.com/Big-Dao/dsh-plugin-wsl-env/main/docs/screenshots/sandbox.png) |

The full value case and trade-offs are in [docs/VALUE.md](docs/VALUE.md).

## Install

The desktop app has no `dsh` executable; install and verify in three steps (**no repo clone or in-distro Node.js required**):

1. **Add the plugin**: open **Plugins → Add plugin**, enter `dsh-plugin-wsl-env`, and enable it. (Also indexed on DSH Plugin Hub, dsh-plugin-shop, and DSH Market Pro; with **Custom plugin indexes** enabled, you can add `https://big-dao.github.io/dsh-plugin-wsl-env/index.json` under **Discover** — see [market/README.md](https://github.com/Big-Dao/dsh-plugin-wsl-env/blob/main/market/README.md).)
   On a host that has the `dsh` CLI (a `dsh web` profile), the equivalent is:
   ```sh
   dsh plugin --profile web add dsh-plugin-wsl-env
   ```
2. **Install `bubblewrap` and recommended CLI tools**: click **Quick check** on the **Settings → WSL Environment** page and confirm the one-click **Install bubblewrap** action, run `npx dsh-wsl-doctor --fix --install --yes`, or run in PowerShell (replacing `<distro>`, e.g. `Ubuntu`):
   ```powershell
   wsl.exe -d <distro> -u root -- sh -c "apt-get update -qq && apt-get install -y --no-install-recommends bubblewrap ripgrep git"
   ```
3. **Restart and verify**: restart the app, open a folder under `\\wsl.localhost\<distro>\...` (internal `docker-desktop` / `docker-desktop-data` helper distros are skipped automatically), and type `/wsl-doctor` in the composer — or run the standalone doctor from any Windows terminal:
   ```powershell
   npx -y dsh-plugin-wsl-env
   ```

Prerequisites and optional enhancements:

| Prerequisite | Notes |
|---|---|
| Windows 10/11 + WSL 2 + ≥1 distro | `wsl.exe -l -v` shows `VERSION 2`; otherwise run `wsl.exe --install` |
| DSH `>= 0.4.1-alpha.2` | Plugin prerelease `0.48.0-alpha.4` (`@next`) targets DSH `>= 0.4.1-alpha.2` (checked 2027-01-02); `next` and `latest` on `@deepseek-ai/dsh` are still `0.4.0-rc.2` (use `@deepseek-ai/dsh@alpha` for `0.4.1-alpha.2`). Users on DSH `0.4.0-rc.1–rc.2` must install `dsh-plugin-wsl-env@0.47.0` or `@dsh-0.4.0` (see the compatibility table below) |
| Optional: systemd + Linger (persistent dev servers) | With the shipped `sessionSandbox: auto`, missing systemd/Linger falls back to per-command `bubblewrap` isolation; to keep background processes alive across commands, set `[boot] systemd=true` in `/etc/wsl.conf`, run `wsl --shutdown`, and run `loginctl enable-linger "$USER"` once |
| Optional: `inotify-tools` (live file watching) | Not required; falls back to polling when absent |

### DSH version ↔ plugin version (2027-01-02)

| DSH version | Plugin version / npm dist-tag | Install note |
|---|---|---|
| `>= 0.4.1-alpha.2` | `0.48.0-alpha.4` (`@next`) | `dsh-plugin-wsl-env@next`; requires `@deepseek-ai/dsh@alpha` (or matching Desktop build) |
| `0.4.0-rc.1` – `0.4.0-rc.2` | `0.47.0` (`@latest` / `@dsh-0.4.0`) | `dsh-plugin-wsl-env@0.47.0` or `@dsh-0.4.0` (Discover market auto-picks the highest compatible version) |

Downgrading from `0.48.0-alpha.4` (or an earlier `0.48.0` prerelease) to `0.47.0` requires uninstalling first or reinstalling with an explicit version.

`0.48.0` stays on `@next` while DSH `0.4.1` is prerelease; `0.47.0` remains on `@latest` / `@dsh-0.4.0` for DSH `0.4.0-rc.1–rc.2`, and the stable `0.48.0` moves to `latest` only when DSH `0.4.1` reaches rc/stable.

Notes:
- Never edits `resources/app.asar` and transparently delegates read-only access for packaged built-in skills.
- The **Settings → WSL Environment** page reports installed/running versions, checks for updates via the host plugin manager, and offers a one-click upgrade (takes effect on restart, or page reload when HMR applies).
- Uninstall on the **Plugins** page, then optionally remove `~/.cache/dsh-wsl` in WSL. Details in [docs/QUICKSTART.md](docs/QUICKSTART.md).

Found it useful? A star helps the next person whose PowerShell keeps fighting back; if something breaks, run `npx -y dsh-plugin-wsl-env --bundle doctor.json` and open an issue with that file — the same invitation closes a READY doctor run, and nothing is collected passively.

**New WSL workspaces default to Layer B.** With the official Execution Host bundle enabled, adding a WSL folder through the normal **Add workspace** flow creates a Layer B workspace (`WSL environment`); eligible existing Layer A workspaces are migrated once at first launch. Layer A (`WSL environment (legacy)`) remains the mode of existing Layer A sessions and the operator's emergency fallback (`defaultMode: a`); sessions with an invalid mode are repaired when opened (including pre-WSL `standard` and invalid A/B modes). The one-shot migration runs once; skipped or failed workspaces need a manual retry, and rolled-back workspaces can be migrated again from the panel. Ordinary Windows workspaces are not recorded. Without the official bundle the panel shows guidance to enable it while rollback remains available. See [Layer B migration](docs/MIGRATION.md#layer-b-migration).

## Using it

Open any WSL distro folder as the workspace, e.g. `\\wsl.localhost\ubuntu\home\you\project`:

- **Session-scoped routing**: directory picker, shell commands, file tools, and search route into that distro, while Windows folders opened in another session stay on the host.
- **Login shell & unified coordinates**: commands execute in the distro's login shell; `/home/you/x` and `\\wsl.localhost\ubuntu\home\you\x` address the exact same file.
- **Windows mapped-drive previews**: when Windows maps a drive letter (for example `Z:`) to the distribution's root, the plugin detects it and gives WSL sessions the mapped spelling for user-facing file links. Existing replies whose WSL links were not rewritten also get a row below the answer listing each `Z:\…` target; clicking one opens it in the regular right-sidebar document preview. With no mapping, ordinary WSL links stay unchanged.
- **In-distro GUI terminal**: **New terminal** opens a Linux shell in the matching distro and workspace directory.
- **Dev-server awareness**: listening ports are surfaced in `DSH_WSL_PORTS` so the model can return clickable localhost URLs (forwarded by WSL 2).
- **Three permission modes**: `read-only`, `workspace-write` (default), and `danger-full-access`. `danger-full-access` skips the per-session sandbox; under the default Layer B mode, however, the shared WSL daemon (`environment-wsl-config`) still runs inside an outer `bwrap` (`workspace-write`) unless you adjust its outer sandbox mode in the **Settings → WSL Environment** Policy Card.
- **Session-mode markers and automatic repair**: the session-header badge, sidebar row, new-session workspace mark and current-session banner show the mode and its provenance, and the **Settings → WSL Environment** page shows each workspace's mode, migration state and session-type counts. Opening/resolving a session repairs an invalid mode by cwd; the trigger uses the session's effective/recorded preset (projection, `presetForSession`, header or the default preset), not only a `standard` legacy session. Pre-WSL host sessions move to A or B by cwd, and invalid A/B modes are corrected by cwd too (A on a Windows-local or B-placeholder cwd, B on a WSL UNC or approved path, and so on). The repair appends one `agent-preset/selected`, never rewrites the header (a pre-WSL `standard` session stays `standard`), and preserves the session ID, title and history. A valid A or B session is not converted even when mismatched with its workspace type; the session-header badge and current-session banner show that A/B mismatch visibly, and the sidebar row exposes it in its accessible label/tooltip. Sessions with a running turn, a missing target, a custom preset or `repairLegacySessions: false` are not rewritten automatically; the kill switch also rejects the explicit repair POST. A custom `remoteWorkspaceStore` whose placeholder paths do not carry the recognized suffix layout (`data\client-ui-exec-host\workspaces\<16-hex>\<name>`) is outside B-placeholder detection; see [LIMITATIONS.md](docs/LIMITATIONS.md#layer-b-remote-workspaces).
- **Default B and approved paths**: new WSL workspaces still default to Layer B; paths approved through `windowsWorkspaces` and `wslWindowsWorkspaces` keep their existing host or A sessions, but an explicit B session there is invalid and is repaired by path (to the host preset on a `windowsWorkspaces` path, to A on a `wslWindowsWorkspaces` path). See [MIGRATION.md](docs/MIGRATION.md#layer-b-migration) and [CONFIGURATION.md](docs/CONFIGURATION.md) for consent, fallback and the full classification.
- **Settings control & diagnostics**: use the **Settings → WSL Environment** page to inspect per-distro health and adjust sandbox policies; see [docs/DIAGNOSTICS.md](docs/DIAGNOSTICS.md).

## Do I need this plugin?

If your workflow allows running the DSH CLI inside WSL directly, skip this plugin and install the CLI inside your distro (commands in [QUICKSTART §0](docs/QUICKSTART.md)). Use this plugin when you want the **Windows desktop app**:

| Setup | Recommended option |
|---|---|
| Terminal or browser UI inside WSL is enough | Install the DSH CLI inside the distro |
| Windows desktop app with commands & files running in WSL 2 | **Use this plugin** |
| Single desktop process spanning both Windows and WSL folders | **Use this plugin** |

Note: the `desktop` profile name is owned by the Electron app, so the npm CLI refuses to manage its plugins — always add/update via the in-app **Plugins** page. Full decision guide in [docs/VALUE.md](docs/VALUE.md).

## How it compares

How `dsh-plugin-wsl-env` compares with other ways of working on WSL from Windows ([full comparison](docs/VALUE.md#3-comparison-with-alternatives)):

| | Unintegrated UNC folder | Desktop remote / plain bridges (VS Code, etc.) | `dsh-plugin-wsl-env` |
|---|---|---|---|
| **Shell & toolchain** | Windows host | Inside the distro | Distro login shell (`PATH`, `nvm`, `cargo`, `pyenv`) |
| **File I/O & search** | 9p share (slow, loses POSIX modes) | Native in distro | **Static musl resident agent** (ext4 direct, `stat` 2.7 ms, Git 1.6 ms) |
| **Kernel sandbox** | None (Windows ACL cannot reach WSL) | None | **`bubblewrap` + systemd scope (fail-closed)** |
| **Credential protection** | None | None | **`denyReads` (`.ssh`, `.env`) + `networkIsolation`** |
| **Setup & UI control** | Manual trial and error | Manual config files | **Settings visual Policy Card + `/wsl-doctor`** |
| **In-distro footprint / ports** | None | Server directory + listening port | **Zero servers, zero ports** (stdio pipe + cached binary) |
| **Clean removal** | None | Delete remote server directory | Uninstall plugin; optionally delete `~/.cache/dsh-wsl` |

> Honest trade-off: mature remote-editor setups like VS Code Remote-WSL offer decades of editor integration, and running the CLI directly inside WSL has zero bridging layer. This plugin specifically bridges **DSH Desktop on Windows + WSL 2 execution + kernel sandboxing**.

## Configure

The fastest way to configure settings is the visual **Policy Card** on the **Settings → WSL Environment** page: set your default distro, `sessionSandbox`, `agentBackend`, and the Layer B daemon outer sandbox mode (`environment-wsl-config.sandboxMode`), pick a security posture (`Standard` / `Balanced` / `Strict`), auto-detect and create `writableRoots` toolchain cache directories, and toggle `denyReads` entries without editing YAML. Changes sync cleanly across `preset-wsl` (`wsl-shell`/`wsl-fs`), `subprocess-wsl`, `fs-routing`, `sandbox-wsl`, and `environment-wsl-config`.

For CLI or manual overrides in `$DSH_HOME/profiles/<name>/cordis.patch.yml`:
- `wsl-shell` and `wsl-fs` live inside `preset-wsl`, so override the whole row block (generate it with `npx dsh-wsl-preset`; see [docs/CONFIGURATION.md](docs/CONFIGURATION.md)).
- To opt into an explicit single-distro `ctx.execHosts` provider (the shipped bundle already mounts `environment-wsl-config` by default), see [docs/CONFIGURATION.md](docs/CONFIGURATION.md).
- To run WSL as an official execution host (the New Session host option), start from [`examples/exec-host-wsl.cordis.patch.yml`](examples/exec-host-wsl.cordis.patch.yml).
- Full key reference in [docs/CONFIGURATION.md](docs/CONFIGURATION.md); shipped defaults in [`cordis.patch.yml`](cordis.patch.yml).

## Architecture

```text
app level (per process, coordinate-routed)
├─ directory-picker-wsl, workspace-files, subprocess-wsl
├─ fs-routing: root filesystem (distro UNC -> WSL, drive letters -> host)
├─ sandbox-wsl: confines host-plane Git/worktree calls inside the distro
├─ auto-preset: binds wsl preset when a session opens a distro folder
├─ session-modes: classifies sessions/workspaces and repairs invalid modes on open
└─ environment-wsl / environment-wsl-config (optional, DSH >= 0.4.1-alpha.2): confined ctx.execHosts handles

wsl preset (per session)
├─ wsl-shell: login shell execution
└─ wsl-fs: resident agent file tools (version-guarded writes + bwrap double-check)
```

Commands and file operations run through a resident native agent in the distro (`systemd` user scope + `bubblewrap` profile); distro UNC paths route to the distro while drive-letter paths stay on the host. Full architecture and error reference in [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md).

## Sandbox

| Mode | Access inside the distro |
|---|---|
| `read-only` | Read the distro (except paths masked by `denyReads`); only a fresh `/dev` is writable |
| `workspace-write` | Plus the session workspace and any granted `writableRoots` |
| `danger-full-access` | No per-session sandbox (requires approval). Unconfined in Layer A; under default Layer B the shared `environment-wsl-config` outer `bwrap` still applies unless opened in the Policy Card or config |

- **Fail-closed**: without usable `bubblewrap`, confined commands reject with `SANDBOX_UNAVAILABLE` rather than running unconfined; a broken agent fails closed with `FS_IO_ERROR`.
- **Honest enforcement boundary (`partial`)**: processes in the distro can still invoke Windows executables via `/mnt/c` interop, which Linux namespaces cannot govern, so `enforcement` always reports `partial`.
- **Hardening options**: enable `denyReads` together with `interopVisibility: masked` and `socketIsolation: strict` to close interop/systemd-bus read escapes on the command plane, and set `networkIsolation: none` for `--unshare-net`. Details in [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md#sandbox), [SECURITY.md](SECURITY.md), and [docs/CONFIGURATION.md](docs/CONFIGURATION.md#hidden-paths-denyreads).

## Troubleshooting

| Symptom | Fix |
|---|---|
| Every command reports `SANDBOX_UNAVAILABLE` | Click **Install bubblewrap** on the **Settings → WSL Environment** page, install `bubblewrap` in WSL, or set `sandbox: false` |
| Session refuses before the first command | Run `pnpm run doctor`; enable systemd and linger, or keep `sessionSandbox: auto` (or set `sessionSandbox: false`) |
| `glob` and `grep` are slow or exit with 127 (no `rg`) | Run `pnpm run bootstrap <distro>` and follow its install command for `ripgrep` (user-local `~/.local/bin` is often absent from non-interactive PATH) |
| `npm install` / `pnpm add` / `cargo` fail with `EROFS` | Only the workspace is writable by default; enable toolchain `writableRoots` (`~/.npm`, `~/.cache`, `~/.local/share/pnpm`, etc.) in the Settings Policy Card or on `wsl-shell` and `wsl-fs` ([CONFIGURATION](docs/CONFIGURATION.md#toolchain-caches-and-extra-writable-roots)) |
| Plugins page finishes without feedback | Check the profile's `package.json` under `dsh.profile.bundles`: if `dsh-plugin-wsl-env` is listed, it is installed |
| Manual `wsl-shell` / `wsl-fs` patch has no effect | Both are nested inside `preset-wsl`; run `pnpm run preset --check <patch>` to print the full replacement block |
| Changes under `src/` or `client/` have no effect after rebuild | Run `pnpm run sync:windows` to update the Windows runtime mirror, then restart the app |

More error codes in [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md#error-codes); non-goals and known limits in [docs/LIMITATIONS.md](docs/LIMITATIONS.md).

## Development

```bash
pnpm install           # dev, test, and runtime dependencies (including the yaml parser/editor)
pnpm run build         # compile src/ to lib/ and bundle client/ into client.js (committed)
pnpm test              # style, links, requirements, doc consistency, syntax, build, types, unit tests
pnpm run test:coverage # unit tests with per-module & global coverage thresholds
pnpm run sync:windows  # update the Windows mirror loaded by the desktop app
```

Requires Node `^22.19.0 || >=24.0.0`; `src/` holds TypeScript sources and `client/` holds web client modules, while `lib/` and root `client.js` are committed build artifacts. Real-machine probes under `test/probe/` run on Windows + WSL 2. See [CONTRIBUTING.md](CONTRIBUTING.md).

## Documentation

| Document | Content |
|---|---|
| [docs/QUICKSTART.md](docs/QUICKSTART.md) | 3-minute setup, recipes, compatibility |
| [docs/PERFORMANCE.md](docs/PERFORMANCE.md) | ext4 agent vs 9p benchmarks and reproduction scripts |
| [docs/MIGRATION.md](docs/MIGRATION.md) | Upgrading across versions and release gates |
| [docs/COMPATIBILITY.md](docs/COMPATIBILITY.md) | Tested Windows/WSL/distro matrix and support scope |
| [docs/API.md](docs/API.md) | Package subpath exports reference |
| [docs/CONFIGURATION.md](docs/CONFIGURATION.md) | Configuration keys, security postures, and override rules |
| [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) | Service composition, path routing, sandbox, error codes |
| [docs/LIMITATIONS.md](docs/LIMITATIONS.md) | Non-goals and declared operational boundaries |
| [docs/ROADMAP.md](docs/ROADMAP.md) | Native agent architecture plan and deferred items |
| [docs/ROADMAP-1.0.md](https://github.com/Big-Dao/dsh-plugin-wsl-env/blob/main/docs/ROADMAP-1.0.md) | 1.0 roadmap and ecosystem integration plan |
| [docs/VALUE.md](docs/VALUE.md) | Value proposition and alternative trade-offs |
| [CONTRIBUTING.md](CONTRIBUTING.md) | Development loop, CI gates, and probe suite |
| [SECURITY.md](SECURITY.md) | Security model, `partial` enforcement scope, disclosure |
| [SUPPORT.md](SUPPORT.md) | Supported platforms/peers and feedback channels |
| [docs/RELEASING.md](docs/RELEASING.md) | Release checklist and verification automation |

## Community listings

本项目授权 [DSH Plugin](https://dsh-plugin.org/) 收录本仓库，并在该站展示插件信息。

(This project authorizes [DSH Plugin](https://dsh-plugin.org/) to list this repository and display the plugin's information on that site.)

## License

[MIT](LICENSE) — issues, compatibility reports, and stars are welcome on [GitHub](https://github.com/Big-Dao/dsh-plugin-wsl-env).
