/**
 * Confined residents: one long-lived agent per (distro, policy) pair, running
 * its WHOLE lifetime inside the bwrap profile that policy asks for — so every
 * filesystem op it performs is enforced by the kernel's mount table, not just
 * by the host-side check that chose it.
 *
 * This is stage two of the substrate's enforcement story. Stage one routed
 * every op through the plain agent with the policy check deciding what may
 * pass; stage two routes *mutations* to a confined resident whose view of the
 * filesystem already matches the granted rights, so a bug in the check cannot
 * become a write outside the workspace — the kernel refuses it.
 *
 * Keying is the whole design: the profile is fixed for an agent's lifetime,
 * so a change in the policy (the Permissions selector, a session move) simply
 * addresses a different key, and the previous resident retires through its own
 * idle timer. Escalated writes (`danger-full-access`) keep addressing the
 * plain agent, which is what an approved escalation means.
 *
 * The entry inside the profile follows `agentBackend` per start (like the
 * shared reader): the native static-musl binary copied and digest-verified by
 * `ensureNativeBackend` when `auto`/`native` allows it and this profile's
 * mount table does not hide its path, and the POSIX shell script otherwise
 * (`shell`, `auto` after a native prepare/start failure, or a profile mask
 * over the native cache). Both entries run under the exact same `bwrap`
 * `argvPrefix`, so switching backends never changes the kernel fence.
 *
 * The prefix it hands the transport is a whole command — program, profile, `--` —
 * assembled by the peer-free `lib/bwrap.js`, which both confinement sites share.
 * That import is why this module needs no DSH peer either: a bare checkout can
 * construct the factory and assert the command it produces, which is what
 * `test/agent.test.mjs` does. It used to import the sandbox's own profile
 * builder and assemble the prefix itself, missing the program; the probe inlined
 * a third copy, so nothing compared production's command with a working one and
 * every confined mutation failed the resident's handshake.
 *
 * This is a TypeScript source built to `lib/agent-confined.js`; edit THIS file
 * and run `pnpm run build` — the artifact under `lib/` is generated, and
 * `pnpm test` fails when it drifts.
 *
 * @module dsh-plugin-wsl-env/agent-confined
 */
import { spawn } from "node:child_process";
import { basename, dirname } from "node:path";
import { AGENT_PRIVATE_RUN_DIR, AGENT_READONLY_PRIVATE_RUN_DIR, bwrapArgvPrefix, type BwrapDenyMasks } from "./bwrap.js";
import { toLinuxPath } from "./paths.js";
import { agentScriptDigest, agentScriptPath } from "./agent-shared.js";
import { agentLeaseEnv, agentRunDirEnv, pinnedWindowsEnv, WslAgent, type WslAgentPrepared } from "./agent.js";
import { NATIVE_AGENT_ENV, configuredAgentBackend, ensureNativeBackend, nativeBackendFailure } from "./native-agent.js";
import { freshNativeVerdict, nativeEntryAllowed, recordStart, type NativeVerdict } from "./native-verdict.js";

const confinedAgents = new Map<string, WslAgent>();


/**
 * The resident's spawn checklist, as one `sh -c` body run in the distro.
 *
 * Steps, in order — the first failing step names itself on stderr and exits 1:
 *
 * - `workspace-root`: the bwrap profile binds the root (`--bind <root>
 *   <root>`) and bwrap refuses a missing bind source, so `mkdir -p` it — on a
 *   freshly imported distro the first write's workspace may not exist yet
 *   (WSL-305).
 * - `workspace-symlink`: the root must be its own physical directory; a
 *   symlinked root would bind its target read-write, widening the grant.
 * - `interpreter`, `base64` and `sha256sum` (shell entry only): the shell
 *   agent's frames and its HELLO digest read through them. The static-musl
 *   native binary embeds its codecs and hashes `/proc/self/exe` itself, so
 *   `native: true` checks only the workspace root steps.
 *
 * The root rides as `$1`, so the body carries no interpolated path — the
 * same body is safe for any (distro, root) pair.
 *
 * @param root - the Linux-spelled workspace root.
 * @param native - true when the checklist verifies a native entry's launch.
 * @returns the `sh -c` body.
 */
