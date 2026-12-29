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
import { type WslEnvironmentTransportOptions } from "./environment-wsl-core.js";
import { defaultDaemonRuntime, type WslEnvironmentSharedConfig } from "./environment-wsl-schema.js";
export { defaultDaemonRuntime };
/** Internal Docker Desktop helper distros excluded by default. */
export declare const DEFAULT_EXCLUDED_DISTROS: readonly ["docker-desktop", "docker-desktop-data"];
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
export declare function createOuterWorkspaceRecycler(options: {
    readonly activeChannels: ReadonlyMap<string, ActiveOuterDaemonRecord>;
    readonly remoteWorkspaceStore: string;
    readonly logger?: {
        warn?: (message: string) => void;
    };
    readonly listWorkspaces?: (store: string, distro: string) => Promise<readonly string[]>;
    readonly recycleTimeoutMs?: number;
}): ({ distro, workspaceRoot, inFlightRuns }: {
    readonly handle: string;
    readonly distro: string;
    readonly workspaceRoot: string;
    readonly inFlightRuns: number;
    readonly signal?: AbortSignal | undefined;
}) => Promise<void>;
/** Configuration schema for {@link apply}. */
export interface WslEnvironmentDiscoveryConfig extends WslEnvironmentSharedConfig {
    /** Optional allowlist of distro names; empty includes all discovered distros. */
    include: string[];
    /** Distro names to skip; defaults to `["docker-desktop", "docker-desktop-data"]`. */
    exclude: string[];
    /** Optional background refresh interval in ms; `0` discovers once on mount. */
    pollIntervalMs: number;
}
export declare const name = "environment-wsl-config";
export declare const Config: z<Schemastery.ObjectS<NoInfer<{
    wslPath: z<string, string, "defined">;
    sandbox: z<boolean, boolean, "defined">;
    sandboxMode: z<"workspace-write" | "read-only" | "danger-full-access", "workspace-write" | "read-only" | "danger-full-access", "defined">;
    sessionSandbox: z<boolean | "auto", boolean | "auto", "defined">;
    interopVisibility: z<"masked" | "visible" | "disabled", "masked" | "visible" | "disabled", "plain">;
    socketIsolation: z<"off" | "session-bus" | "strict", "off" | "session-bus" | "strict", "defined">;
    denyReads: z<string[], string[], "defined">;
    networkIsolation: z<"inherit" | "none", "inherit" | "none", "defined">;
    writableRoots: z<string[], string[], "defined">;
    writableRootsByDistro: z<Record<string, string[]>>;
    readonlySubpaths: z<string[], string[], "defined">;
    remoteWorkspaceStore: z<string, string, "defined">;
    allowDevices: z<"kvm"[], "kvm"[], "defined">;
    autoInstallSystemLibs: z<boolean, boolean, "defined">;
    daemonRuntime: z<"node" | "electron", "node" | "electron", "defined">;
    electronPath: z<string, string, "defined">;
    electronVersion: z<string, string, "defined">;
    electronSha256: z<string, string, "defined">;
    electronSource: z<string, string, "defined">;
    nodePath: z<string, string, "defined">;
    bootstrapNode: z<boolean, boolean, "defined">;
    nodeSource: z<string, string, "defined">;
    daemonPath: z<string, string, "defined">;
    ripgrepPath: z<string, string, "defined">;
    bootstrapRipgrep: z<boolean, boolean, "defined">;
    ripgrepSource: z<string, string, "defined">;
    killGraceMs: z<number, number, "defined">;
    include: z<string[], string[], "defined">;
    exclude: z<string[], string[], "defined">;
    pollIntervalMs: z<number, number, "defined">;
}>>, Schemastery.ObjectT<NoInfer<{
    wslPath: z<string, string, "defined">;
    sandbox: z<boolean, boolean, "defined">;
    sandboxMode: z<"workspace-write" | "read-only" | "danger-full-access", "workspace-write" | "read-only" | "danger-full-access", "defined">;
    sessionSandbox: z<boolean | "auto", boolean | "auto", "defined">;
    interopVisibility: z<"masked" | "visible" | "disabled", "masked" | "visible" | "disabled", "plain">;
    socketIsolation: z<"off" | "session-bus" | "strict", "off" | "session-bus" | "strict", "defined">;
    denyReads: z<string[], string[], "defined">;
    networkIsolation: z<"inherit" | "none", "inherit" | "none", "defined">;
    writableRoots: z<string[], string[], "defined">;
    writableRootsByDistro: z<Record<string, string[]>>;
    readonlySubpaths: z<string[], string[], "defined">;
    remoteWorkspaceStore: z<string, string, "defined">;
    allowDevices: z<"kvm"[], "kvm"[], "defined">;
    autoInstallSystemLibs: z<boolean, boolean, "defined">;
    daemonRuntime: z<"node" | "electron", "node" | "electron", "defined">;
    electronPath: z<string, string, "defined">;
    electronVersion: z<string, string, "defined">;
    electronSha256: z<string, string, "defined">;
    electronSource: z<string, string, "defined">;
    nodePath: z<string, string, "defined">;
    bootstrapNode: z<boolean, boolean, "defined">;
    nodeSource: z<string, string, "defined">;
    daemonPath: z<string, string, "defined">;
    ripgrepPath: z<string, string, "defined">;
    bootstrapRipgrep: z<boolean, boolean, "defined">;
    ripgrepSource: z<string, string, "defined">;
    killGraceMs: z<number, number, "defined">;
    include: z<string[], string[], "defined">;
    exclude: z<string[], string[], "defined">;
    pollIntervalMs: z<number, number, "defined">;
}>>, "plain">;
/**
 * Filter and deduplicate discovered distro names using optional `include`
 * allowlist and `exclude` denylist while preserving discovery order.
 *
 * @param distros - raw distro names from `wsl.exe -l -q`.
 * @param options - include/exclude filters.
 * @returns normalized list of distro names to register.
 */
export declare function filterDiscoveredDistros(distros: readonly string[], options?: {
    include?: readonly string[];
    exclude?: readonly string[];
}): string[];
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
    logger?: {
        warn?: (message: string) => void;
    };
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
export declare function createWslRuntimePreparationService(baseTransport: Omit<WslEnvironmentTransportOptions, "distro">, prepareRuntime?: (options: WslEnvironmentTransportOptions, signal?: AbortSignal) => Promise<unknown>): WslEnvironmentRuntimeService;
/**
 * Reconcile discovered WSL distros against `ctx.execHosts`. Leaves existing
 * handles untouched, removes owned handles for vanished distros, and avoids
 * colliding with explicit registrations owned by other providers.
 *
 * @param options - registry, discovery hook, filters, and transport builder.
 * @returns lifecycle controller (`refresh`, `dispose`, `handles`).
 */
export declare function createWslConfigDiscovery(options: WslConfigDiscoveryOptions): WslConfigDiscoveryController;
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
export declare function apply(ctx: Context, config: WslEnvironmentDiscoveryConfig): void;
