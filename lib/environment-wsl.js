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
import { validateDenyReadsConfig } from "./deny-reads.js";
import { registerConfiguredWritableRoots } from "./configured-writable-roots.js";
import { validateWritableRootsByDistroConfig, validateWritableRootsConfig } from "./writable-roots.js";
import { markConfinedWslEnvironment } from "./environment-watch.js";
import { createWslEnvironmentTransport } from "./environment-wsl-core.js";
import { SOCKET_ISOLATION_VALUES } from "./socket-isolation.js";
export const name = "environment-wsl";
export const inject = ["execHosts"];
export const Config = z.object({
    distro: z.string().default(""),
    handle: z.string().default(""),
    displayName: z.string().default(""),
    wslPath: z.string().default("wsl.exe"),
    cwd: z.string().default(""),
    sandbox: z.boolean().default(true),
    sandboxMode: z.union(["workspace-write", "read-only", "danger-full-access"]).default("workspace-write"),
    workspaceRoot: z.string().default(""),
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
    daemonRuntime: z.union(["node", "electron"]).default("node"),
    electronPath: z.string().default(""),
    electronVersion: z.string().default(""),
    electronSha256: z.string().default(""),
    electronSource: z.string().default("https://github.com/electron/electron/releases/download"),
    nodePath: z.string().default("node"),
    bootstrapNode: z.boolean().default(true),
    nodeSource: z.string().default("https://nodejs.org/dist"),
    daemonPath: z.string().default(""),
    ripgrepPath: z.string().default(""),
    killGraceMs: z.natural().min(1).default(2000),
});
/**
 * Register a single configured WSL distro on `ctx.execHosts` and clean up
 * on Cordis scope disposal.
 *
 * @param ctx - Cordis plugin context providing `execHosts`.
 * @param config - validated plugin config.
 */
export function apply(ctx, config) {
    const distro = config.distro.trim();
    if (distro.length === 0) {
        throw new Error("environment-wsl: `distro` must be set to a non-empty WSL distro name (use environment-wsl-config for automatic distro discovery).");
    }
    validateDenyReadsConfig(config.denyReads);
    validateWritableRootsConfig(config.writableRoots);
    validateWritableRootsByDistroConfig(config.writableRootsByDistro);
    const execHosts = ctx.get("execHosts");
    if (execHosts === undefined)
        return;
    ctx.effect(() => registerConfiguredWritableRoots({ writableRoots: config.writableRoots, writableRootsByDistro: config.writableRootsByDistro, wslPath: config.wslPath }));
    const handleName = config.handle.trim() || `wsl-${distro}`;
    const displayName = config.displayName.trim() || distro;
    const transport = createWslEnvironmentTransport({
        distro,
        wslPath: config.wslPath,
        cwd: config.cwd.trim() || undefined,
        sandbox: config.sandbox,
        sandboxMode: config.sandboxMode,
        workspaceRoot: config.workspaceRoot.trim() || undefined,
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
        killGraceMs: config.killGraceMs,
    });
    const confined = config.sandbox && config.sandboxMode !== "danger-full-access";
    ctx.effect(() => {
        const unregister = execHosts.register({ handle: execHosts.handle(handleName), displayName }, transport);
        const unmark = confined ? markConfinedWslEnvironment(execHosts, handleName) : () => { };
        return () => {
            unmark();
            unregister();
        };
    }, `environment-wsl:${handleName}`);
}
