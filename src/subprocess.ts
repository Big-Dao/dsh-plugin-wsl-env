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

import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { PLUGIN_PROVIDER } from "./provider-marker.js";
import { Buffer } from "node:buffer";
import { PassThrough } from "node:stream";
import z from "@deepseek-ai/schemastery";
import { LocalSubprocessRuntime } from "@deepseek-ai/dsh-subprocess-local";
import type { Context } from "@deepseek-ai/cordis";
import type { SubprocessCollect, SubprocessHandle, SubprocessSpawnSpec, SubprocessTerminalHandle, SubprocessTerminalSpawnSpec } from "@deepseek-ai/dsh-subprocess";
import { isPosixAbsolute, isWslUnc, posixToUnc, toLinuxPath, uncToPosix, windowsToLinuxMount } from "./paths.js";
import { DEFAULT_WSL_PATH, defaultDistro, raceProbeAbort, runCapture, wslEnvValue, wslTerminalArgv } from "./wsl.js";
import { validateDenyReadsConfig } from "./deny-reads.js";
import { inspectSearchArgv, isSearchProgram, searchArgv, searchSpawnRewrite } from "./search-route.js";
import { WslRemoteWorkspaceFiles } from "./exec-host-files.js";
import { mapRemoteWorkspaceLocalPathSync, resolveRemoteWorkspaceStore } from "./remote-workspace-files.js";
import { createRemoteSearchHandle } from "./remote-search.js";
import { distroFromWslHandle, remoteTerminalRoute } from "./remote-terminal.js";
import { DISTRO_GIT_SENTINEL, gitSpawnRewrite, translateGitEnv } from "./git-route.js";
import { searchExecutionHandle } from "./search-exec.js";
import { gitExecutionHandle } from "./git-exec.js";
import type { AgentExecRunner } from "./agent-exec.js";
import { searchDenyGuard } from "./search-deny.js";
import type { SearchDenyVerdict } from "./search-deny.js";
import { DistroFs } from "./fsio-agent.js";
import { isSandboxArgv, sandboxSpawnRewrite } from "./sandbox-route.js";
import { takeProfileDistro } from "./sandbox-profile-distro.js";
import { sandboxExecutionHandle } from "./sandbox-exec.js";
import type { SandboxSpawnRewrite } from "./sandbox-route.js";
import { sharedAgent } from "./agent-shared.js";
import { parseTerminalActivity, TERMINAL_ID_ENV, terminalActivityProbe, wrapTerminalHandle } from "./terminal-activity.js";
import type { SubprocessTerminalActivity } from "./terminal-activity.js";
import { AgentUnavailableError } from "./agent-errors.js";
import { withBwrapSetenv } from "./bwrap.js";
import { terminalRoute } from "./terminal-route.js";
import { pinnedDistro, isDefaultDistro } from "./distro-route.js";
import { mountTakeover } from "./service-takeover.js";

/**
 * The defined string entries of a routed environment: the names (and only
 * those) bwrap's `--setenv` applies inside the profile.
 *
 * @param env - the route's translated environment.
 * @returns the string entries.
 */
function sandboxDefinedEnv(env: Record<string, string | undefined>): Record<string, string> {
  const defined: Record<string, string> = {};
  for (const [name, value] of Object.entries(env)) {
    if (typeof value === "string") defined[name] = value;
  }
  return defined;
}

/** Cap for bridged pipe output when the collected route has to buffer it. */
const PIPE_CAPTURE_LIMIT = 64 * 1024 * 1024;

/** The minimal collected-handle surface the routed git/search handles expose. */
interface RoutedCollectedHandle {
  done: Promise<{ exitCode: number | null, signal: string | null }>;
  collected: {
    stdout?: { readFrom: (from: number) => { text: string, lossy: boolean, nextOffset: number } } | undefined;
    stderr?: { readFrom: (from: number) => { text: string, lossy: boolean, nextOffset: number } } | undefined;
  };
  kill?: () => boolean | void;
  terminate?: () => void;
  waitForExit?: (signal?: AbortSignal) => Promise<boolean>;
}

/**
 * Whether a routed spawn asked for a raw stdout/stderr pipe that the collected
 * handle must bridge as readable streams.
 */
function hasPipedOutput(spec: SubprocessSpawnSpec): boolean {
  return spec.stdio.stdout === "pipe" || spec.stdio.stderr === "pipe";
}

/**
 * Whether a routed spawn asked for live stdio the collected handle cannot
 * bridge (`stdin: "pipe"`, or inherited output descriptors).
 */
function hasLiveStdio(spec: SubprocessSpawnSpec): boolean {
  return spec.stdio.stdin === "pipe" || spec.stdio.stdout === "inherit" || spec.stdio.stderr === "inherit";
}

/**
 * Refuse a routed launch that asks for a separate control pipe: `wsl.exe`
 * forwards stdin/stdout/stderr, not extra descriptors, so a control channel
 * could never reach the distro program.
 */
function refuseControlChannel(spec: SubprocessSpawnSpec): void {
  if (spec.stdio.control !== "pipe") return;
  throw new Error(
    "dsh-plugin-wsl-env: a routed command cannot carry a separate control channel through wsl.exe; "
    + "run it with the session's WSL subprocess (which supplies its own control channel) instead.",
  );
}

/**
 * Rewrite the pipe output modes of a collected route to bounded collections,
 * so the route still runs its agent/guard/fallback path and the resulting
 * output can be replayed to the caller's readable streams.
 */
