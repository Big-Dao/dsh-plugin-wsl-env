/**
 * In-memory preparation progress and workspace-changes recorder diagnostics
 * reported by the environment provider and read by `status` / session modes.
 * Never persists credentials or file contents.
 *
 * This is a TypeScript source built to `lib/environment-diagnostics.js`; edit
 * THIS file and run `pnpm run build` — the artifact under `lib/` is generated,
 * and `pnpm test` fails when it drifts.
 *
 * @module dsh-plugin-wsl-env/environment-diagnostics
 */
import { join } from "node:path";
import { atomicWriteJson, resolveDshHome } from "./state-io.js";
import { clearManagedInstallInFlight } from "./environment-install-caches.js";
/** Latest in-memory preparation state per distro. Never persists credentials or file contents. */
const runtimePreparationStates = new Map();
/** Record and publish one runtime preparation event. @param event - progress to store. */
export function reportRuntimeProgress(event) { runtimePreparationStates.set(event.distro || "default", event); }
/** Return the latest runtime preparation state for each distro. */
export function runtimePreparationSnapshots() { return [...runtimePreparationStates.values()].map((entry) => ({ ...entry })); }
/** Clear all in-memory preparation state and managed install in-flight maps (tests / plugin reload). */
export function resetRuntimePreparation() {
    runtimePreparationStates.clear();
    clearManagedInstallInFlight();
}
const workspaceChangesDiagnostics = new Map();
/** Record the latest non-secret recorder diagnostic stage. @param sessionId - Session or "global". @param stage - stable stage/error marker. @param detail - optional error text or entry count. */
export function reportWorkspaceChangesDiagnostic(sessionId, stage, detail) {
    const prior = workspaceChangesDiagnostics.get(sessionId);
    workspaceChangesDiagnostics.set(sessionId, { sessionId, stage, timestamp: Date.now(), ...(typeof detail === "string" ? { error: detail.slice(0, 500) } : {}), ...(typeof detail === "number" ? { entries: detail } : {}) });
    void prior;
    // Desktop Host has Electron in process.versions; automated Node tests stay
    // in memory unless they opt into a temporary diagnostic file explicitly.
    const override = (process.env.DSH_WSL_DIAGNOSTIC_FILE ?? "").trim();
    if (override.length === 0 && typeof process.versions.electron !== "string")
        return;
    try {
        const file = override || join(resolveDshHome(), "cache", "dsh-plugin-wsl-env", "workspace-changes-status.json");
        atomicWriteJson(file, { version: 1, updatedAt: Date.now(), sessions: workspaceChangesDiagnosticSnapshots() }, { pretty: false });
    }
    catch { /* diagnostics are advisory and never fail a turn */ }
}
/** Return latest workspace-changes diagnostics per Session. */
export function workspaceChangesDiagnosticSnapshots() { return [...workspaceChangesDiagnostics.values()].map((entry) => ({ ...entry })); }
/** Clear diagnostics (tests). */
export function resetWorkspaceChangesDiagnostics() { workspaceChangesDiagnostics.clear(); }
