// status.test.mjs — the sidebar panel's diagnostic route.
//
// The route is the panel's only Host data channel: a list answer, a
// per-distro quick/full read-only doctor answers, the separate repair action
// (a full `--fix-owned` doctor run), and the clear action (a local `DELETE`).
// These checks pin the wire shape the client consumes, the cache/refresh
// policy (a check boots a stopped distro, so it must run only when asked),
// the failure posture, and the registration that makes the route reachable at
// all.

import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Context } from "@deepseek-ai/cordis";

import { apply, createStatusHandler, remoteWorkspaceHealth, STATUS_PATH } from "../lib/status.js";
import { registerWslHost } from "../lib/environment-watch.js";
import { reportWorkspaceChangesDiagnostic, resetWorkspaceChangesDiagnostics } from "../lib/environment-wsl-core.js";

/** A scratch directory so no test touches the real status store. */
const scratch = mkdtempSync(join(tmpdir(), "dsh-status-"));
let storeCounter = 0;

let passed = 0;
/**
 * Run one named check.
 * @param {string} name - the check's name.
 * @param {() => void | Promise<void>} fn - the assertions.
 */
const check = async (name, fn) => {
  try {
    await fn();
    passed += 1;
    console.log(`ok - ${name}`);
  } catch (error) {
    console.log(`not ok - ${name}\n      ${/** @type {Error} */ (error).message}`);
    process.exitCode = 1;
  }
};

/** The installed distros the fake seam reports. */
const DISTROS = ["Ubuntu", "Debian"];

/** A ready report as the doctor CLI prints it, with one advisory warning. */
const READY = {
  verdict: "ready",
  scope: { sections: ["host", "session", "sandbox"], quick: true },
  checks: [
    { id: "host.wsl-version", status: "ok", detail: "2.6.1" },
    { id: "session.user-manager", status: "warn", detail: "unreachable", remedy: "log in once" },
  ],
  summary: { warn: 1, skipped: 0 },
};

/** A blocked report with one failing check and its remedy. */
const BLOCKED = {
  verdict: "blocked",
  blockers: ["sandbox.bwrap"],
  checks: [
    { id: "host.wsl-version", status: "ok" },
    { id: "sandbox.bwrap", status: "fail", detail: "bwrap missing", remedy: "sudo apt install bubblewrap" },
    { id: "session.ligner", status: "warn", detail: "unset" },
  ],
  summary: { warn: 2, skipped: 1 },
};

/** A repair report: the fix rows plus the re-verified checks. */
const REPAIRED = {
  verdict: "ready",
  blockers: [],
  checks: [
    { id: "host.wsl-version", status: "ok" },
    { id: "runtime.scopes", status: "ok", detail: "none (the fix above swept them)" },
    { id: "agent.cache", status: "ok", detail: "1 cached binary(ies)" },
    { id: "fix.scopes", status: "ok", title: "Swept stale scopes", detail: "1 stale before → 0 after" },
    { id: "fix.cache", status: "ok", title: "Purged the agent cache", detail: "1 cached, 1 invalid before → 0 cached, 0 invalid after" },
  ],
  summary: { warn: 0, skipped: 0 },
};

/** A quick report whose only finding is a stale session scope. */
const SCOPE_WARN = {
  verdict: "ready",
  checks: [
    { id: "host.wsl-version", status: "ok" },
    { id: "runtime.scopes", status: "warn", detail: "1 stale of 2", remedy: "--fix stops them" },
  ],
  summary: { warn: 1, skipped: 0 },
};

/** A full report whose failed handshake is explained by a broken cache. */
const CACHE_BROKEN = {
  verdict: "blocked",
  blockers: ["agent.handshake"],
  checks: [
    { id: "agent.cache", status: "warn", detail: "1 cached, 1 not executable", remedy: "rm -rf ~/.local/lib/dsh-wsl/agent" },
    { id: "agent.handshake", status: "fail", detail: "the resident exited before its HELLO", remedy: "restart the app" },
  ],
  summary: { warn: 1, fail: 1, skipped: 0 },
};

/**
 * Build one handler over a fresh fake clock and runner.
 * @param {Record<string, unknown>} [overrides] - handler options to override.
 * @returns {{handler: import("../lib/status.js").StatusHandler, calls: string[][], advance: (ms: number) => void}}
 */
const handlerFor = (overrides = {}) => {
  /** @type {string[][]} */
  const calls = [];
  let now = 1000;
  const handler = createStatusHandler({
    cacheMs: 15_000,
    timeoutMs: 60_000,
    distros: async () => DISTROS,
    runCli: async (argv) => {
      calls.push(argv);
      return JSON.stringify(READY);
    },
    now: () => now,
    statePath: join(scratch, `status-${storeCounter += 1}.json`),
    ...overrides,
  });
  return {
    handler,
    calls,
    advance: (ms) => { now += ms; },
  };
};

/**
 * Send one request and decode the JSON body.
 * @param {import("../lib/status.js").StatusHandler} handler - the route handler.
 * @param {string} [query] - the query string, including `?`.
 * @param {string} [method] - the HTTP method.
 * @returns {Promise<{status: number, body: any}>} the status and decoded body.
 */
const send = async (handler, query = "", method = "GET") => {
  const response = await handler(new Request(
    `http://host${STATUS_PATH}${query}`,
    method === "GET" ? { method } : { method, headers: { "content-type": "application/json" } },
  ));
  return { status: response.status, body: await response.json() };
};

/**
 * Fetch one path and decode the JSON body.
 * @param {import("../lib/status.js").StatusHandler} handler - the route handler.
 * @param {string} [query] - the query string, including `?`.
 * @returns {Promise<{status: number, body: any}>} the status and decoded body.
 */
const get = (handler, query = "") => send(handler, query);

