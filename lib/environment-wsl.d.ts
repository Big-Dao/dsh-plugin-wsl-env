/**
 * Cordis provider `environment-wsl`: registers one named WSL distro as an
 * official `ctx.execHosts` execution host using
 * `@deepseek-ai/dsh-exec-host/daemon.js` inside a distro-side `bwrap`
 * profile (and optional systemd user scope).
 *
 * This is a TypeScript source built to `lib/environment-wsl.js`; edit THIS
 * file and run `pnpm run build` — the artifact under `lib/` is generated, and
 * `pnpm test` fails when it drifts.
 *
 * @module dsh-plugin-wsl-env/environment-wsl
 */
import z from "@deepseek-ai/schemastery";
import type { Context } from "@deepseek-ai/cordis";
import { type WslEnvironmentSharedConfig } from "./environment-wsl-schema.js";
/** Configuration schema for {@link apply}. */
export interface WslEnvironmentConfig extends WslEnvironmentSharedConfig {
    /** Target WSL distro name (required). */
    distro: string;
    /** Optional handle override; defaults to `wsl-${distro}`. */
    handle: string;
    /** Optional user-facing label; defaults to `distro`. */
    displayName: string;
    /** WSL-native working directory inside the distro (Linux or same-distro UNC); empty defaults to distro home. */
    cwd: string;
    /** Explicit WSL-native Linux/same-distro UNC workspace root; defaults to cwd/home. */
    workspaceRoot: string;
}
export declare const name = "environment-wsl";
export declare const inject: string[];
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
    distro: z<string, string, "defined">;
    handle: z<string, string, "defined">;
    displayName: z<string, string, "defined">;
    cwd: z<string, string, "defined">;
    workspaceRoot: z<string, string, "defined">;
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
    distro: z<string, string, "defined">;
    handle: z<string, string, "defined">;
    displayName: z<string, string, "defined">;
    cwd: z<string, string, "defined">;
    workspaceRoot: z<string, string, "defined">;
}>>, "plain">;
/**
 * Register a single configured WSL distro on `ctx.execHosts` and clean up
 * on Cordis scope disposal.
 *
 * @param ctx - Cordis plugin context providing `execHosts`.
 * @param config - validated plugin config.
 */
export declare function apply(ctx: Context, config: WslEnvironmentConfig): void;
