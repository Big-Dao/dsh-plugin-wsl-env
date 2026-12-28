/**
 * Which spawns carry a distro-side `bwrap` profile, and the argv they become
 * there.
 *
 * The root-plane `ctx.sandbox` hands a confined command back as a DISTRO argv —
 * `["bwrap", …profile…, "--", program, …args…]` — because that is the only
 * confinement this plugin can apply to a distro workspace. The root
 * `subprocess` provider is the one that knows how to launch a distro argv, so
 * it recognises the shape here and routes it: the agent runs it in the distro
 * (fast path, the same resident the git and ripgrep routes use), and a one-shot
 * `wsl.exe -d <distro> --cd <dir> --exec bwrap …` covers an agent that is out.
 *
 * ## The scratch grants
 *
 * A routed git spawn carries its private index and object store through
 * `GIT_INDEX_FILE` / `GIT_OBJECT_DIRECTORY` / `GIT_ALTERNATE_OBJECT_DIRECTORIES`.
 * The caller creates them under the host temp root, so their distro spelling is
 * `/mnt/c/…` — outside the workspace a `workspace-write` profile binds. The
 * `bwrap` profile was composed before this module sees the environment, so the
 * binds are inserted here: bwrap applies later `--bind` entries over the
 * earlier `--ro-bind / /`, and the arguments still precede the profile's
 * closing `--`.
 *
 * Only the directories of the explicit scratch-write `GIT_*` values
 * (`GIT_INDEX_FILE`, `GIT_OBJECT_DIRECTORY`) are granted — the caller's own
 * scratch, never arbitrary `GIT_*` paths or the whole temp root.
 *
 * This is a TypeScript source built to `lib/sandbox-route.js`; edit THIS file
 * and run `pnpm run build` — the artifact under `lib/` is generated, and
 * `pnpm test` fails when it drifts.
 *
 * @module dsh-plugin-wsl-env/sandbox-route
 */
/**
 * The bwrap `--setenv` name carrying which distro a root-plane profile was
 * built for. `confine()` resolves deny/socket masks, writable roots and the
 * workspace check inside ONE distro; the spawn side must run the profile in
 * that same distro rather than trusting the launch directory, which a caller
 * may point at another distro. `sandboxSpawnRewrite` reads and strips the
 * marker before launching, so the confined program never sees it.
 */
export declare const SANDBOX_DISTRO_ENV = "DSH_WSL_SANDBOX_DISTRO";
/**
 * Attach the provenance marker to a profile `confine()` built for `distro`.
 *
 * @param argv - the confined argv (`bwrap ... -- program ...`).
 * @param distro - the distro the profile was resolved and checked in.
 * @returns a copy carrying the marker before the separator.
 */
export declare function markSandboxProfileDistro(argv: readonly string[], distro: string): string[];
/**
 * Read and strip the bwrap provenance marker from one profile argv. A
 * malformed or conflicting marker fails closed; an unmarked argv (a manually
 * assembled profile in tests) is returned unchanged.
 *
 * @param argv - the profile argv to inspect.
 * @returns the stripped argv and the marked distro, if any.
 */
export declare function takeProfileDistro(argv: readonly string[]): {
    argv: string[];
    distro?: string;
};
/** One routed sandbox spawn. */
export interface SandboxSpawnRewrite {
    /** The distro the profile runs in. */
    distro: string;
    /** The Linux working directory. */
    linuxCwd: string;
    /**
     * The distro-side argv to execute inside the distro: the profile with the
     * scratch binds inserted before its separator.
     */
    argv: string[];
    /** The one-shot host argv: `wsl.exe -d <distro> --cd <linuxCwd> --exec <argv>`. */
    wslArgv: string[];
    /** The environment with its path-shaped values in distro spelling. */
    env: Record<string, string | undefined>;
    /** The names that must ride `WSLENV` on the one-shot launch. */
    wslenv: string[];
    /** The extra directories bound read-write for this spawn's environment. */
    binds: string[];
}
/**
 * Whether one argv is a distro-side confinement profile this plugin produced.
 *
 * @param argv - the spawn's program and arguments.
 * @returns true when the argv starts with bwrap and carries a separator.
 */
export declare function isSandboxArgv(argv: readonly unknown[] | undefined): boolean;
/**
 * The scratch directories a routed spawn's environment names, translated into
 * distro paths.
 *
 * The bind is a WRITABLE grant, so it is narrow: only a temp area the
 * profile already treats as scratch (`/tmp`, `/var/tmp`, `/dev/shm`, a
 * Windows drive's temp under `/mnt`), never a path in another distro, and never when the
 * profile grants no temp area at all (read-only) — a bind there would be
 * the one writable path in a profile that promised none.
 *
 * @param env - the spawn's environment.
 * @param options - `distro` refuses another distro's UNC; `grantsTemp` (default
 *   true) says whether the profile mounts anything writable at all.
 * @returns the directories to bind read-write, in first-seen order.
 */
export declare function sandboxScratchBinds(env: Record<string, string | undefined> | undefined, options?: {
    distro?: string;
    grantsTemp?: boolean;
}): string[];
/**
 * Whether a confined profile mounts anything writable: `read-only` mounts
 * only the read-only root and its masks, so nothing in it is scratch. A
 * `--tmpfs` that a `--remount-ro` closes is a deny mask, not a grant.
 *
 * The mask options are not required to be adjacent: since #161 the `/mnt`
 * mask is `--tmpfs /mnt --dir /mnt/wsl --ro-bind-try … --remount-ro /mnt`,
 * and reading "the option right after the tmpfs" called that mask a grant
 * and bound a writable scratch into a read-only profile (#169). Instead the
 * mounts are replayed in order over a set of open targets — a `--tmpfs` or a
 * writable bind opens its target, a `--remount-ro` closes the target it
 * names — and the profile grants scratch only while a target stays open.
 *
 * @param argv - the profile argv (`bwrap … --`), scanned only up to its
 *   closing separator.
 * @returns true when the profile's own options grant a writable mount.
 */
export declare function profileGrantsTemp(argv: readonly string[]): boolean;
/**
 * Rewrite one sandbox spawn into the calls that run it inside the distro.
 *
 * @param object - the spawn's argv, working directory and environment.
 * @returns the rewrite, or undefined when the spawn is not a routed sandbox
 *   launch (another program, or a working directory outside the distro).
 */
export declare function sandboxSpawnRewrite({ argv, cwd, wslPath, env }: {
    /** The spawn's program and arguments. */
    argv?: readonly string[];
    /** The spawn's working directory. */
    cwd?: string;
    /** The `wsl.exe` path the one-shot launch uses. */
    wslPath: string;
    /** The spawn's environment. */
    env?: Record<string, string | undefined>;
}): SandboxSpawnRewrite | undefined;
