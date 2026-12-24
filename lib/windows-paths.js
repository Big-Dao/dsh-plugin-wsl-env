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
import { mappingForDistro, parseWslDriveMappings, } from "./windows-path-core.js";
import { isWslUnc, uncToPosix } from "./paths.js";
import { distroFromWslHandle } from "./remote-terminal.js";
import { mapRemoteWorkspaceLocalPathSync, resolveRemoteWorkspaceStore } from "./remote-workspace-files.js";
export { mappedWindowsPath, mappingForDistro, parseWslDriveMappings, parseMappedDriveRecord, parseWslUnc, } from "./windows-path-core.js";
/** Authenticated exact-Fetch route serving the current mapping view. */
export const WINDOWS_PATHS_PATH = "/api/wsl-env/windows-paths";
/** Runtime-context entry name; unique to this plugin. */
export const WINDOWS_PATHS_CONTEXT = "wsl:windows-paths";
/** Validated row config. */
export const Config = z.object({
    enabled: z.boolean().default(true),
    refreshMs: z.natural().default(5_000),
    probeTimeoutMs: z.natural().min(100).default(8_000),
    remoteWorkspaceStore: z.string().default(""),
});
/** The PowerShell query is fixed: no user input is interpolated into it. */
const DETECT_SCRIPT = [
    "$ErrorActionPreference='Stop'",
    "[Console]::OutputEncoding=[System.Text.UTF8Encoding]::new($false)",
    "$rows=@(Get-CimInstance Win32_MappedLogicalDisk | Select-Object DeviceID,ProviderName)",
    "ConvertTo-Json -InputObject $rows -Compress",
].join("; ");
/** Output above this bound is not a mapping list and is refused. */
const MAX_PROBE_OUTPUT_BYTES = 64 * 1024;
/**
 * Query Windows' mapped logical disks and return their JSON representation.
 * @param options - timeout and process-launch seams, injectable for tests.
 * @returns raw probe stdout.
 */
export function probeWindowsMappedDrives(options = {}) {
    const platform = options.platform ?? process.platform;
    if (platform !== "win32")
        return Promise.resolve("[]");
    const spawnChild = options.spawnChild ?? spawn;
    const timeoutMs = options.timeoutMs ?? 8_000;
    return new Promise((resolve, reject) => {
        let settled = false;
        let stdout = "";
        let stderr = "";
        let child;
        try {
            child = spawnChild("powershell.exe", [
                "-NoLogo", "-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-Command", DETECT_SCRIPT,
            ], { windowsHide: true, stdio: ["ignore", "pipe", "pipe"] });
        }
        catch (error) {
            reject(error instanceof Error ? error : new Error(String(error)));
            return;
        }
        const finish = (error, output = "") => {
            if (settled)
                return;
            settled = true;
            clearTimeout(timer);
            if (error === undefined)
                resolve(output);
            else
                reject(error);
        };
        const timer = setTimeout(() => {
            try {
                child.kill();
            }
            catch { /* already gone */ }
            finish(new Error(`mapped-drive probe timed out after ${timeoutMs} ms`));
        }, timeoutMs);
        child.stdout?.setEncoding("utf8");
        child.stderr?.setEncoding("utf8");
        child.stdout?.on("data", (chunk) => {
            if (Buffer.byteLength(stdout, "utf8") + Buffer.byteLength(chunk, "utf8") > MAX_PROBE_OUTPUT_BYTES) {
                try {
                    child.kill();
                }
                catch { /* already gone */ }
                finish(new Error("mapped-drive probe output exceeded its bound"));
                return;
            }
            stdout += chunk;
        });
        child.stderr?.on("data", (chunk) => { stderr += chunk; });
        child.once("error", (error) => { finish(error); });
        child.once("close", (code) => {
            if (code === 0)
                finish(undefined, stdout);
            else
                finish(new Error(stderr.trim() || `mapped-drive probe exited with code ${String(code)}`));
        });
    });
}
/**
 * Detect WSL drives and parse them into the public mapping shape.
 * @param options - probe seams.
 * @returns working mappings, never throws for an unparsable probe output.
 */
export async function detectWindowsWslDrives(options = {}) {
    return parseWslDriveMappings(await probeWindowsMappedDrives(options));
}
/** Coalescing, TTL-cached view of the machine's WSL drive mappings. */
export class WindowsPathMapCache {
    options;
    /** Current public view; the same object is returned until a detection settles. */
    view = { checkedAt: null, mappings: [] };
    /** One in-flight detection shared by every caller. */
    pending;
    /** Detection TTL. */
    refreshMs;
    /** Clock seam. */
    now;
    /**
     * @param options - reader, cache lifetime, clock and timeout.
     */
    constructor(options = {}) {
        this.options = options;
        this.refreshMs = options.refreshMs ?? 5_000;
        this.now = options.now ?? Date.now;
    }
    /** Last published view, without starting a probe. */
    snapshot() {
        return this.view;
    }
    /**
     * Refresh when forced, stale, or never checked; concurrent callers share one probe.
     * A failed refresh keeps the previous good mappings and records the failure.
     * @param force - ignore the TTL (the browser's explicit refresh gesture).
     * @returns the published view after this call.
     */
    async refresh(force = false) {
        if (this.pending !== undefined)
            return this.pending;
        const last = this.view.checkedAt;
        if (!force && last !== null && this.now() - last < this.refreshMs)
            return this.view;
        this.pending = this.detect().finally(() => { this.pending = undefined; });
        return this.pending;
    }
    async detect() {
        const checkedAt = this.now();
        try {
            const reader = this.options.reader ?? (() => detectWindowsWslDrives({ timeoutMs: this.options.timeoutMs }));
            const mappings = await reader();
            this.view = { checkedAt, mappings: [...mappings] };
        }
        catch (error) {
            this.view = {
                checkedAt,
                mappings: this.view.mappings,
                error: error instanceof Error ? error.message : String(error),
            };
        }
        return this.view;
    }
}
function json(payload, status = 200) {
    return new Response(JSON.stringify(payload), {
        status,
        headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" },
    });
}
/**
 * Create the mapping route handler.
 * @param cache - the same cache whose view drives the WSL prompt guidance.
 * @returns a GET handler returning the current {@link WindowsPathMapView}.
 */
