# Compatibility matrix

[中文](COMPATIBILITY.zh.md)

Measured evidence for the support tiers in [`ROADMAP-1.0.md`](https://github.com/Big-Dao/dsh-plugin-wsl-env/blob/main/docs/ROADMAP-1.0.md)
(WSL-202). Every row below was executed on real WSL2 distros on one machine
(x86_64, Windows 11, WSL 2, kernel 6.18) on **2026-10-26**, with the probe
suite in [`test/probe/`](https://github.com/Big-Dao/dsh-plugin-wsl-env/tree/main/test/probe/) run from inside each distro against a
fresh `--depth 1` clone. The aarch64 native agent is additionally executed per
push under qemu in CI — see the `native-package` job in
[`.github/workflows/ci.yml`](https://github.com/Big-Dao/dsh-plugin-wsl-env/blob/main/.github/workflows/ci.yml); VM-only by
decision — see "Scope decisions" below.

## The matrix

| | Ubuntu (host, Tier 1) | Debian 13.5 | Fedora 44 | openSUSE Tumbleweed | Arch | Alpine 3.22 |
|---|---|---|---|---|---|---|
| init | systemd | systemd | systemd | systemd | systemd | busybox/OpenRC |
| libc | glibc | glibc | glibc | glibc | glibc | musl |
| bwrap | 0.12 | 0.12 | 0.12 | 0.13.1 | 0.13.1 | 0.12 |
| node | 24 | 20.19 | 22.23 | 26.12 | 26.12 | 22.23 |
| `sandbox.sh` | 14/14 | 14/14 | 14/14 | 14/14 | 14/14 | 15/15 |
| `agent.sh` | 11/11 | 11/11 | 11/11 | 11/11 | 11/11 | 11/11 |
| `exec.sh` | 5/5 | 5/5 | 5/5 | 5/5 | 5/5 | 5/5 |
| `substrate.sh` | 8/8 | 8/8 | 8/8 | 8/8 | 8/8 | 8/8 |
| `watch.sh` | 7/7 | 7/7 | 7/7 | 7/7 | 7/7 | 5/5 |
| `session-sandbox.sh` | 10p 1s | 10p 1s | 3p 1r 1s | 3p 1r 1s | 3p 1r 1s | 3p 1d 1s |

`p` = passed, `s` = skipped, `r` = race, `d` = declared limitation. Verdicts
per row follow [`ROADMAP-1.0.md`](https://github.com/Big-Dao/dsh-plugin-wsl-env/blob/main/docs/ROADMAP-1.0.md): Ubuntu, Debian, Fedora,
openSUSE and Arch are **supported**; Alpine is **supported** for everything
the non-systemd scope claims, with the narrower `sessionSandbox: auto` scope.

**Debian is verified end to end**: the four harness-level probes
(`run.sh`, `terminal.sh`, `picker.sh`, `fs-routing.sh`) also pass against a
`wslfs-debian` profile (2026-10-26), on top of the distro-internal suite —
the full stack, not just the in-distro half.

`sandbox.sh` has since grown: 6 `denyReads` legs were added on 2026-12-04
(4 mask legs, 1 for the shipped resolver, 1 for the shipped search guard),
and the full suite ran 37/37 on Ubuntu (host) that day; the other counts in
the table are still the 2026-10-26 measurements, not re-run.

**Preflight re-verification, 2026-12-15** (`node scripts/doctor.mjs
--distro <name> --quick --json` from the Windows entry against the six
distros on the maintainer's host, 5–15 s each): Debian 13, Fedora 44,
openSUSE Tumbleweed, Arch and Alpine 3.22 all report `ready`; every one is
WSL 2 with `bwrap` present and a read-only profile running (`/usr/bin/bwrap`
or `/usr/sbin/bwrap`). The session-scope split matches the matrix: the
systemd user manager runs on Debian, Fedora (`degraded` yet usable,
`Linger=yes`) and openSUSE; Alpine and the local Arch instance have no
systemd, so `sessionSandbox: auto` falls back to the per-command bwrap
profile and still reports `ready` — the matrix's Arch column was measured on
a different, systemd-enabled instance, and the two do not disagree. Only
openSUSE ships `rg` and `inotifywait`; elsewhere both are `warn` (search
falls back to shell `grep`, watching to polling), never blockers. The Node
version inside each distro misses the headless daemon's range
(`^24.22.3 || >=26.13.1`); that check is `info`/`warn` and does not concern
the plugin itself. **The probe suites were not re-run**; the pass counts in
the table keep their original dates.

## The found first-run trap: missing workspace root

The Debian harness-level runs surfaced one real finding: **the confined
resident refuses to start when the workspace root does not exist yet**. The
bwrap profile binds the workspace root (`--bind <root> <root>`), bwrap
requires the bind source to exist, and on a freshly imported distro the
probe's workspace (`~/.dsh-fsprobe`) did not. `mkdir -p` of the root turns
all ten failing steps green. Every prior Ubuntu run had the directory left
over from earlier probes, which is why the trap never fired there. Any
workspace whose directory is created lazily by its first write hits the same
wall on a fresh distro. Fixed in aa12b49: the confined factory's prepare
hook now creates the root (`mkdir -p`) before bwrap runs, the handshake
failure carries the resident's stderr when one still occurs, and
`substrate.sh` gained a fresh-root leg that spawns the resident against an
absent workspace root on every run, verified on both Debian (glibc) and
Alpine (musl).

## The two explained differences

- **`session-sandbox.sh`, background-survival leg (Fedora, openSUSE, Arch).**
  The same systemd distros split on this check when driven through `wsl.exe`
  (Debian passes, the other three do not): the probe allows a 0.5 s window and
  the WSL session teardown races it. This is a probe-context artifact, not a
  plugin claim — the plugin's background-process guarantee rides on systemd
  transient scopes, whose legs the probe itself marks "run from a WSL
  terminal". On Alpine the same leg fails **by declaration**: without systemd
  the plugin does not promise background survival, and `sessionSandbox: auto`
  reports the narrower per-command scope instead.

- **`watch.sh` on Alpine (5/5).** Two checks exercised the inotify fast path
  on the other distros and the polling fallback there; both behaviours are
  shipped and both are asserted, so the lower count reflects fewer exercised
  paths on that kernel/libc, not a weaker promise.

## Tier 2 setup notes (the traps, so the next import does not rediscover them)

| Distro | Setup that mattered |
|---|---|
| Debian | First launch can wedge before OOBE completes (`wsl.exe` exec and `--terminate` both hang). `wsl --terminate <distro>` once it is Stopped, then start as root to bypass OOBE. systemd is PID 1 out of the box. |
| Alpine | Import the **minirootfs** tarball (`wsl --import`), not the standard/cloud images. Create a normal user and set `[user] default=…` in `/etc/wsl.conf` — the imported default is root, and a root agent writes 0600 files the probe user cannot read. Install `coreutils util-linux` (busybox `mktemp`/`ps` lack the used options) and `shadow` for `useradd`. |
| Fedora / openSUSE / Arch | systemd PID 1 out of the box. openSUSE: `zypper --non-interactive` (the plain `-y` still prompts); Arch: `pacman -S --needed`; refresh first with `pacman -Syu` when the index is missing or stale (Arch advises against an index-only `-Sy`). |

On a minimal Alpine image the **shell** agent's FSB enumeration needs GNU
`findutils` (BusyBox `find` lacks `-printf`); the packaged native agent does
not, and `auto` prefers it. Install `findutils` only when pinning
`agentBackend: shell` — the doctor decodes the failure and names that package.

Dependencies used everywhere: `bash bubblewrap git nodejs` (node 20–26 all
pass; the plugin's `engines` floor (`>=0.4.0-rc.1`) applies to the harness host, not to probe
nodes). The probe runner per distro, from inside the distro:

```sh
git clone --depth 1 https://github.com/Big-Dao/dsh-plugin-wsl-env.git
cd dsh-plugin-wsl-env
for p in sandbox session-sandbox agent exec substrate watch; do bash test/probe/$p.sh; done
```

The harness-level probes (`run.sh`, `terminal.sh`, `picker.sh`,
`fs-routing.sh`) additionally need the app closed and the throwaway `wslfs`
profile from `run.sh`'s header; on a second distro, copy that profile and set
its `distro:` key.

## Layer B runtime bootstrap measurements (2026-12-27)

On the same Windows x86_64 host, the built plugin exports were called directly against
8 real WSL 2 distributions for read-only probes and live bootstrap runs:

| Distro | libc | systemd | `bwrap` usable | System `rg` | System Node |
|---|---|---|---|---|---|
| ubuntu 26.04 | glibc | yes | yes | 15.1.0 | absent on PATH (login shell only) |
| Debian 13 | glibc | yes | yes | missing | 20.19.2 (outside range) |
| alpine-bt 3.24.3 | musl | no | yes | missing | missing |
| Alpine-Test 3.22.2 | musl | no | yes | missing | 22.23.4 (outside range) |
| FedoraLinux-44 | glibc | yes | yes | missing | 22.23.1 (outside range) |
| openSUSE-Tumbleweed | glibc | yes | yes | 15.2.0 | 26.12.0 (outside range; no `tar`/`gzip`/`unzip`) |
| debian-bt 13 | glibc | yes | yes | 14.1.1 | 22.23.4 (outside range) |
| archlinux | glibc | no | yes | missing | 26.12.1 (outside range) |

- **Discovery and confinement**: `listDistros` returned all 8 distros in WSL order and
  `partitionWslDistros` classified all as user distros (no Docker internal distro);
  `bwrapUsable` was `true` on all 8.
- **Managed ripgrep**: Debian (glibc, systemd, no curl), alpine-bt (musl, no
  systemd, BusyBox) and archlinux (glibc, no systemd) each completed the real
  host-download -> SHA-512 SRI -> upload/extract -> executable SHA-256 and
  `--version` -> atomic publish path, reporting `ripgrep 15.0.0`; a second
  `ensureDistroRipgrep` hit the cache directly. The test caches added on those
  distros were removed afterwards.
- **Managed Node**: Debian's system Node 20.19.2 is outside
  `^24.22.3 || >=26.13.1`; the host-upload fallback installed the pinned Node
  24.22.3 and reported `v24.22.3`. The first Alpine run exposed a defect:
  `managedNodeBuildForArch` selected only glibc targets, so the downloaded
  `linux-x64` binary could not run on musl. It now selects the upstream-pinned
  `linux-x64-musl` from distro libc (arm64 musl fails explicitly), with tests.
  Re-checking the minimal Alpine image showed the musl Node build also needs
  `libstdc++.so.6` / `libgcc_s.so.1` via the `libstdc++` package (`apk add
  libstdc++`); bootstrap failure now prints the loader error and that remedy
  instead of only a generic completeness error. The minimal openSUSE image lacks `tar`; Node and ripgrep extraction now fall
  back to `python3` `tarfile`, smoke-tested with a tar-free PATH for the Node
  upload script. Test caches added on real distros were cleaned up.
- **Limits**: official Linux Electron requires glibc, so Alpine (musl) cannot
  run the Electron runtime and remains unsupported on rc.4 Desktop where
  `daemonRuntime: electron` is required; use a glibc distro there. When `tar`
  is absent on openSUSE, Electron zip extraction can use the existing
  `python3 -m zipfile` path, but the 220 MB Electron image was not downloaded
  for an end-to-end run this round. Ubuntu's system `node` exists only on the
  login-shell PATH, so the daemon still needs the managed runtime bootstrap.

## Layer B support baseline

Layer B is the default for new WSL workspaces and the target of the one-shot
Layer A migration. It still requires the official
`@deepseek-ai/dsh-client-ui-exec-host` bundle on the DSH 0.4.0-rc.1 line
(the plugin contributes the WSL transport, placeholder routes and guards, not
the official generic execution-host rows). Without that bundle, new WSL
workspaces stay on Layer A and no migration runs.
`wsl-workspace-migration.autoMigrate: false` keeps the default Layer B
conversion for new workspaces but stops the automatic batch migration;
`wsl-workspace-migration.defaultMode: a` is the emergency fallback and disables
both that conversion and automatic migration. The matrix above measures the
in-distro and harness-level probes shared by both modes; the Layer B tool
surface gaps are in [LIMITATIONS.md](LIMITATIONS.md).

## Scope decisions

- **Plugin-wide verification boundary: a run in a VM counts as a run
  (decided 2026-11-30).** A run inside a virtual machine — WSL2's own VM, a
  Windows VM, or qemu — is accepted as evidence that a leg ran; physical
  hardware is not required. The aarch64 qemu boundary below is one case of
  this. Accordingly the remaining 1.0 run legs (the Tier 1 GUI-session closed
  loop, clean-machine first-run timing) may be satisfied by a VM run, but each
  still needs an actual VM-run evidence before it is marked done; an unrun leg
  is not claimed as run.

- **aarch64 is verified in VM only; physical hardware is out of scope
  (decided 2026-10-27).** The qemu-user CI leg executes the full 18-check
  suite against the shipped binary on every push, which covers the agent's
  own code paths; what only real hardware can add is exposure to aarch64
  silicon's edge cases, which no Windows-on-ARM device in this project's
  reach provides. The support table marks aarch64 "supported (executed in
  CI)" and stays that way.

- **Windows 10 is not separately verified (decided 2026-10-27).** The plugin's
  entire surface is `wsl.exe`, the distro, and a UNC share; on WSL2 those are
  the same components on Windows 10 as on Windows 11, and the version-specific
  behaviour lives upstream in WSL itself, not in anything this plugin mounts.
  Windows 11 is what the matrix above measures; a Win10 report is welcomed
  through the support channels, but no separate verification is planned.

## Not yet measured

- Non-systemd session scopes driven by a real WSL terminal session (the
  probe's skipped legs).
- ~~Container images~~ — closed 2026-10-27: `test/agent-container.mjs` runs
  the real shell agent inside `debian:stable-slim`, `alpine:3`, `fedora:latest`,
  `opensuse/tumbleweed` and `archlinux` containers in CI (the
  `agent-containers` job, one per image), 7 checks each — handshake with the
  in-place digest, PING, EXEC with exit and both streams, SETENV, and the
  presence of `sha256sum`/`base64` where the families actually differ
  (busybox on Alpine vs coreutils elsewhere). 35/35 on first execution.
