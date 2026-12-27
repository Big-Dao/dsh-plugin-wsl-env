/**
 * Authenticated HTTP endpoint for the Layer A → Layer B workspace migration:
 * `GET /api/wsl-env/migrations` serves the status, and the two POST routes
 * delegate retry and rollback to the `workspaceMigration` Host service.
 *
 * @module dsh-plugin-wsl-env/workspace-migration-route
 */
import { jsonResponse, readJsonObjectBody, type RouteContextFace } from "./http-route.js";
import {
  WorkspaceMigrationBundleError,
  WorkspaceMigrationBusyError,
  type WorkspaceMigrationService,
} from "./workspace-migration.js";

export const name = "wsl-workspace-migration-route";

const failure = (error: unknown): Response => {
  if (error instanceof WorkspaceMigrationBundleError) {
    return jsonResponse({ ok: false, code: error.code, error: error.message }, 503);
  }
  if (error instanceof WorkspaceMigrationBusyError) {
    return jsonResponse({ ok: false, code: error.code, error: error.message }, 503);
  }
  return jsonResponse({ ok: false, error: error instanceof Error ? error.message : String(error) }, 500);
};

export function createWorkspaceMigrationHandlers(lookup: () => WorkspaceMigrationService | undefined) {
  const service = () => lookup();
  return {
    get(): Response {
      const current = service();
      if (current === undefined) {
        return jsonResponse({ ok: false, officialBundleAvailable: false, error: "workspace migration is unavailable; enable the official Execution Host bundle and restart DeepSeek Harness" }, 404);
      }
      return jsonResponse({ ok: true, ...current.status() });
    },
    async retry(request: Request): Promise<Response> {
      const current = service();
      if (current === undefined) return jsonResponse({ ok: false, error: "workspace migration is unavailable" }, 404);
      const body = await readJsonObjectBody(request);
      if (body === undefined) return jsonResponse({ ok: false, error: "POST requires a JSON object body with content-type application/json" }, 415);
      const workspaceIds = Array.isArray(body.workspaceIds) ? body.workspaceIds.filter((id): id is string => typeof id === "string") : undefined;
      try {
        return jsonResponse({ ok: true, status: await current.retry(workspaceIds) });
      } catch (error) {
        return failure(error);
      }
    },
    async rollback(request: Request): Promise<Response> {
      const current = service();
      if (current === undefined) return jsonResponse({ ok: false, error: "workspace migration is unavailable" }, 404);
      const body = await readJsonObjectBody(request);
      if (body === undefined || typeof body.workspaceId !== "string" || body.workspaceId.length === 0) {
        return jsonResponse({ ok: false, error: "POST requires a JSON object body with a workspaceId" }, 400);
      }
      try {
        return jsonResponse({ ok: true, status: await current.rollback(body.workspaceId) });
      } catch (error) {
        return failure(error);
      }
    },
  };
}

export function apply(ctx: RouteContextFace): void {
  if (typeof ctx.inject !== "function") return;
  ctx.inject(["connection"], (scope) => {
    const connection = scope.connection ?? (scope.get?.("connection") as RouteContextFace["connection"] | undefined);
    if (connection?.fetch === undefined || typeof connection.fetch.register !== "function") return;
    const handlers = createWorkspaceMigrationHandlers(() => {
      const current = ctx.get?.("workspaceMigration") ?? scope.get?.("workspaceMigration");
      return current === undefined || current === null ? undefined : current as WorkspaceMigrationService;
    });
    const disposeGet = connection.fetch.register({ path: "/api/wsl-env/migrations", methods: ["GET"], requestBody: "buffered", fetch: async () => handlers.get() });
    const disposeRetry = connection.fetch.register({ path: "/api/wsl-env/migrations/retry", methods: ["POST"], requestBody: "buffered", fetch: (request) => handlers.retry(request) });
    const disposeRollback = connection.fetch.register({ path: "/api/wsl-env/migrations/rollback", methods: ["POST"], requestBody: "buffered", fetch: (request) => handlers.rollback(request) });
    scope.effect?.(() => () => { void disposeGet(); void disposeRetry(); void disposeRollback(); }, "wsl-workspace-migration: routes");
  });
}
