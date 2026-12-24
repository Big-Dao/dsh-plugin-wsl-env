/**
 * Authenticated HTTP endpoint for session/workspace mode classification.
 * `GET /api/wsl-env/session-modes` serves the snapshot. The repair POST
 * endpoint is added by the next task.
 *
 * @module dsh-plugin-wsl-env/session-modes-route
 */
import type { SessionModesRouteService } from "./session-modes.js";

export const name = "wsl-session-modes-route";

interface ContextFace {
  get?: (name: string) => unknown;
  inject?: (deps: readonly string[], callback: (scope: ContextFace) => void) => unknown;
  effect?: (callback: () => () => void, label?: string) => unknown;
  connection?: { readonly fetch?: { register?: (route: {
    readonly path: string;
    readonly methods: readonly string[];
    readonly requestBody: "buffered" | "streaming";
    readonly fetch: (request: Request) => Promise<Response>;
  }) => () => Promise<void> | void } };
}

const json = (body: unknown, status = 200): Response => Response.json(body, {
  status,
  headers: { "cache-control": "no-store" },
});

export function createSessionModesHandlers(lookup: () => SessionModesRouteService | undefined) {
  return {
    async get(): Promise<Response> {
      const service = lookup();
      if (service === undefined) {
        return json({ ok: false, error: "session mode classification is unavailable" }, 404);
      }
      try {
        return json({ ok: true, ...await service.snapshot() });
      } catch (error) {
        return json({ ok: false, error: error instanceof Error ? error.message : String(error) }, 500);
      }
    },
  };
}

export function apply(ctx: ContextFace): void {
  if (typeof ctx.inject !== "function") return;
  ctx.inject(["connection"], (scope) => {
    const connection = scope.connection ?? (scope.get?.("connection") as ContextFace["connection"] | undefined);
    if (connection?.fetch === undefined || typeof connection.fetch.register !== "function") return;
    const handlers = createSessionModesHandlers(() => {
      const current = ctx.get?.("sessionModes") ?? scope.get?.("sessionModes");
      return current === undefined || current === null ? undefined : current as SessionModesRouteService;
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
