/**
 * Layer B workspace admission guard for the legacy `toolExecHosts` service.
 *
 * `0.3.0-rc.4` records a host and a remote cwd without moving the Session's
 * local workspace. This plugin row wraps the public service write so a
 * confined WSL host cannot be selected for a Windows workspace, a different
 * distro or a non-native remote directory. The newer `execHostPolicy` remote
 * workspace records both host and workspace itself, so this guard is scoped
 * to the legacy service and does not double-enforce that shape.
 *
 * @module dsh-plugin-wsl-env/exec-host-workspace-guard
 */
import z from "@deepseek-ai/schemastery";
import { environmentSnapshot } from "./environment-watch.js";
import { checkLegacyWslExecHostWorkspace, checkLegacyWslRemotePlaceholderWorkspace, } from "./exec-host-workspace.js";
import { defaultRemoteWorkspaceStore, mapRemoteWorkspaceLocalPathSync } from "./remote-workspace-files.js";
/** Refused Layer B host selection: carries the stable workspace issue code. */
export class WslExecHostWorkspaceError extends Error {
    code;
    remedy;
    /** @param issue - the failed workspace binding check. */
    constructor(issue) {
        super(`${issue.code}: ${issue.detail}. ${issue.remedy}`);
        this.name = "WslExecHostWorkspaceError";
        this.code = issue.code;
        this.remedy = issue.remedy;
    }
}
/** Resolve the distro a WSL handle names, or the default provider's display name. */
function hostDistro(host, entries) {
    const explicit = host.startsWith("wsl-") ? host.slice("wsl-".length) : "";
    if (explicit.length > 0)
        return explicit;
    const display = entries?.find((entry) => String(entry.handle) === host)?.displayName;
    return typeof display === "string" && display.trim().length > 0 && !/\s/u.test(display.trim())
        ? display.trim()
        : undefined;
}
const CORDIS_ORIGINAL_SYMBOL = Symbol.for("cordis.original");
const GUARD_STACKS_SYMBOL = Symbol.for("dsh-plugin-wsl-env/execHostGuardWrapStacks");
/**
 * Unwrap Cordis `createTraceable` proxies: `service.set` read on the proxy is a
 * fresh shadow-method Proxy every time, so identity comparisons never match and
 * assignments belong on the underlying service instance.
 */
function unwrapCordisTarget(service) {
    let current = service;
    for (let depth = 0; depth < 16; depth += 1) {
        const next = current[CORDIS_ORIGINAL_SYMBOL];
        if ((typeof next !== "object" && typeof next !== "function") || next === null || next === current)
            break;
        current = next;
    }
    return current;
}
/**
 * Install a wrapper on `owner[method]` through a stack shared on the unwrapped
 * service under a `Symbol.for` key. HMR module copies share the stack, and each
 * wrapper finds its inner delegate by position in the live stack, so removing an
 * older or newer entry never leaves a dead closure in the chain.
 *
 * @returns an idempotent disposer removing only this entry, or undefined when
 * the method cannot be installed.
 */
function installGuardStackedMethod(service, method, run) {
    const owner = unwrapCordisTarget(service);
    const symbolBag = owner;
    const bag = owner;
    let stacks;
    try {
        const existing = symbolBag[GUARD_STACKS_SYMBOL];
        if (existing instanceof Map) {
            stacks = existing;
        }
        else {
            stacks = new Map();
            Object.defineProperty(owner, GUARD_STACKS_SYMBOL, {
                value: stacks,
                enumerable: false,
                configurable: true,
                writable: true,
            });
        }
    }
    catch {
        return undefined;
    }
    let stack = stacks.get(method);
    let createdStack = false;
    if (stack === undefined) {
        const current = bag[method];
        if (typeof current !== "function") {
            if (stacks.size === 0) {
                try {
                    delete symbolBag[GUARD_STACKS_SYMBOL];
                }
                catch { /* ignore */ }
            }
            return undefined;
        }
        stack = { original: current, wasOwn: Object.hasOwn(owner, method), entries: [] };
        stacks.set(method, stack);
        createdStack = true;
    }
    const activeStack = stack;
    const entry = {
        wrapped: function (...args) {
            const index = activeStack.entries.indexOf(entry);
            const below = index > 0 ? activeStack.entries[index - 1] : undefined;
            const next = below?.wrapped ?? activeStack.original;
            return run.call(this, next, args);
        },
    };
    try {
        activeStack.entries.push(entry);
        bag[method] = entry.wrapped;
    }
    catch {
        const index = activeStack.entries.indexOf(entry);
        if (index >= 0)
            activeStack.entries.splice(index, 1);
        if (activeStack.entries.length === 0 && createdStack)
            stacks.delete(method);
        if (stacks.size === 0) {
            try {
                delete symbolBag[GUARD_STACKS_SYMBOL];
            }
            catch { /* ignore */ }
        }
        return undefined;
    }
    let disposed = false;
    return () => {
        if (disposed)
            return;
        disposed = true;
        const index = activeStack.entries.indexOf(entry);
        if (index < 0)
            return;
        activeStack.entries.splice(index, 1);
        try {
            if (activeStack.entries.length === 0) {
                if (activeStack.wasOwn)
                    bag[method] = activeStack.original;
                else
                    delete bag[method];
                stacks.delete(method);
            }
            else {
                const top = activeStack.entries[activeStack.entries.length - 1];
                if (top !== undefined)
                    bag[method] = top.wrapped;
            }
        }
        catch {
            if (activeStack.entries.length === 0)
                stacks.delete(method);
        }
        if (stacks.size === 0) {
            try {
                delete symbolBag[GUARD_STACKS_SYMBOL];
            }
            catch { /* ignore */ }
        }
    };
}
/**
 * Install an idempotent wrapper around one legacy `toolExecHosts.set`.
 * Only writes targeting a currently confined WSL handle are checked; clearing
 * the selection and non-WSL hosts pass through unchanged.
 *
 * @param options - service, Session workspace and confined-handle lookups.
 * @returns disposer removing this guard from the method's wrapper stack.
 */
