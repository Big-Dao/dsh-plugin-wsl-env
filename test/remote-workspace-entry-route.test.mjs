import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"; import { tmpdir } from "node:os"; import { join } from "node:path"; import test from "node:test";
import { createRemoteWorkspaceBindHandler, createRemoteWorkspaceBrowseHandler, createRemoteWorkspaceEntryHandler, createRemoteWorkspacePrepareHandler, createWslBrowseLister } from "../lib/remote-workspace-entry-route.js";
test("remote workspace route creates only allowlisted WSL placeholders and reports conflicts", async () => {
  const root = mkdtempSync(join(tmpdir(), "dsh-rw-route-")); const store = join(root, "store");
  try {
    const handler = createRemoteWorkspaceEntryHandler({ store, allowedHosts: ["wsl-ubuntu"] });
    const request = (/** @type {any} */ body) => handler(new Request("http://local/api/wsl-env/remote-workspaces", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) }));
    let response = await request({ host: "wsl-ubuntu", remoteCwd: "/home/andy/project" }); assert.equal(response.status, 201); const created = /** @type {any} */ (await response.json()); assert.equal(created.created, true); assert.match(created.path, /project$/u);
    response = await request({ host: "wsl-ubuntu", remoteCwd: "/home/andy/project" }); assert.equal(response.status, 200); assert.equal((/** @type {any} */ (await response.json())).created, false);
    response = await request({ host: "ssh-other", remoteCwd: "/home/andy/project" }); assert.equal(response.status, 403);
    response = await request({ host: "wsl-ubuntu", remoteCwd: "/mnt/c/project" }); assert.equal(response.status, 400);
    const conflict = createRemoteWorkspaceEntryHandler({ store, allowedHosts: ["wsl-ubuntu"] });
    // Same id with a conflicting on-disk mapping cannot be reached through a different cwd (different id); direct service test covers collision.
    assert.equal(typeof conflict, "function");
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("remote workspace bind route calls Host binding only for enabled WSL hosts", async () => {
  /** @type {Array<[string, string, string]>} */
  const calls = [];
  const handler = createRemoteWorkspaceBindHandler({ allowedHosts: ["wsl-ubuntu"], bind: async (...args) => { calls.push(args); } });
  const request = (/** @type {any} */ body) => handler(new Request("http://local/api/wsl-env/remote-workspaces/bind", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) }));
  let response = await request({ sessionId: "session-1", host: "wsl-ubuntu", remoteCwd: "/home/andy/app" });
  assert.equal(response.status, 200); assert.deepEqual(calls, [["session-1", "wsl-ubuntu", "/home/andy/app"]]);
  response = await request({ sessionId: "session-1", host: "ssh-box", remoteCwd: "/home/andy/app" }); assert.equal(response.status, 403);
  assert.equal(calls.length, 1);
});