await check("a tiny timeoutMs cannot drive a negative probe deadline", async () => {
  const { handler, calls } = handlerFor({ timeoutMs: 1 });
  const { status } = await get(handler, "?distro=Ubuntu");
  assert.equal(status, 200);
  const argv = calls[0] ?? [];
  const at = argv.indexOf("--probe-timeout");
  assert.ok(at >= 0, "the scoped run carries a probe deadline");
  assert.ok(Number(argv[at + 1]) > 0, `the probe deadline stays positive (got ${argv[at + 1]})`);
});

await check("a list request answers the installed distros without running anything", async () => {
  const { handler, calls } = handlerFor();
  const { status, body } = await get(handler);
  assert.equal(status, 200);
  assert.deepEqual(body, { distros: DISTROS, running: [], cached: [] });
  assert.equal(calls.length, 0);
});

await check("a quick check runs the scoped doctor and answers the digested verdict", async () => {
  const { handler, calls } = handlerFor();
  const { status, body } = await get(handler, "?distro=Ubuntu");
  assert.equal(status, 200);
  assert.equal(body.distro, "Ubuntu");
  assert.equal(body.verdict, "ready");
  assert.equal(body.cached, false);
  assert.equal(body.source, "user");
  assert.deepEqual(body.failures, []);
  assert.deepEqual(body.warnings, [
    { id: "session.user-manager", detail: "unreachable", remedy: "log in once" },
  ]);
  // The in-process `session.preset-seam` and `session.mode-seam` rows are the
  // extra `info` checks (unknown here).
  assert.deepEqual(body.counts, { ok: 1, warn: 1, fail: 0, info: 2, skipped: 0, unknown: 0 });
  assert.deepEqual(body.sections, [
    { section: "host", ok: 1, warn: 0, fail: 0, unknown: 0 },
    { section: "session", ok: 0, warn: 1, fail: 0, unknown: 0 },
  ]);
  const detail = /** @type {import("../lib/status.js").StatusCheck[]} */ (body.checks);
  assert.deepEqual(detail.map((entry) => [entry.id, entry.status, entry.section]), [
    ["host.wsl-version", "ok", "host"],
    ["session.user-manager", "warn", "session"],
    ["session.preset-seam", "info", "session"],
    ["session.mode-seam", "info", "session"],
  ], "the expandable detail carries every executed check, not just the findings");
  assert.ok(body.notRun > 0, "the catalog rows this quick run never executed are counted, not listed as fake results");
  assert.deepEqual(calls[0], ["--json", "--quick", "--probe-timeout", "28999", "--distro", "Ubuntu", "--locale", "en"]);
});

await check("the effective-provider snapshot adds the takeover row", async () => {
  const { handler } = handlerFor({
    providers: () => [
      { service: "subprocess", state: "other", provider: "LocalSubprocessRuntime" },
      { service: "fs", state: "plugin" },
      { service: "directoryPicker", state: "plugin" },
      { service: "sandbox", state: "plugin" },
    ],
  });
  const { body } = await get(handler, "?distro=Ubuntu");
  const row = /** @type {import("../lib/status.js").StatusCheck[]} */ (body.checks).find((entry) => entry.id === "providers.takeover");
  assert.ok(row, "the panel carries the takeover row");
  assert.equal(row.status, "warn");
  assert.match(String(row.detail), /subprocess=LocalSubprocessRuntime/);
  assert.match(String(row.remedy), /restart DSH/);
});

await check("the structure counts every status the run answered and skips the catalog rows", async () => {
  const { handler } = handlerFor({ runCli: async () => JSON.stringify(BLOCKED) });
  const { body } = await get(handler, "?distro=Debian");
  // The extra `info` rows are the in-process `session.preset-seam` and
  // `session.mode-seam` checks: the test process mounts neither row, so both
  // seam states are `unknown`.
  assert.deepEqual(body.counts, { ok: 1, warn: 1, fail: 1, info: 2, skipped: 0, unknown: 0 });
});

await check("a blocked report carries the failures and their remedies", async () => {
  const { handler } = handlerFor({ runCli: async () => JSON.stringify(BLOCKED) });
  const { body } = await get(handler, "?distro=Debian");
  assert.equal(body.verdict, "blocked");
  assert.deepEqual(body.blockers, ["sandbox.bwrap"]);
  assert.deepEqual(body.failures, [
    { id: "sandbox.bwrap", detail: "bwrap missing", remedy: "sudo apt install bubblewrap" },
  ]);
  assert.deepEqual(body.warnings, [{ id: "session.ligner", detail: "unset" }]);
});

await check("a stale scope is advertised as repairable", async () => {
  const { handler } = handlerFor({ runCli: async () => JSON.stringify(SCOPE_WARN) });
  const { body } = await get(handler, "?distro=Ubuntu");
  assert.deepEqual(body.repairable, ["runtime.scopes"]);
});

await check("a handshake failure explained by a broken cache is repairable with it", async () => {
  const { handler } = handlerFor({ runCli: async () => JSON.stringify(CACHE_BROKEN) });
  const { body } = await get(handler, "?distro=Ubuntu");
  assert.deepEqual(body.repairable, ["agent.cache", "agent.handshake"]);
});

await check("a native-pinned cache failure is repairable too", async () => {
  const broken = {
    verdict: "blocked",
    blockers: ["agent.cache"],
    checks: [
      { id: "agent.cache", status: "fail", detail: "1 cached, 1 not executable", remedy: "rm -rf ~/.local/lib/dsh-wsl/agent" },
    ],
    summary: { fail: 1, skipped: 0 },
  };
  const { handler } = handlerFor({ runCli: async () => JSON.stringify(broken) });
  const { body } = await get(handler, "?distro=Ubuntu");
  assert.deepEqual(body.repairable, ["agent.cache"], "agentBackend: native makes the cache a blocker, and the purge still applies");
});

await check("manual warnings advertise no repair", async () => {
  const { handler } = handlerFor();
  const { body } = await get(handler, "?distro=Ubuntu");
  assert.deepEqual(body.repairable, [], "a Linger warning has no plugin-owned repair");
});

await check("a blocked bwrap finding advertises no repair", async () => {
  const { handler } = handlerFor({ runCli: async () => JSON.stringify(BLOCKED) });
  const { body } = await get(handler, "?distro=Debian");
  assert.deepEqual(body.repairable, [], "installing a package is not the panel's repair");
});

