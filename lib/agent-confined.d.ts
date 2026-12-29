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
import { type AllowedDeviceName, type BwrapDenyMasks } from "./bwrap.js";
import { WslAgent } from "./agent.js";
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
export declare function spawnChecklistScript(root: string): string;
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
export declare function runSpawnChecklist({ wslPath, distro, root, runFn }: {
    wslPath: string;
    distro: string;
    root: string;
    runFn?: (argv: string[]) => Promise<unknown>;
}): Promise<void>;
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
    policy: {
        mode: string;
        workspaceRoot: string;
    };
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
export declare function confinedAgent({ distro, wslPath, policy, maskWindowsDrive, realTmp, realShm, writableRoots, socketMasks, maskInterop, denyMasks, allowDevices }: ConfinedAgentRequest): WslAgent;
/** Test hook: forget every confined resident (the plain agent has no factory state). */
export declare function resetConfinedAgents(): void;
export {};
