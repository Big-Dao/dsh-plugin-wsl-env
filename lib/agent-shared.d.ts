/**
 * The per-distro resident agent shared by every provider in this process.
 *
 * Extracted from `lib/index.js` so modules the index does not import back
 * (`shell-env`, future consumers) can use the same peer without a cycle: the
 * shell executor's commands, the filesystem's in-distro side work and the
 * port snapshot all queue on ONE agent per distro, and the per-distro startup
 * cost is paid once per process.
 *
 * One instance per `(wslPath, distro)` for the life of the process, and never a
 * second for that pair: every holder (the executor, the filesystem provider,
 * the picker, the git and search handles, the doctor) addresses the same
 * object, so the state a diagnosis reads is the state the file operations run
 * on. The transport is part of the key because a row with a custom `wslPath`
 * must not keep talking through the default executable. The instance owns
 * its own recovery — one rebuild per death, then a bounded revival — and this
 * module does not second-guess it by swapping in a fresh one, which used to
 * reset that budget at the first death and, at the same time, retire the
 * native entry for good.
 *
 * The ENTRY is chosen per start, not per process: the native binary when the
 * backend allows it and it comes up, the shell script otherwise. The native
 * entry is demoted only on evidence that it is the one at fault — it failed
 * a start and the shell entry then started on the same distro — and only for
 * a while, after which it is tried again.
 *
 * This is a TypeScript source built to `lib/agent-shared.js`; edit THIS file
 * and run `pnpm run build` — the artifact under `lib/` is generated, and
 * `pnpm test` fails when it drifts.
 *
 * @module dsh-plugin-wsl-env/agent-shared
 */
import { WslAgent } from "./agent.js";
/** The native-entry policy is shared with the session runtime; keep this API. */
export { NATIVE_DEMOTION_MS, freshNativeVerdict, nativeEntryAllowed, recordStart } from "./native-verdict.js";
export type { NativeVerdict } from "./native-verdict.js";
/** The agent script as a host-side path, for factories that need both spellings. */
export declare const agentScriptPath: string;
/** The sha256 of the shipped agent script; every resident verifies its HELLO against it. */
export declare const agentScriptDigest: string;
/**
 * The shared agent for one distro and transport: created on first use, and the
 * same instance on every call after that — through deaths, revivals and a
 * change of entry. Its own lifecycle is the recovery; a caller that finds it
 * unavailable (`status().state === "dead"`) falls back for that call.
 *
 * The transport is part of the identity: a row pointed at a custom `wslPath`
 * must not keep talking through the default executable, and a native entry
 * staged through one transport cannot be assumed reachable through another.
 *
 * @param distro - the distro name.
 * @param wslPath - the `wsl.exe` path the row configured.
 * @returns the shared agent.
 */
export declare function sharedAgent(distro: string, wslPath?: string): WslAgent;
/**
 * Why the shared resident is not on the native entry though the backend asks
 * for it, for a diagnosis: the entry is demoted, or it just failed a start.
 * Undefined when neither is the case.
 *
 * @param distro - the distro name.
 * @param wslPath - the transport the row configured.
 * @returns the reason, or undefined.
 */
export declare function sharedAgentNativeNote(distro: string, wslPath?: string): string | undefined;
/**
 * Forget every shared agent and every native verdict; tests only.
 */
export declare function resetSharedAgents(): void;
