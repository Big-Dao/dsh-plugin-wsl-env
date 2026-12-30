/**
 * Pure classification policy for session and workspace modes.
 *
 * A session is classified from the directory it runs in and the preset it
 * currently carries. A workspace is classified from all of its directories.
 * The result names the mode an operator sees and, when the session can be
 * repaired, the mode it should be moved to. Nothing here reads settings,
 * writes a session, or changes a preset: later Host rows and routes consume
 * these decisions.
 *
 * This is a TypeScript source built to `lib/session-mode-policy.js`; edit THIS
 * file and run `pnpm run build` — the artifact under `lib/` is generated, and
 * `pnpm test` fails when it drifts.
 */
import type { WorkspaceMigrationEntryState } from "./workspace-migration-state.js";
export declare const WSL_EXEC_HOST_PRESET = "wsl-exec-host";
export type WorkspaceMode = "wsl-b" | "wsl-a" | "windows" | "mixed" | "unknown";
export type SessionMode = "wsl-b" | "wsl-a" | "legacy-wsl-a" | "legacy-wsl-b" | "invalid" | "windows-access" | "wsl-on-windows" | "windows" | "other" | "unknown";
export type RepairTarget = "wsl-a" | "wsl-b" | "host";
export type WorkspaceTag = "multi-directory" | "windows-access" | "wsl-on-windows" | "bundle-unavailable";
export type MigrationState = WorkspaceMigrationEntryState | "not-needed" | "no-record" | "not-applicable";
export interface ModeAccessPolicy {
    readonly windowsWorkspaces: readonly string[];
    readonly wslWindowsWorkspaces: readonly string[];
    readonly wslPresetId: string;
    readonly wslExecHostPresetId: string;
    readonly hostPresetId?: string;
    readonly hostPresetIds?: readonly string[];
}
export interface SessionModeDecision {
    readonly type: SessionMode;
    readonly repairNeeded: boolean;
    readonly repairTarget?: RepairTarget;
}
export interface WorkspaceModeDecision {
    readonly mode: WorkspaceMode;
    readonly tags: readonly WorkspaceTag[];
}
export declare function isBPlaceholderPath(cwd: unknown): boolean;
export declare function classifySessionMode(input: {
    cwd: string | undefined;
    currentPreset: string | undefined;
    access: ModeAccessPolicy;
}): SessionModeDecision;
export declare function classifyWorkspaceMode(paths: readonly string[], access: ModeAccessPolicy, officialBundleAvailable: boolean): WorkspaceModeDecision;
export declare function workspaceMigrationState(mode: WorkspaceMode, entryState: WorkspaceMigrationEntryState | undefined): MigrationState;
export declare function isModeMismatch(sessionType: SessionMode, workspaceMode: WorkspaceMode): boolean;
export declare function targetPresetId(target: RepairTarget, access: ModeAccessPolicy): string | undefined;
