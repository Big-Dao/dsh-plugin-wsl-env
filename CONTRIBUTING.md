# Contributing

[中文](CONTRIBUTING.zh.md)

This document covers the development loop, the gates a pull request must pass, and
the conventions this repository uses.

## Prerequisites

| Requirement | Notes |
|---|---|
| Windows 10 or 11 | the plugin targets Windows only |
| WSL2 with at least one distro | `wsl.exe -l -v` lists the installed distros |
| `bubblewrap` in the distro | `sudo apt install bubblewrap`. The sandbox fails closed without it. |
| Node 22.19+, or 24 | the versions CI runs. `engines` requires `^22.19.0 \|\| >=24.0.0`, the harness host's own floor. |

## Toolchain

The plugin is loaded into the DSH process: DSH services are declared in
`peerDependencies` and resolved by the host, while third-party runtime
dependencies are declared in `dependencies` (currently the `yaml` parser/editor and
`semver`) and installed by the package manager normally. The repository
no longer keeps a zero-runtime-dependency rule.

Developing and running the gates do have dependencies. The tests import pinned
`@deepseek-ai/*` packages — the composition test runs the loader's real patch
algorithm, and the boot test starts a row through the real Loader — so a fresh
checkout needs one `pnpm install` before the gates pass.

The two shipped `dsh-wsl-agent` binaries are tracked by Git LFS. Run
`git lfs install` once before cloning (or `git lfs pull` in an existing
checkout); without it those paths hold pointer files, and every check that
needs the real executable — the agent-backed tests, the probes and `npm pack`
— would be looking at pointers instead of the agent.

Those pins are deliberate, and they split by role. The `@deepseek-ai/*`
`devDependencies` stay exact so the gates and the `docs/PEER-PARITY.md` audit
name one reproducible line (the toolchain deps — typescript, yaml,
`@types/*` — ride ranges and move by hand). The `peerDependencies` are floors — `>=` for the `@deepseek-ai/dsh-*`
packages, caret for `@deepseek-ai/cordis` and `@deepseek-ai/schemastery` — so
an app that ships a newer harness keeps installing the plugin without waiting
for a plugin release. A floor is still raised on purpose, not by drift: it
moves in the commit that matches a harness release, with the parity comparison
and the gate chain re-run, and the weekly peer-canary
(`.github/workflows/peer-canary.yml`) resolves the `next` dist-tag into a
scratch tree and flags when the line has moved past the floor. Its companion
is `pnpm run check:upstream`, which reads a real harness checkout
for the seams the types do not promise; every seam and its detector is listed
in `docs/UPSTREAM-SEAMS.md`, and `lint:docs` (R9) keeps that registry
complete. Adoption has no telemetry behind it by design; `pnpm run
adoption:snapshot` reads the public npm downloads API and appends a dated
row to `docs/superpowers/adoption.md`, a count of registry fetches (CI and
mirrors included) whose trend — not its absolute value — is the signal. One semver
limit is worth knowing: a floor range cannot name future prerelease lines —
the first rc of a future line does not satisfy `>=0.4.1-alpha.2`, because the spec admits a
prerelease only against a comparator on its own `[major, minor, patch]` tuple
— so a brand-new rc line warns until the floor rises; same-line rcs and every
stable release never do.

The plugin subclasses peer classes and mirrors peer protocol, so the range
says nothing about the parity claims: those are re-verified per floor raise.

pnpm runs the scripts in this repository, pinned through the `packageManager`
field (corepack resolves it). Treat `pnpm run <script>` as the reference
toolchain.

Lint is ESLint with typescript-eslint (`pnpm run lint:style` runs
`scripts/lint-ts-rules.mjs` over `src/`); there is no Prettier. The remaining
checks are built from Node builtins: `test/style.mjs` verifies the rules
`.editorconfig` states, and it checks that every `files` entry still matches
tracked content and every `exports` target still exists. The syntax pass inside
`pnpm test` uses Node's own parser.

Exactly three dependencies run install scripts (`@deepseek-ai/dsh-subprocess-local`,
`koffi`, `node-pty` — the native pieces); they are allow-listed in
`pnpm-workspace.yaml` and everything else builds nothing.

## The type gate

`lint:types` runs `tsc --noEmit` under `strict` with `checkJs` over what is NOT
generated — `test/**`, ambient `types/*.d.ts`, `scripts/doctor*.mjs`, and
`client/**` (with `client/types.d.ts`) — and the types come from the peer
packages' own `.d.ts`: nothing is invented twice. `types/dsh-services.d.ts`
pulls in the `declare module '@deepseek-ai/cordis'` augmentations the service
packages ship, so `ctx.fs`, `ctx.shell`, `ctx.sandboxPolicy` and friends are
typed; it declares nothing itself and ships nowhere.