await check("a full GET runs the full doctor read-only and advertises repairable state", async () => {
  /** @type {string[][]} */
  const calls = [];
  const statePath = join(scratch, `status-full-${storeCounter += 1}.json`);
  const { handler } = handlerFor({
    statePath,
    runCli: async (/** @type {string[]} */ argv) => {
      calls.push(argv);
      return JSON.stringify(SCOPE_WARN);
    },
  });
  const { status, body } = await send(handler, "?distro=Ubuntu&full=1");
  assert.equal(status, 200);
  assert.equal(body.full, true);
  assert.equal(body.repaired, false);
  assert.deepEqual(body.repairable, ["runtime.scopes"]);
  assert.deepEqual(body.repairs, []);
  assert.deepEqual(calls[0], ["--json", "--probe-timeout", "28999", "--distro", "Ubuntu", "--locale", "en"]);
  const reloaded = handlerFor({ statePath });
  const { body: list } = await get(reloaded.handler);
  assert.equal(list.cached[0].full, true, "the stored result retains its full-diagnosis scope");
  assert.equal(reloaded.calls.length, 0, "restoring it does not rerun the doctor");
});

await check("a repair POST runs --fix-owned and answers its fix rows", async () => {
  /** @type {string[][]} */
  const calls = [];
  const { handler } = handlerFor({ runCli: async (/** @type {string[]} */ argv) => { calls.push(argv); return JSON.stringify(REPAIRED); } });
  const { status, body } = await send(handler, "?distro=Ubuntu", "POST");
  assert.equal(status, 200);
  assert.equal(body.repaired, true);
  assert.equal(body.full, true);
  assert.equal(body.verdict, "ready");
  assert.deepEqual(body.repairs, [
    { id: "fix.scopes", title: "Swept stale scopes", status: "ok", detail: "1 stale before → 0 after" },
    { id: "fix.cache", title: "Purged the agent cache", status: "ok", detail: "1 cached, 1 invalid before → 0 cached, 0 invalid after" },
  ]);
  assert.deepEqual(body.warnings, []);
  assert.deepEqual(body.repairable, [], "nothing is left to repair after the fix");
  assert.deepEqual(calls[0], ["--json", "--fix", "--fix-owned", "--probe-timeout", "28999", "--distro", "Ubuntu", "--locale", "en"]);
});

await check("a repair never lists its own fix rows as findings", async () => {
  const report = {
    ...REPAIRED,
    checks: [
      ...REPAIRED.checks,
      { id: "fix.scopes", status: "warn", title: "Swept stale scopes", detail: "1 stale before → 1 after", remedy: "stop it by hand" },
    ],
  };
  const { handler } = handlerFor({ runCli: async () => JSON.stringify(report) });
  const { body } = await send(handler, "?distro=Ubuntu", "POST");
  assert.equal(body.repairs.length, 3);
  assert.deepEqual(body.warnings, []);
  assert.deepEqual(body.failures, []);
});

await check("a repair POST without a distro is refused before anything runs", async () => {
  const { handler, calls } = handlerFor();
  const { status, body } = await send(handler, "", "POST");
  assert.equal(status, 400);
  assert.match(body.error, /Repair requires a distro/);
  assert.equal(calls.length, 0);
});

await check("a repair POST naming an unknown distro is refused before anything runs", async () => {
  const { handler, calls } = handlerFor();
  const { status } = await send(handler, "?distro=Arch", "POST");
  assert.equal(status, 400);
  assert.equal(calls.length, 0);
});

await check("an unsupported method is refused", async () => {
  const { handler, calls } = handlerFor();
  const { status, body } = await send(handler, "", "PUT");
  assert.equal(status, 405);
  assert.match(body.error, /GET, POST and DELETE/);
  assert.equal(calls.length, 0);
});

await check("an unknown distro is refused before anything runs", async () => {
  const { handler, calls } = handlerFor();
  const { status, body } = await get(handler, "?distro=Arch");
  assert.equal(status, 400);
  assert.match(body.error, /Unknown distro/);
  assert.equal(calls.length, 0);
});

await check("a fresh verdict is served from the cache; refresh re-runs it", async () => {
  const { handler, calls } = handlerFor();
  await get(handler, "?distro=Ubuntu");
  const second = await get(handler, "?distro=Ubuntu");
  assert.equal(calls.length, 1);
  assert.equal(second.body.cached, true);
  const refreshed = await get(handler, "?distro=Ubuntu&refresh=1");
  assert.equal(calls.length, 2);
  assert.equal(refreshed.body.cached, false);
});

await check("a stale verdict is replaced after the cache window", async () => {
  const { handler, calls, advance } = handlerFor();
  await get(handler, "?distro=Ubuntu");
  advance(20_000);
  await get(handler, "?distro=Ubuntu");
  assert.equal(calls.length, 2);
});

await check("the last successful result survives a handler reload (page refresh)", async () => {
  const statePath = join(scratch, "persist-reload.json");
  const first = handlerFor({ statePath });
  const before = await get(first.handler, "?distro=Ubuntu");
  assert.equal(before.body.verdict, "ready");
  const second = handlerFor({ statePath });
  const after = await get(second.handler);
  assert.equal(after.body.cached.length, 1);
  assert.equal(after.body.cached[0].distro, "Ubuntu");
  assert.equal(after.body.cached[0].checkedAt, before.body.checkedAt);
  assert.equal(after.body.cached[0].cached, true);
  assert.equal(after.body.cached[0].source, "user");
  assert.equal(second.calls.length, 0, "restoring the store runs no doctor");
  const stored = JSON.parse(readFileSync(statePath, "utf8"));
  assert.equal(stored.version, 1);
  assert.equal(stored.distros.Ubuntu.verdict, "ready");
});

