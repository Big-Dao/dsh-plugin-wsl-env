/**
 * The mount contract of the three panel routes, on a REAL cordis `Context`.
 *
 * The 2026-12-15 outage ("检测功能" dead in the panel while every gate was
 * green) exposed a structural blind spot: every suite built the handlers by
 * hand (`createStatusHandler({ distros: async () => ["ubuntu"], runCli })`)
 * and dispatched them with `url.pathname === STATUS_PATH`. Nothing exercised
 * the `apply(ctx, config)` mount layer — `ctx.inject(["connection"])`, the
 * `scope.connection` property read through cordis' accessor proxy (which
 * throws for a name the fiber did not inject), `connection.fetch.register`,
 * and the `scope.effect` disposer. `src/status.ts` itself records that this
 * exact read "silently broke route registration once already".
 *
 * This file closes that gap with the real pieces and stubs only at process
 * boundaries:
 *
 *   - a real `Context` and the real `lib/status.js`, `lib/policy-route.js`
 *     and `lib/plugin-update.js` `apply()` functions;
 *   - `connection` is a real cordis `Service` subclass (`super(ctx,
 *     "connection")`), so `scope.connection` goes through the real accessor
 *     path instead of a monkeypatched plain object;
 *   - the distro list, the toolchain-cache detect and the doctor subprocess
 *     all spawn for real: `wslPath` names an executable `wsl.exe` wrapper
 *     around the shared fixture fake, and the doctor child resolves its
 *     DEFAULT `wsl.exe` (`scripts/doctor/transport.mjs` `getWslExe()` — a
 *     module constant, not a flag or env override) through `PATH`, where the
 *     same wrapper is staged as `wsl.exe`/`cmd.exe`. No `--wsl`, no
 *     `--cmd`, no `DSH_WSL_DOCTOR_SEAM`: `runDoctorCli` runs exactly as
 *     production does;
 *   - the browser side is the real `client/shared.js` request helper over a
 *     loopback HTTP server whose dispatch walks the routes the stub
 *     recorded (path, then method), instead of a hand-written pathname test.
 *
 * ## The `connection.fetch.register` contract this stub is faithful to
 *
 * No devDependency provides `connection` (the DSH host does), so the stub
 * follows the host source, checked against the upstream checkout at
 * `deepseek-harness` (commit 71753fdf91, 2026-11-12):
 *
 *   - `packages/client/connection/src/rpc-host.ts:78` — `super(ctx,
 *     'connection')`: the service is registered under the name `connection`.
 *   - `rpc-host.ts:109-115` — `get fetch()` returns `{ register }`, "scoped
 *     to the Context reading this service".
 *   - `packages/client/connection/src/rpc.ts:146-163` — `ConnectionFetchRoute`
 *     `{ path, methods, requestBody: 'buffered' | 'streaming', fetch }`;
 *     `rpc.ts:166-172` — `register(route)` returns an async disposer.
 *   - `rpc-host.ts:189-205` — one route per exact path (`Map` keyed by
 *     `route.path`); a duplicate path THROWS inside the owner's effect;
 *     the disposer deletes the entry.
 *   - `rpc-host.ts:334-349` — `assertFetchRoute`: the path must be a valid
 *     endpoint under `/api`, declare at least one method, and not repeat a
 *     method; otherwise the registration throws.
 *   - `rpc-host.ts:146-163` — dispatch selects by `url.pathname`, then by
 *     `route.methods.has(request.method)`; anything else falls through to
 *     the shared-channel interceptor and ends as `404 'not found'` (there is
 *     no 405 at this layer).
 *
 * Verified in the same checkout (`packages/host/webserver/src/index.ts`,
 * `packages/client/connection/src/index.ts:122-133` and
 * `http-bridge.ts:55`): the `/api` channel is a `kind: 'prefix'` route
 * with no method allow-list (the 405 gate at webserver `:578`/`:821` is the
 * static-resource lane, GET/HEAD only), the bridge passes `req.method`
 * through, and the shared handler matches `methods.has(method)` on plain
 * strings — so the status row's `DELETE` reaches its handler at runtime even
 * though the upstream TYPE `ConnectionFetchMethod` is `'GET' | 'HEAD' |
 * 'POST'` (`rpc.ts:140`). That type is the one thing to watch: if a later
 * host enforces it at registration, the panel's clear action breaks. Not
 * verified here: that the deployed host's version matches that checkout.
 * This file follows the source, not the deployed binary.
 *
 * Skipped on Windows: `getWslExe()` resolves `wsl.exe` by name and Windows
 * finds `System32\wsl.exe` before any `PATH` entry (the reason the fixture
 * has its `.mjs` seam), so a PATH-staged wrapper cannot stand in for it.
 *
 *   node --test test/mount-contract.test.mjs
 */
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { Context, Service } from "@deepseek-ai/cordis";
import { policyRequest, statusRequest, pluginRequest } from "../client/shared.js";
import * as policyRow from "../lib/policy-route.js";
import * as updateRow from "../lib/plugin-update.js";
import * as statusRow from "../lib/status.js";

