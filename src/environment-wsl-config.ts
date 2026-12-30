/**
 * Cordis provider `environment-wsl-config`: discovers installed WSL distros via
 * `wsl.exe -l -q` and lazily registers each as a confined `ctx.execHosts`
 * handle (`wsl-<distro>`), tracking additions and removals without displacing
 * explicit `environment-wsl` registrations.
 *
 * This is a TypeScript source built to `lib/environment-wsl-config.js`; edit
 * THIS file and run `pnpm run build` — the artifact under `lib/` is generated,
 * and `pnpm test` fails when it drifts.
 *
 * @module dsh-plugin-wsl-env/environment-wsl-config
 */

import z from "@deepseek-ai/schemastery";
import type { Context } from "@deepseek-ai/cordis";
import type { ExecHostChannel, ExecHostRegistry, ExecHostTransport } from "@deepseek-ai/dsh-exec-host";
import type { FileSystem } from "@deepseek-ai/dsh-fs";
import { validateDenyReadsConfig } from "./deny-reads.js";
import { validateAllowDevicesConfig } from "./allowed-devices.js";
import { installExecHostSandboxGrants } from "./exec-host-sandbox-grants.js";
import { isWorldPathUnder, linuxPathContains, posixToUnc, uncToPosix } from "./paths.js";
import { distroFromWslHandle } from "./remote-terminal.js";
import { listRegisteredWslWorkspaces, resolveRemoteWorkspaceStore } from "./remote-workspace-files.js";
import { findLinkedWorktreeCommonDir } from "./worktree-grants.js";
import { configuredWritableRootsForDistro, registerConfiguredWritableRoots, validateWritableRootsByDistroConfig, validateWritableRootsConfig } from "./writable-roots.js";
import { markConfinedWslEnvironment } from "./environment-watch.js";
import { createWslEnvironmentTransport, prepareWslEnvironmentRuntime, type WslEnvironmentTransportOptions } from "./environment-wsl-core.js";
import { DEFAULT_ELECTRON_DOWNLOAD_SOURCE } from "./environment-electron-runtime.js";
import {
  WSL_ENVIRONMENT_SHARED_SCHEMA,
  buildWslEnvironmentTransportOptions,
  defaultDaemonRuntime,
  type WslEnvironmentSharedConfig,
} from "./environment-wsl-schema.js";
import { INTERNAL_WSL_DISTROS, listDistros, parseDistroList, raceProbeAbort, runCapture } from "./wsl.js";

export { defaultDaemonRuntime };

/** Internal Docker Desktop helper distros excluded by default. */
export const DEFAULT_EXCLUDED_DISTROS = INTERNAL_WSL_DISTROS;

/** Live open daemon record tracked per distro for safe idle recycle (#189). */
export interface ActiveOuterDaemonRecord {
  readonly channel: ExecHostChannel;
  readonly confined: boolean;
  readonly sandboxMode: string;
  readonly boundRoots: readonly string[];
}

/**
 * Create the idle-recycle callback invoked by `installExecHostSandboxGrants`
 * when a Layer B call targets a registered workspace outside the live daemon's
 * outer `bwrap` mounts (#189). Never interrupts busy daemons (`inFlightRuns > 0`)
 * and never binds unregistered paths.
 *
 * @param options - active-channel map, placeholder store, and optional logger.
 */
