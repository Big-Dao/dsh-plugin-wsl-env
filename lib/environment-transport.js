/**
 * Official `ExecHostTransport` implementation for WSL distros: prepares the
 * Node or Linux Electron runtime, stages the daemon and bwrap scope shim,
 * resolves ripgrep and sandbox masks (writable roots, socket/deny masks,
 * auto-discovered registered workspaces, allowDevices, readonly subpaths and
 * the read-only environment cache guard), wraps the daemon in `bwrap` and an
 * optional systemd user scope, and supervises channel teardown with graceful
 * EOF → SIGTERM → SIGKILL escalation and scope stop.
 *
 * This is a TypeScript source built to `lib/environment-transport.js`; edit
 * THIS file and run `pnpm run build` — the artifact under `lib/` is generated,
 * and `pnpm test` fails when it drifts.
 *
 * @module dsh-plugin-wsl-env/environment-transport
 */
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { pinnedWindowsEnv } from "./agent.js";
import { bwrapArgvPrefix } from "./bwrap.js";
import { resolveAllowedDevices, validateAllowDevicesConfig } from "./allowed-devices.js";
import { EMPTY_DENY_MASKS, denyReadsConflict, resolveDenyMasks, validateDenyReadsConfig } from "./deny-reads.js";
import { normalizeWslNativeDirectoryPath } from "./exec-host-workspace.js";
import { rememberWslLspConfinement } from "./lsp-confinement.js";
import { rememberWslWatchRuntime } from "./remote-watch.js";
import { isPosixAbsolute, linuxPathContains, normalizeLinuxPath, toLinuxPath } from "./paths.js";
import { bwrapFailure, bwrapUsable, missingBwrapRemedy } from "./sandbox-core.js";
import { probeSessionRuntime } from "./session-runtime.js";
import { sessionScopePrefix, sessionScopeStopArgv, sessionScopeUnit } from "./session-scope.js";
import { masksInterop, socketMasksFor } from "./socket-isolation.js";
import { deNestExternalRoots, ensureWritableRoots, filterPhysicalWritableDirs, resolveWritableRoots, writableRootsForDistro } from "./writable-roots.js";
import { listRegisteredWslWorkspaces, resolveRemoteWorkspaceStore } from "./remote-workspace-files.js";
import { DEFAULT_WSL_PATH, linuxHomePath, runCapture } from "./wsl.js";
import { wslCommand, wslProbeArgv } from "./environment-installer-primitives.js";
import { stageBwrapShim, stageEnvironmentDaemon } from "./environment-daemon-stage.js";
import { ensureDistroNode } from "./environment-node-bootstrap.js";
import { ensureElectronRuntime } from "./environment-electron-runtime.js";
import { ensureDistroRipgrep } from "./environment-ripgrep-bootstrap.js";
import { reportRuntimeProgress } from "./environment-diagnostics.js";
const STDERR_CAP_BYTES = 4096;
const MIN_KILL_GRACE_MS = 100;
export const DEFAULT_KILL_GRACE_MS = 2000;
const MAX_NODE_TIMEOUT_MS = 2_147_483_647;
const STOP_SCOPE_TIMEOUT_MS = 8_000;
/**
 * Prepare the daemon runtime for one distro, publishing progress events for the
 * remote-workspace flow. This is the runtime half of the transport's `open`, called
 * separately when the wizard prepares a host before creating a Session: the
 * first managed Electron provision can outlast the exec-host connection
 * deadline, and aborting it would discard the download.
 *
 * @param options - runtime-related transport options and test seams.
 * @param signal - cancellation for this preparation.
 * @returns the runtime binary and the env prefix preparing it requires.
 */