const STATUS_PATH = statusRow.STATUS_PATH;
const POLICY_PATH = policyRow.POLICY_PATH;
const PLUGIN_UPDATE_PATH = updateRow.PLUGIN_UPDATE_PATH;
import { bin, home, scratch, stateDir, disposeDoctorFixture } from "./doctor-fixture.mjs";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const PACKAGE_VERSION = /** @type {{ version?: unknown }} */ (JSON.parse(readFileSync(join(ROOT, "package.json"), "utf8"))).version;
const WINDOWS = process.platform === "win32";
const WIN32_REASON = "the host resolves wsl.exe from System32 before PATH, so a PATH-staged fake cannot stand in for it";

/**
 * One exact route as the host registry stores it.
 * @typedef {object} RecordedRoute
 * @property {string} path
 * @property {readonly string[]} methods
 * @property {"buffered" | "streaming"} requestBody
 * @property {(request: Request) => Promise<Response>} fetch
 */

/** The shared `/api` channel prefix every exact route must live under. */
const API_PATH = "/api";
/** Endpoint segment pattern copied from the host's `assertFetchRoute`. */
const ENDPOINT_SEGMENT = /^[A-Za-z0-9_-]+$/u;

/**
 * The host's route-shape check (`rpc-host.ts:334-349`): a valid endpoint
 * under `/api`, at least one method, no repeated method.
 * @param {RecordedRoute} route - the route to admit.
 * @returns {void}
 * @throws {Error} when the host would refuse the route.
 */
function assertFetchRoute(route) {
  const endpoint = route.path.startsWith(`${API_PATH}/`) ? route.path.slice(API_PATH.length + 1) : undefined;
  const valid = endpoint !== undefined && endpoint.split("/").every((segment) => segment !== "" && segment !== "." && segment !== ".." && ENDPOINT_SEGMENT.test(segment));
  if (!valid) throw new Error(`connection: invalid exact Fetch route ${JSON.stringify(route.path)}`);
  if (route.methods.length === 0) throw new Error(`connection: exact Fetch route ${JSON.stringify(route.path)} declares no methods`);
  if (new Set(route.methods).size !== route.methods.length) throw new Error(`connection: exact Fetch route ${JSON.stringify(route.path)} repeats a method`);
}

/**
 * The Host `connection` service, as the three rows see it: a real cordis
 * `Service` named `connection` whose `fetch` getter returns the exact-route
 * registry (`rpc-host.ts:78, 109-115`). The registry is a `Map` keyed by
 * path, refuses a duplicate path, and hands back an async disposer
 * (`rpc-host.ts:189-205`).
 */
class ConnectionStub extends Service {
  /** @type {Map<string, RecordedRoute>} */
  routes = new Map();
  /** Every registration ever admitted, in order, for shape assertions. */
  registrations = /** @type {RecordedRoute[]} */ ([]);

  /**
   * @param {Context} ctx - the context the service is provided in.
   */
  constructor(ctx) {
    super(ctx, "connection");
  }

  /** The exact Fetch-route registry, as the rows read it. */
  get fetch() {
    return {
      /**
       * @param {RecordedRoute} route
       * @returns {() => Promise<void>}
       */
      register: (route) => {
        assertFetchRoute(route);
        if (this.routes.has(route.path)) {
          throw new Error(`connection: exact Fetch route ${JSON.stringify(route.path)} is already registered`);
        }
        this.routes.set(route.path, route);
        this.registrations.push(route);
        return async () => { this.routes.delete(route.path); };
      },
    };
  }
}

/**
 * The least `pluginManager` the update route consults: a registry that lists
 * nothing newer than the installed version, so the check answers `current`.
 */
class PluginManagerStub extends Service {
  /**
   * @param {Context} ctx - the context the service is provided in.
   */
  constructor(ctx) {
    super(ctx, "pluginManager");
  }

