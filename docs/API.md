# API surface

[中文](API.zh.md)

The published API is the generated `lib/*.d.ts` next to each compiled module
(`pnpm run build` keeps them byte-fresh; `lint:build` fails on drift). The
`exports` map in `package.json` is the authority on what a consumer can import;
this page is the quick tour.

| Subpath | Exports | Role |
|---|---|---|
| `.` | — | the no-op root host half: a deliberate no-op plugin mounted at the bare package name, anchoring the browser client below (before 0.21.0 this resolved to the executor itself — see `./shell`) |
| `./shell` | `WslShellExecutor` | the model-facing shell executor (`ctx.shell`), mounted inside the WSL preset's isolate realm |
| `./client` | — (no importable surface) | the browser half the harness's web client loader serves for the bare-name row (bundled from `client/` to `client.js` by `pnpm run build`): standalone Settings → WSL Environment page, host-mode reminder banner, and access-mode prompt |
| `./fs` | `WslFileSystem` | the filesystem provider over the distro (`ctx.fs`) |
| `./index` | `WslShellExecutor`, `WslFileSystem`, `doctorReport`, `effectiveMaskWindowsDrive`, … | the composition root's full named surface — the integration API (`doctorReport` for tooling that wants the doctor's versioned report) |
| `./fs-routing` | `WslRoutingFileSystem` | the root-plane coordinate router |
| `./wsl` | `defaultShell`, `listDistros`, `shellArgs`, `wslTerminalArgv`, … | the `wsl.exe` interop primitives |
| `./agent` | `WslAgent` | the resident-agent transport |
| `./subprocess` | `WslSubprocessRuntime` | the terminal/subprocess runtime |
| `./preflight` | the `wsl-preflight` row | session-start advisories (and once at plugin load with `startup: true`) |
| `./cwd-prompt` | the `wsl-cwd-prompt` row | rewrites the runtime context's working directory to the distro's POSIX form |
| `./environment-wsl` | the `environment-wsl` row (optional `ctx.execHosts` provider) | registers one WSL distro on official `ctx.execHosts`, running `@deepseek-ai/dsh-exec-host/daemon.js` under protocol 1.0 inside distro-side `bwrap` and optional systemd user scope (supports explicit/auto `ripgrepPath`, `killGraceMs`, `denyReads`, `socketIsolation`, `interopVisibility`, managed Node bootstrap via `bootstrapNode`/`nodeSource`, and managed ripgrep bootstrap via `bootstrapRipgrep`/`ripgrepSource`) |
| `./environment-wsl-config` | the `environment-wsl-config` row (optional discovery provider) | discovers WSL distros via `wsl.exe -l -q` and lazily registers `wsl-<distro>` environment handles without displacing explicit `environment-wsl` rows (forwards `ripgrepPath`, `killGraceMs`, `denyReads`, `socketIsolation`, `interopVisibility`, managed Node bootstrap, and managed ripgrep bootstrap) |
| `./file-reference-wsl` | the `file-reference-wsl` row | replaces the default `file-reference-local` row: host workspaces keep the upstream local provider, WSL workspaces search through the resident agent via routed `ctx.fs`, with the same bounded index and ranking rules |
| `./wsl-doctor-tool` | the `wsl-doctor-tool` row | the `wsl_doctor` model tool: in-process diagnosis with scoping (`depth`, `section`) |
| `./wsl-doctor-command` | the `wsl-doctor-command` row | the `/wsl-doctor` UI command: spawns the standalone doctor CLI, renders detached from model history |
| `./status` | the `wsl-status` row | the Settings → WSL Environment page's route over `/api`: installed distros, one distro's quick doctor, `?distro=<name>&full=1` for full read-only diagnosis, and an explicit `POST` for `--fix-owned` plugin-state repair; the last result persists across reloads and running distros' stored results refresh in the background; `DELETE` clears one stored result (`?distro=<name>`) or every result without probing a distro |
| `./plugin-update` | the `wsl-plugin-update` row | the panel's version and upgrade route over `/api`: installed/running plugin versions, the newest installable stable release and its compatibility, and the confirmed one-click `updateBundle` action |
| `./policy-route` | the `wsl-policy` row | the panel's security and cache policy route over `/api`: reads and non-destructively updates the active profile's `cordis.patch.yml` (`writableRoots`, `denyReads`, sandbox posture) and probes distro toolchain caches on request |
| `./session-modes` | the `sessionModes` service | the session/workspace mode snapshot and the pre-mount repair seam for invalid modes (including pre-WSL `standard` and invalid A/B); exports `SessionModesService`, `SessionModesSnapshot`, `SessionModeRepairError`, … |
| `./session-modes-route` | the `wsl-session-modes-route` row | the `GET /api/wsl-env/session-modes` snapshot route and the `POST /api/wsl-env/session-modes/repair` explicit repair route |
| `./paths` | `uncToPosix`, `toLinuxPath`, `toWorldPath`, … | the coordinate mappers |
| `./sandbox-provider` | `WslSandboxProvider` | root-plane `ctx.sandbox` provider delegating host drive roots to the shipped `LocalSandboxProvider` and returning distro-side `bwrap` profiles for distro UNC workspaces |
| `./worktree-grants` | the `wsl-worktree-grants` row | registers a linked worktree's shared `.git` directory as an extra writable root for WSL sessions via `ctx.sandboxPolicy` |
| `./picker` | `WslDirectoryPicker` | the distro-aware directory picker |
| `./auto-preset` | the `auto-preset` row | first-run profile bootstrap |
| `./open-in-app` | the `wsl-open-in-app` row | the authenticated route behind the session-header menu: launches VS Code at the workspace's `vscode-remote` URI with `ELECTRON_RUN_AS_NODE` scrubbed from the editor child only |
| `./shell-env` | the `wsl-shell-env` row | the `DSH_WSL_*` facts registry |
| `./update-check` | the `wsl-update-check` row | the once-a-day update notice (fact store + host-delegated check) |

