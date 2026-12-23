/**
 * Host row for the Layer A → Layer B workspace migration: wait for a WSL
 * execution host, run the one-shot migration, and serve status, retry and
 * rollback over the `workspaceMigration` service.
 *
 * @module dsh-plugin-wsl-env/workspace-migration
 */
import type { Context } from "@deepseek-ai/cordis";
import type { ExecHostRegistry } from "@deepseek-ai/dsh-exec-host";
import type { WorkspaceRegistry } from "@deepseek-ai/dsh-workspace";
import z from "@deepseek-ai/schemastery";
import { rollbackWorkspaceMigration, runWorkspaceMigration, type WorkspaceMigrationConfig } from "./workspace-migration-core.js";
import {
  readMigrationJournal, readMigrationRequests, writeMigrationRequests,
  workspaceMigrationPaths, type WorkspaceMigrationJournal, type WorkspaceMigrationPaths,
  type WorkspaceMigrationRequest,
} from "./workspace-migration-state.js";

export const name = "workspace-migration";
// The official Execution Host bundle is an optional capability, not an inject
// prerequisite: without it this row still mounts so the status route answers
// `officialBundleAvailable: false`, rollback remains available, and the CLI
// request queue is still consumed. Automatic migration itself is gated on the
// bundle (and on `execHosts`, read through `ctx.get`).
export const inject = ["workspaceRegistry"];

export const Config = z.object({
  autoMigrate: z.boolean().default(true),
  defaultMode: z.union(["b", "a"]).default("b"),
  remoteWorkspaceStore: z.string().default(""),
});

/**
 * The retry waited its readiness window for a WSL execution host and none
 * became ready. The HTTP route maps this stable code to 503 instead of
 * guessing from the message text, so a client can tell a waitable busy
 * condition from a real service failure.
 */
export class WorkspaceMigrationBusyError extends Error {
  readonly code = "WORKSPACE_MIGRATION_BUSY";
  constructor(message = "workspace migration is busy: no WSL execution host is ready") {
    super(message);
    this.name = "WorkspaceMigrationBusyError";
  }
}

/**
 * The retry/again request needs the official Execution Host bundle, which is
 * not present in this composition. The request was not run and no workspace
 * was changed; a queued CLI request stays in the queue for a later start.
 */
export class WorkspaceMigrationBundleError extends Error {
  readonly code = "WORKSPACE_MIGRATION_BUNDLE_UNAVAILABLE";
  constructor(message = "workspace migration requires the official Execution Host bundle; enable it and restart DeepSeek Harness") {
    super(message);
    this.name = "WorkspaceMigrationBundleError";
  }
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

export class WorkspaceMigrationService {
  private readonly ctx: Context;
  private readonly config: WorkspaceMigrationConfig;
  private readonly paths: WorkspaceMigrationPaths;
  private readonly now: () => Date;
  private readonly readinessTimeoutMs: number;
  private disposed = false;
  private tail: Promise<void> = Promise.resolve();

  constructor(ctx: Context, config: WorkspaceMigrationConfig, options: ServiceOptions = {}) {
    this.ctx = ctx;
    this.config = config;
    this.paths = options.paths ?? workspaceMigrationPaths();
    this.now = options.now ?? (() => new Date());
    this.readinessTimeoutMs = options.readinessTimeoutMs ?? 15_000;
  }

  private enqueue<T>(task: () => Promise<T>): Promise<T> {
    const run = this.tail.then(task);
    this.tail = run.then(() => undefined, () => undefined);
    return run;
  }

  private runtime() {
    const execHosts = this.ctx.get("execHosts") as ExecHostRegistry | undefined;
    return {
      workspaceRegistry: this.ctx.get("workspaceRegistry") as WorkspaceRegistry,
      execHosts: execHosts ?? { list: () => [] },
      execHostOption: this.ctx.get("execHostOption"),
    };
  }

  private hasOfficialBundle(): boolean {
    return this.ctx.get("execHostOption") !== undefined;
  }

  status(): WorkspaceMigrationStatus {
    return {
      defaultMode: this.config.defaultMode,
      autoMigrate: this.config.autoMigrate,
      officialBundleAvailable: this.ctx.get("execHostOption") !== undefined,
      journal: readMigrationJournal(this.paths.state) ?? null,
    };
  }