await check("a DELETE clears one distro's stored verdict and persists the removal", async () => {
  const statePath = join(scratch, "clear-one.json");
  const first = handlerFor({ statePath });
  await get(first.handler, "?distro=Ubuntu");
  await get(first.handler, "?distro=Debian");
  const { status, body } = await send(first.handler, "?distro=Ubuntu", "DELETE");
  assert.equal(status, 200);
  assert.deepEqual(body, { cleared: 1, distro: "Ubuntu" });
  const list = await get(first.handler);
  const remaining = /** @type {import("../lib/status.js").DistroStatusView[]} */ (list.body.cached);
  assert.deepEqual(remaining.map((entry) => entry.distro), ["Debian"], "only the named verdict left the store");
  const second = handlerFor({ statePath });
  const reloaded = await get(second.handler);
  const restored = /** @type {import("../lib/status.js").DistroStatusView[]} */ (reloaded.body.cached);
  assert.deepEqual(restored.map((entry) => entry.distro), ["Debian"], "a reload does not restore the cleared verdict");
  const recheck = await get(first.handler, "?distro=Ubuntu");
  assert.equal(recheck.body.cached, false, "the removed verdict is not served");
  assert.equal(first.calls.length, 3, "the cleared distro runs the doctor again");
});

await check("clearing works while the distro list is unavailable and never runs the doctor", async () => {
  const statePath = join(scratch, "clear-offline.json");
  const first = handlerFor({ statePath });
  await get(first.handler, "?distro=Ubuntu");
  const offline = handlerFor({
    statePath,
    distros: async () => { throw new Error("wsl.exe missing"); },
    running: async () => { throw new Error("wsl.exe missing"); },
  });
  const { status, body } = await send(offline.handler, "?distro=Ubuntu", "DELETE");
  assert.equal(status, 200, "clearing is host-local and does not depend on wsl.exe");
  assert.deepEqual(body, { cleared: 1, distro: "Ubuntu" });
  assert.equal(offline.calls.length, 0, "clearing never starts a check");
  assert.equal(existsSync(statePath), false, "the empty store file is removed");
});

await check("a DELETE without a distro clears every stored verdict and is idempotent", async () => {
  const statePath = join(scratch, "clear-all.json");
  const { handler } = handlerFor({ statePath });
  await get(handler, "?distro=Ubuntu");
  await get(handler, "?distro=Debian");
  const { status, body } = await send(handler, "", "DELETE");
  assert.equal(status, 200);
  assert.deepEqual(body, { cleared: 2 });
  const list = await get(handler);
  assert.deepEqual(list.body.cached, []);
  assert.equal(existsSync(statePath), false, "no empty store is left behind");
  const again = await send(handler, "", "DELETE");
  assert.deepEqual(again.body, { cleared: 0 }, "a repeated clear is idempotent");
  const unknown = await send(handler, "?distro=Arch", "DELETE");
  assert.deepEqual(unknown.body, { cleared: 0, distro: "Arch" }, "a stale name is cleared without a 400");
});

await check("a background run is labeled with its source", async () => {
  const { handler, calls } = handlerFor({ running: async () => ["Ubuntu"] });
  const { body } = await get(handler, "?distro=Ubuntu&refresh=1&background=1");
  assert.equal(body.source, "background");
  assert.equal(body.checkedAt, 1000);
  assert.deepEqual(calls[0], ["--json", "--quick", "--probe-timeout", "28999", "--distro", "Ubuntu", "--locale", "en"]);
});

await check("the list names the running distros the panel may refresh", async () => {
  const { handler } = handlerFor({ running: async () => ["Ubuntu", "Arch"] });
  const { body } = await get(handler);
  assert.deepEqual(body.running, ["Ubuntu"], "installed only");
});

await check("a failed background run overwrites the stored result truthfully", async () => {
  const statePath = join(scratch, "persist-background-failure.json");
  let mode = "ok";
  const { handler } = handlerFor({
    statePath,
    running: async () => ["Ubuntu"],
    runCli: async () => {
      if (mode === "fail") throw new Error("doctor hung");
      return JSON.stringify(READY);
    },
  });
  await get(handler, "?distro=Ubuntu&refresh=1");
  mode = "fail";
  const failed = await get(handler, "?distro=Ubuntu&refresh=1&background=1");
  assert.equal(failed.body.verdict, "error");
  assert.equal(failed.body.source, "background");
  const list = await get(handler);
  assert.equal(list.body.cached.length, 1);
  assert.equal(list.body.cached[0].verdict, "error", "the failure replaced the last success");
  assert.equal(list.body.cached[0].error, "doctor hung");
  assert.equal(list.body.cached[0].source, "background");
  const reloaded = handlerFor({ statePath });
  const afterReload = await get(reloaded.handler);
  assert.equal(afterReload.body.cached[0].verdict, "error", "the failure is what the reload shows");
  assert.equal(afterReload.body.cached[0].source, "background");
});

await check("a background refresh never replaces a full diagnosis or a repair", async () => {
  /** @type {string[][]} */
  const calls = [];
  const { handler, advance } = handlerFor({
    runCli: async (/** @type {string[]} */ argv) => {
      calls.push(argv);
      // A full run finds the stale scope (and its repair answers the fix
      // rows); a quick one would answer "ready" with nothing to repair.
      if (argv.includes("--quick")) return JSON.stringify(READY);
      if (argv.includes("--fix")) return JSON.stringify(REPAIRED);
      return JSON.stringify(SCOPE_WARN);
    },
  });
  const full = await get(handler, "?distro=Ubuntu&full=1");
  assert.equal(full.body.full, true);
  assert.deepEqual(full.body.repairable, ["runtime.scopes"]);
  // Past the cache window: a stored QUICK result would be re-checked here.
  advance(60_000);
  const refreshed = await get(handler, "?distro=Ubuntu&refresh=1&background=1");
  assert.equal(refreshed.body.cached, true, "the full result is answered as stored");
  assert.equal(refreshed.body.full, true);
  assert.deepEqual(refreshed.body.repairable, ["runtime.scopes"], "the repair button's condition survives the page-load refresh");
  assert.equal(calls.length, 1, "no doctor ran for the background request");

  const repaired = await send(handler, "?distro=Ubuntu", "POST");
  assert.equal(repaired.body.repaired, true);
  advance(60_000);
  const afterRepair = await get(handler, "?distro=Ubuntu&refresh=1&background=1");
  assert.equal(afterRepair.body.cached, true);
  assert.equal(afterRepair.body.repaired, true, "the repair survives the page-load refresh");
  assert.deepEqual(afterRepair.body.repairs.map((/** @type {any} */ row) => row.id), ["fix.scopes", "fix.cache"], "and so does its before → after evidence");
  assert.equal(calls.length, 2, "still no background doctor");

  // The user's own quick check does replace it: that is an explicit action.
  const quick = await get(handler, "?distro=Ubuntu&refresh=1");
  assert.equal(quick.body.cached, false);
  assert.equal(quick.body.full, false);
  assert.equal(calls.length, 3);
});

