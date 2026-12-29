import { type BwrapDenyMasks } from "./bwrap.js";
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
export declare function spawnChecklistScript(root: string, native?: boolean): string;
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
export declare function runSpawnChecklist({ wslPath, distro, root, native, runFn }: {
    wslPath: string;
    distro: string;
    root: string;
    native?: boolean;
    runFn?: (argv: string[]) => Promise<unknown>;
}): Promise<void>;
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
export declare function nativeBinaryHiddenReason(path: string, profile: {
    maskWindowsDrive?: boolean;
    denyMasks?: BwrapDenyMasks;
}): string | undefined;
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
}
/**
 * The confined agent for one distro and one resolved policy, created on first
 * use and shared for the process lifetime. A success is remembered; a failed
 * start is not (the agent's own rebuild rules take over from there).
 *
 * @param request - the confinement request.
 * @returns the confined resident for this key.
 */
export declare function confinedAgent({ distro, wslPath, policy, maskWindowsDrive, realTmp, realShm, writableRoots, socketMasks, maskInterop, denyMasks }: ConfinedAgentRequest): WslAgent;
/** Test hook: forget every confined resident (the plain agent has no factory state). */
export declare function resetConfinedAgents(): void;
export {};
