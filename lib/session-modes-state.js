import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { atomicWriteJson, resolveDshHome } from "./state-io.js";
export const SESSION_MODE_CONVERSION_VERSION = 1;
export function sessionModeConversionPath(env = process.env, home = homedir()) {
    return join(resolveDshHome(env, home), "data", "dsh-plugin-wsl-env", "session-mode-conversions.json");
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
