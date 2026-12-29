/**
 * The sidebar panel's policy configuration route (`GET`/`POST /api/wsl-env/policy`).
 *
 * Reads and updates the active profile's `cordis.patch.yml` so users can
 * toggle security postures (`socketIsolation`, `interopVisibility`,
 * `networkIsolation`), curated/custom `writableRoots`,
 * and curated/custom `denyReads` from the Web UI without manual YAML editing.
 *
 * Also supports `GET /api/wsl-env/policy?distro=<name>&detect=1` to probe
 * existing toolchain cache directories inside one installed distro.
 *
 * This is a TypeScript source built to `lib/policy-route.js`; edit THIS file
 * and run `pnpm run build` — the artifact under `lib/` is generated, and
 * `pnpm test` fails when it drifts.
 *
 * @module dsh-plugin-wsl-env/policy-route
 */
import z from "@deepseek-ai/schemastery";
import { type AllowedDeviceName, type DetectedToolchainCaches, type EnsureWritableRootsResult, type PolicyPathPreset, type PolicyPosture, type SecurityPosturePreset, type WslPolicyState } from "./policy-config.js";
export declare const name = "wsl-policy";
/** Exact Fetch route registered for policy inspection, cache probing, and updates. */
export declare const POLICY_PATH = "/api/wsl-env/policy";
export declare const Config: z<Schemastery.ObjectS<NoInfer<{
    /** `wsl.exe` executable path used when listing distros or detecting caches. */
    wslPath: z<string, string, "defined">;
}>>, Schemastery.ObjectT<NoInfer<{
    /** `wsl.exe` executable path used when listing distros or detecting caches. */
    wslPath: z<string, string, "defined">;
}>>, "plain">;
/** Validated config shape for {@link apply}. */
export interface PolicyRouteConfig {
    /** `wsl.exe` executable path. */
    wslPath?: string;
}
/** Response returned by `GET /api/wsl-env/policy`. */
export interface PolicyViewReply {
    policy: WslPolicyState;
    posture: PolicyPosture;
    presets: {
        caches: readonly PolicyPathPreset[];
        denyReads: readonly PolicyPathPreset[];
        devices: readonly AllowedDeviceName[];
        postures: Readonly<Record<"standard" | "balanced" | "strict", SecurityPosturePreset>>;
    };
    patchPath: string;
    writable: boolean;
    hasOverrides: boolean;
    drifts: string[];
    nestedRowIds: string[];
    readonlyReason?: string;
    /** SHA-256 of the raw patch file text the client must echo as `expectedRevision`. */
    revision: string;
}
/** Response returned by `POST /api/wsl-env/policy`. */
export interface PolicySaveReply {
    ok: true;
    restartHint: boolean;
    policy: WslPolicyState;
    posture: PolicyPosture;
    patchPath: string;
    hasOverrides: boolean;
    drifts: string[];
    nestedRowIds: string[];
    /** SHA-256 of the raw patch file text after this write. */
    revision: string;
}
/** Response returned by `POST /api/wsl-env/policy` with `action: "mkdir"`. */
export interface PolicyMkdirReply extends EnsureWritableRootsResult {
    ok: true;
    distro: string;
}
/** Route handler type exported for tests. */
export type PolicyHandler = (request: Request) => Promise<Response>;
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
/** Minimal context slice required by {@link apply}. */
export interface PolicyRouteContext {
    get?: (name: string) => unknown;
    inject?: (deps: readonly string[], callback: (scope: PolicyRouteContext) => void) => unknown;
    effect?: (callback: () => () => void, label?: string) => unknown;
    connection?: ConnectionFace;
}
/** Dependency seams for {@link createPolicyHandler}. */
export interface PolicyHandlerOptions {
    /** Target profile `cordis.patch.yml` path. */
    patchPath: string;
    /** Optional shipped `cordis.patch.yml` text override (tests). */
    shippedPatchText?: string;
    /** List installed distros for validation of `?distro=...&detect=1`. */
    distros: () => Promise<readonly string[]>;
    /** Detect toolchain caches inside one distro. */
    detectCaches: (distro: string) => Promise<DetectedToolchainCaches>;
    /** Create missing writableRoots directories inside one distro. */
    ensureWritableRoots?: (distro: string, paths: readonly string[]) => Promise<EnsureWritableRootsResult>;
}
/**
 * Create the `/api/wsl-env/policy` request handler.
 */
export declare function createPolicyHandler(options: PolicyHandlerOptions): PolicyHandler;
/**
 * Mount the `wsl-policy` row on `ctx.connection.fetch`.
 */
export declare function apply(ctx: PolicyRouteContext, config?: PolicyRouteConfig): void;
export {};
