#!/usr/bin/env bash
# Mirror the RUNTIME SET of this checkout onto the Windows copy that the
# harness profiles link to.
#
# The plugin is developed inside the distro, but the harness process — and
# therefore a profile's `node_modules/dsh-plugin-wsl-env` — is a Windows process,
# and pnpm cannot link a UNC path: `link:\\wsl.localhost\...` is rewritten to
# `/wsl.localhost/...` and leaves a broken symlink. So the runtime copy is kept
# in sync explicitly instead.
#
# The mirror has exactly three consumers, and none of them reads the dev tree:
#   - the app, through package.json `exports` (lib/**) plus client.js,
#     cordis.patch.yml, agent/, locale/ and package.json itself;
#   - the doctor subprocess (scripts/doctor.mjs, spawned fresh per check);
#   - test/probe/open-in-app-patch.sh (lib/open-in-app.js, cordis.patch.yml).
# src/, client/, test/ and docs/ run from THIS checkout, never from the mirror, so they
# are excluded below along with the tool/CI artifacts and the Rust crate. If a
# future runtime entry reads a new path from the package root, add it here.
#
#   test/probe/sync-to-windows.sh
#
# Override the destination with DSH_WSL_ENV_RUNTIME_COPY (a path this shell can
# see, normally /mnt/c/...). The sync is additive on purpose: a delete-in-sync
# would let a stray file in the mirror cost someone work, and nothing here needs
# the mirror to be exact.
#
# The destination is OUTSIDE every DSH session workspace, so an agent running
# this through a confined shell must approve an escalation first: the
# workspace-write policy refuses the write, by design, and the tool layer offers
# `danger-full-access` for exactly this retry. Run it from a plain distro
# terminal to avoid the prompt.
set -euo pipefail

SRC="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
. "$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)/env.sh"   # derives DST; see its header for overrides

[ -f "$SRC/lib/index.js" ] && [ -f "$SRC/package.json" ] || { echo "not a plugin checkout: $SRC" >&2; exit 1; }
[ -f "$DST/lib/index.js" ] || { echo "no runtime mirror at $DST (create it, or set DSH_WSL_ENV_RUNTIME_COPY)" >&2; exit 1; }
# `cd` on both sides so a symlinked path cannot make the two look identical.
[ "$(cd "$SRC" && pwd -P)" != "$(cd "$DST" && pwd -P)" ] || { echo "source and destination are the same directory: $SRC" >&2; exit 1; }

# The confined shell's bind of /mnt/c is read-only; a plain terminal or a
# danger-full-access run sees the host's writable mount. Fail with the remedy
# instead of letting tar's EROFS surface as a content mismatch.
WRITE_PROBE="$DST/.dsh-sync-write-probe"
if ! ( : > "$WRITE_PROBE" ) 2>/dev/null; then
  echo "sync-to-windows: $DST is not writable; the confined shell sees /mnt/c read-only." >&2
  echo "sync-to-windows: run with danger-full-access or from a plain distro terminal." >&2
  exit 1
fi
rm -f "$WRITE_PROBE"

