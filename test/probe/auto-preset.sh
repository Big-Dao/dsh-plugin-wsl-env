#!/usr/bin/env bash
# Probe: a session created on a WSL workspace adopts the `wsl` preset through
# the real session controller (the creation-time seam `auto-preset` wraps).
#
# The unit suite fakes that seam; this is the only check against the real host.
# It boots the throwaway `wslfs` profile (see `test/probe/run.sh`), inserts
# `auto-preset-probe.mjs` by absolute path through an overlay, and asserts the
# preset the controller reports. A host that dropped `createSession` fails with
# the reason, not a skip.
#
#   test/probe/auto-preset.sh
#
# The harness must NOT already be running (the CLI would hand the arguments to
# the live instance and exit without booting a probe).
set -uo pipefail

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
. "$HERE/env.sh"

REPORT="$HERE/auto-preset-report.txt"
LOG="$(mktemp)"
rm -f "$REPORT"
trap 'rm -f "$LOG"' EXIT

OVERLAY="$(write_overlay auto-preset-probe.yml .generated-auto-preset-probe.yml \
  WORKSPACE_UNC "$UNC" \
  PROBE_UNC "$UNC\\test\\probe\\auto-preset-probe.mjs" \
  REPORT_UNC "$UNC\\test\\probe\\auto-preset-report.txt")"
# `wslfs` does not compose the plugin bundle; apply the package's own patch
# layer so the auto-preset row and the `wsl` preset exist.
PLUGIN_PATCH="$UNC\\cordis.patch.yml"

set +e
run_harness_probe "$LOG" "$REPORT" --patch "$PLUGIN_PATCH" --patch "$OVERLAY"
STATUS=$?
set -e

mkdir -p "$HERE/.scratch"
if [ -f "$REPORT" ]; then
  cat "$REPORT"
else
  cp "$LOG" "$HERE/.scratch/auto-preset-boot.log" 2>/dev/null || true
  echo "no report was written; harness output follows (kept at $HERE/.scratch/auto-preset-boot.log)" >&2
  tail -20 "$LOG" >&2
  exit 1
fi
if grep -q "AUTOPRESET FAIL" "$REPORT"; then
  cp "$LOG" "$HERE/.scratch/auto-preset-boot.log" 2>/dev/null || true
  echo "auto-preset probe reported a failing check; boot log: $HERE/.scratch/auto-preset-boot.log" >&2
  exit 1
fi
if [ "$STATUS" -ne 0 ]; then
  echo "probe exited $STATUS" >&2
  exit "$STATUS"
fi
echo "auto-preset probe passed"
