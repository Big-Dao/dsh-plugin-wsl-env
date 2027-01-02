# Limitations

[中文](LIMITATIONS.zh.md)

What the plugin does not do, and why. A limitation that is documented is a design
boundary; one that is not is a bug report waiting to happen. Each entry states the
limit and the remedy; the reasoning lives in [ARCHITECTURE.md](ARCHITECTURE.md) and
the documents it links.

## The filesystem substrate (`wsl-fs`)

One substrate: the resident in-distro agent (ext4 for distro files). The former
Windows-side share backend and its `substrate` configuration key are gone;
WSL-routed operations never use the 9p share.

- **A new file publishes with mode 0600.** Overwrites and edits keep the original
  bits; `chmod` when a new file must be executable.
- **When the agent is out, file operations fail closed** — `FS_IO_ERROR` naming the
  substrate, with the recovery path. One crash rides a single rebuild; a spent
  rebuild enters bounded revival (2/4/8 s) for three attempts; the fourth death
  is permanent until the app restarts. There is no fallback I/O — deliberately.
- **The mutation guard is not atomic compare-and-swap.** Creates use a no-replace
  link; overwrites re-verify the version before the rename. A mismatch returns
  `FS_STALE_VERSION`, but a change between check and rename can still be overwritten.
- **A cancelled write can have an unknown outcome** — inspect the file before
  retrying.
- **Crash durability on publish and delete depends on platform directory fsync.**
  The staged file is synced first, and both the shell agent (`sync -d`) and the
  native agent (`sync_dir` directory `sync_all`) best-effort fsync the
  containing directory after `write`, `move`, and `delete`. A filesystem that
  refuses directory fsync (or a `sync` build without `-d`) degrades silently to
  the peer's own promise.
- **The shell agent's tool floor is GNU.** It needs coreutils, GNU `find`
  (`-printf`), `realpath`, `od`, and GNU `dd` (`iflag`, for the `regular`-hinted
  read's non-blocking open); a minimal BusyBox image (Alpine without
  `findutils`) fails its FSB stat/list with `find: unrecognized: -printf`, and
  a BusyBox `dd` fails the hinted read with `invalid input flag`. The packaged
  native agent, which `auto` prefers, does not need those tools (a confined
  native resident's spawn checklist checks only the physical workspace root
  and does not require `base64`/`sha256sum`, though the one-time cache staging
  script outside bwrap still runs `sh` and `sha256sum`). Besides an explicit
  `agentBackend: shell`, `auto` also needs this GNU tool floor whenever it falls
  back to the shell entry after a native prepare/start failure or a `denyReads`
  / `/mnt` mask over the native cache path.

- **A Linux filename containing a backslash cannot be addressed** — the backslash is
  the UNC separator, so `a\b.ts` round-trips to `a/b.ts`. Rename away from backslash
  names; this is the coordinate system's own limit.
- **A Linux filename that is not valid UTF-8 cannot be addressed** — listings and
  realpath results cross the host as UTF-8 text, so an invalid byte is replaced
  before it can be sent back, and operations on the entry fail `notfound`. The wire
  protocol itself is byte-transparent (base64); the limit lives in the host's
  string layer and the UNC coordinate system, identically for both resident agents.
  Rename the file inside the distro (`mv $'bad\xffname' goodname`) to make it
  reachable.
- **Confined writes run on their own bwrap-confined resident** — kernel-enforced,
  refusing outside the workspace with `FS_SANDBOX_DENIED`. Costs: `bubblewrap`
  required; a policy change pays one agent startup; a write granted to `/tmp`
  or `/dev/shm` lands in the distro's real temp area. Under the default
  `agentBackend: auto`, the confined write resident runs the static-musl native
  binary inside `bwrap` (`native` refuses explicitly when native cannot be
  prepared or is masked by the profile; `shell` forces the script); both entries
  share the exact same `bwrap` mount table.
