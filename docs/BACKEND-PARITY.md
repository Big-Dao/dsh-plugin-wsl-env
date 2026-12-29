# Backend parity — the three execution backends and where they differ

Status: measurement, 2026-12-18, against the 0.39.0 tree (protocol v7 only);
confined native resident and gaps §3c/§3d updated 2026-12-29.
Companion to [PEER-PARITY.md](PEER-PARITY.md),
which is parity against the *upstream* fsio text; this file is parity
*inside* the plugin. It is a map, not a plan: every divergence named here is
either declared in [LIMITATIONS.md](LIMITATIONS.md) or listed under "Gaps"
with the test that would close it.

## The three backends

| Backend | What runs | When it is used | Source |
|---|---|---|---|
| **Native** | the static-musl Rust resident `dsh-wsl-agent` | `agentBackend: auto` (default) whenever the packaged binary prepares and is reachable in the profile; `native` refuses otherwise. Used for session runtime commands, shared reads, **and confined write residents** | `agent/native/crate/src/main.rs` |
| **Shell** | the POSIX-sh resident `wsl-agent.sh` | the fallback: `agentBackend: shell`, or `auto` after a native prepare/start failure or a profile mask over the native cache path — including confined write residents | `agent/wsl-agent.sh` |
| **One-shot** | one `wsl.exe --exec` per command through the inherited `executeArgv` machinery | `agent: false`, or a resident that is dead, backing off or never took the command | `executeOneShot` in `src/wsl-shell.ts` |

The host speaks one wire protocol to the two residents
(`src/agent-protocol.ts`; changing a frame means changing `src/`, the script
and the crate together — `AGENTS.md`). The one-shot path shares none of it:
it is EXEC-only by design and has no filesystem surface.

**Confined write resident (updated 2026-12-29).** `src/agent-confined.ts` now
chooses its entry per start through `WslAgent`'s `prepare` hook under the
*same* `bwrap` `argvPrefix` and mount table for both backends:

- `shell` runs `sh wsl-agent.sh` (`signalable: true`, `serialRequests: true`,
  `expectedDigest` of the script) and keeps the full spawn checklist
  (`sh`, `base64`, `sha256sum`, non-symlink physical workspace root).
- `native` direct-execs the `ensureNativeBackend` binary (`expectedDigest` of
  the ELF, `signalable: false` so cancel uses `KILL` frames rather than `USR1`,
  `serialRequests: false`), and on `workspace-write` runs a slim root-only
  checklist (non-symlink physical workspace root, created if missing — no
  `base64`/`sha256sum` floor per spawn). `native` refuses explicitly (rejects
  `prepare`, never silently falls back to shell) when native preparation fails,
  when the native cache path is hidden by `maskWindowsDrive` (`/mnt`) or
  `denyReads` masks, or while its per-instance native verdict is suspect or
  demoted.
- `auto` prefers native and falls back to shell on native preparation failure
  or a profile mask over the native path. Like `agent-shared` and
  `session-runtime`, each confined `WslAgent` instance records native start
  outcomes via `native-verdict.ts`: native failure is a suspicion, shell success
  after it demotes for 5 minutes (per confined profile instance, so masks on
  one policy never demote another's binary), and a healthy native start clears
  both.
- `maskWindowsDrive: true` also ro-binds the shell package directory into the
  private run dir's `entry` subdir before `/mnt` is masked (and mounts
  `AGENT_READONLY_PRIVATE_RUN_DIR` for `read-only`), so the shell fallback can
  still start when the plugin package itself lives on `/mnt/c`.

Shell retirement stays **not planned** (see [ROADMAP.md](ROADMAP.md)): the shell
script remains the explicit `shell` backend and the `auto` fallback.

## The matrix

Evidence legend: **D** = differential, both residents driven side by side in
`test/agent-parity.test.mjs` (section numbers below); **S** = separate
per-backend tests (mocked host or one backend); **—** = no test names it.
"Declared" points at the LIMITATIONS entry that owns the difference.

