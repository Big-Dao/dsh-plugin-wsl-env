import test from "node:test";
import assert from "node:assert/strict";
import { apply, createSessionModesHandlers } from "../lib/session-modes-route.js";

const snapshot = {
  version: 1, revision: "r1", generatedAt: "2026-12-24T00:00:00.000Z",
  officialBundleAvailable: true, autoRepair: true, policyAvailable: true,
  workspaces: [], sessions: [],
};

test("GET returns the snapshot and the route registers its path", async () => {
  const handlers = createSessionModesHandlers(() => ({ snapshot: async () => snapshot }));
  const response = await handlers.get();
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), { ok: true, ...snapshot });

  /** @type {any} */
  const routes = new Map();
  /** @type {any} */
  const connection = { fetch: { register: (/** @type {any} */ route) => { routes.set(route.path, route); return () => {}; } } };
  /** @type {any} */
  const root = {
    get: (/** @type {string} */ name) => (name === "connection" ? connection : name === "sessionModes" ? { snapshot: async () => snapshot } : undefined),
    inject: (/** @type {unknown} */ _deps, /** @type {any} */ callback) => callback({ get: (/** @type {string} */ name) => root.get(name), effect: () => () => {} }),
  };
  apply(root);
  assert.equal(routes.has("/api/wsl-env/session-modes"), true);
  const route = routes.get("/api/wsl-env/session-modes");
  assert.ok(route !== undefined, "the GET route is registered");
  const response2 = await route.fetch(new Request("http://localhost/api/wsl-env/session-modes"));
  assert.equal(response2.status, 200);
});

test("an absent service answers 404 instead of throwing", async () => {
  const handlers = createSessionModesHandlers(() => undefined);
  const response = await handlers.get();
  assert.equal(response.status, 404);
  assert.equal((/** @type {any} */ (await response.json())).ok, false);
});