export function installWslExecHostWorkspaceGuard(options) {
    const dispose = installGuardStackedMethod(options.service, "set", async function guardedSet(next, args) {
        const session = args[0];
        const target = args[1];
        if (target !== undefined && options.confinedHandles().includes(target.host)) {
            const workspace = options.workspaceOf(session);
            if (typeof workspace !== "string" || workspace.length === 0) {
                throw new WslExecHostWorkspaceError({
                    ok: false,
                    code: "WSL_WORKSPACE_REQUIRED",
                    detail: `execution host "${target.host}" is a WSL host, but this Session has no local workspace to validate`,
                    remedy: "open a \\\\wsl.localhost\\<distro>\\... workspace of the same distro, or use preset-wsl (Layer A) instead",
                });
            }
            const distro = hostDistro(target.host, options.hostEntries?.());
            const store = options.remoteWorkspaceStore?.trim() ?? "";
            let placeholder;
            if (store.length > 0) {
                try {
                    placeholder = mapRemoteWorkspaceLocalPathSync(store, workspace);
                }
                catch (error) {
                    throw new WslExecHostWorkspaceError({
                        ok: false,
                        code: "WSL_WORKSPACE_REQUIRED",
                        detail: `execution host "${target.host}" received an invalid remote-workspace placeholder: ${error instanceof Error ? error.message : String(error)}`,
                        remedy: "repair the remote-workspace marker or open a valid placeholder from the configured store",
                    });
                }
            }
            if (placeholder === undefined && store.length > 0) {
                throw new WslExecHostWorkspaceError({
                    ok: false,
                    code: "WSL_WORKSPACE_REQUIRED",
                    detail: `this profile enables Layer B remote workspaces (${JSON.stringify(store)}), but Session workspace ${JSON.stringify(workspace)} is not a Layer B placeholder; Layer A WSL workspaces cannot also bind an execution host`,
                    remedy: "open a remote-workspace placeholder from the configured store for Layer B, or remove the Layer B store/host rows to keep using Layer A preset-wsl for WSL UNC workspaces",
                });
            }
            const verdict = placeholder === undefined
                ? checkLegacyWslExecHostWorkspace({
                    host: target.host,
                    ...(distro === undefined ? {} : { hostDistro: distro }),
                    localWorkspace: workspace,
                    remoteCwd: target.cwd,
                })
                : checkLegacyWslRemotePlaceholderWorkspace({
                    host: target.host,
                    ...(distro === undefined ? {} : { hostDistro: distro }),
                    marker: placeholder,
                    remoteCwd: target.cwd,
                });
            if (!verdict.ok)
                throw new WslExecHostWorkspaceError(verdict);
        }
        return next.apply(this, args);
    });
    return dispose ?? (() => { });
}
export const name = "exec-host-workspace-guard";
export const inject = ["workingDirectory"];
/**
 * Mount the legacy-service guard when `toolExecHosts` and `execHosts` exist.
 * Newer hosts exposing only `execHostPolicy` simply leave this row dormant.
 *
 * @param ctx - Cordis Host context.
 */
export const Config = z.object({ remoteWorkspaceStore: z.string().default(defaultRemoteWorkspaceStore()) });
export function apply(ctx, config = {}) {
    ctx.inject(["toolExecHosts", "execHosts"], (scope) => {
        const service = scope.get("toolExecHosts");
        const execHosts = scope.get("execHosts");
        const workingDirectory = scope.get("workingDirectory");
        if (service === undefined || typeof service.set !== "function" || typeof workingDirectory?.get !== "function")
            return;
        scope.effect(() => installWslExecHostWorkspaceGuard({
            service,
            workspaceOf: (session) => workingDirectory.get?.(session),
            confinedHandles: () => environmentSnapshot(scope).confinedHandles ?? [],
            hostEntries: () => execHosts?.list?.() ?? [],
            remoteWorkspaceStore: config.remoteWorkspaceStore ?? "",
        }), "exec-host-workspace-guard");
    });
}
