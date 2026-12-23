/**
 * Listening-port visibility for the distro, the Remote-WSL port-forwarding
 * parity row's DSH-side half.
 *
 * There is no DSH channel that streams live facts to the model; the sanctioned
 * one is the managed `DSH_*` namespace (`ctx.shellEnv`), whose `resolve` is
 * SYNCHRONOUS. So the snapshot is refreshed on a timer and served stale-but-
 * recent: `DSH_WSL_PORTS` names the ports with a listener inside the distro,
 * at most `refreshMs` old. A dev server the model starts shows up on the next
 * refresh, which is the granularity that matters at conversational pace.
 *
 * The scan reads `/proc/net/tcp` and `/proc/net/tcp6` directly — no `ss`, no
 * `netstat`, nothing to install — and keeps sockets in state `0A` (LISTEN).
 * Pure parser, unit-testable without a distro.
 *
 * This is a TypeScript source built to `lib/ports.js`; edit THIS file and run
 * `pnpm run build` — the artifact under `lib/` is generated, and `pnpm test`
 * fails when it drifts.
 *
 * @module dsh-plugin-wsl-env/ports
 */

import type { AgentExecRunner } from "./agent-exec.js";

/**
 * Parse one `/proc/net/tcp{,6}` body into listening ports.
 *
 * @param text - the file's content.
 * @returns deduplicated listening ports, ascending.
 */
export function parseListeningPorts(text: string): number[] {
  const ports = new Set<number>();
  for (const line of text.split("\n").slice(1)) {
    const columns = line.trim().split(/\s+/);
    // sl, local_address, rem_address, st, ... — st 0A is LISTEN.
    const localAddress = columns[1];
    if (columns.length < 4 || localAddress === undefined || columns[3] !== "0A") continue;
    const portHex = localAddress.split(":")[1];
    if (portHex === undefined) continue;
    const port = Number.parseInt(portHex, 16);
    if (Number.isFinite(port) && port > 0) ports.add(port);
  }
  return [...ports].sort((a, b) => a - b);
}

/**
 * The shell script that prints both proc files' contents. Each file is read
 * independently: a kernel built without IPv6 has no `/proc/net/tcp6`, and an
 * unconditional `cat` of both files would exit non-zero after printing
 * `/proc/net/tcp`, making the caller discard every IPv4 listener. Per-file
 * read errors are tolerated; the script exits non-zero only when neither file
 * could be read, so the caller can still distinguish "no ports" from "scan
 * failed".
 *
 * @returns the `sh -c` body.
 */
export function procNetScript(): string {
  return [
    "seen=0",
    "if [ -r /proc/net/tcp ]; then cat /proc/net/tcp 2>/dev/null && seen=1; fi",
    "if [ -r /proc/net/tcp6 ]; then cat /proc/net/tcp6 2>/dev/null && seen=1; fi",
    "[ \"$seen\" = 1 ]",
  ].join("\n");
}

/** Capture ceiling for the `/proc/net` survey; the file is kilobytes, the cap is a transport guard. */
const PORTS_OUTPUT_CAP_BYTES = 1_000_000;

/**
 * Snapshot the distro's listening ports through the agent.
 *
 * @param runner - the {@link WslAgent}-like runner.
 * @param timeoutMs - the exec budget.
 * @returns listening ports, ascending; undefined when the scan could not
 *   answer (agent out, non-zero exit), so a caller can keep the last snapshot.
 */
export async function scanListeningPorts(runner: AgentExecRunner, timeoutMs = 10000): Promise<number[] | undefined> {
  try {
    const result = await runner.exec({
      cwd: "/",
      argv: ["sh", "-c", procNetScript(), "ports"],
      timeoutMs,
      maxOutputBytes: PORTS_OUTPUT_CAP_BYTES,
      // Passive snapshots must not extend the shared resident's idle timer.
      touchIdle: false,
    });
    if (result.exitCode !== 0) return undefined;
    return parseListeningPorts(result.stdout.toString("utf8"));
  } catch {
    return undefined;
  }
}

/**
 * Snapshot the distro's listening ports, collapsing a failed scan to an empty
 * list. New callers that must distinguish "none listening" from "the scan
 * failed" should use {@linkcode scanListeningPorts}; this wrapper exists for
 * the probe/test shape that only needs the list.
 *
 * @param runner - the agent-like runner.
 * @param timeoutMs - the exec budget.
 * @returns listening ports, ascending; [] on a failed scan.
 */
export async function listeningPorts(runner: AgentExecRunner, timeoutMs = 10000): Promise<number[]> {
  return (await scanListeningPorts(runner, timeoutMs)) ?? [];
}
