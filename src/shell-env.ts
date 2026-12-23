/**
 * Contribute the WSL environment's facts to the managed `DSH_*` namespace.
 *
 * `dsh-shell-env` owns `ctx.shellEnv`, the registry that rebuilds the trusted
 * `DSH_*` variables injected into every model shell call. That is DSH's sanctioned
 * channel for telling a model what its shell environment actually is — the shell
 * tool's own description points the model at it ("Managed `$DSH_*` variables
 * expose current harness environment facts").
 *
 * It has one built-in key that looks like it should carry this, and does not:
 *
 *     collect() { const values = { [DSH_HOME_ENV]: this.dshHome, [DSH_SHELL_KEY]: "1" } }
 *
 * `DSH_SHELL` is a marker FLAG (`=1`) meaning "a DSH-managed shell call", not the
 * shell path, and it is in `RESERVED_BASH_ENV_KEYS`, so a contributor may not own
 * it. The supported way to convey the real shell is a `DSH_`-prefixed key of our
 * own, declared with a description and resolved synchronously.
 *
 * Scoping uses the same test as `auto-preset`: the agent's recorded workspace
 * directory. A session whose workspace is inside a distro is exactly a session
 * whose shell calls run in that distro — so a host session sees none of these.
 *
 * This is a TypeScript source built to `lib/shell-env.js`; edit THIS file and
 * run `pnpm run build` — the artifact under `lib/` is generated, and `pnpm test`
 * fails when it drifts.
 *
 * @module dsh-plugin-wsl-env/shell-env
 */

import z from "@deepseek-ai/schemastery";
import type { Context } from "@deepseek-ai/cordis";
import { uncToPosix } from "./paths.js";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { defaultDistro, defaultShell, linuxHomePath, listDistros, listRunningDistros } from "./wsl.js";
import { isDefaultDistro, pinnedDistro } from "./distro-route.js";
import { sharedAgent } from "./agent-shared.js";
import { scanListeningPorts } from "./ports.js";
import { currentUpdateFact, updateFactMessage } from "./update-check.js";
import { mapRemoteWorkspaceLocalPathSync } from "./remote-workspace-files.js";
import { distroFromWslHandle } from "./remote-terminal.js";
import { resolveRemoteWorkspaceStore } from "./remote-workspace-files.js";

/**
 * One Windows path as the POSIX side sees it through the default automount
 * (`C:\a\b` → `/mnt/c/a/b`). The doctor command names the app's own runtime
 * this way, because it is executed by the distro's shell through interop.
 * A moved automount root is the `distro.wsl-conf-automount` check's finding,
 * not this mapping's problem to guess.
 * @param p - the Windows path.
 * @returns the POSIX form for a `C:`-drive path; anything else passes through.
 */
export function windowsToPosix(p: string): string {
  const match = /^([A-Za-z]):[\\/](.*)$/.exec(p);
  if (match === null) return p;
  return `/mnt/${(match[1] ?? "").toLowerCase()}/${(match[2] ?? "").replaceAll("\\", "/")}`;
}

/**
 * The `DSH_WSL_DOCTOR` value: a ready-to-run POSIX-sh command that executes
 * the plugin's doctor from inside a distro session. The interpreter is the
 * app's own runtime in Node mode (`ELECTRON_RUN_AS_NODE=1` — the same
 * mechanism the probe suite uses for headless CLI runs), reached through
 * interop at its `/mnt/...` path; the script stays a Windows path because
 * the runtime is a Windows binary and interop translates arguments for
 * nothing. `WSLENV` is inlined so the flag actually crosses the boundary.
 * Windows hosts only: the whole mechanism is the interop path.
 * @param execPath - `process.execPath` in the app process (the runtime binary).
 * @param pluginRoot - the plugin's installed root (holding `scripts/doctor.mjs`).
 * @param isWindows - `process.platform === "win32"` at the call site.
 * @returns the command string, or undefined off Windows.
 */
