/**
 * Session-start sandbox preflight: surface a missing or broken `bwrap` when a
 * distro session OPENS, not when its first command fails closed.
 *
 * Without this the discovery moment is the model's first command, whose
 * `SANDBOX_UNAVAILABLE` error scrolls past as one tool failure among many; the
 * operator may not read it until several commands have failed the same way.
 * The probe itself is not new — it is the providers' own usability probe, run
 * through the same shared cache (`lib/sandbox-core.js`), so a session-start
 * check costs a real probe only once per process, and the first confined
 * command after it pays nothing. Nothing else changes: the failure semantics
 * stay exactly as fail-closed as before, this service only MOVES THE NEWS.
 *
 * The same probes also run once at plugin load (`startup`, on by default) so an
 * install-plus-restart already carries the verdict in the log — the pinned or
 * WSL-default distro — before the first session opens. The load pass only
 * probes a distro WSL already reports RUNNING: a probe boots a stopped distro,
 * and application startup must not pay a VM boot for an advisory. A stopped
 * distro is covered by the session-open check instead, at the moment its
 * commands would boot it anyway. A session on the load-checked distro
 * repeats only a failing verdict as the runtime-context entry; a ready verdict
 * stays in the log, because "the prerequisite is usable" is not an action the
 * model needs to take. Other distros keep the session-open check unchanged.
 *
 * Advisory by construction. A preflight that cannot run (no WSL, a wedged
 * `wsl.exe`) degrades to a log line; it must never fail a session that has not
 * even asked for confinement yet. It also never installs anything: the remedy
 * it prints is the same one the refusals carry, and running an installer under
 * root uninvited would be a posture this plugin explicitly rejects.
 *
 * This is a TypeScript source built to `lib/preflight.js`; edit THIS file and
 * run `pnpm run build` — the artifact under `lib/` is generated, and
 * `pnpm test` fails when it drifts.
 *
 * @module dsh-plugin-wsl-env/preflight
 */
import z from "@deepseek-ai/schemastery";
import type { Context } from "@deepseek-ai/cordis";
export declare const name = "wsl-preflight";
export declare const Config: z<Schemastery.ObjectS<NoInfer<{
    /**
     * Distro to preflight. Empty/`"auto"` follows the session workspace; an
     * explicit name pins; `"default"` forces WSL's default.
     */
    distro: z<string, string, "defined">;
    /** The `wsl.exe` path the probe spawns; keep in step with the providers' `wslPath`. */
    wslPath: z<string, string, "defined">;
    /** Whether the session-start sandbox preflight runs at all. */
    sandbox: z<boolean, boolean, "defined">;
    /**
     * Whether the preflight also checks the session-runtime prerequisites
     * (systemd PID 1, the user manager, `systemd-run`, Linger). Defaults to
     * `"auto"` matching the shipped `sessionSandbox: auto` (warns with the remedy
     * and notes per-command fallback when missing); `"true"` requires systemd
     * strictly; turn it off (`false`) when the profile opts out of the session
     * runtime.
     */
    sessionSandbox: z<boolean | "auto", boolean | "auto", "defined">;
    /**
     * Whether the same checks also run once at plugin load — install + restart —
     * against the pinned or WSL-default distro, so the verdict is in the log
     * before any session opens. Only a distro WSL reports running is probed:
     * the load pass never boots a stopped distro (the session-open check covers
     * it). Sessions on other distros are still checked at
     * open. The first announcement of a verdict logs it — load pass or session,
     * whichever settles first — and later announcements of the same message
     * skip the duplicate log line; a failing verdict still lands as each
     * session's runtime-context entry.
     */
    startup: z<boolean, boolean, "defined">;
    /** Same remote-workspace placeholder store as fs-routing; empty ignores placeholders. */
    remoteWorkspaceStore: z<string, string, "defined">;
}>>, Schemastery.ObjectT<NoInfer<{
    /**
     * Distro to preflight. Empty/`"auto"` follows the session workspace; an
     * explicit name pins; `"default"` forces WSL's default.
     */
    distro: z<string, string, "defined">;
    /** The `wsl.exe` path the probe spawns; keep in step with the providers' `wslPath`. */
    wslPath: z<string, string, "defined">;
    /** Whether the session-start sandbox preflight runs at all. */
    sandbox: z<boolean, boolean, "defined">;
    /**
     * Whether the preflight also checks the session-runtime prerequisites
     * (systemd PID 1, the user manager, `systemd-run`, Linger). Defaults to
     * `"auto"` matching the shipped `sessionSandbox: auto` (warns with the remedy
     * and notes per-command fallback when missing); `"true"` requires systemd
     * strictly; turn it off (`false`) when the profile opts out of the session
     * runtime.
     */
    sessionSandbox: z<boolean | "auto", boolean | "auto", "defined">;
    /**
     * Whether the same checks also run once at plugin load — install + restart —
     * against the pinned or WSL-default distro, so the verdict is in the log
     * before any session opens. Only a distro WSL reports running is probed:
     * the load pass never boots a stopped distro (the session-open check covers
     * it). Sessions on other distros are still checked at
     * open. The first announcement of a verdict logs it — load pass or session,
     * whichever settles first — and later announcements of the same message
     * skip the duplicate log line; a failing verdict still lands as each
     * session's runtime-context entry.
     */
    startup: z<boolean, boolean, "defined">;
    /** Same remote-workspace placeholder store as fs-routing; empty ignores placeholders. */
    remoteWorkspaceStore: z<string, string, "defined">;
}>>, "plain">;
/** The config schema's validated output. */
interface PreflightConfig {
    /** The distro mode: empty/`auto`, an explicit name, or `default`. */
    distro?: string;
    /** The `wsl.exe` path the probe spawns. */
    wslPath?: string;
    /** Whether the session-start sandbox preflight runs at all. */
    sandbox?: boolean;
    /** Whether the session-runtime prerequisites are preflighted too. */
    sessionSandbox?: boolean | "auto";
    /** Whether the checks also run once at plugin load, before any session. */
    startup?: boolean;
    /** Remote-workspace placeholder store. */
    remoteWorkspaceStore?: string;
}
/**
 * The slice of a created agent this service inspects; the harness's agent
 * object is structural here, the same view `auto-preset` uses.
 */
