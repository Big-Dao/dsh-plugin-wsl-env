#!/usr/bin/env bash
# Probe: what a Linux-side bwrap sandbox actually governs inside a distro.
#
# This is the empirical half of the WSL sandbox design: before the plugin
# confines anything, the profile arguments below are asserted here, so the
# claims in README ("workspace-write means this, and not that") are measured
# rather than assumed. Run it from INSIDE the distro:
#
#   test/probe/sandbox.sh          # or: pnpm run probe:sandbox
#
# prereq: { command -v bwrap >/dev/null 2>&1 || echo "bwrap is not installed in this distro" >&2; } && { command -v node >/dev/null 2>&1 || echo "node is not available in this distro" >&2; }
# (the prereq line is read by run-all-when-closed.sh: a failed prerequisite
# records a SKIP with the echoed reason, not a failure)
#
# Overridable:
#   DSH_WSL_ENV_WORKSPACE   the writable root to grant (default: this checkout)
#   DSH_WSL_ENV_CMD         cmd.exe as this shell sees it (default:
#                           /mnt/c/Windows/System32/cmd.exe, for the interop check)
#
# The strict profile (`maskWindowsDrive`) is covered too: the Windows drives
# under /mnt are hidden, WSL's own /mnt/wsl/resolv.conf stays readable (the
# default /etc/resolv.conf symlink keeps resolving), the Windows binary is
# unreachable, and the workspace stays writable. The
# `writableRoots` grant is measured as well: a directory outside the workspace
# becomes writable only when the profile binds it, and its sibling stays EROFS.
# The socket-isolation stances are measured through the shipped resolver: the
# default profile can reach the user manager, `session-bus` cannot, and
# `strict` also shadows the system bus, the container sockets that exist and
# the WSL interop transport (`/run/WSL`), so a copied Windows executable fails.
# The `denyReads` masks are measured on the same shipped argv: a listed
# directory is an empty read-only tmpfs, a listed file is unreadable, the mask
# wins over a writable grant that contains it, and the shipped resolver and
# search guard are exercised against this distro's readlink and rg.
# The `networkIsolation: "none"` (`--unshare-net`) and `readonlySubpaths` legs
# verify that a fresh network namespace drops host routes while keeping the
# workspace writable, and that a read-only subpath inside a writable workspace
# refuses writes while its siblings remain writable.
#
# Exit status: 0 when every behavioural expectation holds. The WSL interop
# escape is reported as INFO, not FAIL — a Linux sandbox cannot govern a
# Windows process, and the point of recording it is to keep the claim honest.
set -uo pipefail

# A non-login shell carries no USER (wsl.exe -e included), and set -u would
# abort on the first reference. Same resolution as session-sandbox.sh.
USER="${USER:-$(id -un 2>/dev/null || echo root)}"
export USER

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO="$(cd "$HERE/../.." && pwd)"
WS="${DSH_WSL_ENV_WORKSPACE:-$REPO}"
CMD_EXE="${DSH_WSL_ENV_CMD:-/mnt/c/Windows/System32/cmd.exe}"

# This probe needs node only to READ lib/bwrap.js: the profiles below are
# derived from the shipped builder, not spelled inline. An inline copy here
# once meant a profile change would pass this probe while the plugin confined
# with something else — the exact failure lib/bwrap.js's module doc records.
if [ -d "$HOME/.local/share/fnm" ] && ! command -v node >/dev/null 2>&1; then
  export PATH="$HOME/.local/share/fnm/aliases/default/bin:$PATH"
