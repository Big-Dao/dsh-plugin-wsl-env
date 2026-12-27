# 2026-12-27 Layer B gap closure verification

Host: WSL Ubuntu execution host (`wsl-ubuntu`), Node v26.14.0, pnpm 11.7.0.

## Passed locally

- `pnpm test` — 860 tests, 854 pass, 6 skipped, 0 fail (after LSP
  policy-snapshot hardening).
- `pnpm run lint:types` / `pnpm run build` / `node test/build-freshness.mjs` — pass.
- `pnpm run check:upstream -- --upstream /home/andy/Projects/dsh/deepseek-harness --strict-upgrades`
  — pass, DSH 0.4.0-rc.1, exec-host tools 9/9.
- `DSH_WSL_ENV_DISTRO=ubuntu bash test/probe/exec-host-workspace-guard.sh` — PASS.

## New unit/integration coverage

- `test/office-output-bridge.test.mjs` — Office output mapping, host-input
  refusal, hidden-drive fail-closed, size mismatch, non-WSL refusal.
- `test/wsl-worktree.test.mjs` — real temporary git repo through fake exec-host
  daemon: create/enter/exit, generated names, duplicate branch, read-only
  refusal, non-WSL refusal.
- `test/lsp-wsl.test.mjs` — launch argv/env, pipe handle glue, placeholder->WSL
  fs mapping and refusal paths, plus upstream `lsp-stdio` query with a fake
  language server returning POSIX workspace URIs; `wslEnvironmentPolicy`
  mirrors drive/network masks and fails closed for non-empty `denyReads` /
  non-off `socketIsolation`.
- `test/wsl-doctor-tool.test.mjs` — `exec-host.ptc-runtime` warning.

## Not completed here (requires desktop/host or upstream)

- `DSH_WSL_ENV_DISTRO=ubuntu bash test/probe/auto-preset.sh` cannot run in the
  confined WSL shell: it tries `sync:windows` into `/mnt/c/...`, which is
  read-only under the current sandbox. It failed before running the probe; no
  product regression is implied.
- Real DSH Desktop sessions: `pnpm run sync:windows` + restart has not been run;
  therefore real Office conversion, worktree UI, real language server and
  masked-drive matrix remain unverified on the desktop.
- `run_code` on WSL execution hosts stays blocked upstream (see
  `docs/upstream/proposal-ptc-execution-host.md`).

## Real desktop Layer B session (2026-12-27, after sync + restart)

- Synced Windows plugin copy contains `lsp-wsl`, `lsp-fs-wsl`,
  `lsp-subprocess-wsl`, `wsl-worktree`, `office-output-bridge` and the
  `exec-host.ptc-runtime` doctor row.
- Real `lsp` tool (clangd) in the Layer B `wsl-ubuntu` session: `goToDefinition`
  returned `.tmp-lsp-verify/main.c:1:5`, `hover` returned the function signature,
  `findReferences` returned both declaration and call sites, all as POSIX
  workspace-relative paths. `ps` showed `bwrap --ro-bind / / ... --unshare-pid
  --proc /proc --die-with-parent --tmpfs /tmp -- clangd` and the child `clangd`
  running inside the distro. An absolute path outside the workspace
  (`/tmp/outside-verify.c`) was refused by `lsp-fs-wsl` before reading.
- Real `enter_worktree` created branch/worktree `verify-wsl-worktree` under
  `.agents/worktrees/`; session `workspace-root/change` recorded the worktree
  host cwd and `bash` ran with `pwd` inside it and `git branch` set to
  `verify-wsl-worktree`.
- **Bug found and fixed:** `exit_worktree` returned
  `WORKTREE_NOT_ENTERED` because `run-code-guard` cached a `workingDirectory`
  service snapshot at plugin load (the service registered later), so host-cwd
  reads fell back to the remote-workspace marker's original root. Fixed by
  resolving `workingDirectory` lazily per call (including `setHost`) in
  `src/run-code-guard.ts`; added regression test
  `worktree bridge resolves a workingDirectory service that registers after
  run-code-guard loads`.