function pipeCollectSpec(spec: SubprocessSpawnSpec): SubprocessSpawnSpec {
  const mode = (value: SubprocessSpawnSpec["stdio"]["stdout"]): SubprocessSpawnSpec["stdio"]["stdout"] =>
    value === "pipe" ? { maxBytes: PIPE_CAPTURE_LIMIT } : value;
  return { ...spec, stdio: { ...spec.stdio, stdout: mode(spec.stdio.stdout), stderr: mode(spec.stdio.stderr) } };
}

/**
 * Present a collected git/search handle as the full subprocess handle the
 * seam promises, adding the readable stdout/stderr streams a `stdio: "pipe"`
 * caller asked for. Each stream receives its collected stream when the route
 * settles and ends then; the wrapper keeps the route's own kill/wait verbs.
 */
function wrapPipedCollected(base: RoutedCollectedHandle, spec: SubprocessSpawnSpec): SubprocessHandle {
  const stdout = spec.stdio.stdout === "pipe" ? new PassThrough() : undefined;
  const stderr = spec.stdio.stderr === "pipe" ? new PassThrough() : undefined;
  const flush = () => {
    if (stdout !== undefined && !stdout.writableEnded) {
      const text = base.collected.stdout?.readFrom(0).text ?? "";
      if (text.length > 0) stdout.write(text);
      stdout.end();
    }
    if (stderr !== undefined && !stderr.writableEnded) {
      const text = base.collected.stderr?.readFrom(0).text ?? "";
      if (text.length > 0) stderr.write(text);
      stderr.end();
    }
  };
  const done = base.done.then((outcome) => {
    flush();
    return { exitCode: outcome.exitCode, signal: outcome.signal as NodeJS.Signals | null };
  }, (error: unknown) => {
    const failure = error instanceof Error ? error : new Error(String(error));
    if (stdout !== undefined && !stdout.destroyed) stdout.destroy(failure);
    if (stderr !== undefined && !stderr.destroyed) stderr.destroy(failure);
    throw error;
  });
  const kill = (): void => {
    try {
      if (typeof base.terminate === "function") base.terminate();
      else base.kill?.();
    } catch {
      // Termination is best effort; the settlement path owns the outcome.
    }
  };
  const waitForExit = async (waitSignal?: AbortSignal): Promise<boolean> => {
    if (waitSignal?.aborted === true) return false;
    if (typeof base.waitForExit === "function") return await base.waitForExit(waitSignal);
    const settled = done.then(() => true, () => true);
    if (waitSignal === undefined) return await settled;
    return await new Promise<boolean>((resolve) => {
      const onAbort = () => resolve(false);
      waitSignal.addEventListener("abort", onAbort, { once: true });
      settled.then(() => {
        waitSignal.removeEventListener("abort", onAbort);
        resolve(true);
      });
    });
  };
  const handle = {
    stdin: undefined,
    stdout,
    stderr,
    control: undefined,
    collected: {
      ...(spec.stdio.stdout === "pipe" || base.collected.stdout === undefined ? {} : { stdout: base.collected.stdout }),
      ...(spec.stdio.stderr === "pipe" || base.collected.stderr === undefined ? {} : { stderr: base.collected.stderr }),
    },
    done,
    kill,
    terminate: kill,
    waitForExit,
  };
  return handle as unknown as SubprocessHandle;
}

/**
 * Env names a terminal launch keeps for the distro. `TERM` rides along because
 * the PTY consumer sets it for the host process, and WSL imports no name that
 * `WSLENV` does not list.
 */
const SAFE_FORWARD = ["TERM", "COLORTERM", "HISTFILE", "NO_COLOR", "PAGER", "GIT_PAGER", "LANG", "LC_ALL"];

/** Explicitly managed DSH facts; arbitrary host DSH_* names are not exported. */
const MANAGED_DSH_ENV_NAMES = new Set([
  "DSH_HOME",
  "DSH_PROFILE_DIR",
  "DSH_SESSION_ID",
  "DSH_TERMINAL_ID",
  "DSH_AGENT_LEASE_MS",
  "DSH_AGENT_RUN_DIR",
  "DSH_WSL_DISTRO",
  "DSH_WSL_SHELL",
  "DSH_WSL_HOME",
  "DSH_WSL_PORTS",
  "DSH_WSL_PLUGIN_UPDATE",
  "DSH_WSL_DOCTOR",
  "DSH_WSL_SANDBOX_DISTRO",
]);
const isManagedForwardName = (name: string): boolean =>
  name.startsWith("LC_")
  || name.startsWith("DSH_WSL_")
  || MANAGED_DSH_ENV_NAMES.has(name);

/** The one program a launch of this provider's does not pass through. */
const WSL_PROGRAM = "wsl";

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
  hostCwd: { get: () => string | undefined };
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
export class WslSubprocessRuntime extends LocalSubprocessRuntime {
  /** Brand for the in-app takeover report; see `provider-marker`. */
  get [PLUGIN_PROVIDER](): "subprocess" {
    return "subprocess";
  }

  /**
   * Test hooks (mirrors the shell and filesystem providers' `internals`): the
   * routed-sandbox spawn needs a resident that runs distro commands, which no
   * unit test can start. Production never sets this.
   */
  sandboxInternals: {
    /** Replace the resident the routed sandbox spawns run on. */
    agentFor?: (distro: string) => AgentExecRunner;
  } = {};

