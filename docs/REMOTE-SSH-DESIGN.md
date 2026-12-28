# Remote SSH design and plugin rename evaluation

[中文](REMOTE-SSH-DESIGN.zh.md)

Status: **partially decided (2026-11-30)**. Maintainer decision: **do not
build SSH ourselves** — official environments-ssh is published and
fast-iterating (evidence in §7 / §8.5), so duplicate investment is
unnecessary. The SSH design in §3–§8 becomes an **archived contingency (not
planned)**, kept as the decision record; WSL depth, option D layering and
the rename evaluation stay open. This file is not a release promise; the
Chinese page is the authority. The decision record is §10; items marked as
assumptions must be re-verified per §5 before implementation.

**2026-12-12 update (rename)**: DSH `0.3.0-alpha.1` renamed
`@deepseek-ai/dsh-environment` to `@deepseek-ai/dsh-exec-host` and the Cordis
service `ctx.environments` to `ctx.execHosts`; names below stay as they were
written in this 2026-11-30 record.

## 0. Summary (with the 2026-11-30 decision)

> **Decision: do not build SSH ourselves (§10).** Official SSH environment
> is active (§8.5); the SSH design (§3) and decision points (§6 former
> 1/2/4/5/7/9) are voided and archived. Still open: WSL depth, option D
> layering (optional), rename (§4, motivation weakened by the SSH
> cancellation). Only defensive watching is retained (§8.3 item 4 / §9.4)
> so official SSH cannot bypass the WSL sandbox fence.

1. **Remote SSH is feasible, with high reuse.** The resident agent protocol
   v7, the bwrap profile builder, the fs substrate, the spawn rewrites and the
   lifecycle management are all transport-agnostic; `WslAgent`'s transport is
   already injectable (`spawnTransport`/`signalTransport` in
   [src/agent.ts](../src/agent.ts)). New work concentrates in four places: the
   SSH transport, remote deployment, workspace coordinates, and configuration
   / preset assembly.
2. **The biggest obstacle is workspace identity, not execution.** The Windows
   host's `fullyQualifiedWorkspacePath`/`realpathNormalize` require a
   host-resolvable path; the upstream
   [remote-workspaces proposal](upstream/proposal-remote-workspaces.md)
   (#10296) is the target shape but **has not landed** (checked 2026-11-30:
   no maintainer response; see §7). The seam-independent fallback is a
   **local stub directory handle plus coordinate rewriting** (§3.3 option B),
   at the cost of inheriting today's WSL "four dialects" problem; community
   plugins already validate that shape with anchor directories (§7).
3. **Renaming is technically possible but a breaking migration.** The npm
   package name is the identity for installation, the delegated update check
   and profile references; npm has no rename-with-history, and the host plugin
   manager exposes no rename action today (assumption). Recommendation:
   **keep the package name, generalize the display name and description**
   (§4 option A). If the maintainer prioritizes the brand, rename once at the
   SSH first release with a coordinated migration (option B); a separate
   sibling plugin is rejected (option C). **Structurally, option D
   (Extension Pack / monorepo) is recommended**: `dsh-plugin-wsl-env` keeps
   its name as the integration/pack entry while the core mechanics and each
   backend split into member capability packages — the name is kept and a
   group is formed, with zero user migration. The difference from VS Code:
   members are not independently composable (the upstream resolver seam is
   missing); composition ownership stays with the pack (§4.2 option D, §4.3).
4. **Official SSH environment is already underway (framing correction)**:
   all three providers' npm latest is 0.2.3-alpha.3 (the next desktop line),
   host-agnostic and fast-iterating. SSH commoditization risk is higher and
   nearer than WSL's; **shape 1 (confined transport, riding official
   momentum) is recommended first, provider-level SSH (shape 2) is
   conditional** (§8.5).

## 1. Goals and non-goals

### Goals

- Open a project workspace on **any SSH-reachable Linux host** (cloud VM,
  office server, a WSL distro running sshd) from the Windows desktop app.
- Command execution, file I/O, search, git snapshots and the GUI terminal all
  run on the remote; confined commands are isolated by **remote bwrap**,
  fail-closed, with the honest `enforcement: partial` report unchanged.
- Keep the design principles ([ROADMAP-1.0](ROADMAP-1.0.md) §3): **no
  listening port, no remote daemon** — the resident agent over SSH stdio is a
  transport, not a service; uninstall stays "remove the remote cache".
- The environment follows the coordinate: one process serves Windows
  workspaces, WSL workspaces and several SSH-host workspaces concurrently
  without crossing streams.

### Non-goals

- Editor-level remote capabilities (LSP, debugging, IntelliSense) — the
  deferral in [UPSTREAM-LSP-SEAM](UPSTREAM-LSP-SEAM.md) stands.
- Windows remote targets; macOS/Linux hosts for this plugin (the host stays
  Windows + WSL2).
- Password / keyboard-interactive authentication: keys, ssh-agent and
  certificates only; an interactive prompt would wedge the stdio protocol.