interface PreflightAgent {
    /** The agent's id. */
    id: string;
    /** The session stub, when mounted. */
    session?: {
        header?: {
            cwd?: string | undefined;
        };
    } | undefined;
    /**
     * The agent's own context, when the harness exposes it. Used to publish the
     * advisory into the session's runtime context; absent in the unit tests and
     * on a harness without the `systemPrompt` seam, where the log line stands
     * alone.
     */
    ctx?: {
        inject?: (names: string[], install: (scope: PreflightPromptScope) => void) => unknown;
    } | undefined;
}
/** The slice of a session context that can carry the advisory. */
interface PreflightPromptScope {
    systemPrompt: {
        context: (entry: {
            name: string;
            order: number;
            text: () => string;
        }) => unknown;
    };
}
/**
 * The cordis context extended with the slices this service consumes. `logger`
 * and the agent service belong to the harness, whose declarations are not
 * visible to this plugin, so they are spelled structurally on top of the
 * framework's {@link Context}.
 */
type PreflightContext = Context & {
    logger?: {
        debug?: (message: string) => void;
        warn?: (message: string) => void;
    };
    agents?: {
        list: () => PreflightAgent[];
    };
    /** The preset's own filesystem (`wsl-fs`), as far as the skill-root check reads it; absent in the unit tests. */
    fs?: SkillReadFs;
    on: (event: "agent/created", listener: (payload: {
        agent?: PreflightAgent;
    } | undefined) => void) => () => boolean;
};
/** The three reads the skill-root check needs from the preset's filesystem. */
interface SkillReadFs {
    resolve: (path: string, opts?: {
        signal?: AbortSignal;
    }) => Promise<{
        displayPath: string;
    }>;
    stat: (target: {
        displayPath: string;
    }, signal?: AbortSignal) => Promise<{
        type: string;
    } | undefined>;
    listDir: (target: {
        displayPath: string;
    }, signal?: AbortSignal) => Promise<unknown[]>;
}
/**
 * Read every skill root once, the way discovery does: resolve, then list. An
 * absent root is "no skills", not a failure; anything else names the root and
 * its code, because upstream only logs that line to the app log and the
 * session sees nothing but a silent gap in its catalog.
 * @param fs - the preset's filesystem.
 * @param cwd - the session's workspace.
 * @returns the failing roots with their codes, or undefined when every root reads.
 */
export declare const skillRootProblems: (fs: SkillReadFs, cwd: string) => Promise<string[]>;
/**
 * The advisory for host user-skill roots the distro cannot see, or undefined
 * when there is nothing to report. A distro-native (Layer B placeholder)
 * session reads host user roots through `wsl-host-skills`, which needs a
 * `/mnt/<drive>` view; a Host session (UNC or drive cwd) reads them through
 * the host fs and needs no mapping.
 * @param distroNative - whether the session runs inside a distro.
* @param env - the environment `DSH_HOME` / `DSH_AGENTS_HOME` come from.
* @param home - the host user home.
* @param exists - existence probe for the roots.
* @returns the advisory, remedy included, or undefined.
*/
export declare function hostSkillRootMappingAdvisory(distroNative: boolean, env?: Readonly<Record<string, string | undefined>>, home?: string, exists?: (path: string) => boolean): string | undefined;
/**
 * Mount the preflight service.
 *
 * @param ctx - the cordis context.
 * @param config - the schema-validated plugin config.
 */
export declare function apply(ctx: PreflightContext, config?: PreflightConfig): Promise<void>;
export {};
