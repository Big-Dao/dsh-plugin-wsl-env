/**
 * Two-world WSL PTC runtime wrapper (`ptc-runtime-wsl`): wraps upstream
 * `ctx.ptcRuntime` in place so Windows workspaces and non-WSL execution hosts
 * stay untouched while WSL workspaces (Layer B placeholders and Layer A UNC)
 * execute `run_code` natively inside the target distro using the upstream
 * `NodePtcRuntime` constructor and its self-contained `lib/process.js` worker
 * staged content-addressed under `$HOME/.cache/dsh-wsl/ptc/`.
 *
 * Control traffic (fd 7) crosses `wsl.exe` through the binary framing launcher
 * (`WSL_PTC_LAUNCHER_SOURCE`). The active marker (`markWslPtcRuntimeActive`)
 * is raised ONLY when `enabled` is true and the worker bundle resolves, keeping
 * `run-code-guard` fail-closed otherwise.
 *
 * This is a TypeScript source built to `lib/ptc-runtime-wsl.js`; edit THIS
 * file and run `pnpm run build` — the artifact under `lib/` is generated, and
 * `pnpm test` fails when it drifts.
 *
 * @module dsh-plugin-wsl-env/ptc-runtime-wsl
 */

import { AsyncLocalStorage } from "node:async_hooks";
import z from "@deepseek-ai/schemastery";
import type { Context } from "@deepseek-ai/cordis";
import type { SandboxExecutionPolicy, SandboxMode } from "@deepseek-ai/dsh-sandbox";
import { SandboxUnavailableError } from "@deepseek-ai/dsh-sandbox";
import { resolveAllowedDevices, validateAllowDevicesConfig } from "./allowed-devices.js";
import { bwrapArgvPrefix, type AllowedDeviceName } from "./bwrap.js";
import { environmentSnapshot } from "./environment-watch.js";
import { ensureDistroNode } from "./environment-node-bootstrap.js";
import { installFacadeMethodStacked, unwrapCordisTarget, type StackMethod } from "./facade-method-stack.js";
import { isPosixAbsolute, isWslUnc, linuxPathContains, normalizeLinuxPath, posixToUnc, uncToPosix } from "./paths.js";
import { effectiveDenyMasks, effectiveMaskWindowsDrive, effectiveWritableRoots, resolveExecHostDistro } from "./provider-common.js";
import { markWslPtcRuntimeActive, spawnWslPtcBridgeProcess, type WslPtcSubprocessHandle } from "./ptc-wsl-bridge.js";
import { injectBwrapControlEnv } from "./ptc-wsl-launcher.js";
import { resolveDefaultPtcProcessPath, stagePtcLauncher, stagePtcProcess } from "./ptc-wsl-stage.js";
import { distroFromWslHandle } from "./remote-terminal.js";
import { mapRemoteWorkspaceLocalPathSync, RemoteWorkspaceMarkerError, resolveRemoteWorkspaceStore } from "./remote-workspace-files.js";
import { WslSandbox } from "./sandbox.js";
import { masksInterop, SOCKET_ISOLATION_VALUES, SocketIsolationError, socketMasksFor as resolveSocketMasks, type SocketIsolation } from "./socket-isolation.js";
import { writableRootsForDistro } from "./writable-roots.js";
import { DEFAULT_WSL_PATH, linuxHomePath, runCapture } from "./wsl.js";

/** Cordis loader row name. */
export const name = "ptc-runtime-wsl";

/** Dedicated HMR-safe facade stack slot for `ctx.ptcRuntime`. */
const PTC_WRAP_STACK_SYMBOL = Symbol.for("dsh-plugin-wsl-env/ptcRuntimeWrapStacks");

const PTC_CACHE_RE = /^(.*)\/\.cache\/dsh-wsl\/(ptc|environment)(?:\/|$)/u;

/** Row configuration schema. */
export const Config = z.object({
  enabled: z.boolean().default(true),
  wslPath: z.string().default(DEFAULT_WSL_PATH),
  nodePath: z.string().default("node"),
  bootstrapNode: z.boolean().default(true),
  nodeSource: z.string().default("https://nodejs.org/dist"),
  ptcBootstrapPath: z.string().default(""),
  remoteWorkspaceStore: z.string().default(""),
});

/** Validated row configuration. */
export interface PtcRuntimeWslConfig {
  enabled: boolean;
  wslPath: string;
  nodePath: string;
  bootstrapNode: boolean;
  nodeSource: string;
  ptcBootstrapPath: string;
  remoteWorkspaceStore: string;
}

/** Resolved WSL execution target for one PTC call. */
export interface WslPtcTarget {
  readonly kind: "layer-a" | "layer-b";
  readonly distro: string;
  readonly linuxCwd: string;
  readonly linuxWorkspaceRoot: string;
}

/** Testable dependency seams for {@link apply}. */
export interface PtcRuntimeWslSeams {
  readonly resolveProcessPath?: (bootstrapPath?: string) => string;
  readonly ensureNode?: (options: { distro: string; wslPath: string; nodePath: string; bootstrap: boolean; nodeSource: string; signal?: AbortSignal }) => Promise<string>;
  readonly stageProcess?: (options: { distro: string; wslPath: string; bootstrapPath?: string; signal?: AbortSignal }) => Promise<string>;
  readonly stageLauncher?: (options: { distro: string; wslPath: string; signal?: AbortSignal }) => Promise<string>;
  readonly createDistroRuntime?: (options: {
    ctx: Context;
    distro: string;
    kind: "layer-a" | "layer-b";
    linuxNodePath: string;
    stagedProcessPath: string;
    stagedLauncherPath: string;
    inheritedConfig: Record<string, unknown>;
    wslPath: string;
    envPolicy: EffectiveEnvPolicy;
    activeCall: AsyncLocalStorage<ActivePtcCall>;
  }) => Promise<{ runtime: PtcRuntimeLike; dispose: () => Promise<void> }>;
  readonly spawnBridge?: typeof spawnWslPtcBridgeProcess;
  readonly probeRun?: (argv: readonly string[], signal?: AbortSignal) => Promise<string>;
  readonly resolveHome?: (distro: string, wslPath: string, signal?: AbortSignal) => Promise<string>;
}

