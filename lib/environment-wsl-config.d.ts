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
import { type WslEnvironmentTransportOptions } from "./environment-wsl-core.js";
import { type SocketIsolation } from "./socket-isolation.js";
/** Internal Docker Desktop helper distros excluded by default. */
export declare const DEFAULT_EXCLUDED_DISTROS: readonly ["docker-desktop", "docker-desktop-data"];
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
    /** Allow root package-manager installation of missing Electron system libraries; off by default. */
    autoInstallSystemLibs?: boolean;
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
/** Default daemon runtime: Electron on Electron Desktop hosts (matching `node:v8` frames), Node otherwise. */
export declare function defaultDaemonRuntime(versions?: Readonly<Record<string, string | undefined>>): "node" | "electron";
export declare const name = "environment-wsl-config";
export declare const Config: z<Schemastery.ObjectS<NoInfer<{
    wslPath: z<string, string, "defined">;
    include: z<string[], string[], "defined">;
    exclude: z<string[], string[], "defined">;
    pollIntervalMs: z<number, number, "defined">;
    sandbox: z<boolean, boolean, "defined">;
    sandboxMode: z<"workspace-write" | "read-only" | "danger-full-access", "workspace-write" | "read-only" | "danger-full-access", "defined">;
    sessionSandbox: z<boolean | "auto", boolean | "auto", "defined">;
    maskWindowsDrive: z<boolean, boolean, "defined">;
    interopVisibility: z<"masked" | "visible" | "disabled", "masked" | "visible" | "disabled", "plain">;
    socketIsolation: z<"off" | "session-bus" | "strict", "off" | "session-bus" | "strict", "defined">;
    denyReads: z<string[], string[], "defined">;
    networkIsolation: z<"inherit" | "none", "inherit" | "none", "defined">;
    writableRoots: z<string[], string[], "defined">;
    /**
     * Per-distro overrides of `writableRoots`: a distro named here binds exactly
     * that list instead, and an empty list binds nothing extra there. These rows
     * bind physical Linux paths, so entries are used verbatim.
     */
    writableRootsByDistro: Schema<Record<string, string[]>>;
    readonlySubpaths: z<string[], string[], "defined">;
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
    killGraceMs: z<number, number, "defined">;
}>>, Schemastery.ObjectT<NoInfer<{
    wslPath: z<string, string, "defined">;
    include: z<string[], string[], "defined">;
    exclude: z<string[], string[], "defined">;
    pollIntervalMs: z<number, number, "defined">;
    sandbox: z<boolean, boolean, "defined">;
    sandboxMode: z<"workspace-write" | "read-only" | "danger-full-access", "workspace-write" | "read-only" | "danger-full-access", "defined">;
    sessionSandbox: z<boolean | "auto", boolean | "auto", "defined">;
    maskWindowsDrive: z<boolean, boolean, "defined">;
    interopVisibility: z<"masked" | "visible" | "disabled", "masked" | "visible" | "disabled", "plain">;
    socketIsolation: z<"off" | "session-bus" | "strict", "off" | "session-bus" | "strict", "defined">;
    denyReads: z<string[], string[], "defined">;
    networkIsolation: z<"inherit" | "none", "inherit" | "none", "defined">;
    writableRoots: z<string[], string[], "defined">;
    /**
     * Per-distro overrides of `writableRoots`: a distro named here binds exactly
     * that list instead, and an empty list binds nothing extra there. These rows
     * bind physical Linux paths, so entries are used verbatim.
     */
    writableRootsByDistro: Schema<Record<string, string[]>>;
    readonlySubpaths: z<string[], string[], "defined">;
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
    killGraceMs: z<number, number, "defined">;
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
