#!/usr/bin/env bash
# Machine facts the probe scripts share. Source it; do not run it.
#
# Nothing here is baked into the repository: the Windows user, its home directory
# and the distro name are all derived from the machine the probe runs on. Every
# value stays overridable through the DSH_WSL_ENV_* variable named beside it.
#
#   PROFILE  DSH_WSL_ENV_PROFILE       the probe profile directory, as this shell sees it
#   APP      DSH_WSL_ENV_APP           the harness install directory, as this shell sees it
#   CLI      DSH_WSL_ENV_CLI           the desktop CLI entry point, as a WINDOWS path
#   DST      DSH_WSL_ENV_RUNTIME_COPY  the Windows-side runtime mirror
#   DISTRO   DSH_WSL_ENV_DISTRO        the distro name; defaults to this distro
#   LINUX    DSH_WSL_ENV_WORKSPACE_LINUX  this checkout, POSIX spelling
#   UNC      DSH_WSL_ENV_WORKSPACE_UNC    this checkout, UNC spelling
#
# The DSH_WSL_ENV_* values are exported for the probe process, which reads them
# through test/probe/env.mjs or through a generated YAML overlay.

PROBE_DIR="$(cd "$(dirname "${BASH_SOURCE[0]:-$0}")" && pwd)"
REPO_DIR="$(cd "$PROBE_DIR/../.." && pwd)"

# Ask Windows for its own idea of the user profile rather than guessing a name.
# cmd.exe warns about a UNC working directory on stderr, so stderr is dropped.
win_value() {
  cmd.exe /c "echo %$1%" 2>/dev/null | tr -d '\r\n'
}

USERPROFILE_WIN="$(win_value USERPROFILE)"
LOCALAPPDATA_WIN="$(win_value LOCALAPPDATA)"
# WSL's interop can hand cmd.exe an environment without LOCALAPPDATA — observed
# with WSL 3.0.3, where `echo %LOCALAPPDATA%` comes back literally — while
# USERPROFILE is still there. Derive the missing one instead of letting every
# harness probe fail on a path that starts with "%LOCALAPPDATA%".
case "$LOCALAPPDATA_WIN" in
  "%"*"%") LOCALAPPDATA_WIN="${USERPROFILE_WIN}\\AppData\\Local" ;;
esac
WIN_HOME="$(wslpath -u "$USERPROFILE_WIN" 2>/dev/null || true)"
WIN_LOCAL="$(wslpath -u "$LOCALAPPDATA_WIN" 2>/dev/null || true)"

DISTRO="${DSH_WSL_ENV_DISTRO:-${WSL_DISTRO_NAME:-}}"
if [ -z "$DISTRO" ]; then
  echo "env.sh: not inside WSL, and DSH_WSL_ENV_DISTRO names no distro" >&2
  exit 1
fi
if [ -z "$WIN_HOME" ] || [ -z "$WIN_LOCAL" ]; then
  echo "env.sh: could not read %USERPROFILE%/%LOCALAPPDATA% through cmd.exe." >&2
  echo "env.sh: set DSH_WSL_ENV_PROFILE, DSH_WSL_ENV_APP and DSH_WSL_ENV_CLI by hand." >&2
  exit 1
fi

