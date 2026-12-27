#!/usr/bin/env bash
# Run the terminal probe: boot a throwaway profile, open a terminal through the
# WSL subprocess provider, and assert the shell it lands in.
#
# One-time setup is the same throwaway profile the filesystem probe uses
# (`test/probe/run.sh` documents it): `wslfs`, built from the shipped web
# template with this checkout linked. The overlay here is applied on top, so
# neither this script nor its overlay edits the profile.
#
#   test/probe/terminal.sh
#
# Every path below is derived from the machine. The overrides are listed in
# test/probe/env.sh, which this script sources.
#
# The harness must NOT already be running when this script boots it. Its CLI
# hands the arguments to the live instance and exits 0 within a second — no
# profile, no probe, no output — which is indistinguishable from a pass except
# that nothing ran. Close the app first (a leftover probe process counts too).

set -euo pipefail

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
. "$HERE/env.sh"

# Both the overlay and the probe it mounts are handed to a WINDOWS process, so they
# need the UNC spelling. The template carries placeholders; this substitutes them.
OVERLAY="$(write_overlay terminal-probe.yml .generated-terminal-probe.yml \
  WORKSPACE_UNC "$UNC" WORKSPACE_LINUX "$LINUX")"
LOG="$(mktemp)"
trap 'rm -f "$LOG"' EXIT

wsl.exe -d "$DISTRO" --exec true

# The probe opens a PTY and exits the process itself with its own status; the
# inherited POSIX DSH_* facts must not leak into the Windows process, which
# would read them as bogus paths.
set +e
run_harness_probe "$LOG" "" --patch "$OVERLAY"
STATUS=$?
set -e

grep -a '^TERMPROBE' "$LOG" || true
if [ "$STATUS" -ne 0 ]; then
  echo "probe exited $STATUS" >&2
  grep -av '^TERMPROBE' "$LOG" | tail -20 >&2
  exit "$STATUS"
fi
echo "terminal probe passed"