  /** The denyReads probe's runner; tests substitute it. */
  denyReadsProbe = (argv: string[]): Promise<string> => runCapture(argv);

  /** Per-distro node resolution, shared by concurrent lookups; failures are not cached. */
  private readonly nodePaths = new Map<string, Promise<string | undefined>>();

  static Config = z.object({
    /**
     * Distro mode: empty/`"auto"` follows the launch directory, `"default"`
     * forces WSL's default, and an explicit name pins.
     */
    distro: z.string().default(""),
    /** Path to `wsl.exe`; overridable for a non-standard install. */
    wslPath: z.string().default(DEFAULT_WSL_PATH),
    /**
     * A shell to pin inside the distro, as an absolute Linux path. Empty — the
     * default — leaves the choice to `wsl.exe`, which starts the distro user's
     * login shell exactly as an interactive `wsl.exe` does.
     */
    shell: z.string().default(""),
    /**
     * Login-shell semantics for a pinned shell. Ignored when no shell is pinned,
     * because then the login shell is the shell.
     */
    loginShell: z.boolean().default(true),
    /** Fallback directory when a launch names none; accepts any coordinate system. */
    cwd: z.string().default(""),
    /** Windows directory the `wsl.exe` process itself starts in. */
    hostCwd: z.string().volatile(),
    /** Extra env names to forward into the distro through WSLENV. */
    forwardEnv: z.array(z.string()).default([]),
    /**
     * Give a session opened on a WINDOWS folder a host shell instead of the
     * distro's shell started at `/mnt/<drive>/…`. WSL-folder sessions always
     * get the distro shell — that is this provider's purpose. `false` restores
     * the composition-owned terminal for every session.
     */
    hostSessions: z.boolean().default(true),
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
    terminalIdleReclaim: z.boolean().default(true),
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
    denyReads: z.array(z.string()).default([]),
    /** Same placeholder store configured on fs-routing; searches there run rg on the WSL exec host. */
    remoteWorkspaceStore: z.string().default(""),
  });

  /** The schema-validated config. */
  declare config: WslSubprocessConfig;
  /** Cached default distro, resolved once from `wsl.exe -l -q`. */
  declare resolvedDistro: string;

  /**
   * @param ctx - the cordis context.
   * @param config - the schema-validated config.
   */
  constructor(ctx: Context, config: WslSubprocessConfig) {
    super(ctx);
    this.config = config;
    // A malformed entry fails at boot, not at the first search.
    validateDenyReadsConfig(config.denyReads);
    this.resolvedDistro = pinnedDistro(config.distro) ?? "";
  }

  /**
   * The distro a launch uses when the request's directory does not name one,
   * resolving WSL's default on first use.
   *
   * @returns the distro name.
   */
  async distro(): Promise<string> {
    if (this.resolvedDistro.length === 0) this.resolvedDistro = await defaultDistro({ wslPath: this.config.wslPath });
    return this.resolvedDistro;
  }

  /** Windows directory the `wsl.exe` process is started from. */
  hostCwd(): string {
    return this.config.hostCwd.get() ?? process.env.SystemRoot ?? process.cwd();
  }

