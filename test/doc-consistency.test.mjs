/**
 * Gate test for `scripts/check-doc-consistency.mjs`, including Rule R11
 * (Schemastery Config key coverage across CONFIGURATION docs).
 *
 *   node --test test/doc-consistency.test.mjs
 */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import test from "node:test";

test("check-doc-consistency passes with zero drift and audits shipped Config schemas (R11)", () => {
  const output = execFileSync(process.execPath, ["scripts/check-doc-consistency.mjs"], {
    encoding: "utf8",
  });
  const match = /doc consistency: \d+ files, \d+ pairs, (\d+) schema keys, 0 drift\(s\)/u.exec(output);
  assert.ok(match, `unexpected output:\n${output}`);
  const keyCount = Number(match[1]);
  assert.ok(keyCount >= 50, `expected >= 50 extracted Config keys for R11, got ${keyCount}`);
});
