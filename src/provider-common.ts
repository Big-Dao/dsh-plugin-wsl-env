import { canonicalPath, SandboxInvalidRootError, SandboxUnavailableError } from "@deepseek-ai/dsh-sandbox";
import type { ConfinedSandboxMode, SandboxExecutionPolicy } from "@deepseek-ai/dsh-sandbox";
import type { Context } from "@deepseek-ai/cordis";
import type { SessionRuntimeEntry } from "./session-runtime.js";
import type { WslAgent } from "./agent.js";
import { posixToUnc, toLinuxPath, uncToPosix } from "./paths.js";
import { distroOfUnc, isDefaultDistro, pinnedDistro } from "./distro-route.js";
import { linuxHomePath } from "./wsl.js";
import { DenyReadError, DenyReadsProbeError, EMPTY_DENY_MASKS, denyReadsConflict, resolveDenyMasks, type DenyMasks, type DenySkipped } from "./deny-reads.js";
import { WritableRootError, ensureWritableRoots, resolveWritableRoots } from "./writable-roots.js";
import { distroFromWslHandle } from "./remote-terminal.js";
import { mapRemoteWorkspaceLocalPathSync, resolveRemoteWorkspaceStore, type RemoteWorkspaceFileLocation } from "./remote-workspace-files.js";
import { wslHostDistro } from "./wsl-hosts.js";

const AUTO_SCOPE_RECHECK_MS = 60_000;

/**
 * How long a session runtime must have been quiet before the sweep may end
 * the session of one that no live agent holds any more. The same window the
 * shared resident idles out after; a live session's runtime is never subject
 * to it, however long it sits quiet.
 */
export const ORPHAN_RUNTIME_IDLE_MS = 600_000;

/** How often a provider sweeps its session runtimes for unheld ones. */
export const ORPHAN_SWEEP_MS = 60_000;

interface DistroHomeOwner {
  config: unknown;
  resolvedHomes: Map<string, string>;
}

/**
 * The configured default workdir, or an empty string when the operator left it
 * unset. `cwd` is a volatile field on both providers, so it is read through
 * `.get()`, and it may be absent entirely.
 */
export function configuredCwd(config: { cwd?: { get(): string | undefined } }): string {
  return String(config.cwd?.get?.() ?? "").trim();
}

/**
 * The distro user's home as a Linux path, cached per distro on the provider
 * instance whose `distro`/`wslPath` config it belongs to.
 */
export async function distroHome(owner: DistroHomeOwner, distro: string): Promise<string> {
  const cached = owner.resolvedHomes.get(distro);
  if (cached !== undefined) return cached;
  const config = owner.config as { wslPath: string };
  const home = await linuxHomePath(distro, { wslPath: config.wslPath });
  owner.resolvedHomes.set(distro, home);
  return home;
}

/**
 * Translate workspace-write grants into the vocabulary used by the target
 * filesystem. Every target this fence serves lives inside the distro, so the
 * workspace, the distro temp areas and the resolved extras are all expressed
 * as distro UNC roots; a host-rooted workspace is translated through `/mnt`
 * rather than keeping Windows spellings that can never match a distro target.
 */