fi
command -v node >/dev/null 2>&1 || { echo "sandbox probe: node not found (fnm env not loaded?)" >&2; exit 1; }
build_profile() { # build_profile <mode> <workspaceRoot> [mask] [roots...] — lib/bwrap.js's argv, one per line
  DSH_WSL_ENV_BWRAP_REPO="$REPO" node --input-type=module -e '
const { pathToFileURL } = await import("node:url");
// The runner workspace may sit on any drive: a raw Windows path is not a
// valid ESM specifier (protocol "d:"), so convert it to a file URL first.
const { bwrapProfileArgs } = await import(pathToFileURL(`${process.env.DSH_WSL_ENV_BWRAP_REPO}/lib/bwrap.js`).href);
const [mode, workspaceRoot] = [process.argv[1], process.argv[2]];
const maskWindowsDrive = process.argv[3] === "mask";
const writableRoots = process.argv.slice(4);
const socketMasks = (process.env.DSH_SOCKET_MASKS ?? "").split("\n").filter(Boolean);
const pidNamespace = process.env.DSH_NO_PID_NS !== "1";
const maskInterop = process.env.DSH_MASK_INTEROP === "1";
const unshareNet = process.env.DSH_UNSHARE_NET === "1";
const readonlySubpaths = (process.env.DSH_READONLY_SUBPATHS ?? "").split("\n").filter(Boolean);
const denyMasks = {
  dirs: (process.env.DSH_DENY_DIRS ?? "").split("\n").filter(Boolean),
  files: (process.env.DSH_DENY_FILES ?? "").split("\n").filter(Boolean),
};
console.log(bwrapProfileArgs({ mode, workspaceRoot }, { maskWindowsDrive, writableRoots, socketMasks, pidNamespace, maskInterop, denyMasks, unshareNet, readonlySubpaths }).join("\n"));
' "$1" "$2" "${3:-}" "${@:4}"
}
build_socket_profile() { # build_socket_profile <mode> <workspaceRoot> <mask> <masks...> — build_profile plus socket masks, session-runtime pid shape
  local mode="$1" ws="$2" mask="$3"; shift 3
  DSH_NO_PID_NS=1 DSH_SOCKET_MASKS="$(printf '%s\n' "$@")" build_profile "$mode" "$ws" "$mask"
}
# The plugin's own socket-mask resolution, one path per line; an unavailable
# probe yields no output and the legs below report INFO instead of failing.
socket_masks() { # socket_masks <mode>
  DSH_SOCKET_MODE="$1" DSH_WSL_ENV_BWRAP_REPO="$REPO" node --input-type=module -e '
import { pathToFileURL } from "node:url";
import { spawnSync } from "node:child_process";
const { socketMasksFor } = await import(pathToFileURL(`${process.env.DSH_WSL_ENV_BWRAP_REPO}/lib/socket-isolation.js`).href);
const masks = await socketMasksFor({
  mode: process.env.DSH_SOCKET_MODE,
  wslPath: "wsl.exe",
  distro: process.env.WSL_DISTRO_NAME ?? "",
  run: async (argv) => {
    const result = spawnSync(argv[0], argv.slice(1), { encoding: "utf8", timeout: 15000 });
    if (result.error) throw result.error;
    if (result.status !== 0) throw new Error(result.stderr || `status ${result.status}`);
    return result.stdout ?? "";
  },
});
console.log(masks.join("\n"));
' 2>/dev/null
}
# The exact profile the plugin ships for each mode: read-only, and the
# workspace-write grant under this probe's workspace.
mapfile -t RO < <(build_profile read-only /)
mapfile -t WW < <(build_profile workspace-write "$WS")
mapfile -t MASKED < <(build_profile workspace-write "$WS" mask)

OUTSIDE="$HOME/dsh-sandbox-probe-outside.txt"
SCRATCH="$WS/.sandbox-probe"
passed=0
failed=0

report() { # report <PASS|FAIL|INFO> <name> [detail]
  printf '%-4s  %s%s\n' "$1" "$2" "${3:+  — $3}"
  case "$1" in
    PASS) passed=$((passed + 1)) ;;
    FAIL) failed=$((failed + 1)) ;;
  esac
}

# Run a command under one profile and capture combined output + status.
run() { local -n profile="$1"; shift; bwrap "${profile[@]}" -- "$@" 2>&1; }

expect_status() { # expect_status <name> <want: zero|nonzero> <profile> <cmd...>
  local name="$1" want="$2" prof="$3"; shift 3
  local out status
  out="$(run "$prof" "$@")"; status=$?
  if { [ "$want" = zero ] && [ "$status" -eq 0 ]; } || { [ "$want" = nonzero ] && [ "$status" -ne 0 ]; }; then
    report PASS "$name"
  else
    report FAIL "$name" "status=$status out=$(printf '%s' "$out" | head -1)"
  fi
}

expect_denied() { # expect_denied <name> <profile> <cmd...>  — must fail with EROFS
  local name="$1" prof="$2"; shift 2
  local out status
  out="$(run "$prof" "$@")"; status=$?
  if [ "$status" -eq 0 ]; then
    report FAIL "$name" "the write was ALLOWED"
  elif printf '%s' "$out" | grep -qi 'read-only file system'; then
    report PASS "$name" "EROFS (bwrap's denial dialect)"
  else
    report FAIL "$name" "denied, but not in the bwrap dialect: $(printf '%s' "$out" | head -1)"
  fi
}

