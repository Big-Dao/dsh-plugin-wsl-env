#!/usr/bin/env bash
# B0 probe: mount the compiled workspace-guard row in a real Cordis Context
# with the real ExecHostRegistry and prove the WSL-workspace admission rule.
set -euo pipefail

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
. "$HERE/probe-env.sh"
cd "$REPO_DIR"
command -v node >/dev/null 2>&1 || { echo "exec-host-workspace-guard: node not found" >&2; exit 1; }

OUT="$(timeout 30 node "$HERE/exec-host-workspace-guard.mjs" 2>&1)" || {
  printf '%s\n' "$OUT" >&2
  exit 1
}
printf '%s\n' "$OUT"
printf '%s\n' "$OUT" | grep -q "EXEC HOST WORKSPACE GUARD PROBE: PASS"