export async function prepareWslEnvironmentRuntime(options, signal) {
    const wslPath = options.wslPath ?? DEFAULT_WSL_PATH;
    const nodePath = options.nodePath && options.nodePath.length > 0 ? options.nodePath : "node";
    const progress = (event) => {
        const full = { ...event, distro: options.distro || "default", timestamp: Date.now() };
        reportRuntimeProgress(full);
        options.onRuntimeProgress?.(full);
    };
    if (options.daemonRuntime === "electron") {
        progress({ phase: "checking" });
        const ensureElectron = options.ensureElectron
            ?? ((ensureSignal) => ensureElectronRuntime({
                distro: options.distro,
                wslPath,
                electronPath: options.electronPath,
                electronVersion: options.electronVersion,
                electronSha256: options.electronSha256,
                electronSource: options.electronSource,
                expectedV8: options.hostV8,
                signal: ensureSignal,
                repairDependencies: options.repairDependencies,
                autoInstallSystemLibs: options.autoInstallSystemLibs,
                onProgress: progress,
            }));
        try {
            progress({ phase: "probing" });
            const electronPath = await ensureElectron(signal);
            progress({ phase: "ready" });
            const prepared = { nodeBinary: electronPath, runtimePrefix: ["env", "ELECTRON_RUN_AS_NODE=1"] };
            if (options.distro.trim().length > 0)
                rememberWslWatchRuntime(wslPath, options.distro, prepared);
            return prepared;
        }
        catch (error) {
            progress({ phase: "error", message: error instanceof Error ? error.message : String(error) });
            throw error;
        }
    }
    progress({ phase: "checking" });
    const ensureNode = options.ensureNode
        ?? ((ensureSignal) => ensureDistroNode({
            distro: options.distro,
            wslPath,
            nodePath,
            signal: ensureSignal,
            bootstrap: options.bootstrapNode !== false,
            source: options.nodeSource,
        }));
    try {
        const nodeBinary = await ensureNode(signal);
        progress({ phase: "ready" });
        const prepared = { nodeBinary, runtimePrefix: [] };
        if (options.distro.trim().length > 0)
            rememberWslWatchRuntime(wslPath, options.distro, prepared);
        return prepared;
    }
    catch (error) {
        progress({ phase: "error", message: error instanceof Error ? error.message : String(error) });
        throw error;
    }
}
/**
 * Default scope stop helper: spawns `wsl.exe ... --exec systemctl --user stop <unit>.scope`
 * fire-and-forget, swallowing spawn errors. Both the child and its watchdog
 * timer are `unref()`ed so a hung `systemctl stop` never keeps the Host process
 * alive, and the timer kills the stopper after `timeoutMs` (default 8s).
 *
 * @param options - wsl path, distro and bare unit name.
 * @param deps - optional spawn and timeout seams (tests).
 */
export function defaultStopScope({ wslPath, distro, unit }, deps) {
    const argv = sessionScopeStopArgv({ wslPath, distro, unit });
    const [cmd, ...rest] = wslCommand(argv[0] ?? wslPath);
    if (cmd === undefined)
        return;
    const spawnFn = deps?.spawn ?? spawn;
    let child;
    try {
        child = spawnFn(cmd, [...rest, ...argv.slice(1)], {
            stdio: "ignore",
            windowsHide: true,
            env: pinnedWindowsEnv(process.env),
        });
    }
    catch {
        return;
    }
    const timer = setTimeout(() => {
        try {
            child.kill("SIGKILL");
        }
        catch {
            // Process may have already exited.
        }
    }, deps?.timeoutMs ?? STOP_SCOPE_TIMEOUT_MS);
    timer.unref();
    child.on("error", () => {
        clearTimeout(timer);
    });
    child.on("close", () => {
        clearTimeout(timer);
    });
    child.unref();
}
/**
 * Validate the operator's `readonlySubpaths` for one profile: each must be
 * a physical-looking absolute Linux path inside the workspace or a writable
 * grant. A subpath elsewhere would either be refused by bwrap (missing
 * source) or mean nothing (already read-only under `/`), so it is rejected
 * before any process starts.
 *
 * @param subpaths - the configured entries.
 * @param writableRoots - the workspace root and the effective grants.
 * @returns normalized subpaths, deduplicated, in configured order.
 * @throws {Error} naming the first entry that is not a subpath of a writable root.
 */
