/**
 * Shared configuration interface, Schemastery field definitions, default daemon
 * runtime helper, and transport option builder for `environment-wsl` and
 * `environment-wsl-config`.
 *
 * This is a TypeScript source built to `lib/environment-wsl-schema.js`; edit
 * THIS file and run `pnpm run build` — the artifact under `lib/` is generated,
 * and `pnpm test` fails when it drifts.
 *
 * @module dsh-plugin-wsl-env/environment-wsl-schema
 */
import z from "@deepseek-ai/schemastery";
import { SOCKET_ISOLATION_VALUES } from "./socket-isolation.js";
/** Default daemon runtime: Electron on Electron Desktop hosts (matching `node:v8` frames), Node otherwise. */
export function defaultDaemonRuntime(versions = process.versions) {
    return typeof versions.electron === "string" && versions.electron.length > 0 ? "electron" : "node";
}
/** Schemastery field definitions shared by `environment-wsl` and `environment-wsl-config`. */
export const WSL_ENVIRONMENT_SHARED_SCHEMA = {
    wslPath: z.string().default("wsl.exe"),
    sandbox: z.boolean().default(true),
    sandboxMode: z.union(["workspace-write", "read-only", "danger-full-access"]).default("workspace-write"),
    sessionSandbox: z.union([z.boolean(), z.const("auto")]).default("auto"),
    maskWindowsDrive: z.boolean().default(false),
    interopVisibility: z.union(["visible", "masked", "disabled"]),
    socketIsolation: z.union([...SOCKET_ISOLATION_VALUES]).default("off"),
    denyReads: z.array(z.string()).default([]),
    networkIsolation: z.union(["inherit", "none"]).default("inherit"),
    writableRoots: z.array(z.string()).default([]),
    /**
     * Per-distro overrides of `writableRoots`: a distro named here binds exactly
     * that list instead, and an empty list binds nothing extra there. These rows
     * bind physical Linux paths, so entries are used verbatim.
     */
    writableRootsByDistro: z.dict(z.array(z.string())).default({}),
    readonlySubpaths: z.array(z.string()).default([]),
    autoInstallSystemLibs: z.boolean().default(false),
    daemonRuntime: z.union(["node", "electron"]).default(defaultDaemonRuntime()),
    electronPath: z.string().default(""),
    electronVersion: z.string().default(""),
    electronSha256: z.string().default(""),
    electronSource: z.string().default("https://github.com/electron/electron/releases/download"),
    nodePath: z.string().default("node"),
    bootstrapNode: z.boolean().default(true),
    nodeSource: z.string().default("https://nodejs.org/dist"),
    daemonPath: z.string().default(""),
    ripgrepPath: z.string().default(""),
    bootstrapRipgrep: z.boolean().default(true),
    ripgrepSource: z.string().default("https://registry.npmjs.org"),
    killGraceMs: z.natural().min(1).default(2000),
};
/** Normalize shared configuration into transport options excluding `distro`, `cwd`, and `workspaceRoot`. */
export function buildWslEnvironmentTransportOptions(config) {
    return {
        wslPath: config.wslPath,
        sandbox: config.sandbox,
        sandboxMode: config.sandboxMode,
        sessionSandbox: config.sessionSandbox,
        maskWindowsDrive: config.maskWindowsDrive,
        interopVisibility: config.interopVisibility,
        socketIsolation: config.socketIsolation,
        denyReads: config.denyReads,
        networkIsolation: config.networkIsolation,
        writableRoots: config.writableRoots,
        writableRootsByDistro: config.writableRootsByDistro,
        readonlySubpaths: config.readonlySubpaths,
        autoInstallSystemLibs: config.autoInstallSystemLibs === true,
        daemonRuntime: config.daemonRuntime,
        electronPath: config.electronPath.trim() || undefined,
        electronVersion: config.electronVersion.trim() || undefined,
        electronSha256: config.electronSha256.trim() || undefined,
        electronSource: config.electronSource,
        nodePath: config.nodePath,
        bootstrapNode: config.bootstrapNode,
        nodeSource: config.nodeSource,
        daemonPath: config.daemonPath.trim() || undefined,
        ripgrepPath: config.ripgrepPath.trim() || undefined,
        bootstrapRipgrep: config.bootstrapRipgrep,
        ripgrepSource: config.ripgrepSource,
        killGraceMs: config.killGraceMs,
    };
}