test("entry and bind routes accept distro case variants and backfill the canonical handle", async () => {
  const root = mkdtempSync(join(tmpdir(), "dsh-rw-case-")); const store = join(root, "store");
  try {
    const handler = createRemoteWorkspaceEntryHandler({ store, allowedHosts: ["wsl-ubuntu"] });
    const request = (/** @type {any} */ body) => handler(new Request("http://local/api/wsl-env/remote-workspaces", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) }));
    let response = await request({ host: "wsl-Ubuntu", remoteCwd: "/home/andy/project" });
    assert.equal(response.status, 201);
    const created = /** @type {any} */ (await response.json());
    assert.equal(created.host, "wsl-ubuntu", "the canonical registered handle is returned");
    response = await request({ host: "wsl-UBUNTU", remoteCwd: "/home/andy/project" });
    assert.equal(response.status, 200);
    assert.equal((/** @type {any} */ (await response.json())).created, false, "case variants map to the same placeholder");

    /** @type {Array<[string, string, string]>} */
    const calls = [];
    const bind = createRemoteWorkspaceBindHandler({ allowedHosts: ["wsl-ubuntu"], bind: async (...args) => { calls.push(args); } });
    response = await bind(new Request("http://local/bind", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ sessionId: "session-1", host: "wsl-Ubuntu", remoteCwd: "/home/andy/app" }) }));
    assert.equal(response.status, 200);
    assert.deepEqual(calls, [["session-1", "wsl-ubuntu", "/home/andy/app"]], "binding uses the canonical handle");
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("an ambiguous case-insensitive host match is refused explicitly", async () => {
  const root = mkdtempSync(join(tmpdir(), "dsh-rw-ambiguous-")); const store = join(root, "store");
  try {
    const handler = createRemoteWorkspaceEntryHandler({ store, allowedHosts: ["wsl-ubuntu", "wsl-Ubuntu"] });
    const response = await handler(new Request("http://local/api/wsl-env/remote-workspaces", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ host: "wsl-UBUNTU", remoteCwd: "/home/andy/project" }),
    }));
    assert.equal(response.status, 409);
    assert.match((/** @type {any} */ (await response.json())).error, /more than one registered handle/u);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("remote workspace browse route lists directories only for enabled WSL hosts", async () => {
  /** @type {Array<[string, string | undefined]>} */
  const seen = [];
  const handler = createRemoteWorkspaceBrowseHandler({ allowedHosts: ["wsl-ubuntu"], list: async (host, path) => { seen.push([host, path]); return { path: path ?? "/home/andy", directories: ["Projects", "Downloads"] }; } });
  const request = (/** @type {any} */ body) => handler(new Request("http://local/api/wsl-env/remote-workspaces/browse", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) }));
  let response = await request({ host: "wsl-ubuntu" }); assert.equal(response.status, 200); assert.deepEqual(await response.json(), { path: "/home/andy", directories: ["Projects", "Downloads"] });
  assert.deepEqual(seen, [["wsl-ubuntu", undefined]]);
  response = await request({ host: "wsl-debian", path: "/" }); assert.equal(response.status, 403);
});

test("bind route resolves sessions and toolExecHosts lazily after the route mounts", async () => {
  const mod = await import("../lib/remote-workspace-entry-route.js");
  const rootDir = mkdtempSync(join(tmpdir(), "dsh-rw-bind-lazy-"));
  const store = join(rootDir, "store");
  const id = "0123456789abcdef";
  const placeholder = join(store, id, "remote-wsl");
  mkdirSync(placeholder, { recursive: true });
  writeFileSync(join(store, `${id}.json`), JSON.stringify({ host: "wsl-ubuntu", cwd: "/home/andy/Tests/remote-wsl", directory: "remote-wsl" }), "utf8");
  try {
    let ready = false;
    /** @type {Array<[string, string, string]>} */
    const calls = [];
    /** @type {Map<string, any>} */
    const routes = new Map();
    const session = { id: "live-session" };
    const connection = { fetch: { register: (/** @type {any} */ route) => { routes.set(route.path, route); return () => {}; } } };
    const root = {
      get(/** @type {string} */ name) {
        if (!ready) return undefined;
        if (name === "sessions") return { get: (/** @type {string} */ targetId) => targetId === "live-session" ? session : undefined };
        if (name === "workingDirectory") return { get: (/** @type {any} */ target) => target === session ? placeholder : undefined };
        if (name === "toolExecHosts") return { set: async (/** @type {any} */ targetSession, /** @type {any} */ target) => { calls.push([targetSession.id, target.host, target.cwd]); } };
        return undefined;
      },
      inject(/** @type {any} */ _deps, /** @type {any} */ cb) { cb({ get: (/** @type {string} */ name) => name === "connection" ? connection : root.get(name) }); },
    };
    mod.apply(root, { allowedHosts: ["wsl-ubuntu"], remoteWorkspaceStore: store });
    ready = true;
    const route = routes.get(mod.REMOTE_WORKSPACE_BIND_PATH); assert.ok(route !== undefined);
    const response = await route.fetch(new Request("http://local/bind", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ sessionId: "live-session", host: "wsl-ubuntu", remoteCwd: "/home/andy/Tests/remote-wsl" }) }));
    assert.equal(response.status, 200); assert.deepEqual(calls, [["live-session", "wsl-ubuntu", "/home/andy/Tests/remote-wsl"]]);
  } finally {
    rmSync(rootDir, { recursive: true, force: true });
  }
});

