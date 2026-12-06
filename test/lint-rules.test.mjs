/**
 * Unit tests for `scripts/lint-ts-rules.mjs`: proves that the TypeScript hygiene
 * rules (forbidding `any`, `!`, JSDoc `@type`, `@ts-ignore`, and unannotated
 * `@ts-expect-error`) catch every failure mode on synthetic fixtures and pass
 * cleanly on the repository `src/` tree.
 *
 *   node test/lint-rules.test.mjs
 */
import assert from "node:assert/strict";
import { lintShippedJsDocSource, lintTypeScriptDirectory, lintTypeScriptSource } from "../scripts/lint-ts-rules.mjs";

let passed = 0;
/**
 * Run one named check.
 * @param {string} name - check description.
 * @param {() => void} fn - assertions.
 */
function check(name, fn) {
  fn();
  passed += 1;
  console.log(`PASS  ${name}`);
}

check("clean TypeScript source passes", () => {
  const res = lintTypeScriptSource("src/example.ts", "export const x: number = 1;\nexport const y = x as number;\n");
  assert.deepEqual(res.violations, []);
  assert.equal(res.hasTsExpectError, false);
});

check("explicit `any` is rejected", () => {
  const res = lintTypeScriptSource("src/example.ts", "export function bad(x: any) { return x; }\n");
  assert.equal(res.violations.length, 1);
  assert.match(res.violations[0] ?? "", /explicit `any`/);
});

check("non-null assertion `!` is rejected", () => {
  const res = lintTypeScriptSource("src/example.ts", "export const len = (s?: string) => s!.length;\n");
  assert.equal(res.violations.length, 1);
  assert.match(res.violations[0] ?? "", /non-null assertion/);
});

check("JSDoc `@type` in .ts is rejected", () => {
  const res = lintTypeScriptSource("src/example.ts", "/** @type {string} */\nconst s = 'a';\n");
  assert.equal(res.violations.length, 1);
  assert.match(res.violations[0] ?? "", /JSDoc `@type`/);
});

check("`@ts-ignore` and `@ts-nocheck` are rejected", () => {
  const res = lintTypeScriptSource("src/example.ts", "// @ts-ignore\nconst a = 1;\n// @ts-nocheck\n");
  assert.equal(res.violations.length, 2);
});

check("`@ts-expect-error` requires both allowlist membership and same-line reason", () => {
  const allow = new Set(["src/allowed.ts"]);
  const badFile = lintTypeScriptSource("src/other.ts", "// @ts-expect-error — some reason\nconst a = 1;\n", allow);
  assert.equal(badFile.violations.length, 1);
  assert.match(badFile.violations[0] ?? "", /allowlist/);

  const badReason = lintTypeScriptSource("src/allowed.ts", "// @ts-expect-error\nconst a = 1;\n", allow);
  assert.equal(badReason.violations.length, 1);
  assert.match(badReason.violations[0] ?? "", /explanatory reason/);

  const good = lintTypeScriptSource("src/allowed.ts", "// @ts-expect-error — private upstream seam\nconst a = 1;\n", allow);
  assert.deepEqual(good.violations, []);
  assert.equal(good.hasTsExpectError, true);
});

check("shipped JS/MJS rejects JSDoc `{any}` annotations", () => {
  assert.deepEqual(lintShippedJsDocSource("client/ok.js", "/** @type {unknown} */\nconst x = 1;\n"), []);
  const bad = lintShippedJsDocSource("client/bad.js", "/** @param {any} input */\nexport function f(input) { return input; }\n");
  assert.equal(bad.length, 1);
  assert.match(bad[0] ?? "", /JSDoc `any` is forbidden/);
});

check("the repository src/ and shipped JS/MJS trees pass with zero violations", () => {
  const res = lintTypeScriptDirectory();
  assert.deepEqual(res.violations, []);
  assert.ok(res.checked > 40, `expected >40 src/*.ts files checked, got ${res.checked}`);
  assert.ok(res.jsChecked >= 10, `expected >=10 shipped JS/MJS modules checked, got ${res.jsChecked}`);
});

console.log(`${passed}/8 TypeScript lint checks pass`);
