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
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { isWslUnc } from "./paths.js";
import { defaultDistro, listRunningDistros, runCapture } from "./wsl.js";
import { distroOfUnc, isDefaultDistro, pinnedDistro } from "./distro-route.js";
import { distroFromWslHandle } from "./remote-terminal.js";
import { workspaceWslDistro } from "./shell-env.js";
import { bwrapFailure, bwrapUsable, missingBwrapRemedy } from "./sandbox-core.js";
import { sessionScopeProblem, sessionScopeProbeScript, sessionScopeSweepScript } from "./session-scope.js";
import { installMessagesLocale } from "./messages.js";
import { mapRemoteWorkspaceLocalPathSync, resolveRemoteWorkspaceStore } from "./remote-workspace-files.js";
import { resolveDshHome } from "./state-io.js";
import { hostSkillRootMappingProblems } from "./wsl-host-skills.js";

export const name = "wsl-preflight";

export const Config = z.object({
  /**
   * Distro to preflight. Empty/`"auto"` follows the session workspace; an
   * explicit name pins; `"default"` forces WSL's default.
   */
  distro: z.string().default(""),
  /** The `wsl.exe` path the probe spawns; keep in step with the providers' `wslPath`. */
  wslPath: z.string().default("wsl.exe"),
  /** Whether the session-start sandbox preflight runs at all. */
  sandbox: z.boolean().default(true),
  /**
   * Whether the preflight also checks the session-runtime prerequisites
   * (systemd PID 1, the user manager, `systemd-run`, Linger). Defaults to
   * `"auto"` matching the shipped `sessionSandbox: auto` (warns with the remedy
   * and notes per-command fallback when missing); `"true"` requires systemd
   * strictly; turn it off (`false`) when the profile opts out of the session
   * runtime.
   */
  sessionSandbox: z.union([z.boolean(), z.const("auto")]).default("auto"),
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
  startup: z.boolean().default(true),
  /** Same remote-workspace placeholder store as fs-routing; empty ignores placeholders. */
  remoteWorkspaceStore: z.string().default(""),
});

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

/** Distros whose stale-scope sweep has already run in this process. */
const sweptDistros = new Set<string>();

/** The one instruction a blocked remedy needs; the model must not install packages unasked. */
const OPERATOR = "operator action: ask the user before running a remedy";

/**
 * Mark a blocked verdict's remedy as user-owned action.
 *
 * @param message - the composed problem and remedy.
 * @returns the model-facing sentence.
 */
const blocked = (message: string): string =>
  `${message.replace(/[.\s]+$/u, "")} (${OPERATOR}).`;

/**
 * Stop `dsh-wsl-*.scope` units a crashed app left behind. A scope is stale
 * when its cgroup has no `wsl-agent.sh`; a live agent means another session
 * still owns it. Advisory: a failed spawn re-arms the distro for the next
 * session, and the once-per-distro cache keeps the cost off the normal path.
 *
 * @param wslPath - the `wsl.exe` path.
 * @param distro - the resolved distro.
 */
const sweepStaleScopes = (wslPath: string, distro: string): void => {
  if (sweptDistros.has(distro)) return;
  sweptDistros.add(distro);
  void runCapture([wslPath, "-d", distro, "--exec", "sh", "-c", sessionScopeSweepScript()]).catch(() => {
    sweptDistros.delete(distro);
  });
};

/**
 * The slice of a created agent this service inspects; the harness's agent
 * object is structural here, the same view `auto-preset` uses.
 */
interface PreflightAgent {
  /** The agent's id. */
  id: string;
  /** The session stub, when mounted. */
  session?: { header?: { cwd?: string | undefined } } | undefined;
  /**
   * The agent's own context, when the harness exposes it. Used to publish the
   * advisory into the session's runtime context; absent in the unit tests and
   * on a harness without the `systemPrompt` seam, where the log line stands
   * alone.
   */
  ctx?: {
    inject?: (names: string[], install: (scope: PreflightPromptScope) => void) => unknown,
  } | undefined;
}

/** The slice of a session context that can carry the advisory. */
interface PreflightPromptScope {
  systemPrompt: {
    context: (entry: { name: string, order: number, text: () => string }) => unknown,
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
    debug?: (message: string) => void,
    warn?: (message: string) => void,
  },
  agents?: { list: () => PreflightAgent[] },
  /** The preset's own filesystem (`wsl-fs`), as far as the skill-root check reads it; absent in the unit tests. */
  fs?: SkillReadFs,
  on: (event: "agent/created", listener: (payload: { agent?: PreflightAgent } | undefined) => void) => () => boolean,
};

