/**
 * Route-level edge coverage for the experimental remote-workspace handlers:
 * method/JSON validation, allowlist functions, error status codes, the
 * default host listing, browse, resolve and runtime handlers, and disposal.
 *
 *   node --test test/remote-workspace-route-edge.test.mjs
 */
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import * as route from "../lib/remote-workspace-entry-route.js";
import { planRemoteWorkspaceEntry } from "../lib/remote-workspace-entry.js";

/** @param {any} handler @param {string} path @param {any} body @param {string} [method] */
function send(handler, path, body, method = "POST") {
  /** @type {RequestInit} */
  const init = { method, headers: { "content-type": "application/json" } };
  if (method !== "GET" && method !== "HEAD") init.body = typeof body === "string" ? body : JSON.stringify(body);
  return handler(new Request(`http://local${path}`, init));
}

test("entry handler covers method, JSON, validation, function allowlists and error statuses", async () => {
  const root = mkdtempSync(join(tmpdir(), "dsh-rw-route-edge-"));
  const store = join(root, "store");
  try {
    const handler = route.createRemoteWorkspaceEntryHandler({
      store,
      allowedHosts: () => ["wsl-ubuntu"],
    });
    let response = await handler(new Request("http://local/entry", { method: "GET" }));
    assert.equal(response.status, 405);
    response = await send(handler, "/entry", "{");
    assert.equal(response.status, 400);
    for (const body of [{}, { host: 5, remoteCwd: "/home/a" }, { host: "wsl-ubuntu" }, { host: "wsl-ubuntu", remoteCwd: 5 }]) {
      response = await send(handler, "/entry", body);
      assert.equal(response.status, 400, JSON.stringify(body));
    }
    response = await send(handler, "/entry", { host: "wsl-debian", remoteCwd: "/home/a" });
    assert.equal(response.status, 403);
    response = await send(handler, "/entry", { host: "wsl-ubuntu", remoteCwd: "/mnt/c/project" });
    assert.equal(response.status, 400);
    assert.equal((/** @type {any} */ (await response.json())).code, "REMOTE_WORKSPACE_INPUT");

    response = await send(handler, "/entry", { host: "wsl-ubuntu", remoteCwd: "/home/andy/conflict" });
    assert.equal(response.status, 201);
    const plan = planRemoteWorkspaceEntry({ store, host: "wsl-ubuntu", remoteCwd: "/home/andy/conflict" });
    writeFileSync(plan.markerPath, JSON.stringify({ host: "wsl-ubuntu", cwd: "/home/andy/other", directory: "conflict" }), "utf8");
    response = await send(handler, "/entry", { host: "wsl-ubuntu", remoteCwd: "/home/andy/conflict" });
    assert.equal(response.status, 409);
    assert.equal((/** @type {any} */ (await response.json())).code, "REMOTE_WORKSPACE_CONFLICT");

    const fileStore = join(root, "not-a-directory");
    writeFileSync(fileStore, "blocker", "utf8");
    const broken = route.createRemoteWorkspaceEntryHandler({ store: fileStore, allowedHosts: ["wsl-ubuntu"] });
    response = await send(broken, "/entry", { host: "wsl-ubuntu", remoteCwd: "/home/andy/project" });
    assert.equal(response.status, 500);
    assert.match((/** @type {any} */ (await response.json())).error, /file already exists|EEXIST/u);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("bind handler returns its refusal and error bodies for every branch", async () => {
  /** @type {Array<[string, string, string]>} */
  const calls = [];
  /** @type {unknown} */
  let failure;
  const handler = route.createRemoteWorkspaceBindHandler({
    allowedHosts: () => ["wsl-ubuntu"],
    bind: async (...args) => {
      calls.push(args);
      if (failure !== undefined) throw failure;
    },
  });
  let response = await handler(new Request("http://local/bind", { method: "PUT" }));
  assert.equal(response.status, 405);
  response = await send(handler, "/bind", "not-json");
  assert.equal(response.status, 400);
    for (const body of [{}, { sessionId: 1, host: "wsl-ubuntu", remoteCwd: "/a" }, { sessionId: "s", host: "wsl-ubuntu" }]) {
    response = await send(handler, "/bind", body);
    assert.equal(response.status, 400, JSON.stringify(body));
  }
  response = await send(handler, "/bind", { sessionId: "s", host: "ssh-box", remoteCwd: "/a" });
  assert.equal(response.status, 403);
  response = await send(handler, "/bind", { sessionId: "s", host: "wsl-ubuntu", remoteCwd: "/home/a" });
  assert.equal(response.status, 200);
  assert.deepEqual(calls, [["s", "wsl-ubuntu", "/home/a"]]);
  assert.deepEqual(await response.json(), { ok: true });

  failure = new Error("host binding failed");
  response = await send(handler, "/bind", { sessionId: "s", host: "wsl-ubuntu", remoteCwd: "/home/a" });
  assert.equal(response.status, 409);
  assert.deepEqual(await response.json(), { error: "host binding failed" });
  failure = "plain refusal";
  response = await send(handler, "/bind", { sessionId: "s", host: "wsl-ubuntu", remoteCwd: "/home/a" });
  assert.equal(response.status, 409);
  assert.deepEqual(await response.json(), { error: "plain refusal" });
});

test("browse handler validates input and reports list failures with both error shapes", async () => {
  /** @type {unknown} */
  let failure;
  const handler = route.createRemoteWorkspaceBrowseHandler({
    allowedHosts: () => ["wsl-ubuntu"],
    list: async (_host, path) => {
      if (failure !== undefined) throw failure;
      return { path: path ?? "/home/andy", directories: ["Projects"] };
    },
  });
  let response = await handler(new Request("http://local/browse", { method: "DELETE" }));
  assert.equal(response.status, 405);
  response = await send(handler, "/browse", "{");
  assert.equal(response.status, 400);
  for (const body of [{}, { host: 5 }, { host: "wsl-ubuntu", path: 5 }]) {
    response = await send(handler, "/browse", body);
    assert.equal(response.status, 400, JSON.stringify(body));
  }
  response = await send(handler, "/browse", { host: "wsl-debian" });
  assert.equal(response.status, 403);
  response = await send(handler, "/browse", { host: "wsl-ubuntu", path: "/home/andy/Projects" });
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), { path: "/home/andy/Projects", directories: ["Projects"] });

  failure = new Error("cannot list");
  response = await send(handler, "/browse", { host: "wsl-ubuntu" });
  assert.equal(response.status, 400);
  assert.deepEqual(await response.json(), { error: "cannot list" });
  failure = "string failure";
  response = await send(handler, "/browse", { host: "wsl-ubuntu" });
  assert.equal(response.status, 400);
  assert.deepEqual(await response.json(), { error: "string failure" });
});

test("resolve handler covers validation, found, absent and both error shapes", async () => {
  /** @type {any} */
  let outcome = { sessionId: "s", localPath: "/tmp/p", host: "wsl-ubuntu", remoteCwd: "/home/u" };
  const handler = route.createRemoteWorkspaceResolveHandler({
    resolve: async () => {
      if (outcome instanceof Error || typeof outcome === "string") throw outcome;
      return outcome;
    },
  });
  let response = await handler(new Request("http://local/resolve", { method: "GET" }));
  assert.equal(response.status, 405);
  response = await send(handler, "/resolve", "nope");
  assert.equal(response.status, 400);
  for (const body of [{}, { sessionId: 5 }, { sessionId: "s", localPath: 5 }]) {
    response = await send(handler, "/resolve", body);
    assert.equal(response.status, 400, JSON.stringify(body));
  }
  response = await send(handler, "/resolve", { sessionId: "s", localPath: "/tmp/p" });
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), outcome);
  outcome = undefined;
  response = await send(handler, "/resolve", { sessionId: "s" });
  assert.deepEqual(await response.json(), { session: null });
  outcome = new Error("resolve failed");
  response = await send(handler, "/resolve", { sessionId: "s" });
  assert.equal(response.status, 500);
  assert.deepEqual(await response.json(), { error: "resolve failed" });
  outcome = "raw failure";
  response = await send(handler, "/resolve", { sessionId: "s" });
  assert.equal(response.status, 500);
  assert.deepEqual(await response.json(), { error: "raw failure" });
});

