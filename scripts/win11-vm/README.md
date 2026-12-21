# Clean Windows 11 VM first-run harness (A4)

Measures the thing the promotion plan promised: **from a freshly installed Windows 11
with nothing on it, how long until a WSL-backed DSH session answers a command** — with
the plugin installed from npm, not from a developer checkout. The result is one JSON file
plus a Markdown table row; both are meant to be quotable, so every step is timestamped.

## Why a VM and not this machine

The laptop that builds the plugin has Node, WSL distros, credentials and a warm package
cache. "Five minutes on a clean machine" is a claim about the absence of those, so it needs
a machine that never had them.

## Shape

```
New-CleanWin11Vm.ps1      # host, elevated: disks, unattend, VM, start
autounattend.xml          # the answer file the VM boots with
Measure-FirstRun.ps1      # host: wait for the guest, run steps over PowerShell Direct, collect JSON
provision-in-vm.ps1       # guest: WSL, distro, Node, DSH, plugin, doctor (runs itself once)
```

The guest never talks to the network share: results come back over **PowerShell Direct**
(the VMBus), which also means no port has to be opened on the host.

## Preconditions

- Windows 11 Pro/Enterprise host with Hyper-V (this machine: `vmms` running).
- **An elevated shell.** Creating a VM needs administrator; a UAC prompt is enough.
- A Windows 11 ISO. `New-CleanWin11Vm.ps1 -Iso` takes a path; without it, the script
  downloads the Windows 11 Enterprise LTSC evaluation image (~5 GB) once.
- At least 60 GB free and 8 GB RAM to lend the guest.

## What "first run" means here, exactly

`t0` is written by the guest's first logon (the desktop is up, nothing else installed).
The clock stops when the plugin's doctor reports `ready`. Steps are recorded individually,
so a report can say
"install: 41 s, distro: 96 s, plugin: 23 s, first command: 12 s" instead of one opaque
number. Anything the guest downloads is inside the measurement — that is the point of a
clean machine, and it is also why the number is reported with the line speed.

**What it does not measure:** the first *model* command inside a DSH session. That needs a
credential, and a clean machine by definition has none; the time from doctor `ready` to a
an answered command is the maintainer self-test in `docs/superpowers/first-use/record-template.md`
(§4), reported separately and never folded into this number.

## Usage

```powershell
# 1. create and start (downloads the ISO on first use)
powershell -ExecutionPolicy Bypass -File .\New-CleanWin11Vm.ps1 -Iso C:\Users\me\Downloads\Win11.iso

# 2. wait for the guest to finish provisioning and collect the report
powershell -ExecutionPolicy Bypass -File .\Measure-FirstRun.ps1

# 3. throw the VM away (a rerun should start from nothing)
Remove-VM dsh-a4-clean -Force; Remove-Item C:\Hyper-V\dsh-a4\* -Recurse -Force
```

## Known limits, stated up front

- The guest installs DSH from **npm `latest`** (`@deepseek-ai/dsh@latest`). The
  plugin's `engines.dsh` floor is `>=0.3.0-rc.4`; `latest` has satisfied it since
  `0.3.0-rc.3` (2026-12-18), whereas `@alpha` (`0.3.0-alpha.1`) is *below* the floor — a
  run against `@alpha` stops at `incompatible-version`, which is a harness bug, not a
  compatibility fact. The installed `dsh --version` is in the report.
- The guest is LTSC evaluation media: 90-day licence, no Store. That is a feature here
  (fewer background installs), but it means the number reflects an LTSC desktop.
- Times include ISO-independent downloads (Node, distro rootfs, npm packages) at whatever
  speed the guest gets; the report records the achieved rate so two runs can be compared.
