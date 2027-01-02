/**
 * Self-test for the red-before gate (`scripts/assert-red-before.mjs`).
 *
 * The gate exists because a fix landed with tests nobody had run against the
 * broken parent, and every gate stayed green while the panel's detection was
 * dark. A gate of that kind is only worth anything if it can be shown to
 * refuse the thing it forbids, so these checks build the four shapes in a
 * throwaway git repository and judge each one:
 *
 *   - a fix with a catcher and a bystander test → PASS, the bystander is
 *     reported as GREEN-BEFORE and never counted;
 *   - a test-only commit → SKIPPED (nothing is asked of it) unless `--all`;
 *   - a fix without any test → FAIL;
 *   - a fix whose test is red on both sides → ERROR, not a catcher;
 *   - `--scope range` judges a pull request as one unit;
 *   - usage and history errors exit 2 and say why.
 *
 * The real history is then replayed when it is available: `40abd15` must name
 * `test/style.mjs` as its catcher. That check is skipped on a shallow clone,
 * which is what the unit job's default checkout is.
 *
 *   node --test test/assert-red-before.test.mjs
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { changesRuntimeWithTests, firstFailure, isCandidate, isFixSubject } from "../scripts/assert-red-before.mjs";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const SCRIPT = join(ROOT, "scripts", "assert-red-before.mjs");

/**
 * Run the gate against a repository.
 * @param {string} repo - the repository root.
 * @param {string[]} args - the gate's arguments.
 * @returns {{ status: number, stdout: string, stderr: string }} the run.
 */
const run = (repo, args) => {
  const out = spawnSync(process.execPath, [SCRIPT, "--repo", repo, ...args], { encoding: "utf8", timeout: 180_000 });
  return { status: out.status ?? -1, stdout: out.stdout ?? "", stderr: out.stderr ?? "" };
};

/**
 * Build the synthetic repository: a root commit with two bugs, then four
 * commits exercising every shape the gate must tell apart.
 * @param {string} dir - an empty directory to build in.
 * @returns {{ root: string, fix: string, testOnly: string, noTest: string, broken: string }} the commit ids.
 */
const buildRepo = (dir) => {
  /** @param {string[]} args */
  const git = (args) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.com", "-c", "commit.gpgsign=false", ...args], { cwd: dir, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
  /** @param {string} path @param {string} text */
  const write = (path, text) => {
    mkdirSync(dirname(join(dir, path)), { recursive: true });
    writeFileSync(join(dir, path), text);
  };
  /** @param {string} subject */
  const commit = (subject) => {
    git(["add", "-A"]);
    git(["commit", "-q", "-m", subject]);
    return git(["rev-parse", "HEAD"]);
  };
  git(["init", "-q"]);
  write("package.json", '{"type":"module","name":"fixture"}\n');
  write("lib/calc.mjs", "export const add = (a, b) => a - b;\nexport const mul = (a, b) => a + b;\n");
  const root = commit("Add calc with two bugs");

  // A fix with a catcher and a bystander.
  write("lib/calc.mjs", "export const add = (a, b) => a + b;\nexport const mul = (a, b) => a + b;\n");
  write("test/calc.test.mjs", 'import test from "node:test";\nimport assert from "node:assert/strict";\nimport { add } from "../lib/calc.mjs";\ntest("add", () => { assert.equal(add(2, 3), 5); });\n');
  write("test/smoke.test.mjs", 'import test from "node:test";\ntest("smoke", () => {});\n');
  const fix = commit("fix(calc): add instead of subtract");

  // A test-only commit: nothing is asked of it.
  write("test/more.test.mjs", 'import test from "node:test";\ntest("more", () => {});\n');
  const testOnly = commit("test: more coverage");

  // A fix without a test.
  write("lib/calc.mjs", "export const add = (a, b) => a + b;\nexport const mul = (a, b) => a * b;\n");
  const noTest = commit("fix(calc): multiply instead of add");

  // A fix whose test is red on both sides.
  write("test/broken.test.mjs", 'import test from "node:test";\ntest("broken", () => { throw new Error("always red"); });\n');
  const broken = commit("fix: a fix with a broken test");
  return { root, fix, testOnly, noTest, broken };
};