test("apply installs the default host listing, browse, resolve, runtime handlers and disposes them", async () => {
  const root = mkdtempSync(join(tmpdir(), "dsh-rw-apply-"));
  const store = join(root, "store");
  const id = "0123456789abcdef";
  const placeholder = join(store, id, "proj");
  mkdirSync(placeholder, { recursive: true });
  writeFileSync(join(store, `${id}.json`), JSON.stringify({ host: "wsl-ubuntu", cwd: "/home/u/proj", directory: "proj" }), "utf8");
  /** @type {Map<string, any>} */
  const routes = new Map();
  /** @type {string[]} */
  const disposed = [];
  /** @type {(() => void) | undefined} */
  let disposeAll;
  const connection = {
    fetch: {
      /** @param {any} spec */
      register(spec) { routes.set(spec.path, spec); return () => { disposed.push(spec.path); }; },
    },
  };
  /** @type {Array<[string, string, string]>} */
  const bindings = [];
  const liveSession = { id: "live" };
  let registry = /** @type {any} */ ({
    list: () => [{ handle: "wsl-ubuntu" }, { handle: "ssh-other" }, { handle: "wsl-debian" }],
    handle: (/** @type {string} */ host) => ({ host }),
    capabilities: async () => ({ home: "/home/andy" }),
    define: () => /** @param {any} _handle @param {any} args */ async (_handle, args) => ({
      path: args.path,
      entries: [
        { name: "Work", type: "directory" },
        { name: "file.txt", type: "file" },
        { name: "Alpha", type: "directory" },
      ],
    }),
  });
  let hostResult = { id: "wsl-ubuntu", cwd: "/home/u/proj" };
  let localResult = placeholder;
  let sessionsAvailable = true;
  const ctx = {
    /** @param {string} name */
    get(name) {
      if (name === "execHosts") return registry;
      if (name === "sessions") return sessionsAvailable ? { get: (/** @type {string} */ sessionId) => sessionId === "live" ? liveSession : undefined } : undefined;
      if (name === "toolExecHosts") return { set: async (/** @type {any} */ session, /** @type {any} */ target) => { bindings.push([session.id, target.host, target.cwd]); } };
      if (name === "workingDirectory") return { host: () => hostResult, get: () => localResult };
      return undefined;
    },
    /** @param {string[]} deps @param {(scope: any) => void} callback */
    inject(deps, callback) {
      assert.deepEqual(deps, ["connection"]);
      callback({
        get: (/** @type {string} */ name) => name === "connection" ? connection : ctx.get(name),
        effect: (/** @type {() => () => void} */ install) => { disposeAll = install(); },
      });
    },
  };
  try {
    route.apply(/** @type {any} */ (ctx), { remoteWorkspaceStore: store });
    assert.equal(routes.size, 5);
    for (const key of [
      route.REMOTE_WORKSPACE_ENTRY_PATH, route.REMOTE_WORKSPACE_BIND_PATH, route.REMOTE_WORKSPACE_BROWSE_PATH,
      route.REMOTE_WORKSPACE_RESOLVE_PATH, route.REMOTE_WORKSPACE_RUNTIME_PATH,
    ]) assert.ok(routes.has(key), key);

    const entry = routes.get(route.REMOTE_WORKSPACE_ENTRY_PATH)?.fetch;
    let response = await send(entry, "/entry", { host: "wsl-ubuntu", remoteCwd: "/home/andy/via-default" });
    assert.equal(response.status, 201);
    response = await send(entry, "/entry", { host: "ssh-other", remoteCwd: "/home/andy/via-default" });
    assert.equal(response.status, 403);

    const bind = routes.get(route.REMOTE_WORKSPACE_BIND_PATH)?.fetch;
    response = await send(bind, "/bind", { sessionId: "live", host: "wsl-ubuntu", remoteCwd: "/home/u/proj" });
    assert.equal(response.status, 200);
    assert.deepEqual(bindings, [["live", "wsl-ubuntu", "/home/u/proj"]]);
    response = await send(bind, "/bind", { sessionId: "gone", host: "wsl-ubuntu", remoteCwd: "/home/u/proj" });
    assert.equal(response.status, 409);
    assert.match((/** @type {any} */ (await response.json())).error, /not live/u);
    sessionsAvailable = false;
    response = await send(bind, "/bind", { sessionId: "live", host: "wsl-ubuntu", remoteCwd: "/home/u/proj" });
    assert.equal(response.status, 409);
    assert.match((/** @type {any} */ (await response.json())).error, /unavailable/u);
    sessionsAvailable = true;

    const browse = routes.get(route.REMOTE_WORKSPACE_BROWSE_PATH)?.fetch;
    response = await send(browse, "/browse", { host: "wsl-ubuntu" });
    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), { path: "/home/andy", directories: ["Alpha", "Work"] });
    const savedCapabilities = registry.capabilities;
    registry.capabilities = undefined;
    response = await send(browse, "/browse", { host: "wsl-ubuntu" });
    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), { path: "/", directories: ["Alpha", "Work"] });
    registry.capabilities = savedCapabilities;
    response = await send(browse, "/browse", { host: "wsl-ubuntu", path: "/home/andy/Work" });
    assert.equal(response.status, 200);
    assert.equal((/** @type {any} */ (await response.json())).path, "/home/andy/Work");

    const savedHandle = registry.handle;
    registry.handle = undefined;
    response = await send(browse, "/browse", { host: "wsl-ubuntu" });
    assert.equal(response.status, 400);
    assert.match((/** @type {any} */ (await response.json())).error, /registry is unavailable/u);
    registry.handle = savedHandle;

    const resolve = routes.get(route.REMOTE_WORKSPACE_RESOLVE_PATH)?.fetch;
    response = await send(resolve, "/resolve", { sessionId: "live" });
    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), { sessionId: "live", localPath: placeholder, host: "wsl-ubuntu", remoteCwd: "/home/u/proj", distro: "ubuntu" });
    hostResult = { id: "ssh-other", cwd: "/srv" };
    response = await send(resolve, "/resolve", { sessionId: "live", localPath: placeholder });
    assert.deepEqual(await response.json(), { sessionId: "live", localPath: placeholder, host: "wsl-ubuntu", remoteCwd: "/home/u/proj", distro: "ubuntu" });
    response = await send(resolve, "/resolve", { sessionId: "cold", localPath: placeholder });
    assert.deepEqual(await response.json(), { sessionId: "cold", localPath: placeholder, host: "wsl-ubuntu", remoteCwd: "/home/u/proj", distro: "ubuntu" });
    response = await send(resolve, "/resolve", { sessionId: "cold", localPath: join(store, "badid", "x") });
    assert.deepEqual(await response.json(), { session: null });
    response = await send(resolve, "/resolve", { sessionId: "cold" });
    assert.deepEqual(await response.json(), { session: null });

    const runtime = routes.get(route.REMOTE_WORKSPACE_RUNTIME_PATH)?.fetch;
    response = await runtime(new Request("http://local/runtime", { method: "GET" }));
    assert.equal(response.status, 200);
    const body = /** @type {any} */ (await response.json());
    assert.ok(Array.isArray(body.runtime));
    assert.ok(Array.isArray(body.workspaceChanges));
    response = await runtime(new Request("http://local/runtime", { method: "POST" }));
    assert.equal(response.status, 405);

    assert.equal(disposed.length, 0, "routes stay registered until the scope disposes");
    disposeAll?.();
    assert.deepEqual(new Set(disposed), new Set(routes.keys()));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("apply is inert without an inject seam or a usable connection route registry", () => {
  assert.doesNotThrow(() => route.apply(/** @type {any} */ ({}), {}));
  assert.doesNotThrow(() => route.apply(/** @type {any} */ ({
    inject(/** @type {any[]} */ _deps, /** @type {(scope: any) => void} */ cb) { cb({}); },
  }), {}));
  assert.doesNotThrow(() => route.apply(/** @type {any} */ ({
    inject(/** @type {any[]} */ _deps, /** @type {(scope: any) => void} */ cb) { cb({ connection: { fetch: {} } }); },
  }), {}));
});
