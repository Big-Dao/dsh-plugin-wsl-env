#!/usr/bin/env bash
# Run the skill-discovery probe against a real distro: the composed `ctx.fs`
# (the plugin's `fs` row booted through the Loader) driven through the exact
# sequence upstream `@deepseek-ai/dsh-skill-filesystem` performs for every
# local skill root a WSL session scans — project `.agents/skills`, the user
# `~/.dsh/skills` and `~/.agents/skills` on the Windows drive — including the
# win32 `path.join` shape the host applies to a listed entry's Linux
# displayPath before resolving `SKILL.md` again. That shape skipped every
# user and project root until 2026-12-08 while the bundled (host-read) root
# kept working, so the failure was invisible to every other probe.
#
# Like substrate.sh this needs no harness boot: a Node host process plus the
# resident agent over interop. Run it from inside the distro:
#
#   test/probe/skills.sh
#
# Exit status is the verdict (0 all legs PASS, 1 any FAIL).

set -euo pipefail

# shellcheck source=probe-env.sh
. "$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)/probe-env.sh"
command -v node >/dev/null 2>&1 || { echo "skills probe: node not found (fnm env not loaded?)" >&2; exit 1; }
command -v wsl.exe >/dev/null 2>&1 || { echo "skills probe: wsl.exe not found (interop off?)" >&2; exit 1; }

# The Windows home as seen from the distro, for the user skill roots. Read
# from the Windows environment the way env.sh does; empty when the machine
# names none, and the probe then skips those legs explicitly.
USERPROFILE_WIN="$(cmd.exe /c "echo %USERPROFILE%" 2>/dev/null | tr -d '\r' || true)"
case "$USERPROFILE_WIN" in "%"*"%"|"") USERPROFILE_WIN="" ;; esac
if [ -n "$USERPROFILE_WIN" ]; then
  DSH_WSL_ENV_WIN_HOME="$(wslpath -u "$USERPROFILE_WIN" 2>/dev/null || true)"
fi
export DSH_WSL_ENV_WIN_HOME="${DSH_WSL_ENV_WIN_HOME:-}"
export DSH_WSL_ENV_DISTRO="$DISTRO"

mkdir -p "$REPO_DIR/test/probe/.scratch"
exec node "$REPO_DIR/test/probe/skill-fs.mjs"
