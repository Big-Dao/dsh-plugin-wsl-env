#!/usr/bin/env bash
# Run the full harness probe suite AFTER the harness application exits.
#
# Why this exists: the probes boot their own harness instance, and the CLI
# hands arguments to a live instance if one is running — indistinguishable
# from a pass. The default local launcher starts a detached worker inside the
# distro, closes ordinary Harness processes, polls for their exit, and runs
# the suite. The launcher then stays in the foreground: it streams the worker's
# log live, waits for the worker, and exits with its verdict — the terminal
# shows exactly when the suite finished and whether it was a FULL PASS. The
# worker itself is setsid-detached, so closing the terminal (or the launcher
# dying with an app closed from inside DSH) never kills a running suite; the
# log and results files still receive the verdict. `--wait-only` preserves the
# previous manual-close workflow.
#
#   test/probe/run-all-when-closed.sh [--include-fs] [--wait-only]
#
# --include-fs also runs run.sh, the filesystem-mutation probe (the slowest,
# and the one that needs the throwaway wslfs profile set up per its header).
# Without it: the fast behavioural set — the SUITE array below is the
# authoritative list (22 names plus run.sh under --include-fs). native-session.sh needs
# the packaged native binary and exercises its own session scope (the app may
# be running; the probe releases the scope it creates).

set -uo pipefail

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
SCRATCH="$HERE/.scratch"
mkdir -p "$SCRATCH"
# The probes mktemp into .scratch and a crashed run leaves them behind; a suite
# start sweeps what no live run owns. Entries newer than a day are kept: a
# concurrently running probe suite (or this one's own earlier stages) may own
# them. `pnpm run probe:clean` removes everything without the age guard.
find "$SCRATCH" -mindepth 1 -maxdepth 1 -mmin +1440 -exec rm -rf -- {} + 2>/dev/null
LOG="${WSL_PROBE_LOG:-$(mktemp "$SCRATCH/full-probe.XXXXXX.log")}"
# One probe's wall-clock budget. A wedged probe used to hold the whole suite
# with nothing on the terminal (the output goes to the detached log); the
# runner now bounds each probe and reports a timeout as its own verdict.
# run.sh is the slowest by design; the default leaves it room on a slow VM.
PROBE_TIMEOUT="${DSH_WSL_ENV_PROBE_TIMEOUT:-900}"
# Pool concurrency for distro-only probes while the serial Harness lane runs
# alongside (default 3 on real suites; DSH_WSL_ENV_PROBE_JOBS=1 forces the legacy
# fully serial order). agent-restart.sh always runs alone after both lanes.

echo "full probe suite; log: $LOG" >&2

INCLUDE_FS=0
WAIT_ONLY=0
for arg in "$@"; do
  case "$arg" in
    --include-fs) INCLUDE_FS=1 ;;
    --wait-only) WAIT_ONLY=1 ;;
    *) echo "unknown argument: $arg" >&2; exit 2 ;;
  esac
done

declare -a SUITE=(terminal.sh mode.sh missing-wsl.sh sandbox.sh cache-write.sh sandbox-shell.sh interop-shell.sh sandbox-off.sh picker.sh two-distro.sh fs-routing.sh agent.sh agent-restart.sh watch.sh substrate.sh skills.sh exec.sh native-session.sh auto-preset.sh environment-wsl.sh electron-doctor.sh)
if [ "$INCLUDE_FS" = "1" ]; then
  SUITE=("run.sh" "${SUITE[@]}")
fi
# Offline tests override the suite to run fake probes against the real
# classification and summary logic, and skip the app poll (no interop on a
# Linux CI machine). Not a supported user interface.
if [ -n "${WSL_PROBE_SUITE:-}" ]; then
  read -r -a SUITE <<< "$WSL_PROBE_SUITE"
fi
SUITE_CSV="$(IFS=,; echo "${SUITE[*]}")"
RESULTS="${WSL_PROBE_RESULTS:-$(mktemp "$SCRATCH/full-probe.XXXXXX.results")}"
# Offline tests point this at a temp directory of fake probes; the summary,
# classification and prereq handling still come from this real script.
PROBE_DIR="${WSL_PROBE_DIR:-$HERE}"