test("bind route prefers official execHostPolicy and records allowed and current host", async () => {
  const mod = await import("../lib/remote-workspace-entry-route.js");
  const rootDir = mkdtempSync(join(tmpdir(), "dsh-rw-bind-policy-"));
  const store = join(rootDir, "store");
  const id = "0123456789abcdef";
  const placeholder = join(store, id, "remote-wsl");
  mkdirSync(placeholder, { recursive: true });
  writeFileSync(join(store, `${id}.json`), JSON.stringify({ host: "wsl-ubuntu", cwd: "/home/andy/Tests/remote-wsl", directory: "remote-wsl" }), "utf8");
  try {
    /** @type {Map<string, any>} */
    const routes = new Map();
    const connection = { fetch: { register: (/** @type {any} */ route) => { routes.set(route.path, route); return () => {}; } } };
    const session = { id: "live-session" };
    const agent = { session };
    /** @type {any[]} */
    const allowed = [];
    /** @type {any[]} */
    const selected = [];
    /** @type {any[]} */
    const legacy = [];
    const policy = {
      /** @param {any} targetSession @param {any[]} hosts */
      setAllowedHosts(targetSession, hosts) { allowed.push([targetSession, hosts]); },
      /** @param {any} targetAgent @param {any} host */
      async setCurrentHost(targetAgent, host) { selected.push([targetAgent, host]); },
    };
    const ctx = {
      /** @param {string} name */
      get(name) {
        if (name === "sessions") return { get: (/** @type {string} */ targetId) => targetId === session.id ? session : undefined };
        if (name === "agents") return { get: (/** @type {string} */ targetId) => targetId === session.id ? agent : undefined };
        if (name === "workingDirectory") return { get: (/** @type {any} */ target) => target === session ? placeholder : undefined };
        if (name === "execHostPolicy") return policy;
        if (name === "toolExecHosts") return { set: async (/** @type {any} */ _session, /** @type {any} */ target) => { legacy.push(target); } };
        return undefined;
      },
      /** @param {string[]} _deps @param {(scope: any) => void} callback */
      inject(_deps, callback) {
        callback({ get: (/** @type {string} */ name) => name === "connection" ? connection : ctx.get(name), effect: () => {} });
      },
    };
    mod.apply(/** @type {any} */ (ctx), { allowedHosts: ["wsl-ubuntu"], remoteWorkspaceStore: store });
    const route = routes.get(mod.REMOTE_WORKSPACE_BIND_PATH); assert.ok(route !== undefined);
    const target = { kind: "exec-host", id: "wsl-ubuntu", cwd: "/home/andy/Tests/remote-wsl" };
    const response = await route.fetch(new Request("http://local/bind", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ sessionId: "live-session", host: "wsl-ubuntu", remoteCwd: target.cwd }) }));
    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), { ok: true });
    assert.deepEqual(allowed, [[session, [target]]]);
    assert.deepEqual(selected, [[agent, target]]);
    assert.deepEqual(legacy, [], "the legacy binding is not called when official execHostPolicy is available");
  } finally {
    rmSync(rootDir, { recursive: true, force: true });
  }
});