The probe scripts under `test/probe/` are inside the gate as well. The sources
under `src/` are checked by the build program itself (`strict`,
`noEmitOnError`), which is strictly stronger than checking their emitted
JavaScript. The shipped artifact was checked first because it is where protocol
drift with the pinned peers hurts; the tests and probes came next, and the
errors they surfaced were real — a test that pinned a raw number into an argv,
a couple of hand-written JSDoc contracts wider than the code (`wslErrorCode`,
`gitSpawnRewrite`) and narrower than their seams, and one
accepted-but-never-enforced byte-window cap in the distro-routed file service,
found because a fake hands the confinement seam an `"full"` enforcement the core
itself never reports.

Three patterns keep the check honest:

- A subclass's own config keys are declared as a type mirroring its
  `static Config` schema and read through one explicit cast — the schema and
  the type can then only drift apart visibly.
- A test double is typed as the slice of the seam it scripts (a duck
  `@typedef`) and reaches the seam's declared type through one documented cast
  at the injection point — the cast states which contract the double stands in
  for, instead of silencing the mismatch with `any`.
- `@ts-expect-error` is allowed exactly when the suppressed error names a real
  upstream seam gap, carries the reason inline, and the gap is written up — in a
  `docs/UPSTREAM-*.md` tracking doc when the fix is an upstream ask (the
  `LocalBashExecutor.spawnSpec` seam has one), or in the source comment itself
  when the honest fix needs a protocol decision this package owns. The current
  exception is the `spawnSpec` seam; it is a published finding, not a silencer.

## The build

The plugin must be loadable from a bare checkout: the harness has no
transpilation layer, the Windows runtime mirror is a copy of the tree, and the
tests exercise `lib/*.js` and `client.js` — the published artifacts — rather than
the sources. Server sources live in `src/` (built to `lib/`), web client sources
live in `client/` (bundled to root `client.js`), and all artifacts stay COMMITTED.
`pnpm run build` (`scripts/build.mjs`) runs one pass — `tsc -p tsconfig.build.json`
emitting every `src/*.ts` as JavaScript plus its declaration (imports name the
artifact `./x.js`, which `nodenext` resolves through the TypeScript source), plus
`esbuild` bundling `client/index.js` (`client/*.js`) into normalized `client.js` —
then prunes declarations under `lib/` that no source owns.

Rules that keep this honest:

- Never edit a generated file under `lib/` or the built `client.js` — each
  module doc (or `client.js` banner) names the source to edit and `lint:build`
  fails the moment any artifact drifts. Review `src/` and `client/` for the
  canonical sources.
- `lint:build` (`test/build-freshness.mjs`) enforces that the corpus is closed
  — every `lib/*.js` has its `src/<name>.ts`, every source has both artifacts,
  plus root `client.js` — then runs the same build script
  (`scripts/build.mjs --outDir <scratch>`) into a scratch directory and
  byte-compares what it emitted with what is committed. The check never writes
  to `lib/` or `client.js`: a check, not a rebuild; the remedy for drift is
  `pnpm run build` plus a commit. It runs inside the parallel `test:static` gate alongside `test:syntax`.
- Built `lib/` artifacts and `client.js` stay out of `checkJs`: `tsconfig.json`
  covers `test/**`, ambient `types/*.d.ts`, `scripts/doctor*.mjs`, and
  `client/**` (with `client/types.d.ts`), while `src/` is type-checked by the
  build program with `noEmitOnError`, so a broken build never overwrites `lib/`.
- Every JavaScript export carries its `types` condition (enforced by
  `lint:style`), so downstream resolves these declarations; there is no
  second, hand-written type surface.
- The protocol message union and friends are the single home now: consumers
  import them (`@typedef {import("./agent-protocol.js").AgentMessage}
  AgentMessage`) instead of restating them, which is how `lib/agent.js` and
  the script-driven tests read them.

### Adding a module

1. Write `src/<name>.ts`; imports name the artifact (`./x.js`), which
   `nodenext` resolves through the TypeScript source. Move every type into the
   signature, keep the prose, and keep every exported NAME — types included,
   since consumers import them (`import("./paths.js").DistroPath`). Close the
   module doc with the note that names the generated artifact.
2. `pnpm run build`, then `pnpm test`. There is no exclude list to maintain and
   no registration step: the build and `lint:build` derive everything from
   `src/`, and `lib/` is generated output — never edit it by hand.
