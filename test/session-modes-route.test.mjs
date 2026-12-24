import test from "node:test";
import assert from "node:assert/strict";
import { apply, createSessionModesHandlers } from "../lib/session-modes-route.js";
import { SessionModeRepairError } from "../lib/session-modes.js";

const snapshot = {
  version: 1, revision: "r1", generatedAt: "2026-12-24T00:00:00.000Z",
  officialBundleAvailable: true, autoRepair: true, policyAvailable: true,
  repairSeam: { state: "active", reason: "wrapped for this check" },
  workspaces: [], sessions: [],
};

test("GET returns the snapshot and the route registers its path", async () => {
  const handlers = createSessionModesHandlers(() => ({
    snapshot: async () => snapshot,
    repairSession: async () => ({ repaired: true, type: "wsl-b" }),
  }));
  const response = await handlers.get();
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), { ok: true, ...snapshot });

  /** @type {any} */
  const routes = new Map();
  /** @type {any} */
  const connection = { fetch: { register: (/** @type {any} */ route) => { routes.set(route.path, route); return () => {}; } } };
  /** @type {any} */
  const root = {
    get: (/** @type {string} */ name) => (name === "connection"
      ? connection
      : name === "sessionModes"
        ? { snapshot: async () => snapshot, repairSession: async () => ({ repaired: true, type: "wsl-b" }) }
        : undefined),
    inject: (/** @type {unknown} */ _deps, /** @type {any} */ callback) => callback({ get: (/** @type {string} */ name) => root.get(name), effect: () => () => {} }),
  };
  apply(root);
  assert.equal(routes.has("/api/wsl-env/session-modes"), true);
  assert.equal(routes.has("/api/wsl-env/session-modes/repair"), true, "the repair route is registered");
  const route = routes.get("/api/wsl-env/session-modes");
  assert.ok(route !== undefined, "the GET route is registered");
  const response2 = await route.fetch(new Request("http://localhost/api/wsl-env/session-modes"));
  assert.equal(response2.status, 200);
  const repairRoute = routes.get("/api/wsl-env/session-modes/repair");
  assert.deepEqual(repairRoute.methods, ["POST"]);
  const repairResponse = await repairRoute.fetch(new Request("http://localhost/api/wsl-env/session-modes/repair", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ sessionId: "s1" }),
  }));
  assert.equal(repairResponse.status, 200);
});

test("an absent service answers 404 instead of throwing", async () => {
  const handlers = createSessionModesHandlers(() => undefined);
  const response = await handlers.get();
  assert.equal(response.status, 404);
  assert.equal((/** @type {any} */ (await response.json())).ok, false);
  const repair = await handlers.repair(new Request("http://localhost/api/wsl-env/session-modes/repair", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ sessionId: "s1" }),
  }));
  assert.equal(repair.status, 404);
});

test("POST repair delegates a valid body and maps stable codes", async () => {
  /** @type {import("../lib/session-modes.js").SessionModesRouteService} */
  const service = {
    snapshot: async () => snapshot,
    repairSession: async (/** @type {string} */ sessionId) => {
      if (sessionId === "missing") throw new SessionModeRepairError("SESSION_NOT_FOUND", "not found");
      if (sessionId === "running") throw new SessionModeRepairError("RUNNING", "busy");
      return { repaired: true, type: "wsl-b" };
    },
  };
  const handlers = createSessionModesHandlers(() => service);
  const post = (/** @type {unknown} */ body) => new Request("http://localhost/api/wsl-env/session-modes/repair", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  assert.equal((await handlers.repair(post({ sessionId: "s1" }))).status, 200);
  assert.equal((await handlers.repair(post({ sessionId: "missing" }))).status, 404);
  assert.equal((await handlers.repair(post({ sessionId: "running" }))).status, 409);
  assert.equal((await handlers.repair(post({}))).status, 400);
});