  start(): Promise<void> {
    return this.enqueue(async () => {
      // Without the official bundle there is no automatic migration and no
      // reason to wait for a WSL host; rollback requests can be consumed at
      // once and retry requests stay queued.
      if (this.hasOfficialBundle()) await waitForWslHosts(this.ctx, this.readinessTimeoutMs);
      if (this.disposed) return;
      let migrationFailure: { readonly error: unknown } | undefined;
      try {
        await runWorkspaceMigration(this.runtime(), this.config, { paths: this.paths, now: this.now });
      } catch (error) {
        migrationFailure = { error };
      }
      let requestFailure: { readonly error: unknown } | undefined;
      try {
        await this.consumeRequests();
      } catch (error) {
        requestFailure = { error };
      }
      if (migrationFailure !== undefined) throw migrationFailure.error;
      if (requestFailure !== undefined) throw requestFailure.error;
    });
  }

  private async consumeRequests(): Promise<void> {
    const requests = readMigrationRequests(this.paths.requests);
    if (requests.length === 0) return;
    const remaining: WorkspaceMigrationRequest[] = [];
    for (const request of requests) {
      try {
        if (request.action === "retry") {
          // Never drop a queued retry: without the bundle it waits for a
          // later start with the bundle enabled, and without a ready WSL host
          // it waits for the next start as before.
          if (!this.hasOfficialBundle() || !hasWslHost(this.ctx)) {
            remaining.push(request);
            continue;
          }
          await this.runRetry([request.workspaceId]);
        } else {
          await this.runRollback(request.workspaceId);
        }
      } catch {
        remaining.push(request);
      }
    }
    writeMigrationRequests(this.paths.requests, remaining);
  }

  private async runRetry(workspaceIds?: readonly string[]): Promise<void> {
    await runWorkspaceMigration(this.runtime(), this.config, {
      paths: this.paths, now: this.now, ...(workspaceIds === undefined ? {} : { only: workspaceIds }), force: true,
    });
  }

  private async runRollback(workspaceId: string): Promise<void> {
    await rollbackWorkspaceMigration(this.runtime(), workspaceId, { paths: this.paths, now: this.now });
  }

  retry(workspaceIds?: readonly string[]): Promise<WorkspaceMigrationStatus> {
    return this.enqueue(async () => {
      if (this.disposed) return this.status();
      if (!this.hasOfficialBundle()) throw new WorkspaceMigrationBundleError();
      const ready = await waitForWslHosts(this.ctx, this.readinessTimeoutMs);
      if (this.disposed) return this.status();
      if (!ready) throw new WorkspaceMigrationBusyError();
      await this.runRetry(workspaceIds);
      return this.status();
    });
  }

  rollback(workspaceId: string): Promise<WorkspaceMigrationStatus> {
    return this.enqueue(async () => {
      await this.runRollback(workspaceId);
      return this.status();
    });
  }

  dispose(): void {
    this.disposed = true;
  }
}

function hasWslHost(ctx: Context): boolean {
  const registry = ctx.get("execHosts") as { list?: () => readonly { handle?: unknown }[] } | undefined;
  return (registry?.list?.() ?? []).some((entry) => /^wsl-/iu.test(String(entry.handle)));
}

async function waitForWslHosts(ctx: Context, timeoutMs = 15_000): Promise<boolean> {
  if (hasWslHost(ctx)) return true;
  return await new Promise<boolean>((resolve) => {
    let settled = false;
    const finish = (ready: boolean) => {
      if (settled) return;
      settled = true;
      off();
      clearTimeout(timer);
      resolve(ready);
    };
    const off = ctx.on("exec-hosts/change", () => {
      if (hasWslHost(ctx)) finish(true);
    });
    const timer = setTimeout(() => finish(false), timeoutMs);
    timer.unref?.();
  });
}

export function apply(ctx: Context, config: WorkspaceMigrationConfig): void {
  const service = new WorkspaceMigrationService(ctx, config);
  ctx.provide("workspaceMigration", service);
  ctx.effect(() => {
    service.start().catch((error: unknown) => {
      reportStartupFailure(ctx, error);
    });
    return () => service.dispose();
  }, "wsl-workspace-migration");
}

function reportStartupFailure(ctx: Context, error: unknown): void {
  const message = `workspace-migration: startup failed: ${error instanceof Error ? error.message : String(error)}`;
  try {
    if (ctx.logger?.warn !== undefined) {
      ctx.logger.warn(message);
      return;
    }
  } catch {
    // Fall through: a throwing logger must not turn the caught failure into
    // another rejection or hide it from the host log.
  }
  try {
    process.stderr.write(`${message}\n`);
  } catch {
    // Logging is never worth failing startup over.
  }
}
