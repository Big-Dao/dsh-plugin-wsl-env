# Upstream seam: `@` references over a WSL workspace

Status: measured and deferred (2026-10-19; checked against a
`dsh-v0.2.1-rc.2`-era upstream — the checked version was not recorded at
the time. Plugin-side behavior re-verified 2026-11-02 against the peer floor
then in force, `>=0.2.1-rc.3`; the floor has since moved to `>=0.2.3-alpha.3`
in `package.json`). Online check 2026-11-06: upstream `v0.2.2-rc.1` (2026-11-04) still mounts no
`FileReferenceTraversal`; the interface lives in open discussion
[#10264](https://github.com/deepseek-ai/deepseek-harness/discussions/10264) with no implementation. The `@` completion in
`@deepseek-ai/dsh-file-reference-local` walks the workspace with
`node:fs/promises` (`readdir` + `lstat`) from the **Windows** harness process.
For a WSL workspace that walk crosses the 9p share on every directory; the
plugin had an experimental distro-side traversal, removed from the main tree
on 2026-12-15 because it cannot be wired until upstream exposes the funnel.
This note records the cost, the seam, and the decision.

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

## Plugin-side prototype (removed from main)

An experimental consumer implemented that interface over the resident agent
(`find -printf` per directory, a single-exec segment walk for
`resolveDisplayDirectory`, and the UNC/POSIX conversions) and was unit-tested
against a fake agent. It was deliberately not wired into `cordis.patch.yml`,
and was removed from the main source, tests, build and package exports on
2026-12-15 while the seam stays unimplemented. Recover it from Git history if
the trigger below lands; do not resurrect it as a shipped module beforehand.

## Decision and trigger

**Fallback: keep the 9p walk.** `@` completion works today; it pays the
per-directory share cost above. There is no plugin-side optimization that is
safe without the seam, and the plugin does not replace the upstream module.
Maintainer observation (2026-11-06, real use): completion latency is
acceptable in practice — the human scanning the candidate list dominates the
walk, so the measured 56× is not the pain point. The seam stays a passive
wire-up when it lands (the canary watches the peer line); no active upstream
push is planned.

Recover and wire the traversal when either happens:

- upstream exposes the traversal strategy (or an equivalent injectable funnel);
- the plugin's own composition gains a way to supply the strategy without
  patching module internals.

At that point: wire the consumer, add an `@`-completion latency probe (the
traversal probe above is the baseline), and only then claim a speed-up. Until
then neither the README nor the roadmap promises one.
