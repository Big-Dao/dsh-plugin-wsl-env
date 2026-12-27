/**
 * `ctx.subprocess` entrypoint — the WSL execution world behind the GUI's
 * terminal window.
 *
 * ## Why this seam, and not `ctx.terminals`
 *
 * `ctx.terminals` (`@deepseek-ai/dsh-terminal` + `dsh-terminal-bash`) is the
 * *model-facing* persistent-terminal service. The right-hand terminal window is
 * a different subsystem: its host half is
 * `@deepseek-ai/dsh-api-terminal-controller`, mounted once by the Web bundle,
 * and it resolves the execution environment of the Session it serves with
 *
 *     execution(agent) {
 *       const subprocess = agent.ctx.get("subprocess");
 *       const sandboxPolicy = agent.ctx.get("sandboxPolicy");
 *       ...
 *     }
 *
 * ## Why a preset-scoped provider cannot serve it
 *
 * The obvious design — mount this provider in the `wsl` preset's isolate realm
 * next to `shell` and `fs` — does not work, and the reason is worth recording
 * because it is invisible from the profile YAML:
 *
 *   - A preset's isolate realms are created by `dsh-agent-preset-registry`
 *     under the registry's **own** context:
 *     `createScope(this.owner, key)` → `mountPreset(scope.ctx…)`.
 *   - An Agent's context is a **parallel branch** created by the agent loop:
 *     `this.scope = createScope(loopCtx, this); this.ctx = this.scope.ctx`,
 *     where `loopCtx` is the root-mounted `ctx.agents` service context.
 *     `createScope` only wraps a Cordis plugin and tags a scope key; it neither
 *     touches `Context.isolate` nor passes through a loader entry, so the
 *     agent's isolate map still resolves every service to the root realm.
 *
 * So `agent.ctx.get("subprocess")` always finds the **composition-level**
 * provider, whatever the agent's preset isolates. The shipped registry provides
 * `agentPresets.serviceFor(agent, name)` for exactly this gap, and the terminal
 * controller does not use it. (`shell` and `fs` are unaffected: the model-facing
 * tools live *inside* the preset tree, so their own contexts do resolve the
 * realm.)
 *
 * ## What this provider therefore changes
 *
 * It replaces the shipped `subprocess` row at the composition level and
 * overrides two methods. `spawnTerminal` rewrites a `wsl.exe` launch into a
 * launch that actually names the distro and the Session workspace's Linux
 * directory. `spawn` rewrites one further launch — the file-search tool's
 * packaged ripgrep binary, which a distro workspace's UNC working directory
 * names outright — into the distro's own rg: agent-first, one round trip on
 * the warm resident, with the one-shot `wsl.exe --exec` handle as the
 * documented fallback when the agent is out (`lib/search-route.js` holds the
 * decision, `lib/search-exec.js` the handle). That rg runs on the resident no
 * sandbox profile masks, so a `denyReads` list on this row adds one check
 * before rg starts (`lib/search-deny.js`): a search whose target is a listed
 * path is refused, a listed path inside a target is excluded on both
 * transports, a target spelled so that no exclude could cover it is refused
 * by name, and a search that cannot be checked is refused rather than run
 * unchecked. An empty list mounts no guard. Every other request —
 * including every other `spawn()`, which the command path uses for
 * `wsl.exe -lc <command>` — reaches the shipped implementation untouched.
 *
 * The interpreter, the PTY, output handling and process-tree teardown stay the
 * shipped implementation's, so the blast radius of replacing a root service
 * stays at the two things that were wrong: the directory and distro a terminal
 * starts in, and the filesystem a search walks.
 *
 * ## What the operator must pair it with
 *
 * `terminalEnvironment()` is also resolved from the root realm and receives no
 * Session or directory, so this provider deliberately leaves it alone:
 * rewriting it would change environment lookup for every other root consumer
 * to make the *shell menu* of one window prettier. `resolveExecutable()` gets
 * ONE scoped exception — a git fallback when the host has none (see the
 * override below); every other name's lookup is untouched. The profile also
 * configures the terminal controller with the distro shell as the default
 * profile plus deliberate host candidates: `shell: { path: wsl.exe, name: WSL }`
 * and `shellCandidates: [wsl.exe, powershell, cmd]` — the first dedupes into
 * the default's `wsl` kind, and the other two are launches this terminal really
 * starts (host sessions, or an explicit user selection, titled after itself).
 *
 * Consequence worth stating plainly: the terminal is a property of the
 * composition, not of the Session. A Session whose workspace is a Windows folder
 * gets the same terminal, with that folder mounted at `/mnt/<drive>/…`.
 *
 * This is a TypeScript source built to `lib/subprocess.js`; edit THIS file and
 * run `pnpm run build` — the artifact under `lib/` is generated, and `pnpm test`
 * fails when it drifts.
 *
 * @module dsh-plugin-wsl-env/subprocess
 */