export function wslWritableRoots(policy: SandboxExecutionPolicy, distro: string, linuxExtraRoots: readonly string[]): string[] {
  if (policy.mode !== "workspace-write") return [];
  const roots = new Set<string>();
  // An empty (or blank) workspaceRoot is a policy no host service can mint —
  // the policy service rejects non-absolute roots at construction and resolve
  // — but a hand-built one must fail closed, the way v0.29.2 refused:
  // toLinuxPath("") is "", and the "/" fallback this used to keep minted the
  // distro root as a grant, prefix-approving every target in the distro where
  // an absent workspace slot grants nothing but the temp areas. Omit the
  // slot instead; the confined process path fails on its own later (bwrap
  // refuses the empty bind), so the fence narrows here and never widens.
  const workspace = policy.workspaceRoot.trim();
  if (workspace.length > 0) roots.add(canonicalPath(workspace));
  // The filesystem this fence belongs to is always the distro, so express the
  // policy's roots in the distro coordinate even when the workspace itself is
  // a host path. The confined resident binds exactly this set (`toLinuxPath`,
  // `/tmp`, `/var/tmp`, `/dev/shm` and the resolved extras); the fence must not be
  // narrower than the kernel it fronts. A workspace that names ANOTHER
  // distro is not translated: its Linux spelling would grant the same path
  // here, which the policy never granted.
  const parsedWorkspace = uncToPosix(workspace);
  const foreignWorkspace = parsedWorkspace !== undefined && parsedWorkspace.distro.toLowerCase() !== distro.toLowerCase();
  if (workspace.length > 0 && !foreignWorkspace) {
    roots.add(canonicalPath(posixToUnc(distro, toLinuxPath(workspace))));
  }
  roots.add(canonicalPath(posixToUnc(distro, "/tmp")));
  // `bwrapProfileArgs` mounts `/var/tmp` writable exactly like `/tmp`.
  roots.add(canonicalPath(posixToUnc(distro, "/var/tmp")));
  roots.add(canonicalPath(posixToUnc(distro, "/dev/shm")));
  for (const root of linuxExtraRoots) roots.add(canonicalPath(posixToUnc(distro, root)));
  return [...roots];
}

/** The fields of a mapped remote-workspace placeholder that policy-root normalization needs. */
export type PolicyPlaceholderMapping = Pick<RemoteWorkspaceFileLocation, "host" | "remotePath">;

/** Options for {@link normalizePolicyWritableRoots}. */
export interface NormalizePolicyWritableRootsOptions {
  /** The distro the command runs in. */
  distro: string;
  /** Official remote-workspace placeholder store; empty selects the default store. */
  remoteWorkspaceStore?: string | undefined;
  /** Resolve an execution-host handle to its distro name; defaults to the `wsl-<distro>` handle suffix. */
  resolveHostDistro?: ((host: string) => string | undefined) | undefined;
  /** Test seam: map one local placeholder path; defaults to the remote-workspace marker lookup. */
  mapPlaceholder?: ((root: string) => PolicyPlaceholderMapping | undefined) | undefined;
}

/**
 * Resolve one execution-host handle to the distro that runs it. The WSL host
 * registry names the distro exactly; without a record the registry's display
 * name stands in when it names a distro directly, and otherwise the default
 * `wsl-<distro>` handle convention applies.
 *
 * @param ctx - the composition context carrying the optional `execHosts` registry.
 * @param hostId - the execution-host handle.
 * @returns the distro name, or an empty string when the handle names no WSL distro.
 */
export function resolveExecHostDistro(ctx: unknown, hostId: string): string {
  // The plugin's own registry names the distro exactly: a custom `handle:` has
  // no `wsl-<distro>` spelling to slice, and a custom `displayName` is a label,
  // not a distro. Only an unregistered handle falls back to the displayName
  // heuristic and then the handle convention.
  // `ctx` is `unknown` here; the structural `{ get }` is all the query reads.
  const recorded = wslHostDistro(ctx as { get?: (name: string) => unknown } | undefined, hostId);
  if (recorded !== undefined) return recorded;
  try {
    const registry = (ctx as { get?: (name: string) => unknown } | undefined)?.get?.("execHosts") as {
      get?: (handle: string) => { displayName?: unknown } | undefined;
      list?: () => Array<{ handle?: unknown; displayName?: unknown }>;
    } | undefined;
    const entry = registry?.get?.(hostId)
      ?? registry?.list?.().find((candidate) => String(candidate.handle) === hostId);
    const display = typeof entry?.displayName === "string" ? entry.displayName.trim() : "";
    if (display.length > 0 && !/\s/u.test(display)) return display;
  } catch {
    // Fall through to the default handle convention.
  }
  return distroFromWslHandle(hostId);
}

/**
 * Normalize the shared policy's `additionalWritableRoots` before they reach
 * {@link resolveWritableRoots}. A Layer B Windows placeholder path is a valid
 * grant only when its authoritative remote-workspace marker maps it to a path
 * in the SAME distro: then the Linux path is the real grant. Everything else
 * (an ordinary drive path, another distro's placeholder, a missing or broken
 * marker) is returned unchanged so the resolver fails closed as before.
 *
 * @param roots - the policy's raw `additionalWritableRoots`.
 * @param options - the distro, placeholder store and optional test seams.
 * @returns the roots with same-distro placeholder paths replaced by Linux paths.
 */