3. If the module gets a row of its own on the Plugins page, add its display
   metadata as `locale/<name>/en.json` and `locale/<name>/zh.json` — a
   `meta.title` / `meta.description` pair each — and expose both through
   `exports` (`./<name>/locale/en.json`, `./<name>/locale/zh.json`), which is
   what that page reads before falling back to the package `description`. The
   bundle's own pair is `locale/en.json` / `locale/zh.json`, and `subprocess`,
   `picker`, `shell-env` and `auto-preset` carry theirs. One runtime catalog
   set is not an `exports` entry: `locale/doctor/*.json` localizes the
   standalone CLI's fixed skeleton and is read from the package root by the
   script itself. `files` already ships
   `locale/**/*.json`, and `lint:style` fails an `exports` target that does not
   exist.

## Keeping the preset copy in step (`preset-wsl`)

`cordis.patch.yml`'s `preset-wsl` is a derived copy of the app's own standard
preset (`packages/bundle/web-app/presets/standard.patch.yml`): the standard
mode's rows, mounted on the distro's shell and filesystem. A row the app adds
to its own preset is missing from every WSL session until the copy is
regenerated, and the pinned dependency tree ships no preset to compare against
— which is how the rc.2 line's office tool, bundled skill root and subagent
switch went missing for a whole release line.

`pnpm run preset:sync` (`scripts/preset-sync.mjs`) pins the copy to one
reproducible line. `test/fixtures/standard.patch.dsh-<version>.yml` is the
upstream file of the line the dev pins name; the script parses both files with
the include's own `!!js` dialect, passes the upstream rows through exactly the
changes the copy documents (the plugin's own rows, the fixed shell-tool
choice), and compares row by row, in order, nested groups included. `pnpm
test` runs the same check. The snapshot's name must equal the exact version
`devDependencies` pins `@deepseek-ai/dsh-fs` at, so raising the pins without
refreshing it fails the check; `--upstream <file>` takes any preset from a
harness source tree, to preview the differences before the pins move.
`--write` regenerates `preset-wsl` from the snapshot (keeping the realm
wrapper, plugin-authored rows and explanatory comments) and writes only after
the parsed result passes the same `parityDiffs` check.

To follow a newer line:

1. Replace the snapshot with the new tag's `standard.patch.yml`: in a harness
   source tree, `git show <tag>:packages/bundle/web-app/presets/standard.patch.yml`;
   the published `@deepseek-ai/dsh-web-app` tarball carries the same file.
2. Run `pnpm run preset:sync -- --upstream <file>` to preview what moved upstream; run without `--upstream` to compare the pinned snapshot.
3. Run `pnpm run preset:sync -- --write` to regenerate `preset-wsl`; the script refuses to write when validation fails.
4. Raise the pins, rename the snapshot's pinned-line comment and commit both together.

## The development loop

1. Clone the repository inside the distro. Most contributors develop there.
2. Edit the source (`src/`, `client/`, `scripts/doctor/`, etc.).
3. If you changed `src/` or `client/`, run `pnpm run build` to regenerate `lib/` and `client.js`.
4. Run the gates below.
5. Run `pnpm run sync:windows` to update the Windows mirror, then restart the DSH app. The app loads the Windows mirror (see below), so a restart without the sync just reloads the old code; a running process also caches ES modules.

### The runtime mirror

A DSH profile can only link a Windows path. pnpm rewrites
`link:\\wsl.localhost\...` into a broken `/wsl.localhost/...` symlink, so the
harness cannot load the plugin from a distro checkout.

The Windows copy under `default-workspace/dsh-plugin-wsl` is a runtime mirror. Sync
it before launching the app:

```bash
pnpm run sync:windows
```

The mirror destination sits outside a session workspace. An agent that runs the
sync from a confined shell is refused by the `workspace-write` policy and has to
approve a wider permission for that one command. Run the sync from a plain distro
terminal if you would rather not see the prompt.

## Gates before a pull request

