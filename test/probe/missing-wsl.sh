#!/usr/bin/env bash
# Run the missing-executable probe: boot a throwaway profile whose `wslPath` cannot
# start, and assert how that failure is reported.
#
# One-time setup is the same throwaway profile the filesystem probe uses
# (`test/probe/run.sh` documents it). Nothing is uninstalled: the overlay points
# `wslPath` at a program that does not exist.
#
#   test/probe/missing-wsl.sh
#
# Paths come from test/probe/env.sh, which this script sources.
set -euo pipefail

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
. "$HERE/env.sh"

SCRATCH="$DSH_WSL_ENV_HOME/.dsh-missingwslprobe"
OVERLAY="$(write_overlay missing-wsl-probe.yml .generated-missing-wsl-probe.yml \
  MISSING_WSL 'C:\dsh-plugin-wsl-env-probe\no-such-wsl.exe' \
  SCRATCH "$SCRATCH" \
  PROBE_UNC "$UNC\\test\\probe\\missing-wsl-probe.mjs" \
  REPORT_UNC "$UNC\\test\\probe\\missing-wsl-report.txt")"
LOG="$(mktemp)"
trap 'rm -f "$LOG"' EXIT

REPORT="$HERE/missing-wsl-report.txt"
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
echo "missing-wsl probe passed"