  /**
   * Refuse a routed launch whose distro contradicts the row's explicit
   * `distro` pin. Terminal launches already enforce the pin in
   * {@link terminalTarget}; this closes the same gap for the sandbox, git and
   * search spawns, which only look at the launch directory.
   *
   * @param distro - the distro the routed launch selected.
   * @param cwd - the launch directory, for the refusal message.
   */
  private refuseForeignPinnedDistro(distro: string, cwd: string | undefined): void {
    let pinned = pinnedDistro(this.config.distro);
    let forcedDefault = false;
    if (pinned === undefined && isDefaultDistro(this.config.distro)) {
      forcedDefault = true;
      if (this.resolvedDistro.length === 0) {
        // spawn() is synchronous, so resolving WSL's default here cannot
        // await distro(). Only rows explicitly pinned to "default" pay this
        // one-time synchronous wsl.exe lookup; auto rows keep the old path.
        try {
          const output = execFileSync(this.config.wslPath, ["-l", "-q"], {
            encoding: "utf8",
            env: { ...process.env, WSL_UTF8: "1" },
            windowsHide: true,
            timeout: 15_000,
          });
          this.resolvedDistro = String(output).replace(/\u0000/g, "").split(/\r?\n/).map((line) => line.trim()).find((line) => line.length > 0) ?? "";
        } catch {
          // An unreadable default leaves the pin unresolvable; fail closed
          // rather than letting a routed launch pick another distro.
          this.resolvedDistro = "";
        }
      }
      if (this.resolvedDistro.length > 0) pinned = this.resolvedDistro;
    }
    if (pinned === undefined) {
      if (forcedDefault) {
        throw new Error(`dsh-plugin-wsl-env: this profile pins its WSL distro to "default", but WSL's default distro could not be read`
          + `${cwd === undefined ? "" : ` (${cwd})`}. Fix \`wsl.exe -l -q\`, or set this row's distro to ''/auto.`);
      }
      return;
    }
    if (pinned.toLowerCase() === distro.toLowerCase()) return;
    throw new Error(
      forcedDefault
        ? `dsh-plugin-wsl-env: this profile pins its WSL distro to "default" (currently "${pinned}"), but the launch names "${distro}"`
          + `${cwd === undefined ? "" : ` (${cwd})`}. Open a session in that distro, or set this row's distro to ''/auto.`
        : `dsh-plugin-wsl-env: this profile pins its WSL distro to "${pinned}", but the launch names "${distro}"`
          + `${cwd === undefined ? "" : ` (${cwd})`}. Open a session in that distro, or set this row's distro to ''/auto.`,
    );
  }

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
  async terminalTarget(cwd: string | undefined): Promise<{ distro: string, linuxCwd: string }> {
    const text = String(cwd ?? "").trim();
    const named = uncToPosix(text);
    if (named !== undefined) {
      const pinned = pinnedDistro(this.config.distro);
      if (pinned !== undefined && named.distro.toLowerCase() !== pinned.toLowerCase()) {
        throw new Error(
          `"${text}" names a workspace in another WSL distro, and this profile pins its terminal to "${pinned}". ` +
            `Open a session in that distro, or set this row's distro to ''/auto.`,
        );
      }
      if (isDefaultDistro(this.config.distro)) {
        const fallback = await this.distro();
        if (named.distro.toLowerCase() !== fallback.toLowerCase()) {
          throw new Error(
            `"${text}" names a workspace in another WSL distro, and this profile forces WSL's default ("${fallback}"). ` +
              `Open a session in that distro, or set this row's distro to ''/auto.`,
          );
        }
        return { distro: fallback, linuxCwd: named.linuxPath };
      }
      return { distro: named.distro, linuxCwd: named.linuxPath };
    }
    const distro = await this.distro();
    if (isPosixAbsolute(text)) return { distro, linuxCwd: text };
    const mounted = windowsToLinuxMount(text);
    if (mounted !== undefined) return { distro, linuxCwd: mounted };
    return { distro, linuxCwd: toLinuxPath(this.config.cwd) };
  }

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
  async spawnTerminal(spec: SubprocessTerminalSpawnSpec): Promise<SubprocessTerminalHandle> {
    if (isSandboxArgv(spec.argv)) {
      const { argv: cleanArgv, distro: profileDistro } = takeProfileDistro(spec.argv);
      const remote = this.remoteTerminalTarget(spec.cwd);
      const target = remote ?? await this.terminalTarget(spec.cwd);
      const distro = profileDistro ?? target.distro;
      this.refuseForeignPinnedDistro(distro, spec.cwd);
      const terminalId = this.config.terminalIdleReclaim ? randomUUID() : undefined;
      const specWithMark = terminalId === undefined ? spec : { ...spec, env: { ...spec.env, [TERMINAL_ID_ENV]: terminalId } };
      const bwrapEnv: Record<string, string> = {};
      const forward = new Set([...SAFE_FORWARD, ...this.config.forwardEnv]);
      for (const [key, value] of Object.entries(specWithMark.env ?? {})) {
        if (typeof value !== "string") continue;
        if (forward.has(key) || isManagedForwardName(key)) {
          bwrapEnv[key] = value;
        }
      }
      if (bwrapEnv.TERM === undefined) {
        bwrapEnv.TERM = spec.terminalType || "xterm-256color";
      }
      const argv = [
        this.config.wslPath,
        "-d",
        distro,
        "--cd",
        target.linuxCwd,
        "--exec",
        ...withBwrapSetenv(cleanArgv, bwrapEnv),
      ];
      const handle = await super.spawnTerminal({
        ...specWithMark,
        argv,
        cwd: this.hostCwd(),
        env: this.sandboxOneShotEnv(specWithMark.env) as Record<string, string> | undefined,
      });
      if (terminalId === undefined) return handle;
      return wrapTerminalHandle(handle, this.distroActivity(distro, terminalId));
    }
    // Only the default WSL launch is this provider's to route. An explicit
    // PowerShell/CMD (or any other) selection the user made for a remote
    // placeholder session reaches the shipped seam untouched, exactly as it
    // does for a UNC workspace.
    if (!this.launchesDistro(spec.argv)) return super.spawnTerminal(spec);
    const remote = this.remoteTerminalTarget(spec.cwd);
    // A session on a Windows folder is a HOST session: it gets the host shell
    // in its own directory, not the distro's shell at `/mnt/<drive>/…`. The
    // wsl.exe argv still names this provider's launch, so the substitution
    // stays inside the override — every other consumer is untouched.
    if (remote === undefined && this.config.hostSessions && terminalRoute(spec.cwd) === "host") {
      return super.spawnTerminal({ ...spec, argv: ["powershell.exe", "-NoLogo"] });
    }
    const target = remote ?? await this.terminalTarget(spec.cwd);
    const argv = wslTerminalArgv({
      wslPath: this.config.wslPath,
      distro: target.distro,
      shellPath: this.config.shell,
      linuxCwd: target.linuxCwd,
      login: this.config.loginShell,
    });
    // The idle-reclaim mark: one env name per terminal, riding the WSLENV
    // forwarding this launch already does. The distro shell and everything it
    // spawns carry it in /proc/<pid>/environ — what the activity probe scans.
    const terminalId = this.config.terminalIdleReclaim ? randomUUID() : undefined;
    const specWithMark = terminalId === undefined ? spec : { ...spec, env: { ...spec.env, [TERMINAL_ID_ENV]: terminalId } };
    const handle = await super.spawnTerminal({
      ...specWithMark,
      argv,
      // A Windows CreateProcess cannot use a Linux path as its working
      // directory; the Linux directory rides on `--cd` instead.
      cwd: this.hostCwd(),
      // The terminal spec's env is a string record; forwarding adds `WSLENV`.
      env: this.forwardedEnv(specWithMark) as Record<string, string> | undefined,
    });
    if (terminalId === undefined) return handle;
    return wrapTerminalHandle(handle, this.distroActivity(target.distro, terminalId));
  }

