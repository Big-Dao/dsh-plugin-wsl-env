#!/bin/sh
# wsl-agent — the resident in-distro peer of dsh-plugin-wsl-env.
#
# The plugin spawns one long-lived instance per distro:
#
#   wsl.exe -d <distro> --exec <login shell> <this script>
#
# and speaks a line protocol over stdio. Fields are separated by `|`; binary
# payloads (cwd, argv words, env values, captured output) travel as single-line
# base64. The protocol deliberately avoids JSON: the agent must run under a
# bare POSIX sh. The tool floor is GNU coreutils' `base64`, GNU `find`
# (-printf), `realpath -e`, `sync -f/-d` and `od` — the container suite
# exercises the BusyBox/apk family against exactly that floor, because the
# one thing a distro is guaranteed to have is a shell.
#
# Handshake — the first line the agent writes:
#   HELLO|wsl-agent|<protocol version>|<sha256 of this script file>|<pid>|<caps>
# The digest lets the host verify that the script it is about to rely on is
# byte-identical to the copy it shipped. The script is read in place — a
# /mnt/c mirror in the deployed layout — so a stale or half-synced runtime
# copy would otherwise pass the version handshake while drifting in behavior.
# Protocol 7 adds the sixth field, `caps`: a comma-separated capability token
# list (`conc` = FS ops may answer out of order, `batch` = the FSB frame is
# accepted). This agent advertises `batch` — its read loop is serial, so a
# batch (one worker, in-order answers) is safe while pipelined single FS
# frames are not.
# Requests the agent accepts, one per line on stdin:
#   PING                          -> PONG
#   SHUTDOWN                      -> exits 0
#   KILL|<id>                     -> SIGTERM the in-flight request with that id
#   SETENV|<key>|<b64 value>      -> store the variable for later EXEC env
#                                    (passed to child spawns, never exported
#                                    into the agent shell itself); <key> must
#                                    be a POSIX identifier and not a shell
#                                    reserved name, value must not contain
#                                    NUL, else ERR||protocol
#   EXEC|<id>|<b64 cwd>|<timeout seconds|0>|<n args>|<output cap bytes|0>|<stdin flag|0>
#       followed by <n args> lines of base64, one argv word each, and — when
#       the stdin flag is 1 — one more base64 line: the child's entire stdin.
#       The agent feeds those bytes to the child and closes its stdin, so the
#       child sees EOF at the payload's end. Absent or 0 means the child reads
#       an empty stdin and immediate EOF (the v5 shape).
#       -> ACK|<id> the moment the request is dequeued for execution — the host
#          arms its stuck-request watchdog on this line, so time spent queued
#          behind an earlier request never counts against a budget
#       -> RES|<id>|<exit code>|<b64 stdout>|<b64 stderr>|<stdout cut?1:0>|<stderr cut?1:0>
#          With a cap, stdout and stderr are each cut at that many bytes and
#          the flags say which streams were cut; 0 means the whole capture.
#          or ERR|<id>|<reason>|<b64 message>   (reason: cwd)
#       An EXEC request runs as its own session and process group (`setsid`),
#       so a timeout or a KILL frame takes the whole descendant tree — not
#       just the direct child, which is how a build tool's daemonized
#       grandchild outlives the kill.
#   FS|<id>|<op>|<timeout seconds|0>|<n args>
#       followed by <n args> lines of base64, one argument each — arguments
#       arrive still base64 so a write's content never passes through a shell
#       variable as bytes
#       ops:  stat <path> · lstat <path> · list <dir> · realpath <path>
#             read <path> <offset> <maxbytes> · write <path> <mode|->
#                  <replace|no-replace> <expected version|-> <content-b64>
#             delete <path> <expected version|->            [protocol 7]
#             move <src> <dst> <dst mode|-> <dst replace|no-replace|->
#                  <src expected version|-> <dst expected version|->  [7]
#       -> ACK|<id> at dequeue, then the same RES|<id>|<exit code>|<b64
#          stdout>|<b64 stderr> line as EXEC.
#          A failed op answers with the structured line
#          FSERR|<id>|<reason>|<b64 message> instead of the RES (protocol 7;
#          the host maps the reason directly). The FS worker reports its
#          internal failure to the loop as `dsh-fs|<reason>|<b64 message>` on
#          its first stderr line (reason: notfound notdir perm loop exists
#          stale io). A `replace` write carrying an
#          expected version re-verifies it against a fresh stat before the
#          rename and refuses with `stale` on a mismatch; a later concurrent
#          write can still be overwritten. A `delete` re-verifies the same
#          way and refuses with `stale` on a mismatch or a vanished file. A
#          `move` guards the source the same way, publishes the destination
#          through the write machinery's staging (atomic rename, or a
#          no-replace hard link for a guarded create), then removes the
#          source; its stdout carries the destination's fresh lstat record
#          and — when the source survived — one SRCFAIL|<reason>|<b64 message>
#          line (the peer's two-effect `FsMoveOutcome`, honestly preserved).
#   FSB|<id>|<timeout seconds|0>|<n ops>            [protocol 7]
#       followed by <n ops> records, each an OP|<op>|<n args> line plus its
#       base64 arguments. The ops run IN ORDER in one worker and the answer
#       is ONE RES whose payload is the concatenated per-op records:
#         OK <i>|<b64 payload>
#         BAD <i>|<reason>|<b64 message>
#       A failed op records BAD and the batch continues — a batch is a set of
#       independent reads, not a transaction. One round trip for what costs
#       four to six FS frames (the GUI preview's stat + list + read shape).
#
# Confinement is NOT this script's business: the host wraps argv in the bwrap
# profile (lib/sandbox.js) before the frame is sent, so the agent executes
# exactly what the host decided, sandbox included.
#
# Exit codes: 0 on SHUTDOWN or EOF; 130 on an interrupted read. A crash is the
# host's signal to rebuild once and then fall back to one-shot `wsl.exe` mode.

set -u

# EXEC carries an optional seventh header field flagging one stdin payload
# line after the argv words. One documented limitation, the same one SETENV
# and every argv word already carry: command substitution strips TRAILING
# NEWLINES from the decoded payload, so a stdin feed ending in `\n` reaches
# the child without it. NUL bytes do NOT survive either — dash/bash cannot
# hold a NUL in a variable, so `check-ignore -z` style separators arrive
# stripped; the native agent delivers stdin verbatim and is the backend for
# NUL-bearing feeds (docs/LIMITATIONS.md). Every known consumer parses
# line-oriented stdin that tolerates a missing final newline.
PROTO_VERSION=7
AGENT_FS_WORKER=0
AGENT_SELF=$0
case $AGENT_SELF in /*) ;; *) AGENT_SELF=$(pwd)/$AGENT_SELF ;; esac
if [ "${1:-}" = "--fs-worker" ]; then
  # A filesystem request's worker is this same script re-executed under
  # `setsid`, so it is its own process-group leader and a timeout/cancel's
  # group signal reaches the coreutils it spawned (mv, ln, base64, ...), not
  # only the shell that forked them. The parent owns the shared temp dir.
  AGENT_FS_WORKER=1
  shift
  TMPDIR_AGENT=${1:-}
  [ -n "$TMPDIR_AGENT" ] && [ -d "$TMPDIR_AGENT" ] || exit 2
  # The snapshot must still be the bytes the parent verified against the
  # host's digest: the worker executes whatever file it was handed, and a
  # directory another process could write to would hand it anything. The
  # digest rides as the worker's second argument; a mismatch refuses the op.
  [ "$(sha256sum -- "$0" 2>/dev/null | cut -d' ' -f1)" = "${2:-}" ] || exit 2
  shift
  shift
else
  # The private run directory holds the verified script snapshot, the worker
  # argv files and the staging pointer, so it must never live somewhere a
  # confined command can write: a shared /tmp did, and a sandboxed process
  # overwriting the snapshot ran unsandboxed on the next filesystem op. The
  # host names the directory (DSH_AGENT_RUN_DIR) — a confined resident's
  # profile mounts a private tmpfs there, which nothing else can see. An
  # unconfined resident parks under the user's state directory, which no
  # profile binds writable; /tmp is the last resort for a distro whose home
  # is not writable, and the worker's digest check above is then the fence.
  # The pid rides the dir name so the boot sweep can ask the kernel whether
  # the owner is alive instead of guessing from mtimes.
  if [ -n "${DSH_AGENT_RUN_DIR:-}" ]; then
    AGENT_RUN_ROOT=$DSH_AGENT_RUN_DIR
  else
    # The user's runtime dir (tmpfs, 0700, swept at logout) first, then the
    # state dir; whichever is created first wins, and /tmp is the last resort.
    AGENT_RUN_ROOT=
    for candidate in "${XDG_RUNTIME_DIR:-}" "${HOME:-}/.local/state"; do
      [ -n "$candidate" ] || continue
      # `mkdir -p` on a directory that already exists succeeds even where the
      # filesystem is read-only — a confined profile binds /run/user ro — and
      # the failure then surfaced from mktemp below, killing the resident's
      # handshake (the hosted substrate probe, 2026-12-16). Writability is the
      # test; the state dir or /tmp takes over when the runtime dir refuses.
      if mkdir -p -m 700 -- "$candidate/dsh-wsl" 2>/dev/null && [ -w "$candidate/dsh-wsl" ]; then
        AGENT_RUN_ROOT=$candidate/dsh-wsl
        break
      fi
    done
    [ -n "$AGENT_RUN_ROOT" ] || AGENT_RUN_ROOT=${TMPDIR:-/tmp}
  fi
  TMPDIR_AGENT=$(mktemp -d "$AGENT_RUN_ROOT/wsl-agent.$$.XXXXXX") || {
    printf 'ERR||startup|%s\n' "$(printf '%s' "cannot create the agent run directory under $AGENT_RUN_ROOT" | base64 | tr -d '\n')"
    exit 1
  }
  chmod 700 -- "$TMPDIR_AGENT" 2>/dev/null || :
fi
OUT_FILE="$TMPDIR_AGENT/out"
ERR_FILE="$TMPDIR_AGENT/err"
# FS handlers run inside the worker and need their own diagnostics scratch
# file: $ERR_FILE is the worker's captured stderr (where the host reads the
# dsh-fs line), so a coreutils diagnostic written there used to truncate and
# overwrite the structured failure another part of the same op had written.
FS_ERR_FILE="$TMPDIR_AGENT/fs.err"
: >"$FS_ERR_FILE" 2>/dev/null || :
chmod 600 -- "$FS_ERR_FILE" 2>/dev/null || :
: >"$TMPDIR_AGENT/activity" 2>/dev/null || :
chmod 600 -- "$TMPDIR_AGENT/activity" 2>/dev/null || :
# The staging path rides a file, not a variable: FS handlers run in a forked
# subshell, whose assignments never reach this shell's EXIT trap.
if [ "$AGENT_FS_WORKER" = 0 ]; then
  # The staging pointer is a file in this directory, so a stray value is
  # still refused: only an absolute path shaped like a staging dir this
  # script creates (`<dir>/.<base>.<pid>.<hex>.tmpdir`) is ever removed.
  trap 'exit_rc=$?; exit_staging=$(cat "$TMPDIR_AGENT/staging" 2>/dev/null); rm -rf -- "$TMPDIR_AGENT"; case $exit_staging in /*/.*.*.*.tmpdir) rm -rf -- "$exit_staging" ;; esac; [ -z "${WATCHDOG_PID:-}" ] || kill "$WATCHDOG_PID" 2>/dev/null; exit "$exit_rc"' EXIT
