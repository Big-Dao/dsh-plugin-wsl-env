/** @file Regression: upstream handlers reach fs/subprocess through the proxy without Cordis inject. */
import assert from "node:assert/strict";
import test from "node:test";
import * as row from "../lib/workspace-changes-wsl.js";
import { Context } from "@deepseek-ai/cordis";

test("captured upstream handlers use get() for fs when the row declares no inject", async () => {
  /** @type {Record<string, Function[]>} */
  const listeners = {};
  const fsStub = { processPath: (/** @type {{ displayPath: string }} */ target) => target.displayPath };
  const subprocessStub = { async resolveExecutable() { throw new Error("no git in fixture"); } };
  const ctx = {
    [Context.services]: { store: Object.create(null) },
    [Context.isolate]: {},
    on(/** @type {string} */ name, /** @type {Function} */ fn) { (listeners[name] ??= []).push(fn); return () => {}; },
    effect() { return () => {}; },
    logger: { info() {}, warn() {}, error() {}, debug() {} },
    provide() {},
    /** @param {string} name */
    get(name) {
      if (name === "fs") return fsStub;
      if (name === "subprocess") return subprocessStub;
      return undefined;
    },
  };
  Object.defineProperty(ctx, "fs", { get() { throw new Error("cannot get property fs without inject"); } });
  Object.defineProperty(ctx, "subprocess", { get() { throw new Error("cannot get property subprocess without inject"); } });
  row.apply(/** @type {any} */ (ctx), {
    timeoutMs: 3000, outputMaxBytes: 1024, maxFiles: 10,
    maxFileBytes: 1024, diffTimeoutMs: 100, remoteWorkspaceStore: "",
  });
  const session = {
    id: "local-session", header: { cwd: "/tmp/local-fixture" }, turnBoundaryOf() { return {}; },
    append() { return { seq: 1 }; },
  };
  for (const fn of listeners["session/event"] ?? []) fn(session, { type: "turn/start", data: { turn: 1 } });
  const exec = { agent: { session }, name: "write", host: undefined };
  for (const fn of listeners["tools/pre-execute"] ?? []) await fn(exec, async () => ({ kind: "allow" }));
  let nextCalled = false;
  for (const fn of listeners["fs/write-intent"] ?? []) {
    await fn({ targetKey: "/tmp/local-fixture/a.txt", displayPath: "/tmp/local-fixture/a.txt" }, exec, async () => { nextCalled = true; return {}; });
  }
  assert.equal(nextCalled, true);
  await new Promise((resolve) => setTimeout(resolve, 10));
});
