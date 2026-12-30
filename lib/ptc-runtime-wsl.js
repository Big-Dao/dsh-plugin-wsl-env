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
import { SandboxUnavailableError } from "@deepseek-ai/dsh-sandbox";
import { resolveAllowedDevices, validateAllowDevicesConfig } from "./allowed-devices.js";
import { bwrapArgvPrefix } from "./bwrap.js";
import { environmentSnapshot } from "./environment-watch.js";
import { ensureDistroNode } from "./environment-node-bootstrap.js";
import { installFacadeMethodStacked, unwrapCordisTarget } from "./facade-method-stack.js";
import { isPosixAbsolute, isWslUnc, linuxPathContains, normalizeLinuxPath, posixToUnc, uncToPosix } from "./paths.js";
import { effectiveDenyMasks, effectiveMaskWindowsDrive, effectiveWritableRoots, resolveExecHostDistro } from "./provider-common.js";
import { markWslPtcRuntimeActive, spawnWslPtcBridgeProcess } from "./ptc-wsl-bridge.js";
import { injectBwrapControlEnv } from "./ptc-wsl-launcher.js";
import { resolveDefaultPtcProcessPath, stagePtcLauncher, stagePtcProcess } from "./ptc-wsl-stage.js";
import { distroFromWslHandle } from "./remote-terminal.js";
import { mapRemoteWorkspaceLocalPathSync, RemoteWorkspaceMarkerError, resolveRemoteWorkspaceStore } from "./remote-workspace-files.js";
import { WslSandbox } from "./sandbox.js";
import { masksInterop, SOCKET_ISOLATION_VALUES, SocketIsolationError, socketMasksFor as resolveSocketMasks } from "./socket-isolation.js";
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
function readStringArray(value) {
    return Array.isArray(value) ? value.filter((item) => typeof item === "string") : [];
}
function readWritableRootsByDistro(value) {
    if (typeof value !== "object" || value === null || Array.isArray(value))
        return {};
    const result = {};
    for (const [key, list] of Object.entries(value)) {
        if (Array.isArray(list))
            result[key] = list.filter((item) => typeof item === "string");
    }
    return result;
}
function readEffectiveEnvPolicy(ctx, config) {
    const lookup = ctx.get;
    let raw;
    if (typeof lookup === "function") {
        try {
            const candidate = lookup.call(ctx, "wslEnvironmentPolicy");
            if (typeof candidate === "object" && candidate !== null) {
                raw = candidate;
            }
        }
        catch {
            raw = undefined;
        }
    }
    const interop = raw?.interopVisibility === "visible" || raw?.interopVisibility === "masked" || raw?.interopVisibility === "disabled"
        ? raw.interopVisibility
        : undefined;
    const socketRaw = typeof raw?.socketIsolation === "string" ? raw.socketIsolation : "off";
    const socketIsolation = SOCKET_ISOLATION_VALUES.includes(socketRaw)
        ? socketRaw
        : "off";
    const sandboxMode = raw?.sandboxMode === "read-only" || raw?.sandboxMode === "danger-full-access" || raw?.sandboxMode === "workspace-write"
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
function isWslHostId(ctx, hostId) {
    if (/^wsl-/iu.test(hostId))
        return true;
    return environmentSnapshot(ctx).confinedHandles?.includes(hostId) === true;
}
function resolveDistroName(ctx, hostId) {
    const resolved = resolveExecHostDistro(ctx, hostId);
    if (resolved.length > 0)
        return resolved;
    return distroFromWslHandle(hostId);
}
function serviceOf(ctx, key) {
    const lookup = ctx.get;
    if (typeof lookup !== "function")
        return undefined;
    try {
        return lookup.call(ctx, key);
    }
    catch {
        return undefined;
    }
}
/**
 * Translate a request's `additionalWritableRoots` into Linux POSIX paths for
 * one target distro. Foreign-distro UNC/placeholder paths and Windows drive
 * paths are dropped rather than widened.
 */
export function translatePtcAdditionalWritableRoots(roots, distro, store, resolveHostDistro) {
    if (roots === undefined)
        return undefined;
    const target = distro.toLowerCase();
    const translated = [];
    for (const root of roots) {
        if (typeof root !== "string" || root.length === 0)
            continue;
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
            if (mapped === undefined)
                continue;
            const hostDistro = resolveHostDistro(mapped.host);
            if (hostDistro.length > 0 && hostDistro.toLowerCase() === target) {
                translated.push(normalizeLinuxPath(mapped.remotePath));
            }
        }
        catch {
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
export function resolveWslPtcTarget(ctx, config, request) {
    const policy = typeof request.sandboxPolicy === "object" && request.sandboxPolicy !== null
        ? request.sandboxPolicy
        : undefined;
    const rawCwd = typeof request.cwd === "string" && request.cwd.length > 0 ? request.cwd : undefined;
    const rawRoot = typeof policy?.workspaceRoot === "string" && policy.workspaceRoot.length > 0 ? policy.workspaceRoot : rawCwd;
    const store = resolveRemoteWorkspaceStore(readEffectiveEnvPolicy(ctx, config).remoteWorkspaceStore);
    // 1. Live Session execution-host binding (follows worktree host.cwd moves).
    const sessionId = typeof policy?.sessionId === "string" ? policy.sessionId : undefined;
    if (sessionId !== undefined) {
        const sessions = serviceOf(ctx, "sessions");
        const session = sessions?.get?.(sessionId);
        const wd = serviceOf(ctx, "workingDirectory");
        if (session !== undefined && typeof wd?.host === "function") {
            try {
                const host = wd.host(session);
                const hostId = typeof host?.id === "string" ? host.id : "";
                if (hostId.length > 0) {
                    if (!isWslHostId(ctx, hostId))
                        return undefined;
                    const distro = resolveDistroName(ctx, hostId);
                    if (distro.length === 0)
                        return undefined;
                    const hostCwd = typeof host?.cwd === "string" && isPosixAbsolute(host.cwd)
                        ? normalizeLinuxPath(host.cwd)
                        : undefined;
                    let mappedRoot;
                    for (const candidate of [rawRoot, rawCwd]) {
                        if (candidate === undefined)
                            continue;
                        try {
                            const mapped = mapRemoteWorkspaceLocalPathSync(store, candidate);
                            if (mapped !== undefined) {
                                mappedRoot = normalizeLinuxPath(mapped.remotePath);
                                break;
                            }
                        }
                        catch (error) {
                            if (error instanceof RemoteWorkspaceMarkerError || (error instanceof Error && error.name === "RemoteWorkspaceMarkerError")) {
                                return undefined;
                            }
                        }
                    }
                    const linuxCwd = hostCwd ?? mappedRoot;
                    if (linuxCwd === undefined)
                        return undefined;
                    return {
                        kind: "layer-b",
                        distro,
                        linuxCwd,
                        linuxWorkspaceRoot: mappedRoot ?? linuxCwd,
                    };
                }
            }
            catch {
                // Fall through to path-based resolution.
            }
        }
    }
    // 2. Layer B remote-workspace placeholder paths.
    let mappedRoot;
    let mappedCwd;
    for (const [slot, candidate] of [["root", rawRoot], ["cwd", rawCwd]]) {
        if (candidate === undefined)
            continue;
        try {
            const mapped = mapRemoteWorkspaceLocalPathSync(store, candidate);
            if (mapped !== undefined) {
                if (slot === "root")
                    mappedRoot = mapped;
                else
                    mappedCwd = mapped;
            }
        }
        catch (error) {
            if (error instanceof RemoteWorkspaceMarkerError || (error instanceof Error && error.name === "RemoteWorkspaceMarkerError")) {
                return undefined;
            }
        }
    }
    const primary = mappedCwd ?? mappedRoot;
    if (primary !== undefined) {
        if (!isWslHostId(ctx, primary.host))
            return undefined;
        const distro = resolveDistroName(ctx, primary.host);
        if (distro.length === 0)
            return undefined;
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
        if (chosen === undefined)
            return undefined;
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
export function ptcCacheReadonlySubpaths(options) {
    const candidates = new Set();
    for (const path of options.pluginPaths) {
        if (path === undefined)
            continue;
        const match = PTC_CACHE_RE.exec(path);
        if (match?.[1] !== undefined && match[1].startsWith("/") && match[2] !== undefined) {
            candidates.add(`${match[1]}/.cache/dsh-wsl/${match[2]}`);
        }
    }
    const binds = [options.workspaceRoot, ...options.writableRoots].filter((root) => root.startsWith("/")).map(normalizeLinuxPath);
    const protectedDirs = [];
    for (const subdir of candidates) {
        if (binds.some((root) => linuxPathContains(subdir, root))) {
            protectedDirs.push(subdir);
        }
    }
    return protectedDirs;
}
function collectReadonlySubpaths(configured, workspaceRoot, writableRoots, pluginPaths) {
    const binds = [workspaceRoot, ...writableRoots].filter((root) => root.startsWith("/")).map(normalizeLinuxPath);
    const merged = [];
    for (const entry of configured) {
        if (typeof entry !== "string" || entry.length === 0 || !isPosixAbsolute(entry))
            continue;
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
];
function extractInheritedNodeConfig(rawRuntime) {
    const rawConfig = rawRuntime.config;
    if (typeof rawConfig !== "object" || rawConfig === null)
        return {};
    const source = rawConfig;
    const picked = {};
    for (const key of INHERITED_CONFIG_KEYS) {
        const value = source[key];
        if (typeof value === "number" || typeof value === "boolean") {
            picked[key] = value;
        }
    }
    return picked;
}
function defaultProbeRun(wslPath, signal) {
    return (argv) => {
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
async function buildLayerBOuterBwrapPrefix(options) {
    const { ctx, distro, workspaceRoot, envPolicy, pluginPaths, probeRun, resolveHome, signal } = options;
    const runProbe = (argv) => probeRun(argv, signal);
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
        }).catch((error) => {
            if (error instanceof SocketIsolationError)
                throw new SandboxUnavailableError("workspace-write", error.message);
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
    return bwrapArgvPrefix({ mode: "workspace-write", workspaceRoot }, {
        maskWindowsDrive: effectiveMaskWindowsDrive(envPolicy),
        realTmp: true,
        writableRoots: outerWritableRoots,
        socketMasks,
        maskInterop,
        denyMasks,
        unshareNet: envPolicy.networkIsolation === "none",
        readonlySubpaths,
        allowDevices,
    });
}
/**
 * Mount the two-world WSL wrapper onto `ctx.ptcRuntime` when enabled and the
 * upstream worker bundle resolves.
 *
 * @param ctx - root Cordis context.
 * @param config - validated plugin config.
 * @param seams - optional dependency overrides for unit and E2E tests.
 */
export function apply(ctx, config, seams) {
    if (!config.enabled)
        return;
    if (typeof ctx.inject !== "function")
        return;
    ctx.inject(["ptcRuntime"], (scope) => {
        const rawService = scope.get?.("ptcRuntime");
        if (typeof rawService !== "object" || rawService === null)
            return;
        const rawRuntime = unwrapCordisTarget(rawService);
        const resolveProcess = seams?.resolveProcessPath
            ?? ((override) => resolveDefaultPtcProcessPath(override === undefined || override.length === 0 ? undefined : { bootstrapPath: override }));
        if (seams?.stageProcess === undefined) {
            try {
                resolveProcess(config.ptcBootstrapPath);
            }
            catch (error) {
                scope.logger?.warn?.(`ptc-runtime-wsl: staying inactive so run-code-guard remains fail-closed (${error instanceof Error ? error.message : String(error)})`);
                return;
            }
        }
        const inheritedConfig = extractInheritedNodeConfig(rawRuntime);
        const activeCall = new AsyncLocalStorage();
        const specTargets = new WeakMap();
        const distroRuntimes = new Map();
        const initializers = new Map();
        const outerPrefixes = new WeakMap();
        const unmark = markWslPtcRuntimeActive(ctx);
        let disposed = false;
        const createDistroRuntime = async (target, signal) => {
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
            let entry;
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
            }
            else {
                const NodePtcRuntimeCtor = rawRuntime.constructor;
                if (typeof NodePtcRuntimeCtor !== "function") {
                    throw new Error("ptc-runtime-wsl: root ptcRuntime has no constructible class");
                }
                const probeRun = seams?.probeRun ?? ((argv, probeSignal) => defaultProbeRun(envPolicy.wslPath, probeSignal)(argv));
                const resolveHome = seams?.resolveHome ?? ((distro, wslPath, homeSignal) => linuxHomePath(distro, { wslPath, ...(homeSignal === undefined ? {} : { signal: homeSignal }) }));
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
                    async confine(argv, policy, confineSignal) {
                        if (policy.mode === "danger-full-access") {
                            throw new Error("ptc-runtime-wsl: confine() called with danger-full-access");
                        }
                        const confinedMode = policy.mode;
                        const latestPolicy = readEffectiveEnvPolicy(ctx, config);
                        const runProbe = (probeArgv) => probeRun(probeArgv, confineSignal);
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
                            }).catch((error) => {
                                if (error instanceof SocketIsolationError)
                                    throw new SandboxUnavailableError(confinedMode, error.message);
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
                    async resolveExecutable(_exec, _env, execSignal) {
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
                    spawn(spec) {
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
                const mountable = distroCtx;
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
                const distroService = distroCtx.get?.("ptcRuntime");
                if (typeof distroService !== "object" || distroService === null) {
                    await fiber.dispose();
                    throw new Error(`ptc-runtime-wsl: isolated NodePtcRuntime did not register for distro "${target.distro}"`);
                }
                const distroRuntime = distroService;
                const rawDistroRuntime = unwrapCordisTarget(distroService);
                distroCtx.on("ptc-runtime/state-lost", (event) => {
                    if (unwrapCordisTarget(event.runtime) === rawDistroRuntime) {
                        ctx.emit("ptc-runtime/state-lost", {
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
        const getDistroRuntime = (target, signal) => {
            const key = `${target.distro.toLowerCase()}\u0000${target.kind}`;
            let pending = distroRuntimes.get(key);
            if (pending === undefined) {
                pending = createDistroRuntime(target, signal).catch((error) => {
                    if (distroRuntimes.get(key) === pending)
                        distroRuntimes.delete(key);
                    throw error;
                });
                distroRuntimes.set(key, pending);
            }
            return pending;
        };
        const disposers = [];
        const install = (method, run) => {
            const dispose = installFacadeMethodStacked(rawRuntime, method, run, undefined, PTC_WRAP_STACK_SYMBOL);
            if (dispose !== undefined)
                disposers.push(dispose);
        };
        install("resolve", function (next, args) {
            const spec = next.apply(this, args);
            if (typeof spec === "object" && spec !== null) {
                const target = resolveWslPtcTarget(ctx, config, spec);
                if (target !== undefined)
                    specTargets.set(spec, target);
            }
            return spec;
        });
        install("run", async function (next, args) {
            const spec = args[0];
            if (spec === undefined || typeof spec !== "object" || spec === null) {
                return next.apply(this, args);
            }
            const target = specTargets.get(spec) ?? resolveWslPtcTarget(ctx, config, spec);
            if (target === undefined)
                return next.apply(this, args);
            if (disposed)
                throw new Error("ptc-runtime-wsl: runtime disposed");
            const entry = await getDistroRuntime(target, spec.signal);
            const envPolicy = readEffectiveEnvPolicy(ctx, config);
            const rawPolicy = spec.sandboxPolicy;
            const translatedExtraRoots = rawPolicy?.additionalWritableRoots === undefined
                ? undefined
                : translatePtcAdditionalWritableRoots(rawPolicy.additionalWritableRoots, target.distro, resolveRemoteWorkspaceStore(envPolicy.remoteWorkspaceStore), (hostId) => resolveDistroName(ctx, hostId));
            const translatedPolicy = rawPolicy === undefined
                ? undefined
                : {
                    ...rawPolicy,
                    workspaceRoot: target.linuxWorkspaceRoot,
                    ...(translatedExtraRoots === undefined ? {} : { additionalWritableRoots: translatedExtraRoots }),
                };
            const translatedSpec = {
                ...spec,
                cwd: target.linuxCwd,
                ...(translatedPolicy === undefined ? {} : { sandboxPolicy: translatedPolicy }),
            };
            const call = {
                target,
                ...(translatedPolicy === undefined ? {} : { sandboxPolicy: translatedPolicy }),
            };
            return activeCall.run(call, () => entry.runtime.run(translatedSpec));
        });
        install("release", async function (next, args) {
            const owner = args[0];
            const pending = [Promise.resolve(next.apply(this, args)).then(() => undefined)];
            for (const promise of distroRuntimes.values()) {
                pending.push(promise.then((entry) => entry.runtime.release(owner), () => undefined));
            }
            const results = await Promise.allSettled(pending);
            const rejected = results.find((result) => result.status === "rejected");
            if (rejected !== undefined)
                throw rejected.reason;
        });
        install("registerEnvironmentInitializer", function (next, args) {
            const program = String(args[0] ?? "");
            const rootCleanup = next.apply(this, args);
            const id = `${Date.now()}-${Math.random()}`;
            const record = { program, cleanups: new Set() };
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
                const rejected = results.find((result) => result.status === "rejected");
                if (rejected !== undefined)
                    throw rejected.reason;
            };
        });
        scope.effect(() => async () => {
            disposed = true;
            for (const dispose of disposers)
                dispose();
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
    constructor(ctx, config) {
        apply(ctx, config);
    }
}
