# P0.1 peer check: 0.2.3-alpha.3 line adaptation findings (2026-11-30)

[中文](PEER-ALPHA-0.2.3.zh.md)

Status: **scratch-verified findings; applied 2026-12-01**. Successor to
[Next-step plan](NEXT-STEPS-PLAN.md) P0.1. This machine's app is upgraded to
0.2.3-alpha.3; the §2 recipe and §4 adaptation list are applied to the
working tree and synced to the runtime mirror, `pnpm test` is green, and the
desktop profile links the mirror. §5/§6 stay as the pre-upgrade application
record. The Chinese page is the authority.

## 1. Trigger and two upgrade blockers

The user asked to upgrade this machine to 0.2.3-alpha.3. The check found two
hard blockers:

1. **Peer mismatch** (measured with the host's bundled semver 7.8.5): the
   plugin's peer floor `>=0.2.2-rc.5` **does not match** `0.2.3-alpha.3`
   (`satisfies` = false; a prerelease on a higher tuple is excluded by
   semver). The host enforces peers strictly → upgrading directly rejects the
   plugin and WSL routing fails.
2. **No public alpha.3 Windows installer**: the GitHub release
   `dsh-v0.2.3-alpha.3` (2026-11-28) has only source zip/tar.gz + attestation;
   the CDN
   `download.deepseek.com/dsh-desk/bin/win-x64/{alpha,nightly,stable}/…0.2.3-alpha.3…exe`
   all 404; the built-in updater's `nightly.yml` actually serves stable
   0.2.2-rc.5. Upgrading the desktop app needs a source build or an
   internal/CI build.

## 2. The full alpha-line recipe (npm-checked)

alpha.3 is a **full framework move**, not just a dsh-* bump:

| Package | rc.5 (current) | alpha.3 line | Basis |
|---|---|---|---|
| `@deepseek-ai/dsh-*` (incl. dsh-sandbox-policy) | 0.2.2-rc.5 | **0.2.3-alpha.3** | alpha dist-tag |
| `@deepseek-ai/cordis` | 4.1.0 | **4.2.0-alpha.2** | dsh-fs alpha.3 peer `~4.2.0-alpha.2` |
| `@deepseek-ai/cordis-plugin-include` | 1.1.0 | **1.2.0-alpha.2** | next dist-tag |
| `@deepseek-ai/cordis-plugin-loader` | 1.1.0 | **1.2.0-alpha.2** | next dist-tag |
| `@deepseek-ai/schemastery` | 3.19.0 | **3.20.0-alpha.2** | dsh-tools alpha.3 dep `~3.20.0-alpha.2` |

**Bumping only dsh-* fails the build**: canary `--tag alpha` (moves dsh-*
only) reports TS2883 (schemastery 3.20.0-alpha.2's `Schema` type is not
portable; the inferred `Config` type in 14 src files needs an annotation).
Aligning cordis/schemastery removes the error.

## 3. Scratch verification result (full recipe)

Applying the full recipe in a scratch tree (working tree untouched) and
running `scratchSteps`:

| Step | Result |
|---|---|
| `pnpm install` | **PASS** |
| `pnpm run lint:build` (src/ strict build) | **PASS** — **the plugin source builds clean against the alpha line**; TS2883 gone |
| `pnpm run lint:types` (test/** + types/*.d.ts) | **FAIL** — 24 TS errors, all in test files |
| `pnpm run test:unit` | not run (lint:types failed first; scratchSteps stops) |

**lint:types failure detail** (cordis-plugin-include 1.2 API change):

| File | Errors | Cause |
|---|---|---|
| test/composition.test.mjs | 14 | `entryListSchema` export change (TS2614/2339); `applyEntryPatches` returns `PatchResult` (no longer an array, no `.filter`/`.find`); implicit any (TS7006) |
| test/cwd-prompt.test.mjs | 3 | same |
| test/cwd-prompt-tool.test.mjs | 2 | same |
| test/locales-examples.test.mjs | 1 | `entryListSchema` has no such exported member |
| test/bundle-mount.test.mjs | 1 | same |

Error codes: TS2339×9, TS7006×10, TS2614×4, TS2345×1. **No src/ errors.**

## 4. Adaptation list

1. **cordis-plugin-include 1.2 API migration** (5 test files): the
   `entryListSchema` export shape changed (per the TS2614 hint, a default
   import or a new path); `applyEntryPatches` returns a `PatchResult` object —
   replace array-style `.filter`/`.find`/indexing with the new API; add type
   annotations to remove implicit any.
2. **Peer-floor unit assertions** (test/peers.test.mjs): the hardcoded
   `>=0.2.2-rc.5` regexes/expectations update with the raised floor (the first
   verification run already showed 2 FAILs).
3. **Re-run test:unit**: after the types fix, run the full unit suite to
   confirm the **root filesystem mounts through the Loader** under cordis 4.2
   + include/loader 1.2 (with the old include/loader 1.1.0, bundle-mount
   "composed row is an entry" was 0≠14 and composition routing mount was
   false — suspected include/loader version mismatch; to confirm after
   aligning 1.2), and collect any remaining runtime delta.
4. **src/ changes expected to be small**: lint:build is already clean;
   runtime adaptation is mostly tests and the composition surface.

## 5. Application constraint and floor policy (to decide)

- **The running app is rc.5, upgrade deferred**: alpha-only peers
  (`>=0.2.3-alpha.3`, cordis `~4.2.0-alpha.2`) **do not match rc.5**. Bumping
  the working tree and `sync:windows` now would make the rc.5 host reject the
  plugin → break the running session. So **bump + adaptation + sync are
  deferred to upgrade**; the working tree/mirror stay rc.5.
- **Floor policy**: raise to alpha-only (drop rc.5) or use a cross-line range
  (admitting both rc.5 and alpha.3)? cordis `~4.2.0-alpha.2` and 4.1.0 cannot
   span with a tilde; spanning needs a union range and code compatible with
   both lines. Recommendation: switch to alpha-only at upgrade (matching the
   target app); rc.5 support rides the older plugin version.
- The adaptation can be completed and verified on a branch/scratch first,
   merged + synced at upgrade.

## 6. Next steps

1. Complete the §4 adaptation on a branch/scratch (include 1.2 API + peer
   assertions), re-run the full `pnpm test` chain green against the alpha line.
2. Resolve the alpha.3 desktop installer source (source build / internal feed).
3. At upgrade: apply the peer bump + adaptation → `pnpm run build` →
   `sync:windows` → upgrade the app → restart → verify with the closed probe
   suite.
4. Update [PEER-PARITY](PEER-PARITY.md) and the plan's P0.1 status.

## References

- [Next-step plan](NEXT-STEPS-PLAN.md) (P0.1),
  [environment-wsl refactor design](ENVIRONMENT-WSL-REFACTOR.md)
- [Peer parity](PEER-PARITY.md), [Migration policy](MIGRATION.md),
  [peer-canary script](../scripts/peer-canary.mjs)
- Upstream release: [dsh-v0.2.3-alpha.3](https://github.com/deepseek-ai/deepseek-harness/releases/tag/dsh-v0.2.3-alpha.3)
