/**
 * Host row for the Layer A → Layer B workspace migration: wait for a WSL
 * execution host, run the one-shot migration, and serve status, retry and
 * rollback over the `workspaceMigration` service.
 *
 * @module dsh-plugin-wsl-env/workspace-migration
 */
import type { Context } from "@deepseek-ai/cordis";
import z from "@deepseek-ai/schemastery";
import { type WorkspaceMigrationConfig } from "./workspace-migration-core.js";
import { type WorkspaceMigrationJournal, type WorkspaceMigrationPaths } from "./workspace-migration-state.js";
export declare const name = "workspace-migration";
export declare const inject: string[];
export declare const Config: z<Schemastery.ObjectS<NoInfer<{
    autoMigrate: z<boolean, boolean, "defined">;
    defaultMode: z<"a" | "b", "a" | "b", "defined">;
    remoteWorkspaceStore: z<string, string, "defined">;
}>>, Schemastery.ObjectT<NoInfer<{
    autoMigrate: z<boolean, boolean, "defined">;
    defaultMode: z<"a" | "b", "a" | "b", "defined">;
    remoteWorkspaceStore: z<string, string, "defined">;
}>>, "plain">;
/**
 * The retry waited its readiness window for a WSL execution host and none
 * became ready. The HTTP route maps this stable code to 503 instead of
 * guessing from the message text, so a client can tell a waitable busy
 * condition from a real service failure.
 */
export declare class WorkspaceMigrationBusyError extends Error {
    readonly code = "WORKSPACE_MIGRATION_BUSY";
    constructor(message?: string);
}
/**
 * The retry/again request needs the official Execution Host bundle, which is
 * not present in this composition. The request was not run and no workspace
 * was changed; a queued CLI request stays in the queue for a later start.
 */
export declare class WorkspaceMigrationBundleError extends Error {
    readonly code = "WORKSPACE_MIGRATION_BUNDLE_UNAVAILABLE";
    constructor(message?: string);
}
export interface WorkspaceMigrationStatus {
    readonly defaultMode: "a" | "b";
    readonly autoMigrate: boolean;
    readonly officialBundleAvailable: boolean;
    readonly journal: WorkspaceMigrationJournal | null;
}
type ServiceOptions = {
    readonly paths?: WorkspaceMigrationPaths;
    readonly now?: () => Date;
    readonly readinessTimeoutMs?: number;
};
export declare class WorkspaceMigrationService {
    private readonly ctx;
    private readonly config;
    private readonly paths;
    private readonly now;
    private readonly readinessTimeoutMs;
    private disposed;
    private tail;
    constructor(ctx: Context, config: WorkspaceMigrationConfig, options?: ServiceOptions);
    private enqueue;
    private runtime;
    private hasOfficialBundle;
    status(): WorkspaceMigrationStatus;
    start(): Promise<void>;
    private consumeRequests;
    private runRetry;
    private runRollback;
    retry(workspaceIds?: readonly string[]): Promise<WorkspaceMigrationStatus>;
    rollback(workspaceId: string): Promise<WorkspaceMigrationStatus>;
    dispose(): void;
}
/** Whether any WSL execution host is registered, by record or by the `wsl-` convention. */
export declare function hasWslHost(ctx: Context): boolean;
export declare function apply(ctx: Context, config: WorkspaceMigrationConfig): void;
export {};
