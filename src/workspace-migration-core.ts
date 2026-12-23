/**
 * Layer A → Layer B workspace migration: run the planned placeholder
 * migrations once, record each outcome in the journal, and roll a migrated
 * workspace back to its original directory resources.
 *
 * @module dsh-plugin-wsl-env/workspace-migration-core
 */
import type { EnvironmentId, EnvironmentResource, WorkspaceRegistry } from "@deepseek-ai/dsh-workspace";
import { createRemoteWorkspacePlaceholder } from "./remote-workspace-entry.js";
import { resolveRemoteWorkspaceStore } from "./remote-workspace-files.js";
import { planWorkspaceMigrations, type MigrationWorkspaceInput } from "./workspace-migration-plan.js";
import {
  WORKSPACE_MIGRATION_STATE_VERSION,
  WORKSPACE_MIGRATION_VERSION,
  readMigrationJournal,
  writeMigrationJournal,
  workspaceMigrationPaths,
  type WorkspaceMigrationJournal,
  type WorkspaceMigrationPaths,
  type WorkspaceMigrationResource,
} from "./workspace-migration-state.js";

/** Runtime switches that opt out of or enable the automatic Layer B default. */
export interface WorkspaceMigrationConfig {
  readonly autoMigrate: boolean;
  readonly defaultMode: "a" | "b";
  readonly remoteWorkspaceStore: string;
}