- **`glob`/`grep` run the distro's rg**; a distro without rg fails the search
  with exit 127, naming the program and the install remedy below — no silent
  fallback, and not an opaque provider error; a missing working directory
  fails explicitly too (rg's error code 2, because `1` means "no matches").
  Commands and the resident agent both inherit `wsl.exe`'s default PATH, so a
  user-local install under `~/.local/bin` is invisible — install it
  system-wide, or somewhere on that PATH. Install: `wsl.exe -d <distro> -u root -- sh -c "apt-get update -qq && apt-get install -y --no-install-recommends bubblewrap git ripgrep inotify-tools"`
  (or the detected family's spelling). `--install` runs it
  only for a missing `bubblewrap`. **Layer B (execution host) exception**:
  `environment-wsl` separately probes `rg` for the daemon and requires version
  14.0.0 or newer; when it is missing or older, it installs the upstream-pinned
  `@vscode/ripgrep` 1.18.0 from the npm registry into
  `~/.cache/dsh-wsl/environment/ripgrep/` by default (SHA-512 SRI plus
  executable SHA-256 verification; `bootstrapRipgrep: false` disables it,
  `ripgrepSource` selects a mirror; an invalid explicit absolute `ripgrepPath`
  fails directly, while a failed automatic bootstrap starts the daemon without
  `--ripgrep`). This does not change Layer A calling the distro `rg` directly.
  See [CONFIGURATION.md](CONFIGURATION.md).
- **`watch()` is coarse invalidation, not per-file notifications**: Layer A uses inotify events
  coalesced to 0.5 s, or a `find -newer` poll loop otherwise (the polling path misses
  an in-place `cp -p` or a `tar -x` that restores older mtimes; a FILE target watches
  an `mtime:size` fingerprint). Layer B placeholder workspaces prefer a multiplexed per-distro
  in-distro Node `fs.watch` event hub observing direct directory entries and parent-watched files
  with burst coalescing and zero steady-state daemon RPCs (no `inotify-tools` required; refuses
  direct or symlink-resolved `denyReads` targets with `FS_READ_DENIED`), falling back to single-RPC
  adaptive-backoff polling (`1s–5s`, error backoff `2s–15s`) when unavailable. 9p watching from
  Windows stays unsupported.
- **With `sessionSandbox: false` (or `auto` per-command fallback), a confined command's `/tmp` and `/dev/shm`
  differ from the write tools' temp areas** — hand files over through the session
  workspace. When the systemd session runtime is active, commands and writes share the distro's real
  temp areas and have no such split.
- **`/dev/shm` must exist inside the distro.** The session runtime and the
  confined write resident bind the real `/dev/shm` so a file-tool write is
  visible to the plain reader; bwrap refuses a missing bind source, so a distro
  without it fails the resident start. Standard WSL installs provide it; a
  minimal import must mount a tmpfs on `/dev/shm`.
- **`/var/tmp` must exist inside the distro; the confined profile mounts it as a temp area.**
  Under `workspace-write`, `/var/tmp` is mounted like `/tmp` (a real bind or a
  private tmpfs), so a `TMPDIR=/var/tmp` the login shell exports is writable
  inside the sandbox and still confined instead of hitting the read-only root's
  `EROFS`. A missing mount point fails the `bwrap` start the same way (standard
  WSL installs provide it). This is a mount-level answer: the profile never
  rewrites the `TMPDIR` variable, so a `-lc` login shell re-sourcing the user's
  profile cannot undo it.
- `editText` reads the whole file into memory before writing it back.
- A distro that dies with a request in flight spends the resident's one rebuild;
  still down, the resident stays out until the app restarts.
- **The native agent is demoted only on evidence, and tried again** — the shared
  reader keeps one resident per `(transport, distro)` and the session runtime one
  per session runtime, and per-policy confined write residents keep one native
  verdict per profile/mount-table instance; each recovers through its own rebuild
  and revival budget rather than being replaced. Commands and reads move to the
  shell entry only when the native entry fails a start and the shell entry then
  starts on the same transport and distro, and native is tried again after five
  minutes. A distro that is down fails both entries alike, which is not held
  against the native one; a failed preparation (copy, digest, execute check) is
  not remembered as a verdict either — the next start prepares again. Under strict
  `agentBackend: native`, a confined write resident refuses the shell fallback
  while its native entry is suspect or demoted until a native start succeeds.

## The GUI workspace-files service

- The GUI file tree and previews use the shipped `workspace-files` row, reading WSL
  paths through the routed root filesystem — deliberately not replaced (a server-only
  takeover would drop the browser `file` provider the Sidebar previews need).
- **Expect extra round trips** (roughly 4-6 per listing/stat/page; measured p95:
  `stat` 2.7 ms, `listDir` 5.1 ms, 1 MiB read 63.5 ms/MiB — 2026-10-19,
  [probe](https://github.com/Big-Dao/dsh-plugin-wsl-env/blob/main/test/probe/gui-preview.sh)).
  The model's own file operations are unaffected.
- `fs-routing` is the seam: disabling it restores the host 9p-backed root filesystem.
  The shipped row's caps can be overridden on the `workspace-files` row.

## `@` completion

- **`@` references for a WSL workspace search inside the distro.** The
  `file-reference-wsl` row replaces the shipped `file-reference-local` service
  (since 0.38.1, 2026-12-16): host workspaces keep upstream's
  `LocalFileReferenceService`, and WSL workspaces search through the plugin's
  routed `ctx.fs` — the resident agent on ext4 — instead of the Windows-side
  9p walk (measured 2026-10-19 on the probe tree: 84.7 ms over 9p vs 1.5 ms
  on ext4, ~56×; `pnpm run probe:file-reference` reproduces it).
- **The provider mirrors upstream's index and ranking semantics rather than
  importing them.** Upstream still exports no `FileReferenceTraversal` seam
  ([#10264](https://github.com/deepseek-ai/deepseek-harness/discussions/10264)),
  so `src/file-reference-wsl.ts` subclasses `LocalFileReferenceService` and
  re-implements the WSL traversal with the same semantics (checked against
  the `0.3.0-rc.1` source: direct directory queries answered live, bare fuzzy
  queries sharing a bounded index, symlinks skipped, a stale index answering
  while its replacement builds behind the caret). An upstream change to those
  internals is not caught by the type gate: `test/file-reference-wsl.test.mjs`
  and the peer canary are the detectors, and the remaining seam is recorded in
  [UPSTREAM-FILE-REFERENCE-SEAM.md](UPSTREAM-FILE-REFERENCE-SEAM.md).
- **The shipped `file-reference-local` row is disabled in `cordis.patch.yml`.**
  Turning the plugin's row off without re-enabling that one leaves the session
  with no `@` completion at all.

## Bundled skills

`preset-wsl` keeps the row set of the app's own standard mode, and its
`skill-filesystem` row carries the upstream `customSkillDirs` unchanged: the
`skills` directory the agent preset package ships inside the app's
installation. That directory is on the host, while this preset's filesystem is
the distro's:

- **Bundled skills are read through the distro's `/mnt/<drive>/…`**: `wsl-fs`
  maps a host drive path to the distro's mount point and the resident agent
  reads it (measured 2026-11-24: an unpacked host directory resolves and
  lists). A distro that mounts its drives elsewhere (`automount.root` in
  `/etc/wsl.conf`) cannot read them.
- **Desktop `app.asar` bundled skills are served by read-only host delegation**: the app's
  `node_modules` live inside the `app.asar` archive, and `/mnt/c/…/app.asar/…` is
  not a directory inside the distro. `wsl-fs` delegates read-only operations targeting
  host `*.asar` paths (`resolve`, `lstat`, `stat`, `readText`, `streamText`,
  `readBytes`, `readByteRange`, `listDir`) directly to the host `LocalFileSystem`
  (which Electron reads natively), keeping bundled skills such as `dsh-doc` available
  while keeping mutations on `.asar` paths fail-closed.
- **User and project skills are discovered through `wsl-fs` too, and the `displayPath` round trip is host-aligned**: upstream joins the Linux `displayPath` that `listDir` returns with the host's `path.join` before resolving `SKILL.md`, which on Windows yields a drive-less `\home\…` form; `wsl-fs`'s `resolve` reads that form back as the Linux path it came from (fixed 2026-12-08; before that the whole skill root was skipped). Known boundary: upstream Chokidar cannot watch `\\wsl.localhost\…\.agents\skills` on the host (`EISDIR`), so the session's skill catalog carries the "discovery incomplete" mark, and project-level skill additions and removals are re-discovered on each lookup rather than watched live. A root that cannot be read is named in the session by `wsl-preflight` (root and code); see CONFIGURATION, "Sandbox and preflight".
- **Layer B user skills also come from the Windows host.** In a Layer B session whose only machine is the WSL execution host, upstream `skill-tool` sets `hostIsOnlyMachine`, and `skill-filesystem` normally reads user roots from the distro home (`/home/<distro-user>/.dsh/skills`, `~/.agents/skills`), which a desktop install does not populate. The `wsl-host-skills` row registers an additional provider that serves the Windows host user roots through the real upstream filesystem provider, relabelling each candidate with the WSL execution-host handle and its `/mnt/<drive>/…` path so the only-machine resource check accepts it. This relies on the same conventional `/mnt/<drive>` automount; standard sessions, switchable-host sessions and non-WSL execution hosts are untouched. Host user skill roots are watched through the upstream provider (chokidar on the Windows directories); a change shows up at the next catalog collection — the next turn's prompt or the next skill lookup — not in an already-open turn. When a host root and a distro root carry the same skill name, the host copy wins: it is relabelled one rank step below the distro's same-source root (399 vs 400, 499 vs 500), and the registry logs a warning for the dropped distro copy. Boundaries: distro roots are not watched (upstream never watches execution-host roots); a host root created after the first collection is picked up through the ancestor watch upstream opens for a missing root; `.dsh/skills` still outranks `.agents/skills` across both sources. A custom environment-wsl handle is recognised through the plugin's host registry, not only the wsl- prefix; the `wsl-<distro>` convention and the confined mark stay as fallbacks when the registry is not mounted. A host user root with no /mnt/<drive> mapping is named in the session by wsl-preflight (no-wsl-mount-mapping) and logged once by the provider. Workspace migration from a UNC path still resolves the default wsl-<distro> handle; a custom handle is not discovered from a UNC path.

## The sandbox

- **The root `ctx.sandbox`'s distro branch covers only commands that can run in
  the distro** — the host-plane rows (the forge panel's Git status, the worktree
  service, the terminal controller's agent launches, `ptc-runtime`) hand the
  session's workspace to `ctx.sandbox.confine`; the plugin wraps it in the
  distro-side `bwrap` profile, and the root `subprocess` row runs it over the
  resident agent (one-shot `wsl.exe --exec` when the agent is out). A git
  executable is normalized to the distro's `git` and an absolute Linux path
  passes through; a program that only the host can run (`powershell.exe`) is
  refused with `SANDBOX_UNAVAILABLE` and that reason. A caller that asks for a
  live stream (`stdio` `"pipe"`/`"inherit"`) takes the one-shot path directly
  and pays ~230 ms of `wsl.exe` startup per command, and a caller that needs a
  separate control channel (`stdio.control: "pipe"`, such as `ptc-runtime`'s
  worker protocol) is refused by name: `wsl.exe` does not forward extra file
  descriptors, so a control pipe would never reach the confined program, and a
  loud refusal beats a silent one. A git snapshot's private
  index/object store lives under the host temp root and is inserted into the
  profile as `--bind`s at spawn time — only the directories the caller declared
  are granted, never the whole temp root — so under `workspace-write` these
  commands can write the distro workspace, `/tmp`, `/var/tmp`, `/dev/shm` and that scratch,
  while `$HOME` toolchain caches still need `writableRoots`; `enforcement` stays
  `partial`. The terminal controller's agent terminals send a host shell and are
  still refused; a terminal the person opens in the GUI does not take this path.
- **The one-shot fallback has only the host deadline** — a killed `wsl.exe` does not
  relay the kill into the distro, so the Linux process tree can outlive the call.
  Prefer `agent: true` and the session runtime for long commands.
- **A command in flight when the resident is lost is not run again** — a command the
  resident never took (dead, backing off, handshake failed) falls back to the one-shot
  `wsl.exe`. When the resident dies while a command is running, the command may
  already have taken effect: it fails as "state is unknown", with the advice to
  inspect the distro first, and is not executed a second time on the one-shot path.
- **Batch reads share one native agent per distro** (16 concurrent calls in
  2.4-4.1 ms; first call pays ~70 ms preparation).
- **aarch64 runs under qemu in CI only** (no Windows-on-ARM machine in reach —
  [COMPATIBILITY.md](COMPATIBILITY.md#scope-decisions)). `auto` still selects the
  packaged binary; `native` refuses on preparation failure; `shell` forces the shell
  agent.
- **The hosted cloud WSL gate runs the full probe suite as the distro's root
  user** — `.github/workflows/cloud-wsl-gate.yml` executes
  `run-all-when-closed.sh` through `-u root` and enables linger for root only. A
  real deployment uses an ordinary distro user: the unprivileged user namespace,
  the user-level systemd manager and its linger are a different path, so passing
  as root does not prove the non-root path. That path has one machine's
  real-run evidence: on 2026-12-18 the ordinary user `andy` ran
  `probe:session-sandbox` 11/11 and `probe:sandbox` 42/42 outside the DSH
  sandbox (record:
  `docs/superpowers/probe-runs/2026-12-18-non-root-probes.md`);
  the hosted gate itself still does not claim to cover it (#88).
- **The session runtime (when `sessionSandbox: true` is set) needs systemd and a lingering user manager** — refused on the
  first command with the remedy otherwise; the shipped `sessionSandbox: auto`
  falls back to per-command `bwrap` confinement when systemd is unavailable and reports the narrower `sessionScope`, while `false` always keeps the per-command shape.
  A hard app crash can leave a stale `dsh-wsl-*.scope`; the
  preflight sweeps stale scopes on the next WSL session (never another live
  session's).
- **A session runtime is released with the session's agent** — when the agent is
  disposed (upstream's `agent/disposed`), both providers drop their references
  for that session, the scope stops, and the background processes inside it are
  reaped. The measured harness lines (≤ `0.2.2-rc.5`, a historical line) do
  not dispose an agent when a session view is closed — agents live until the
  app exits — so every session that ran a command keeps one runtime. A source
  read of the `0.3.0-rc.4` release commit (2026-12-18) confirms the same
  shape: the host session controller exposes no close or dispose method,
  `agent/disposed` fires only when the registering owner unloads, and an
  archive with `stopActivity` stops running work without disposing the agent
  (a read, not a runtime measurement). A fallback sweep underneath ends
  a session whose runtimes have been quiet for ten minutes with no live agent
  behind them (or that never named a session); a live session's runtime has no
  idle limit.
- **The sandbox does not govern WSL interop** — reported as `enforcement: partial`.
  `interopVisibility: masked` / `disabled` narrow `/mnt` but are not a closure;
  even `interopVisibility: "disabled"` only produces the `wsl.conf`
  `[interop] enabled=false` remedy (printed by `doctor`) — the distro-level
  setting must still be applied manually.
  [ARCHITECTURE.md](ARCHITECTURE.md#reported-enforcement).
- **The mount profile does not govern process authority** — a confined command
  can still reach sockets outside the fence: the user systemd manager (the
  documented escape), the system bus, and container daemons; a PE copied into
  the workspace can also start a Windows process through interop. The confined
  rows' `socketIsolation: "session-bus"` binds `/dev/null` over
  `$XDG_RUNTIME_DIR/bus` and `$XDG_RUNTIME_DIR/systemd/private`; `"strict"`
  adds `/run/dbus/system_bus_socket`, the container sockets the distro user
  can reach, and a tmpfs over `/run/WSL` (the interop transport), so a copied
  PE fails at `connect`. The default is `off`; the masks are a narrowing, not
  a closure (same-user `/proc` and other IPC remain; the distro-wide interop
  switch is still `[interop] enabled=false`), and `enforcement` stays
  `partial`. `strict` breaks `systemctl --user`, D-Bus, container clients and
  Windows-program launches inside confined commands. Verified by
  `pnpm run probe:sandbox`.
- **What `denyReads` stops** — the list is off by default and applies only in
  confined modes. For a listed directory or file: a confined command cannot
  read it directly; the model's read, list and search tools refuse a listed
  target, and so do the mutation tools under `workspace-write`. The entries
  have to lie on the distro's own file system: an entry on a case-insensitive
  mount is refused, and the whole list with it (next bullet).
  It does not touch tokens in environment variables, and it does not reach
  interactive/file-tree root surfaces — the GUI file tree, the directory
  picker, a terminal the person opens, and the `fs-routing` row still read a
  listed path (they have no `denyReads` key); MCP servers, non-WSL-host LSP,
  and host-side tools are outside its coverage too (the plugin's Layer B WSL
  `lsp` group — `lsp-fs-wsl` and `lsp-subprocess-wsl` — does enforce
  `wslEnvironmentPolicy.denyReads` from `environment-wsl-config` with
  `FS_READ_DENIED` and bwrap masks). The root `sandbox-wsl` row now supports
  synchronized `denyReads`, `socketIsolation`, and `interopVisibility`
  (automatically aligned when saved via the Policy Card or
  `policy-config`) for confined distro commands dispatched through
  `ctx.sandbox`; note that `ptc-runtime` workers still remain refused in distro
  sessions due to `stdio.control` transport constraints. When editing YAML by
  hand, copy `denyReads` across `wsl-shell`, `wsl-fs`, `subprocess-wsl`,
  `sandbox-wsl` (for root `ctx.sandbox`), and `environment-wsl-config` (for
  Layer B WSL LSP) together: configuring only one row leaves other planes
  unprotected. Doctor reports row synchronization, command-plane
  prerequisites, and refused/skipped distro entries under `sandbox.deny-reads`;
  skipped entries at runtime reach the app log only at debug level. The command plane has no
  explanatory text: the model sees an empty directory or `Permission denied`.
  A per-call `danger-full-access` policy lifts the mutation guard, and an edit
  then returns the listed file's before and after content; the search guard
  ignores the permission mode, so in a `danger-full-access` session a search
  whose target is a listed path is refused all the same. The read tools' list
  check follows the deployment's default mode, not the single call: in a
  deployment whose default is `danger-full-access` (or whose `wsl-fs` row has
  `sandbox: false`), a session that narrows one command to `workspace-write` or
  `read-only` — that command carries the masks — still has read tools that are
  not bound by the list, so the model can read a listed file with a read tool
  and write what it read into a confined command. A list that cannot be
  resolved fails closed (a command reports `SANDBOX_UNAVAILABLE`, the read and
  mutation tools `FS_IO_ERROR`, a search is refused) and never falls back to
  running unmasked; the command plane's text rides the upstream
  `SandboxUnavailableError` template, which talks about bubblewrap, Landlock
  and ACLs first and suggests `danger-full-access`, with the list's own reason
  last — widening only removes the command's confinement, and repairing the
  distro access or clearing `denyReads` is the remedy. Configured or not,
  `enforcement` stays `partial`. Configuration is in
  [CONFIGURATION](CONFIGURATION.md#hidden-paths-denyreads).
- **`denyReads` aliases and ways around it** — the second of these is refused
  at resolution time, the other three get past the list:
  - **Windows interop.** Under the default configuration (`interopVisibility`
    `visible`, `socketIsolation` `off`) a confined command can start a Windows
    program, which reads the distro's files through `\\wsl.localhost\<distro>\…`
    — a path that does not go through bwrap's mount namespace. So a list of
    paths alone does not hold on the command plane. It holds only with
    `interopVisibility: masked` (or interop closed in the distro and
    `disabled` declared) together with `socketIsolation: strict`: with `masked`
    alone, a PE copied into the workspace still runs. The `wsl-shell` row logs a
    warning at start while the pair is missing. The file tools and the search
    are not affected by interop.
  - **Case-insensitive mounts.** When an entry's physical path lies on a
    case-insensitive file system — WSL2's `/mnt/<drive>` (drvfs/9p), and exFAT,
    NTFS or CIFS/SMB too — another letter case is the same file, and none of
    the three planes can stop it. Such an entry is therefore refused instead of
    masked. The resolver checks segment by segment and flips ASCII letters
    only, so a path whose every segment below the mount point has no ASCII
    letter (a directory named `Ä` at a drive root, say) is not caught. An entry
    whose check cannot run is refused alike: the distro has no `stat` or `tr`,
    the file system reports no device and inode number, the physical path
    contains a line break, a carriage return, or leading or trailing spaces or
    tabs, or the case check fails partway.
  - **Hard links and bind mounts.** The check compares paths and does not
    recognize a hard link or a bind-mount alias of the same file from outside
    the list.
  - **`/proc`.** The session runtime builds no PID namespace, so `/proc` lists
    every process. Measured on WSL kernel 6.18.58.1: a process inside the
    sandbox cannot read an outside same-user process's `/proc/<pid>/root`,
    `cwd` or `environ` (the `cmdline` and the `fd` listing are readable), so a
    masked directory cannot be read through someone else's `/proc/<pid>/root`
    either; older WSL kernels are unverified. The per-command profile
    (`--unshare-pid`) does not show the outside processes at all.
- **`denyReads`' two-step check** — the check and the operation are two steps
  on all three planes, read, change and search, and this version does not close
  that window. The guard resolves the target's physical path and compares it
  first; only afterwards is anything read or written. The search guard decides
  before rg starts, and rg follows a symlink given on the command line. A model
  that uses a background command to flip a workspace directory at speed between
  a real directory and a symlink into a listed one can get a read, a change or
  a search to land inside the list some of the time.
  The search guard's costs: with the list on, the search tool can only search
  inside the working directory (a relative spelling without `..`, doubled
  slashes or a `./` segment in the middle, or an absolute spelling equal to the
  working directory or below it; with the working directory reached through a
  symlink, absolute spellings are always refused), and it relies on rg's default
  of not following the symlinks it meets while walking — a symlink named on the
  command line is followed, which is why an explicit target is judged by its
  physical path. The refusal text says "to search elsewhere, use a command — it
  runs in the sandbox"; that holds only in a confined mode AND with the command
  plane's precondition met: a command in a `danger-full-access` session has no
  masks, and under the default configuration a command can still read through a
  Windows program.
- **`bubblewrap` must be installed**, or both providers fail with the install
  command; a session-start preflight surfaces the same text as an advisory warning.
- **`workspace-write` does not grant the package-manager caches under `$HOME`
  by default** — npm's `~/.npm`, pnpm's store and cargo's `~/.cargo/registry`
  live outside the workspace, so installing a dependency that is not already
  cached fails with `EROFS`. Grant them explicitly with `writableRoots` (see
  [CONFIGURATION](CONFIGURATION.md#toolchain-caches-and-extra-writable-roots));
  executable content in a granted directory can be used by a later build, so
  this narrows the sandbox rather than turning it off, and `enforcement` stays
  `partial`. Entries must be existing physical directories; entries already
  covered by the workspace, `/tmp` or `/dev/shm`, or nested inside another
  grant, are not bound.
- **Confined commands and the default Layer B outer daemon do not see `/dev/kvm` or GPU devices** — the profile's bwrap
  `--dev /dev` supplies only the basic device nodes (14 on this machine,
  measured 2026-12-19: `null`, `zero`, `full`, `random`, `urandom`, `tty`,
  `pts`/`ptmx`, `shm` and the standard streams), and neither the hardware-virtualization
  node `/dev/kvm` (for example, Android emulators) nor the distro's GPU nodes —
  `/dev/dxg`, and `/dev/dri` where the distro has one — are among them:
  KVM acceleration, CUDA-style compute and the hardware video codecs that open these nodes find
  no device inside a confined command (`workspace-write`/`read-only`) or in a default Layer B
  `danger-full-access` session while `environment-wsl-config` keeps its outer `bwrap`, and
  work in a terminal the user opened. By default no extra device node is granted to a
  confined process (`writableRoots` takes directories only). The optional
  `allowDevices: ["kvm"]` setting is an off-by-default device passthrough allowlist
  (also toggleable in the **Settings → WSL Environment** Policy Card with a risk warning
  and confirmation bar, synced across `environment-wsl-config`, `wsl-shell`, and `sandbox-wsl`):
  only `"kvm"` (mapped to `/dev/kvm`) is accepted today. Before mounting, the plugin
  verifies inside the distro that the path exists, is not a symlink and is a physical
  character device, then passes it through with `--dev-bind`; a missing or invalid node
  is skipped with a diagnostic log line and never fails the daemon or command. In Layer B
  put `allowDevices: ["kvm"]` on `environment-wsl-config` while keeping its outer `bwrap`
  active (for example the default `sandboxMode: workspace-write`; setting it to
  `danger-full-access` disables the outer layer anyway); the upstream inner `bwrap` still
  applies its hard-coded `--dev /dev` to `workspace-write` / `read-only` sessions, so only
  `danger-full-access` sessions see KVM. Layer A's `wsl-shell` / `sandbox-wsl` may also set
  the key, giving `workspace-write` / `read-only` commands the device. **Risk:** handing a
  device node to a confined process widens the kernel attack surface; enable it only when
  KVM acceleration is actually needed, and `enforcement` stays `partial`. Without it,
  Layer A reaches the nodes only in `danger-full-access` sessions, while Layer B can still
  set `environment-wsl-config` to `sandboxMode: danger-full-access` (see the Layer B
  double-`bwrap` note below), or run the emulator in a terminal you opened yourself.
- **Message localization is partial by design** — the preflight verdicts, `bwrap`
  remedies and distro/workdir errors follow the app's Language setting
  ([CONFIGURATION.md](CONFIGURATION.md#message-language)); the `FS_*` refusal texts
  in `fs-decisions` and the fsio replica stay byte-identical English because the
  tool layer matches on those strings. The standalone `scripts/doctor.mjs`
  follows the Windows locale — Chinese renders Chinese, every other language
  English (`--locale <tag>` / `DSH_WSL_DOCTOR_LOCALE` override): its fixed
  skeleton comes from its own catalogs, and each check's title, detail and
  remedy is rendered after matching the paired patterns in
  `locale/doctor/checks.json` — a text no pattern matches stays English.
  `--json` renders in that language only when a `--locale` override is given;
  otherwise it stays language-independent.
- A workspace directory deleted mid-session fails with a runner error; the plugin
  does not recreate it. A configured `cwd` that does not exist is reported as an
  error naming the directory.

## Shell startup semantics (`wsl-shell`)

Commands run as `<shell> -lc <command>` — login (profile scripts sourced, so version
managers work) and **non-interactive** (no prompt/plugin output in the model's
streams). With `loginShell: false` the login flag is dropped (`<shell> -c <command>`).

`<shell>` is the distro user's login shell (`getent passwd`, then `$SHELL`). When
both probes fail — a cold distro, a flaky first `wsl.exe` call, a musl distro
without `getent` — the command **errors out** instead of silently running under
bash; the failure is not cached, so a retry re-probes. Set `shell:` to an
absolute path to pin one.

- **`~/.zshrc` / `~/.bashrc` are never read.** Move machine-level PATH setup
  (`fnm`, nvm, cargo) into `~/.zprofile` or `~/.zshenv`; keep prompts and completion
  in the rc file.
- **fnm's multishell PATH cannot form inside the sandbox** (`/run` is read-only) —
  use the fallback recipe in
  [Configuration](CONFIGURATION.md#zshfnm-recipe-for-model-run-commands).
- **The shell agent's stdin payload keeps neither NUL bytes nor trailing
  newlines.** The payload is decoded through command substitution; dash/bash
  variables cannot hold a NUL, and trailing newlines are stripped. The native
  agent delivers the bytes verbatim — a feed that relies on NUL separators
  (such as `git check-ignore -z`) needs the native backend, which the default
  `agentBackend: auto` picks whenever it is available.
- **No model-facing `working_directory` tool.** Upstream removed the tool in
   0.2.3-alpha.1 (`ed30d274f1`): only Host operations move a workspace
   (`enter_worktree`/`exit_worktree`, the session workspace choice), and
   `workingDirectory.set()` moves the workspace-write boundary with it. This
   plugin briefly revived the tool as the `wsl-cwd-prompt-tool` row; the
   2026-12-01 adjudication removed it to align with the contract. A bash `cd`
   lasts for its own command only; the `wsl-cwd-prompt` display rewrite stays,
   so a Host move still shows the directory in its POSIX form.

## Agent diagnostics

- **The doctor's `agent.handshake` probes a fresh resident**, not the live one —
  a running resident's own view is folded in where a shared agent exists
  (`doctorReport` merges `WslAgent.status()` via `mergeLiveResidentStatus`,
  0.18.0), but the CLI's handshake check still names its probe source
  (`probed: a fresh resident`); without an app-side call the `lastError`
  stays in the app log. A resident that is dead fails the merged check and the
  report's verdict follows; a resident that recovered keeps the fresh probe's
  verdict, and when the reads are not on the native agent the merged detail
  says why.
- **`dsh-wsl-*.scope` counts are point-in-time**; `--fix` runs the preflight's sweep.
- **Cancellation signals carry a residual delivery window.** After a request
  is cancelled the host waits out the grace period, confirms it is unanswered
  with no newer ACK, then delivers `SIGUSR1` through a second `wsl.exe`. That
  `wsl.exe` itself takes a few hundred milliseconds to start; if the old
  command finishes inside the window and the next one has already started,
  the signal can land on the next command. The sequence guard rules out the
  vast majority of mis-sends, but the delivery latency cannot be removed
  host-side; the KILL frame is the fallback that does not depend on signals.
- **Raw wire cancel exit codes differ between residents (normalized at the host
  execution handle)**: when reading raw `RES` frames after cancelling a running
  command, the shell agent returns `138` (`128+10`, its `wait` interrupted by the
  `SIGUSR1` trap, even for a TERM-ignoring child), while the native agent reports
  the reaped child's signal status `143` (`SIGTERM`) or `137` (`SIGKILL` after the
  3 s grace); captured stdout/stderr prefixes and `truncated` flags agree. Through
  the host's `WslAgent` + `agentExecutionHandle`, both `kill()` and caller
  `AbortSignal` cancellation resolve `result()` identically on both backends
  (`exitCode: null`, `signal: "SIGTERM"`, pre-stop captured output preserved,
  `aborted` distinguishing caller abort). Differential suites:
  `test/agent-parity.test.mjs` (`BACKEND-PARITY.md` §3c/§3d).
- **The doctor's `git.win-safe` probe reports the Windows git trust through interop
  `git.exe`** — the `safe.directory` whitelist that WSL change review needs when
  Windows git is installed (see Terminals below).

## The doctor's verdict and remedy boundary

The doctor's `verdict` answers under the effective configuration (the profile
layers the app loads, overlaid on the shipped preset) — but it is a verdict
about the machine and the configuration, not about a session: the
**policy**- and **data**-class error codes (see
[DIAGNOSTICS.md](DIAGNOSTICS.md#the-map)) are per-call decisions the doctor
cannot predict, and `ready` does not promise them away.

**`/wsl-doctor` without a resolvable distro still sweeps the configuration.**
The command names the distro from the session's working directory; a session on
a Windows folder, or one whose cwd cannot resolve, leaves the target to the
effective configuration, and the shipped `auto` probes every installed distro —
measured at ~4 minutes for eight on the development machine, against seconds
for a scoped run. Pass `--distro <name>` when that is not what you want (the
CLI's `--all` says the same thing explicitly). The handler bounds an unresolved
run at 60 s (a resolved one at 120 s) so it settles with the narrowing hint
instead of leaving the card "executing" for the dispatcher's whole budget.

The sidebar's stored result is a record of the last run, not a live verdict:
its timestamp and source say which run it is, and a probe is never started for
a stopped distro in the background. The doctor reads and reports; it never
rewrites user- or distro-owned files.
`.wslconfig`, `/etc/wsl.conf`, a WSL1 conversion and distro installation are
remedy-only — the remedy text carries the exact command — and the fixable set
is limited to what is safe and reversible (stale scopes, the plugin-owned
agent cache, the optional packages behind `--install` plus a confirmation, and
the Windows git safe.directory whitelist behind the same gate). `--fix-owned`
narrows a repair to the plugin-owned two (stale scopes and the cache); the
sidebar's **修复插件状态** action is exactly that run, while full diagnosis
itself is read-only. It can never install a package or write Windows-owned
configuration, and it never implies that a remedy-only warning is auto-fixable.
Cache cleanup removes only the plugin-owned `~/.local/lib/dsh-wsl/agent` tree
after confirming that every segment below `$HOME` is not a symbolic link. A
linked ancestor refuses the purge and keeps the cache; no link target is ever
traversed. The verdict never upgrades the
sandbox's security statement: `enforcement: partial` is untouched.

The same segment-by-segment guard protects the plugin's own distro cache writes:
the native-agent cache, the environment daemon cache and the managed Node
directory refuse symbolic links before reuse or write. A link at any segment,
including the final cache directory, fails preparation without reading the old
target, creating a directory or writing through the link; only physical
directories proceed.

## Session-start advisories

- **There is no session-UI notice seam in the DSH line this plugin tracks.**
  (Filed upstream as
  [#10263](https://github.com/deepseek-ai/deepseek-harness/discussions/10263);
  last checked online on 2026-11-06 against `0.2.2-rc.1`; a name search of
  the `0.3.0-rc.4` api / sdk / core sources on 2026-12-18 found no notice,
  banner or toast seam — a search by name, not a runtime check.) A blocked `wsl-preflight`
  verdict goes to the host log and the session's runtime context (model-visible
  next assembly) — advisory only, never installing or cancelling. A ready
  verdict is log-only: "the prerequisite is usable" is not a model action. The
  upstream ask: [UPSTREAM-SESSION-NOTICE.md](UPSTREAM-SESSION-NOTICE.md).
- **The runtime-context entry is a repeated snapshot, not a dismissible
  notification.** Removing the `wsl-preflight` row silences the probe entirely.
  A blocked message marks its remedy as operator action to ask the user about;
  ready verdicts are not sent.
- **The access-mode reminder is plugin-owned UI, not a notice seam.** It renders
  in the composer dock when the client's session list carries the `agentPreset`
  projection; the `auto-preset` settings row supplies the target preset and the
  recorded directories, and an unreadable or throwing row falls back to `wsl`
  with no recorded directories — a visible warning, never silence. It never
  infers an environment from the path alone. Without the web client (CLI,
  headless) the same state reaches the operator only through the log, and the
  model through the runtime-context entry.
- **The creation-time preset binding depends on the host's private controller
  shape.** `auto-preset` wraps `sessionController.agents.createSession` so a
  distro workspace's first mount is already the WSL preset; 0.2.1 replaced the
  older `ensureSession(sessionId, cwd, …, presetId)` frame with that request
  object. If a future host changes it again, the wrapper goes inactive: sessions
  still adopt the WSL preset after creation through `agent/created`, but a first
  turn that starts inside that window can run on the host environment (the
  workspace is a `\\wsl.localhost` path there: the host shell and file tools
  cannot serve it — the root `ctx.sandbox` now routes that path to the distro
  `bwrap`, so the windows-acl grant failure is gone, but the environment is
  still the wrong one). The mount warns,
  and the doctor's `session.preset-seam` row reports active/inactive — in the
  in-app surfaces only, because the standalone CLI cannot see host-process state.

## Ports

- **Port polling does not prevent the shared resident agent from idling out** —
  the poller refreshes every `portsRefreshMs` (10 s by default) while a live
  session works in a distro, using `touchIdle: false` scans that do not extend
  the resident's idle timer. Once the resident retires on its idle timeout
  (`retiredIdle`), background ticks pause for that distro (neither respawning
  the resident nor spawning `wsl.exe -l --running`) until the next foreground
  activity or `resolve()` call resumes it, and polling stops altogether once
  the last session using the distro ends. Active rounds still ask WSL which
  distros are running first: a stopped distro is not probed (the probe would
  boot it) and `DSH_WSL_PORTS` reads empty for it.

## The directory picker

- Distro levels list from inside the distro in one round trip (NUL-separated, so
  newline-bearing directory names list exactly — WSL-306); a one-shot `wsl.exe --exec
  find` when the resident is out.

## Terminals

- Terminal routing is per-session by workspace coordinates: a WSL-folder session gets
  the distro shell, a Windows-folder session gets `powershell.exe` in its own
  directory. The shell MENU's default entry stays the configured profile; a
  directory-less launch lands in the distro.
- **Windows git must trust the share** (`safe.directory`), or WSL workspaces'
  changed-files cards silently disappear (the discovery call answers
  `detected dubious ownership`). One-time remedy on Windows:
  `git config --global --add safe.directory "//wsl.localhost/*"`, then restart the
  app. Two alternatives: the doctor's `git.win-safe` probe reports the state, and a
  machine **without** Windows git needs nothing — the provider routes discovery into
  the distro and translates the output into UNC form.
- **A distro without a system git never disguises change review as "no
  changes"**: a snapshot call fails with exit 127, naming git, the agent
  PATH's user-local blind spot (`~/.local/bin` is invisible), and the
  bootstrap remedy; a missing snapshot directory fails in git's own dialect —
  `fatal: cannot change to ...` at exit 128 — instead of returning an empty
  result. The one-shot fallback translates the same relay lines
  (`execvpe(git) failed`, `chdir(...) failed`) the same way.
- **A multi-directory `GIT_*` value is translated, not skipped — and a
  Windows-form list comes out wrong.** The translation applies the single-value
  translator to every `GIT_*` value unchecked, so a list folds onto the first
  drive's mount (`C:\a;D:\b` becomes `/mnt/c/a;D:/b`); only a POSIX-form colon
  list (`/a:/b`) passes through verbatim (no current caller sets a list).
- **A NEW tab's title reads `WSL`** whatever it runs — the controller stamps
  `title: shell.name` from the composition's profile only after `spawnTerminal`
  has returned, after the provider's rewrite has already run, and it never reads
  back the program the launch really started (the spawn spec carries no
  display-name field), so a plugin cannot correct the default
  ([UPSTREAM-TERMINAL-TITLE.md](UPSTREAM-TERMINAL-TITLE.md)). The menu ships
  host candidates (`powershell`, `cmd`): a manually selected shell is titled
  after itself; double-click rename also works.
- **Distro terminals ARE reclaimed when idle** — the handle counts the marked
  processes through the resident agent (exactly one at its prompt = `idle`; a nested
  shell or an `ssh-agent` from startup files reads `busy` by design). Threshold: the
  controller's `unattendedTimeoutMs` (2 h). `terminalIdleReclaim: false` restores
  close-by-hand. Windows-folder host terminals keep the shipped no-reclamation
  behaviour.

## Enabling the plugin on a running profile

- **A live enable of this bundle defers the takeover until the outgoing
  provider releases, instead of failing.** The three root-plane takeovers
  (`subprocess`, `fs`, `directoryPicker`) replace shipped services under the
  same names. When the previous provision is still registered during a live
  recomposition, the plugin's rows stay ACTIVE and register after
  `internal/service` reports the slot released (`src/service-takeover.ts`), so
  cordis's duplicate-service error no longer fails the enable. The shipped
  provider keeps serving until then; `/wsl-doctor`'s `providers.takeover` row
  names it. If a dependent never releases, restarting the app completes the
  takeover (the cold composition is correct). Mechanism and repro:
  [UPSTREAM-SERVICE-SWAP.md](UPSTREAM-SERVICE-SWAP.md).
- **Upgrading through the plugin manager no longer rolls back; the takeover may
  wait for a restart.** With HMR, `updateBundle` calls `removeBundle` before
  installing the target. The moment the old layer is removed, this patch's
  takeover entries (`- id: subprocess` / `disabled: true`, …) disappear with
  it and the shipped rows re-activate; when the incoming layer arrives, this
  plugin's rows find the slots occupied and wait for the release, so the
  manager sees a success and keeps the target version. If a shipped provider is
  never released (a dependent outlives the recomposition), the takeover
  completes at the next restart, and `providers.takeover` names the shipped
  provider meanwhile. The host-side remove→install window remains an upstream
  issue ([deepseek-harness#12510](https://github.com/deepseek-ai/deepseek-harness/discussions/12510))
  that can still fail other bundles; this plugin no longer triggers a rollback.
  [#39](https://github.com/Big-Dao/dsh-plugin-wsl-env/issues/39) records the
  actual `0.24.0 → 0.26.2` behavior.
- **The panel's one-click upgrade needs a host plugin-manager with
  `updateBundle`, and it is never automatic.** A linked checkout or a package
  without a registry source is refused by the host as `not-updatable`; the
  panel still shows the installed version and points at the Plugins page. The
  check itself is read-only (`listVersions`); only the panel's explicit POST
  calls `updateBundle`. The host may answer `restart-required` (no HMR, or a
  host-module change) or roll back a failed target, and the panel reports both.
  If the host process restarts or the connection drops during the update, the
  browser can lose the response even though the install committed — reload the
  page and read the version card before retrying.

## Host "Open in app"

- **Native “Open in app” works for Windows-native workspaces; WSL workspaces
  keep the plugin bridge.** Upstream clears `ELECTRON_RUN_AS_NODE` in the
  editor child (verified on `0.4.0-alpha.1`), so the shipped item starts
  Electron apps normally on a Windows folder. The `wsl-open-in-app` row keeps
  the **Open in VS Code (WSL)** item for WSL UNC workspaces: it scrubs the
  **editor child's** environment with the host `scrubbedParentEnv()` rule —
  keys matching `KEY`/`PASSWORD`/`SECRET`/`TOKEN` (case-insensitive) and the
  `DSH_*` namespace — plus `ELECTRON_RUN_AS_NODE`, and converts a WSL UNC
  workspace to its `vscode-remote` URI so it lands in Remote-WSL. The scrub is
  deliberately child-scoped: deleting the name from the Host process
  environment breaks Node-mode helpers such as the Windows Job runner. For a
  Windows-native directory opened in the WSL preset, `WslFileSystem` and the
  root router restore `/mnt/<drive>/...` host paths to `C:\...`, so preview,
  deliverables and native opening receive the Windows drive path instead of
  `\\wsl.localhost\<distro>\mnt\c\...`; the internal `targetKey` stays UNC.
  Neither half patches `app.asar`; background is in
  [UPSTREAM-OPEN-IN-APP.md](UPSTREAM-OPEN-IN-APP.md).
- **Native Open in app on an execution-host workspace uses its WSL UNC path.**
  While the display adapter shows workspace and file paths as `/home/...`, it
  translates them back to `\\wsl.localhost\<distro>\...` before the official
  `/open-in-app/open` route and the `desktopFiles` `open`/`applications`
  Remote calls. VS Code, Explorer and default file associations therefore open
  the real WSL directory or file instead of an empty placeholder directory;
  local Windows paths and ordinary WSL UNC paths are untouched. The
  remote-workspace resolve route supplies the distro name, so custom
  execution-host handles map too. The `wsl-open-in-app` "Open in VS Code (WSL)"
  item remains specific to WSL UNC sessions and uses a `vscode-remote` URI.
- **Relative Markdown images still do not render in a distro-owned path's WSL
  preview** (paths outside `/mnt/<drive>`): the router's `processPath` answers
  in UNC host spelling for those targets — the shape `session.openWorkspacePath`
  / `workspacePathApplications` verify (issue #37) — and the client's
  `fileMediaUrl` rejects a `\\`-prefixed path. Chat images already had that gap
  (the Session cwd is UNC). The same spelling is why the GUI change feed,
  `stat.absolutePath`, and the preview header's path label carry UNC for them.

## Sidebar terminal font

- **The terminal font is a DSH user setting, not a plugin setting.** Last
  measured on `0.2.2-rc.2` (a historical line) and confirmed in the
  `0.3.0-rc.4` source on 2026-12-18 (`ui-theme` still declares
  `terminalFontFamily`; the sidebar terminal renders `theme.fontFamilies.terminal`):
  the sidebar terminal renders `ui-theme.terminalFontFamily` (an
  empty value falls back to the built-in `ui-monospace`/Consolas stack), and
  that field lives in the profile's `cordis.patch.yml`. Set it once in
  **Settings → General → Fonts → terminal font** rather than hand-editing the
  profile; a hand-added row is lost when Desktop's fatal recovery renames the
  profile patch to a `.bak-*` sibling. If the choice must survive that recovery,
  mirror the complete `ui-theme` row in `$DSH_HOME/cordis.patch.yml` — the
  home-level layer is not renamed, and a patch replaces the row's whole config,
  so restate every field you keep. The plugin does not own renderer typography
  and never writes this setting.

## Layer B remote workspaces

- The pin is `0.4.1-alpha.2`. Layer B is the default for new WSL workspaces and
  the target of the one-shot Layer A workspace migration; it still requires
  enabling the official `@deepseek-ai/dsh-client-ui-exec-host` bundle, which
  provides the `exec-host` registry and the `exec-host-policy` routing; the
  plugin only contributes the WSL provider and placeholder routes, and no
  longer repeats those official generic
  rows. The official bundle supplies the remote-workspace entry and owns
  workspace creation. Without the official
  bundle, new WSL workspaces stay on Layer A and
  automatic migration does not run; old Layer A sessions and pre-WSL `standard`
  sessions repaired to A on open keep using the WSL-ENV interface (Layer A),
  while a B placeholder target is unavailable without the official bundle. The migration row still mounts to keep status, rollback
  and the request queue working: `officialBundleAvailable: false` is reported,
  the panel shows guidance to enable the official bundle, rollback remains
  available, and retry requests stay queued until the bundle is available. One
  session never mixes both execution planes.
- **The migration is one-shot and does not rewrite existing sessions by itself.**
  It changes only the default environment's directory resources; session logs,
  headers and `agentPreset` stay unchanged, so an old Layer A session keeps its
  Layer A providers. The automatic repair of session modes that need it
  (including pre-WSL `standard` and invalid known A/B modes classified by
  cwd) is done separately by the `session-modes` service when a session is
  opened/resolved (next bullet), not by workspace migration. That old session
  can treat the new placeholder directory as an extra directory on its next
  turn — a known side effect, not a second migration. Only workspaces with at
  least one WSL UNC directory resource enter the migration decision; ordinary
  Windows workspaces are `notApplicable` and are not journaled or counted by
  the doctor/panel. `wsl-<distro>` handles match registered canonical handles
  case-insensitively (exact spelling wins; ambiguous case variants are
  explicitly skipped).
- **Session-mode repair runs automatically when a session is opened/resolved.**
  The repair decides from the session's effective/recorded preset (projection,
  `presetForSession`, header or the default preset), not only whether the
  header is `standard`; the target follows the session cwd, not the workspace
  type. Pre-WSL host sessions move to `wsl` (A) on a WSL UNC cwd outside
  `windowsWorkspaces`, or
  to `wsl-exec-host` (B) on a B placeholder when the official Execution Host
  bundle is available; invalid known A/B modes are corrected by cwd as well
  (for example A on a Windows-local or B-placeholder cwd, B on a WSL UNC or
  approved path). A `windowsWorkspaces` WSL UNC keeps its host/A sessions and
  repairs a B session to the host preset; a `wslWindowsWorkspaces` Windows path
  keeps its host/A sessions and repairs a B session to `wsl` (A). The repair
  appends one `agent-preset/selected` event, never rewrites the header (a
  pre-WSL `standard` session stays `standard`), and preserves the session ID,
  title and history; the conversion audit is written to
  `$DSH_HOME/data/dsh-plugin-wsl-env/session-mode-conversions.json`. A valid
  A/B session (including one mismatched with its workspace type) is only
  marked, not converted. Not rewritten: a running turn, a missing/unavailable
  target, a custom/other preset; `repairLegacySessions: false` disables both
  automatic repair and the explicit repair POST. Unrepaired or failed pre-WSL
  sessions can still hit the host `standard` preset's WSL UNC sandbox error
  (for example `GetNamedSecurityInfoW failed (Win32 1)`); the pending/failed
  state is shown in the UI, with remedies in [DIAGNOSTICS.md](DIAGNOSTICS.md)
  and the full cwd/preset matrix in
  [MIGRATION.md](MIGRATION.md#layer-b-migration).
- **A custom `remoteWorkspaceStore` is outside the mode-classification
  contract.** B-placeholder detection matches the path segment sequence
  `\data\client-ui-exec-host\workspaces\<16-hex>\<name>` anywhere in the path
  (case-insensitive, slash-normalized, any root). A custom store whose placeholder paths do not
  carry that layout can have its B sessions misclassified (for example as
  `invalid` with a host target), and automatic repair is not guaranteed; keep
  the recognized suffix layout when relying on automatic repair.
- **Electron Node ↔ Linux Node V8 compatibility is handled by the default
  configuration.** Without it, rc.4 `dsh-exec-host` `node:v8` frames can fail
  between Windows Electron Host and official Linux Node. The plugin provides
  `environment-wsl-config.daemonRuntime: electron`, enabled by the shipped
  composition; it uses a Linux Electron Node-mode runtime matching the Host
  and verifies the V8 build is identical. Official 44.11.5 checksums are
  pinned; an existing cache is reused. A missing runtime is streamed/downloaded
  by the Host, verified and installed into WSL; the panel and runtime
  preparation records report each phase, and common network/disk/checksum failures carry
  retry advice. This path needs an extra ~220 MB Linux Electron. Real desktop
  validation covers Windows x64 + Ubuntu + linux-x64 only; other distros,
  architectures and Desktop-upgrade scenarios still need validation. The
  latest real run displayed "runtime ready" on an existing cache; the full
  first-download progress/retry path still needs dedicated real-desktop tests.
  Official Linux Electron requires glibc: Alpine (musl) cannot run the Electron
  runtime, so on rc.4 Desktop where `daemonRuntime: electron` is required,
  Alpine still needs a glibc distro. Managed Node bootstrap now supports musl
  x86_64 (`linux-x64-musl`) for non-Electron hosts or `daemonRuntime: node`,
  but that build still needs the distro `libstdc++`/`libgcc_s` runtime on
  Alpine (`apk add libstdc++`).
- **Real Desktop validation on 2026-12-20 covered the core Layer B
  loop**: the Layer B composition registered `wsl-ubuntu`; the
  placeholder/workspace/session was created and bound to the host; `bash pwd/hostname/ls`
  ran through the matching Electron daemon and actually created and executed
  `hello.py`; the right workspace-files tree showed the native `/home/...`
  path, listed entries and previewed the file, and cold sessions have a marker
  path fallback. Automated tests cover client display adapters and preset
  forcing. Later restarted-desktop acceptance additionally verified: the
  `hello.py` preview subtitle reads `/home/andy/Tests/remote-wsl/hello.py`;
  `Ctrl+P` immediately finds a newly created WSL file and previews it, and
  deleting it makes the open preview report absence and removes it from the
  search list; submitting the same directory reuses the single workspace,
  shows preparation phases/readiness, and auto-opens the new Layer B
  session whose header stays `wsl-exec-host` with a correct host-binding log.
  Preview metadata mapping lives only in the client `file` resource provider;
  never override Host `processPath` globally, because that breaks
  Session/Workspace attachment. Peripheral consumers and more distros still
  need acceptance.
- **Some local tools do not become remote automatically**: `pwsh`,
  desktop-control and similar local-Host-only tools are refused for a session
  bound to `wsl-ubuntu`; use bound `bash`, host-bound file tools, or the
  bridged terminal tools. The upstream composer preset picker has no
  workspace-aware options filter, so the mode menu may still show other
  presets; client guards redirect placeholder-workspace creation/selection to
  the Layer B preset (an explicit Layer B pick on a WSL UNC workspace is
  refused). Hiding inapplicable choices requires an upstream picker filter
  seam.
- **Layer B capabilities wired on DSH `0.4.1-alpha.1`**:
  - Background commands and job management (`bash run_in_background` +
    `tool-jobs`) and subagent execution-host inheritance (`subagent` /
    `subagent_fork`) are supported natively by upstream `0.4.1-alpha.1`;
  - Office sidebar previews (`remote:officeKit.render`) and native Office
    frame-forwarding previews (`remote:officePreview.open`) accept optional
    `hostId` plus absolute `path` and read bytes through `workspaceFiles`;
    `client/remote-workspace-display.js` optionally wraps both (including lazy
    mount) to map placeholder coordinates while keeping `hostId`, view
    identity, streamed frames, and `Blob` payloads untouched.
  - `tool-cua` (`@deepseek-ai/dsh-tool-cua`) stays enabled in Layer A
    `preset-wsl` (matching upstream `standard`) and is explicitly disabled in
    Layer B `preset-wsl-exec-host`.
  - `wsl_doctor` declares `host: "independent"` and ships inside
    `preset-wsl-exec-host`;
  - `enter_worktree`, `exit_worktree`, and `ctx.worktrees` are bridged for WSL
    execution hosts by `run-code-guard` to the plugin's WSL worktree bridge:
    Git runs inside the distro through the exec-host daemon, the pool stays
    under the current remote workspace repository's `.agents/worktrees`, and
    `workingDirectory.set` atomically switches both the virtual local
    placeholder subpath `<localRoot>/<pool>/<branch>` and the distro host cwd
    while appending `plugin:worktree/created` / `entered` records (no extra
    directories are created on Windows). Pre-start worktree selection/creation,
    missing-worktree restoration, return-to-project, and archive cleanup all
    follow Layer B WSL workspaces. Creation and restoration use the Session
    sandbox policy's write mode, so read-only Sessions are refused; worktree
    names/`from` are validated, Git hooks/fsmonitor/filters are disabled, and
    non-WSL hosts are refused. Current limits: scoped to the current remote
    workspace repository and its single-level `.agents/worktrees`;
  - `present` and `document_render` are promoted to `host: "independent"` for
    WSL execution hosts by `run-code-guard` and read through routed `ctx.fs`
    (non-WSL `ssh-*` execution hosts remain refused);
  - `document_convert` and `document_recalculate` are promoted to
    `host: "independent"` for WSL execution hosts by `run-code-guard`, which
    wraps `execute`: it validates that the upstream OfficeKit output lies
    inside `officeKit.outputDirectory`, maps it to `/mnt/<drive>/...`, then
    probes through the exec-host daemon that the file is visible, readable and
    byte-size consistent. WSL sessions refuse explicit Windows drive or
    foreign UNC inputs; a masked/unreadable drive (`interopVisibility`) fails
    closed. Document parsing still runs in the
    Windows-host OfficeKit (as with `document_render`, outside WSL bwrap);
  - `lsp` is provided by the Layer B preset's `lsp-wsl` isolation group: upstream
    `dsh-lsp` / `dsh-lsp-stdio` / `dsh-tool-lsp` reuse the protocol and
    lifecycle, the plugin's `lsp-fs-wsl` maps remote workspace placeholders to
    distro POSIX targets and reads source files read-only through the exec-host
    daemon, and `lsp-subprocess-wsl` launches the language server inside the
    distro through `wsl.exe -d <distro> --cd <linux cwd> --exec bwrap ...`
    (read-only root plus private `/tmp`; explicit env forwarded through
    `WSLENV`). Default servers are `clangd` and `typescript-language-server`;
    bare commands resolve on the distro PATH, so install the desired language
    server in the distro. `run-code-guard` allows and promotes `lsp` on WSL
    hosts and keeps denying non-WSL hosts. Through the shared `lsp-confinement`
    cache, `lsp-fs-wsl` and `lsp-subprocess-wsl` mirror `interopVisibility`,
    `networkIsolation: none`, `denyReads`, and `socketIsolation` (including
    `Balanced` / `Strict` postures) into the read-only `bwrap` profile
    (filtering masks under private `/tmp` and failing closed when masks are
    unresolved, expired, or probe-failed), and `lsp-fs-wsl` refuses reads and
    symlinks resolving to denied paths with `FS_READ_DENIED`; LSP workspaces also
    follow both worktree placeholder subpaths and `host.cwd` switches carried by
    `run-code-guard`. Acceptance status: real `/usr/bin/clangd` and
    `typescript-language-server@6.1.0` were exercised on `ubuntu` inside the real
    `bwrap` profile (`denyReads` + `maskInterop` + `maskWindowsDrive` +
    `unshareNet`), completing `initialize`, `publishDiagnostics` / `tsserver`
    hover, and `denyReads`/`/mnt` kernel masking via live `wsl.exe` probes; a live
    desktop GUI LSP session was not run separately on this workstation (hosted
    Cloud Gate covers the desktop suite independently);
  - `tool-terminal` (`terminal_*`) and `user_terminal_*` (all 8 persistent
    terminal tools) are promoted to `host: "independent"` for WSL execution
    hosts by `run-code-guard`; agent terminals route into WSL through
    `wsl.exe` + `bwrap` confinement (unconfined under `danger-full-access`),
    and POSIX `cwd` values passed to `terminal_open` translate to placeholder-
    relative or WSL UNC paths (non-WSL `ssh-*` execution hosts remain refused);
  - Official built-in `timeline_*` tools (`timeline_tree` / `timeline_tasks` /
    `timeline_pull` / `timeline_read` / `timeline_reply`) only read/write
    session-log and in-memory projection state without touching the host
    filesystem; until upstream declares `host: "independent"`, `run-code-guard`
    temporarily promotes them to `host: "independent"` on WSL execution hosts
    and wraps `ToolsService.selectBaseRoot` to cover pre-loaded global
    `timeline_*` and `terminal_*`/`user_terminal_*` registrations (non-WSL
    `ssh-*` stays denied, and the guard steps back automatically once upstream
    declares `host`);
  - The Settings policy card syncs all 8 shared keys plus the outer `sandboxMode` to
    `environment-wsl-config`, and the `execHosts.define()` wrapper restores
    `additionalWritableRoots` (distro toolchain caches and linked-worktree
    shared `.git` dirs) for WSL `workspace-write` runs;
  - **Layer B double-`bwrap` and `danger-full-access`**: the plugin wraps the
    shared distro daemon in `environment-wsl-config`'s outer `bwrap`
    (`sandboxMode: workspace-write`, binding `$HOME` plus registered Layer B
    workspaces outside `$HOME` that verify as physical non-symlink
    directories, recycling an idle daemon when a new external workspace is
    added) by default, and upstream
    `daemon.js` adds an inner `bwrap` per session policy. Even when a session
    selects `danger-full-access` (skipping the inner layer), the default outer
    layer still hides `/dev/kvm` and GPU nodes, blocks `sudo` via
    `NoNewPrivs: 1`, and leaves unbound paths read-only (unregistered paths
    outside `$HOME` require `writableRoots` or disabling the outer layer). If only
    `/dev/kvm` is needed while keeping the outer `bwrap` fence, enable
    `allowDevices: ["kvm"]` in the **Settings → WSL Environment** Policy Card
    or on `environment-wsl-config` instead (visible only
    to `danger-full-access` sessions). Setting
    `environment-wsl-config` to `sandboxMode: danger-full-access` in the
    **Settings → WSL Environment** Policy Card or `cordis.patch.yml` (keep
    `daemonRuntime: electron` when editing manually) removes the outer `bwrap`:
    `workspace-write` / `read-only` sessions still run inside the upstream
    daemon's inner `bwrap`, JS file fence, and injected `writableRoots`, but
    outer-only hardening (`denyReads`, `socketIsolation`,
    `interopVisibility: masked`, `networkIsolation: none`, `readonlySubpaths`)
    no longer applies to Layer B and `doctor` reports `environment.unconfined`;
  - The session-header "Open in VS Code (WSL)" (`vscode-remote://wsl+...`) menu
    item still covers Layer B placeholder workspaces (reading `localPath`).
    Since `0.4.0-alpha.2`, Layer B previews POSIX links natively with an
    explicit `hostId`, so `windows-paths` injects mapped-drive guidance only
    for Layer A and suppresses preview-strip fetching/rendering on remote
    sessions.
- **`run_code` runs inside the distro through `ptc-runtime-wsl`**: the row
  wraps the root `ptcRuntime` and starts the upstream Node PTC worker inside
  the target distro (the distro's own Node, the worker bundle and launcher
  staged content-addressed under `~/.cache/dsh-wsl/ptc`), confined by the
  Session policy's `bwrap` profile on Layer A and Layer B; a Layer B
  `danger-full-access` call still runs inside the daemon's outer profile while
  `environment-wsl-config` keeps its sandbox on, and `$HOME/.cache/dsh-wsl`
  is re-bound read-only whenever a writable grant covers it. Limits: the
  worker needs a usable `bwrap` for confined modes (missing `bwrap` fails
  closed, as every other confined path does); the distro needs Node (the
  managed bootstrap can install it); and the row stays inactive, leaving
  `run_code` refused, when the upstream worker bundle cannot be resolved.
  Confinement is reported `enforcement: "partial"` like every other WSL
  `bwrap` profile — WSL interop to Windows is outside it.
- **Capabilities still bounded upstream and fail-closed**:
  `load_workspace_dependencies` (Windows host payload), and `run_code`
  whenever `ptc-runtime-wsl` is not mounted or its worker bundle cannot be
  resolved. The
  multi-distro/architecture real-desktop matrix remains incomplete.
- **Third-party plugin tools omitting `ToolDefinition.host` are refused by
  upstream with `HOST_UNSUPPORTED` before policy**: `dsh-plugin-wsl-env` does
  not auto-promote third-party tools to `host: "independent"` or globally
  rewrite `workingDirectory.get(session)`. `wsl_doctor` surfaces them in
  `exec-host.tool-surface` (a built-in that omits `host` is refused and listed
  the same way); until a plugin you maintain declares `host` for its tools (and
  reads `workingDirectory.host(session)` if it consumes the workspace path),
  switch the Session to the local host or use `preset-wsl` (Layer A).
- **Remote turn summaries now support real git repositories and a non-git
  fallback.** Git repository snapshots seed tracked entries in a single
  `git update-index -z --index-info` call and keep zero-copy
  `objects/info/alternates` referencing the repository's object store (matching
  upstream `dsh-workspace-changes`, without repacking the entire repo into
  `/tmp` every turn). Uncommitted edits remain in private scratch storage
  across `.git` removal; if a single turn both removes `.git` and edits a
  previously clean committed file, `changeCaptureError` reports it explicitly.
  Non-git folders are captured into a private bare gitdir/index under
  `/tmp/dsh-wsl-snapshot-*`, with no `.git` written into the user project.
  Real-daemon automated tests cover modify/add, before blobs, hunks,
  `.gitignore`, binary classification, FIFO/Unix sockets, symlinks (classified
  as `other` by `findBlob`), and scratch cleanup on record disposal. Non-git
  snapshots enforce default guardrails of 10,000 unignored files and 128 MiB,
  rejecting oversize folders and cleaning up scratch; stale
  `/tmp/dsh-wsl-snapshot-*` directories left by a crash are opportunistically
  swept once per host initialization after 24 hours (at most 64 per pass).
  On the latest real desktop (`60381`), after bound bash created a two-line file
  in the non-git `remote-wsl` project, diagnostics reached `record-appended`,
  the Session emitted `workspace/changes`, the message showed an edited
  `+2 -0` card, and the right-side Turn 5 diff displayed `@@ -1,0 +1,2 @@`
  with `+alpha`/`+beta`; the project had no `.git`. Scratch for an active record
  is retained to serve diff/recovery and should be cleaned when released. The
  rc.4 `WorkspaceChanges` interface exposes only `summary` and `diff` (no
  restore/revert method), both implemented by the replacement. When capture
  fails, `session-modes` snapshots carry `changeCaptureError` and
  `SessionModeBanner` displays it explicitly so capture failure is never
  presented as "no changes".
- **With a persistent systemd user scope, Layer B `bash` commands share the
  distro's PID view with the daemon.** The official rc.4 daemon wraps every
  command in its own `bwrap --unshare-pid`; inside the persistent scope, that
  new PID namespace makes the user manager's local-transport authentication fail
  with `No data available`, breaking `systemctl --user` and `systemd-run --user`.
  When the scope is usable, the plugin puts a `bwrap` wrapper first on the
  daemon's PATH; only a call from the official daemon's own command runner
  loses `--unshare-pid` (every other mount in the profile stays intact), while
  a user's own `bwrap` invocation passes through untouched. Cleanup rides the
  scope cgroup. The per-command fallback without a scope keeps the upstream
  profile. As in Layer A's session runtime, commands can therefore see other
  distro processes with `ps`.
- Full B2–B5 capabilities (background jobs, genuinely remote Host-only tools,
  Office parsing confined inside the distro, real language-server desktop
  acceptance, nested/non-WSL worktrees) remain
  incomplete. The Layer B runtime bootstrap has been measured across 8 real
  x86_64 distros (see [COMPATIBILITY.md](COMPATIBILITY.md)); physical aarch64
  and a full desktop end-to-end matrix for every distro are still unverified.
  Layer A stays shipped until those gaps close; do not treat Layer B as a full
  Layer A replacement yet.

- The "WSL environment" client panel reads the optional `remoteWorkspaces`
  summary from `/api/wsl-env/status`, showing registered WSL hosts, the latest
  Electron runtime phase, file/bound-tool bridge availability and each
  Session's latest `workspaceChanges` stage/error. The data is in-process, runs
  no extra probes, exposes no file contents or credentials, and the region is
  omitted when an older Host does not provide the field. When the Electron
  runtime phase is `"error"`, it also shows the failure detail, a one-click
  **Retry download** button (`POST ?action=runtime-retry`) and a mirror hint;
  the retry `POST` awaits that shared preparation and returns fresh
  `remoteWorkspaces` snapshots (click panel **Refresh** during a download to
  read intermediate MB progress), while the underlying shared preparation keeps
  running on the Host even if the client disconnects. Changing `electronSource`
  to a mirror still requires editing `cordis.patch.yml` and restarting DSH.

- **0.4.1 permission `Auto` mode and WSL preset visibility:** DSH
  `0.4.1-alpha.1` runs `Auto` permission mode on top of
  `danger-full-access + ask`; inside WSL sessions that bypasses `bwrap`
  confinement and `denyReads` path hiding just as `danger-full-access` does
  (and WSL interop to Windows remains outside Linux `bwrap` boundaries). The
  plugin registers its `permission.confirmation.content` notice exclusively on
  `key: "danger-full-access"` because upstream `auto-review` already owns
  `key: "auto"` at priority `0` and `ui-slots` rejects duplicate
  `(key, priority)` entries on keyed slots. Both shipped WSL presets
  (`wsl-exec-host` and `wsl`) carry `availability: hidden` with neutral
  environment names because WSL workspaces select them automatically rather
  than exposing them as top-level task modes; `chat` and `minimal` remain
  untouched non-workspace modes.
