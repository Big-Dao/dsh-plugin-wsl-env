import assert from "node:assert/strict";
import { test } from "node:test";
import { waitForText } from "./probe/terminal-probe.mjs";

test("waitForText resolves immediately once token appears instead of sleeping the budget", async () => {
  let buf = "";
  setTimeout(() => { buf += "prompt\nDSHREADY_OK\n"; }, 120);
  const t0 = Date.now();
  const ok = await waitForText(() => buf, "DSHREADY_OK", 5000, 20);
  const elapsed = Date.now() - t0;
  assert.equal(ok, true);
  assert.ok(elapsed < 1500, "returned before 5s budget (took " + elapsed + "ms)");
});

test("waitForText returns false at timeout ceiling when token never arrives", async () => {
  const t0 = Date.now();
  const ok = await waitForText(() => "no marker yet", "NEVER", 80, 20);
  assert.equal(ok, false);
  assert.ok(Date.now() - t0 >= 70);
});

test("waitForText resolves immediately when token is already present", async () => {
  assert.equal(await waitForText(() => "already there", "already", 50), true);
});
