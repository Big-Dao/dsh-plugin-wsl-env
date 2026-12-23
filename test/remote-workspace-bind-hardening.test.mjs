/**
 * Regression tests for issue #168 item 4: the remote-workspace bind route must
 * validate `remoteCwd` like the entry route, prove that the target Session's
 * workspace placeholder belongs to the requested `(host, remoteCwd)` before
 * rebinding it, roll back the allowed-host list when the switch fails, and
 * every POST route must demand an `application/json` content-type.
 *
 *   node --test test/remote-workspace-bind-hardening.test.mjs
 */
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import * as route from "../lib/remote-workspace-entry-route.js";

/** @param {any} handler @param {string} path @param {any} body @param {Record<string, string>} [headers] */
function post(handler, path, body, headers = { "content-type": "application/json" }) {
  return handler(new Request(`http://local${path}`, { method: "POST", headers, body: typeof body === "string" ? body : JSON.stringify(body) }));
}

test("every remote-workspace POST handler refuses a non-JSON content-type with 415", async () => {
  /** @type {(...args: any[]) => Promise<void>} */
  const idle = async () => {};
  /** @type {Array<[string, (request: Request) => Promise<Response>]>} */
  const handlers = [
    ["/entry", route.createRemoteWorkspaceEntryHandler({ store: "/unused/store", allowedHosts: ["wsl-ubuntu"] })],
    ["/bind", route.createRemoteWorkspaceBindHandler({ allowedHosts: ["wsl-ubuntu"], bind: idle })],
    ["/browse", route.createRemoteWorkspaceBrowseHandler({ allowedHosts: ["wsl-ubuntu"], list: async () => ({ path: "/", directories: [] }) })],
    ["/prepare", route.createRemoteWorkspacePrepareHandler({ allowedHosts: ["wsl-ubuntu"], prepare: idle })],
    ["/resolve", route.createRemoteWorkspaceResolveHandler({ resolve: async () => undefined })],
  ];
  for (const [path, handler] of handlers) {
    for (const headers of [{ "content-type": "text/plain" }, { "content-type": "application/x-www-form-urlencoded" }, {}]) {
      const response = await post(handler, path, { host: "wsl-ubuntu", remoteCwd: "/home/a", sessionId: "s" }, /** @type {Record<string, string>} */ (headers));
      assert.equal(response.status, 415, `${path} ${JSON.stringify(headers)}`);
      assert.match((/** @type {any} */ (await response.json())).error, /application\/json/u);
    }
    const charset = await post(handler, path, {}, { "content-type": "application/json; charset=utf-8" });
    assert.notEqual(charset.status, 415, `${path} accepts the JSON essence with parameters`);
  }
});

test("bind handler refuses root, relative, drive-mount and NUL remote cwds and forwards the normalized one", async () => {
  /** @type {Array<[string, string, string]>} */
  const calls = [];
  const handler = route.createRemoteWorkspaceBindHandler({ allowedHosts: ["wsl-ubuntu"], bind: async (...args) => { calls.push(args); } });
  for (const remoteCwd of ["/", "relative/dir", "/mnt/c/project", "/home/andy/a\0b", "\\\\wsl.localhost\\ubuntu\\home\\u\\..\\..\\mnt\\c\\p"]) {
    const response = await post(handler, "/bind", { sessionId: "s", host: "wsl-ubuntu", remoteCwd });
    assert.equal(response.status, 400, JSON.stringify(remoteCwd));
    assert.equal(typeof (/** @type {any} */ (await response.json())).error, "string");
  }
  assert.equal(calls.length, 0, "a refused cwd never reaches the Host binding");
  const response = await post(handler, "/bind", { sessionId: "s", host: "wsl-ubuntu", remoteCwd: "/home/andy/Projects/../projects///" });
  assert.equal(response.status, 200);
  assert.deepEqual(calls, [["s", "wsl-ubuntu", "/home/andy/projects"]]);
});