export function createOuterWorkspaceRecycler(options: {
  readonly activeChannels: ReadonlyMap<string, ActiveOuterDaemonRecord>;
  readonly remoteWorkspaceStore: string;
  readonly logger?: { warn?: (message: string) => void };
  readonly listWorkspaces?: (store: string, distro: string) => Promise<readonly string[]>;
  readonly recycleTimeoutMs?: number;
}) {
  const listWorkspaces = options.listWorkspaces ?? listRegisteredWslWorkspaces;
  const recycleTimeoutMs = options.recycleTimeoutMs ?? 5_000;
  return async ({ distro, workspaceRoot, inFlightRuns }: {
    readonly handle: string;
    readonly distro: string;
    readonly workspaceRoot: string;
    readonly inFlightRuns: number;
    readonly signal?: AbortSignal | undefined;
  }): Promise<void> => {
    const live = options.activeChannels.get(distro.toLowerCase());
    if (live === undefined || !live.confined || live.sandboxMode !== "workspace-write") return;
    if (live.boundRoots.some((root) => linuxPathContains(workspaceRoot, root))) return;
    const registered = await listWorkspaces(options.remoteWorkspaceStore, distro);
    if (!registered.some((root) => linuxPathContains(workspaceRoot, root))) return;
    if (inFlightRuns > 0) {
      options.logger?.warn?.(
        `environment-wsl-config: daemon for "${distro}" is busy (${inFlightRuns} active run(s)) and cannot recycle yet to bind workspace "${workspaceRoot}"; retry once idle or restart DSH`,
      );
      return;
    }
    live.channel.close();
    let timer: ReturnType<typeof setTimeout> | undefined;
    await Promise.race([
      live.channel.ended.then(() => undefined, () => undefined),
      new Promise<void>((resolve) => {
        timer = setTimeout(resolve, recycleTimeoutMs);
        timer.unref?.();
      }),
    ]);
    if (timer !== undefined) clearTimeout(timer);
    await new Promise<void>((resolve) => setImmediate(resolve));
  };
}

/** Configuration schema for {@link apply}. */
export interface WslEnvironmentDiscoveryConfig extends WslEnvironmentSharedConfig {
  /** Optional allowlist of distro names; empty includes all discovered distros. */
  include: string[];
  /** Distro names to skip; defaults to `["docker-desktop", "docker-desktop-data"]`. */
  exclude: string[];
  /** Optional background refresh interval in ms; `0` discovers once on mount. */
  pollIntervalMs: number;
}

export const name = "environment-wsl-config";

export const Config = z.object({
  include: z.array(z.string()).default([]),
  exclude: z.array(z.string()).default([...DEFAULT_EXCLUDED_DISTROS]),
  pollIntervalMs: z.number().min(0).default(0),
  ...WSL_ENVIRONMENT_SHARED_SCHEMA,
});

/**
 * Filter and deduplicate discovered distro names using optional `include`
 * allowlist and `exclude` denylist while preserving discovery order.
 *
 * @param distros - raw distro names from `wsl.exe -l -q`.
 * @param options - include/exclude filters.
 * @returns normalized list of distro names to register.
 */
export function filterDiscoveredDistros(
  distros: readonly string[],
  options: { include?: readonly string[]; exclude?: readonly string[] } = {},
): string[] {
  const includeSet = options.include !== undefined && options.include.length > 0 ? new Set(options.include) : undefined;
  const excludeSet = new Set(options.exclude ?? []);
  const seen = new Set<string>();
  const result: string[] = [];
  for (const raw of distros) {
    const distro = raw.trim();
    if (distro.length === 0 || seen.has(distro)) continue;
    seen.add(distro);
    if (includeSet !== undefined && !includeSet.has(distro)) continue;
    if (excludeSet.has(distro)) continue;
    result.push(distro);
  }
  return result;
}

/** Options for {@link createWslConfigDiscovery}. */
export interface WslConfigDiscoveryOptions {
  /** Target registry (`ctx.execHosts`). */
  execHosts: ExecHostRegistry;
  /** Discovery function returning raw distro names; receives the controller's disposal signal. */
  discover: (signal?: AbortSignal) => Promise<readonly string[]>;
  /** Include filter. */
  include?: readonly string[];
  /** Exclude filter. */
  exclude?: readonly string[];
  /** Whether handles created by this discovery are confined. */
  confined?: boolean;
  /** Transport factory per discovered distro. */
  createTransport: (distro: string) => ExecHostTransport;
  /** Optional warning sink for isolated per-distro failures. */
  logger?: { warn?: (message: string) => void };
  /** Optional external abort signal that also cancels in-flight refreshes. */
  signal?: AbortSignal;
}

/** Handle lifecycle controller returned by {@link createWslConfigDiscovery}. */
export interface WslConfigDiscoveryController {
  /** Re-scan distros and reconcile registered handles (serialized with other refreshes). */
  refresh: () => Promise<void>;
  /** Abort in-flight discovery, stop queued reconciliations, and dispose all owned handles. */
  dispose: () => void;
  /** Snapshot of handle strings currently owned by this controller. */
  handles: () => string[];
  /** Signal aborted by {@link dispose}; passed to `discover`. */
  readonly signal?: AbortSignal;
}