/** Minimal structural surface of upstream `PtcRuntime`. */
export interface PtcRuntimeLike {
  resolve: (request: Record<string, unknown>) => Record<string, unknown>;
  run: (spec: Record<string, unknown>) => Promise<unknown>;
  release: (owner: object) => Promise<void>;
  registerEnvironmentInitializer: (program: string) => () => Promise<void>;
}

/** Effective policy snapshot merged from `wslEnvironmentPolicy` and row defaults. */
export interface EffectiveEnvPolicy {
  readonly wslPath: string;
  readonly nodePath: string;
  readonly bootstrapNode: boolean;
  readonly nodeSource: string;
  readonly remoteWorkspaceStore: string;
  readonly sandbox: boolean;
  readonly sandboxMode: SandboxMode;
  readonly interopVisibility?: "visible" | "masked" | "disabled";
  readonly networkIsolation: "inherit" | "none";
  readonly socketIsolation: SocketIsolation;
  readonly denyReads: readonly string[];
  readonly allowDevices: readonly AllowedDeviceName[];
  readonly writableRoots: readonly string[];
  readonly writableRootsByDistro: Readonly<Record<string, readonly string[]>>;
  readonly readonlySubpaths: readonly string[];
}

/** Per-invocation call context visible to the distro `subprocess` adapter. */
export interface ActivePtcCall {
  readonly target: WslPtcTarget;
  readonly sandboxPolicy?: SandboxExecutionPolicy;
}

interface RawEnvPolicySnapshot {
  wslPath?: unknown;
  nodePath?: unknown;
  bootstrapNode?: unknown;
  nodeSource?: unknown;
  remoteWorkspaceStore?: unknown;
  sandbox?: unknown;
  sandboxMode?: unknown;
  interopVisibility?: unknown;
  networkIsolation?: unknown;
  socketIsolation?: unknown;
  denyReads?: unknown;
  allowDevices?: unknown;
  writableRoots?: unknown;
  writableRootsByDistro?: unknown;
  readonlySubpaths?: unknown;
}

function readStringArray(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((item): item is string => typeof item === "string") : [];
}

function readWritableRootsByDistro(value: unknown): Record<string, string[]> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return {};
  const result: Record<string, string[]> = {};
  for (const [key, list] of Object.entries(value as Record<string, unknown>)) {
    if (Array.isArray(list)) result[key] = list.filter((item): item is string => typeof item === "string");
  }
  return result;
}

function readEffectiveEnvPolicy(ctx: Context, config: PtcRuntimeWslConfig): EffectiveEnvPolicy {
  const lookup = (ctx as { get?: (key: string) => unknown }).get;
  let raw: RawEnvPolicySnapshot | undefined;
  if (typeof lookup === "function") {
    try {
      const candidate = lookup.call(ctx, "wslEnvironmentPolicy");
      if (typeof candidate === "object" && candidate !== null) {
        raw = candidate as RawEnvPolicySnapshot;
      }
    } catch {
      raw = undefined;
    }
  }
  const interop = raw?.interopVisibility === "visible" || raw?.interopVisibility === "masked" || raw?.interopVisibility === "disabled"
    ? raw.interopVisibility
    : undefined;
  const socketRaw = typeof raw?.socketIsolation === "string" ? raw.socketIsolation : "off";
  const socketIsolation: SocketIsolation = (SOCKET_ISOLATION_VALUES as readonly string[]).includes(socketRaw)
    ? (socketRaw as SocketIsolation)
    : "off";
  const sandboxMode: SandboxMode = raw?.sandboxMode === "read-only" || raw?.sandboxMode === "danger-full-access" || raw?.sandboxMode === "workspace-write"
    ? raw.sandboxMode
    : "workspace-write";
  const allowDevices = validateAllowDevicesConfig(readStringArray(raw?.allowDevices));
  return {
    wslPath: typeof raw?.wslPath === "string" && raw.wslPath.trim().length > 0 ? raw.wslPath.trim() : (config.wslPath || DEFAULT_WSL_PATH),
    nodePath: typeof raw?.nodePath === "string" && raw.nodePath.trim().length > 0 ? raw.nodePath.trim() : (config.nodePath || "node"),
    bootstrapNode: typeof raw?.bootstrapNode === "boolean" ? raw.bootstrapNode : config.bootstrapNode,
    nodeSource: typeof raw?.nodeSource === "string" && raw.nodeSource.trim().length > 0 ? raw.nodeSource.trim() : (config.nodeSource || "https://nodejs.org/dist"),
    remoteWorkspaceStore: typeof raw?.remoteWorkspaceStore === "string" && raw.remoteWorkspaceStore.trim().length > 0
      ? raw.remoteWorkspaceStore.trim()
      : config.remoteWorkspaceStore,
    sandbox: raw?.sandbox !== false,
    sandboxMode,
    ...(interop === undefined ? {} : { interopVisibility: interop }),
    networkIsolation: raw?.networkIsolation === "none" ? "none" : "inherit",
    socketIsolation,
    denyReads: readStringArray(raw?.denyReads),
    allowDevices,
    writableRoots: readStringArray(raw?.writableRoots),
    writableRootsByDistro: readWritableRootsByDistro(raw?.writableRootsByDistro),
    readonlySubpaths: readStringArray(raw?.readonlySubpaths),
  };
}

