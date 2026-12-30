/**
 * Windows-host user skills for Layer B (execution-host) sessions.
 *
 * When a Layer B agent's only machine is the WSL execution host, upstream
 * `@deepseek-ai/dsh-tool-skill` sets `hostIsOnlyMachine` and
 * `@deepseek-ai/dsh-skill-filesystem` reads user roots from that machine's
 * home: `/home/<distro-user>/.dsh/skills` and `~/.agents/skills`. A desktop
 * install keeps its user skills on the Windows host instead, so the distro
 * roots are absent and every user skill silently drops out of the catalog.
 *
 * This row registers one additional skill provider for that exact lookup
 * shape. It delegates discovery and parsing to the real upstream filesystem
 * provider configured with the Windows host user directories, then re-labels
 * each result with the execution-host handle and the `/mnt/<drive>/…` Linux
 * path the distro sees, so `dsh-tool-skill`'s only-machine resource check
 * accepts it. Standard sessions, switchable sessions, and non-WSL execution
 * hosts receive nothing from this provider: upstream already scans host roots
 * for them, or their own machine home is the right root.
 *
 * Host roots are ranked one step ahead of the distro's same-source roots (399 / 499
 * against upstream's 400 / 500: lower number wins) so the host copy wins a same-name tie, and the
 * wrapped provider watches them: a change under a host root invalidates the
 * catalog through the provider control until {@link SkillProvider.dispose} closes
 * the watchers.
 *
 * This is a TypeScript source built to `lib/wsl-host-skills.js`; edit THIS
 * file and run `pnpm run build` — the artifact under `lib/` is generated, and
 * `pnpm test` fails when it drifts.
 *
 * @module dsh-plugin-wsl-env/wsl-host-skills
 */
import type { Context } from "@deepseek-ai/cordis";
/** Loader row identity. */
export declare const name = "wsl-host-skills";
/** Skill provider name registered on `ctx.skills`; also shown in skill definitions. */
export declare const WSL_HOST_SKILL_PROVIDER = "wsl-host-user-skills";
/** Structural copy of the upstream skill caller context this provider reads. */
interface SkillLookupOptions {
    readonly cwd?: string | undefined;
    readonly host?: string | undefined;
    readonly hostIsOnlyMachine?: boolean | undefined;
    readonly signal?: AbortSignal | undefined;
}
/** Structural copy of the upstream resource base. */
type SkillResourceBase = {
    readonly kind: "directory";
    readonly path: string;
    readonly host?: string;
} | {
    readonly kind: "url";
    readonly url: string;
} | {
    readonly kind: "opaque";
    readonly description: string;
};
/** Structural copy of one upstream skill candidate. */
interface SkillCandidate {
    readonly path?: string;
    readonly name: string;
    readonly description: string;
    readonly whenToUse?: string;
    readonly invocation: {
        readonly modelInvocable: boolean;
        readonly userInvocable: boolean;
    };
    readonly source: string;
    readonly provider: string;
    readonly resourceBase?: SkillResourceBase;
    readonly rank: number;
    readonly locator: unknown;
    readonly metadata?: Readonly<Record<string, unknown>>;
}
/** Structural copy of one loaded upstream skill definition. */
interface SkillDefinition {
    readonly path?: string;
    readonly name: string;
    readonly description: string;
    readonly whenToUse?: string;
    readonly invocation: {
        readonly modelInvocable: boolean;
        readonly userInvocable: boolean;
    };
    readonly source: string;
    readonly provider: string;
    readonly resourceBase?: SkillResourceBase;
    readonly content: string;
    readonly metadata?: Readonly<Record<string, unknown>>;
}
/** Provider lifecycle handed in by `ctx.skills.registerProvider`. */
interface SkillProviderControl {
    readonly signal: AbortSignal;
    readonly invalidate: () => void;
}
/** Minimal provider contract shared with upstream `dsh-skill`. */
interface SkillProvider {
    readonly name: string;
    list(options: SkillLookupOptions): Promise<readonly SkillCandidate[] | {
        readonly candidates: readonly SkillCandidate[];
        readonly complete: boolean;
    }>;
    get(candidate: SkillCandidate, options: SkillLookupOptions): Promise<SkillDefinition | undefined>;
    /** Close the wrapped provider's watchers; the registry calls it on dispose. */
    dispose(): Promise<void>;
}
/** Operations the wrapped upstream filesystem provider exposes to this module. */
interface InnerSkillProvider {
    list(options: SkillLookupOptions): Promise<readonly SkillCandidate[] | {
        readonly candidates: readonly SkillCandidate[];
        readonly complete: boolean;
    }>;
    get(candidate: SkillCandidate, options: SkillLookupOptions): Promise<SkillDefinition | undefined>;
    dispose(): Promise<void>;
}
/** Module shape of `@deepseek-ai/dsh-skill-filesystem` read at runtime. */
export interface SkillFilesystemModule {
    readonly FileSystemSkillProvider: new (ctx: Context, control: SkillProviderControl, config: {
        readonly providerName: string;
        readonly includeDefaultRoots: boolean;
        readonly customSkillDirs: string[];
        readonly watch: boolean;
    }) => InnerSkillProvider;
}
/** Test and environment seams for {@link createWslHostSkillsProvider}. */
export interface HostUserSkillsOptions {
    /** Windows user home; defaults to `os.homedir()`. */
    readonly home?: string;
    /** Environment read for `DSH_HOME` / `DSH_AGENTS_HOME`; defaults to `process.env`. */
    readonly env?: Readonly<Record<string, string | undefined>>;
    /** Explicit DSH home; defaults to `$DSH_HOME` or `<home>/.dsh`. */
    readonly dshHome?: string;
    /** Explicit shared agents home; defaults to `$DSH_AGENTS_HOME` or `<home>/.agents`. */
    readonly agentsHome?: string;
    /** Windows path → the distro's view of it; defaults to `/mnt/<drive>/…`. */
    readonly toLinuxPath?: (windowsPath: string) => string | undefined;
    /** Whether a host handle names a WSL execution host; defaults to the plugin handle convention. */
    readonly isWslHost?: (ctx: Context, host: string) => boolean;
    /** Existence probe for the unmapped-root warning; defaults to `existsSync`. */
    readonly exists?: (path: string) => boolean;
}
/** Optional explicit roots; production leaves this empty and reads the environment. */
export interface HostUserSkillRootOverrides {
    readonly dshHome?: string | undefined;
    readonly agentsHome?: string | undefined;
}
/**
 * The Windows host user skill roots upstream would read: `$DSH_HOME/skills` and
 * `$DSH_AGENTS_HOME/skills`, each falling back to `<home>/.dsh` / `<home>/.agents`.
 * @param env - the environment the variables come from.
 * @param home - the host user home.
 * @param overrides - explicit roots for tests.
 * @returns the two skill directories.
 */