- Automatic port forwarding (VS Code Remote-SSH's dev-server preview):
  deferred, see §5.
- A self-implemented ProxyJump / multi-hop: left to the system `ssh_config`;
  the plugin does not parse or execute it.
- Remote provisioning (installing packages, creating users): doctor names the
  remedy commands; it never runs them.

## 2. Reuse inventory (facts checked against the sources)

| Component | Location | Reuse under SSH |
|---|---|---|
| Resident lifecycle (one rebuild, 2/4/8 s revival, ACK watchdog, lease, idle exit) | [src/agent.ts](../src/agent.ts) | Unchanged. The transport is already injectable: `spawnTransport`/`signalTransport` (around lines 222, 609–614); unit tests already run on fake transports |
| Wire protocol v7 (EXEC/ACK/RES/KILL/FS/FSB/FSERR) | [src/agent-protocol.ts](../src/agent-protocol.ts), [AGENT-PROTOCOL-V7](AGENT-PROTOCOL-V7.md) | Unchanged. A line protocol over stdio, transport-agnostic; the host accepts protocol 7 only |
| Shell agent script | [agent/wsl-agent.sh](../agent/wsl-agent.sh) | Unchanged (the remote needs GNU findutils; BusyBox does not qualify — the same constraint as WSL) |
| Native agent (static-musl, x86_64/aarch64) | [agent/native](../agent/native), [ADR 0002](adr/0002-native-agent.md) | Unchanged. The static binary has no remote dependencies; the `uname -m` architecture selection is unchanged |
| Remote deployment script (stdin streaming + sha256 verify + exec probe) | `nativeCacheScript` in [src/native-agent.ts](../src/native-agent.ts) (around line 63) | **Direct reuse**: the script body is transport-agnostic; only the `run`/`copy` injectable edges switch from `wsl.exe` to `ssh`; the cache path moves under the remote `~/.cache/` |
| HELLO digest binding (rejects stale / half-synced deployments) | [src/agent-shared.ts](../src/agent-shared.ts) | Unchanged; the script and binary sha256 semantics are unchanged |
| bwrap profile builder (pure, peer-free) | [src/bwrap.ts](../src/bwrap.ts) | Unchanged. The remote has no `/mnt` drives and no `/run/WSL`, so `maskWindowsDrive`/`maskInterop` are omitted from remote profiles (§3.4) |
| fs substrate (guarded writes, atomic publication, version checks) | [src/fs-substrate.ts](../src/fs-substrate.ts), [src/fsio-agent.ts](../src/fsio-agent.ts), [src/fsio-text.ts](../src/fsio-text.ts) | Unchanged; the execution world of the FS frames is decided by the transport |
| Confined resident factory (one per policy) | [src/agent-confined.ts](../src/agent-confined.ts) | Reused; the spawn checklist runs on the remote |
| Session scope (systemd-run --user --scope) | [src/session-scope.ts](../src/session-scope.ts), [ADR 0001](adr/0001-session-scoped-sandbox.md) | Reused; the remote likewise needs systemd PID 1 + linger; the `sessionSandbox: auto` per-command fallback is unchanged |
| Spawn-rewrite decisions (search/git/terminal) | [src/search-route.ts](../src/search-route.ts), [src/git-route.ts](../src/git-route.ts), [src/terminal-route.ts](../src/terminal-route.ts) | Pure coordinate functions; extend from "distro UNC" to "remote coordinate" (§3.3) |
| Per-target cached singleton | [src/agent-shared.ts](../src/agent-shared.ts) (key `(wslPath, distro)`) | Generalize the key to `(backend, target, transportPath)`; one resident connection per host |
| Service hot-swap | [src/service-takeover.ts](../src/service-takeover.ts) | Unchanged; root-plane row ownership is unchanged |
| Creation-time preset seam | [src/auto-preset-seam.ts](../src/auto-preset-seam.ts), [src/auto-preset.ts](../src/auto-preset.ts) | Reuse the `agents.createSession` wrapper; extend the adoption test beyond `isWslUnc` to remote coordinates |
| doctor/preflight/status/panel | [src/doctor-report.ts](../src/doctor-report.ts), [src/preflight.ts](../src/preflight.ts), [src/status.ts](../src/status.ts) | Extended: new remote-host check sections (§3.6) |

**Conclusion**: roughly 80% of the execution and file machinery needs no
change; SSH is not a second implementation but a second transport backend for
the same machinery. This matches the isomorphism judgment against the
`packages/ssh` family in the [promotion map](upstream/promotion-map.md). The
target abstraction is also the first step of §4.2 option D (the pack
layering): the core / backends / providers / integration boundaries take
shape here.

## 3. Architecture (archived SSH contingency, not planned — see §10)

### 3.1 Transport abstraction

A new pure coordinate layer `src/remote-target.ts` (name pending):

```ts
type RemoteTarget =
  | { kind: "wsl"; distro: string; wslPath: string }
  | { kind: "ssh"; host: string; sshPath: string };
```

- **WSL backend**: the existing [src/wsl.ts](../src/wsl.ts) primitives are
  untouched.
- **SSH backend**: a new `src/ssh.ts`, shaped like `wsl.ts` (no DSH imports):
  - Executable defaults to `ssh.exe` (the OpenSSH client shipped with
    Windows 10+); `sshPath` overrides it; ENOENT produces an install remedy,
    never a silent fallback.
  - One-shot path: `ssh -T -o BatchMode=yes <host> -- <login shell> -lc <cmd>`,
    login-shell semantics aligned with the WSL one-shot path; the output
    budget, result decoration and cwd-failure translation keep the same
    contract as `executeOneShot` in [src/wsl-shell.ts](../src/wsl-shell.ts).
  - Resident path: `ssh -T -o BatchMode=yes <host> -- <agent argv>`; one
    long-lived connection carries every request for that host —
    **multiplexing is done by the protocol, not by ControlMaster** (the
    Windows OpenSSH client does not support ControlMaster; assumption,
    re-verify before implementation; the resident model never needed it).
  - Keepalive: `ServerAliveInterval`/`ServerAliveCountMax` (default 15 s /
    3 probes, configurable) against NAT idle drops; the `DSH_AGENT_LEASE_MS`
    lease mechanism is unchanged.
  - Authentication: `BatchMode=yes` makes a password prompt fail immediately
    instead of wedging the protocol; keys / ssh-agent / certificates only.
    Host keys default to `StrictHostKeyChecking=yes` (the system known_hosts);
    an unknown host fails closed with a "ssh once manually first" remedy;
    `accept-new` is an explicit configurable stance with its risk documented.
  - A dropped connection is a transport death: it rides the existing
    rebuild/revival budget; **in-flight commands and writes fail with
    "state unknown" and are never replayed** (the existing semantics apply
    directly); read-only FS ops may safely ride the rebuild.
- No shell interpolation in any argv; host aliases come from the configured
  allowlist (§3.5), never from an ad-hoc host the model names.

### 3.2 Remote deployment

Reuse the `nativeCacheScript` pattern (stdin streaming, content-addressed
cache, digest verification, exec probe), adding the same shape for the shell
script:

- Cache root: remote `~/.cache/dsh-remote/agent/<sha256>/` (distinct from
  WSL's `~/.cache/dsh-wsl/`; the final name follows the §4 decision).
- Shell agent: the script content is already digest-bound; staged to the
  remote and verified by HELLO. No `sh -s` injection — the resident's stdin
  belongs to the protocol.
- Native: `uname -m` selects the packaged binary; static-musl has no libc
  dependency; the remote kernel must support user namespaces (the bwrap
  prerequisite, the same check as WSL).
- Failures are not cached (the existing probe-cache semantics): a remote
  whose dependency was just installed is recognized by the next command.
- Uninstall/repair: the remote counterpart of doctor `--fix-owned` only
  removes the plugin's cache directory; no daemon, no port, no systemd unit
  residue (scopes are cleaned up at session end, existing logic).

### 3.3 Workspace coordinates (the key decision)

The Windows host requires a host-resolvable path at workspace adoption (the
proposal checked 0.2.1-rc.2; re-verify against the current pin 0.2.2-rc.5
before implementation). Three options:

**Option A — the upstream RemoteWorkspace descriptor (target shape).**
Once [#10296](upstream/proposal-remote-workspaces.md) lands, the workspace
carries `{ scheme: "ssh", host, root, cwd }`; model-visible coordinates are
the remote POSIX ones and validation goes through the paired fs provider.
This is the only option that eliminates the "four dialects", but it is **not
a dependency** (design principle 5: upstream-ready, not upstream-dependent).

**Option B — a local stub directory handle (recommended fallback).**

- The picker's SSH branch browses remote directories through the resident
  agent (`find`, the same shape as the WSL branch); on selection it creates a
  local stub directory such as `%DSH_HOME%/remote/<host>/<project>/`
  containing a marker file `.dsh-remote.json` (`host`, `remoteRoot`,
  creation time).
- The workspace is the stub path: the host realpath check passes (the
  directory really exists); the preset adoption test recognizes the marker
  (extending the `isWslUnc` gate in
  [src/preset-choice.ts](../src/preset-choice.ts)).
- **The stub is a coordinate, not an I/O path** — exactly today's UNC
  philosophy: no file tool reads or writes through the stub; every provider's
  coordinate functions map stub → remote POSIX.
- The model-visible cwd is rewritten to remote POSIX by the existing
  [src/cwd-prompt.ts](../src/cwd-prompt.ts) adapter (extended, not
  a new mechanism); the sibling `cwd-prompt-tool` adapter was removed
  2026-12-01 with the upstream Host-only workspace contract.
- Costs (must be documented):
  - The four-dialect problem is inherited: an absolute POSIX path handed to
    `grep` is still win32-normalized by the host (the `C:\home\...` symptom
    in the proposal's measured table); GUI titles/recents show the stub path.
  - **`@` completion needs its own service-level provider**: upstream's
    traversal walks the host `node:fs` and would only see the empty stub —
    worse than WSL's slow 9p walk. The WSL plugin's `file-reference-wsl` row
    (since 0.38.1) shows the shape: it subclasses upstream's
    `LocalFileReferenceService` and routes WSL workspaces through the plugin
    fs; a Remote-SSH variant would do the same over its own fs, and until then
    `@` completion is unavailable
    ([UPSTREAM-FILE-REFERENCE-SEAM](UPSTREAM-FILE-REFERENCE-SEAM.md)).
  - A user-deleted stub directory fails the session closed with a named
    error and a rebuild remedy.

**Option C — sshfs mount inside WSL (rejected as the default).**
Mount the remote via sshfs at a distro's `/mnt/ssh/<host>` and use the
existing UNC coordinate; realpath / `@` completion can walk it (9p + sshfs,
slow). It introduces sshfs/fuse dependencies and a mount lifecycle, breaking
the current zero-extra-native-dependency shape; listed only as the fallback
if A is unavailable and B's `@` limitation is unacceptable.

**Decision: B as the fallback, A as the target.** The coordinate layer is
implemented as pure functions (extending [src/paths.ts](../src/paths.ts) or a
new `remote-paths.ts`); when A lands, only the coordinate source changes and
the providers stay.

### 3.4 Sandbox

- The same `bwrapProfileArgs` assembles on the remote;
  `read-only`/`workspace-write`/`danger-full-access` semantics are unchanged;
  confined writes still ride one confined resident per (target, policy),
  kernel-enforced, with the `FS_SANDBOX_DENIED` dialect unchanged.
- **`enforcement: partial` is unchanged**: the remote has no WSL interop, but
  same-user `/proc`, IPC and process-permission paths remain — the same
  honest stance as the upstream Linux runner; never claim full.
- `maskWindowsDrive`/`maskInterop` have no object on the remote (no drive
  mounts, no `/run/WSL`): configuration validation warns about the inert keys
  for SSH sessions instead of silently ignoring them.
- The `socketIsolation` stances (session-bus/strict) probe on the remote; a
  failed probe refuses the command rather than running unmasked (the existing
  fail-closed semantics).
- No remote bwrap → `SANDBOX_UNAVAILABLE` plus the remote package-manager
  remedy; the explicit `sandbox: false` opt-out semantics are unchanged.
- `writableRoots`: remote POSIX paths; `~` expands on the remote; the
  physical-directory check runs on the remote (reusing the parsing in
  [src/writable-roots.ts](../src/writable-roots.ts) with the check edge on the
  new transport).
- The cross-world fence: `FS_OUTSIDE_DISTRO` generalizes to "the target
  belongs to another execution world" (another distro **or another host**);
  the code stays unchanged to preserve the model-visible contract, the
  message names the host, and the [ARCHITECTURE](ARCHITECTURE.md) error table
  updates its wording.

### 3.5 Configuration and preset assembly

**One generalized preset (recommended)**: do not duplicate the second copy
of the 260-line standard preset (`preset-wsl` in
[cordis.patch.yml](../cordis.patch.yml), from around line 324) — that would
make the `preset:sync` gate maintain two upstream snapshots. Instead:

- The preset id stays `wsl` (a user configuration contract under the
  [MIGRATION](MIGRATION.md) freeze policy); the display name becomes
  "标准模式（WSL / SSH）" and the description follows.
- The row ids `wsl-shell`/`wsl-fs` stay (id patches are already a trap; do not
  change ids); the providers dispatch the transport backend by coordinate
  internally: distro UNC → WSL, stub marker → SSH. Class names may stay
  (internal generalization); the public subpath exports are unchanged.
- A new configuration block (a minor, preserving defaults; **SSH off by
  default**):

```yaml
- id: wsl-shell
  name: 'dsh-plugin-wsl-env/shell'
  config:
    # …existing keys unchanged…
    ssh:
      # Explicit allowlist; empty = SSH disabled. Only listed hosts are dialed.
      hosts: []            # e.g. ["dev-vm", "build-server"] (ssh_config aliases or user@host)
      sshPath: ssh.exe
      connectTimeoutMs: 15000
      serverAliveInterval: 15
      strictHostKeyChecking: true   # false = accept-new (risk documented)
      agentBackend: auto            # same meaning as WSL: native/shell/auto
      sessionSandbox: auto          # remote systemd is not under our control; auto is the honest default
      sandbox: true
      writableRoots: []
```

- **The host allowlist is a hard fence**: SSH is network egress, a boundary
  WSL does not have; it must be established explicitly. It prevents prompt
  injection from steering the model to arbitrary hosts; a host outside the
  allowlist is refused at coordinate resolution. The documentation also
  states: the sandbox does not restrict a command's own network egress (same
  as WSL) — `ssh other` written inside a command still runs; that is part of
  `partial`, not overclaimed.
- Host sources are explicit lists only; `~/.ssh/config` Host aliases may be
  read as **display candidates** (picker/panel), but dialing still requires an
  allowlist hit. No wildcard parsing or execution.
- shell-env: SSH sessions contribute `DSH_SSH_HOST`, `DSH_SSH_HOME`,
  `DSH_SSH_PORTS` (naming follows the §4 decision); WSL sessions' `DSH_WSL_*`
  are unchanged. The port snapshot reuses the remote execution of
  [src/ports.ts](../src/ports.ts).

### 3.6 GUI, picker and diagnostics

- **Picker**: a new "SSH hosts" category root (alongside Windows/WSL), one
  row per allowlisted host; hierarchy browsing through the remote agent;
  `kind: 'browse'` unchanged (the wire protocol only admits native/browse; a
  third kind would disable the three Remote verbs it needs — the lesson of
  engineering record §8).
- **Status panel**: `/api/wsl-env/status` extended with host entries (the
  route name follows the §4 decision); quick/full doctor per host; the stored
  result cache key generalizes from distro to target.
- **New doctor check sections** (remote): `ssh.reachable` (BatchMode
  handshake), `ssh.host-key`, `remote.uname`, `remote.bwrap`,
  `remote.systemd`/linger, `remote.findutils`, `remote.disk`, agent cache and
  digest. The verdict contract (ready/blocked + per-item remedies) is
  unchanged; [DIAGNOSTICS](DIAGNOSTICS.md) updated bilingually.
- **Preflight**: an SSH session runs the remote quick probe at start; the
  advisory is visible through the existing runtime-context entry
  (non-blocking).
- **open-in-app**: the existing `vscode-remote://wsl+<distro>/<path>` extends
  naturally to `vscode-remote://ssh-remote+<host>/<path>` (the VS Code
  Remote-SSH URI); the `ELECTRON_RUN_AS_NODE` scrub is unchanged.
- **Terminal title**: the known DEFAULT-entry title limitation
  ([UPSTREAM-TERMINAL-TITLE](UPSTREAM-TERMINAL-TITLE.md)) applies equally; no
  new promise.

### 3.7 Security boundary (new surface)

- The remote host is a **trusted computing base**: the plugin does not defend
  against a malicious remote (the same trust model as VS Code Remote-SSH);
  [SECURITY](../SECURITY.md) gains a remote threat-model section.
- Credentials never pass through the plugin: no password handling, no key
  reading; argv and logs contain no secrets.
- A tampered stub marker still resolves to a host that must hit the allowlist,
  or fails closed.
- Deployment digest binding guards against stale/tampered artifacts (the
  existing HELLO mechanism); the remote cache directory is 0700.
- The vulnerability reporting channel is unchanged (GitHub private reporting).

### 3.8 Tests and verification

- **Unit tests** (run the published `lib/*.js`, the existing boundary): fake
  ssh transports (reusing the fake-transport pattern); pure coordinate
  mapping; the allowlist fence; BatchMode/StrictHostKeyChecking argv
  assertions; deployment digests; in-flight writes failing "state unknown"
  on a drop while reads ride the rebuild.
- **Probes**: new `test/probe/ssh-*.sh`. **The Tier 1 target costs no cloud:
  Windows → sshd inside WSL** is a real SSH path and reuses the existing VM
  baseline (the 19-entry closed suite machine); the container matrix (the
  existing agent-containers job) gains sshd legs for the non-Ubuntu families.
- **Parity**: agent path vs one-shot fallback (copying the WSL probe's three
  items); confined/unconfined remote sandbox probes.
- **Performance**: RTT dominates (WSL ~2 ms → SSH 10–200 ms); the FSB batch
  frames already exist; the GUI preview budget must be re-measured against
  the remote; [PERFORMANCE](PERFORMANCE.md) gains an SSH section and does not
  reuse the WSL numbers.
- The coverage gate 85/84/70 is unchanged; [REQUIREMENTS](REQUIREMENTS.zh.md)
  gains SSH-* entries, every promise tied to a test or a probe.

### 3.9 Phases and acceptance

| Phase | Content | Acceptance gate |
|---|---|---|
| S0 spike | ssh transport + resident handshake against WSL sshd; measure RTT/throughput | go/no-go: protocol v7 frame-by-frame parity over ssh; latency numbers recorded |
| S1 execution | shell exec + one-shot fallback + remote sandbox; coordinate option B; preset generalization | first command on an allowlisted host runs in the right directory under the sandbox; off-allowlist refused; drop-semantics probe |
| S2 files | fs substrate + root-plane routing + GUI preview | guarded writes / version checks / confined kernel enforcement probed item by item on the remote; preview budget re-measured |
| S3 surfaces | picker/panel/doctor/preflight/open-in-app | per-host verdict closed loop; the `@` limitation documented |
| S4 release | bilingual docs + requirements matrix + probe matrix + migration note | `pnpm test` + coverage + closed suite green; CHANGELOG/MIGRATION updated |

S0 is the veto point: if protocol parity over the ssh transport fails and
cannot be fixed inside the existing lifecycle, stop and record it; do not
enter S1.

## 4. Rename evaluation

### 4.1 Identity inventory (checked)

| Identity | Location | Rename impact |
|---|---|---|
| npm package name `dsh-plugin-wsl-env` | [package.json](../package.json) (line 2) | **The install/upgrade identity.** The update check delegates through the host `pluginManager.listVersions` keyed by package name (`PACKAGE` in [src/update-check.ts](../src/update-check.ts), line 37); an old install never sees the new package's versions — no automatic migration |
| profile bundles reference + 20 subpath references | the profile's `dsh.profile.bundles`; [cordis.patch.yml](../cordis.patch.yml) | old profile layers point at the old name; after installing the new package the old rows fail to resolve → plugin rows skipped. Users must remove the old and install the new |
| API routes `/api/wsl-env/{status,plugin-update,open-in-app}` | [src/status.ts](../src/status.ts), [src/plugin-update.ts](../src/plugin-update.ts), [src/open-in-app.ts](../src/open-in-app.ts) + [client.js](../client.js) | an intra-package contract (client and host ship together); can change wholesale, no external consumers |
| cache directory `$DSH_HOME/cache/dsh-plugin-wsl-env/` | [src/status.ts](../src/status.ts) (around line 86) | a read-only diagnostic cache; can be abandoned or migrated once |
| `DSH_WSL_*` environment variables | [src/shell-env.ts](../src/shell-env.ts) | **a model-visible contract**; prompts/scripts may depend on them. Renaming needs a dual-write transition or retention |
| `wsl_doctor` tool / `/wsl-doctor` command | [src/wsl-doctor-tool.ts](../src/wsl-doctor-tool.ts), [src/wsl-doctor-command.ts](../src/wsl-doctor-command.ts) | model/user-visible; keep the old names or alias through a transition |
| provider marker `Symbol.for("dsh-plugin-wsl-env/provider")` | [src/provider-marker.ts](../src/provider-marker.ts) (line 22) | in-process identity; changes with the package, no external impact |
| preset id `wsl`, row ids `wsl-shell`/`wsl-fs` | [cordis.patch.yml](../cordis.patch.yml) | user configuration contracts; the [MIGRATION](MIGRATION.md) freeze policy: removals need a boot-time refusal, meaning changes need a migration note |
| locale display name "WSL execution environment" | [locale/en.json](../locale/en.json), [locale/zh.json](../locale/zh.json) | pure display; freely changeable |
| runtime mirror `default-workspace/dsh-plugin-wsl` + sync script | [test/probe/sync-to-windows.sh](../test/probe/sync-to-windows.sh) | development-side only |
| GitHub repository name/URLs, npm provenance | [package.json](../package.json) repository/homepage/bugs; doc links | a repository rename gets GitHub redirects; **an npm package name does not** |
| `@deepseek-ai/*` peer dependencies | [package.json](../package.json) | unaffected |

### 4.2 Options

**Option A — keep the package name, generalize the display name (recommended
baseline).** The locale title becomes something like "Remote Linux
environment (WSL + SSH)"; description/keywords gain ssh/remote/linux;
README/VALUE update the positioning. Internal generalization (the target
abstraction, the coordinate layer) proceeds regardless, decoupled from the
external name.
- Gain: zero migration cost; the update delegation chain, profile references
  and model-visible contracts all stay stable.
- Cost: the package name stays semantically narrow; discoverability slightly
  worse; "wsl-env" continues as the brand carrying the remote semantics.

**Option B — rename (e.g. `dsh-plugin-remote-env` / `dsh-plugin-linux-env`).**
Feasible, but a breaking migration that must ship with:
1. a final old-name release carrying the deprecation notice + `npm deprecate`
   pointing at the new package;
2. the new package continuing the version line (1.0 is cancelled; continue
   0.x); CHANGELOG/MIGRATION spelling out the manual "uninstall old, install
   new, replace the profile layer" steps;
3. the update check cannot cross package names — old users receive no upgrade
   notice at all; the migration announcement can only travel via
   README/issues/the old release's deprecation text;
4. the host plugin manager has no rename/alias action (checked against the
   current tool surface; whether upstream supports package-name migration
   stays an assumption);
5. `DSH_WSL_*`, `wsl_doctor` and the preset id keep their old names or carry
   dual names through a transition, avoiding a second break;
6. the repository rename uses GitHub redirects; doc links updated in bulk.
- Gain: the name matches the substance; the remote brand lands once.
- Cost: every user reinstalls manually + doc/link/script churn; **do it at
  the SSH first release**, avoiding two migrations ("rename then add SSH" or
  "add SSH then rename").

**Option C — a separate sibling plugin `dsh-plugin-ssh-env` (rejected).**
The root-plane rows (`fs-routing`, `subprocess`, the picker) can have only one
owner; two plugins disabling/inserting the same shipped rows would collide.
Sharing the core would require publishing a separate core package
(breaking the current single-package shape) or duplicating
code (against the byte-for-byte parity gates). Not recommended. Note the
difference from option D: C is two **independently composed full plugins**
fighting over the same rows; D is **one composition owner plus internal
capability layering**, which does not collide.

**Option D — Extension Pack / monorepo refactor (keep the package name as the
integration entry).**

Borrow VS Code Remote Development's **packaging shape**:
`dsh-plugin-wsl-env` keeps its name and serves as the integration/pack entry;
the core mechanics and each backend split into member packages, forming a
group. The key difference from VS Code: DSH has no stable
remote-authority/resolver seam, and the root-plane rows can have only one
owner — so members are **capability packages** (provider factories and
mechanics), not independently installable, independently composable full
plugins; composition ownership stays with the pack.

Installation facts checked (2026-11-30, this machine's profiles and
[test/e2e/install.sh](../test/e2e/install.sh)):

- A profile records bundles via `dsh.profile.bundles` + `dependencies`: the
  desktop profile installs `dsh-plugin-wsl-env: 0.31.0` from the registry;
  probe profiles use `link:` to the Windows runtime mirror. `plugin add` is a
  local pnpm call — **regular dependencies are resolved by pnpm along with
  the package**, so a pack can bring members in as dependencies.
- The host enforces the plugin's `@deepseek-ai/*` peer declarations exactly
  (since 0.2.2-rc.1); member packages should declare no third-party peers, or
  keep them identical to the host's. Whether the host also peer-checks
  non-bundle dependency packages: assumption, re-verify before D2.
- The link-mode mirror carries no `node_modules` by design and only peers are
  projected (the runtime-mirror section of [ARCHITECTURE](ARCHITECTURE.md)) —
  with separately published members (D2) the dev mirror needs a link and a
  sync per member; a single published artifact (D0/D1) leaves the existing
  workflow unchanged.

Three stages:

- **D0 internal layering (do now, zero migration)**: reorganize `src/` into
  core (peer-free mechanics: paths, agent-protocol, bwrap, fsio-text,
  probe-cache, …), backends (`wsl.ts` / the new `ssh.ts` + target facts),
  providers (peer-bound service implementations) and integration (patch,
  preset, panel, doctor, client). Add an import-boundary gate (core must not
  import peers or backends). Single package with runtime dependencies declared
  normally, mirror unchanged. The target abstraction in §3.1 is D0's first step; the boundaries
  align with the `packages/wsl/*` split already recorded in the
  [promotion pack](upstream/promotion-pack.md), so a later promotion moves
  packages directly.
- **D1 monorepo, single artifact**: a pnpm workspace splits `packages/*`
  (core / remote-wsl / remote-ssh / providers / integration), each with its
  own manifest, `exports`, tests and `lint:build`; the published integration
  artifact **bundles the member code**, preserving the zero-runtime-dependency
  shape and single-tarball installation. Releases stay a single tag; the
  coverage, peer-canary and style gates split or aggregate per package.
- **D2 separately published members (conditional)**: core and backends
  publish to npm; integration brings them in as dependencies (pnpm resolves
  them; the shape is checked above); versions move in lockstep, the pack pins
  member versions. Costs: release order members-first-then-integration; the
  dev mirror needs multiple links; whether `updateBundle` also updates
  dependencies and whether the host peer-checks dependency packages must both
  be re-verified. Triggers: upstream accepts the promotion, or a real
  "install SSH independently" demand appears **and** the resolver seam is in
  place — otherwise an independently installed member is a degraded
  experience (no root routing, no picker).

Naming: integration keeps `dsh-plugin-wsl-env`; members are suggested as
`dsh-remote-core` / `dsh-remote-wsl` / `dsh-remote-ssh` (or scoped); the
repository can just gain `packages/` without a rename, or rename to
`dsh-remote` (GitHub redirects). The preset id, row ids, `DSH_WSL_*` and
`wsl_doctor` all stay — zero user migration.

Comparison with VS Code Remote Development:

| VS Code Remote Development | This plugin's option D |
|---|---|
| The extension pack is a shell; members install independently | The pack is the integration entry; members are capability packages; one composition owner |
| Each member registers a resolver against a stable core API | No such seam; the pack takes over the root-plane rows, members supply factories |
| One remote authority active per window | The environment follows the coordinate; several targets coexist in one process (today's multi-distro routing is already stronger) |
| Members are independently usable | Members are not independently composable before the resolver seam lands (degraded: no root routing/picker) |

### 4.3 Recommendation

- **Naming defaults to A** (keep the package name): the migration cost of an
  npm rename (no automatic migration, a broken delegation chain, invalidated
  profiles) outweighs the semantic gain; the display name and description
  carry the "remote" positioning well enough.
- **Structurally, the D path is recommended**: D0 can proceed independently
  (the target abstraction is its first step, no longer tied to SSH), D1
  aligns with the promotion-pack work, D2 waits for its triggers. This
  satisfies "keep the name, form a group" with zero user migration.
- **B and D are mutually exclusive**: with D there is no need to rename the
  npm package; if a remote brand is still wanted, rename the repository
  (GitHub redirects) while the npm integration name stays. B executes only if
  the maintainer explicitly declines D, bound to the SSH first release.
- **C is rejected** (independent sibling plugins fighting over the root-plane
  rows).
- Under A/B/D alike: internal naming (the target abstraction, cache
  directories, new environment variables) is designed with "remote" semantics
  now, avoiding a second refactor later; `DSH_WSL_*` and `wsl_doctor` stay
  stable.

## 5. Risks and open questions (re-verify before implementation)

| Item | Nature | Handling |
|---|---|---|
| Upstream status of #10296 / #10260 | **checked 2026-11-30: not landed** | #10296 has no maintainer response; master's workspace path contract is unchanged; details in §7. Coordinate option B is unaffected |
| Workspace adoption validation behavior (0.2.2-rc.5) | master and rc.5 checked 2026-11-30: contract unchanged (§7) | re-verify `fullyQualifiedWorkspacePath`/`realpathNormalize` at S0 if the pin moves |
| Windows OpenSSH client capabilities (ControlMaster, version fragmentation) | assumption: no ControlMaster | the design does not depend on it; S0 measures the ssh.exe version matrix |
| Remote bwrap/userns availability | cloud images often lack it | fail-closed + bootstrap remedy; COMPATIBILITY gains a remote matrix |
| SSH RTT-dominated latency | 10–200 ms vs WSL ~2 ms | S0 measurement; FSB batching exists; re-measure the preview budget before promising |
| `@` completion unavailable under option B | hard limitation | recorded explicitly in LIMITATIONS; wired when the seam lands |
| Port forwarding (dev-server preview) | deferred | local forwarding opens a listening socket, conflicting with the "no listening port" principle; needs a separate decision before design |
| Remote clock/encoding/locale differences | unmeasured | doctor checks added; the UTF-8 assumption matches the WSL stance |
| Pack member dependency resolution / `updateBundle` cascade / peer checks on non-bundle packages | the first is checked (pnpm resolves dependencies along with the package); the latter two are unverified | re-verify before D2; D0/D1 are unaffected |

## 6. Pending maintainer decisions

The SSH-related decision points (former 1/2/4/5/7/9) are **voided** by the
§10 decision. Still open:

- **Naming and structure** (former 3): A (keep the package name — after the
  SSH cancellation `dsh-plugin-wsl-env` matches its substance again, making
  A clearer) + D0→D1→D2 (optional, for maintainability/promotion)? Member
  naming? Rename the repository?
- **D2 triggers** (former 6): write them into the roadmap as the gate for
  separately published members?
- **Doctor watch item** (former 8, reframed): when does the
  environment-mount detection land as a **WSL protection item** (not SSH
  development)?

## 7. Upstream progress check (2026-11-30, verified)

Sources checked: upstream master sources and architecture notes, the npm
registry, and this machine's 0.2.2-rc.5 desktop bundle (read through
Electron-as-node).

| Item | Status | Evidence |
|---|---|---|
| #10296 RemoteWorkspace seam | **Not landed, no maintainer response.** Filed 2026-10-19; one comment only — the author's own 2026-11-14 plugin update notice; no answered mark | [discussion #10296](https://github.com/deepseek-ai/deepseek-harness/discussions/10296) |
| Workspace path contract | master `paths.ts` still `fullyQualifiedWorkspacePath` + host `realpathNormalize`; the bundled dsh-workspace 0.2.2-rc.5 carries no `RemoteWorkspace`/`environmentResolver` symbols | [master paths.ts](https://github.com/deepseek-ai/deepseek-harness/blob/master/packages/workspace/workspace/src/paths.ts) |
| Session environment resolver (promotion-map item 3) | **Still no formal seam.** The preset registry resolves the default via `selectedDefault`, not by coordinate; the `createSession` wrapper remains necessary | [declarative-agent-presets note](https://github.com/deepseek-ai/deepseek-harness/blob/master/.agents/notes/archived/architecture/2026-09-18-declarative-agent-presets.md) |
| `packages/ssh` family | Mature (ssh / ssh-helper-runtime / fs-ssh / subprocess-ssh / sandbox-ssh), **still a POSIX-only local endpoint**, no Windows transport; not in the desktop bundle | [ssh README](https://github.com/deepseek-ai/deepseek-harness/blob/master/packages/ssh/README.md) |
| **`ctx.environments` (new direction)** | Experimental `dsh-environment` + `environment-ssh` implemented (notes 2026-11-04 / 11-23 / 11-26): a tool ships a self-contained JS function to a remote daemon (node:vm worker pool); the SSH transport runs `daemon.js serve --stdio`, strict host-key checks, no listening port. **No shipped tool consumes it yet**; remote code bypasses `ctx.sandbox`. npm: latest 0.0.1-rc.1, next 0.0.1-rc.2, alpha 0.2.3-alpha.3; **all three providers' npm latest is 0.2.3-alpha.3**. **The 0.2.3-alpha.3 desktop release is published** (this machine is on rc.5, not upgraded); the API ships with the release as experimental, requiring explicit composition — **the default desktop composition does not mount it and the tag README says no shipped tool consumes it** (see [refactor design §2.4](ENVIRONMENT-WSL-REFACTOR.md)). **Impact assessment in §8; SSH investment re-sequencing in §8.5** | [environment note](https://github.com/deepseek-ai/deepseek-harness/blob/master/.agents/notes/archived/architecture/2026-11-04-environment.md) |
| workspace-files remote preparation | The 2026-11-20 note: directory links outside the root qualify by `displayPath` descent, explicitly mentioning "the SSH backend relays from the remote host" — the GUI file service is being prepared for remote backends (favorable to this plugin's root routing) | [note](https://github.com/deepseek-ai/deepseek-harness/blob/master/.agents/notes/implemented/architecture/2026-11-20-workspace-directory-links-outside-root.md) |
| workspace-root contract change | The 2026-11-03 note: the model-facing `working_directory` tool and the delegation `cwd` parameter are removed; `dsh-working-directory` owns the movable directory; a new `registerWritableRoot` host-plugin seam. The related packages are already in the rc.5 bundle — **a peer contract change this plugin must track** (PEER-PARITY/canary); unrelated to SSH but affects cwd-prompt-tool and writableRoots | [note](https://github.com/deepseek-ai/deepseek-harness/blob/master/.agents/notes/archived/architecture/2026-11-03-session-workspace-root.md) |
| Community SSH plugins | At least four published: januory/dsh-remote-workspaces (SFTP + ssh2 exec), mingtxin/dsh-remote-workstation (SFTP + a **local anchor directory** — independent validation of option B), Yan-Zero/dsh-remote-ssh (tool routing + a remote-harness tunnel), @greatbaby/dsh-fleet (a full remote harness). No remote-side bwrap-equivalent command sandbox observed | [januory](https://findharness.com/zh/plugins/januory-dsh-remote-workspaces), [mingtxin](https://findharness.com/zh/plugins/mingtxin-dsh-remote-workstation), [Yan-Zero](https://www.dshplugin.store/plugin/Yan-Zero/dsh-remote-ssh), [fleet](https://www.npmjs.com/package/@greatbaby/dsh-fleet) |

**Implications for this design**:

1. Option A (the upstream seam) remains blocked; **option B (the stub handle)
   is the only seam-independent path shippable today**, and community
   anchor-directory practice independently validates its shape.
2. `ctx.environments` is upstream's own remote-execution direction, but it is
   a **tool-I/O function-shipping** layer, not a provider execution world, and
   it bypasses the sandbox — it neither replaces nor conflicts with this
   design's provider-level + bwrap path. Keep it as a watch item; re-evaluate
   alignment if shipped tools consume it and a provider seam appears.
3. The D2 triggers are unchanged; D0 layering is unaffected by upstream
   progress and can proceed immediately.
4. The workspace-root contract change deserves a separate PEER-PARITY check;
   do not mix it into the SSH work items.

## 8. Environment-family impact assessment (2026-11-30, checked)

Subject: upstream's experimental `ctx.environments` family —
`dsh-environment` (the registry), `dsh-environment-ssh` (one host),
`dsh-environment-ssh-config` (OpenSSH alias discovery), `dsh-environment-local`
(a managed local Node process); three notes:
[2026-11-04 function I/O and origin callbacks](https://github.com/deepseek-ai/deepseek-harness/blob/master/.agents/notes/archived/architecture/2026-11-04-environment.md),
[2026-11-23 transports own execution processes](https://github.com/deepseek-ai/deepseek-harness/blob/master/.agents/notes/archived/architecture/2026-11-23-environment-transport-process-ownership.md),
[2026-11-26 runners select the handle per run](https://github.com/deepseek-ai/deepseek-harness/blob/master/.agents/notes/archived/architecture/2026-11-26-environment-runner-selects-handle.md).
Status: implemented on master, experimental, explicit composition; **not in
the 0.2.2-rc.5 desktop bundle, no shipped tool consumes it**. (The
2026-10-12 headless-environment-auth note is about credential stores, not
this family; it is out of scope here.)

### 8.1 Contract highlights

| Aspect | Content |
|---|---|
| Execution unit | A tool ships self-contained JS function source to a remote daemon; a node:vm worker pool evaluates it; origin RPC callbacks reach host state; results are zod-validated |
| Transport contract | A provider registers via `ctx.environments.register({handle, displayName}, transport)`; **the transport owns process startup, shutdown and persistence**; the registry owns the protocol and one cached connection per registration |
| Process model (11-23) | A fresh `daemon.js serve --stdio` process per connection; no resident listener, socket naming/permissions or startup lock; a disconnect rejects in-flight runs with unknown outcomes, **never replayed** |
| Handle selection (11-26) | The runner's first parameter is the handle, resolved per run — supporting `read(filename, host)`-style per-call environment choice; the definition hash covers only `[source, methods]`, independent of the handle |
| Deployment | A single-file dependency-free daemon bundle; the remote needs Node `^24.22.3 \|\| >=26.13.1`; upload over SSH stdin + digest verification + a directory lock + hardlink atomic publication; only a recognized older version is auto-upgraded, newer/unrecognized files fail closed |
| Host keys | `ssh -G` reads effective settings; known keys are checked strictly, a changed key is never re-trusted automatically; an unknown key is fetched into a temporary file under accept-new and accepted only with a pinned fingerprint or a human `confirm`; a self-managed knownHostsFile (`$DSH_HOME/state/environment-ssh/`), the user's own known_hosts untouched |
| Explicit limitations | **Execution processes are not sandboxes**: fs/exec do not apply the session sandbox policy (including the local provider); no remote process supervisor (exec groups survive a network drop the daemon never observes; SIGKILL on the daemon orphans them); no heartbeat; remote login output on stdout corrupts the protocol channel |

### 8.2 Convergence and divergence with this plugin

**Convergence (mutual validation; directly borrowable)**:

- Transport-owned processes + a stdio channel + one cached connection per
  target ≈ this plugin's agent-shared singleton and injectable transport;
- "State unknown on disconnect, never replay" ≈ the
  `AgentRequestStateUnknownError` semantics;
- Digest-bound deployments + content-addressed caches ≈ HELLO digests +
  `nativeCacheScript`;
- Strict host keys + human trust confirmation ≈ the §3.1 design; their
  `ssh -G` + accept-new temporary fetch + pinned/confirm flow is more
  complete than this draft — **borrow it directly in S1**;
- The capability-packages + thin-providers family shape ≈ option D's
  layering (an upstream precedent); environment-ssh-config's alias discovery
  (no `Match exec` evaluation, re-read on file change, lazy connections)
  matches the §3.5 candidate-display design.

**Divergence (this plugin's differentiators; keep them)**:

| Dimension | ctx.environments | This plugin |
|---|---|---|
| Execution unit | JS function shipping (a tool-I/O layer) | shell commands + FS frames (a provider execution world) |
| Sandbox | **explicitly bypasses ctx.sandbox** | bwrap fail-closed, kernel-enforced confined writes |
| Remote dependency | Node 24/26 + a single-file daemon | POSIX sh + coreutils (shell agent) or a static-musl binary (native); zero Node |
| Process supervision | no remote supervisor, orphan risk | systemd scope + lease + die-with-parent |
| Workspace identity | untouched (opaque handles, tools choose) | coordinate routing + stub handles (option B) |
| Serialization | node:v8 structured clone (Node-version coupling; 24/26 share the format) | line protocol + base64 (version-independent) |

### 8.3 Impact and actions

1. **The current WSL line: zero immediate impact.** The experimental packages
   are not in the desktop bundle; bash/file/PTC still ride
   `ctx.fs`/`ctx.subprocess`; the provider takeovers remain the only live
   path. Add no dependency, rewrite nothing.
2. **The SSH design (S0–S4): no dependency, borrowable patterns.** S1's
   host-key trust flow and atomic remote deployment borrow
   environment-ssh's proven patterns directly (`ssh -G`, accept-new temporary
   fetch, pinned/confirm, directory lock + hardlink publication, login-stdout
   corruption guards); this design's BatchMode/scope/lease choices are
   inversely validated by their limitation list.
3. **A strategic opportunity (conditional, not now)**: the registry's
   transport contract is open. If shipped tools ever consume
   `ctx.environments`, this plugin can register **WSL/SSH confined
   transports** — starting the daemon inside bwrap + a systemd scope,
   supplying the sandbox and supervision they explicitly lack, becoming the
   "confined environment provider". Costs: a remote Node prerequisite and
   node:v8 version coupling. Trigger: the desktop composition mounts the
   registry and a tool consumes it.
4. **A security risk (must watch)**: if a future shipped tool writes files in
   a WSL session through environments, the write **bypasses this plugin's
   bwrap fence** — a security regression for users. Add a doctor watch item:
   detect whether the composition mounts dsh-environment; warn (non-blocking)
   when it is mounted without a confined transport. Track the version where
   dsh-environment enters the desktop bundle via peer-canary/PEER-PARITY.
5. **Long-term impact on the preset seam**: the 11-26 per-run handle
   selection means tools can choose an environment without the session
   preset — the auto-preset/createSession wrapper's coverage may narrow;
   coordinate routing would then map to handle selection (one handle per
   distro/host). No consumer today; no action.
6. **Option D validation**: the environment family (registry + ssh +
   ssh-config + local) is exactly the capability-packages + thin-providers
   shape; D0/D1 layering is isomorphic to upstream.

### 8.4 Decision points (folded into §6)

- List "confined environment transport" as a long-term work item (triggers
  in 8.3)?
- Does the doctor environment-mount watch item land with SSH S3?

### 8.5 SSH investment re-sequencing: official SSH environment is an active fact (correction, 2026-11-30)

Correcting the earlier framing: upstream **is actively building SSH
environment**, and it is not a distant prospect — the npm **latest of all
three providers** (`dsh-environment-ssh` / `-ssh-config` / `-local`) is
**0.2.3-alpha.3**; **that version is a published desktop release** (this
machine is on 0.2.2-rc.5, not upgraded), with three architecture notes
iterating within November. But the default desktop composition does not
mount the registry and no shipped tool consumes it
([refactor design §2.4](ENVIRONMENT-WSL-REFACTOR.md)). The transport spawns ssh through `ctx.subprocess`
and the sources show no POSIX-host restriction — **Windows-host usability
awaits an S0 measurement, but there is no structural barrier**. So "no
official Windows SSH movement" was too strong: the accurate statement is
that upstream has no Windows SSH **provider family** (packages/ssh stays
POSIX-only), but the **environments-ssh route is official, published and
host-agnostic**.

**Risk re-assessment**: the SSH part's commoditization risk is **higher and
nearer** than the WSL part's. The ssh transport/trust/deployment layer S0/S1
planned to build overlaps an official, published, fast-iterating
implementation; if upstream migrates shipped tools to environments runners
(the 11-26 per-call handle + "Session-selected host" already lays the
groundwork), a provider-level SSH world may be bypassed. On the WSL side
upstream has no environment-wsl provider; no near-term competition.

**Two integration shapes (to decide)**:

- **Shape 1 (complement, riding the momentum)**: this plugin registers a
  confined environment transport (bwrap + scope around the official
  daemon); SSH arrival = official environments-ssh + this plugin's
  confinement + coordinates/identity + onboarding. Rides official momentum
  without rebuilding the transport. Prerequisite: the desktop composition
  mounts the registry and a tool consumes it.
- **Shape 2 (provider world, against the momentum)**: keep building
  provider-level SSH (a session-wide bash/file/terminal world + sandbox +
  stub identity). This is today's only complete "open a remote project and
  work in it" experience (environments has no shipped tool consumer), but it
  runs parallel to official momentum with high duplicate-investment risk.

**The honest protocol distinction**: the environments protocol (node:v8
function shipping) ≠ agent v7 (shell commands + FS frames). **Composing
official environments-ssh does not directly give a session-wide bash/file
world** — it gives tool-I/O function execution. The two layers are not
interchangeable; shape 1's value grows with official tool consumption,
shape 2's value exists while upstream leaves the session world uncovered.

**S0 re-sequenced**: first measure (a) environment-ssh usability on a
Windows host; (b) whether the 0.2.3 desktop line composes the
registry/provider and whether any tool consumes it. Decide the shape 1/2
investment order from that, then whether to build a provider-level SSH
transport at all.

**Recommendation**: prioritize shape 1 (confined transport) + WSL depth;
make provider-level SSH (shape 2) conditional — invest only if upstream
leaves the session-level remote world uncovered long-term and users need
the complete "open a remote project" experience. The §3 provider-level SSH
design is retained as shape 2's contingency, not executed immediately.

## 9. Official-implementation risk: would the work be wasted?

Conclusion: **the risk is real, but its structure is "thin adapters retire +
deep assets transfer or upstream", not wholesale waste**; and as of today
there is no sign of official Windows+WSL work. The mitigation is positioning
(upstream candidate / complement / platform), not betting that upstream never
ships it.

### 9.1 Upstream's stance (checked 2026-11-30)

- Upstream `packages/` has **no wsl directory**; the ssh family is explicitly
  POSIX host → POSIX remote, and its limitations say "**No Windows endpoint**,
  automatic provisioning, reconnect or replay is supplied" — a limitation,
  not a decision ([dsh-ssh README](https://github.com/deepseek-ai/deepseek-harness/blob/master/packages/ssh/ssh/README.md)).
  **But this refers only to the provider family**: the official
  environments-ssh route is host-agnostic and published on the 0.2.3 alpha
  line (§8.5) — "upstream is not doing Windows SSH" does not hold.
- #10296 (the Windows remote-workspace seam) has had no maintainer response
  for six weeks (§7).
- The only active official remote direction is `ctx.environments`
  (experimental, a Node daemon, **bypasses the sandbox**, no consumers) — a
  different tradeoff from this plugin's provider-level + bwrap + zero-Node
  shape (§8).
- workspace-files is being prepared for remote backends (displayPath
  descent): the official GUI layer is getting ready for remote, but the
  execution-world provider layer has no Windows implementation.

### 9.2 Asset depreciation analysis

| Asset | After official WSL/SSH lands | Nature |
|---|---|---|
| The createSession wrapper, cwd-prompt adapters, stub coordinates (option B) | Retire, replaced by formal seams | **Thin adapters, designed disposable** (UPSTREAM-PROMPT-ADAPTERS; promotion-map item 3 already flags them as the most fragile) |
| Agent lifecycle, protocol v7, bwrap fail-closed, fs substrate guards, scope/lease | Isomorphic to the official ssh family; mergeable wholesale | Deep assets; the promotion-pack already plans `packages/wsl/*` |
| doctor/onboarding closed loop, probe/VM verification system, compatibility matrix, bilingual docs/requirements traceability | Verification discipline upstream is unlikely to match soon | Differentiation + transferable |
| Multi-target coordinate routing, honest partial-enforcement stance | If upstream takes the environments route, the sandbox is exactly its gap | Complement position (§8.3 confined transport) |

### 9.3 Three paths to "not wasted"

1. **Upstream candidate, not parallel competitor**: the promotion-pack, RFCs
   and seam proposals are in place; if upstream decides to do Windows WSL,
   push this plugin as the `packages/wsl` implementation. Adoption upstream
   is asset realization, not waste.
2. **Complement**: if upstream takes the environments route (the only active
   direction today), this plugin becomes the confined environment provider
   (bwrap + scope around the daemon), supplying the sandbox and supervision
   it explicitly lacks — complementary, not zero-sum.
3. **Platformization (option D)**: core/agent/sandbox/doctor are
   backend-agnostic capability packages; even if WSL arrival commoditizes,
   the assets reuse across SSH, containers and future backends.

### 9.4 Watch triggers and pivot plan

| Signal | Action |
|---|---|
| `packages/wsl` appears / #10296 gets a maintainer response / the ssh family gains a Windows transport | Accelerate the promotion merge; pause independent SSH-surface investment, pivot to sandbox depth + onboarding |
| environments providers already published on the 0.2.3 alpha line (latest=0.2.3-alpha.3); watch desktop composition mounting + tool consumption | Mounted and consumed: land §8.5 shape 1 confined transport + doctor watch, pause shape 2 provider-level SSH; long unconsumed: shape 2 remains the only complete remote experience |
| Official ships a mature Windows+WSL/SSH with sandbox and good onboarding | Independent-existence value shrinks — pivot to upstream maintenance or an enterprise verification/compliance niche |

### 9.5 Honest caveat

If official ships a mature Windows+WSL/SSH experience **with a sandbox and
good onboarding**, the plugin's independent-existence value does shrink. The
mitigation is not betting against upstream: concentrate investment in
seam-independent deep assets, keep thin adapters disposable, keep the
promotion channel open. The current design already follows all three
(option B's pure-function coordinate layer, D0 layering, the promotion-pack).

## 10. Decision record (2026-11-30, maintainer)

- **SSH: not planned.** Reason: official `dsh-environment-ssh` /
  `-ssh-config` / `-local` are published at 0.2.3-alpha.3 (the next desktop
  line), host-agnostic, with three notes iterating in November (§7 / §8.5) —
  sufficient proof that upstream is doing SSH, so building it ourselves is
  unnecessary. **Neither shape 1 (confined transport) nor shape 2
  (provider-level SSH world) proceeds as a feature**; the §3 design is
  archived, revisited only if the triggers change.
- **Defensive watching retained (not SSH development; WSL protection)**:
  doctor detects whether the composition mounts dsh-environment — warning
  when mounted without a confined transport, so WSL-session writes cannot
  silently bypass the bwrap fence (§8.3 item 4); peer-canary / PEER-PARITY
  track the version where environment enters the desktop bundle (§9.4).
- **Still open**: WSL depth (upstream has no environment-wsl provider; no
  near-term competition); option D layering (optional, for maintainability
  and promotion, no longer an SSH prerequisite); the rename evaluation
  (§4 — after the SSH cancellation the package name matches its substance
  again, making option A clearer).
- **The work is not wasted**: the SSH investigation produced the upstream
  landscape (§7 / §8), the pack and rename evaluation (§4), and the
  official-risk contingency (§9); the target-abstraction idea still serves
  WSL internal cleanup and the promotion pack.
- **Successor design**: [WSL refactor based on the official environment
  provider, and upstream adoption](ENVIRONMENT-WSL-REFACTOR.md) (proposal,
  2026-11-30) — Layer B environment-wsl carries the confined-transport
  direction as the upstream-adoption beachhead.

## References

- [Remote-workspaces proposal](upstream/proposal-remote-workspaces.md)
  (#10296, POSIX identity for WSL+SSH)
- [Promotion map](upstream/promotion-map.md) (the isomorphism against the
  `packages/ssh` family)
- [Promotion pack](upstream/promotion-pack.md) (the `packages/wsl/*` split
  layout; the boundary basis for option D)
- [UNC validation issue](upstream/issue-unc-validation.md) (#10260)
- [Architecture](ARCHITECTURE.md), [root filesystem routing](root-fs-routing.md)
- [ADR 0001 session-scoped sandbox](adr/0001-session-scoped-sandbox.md),
  [ADR 0002 native agent](adr/0002-native-agent.md)
- [Agent protocol v7](AGENT-PROTOCOL-V7.md)
- Upstream environment family: [dsh-environment README](https://github.com/deepseek-ai/deepseek-harness/blob/master/packages/experimental/environment/README.md), [environment-ssh README](https://github.com/deepseek-ai/deepseek-harness/blob/master/packages/experimental/environment-ssh/README.md) (the contract basis for §8)
- [Value statement](VALUE.md) (the existing Remote-SSH comparison)
- [Migration policy](MIGRATION.md), [Limitations](LIMITATIONS.md)