function isWslHostId(ctx: Context, hostId: string): boolean {
  if (/^wsl-/iu.test(hostId)) return true;
  return environmentSnapshot(ctx).confinedHandles?.includes(hostId) === true;
}

function resolveDistroName(ctx: Context, hostId: string): string {
  const resolved = resolveExecHostDistro(ctx, hostId);
  if (resolved.length > 0) return resolved;
  return distroFromWslHandle(hostId);
}

function serviceOf(ctx: Context, key: string): unknown {
  const lookup = (ctx as { get?: (name: string) => unknown }).get;
  if (typeof lookup !== "function") return undefined;
  try {
    return lookup.call(ctx, key);
  } catch {
    return undefined;
  }
}

/**
 * Translate a request's `additionalWritableRoots` into Linux POSIX paths for
 * one target distro. Foreign-distro UNC/placeholder paths and Windows drive
 * paths are dropped rather than widened.
 */
export function translatePtcAdditionalWritableRoots(
  roots: readonly string[] | undefined,
  distro: string,
  store: string,
  resolveHostDistro: (hostId: string) => string,
): string[] | undefined {
  if (roots === undefined) return undefined;
  const target = distro.toLowerCase();
  const translated: string[] = [];
  for (const root of roots) {
    if (typeof root !== "string" || root.length === 0) continue;
    if (isPosixAbsolute(root)) {
      translated.push(normalizeLinuxPath(root));
      continue;
    }
    if (isWslUnc(root)) {
      const parsed = uncToPosix(root);
      if (parsed !== undefined && parsed.distro.toLowerCase() === target) {
        translated.push(normalizeLinuxPath(parsed.linuxPath));
      }
      continue;
    }
    try {
      const mapped = mapRemoteWorkspaceLocalPathSync(store, root);
      if (mapped === undefined) continue;
      const hostDistro = resolveHostDistro(mapped.host);
      if (hostDistro.length > 0 && hostDistro.toLowerCase() === target) {
        translated.push(normalizeLinuxPath(mapped.remotePath));
      }
    } catch {
      // Unreadable markers are never widened into grants.
    }
  }
  return translated;
}

/**
 * Determine whether a PTC request targets a WSL workspace (Layer B placeholder
 * or Layer A UNC). Returns `undefined` for Windows local workspaces, non-WSL
 * remote hosts (`ssh-*`), and unreadable markers (which remain fail-closed in
 * `run-code-guard`).
 */
export function resolveWslPtcTarget(
  ctx: Context,
  config: PtcRuntimeWslConfig,
  request: { cwd?: unknown; sandboxPolicy?: unknown },
): WslPtcTarget | undefined {
  const policy = typeof request.sandboxPolicy === "object" && request.sandboxPolicy !== null
    ? (request.sandboxPolicy as SandboxExecutionPolicy & { sessionId?: unknown })
    : undefined;
  const rawCwd = typeof request.cwd === "string" && request.cwd.length > 0 ? request.cwd : undefined;
  const rawRoot = typeof policy?.workspaceRoot === "string" && policy.workspaceRoot.length > 0 ? policy.workspaceRoot : rawCwd;
  const store = resolveRemoteWorkspaceStore(readEffectiveEnvPolicy(ctx, config).remoteWorkspaceStore);

  // 1. Live Session execution-host binding (follows worktree host.cwd moves).
  const sessionId = typeof policy?.sessionId === "string" ? policy.sessionId : undefined;
  if (sessionId !== undefined) {
    const sessions = serviceOf(ctx, "sessions") as { get?: (id: string) => unknown } | undefined;
    const session = sessions?.get?.(sessionId);
    const wd = serviceOf(ctx, "workingDirectory") as { host?: (s: unknown) => { id?: unknown; cwd?: unknown } | undefined } | undefined;
    if (session !== undefined && typeof wd?.host === "function") {
      try {
        const host = wd.host(session);
        const hostId = typeof host?.id === "string" ? host.id : "";
        if (hostId.length > 0) {
          if (!isWslHostId(ctx, hostId)) return undefined;
          const distro = resolveDistroName(ctx, hostId);
          if (distro.length === 0) return undefined;
          const hostCwd = typeof host?.cwd === "string" && isPosixAbsolute(host.cwd)
            ? normalizeLinuxPath(host.cwd)
            : undefined;
          let mappedRoot: string | undefined;
          for (const candidate of [rawRoot, rawCwd]) {
            if (candidate === undefined) continue;
            try {
              const mapped = mapRemoteWorkspaceLocalPathSync(store, candidate);
              if (mapped !== undefined) {
                mappedRoot = normalizeLinuxPath(mapped.remotePath);
                break;
              }
            } catch (error) {
              if (error instanceof RemoteWorkspaceMarkerError || (error instanceof Error && error.name === "RemoteWorkspaceMarkerError")) {
                return undefined;
              }
            }
          }
          const linuxCwd = hostCwd ?? mappedRoot;
          if (linuxCwd === undefined) return undefined;
          return {
            kind: "layer-b",
            distro,
            linuxCwd,
            linuxWorkspaceRoot: mappedRoot ?? linuxCwd,
          };
        }
      } catch {
        // Fall through to path-based resolution.
      }
    }
  }

  // 2. Layer B remote-workspace placeholder paths.
  let mappedRoot: { host: string; remotePath: string } | undefined;
  let mappedCwd: { host: string; remotePath: string } | undefined;
  for (const [slot, candidate] of [["root", rawRoot], ["cwd", rawCwd]] as const) {
    if (candidate === undefined) continue;
    try {
      const mapped = mapRemoteWorkspaceLocalPathSync(store, candidate);
      if (mapped !== undefined) {
        if (slot === "root") mappedRoot = mapped;
        else mappedCwd = mapped;
      }
    } catch (error) {
      if (error instanceof RemoteWorkspaceMarkerError || (error instanceof Error && error.name === "RemoteWorkspaceMarkerError")) {
        return undefined;
      }
    }
  }
  const primary = mappedCwd ?? mappedRoot;
  if (primary !== undefined) {
    if (!isWslHostId(ctx, primary.host)) return undefined;
    const distro = resolveDistroName(ctx, primary.host);
    if (distro.length === 0) return undefined;
    return {
      kind: "layer-b",
      distro,
      linuxCwd: normalizeLinuxPath((mappedCwd ?? primary).remotePath),
      linuxWorkspaceRoot: normalizeLinuxPath((mappedRoot ?? primary).remotePath),
    };
  }

  // 3. Layer A UNC workspaces.
  const uncCwd = rawCwd !== undefined && isWslUnc(rawCwd) ? uncToPosix(rawCwd) : undefined;
  const uncRoot = rawRoot !== undefined && isWslUnc(rawRoot) ? uncToPosix(rawRoot) : undefined;
  if (uncCwd !== undefined || uncRoot !== undefined) {
    if (uncCwd !== undefined && uncRoot !== undefined && uncCwd.distro.toLowerCase() !== uncRoot.distro.toLowerCase()) {
      return undefined;
    }
    const chosen = uncCwd ?? uncRoot;
    if (chosen === undefined) return undefined;
    return {
      kind: "layer-a",
      distro: chosen.distro,
      linuxCwd: normalizeLinuxPath((uncCwd ?? chosen).linuxPath),
      linuxWorkspaceRoot: normalizeLinuxPath((uncRoot ?? chosen).linuxPath),
    };
  }

  return undefined;
}

