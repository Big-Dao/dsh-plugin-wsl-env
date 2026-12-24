import test from "node:test";
import assert from "node:assert/strict";
import { createSessionModes } from "../client/session-modes.js";

/**
 * Mimic React's lazy initializer support; the store is exercised without a renderer.
 * @template T
 * @param {T | (() => T)} value - initial state or initializer.
 * @returns {[T, (next: T | ((prev: T) => T)) => void]} initial state and a no-op setter.
 */
const useStateStub = (value) => {
  /** @type {T} */
  const initial = typeof value === "function" ? (/** @type {() => T} */ (value))() : value;
  return [initial, () => {}];
};

/** @type {ReactApi} */
const react = {
  createElement: () => null,
  useState: useStateStub,
  useEffect: () => {},
  useRef: (value) => ({ current: value }),
};

const snapshot = {
  ok: true, autoRepair: true, policyAvailable: true,
  repairSeam: { state: "active", reason: "wrapped" },
  workspaces: [],
  sessions: [{
    sessionId: "s1", type: "legacy-wsl-b", preset: "standard", mismatch: false,
    repair: { needed: true, target: "wsl-b", targetAvailable: true, state: "pending", from: "standard" },
  }],
};

/**
 * Replace `globalThis.fetch` for one test and record every request.
 * @param {unknown} body - the snapshot route's JSON answer.
 * @param {(url: string, init: RequestInit) => Response | Promise<Response>} [handler] - optional custom responder.
 * @returns {{ calls: Array<{ url: string, method: string, body: unknown }>, restore: () => void }} recorded calls and the restorer.
 */
const withFetch = (body, handler) => {
  const previous = globalThis.fetch;
  /** @type {Array<{ url: string, method: string, body: unknown }>} */
  const calls = [];
  globalThis.fetch = async (url, init = {}) => {
    calls.push({ url: String(url), method: init.method ?? "GET", body: init.body });
    if (handler !== undefined) return handler(String(url), init);
    const route = String(url).endsWith("/repair") ? { ok: true, repaired: true, type: "wsl-b" } : body;
    return new Response(JSON.stringify(route), { status: 200, headers: { "content-type": "application/json" } });
  };
  return { calls, restore: () => { globalThis.fetch = previous; } };
};

test("the store loads the snapshot and repairs a pending session once", async () => {
  const fetch = withFetch(snapshot);
  try {
    const store = createSessionModes(react);
    store.attach({ get: () => undefined });
    await store.load();
    const loaded = store.getSnapshot();
    assert.equal(loaded.phase, "ready");
    assert.ok(loaded.data);
    const pending = loaded.data.sessions[0];
    assert.ok(pending);
    assert.equal(pending.repair.needed, true);

    const first = store.repair("s1");
    const second = store.repair("s1");
    await Promise.all([first, second]);
    assert.equal(fetch.calls.filter((call) => call.url.endsWith("/repair")).length, 1);
    assert.equal(fetch.calls.filter((call) => call.url === "/api/wsl-env/session-modes").length, 2);
    const post = fetch.calls.find((call) => call.url.endsWith("/repair"));
    assert.ok(post);
    assert.ok(typeof post.body === "string");
    assert.equal(post.method, "POST");
    assert.deepEqual(JSON.parse(post.body), { sessionId: "s1" });
  } finally {
    fetch.restore();
  }
});

test("a target-unavailable or auto-repair-disabled snapshot does not post", async () => {
  const pending = snapshot.sessions[0];
  assert.ok(pending);
  const unavailable = { ...snapshot, sessions: [{ ...pending, repair: { ...pending.repair, targetAvailable: false } }] };
  const fetch = withFetch(unavailable);
  try {
    const store = createSessionModes(react);
    store.attach({ get: () => undefined });
    await store.load();
    await store.repair("s1");
    assert.equal(fetch.calls.filter((call) => call.url.endsWith("/repair")).length, 0);
  } finally {
    fetch.restore();
  }
});

test("a normal repair response leaves no error and clears the repairing mark", async () => {
  const fetch = withFetch(snapshot);
  try {
    const store = createSessionModes(react);
    store.attach({ get: () => undefined });
    await store.load();
    const request = store.repair("s1");
    await request;
    assert.equal(store.getSnapshot().repairErrors.s1, undefined);
    assert.equal(store.getSnapshot().repairing.size, 0);
  } finally {
    fetch.restore();
  }
});