export function resolveReadonlySubpaths(subpaths, writableRoots) {
    const result = [];
    for (const entry of subpaths ?? []) {
        const normalized = typeof entry === "string" && !entry.includes("\u0000") ? normalizeLinuxPath(entry) : "";
        const reason = typeof entry !== "string" || entry.length === 0 || entry.includes("\u0000")
            ? "must be a non-empty Linux path"
            : !isPosixAbsolute(entry) || entry.split("/").includes("..")
                ? "must be an absolute Linux path without `..` segments"
                : writableRoots.some((root) => linuxPathContains(normalized, normalizeLinuxPath(root)))
                    ? undefined
                    : "must lie inside the workspace or a writable root";
        if (reason !== undefined)
            throw new Error(`environment-wsl: readonlySubpaths entry ${JSON.stringify(entry)} ${reason}`);
        if (!result.includes(normalized))
            result.push(normalized);
    }
    return result;
}
/** The plugin's own environment cache below the distro home, wherever a plugin script addresses it. */
const ENVIRONMENT_CACHE_RE = /^(.*)\/\.cache\/dsh-wsl\/environment(?:\/|$)/u;
/**
 * The plugin's environment cache (`~/.cache/dsh-wsl/environment`: the staged
 * daemon, the bwrap scope shim and the managed Node/Electron runtimes)
 * whenever a writable bind of this profile covers it. Under `workspace-write`
 * a grant of `~` or `~/.cache` — or a workspace that is the home directory —
 * would otherwise let any confined command, and any unconfined single-shot
 * call inside this profile, replace the cached daemon or shim and with it the
 * isolation of every later command. The outer profile re-binds that
 * directory read-only after the writable binds; a nested bwrap cannot gain
 * write access to it again, and the daemon stages or refreshes the cache
 * before the profile starts, never through it.
 *
 * A workspace outside `$HOME` with no grant covering the cache needs nothing:
 * the cache is already read-only under `--ro-bind / /`. The directory is
 * derived from the plugin's own staged paths (it exists by the time the
 * profile is built) rather than from a home probe, so no extra WSL call is
 * made and a custom `daemonPath` outside the cache adds no bind.
 *
 * @param options - the workspace root, the effective grants and the plugin's staged paths.
 * @returns zero or one directory to re-bind read-only.
 */
export function environmentCacheReadonlySubpaths(options) {
    const cache = options.pluginPaths
        .map((path) => (path === undefined ? undefined : ENVIRONMENT_CACHE_RE.exec(path)?.[1]))
        .find((home) => home !== undefined && home.startsWith("/"));
    if (cache === undefined)
        return [];
    const covered = [options.workspaceRoot, ...options.writableRoots].some((root) => root.startsWith("/") && linuxPathContains(`${cache}/.cache/dsh-wsl/environment`, normalizeLinuxPath(root)));
    return covered ? [`${cache}/.cache/dsh-wsl/environment`] : [];
}
/**
 * Create an official `ExecHostTransport` that runs `@deepseek-ai/dsh-exec-host/daemon.js`
 * inside a WSL distro over stdio, wrapped in `bwrap` and (when usable/enabled)
 * a transient systemd user scope with `sessionLimits` and `killGraceMs` escalation.
 *
 * @param options - transport configuration and optional test seams.
 * @returns `ExecHostTransport` ready to pass to `ctx.execHosts.register`.
 */
