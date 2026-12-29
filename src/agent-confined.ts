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
 * The argv it hands the transport is a whole command — program, profile, `--` —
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
import { AGENT_PRIVATE_RUN_DIR, bwrapArgvPrefix, type AllowedDeviceName, type BwrapDenyMasks } from "./bwrap.js";
import { toLinuxPath } from "./paths.js";
import { agentScriptDigest, agentScriptPath } from "./agent-shared.js";
import { WslAgent } from "./agent.js";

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
 * - `interpreter`: the resident runs as `sh <script>`; a distro without `sh`
 *   is not a distro this plugin can serve.
 * - `base64` and `sha256sum`: the agent script's frames and its HELLO digest
 *   read through them; coreutils provides both on the glibc families and
 *   busybox applets on Alpine (verified in the container matrix).
 *
 * The root rides as `$1`, so the body carries no interpolated path — the
 * same body is safe for any (distro, root) pair.
 *
 * @param root - the Linux-spelled workspace root.
 * @returns the `sh -c` body.
 */
export function spawnChecklistScript(root: string): string {
  return [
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
    "command -v sh >/dev/null || { echo interpreter >&2; exit 1; }",
    "command -v base64 >/dev/null || { echo base64 >&2; exit 1; }",
    "command -v sha256sum >/dev/null || { echo sha256sum >&2; exit 1; }",
  ].join("\n");
}

/**
 * Run the spawn checklist in the distro: one `wsl.exe --exec sh -c` round
 * trip, the workspace root as `$1`. Resolves when every step passes;
 * rejects with the named failing step when one does not — the resident
 * would exit during its handshake with a bare code 1 and no hint (WSL-305),
 * and a name beats a code.
 *
 * @param options - the transport, distro, root, and an injectable run.
 * @returns resolves when the checklist passes.
 */
export async function runSpawnChecklist({ wslPath, distro, root, runFn }: { wslPath: string, distro: string, root: string, runFn?: (argv: string[]) => Promise<unknown> }): Promise<void> {
  const run = runFn ?? (async (argv: string[]) => {
    const { runCapture } = await import("./wsl.js");
    return runCapture([wslPath, "-d", distro, ...argv]);
  });
  let detail = "";
  try {
    await run(["--exec", "sh", "-c", spawnChecklistScript(root), "sh", root]);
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
  /** Allowlisted physical device nodes the resident's profile passes through. */
  allowDevices?: readonly AllowedDeviceName[];
}

/**
 * The confined agent for one distro and one resolved policy, created on first
 * use and shared for the process lifetime. A success is remembered; a failed
 * start is not (the agent's own rebuild rules take over from there).
 *
 * @param request - the confinement request.
 * @returns the confined resident for this key.
 */
export function confinedAgent({ distro, wslPath = "wsl.exe", policy, maskWindowsDrive = false, realTmp = true, realShm, writableRoots = [], socketMasks = [], maskInterop = false, denyMasks = { dirs: [], files: [] }, allowDevices = [] }: ConfinedAgentRequest): WslAgent {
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
  const key = `${wslPath}\0${distro}\0${policy.mode}\0${linuxRoot}\0${maskWindowsDrive ? "masked" : "visible"}\0${realTmpProfile ? "real" : "ephemeral"}\0${realShmProfile ? "real" : "ephemeral"}\0${JSON.stringify(writableRoots)}\0${JSON.stringify(socketMasks)}\0${maskInterop ? "interop-masked" : "interop-visible"}\0${JSON.stringify([denyMasks.dirs ?? [], denyMasks.files ?? []])}\0${JSON.stringify(allowDevices)}`;
  let agent = confinedAgents.get(key);
  if (agent === undefined) {
    /**
     * The root-creating checklist. Concurrent starts share one round trip,
     * but each later (re)start re-runs it: the workspace may have been
     * replaced by a symlink while the resident was idle or dead, and the
     * mount the resident is about to create must never bind that target.
     */
    let checklist: Promise<undefined> | undefined;
    const prepareRoot = (): Promise<undefined> => {
      if (checklist !== undefined) return checklist;
      let attempt: Promise<undefined>;
      attempt = runSpawnChecklist({ wslPath, distro, root: linuxRoot }).then(() => undefined);
      const clear = (): void => {
        if (checklist === attempt) checklist = undefined;
      };
      // Clear on both success and failure so the next start re-verifies (a
      // failed checklist was already not a verdict).
      void attempt.then(clear, clear);
      checklist = attempt;
      return attempt;
    };
    agent = new WslAgent({
      distro,
      wslPath,
      scriptPath: toLinuxPath(agentScriptPath),
      expectedDigest: agentScriptDigest,
      // The prefix is a whole command from the distro's point of view — program,
      // profile, `--` — because the transport inserts it between
      // `wsl.exe --exec` and the `sh <script>` pair (`lib/agent.js`'s
      // `spawnDefault`). Both confinement sites share that assembly in
      // `lib/bwrap.js`, whose module doc records what happened when they did not.
      argvPrefix: bwrapArgvPrefix({ mode: policy.mode, workspaceRoot: linuxRoot }, {
        maskWindowsDrive,
        realTmp: realTmpProfile,
        realShm: realShmProfile,
        // The resident's own run directory: a private tmpfs, so no confined
        // command can reach the snapshot its workers execute (#148).
        privateRunDir: AGENT_PRIVATE_RUN_DIR,
        writableRoots,
        socketMasks,
        maskInterop,
        denyMasks,
        allowDevices,
        // No PID namespace for a RESIDENT. This one runs only the fs
        // protocol, so the per-command reason for `--unshare-pid` (a
        // command's background descendants die with it) does not apply — and
        // the namespace would break the agents' temp-dir sweeps: every agent
        // that binds the real `/tmp` (`realTmp`) parks its own working
        // directory there under its pid and judges a sibling's directory by
        // `kill -0 <pid>`, which is only meaningful inside ONE pid namespace.
        // Namespaced, this resident was pid 2: it saw every sibling's pid as
        // dead and deleted the sibling's LIVE directory, and each sibling
        // returned the favour. The victim then failed to create its next
        // request's output file, or answered with an empty capture.
        pidNamespace: false,
      }),
      // workspace-write is the only mode that binds the workspace root, and
      // bwrap refuses a missing bind source (WSL-305): on a freshly imported
      // distro the first write's workspace may not exist yet, and the resident
      // used to exit during its handshake with a bare code 1. Create the root
      // and verify it is not a symlink before every spawn: the agent's start
      // path calls `prepare` on each revival and after an idle retirement, so
      // a workspace replaced by a symlink meanwhile is caught again. Only
      // concurrent starts share one in-flight checklist round trip.
      // No PID namespace for this resident (above), so the agent pid the HELLO
      // reports is visible to the signal helper: cancellation reaches it.
      signalable: true,
      prepare: policy.mode === "workspace-write" ? prepareRoot : undefined,
    });
    confinedAgents.set(key, agent);
  }
  return agent;
}

/** Test hook: forget every confined resident (the plain agent has no factory state). */
export function resetConfinedAgents(): void {
  confinedAgents.clear();
}