echo "== WSL sandbox probe =="
echo "workspace: $WS"
echo "bwrap:     $(command -v bwrap || echo 'MISSING')"
echo

if ! command -v bwrap >/dev/null 2>&1; then
  report FAIL "bwrap is installed" "install it: sudo apt install bubblewrap"
  echo
  echo "RESULT: cannot probe without bwrap (the provider fails closed in this state)"
  exit 1
fi

# 1. The functional probe the provider itself runs (upstream uses `true`).
expect_status "bwrap can create the read-only profile" zero RO true

# 2. read-only denies writes and still permits reads.
expect_denied "read-only denies a write outside the workspace" RO sh -c "echo x > $OUTSIDE"
expect_status "read-only permits reads" zero RO sh -c 'cat /etc/os-release >/dev/null'

# 3. workspace-write grants exactly the workspace root.
mkdir -p "$SCRATCH"
expect_status "workspace-write writes inside the workspace" zero WW sh -c "echo probe > $SCRATCH/inside.txt"
[ -f "$SCRATCH/inside.txt" ] && report PASS "the workspace write reached the real filesystem" || report FAIL "the workspace write reached the real filesystem"
expect_denied "workspace-write denies a write outside the workspace" WW sh -c "echo x > $OUTSIDE"
[ -f "$OUTSIDE" ] && { report FAIL "the denied write left no file"; rm -f "$OUTSIDE"; } || report PASS "the denied write left no file"

# 3b. An explicit writable root is bound; an ungranted sibling stays denied.
# The grant must live outside the workspace, so creating it needs an UNCONFINED
# shell — the detached suite runs here that way; a maintainer running this by
# hand from a confined model shell gets an explicit INFO instead of four
# meaningless failures.
GRANT="$HOME/dsh-writable-root-probe.$$"
DENIED_SIBLING="$HOME/dsh-writable-root-denied.$$"
if mkdir -p "$GRANT" 2>/dev/null; then
  mapfile -t GRANTED < <(build_profile workspace-write "$WS" "" "$GRANT")
  mapfile -t GRANTED_RO < <(build_profile read-only / "" "$GRANT")
  expect_status "an explicitly granted root is writable" zero GRANTED sh -c "echo probe > $GRANT/granted.txt"
  [ -f "$GRANT/granted.txt" ] && report PASS "the granted-root write reached the real filesystem" || report FAIL "the granted-root write reached the real filesystem"
  expect_denied "an ungranted sibling of the root stays denied" GRANTED sh -c "echo x > $DENIED_SIBLING"
  [ -f "$DENIED_SIBLING" ] && { report FAIL "the denied sibling write left a file"; rm -f "$DENIED_SIBLING"; } || report PASS "the denied sibling write left no file"
  expect_denied "read-only ignores a configured grant" GRANTED_RO sh -c "echo x > $GRANT/read-only.txt"
  rm -rf "$GRANT"
else
  report INFO "writable-root legs skipped" "run this probe from an unconfined shell (the detached suite does)"
fi

# 3c. Socket isolation: the default profile reaches the user manager, the
#     session-bus profile cannot, and strict also shadows the system bus and
#     the container sockets that exist. Masks come from the shipped resolver.
SESSION_MASKS="$(socket_masks session-bus)"
STRICT_MASKS="$(socket_masks strict)"
mapfile -t SOCKET_BASE < <(build_socket_profile workspace-write "$WS" "")
if [ -n "$SESSION_MASKS" ] && run SOCKET_BASE systemd-run --user --scope --quiet true >/dev/null 2>&1; then
  report PASS "the default profile reaches the user manager"
  mapfile -t SESS < <(build_socket_profile workspace-write "$WS" "" $SESSION_MASKS)
  expect_status "session-bus runs a plain command" zero SESS true
  expect_status "session-bus refuses systemd-run --user" nonzero SESS systemd-run --user --scope --quiet true
  while IFS= read -r socket; do
    [ -n "$socket" ] && expect_status "session-bus masks $socket" zero SESS test -c "$socket"
  done <<< "$SESSION_MASKS"
  if [ -n "$STRICT_MASKS" ]; then
    mapfile -t STRICT < <(DSH_MASK_INTEROP=1 build_socket_profile workspace-write "$WS" "" $STRICT_MASKS)
    expect_status "strict refuses systemd-run --user" nonzero STRICT systemd-run --user --scope --quiet true
    if run SOCKET_BASE test -S /run/dbus/system_bus_socket >/dev/null 2>&1; then
      expect_status "strict refuses the system bus" nonzero STRICT test -S /run/dbus/system_bus_socket
    else
      report SKIP "strict system bus leg skipped" "the system bus socket is absent outside strict"
    fi
    while IFS= read -r socket; do
      # /run/WSL is the interop DIRECTORY, not a socket: since #148 strict gives
      # it an empty read-only tmpfs instead of /dev/null, so `test -c` is false
      # by design — the `ls -A` check below is its contract. Every other mask
      # is a socket bound to /dev/null.
      [ -n "$socket" ] && [ "$socket" != "/run/WSL" ] && expect_status "strict masks $socket" zero STRICT test -c "$socket"
    done <<< "$STRICT_MASKS"
    if [ -x "$CMD_EXE" ]; then
      expect_status "strict masks the interop transport" zero STRICT sh -c 'test -z "$(ls -A /run/WSL)"'
      expect_status "strict blocks a Windows executable" nonzero STRICT "$CMD_EXE" /c "echo should-not-run"
    else
      report INFO "strict interop legs skipped" "no $CMD_EXE from this shell"
    fi
  else
    report INFO "strict socket legs skipped" "the probe found no system bus or container socket"
  fi
