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
 * Attach the provenance marker to a profile `confine()` built for `distro`.
 *
 * @param argv - the confined argv (`bwrap ... -- program ...`).
 * @param distro - the distro the profile was resolved and checked in.
 * @returns a copy carrying the marker before the separator.
 */
export declare function markSandboxProfileDistro(argv: readonly string[], distro: string): string[];
/**
 * The scratch directories a routed spawn's environment names, translated into
 * distro paths.
 *
 * @param env - the spawn's environment.
 * @returns the directories to bind read-write, in first-seen order.
 */
export declare function sandboxScratchBinds(env: Record<string, string | undefined> | undefined): string[];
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
