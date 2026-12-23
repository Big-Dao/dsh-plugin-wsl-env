import { randomUUID } from "node:crypto";
import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
export const WORKSPACE_MIGRATION_VERSION = 1;
export const WORKSPACE_MIGRATION_STATE_VERSION = 1;
export function workspaceMigrationPaths(env = process.env, home = homedir()) {
    const dshHome = env.DSH_HOME?.trim() || join(home, ".dsh");
    const dir = join(dshHome, "data", "dsh-plugin-wsl-env");
    return { state: join(dir, "workspace-migration.json"), requests: join(dir, "workspace-migration-requests.json") };
}
function atomicWriteJson(path, value) {
    mkdirSync(dirname(path), { recursive: true });
    const temp = `${path}.${process.pid}.${randomUUID()}.tmp`;
    writeFileSync(temp, `${JSON.stringify(value, null, 2)}\n`, { encoding: "utf8", mode: 0o600 });
    renameSync(temp, path);
}
export function readMigrationJournal(path) {
    try {
        const parsed = JSON.parse(readFileSync(path, "utf8"));
        if (parsed.version !== WORKSPACE_MIGRATION_STATE_VERSION || parsed.migrationVersion !== WORKSPACE_MIGRATION_VERSION)
            return undefined;
        if (parsed.entries === null || typeof parsed.entries !== "object" || Array.isArray(parsed.entries))
            return undefined;
        if (typeof parsed.startedAt !== "string")
            return undefined;
        return parsed;
    }
    catch {
        return undefined;
    }
}
export function writeMigrationJournal(path, journal) {
    atomicWriteJson(path, journal);
}
export function readMigrationRequests(path) {
    try {
        const parsed = JSON.parse(readFileSync(path, "utf8"));
        if (!Array.isArray(parsed))
            return [];
        return parsed.filter((item) => {
            if (item === null || typeof item !== "object")
                return false;
            const row = item;
            return (row.action === "retry" || row.action === "rollback")
                && typeof row.workspaceId === "string"
                && typeof row.requestedAt === "string";
        });
    }
    catch {
        return [];
    }
}
export function writeMigrationRequests(path, requests) {
    atomicWriteJson(path, requests);
}
export function appendMigrationRequest(path, request) {
    const current = readMigrationRequests(path).filter((item) => !(item.action === request.action && item.workspaceId === request.workspaceId));
    current.push(request);
    writeMigrationRequests(path, current);
}
