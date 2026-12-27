/**
 * Peer-free HTTP route helpers and connection interface shapes shared by the
 * plugin's authenticated `/api/wsl-env/*` endpoints.
 *
 * This is a TypeScript source built to `lib/http-route.js`; edit THIS file and
 * run `pnpm run build` — the artifact under `lib/` is generated, and
 * `pnpm test` fails when it drifts.
 *
 * @module dsh-plugin-wsl-env/http-route
 */

/** Minimal route registration descriptor accepted by `ctx.connection.fetch.register`. */
export interface ConnectionRoute {
  readonly path: string;
  readonly methods: readonly string[];
  readonly requestBody: "buffered" | "streaming";
  readonly fetch: (request: Request) => Promise<Response>;
}

/** Minimal Host connection surface exposing exact-Fetch route registration. */
export interface ConnectionFace {
  readonly fetch?: {
    register?: (route: ConnectionRoute) => () => Promise<void> | void;
  };
}

/** Minimal Cordis context surface used by standalone HTTP route rows. */
export interface RouteContextFace {
  get?: (name: string) => unknown;
  inject?: (deps: readonly string[], callback: (scope: RouteContextFace) => void) => unknown;
  effect?: (callback: () => () => void, label?: string) => unknown;
  connection?: ConnectionFace;
}

/** Build a JSON response with `cache-control: no-store`. */
export function jsonResponse(body: unknown, status = 200): Response {
  return Response.json(body, { status, headers: { "cache-control": "no-store" } });
}

/** Whether a request carries the `application/json` content-type essence. */
export function hasJsonContentType(request: Request): boolean {
  const essence = request.headers.get("content-type")?.split(";", 1)[0]?.trim().toLowerCase();
  return essence === "application/json";
}

/** Read and validate a `POST` request carrying an `application/json` body. */
export async function readJsonPost(
  request: Request,
): Promise<{ ok: true; body: unknown } | { ok: false; response: Response }> {
  if (request.method !== "POST") return { ok: false, response: jsonResponse({ error: "method not allowed" }, 405) };
  if (!hasJsonContentType(request)) {
    return { ok: false, response: jsonResponse({ error: "POST requires an application/json content-type" }, 415) };
  }
  try {
    return { ok: true, body: await request.json() };
  } catch {
    return { ok: false, response: jsonResponse({ error: "body must be JSON" }, 400) };
  }
}

/** Read a JSON object body from a request whose content-type essence is `application/json`. */
export async function readJsonObjectBody(request: Request): Promise<Record<string, unknown> | undefined> {
  if (!hasJsonContentType(request)) return undefined;
  const body = await request.json().catch(() => undefined);
  return body !== null && typeof body === "object" && !Array.isArray(body)
    ? body as Record<string, unknown>
    : undefined;
}