/**
 * Re-bind `~/.cache/dsh-wsl/ptc` and `~/.cache/dsh-wsl/environment` read-only
 * whenever a writable bind (`workspaceRoot` or `writableRoots`) covers them.
 */
export function ptcCacheReadonlySubpaths(options: {
  workspaceRoot: string;
  writableRoots: readonly string[];
  pluginPaths: readonly (string | undefined)[];
}): string[] {
  const candidates = new Set<string>();
  for (const path of options.pluginPaths) {
    if (path === undefined) continue;
    const match = PTC_CACHE_RE.exec(path);
    if (match?.[1] !== undefined && match[1].startsWith("/") && match[2] !== undefined) {
      candidates.add(`${match[1]}/.cache/dsh-wsl/${match[2]}`);
    }
  }
  const binds = [options.workspaceRoot, ...options.writableRoots].filter((root) => root.startsWith("/")).map(normalizeLinuxPath);
  const protectedDirs: string[] = [];
  for (const subdir of candidates) {
    if (binds.some((root) => linuxPathContains(subdir, root))) {
      protectedDirs.push(subdir);
    }
  }
  return protectedDirs;
}

function collectReadonlySubpaths(
  configured: readonly string[],
  workspaceRoot: string,
  writableRoots: readonly string[],
  pluginPaths: readonly (string | undefined)[],
): string[] {
  const binds = [workspaceRoot, ...writableRoots].filter((root) => root.startsWith("/")).map(normalizeLinuxPath);
  const merged: string[] = [];
  for (const entry of configured) {
    if (typeof entry !== "string" || entry.length === 0 || !isPosixAbsolute(entry)) continue;
    const normalized = normalizeLinuxPath(entry);
    if (binds.some((root) => linuxPathContains(normalized, root)) && !merged.includes(normalized)) {
      merged.push(normalized);
    }
  }
  for (const cacheDir of ptcCacheReadonlySubpaths({ workspaceRoot, writableRoots, pluginPaths })) {
    if (!merged.some((existing) => linuxPathContains(cacheDir, existing) || linuxPathContains(existing, cacheDir))) {
      merged.push(cacheDir);
    }
  }
  return merged;
}

const INHERITED_CONFIG_KEYS = [
  "disableNodeApi",
  "timeoutMs",
  "maxTimeoutMs",
  "maxOutputBytes",
  "maxOldGenerationSizeMb",
  "maxMessageBytes",
  "maxPendingCalls",
  "stopGraceMs",
  "graceMs",
] as const;

function extractInheritedNodeConfig(rawRuntime: object): Record<string, unknown> {
  const rawConfig = (rawRuntime as { config?: unknown }).config;
  if (typeof rawConfig !== "object" || rawConfig === null) return {};
  const source = rawConfig as Record<string, unknown>;
  const picked: Record<string, unknown> = {};
  for (const key of INHERITED_CONFIG_KEYS) {
    const value = source[key];
    if (typeof value === "number" || typeof value === "boolean") {
      picked[key] = value;
    }
  }
  return picked;
}

function defaultProbeRun(wslPath: string, signal?: AbortSignal): (argv: readonly string[]) => Promise<string> {
  return (argv: readonly string[]) => {
    const launch = wslPath.endsWith(".mjs") && argv[0] === wslPath
      ? [process.execPath, wslPath, ...argv.slice(1)]
      : [...argv];
    return runCapture(launch, signal);
  };
}

