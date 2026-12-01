# Upstream proposal: a sandbox seam that names the execution world

Status: observed, filing payload drafted; **not filed yet** — filing against
`deepseek-ai/deepseek-harness` is a maintainer action. Found while fixing a live
failure: a distro session's panel reported `sandbox-local: windows-acl workspace
grant failed`, and the mechanism below is confirmed from the source and the
error strings. The exact filing payload (title, body, command) is
[proposal-sandbox-world.md](https://github.com/Big-Dao/dsh-plugin-wsl-env/blob/main/docs/upstream/proposal-sandbox-world.md).

## Summary

`ctx.sandbox.confine(argv, policy)` conflates two independent facts:

1. **where the command's program lives** — the argv is a *host* program (the root
   `subprocess` provider resolved it: host git, a host shell), and
2. **where the policy's workspace lives** — for a session opened on
   `\\wsl.localhost\<distro>\...`, the workspace is a 9P share with no Windows
   security descriptors.

On Windows both cannot hold at once. The win32 chain's only backend is
`dsh-sandbox-windows-acl`: its workspace grant opens the root with
`GetNamedSecurityInfoW`, which answers Win32 1 (`ERROR_INVALID_FUNCTION`) on the
9P share, so `confine` fails as `SANDBOX_PREPARATION_FAILED` before any spawn.
There is no host-side backend that can govern a Windows process over that share,
and the Linux-side `bwrap` profile governs distro processes only.

## Reproduction

1. Open a workspace inside a distro (`\\wsl.localhost\Ubuntu\home\you\proj`) in
   desktop DSH with a WSL-aware provider family mounted (this plugin, or any
   equivalent that swaps `subprocess`/`fs`).
2. Leave the session policy at the default `workspace-write`.
3. Open the session panel. The forge row's `inspectCheckout` →
   `gitIn` → `runGit` chain calls `ctx.sandbox.confine([hostGit, 'rev-parse',
   '--show-toplevel'], policy)` and fails with the message above.
   The worktree service, the terminal controller's agent launches and
   `ptc-runtime` reach the same call with the same policy shape.

The same seam already routes the *distro* commands correctly, all the way from
`wsl-shell`/`wsl-fs`, because those providers own their own confinement and
never ask `ctx.sandbox`.

## Who is affected

Every host-plane consumer that resolves a session's policy and confines a host
program:

| Consumer | Call site | Workspace source |
|---|---|---|
| forge panel Git status | `packages/experimental/client-ui-forge/src/git.ts` (`runGit`) | `ctx.sandboxPolicy.resolve({ session })` |
| worktree service | `packages/experimental/worktree/src/process.ts` | the session's working directory |
| terminal controller | `packages/api/terminal-controller/src/index.ts` (`agentLaunch`) | the session's policy |
| `ptc-runtime` | `packages/ptc-runtime/ptc-runtime-node/src/worker.ts` | the session's policy |

Host sessions are unaffected: their workspace is a drive path and the ACL chain
works.

## What would fix it

Pick one; the first two are seam-level, the third is caller-level.

1. **Expose the world as a fact, and let callers refuse early.**
   `SandboxProvider` gains something like
   `support(workspaceRoot: string): { world: 'host' | 'remote', confineable: boolean, reason?: string }` —
   a synchronous, spawn-free answer. Host-plane consumers can then choose their
   execution world (see 3) or report "not available in this environment" before
   building a git command and throwing a Win32-internals error at the user.

2. **Make `confine` answer the world problem with its own documented code.**
   A `SANDBOX_UNSUPPORTED_WORKSPACE` (or equivalent) alongside
   `SANDBOX_UNAVAILABLE` would let a caller distinguish "no backend on this
   host" from "this workspace is not hosted here" — today both arrive as
   preparation failures and callers cannot route on them.

3. **Callers resolve the session's execution world, not the composition's.**
   The terminal controller's `userLaunch` already does this: it resolves
   `subprocess` from the *agent's* context and builds the launch there. If
   `inspectCheckout`/`runGit` did the same, the git command would be a distro
   program, its confinement would be the WSL `bwrap` profile, and the panel
   would read the real repository instead of the 9P view. This is the option
   that actually restores the feature; 1 and 2 only make the failure legible.

## What this plugin does today

The plugin takes over `ctx.sandbox` (`lib/sandbox-provider.js`) and splits by
the policy's workspace: a host root goes to the shipped `LocalSandboxProvider`
unchanged, and a distro UNC root gets the distro-side `bwrap` profile, which
the root `subprocess` row launches inside the distro
(`lib/sandbox-route.js`, `lib/sandbox-exec.js`). That restores the git-shaped
callers — the forge panel's status and diff snapshots, the worktree service —
and it does so inside the sandbox rather than around it:

- the program is normalized into distro coordinates (`git` for any git
  executable, an absolute Linux path otherwise);
- a program that only the host can run (`powershell.exe`) is refused with
  `SANDBOX_UNAVAILABLE`, because no backend can confine it around the 9P share;
- a git snapshot's private index/object store — created under the host temp
  root — is inserted into the profile as `--bind`s at spawn time, so the
  confined git can write its own scratch without a blanket temp grant;
- a caller that asks for a live stream (`stdio` `"pipe"`/`"inherit"`) takes the
  one-shot `wsl.exe --exec` path, paying ~230 ms of startup per command.

## What is still missing

1. **The callers still resolve the composition's world, not the session's.**
   The plugin's routing works because this composition happens to swap
   `subprocess` for the WSL provider. A core seam (proposal 1/3 above) would
   make that explicit and would let the *terminal controller* serve agent
   terminals from the session's shell instead of sending a host shell the plugin
   must refuse.
2. **Streaming.** A confined git call needs only collected output, which the
   agent serves. A consumer that wants a live pipe over a distro workspace has
   no confined streaming path; today it gets the slow one-shot route.
3. **A world-aware answer on the seam.** `SandboxProvider` cannot currently say
   "this workspace is not hosted here" without going through an unreachable
   runner; a documented `SANDBOX_UNSUPPORTED_WORKSPACE`-style code (proposal 2)
   would let any caller degrade before it builds a command.

See [`LIMITATIONS.md`](LIMITATIONS.md#the-sandbox) for the plugin's side of the
boundary, and [`UPSTREAM-SERVICE-SWAP.md`](UPSTREAM-SERVICE-SWAP.md) for the
separate same-name service swap limitation.