  /**
   * @param {string} _name - the package the route asks about.
   * @returns {Promise<object>} one `listed` registry answer.
   */
  // eslint-disable-next-line @typescript-eslint/no-unused-vars
  async listVersions(_name) {
    const installed = typeof PACKAGE_VERSION === "string" ? PACKAGE_VERSION : "0.0.0";
    return {
      status: "listed",
      installed,
      registry: "https://registry.npmjs.org/",
      attempts: [],
      // The host lists only versions NEWER than `installed`; an empty list is "current".
      versions: [],
      omitted: 0,
    };
  }
}

/**
 * Convert a Node IncomingMessage into a Web Fetch `Request`, as the host's
 * node:http bridge does for exact routes.
 * @param {import("node:http").IncomingMessage} req
 * @param {string} baseUrl
 * @returns {Promise<Request>}
 */
async function toWebRequest(req, baseUrl) {
  /** @type {Buffer[]} */
  const chunks = [];
  for await (const chunk of req) chunks.push(Buffer.from(chunk));
  const method = req.method ?? "GET";
  const body = method === "GET" || method === "HEAD" ? undefined : Buffer.concat(chunks);
  const headers = new Headers();
  for (const [k, v] of Object.entries(req.headers)) {
    if (typeof v === "string") headers.set(k, v);
  }
  return new Request(`${baseUrl}${req.url ?? "/"}`, {
    method,
    headers,
    ...(body === undefined ? {} : { body }),
  });
}

/**
 * Yield to the event loop until the predicate holds or the deadline passes.
 * `apply()` returns void, so the registration it schedules inside
 * `ctx.inject` can only be observed by waiting for it.
 * @param {() => boolean} ready
 * @param {number} [timeoutMs]
 * @returns {Promise<void>}
 * @throws {Error} when the deadline passes first.
 */
async function waitFor(ready, timeoutMs = 5_000) {
  const deadline = Date.now() + timeoutMs;
  while (!ready()) {
    if (Date.now() > deadline) throw new Error("timed out waiting for the mount to register its routes");
    await new Promise((resolve) => { setImmediate(resolve); });
  }
}

/**
 * A loopback server that dispatches like the host's shared `/api` handler:
 * the recorded route for the exact pathname, if it owns the method; else
 * `404 'not found'` (`rpc-host.ts:146-163`).
 * @param {ConnectionStub} connection - the registry to dispatch over.
 * @returns {Promise<{ server: import("node:http").Server, baseUrl: string }>}
 */
async function listenOver(connection) {
  let baseUrl = "";
  const server = createServer(async (req, res) => {
    try {
      const webReq = await toWebRequest(req, baseUrl);
      const route = connection.routes.get(new URL(webReq.url).pathname);
      const webRes = route !== undefined && route.methods.includes(webReq.method)
        ? await route.fetch(webReq)
        : new Response("not found", { status: 404 });
      res.statusCode = webRes.status;
      webRes.headers.forEach((value, key) => res.setHeader(key, value));
      res.end(Buffer.from(await webRes.arrayBuffer()));
    } catch (error) {
      console.error("test proxy failed:", error);
      res.statusCode = 500;
      res.end("test proxy failed");
    }
  });
  await new Promise((resolve) => { server.listen(0, "127.0.0.1", () => { resolve(undefined); }); });
  const addr = server.address();
  assert.ok(addr !== null && typeof addr === "object", "the loopback server reports its port");
  baseUrl = `http://127.0.0.1:${addr.port}`;
  return { server, baseUrl };
}

/**
 * Mount the three rows on a fresh real `Context` with the `connection`
 * service provided, exactly as the loader hands them to the host.
 * @param {string} wslPath - the executable that stands in for `wsl.exe`.
 * @returns {Promise<{ ctx: Context, connection: ConnectionStub, connectionFiber: import("@deepseek-ai/cordis").Fiber, registry: Map<string, RecordedRoute> }>}
 */
async function mount(wslPath) {
  const ctx = new Context();
  const connectionFiber = ctx.plugin(ConnectionStub);
  await connectionFiber.await();
  await ctx.plugin(PluginManagerStub).await();
  const connection = ctx.get("connection");
  assert.ok(connection instanceof ConnectionStub, "the connection service is provided under its name");
  statusRow.apply(ctx, statusRow.Config({ wslPath }));
  policyRow.apply(ctx, policyRow.Config({ wslPath }));
  updateRow.apply(ctx, updateRow.Config({}));
  await waitFor(() => connection.routes.size >= 3);
  return { ctx, connection, connectionFiber, registry: connection.routes };
}

