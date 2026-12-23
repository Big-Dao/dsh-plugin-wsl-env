/**
 * In-distro file watching for `WslFileSystem.watch`.
 *
 * A 9p share gives Node no usable change notification — chokidar over
 * `\\wsl.localhost` is the unreliability that made this provider refuse to
 * watch at all. The seam's contract, however, asks for far less than events:
 * `watch(target, changed, signal)` wants ONE invalidation callback, invoked
 * whenever something under `target` may have changed. That is cheap to honor
 * from inside the distro, where the kernel does know.
 *
 * When `inotifywait` is installed and the target is an unbounded directory,
 * the watcher uses inotify: recursive kernel watches, one `C` per 0.5s of
 * events (a build's event storm is coalesced, the first event is immediate).
 * If the inotify source dies mid-watch (an inotify limit, a vanished source),
 * the heartbeat notices and hands over to the polling loop. Otherwise it
 * falls back to the long-lived polling loop: every cadence,
 * `find <dir> -newer <stamp>` — the directory itself is in the scan, so
 * creations AND deletions (which bump the parent's mtime) are both seen — and
 * one `C` line per hit. A FILE target uses the `mtime:size` fingerprint (so a
 * rename-over or an in-place write is seen), and a positive `maxDepth` keeps
 * the polling scan because inotify cannot bound its own walk.
 *
 * The loop speaks five one-letter lines, the watcher protocol:
 *
 *   - `R` — READY: the activation barrier; the host resolves the watch promise
 *     on it, never before.
 *   - `C` — CHANGED: the target may have changed.
 *   - `E` — ERROR: the watched path no longer exists, and the loop has
 *     exited. Without it a vanished target would sit armed forever — `find`
 *     over a missing directory prints nothing, indistinguishable from "no
 *     changes" — so the loop says so and the host reports it.
 *   - `P <pid>` — the loop shell's PID, sent before READY. The host uses it to
 *     stop the loop with a second `wsl.exe` on close: killing the transport
 *     alone does not reliably close the distro-side pipe.
 *   - `H` — HEARTBEAT: liveness only, ignored by the host. It exists so the
 *     loop notices a closed stdout pipe: the host's close kills `wsl.exe` but
 *     cannot signal the distro-side shell, and without a write that shell
 *     would sleep and poll forever. The `PIPE` trap turns that write's
 *     SIGPIPE into a clean exit through the stamp-removing EXIT trap.
 *
 * Known blind spot, accepted and documented: a file created with an mtime
 * older than the stamp (`cp -p`, `tar -x`) is not seen until something else
 * touches the tree.
 *
 * This is a TypeScript source built to `lib/watcher.js`; edit THIS file and
 * run `pnpm run build` — the artifact under `lib/` is generated, and `pnpm test`
 * fails when it drifts.
 *
 * @module dsh-plugin-wsl-env/watcher
 */
import { spawn } from "node:child_process";
import { createInterface } from "node:readline";
/**
 * The shell loop the watcher runs, parameterised by argv so no path can break
 * quoting: `$1` is the Linux path (a directory or a file), `$2` the poll
 * interval in seconds. Pure text, so it is unit-testable.
 *
 * @param intervalSeconds - poll cadence; must be >= 1.
 * @param maxDepth - bound the scan's depth for a DIRECTORY target, 1 = the
 *   directory itself and its direct children; 0 (the default) scans the whole
 *   tree, which is the contract's semantics. Positive values select the
 *   polling scan (inotify is used only for the unbounded walk). A file target
 *   ignores it.
 * @returns the `sh -c` script body.
 */