fi

# The handshake binds this process to the script bytes. FS workers re-exec a
# private snapshot of those verified bytes, never the mutable source path: a
# plugin sync that replaces or removes the script mid-session must not change
# the code a running agent executes.
WORKER_SCRIPT=$AGENT_SELF
if [ "$AGENT_FS_WORKER" = 0 ]; then
  WORKER_SCRIPT="$TMPDIR_AGENT/agent-snapshot.sh"
  if ! cp -- "$AGENT_SELF" "$WORKER_SCRIPT" 2>/dev/null; then
    printf 'ERR||startup|%s\n' "$(printf '%s' "cannot snapshot agent script" | base64 | tr -d '\n')"
    exit 1
  fi
fi

# The content identity of this script file, reported in the handshake: the
# host hashes its own shipped copy and refuses an agent whose file differs.
# cut with an explicit space: sha256sum separates hash and file with spaces,
# and the default tab delimiter would leave the whole line in the field.
if [ "$AGENT_FS_WORKER" = 0 ]; then
AGENT_DIGEST=$(sha256sum -- "$0" 2>/dev/null | cut -d' ' -f1)

# Bounded cleanup: temp dirs from agents whose host died without giving them
# an EXIT (a `wsl --shutdown`, a force-killed wsl.exe). Own pattern only. The
# pid in the name decides: a live owner keeps its dir no matter how long it
# has sat idle (the mtime rule used to delete an idle-but-alive sibling's
# dir); a dead pid's dir goes at once. Old-pattern dirs without a pid fall
# back to the mtime rule — nothing inside moved for an hour.
#
# The pid rule holds because every agent that shares this /tmp lives in the
# distro's own PID namespace. The confined write resident binds the real
# /tmp (a granted temp-area write must land where every reader reads) and
# its profile therefore passes no `--unshare-pid`: inside a namespace of its
# own it would be pid 2, `kill -0` on a sibling's pid would fail for a
# process it cannot see, and each agent would delete the other's LIVE dir.
for stale in "$AGENT_RUN_ROOT"/wsl-agent.*; do
  [ -d "$stale" ] || continue
  [ "$stale" = "$TMPDIR_AGENT" ] && continue
  stale_pid=${stale##*/wsl-agent.}
  stale_pid=${stale_pid%%.*}
  case $stale_pid in
    ''|*[!0-9]*)
      [ -z "$(find "$stale" -maxdepth 1 -mmin -60 -print -quit 2>/dev/null)" ] && rm -rf -- "$stale" 2>/dev/null
      ;;
    *)
      kill -0 "$stale_pid" 2>/dev/null || rm -rf -- "$stale" 2>/dev/null
      ;;
  esac
done

# The client lease: when the host goes silent without closing the pipe (a
# wedged relay, not a dead one — EOF exits the read loop), the agent
# terminates itself after the lease window instead of lingering with its
# temp dir. The window rides DSH_AGENT_LEASE_MS from the host's pinned
# environment, set above the host's own idle shutdown, so the lease only
# fires when the host is gone in every way that matters. A request in
# flight pauses the lease (the inflight marker) — a long command with no
# traffic is silence, not absence. Unset (an older host, a manual run)
# disables the lease: the host keeps the lifetime it always had.
LEASE_S=0
: >"$TMPDIR_AGENT/activity"
ACTIVITY_SEQ=0
case ${DSH_AGENT_LEASE_MS:-} in
  ''|*[!0-9]*) ;;
  *) if [ "$DSH_AGENT_LEASE_MS" -gt 0 ]; then
       # The lease is idle-since-last-activity, not a fixed lifetime: every
       # host frame (including PING and multi-line payloads) bumps the
       # activity token, and an in-flight request also resets the idle count.
       LEASE_S=$(( (DSH_AGENT_LEASE_MS + 999) / 1000 ))
       (
         last=$(cat "$TMPDIR_AGENT/activity" 2>/dev/null || printf 0)
         idle=0
         while :; do
           sleep 0.25 || exit 0
           kill -0 "$$" 2>/dev/null || exit 0
           current=$(cat "$TMPDIR_AGENT/activity" 2>/dev/null || printf 0)
           if [ -f "$TMPDIR_AGENT/inflight" ] || [ "$current" != "$last" ]; then
             last=$current
             idle=0
             continue
           fi
           idle=$((idle + 250))
           if [ "$idle" -ge "$DSH_AGENT_LEASE_MS" ]; then
             kill -s TERM "$$"
           fi
         done
       ) </dev/null >/dev/null 2>&1 &
       WATCHDOG_PID=$!
     fi ;;
esac
fi

# The request currently in flight, for KILL and for the exit trap.
CURRENT_PID=
CURRENT_ID=
CANCELLED=0

b64dec() {
  # `base64 -d` with GNU and BusyBox spellings; a decode failure yields empty.
  printf '%s' "$1" | base64 -d 2>/dev/null || printf '%s' "$1" | base64 --decode 2>/dev/null || :
}

# Strict decode for payloads whose emptiness would LIE: an argv word that
# fails to decode must refuse the request, not run the command with a silent
# empty word where the host sent text (an empty payload is legitimate and
# decodes fine — only malformed base64 lands here). Sets DEC on success.
b64dec_strict() {
  DEC=
  local tmp out
  tmp="${TMPDIR_AGENT:-/tmp}/.b64dec.$$.${RANDOM:-0}"
  out=
  if printf '%s' "$1" | base64 -d >"$tmp" 2>/dev/null; then
    out=$tmp
  elif printf '%s' "$1" | base64 --decode >"$tmp" 2>/dev/null; then
    out=$tmp
  else
    rm -f -- "$tmp" 2>/dev/null || :
    return 1
  fi
  local encoded
  encoded=$(base64 "$tmp" 2>/dev/null | tr -d '\n') || {
    rm -f -- "$tmp" 2>/dev/null || :
    return 1
  }
  if [ "$encoded" != "$1" ]; then
    rm -f -- "$tmp" 2>/dev/null || :
    return 1
  fi
  DEC=$(cat -- "$tmp"; printf x)
  DEC=${DEC%x}
  rm -f -- "$tmp" 2>/dev/null || :
  return 0
}

b64enc_file() {
  # `tr` strips the 76-column wraps GNU and BusyBox base64 both emit; the
  # protocol is one line per payload, so a wrapped encode would tear a large
  # RES line into protocol garbage the host would read as unknown lines.
  base64 "$1" 2>/dev/null | tr -d '\n' || base64 -- "$1" 2>/dev/null | tr -d '\n' || :
}

kill_current() {
  if [ -n "$CURRENT_PID" ]; then
    kill_request TERM "$CURRENT_PID"
  fi
}

# Signal one in-flight request, descendants included. With `setsid` (EXEC
# requests, below) the request is its own process-group leader, so the
# negative PID signals the WHOLE group — every descendant that did not make
# its own session. Without it the group does not exist, the negative-PID kill
# fails with ESRCH, and the direct kill keeps the old guarantee. A shell whose
# `kill` builtin cannot parse `-- -PID` at all also lands here.
kill_request() {
  # $1 = signal name, $2 = request PID.
  kill -s "$1" -- "-$2" 2>/dev/null || kill -s "$1" "$2" 2>/dev/null || :
}

# Signal bounded output readers and their children (dd/cat). When setsid is
# available each reader leads its own session/process group, so kill_request's
# negative-PID signal reaches the pipeline children too rather than leaving an
# orphaned dd/cat writing into OUT_FILE after the reader subshell died.
signal_readers() {
  # $1 = signal name, $2 = out_reader ('' skips), $3 = err_reader ('' skips).
  [ -z "$2" ] || kill_request "$1" "$2"
  [ -z "$3" ] || kill_request "$1" "$3"
}

# `wait` returns early when a trapped signal lands mid-wait — the USR1 cancel
# trap is armed for the agent's whole life, and it interrupts the reaps below
# even when cancel_current itself has nothing to kill. The child then stays
# in the table as a zombie under an idle agent (the soak counts them). Reap
# with retries instead: an already-reaped pid answers instantly, a live one
# blocks exactly as the first wait would have. Never wrap the dispatch wait
# on CURRENT_PID — that interruption IS the cancellation.
reap_child() {
  local p=$1 _
  for _ in 1 2 3; do
    wait "$p" 2>/dev/null
  done
}

shutdown() {
  kill_current
  exit 0
}

# Cancellation arrives as USR1, not as a frame: while a request runs this loop
# is blocked in `wait`, so a KILL line would sit in the pipe until the command
# ended and be dropped by the time it was read. The host delivers the signal
# from a second wsl.exe; the trap runs inside the interrupted wait and kills
# the request's whole group, TERM first and KILL after the timeout watcher's
# grace, so a command that ignores TERM still cannot outlive the cancel.
cancel_current() {
  [ -n "${CURRENT_PID:-}" ] || return 0
  CANCELLED=1
  cancel_pid=$CURRENT_PID
  kill_request TERM "$cancel_pid"
  # Double fork: the grace killer is orphaned to PID 1, which reaps it when it
  # exits, so it never sits in THIS shell's table as a zombie between requests
  # (the soak test counted one `Z sh` per idle cancel). It must not be `wait`ed
  # here — that would stall the next request for up to the grace — and it must
  # not be killed when a new request arrives: a cancelled command that ignores
  # TERM still needs it. The middle subshell exits at once and is reaped as
  # any synchronous subshell.
  ( ( sleep 3; kill_request KILL "$cancel_pid" ) </dev/null >/dev/null 2>&1 & ) </dev/null >/dev/null 2>&1
}

trap shutdown TERM INT HUP
trap cancel_current USR1
if [ "$AGENT_FS_WORKER" = 1 ]; then
  trap - TERM INT HUP USR1
fi

# Whether EXEC requests can run as their own session. `setsid` makes the
# request process a session AND process-group leader (pid = pgid), which is
# what lets kill_request signal the whole descendant tree; the agent's own
# shell cannot do this portably — `set -m` in a non-interactive dash has been
# observed skipping the setpgid entirely, and a kill against a PID that is
# not a group leader is a no-op. A distro without `setsid` keeps working:
# requests then run in the agent's own group and the direct-child kill of the
# pre-setsid behaviour applies.
SETSID=
if command -v setsid >/dev/null 2>&1; then
  SETSID=setsid
