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

import { createHash } from "node:crypto";
import { spawn } from "node:child_process";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { toLinuxPath } from "./paths.js";
import { agentLeaseEnv, pinnedWindowsEnv, WslAgent, type WslAgentPrepared } from "./agent.js";
import { configuredAgentBackend, ensureNativeBackend } from "./native-agent.js";
import { freshNativeVerdict, nativeEntryAllowed, recordStart, type NativeVerdict } from "./native-verdict.js";

/** The native-entry policy is shared with the session runtime; keep this API. */
export { NATIVE_DEMOTION_MS, freshNativeVerdict, nativeEntryAllowed, recordStart } from "./native-verdict.js";
export type { NativeVerdict } from "./native-verdict.js";

const AGENT_SCRIPT_PATH = fileURLToPath(new URL("../agent/wsl-agent.sh", import.meta.url));
// The script the distro reads must be byte-identical to the copy this package
// shipped: the deployed layout reads it from the /mnt/c mirror, and the
// handshake digest is what catches a stale or half-synced runtime copy.
// Both resident factories (plain and confined) pin it.
const AGENT_SCRIPT_DIGEST = createHash("sha256").update(readFileSync(AGENT_SCRIPT_PATH)).digest("hex");
const sharedAgents = new Map<string, WslAgent>();
/**
 * Each `(wslPath, distro)`'s verdict on its native entry, created on its first
 * report. Keyed exactly as {@link sharedAgents}: a binary staged through one
 * transport cannot be assumed reachable through another, so a failure on one
 * must not demote the other's entry.
 */
const nativeVerdicts = new Map<string, NativeVerdict>();

/** The agent script as a host-side path, for factories that need both spellings. */
export const agentScriptPath = AGENT_SCRIPT_PATH;

/** The sha256 of the shipped agent script; every resident verifies its HELLO against it. */
export const agentScriptDigest = AGENT_SCRIPT_DIGEST;

/**
 * The verdict key: the transport and distro, the same pair `sharedAgent`
 * keys its instances by.
 *
 * @param distro - the distro the resident serves.
 * @param wslPath - the transport the row configured.
 * @returns the cache key.
 */
const verdictKey = (distro: string, wslPath: string): string => `${wslPath}\u0000${distro}`;

/**
 * The `(transport, distro)` verdict.
 *
 * @param distro - the distro the resident serves.
 * @param wslPath - the transport the row configured.
 * @returns the verdict, created on first use.
 */
function verdictOf(distro: string, wslPath: string): NativeVerdict {
  const key = verdictKey(distro, wslPath);
  let verdict = nativeVerdicts.get(key);
  if (verdict === undefined) nativeVerdicts.set(key, (verdict = freshNativeVerdict()));
  return verdict;
}

/**
 * The entry one start of the shared resident uses: the native binary when the
 * backend allows it, the verdict permits it and its preparation succeeds;
 * nothing (the instance's own shell entry) otherwise.
 *
 * @param distro - the distro the resident serves.
 * @param wslPath - the transport the row configured.
 * @returns the native entry, or undefined for the shell entry.
 */
async function prepareSharedEntry(distro: string, wslPath: string): Promise<WslAgentPrepared | undefined> {
  if (configuredAgentBackend() === "shell") return undefined;
  // Not allowed means one of two things: the native entry just failed — this
  // start finds out whether the distro is the problem or the binary is, by
  // running the shell entry instead — or it is demoted.
  if (!nativeEntryAllowed(verdictOf(distro, wslPath), Date.now())) return undefined;
  const prepared = await ensureNativeBackend({ wslPath, distro, source: process.env.DSH_WSL_AGENT_NATIVE ?? "" });
  if (prepared === undefined) return undefined;
  return {
    scriptPath: prepared.path,
    expectedDigest: prepared.digest,
    signalable: false,
    serialRequests: false,
    spawnTransport: ({ wslPath, distro: target, argvPrefix, leaseMs }) =>
      spawn(wslPath, ["-d", target, "--exec", ...argvPrefix, prepared.path], {
        stdio: ["pipe", "pipe", "pipe"],
        windowsHide: true,
        env: agentLeaseEnv(pinnedWindowsEnv(process.env), leaseMs),
      }),
  };
}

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
export function sharedAgent(distro: string, wslPath = "wsl.exe"): WslAgent {
  const key = `${wslPath}\u0000${distro}`;
  let agent = sharedAgents.get(key);
  if (agent === undefined) {
    agent = new WslAgent({
      distro,
      wslPath,
      scriptPath: toLinuxPath(AGENT_SCRIPT_PATH),
      expectedDigest: AGENT_SCRIPT_DIGEST,
      prepare: () => prepareSharedEntry(distro, wslPath),
      onStart: (outcome) => recordStart(verdictOf(distro, wslPath), outcome, Date.now()),
    });
    sharedAgents.set(key, agent);
  }
  return agent;
}

/**
 * Why the shared resident is not on the native entry though the backend asks
 * for it, for a diagnosis: the entry is demoted, or it just failed a start.
 * Undefined when neither is the case.
 *
 * @param distro - the distro name.
 * @param wslPath - the transport the row configured.
 * @returns the reason, or undefined.
 */
export function sharedAgentNativeNote(distro: string, wslPath = "wsl.exe"): string | undefined {
  const verdict = nativeVerdicts.get(verdictKey(distro, wslPath));
  if (verdict === undefined) return undefined;
  if (verdict.demotedUntil > Date.now()) {
    return `the native agent failed to start on this distro while the shell agent started, so reads run on the shell agent; it is tried again in ${Math.ceil((verdict.demotedUntil - Date.now()) / 1000)}s`;
  }
  if (verdict.suspect) return "the native agent failed its last start on this distro; the shell agent is tried next";
  return undefined;
}

/**
 * Forget every shared agent and every native verdict; tests only.
 */
export function resetSharedAgents(): void {
  sharedAgents.clear();
  nativeVerdicts.clear();
}
