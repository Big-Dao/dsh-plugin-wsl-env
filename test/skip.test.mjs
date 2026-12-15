/**
 * The script-style suites' verdict helpers (`test/skip.mjs`).
 *
 * A skipped check is a verdict, not a failure. Four suites closed with
 * `if (tally.passed < checks.length) process.exitCode = 1`, so on the Windows
 * leg — where the `#!/bin/sh` fake is skipped — a clean "5 checks pass (1
 * skipped)" exited 1 and kept the Windows unit job red on every push from
 * 0.37.1 to 0.38.0 while nothing had failed. These checks pin the helpers'
 * contract: a skip counts, a failure does not hide behind a skip, the exit
 * code counts both, and the bare comparison does not come back.
 *
 *   node --test test/skip.test.mjs
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { exitCodeFor, newTally, runCheck, Skipped, skip, skipNote, summaryLine } from "./skip.mjs";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");

test("exitCodeFor counts a skip as a verdict and only a miss as failure", () => {
  assert.equal(exitCodeFor({ passed: 5, skipped: 1 }, 6), 0, "5 passed + 1 skipped of 6 is a clean run");
  assert.equal(exitCodeFor({ passed: 6, skipped: 0 }, 6), 0);
  assert.equal(exitCodeFor({ passed: 4, skipped: 1 }, 6), 1, "a check that neither passed nor skipped failed");
  assert.equal(exitCodeFor({ passed: 0, skipped: 0 }, 0), 0, "an empty suite is not a failure");
  assert.equal(exitCodeFor({ passed: 5, skipped: 1 }, 7), 1, "a registered check the loop never reached");
});

test("the old tail line would have exited 1 on a skipped check", () => {
  // The exact arithmetic the four suites used, kept here as the negative.
  const tally = { passed: 5, skipped: 1 };
  const checks = new Array(6).fill(null);
  assert.equal(tally.passed < checks.length, true, "the bare comparison misreads a skip as a failure");
  assert.equal(exitCodeFor(tally, checks.length), 0);
});

test("runCheck counts passes and skips apart and sets the exit code only for a failure", async () => {
  const original = process.exitCode;
  process.exitCode = 0;
  const tally = newTally();
  const originalLog = console.log;
  console.log = () => {};
  try {
    assert.equal(await runCheck("passes", () => {}, tally), "pass");
    assert.equal(await runCheck("skips", () => skip("no sh here"), tally), "skip");
    assert.equal(await runCheck("fails", () => { throw new Error("boom"); }, tally), "fail");
  } finally {
    console.log = originalLog;
  }
  assert.deepEqual({ passed: tally.passed, skipped: tally.skipped }, { passed: 1, skipped: 1 });
  assert.equal(tally.skipReasons.length, 1);
  assert.equal(process.exitCode, 1, "a failure sets the exit code itself");
  assert.equal(exitCodeFor(tally, 3), 1, "and the summary line agrees");
  process.exitCode = original;
});

test("summaryLine and skipNote render the skipped count with its reasons", () => {
  assert.equal(summaryLine(newTally(), "x"), "0 x checks pass");
  const tally = newTally();
  tally.skipped = 3;
  tally.skipReasons.push({ name: "a", reason: "no sh" }, { name: "b", reason: "no sh" });
  tally.skipReasons.push({ name: "c", reason: "needs WSL" });
  assert.equal(skipNote(tally), "3 skipped: no sh ×2; needs WSL");
  assert.equal(summaryLine(tally, "x"), "0 x checks pass (3 skipped: no sh ×2; needs WSL)");
});

test("skip throws Skipped, which a runner can tell from a failure", () => {
  assert.throws(() => skip("why"), (error) => error instanceof Skipped && error.reason === "why");
});

test("no suite ends with the bare passed-only comparison any more", () => {
  // The pattern is one line; a grep over the suite is the honest guard.
  const offenders = readdirSync(join(ROOT, "test"), { encoding: "utf8" })
    .filter((name) => name.endsWith(".test.mjs") && name !== "skip.test.mjs")
    .filter((name) => /tally\.passed\s*<\s*checks\.length/u.test(readFileSync(join(ROOT, "test", name), "utf8")));
  assert.deepEqual(offenders, []);
});
