# Moving the sandbox inside the distro: how a Windows coding agent can confine commands that run in WSL

A Windows coding agent that develops inside WSL 2 has an awkward security story. The
commands need to run in the distro — that is where the toolchain is — but the obvious
place to put a sandbox is Windows, and a Windows restricted token cannot reach WSL:
`wsl.exe` returns `Wsl/E_ACCESSDENIED` before your command runs. So the usual choices
are "commands can touch WSL" or "commands have a boundary", not both.

This post is about the third option, and about the parts that stay imperfect.

## The mismatch, in one diagram

| Layer | Where it lives | What it can enforce |
|---|---|---|
| Windows desktop app (UI, model calls) | `C:\...` | its own files, nothing inside WSL |
| WSL 2 distro (shell, files, toolchain) | ext4 | Linux kernel primitives, if something asks for them |
| The boundary | — | must be inside the distro, below the command |

Once you accept that, the design follows: **the sandbox belongs in the distro**, and the
agent's job is to make sure every confined command actually enters it.

## What that looks like

`dsh-plugin-wsl-env` replaces the agent's `ctx.shell` so commands execute as the distro's
login shell, and wraps confined commands in `bubblewrap` inside a `systemd` user scope:

```
bwrap --die-with-parent --new-session \
      --ro-bind / / --dev /dev --proc /proc \
      --bind <workspace> <workspace> \
      --tmpfs /tmp \
      … bash -lc "<command>"
```

Three properties matter more than the flags:

**It fails closed.** If `bwrap` is missing, a confined command is refused with a named
error and a remedy (`scripts/bootstrap.sh <distro> --install`) — it never silently runs
without the boundary. The same holds for the session scope: when `systemd` is absent the
plugin falls back to per-command isolation and says so, instead of pretending the scope
exists.

**It hides credentials by path, not by hope.** `denyReads` masks `~/.ssh`, `~/.aws`,
`.env` and friends from confined commands. Because a confined process can still try to
reach the Windows side through `/mnt`, the honest version of this feature also needs
`interopVisibility: masked` and `socketIsolation: strict`; the plugin reports which of
those is missing instead of claiming a boundary it does not have.

**It reports `enforcement: partial`.** Some gaps are structural, not bugs:

- Windows interop (`cmd.exe`, `powershell.exe` from inside the distro) is outside the
  bubblewrap namespace by design;
- `automount.root` moved away from `/mnt` breaks the drive-mapping assumptions;
- a Linux file can always be replaced between the policy check and its use; the boundary
  is a mount-time decision, not a race-free guarantee.

A tool that does not say this out loud is not more secure, only less legible.

## The part people forget: the file layer

Confining commands is half the job. The other half is the filesystem the agent reads and
writes. A resident agent inside the distro reads ext4 directly (`stat` p95 2.7 ms,
`listDir` 5.1 ms, a Git snapshot call ~1.6 ms instead of ~232 ms over the 9p share), and
its write path applies the same policy the sandbox enforces — so "confined" means the
same thing whether the model runs a command or edits a file.

That consistency is also where the interesting bugs live. Ours came from a path the
tests did not cover: upstream's skill discovery hands a listed entry's Linux `displayPath`
to the host's win32 `path.join` and resolves the result again. On Windows that produced a
drive-less `\home\andy\…` form, our resolver refused it, and every user and project skill
root was silently skipped while the host-read bundled skills kept working. The fix was
small; finding it took a debugger attached to the running harness, because the only
signal was a warning in a process whose stdout nobody reads.

Two lessons we kept:

1. **A replaced service needs a test driven by its real upstream consumer.** Byte-for-byte
   parity of a config row proves the shape, not the behavior.
2. **Make the failure visible where the user is.** The plugin's session-open preflight now
   reads the skill roots through its own filesystem and names the failing root and code in
   the session, instead of leaving a shorter catalog and a silent "incomplete" mark.

## Try it, and read the limits

```powershell
npx -y dsh-plugin-wsl-env        # 10-second precheck: WSL 2, bubblewrap, systemd
```

Then install `dsh-plugin-wsl-env` from the DSH Plugins page and open a folder inside a
distro. `/wsl-doctor` prints a verdict with remedies; the boundaries — including the ones
above — are listed in [LIMITATIONS](https://github.com/Big-Dao/dsh-plugin-wsl-env/blob/main/docs/LIMITATIONS.md).

If the reasoning here is useful, a [star](https://github.com/Big-Dao/dsh-plugin-wsl-env?ref=article2) helps
others find it; if you find a case where the boundary is weaker than this post says, that
is a bug report we want — with `npx -y dsh-plugin-wsl-env --bundle doctor.json` attached.
