# WSL refactor based on the official environment provider, and upstream adoption

[中文](ENVIRONMENT-WSL-REFACTOR.zh.md)

Status: **landed; kept as the design and decision record** (originally a
2026-11-30 design proposal; the refactor shipped with the DSH 0.3.0 execution-host
migration — the `environment-wsl` provider is described in
[ARCHITECTURE](ARCHITECTURE.md), upstream adoption in
[UPSTREAM-SEAMS](UPSTREAM-SEAMS.md)).
Successor to the [Remote SSH design](REMOTE-SSH-DESIGN.md) §10 decision (SSH
not planned): this file turns to **refactoring the plugin around the
official `ctx.environments` provider model, avoiding conflict with upstream,
and actively pushing WSL adoption upstream**. The Chinese page is the
authority; this is not a release promise. The contract basis is checked
against upstream master sources (§2); decision points are in §8.

**2026-12-13 update (managed Node)**: `environment-wsl` now installs the
execution-host release's pinned Node 24.22.3 into the distro cache on demand,
with a SHA-256 check and a host-download fallback; `bootstrapNode: false`
restores the manual prerequisite. The Layer B Node cost is no longer a manual
install step, while Layer A remains zero-Node.

**2026-12-27 update (managed ripgrep)**: `environment-wsl` probes `rg` for the
daemon and requires `rg --version` >= 14.0.0; when it is missing or older, it
installs the upstream `BOOTSTRAP_RELEASES`-pinned `@vscode/ripgrep` 1.18.0 into
`~/.cache/dsh-wsl/environment/ripgrep/`, verifying the tarball's SHA-512 SRI on
the host (64 MiB cap) and the `package/bin/rg` SHA-256 plus `--version` in the
distro before atomically publishing it. `bootstrapRipgrep: false` disables the
install and `ripgrepSource` selects a mirror; an invalid explicit absolute
`ripgrepPath` fails directly, while a failed automatic bootstrap degrades
gracefully. Layer A `glob`/`grep` still use the distro `rg` directly. The
doctor's `tools.rg` also probes the version and explains this bootstrap.

**2026-12-12 update (rename)**: DSH `0.3.0-alpha.1` renamed
`@deepseek-ai/dsh-environment` to `@deepseek-ai/dsh-exec-host`, the Cordis
service `ctx.environments` to `ctx.execHosts`, and the daemon banner to
`dsh-exec-host-daemon`. The analysis below keeps its 2026-11-30 wording
(package and service names as they were then); the plugin's
`environment-wsl` and `environment-wsl-config` providers are migrated to the
new package.

## 0. Summary

1. **The official environment provider contract is open and simple**:
   `EnvironmentTransport` has a single `open(ctx) → EnvironmentChannel`
   (a byte channel); the provider owns process startup/shutdown, the
   registry owns the protocol. `environment-local` is the minimal "managed
   Node process" implementation — **environment-wsl is isomorphic to it**,
   only entering the distro through `wsl.exe`.
2. **Two-layer separation avoids conflict**: keep the existing
   provider-level WSL world (Layer A, `ctx.shell`/`ctx.fs`/`ctx.subprocess`
   takeovers + agent v7 + bwrap), and add an **environment-wsl provider
   (Layer B)** registering WSL distros as `ctx.environments` handles.
   `ctx.environments` is an **additive service, not a row takeover**, so it
   has no row conflict with Layer A; if official tools migrate to
   environments runners, Layer B catches them and Layer A serves the
   remaining consumers — the plugin survives the migration.
3. **This plugin's incremental value = the two things upstream explicitly
   lacks**: a confined transport (bwrap around the daemon) and process
   supervision (systemd scope + lease + die-with-parent). The official
   local/ssh providers **neither sandbox nor supervise remotely**;
   environment-wsl supplies both.
4. **Upstream adoption goes through the environment-wsl beachhead, a lower
   barrier than the packages/wsl provider family**: an environment provider
   **needs no workspace-identity seam** (handles are opaque), so it is not
   blocked by #10296; its shape matches environment-ssh/local exactly and is
   additive without conflict. Push environment-wsl adoption first, then the
   provider family (packages/wsl) in parallel.
5. **The cost**: environment-wsl needs Node `^24.22.3 || >=26.13.1` inside
   the distro (the official daemon prerequisite) — unlike this plugin's
   zero-Node agent. Layer A stays zero-Node; Layer B accepts the Node
   prerequisite, covered by doctor/bootstrap.

## 1. Goals and non-goals

### Goals