/**
 * Parse the gate's JSON output and insist it describes exactly one unit.
 * @param {string} stdout - the gate's `--format json` output.
 * @returns {import("../scripts/assert-red-before.mjs").UnitReport} the one report.
 */
const oneReport = (stdout) => {
  const reports = /** @type {import("../scripts/assert-red-before.mjs").UnitReport[]} */ (JSON.parse(stdout));
  assert.equal(reports.length, 1);
  const [report] = reports;
  assert.ok(report !== undefined, "the gate judged one unit");
  return report;
};

/** The one synthetic repository every check shares. */
let repo = "";
/** @type {ReturnType<typeof buildRepo>} */
let shas;

test.before(() => {
  repo = mkdtempSync(join(tmpdir(), "red-before-selftest-"));
  shas = buildRepo(repo);
});

test.after(() => {
  rmSync(repo, { recursive: true, force: true });
});

test("subject classification follows the fix prefix only", () => {
  assert.equal(isFixSubject("fix: x"), true);
  assert.equal(isFixSubject("fix(scope): x"), true);
  assert.equal(isFixSubject("fix(scope)!: x"), true);
  assert.equal(isFixSubject("Fix: x"), true);
  assert.equal(isFixSubject("test: x"), false);
  assert.equal(isFixSubject("refix: x"), false);
  assert.equal(isFixSubject("fix x"), false);
});

test("runtime-with-tests classification catches src plus test updates without flagging test-only or src-only edits", () => {
  assert.equal(changesRuntimeWithTests(["src/workspace-changes-wsl.ts", "test/hot-swap.test.mjs"]), true);
  assert.equal(changesRuntimeWithTests(["src/a.ts", "test/fixtures/data.json"]), false);
  assert.equal(changesRuntimeWithTests(["src/a.ts", "test/only.test.mjs", "docs/readme.md"]), true);
  assert.equal(changesRuntimeWithTests(["src/a.ts"]), false);
  assert.equal(changesRuntimeWithTests(["test/only.test.mjs"]), false);
  assert.equal(changesRuntimeWithTests([]), false);
});

test("only top-level tests and the standalone checks are candidates", () => {
  assert.equal(isCandidate("test/style.mjs"), true);
  assert.equal(isCandidate("test/a.test.mjs"), true);
  assert.equal(isCandidate("test/fixtures/a.test.mjs"), false);
  assert.equal(isCandidate("test/browser/e2e.test.mjs"), false);
  assert.equal(isCandidate("lib/a.js"), false);
});

test("the first failure line is surfaced for the reviewer", () => {
  assert.match(firstFailure("ok 1 a\nnot ok 2 b\n  Error: boom"), /not ok 2 b/u);
  assert.match(firstFailure("node:internal\nSyntaxError: no export"), /SyntaxError/u);
  assert.equal(firstFailure(""), "no output");
});

test("a fix with a catcher passes and a bystander is reported, not counted", () => {
  const out = run(repo, ["--range", `${shas.root}..${shas.fix}`, "--format", "json"]);
  assert.equal(out.status, 0, out.stderr + out.stdout);
  const report = oneReport(out.stdout);
  assert.equal(report.verdict, "PASS");
  assert.equal(report.catchers, 1);
  assert.deepEqual(report.overlay.sort(), ["test/calc.test.mjs", "test/smoke.test.mjs"]);
  const byFile = Object.fromEntries(report.results.map((entry) => [entry.file, entry.verdict]));
  assert.equal(byFile["test/calc.test.mjs"], "CATCHER");
  assert.equal(byFile["test/smoke.test.mjs"], "GREEN-BEFORE");
});

test("a test-only commit is skipped unless --all asks for it", () => {
  const skipped = run(repo, ["--range", `${shas.fix}..${shas.testOnly}`, "--format", "json"]);
  assert.equal(skipped.status, 0, skipped.stderr);
  assert.equal(oneReport(skipped.stdout).verdict, "SKIPPED");

  const forced = run(repo, ["--range", `${shas.fix}..${shas.testOnly}`, "--all", "--format", "json"]);
  assert.equal(forced.status, 1);
  assert.equal(oneReport(forced.stdout).verdict, "FAIL");
});

