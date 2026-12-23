export declare const WORKSPACE_MIGRATION_VERSION = 1;
export declare const WORKSPACE_MIGRATION_STATE_VERSION = 1;
/**
 * `pending` means the target resources were durably journaled before the
 * workspace environment write; a crash can leave it behind until the next
 * startup reconciles the current resources against `before`/`after`.
 */
export type WorkspaceMigrationEntryState = "migrated" | "skipped" | "failed" | "rolledBack" | "pending";
export interface WorkspaceMigrationResource {
    readonly kind: "dir";
    readonly path: string;
}
export interface WorkspaceMigrationEntry {
    readonly workspaceId: string;
    readonly environmentId: string;
    readonly title: string;
    readonly before: readonly WorkspaceMigrationResource[];
    readonly after?: readonly WorkspaceMigrationResource[];
    readonly host?: string;
    readonly remoteCwd?: string;
    readonly state: WorkspaceMigrationEntryState;
    readonly reason?: string;
    readonly updatedAt: string;
}
export interface WorkspaceMigrationJournal {
    readonly version: number;
    readonly migrationVersion: number;
    readonly startedAt: string;
    readonly completedAt?: string;
    readonly entries: Readonly<Record<string, WorkspaceMigrationEntry>>;
}
export interface WorkspaceMigrationRequest {
    readonly action: "retry" | "rollback";
    readonly workspaceId: string;
    readonly requestedAt: string;
}
export interface WorkspaceMigrationPaths {
    readonly state: string;
    readonly requests: string;
}
export declare function workspaceMigrationPaths(env?: Readonly<Record<string, string | undefined>>, home?: string): WorkspaceMigrationPaths;
export declare function readMigrationJournal(path: string): WorkspaceMigrationJournal | undefined;
export declare function writeMigrationJournal(path: string, journal: WorkspaceMigrationJournal): void;
export declare function readMigrationRequests(path: string): WorkspaceMigrationRequest[];
export declare function writeMigrationRequests(path: string, requests: readonly WorkspaceMigrationRequest[]): void;
export declare function appendMigrationRequest(path: string, request: WorkspaceMigrationRequest): void;