/** Runtime preparation interface shared with the remote-workspace flow. */
export interface WslEnvironmentRuntimeService {
  /** Active Electron archive download base URL (shown with mirror hints on failure). */
  electronSource?: string;
  /**
   * Prepare and verify the daemon runtime for a distro. Progress is published
   * through runtimePreparationSnapshots(); concurrent calls for one distro
   * share a single attempt.
   */
  prepare(distro: string, signal?: AbortSignal): Promise<void>;
}

/**
 * Build the runtime-preparation service for one discovery row.
 *
 * @param baseTransport - runtime options shared by every discovered distro.
 * @param prepareRuntime - implementation seam (defaults to the core preparation).
 * @returns a per-distro deduplicating preparer.
 */
export function createWslRuntimePreparationService(
  baseTransport: Omit<WslEnvironmentTransportOptions, "distro">,
  prepareRuntime: (options: WslEnvironmentTransportOptions, signal?: AbortSignal) => Promise<unknown> = prepareWslEnvironmentRuntime,
): WslEnvironmentRuntimeService {
  const preparing = new Map<string, Promise<void>>();
  return {
    electronSource: (baseTransport.electronSource ?? "").trim() || DEFAULT_ELECTRON_DOWNLOAD_SOURCE,
    prepare(distro, signal) {
      const key = distro || "default";
      const existing = preparing.get(key);
      if (existing !== undefined) return raceProbeAbort(existing, signal);
      // The in-flight preparation is shared by every caller for this distro,
      // so it must not carry one caller's signal: its cancellation would stop
      // the preparation for the others. Each caller races its own signal.
      const task = prepareRuntime({ ...baseTransport, distro }, undefined).then(() => undefined);
      preparing.set(key, task);
      const clear = () => { if (preparing.get(key) === task) preparing.delete(key); };
      task.then(clear, clear);
      return raceProbeAbort(task, signal);
    },
  };
}

/**
 * Reconcile discovered WSL distros against `ctx.execHosts`. Leaves existing
 * handles untouched, removes owned handles for vanished distros, and avoids
 * colliding with explicit registrations owned by other providers.
 *
 * @param options - registry, discovery hook, filters, and transport builder.
 * @returns lifecycle controller (`refresh`, `dispose`, `handles`).
 */
export function createWslConfigDiscovery(options: WslConfigDiscoveryOptions): WslConfigDiscoveryController {
  const owned = new Map<string, () => void>();
  const abortController = new AbortController();
  const signal = abortController.signal;
  let disposed = false;
  let tail: Promise<void> = Promise.resolve();

  const warn = (message: string): void => {
    try {
      options.logger?.warn?.(message);
    } catch {
      // A failing logger must not break discovery or teardown.
    }
  };

  const stopRequested = (): boolean => disposed || signal.aborted;

  const forwardExternalAbort = (): void => {
    abortController.abort();
  };
  if (options.signal !== undefined) {
    if (options.signal.aborted) abortController.abort();
    else options.signal.addEventListener("abort", forwardExternalAbort, { once: true });
  }

  const runCleanup = (cleanup: () => void): void => {
    try {
      cleanup();
    } catch (error) {
      if (!stopRequested()) {
        const detail = error instanceof Error ? error.message : String(error);
        warn(`environment-wsl-config: failed to clean up a discovered handle: ${detail}`);
      }
    }
  };

  const dispose = () => {
    if (disposed) return;
    disposed = true;
    abortController.abort();
    if (options.signal !== undefined) {
      options.signal.removeEventListener("abort", forwardExternalAbort);
    }
    for (const cleanup of [...owned.values()]) runCleanup(cleanup);
    owned.clear();
  };

  const runRefresh = async (): Promise<void> => {
    if (stopRequested()) return;
    let raw: readonly string[];
    try {
      raw = await options.discover(signal);
    } catch (error) {
      // Disposal aborts discovery on unload; that is not a discovery failure.
      if (stopRequested()) return;
      throw error;
    }
    if (stopRequested()) return;
    const targetDistros = filterDiscoveredDistros(raw, {
      include: options.include,
      exclude: options.exclude,
    });
    const wantedHandles = new Map<string, string>();
    for (const distro of targetDistros) {
      wantedHandles.set(`wsl-${distro}`, distro);
    }

    for (const [handleName, cleanup] of [...owned]) {
      if (stopRequested()) return;
      if (!wantedHandles.has(handleName)) {
        owned.delete(handleName);
        runCleanup(cleanup);
      }
    }

    const alreadyListed = new Set(options.execHosts.list().map((entry) => String(entry.handle)));
    for (const [handleName, distro] of wantedHandles) {
      if (stopRequested()) return;
      if (owned.has(handleName) || alreadyListed.has(handleName)) continue;
      try {
        const transport = options.createTransport(distro);
        const unregister = options.execHosts.register(
          { handle: options.execHosts.handle(handleName), displayName: distro },
          transport,
        );
        if (stopRequested()) {
          runCleanup(unregister);
          continue;
        }
        const unmark = options.confined === true ? markConfinedWslEnvironment(options.execHosts, handleName) : () => {};
        owned.set(handleName, () => {
          try {
            unmark();
          } finally {
            unregister();
          }
        });
      } catch (error) {
        // Isolate one broken distro so the rest still register; never displace
        // an explicit handle collision or fail sibling distros.
        if (stopRequested()) return;
        const detail = error instanceof Error ? error.message : String(error);
        warn(`environment-wsl-config: failed to register distro "${distro}" (${handleName}): ${detail}`);
      }
    }
  };

  const refresh = (): Promise<void> => {
    if (stopRequested()) return Promise.resolve();
    const next = tail.then(() => runRefresh());
    // Keep the serialization queue alive after a top-level failure while
    // still rejecting this caller's promise for real top-level errors.
    tail = next.then(() => undefined, () => undefined);
    return next;
  };

  return {
    refresh,
    dispose,
    handles: () => [...owned.keys()],
    signal,
  };
}

