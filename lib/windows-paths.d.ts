/**
 * Windows drive mappings for WSL workspaces: detect mapped drives, expose the
 * current view to the browser, and give the model the user-facing drive path.
 *
 * The browser link-preview strip asks `GET /api/wsl-env/windows-paths` which
 * drive letters currently point at WSL roots. A WSL session also receives one
 * small runtime-context entry naming its distribution's mapped drive, so new
 * Markdown file links can use the Windows spelling the Desktop previews
 * natively. Detection is best-effort: no mapping, a non-Windows host, or a
 * failed probe simply leaves ordinary WSL links unchanged.
 *
 * @module dsh-plugin-wsl-env/windows-paths
 */
import { spawn } from "node:child_process";
import z from "@deepseek-ai/schemastery";
import { type WslDriveMapping } from "./windows-path-core.js";
export { mappedWindowsPath, mappingForDistro, parseWslDriveMappings, parseMappedDriveRecord, parseWslUnc, type WslDriveMapping, type WslUncPath, } from "./windows-path-core.js";
/** Authenticated exact-Fetch route serving the current mapping view. */
export declare const WINDOWS_PATHS_PATH = "/api/wsl-env/windows-paths";
/** Runtime-context entry name; unique to this plugin. */
export declare const WINDOWS_PATHS_CONTEXT = "wsl:windows-paths";
/** The row's tunable config. */
export interface WindowsPathsConfig {
    /** Detect mappings and offer mapped preview links. */
    enabled?: boolean;
    /** Reuse one detection result for this many milliseconds. */
    refreshMs?: number;
    /** Maximum time one Windows mapping probe may take. */
    probeTimeoutMs?: number;
    /** Kept for profile config compatibility; 0.4.0-alpha.2 previews POSIX links natively on Layer B. */
    remoteWorkspaceStore?: string;
}
/** Validated row config. */
export declare const Config: z<Schemastery.ObjectS<NoInfer<{
    enabled: z<boolean, boolean, "defined">;
    refreshMs: z<number, number, "defined">;
    probeTimeoutMs: z<number, number, "defined">;
    remoteWorkspaceStore: z<string, string, "defined">;
}>>, Schemastery.ObjectT<NoInfer<{
    enabled: z<boolean, boolean, "defined">;
    refreshMs: z<number, number, "defined">;
    probeTimeoutMs: z<number, number, "defined">;
    remoteWorkspaceStore: z<string, string, "defined">;
}>>, "plain">;
/** Public mapping view, also the route's JSON body. */
export interface WindowsPathMapView {
    /** Epoch milliseconds of the last completed detection, or null before the first. */
    readonly checkedAt: number | null;
    /** Working Windows drives mapped to WSL provider roots. */
    readonly mappings: readonly WslDriveMapping[];
    /** Last probe failure; previous good mappings stay usable. */
    readonly error?: string;
}
/**
 * Query Windows' mapped logical disks and return their JSON representation.
 * @param options - timeout and process-launch seams, injectable for tests.
 * @returns raw probe stdout.
 */
export declare function probeWindowsMappedDrives(options?: {
    timeoutMs?: number;
    spawnChild?: typeof spawn;
    platform?: NodeJS.Platform;
}): Promise<string>;
/**
 * Detect WSL drives and parse them into the public mapping shape.
 * @param options - probe seams.
 * @returns working mappings, never throws for an unparsable probe output.
 */
export declare function detectWindowsWslDrives(options?: {
    timeoutMs?: number;
    spawnChild?: typeof spawn;
    platform?: NodeJS.Platform;
}): Promise<WslDriveMapping[]>;
/** One detection reader, injectable for deterministic tests. */
export type WindowsDriveReader = () => Promise<readonly WslDriveMapping[]>;
/** Coalescing, TTL-cached view of the machine's WSL drive mappings. */
export declare class WindowsPathMapCache {
    private readonly options;
    /** Current public view; the same object is returned until a detection settles. */
    private view;
    /** One in-flight detection shared by every caller. */
    private pending;
    /** Detection TTL. */
    readonly refreshMs: number;
    /** Clock seam. */
    readonly now: () => number;
    /**
     * @param options - reader, cache lifetime, clock and timeout.
     */
    constructor(options?: {
        reader?: WindowsDriveReader;
        refreshMs?: number;
        now?: () => number;
        timeoutMs?: number;
    });
    /** Last published view, without starting a probe. */
    snapshot(): WindowsPathMapView;
    /**
     * Refresh when forced, stale, or never checked; concurrent callers share one probe.
     * A failed refresh keeps the previous good mappings and records the failure.
     * @param force - ignore the TTL (the browser's explicit refresh gesture).
     * @returns the published view after this call.
     */
    refresh(force?: boolean): Promise<WindowsPathMapView>;
    private detect;
}
/**
 * Create the mapping route handler.
 * @param cache - the same cache whose view drives the WSL prompt guidance.
 * @returns a GET handler returning the current {@link WindowsPathMapView}.
 */
export declare function createWindowsPathsHandler(cache: WindowsPathMapCache): (request: Request) => Promise<Response>;
/**
 * Model guidance for one mapped distribution. It affects prose links only;
 * shell commands, tool arguments, code and file contents keep WSL paths.
 * @param mapping - the distribution's chosen drive mapping.
 * @returns one prompt-context contribution.
 */
export declare function windowsPathGuidance(mapping: WslDriveMapping): string;
interface ConnectionRoute {
    readonly path: string;
    readonly methods: readonly string[];
    readonly requestBody: "buffered" | "streaming";
    readonly fetch: (request: Request) => Promise<Response>;
}
interface ConnectionFace {
    readonly fetch: {
        register: (route: ConnectionRoute) => () => Promise<void> | void;
    };
}
interface WindowsPathsContext {
    get?: (name: string) => unknown;
    inject?: (deps: readonly string[], callback: (scope: WindowsPathsContext) => void) => unknown;
    effect?: (callback: () => () => void, label?: string) => unknown;
    connection?: ConnectionFace;
    on?: (event: "agent/created", listener: (payload: unknown) => unknown) => unknown;
    logger?: {
        debug?: (message: string) => void;
    };
}
/** Test seam: inject a cache or disable prompt registration. */
export interface WindowsPathsApplyDeps {
    cache?: WindowsPathMapCache;
}
/**
 * Mount the prompt context and mapping route.
 * @param ctx - the plugin row context.
 * @param config - validated config.
 * @param deps - optional deterministic collaborators for unit tests.
 */
export declare function apply(ctx: WindowsPathsContext, config?: WindowsPathsConfig, deps?: WindowsPathsApplyDeps): void;
