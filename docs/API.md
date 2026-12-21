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
| `./client` | — (no importable surface) | the browser half the harness's web client loader serves for the bare-name row (bundled from `client/` to `client.js` by `pnpm run build`): sidebar status panel, host-mode reminder banner, and access-mode prompt |
| `./fs` | `WslFileSystem` | the filesystem provider over the distro (`ctx.fs`) |
| `./index` | `WslShellExecutor`, `WslFileSystem`, `doctorReport`, `effectiveMaskWindowsDrive`, … | the composition root's full named surface — the integration API (`doctorReport` for tooling that wants the doctor's versioned report) |
| `./fs-routing` | `WslRoutingFileSystem` | the root-plane coordinate router |
| `./wsl` | `defaultShell`, `listDistros`, `shellArgs`, `wslTerminalArgv`, … | the `wsl.exe` interop primitives |
| `./agent` | `WslAgent` | the resident-agent transport |
| `./subprocess` | `WslSubprocessRuntime` | the terminal/subprocess runtime |
| `./preflight` | the `wsl-preflight` row | session-start advisories (and once at plugin load with `startup: true`) |
| `./cwd-prompt` | the `wsl-cwd-prompt` row | rewrites the runtime context's working directory to the distro's POSIX form |
| `./environment-wsl` | the `environment-wsl` row (optional `ctx.execHosts` provider) | registers one WSL distro on official `ctx.execHosts`, running `@deepseek-ai/dsh-exec-host/daemon.js` under protocol 1.0 inside distro-side `bwrap` and optional systemd user scope (supports explicit/auto `ripgrepPath`, `killGraceMs`, `denyReads`, `socketIsolation`, `interopVisibility`, and managed Node bootstrap via `bootstrapNode`/`nodeSource`) |
| `./environment-wsl-config` | the `environment-wsl-config` row (optional discovery provider) | discovers WSL distros via `wsl.exe -l -q` and lazily registers `wsl-<distro>` environment handles without displacing explicit `environment-wsl` rows (forwards `ripgrepPath`, `killGraceMs`, `denyReads`, `socketIsolation`, `interopVisibility`, and managed Node bootstrap) |
| `./file-reference-wsl` | the `file-reference-wsl` row | replaces the default `file-reference-local` row: host workspaces keep the upstream local provider, WSL workspaces search through the resident agent via routed `ctx.fs`, with the same bounded index and ranking rules |
| `./wsl-doctor-tool` | the `wsl-doctor-tool` row | the `wsl_doctor` model tool: in-process diagnosis with scoping (`depth`, `section`) |
| `./wsl-doctor-command` | the `wsl-doctor-command` row | the `/wsl-doctor` UI command: spawns the standalone doctor CLI, renders detached from model history |
| `./status` | the `wsl-status` row | the sidebar panel's route over `/api`: installed distros, one distro's quick doctor, `?distro=<name>&full=1` for full read-only diagnosis, and an explicit `POST` for `--fix-owned` plugin-state repair; the last result persists across reloads and running distros' stored results refresh in the background; `DELETE` clears one stored result (`?distro=<name>`) or every result without probing a distro |
| `./plugin-update` | the `wsl-plugin-update` row | the panel's version and upgrade route over `/api`: installed/running plugin versions, the newest installable stable release and its compatibility, and the confirmed one-click `updateBundle` action |
| `./policy-route` | the `wsl-policy` row | the panel's security and cache policy route over `/api`: reads and non-destructively updates the active profile's `cordis.patch.yml` (`writableRoots`, `denyReads`, sandbox posture) and probes distro toolchain caches on request |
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
`@deepseek-ai/dsh-exec-host`, first published with DSH `0.3.0-alpha.1`, so
those rows require DSH `>= 0.3.0-rc.4` (the manifest's peer floor stays
aligned with `engines.dsh`). When a distro has no compatible Node, the provider
installs the execution-host release's pinned Node 24.22.3 into
`~/.cache/dsh-wsl/environment/node/`; set `bootstrapNode: false` to require the
distro's own binary. [`examples/exec-host-wsl.cordis.patch.yml`](../examples/exec-host-wsl.cordis.patch.yml)
adds the official New Session host option over these providers.

Stability: tool names and error codes are API (docs/MIGRATION.md); the
runtime rows' config keys are documented in docs/CONFIGURATION.md.
