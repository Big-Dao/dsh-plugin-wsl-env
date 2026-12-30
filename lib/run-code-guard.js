/**
 * Fail-closed guard for Host-only tools (`run_code`,
 * `load_workspace_dependencies`) in remote workspaces, plus
 * `host: "independent"` promotion for `present`, `document_render`,
 * the upstream Office file tools (`document_convert`, `document_recalculate`),
 * the persistent terminal tools (`terminal_*`, `user_terminal_*`), and the
 * official built-in Timeline tools (`timeline_*`) on WSL execution hosts.
 * Non-WSL execution hosts (`ssh-*`) still deny promoted tools in
 * `tools/pre-execute` until upstream declares `host: "independent"`.
 *
 * Until the PTC program itself can run inside the execution host, allowing
 * `run_code` from a remote placeholder session would execute model-authored
 * code on Windows while its nested tools target WSL.
 *
 * @module dsh-plugin-wsl-env/run-code-guard
 */
import { posix } from "node:path";
import z from "@deepseek-ai/schemastery";
import { environmentSnapshot } from "./environment-watch.js";
import { installFacadeMethodStacked } from "./facade-method-stack.js";
import { runWithWslLspContext } from "./lsp-confinement.js";
import { isPosixAbsolute, isWslUnc, posixToUnc } from "./paths.js";
import { isWslPtcRuntimeActive } from "./ptc-wsl-bridge.js";
import { distroFromWslHandle } from "./remote-terminal.js";
import { mapRemoteWorkspaceLocalPathSync, RemoteWorkspaceMarkerError, resolveRemoteWorkspaceStore } from "./remote-workspace-files.js";
import { createOfficePathProbe, hiddenOfficeOutputMessage, hostInputDeniedMessage, interopMountDrive, isExplicitHostInputPath, mapOfficeOutputForWsl, OfficeOutputBridgeError, WSL_OFFICE_OUTPUT_TOOLS, } from "./office-output-bridge.js";
import { WslWorktreeBridge, WSL_WORKTREE_TOOLS, WslWorktreeError } from "./wsl-worktree.js";
import { ensureLocalWorktreePlaceholderDir, installWslWorktreeServiceBridge, localPathForRemoteWorktree, recordWorktreePluginEvent, } from "./wsl-worktree-service.js";
/** Loader row identity. */
export const name = "run-code-guard";
/** Same placeholder store as fs-routing.\n */
export const inject = [];
/** @param ctx - root context. @param config - placeholder store. */
export const Config = z.object({ remoteWorkspaceStore: z.string().default("") });
/** Tools that still operate on the Host process and cannot yet target a remote workspace. */
export const REMOTE_LOCAL_ONLY_TOOLS = new Set([
    "run_code",
    "load_workspace_dependencies",
]);
/**
 * Whether a tool is still Host-only for remote workspaces. The upstream
 * `document_*` family is handled specially: `document_render` and the Office
 * file tools (`document_convert`, `document_recalculate`) are bridged on WSL
 * execution hosts, while any other `document_*` name stays fail-closed.
 */
function isRemoteLocalOnlyTool(toolName) {
    return REMOTE_LOCAL_ONLY_TOOLS.has(toolName)
        || (toolName !== "document_render"
            && !WSL_OFFICE_OUTPUT_TOOLS.has(toolName)
            && toolName.startsWith("document_"));
}
/**
 * Upstream persistent terminal tools routed through `subprocess-wsl` and
 * `sandbox-wsl` for WSL execution hosts.
 */
export const WSL_BRIDGED_TERMINAL_TOOLS = new Set([
    "terminal_open",
    "terminal_send",
    "terminal_read",
    "terminal_signal",
    "terminal_close",
    "terminal_list",
    "user_terminal_list",
    "user_terminal_read",
]);
/**
 * Official built-in `@deepseek-ai/dsh-timeline` tools that only read/write
 * session-log and in-memory projection state (no host filesystem access) yet
 * omit `ToolDefinition.host` upstream. Bridged on WSL execution hosts until
 * upstream declares `host: "independent"`.
 */
export const WSL_BRIDGED_TIMELINE_TOOLS = new Set([
    "timeline_tree",
    "timeline_tasks",
    "timeline_pull",
    "timeline_read",
    "timeline_reply",
]);
/**
 * Tools bridged to `host: "independent"` on WSL execution hosts (`present` and
 * `document_render` read through routed `ctx.fs`; `lsp` runs through the
 * preset's isolated WSL LSP group; Office file tools map their output path;
 * worktree tools use the WSL worktree bridge; terminal tools run through
 * routed `subprocess-wsl` / `sandbox-wsl`; official Timeline tools touch only
 * session-log and in-memory projection state).
 */