/**
 * Point every process boundary at the fakes: the rows' `wslPath`, the
 * doctor child's default `wsl.exe`/`cmd.exe` (resolved through `PATH`), and
 * the `$DSH_HOME` the three rows and the doctor persist under.
 * @returns {{ restore: () => void, wslPath: string }} the undo and the path to hand the rows.
 */
function stageProcessBoundaries() {
  const hostBin = join(scratch, "host-bin");
  mkdirSync(hostBin, { recursive: true });
  /** @param {string} fake - the fixture script the wrapper runs. */
  const wrapper = (fake) => `#!/bin/sh\nexec "${process.execPath}" "${fake}" "$@"\n`;
  const wslPath = join(hostBin, "wsl.exe");
  writeFileSync(wslPath, wrapper(join(bin, "fake-wsl.mjs")));
  writeFileSync(join(hostBin, "cmd.exe"), wrapper(join(bin, "fake-cmd.mjs")));
  chmodSync(wslPath, 0o755);
  chmodSync(join(hostBin, "cmd.exe"), 0o755);

  const names = ["PATH", "DSH_HOME", "FAKE_STATE_DIR", "DSH_WSL_DOCTOR_SETTLE_MS", "DSH_WSL_DOCTOR_SEAM"];
  const saved = new Map(names.map((name) => [name, process.env[name]]));
  process.env.PATH = `${hostBin}:${bin}:${process.env.PATH ?? ""}`;
  process.env.DSH_HOME = home;
  process.env.FAKE_STATE_DIR = stateDir;
  process.env.DSH_WSL_DOCTOR_SETTLE_MS = "0";
  // The seam is what lets a `.mjs` named on the command line run as Node; the
  // doctor child here gets no such name, so the seam must stay disarmed.
  delete process.env.DSH_WSL_DOCTOR_SEAM;
  return {
    wslPath,
    restore: () => {
      for (const name of names) {
        const value = saved.get(name);
        if (value === undefined) delete process.env[name];
        else process.env[name] = value;
      }
    },
  };
}

/**
 * Lines of a fixture marker file, or an empty list when it was never written.
 * @param {string} name - the marker under the fixture state directory.
 * @returns {string[]}
 */
const markerLines = (name) => (existsSync(join(stateDir, name)) ? readFileSync(join(stateDir, name), "utf8").split("\n").filter((line) => line.length > 0) : []);

