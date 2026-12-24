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

/** @type {import("../lib/session-modes.js").SessionModeRepairOutcome} */
const repairOutcome = {
  repaired: true,
  type: "wsl-b",
  repair: {
    needed: false,
    target: "wsl-b",
    targetAvailable: true,
    state: "converted",
    from: "standard",
    at: "2026-12-24T00:00:00.000Z",
  },
};

test("GET returns the snapshot and the route registers its path", async () => {
  const handlers = createSessionModesHandlers(() => ({
    snapshot: async () => snapshot,
    repairSession: async () => repairOutcome,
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
        ? { snapshot: async () => snapshot, repairSession: async () => repairOutcome }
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
      if (sessionId === "reasoned") {
        return {
          ...repairOutcome,
          repair: { ...repairOutcome.repair, reason: "recorded conversion" },
          reason: "recorded conversion",
        };
      }
      return repairOutcome;
    },
  };
  const handlers = createSessionModesHandlers(() => service);
  const post = (/** @type {unknown} */ body) => new Request("http://localhost/api/wsl-env/session-modes/repair", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  const success = await handlers.repair(post({ sessionId: "s1" }));
  assert.equal(success.status, 200);
  assert.deepEqual(await success.json(), { ok: true, ...repairOutcome });
  const reasoned = await handlers.repair(post({ sessionId: "reasoned" }));
  assert.deepEqual(await reasoned.json(), {
    ok: true,
    ...repairOutcome,
    repair: { ...repairOutcome.repair, reason: "recorded conversion" },
    reason: "recorded conversion",
  });
  assert.equal((await handlers.repair(post({ sessionId: "missing" }))).status, 404);
  assert.equal((await handlers.repair(post({ sessionId: "running" }))).status, 409);
  assert.equal((await handlers.repair(post({}))).status, 400);
});

test("GET reports a failing snapshot and POST distinguishes a missing repair method", async () => {
  const failing = createSessionModesHandlers(() => ({
    snapshot: async () => { throw new Error("snapshot exploded"); },
    repairSession: async () => repairOutcome,
  }));
  const failedGet = await failing.get();
  assert.equal(failedGet.status, 500);
  assert.deepEqual(await failedGet.json(), { ok: false, error: "snapshot exploded" });

  const snapshotOnly = createSessionModesHandlers(() => /** @type {any} */ ({ snapshot: async () => snapshot }));
  const repair = (/** @type {unknown} */ body) => new Request("http://localhost/api/wsl-env/session-modes/repair", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  const missing = await snapshotOnly.repair(repair({ sessionId: "s1" }));
  assert.equal(missing.status, 503);
  assert.equal((/** @type {any} */ (await missing.json())).error, "session mode repair is unavailable");
});

test("POST repair rejects a non-JSON content type, malformed JSON and non-object bodies as bad requests", async () => {
  const handlers = createSessionModesHandlers(() => ({
    snapshot: async () => snapshot,
    repairSession: async () => repairOutcome,
  }));
  const rawPost = (/** @type {string} */ contentType, /** @type {string} */ body) => new Request("http://localhost/api/wsl-env/session-modes/repair", {
    method: "POST",
    headers: { "content-type": contentType },
    body,
  });
  const wrongType = await handlers.repair(rawPost("text/plain", JSON.stringify({ sessionId: "s1" })));
  assert.equal(wrongType.status, 400);
  const malformed = await handlers.repair(rawPost("application/json; charset=utf-8", "{not-json"));
  assert.equal(malformed.status, 400);
  const array = await handlers.repair(rawPost("application/json", JSON.stringify(["s1"])));
  assert.equal(array.status, 400);
  const valid = await handlers.repair(rawPost("application/json; charset=utf-8", JSON.stringify({ sessionId: "s1" })));
  assert.equal(valid.status, 200);
});
