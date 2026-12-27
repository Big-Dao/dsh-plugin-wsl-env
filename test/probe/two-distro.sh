#!/usr/bin/env bash
# Run the two-distro concurrency probe: boot a throwaway profile whose shell
# executor is the WSL one in AUTO mode, then drive two distros' commands —
# sequentially, concurrently, and as an interleaved burst — and verify each
# lands in its own distro (WSL-101's last unchecked leg).
#
# One-time setup is the same throwaway profile the other probes use
# (`test/probe/run.sh` documents it): `wslfs` must exist and the plugin must be
# linked into it.
#
# The harness must NOT already be running when this script boots it — its CLI
# hands the arguments to the live instance and exits 0 without running the
# probe (see `test/probe/run.sh`). Inside the suite (`run-all-when-closed.sh`)
# that ordering is the suite's own.
#
#   test/probe/two-distro.sh
#
# Paths come from test/probe/env.sh, which this script sources.
set -euo pipefail

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
. "$HERE/env.sh"
# prereq: n=$(wsl.exe -l -q 2>/dev/null | tr -d '\0\r' | grep -c '[a-z]'); [ "$n" -ge 2 ] || { echo "two-distro probe needs at least two installed distros (found $n)"; exit 1; }

# The first (default) distro and the first OTHER one. The prereq below has
# already guaranteed two exist; a single-distro machine never reaches here
# through the suite.
DISTRO_A="$DISTRO"
DISTRO_B="$(wsl.exe -l -q 2>/dev/null | tr -d '\0\r' | sed '/^[[:space:]]*$/d' | grep -v "^${DISTRO_A}$" | head -1)"
[ -n "$DISTRO_B" ] || { echo "no second distro found beside $DISTRO_A" >&2; exit 1; }

LOG="$(mktemp)"
trap 'rm -f "$LOG"' EXIT

OVERLAY="$(write_overlay two-distro-probe.yml .generated-two-distro-probe.yml \
  DISTRO_A "$DISTRO_A" \
  DISTRO_B "$DISTRO_B" \
  ROOT_A "/tmp" \
  ROOT_B "/tmp" \
  PROBE_UNC "$UNC\\test\\probe\\two-distro-probe.mjs" \
  REPORT_UNC "$UNC\\test\\probe\\two-distro-report.txt")"

REPORT="$HERE/two-distro-report.txt"
set +e
run_harness_probe "$LOG" "$REPORT" --patch "$OVERLAY"
STATUS=$?
set -e

if [ -f "$REPORT" ]; then
  cat "$REPORT"
else
  echo "no report written; harness log:" >&2
  tail -20 "$LOG" >&2
  exit 1
fi
exit "$STATUS"