await check("a failed full run is not protected from the background refresh", async () => {
  const { handler, advance } = handlerFor({
    runCli: async (/** @type {string[]} */ argv) => {
      // A quick run answers; a full one fails.
      if (!argv.includes("--quick")) throw new Error("doctor hung");
      return JSON.stringify(READY);
    },
  });
  const full = await get(handler, "?distro=Ubuntu&full=1");
  assert.equal(full.body.verdict, "error");
  advance(60_000);
  const refreshed = await get(handler, "?distro=Ubuntu&refresh=1&background=1");
  assert.equal(refreshed.body.cached, false, "an error has nothing to keep: the background refresh runs");
  assert.equal(refreshed.body.verdict, "ready");
});

await check("requests for the same distro and mode share one run; another mode queues behind it", async () => {
  /** @type {string[][]} */
  const calls = [];
  /** @type {() => void} */
  let release = () => {};
  const gate = new Promise((resolve) => { release = /** @type {() => void} */ (resolve); });
  const { handler } = handlerFor({
    runCli: async (/** @type {string[]} */ argv) => {
      calls.push(argv);
      await gate;
      return JSON.stringify(READY);
    },
  });
  const first = get(handler, "?distro=Ubuntu&refresh=1");
  const second = get(handler, "?distro=Ubuntu&refresh=1&background=1");
  const full = get(handler, "?distro=Ubuntu&full=1");
  // Let each request reach its run before anything is released.
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(calls, [["--json", "--quick", "--probe-timeout", "28999", "--distro", "Ubuntu", "--locale", "en"]], "one quick run for both quick requests; the full diagnosis waits for it instead of racing its verdict");
  release();
  const [a, b, c] = await Promise.all([first, second, full]);
  assert.equal(a.body.verdict, "ready");
  assert.equal(b.body.verdict, "ready");
  assert.equal(c.body.full, true);
  assert.equal(calls.length, 2, "the queued full diagnosis ran after the quick one settled");
  assert.ok(calls[1]?.includes("--quick") !== true, "the second run is the full scope");
});

await check("state-changing status requests require the JSON content-type", async () => {
  const { handler, calls } = handlerFor();
  for (const method of ["POST", "DELETE"]) {
    const response = await handler(new Request(`http://host${STATUS_PATH}?distro=Ubuntu`, { method }));
    assert.equal(response.status, 415, `${method} without application/json is refused`);
  }
  assert.equal(calls.length, 0, "a refused simple-request POST never runs the doctor");
  const allowed = await handler(new Request(`http://host${STATUS_PATH}?distro=Ubuntu`, {
    method: "DELETE",
    headers: { "content-type": "application/json; charset=utf-8" },
  }));
  assert.equal(allowed.status, 200, "the panel's JSON-content-type request still works");
});

await check("an in-flight check cannot resurrect a verdict the user cleared", async () => {
  const statePath = join(scratch, "clear-inflight.json");
  /** @type {() => void} */
  let release = () => {};
  const gate = new Promise((resolve) => { release = /** @type {() => void} */ (resolve); });
  let starts = 0;
  const { handler } = handlerFor({
    statePath,
    runCli: async () => {
      starts += 1;
      await gate;
      return JSON.stringify(READY);
    },
  });
  const running = get(handler, "?distro=Ubuntu&refresh=1");
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(starts, 1, "the doctor is in flight");
  const cleared = await send(handler, "?distro=Ubuntu", "DELETE");
  assert.deepEqual(cleared.body, { cleared: 0, distro: "Ubuntu" });
  release();
  await running;
  const list = await get(handler);
  assert.deepEqual(list.body.cached, [], "the late completion must not write the cleared verdict back");
  assert.equal(starts, 1, "listing does not run the doctor");
  const fresh = await get(handler, "?distro=Ubuntu&refresh=1");
  assert.equal(fresh.body.cached, false);
  assert.equal(starts, 2, "a new check after the clear commits normally");
  assert.equal((await get(handler)).body.cached.length, 1);
});

await check("a refresh arriving after a clear waits for and reruns past the stale run", async () => {
  const statePath = join(scratch, "clear-then-refresh.json");
  /** @type {() => void} */
  let release = () => {};
  const gate = new Promise((resolve) => { release = /** @type {() => void} */ (resolve); });
  let starts = 0;
  const { handler } = handlerFor({
    statePath,
    runCli: async () => {
      starts += 1;
      await gate;
      return JSON.stringify(READY);
    },
  });
  const stale = get(handler, "?distro=Ubuntu&refresh=1");
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(starts, 1, "the first refresh is in flight");
  await send(handler, "?distro=Ubuntu", "DELETE");
  const fresh = get(handler, "?distro=Ubuntu&refresh=1");
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(starts, 1, "the post-clear request queues behind the old run instead of joining or overlapping it");
  release();
  await stale;
  const result = await fresh;
  assert.equal(result.body.verdict, "ready");
  assert.equal(starts, 2, "the post-clear request ran its own check");
  assert.equal((await get(handler)).body.cached.length, 1, "the fresh result is persisted for later reads");
});

