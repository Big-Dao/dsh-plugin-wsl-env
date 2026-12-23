import type { WorkspaceRegistry } from "@deepseek-ai/dsh-workspace";
import { type WorkspaceMigrationJournal, type WorkspaceMigrationPaths } from "./workspace-migration-state.js";
/** Runtime switches that opt out of or enable the automatic Layer B default. */
export interface WorkspaceMigrationConfig {
    readonly autoMigrate: boolean;
    readonly defaultMode: "a" | "b";
    readonly remoteWorkspaceStore: string;
}
/** The host services the migration reads and rewrites. */
export interface WorkspaceMigrationRuntime {
    readonly workspaceRegistry: Pick<WorkspaceRegistry, "list" | "environments">;
    readonly execHosts: {
        list(): readonly {
            handle?: unknown;
        }[];
    };
    readonly execHostOption: unknown;
}
/** Per-run overrides and test seams. */
export interface WorkspaceMigrationOptions {
    readonly paths?: WorkspaceMigrationPaths;
    readonly now?: () => Date;
    readonly only?: readonly string[];
    readonly force?: boolean;
}
/** One run's outcome: the journal plus the workspace ids it touched. */
export interface WorkspaceMigrationResult {
    readonly journal: WorkspaceMigrationJournal | undefined;
    readonly migrated: readonly string[];
    readonly skipped: readonly string[];
    readonly failed: readonly string[];
}
/**
 * Migrate eligible Layer A workspaces to their Layer B placeholder, once.
 * A completed journal stops later runs unless `force` is set. A force run
 * retries failed/skipped entries and rolled-back candidates, but it never
 * overwrites an already migrated entry; failures are isolated per workspace
 * and recorded for retry or rollback.
 *
 * Each candidate is durably written as `pending` with its `before`, target
 * `after`, `environmentId`, `host` and `remoteCwd` *before* the environment
 * write, so a crash or a failed state write still leaves the rollback basis.
 * Startup reconciles any pending entry from the current environment
 * resources. `completedAt` is withheld while any pending entry is unresolved.
 * @param runtime - host services supplying workspaces, environments and hosts.
 * @param config - migration switches and the remote-workspace store.
 * @param options - optional paths, clock, id filter and force flag.
 * @returns the journal and the ids migrated, skipped and failed this run.
 */
export declare function runWorkspaceMigration(runtime: WorkspaceMigrationRuntime, config: WorkspaceMigrationConfig, options?: WorkspaceMigrationOptions): Promise<WorkspaceMigrationResult>;
/**
 * Restore one migrated workspace's original directory resources and record the
 * rollback in the journal. Only a journaled `migrated` entry is eligible.
 * @param runtime - host services; `environments.setResources` performs the write.
 * @param workspaceId - workspace whose journal entry names the original resources.
 * @param options - optional paths and clock.
 * @returns whether a rollback was written.
 */
export declare function rollbackWorkspaceMigration(runtime: WorkspaceMigrationRuntime, workspaceId: string, options?: WorkspaceMigrationOptions): Promise<boolean>;