The `./<name>/locale/*.json` subpaths carry the Plugins-page display metadata
and the runtime message catalogs; `./package.json` re-exports the manifest.

The optional `environment-wsl` / `environment-wsl-config` rows depend on
`@deepseek-ai/dsh-exec-host`, so those rows require DSH `>= 0.4.0-rc.1`
(the manifest's peer floor stays aligned with `engines.dsh`). When a distro
has no compatible Node, the provider
installs the execution-host release's pinned Node 24.22.3 into
`~/.cache/dsh-wsl/environment/node/`; set `bootstrapNode: false` to require the
distro's own binary. When the distro has no compatible ripgrep (`rg --version`
>= 14.0.0), the provider installs the upstream-pinned `@vscode/ripgrep` 1.18.0
from the npm registry into `~/.cache/dsh-wsl/environment/ripgrep/` by default
(SHA-512 SRI plus executable SHA-256 verification); `bootstrapRipgrep: false`
disables it, `ripgrepSource` selects a mirror, and an invalid explicit absolute
`ripgrepPath` fails directly. [`examples/exec-host-wsl.cordis.patch.yml`](../examples/exec-host-wsl.cordis.patch.yml)
adds the official New Session host option over these providers.

Stability: tool names and error codes are API (docs/MIGRATION.md); the
runtime rows' config keys are documented in docs/CONFIGURATION.md.

## Security and cache policy

`./policy-route` registers `GET`/`POST /api/wsl-env/policy` over the Host's
authenticated connection channel; responses carry
`cache-control: no-store`. It reads and writes the policy rows of the active
profile's `cordis.patch.yml`.

### `GET /api/wsl-env/policy`

Returns `{ ok: true, revision, ...policy }` (with `presets.devices` listing the fixed device-passthrough allowlist `["kvm"]` and `policy.allowDevices` carrying the current synced or single-row opt-in list). `revision` is the SHA-256 of the
patch file's raw text; the client must echo it back when it saves (below).