PROFILE="${DSH_WSL_ENV_PROFILE:-$WIN_HOME/.dsh/profiles/wslfs}"
APP="${DSH_WSL_ENV_APP:-$WIN_LOCAL/Programs/DeepSeek Harness}"
DST="${DSH_WSL_ENV_RUNTIME_COPY:-$WIN_HOME/Documents/deepseek-harness/default-workspace/dsh-plugin-wsl}"
# The CLI entry point has to be spelled the way the Windows process expects, but it
# lives inside `app.asar`, which is an archive rather than a directory: neither
# `wslpath -w` nor any existence check can walk it. Translate the string instead.
win_path() {
  case "$1" in
    /mnt/[a-z]/*) printf '%s' "$(printf '%s' "${1:5:1}" | tr '[:lower:]' '[:upper:]'):${1:6}" | tr '/' '\\' ;;
    *) wslpath -w "$1" ;;
  esac
}

CLI="${DSH_WSL_ENV_CLI:-$(win_path "$APP")\\resources\\app.asar\\dsh\\node_modules\\@deepseek-ai\\dsh-desktop-host\\lib\\cli.js}"

LINUX="${DSH_WSL_ENV_WORKSPACE_LINUX:-$REPO_DIR}"
UNC="\\\\wsl.localhost\\$DISTRO${LINUX//\//\\}"

export DSH_WSL_ENV_DISTRO="$DISTRO"
export DSH_WSL_ENV_HOME="${DSH_WSL_ENV_HOME:-$HOME}"
export DSH_WSL_ENV_WORKSPACE_LINUX="$LINUX"
export DSH_WSL_ENV_WORKSPACE_UNC="$UNC"

# WSL's interop boundary hands a Linux process's environment to a Windows
# process only for the names WSLENV lists — a plain `VAR=x app.exe` assignment
# is dropped on the floor. The probes boot the harness CLI in node mode with
# exactly that kind of assignment (`ELECTRON_RUN_AS_NODE=1`), so the flag has
# to be listed here, composed with any WSLENV the caller already had; without
# it the app boots as its GUI self and the probe never runs.
export WSLENV="${WSLENV:+$WSLENV:}ELECTRON_RUN_AS_NODE"

# Generate one overlay from its checked-in template, substituting this machine's
# values. The templates carry @NAME@ placeholders precisely so that no user name or
# distro name has to live in the repository.
#
# WRITE_OVERLAY_DIR overrides the output directory (default: the probe dir inside
# the distro). The returned path keeps the directory's own coordinate: a distro
# output returns its UNC spelling, a Windows-local output returns its drive path.
# The HMR gate needs a Windows-local overlay: since 0.2.3-alpha.1 the host hmr
# service watches the --patch overlay's directory, and chokidar's watch of a
# forward-slash UNC (the host's normalized spelling) dies with EISDIR, taking the
# hmr service down with it.
write_overlay() {
  local template="$1" output="$2"
  shift 2
  local out_dir="${WRITE_OVERLAY_DIR:-$PROBE_DIR}"
  local sed_args=() value
  while [ "$#" -gt 0 ]; do
    # A backslash is an escape in sed's replacement, so it has to be doubled.
    value="${2//\\/\\\\}"
    value="${value//&/\\&}"
    sed_args+=(-e "s|@$1@|$value|g")
    shift 2
  done
  sed "${sed_args[@]}" "$PROBE_DIR/$template" >"$out_dir/$output"
  if [ "$out_dir" = "$PROBE_DIR" ]; then
    printf '%s' "\\\\wsl.localhost\\$DISTRO${PROBE_DIR//\//\\}\\$output"
  else
    wslpath -w "$out_dir/$output"
  fi
}

# Run one throwaway `wslfs` harness probe with shared preflight, optional
# runtime-mirror sync, stale-report deletion, and sanitized environment.
#
# Usage: run_harness_probe <log_file> <report_file_or_empty> <patch_args...>
# Set HARNESS_DSH_HOME to keep a throwaway DSH_HOME instead of unsetting it.
run_harness_probe() {
  local log_file="$1"
  local report_file="$2"
  shift 2

  [ -f "$PROFILE/cordis.patch.yml" ] || { echo "no probe profile at $PROFILE; see the header of test/probe/run.sh" >&2; return 1; }
  [ -x "$APP/DeepSeek Harness.exe" ] || { echo "no harness at $APP; set DSH_WSL_ENV_APP" >&2; return 1; }
  if [ "${WSL_PROBE_SYNCED:-0}" != "1" ]; then
    "$PROBE_DIR/sync-to-windows.sh" || return 1
  fi
  if [ -n "$report_file" ]; then
    rm -f "$report_file"
  fi

  local status=0
  if [ -n "${HARNESS_DSH_HOME:-}" ]; then
    env -u DSH_PROFILE -u DSH_PROFILE_DIR -u DSH_SESSION_ID \
        -u DSH_SHELL -u DSH_WEB_URL -u DSH_WSL_DISTRO -u DSH_WSL_HOME -u DSH_WSL_SHELL \
        DSH_HOME="$HARNESS_DSH_HOME" ELECTRON_RUN_AS_NODE=1 \
        "$APP/DeepSeek Harness.exe" --expose-internals "$CLI" \
        --profile wslfs "$@" --no-open --port 0 >"$log_file" 2>&1 || status=$?
  else
    env -u DSH_HOME -u DSH_PROFILE -u DSH_PROFILE_DIR -u DSH_SESSION_ID \
        -u DSH_SHELL -u DSH_WEB_URL -u DSH_WSL_DISTRO -u DSH_WSL_HOME -u DSH_WSL_SHELL \
        ELECTRON_RUN_AS_NODE=1 \
        "$APP/DeepSeek Harness.exe" --expose-internals "$CLI" \
        --profile wslfs "$@" --no-open --port 0 >"$log_file" 2>&1 || status=$?
  fi
  return "$status"
}