/** A Host fixture whose Session "live" sits in a placeholder mapping to `marker`. @param {{ host: string, cwd: string, directory: string }} marker */
function hostFixture(marker) {
  const root = mkdtempSync(join(tmpdir(), "dsh-rw-bind-"));
  const store = join(root, "store");
  const id = "0123456789abcdef";
  const placeholder = join(store, id, marker.directory);
  mkdirSync(placeholder, { recursive: true });
  writeFileSync(join(store, `${id}.json`), JSON.stringify(marker), "utf8");
  /** @type {Map<string, any>} */
  const routes = new Map();
  const connection = { fetch: { register: (/** @type {any} */ spec) => { routes.set(spec.path, spec); return () => {}; } } };
  const session = { id: "live" };
  const agent = { session };
  const local = { id: "local-session" };
  /** @type {any[]} */
  const allowed = [];
  /** @type {any[]} */
  const selected = [];
  /** @type {any[]} */
  const legacy = [];
  /** @type {unknown} */
  let switchFailure;
  /** @type {{ kind: string, id: string, cwd: string } | undefined} */
  let currentHost;
  const policy = {
    /** @param {any} target @param {any[]} hosts */
    setAllowedHosts(target, hosts) { allowed.push([target, hosts]); },
    /** @param {any} target */
    currentHost(target) { return target === session ? currentHost : undefined; },
    /** @param {any} targetAgent @param {any} host */
    async setCurrentHost(targetAgent, host) {
      selected.push([targetAgent, host]);
      if (switchFailure !== undefined) throw switchFailure;
      currentHost = host;
    },
  };
  const ctx = {
    /** @param {string} name */
    get(name) {
      if (name === "execHosts") return { list: () => [{ handle: "wsl-ubuntu" }, { handle: "wsl-debian" }] };
      if (name === "sessions") return { get: (/** @type {string} */ id) => id === "live" ? session : id === "local" ? local : undefined };
      if (name === "agents") return { get: (/** @type {string} */ id) => id === "live" ? agent : undefined };
      if (name === "execHostPolicy") return policy;
      if (name === "toolExecHosts") return { set: async (/** @type {any} */ target, /** @type {any} */ host) => { legacy.push([target.id, host]); } };
      if (name === "workingDirectory") return { get: (/** @type {any} */ target) => target === session ? placeholder : target === local ? join(root, "plain") : undefined };
      return undefined;
    },
    /** @param {string[]} _deps @param {(scope: any) => void} callback */
    inject(_deps, callback) {
      callback({ get: (/** @type {string} */ name) => name === "connection" ? connection : ctx.get(name), effect: () => {} });
    },
  };
  route.apply(/** @type {any} */ (ctx), { allowedHosts: ["wsl-ubuntu", "wsl-debian"], remoteWorkspaceStore: store });
  const bind = routes.get(route.REMOTE_WORKSPACE_BIND_PATH)?.fetch;
  assert.equal(typeof bind, "function");
  return {
    bind, allowed, selected, legacy, store, placeholder, session, agent,
    /** @param {unknown} failure */
    failSwitch(failure) { switchFailure = failure; },
    dispose() { rmSync(root, { recursive: true, force: true }); },
  };
}

test("bind route binds only a Session whose placeholder belongs to the requested host and cwd", async () => {
  const fixture = hostFixture({ host: "wsl-ubuntu", cwd: "/home/u/proj", directory: "proj" });
  try {
    const target = { kind: "exec-host", id: "wsl-ubuntu", cwd: "/home/u/proj/src" };
    const response = await post(fixture.bind, "/bind", { sessionId: "live", host: "wsl-ubuntu", remoteCwd: target.cwd });
    assert.equal(response.status, 200);
    assert.deepEqual(fixture.allowed, [[fixture.session, [target]]]);
    assert.deepEqual(fixture.selected, [[fixture.agent, target]]);

    for (const body of [
      { sessionId: "live", host: "wsl-ubuntu", remoteCwd: "/home/u/other" },
      { sessionId: "live", host: "wsl-ubuntu", remoteCwd: "/home/u/proj-other/src" },
      { sessionId: "live", host: "wsl-ubuntu", remoteCwd: "/home/u/proj/../../etc" },
      { sessionId: "live", host: "wsl-debian", remoteCwd: "/home/u/proj" },
      { sessionId: "local", host: "wsl-ubuntu", remoteCwd: "/home/u/proj" },
      { sessionId: "missing", host: "wsl-ubuntu", remoteCwd: "/home/u/proj" },
    ]) {
      const refused = await post(fixture.bind, "/bind", body);
      assert.equal(refused.status, 409, JSON.stringify(body));
      assert.equal(typeof (/** @type {any} */ (await refused.json())).error, "string");
    }
    assert.equal(fixture.allowed.length, 1, "a refused bind never touches the allowed-host list");
    assert.equal(fixture.selected.length, 1, "a refused bind never switches the current host");
    assert.deepEqual(fixture.legacy, [], "the legacy binding is not used while execHostPolicy exists");
  } finally {
    fixture.dispose();
  }
});

test("bind route restores the previous allowed hosts when switching the current host fails", async () => {
  const fixture = hostFixture({ host: "wsl-ubuntu", cwd: "/home/u/proj", directory: "proj" });
  try {
    fixture.failSwitch(new Error("transport offline"));
    const response = await post(fixture.bind, "/bind", { sessionId: "live", host: "wsl-ubuntu", remoteCwd: "/home/u/proj" });
    assert.equal(response.status, 409);
    assert.deepEqual((await response.json()), { error: "transport offline" });
    assert.deepEqual(fixture.allowed, [[fixture.session, [{ kind: "exec-host", id: "wsl-ubuntu", cwd: "/home/u/proj" }]], [fixture.session, []]], "the failed target is not left allowed");
  } finally {
    fixture.dispose();
  }
});
