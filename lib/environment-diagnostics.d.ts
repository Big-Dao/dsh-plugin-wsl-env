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
/** User-facing preparation phase for the managed Electron runtime. */
export type RuntimePreparationPhase = "checking" | "downloading" | "verifying" | "installing" | "dependencies" | "probing" | "ready" | "error";
/** Progress event emitted while preparing a distro's Electron runtime. */
export interface RuntimePreparationEvent {
    distro: string;
    phase: RuntimePreparationPhase;
    loadedBytes?: number;
    totalBytes?: number;
    message?: string;
    timestamp: number;
}
/** Record and publish one runtime preparation event. @param event - progress to store. */
export declare function reportRuntimeProgress(event: RuntimePreparationEvent): void;
/** Return the latest runtime preparation state for each distro. */
export declare function runtimePreparationSnapshots(): RuntimePreparationEvent[];
/** Clear all in-memory preparation state and managed install in-flight maps (tests / plugin reload). */
export declare function resetRuntimePreparation(): void;
/** Last diagnostic stage observed for one remote Session's workspace-changes recorder. */
export interface WorkspaceChangesDiagnostic {
    sessionId: string;
    stage: string;
    error?: string;
    entries?: number;
    timestamp: number;
}
/** Record the latest non-secret recorder diagnostic stage. @param sessionId - Session or "global". @param stage - stable stage/error marker. @param detail - optional error text or entry count. */
export declare function reportWorkspaceChangesDiagnostic(sessionId: string, stage: string, detail?: string | number): void;
/** Return latest workspace-changes diagnostics per Session. */
export declare function workspaceChangesDiagnosticSnapshots(): WorkspaceChangesDiagnostic[];
/** Clear diagnostics (tests). */
export declare function resetWorkspaceChangesDiagnostics(): void;