test("a fix without a test fails", () => {
  const out = run(repo, ["--range", `${shas.testOnly}..${shas.noTest}`, "--format", "json"]);
  assert.equal(out.status, 1);
  const report = oneReport(out.stdout);
  assert.equal(report.verdict, "FAIL");
  assert.equal(report.subjectIsFix, true);
  assert.deepEqual(report.results, []);
});

test("a test red on both sides is an error, never a catcher", () => {
  const out = run(repo, ["--range", `${shas.noTest}..${shas.broken}`]);
  assert.equal(out.status, 1);
  assert.match(out.stdout, /ERROR\s+test\/broken\.test\.mjs/u);
  assert.match(out.stdout, /verdict: ERROR \(0 catcher, 0 green-before, 1 error\)/u);
});

test("--files narrows the judgement to the named tests", () => {
  const out = run(repo, ["--range", `${shas.root}..${shas.fix}`, "--files", "test/smoke.test.mjs"]);
  assert.equal(out.status, 1);
  assert.match(out.stdout, /GREEN-BEFORE\s+test\/smoke\.test\.mjs/u);
  assert.match(out.stdout, /verdict: FAIL/u);
});

test("--scope range judges the whole range as one unit", () => {
  const whole = run(repo, ["--range", `${shas.root}..${shas.noTest}`, "--scope", "range", "--format", "json"]);
  assert.equal(whole.status, 0, whole.stdout);
  const report = oneReport(whole.stdout);
  assert.equal(report.verdict, "PASS");
  assert.equal(report.catchers, 1);
  assert.equal(report.results.length, 3);

  // The broken test still poisons the unit: an error is not hidden by a range.
  const poisoned = run(repo, ["--range", `${shas.root}..${shas.broken}`, "--scope", "range"]);
  assert.equal(poisoned.status, 1);
  assert.match(poisoned.stdout, /verdict: ERROR/u);
});

test("the markdown format renders one row per test", () => {
  const out = run(repo, ["--range", `${shas.root}..${shas.fix}`, "--format", "markdown"]);
  assert.equal(out.status, 0);
  assert.match(out.stdout, /^\| commit \| verdict \| test \| before \| after \|$/mu);
  assert.match(out.stdout, /\| PASS \| test\/calc\.test\.mjs CATCHER \|/u);
});

test("usage and history errors exit 2 with the reason", () => {
  const badRange = run(repo, ["--range", "nonsense"]);
  assert.equal(badRange.status, 2);
  assert.match(badRange.stderr, /base\.\.head/u);

  const missing = run(repo, ["--range", "0123456789012345678901234567890123456789..HEAD"]);
  assert.equal(missing.status, 2);
  assert.match(missing.stderr, /shallow clone/u);

  const badScope = run(repo, ["--scope", "unit"]);
  assert.equal(badScope.status, 2);
  assert.match(badScope.stderr, /--scope/u);
});