With `?distro=<name>&detect=1` the response has a different shape: it only
probes that distro's toolchain caches and returns `{ distro, ...result }`,
with no `revision` and no policy. The probe is read-only and changes no file;
a missing or uninstalled `distro` is a 400 and a failed probe a 502.

### `POST /api/wsl-env/policy`

The request must carry `content-type: application/json` (otherwise 415). The
body is a JSON object: without `action` it merges the submitted policy into
the patch file; `{ action: "reset", expectedRevision }` removes the policy
overrides and restores the shipped defaults. Both requests must carry
`expectedRevision` — the `revision` returned by the last `GET` (or the last
successful `POST`).

- Missing or empty: 400, `{ ok: false, error, code: "POLICY_REVISION_REQUIRED" }`.
- Different from the `revision` on disk: 409,
  `{ ok: false, error, code: "POLICY_CONFLICT", revision }`. The file changed
  after it was read (the Host, another tab or a hand edit); nothing is
  written, and the `revision` in the response is the current on-disk value.
  The client should `GET` again, merge and retry rather than overwrite with
  its stale copy.
- Success: `{ ok: true, revision, ...policy }`, where `revision` is the new
  value and is the `expectedRevision` of the next save.

The write is atomic (a temporary file is renamed into place) and retries with
exponential backoff when Windows holds the file for a moment. Comparing the
`revision` and renaming are not one atomic step: a Host write to the same
file within those few milliseconds can still be overwritten.

## Session and workspace modes

`./session-modes` provides the `sessionModes` service; `./session-modes-route`
registers the two routes below. Both are served over the host's authenticated
connection channel, and every response carries `cache-control: no-store`.

### `GET /api/wsl-env/session-modes`

Success returns `{ ok: true, ...snapshot }` (`version` is currently `1`). The
snapshot is built from the workspace registry, the session list/headers,
migration status and the conversion audit; it does not read every session's
full log.

- `revision`: a SHA-256 over `officialBundleAvailable`, `autoRepair`,
  `policyAvailable`, `repairSeam`, `workspaces` and `sessions`; `generatedAt`
  is not part of it, so `revision` can stay unchanged when only the time
  changes. `generatedAt` is when the snapshot was produced.
- `officialBundleAvailable`: whether the official Execution Host bundle is
  available (it decides whether the B target is available).
- `autoRepair`: the effective `wsl-session-modes.repairLegacySessions` value.
- `policyAvailable`: whether the `wslAccessPolicy` service (provided by
  `auto-preset`) is readable; when false, the snapshot does not promise
  A/host repairs that need the access policy.
- `repairSeam`: `{ state, reason }`, with `state` `active`, `inactive` or
  `unknown`; this is host-process seam state the standalone doctor CLI cannot
  see.
- `workspaces`: an array of `{ workspaceId, title, mode, tags, migration:
  { state, reason? }, sessionCount }`. `mode` is `wsl-a`, `wsl-b`, `windows`,
  `mixed` or `unknown`; `tags` is a subset of `multi-directory`,
  `windows-access`, `wsl-on-windows`, `bundle-unavailable`;
  `migration.state` is a migration journal state or
  `not-needed`/`no-record`/`not-applicable`.
- `sessions`: an array of `{ sessionId, workspaceId?, workspaceMode?,
  workspaceMigration?, type, preset?, mismatch, repair }`. `type` is `wsl-b`,
  `wsl-a`, `legacy-wsl-a`, `legacy-wsl-b`, `invalid`, `windows-access`,
  `wsl-on-windows`, `windows`, `other` or `unknown`; `preset` is the
  recorded/effective preset; `mismatch` means an A session in a B workspace or
  a B session in an A workspace (a marker only; it never triggers conversion).
