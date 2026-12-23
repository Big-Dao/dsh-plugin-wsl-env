#!/usr/bin/env bash
# Regenerate market/index.json with the harness reference plugin-market
# generator (apps/plugin-market-generator). The generator lives in the harness
# monorepo, so this script keeps a checkout of it at ONE PINNED COMMIT SHA and
# runs the generator from there against this repository's market/plugins.txt.
#
#   scripts/market-regen.sh                     clone or update to the pin, then run
#   scripts/market-regen.sh --checkout <dir>    use this harness checkout dir
#
# The checkout defaults to ~/.cache/dsh-market/deepseek-harness (override in
# scripted use with DSH_MARKET_CHECKOUT) and is only ever read from: the
# generator writes market/index.json (and market/icons/ for icons too large to
# inline) inside this repository. It never runs plugin code — it fetches
# manifests and tarballs only, the same boundary upstream documents.
#
# The harness commit is pinned (HARNESS_PIN below, or a full 40-hex commit via
# DSH_MARKET_HARNESS_SHA): never a moving branch such as `master`. In CI this
# script runs in a read-only job with no token and no persisted git credentials,
# so `pnpm install` lifecycle scripts of a third-party checkout never run beside
# write credentials. To advance the pin: DSH_MARKET_HARNESS_SHA=<sha> after
# review, or update HARNESS_PIN here.
#
# Set GITHUB_TOKEN to raise the GitHub API limit for the github_stars metric;
# without one the generator omits unavailable counts, which is allowed.
#
# pnpm comes from corepack when the host has it (CI images do); a host whose
# node has no corepack — fnm installs, for one — falls back to `npx -y
# pnpm@<version>` with the version the harness checkout pins, so the script
# runs wherever node and npm exist.
set -euo pipefail

usage() {
  echo "usage: scripts/market-regen.sh [--checkout <dir>]" >&2
  exit 2
}

# Full 40-hex commit on deepseek-ai/deepseek-harness whose plugin-market
# generator this repository's index format is tested against.
HARNESS_PIN="c6539ebc8944965a06ebcc78df817f79feaea9fb"
pin="${DSH_MARKET_HARNESS_SHA:-$HARNESS_PIN}"
if [[ ! "$pin" =~ ^[0-9a-f]{40}$ ]]; then
  echo "market-regen: harness commit must be a full 40-character lowercase hex SHA, got '$pin'" >&2
  exit 2
fi

checkout="${DSH_MARKET_CHECKOUT:-$HOME/.cache/dsh-market/deepseek-harness}"
remote_url="${DSH_MARKET_HARNESS_URL:-https://github.com/deepseek-ai/deepseek-harness}"
repo_root="$(cd "$(dirname "$0")/.." && pwd)"

while [ $# -gt 0 ]; do
  case "$1" in
    --checkout)
      [ $# -ge 2 ] || usage
      checkout="$2"
      shift 2
      ;;
    *) usage ;;
  esac
done

# Corepack resolves the monorepo's own pnpm from its packageManager field; the
# flag silences the interactive download confirmation, which has no TTY here.
export COREPACK_ENABLE_DOWNLOAD_PROMPT="0"

if [ ! -d "$checkout/.git" ]; then
  mkdir -p "$(dirname "$checkout")"
  echo "initializing harness checkout in $checkout"
  git init --quiet "$checkout"
  git -C "$checkout" remote add origin "$remote_url"
fi
echo "fetching pinned harness commit $pin into $checkout"
git -C "$checkout" fetch --depth 1 "$remote_url" "$pin"
git -C "$checkout" checkout --quiet --detach FETCH_HEAD
git -C "$checkout" clean -fdq
# The checkout must be exactly the pinned commit, never FETCH_HEAD's branch tip
# or a leftover local commit on top of it.
head_sha="$(git -C "$checkout" rev-parse HEAD)"
if [ "$head_sha" != "$pin" ]; then
  echo "market-regen: checkout is at $head_sha, not the pinned commit $pin" >&2
  exit 1
fi

cd "$checkout"

# `pnpm` the way this host can run it: corepack reads the monorepo's own
# packageManager field; the fallback reads the same field itself.
if command -v corepack >/dev/null 2>&1; then
  pnpm() { corepack pnpm "$@"; }
else
  package_manager="$(node -e 'process.stdout.write(require(process.argv[1]).packageManager ?? "pnpm")' "$checkout/package.json")"
  pnpm_name="${package_manager%%@*}"
  pnpm_version="${package_manager#*@}"
  pnpm_version="${pnpm_version%%+*}"
  echo "no corepack on this host; using ${pnpm_name}@${pnpm_version} through npx"
  pnpm() { npx -y "${pnpm_name}@${pnpm_version}" "$@"; }
fi

# The `...` suffix installs the generator together with its workspace
# dependencies (the index rule set and the manifest parser).
pnpm --filter "@deepseek-ai/dsh-plugin-market-generator..." install --frozen-lockfile

# The generator takes its file arguments relative to the invoking directory;
# absolute paths make the location irrelevant. Exit status 1 means a source
# was omitted or fell back to its cache — with one source that is a failure,
# and the written index must not be published.
pnpm --filter @deepseek-ai/dsh-plugin-market-generator start \
  --input "$repo_root/market/plugins.txt" \
  --output "$repo_root/market/index.json" \
  --title "DSH community plugins" \
  --description "Community-maintained plugins for DeepSeek Harness"

echo "regenerated $repo_root/market/index.json — commit it (and market/icons/ if it appeared)"