/**
 * Start automatic WSL distro discovery when `ctx.execHosts` exists and clean
 * up all discovered registrations on Cordis scope disposal.
 *
 * `execHosts` is optional at the row level: without the official Execution
 * Host bundle it stays absent, and this row must still activate so the stable
 * WSL-ENV bundle is not held pending. The inner `ctx.inject` starts discovery
 * when that service appears and disposes it when the service leaves.
 *
 * @param ctx - Cordis plugin context (optional `execHosts` and `logger`).
 * @param config - validated discovery & confinement config.
 */
export function apply(ctx: Context, config: WslEnvironmentDiscoveryConfig): void {
  validateDenyReadsConfig(config.denyReads);
  validateAllowDevicesConfig(config.allowDevices);
  validateWritableRootsConfig(config.writableRoots);
  validateWritableRootsByDistroConfig(config.writableRootsByDistro);
  ctx.inject(["execHosts"], (scope) => {
    const execHosts = scope.get("execHosts") as ExecHostRegistry | undefined;
    if (execHosts === undefined) return;
    scope.effect(() => registerConfiguredWritableRoots({ writableRoots: config.writableRoots, writableRootsByDistro: config.writableRootsByDistro, wslPath: config.wslPath }));
    const resolveDistro = (handle: string): string | undefined => {
      const inferred = distroFromWslHandle(handle);
      if (inferred.length > 0) return inferred;
      try {
        const display = execHosts.list().find((entry) => String(entry.handle) === handle)?.displayName;
        return typeof display === "string" && display.trim().length > 0 && !/\s/u.test(display.trim())
          ? display.trim()
          : undefined;
      } catch {
        return undefined;
      }
    };
    const activeChannels = new Map<string, ActiveOuterDaemonRecord>();
    const resolvedStore = resolveRemoteWorkspaceStore(config.remoteWorkspaceStore);
    const disposeSandboxGrants = installExecHostSandboxGrants(execHosts, {
      resolveDistro,
      logger: ctx.logger,
      ensureOuterWorkspaceRoot: createOuterWorkspaceRecycler({
        activeChannels,
        remoteWorkspaceStore: resolvedStore,
        logger: scope.logger,
      }),
      resolveWorktreeRoot: async (distro, workspaceRoot, signal) => {
        const fs = scope.get("fs") as FileSystem | undefined;
        if (fs === undefined || typeof fs.resolve !== "function" || typeof fs.lstat !== "function") return undefined;
        const effectiveSignal = signal ?? new AbortController().signal;
        const uncRoot = posixToUnc(distro, workspaceRoot);
        const common = await findLinkedWorktreeCommonDir(fs, uncRoot, effectiveSignal, async (administration) => {
          for (const linuxRoot of await configuredWritableRootsForDistro(distro, effectiveSignal)) {
            const granted = posixToUnc(distro, linuxRoot);
            try {
              const target = await fs.resolve(granted, { cwd: granted, signal: effectiveSignal });
              const info = await fs.stat(target, effectiveSignal);
              if (info?.type === "directory" && isWorldPathUnder(administration, fs.processPath(target))) return true;
            } catch {
              // Ignore an unreadable grant entry while checking for forgery.
            }
          }
          return false;
        });
        return common === undefined ? undefined : uncToPosix(common)?.linuxPath;
      },
    });
    if (disposeSandboxGrants !== undefined) scope.effect(() => disposeSandboxGrants, "environment-wsl-config: sandbox grants");
    const confined = config.sandbox && config.sandboxMode !== "danger-full-access";
    const baseTransport: Omit<WslEnvironmentTransportOptions, "distro"> = {
      ...buildWslEnvironmentTransportOptions(config),
      onDiagnostic: (message: string) => scope.logger?.warn?.(message),
      onChannelOpen: ({ channel, distro, confined: channelConfined, sandboxMode, boundRoots }) => {
        const key = distro.toLowerCase();
        const record = { channel, confined: channelConfined, sandboxMode, boundRoots };
        activeChannels.set(key, record);
        void channel.ended.finally(() => {
          if (activeChannels.get(key) === record) activeChannels.delete(key);
        });
      },
    };
    scope.provide("wslEnvironmentRuntime", createWslRuntimePreparationService(baseTransport));
    // Read-only policy snapshot other rows (the isolated WSL LSP subprocess
    // adapter) consult so they fail closed or mirror drive/network masking
    // instead of silently ignoring the operator's confinement posture.
    scope.provide("wslEnvironmentPolicy", {
      sandbox: config.sandbox,
      wslPath: config.wslPath,
      sandboxMode: config.sandboxMode,
      confined,
      interopVisibility: config.interopVisibility,
      networkIsolation: config.networkIsolation,
      socketIsolation: config.socketIsolation,
      denyReads: [...config.denyReads],
      allowDevices: [...config.allowDevices],
      writableRoots: [...config.writableRoots],
      writableRootsByDistro: Object.fromEntries(
        Object.entries(config.writableRootsByDistro ?? {}).map(([k, v]) => [k, [...v]]),
      ),
      readonlySubpaths: [...config.readonlySubpaths],
      nodePath: config.nodePath,
      bootstrapNode: config.bootstrapNode,
      nodeSource: config.nodeSource,
      remoteWorkspaceStore: resolvedStore,
      boundRootsForDistro: (distro: string) => activeChannels.get(distro.toLowerCase())?.boundRoots,
    });
    const controller = createWslConfigDiscovery({
      execHosts,
      discover: async (signal?: AbortSignal) => config.wslPath.endsWith(".mjs")
        ? parseDistroList(await runCapture([process.execPath, config.wslPath, "-l", "-q"], signal))
        : listDistros({ wslPath: config.wslPath, signal }),
      include: config.include,
      exclude: config.exclude,
      confined,
      createTransport: (distro) => createWslEnvironmentTransport({ ...baseTransport, distro }),
      logger: {
        warn: (message: string) => {
          scope.logger?.warn?.(message);
        },
      },
    });

    const safeRefresh = () => controller.refresh().catch((error: unknown) => {
      const detail = error instanceof Error ? error.message : String(error);
      scope.logger?.warn?.(`environment-wsl-config: distro discovery failed: ${detail}`);
    });

    scope.effect(() => {
      void safeRefresh();
      const timer = config.pollIntervalMs > 0
        ? setInterval(() => {
            void safeRefresh();
          }, config.pollIntervalMs)
        : undefined;
      timer?.unref?.();
      return () => {
        if (timer !== undefined) clearInterval(timer);
        controller.dispose();
      };
    }, "environment-wsl-config");
  });
}