/** The host services the migration reads and rewrites. */
export interface WorkspaceMigrationRuntime {
  readonly workspaceRegistry: Pick<WorkspaceRegistry, "list" | "environments">;
  readonly execHosts: { list(): readonly { handle?: unknown }[] };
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
 * @param runtime - host services supplying workspaces, environments and hosts.
 * @param config - migration switches and the remote-workspace store.
 * @param options - optional paths, clock, id filter and force flag.
 * @returns the journal and the ids migrated, skipped and failed this run.
 */
export async function runWorkspaceMigration(
  runtime: WorkspaceMigrationRuntime,
  config: WorkspaceMigrationConfig,
  options: WorkspaceMigrationOptions = {},
): Promise<WorkspaceMigrationResult> {
  const paths = options.paths ?? workspaceMigrationPaths();
  const now = options.now ?? (() => new Date());
  const empty = { journal: readMigrationJournal(paths.state), migrated: [], skipped: [], failed: [] };
  if (runtime.execHostOption === undefined) return empty;
  if (options.force !== true && (!config.autoMigrate || config.defaultMode !== "b")) return empty;
  let journal = readMigrationJournal(paths.state);
  if (journal?.completedAt !== undefined && options.force !== true) return { ...empty, journal };
  if (journal === undefined) {
    journal = {
      version: WORKSPACE_MIGRATION_STATE_VERSION,
      migrationVersion: WORKSPACE_MIGRATION_VERSION,
      startedAt: now().toISOString(),
      entries: {},
    };
  }
  const inputs: MigrationWorkspaceInput[] = runtime.workspaceRegistry.list().map((workspace) => {
    const environment = runtime.workspaceRegistry.environments.get(workspace.defaultEnvironmentId);
    return {
      workspaceId: String(workspace.id),
      environmentId: String(workspace.defaultEnvironmentId),
      title: workspace.title,
      resources: (environment?.resources ?? []).filter(
        (resource): resource is WorkspaceMigrationResource => resource.kind === "dir",
      ),
    };
  });
  const availableHosts = new Set(runtime.execHosts.list().map((entry) => String(entry.handle)));
  const { candidates, skipped } = planWorkspaceMigrations({
    workspaces: inputs,
    store: resolveRemoteWorkspaceStore(config.remoteWorkspaceStore),
    availableHosts,
  });
  const only = options.only === undefined ? undefined : new Set(options.only.map(String));
  const selected = (id: string) => only === undefined || only.has(id);
  const entries = { ...journal.entries };
  const migrated: string[] = [];
  const skippedIds: string[] = [];
  const failed: string[] = [];
  const stamp = now().toISOString();
  for (const skip of skipped) {
    if (!selected(skip.workspaceId)) continue;
    const previous = entries[skip.workspaceId];
    // A force retry may refresh failed/skipped outcomes, but it must not
    // downgrade a migrated or rolled-back entry: that would drop the original
    // resources rollback needs.
    const mayRecord = previous === undefined
      || (options.force === true && (previous.state === "failed" || previous.state === "skipped"));
    if (!mayRecord) continue;
    entries[skip.workspaceId] = {
      workspaceId: skip.workspaceId,
      environmentId: skip.environmentId,
      title: skip.title,
      before: skip.before,
      state: "skipped",
      reason: skip.reason,
      updatedAt: stamp,
    };
    skippedIds.push(skip.workspaceId);
  }
  for (const candidate of candidates) {
    if (!selected(candidate.workspaceId)) continue;
    const previous = entries[candidate.workspaceId];
    // A force retry re-runs failed/skipped entries; a rolled-back workspace
    // whose environment is UNC again may migrate again (D6). A migrated entry
    // is never overwritten.
    const mayMigrate = previous === undefined
      || previous.state === "rolledBack"
      || (options.force === true && (previous.state === "failed" || previous.state === "skipped"));
    if (!mayMigrate) continue;
    try {
      const created = await createRemoteWorkspacePlaceholder(candidate.plan);
      const after = [{ kind: "dir" as const, path: created.placeholderPath }];
      await runtime.workspaceRegistry.environments.setResources(candidate.environmentId as EnvironmentId, after);
      entries[candidate.workspaceId] = {
        workspaceId: candidate.workspaceId,
        environmentId: candidate.environmentId,
        title: candidate.title,
        before: candidate.before,
        after,
        host: candidate.host,
        remoteCwd: candidate.remoteCwd,
        state: "migrated",
        updatedAt: now().toISOString(),
      };
      migrated.push(candidate.workspaceId);
    } catch (error) {
      entries[candidate.workspaceId] = {
        workspaceId: candidate.workspaceId,
        environmentId: candidate.environmentId,
        title: candidate.title,
        before: candidate.before,
        state: "failed",
        reason: error instanceof Error ? error.message : String(error),
        updatedAt: now().toISOString(),
      };
      failed.push(candidate.workspaceId);
    }
    writeMigrationJournal(paths.state, { ...journal, entries });
  }
  const completed = options.force === true ? journal.completedAt : now().toISOString();
  const finalJournal: WorkspaceMigrationJournal = {
    ...journal,
    entries,
    ...(completed === undefined ? {} : { completedAt: completed }),
  };
  writeMigrationJournal(paths.state, finalJournal);
  return { journal: finalJournal, migrated, skipped: skippedIds, failed };
}

/**
 * Restore one migrated workspace's original directory resources and record the
 * rollback in the journal. Only a journaled `migrated` entry is eligible.
 * @param runtime - host services; `environments.setResources` performs the write.
 * @param workspaceId - workspace whose journal entry names the original resources.
 * @param options - optional paths and clock.
 * @returns whether a rollback was written.
 */
export async function rollbackWorkspaceMigration(
  runtime: WorkspaceMigrationRuntime,
  workspaceId: string,
  options: WorkspaceMigrationOptions = {},
): Promise<boolean> {
  const paths = options.paths ?? workspaceMigrationPaths();
  const now = options.now ?? (() => new Date());
  const journal = readMigrationJournal(paths.state);
  const entry = journal?.entries[workspaceId];
  if (journal === undefined || entry === undefined || entry.state !== "migrated" || entry.before.length === 0) return false;
  await runtime.workspaceRegistry.environments.setResources(entry.environmentId as EnvironmentId, entry.before as EnvironmentResource[]);
  const entries = { ...journal.entries, [workspaceId]: { ...entry, state: "rolledBack" as const, updatedAt: now().toISOString() } };
  writeMigrationJournal(paths.state, { ...journal, entries });
  return true;
}