export function watchLoopScript(intervalSeconds = 2, maxDepth = 0) {
    const seconds = Math.max(1, Math.floor(intervalSeconds));
    const depth = Number.isInteger(maxDepth) && maxDepth >= 1 ? maxDepth : 0;
    // A bounded walk puts `-maxdepth` directly after the path, where every find
    // that supports it (GNU, BusyBox, BSD) accepts it as a global option.
    const depthArgs = depth > 0 ? ` -maxdepth ${depth}` : "";
    // `find` lists the directory itself first: a child's creation or deletion
    // bumps the parent's mtime, so both edges are seen, not just modifications.
    // A FILE target has no tree to walk; its `mtime:size` fingerprint answers the
    // same one-way question ("may have changed") and covers a rename-over too,
    // since the path is re-stat'ed each tick.
    return [
        'D="$1"',
        // Private state in a `mktemp -d` directory, never a predictable path in a
        // shared /tmp: another process could pre-create (or read) the stamp/FIFO.
        'W=$(mktemp -d "${TMPDIR:-/tmp}/wsl-watch.XXXXXX") || exit 1',
        'S="$W/stamp"',
        'FIFO="$W/fifo"',
        'IW=""',
        'HB=""',
        'touch "$S"',
        // The stamp/FIFO are the loop's private state, so every way out removes
        // them. The EXIT trap covers plain exits; a signal alone would end the
        // shell WITHOUT running it, so TERM/INT/HUP/PIPE are trapped to a plain
        // exit first. `pkill -P $$` also reaps inotifywait/sleep/find.
        // The heartbeat dies FIRST: left alive past the cleanup it would re-create
        // the FIFO path as a plain file on its next marker.
        "trap 'kill \"$HB\" \"$IW\" 2>/dev/null; pkill -P $$ 2>/dev/null; exec 3>&- 2>/dev/null; rm -rf \"$W\" 2>/dev/null' EXIT",
        "trap 'exit 0' TERM INT HUP PIPE",
        'F=""',
        '[ -f "$D" ] && F=$(stat -c "%Y:%s" -- "$D" 2>/dev/null || :)',
        // Prefer inotify for an unbounded DIRECTORY watch: events are immediate and
        // the kernel does the walking. A file target uses the fingerprint loop
        // (it also reports a removal as E), and a bounded scan (maxDepth > 0)
        // keeps the polling loop, which honors the bound.
        `if [ -d "$D" ] && [ ${depth} -eq 0 ] && command -v inotifywait >/dev/null 2>&1; then`,
        '  if mkfifo "$FIFO" 2>/dev/null; then',
        '    exec 3<>"$FIFO"',
        '    inotifywait -m -q -r -e create,delete,modify,move,attrib --format "%e" "$D" >"$FIFO" 2>/dev/null &',
        '    IW=$!',
        '  fi',
        'fi',
        // The PID precedes READY so a close can stop the loop even if the pipe
        // stays open; killing wsl.exe alone does not close it reliably.
        "printf 'P %s\\n' \"$$\"",
        "printf 'R\\n'",
        // One C per half second: a build's event storm becomes a coarse
        // invalidation, while the first event is immediate. A quiet tree blocks
        // in read; the close stops the shell through the P line, not the pipe.
        'if [ -n "$IW" ]; then',
        // A one-second marker on the same FIFO wakes the blocking read so the
        // TERM trap and the vanished-target check run even on a quiet tree. The
        // marker is not an event: it is skipped, and only checked against the
        // target's existence and the inotify source's life.
        // The heartbeat only writes while the FIFO is still a FIFO, so it can never
        // materialize a regular file in its place after the cleanup ran.
        '  ( while :; do sleep 1; [ -p "$FIFO" ] || exit 0; printf \'H\\n\' >"$FIFO" 2>/dev/null || exit 0; done ) &',
        '  HB=$!',
        '  while read -r ev <&3; do',
        '    if [ "$ev" = "H" ]; then',
        // The heartbeat is echoed to the host: on a host that stopped reading,
        // the write is SIGPIPE, the PIPE trap exits, and the EXIT trap cleans up
        // — a quiet tree otherwise never noticed the reader was gone.
        '      printf \'H\\n\'',
        '      [ -d "$D" ] || { printf \'E\\n\'; exit 1; }',
        // The shell holds the FIFO's write end, so a dead inotifywait never
        // EOFs the read; without this check the loop would answer its own
        // markers forever and the polling fallback below would be unreachable.
        '      kill -0 "$IW" 2>/dev/null || break',
        '      continue',
        '    fi',
        '    [ -d "$D" ] || { printf \'E\\n\'; exit 1; }',
        "    printf 'C\\n'",
        '    sleep 0.5',
        // A storm keeps arriving during the cooldown. Read through the next
        // heartbeat and answer the whole window with one C, so a build's burst
        // does not keep firing at 2 Hz long after the tree went quiet.
        '    saw=""',
        '    while read -r ev <&3; do',
        '      [ "$ev" = "H" ] && break',
        '      saw=1',
        '    done',
        '    [ -n "$saw" ] && printf \'C\\n\'',
        '  done',
        '  kill "$HB" 2>/dev/null',
        '  HB=""',
        '  exec 3>&-',
        'fi',
        // Polling fallback: no inotifywait, a bounded scan, or inotifywait exited
        // (a vanished target or an inotify limit). The stamp is the baseline.
        "while :; do",
        '  if [ -d "$D" ]; then',
        `    if [ -n "$(find "$D"${depthArgs} -newer "$S" -print 2>/dev/null | head -n 1)" ]; then`,
        '      touch "$S"',
        "      printf 'C\\n'",
        '    fi',
        '  elif [ -f "$D" ]; then',
        '    cur=$(stat -c "%Y:%s" -- "$D" 2>/dev/null || :)',
        '    if [ -z "$cur" ]; then',
        // The file was removed (or became unreadable): the target is gone.
        "      printf 'E\\n'",
        '      exit 1',
        '    fi',
        '    if [ "$cur" != "$F" ]; then',
        '      F="$cur"',
        "      printf 'C\\n'",
        '    fi',
        '  else',
        // Neither a directory nor a file: say so and die, rather than spin.
        "    printf 'E\\n'",
        '    exit 1',
        '  fi',
        // Liveness: the host ignores H; the write dies with the pipe.
        "  printf 'H\\n'",
        `  sleep ${seconds}`,
        'done',
    ].join("\n");
}
/** How long a close waits for the transport to report the watcher's exit. */
const CLOSE_GRACE_MS = 5_000;
/**
 * Arm one in-distro watcher over a Linux directory or file.
 *
 * @param options - the watch request.
 * @returns resolves once observation is active, with the async close function
 *   the seam's contract asks for.
 */