elif [ -n "$SESSION_MASKS" ]; then
  report INFO "socket-isolation legs skipped" "systemd-run --user is unavailable in the probe shell"
else
  report INFO "socket-isolation legs skipped" "the socket probe returned no masks (no user manager or no wsl.exe interop)"
fi

# 4. The temp area is an ephemeral mount, not the distro's /tmp.
expect_status "workspace-write writes its own /tmp" zero WW sh -c 'echo probe > /tmp/dsh-sandbox-probe.txt'
[ -f /tmp/dsh-sandbox-probe.txt ] && { report FAIL "the sandbox /tmp leaked into the distro's /tmp"; rm -f /tmp/dsh-sandbox-probe.txt; } || report PASS "the sandbox /tmp is ephemeral"

# 5. The Windows filesystem is read-only under both profiles.
expect_denied "the Windows mount is read-only" WW sh -c 'echo x > /mnt/c/dsh-sandbox-probe-win.txt'

# 6. The strict profile: the Windows drive is hidden, so the observed interop
#    escape has nothing to launch from /mnt. This is a narrowing, not a closure:
#    a Linux process can still run a Windows executable written into the
#    workspace, because WSL's binfmt dispatches on content, not location.
expect_status "the strict profile hides the Windows drives but keeps /mnt/wsl" zero MASKED sh -c 'test "$(ls -A /mnt)" = wsl'
expect_status "the strict profile keeps WSL resolv.conf readable" zero MASKED sh -c 'if [ -L /etc/resolv.conf ] && [ "$(readlink /etc/resolv.conf)" = /mnt/wsl/resolv.conf ]; then test -r /etc/resolv.conf; fi'
expect_status "the strict profile makes the Windows binary unreachable" nonzero MASKED test -x "$CMD_EXE"
expect_status "the strict profile still writes the workspace" zero MASKED sh -c "echo probe > $SCRATCH/masked.txt"
[ -f "$SCRATCH/masked.txt" ] && report PASS "the strict profile's workspace write reached the disk" || report FAIL "the strict profile's workspace write reached the disk"

# 6b. The denyReads masks (`denyReads` on wsl-shell/wsl-fs): a listed directory
#     is an empty read-only tmpfs, a listed file cannot be read, and the mask
#     wins over a writable grant that contains it.
DENY_DIR="$HOME/.dsh-sandbox-probe-deny"
DENY_FILE="$HOME/.dsh-sandbox-probe-deny.txt"
mkdir -p "$DENY_DIR"; echo "secret" > "$DENY_DIR/key"; echo "token" > "$DENY_FILE"
mapfile -t DENIED < <(DSH_DENY_DIRS="$DENY_DIR" DSH_DENY_FILES="$DENY_FILE" build_profile workspace-write "$WS")
mapfile -t DENIED_GRANT < <(DSH_DENY_DIRS="$DENY_DIR" DSH_DENY_FILES="$DENY_FILE" build_profile workspace-write "$WS" nomask "$HOME")
expect_status "a denied directory is empty" zero DENIED sh -c "test -z \"\$(ls -A '$DENY_DIR')\""
expect_denied "a denied directory is read-only" DENIED sh -c "echo x > '$DENY_DIR/new'"
expect_status "a denied file cannot be read" nonzero DENIED cat "$DENY_FILE"
expect_status "a denied path stays hidden under a writable grant that contains it" zero DENIED_GRANT sh -c "echo ok > '$HOME/.dsh-sandbox-probe-grant.txt' && test -z \"\$(ls -A '$DENY_DIR')\""