export function normalizePolicyWritableRoots(
  roots: readonly string[] | undefined,
  options: NormalizePolicyWritableRootsOptions,
): string[] {
  if (roots === undefined || roots.length === 0) return [];
  const store = resolveRemoteWorkspaceStore(options.remoteWorkspaceStore);
  const mapPlaceholder = options.mapPlaceholder
    ?? ((root: string) => mapRemoteWorkspaceLocalPathSync(store, root));
  const distro = options.distro.toLowerCase();
  return roots.map((root) => {
    if (typeof root !== "string" || root.length === 0) return root;
    try {
      const mapped = mapPlaceholder(root);
      if (mapped === undefined) return root;
      const hostDistro = (options.resolveHostDistro?.(mapped.host) ?? distroFromWslHandle(mapped.host)).trim();
      if (hostDistro.length === 0 || hostDistro.toLowerCase() !== distro) return root;
      return mapped.remotePath;
    } catch {
      // A broken marker is not a grant: let the strict resolver refuse the original spelling.
      return root;
    }
  });
}

/**
 * Resolve configured and policy-provided roots for one distro, then verify
 * their physical directories before they are bound into a confinement profile.
 */
export async function effectiveWritableRoots(input: {
  configured?: readonly string[] | undefined;
  /** Per-distro overrides of `configured`; see `writableRootsForDistro`. */
  configuredByDistro?: Readonly<Record<string, readonly string[]>> | undefined;
  policy?: SandboxExecutionPolicy | undefined;
  /** Official remote-workspace placeholder store; empty selects the default store. */
  remoteWorkspaceStore?: string | undefined;
  /** Resolves one execution-host handle to its distro name. */
  resolveHostDistro?: ((host: string) => string | undefined) | undefined;
  /** Test seam: placeholder mapper; see {@link normalizePolicyWritableRoots}. */
  mapRemotePlaceholder?: ((root: string) => PolicyPlaceholderMapping | undefined) | undefined;
  distro: string;
  home: string;
  wslPath: string;
  signal?: AbortSignal | undefined;
  run?: ((argv: string[]) => Promise<string>) | undefined;
  check?: boolean;
}): Promise<string[]> {
  try {
    const roots = resolveWritableRoots({
      configured: input.configured,
      configuredByDistro: input.configuredByDistro,
      policy: normalizePolicyWritableRoots(input.policy?.additionalWritableRoots, {
        distro: input.distro,
        remoteWorkspaceStore: input.remoteWorkspaceStore,
        resolveHostDistro: input.resolveHostDistro,
        mapPlaceholder: input.mapRemotePlaceholder,
      }),
      home: input.home,
      distro: input.distro,
      workspaceRoot: toLinuxPath(input.policy?.workspaceRoot ?? input.home),
    });
    if (input.check !== false) {
      await ensureWritableRoots({ wslPath: input.wslPath, distro: input.distro, roots, signal: input.signal, ...(input.run === undefined ? {} : { run: input.run }) });
    }
    return roots;
  } catch (error) {
    if (error instanceof WritableRootError) throw new SandboxInvalidRootError(error.root, error.reason);
    throw error;
  }
}

/**
 * Resolve a row's `denyReads` list into the physical paths a confinement
 * profile hides — the one place both providers share, so the command row and
 * the filesystem row reach the same verdict and the same error vocabulary.
 * Off is free: an unconfined row (`sandbox: false`), an unconfined mode
 * (`undefined` or `danger-full-access`) and an empty list all return the
 * frozen empty masks with no probe and no extra round trip. A list that
 * cannot be resolved refuses the operation instead of running un-denied; a
 * list that would hide the workspace or a writable grant is a configuration
 * error, because the sandbox would bind a hidden path writable again. An
 * entry the probe refuses — another letter case of its path names the same
 * file, or the probe could not check that — refuses the list the same way.
 *
 * @param options - the row's entries and stance, the operation's mode,
 *   distro, workspace and grants, the transport, and the host runner.
 * @returns the physical paths to hide.
 * @throws {SandboxInvalidRootError} when an entry is not a supported
 *   spelling, was refused by the probe, or would hide the workspace or one
 *   of `writableRoots`.
 * @throws {SandboxUnavailableError} when the distro cannot answer the probe.
 */