export function doctorFact(execPath: string, pluginRoot: string, isWindows: boolean = process.platform === "win32"): string | undefined {
  if (!isWindows) return undefined;
  const script = join(pluginRoot, "scripts", "doctor.mjs");
  const existing = process.env.WSLENV;
  const wslenv = existing !== undefined && existing.length > 0 ? `ELECTRON_RUN_AS_NODE:${existing}` : "ELECTRON_RUN_AS_NODE";
  return `WSLENV=${posixQuote(wslenv)} ELECTRON_RUN_AS_NODE=1 ${posixQuote(windowsToPosix(execPath))} ${posixQuote(script)}`;
}

/**
 * Quote one value for a POSIX shell. A lone apostrophe would otherwise end
 * the quoted string early — a path may legally contain one, and the whole
 * command then fails with a syntax error instead of running the doctor.
 *
 * @param value - the raw value.
 * @returns the value in single quotes with embedded apostrophes escaped.
 */
function posixQuote(value: string): string {
  return `'${value.replace(/'/g, "'\\''")}'`;
}

export const name = "wsl-shell-env";

/**
 * Resolve the WSL distro a Session cwd belongs to: UNC directly, or a remote
 * workspace placeholder through its marker and execution-host displayName.
 *
 * @param cwd - Session working directory.
 * @param remoteStore - official remote-workspace placeholder store.
 * @param resolveHost - host handle to distro; defaults to `wsl-<distro>` naming.
 */
export function workspaceWslDistro(
  cwd: string,
  remoteStore: string,
  resolveHost: (host: string) => string = distroFromWslHandle,
): string | undefined {
  const direct = uncToPosix(cwd);
  if (direct !== undefined) return direct.distro;
  const store = remoteStore.trim();
  if (store.length === 0) return undefined;
  let mapped;
  try { mapped = mapRemoteWorkspaceLocalPathSync(store, cwd); } catch { return undefined; }
  if (mapped === undefined) return undefined;
  const named = resolveHost(mapped.host).trim();
  return named.length > 0 ? named : undefined;
}

export const inject = ["shellEnv"];

export const Config = z.object({
  /**
   * Distro these facts describe. Empty/`"auto"` follows each session's
   * workspace; an explicit name pins; `"default"` forces WSL's default.
   */
  distro: z.string().default(""),
  /** How often the listening-port snapshot refreshes, in milliseconds. */
  portsRefreshMs: z.number().default(10 * 1000),
  /**
   * The `wsl.exe` this row's probes and port scans run through — an
   * executable name or absolute path. Point it at the same transport the
   * `wsl-shell`/`wsl-fs` rows use, so the scans share those rows' resident
   * instead of forking a second one per distro under the stock executable,
   * and so a machine whose stock `wsl.exe` is gone can still answer.
   */
  wslPath: z.string().default("wsl.exe"),
  /** Official remote-workspace placeholder store; empty ignores placeholder cwds. */
  remoteWorkspaceStore: z.string().default(""),
});

/** The config schema's validated output. */
interface ShellEnvConfig {
  /** The distro mode: empty/`auto`, an explicit name, or `default`. */
  distro?: string;
  /** How often the listening-port snapshot refreshes, in milliseconds. */
  portsRefreshMs?: number;
  /** The transport this row's probes and scans run through. */
  wslPath?: string;
  /** Official remote-workspace placeholder store. */
  remoteWorkspaceStore?: string;
}

/**
 * The execution slice the shell-env registry hands a contributor's `resolve`;
 * the harness's execution object is structural here.
 */
interface ShellEnvExecution {
  /** The executing session's agent stub. */
  agent?: { session?: { header?: { cwd?: string | undefined } | undefined } | undefined } | undefined;
}

/** The agent shape carried by `agent/created` and the live-agent list. */
interface ShellEnvAgent {
  /** The session stub, when mounted. */
  session?: { header?: { cwd?: string | undefined } | undefined } | undefined;
}