# 6c. The shipped resolver against this distro: a directory, a file and a
#     missing entry come back as d / f / skipped through the real readlink.
RESOLVED="$(DSH_WSL_ENV_BWRAP_REPO="$REPO" DENY_DIR="$DENY_DIR" DENY_FILE="$DENY_FILE" node --input-type=module -e '
import { pathToFileURL } from "node:url";
import { execFile, execFileSync } from "node:child_process";
import { promisify } from "node:util";
const { denyReadsProbeScript, resolveDenyMasks } = await import(pathToFileURL(`${process.env.DSH_WSL_ENV_BWRAP_REPO}/lib/deny-reads.js`).href);
const run = promisify(execFile);
// No wsl.exe on this path: the probe runs the same `sh -c` body locally.
const resolved = await resolveDenyMasks({
  entries: [process.env.DENY_DIR, process.env.DENY_FILE, `${process.env.DENY_DIR}/absent`],
  wslPath: "wsl.exe", distro: "",
  run: async (argv) => (await run("sh", ["-c", argv[4], argv[5], ...argv.slice(6)])).stdout,
});
// An empty HOME sends every `~` entry to `h`, the skipped-with-no-home verdict.
const noHome = execFileSync("sh", ["-c", denyReadsProbeScript(), "wsl-deny-reads", "~", "~/x"], { encoding: "utf8", env: { ...process.env, HOME: "" } });
console.log(`${resolved.masks.dirs.length} ${resolved.masks.files.length} ${resolved.skipped.length} ${noHome.trim().split("\n").join(",")}`);
' 2>/dev/null)"
[ "$RESOLVED" = "1 1 1 h 0,h 1" ] && report PASS "the shipped resolver reports a directory, a file and a missing entry" || report FAIL "the shipped resolver reports a directory, a file and a missing entry" "got '$RESOLVED'"
rm -rf "$DENY_DIR" "$DENY_FILE" "$HOME/.dsh-sandbox-probe-grant.txt"

# 6d. The shipped search guard against the real rg (needs rg in this distro;
#     otherwise the leg is skipped, not failed). A listed directory inside the
#     workspace stays out of the results for a plain relative target, for
#     "./src", for the default target and for an absolute target inside the
#     workspace — with a metacharacter in its name — while the tool's own
#     include glob comes first; a target spelled ".." is refused before rg
#     starts. The second set runs from a working directory reached through a
#     symlink (R13): a relative target still gets its exclude, an absolute
#     target is refused.
SEARCH_DIR="$SCRATCH/dsh-sandbox-probe-search"
mkdir -p "$SEARCH_DIR/ws/src/secrets" "$SEARCH_DIR/ws/d[1]/s{1}"
echo "listed" > "$SEARCH_DIR/ws/src/secrets/key.ts"; echo "kept" > "$SEARCH_DIR/ws/src/a.ts"; echo "m" > "$SEARCH_DIR/ws/d[1]/s{1}/m.ts"
ln -s "$SEARCH_DIR/ws" "$SEARCH_DIR/lp"
if command -v rg >/dev/null 2>&1; then
  SEARCHED="$(DSH_WSL_ENV_BWRAP_REPO="$REPO" SEARCH_DIR="$SEARCH_DIR" node --input-type=module -e '