/** The three reads the skill-root check needs from the preset's filesystem. */
interface SkillReadFs {
  resolve: (path: string, opts?: { signal?: AbortSignal }) => Promise<{ displayPath: string }>,
  stat: (target: { displayPath: string }, signal?: AbortSignal) => Promise<{ type: string } | undefined>,
  listDir: (target: { displayPath: string }, signal?: AbortSignal) => Promise<unknown[]>,
}

/** Upstream reads an absent skill root as "no skills", not as a failure. */
const ABSENT_SKILL_ROOT_CODES = new Set(["FS_NOT_FOUND", "FS_NOT_DIRECTORY", "ENOENT", "ENOTDIR"]);

/** Bound on the `.git` walk: a session cwd deeper than this is pathological. */
const MAX_PROJECT_DEPTH = 32;

/**
 * The code a filesystem error carries, whatever dialect it speaks.
 * @param error - a thrown value.
 * @returns the code, or an empty string.
 */
const errorCode = (error: unknown): string =>
  typeof error === "object" && error !== null && "code" in error && typeof error.code === "string" ? error.code : "";

/**
 * The skill roots upstream `skill-filesystem` scans for a session, spelled the
 * way it spells them: the project's `.dsh/skills` and `.agents/skills` under
 * the nearest `.git` ancestor of the cwd, then the user's `~/.dsh/skills` and
 * `~/.agents/skills` (`DSH_HOME` / `DSH_AGENTS_HOME` honoured as upstream
 * honours them). The project walk answers through the preset's own
 * filesystem, so it follows the same coordinate rules as the discovery it
 * guards; the user roots are host paths that the filesystem maps into the
 * distro. A cwd with no `.git` ancestor yields no project roots, exactly as
 * upstream falls back to the cwd itself only when it can find one.
 * @param fs - the preset's filesystem.
 * @param cwd - the session's workspace.
 * @returns the roots to read.
 */
const skillRootsOf = async (fs: SkillReadFs, cwd: string): Promise<string[]> => {
  const roots: string[] = [];
  let dir = cwd;
  for (let depth = 0; depth < MAX_PROJECT_DEPTH; depth += 1) {
    const parent = dirname(dir);
    if (parent === dir) break;
    let isProject = false;
    try {
      const git = await fs.resolve(join(dir, ".git"));
      isProject = (await fs.stat(git))?.type === "directory";
    } catch (error) {
      if (!ABSENT_SKILL_ROOT_CODES.has(errorCode(error))) throw error;
    }
    if (isProject) {
      roots.push(join(dir, ".dsh", "skills"), join(dir, ".agents", "skills"));
      break;
    }
    dir = parent;
  }
  const home = homedir();
  roots.push(join(resolveDshHome(process.env, home), "skills"), join(process.env.DSH_AGENTS_HOME ?? join(home, ".agents"), "skills"));
  return roots;
};

/**
 * Read every skill root once, the way discovery does: resolve, then list. An
 * absent root is "no skills", not a failure; anything else names the root and
 * its code, because upstream only logs that line to the app log and the
 * session sees nothing but a silent gap in its catalog.
 * @param fs - the preset's filesystem.
 * @param cwd - the session's workspace.
 * @returns the failing roots with their codes, or undefined when every root reads.
 */
export const skillRootProblems = async (fs: SkillReadFs, cwd: string): Promise<string[]> => {
  const failed: string[] = [];
  for (const root of await skillRootsOf(fs, cwd)) {
    try {
      const target = await fs.resolve(root);
      await fs.listDir(target);
    } catch (error) {
      if (ABSENT_SKILL_ROOT_CODES.has(errorCode(error))) continue;
      failed.push(`${root} (${errorCode(error) || "unknown error"})`);
    }
  }
  return failed;
};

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
export function hostSkillRootMappingAdvisory(
  distroNative: boolean,
  env: Readonly<Record<string, string | undefined>> = process.env,
  home: string = homedir(),
  exists: (path: string) => boolean = existsSync,
): string | undefined {
  if (!distroNative) return undefined;
  const unmapped = hostSkillRootMappingProblems(env, home, {}, exists);
  if (unmapped.length === 0) return undefined;
  return `wsl-preflight: host user skill roots have no /mnt/<drive> mapping — ${unmapped.join("; ")}. The wsl-host-skills provider skips them in this session; put DSH_HOME / DSH_AGENTS_HOME on a Windows drive, or rely on the default %USERPROFILE% roots.`;
}