# The summary is the verdict on every exit path: 0 full pass, 1 failures,
# 2 incomplete (skips or never-attempted probes). Exiting 0 over skips would
# report a full pass that did not happen.
finish() {
  echo "" | tee -a "$LOG"
  node "$HERE/summarize-probes.mjs" --suite "$SUITE_CSV" "$RESULTS" | tee -a "$LOG" >&2
  summary_status="${PIPESTATUS[0]}"
  echo "full log in $LOG; results in $RESULTS" | tee -a "$LOG" >&2
  exit "$summary_status"
}

# The suite's own throwaway instances run under the same image name. A leftover
# from an interrupted run never exits on its own, so the wait below would spin
# forever waiting for a process that is not the app. Name it and abort instead.
stale_probe_pids() {
  powershell.exe -NoProfile -Command \
    "Get-CimInstance Win32_Process -Filter \"Name='DeepSeek Harness.exe'\" | Where-Object CommandLine -like '*--profile wslfs*' | Select-Object -ExpandProperty ProcessId" \
    2>/dev/null | tr -d '\0\r' || true
}

ordinary_harness_pids() {
  powershell.exe -NoProfile -Command \
    "Get-CimInstance Win32_Process -Filter \"Name='DeepSeek Harness.exe'\" | Where-Object CommandLine -notlike '*--profile wslfs*' | Select-Object -ExpandProperty ProcessId" \
    2>/dev/null | tr -d '\0\r' || true
}

if [ "${WSL_PROBE_WORKER:-}" != "1" ] &&
   [ "${WSL_PROBE_SKIP_WAIT:-}" != "1" ] &&
   [ "$WAIT_ONLY" != "1" ]; then
  echo "local probe worker started; live output below — the final summary line is the verdict" >&2
  echo "(the worker survives this terminal closing; full log in $LOG)" >&2
  echo "results: $RESULTS" >&2
  WORKER_ARGS=()
  if [ "$INCLUDE_FS" = "1" ]; then WORKER_ARGS=(--include-fs); fi
  setsid env WSL_PROBE_WORKER=1 WSL_PROBE_LOG="$LOG" WSL_PROBE_RESULTS="$RESULTS" \
    bash "$HERE/run-all-when-closed.sh" "${WORKER_ARGS[@]}" </dev/null >>"$LOG" 2>&1 &
  WORKER_PID=$!
  # Stream the worker's log until the worker exits (--pid flushes the tail and
  # ends with it), then propagate its verdict: 0 FULL PASS, 1 failures,
  # 2 incomplete. No more guessing when a detached run finished.
  tail -n +1 --pid="$WORKER_PID" -f "$LOG" &
  TAIL_PID=$!
  wait "$WORKER_PID"
  STATUS=$?
  wait "$TAIL_PID" 2>/dev/null
  echo "" >&2
  echo "probe suite finished (exit $STATUS); results in $RESULTS" >&2
  exit "$STATUS"
fi

if [ "${WSL_PROBE_SKIP_WAIT:-}" != "1" ] && [ "$WAIT_ONLY" != "1" ]; then
  STALE="$(stale_probe_pids)"
  if [ -n "$STALE" ]; then
    echo "stale probe instance(s) are still up; refusing to close or run:" >&2
    printf '  taskkill.exe /PID %s /F\n' $STALE >&2
    finish
  fi

  ORDINARY="$(ordinary_harness_pids)"
  if [ -n "$ORDINARY" ]; then
    echo "closing ordinary Harness process(es): $ORDINARY" >&2
    for pid in $ORDINARY; do
      # A /T tree kill of a parent also kills its children, so a later PID in
      # this list may already be gone. Re-check the live list and skip a PID
      # that is no longer there: taskkill's "not found" error is localized
      # (GBK bytes on a Chinese host), so parsing its text is fragile. A
      # taskkill failure on a PID that IS still live is fatal — the suite must
      # not run against a live app.
      if ! ordinary_harness_pids | grep -qx "$pid"; then
        echo "PID $pid already gone (tree-killed); skipping" >&2
        continue
      fi
      if ! taskkill.exe /PID "$pid" /T /F >/dev/null 2>&1; then
        echo "failed to terminate Harness PID $pid" >&2
        finish
      fi
    done
  fi
