/**
 * Unit test for the merged upstream-local + remote workspaceChanges row.
 *
 *   node --test test/workspace-changes-wsl.test.mjs
 */
import assert from "node:assert/strict";
import test from "node:test";
import * as row from "../lib/workspace-changes-wsl.js";

test("workspace-changes-wsl captures the upstream service and registers one merged service", () => {
  /** @type {Record<string, Function[]>} */
  const listeners = {};
  /** @type {Array<[string, unknown]>} */
  const provided = [];
  const ctx = {
    on(/** @type {string} */ name, /** @type {Function} */ callback) {
      (listeners[name] ??= []).push(callback);
      return () => {};
    },
    effect(/** @type {() => unknown} */ callback) {
      const dispose = callback();
      assert.equal(typeof dispose, "function");
      return () => {};
    },
    get() { return undefined; },
    logger: { info() {}, warn() {}, error() {}, debug() {} },
    provide(/** @type {string} */ name, /** @type {unknown} */ value) { provided.push([name, value]); },
    subprocess: {},
    fs: {},
  };
  row.apply(/** @type {any} */ (ctx), {
    timeoutMs: 3000, outputMaxBytes: 8 * 1024 * 1024, maxFiles: 500,
    maxFileBytes: 2 * 1024 * 1024, diffTimeoutMs: 100, remoteWorkspaceStore: "/nonexistent-store",
  });
  assert.equal(provided.length, 1);
  assert.equal(provided[0]?.[0], "workspaceChanges");
  const service = /** @type {any} */ (provided[0]?.[1]);
  assert.equal(typeof service.summary, "function");
  assert.equal(typeof service.diff, "function");
  assert.equal(service.summary("not-a-session", 1), undefined);
  // Upstream listeners stayed attached (turn lifecycle and capture waterfalls).
  assert.ok((listeners["session/event"]?.length ?? 0) >= 1);
  assert.ok((listeners["agent/turn-stopping"]?.length ?? 0) >= 1);
});
