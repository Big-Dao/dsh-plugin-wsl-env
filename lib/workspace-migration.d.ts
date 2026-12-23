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
    status(): WorkspaceMigrationStatus;
    start(): Promise<void>;
    private consumeRequests;
    private runRetry;
    private runRollback;
    retry(workspaceIds?: readonly string[]): Promise<WorkspaceMigrationStatus>;
    rollback(workspaceId: string): Promise<WorkspaceMigrationStatus>;
    dispose(): void;
}
export declare function apply(ctx: Context, config: WorkspaceMigrationConfig): void;
export {};