fi

timeout_watcher() {
  # $1 = seconds, $2 = pid, $3 = grace seconds. TERM first — the whole group,
  # so a command that ignores TERM takes its descendants with it when the
  # KILL lands; a process that ignores TERM gets KILLed after the grace, so a
  # stuck command cannot hang the request forever.
  sleep "$1"
  kill_request TERM "$2"
  # The KILL rides a detached sleeper: the foreground wait returns as soon as
  # the request's leader dies, and the caller used to cancel THIS watcher
  # right there — taking the pending KILL with it. A descendant that ignored
  # TERM (now reachable in the FS worker's own group too) would survive.
  ( sleep "${3:-3}"; kill_request KILL "$2" ) </dev/null >/dev/null 2>&1 &
}

# Capture one request's output and answer with RES. $1 = request id, $2 =
# timeout seconds ('' or 0 = none), $3 = per-stream output cap in bytes (0 or
# empty = unlimited), $4 = launch mode: `exec` runs "$@" (argv words) as the
# request process, in its own session via `setsid` when the distro has it —
# the timeout and KILL then signal the whole descendant group; `subshell` runs
# ( "$@" ) in a forked subshell, which is how the FS handlers — shell
# functions, not executables — run.
run_capture() {
  local req_id timeout_s maxout mode rc watcher_pid out_cut err_cut
  local out_fifo err_fifo out_reader err_reader spawn_out spawn_err killer_pid
  local first_err rest_fs reason_fs msg_fs leftover_staging
  local was_cancelled setenv_file setenv_val setenv_used
  req_id=$1
  timeout_s=$2
  maxout=$3
  mode=$4
  shift 4
  case $maxout in
    ''|*[!0-9]*) maxout=0 ;;
  esac
  # Strip leading zeros: `$((maxout + 1))` below reads a leading zero as an
  # octal prefix, so `00064000` became the wrong budget (and `08`/`09` would
  # be an error).
  while [ "${#maxout}" -gt 1 ] && [ "${maxout#0}" != "$maxout" ]; do maxout=${maxout#0}; done
  # A ceiling beyond 2 GiB is clamped rather than trusted. Every later use
  # does integer arithmetic on it (`$((maxout + 1))` for the reader budget,
  # `-gt "$maxout"` for the cut flags), and a value past the signed 64-bit
  # range breaks both: dash rejects the number, bash overflows it to a
  # negative byte count, and the ceiling silently stops holding (#176 item
  # 2). Eleven or more digits are certainly past the bound; ten digits are
  # compared (2147483647 is below it). The host clamps to the same bound.
  case $maxout in
    [0-9][0-9][0-9][0-9][0-9][0-9][0-9][0-9][0-9][0-9][0-9]*) maxout=2147483648 ;;
    *) if [ "$maxout" -gt 2147483648 ]; then maxout=2147483648; fi ;;
  esac
  # Unlink rather than truncate in place: a cancelled request's still-dying
  # descendant may hold an open fd to the old inode and must never write into
  # THIS request's capture. The paths stay `out`/`err` so FS workers and the
  # run-dir baseline see the exact same names once the request is running.
  rm -f -- "$OUT_FILE" "$ERR_FILE"
  # With an output budget, capture through a FIFO drained by a bounded reader:
  # a bounded number of 4 KiB blocks lands in the file, the rest is discarded,
  # so a chatty command cannot fill the distro's /tmp. `dd` writes each block
  # as it arrives (unlike `head`, whose buffered output is lost when the
  # reader is stopped), and a block or two of slack is what tells "cut" from
  # "exactly at the cap". A piped capture is still not a TTY, and the reader
  # drains rather than closing the pipe, so the command does not see SIGPIPE.
  # Without a budget (FS frames) the files are used directly, as before.
  out_fifo=
  err_fifo=
  out_reader=
  err_reader=
  spawn_out=$OUT_FILE
  spawn_err=$ERR_FILE
  if [ "$maxout" -gt 0 ]; then
    out_fifo="$TMPDIR_AGENT/out.fifo"
    err_fifo="$TMPDIR_AGENT/err.fifo"
    rm -f -- "$out_fifo" "$err_fifo"
    if mkfifo -- "$out_fifo" "$err_fifo" 2>/dev/null; then
      # Byte-exact without GNU dd's byte-count flag: BusyBox dd ignores or
      # rejects that flag and wrote nothing at all. `head -c` is byte-counted
      # on GNU and BusyBox alike, and the following `cat` keeps draining the
      # FIFO after the cut so the writer never sees SIGPIPE. `wc -c` below
      # still sees the one extra byte that marks truncation. Each reader runs
      # in its own session via setsid (fixed -c string, values passed as
      # positional arguments) so signal_readers reaches its head/cat children.
      reader_cmd='head -c "$1" >"$2" 2>/dev/null; cat >/dev/null'
      if [ -n "$SETSID" ]; then
        ( exec setsid sh -c "$reader_cmd" sh "$((maxout + 1))" "$OUT_FILE" <"$out_fifo" 2>/dev/null ) &
        out_reader=$!
        ( exec setsid sh -c "$reader_cmd" sh "$((maxout + 1))" "$ERR_FILE" <"$err_fifo" 2>/dev/null ) &
        err_reader=$!
      else
        ( head -c "$((maxout + 1))" >"$OUT_FILE" 2>/dev/null; cat >/dev/null ) <"$out_fifo" 2>/dev/null &
        out_reader=$!
        ( head -c "$((maxout + 1))" >"$ERR_FILE" 2>/dev/null; cat >/dev/null ) <"$err_fifo" 2>/dev/null &
        err_reader=$!
      fi
      spawn_out=$out_fifo
      spawn_err=$err_fifo
    else
      rm -f -- "$out_fifo" "$err_fifo"
    fi
  fi
  CURRENT_ID=$req_id
  # EXEC stdin: when the dispatch staged a payload file, the child
  # reads its bytes and sees EOF at the file's end; otherwise /dev/null keeps
  # the child off the agent's own stdin (the host pipe).
  spawn_in=/dev/null
  if [ -n "${EXEC_STDIN:-}" ]; then
    spawn_in=$EXEC_STDIN
  fi
  # The inflight marker pauses the lease watchdog for this request and
  # refreshes the temp dir's mtime for the boot sweep; removing it after the
  # answer re-arms both.
  : >"$TMPDIR_AGENT/inflight"
  CANCELLED=0
  if [ "$mode" = exec ]; then
    # Stored SETENV assignments apply to this EXEC child's environment ONLY,
    # prepended as `env -- KEY=VALUE ...` in this function's own positional
    # parameters (never exported into the resident shell's globals). Double-
    # quoted prepends preserve spaces, tabs, quotes, globs and newlines.
    # Command substitution strips EVERY trailing newline, which silently
    # shortened values against the native agent (`OsString::from_vec` keeps the
    # bytes): `FOO="a\n\n"` reached a shell child as `a`. A sentinel appended
    # inside the substitution keeps the tail, and `${var%x}` removes exactly
    # that one character (#176 item 1).
    for setenv_file in "$TMPDIR_AGENT/setenv"/*; do
      [ -f "$setenv_file" ] || continue
      setenv_val=$(cat -- "$setenv_file" 2>/dev/null; printf x)
      setenv_val=${setenv_val%x}
      set -- "${setenv_file##*/}=$setenv_val" "$@"
      setenv_used=1
    done
    if [ "${setenv_used:-0}" -ne 0 ]; then
      set -- env -- "$@"
    fi
  fi
  [ "$mode" = subshell ] && rm -f -- "$TMPDIR_AGENT/staging"
  if [ "$mode" = subshell ]; then
    if [ -n "$SETSID" ]; then
      # One argument per line: a write's content can exceed argv's limit, and
      # the job file keeps the worker re-exec free of the payload size.
      rm -f -- "$TMPDIR_AGENT/worker.args"
      : >"$TMPDIR_AGENT/worker.args"
      chmod 600 -- "$TMPDIR_AGENT/worker.args" 2>/dev/null || :
      for worker_arg in "$@"; do
        printf '%s\n' "$worker_arg" >>"$TMPDIR_AGENT/worker.args"
      done
      ( exec setsid sh "$WORKER_SCRIPT" --fs-worker "$TMPDIR_AGENT" "$AGENT_DIGEST" ) >"$spawn_out" 2>"$spawn_err" <"$spawn_in" &
    else
      ( "$@" ) >"$spawn_out" 2>"$spawn_err" <"$spawn_in" &
    fi
  elif [ -n "$SETSID" ]; then
    ( exec setsid "$@" ) >"$spawn_out" 2>"$spawn_err" <"$spawn_in" &
  else
    "$@" >"$spawn_out" 2>"$spawn_err" <"$spawn_in" &
  fi
  CURRENT_PID=$!
  # Dispatched: the child exists now, so the host may arm its execution
  # watchdog AND deliver USR1 to cancel it. Announcing earlier would race a
  # signal against CURRENT_PID and lose the cancellation.
  printf 'ACK|%s\n' "$req_id"
  watcher_pid=
  case $timeout_s in
    ''|0) ;;
    *)
      timeout_watcher "$timeout_s" "$CURRENT_PID" 3 </dev/null >/dev/null 2>&1 &
      watcher_pid=$!
      ;;
  esac
  wait "$CURRENT_PID"
  rc=$?
  was_cancelled=$CANCELLED
  # POSIX wait returns immediately when SIGUSR1 is trapped while the child is
  # still dying. Reap it for EVERY mode (EXEC as well as subshell): an unreaped
  # leader is a zombie under an idle agent, and letting it run into the next
  # request would race this request's teardown and capture files. Reap before
  # removing a subshell's staging dir so it cannot finish mkdir/rename after
  # the sweep.
  reap_child "$CURRENT_PID"
  if [ "$mode" = subshell ]; then
    leftover_staging=$(cat "$TMPDIR_AGENT/staging" 2>/dev/null)
    case $leftover_staging in
      ''|/*/.*.*.*.tmpdir) ;;
      *) leftover_staging= ;;
    esac
    if [ -n "$leftover_staging" ]; then
      rm -rf -- "$leftover_staging" 2>/dev/null || { sleep 0.05; rm -rf -- "$leftover_staging" 2>/dev/null || :; }
      rm -f -- "$TMPDIR_AGENT/staging"
    fi
  fi
  CURRENT_PID=
  CURRENT_ID=
  CANCELLED=0
  [ "$mode" = subshell ] && rm -f -- "$TMPDIR_AGENT/worker.args"
  if [ -n "$watcher_pid" ]; then
    kill "$watcher_pid" 2>/dev/null
    reap_child "$watcher_pid"
  fi
  # Wait for the bounded readers to drain what the request wrote, but not for
  # a background descendant that still holds the FIFO: after a short grace the
  # killer stops them. A normal request's readers see EOF when the command
  # exits, so the wait returns at once and the killer is cancelled — this is
  # also what gives a just-exited command's output a chance to reach the file
  # before the reader is stopped.
  if [ -n "$out_reader" ] || [ -n "$err_reader" ]; then
    (
      if [ "$was_cancelled" -ne 0 ]; then
        # Cancelled request: pipes may still be held open by surviving
        # descendants, so give in-flight bytes a brief moment to land and
        # then stop the readers (and their dd/cat groups) right away.
        i=0
        while [ "$i" -lt 40000 ]; do i=$((i+1)); done
      else
        # No child `sleep` process: the killer itself only burns a bounded
        # shell loop, so normal completion cannot reparent or leak a timer.
        i=0
        while [ "$i" -lt 800000 ]; do i=$((i+1)); done
      fi
      signal_readers TERM "$out_reader" "$err_reader"
      if [ "$was_cancelled" -ne 0 ]; then
        i=0
        while [ "$i" -lt 160000 ]; do i=$((i+1)); done
        signal_readers KILL "$out_reader" "$err_reader"
      fi
    ) </dev/null >/dev/null 2>&1 &
    killer_pid=$!
    [ -z "$out_reader" ] || reap_child "$out_reader"
    [ -z "$err_reader" ] || reap_child "$err_reader"
    kill "$killer_pid" 2>/dev/null
    reap_child "$killer_pid"
  fi
  # The cap is what keeps a chatty command from becoming a multi-gigabyte
  # base64 blob inside THIS shell's command substitution: only the first
  # $maxout bytes of each stream are encoded, and the flags tell the host
  # which streams were cut. The bounded reader kept the file within a block or
  # two of the budget, so the size check is still a sound cut signal. FS frames
  # pass 0 — their payloads are the host's own read windows, already bounded by
  # the protocol.
  out_cut=0
  err_cut=0
  # Protocol 7 FS ops answer a failure with the structured FSERR line instead
  # of a RES the host must sniff: the decision is the captured stderr's first
  # line, which the handlers pin to the dsh-fs| convention.
  if [ "$mode" = subshell ] && [ "$rc" -ne 0 ]; then
    first_err=$(head -n 1 -- "$ERR_FILE" 2>/dev/null)
    case $first_err in
      dsh-fs\|*)
        rest_fs=${first_err#dsh-fs|}
        reason_fs=${rest_fs%%|*}
        msg_fs=${rest_fs#*|}
        printf 'FSERR|%s|%s|%s\n' "$req_id" "$reason_fs" "${msg_fs:-$(printf '' | base64 | tr -d '\n')}"
        rm -f "$TMPDIR_AGENT/inflight"
        return 0
        ;;
    esac
  fi
  if [ "$maxout" -gt 0 ]; then
    [ "$(wc -c <"$OUT_FILE" 2>/dev/null || printf 0)" -gt "$maxout" ] && out_cut=1
    [ "$(wc -c <"$ERR_FILE" 2>/dev/null || printf 0)" -gt "$maxout" ] && err_cut=1
    printf 'RES|%s|%s|%s|%s|%s|%s\n' "$req_id" "$rc" \
      "$(head -c "$maxout" -- "$OUT_FILE" | base64 | tr -d '\n')" \
      "$(head -c "$maxout" -- "$ERR_FILE" | base64 | tr -d '\n')" \
      "$out_cut" "$err_cut"
  else
    printf 'RES|%s|%s|%s|%s|%s|%s\n' "$req_id" "$rc" \
      "$(b64enc_file "$OUT_FILE")" "$(b64enc_file "$ERR_FILE")" 0 0
  fi
  rm -f "$TMPDIR_AGENT/inflight"
}

# --- filesystem substrate (FS frames) -------------------------------------
#
# The model's file tools run HERE, against ext4, instead of through the 9p
# share. Every handler reports failure as `dsh-fs|<reason>|<b64 message>` on
# stderr with a nonzero exit; reasons classify the coreutils error text, which
# is why the handlers pin LC_ALL=C.

fs_fail() {
  # $1 = reason token, $2 = message. Exits 1 (the caller's RES carries it).
  # Stderr is the op's error channel; stdout stays pure payload.
  printf 'dsh-fs|%s|%s\n' "$1" "$(printf '%s' "$2" | base64 | tr -d '\n')" >&2
  exit 1
}

fs_classify() {
  # $1 = captured command stderr -> one reason token on stdout. Message
  # matching across coreutils vintages: newer gettext says "Already exists"
  # where older said "File exists".
  case $1 in
    *"No such file"*|*"not found"*) printf 'notfound' ;;
    *"Not a directory"*) printf 'notdir' ;;
    *"Permission denied"*) printf 'perm' ;;
    *"Too many levels"*|*"Too many symbolic links"*) printf 'loop' ;;
    *"File exists"*|*"Already exists"*) printf 'exists' ;;
    *) printf 'io' ;;
  esac
}

valid_mode() {
  # Strict POSIX file mode: three or four octal digits, nothing else. A mode
  # like `644; rm ...` or the five-digit `07777` used to reach chmod as a raw
  # string; reject it before anything is staged or moved.
  case $1 in
    [0-7][0-7][0-7]|[0-7][0-7][0-7][0-7]) return 0 ;;
    *) return 1 ;;
  esac
}

fs_stat() {
  # $1 = `-L` (follow) or empty (lstat), $2 = base64 path. Emits one
  # TAB-separated record: type mode size dev ino mtime ctime, produced by the
  # SAME `find -printf` directives the list walk uses — `stat`'s own %.9Y
  # rounds timestamps to microseconds where find is ns-exact, and one file
  # then carried TWO different version strings depending on which op answered
  # (a uutils distro). The host normalizes them into the version string.
  local p out ftype
  if b64dec_strict "$2"; then p=$DEC; else fs_fail protocol "malformed base64 path"; fi
  # A relative starting point spelled `-delete`, `(`, `!` or `-o` would be
  # parsed as a find expression instead of a path. Prefixing `./` pins every
  # relative operand as a path; absolute paths already start with `/`.
  case $p in /*|./*) ;; *) p=./$p ;; esac
  if [ "$1" = "-L" ]; then
    out=$(find -L "$p" -maxdepth 0 -printf '%y\t%m\t%s\t%D\t%i\t%T@\t%C@' 2>"$FS_ERR_FILE") || {
      fs_fail "$(fs_classify "$(cat "$FS_ERR_FILE")")" "$(cat "$FS_ERR_FILE")"
    }
  else
    out=$(find "$p" -maxdepth 0 -printf '%y\t%m\t%s\t%D\t%i\t%T@\t%C@' 2>"$FS_ERR_FILE") || {
      fs_fail "$(fs_classify "$(cat "$FS_ERR_FILE")")" "$(cat "$FS_ERR_FILE")"
    }
  fi
  if [ "$1" = "-L" ]; then
    # `find -L` reports a link it cannot resolve (dangling) as the link
    # itself; the `stat -L` this op replaces failed on it with ENOENT, and
    # the peer's probe is null for exactly that — so refuse the same way.
    if [ "$(printf '%s' "$out" | cut -f1)" = l ]; then
      fs_fail notfound "cannot stat \"$p\": the link does not resolve"
    fi
  fi
  printf '%s\n' "$out"
}

fs_list() {
  # $1 = base64 directory. One `find` pass, NUL-delimited records of
  # `type size dev ino mtime ctime path`. No `-L`: the type is the entry's own
  # (lstat), so a symlink is VISIBLE as `l` and the host resolves its target's
  # stat and identity with one follow-up per link — the peer lists follow-stats
  # but has to know which entries are links all the same. Names are safe inside
  # records (records split on NUL, names taken after the 6th TAB).
  local d err rc
  if b64dec_strict "$1"; then d=$DEC; else fs_fail protocol "malformed base64 path"; fi
  # The LIST TARGET follows symlinks, like every read path: `find` does not
  # traverse its starting point, so a symlink-to-directory used to list EMPTY
  # with exit 0 - a silent wrong answer where the peer's readdir answers with
  # the target's children. Resolve first, then enumerate; the entries keep
  # their own (lstat) types. `-e` without `-L` matches the native agent's
  # canonicalize: every component resolves physically and must exist, and a
  # missing target fails with its real reason instead of yielding a lexical
  # path. `realpath -L` resolved `..` before following links, a different
  # identity for paths reached through a symlinked parent.
  d=$(realpath -e -- "$d" 2>"$FS_ERR_FILE") || {
    err=$(cat "$FS_ERR_FILE")
    fs_fail "$(fs_classify "$err")" "$err"
  }
  case $d in /*|./*) ;; *) d=./$d ;; esac
  find "$d" -mindepth 1 -maxdepth 1 -printf '%y\t%s\t%D\t%i\t%T@\t%C@\t%p\0' 2>"$FS_ERR_FILE"
  rc=$?
  if [ "$rc" -ne 0 ]; then
    err=$(cat "$FS_ERR_FILE")
    # An entry that appeared and vanished again between the directory read
    # and its own stat is not a failed listing: `find` names it on stderr and
    # exits 1, while the directory itself never went away and every other
    # entry is already in the records written. That one diagnostic, and only
    # it, is tolerated — and only while the directory is still there.
    if [ -n "$err" ] && [ -d "$d" ] && ! printf '%s\n' "$err" | grep -v ': No such file or directory$' | grep -q .; then
      :
    else
      fs_fail "$(fs_classify "$err")" "$err"
    fi
  fi
}

fs_realpath() {
  # $1 = base64 path. The distro-side identity: the strict realpath, and on
  # ENOENT ONLY the nearest existing ancestor with the missing suffix appended
  # — fsio's `resolveLocalTarget` walk and the native resolve_path. Fail closed
  # on EACCES/ELOOP/ENOTDIR and every non-ENOENT error (both on the full path
  # and on any ancestor along the walk) with its real reason token.
  local p anc r suffix err reason
  if b64dec_strict "$1"; then p=$DEC; else fs_fail protocol "malformed base64 path"; fi
  [ -n "$p" ] || fs_fail notfound "cannot resolve empty path"
  if r=$(realpath -e -- "$p" 2>&1); then
    printf '%s' "$r"
    return 0
  fi
  reason=$(fs_classify "$r")
  [ "$reason" = "notfound" ] || fs_fail "$reason" "$r"
  rest=$p
  while [ -n "$rest" ]; do
    part=${rest%%/*}
    [ "$part" != ".." ] || fs_fail notfound "cannot resolve \"$p\": parent traversal crosses a missing directory"
    if [ "$rest" = "$part" ]; then rest=; else rest=${rest#*/}; fi
  done
  anc=$(dirname -- "$p")
  while : ; do
    if r=$(realpath -e -- "$anc" 2>&1); then
      suffix=${p#"$anc"}
      case $suffix in
        # Mirrors fsio's segment check: a `..` SEGMENT inside the missing
        # suffix is a traversal across a missing directory, refused rather
        # than joined. A name that merely contains two dots (`foo..bar.txt`)
        # is an ordinary name.
        *) rest=${suffix#/}
           while [ -n "$rest" ]; do
             part=${rest%%/*}
             [ "$part" != ".." ] || fs_fail notfound "cannot resolve \"$p\": parent traversal crosses a missing directory"
             if [ "$rest" = "$part" ]; then rest=; else rest=${rest#*/}; fi
           done
           ;;
      esac
      printf '%s' "$r$suffix"
      return 0
    fi
    reason=$(fs_classify "$r")
    [ "$reason" = "notfound" ] || fs_fail "$reason" "$r"
    err=$(dirname -- "$anc")
    [ "$err" = "$anc" ] && break
    anc=$err
  done
  fs_fail notfound "cannot resolve \"$p\""
}