  /** Map an official remote-workspace placeholder cwd to its WSL terminal target. */
  private remoteTerminalTarget(cwd: string): { distro: string; linuxCwd: string } | undefined {
    const store = resolveRemoteWorkspaceStore(this.config.remoteWorkspaceStore);
    return remoteTerminalRoute(store, cwd, (host) => {
      const registry = this.ctx.get("execHosts") as {
        get?: (handle: string) => { displayName?: string } | undefined;
        handle?: (name: string) => string;
      } | undefined;
      try {
        const handle = registry?.handle?.(host) ?? host;
        const displayName = registry?.get?.(handle)?.displayName?.trim();
        if (displayName !== undefined && displayName.length > 0) return displayName;
      } catch {
        // Fall through to the default handle convention.
      }
      return distroFromWslHandle(host);
    });
  }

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
  distroActivity(distro: string, terminalId: string): () => Promise<SubprocessTerminalActivity> {
    let revision = 0;
    let lastState = "";
    let warned = false;
    return async () => {
      try {
        const probe = terminalActivityProbe(terminalId);
        const result = await sharedAgent(distro, this.config.wslPath).exec({
          cwd: probe.cwd,
          argv: probe.argv,
          maxOutputBytes: 256,
          timeoutMs: 10_000,
        });
        const state = parseTerminalActivity(result.stdout) ?? "unknown";
        if (state !== lastState) {
          revision += 1;
          lastState = state;
        }
        return { state, revision };
      } catch (error) {
        if (!(error instanceof AgentUnavailableError) && !warned) {
          warned = true;
          this.ctx.logger?.warn(`wsl-subprocess: the terminal activity probe failed and idle reclamation is paused (${String((error as Error)?.message ?? error)})`);
        }
        return { state: "unknown", revision };
      }
    };
  }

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
  private spawnSandboxed(route: SandboxSpawnRewrite, spec: SubprocessSpawnSpec): SubprocessHandle {
    // `wsl.exe` forwards stdin/stdout/stderr, not extra file descriptors, so a
    // separate control channel cannot survive the hop into the distro. Refuse
    // it by name instead of handing the caller a control pipe that will never
    // speak to the confined program.
    if (spec.stdio.control === "pipe") {
      throw new Error(
        "dsh-plugin-wsl-env: a confined command cannot carry a separate control channel through wsl.exe; "
        + "run it with the session's WSL subprocess (which supplies its own control channel) instead.",
      );
    }
    const stdin = spec.stdio.stdin;
    const stdinData = typeof stdin === "object" && stdin !== null && typeof stdin.data === "string" ? Buffer.from(stdin.data, "utf8") : undefined;
    const collectable = (mode: unknown): boolean => mode === "ignore" || (typeof mode === "object" && mode !== null);
    const capOf = (mode: unknown): number => {
      if (typeof mode !== "object" || mode === null || !("maxBytes" in mode)) return 0;
      const cap = (mode as { maxBytes?: unknown }).maxBytes;
      return typeof cap === "number" ? cap : 0;
    };
    const oneShot = (): SubprocessHandle => super.spawn({
      ...spec,
      // The profile is `bwrap … -- …`, so the translated variables ride as its
      // own `--setenv` pairs and apply INSIDE the namespace — exactly as the
      // resident path applies them (`lib/sandbox-exec.js`). WSLENV would import
      // them into the environment bwrap itself runs in (#148).
      argv: [...route.wslArgv.slice(0, route.wslArgv.length - route.argv.length), ...withBwrapSetenv(route.argv, sandboxDefinedEnv(route.env))],
      // `wsl.exe` itself must start in a Windows directory; `--cd` carries the
      // Linux one.
      cwd: this.hostCwd(),
      env: this.sandboxOneShotEnv(spec.env),
    });
    if (!collectable(spec.stdio.stdout) || !collectable(spec.stdio.stderr) || (stdin !== "ignore" && stdinData === undefined)) {
      return oneShot();
    }
    // The handle carries the slice the routed callers read; the seam's full
    // handle surface is the one-shot fallback's, so the declared return is the
    // cast's (the same reason the search route casts).
    return sandboxExecutionHandle({
      agent: this.sandboxInternals.agentFor?.(route.distro) ?? sharedAgent(route.distro, this.config.wslPath),
      cwd: route.linuxCwd,
      argv: route.argv,
      env: route.env,
      ...(stdinData === undefined ? {} : { stdin: stdinData }),
      caps: { stdout: capOf(spec.stdio.stdout), stderr: capOf(spec.stdio.stderr) },
      signal: spec.signal,
      spawnFallback: oneShot,
    }) as unknown as SubprocessHandle;
  }

  /**
   * The environment one one-shot sandbox launch forwards: the caller's entries
   * with the `GIT_*` values already translated, and the relay's own
   * diagnostics forced to UTF-8. Nothing is admitted through `WSLENV`: the
   * translated names ride inside the profile (see `spawnSandboxed`).
   *
   * @param env - the caller's environment.
   * @returns the host launch environment.
   */
  private sandboxOneShotEnv(env: NodeJS.ProcessEnv | undefined): NodeJS.ProcessEnv {
    return {
      ...env,
      WSL_UTF8: "1",
      // Always named, and always empty: an inherited host WSLENV would
      // otherwise import its secrets (a `GITHUB_TOKEN/u`, say) into the
      // sandboxed command, and the caller's own names are applied by bwrap.
      WSLENV: "",
    };
  }

