# dsh-plugin-wsl-env

**English** · [中文](docs/README.zh.md)

[![CI](https://github.com/Big-Dao/dsh-plugin-wsl-env/actions/workflows/ci.yml/badge.svg)](https://github.com/Big-Dao/dsh-plugin-wsl-env/actions/workflows/ci.yml)
[![npm](https://img.shields.io/npm/v/dsh-plugin-wsl-env)](https://www.npmjs.com/package/dsh-plugin-wsl-env)
[![license](https://img.shields.io/npm/l/dsh-plugin-wsl-env)](LICENSE)

Turns a WSL 2 distro into the execution environment of a [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness) desktop session: commands, files and the terminal all run inside the distro, while the harness stays on Windows. DeepSeek Harness ships in two forms — an npm CLI with a web UI, and a desktop app for macOS and Windows; this plugin serves one combination only, the desktop app on Windows with the project in a WSL 2 distro. No service installed in the distro, no port opened; confined commands run under the `bubblewrap` sandbox.

**Measured highlights** ([performance benchmarks](docs/PERFORMANCE.md)):
- **Zero 9p latency tax**: the resident native agent reads/writes ext4 directly (`stat` p95 **2.7 ms**, `listDir` **5.1 ms**, 16 concurrent reads **2.4–4.1 ms**; Git snapshot calls drop from **~232 ms → ~1.6 ms**, saving >1.4 s per snapshot).
- **Zero server install, zero open ports**: communicates over a single `wsl.exe` stdio pipe, with built-in Desktop skills (`app.asar`) transparently preserved.
- **Works out of the box with sandboxing on**: `sessionSandbox: auto` uses a persistent systemd user scope when ready and automatically falls back to per-command `bubblewrap` confinement otherwise (fail-closed).

![Without the plugin: the desktop app runs entirely on Windows — commands land in CMD/PowerShell, files reach the distro over a 9p share](docs/screenshots/without-plugin.svg)

![With the plugin: the GUI and model calls stay on Windows, commands and files run in the distro, joined by one stdio pipe](docs/screenshots/with-plugin.svg)

![Open a WSL distro folder in the picker and get a native Linux terminal inside the distro](docs/screenshots/terminal.png)

**New here?** Start with [docs/QUICKSTART.md](docs/QUICKSTART.md).

## Why this plugin

"When the agent keeps failing on a WSL project, make the desktop app work directly in the distro's environment — no moving, no service, no giving up the sandbox."

- The model's strength is POSIX, its weakness CMD/PowerShell: a Windows workspace gets only the weakness, and a WSL workspace gets `wsl.exe` wrapping that loses environment and state. This plugin runs the scripts unchanged in a persistent distro session.
- Commands run in the distro's login shell: `PATH`, `nvm`, `cargo`, `pyenv` and rc files all apply.
- No service in the distro, no port; the only persisted artifact is the agent cache under `~/.cache/dsh-wsl/agent/`.
- Confined commands run under `bubblewrap` by default; without bwrap the command fails, never runs unconfined.
- The environment is per session: a distro folder runs in the distro, a Windows folder stays Windows — both in one process.
- GUI integrated: the folder picker lists distros, the terminal opens in the distro, the model sees listening ports.

The full argument (why Linux rather than PowerShell, value and costs) is in [docs/VALUE.md](docs/VALUE.md).

## Install

The desktop app has no `dsh` executable; install and verify in three steps (**no repo clone required**):

1. **Add the plugin**: open **Plugins** → **Add plugin**, enter `dsh-plugin-wsl-env`, and enable it. (With the experimental **Custom plugin indexes** bundle on, you can also install from **Discover** by adding `https://big-dao.github.io/dsh-plugin-wsl-env/index.json`; see [market/README.md](https://github.com/Big-Dao/dsh-plugin-wsl-env/blob/main/market/README.md).)
2. **Install `bubblewrap` and recommended CLI tools** inside the target distro — after adding the plugin you can click **Quick check** in the sidebar **WSL environment** panel and confirm the one-click **Install bubblewrap** button, click **Copy command** on any remedy, or run `npx dsh-wsl-doctor --fix --install --yes` (replace `<distro>`, e.g. `Ubuntu`):
   ```powershell
   wsl.exe -d <distro> -u root -- sh -c "apt-get update -qq && apt-get install -y --no-install-recommends bubblewrap ripgrep git"
   ```
3. **Restart and verify**: restart the app, open a folder under `\\wsl.localhost\<distro>\...` (internal `docker-desktop` / `docker-desktop-data` helper distros are filtered automatically), and type `/wsl-doctor` in the composer — or run the zero-clone doctor directly from a Windows terminal:
   ```powershell
   npx -y dsh-plugin-wsl-env
   ```

Remaining prerequisites (no Node.js needed inside the distro):

| Prerequisite | Notes |
|---|---|
| Windows 10/11 + WSL 2 + ≥1 distro | `wsl.exe -l -v` shows `VERSION 2`; otherwise `wsl.exe --install` |
| Optional: systemd + Linger (persistent dev servers) | With the shipped `sessionSandbox: auto`, missing systemd/Linger automatically falls back to per-command `bubblewrap` confinement; to keep background processes alive across commands, set `[boot] systemd=true` in `/etc/wsl.conf`, run `wsl --shutdown`, and run `loginctl enable-linger "$USER"` once |
| Optional: `inotify-tools` (live file watching) | Not required; falls back to polling when absent |

The plugin never edits the installed `resources/app.asar` and transparently delegates read-only access for packaged built-in skills. The sidebar **WSL environment** panel shows the installed and running plugin versions, checks the registry through the host's plugin manager, and offers a one-click upgrade when a newer stable release exists; installing again from the Plugins page remains the fallback. An upgrade takes effect after a restart, or after a page reload when the host reports HMR applied it. Uninstall on the Plugins page, then `~/.cache/dsh-wsl` can be deleted. Details in [docs/QUICKSTART.md](docs/QUICKSTART.md).

## Using it

Open a distro folder as the workspace, e.g. `\\wsl.localhost\ubuntu\home\you\project`.

- A folder opened in any distro runs in that distro.
- Commands run in the distro's login shell; `/home/you/x` and `\\wsl.localhost\ubuntu\home\you\x` are the same file.
- **New terminal** opens a shell in the same distro and directory.
- The model sees listening ports and returns dev-server URLs (WSL 2 forwards localhost).
- Permissions: `read-only` / `workspace-write` (default) / `danger-full-access`; only the last runs without the sandbox.
- The sidebar **WSL environment** panel diagnoses per distro; see [docs/DIAGNOSTICS.md](docs/DIAGNOSTICS.md).

## Do I need this plugin?

If the harness can run entirely inside the distro, skip this plugin: install the CLI in the distro (commands in [QUICKSTART §0](docs/QUICKSTART.md)). Use this plugin when the harness must stay on Windows:

| Setup | What to use |
|---|---|
| a terminal or browser UI is enough | the CLI inside the distro |
| the Windows desktop app, commands and files in the distro | this plugin |
| one session reaching both Windows and WSL folders | this plugin |

One trap: the `desktop` profile name is owned by the Electron app, and the npm CLI refuses to manage its plugins — use the in-app Plugins page. Full comparison in [docs/VALUE.md](docs/VALUE.md).

## How it compares

| | Desktop remote (VS Code, ZCode) | This plugin |
|---|---|---|
| Inside the distro | a helper server | one cached agent binary |
| Network | a listening port | none |
| Command sandbox | none | `bubblewrap` |
| Removal | delete the server | delete the cache |

A desktop remote is more mature; a CLI inside WSL is simpler. This plugin is for: the harness stays on Windows and commands must be sandboxed.

## Configure

Settings live on named rows in `$DSH_HOME/profiles/<name>/cordis.patch.yml`. `wsl-shell`/`wsl-fs` are nested inside `preset-wsl`; overriding them by id does not work — override the whole row (generate the block with `npx dsh-wsl-preset`; see [docs/CONFIGURATION.md](docs/CONFIGURATION.md)). To opt into the confined `ctx.environments` WSL transports, start from the minimal fragment [`examples/environment-wsl.cordis.patch.yml`](examples/environment-wsl.cordis.patch.yml). Every key and recipe is in [docs/CONFIGURATION.md](docs/CONFIGURATION.md); [`cordis.patch.yml`](cordis.patch.yml) is the commented reference for the shipped values.

## Architecture

```text
app level (per process)
├─ directory-picker-wsl, workspace-files, subprocess-wsl
├─ fs-routing: root filesystem routed by path
└─ auto-preset: binds the wsl preset when a session opens a distro folder

wsl preset (per session)
├─ wsl-shell: commands
└─ wsl-fs: file operations
```

Commands and file operations go through a resident agent in the distro (systemd user scope + `bubblewrap` profile). Distro UNC paths route to the distro; drive-letter paths stay on the host. See [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md).

## Sandbox

| Mode | What a command can do |
|---|---|
| `read-only` | read the whole distro (a `denyReads` list can hide paths from this — see CONFIGURATION); only a fresh `/dev` is mounted, nothing else writable |
| `workspace-write` | plus the session workspace and any configured `writableRoots` |
| `danger-full-access` | no sandbox |

Without `bubblewrap`, confined commands report `SANDBOX_UNAVAILABLE` and do not run. Enforcement is `partial`: a process inside the distro can still start Windows programs through `/mnt/c`. See [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md#sandbox) and [SECURITY.md](SECURITY.md).

An optional `denyReads` list hides credential paths from a confined session — commands, the file tools (reads and changes) and searches; it is off by default. Under the default configuration the command plane does not stop a read through a Windows program: add `interopVisibility: masked` and `socketIsolation: strict` for that. See [Hidden paths (denyReads)](docs/CONFIGURATION.md#hidden-paths-denyreads).

## Troubleshooting

| Symptom | Fix |
|---|---|
| every command reports `SANDBOX_UNAVAILABLE` | install `bubblewrap` in the distro, or set `sandbox: false` |
| the session refuses before the first command | run `pnpm run doctor`; enable systemd and linger, or set `sessionSandbox` to `auto` or `false` on `wsl-shell` and `wsl-fs` |
| `glob` and `grep` are slow in the distro, or fail with exit 127 (no `rg`) | run `pnpm run bootstrap <distro>` and use its printed install command to install `ripgrep`; a user-local install under `~/.local/bin` is not on the PATH commands run with |
| `npm install` / `pnpm add` fail with `EROFS` | the sandbox grants only the workspace by default; configure `writableRoots` on `wsl-shell` and `wsl-fs` (e.g. `~/.npm`, `~/.cache`, `~/.local/share/pnpm`); see [CONFIGURATION](docs/CONFIGURATION.md#toolchain-caches-and-extra-writable-roots) |
| the Plugins page finishes without feedback | trust the profile's `package.json` and its `dsh.profile.bundles` entry: the plugin listed there is installed |
| a profile patch for `wsl-shell`/`wsl-fs` changes nothing | those rows are nested inside `preset-wsl`. Run `pnpm run preset --check <patch>`; it fails with the complete block to paste |
| changes to `src/` or `client/` have no effect after rebuilding | run `pnpm run sync:windows`, then restart the app |

More error codes in [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md#error-codes); what the plugin does not do is in [docs/LIMITATIONS.md](docs/LIMITATIONS.md).

## Development

```bash
pnpm install           # development dependencies
pnpm run build         # compile src/ into lib/ and bundle client/ into client.js (committed)
pnpm test              # style, links, requirement citations, doc consistency, syntax, build consistency, types, unit tests
pnpm run test:coverage # unit tests with coverage thresholds
pnpm run sync:windows  # update the Windows-side copy the app loads
```

Node `^22.19.0 || >=24.0.0`; `src/` is TypeScript and `client/` holds the web client modules, while `lib/` and root `client.js` are committed build outputs. Real-machine probes run on Windows + WSL only. See [CONTRIBUTING.md](CONTRIBUTING.md) and `test/probe/`.

## Documentation

| Document | Content |
|---|---|
| [docs/QUICKSTART.md](docs/QUICKSTART.md) | first run, recipes, compatibility |
| [docs/PERFORMANCE.md](docs/PERFORMANCE.md) | ext4 agent vs 9p, measured latency, how to reproduce |
| [docs/MIGRATION.md](docs/MIGRATION.md) | upgrading from earlier versions, release gates |
| [docs/COMPATIBILITY.md](docs/COMPATIBILITY.md) | the tested Windows/WSL/distro matrix and scope decisions |
| [docs/API.md](docs/API.md) | the package's subpath exports at a glance |
| [docs/CONFIGURATION.md](docs/CONFIGURATION.md) | every configuration key and how to override it |
| [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) | services, path routing, sandbox, error codes |
| [docs/LIMITATIONS.md](docs/LIMITATIONS.md) | what the plugin does not do |
| [docs/ROADMAP.md](docs/ROADMAP.md) | current plan and deferred work |
| [docs/ROADMAP-1.0.md](docs/ROADMAP-1.0.md) | the 1.0 and ecosystem plan |
| [docs/VALUE.md](docs/VALUE.md) | value and trade-offs |
| [CONTRIBUTING.md](CONTRIBUTING.md) | development loop, gates, probes |
| [SECURITY.md](SECURITY.md) | private vulnerability reporting |
| [SUPPORT.md](SUPPORT.md) | supported versions and support channels |
| [docs/RELEASING.md](docs/RELEASING.md) | release checklist |

## License

MIT. See [LICENSE](LICENSE).