- Verified after fix in a writable copy of the main checkout: build passed and
  `test/wsl-worktree.test.mjs` 5/5 passed; main repo `lint:types` plus 27
  relevant tests passed. Full `pnpm test` could not complete from the current
  session because its bash runs inside the test worktree (main repo is
  read-only under the sandbox), so tests writing `node_modules/.cache` fail with
  EROFS; this is an environment restriction, not a code failure.
- The current Desktop session still needs another sync + restart to load the
  `exit_worktree` fix, exit `verify-wsl-worktree`, and remove that temporary
  worktree/branch.

## Follow-up real session (2026-12-27, after second sync + restart)

- Synced copy now carries the lazy `workingDirectory` fix (fix marker present).
- Real `exit_worktree` executed the host-cwd switch back to
  `/home/andy/Projects/dsh/plugins/dsh-plugin-wsl-env` (`pwd` main,
  branch `main`).
- The tool response then failed upstream output validation because the bridge
  returned an extra `created: false` property that the `exit_worktree` output
  schema does not allow. Fixed by splitting `ExitedWorktreeResult` (no
  `created` field) from `EnteredWorktreeResult`; added a test asserting
  `"created" in left === false`.
- Cleaned up the temporary test worktree and branch (`git worktree remove
  --force .agents/worktrees/verify-wsl-worktree`, `git branch -D
  verify-wsl-worktree`). `.agents/worktrees/.gitignore` is the pre-existing
  tracked/ignored pool marker and was left in place.
- Full `pnpm test` from the main checkout now passes: **861 tests, 855 pass,
  6 skipped, 0 fail**, including build freshness and 5/5 worktree bridge tests.
- One final sync + restart is needed to load the `exit_worktree` schema fix in
  the Desktop copy; then verify a clean `exit_worktree` response and continue
  remaining real-machine checks (`document_*` when office tools are available,
  masked-drive profile, multi-distro matrix).

## Final real-machine confirmation (2026-12-27, after restart)

- After restarting DSH with the synced schema fix, real `enter_worktree` for
  `verify-final-2` created the branch/worktree as before; real `exit_worktree`
  then returned the clean schema-valid object
  `{path, branch, baseCommit, repositoryRoot}` with no validation error.
- `pwd` returned to `/home/andy/Projects/dsh/plugins/dsh-plugin-wsl-env`,
  branch `main`; the temporary test worktree and branch were removed with
  `git worktree remove --force` and `git branch -D`. `.agents/worktrees`
  contains only its pre-existing `.gitignore`.
- Real-machine evidence now covers: WSL LSP clangd under bwrap (definition /
  hover / references + outside-workspace refusal), worktree create/enter/exit
  with host cwd switching and schema-valid exit result.
- Not exercised in this session: `document_convert`/`document_recalculate`
  (office tools were not registered in the model tool surface because the
  office skill was not loaded), masked-drive deployment mode, and
  multi-distro/architecture real-desktop matrix. These, plus upstream-blocked
  `run_code`/PTC, remain for follow-up.

## Managed runtime bootstrap: ripgrep (2026-12-27)

- Layer B `environment-wsl` / `environment-wsl-config` now verify the daemon
  `--ripgrep` target with `rg --version` >= 14.0.0 and bootstrap the upstream
  `BOOTSTRAP_RELEASES`-pinned `@vscode/ripgrep` 1.18.0 package when `rg` is
  missing/older: SHA-512 SRI of the tarball on the host (64 MiB cap), distro-side
  `sha256sum` verification of `package/bin/rg`, `--version` probe, atomic publish
  to `~/.cache/dsh-wsl/environment/ripgrep/<version>/<target>/`, symlink-guarded
  cache, and promise deduplication. `bootstrapRipgrep: false` disables installs,
  `ripgrepSource` overrides the registry, and an invalid explicit absolute
  `ripgrepPath` fails directly. Layer A still requires the distro `rg`.
