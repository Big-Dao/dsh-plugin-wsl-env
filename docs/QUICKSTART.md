# Quickstart

[中文](QUICKSTART.zh.md)

Steps from a Windows + WSL 2 machine to a working WSL session.
This page is the entry point; every claim links to the document that owns it.

## 0. Do you need this plugin?

If the harness can run inside the distro, installing the CLI there and
skipping this plugin is simpler — the
[README's decision table](../README.md#do-i-need-this-plugin) has the cases:

```bash
# inside the distro; the CLI needs Node >= 24.9
npm install -g @deepseek-ai/dsh
dsh web                       # browser UI, reached through WSL's localhost forwarding
dsh headless "run the tests"  # one task, one answer, exit
```

The rest of this page assumes the desktop app stays on Windows and this plugin
supplies the WSL environment.

## 1. Prerequisites

| Need | How to check | If missing |
|---|---|---|
| Windows 10/11 with WSL 2 | `wsl.exe -l -v` shows `VERSION 2` | `wsl.exe --install` |
| A distro | one line in the list above | `wsl.exe --install -d Ubuntu` |
| `bubblewrap` | `wsl.exe -d <distro> -- which bwrap` | `wsl.exe -d <distro> -u root -- sh -c "apt-get update -qq && apt-get install -y --no-install-recommends bubblewrap ripgrep git"` (or `scripts/bootstrap.sh <distro> --install`, supporting apt/dnf/pacman/zypper/apk) |
| Optional: systemd + Linger (persistent dev servers) | `npx -y dsh-plugin-wsl-env` (no clone) or `pnpm run doctor` (checkout) | With shipped `sessionSandbox: auto`, missing systemd/Linger falls back to per-command `bubblewrap`; for persistent background processes, set `[boot] systemd=true` in `/etc/wsl.conf`, run `wsl --shutdown`, then `loginctl enable-linger "$USER"` |
| Node `^22.19.0` or `>=24.0.0` | only needed for source/development work | not needed inside the distro to use the published plugin |

No terminal at hand? Several ways without one: the sidebar's **WSL
environment** panel runs a quick doctor check per distro, listing the badge,
numbered failing items and warnings. Every row offers **快速检查** and
**完整诊断**; both are read-only. When the full report finds repairable
plugin-owned state, a separate **修复插件状态** action appears and re-verifies
the result. Typing `/wsl-doctor [quick|full|<section>]`
in the composer also runs host-side and renders in the UI — no model turn, no
tokens; in a session, ask for a diagnosis and the model runs the `wsl_doctor`
tool (mounted by this plugin), the verdict landing in the transcript; and the
session-start preflight logs the same verdict on every session start, and adds
it to the session's context only when blocked.
`DSH_WSL_DOCTOR` additionally carries a ready-to-run command for the doctor
script itself (`sh -c "$DSH_WSL_DOCTOR --json"`).

The doctor (`npx -y dsh-plugin-wsl-env`, `scripts/doctor.mjs`, or `pnpm run doctor` from a checkout) checks
the environment and ends in a verdict: `ready` means every check that run
covered passed — not a promise about a later command; `blocked` names the exact
checks to fix, each with a copy-paste remedy. It reads the distro's WSL mode
from `wsl.exe -l -v` itself, so no separate version check is needed, and skips
internal helper distros (`docker-desktop`, `docker-desktop-data`) during auto
selection (`--distro` and `--all` still include them). Doctor is
read-only unless you pass `--fix`
(the stale-scope sweep and a broken agent cache, both re-verified; `session.linger`
and the Windows git trust after confirmation) or `--fix --install` (packages, after a
confirmation); `--fix-owned` restricts a fix run to plugin-owned state
(the panel's separate repair action); `--bundle <path>` writes
the diagnostic file a setup report attaches (`--redact` strips the paths
from it). A run can be scoped — `--quick` probes the first-command
prerequisites plus one combined optional-tool probe (~10 s), `--sections
<list>` (comma-separated) runs the
named sections — or widened with `--all` to every installed distro; the
report itemizes every check with an explicit status marker, grouped by
distro. The fixed skeleton renders in the host's language
(`--locale <tag>` or `DSH_WSL_DOCTOR_LOCALE` overrides the detection).

## 2. Install

The desktop app has no `dsh` command; open **Plugins** in the sidebar, choose
**Add plugin**, and enter the exact package name `dsh-plugin-wsl-env` (or
`dsh-plugin-wsl-env@next` for `0.48.0-alpha.4` on DSH `>= 0.4.1-alpha.2`). That
writes the profile's `package.json` and its `dsh.profile.bundles` entry.

Version matrix (checked 2027-01-02):

| DSH version | Plugin version / dist-tag | Note |
|---|---|---|
| `>= 0.4.1-alpha.2` | `0.48.0-alpha.4` (`@next`) | Use `dsh-plugin-wsl-env@next` (`@deepseek-ai/dsh@alpha` for CLI) |
| `0.4.0-rc.1` – `0.4.0-rc.2` | `0.47.0` (`@latest` / `@dsh-0.4.0`) | Pin `dsh-plugin-wsl-env@0.47.0` or `@dsh-0.4.0` (Discover market auto-picks); uninstall first before downgrading from `0.48.0-alpha.4` (or an earlier `0.48.0` prerelease) |

For a profile that already overrides the preset, keep the override as the full
`preset-wsl` block — `pnpm run preset --check <patch>` fails loudly when a layer
targets `wsl-shell`/`wsl-fs` by id.

The plugin never edits the installed `resources/app.asar`: an app upgrade
cannot drop the bridge. The **Settings → WSL Environment** page's **Plugin
version** card reads the installed and running versions, checks the registry
through the host's plugin manager, and offers **一键升级** (one-click upgrade)
when a newer stable release exists; the Plugins page remains the fallback.
An upgrade takes effect after a restart, or after a page reload when the host
reports HMR applied it. Uninstall happens on the Plugins page, after which
`~/.cache/dsh-wsl` can be deleted. If you added a local `workspace-files-wsl`
workaround to your profile to restore previews, remove it after upgrading: the
plugin no longer mounts that row.

## 3. Open a WSL workspace

Start the desktop app the way its Start-menu shortcut does: `DeepSeek Harness.exe`,
no arguments — it opens the profile the app is configured with (the Plugins page
writes into that one).

In the GUI, open a folder through the picker (`\\wsl.localhost\<distro>\home\<you>\proj`)
or an UNC path directly. The session's commands, file tools, terminal and previews
all run in that distro; a Windows folder keeps the normal Windows environment.

The **Settings → WSL Environment** page is the diagnostic page: it shows a
3-step first-run onboarding guide, lists user-facing distros (hiding internal
`docker-desktop` / `docker-desktop-data` helpers and showing a `wsl --install`
guide when none exist), runs one distro's quick or full read-only doctor check on
demand (showing whether bwrap, systemd and Linger are in place) with one-click
copyable remedy commands, and offers
**Quick check** / **Full diagnosis** (**快速检查** and **完整诊断** in Chinese)
on every row. If a report detects missing `bubblewrap`, an explicit two-step
confirmed **Install bubblewrap** button installs and re-verifies it; if
`git.win-safe` or `session.linger` (with systemd) is fixable, **Fix system
setup** prompts before applying; if the full report finds repairable
plugin-owned state (a stale session scope or a broken agent cache), a separate
**修复插件状态** action runs `--fix-owned` and re-verifies the result. Check
actions remain available after a result; the
row also shows when the check ran, its source (manual, or the page-load
background refresh), and its result structure (pass/warn/fail/info/skip, plus
the per-section tallies). Its **Plugin version** card reads the
installed/running versions and offers the one-click upgrade described above.
The last result survives a page reload from the local store, and a stored
result for a running distro is re-checked in the background on load. Each
checked row offers **清除** and the card **清除全部** to drop local results
without probing or modifying a distro. The explicit repair sweeps the scopes and purges the cache when they need it,
then re-verifies; every other warning keeps its manual remedy, and the action never installs
packages or rewrites Windows-owned configuration (a check boots a stopped
distro, so checks and repairs only run on a click). Workspaces still open through
**Add workspace**; selecting a folder inside a
distro through the picker makes the app ask once how to open it: **Remote
WSL** (the default — commands, files and the terminal all run in the distro) or
**Windows access** (the folder as an ordinary Windows share over 9p, without the
Linux toolchain). The choice is recorded in the `auto-preset` row's
`windowsWorkspaces` and applies to later sessions in that workspace too.
A Windows-access directory is called out in the session itself: a distro workspace
running a non-WSL preset keeps a warning above the composer, with a one-click switch
while the session is still blank and the access-record fix once a turn has started.
Two distros can be open at once, each with its own environment.

The panel keeps its initial guidance brief and puts detailed version and
check/repair explanations in collapsed disclosures. While an action is running,
it names the current operation and notes that a stopped distro may start; it
does not invent a percentage or time estimate. Buttons and disclosures work
with the keyboard, and status and error updates expose screen-reader semantics.

### Open the workspace in VS Code (Remote-WSL)

Opening the WSL folder as a Windows UNC share works but is the degraded mode:
files cross 9p, the terminal is PowerShell, extensions run on Windows. The full
integration is VS Code's Remote-WSL — the server runs inside the distro, the
integrated terminal is the distro shell, and file operations are local ext4:

```powershell
# from the plugin checkout:
scripts/open-wsl-vscode.ps1 -Path "\\wsl.localhost\ubuntu\home\me\proj"
# or by hand:
code --folder-uri "vscode-remote://wsl+ubuntu/home/me/proj"
```

Requires the `code` shim on PATH (VS Code installer adds it) and the
Remote-WSL extension.

In the desktop GUI, the Session header menu also carries
**在 VS Code 中打开（WSL）**: it converts the Session workspace to the same URI
and launches the editor with a cleaned environment, so it does not depend on a
patched `app.asar`.

![The directory picker listing a WSL distro's folders](https://raw.githubusercontent.com/Big-Dao/dsh-plugin-wsl-env/main/docs/screenshots/picker.png)

The terminal panel runs in the same distro — `uname -a` answers with the
distro's kernel, not Windows':

![The GUI terminal running inside the distro](https://raw.githubusercontent.com/Big-Dao/dsh-plugin-wsl-env/main/docs/screenshots/terminal.png)

And the Sidebar's preview renders WSL files in place:

![The GUI preview rendering a WSL file](https://raw.githubusercontent.com/Big-Dao/dsh-plugin-wsl-env/main/docs/screenshots/preview.png)

**Where skills live.** A WSL session's skill catalog is served by this plugin's preset, which
scans: the project's `.agents/skills/` or `.dsh/skills/` (inside the repository, in the distro),
and the **Windows-side** `%USERPROFILE%\.agents\skills\` and `%USERPROFILE%\.dsh\skills\`
(read into the distro through `/mnt/c`). A skill is a directory holding a `SKILL.md` whose
frontmatter carries `name` and `description`. Note: `~/.agents/skills` **inside** WSL is not
scanned — the host resolves the Windows user directory. When a root cannot be read, the
session-open preflight names the root and its code in the session; `/wsl-doctor full` re-checks.

## 4. Verify

Ask for a command, e.g. `pwd && uname -a`. Expected: the Linux path and the
distro kernel. If the first command fails, the error names the remedy; the
[doctor](CONFIGURATION.md) and the [Troubleshooting table](../README.md#troubleshooting)
cover the common cases.

First-write note: the sandbox asks for permission before a write the session
policy has not granted — the prompt names the command and the target, and
allowing it once is safe. Enabling `loginctl enable-linger <user>` inside the
distro prevents the repeat prompts a non-lingering user manager causes.

The probe below runs the shipped kernel-enforced bwrap profiles live — writes
inside the workspace land, tested writes outside are refused with `EROFS`, and
the strict profile hides `/mnt` entirely
([`test/probe/sandbox.sh`](https://github.com/Big-Dao/dsh-plugin-wsl-env/blob/main/test/probe/sandbox.sh)):

This is partial isolation, not a Windows security boundary: Windows interop
can still launch executables outside `/mnt`. See [LIMITATIONS.md](LIMITATIONS.md).

![The sandbox probe: every expectation holds, the kernel refuses what the profile does not grant](https://raw.githubusercontent.com/Big-Dao/dsh-plugin-wsl-env/main/docs/screenshots/sandbox.png)

## Recipes

Commands run in the model's session, inside the distro, from the workspace root.

### Node / TypeScript

```bash
node -v && pnpm -v
pnpm install
pnpm test
pnpm dev            # a dev server survives the command that started it with sessionSandbox: true
```

#### Getting Node and pnpm onto the login shell's PATH (tested: fnm / nvm)

DSH runs commands in the distro through a **login shell** (`bash -l`): it reads
`~/.profile`, not `~/.zshrc`. Toolchain configuration that only works in an
interactive terminal is "command not found" inside a session — the easiest trap
on this page. This is the from-zero sequence as measured on 2026-12-15 on
Ubuntu (WSL 2).

**Version manager**: the `eval "$(fnm env)"` in `~/.bashrc` works in a session
only because Ubuntu's `~/.profile` sources `~/.bashrc` — do not assume another
distro does. nvm users put its bootstrap in `~/.profile`:

```bash
export NVM_DIR="$HOME/.nvm"; [ -s "$NVM_DIR/nvm.sh" ] && \. "$NVM_DIR/nvm.sh"
```

**pnpm**: Node 25 stopped bundling `corepack`, so `corepack enable pnpm` is not
available on current Node; install it with npm, then make sure its bin directory
is on the **login shell's** PATH:

```bash
npm install -g pnpm        # measured: 21 s
npm config get prefix      # measured: ~/.npm-global; if its bin is only in ~/.zshrc / ~/.bashrc, a session still cannot find pnpm
echo 'export PATH="'"$HOME"'/.npm-global/bin:$PATH"' >> ~/.profile
```

Verify inside a DSH session, not in a terminal:

```bash
command -v node pnpm       # measured: fnm's multishell path / ~/.npm-global/bin/pnpm
node -v && pnpm -v         # measured: v26.14.0 / 11.7.0
```

With both resolving inside the distro, continue with `pnpm install` above.

On a cold cache or a new dependency, `workspace-write` blocks the
`~/.npm`/pnpm-store writes (`EROFS`). Configure the same `writableRoots` list on
`wsl-shell` and `wsl-fs` (e.g. `~/.npm`, `~/.cache`, `~/.local/share/pnpm`);
see [CONFIGURATION](CONFIGURATION.md#toolchain-caches-and-extra-writable-roots).

The server's port can appear in `DSH_WSL_PORTS` after a successful snapshot
(refreshed every 10 s by default); open a forwarded port from Windows at
`http://localhost:<port>`.

### Python

```bash
python3 -m venv .venv && . .venv/bin/activate
pip install -r requirements.txt
python -m pytest
```

Use the distro's interpreter, not a Windows one: the session's `python3` is the
one on the distro `PATH` (pyenv/conda shims included).

#### Pinning Python with uv (tested, no shims)

pyenv's shims live on the interactive shell's `PATH` (see the `~/.profile` note
in the Node recipe above). `uv` needs no shim: it installs to `~/.local/bin`
(visible to the login shell by default), manages interpreters itself, and a
session uses the project's own `.venv/bin/python`. Measured on 2026-12-15 on
Ubuntu (WSL 2):

```bash
curl -LsSf https://astral.sh/uv/install.sh | sh   # 48 s; installs to ~/.local/bin, no ~/.profile change
uv init --name demo --python 3.11                 # --python sets requires-python; omitted, it pins the system interpreter (measured: >=3.14)
uv venv --python 3.11                             # 1 s; the interpreter's first download is extra
uv add requests                                   # 7 s
```

Inside a DSH session there is **nothing to activate**:

```bash
.venv/bin/python -c "import sys; print(sys.executable)"   # measured: the project's .venv/bin/python
uv run python -c "import sys; print(sys.executable)"      # measured: the same
```

`uv` keeps its cache in `~/.cache/uv` and interpreters in
`~/.local/share/uv/python` — on a cold cache both belong in `writableRoots`,
or `workspace-write` refuses the download with `EROFS`.

### Rust

```bash
cargo build --release
cargo test
```

Targets are compiled natively for the distro's architecture (x86_64 or aarch64);
do not reuse Windows `target/` directories.

### Go

```bash
go build ./...
go test ./...
```

The module cache normally lives under the distro user's `$GOPATH`; its actual
location and backing filesystem depend on the Go environment and mounts.

### Monorepo

Open the repository root as the workspace. Each package's commands run from the
same distro; `pnpm -r`, `turbo`, `nx` and `make` see one Linux filesystem. The
file watcher uses inotify for unbounded directories when `inotifywait` is
available; otherwise it falls back to polling. If a change is missed, see the
watcher bounds in [CONFIGURATION.md](CONFIGURATION.md).

## Compatibility

Honest status, not a promise. "Probed" means a real-machine run is recorded in
this repository; "target" means the design supports it but the leg has not been
executed here.

| Tier | Configuration | Status |
|---|---|---|
| 1 | Ubuntu / Debian, systemd, x86_64 | Probed. Debian harness-level probes pass against a `wslfs-debian` profile (2026-10-26). |
| 2 | Fedora, openSUSE, Arch, Alpine; aarch64 native agent | Distro matrix in [COMPATIBILITY.md](COMPATIBILITY.md). aarch64 18-check runs under qemu in CI; physical aarch64 WSL is out of scope. |
| Unsupported | WSL 1, Linux/macOS hosts, Windows without WSL 2 | Not supported; the plugin attaches to `wsl.exe` |

With `sessionSandbox: auto` a distro without systemd/Linger still gets the
per-command `bubblewrap` sandbox and the result reports the narrower scope;
`true` refuses. See [CONFIGURATION.md](CONFIGURATION.md#sandbox-and-preflight) for
the sandbox trade-offs and [PERFORMANCE.md](PERFORMANCE.md) for the measured
latency.

## Demo

The screenshots above show the picker, terminal, preview and sandbox probe.
There is no GIF yet. The [Troubleshooting table](../README.md#troubleshooting)
and the probe output (`pnpm run probe:sandbox`, `pnpm run probe:gui-preview`)
provide reproducible evidence; the remaining demo work is tracked in
[ROADMAP-1.0.md](https://github.com/Big-Dao/dsh-plugin-wsl-env/blob/main/docs/ROADMAP-1.0.md#wsl-302--discoverability-and-docs-entry).