fi

echo "waiting for the harness application to close..." >&2

# Poll the Windows process list through interop until the app is gone.
# Three failure modes are kept apart on purpose:
#   * `grep -q` would exit as soon as it matches, tasklist would die of
#     SIGPIPE, and `pipefail` would read that as "the app is gone" on the
#     first iteration — so the list is read fully;
#   * a tasklist that CANNOT RUN (missing interop, a stripped PATH) must not
#     be read as "no app" either: it is retried, then aborts the run —
#     through finish(), so the summary shows every probe as not run;
#   * only a successful read with no matching process ends the wait.
#
# A closed window is not a closed app: the desktop build keeps running in the
# tray. A stale probe instance is NOT the app either, but it is fatal — the
# wait prints what it is waiting for, and aborts when a probe instance is one
# of the matches.
if [ "${WSL_PROBE_SKIP_WAIT:-}" != "1" ]; then
  FAILED=0
  TICKS=0
  MAX_AUTO_CLOSE_TICKS=12
  while true; do
    if listing="$(tasklist.exe 2>/dev/null | tr -d '\0')"; then
      FAILED=0
      MATCHES="$(printf '%s\n' "$listing" | grep -i "DeepSeek Harness.exe" || true)"
      if [ -z "$MATCHES" ]; then break; fi
      STALE="$(stale_probe_pids)"
      if [ -n "$STALE" ]; then
        echo "stale probe instance(s) are still up; suite abandoned:" >&2
        printf '  taskkill.exe /PID %s /F\n' $STALE >&2
        finish
      fi
      if [ "$TICKS" -eq 0 ] || [ $((TICKS % 12)) -eq 0 ]; then
        if [ "$WAIT_ONLY" = "1" ]; then
          echo "still running — quit it from the tray (or kill these PIDs):" >&2
          printf '%s\n' "$MATCHES" >&2
        else
          echo "Harness still running after automatic close request:" >&2
          printf '%s\n' "$MATCHES" >&2
        fi
      fi
      TICKS=$((TICKS + 1))
      if [ "$WAIT_ONLY" != "1" ] && [ "$TICKS" -ge "$MAX_AUTO_CLOSE_TICKS" ]; then
        echo "Harness did not exit within 60 seconds after automatic close; aborting instead of starting probes" >&2
        finish
      fi
    else
      FAILED=$((FAILED + 1))
      if [ "$FAILED" -ge 12 ]; then
        echo "tasklist.exe is unreachable; cannot tell whether the app is closed — aborting instead of guessing" >&2
        finish
      fi
    fi
    sleep 5
  done
fi
echo "harness closed at $(date), starting the suite" >&2

if [ -z "${WSL_PROBE_SUITE:-}" ] && [ "${WSL_PROBE_SKIP_WAIT:-}" != "1" ] && [ -x "$HERE/sync-to-windows.sh" ]; then
  if "$HERE/sync-to-windows.sh" >>"$LOG" 2>&1; then
    export WSL_PROBE_SYNCED=1
  else
    echo "sync-to-windows.sh failed before suite start; see $LOG" >&2
    finish
  fi
fi

TIMINGS="$SCRATCH/probe-timings.$$.$RANDOM.tsv"
: > "$TIMINGS"
RUN_TMP=""
trap '[ -n "${RUN_TMP:-}" ] && rm -rf "$RUN_TMP"; rm -f "${TIMINGS:-}"' EXIT

if [ -n "${WSL_PROBE_SUITE:-}" ]; then DEFAULT_JOBS=1; else DEFAULT_JOBS=3; fi
case "${DSH_WSL_ENV_PROBE_JOBS:-$DEFAULT_JOBS}" in
  ""|*[!0-9]*) JOBS=1 ;;
  *) JOBS="${DSH_WSL_ENV_PROBE_JOBS:-$DEFAULT_JOBS}" ;;
