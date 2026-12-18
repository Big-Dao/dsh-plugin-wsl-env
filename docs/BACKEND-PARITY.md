# Backend parity — the three execution backends and where they differ

Status: measurement, 2026-12-18, against the 0.39.0 tree (protocol v7,
`MIN_PROTOCOL_VERSION` 6). Companion to [PEER-PARITY.md](PEER-PARITY.md),
which is parity against the *upstream* fsio text; this file is parity
*inside* the plugin. It is a map, not a plan: every divergence named here is
either declared in [LIMITATIONS.md](LIMITATIONS.md) or listed under "Gaps"
with the test that would close it.

## The three backends

| Backend | What runs | When it is used | Source |
|---|---|---|---|
| **Native** | the static-musl Rust resident `dsh-wsl-agent` | `agentBackend: auto` (default) whenever the packaged binary prepares; `native` refuses otherwise | `agent/native/crate/src/main.rs` |
| **Shell** | the POSIX-sh resident `wsl-agent.sh` | the fallback: `agentBackend: shell`, or `auto` after a native start failure; **and every confined write, whatever `agentBackend` says** | `agent/wsl-agent.sh` |
| **One-shot** | one `wsl.exe --exec` per command through the inherited `executeArgv` machinery | `agent: false`, or a resident that is dead, backing off or never took the command | `executeOneShot` in `src/wsl-shell.ts` |

The host speaks one wire protocol to the two residents
(`src/agent-protocol.ts`; changing a frame means changing `src/`, the script
and the crate together — `AGENTS.md`). The one-shot path shares none of it:
it is EXEC-only by design and has no filesystem surface.

**Structural fact.** The confined resident (`src/agent-confined.ts`) starts
with `scriptPath` + `expectedDigest` of the *shell* script under a bwrap
`argvPrefix`; it never selects the native binary. So every kernel-enforced
mutation goes through the shell agent even in a `native` session. That is the
concrete reason behind ROADMAP's "shell retirement: not planned": retiring the
shell agent would first need a confined native resident.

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
| EXEC: output capture budget | ✓ | ✓ | inherited | — |
| EXEC: cancel / `KILL` frame | ✓ | ✓ | no relay into the distro | S `test/agent.test.mjs`; declared (residual signal window) |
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

## Declared divergences (owned by LIMITATIONS)

1. **stdin bytes** — NUL and trailing newlines. The native agent is the only
   backend that feeds `git check-ignore -z` correctly.
2. **Tool floor** — the shell agent needs GNU `find -printf`, GNU `dd`,
   `realpath`, `od`; the native agent needs none.
3. **Timeout and kill relay** — the one-shot path has only the host deadline;
   a killed `wsl.exe` leaves the Linux tree alive.
4. **Directory fsync** — best-effort on both residents, silent where refused.

## Gaps (not declared, not tested)

- **Output capture budget** has no cross-backend test at any level.
- **Cancel** is tested per backend, never differentially: the residents agree
  on the `KILL` frame by construction, but the exit dialect the host sees
  after a cancel is not compared.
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
- A confined **native** resident is the precondition for any talk of retiring
  the shell agent; without it the question does not open.