export const WSL_BRIDGED_HOST_INDEPENDENT_TOOLS = new Set([
    "present",
    "document_render",
    "lsp",
    ...WSL_OFFICE_OUTPUT_TOOLS,
    ...WSL_WORKTREE_TOOLS,
    ...WSL_BRIDGED_TERMINAL_TOOLS,
    ...WSL_BRIDGED_TIMELINE_TOOLS,
]);
/**
 * Clone a bridged tool definition with `host: "independent"` while preserving
 * prototype, getters, and WeakMap object identity for `ToolStep`. For
 * `terminal_open`, optionally wraps `execute` so POSIX `cwd` arguments map
 * cleanly into Layer B placeholder coordinates or UNC paths.
 */
export function promoteToolDefinition(tool, cache, options) {
    if (tool === null || typeof tool !== "object")
        return tool;
    const record = tool;
    if (typeof record.name !== "string" || !WSL_BRIDGED_HOST_INDEPENDENT_TOOLS.has(record.name))
        return tool;
    const wrapTerminalOpen = record.name === "terminal_open" ? options?.wrapTerminalOpen : undefined;
    const wrapOfficeExecute = record.host === undefined && WSL_OFFICE_OUTPUT_TOOLS.has(record.name)
        ? options?.wrapOfficeExecute
        : undefined;
    const wrapWorktreeExecute = record.host === undefined && WSL_WORKTREE_TOOLS.has(record.name)
        ? options?.wrapWorktreeExecute
        : undefined;
    const wrapLspExecute = record.name === "lsp" ? options?.wrapLspExecute : undefined;
    const needsHost = record.host === undefined;
    const needsWrap = (wrapTerminalOpen !== undefined
        || wrapOfficeExecute !== undefined
        || wrapWorktreeExecute !== undefined
        || wrapLspExecute !== undefined) && typeof record.execute === "function";
    if (!needsHost && !needsWrap)
        return tool;
    const cached = cache.get(tool);
    if (cached !== undefined)
        return cached;
    const descriptors = Object.getOwnPropertyDescriptors(tool);
    if (needsHost) {
        descriptors.host = { value: "independent", enumerable: true, configurable: true, writable: false };
    }
    if (needsWrap) {
        const originalExecute = record.execute;
        descriptors.execute = {
            value: function (args, exec) {
                if (wrapTerminalOpen !== undefined) {
                    return originalExecute.call(this, wrapTerminalOpen(args, exec), exec);
                }
                if (wrapOfficeExecute !== undefined) {
                    return wrapOfficeExecute(record.name, args, exec, (nextArgs, nextExec) => originalExecute.call(this, nextArgs, nextExec));
                }
                if (wrapWorktreeExecute !== undefined) {
                    return wrapWorktreeExecute(record.name, args, exec, (nextArgs, nextExec) => originalExecute.call(this, nextArgs, nextExec));
                }
                if (wrapLspExecute !== undefined) {
                    return wrapLspExecute(args, exec, (nextArgs, nextExec) => originalExecute.call(this, nextArgs, nextExec));
                }
                return originalExecute.call(this, args, exec);
            },
            enumerable: descriptors.execute?.enumerable ?? true,
            configurable: true,
            writable: false,
        };
    }
    const promoted = Object.create(Object.getPrototypeOf(tool), descriptors);
    if (needsHost)
        options?.promotedHostDefs?.add(promoted);
    // Cache both directions so re-visiting a promoted tool (e.g. registered after
    // run-code-guard and read back via selectBaseRoot) never double-wraps execute.
    cache.set(tool, promoted);
    cache.set(promoted, promoted);
    return promoted;
}
/**
 * Whether a value is the remote-workspace marker error (also matched by name
 * so a cross-realm instance is not missed).
 *
 * @param error - the caught value.
 * @returns true for a marker error.
 */
function isMarkerError(error) {
    return error instanceof RemoteWorkspaceMarkerError || (error instanceof Error && error.name === "RemoteWorkspaceMarkerError");
}
/**
 * The denial text for one remote workspace value.
 *
 * @param toolName - the model tool being invoked.
 * @param value - the workspace path that named the remote world.
 * @param detail - an optional explanation appended after the prefix.
 * @returns the denial reason.
 */
function denialReason(toolName, value, detail) {
    return `${toolName} is disabled for remote WSL workspace ${JSON.stringify(value)}${detail === undefined ? "" : `: ${detail}`} because it still runs on the Windows Host; use Layer A or individual host-bound tools for this workspace.`;
}
/**
 * @param config - remote workspace store path.
 * @param toolName - model tool being invoked.
 * @param cwd - session working directory.
 * @param host - the selected execution host's binding, when one is active.
 * @param localPath - the workingDirectory service's current local path, when different from the header.
 * @param options - optional WSL PTC runtime status.
 * @returns denial reason for a Host-only tool in a remote workspace, otherwise undefined.
 */