/**
 * Compute the Layer B outer `bwrap` prefix so even a `danger-full-access` PTC
 * worker stays inside the Layer B daemon's outer confinement envelope.
 */
async function buildLayerBOuterBwrapPrefix(options: {
  ctx: Context;
  distro: string;
  workspaceRoot: string;
  envPolicy: EffectiveEnvPolicy;
  pluginPaths: readonly (string | undefined)[];
  probeRun: (argv: readonly string[], signal?: AbortSignal) => Promise<string>;
  resolveHome: (distro: string, wslPath: string, signal?: AbortSignal) => Promise<string>;
  signal?: AbortSignal;
}): Promise<string[]> {
  const { ctx, distro, workspaceRoot, envPolicy, pluginPaths, probeRun, resolveHome, signal } = options;
  const runProbe = (argv: string[]) => probeRun(argv, signal);
  const home = await resolveHome(distro, envPolicy.wslPath, signal);
  const configured = writableRootsForDistro({
    configured: envPolicy.writableRoots,
    configuredByDistro: envPolicy.writableRootsByDistro,
  }, distro);
  const extraRoots = await effectiveWritableRoots({
    configured,
    configuredByDistro: envPolicy.writableRootsByDistro,
    policy: { mode: "workspace-write", workspaceRoot },
    distro,
    home,
    wslPath: envPolicy.wslPath,
    remoteWorkspaceStore: envPolicy.remoteWorkspaceStore,
    resolveHostDistro: (hostId) => resolveDistroName(ctx, hostId),
    ...(signal === undefined ? {} : { signal }),
    run: runProbe,
  });
  const outerWritableRoots = [...new Set([home, ...extraRoots].filter((root) => root.startsWith("/")))];
  const socketMasks = envPolicy.socketIsolation === "off"
    ? []
    : await resolveSocketMasks({
      mode: envPolicy.socketIsolation,
      wslPath: envPolicy.wslPath,
      distro,
      run: runProbe,
      ...(signal === undefined ? {} : { signal }),
    }).catch((error: unknown) => {
      if (error instanceof SocketIsolationError) throw new SandboxUnavailableError("workspace-write", error.message);
      throw error;
    });
  const maskInterop = masksInterop(socketMasks);
  const denyMasks = await effectiveDenyMasks({
    entries: envPolicy.denyReads,
    sandbox: true,
    mode: "workspace-write",
    distro,
    workspaceRoot,
    writableRoots: outerWritableRoots,
    wslPath: envPolicy.wslPath,
    run: runProbe,
    ...(signal === undefined ? {} : { signal }),
  });
  const allowDevices = envPolicy.allowDevices.length === 0
    ? []
    : (await resolveAllowedDevices({
      devices: envPolicy.allowDevices,
      wslPath: envPolicy.wslPath,
      distro,
      run: runProbe,
      ...(signal === undefined ? {} : { signal }),
      onDiagnostic: (message) => ctx.logger?.warn?.(message),
    })).granted;
  const readonlySubpaths = collectReadonlySubpaths(envPolicy.readonlySubpaths, workspaceRoot, outerWritableRoots, pluginPaths);
  return bwrapArgvPrefix(
    { mode: "workspace-write", workspaceRoot },
    {
      maskWindowsDrive: effectiveMaskWindowsDrive(envPolicy),
      realTmp: true,
      writableRoots: outerWritableRoots,
      socketMasks,
      maskInterop,
      denyMasks,
      unshareNet: envPolicy.networkIsolation === "none",
      readonlySubpaths,
      allowDevices,
    },
  );
}

interface DistroRuntimeEntry {
  readonly runtime: PtcRuntimeLike;
  readonly dispose: () => Promise<void>;
}

/**
 * Mount the two-world WSL wrapper onto `ctx.ptcRuntime` when enabled and the
 * upstream worker bundle resolves.
 *
 * @param ctx - root Cordis context.
 * @param config - validated plugin config.
 * @param seams - optional dependency overrides for unit and E2E tests.
 */