| Behavior | Native | Shell | One-shot | Evidence |
|---|---|---|---|---|
| HELLO version, digest, `PING`→`PONG` | ✓ | ✓ | — | D §1 |
| `SETENV` validation and propagation to EXEC | ✓ | ✓ | host env on `wsl.exe` | D §2 |
| EXEC: stdout, stderr, exit code, UTF-8 | ✓ | ✓ | ✓ (inherited) | D §3; S `test/agent-exec.test.mjs`, `test/shell.test.mjs` |
| EXEC: missing cwd refused | ✓ | ✓ | — | D §3 |
| EXEC: whole-request timeout | ✓ | ✓ | host deadline only | D §3 asserts non-zero exit, **not** the dialect; declared (no kill relay) |
| EXEC: stdin payload | bytes verbatim, NUL kept | NUL dropped, trailing newlines stripped | inherited upstream stdin | D §3b (asserted **as a difference**); declared |
| EXEC: per-request env (`env --` argv prefix, v6) | ✓ | ✓ | n/a | S (protocol v6 landing) |
| EXEC: output capture budget | ✓ | ✓ | inherited | D §3c (wire bytes/flags + canonical bash handle result); S `test/agent-exec.test.mjs` |
| EXEC: cancel / `KILL` frame | ✓ | ✓ | no relay into the distro | D §3d (wire exit dialect + host `result()` parity); S `test/agent.test.mjs`; declared (wire exit code and residual signal window) |
| FS `stat` / `lstat` (type, mode, size) | ✓ | ✓ | — | D §4 |
| FS `list` (symlinks kept, dangling shown) | ✓ | ✓ | — | D §4 |
| FS `realpath` | ✓ | ✓ | — | D §4 |
| FS `read` (window, UTF-8 boundary names) | ✓ | ✓ | — | D §4 |
| FS `read` of a non-regular file (`regular` hint) | refused, no tool floor | GNU `dd` needed | — | D §4 (FIFO); tool floor **declared** |
| FS `write` (no-replace create, mode 0600 / preserved bits) | ✓ | ✓ | — | D §4 (`exists`, `notfound`, mode `644`/`640`) |
| FS `move`, `delete` (`notdir`, `stale` reasons) | ✓ | ✓ | — | D §4 |
| FS unknown op → structured `FSERR` | ✓ | ✓ | — | D §4 |
| `FSB` batch (mixed ok + missing in one frame) | ✓ | ✓ | — | D §4 |
| Version check on overwrite (`FS_STALE_VERSION`) | ✓ | ✓ | — | S `test/agent.test.mjs` |
| Directory fsync after `write` / `move` / `delete` | `sync_all`, best-effort | `sync -d`, best-effort | — | **declared** (silent degrade), not in D |
| Process tree survives the command (background) | ✓ | ✓ | outlives the call (no relay) | S `test/agent.test.mjs`, `test/session-scope.test.mjs`; declared |
| Run dir / fd hygiene under flood | ✓ | ✓ | — | S soak (`test/agent-soak.test.mjs`), 0.38.1 |
| Confined write entry under `bwrap` (no PID namespace) | ✓ (`auto` default, `native`) | ✓ (`shell`, or `auto` fallback) | — | S `test/agent-confined-native.test.mjs` (incl. real-bwrap kernel fence, NUL stdin, HELLO-failure fallback) |

## Declared divergences (owned by LIMITATIONS)

1. **stdin bytes** — NUL and trailing newlines. The native agent is the only
   backend that feeds `git check-ignore -z` correctly.
2. **Tool floor** — the shell agent needs GNU `find -printf`, GNU `dd`,
   `realpath`, `od`; the native agent needs none.
3. **Timeout and kill relay** — the one-shot path has only the host deadline;
   a killed `wsl.exe` leaves the Linux tree alive.
4. **Directory fsync** — best-effort on both residents, silent where refused.
5. **Raw wire cancel exit code** — after cancelling a running EXEC (shell via
   `SIGUSR1` to the resident pid, native via the `KILL|<id>` frame), shell's
   `RES` carries `138` (`128 + SIGUSR1`, the shell's `wait` interrupted by its
   trap) for both TERM-obedient and TERM-ignoring children, whereas native's
   `RES` carries the reaped child's signal status `143` (`SIGTERM`) or `137`
   (`SIGKILL` after the 3 s grace). Stdout/stderr prefixes and `truncated` flags
   match. At the host surface (`WslAgent` + `agentExecutionHandle`), `kill()`
   and caller `AbortSignal` both normalize `result()` identically on both
   backends to `exitCode: null, signal: "SIGTERM"` (`aborted` false/true,
   pre-stop stdout/stderr preserved). Owned by LIMITATIONS; pinned in §3d.

## Gaps (not declared, not tested)

Former gaps closed on 2026-12-29: **output capture budget** (now D §3c: exact
cap, cap+1, multi-stream flood drain, per-stream cut flags, `0` unlimited, and
mid-codepoint UTF-8 lossy parity, checked at both wire level and canonical bash
handle level) and **cancel exit dialect** (now D §3d: wire dialect pinned above
plus host `agentExecutionHandle.result()` deep-equal parity for `kill()` and
caller abort on TERM-obedient and TERM-ignoring commands, plus post-cancel
health and zero `USR1` to native). Still open:

- **One-shot has no parity row beyond EXEC basics.** It inherits upstream's
  executor semantics; when upstream changes `executeArgv`, nothing here
  notices — the seam registry's row 6 (`spawnSpec`) is the only detector.

## Decision rules

- A new FS op or frame lands in `agent-parity.test.mjs` **in the same commit**
  as the crate and the script; a parity test added later is a retro-fit.
- A difference between the residents is either declared in LIMITATIONS or
  closed; "it has always been like that" is neither.
- The one-shot path does not grow a filesystem surface. If a consumer needs
  FS without a resident, the answer is starting a resident, not widening
  `wsl.exe --exec`.
- The confined **native** resident exists and is covered above; any further
  talk of retiring the shell agent still has to replace `agentBackend: shell`
  and the `auto` shell fallback first (shell retirement stays deferred in
  [ROADMAP.md](ROADMAP.md)).