- Refactor the plugin into a shape **isomorphic to the official environment
  family**: shared core + environment-wsl provider + (optional)
  environment-wsl-config discovery + the provider-level WSL world + a thin
  integration.
- Make environment-wsl the **candidate implementation of official
  `packages/experimental/environment-wsl`**, with confined transport +
  supervision + distro discovery + onboarding as the upstream incremental
  value.
- Avoid conflict: do not build a parallel function-shipping protocol
  (consume the official `daemon.js`); do not take over rows
  `ctx.environments` would own; the two layers mount independently.
- Keep Layer A (today's live path) usable, maintainable and promotable
  throughout.

### Non-goals

- No SSH ([SSH design §10](REMOTE-SSH-DESIGN.md) decided not planned).
- Do not fork the official daemon protocol; do not build a node:v8 peer.
- Do not require #10296 to land first (Layer B does not depend on it).
- Do not replace Layer A's agent v7 (shell commands + FS frames) — the two
  layers' execution units differ and are not interchangeable (§3.3).

## 2. The official contract (checked against master, 2026-11-30)

### 2.1 Registry and transport

Sources: [environment/src/types.ts](https://github.com/deepseek-ai/deepseek-harness/blob/master/packages/experimental/environment/src/types.ts),
[environment README](https://github.com/deepseek-ai/deepseek-harness/blob/master/packages/experimental/environment/README.md),
[subsystem design](https://github.com/deepseek-ai/deepseek-harness/blob/master/docs/subsystems/environment.md).

- `ctx.environments.register(info, transport)`: `info = {handle, displayName}`;
  returns a disposer. The payload-free `environments/change` event makes
  consumers re-read `list()`.
- `EnvironmentTransport.open(context) → EnvironmentChannel`:
  - `context = {signal, killGraceMs, confirm?}`;
  - `channel = {input: Readable (daemon→host bytes), output: Writable
    (host→daemon), security: {kind: 'authenticated-transport'},
    ended: Promise<Error>, close()}`.
  - **The provider owns process startup/shutdown/persistence; the registry
    owns the protocol and one cached connection per registration.**
- `define(fn, {result, handlers}) → runner(handle, args, {signal})`: function
  source ships to the daemon, evaluated in a node:vm worker, origin RPC
  callbacks reach the host; the handle is selected per run (the 11-26 note).
- Daemon: a single-file dependency-free bundle via the
  `@deepseek-ai/dsh-environment/daemon.js` export; `node daemon.js serve
  --stdio`; remote Node `^24.22.3 || >=26.13.1`; node:v8 structured-clone
  frames.

### 2.2 environment-local (the direct template for environment-wsl)

Source: [environment-local/src/index.ts](https://github.com/deepseek-ai/deepseek-harness/blob/master/packages/experimental/environment-local/src/index.ts).

```ts
inject = ['environments', 'subprocess']
daemon = import.meta.resolve('@deepseek-ai/dsh-environment/daemon.js')
transport.open = async (ctx) => {
  const exe = await ctx.subprocess.resolveExecutable(node)
  const child = ctx.subprocess.spawn({
    argv: [exe, daemon, 'serve', '--stdio'], cwd, graceMs,
    env: { ELECTRON_RUN_AS_NODE: '1' }, stdio: pipes })
  return { input: child.stdout, output: child.stdin,
    security: { kind: 'authenticated-transport' },
    ended: child.done.then(...), close: () => child.terminate() }
}
ctx.effect(() => ctx.environments.register({handle, displayName}, transport))
```

**environment-wsl only needs to replace that spawn with one entering the
distro through `wsl.exe` and wrapping the daemon in bwrap + scope** — every
other part of the contract is identical.

### 2.3 The official family shape (conventions to align with for adoption)

`registry (dsh-environment) + environment-ssh (one host) +
environment-ssh-config (OpenSSH alias discovery) + environment-local
(local)`. The WSL counterpart: `environment-wsl (one distro) +
environment-wsl-config (distro discovery, wsl.exe -l -q)`. The discovery
provider connects lazily, follows list changes, and evaluates no `Match exec`
(the same discipline as ssh-config).

### 2.4 Release state (checked 2026-11-30, correcting the "unreleased" framing)

[Official release v0.2.3-alpha.3](https://github.com/deepseek-ai/deepseek-harness/releases/tag/dsh-v0.2.3-alpha.3)
**is published** (this machine is still on 0.2.2-rc.5, not upgraded).
Findings:

- The release notes explicitly list "added **experimental execution-environment
  APIs**: plugins select a local or SSH environment per function call and
  callback; execution uses the environment's own permissions"; and "fs API
  adds `writeBytes`, supporting byte writes in local, sandbox and **SSH
  environments**"; and "tool executors become **composable Native/PTC
  registries**"
  ([the 11-19 note](https://github.com/deepseek-ai/deepseek-harness/blob/master/.agents/notes/archived/architecture/2026-11-19-composable-tool-registries.md)).
- **But the default desktop composition does not mount the registry**: the
  "environment" hits in that tag's web-app / base `cordis.patch.yml` are all
  Python/process env and the prompt Environment section, **not
  `ctx.environments` rows**.
- That tag's [environment README](https://github.com/deepseek-ai/deepseek-harness/blob/dsh-v0.2.3-alpha.3/packages/experimental/environment/README.md)
  still states: "experimental and requires explicit composition; existing
  tools keep their current execution providers" and "**No shipped tool or
  profile consumes this capability**".

**Implication**: the execution-environment API ships with the release
(experimental, explicit composition); an upgraded user can compose it, but
bash/file tools still ride providers by default. `writeBytes` supporting SSH
environments + composable tool registries are **the groundwork for tool
migration toward environments**. Layer B's value stays latent until tools
consume it, but the beachhead timing has arrived (the API is released and
the migration mechanism is in place).

## 3. Refactor architecture

### 3.1 Two-layer separation

| Layer | Service surface | Execution unit | Sandbox | Upstream counterpart | State |
|---|---|---|---|---|---|
| **Layer A: provider-level WSL world** | `ctx.shell`/`ctx.fs`/`ctx.subprocess` takeovers | agent v7 (shell commands + FS frames) | bwrap fail-closed | `packages/wsl` provider family (ssh isomorph) | today's live path, kept |
| **Layer B: environment-wsl provider** | `ctx.environments` registration (additive) | official daemon.js (node:vm function shipping) | **bwrap around the daemon + scope** (upstream's gap) | `packages/experimental/environment-wsl` | new, the adoption beachhead |

**No row conflict**: `ctx.environments` is an additive service; Layer B
disables/inserts no shipped row; Layer A's root-plane takeovers are
unchanged. When official tools migrate to environments runners, Layer B
catches the function I/O and Layer A serves the consumers still on
providers.

### 3.2 environment-wsl transport design

Reuse the [src/wsl.ts](../src/wsl.ts) primitives, the
[src/bwrap.ts](../src/bwrap.ts) builder,
[src/session-scope.ts](../src/session-scope.ts), and the `nativeCacheScript`
deployment pattern from [src/native-agent.ts](../src/native-agent.ts):

1. **Daemon deployment**: stream the official `daemon.js` bundle over stdin
   into the distro's `~/.cache/dsh-wsl/environment/<sha>/daemon.js`
   (content-addressed + digest-verified, reusing the nativeCacheScript
   shape); verify both the first-line metadata and the full sha256 (aligned
   with environment-ssh's bootstrap discipline).
2. **Node resolution**: the distro's `node` must satisfy
   `^24.22.3 || >=26.13.1`; missing/too-old → a named error + bootstrap
   remedy (a doctor check).
3. **Confined spawn**:
   ```text
   wsl.exe -d <distro> --cd <linux cwd> --exec \
     systemd-run --user --scope [scope opts] \
     bwrap <workspace-write profile> --die-with-parent -- \
     node <cached daemon.js> serve --stdio
   ```
   - The bwrap profile binds the session workspace + writableRoots (the same
     policy source as Layer A); when `writableRootsByDistro` names this distro
     it binds exactly that list (an empty list grants nothing extra), and the
     shared `writableRoots` applies otherwise. All of the daemon's fs/exec is
     confined at process level by the mount namespace.
   - scope + die-with-parent + lease → stronger supervision than upstream
     (which has no remote supervisor).
   - `sessionSandbox: auto` falls back to the per-command profile (without
     systemd), the same semantics as Layer A.
4. **Channel**: `input = wsl.exe stdout`, `output = wsl.exe stdin`,
   `security = {kind: 'authenticated-transport'}` (the local WSL boundary;
   the provider owns the process, the same trust stance as
   environment-local), `ended` synthesized from process exit + stderr,
   `close()` terminates the scope/process.
5. **Registration**: `ctx.environments.register({handle: 'wsl-<distro>',
   displayName: '<distro>'}, transport)` via `ctx.effect`.

**Honest stance**: node:vm is not a security boundary, but bwrap confines
the daemon **at process level**, so every run is confined;
`enforcement: partial` is unchanged (same-user /proc/IPC remain). Never
claim full.

### 3.3 The execution units are not interchangeable (why both layers stay)

The official daemon protocol (node:v8 function shipping) ≠ agent v7 (shell
commands + FS frames). **environment-wsl does not give a session-wide
bash/file world** — it gives tool-I/O function execution; Layer A gives the
session world. The two layers serve different consumers and coexist
long-term; this is exactly the conflict-avoiding structure: upstream does
the function-I/O layer, we do the session world + confinement of upstream's
functions.

### 3.4 Shared core and code layering (R0)

Reorganize `src/` into (import-boundary gate: core must not import peers or
backends):

```text
core/        wsl.ts primitives, paths, distro discovery, bwrap builder,
             probe-cache, the nativeCacheScript deployment pattern (peer-free)
confinement/ sandbox-core, session-scope, socket-isolation, writable-roots
provider/    Layer A: wsl-shell, wsl-filesystem, fs-routing, subprocess,
             agent v7 (agent.ts/agent-protocol/agent-shared/native-agent)
environment/ Layer B: environment-wsl transport, environment-wsl-config
integration/ cordis.patch.yml, preset, panel, doctor, preflight, client
```

This is [SSH design §4.2 option D](REMOTE-SSH-DESIGN.md)'s D0 layering,
**re-motivated by upstream alignment** (no longer tied to SSH). The
monorepo split (D1) is R3.

## 4. Upstream adoption path

### 4.1 Why environment-wsl is the lower-barrier beachhead

| Dimension | environment-wsl (Layer B) | packages/wsl provider family (Layer A) |
|---|---|---|
| Workspace-identity seam | **not needed** (opaque handles) | needs #10296 (still blocked) |
| Relation to official rows | additive service, no takeover conflict | takes over root-plane rows, needs the service-swap seam |
| Shape precedent | environment-ssh/local exist, isomorphic | ssh provider family isomorph, but no Windows-host precedent |
| Incremental value | confined transport + supervision (upstream's explicit gap) | a full session world + sandbox |
| Adoption resistance | low | high |

**Strategy**: push environment-wsl adoption first (the beachhead),
establishing contributor trust and code ownership; then push the
packages/wsl provider family and #10296 in parallel.

### 4.2 Concrete actions

1. **Proposal**: file an upstream discussion "environment-wsl: confined WSL
   execution environments", with the environment-local-isomorphic
   implementation + the bwrap/scope increment + probe evidence; reference
   this repo's promotion-pack and agent/sandbox assets.
2. **PR-ready packaging**: `packages/experimental/environment-wsl` +
   `environment-wsl-config` + shared core, each with manifest/exports/tests;
   composition tests use a fake `wsl.exe` + the real daemon stdio (aligned
   with upstream's fake-openssh pattern).
3. **Consume the official daemon**: via the
   `@deepseek-ai/dsh-environment/daemon.js` export, no fork; peer
   declarations match the host; version incompatibility fails closed
   (aligned with the `ENVIRONMENT_SSH_DAEMON_INCOMPATIBLE` shape).
4. **In parallel**: packages/wsl provider-family promotion (the
   promotion-pack already plans it); continued #10296 engagement (Layer A's
   POSIX identity).
5. **Naming alignment**: experimental/environment-wsl conventions; this
   plugin's npm name `dsh-plugin-wsl-env` stays (WSL focus confirmed), the
   integration package carrying both layers.

### 4.3 If upstream builds environment-wsl itself

No sign today (no environment-wsl package). If upstream starts: this
plugin's confinement/scope/discovery/onboarding assets remain mergeable (the
incremental value does not disappear); Layer A stays. The beachhead strategy
is itself "become the official implementation or merge into it", not
parallel competition.

## 5. Phases and acceptance

| Phase | Content | Acceptance gate |
|---|---|---|
| **R0 layering** | the §3.4 core/confinement/provider/environment/integration reorganization + import-boundary gate; Layer A behavior unchanged | `pnpm test` green; no Layer A probe regression; the boundary gate active |
| **R1 spike** | environment-wsl transport: deploy the official daemon + confined spawn + registration; run one function against the real registry protocol | go/no-go: one `define` function executes in the distro via wsl.exe+bwrap and returns; the Node prerequisite doctor check; a bwrap confinement probe (the daemon writing outside the workspace is refused) |
| **R2 hardening** | confinement/supervision hardening (scope cleanup, lease, auto fallback); environment-wsl-config discovery; doctor/onboarding; the defensive environment-mount watch | per-distro verdict closed loop; disconnect/cancellation semantics probes; discovery follows list changes |
| **R3 adoption** | monorepo split (D1); upstream proposal + PR-ready packages; packages/wsl family promotion in parallel | proposal filed; PR-ready packages pass composition tests; Layer A promotion materials in place |

R1 is the veto point: if the official daemon cannot serve inside bwrap
(e.g. worker threads conflicting with the mount namespace), record it and
stop Layer B; Layer A is unaffected. R2/R3 investment intensity follows
official momentum (environments entering the desktop bundle + tool
consumers).

## 6. Risks and open questions

| Item | Nature | Handling |
|---|---|---|
| Distro Node prerequisite | the official daemon needs Node 24/26, heavier than the zero-Node agent | doctor/bootstrap coverage; Layer A stays zero-Node; document the tradeoff |
| node:v8 format coupling | Node 24/26 share the format; a future release may break | consume the official bundle + version fail-closed; do not maintain a peer ourselves |
| bwrap vs daemon worker compatibility | unverified | R1 probe first (worker threads/exec inside the mount namespace) |
| Registry released but not mounted by default, no consumers | the API ships with 0.2.3-alpha.3 (experimental); the default composition does not mount it and the tag README says no shipped tool consumes it (§2.4) | Layer B's value is latent until tool consumption; writeBytes SSH + composable tool registries are the migration groundwork; a low-cost R1 spike, R2/R3 follow official momentum |
| Upstream builds environment-wsl itself | no sign today | beachhead = become or merge; assets transferable (§4.3) |
| Layer A/B sandbox policy consistency | both layers share the writableRoots source | core unifies policy resolution; avoid two drifting fences |
| The daemon's function-level bypass of ctx.sandbox | node:vm is not a boundary | bwrap process-level confinement; honest partial; the doctor watch prevents an unconfined mount |

## 7. Relation to existing decisions

- [SSH design §10](REMOTE-SSH-DESIGN.md): SSH not planned — this file does
  no SSH.
- [SSH design §4 option D](REMOTE-SSH-DESIGN.md): the pack/monorepo layering
  is **re-motivated here by upstream alignment**; the naming conclusion is
  unchanged (keep `dsh-plugin-wsl-env`).
- [SSH design §8.3 confined transport](REMOTE-SSH-DESIGN.md): from a "distant
  SSH option" to **the core of the WSL adoption beachhead**
  (environment-wsl).
- The defensive environment-mount watch (SSH design §8.3 item 4) folds into
  R2.

## 8. Pending maintainer decisions

1. **Two-layer separation**: confirm the refactor direction of keeping
   Layer A + adding Layer B (environment-wsl)?
2. **Beachhead order**: push environment-wsl adoption first (low barrier),
   then the packages/wsl family in parallel? Or push the provider family
   directly?
3. **Node prerequisite tradeoff**: accept Layer B's distro Node prerequisite
   (Layer A stays zero-Node)?
4. **R1 start**: do the environment-wsl spike now (a low-cost go/no-go)?
5. **Monorepo timing**: split at R3, or right after R0?
6. **Proposal attribution/channel**: file the discussion + PR under this
   repo's maintainer name?

## References

- Official contract: [environment types.ts](https://github.com/deepseek-ai/deepseek-harness/blob/master/packages/experimental/environment/src/types.ts),
  [environment README](https://github.com/deepseek-ai/deepseek-harness/blob/master/packages/experimental/environment/README.md),
  [environment-local src](https://github.com/deepseek-ai/deepseek-harness/blob/master/packages/experimental/environment-local/src/index.ts),
  [environment-ssh README](https://github.com/deepseek-ai/deepseek-harness/blob/master/packages/experimental/environment-ssh/README.md),
  [subsystem design](https://github.com/deepseek-ai/deepseek-harness/blob/master/docs/subsystems/environment.md)
- [Remote SSH design and decisions](REMOTE-SSH-DESIGN.md) (§10 SSH not
  planned, §4 option D, §8 environment assessment)
- [Promotion pack](upstream/promotion-pack.md) (the packages/wsl layout),
  [promotion map](upstream/promotion-map.md) (the ssh-family isomorphism)
- [Architecture](ARCHITECTURE.md), [ADR 0001 session sandbox](adr/0001-session-scoped-sandbox.md),
  [ADR 0002 native agent](adr/0002-native-agent.md)
