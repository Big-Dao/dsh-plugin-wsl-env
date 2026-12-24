/**
 * Authenticated HTTP endpoint for session/workspace mode classification.
 * `GET /api/wsl-env/session-modes` serves the snapshot. The repair POST
 * endpoint at `/api/wsl-env/session-modes/repair` triggers one session's
 * legacy-preset repair.
 *
 * @module dsh-plugin-wsl-env/session-modes-route
 */
import { type SessionModesRouteService } from "./session-modes.js";
export declare const name = "wsl-session-modes-route";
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
export declare function createSessionModesHandlers(lookup: () => SessionModesRouteService | undefined): {
    get(): Promise<Response>;
    repair(request: Request): Promise<Response>;
};
export declare function apply(ctx: ContextFace): void;
export {};