await check("a shared run that fails answers every caller and leaves no entry behind", async () => {
  let attempts = 0;
  const { handler } = handlerFor({
    runCli: async () => {
      attempts += 1;
      throw new Error("doctor hung");
    },
  });
  const [first, second] = await Promise.all([get(handler, "?distro=Ubuntu&refresh=1"), get(handler, "?distro=Ubuntu&refresh=1")]);
  assert.equal(first.body.verdict, "error");
  assert.equal(second.body.verdict, "error");
  assert.equal(attempts, 1, "both requests rode one run");
  const again = await get(handler, "?distro=Ubuntu&refresh=1");
  assert.equal(again.body.verdict, "error");
  assert.equal(attempts, 2, "the next request runs again: the failed run left no entry in the map");
});

await check("a corrupt store is ignored instead of failing the panel", async () => {
  const statePath = join(scratch, "persist-corrupt.json");
  writeFileSync(statePath, "{not json");
  const { handler, calls } = handlerFor({ statePath });
  const { status, body } = await get(handler);
  assert.equal(status, 200);
  assert.deepEqual(body.cached, []);
  assert.equal(calls.length, 0);
});

await check("a failed run answers verdict error and is not cached", async () => {
  let attempts = 0;
  const { handler } = handlerFor({
    runCli: async () => {
      attempts += 1;
      throw new Error("doctor CLI produced no report");
    },
  });
  const first = await get(handler, "?distro=Ubuntu");
  assert.equal(first.body.verdict, "error");
  assert.match(first.body.error, /produced no report/);
  const second = await get(handler, "?distro=Ubuntu");
  assert.equal(second.body.verdict, "error");
  assert.equal(attempts, 2);
});

await check("a distro-list failure is a 502 with the reason", async () => {
  const { handler } = handlerFor({ distros: async () => { throw new Error("wsl.exe missing"); } });
  const { status, body } = await get(handler);
  assert.equal(status, 502);
  assert.match(body.error, /Cannot read the distro list/);
});

await check("apply registers one authenticated exact route on the connection", async () => {
  /** @type {Array<{path: string, methods: readonly string[], requestBody: string, fetch: (request: Request) => Promise<Response>}>} */
  const routes = [];
  /** @type {string[]} */
  const disposers = [];
  const ctx = {
    /**
     * @param {readonly string[]} deps - the injected service names.
     * @param {(scope: any) => void} callback - the activation callback.
     */
    inject(deps, callback) {
      if (deps[0] === "settings") {
        callback({});
        return;
      }
      assert.deepEqual(deps, ["connection"]);
      callback({
        connection: {
          fetch: {
            /** @param {{path: string, methods: readonly string[], requestBody: string, fetch: (request: Request) => Promise<Response>}} route */
            register(route) {
              routes.push(route);
              return () => { disposers.push("route"); };
            },
          },
        },
        /**
         * @param {() => () => void} fn - the effect factory.
         * @returns {() => void} its disposer.
         */
        effect(fn) {
          const dispose = fn();
          assert.equal(typeof dispose, "function");
          return dispose;
        },
      });
    },
  };
  apply(ctx, { cacheMs: 15_000, timeoutMs: 60_000, wslPath: "wsl.exe" });
  assert.equal(routes.length, 1);
  const route = routes[0];
  assert.ok(route);
  assert.equal(route.path, STATUS_PATH);
  assert.deepEqual(route.methods, ["GET", "POST", "DELETE"]);
  assert.equal(route.requestBody, "buffered");
  assert.equal(typeof route.fetch, "function");
});

await check("apply registers through a real cordis context", async () => {
  // Regression: reading an undeclared property off a cordis Context throws
  // ("cannot get property ... without inject"), which swallowed the callback
  // before it could register. The route must appear against a real Context and
  // a sibling-provided service, not only against a plain fake.
  /** @type {string[]} */
  const paths = [];
  const root = new Context();
  root.plugin({
    name: "fake-connection",
    /** @param {any} ctx - the provider fiber's context. */
    apply(ctx) {
      ctx.provide("connection", {
        fetch: {
          /** @param {{path: string}} route - the registered route. */
          register(route) {
            paths.push(route.path);
            return async () => {};
          },
        },
      });
    },
  });
  root.plugin({ name: "wsl-status", /** @param {any} ctx - the row's context. */ apply: (ctx) => apply(ctx, {}) });
  await new Promise((resolve) => setTimeout(resolve, 100));
  assert.deepEqual(paths, [STATUS_PATH]);
});

await check("apply is inert without a cordis inject", () => {
  apply({}, {});
});

await check("list partitions internal helper distros out of distros while reporting internalDistros", async () => {
  const { handler } = handlerFor({ distros: async () => ["docker-desktop", "Ubuntu", "docker-desktop-data"] });
  const { status, body } = await get(handler);
  assert.equal(status, 200);
  assert.deepEqual(body, {
    distros: ["Ubuntu"],
    internalDistros: ["docker-desktop", "docker-desktop-data"],
    running: [],
    cached: [],
  });
});

await check("view advertises installable and systemRepairable while keeping repairable plugin-owned", async () => {
  const report = {
    verdict: "blocked",
    blockers: ["sandbox.bwrap"],
    checks: [
      { id: "sandbox.bwrap", status: "fail", detail: "missing", remedy: "sudo apt-get install -y bubblewrap" },
      { id: "session.systemd", status: "ok", detail: "running" },
      { id: "session.linger", status: "warn", detail: "unset", remedy: "loginctl enable-linger" },
      { id: "git.win-safe", status: "warn", detail: "not trusted", remedy: "git config --global --add safe.directory \"//wsl.localhost/*\"" },
    ],
    summary: { ok: 1, warn: 2, fail: 1, skipped: 0 },
  };
  const { handler } = handlerFor({ runCli: async () => JSON.stringify(report) });
  const { status, body } = await get(handler, "?distro=Ubuntu");
  assert.equal(status, 200);
  assert.deepEqual(body.repairable, []);
  assert.equal(body.installable, true);
  assert.deepEqual(body.systemRepairable, ["session.linger", "git.win-safe"]);
});