  /**
   * Resolve a Layer B WSL placeholder cwd to its real WSL UNC path so
   * `sandboxSpawnRewrite` and `gitSpawnRewrite` route `client-ui-forge` and
   * other host-plane git/sandbox spawns into the distro. Non-WSL placeholders
   * (`ssh-*`) and unreadable markers return undefined safely.
   */
  private remotePlaceholderUncCwd(cwd: string | undefined): string | undefined {
    if (typeof cwd !== "string" || cwd.length === 0 || isWslUnc(cwd)) return undefined;
    try {
      const target = this.remoteTerminalTarget(cwd);
      return target === undefined ? undefined : posixToUnc(target.distro, target.linuxCwd);
    } catch {
      return undefined;
    }
  }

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
  spawn(spec: SubprocessSpawnSpec): SubprocessHandle {
    const placeholderUncCwd = this.remotePlaceholderUncCwd(spec.cwd);
    const effectiveCwd = placeholderUncCwd ?? spec.cwd;
    const sandbox = sandboxSpawnRewrite({ argv: spec.argv, cwd: effectiveCwd, wslPath: this.config.wslPath, env: spec.env });
    if (sandbox !== undefined) {
      this.refuseForeignPinnedDistro(sandbox.distro, effectiveCwd);
      return this.spawnSandboxed(sandbox, spec);
    }
    const gitRewrite = gitSpawnRewrite({ argv: spec.argv, cwd: effectiveCwd, wslPath: this.config.wslPath, forceDiscovery: placeholderUncCwd !== undefined });
    if (gitRewrite !== undefined) {
      this.refuseForeignPinnedDistro(gitRewrite.distro, effectiveCwd);
      refuseControlChannel(spec);
      // The snapshot environment (GIT_INDEX_FILE / GIT_OBJECT_DIRECTORY /
      // GIT_ALTERNATE_OBJECT_DIRECTORIES and the git hygiene flags) is
      // path-shaped in Windows form; the values are translated into distro
      // paths and every forwarded name rides WSLENV. The user's real index,
      // object store, work tree, and refs stay untouched by design — the
      // snapshot runs in the tool's private scratch.
      const { env, wslenv } = translateGitEnv(spec.env, { distro: gitRewrite.distro });
      const oneShot = (launchSpec: SubprocessSpawnSpec) =>
        super.spawn({
          ...launchSpec,
          argv: gitRewrite.wslArgv,
          cwd: this.hostCwd(),
          // The relay's own diagnostics are UTF-16LE unless this is set; the
          // snapshot handle reads the `chdir(...) failed` / `execvpe(git)
          // failed` lines to turn a broken distro into git's own failure
          // shape instead of a silent "not a repository".
          env: { ...env, WSLENV: wslEnvValue(wslenv), WSL_UTF8: "1" },
        });
      const liveStdio = hasLiveStdio(spec);
      const bridgePipes = !liveStdio && hasPipedOutput(spec);
      const handleSpec = bridgePipes ? pipeCollectSpec(spec) : spec;
      if (liveStdio) return oneShot(spec);
      // Agent-first: the warm resident answers a git call in ~2 ms where a
      // one-shot `wsl.exe` spends ~230 ms of process startup, and a snapshot
      // makes 6-8 of those calls plus per-file `cat-file`. Only the translated
      // GIT_* names ride the agent's per-request environment — a host PATH
      // must not leak into the distro, and the one-shot forwards exactly those
      // names through WSLENV too. The agent being out falls back to the
      // one-shot handle lazily (see git-exec.ts).
      const agentEnv: Record<string, string> = {};
      for (const [name, value] of Object.entries(env)) {
        if ((name.startsWith("GIT_") || name === "LC_ALL") && typeof value === "string") agentEnv[name] = value;
      }
      const stdinSpec = handleSpec.stdio.stdin as { data?: string } | "ignore" | undefined;
      const stdinData = typeof stdinSpec === "object" && stdinSpec !== null && typeof stdinSpec.data === "string" ? stdinSpec.data : undefined;
      const stdoutCap = (handleSpec.stdio.stdout as SubprocessCollect | undefined)?.maxBytes ?? 0;
      const stderrCap = (handleSpec.stdio.stderr as SubprocessCollect | undefined)?.maxBytes ?? 0;
      const base = gitExecutionHandle({
        agent: sharedAgent(gitRewrite.distro, this.config.wslPath),
        cwd: gitRewrite.linuxCwd,
        argv: gitRewrite.gitArgv,
        env: agentEnv,
        stdin: stdinData === undefined ? undefined : Buffer.from(stdinData, "utf8"),
        caps: { stdout: stdoutCap, stderr: stderrCap },
        distro: gitRewrite.distro,
        discovery: gitRewrite.discovery === true,
        signal: handleSpec.signal,
        spawnFallback: () => oneShot(handleSpec),
      });
      return bridgePipes ? wrapPipedCollected(base, spec) : base as SubprocessHandle;
    }
    const remoteSearch = this.spawnRemoteSearch(spec);
    if (remoteSearch !== undefined) return remoteSearch;
    const rewrite = searchSpawnRewrite({ argv: spec.argv, cwd: spec.cwd, wslPath: this.config.wslPath });
    if (rewrite === undefined) return super.spawn(spec);
    this.refuseForeignPinnedDistro(rewrite.distro, spec.cwd);
    refuseControlChannel(spec);
    const liveStdio = hasLiveStdio(spec);
    const bridgePipes = !liveStdio && hasPipedOutput(spec);
    const handleSpec = bridgePipes ? pipeCollectSpec(spec) : spec;
    const agent = sharedAgent(rewrite.distro, this.config.wslPath);
    // An empty list mounts no guard: the argv is forwarded untouched and no
    // probe runs, so a profile without denyReads searches exactly as before.
    const denyReads = this.config.denyReads;
    if (liveStdio) {
      if (denyReads.length > 0) {
        throw new Error(
          "dsh-plugin-wsl-env: a routed search with denyReads cannot use live pipe/inherit stdio; "
          + "run the search with collect or ignore stdio so the deny guard can run before rg starts.",
        );
      }
      return super.spawn({
        ...spec,
        argv: [this.config.wslPath, "-d", rewrite.distro, "--cd", rewrite.linuxCwd, "--exec", ...rewrite.rgArgv],
        cwd: this.hostCwd(),
        env: { ...this.forwardedEnv(spec), WSL_UTF8: "1" },
      });
    }
    const guard =
      denyReads.length === 0
        ? undefined
        : async (guardSignal: AbortSignal): Promise<SearchDenyVerdict> => {
            // The plain resident answers the physical paths, one round trip per
            // explicit target.
            const fs = new DistroFs({ agent, distro: rewrite.distro });
            return searchDenyGuard({
              argv: rewrite.rgArgv,
              cwd: rewrite.linuxCwd,
              entries: denyReads,
              wslPath: this.config.wslPath,
              distro: rewrite.distro,
              run: this.denyReadsProbe,
              resolvePath: (linuxPath, resolveSignal) => fs.canonicalPath(linuxPath, resolveSignal),
              onSkipped: (skipped) => {
                const detail = skipped.map((entry) => `${entry.entry} (${entry.reason})`).join(", ");
                this.ctx.logger?.debug?.(`denyReads skipped entries for ${rewrite.distro}: ${detail}`);
              },
              signal: guardSignal,
            });
          };
    // The search handle carries the slice `dsh-tool-fs-search` consumes
    // (`done`, `collected`, `kill`); the seam's full handle surface is the
    // one-shot fallback's, so the override's declared return is the cast's.
    const base = searchExecutionHandle({
      agent,
      cwd: rewrite.linuxCwd,
      argv: rewrite.rgArgv,
      distro: rewrite.distro,
      // One budget serves both streams; the stdout budget is the binding one,
      // and a pathological stderr is still bounded by it.
      maxOutputBytes: (handleSpec.stdio.stdout as SubprocessCollect | undefined)?.maxBytes ?? 0,
      signal: handleSpec.signal,
      ...(guard === undefined ? {} : { guard }),
      // The fallback runs the argv the search settled on — the guard's, when
      // it added excludes — so an agent that is out widens nothing.
      spawnFallback: (rgArgv) =>
        super.spawn({
          ...handleSpec,
          argv: [this.config.wslPath, "-d", rewrite.distro, "--cd", rewrite.linuxCwd, "--exec", ...rgArgv],
          // `wsl.exe --cd` carries the Linux directory; the host process itself
          // must start in a Windows directory, as with a terminal launch.
          cwd: this.hostCwd(),
          // The relay writes its own diagnostics as UTF-16LE unless this is
          // set. The search handle reads the `execvpe(rg) failed` line to turn
          // a missing distro rg into rg's documented exit 127, so the line
          // must arrive as UTF-8 — and a human reading the raw relay text gets
          // a readable message too.
          env: { ...this.forwardedEnv(spec), WSL_UTF8: "1" },
        }),
    });
    return bridgePipes ? wrapPipedCollected(base, spec) : base as SubprocessHandle;
  }

