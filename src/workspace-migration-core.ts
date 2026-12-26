/**
 * Layer A → Layer B workspace migration: run the planned placeholder
 * migrations once, record each outcome in the journal, reconcile a crash
 * between the persisted `pending` entry and the workspace write, and roll a
 * migrated workspace back to its original directory resources.
 *
 * @module dsh-plugin-wsl-env/workspace-migration-core
 */
import { existsSync, readFileSync, realpathSync } from "node:fs";
import { basename, dirname, isAbsolute, join, relative, sep } from "node:path";
import type { EnvironmentId, EnvironmentResource, WorkspaceRegistry } from "@deepseek-ai/dsh-workspace";
import { isWslUnc } from "./paths.js";
import { createRemoteWorkspacePlaceholder } from "./remote-workspace-entry.js";
import { resolveRemoteWorkspaceStore } from "./remote-workspace-files.js";
import { planWorkspaceMigrations, type MigrationWorkspaceInput } from "./workspace-migration-plan.js";
import {
  WORKSPACE_MIGRATION_STATE_VERSION,
  WORKSPACE_MIGRATION_VERSION,
  readMigrationJournal,
  writeMigrationJournal,
  workspaceMigrationPaths,
  type WorkspaceMigrationEntry,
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

const dirResources = (
  resources: readonly EnvironmentResource[] | undefined,
): WorkspaceMigrationResource[] => (resources ?? []).flatMap((resource) => (
  resource.kind === "dir" ? [{ kind: "dir" as const, path: resource.path }] : []
));

function samePath(left: string, right: string): boolean {
  if (left === right) return true;
  // The real registry stores an `fs.realpath` canonical directory, so a
  // symlinked store can make its resource spelling differ from the planned
  // placeholder path. Compare physical paths before calling it a conflict.
  try {
    return realpathSync(left) === realpathSync(right);
  } catch {
    return false;
  }
}

function sameResources(
  left: readonly WorkspaceMigrationResource[] | undefined,
  right: readonly WorkspaceMigrationResource[] | undefined,
): boolean {
  if (left === undefined || right === undefined || left.length !== right.length) return false;
  return left.every((resource, index) => {
    const other = right[index];
    return other !== undefined && other.kind === resource.kind && samePath(other.path, resource.path);
  });
}

/**
 * If a completed placeholder lost its marker or directory, the workspace
 * cannot be rendered by the remote-workspace mapper. Restore the original
 * UNC resources instead of leaving the registry pointing at an unusable path.
 */
async function reconcileMigratedEntries(
  runtime: WorkspaceMigrationRuntime,
  entries: Readonly<Record<string, WorkspaceMigrationEntry>>,
  stamp: string,
  skip: ReadonlySet<string> = new Set(),
  remoteStore = "",
): Promise<{ entries: Record<string, WorkspaceMigrationEntry>; changed: boolean }> {
  const next: Record<string, WorkspaceMigrationEntry> = { ...entries };
  let changed = false;
  for (const [workspaceId, entry] of Object.entries(next)) {
    if (skip.has(workspaceId)) continue;
    if (entry.state !== "migrated" || entry.after === undefined) continue;
    let current: WorkspaceMigrationResource[] | undefined;
    try {
      const environment = runtime.workspaceRegistry.environments.get(entry.environmentId as EnvironmentId);
      if (environment !== undefined) current = dirResources(environment.resources);
    } catch {
      continue;
    }
    if (!sameResources(current, entry.after) || entry.after.length !== 1) continue;
    const placeholder = entry.after[0]?.path;
    if (typeof placeholder !== "string") continue;
    if (remoteStore.length > 0) {
      const rel = relative(remoteStore, placeholder);
      if (rel.length === 0 || isAbsolute(rel) || rel === ".." || rel.startsWith(`..${sep}`)) continue;
    }
    const idDir = dirname(placeholder);
    const id = basename(idDir);
    const markerPath = join(dirname(idDir), `${id}.json`);
    let usable = existsSync(placeholder);
    if (usable) {
      try {
        const marker = JSON.parse(readFileSync(markerPath, "utf8")) as { host?: unknown, cwd?: unknown, directory?: unknown };
        usable = marker.host === entry.host
          && marker.cwd === entry.remoteCwd
          && marker.directory === basename(placeholder);
      } catch {
        usable = false;
      }
    }
    if (usable) continue;
    try {
      await awaitWorkspaceResourceRestore(runtime, entry);
      next[workspaceId] = { ...entry, state: "rolledBack", reason: "placeholder marker or directory was missing; restored original workspace resources", updatedAt: stamp };
      changed = true;
    } catch (error) {
      next[workspaceId] = {
        ...entry,
        reason: `placeholder marker or directory is missing and could not restore original resources: ${error instanceof Error ? error.message : String(error)}`,
        updatedAt: stamp,
      };
      changed = true;
    }
  }
  return { entries: next, changed };
}

async function awaitWorkspaceResourceRestore(
  runtime: WorkspaceMigrationRuntime,
  entry: WorkspaceMigrationEntry,
): Promise<void> {
  await runtime.workspaceRegistry.environments.setResources(
    entry.environmentId as EnvironmentId,
    entry.before as unknown as EnvironmentResource[],
  );
}

/**
 * Resolve journal entries left in `pending` by a crash or a failed write.
 * The current workspace environment is authoritative:
 * - resources already at `after` mean the workspace write succeeded but the
 *   migration state update did not; promote to `migrated` and keep `before`
 *   for rollback;
 * - resources still at `before` mean the write never landed; mark `failed`
 *   with a retry reason;
 * - anything else is a conflict, marked `failed` with its reason;
 * - an unreadable environment leaves the entry `pending` so a later startup
 *   can retry the reconciliation instead of losing the rollback basis.
 * @param runtime - host services supplying environment reads.
 * @param entries - journal entries loaded from disk.
 * @param stamp - ISO timestamp for entries this pass changes.
 * @returns the reconciled entries and whether anything changed.
 */
function reconcilePendingEntries(
  runtime: WorkspaceMigrationRuntime,
  entries: Readonly<Record<string, WorkspaceMigrationEntry>>,
  stamp: string,
): { entries: Record<string, WorkspaceMigrationEntry>; changed: boolean } {
  const next: Record<string, WorkspaceMigrationEntry> = { ...entries };
  let changed = false;
  for (const [workspaceId, entry] of Object.entries(next)) {
    if (entry.state !== "pending") continue;
    let current: WorkspaceMigrationResource[] | undefined;
    try {
      const environment = runtime.workspaceRegistry.environments.get(entry.environmentId as EnvironmentId);
      if (environment !== undefined) current = dirResources(environment.resources);
    } catch (error) {
      next[workspaceId] = {
        ...entry,
        reason: `could not verify the pending migration: ${error instanceof Error ? error.message : String(error)}`,
      };
      changed = true;
      continue;
    }
    if (current === undefined) {
      next[workspaceId] = {
        ...entry,
        state: "failed",
        reason: "the workspace environment is no longer available",
        updatedAt: stamp,
      };
      changed = true;
      continue;
    }
    if (sameResources(current, entry.after)) {
      next[workspaceId] = { ...entry, state: "migrated", reason: undefined, updatedAt: stamp };
      changed = true;
      continue;
    }
    if (sameResources(current, entry.before)) {
      next[workspaceId] = {
        ...entry,
        state: "failed",
        reason: "migration was interrupted before the workspace was changed; retry to migrate it",
        updatedAt: stamp,
      };
      changed = true;
      continue;
    }
    next[workspaceId] = {
      ...entry,
      state: "failed",
      reason: "the workspace resources changed while the migration was pending",
      updatedAt: stamp,
    };
    changed = true;
  }
  return { entries: next, changed };
}

/**
 * Drop stale `skipped`/`failed` entries that cannot describe a WSL-related
 * workspace: an entry whose recorded `before` contains no WSL UNC directory
 * came from the old planner, which recorded ordinary Windows workspaces. Such
 * workspaces are `notApplicable` now and must not keep the doctor and panel
 * warning forever. `migrated`/`rolledBack` (and unresolved `pending`) entries
 * keep their rollback basis.
 * @param entries - journal entries to clean.
 * @returns the cleaned entries and whether anything changed.
 */
function pruneStaleEntries(
  entries: Readonly<Record<string, WorkspaceMigrationEntry>>,
): { entries: Record<string, WorkspaceMigrationEntry>; changed: boolean } {
  const next: Record<string, WorkspaceMigrationEntry> = {};
  let changed = false;
  for (const [workspaceId, entry] of Object.entries(entries)) {
    const stale = (entry.state === "skipped" || entry.state === "failed")
      && !entry.before.some((resource) => isWslUnc(resource.path));
    if (stale) {
      changed = true;
      continue;
    }
    next[workspaceId] = entry;
  }
  return { entries: next, changed };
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
export async function runWorkspaceMigration(
  runtime: WorkspaceMigrationRuntime,
  config: WorkspaceMigrationConfig,
  options: WorkspaceMigrationOptions = {},
): Promise<WorkspaceMigrationResult> {
  const paths = options.paths ?? workspaceMigrationPaths();
  const now = options.now ?? (() => new Date());
  const empty = (journal: WorkspaceMigrationJournal | undefined): WorkspaceMigrationResult => ({
    journal, migrated: [], skipped: [], failed: [],
  });
  let journal = readMigrationJournal(paths.state);
  if (journal !== undefined) {
    const stamp = now().toISOString();
    let entries: Record<string, WorkspaceMigrationEntry> = { ...journal.entries };
    let changed = false;
    const reconciledPendingIds = new Set(
      Object.entries(entries).filter(([, entry]) => entry.state === "pending").map(([workspaceId]) => workspaceId),
    );
    const reconciled = reconcilePendingEntries(runtime, entries, stamp);
    entries = reconciled.entries;
    changed = changed || reconciled.changed;
    const reconciledMigrated = await reconcileMigratedEntries(
      runtime,
      entries,
      stamp,
      reconciledPendingIds,
      resolveRemoteWorkspaceStore(config.remoteWorkspaceStore),
    );
    entries = reconciledMigrated.entries;
    changed = changed || reconciledMigrated.changed;
    const pruned = pruneStaleEntries(entries);
    entries = pruned.entries;
    changed = changed || pruned.changed;
    if (changed) {
      journal = { ...journal, entries };
      writeMigrationJournal(paths.state, journal);
    }
  } else {
    if (runtime.execHostOption === undefined) return empty(undefined);
    if (options.force !== true && (!config.autoMigrate || config.defaultMode !== "b")) return empty(undefined);
    journal = {
      version: WORKSPACE_MIGRATION_STATE_VERSION,
      migrationVersion: WORKSPACE_MIGRATION_VERSION,
      startedAt: now().toISOString(),
      entries: {},
    };
  }
  if (runtime.execHostOption === undefined) return empty(journal);
  if (options.force !== true && (!config.autoMigrate || config.defaultMode !== "b")) return empty(journal);
  if (journal.completedAt !== undefined && options.force !== true) return empty(journal);
  const inputs: MigrationWorkspaceInput[] = runtime.workspaceRegistry.list().map((workspace) => {
    const environment = runtime.workspaceRegistry.environments.get(workspace.defaultEnvironmentId);
    return {
      workspaceId: String(workspace.id),
      environmentId: String(workspace.defaultEnvironmentId),
      title: workspace.title,
      resources: dirResources(environment?.resources),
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
      updatedAt: now().toISOString(),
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
    const after = [{ kind: "dir" as const, path: candidate.plan.placeholderPath }];
    const pending: WorkspaceMigrationEntry = {
      workspaceId: candidate.workspaceId,
      environmentId: candidate.environmentId,
      title: candidate.title,
      before: candidate.before,
      after,
      host: candidate.host,
      remoteCwd: candidate.remoteCwd,
      state: "pending",
      updatedAt: now().toISOString(),
    };
    // Persist the rollback basis and target before touching the workspace.
    entries[candidate.workspaceId] = pending;
    writeMigrationJournal(paths.state, { ...journal, entries });
    try {
      await createRemoteWorkspacePlaceholder(candidate.plan);
      await runtime.workspaceRegistry.environments.setResources(candidate.environmentId as EnvironmentId, after);
      entries[candidate.workspaceId] = {
        ...pending,
        state: "migrated",
        updatedAt: now().toISOString(),
      };
      migrated.push(candidate.workspaceId);
    } catch (error) {
      entries[candidate.workspaceId] = {
        ...pending,
        state: "failed",
        reason: error instanceof Error ? error.message : String(error),
        updatedAt: now().toISOString(),
      };
      failed.push(candidate.workspaceId);
    }
    writeMigrationJournal(paths.state, { ...journal, entries });
  }
  const hasPending = Object.values(entries).some((entry) => entry.state === "pending");
  const completed = hasPending
    ? journal.completedAt
    : options.force === true ? journal.completedAt : now().toISOString();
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