await check("POST routes ?action=install and ?action=system to doctor fix modes and rejects unknown actions", async () => {
  /** @type {Array<{ argv: string[], timeoutMs?: number }>} */
  const calls = [];
  const statePath = join(scratch, `status-actions-${storeCounter += 1}.json`);
  const { handler } = handlerFor({
    statePath,
    runCli: async (/** @type {string[]} */ argv, /** @type {AbortSignal | undefined} */ _signal, /** @type {number | undefined} */ timeoutMs) => {
      calls.push({ argv, timeoutMs });
      return JSON.stringify(READY);
    },
  });
  const bad = await send(handler, "?distro=Ubuntu&action=bogus", "POST");
  assert.equal(bad.status, 400);
  assert.match(String(bad.body.error), /Unknown repair action/);

  const installed = await send(handler, "?distro=Ubuntu&action=install", "POST");
  assert.equal(installed.status, 200);
  assert.deepEqual(calls[0]?.argv.slice(0, 3), ["--json", "--install-only", "--yes"]);
  assert.equal(calls[0]?.argv.includes("--fix"), false, "install never passes the broad --fix flag");
  assert.equal(calls[0]?.argv.includes("--fix-owned"), false);
  assert.equal(calls[0]?.argv.includes("--install"), false);
  assert.ok((calls[0]?.timeoutMs ?? 0) > 600_000, "install outlives the doctor's 600 s transport deadline");
  assert.ok((calls[0]?.timeoutMs ?? 0) >= 660_000, "install leaves a 60 s buffer above the transport deadline");

  const system = await send(handler, "?distro=Ubuntu&action=system", "POST");
  assert.equal(system.status, 200);
  assert.deepEqual(calls[1]?.argv.slice(0, 3), ["--json", "--fix", "--yes"]);
  assert.equal(calls[1]?.argv.includes("--install"), false);
  assert.equal(calls[1]?.argv.includes("--fix-owned"), false);
});

await check("remote workspace health reports hosts and optional bridge availability", async () => {
  const { reportRuntimeProgress, resetRuntimePreparation } = await import("../lib/environment-wsl-core.js");
  resetRuntimePreparation(); resetWorkspaceChangesDiagnostics(); reportRuntimeProgress({ distro: "ubuntu", phase: "ready", timestamp: 7 });
  reportWorkspaceChangesDiagnostic("s1", "record-appended", 2);
  /** @type {Record<string, unknown>} */
  const services = {
    execHosts: { list: () => [{ handle: "wsl-ubuntu" }, { handle: "ssh-other" }] },
    fs: { listDir: async () => [], resolve: async () => ({}) },
    execHostPolicy: {
      currentHost: () => ({ kind: "local" }),
      setAllowedHosts: () => undefined,
      setCurrentHost: async () => undefined,
    },
  };
  const health = remoteWorkspaceHealth({ get: (name) => services[name] });
  assert.deepEqual(health.hosts, ["wsl-ubuntu"]);
  assert.equal(health.fileBridge, true); assert.equal(health.toolBridge, true);
  assert.deepEqual(health.runtime, [{ distro: "ubuntu", phase: "ready", timestamp: 7 }]);
  assert.equal(health.workspaceChanges.length, 1); assert.equal(health.workspaceChanges[0]?.stage, "record-appended"); assert.equal(health.workspaceChanges[0]?.entries, 2);
  resetRuntimePreparation(); resetWorkspaceChangesDiagnostics();
});

await check("remote workspace health lists a registered custom handle among the WSL hosts", async () => {
  const execHosts = { list: () => [{ handle: "wsl-ubuntu" }, { handle: "my-distro" }, { handle: "ssh-other" }] };
  registerWslHost(execHosts, "my-distro", "ubuntu");
  const health = remoteWorkspaceHealth({ get: (/** @type {string} */ name) => name === "execHosts" ? execHosts : undefined });
  assert.deepEqual(health.hosts, ["my-distro", "wsl-ubuntu"], "the custom handle is reported with the convention one; ssh-other is not");
});

await check("remote workspace health only accepts a complete execHostPolicy bridge", async () => {
  const partial = remoteWorkspaceHealth({
    get: (name) => name === "execHostPolicy" ? { currentHost: () => ({ kind: "local" }) } : undefined,
  });
  assert.equal(partial.toolBridge, false, "a policy without both binding methods is not an available bridge");
  const none = remoteWorkspaceHealth({ get: () => undefined });
  assert.equal(none.toolBridge, false);
});

await check("POST ?action=runtime-retry is CSRF-guarded, validates distro, delegates without doctor probes, and returns fresh runtime snapshots", async () => {
  /** @type {string[]} */
  const retryCalls = [];
  /** @type {import("../lib/status.js").RemoteWorkspaceHealth} */
  let health = {
    hosts: [],
    runtime: [{ distro: "Ubuntu", phase: "error", message: "offline", timestamp: 1 }],
    electronSource: "https://npmmirror.com/mirrors/electron",
    fileBridge: false,
    toolBridge: false,
    workspaceChanges: [],
  };
  let distroReads = 0;
  const { handler, calls } = handlerFor({
    distros: async () => { distroReads += 1; return DISTROS; },
    retryRuntime: async (/** @type {string} */ distro) => {
      retryCalls.push(distro);
      health = { ...health, runtime: [{ distro, phase: "ready", timestamp: 2 }] };
      return { ok: true };
    },
    remoteWorkspaces: () => health,
  });

  const csrf = await handler(new Request(`http://host${STATUS_PATH}?action=runtime-retry&distro=Ubuntu`, { method: "POST" }));
  assert.equal(csrf.status, 415);
  const noDistro = await send(handler, "?action=runtime-retry", "POST");
  assert.equal(noDistro.status, 400);
  assert.equal(retryCalls.length, 0);

  const ok = await send(handler, "?action=runtime-retry&distro=Ubuntu", "POST");
  assert.equal(ok.status, 200);
  assert.equal(ok.body.ok, true);
  assert.deepEqual(retryCalls, ["Ubuntu"]);
  assert.deepEqual(ok.body.remoteWorkspaces.runtime, [{ distro: "Ubuntu", phase: "ready", timestamp: 2 }]);
  assert.equal(ok.body.remoteWorkspaces.electronSource, "https://npmmirror.com/mirrors/electron");
  assert.equal(distroReads, 0, "runtime retry does not list installed distros through wsl.exe");
  assert.equal(calls.length, 0, "runtime retry never spawns the doctor CLI");

  const unknown = await send(handler, "?action=runtime-retry-typo", "POST");
  assert.equal(unknown.status, 400);
});

