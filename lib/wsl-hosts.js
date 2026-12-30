/**
 * WSL execution-host registry queries: "is this handle one of ours" and
 * "which distro does it serve". `environment-wsl` records every WSL handle it
 * registers — confined or not, `wsl-<distro>` or a custom `handle:` — and these
 * queries read that record. The confined mark and the `wsl-<distro>` handle
 * convention stay as fallbacks, so a composition without the registry answers
 * exactly as before it existed.
 *
 * @module dsh-plugin-wsl-env/wsl-hosts
 */
import { environmentSnapshot, wslHostRegistry } from "./environment-watch.js";
const WSL_HANDLE_PREFIX = /^wsl-/iu;
function execHostsOf(ctx) {
    try {
        const value = ctx?.get?.("execHosts");
        return typeof value === "object" && value !== null ? value : undefined;
    }
    catch {
        return undefined;
    }
}
/**
 * The distro `handle` serves according to the registry.
 * @param ctx - the composition context carrying the optional `execHosts` registry.
 * @param handle - the execution-host handle.
 * @returns the distro, or undefined when no WSL environment registered this handle.
 */
export function wslHostDistro(ctx, handle) {
    const execHosts = execHostsOf(ctx);
    if (execHosts === undefined)
        return undefined;
    try {
        return wslHostRegistry(execHosts)?.get(handle)?.distro;
    }
    catch {
        return undefined;
    }
}
/**
 * Whether `handle` is one of this plugin's WSL execution hosts: registered by
 * `environment-wsl`, marked confined, or spelled by the `wsl-<distro>` convention.
 * @param ctx - the composition context carrying the optional `execHosts` registry.
 * @param handle - the execution-host handle.
 * @returns true for a registered, confined, or `wsl-` handle.
 */
export function isWslHost(ctx, handle) {
    if (wslHostDistro(ctx, handle) !== undefined)
        return true;
    // Confined handles are WSL by construction; reading the mark keeps every
    // composition that predates the registry answering exactly as before.
    if (environmentSnapshot(ctx).confinedHandles?.includes(handle) === true)
        return true;
    return WSL_HANDLE_PREFIX.test(handle);
}
/**
 * Every WSL handle the composition lists: the registry's records plus the
 * `wsl-`-spelled entries of `execHosts.list()` (the convention fallback).
 * @param ctx - the composition context carrying the optional `execHosts` registry.
 * @returns the handles, registry order first.
 */
export function wslHostHandles(ctx) {
    const execHosts = execHostsOf(ctx);
    const handles = new Set();
    if (execHosts === undefined)
        return [];
    try {
        for (const handle of wslHostRegistry(execHosts)?.keys() ?? [])
            handles.add(handle);
    }
    catch {
        // An unreadable registry leaves only the listed convention handles.
    }
    try {
        for (const entry of execHosts.list?.() ?? []) {
            const handle = String(entry.handle ?? "");
            if (WSL_HANDLE_PREFIX.test(handle))
                handles.add(handle);
        }
    }
    catch {
        // An unlistable registry leaves the registry set as is.
    }
    return [...handles];
}