# One exclusion list, two consumers: tar gets --exclude=<name>, diff gets
# -x <basename>. Both match a path COMPONENT anywhere in the tree (tar's
# default is unanchored), so the copy and the verification can never drift
# apart — excluding only the copy would leave the diff walking trees the
# mirror no longer receives, and flagging them stale on the next source edit.
#
# What is excluded and why:
#   - .scratch: the probes' own run scratch (the full suite's live log is
#     appended to while this runs); .v2c/.video_agent: untracked agent
#     artifacts (.v2c can contain a socket);
#   - .cargo-home: the gitignored CARGO_HOME of the native-agent Rust builds
#     (thousands of registry/cache files) — the mirror never builds Rust;
#   - test/src/docs/types: the dev tree, run from the checkout only;
#   - agent/native/crate: the Rust crate and its local build output;
#     the shipped agents are agent/native/linux-*/dsh-wsl-agent;
#   - .archify/.worktrees/.cursor/.cargo: architecture dumps (~100 MB), git
#     worktrees and editor/cargo config — the dev tree only, and by far the
#     slowest part of the copy and the verification over drvfs;
#   - .github/.agent/.agents/.claude/.zcode/.superpowers: CI and tool
#     artifacts. .claude must ride along with .agents: its skills entries are
#     relative symlinks INTO .agents, and copying a link while excluding its
#     target leaves a dangling link the content diff cannot read;
#   - the root dev/community files: CHANGELOG, CONTRIBUTING, SECURITY, SUPPORT,
#     CODE_OF_CONDUCT, AGENTS.md, lockfiles, tsconfigs, rust-toolchain, etc.
#     README.md and LICENSE stay: they are package identity, and tiny.
# scripts/ stays whole: doctor.mjs is the runtime entry, and the sibling dev
# scripts are small enough that a per-file list would cost more fragility
# than the bytes it saves.
EXCLUDES=(
  .git node_modules .scratch .cargo-home .v2c .video_agent
  test src client types
  .github .agent .agents .claude .zcode .superpowers
  .archify .worktrees .cursor .cargo
  agent/native/crate
  CHANGELOG.md CONTRIBUTING.md CONTRIBUTING.zh.md
  SECURITY.md SECURITY.zh.md SUPPORT.md SUPPORT.zh.md
  CODE_OF_CONDUCT.md CODE_OF_CONDUCT.zh.md AGENTS.md
  pnpm-lock.yaml pnpm-workspace.yaml tsconfig.json tsconfig.build.json
  rust-toolchain.toml canary-summary.md
  .nvmrc .gitignore .gitattributes .editorconfig
)
TAR_EX=()
DIFF_EX=()
for entry in "${EXCLUDES[@]}"; do
  TAR_EX+=("--exclude=$entry")
  DIFF_EX+=(-x "$(basename "$entry")")
done

# docs/ ships with the runtime only where the package declares it: the detail
# page named in every locale's meta.detail (the host refuses a declared but
# missing document). Its other content — screenshots, archive, upstream
# snapshots — serves the repository, not the mirror, and stays excluded. tar
# cannot re-include under an excluded directory, so the declared files are
# enumerated explicitly here and copied after the tar pass.
DOCS_RUNTIME=(
  docs/DETAIL.md
  docs/DETAIL.zh.md
  docs/preview.svg
  docs/preview.zh.svg
)

# Bundle runtime dependencies must be physically reachable from the linked
# package: the host routes declared peers, but does not install a link's
# optionalDependencies. Keep this list in step with package.json dependencies
# and optionalDependencies (pinned by test/packaging.test.mjs).
RUNTIME_DEPS=(semver yaml zod diff @deepseek-ai/dsh-lsp @deepseek-ai/dsh-lsp-stdio @deepseek-ai/dsh-tool-lsp)
for dep in "${RUNTIME_DEPS[@]}"; do
  [ -d "$SRC/node_modules/$dep" ] || {
    echo "sync-to-windows: runtime dependency node_modules/$dep is missing; run pnpm install" >&2
    exit 1
  }
done
for entry in "${DOCS_RUNTIME[@]}"; do
  TAR_EX+=("--exclude=$entry")
done

# `/mnt/c` is drvfs: utime, chmod, chown and unlink on the mirror can fail with
# "Read-only file system" even though the bytes land, and an existing file may
# be reported as `Cannot open: File exists` when GNU tar tries to replace it.
# The extraction therefore skips that metadata and does not unlink; the content
# diff below is the source of truth, so metadata-only tar errors are tolerated
# while a stale or missing file still fails the sync.
TAR_ERR="$(mktemp "${TMPDIR:-/tmp}/dsh-sync-tar.XXXXXX")"
trap 'rm -f "$TAR_ERR"' EXIT
set +e
# rsync -c transfers only files whose checksum differs (a no-op run is ~1 s on
# drvfs, against ~6 s for rewriting every file with tar); tar stays as the
# fallback when rsync is not installed. Both honour the same exclusion list.
USED_RSYNC=0
RSYNC_RC=0
if command -v rsync >/dev/null 2>&1; then
  USED_RSYNC=1
  rsync -rc --no-perms --no-owner --no-group --no-times "${TAR_EX[@]}" "$SRC/" "$DST/" 2>>"$TAR_ERR"
  RSYNC_RC=$?
else
  tar -C "$SRC" "${TAR_EX[@]}" -cf - . 2>>"$TAR_ERR" | tar -C "$DST" -xf - --no-overwrite-dir --touch --no-same-owner --no-same-permissions 2>>"$TAR_ERR"
  TAR_CODES=("${PIPESTATUS[@]}")
fi
set -e

# The declared detail files: copy only when missing or different (drvfs writes
# are slow), and verify the bytes below.
for entry in "${DOCS_RUNTIME[@]}"; do
  if [ ! -f "$DST/$entry" ] || ! cmp -s "$SRC/$entry" "$DST/$entry"; then
    install -D -m 644 "$SRC/$entry" "$DST/$entry"
  fi