| Command | Covers | Needs a harness |
|---|---|---|
| `pnpm test` | style checks, relative links, requirement citations, doc consistency, syntax pass, build consistency, type check, and unit tests | no |
| `pnpm run lint:links` | relative Markdown links in README, CONTRIBUTING, AGENTS and `docs/**` | no |
| `pnpm run test:coverage` | unit tests with coverage, then the per-module gate: every `lib/*.js` measured or allowlisted, per-module floors 85/70/60 | no |
| `pnpm run test:red-before` | the red-before gate: for a `fix:` commit, or any commit/range that changes `src/` runtime sources together with candidate test files (`test/*.test.mjs` or `test/style.mjs`) regardless of subject (including `Release`), checks the parent out into a throwaway worktree, overlays `test/` paths, and requires at least one test that is red on the parent and green on the commit; red on both sides is an error, never a catcher. Non-`fix:` units touching only tests or only `src/` without candidate tests are skipped. CI runs it on pull requests and pushes to `main` with the whole range as one unit | no; needs full git history (not a shallow clone) |
| `pnpm run test:browser` | the web client rendered in headless Chromium: layout, visibility, clicks, badge effect timing, panel list, remote-workspace display adapters and mapped-drive previews; V8 line/function coverage per `client/*.js` against the floors in `test/browser/client-coverage.json` | no; `pnpm exec playwright install chromium` once |
| `pnpm run lint:style` | style and lint rules | no |
| `pnpm run lint:build` | the build-freshness check: `src/` and `client/` artifacts exist and committed `lib/` and `client.js` bytes match a real build | no |
| `pnpm run lint:types` | the TypeScript check over `test/**`, `types/*.d.ts`, `scripts/doctor*.mjs`, `scripts/doctor/**/*.mjs`, and `client/**` (`tsc --noEmit`) | no |
| `node test/shipped-scripts.test.mjs` | executing tests for the shipped scripts: `bash -n` over every shell script, PowerShell parse and argument refusal for `open-wsl-vscode.ps1`, the read-only report and `--fix` refusal for `diagnose.sh`, the argument gate and pre-import refusal for `bootstrap-import.sh`; `bootstrap.sh --install` runs for real in the `test/agent-container.mjs` container matrix | yes (part of `test:unit`); the PowerShell case needs the WSL interop and skips without it |
| `pnpm run preset:sync` | `preset-wsl` against the snapshot of the pinned line's standard preset, row by row; `--write` regenerates from the snapshot only after validation; `pnpm test` runs the comparison | no |
| `pnpm run e2e:install` | packed-tarball install/upgrade/uninstall into a temporary `DSH_HOME`; the newest published → current leg boots the profile with an overlay probe and asserts the three takeovers mount | yes; Windows + WSL |
| `pnpm run doctor` | the environment prerequisites, peers and caches (`--json` for scripts; `diagnose` is the read-only alias) | no; inside the distro |
| `pnpm run probe` | filesystem behaviour against a real distro | yes |
| `pnpm run probe:sandbox` | what bubblewrap confines and what it does not, including the socket-isolation stances and the strict interop-transport mask | no |
| `pnpm run probe:cache-write` | the writable-root grants through the per-command profile and the session runtime | no; inside the distro |
| `pnpm run probe:sandbox-shell` | the confined executor through a real boot | yes |
| `pnpm run probe:interop-shell` | resident and one-shot interop for drive and copied executables, with and without the `/mnt` mask | yes |
| `pnpm run probe:terminal` | the terminal provider | yes |
| `pnpm run probe:substrate` | the agent filesystem substrate over a real `wsl.exe` transport | no; inside the distro |
| `pnpm run probe:watch` | the in-distro watcher over a real directory | no; inside the distro |
| `pnpm run probe:agent` | the resident-vs-one-shot fallback parity legs | no; inside the distro |
| `pnpm run probe:exec` | the agent-backed execution handle: timeout, kill, cwd failure | no; inside the distro |
| `pnpm run probe:missing-wsl` | how a `wslPath` that cannot start is reported | yes |
| `pnpm run probe:picker` | the picker's root level, its refusals and its cap | yes |
| `pnpm run probe:gui-preview` | the routed backend's stat/listing/1 MiB page-read latency (p50/p95 budgets) | no; inside the distro |
| `pnpm run probe:file-reference` | the `@`-reference traversal: 9p walk vs the distro's ext4 | no; inside the distro |
| `pnpm run probe:fs-routing` | the root-plane router: distro coordinate, host plane, cross-distro fence | yes |
| `pnpm run probe:mode` | which POSIX-mode facts survive the share | no; Windows Node |
| `pnpm run probe:sandbox-off` | the documented opt-out on both providers | yes |
| `pnpm run probe:session-sandbox` | the ADR 0001 primitives: user manager, transient scope lifetime, `/tmp` sharing and `--unshare-pid` behavior | no; from a real WSL terminal, not inside DSH |
| `pnpm run probe:electron-doctor` | the doctor launched the way the panel launches it — the Desktop's Electron (`ELECTRON_RUN_AS_NODE=1`) over an npm-installed layout — against a real distro, requiring the same check set as a plain-Node run of that layout and no `error`; SKIP when no Electron is found (the closed-app suite treats that as a failure) | yes; DeepSeek Harness Desktop installed |
| `pnpm run probe:peripheral-routes` | real-host read-only probe: the plugin-update version route, policy detect, open-in-app refusal branches and `@` file-reference traversal; without a launch token the route steps SKIP (host auth contract) and exit 0 — the cloud gate passes the same tokened launch URL as web-ui-smoke | yes; with a reachable DSH Web GUI |