export function apply(ctx: Context, config: PtcRuntimeWslConfig, seams?: PtcRuntimeWslSeams): void {
  if (!config.enabled) return;

  if (typeof ctx.inject !== "function") return;
  ctx.inject(["ptcRuntime"], (scope) => {
    const rawService = (scope as { get?: (name: string) => unknown }).get?.("ptcRuntime");
    if (typeof rawService !== "object" || rawService === null) return;
    const rawRuntime = unwrapCordisTarget(rawService) as PtcRuntimeLike & { constructor?: new (ctx: Context, cfg: Record<string, unknown>) => unknown };

    const resolveProcess = seams?.resolveProcessPath
      ?? ((override?: string) => resolveDefaultPtcProcessPath(override === undefined || override.length === 0 ? undefined : { bootstrapPath: override }));
    if (seams?.stageProcess === undefined) {
      try {
        resolveProcess(config.ptcBootstrapPath);
      } catch (error) {
        scope.logger?.warn?.(
          `ptc-runtime-wsl: staying inactive so run-code-guard remains fail-closed (${error instanceof Error ? error.message : String(error)})`,
        );
        return;
      }
    }

    const inheritedConfig = extractInheritedNodeConfig(rawRuntime);
    const activeCall = new AsyncLocalStorage<ActivePtcCall>();
    const specTargets = new WeakMap<object, WslPtcTarget>();
    const distroRuntimes = new Map<string, Promise<DistroRuntimeEntry>>();
    const initializers = new Map<string, { program: string; cleanups: Set<() => Promise<void>> }>();
    const outerPrefixes = new WeakMap<ActivePtcCall, string[]>();
    const unmark = markWslPtcRuntimeActive(ctx);
    let disposed = false;

    const createDistroRuntime = async (target: WslPtcTarget, signal?: AbortSignal): Promise<DistroRuntimeEntry> => {
      const envPolicy = readEffectiveEnvPolicy(ctx, config);
      const ensureNode = seams?.ensureNode ?? ((opts) => ensureDistroNode({
        distro: opts.distro,
        wslPath: opts.wslPath,
        nodePath: opts.nodePath,
        bootstrap: opts.bootstrap,
        source: opts.nodeSource,
        ...(opts.signal === undefined ? {} : { signal: opts.signal }),
      }));
      const stageProc = seams?.stageProcess ?? ((opts) => stagePtcProcess({
        distro: opts.distro,
        wslPath: opts.wslPath,
        ...(opts.bootstrapPath === undefined || opts.bootstrapPath.length === 0 ? {} : { bootstrapPath: opts.bootstrapPath }),
        ...(opts.signal === undefined ? {} : { signal: opts.signal }),
      }));
      const stageLaunch = seams?.stageLauncher ?? ((opts) => stagePtcLauncher({
        distro: opts.distro,
        wslPath: opts.wslPath,
        ...(opts.signal === undefined ? {} : { signal: opts.signal }),
      }));
      const [linuxNodePath, stagedProcessPath, stagedLauncherPath] = await Promise.all([
        ensureNode({
          distro: target.distro,
          wslPath: envPolicy.wslPath,
          nodePath: envPolicy.nodePath,
          bootstrap: envPolicy.bootstrapNode,
          nodeSource: envPolicy.nodeSource,
          ...(signal === undefined ? {} : { signal }),
        }),
        stageProc({
          distro: target.distro,
          wslPath: envPolicy.wslPath,
          ...(config.ptcBootstrapPath.length === 0 ? {} : { bootstrapPath: config.ptcBootstrapPath }),
          ...(signal === undefined ? {} : { signal }),
        }),
        stageLaunch({
          distro: target.distro,
          wslPath: envPolicy.wslPath,
          ...(signal === undefined ? {} : { signal }),
        }),
      ]);

      let entry: DistroRuntimeEntry;
      if (seams?.createDistroRuntime !== undefined) {
        entry = await seams.createDistroRuntime({
          ctx,
          distro: target.distro,
          kind: target.kind,
          linuxNodePath,
          stagedProcessPath,
          stagedLauncherPath,
          inheritedConfig,
          wslPath: envPolicy.wslPath,
          envPolicy,
          activeCall,
        });
      } else {
        const NodePtcRuntimeCtor = rawRuntime.constructor;
        if (typeof NodePtcRuntimeCtor !== "function") {
          throw new Error("ptc-runtime-wsl: root ptcRuntime has no constructible class");
        }
        const probeRun = seams?.probeRun ?? ((argv: readonly string[], probeSignal?: AbortSignal) => defaultProbeRun(envPolicy.wslPath, probeSignal)(argv));
        const resolveHome = seams?.resolveHome ?? ((distro: string, wslPath: string, homeSignal?: AbortSignal) =>
          linuxHomePath(distro, { wslPath, ...(homeSignal === undefined ? {} : { signal: homeSignal }) }));
        const spawnBridge = seams?.spawnBridge ?? spawnWslPtcBridgeProcess;
        const pluginPaths = [stagedProcessPath, stagedLauncherPath, linuxNodePath];

        const distroCtx = scope
          .isolate("ptcRuntime")
          .isolate("fs")
          .isolate("subprocess")
          .isolate("sandbox");

        distroCtx.provide("fs", {
          processPathFromHostPath: () => undefined,
        });

        distroCtx.provide("sandbox", {
          async confine(argv: readonly string[], policy: SandboxExecutionPolicy, confineSignal?: AbortSignal) {
            if (policy.mode === "danger-full-access") {
              throw new Error("ptc-runtime-wsl: confine() called with danger-full-access");
            }
            const confinedMode = policy.mode;
            const latestPolicy = readEffectiveEnvPolicy(ctx, config);
            const runProbe = (probeArgv: string[]) => probeRun(probeArgv, confineSignal);
            const configured = writableRootsForDistro({
              configured: latestPolicy.writableRoots,
              configuredByDistro: latestPolicy.writableRootsByDistro,
            }, target.distro);
            const needsHome = configured.some((root) => root === "~" || root.startsWith("~/"));
            const home = needsHome ? await resolveHome(target.distro, latestPolicy.wslPath, confineSignal) : "";
            const writableRoots = policy.mode === "workspace-write"
              ? await effectiveWritableRoots({
                configured: latestPolicy.writableRoots,
                configuredByDistro: latestPolicy.writableRootsByDistro,
                policy,
                distro: target.distro,
                home,
                wslPath: latestPolicy.wslPath,
                remoteWorkspaceStore: latestPolicy.remoteWorkspaceStore,
                resolveHostDistro: (hostId) => resolveDistroName(ctx, hostId),
                ...(confineSignal === undefined ? {} : { signal: confineSignal }),
                run: runProbe,
              })
              : [];
            const socketMasks = latestPolicy.socketIsolation === "off"
              ? []
              : await resolveSocketMasks({
                mode: latestPolicy.socketIsolation,
                wslPath: latestPolicy.wslPath,
                distro: target.distro,
                run: runProbe,
                ...(confineSignal === undefined ? {} : { signal: confineSignal }),
              }).catch((error: unknown) => {
                if (error instanceof SocketIsolationError) throw new SandboxUnavailableError(confinedMode, error.message);
                throw error;
              });
            const maskInterop = masksInterop(socketMasks);
            const denyMasks = await effectiveDenyMasks({
              entries: latestPolicy.denyReads,
              sandbox: true,
              mode: policy.mode,
              distro: target.distro,
              workspaceRoot: policy.workspaceRoot,
              writableRoots,
              wslPath: latestPolicy.wslPath,
              run: runProbe,
              ...(confineSignal === undefined ? {} : { signal: confineSignal }),
            });
            const allowDevices = latestPolicy.allowDevices.length === 0
              ? []
              : (await resolveAllowedDevices({
                devices: latestPolicy.allowDevices,
                wslPath: latestPolicy.wslPath,
                distro: target.distro,
                run: runProbe,
                ...(confineSignal === undefined ? {} : { signal: confineSignal }),
                onDiagnostic: (message) => ctx.logger?.warn?.(message),
              })).granted;
            const readonlySubpaths = policy.mode === "workspace-write"
              ? collectReadonlySubpaths(latestPolicy.readonlySubpaths, policy.workspaceRoot, writableRoots, pluginPaths)
              : [];
            const sandbox = new WslSandbox({
              wslPath: latestPolicy.wslPath,
              maskWindowsDrive: effectiveMaskWindowsDrive(latestPolicy),
            });
            const confined = await sandbox.confine([...argv], {
              mode: confinedMode,
              workspaceRoot: posixToUnc(target.distro, policy.workspaceRoot),
            }, {
              distro: target.distro,
              writableRoots,
              socketMasks,
              maskInterop,
              denyMasks,
              unshareNet: latestPolicy.networkIsolation === "none",
              readonlySubpaths,
              allowDevices,
              ...(confineSignal === undefined ? {} : { signal: confineSignal }),
            });
            return {
              argv: injectBwrapControlEnv(confined.argv),
              enforcement: confined.enforcement,
              denialSignatures: confined.denialSignatures,
              runnerFailureRules: confined.runnerFailureRules,
            };
          },
          describe: () => Promise.resolve(undefined),
        });

        distroCtx.provide("subprocess", {
          async resolveExecutable(_exec: string, _env?: NodeJS.ProcessEnv, execSignal?: AbortSignal): Promise<string> {
            const call = activeCall.getStore();
            if (call !== undefined && call.target.kind === "layer-b" && call.sandboxPolicy?.mode === "danger-full-access") {
              const latestPolicy = readEffectiveEnvPolicy(ctx, config);
              if (latestPolicy.sandbox && latestPolicy.sandboxMode !== "danger-full-access") {
                const prefix = await buildLayerBOuterBwrapPrefix({
                  ctx,
                  distro: call.target.distro,
                  workspaceRoot: call.target.linuxWorkspaceRoot,
                  envPolicy: latestPolicy,
                  pluginPaths,
                  probeRun,
                  resolveHome,
                  ...(execSignal === undefined ? {} : { signal: execSignal }),
                });
                outerPrefixes.set(call, prefix);
              }
            }
            return linuxNodePath;
          },
          spawn(spec: { argv: string[]; cwd: string; graceMs?: number }): WslPtcSubprocessHandle {
            const call = activeCall.getStore();
            const outerPrefix = call === undefined ? undefined : outerPrefixes.get(call);
            const childArgv = outerPrefix !== undefined && spec.argv[0] !== "bwrap"
              ? injectBwrapControlEnv([...outerPrefix, ...spec.argv])
              : injectBwrapControlEnv(spec.argv);
            return spawnBridge({
              wslPath: envPolicy.wslPath,
              distro: target.distro,
              linuxCwd: spec.cwd,
              linuxNodePath,
              stagedLauncherPath,
              childArgv,
              ...(spec.graceMs === undefined ? {} : { graceMs: spec.graceMs }),
            });
          },
        });

        // `plugin()` is the mount primitive on every Cordis 4 line; `use()` is
        // an alias the published package carries but the source-built vendor
        // tree does not, so prefer `plugin` and fall back to `use`.
        const mountable = distroCtx as unknown as {
          plugin?: (plugin: unknown, pluginConfig: Record<string, unknown>) => PromiseLike<unknown> & { dispose: () => Promise<void> };
          use?: (plugin: unknown, pluginConfig: Record<string, unknown>) => PromiseLike<unknown> & { dispose: () => Promise<void> };
        };
        const mount = mountable.plugin ?? mountable.use;
        if (mount === undefined) {
          throw new Error("ptc-runtime-wsl: the host Cordis context exposes neither plugin() nor use()");
        }
        const fiber = mount.call(distroCtx, NodePtcRuntimeCtor, {
          ...inheritedConfig,
          launch: {
            kind: "node-script",
            executable: linuxNodePath,
            bootstrapPath: stagedProcessPath,
          },
        });
        await fiber;
        const distroService = (distroCtx as { get?: (name: string) => unknown }).get?.("ptcRuntime");
        if (typeof distroService !== "object" || distroService === null) {
          await fiber.dispose();
          throw new Error(`ptc-runtime-wsl: isolated NodePtcRuntime did not register for distro "${target.distro}"`);
        }
        const distroRuntime = distroService as PtcRuntimeLike;
        const rawDistroRuntime = unwrapCordisTarget(distroService);
        distroCtx.on("ptc-runtime/state-lost" as never, (event: { runtime: unknown; owner: object }) => {
          if (unwrapCordisTarget(event.runtime as object) === rawDistroRuntime) {
            (ctx as { emit: (name: string, payload: unknown) => void }).emit("ptc-runtime/state-lost", {
              runtime: rawRuntime,
              owner: event.owner,
            });
          }
        });
        entry = {
          runtime: distroRuntime,
          dispose: async () => {
            await fiber.dispose();
          },
        };
      }

      for (const init of initializers.values()) {
        const cleanup = entry.runtime.registerEnvironmentInitializer(init.program);
        init.cleanups.add(cleanup);
      }
      return entry;
    };

    const getDistroRuntime = (target: WslPtcTarget, signal?: AbortSignal): Promise<DistroRuntimeEntry> => {
      const key = `${target.distro.toLowerCase()}\u0000${target.kind}`;
      let pending = distroRuntimes.get(key);
      if (pending === undefined) {
        pending = createDistroRuntime(target, signal).catch((error: unknown) => {
          if (distroRuntimes.get(key) === pending) distroRuntimes.delete(key);
          throw error;
        });
        distroRuntimes.set(key, pending);
      }
      return pending;
    };

    const disposers: Array<() => void> = [];
    const install = (method: string, run: (this: unknown, next: StackMethod, args: unknown[]) => unknown): void => {
      const dispose = installFacadeMethodStacked(rawRuntime, method, run, undefined, PTC_WRAP_STACK_SYMBOL);
      if (dispose !== undefined) disposers.push(dispose);
    };

    install("resolve", function (this: unknown, next: StackMethod, args: unknown[]) {
      const spec = next.apply(this, args);
      if (typeof spec === "object" && spec !== null) {
        const target = resolveWslPtcTarget(ctx, config, spec as { cwd?: unknown; sandboxPolicy?: unknown });
        if (target !== undefined) specTargets.set(spec, target);
      }
      return spec;
    });

    install("run", async function (this: unknown, next: StackMethod, args: unknown[]) {
      const spec = args[0] as Record<string, unknown> | undefined;
      if (spec === undefined || typeof spec !== "object" || spec === null) {
        return next.apply(this, args);
      }
      const target = specTargets.get(spec) ?? resolveWslPtcTarget(ctx, config, spec);
      if (target === undefined) return next.apply(this, args);
      if (disposed) throw new Error("ptc-runtime-wsl: runtime disposed");
      const entry = await getDistroRuntime(target, spec.signal as AbortSignal | undefined);
      const envPolicy = readEffectiveEnvPolicy(ctx, config);
      const rawPolicy = spec.sandboxPolicy as SandboxExecutionPolicy | undefined;
      const translatedExtraRoots = rawPolicy?.additionalWritableRoots === undefined
        ? undefined
        : translatePtcAdditionalWritableRoots(
          rawPolicy.additionalWritableRoots,
          target.distro,
          resolveRemoteWorkspaceStore(envPolicy.remoteWorkspaceStore),
          (hostId) => resolveDistroName(ctx, hostId),
        );
      const translatedPolicy: SandboxExecutionPolicy | undefined = rawPolicy === undefined
        ? undefined
        : {
          ...rawPolicy,
          workspaceRoot: target.linuxWorkspaceRoot,
          ...(translatedExtraRoots === undefined ? {} : { additionalWritableRoots: translatedExtraRoots }),
        };
      const translatedSpec: Record<string, unknown> = {
        ...spec,
        cwd: target.linuxCwd,
        ...(translatedPolicy === undefined ? {} : { sandboxPolicy: translatedPolicy }),
      };
      const call: ActivePtcCall = {
        target,
        ...(translatedPolicy === undefined ? {} : { sandboxPolicy: translatedPolicy }),
      };
      return activeCall.run(call, () => entry.runtime.run(translatedSpec));
    });

    install("release", async function (this: unknown, next: StackMethod, args: unknown[]) {
      const owner = args[0] as object;
      const pending: Array<Promise<void>> = [Promise.resolve(next.apply(this, args)).then(() => undefined)];
      for (const promise of distroRuntimes.values()) {
        pending.push(promise.then((entry) => entry.runtime.release(owner), () => undefined));
      }
      const results = await Promise.allSettled(pending);
      const rejected = results.find((result): result is PromiseRejectedResult => result.status === "rejected");
      if (rejected !== undefined) throw rejected.reason;
    });

    install("registerEnvironmentInitializer", function (this: unknown, next: StackMethod, args: unknown[]) {
      const program = String(args[0] ?? "");
      const rootCleanup = next.apply(this, args) as () => Promise<void>;
      const id = `${Date.now()}-${Math.random()}`;
      const record = { program, cleanups: new Set<() => Promise<void>>() };
      initializers.set(id, record);
      for (const promise of distroRuntimes.values()) {
        void promise.then((entry) => {
          if (initializers.get(id) === record) {
            record.cleanups.add(entry.runtime.registerEnvironmentInitializer(program));
          }
        }, () => undefined);
      }
      return async () => {
        initializers.delete(id);
        const results = await Promise.allSettled([
          Promise.resolve(rootCleanup()),
          ...[...record.cleanups].map((cleanup) => Promise.resolve(cleanup())),
        ]);
        const rejected = results.find((result): result is PromiseRejectedResult => result.status === "rejected");
        if (rejected !== undefined) throw rejected.reason;
      };
    });

    scope.effect(() => async () => {
      disposed = true;
      for (const dispose of disposers) dispose();
      unmark();
      const entries = await Promise.allSettled([...distroRuntimes.values()]);
      distroRuntimes.clear();
      await Promise.allSettled(entries.map((entry) => entry.status === "fulfilled" ? entry.value.dispose() : Promise.resolve()));
    }, "ptc-runtime-wsl");
  });
}

/** Cordis loader row wrapper. */
export default class WslPtcRuntimeRow {
  static Config = Config;
  constructor(ctx: Context, config: PtcRuntimeWslConfig) {
    apply(ctx, config);
  }
}