export function createWindowsPathsHandler(cache) {
    return async (request) => {
        if (request.method !== "GET")
            return json({ error: "method not allowed" }, 405);
        const force = new URL(request.url).searchParams.get("refresh") === "1";
        const view = await cache.refresh(force);
        return json(view);
    };
}
/**
 * Model guidance for one mapped distribution. It affects prose links only;
 * shell commands, tool arguments, code and file contents keep WSL paths.
 * @param mapping - the distribution's chosen drive mapping.
 * @returns one prompt-context contribution.
 */
export function windowsPathGuidance(mapping) {
    return `Windows drive ${mapping.drive} is mapped to the root of WSL distribution ${mapping.distro}. `
        + `When a reply links to a file inside this distribution for the user to preview in DSH, prefer the mapped Windows path in Markdown links, for example [label](<${mapping.drive}\\path\\to\\file.md>). `
        + "Use this Windows spelling only in user-facing Markdown links; keep WSL paths in tool arguments, shell commands, code, and file contents.";
}
/**
 * Mount the prompt context and mapping route.
 * @param ctx - the plugin row context.
 * @param config - validated config.
 * @param deps - optional deterministic collaborators for unit tests.
 */
export function apply(ctx, config = {}, deps = {}) {
    if (config.enabled === false)
        return;
    const cache = deps.cache ?? new WindowsPathMapCache({
        refreshMs: config.refreshMs,
        timeoutMs: config.probeTimeoutMs,
    });
    const debug = (message) => ctx.logger?.debug?.(message);
    const installed = new WeakSet();
    const remoteStore = resolveRemoteWorkspaceStore(config.remoteWorkspaceStore);
    const distroOfCwd = (cwd) => {
        if (cwd === undefined)
            return undefined;
        if (isWslUnc(cwd))
            return uncToPosix(cwd)?.distro;
        if (remoteStore.length === 0)
            return undefined;
        try {
            const mapped = mapRemoteWorkspaceLocalPathSync(remoteStore, cwd);
            if (mapped === undefined)
                return undefined;
            const inferred = distroFromWslHandle(mapped.host);
            if (inferred.length > 0)
                return inferred;
            const execHosts = ctx.get?.("execHosts");
            const display = execHosts?.get?.(mapped.host)?.displayName;
            return typeof display === "string" && display.trim().length > 0 && !/\s/u.test(display.trim())
                ? display.trim()
                : undefined;
        }
        catch {
            return undefined;
        }
    };
    const install = (agent) => {
        if (typeof agent !== "object" || agent === null || installed.has(agent))
            return;
        const cwd = agent.session?.header?.cwd;
        const distro = distroOfCwd(cwd);
        const agentCtx = agent.ctx;
        if (distro === undefined || agentCtx === undefined || typeof agentCtx.inject !== "function")
            return;
        installed.add(agent);
        try {
            agentCtx.inject(["systemPrompt"], (scope) => {
                const systemPrompt = scope.systemPrompt;
                systemPrompt.context({
                    name: WINDOWS_PATHS_CONTEXT,
                    order: (systemPrompt.getContextOrder?.("WORKING_DIRECTORY") ?? 200) + 1,
                    required: false,
                    interpolate: false,
                    text: () => {
                        const view = cache.snapshot();
                        if (view.checkedAt === null)
                            void cache.refresh().catch(() => undefined);
                        const mapping = mappingForDistro(view.mappings, distro);
                        return mapping === undefined ? "" : windowsPathGuidance(mapping);
                    },
                });
            });
        }
        catch (error) {
            debug(`wsl-windows-paths: could not install prompt context (${error?.message ?? String(error)})`);
        }
        // Warm the view before the first assembled step; a pending probe is shared.
        void cache.refresh().catch(() => undefined);
    };
    ctx.on?.("agent/created", (payload) => {
        const agent = payload?.agent;
        if (agent !== undefined)
            install(agent);
    });
    try {
        const agents = ctx.get?.("agents");
        for (const agent of agents?.list?.() ?? [])
            install(agent);
    }
    catch (error) {
        debug(`wsl-windows-paths: could not sweep live agents (${error?.message ?? String(error)})`);
    }
    if (typeof ctx.inject !== "function")
        return;
    try {
        ctx.inject(["connection"], (scope) => {
            const connection = scope.connection ?? scope.get?.("connection");
            if (connection === undefined || typeof connection.fetch?.register !== "function")
                return;
            const dispose = connection.fetch.register({
                path: WINDOWS_PATHS_PATH,
                methods: ["GET"],
                requestBody: "buffered",
                fetch: createWindowsPathsHandler(cache),
            });
            scope.effect?.(() => () => { void dispose(); }, `wsl-windows-paths: ${WINDOWS_PATHS_PATH}`);
        });
    }
    catch (error) {
        debug(`wsl-windows-paths: could not mount the mapping route (${error?.message ?? String(error)})`);
    }
}
