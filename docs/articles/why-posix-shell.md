# Why your AI keeps failing at scripts on Windows: it learned bash, not PowerShell

> One sentence: the model writing POSIX commands inside PowerShell is not a model-quality
> problem — it is us putting it in the wrong shell.
> This post covers the three mismatches, why "develop inside WSL" is the right direction,
> and why merely opening the UNC path is not enough.

![AI keeps getting Windows scripts wrong: PowerShell failing on the left, bash running it on the right](../screenshots/social/social-16x9.en.png)

## 1. One task, two shells

Ask it to copy the Python files from `src/` to `dist/` and it writes:

```sh
cp src/*.py dist/
```

One line inside a distro. Inside Windows PowerShell:

```
cp : The term 'cp' is not recognized as a cmdlet, function, or script file.
```

It did not "write bad syntax". It wrote the language it knows best. The examples, CI
scripts, Dockerfiles and Stack Overflow answers a model has seen are overwhelmingly POSIX
shell; `bash`, `grep`, `sed`, `find -printf` are its first instinct.

## 2. Three mismatches, each enough to fail a task on its own

### 2.1 Syntax priors

PowerShell and POSIX shell differ on slashes and backslashes, quoting and escaping,
pipelines, environment variables, exit codes and path separators. The nasty part is the
part that *looks* similar: `cp` is an alias for `Copy-Item`, `rm` has recycle-bin
semantics, `$?` and `$LASTEXITCODE` are not the same thing, redirection has its own
encoding rules. These near-misses are the hardest to debug, because the error message
often points somewhere else.

### 2.2 Toolchains

`nvm`, `rbenv`, `pyenv`, `cargo`, `uv`, GNU `rg` — these are first-class on Linux. On
Windows they are ports or absent, and the `source ~/.nvm/nvm.sh` line in a project script
has no PowerShell equivalent. The model then has to translate on every call: probe `PATH`,
swap commands, swap quoting. That translation layer is itself a failure source.

### 2.3 Environment drift

PowerShell version, execution policy, `PATH` and installed tools differ per machine on
Windows; Linux environments are easier to reproduce and containerize. "It works on my
machine" is a distribution problem, not a bug report.

The three add up to more failed commands, more retries, and more time spent on syntax
instead of the task.

## 3. So "develop inside WSL" is right — with a second trap

Putting the project in WSL 2 fixes all three layers at once: the login shell is POSIX, the
toolchain is Linux, the environment is reproducible.

But if you open `\\wsl.localhost\ubuntu\...` from a Windows desktop app, you hit the second
trap: **the 9p share**. Every file operation crosses a protocol boundary; small-file
workloads feel it most, and symlinks and permission bits stop being faithful. File trees,
search and `git status` — the "many small reads" operations — make the latency visible.

The security side is subtler: a Windows restricted token cannot reach WSL (`wsl.exe`
returns `Wsl/E_ACCESSDENIED`), so "commands can run in WSL" and "commands have a boundary"
often become an either/or.

## 4. Move the execution world into the distro

[dsh-plugin-wsl-env](https://github.com/Big-Dao/dsh-plugin-wsl-env) does one thing: **the UI
stays on Windows; commands, files, search and the terminal move into the distro, joined by a
single `wsl.exe` stdio pipe.**

- **Commands**: `ctx.shell` runs the distro's login shell (`nvm`/`cargo`/`pyenv` just work).
  It is not "translate the command into `wsl.exe -- bash -c`" — `cwd` and shell state carry
  across calls.
- **Files**: a resident static-musl agent reads ext4 directly. Measured `stat` p95 2.7 ms,
  `listDir` 5.1 ms, 16 concurrent reads 2.4–4.1 ms, and Git snapshot calls drop from
  ~232 ms to ~1.6 ms.
- **Sandbox**: confined commands run under `bubblewrap` plus a `systemd` user scope inside
  the distro, with `denyReads` (hide `~/.ssh`, `.env`) and `networkIsolation`; a missing
  `bwrap` fails closed instead of degrading. It declares `enforcement: partial`.
- **Zero install**: no service in the distro, no listening port, no `~/.vscode-server`.

![Open a WSL folder, ask for one command, and the Trajectory shows a bash tool call](../screenshots/demo.gif)

That is a real capture: open a WSL folder, pick a model, ask for `uname -sr && pwd`, then
read the **Trajectory** — the raw tool call is `bash`, and the result is
`Linux 6.18.58.1-microsoft-standard-WSL2` plus a `/home/...` path.

## 5. What it does not solve

Honesty beats marketing:

- it does not fix Linux toolchain problems; it puts them back in the right environment;
- Windows interop (running `cmd.exe` from inside the distro) stays outside
  `enforcement: partial`;
- distros without `systemd` fall back to per-command isolation — usable, but no session
  scope;
- aarch64 has build and qemu verification, but no physical aarch64 WSL measurement.

All boundaries are listed in [LIMITATIONS](https://github.com/Big-Dao/dsh-plugin-wsl-env/blob/main/docs/LIMITATIONS.md).

## 6. Try it in three minutes

No repo clone, no Node.js inside the distro:

```powershell
npx -y dsh-plugin-wsl-env
```

A 10-second precheck for WSL 2, `bubblewrap` and `systemd`. Then install
`dsh-plugin-wsl-env` from the DSH **Plugins** page and open any folder inside a distro —
the session switches to the WSL preset automatically. `/wsl-doctor` gives a per-check
verdict with remedies.

If it saves you a few PowerShell errors, a [star](https://github.com/Big-Dao/dsh-plugin-wsl-env?ref=article1-en)
helps others find it. If something breaks, attach a `--bundle doctor.json` environment
report as described in the [pinned thread](https://github.com/Big-Dao/dsh-plugin-wsl-env/discussions/142);
that usually resolves it in one round trip.