test("the three panel rows mount on a real Context and answer through connection.fetch.register", { skip: WINDOWS && WIN32_REASON }, async () => {
  const staged = stageProcessBoundaries();
  const originalFetch = globalThis.fetch;
  /** @type {import("node:http").Server | undefined} */
  let server;
  try {
    const mounted = await mount(staged.wslPath);
    // 0. What the mount registered: one exact route per path, the methods
    //    the client helpers rely on, buffered bodies — read off the registry
    //    the rows wrote through the real accessor.
    const byPath = new Map(mounted.connection.registrations.map((route) => [route.path, route]));
    assert.deepEqual([...mounted.registry.keys()].sort(), [POLICY_PATH, PLUGIN_UPDATE_PATH, STATUS_PATH].sort());
    assert.deepEqual(byPath.get(STATUS_PATH)?.methods, ["GET", "POST", "DELETE"]);
    assert.deepEqual(byPath.get(POLICY_PATH)?.methods, ["GET", "POST"]);
    assert.deepEqual(byPath.get(PLUGIN_UPDATE_PATH)?.methods, ["GET", "POST"]);
    for (const route of mounted.connection.registrations) assert.equal(route.requestBody, "buffered");

    const listening = await listenOver(mounted.connection);
    server = listening.server;
    globalThis.fetch = (input, init) => {
      const raw = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      const target = raw.startsWith("/") ? `${listening.baseUrl}${raw}` : raw;
      return originalFetch(target, init);
    };

    // 1. Status list: the distro list is a real `wsl.exe -l -q` through the wrapper.
    const list = await statusRequest("");
    assert.deepEqual(list.distros, ["ubuntu"]);
    assert.deepEqual(list.cached, []);

    // 2. Status check: `runDoctorCli` spawned `scripts/doctor.mjs` with the
    //    DEFAULT wsl.exe (no --wsl flag), which resolved to the wrapper on PATH.
    //    A verdict that is not `error` means the child produced a report.
    const probesBefore = markerLines("sh-c-spawns").length;
    const verdict = /** @type {import("../lib/status.js").DistroStatusView} */ (await statusRequest("?distro=ubuntu"));
    assert.equal(verdict.distro, "ubuntu");
    assert.ok(verdict.verdict === "ready" || verdict.verdict === "blocked", `the doctor child answered a verdict, got ${JSON.stringify(verdict.verdict)}`);
    assert.equal(verdict.cached, false);
    assert.ok(Array.isArray(verdict.checks) && verdict.checks.some((row) => row.id === "host.platform"), "the report carries the doctor's host checks");
    assert.equal(typeof verdict.checkedAt, "number");
    assert.ok(markerLines("sh-c-spawns").length > probesBefore, "the doctor child reached the distro through wsl.exe");
    assert.ok(existsSync(join(home, "cache", "dsh-plugin-wsl-env", "status.json")), "the verdict was persisted under $DSH_HOME");

    // 3. Status clear: DELETE withdraws the stored verdict and answers ok.
    const cleared = /** @type {{ cleared?: number }} */ (await statusRequest("?distro=ubuntu", "DELETE"));
    assert.equal(cleared.cleared, 1);
    assert.deepEqual((await statusRequest("")).cached, []);

    // 4. Policy detect: the real `detectDistroToolchainCaches` spawn chain.
    const detected = /** @type {import("../lib/policy-config.js").DetectedToolchainCaches & { distro: string }} */ (await policyRequest("?distro=ubuntu&detect=1"));
    assert.equal(detected.distro, "ubuntu");
    assert.deepEqual(detected.detectedPresets, []);
    assert.deepEqual(detected.detectedPaths, []);
    assert.ok(markerLines("sh-c-spawns").some((line) => line.includes("-d ubuntu") && line.includes(".npm")), "the cache probe ran inside the distro");
    const policy = /** @type {import("../lib/policy-route.js").PolicyViewReply} */ (await policyRequest(""));
    assert.equal(policy.posture, "standard");
    assert.equal(policy.patchPath, join(home, "profiles", "default", "cordis.patch.yml"));

    // 5. Plugin update: the installed version read through the mounted route.
    const version = /** @type {import("../lib/plugin-update.js").PluginVersionView} */ (await pluginRequest(""));
    assert.equal(version.installed, PACKAGE_VERSION);
    assert.equal(version.running, PACKAGE_VERSION);
    assert.equal(version.status, "current");
    assert.equal(version.updateSupported, false);

    // 6. Unregistered method and path: the shared channel answers 404, never
    //    a route's own 405 — the host falls through before the route is chosen.
    const put = await fetch(STATUS_PATH, { method: "PUT" });
    assert.equal(put.status, 404);
    const unknown = await fetch("/api/wsl-env/not-a-route");
    assert.equal(unknown.status, 404);
    const nested = await fetch(`${STATUS_PATH}/extra`);
    assert.equal(nested.status, 404);

    // 7. Dispose: when the connection provider unloads, the dependents'
    //    `scope.effect` disposers run and every route is withdrawn.
    await mounted.connectionFiber.dispose();
    await waitFor(() => mounted.connection.routes.size === 0);
    const gone = await fetch(STATUS_PATH);
    assert.equal(gone.status, 404);
  } finally {
    globalThis.fetch = originalFetch;
    const opened = server;
    if (opened !== undefined) await new Promise((resolve) => { opened.close(() => { resolve(undefined); }); });
    staged.restore();
    disposeDoctorFixture();
  }
});

test("without a connection service the rows stay inert: no throw, nothing registered", { skip: WINDOWS && WIN32_REASON }, async () => {
  // A headless composition (ACP, no Host browser): `inject` exists, so each
  // row reaches `ctx.inject(["connection"], …)` and the callback never runs.
  // The property read that once broke registration must not throw here.
  const ctx = new Context();
  assert.doesNotThrow(() => {
    statusRow.apply(ctx, statusRow.Config({ wslPath: "wsl.exe" }));
    policyRow.apply(ctx, policyRow.Config({ wslPath: "wsl.exe" }));
    updateRow.apply(ctx, updateRow.Config({}));
  });
  await new Promise((resolve) => { setImmediate(resolve); });
  assert.equal(ctx.get("connection"), undefined);
  assert.equal(ctx.get("pluginManager"), undefined);
});