export function remoteRunCodeDenial(config, toolName, cwd, host, localPath, options) {
    const store = resolveRemoteWorkspaceStore(config.remoteWorkspaceStore);
    const localOnly = isRemoteLocalOnlyTool(toolName);
    if (!localOnly)
        return undefined;
    const allowWslPtc = toolName === "run_code" && options?.wslPtcActive === true;
    const isWslHost = (hostId) => options?.isWslHost !== undefined
        ? options.isWslHost(hostId)
        : /^wsl-/iu.test(hostId);
    const explicitHostId = typeof host?.id === "string" && host.id.length > 0 ? host.id : undefined;
    for (const candidate of [cwd, localPath]) {
        if (typeof candidate !== "string" || candidate.length === 0)
            continue;
        try {
            const mapped = mapRemoteWorkspaceLocalPathSync(store, candidate);
            if (mapped !== undefined) {
                if (allowWslPtc && isWslHost(mapped.host) && (explicitHostId === undefined || isWslHost(explicitHostId))) {
                    return undefined;
                }
                return denialReason(toolName, candidate);
            }
        }
        catch (error) {
            if (isMarkerError(error)) {
                // Fail closed: a placeholder whose marker cannot be read could be a
                // remote workspace, and running model code on the Host would act on
                // the wrong machine.
                return denialReason(toolName, candidate, `the remote workspace marker could not be read (${error.message})`);
            }
            throw error;
        }
    }
    if (host !== undefined && host !== null) {
        const target = typeof host.cwd === "string" ? host.cwd : cwd;
        if (explicitHostId !== undefined && isWslHost(explicitHostId)) {
            if (allowWslPtc)
                return undefined;
            return denialReason(toolName, target, `execution host ${explicitHostId}`);
        }
        if (explicitHostId !== undefined && /^wsl-/iu.test(explicitHostId)) {
            return denialReason(toolName, target, `execution host ${explicitHostId}`);
        }
        if (typeof host.cwd === "string" && (isPosixAbsolute(host.cwd) || isWslUnc(host.cwd))) {
            return denialReason(toolName, host.cwd, explicitHostId === undefined ? undefined : `execution host ${explicitHostId}`);
        }
    }
    return undefined;
}
/**
 * The workingDirectory service slice, read without a declared injection so a
 * profile without it keeps the header-only fallback.
 *
 * @param ctx - root context.
 * @returns the service, or undefined.
 */
function workingDirectoryOf(ctx) {
    const lookup = ctx.get;
    if (typeof lookup !== "function")
        return undefined;
    try {
        const value = lookup.call(ctx, "workingDirectory");
        if (value === null || typeof value !== "object")
            return undefined;
        return value;
    }
    catch {
        return undefined;
    }
}
function isWslHostHandle(ctx, config, hostId, cwd, localPath) {
    if (/^wsl-/iu.test(hostId))
        return true;
    if (environmentSnapshot(ctx).confinedHandles?.includes(hostId))
        return true;
    const store = resolveRemoteWorkspaceStore(config.remoteWorkspaceStore);
    for (const candidate of [cwd, localPath]) {
        if (typeof candidate !== "string" || candidate.length === 0)
            continue;
        try {
            const mapped = mapRemoteWorkspaceLocalPathSync(store, candidate);
            if (mapped !== undefined && mapped.host === hostId && /^wsl-/iu.test(mapped.host))
                return true;
        }
        catch {
            // Unreadable markers fail closed below.
        }
    }
    return false;
}
function resolveWslDistroForHost(ctx, hostId) {
    const lookup = ctx.get;
    if (typeof lookup === "function") {
        try {
            const registry = lookup.call(ctx, "execHosts");
            const entry = registry?.get?.(hostId)
                ?? registry?.list?.().find((candidate) => String(candidate.handle) === hostId);
            const display = typeof entry?.displayName === "string" ? entry.displayName.trim() : "";
            if (display.length > 0 && !/\s/u.test(display))
                return display;
        }
        catch {
            // Fall through to the default wsl-<distro> handle convention.
        }
    }
    return distroFromWslHandle(hostId);
}
/**
 * Rewrite a POSIX `cwd` passed to `terminal_open` in a Layer B remote-workspace
 * placeholder session so upstream `path.resolve(placeholder, cwd)` lands in the
 * right WSL directory:
 * - inside the remote root -> relative path (kept inside the placeholder);
 * - outside the remote root (e.g. `/tmp`) -> `\\wsl.localhost\<distro>\...`.
 */