  /**
   * Route a workspace-files ripgrep spawn whose cwd is an official remote
   * workspace placeholder to rg inside that WSL execution host. Other spawns
   * and ordinary local workspaces return undefined and keep existing routing.
   *
   * @param spec - the original spawn request.
   * @returns a synthetic handle, or undefined when this is not a remote search.
   */
  private spawnRemoteSearch(spec: SubprocessSpawnSpec): SubprocessHandle | undefined {
    const store = resolveRemoteWorkspaceStore(this.config.remoteWorkspaceStore);
    if (!isSearchProgram(spec.argv[0])) return undefined;
    const mapped = mapRemoteWorkspaceLocalPathSync(store, spec.cwd);
    if (mapped === undefined) return undefined;
    const execHosts = this.ctx.get("execHosts") as ConstructorParameters<typeof WslRemoteWorkspaceFiles>[0] | undefined;
    if (execHosts === undefined) {
      throw new Error("wsl-subprocess: a remote workspace search needs ctx.execHosts; mount the execution-host registry or remove remoteWorkspaceStore");
    }
    const files = new WslRemoteWorkspaceFiles(execHosts, mapped.host, mapped.cwd);
    const forwarded = spec.argv.slice(1);
    // As in the UNC route: without an explicit path, relay stdin makes rg
    // search an empty stdin instead of walking the directory.
    const args = inspectSearchArgv(forwarded).separator >= 0 ? forwarded : [...forwarded, "--", "."];
    return createRemoteSearchHandle(
      spec,
      (argv, cwd, signal) => files.runCommand(argv, cwd, { signal }),
      searchArgv(args),
      mapped.remotePath,
    );
  }