esac
if [ "$JOBS" -lt 1 ]; then JOBS=1; fi

# Serial execution (default for offline custom suites and JOBS=1). The log,
# results and verdict formats are identical in both modes.
run_serial_inline() {
  local probe t0 t1 prereq prereq_reason status
  for probe in "$@"; do
    t0=$(date +%s%3N)
    # A probe may declare its prerequisite as a machine-readable header line
    # (`# prereq: <command>`). A failed prerequisite is a SKIP with the
    # command's stderr as the reason — never a pass, never a bare failure.
    prereq="$(sed -n 's/^# prereq: //p' "$PROBE_DIR/$probe" | head -1)"
    if [ -n "$prereq" ] && ! prereq_reason="$(bash -c "$prereq" 2>&1)"; then
      echo "" | tee -a "$LOG"
      echo "═══ $probe ═══" | tee -a "$LOG"
      echo "SKIP  $probe (${prereq_reason:-prerequisite command failed})" | tee -a "$LOG"
      printf 'SKIP\t%s\t%s\n' "$probe" "${prereq_reason:-prerequisite command failed}" >> "$RESULTS"
      t1=$(date +%s%3N); printf '%s\t%s\n' "$((t1 - t0))" "$probe" >> "$TIMINGS"
      continue
    fi
    echo ""
    echo "═══ $probe ═══" | tee -a "$LOG"
    if timeout --kill-after=10 "$PROBE_TIMEOUT" bash "$PROBE_DIR/$probe" >>"$LOG" 2>&1; then
      echo "PASS  $probe" | tee -a "$LOG"
      printf 'PASS\t%s\n' "$probe" >> "$RESULTS"
    else
      status=$?
      if [ "$status" = 124 ] || [ "$status" = 137 ]; then
        echo "FAIL  $probe (timeout after ${PROBE_TIMEOUT}s; the log tail names where it sat)" | tee -a "$LOG"
        printf 'FAIL\t%s\ttimeout\n' "$probe" >> "$RESULTS"
      else
        echo "FAIL  $probe (status $status)" | tee -a "$LOG"
        printf 'FAIL\t%s\t%s\n' "$probe" "$status" >> "$RESULTS"
      fi
    fi
    t1=$(date +%s%3N); printf '%s\t%s\n' "$((t1 - t0))" "$probe" >> "$TIMINGS"
  done
}

if [ "$JOBS" -lt 2 ]; then
  run_serial_inline "${SUITE[@]}"
  if [ -s "$TIMINGS" ]; then
    echo "slowest probes (wall time):" | tee -a "$LOG" >&2
    sort -nr "$TIMINGS" | head -n 8 | awk -F '\t' '{ printf "  %5.1fs  %s\n", $1/1000, $2 }' | tee -a "$LOG" >&2
  fi
  finish
fi

# Parallel scheduling (DSH_WSL_ENV_PROBE_JOBS >= 2, default 3 for real suites).
# Three disjoint groups keep shared state safe without pairwise surprises:
#   * serial lane (1 worker): probes that boot the shared `wslfs` Harness, plus
#     `mode.sh` (writes ~/.dsh-fsprobe/mode, inside run.sh's fs-probe root) and
#     any custom/unlisted probe. Runs alongside the pool, never itself.
#   * bounded pool (`JOBS` workers): audited distro-only probes — no Harness
#     boot, no global pkill/wsl shutdown, PID- or mktemp-unique scratch paths.
#     Listed longest-first so slow probes start first.
#   * exclusive tail: runs alone after BOTH lanes have finished.
POOL_ORDER=(watch.sh electron-doctor.sh sandbox.sh cache-write.sh agent.sh exec.sh substrate.sh skills.sh native-session.sh environment-wsl.sh)
EXCLUSIVE_NAMES=(agent-restart.sh)

list_has() {
  local needle="$1" item
  shift
  for item in "$@"; do [ "$item" = "$needle" ] && return 0; done
  return 1
}

