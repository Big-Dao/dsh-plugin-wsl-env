#!/usr/bin/env bash
# Regenerate market/index.json with the harness reference plugin-market
# generator (apps/plugin-market-generator). The generator lives in the harness
# monorepo, so this script keeps a shallow checkout of it and runs the
# generator from there against this repository's market/plugins.txt.
#
#   scripts/market-regen.sh                     clone or update, then run
#   scripts/market-regen.sh --checkout <dir>    use this harness checkout
#
# The checkout defaults to ~/.cache/dsh-market/deepseek-harness (override in
# scripted use with DSH_MARKET_CHECKOUT) and is only ever read from: the
# generator writes market/index.json (and market/icons/ for icons too large to
# inline) inside this repository. It never runs plugin code — it fetches
# manifests and tarballs only, the same boundary upstream documents.
#
# Set GITHUB_TOKEN to raise the GitHub API limit for the github_stars metric;
# without one the generator omits unavailable counts, which is allowed.
set -euo pipefail

usage() {
  echo "usage: scripts/market-regen.sh [--checkout <dir>]" >&2
  exit 2
}

checkout="${DSH_MARKET_CHECKOUT:-$HOME/.cache/dsh-market/deepseek-harness}"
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

if [ -d "$checkout/.git" ]; then
  echo "updating harness checkout at $checkout"
  git -C "$checkout" fetch --depth 1 origin master
  git -C "$checkout" reset --hard FETCH_HEAD
else
  mkdir -p "$(dirname "$checkout")"
  echo "cloning harness checkout into $checkout"
  git clone --depth 1 --branch master https://github.com/deepseek-ai/deepseek-harness "$checkout"
fi

cd "$checkout"

# The `...` suffix installs the generator together with its workspace
# dependencies (the index rule set and the manifest parser).
corepack pnpm --filter "@deepseek-ai/dsh-plugin-market-generator..." install --frozen-lockfile

# The generator takes its file arguments relative to the invoking directory;
# absolute paths make the location irrelevant. Exit status 1 means a source
# was omitted or fell back to its cache — with one source that is a failure,
# and the written index must not be published.
corepack pnpm --filter @deepseek-ai/dsh-plugin-market-generator start \
  --input "$repo_root/market/plugins.txt" \
  --output "$repo_root/market/index.json" \
  --title "DSH community plugins" \
  --description "Community-maintained plugins for DeepSeek Harness"

echo "regenerated $repo_root/market/index.json — commit it (and market/icons/ if it appeared)"