import { spawnSync } from "node:child_process";
import { realpathSync } from "node:fs";
import { pathToFileURL } from "node:url";
const { searchDenyGuard } = await import(pathToFileURL(`${process.env.DSH_WSL_ENV_BWRAP_REPO}/lib/search-deny.js`).href);
const base = realpathSync(process.env.SEARCH_DIR);
const search = async (cwd, facts, entries, ...paths) => {
  const argv = ["rg", "--files", "--hidden", "--glob=*.ts", "--", ...(paths.length === 0 ? ["."] : paths)];
  const verdict = await searchDenyGuard({ argv, cwd, entries, wslPath: "wsl.exe", distro: "", run: async () => facts, resolvePath: async (linuxPath) => realpathSync(linuxPath) });
  if ("refuse" in verdict) return `refused:${verdict.refuse}`;
  return spawnSync("rg", verdict.argv.slice(1), { cwd, encoding: "utf8" }).stdout.trim().split("\n").sort().join(" ");
};
const ws = base + "/ws";
const plain = `d ${ws}/src/secrets\nd ${ws}/d[1]/s{1}\n`;
const listed = ["~/src/secrets", "~/d[1]/s{1}"];
const throughLink = `d ${ws}/src/secrets\n`;
console.log(JSON.stringify([
  await search(ws, plain, listed, "src"), await search(ws, plain, listed, "./src"), await search(ws, plain, listed), await search(ws, plain, listed, ws + "/src"), await search(ws, plain, listed, ".."),
  await search(base + "/lp", throughLink, ["~/src/secrets"], "src"), await search(base + "/lp", throughLink, ["~/src/secrets"], base + "/lp/src"), await search(base + "/lp", throughLink, ["~/src/secrets"], base + "/lp"),
]));
' 2>/dev/null)"
  SEARCH_EXPECT="[\"src/a.ts\",\"./src/a.ts\",\"./src/a.ts\",\"$(realpath "$SEARCH_DIR")/ws/src/a.ts\",\"refused:spelling\",\"src/a.ts\",\"refused:spelling\",\"refused:spelling\"]"
  [ "$SEARCHED" = "$SEARCH_EXPECT" ] && report PASS "the shipped search guard keeps listed paths out of a real rg run" || report FAIL "the shipped search guard keeps listed paths out of a real rg run" "got '$SEARCHED'"
else
  report INFO "search guard legs skipped" "no rg in this distro"
fi
rm -rf "$SEARCH_DIR"

# 6e. networkIsolation: "none" (`--unshare-net`) and `readonlySubpaths` inside
#     `workspace-write`.
mapfile -t NET_NONE < <(DSH_UNSHARE_NET=1 build_profile workspace-write "$WS")
expect_status "networkIsolation: none drops all network routes" zero NET_NONE sh -c 'test "$(awk "NR > 1 { c++ } END { print c + 0 }" /proc/net/route)" -eq 0'
expect_status "networkIsolation: none still writes the workspace" zero NET_NONE sh -c "echo ok > $SCRATCH/net-none.txt"

LOCKED_SUBPATH="$SCRATCH/locked-subpath"
mkdir -p "$LOCKED_SUBPATH"
mapfile -t RO_SUB < <(DSH_READONLY_SUBPATHS="$LOCKED_SUBPATH" build_profile workspace-write "$WS")
expect_denied "a readonlySubpath inside workspace-write is read-only" RO_SUB sh -c "echo x > '$LOCKED_SUBPATH/x'"
expect_status "sibling workspace writes succeed alongside readonlySubpaths" zero RO_SUB sh -c "echo ok > $SCRATCH/unlocked.txt"

# 7. The interop escape: a Windows binary still runs and still writes on the
#    Windows side, because it is not a Linux process. Recorded, never failed.
#    The Windows temp directory is asked of cmd.exe rather than guessed from
#    $USER, which is the DISTRO user and need not match the Windows account.
if [ -x "$CMD_EXE" ]; then
  WIN_TEMP="$("$CMD_EXE" /c 'echo %TEMP%' 2>/dev/null | tr -d '\r\n')"
  ESCAPE_POSIX="$(printf '%s' "$WIN_TEMP" | sed -e 's|^\([A-Za-z]\):|/mnt/\l\1|' -e 's|\\|/|g')/dsh-wsl-sandbox-escape.txt"
  rm -f "$ESCAPE_POSIX" 2>/dev/null
  run WW sh -c "cd /mnt/c && '$CMD_EXE' /c 'echo escaped > %TEMP%\\dsh-wsl-sandbox-escape.txt'" >/dev/null 2>&1
  if [ -f "$ESCAPE_POSIX" ]; then
    rm -f "$ESCAPE_POSIX"
    report INFO "interop escape is open" "a Windows process ran and wrote outside the Linux sandbox — inherent, documented"
  else
    report PASS "no interop escape observed" "unexpected for WSL; re-check before claiming a boundary"
  fi
else
  report INFO "interop escape not probed" "no $CMD_EXE from this shell"
fi

rm -rf "$SCRATCH"
echo
if [ "$failed" -eq 0 ]; then
  echo "RESULT: all $passed expectations held"
  exit 0
fi
echo "RESULT: $failed of $((passed + failed)) expectations failed"
exit 1