  /**
   * Guarded git fallback: when the HOST has no git, resolve the name to the
   * distro sentinel so the change-review pipeline's every spawn (discovery
   * included) routes into the distro instead of dying at the executable
   * lookup. Scoped to the one name — every other consumer's lookup (pwsh,
   * LSP, ripgrep) is untouched — and only on the super's failure, so a
   * machine with Windows git behaves exactly as shipped. See
   * `git-route.ts`'s `DISTRO_GIT_SENTINEL` for the routing side.
   */
  override async resolveExecutable(command: string, env: Record<string, string> | undefined, signal: AbortSignal | undefined): Promise<string> {
    try {
      return await super.resolveExecutable(command, env, signal);
    } catch (error) {
      const base = command.slice(Math.max(command.lastIndexOf("/"), command.lastIndexOf("\\")) + 1).toLowerCase().replace(/\.exe$/u, "");
      if (base === "git") return DISTRO_GIT_SENTINEL;
      // The worktree service's `nodeCommand` defaults to bare "node", which a
      // desktop Windows host does not carry on PATH. Resolve it INSIDE the
      // distro (login-shell PATH — fnm/nvm installs included) and return the
      // absolute Linux path, which the sandbox provider passes through to
      // bwrap. Only on the super's failure, so a host with node behaves as
      // shipped; a distro without node rethrows the original lookup error.
      if (base === "node") {
        const distro = pinnedDistro(this.config.distro) ?? await defaultDistro({ wslPath: this.config.wslPath });
        const resolved = await this.distroNodePath(distro, signal);
        if (resolved !== undefined) return resolved;
      }
      throw error;
    }
  }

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
  private distroNodePath(distro: string, signal: AbortSignal | undefined): Promise<string | undefined> {
    let pending = this.nodePaths.get(distro);
    if (pending === undefined) {
      pending = (async () => {
        try {
          const agent = this.sandboxInternals.agentFor?.(distro) ?? sharedAgent(distro, this.config.wslPath);
          // Probe through a POSIX login shell only: `"$SHELL" -lc` is not a
          // valid invocation for fish/csh, and a non-POSIX user shell would
          // silently answer nothing. A known POSIX login shell keeps the
          // version-manager PATH it exports; anything else falls back to sh.
          const query = [
            'shell="${SHELL:-}"',
            'case "${shell##*/}" in',
            '  bash|zsh|dash|ksh|sh|mksh) exec "$shell" -lc "command -v node" ;;',
            'esac',
            'exec sh -lc "command -v node"',
          ].join("\n");
          const result = await agent.exec({
            cwd: "/",
            argv: ["sh", "-c", query],
            timeoutMs: 30_000,
            maxOutputBytes: 4096,
          });
          const path = result.stdout.toString("utf8").trim();
          const resolved = result.exitCode === 0 && isPosixAbsolute(path) ? path : undefined;
          if (resolved === undefined) this.nodePaths.delete(distro);
          return resolved;
        } catch {
          this.nodePaths.delete(distro);
          return undefined;
        }
      })();
      this.nodePaths.set(distro, pending);
    }
    return raceProbeAbort(pending, signal).catch(() => undefined);
  }

  /**
   * The environment one `wsl.exe` launch forwards: the safe list plus every
   * managed `DSH_*` name, admitted through `WSLENV` and never `PATH` — see the
   * WSLENV note in the recipes.
   *
   * @param spec - the launch request whose env is forwarded.
   * @returns the environment the host launch carries.
   */
  forwardedEnv(spec: { env?: Record<string, string | undefined> | undefined }): Record<string, string> | Record<string, string | undefined> | undefined {
    const forward = new Set([...SAFE_FORWARD, ...this.config.forwardEnv]);
    const imported = Object.keys(spec.env ?? {}).filter(
      (name) => forward.has(name) || isManagedForwardName(name),
    );
    // WSLENV is always named — empty when nothing is imported — so the
    // host's own list never reaches the distro through inheritance.
    return { ...(spec.env ?? process.env), WSLENV: wslEnvValue(imported) };
  }

  /**
   * Whether a terminal request is a `wsl.exe` launch.
   *
   * A bare `argv[0]` is judged by its own name, so the shipped program name and
   * an operator-pinned absolute path both match.
   *
   * @param argv - the request's program and arguments.
   * @returns true when this provider owns the launch.
   */
  launchesDistro(argv?: readonly string[]): boolean {
    const program = argv?.[0];
    if (typeof program !== "string" || program.length === 0) return false;
    const base = program.slice(Math.max(program.lastIndexOf("/"), program.lastIndexOf("\\")) + 1);
    return base.toLowerCase().replace(/\.exe$/u, "") === WSL_PROGRAM;
  }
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
  static Config = WslSubprocessRuntime.Config;

  /**
   * @param ctx - the row's context; it owns the provider's provision.
   * @param config - the schema-validated row config.
   */
  constructor(ctx: Context, config: WslSubprocessConfig) {
    mountTakeover(ctx, "subprocess", () => { new WslSubprocessRuntime(ctx, config); });
  }
}
