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
} from "./workspace-migration-state.js";

export const name = "workspace-migration";
export const inject = ["workspaceRegistry", "execHosts", "execHostOption"];

export const Config = z.object({
  autoMigrate: z.boolean().default(true),
  defaultMode: z.union(["b", "a"]).default("b"),
  remoteWorkspaceStore: z.string().default(""),
});

export interface WorkspaceMigrationStatus {
  readonly defaultMode: "a" | "b";
  readonly autoMigrate: boolean;
  readonly officialBundleAvailable: boolean;
  readonly journal: WorkspaceMigrationJournal | null;
}

type ServiceOptions = { readonly paths?: WorkspaceMigrationPaths; readonly now?: () => Date };

export class WorkspaceMigrationService {
  private readonly ctx: Context;
  private readonly config: WorkspaceMigrationConfig;
  private readonly paths: WorkspaceMigrationPaths;
  private readonly now: () => Date;
  private disposed = false;

  constructor(ctx: Context, config: WorkspaceMigrationConfig, options: ServiceOptions = {}) {
    this.ctx = ctx;
    this.config = config;
    this.paths = options.paths ?? workspaceMigrationPaths();
    this.now = options.now ?? (() => new Date());
  }

  private runtime() {
    return {
      workspaceRegistry: this.ctx.get("workspaceRegistry") as WorkspaceRegistry,
      execHosts: this.ctx.get("execHosts") as ExecHostRegistry,
      execHostOption: this.ctx.get("execHostOption"),
    };
  }

  status(): WorkspaceMigrationStatus {
    return {
      defaultMode: this.config.defaultMode,
      autoMigrate: this.config.autoMigrate,
      officialBundleAvailable: this.ctx.get("execHostOption") !== undefined,
      journal: readMigrationJournal(this.paths.state) ?? null,
    };
  }

  async start(): Promise<void> {
    await waitForWslHosts(this.ctx);
    if (this.disposed) return;
    await runWorkspaceMigration(this.runtime(), this.config, { paths: this.paths, now: this.now });
    await this.consumeRequests();
  }

  private async consumeRequests(): Promise<void> {
    const requests = readMigrationRequests(this.paths.requests);
    if (requests.length === 0) return;
    for (const request of requests) {
      if (request.action === "retry") {
        await runWorkspaceMigration(this.runtime(), this.config, { paths: this.paths, now: this.now, only: [request.workspaceId], force: true });
      } else {
        await rollbackWorkspaceMigration(this.runtime(), request.workspaceId, { paths: this.paths, now: this.now });
      }
    }
    writeMigrationRequests(this.paths.requests, []);
  }

  async retry(workspaceIds?: readonly string[]): Promise<WorkspaceMigrationStatus> {
    await runWorkspaceMigration(this.runtime(), this.config, {
      paths: this.paths, now: this.now, ...(workspaceIds === undefined ? {} : { only: workspaceIds }), force: true,
    });
    return this.status();
  }

  async rollback(workspaceId: string): Promise<WorkspaceMigrationStatus> {
    await rollbackWorkspaceMigration(this.runtime(), workspaceId, { paths: this.paths, now: this.now });
    return this.status();
  }

  dispose(): void {
    this.disposed = true;
  }
}

async function waitForWslHosts(ctx: Context, timeoutMs = 15_000): Promise<void> {
  const hosts = () => {
    const registry = ctx.get("execHosts") as { list?: () => readonly { handle?: unknown }[] } | undefined;
    return registry?.list?.() ?? [];
  };
  if (hosts().some((entry) => String(entry.handle).startsWith("wsl-"))) return;
  await new Promise<void>((resolve) => {
    let settled = false;
    const finish = () => {
      if (settled) return;
      settled = true;
      off();
      clearTimeout(timer);
      resolve();
    };
    const off = ctx.on("exec-hosts/change", () => {
      if (hosts().some((entry) => String(entry.handle).startsWith("wsl-"))) finish();
    });
    const timer = setTimeout(finish, timeoutMs);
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
