# Next-step plan and proposal (2026-11-30)

[中文](NEXT-STEPS-PLAN.zh.md)

Status: **execution-plan proposal, partially executed** (P0 done, P1.1
spike go, P1.2 proposal filed; see the §3 table — the PR skeleton waits for
the discussion response and P2 is condition-triggered). Synthesizes the
[Remote SSH design and decisions](REMOTE-SSH-DESIGN.md) (SSH not planned)
and the [environment-wsl refactor design](ENVIRONMENT-WSL-REFACTOR.md)
(two-layer separation + upstream-adoption beachhead) into a sequenced,
acceptance-gated next step. The Chinese page is the authority; this is not
a release promise. The factual basis is in the checked sections of the
referenced docs (SSH §7/§8, refactor §2).

## 0. Background and decided points

- **SSH: not planned** (upstream is doing it, [SSH §10](REMOTE-SSH-DESIGN.md)).
- **Direction: refactor around the official `ctx.environments` provider
  model**, two-layer separation to avoid conflict, actively pushing WSL
  adoption upstream ([refactor design](ENVIRONMENT-WSL-REFACTOR.md)).
- **Official state (checked)**: the `ctx.environments` contract is open (a
  transport only does `open→channel`); environment-local is the direct
  template for environment-wsl; **the v0.2.3-alpha.3 desktop release is
  published** (this machine is on rc.5, not upgraded); the
  execution-environment API ships with the release as experimental,
  requiring explicit composition — **the default desktop composition does
  not mount it and no shipped tool consumes it**; `writeBytes` supporting
  SSH environments + composable Native/PTC tool registries are the migration
  groundwork ([refactor §2.4](ENVIRONMENT-WSL-REFACTOR.md)).
- **Official gaps**: no environment-wsl, no packages/wsl; the ssh provider
  family is POSIX-only (No Windows endpoint); #10296 unanswered.
- **Naming**: keep `dsh-plugin-wsl-env` (matches its substance after the SSH
  cancellation).

## 1. Strategy

1. **Two-layer separation**: Layer A (the provider-level WSL world,
   `ctx.shell/fs/subprocess` takeovers + agent v7 + bwrap) is kept and
   promoted; Layer B (environment-wsl, additive `ctx.environments`
   registration + the official daemon + a confined transport) is added. The
   additive service has no row conflict; when official tools migrate, Layer
   B catches them and Layer A serves the rest.
