#!/usr/bin/env bash
# Probe wrapper for the peripheral routes (`peripheral-routes.mjs`): read-only
# checks of plugin-update / policy detect / open-in-app on a live host, plus the
# distro substrate's list/read/missing answers over the real agent script.
#
# Unlike electron-doctor.sh, a SKIP here is NOT a failure. The /api channel
# admits only the owner browser's signed cookie, minted from a launch token
# that exists only in the host process's memory; without it a reachable host
# answers 401 and the probe reports `SKIP <n> route(s) need host auth`. That is
# the host's security contract, not a missing environment, so the closed-app
# suite passes the launch URL (with ?token=, the cloud gate's \$webUrl) and
# this wrapper only fails on a nonzero exit.
#
#   test/probe/peripheral-routes.sh --url <http://127.0.0.1:port[/?token=…]> --distro <name> [--token <launch token>]
set -euo pipefail

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO="$(cd "$HERE/../.." && pwd)"
cd "$REPO"

if ! command -v node >/dev/null 2>&1; then
  export PATH="$HOME/.local/share/fnm/aliases/default/bin:$PATH"
fi
command -v node >/dev/null 2>&1 || { echo "peripheral-routes: node not found" >&2; exit 1; }

set +e
OUT="$(timeout 180 node "$HERE/peripheral-routes.mjs" "$@" 2>&1)"
STATUS=$?
set -e
printf '%s\n' "$OUT"
[ "$STATUS" -eq 0 ] || { echo "peripheral-routes: probe exited $STATUS" >&2; exit "$STATUS"; }
printf '%s\n' "$OUT" | grep -Eq "PERIPHERAL-ROUTES: (PASS|SKIP)"