export async function effectiveDenyMasks(options: {
  entries: readonly string[] | undefined;
  sandbox: boolean;
  mode: string | undefined;
  distro: string;
  /** Any coordinate system; `undefined` skips the conflict check. */
  workspaceRoot: string | undefined;
  writableRoots?: readonly string[];
  wslPath: string;
  run: (argv: string[]) => Promise<string>;
  /** Optional physical path resolver so symlinked workspaces are checked too. */
  resolvePath?: (linuxPath: string) => Promise<string>;
  /** Optional observer for entries skipped during the in-distro probe. */
  onSkipped?: (skipped: readonly DenySkipped[]) => void;
  signal?: AbortSignal | undefined;
}): Promise<DenyMasks> {
  if (!options.sandbox || options.mode === undefined || options.mode === "danger-full-access") return EMPTY_DENY_MASKS;
  if ((options.entries?.length ?? 0) === 0) return EMPTY_DENY_MASKS;
  try {
    const { masks, skipped } = await resolveDenyMasks({
      entries: options.entries ?? [],
      wslPath: options.wslPath,
      distro: options.distro,
      run: options.run,
      ...(options.signal === undefined ? {} : { signal: options.signal }),
    });
    if (skipped.length > 0) options.onSkipped?.(skipped);
    const workspace = options.workspaceRoot === undefined ? undefined : toLinuxPath(options.workspaceRoot);
    let physicalWorkspace: string | undefined;
    if (workspace !== undefined && options.resolvePath !== undefined) {
      try {
        physicalWorkspace = await options.resolvePath(workspace);
      } catch {
        // Fall back to lexical check when the path cannot be resolved yet.
      }
    }
    const workspaceCandidates = [
      ...(workspace === undefined ? [] : [workspace]),
      ...(physicalWorkspace !== undefined && physicalWorkspace !== workspace ? [physicalWorkspace] : []),
    ];
    const conflict = denyReadsConflict(masks, [...workspaceCandidates, ...(options.writableRoots ?? [])]);
    if (conflict !== undefined) {
      const detail = "lies inside a denyReads path; the session would be blind to it — remove the entry or the grant";
      // The subject names the refused path's role: the workspace is not an
      // "additional" grant, and the operator trims a different list for it.
      if (conflict === workspace || conflict === physicalWorkspace) {
        throw new SandboxInvalidRootError(workspace ?? conflict, detail, "workspace directory");
      }
      throw new SandboxInvalidRootError(conflict, detail);
    }
    return masks;
  } catch (error) {
    if (error instanceof DenyReadError) throw new SandboxInvalidRootError(error.entry, error.reason, "denyReads entry");
    if (error instanceof DenyReadsProbeError) {
      // The guards above excluded `undefined` and `danger-full-access`, so the
      // mode here is one of the two confined ones.
      throw new SandboxUnavailableError(options.mode as ConfinedSandboxMode, error.message);
    }
    throw error;
  }
}

import { effectiveMaskWindowsDrive } from "./policy-core.js";

export { effectiveMaskWindowsDrive };

/**
 * The warning a command row owes at start for its `denyReads` list, or
 * undefined when the list can hold for commands.
 *
 * The masks land inside the bwrap mount namespace. A confined command that can
 * still start a Windows program hands it the distro to read through
 * `\\wsl.localhost\<distro>\…`, where no mount namespace of ours applies, so
 * the command plane needs two things besides the list: the drive hidden
 * (`interopVisibility: masked`, or `disabled` once the distro itself closed
 * interop) and the interop transport shadowed (`socketIsolation: strict`,
 * since a PE copied into the workspace runs without `/mnt`). The default
 * posture has neither, so a list alone leaves the command plane open.
 *
 * The row still runs without them — refusing would make `denyReads` force two
 * switches with usability costs onto every profile, which is the maintainer's
 * decision, not this row's — but it says so once, so a list that does not
 * hold is never silent.
 *
 * @param config - the row's sandbox switch, list and stances.
 * @returns the warning, or undefined when nothing is missing.
 */
