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
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, join, relative } from "node:path";
import { windowsToLinuxMount } from "./paths.js";
import { resolveDshHome } from "./state-io.js";
import { isWslHost as defaultIsWslHost } from "./wsl-hosts.js";

/** Loader row identity. */
export const name = "wsl-host-skills";

/** Skill provider name registered on `ctx.skills`; also shown in skill definitions. */
export const WSL_HOST_SKILL_PROVIDER = "wsl-host-user-skills";

const USER_DSH_RANK = 399;
const USER_AGENTS_RANK = 499;

/** Structural copy of the upstream skill caller context this provider reads. */
interface SkillLookupOptions {
  readonly cwd?: string | undefined;
  readonly host?: string | undefined;
  readonly hostIsOnlyMachine?: boolean | undefined;
  readonly signal?: AbortSignal | undefined;
}

/** Structural copy of the upstream resource base. */
type SkillResourceBase =
  | { readonly kind: "directory"; readonly path: string; readonly host?: string }
  | { readonly kind: "url"; readonly url: string }
  | { readonly kind: "opaque"; readonly description: string };

/** Structural copy of one upstream skill candidate. */
interface SkillCandidate {
  readonly path?: string;
  readonly name: string;
  readonly description: string;
  readonly whenToUse?: string;
  readonly invocation: { readonly modelInvocable: boolean; readonly userInvocable: boolean };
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
  readonly invocation: { readonly modelInvocable: boolean; readonly userInvocable: boolean };
  readonly source: string;
  readonly provider: string;
  readonly resourceBase?: SkillResourceBase;
  readonly content: string;
  readonly metadata?: Readonly<Record<string, unknown>>;
}

/** Structural slice of `ctx.skills` used to register one provider. */
interface SkillsRegistry {
  registerProvider(create: (control: SkillProviderControl) => SkillProvider): () => void;
}

/** Provider lifecycle handed in by `ctx.skills.registerProvider`. */
interface SkillProviderControl {
  readonly signal: AbortSignal;
  readonly invalidate: () => void;
}

/** Minimal provider contract shared with upstream `dsh-skill`. */
interface SkillProvider {
  readonly name: string;
  list(options: SkillLookupOptions): Promise<readonly SkillCandidate[] | { readonly candidates: readonly SkillCandidate[]; readonly complete: boolean }>;
  get(candidate: SkillCandidate, options: SkillLookupOptions): Promise<SkillDefinition | undefined>;
  /** Close the wrapped provider's watchers; the registry calls it on dispose. */
  dispose(): Promise<void>;
}

/** Operations the wrapped upstream filesystem provider exposes to this module. */
interface InnerSkillProvider {
  list(options: SkillLookupOptions): Promise<readonly SkillCandidate[] | { readonly candidates: readonly SkillCandidate[]; readonly complete: boolean }>;
  get(candidate: SkillCandidate, options: SkillLookupOptions): Promise<SkillDefinition | undefined>;
  dispose(): Promise<void>;
}