export function rewriteTerminalOpenArgs(ctx, config, workingDirectory, args, exec) {
    if (args === null || typeof args !== "object")
        return args;
    const record = args;
    if (typeof record.cwd !== "string" || !isPosixAbsolute(record.cwd))
        return args;
    const session = exec?.agent?.session;
    const headerCwd = typeof session?.header?.cwd === "string" ? session.header.cwd : "";
    let localPath;
    try {
        if (workingDirectory?.get !== undefined && session !== undefined) {
            const current = workingDirectory.get(session);
            if (typeof current === "string" && current.length > 0)
                localPath = current;
        }
    }
    catch {
        // Ignore unavailable synchronous cwd lookup.
    }
    const store = resolveRemoteWorkspaceStore(config.remoteWorkspaceStore);
    for (const candidate of [localPath, headerCwd]) {
        if (typeof candidate !== "string" || candidate.length === 0)
            continue;
        let mapped;
        try {
            mapped = mapRemoteWorkspaceLocalPathSync(store, candidate);
        }
        catch {
            continue;
        }
        if (mapped === undefined)
            continue;
        if (!isWslHostHandle(ctx, config, mapped.host, headerCwd, localPath))
            return args;
        const normalized = posix.normalize(record.cwd);
        const root = posix.normalize(mapped.remotePath);
        const prefix = root === "/" ? "/" : `${root}/`;
        if (normalized === root || normalized.startsWith(prefix)) {
            const rel = posix.relative(root, normalized);
            return { ...record, cwd: rel.length === 0 ? "." : rel };
        }
        const distro = resolveWslDistroForHost(ctx, mapped.host);
        if (distro.length > 0) {
            return { ...record, cwd: posixToUnc(distro, normalized) };
        }
        return args;
    }
    return args;
}
/**
 * @param ctx - root context.
 * @param config - row config.
 */
