# Upstream seam: `@` references over a WSL workspace

Status: the traversal seam remains unexposed, but the plugin-side provider is
implemented against upstream's public service-level contract (2026-12-15,
checked against `0.3.0-rc.1` source). The earlier traversal-only experiment
was measured and deferred (2026-10-19; checked against a
`dsh-v0.2.1-rc.2`-era upstream — the checked version was not recorded at
the time. Plugin-side behavior re-verified 2026-11-02 against the peer floor
then in force, `>=0.2.1-rc.3`). Upstream still has no exported
`FileReferenceTraversal`; the interface lives in open discussion
[#10264](https://github.com/deepseek-ai/deepseek-harness/discussions/10264) with no implementation. The `@` completion in
`@deepseek-ai/dsh-file-reference-local` walks the workspace with
`node:fs/promises` (`readdir` + `lstat`) from the **Windows** harness process.
For a WSL workspace that walk crosses the 9p share on every directory; the
plugin now replaces the service row instead of hooking the local traversal:
`src/file-reference-wsl.ts` extends `LocalFileReferenceService`, keeps its
host-workspace behavior, and routes WSL workspaces through the plugin's
routed `ctx.fs` (the resident agent on ext4). This note records the cost, the
remaining upstream seam, and the decision.

## The measured cost

Probe: [`test/probe/file-reference-9p.sh`](https://github.com/Big-Dao/dsh-plugin-wsl-env/blob/main/test/probe/file-reference-9p.sh)
(three runs, `node:fs` readdir walk, no ranking engine). Tree: 20 directories,
520 files, one level of subdirectories; the same tree walked from Windows over
`\\wsl.localhost\<distro>` and from inside the distro on ext4.

| Walk | Median | Samples |
|---|---|---|
| Windows over 9p (`\\wsl.localhost\...`) | **84.7 ms** | 192.5, 84.7, 63.0 |
| Distro on ext4 | **1.5 ms** | 2.4, 1.5, 1.3 |

The ratio is ~56× on this tree. Variance on the 9p side is large (63–192 ms
across three runs), which is itself the point: the cost is per-directory 9p
traffic, so it grows with the tree and is sensitive to the share's state. A
synthetic 520-entry tree is a floor for a real repository, not a ceiling.

These numbers are the *traversal* only. The fuzzy ranking, generation and
invalidation logic is not part of the measurement — it is the upstream code the
seam must keep.

## The seam

RFC addendum ① (in [rfc-wsl-workspaces.md](https://github.com/Big-Dao/dsh-plugin-wsl-env/blob/main/docs/upstream/rfc-wsl-workspaces.md))
proposes exposing the three module-internal funnels as an injectable strategy:

```ts
interface FileReferenceTraversal {
  readWorkspaceRoot(absolute: string, signal: AbortSignal): Promise<TraversalDirent[]>
  readDirectory(absolute: string, signal: AbortSignal): Promise<TraversalDirent[]>
  resolveDisplayDirectory(root: string, displayDirectory: string, signal: AbortSignal): Promise<string | undefined>
}
```

with three semantics that matter for a remote world:

- **Dirent shape**: entries stay `{ name, isDirectory(), isFile() }`; a symlink
  is neither, so the distro listing uses `find -printf '%y\t%f'` (type char `l`)
  rather than resolving links.
- **Errors**: an unreadable directory yields `[]`; an aborted caller propagates
  the abort.
- **Coordinates**: the returned absolutes stay in the root's own coordinate
  system (UNC for a distro workspace), because upstream joins children with the
  host `node:path` — a POSIX path from the distro layer would be mangled.

## Plugin-side provider

The traversal-only prototype (eventually removed from main on 2026-12-15)
could not attach to the upstream local search helpers because those helpers
remain module-private. The shipped provider instead uses upstream's public
`FileReferenceService` contract: it subclasses `LocalFileReferenceService` so
host workspaces, prompt guidance and lifecycle stay upstream-owned, and
implements the WSL branch over the plugin's routed `ctx.fs`. The bounded
index, invalidation, hidden/excluded filtering, symlink skipping and ranking
mirror the upstream `0.3.0-rc.1` local implementation.

## Decision

The service-level replacement is the shipped path: host workspaces still use
upstream's local implementation, and WSL workspaces search through the routed
filesystem instead of walking the 9p share. The earlier maintainer observation
(2026-11-06: completion latency was acceptable in practice) remains useful
context, but it is no longer the only safe deployment choice.

If upstream later exposes the traversal strategy, the provider's WSL search
can be simplified to consume it. Until a live `@`-completion latency probe is
recorded, neither the README nor the roadmap claims a specific speed-up.