- `repair`: `{ needed, target?, targetAvailable, state, from?, at?, reason? }`.
  `target` is `wsl-a`, `wsl-b` or `host`; `targetAvailable` is the current
  availability of the target preset (resolvable, and for B the official
  bundle available) for `pending`/`failed` states; for `converted` it is a
  synthesized `true` derived from the converted audit entry, reflecting
  conversion-time availability and not rechecked (it stays `true` even if the
  target later disappears); it is not stored in the audit; for `none` it is
  `false`; `state` is `none`, `pending`, `converted` or `failed` (the
  type declaration also allows `running`, but neither the snapshot nor the
  repair response currently returns it; an in-flight repair is tracked
  separately by the client). The snapshot derives these states from the final
  classification and the conversion audit. `from` is the preset recorded in
  the header, `at` is the audit timestamp and `reason` is the optional
  recorded/failure reason. The `repair` in a POST response has the same shape.
- A missing service answers 404 and a failed snapshot answers 500; an error
  response is `{ ok: false, error }`.

### `POST /api/wsl-env/session-modes/repair`

The body must be a JSON object (`application/json`) whose `sessionId` is a
non-empty string; otherwise the route answers 400. The service resolves the
session through the real resolution path (the same path as opening the
session), then derives the result from the final classification and audit.

Success answers 200: `{ ok: true, repaired, type, repair, reason? }`.

- `repaired` is a boolean; the current implementation always returns `true`
  on success (whether an event was appended or the session needed no repair).
  Use `repair.state` and `type` to see whether a conversion happened.
- `type` is the final classification and `repair` has the snapshot shape; when
  `repair.reason` exists, the top-level `reason` mirrors the same value
  (optional).
- Statuses and error shapes: an error response is normally
  `{ ok: false, error }`; a session-repair error raised through
  `SessionModeRepairError` also carries a stable `code`. 400: the body is not
  a JSON object with a non-empty `sessionId`. 404: the service is unavailable,
  or `SESSION_NOT_FOUND` (the resolver reports `session/not-found`). 409:
  `RUNNING` (the session has an open turn). 503: the service lacks
  `repairSession`, or one of these stable codes: `AUTO_REPAIR_DISABLED`
  (`repairLegacySessions: false`), `POLICY_UNAVAILABLE` (`wslAccessPolicy`
  unavailable), `SEAM_UNAVAILABLE` (the repair seam is not installed or
  `resolveAgent` is unavailable), `RESOLVE_FAILED` (resolution failed or
  returned no header), `TARGET_UNAVAILABLE` (the target preset is missing or B
  lacks the official bundle), `REPAIR_FAILED` (no recorded preset, or the
  session still needs repair after resolution). 500: an unexpected error.
  The 400, the service-unavailable 404, the 500 and the 503 for a service
  without `repairSession` carry no stable `code`.
- When a conversion happens, the repair only appends one
  `agent-preset/selected` event through the `session-modes` seam and writes the
  conversion audit
  (`$DSH_HOME/data/dsh-plugin-wsl-env/session-mode-conversions.json`); it does
  not rewrite the header or session log. Automatic repair applies to sessions
  the classifier marks as needing it (from the effective/recorded preset and
  cwd, not only a `standard` header); running turns, unavailable targets and
  custom/other presets are not rewritten. Approved paths keep their existing
  host/A sessions, but a B session on a `windowsWorkspaces` path is repaired
  to the host preset and one on a `wslWindowsWorkspaces` path to A. A valid A/B
  session, even when mismatched with its workspace type, is not converted; the
  snapshot's `mismatch` only marks it. B-placeholder detection matches the
  path suffix layout `...\data\client-ui-exec-host\workspaces\<16-hex>\<name>`
  (any root); a custom
  `remoteWorkspaceStore` outside that layout is outside the contract. See
  [LIMITATIONS.md](LIMITATIONS.md#layer-b-remote-workspaces) for boundaries,
  [MIGRATION.md](MIGRATION.md#layer-b-migration) for the full matrix and
  [DIAGNOSTICS.md](DIAGNOSTICS.md) for diagnosis.