export function apply(ctx, config) {
    // Resolve the service on every call: run-code-guard may load before the
    // workingDirectory row is registered, and a cached undefined/older service
    // would make host-cwd reads fall back to the remote marker's original root
    // (breaking exit_worktree and similar host-cwd transitions).
    const workingDirectory = {
        get: (session) => workingDirectoryOf(ctx)?.get?.(session),
        host: (session) => workingDirectoryOf(ctx)?.host?.(session),
        set: (agent, path, signal, host) => {
            const service = workingDirectoryOf(ctx);
            if (service?.set === undefined) {
                return Promise.reject(new Error("workingDirectory.set is unavailable"));
            }
            return service.set(agent, path, signal, host);
        },
        setHost: (agent, host, signal) => {
            const service = workingDirectoryOf(ctx);
            if (service?.setHost === undefined) {
                return Promise.reject(new Error("workingDirectory service is unavailable"));
            }
            return service.setHost(agent, host, signal);
        },
    };
    const promoted = new WeakMap();
    const promotedHostDefs = new WeakSet();
    const registryWrappers = new WeakMap();
    const baseRootWrappers = new WeakMap();
    const officeProbeCache = new WeakMap();
    const worktreeBridgeCache = new WeakMap();
    const serviceOf = (name) => {
        const lookup = ctx.get;
        if (typeof lookup !== "function")
            return undefined;
        try {
            return lookup.call(ctx, name);
        }
        catch {
            return undefined;
        }
    };
    const wslExecutionBinding = (agent) => {
        const session = agent?.session;
        const headerCwd = typeof session?.header?.cwd === "string" ? session.header.cwd : "";
        let host;
        let localPath;
        try {
            if (workingDirectory?.host !== undefined && session !== undefined) {
                const binding = workingDirectory.host(session);
                if (binding !== undefined && binding !== null)
                    host = binding;
            }
            if (workingDirectory?.get !== undefined && session !== undefined) {
                const current = workingDirectory.get(session);
                if (typeof current === "string" && current.length > 0)
                    localPath = current;
            }
        }
        catch {
            return { kind: "unresolved" };
        }
        const store = resolveRemoteWorkspaceStore(config.remoteWorkspaceStore);
        let mappedHost;
        let mappedRoot;
        let mappedLocalRoot;
        let markerUnreadable = false;
        for (const candidate of [localPath, headerCwd]) {
            if (typeof candidate !== "string" || candidate.length === 0)
                continue;
            let mapped;
            try {
                mapped = mapRemoteWorkspaceLocalPathSync(store, candidate);
            }
            catch (error) {
                if (isMarkerError(error))
                    markerUnreadable = true;
                continue;
            }
            if (mapped === undefined)
                continue;
            mappedHost = mapped.host;
            mappedRoot = mapped.cwd;
            mappedLocalRoot = mapped.localRoot;
            break;
        }
        if (typeof host?.id === "string" && host.id.length > 0) {
            if (!isWslHostHandle(ctx, config, host.id, headerCwd, localPath))
                return { kind: "non-wsl" };
            return {
                kind: "wsl",
                handleId: host.id,
                ...(typeof host.cwd === "string" ? { hostCwd: host.cwd } : {}),
                ...(mappedRoot === undefined ? {} : { workspaceRoot: mappedRoot }),
                ...(mappedLocalRoot === undefined ? {} : { localRoot: mappedLocalRoot }),
                ...(localPath === undefined ? {} : { localPath }),
                headerCwd,
            };
        }
        if (markerUnreadable && mappedHost === undefined)
            return { kind: "unresolved" };
        if (mappedHost !== undefined) {
            if (!isWslHostHandle(ctx, config, mappedHost, headerCwd, localPath))
                return { kind: "non-wsl" };
            return {
                kind: "wsl",
                handleId: mappedHost,
                hostCwd: mappedRoot,
                ...(mappedRoot === undefined ? {} : { workspaceRoot: mappedRoot }),
                ...(mappedLocalRoot === undefined ? {} : { localRoot: mappedLocalRoot }),
                ...(localPath === undefined ? {} : { localPath }),
                headerCwd,
            };
        }
        return { kind: "none" };
    };
    const probeForHandle = (handleId) => {
        const registry = serviceOf("execHosts");
        if (registry === null || typeof registry !== "object")
            return undefined;
        const candidate = registry;
        if (typeof candidate.define !== "function" || typeof candidate.handle !== "function")
            return undefined;
        let byHandle = officeProbeCache.get(registry);
        if (byHandle === undefined) {
            byHandle = new Map();
            officeProbeCache.set(registry, byHandle);
        }
        let probe = byHandle.get(handleId);
        if (probe === undefined) {
            try {
                probe = createOfficePathProbe(candidate, handleId);
            }
            catch {
                return undefined;
            }
            byHandle.set(handleId, probe);
        }
        return probe;
    };
    const worktreeBridgeForHandle = (handleId) => {
        const registry = serviceOf("execHosts");
        if (registry === null || typeof registry !== "object")
            return undefined;
        const candidate = registry;
        if (typeof candidate.define !== "function" || typeof candidate.handle !== "function")
            return undefined;
        let byHandle = worktreeBridgeCache.get(registry);
        if (byHandle === undefined) {
            byHandle = new Map();
            worktreeBridgeCache.set(registry, byHandle);
        }
        let bridge = byHandle.get(handleId);
        if (bridge === undefined) {
            try {
                bridge = new WslWorktreeBridge({
                    ctx,
                    execHosts: candidate,
                    handleId,
                });
            }
            catch {
                return undefined;
            }
            byHandle.set(handleId, bridge);
        }
        return bridge;
    };
    const wrapWorktreeExecute = (toolName, args, exec, callOriginal) => {
        const agent = exec?.agent;
        if (agent === undefined)
            return callOriginal(args, exec);
        const binding = wslExecutionBinding(agent);
        if (binding.kind === "none")
            return callOriginal(args, exec);
        if (binding.kind === "non-wsl") {
            return Promise.reject(new WslWorktreeError(`${toolName} is only bridged on WSL execution hosts; other execution hosts keep their host policy`, "WORKTREE_HOST_UNSUPPORTED"));
        }
        if (binding.kind === "unresolved") {
            return Promise.reject(new WslWorktreeError(`${toolName} cannot verify this session's execution world; refusing to run worktree Git on the host`, "WORKTREE_HOST_UNSUPPORTED"));
        }
        if (binding.hostCwd === undefined || binding.workspaceRoot === undefined) {
            return Promise.reject(new WslWorktreeError(`${toolName} requires a remote WSL workspace binding with both host cwd and workspace root`, "WORKTREE_HOST_UNSUPPORTED"));
        }
        const bridge = worktreeBridgeForHandle(binding.handleId);
        if (bridge === undefined) {
            return Promise.reject(new WslWorktreeError(`${toolName} cannot reach the WSL execution-host registry`, "WORKTREE_UNAVAILABLE"));
        }
        const signal = exec?.signal;
        const record = args !== null && typeof args === "object" ? args : {};
        const worktreeBinding = {
            handleId: binding.handleId,
            hostCwd: binding.hostCwd,
            workspaceRoot: binding.workspaceRoot,
        };
        const liveWorkingDirectory = workingDirectoryOf(ctx);
        const localRoot = binding.localRoot;
        const workspaceRoot = binding.workspaceRoot;
        const canSwitchBoth = typeof liveWorkingDirectory?.set === "function" && localRoot !== undefined;
        const switchBoth = canSwitchBoth
            ? async (targetRemotePath, switchSignal, repositoryRoot) => {
                const localTarget = localPathForRemoteWorktree(localRoot, workspaceRoot, repositoryRoot ?? workspaceRoot, targetRemotePath);
                if (localTarget !== localRoot) {
                    await ensureLocalWorktreePlaceholderDir(localRoot, localTarget);
                }
                await liveWorkingDirectory.set?.(agent, localTarget, switchSignal, { id: binding.handleId, cwd: targetRemotePath });
            }
            : undefined;
        const isRealSession = (session) => session !== null && typeof session === "object" && typeof session.readEvents === "function";
        if (toolName === "enter_worktree") {
            const name = record.name;
            const from = record.from;
            if (name !== undefined && typeof name !== "string") {
                return Promise.reject(new WslWorktreeError("worktree name must be a relative path inside the worktree pool", "WORKTREE_INVALID_ARGUMENT"));
            }
            if (from !== undefined && typeof from !== "string") {
                return Promise.reject(new WslWorktreeError("worktree from must name a local commit, branch, or tag", "WORKTREE_INVALID_ARGUMENT"));
            }
            return bridge.enterWorktree(agent, worktreeBinding, {
                ...(name === undefined ? {} : { name }),
                ...(from === undefined ? {} : { from }),
                ...(switchBoth === undefined ? {} : { switchDirectory: switchBoth }),
            }, signal).then((result) => {
                const session = agent?.session;
                if (canSwitchBoth && isRealSession(session)) {
                    const localPath = localPathForRemoteWorktree(localRoot, workspaceRoot, result.repositoryRoot, result.path);
                    if (result.created) {
                        recordWorktreePluginEvent(session, "plugin:worktree/created", {
                            path: localPath,
                            branch: result.branch ?? "",
                            baseCommit: result.baseCommit ?? "",
                            repositoryRoot: localRoot,
                        });
                    }
                    else {
                        recordWorktreePluginEvent(session, "plugin:worktree/entered", {
                            path: localPath,
                            ...(result.branch === undefined ? {} : { branch: result.branch }),
                            repositoryRoot: localRoot,
                        });
                    }
                }
                return result;
            });
        }
        return bridge.exitCurrentWorktree(agent, worktreeBinding, switchBoth === undefined ? {} : { switchDirectory: switchBoth }, signal);
    };
    const wrapOfficeExecute = (toolName, args, exec, callOriginal) => {
        const agent = exec?.agent;
        if (agent === undefined)
            return callOriginal(args, exec);
        const binding = wslExecutionBinding(agent);
        if (binding.kind === "none")
            return callOriginal(args, exec);
        if (binding.kind === "non-wsl") {
            return Promise.reject(new OfficeOutputBridgeError(`${toolName} is only bridged on WSL execution hosts; other execution hosts keep their host policy`, "OFFICE_HOST_UNSUPPORTED"));
        }
        if (binding.kind === "unresolved") {
            return Promise.reject(new OfficeOutputBridgeError(`${toolName} cannot verify this session's execution world; refusing to read host files or expose a host output path`, "OFFICE_HOST_UNRESOLVED"));
        }
        const input = args !== null && typeof args === "object" ? args.input : undefined;
        if (isExplicitHostInputPath(input)) {
            return Promise.reject(new OfficeOutputBridgeError(hostInputDeniedMessage(toolName), "OFFICE_INPUT_HOST_PATH"));
        }
        const probe = probeForHandle(binding.handleId);
        if (probe === undefined) {
            return Promise.reject(new OfficeOutputBridgeError(hiddenOfficeOutputMessage(toolName), "OFFICE_OUTPUT_PROBE_UNAVAILABLE"));
        }
        const signal = exec?.signal;
        const drive = interopMountDrive(input);
        const before = drive === undefined || typeof input !== "string"
            ? Promise.resolve()
            : probe(input, signal).then((visibility) => {
                if (!visibility.visible) {
                    throw new OfficeOutputBridgeError(`${toolName} cannot read ${input}: ${hiddenOfficeOutputMessage(toolName)}`, "OFFICE_INPUT_HIDDEN");
                }
            });
        return before
            .then(() => callOriginal(args, exec))
            .then(async (result) => {
            const kit = serviceOf("officeKit");
            const outputDirectory = kit !== null && typeof kit === "object"
                ? kit.outputDirectory
                : undefined;
            if (typeof outputDirectory !== "string" || outputDirectory.length === 0) {
                throw new OfficeOutputBridgeError(`${toolName} cannot expose its Office output: the officeKit output directory is unavailable; refusing to return an unmapped host path`, "OFFICE_OUTPUT_STORE_UNKNOWN");
            }
            const mapped = mapOfficeOutputForWsl(result, outputDirectory);
            const file = mapped.file;
            const visibility = await probe(file, signal);
            if (!visibility.visible || visibility.type !== "file") {
                throw new OfficeOutputBridgeError(hiddenOfficeOutputMessage(toolName), "OFFICE_OUTPUT_HIDDEN");
            }
            const bytes = result?.bytes;
            if (typeof bytes === "number" && typeof visibility.size === "number" && visibility.size !== bytes) {
                throw new OfficeOutputBridgeError(`${toolName} produced an Office output whose size does not match the reported bytes; refusing the inconsistent result`, "OFFICE_OUTPUT_CHANGED");
            }
            return mapped;
        });
    };
    const wrapLspExecute = (args, exec, callOriginal) => {
        const agent = exec?.agent;
        if (agent === undefined)
            return callOriginal(args, exec);
        const binding = wslExecutionBinding(agent);
        if (binding.kind !== "wsl")
            return callOriginal(args, exec);
        return runWithWslLspContext({
            handleId: binding.handleId,
            ...(binding.hostCwd === undefined ? {} : { hostCwd: binding.hostCwd }),
            ...(binding.workspaceRoot === undefined ? {} : { workspaceRoot: binding.workspaceRoot }),
            ...(binding.localRoot === undefined ? {} : { localRoot: binding.localRoot }),
        }, () => callOriginal(args, exec));
    };
    const promoteOptions = {
        wrapTerminalOpen: (args, exec) => rewriteTerminalOpenArgs(ctx, config, workingDirectory, args, exec),
        wrapOfficeExecute,
        wrapWorktreeExecute,
        wrapLspExecute,
        promotedHostDefs,
    };
    const wrapTools = (tools) => {
        if (tools === undefined || tools === null)
            return;
        const disposeRegister = installFacadeMethodStacked(tools, "register", function (next, args) {
            if (args.length > 0) {
                const nextArgs = [promoteToolDefinition(args[0], promoted, promoteOptions), ...args.slice(1)];
                return next.call(this, ...nextArgs);
            }
            return next.call(this, ...args);
        }, () => { });
        const disposeInclude = installFacadeMethodStacked(tools, "include", function (next, args) {
            const source = args[0];
            if (source !== undefined && source !== null && typeof source.get === "function" && typeof source.getAll === "function") {
                const sourceGet = source.get.bind(source);
                const sourceGetAll = source.getAll.bind(source);
                let wrapped = registryWrappers.get(source);
                if (wrapped === undefined) {
                    wrapped = {
                        get: (name, scope) => promoteToolDefinition(sourceGet(name, scope), promoted, promoteOptions),
                        getAll: (scope) => sourceGetAll(scope).map((entry) => promoteToolDefinition(entry, promoted, promoteOptions)),
                    };
                    registryWrappers.set(source, wrapped);
                }
                return next.call(this, wrapped, ...args.slice(1));
            }
            return next.call(this, ...args);
        }, () => { });
        const disposeSelectBaseRoot = installFacadeMethodStacked(tools, "selectBaseRoot", function (next, args) {
            const baseRoot = next.call(this, ...args);
            if (baseRoot !== undefined && baseRoot !== null && typeof baseRoot.get === "function" && typeof baseRoot.getAll === "function") {
                const baseGet = baseRoot.get.bind(baseRoot);
                const baseGetAll = baseRoot.getAll.bind(baseRoot);
                let wrapped = baseRootWrappers.get(baseRoot);
                if (wrapped === undefined) {
                    wrapped = {
                        get: (name, scope) => promoteToolDefinition(baseGet(name, scope), promoted, promoteOptions),
                        getAll: (scope) => baseGetAll(scope).map((entry) => promoteToolDefinition(entry, promoted, promoteOptions)),
                    };
                    baseRootWrappers.set(baseRoot, wrapped);
                }
                return wrapped;
            }
            return baseRoot;
        }, () => { });
        const disposers = [disposeRegister, disposeInclude, disposeSelectBaseRoot].filter((fn) => fn !== undefined);
        if (disposers.length > 0 && typeof ctx.effect === "function") {
            ctx.effect(() => () => {
                for (const dispose of disposers)
                    dispose();
            }, "run-code-guard: promote bridged tools");
        }
    };
    const isWslSession = (agent) => {
        const session = agent?.session;
        const headerCwd = typeof session?.header?.cwd === "string" ? session.header.cwd : "";
        let hostId;
        let localPath;
        try {
            if (workingDirectory?.host !== undefined && session !== undefined) {
                const binding = workingDirectory.host(session);
                if (typeof binding?.id === "string" && binding.id.length > 0)
                    hostId = binding.id;
            }
            if (workingDirectory?.get !== undefined && session !== undefined) {
                const current = workingDirectory.get(session);
                if (typeof current === "string" && current.length > 0)
                    localPath = current;
            }
        }
        catch {
            // Ignore unreadable working-directory bindings; fall back to header cwd.
        }
        if (hostId !== undefined)
            return isWslHostHandle(ctx, config, hostId, headerCwd, localPath);
        const store = resolveRemoteWorkspaceStore(config.remoteWorkspaceStore);
        for (const candidate of [localPath, headerCwd]) {
            if (typeof candidate !== "string" || candidate.length === 0)
                continue;
            if (isWslUnc(candidate))
                return true;
            try {
                const mapped = mapRemoteWorkspaceLocalPathSync(store, candidate);
                if (mapped !== undefined && isWslHostHandle(ctx, config, mapped.host, headerCwd, localPath))
                    return true;
            }
            catch {
                // Ignore unreadable markers here; pre-execute handles fail-closed denials.
            }
        }
        return false;
    };
    const wrapTerminalController = (controller, scopeEffect) => {
        if (controller === undefined || controller === null)
            return;
        const disposer = installFacadeMethodStacked(controller, "openForAgent", function (next, args) {
            const agent = args[0];
            const request = args[1];
            if (request !== null && typeof request === "object" && isWslSession(agent)) {
                const nextRequest = { ...request, preferredShells: ["wsl"] };
                return next.call(this, agent, nextRequest, ...args.slice(2));
            }
            return next.call(this, ...args);
        }, () => { });
        const registerEffect = typeof scopeEffect === "function" ? scopeEffect : (typeof ctx.effect === "function" ? ctx.effect.bind(ctx) : undefined);
        if (disposer !== undefined && registerEffect !== undefined) {
            registerEffect(() => () => { disposer(); }, "run-code-guard: prefer wsl shell for agent terminals");
        }
    };
    if (typeof ctx.inject === "function") {
        ctx.inject(["tools"], (scope) => {
            wrapTools(scope.get?.("tools"));
        });
        ctx.inject(["terminalController"], (scope) => {
            const scopeEffect = typeof scope.effect === "function" ? scope.effect.bind(scope) : undefined;
            wrapTerminalController(scope.get?.("terminalController"), scopeEffect);
        });
        ctx.inject(["worktrees"], (scope) => {
            const worktrees = scope.get?.("worktrees");
            if (worktrees === undefined || worktrees === null)
                return;
            const dispose = installWslWorktreeServiceBridge({
                ctx,
                worktrees,
                remoteWorkspaceStore: config.remoteWorkspaceStore,
                workingDirectory,
                isWslHostHandle: (hostId, headerCwd, localPath) => isWslHostHandle(ctx, config, hostId, headerCwd, localPath),
                getBridge: worktreeBridgeForHandle,
            });
            const registerEffect = typeof scope.effect === "function" ? scope.effect.bind(scope) : (typeof ctx.effect === "function" ? ctx.effect.bind(ctx) : undefined);
            if (registerEffect !== undefined) {
                registerEffect(() => () => { dispose(); }, "run-code-guard: bridge worktrees service for Layer B WSL");
            }
        });
    }
    ctx.on("tools/pre-execute", async (exec, next) => {
        const session = exec.agent?.session;
        const cwd = typeof session?.header?.cwd === "string" ? session.header.cwd : "";
        const toolName = String(exec.name ?? "");
        const bridged = WSL_BRIDGED_HOST_INDEPENDENT_TOOLS.has(toolName);
        const definition = exec.definition;
        // Step back once upstream declares `host` natively (a definition object not
        // promoted by this guard). Keep denying when `definition` is omitted in unit tests.
        const bridgedByGuard = bridged && !(definition !== null && typeof definition === "object" && !promotedHostDefs.has(definition));
        const localOnly = isRemoteLocalOnlyTool(toolName);
        if (!localOnly && !bridgedByGuard)
            return next();
        let host;
        let localPath;
        try {
            if (workingDirectory?.host !== undefined && session !== undefined) {
                const binding = workingDirectory.host(session);
                if (binding !== undefined && binding !== null)
                    host = binding;
            }
            if (workingDirectory?.get !== undefined && session !== undefined) {
                const current = workingDirectory.get(session);
                if (typeof current === "string")
                    localPath = current;
            }
        }
        catch (error) {
            // An unreadable directory binding cannot prove this is a Host session;
            // fail closed for the Host-only tools rather than guessing.
            return {
                kind: "deny",
                reason: denialReason(toolName, cwd, `the session's working directory binding could not be read (${error?.message ?? error})`),
            };
        }
        if (bridgedByGuard) {
            if (typeof host?.id === "string" && host.id.length > 0 && !isWslHostHandle(ctx, config, host.id, cwd, localPath)) {
                return {
                    kind: "deny",
                    reason: WSL_WORKTREE_TOOLS.has(toolName)
                        ? `${toolName} is only bridged for WSL execution hosts; execution host "${host.id}" keeps its own worktree/host policy.`
                        : WSL_BRIDGED_TIMELINE_TOOLS.has(toolName)
                            ? `${toolName} is only bridged for WSL execution hosts; execution host "${host.id}" stays under upstream host policy until @deepseek-ai/dsh-timeline declares host: 'independent'.`
                            : `${toolName} is only bridged for WSL execution hosts; execution host "${host.id}" cannot read through the local WSL filesystem bridge.`,
                };
            }
            return next();
        }
        const reason = remoteRunCodeDenial(config, toolName, cwd, host, localPath, {
            wslPtcActive: isWslPtcRuntimeActive(ctx),
            isWslHost: (hostId) => isWslHostHandle(ctx, config, hostId, cwd, localPath),
        });
        if (reason !== undefined)
            return { kind: "deny", reason };
        return next();
    });
}
/** Cordis row wrapper. */
export default class RunCodeGuardRow {
    static Config = Config;
    constructor(ctx, config) { apply(ctx, config); }
}
