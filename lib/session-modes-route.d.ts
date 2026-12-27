/**
 * Authenticated HTTP endpoint for session/workspace mode classification.
 * `GET /api/wsl-env/session-modes` serves the snapshot. The repair POST
 * endpoint at `/api/wsl-env/session-modes/repair` triggers one session's
 * legacy-preset repair.
 *
 * @module dsh-plugin-wsl-env/session-modes-route
 */
import { type RouteContextFace } from "./http-route.js";
import { type SessionModesRouteService } from "./session-modes.js";
export declare const name = "wsl-session-modes-route";
export declare function createSessionModesHandlers(lookup: () => SessionModesRouteService | undefined): {
    get(): Promise<Response>;
    repair(request: Request): Promise<Response>;
};
export declare function apply(ctx: RouteContextFace): void;