export function denyReadsCommandPlaneWarning(config: {
  sandbox: boolean;
  denyReads?: readonly string[] | undefined;
  interopVisibility?: "visible" | "masked" | "disabled";
  socketIsolation: string;
}): string | undefined {
  if (!config.sandbox || (config.denyReads?.length ?? 0) === 0 || config.interopVisibility === "disabled") return undefined;
  const missing: string[] = [];
  if (!effectiveMaskWindowsDrive(config)) missing.push("interopVisibility is not masked, so a confined command can still launch Windows programs from /mnt");
  if (config.socketIsolation !== "strict") missing.push("socketIsolation is not strict, so a program copied into the workspace can still reach the interop transport /run/WSL");
  if (missing.length === 0) return undefined;
  return "wsl-shell: denyReads is set, but the list does not hold for commands. "
    + `Missing on this row: ${missing.join("; ")}. `
    + "Such a program reads the distro through \\\\wsl.localhost\\<distro>\\… outside the bwrap mount namespace, "
    + "so a listed path stays readable from commands (the file tools and the search tool refuse it as configured). "
    + "To close it, set interopVisibility: masked and socketIsolation: strict on this row — confined commands then cannot read /mnt/<drive>, and D-Bus and container clients inside them fail — "
    + "or disable interop in the distro ([interop] enabled=false in /etc/wsl.conf, then wsl.exe --shutdown) and declare interopVisibility: disabled. "
    + "Keep the wsl-fs row on the same two values so commands and writes share one session runtime. "
    + "The row runs as configured; see docs/CONFIGURATION.md, \"Hidden paths (denyReads)\".";
}

/** Resolve the distro for an operation from its configuration and candidates. */
export async function resolveOperationDistro(configured: string, candidates: ReadonlyArray<string | undefined>, probeDefault: () => Promise<string>): Promise<string> {
  const pinned = pinnedDistro(configured);
  if (pinned !== undefined) return pinned;
  if (!isDefaultDistro(configured)) {
    for (const candidate of candidates) {
      const named = distroOfUnc(candidate);
      if (named !== undefined) return named;
    }
  }
  return probeDefault();
}

/**
 * Choose the session runtime policy for one distro, retrying an automatic
 * failed probe after its short cache expires.
 */
export async function sessionRuntimeWanted(
  value: boolean | "auto",
  distro: string,
  ensure: () => Promise<void>,
  cache: Map<string, { usable: boolean, checkedAt: number }>,
): Promise<boolean> {
  if (value === false) return false;
  if (value === true) {
    await ensure();
    return true;
  }
  const cached = cache.get(distro);
  if (cached?.usable === true) return true;
  if (cached !== undefined && Date.now() - cached.checkedAt < AUTO_SCOPE_RECHECK_MS) return false;
  try {
    await ensure();
    cache.set(distro, { usable: true, checkedAt: Date.now() });
    return true;
  } catch {
    cache.set(distro, { usable: false, checkedAt: Date.now() });
    return false;
  }
}

/**
 * The per-provider bookkeeping the filesystem and shell providers share.
 *
 * Both rows cache distro homes, hold session runtimes by registry key, cache
 * the session-runtime preflight that succeeded per distro, and cache the
 * `auto` preflight verdict. Own the state in one place so a semantic change
 * (the last one was the session-runtime move) is made once, not twice.
 */
export class ProviderRuntimeBook {
  /** Per-distro homes, so two concurrent distros cannot share one. */
  readonly homes = new Map<string, string>();
  /** The runtimes this provider holds, by registry key. */
  readonly sessionRuntimeEntries = new Map<string, SessionRuntimeEntry>();
  /** Distros whose session-runtime preflight has succeeded. */
  readonly sessionRuntimePreflight = new Set<string>();
  /** Per-distro `auto` verdicts, re-probed when they were negative and stale. */
  readonly autoSessionScope = new Map<string, { usable: boolean, checkedAt: number }>();
}