fs_read() {
  # $1 = base64 path, $2 = base64 byte offset, $3 = base64 max bytes, and an
  # optional $4 = `regular` hint from the host's speculative first window: a
  # FIFO or device node is refused before any open. The window is the bound:
  # at most $3 bytes leave the distro per request; the host loops. The
  # remainder is STREAMED through the pipe, never staged — staging copied the
  # whole tail to a temp file once per window, which made a full read of a
  # large file quadratic in the file's own size.
  local p offset max err regular dd_rc
  if b64dec_strict "$1"; then p=$DEC; else fs_fail protocol "malformed base64 path"; fi
  if b64dec_strict "$2"; then offset=$DEC; else fs_fail protocol "malformed base64 offset"; fi
  if b64dec_strict "$3"; then max=$DEC; else fs_fail protocol "malformed base64 max"; fi
  if b64dec_strict "${4:-}"; then regular=$DEC; else fs_fail protocol "malformed base64 regular"; fi
  # A malformed window is a protocol-class failure, not an empty answer: the
  # host always sends numerics, so anything else is a frame worth refusing.
  case $offset in ''|*[!0-9]*) fs_fail protocol "fs read: offset is not a number";; esac
  case $max in ''|*[!0-9]*) fs_fail protocol "fs read: max is not a number";; esac
  [ "$max" -gt 0 ] || fs_fail protocol "fs read: max must be positive, got $max"
  if [ "$regular" = "regular" ] && [ ! -f "$p" ]; then
    fs_fail io "cannot read \"$p\": not a regular file"
  fi
  if [ "$regular" = "regular" ]; then
    # The check above refuses a storable non-regular target before any open,
    # but the type can change under the name between that check and the
    # reader's own open — and a FIFO open blocks a worker until a writer
    # shows up, which is exactly the hang the hint exists to prevent. The
    # hinted window therefore copies through dd with a non-blocking open: it
    # cannot hang on the swap (a FIFO answers EAGAIN, classified as the io
    # failure it is), and a regular file neither notices the flag nor reads
    # differently under it — a short copy is the same EOF signal the tail
    # path gave. BusyBox dd has no iflag; the shell agent already needs GNU
    # findutils for the walk (see LIMITATIONS), so GNU coreutils is the same
    # baseline. Without the hint the historical streaming read stays: the
    # host only sends that road after its own stat confirmed a regular file.
    : >"$FS_ERR_FILE"
    dd if="$p" bs="$max" skip="$offset" count="$max" iflag=nonblock,count_bytes,skip_bytes status=none 2>"$FS_ERR_FILE"
    dd_rc=$?
    if [ -s "$FS_ERR_FILE" ]; then
      err=$(cat "$FS_ERR_FILE")
      fs_fail "$(fs_classify "$err")" "$err"
    fi
    # GNU dd fails the non-blocking open of a writerless FIFO; some dd builds
    # (uutils, BusyBox variants) instead return 0 with no bytes, which used to
    # look like a legitimate empty file. Judge the path after the copy too:
    # if it still names a non-regular entry the hinted read must fail closed
    # rather than report an empty success (the native agent checks the opened
    # fd's metadata and refuses the same swap).
    if [ "$dd_rc" -ne 0 ] || { { [ -e "$p" ] || [ -L "$p" ]; } && [ ! -f "$p" ]; }; then
      if [ -n "${err:-}" ]; then
        fs_fail "$(fs_classify "$err")" "$err"
      fi
      fs_fail io "cannot read \"$p\": not a regular file"
    fi
    return 0
  fi
  : >"$FS_ERR_FILE"
  tail -c +"$(( offset + 1 ))" -- "$p" 2>"$FS_ERR_FILE" | head -c "$max" -- 2>/dev/null
  if [ -s "$FS_ERR_FILE" ]; then
    err=$(cat "$FS_ERR_FILE")
    fs_fail "$(fs_classify "$err")" "$err"
  fi
}