SERIAL_IDX=()
POOL_IDX=()
EXCL_IDX=()
for ((i = 0; i < ${#SUITE[@]}; i++)); do
  probe="${SUITE[$i]}"
  if list_has "$probe" "${EXCLUSIVE_NAMES[@]}"; then
    EXCL_IDX+=("$i")
  elif list_has "$probe" "${POOL_ORDER[@]}"; then
    POOL_IDX+=("$i")
  else
    SERIAL_IDX+=("$i")
  fi
done
# Order pool work longest-first by POOL_ORDER rather than raw SUITE order.
POOL_SORTED=()
for probe in "${POOL_ORDER[@]}"; do
  for idx in "${POOL_IDX[@]}"; do
    [ "${SUITE[$idx]}" = "$probe" ] && POOL_SORTED+=("$idx")
  done
done
POOL_IDX=("${POOL_SORTED[@]}")

RUN_TMP="$(mktemp -d "$SCRATCH/probe-jobs.XXXXXX")"

# Worker: run one probe (or its prereq) into isolated files, then publish .done.
run_one_to_files() {
  local idx="$1" probe="${SUITE[$1]}"
  local out="$RUN_TMP/$idx.out" t0 t1 prereq reason status
  t0=$(date +%s%3N)
  prereq="$(sed -n 's/^# prereq: //p' "$PROBE_DIR/$probe" | head -1)"
  if [ -n "$prereq" ] && ! reason="$(bash -c "$prereq" 2>&1)"; then
    reason="${reason:-prerequisite command failed}"
    printf '%s\n' "$reason" > "$RUN_TMP/$idx.detail"
    printf 'SKIP\n' > "$RUN_TMP/$idx.kind"
    printf 'SKIP  %s (%s)\n' "$probe" "$reason" > "$RUN_TMP/$idx.verdict"
    : > "$out"
  else
    status=0
    timeout --kill-after=10 "$PROBE_TIMEOUT" bash "$PROBE_DIR/$probe" >"$out" 2>&1 || status=$?
    if [ "$status" = "0" ]; then
      printf 'PASS\n' > "$RUN_TMP/$idx.kind"
      printf 'PASS  %s\n' "$probe" > "$RUN_TMP/$idx.verdict"
    elif [ "$status" = "124" ] || [ "$status" = "137" ]; then
      printf 'FAIL\n' > "$RUN_TMP/$idx.kind"
      printf 'FAIL  %s (timeout after %ss; the log tail names where it sat)\n' "$probe" "$PROBE_TIMEOUT" > "$RUN_TMP/$idx.verdict"
      printf 'timeout\n' > "$RUN_TMP/$idx.fstatus"
    else
      printf 'FAIL\n' > "$RUN_TMP/$idx.kind"
      printf 'FAIL  %s (status %s)\n' "$probe" "$status" > "$RUN_TMP/$idx.verdict"
      printf '%s\n' "$status" > "$RUN_TMP/$idx.fstatus"
    fi
  fi
  t1=$(date +%s%3N)
  printf '%s\n' "$((t1 - t0))" > "$RUN_TMP/$idx.ms"
  : > "$RUN_TMP/$idx.done"
}

# Main process is the only writer to LOG and RESULTS: flushes completed blocks
# whole so parallel probes never interleave lines in the log or results file.
flush_one() {
  local idx="$1" probe="${SUITE[$1]}" kind
  [ -f "$RUN_TMP/$idx.flushed" ] && return 0
  kind="$(cat "$RUN_TMP/$idx.kind")"
  echo ""
  printf '═══ %s ═══\n' "$probe" | tee -a "$LOG"
  cat "$RUN_TMP/$idx.out" >> "$LOG"
  tee -a "$LOG" < "$RUN_TMP/$idx.verdict"
  case "$kind" in
    PASS) printf 'PASS\t%s\n' "$probe" >> "$RESULTS" ;;
    SKIP) printf 'SKIP\t%s\t%s\n' "$probe" "$(cat "$RUN_TMP/$idx.detail")" >> "$RESULTS" ;;
    *) printf 'FAIL\t%s\t%s\n' "$probe" "$(cat "$RUN_TMP/$idx.fstatus")" >> "$RESULTS" ;;
  esac
  printf '%s\t%s\n' "$(cat "$RUN_TMP/$idx.ms")" "$probe" >> "$TIMINGS"
  : > "$RUN_TMP/$idx.flushed"
}

