# Roadmap

The native in-distro agent is the default session-runtime backend since 0.10.0
([ADR 0002](adr/0002-native-agent.md)). This plan was updated after the A6 FS
measurement; the numbers are in the ADR's
[FS queue measurement](adr/0002-native-agent.md#fs-queue-measurement-a6-2026-10-18)
section.

> The product and ecosystem plan toward 1.0 is
> [ROADMAP-1.0.md](https://github.com/Big-Dao/dsh-plugin-wsl-env/blob/main/docs/ROADMAP-1.0.md). This file remains the current technical
> plan for the native agent.

## Done

| Step | Outcome |
|---|---|
| A1 | `wsl-shell.agentBackend` (`auto`/`native`/`shell`): the native session-runtime agent, the shell fallback, the strict `native` mode |
| A2 | packaged static-musl `agent/native/linux-x86_64` and `linux-aarch64` binaries, selected by the distro's `uname -m`; the dev override |
| A3 | the native HELLO carries `/proc/self/exe`'s sha256; the host binds it with `expectedDigest` |
| A4 | the native-session probe (scope, EXEC, FS, KILL, digest, teardown, 8/8) in the real-machine suite; the warm-cache and stdin-EPIPE fixes |
| A5 | the native agent is the documented default; 0.10.0 published (npm + GitHub Release) |
| A6 | `WslAgent.metrics()` and `test/probe/fs-queue.mjs`; the shared shell read agent is the measured batch bottleneck |
| A7 | native shared read agent (protocol v5 at the time); 16 concurrent shared reads 2.4–4.1 ms at the A7 measurement; shell remains the fallback |
| A8 | aarch64 18-check under qemu-user in CI (built binary and committed `linux-aarch64` artifact); physical aarch64 WSL out of scope, see COMPATIBILITY.md |

## Step details

### A7 — native shared read agent (v5) — done

The shared unconfined read agent was the only remaining measured bottleneck
(16 concurrent reads 342-614 ms, queue up to 583 ms, versus native FS execution
0.2-0.3 ms). A7 swaps its shell for the native binary (v5) while keeping the
shell as the fallback:

- **selection:** `shell` forces the shell; otherwise the shared agent tries
  the packaged binary for the distro's architecture (or the dev override).
  In `auto`, shared reads fall back to the shell when native preparation fails;
  `agentBackend: native` refuses instead;
- **preparation:** `ensureNativeBackend` once per distro (cache/digest/exec
  probe); the `WslAgent` with `expectedDigest` and `signalable: false`; in
  `auto`, a preparation or HELLO failure lets the shell agent serve the reads;
  `native` reports the failure instead;
- **surface:** the six FS ops of that era and `dsh-fs` side
  channel; the
  `fs-substrate`/`DistroFs` parse is unchanged; the A2 differential covers the
  records;
- **result:** `WslAgent` gained a `prepare()` hook and the shared agent now
  selects the native entry through it. `test/probe/fs-queue.mjs` measures 16
  concurrent shared reads at **2.4-4.1 ms** (from 342-614 ms; later reruns
  span 2.4-8.2 ms); the first start
  pays the ensure/cache cost (~70 ms once). The shell still serves the reads
  under `agentBackend: shell`, and under `auto` after a native failure.

### A8 — aarch64 functional validation — done

The `native packages` job in CI builds static-musl aarch64 and runs the
18-check spike suite under qemu-user against both the freshly built binary
and the committed `agent/native/linux-aarch64/dsh-wsl-agent`. Physical
aarch64 WSL is out of scope (COMPATIBILITY.md). The native-session probe on
real aarch64 hardware is not planned.

> Later de-spiked to [`agent/native/crate/`](https://github.com/Big-Dao/dsh-plugin-wsl-env/blob/main/agent/native/crate/README.md) (`dsh-wsl-agent` `0.1.0`), expanding the native suite to 43 checks.

## Next

### A9 — maintenance

- Release A7 as a minor (0.11.0) through the tag workflow — done;
- `pnpm run sync:windows` after each release, then restart the app;
- keep the probes and the documentation current.

## Deferred

- **v6 remainder (FS write-lock removal / per-request ERR frames).** The EXEC
  stdin payload and the per-request env (`env --` argv prefix) landed with
  protocol v6 in 0.17.0. The A6 measurement
  shows the lock-removal gain is marginal (~7.7 -> ~5 ms per 16 writes, ~12.2
  -> ~8 ms per 16 reads). Revisit only if the native shared agent still queues
  measurably or per-request ERR framing is needed for another reason.
- **Event stream.** No current consumer: the `fs.watch` contract is coarse and
  the inotify watcher satisfies it; terminal activity and ports poll.
- **Shell retirement.** Not planned. The shell agent remains the fallback
  (`agentBackend: shell`, and in `auto` after a native prepare/start failure
  or when the native cache path is masked by `denyReads`/`/mnt`) and the
  protocol/script stays supported. The former precondition for even discussing
  retirement — a confined native resident — now exists: `src/agent-confined.ts`
  runs the native binary inside the confined `bwrap` profile under `auto`/`native`
  (verified by real-bwrap tests and the differential suites). Retirement still
  stays deferred while `agentBackend: shell` and the `auto` shell fallback
  need the script; the three backends are mapped in
  [BACKEND-PARITY.md](BACKEND-PARITY.md).

## Not planned

- Streaming command output (the harness has no consumer for it).
- A per-subagent agent: subagents share the session runtime by workspace and
  policy; separate runtimes only if a measurable need appears.

## Decision rules

A step moves out of Deferred only with a measurement or a concrete consumer,
not because the protocol makes it possible. A7 itself is conditional on the
batch-read demand (the GUI file tree, parallel subagents) being real; the
single-op latency is the ~22 ms host round trip, not the FS backend.
