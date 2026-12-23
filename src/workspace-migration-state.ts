import { randomUUID } from "node:crypto";
import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";

export const WORKSPACE_MIGRATION_VERSION = 1;
export const WORKSPACE_MIGRATION_STATE_VERSION = 1;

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

export function workspaceMigrationPaths(
  env: Readonly<Record<string, string | undefined>> = process.env,
  home: string = homedir(),
): WorkspaceMigrationPaths {
  const dshHome = env.DSH_HOME?.trim() || join(home, ".dsh");
  const dir = join(dshHome, "data", "dsh-plugin-wsl-env");
  return { state: join(dir, "workspace-migration.json"), requests: join(dir, "workspace-migration-requests.json") };
}

function atomicWriteJson(path: string, value: unknown): void {
  mkdirSync(dirname(path), { recursive: true });
  const temp = `${path}.${process.pid}.${randomUUID()}.tmp`;
  writeFileSync(temp, `${JSON.stringify(value, null, 2)}\n`, { encoding: "utf8", mode: 0o600 });
  renameSync(temp, path);
}

export function readMigrationJournal(path: string): WorkspaceMigrationJournal | undefined {
  try {
    const parsed = JSON.parse(readFileSync(path, "utf8")) as Partial<WorkspaceMigrationJournal>;
    if (parsed.version !== WORKSPACE_MIGRATION_STATE_VERSION || parsed.migrationVersion !== WORKSPACE_MIGRATION_VERSION) return undefined;
    if (parsed.entries === null || typeof parsed.entries !== "object" || Array.isArray(parsed.entries)) return undefined;
    if (typeof parsed.startedAt !== "string") return undefined;
    return parsed as WorkspaceMigrationJournal;
  } catch {
    return undefined;
  }
}

export function writeMigrationJournal(path: string, journal: WorkspaceMigrationJournal): void {
  atomicWriteJson(path, journal);
}

export function readMigrationRequests(path: string): WorkspaceMigrationRequest[] {
  try {
    const parsed = JSON.parse(readFileSync(path, "utf8")) as unknown;
    if (!Array.isArray(parsed)) return [];
    return parsed.filter((item): item is WorkspaceMigrationRequest => {
      if (item === null || typeof item !== "object") return false;
      const row = item as Record<string, unknown>;
      return (row.action === "retry" || row.action === "rollback")
        && typeof row.workspaceId === "string"
        && typeof row.requestedAt === "string";
    });
  } catch {
    return [];
  }
}

export function writeMigrationRequests(path: string, requests: readonly WorkspaceMigrationRequest[]): void {
  atomicWriteJson(path, requests);
}

export function appendMigrationRequest(path: string, request: WorkspaceMigrationRequest): void {
  const current = readMigrationRequests(path).filter(
    (item) => !(item.action === request.action && item.workspaceId === request.workspaceId),
  );
  current.push(request);
  writeMigrationRequests(path, current);
}