- `doctor` `tools.rg` now also probes `rg --version`: missing and < 14.0.0 both
  report `warn` and name the pinned ripgrep 1.18.0 Layer B bootstrap
  (`bootstrapRipgrep: false` disables it); >= 14.0.0 reports `ok` with path and
  version. The inlined version helper/constant are parity-tested against
  `lib/environment-wsl-core.js`.
- Tests: `environment-wsl.test.mjs` 30/30 (new version, arch/build selection,
  URL/scripts, SRI mismatch, cache hit, custom source/arch, ensure/bootstrap
  paths); `doctor.test.mjs` includes old/current/missing rg and parity cases;
  full `pnpm test`: **861 tests, 855 pass, 6 skipped, 0 fail**; style 17/17,
  links/requirements/docs/syntax/build/type checks pass.
- Real distro smoke (local `sh` seams, temp HOME): downloaded the actual pinned
  `@vscode/ripgrep-linux-x64` 1.18.0 tarball from
  `https://registry.npmjs.org/@vscode/ripgrep-linux-x64/-/ripgrep-linux-x64-1.18.0.tgz`,
  passed SHA-512 SRI and executable SHA-256 verification, installed an `rg`
  reporting `ripgrep 15.0.0` (supported), and a second call returned the cached
  path without another fetch.

## Multi-distro runtime bootstrap verification (2026-12-27)

- Discovered 8 WSL 2 distros on the Windows host: `ubuntu` (26.04),
  `Debian` (13), `alpine-bt` (3.24.3), `Alpine-Test` (3.22.2),
  `FedoraLinux-44`, `openSUSE-Tumbleweed`, `debian-bt` (13), `archlinux`.
  `listDistros` returned all 8 in WSL order; `partitionWslDistros` classified
  all as user distros; `bwrapUsable` was true on all 8. `bwrap` exists on all;
  systemd is absent on Alpine and this Arch instance.
- System `rg`: ubuntu 15.1.0, openSUSE 15.2.0, debian-bt 14.1.1; missing on
  Debian, alpine-bt, Alpine-Test, Fedora, archlinux. System Node on every
  distro is missing or outside `^24.22.3 || >=26.13.1` (Debian 20.19.2,
  alpine-bt missing, Alpine-Test 22.23.4, Fedora 22.23.1, openSUSE 26.12.0,
  debian-bt 22.23.4, archlinux 26.12.1; ubuntu's is login-shell-only).
- Managed ripgrep real bootstrap succeeded on Debian (glibc/systemd/no curl),
  alpine-bt (musl/no systemd/BusyBox) and archlinux (glibc/no systemd): each
  installed the pinned tarball, verified SRI + executable SHA-256, reported
  `ripgrep 15.0.0`, and hit the cache on the second call. Caches created for
  the test were removed.
- Managed Node real bootstrap: Debian installed pinned Node `v24.22.3` via the
  host-upload fallback (system Node 20.19.2 unsupported). First Alpine run
  showed the builder chose `linux-x64` for musl; fixed to detect libc and pick
  upstream `linux-x64-musl` (arm64 musl fails clearly). Re-run extracted the
  musl archive and exposed the next requirement: the musl Node binary needs
  `libstdc++.so.6` / `libgcc_s.so.1`, absent on minimal Alpine (`apk add
  libstdc++`); the installer now prints the loader error and that remedy
  instead of only the generic completeness message.
- Minimal openSUSE has no `tar`/`gzip`/`unzip` but has `python3`; managed Node
  and ripgrep extraction now fall back to a `python3` `tarfile` extractor.
  Verified the Node upload script end-to-end with a custom PATH lacking `tar`
  (installed and ran a fake `v9.9.9` Node), and verified the python extraction
  snippet on openSUSE's python3. Test caches cleaned up; pre-existing
  Debian/Fedora/openSUSE electron caches were left untouched.
- Limitation recorded: official Linux Electron requires glibc, so Alpine
  (musl) cannot use the Electron runtime; on rc.4 Desktop where
  `daemonRuntime: electron` is required, Alpine remains unsupported. Managed
  Node musl works only after the distro supplies `libstdc++`.