export function spawnChecklistScript(root: string, native = false): string {
  const lines = [
    // Refuse a symlinked root BEFORE `mkdir -p` follows it: creating a
    // directory through a symlink would already materialize a path outside
    // the caller's spelling, and a dangling link used to fail as the less
    // precise workspace-root step.
    '[ ! -L "$1" ] || { echo workspace-symlink >&2; exit 1; }',
    'mkdir -p -- "$1" || { echo workspace-root >&2; exit 1; }',
    '[ ! -L "$1" ] || { echo workspace-symlink >&2; exit 1; }',
    // A symlinked root would bind its target read-write, widening the grant
    // to wherever the link points — the same physical-path rule the extra
    // writable roots follow.
    'p=$(cd -- "$1" 2>/dev/null && pwd -P) || { echo workspace-root >&2; exit 1; }',
    '[ "$p" = "$1" ] || { echo workspace-symlink >&2; exit 1; }',
  ];
  if (!native) {
    lines.push(
      "command -v sh >/dev/null || { echo interpreter >&2; exit 1; }",
      "command -v base64 >/dev/null || { echo base64 >&2; exit 1; }",
      "command -v sha256sum >/dev/null || { echo sha256sum >&2; exit 1; }",
    );
  }
  return lines.join("\n");
}

/**
 * Run the spawn checklist in the distro: one `wsl.exe --exec sh -c` round
 * trip, the workspace root as `$1`. Resolves when every step passes;
 * rejects with the named failing step when one does not — the resident
 * would exit during its handshake with a bare code 1 and no hint (WSL-305),
 * and a name beats a code.
 *
 * @param options - the transport, distro, root, native flag and injectable run.
 * @returns resolves when the checklist passes.
 */
export async function runSpawnChecklist({ wslPath, distro, root, native = false, runFn }: { wslPath: string, distro: string, root: string, native?: boolean, runFn?: (argv: string[]) => Promise<unknown> }): Promise<void> {
  const run = runFn ?? (async (argv: string[]) => {
    const { runCapture } = await import("./wsl.js");
    return runCapture([wslPath, "-d", distro, ...argv]);
  });
  let detail = "";
  try {
    await run(["--exec", "sh", "-c", spawnChecklistScript(root, native), "sh", root]);
  } catch (error) {
    // runCapture rejects on the checklist's non-zero exit with the stderr
    // folded into the message — where the failing step named itself.
    detail = String(error).trim();
  }
  const named = /workspace-root|workspace-symlink|interpreter|base64|sha256sum/.exec(detail)?.[0];
  if (named === "workspace-symlink") {
    throw new Error(`dsh-plugin-wsl-env: the workspace root in ${distro} is a symlink; use the physical directory path (symlinked workspace roots are not supported)`);
  }
  if (named !== undefined) {
    throw new Error(`dsh-plugin-wsl-env: the confined spawn checklist step '${named}' failed in ${distro}`);
  }
  if (detail !== "") {
    throw new Error(`dsh-plugin-wsl-env: the confined spawn checklist could not run in ${distro}: ${detail.slice(0, 200)}`);
  }
}

/**
 * Why this bwrap profile would hide or replace the cached native binary,
 * or undefined when the binary stays reachable inside the profile. The cache
 * lives under `$HOME/.local/lib/dsh-wsl/agent/<sha>/`, which ordinary profiles
 * leave visible; a custom `maskWindowsDrive` with `/mnt` home or an operator's
 * `denyReads` mask over `$HOME` / `~/.local` would hide it from the resident.
 *
 * @param path - the native binary's Linux path.
 * @param profile - the profile's interop and deny mask settings.
 * @returns a human-readable reason when hidden, else undefined.
 */
