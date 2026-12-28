# Changelog — 0.20 to 0.29

Archived entries of [CHANGELOG.md](../../CHANGELOG.md) for the 0.20–0.29
minor lines, moved here unchanged when the main changelog dropped below
the three most recent minor lines. Newest first. `§` references point at
the archived engineering record (`docs/archive/engineering-record.zh.md`,
in git history at `v0.44.0` and earlier); see the note at the top of the
main changelog.

## [0.29.2] - 2026-11-27

Sandbox boundary, protocol fail-closed and lifecycle fixes
(#100-#105).

### Fixed

- **The sandbox boundary gaps are closed (#102).** Socket and interop masks
  now land after every writable bind, so an ancestor grant (a `/run` grant
  over the D-Bus socket) can no longer re-expose a masked socket.
  `workspace-write` mounts a writable `/dev/shm` tmpfs and the write fence
  grants `/dev/shm` beside `/tmp`, making the documented temp-area semantics
  true on every bwrap version. The confined spawn checklist and the
  per-command confine both verify the workspace root is its own physical
  directory (`pwd -P`), refusing a symlinked root that would widen the rw
  bind to its target; the refusal names the physical path to use. SECURITY
  discloses the 60 s socket-facts TTL window and the resident's
  lifetime-fixed mount table.
- **The native agent refuses truncated frames instead of dispatching them
  (#100).** A host that died mid-frame left the EXEC/FS/FSB readers
  dispatching the partial request — a write missing its content line
  published an empty file over the target. The native agent now answers
  ERR/FSERR with reason `protocol` and exits, matching the shell agent's
  fail-closed shape. Both musl binaries are rebuilt with the pinned 1.99.1
  toolchain.
- **The watcher survives a dead inotifywait and coalesces event storms
  (#101).** The loop held the FIFO's write end itself, so a dead
  `inotifywait` never EOFed the read: the heartbeat kept answering its own
  markers and the documented polling fallback was unreachable — a watch
  over a tree past `max_user_watches` went silently dead. The heartbeat now
  checks the source with `kill -0` and hands over to polling. A build's
  burst also earned one change event per buffered event at 2 Hz, firing for
  minutes after the tree went quiet; after the cooldown the loop reads
  through the next heartbeat and answers the whole window with one event.
- **POSIX absolute paths route to the distro on Windows (#103).** The root
  router's resolve/lstat only recognized WSL UNC inputs, so a POSIX
  absolute path (the displayPath coordinate) fell to the host backend and
  resolved against the process drive (`C:\home\...`). `inputIsDistro` now
  reads POSIX absolutes as distro coordinates on a Windows host, while a
  POSIX host keeps them as host paths. The shipped-but-unwired
  @-completion traversal scripts are POSIX-sh safe (no bash-only
  substitution), the containment pattern works at the distro root, and the
  listing is NUL-terminated so filenames containing newlines survive.
- **Resident lifecycle leaks are fixed (#104).** The handshake stderr
  listener stayed attached for the resident's lifetime and accumulated
  every byte unbounded; it now detaches at settle with a 4000-byte tail.
  The shell agent's temp dir carries its pid and the boot sweep asks
  `kill -0` instead of guessing from mtimes, so an idle-but-live sibling is
  never swept. A cancelled FS write orphaned its staging dir inside the
  target directory; the staging path now rides a file the cancel trap and
  EXIT trap both read. `launchEnvironment` aligns with the host
  `scrubbedParentEnv` rule (credential-shaped keys and `DSH_*`), and
  `portsRefreshMs` is floored at 1 s.
- **Low-severity review findings (#105).** Read-only-bind denials on
  delete/move classify as `FS_SANDBOX_DENIED`, matching the write path. The
  host output budget starts at the agent's ACK, the caller-abort listener
  detaches at settle, and lossy UTF-8 captures are reported truthfully. A
  non-integer HELLO version is refused; a queue-full refusal is an
  `AgentUnavailableError` so the executor falls back. The update check
  single-flights its registry read. Only `GIT_*` names ride `WSLENV`.
  `toLinuxPath` normalizes dot segments. All polled distros share one
  refresh timer. A caller's abort no longer kills the shared home/shell
  probe. The plugin-update panel's POST demands a JSON content-type (the
  open-in-app CSRF posture). The doctor joins its PATH overlay with the
  platform delimiter.
- **The doctor's `run()` settles synchronous spawn failures.** Windows
  `uv_spawn` returns `UV_UNKNOWN` synchronously for a file that is not a PE
  executable, and Node throws from `spawn()` instead of emitting a deferred
  `error` event; that escaped `run()`'s never-throws contract and crashed
  the doctor subprocess with no report. `run()` now catches the synchronous
  throw and settles a failed capture, and the POSIX git fake is no longer
  staged on Windows, where the real git answers.

## [0.29.1] - 2026-11-25

Correctness and performance fixes across the resident agent, the session
runtime, isolation and diagnostics (#72-#78, #85, #89-#91).

### Fixed

- **A command runs when the resident agent is out.** The shell executor's
  one-shot `wsl.exe` fallback only answered a synchronous throw from the agent
  factory. The real `WslAgent.exec` is async, so a dead or backing-off resident,
  or one whose handshake failed, failed the command with the bare refusal
  instead of falling back, as the docs promise. Every refusal that arrives
  asynchronously through `result()` now takes the fallback. A command that was
  already in flight when the resident was lost is the deliberate exception:
  it may have run, so it fails as "state is unknown" and is not executed a
  second time (#72).
- **A command run through the resident agent releases its handle when it
  settles.** The agent-backed handle never called the executor's settlement
  hook, so every confined command kept its handle — captured output included
  — in the executor's fact table for the life of the process, and a background
  process started through the resident reported no sandbox facts. The handle
  now settles exactly where upstream's own one does.
- **A session runtime is released when its session ends.** The shell and
  filesystem providers registered the release as a disposer on the preset's
  realm, but upstream keeps that realm for the process and disposes it only
  when the preset is unregistered — so nothing was released per session. The
  providers now listen for the harness's `agent/disposed`, drop their own
  references for that session, and end it in the registry
  (`SessionRuntimes.releaseSession`); a session resumed under the same id
  acquires a fresh runtime instead of reusing a closed agent. A sweep
  underneath ends a session whose runtimes have been quiet for ten minutes
  with no live agent behind them. Note: Harness 0.2.2-rc.5 disposes an agent
  only at teardown, not when a session view is closed, so on that version a
  session's runtime still lives as long as its agent (#73).
- **Stopping a session scope now stops the scope.** The stop named the unit
  without the `.scope` suffix `systemd-run --scope` adds, so `systemctl
  --user stop` resolved a `.service` that was never loaded and exited 5. An
  empty scope died with its agent anyway; a session that left a background
  process behind kept it. The teardown leg of `test/probe/native-session.mjs`
  was passing vacuously on the same two grounds and now leaves a background
  process in the scope and reads the `.scope` unit back.
- **The native agent handles a stdin payload of any size.** It wrote the
  payload from the request's own thread before the output readers started. A
  child that echoes — `cat` with 1.25 MiB or more on stdin — filled its
  stdout pipe, stopped reading, and the feed blocked with the request's
  timeout queued behind it, until the host watchdog killed the transport
  eighteen seconds in. The feed runs on its own thread, after both readers
  (#74).
- **Native agent filesystem fixes (#78).** Each is pinned by a check in
  `agent/native/spike/test.mjs` that fails against the previous binary:
  - Only mutations take `fs_lock`, and the `ACK` reports the dequeue before
    any lock: a `stat` no longer waits behind a slow write or move.
  - A listing skips an entry that vanished between the directory read and its
    own stat instead of failing as `notfound`; the shell agent's `find` is
    tolerated the same way.
  - The in-distro timeout takes the cancel path's TERM-then-KILL grace
    instead of `KILL` after 100 ms, so a command that cleans up on `TERM`
    can.
  - A `move` on one filesystem is a `rename` (with `renameat2(RENAME_NOREPLACE)`
    for the no-replace guard) instead of a whole-file copy under the lock;
    across filesystems it is still copied.
  - A write sweeps the target's staging directories whose creating process is
    gone. Both agents now stage under `.<base>.<pid>.<token>.tmpdir`, so
    either sweep recognises the other's leftovers.
- **Search and git results cut at the agent's capture cap are reported as
  cut.** On the resident path neither handle read the agent's truncation
  flags, so a result past the cap was parsed as complete — later matches and
  changed files silently missing — and the git handle kept the head of an
  over-budget stream where the one-shot handle keeps the tail. Both handles
  now carry the flags, and a cut keeps the tail (#75).
- **A dead resident is no longer replaced, and the native agent is demoted
  only on evidence (#77).** `sharedAgent()` swapped in a fresh agent as soon
  as the shared one was `dead` — including the two-second backoff window —
  which reset the revival budget and, on any death, retired the native entry
  for the rest of the process. The filesystem provider kept the old instance,
  so commands ran on one agent and file operations on another. There is now
  one instance per distro for the life of the process, and every holder
  addresses it. The native entry is demoted only when it fails a start that
  the shell entry then makes on the same distro, for five minutes, and is
  tried again; a distro that is down fails both entries alike and is not
  held against the native one. A failed native preparation (copy, digest,
  execute check) is no longer cached for the process — the next start
  prepares again — and its reason is kept for the doctor to report.
- **`wsl_doctor` sees a dead resident, and stops warning after a recovery
  (#81).** The merge that folds the live resident into a report required a
  pid, and every path into `dead` clears it, so the resident that was down —
  with file operations failing closed behind it — was reported as the fresh
  probe's `ready`. The merge now fires for any resident this process held; a
  dead one fails the check, and the report's blockers, verdict and per-distro
  verdicts follow. An accepted handshake clears the last failure, so a
  resident that recovered is diagnosed by what it is instead of warning on
  the crash it survived until the app restarted.
- **The port poller follows the sessions and leaves a stopped distro alone
  (#80).** A polling timer, once started for a distro, ran until the row was
  disposed: with no session left using the distro it kept scanning every ten
  seconds and kept the shared resident from ever idling out, and after a
  `wsl --terminate` or `--shutdown` its next `wsl.exe -d <distro>` booted the
  distro back. Polling now stops when no live session works in the distro;
  each round asks WSL which distros are running before it probes, so a
  stopped distro is not probed and `DSH_WSL_PORTS` reads empty for it; and a
  scan still in flight is not overlapped by the next tick.
- **The WSL panel keeps a full diagnosis and a repair across a page load, and
  one check at a time (#79).** The page load's background re-check is a quick
  one; it used to replace a stored full diagnosis or repair sixty seconds
  after the user last opened the panel, dropping the repair button and the
  repair's before → after evidence. The panel no longer queues it for such a
  result, and the route answers a stored full or repaired result as it is to
  a background request that asks anyway (a failed full run is still
  re-checkable). The list read now merges into the rows instead of replacing
  the table, so a check in flight keeps its state, and **刷新** is disabled
  while any check is running. The status route joins requests for the same
  distro and mode into one run, so two doctors no longer sweep one distro
  concurrently. The plugin-update route takes its one-at-a-time lock before
  the version check instead of after it: inside a cold or stale check —
  seconds of registry round trip — two clicks each ran their own removal and
  install.
- **Large file operations no longer stall the host, and symlink-heavy
  directories list in one round trip (#76).** Three independent costs, each
  measured on a real distro with the native agent (median; the previous code
  on the same machine in parentheses):
  - The line splitter joined every arriving chunk into one growing string and
    rescanned it, which is quadratic: a 16 MiB read frame in 64 KiB chunks
    held the host's event loop for 2678 ms. It now keeps a list of chunks,
    searches each once and joins a line once: 83 ms.
  - The stat and the first read window of a whole-file read shared one batched
    frame, which put the window's bytes through base64 twice. The two frames
    now go out back to back instead, so the read is a plain frame and the
    pair still costs one round trip: 26.6 ms → 15.0 ms for 1 MiB.
  - A directory's symlinks were followed one at a time, two round trips each.
    They are now collected and sent in one batched frame per 256 links, stat
    and realpath together: a directory of 200 symlinks went from 136.3 ms to
    6.1 ms. A resident without the batch capability keeps the serial road.
  - A byte-capped read asked for the whole allowance in one request, which
    cancelled the windowing — an edit's diff basis, bounded at 10 MiB, was
    one multi-megabyte frame. Every window is now at most one chunk wide.
- **The packaged native binaries were rebuilt** from the hardened source with
  the pinned toolchain (1.99.1). They were linked with the toolchain's
  self-contained musl objects rather than by the CI job's `musl-gcc`/zig
  linkers; both pass the full 35-check suite (aarch64 under qemu-user), the
  native wiring check and the session-runtime probe.
- **`preset-wsl` is regenerated from the rc.2 standard preset, and a parity
  check keeps it there (#82).** The copy still followed `dsh-v0.2.2-rc.1`
  while the peer pins had moved to rc.2, so every WSL session lacked three
  things the app's own standard mode had: the `tool-office` row, the
  `skill-filesystem` row's `customSkillDirs` (the preset package's bundled
  skills), and `tool-subagent-control`'s `interrupt: false`. All three are
  upstream's, verbatim. `pnpm run preset:sync`
  ([scripts/preset-sync.mjs](https://github.com/Big-Dao/dsh-plugin-wsl-env/blob/main/scripts/preset-sync.mjs))
  compares the row with a committed snapshot of the pinned line's
  `standard.patch.yml` — the dependency tree ships none — row by row and in
  order, nested groups included, and `pnpm test` runs the same check
  (`test/preset-sync.test.mjs`). The snapshot's name is tied to the dev pin,
  so raising the pins without refreshing it fails. Two things worth knowing:
  the `customSkillDirs` expression is evaluated with the root Include's
  `baseUrl` — the same for every row of the composition, this bundle's
  included, which a real-Loader check now pins — and on the Desktop package
  the bundled skills stay unreadable from a distro, because the app's
  `node_modules` sit inside `app.asar`; that root is skipped as absent and is
  documented in LIMITATIONS.
- **The doctor's failure paths stop reporting success they cannot see (#83).**
  Four defects in `scripts/doctor.mjs`, each reached when a fix or a probe
  fails:
  - The recheck after the stale-scope sweep and after the agent-cache purge
    took one un-retried read and never looked at whether it succeeded, so a
    read that timed out or flaked counted as "0 stale" / "0 invalid" and the
    fix was recorded as done. Both now go through the flake-aware probe, and
    a recheck that still does not answer makes the `fix.*` row `unknown`;
    `runtime.scopes` is `unknown` too, while `agent.cache` keeps its
    before-the-fix verdict rather than being cleared on no evidence.
  - A failed fix said "see the output above", and the doctor never printed
    output. The tail of it now rides the `fix.*` row (install, sweep, purge,
    git whitelist), and wsl.exe's error class (`Wsl/Service/WSAETIMEDOUT`)
    is quoted instead of the first 80 characters of a localized sentence.
  - `--fix --install` had no `apt-get update` (a fresh Debian or Ubuntu
    answers `E: Unable to locate package`), gave a whole install the 60 s
    deadline every host command shares (a `dpkg` killed mid-configure is
    left half-configured), and used pacman's `-Sy`, the index-only refresh
    Arch advises against. apt now refreshes the index first, the install
    gets ten minutes, and pacman takes `-S --noconfirm --needed`. The printed
    remedy goes through `sh -c "…"`, which keeps the `&&` inside the distro
    in cmd, PowerShell 5.1 and PowerShell 7 alike. `scripts/bootstrap.sh` and
    the sandbox provider's fail-closed message print and run the same
    command, and the docs that quote it follow.
  - The handshake — a blocking check whose `fail` skips both smoke legs —
    ran on one 5 s attempt with no retry, while the warn-level smoke legs
    had 30 s and a second try. It now waits 15 s for the HELLO and retries a
    transport flake once; a deterministic failure is answered at once.
  - Two smaller ones from the same review: one scope's `pids` no longer leak
    into every following line of the stale-scope report, and the `--bundle`
    note and the confirmation prompt go to stderr, so `--json` output is the
    report alone.
- **The test suite's own gaps close (#84).** Three places where a green line
  did not mean the named behaviour was exercised:
  - The fence around `deleteFile`, `moveFile`, `patchText` and `editText` had
    no test — only `writeText` did — although a test named for it existed and
    proved only that the wrappers reached a stub. A table-driven check now
    refuses every mutation route under workspace-write with a target outside
    every writable root and under read-only with a target inside the
    workspace, asserts `FS_SANDBOX_DENIED` and that the substrate was never
    asked, and runs the same table once under an allowing policy as the
    control. Removing one wrapper's fence fails it.
  - Three checks could not see what they were named for. The PID-namespaced
    resident asserted before the delayed cancel signal could fire (it now
    waits, and fails when a prefixed resident is signalled); the watch check
    asserted only "some error" (it now runs the real `armDistroWatcher` over a
    recording `wsl.exe` and reads back the argv: the distro, the Linux path,
    and the stopper's pid); the workspace-prompt check had no WSL workspace in
    its startup catalog (it now covers a WSL-only catalog, a reorder, and a
    later addition).
  - A check that returned early because the host could not run it printed
    PASS. The script-style suites now defer through a shared `skip()`
    (`test/skip.mjs`), print `SKIP` with the reason and count it in the
    summary. On the Windows CI leg that is one agent check, two native-agent
    checks, three watcher checks and seven provider checks that now say so.
    The honest SKIP surfaced one more: the watcher's pipe-close check skipped
    itself on every host with `inotify-tools`, although its file target never
    starts inotify — it runs there now.
- **A large stdin payload no longer pays a fixed ~100 ms (#86).** A frame
  above one Windows pipe buffer (64 KiB) written to the resident's stdin as
  one `write()` cost about 100 ms before the resident had the rest of it.
  Measured on the production path — Node on the Windows host, `wsl.exe`, the
  native agent — a 68 KiB payload answered in 14 ms with the same binary
  started directly inside the distro and in 114 ms through `wsl.exe`, and it
  was the resident's `ACK` that came late: the frame, not the request, was
  slow to arrive. Neither the piece size nor the reader is the cause; a timer
  turn between pieces removes it. Since a timer turn costs about 10 ms on a
  Windows host, frames between 64 KiB and half a mebibyte now go out in
  60 KiB pieces with a turn between them and every other frame stays the
  single write it was: time to result for a 64 / 96 / 128 / 256 KiB payload
  went from 114 / 115 / 117 / 117 ms to 24 / 32 / 35 / 67 ms, with 512 KiB
  and above unchanged (one write is the faster schedule there). Frames queue
  behind a pieced one in order, and a rebuilt resident gets a fresh queue.
  `test/probe/fs-queue.mjs` prints a `stdin write` row per payload size.
- **A check no longer rewrites the tree it checks (#89).** `lint:build` ran
  the real build over `lib/` and restored it from a snapshot, so a check
  killed midway — Ctrl-C, the watchdog — left the artifacts rewritten and any
  new one behind. It now runs the same build script with `--outDir` into a
  scratch directory and byte-compares what was emitted; nothing under `lib/`
  is written (verified by comparing every file's mtime across a run). The
  same review closed a few smaller gaps in the gates:
  - `lint:links` reads every Markdown file at the package root; seven were
    never scanned (CONTRIBUTING, SECURITY, SUPPORT and CODE_OF_CONDUCT in
    both languages). It also reports a pairing exemption whose counterpart
    has appeared since, and its one exemption — the requirements register —
    states the real reason (it is Chinese-only by decision and does ship).
    The stale copy of that exemption is gone from the style gate.
  - `scripts/doctor.mjs` is named in the type gate's `include` instead of
    reaching it only through a test's import.
  - The doc-consistency scope no longer lists CONTRIBUTING.md twice (its
    summary said 32 files for 31), and its peer-version rule reports the day
    the peer floors stop being release candidates, when it would otherwise
    match nothing and pass in silence.
- **Release and patrol scripts (#87 c, d).** The npm dist-tag now comes from
  the script that already owns the tag/version rule:
  `node scripts/check-release-tag.mjs --dist-tag` answers `next` for ANY
  prerelease segment, where the workflow's list of four identifiers let a
  version such as `0.30.0-preview.1` through to `latest`. The tag check also
  refuses a version that is not `MAJOR.MINOR.PATCH` with an optional
  `-prerelease`. The peer-canary's scratch install turns pnpm's release-age
  window off (`--config.minimum-release-age=0`, as the release workflow's
  install does), so a `next` line published inside the 24-hour window is no
  longer refused and reported as a failed install; and it no longer re-runs
  the composition boot test that `pnpm test` already includes. The publish
  step's change is covered by the workflow-text assertions only — it has not
  run on a release runner.
- **The doctor's per-distro probes go out as composed batches, and one stuck
  probe settles inside the runner's budget (#85).** Every fact the doctor read
  in a distro was its own `wsl.exe` — 15 spawns in the quick profile, 29 in a
  full run — and each spawn's startup delay is the one cost concurrency cannot
  remove. The pure reads now ride one composed `sh` script whose emitters each
  print a `KEY=value` line (multiline readings ride base64), and the
  systemd-class commands — `systemctl --user`, `loginctl`, the stale-scope
  report — ride a small second batch with a `timeout` on each, so a wedged
  user manager costs its own slice instead of the run. A quick run pays two
  in-distro spawns and a full run about eight; the fix rechecks (scope sweep,
  cache purge, bwrap install) keep their standalone probes. The new
  `--probe-timeout <ms>` bounds one batch probe's deadline (the shared 60 s
  default stands without it), and both in-app runners pass it with `2T + 2s`
  strictly below their budget (the 2 s is the flake-retry settle), so a stuck
  probe lands as the row's own `unknown` instead of vanishing under the outer
  kill's generic timeout. The two `wsl.exe --list` spawns of the human-only
  surveys no longer run for `--json`. The composed batch was verified against
  a real distro: 19 facts in one spawn.
- **The doctor and sandbox suites run on Windows too (#89 d).** Both skipped
  themselves whole on `win32` because their fake `wsl.exe` was a `#!/bin/sh`
  script, and Windows cannot execute one — so the platform this plugin runs
  on had no unit coverage of the doctor or the sandbox probe at all.
  Windows resolves the real `System32\wsl.exe` before `PATH`, so no PATH
  fake can shadow it; the fakes are Node scripts now, and the code under
  test grew the one seam that makes that work: the doctor takes
  `--wsl <script.mjs>` / `--cmd <script.mjs>` (a path ending in `.mjs` runs
  under the current runtime), and the sandbox core treats a `.mjs` `wslPath`
  the same way. No production path names a `.mjs`; a nonsensical value fails
  closed at spawn. The doctor suite's two checks that would write the
  runner's real git config through an unfaked `git.exe` defer with `skip()`
  on Windows; everything else — the probe batches, the fault injections, the
  spawn counts — runs there now.
- **The probe suite bounds each probe and cleans up after itself (#90).** The
  four no-boot probes (agent, exec, substrate, watch) share
  `test/probe/probe-env.sh` and `test/probe/check.mjs` now: the distro comes
  from `DSH_WSL_ENV_DISTRO`, then `WSL_DISTRO_NAME`, and a host that names
  neither is refused loudly instead of the embedded Node silently probing a
  distro called "ubuntu"; the fnm PATH fallback and the `check()`/`Skip`
  runner live in one copy. Every probe runs under its own deadline
  (`DSH_WSL_ENV_PROBE_TIMEOUT`, default 900 s) and a timeout is its own
  `FAIL <probe> (timeout …)` verdict — a wedged probe no longer holds the
  suite with nothing on the terminal (the output goes to the detached log).
  Probe scratch directories go through EXIT traps on every exit path, not
  just the happy one; watch's cleanup covers every directory its counter
  handed out (the fixed loop covered six of seven and left one behind per
  run), and the doctor's home-writability probe removes its temp dir when
  the batch is killed halfway. The bundle's `--redact` also replaces the
  DISTRO user's home (it rides the identity row and is not the host's home
  on a real Windows machine — the old split left the distro user name in
  the attachable file). RELEASING.md now states what the launcher
  really does: it closes ordinary Harness processes itself, announcing the
  PIDs, and `--wait-only` keeps the manual-close workflow — it never merely
  "waits until it exits".
- **The web client is under the type gate (#89 e, f).** `client.js` — the
  plugin's 1 800-line browser entry, loaded through the harness's web-client
  loader — was only syntax-checked. `tsc --noEmit` now covers it, and the
  file is typed to zero errors with JSDoc: its wire and state shapes reuse
  the built modules' exported types (`DistroStatusView`,
  `PluginVersionView`, …), and the browser surface it touches is declared
  locally — one `ClientPlatform` sample of `globalThis` — rather than by
  adding a DOM lib, which would have let Node-side code use `document` too.
  No runtime behavior changed; the browser e2e suite and the client's 25
  unit checks pin that. The gate changes around it: the style gate now
  requires every `test/*.test.mjs` on disk to be listed in both unit
  scripts, the three byte-identical fake-resident `close()` copies share
  `test/resident-close.mjs`, and the process-tree check polls for the clean
  tree instead of sleeping a fixed 4.5 s.

### Verification

- `pnpm test`, `pnpm run test:coverage`, `pnpm run test:browser` and
  `pnpm run e2e:install` passed (2026-11-25); the e2e leg upgraded the newest
  published stable (0.29.0) to this version and booted it with all three
  takeovers served by this plugin. The closed-app real-machine probe suite was
  not run while preparing this release; the tag's candidate and post-release
  gates produce their own official-package evidence.

## [0.29.0] - 2026-11-23

WSL panel release: diagnosis and repair are separate actions, with clearer
progress feedback and accessible controls.

### Changed

- **Full diagnosis is read-only.** Repairing plugin-owned state now requires a
  separate explicit action, followed by verification; it does not install
  packages or rewrite Windows configuration.
- **The WSL panel is more concise and accessible.** Detailed guidance starts
  collapsed, and checks/repairs state the current action and possible distro
  startup without inventing progress or elapsed-time estimates. Controls work
  with the keyboard, and status/error updates expose screen-reader semantics.
- **Release workflow hardening.** The workflow default permission is now
  `contents: read`; only the publish job holds `contents: write` and
  `id-token: write`. The `upload-artifact` and `download-artifact` actions are
  pinned to commit SHAs like the other actions. No plugin runtime behavior
  changed.

### Verification

- `pnpm test`, `pnpm run test:coverage`, and `pnpm run test:browser` passed.
  The Windows/WSL real-machine probe suite was not run in this Linux
  environment, which has no WSL or Harness installation.

## [0.28.0] - 2026-11-22

Release-evidence release: the official-package smoke gates publication and
post-release verification end to end on a real runner, the local probe suite
closes the app itself, and the hosted gate's evidence became falsifiable. No
plugin runtime behavior changed.

### Added

- **`pnpm run probe:all-closed` closes ordinary Harness processes itself.**
  The local full-suite entry ends any running Harness (a leftover probe
  instance counts) with a process-tree kill, waits for the exits, and then
  runs the suite; a probe instance that survives the close is refused
  fail-closed, and a failed taskkill surfaces instead of silently sharing the
  machine with the suite. The hosted gate drives the same runner in wait-only
  mode, so its evidence stays synchronous with the step that reads it.

### Changed

- **Release workflows now gate publication and post-release verification
  through official-package smoke evidence.** The existing source compatibility
  gate remains authoritative for full Windows/WSL probe coverage. The
  candidate tarball is packed on Linux so the shipped shell scripts keep their
  executable bits; the official installer resolves from the official CDN's
  exact-version path; the smoke verifies the installed `dsh --version` and
  runs a shell command, a workspace file operation, and a sandbox refusal
  through the tarball-installed plugin on a headless official-CLI boot with
  the plugin's shell executor mounted; `workflow_dispatch` dry-runs the
  candidate path without publishing. Validated end to end by dispatch dry run
  44926384431; hosted WSL provisioning is watchdog-protected against runner
  hangs.

### Fixed

- **The hosted Windows gate's probe evidence is falsifiable.** The suite runs
  against a staged ext4 checkout instead of a silent base64 handoff, requires
  positive probe evidence, derives the suite pass count from the summary, and
  asserts the bwrap marker and dbus prerequisite; documentation claims that
  no real FULL PASS run backed were downgraded. The terminal probe pins
  `/bin/bash` and runs against a prewarmed distro, so first-run provisioning
  output can no longer be mistaken for terminal results.
- **`pnpm run sync:windows` verifies the Windows mirror's content and tolerates
  the drvfs metadata.** The script excludes the untracked agent artifacts
  (`.v2c`, `.video_agent`), skips the utime/chmod/chown calls the `/mnt/c`
  mirror rejects, tolerates the additive mirror's extra files, and fails only
  when a source file is missing or differs. A confined shell's read-only
  `/mnt/c` now reports the `danger-full-access`/plain-terminal remedy instead
  of a tar error.

## [0.27.0] - 2026-11-19

Minor release: harden the opt-in sandbox's process-authority surface and add the diagnostics and panel upgrades around it.

### Added

- **The WSL environment panel now shows the plugin's version and upgrades it
  in one click.** A **插件版本** card reports the installed and running
  versions, asks the host's plugin manager (`listVersions`) for the newest
  installable stable release, and labels a newer compatible release with a
  reminder. **一键升级** posts to the new `wsl-plugin-update` route, which calls
  the host's `updateBundle` only after that click; the panel reports
  `applied`, `restart-required`, rollback, pending build scripts, and a
  `not-updatable`/old-host fallback instead of claiming success. The route
  caches its read for `wsl-plugin-update.cacheMs` (ten minutes by default), and
  the periodic check remains read-only.

- **The WSL environment panel clears stored check results.** Each checked row
  offers **清除** and the card offers **清除全部**: both `DELETE`
  `/api/wsl-env/status` (with or without `?distro=<name>`), which drops the
  in-memory and persisted verdict so the next load shows "not checked" again.
  Clearing is host-local — it lists and probes no distro — so it still works
  when `wsl.exe` or the doctor is unavailable; the panel disables it while a
  check is in flight so an answer cannot restore a cleared row.

- **`socketIsolation` masks the sockets a confined process would use to escape
  the mount profile.** The key applies to the command, write and routed rows
  (`wsl-shell`, `wsl-fs`, `fs-routing`). `off` keeps the previous behavior;
  `session-bus` binds `/dev/null` over `$XDG_RUNTIME_DIR/bus` and
  `$XDG_RUNTIME_DIR/systemd/private`, so `systemd-run --user`/`systemctl --user`
  fail inside the profile; `strict` also masks `/run/dbus/system_bus_socket`,
  the container sockets the distro user can reach, and `/run/WSL` — the WSL
  interop transport — so a Windows executable copied into the workspace fails
  at the host bridge. The doctor's
  `sandbox.isolation` row reports the effective stance and the detected
  surfaces; `pnpm run preset --socket-isolation` (or `--strict`, which also
  enables the `/mnt` mask) writes the nested rows, and the top-level
  `fs-routing` row takes the same value by hand. The masks are a narrowing,
  not a closure: same-user `/proc` and other IPC remain, the distro-wide
  interop switch is still `[interop] enabled=false`, `enforcement` stays
  `partial`, and `pnpm run probe:sandbox` proves the default reaches the user
  manager while both stances do not (and strict blocks a copied PE).

- **The doctor names the effective `workspace-write` writable roots, and a
  real-machine probe proves them.** `sandbox.grants` lists the `writableRoots`
  configured on both nested rows, expands `~`, checks the physical-directory
  rule, names a missing, unreadable or symlinked root with its remedy, and
  warns when `wsl-shell` and `wsl-fs` disagree. `pnpm run probe:cache-write`
  drives the per-command bwrap profile and the session runtime with a temporary
  cache root: the granted directory is writable and an ungranted sibling stays
  `EROFS`.

### Changed

- **The panel's check actions are two fixed buttons: 快速检查 and 完整检查.**
  No row relabels its action to **重新检查** after a result, and the full run
  no longer appears as **修复** when it can repair plugin-owned state. Both
  buttons are present before and after a check, and every click runs the doctor
  again; **完整检查** still performs the `--fix-owned` run and shows its
  before → after rows.

## [0.26.4] - 2026-11-18

Patch release: bound a wedged resident agent's request, localize the remaining
UI text, harden the v7 FS frame, and keep the picker's category level in one
language. Documentation and internal refactors ride along.

### Fixed

- **The picker's first category level no longer mixes two languages.** The
  entries were labelled before `preferredDistro`/`homeOf` awaited, while the
  crumbs were labelled after; if the harness's stored locale preference
  arrived during those awaits, one level rendered half in the default OS
  language and half in the chosen one. Build every label after the awaits so
  one response uses one catalog.
- **Protocol hardening for the v7 FS frame (#55).** Four independent gaps:
  an out-of-order FSB record is now refused as `FS_IO_ERROR` instead of being
  attributed to the next op by line position; the FS budget grows with the
  content a `write`/`move` must handle (30 s base, one second per MiB, ten
  minutes maximum) instead of failing a multi-GB move at a fixed 30 s; the
  directory picker and port survey now pass explicit capture caps instead of
  allowing a transport-sized RES line; and the SETENV section of
  `docs/AGENT-PROTOCOL-V7.md` names the real two-field frame.
- **All plugin-authored UI text follows the harness locale (#50).** The status
  route's errors, the open-in-app route's refusals, the directory picker's
  breadcrumbs and branch labels, and the `/wsl-doctor` command's usage,
  errors, description, and hint were hardcoded Chinese while the rest of the
  plugin followed the Language setting. They now render through
  `src/messages.ts`; a new style check rejects raw CJK literals anywhere under
  `src/` except the catalog, so the next such string fails the gate instead of
  reaching an English-locale user.
- **A written request that is never ACKed no longer hangs the agent queue
  (#49).** The execution watchdog was armed only by the dequeue `ACK`, so a
  resident that stayed alive but stopped dequeuing (a wedged `wait`, a blocked
  stdin pipe) left the request pending forever and the serial queue behind it
  blocked. A separate, looser frame-written ceiling (120 s) now turns that
  state into a transport failure: the resident is killed, the request fails as
  unknown-state/`AgentUnavailableError`, and the caller's usual fallback
  applies. An ACK replaces it with the existing execution budget.

### Changed

- **Release and CI hardening (#52).** The release workflow now compares the
  registry's `dist.integrity` with the local `npm pack` product, not just the
  file count and readme name; the stale `0.2.1-rc.2` entries were removed from
  `minimumReleaseAgeExclude` and the restore condition is recorded; and
  `docs/RELEASING.md` records the deliberate decision to run `npm-publish`
  without required reviewers. The nightly `probes` schedule and its
  `probe-heartbeat` were removed after confirming no self-hosted runner is
  registered for the repository: the manual `probes` dispatch now fails loudly
  when the runner has no WSL topology, and real-machine evidence comes from the
  local closed-app suite (`test/probe/run-all-when-closed.sh --include-fs`).
- **The filesystem and shell providers share their runtime bookkeeping and
  config narrowing (#54).** The two classes kept identical maps for distro
  homes, held session runtimes, the session-runtime preflight, and the `auto`
  verdicts; a semantic change had to be made twice. Those four now live in
  `ProviderRuntimeBook` (`provider-common.ts`), and the 30 repeated
  `this.config as unknown as …` casts collapse to one private `wslConfig`
  accessor per row. No behavior change; the provider, session-runtime, and
  boot suites pin the existing semantics.
- **The takeover report identifies providers by a symbol brand, not
  `instanceof` (#53).** `takeover-report` used to import the three provider
  classes to tell this plugin's `subprocess`/`fs`/`directoryPicker` from the
  shipped ones, which pulled the whole filesystem provider graph — including
  `agent-shared`'s module-load script digest — into every diagnostic surface
  that reads the report, including the preset realm. Each provider now carries
  a `Symbol.for` brand on its prototype and the report compares that, so the
  doctor snapshot loads only the marker module. A static import-graph test
  keeps the provider stack out of `lib/takeover-report.js`.

### Documentation

- **Documentation and comment drift swept, with the peer floor now checked
  mechanically (#51).** SUPPORT advertised the old `0.2.2-rc.1` peer floor;
  `lint:docs` now compares the support page's version literals with
  `package.json` and fails on a stale one. API and CONFIGURATION gained the
  `./open-in-app` / `wsl-open-in-app` surface, CONFIGURATION documents the
  host `directory-picker-browse-surface` row and the command-only scope of
  `/mnt` masking, REQUIREMENTS' R20 test count and R29/R30 baselines are
  current, the roadmap and parity notes state their real baselines, and four
  displaced or duplicated source comments were put back on their declarations.

## [0.26.3] - 2026-11-17

Promotes 0.26.3-rc.0 after the HMR gate passed: a 0.26.1 profile with a live
session upgraded through the plugin manager returned `application: applied`
with no rollback, and after a restart the three takeover services were this
plugin's classes. No code changes since the release candidate; its notes
follow.

## [0.26.3-rc.0] - 2026-11-17

First release candidate for 0.26.3: a live enable or HMR upgrade no longer
rolls back on the three same-name takeovers, the in-app doctor names the
provider that is actually serving them, and the directory picker survives a
WSL that cannot answer.

### Added

- **The in-app doctor names the provider actually serving the three takeover
  services.** `providers.takeover` (the `wsl_doctor` tool, `/wsl-doctor`, and
  the sidebar panel) reports which class serves `subprocess`, `fs`, and
  `directoryPicker`; a failed live takeover — the HMR upgrade that renders
  `service "subprocess" has been registered at <LocalSubprocessRuntime>` and
  rolls back (#39) — now shows as a warning with the restart/install remedy
  instead of a silently healthy report. The standalone CLI cannot observe live
  services, so the row exists only on the in-app surfaces. See
  [DIAGNOSTICS.md](../DIAGNOSTICS.md#effective-providers-in-app-only).
- **`test/hot-swap.test.mjs` pins the live same-name swap semantics.** It
  mounts the real `LocalSubprocessRuntime` and the rows the loader actually
  uses against the host's cordis and asserts the states the install path
  depends on: the rejected immediate registration while a live consumer holds
  the provision, the takeover after the release, the idle swap, and the
  deferral of all three takeover rows. A host change that alters the race
  fails this file instead of a user's upgrade. The release gates now also name
  the real-machine HMR update path
  ([MIGRATION.md](../MIGRATION.md#gates-a-release-must-clear)).

### Fixed

- **The directory picker browses Windows directories even when WSL is
  unavailable.** `list()` resolved the preferred distro before the host walk;
  on a machine where `wsl.exe` cannot answer (not installed, broken, or a
  failing probe) a Windows folder could not be listed at all. The preferred
  distro is only the dialog's Home affordance, so its failure now falls back to
  the host home while a cancelled call still cancels; distro levels still
  surface their own error. Caught by the Windows CI leg of
  `test/provider-takeover.test.mjs`, which now pins the fallback.
- **The directory picker's one-shot fallback listed an empty directory.**
  `runCapture` strips NUL bytes because `wsl.exe` writes its own diagnostics as
  UTF-16LE, but the fallback feeds it `find -print0` output, whose NUL
  separators are data: every name collapsed into one and the level came back
  empty whenever the resident agent was unavailable (a stopped distro's first
  browse, or an exhausted rebuild budget). The picker now uses
  `runCaptureRaw`, which keeps the separators while the generic capture keeps
  its UTF-16 recovery. Found and pinned by
  `test/provider-takeover.test.mjs`; `test/wsl.test.mjs` pins both capture
  contracts.
- **A live enable or HMR plugin upgrade no longer fails on the three
  same-name takeovers, so the plugin manager no longer rolls the update back
  (#39).** The `subprocess`, `fs`, and `directoryPicker` rows used to register
  their providers immediately; when the outgoing shipped provider was still
  registered — the HMR `updateBundle` window, or a busy-profile enable — cordis
  threw `service "…" has been registered at <…>`, the row entered FAILED, and
  `updateBundle` deleted the target version and reinstalled the old one. The
  rows now mount through `src/service-takeover.ts`:
  they register immediately when the name is free (the cold path, unchanged)
  and otherwise stay active, watch `internal/service` for the slot, and
  register when the outgoing provision releases. The install/update succeeds;
  the takeover lands when the shipped provider drains, or at the next restart
  when a dependent outlives the recomposition. The in-app doctor's
  `providers.takeover` row names whichever provider still serves a name
  ([LIMITATIONS.md](../LIMITATIONS.md#enabling-the-plugin-on-a-running-profile)).

## [0.26.2] - 2026-11-17

One theme: a broken distro's failures surface as the program's own —
actionable exit codes and remedies instead of opaque provider errors — while
the doctor's quick pass spots the missing tools before the model does.

### Fixed

- **A search in a distro without ripgrep reports rg's failure, not an opaque
  provider error.** The file-search tool reads rg's exit dialect (`1` = no
  matches, `2` = rg failed), but `search-exec.js` treated only
  `AgentUnavailableError` as a cue: the native resident's `SpawnError` — a
  missing `rg` on the PATH the agent inherits from `wsl.exe`, which never
  holds `~/.local/bin` — rejected `done`, and the tool rendered
  "subprocess failed before reporting an outcome (ripgrep provider failure)".
  The handle now synthesizes the documented shape: exit 127 with a message
  naming the program, the distro, the user-local-PATH cause, and the
  `scripts/bootstrap.sh <distro> --install` remedy. A missing working
  directory becomes rg's error code 2 with the relay-shaped `chdir(...)` line
  — never `1`, which the tool reads as "no matches". The one-shot fallback
  translates the relay's `execvpe(rg) failed: No such file or directory` the
  same way, and pins `WSL_UTF8=1` so that line (and every other relay
  diagnostic) arrives readable. A spawn failure deliberately does not retry
  one-shot: `wsl.exe --cd` does not fail on a missing directory — it warns and
  runs the command in `/` — so the retry could turn a wrong directory into a
  successful empty search. Pinned by `test/search-exec.test.mjs`;
  `docs/LIMITATIONS.md` and `docs/ARCHITECTURE.md` record the failure shapes
  and the PATH fact.

- **A git snapshot on a distro without git reports git's failure instead of a
  silently empty change review.** `git-exec.js` had the same only-
  `AgentUnavailableError` cue: the native resident's `SpawnError` (a missing
  system `git` on the agent's inherited PATH) rejected `done`, and the
  one-shot fallback would have been worse — `wsl.exe --cd <missing>` runs git
  in `/`, where "not a git repository" reads as "no changes". The handle now
  settles a missing program as exit 127 with the bootstrap remedy, a missing
  directory as git's own `fatal: cannot change to ...` at exit 128, and
  post-processes the one-shot relay's `execvpe(git) failed` / `chdir(...)
  failed` lines into the same shapes (that path now pins `WSL_UTF8=1`). The
  relay parsers are shared from `wsl.ts` (`execProgramFailure` joins
  `workdirFailure`); pinned by `test/git-exec.test.mjs` and
  `test/shell.test.mjs`, with `docs/LIMITATIONS.md` and
  `docs/ARCHITECTURE.md` recording the contract.

- **A discovery answer's UNC translation no longer depends on the transport.**
  When the host has no Windows git, the snapshot's sentinel `rev-parse`
  discovery call routes into the distro; with the resident out, the one-shot
  fallback returned that call's Linux absolute paths untranslated, so
  `workspace-changes` resolved them in the host's coordinate system instead of
  `\\wsl.localhost\<distro>`. The fallback now passes the delegated stdout
  through `translateDiscoveryOutput` exactly as the agent path does, carrying
  the delegate's per-stream cut flags over. Pinned by
  `test/git-exec.test.mjs`.

- **The directory picker can no longer create a directory in `/` while
  reporting the requested target.** `createDirectory`'s one-shot fallback ran
  a relative `mkdir -- <name>` under `--cd <parent>`; a parent that vanished
  makes `wsl.exe` warn, run in `/`, and exit 0 — where a writable root (a
  root-default image) turns that into a created `/name` reported as the UNC
  target. The argv now names the absolute target on both transports
  (`distroMkdirArgv`), and the picker maps the agent's `CwdError` /
  `SpawnError` to `DirectoryPickerError` instead of leaking an opaque provider
  error. Pinned by `test/listing.test.mjs`; the peer-bound row itself remains
  probe-covered.

### Changed

- **The doctor's quick pass now includes the optional-tool probe.**
  `tools.rg`, `tools.git` and `tools.inotifywait` ran only in a full scan, so
  a distro without ripgrep surfaced at the model's first `grep`/`glob` and not
  in the sidebar's quick check. One combined in-distro probe (a single
  `wsl.exe`, not three) now answers all three in the quick profile too; a
  missing `rg` warns with the install remedy, and a probe that answers nothing
  reports `info` instead of fabricating "missing". Pinned by
  `test/doctor.test.mjs`; `docs/CONFIGURATION.md`, `docs/QUICKSTART.md` and
  `docs/DIAGNOSTICS.md` describe the quick scope, and the READMEs' `glob`/
  `grep` troubleshooting row names the failure (exit 127) alongside the
  slowness.

## [0.26.1] - 2026-11-16

One theme: the peer self-check now answers for the set the running plugin
actually loads, so a stale tree beside the runtime mirror can no longer fail
it; the README/docs pass that leads with the desktop-app path ships too.

### Fixed

- **The `peers.versions` self-check no longer reports a stale `node_modules`
  above the runtime mirror.** A linked plugin's declared peers are resolved by
  the host's profile projection onto the installation's single copies, but the
  doctor is a separate process: its native lookup walked past the mirror into
  whatever `node_modules` sat above it — after a harness upgrade, the previous
  installation's tree — and failed the check against versions the plugin never
  loads. The in-app spawners now hand the versions this process resolved to the
  doctor in `DSH_WSL_DOCTOR_PEERS`; a present map is authoritative even when it
  is partial or empty, so a peer the host could not resolve is unchecked rather
  than backfilled from the plugin's tree. The standalone CLI, which has no
  projection, counts only a copy at the plugin's own peer position and reports
  peers it cannot see as unchecked instead of failed.
  Pinned by `test/doctor.test.mjs` (host-map preference, malformed-map fallback,
  the peer-position walk, and the collector's hand-off).
  `docs/DIAGNOSTICS.md`, `docs/ARCHITECTURE.md` and `docs/PEER-PARITY.md` record
  the two answers and why they differ.

### Documentation

- **The user-facing docs demonstrate only the desktop app's path.** The
  Windows desktop app ships no `dsh` executable, so the install, verify,
  upgrade, uninstall and troubleshooting steps no longer present the
  `dsh ...` forms of the npm CLI distribution as an alternative — the
  Plugins page, the profile's `package.json` and `cordis.patch.yml`, and the
  doctor surfaces are the only demonstrated way. The CLI keeps one home: the
  README's "Do I need this plugin?" decision table, where it is the
  alternative to this plugin, not a way to use it. MIGRATION's local
  verification block, the ROADMAP-1.0 P1.3 gate, the first-use record
  template, the probe profile headers (the `dsh wslfs ...` lines become the
  real `ELECTRON_RUN_AS_NODE` launch documented in the header of
  `test/probe/run.sh`) and the update-check service comment carry the same
  reality; the CHANGELOG's older entries are history and stay as written.

- **The README pair is now a one-page pitch: a one-line definition that
  names DSH's two delivery forms and the one combination the plugin serves,
  a bilingual without/with diagram pair, a three-step install, and short
  sections that link the owning document for every detail.** The diagrams
  carry the core pain and label the two workspace modes — a Windows
  workspace gets CMD/PowerShell, a WSL workspace only reaches POSIX through
  stateless `wsl.exe` wrappers — and the first "Why this plugin" bullet
  states it. The contrast table, the doctor walkthrough, the configure
  table and the architecture/sandbox detail moved out of the README; the
  CLI install commands moved to QUICKSTART §0, the upgrade/uninstall and
  no-host-patch notes to QUICKSTART §2, the "Why Linux, not PowerShell"
  essay into VALUE's six-sources section, and VALUE also gained a
  Remote-SSH comparison for the Windows host (reach, sshd setup, in-distro
  footprint, sandbox). Anchored headings keep their names, the decision
  table stays, and the sandbox section keeps the `partial` wording. The
  diagram SVGs ship in the tarball. `pnpm test`: 119 pass.

## [0.26.0] - 2026-11-12

One theme: adapted to DeepSeek Harness `0.2.2-rc.2` without patching the host —
installation stays plugin-only, and a WSL workspace gains the durable
open-in-app bridge plus a visible host-mode guard.

### Changed

- **Installation is plugin-only: the plugin no longer patches the installed
  desktop app.** The durable open-in-app bridge lives entirely in the
  `wsl-open-in-app` row; the plugin never edits `resources/app.asar`. That
  simplifies upgrades on both sides: replacing the desktop app cannot drop the
  bridge, and updating the plugin needs only a reinstall and restart — no
  archive re-patch, no post-upgrade re-patch checklist, and no local byte
  patching of the host bundle. The shipped "Open in app" item still inherits
  `ELECTRON_RUN_AS_NODE` and remains an upstream fix; the plugin's
  **在 VS Code 中打开（WSL）** item works on an unpatched archive.
  `test/probe/open-in-app-patch.sh` now only reports the bridge and archive
  state instead of prescribing a patch.

- **Chinese versions of the community documentation.** README, QUICKSTART,
  CONFIGURATION, LIMITATIONS, DIAGNOSTICS, COMPATIBILITY, PERFORMANCE,
  MIGRATION, API, ARCHITECTURE, CONTRIBUTING, SECURITY, SUPPORT,
  CODE_OF_CONDUCT and VALUE now ship with Chinese pages alongside English;
  the npm tarball carries both sides of every pair.

- **Adapted to DeepSeek Harness `0.2.2-rc.2`.** The peer floor moves from
  `>=0.2.2-rc.1` to `>=0.2.2-rc.2` and the dev pins follow the rc.2 line; the
  web client declares the conversation, context-menu and session UI packages
  its new surfaces use. The parity audit was re-walked against the rc.2
  tarballs: `dsh-fs-local` is 1035 lines (its permission/IO arms now route
  through `fsErrorFromErrno`), `dsh-bash-local` is byte-identical, and hashes
  plus line references are in `docs/PEER-PARITY.md`.

### Added

- **A durable open-in-app bridge.** The
  `wsl-open-in-app` row registers `POST /api/wsl-env/open-in-app` on the
  authenticated `/api` channel, and the Session header menu gains
  **在 VS Code 中打开（WSL）**: it converts a WSL UNC workspace to its
  `vscode-remote` URI and launches VS Code with `--folder-uri`, landing in
  Remote-WSL instead of the 9p share. The route scrubs `ELECTRON_RUN_AS_NODE`
  from the editor child's environment only; deleting it from the Host process
  environment breaks Node-mode helpers such as the Windows Job runner. The
  shipped "Open in app" item remains broken until upstream scrubs its own child
  environment. The route refuses every non-WSL path.
  `docs/UPSTREAM-OPEN-IN-APP.md` records the remaining upstream fix.
- **A distro workspace opened without the distro environment is now called out.**
  When a workspace inside a WSL distro runs a non-WSL preset — recorded Windows
  access (9p), a session that became interactive before adoption, or a profile
  without the WSL preset — the session shows a persistent warning above the
  composer naming the consequence (PowerShell commands, 9p file access, no Linux
  toolchain) and the fix that applies: a one-click switch while the session is
  blank, and the `windowsWorkspaces` correction once a turn has started. The
  session header keeps a small **WSL工作区正以Windows模式打开** marker after the warning is
  collapsed, the **WSL environment** panel lists the recorded directories, and
  `auto-preset` logs the state and publishes it as a runtime-context entry so the
  model does not assume a Linux toolchain. The reminder is plugin-owned client UI;
  `docs/UPSTREAM-SESSION-NOTICE.md` still records the general upstream gap.

### Fixed

- **The open-in-app route classifies a rejected launcher.** A launcher that
  throws or rejects now answers the same `502` as a failed spawn instead of
  letting an unhandled rejection escape the request handler.

- **The host-mode advisory and adoption fail open.** A settings read that
  throws is treated like an unavailable record: the web reminder falls back to
  the `wsl` target and warns instead of disappearing. `auto-preset` treats a
  throwing volatile `windowsWorkspaces` getter as an empty record, so a config
  read can neither silence the warning nor fail session creation, and a host
  payload without an agent context still logs the advisory.

- **The creation-time preset binding calls the host's current API again.** The
  host replaced `sessionController.agents.ensureSession(sessionId, cwd, …,
  presetId)` with `agents.createSession({ cwd, agentPreset, … })` in 0.2.1; the
  old wrapper had been silently inactive since, so a distro workspace's first
  mount could still be the host preset until the deferred adoption ran. The row
  now fills `agentPreset` in the create request (forwarding `sessionId` and
  `reusable` untouched), retries with the caller's choice when the preset
  registry refuses the target, and reports its state as the doctor's
  `session.preset-seam` check — a warning instead of a log line when a future
  host changes the shape again.

## [0.25.0] - 2026-11-11

One theme: the model reads its prompt facts in the distro's own terms, and
`workspace-write` can grant the toolchain caches the policy had always
advertised.

### Added

- **`writableRoots` on `wsl-shell` and `wsl-fs`.** `workspace-write` still grants
  only the session workspace and the temp areas by default, but a row can now
  name extra distro directories to bind read-write — the package-manager caches
  npm, pnpm and cargo write under `$HOME`, and a linked worktree's shared Git
  directory. Entries accept `~`/`~/...` and absolute Linux paths, must be
  existing physical directories, and are ignored when already writable inside
  the workspace, `/tmp` or `/dev/shm`, or nested inside another grant. The two
  rows should carry the same list. `pnpm run preset --writable-roots
  '~/.npm,~/.cache'` writes it into both nested rows of the printed block.
  CONFIGURATION documents the cache recipes and the security trade-off.

- **Prompt adapters for the Windows-shaped prompt facts.** A WSL session now
  carries a one-sentence `wsl:shell` note (the shell tool is named `bash` but
  runs the distro's login shell with `-lc`), a POSIX-only `sandbox:policy` line
  built from `ctx.sandboxPolicy` (mode, workspace and `additionalWritableRoots`,
  no UNC path, plus the conditional `partial` enforcement note), and no
  `harness:source` value — the host's `app.asar` Windows path is not a readable
  checkout from the distro. The adapters are temporary and each names the
  upstream change that retires it in
  [docs/UPSTREAM-PROMPT-ADAPTERS.md](../UPSTREAM-PROMPT-ADAPTERS.md).

### Changed

- **A ready preflight verdict is log-only.** Only a blocked `wsl-preflight`
  verdict reaches the session's runtime context, and its remedy is marked as
  operator action (ask the user before running anything). "The prerequisite is
  usable" is not a model action; it stays in the host log, which still carries
  the verdict on every session.
- **`ready` no longer promises the next command.** The `wsl_doctor` tool
  description and its ready note say ready covers the checks in that run; the
  older "the first command should succeed" was a step past what the probes
  prove. The doctor and quickstart docs, and both READMEs, state the same.

### Fixed

- **Confined WSL operations now honor the policy's `additionalWritableRoots`.**
  The fence accepted a same-distro UNC extra root while the bwrap profile (and
  the confined-write resident's cache key) dropped it, so an approved write
  failed with `EROFS` or `FS_IO_ERROR`; a Linux-spelled entry was refused by the
  fence even though it is the execution-world spelling. Both sources now resolve
  through `lib/writable-roots.js` into one effective Linux list used by the
  command profile, the confined-write resident and the session runtime, and the
  session-runtime keys include the grants.

## [0.24.0] - 2026-11-10

One theme: the diagnosis becomes something to act on — a sidebar panel
that checks a distro and repairs the plugin-owned state — while the
doctor's catalog is triaged and answers the effective configuration.

### Added

- **A diagnostic status panel with a safe repair action, and a real choice when
  a WSL workspace is added.** The navigation column now carries **WSL
  environment**: the installed distros with an on-demand quick doctor check per
  distro (bwrap, systemd, Linger and the other prerequisites, through the same
  standalone CLI as `/wsl-doctor`). A checked row also offers a full run, labeled
  **修复** when a finding is repairable and **完整检查** otherwise: a `POST` to
  the same authenticated route runs the doctor with `--fix-owned`, sweeps stale
  session scopes and purges a broken agent cache, then re-verifies both and
  answers with the before → after `fix.*` rows. The result names what was
  fixed, what failed re-verification, and what remains manual, so the button
  never promises a fix it cannot apply. Each checked row carries its last check
  time (date and time, with a relative hint), its source (manual or the page-load
  background refresh), and a result structure — per-status totals and
  per-section tallies — so the next action is visible at a glance. The last
  result per distro is persisted under
  `$DSH_HOME/cache/dsh-plugin-wsl-env/status.json` (falling back to `~/.dsh`),
  so a page reload or an app restart still shows it; on load, stored results
  for running distros are re-checked in the background, and a failed
  background run overwrites the stored result exactly as observed. Results are
  never labeled expired. The panel opens no workspace, runs no session, and never installs packages or
  rewrites Windows-owned configuration; a click is the only thing that boots a
  stopped distro. Adding a workspace through the picker now asks once how a
  distro folder is opened — **Remote WSL** (the default) or **Windows access**
  (the folder as a 9p share under the host environment). The choice is
  persisted in the `auto-preset` row's `windowsWorkspaces` volatile field, which
  the auto-preset hook reads so later sessions in that workspace keep the host
  preset; the prompt switches the workspace's blank session before its first
  turn.

- **A checked distro row expands to every check the run executed.** The row
  already showed the failures, the warnings and the per-section tallies; a green
  verdict was still an assertion the user had to trust. **查看检查详情（N 项）**
  now opens the full list, grouped by the doctor's sections (host / sandbox /
  session / conf / net / agent), each row with its status mark, id, evidence and
  (for a non-ok row) its remedy. The catalog rows a quick run never touches are
  counted in one line — "the full run covers N more" — instead of being listed
  as fake results, and the list is part of the persisted view, so a reload keeps
  it. The detail is also carried for `error` rows (empty) and for older stored
  views (defaulted), so a stale cache cannot break the panel.

- **`--fix` repairs the agent cache too, and `--fix-owned` scopes a run to
  plugin-owned state.** A non-executable (or non-runnable) entry under
  `~/.cache/dsh-wsl/agent` is purged and re-inventoried, and a failed handshake
  is re-probed after the purge. `--fix-owned` narrows the fix loop to the stale-scope sweep and the
  cache purge (it implies `--fix`, skips the package install and the Windows
  git whitelist, and refuses `--install`); the sidebar's repair action uses it.

- **Four checks for failure modes the catalog missed.**
  `functional.native` execs the cached native binary and verifies its HELLO
  self-digest against the content-addressed cache directory (`skipped` on a
  fresh machine, `fail` under `agentBackend: native`, `warn` under `auto`);
  `agent.home-writable` creates and executes a temp file under `$HOME` to catch
  a read-only home or a `noexec` mount before the native cache is extracted;
  `host.disk` reads the Windows volume that holds the VHDX (fail < 2 GiB,
  warn < 5 GiB), which `distro.disk` cannot see; `distro.unc` proves Windows can
  read `\\wsl.localhost\<distro>`, the path the GUI file service, picker and
  open-in-app use. `distro.wsl-conf-interop` also probes the WSLInterop binfmt
  handler when interop is **enabled**, so a stale boot that breaks `git.exe` /
  `explorer.exe` is named instead of surfacing as command-not-found.

- **The folder picker starts at a category level, not inside one home directory.**
  It now opens on
  a category level with **Windows 路径** and **WSL 发行版**; the Windows branch
  starts at the drive roots (`C:\`, `D:\`, …) instead of at one account's home
  directory, and the WSL branch lists the installed distros. Every level keeps
  a **工作区** crumb, so either world is one click away. `includeHostHome` now
  gates the Windows branch as a whole.

### Changed

- **The doctor's check catalog was triaged row by row.** The merged rows carry
  their facts together instead of in info-only satellites:
  `host.platform` replaces `host.windows` + `host.wsl` and now fails below the
  WSL 2 build floor (19041); `distro.identity` replaces `distro.shell` +
  `distro.home`; the package family folded into the install remedy (no row) and
  the architecture into `agent.native`; `config.profiles` folded into
  `config.deprecated`. `distro.kernel` is gone. A `substrate: share` profile now
  **fails** the verdict instead of warning: the fs provider throws at
  construction, so the plugin does not boot that profile.

- **The sandbox checks answer the effective configuration.** With
  `sandbox: false` on every row *and* `sessionSandbox: false`, nothing is
  confined, so the doctor no longer blocks on a missing bwrap: `sandbox.bwrap`
  reports a warning that names the UNCONFINED posture, and the usability and
  fence-smoke rows skip with that reason. An explicit opt-out is conspicuous,
  never silent.

- **The agent checks are config-aware too.** `agent.native`, `agent.cache` and
  the new `agent.home-writable` fail only when `agentBackend: native` makes the
  backend mandatory; under `auto` they warn (the shell agent still serves the
  command), and a missing native binary under `shell` is context. A cache entry
  is now probed for **execution**, not just the mode bit: a `noexec` mount and a
  binary that cannot start both count as broken.

- **The Windows entry can run the agent chain.** The doctor translates the
  package root through the distro's automount root (`C:\...` ->
  `/mnt/c/...`, or the configured root), so `agent.handshake`, `functional.exec`
  and `functional.fs` run on the real Windows surface instead of being skipped
  as "the script path is a Windows path"; automount-disabled distros report the
  honest skip. The digest check still reads the script through the host path.

- **The quick profile no longer probes the optional tools** (`rg`, `git`,
  `inotifywait`): they are feature-degradation warnings, not first-command
  prerequisites, and each is a process spawn per distro.

- **The WSL preset reads as a variant of 标准模式 and sits beside it.** The mode
  picker listed `WSL 模式` as a fifth peer; it is now `标准模式（WSL）` with
  `order: 1`, so it appears directly under 标准模式 (equal orders sort by id, and
  `standard` precedes `wsl`). The composition is unchanged.

### Removed

- **The doctor's registry update check is gone.** `update.latest` and its two
  registry GETs were not a diagnosis: the plugin's delegated update service and
  the app's Versions page already answer the question, and the doctor's promise
  is a read-only pass over the machine. `DSH_UPDATE_REGISTRIES` is no longer
  read anywhere (the env-var escape hatch left with the check).

- **The composer's WSL 诊断 pill is gone.** Its menu duplicated the sidebar
  panel's per-distro quick check, which now also lists the numbered failing
  items and the warnings. `/wsl-doctor` itself is unchanged and still runs when
  typed in the composer.

### Fixed

- **The doctor no longer misreads a top-level `insert:` of the WSL providers as
  a nested-row id patch.** `config.preset-trap` matched an indented
  `- id: wsl-shell` / `wsl-fs` line, so probe profiles that deliberately
  `insert:` those rows at the top level were warned about a patch they do not
  have. Only a root-level id entry — the one that truly targets a top-level row
  and matches nothing — is reported now, and the remedy names the `insert:`
  alternative. Verified against the host's profiles: the probe profiles that
  insert these rows at the top level now scan clean.

- **A full doctor run on a BusyBox distro no longer blocks on the shell
  fallback.** The FSB batch failure now decodes its `BAD <op>|<reason>|<base64>`
  payload instead of printing base64, and names the cause: the shell agent's
  GNU `find -printf` floor, which BusyBox lacks (`find: unrecognized: -printf`).
  When `auto`/`native` selects the packaged native agent, the smoke legs over
  the shell agent warn (it is the fallback) while `functional.native` runs the
  same HELLO + EXEC + FSB chain over the cached native binary; the verdict
  stays `ready`. Under `agentBackend: shell`, or when neither backend answers,
  the leg still blocks — with `findutils` as the remedy, not a restart. The
  family probe now knows `apk`, so Alpine's install remedies are `apk add`
  rather than an apt command.

- **A full run with nothing to repair is narrated as a check.** The action is
  the same `--fix-owned` run either way, but the row used to say **修复中…**
  even when the button read **完整检查**: the pill, the busy label and the
  running hint now follow the button's intent (检查中… / 完整检查中… / "正在运行
  完整检查"), so a plain full diagnosis never claims to be repairing anything.

## [0.23.1] - 2026-11-10

### Fixed

- **The distro root refuses cleanly again instead of reaching the Windows
  opener.** 0.23.0 stripped the share root's trailing separator so
  `verifyDesktopPath` would close for `\\wsl.localhost\<distro>`; the check
  passed, then the Host handed that share root to Explorer as
  `file://wsl.localhost/<distro>`, which Windows rejects with a network-error
  dialog. The root keeps the substrate's trailing separator, so the Host-path
  check refuses it with the documented `Path has no verified Host path`; paths
  inside the distro are unaffected. Supporting the root itself needs the opener
  to accept a share root (upstream), and is not claimed here.

## [0.23.0] - 2026-11-10

One headline: the root filesystem answers host spelling where the Host's path
consumers read it, so "Open in app" and "Reveal in file manager" work on WSL
files again.

### Fixed

- **"Open in app" and "Reveal in file manager" work on WSL files again
  (issue #37).** The root router answered `processPath` for a distro target in
  Linux form, while the Host's `verifyDesktopPath` requires
  `processPath(resolve(processPathFromHostPath(hostPath))) === hostPath` and
  `processPathFromHostPath` is the inherited host implementation — a Linux
  answer can never reproduce a UNC host path. Every file gesture routed through
  `session.openWorkspacePath` / `session.workspacePathApplications` (the
  preview header's application menu, the file context menu's "Show in folder",
  the deliverables open route) was refused with `Path has no verified Host
  path`. The router now answers the target's canonical UNC — the same answer the
  session `WslFileSystem` and the
  shipped host backend give — and strips the share root's trailing separator so
  a distro-root workspace closes too. `displayPath` stays Linux and `contains`
  still compares POSIX coordinates. Known cost: the GUI change feed and
  `stat.absolutePath` now carry the UNC spelling, and the client's
  `fileMediaUrl` rejects a `\\`-prefixed path, so relative Markdown images in a
  WSL preview no longer resolve (chat images already had that gap).

- **`/wsl-doctor` no longer spends minutes "executing" and then dies as an
  opaque "operation was aborted".** The command resolved the session's distro
  through its own app-level context, but the `workingDirectory` service lives in
  the *agent's* scope, so the lookup missed: the handler fell back to the
  shipped `auto` configuration, which probes **every** installed distro
  (measured 234 s for the eight on this machine, against ~9 s scoped), and the
  command dispatcher's deadline cut the run off with `This operation was
  aborted` — naming neither the target nor a next step. The handler now reads
  the live cwd from the agent-scoped service, falls back to the Session header's
  `cwd`, and bounds the CLI subprocess — 120 s with a resolved distro, 60 s when
  the configuration has to choose, both below the dispatcher's deadline — so a
  stalled or unscoped run settles with a message naming the target it examined
  and how to narrow it (`--distro <name>`, `quick`, or a section). Three concurrent `/wsl-doctor` sweeps had also saturated `wsl.exe`
  enough that every new WSL agent handshake timed out at 15 s; the scoped run
  removes that load.

- **The `wsl_doctor` tool no longer blocks the Host process while the doctor
  runs.** `doctorReport()` collected the report with `spawnSync`, freezing the
  Host's event loop for up to the two-minute deadline: the tool card sat
  "executing", every other tool stalled behind it, and the call could not be
  cancelled. The collector now spawns the CLI asynchronously, forwards the tool
  call's abort signal (cancellation kills the child), enforces a deadline with
  a bounded post-exit drain window so a grandchild holding the pipes cannot
  stall it, and caps the captured output at 4 MiB. The rejection text now names
  which of those ended the run.

## [0.22.0] - 2026-11-08

One theme: the doctor's report becomes something a human can read and act on —
every check itemized with an explicit status marker, the run reachable as a
global `/wsl-doctor` command that renders outside model history, and the fixed
skeleton localized to the host language.

### Added

- **The `wsl_doctor` tool is interactive: quick first, sections for
  follow-ups, per-section tallies in every answer.** The old shape was one
  blocking call (100 s+ across every distro) that returned a bare verdict
  plus the fail list — the conversation hung and the result said nothing
  about what had been tested. The tool now takes `depth: "quick"` (the
  prerequisites: host facts, the session quartet, bubblewrap — ~10 s in one
  distro, no smokes, no registry, no port survey) and `section` (one of
  host/sandbox/session/conf/net/agent) for focused follow-ups; `depth:
  "full"` stays the complete scan. Every digest carries per-section tallies
  (ok/warn/fail/unknown), so the passed checks are visible instead of
  silent. The CLI mirrors the scoping (`--quick`, `--sections <csv>`, a
  `scope` block in the scoped `--json` report; `--fix` still requires a full
  run). One tool, multiple calls — the progress story is the call sequence,
  because the tool pipeline has no mid-execution event channel (verified
  end-to-end: `dsh-tools` contract, `dsh-session` event map, and the
  conversation UI's surface projection all lack one; to be proposed
  upstream).

- **The doctor's report itemizes every check, and `/wsl-doctor` runs it
  detached from model history.** A scoped run used to say nothing about the
  checks its profile never executed, and a multi-distro report flattened into
  one undifferentiated block. `digestReport` now carries per-distro tallies
  (first-appearance order, the session's distro flagged) and an itemized
  listing — every check with an explicit `[OK]`/`[WARN]`/`[FAIL]`/`[INFO]`/
  `[SKIP]`/`[??]` marker, its title and what it found, the copy-paste remedy
  under every failure; scoped runs surface untouched checks as `[SKIP]` rows
  driven by a check catalog. The `wsl_doctor` tool's structured result field
  is `report` now, and `depth` defaults to `quick`. The new `/wsl-doctor`
  command registers globally and spawns the standalone doctor CLI as a host
  subprocess: the report renders without consuming tokens, and the diagnosis
  still answers when the plugin's own runtime is what is broken. The composer
  button becomes a mode menu (quick/full + the six sections); deployments
  without a command adapter keep the CLI.

- **The doctor's fixed skeleton localizes.** Check catalogs live in
  `locale/doctor/{en,zh}.json`; a `--locale` flag and `DSH_WSL_DOCTOR_LOCALE`
  override exist, and the Windows locale is detected through `reg query`
  (no PowerShell startup). `--json` stays language-independent.
  `installMessagesLocale` falls back to the OS ICU locale when no Settings
  preference was stored, so a provisional-Chinese UI renders Chinese; an
  explicit Settings choice always wins.

### Fixed

- **A transport flake no longer reports a config verdict.** Under the
  doctor's concurrent probing of several distros on one VM, `wsl.exe` calls
  can time out (`Wsl/Service/WSAETIMEDOUT`) or answer from a cold,
  mid-boot distro — and those reads were reported as authoritative `fail`s:
  a static `/etc/wsl.conf` read broken one run and fine the next. Every
  in-distro probe now retries once after a settle delay when a capture smells
  like a flake (execFile deadline, or WSL's own wedged-service error text);
  a flake that survives the retry reports the new `unknown` status — it
  names the flake in its detail, never blocks, and never feeds a config
  verdict. The smoke sessions (EXEC/FSB, the confined fence) retry once on
  failure too, so the most alarming row in the report cannot rest on one
  wedged transport. A one-shot flake recovers invisibly; a persistent one
  earns a rerun remedy, not a false remedy for a healthy machine.

## [0.21.0] - 2026-11-08

One theme: the doctor and the preflight reach the GUI — the readiness probes
run at plugin load, the doctor lands as a composer button and a per-session
`DSH_WSL_DOCTOR` fact, and the bare package name becomes the client host half
that makes both loadable.

### Changed

- **BREAKING: `.` is now the no-op web client host half; the shell executor
  moved to `dsh-plugin-wsl-env/shell`.** The web app's client-modules roster
  only scans Loader rows whose name is an exact package name, so the doctor's
  composer button (declared under `dsh.client`) loads only when the package
  is mounted at its bare name — and the shell executor that used to own `.`
  cannot run at the composition root without shadowing the shipped host
  shell. The bundle's patch layer therefore mounts the bare name as a no-op
  row (`wsl-env-client-host`) that puts the package on the web bundle list,
  while the preset mounts the executor through the explicit `./shell` subpath.
  The doctor button is the plugin's own feature again — the interim
  `dsh-wsl-env-doctor-button` companion bundle is removed. A profile that
  mounted `dsh-plugin-wsl-env` directly for the executor must switch to
  `dsh-plugin-wsl-env/shell`.

### Added

- **The preflight runs at plugin load, not only at session open.** A new
  `startup` key (default `true`) on `wsl-preflight` runs the same `bwrap` and
  session-runtime probes once at mount — install plus restart — against the
  pinned or WSL-default distro, so the verdict is in the log before any
  session opens. A session on that distro repeats only the runtime-context
  entry (a shared single-flight verdict plus per-process dedupe keeps the log
  to one line); other distros keep the session-open check unchanged, and
  `startup: false` restores the old behavior exactly.

- **The doctor entered the GUI.** A new `DSH_WSL_DOCTOR` fact rides every
  distro session: a ready-to-run command that executes the doctor from
  inside the session, using the app's own runtime as Node through interop —
  a GUI user can ask the model for a diagnosis (`sh -c
  "$DSH_WSL_DOCTOR --json"`) without a terminal or a separate Node install.
  The session-start preflight now publishes its verdict on healthy sessions
  too (`WSL preflight: ready — …`), so the transcript reads as a verdict on
  every session start, not only on failures. And a new `wsl_doctor` tool
  (mounted inside `preset-wsl`) lets the model run the doctor itself —
  in-process through `doctorReport()` with the live resident's state merged
  in — returning the verdict, blockers and per-failure remedies to the
  transcript. The whole entry is the plugin's own; the page-level action
  proposed upstream (discussion #12499) was withdrawn the same day as
  unnecessary coupling — the cohesive shape needs no upstream surface.


- **The doctor's verdict closes the loop: green means the first command
  works.** The report moves to schemaVersion 2 — `verdict: ready | blocked`,
  `blockers`, per-distro verdicts and per-check `distro` /
  `blocksFirstCommand` — computed under the **effective configuration** (the
  profile layers the app loads, not the shipped defaults): a missing systemd
  only blocks under `sessionSandbox: true`, while `auto` names its fallback
  and `false` names the opt-out. New checks: the per-distro WSL mode (WSL1
  named as the root cause, with the `--set-version` remedy), `.wslconfig`
  validation with its semantics (the silent-ignore trap, unknown keys,
  memory hazards, `localhostForwarding`), `/etc/wsl.conf` cross-checks
  (boot/interop/automount against the runtime, terminate remedies), the
  disk, the clock and DNS. Three smoke legs prove the chain — one EXEC
  frame, the confined fence (write inside runs, write outside is refused),
  one FSB batch over a temp dir that is cleaned up. `--all` (and the
  effective `auto`/`default` target set) check every installed distro; one
  wedged distro cannot mask the others. `--fix` ends in a re-verified
  report: every fix is followed by a fresh probe, the affected checks carry
  the after state, and the Windows git trust whitelist joins the fixable set
  behind the confirmation gate. `--bundle <path>` writes the attachable
  diagnostic file (`--redact` strips home and DSH paths), deprecated profile
  keys (`substrate: share`, `distro: ''`) are named with their migration, and
  per-phase timings ride the report. The doctor targets every installed
  distro the effective configuration can reach; remedies that would rewrite
  user- or distro-owned files stay manual, and the verdict never upgrades the
  `enforcement: partial` statement. [DIAGNOSTICS.md](../DIAGNOSTICS.md)
  maps every error code to its check or its transient class.


- **The plugin's refusal messages follow the harness language.** A new
  `lib/messages.js` catalog renders the `sessionSandbox` preflight verdicts,
  the `bwrap` install and repair hints, and the distro/workdir command errors
  in English or Chinese, selected from the host `locale` entry's `preference`
  field through an optional `settings` injection (the base bundle's service; a
  profile without it, an unset preference, or any other language keeps
  English). The read refreshes on `settings/document-updated`, so switching
  the app's language takes effect without a restart. Commands, config keys
  and file paths stay verbatim in both catalogs. The English templates are the
  shipped texts byte-for-byte, and three groups stay English by design — the
  `FS_*` refusals in `fs-decisions` and the fsio replica (the tool layer
  matches on those strings) and the standalone `scripts/doctor.mjs` — see
  [CONFIGURATION.md — Message language](../CONFIGURATION.md#message-language)
  and [LIMITATIONS.md](../LIMITATIONS.md).

- **The plugin notices its own updates.** A new `wsl-update-check` row asks the
  app's plugin manager for this package's version list on a slow timer (first
  check 2–10 minutes after startup, then once a day; `intervalMs` configures
  it, floored at one minute, and `enabled: false` stops the check). When the
  stable channel has moved, the managed `DSH_WSL_PLUGIN_UPDATE` variable in
  every distro session carries the fact, deprecation and "requires a newer
  DSH" marks included; every other answer — no host plugin-manager, a linked
  checkout, an unreachable registry — stays silent at debug level. The check
  never fetches on its own and never installs: upgrading stays manual (Plugins
  page, or `dsh plugin add`), then a restart, because the harness has no hot
  reload. `node scripts/doctor.mjs` gained an `update.latest` section that
  asks the same question on demand, `DSH_UPDATE_REGISTRIES` pins or empties
  its registry list.


### Fixed

- **The tool rows mount again: the context reads are declared.** Both tool
  rows (`wsl-cwd-prompt-tool`, `wsl-doctor-tool`) read `ctx.tools` (and the
  `workingDirectory` service) without exporting `inject`, so cordis 4 threw
  `cannot get property "tools" without inject` at activation — the shipped
  `working_directory` tool stayed disabled with no replacement registered.
  Both rows now declare `inject = ["tools", "workingDirectory"]`. The
  `wsl_doctor` tool additionally resolves its collector per call instead of
  reading a `ctx.doctor` service nothing provides: a provided `doctor`
  service through the optional `ctx.get`, else the test seam's `doctor`
  property, else the package's own `doctorReport` — a required inject of a
  nonexistent service would have failed the whole `preset-wsl` mount.
