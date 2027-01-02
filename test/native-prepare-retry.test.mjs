import assert from "node:assert/strict";
import { test } from "node:test";
import { prepareNativeWithRetry } from "./probe/native-prepare-retry.mjs";

test("prepareNativeWithRetry returns on first success without extra calls", async () => {
  let calls = 0;
  const out = await prepareNativeWithRetry(async () => { calls += 1; return { path: "/p" }; }, 3, 0);
  assert.deepEqual(out, { prepared: { path: "/p" }, attempts: 1 });
  assert.equal(calls, 1);
});

test("prepareNativeWithRetry retries transient undefined and succeeds", async () => {
  let calls = 0;
  const out = await prepareNativeWithRetry(async () => { calls += 1; return calls < 3 ? undefined : { path: "/p" }; }, 3, 0);
  assert.equal(out.attempts, 3);
  assert.ok(out.prepared !== undefined);
  assert.equal(calls, 3);
});

test("prepareNativeWithRetry exhausts attempts and returns undefined", async () => {
  let calls = 0;
  const out = await prepareNativeWithRetry(async () => { calls += 1; return undefined; }, 3, 0);
  assert.equal(out.prepared, undefined);
  assert.equal(calls, 3);
});