Every script above is wired in `package.json`. `pnpm test` runs `test:static`
first (`scripts/run-static-checks.mjs` invokes `lint:style`, `lint:links`,
`lint:requirements`, `lint:docs`, `test:syntax`, `lint:build` and `lint:types`
directly under `node` on a bounded concurrency pool — default 4, overridable
with `DSH_STATIC_CONCURRENCY` — and reports every failure after all tasks
finish rather than stopping at the first error; steps inside `lint:style`
still run sequentially), then runs `test:unit`. `test:syntax` also runs its
per-module `node --check` probes on a bounded worker pool.
`prepublishOnly` runs `pnpm test` again at publish time, so a broken gate stops a
release before the upload.

CI runs the static chain (`lint:style`, `lint:links`, `lint:requirements`,
`lint:docs`, `test:syntax`, `lint:build`, `lint:types`) once in a dedicated `static`
job on `ubuntu-latest`, and runs `test:unit` in a matrix of Node 22 and 24 on
`ubuntu-latest` and `windows-latest` with two weight-balanced parallel shards per leg (packed by measured weights in `scripts/test-shard.mjs` into explicit file lists instead of Node's path-hash `--test-shard`, and each shard runs on its own VM); the `static`
job and unit shards start together without `needs` ordering. CI also runs
`pnpm run test:coverage` on Node 24, and `pnpm run test:browser` on one Ubuntu
runner with a cached Chromium install. Local `pnpm test` (and `prepublishOnly`)
still runs `test:static` followed by `test:unit`. The Windows runners are
there because the plugin targets Windows; the coverage thresholds need Node 22.8 or
newer, which is why that job runs on one version.

`.github/workflows/cloud-wsl-gate.yml` adds an independent hosted DeepSeek
Harness Desktop and WSL gate. On pushes and pull requests targeting `main` that
touch the plugin sources, composition, probes or that workflow (and on manual
`workflow_dispatch`), it first downloads the official prebuilt Windows Desktop installer for the
pinned `HARNESS_VERSION` from the official CDN (`download.deepseek.com`;
`develop` channel preferred for prereleases, `stable` for stable releases),
records its sha256, verifies its Authenticode signature against the official
signer and matching `dsh --version`, and installs it silently. If download,
verification or install fails (or manual `workflow_dispatch` sets
`force_source_build=true`), it falls back to building the unsigned Windows
Desktop package from the upstream tag on `windows-latest` — that source-build
output is cached by pinned tag and workflow recipe, and that cache is neither
restored nor saved on the official-binary path —
provisions Ubuntu 24.04 through `.github/actions/provision-wsl`, uses
the desktop app's bundled CLI to create a `wsl` profile, installs the local
checkout into that profile, verifies the composed dump contains
`dsh-plugin-wsl-env`, launches the desktop app's configured Web service and waits
for HTTP readiness, verifies the in-distro bwrap workspace fence, prepares a
`wslfs` probe profile plus a second Ubuntu instance and Node/systemd prerequisites, stops
the Desktop process, and runs
`test/probe/run-all-when-closed.sh --include-fs`. The suite is green only when
every selected probe reports PASS and there are no SKIP or NOT RUN entries, and
the complete log/results evidence is present. `test/cloud-wsl-gate.test.mjs`
checks only workflow/file drift and is not runtime evidence.
The suite has 21 default entries (plus `run.sh` with `--include-fs`, 22 total):
`terminal.sh`, `mode.sh`, `missing-wsl.sh`, `sandbox.sh`, `cache-write.sh`,
`sandbox-shell.sh`, `interop-shell.sh`, `sandbox-off.sh`, `picker.sh`,
`two-distro.sh`, `fs-routing.sh`, `agent.sh`, `agent-restart.sh`, `watch.sh`,
`substrate.sh`, `skills.sh`, `exec.sh`, `native-session.sh`, `auto-preset.sh`,
`environment-wsl.sh`, and `electron-doctor.sh`. It verifies real Desktop
startup, profile composition, closed-app behavior, Linux and Windows filesystem
routing, resident/native agent behavior, bwrap boundaries, Terminal, Picker,
multiple distros, watcher invalidation, session runtime, and automatic preset
selection. The workflow uploads the composed profile, Desktop logs, full probe
log and results, and probe reports even on failure.

The rows marked "no; inside the distro" (`substrate`, `watch`, `agent`, `exec`)
still need Windows and WSL2, but no harness boot and no profile: run them from a
distro terminal with Node available, and they reach `wsl.exe` through interop.

Two conveniences for the real-machine set. `pnpm run probe:all-closed` launches
the complete closed-app suite, including `run.sh`, in a detached WSL worker.
The worker closes ordinary DeepSeek Harness processes automatically and refuses
to run if a stale `--profile wslfs` probe instance is present.
The launcher stays in the foreground: it streams the worker's log live, waits
for the worker, and exits with its verdict (0 FULL PASS, 1 failures,
2 incomplete), so the terminal shows exactly when the suite finished. The
worker is setsid-detached: closing the terminal never kills a running suite;
the log and results files still receive the verdict.
`test/probe/run-all-when-closed.sh --include-fs --wait-only` preserves the
explicit manual-close workflow. By default real suites schedule probes with
`DSH_WSL_ENV_PROBE_JOBS=3` in two overlapping lanes (`1` restores the legacy
fully serial order): probes that boot the shared `wslfs` profile, plus
`mode.sh` (which writes `~/.dsh-fsprobe/mode` inside `run.sh`'s probe root)
and any unlisted probe run sequentially on one serial lane, while audited
distro-only probes (no Harness boot, no global `pkill`, unique scratch paths)
run longest-first on a bounded pool alongside it. `agent-restart.sh`
(`pkill -f wsl-agent`) runs exclusively after both lanes join. Probe outputs
are captured per probe and flushed by the main process as the sole writer, so
log and results formats are unchanged; a `slowest probes (wall time):` top-8
list is printed at the end. The package command writes the shared log and
results files under `test/probe/.scratch`; the detailed result contract remains
`FULL PASS` only when every selected probe passes (22/22 with `run.sh`, 21/21
without), with no SKIP or NOT RUN entries. `sync-to-windows.sh` trusts a clean
`rsync -rc` exit code instead of re-reading the whole drvfs mirror in a second
`diff -rq` pass (keeping `DOCS_RUNTIME` and `RUNTIME_DEPS` checks;
`DSH_SYNC_FULL_DIFF=1` forces a full diff) and now fails immediately on a
non-zero `rsync` exit instead of ignoring it. The
interoperability shell matrix uses the `wslfs` profile, systemd and a lingering
user manager; it fails when Windows interoperability or its temporary marker
cannot be verified.

**Runner labels.** The Windows unit matrix can run on GitHub-hosted
`windows-latest`; the hosted Cloud WSL Gate provisions WSL itself. If a
self-hosted Windows+WSL runner is later added, give it a custom label such as
`self-hosted-wsl` rather than the hosted `windows-latest` label, and update
every matrix / `runs-on` / fork-gate reference together. The release
workflow's `npm-publish` environment
intentionally has no required reviewers (single-maintainer decision).

The `probes` job in `.github/workflows/ci.yml` is a separate manual-only
self-hosted probe entry. It runs only for `workflow_dispatch`, accepts a
self-hosted Windows+WSL runner label, and reports missing prerequisites as
explicit probe status rather than as a hosted-suite success. It is not the
Cloud WSL Gate and does not replace the gate artifact requirements above.

Also note the install steps carry `--config.minimum-release-age=0` (pnpm 11.7's
lockfile re-verification ignores `minimumReleaseAgeExclude`; the flag is the
documented remedy in `release.yml`). The restore condition and all seven call
sites are recorded in `pnpm-workspace.yaml` and tracked by #52.

## Adding a test

Choose the layer by what the test needs.

| Layer | Location | Use it for |
|---|---|---|
| Unit test | `test/*.test.mjs` | pure logic: path translation, listing, shell argument building, terminal helpers |
| Probe | `test/probe/` | behaviour that needs a real distro, a real profile, or bubblewrap |

Unit tests run under `node --test`. The `test:unit` and the `test:coverage` lists
in `package.json` name their files explicitly; a test that only touches this
repository belongs in both. Keep the lists synchronized without duplicate entries.

Both scripts run their list under `scripts/test-watchdog.mjs`, which bounds the
whole run at 300 s (`DSH_TEST_WATCHDOG_MS` overrides). `node --test` has no
per-file deadline, so a script-style file that leaves a handle alive behind an
unsettled top-level await would otherwise hang the gate until the caller kills
it; at the deadline the wrapper interrupts the run and node's "Interrupted while
running" list names the file that never finished. The scripts also pass
`--test-timeout=240000`. On Node 24 it bounds only tests a file registers
with `test()`, and the watchdog is what covers a hang at module evaluation;
Node 22 also counts a script-style file's top-level evaluation against it,
so it has to exceed the slowest file — the doctor suite, which starts
dozens of fake processes per run on two platforms now and waits out the
real delays of flake
retries, takes about a minute.

`test:coverage` runs that list through `scripts/coverage-gate.mjs` as well.
Node's coverage is load-based — a module no test imports has no row, so the
global percentage silently measures a subset — so the gate requires every
`lib/*.js` to be measured or named in `test/coverage-allowlist.json` with the
reason it cannot be loaded by the gated suite, and holds every measured module
to floors of 85 lines / 70 branches / 60 functions. A new module without a test
fails the gate, and so does an allowlist entry for a module that no longer
exists. Adding a test is the preferred fix; the allowlist keeps the remaining
probe-only rows visible instead of letting them vanish from the denominator.

A test that imports a pinned `@deepseek-ai/*` package goes in the same lists and
needs no guarding — CI runs `pnpm install --frozen-lockfile` over the locked tree
before `pnpm test`. For example,
`test/provider.test.mjs` is what covers the assembled service rows, and
`test/composition.test.mjs` runs the loader's real patch algorithm.

**A replaced service needs a test driven by its real upstream consumer.** Byte parity (`test/preset-sync.test.mjs` on the preset rows, PEER-PARITY on the fsio exports) proves the shape matches, not that it works: until 2026-12-08 the `skill-filesystem` row inside `preset-wsl` was byte-identical to upstream while every user and project skill root was silently skipped in sessions — upstream re-joins the Linux `displayPath` that `listDir` returns with the host's win32 `path.join` and resolves that, and the plugin refused the drive-less form. So every service this plugin replaces needs at least one test driven by the real upstream package (the model: `test/skill-filesystem.test.mjs` runs the real `@deepseek-ai/dsh-skill-filesystem` provider over the plugin fs), and every consumer of the `displayPath` round trip is registered in `docs/upstream/promotion-map.md`, appendix D.

Where a peer-free seam exists, prefer it. `test/sandbox.test.mjs` runs against
`lib/sandbox-core.js`, with a stand-in for the peer's `SandboxUnavailableError`
contract, which leaves only the one-line peer binding in `lib/sandbox.js`. That
line is covered by the harness probes, which boot the plugin and so reach
`WslSandbox` through `lib/index.js` — not by `probe:sandbox`, which reads only
the argument builder out of `lib/bwrap.js`. A test that cannot run everywhere
must skip itself — print a `SKIP` line and exit 0. When the blocker is only
the fake's shape, prefer making the fake portable instead: the sandbox and
doctor suites drive the code under test through Node-script fakes riding the
`.mjs` seam (`--wsl <script.mjs>` / `--cmd <script.mjs>` for the doctor),
because Windows resolves the real `System32` binaries before `PATH` and a
`#!` script cannot shadow them.

One check inside a script-style suite defers through `test/skip.mjs`: when its
body finds this host cannot run it, it calls `skip("<reason>")` — which throws,
so nothing after it executes — and the shared `runCheck` prints a `SKIP` line
with the reason, while the summary (`summaryLine` / `skipNote`) says
`(N skipped: <reason>)`. Do not return early instead: a runner prints PASS
once the body returns, so such a check reads green in the log while it never
ran — as the only unit test of the host's real cancel path did on the Windows
CI leg. Give a skip its specific reason, and when one leaves a behaviour
without a unit test on every host, first ask whether the check can be made to
run everywhere (a file target instead of an inotify directory watch, say).

### Browser E2E

`test/browser/e2e.test.mjs` bundles `client/index.js` with React and mounts the
real slot components in headless Chromium; `lint:build` still checks that the
shipped `client.js` bytes match the same build. It owns what the Node suite
cannot see: computed layout, visibility, real clicks, and effect timing across
two mounted components (the “收起” handoff from banner to header badge). The
inline source map also feeds V8 coverage into per-file line/function floors for
every `client/*.js`, including the remote-workspace display adapter and
mapped-drive previews. It does not boot the Desktop shell; a failure names the
plugin's web bundle, not the host. CI also uploads `coverage-lcov` and
`browser-client-coverage` artifacts and writes the client totals to the run
summary, so a coverage movement is inspectable after a red or green run.

Run `pnpm exec playwright install chromium` once, then run the suite: `pnpm run test:browser`
The CI `browser` job does the same on `ubuntu-latest`; `pnpm test` stays
browser-free so a checkout without a browser still runs the ordinary gate.

Probes are shell scripts, plus the small plugin files they load: the `*-probe.mjs`
and `*-probe.yml` files in the same directory. Harness probes including `run.sh`,
`terminal.sh`, `sandbox-shell.sh`, `interop-shell.sh`, `picker.sh`,
`fs-routing.sh`, `missing-wsl.sh` and `sandbox-off.sh` use the throwaway profile
whose setup is documented in the header of `test/probe/run.sh`. The distro probes
(`substrate.sh`, `watch.sh`, `agent.sh`, `exec.sh`, `cache-write.sh`) boot no
harness: they run from a distro terminal and drive the resident agent through the
`wsl.exe` interop transport; `cache-write.sh` additionally starts its own session
runtime scope and a per-command profile to prove the writable-root grants.
`sandbox.sh` and `mode.sh` need neither a harness boot nor a profile.

Keep probe output idempotent. Several probes delete their scratch files at the
start, because a leftover file from an earlier run changes the result.

## What has been verified

`pnpm test` runs the whole unit suite once the one `pnpm install` above has
fetched the pinned packages: the files that import them statically exercise the
services through the loader and their declared types, and `test:syntax` keeps a
`node --check` pass over every shipped module. What no test on a Linux leg can
reach is the Windows-plus-WSL2 topology itself: a real `wsl.exe`, a real distro,
a real harness boot. That is the gap the probes close; the archived record's
§15.4 documents the five rounds of misdiagnosis it once caused.

`test/probe/sandbox.sh` needs no harness: it uses the same arguments
`lib/sandbox.js` builds and asserts what bubblewrap does and does not confine,
recording the interop escape as `INFO` because a Linux sandbox cannot govern a
Windows process. The harness probes boot a throwaway profile bound to the distro:

- the filesystem probe asserts the write path and the write checks — a write outside
  the policy root and a write in `read-only` mode both return `FS_SANDBOX_DENIED`,
  while `danger-full-access` is the approved escalation and its write is asserted
  to land;
- the shell probe drives all three modes through `ctx.shell` and checks the refusal
  classification the tool layer returns;
- the terminal probe asserts the distro, the starting directory, and the `DSH_*`
  variables forwarded through `WSLENV`.

The setup steps for that throwaway profile are in the header of
`test/probe/run.sh`; the harness probes share the one profile it creates.

On Windows 11 + WSL2 (Ubuntu 26.04) the following has been verified:

- the wiring of each service, the UNC path handling and the picker behaviour;
- the plugin mounted end to end in a real profile;
- one real model turn in a WSL-only headless profile: `write → chmod → read → edit →
  execute`, with the executable bit surviving the edit;
- the terminal provider in a throwaway Web boot and in the daily GUI profile;
- the sandbox in four ways: the arguments measured inside the distro, the filesystem
  write checks, the shell path (`enforcement: partial`, with refusals classified
  correctly), and the daily GUI profile, where a write from the agent's own session
  outside the session workspace is refused inside the distro and the following
  wider-permission request succeeds.

The current unit and coverage test lists are in `package.json`; probe assertions
and prerequisites are in the individual scripts. Verification results describe
the tested environment and are not a substitute for rerunning the applicable gates.

## Good first issues and the contributor path

The repository labels self-contained changes `good first issue`. Typical shapes:

- a recipe or troubleshooting row in the README pair or the QUICKSTART pair
  (the link check gates it; one commit);
- a probe report fixture under `test/probe/` that follows an existing
  `*-report.txt` shape;
- an issue-template wording fix, a cross-reference, or a missing error-code row
  in `docs/ARCHITECTURE.md`.

To claim one, comment on the issue. Before opening a PR run `pnpm test` (and
`pnpm run build` plus `pnpm run test:coverage` for a `src/` or `client/` change), then make one logical commit whose
body records the check results — the conventions below. Probes need a real
Windows + WSL machine; unit tests, docs and packaging changes do not.

## Commit and pull request conventions

- Write an imperative subject line: `Fix the npm readme`, not `Fixed` or `Fixes`.
- Do not use conventional-commit prefixes. No `feat:` or `chore:`. The one
  exception is a bug fix: use `fix:` or `fix(scope):`, because that prefix
  turns on the red-before gate — the commit must carry at least one test that
  fails on its parent and passes on itself, or CI fails. When the fix and its
  test sit in two commits, the whole pull request is judged as one unit. The
  gate cannot judge a fix to test code alone (it overlays every `test/` change
  onto the parent, carrying the fix along); such a commit takes no `fix:`
  prefix and its body names the CI leg that arbitrates it. Independently, any
  commit or range that changes both `src/` and candidate test files is judged
  like a fix even under a `Release ...` subject (so a fix bundled into a
  release commit cannot bypass the gate); `src/`-only edits without candidate
  test changes are not asked for a red test.
- Explain why in the body. What changed is already visible in the diff.
- Add a `CHANGELOG.md` entry under `## [Unreleased]` for a behaviour change, first
  under the matching `#### 新增 / 变更 / 修复` subsection of the `### 中文` block,
  then mirrored under `#### Added / Changed / Fixed` of the `### English` block;
  `lint:docs` (R12) rejects a section whose blocks disagree. A change to
  documentation or to comments does not need one.
- Keep one topic per commit.
- In the pull request, say how you tested it. Paste probe output where a probe is
  relevant.
- Community-facing docs are bilingual; keep the English and Chinese pages section-for-section. The covered set is README, QUICKSTART, CONFIGURATION, LIMITATIONS, DIAGNOSTICS, COMPATIBILITY, PERFORMANCE, MIGRATION, API, ARCHITECTURE, CONTRIBUTING, SECURITY, SUPPORT, CODE_OF_CONDUCT and VALUE.
  The two files match section for section.

## Reporting bugs and security issues

Open a GitHub issue for a bug:

https://github.com/Big-Dao/dsh-plugin-wsl-env/issues

Report a security issue privately. Follow [SECURITY.md](SECURITY.md) instead of
opening a public issue.
