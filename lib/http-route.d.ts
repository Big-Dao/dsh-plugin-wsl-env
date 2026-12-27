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
export declare function jsonResponse(body: unknown, status?: number): Response;
/** Whether a request carries the `application/json` content-type essence. */
export declare function hasJsonContentType(request: Request): boolean;
/** Read and validate a `POST` request carrying an `application/json` body. */
export declare function readJsonPost(request: Request): Promise<{
    ok: true;
    body: unknown;
} | {
    ok: false;
    response: Response;
}>;
/** Read a JSON object body from a request whose content-type essence is `application/json`. */
export declare function readJsonObjectBody(request: Request): Promise<Record<string, unknown> | undefined>;
