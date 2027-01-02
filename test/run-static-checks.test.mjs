import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  DEFAULT_CONCURRENCY,
  formatStaticReport,
  mapWithConcurrency,
  parseConcurrency,
  runStaticChecks,
  staticTasks,
} from "../scripts/run-static-checks.mjs";
import { checkParseTargets } from "./syntax.mjs";

test("staticTasks covers all seven static package scripts and uses relative node steps", () => {
  const tasks = staticTasks();
  assert.deepEqual(tasks.map((t) => t.name), [
    "lint:style", "lint:links", "lint:requirements", "lint:docs", "test:syntax", "lint:build", "lint:types",
  ]);
  for (const task of tasks) {
    assert.ok(task.steps.length >= 1);
    for (const argv of task.steps) {
      assert.ok(argv.length >= 1 && argv[0]?.endsWith(".mjs") || argv[0]?.endsWith("tsc"));
    }
  }
  assert.deepEqual(tasks.find((t) => t.name === "lint:style")?.steps.length, 2, "lint:style keeps its two sequential steps");
});

test("parseConcurrency falls back safely and clamps valid positive integers", () => {
  assert.equal(parseConcurrency(undefined), DEFAULT_CONCURRENCY);
  assert.equal(parseConcurrency(""), DEFAULT_CONCURRENCY);
  assert.equal(parseConcurrency("abc"), DEFAULT_CONCURRENCY);
  assert.equal(parseConcurrency("0"), DEFAULT_CONCURRENCY);
  assert.equal(parseConcurrency("-3"), DEFAULT_CONCURRENCY);
  assert.equal(parseConcurrency("2.5"), DEFAULT_CONCURRENCY);
  assert.equal(parseConcurrency("6"), 6);
  assert.equal(parseConcurrency(8), 8);
  assert.equal(parseConcurrency("500"), 64);
});

test("mapWithConcurrency caps in-flight workers and preserves input order", async () => {
  const items = [30, 10, 40, 5, 20, 15];
  let active = 0;
  let peak = 0;
  const out = await mapWithConcurrency(items, 2, async (ms, index) => {
    active += 1;
    peak = Math.max(peak, active);
    await new Promise((resolve) => setTimeout(resolve, ms));
    active -= 1;
    return `${index}:${ms}`;
  });
  assert.ok(peak <= 2, `peak concurrency ${peak} must not exceed 2`);
  assert.equal(peak, 2, "pool actually overlaps work");
  assert.deepEqual(out, ["0:30", "1:10", "2:40", "3:5", "4:20", "5:15"]);
  assert.deepEqual(await mapWithConcurrency([], 4, async () => 1), []);
});

test("runStaticChecks runs every task after failures and stops only failed task steps", async () => {
  /** @type {string[]} */
  const calls = [];
  /**
   * @param {string[]} argv
   * @returns {Promise<{ code: number, output: string }>}
   */
  const fakeExec = async (argv) => {
    const key = argv.join(" ");
    calls.push(key);
    // Simulate out-of-order completion: first task finishes last.
    const delay = key.includes("slow-first") ? 40 : 5;
    await new Promise((resolve) => setTimeout(resolve, delay));
    if (key === "bad-a.mjs") return { code: 1, output: "style violation detail\n" };
    if (key === "bad-b.mjs") return { code: 2, output: "syntax broken detail\n" };
    return { code: 0, output: "ok " + key + "\n" };
  };
  const summary = await runStaticChecks({
    concurrency: 3,
    execStep: fakeExec,
    tasks: [
      { name: "slow-first", steps: [["slow-first.mjs"]] },
      { name: "multi-bad", steps: [["bad-a.mjs"], ["never-after-bad-a.mjs"]] },
      { name: "good-middle", steps: [["good.mjs"]] },
      { name: "other-bad", steps: [["bad-b.mjs"]] },
    ],
  });
  assert.equal(summary.failed, 2);
  assert.equal(summary.passed, 2);
  assert.deepEqual(summary.results.map((r) => r.name), ["slow-first", "multi-bad", "good-middle", "other-bad"]);
  assert.equal(summary.results[0]?.ok, true);
  assert.equal(summary.results[1]?.ok, false);
  assert.equal(summary.results[1]?.code, 1);
  assert.equal(summary.results[1]?.failedArgv, "bad-a.mjs");
  assert.equal(summary.results[3]?.code, 2);
  assert.ok(!calls.includes("never-after-bad-a.mjs"), "failed task skips its remaining steps");
  assert.ok(calls.includes("bad-b.mjs") && calls.includes("good.mjs") && calls.includes("slow-first.mjs"), "other tasks still ran");

  const report = formatStaticReport(summary, 3);
  assert.match(report, /PASS  slow-first/);
  assert.match(report, /FAIL  multi-bad \(exit 1/);
  assert.match(report, /style violation detail/);
  assert.match(report, /syntax broken detail/);
  assert.match(report, /static: 2\/4 passed in [0-9.]+s \(concurrency 3\)/);
});

test("runStaticChecks passes when all fake tasks succeed", async () => {
  const summary = await runStaticChecks({
    tasks: [{ name: "only", steps: [["a.mjs"], ["b.mjs"]] }],
    concurrency: 2,
    execStep: async (argv) => ({ code: 0, output: argv.join(" ") }),
  });
  assert.equal(summary.failed, 0);
  assert.equal(summary.results[0]?.ok, true);
  assert.match(formatStaticReport(summary, 2), /PASS  only/);
});

test("checkParseTargets parallel --check reports real syntax failures with detail in order", async () => {
  const dir = mkdtempSync(join(tmpdir(), "wsl-syntax-pool-"));
  try {
    const goodA = join(dir, "a.mjs");
    const bad = join(dir, "bad.mjs");
    const goodB = join(dir, "b.mjs");
    writeFileSync(goodA, "export const a = 1;\n");
    writeFileSync(bad, "export const broken = ;\n");
    writeFileSync(goodB, "export const b = 2;\n");
    const results = await checkParseTargets([
      { label: "goodA", file: goodA },
      { label: "bad", file: bad },
      { label: "goodB", file: goodB },
    ], 2);
    assert.deepEqual(results.map((r) => r.label), ["goodA", "bad", "goodB"]);
    assert.equal(results[0]?.ok, true);
    assert.equal(results[1]?.ok, false);
    assert.ok((results[1]?.detail.length ?? 0) > 0, "failure detail is populated");
    assert.equal(results[2]?.ok, true);
    const [one] = await checkParseTargets([{ label: "goodA", file: goodA }], 0);
    assert.equal(one?.ok, true, "invalid concurrency falls back to 1 worker");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
