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
/** Build a JSON response with `cache-control: no-store`. */
export function jsonResponse(body, status = 200) {
    return Response.json(body, { status, headers: { "cache-control": "no-store" } });
}
/** Whether a request carries the `application/json` content-type essence. */
export function hasJsonContentType(request) {
    const essence = request.headers.get("content-type")?.split(";", 1)[0]?.trim().toLowerCase();
    return essence === "application/json";
}
/** Read and validate a `POST` request carrying an `application/json` body. */
export async function readJsonPost(request) {
    if (request.method !== "POST")
        return { ok: false, response: jsonResponse({ error: "method not allowed" }, 405) };
    if (!hasJsonContentType(request)) {
        return { ok: false, response: jsonResponse({ error: "POST requires an application/json content-type" }, 415) };
    }
    try {
        return { ok: true, body: await request.json() };
    }
    catch {
        return { ok: false, response: jsonResponse({ error: "body must be JSON" }, 400) };
    }
}
/** Read a JSON object body from a request whose content-type essence is `application/json`. */
export async function readJsonObjectBody(request) {
    if (!hasJsonContentType(request))
        return undefined;
    const body = await request.json().catch(() => undefined);
    return body !== null && typeof body === "object" && !Array.isArray(body)
        ? body
        : undefined;
}
