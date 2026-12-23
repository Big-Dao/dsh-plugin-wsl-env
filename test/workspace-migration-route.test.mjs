import test from "node:test";
import assert from "node:assert/strict";
import { apply, createWorkspaceMigrationHandlers } from "../lib/workspace-migration-route.js";
import { WorkspaceMigrationBundleError, WorkspaceMigrationBusyError } from "../lib/workspace-migration.js";

test("GET returns status and POST delegates retry/rollback", async () => {
  /** @type {Array<[string, unknown]>} */
  const calls = [];
  /** @type {any} */
  const service = {
    status: () => ({ defaultMode: "b", autoMigrate: true, officialBundleAvailable: true, journal: { entries: {} } }),
    retry: async (/** @type {string[] | undefined} */ ids) => { calls.push(["retry", ids]); return { defaultMode: "b", autoMigrate: true, officialBundleAvailable: true, journal: null }; },
    rollback: async (/** @type {string} */ id) => { calls.push(["rollback", id]); return { defaultMode: "b", autoMigrate: true, officialBundleAvailable: true, journal: null }; },
  };
  const handlers = createWorkspaceMigrationHandlers(() => service);
  const getResponse = handlers.get();
  assert.equal(getResponse.status, 200);
  assert.equal((/** @type {any} */ (await getResponse.json())).defaultMode, "b");

  const retryRequest = new Request("http://localhost/api/wsl-env/migrations/retry", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ workspaceIds: ["ws-1"] }),
  });
  assert.equal((await handlers.retry(retryRequest)).status, 200);
  assert.deepEqual(calls[0], ["retry", ["ws-1"]]);

  const rollbackRequest = new Request("http://localhost/api/wsl-env/migrations/rollback", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ workspaceId: "ws-1" }),
  });
  assert.equal((await handlers.rollback(rollbackRequest)).status, 200);
  assert.deepEqual(calls[1], ["rollback", "ws-1"]);
});

test("route registers all three paths and resolves the service lazily", async () => {
  /** @type {Map<string, any>} */
  const routes = new Map();
  /** @type {any} */
  let service;
  const connection = { fetch: { register: (/** @type {any} */ route) => { routes.set(route.path, route); return () => {}; } } };
  const root = {
    get: (/** @type {string} */ name) => name === "workspaceMigration" ? service : undefined,
    inject: (/** @type {any} */ _deps, /** @type {any} */ callback) => { callback({ get: (/** @type {string} */ name) => name === "connection" ? connection : root.get(name) }); },
  };
  apply(root);
  assert.deepEqual([...routes.keys()].sort(), ["/api/wsl-env/migrations", "/api/wsl-env/migrations/retry", "/api/wsl-env/migrations/rollback"]);
  const status = { defaultMode: "b", autoMigrate: true, officialBundleAvailable: true, journal: null };
  service = { status: () => status, retry: async () => status, rollback: async () => status };
  const route = routes.get("/api/wsl-env/migrations");
  assert.ok(route !== undefined);
  const response = await route.fetch(new Request("http://localhost/api/wsl-env/migrations"));
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), { ok: true, ...status });
});

test("unavailable service, malformed bodies and service failures keep their statuses", async () => {
  const missing = createWorkspaceMigrationHandlers(() => undefined);
  const getMissing = missing.get();
  assert.equal(getMissing.status, 404);
  assert.equal((/** @type {any} */ (await getMissing.json())).ok, false);
  assert.equal((await missing.retry(new Request("http://localhost/retry", { method: "POST", headers: { "content-type": "application/json" }, body: "{}" }))).status, 404);
  assert.equal((await missing.rollback(new Request("http://localhost/rollback", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ workspaceId: "ws-1" }) }))).status, 404);

  /** @type {any} */
  let failure;
  const status = { defaultMode: "b", autoMigrate: true, officialBundleAvailable: true, journal: null };
  const handlers = createWorkspaceMigrationHandlers(() => (/** @type {any} */ ({
    status: () => status,
    retry: async () => { throw failure; },
    rollback: async () => { throw failure; },
  })));
  const post = (/** @type {string} */ path, /** @type {string | undefined} */ contentType, /** @type {string} */ body) => new Request(`http://localhost${path}`, {
    method: "POST",
    ...(contentType === undefined ? {} : { headers: { "content-type": contentType } }),
    body,
  });
  assert.equal((await handlers.retry(post("/retry", undefined, "{}"))).status, 415);
  assert.equal((await handlers.retry(post("/retry", "application/json", "[]"))).status, 415);
  assert.equal((await handlers.rollback(post("/rollback", "application/json", "{}"))).status, 400);
  assert.equal((await handlers.rollback(post("/rollback", "application/json", JSON.stringify({ workspaceId: "" })))).status, 400);
  failure = new WorkspaceMigrationBusyError();
  const busy = await handlers.retry(post("/retry", "application/json", JSON.stringify({ workspaceIds: ["ws-1"] })));
  assert.equal(busy.status, 503);
  assert.deepEqual(await busy.json(), { ok: false, code: "WORKSPACE_MIGRATION_BUSY", error: "workspace migration is busy: no WSL execution host is ready" });
  failure = new Error("workspace migration is busy: no WSL execution host is ready");
  const noisyMessage = await handlers.retry(post("/retry", "application/json", JSON.stringify({ workspaceIds: ["ws-1"] })));
  assert.equal(noisyMessage.status, 500, "busy must be recognised by its type, not its message text");
  assert.deepEqual(await noisyMessage.json(), { ok: false, error: "workspace migration is busy: no WSL execution host is ready" });
  failure = "plain string failure";
  const failed = await handlers.rollback(post("/rollback", "application/json", JSON.stringify({ workspaceId: "ws-1" })));
  assert.equal(failed.status, 500);
  assert.deepEqual(await failed.json(), { ok: false, error: "plain string failure" });

  failure = new WorkspaceMigrationBundleError();
  const bundle = await handlers.retry(post("/retry", "application/json", JSON.stringify({ workspaceIds: ["ws-1"] })));
  assert.equal(bundle.status, 503);
  assert.deepEqual(await bundle.json(), {
    ok: false,
    code: "WORKSPACE_MIGRATION_BUNDLE_UNAVAILABLE",
    error: "workspace migration requires the official Execution Host bundle; enable it and restart DeepSeek Harness",
  });
});
