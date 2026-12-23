/**
 * Authenticated HTTP endpoint for the Layer A → Layer B workspace migration:
 * `GET /api/wsl-env/migrations` serves the status, and the two POST routes
 * delegate retry and rollback to the `workspaceMigration` Host service.
 *
 * @module dsh-plugin-wsl-env/workspace-migration-route
 */
import type { WorkspaceMigrationService } from "./workspace-migration.js";
export declare const name = "wsl-workspace-migration-route";
interface ContextFace {
    get?: (name: string) => unknown;
    inject?: (deps: readonly string[], callback: (scope: ContextFace) => void) => unknown;
    effect?: (callback: () => () => void, label?: string) => unknown;
    connection?: {
        readonly fetch?: {
            register?: (route: {
                readonly path: string;
                readonly methods: readonly string[];
                readonly requestBody: "buffered" | "streaming";
                readonly fetch: (request: Request) => Promise<Response>;
            }) => () => Promise<void> | void;
        };
    };
}
export declare function createWorkspaceMigrationHandlers(lookup: () => WorkspaceMigrationService | undefined): {
    get(): Response;
    retry(request: Request): Promise<Response>;
    rollback(request: Request): Promise<Response>;
};
export declare function apply(ctx: ContextFace): void;
export {};