/** The lifecycle slice the session-end wiring listens on. */
export interface SessionLifecycle {
  /** The harness's agent-disposed event, carrying the agent that left. */
  on: (event: "agent/disposed", listener: (payload: { agent?: { id: string } | undefined } | undefined) => void | Promise<void>) => () => boolean;
}

/** The registry slice a provider's session-end wiring drives. */
interface SessionRuntimeRegistry {
  /** Release one reference. */
  release: (key: string) => Promise<void>;
  /** Whether the registry still keeps a cached entry. */
  holds: (entry: SessionRuntimeEntry) => boolean;
  /** End one session for every holder. */
  releaseSession: (sessionId: string) => Promise<void>;
}

/** The provider state the session-end wiring reads and keeps. */
export interface SessionEndOwner {
  /** The provider's book. */
  runtimeBook: ProviderRuntimeBook;
  /** The registry; tests substitute it after construction. */
  sessionRuntimes: SessionRuntimeRegistry;
  /** The provider's token for requests that carry no session identity. */
  sessionRuntimeOwner: string;
}

/**
 * Drop one provider's references to every runtime a session used. The book
 * entries go first and together — a request for that session arriving
 * meanwhile acquires a fresh runtime instead of reusing one being torn down —
 * and the references are released afterwards.
 *
 * @param owner - the provider dropping its references.
 * @param sessionId - the session that ended.
 * @returns resolved once every dropped reference is released.
 */
async function dropSessionRuntimes(owner: SessionEndOwner, sessionId: string): Promise<void> {
  const keys = [...owner.runtimeBook.sessionRuntimeEntries]
    .filter(([, entry]) => entry.sessionId === sessionId)
    .map(([key]) => key);
  for (const key of keys) owner.runtimeBook.sessionRuntimeEntries.delete(key);
  for (const key of keys) await owner.sessionRuntimes.release(key);
}

/**
 * The sessions to end: every one whose runtimes are quiet past the idle
 * window and that nothing holds any more — no live agent serves it, or it
 * was never a session at all (the provider's own token).
 *
 * The sweep is the safety net under `agent/disposed`, not a second way to end
 * a session: a runtime used inside the window is spared whatever its session
 * looks like, and when the harness exposes no agent registry to read, every
 * runtime is spared — an unreadable fact is never read as "gone".
 *
 * @param object - the held runtimes and the facts the verdict needs.
 * @returns the session ids to end, without duplicates.
 */
export function orphanedSessions({ entries, sessionless, sessionLive, now, idleMs = ORPHAN_RUNTIME_IDLE_MS }: {
  /** The runtimes a provider holds. */
  entries: Iterable<SessionRuntimeEntry>;
  /** The token the provider keys sessionless requests by. */
  sessionless: string;
  /**
   * Whether a live agent still serves a session; `undefined` when that cannot
   * be read.
   */
  sessionLive: (sessionId: string) => boolean | undefined;
  /** The current time, epoch ms. */
  now: number;
  /** How long a runtime must have been quiet; defaults to {@link ORPHAN_RUNTIME_IDLE_MS}. */
  idleMs?: number;
}): string[] {
  const sessions = new Set<string>();
  for (const entry of entries) {
    if (!isQuiet(entry.agent, now, idleMs)) continue;
    if (entry.sessionId !== sessionless && sessionLive(entry.sessionId) !== false) continue;
    sessions.add(entry.sessionId);
  }
  return [...sessions];
}

/**
 * Whether a runtime's resident has been quiet for the idle window. A resident
 * that reports no activity time is never called quiet.
 *
 * @param agent - the runtime's resident.
 * @param now - the current time, epoch ms.
 * @param idleMs - the idle window.
 * @returns true when the window has fully elapsed since its last exchange.
 */
function isQuiet(agent: Pick<WslAgent, "lastActivityAt">, now: number, idleMs: number): boolean {
  return typeof agent.lastActivityAt === "number" && now - agent.lastActivityAt >= idleMs;
}