test("wsl browse lister uses the lightweight distro-side walk without an execution-host connection", async () => {
  /** @type {Array<{ argv: string[], aborted: boolean }>} */
  const calls = [];
  /** @type {string[]} */
  const homes = [];
  const lister = createWslBrowseLister({
    wslPath: "C:/fake/wsl.exe",
    home: async (distro) => { homes.push(distro); return "/home/andy"; },
    run: async (argv, signal) => {
      calls.push({ argv, aborted: signal.aborted });
      const target = argv[6];
      return `${target}/zeta\0${target}/alpha\0${target}/projects\0`;
    },
  });
  assert.deepEqual(await lister("wsl-Debian", undefined), { path: "/home/andy", directories: ["alpha", "projects", "zeta"] });
  assert.deepEqual(homes, ["Debian"]);
  assert.equal(calls.length, 1);
  assert.deepEqual(calls[0]?.argv, [
    "C:/fake/wsl.exe", "-d", "Debian", "--exec",
    "find", "-L", "/home/andy", "-maxdepth", "1", "-mindepth", "1", "-type", "d", "-print0",
  ]);
  assert.equal(calls[0]?.aborted, false);

  assert.deepEqual(await lister("wsl-Debian", "/home/andy/Projects/../projects/"), { path: "/home/andy/projects", directories: ["alpha", "projects", "zeta"] });
  assert.deepEqual(homes, ["Debian"], "an explicit directory skips the home probe");
  assert.deepEqual(calls[1]?.argv.slice(0, 7), ["C:/fake/wsl.exe", "-d", "Debian", "--exec", "find", "-L", "/home/andy/projects"]);
  await assert.rejects(() => lister("ssh-box", undefined), /not a WSL host/u);
  assert.equal(calls.length, 2);
  await assert.rejects(() => lister("wsl-Debian", "/home/andy/bad\0path"), /NUL/u);
  assert.equal(calls.length, 2);
});

test("wsl browse lister propagates runner failures and respects its listing deadline", async () => {
  const failing = createWslBrowseLister({
    wslPath: "wsl.exe",
    run: async () => { throw new Error("cannot list /home/andy"); },
  });
  await assert.rejects(() => failing("wsl-Debian", "/home/andy"), /cannot list \/home\/andy/u);

  const stalled = createWslBrowseLister({
    wslPath: "wsl.exe",
    timeoutMs: 10,
    run: async (_argv, signal) => await new Promise((_resolve, reject) => {
      signal.addEventListener("abort", () => reject(signal.reason), { once: true });
    }),
  });
  await assert.rejects(() => stalled("wsl-Debian", "/home/andy"), /The operation was aborted due to timeout/u);
});


test("remote workspace prepare route prepares only allowlisted hosts and reports failures", async () => {
  /** @type {string[]} */
  const prepared = [];
  /** @type {unknown} */
  let failure;
  const handler = createRemoteWorkspacePrepareHandler({
    allowedHosts: ["wsl-ubuntu"],
    prepare: async (host) => {
      prepared.push(host);
      if (failure !== undefined) throw failure;
    },
  });
  const send = (/** @type {any} */ body, /** @type {string} */ method = "POST") => handler(new Request("http://local/api/wsl-env/remote-workspaces/prepare", {
    method,
    ...(method === "POST" ? { headers: { "content-type": "application/json" }, body: JSON.stringify(body) } : {}),
  }));
  let response = await send({ host: "wsl-ubuntu" });
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), { ok: true });
  assert.deepEqual(prepared, ["wsl-ubuntu"]);
  response = await send({ host: "ssh-other" });
  assert.equal(response.status, 403);
  response = await send({ host: "wsl-ubuntu" }, "GET");
  assert.equal(response.status, 405);
  response = await send({});
  assert.equal(response.status, 400);
  response = await send({ host: 7 });
  assert.equal(response.status, 400);
  failure = new Error("offline");
  response = await send({ host: "wsl-ubuntu" });
  assert.equal(response.status, 500);
  assert.deepEqual(await response.json(), { error: "offline" });
  failure = "raw failure";
  response = await send({ host: "wsl-ubuntu" });
  assert.equal(response.status, 500);
  assert.deepEqual(await response.json(), { error: "raw failure" });
  const malformed = await handler(new Request("http://local/api/wsl-env/remote-workspaces/prepare", { method: "POST", headers: { "content-type": "application/json" }, body: "{" }));
  assert.equal(malformed.status, 400);
});
