#!/usr/bin/env bash
# Probe wrapper for `ctx.execHosts` (`environment-wsl-spike.mjs --confined`):
# verifies daemon staging, registry protocol execution, and bwrap confinement.
set -euo pipefail

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO="$(cd "$HERE/../.." && pwd)"
cd "$REPO"

if ! command -v node >/dev/null 2>&1; then
  export PATH="$HOME/.local/share/fnm/aliases/default/bin:$PATH"
fi
command -v node >/dev/null 2>&1 || { echo "environment-wsl: node not found" >&2; exit 1; }

OUT="$(timeout 60 node "$HERE/environment-wsl-spike.mjs" --confined 2>&1)" || {
  printf '%s\n' "$OUT" >&2
  exit 1
}
printf '%s\n' "$OUT"
printf '%s\n' "$OUT" | grep -q "CONFINEMENT: PASS"
printf '%s\n' "$OUT" | grep -q "SPIKE: PASS"
