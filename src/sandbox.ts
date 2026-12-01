/**
 * The Linux-side confinement this plugin applies to commands that run inside a
 * distro.
 *
 * ## Why the executor wraps its own argv
 *
 * DSH's local sandbox provider selects its runner chain by `process.platform`.
 * This harness process is Windows, so it selects the windows-acl runner — and
 * that runner's restricted, low-integrity token **cannot reach WSL at all**
 * (`wsl.exe` fails with `Wsl/E_ACCESSDENIED`). The confinement that governs a
 * distro command therefore has to be *built* on the host and *executed* inside
 * the distro, which is what this module produces: an argv whose program is
 * `bwrap`, handed to `wsl.exe --exec` like any other distro command.
 *
 * The shell tool is the reason this class is consumed directly: `dsh-tool-bash`
 * reads `ctx.shell.sandboxMode` (the executor's capability fact) plus
 * `ctx.sandboxPolicy`, and never asks `ctx.sandbox` for anything. The root
 * `ctx.sandbox` service is a different surface — the host-plane consumers that
 * DO ask it (`client-ui-forge`'s Git status, the worktree service, the terminal
 * controller, `ptc-runtime`) resolve their policy from the session's workspace,
 * which for a distro session is a `\\wsl.localhost\...` UNC identity. That is
 * what `lib/sandbox-provider.js` serves: it routes a distro root here and every
 * other root to the shipped `LocalSandboxProvider`. Both surfaces use this one
 * profile, so a command is confined identically whichever plane started it.
 *
 * ## Fidelity to the upstream Linux rung
 *
 * The profile arguments, the denial dialect and the runner-failure rules mirror
 * `@deepseek-ai/dsh-sandbox-local`'s `bwrap` rung, so a denial reads the same to
 * the tool layer whether the command ran on a Linux host or inside a distro.
 * The one deliberate difference is the core's `partial` enforcement: see
 * `lib/sandbox-core.js` for what it reports and why.
 *
 * The class itself lives in `lib/sandbox-core.js`, free of DSH peers — this
 * module is the shipped binding that hands it the peer's `SandboxUnavailableError`,
 * so `instanceof` consumers keep matching the class their composition knows.
 *
 * This is a TypeScript source built to `lib/sandbox.js`; edit THIS file and run
 * `pnpm run build` — the artifact under `lib/` is generated, and `pnpm test`
 * fails when it drifts.
 *
 * @module dsh-plugin-wsl-env/sandbox
 */

import { SandboxUnavailableError } from "@deepseek-ai/dsh-sandbox";
import { createSandboxCore } from "./sandbox-core.js";

/**
 * The confinement over WSL: the probe-then-confine class bound to the peer's
 * failure type. See the core module for the probe policy and the profile.
 */
export const WslSandbox = createSandboxCore({ SandboxUnavailableError });

export default WslSandbox;