/** The optional lifecycle slice used to warm facts only for active distros. */
interface ShellEnvLifecycle {
  /** The harness's agent-created event. */
  on?: (event: "agent/created", listener: (payload: { agent?: ShellEnvAgent } | undefined) => void) => () => boolean;
  /** The live agents at mount time. */
  agents?: { list: () => ShellEnvAgent[] };
}

/**
 * The cordis context extended with the `shellEnv` registry slice this plugin
 * contributes through. The registry belongs to the harness and its
 * declaration is not visible to this plugin, so it is spelled structurally on
 * top of the framework's {@link Context}.
 */
export type ShellEnvContext = Context & {
  shellEnv: {
    register: (contributor: {
      name: string,
      variables: Record<string, { description: string }>,
      resolve: (execution: ShellEnvExecution | undefined) => Record<string, string>,
    }) => () => void,
  },
};

/**
 * Contribute the WSL environment's facts to the shell-env registry.
 *
 * @param ctx - the cordis context.
 * @param config - the schema-validated plugin config.
 */
export async function apply(ctx: ShellEnvContext, config: ShellEnvConfig = {}): Promise<void> {
  // Registered FIRST: the distro lookups below can take tens of seconds, and a
  // fiber deactivated (hot reload) meanwhile must not come back and register
  // listeners, timers or a second `shellEnv` contributor on a dead context.
  let disposed = false;
  ctx.effect(() => () => {
    disposed = true;
  });
  // `resolve` is called synchronously by the registry (`Object.entries` of its
  // result), so a fact that needs `wsl.exe` cannot be fetched there. The
  // default/pinned distro's facts are warmed at mount WITHOUT blocking
  // activation and WITHOUT booting it: the warm runs only when WSL already
  // reports that distro running. Every other distro — and a stopped initial
  // one — is probed when a session created in it appears, so application
  // startup never pays a distro boot for an environment fact.
  const configured = config.distro ?? "";
  // Every probe and the port scan address the shared resident per (transport,
  // distro), so the row's own transport — not the stock executable — decides
  // which resident it talks to and whether the machine can answer at all.
  const wslPath = config.wslPath ?? "wsl.exe";
  // A sub-second interval would spin the poller and read as "every 0s" in
  // the variable's description; one second is the floor.
  const portsRefreshMs = Math.max(config.portsRefreshMs ?? 10_000, 1000);
  const pinned = pinnedDistro(configured);
  let distros: string[];
  if (pinned !== undefined) {
    distros = [pinned];
  } else {
    try {
      distros = await listDistros({ wslPath });
    } catch {
      distros = [];
    }
    if (distros.length === 0) {
      try {
        distros = [await defaultDistro({ wslPath })];
      } catch {
        distros = [];
      }
    }
  }
  if (disposed) return;
  const defaultName = distros[0];

  /**
   * The spelling this row uses for one distro: the listed name when WSL knows
   * it, the input otherwise. `facts`, the port polling and the snapshots are
   * keyed by it, so two casings of one distro must not become two entries.
   *
   * @param name - the distro name as a session or the config spelled it.
   * @returns the canonical spelling.
   */
  const canonicalDistro = (name: string): string => {
    const normalized = name.toLowerCase();
    return distros.find((known) => known.toLowerCase() === normalized) ?? name;
  };
  const remoteStore = resolveRemoteWorkspaceStore(config.remoteWorkspaceStore);
  /**
   * Resolve one session cwd to its distro: a WSL UNC directly, or a remote
   * workspace placeholder through its marker and execution-host display name.
   * Shared by the fact/port accept path and the live-session poller so a
   * placeholder session keeps its distro's ports alive exactly like a UNC one.
   */
  const distroOf = (cwd: string): string | undefined => {
    return workspaceWslDistro(cwd, remoteStore, (host) => {
      const registry = ctx.get("execHosts") as { handle?: (name: string) => string; get?: (handle: string) => { displayName?: string } | undefined } | undefined;
      try {
        const handle = registry?.handle?.(host) ?? host;
        const display = registry?.get?.(handle)?.displayName?.trim();
        if (display !== undefined && display.length > 0) return display;
      } catch { /* fall through to the default handle convention */ }
      return distroFromWslHandle(host);
    });
  };

  /** The facts one distro can answer; a failed probe leaves its key absent. */
  const facts = new Map<string, { shell?: string, home?: string }>();
  const inflight = new Set<string>();
  const ensureFacts = async (distro: string): Promise<void> => {
    if (disposed || facts.has(distro) || inflight.has(distro)) return;
    inflight.add(distro);
    try {
      const [shell, home] = await Promise.all([
        defaultShell(distro, { wslPath }),
        linuxHomePath(distro, { wslPath }).catch(() => undefined),
      ]);
      // A probe that failed leaves NO key behind: the comment above promises
      // that, and caching an all-undefined entry made one transient failure
      // permanent for the process (no DSH_WSL_SHELL/DSH_WSL_HOME until a
      // restart). A partial answer is still worth caching.
      if (shell !== undefined || home !== undefined) {
        facts.set(distro, { ...(shell === undefined ? {} : { shell }), ...(home === undefined ? {} : { home }) });
      }
    } finally {
      inflight.delete(distro);
    }
  };
  const initial = pinned ?? defaultName;
  if (initial !== undefined) {
    // Fire-and-forget, running-gated: a fact probe is `wsl.exe -d <distro>`,
    // which BOOTS a stopped distro, and awaiting it here put that boot on the
    // application's startup critical path (the loader waits for every row's
    // async apply before the app reports ready). A stopped distro keeps its
    // facts absent until `consider` warms them for a session created in it —
    // the moment its commands would boot it anyway. `resolve` serves facts
    // synchronously from the cache and tolerates their absence.
    void (async () => {
      try {
        const running = await listRunningDistros({ wslPath });
        if (disposed) return;
        if (running.some((name) => name.toLowerCase() === initial.toLowerCase())) await ensureFacts(initial);
      } catch {
        // WSL did not answer which distros run: leave the facts absent rather
        // than boot blind; a session's `consider` retries the warm.
      }
    })();
  }

  let doctorFactValue: string | undefined;
  const variables = {
    DSH_WSL_DISTRO: {
      description: "Name of the WSL distro this session's workspace lives in.",
    },
    DSH_WSL_SHELL: {
      description: "Absolute path of the login shell that model shell calls run in inside that distro. Commands are executed by this shell, not by bash.",
    },
    DSH_WSL_HOME: {
      description: "Home directory of the user model shell calls run as inside that distro.",
    },
    DSH_WSL_PORTS: {
      description: `Ports with a listener inside that distro (comma-separated, ascending), as of the last snapshot — refreshed every ${Math.round(portsRefreshMs / 1000)}s while the distro runs and a session works in it, so a dev server started moments ago may not be listed yet. Empty means none were listening at the last successful scan, the distro was not running, or no scan has succeeded yet; a failed scan keeps the last successful list.`,
    },
    DSH_WSL_PLUGIN_UPDATE: {
      description: "A newer release of this plugin (dsh-plugin-wsl-env), as of the last update check — checked against the registry about once a day. Empty means the installed version is current (or the check has not run yet). Upgrade from the sidebar WSL environment panel's version card (one-click upgrade), or from the Plugins page's Versions section; restart DSH or reload the page when the host reports it.",
    },
    DSH_WSL_DOCTOR: {
      description: "Ready-to-run command that executes this plugin's environment doctor (scripts/doctor.mjs) from inside a session, using the app's own runtime as Node — no terminal or separate Node install needed. Run it as: sh -c \"$DSH_WSL_DOCTOR --json\" (drop --json for the human report). The output ends in a verdict (ready, or blocked with per-failure copy-paste remedies).",
    },
  };

  // The port snapshot refreshes on a timer and is served synchronously: the
  // registry's resolve is sync by contract, so live reads are impossible —
  // the timer bounds staleness instead (see lib/ports.js). One shared timer
  // drives every polled distro, and a distro is polled only while a live
  // session works in it, using `touchIdle: false` scans so polling does not
  // extend the shared resident's idle timer. Once that resident retires for
  // idle (`retiredIdle`), passive ticks pause rather than respawning it, and
  // resume on the next session resolve/consider.
  const ports = new Map<string, number[]>();
  const polled = new Set<string>();
  const paused = new Set<string>();
  let pollTimer: ReturnType<typeof setInterval> | undefined;
  /** The scans in flight, by distro: a slow one is not overlapped by the next tick. */
  const scanning = new Set<string>();
  /**
   * Distros asked for since the last tick. Each gets one running-checked scan
   * whatever the live-agent list says of it: a session may resolve its
   * environment before the list carries it.
   */
  const requested = new Set<string>();
  const refreshPorts = async (distro: string) => {
    // The scan has an 8 s budget and the default interval is 10 s; on a slow
    // distro the next tick used to start a second scan beside the first.
    if (scanning.has(distro)) return;
    scanning.add(distro);
    try {
      const next = await scanListeningPorts(sharedAgent(distro, wslPath), 8000);
      if (next === undefined) {
        // A transient agent outage must not read as "no ports": keep the last
        // successful snapshot and leave a debug breadcrumb.
        (ctx as Context & { logger?: { debug?: (message: string) => void } }).logger?.debug?.(
          "wsl-shell-env: port snapshot failed; keeping the last known list",
        );
        return;
      }
      ports.set(distro, next);
    } catch {
      // Same posture as a failed scan: keep the last successful list.
    } finally {
      scanning.delete(distro);
    }
  };
  /**
   * The distros live sessions work in, lower-cased; undefined when the agent
   * registry cannot be read, which is taken as "every polled distro is in
   * use" — an unreadable fact must not silence a working poller.
   */
  const sessionDistros = (): Set<string> | undefined => {
    const live = ctx.get("agents") as ShellEnvLifecycle["agents"] | undefined;
    if (typeof live?.list !== "function") return undefined;
    const active = new Set<string>();
    for (const agent of live.list()) {
      const named = distroOf(String(agent?.session?.header?.cwd ?? ""));
      if (named !== undefined) active.add(named.toLowerCase());
    }
    return active;
  };
  /** Stop polling a distro; its last snapshot stays readable. */
  const stopPorts = (distro: string): void => {
    polled.delete(distro);
    paused.delete(distro);
    if (polled.size === 0 && pollTimer !== undefined) {
      clearInterval(pollTimer);
      pollTimer = undefined;
    }
  };
  let ticking = false;
  /**
   * One refresh round for every polled distro. Pollers without a live session
   * are dropped first, and distros whose shared resident already retired for
   * idle pause until a session resolves or creates again (no respawn on passive
   * ticks, no wasted `wsl.exe -l --running`). Remaining candidates share one
   * running-distro check so a stopped distro is never booted.
   */
  const tick = async (): Promise<void> => {
    if (disposed || ticking) return;
    ticking = true;
    try {
      const active = sessionDistros();
      for (const distro of [...polled]) {
        if (requested.has(distro) || active === undefined || active.has(distro.toLowerCase())) continue;
        stopPorts(distro);
      }
      const asked = new Set(requested);
      requested.clear();
      if (polled.size === 0) return;
      const candidates: string[] = [];
      for (const distro of [...polled]) {
        if (!asked.has(distro) && sharedAgent(distro, wslPath).retiredIdle) {
          paused.add(distro);
          continue;
        }
        paused.delete(distro);
        candidates.push(distro);
      }
      if (candidates.length === 0) return;
      let running: Set<string> | undefined;
      try {
        running = new Set((await listRunningDistros({ wslPath })).map((name) => name.toLowerCase()));
      } catch {
        // WSL did not answer: probe as before rather than guess a distro stopped.
      }
      for (const distro of candidates) {
        if (running !== undefined && !running.has(distro.toLowerCase())) {
          ports.set(distro, []);
          continue;
        }
        void refreshPorts(distro);
      }
    } finally {
      ticking = false;
    }
  };
  const ensurePorts = (distro: string) => {
    requested.add(distro);
    if (polled.has(distro)) {
      if (paused.delete(distro)) void tick();
      return;
    }
    polled.add(distro);
    if (pollTimer === undefined) {
      pollTimer = setInterval(() => void tick(), portsRefreshMs);
      pollTimer.unref?.();
    }
    void tick();
  };

  const lifecycle = ctx as unknown as ShellEnvLifecycle;
  const consider = (agent: ShellEnvAgent | undefined) => {
    if (disposed) return;
    const named = distroOf(String(agent?.session?.header?.cwd ?? ""));
    if (named === undefined) return;
    if (pinned !== undefined && named.toLowerCase() !== pinned.toLowerCase()) return;
    if (isDefaultDistro(configured) && defaultName !== undefined && named.toLowerCase() !== defaultName.toLowerCase()) return;
    const distro = canonicalDistro(named);
    void ensureFacts(distro);
    ensurePorts(distro);
  };
  if (disposed) return;
  const off = lifecycle.on?.("agent/created", (payload) => consider(payload?.agent));
  // The live-agent sweep is a convenience, not a dependency: `inject` names
  // only `shellEnv`, so reading `ctx.agents` as a property makes cordis 4
  // throw "cannot get property \"agents\" without inject" and marks the whole
  // component failed. `ctx.get` is the sanctioned read for a service this
  // plugin did not inject, and it answers undefined when no agent loop is
  // composed — the row still activates and resolves facts per shell call.
  const live = ctx.get("agents") as ShellEnvLifecycle["agents"];
  for (const agent of live?.list?.() ?? []) consider(agent);

  const dispose = ctx.shellEnv.register({
    name: "dsh-plugin-wsl-env",
    variables,
    resolve: (execution) => {
      const cwd = execution?.agent?.session?.header?.cwd;
      const named = distroOf(String(cwd ?? ""));
      if (named === undefined) return {};
      if (pinned !== undefined && named.toLowerCase() !== pinned.toLowerCase()) return {};
      if (isDefaultDistro(configured) && defaultName !== undefined && named.toLowerCase() !== defaultName.toLowerCase()) return {};
      const canonical = canonicalDistro(named);
      const doctorCommand = doctorFactValue ?? doctorFact(process.execPath, dirname(dirname(fileURLToPath(import.meta.url))));
      doctorFactValue = doctorCommand;
      const known = facts.get(canonical);
      ensurePorts(canonical);
      const resolved: Record<string, string> = {
        DSH_WSL_DISTRO: canonical,
        DSH_WSL_PORTS: (ports.get(canonical) ?? []).join(","),
        // The update fact is distro-agnostic, but the sessions this row serves
        // are exactly the distro ones, so it rides the same accepted-branch —
        // the timer-fed state is read synchronously, like the ports snapshot.
        DSH_WSL_PLUGIN_UPDATE: updateFactMessage(currentUpdateFact()),
        // The doctor command is host-shaped (Windows paths), so it exists only
        // where the interop mechanism exists; elsewhere the key stays absent.
        ...(doctorCommand === undefined ? {} : { DSH_WSL_DOCTOR: doctorCommand }),
      };
      if (known?.home !== undefined) resolved.DSH_WSL_HOME = known.home;
      if (known?.shell !== undefined) resolved.DSH_WSL_SHELL = known.shell;
      return resolved;
    },
  });

  // Disposing matters: a config hot-reload re-runs apply(), and the registry
  // rejects a second contributor claiming the same keys.
  ctx.effect(() => () => {
    off?.();
    if (pollTimer !== undefined) clearInterval(pollTimer);
    pollTimer = undefined;
    polled.clear();
    paused.clear();
    dispose();
  });
}