export function createWslEnvironmentTransport(options) {
    const wslPath = options.wslPath ?? DEFAULT_WSL_PATH;
    const configuredCwd = normalizeWslNativeDirectoryPath(options.cwd, options.distro, "cwd");
    const configuredWorkspaceRoot = normalizeWslNativeDirectoryPath(options.workspaceRoot, options.distro, "workspaceRoot");
    const sandboxMode = options.sandboxMode ?? "workspace-write";
    const sandboxEnabled = options.sandbox !== false;
    const sessionSandbox = options.sessionSandbox ?? "auto";
    const socketIsolation = options.socketIsolation ?? "off";
    const effectiveMaskDrive = options.interopVisibility !== undefined && options.interopVisibility !== "visible";
    const networkIsolation = options.networkIsolation ?? "inherit";
    const providerKillGraceMs = Math.max(0, options.killGraceMs ?? DEFAULT_KILL_GRACE_MS);
    validateDenyReadsConfig(options.denyReads);
    const configuredAllowDevices = validateAllowDevicesConfig(options.allowDevices);
    return {
        async open(context) {
            context.signal.throwIfAborted();
            const { nodeBinary, runtimePrefix } = await prepareWslEnvironmentRuntime(options, context.signal);
            const stageDaemon = options.stageDaemon
                ?? ((signal) => stageEnvironmentDaemon({ distro: options.distro, wslPath, daemonPath: options.daemonPath, signal }));
            const resolveRipgrep = options.resolveRipgrep
                ?? ((signal) => ensureDistroRipgrep({
                    distro: options.distro,
                    wslPath,
                    ripgrepPath: options.ripgrepPath,
                    bootstrap: options.bootstrapRipgrep !== false,
                    source: options.ripgrepSource,
                    signal,
                }));
            context.signal.throwIfAborted();
            const stagedDaemon = await stageDaemon(context.signal);
            context.signal.throwIfAborted();
            const ripgrepBinary = await resolveRipgrep(context.signal).catch(() => undefined);
            context.signal.throwIfAborted();
            const confined = sandboxEnabled && sandboxMode !== "danger-full-access";
            let linuxWorkspaceRoot = "";
            let grantedRoots = [];
            let readonlySubpaths = [];
            let resolvedSocketMasks = options.socketMasks;
            let resolvedDenyMasks = options.denyMasks;
            let effectiveMaskInterop = options.maskInterop === true;
            let resolvedAllowDevices = [];
            if (confined) {
                const checkBwrap = options.checkBwrap
                    ?? ((signal) => bwrapUsable({ wslPath, distro: options.distro, signal }));
                if (!(await checkBwrap(context.signal))) {
                    throw new Error(bwrapFailure(wslPath, options.distro) ?? missingBwrapRemedy(options.distro));
                }
                // Memoize the home probe: the default workspace root and any `~`
                // grant resolve against the same distro home, and each resolution is
                // a `wsl.exe` round trip.
                let homeProbe;
                const getHome = () => homeProbe ??= (options.resolveHome
                    ? options.resolveHome(context.signal)
                    : linuxHomePath(options.distro, { wslPath, signal: context.signal }))
                    .then((resolved) => toLinuxPath(resolved));
                const rawWorkspace = configuredWorkspaceRoot !== undefined
                    ? configuredWorkspaceRoot
                    : configuredCwd !== undefined
                        ? configuredCwd
                        : await getHome();
                linuxWorkspaceRoot = toLinuxPath(rawWorkspace);
                // The grants this distro binds: `~` expanded against the distro home,
                // normalized, and de-nested (a grant inside the workspace, a temp area
                // or another grant is dropped — it adds no permission and a model-made
                // symlink inside it could redirect the bind). The raw configured list
                // never reaches `denyReadsConflict` or `bwrap`.
                const configuredRoots = writableRootsForDistro({ configured: options.writableRoots, configuredByDistro: options.writableRootsByDistro }, options.distro);
                // Only a `~` entry needs the distro home; absolute entries need no probe.
                const needsHome = configuredRoots.some((entry) => entry === "~" || entry.startsWith("~/"));
                const distroHome = needsHome ? await getHome() : "";
                grantedRoots = resolveWritableRoots({
                    configured: options.writableRoots,
                    configuredByDistro: options.writableRootsByDistro,
                    home: distroHome,
                    distro: options.distro,
                    workspaceRoot: linuxWorkspaceRoot,
                });
                if (sandboxMode === "workspace-write") {
                    // Every root that will be bound read-write — the workspace included —
                    // is checked once per process to be an existing physical directory.
                    const roots = [linuxWorkspaceRoot, ...grantedRoots];
                    if (options.checkWorkspaceRoot !== undefined) {
                        for (const root of roots)
                            await options.checkWorkspaceRoot(root, context.signal);
                    }
                    else {
                        await ensureWritableRoots({
                            wslPath,
                            distro: options.distro,
                            roots,
                            signal: context.signal,
                            run: (argv) => runCapture([...wslCommand(wslPath), ...argv.slice(1)]),
                        });
                    }
                }
                if (resolvedSocketMasks === undefined && socketIsolation !== "off") {
                    const socketRun = options.probeSockets ?? ((argv) => runCapture(wslProbeArgv(wslPath, argv)));
                    resolvedSocketMasks = await socketMasksFor({
                        mode: socketIsolation,
                        wslPath,
                        distro: options.distro,
                        run: socketRun,
                        signal: context.signal,
                    });
                }
                if (resolvedDenyMasks === undefined) {
                    if ((options.denyReads?.length ?? 0) > 0) {
                        const denyRun = options.probeDenyReads ?? ((argv) => runCapture(wslProbeArgv(wslPath, argv)));
                        const { masks } = await resolveDenyMasks({
                            entries: options.denyReads ?? [],
                            wslPath,
                            distro: options.distro,
                            run: denyRun,
                            signal: context.signal,
                        });
                        const conflict = denyReadsConflict(masks, [linuxWorkspaceRoot, ...grantedRoots]);
                        if (conflict !== undefined) {
                            throw new Error(`environment-wsl: denyReads conflict — "${conflict}" lies inside a denied path`);
                        }
                        resolvedDenyMasks = masks;
                    }
                    else {
                        resolvedDenyMasks = EMPTY_DENY_MASKS;
                    }
                }
                if (configuredAllowDevices.length > 0) {
                    const deviceRun = options.probeAllowDevices ?? ((argv) => runCapture(wslProbeArgv(wslPath, argv)));
                    const resolution = await resolveAllowedDevices({
                        devices: configuredAllowDevices,
                        wslPath,
                        distro: options.distro,
                        run: deviceRun,
                        signal: context.signal,
                        onDiagnostic: options.onDiagnostic,
                    });
                    resolvedAllowDevices = [...resolution.granted];
                }
                if (sandboxMode === "workspace-write") {
                    const reportDiagnostic = (message) => {
                        try {
                            options.onDiagnostic?.(message);
                        }
                        catch {
                            // Diagnostic sinks must never break daemon startup.
                        }
                    };
                    const rawAutoWorkspaces = options.discoverRegisteredWorkspaces !== undefined
                        ? await options.discoverRegisteredWorkspaces(context.signal)
                        : options.remoteWorkspaceStore !== undefined
                            ? await listRegisteredWslWorkspaces(resolveRemoteWorkspaceStore(options.remoteWorkspaceStore), options.distro)
                            : [];
                    const externalCandidates = deNestExternalRoots(rawAutoWorkspaces, [
                        linuxWorkspaceRoot,
                        "/tmp",
                        "/var/tmp",
                        "/dev/shm",
                        ...grantedRoots,
                    ]);
                    const safeCandidates = [];
                    for (const candidate of externalCandidates) {
                        const conflict = denyReadsConflict(resolvedDenyMasks ?? EMPTY_DENY_MASKS, [candidate]);
                        if (conflict !== undefined) {
                            reportDiagnostic(`dsh-plugin-wsl-env: registered workspace "${candidate}" skipped for outer bwrap in distro "${options.distro}" (conflicts with denyReads); the daemon continues without it`);
                            continue;
                        }
                        safeCandidates.push(candidate);
                    }
                    if (safeCandidates.length > 0) {
                        const autoRun = options.probeAutoWorkspaceRoots ?? ((argv) => runCapture(wslProbeArgv(wslPath, argv)));
                        const verifiedAutoRoots = await filterPhysicalWritableDirs({
                            wslPath,
                            distro: options.distro,
                            roots: safeCandidates,
                            signal: context.signal,
                            run: autoRun,
                            onSkipped: ({ root, reason, target, detail }) => {
                                const extra = target !== undefined ? ` -> ${target}` : (detail !== undefined ? `: ${detail.slice(0, 200)}` : "");
                                reportDiagnostic(`dsh-plugin-wsl-env: registered workspace "${root}" skipped for outer bwrap in distro "${options.distro}" (${reason}${extra}); the daemon continues without it`);
                            },
                        });
                        if (verifiedAutoRoots.length > 0) {
                            grantedRoots = [...grantedRoots, ...verifiedAutoRoots];
                        }
                    }
                    readonlySubpaths = resolveReadonlySubpaths(options.readonlySubpaths, [linuxWorkspaceRoot, ...grantedRoots]);
                }
            }
            // An explicit `maskInterop` wins; otherwise the interop mask follows
            // the probe's list (strict lists `/run/WSL` only when it exists).
            if (options.maskInterop === undefined && resolvedSocketMasks !== undefined) {
                effectiveMaskInterop = masksInterop(resolvedSocketMasks);
            }
            if (confined) {
                rememberWslLspConfinement(wslPath, options.distro, {
                    wslPath,
                    sandbox: sandboxEnabled,
                    interopVisibility: options.interopVisibility,
                    networkIsolation: options.networkIsolation,
                    socketIsolation,
                    denyReads: options.denyReads,
                }, {
                    maskWindowsDrive: effectiveMaskDrive,
                    unshareNet: options.networkIsolation === "none",
                    denyMasks: resolvedDenyMasks ?? EMPTY_DENY_MASKS,
                    socketMasks: resolvedSocketMasks ?? [],
                    maskInterop: effectiveMaskInterop,
                });
            }
            let useScope = false;
            if (sessionSandbox !== false) {
                const runProbe = options.probeScope ?? ((argv) => runCapture(argv, context.signal));
                const problem = await probeSessionRuntime({ wslPath, distro: options.distro, run: runProbe });
                if (problem === null) {
                    useScope = true;
                }
                else if (sessionSandbox === true) {
                    throw new Error(problem);
                }
            }
            const token = (options.token ?? (() => randomUUID().replace(/-/gu, "").slice(0, 12)))();
            const unit = useScope ? sessionScopeUnit(options.distro, token) : undefined;
            const bwrapShimDir = unit === undefined
                ? undefined
                : (await (options.stageBwrapShim
                    ?? ((signal) => stageBwrapShim({ distro: options.distro, wslPath, signal })))(context.signal)).trim();
            if (bwrapShimDir !== undefined && bwrapShimDir.length === 0) {
                throw new Error("environment-wsl: the bwrap scope shim directory is empty");
            }
            const distroArgv = [];
            if (unit !== undefined) {
                distroArgv.push(...sessionScopePrefix(unit, options.sessionLimits));
            }
            if (confined) {
                distroArgv.push(...bwrapArgvPrefix({ mode: sandboxMode, workspaceRoot: linuxWorkspaceRoot }, {
                    realTmp: true,
                    pidNamespace: unit === undefined,
                    maskWindowsDrive: effectiveMaskDrive,
                    writableRoots: grantedRoots,
                    // The operator's read-only subpaths, then the plugin's own
                    // environment cache whenever a writable bind covers it — skipped
                    // when the operator already shadows the same area.
                    readonlySubpaths: [
                        ...readonlySubpaths,
                        ...environmentCacheReadonlySubpaths({ workspaceRoot: linuxWorkspaceRoot, writableRoots: grantedRoots, pluginPaths: [stagedDaemon, bwrapShimDir] })
                            .filter((cacheSub) => !readonlySubpaths.some((root) => linuxPathContains(cacheSub, root) || linuxPathContains(root, cacheSub))),
                    ],
                    socketMasks: resolvedSocketMasks,
                    maskInterop: effectiveMaskInterop,
                    denyMasks: resolvedDenyMasks,
                    unshareNet: networkIsolation === "none",
                    allowDevices: resolvedAllowDevices,
                }));
            }
            const daemonArgv = [
                ...runtimePrefix,
                nodeBinary,
                stagedDaemon,
                "serve",
                "--stdio",
                ...(ripgrepBinary !== undefined && ripgrepBinary.length > 0 ? ["--ripgrep", ripgrepBinary] : []),
            ];
            if (bwrapShimDir === undefined) {
                distroArgv.push(...daemonArgv);
            }
            else {
                // The inner official bwrap runner must not create a PID namespace
                // inside the persistent scope: systemd's user manager rejects its
                // local-transport authentication there. The scope cgroup owns cleanup.
                distroArgv.push("sh", "-c", 'PATH="$1:$PATH"; export PATH; shift; exec "$@"', "dsh-wsl-scope", bwrapShimDir, ...daemonArgv);
            }
            const [cmd, ...cmdPrefix] = wslCommand(wslPath);
            if (cmd === undefined)
                throw new Error("environment-wsl: missing wsl executable");
            const hostArgs = [...cmdPrefix];
            if (options.distro.length > 0)
                hostArgs.push("-d", options.distro);
            if (configuredCwd !== undefined)
                hostArgs.push("--cd", configuredCwd);
            hostArgs.push("--exec", ...distroArgv);
            context.signal.throwIfAborted();
            let scopeStopped = false;
            const stopScopeFn = options.stopScope ?? defaultStopScope;
            const stopScopeOnce = () => {
                if (unit === undefined || scopeStopped)
                    return;
                scopeStopped = true;
                try {
                    stopScopeFn({ wslPath, distro: options.distro, unit });
                }
                catch {
                    // Scope stop is best-effort cleanup and must not mask teardown.
                }
            };
            const spawnFn = options.spawnProcess ?? ((executable, args) => spawn(executable, [...args], {
                stdio: ["pipe", "pipe", "pipe"],
                windowsHide: true,
                env: pinnedWindowsEnv(process.env),
            }));
            const child = spawnFn(cmd, hostArgs);
            if (child.stdout === null || child.stdin === null || child.stderr === null) {
                stopScopeOnce();
                try {
                    child.stdin?.end();
                }
                catch {
                    // Stream may already be destroyed.
                }
                try {
                    child.kill("SIGTERM");
                }
                catch {
                    // Process may have already exited.
                }
                throw new Error("environment-wsl: daemon child started without stdio pipes");
            }
            // Keep the LAST STDERR_CAP_BYTES: crash stack traces live at the tail,
            // after Node's startup/runtime diagnostics.
            let stderrTail = Buffer.alloc(0);
            child.stderr.on("data", (chunk) => {
                const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk));
                stderrTail = Buffer.concat([stderrTail, bytes]);
                if (stderrTail.length > STDERR_CAP_BYTES) {
                    stderrTail = stderrTail.subarray(stderrTail.length - STDERR_CAP_BYTES);
                }
            });
            let closed = false;
            let settled = false;
            let graceTimer;
            let killTimer;
            let lastExitCode = null;
            let lastExitSignal = null;
            let resolveEnded = () => { };
            const ended = new Promise((resolve) => {
                resolveEnded = resolve;
            });
            // Settle on `close` (stdio fully drained), never on `exit`: crash output
            // written after `exit` still arrives before `close`.
            const finish = (error) => {
                if (settled)
                    return;
                settled = true;
                if (graceTimer !== undefined) {
                    clearTimeout(graceTimer);
                    graceTimer = undefined;
                }
                if (killTimer !== undefined) {
                    clearTimeout(killTimer);
                    killTimer = undefined;
                }
                resolveEnded(error);
            };
            child.on("error", (error) => {
                stopScopeOnce();
                finish(error instanceof Error ? error : new Error(String(error)));
            });
            child.on("exit", (code, signalName) => {
                lastExitCode = code;
                lastExitSignal = signalName;
            });
            child.on("close", (code, signalName) => {
                const exitCode = code ?? lastExitCode;
                const exitSignal = signalName ?? lastExitSignal;
                const tail = stderrTail.toString("utf8").trim().slice(-STDERR_CAP_BYTES);
                const why = exitSignal ?? `code ${String(exitCode)}`;
                finish(new Error(`environment-wsl daemon exited with ${why}${tail.length > 0 ? `: ${tail}` : ""}`));
            });
            const close = () => {
                if (closed || settled)
                    return;
                closed = true;
                try {
                    child.stdin?.end();
                }
                catch {
                    // Stream may already be destroyed.
                }
                const requestedGrace = (Number.isFinite(context.killGraceMs) ? context.killGraceMs : 0) + providerKillGraceMs;
                const graceMs = Math.min(MAX_NODE_TIMEOUT_MS, Math.max(MIN_KILL_GRACE_MS, requestedGrace));
                // Give the daemon `graceMs` to shut down on stdin EOF. Only if it is
                // still running then do we send SIGTERM (and stop its scope), then
                // escalate to SIGKILL after one more grace window.
                if (settled)
                    return;
                graceTimer = setTimeout(() => {
                    graceTimer = undefined;
                    if (settled)
                        return;
                    try {
                        child.kill("SIGTERM");
                    }
                    catch {
                        // Process may have already exited.
                    }
                    stopScopeOnce();
                    if (settled)
                        return;
                    killTimer = setTimeout(() => {
                        killTimer = undefined;
                        if (settled)
                            return;
                        try {
                            child.kill("SIGKILL");
                        }
                        catch {
                            // Process may have already exited.
                        }
                    }, graceMs);
                    killTimer.unref?.();
                }, graceMs);
                graceTimer.unref?.();
            };
            const channel = {
                input: child.stdout,
                output: child.stdin,
                security: { kind: "authenticated-transport" },
                ended,
                close,
            };
            if (options.onChannelOpen !== undefined) {
                try {
                    options.onChannelOpen({
                        channel,
                        distro: options.distro,
                        confined,
                        sandboxMode,
                        workspaceRoot: linuxWorkspaceRoot,
                        boundRoots: confined && sandboxMode === "workspace-write"
                            ? [linuxWorkspaceRoot, "/tmp", "/var/tmp", "/dev/shm", ...grantedRoots]
                            : [],
                    });
                }
                catch {
                    // Observer failures must never break daemon startup.
                }
            }
            return channel;
        },
    };
}
