/**
 * Two-world WSL PTC runtime wrapper (`ptc-runtime-wsl`): wraps upstream
 * `ctx.ptcRuntime` in place so Windows workspaces and non-WSL execution hosts
 * stay untouched while WSL workspaces (Layer B placeholders and Layer A UNC)
 * execute `run_code` natively inside the target distro using the upstream
 * `NodePtcRuntime` constructor and its self-contained `lib/process.js` worker
 * staged content-addressed under `$HOME/.cache/dsh-wsl/ptc/`.
 *
 * Control traffic (fd 7) crosses `wsl.exe` through the binary framing launcher
 * (`WSL_PTC_LAUNCHER_SOURCE`). The active marker (`markWslPtcRuntimeActive`)
 * is raised ONLY when `enabled` is true and the worker bundle resolves, keeping
 * `run-code-guard` fail-closed otherwise.
 *
 * This is a TypeScript source built to `lib/ptc-runtime-wsl.js`; edit THIS
 * file and run `pnpm run build` — the artifact under `lib/` is generated, and
 * `pnpm test` fails when it drifts.
 *
 * @module dsh-plugin-wsl-env/ptc-runtime-wsl
 */
import { AsyncLocalStorage } from "node:async_hooks";
import z from "@deepseek-ai/schemastery";
import type { Context } from "@deepseek-ai/cordis";
import type { SandboxExecutionPolicy, SandboxMode } from "@deepseek-ai/dsh-sandbox";
import { type AllowedDeviceName } from "./bwrap.js";
import { spawnWslPtcBridgeProcess } from "./ptc-wsl-bridge.js";
import { type SocketIsolation } from "./socket-isolation.js";
/** Cordis loader row name. */
export declare const name = "ptc-runtime-wsl";
/** Row configuration schema. */
export declare const Config: z<Schemastery.ObjectS<NoInfer<{
    enabled: z<boolean, boolean, "defined">;
    wslPath: z<string, string, "defined">;
    nodePath: z<string, string, "defined">;
    bootstrapNode: z<boolean, boolean, "defined">;
    nodeSource: z<string, string, "defined">;
    ptcBootstrapPath: z<string, string, "defined">;
    remoteWorkspaceStore: z<string, string, "defined">;
}>>, Schemastery.ObjectT<NoInfer<{
    enabled: z<boolean, boolean, "defined">;
    wslPath: z<string, string, "defined">;
    nodePath: z<string, string, "defined">;
    bootstrapNode: z<boolean, boolean, "defined">;
    nodeSource: z<string, string, "defined">;
    ptcBootstrapPath: z<string, string, "defined">;
    remoteWorkspaceStore: z<string, string, "defined">;
}>>, "plain">;
/** Validated row configuration. */
export interface PtcRuntimeWslConfig {
    enabled: boolean;
    wslPath: string;
    nodePath: string;
    bootstrapNode: boolean;
    nodeSource: string;
    ptcBootstrapPath: string;
    remoteWorkspaceStore: string;
}
/** Resolved WSL execution target for one PTC call. */
export interface WslPtcTarget {
    readonly kind: "layer-a" | "layer-b";
    readonly distro: string;
    readonly linuxCwd: string;
    readonly linuxWorkspaceRoot: string;
}
/** Testable dependency seams for {@link apply}. */
export interface PtcRuntimeWslSeams {
    readonly resolveProcessPath?: (bootstrapPath?: string) => string;
    readonly ensureNode?: (options: {
        distro: string;
        wslPath: string;
        nodePath: string;
        bootstrap: boolean;
        nodeSource: string;
        signal?: AbortSignal;
    }) => Promise<string>;
    readonly stageProcess?: (options: {
        distro: string;
        wslPath: string;
        bootstrapPath?: string;
        signal?: AbortSignal;
    }) => Promise<string>;
    readonly stageLauncher?: (options: {
        distro: string;
        wslPath: string;
        signal?: AbortSignal;
    }) => Promise<string>;
    readonly createDistroRuntime?: (options: {
        ctx: Context;
        distro: string;
        kind: "layer-a" | "layer-b";
        linuxNodePath: string;
        stagedProcessPath: string;
        stagedLauncherPath: string;
        inheritedConfig: Record<string, unknown>;
        wslPath: string;
        envPolicy: EffectiveEnvPolicy;
        activeCall: AsyncLocalStorage<ActivePtcCall>;
    }) => Promise<{
        runtime: PtcRuntimeLike;
        dispose: () => Promise<void>;
    }>;
    readonly spawnBridge?: typeof spawnWslPtcBridgeProcess;
    readonly probeRun?: (argv: readonly string[], signal?: AbortSignal) => Promise<string>;
    readonly resolveHome?: (distro: string, wslPath: string, signal?: AbortSignal) => Promise<string>;
}
/** Minimal structural surface of upstream `PtcRuntime`. */
export interface PtcRuntimeLike {
    resolve: (request: Record<string, unknown>) => Record<string, unknown>;
    run: (spec: Record<string, unknown>) => Promise<unknown>;
    release: (owner: object) => Promise<void>;
    registerEnvironmentInitializer: (program: string) => () => Promise<void>;
}
/** Effective policy snapshot merged from `wslEnvironmentPolicy` and row defaults. */
export interface EffectiveEnvPolicy {
    readonly wslPath: string;
    readonly nodePath: string;
    readonly bootstrapNode: boolean;
    readonly nodeSource: string;
    readonly remoteWorkspaceStore: string;
    readonly sandbox: boolean;
    readonly sandboxMode: SandboxMode;
    readonly interopVisibility?: "visible" | "masked" | "disabled";
    readonly networkIsolation: "inherit" | "none";
    readonly socketIsolation: SocketIsolation;
    readonly denyReads: readonly string[];
    readonly allowDevices: readonly AllowedDeviceName[];
    readonly writableRoots: readonly string[];
    readonly writableRootsByDistro: Readonly<Record<string, readonly string[]>>;
    readonly readonlySubpaths: readonly string[];
}
/** Per-invocation call context visible to the distro `subprocess` adapter. */
export interface ActivePtcCall {
    readonly target: WslPtcTarget;
    readonly sandboxPolicy?: SandboxExecutionPolicy;
}
/**
 * Translate a request's `additionalWritableRoots` into Linux POSIX paths for
 * one target distro. Foreign-distro UNC/placeholder paths and Windows drive
 * paths are dropped rather than widened.
 */