norm_time() {
  # `seconds.fraction` in the host's 19-digit spelling: the fraction padded to
  # nine digits (truncated beyond), whole seconds padded when the distro's
  # stat has no fraction at all. This is what the host's `nanoseconds()`
  # produces from fs_stat's directives, so the strings compare equal.
  local s=${1%%.*} f=${1#*.}
  if [ "$f" = "$1" ]; then
    f=""
  fi
  while [ ${#f} -lt 9 ]; do
    f="${f}0"
  done
  printf '%s%.9s' "$s" "$f"
}

fs_version() {
  # One path's version string from the SAME producer the stat and list ops
  # use (`find -printf`), joined the way the host joins a stat record's five
  # ingredients. Empty output (non-zero) means the path is gone.
  local out dev ino size mtime ctime p
  p=$1
  case $p in /*|./*) ;; *) p=./$p ;; esac
  out=$(find "$p" -maxdepth 0 -printf '%D\t%i\t%s\t%T@\t%C@' 2>/dev/null) || return 1
  dev=$(printf '%s' "$out" | cut -f1)
  ino=$(printf '%s' "$out" | cut -f2)
  size=$(printf '%s' "$out" | cut -f3)
  mtime=$(printf '%s' "$out" | cut -f4)
  ctime=$(printf '%s' "$out" | cut -f5)
  printf '%s:%s:%s:%s:%s' "$dev" "$ino" "$size" "$(norm_time "$mtime")" "$(norm_time "$ctime")"
}

drop_staging() {
  # Remove the current write's staging dir and forget it, so the EXIT trap
  # never re-removes (or, worse, removes a newer write's staging) after it.
  rm -rf -- "$staging"
  rm -f -- "$TMPDIR_AGENT/staging"
}

# The first 64 BYTES of a name, cut on a UTF-8 character boundary — the
# native agent's STAGING_BASE_BYTES, so both agents name and sweep a long
# file's staging dir the same way (and never exceed NAME_MAX).
staging_base() {
  local full b b65 next last
  full=$1
  b=$(printf '%s' "$full" | LC_ALL=C cut -c1-64)
  b65=$(printf '%s' "$full" | LC_ALL=C cut -c1-65)
  [ "$b65" = "$b" ] && { printf '%s' "$full"; return 0; }
  next=$(printf '%s' "$b65" | LC_ALL=C tail -c 1 | od -An -tu1 | tr -d ' \n')
  case $next in
    ''|*[!0-9]*) ;;
    *)
      if [ "$next" -ge 128 ] && [ "$next" -lt 192 ]; then
        # The 64-byte cut landed mid-character (byte 65 is a UTF-8 continuation
        # byte 10xxxxxx): drop trailing continuation bytes and their lead byte.
        while :; do
          last=$(printf '%s' "$b" | LC_ALL=C tail -c 1 | od -An -tu1 | tr -d ' \n')
          case $last in ''|*[!0-9]*) break ;; esac
          [ "$last" -ge 128 ] && [ "$last" -lt 192 ] || break
          b=${b%?}
        done
        last=$(printf '%s' "$b" | LC_ALL=C tail -c 1 | od -An -tu1 | tr -d ' \n')
        case $last in ''|*[!0-9]*) ;; *) [ "$last" -ge 192 ] && b=${b%?} ;; esac
      fi
      ;;
  esac
  printf '%s' "$b"
}

sweep_staging() {
  # $1 = directory, $2 = base name. Remove this directory's leftover staging
  # dirs whose creating agent is gone — the PID rides the name, and a process
  # that is not running cannot clean up after its own KILL. A live PID keeps
  # its dir (the safe direction, PID reuse included).
  local d pid
  for d in "$1/.$2."*.*.tmpdir; do
    [ -d "$d" ] || continue
    pid=${d#"$1/.$2."}
    pid=${pid%%.*}
    case $pid in
      ''|*[!0-9]*) continue ;;
    esac
    kill -0 "$pid" 2>/dev/null || rm -rf -- "$d"
  done
}

fs_write() {
  # $1 = base64 path, $2 = base64 mode (`-` keeps none), $3 = base64
  # `replace` or `no-replace`, $4 = expected version (`-` for none) — the
  # version string this write was based on, re-verified before the rename;
  # a later concurrent write can still be overwritten — and $5 =
  # content STILL base64. Mirrors fsio's POSIX publication: a private 0700
  # sibling staging dir, a 0600 temp, fsync, chmod, then an atomic rename — or
  # a hard link that refuses to replace for guarded creates.
  local path mode publish expected dir base staging tmp u err version create_oct mask final_mode
  if b64dec_strict "$1"; then path=$DEC; else fs_fail protocol "malformed base64 path"; fi
  if b64dec_strict "$2"; then mode=$DEC; else fs_fail protocol "malformed base64 mode"; fi
  if b64dec_strict "$3"; then publish=$DEC; else fs_fail protocol "malformed base64 publish"; fi
  if b64dec_strict "$4"; then expected=$DEC; else fs_fail protocol "malformed base64 expected"; fi
  dir=$(dirname -- "$path")
  base=$(basename -- "$path")
  [ -n "$base" ] && [ "$base" != "/" ] || fs_fail notfound "empty file name"
  final_mode=""
  if [ "$mode" != "-" ]; then
    case $mode in
      c*)
        create_oct=${mode#c}
        case $create_oct in
          [0-7][0-7][0-7]|0[0-7][0-7][0-7]) ;;
          *) fs_fail io "cannot write \"$path\": invalid mode \"$mode\"" ;;
        esac
        mask=$(umask)
        case $mask in
          *[!0-7]*|"") mask=077 ;;
        esac
        final_mode=$(printf '%03o' $(( 0$create_oct & ~0$mask & 0777 )))
        ;;
      *)
        if ! valid_mode "$mode"; then
          fs_fail io "cannot write \"$path\": invalid mode \"$mode\""
        fi
        final_mode=$mode
        ;;
    esac
  fi
  # Leftover staging dirs from a KILLed write (a KILL cannot be trapped) would
  # sit in the target's directory forever and show up in listings. The creating
  # agent's PID rides the name: one whose process is gone is an orphan, so
  # sweep it before staging this write.
  sweep_staging "$dir" "$(staging_base "$base")"
  if [ ! -d "$dir" ]; then
    # Deliberately NO `mkdir -p`: a typo'd parent chain must refuse (the peer's
    # Node-fs publication fails ENOENT there), not materialize silently. An
    # existing directory after a failed mkdir is a concurrent creator, not an
    # error.
    mkdir -- "$dir" 2>"$FS_ERR_FILE" || {
      err=$(cat "$FS_ERR_FILE")
      [ -d "$dir" ] || fs_fail "$(fs_classify "$err")" "$err"
    }
  fi
  u=$(head -c 8 /dev/urandom 2>/dev/null | od -An -tx1 | tr -d ' \n')
  staging="$dir/.$(staging_base "$base").$$.${u:-0}.tmpdir"
  printf '%s' "$staging" >"$TMPDIR_AGENT/staging"
  mkdir -- "$staging" 2>"$FS_ERR_FILE" || {
    # A read-only bind names itself here — the kernel refusing what the policy
    # granted — so the real stderr travels, not a paraphrase of it.
    err=$(cat "$FS_ERR_FILE")
    rm -f -- "$TMPDIR_AGENT/staging"
    fs_fail "$(fs_classify "$err")" "$err"
  }
  chmod 700 -- "$staging" 2>/dev/null
  # A short private temp name inside the staging dir: `<base>.tmp` exceeded
  # NAME_MAX for a 252-255 byte file name and the write failed with
  # ENAMETOOLONG before any content landed.
  tmp=$(mktemp "$staging/tmp.XXXXXX" 2>/dev/null) || {
    drop_staging
    fs_fail io "cannot stage content"
  }
  chmod 600 -- "$tmp" 2>/dev/null || :
  # Decode straight to the file: the base64 text is the one form that crosses
  # a shell variable without a NUL-byte or quoting hazard.
  printf '%s' "$5" | base64 -d >"$tmp" 2>/dev/null || {
    drop_staging
    fs_fail io "cannot stage content"
  }
  chmod 600 -- "$tmp"
  sync -f -- "$tmp" 2>/dev/null || :
  if [ -n "$final_mode" ]; then
    chmod "$final_mode" -- "$tmp" 2>"$FS_ERR_FILE" || {
      err=$(cat "$FS_ERR_FILE")
      drop_staging
      fs_fail io "$err"
    }
  fi
  if [ "$publish" = "replace" ] && [ -n "$expected" ] && [ "$expected" != "-" ]; then
    # The version the overwrite/edit was based on is re-verified HERE — one
    # syscall before the rename, where the host's round-trip-wide window was.
    # The producer is fs_stat's own stat directives, so this comparison never
    # trips the stat/find skew a list-derived version would.
    version=$(fs_version "$path")
    if [ "$version" != "$expected" ]; then
      drop_staging
      if [ -n "$version" ]; then
        fs_fail stale "cannot write \"$path\": file changed since it was read"
      fi
      fs_fail stale "cannot write \"$path\": file no longer exists"
    fi
  fi
  if [ "$publish" = "no-replace" ]; then
    # Coreutils `ln` resolves an existing DIRECTORY destination (linking beside
    # it) where the peer's link(2) refuses any existing path, so the existence
    # guard is checked before the call and the landing spot verified after it.
    if [ -e "$path" ] || [ -L "$path" ]; then
      drop_staging
      fs_fail exists "cannot write \"$path\": it already exists"
    fi
    ln -- "$tmp" "$path" 2>"$FS_ERR_FILE" || {
      err=$(cat "$FS_ERR_FILE")
      drop_staging
      # A concurrent creator wins the race; classify by what is on disk now.
      if [ -e "$path" ] || [ -L "$path" ]; then
        fs_fail exists "$err"
      fi
      fs_fail "$(fs_classify "$err")" "$err"
    }
    if ! [ "$tmp" -ef "$path" ]; then
      # ln linked BESIDE the target (a directory appeared under us): undo the
      # stray link and refuse, the guarded create did not publish.
      rm -f -- "$path/${tmp##*/}"
      drop_staging
      fs_fail exists "cannot write \"$path\": it was created concurrently"
    fi
  else
    # Refuse a real directory target before renaming: plain `mv -f` moves $tmp
    # INSIDE a directory (or a directory a symlink points into) and returns 0,
    # reporting success while replacing nothing. `mv -T` treats the target as
    # a file so a symlink-to-directory is replaced AT the link itself (never
    # descended into, and the pre-existing target is never removed first),
    # matching the native agent's rename(2). A real directory refuses with
    # `io` (FS_IO_ERROR), the same reason the native rename EISDIR produces.
    if [ -d "$path" ] && [ ! -L "$path" ]; then
      drop_staging
      fs_fail io "cannot write \"$path\": is a directory"
    fi
    mv -fT -- "$tmp" "$path" 2>"$FS_ERR_FILE" || {
      err=$(cat "$FS_ERR_FILE")
      drop_staging
      fs_fail "$(fs_classify "$err")" "$err"
    }
  fi
  # The published name is only as durable as its directory entry: fsync the
  # containing directory too, so a power loss cannot lose the rename that the
  # file sync already made safe. Best effort — sync builds without -d and
  # filesystems that refuse a directory fsync keep the peer's own promise.
  sync -d -- "$(dirname -- "$path")" 2>/dev/null || :
  drop_staging
}

fs_delete() {
  # $1 = base64 path, $2 = base64 expected version (`-` for none). The peer's
  # requireFile dialect: a vanished file is a stale guard, a non-regular
  # target its own refusal, a version mismatch stale. One regular file comes
  # off the disk; the host holds the diff basis it read beforehand.
  local path expected version err
  if b64dec_strict "$1"; then path=$DEC; else fs_fail protocol "malformed base64 path"; fi
  if b64dec_strict "$2"; then expected=$DEC; else fs_fail protocol "malformed base64 expected"; fi
  LC_ALL=C
  export LC_ALL=C
  [ -n "$path" ] && [ "$path" != "/" ] || fs_fail notfound "empty file name"
  if [ ! -e "$path" ] && [ ! -L "$path" ]; then
    fs_fail stale "cannot delete \"$path\": file changed since it was read"
  fi
  if [ -d "$path" ] && [ ! -L "$path" ]; then
    fs_fail notdir "cannot delete \"$path\": not a regular file"
  fi
  if [ "$expected" != "-" ]; then
    version=$(fs_version "$path")
    if [ "$version" != "$expected" ]; then
      fs_fail stale "cannot delete \"$path\": file changed since it was read"
    fi
  fi
  rm -f -- "$path" 2>"$FS_ERR_FILE" || {
    err=$(cat "$FS_ERR_FILE")
    fs_fail "$(fs_classify "$err")" "$err"
  }
  sync -d -- "$(dirname -- "$path")" 2>/dev/null || :
}

fs_move() {
  # $1 = base64 source, $2 = base64 destination, $3 = base64 destination mode
  # (`-` keeps the source's own permissions), $4 = base64 destination
  # publish (`no-replace` for a guarded create, anything else = `replace`),
  # $5 = base64 source expected version (`-` for none), $6 = base64
  # destination expected version (`-` for none). The peer's moveFile shape:
  # the source passes requireFile, the destination passes writeTarget, and
  # the move itself is the kernel's — `mv` renames inside one filesystem
  # (the inode, its other links and a symlink's own identity survive, the
  # native agent's rename_move semantics) and copies across one — then the
  # requested mode lands on the destination. The stdout carries the
  # destination's fresh stat record (the host turns it into the outcome's
  # version) and — when the source survived a published destination — one
  # SRCFAIL|<reason>|<b64 message> line: the two effects are separate, and
  # the peer's `sourceDeleted=false` shape must stay observable.
  local src dst mode guard sexp dexp dbase err version src_err dst_before dst_now same_file
  if b64dec_strict "$1"; then src=$DEC; else fs_fail protocol "malformed base64 source"; fi
  if b64dec_strict "$2"; then dst=$DEC; else fs_fail protocol "malformed base64 destination"; fi
  if b64dec_strict "$3"; then mode=$DEC; else fs_fail protocol "malformed base64 mode"; fi
  if b64dec_strict "$4"; then guard=$DEC; else fs_fail protocol "malformed base64 guard"; fi
  if b64dec_strict "$5"; then sexp=$DEC; else fs_fail protocol "malformed base64 source expected"; fi
  if b64dec_strict "$6"; then dexp=$DEC; else fs_fail protocol "malformed base64 destination expected"; fi
  LC_ALL=C
  export LC_ALL=C
  dbase=$(basename -- "$dst")
  [ -n "$dbase" ] && [ "$dbase" != "/" ] || fs_fail notfound "empty file name"
  if [ "$mode" != "-" ] && ! valid_mode "$mode"; then
    fs_fail io "cannot move \"$src\" to \"$dst\": invalid mode \"$mode\""
  fi
  # Source: requireFile's dialect. A directory is refused unless it is a
  # symlink — the link itself is the move's subject, never its target, and
  # `mv` carries it without following.
  if [ ! -e "$src" ] && [ ! -L "$src" ]; then
    fs_fail stale "cannot move \"$src\": file changed since it was read"
  fi
  if [ -d "$src" ] && [ ! -L "$src" ]; then
    fs_fail notdir "cannot move \"$src\": not a regular file"
  fi
  if [ "$sexp" != "-" ]; then
    version=$(fs_version "$src")
    if [ "$version" != "$sexp" ]; then
      fs_fail stale "cannot move \"$src\": file changed since it was read"
    fi
  fi
  # Destination: writeTarget's dialect, on whatever the disk holds now.
  if [ -e "$dst" ] || [ -L "$dst" ]; then
    if [ -d "$dst" ] && [ ! -L "$dst" ]; then
      fs_fail notdir "cannot move \"$src\" to \"$dst\": not a regular file"
    fi
    if [ "$dexp" != "-" ]; then
      version=$(fs_version "$dst")
      if [ "$version" != "$dexp" ]; then
        fs_fail stale "cannot move \"$src\" to \"$dst\": file changed since it was read"
      fi
    fi
  else
    if [ "$dexp" != "-" ]; then
      fs_fail stale "cannot move \"$src\" to \"$dst\": file no longer exists"
    fi
  fi
  # What the destination looked like before the move, so a failed `mv` can
  # tell "published, then the source unlink failed" (the SRCFAIL shape) from
  # "never touched" — a pre-existing destination keeps its version.
  dst_before=
  if [ -e "$dst" ] || [ -L "$dst" ]; then
    dst_before=$(fs_version "$dst")
  fi
  # `mv` reads a destination that resolves to a directory as "move inside
  # it" — but only a symlink can resolve that way here (real directories
  # were refused above), and rename(2) would replace the link's own name.
  # A guarded create refuses the existing name outright; a replace removes
  # the link first so `mv` sees a plain missing destination. The window is
  # the same check-then-act gap every guard here already accepts.
  if [ -L "$dst" ] && [ -d "$dst" ]; then
    if [ "$guard" = "no-replace" ]; then
      fs_fail exists "cannot move \"$src\" to \"$dst\": it already exists"
    fi
    rm -f -- "$dst" 2>"$FS_ERR_FILE" || {
      err=$(cat "$FS_ERR_FILE")
      fs_fail "$(fs_classify "$err")" "$err"
    }
  fi
  src_err=
  same_file=0
  # Publish: the kernel's own move. `mv -n` for a guarded create declines a
  # destination that appeared since the check — where the platform's mv lacks
  # an atomic no-clobber, the post-check on the surviving source still
  # catches it — and `mv -f` for a replace. A non-zero exit is classified; a
  # cross-device copy that already published the destination and then failed
  # to unlink the source falls through to the SRCFAIL record instead.
  if [ "$guard" = "no-replace" ]; then
    if ! mv -n -- "$src" "$dst" 2>"$FS_ERR_FILE"; then
      err=$(cat "$FS_ERR_FILE")
      dst_now=$(fs_version "$dst")
      if [ -n "$dst_now" ] && [ "$dst_now" != "$dst_before" ]; then
        src_err=$err
      else
        fs_fail "$(fs_classify "$err")" "$err"
      fi
    elif [ -e "$src" ] || [ -L "$src" ]; then
      fs_fail exists "cannot move \"$src\" to \"$dst\": it already exists"
    fi
  elif [ "$src" -ef "$dst" ] 2>/dev/null; then
    # Replace onto the same file: rename(2) is a successful no-op (the
    # native agent's rename_move answers Ok the same way), where `mv`
    # would refuse "are the same file". A no-replace guard still refuses
    # above, matching RENAME_NOREPLACE's EEXIST. The source legitimately
    # survives — it IS the destination — so no SRCFAIL may follow.
    same_file=1
  elif mv -f -- "$src" "$dst" 2>"$FS_ERR_FILE"; then
    :
  else
    err=$(cat "$FS_ERR_FILE")
    dst_now=$(fs_version "$dst")
    if [ -n "$dst_now" ] && [ "$dst_now" != "$dst_before" ]; then
      src_err=$err
    else
      fs_fail "$(fs_classify "$err")" "$err"
    fi
  fi
  if [ "$mode" != "-" ] && [ ! -L "$dst" ]; then
    # Best effort, the native agent's own posture on its rename path (it
    # ignores set_permissions' result): the move already happened, so a
    # refused chmod must not report a failed move. Never chmod a symlink:
    # chmod follows the link and would re-permission an unrelated target
    # (the native agent's lstat guard skips symlinks the same way).
    chmod "$mode" -- "$dst" 2>/dev/null || :
  fi
  # The published name is only as durable as its directory entries: fsync
  # both containing directories (on one filesystem they are usually one).
  sync -d -- "$(dirname -- "$dst")" 2>/dev/null || :
  [ "$(dirname -- "$src")" = "$(dirname -- "$dst")" ] || sync -d -- "$(dirname -- "$src")" 2>/dev/null || :
  # The destination's fresh identity (lstat, so a moved symlink — including a
  # dangling one — reports the link's own metadata rather than failing with
  # notfound after the move already committed), then the source's fate.
  fs_stat "" "$(printf '%s' "$dst" | base64 | tr -d '\n')"
  if [ "$same_file" != 1 ]; then
    if [ -e "$src" ] || [ -L "$src" ]; then
      [ -n "$src_err" ] || src_err="the source could not be removed"
      printf 'SRCFAIL|%s|%s\n' "$(fs_classify "$src_err")" "$(printf '%s' "$src_err" | base64 | tr -d '\n')"
    fi
  fi
}

fs_batch_runner() {
  # $1 = the flat batch record the FSB case assembled: op|nargs|arg…repeated.
  # Every element is pipe-free (base64 alphabet, plain op names), so the
  # walk below splits exactly. Each op runs in a subshell with its own
  # capture files; the record stream lands on stdout (run_capture's OUT_FILE,
  # which becomes the batch's single RES payload).
  local batch op nargs rest arg n i first_err reason msg
  batch=$1
  LC_ALL=C
  export LC_ALL=C
  i=0
  while [ -n "$batch" ]; do
    i=$((i + 1))
    op=${batch%%|*}
    case $batch in
      *\|*) rest=${batch#*|} ;;
      *) rest= ;;
    esac
    nargs=${rest%%|*}
    case $rest in
      *\|*) rest=${rest#*|} ;;
      *) rest= ;;
    esac
    case $nargs in
      ''|*[!0-9]*) nargs=0 ;;
    esac
    set --
    n=0
    while [ "$n" -lt "$nargs" ]; do
      arg=${rest%%|*}
      case $rest in
        *\|*) rest=${rest#*|} ;;
        *) rest= ;;
      esac
      n=$((n + 1))
      set -- "$@" "$arg"
    done
    # What remains belongs to the NEXT op record; keep it before the error
    # parsing below reuses `rest`.
    batch=$rest
    opout="$TMPDIR_AGENT/b.$i.out"
    operr="$TMPDIR_AGENT/b.$i.err"
    if ( fs_dispatch "$op" "$@" ) >"$opout" 2>"$operr"; then
      printf 'OK %s|%s\n' "$i" "$(b64enc_file "$opout")" >>"$TMPDIR_AGENT/b.res"
    else
      first_err=$(head -n 1 -- "$operr" 2>/dev/null)
      case $first_err in
        dsh-fs\|*)
          rest=${first_err#dsh-fs|}
          reason=${rest%%|*}
          msg=${rest#*|}
          printf 'BAD %s|%s|%s\n' "$i" "$reason" "${msg:-$(printf '' | base64 | tr -d '\n')}" >>"$TMPDIR_AGENT/b.res"
          ;;
        *)
          printf 'BAD %s|io|%s\n' "$i" "$(printf '%s' "$first_err" | base64 | tr -d '\n')" >>"$TMPDIR_AGENT/b.res"
          ;;
      esac
    fi
    rm -f -- "$opout" "$operr"
  done
  cat -- "$TMPDIR_AGENT/b.res"
}

