/**
 * Peer-free confinement and call-context helpers shared by the Layer B WSL LSP
 * adapters (`lsp-fs-wsl`, `lsp-subprocess-wsl`), `environment-wsl-core`, and
 * `run-code-guard`.
 *
 * `ctx.subprocess.spawn()` is synchronous while `denyReads` and
 * `socketIsolation` probes run asynchronously in the distro. `lsp-fs-wsl`
 * pre-warms the resolved masks asynchronously during `resolve()` / `stat()` /
 * `streamText()`, `environment-wsl-core` seeds the same cache when opening a
 * confined daemon channel, and `lsp-subprocess-wsl` reads the cached entry
 * synchronously in `spawn()`, failing closed if no fresh entry exists.
 *
 * This module also carries a per-call `AsyncLocalStorage` binding so `lsp`
 * queries follow a worktree-switched `host.cwd` even when the upstream
 * `tool-lsp` reads only the base placeholder path from `workingDirectory`.
 *
 * This is a TypeScript source built to `lib/lsp-confinement.js`; edit THIS file
 * and run `pnpm run build` — the artifact under `lib/` is generated, and
 * `pnpm test` fails when it drifts.
 *
 * @module dsh-plugin-wsl-env/lsp-confinement
 */
import { type DenyMasks } from "./deny-reads.js";
import { type SocketIsolation } from "./socket-isolation.js";
/** Per-invocation Layer B execution binding carried across `lsp` queries. */
export interface WslLspCallContext {
    readonly handleId: string;
    readonly hostCwd?: string;
    readonly workspaceRoot?: string;
    readonly localRoot?: string;
}
/** Run `fn` with a Layer B execution binding visible to `lsp-fs-wsl`. */
export declare function runWithWslLspContext<T>(context: WslLspCallContext, fn: () => T): T;
/** Current Layer B execution binding, if invoked through `run-code-guard`'s `lsp` wrapper. */
export declare function currentWslLspContext(): WslLspCallContext | undefined;
/** Policy snapshot exposed by `environment-wsl-config` for sibling rows. */
export interface WslLspEnvironmentPolicy {
    readonly sandbox?: boolean;
    readonly wslPath?: string;
    readonly interopVisibility?: "visible" | "masked" | "disabled";
    readonly networkIsolation?: "inherit" | "none";
    readonly socketIsolation?: string;
    readonly denyReads?: readonly string[];
}
/** Resolved confinement flags and masks applied to the LSP read-only `bwrap` profile. */
export interface ResolvedWslLspConfinement {
    readonly maskWindowsDrive: boolean;
    readonly unshareNet: boolean;
    readonly denyMasks: DenyMasks;
    readonly socketMasks: readonly string[];
    readonly maskInterop: boolean;
}
/** Freshness window for resolved LSP confinement masks. */
export declare const LSP_CONFINEMENT_TTL_MS: number;
/** Validate and normalize `socketIsolation`, failing closed on unknown values. */
export declare function normalizeLspSocketIsolation(value: unknown): SocketIsolation;
/** Pick the effective `wsl.exe` path shared across `environment-wsl-config` and LSP rows. */
export declare function resolveLspWslPath(configuredWslPath: string | undefined, policy: WslLspEnvironmentPolicy | undefined): string;
/** Whether `policy` requires asynchronous distro probes before spawning a confined LSP server. */
export declare function policyNeedsDynamicMasks(policy: WslLspEnvironmentPolicy | undefined): boolean;
/**
 * Drop mask paths under `/tmp`, because the LSP read-only profile mounts an
 * empty private `--tmpfs /tmp` that already hides the host `/tmp` tree.
 * Mounting a mask inside that empty tmpfs would make `bwrap` fail to start.
 */
export declare function filterMasksUnderPrivateTmp(confinement: ResolvedWslLspConfinement): ResolvedWslLspConfinement;
/** Remember resolved confinement masks for one `(wslPath, distro, policy)` tuple. */
export declare function rememberWslLspConfinement(wslPath: string, distro: string, policy: WslLspEnvironmentPolicy, resolved: ResolvedWslLspConfinement, at?: number): void;
/**
 * Synchronously read cached confinement masks for `spawn()`. Returns `undefined`
 * when dynamic masks (`denyReads` / `socketIsolation`) are active and no fresh
 * entry exists so the caller can fail closed.
 */
export declare function getCachedWslLspConfinement(wslPath: string, distro: string, policy: WslLspEnvironmentPolicy | undefined, now?: number): ResolvedWslLspConfinement | undefined;
/**
 * Asynchronously probe and cache `denyReads` and `socketIsolation` masks for
 * one distro. Failures propagate without populating the cache.
 */
export declare function prepareWslLspConfinement(options: {
    readonly wslPath: string;
    readonly distro: string;
    readonly policy: WslLspEnvironmentPolicy | undefined;
    readonly signal?: AbortSignal | undefined;
    readonly runDenyReads?: (argv: string[]) => Promise<string>;
    readonly runSockets?: (argv: string[]) => Promise<string>;
}): Promise<ResolvedWslLspConfinement>;
/** Test hook: clear cached LSP confinement entries. */
export declare function resetWslLspConfinementCache(): void;