export declare function translatePtcAdditionalWritableRoots(roots: readonly string[] | undefined, distro: string, store: string, resolveHostDistro: (hostId: string) => string): string[] | undefined;
/**
 * Determine whether a PTC request targets a WSL workspace (Layer B placeholder
 * or Layer A UNC). Returns `undefined` for Windows local workspaces, non-WSL
 * remote hosts (`ssh-*`), and unreadable markers (which remain fail-closed in
 * `run-code-guard`).
 */
export declare function resolveWslPtcTarget(ctx: Context, config: PtcRuntimeWslConfig, request: {
    cwd?: unknown;
    sandboxPolicy?: unknown;
}): WslPtcTarget | undefined;
/**
 * Re-bind `~/.cache/dsh-wsl/ptc` and `~/.cache/dsh-wsl/environment` read-only
 * whenever a writable bind (`workspaceRoot` or `writableRoots`) covers them.
 */
export declare function ptcCacheReadonlySubpaths(options: {
    workspaceRoot: string;
    writableRoots: readonly string[];
    pluginPaths: readonly (string | undefined)[];
}): string[];
/**
 * Mount the two-world WSL wrapper onto `ctx.ptcRuntime` when enabled and the
 * upstream worker bundle resolves.
 *
 * @param ctx - root Cordis context.
 * @param config - validated plugin config.
 * @param seams - optional dependency overrides for unit and E2E tests.
 */
export declare function apply(ctx: Context, config: PtcRuntimeWslConfig, seams?: PtcRuntimeWslSeams): void;
/** Cordis loader row wrapper. */
export default class WslPtcRuntimeRow {
    static Config: z<Schemastery.ObjectS<NoInfer<{
        enabled: z<boolean, boolean, "defined">;
        wslPath: z<string, string, "defined">;
        nodePath: z<string, string, "defined">;
        bootstrapNode: z<boolean, boolean, "defined">;
        nodeSource: z<string, string, "defined">;
        ptcBootstrapPath: z<string, string, "defined">;
        remoteWorkspaceStore: z<string, string, "defined">;
    }>>, Schemastery.ObjectT<NoInfer<{
        enabled: z<boolean, boolean, "defined">;
        wslPath: z<string, string, "defined">;
        nodePath: z<string, string, "defined">;
        bootstrapNode: z<boolean, boolean, "defined">;
        nodeSource: z<string, string, "defined">;
        ptcBootstrapPath: z<string, string, "defined">;
        remoteWorkspaceStore: z<string, string, "defined">;
    }>>, "plain">;
    constructor(ctx: Context, config: PtcRuntimeWslConfig);
}
