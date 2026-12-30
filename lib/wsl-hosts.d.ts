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
import type { Context } from "@deepseek-ai/cordis";
/** The context slice read; structural so a bare `{ get }` works in tests. */
type ContextFace = {
    get?: (name: string) => unknown;
};
/**
 * The distro `handle` serves according to the registry.
 * @param ctx - the composition context carrying the optional `execHosts` registry.
 * @param handle - the execution-host handle.
 * @returns the distro, or undefined when no WSL environment registered this handle.
 */
export declare function wslHostDistro(ctx: Context | ContextFace | undefined, handle: string): string | undefined;
/**
 * Whether `handle` is one of this plugin's WSL execution hosts: registered by
 * `environment-wsl`, marked confined, or spelled by the `wsl-<distro>` convention.
 * @param ctx - the composition context carrying the optional `execHosts` registry.
 * @param handle - the execution-host handle.
 * @returns true for a registered, confined, or `wsl-` handle.
 */
export declare function isWslHost(ctx: Context | ContextFace, handle: string): boolean;
/**
 * Every WSL handle the composition lists: the registry's records plus the
 * `wsl-`-spelled entries of `execHosts.list()` (the convention fallback).
 * @param ctx - the composition context carrying the optional `execHosts` registry.
 * @returns the handles, registry order first.
 */
export declare function wslHostHandles(ctx: Context | ContextFace): string[];
export {};