export function nativeBinaryHiddenReason(path: string, profile: { maskWindowsDrive?: boolean, denyMasks?: BwrapDenyMasks }): string | undefined {
  if (profile.maskWindowsDrive === true && (path === "/mnt" || path.startsWith("/mnt/"))) {
    return "the native binary path lies under /mnt, which interopVisibility masks with an empty tmpfs in this profile";
  }
  const dirs = profile.denyMasks?.dirs ?? [];
  for (const rawDir of dirs) {
    const dir = rawDir.length > 1 && rawDir.endsWith("/") ? rawDir.slice(0, -1) : rawDir;
    if (dir === "/" || path === dir || path.startsWith(`${dir}/`)) {
      return `the native binary path is inside denyReads directory ${rawDir}, which this profile masks`;
    }
  }
  const files = profile.denyMasks?.files ?? [];
  if (files.includes(path)) {
    return "the native binary path is listed in denyReads, which this profile shadows with /dev/null";
  }
  return undefined;
}

/** One confinement request. */
interface ConfinedAgentRequest {
  /** The distro to run in. */
  distro: string;
  /** The `wsl.exe` path. */
  wslPath?: string;
  /**
   * The RESOLVED file-effect policy: the profile binds exactly what the mode
   * grants.
   */
  policy: { mode: string, workspaceRoot: string };
  /**
   * Shadow `/mnt` with an empty tmpfs in the resident's profile; part of the
   * cache key, since it changes the mount table the resident lives under.
   */
  maskWindowsDrive?: boolean;
  /**
   * Default TRUE: workspace-write binds the distro's real `/tmp` read-write
   * into the resident's profile, so a write the fence approved lands where
   * every reader reads. `false` restores the ephemeral tmpfs — for tests and
   * probes, not production: a `/tmp` write behind an ephemeral mount reports
   * success into a directory no reader can see, which is the bug this default
   * exists to prevent.
   */
  realTmp?: boolean;
  /**
   * Default TRUE with `realTmp`: bind the real `/dev/shm`, so a file tool's
   * write to the granted temp area is visible to the plain reader. `false`
   * restores the private tmpfs (tests and probes).
   */
  realShm?: boolean;
  /**
   * Extra Linux roots to bind read-write in the resident's profile. The
   * provider resolved, filtered and checked them; they are part of the cache
   * key because the mount table is fixed for the resident's lifetime.
   */
  writableRoots?: readonly string[];
  /**
   * Existing socket paths the resident's profile masks with `/dev/null`.
   * Resolved by the provider from the row's `socketIsolation`; part of the key
   * because the mount table is fixed for the resident's lifetime.
   */
  socketMasks?: readonly string[];
  /** Shadow `/run/WSL`, the WSL interop transport, in the resident's profile. */
  maskInterop?: boolean;
  /**
   * Paths the resident's profile hides: directories under empty read-only
   * tmpfses, files under the `/dev/null` bind. The provider resolved the
   * operator's `denyReads` entries through `lib/deny-reads.js` into existing
   * physical paths; part of the key because the mount table is fixed for the
   * resident's lifetime.
   */
  denyMasks?: BwrapDenyMasks;
}

/**
 * The confined agent for one distro and one resolved policy, created on first
 * use and shared for the process lifetime. A success is remembered; a failed
 * start is not (the agent's own rebuild rules take over from there).
 *
 * @param request - the confinement request.
 * @returns the confined resident for this key.
 */
