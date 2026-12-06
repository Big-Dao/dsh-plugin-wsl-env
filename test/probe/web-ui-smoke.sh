#!/usr/bin/env bash
# Run the real-host Web GUI Playwright smoke probe against the runtime copy of the plugin.
#
# Starts a throwaway Harness Web server (`--profile wslfs --no-open --host 127.0.0.1 --port 0`),
# waits for `dsh web: http://...`, and drives Chromium with Playwright to verify:
#   - sidebar WSL panel entry opens without `pickerBroken` alerts
#   - sidebar `添加工作区` / `Add workspace` button is visible and enabled
#   - clicking it opens the `选择工作区目录` dialog and lists WSL distros
#
# Paths come from test/probe/env.sh. Harness must NOT already be running.
set -euo pipefail

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
. "$HERE/env.sh"

[ -f "$PROFILE/cordis.patch.yml" ] || { echo "no probe profile at $PROFILE; see the header of test/probe/run.sh" >&2; exit 1; }
[ -x "$APP/DeepSeek Harness.exe" ] || { echo "no harness at $APP; set DSH_WSL_ENV_APP" >&2; exit 1; }

"$HERE/sync-to-windows.sh"

LOG="$(mktemp)"
HARNESS_PID=""
cleanup() {
  if [ -n "$HARNESS_PID" ] && kill -0 "$HARNESS_PID" 2>/dev/null; then
    kill "$HARNESS_PID" 2>/dev/null || true
    wait "$HARNESS_PID" 2>/dev/null || true
  fi
  rm -f "$LOG"
}
trap cleanup EXIT

cd "${DSH_WSL_ENV_WORKSPACE_LINUX:-$HERE/../..}"
env -u DSH_HOME -u DSH_PROFILE -u DSH_PROFILE_DIR -u DSH_SESSION_ID \
    -u DSH_SHELL -u DSH_WEB_URL -u DSH_WSL_DISTRO -u DSH_WSL_HOME -u DSH_WSL_SHELL \
    ELECTRON_RUN_AS_NODE=1 \
    "$APP/DeepSeek Harness.exe" --expose-internals "$CLI" \
    --profile wslfs --no-open --host 127.0.0.1 --port 0 >"$LOG" 2>&1 &
HARNESS_PID=$!

WEB_URL=""
for _ in $(seq 1 60); do
  if ! kill -0 "$HARNESS_PID" 2>/dev/null; then
    echo "harness exited before advertising dsh web URL; tail of log:" >&2
    tail -20 "$LOG" >&2 || true
    exit 1
  fi
  WEB_URL="$(node --input-type=module -e '
    import { readFileSync } from "node:fs";
    import { parseWebUrl } from "./test/probe/web-ui-smoke.mjs";
    const url = parseWebUrl(readFileSync(process.argv[1], "utf8"));
    if (url) process.stdout.write(url);
  ' "$LOG" 2>/dev/null || true)"
  if [ -n "$WEB_URL" ]; then
    break
  fi
  sleep 1
done

if [ -z "$WEB_URL" ]; then
  echo "timed out waiting for dsh web URL; tail of log:" >&2
  tail -20 "$LOG" >&2 || true
  exit 1
fi

node "$HERE/web-ui-smoke.mjs" --url "$WEB_URL" --distro "$DISTRO"