/**
 * Mount the preflight service.
 *
 * @param ctx - the cordis context.
 * @param config - the schema-validated plugin config.
 */
export async function apply(ctx: PreflightContext, config: PreflightConfig = {}): Promise<void> {
  // Before the sandbox early return: the advisories' language follows the
  // harness locale even when this profile runs without the preflight's own
  // probes (the shell and fs rows install the same wiring themselves).
  installMessagesLocale(ctx);
  if (!(config.sandbox ?? true)) return;
  const wslPath = config.wslPath ?? "wsl.exe";
  const warn = (message: string) => ctx.logger?.warn?.(message);

  /**
   * Publish one advisory: the log line always, plus — when the verdict is
   * blocked and the harness exposes the agent's `systemPrompt` — a
   * session-scoped runtime-context entry, so the failure is visible to the
   * session instead of only in the app log. A ready verdict is log-only: it is
   * not an action and does not belong in the model's context.
   *
   * @param agent - the session that just opened.
   * @param message - the advisory, remedy included.
   * @param level - `warn` for a blocked environment; `info` for the ready line, which is confirmation, not a complaint.
   * @param noticeName - the session context entry name; distinct notices must not share a name, because a scoped layer merges by name and would overwrite the earlier warning.
   */
  const announce = (agent: PreflightAgent, message: string, level: "warn" | "info" = "warn", noticeName = "wsl-preflight"): void => {
    announceLog(message, level);
    if (level !== "warn") return;
    const agentCtx = agent.ctx;
    if (agentCtx === undefined || typeof agentCtx.inject !== "function") return;
    try {
      agentCtx.inject(["systemPrompt"], (scope) => {
        scope.systemPrompt.context({ name: noticeName, order: 200, text: () => message });
      });
    } catch (error) {
      ctx.logger?.debug?.(`wsl-preflight: could not publish the notice to the session (${(error as Error)?.message ?? error})`);
    }
  };

  /**
   * Messages already logged in this process. The FIRST announcement of a
   * message logs it — load pass or session, whichever settles first (a session
   * opening during the load pass's running-list read starts its own flight);
   * later announcements of the same message skip the duplicate line. A blocked
   * verdict still lands as each session's runtime-context entry.
   */
  const loggedMessages = new Set<string>();

  /**
   * The log-only half of {@link announce}: a blocked environment warns, a ready
   * verdict debugs. A message already logged is skipped so neither a session
   * after the load pass nor the load pass after an early session repeats the
   * same line.
   *
   * @param message - the advisory or ready line.
   * @param level - `warn` for a blocked environment; `info` for the ready line.
   */
  const announceLog = (message: string, level: "warn" | "info"): void => {
    if (loggedMessages.has(message)) return;
    loggedMessages.add(message);
    if (level === "info") {
      ctx.logger?.debug?.(message);
    } else {
      warn(message);
    }
  };

  /**
   * Ask the distro's session-runtime probe. Only a recognized refusal is a
   * verdict: an empty or unfamiliar answer means "cannot tell" (a fixture, an
   * old image, a wedged shell) and stays at debug level — the preflight is
   * advisory and must not invent a prerequisite from silence.
   *
   * @param distro - the resolved distro.
   * @returns the remedy, or undefined when the session runtime is usable or unknown.
   */
  const probeSession = async (distro: string): Promise<string | undefined> => {
    try {
      const output = await runCapture([wslPath, "-d", distro, "--exec", "sh", "-c", sessionScopeProbeScript()]);
      const word = output.trim().split(/\r?\n/u)[0]?.trim() ?? "";
      if (!["no-systemd", "no-user-manager", "no-systemd-run", "no-linger"].includes(word)) return undefined;
      return sessionScopeProblem({ output: { stdout: word }, distro }) ?? undefined;
    } catch (error) {
      ctx.logger?.debug?.(`wsl-preflight: the session probe could not run (${(error as Error)?.message ?? error})`);
      return undefined;
    }
  };

  /**
   * Probe one distro and compose its verdict: the same shape the session-open
   * check announces and the load pass logs. Concurrent callers share one flight
   * (the mount-time load pass and a session opening during startup), so both
   * read one verdict and the dedupe below lands exactly one log line; the entry
   * is dropped once settled so later sessions re-probe fresh.
   *
   * @param distro - the resolved distro.
   * @returns the message and its level.
   */
  const inflight = new Map<string, Promise<{ message: string, level: "warn" | "info" }>>();
  const verdictOf = (distro: string): Promise<{ message: string, level: "warn" | "info" }> => {
    const shared = inflight.get(distro);
    if (shared !== undefined) return shared;
    const flight = (async (): Promise<{ message: string, level: "warn" | "info" }> => {
    const usable = await bwrapUsable({ wslPath, distro });
    if (!usable) {
      return { message: blocked(`wsl-preflight: ${bwrapFailure(wslPath, distro) ?? missingBwrapRemedy(distro)}`), level: "warn" };
    }
    const sessionMode = config.sessionSandbox ?? "auto";
    if (sessionMode === false) {
      return { message: `wsl-preflight: ready — bwrap is usable inside "${distro}" (the session scope is not checked: sessionSandbox: false)`, level: "info" };
    }
    const sessionProblem = await probeSession(distro);
    if (sessionProblem !== undefined) {
      const detail = sessionMode === "auto"
        ? `${sessionProblem} — falling back to per-command bwrap confinement`
        : sessionProblem;
      return { message: blocked(`wsl-preflight: ${detail}`), level: "warn" };
    }
    return { message: `wsl-preflight: ready — bwrap and the session scope are usable inside "${distro}"`, level: "info" };
    })();
    inflight.set(distro, flight);
    void flight.finally(() => { if (inflight.get(distro) === flight) inflight.delete(distro); });
    return flight;
  };

  /**
   * Probe the distro once and surface an unusable `bwrap` as a warning.
   *
   * @param agent - the session that just opened, for the workspace scope.
   */
  const check = async (agent: PreflightAgent | undefined): Promise<void> => {
    // Only a distro workspace has commands that confine: a host session would
    // warn about a sandbox it never uses.
    const cwd = agent?.session?.header?.cwd;
    if (agent === undefined || cwd === undefined) return;
    const store = resolveRemoteWorkspaceStore(config.remoteWorkspaceStore);
    const isLocalUnc = isWslUnc(cwd);
    if (!isLocalUnc && mapRemoteWorkspaceLocalPathSync(store, cwd) === undefined) return;
    const remoteDistro = isLocalUnc ? undefined : workspaceWslDistro(cwd, store, (host) => {
      const registry = ctx.get("execHosts") as { handle?: (name: string) => string; get?: (handle: string) => { displayName?: string } | undefined } | undefined;
      try {
        const handle = registry?.handle?.(host) ?? host;
        const display = registry?.get?.(handle)?.displayName?.trim();
        if (display !== undefined && display.length > 0) return display;
      } catch { /* use the default handle naming below */ }
      return distroFromWslHandle(host);
    });
    if (!isLocalUnc && remoteDistro === undefined) return;
    const pinned = pinnedDistro(config.distro);
    let distro = pinned ?? "";
    if (distro.length === 0) {
      if (!isDefaultDistro(config.distro)) {
        distro = remoteDistro ?? distroOfUnc(cwd) ?? "";
      }
      if (distro.length === 0) {
        try {
          distro = await defaultDistro({ wslPath });
        } catch (error) {
          // No WSL at all is the missing-wsl probe's territory; the first
          // command's own error is the precise one. Stay quiet at warn level.
          ctx.logger?.debug?.(`wsl-preflight: no default distro to preflight (${(error as Error)?.message ?? error})`);
          return;
        }
      }
    }
    // bwrapUsable answers false on a failed probe — it never rejects — so
    // nothing here can throw except a broken context, which is the caller's
    // bug, not the session's.
    // Clean up what a hard crash left behind before this session creates its
    // runtime; a live agent in another session's cgroup makes its scope safe.
    sweepStaleScopes(wslPath, distro);
    const { message, level } = await verdictOf(distro);
    announce(agent, message, level);
    // Host user-skill roots the distro cannot see: `wsl-host-skills` skips a
    // root with no `/mnt/<drive>` view, and the session would otherwise only
    // see a catalog missing those skills. Pure computation, before the fs gate.
    const mappingAdvisory = hostSkillRootMappingAdvisory(!isLocalUnc && remoteDistro !== undefined);
    if (mappingAdvisory !== undefined) announce(agent, blocked(mappingAdvisory), "warn", "wsl-preflight-skill-roots-mapping");
    // Skill-root readability rides on the same session-open moment: upstream
    // `skill-filesystem` only warns into the app log when a root fails, and
    // the session sees nothing but a catalog missing every user and project
    // skill. Reading the roots here, through THIS preset's filesystem, turns
    // that silent gap into a named advisory. Advisory like the rest: a probe
    // that cannot run stays at debug level.
    const fs = typeof ctx.get === "function" ? (ctx.get("fs") as PreflightContext["fs"] | undefined) : undefined;
    if (fs === undefined) return;
    try {
      const failed = await skillRootProblems(fs, cwd);
      if (failed.length === 0) return;
      announce(
        agent,
        blocked(`wsl-preflight: skill roots cannot be read through the distro filesystem — ${failed.join("; ")}. User and project skills stay undiscoverable in this session while bundled skills still are. Remedy: run /wsl-doctor full and report the named roots and codes; a Windows drive must stay mounted under /mnt/<drive> inside the distro (automount.root), and the skill directories must be readable from inside it`),
        "warn",
        "wsl-preflight-skill-roots",
      );
    } catch (error) {
      ctx.logger?.debug?.(`wsl-preflight: the skill-root check could not run (${(error as Error)?.message ?? error})`);
    }
  };

  /**
   * The load pass: run the same probes once at mount — install + restart,
   * before any session — against the pinned or WSL-default distro, and log the
   * verdict. Only a RUNNING distro is probed: every probe here is a
   * `wsl.exe -d <distro>`, which boots a stopped one, and the app's startup
   * must not pay that boot for an advisory — a session opening in a stopped
   * distro runs the same checks through `check` at the moment its commands
   * would boot it anyway. A session announcement for the same message then skips the
   * duplicate log line; a blocked verdict still lands as the runtime-context
   * entry. Advisory like every
   * other arm: an unreachable distro degrades to a debug line.
   */
  const startupCheck = async (): Promise<void> => {
    let distro = "";
    try {
      distro = pinnedDistro(config.distro) ?? await defaultDistro({ wslPath });
    } catch (error) {
      ctx.logger?.debug?.(`wsl-preflight: no distro to preflight at load (${(error as Error)?.message ?? error})`);
      return;
    }
    try {
      const running = await listRunningDistros({ wslPath });
      if (!running.some((name) => name.toLowerCase() === distro.toLowerCase())) {
        ctx.logger?.debug?.(`wsl-preflight: "${distro}" is stopped; the load pass leaves it to the session-open check`);
        return;
      }
    } catch (error) {
      ctx.logger?.debug?.(`wsl-preflight: cannot tell whether "${distro}" runs; the load pass skips it (${(error as Error)?.message ?? error})`);
      return;
    }
    try {
      sweepStaleScopes(wslPath, distro);
      const { message, level } = await verdictOf(distro);
      // One log line per message, either order: a session opening during the
      // load pass shares the flight when it is already in progress, and the
      // logged-message set collapses the line when it started its own.
      announceLog(message, level);
    } catch (error) {
      ctx.logger?.debug?.(`wsl-preflight: the load pass could not run (${(error as Error)?.message ?? error})`);
    }
  };

  ctx.on("agent/created", (payload) => void check(payload?.agent));
  if (config.startup ?? true) void startupCheck();

  // Mount order is not a guarantee: a session created during startup can finish
  // before this service mounts and miss the event entirely (dsh-headless does
  // exactly that, and auto-preset sweeps for the same reason).
  //
  // `agents` is optional (this row injects nothing), so read it with `ctx.get`:
  // a property read of an undeclared service throws in cordis 4, and the catch
  // below would turn that into a silent no-op — exactly the sweep this block
  // exists to perform.
  try {
    const agents = ctx.get("agents") as PreflightContext["agents"];
    for (const agent of agents?.list() ?? []) void check(agent);
  } catch (error) {
    ctx.logger?.debug?.(`wsl-preflight: could not sweep already-live agents: ${(error as Error)?.message ?? error}`);
  }
}