export function confinedAgent({ distro, wslPath = "wsl.exe", policy, maskWindowsDrive = false, realTmp = true, realShm, writableRoots = [], socketMasks = [], maskInterop = false, denyMasks = { dirs: [], files: [] } }: ConfinedAgentRequest): WslAgent {
  // One coerced profile decides the cache key and the mount table alike: a
  // JS caller handing down a non-boolean (a `.mjs` probe passing null or 1)
  // used to split the two — the key read `realShm` by truthiness while the
  // /dev/shm gate read it by nullishness, so null with a real `realTmp`
  // cached an "ephemeral" slot over a real bind and a later genuinely
  // private request received that agent, and `realTmp: 1` bound a real
  // /tmp with a private /dev/shm against the documented default. Booleans
  // out, one profile: a nullish `realShm` follows `realTmp`, and anything
  // else is its own truth.
  const realTmpProfile = Boolean(realTmp);
  const realShmProfile = Boolean(realShm ?? realTmpProfile);
  // The list fields are JSON-encoded like the deny masks (the same reason as
  // `SessionRuntimes.key`): a NUL join let one policy's `writableRoots` tail
  // continue as another's `socketMasks`, and the second policy's commands ran
  // on the first policy's resident. The root is keyed in the spelling the
  // profile binds.
  const linuxRoot = toLinuxPath(policy.workspaceRoot);
  const packageScriptLinux = toLinuxPath(agentScriptPath);
  let defaultScriptPath = packageScriptLinux;
  let readOnlyPrivateRunDir: string | undefined;
  let agentScriptDir: { source: string, destination: string } | undefined;
  if (maskWindowsDrive) {
    // The shell fallback's package directory may itself live on a Windows
    // drive under `/mnt`. Bind it read-only into a private tmpfs BEFORE the
    // `/mnt` tmpfs hides the drive (same layout as `SessionRuntimes.acquire`),
    // and give a read-only shell resident a writable tmpfs for its run files.
    const shellRunDir = policy.mode === "read-only" ? AGENT_READONLY_PRIVATE_RUN_DIR : AGENT_PRIVATE_RUN_DIR;
    if (policy.mode === "read-only") readOnlyPrivateRunDir = shellRunDir;
    const destination = `${shellRunDir}/entry`;
    agentScriptDir = { source: dirname(packageScriptLinux), destination };
    defaultScriptPath = `${destination}/${basename(packageScriptLinux)}`;
  }
  const key = `${wslPath}\0${distro}\0${policy.mode}\0${linuxRoot}\0${maskWindowsDrive ? "masked" : "visible"}\0${realTmpProfile ? "real" : "ephemeral"}\0${realShmProfile ? "real" : "ephemeral"}\0${JSON.stringify(writableRoots)}\0${JSON.stringify(socketMasks)}\0${maskInterop ? "interop-masked" : "interop-visible"}\0${JSON.stringify([denyMasks.dirs ?? [], denyMasks.files ?? []])}`;
  let agent = confinedAgents.get(key);
  if (agent === undefined) {
    const verdict: NativeVerdict = freshNativeVerdict();
    const argvPrefix = bwrapArgvPrefix({ mode: policy.mode, workspaceRoot: linuxRoot }, {
      maskWindowsDrive,
      realTmp: realTmpProfile,
      realShm: realShmProfile,
      // The resident's own run directory: a private tmpfs, so no confined
      // command can reach the shell snapshot its workers execute (#148).
      privateRunDir: AGENT_PRIVATE_RUN_DIR,
      readOnlyPrivateRunDir,
      agentScriptDir,
      writableRoots,
      socketMasks,
      maskInterop,
      denyMasks,
      // No PID namespace for a RESIDENT. This one runs only the fs
      // protocol, so the per-command reason for `--unshare-pid` (a
      // command's background descendants die with it) does not apply — and
      // the namespace would break the shell agents' temp-dir sweeps: every agent
      // that binds the real `/tmp` (`realTmp`) parks its own working
      // directory there under its pid and judges a sibling's directory by
      // `kill -0 <pid>`, which is only meaningful inside ONE pid namespace.
      // Namespaced, this resident was pid 2: it saw every sibling's pid as
      // dead and deleted the sibling's LIVE directory, and each sibling
      // returned the favour. The victim then failed to create its next
      // request's output file, or answered with an empty capture.
      pidNamespace: false,
    });

    /**
     * Choose the entry for one start. `WslAgent.start()` already shares one
     * in-flight start among concurrent callers and calls `prepare` again on
     * every later (re)start, so each revival re-verifies the workspace root
     * before bwrap binds it.
     */
    const prepare = async (): Promise<WslAgentPrepared | undefined> => {
      const backend = configuredAgentBackend();
      if (backend !== "shell" && nativeEntryAllowed(verdict, Date.now())) {
        // workspace-write binds the root for BOTH entries and bwrap refuses a
        // missing bind source (WSL-305). Verify/create it before trying native
        // so a symlinked root fails as a workspace fault, never blamed on the
        // native binary's verdict.
        if (policy.mode === "workspace-write") {
          await runSpawnChecklist({ wslPath, distro, root: linuxRoot, native: true });
        }
        const native = await ensureNativeBackend({ wslPath, distro, source: process.env[NATIVE_AGENT_ENV] ?? "" });
        if (native !== undefined) {
          const hiddenReason = nativeBinaryHiddenReason(native.path, { maskWindowsDrive, denyMasks });
          if (hiddenReason === undefined) {
            return {
              scriptPath: native.path,
              expectedDigest: native.digest,
              // Native reads KILL frames from its stdin loop while a request
              // runs: USR1 is unhandled and fatal, and requests multiplex.
              signalable: false,
              serialRequests: false,
              spawnTransport: ({ wslPath: targetWsl, distro: targetDistro, scriptPath, argvPrefix: prefix, leaseMs }) =>
                spawn(targetWsl, ["-d", targetDistro, "--exec", ...prefix, scriptPath], {
                  stdio: ["pipe", "pipe", "pipe"],
                  windowsHide: true,
                  env: agentRunDirEnv(agentLeaseEnv(pinnedWindowsEnv(process.env), leaseMs), prefix),
                }),
            };
          }
          if (backend === "native") {
            throw new Error(`dsh-plugin-wsl-env: agentBackend: "native" cannot start the confined resident in ${distro}: ${hiddenReason}. Clear the overlapping mask, or use "auto"/"shell".`);
          }
        } else if (backend === "native") {
          throw new Error(`dsh-plugin-wsl-env: agentBackend: "native" could not prepare a native binary for the confined resident in ${distro}: ${nativeBackendFailure(distro, wslPath, process.env[NATIVE_AGENT_ENV] ?? "")}. Check the packaged binary or ${NATIVE_AGENT_ENV}, or use "auto"/"shell".`);
        }
      } else if (backend === "native") {
        const state = verdict.suspect ? "failed its last start on this profile" : "is demoted after a failed start on this profile";
        throw new Error(`dsh-plugin-wsl-env: agentBackend: "native" refuses the shell fallback for the confined resident in ${distro}: the native entry ${state}. Use "auto" to allow shell fallback, or "shell" to force the shell resident.`);
      }
      // Shell default entry (explicit `shell`, or `auto` falling back): run the
      // full checklist including `sh`/`base64`/`sha256sum` before spawning it.
      if (policy.mode === "workspace-write") {
        await runSpawnChecklist({ wslPath, distro, root: linuxRoot });
      }
      // undefined restores the constructor's shell entry (`resetDefaultEntry`).
      return undefined;
    };

    agent = new WslAgent({
      distro,
      wslPath,
      scriptPath: defaultScriptPath,
      expectedDigest: agentScriptDigest,
      argvPrefix,
      signalable: true,
      serialRequests: true,
      prepare,
      onStart: (outcome) => recordStart(verdict, outcome, Date.now()),
    });
    confinedAgents.set(key, agent);
  }
  return agent;
}

/** Test hook: forget every confined resident (the plain agent has no factory state). */
export function resetConfinedAgents(): void {
  confinedAgents.clear();
}
