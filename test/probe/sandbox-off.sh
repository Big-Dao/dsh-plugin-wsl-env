#!/usr/bin/env bash
# Run the sandbox-opt-out probe: boot a throwaway profile with `sandbox: false` on both
# providers, then assert that the mode facts disappear and that the operations which
# would be refused under `workspace-write` now happen.
#
# One-time setup is the same throwaway profile the filesystem probe uses
# (`test/probe/run.sh` documents it).
#
#   test/probe/sandbox-off.sh
#
# Paths come from test/probe/env.sh, which this script sources.
set -euo pipefail

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
. "$HERE/env.sh"

OUTSIDE="$DSH_WSL_ENV_HOME/dsh-sandboxoff-outside.txt"
OVERLAY="$(write_overlay sandbox-off-probe.yml .generated-sandbox-off-probe.yml \
  DISTRO "$DISTRO" OUTSIDE "$OUTSIDE" \
  PROBE_UNC "$UNC\\test\\probe\\sandbox-off-probe.mjs" \
  REPORT_UNC "$UNC\\test\\probe\\sandbox-off-report.txt")"
LOG="$(mktemp)"
trap 'rm -f "$LOG"' EXIT

REPORT="$HERE/sandbox-off-report.txt"
set +e
run_harness_probe "$LOG" "$REPORT" --patch "$OVERLAY"
STATUS=$?
set -e

if [ -f "$REPORT" ]; then
  cat "$REPORT"
else
  echo "no report was written; harness output follows" >&2
  tail -20 "$LOG" >&2
  exit 1
fi
if [ "$STATUS" -ne 0 ]; then
  echo "probe exited $STATUS" >&2
  exit "$STATUS"
fi
echo "sandbox-off probe passed"
