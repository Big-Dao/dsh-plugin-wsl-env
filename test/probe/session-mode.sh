#!/usr/bin/env bash
# Probe: a historical `standard` session on a WSL UNC workspace is repaired to
# `wsl` through the real DSH 0.4 session-controller seam.
#
# The unit suite fakes that seam; this is the only check against the real host.
# It boots a throwaway copy of the probe-only `wslfs` profile under a temporary
# DSH_HOME, so the run cannot touch the user's `~/.dsh` sessions, workspace
# registry, or other DSH data. The plugin's own patch layer and an overlay
# insert the session-mode probe; the auto-preset row is disabled so the probe
# creates the historical session itself.
#
# The harness must NOT already be running (the CLI would hand the arguments to
# the live instance and exit without booting a probe).
set -uo pipefail

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
. "$HERE/env.sh"

REPORT="$HERE/session-mode-report.txt"
LOG="$(mktemp)"
rm -f "$REPORT"

[ -f "$PROFILE/package.json" ] || { echo "session-mode: no probe profile at $PROFILE; see the header of test/probe/run.sh" >&2; exit 1; }
[ -f "$PROFILE/cordis.patch.yml" ] || { echo "session-mode: no probe profile patch at $PROFILE/cordis.patch.yml" >&2; exit 1; }
[ -x "$APP/DeepSeek Harness.exe" ] || { echo "session-mode: no harness at $APP; set DSH_WSL_ENV_APP" >&2; exit 1; }
[ -f "$DST/package.json" ] || { echo "session-mode: no runtime mirror at $DST; set DSH_WSL_ENV_RUNTIME_COPY" >&2; exit 1; }

mkdir -p "$WIN_LOCAL/Temp"
PROBE_HOME_LINUX="$(mktemp -d "$WIN_LOCAL/Temp/dsh-session-mode-home.XXXXXX")" || {
  echo "session-mode: could not create a throwaway DSH_HOME under $WIN_LOCAL/Temp" >&2
  exit 1
}
PROBE_HOME_WIN="$(win_path "$PROBE_HOME_LINUX")"
PROBE_HOME_READY=0
PROBE_OK=0

cleanup() {
  rm -f "$LOG"
  if [ "$PROBE_HOME_READY" != "1" ]; then return; fi
  if [ "$PROBE_OK" != "1" ]; then
    echo "session-mode: kept the throwaway DSH_HOME for diagnosis: $PROBE_HOME_WIN" >&2
    return
  fi
  # Remove the junction itself first so a recursive delete cannot reach the
  # runtime mirror it points at, then the rest of the throwaway home.
  if ! cmd.exe /c rmdir "$PROBE_HOME_WIN\\profiles\\wslfs\\node_modules\\dsh-plugin-wsl-env" >/dev/null 2>&1; then
    rm -f "$PROBE_HOME_LINUX/profiles/wslfs/node_modules/dsh-plugin-wsl-env" 2>/dev/null || true
  fi
  rm -rf "$PROBE_HOME_LINUX" 2>/dev/null || true
}
trap cleanup EXIT

mkdir -p "$PROBE_HOME_LINUX/profiles/wslfs/node_modules" || exit 1
cp "$PROFILE/package.json" "$PROBE_HOME_LINUX/profiles/wslfs/package.json" || exit 1
cp "$PROFILE/cordis.patch.yml" "$PROBE_HOME_LINUX/profiles/wslfs/cordis.patch.yml" || exit 1
if ! cmd.exe /c mklink /J "$PROBE_HOME_WIN\\profiles\\wslfs\\node_modules\\dsh-plugin-wsl-env" "$(win_path "$DST")" >/dev/null 2>&1; then
  echo "session-mode: could not link the runtime mirror into the throwaway profile" >&2
  exit 1
fi
[ -f "$PROBE_HOME_LINUX/profiles/wslfs/node_modules/dsh-plugin-wsl-env/package.json" ] || {
  echo "session-mode: the throwaway profile has no plugin link at $PROBE_HOME_LINUX/profiles/wslfs/node_modules/dsh-plugin-wsl-env" >&2
  exit 1
}
PROBE_HOME_READY=1

OVERLAY="$(write_overlay session-mode-probe.yml .generated-session-mode-probe.yml \
  WORKSPACE_UNC "$UNC" \
  PROBE_UNC "$UNC\\test\\probe\\session-mode-probe.mjs" \
  REPORT_UNC "$UNC\\test\\probe\\session-mode-report.txt")"
PLUGIN_PATCH="$UNC\\cordis.patch.yml"

"$HERE/sync-to-windows.sh" || exit 1

export WSLENV="${WSLENV:+$WSLENV:}DSH_HOME"
set +e
env -u DSH_PROFILE -u DSH_PROFILE_DIR -u DSH_SESSION_ID \
    -u DSH_SHELL -u DSH_WEB_URL -u DSH_WSL_DISTRO -u DSH_WSL_HOME -u DSH_WSL_SHELL \
    DSH_HOME="$PROBE_HOME_WIN" ELECTRON_RUN_AS_NODE=1 \
    "$APP/DeepSeek Harness.exe" --expose-internals "$CLI" \
    --profile wslfs --patch "$PLUGIN_PATCH" --patch "$OVERLAY" --no-open --port 0 >"$LOG" 2>&1
STATUS=$?
set -e
mkdir -p "$HERE/.scratch"
if [ ! -f "$REPORT" ]; then
  cp "$LOG" "$HERE/.scratch/session-mode-boot.log" 2>/dev/null || true
  echo "no session-mode report was written; boot log: $HERE/.scratch/session-mode-boot.log" >&2
  exit 1
fi
cat "$REPORT"
if grep -q "SESSIONMODE FAIL" "$REPORT"; then
  cp "$LOG" "$HERE/.scratch/session-mode-boot.log" 2>/dev/null || true
  echo "session-mode probe reported a failing check; boot log: $HERE/.scratch/session-mode-boot.log" >&2
  exit 1
fi
if [ "$STATUS" -ne 0 ]; then
  echo "session-mode probe exited $STATUS" >&2
  exit "$STATUS"
fi
PROBE_OK=1
echo "session-mode probe passed"
