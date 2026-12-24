export const name = "wsl-session-modes-route";
const json = (body, status = 200) => Response.json(body, {
    status,
    headers: { "cache-control": "no-store" },
});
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
        scope.effect?.(() => () => { void dispose(); }, "wsl-session-modes-route");
    });
}