test("deleted and renamed test/ files do not break overlay or candidate selection", () => {
  const dir = mkdtempSync(join(tmpdir(), "red-before-deleted-"));
  try {
    /** @param {string[]} args */
    const git = (args) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.com", "-c", "commit.gpgsign=false", ...args], { cwd: dir, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
    /** @param {string} path @param {string} text */
    const write = (path, text) => {
      mkdirSync(dirname(join(dir, path)), { recursive: true });
      writeFileSync(join(dir, path), text);
    };
    /** @param {string} subject */
    const commit = (subject) => {
      git(["add", "-A"]);
      git(["commit", "-q", "-m", subject]);
      return git(["rev-parse", "HEAD"]);
    };
    git(["init", "-q"]);
    write("package.json", '{"type":"module","name":"fixture"}\n');
    write("lib/calc.mjs", "export const add = (a, b) => a - b;\n");
    write("test/fixtures/obsolete.txt", "old\n");
    write("test/obsolete.test.mjs", 'import test from "node:test";\ntest("old", () => {});\n');
    write("test/rename-me.test.mjs", 'import test from "node:test";\ntest("old-name", () => {});\n');
    const base = commit("Base with obsolete and renameable test files");

    write("lib/calc.mjs", "export const add = (a, b) => a + b;\n");
    write("test/calc.test.mjs", 'import test from "node:test";\nimport assert from "node:assert/strict";\nimport { add } from "../lib/calc.mjs";\ntest("add", () => { assert.equal(add(2, 3), 5); });\n');
    commit("fix(calc): add instead of subtract");

    rmSync(join(dir, "test/fixtures/obsolete.txt"));
    rmSync(join(dir, "test/obsolete.test.mjs"));
    rmSync(join(dir, "test/rename-me.test.mjs"));
    write("test/renamed.test.mjs", 'import test from "node:test";\nimport assert from "node:assert/strict";\nimport { existsSync } from "node:fs";\ntest("deleted absent", () => {\n  assert.equal(existsSync(new URL("./fixtures/obsolete.txt", import.meta.url)), false);\n  assert.equal(existsSync(new URL("./rename-me.test.mjs", import.meta.url)), false);\n});\n');
    const cleanupCommit = commit("refactor: drop obsolete test files and rename test");

    rmSync(join(dir, "test/renamed.test.mjs"));
    const deleteOnlyFix = commit("fix: remove stale test without adding a catcher");

    const rangeOut = run(dir, ["--range", `${base}..${cleanupCommit}`, "--scope", "range", "--format", "json"]);
    assert.equal(rangeOut.status, 0, rangeOut.stderr + rangeOut.stdout);
    const rangeReport = oneReport(rangeOut.stdout);
    assert.equal(rangeReport.verdict, "PASS");
    assert.equal(rangeReport.catchers, 1);
    assert.equal(rangeReport.errors, 0);
    assert.deepEqual([...rangeReport.overlay].sort(), ["test/calc.test.mjs", "test/renamed.test.mjs"]);
    const byFile = Object.fromEntries(rangeReport.results.map((entry) => [entry.file, entry.verdict]));
    assert.deepEqual(byFile, { "test/calc.test.mjs": "CATCHER", "test/renamed.test.mjs": "GREEN-BEFORE" });

    const deleteOnlyOut = run(dir, ["--range", `${cleanupCommit}..${deleteOnlyFix}`, "--format", "json"]);
    assert.equal(deleteOnlyOut.status, 1, deleteOnlyOut.stderr + deleteOnlyOut.stdout);
    const deleteOnlyReport = oneReport(deleteOnlyOut.stdout);
    assert.equal(deleteOnlyReport.verdict, "FAIL");
    assert.deepEqual(deleteOnlyReport.overlay, []);
    assert.deepEqual(deleteOnlyReport.results, []);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("Release subjects that change src/ and candidate tests are judged, not skipped by title", () => {
  const dir = mkdtempSync(join(tmpdir(), "red-before-release-"));
  try {
    /** @param {string[]} args */
    const git = (args) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.com", "-c", "commit.gpgsign=false", ...args], { cwd: dir, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
    /** @param {string} path @param {string} text */
    const write = (path, text) => {
      mkdirSync(dirname(join(dir, path)), { recursive: true });
      writeFileSync(join(dir, path), text);
    };
    /** @param {string} subject */
    const commit = (subject) => {
      git(["add", "-A"]);
      git(["commit", "-q", "-m", subject]);
      return git(["rev-parse", "HEAD"]);
    };
    git(["init", "-q"]);
    write("package.json", '{"type":"module","name":"fixture"}\n');
    write("src/calc.mjs", "export const add = (a, b) => a - b;\n");
    write("test/base.test.mjs", 'import test from "node:test";\ntest("base", () => {});\n');
    const base = commit("Add buggy runtime");

    // 1. Release commit bundling a real fix with its catcher test -> judged and PASS.
    write("src/calc.mjs", "export const add = (a, b) => a + b;\n");
    write("test/release-catch.test.mjs", 'import test from "node:test";\nimport assert from "node:assert/strict";\ntest("add", async () => { const { add } = await import(["..", "src", "calc.mjs"].join("/")); assert.equal(add(2, 3), 5); });\n');
    const relFix = commit("Release 9.9.9: bundle fix into release commit");
    const caught = run(dir, ["--range", `${base}..${relFix}`, "--format", "json"]);
    assert.equal(caught.status, 0, caught.stderr + caught.stdout);
    const caughtReport = oneReport(caught.stdout);
    assert.equal(caughtReport.subjectIsFix, true);
    assert.equal(caughtReport.verdict, "PASS");
    assert.equal(caughtReport.results[0]?.verdict, "CATCHER");

    // 2. Range scope on a branch whose only commit is a Release with src + test changes.
    const ranged = run(dir, ["--range", `${base}..${relFix}`, "--scope", "range", "--format", "json"]);
    assert.equal(ranged.status, 0, ranged.stderr + ranged.stdout);
    assert.equal(oneReport(ranged.stdout).subjectIsFix, true);
    assert.equal(oneReport(ranged.stdout).verdict, "PASS");

    // 3. Release commit bundling src/ edits with a fake test that is green on both sides -> FAIL.
    write("src/calc.mjs", "// touched\nexport const add = (a, b) => a + b;\n");
    write("test/release-fake.test.mjs", 'import test from "node:test";\ntest("always green", () => {});\n');
    const relFake = commit("Release 9.9.10: ship change with non-catching test");
    const fake = run(dir, ["--range", `${relFix}..${relFake}`, "--format", "json"]);
    assert.equal(fake.status, 1, fake.stderr + fake.stdout);
    const fakeReport = oneReport(fake.stdout);
    assert.equal(fakeReport.subjectIsFix, true);
    assert.equal(fakeReport.verdict, "FAIL");
    assert.equal(fakeReport.catchers, 0);

    // 4. Pure src/ change without touching candidate tests -> SKIPPED (no refactor false positive).
    write("src/calc.mjs", "export const add = (left, right) => left + right;\n");
    const refactor = commit("refactor: rename parameters only");
    const refOut = run(dir, ["--range", `${relFake}..${refactor}`, "--format", "json"]);
    assert.equal(refOut.status, 0, refOut.stderr);
    assert.equal(oneReport(refOut.stdout).verdict, "SKIPPED");

    // 5. Pure test-only change -> still SKIPPED.
    write("test/extra.test.mjs", 'import test from "node:test";\ntest("extra", () => {});\n');
    const testOnly = commit("Add another test file");
    const tOut = run(dir, ["--range", `${refactor}..${testOnly}`, "--format", "json"]);
    assert.equal(tOut.status, 0, tOut.stderr);
    assert.equal(oneReport(tOut.stdout).verdict, "SKIPPED");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("the gate leaves no worktree behind in the repository it judged", () => {
  run(repo, ["--range", `${shas.root}..${shas.broken}`]);
  const list = execFileSync("git", ["worktree", "list", "--porcelain"], { cwd: repo, encoding: "utf8" });
  assert.equal(list.split("\n").filter((line) => line.startsWith("worktree ")).length, 1);
});

test("the real history: 40abd15 names test/style.mjs as its catcher", (t) => {
  const shallow = execFileSync("git", ["rev-parse", "--is-shallow-repository"], { cwd: ROOT, encoding: "utf8" }).trim() === "true";
  const present = spawnSync("git", ["rev-parse", "--verify", "3ec3778^{commit}"], { cwd: ROOT, encoding: "utf8" }).status === 0;
  if (shallow || !present) {
    t.skip("the checkout is shallow or predates the commit; the replay needs full history");
    return;
  }
  assert.equal(existsSync(join(ROOT, ".git")), true);
  const before = execFileSync("git", ["worktree", "list", "--porcelain"], { cwd: ROOT, encoding: "utf8" });
  const out = run(ROOT, ["--range", "3ec3778..40abd15", "--files", "test/style.mjs"]);
  assert.equal(out.status, 0, out.stderr + out.stdout);
  assert.match(out.stdout, /CATCHER\s+test\/style\.mjs\s+\(before: exit 1 — FAIL {2}doctor and standalone CLI modules stay peer-free\)/u);
  assert.equal(execFileSync("git", ["worktree", "list", "--porcelain"], { cwd: ROOT, encoding: "utf8" }), before);
});
