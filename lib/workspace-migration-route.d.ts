/**
 * Authenticated HTTP endpoint for the Layer A → Layer B workspace migration:
 * `GET /api/wsl-env/migrations` serves the status, and the two POST routes
 * delegate retry and rollback to the `workspaceMigration` Host service.
 *
 * @module dsh-plugin-wsl-env/workspace-migration-route
 */
import { type RouteContextFace } from "./http-route.js";
import { type WorkspaceMigrationService } from "./workspace-migration.js";
export declare const name = "wsl-workspace-migration-route";
export declare function createWorkspaceMigrationHandlers(lookup: () => WorkspaceMigrationService | undefined): {
    get(): Response;
    retry(request: Request): Promise<Response>;
    rollback(request: Request): Promise<Response>;
};
export declare function apply(ctx: RouteContextFace): void;
