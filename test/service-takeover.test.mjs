/**
 * The same-name takeover seam: a WSL provider mounts at once when the service
 * store is empty, and otherwise waits for the outgoing provision's release —
 * exactly once. A fake context drives the internal/service events directly.
 *
 *   node test/service-takeover.test.mjs
 */

import { createImmediateChecks } from "./check-harness.mjs";
import assert from "node:assert/strict";
import { Context } from "@deepseek-ai/cordis";
import { mountTakeover } from "../lib/service-takeover.js";

const { check, summary } = createImmediateChecks();

/**
 * A context whose service store holds one name until released.
 * @param {boolean} occupied - whether the store starts occupied.
 * @returns {{ ctx: import("@deepseek-ai/cordis").Context, release: () => void, listenerCount: () => number }}
 *   the fake context, its release trigger, and the live listener count.
 */
const makeCtx = (occupied) => {
  /** @type {Array<(name: string, value: unknown) => void>} */
  const listeners = [];
  let held = occupied ? {} : undefined;
  const isolateKey = Symbol("svc-isolate");
  /** @type {Record<symbol, unknown>} */
  const store = Object.create(null);
  const syncStore = () => {
    if (held === undefined) delete store[isolateKey];
    else store[isolateKey] = { name: "svc", value: held };
  };
  syncStore();
  const ctx = /** @type {import("@deepseek-ai/cordis").Context} */ (/** @type {*} */ ({
    [Context.services]: { store },
    [Context.isolate]: { svc: isolateKey },
    fiber: { state: 2 /* FiberState.ACTIVE, a const enum the build inlines */ },
    logger: { warn: () => {}, debug: () => {} },
    on: (/** @type {string} */ _event, /** @type {(name: string, value: unknown) => void} */ fn) => {
      listeners.push(fn);
      return () => {
        const at = listeners.indexOf(fn);
        if (at >= 0) listeners.splice(at, 1);
      };
    },
  }));
  return {
    ctx,
    release: () => {
      held = undefined;
      syncStore();
      for (const fn of [...listeners]) fn("svc", undefined);
    },
    listenerCount: () => listeners.length,
  };
};

await check("an empty store mounts immediately and registers no listener", () => {
  const { ctx, listenerCount } = makeCtx(false);
  let mounted = 0;
  mountTakeover(ctx, "svc", () => { mounted += 1; });
  assert.equal(mounted, 1);
  assert.equal(listenerCount(), 0);
});

await check("a release mounts the takeover exactly once and detaches the listener", () => {
  const { ctx, release, listenerCount } = makeCtx(true);
  let mounted = 0;
  mountTakeover(ctx, "svc", () => { mounted += 1; });
  assert.equal(mounted, 0, "an occupied store defers the mount");
  release();
  assert.equal(mounted, 1);
  assert.equal(listenerCount(), 0, "the release listener must not outlive the takeover");
  release();
  assert.equal(mounted, 1, "a later same-name release cannot mount a second provider");
});

summary("service-takeover");
