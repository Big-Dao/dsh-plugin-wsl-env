/**
 * Authenticated HTTP endpoint for session/workspace mode classification.
 * `GET /api/wsl-env/session-modes` serves the snapshot. The repair POST
 * endpoint at `/api/wsl-env/session-modes/repair` triggers one session's
 * legacy-preset repair.
 *
 * @module dsh-plugin-wsl-env/session-modes-route
 */
import { SessionModeRepairError } from "./session-modes.js";
export const name = "wsl-session-modes-route";
const json = (body, status = 200) => Response.json(body, {
    status,
    headers: { "cache-control": "no-store" },
});
/**
 * Read a JSON object body; a missing/mistyped content type or a non-object
 * value is a bad request, not an exception.
 *
 * @param request - the incoming POST request.
 * @returns the object body, or undefined when it is not a JSON object.
 */
const jsonBody = async (request) => {
    if (request.headers.get("content-type")?.split(";", 1)[0]?.trim().toLowerCase() !== "application/json") {
        return undefined;
    }
    const body = await request.json().catch(() => undefined);
    return body !== null && typeof body === "object" && !Array.isArray(body)
        ? body
        : undefined;
};
export function createSessionModesHandlers(lookup) {
    return {
        async get() {
            const service = lookup();
            if (service === undefined) {
                return json({ ok: false, error: "session mode classification is unavailable" }, 404);
            }
            try {
                return json({ ok: true, ...await service.snapshot() });
            }
            catch (error) {
                return json({ ok: false, error: error instanceof Error ? error.message : String(error) }, 500);
            }
        },
        async repair(request) {
            const service = lookup();
            if (service === undefined) {
                return json({ ok: false, error: "session mode repair is unavailable" }, 404);
            }
            const body = await jsonBody(request);
            if (body === undefined || typeof body.sessionId !== "string" || body.sessionId.length === 0) {
                return json({ ok: false, error: "POST requires a JSON object body with a sessionId" }, 400);
            }
            if (typeof service.repairSession !== "function") {
                return json({ ok: false, error: "session mode repair is unavailable" }, 503);
            }
            try {
                return json({ ok: true, ...await service.repairSession(body.sessionId) });
            }
            catch (error) {
                if (error instanceof SessionModeRepairError) {
                    const status = error.code === "SESSION_NOT_FOUND" ? 404 : error.code === "RUNNING" ? 409 : 503;
                    return json({ ok: false, code: error.code, error: error.message }, status);
                }
                return json({ ok: false, error: error instanceof Error ? error.message : String(error) }, 500);
            }
        },
    };
}
export function apply(ctx) {
    if (typeof ctx.inject !== "function")
        return;
    ctx.inject(["connection"], (scope) => {
        const connection = scope.connection ?? scope.get?.("connection");
        if (connection?.fetch === undefined || typeof connection.fetch.register !== "function")
            return;
        const handlers = createSessionModesHandlers(() => {
            const current = ctx.get?.("sessionModes") ?? scope.get?.("sessionModes");
            return current === undefined || current === null ? undefined : current;
        });
        const dispose = connection.fetch.register({
            path: "/api/wsl-env/session-modes",
            methods: ["GET"],
            requestBody: "buffered",
            fetch: () => handlers.get(),
        });
        const disposeRepair = connection.fetch.register({
            path: "/api/wsl-env/session-modes/repair",
            methods: ["POST"],
            requestBody: "buffered",
            fetch: (request) => handlers.repair(request),
        });
        scope.effect?.(() => () => { void dispose(); void disposeRepair(); }, "wsl-session-modes-route");
    });
}
