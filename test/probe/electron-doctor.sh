#!/usr/bin/env bash
# Probe wrapper for the Electron-launched doctor (`electron-doctor.mjs`):
# packs the checkout into an npm layout under the Windows temp directory and
# runs `scripts/doctor.mjs --quick` under the Desktop's Electron with
# ELECTRON_RUN_AS_NODE=1 against the real wsl.exe, requiring parity with a
# plain-Node run of the same layout. A SKIP (no Electron found) fails here:
# the closed-app suite runs on a machine that has the Desktop.
set -euo pipefail

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO="$(cd "$HERE/../.." && pwd)"
cd "$REPO"

if ! command -v node >/dev/null 2>&1; then
  export PATH="$HOME/.local/share/fnm/aliases/default/bin:$PATH"
fi
command -v node >/dev/null 2>&1 || { echo "electron-doctor: node not found" >&2; exit 1; }

OUT="$(timeout 120 node "$HERE/electron-doctor.mjs" "$@" 2>&1)" || {
  printf '%s\n' "$OUT" >&2
  exit 1
}
printf '%s\n' "$OUT"
printf '%s\n' "$OUT" | grep -q "ELECTRON-DOCTOR: PASS"
