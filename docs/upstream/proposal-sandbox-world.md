# Submission payload: let sandbox consumers resolve the session's execution world

Status: **not filed**. Filing against `deepseek-ai/deepseek-harness` is a
maintainer action. Observed on the desktop `0.2.3-alpha.3` line with this
plugin (`dsh-plugin-wsl-env` 0.31.0) in the desktop profile; the mechanism is
confirmed from the source and from the error strings below.

- Repository: `deepseek-ai/deepseek-harness`
- Title: `Proposal: let sandbox consumers resolve the Session's execution world`
- Suggested labels: `enhancement`, `area:sandbox` (adjust to the repository's
  current labels)

Command (from a checkout of this repository, with `gh` authenticated):

```bash
gh issue create --repo deepseek-ai/deepseek-harness \
  --title "Proposal: let sandbox consumers resolve the Session's execution world" \
  --body-file docs/upstream/proposal-sandbox-world.md
```

---

## Body

### Problem

`ctx.sandbox.confine(argv, policy)` receives two facts that come from different
execution worlds, and on Windows they cannot both hold:

1. **the command** is a *host* program — the root `subprocess` provider resolved
   it (host `git`, a host shell);
2. **the policy's workspace** belongs to a Session opened inside a WSL distro —
   `\\wsl.localhost\<distro>\...`, a 9P share that has no Windows security
   descriptors.

Every host-plane consumer that does
`ctx.sandboxPolicy.resolve({ session })` → `ctx.sandbox.confine(...)` therefore
fails on a distro workspace. Today the failure is a `SANDBOX_PREPARATION_FAILED`
carrying Win32 internals:

```
sandbox-local: windows-acl workspace grant failed: Win32Error: GetNamedSecurityInfoW failed (Win32 1):
\\wsl.localhost\ubuntu\home\<you>\<proj>. The command did not run; check that the current user can
change permissions on the workspace and temp directories, or run with danger-full-access.
```

`GetNamedSecurityInfoW` → Win32 1 is `ERROR_INVALID_FUNCTION`: the 9P provider
does not implement security descriptors. No host-side backend can fix it — the
win32 chain's only rung is `dsh-sandbox-windows-acl`, whose write grant is an
NTFS ACL, and the Linux-side `bwrap` profile governs **distro** processes only.

### Reproduction

1. Desktop DSH with a WSL-aware provider family mounted (any plugin that swaps
   `subprocess`/`fs` for the distro). Open a workspace inside a distro.
2. Leave the Session policy at `workspace-write`.
3. Open the Session panel. The forge panel's `inspectCheckout` → `gitIn` →
   `runGit` chain calls `ctx.sandbox.confine([hostGit, 'rev-parse',
   '--show-toplevel'], policy)` and fails with the message above; the panel
   reports that it could not read the repository.

### Affected call sites (`0.2.3-alpha.3` sources)

| Consumer | Call site | Workspace source |
|---|---|---|
| forge panel Git status | `packages/experimental/client-ui-forge/src/git.ts:254` (via `gitIn`, `:199`) | `ctx.sandboxPolicy.resolve({ session })` |
| worktree service | `packages/experimental/worktree/src/process.ts:151` | the Session's working directory |
| terminal controller, agent terminals | `packages/api/terminal-controller/src/index.ts:452` (via `confine`, `:500`) | the Session's policy |
| `ptc-runtime` worker | `packages/ptc-runtime/ptc-runtime-node/src/worker.ts:306` | the Session's policy |

Host Sessions are unaffected (drive-letter workspace, ACL chain works). The
terminal controller's **user** terminals already do the right thing: they never
call `confine`, and they take their execution world from the Session
(`userLaunch`).

### What an adapter can do today, and where it stops

The WSL plugin now takes over `ctx.sandbox`: a host workspace delegates to the
shipped `LocalSandboxProvider` unchanged; a distro root gets the distro-side
`bwrap` profile, which the root `subprocess` provider launches inside the distro
(program normalized: a git executable → the distro's `git`; an absolute Linux
path kept; a git snapshot's Windows-temp scratch bound into the profile from the
spawn's `GIT_*` environment). That restores the git-shaped consumers.

It stops where the command is genuinely host-only:

- `powershell.exe` (and anything else that only runs on Windows) must be
  refused with a named limitation, because no backend can confine it over 9P;
- a live stream (`stdio: "pipe"`/`"inherit"`) takes a one-shot `wsl.exe` launch;
- a separate control channel (`stdio.control: "pipe"`, e.g. `ptc-runtime`'s
  worker protocol) cannot cross `wsl.exe` at all and is refused;
- the terminal controller's agent terminals still request the composition's
  host shell, so the adapter can only refuse them.

### Proposal

1. **Let a consumer ask the world before it builds a command.** A synchronous,
   spawn-free query on the provider, e.g.
   `support(workspaceRoot): { world: 'host' | 'remote', confineable: boolean, reason?: string }`.
   A host-plane consumer can then choose its execution world or report
   "not available in this environment" instead of surfacing Win32 internals.
2. **Give the world problem its own code.** `SANDBOX_UNSUPPORTED_WORKSPACE`
   alongside `SANDBOX_UNAVAILABLE` and the `SANDBOX_PREPARATION_ERROR_CODES`
   would let a caller distinguish "no backend on this host" from "this workspace
   is not hosted here" — today both arrive as preparation failures.
3. **Make the callers resolve the Session's execution world** (the real fix).
   `userLaunch` already resolves `agent.ctx.get('subprocess')` and never asks the
   composition's sandbox. The agent-facing paths need the same: shell discovery
   and `terminalEnvironment()` have no Session/working-directory input today,
   so the controller always sees the composition's `wsl.exe` profile; a Session-
   or cwd-aware resolution would hand it a distro shell, which the distro-side
   provider can then confine normally. For `runGit`/`inspectCheckout`, resolving
   the executable and confinement from the Session's own world would remove the
   host-program-over-9P case entirely.

(1) and (2) only make the failure legible; (3) is what restores the features for
remote/distro/SSH-style workspaces. They compose: (2) is what lets (3) fail
softly when no world is available.

### Compatibility

- New optional provider method and a new error code: additive for hosts and
  third-party providers that do not implement them.
- (3) changes behavior only for Sessions whose world differs from the
  composition's (distro/remote); host Sessions keep the current code path.

### References

- Full record, plugin side, and the current takeover:
  `docs/UPSTREAM-SANDBOX-WORLD.md` in `Big-Dao/dsh-plugin-wsl-env`.
- Related, same class: `docs/upstream/issue-unc-validation.md` (the file
  toolchain's `GetFileSecurityW` failure on the same 9P share) and
  `docs/upstream/proposal-service-swap.md` (the same-name provider swap this
  plugin relies on).