fs_dispatch() {
  # $1 = op, $2.. = raw base64 arguments (handlers decode what they need to
  # treat as a path; write's content stays base64 until it hits the file).
  local op
  op=$1
  shift
  LC_ALL=C
  export LC_ALL=C
  case $op in
    stat)     fs_stat -L "$1" ;;
    lstat)    fs_stat "" "$1" ;;
    list)     fs_list "$1" ;;
    realpath) fs_realpath "$1" ;;
    read)     fs_read "$1" "$2" "$3" "${4:-}" ;;
    write)    fs_write "$1" "$2" "$3" "$4" "$5" ;;
    delete)   fs_delete "$1" "$2" ;;
    move)     fs_move "$1" "$2" "$3" "$4" "$5" "$6" ;;
    # A host/agent contract breach is an I/O-class failure, not a file that
    # was not found: the mapped reason reads FS_IO_ERROR host-side.
    *)        fs_fail protocol "unknown fs op" ;;
  esac
}

if [ "$AGENT_FS_WORKER" = 1 ]; then
  set --
  while IFS= read -r worker_arg; do
    set -- "$@" "$worker_arg"
  done <"$TMPDIR_AGENT/worker.args"
  worker_fn=${1:-}
  [ "$#" -gt 0 ] && shift
  case $worker_fn in
    fs_dispatch|fs_batch_runner) "$worker_fn" "$@" ;;
    *) exit 2 ;;
  esac
  exit $?