done

# Copy runtime dependencies separately: node_modules is excluded from the main
# tar/diff pass (it also holds the dev tree), but the mirror must be able to
# resolve these bare imports on its own.
DEPS_SAME=()
set +e
for dep in "${RUNTIME_DEPS[@]}"; do
  # Dependencies are version-pinned and immutable: an identical package.json
  # means the installed copy is the same one, so skip the slow drvfs copy.
  if [ -f "$DST/node_modules/$dep/package.json" ] && cmp -s "$SRC/node_modules/$dep/package.json" "$DST/node_modules/$dep/package.json"; then
    DEPS_SAME+=("$dep")
    continue
  fi
  mkdir -p "$DST/node_modules/$dep"
  tar -C "$SRC/node_modules/$dep" -cf - . 2>>"$TAR_ERR" | tar -C "$DST/node_modules/$dep" -xf - --no-overwrite-dir --touch --no-same-owner --no-same-permissions 2>>"$TAR_ERR"
done
set -e

# The mirror is additive: files only in the destination are allowed. A file
# that the source has but the mirror lacks or differs from is a real failure,
# even when tar reported only drvfs metadata errors.
# rsync -rc already checksummed every source file against the mirror and exits
# 0 only when all of them match. Running a full byte diff over drvfs on top of
# that second read cost ~2.8s on every probe invocation for nothing. Trust a
# clean rsync exit (still verified below for DOCS_RUNTIME and RUNTIME_DEPS),
# and keep the full diff for tar fallback (drvfs-tolerated metadata codes),
# failed rsync runs (to print the mismatches), or DSH_SYNC_FULL_DIFF=1.
DIFF=""
if [ "$USED_RSYNC" = "0" ] || [ "$RSYNC_RC" -ne 0 ] || [ "${DSH_SYNC_FULL_DIFF:-0}" = "1" ]; then
  DIFF="$(diff -rq "${DIFF_EX[@]}" "$SRC" "$DST" 2>&1 || true)"
fi
for entry in "${DOCS_RUNTIME[@]}"; do
  cmp -s "$SRC/$entry" "$DST/$entry" || DIFF="$DIFF
Files differ: $entry"
done
for dep in "${RUNTIME_DEPS[@]}"; do
  if [[ " ${DEPS_SAME[*]} " == *" $dep "* ]]; then continue; fi
  DEP_DIFF="$(diff -rq "$SRC/node_modules/$dep" "$DST/node_modules/$dep" 2>&1 || true)"
  if [ -n "$DEP_DIFF" ]; then
    # Additive mirror: a dependency file that exists only in the destination
    # (for example a nested node_modules/.bin shim left by an install) is not a
    # mismatch. Only add the failing header when the dependency has a real
    # missing/changed source file; the raw lines still feed the informational
    # "Only in $DST" note below.
    DIFF="$DIFF
$DEP_DIFF"
    if printf '%s\n' "$DEP_DIFF" | grep -qv -F "Only in $DST"; then
      DIFF="$DIFF
Runtime dependency differs: $dep"
    fi
  fi
done
PROBLEMS="$(printf '%s\n' "$DIFF" | grep -v -F "Only in $DST" || true)"
if [ "$USED_RSYNC" = "1" ] && [ "$RSYNC_RC" -ne 0 ]; then
  PROBLEMS="${PROBLEMS:+$PROBLEMS$'\n'}rsync exited ${RSYNC_RC}"
fi
if [ -n "$PROBLEMS" ]; then
  echo "sync-to-windows: content mismatch after copy" >&2
  printf '%s\n' "$PROBLEMS" >&2
  if [ -s "$TAR_ERR" ]; then
    echo "sync-to-windows: tar diagnostics:" >&2
    head -20 "$TAR_ERR" >&2
  fi
  exit 1
fi

echo "synced $SRC -> $DST"
if [ -s "$TAR_ERR" ]; then
  echo "sync-to-windows: drvfs metadata warnings ignored (content verified)" >&2
  head -10 "$TAR_ERR" >&2
fi
if printf '%s\n' "$DIFF" | grep -q -F "Only in $DST"; then
  echo "note: the mirror holds files this checkout does not (additive sync never deletes):" >&2
  printf '%s\n' "$DIFF" | grep -F "Only in $DST" | head -20 >&2
fi
echo "mirror content verified"
