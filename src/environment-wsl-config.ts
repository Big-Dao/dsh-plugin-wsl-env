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
import type Schema from "@deepseek-ai/schemastery";
import type { Context } from "@deepseek-ai/cordis";
import type { ExecHostRegistry, ExecHostTransport } from "@deepseek-ai/dsh-exec-host";
import { validateDenyReadsConfig } from "./deny-reads.js";
import { registerConfiguredWritableRoots } from "./configured-writable-roots.js";
import { validateWritableRootsByDistroConfig, validateWritableRootsConfig } from "./writable-roots.js";
import { markConfinedWslEnvironment } from "./environment-watch.js";
import { createWslEnvironmentTransport, prepareWslEnvironmentRuntime, type WslEnvironmentTransportOptions } from "./environment-wsl-core.js";
import { SOCKET_ISOLATION_VALUES, type SocketIsolation } from "./socket-isolation.js";
import { INTERNAL_WSL_DISTROS, listDistros, parseDistroList, runCapture } from "./wsl.js";

/** Internal Docker Desktop helper distros excluded by default. */
export const DEFAULT_EXCLUDED_DISTROS = INTERNAL_WSL_DISTROS;

/** Configuration schema for {@link apply}. */
export interface WslEnvironmentDiscoveryConfig {
  /** Path to `wsl.exe` (or `.mjs` fake). */
  wslPath: string;
  /** Optional allowlist of distro names; empty includes all discovered distros. */
  include: string[];
  /** Distro names to skip; defaults to `["docker-desktop", "docker-desktop-data"]`. */
  exclude: string[];
  /** Optional background refresh interval in ms; `0` discovers once on mount. */
  pollIntervalMs: number;
  /** Wrap discovered daemon spawns inside `bwrap`; fail closed when true. */
  sandbox: boolean;
  /** Sandbox mode for `bwrap`. */
  sandboxMode: "workspace-write" | "read-only" | "danger-full-access";
  /** Transient systemd user scope stance (`"auto"`, `true`, or `false`). */
  sessionSandbox: boolean | "auto";
  /** Shadow `/mnt` inside `bwrap`. */
  maskWindowsDrive: boolean;
  /** WSL interop visibility stance; overrides `maskWindowsDrive` when set. */
  interopVisibility?: "visible" | "masked" | "disabled";
  /** Socket masking stance inside `bwrap`. */
  socketIsolation: SocketIsolation;
  /** Distro paths hidden inside confined sessions. */
  denyReads: string[];
  /** Network namespace stance (`"inherit"` or `"none"`). */
  networkIsolation: "inherit" | "none";
  /** Extra physical Linux directories granted read-write under `workspace-write`. */
  writableRoots: string[];
  /** Per-distro overrides of {@link writableRoots}; see the schema comment. */
  writableRootsByDistro?: Record<string, string[]>;
  /** Physical Linux subpaths re-bound read-only under `workspace-write`. */
  readonlySubpaths: string[];
  /** Daemon runtime: official Node or Electron's matching Node mode. */
  daemonRuntime: "node" | "electron";
  /** Preinstalled Electron binary path inside distro; empty downloads pinned release. */
  electronPath: string;
  /** Electron release to use; empty follows the Host Electron version. */
  electronVersion: string;
  /** Explicit archive SHA-256 for a non-pinned release. */
  electronSha256: string;
  /** Release download base; default GitHub Electron releases. */
  electronSource: string;
  /** Node binary name/path inside distros. */
  nodePath: string;
  /** Install the pinned managed Node when a distro Node is missing/unsupported. */
  bootstrapNode: boolean;
  /** HTTPS distribution base for the managed Node. */
  nodeSource: string;
  /** Optional host path override for `daemon.js`. */
  daemonPath: string;
  /** Optional in-distro ripgrep binary path or command name; empty auto-probes `rg`. */
  ripgrepPath: string;
  /** Additional termination grace (ms) added to caller `killGraceMs` before SIGKILL. */
  killGraceMs: number;
}

export const name = "environment-wsl-config";