await check("runtime-retry returns domain failures, thrown Errors/strings, and missing service as { ok: false, error } with fresh snapshots", async () => {
  const health = { hosts: [], runtime: [], fileBridge: false, toolBridge: false, workspaceChanges: [] };
  const domainFail = await send(handlerFor({
    retryRuntime: async () => ({ ok: false, error: "socket hang up" }),
    remoteWorkspaces: () => health,
  }).handler, "?action=runtime-retry&distro=Ubuntu", "POST");
  assert.equal(domainFail.status, 200);
  assert.equal(domainFail.body.ok, false);
  assert.equal(domainFail.body.error, "socket hang up");
  assert.deepEqual(domainFail.body.remoteWorkspaces, health);

  const noErrorMessage = await send(handlerFor({
    retryRuntime: async () => ({ ok: false }),
    remoteWorkspaces: () => health,
  }).handler, "?action=runtime-retry&distro=Ubuntu", "POST");
  assert.equal(noErrorMessage.body.ok, false);
  assert.equal(typeof noErrorMessage.body.error, "string");

  const thrown = await send(handlerFor({
    retryRuntime: async () => { throw new Error("disk full"); },
    remoteWorkspaces: () => health,
  }).handler, "?action=runtime-retry&distro=Ubuntu", "POST");
  assert.equal(thrown.status, 200);
  assert.equal(thrown.body.ok, false);
  assert.equal(thrown.body.error, "disk full");

  const thrownText = await send(handlerFor({
    retryRuntime: async () => { throw "plain failure"; },
    remoteWorkspaces: () => health,
  }).handler, "?action=runtime-retry&distro=Ubuntu", "POST");
  assert.equal(thrownText.body.error, "plain failure");

  const missing = await send(handlerFor({ remoteWorkspaces: () => health }).handler, "?action=runtime-retry&distro=Ubuntu", "POST");
  assert.equal(missing.status, 200);
  assert.equal(missing.body.ok, false);
  assert.equal(typeof missing.body.error, "string");
  assert.deepEqual(missing.body.remoteWorkspaces, health);

  const missingNoHealth = await send(handlerFor({ retryRuntime: async () => ({ ok: true }) }).handler, "?action=runtime-retry&distro=Ubuntu", "POST");
  assert.equal(missingNoHealth.body.ok, true);
  assert.equal(missingNoHealth.body.remoteWorkspaces, undefined);
});

await check("remoteWorkspaceHealth exposes configured or default electronSource for the mirror hint", async () => {
  const def = remoteWorkspaceHealth({ get: () => undefined });
  assert.equal(def.electronSource, "https://github.com/electron/electron/releases/download");
  const blank = remoteWorkspaceHealth({ get: (/** @type {string} */ name) => name === "wslEnvironmentRuntime" ? { electronSource: "   " } : undefined });
  assert.equal(blank.electronSource, "https://github.com/electron/electron/releases/download");
  const custom = remoteWorkspaceHealth({ get: (/** @type {string} */ name) => name === "wslEnvironmentRuntime" ? { electronSource: " https://npmmirror.com/mirrors/electron " } : undefined });
  assert.equal(custom.electronSource, "https://npmmirror.com/mirrors/electron");
});

await check("apply wires retryRuntime to the live wslEnvironmentRuntime.prepare service and handles absent or throwing service", async () => {
  /** @type {string[]} */
  const prepared = [];
  /** @type {Array<{ fetch: (request: Request) => Promise<Response> }>} */
  const routes = [];
  /** @type {{ prepare: (distro: string) => Promise<void> } | undefined} */
  let runtimeService = {
    prepare: async (distro) => { prepared.push(distro); },
  };
  const ctx = {
    /** @param {string} name */
    get(name) {
      return name === "wslEnvironmentRuntime" ? runtimeService : undefined;
    },
    /**
     * @param {readonly string[]} deps - injected service names.
     * @param {(scope: any) => void} callback - activation callback.
     */
    inject(deps, callback) {
      if (deps[0] !== "connection") return;
      callback({
        connection: {
          fetch: {
            /** @param {{ fetch: (request: Request) => Promise<Response> }} route */
            register(route) {
              routes.push(route);
              return () => {};
            },
          },
        },
        get: (/** @type {string} */ name) => ctx.get(name),
        /** @param {() => () => void} fn */
        effect(fn) { fn(); },
      });
    },
  };
  apply(ctx, { cacheMs: 15_000, timeoutMs: 60_000 });
  const route = routes[0];
  assert.ok(route);
  const post = (/** @type {string} */ distro) => route.fetch(new Request(`http://host${STATUS_PATH}?action=runtime-retry&distro=${encodeURIComponent(distro)}`, {
    method: "POST",
    headers: { "content-type": "application/json" },
  }));

  const ok = await post("Debian");
  assert.equal(ok.status, 200);
  assert.equal(/** @type {{ ok: boolean }} */ (await ok.json()).ok, true);
  assert.deepEqual(prepared, ["Debian"]);

  runtimeService = { prepare: async () => { throw new Error("still unreachable"); } };
  const failed = /** @type {{ ok: boolean, error?: string }} */ (await (await post("Debian")).json());
  assert.equal(failed.ok, false);
  assert.equal(failed.error, "still unreachable");

  runtimeService = undefined;
  const absent = /** @type {{ ok: boolean, error?: string }} */ (await (await post("Debian")).json());
  assert.equal(absent.ok, false);
  assert.equal(typeof absent.error, "string");
});