import { PLUGIN_PROVIDER } from "./provider-marker.js";
import z from "@deepseek-ai/schemastery";
import { LocalSubprocessRuntime } from "@deepseek-ai/dsh-subprocess-local";
import type { Context } from "@deepseek-ai/cordis";
import type { SubprocessHandle, SubprocessSpawnSpec, SubprocessTerminalHandle, SubprocessTerminalSpawnSpec } from "@deepseek-ai/dsh-subprocess";
import type { AgentExecRunner } from "./agent-exec.js";
import type { SubprocessTerminalActivity } from "./terminal-activity.js";
/**
 * The static Config schema's validated output. Every defaulted field is
 * present after validation; `hostCwd` is the volatile accessor the schema
 * builds.
 */
interface WslSubprocessConfig {
    /**
     * Distro mode: empty/`"auto"` follows the launch directory, `"default"`
     * forces WSL's default, and an explicit name pins.
     */
    distro: string;
    /** Path to `wsl.exe`. */
    wslPath: string;
    /** A shell to pin inside the distro, as an absolute Linux path. */
    shell: string;
    /** Login-shell semantics for a pinned shell. */
    loginShell: boolean;
    /** Fallback directory when a launch names none. */
    cwd: string;
    /** Windows directory the `wsl.exe` process itself starts in. */
    hostCwd: {
        get: () => string | undefined;
    };
    /** Extra env names to forward into the distro through WSLENV. */
    forwardEnv: string[];
    /** Whether a session on a Windows folder gets a host shell. */
    hostSessions: boolean;
    /** Whether the controller may reclaim an idle distro terminal. */
    terminalIdleReclaim: boolean;
    /** Distro paths hidden from this row's searches; `~` entries hit the distro home. */
    denyReads: string[];
    /** Official remote-workspace placeholder store; empty disables remote search routing. */
    remoteWorkspaceStore: string;
}
/**
 * Subprocess provider that serves a WSL distro as the composition's terminal
 * execution world.
 *
 * Mount it at the profile root in place of the shipped local provider (the
 * profile patch disables the `subprocess` row and inserts this one). It is a
 * subclass rather than a wrapper, so every method it does not override is
 * literally the shipped implementation.
 */