export const Config = z.object({
  wslPath: z.string().default("wsl.exe"),
  include: z.array(z.string()).default([]),
  exclude: z.array(z.string()).default([...DEFAULT_EXCLUDED_DISTROS]),
  pollIntervalMs: z.number().min(0).default(0),
  sandbox: z.boolean().default(true),
  sandboxMode: z.union(["workspace-write", "read-only", "danger-full-access"]).default("workspace-write"),
  sessionSandbox: z.union([z.boolean(), z.const("auto")]).default("auto"),
  maskWindowsDrive: z.boolean().default(false),
  interopVisibility: z.union(["visible", "masked", "disabled"]),
  socketIsolation: z.union([...SOCKET_ISOLATION_VALUES]).default("off"),
  denyReads: z.array(z.string()).default([]),
  networkIsolation: z.union(["inherit", "none"]).default("inherit"),
  writableRoots: z.array(z.string()).default([]),
  /**
   * Per-distro overrides of `writableRoots`: a distro named here binds exactly
   * that list instead, and an empty list binds nothing extra there. These rows
   * bind physical Linux paths, so entries are used verbatim.
   */
  writableRootsByDistro: z.dict(z.array(z.string())).default({}) as unknown as Schema<Record<string, string[]>>,
  readonlySubpaths: z.array(z.string()).default([]),
  daemonRuntime: z.union(["node", "electron"]).default("node"),
  electronPath: z.string().default(""),
  electronVersion: z.string().default(""),
  electronSha256: z.string().default(""),
  electronSource: z.string().default("https://github.com/electron/electron/releases/download"),
  nodePath: z.string().default("node"),
  bootstrapNode: z.boolean().default(true),
  nodeSource: z.string().default("https://nodejs.org/dist"),
  daemonPath: z.string().default(""),
  ripgrepPath: z.string().default(""),
  killGraceMs: z.natural().min(1).default(2000),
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
  /** Discovery function returning raw distro names. */
  discover: () => Promise<readonly string[]>;
  /** Include filter. */
  include?: readonly string[];
  /** Exclude filter. */
  exclude?: readonly string[];
  /** Whether handles created by this discovery are confined. */
  confined?: boolean;
  /** Transport factory per discovered distro. */
  createTransport: (distro: string) => ExecHostTransport;
}

/** Handle lifecycle controller returned by {@link createWslConfigDiscovery}. */
export interface WslConfigDiscoveryController {
  /** Re-scan distros and reconcile registered handles. */
  refresh: () => Promise<void>;
  /** Dispose all handles owned by this controller. */
  dispose: () => void;
  /** Snapshot of handle strings currently owned by this controller. */
  handles: () => string[];
}

/** Runtime preparation interface shared with the Remote WSL wizard route. */
export interface WslEnvironmentRuntimeService {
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
    prepare(distro, signal) {
      const key = distro || "default";
      const existing = preparing.get(key);
      if (existing !== undefined) return existing;
      const task = prepareRuntime({ ...baseTransport, distro }, signal).then(() => undefined);
      preparing.set(key, task);
      const clear = () => { if (preparing.get(key) === task) preparing.delete(key); };
      task.then(clear, clear);
      return task;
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
  let disposed = false;

  const dispose = () => {
    disposed = true;
    for (const cleanup of owned.values()) cleanup();
    owned.clear();
  };

  const refresh = async () => {
    if (disposed) return;
    const raw = await options.discover();
    if (disposed) return;
    const targetDistros = filterDiscoveredDistros(raw, {
      include: options.include,
      exclude: options.exclude,
    });
    const wantedHandles = new Map<string, string>();
    for (const distro of targetDistros) {
      wantedHandles.set(`wsl-${distro}`, distro);
    }

    for (const [handleName, cleanup] of [...owned]) {
      if (!wantedHandles.has(handleName)) {
        owned.delete(handleName);
        cleanup();
      }
    }

    const alreadyListed = new Set(options.execHosts.list().map((entry) => String(entry.handle)));
    for (const [handleName, distro] of wantedHandles) {
      if (owned.has(handleName) || alreadyListed.has(handleName)) continue;
      const transport = options.createTransport(distro);
      const unregister = options.execHosts.register(
        { handle: options.execHosts.handle(handleName), displayName: distro },
        transport,
      );
      const unmark = options.confined === true ? markConfinedWslEnvironment(options.execHosts, handleName) : () => {};
      owned.set(handleName, () => {
        unmark();
        unregister();
      });
    }
  };

  return {
    refresh,
    dispose,
    handles: () => [...owned.keys()],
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
  validateWritableRootsConfig(config.writableRoots);
  validateWritableRootsByDistroConfig(config.writableRootsByDistro);
  ctx.inject(["execHosts"], (scope) => {
    const execHosts = scope.get("execHosts") as ExecHostRegistry | undefined;
    if (execHosts === undefined) return;
    scope.effect(() => registerConfiguredWritableRoots({ writableRoots: config.writableRoots, writableRootsByDistro: config.writableRootsByDistro, wslPath: config.wslPath }));
    const confined = config.sandbox && config.sandboxMode !== "danger-full-access";
    const baseTransport: Omit<WslEnvironmentTransportOptions, "distro"> = {
      wslPath: config.wslPath,
      sandbox: config.sandbox,
      sandboxMode: config.sandboxMode,
      sessionSandbox: config.sessionSandbox,
      maskWindowsDrive: config.maskWindowsDrive,
      interopVisibility: config.interopVisibility,
      socketIsolation: config.socketIsolation,
      denyReads: config.denyReads,
      networkIsolation: config.networkIsolation,
      writableRoots: config.writableRoots,
      writableRootsByDistro: config.writableRootsByDistro,
      readonlySubpaths: config.readonlySubpaths,
      daemonRuntime: config.daemonRuntime,
      electronPath: config.electronPath.trim() || undefined,
      electronVersion: config.electronVersion.trim() || undefined,
      electronSha256: config.electronSha256.trim() || undefined,
      electronSource: config.electronSource,
      nodePath: config.nodePath,
      bootstrapNode: config.bootstrapNode,
      nodeSource: config.nodeSource,
      daemonPath: config.daemonPath.trim() || undefined,
      ripgrepPath: config.ripgrepPath.trim() || undefined,
      killGraceMs: config.killGraceMs,
    };
    scope.provide("wslEnvironmentRuntime", createWslRuntimePreparationService(baseTransport));
    const controller = createWslConfigDiscovery({
      execHosts,
      discover: async () => config.wslPath.endsWith(".mjs")
        ? parseDistroList(await runCapture([process.execPath, config.wslPath, "-l", "-q"]))
        : listDistros({ wslPath: config.wslPath }),
      include: config.include,
      exclude: config.exclude,
      confined,
      createTransport: (distro) => createWslEnvironmentTransport({ ...baseTransport, distro }),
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