export declare function hostUserSkillRoots(env: Readonly<Record<string, string | undefined>>, home: string, overrides?: HostUserSkillRootOverrides): {
    readonly dsh: string;
    readonly agents: string;
};
/**
 * Host user skill roots that exist but have no `/mnt/<drive>` view in the
 * distro, so `wsl-host-skills` skips them wholesale. An absent root is "no
 * skills", not a failure, and is not reported.
 * @param env - the environment the variables come from.
 * @param home - the host user home.
 * @param overrides - explicit roots for tests.
 * @param exists - existence probe; defaults to `existsSync`.
 * @returns `root (no-wsl-mount-mapping)` for every unmapped existing root.
 */
export declare function hostSkillRootMappingProblems(env: Readonly<Record<string, string | undefined>>, home?: string, overrides?: HostUserSkillRootOverrides, exists?: (path: string) => boolean): string[];
/**
 * Create the Windows-host user-skills provider for WSL-only-machine lookups.
 * @param ctx - plugin context, read only for WSL handle detection and warning logs.
 * @param control - provider lifecycle handed in by `ctx.skills.registerProvider`.
 * @param skillFilesystem - the real upstream `@deepseek-ai/dsh-skill-filesystem` module.
 * @param options - environment and path seams; production leaves this empty.
 * @returns a skill provider that is inert outside WSL-only-machine lookups.
 */
export declare function createWslHostSkillsProvider(ctx: Context, control: SkillProviderControl, skillFilesystem: SkillFilesystemModule, options?: HostUserSkillsOptions): SkillProvider;
/**
 * Mount the row: register the Windows-host user-skills provider whenever the
 * harness provides `ctx.skills`. A host without the skills service, or without
 * the upstream filesystem provider package, keeps the row a no-op.
 * @param ctx - the row's composition context.
 */
export declare function apply(ctx: Context): void;
export {};