export declare class WslSubprocessRuntime extends LocalSubprocessRuntime {
    /** Brand for the in-app takeover report; see `provider-marker`. */
    get [PLUGIN_PROVIDER](): "subprocess";
    /**
     * Test hooks (mirrors the shell and filesystem providers' `internals`): the
     * routed-sandbox spawn needs a resident that runs distro commands, which no
     * unit test can start. Production never sets this.
     */
    sandboxInternals: {
        /** Replace the resident the routed sandbox spawns run on. */
        agentFor?: (distro: string) => AgentExecRunner;
    };
    /** The denyReads probe's runner; tests substitute it. */
    denyReadsProbe: (argv: string[]) => Promise<string>;
    /** Per-distro node resolution, shared by concurrent lookups; failures are not cached. */
    private readonly nodePaths;
    static Config: z<Schemastery.ObjectS<NoInfer<{
        /**
         * Distro mode: empty/`"auto"` follows the launch directory, `"default"`
         * forces WSL's default, and an explicit name pins.
         */
        distro: z<string, string, "defined">;
        /** Path to `wsl.exe`; overridable for a non-standard install. */
        wslPath: z<string, string, "defined">;
        /**
         * A shell to pin inside the distro, as an absolute Linux path. Empty — the
         * default — leaves the choice to `wsl.exe`, which starts the distro user's
         * login shell exactly as an interactive `wsl.exe` does.
         */
        shell: z<string, string, "defined">;
        /**
         * Login-shell semantics for a pinned shell. Ignored when no shell is pinned,
         * because then the login shell is the shell.
         */
        loginShell: z<boolean, boolean, "defined">;
        /** Fallback directory when a launch names none; accepts any coordinate system. */
        cwd: z<string, string, "defined">;
        /** Windows directory the `wsl.exe` process itself starts in. */
        hostCwd: z<string, string, "volatile">;
        /** Extra env names to forward into the distro through WSLENV. */
        forwardEnv: z<string[], string[], "defined">;
        /**
         * Give a session opened on a WINDOWS folder a host shell instead of the
         * distro's shell started at `/mnt/<drive>/…`. WSL-folder sessions always
         * get the distro shell — that is this provider's purpose. `false` restores
         * the composition-owned terminal for every session.
         */
        hostSessions: z<boolean, boolean, "defined">;
        /**
         * Let the controller reclaim an idle distro terminal. The terminal is
         * marked at launch (`DSH_TERMINAL_ID` through the existing `WSLENV`
         * forwarding) and its handle's `inspectActivity` is replaced with a
         * distro-side observation: the resident agent scans `/proc` for the
         * marker — a shell with live children is busy, a shell without children
         * is idle. The shipped observation can only answer `unknown` for a distro
         * terminal, and `unknown` never accumulates idle, which is why these
         * terminals had to be closed by hand. When the agent is out the
         * observation answers `unknown` (no reclaim) — a probe that cannot answer
         * must not authorize a close. `false` restores that posture.
         */
        terminalIdleReclaim: z<boolean, boolean, "defined">;
        /**
         * Distro paths hidden from this row's searches. The file-search tools run
         * rg on the resident that no sandbox profile masks, so without this key a
         * `grep` would read what `denyReads` hides from commands and from the file
         * tools. Each entry is resolved inside the distro (`~` and `~/...` expand
         * against the distro user's home), probed once per distro and list and
         * re-run after a short TTL. A search target is judged by the path it
         * resolves to inside the distro, symlinks included: a symlink in the
         * workspace that is named as the target and points into a listed path is
         * refused like the listed path itself. A target that is a listed path is
         * refused with rg's error exit. A listed path inside a target is excluded
         * from the walk, and a one-shot fallback then runs the same excluded argv;
         * that fallback only arises when the resident goes out AFTER the check,
         * because the check itself asks the resident for each target's physical
         * path. A search that cannot be checked — the probe fails, the probe
         * refuses an entry, or a path the check needs does not resolve — is
         * refused rather than run unchecked. A target is also refused while this
         * list is set when it is spelled in a form no exclude can be written
         * against — outside the working directory, with `..`, a doubled slash or
         * a `./` segment, as an absolute path with a trailing slash, or as an
         * absolute path while the working directory is reached through a symlink
         * — because an exclude is matched against the names rg gives the files,
         * and those follow the spelling. The search tools then reach the working
         * directory only, by a relative path when a symlink is on the way; a
         * search elsewhere belongs in a shell command, whose confined profile
         * hides the listed paths.
         *
         * This row reads its own copy, for its searches only: the `wsl-shell` row
         * reads its copy for confined commands and the `wsl-fs` row reads its
         * copy for the file tools. Write the same list on all three rows. Default
         * empty: nothing is hidden, no probe runs and the search argv is
         * unchanged.
         */
        denyReads: z<string[], string[], "defined">;
        /** Same placeholder store configured on fs-routing; searches there run rg on the WSL exec host. */
        remoteWorkspaceStore: z<string, string, "defined">;
    }>>, Schemastery.ObjectT<NoInfer<{
        /**
         * Distro mode: empty/`"auto"` follows the launch directory, `"default"`
         * forces WSL's default, and an explicit name pins.
         */
        distro: z<string, string, "defined">;
        /** Path to `wsl.exe`; overridable for a non-standard install. */
        wslPath: z<string, string, "defined">;
        /**
         * A shell to pin inside the distro, as an absolute Linux path. Empty — the
         * default — leaves the choice to `wsl.exe`, which starts the distro user's
         * login shell exactly as an interactive `wsl.exe` does.
         */
        shell: z<string, string, "defined">;
        /**
         * Login-shell semantics for a pinned shell. Ignored when no shell is pinned,
         * because then the login shell is the shell.
         */
        loginShell: z<boolean, boolean, "defined">;
        /** Fallback directory when a launch names none; accepts any coordinate system. */
        cwd: z<string, string, "defined">;
        /** Windows directory the `wsl.exe` process itself starts in. */
        hostCwd: z<string, string, "volatile">;
        /** Extra env names to forward into the distro through WSLENV. */
        forwardEnv: z<string[], string[], "defined">;
        /**
         * Give a session opened on a WINDOWS folder a host shell instead of the
         * distro's shell started at `/mnt/<drive>/…`. WSL-folder sessions always
         * get the distro shell — that is this provider's purpose. `false` restores
         * the composition-owned terminal for every session.
         */
        hostSessions: z<boolean, boolean, "defined">;
        /**
         * Let the controller reclaim an idle distro terminal. The terminal is
         * marked at launch (`DSH_TERMINAL_ID` through the existing `WSLENV`
         * forwarding) and its handle's `inspectActivity` is replaced with a
         * distro-side observation: the resident agent scans `/proc` for the
         * marker — a shell with live children is busy, a shell without children
         * is idle. The shipped observation can only answer `unknown` for a distro
         * terminal, and `unknown` never accumulates idle, which is why these
         * terminals had to be closed by hand. When the agent is out the
         * observation answers `unknown` (no reclaim) — a probe that cannot answer
         * must not authorize a close. `false` restores that posture.
         */
        terminalIdleReclaim: z<boolean, boolean, "defined">;
        /**
         * Distro paths hidden from this row's searches. The file-search tools run
         * rg on the resident that no sandbox profile masks, so without this key a
         * `grep` would read what `denyReads` hides from commands and from the file
         * tools. Each entry is resolved inside the distro (`~` and `~/...` expand
         * against the distro user's home), probed once per distro and list and
         * re-run after a short TTL. A search target is judged by the path it
         * resolves to inside the distro, symlinks included: a symlink in the
         * workspace that is named as the target and points into a listed path is
         * refused like the listed path itself. A target that is a listed path is
         * refused with rg's error exit. A listed path inside a target is excluded
         * from the walk, and a one-shot fallback then runs the same excluded argv;
         * that fallback only arises when the resident goes out AFTER the check,
         * because the check itself asks the resident for each target's physical
         * path. A search that cannot be checked — the probe fails, the probe
         * refuses an entry, or a path the check needs does not resolve — is
         * refused rather than run unchecked. A target is also refused while this
         * list is set when it is spelled in a form no exclude can be written
         * against — outside the working directory, with `..`, a doubled slash or
         * a `./` segment, as an absolute path with a trailing slash, or as an
         * absolute path while the working directory is reached through a symlink
         * — because an exclude is matched against the names rg gives the files,
         * and those follow the spelling. The search tools then reach the working
         * directory only, by a relative path when a symlink is on the way; a
         * search elsewhere belongs in a shell command, whose confined profile
         * hides the listed paths.
         *
         * This row reads its own copy, for its searches only: the `wsl-shell` row
         * reads its copy for confined commands and the `wsl-fs` row reads its
         * copy for the file tools. Write the same list on all three rows. Default
         * empty: nothing is hidden, no probe runs and the search argv is
         * unchanged.
         */
        denyReads: z<string[], string[], "defined">;
        /** Same placeholder store configured on fs-routing; searches there run rg on the WSL exec host. */
        remoteWorkspaceStore: z<string, string, "defined">;
    }>>, "plain">;
    /** The schema-validated config. */
    config: WslSubprocessConfig;
    /** Cached default distro, resolved once from `wsl.exe -l -q`. */
    resolvedDistro: string;
    /**
     * @param ctx - the cordis context.
     * @param config - the schema-validated config.
     */
    constructor(ctx: Context, config: WslSubprocessConfig);
    /**
     * The distro a launch uses when the request's directory does not name one,
     * resolving WSL's default on first use.
     *
     * @returns the distro name.
     */
    distro(): Promise<string>;
    /** Windows directory the `wsl.exe` process is started from. */
    hostCwd(): string;
    /**
     * Refuse a routed launch whose distro contradicts the row's explicit
     * `distro` pin. Terminal launches already enforce the pin in
     * {@link terminalTarget}; this closes the same gap for the sandbox, git and
     * search spawns, which only look at the launch directory.
     *
     * @param distro - the distro the routed launch selected.
     * @param cwd - the launch directory, for the refusal message.
     */
    private refuseForeignPinnedDistro;
    /**
     * The distro and Linux directory one terminal request names.
     *
     * The Session workspace the terminal controller passes in is the coordinate
     * the harness already speaks, and it is also the strongest evidence of the
     * intended distro: a UNC path names one outright. Anything else — a Windows
     * drive path or a directory-less request — may legitimately be served by the
     * configured distro.
     *
     * @param cwd - the request's working directory, in any coordinate system.
     * @returns the distro name and its absolute Linux directory.
     */
    terminalTarget(cwd: string | undefined): Promise<{
        distro: string;
        linuxCwd: string;
    }>;
    /**
     * Open one interactive shell inside the distro over the host's PTY.
     *
     * Only a `wsl.exe` launch is rewritten. Everything else — a shipped host
     * shell, the PTY backend's `bash -i`, any other consumer's terminal — is the
     * shipped implementation's, which is what keeps replacing a root provider
     * safe.
     *
     * The request's remaining arguments are intentionally not forwarded: the
     * controller's shell profile carries only the program, and a second set of
     * `wsl.exe` arguments would fight the distro and `--cd` this method derives
     * from the Session.
     *
     * @param spec - the terminal request from the PTY consumer.
     * @returns the live terminal handle.
     */
    spawnTerminal(spec: SubprocessTerminalSpawnSpec): Promise<SubprocessTerminalHandle>;
    /** Map an official remote-workspace placeholder cwd to its WSL terminal target. */
    private remoteTerminalTarget;
    /**
     * The replacement `inspectActivity` for one distro terminal: ask the
     * resident agent whether the marked shell is at its prompt.
     *
     * The revision increments only when the reported state changes, so the
     * controller's retention accumulates idle across consecutive `idle`
     * observations and restarts the clock on every transition. Any probe
     * failure — the agent out, the distro stopped, a script error — answers
     * `unknown`, which the retention reads as "not idle": the probe that cannot
     * answer never authorizes a close. The first unexpected (non-availability)
     * failure is logged once, so a broken probe is diagnosable without
     * spamming the log every poll.
     *
     * @param distro - the distro the terminal lives in.
     * @param terminalId - the launch's `DSH_TERMINAL_ID` mark.
     * @returns the seam's activity observation.
     */
    distroActivity(distro: string, terminalId: string): () => Promise<SubprocessTerminalActivity>;
    /**
     * Run one root-plane sandbox spawn inside the distro.
     *
     * The argv is the profile the root `ctx.sandbox` composed (`lib/sandbox-route.js`
     * matched it). The resident agent runs it — about 2 ms against a one-shot
     * `wsl.exe`'s ~230 ms, which matters because the git routes call it several
     * times per snapshot — and an agent that is out falls back to the same argv
     * over one-shot `wsl.exe --exec`, the way the git and search routes already
     * do. A caller that asked for a live stream (`pipe`/`inherit` stdio) cannot be
     * served by the collected agent handle, so it takes the one-shot path
     * directly.
     *
     * @param route - the rewrite: distro, Linux cwd, argv and env translation.
     * @param spec - the caller's original spawn request.
     * @returns the collected handle, or the shipped one-shot handle.
     */
    private spawnSandboxed;
    /**
     * The environment one one-shot sandbox launch forwards: the caller's entries
     * with the `GIT_*` values already translated, and the relay's own
     * diagnostics forced to UTF-8. Nothing is admitted through `WSLENV`: the
     * translated names ride inside the profile (see `spawnSandboxed`).
     *
     * @param env - the caller's environment.
     * @returns the host launch environment.
     */
    private sandboxOneShotEnv;
    /**
     * Resolve a Layer B WSL placeholder cwd to its real WSL UNC path so
     * `sandboxSpawnRewrite` and `gitSpawnRewrite` route `client-ui-forge` and
     * other host-plane git/sandbox spawns into the distro. Non-WSL placeholders
     * (`ssh-*`) and unreadable markers return undefined safely.
     */
    private remotePlaceholderUncCwd;
    /**
     * Open one host-side process, rewriting three kinds of distro launches into
     * the distro while passing every other request through to `super.spawn`:
     *
     *   1. root-plane `ctx.sandbox` `bwrap` launches (`sandboxSpawnRewrite` ->
     *      {@link spawnSandboxed});
     *   2. git snapshot and sentinel discovery launches (`gitSpawnRewrite` ->
     *      `gitExecutionHandle`, agent-first with one-shot `wsl.exe` fallback and
     *      translated `GIT_*` env);
     *   3. ripgrep file-search launches (`searchSpawnRewrite` ->
     *      `searchExecutionHandle`, agent-first with optional `denyReads`
     *      pre-search guard and one-shot `wsl.exe` fallback).
     *
     * A broken distro surfaces each tool's own error dialect (exit 127 with
     * bootstrap remedy for missing `rg`/`git`, or the missing directory's
     * error), and `denyReads` failures settle with rg's error exit 2.
     *
     * @param spec - the spawn request.
     * @returns the execution handle.
     */
    spawn(spec: SubprocessSpawnSpec): SubprocessHandle;
    /**
     * Route a workspace-files ripgrep spawn whose cwd is an official remote
     * workspace placeholder to rg inside that WSL execution host. Other spawns
     * and ordinary local workspaces return undefined and keep existing routing.
     *
     * @param spec - the original spawn request.
     * @returns a synthetic handle, or undefined when this is not a remote search.
     */
    private spawnRemoteSearch;
    /**
     * Guarded git fallback: when the HOST has no git, resolve the name to the
     * distro sentinel so the change-review pipeline's every spawn (discovery
     * included) routes into the distro instead of dying at the executable
     * lookup. Scoped to the one name — every other consumer's lookup (pwsh,
     * LSP, ripgrep) is untouched — and only on the super's failure, so a
     * machine with Windows git behaves exactly as shipped. See
     * `git-route.ts`'s `DISTRO_GIT_SENTINEL` for the routing side.
     */
    resolveExecutable(command: string, env: Record<string, string> | undefined, signal: AbortSignal | undefined): Promise<string>;
    /**
     * The distro's node, resolved once per distro through the resident's
     * login shell (the resident itself inherits the standard PATH, which a
     * version-manager install is not on). Undefined when the distro has no
     * node or the resident cannot answer — the caller rethrows its own error.
     *
     * @param distro - the distro to resolve in.
     * @param signal - the caller's cancellation.
     * @returns the absolute Linux node path, or undefined.
     */
    private distroNodePath;
    /**
     * The environment one `wsl.exe` launch forwards: the safe list plus every
     * managed `DSH_*` name, admitted through `WSLENV` and never `PATH` — see the
     * WSLENV note in the recipes.
     *
     * @param spec - the launch request whose env is forwarded.
     * @returns the environment the host launch carries.
     */
    forwardedEnv(spec: {
        env?: Record<string, string | undefined> | undefined;
    }): Record<string, string> | Record<string, string | undefined> | undefined;
    /**
     * Whether a terminal request is a `wsl.exe` launch.
     *
     * A bare `argv[0]` is judged by its own name, so the shipped program name and
     * an operator-pinned absolute path both match.
     *
     * @param argv - the request's program and arguments.
     * @returns true when this provider owns the launch.
     */
    launchesDistro(argv?: readonly string[]): boolean;
}
/**
 * The row the loader mounts: registers {@link WslSubprocessRuntime} under the
 * `subprocess` name now, or after an outgoing provision releases.
 *
 * The deferral is what keeps a live enable/update from failing with cordis's
 * duplicate-service error and the plugin manager from rolling the update back;
 * {@link mountTakeover} carries the reasoning. A cold boot takes the immediate
 * branch, so the installed behaviour is unchanged.
 */