export function armDistroWatcher({ wslPath, distro, linuxPath, onChange, onError, signal, intervalSeconds = 2, maxDepth = 0, spawn: spawnProcess }) {
    const doSpawn = spawnProcess ?? ((path, args) => spawn(path, args, { stdio: ["ignore", "pipe", "pipe"], windowsHide: true }));
    return new Promise((resolve, reject) => {
        if (signal?.aborted) {
            reject(signal.reason instanceof Error ? signal.reason : new Error("aborted"));
            return;
        }
        const child = doSpawn(wslPath, ["-d", distro, "--exec", "sh", "-c", watchLoopScript(intervalSeconds, maxDepth), "wsl-watch", linuxPath]);
        if (child.stdout === null || child.stderr === null)
            throw new Error("the watcher spawn did not provide piped stdio");
        let settled = false;
        let closed = false;
        let reported = false;
        // The loop itself writes nothing to stderr, but `sh` can (a syntax slip in
        // a future edit) — and an undrained pipe stalls the child at the 64KB
        // buffer limit, which would look exactly like a silently-dead watch. So
        // the pipe is drained continuously and the tail kept for error context.
        let stderrTail = "";
        child.stderr?.setEncoding("utf8");
        child.stderr?.on("data", (chunk) => {
            stderrTail = `${stderrTail}${chunk}`.slice(-4096);
        });
        const describe = (message) => {
            const detail = stderrTail.trim();
            return detail.length > 0 ? `${message}: ${detail}` : message;
        };
        let loopPid;
        const onAbort = () => fail(signal.reason instanceof Error ? signal.reason : new Error("aborted"));
        const lines = createInterface({ input: child.stdout });
        lines.on("line", (line) => {
            if (line.startsWith("P ")) {
                const pid = Number.parseInt(line.slice(2), 10);
                if (Number.isInteger(pid) && pid > 0)
                    loopPid = pid;
                return;
            }
            if (line === "R") {
                if (!settled && !signal?.aborted) {
                    settled = true;
                    resolve(close);
                }
                return;
            }
            if (line === "E") {
                fail(new Error(describe(`the watched path "${linuxPath}" no longer exists inside "${distro}", so the watch has ended`)));
                return;
            }
            if (line === "C") {
                onChange();
            }
        });
        const close = async () => {
            if (closed)
                return;
            closed = true;
            const pid = loopPid;
            signal?.removeEventListener("abort", onAbort);
            child.removeAllListeners("exit");
            lines.close();
            child.stdout?.destroy();
            child.stderr?.destroy();
            child.kill();
            if (pid !== undefined) {
                // A second wsl.exe reaches the same distro namespace; the loop's TERM
                // trap exits through the EXIT cleanup, which removes the stamp. The
                // pid was recorded at READY — if the loop already exited, the number
                // may name an unrelated process by now, so the kill is gated on the
                // loop's own cmdline still carrying its `wsl-watch` marker and the
                // watched path. Where /proc is absent the check degrades to the old
                // unconditional kill.
                try {
                    const stopper = doSpawn(wslPath, [
                        "-d", distro, "--exec", "sh", "-c",
                        'P=$1; W=$2; D=$3; if [ -r "/proc/$P/cmdline" ]; then C=$(tr "\\0" "\\n" <"/proc/$P/cmdline" 2>/dev/null) || exit 0; printf "%s\\n" "$C" | grep -qxF "$W" || exit 0; printf "%s\\n" "$C" | grep -qxF "$D" || exit 0; fi; kill -TERM "$P" 2>/dev/null',
                        "sh", String(pid), "wsl-watch", linuxPath,
                    ]);
                    stopper.stdout?.destroy();
                    stopper.stderr?.destroy();
                    stopper.on("error", () => { });
                    stopper.unref?.();
                }
                catch {
                    // Best effort: the transport kill already happened.
                }
            }
            // Bounded: a transport that never reports the exit must not hold the
            // close (and the session's teardown) for good.
            await new Promise((resolveClose) => {
                if (child.exitCode !== null || child.signalCode !== null)
                    return resolveClose();
                const timer = setTimeout(resolveClose, CLOSE_GRACE_MS);
                child.once("exit", () => {
                    clearTimeout(timer);
                    resolveClose();
                });
                child.once("error", () => {
                    clearTimeout(timer);
                    resolveClose();
                });
            });
        };
        const fail = (error) => {
            // One report per watcher lifetime: the loop's E line is followed by its
            // own exit, and both must not reach the seam's error channel.
            if (reported || closed)
                return;
            reported = true;
            signal?.removeEventListener("abort", onAbort);
            if (settled) {
                onError?.(error);
                return;
            }
            settled = true;
            void close();
            reject(error);
        };
        signal?.addEventListener("abort", onAbort, { once: true });
        child.on("error", fail);
        child.on("exit", (code, signalName) => {
            fail(new Error(describe(`distro watcher exited unexpectedly (code=${code} signal=${signalName ?? "none"})`)));
        });
    });
}
