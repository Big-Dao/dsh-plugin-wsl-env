import { randomUUID } from "node:crypto";
import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
export const SESSION_MODE_CONVERSION_VERSION = 1;
export function sessionModeConversionPath(env = process.env, home = homedir()) {
    const dshHome = env.DSH_HOME?.trim() || join(home, ".dsh");
    return join(dshHome, "data", "dsh-plugin-wsl-env", "session-mode-conversions.json");
}
function atomicWriteJson(path, value) {
    mkdirSync(dirname(path), { recursive: true });
    const temp = `${path}.${process.pid}.${randomUUID()}.tmp`;
    writeFileSync(temp, `${JSON.stringify(value, null, 2)}\n`, { encoding: "utf8", mode: 0o600 });
    renameSync(temp, path);
}
export function readSessionModeConversions(path) {
    try {
        const parsed = JSON.parse(readFileSync(path, "utf8"));
        if (parsed.version !== SESSION_MODE_CONVERSION_VERSION)
            return undefined;
        if (parsed.entries === null || typeof parsed.entries !== "object" || Array.isArray(parsed.entries))
            return undefined;
        return parsed;
    }
    catch {
        return undefined;
    }
}
export function writeSessionModeConversions(path, journal) {
    atomicWriteJson(path, journal);
}
export function recordSessionModeConversion(path, entry) {
    const current = readSessionModeConversions(path) ?? { version: SESSION_MODE_CONVERSION_VERSION, entries: {} };
    const entries = { ...current.entries, [entry.sessionId]: entry };
    writeSessionModeConversions(path, { version: SESSION_MODE_CONVERSION_VERSION, entries });
}