/**
 * Tie one provider's session runtimes to the sessions they belong to.
 *
 * The preset realm both providers live in is shared by every session and
 * outlives all of them: upstream disposes its scope only when the preset
 * definition is unregistered, so nothing registered there runs "when the
 * session ends". What fires per session is the harness's `agent/disposed` —
 * the rows inside a preset inherit the preset scope's tag, and an agent's
 * events are dispatched up the scope chain — so that event ends the session
 * here. A periodic sweep underneath ends the sessions whose runtimes sit
 * quiet with no live agent behind them: it covers a session end the event did
 * not deliver, and requests that never named a session at all.
 */
export class SessionEndWatch {
  /** The provider whose runtimes this watch ends. */
  private readonly owner: SessionEndOwner;
  /** Whether a live agent still serves a session; `undefined` when unreadable. */
  private readonly sessionLive: (sessionId: string) => boolean | undefined;
  /** The unheld-session sweep, running while the provider holds a runtime. */
  private sweep: NodeJS.Timeout | null = null;
  /** Detaches the `agent/disposed` listener. */
  private readonly off: () => void;

  /**
   * @param owner - the provider; read at call time, so a test may substitute
   *   its registry after construction.
   * @param ctx - the provider's composition context.
   */
  constructor(owner: SessionEndOwner, ctx: Context) {
    this.owner = owner;
    this.sessionLive = sessionLiveReader(ctx);
    // The promise is returned, not discarded: the harness contains and logs a
    // listener's rejected teardown instead of turning it into an unhandled
    // rejection.
    this.off = (ctx as unknown as SessionLifecycle).on("agent/disposed", (payload) => {
      const id = payload?.agent?.id;
      return id === undefined ? undefined : this.endSession(id);
    });
  }

  /**
   * End one session for this provider: its own references go first, so its
   * book never names a runtime being torn down, then the registry ends the
   * session for every holder.
   *
   * @param sessionId - the session that ended.
   * @returns resolved once the session's runtimes are torn down.
   */
  async endSession(sessionId: string): Promise<void> {
    await dropSessionRuntimes(this.owner, sessionId);
    await this.owner.sessionRuntimes.releaseSession(sessionId);
    if (this.owner.runtimeBook.sessionRuntimeEntries.size === 0) this.stopSweep();
  }

  /**
   * Make sure the unheld-session sweep runs; called once the provider holds a
   * runtime. The timer never keeps the process alive.
   */
  ensureSweep(): void {
    if (this.sweep !== null) return;
    const timer = setInterval(() => {
      for (const sessionId of orphanedSessions({
        entries: this.owner.runtimeBook.sessionRuntimeEntries.values(),
        sessionless: this.owner.sessionRuntimeOwner,
        sessionLive: this.sessionLive,
        now: Date.now(),
      })) {
        void this.endSession(sessionId).catch(() => {});
      }
    }, ORPHAN_SWEEP_MS);
    timer.unref?.();
    this.sweep = timer;
  }

  /** Stop the sweep while the provider holds nothing; a later acquire restarts it. */
  stopSweep(): void {
    if (this.sweep !== null) clearInterval(this.sweep);
    this.sweep = null;
  }

  /** Detach the listener and stop the sweep: the provider is going away. */
  dispose(): void {
    this.off();
    this.stopSweep();
  }
}

/**
 * Whether a live agent still serves a session, read from the harness's agent
 * registry. `agents` is read with `ctx.get` because the providers do not
 * inject it — a property read of an uninjected service throws in cordis 4 —
 * and an unreadable registry answers `undefined`, which the sweep takes as
 * "do not know", never as "gone".
 *
 * @param ctx - the provider's composition context.
 * @returns the liveness reader.
 */
function sessionLiveReader(ctx: Context): (sessionId: string) => boolean | undefined {
  return (sessionId) => {
    try {
      const agents = ctx.get("agents") as { get?: (id: string) => unknown } | undefined;
      if (typeof agents?.get !== "function") return undefined;
      return agents.get(sessionId) !== undefined;
    } catch {
      return undefined;
    }
  };
}
