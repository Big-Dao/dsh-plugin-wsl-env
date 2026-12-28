# Changelog — 0.30 to 0.39

Archived entries of [CHANGELOG.md](../../CHANGELOG.md) for the 0.30–0.39
minor lines, moved here unchanged when the main changelog dropped below
the three most recent minor lines. Newest first. `§` references point at
the archived engineering record (`docs/archive/engineering-record.zh.md`,
in git history at `v0.44.0` and earlier); see the note at the top of the
main changelog.

## [0.39.2] - 2026-12-20

This release lets the doctor name two first-run network failures — a Windows
hosts entry that redirects a name the first run needs, and a mirrored-mode
distro left without a route by a VPN adapter — and keeps a confined command
working when the login shell exports `TMPDIR=/var/tmp`. Gates run for it:
the local unit, coverage and browser suites, `pnpm run probe:sandbox`
(42/42), a green `CI` on `main`, and the hosted Cloud Desktop WSL Gate on
`705759b` (the commit this release ships, apart from a test-only commit and
the version bump): 22 closed-app probes, the install, HMR-update and
session-sandbox gates. The local closed-app suite was not re-run; that
hosted run stands for it.

### Added

- **The doctor names a redirected first-run name and the mirrored-with-VPN
  class.** Community report (upstream discussion #11251): a Windows hosts
  entry for `github.com` reaches the distro's answers, so `git clone` fails
  on port 443 while every other name resolves; and under
  `networkingMode=mirrored` a VPN virtual adapter can leave the distro with
  no route at all. `distro.dns` now resolves `github.com` and `nodejs.org`
  (the managed Node download host) after the probe name answers and judges
  each by the address class of its answer — loopback or unspecified means a
  hosts entry points the name at the distro — and when `.wslconfig` asks for
  `mirrored` a dead probe names that class with the NAT switch and
  `wsl.exe --shutdown` as its remedy. The extra lookups sit behind the first
  answer, so a dead resolver still pays one timeout.
- **`.wslconfig` validation follows the WSL documentation as of 2026-12.** The
  known-key lists cover every key the `.wslconfig` reference carries today —
  `kernelModules`, `dnsProxy`, `loadKernelModules`, the `[general]` section
  and the rest — so a documented key no longer warns as unknown, and a
  `networkingMode` value WSL would silently replace with NAT is named.

### Fixed

- **A confined command no longer dies on `EROFS` when the distro's login shell
  exports `TMPDIR=/var/tmp`.** The `workspace-write` profile left `/var/tmp`
  under the read-only root, so a `TMPDIR`-following tool (pnpm, node, rustc,
  `mktemp`) that inherited the common `/var/tmp` value failed inside a sandbox
  that had granted a perfectly good `/tmp`. The profile now mounts `/var/tmp`
  exactly like `/tmp` — a real bind under `realTmp`, a private tmpfs otherwise —
  the mount-level shape systemd's `PrivateTmp` uses: the inherited value points
  at a writable, confined area, honored and still sandboxed. The variable is
  never rewritten, so the `-lc` login shell re-sourcing the user's profile
  cannot undo it the way an `--setenv` would. Kernel tests cover the inherited
  value, a shell-level re-export, the private tmpfs and the read-only refusal.
  The `bwrap-security` suite also stops lying on a host with no writable
  directory outside `/tmp` (such as this plugin's own sandbox running the
  tests): those six tests skip with a named reason, and
  `DSH_REQUIRE_BWRAP_TESTS=1` refuses the skip.

- **The doctor reads `.wslconfig` and the Windows locale again when it runs
  from inside WSL.** Both `cmd.exe` calls embedded a quoted path inside one
  argument; reached through WSL interop the quote comes backslash-escaped
  and cmd.exe fails the command, so a `.wslconfig` that exists was reported
  as "no content (WSL defaults apply)" and the locale fell back to English.
  Paths now travel as their own argv words, and a read that fails is
  reported as unreadable instead of as an empty file.
- **The dead-probe DNS remedy points at a section the document carries.** It
  sent readers to "DNS tunneling notes" in `docs/CONFIGURATION.md`, which
  never existed; it now names the "WSL networking" section.
- **The doctor test suite no longer reads the machine's real Windows
  locale.** The locale probe is the first `cmd.exe` call of a human run, and
  it ran before the `--cmd` test seam was wired, so every human-output case
  consulted the real registry — invisible on an en-US runner, Chinese output
  on a zh-CN Windows. The seam is wired first now, the fake `cmd.exe` answers
  the query (`FAKE_LOCALE`), and a test pins the detected-language path.

### Documentation

- CONFIGURATION gains a "WSL networking" section: hosts entries that reach
  the distro, `networkingMode=mirrored` with a VPN adapter, DNS tunneling,
  and when each of the two WSL files takes effect. LIMITATIONS records that
  a confined command gets only the basic `/dev` nodes and so cannot reach
  the GPU. The CONFIGURATION, LIMITATIONS and REQUIREMENTS notes on the
  doctor's localization said per-check text stays English; they had trailed
  the paired check-text catalog since 2026-12-02 and now describe it.

## [0.39.1] - 2026-12-19

### Fixed

- **`fs_move` now honors `mv` semantics on both resident agents.** Issue
  #154: the shell agent's move published a copy of a symlink's target bytes
  — the link's own identity was lost — and a same-filesystem move was not a
  real rename, so hardlink relations broke. The rewrite makes the move the
  kernel's `rename(2)` inside one filesystem (inode, other links and a
  symlink's identity survive) with a copy+remove fallback across one, the
  requested mode applied best-effort, and `SRCFAIL` still reporting a
  published destination whose source unlink failed. The native agent's
  `rename_move` already had these semantics; parity tests now pin the
  symlink move, the link-to-directory destination, the FIFO and the
  directory-source refusal on both agents.
- **Protocol edge cases fail closed on both agents.** A SETENV value that
  is not strict base64 and any frame declaring more than 4096 items are
  protocol refusals: the shell agent decoded leniently and had no item cap,
  and the native agent now matches. Found by the #154 review; parity tests
  assert the resident terminates on the breach rather than parsing it.
- **The sandbox temp-grant scan is bounded to the bwrap option region.**
  Issue #155: `profileGrantsTemp` scanned the whole command line for
  `--tmpfs`-family literals, so a read-only profile could pick up a writable
  scratch bind from an argument that was never a sandbox option. The scan
  now stops at the option region, and `--remount-ro` still falls back
  correctly.
- **The native agent keeps argument bytes and reports bad write modes.**
  EXEC argv/env words go through `OsString` instead of a lossy UTF-8 decode,
  the FS helpers take `&Path` so file names round-trip without replacement
  characters, and a write mode that does not parse is refused as `io`
  instead of silently defaulting. Parity tests cover non-UTF-8 names, a
  binary write/read round-trip and the refusal itself.
- **Closing a distro watch verifies the loop before signalling it.** The
  watcher recorded the loop's PID at READY and sent TERM unconditionally on
  close; a loop that had already exited left the number free for reuse by
  an unrelated process. The stopper now checks `/proc/<pid>/cmdline` still
  carries the `wsl-watch` marker and the watched path first, degrading to
  the old unconditional kill where `/proc` is absent.
- **The native move's post-publish chmod is best-effort like its peers.** A
  chmod failure after a cross-filesystem copy no longer fails the move —
  matching the shell agent and the native rename path.
- **An idle shell agent no longer accumulates zombie children after a
  cancel.** `wait` returns early when the USR1 cancel trap fires mid-reap —
  even when `CURRENT_PID` is already clear and there is nothing left to
  cancel — so a reader or killer subshell could stay in the agent's table as
  `Z sh` until the next request happened to reap it. The post-command reaps
  now retry through the interruption; the dispatch wait itself is untouched,
  because that interruption IS the cancellation. Found by the soak test's
  idle-children assertion flaking inside the coverage gate.
- **The editor child's environment folds case on the `DSH_` prefix like the
  host.** The host's `scrubbedParentEnv` drops a lowercase `dsh_*` entry too
  (Windows environment names are case-insensitive); the copy `open-in-app`
  applied to the editor child was case-sensitive, so a managed name could
  reach VS Code. Found by the new environment-scrub audit against the real
  harness tree; red-before-green test included.
- **The clean-VM first-run harness would have failed for the wrong reason.**
  `scripts/win11-vm/provision-in-vm.ps1` installed `@deepseek-ai/dsh@alpha`,
  whose current build (`0.3.0-alpha.1`) is *below* the plugin's
  `engines.dsh` floor (`>=0.3.0-rc.1`); the run would have stopped at
  `incompatible-version`, and the README called that "a compatibility fact".
  The guest now installs npm `latest` (which has satisfied the floor since
  `0.3.0-rc.3`), the README says why, and it no longer claims the clock stops
  at a session's first command — the harness ends at doctor `ready`; the
  first model command needs a credential a clean machine does not have and
  stays with the first-use record template.

### Documentation

- **LIMITATIONS declares non-UTF-8 file names unaddressable.** Issue #156:
  the wire protocol is already byte-transparent — every payload is base64 —
  so the boundary is not the agents but the host decoding `list`/`realpath`
  payloads as UTF-8 and the `\\wsl.localhost` UNC namespace itself, which
  cannot represent such names. That is the same class as the documented
  backslash limitation, and the survey of how VS Code Remote and similar
  products handle it says recording the boundary is the standard answer
  when the target namespace cannot express the data.
- **The eleven master-only upgrade guides are reviewed, and the next pin bump
  has a checklist.** Read against this plugin's sources on 2026-12-18: ten
  touch no plugin surface (model catalog and image defaults, the three fork
  changes, the per-Session allowed-host list, the exec-host bundle's
  workspace change, `session/page`, the testkit register and the chat
  snapshot); `exec-host-policy-rename` has been served since 0.39.0; and
  `workflow-ralph-removal` is the one that changes `preset-wsl` — master
  dissolves the `delegation` group, drops `workflow-ptc` / `tool-workflow`
  and adds `progress-updates`, which makes the sandbox's `ptc-runtime`
  refusal dead code at the bump. All eleven enter
  `REVIEWED_UPGRADE_GUIDES` (17/17 against master, zero unreviewed under
  `--strict-upgrades`), the verdicts are in PEER-PARITY's next-line review,
  and `docs/superpowers/plans/2026-12-18-next-line-prep.md` is the
  step-by-step for the day the pins move. No pin changes here.
- **Adoption gets a public-data snapshot, still with no telemetry.** `pnpm run
  adoption:snapshot` (`scripts/adoption-snapshot.mjs`) reads the npm
  downloads API — last week, last month, and the `latest` version's share of
  the month — and appends one dated row to `docs/superpowers/adoption.md`,
  idempotent per day; a failed fetch exits 1 and writes nothing. The count is
  registry fetches (CI and mirrors included), so the log is for trends and
  release pick-up, never a user count. First row, 2026-12-18: 3 878 last
  week, 9 143 last month, `0.39.0` published the same day with no bucket yet.
  The registry's `next` dist-tag still points at the plugin's own
  `0.26.3-rc.0` from 2026-11-17; the maintainer removed the tag on
  2026-12-18 (the registry now carries `latest` and `legacy` only).
- **A release gains a security statement review, with one mechanical guard.**
  RELEASING §3 now carries a five-point list to run once per release before
  the tag: `enforcement` is still `partial` in code and prose; the isolation
  claims match the latest `probe:sandbox` run; the `denyReads` residuals stay
  written down in LIMITATIONS; the confinement keys agree across the four
  rows; SECURITY.md names the line being released. MIGRATION's gate table has
  the row. The one scriptable part is new: `lint:docs` **R10** fails an
  isolation overclaim ("full isolation", "完全隔离", "air-gapped", …) that
  sits in a sentence without a negation or a refusal — the sandbox reports
  `enforcement: partial`, and a sentence that forgets the "not" is a claim
  nobody probed. The guard is red on an injected overclaim and green on the
  current tree, whose existing mentions are all negations.
- **The three execution backends are mapped side by side.** `docs/BACKEND-PARITY.md`
  is the inside-the-plugin counterpart of PEER-PARITY: the native resident, the
  shell resident and the one-shot `wsl.exe --exec` path, one row per behavior
  with the differential or per-backend evidence behind it, the four
  divergences LIMITATIONS owns, and the gaps that have no test. One structural
  fact it records: the confined write resident starts the *shell* script under
  bwrap and never the native binary, so every kernel-enforced mutation goes
  through the shell agent whatever `agentBackend` says — the concrete reason
  shell retirement stays "not planned" (ROADMAP now says so). The declared
  stdin difference is now asserted as a difference in
  `test/agent-parity.test.mjs` (`a\0b\n` verbatim from native, `ab` from the
  shell), so a fix on either side moves a test.
- **The non-root probe path has real-run evidence, and three "not re-checked
  on the `0.3.0` line" statements are settled.** The hosted Cloud WSL Gate
  runs the suite as the distro's root user (#88), so the ordinary-user path —
  unprivileged user namespaces, the user systemd manager and its linger —
  had no run behind it. On 2026-12-18 the ordinary user `andy` ran
  `pnpm run probe:session-sandbox` (11/11) and `pnpm run probe:sandbox`
  (42/42) outside the DSH sandbox on the development machine; the record is
  `docs/superpowers/probe-runs/2026-12-18-non-root-probes.md`, and LIMITATIONS
  and the MIGRATION gate table cite it without letting the hosted gate claim
  more than it does. Against the `0.3.0-rc.4` release commit a source read
  confirms that closing a session view still does not dispose an agent (the
  host controller has no close method; an archive with `stopActivity` stops
  work without disposing), that no notice / banner / toast seam exists by
  name, and that `ui-theme.terminalFontFamily` is still the terminal font
  setting — each stated as what it is: a read or a name search, not a runtime
  measurement.
- **Four upstream seams gain a real-tree audit, and the editor-child scrub
  folds case like the host.** `scripts/check-upstream-contract.mjs` grows
  from nine audits to thirteen. The new ones read a harness checkout for
  seams that until now had only mocked unit tests, which cannot see upstream
  drift: the `sessionController.agents.createSession(request)` frame that
  `auto-preset` wraps (10); the `scrubbedParentEnv` rule `open-in-app` mirrors
  (11); the execution-host selection `wsl_doctor` reads through two shapes
  (12); and the `LocalFileReferenceService` contract `file-reference-wsl`
  subclasses (13). Run against the real tree, audit 11 was red on the plugin
  side: the host drops a lowercase `dsh_*` entry (`key.toUpperCase()`), the
  copy did not, so a managed name could reach the editor child — fixed in
  `launchEnvironment`, with the red-before-green test. The registry
  `docs/UPSTREAM-SEAMS.md` lists every seam with its detector and separates
  the thirteen audited seams from the twelve detected only at runtime, by a
  real-peer test or by a probe; `lint:docs` gained **R9** so an audit without
  a row, a `UPSTREAM-*.md` record outside the registry, a named file that
  does not exist, or a row without a detector fails `pnpm test`.
- **Six stale claims about the DSH peer line are corrected, and `lint:docs`
  now catches the class.** The `@` completion section of LIMITATIONS still
  said references walk the 9p share, although the `file-reference-wsl`
  service-level provider has served WSL workspaces since 0.38.1; it now
  describes the provider, its mirrored index semantics and the disabled
  `file-reference-local` row (likewise in the seam index of
  `docs/upstream/promotion-pack.md` and `promotion-map.md`, and in the
  Remote-SSH design's `@` note). The README install row said npm `latest` is
  still `0.2.2-rc.5` and recommended `@alpha`; on 2026-12-18 `latest` is
  `0.3.0-rc.3` (it satisfies the floor) and the `@alpha` build
  (`0.3.0-alpha.1`) is **below** it. Three LIMITATIONS statements that named
  `0.2.x` as the current harness ("no notice seam in DSH 0.2.1", the terminal
  font on `0.2.2-rc.2`, agent disposal measured through `0.2.2-rc.5`) now say
  what was measured where, and that the `0.3.0` line has not been re-checked.
  `scripts/check-doc-consistency.mjs` gained **R8**: a DSH version literal
  (any prerelease tag, or a stable version right after DSH/dsh/Harness) must
  sit on the `engines.dsh` floor's `major.minor` line unless its paragraph is
  visibly a record (says historical/历史, carries a date, or pins a commit).
  Against the pre-fix tree R8 reports exactly these ten lines; after the fix,
  zero.

## [0.39.0] - 2026-12-18

This release makes WSL mode on native Windows folders an explicit opt-in,
restores native drive paths from WSL-routed Windows workspaces, and follows
DSH `0.3.0-rc.4`.

### Changed

- **Remote WSL wizard lists installed host distros instead of free text.**
  The distro field loads `distros` from `GET /api/wsl-env/status` (installed
  user distros, no doctor run) and renders a select, auto-selecting the first
  when the previous value is unavailable. Loading disables creation; read
  failure shows Retry, and an empty list explains no installed distros were
  found rather than silently offering `ubuntu`. Localized in English/Chinese.
- **Remote WSL page explains what the mode calls.** A concise notice below
  the page heading states that this mode calls DSH's native execution-host and
  tool capabilities, while the plugin connects WSL, prepares the runtime and
  adds experimental bridges. English and Chinese copy are provided; no
  internal host/preset/V8 terminology is shown to ordinary users.
- **Remote wizard recovery decisions are independently tested.**
  Placeholder path normalization/existing-workspace lookup and rollback
  selection (delete a newly created workspace, archive the new session under a
  pre-existing workspace, report rollback failure) now live in a pure client
  module with regression tests and are used by the wizard.
- **The dev pins follow DSH `0.3.0-rc.4`.** The sixteen `dsh-*`
  `devDependencies` and the `pnpm-workspace.yaml` override list moved to
  `0.3.0-rc.4`; the vendor pins and the `>=0.3.0-rc.1` peer floors and
  `engines.dsh` stay unchanged. The release is four commits past rc.3: all
  450 changed manifests differ only in their version, and the only runtime
  changes are `dsh-tool-bash` accepting an omitted `description` at execution
  time and the terminal card model using recorded `meta.cwd` to classify
  description-less bash calls. This plugin reads neither surface directly,
  and `bash-local`, `fs-local`, `dsh-util-file-operations`, `dsh-exec-host`
  and `standard.patch.yml` are unchanged, so no source adaptation was needed.
  The preset snapshot is now
  `test/fixtures/standard.patch.dsh-0.3.0-rc.4.yml`; no new upgrade guides
  ship in this tag. See `docs/PEER-PARITY.md`.
- **`wsl_doctor` accepts both execution-host policy service shapes.** It
  reads the master `execHostPolicy.currentHost(session)` result
  (`{ kind: "exec-host", id, cwd }`) when that service is mounted and keeps
  the rc.4 `toolExecHosts.selectionOf(session)` `{ host }` path as the
  fallback, so the upcoming upstream rename does not silently drop the
  selected-host tool-surface warning or the selected distro resolution.
- **`preset:sync --write` regenerates `preset-wsl` and refuses unverified
  output.** The script renders the upstream standard preset rows with the
  plugin's realm wrapper, own rows and comments intact, then parses the
  result and writes it only when `parityDiffs` is empty. The weekly
  upstream-contract canary now also runs `--strict-upgrades`, so an
  unreviewed upgrade guide is reported as a failure alongside preset drift.

### Fixed

- **Native “Open in app” receives Windows drive paths for Windows-native
  workspaces opened in the WSL preset.** `WslFileSystem.resolve` maps
  `C:\...` to `/mnt/c/...` and its internal `targetKey` is the distro UNC
  `\\wsl.localhost\<distro>\mnt\c\...`; the inherited `processPath` returned
  that UNC to host consumers, so tool results, presented files and the native
  open route sent `\\wsl.localhost\...\mnt\c\...` instead of `C:\...`, and
  `processPathFromHostPath` could not close the `verifyDesktopPath` round
  trip. `WslFileSystem` and `WslRoutingFileSystem` now restore `/mnt/<drive>`
  targets to their native drive spelling via `linuxMountToWindows` (and
  normalize the UNC alias in `processPathFromHostPath`); the internal
  `targetKey` stays UNC for substrate I/O. Covers preview, deliverables and
  native open-in-app on Windows-native workspaces; distro-owned UNC paths keep
  their existing spelling. Pinned by `test/paths.test.mjs` and
  `test/fs-routing.test.mjs`.
- **WSL mode on a native Windows folder now requires a prominent explicit
  consent; the safe default is the host preset.** With `agent-preset-registry`
  `selectedDefault: wsl`, the registry's `defaultId` is `wsl`; the old
  `auto-preset` guard only added WSL to distro folders and passed an omitted
  request through for `C:\...` folders, so a new aivspw session mounted the WSL
  environment and its external-tool opening failed. The client now intercepts
  both session creation and manual WSL-preset selection on a native Windows
  path and shows a blocking amber alert dialog. The WSL button stays disabled
  until the operator ticks the acknowledgement box; the primary button,
  Escape, and the backdrop choose the recommended native preset. Only the
  explicit acknowledgement writes the folder to the new volatile
  `auto-preset.wslWindowsWorkspaces` allowlist, which the host honors and which
  can be revoked in Settings. Without an entry, creation and the live-session
  sweep still rewrite `wsl` to the host preset and respect the registry's
  lock/retry rules; explicit non-WSL choices are kept. Pinned by
  `test/preset-consent.test.mjs` and new `test/auto-preset.test.mjs` cases.

## [0.38.4] - 2026-12-17

This patch release follows DSH `0.3.0-rc.3` and keeps Chat sessions free of
the WSL working-directory prompt.

### Changed

- **The dev pins follow DSH `0.3.0-rc.3`.** The sixteen `dsh-*`
  `devDependencies`, the vendor pins (`cordis` 4.2.1, `cordis-plugin-include`
  and `cordis-plugin-loader` 1.2.1, `schemastery` 3.20.1) and the
  `pnpm-workspace.yaml` override list moved to the `0.3.0-rc.3` line; the
  peer floors and `engines.dsh` stay `>=0.3.0-rc.1`. The line between
  `dsh-v0.3.0-rc.2` and `dsh-v0.3.0-rc.3` is 98 commits (84 non-merge),
  almost all in Computer Use, user questions/approval, and the Chat preset
  and native tool registry. The sixteen packages this plugin reads have no
  `src/` or manifest changes beyond their version strings, and the vendor
  packages only move their package versions. The `standard.patch.yml` preset
  is byte-identical to the rc.2 snapshot, so `preset-wsl` needed no
  regeneration; the fixture is `standard.patch.dsh-0.3.0-rc.3.yml`. The three
  new rc.2-line upgrade guides (`chat-tools`, `computer-use-skill`,
  `cua-default-enabled`) join `REVIEWED_UPGRADE_GUIDES`, and three stale
  slugs no longer present upstream are removed. Upstream now enables
  Computer Use by default and limits Chat to web tools without optional
  runtime context; this plugin sets none of those rows. See
  `docs/PEER-PARITY.md`.

### Fixed

- **WSL Chat sessions no longer get a forced working-directory context.**
  `wsl-cwd-prompt` registered a `required: true` session-scoped
  `working-directory:current` for every WSL UNC agent. DSH `0.3.0-rc.3` makes
  that context optional in Chat and suppresses optional runtime context
  there, but the plugin's narrower required entry overrode it — including
  after a blank Session switched presets, because the registration persists
  in the agent's scope. The entry now renders empty while the live preset is
  `chat` (reading the preset registry first and the Session header as the
  fallback), so the renderer drops it there while standard, WSL and minimal
  presets keep the POSIX working-directory spelling. Pinned by
  `test/cwd-prompt.test.mjs`.

## [0.38.3] - 2026-12-16

This patch release removes a settings read storm that delayed DSH startup and
fixes `wsl_doctor` on a real mounted context.

### Changed

- **The dev pins follow DSH `0.3.0-rc.2`.** The sixteen `dsh-*`
  `devDependencies` and the `pnpm-workspace.yaml` override list moved to the
  `0.3.0-rc.2` npm line. The seam packages this plugin reads are unchanged
  between `dsh-v0.3.0-rc.1` and `dsh-v0.3.0-rc.2`: `bash-local`, `fs-local`,
  `fs-patch`, `fs`, `subprocess*`, `sandbox*`, `file-reference*`,
  `host-directory-picker`, `skill-filesystem` and `llm` have zero `src/`
  changes; `dsh-tools/src/contracts.ts` and
  `dsh-subprocess-local/src/index.ts` each rename one comment link, and
  `dsh-exec-host/lib/daemon.js` changes its banner version only (protocol
  1.0, capabilities `[]`). `check:upstream` passes against an rc.2 tree with
  zero errors: the `spawnSpec` seam is still private at arity 4, the four
  fsio exports stand, the nine `host: 'bound'` tools still route, and the
  standard preset is byte-identical to the rc.1 snapshot, which is replaced by
  `test/fixtures/standard.patch.dsh-0.3.0-rc.2.yml`. The release's one
  upgrade guide (`v0.3.0-rc.1/cua-bundle-retired`) retires a bundle this
  plugin never referenced; the four post-rc.2 guides
  (`agent-testing-register`, `cua-native-cleanup`,
  `pi-ai-1-10-model-catalog`, `pi-image-dimensions`) touch no surface it
  uses. All five join `REVIEWED_UPGRADE_GUIDES`. The manifest floor stays
  `>=0.3.0-rc.1` on purpose: the code is identical on both lines, and a
  higher floor would refuse installs that still run rc.1. Recorded in
  `docs/PEER-PARITY.md`.
- **Six upstream note links follow the `dsh-v0.3.0-rc.2` archive move.**
  The release moved `.agents/notes/implemented/*` to `archived/*`; the
  links in `docs/ENVIRONMENT-WSL-REFACTOR.md` and
  `docs/REMOTE-SSH-DESIGN.md` that pointed at the moved notes (404 on
  `master` since the release) now point at `archived/`.

### Fixed

- **DSH startup no longer stalls on repeated settings profile reads.** Every
  mounted plugin row read the locale through `settings.describe()` while
  installing and again synchronously on every `settings/document-updated`
  event. `describe()` reloads and parses the profile patches and emits those
  events from inside that work, so the callbacks re-entered it across rows.
  The locale wiring now reads settings once per process, listens only for the
  `locale` namespace, and coalesces refresh events into one deferred read.
  Measured on the same Windows host, time from desktop process creation to CUA
  runner creation fell from 55.3 s to 15.2 s, and the startup Inspector
  captures no longer contain the plugin's locale stack.
  `test/messages.test.mjs` pins the single initial read, namespace filter and
  coalesced refresh across rows.
- **`wsl_doctor` no longer fails with
  `cannot get property "doctor" without inject`.** The collector resolver
  read the plain `doctor` property after `ctx.get("doctor")` had reported
  the service absent (the `8917d5c` test seam), but a mounted cordis Context
  answers an undeclared service property by throwing, and `doctor` is
  deliberately not injected, so every call on a real profile died at the
  resolver. The property is now read off a plain-object context only;
  a mounted context falls through to the package's own `doctorReport`.
  The unit contexts were plain objects, which is why 24 checks stayed
  green while production failed — found while verifying this plugin on
  `0.3.0-rc.2`, and independent of that release (cordis is byte-identical
  between rc.1 and rc.2). `test/wsl-doctor-tool.test.mjs` pins the
  mounted-context fallback with a context whose `doctor` getter throws.

## [0.38.2] - 2026-12-16

This patch release ships what the unblinded Cloud Desktop gate found on its
first run in three days: a confined shell resident that could die at its
handshake when left to pick a run directory on a read-only runtime dir, and
the hosted probes that had drifted from the profiles #148 introduced.

### Fixed

- **A confined shell resident no longer dies at its handshake when its
  runtime dir is read-only.** Left to pick its own run directory
  (`DSH_AGENT_RUN_DIR` unset), the script chose a candidate with
  `mkdir -p -m 700`, which succeeds on a directory that already exists even
  on a read-only filesystem; a confined profile binds `/run/user` read-only,
  so the resident picked the runtime dir and then failed at `mktemp` with
  EROFS. The candidate test is now writability (`[ -w ]`), with the state dir
  and `/tmp` as the fallbacks. Found when the unblinded Cloud Desktop gate
  ran `substrate.sh` for the first time since #148: the probe's confined
  profile also lacked the private run dir production mounts
  (`AGENT_PRIVATE_RUN_DIR`) and now carries it. `test/agent-run-dir.test.mjs`
  pins the fallback with a mode-555 runtime dir (red on the old script).
- **Hosted probe fixes the unblinded gate surfaced:** `sandbox.sh` no longer
  expects `test -c` to hold for `/run/WSL` — since #148 strict gives the
  interop directory an empty read-only tmpfs, not `/dev/null`, and the `ls -A`
  check is its contract; `electron-doctor.mjs` accepts the gate's
  `DESKTOP_EXE` (a Windows path, translated to its `/mnt` spelling) and the
  cloud workflow hands that path into the closed-app suite as
  `DSH_DESKTOP_EXE`, so the probe runs instead of skipping on the hosted
  Desktop.

### Gates

- **The Cloud Desktop WSL gate is unblinded.** Every run from `118dc87`
  (2026-12-13) to `dd851a1` died at "Build unsigned Windows Desktop" before
  any probe ran: the hosted runner's MSVC moved to 14.52, whose STL
  hard-errors on the `<experimental/coroutine>` include that the pinned
  `dsh-v0.3.0-rc.1`'s `experimental/app-cast` still uses (STL1011). The STL
  guard is a preprocessor macro, which `cl` takes from its `CL` environment
  variable, so the build step now defines it and the cache recipe is bumped to
  2; `test/cloud-wsl-gate.test.mjs` pins both. The real fix remains bumping
  `HARNESS_REF` to a tag that carries upstream's removal of the include (its
  HEAD already has) — MSVC says the option "will be REMOVED SOON". The gate
  is the only leg that runs the real-host probes added this release
  (`electron-doctor`, `peripheral-routes`), so its three blind days are also
  why those probes have no hosted evidence yet.

## [0.38.1] - 2026-12-16

This patch release repairs three defects the new tests found — a shell
agent that left a zombie per cancelled request, `bootstrap.sh --install`
failing on a freshly imported Arch, and the shipped musl agents no longer
reproducing from the pinned recipe — and closes the testing gaps the
2026-12-15 panel outage exposed: fixes must now ship a test that was red
before them, peer reachability is judged transitively and loaded for real,
the panel routes are mounted on a real `Context`, the doctor runs under the
Desktop's Electron, and the workflows and the host's `DELETE` contract are
asserted instead of assumed.

### Gates

- **The host contract behind the panel's `DELETE` is a canary, not a note.**
  The status row registers `DELETE` for the panel's clear action, while the
  upstream `ConnectionFetchMethod` union is typed `'GET' | 'HEAD' | 'POST'`.
  Verified on 2026-12-15: the runtime takes it (`/api` is a prefix route with
  no method allow-list; the shared handler selects by plain
  `methods.has(request.method)`). `scripts/check-upstream-contract.mjs` gained
  a ninth audit, `auditConnectionFetch`, that goes red the day upstream
  enforces the union at registration — a constant typed with
  `ConnectionFetchMethod` and initialized, the type's name in a value
  position, membership dispatch gone, or `/api` no longer a prefix route —
  so the clear action breaks in a canary instead of in a release.
- **The doctor is exercised under the Desktop's Electron, not only under
  Node.** The panel spawns `process.execPath` — Electron with
  `ELECTRON_RUN_AS_NODE=1` — and every test had run the doctor under plain
  Node from a checkout. `test/probe/electron-doctor.mjs` (new to the
  closed-app suite) packs the checkout into an npm layout under the Windows
  temp directory, runs `doctor --quick` under the real Electron against the
  real `wsl.exe`, and requires parity with a Node run of the same layout.
  Measured 2026-12-15: 26 checks, `ready`, identical ids, and the two
  Windows-only legs (`host.disk`, `distro.unc`) `ok` under Electron where a
  distro-side Node reports `info`. Recorded with it: a LINKED pnpm checkout
  over `\\wsl.localhost` cannot be loaded by the host's Electron —
  `node_modules/<dep>` is a symlink into `.pnpm` that a Windows process
  cannot follow across the share — so a linked checkout must be npm-installed
  or live on the Windows filesystem. The packaging check now also executes
  the shipped CLIs and imports under npm's hoisted layout, not only inside
  the package.
- **The workflows are read as YAML and their decisions asserted**
  (`test/workflows.test.mjs`). A publish only after the candidate smoke and
  only on a tag push; a release never cancelled by a newer tag while an
  ordinary CI run is; the red-before job's full history; the vendor check in
  the native job; every action pinned to a commit; every checkout declaring
  `persist-credentials`, kept only by the one job that pushes to the
  repository; a time budget on every job. Its first run found the
  `pages-market.yml` checkout leaving its token behind; fixed.

### Fixed

- **The shell agent no longer leaves a zombie per cancelled request.**
  `cancel_current` armed its TERM-grace killer as `( sleep 3; kill -KILL ) &`
  and never reaped it: the killer exited after its grace and sat as `Z sh`
  under the resident until the next request's `wait` happened to collect it,
  so an idle agent kept one zombie per cancel (four after the soak). It is now
  double-forked — orphaned to PID 1, which reaps it — because it can neither
  be waited for (that stalls the next request by up to the grace) nor killed
  when a new request arrives (a cancelled command that ignores TERM still
  needs it). Found by `test/agent-soak.test.mjs`, the new soak: a 32-deep
  pipeline of EXEC / FS / FSB / write-delete / timed-out EXEC frames with an
  abandoned `sleep 30` cancel every ten frames and a host-style restart in
  the middle, against the shell agent and the native binary alike; it
  requires a stable fd table, an unchanged run dir and work tree, no scope of
  its own, and — strictly, with no further request — an empty child list
  after the flood. Measured at 120 frames (~21 s): fds 4→4 and 3→3.
- **`bootstrap.sh --install` works on a fresh Arch.** The pacman branch ran
  `pacman -S --noconfirm --needed …` without `-Sy`, so on an imported Arch
  WSL image or a container — an empty package database — it failed with
  "target not found: bubblewrap" and exit 1: the repair path broken on the
  family it claims. `bootstrap-import.sh` had the right form. Found by the
  new `--install` leg of `test/agent-container.mjs`, which now executes the
  script for real in all five distro containers through a `wsl.exe` shim.
  `bootstrap-import.sh` also initializes `header` before its candidate loop,
  so a tarball with no ELF candidate reaches the "unknown ELF machine"
  message instead of dying on `set -u`.
- **The shipped operator scripts have executing tests**
  (`test/shipped-scripts.test.mjs`): `bash -n` over every shell script under
  `scripts/` and `test/probe/` (36 files, none parsed anywhere before);
  `open-wsl-vscode.ps1` through PowerShell's own parser via the WSL interop
  — with `$ErrorActionPreference = 'Stop'`, without which a parse error
  exits 0 — plus its two argument-refusal branches; `diagnose.sh` producing a
  schemaVersion 2 report and refusing `--fix`/`--install` with exit 2; and
  `bootstrap-import.sh`'s argument gate and pre-import refusals, stopping
  before the first side effect.
- **A read-only real-host probe for the peripheral routes**
  (`test/probe/peripheral-routes.mjs`, wired into the cloud gate next to
  `web-ui-smoke` with the same launch URL): the plugin-update GET equals the
  checkout's version, `policy?detect=1` answers with real presets and paths,
  `open-in-app` refuses every malformed request before its launch seam (the
  real "open VS Code" path is deliberately not driven), and `@` references
  traverse through the real shell agent — list, byte-exact read, and a
  missing path answered as null instead of a hang. Without a launch token
  the route steps SKIP (the host's auth contract) and exit 0. Found on the
  way: the open-in-app route answers `GET` with 404, not 405 — the host's
  dispatcher rejects an unregistered method before the handler runs.
- **A skipped check no longer exits 1 on the Windows CI leg.** Four
  script-style suites closed with `if (tally.passed < checks.length)
  process.exitCode = 1`, which ignored the skip count: on Windows, where the
  `#!/bin/sh` fake is skipped, a clean "5 checks pass (1 skipped)" exited 1,
  and the Windows unit job was red on every push from 0.37.1 to 0.38.0 while
  nothing had failed. `test/skip.mjs` now owns the exit code
  (`exitCodeFor`: a skip is a verdict, only a check that neither passed nor
  skipped fails), and `test/skip.test.mjs` pins the contract and refuses the
  bare comparison anywhere in the suite.

- **The shipped musl agents reproduce from the pinned recipe again.** The
  `native packages` CI job had been red on every push from 0.37.1 through
  0.38.0: the committed `dsh-wsl-agent` binaries were rebuilt from a Cargo
  registry mirror, and the registry source directory carries its index hash
  into the binary through panic locations — `mirrors.ustc.edu.cn-<hash>` on a
  mirrored machine, `index.crates.io-<hash>` on the runner — where no
  `--remap-path-prefix` can reach. The crate now builds from a committed
  vendor directory (`.cargo/config.toml`, `agent/native/crate/vendor/`,
  stored byte for byte), which the `$PWD=/build` remap covers completely and
  which no mirror can change. `scripts/native-rebuild.sh` regenerates the
  directory and refuses to build when it is out of step with `Cargo.lock`,
  the CI job verifies the same before building, and `cargo install` runs from
  `$HOME` so the source replacement cannot hide a tool. Both agents were
  rebuilt with the pinned toolchain (rust 1.99.1 + rust-src, cargo-zigbuild
  0.24.1, Zig 0.17.1), pass the 46-check native suite (x86_64 natively,
  aarch64 under qemu), and reproduce byte for byte across build directories.

## [0.38.0] - 2026-12-15

This release hardens the standalone doctor, the confined launch path and the
shell agent against host-side substitution, aligns the shell and native
agents, surfaces filesystem and lifecycle errors the peer can understand, and
adds gates that answer the question the 2026-12-15 panel outage left open:
would the tests a fix brought along have caught the bug? Every `fix:` commit
must now ship a test that is red on its parent, peer reachability is judged
transitively and loaded for real in a zero-peer directory, and the panel
routes are mounted on a real `Context` with the doctor subprocess reached
end to end.

### Security

- **`wsl_doctor` can no longer be pointed at a host option.** The `distro`
  argument travels as `--distro <name>` and is validated as a plain distro
  token before any subprocess starts; the doctor's `.mjs` transport seam only
  arms under `DSH_WSL_DOCTOR_SEAM=1` (#148).
- **The shell agent's private run directory left the shared `/tmp`.** The
  script snapshot its filesystem workers execute, their argv files and the
  staging pointer now live under the user's runtime/state directory (a
  private tmpfs inside a confined resident), and every worker re-verifies its
  snapshot's digest before running; the staging pointer is shape-checked
  before any `rm -rf` (#148).
- **A per-command confined launch applies its environment inside bwrap** (as
  `--setenv`) instead of through an `env` prefix that ran outside the
  namespace, where a forwarded `PATH`/`LD_PRELOAD` could substitute the
  program that builds the sandbox; the resident path forwards exactly the
  names the one-shot path's `WSLENV` admits (#148).
- **The interop and drive masks are read-only tmpfses**, and `/run/WSL` is
  masked only when the distro has it (the probe reports it), so a strict
  profile no longer fails to start on an interop-disabled distro (#148).
- **One-shot launches always name `WSLENV`** — empty when nothing is
  forwarded — so the host's own list never imports its secrets (#148).
- **`rg --pre`, `--hostname-bin` and `--config-path` are refused** on the
  routed search, and `rg -e --` no longer reads `--` as the terminator
  (#148).
- **Scratch binds are narrow:** only below `/tmp`, `/var/tmp`, `/dev/shm` or
  a `/mnt/<drive>` directory, never an area root, never another distro's UNC,
  and never in a `read-only` profile; a foreign-distro UNC argument is left
  untranslated (#148).
- **The native agent cache moved to `~/.local/lib/dsh-wsl/agent/`** (outside
  the one-click `~/.cache` writable root); the binary lands as a non-executable
  temp file, is verified, then moved into place; the copy has a deadline and
  an empty answer is not cached forever (#148).
- **Doctor quoting:** paths interpolated into `sh -c` are single-quoted, the
  smoke temp dir is shape-checked before `rm -rf`, `USERPROFILE` is refused
  when it carries a cmd metacharacter, and `--redact` now also matches the
  JSON-escaped spelling of every home (#148).

### Fixed

- **Shell agent:** the output capture reads at most `maxout + 1` BYTES
  (`iflag=count_bytes`), so line-buffered output is no longer cut short
  while reported untruncated; a failed argv decode consumes the frame's
  stdin line; `cd --` and silenced stdout for the request cwd; `foo..bar`
  is an ordinary name for `realpath`; staging names are cut to 64 bytes on a
  UTF-8 boundary like the native agent (#149).
- **Native agent:** frame item counts are capped before any reservation,
  `EXEC`/`FS`/`FSB` payloads decode strictly, `SETENV` validates its name,
  `read` fills the window across short reads and retries `EINTR`, and a
  poisoned lock no longer cascades. `cargo test` now runs in CI, the release
  gates and `native:rebuild` (#149, #152).
- **Stale session scopes:** the sweep and the doctor report count the
  `environment-wsl` daemon as a live owner, and both run under a `degraded`
  user manager (#149).
- **Lifecycle:** the daemon/Node/ripgrep staging promises are no longer bound
  to the first caller's abort; the stdin copy handles `EPIPE`, has a deadline
  and bounded capture; the archive download is bounded; the doctor collector
  escalates to `SIGKILL` and stops buffering past the cap; the watcher uses a
  `mktemp -d` state dir, kills its heartbeat first and exits when the host
  stops reading; `collectedAgentExec` treats a `0` cap as unbounded and
  releases a cancelled `waitForExit`; `FSB` frames relabel and replay
  read-only batches (#149).
- **Filesystem contract:** `streamText` errors raised during iteration,
  `resolve`/`lstat`/`checkedTarget`/`watch` translation failures and a
  cancelled batch all surface as the peer's `FsError` dialect; `lstat` reads
  host-joined spellings; Linux paths behind a UNC stay case-sensitive in
  world-key comparisons; a move into a Windows drive path reaches the
  substrate as the distro's `/mnt` spelling; `shell-env` and the auto-preset
  wrapper respect teardown (#150).
- **Policy card:** opening the sidebar no longer boots a stopped distro to
  detect caches; probe answers are sequenced and dropped when superseded;
  custom paths no longer wear the missing mark; a partially configured preset
  stays removable; the directory flow's disposers ride the plugin lifetime
  (#151).
- **Doctor:** profile patch scanning parses YAML instead of matching regular
  expressions; the duplicate `runtime.scopes` row and the inverted sandbox
  retry condition are fixed (#151).
- **Gates:** a scoped coverage allowlist entry is policed on its own floors
  and must be measured; `test/style.mjs` reads the LAST suffix (`.ts`, `.rs`,
  `.test.mjs`, `.patch.yml` are checked now); `client/**` triggers the cloud
  gate; three bilingual doc pairs joined the consistency gate (#152).
- **Red-before gate:** every `fix:` commit in a pull request must ship at
  least one test that is red on its parent and green on itself. The gate
  (`scripts/assert-red-before.mjs`, CI job `red-before`) checks the parent
  out into a throwaway worktree with the same `node_modules`, overlays the
  commit's `test/` paths and runs each candidate on both sides; a test that
  is red on both sides is reported as an error and never counted as a
  catcher. It exists because the panel detection outage above passed every
  gate: the fix's tests had never been run against the broken parent.
- **Peer layering is transitive, and the peer-free set is loaded for real.**
  The layering rule only matched `import … from` on a module's own lines, so
  the three re-export facades (`fs.ts`, `shell.ts`, `index.ts`) and
  `wsl-doctor-command.ts` (which borrows the digest from the tool module)
  were classified as core while reaching a peer one hop away — the same
  shape as the outage, one import away from repeating it. Reachability now
  follows imports and re-exports transitively through the shared
  `scripts/peer-graph.mjs`, the four modules are listed as the layer they
  are, and the packaging check imports every peer-free `lib/*.js` in the
  isolated zero-peer directory so the real loader confirms the analyser.
- **The panel routes' mount layer is exercised on a real cordis `Context`.**
  `test/mount-contract.test.mjs` calls the `status`, `policy` and
  `plugin-update` rows' `apply()` through `ctx.inject(["connection"])` with a
  `connection` service that follows the host's registry contract, dispatches
  by the registered path and method (never a hand-written pathname test), and
  reaches the real doctor subprocess through a `PATH`-staged `wsl.exe`
  wrapper — no stubbed handler options. Breaking the registered path or the
  `connection.fetch.register` call turns it red. The same file records the
  verified fate of the status row's `DELETE` under the host's `/api` channel.

## [0.37.1] - 2026-12-15

This patch release fixes live plugin upgrades failing during enable when an
active WSL session keeps the previous release's modules cached.

### Fixed

- **Live plugin upgrades survive a retained old WSL session.** An active WSL
  preset can keep the previous release's modules in the host's module cache;
  new modules that imported exports added to `writable-roots.js` and
  `sandbox-route.js` failed to link (`does not provide an export named ...`),
  so enable failed and the update rolled back. The live-root registration and
  sandbox provenance APIs now live in new modules instead of adding exports to
  modules the old release already loaded, and an export-baseline test guards
  the upgrade rule.

## [0.37.0] - 2026-12-15

This release hardens long-lived agents and runtime lifecycle boundaries, closes
a worktree-grant privilege gap, and replaces more hand-written parsing with
maintained libraries.

### Changed

- **Runtime dependencies are now `yaml` and `semver` for the policy editor,
  profile helper and doctor parsers.** The policy/profile YAML editor preserves
  comments, flow lists and block mappings without corrupting YAML; doctor keeps
  its tolerant parsing and prerelease/range semantics. After upgrading on
  Windows, rerun `pnpm run sync:windows` so its runtime mirror includes the new
  dependencies (the sync copies them and content-verifies the copy).
- **The native agent uses `base64`, `sha2` and `rustix` instead of hand-written
  codecs, SHA-256 and libc FFI.** `Cargo.lock` is committed and rebuilds run
  with `--locked` and a normalized Cargo home path; both shipped musl agents and
  `agent/native/SHASUMS256.txt` were rebuilt.
- **Developer gates use maintained libraries and automatic discovery.** Unit
  and coverage scripts auto-discover `test/*.test.mjs`; `profile-preset` and
  `doctor` CLI parsing uses `node:util.parseArgs`; Markdown links are extracted
  with `mdast`; coverage is read from Node's `lcov` reporter with `lcov-parse`;
  TypeScript hygiene runs through ESLint and `typescript-eslint`. Shared YAML
  row scanners now live in `scripts/yaml-scan.mjs` (included in the package).

### Fixed

- **Agent leases now measure idle time since the last host activity, not a
  fixed lifetime.** Continuous PING traffic or a long-running request no longer
  lets the shell or native agent exit underneath a live host.
- **Shell FS workers execute a private startup snapshot of the verified agent
  script.** Replacing or deleting the source script during a session no longer
  changes the code a worker runs or defeats the HELLO digest.
- **Native FS deadlines are enforced through blocking edge cases.** Expired
  operations are refused after completion, huge timeout arguments are clamped,
  timed reads and cross-filesystem moves open non-blocking and reject FIFO
  sources, and no-replace moves fall back to copy on `EXDEV`.
- **Lifecycle races are closed.** Status refreshes after clear run against a new
  epoch; update-check state is per owning row and old disposers cannot clear a
  replacement's fact or join its registry read; auto-preset wrappers unwind in
  the right order; `distro: "default"` pins are enforced for routed sandbox
  spawns as well.
- **Additional runtime hardening from the review pass.** Workspace roots are
  validated before `wsl-fs` session-runtime binds; aborted agent requests settle
  when a transport exits during final-answer grace; FS workers run in their own
  process group; explicit distro pins cover sandbox, git and search spawns;
  status mutations require JSON and invalidate in-flight commits; update-check
  and auto-preset hot reload state, cwd-failed EXEC framing, and move destination
  guards before publish are fixed.
- **Deny-reads non-ASCII refusals now report a distinct `unicode` reason** with
  an accurate remedy instead of being grouped with unverified mounts.

### Security

- **Worktree auto-grants check row-level `writableRoots` and
  `writableRootsByDistro`.** If an operator-configured root already covers the
  shared Git directory, `wsl-worktree-grants` adds no automatic grant, so a
  session cannot use an existing writable root to forge worktree pointer files.
  The registry follows mounted-row lifetime and per-distro overrides.

## [0.36.0] - 2026-12-14

This release follows DSH `0.3.0-rc.1` and makes a WSL distro a first-class
execution host: managed Node bootstrap, the official host-picker example, a
pinned execution-host tool contract, and doctor coverage for the narrower
Layer B tool surface.

### Changed

- **The optional WSL execution-host providers follow DSH 0.3.0-alpha.1's
  environment → execution-host rename.** `environment-wsl` and
  `environment-wsl-config` now inject `ctx.execHosts` and run
  `@deepseek-ai/dsh-exec-host/daemon.js` (was
  `@deepseek-ai/dsh-environment/daemon.js`); the daemon banner, the
  `environment-watch` service lookup and the doctor detail text moved with
  them, so the providers no longer wait on a service the host no longer
  registers. The optional peer is now `@deepseek-ai/dsh-exec-host`, first
  published in `0.3.0-alpha.1`, and the dev pins plus the standard-preset
  snapshot moved to the `0.3.0-alpha.1` line; the peer floor at that point stayed
  `>=0.2.3-alpha.3`. Recorded in `docs/PEER-PARITY.md` and pinned by
  `test/environment-wsl.test.mjs`.
- **The pins and floors follow DSH 0.3.0-rc.1.** `devDependencies`, the
  `dsh-*` peer floors and `engines.dsh` moved to `0.3.0-rc.1`;
  `cordis@4.2.0` and `schemastery@3.20.0` replace their alpha pins. The two
  tags' seam packages (`bash-local`, `fs-local`, `fs-patch`, `fs`,
  `subprocess*`, `sandbox*`, `exec-host`) are source-identical, and the
  standard preset did not change, so no runtime `src/` adaptation was
  required. The snapshot is now
  `test/fixtures/standard.patch.dsh-0.3.0-rc.1.yml`; the analysis is recorded
  in `docs/PEER-PARITY.md`.
- **The working-directory prompt survives DSH 0.3.0's required context row.**
  `working-directory-context` (added in `0.3.0-alpha.1`) overwrites
  `working-directory:current` from an outermost `system-prompt/assemble`
  listener after its own `next()`. The plugin's defense listener is now
  registered with `prepend: true` and rewrites the final assembly, so a WSL
  session keeps its POSIX path instead of the host UNC spelling in the system
  prompt; a selected execution host's directory also wins over the local cwd
  in both the working-directory and sandbox-policy entries. Pinned by
  `test/cwd-prompt.test.mjs` and documented in
  `docs/UPSTREAM-PROMPT-ADAPTERS.md`.
- **`ctx.sandbox.describe()` no longer names one world's backend for both.**
  `WslSandboxProvider` overrides the new `0.3.0-alpha.1` hook to return
  `undefined`: a policy-less description cannot choose between the host
  platform chain and distro-side `bwrap`, and the inherited local answer
  (`windows-acl` on this host) would be wrong for a distro call.
- **The WSL execution host bootstraps Node and can appear in the official
  host picker.** When a distro's Node is missing or outside
  `^24.22.3 || >=26.13.1`, `environment-wsl` installs the execution-host
  release's pinned Node 24.22.3 into
  `~/.cache/dsh-wsl/environment/node/`, verifying the upstream SHA-256 and
  falling back to a host download + distro upload when the distro cannot reach
  the network. `bootstrapNode: false` restores the old fail-closed behavior.
  `examples/exec-host-wsl.cordis.patch.yml` composes `exec-host` +
  `environment-wsl-config` + `tool-exec-host` + `client-ui-exec-host` so a WSL
  distro is selectable in the New Session host option. Pinned by
  `test/environment-wsl.test.mjs`.
- **The execution-host tool surface is audited and pinned.** Upstream
  `tool-exec-host` moves only `host: 'bound'` tools: bash, read, write, edit,
  apply_patch, read_image, glob, grep and run_code. `document_*`, `present` and
  `lsp` stay local-only and fail with `HOST_UNSUPPORTED` while a WSL host is
  selected, so the guide now separates the full Layer A surface from the
  host-bound Layer B loop. Leg 8 of `check:upstream` reads each bound tool's
  source and fails if the declaration disappears; see
  `docs/EXEC-HOST-TOOLS.md`.
- **`wsl_doctor` reports a narrowed tool surface on a selected WSL host.**
  When the Session's `toolExecHosts` selection is a confined WSL handle and
  local-only tools are registered, the report gains a
  `exec-host.tool-surface` warning naming the affected tools
  (`document_*`, `present`, `lsp`, `pwsh`) and the two remedies: switch to the
  local host, or use the `preset-wsl` Layer A path. Pinned by
  `test/wsl-doctor-tool.test.mjs`.
- **`wsl_doctor` resolves the distro from a selected WSL execution host.**
  With a local (non-UNC) workspace, the tool now falls back to the Session's
  `toolExecHosts` selection: a default `wsl-<distro>` handle or the host's
  display name supplies the doctor distro, so the `exec-host.tool-surface`
  guard is reachable without an explicit `distro` argument. A custom label
  that cannot name a distro still asks for `distro` explicitly.

## [0.35.1] - 2026-12-10

### Fixed

- **Native policy dropdowns stay readable across app and system themes.**
  Policy option rows now carry explicit foreground and background colors from
  the host palette. This keeps them readable when the Desktop host's
  `color-scheme` disagrees with the app theme, including both light and dark
  theme fallbacks. Pinned in `test/browser/e2e.test.mjs`.
- **A locked preset refusal no longer claims the session runs Windows.** A
  profile-layer reload — the model picker and the settings page both rewrite
  `cordis.patch.yml` — remounts the bundle, and the remount sweeps the live
  sessions. During that remount `composedPreset` can still report the
  registry default for a session whose durable header records the WSL
  preset, so the row asked for a switch it did not need, was refused as
  `agent-preset/locked` (the session already had turns), and turned that
  refusal into "commands run in PowerShell" — a false sentence that stayed
  with the session, because the advisory text was frozen at injection. The
  decision now reads the durable `SessionHeader.agentPreset` first, and a
  session already on the target gets no switch attempt and no advisory; the
  advisory's text also re-checks that header on every render, and an empty
  contribution removes the entry, so a session that later runs the WSL
  preset cannot keep the sentence. Pinned in `test/auto-preset.test.mjs`.
- **Residents no longer delete each other's temporary directories.** Every
  agent parks its working directory under the distro's `/tmp` with its pid in
  the name and judges a sibling's directory with `kill -0 <pid>` — a test
  that means something inside one PID namespace only. The confined write
  resident binds the real `/tmp` (so a granted temp-area write lands where
  every reader reads) but still carried the per-command profile's
  `--unshare-pid`: inside its own namespace it was pid 2, it saw every
  sibling's pid as dead, and it and a shell-backed plain or session resident
  deleted each other's LIVE directory. The victim then failed to create its
  next request's output file, or answered with an empty capture — a `read`
  that reported a non-empty file as empty. The write resident's profile now
  passes no `--unshare-pid`, like the session runtime's; the per-command
  profile keeps its own. Reproduced with the real script under both profiles
  and pinned in `test/agent.test.mjs`.
- **A stopped command keeps the output it printed first, on the agent path
  too.** The one-shot path settles a timed-out or killed command with what it
  collected. The resident path rejected at the abort and dropped the agent's
  final answer, which carries exactly that capture — the command is dead by
  then. The execution handle now asks the agent to wait a bounded grace
  (5 seconds) for that answer when the stop is its own, its timeout or
  `kill()`, and resolves with it; an answer that misses the window settles
  the command as before, with empty output. A caller's own cancellation still
  rejects at once. Verified against the real agent script and pinned in
  `test/agent.test.mjs` and `test/agent-exec.test.mjs`.
- **A command's own output is no longer mistaken for `wsl.exe`'s.** The
  relay's `chdir(...) failed` line counts only when it is on stderr and names
  the directory THIS launch asked `--cd` for, so a command that prints a
  captured relay line (a build log, a test fixture) keeps its result instead
  of failing as "could not enter the working directory". A `WSL_E_*` code
  counts only at the end of a line, the way the launcher writes it; a log
  line that quotes one keeps the failed command's own verdict. Pinned in
  `test/shell.test.mjs` and `test/provider.test.mjs`.
- **The resident path runs commands with the upstream output defaults.**
  One-shot, `wsl.exe` carries `dsh-bash-local`'s `ENV_OVERRIDES`
  (`NO_COLOR=1`, `TERM=dumb`, `PAGER=cat`, `GIT_PAGER=cat`) and lists them
  in `WSLENV`, so a distro command never colorizes or pages for the model.
  The resident path sent none of the four: its own Windows environment is
  pinned, and the per-command `env` was built from `forwardEnv`, the call's
  `env` and the managed `DSH_*` facts alone, so a command's output depended
  on whether the resident was up. The defaults now ride every agent command
  with the one-shot precedence — forwarded host values, then the defaults,
  then the call's `env` and the managed facts. Pinned in
  `test/provider.test.mjs`.
- **A move between two distros is refused instead of landing in the wrong
  one.** A move is one rename inside one distro — the source's. Given a
  destination spelled in another distro's share, the substrate applied that
  path to the source's distro, created or overwrote a file there, and
  reported success. `moveFile` now refuses such a pair with
  `FS_OUTSIDE_DISTRO` before the write fence, whose denial would have
  offered a wider permission that only reached the misdirected rename.
  Pinned in `test/fs-decisions.test.mjs` and `test/provider.test.mjs`.
- **`socketIsolation: strict` reaches the rootless container sockets.** The
  strict probe listed the system-level daemon sockets under `/run` only. A
  non-root WSL user's podman, docker and buildkit listen under
  `$XDG_RUNTIME_DIR` instead, so on such a distro `strict` masked no
  container socket while `podman --remote` still reached the user's own
  daemon. The probe now covers those paths as well as `/run/buildkit` and
  `/run/cri-dockerd`. Pinned in `test/socket-isolation.test.mjs` against
  real sockets.
- **A fresh transport gets its own single rebuild.** The agent's one-rebuild
  allowance was reset only on a revival from `dead`, so after any rebuild
  every later transport's first crash counted as a "second" one — dead at
  once, with no rebuild for the read-only requests in flight — and each
  such crash spent a death, four of which leave the agent permanently out
  until the app restarts. A transport that ends without failing a request
  (an idle retirement, a close) now leaves the next one its own rebuild. The
  crash-loop bound is unchanged: a transport that takes a request down with
  it never resets the allowance. Pinned in `test/agent.test.mjs`.
- **The root filesystem routes the extended-length UNC spelling to the
  distro.** `\\?\UNC\wsl.localhost\<distro>\…` is what a Windows API hands
  back for a UNC path (Node's `fs.realpath.native`). `UNC_RE` did not know
  it, so the root-plane router read it as a host path and served the
  distro's files over the 9P share behind the distro backend's back — not
  the fail-closed routing `root-fs-routing.md` promises. The spelling now
  names the distro everywhere a UNC does. Pinned in `test/paths.test.mjs`
  and `test/fs-routing.test.mjs`.

## [0.35.0] - 2026-12-08

User and project skills are discovered inside WSL sessions again, and a skill
root the session cannot read now says so.

### Fixed

- **Skill discovery inside WSL sessions**: `preset-wsl`'s `skill-filesystem`
  lists a root through `wsl-fs`, re-joins each entry's Linux `displayPath`
  with the host's win32 `path.join` and resolves that again; `resolve()`
  refused the drive-less `\home\andy\…` form that join produces, so every
  user and project skill root (`~/.agents/skills`, `~/.dsh/skills`,
  `<repo>/.agents/skills`) was silently skipped while the host-read bundled
  skills kept working. `resolve()` now reads a leading-backslash,
  drive-less path back as the Linux path it came from (`hostJoinedPosixPath`);
  every previously accepted spelling is unchanged. Pinned by the round-trip
  check in `test/provider.test.mjs` (`path.win32` applied on every platform)
  and by `test/skill-filesystem.test.mjs`, which runs the real
  `@deepseek-ai/dsh-skill-filesystem` provider over the plugin filesystem.
  `docs/LIMITATIONS.md` records the contract and the Chokidar boundary.

### Added

- **Preflight names an unreadable skill root in the session**: when a WSL
  session opens, `wsl-preflight` reads the session's skill roots once through
  the preset's own filesystem (the project's `.dsh/skills` and
  `.agents/skills` under the nearest `.git` ancestor, the user's
  `~/.dsh/skills` and `~/.agents/skills`); a root that fails is announced as
  a runtime-context entry with its code and the `/wsl-doctor full` remedy.
  Upstream only logs that failure to the app log, so the session saw nothing
  but a quietly shorter catalog. An absent root is "no skills", not an
  advisory. No new configuration key.
- **Consumer-driven test coverage**: `test/skill-filesystem.test.mjs` (the
  real `@deepseek-ai/dsh-skill-filesystem` provider over the plugin fs, new
  exact-pinned devDependency) and the real-machine probe
  `test/probe/skills.sh`, which replays the upstream discovery sequence —
  including the win32 join — for every root a WSL session scans. The probe
  joins the closed-app suite (19 → 20 entries) and the Cloud WSL Gate.

### Changed

- `CONTRIBUTING.md` / `CONTRIBUTING.zh.md` state the rule this incident
  produced: every replaced service needs a test driven by its real upstream
  consumer; byte parity proves the shape, not the behavior.
- `docs/upstream/promotion-map.md` gains appendix D, the inventory of
  upstream consumers that depend on a `displayPath` resolving again.
- `docs/QUICKSTART.md` / `docs/QUICKSTART.zh.md` say where skills live for a
  WSL session (project `.agents/skills`, and the Windows-side
  `%USERPROFILE%\.agents\skills`; `~/.agents/skills` inside WSL is not
  scanned). `docs/CONFIGURATION.md` / `docs/CONFIGURATION.zh.md` describe the
  preflight's skill-root check; `docs/PEER-PARITY.md` records the FileSystem
  contract cases; the suite-size references in `docs/VALUE.md`,
  `docs/RELEASING.md`, `docs/ARCHITECTURE.md`, `docs/root-fs-routing.md` and
  `docs/ROADMAP-1.0.md` follow the 20-entry suite.

## [0.34.1] - 2026-12-07

Refreshed plugin icon, bilingual README, architecture diagrams and UI
screenshots now ship in the package; full `0.2.3-alpha.4` peer-parity re-walk.

### Changed

- **Packaged branding and docs refresh**: the new `assets/icon.svg`
  (Windows-to-WSL portal motif), the rewritten bilingual `README.md` /
  `docs/README.zh.md`, dark architecture diagrams and updated screenshots
  (including `wsl-panel.png` and `policy-card.png`) are included in the npm
  package and GitHub Release.
- **`docs/PEER-PARITY.md` re-walked against `0.2.3-alpha.4`**: every table row
  re-anchored to `@deepseek-ai/dsh-util-file-operations@0.2.3-alpha.4`
  (where the shared file rules now live), alpha.4 integrity values recorded;
  no string or behavior drift, no source change, peer floor stays
  `>=0.2.3-alpha.3`. `docs/REQUIREMENTS.zh.md` (R16) updated.
- `test/fs-routing.test.mjs` also asserts that `distroContains` treats the
  child path's distro name case-insensitively.

## [0.34.0] - 2026-12-07

Visual sandbox and toolchain cache Policy Card, optional `environment-wsl`
distro registration providers, `sandbox-wsl` security parity and
`networkIsolation`, `sessionSandbox: "auto"` default, DSH `0.2.3-alpha.4`
compatibility, first-run onboarding improvements, and cloud real-host Web UI
gate.

### Added

- **Visual sandbox & toolchain cache policy editor in the WSL sidebar panel**
  (`src/policy-config.ts`, `dsh-plugin-wsl-env/policy-route` at
  `GET`/`POST /api/wsl-env/policy`, `client/policy-card.js`): configure default
  `distro`, `sessionSandbox`, `agentBackend`, security postures (`Standard`,
  `Balanced`, `Strict`, or granular `socketIsolation`, `interopVisibility`,
  `maskWindowsDrive`, `networkIsolation`), toggle curated or custom
  `writableRoots` toolchain caches (with on-demand distro cache detection via
  `?distro=<name>&detect=1` and 2-step confirmed creation of missing cache
  directories via `POST { action: "mkdir" }`), and toggle curated or custom
  `denyReads` credential paths, non-destructively synchronized across
  `preset-wsl` (`wsl-shell`/`wsl-fs`), `subprocess-wsl`, `fs-routing`, and
  `sandbox-wsl` inside the active profile's `cordis.patch.yml`.
- **Root `sandbox-wsl` and `environment-wsl` security parity (`denyReads`,
  `socketIsolation`, `interopVisibility`, `maskWindowsDrive`)**:
  `WslSandboxProvider` (`src/sandbox-provider.ts`) and
  `environment-wsl`/`environment-wsl-config` (`src/environment-wsl-core.ts`,
  `src/environment-wsl.ts`, `src/environment-wsl-config.ts`) now enforce
  synchronized `denyReads` masks, socket isolation (`off` / `session-bus` /
  `strict`), `interopVisibility` (`/mnt` + `/run/WSL` masking), and
  `maskWindowsDrive`, with `src/policy-config.ts` keeping `sandbox-wsl` aligned
  with `preset-wsl`. Creating missing `writableRoots` directories from the
  Policy Card (`client/policy-card.js`, `client/panel.js`) also automatically
  triggers a quick distro status refresh when new directories are created.
- **Cloud WSL real-host Web UI gate & Policy Card smoke check**
  (`.github/workflows/cloud-wsl-gate.yml`, `test/probe/web-ui-smoke.mjs`):
  executes Playwright Chromium against the live Desktop Web UI during the
  cloud Windows+WSL gate (verifying panel entry, Policy Card posture load,
  `Add workspace`, and WSL directory picker) and uploads
  `cloud-web-ui-smoke.txt`.
- **Sandbox bind/mask mount-order invariant** (`src/sandbox-route.ts`):
  `withBinds` now inserts scratch `--bind` mounts before any post-root
  `--ro-bind`, `--ro-bind-try`, `--remount-ro`, or non-`/tmp`/non-`/dev/shm`
  `--tmpfs` overlay so scratch grants never shadow or break `denyReads`,
  `maskWindowsDrive`, socket masks, or read-only subpaths.
- **Git credential helper & SSH isolation diagnostic** (`git.credentials` in
  `scripts/doctor/parsers.mjs`, `scripts/doctor/distro-checks.mjs`,
  `locale/doctor/checks.json`, `client/catalogs.js`, and `src/wsl-doctor-tool.ts`):
  warns when a distro Git credential helper relies on Windows interop under
  confined interop/socket settings or when `~/.ssh` is hidden by `denyReads`.
- **Optional `environment-wsl` and `environment-wsl-config` providers**
  (`dsh-plugin-wsl-env/environment-wsl`,
  `dsh-plugin-wsl-env/environment-wsl-config`, optional peer
  `@deepseek-ai/dsh-environment >=0.2.3-alpha.3`; see
  [API.md](../API.md)): registers WSL distros on `ctx.environments`
  using the official `@deepseek-ai/dsh-environment/daemon.js` over stdio
  (supporting protocol 1.0 banner parsing, protocol-major-namespaced staging
  at `~/.cache/dsh-wsl/environment/p<major>/<sha256>/daemon-<major>.js`,
  auto-probed or explicit `--ripgrep`, and clamped combined `killGraceMs`)
  with content-addressed distro caching and sha256 verification, distro Node
  version checks (`^24.22.3 || >=26.13.1`), fail-closed distro `bwrap`
  confinement, and systemd user scope supervision (`sessionSandbox: "auto"`).
  Also pinned `devDependencies` to DSH `0.2.3-alpha.4` (`cordis@4.2.0-alpha.3`,
  `schemastery@3.20.0-alpha.3`) while keeping `peerDependencies` compatible
  with `>=0.2.3-alpha.3`. `environment-wsl-config`
  discovers distros via `wsl.exe -l -q` (excluding `docker-desktop` and
  `docker-desktop-data` by default), tracks additions/removals without displacing
  explicit `environment-wsl` handles, and `environment-watch` reports
  `environment.confined` (`ok`) when every registered handle is confined.
- **`networkIsolation` on `wsl-shell`** (`"inherit"` | `"none"`, default
  `"inherit"`; see [CONFIGURATION.md](../CONFIGURATION.md)): passes
  `--unshare-net` consistently across resident, session-runtime, and one-shot
  confined commands (inert under `danger-full-access` and `sandbox: false`;
  `enforcement` remains `partial` while Windows interop is reachable).
- **Peer-free confinement and supervision primitives**: added `unshareNet` and
  `readonlySubpaths` to `bwrapProfileArgs` / `bwrapArgvPrefix`
  (`lib/bwrap.js`, forwarded through `lib/sandbox-core.js` and
  `lib/session-runtime.js`), plus validated `SessionLimits` (`memoryHigh`,
  `memoryMax`, `tasksMax`, `cpuQuota`) on `sessionScopePrefix`
  (`lib/session-scope.js`, `lib/session-runtime.js`).
- **CLI binary entrypoints & bilingual npm metadata**: exposed
  `dsh-plugin-wsl-env`, `dsh-wsl-doctor` (`0755` executable
  `scripts/doctor.mjs`), and `dsh-wsl-preset` (`0755` executable
  `scripts/profile-preset.mjs`) via `package.json` `"bin"`, added
  `--network-isolation` and `--interop-visibility` to
  `scripts/profile-preset.mjs`, and added
  `examples/environment-wsl.cordis.patch.yml`
  as a minimal opt-in template alongside bilingual package keywords.
- **First-run onboarding & panel actions** (`lib/status.js`, `client/`):
  added a 3-step onboarding card, an empty-distro `wsl --install` guide,
  one-click copy buttons on copyable remedy commands (`IssueList` and
  `CheckDetails`), and inline two-step confirmation for **Install bubblewrap**
  (`POST ?action=install`, `--fix --install --yes`) and **Fix system setup**
  (`POST ?action=system`, `--fix --yes` covering `git.win-safe` and
  `session.linger`).
- **Shared internal distro filtering & onboarding doctor checks**: extracted
  `INTERNAL_WSL_DISTROS`, `isInternalWslDistro`, and `partitionWslDistros` in
  `lib/wsl.js` so `picker`, `status`, `doctor` auto selection, and
  `environment-wsl-config` skip `docker-desktop` and `docker-desktop-data` by
  default; added reversible `fix.linger` (`loginctl enable-linger`) in
  `doctor --fix`, `tools.node` daemon Node compatibility verification
  (`^24.22.3 || >=26.13.1`), and Alpine `apk` support in `scripts/bootstrap.sh`.

### Changed

- **Shipped default `sessionSandbox` changed from `true` to `"auto"`** in
  `cordis.patch.yml`, `preflight`, and `doctor` so distros without systemd or
  linger activate immediately and fall back to per-command `bwrap` isolation
  with a non-blocking warning instead of failing startup.
- **Closed remaining `@deepseek-ai/dsh-fs-local@0.2.3-alpha.3` behavioral
  divergences** ([PEER-PARITY.md](../PEER-PARITY.md),
  [DIAGNOSTICS.md](../DIAGNOSTICS.md)): ordinary distro permission refusals
  (`EACCES`/`EPERM`) now map to `FS_PERMISSION_DENIED` while preserving
  `FS_SANDBOX_DENIED` for mutation read-only-bind denials; `readForEdit` scans
  the full buffer for NUL bytes and uses the `"edit"` error dialect; and
  `editText` on a missing file reports `FS_STALE_VERSION` (`file changed since
  it was read`).
- **Refreshed user and reference documentation** across README, Quickstart,
  Configuration, Limitations, Value, API, Architecture, and Diagnostics pairs.

### Fixed

- **Desktop `app.asar` built-in skills readability**: added `isHostAsarPath`
  (with lexical `.` / `..` traversal guards) in `lib/paths.js` and delegated
  read-only operations (`resolve`, `lstat`, `stat`, `readText`, `streamText`,
  `readBytes`, `readByteRange`, `listDir`) on host `*.asar` paths in
  `WslFileSystem` to `LocalFileSystem`, keeping writes/mutations fail-closed.
- **DSH `>= 0.2.3-alpha.4` `directoryFlow` wiring & `0.2.3-alpha.3` health-check
  compatibility** (`client/directory-flow.js`, `cordis.patch.yml`): added
  `directory-picker-browse-surface`, the unified `directory.browser` Component
  Factory, and `priority: 100` `directoryFlow` slot registrations for
  DSH `>= 0.2.3-alpha.4`, while preserving `0.2.3-alpha.3` priority-0 direct
  occupant detection so it triggers no false-positive `pickerBroken` alert.

## [0.33.0] - 2026-12-06

Credential-path hiding (`denyReads`), off-startup distro warming, resident
`forwardEnv` and single-flight cancellation reliability, formalized native
agent crate with directory `fsync`, modularized `doctor` and `client` sources,
and refreshed repository documentation.

### Added

- **`denyReads`: hide credential paths from a confined session** (opt-in, default
  `[]`). A listed directory is an empty read-only tmpfs to confined commands and
  a listed file cannot be read. The file tools refuse a listed path by its
  physical path — the read, list and search tools and, under `workspace-write`,
  the change tools too (`FS_READ_DENIED`; a search settles with rg's error
  exit) — and a directory listing leaves listed children out. With a list
  configured, a search target must be spelled inside the working directory,
  and the search tools then reach the working directory only. The same list
  goes on `wsl-shell`, `wsl-fs` and `subprocess-wsl`; the three rows do not
  share it. The command plane has a precondition: under the default
  configuration a confined command can still start a Windows program and
  read a listed path through it, so the list holds for commands only with
  `interopVisibility: masked` together with `socketIsolation: strict` — the
  `wsl-shell` row logs a warning at start while a list is set without them.
  An entry whose physical path lies on a case-insensitive file system (a
  Windows drive under `/mnt`, say), or that the distro cannot check, is
  refused: the whole list fails closed with `SANDBOX_INVALID_ROOT`, because
  another letter case of the path would read the same file. Inert under
  `sandbox: false` and `danger-full-access`, and outside
  the root plane (GUI file tree, picker, terminals, `fs-routing`, the root
  `sandbox-wsl` row); `enforcement` stays `partial`. Added `sandbox.deny-reads`
  to the standalone doctor check suite and `--deny-reads` to
  `scripts/profile-preset.mjs` to validate preset synchronization and the
  command-plane prerequisites. See [CONFIGURATION,
  "Hidden paths (denyReads)"](../CONFIGURATION.md#hidden-paths-denyreads).

### Changed

- **Application startup no longer waits for — or triggers — a distro boot.**
  The `wsl-shell-env` row warmed the default/pinned distro's environment facts
  with an awaited `wsl.exe -d <distro>` probe inside its async `apply`; the
  loader waits for every row before the app reports ready, so a stopped
  default distro put a WSL VM boot (tens of seconds) on the startup critical
  path. The warm is now fire-and-forget and running-gated: it probes only a
  distro WSL already reports running, and a stopped one keeps its facts absent
  until a session created in it warms them (`resolve` serves facts
  synchronously from the cache and tolerates their absence). The
  `wsl-preflight` load pass (`startup: true`) likewise probes only a running
  distro — a stopped one is left to the session-open check, which runs at the
  moment its commands would boot it anyway. Warm behaviour is unchanged: a
  running distro's facts and load-pass verdict still land at mount, now off
  the activation path.

- **Commands run through the resident agent receive the names listed in
  `forwardEnv`.** The value is taken from the host process environment, as
  `WSLENV` imports it on the one-shot path, and the call's own `env` and the
  managed `DSH_*` facts are laid over it in that order. The managed
  `DSH_HOME` and `DSH_PROFILE_DIR` paths reach the command as
  `/mnt/<drive>/…` on that path too. A custom name in `forwardEnv` used to
  reach only the commands that ran one-shot.

- **A one-shot command escalated to `danger-full-access` reports its sandbox
  facts.** With the sandbox on, such a command now settles with
  `sandbox: { mode: "danger-full-access", denied: false, sessionScope:
  "per-command" }`, as the same command already did through the resident; it
  carried no sandbox fact at all.

- **One caller's cancellation no longer fails the callers waiting with it.**
  The one-time check of a `writableRoots` grant and the cached lookup of the
  distro's `node` are shared between concurrent callers; an abort now settles
  only the caller that aborted, where it used to fail the shared result for
  everyone. Killing a search now interrupts its in-flight `denyReads` check
  instead of waiting for it to finish, the entries the `denyReads` probe
  skipped are logged for searches as they already were for commands and file
  tools, and the root `sandbox-wsl` row asks its own `wslPath` when it expands
  a `~` grant.

- **A confined git command whose arguments contain `--` keeps its scratch
  grants and its path translation.** The root `ctx.sandbox` now places the
  writable scratch binds before bwrap's own option terminator — the first
  `--` — and still translates the host-canonical paths that follow it; with
  an inner `--`, as `git diff -- src` carries, the binds used to land inside
  git's arguments and those paths went untranslated. Only `GIT_INDEX_FILE`
  and `GIT_OBJECT_DIRECTORY` receive a scratch bind: other path-shaped
  `GIT_*` values (`GIT_DIR`, `GIT_CONFIG_GLOBAL`,
  `GIT_ALTERNATE_OBJECT_DIRECTORIES`) no longer widen the sandbox's writable
  surface, and a `..` segment in such a path is folded first.

- **The workspace containment check folds `.` and `..` segments before it
  compares, and reads the legacy `\\wsl$\<distro>` share as the
  `\\wsl.localhost\<distro>` share.** A path such as `ws/../secret` no longer
  passes as lying inside the workspace, and a path spelled through the legacy
  share is no longer taken for one outside it.

- **The `DSH_WSL_DOCTOR` command quotes its `WSLENV` value for the shell.**
  An inherited `WSLENV` that contains shell metacharacters now reaches the
  distro literally instead of being expanded there. `@deepseek-ai/dsh-fs-patch`
  and `@deepseek-ai/dsh-tools` are declared optional peers, so an install no
  longer treats them as required.

- **Port polling no longer keeps the shared resident agent alive forever (`OI-4`).**
  `scanListeningPorts` now sets `touchIdle: false`, `WslAgent` reconciles
  idle timer expiry after non-touching work and exposes `retiredIdle`, and
  `wsl-shell-env` pauses background port polling once a distro's resident
  retires idle until the next foreground `resolve()` / `consider()`.

- **Native agent crate formalized and parent-directory `fsync` aligned (`OI-5`).**
  Moved the native crate from `agent/native/spike/` to `agent/native/crate/`
  (`dsh-wsl-agent` `0.1.0`), added best-effort parent-directory `fsync` on
  `write`, `delete`, and `move` (with `sync_all` on cross-filesystem `move`
  staging) plus numeric window validation on `read` (`PEER-PARITY`), aligned
  `agent/wsl-agent.sh`'s `fs_delete` with `sync -d`, and rebuilt both
  static-musl binaries (`x86_64` and `aarch64`).

- **Modularized `scripts/doctor.mjs` and the `client.js` bundle build.**
  Split `scripts/doctor.mjs` into peer-free acyclic modules under
  `scripts/doctor/` (keeping `scripts/doctor.mjs` as the CLI entrypoint and
  public re-export facade) and split `client.js` into `client/*.{js,d.ts}`,
  deterministically bundled to root `client.js` via `esbuild` in
  `scripts/build.mjs` and checked byte-for-byte by `lint:build`.

- **Refreshed and standardized repository documentation.** Updated the
  architecture, diagnostics, configuration, limitations, contributor, and
  governance docs for the modularized `scripts/doctor/` and `client/` layouts
  and post-`0.32.1` changes, and polished the Chinese documentation for
  technical clarity and conciseness.

### Fixed

- **Cancelled write staging cleanup race in `agent/wsl-agent.sh`.** Staged
  atomic write paths are now recorded before directory creation and swept when
  `SIGUSR1` or a deadline tears down the FS subshell, eliminating orphaned
  staging directories when a write is cancelled mid-flight.

## [0.32.1] - 2026-12-03

A metadata-only patch: everything the plugin market index format needs to
list the package, plus the repository side that publishes the first
community index.

### Added

- **The package can now be listed in a plugin market index.** The reference
  generator lists a version's DSH compatibility from the manifest's
  `engines.dsh`, falling back to the conjunction of its `@deepseek-ai/dsh-*`
  peer ranges; the package now declares `engines.dsh: >=0.2.3-alpha.3`
  explicitly — the same floor its peers already state — so the listed range is
  author-declared rather than synthesized, and market-origin installation,
  which rechecks the source manifest, finds the declaration on 0.32.1 itself.
  It also ships `assets/icon.svg`, declared as `icon`, which an index reads
  for the Discover card (title and description already come from the plugin's
  `locale/*.json` `meta` fields in all eight languages).

- **A community plugin market index**, published through GitHub Pages.
  `market/plugins.txt` is the source list, `market/index.json` the generated
  format-1 index (committed after each regeneration — `market/README.md` has
  the procedure), `scripts/market-regen.sh` clones the harness checkout and
  runs the reference generator against the list, and a `Market pages` workflow
  deploys `market/` to Pages on pushes that touch it.

## [0.32.0] - 2026-12-02

The 0.2.3-alpha.3 adaptation: `writeBytes`, the Host-only workspace
contract, linked-worktree Git-directory grants, and the WSL routing and
probe fixes found while verifying them on the real machine; plus the
doctor's evidence-tight verdicts and the panel's localized, scannable
doctor results.

### Added

- **The WSL panel's doctor results speak the app's language and render as a
  compact table.** The panel follows the harness client `locale` service:
  en/zh catalogs for all chrome, a re-render on language switch, and a zh
  fallback when the service is absent. Check details become an aligned
  status / check / result-remedy table, one row per check, with a localized
  title and one-line description on hover and tinted fail/warn rows;
  findings and repair rows carry localized titles too. At the source,
  `doctor --json` honors `--locale` and the status route passes the app
  language; a paired catalog (`locale/doctor/checks.json`) renders check
  text in the active language while commands, paths and key names stay
  verbatim, and unmatched output falls back to English. English call sites
  and the model-tool path are unchanged.

### Changed

- **The peer canary follows only the `@deepseek-ai/dsh-*` line and runs the
  peer-reading gates.** cordis and schemastery keep their dev pins — each dsh
  package declares its own range for them, and their own `next` dist-tag tracks a
  separate alpha line — and the scratch upgrade runs `lint:build`, `lint:types`
  and `test:unit` instead of the full `pnpm test`. The chain's earlier
  style/links/requirements gates read no peer, and the doc-consistency gate
  compares SUPPORT's floor with a scratch manifest that moves the floor without
  the prose a floor-raising commit carries, so the full chain stopped at that
  gate before the type and unit gates ever ran. Fixes the 2026-11-23 red run that
  rewrote cordis to an alpha and failed on a harness line byte-identical to the
  pinned one.

- **The DSH peer floor moves to `>=0.2.2-rc.5`; the dev pins follow.**
  Re-packed `dsh-fs-local`, `dsh-fs` and `dsh-bash-local` at rc.5 and diffed
  against rc.2: all three shipped `lib/index.js` are byte-identical
  (1035/147/332 lines), so the PEER-PARITY reference table stands unchanged;
  the sha512 integrities are re-recorded and cross-checked against
  `npm view dist.integrity`. The standard preset snapshot is byte-identical
  across rc.2→rc.5, so `preset-wsl` changes only its source-tree comment.
  SUPPORT, MIGRATION, AGENTS, the protocol/seam notes and PARITY name the new
  floor; the weekly canary now reports no delta against the pinned line.

- **The doctor CLI test suite runs in parallel.** The single ~1900-line
  file ran ~100 real-subprocess checks serially and dominated the unit
  run's wall clock. A shared fixture (`test/doctor-fixture.mjs`) now owns
  the fake executables and scratch state, the CLI cases live in six
  section files plus a slimmed core, and the pure parsers/verdict helpers
  moved to a zero-spawn file; all 94 original case names and assertions
  carried over verbatim. `DSH_WSL_DOCTOR_SETTLE_MS` shortens the flake
  settle for the test suite only (production stays 2 s; a non-integer
  value is ignored). Measured: full `pnpm test` 118.5 → 56.5 s, largest
  doctor file 103 → 34 s.
- **The Windows mirror sync copies only the runtime set.** The mirror's
  consumers are the app (`exports` → `lib`, `client.js`,
  `cordis.patch.yml`, `agent/`, `locale/`), the doctor subprocess and the
  open-in-app probe; the full-checkout tar was also copying the dev tree
  and build caches they never read. One EXCLUDES array now drives both
  the tar and the verification diff so copy and verification cannot
  drift. Measured on the real mirror: payload 4179 → 217 files /
  80 → 3.4 MB, verification diff 47.3 → 1.5 s, full sync 164.1 → 7.3 s.
  The additive contract is unchanged; stale copies were removed once by
  hand.

### Removed

- **The `wsl-cwd-prompt-tool` row and the `./cwd-prompt-tool` export.**
  Upstream removed the model-facing `working_directory` tool in
  0.2.3-alpha.1 (`ed30d274f1`): only Host operations move a Session's
  directory, and `workingDirectory.set()` moves the workspace-write boundary
  with it. The replacement row this plugin mounted let the model move that
  boundary by `cd`; the 2026-12-01 adjudication removes it to align with the
  Host-only contract. The `wsl-cwd-prompt` display rewrite stays. A bash `cd`
  lasts for its own command; persistent directory changes ride Host
  operations (`enter_worktree`/`exit_worktree`, the workspace choice).

### Fixed

- **The HMR update gate works on the alpha.3 line again.** Three defects:
  since 0.2.3-alpha.1 the host hmr service watches the `--patch` overlay's
  directory, and chokidar's watch of the host-normalized forward-slash UNC
  dies with EISDIR, taking hmr down (the actual `hmr=never-mounted` cause);
  the gate's FROM/TO pins predated the alpha.3 peer floor (the host refuses
  a plugin whose peer range excludes it); and the manager requires the
  target version to be newer than the installed one, which two commits at
  the same version cannot satisfy. The gate's overlays now generate into
  the Windows-side DSH_HOME (`write_overlay` honors `WRITE_OVERLAY_DIR`
  and returns the directory's own coordinate), the pins refresh to
  alpha.3-compatible commits, and the TO pin rides the 0.32.0 version
  bump.
- **Forward-slash WSL UNC paths route to the distro.** The client's
  resource addresses normalize a UNC to forward slashes
  (`//wsl.localhost/<distro>/...`) before the Host filesystem sees it;
  `isWslUnc`/`uncToPosix` recognized only the backslash spelling, so a
  document link carrying that form fell through to a literal distro path
  and the preview reported "file not found". The UNC pattern now accepts
  both separator styles (and still rejects non-WSL shares and
  single-slash POSIX paths). Regression coverage is persistent: paths
  and fs-routing unit checks, a composition dispatch check across
  resolve/stat/readText/lstat, and a live fs-routing probe leg that
  reads a planted ext4 file through the forward-slash spelling.
- **`probe:all-closed` shows when it finishes.** The launcher spawned a
  detached worker and exited immediately, leaving the terminal no completion
  signal (the verdict only landed in the scratch log). The launcher now
  streams the worker's log live, waits for it, and exits with its verdict;
  the worker stays setsid-detached, so closing the terminal still never
  kills a running suite.
- **The upstream worktree service's path arguments reach the distro in
  distro coordinates.** The service passes the root filesystem's
  host-canonical `processPath` answers (UNC) as git/node argv; the routed
  sandbox spawn translated cwd and environment but not argv, so distro git
  read a UNC as a relative name and created a literal
  `\\wsl.localhost\...` directory. Program arguments after the profile
  separator that are wholly a UNC or a single-value drive path now
  translate; data arguments pass through unchanged.
- **The upstream worktree service works on WSL sessions.** Two defects
  blocked `enter_worktree`: unset `GIT_*` selectors reached the distro as
  empty strings through WSLENV (below), and the service's bare `node`
  command died at the Windows executable lookup (`subprocess-local:
  command "node" was not found on PATH`). The root subprocess now resolves
  a failing bare `node` inside the distro through the login shell
  (`command -v node`, cached per distro), returning the absolute Linux
  path the sandbox fence passes through; a nodeless distro rethrows.
- **Unset `GIT_*` selectors no longer reach the distro as empty strings.**
  `wsl.exe` materializes a WSLENV-listed but unset Windows variable as an
  empty string in the distro, and `GIT_DIR=''` is fatal to git
  (`not a git repository: ''`). The upstream worktree service clears the
  repository selectors with `undefined` values; the one-shot git and routed
  sandbox paths named every `GIT_*` key in WSLENV regardless, so worktree
  scans (which always ride the one-shot transport) failed on every call.
  `translateGitEnv` and `sandboxSpawnRewrite` now name only defined values;
  Node omits undefined env values at spawn, delivering the intended clearing.
- **The native agent binaries build reproducibly across machines (#118).**
  The committed musl binaries embedded six absolute
  `/home/<user>/.rustup/.../library/*.rs` std panic-location paths, so a CI
  build under `/home/runner/...` differed byte-for-byte — the divergence
  started at the ELF entry, not strip or `.comment`. The pinned cargo-zigbuild
  recipe now remaps the rustup sysroot and the workspace to fixed prefixes
  (`--remap-path-prefix=$(rustc --print sysroot)=/rustc`,
  `--remap-path-prefix=$PWD=/build`). A second cause remained: the toolchain
  did not pin `rust-src`, so CI's auto-installed toolchain lacked the component
  and six std `#[track_caller]` locations fell back to the precompiled std's
  `/rustc/<hash>` form while local builds resolved them through rustlib source
  (a 128-byte divergence at the ELF entry). `rust-toolchain.toml` now pins
  `components = ["rust-src"]`. With both fixes the CI pinned build reproduces
  the committed bytes exactly (x86_64 and aarch64), two independent local
  builds are byte-identical, and both pass the 41-check spike suite (aarch64
  under qemu); `SHASUMS256.txt` is updated. The `native-package` gate now
  fails on a build/committed mismatch instead of warning. Also corrected the
  `native` job comment that still pointed at the non-existent
  `agent/native/spike/rust-toolchain.toml` (the pin lives at the repository
  root).

- **A distro session's host-plane sandbox calls now run confined inside the
  distro.** `ctx.sandbox` is served by `lib/sandbox-provider.js`
  (`WslSandboxProvider`, row `sandbox-wsl`): a host workspace is delegated
  unchanged to the shipped `LocalSandboxProvider`, and a
  `\\wsl.localhost\<distro>\...` workspace gets the distro-side `bwrap` profile.
  The root `subprocess` row recognises that argv and launches it over the
  resident agent (one-shot `wsl.exe --exec` when the agent is out), translating
  the spawn's path-shaped `GIT_*` environment and binding a git snapshot's
  private index/object store — the caller's own scratch, not the whole temp
  root. A git program is normalised to the distro's `git`; a program only the
  host can run is refused with `SANDBOX_UNAVAILABLE` and that reason. The
  failure that motivated it: the forge panel's Git status, the worktree
  service, the terminal controller's agent launches and `ptc-runtime` resolve
  the session's policy and call `ctx.sandbox.confine`, so the win32 chain tried
  a windows-acl workspace grant on the 9P share — `GetNamedSecurityInfoW`
  answered Win32 1 (`ERROR_INVALID_FUNCTION`) — and the session panel reported
  `sandbox-local: windows-acl workspace grant failed` (R32).
- **The routed-sandbox spawn now carries the full subprocess handle.** A distro
  workspace's confined spawn (`lib/sandbox-exec.js`) returned a collected handle
  without the seam's `waitForExit`, so the forge panel's `runGit` — which ends
  with `child.terminate(); await child.waitForExit()` — failed with
  `child.waitForExit is not a function`, the panel reported "could not read git
  information", and the per-turn changed-files card (fed by the same git path)
  stayed empty. The handle now implements `waitForExit` (true once the routed
  exec settles, delegated to the one-shot handle when the resident is out,
  `false` on an aborted drain) and `terminate`; `test/sandbox-spawn.test.mjs`
  mounts the real provider with a scripted resident so the seam's members are
  asserted at the boundary that missed them. A separate control channel
  (`stdio.control: "pipe"`, such as the `ptc-runtime` worker protocol) is now
  refused by name: `wsl.exe` forwards no extra file descriptors, and a loud
  refusal beats a silently dead pipe.
- **The hosted Windows + WSL gate pins the plugin's own peer line again.**
  `cloud-wsl-gate.yml` still checked out `dsh-v0.2.2-rc.5` while
  `peerDependencies` required `>=0.2.3-alpha.3`, so `dsh plugin` refused the
  install ("incompatible with dsh 0.2.2-rc.5") and the gate failed at
  "Install and compose local WSL plugin" before any probe ran. The pin now
  names `dsh-v0.2.3-alpha.3`, and `test/cloud-wsl-gate.test.mjs` asserts the
  pinned `HARNESS_VERSION` equals the manifest's `@deepseek-ai/dsh-fs` floor,
  so the two cannot drift apart silently again.

- **Doctor verdicts no longer outrun their evidence.** Five verdicts were
  looser than the checks behind them: `sandbox.bwrap-usable` blamed "the
  kernel" for every failed profile — it now reads
  `max_user_namespaces`, `unprivileged_userns_clone` and
  `apparmor_restrict_unprivileged_userns` in the same spawn and names
  which knob withheld the namespace, each with its own sysctl remedy
  instead of reinstall advice that cannot fix it; `git.win-safe` passed
  on any `safe.directory` entry containing the host string — it now
  trusts only share-wide `//wsl.localhost/*` entries (including the
  `%(prefix)/` spelling recent git writes) and warns that a narrower
  workspace entry leaves the rest of the share untrusted;
  `sandbox.isolation` warns when the probe detects a reachable user bus,
  system bus or container socket even though `off` is the shipped
  default; `sandbox.grants` with no `writableRoots` reports info with the
  toolchain-cache remedy attached instead of a bare ok that hid it from
  the panel's warning list; and `peers.versions` annotates a match past
  the declared major line as a match, not a compatibility claim.
  `host.disk` and `distro.unc` details say "not checked" explicitly inside
  a distro, where they never run. `session.user-manager` keeps accepting
  `degraded` on purpose: the session preflight accepts it, and the doctor
  must not be stricter than the path it diagnoses.

- **The release smokes pin the plugin's own peer line again.** `release.yml`'s
  `DSH_OFFICIAL_HARNESS_VERSION` (the candidate and post-release official-Harness
  smokes) still named `0.2.2-rc.2` while the peer floor had moved to
  `>=0.2.3-alpha.3`, so the 0.32.0 candidate smoke failed at `plugin-add`
  ("incompatible with dsh 0.2.2-rc.2") before anything published — the same
  pin-staleness class the hosted gate hit on 2026-12-01. Both pins now name
  `0.2.3-alpha.3`, and `test/release-scripts.test.mjs` asserts every smoke pin
  equals the manifest's `@deepseek-ai/dsh-fs` floor, so the two cannot drift
  apart silently again.

## [0.31.0] - 2026-11-29

The review-fix wave for the 0.30.0 findings (#122-#132): the write plane
mirrors the command plane's distro fence, both agent entries answer wide byte
window reads identically, the `regular` hint can no longer hang on a
swapped-in FIFO, and the shell-env row's transport is configurable.

### Changed

- **AGENT-PROTOCOL-V7 states the batch-only whole-text read's tradeoff
  (#130).** A whole-text read against a `batch`-only resident (the shell
  agent) deliberately takes two round trips: the single batched frame that
  carried both in v0.29.2 put the window's bytes through base64 twice, and a
  serial dispatch cannot be retracted when the host learns the stat refused —
  the `regular` hint keeps it from hanging, but the read would still run for
  nothing. Documented intent; the serial road was already pinned by test.

### Fixed

- **The file plane mirrors the foreign-distro policy-workspace fence (#122).**
  The command plane has refused a sandbox policy whose workspace names another
  distro since #115, but a confined mutation still built the confined agent
  (or session runtime) for one: `toLinuxPath` strips the UNC's distro name, so
  the foreign tree's Linux spelling was bound read-write inside this distro's
  namespace while the same policy's commands were refused outright.
  `mutationAgent` now refuses such a policy with `FS_OUTSIDE_DISTRO` before
  any bind; the auto path is unchanged, because there the policy root is the
  distro evidence and the mutation runs in the workspace's own distro.
- **Wide range reads answer the same on both agent entries (#123).** The
  native `read` refuses a window over its 16 MiB allocation cap while the
  shell entry streams any window, and `readByteWindow` forwarded the asked
  length raw, so `FileSystem.readByteRange` beyond 16 MiB answered
  `FS_IO_ERROR` on the native entry and returned bytes on the shell one — a
  verdict demotion or backend flip could turn a succeeding read into a
  failure. The host now chunks a wider range at that cap itself (ending at
  the first short chunk), and AGENT-PROTOCOL-V7 documents the bound.
- **The doctor's native-failure note looks up the row's transport (#124).**
  The verdict note was migrated to the per-transport cache keys in #117, but
  the failure-note fallback beside it still read the default `wsl.exe` key
  while failures are recorded under the row's real transport — a custom-
  `wslPath` row silently lost (or misattributed) the reason its reads run on
  the shell entry. The pick now lives in `doctorNativeNote(distro, wslPath)`
  and threads the row's transport through both lookups.
- **The `regular` hint's open cannot hang on a swapped-in FIFO (#125).** Both
  agents judged the type by the path and then opened the path: a target
  replaced between that check and the open — a swap the host's own stat had
  already ruled out — blocked the worker until a writer showed up. The hint
  path now opens non-blocking and judges the opened fd (native: fstat under
  `O_NONBLOCK`; shell: the pre-check plus a `dd iflag=nonblock` copy), so the
  racy open answers EAGAIN as an io failure instead of hanging, with the
  refusal dialect and the low-level streaming read unchanged. Both musl
  binaries were rebuilt with the pinned zigbuild recipe and
  `agent/native/SHASUMS256.txt` regenerated; the full 41-check spike suite
  passes on x86_64 and on aarch64 under qemu. The shell agent's GNU floor
  now names `dd` (LIMITATIONS), and AGENT-PROTOCOL-V7 documents the hint's
  new boundary.
- **The shell-env row's transport is configurable (`wslPath`, #126).** The
  sidebar port scanner addressed the shared resident as `sharedAgent(distro)`
  under the stock `wsl.exe` while the shared agent is keyed per
  `(wslPath, distro)`: a row configured with a custom `wslPath` got a second
  resident per distro (and a second native stage), and on a machine without
  the stock `wsl.exe` every scan failed silently, leaving the panel's port
  list stale forever. The row now carries `wslPath` (default `wsl.exe`, the
  sibling rows' spelling) and threads it through the distro list, the default
  read, the fact probes, the running check and the scan itself — point it at
  the wsl rows' transport and everything shares one resident.
- **A close during a native start is no longer a native verdict (#127).** The
  start settler reported every failure through `onStart({ok:false, native})`,
  and a deliberate `close()` settling an in-flight handshake reported the
  same way — indistinguishable from a real native failure, so the verdict
  went suspect and the next successful shell start demoted a healthy binary
  for five minutes. The close-settled start is now marked, the outcome hook
  stays silent for it (the caller's start still rejects, so nothing hangs),
  and the verdict stays wherever it was. The narrow trigger was a stale idle
  timer firing during a revival handshake on the shared reader.
- **An empty `workspaceRoot` no longer mints a whole-distro grant (#128).**
  `wslWritableRoots` translated the policy's workspace through `toLinuxPath`
  with a `"" → "/"` fallback, so a hand-built
  `{mode:"workspace-write", workspaceRoot:""}` — which no host service can
  mint, but nothing stopped from arriving — produced the distro root as a
  writable slot whose prefix approves every target in the distro, where
  v0.29.2 had failed closed. The workspace slot is now omitted for a blank
  root: the fence grants only the temp areas (and configured extras), and
  the confined process path still fails on its own at bwrap's empty bind.
- **The confined factory's `realShm` reads one way everywhere (#131).** The
  cache key read a non-boolean by truthiness while the `/dev/shm` gate read
  it by nullishness, so `realShm: null` with a real `realTmp` cached an
  "ephemeral" slot over a real-bind profile — and a later genuinely private
  `realShm: false` request received that agent, silently losing the
  isolation it asked for — while `realTmp: 1` bound a real `/tmp` beside a
  private `/dev/shm` against the documented "defaults to realTmp". One
  coerced profile now decides the cache key and the mount table alike:
  a nullish `realShm` follows `realTmp`, anything else is its own truth.
  Unreachable from the typed in-repo callers; reachable from a `.mjs` probe
  calling `lib/` directly.
- **A pre-aborted request no longer boots the resident (#132).** The
  execution handle forwarded an already-aborted caller signal into the
  agent's controller (#108, so the command never ran), but still called
  `agent.exec` unconditionally — whose first step awaits the start, so the
  abort was followed by a cold `wsl.exe`, the whole handshake, and a
  resident left under its idle timer before the refusal. A pre-aborted
  caller now short-circuits to the same settlement a mid-run abort
  produces: the caller's reason propagates, the handle reads killed, and
  the runner is never reached.
- **Session runtimes share one native verdict per (transport, distro)
  (#129).** `spawnSessionAgent` created the verdict fresh per agent
  instance, so sibling runtimes on the same pair never shared demotion
  evidence: a broken native binary cost every new session runtime — and
  every released-then-reacquired one — a failed handshake plus a shell
  fallback, while the shared reader demoted once for five minutes, and the
  docs promised exactly the keying the session runtime lacked. The verdict
  now lives in a process-wide `(wslPath, distro)` map like
  `agent-shared`'s, with a test reset beside it. Strictly better than
  v0.29.2 (which retried native on every start with no fallback) — this
  closes the consistency gap, not a regression.

## [0.30.0] - 2026-11-29

Review fixes across the native entry, the session runtime and the write plane,
plus a checksum gate for the shipped agents (#107-#121). Cross-machine byte
reproducibility of the native agents remains open (#118).

### Fixed

- **Review follow-ups: the `ensureStarted` type, the `realShm` default, and the
  `regular` hint's boundary (#121).** `ensureStarted` narrows through
  `Partial<Pick<WslAgent, "start">>` instead of an `unknown` cast; the
  `realShm` default is parenthesized and the profile comment records that a
  distro without `/dev/shm` fails the resident start (LIMITATIONS now says so,
  with the remedy); and AGENT-PROTOCOL-V7 now states that the hint protects
  only the speculative first window, since continuation and streaming reads
  still open after their own stat.
- **The session runtime applies the shared native-demotion policy (#120).** A
  native start failure used to demote the entry for that runtime's whole life,
  including a distro that was merely still booting; the documented rule (a
  suspicion until the shell entry starts on the same transport and distro, then
  a five-minute demotion) only covered the shared reader. The policy now lives
  in `lib/native-verdict.js`, and both residents use it; the session runtime
  takes an injectable clock so the expiry is tested rather than assumed.
- **`wsl-fs` honors `interopVisibility`, so the command and write planes keep
  one session runtime (#119).** The shell row already let `interopVisibility`
  override `maskWindowsDrive`; the filesystem row read only the boolean. With
  `interopVisibility: masked` on the shell row, the two planes computed
  different runtime keys, created separate scopes and residents, and the write
  profile stopped masking `/mnt`. The filesystem row now has the same key and
  precedence, and the shared-runtime test covers the combination.
- **The committed agents are the pinned recipe's output, and the binary
  attribute no longer hides the spike's sources (#118).** Both targets now link
  through cargo-zigbuild 0.24.1 + Zig 0.17.1 + rustc 1.99.1, so the runner's
  host cc and binutils are no longer part of the shipped bytes; both artifacts
  were rebuilt and pass the 40-check spike suite. The artifacts are recorded in
  `agent/native/SHASUMS256.txt`, which the `native-package` job verifies; that
  job also reports what the pinned build produces, and cross-machine byte
  equality remains open (#118) rather than a red build nobody can act on.
  `.gitattributes` marks only `agent/native/linux-*/dsh-wsl-agent` and the
  ignored spike `target/` as binary, so Rust, JS and README diffs are reviewable
  again. The CI comments now name the real root `rust-toolchain.toml` rather
  than a nonexistent file under `agent/native/spike/`.
- **The native entry and its start verdict are keyed by transport everywhere
  (#117).** `setSessionNativeAgent` now requires the `wslPath` it was prepared
  through, and `scripts/native-wiring-check.mjs` plus the two native probes pass
  it. They used to register under the default `wsl.exe` while acquiring through
  a custom path, so those checks silently exercised the shell agent. The shared
  agent's native verdict is keyed by `(wslPath, distro)` as well, so one
  transport's failed start no longer demotes another transport's entry.
- **A demoted native entry falls back to the shell entry (#111).** A prepared
  entry's script, digest, transport and capability flags now last for that
  start only; a later preparation that declines restores the constructor's
  shell entry instead of spawning native again. The session runtime prepares
  its native entry the same way and declines it after a failed start.
- **The first delete or move starts the mutation agent before its protocol
  check (#112).** `supportsDestructive` reads the HELLO-negotiated version, so
  a cold confined resident was refused as if it were a v6 peer. Both
  destructive paths now start the agent first.
- **Pipelined reads are limited to concurrent residents and carry a regular
  hint (#113).** A serial resident now takes the stat-then-read road, because
  its host queue dispatches the next frame before a refused stat can abort the
  read. The speculative first window names `regular`, and both agents refuse a
  FIFO or device node before opening it.
- **The session-runtime identity includes `wslPath`, and the native entry is
  keyed by transport (#114).** Two providers configured with different
  `wsl.exe` values no longer share one runtime spawned through the first.
- **The shell executor refuses a policy workspace in another distro (#115).**
  Auto mode follows the policy workspace's distro; pinned mode refuses before
  the foreign path can be bound as this distro's own tree.
- **The write resident binds the real `/dev/shm` it grants (#116).** A file
  tool write to the temp area is now visible to the plain stat/read agents,
  matching `/tmp`; per-command profiles keep private tmpfses. Stale routing
  comments about patch/delete/move were also corrected.
- **A failed resident preparation is retried instead of cached for the
  process (#107).** A rejected `prepare()` (the confined spawn checklist on a
  cold distro, a symlinked workspace root, or a missing coreutils helper) left
  its rejected promise in `startPromise`, so every later start returned the
  same failure and confined writes stayed down until the app restarted. A
  failed start now clears the promise and returns to `idle`; `close()` also
  invalidates a preparation still in flight so it cannot spawn into a closed
  agent.
- **An already-aborted caller signal no longer runs the command (#108).** The
  agent-backed execution handle recorded the cancellation but never forwarded
  it into the controller the agent reads, so the command ran and was only
  reported as killed afterwards. The handle now aborts its controller before
  dispatch, matching `search-exec` and `git-exec`.
- **A refused read stat aborts the pipelined read frame (#109).** The stat and
  the first read window are sent together; when the stat refused (a directory,
  a FIFO, a missing file), the read stayed queued and a serial shell resident
  dispatched it anyway. A FIFO then held that resident until its 30 s FS budget
  expired. The read now carries its own controller, aborted by the stat's
  refusal.
- **The WSL write fence and the native read cap cover their edges (#110).**
  `wslWritableRoots` now expresses the policy's workspace and the resolved
  extra roots in the distro coordinate even when the workspace is a host path,
  so the host fence is never narrower than the confined resident's mount table.
  The native agent refuses a read window above 16 MiB instead of allocating it.
  Both musl binaries are rebuilt with the pinned 1.99.1 toolchain.