# Background lane A: serial probes (Harness boots etc.) on one worker.
LANE_PIDS=()
if [ "${#SERIAL_IDX[@]}" -gt 0 ]; then
  ( for idx in "${SERIAL_IDX[@]}"; do run_one_to_files "$idx"; done ) &
  LANE_PIDS+=("$!")
fi

# Background lane B: bounded pool over allowlisted distro-only probes.
POOL_COUNT="${#POOL_IDX[@]}"
POOL_WORKERS="$JOBS"
if [ "$POOL_WORKERS" -gt "$POOL_COUNT" ]; then POOL_WORKERS="$POOL_COUNT"; fi
claim_pool_item() (
  flock -x 9
  pos=0
  [ -f "$RUN_TMP/pool.pos" ] && pos="$(cat "$RUN_TMP/pool.pos")"
  if [ "$pos" -lt "$POOL_COUNT" ]; then
    printf '%s\n' "${POOL_IDX[$pos]}"
    printf '%s' "$((pos + 1))" > "$RUN_TMP/pool.pos"
  fi
) 9>"$RUN_TMP/pool.lock"

for ((w = 0; w < POOL_WORKERS; w++)); do
  (
    while true; do
      idx="$(claim_pool_item)"
      [ -z "$idx" ] && break
      run_one_to_files "$idx"
    done
  ) &
  LANE_PIDS+=("$!")
done

# Iterate the actual parallel SUITE positions, never 0..count-1: exclusive
# probes (e.g. agent-restart.sh mid-list) leave gaps in SUITE indices.
PARALLEL_IDS=("${SERIAL_IDX[@]}" "${POOL_IDX[@]}")
PARALLEL_TOTAL="${#PARALLEL_IDS[@]}"
flushed=0
while [ "$flushed" -lt "$PARALLEL_TOTAL" ]; do
  progressed=0
  for idx in "${PARALLEL_IDS[@]}"; do
    if [ -f "$RUN_TMP/$idx.done" ] && [ ! -f "$RUN_TMP/$idx.flushed" ]; then
      flush_one "$idx"
      flushed=$((flushed + 1))
      progressed=1
    fi
  done
  if [ "$flushed" -lt "$PARALLEL_TOTAL" ] && [ "$progressed" = "0" ]; then
    # Fail-safe: once no background lane is still running, any task still
    # lacking .done can never produce one — record it as FAIL, never spin.
    if [ "$(jobs -pr | wc -l)" -eq 0 ]; then
      for idx in "${PARALLEL_IDS[@]}"; do
        if [ ! -f "$RUN_TMP/$idx.done" ]; then
          : > "$RUN_TMP/$idx.out"
          printf 'FAIL\n' > "$RUN_TMP/$idx.kind"
          printf 'FAIL  %s (worker exited without a result)\n' "${SUITE[$idx]}" > "$RUN_TMP/$idx.verdict"
          printf 'worker-exited\n' > "$RUN_TMP/$idx.fstatus"
          printf '0\n' > "$RUN_TMP/$idx.ms"
          : > "$RUN_TMP/$idx.done"
        fi
      done
    else
      sleep 0.2
    fi
  fi
done
for pid in "${LANE_PIDS[@]}"; do wait "$pid" 2>/dev/null || true; done

# Exclusive tail: runs strictly alone after both lanes have exited.
for idx in "${EXCL_IDX[@]}"; do
  run_one_to_files "$idx"
  flush_one "$idx"
done

if [ -s "$TIMINGS" ]; then
  echo "slowest probes (wall time):" | tee -a "$LOG" >&2
  sort -nr "$TIMINGS" | head -n 8 | awk -F '\t' '{ printf "  %5.1fs  %s\n", $1/1000, $2 }' | tee -a "$LOG" >&2
fi

finish