2. **Beachhead first**: push environment-wsl adoption first (no workspace
   seam needed, not blocked by #10296, isomorphic to environment-ssh/local),
   then the packages/wsl provider family in parallel.
3. **Incremental value**: the **confined transport (bwrap around the daemon)
   + process supervision (scope/lease/die-with-parent)** that upstream
   explicitly lacks — the adoption selling point, not parallel competition.
4. **Ride the momentum, don't fight it**: consume the official `daemon.js`,
   no protocol fork; R2/R3 investment follows official tool-consumption
   momentum; if upstream builds environment-wsl itself, merge the assets.
5. **Compatibility first**: the released line moved to 0.2.3-alpha.3, so
   **peer-compatibility verification precedes all new work** (P0.1).

## 2. Recommended decisions (on refactor §8) and confirmations

| # | Topic | Recommendation | Needs your confirmation |
|---|---|---|---|
| 1 | Two-layer separation | **Confirm**: keep Layer A + add Layer B | direction |
| 2 | Beachhead order | **environment-wsl first**, packages/wsl family in parallel | order |
| 3 | Node prerequisite tradeoff | **Accept** Layer B needs distro Node 24/26; Layer A stays zero-Node | tradeoff |
| 4 | R1 start | **Do the low-cost spike right after P0.1** compatibility verification | authorization |
| 5 | Monorepo timing | **Split at R3**; R0 internal layering first (avoid premature churn) | timing |
| 6 | Proposal attribution/channel | File the discussion + PR under this repo's maintainer name | **attribution/channel is yours** |

Also yours to decide: **whether to upgrade this machine to 0.2.3-alpha.3**
to empirically verify P0.1/P1.1 (recommended; the upgrade is your call — the
running app is not changed without authorization).

## 3. Workstreams and phases

Size: S (small) / M (medium) / L (large). Every promise ties to a test or a
probe (repo discipline).

### P0 — Foundation and compatibility (first, blocks the rest)

| ID | Content | Acceptance gate | Depends | Size |
|---|---|---|---|---|
| **P0.1** | **Peer-line verification and adaptation assessment**: run peer-canary against 0.2.3-alpha.3; check workspace-root (`working_directory` removal, `registerWritableRoot`), composable tool registries, `writeBytes`, the `apply_patch` switch for impact on this plugin (cwd-prompt-tool, writableRoots, fs surface); produce a PEER-PARITY delta and a peer-bump decision (do not rush to raise the floor on an alpha line; verify first) | canary green or delta documented; the plugin boots on the 0.2.3 composition (probe); an adaptation item list | none | M |
| **P0.2** | **Defensive environment-mount watch**: doctor detects dsh-environment mounted without a confined transport → warn (non-blocking), protecting the WSL sandbox posture | doctor check + fake-composition unit test; DIAGNOSTICS bilingual update | none | S |
| **P0.3** | **R0 layering gate (gate-first, done 2026-12-01)**: `test/style.mjs` asserts runtime peer imports stay in the provider/integration layers (core/confinement stay peer-free; `import type` is allowed); the physical directory split waits for the R3 monorepo | the gate is active; `pnpm test` green; ARCHITECTURE records the layers | P0.1 | S |

### P1 — Beachhead spike and proposal

| ID | Content | Acceptance gate | Depends | Size |
|---|---|---|---|---|
| **P1.1** | **R1 environment-wsl spike (done 2026-12-01, go)**: the test harness boots the official registry, and the staged `daemon.js` runs `env.exec`/`env.fs` over stdio; wrapped in bwrap, a write outside the workspace is refused with EROFS | **go**: the function returns; the EROFS confinement probe passes; distro Node v24.22.3 meets the daemon floor | P0.3 | M |
| **P1.2** | **Upstream proposal (filed [#14626](https://github.com/deepseek-ai/deepseek-harness/discussions/14626)) + PR-ready skeleton (deferred)**: a discussion "environment-wsl: confined WSL execution environments" (with the environment-local-isomorphic implementation + the bwrap/scope increment + probe evidence); `environment-wsl` + `environment-wsl-config` + core package skeletons, composition tests using a fake wsl.exe + the real daemon stdio; **the PR skeleton waits for the discussion response per the maintainer** | proposal filed; skeletons start after the response; references promotion-pack assets | P1.1 green | M |

> The P1.1 spike verifies the protocol and confinement with an **in-distro direct
> spawn + `/tmp` staging**; the production transport's `wsl.exe` launch,
> `~/.cache` staging and the systemd scope/lease wait for P1.2/P2. Spike script:
> `test/probe/environment-wsl-spike.mjs` (`--confined` runs the bwrap probe).

### P2 — Hardening and adoption (conditional: official tool-consumption / desktop-mount momentum)

| ID | Content | Acceptance gate | Depends | Size |
|---|---|---|---|---|
| **P2.1** | **R2 hardening**: confinement/supervision (scope cleanup, lease, `sessionSandbox: auto` fallback); environment-wsl-config distro discovery (lazy connection, follows list changes); doctor/onboarding closed loop; disconnect/cancellation semantics probes | per-distro verdict closed loop; the "state unknown, no replay" disconnect probe; discovery follows changes; the coverage gate | P1.2 | L |
| **P2.2** | **R3 monorepo + adoption**: packages/* split (D1, single-artifact bundling); upstream PR; packages/wsl provider-family promotion in parallel; #10296 engagement | PR-ready packages pass composition tests; proposal/PR filed; Layer A promotion materials in place; the release gate | P2.1 | L |

### Parallel maintenance (throughout)

- **Layer A maintenance**: keep the probe/VM baseline green; land the P0.1
  adaptation items; workspace-root contract adaptation (cwd-prompt-tool,
  registerWritableRoot).
- **Promotion materials**: refresh the promotion-pack on the dual track
  (packages/wsl and environment-wsl).
- **Watch triggers** ([SSH §9.4](REMOTE-SSH-DESIGN.md)): official desktop
  mounting of the registry / tool consumption → increase P2 investment;
  upstream builds environment-wsl itself → pivot to merging.

## 4. Key risks and veto points

| Risk | Handling / veto point |
|---|---|
| P0.1 finds breaking peer changes | adapt before building new layers; adaptation items committed separately, not mixed into the refactor |
| **R1: the daemon cannot serve inside bwrap** (worker threads vs mount namespace) | **veto point**: record it and stop Layer B; Layer A unaffected |
| Distro Node prerequisite heavier than the zero-Node agent | doctor/bootstrap coverage; Layer A stays zero-Node; document the tradeoff |
| node:v8 format version coupling | consume the official bundle + version fail-closed; do not maintain a peer ourselves |
| Registry has no consumers, Layer B value latent | a low-cost P1 spike; P2 follows momentum, no early heavy investment |
| Upstream builds environment-wsl itself | beachhead = become or merge; confinement/scope/discovery assets transferable |
| Two-layer sandbox policy drift | core unifies writableRoots resolution; a single fence source |

## 5. Verification and gate discipline

- Each phase: `pnpm test` (style/links/requirements/doc-consistency/syntax/
  build-freshness/types/unit) + `test:coverage` (85/84/70); new behavior ties
  to a unit test or a real-machine probe.
- `lib/` artifacts are generated by `pnpm run build`, byte-guarded by
  `lint:build`; after source changes run `sync:windows` and restart DSH
  before verifying.
- Bilingual docs Chinese-first; new promises enter the REQUIREMENTS register.
- Raise peer floors only in commits matching a Harness release, re-running
  parity and the full check.
- Real-machine evidence: the closed probe suite counts only on all-PASS
  (a VM run counts as a run).

## 6. Immediate action list (this week, after confirmation)

1. You confirm the §2 recommendations + attribution/channel + whether to
   upgrade this machine.
2. **P0.1**: run peer-canary against 0.2.3-alpha.3, produce the delta and
   adaptation list. (Scratch check done; findings in
   [PEER-ALPHA-0.2.3](PEER-ALPHA-0.2.3.md): a full framework move +
   cordis-plugin-include 1.2 API adaptation; src builds clean.)
3. **P0.2**: the doctor environment-mount watch (S, parallelizable).
4. **P0.3 (done)**: the R0 layering gate (the style gate's assertion); the physical split waits for R3.
5. **P1.1**: the environment-wsl spike (go/no-go) — the plan's key
   verification.
6. Decide P1.2 (proposal) and P2 investment intensity from the P1.1 result.

## References

- [Remote SSH design and decisions](REMOTE-SSH-DESIGN.md) (§10 SSH not
  planned, §7/§8 upstream checks, §9 risk contingency)
- [environment-wsl refactor design](ENVIRONMENT-WSL-REFACTOR.md) (§2 the
  official contract, §3 two-layer architecture, §4 adoption path, §8
  decision points)
- [Promotion pack](upstream/promotion-pack.md), [promotion map](upstream/promotion-map.md)
- [Architecture](ARCHITECTURE.md), [Migration policy](MIGRATION.md),
  [Diagnostics](DIAGNOSTICS.md), [Requirements register](REQUIREMENTS.zh.md)
