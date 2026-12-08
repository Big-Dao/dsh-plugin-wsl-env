# Plugin market index

English · [中文](README.zh.md)

Source and published output of a community [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness)
plugin index. The harness desktop app can browse such indexes in the
**Discover** tab of its Plugins page (enable the experimental **Custom plugin
indexes** bundle first) and install a listed plugin version from there, pinned
to the exact version the index records. The format and its rules are the
harness's [plugin market index format](https://github.com/deepseek-ai/deepseek-harness/blob/master/.agents/notes/implemented/feature/2026-10-02-plugin-market-index-format.md)
agent note.

Once the Pages workflow has run, the index is published at
`https://big-dao.github.io/dsh-plugin-wsl-env/index.json` — that URL is what
**Add index source** in the app accepts.

## Files

| File | Role |
|---|---|
| `plugins.txt` | The source list: one npm package name or https Git URL per line. |
| `index.json` | The generated format-1 index, committed after each regeneration. Icons too large to inline land in `icons/` beside it. |
| `index.html` | A landing page for human visitors; the app reads `index.json`, not this page. |

## Regenerating

The index is produced by the harness's reference generator,
[`@deepseek-ai/dsh-plugin-market-generator`](https://github.com/deepseek-ai/deepseek-harness/tree/master/apps/plugin-market-generator),
which needs a harness checkout. From the repository root of this plugin:

```sh
scripts/market-regen.sh
```

The script clones or updates a shallow harness checkout (default
`~/.cache/dsh-market/deepseek-harness`; override with `--checkout <dir>` or
`DSH_MARKET_CHECKOUT`), installs the generator with pnpm through corepack — or,
on a host without corepack, `npx -y pnpm@<version>` with the version the
harness checkout pins — and runs it against `plugins.txt`. It never runs plugin code — the generator only
fetches manifests and tarballs, the same boundary upstream documents. When the
run succeeds, commit `index.json` (and `icons/` when it appears); a push that
touches `market/` then deploys the new index through the `Market pages`
workflow.

A release does this by itself: once npm serves the new version, the `Release`
workflow runs the same script and, when the index changed, commits it to
`main` as `Regenerate the market index for <version>`, which triggers the
`Market pages` deploy. A manual regeneration remains useful to refresh the
sort snapshots (GitHub stars, npm weekly downloads).

Until an index is regenerated it stays stale: listed versions, dist-tags, and
the GitHub-stars and npm-weekly-downloads sort values are snapshots taken at
generation time. What a card displays — title, description, icon, author —
comes from each plugin's locale `meta` fields and manifest, not from this
repository.