/** Module shape of `@deepseek-ai/dsh-skill-filesystem` read at runtime. */
export interface SkillFilesystemModule {
  readonly FileSystemSkillProvider: new (
    ctx: Context,
    control: SkillProviderControl,
    config: {
      readonly providerName: string;
      readonly includeDefaultRoots: boolean;
      readonly customSkillDirs: string[];
      readonly watch: boolean;
    },
  ) => InnerSkillProvider;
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

/**
 * Whether `target` is equal to or inside `root`.
 * @param root - candidate ancestor.
 * @param target - candidate path.
 * @returns true when `target` lies under `root`.
 */
function isInside(root: string, target: string): boolean {
  const rel = relative(root, target);
  return rel === "" || (!rel.startsWith("..") && !isAbsolute(rel));
}

/**
 * Map one upstream candidate into the WSL execution host's coordinate and rank.
 * @param candidate - candidate returned by the wrapped local provider.
 * @param host - WSL execution-host handle driving this lookup.
 * @param roots - Windows user skill directories, for source classification.
 * @param toLinuxPath - Windows-to-distro path mapper.
 * @returns the relabelled candidate, or undefined when no distro path exists.
 */
function relabelCandidate(
  candidate: SkillCandidate,
  host: string,
  roots: { readonly dsh: string; readonly agents: string },
  toLinuxPath: (windowsPath: string) => string | undefined,
): SkillCandidate | undefined {
  const base = candidate.resourceBase;
  if (base?.kind !== "directory") return undefined;
  const windowsPath = candidate.path;
  const linuxPath = windowsPath === undefined ? undefined : toLinuxPath(windowsPath);
  if (windowsPath !== undefined && linuxPath === undefined) return undefined;
  const isDsh = isInside(roots.dsh, base.path);
  const isAgents = !isDsh && isInside(roots.agents, base.path);
  if (!isDsh && !isAgents) return undefined;
  const linuxBase = toLinuxPath(base.path);
  if (linuxBase === undefined) return undefined;
  return {
    ...candidate,
    path: linuxPath,
    source: isDsh ? "user-dsh" : "user-agents",
    rank: isDsh ? USER_DSH_RANK : USER_AGENTS_RANK,
    resourceBase: { kind: "directory", path: linuxBase, host },
  };
}

/**
 * Map one loaded definition into the WSL execution host's coordinates.
 * @param definition - definition returned by the wrapped local provider.
 * @param host - WSL execution-host handle driving this lookup.
 * @param toLinuxPath - Windows-to-distro path mapper.
 * @returns the relabelled definition, or undefined when no distro path exists.
 */
function relabelDefinition(
  definition: SkillDefinition,
  host: string,
  toLinuxPath: (windowsPath: string) => string | undefined,
): SkillDefinition | undefined {
  const base = definition.resourceBase;
  if (base?.kind !== "directory") return undefined;
  const windowsPath = definition.path;
  const linuxPath = windowsPath === undefined ? undefined : toLinuxPath(windowsPath);
  if (windowsPath !== undefined && linuxPath === undefined) return undefined;
  const linuxBase = toLinuxPath(base.path);
  if (linuxBase === undefined) return undefined;
  return {
    ...definition,
    path: linuxPath,
    resourceBase: { kind: "directory", path: linuxBase, host },
  };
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
export function hostUserSkillRoots(
  env: Readonly<Record<string, string | undefined>>,
  home: string,
  overrides: HostUserSkillRootOverrides = {},
): { readonly dsh: string; readonly agents: string } {
  const configuredAgents = env.DSH_AGENTS_HOME?.trim() ?? "";
  return {
    dsh: join(overrides.dshHome ?? resolveDshHome(env, home), "skills"),
    agents: join(overrides.agentsHome ?? (configuredAgents.length > 0 ? configuredAgents : join(home, ".agents")), "skills"),
  };
}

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
export function hostSkillRootMappingProblems(
  env: Readonly<Record<string, string | undefined>>,
  home: string = homedir(),
  overrides: HostUserSkillRootOverrides = {},
  exists: (path: string) => boolean = existsSync,
): string[] {
  const roots = hostUserSkillRoots(env, home, overrides);
  const problems: string[] = [];
  for (const root of [roots.dsh, roots.agents]) {
    if (windowsToLinuxMount(root) !== undefined) continue;
    if (!exists(root)) continue;
    problems.push(`${root} (no-wsl-mount-mapping)`);
  }
  return problems;
}

/**
 * Create the Windows-host user-skills provider for WSL-only-machine lookups.
 * @param ctx - plugin context, read only for WSL handle detection and warning logs.
 * @param control - provider lifecycle handed in by `ctx.skills.registerProvider`.
 * @param skillFilesystem - the real upstream `@deepseek-ai/dsh-skill-filesystem` module.
 * @param options - environment and path seams; production leaves this empty.
 * @returns a skill provider that is inert outside WSL-only-machine lookups.
 */
export function createWslHostSkillsProvider(
  ctx: Context,
  control: SkillProviderControl,
  skillFilesystem: SkillFilesystemModule,
  options: HostUserSkillsOptions = {},
): SkillProvider {
  const home = options.home ?? homedir();
  const env = options.env ?? process.env;
  const roots = hostUserSkillRoots(env, home, { dshHome: options.dshHome, agentsHome: options.agentsHome });
  const dshSkills = roots.dsh;
  const agentsSkills = roots.agents;
  const toLinuxPath = options.toLinuxPath ?? windowsLinuxPath;
  const isWslHost = options.isWslHost ?? defaultIsWslHost;

  const logger = {
    warn: (...args: unknown[]): void => {
      try {
        (ctx.logger as { warn?: (...values: unknown[]) => void } | undefined)?.warn?.(...args);
      } catch {
        // Logging must never break skill discovery.
      }
    },
  };
  // The wrapped provider only needs a logger and an absent local fs service;
  // staying off the root ctx keeps its construction free of extra effects.
  const innerCtx = { get: () => undefined, logger, inject: () => {} } as unknown as Context;
  const inner = new skillFilesystem.FileSystemSkillProvider(innerCtx, control, {
    providerName: WSL_HOST_SKILL_PROVIDER,
    includeDefaultRoots: false,
    customSkillDirs: [dshSkills, agentsSkills],
    watch: true,
  });
  for (const problem of hostSkillRootMappingProblems(env, home, { dshHome: options.dshHome, agentsHome: options.agentsHome }, options.exists)) {
    logger.warn(`wsl-host-skills: skipping host user skill root ${problem}; the distro cannot see it, so put DSH_HOME / DSH_AGENTS_HOME on a Windows drive or use the default %USERPROFILE% roots`);
  }

  const localOptions = (optionsIn: SkillLookupOptions): SkillLookupOptions => ({
    ...(optionsIn.signal === undefined ? {} : { signal: optionsIn.signal }),
  });

  return {
    name: WSL_HOST_SKILL_PROVIDER,
    async list(lookup) {
      const host = lookup.host;
      if (host === undefined || lookup.hostIsOnlyMachine !== true || !isWslHost(ctx, host)) return [];
      const found = await inner.list(localOptions(lookup));
      const observation = found as { readonly candidates: readonly SkillCandidate[]; readonly complete: boolean };
      const candidates = Array.isArray(found) ? found : observation.candidates;
      const complete = Array.isArray(found) ? true : observation.complete;
      const mapped: SkillCandidate[] = [];
      for (const candidate of candidates) {
        const transformed = relabelCandidate(candidate, host, roots, toLinuxPath);
        if (transformed !== undefined) mapped.push(transformed);
      }
      return complete ? mapped : { candidates: mapped, complete: false };
    },
    async get(candidate, lookup) {
      const host = lookup.host;
      if (host === undefined || lookup.hostIsOnlyMachine !== true || !isWslHost(ctx, host)) return undefined;
      const definition = await inner.get(candidate, localOptions(lookup));
      if (definition === undefined) return undefined;
      return relabelDefinition(definition, host, toLinuxPath);
    },
    dispose: () => inner.dispose(),
  };
}

/** Windows drive path to the default WSL automount view of it. */
function windowsLinuxPath(windowsPath: string): string | undefined {
  return windowsToLinuxMount(windowsPath);
}

/** Structural logger face used by the row installer. */
interface LoggerFace {
  debug?(message: string): void;
  warn?(message: string): void;
}

/** Error message without trusting the thrown value. */
function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * Mount the row: register the Windows-host user-skills provider whenever the
 * harness provides `ctx.skills`. A host without the skills service, or without
 * the upstream filesystem provider package, keeps the row a no-op.
 * @param ctx - the row's composition context.
 */
export function apply(ctx: Context): void {
  if (typeof ctx.inject !== "function") return;
  ctx.inject(["skills"], (scope) => {
    const skills = (scope.get?.("skills") ?? (scope as unknown as { skills?: SkillsRegistry }).skills) as SkillsRegistry | undefined;
    if (skills === undefined || typeof skills.registerProvider !== "function") return;
    let unregister: (() => void) | undefined;
    let disposed = false;
    const stop = (): void => {
      disposed = true;
      const current = unregister;
      unregister = undefined;
      if (current === undefined) return;
      try {
        current();
      } catch {
        // Disposal is best effort; the registry owns the provider lifetime.
      }
    };
    const scopeEffect = typeof scope.effect === "function" ? scope.effect.bind(scope) : undefined;
    if (scopeEffect !== undefined) scopeEffect(() => () => stop(), "wsl-host-skills: provider");
    void (async () => {
      let module: SkillFilesystemModule;
      try {
        module = await import("@deepseek-ai/dsh-skill-filesystem") as unknown as SkillFilesystemModule;
      } catch (error) {
        (ctx.logger as LoggerFace | undefined)?.debug?.(
          `wsl-host-skills: @deepseek-ai/dsh-skill-filesystem is unavailable (${errorMessage(error)})`,
        );
        return;
      }
      if (disposed) return;
      try {
        const registered = skills.registerProvider((control) => createWslHostSkillsProvider(scope as unknown as Context, control, module));
        if (disposed) {
          registered();
          return;
        }
        unregister = registered;
      } catch (error) {
        (ctx.logger as LoggerFace | undefined)?.warn?.(
          `wsl-host-skills: could not register the host user-skills provider (${errorMessage(error)})`,
        );
      }
    })();
  });
}