export default class WslSubprocessRow {
    static Config: z<Schemastery.ObjectS<NoInfer<{
        /**
         * Distro mode: empty/`"auto"` follows the launch directory, `"default"`
         * forces WSL's default, and an explicit name pins.
         */
        distro: z<string, string, "defined">;
        /** Path to `wsl.exe`; overridable for a non-standard install. */
        wslPath: z<string, string, "defined">;
        /**
         * A shell to pin inside the distro, as an absolute Linux path. Empty — the
         * default — leaves the choice to `wsl.exe`, which starts the distro user's
         * login shell exactly as an interactive `wsl.exe` does.
         */
        shell: z<string, string, "defined">;
        /**
         * Login-shell semantics for a pinned shell. Ignored when no shell is pinned,
         * because then the login shell is the shell.
         */
        loginShell: z<boolean, boolean, "defined">;
        /** Fallback directory when a launch names none; accepts any coordinate system. */
        cwd: z<string, string, "defined">;
        /** Windows directory the `wsl.exe` process itself starts in. */
        hostCwd: z<string, string, "volatile">;
        /** Extra env names to forward into the distro through WSLENV. */
        forwardEnv: z<string[], string[], "defined">;
        /**
         * Give a session opened on a WINDOWS folder a host shell instead of the
         * distro's shell started at `/mnt/<drive>/…`. WSL-folder sessions always
         * get the distro shell — that is this provider's purpose. `false` restores
         * the composition-owned terminal for every session.
         */
        hostSessions: z<boolean, boolean, "defined">;
        /**
         * Let the controller reclaim an idle distro terminal. The terminal is
         * marked at launch (`DSH_TERMINAL_ID` through the existing `WSLENV`
         * forwarding) and its handle's `inspectActivity` is replaced with a
         * distro-side observation: the resident agent scans `/proc` for the
         * marker — a shell with live children is busy, a shell without children
         * is idle. The shipped observation can only answer `unknown` for a distro
         * terminal, and `unknown` never accumulates idle, which is why these
         * terminals had to be closed by hand. When the agent is out the
         * observation answers `unknown` (no reclaim) — a probe that cannot answer
         * must not authorize a close. `false` restores that posture.
         */
        terminalIdleReclaim: z<boolean, boolean, "defined">;
        /**
         * Distro paths hidden from this row's searches. The file-search tools run
         * rg on the resident that no sandbox profile masks, so without this key a
         * `grep` would read what `denyReads` hides from commands and from the file
         * tools. Each entry is resolved inside the distro (`~` and `~/...` expand
         * against the distro user's home), probed once per distro and list and
         * re-run after a short TTL. A search target is judged by the path it
         * resolves to inside the distro, symlinks included: a symlink in the
         * workspace that is named as the target and points into a listed path is
         * refused like the listed path itself. A target that is a listed path is
         * refused with rg's error exit. A listed path inside a target is excluded
         * from the walk, and a one-shot fallback then runs the same excluded argv;
         * that fallback only arises when the resident goes out AFTER the check,
         * because the check itself asks the resident for each target's physical
         * path. A search that cannot be checked — the probe fails, the probe
         * refuses an entry, or a path the check needs does not resolve — is
         * refused rather than run unchecked. A target is also refused while this
         * list is set when it is spelled in a form no exclude can be written
         * against — outside the working directory, with `..`, a doubled slash or
         * a `./` segment, as an absolute path with a trailing slash, or as an
         * absolute path while the working directory is reached through a symlink
         * — because an exclude is matched against the names rg gives the files,
         * and those follow the spelling. The search tools then reach the working
         * directory only, by a relative path when a symlink is on the way; a
         * search elsewhere belongs in a shell command, whose confined profile
         * hides the listed paths.
         *
         * This row reads its own copy, for its searches only: the `wsl-shell` row
         * reads its copy for confined commands and the `wsl-fs` row reads its
         * copy for the file tools. Write the same list on all three rows. Default
         * empty: nothing is hidden, no probe runs and the search argv is
         * unchanged.
         */
        denyReads: z<string[], string[], "defined">;
        /** Same placeholder store configured on fs-routing; searches there run rg on the WSL exec host. */
        remoteWorkspaceStore: z<string, string, "defined">;
    }>>, Schemastery.ObjectT<NoInfer<{
        /**
         * Distro mode: empty/`"auto"` follows the launch directory, `"default"`
         * forces WSL's default, and an explicit name pins.
         */
        distro: z<string, string, "defined">;
        /** Path to `wsl.exe`; overridable for a non-standard install. */
        wslPath: z<string, string, "defined">;
        /**
         * A shell to pin inside the distro, as an absolute Linux path. Empty — the
         * default — leaves the choice to `wsl.exe`, which starts the distro user's
         * login shell exactly as an interactive `wsl.exe` does.
         */
        shell: z<string, string, "defined">;
        /**
         * Login-shell semantics for a pinned shell. Ignored when no shell is pinned,
         * because then the login shell is the shell.
         */
        loginShell: z<boolean, boolean, "defined">;
        /** Fallback directory when a launch names none; accepts any coordinate system. */
        cwd: z<string, string, "defined">;
        /** Windows directory the `wsl.exe` process itself starts in. */
        hostCwd: z<string, string, "volatile">;
        /** Extra env names to forward into the distro through WSLENV. */
        forwardEnv: z<string[], string[], "defined">;
        /**
         * Give a session opened on a WINDOWS folder a host shell instead of the
         * distro's shell started at `/mnt/<drive>/…`. WSL-folder sessions always
         * get the distro shell — that is this provider's purpose. `false` restores
         * the composition-owned terminal for every session.
         */
        hostSessions: z<boolean, boolean, "defined">;
        /**
         * Let the controller reclaim an idle distro terminal. The terminal is
         * marked at launch (`DSH_TERMINAL_ID` through the existing `WSLENV`
         * forwarding) and its handle's `inspectActivity` is replaced with a
         * distro-side observation: the resident agent scans `/proc` for the
         * marker — a shell with live children is busy, a shell without children
         * is idle. The shipped observation can only answer `unknown` for a distro
         * terminal, and `unknown` never accumulates idle, which is why these
         * terminals had to be closed by hand. When the agent is out the
         * observation answers `unknown` (no reclaim) — a probe that cannot answer
         * must not authorize a close. `false` restores that posture.
         */
        terminalIdleReclaim: z<boolean, boolean, "defined">;
        /**
         * Distro paths hidden from this row's searches. The file-search tools run
         * rg on the resident that no sandbox profile masks, so without this key a
         * `grep` would read what `denyReads` hides from commands and from the file
         * tools. Each entry is resolved inside the distro (`~` and `~/...` expand
         * against the distro user's home), probed once per distro and list and
         * re-run after a short TTL. A search target is judged by the path it
         * resolves to inside the distro, symlinks included: a symlink in the
         * workspace that is named as the target and points into a listed path is
         * refused like the listed path itself. A target that is a listed path is
         * refused with rg's error exit. A listed path inside a target is excluded
         * from the walk, and a one-shot fallback then runs the same excluded argv;
         * that fallback only arises when the resident goes out AFTER the check,
         * because the check itself asks the resident for each target's physical
         * path. A search that cannot be checked — the probe fails, the probe
         * refuses an entry, or a path the check needs does not resolve — is
         * refused rather than run unchecked. A target is also refused while this
         * list is set when it is spelled in a form no exclude can be written
         * against — outside the working directory, with `..`, a doubled slash or
         * a `./` segment, as an absolute path with a trailing slash, or as an
         * absolute path while the working directory is reached through a symlink
         * — because an exclude is matched against the names rg gives the files,
         * and those follow the spelling. The search tools then reach the working
         * directory only, by a relative path when a symlink is on the way; a
         * search elsewhere belongs in a shell command, whose confined profile
         * hides the listed paths.
         *
         * This row reads its own copy, for its searches only: the `wsl-shell` row
         * reads its copy for confined commands and the `wsl-fs` row reads its
         * copy for the file tools. Write the same list on all three rows. Default
         * empty: nothing is hidden, no probe runs and the search argv is
         * unchanged.
         */
        denyReads: z<string[], string[], "defined">;
        /** Same placeholder store configured on fs-routing; searches there run rg on the WSL exec host. */
        remoteWorkspaceStore: z<string, string, "defined">;
    }>>, "plain">;
    /**
     * @param ctx - the row's context; it owns the provider's provision.
     * @param config - the schema-validated row config.
     */
    constructor(ctx: Context, config: WslSubprocessConfig);
}
export {};
