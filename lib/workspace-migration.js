import z from "@deepseek-ai/schemastery";
import { rollbackWorkspaceMigration, runWorkspaceMigration } from "./workspace-migration-core.js";
import { readMigrationJournal, readMigrationRequests, writeMigrationRequests, workspaceMigrationPaths, } from "./workspace-migration-state.js";
export const name = "workspace-migration";
export const inject = ["workspaceRegistry", "execHosts", "execHostOption"];
export const Config = z.object({
    autoMigrate: z.boolean().default(true),
    defaultMode: z.union(["b", "a"]).default("b"),
    remoteWorkspaceStore: z.string().default(""),
});
export class WorkspaceMigrationService {
    ctx;
    config;
    paths;
    now;
    disposed = false;
    constructor(ctx, config, options = {}) {
        this.ctx = ctx;
        this.config = config;
        this.paths = options.paths ?? workspaceMigrationPaths();
        this.now = options.now ?? (() => new Date());
    }
    runtime() {
        return {
            workspaceRegistry: this.ctx.get("workspaceRegistry"),
            execHosts: this.ctx.get("execHosts"),
            execHostOption: this.ctx.get("execHostOption"),
        };
    }
    status() {
        return {
            defaultMode: this.config.defaultMode,
            autoMigrate: this.config.autoMigrate,
            officialBundleAvailable: this.ctx.get("execHostOption") !== undefined,
            journal: readMigrationJournal(this.paths.state) ?? null,
        };
    }
    async start() {
        await waitForWslHosts(this.ctx);
        if (this.disposed)
            return;
        await runWorkspaceMigration(this.runtime(), this.config, { paths: this.paths, now: this.now });
        await this.consumeRequests();
    }
    async consumeRequests() {
        const requests = readMigrationRequests(this.paths.requests);
        if (requests.length === 0)
            return;
        for (const request of requests) {
            if (request.action === "retry") {
                await runWorkspaceMigration(this.runtime(), this.config, { paths: this.paths, now: this.now, only: [request.workspaceId], force: true });
            }
            else {
                await rollbackWorkspaceMigration(this.runtime(), request.workspaceId, { paths: this.paths, now: this.now });
            }
        }
        writeMigrationRequests(this.paths.requests, []);
    }
    async retry(workspaceIds) {
        await runWorkspaceMigration(this.runtime(), this.config, {
            paths: this.paths, now: this.now, ...(workspaceIds === undefined ? {} : { only: workspaceIds }), force: true,
        });
        return this.status();
    }
    async rollback(workspaceId) {
        await rollbackWorkspaceMigration(this.runtime(), workspaceId, { paths: this.paths, now: this.now });
        return this.status();
    }
    dispose() {
        this.disposed = true;
    }
}
async function waitForWslHosts(ctx, timeoutMs = 15_000) {
    const hosts = () => {
        const registry = ctx.get("execHosts");
        return registry?.list?.() ?? [];
    };
    if (hosts().some((entry) => String(entry.handle).startsWith("wsl-")))
        return;
    await new Promise((resolve) => {
        let settled = false;
        const finish = () => {
            if (settled)
                return;
            settled = true;
            off();
            clearTimeout(timer);
            resolve();
        };
        const off = ctx.on("exec-hosts/change", () => {
            if (hosts().some((entry) => String(entry.handle).startsWith("wsl-")))
                finish();
        });
        const timer = setTimeout(finish, timeoutMs);
        timer.unref?.();
    });
}
export function apply(ctx, config) {
    const service = new WorkspaceMigrationService(ctx, config);
    ctx.provide("workspaceMigration", service);
    ctx.effect(() => {
        service.start().catch((error) => {
            reportStartupFailure(ctx, error);
        });
        return () => service.dispose();
    }, "wsl-workspace-migration");
}
function reportStartupFailure(ctx, error) {
    const message = `workspace-migration: startup failed: ${error instanceof Error ? error.message : String(error)}`;
    try {
        if (ctx.logger?.warn !== undefined) {
            ctx.logger.warn(message);
            return;
        }
    }
    catch {
        // Fall through: a throwing logger must not turn the caught failure into
        // another rejection or hide it from the host log.
    }
    try {
        process.stderr.write(`${message}\n`);
    }
    catch {
        // Logging is never worth failing startup over.
    }
}
