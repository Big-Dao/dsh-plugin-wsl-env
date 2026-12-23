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
import type Schema from "@deepseek-ai/schemastery";
import type { Context } from "@deepseek-ai/cordis";
import { type SocketIsolation } from "./socket-isolation.js";
/** Configuration schema for {@link apply}. */
export interface WslEnvironmentConfig {
    /** Target WSL distro name (required). */
    distro: string;
    /** Optional handle override; defaults to `wsl-${distro}`. */
    handle: string;
    /** Optional user-facing label; defaults to `distro`. */
    displayName: string;
    /** Path to `wsl.exe` (or `.mjs` test fake). */
    wslPath: string;
    /** WSL-native working directory inside the distro (Linux or same-distro UNC); empty defaults to distro home. */
    cwd: string;
    /** Wrap daemon inside distro `bwrap`; fail closed when true. */
    sandbox: boolean;
    /** Sandbox mode for `bwrap`. */
    sandboxMode: "workspace-write" | "read-only" | "danger-full-access";
    /** Explicit WSL-native Linux/same-distro UNC workspace root; defaults to cwd/home. */
    workspaceRoot: string;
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
    /** Node binary name/path inside distro. */
    nodePath: string;
    /** Install the pinned managed Node when the distro Node is missing/unsupported. */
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
export declare const name = "environment-wsl";
export declare const inject: string[];
export declare const Config: z<Schemastery.ObjectS<NoInfer<{
    distro: z<string, string, "defined">;
    handle: z<string, string, "defined">;
    displayName: z<string, string, "defined">;
    wslPath: z<string, string, "defined">;
    cwd: z<string, string, "defined">;
    sandbox: z<boolean, boolean, "defined">;
    sandboxMode: z<"workspace-write" | "read-only" | "danger-full-access", "workspace-write" | "read-only" | "danger-full-access", "defined">;
    workspaceRoot: z<string, string, "defined">;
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
    distro: z<string, string, "defined">;
    handle: z<string, string, "defined">;
    displayName: z<string, string, "defined">;
    wslPath: z<string, string, "defined">;
    cwd: z<string, string, "defined">;
    sandbox: z<boolean, boolean, "defined">;
    sandboxMode: z<"workspace-write" | "read-only" | "danger-full-access", "workspace-write" | "read-only" | "danger-full-access", "defined">;
    workspaceRoot: z<string, string, "defined">;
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
 * Register a single configured WSL distro on `ctx.execHosts` and clean up
 * on Cordis scope disposal.
 *
 * @param ctx - Cordis plugin context providing `execHosts`.
 * @param config - validated plugin config.
 */
export declare function apply(ctx: Context, config: WslEnvironmentConfig): void;