fi

printf 'HELLO|wsl-agent|%s|%s|%s|%s\n' "$PROTO_VERSION" "$AGENT_DIGEST" "$$" batch

while IFS= read -r line; do
  ACTIVITY_SEQ=$((ACTIVITY_SEQ + 1))
  printf '%s\n' "$ACTIVITY_SEQ" >"$TMPDIR_AGENT/activity"
  case $line in
    PING)
      printf 'PONG\n'
      ;;
    SHUTDOWN)
      shutdown
      ;;
    KILL\|*)
      kill_id=${line#KILL|}
      if [ "$kill_id" = "$CURRENT_ID" ]; then
        kill_current
      fi
      ;;
    SETENV\|*)
      rest=${line#SETENV|}
      key=${rest%%|*}
      b64=${rest#*|}
      # Stored for later EXEC children only (never exported into THIS shell),
      # so the key must be a POSIX identifier and not a shell-reserved name
      # that would rewrite child shell parsing or option state. The native
      # agent enforces the same key rules in is_setenv_key.
      case $key in
        ""|[0-9]*|*[!A-Za-z0-9_]*)
          printf 'ERR||protocol|%s\n' "$(printf '%s' "SETENV key is not a POSIX identifier" | base64 | tr -d '\n')"
          continue
          ;;
        IFS|PWD|OLDPWD|SHELLOPTS|BASHOPTS)
          printf 'ERR||protocol|%s\n' "$(printf '%s' "SETENV key is a reserved shell variable" | base64 | tr -d '\n')"
          continue
          ;;
      esac
      # Decode straight to a file so NUL bytes are REFUSED before command
      # substitution could silently strip them. A payload that does not decode
      # is refused outright — storing an empty value would lie about what the
      # host sent (the native agent answers the same protocol error). Values
      # still shed trailing newlines when read back into the child argv via
      # command substitution, the documented SETENV limitation.
      setenv_tmp="$TMPDIR_AGENT/setenv.value"
      if ! { printf '%s' "$b64" | base64 -d >"$setenv_tmp" 2>/dev/null || printf '%s' "$b64" | base64 --decode >"$setenv_tmp" 2>/dev/null; }; then
        rm -f -- "$setenv_tmp"
        printf 'ERR||protocol|%s\n' "$(printf '%s' "SETENV value failed to decode" | base64 | tr -d '\n')"
        continue
      fi
      if [ "$(LC_ALL=C tr -cd '\000' <"$setenv_tmp" 2>/dev/null | wc -c | tr -d ' \t')" != "0" ]; then
        rm -f -- "$setenv_tmp"
        printf 'ERR||protocol|%s\n' "$(printf '%s' "SETENV value must not contain NUL" | base64 | tr -d '\n')"
        continue
      fi
      if ! mkdir -p -m 700 -- "$TMPDIR_AGENT/setenv" 2>/dev/null || ! mv -fT -- "$setenv_tmp" "$TMPDIR_AGENT/setenv/$key" 2>/dev/null; then
        rm -f -- "$setenv_tmp"
        printf 'ERR||protocol|%s\n' "$(printf '%s' "SETENV value could not be stored" | base64 | tr -d '\n')"
        continue
      fi
      ;;
    EXEC\|*)
      header=${line#EXEC|}
      req_id=${header%%|*}
      rest=${header#*|}
      cwd_b64=${rest%%|*}
      rest=${rest#*|}
      timeout_s=${rest%%|*}
      rest=${rest#*|}
      nargs=${rest%%|*}
      rest=${rest#*|}
      maxout=${rest%%|*}
      case $timeout_s in
        ''|*[!0-9]*) timeout_s=0 ;;
      esac
      case $nargs in
        ''|*[!0-9]*) nargs=0 ;;
      esac
      # The native agent's frame-item cap (MAX_FRAME_ITEMS): a count over it
      # is a protocol breach — refuse and exit rather than parse a frame the
      # peer would never send.
      if [ "$nargs" -gt 4096 ]; then
        printf 'ERR|%s|protocol|%s\n' "$req_id" "$(printf '%s' "EXEC declares too many arguments" | base64 | tr -d '\n')"
        exit 0
      fi
      # An optional seventh field flags one stdin payload line after the argv
      # words. Absent or 0 means the child reads an empty stdin and immediate
      # EOF.
      stdin_flag=0
      case $rest in
        *\|*) stdin_flag=${rest#*|} ;;
        *) stdin_flag=0 ;;
      esac
      case $stdin_flag in ''|*[!01]*) stdin_flag=0 ;; esac
      EXEC_STDIN=
      # Strict base64 decode for cwd (the native agent's b64_decode_strict):
      # lenient decode turned malformed base64 into an empty string and ran
      # the command in the agent's current directory instead of refusing.
      # Decode to a file first so NUL bytes are refused rather than stripped.
      cwd_tmp="$TMPDIR_AGENT/cwd.decode"
      cwd_ok=0
      if { printf '%s' "$cwd_b64" | base64 -d >"$cwd_tmp" 2>/dev/null || printf '%s' "$cwd_b64" | base64 --decode >"$cwd_tmp" 2>/dev/null; } && [ "$(LC_ALL=C tr -cd '\000' <"$cwd_tmp" 2>/dev/null | wc -c | tr -d ' \t')" = "0" ]; then
        cwd=$(cat -- "$cwd_tmp")
        cwd_ok=1
      fi
      rm -f -- "$cwd_tmp"
      # `--` so a cwd spelled like an option is a path; stdout silenced
      # because a set CDPATH makes `cd` print the directory it chose.
      if [ "$cwd_ok" -eq 0 ] || ! cd -- "$cwd" >/dev/null 2>&1; then
        # The frame's argv (and optional stdin) lines still follow on the
        # wire. Consume every declared one; leaving them in the top-level
        # read loop turned payload base64 into bogus frames and could even
        # dispatch a line that happens to spell PING/SHUTDOWN.
        n=0
        while [ "$n" -lt "$nargs" ]; do
          IFS= read -r arg_b64 || exit 0
          n=$((n + 1))
        done
        if [ "$stdin_flag" = 1 ]; then
          IFS= read -r stdin_b64 || exit 0
        fi
        if [ "$cwd_ok" -eq 0 ]; then
          printf 'ERR|%s|cwd|%s\n' "$req_id" "$(printf '%s' "EXEC cwd failed to decode" | base64 | tr -d '\n')"
        else
          printf 'ERR|%s|cwd|%s\n' "$req_id" "$(printf '%s' "$cwd" | base64 | tr -d '\n')"
        fi
        continue
      fi
      # Build the argv from the following base64 lines. Two refusal paths
      # before anything runs: a payload that does not decode (it would
      # silently become an EMPTY argv word — a different command than the
      # host sent), and a frame that ends before its declared argument count
      # (a truncated frame must never execute; EOF also means the host is
      # gone, and the exit trap cleans up).
      # shellcheck disable=SC2086
      set --
      n=0
      bad_decode=0
      while [ "$n" -lt "$nargs" ]; do
        IFS= read -r arg_b64 || exit 0
        n=$((n + 1))
        if ! b64dec_strict "$arg_b64"; then
          bad_decode=1
          continue
        fi
        set -- "$@" "$DEC"
      done
      if [ "$bad_decode" -ne 0 ]; then
        # Consume the payload line the frame still carries, or the next loop
        # would parse it as a top-level frame (the cwd refusal above does
        # the same).
        if [ "$stdin_flag" = 1 ]; then
          IFS= read -r stdin_b64 || :
        fi
        printf 'ERR|%s|protocol|%s\n' "$req_id" "$(printf '%s' "an argv payload failed to decode" | base64 | tr -d '\n')"
        continue
      fi
      if [ "$stdin_flag" = 1 ]; then
        IFS= read -r stdin_b64 || exit 0
        if ! b64dec_strict "$stdin_b64"; then
          printf 'ERR|%s|protocol|%s\n' "$req_id" "$(printf '%s' "the stdin payload failed to decode" | base64 | tr -d '\n')"
          continue
        fi
        # Never derive a filename from the wire request id: an id containing
        # `../` or `/` used to write the decoded payload outside the private
        # run directory (or over another request's file). mktemp creates a
        # unique 0600 file inside the run dir, which the EXIT trap removes.
        EXEC_STDIN=$(mktemp "$TMPDIR_AGENT/stdin.XXXXXX" 2>/dev/null) || {
          EXEC_STDIN=
          printf 'ERR|%s|protocol|%s\n' "$req_id" "$(printf '%s' "cannot stage stdin payload" | base64 | tr -d '\n')"
          continue
        }
        if ! printf '%s' "$DEC" >"$EXEC_STDIN" 2>/dev/null; then
          rm -f -- "$EXEC_STDIN"
          EXEC_STDIN=
          printf 'ERR|%s|protocol|%s\n' "$req_id" "$(printf '%s' "cannot stage stdin payload" | base64 | tr -d '\n')"
          continue
        fi
      fi
      # Dispatched: run_capture prints the ACK once the child exists, so the
      # host's watchdog and USR1 cancel both target a real process.
      run_capture "$req_id" "$timeout_s" "$maxout" exec "$@"
      [ -n "$EXEC_STDIN" ] && rm -f -- "$EXEC_STDIN"
      EXEC_STDIN=
      ;;
    FS\|*)
      header=${line#FS|}
      req_id=${header%%|*}
      rest=${header#*|}
      op=${rest%%|*}
      rest=${rest#*|}
      timeout_s=${rest%%|*}
      nargs=${rest#*|}
      case $timeout_s in
        ''|*[!0-9]*) timeout_s=0 ;;
      esac
      case $nargs in
        ''|*[!0-9]*) nargs=0 ;;
      esac
      if [ "$nargs" -gt 4096 ]; then
        printf 'FSERR|%s|protocol|%s\n' "$req_id" "$(printf '%s' "FS declares too many arguments" | base64 | tr -d '\n')"
        exit 0
      fi
      # Arguments stay base64 (write's content must never become a shell
      # variable of raw bytes); handlers decode what they treat as a path.
      # A frame that ends before its declared argument count must never run
      # its op on a partial argument list — and EOF means the host is gone.
      set --
      n=0
      while [ "$n" -lt "$nargs" ]; do
        IFS= read -r arg_b64 || exit 0
        n=$((n + 1))
        set -- "$@" "$arg_b64"
      done
      # Same dispatch signal as EXEC: run_capture ACKs after the child exists.
      # No capture cap — the payloads are the host's own read windows, bounded
      # by the protocol.
      run_capture "$req_id" "$timeout_s" 0 subshell fs_dispatch "$op" "$@"
      ;;
    FSB\|*)
      # Protocol 7's batched FS frame: op records are read into one flat
      # pipe-free record string and handed to a single worker, whose record
      # stream becomes the one RES payload. The batch file starts empty so a
      # previous batch's records can never leak into this answer.
      header=${line#FSB|}
      req_id=${header%%|*}
      rest=${header#*|}
      timeout_s=${rest%%|*}
      nops=${rest#*|}
      case $nops in
        ''|*[!0-9]*)
          printf 'FSERR|%s|protocol|%s\n' "$req_id" "$(printf '%s' "FSB declares an invalid operation count" | base64 | tr -d '\n')"
          exit 0
          ;;
      esac
      if [ "$nops" -gt 4096 ]; then
        printf 'FSERR|%s|protocol|%s\n' "$req_id" "$(printf '%s' "FSB declares too many operations" | base64 | tr -d '\n')"
        exit 0
      fi
      batch=
      n=0
      bad_fsb=0
      while [ "$n" -lt "$nops" ]; do
        IFS= read -r specline || exit 0
        n=$((n + 1))
        op=
        nargs=
        case $specline in
          OP\|*) body=${specline#OP|} ;;
          *) bad_fsb=1; body= ;;
        esac
        if [ "$bad_fsb" -eq 0 ]; then
          case $body in
            *\|*) op=${body%%|*}; nargs=${body#*|} ;;
            *) bad_fsb=1 ;;
          esac
        fi
        if [ "$bad_fsb" -eq 0 ]; then
          case $nargs in
            ''|*[!0-9]*) bad_fsb=1 ;;
            *) [ "$nargs" -le 4096 ] || bad_fsb=1 ;;
          esac
        fi
        if [ "$bad_fsb" -eq 0 ] && [ -z "$op" ]; then
          bad_fsb=1
        fi
        if [ "$bad_fsb" -ne 0 ]; then
          printf 'FSERR|%s|protocol|%s\n' "$req_id" "$(printf '%s' "malformed FSB frame" | base64 | tr -d '\n')"
          exit 0
        fi
        batch="${batch:+$batch|}$op|$nargs"
        k=0
        while [ "$k" -lt "$nargs" ]; do
          IFS= read -r arg_b64 || exit 0
          k=$((k + 1))
          # A malformed base64 argument used to reach the worker unvalidated
          # (and lenient decoding then emptied it). Reject the whole batch
          # before any op runs, matching the native strict decoder.
          if ! { printf '%s' "$arg_b64" | base64 -d >/dev/null 2>&1 || printf '%s' "$arg_b64" | base64 --decode >/dev/null 2>&1; }; then
            printf 'FSERR|%s|protocol|%s\n' "$req_id" "$(printf '%s' "malformed FSB frame" | base64 | tr -d '\n')"
            exit 0
          fi
          batch="$batch|$arg_b64"
        done
      done
      : >"$TMPDIR_AGENT/b.res"
      run_capture "$req_id" "$timeout_s" 0 subshell fs_batch_runner "$batch"
      rm -f -- "$TMPDIR_AGENT/b.res"
      ;;
    *)
      printf 'ERR||protocol|%s\n' "$(printf '%s' "unrecognized request" | base64 | tr -d '\n')"
      ;;
  esac
done

# EOF on stdin: the host is gone. The EXIT trap removes the temp dir.
exit 0
