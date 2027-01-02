#!/usr/bin/env node
/**
 * Red-before gate: prove that a fix ships a test that was RED before it.
 *
 * Every gate in this repository answers "is the tree green now?". None of
 * them answers "would the tests this fix brought along have caught the bug
 * the fix repairs?". On 2026-12-15 the panel's detection went dark — the
 * standalone doctor CLI imported a module that pulled in a peer package, so
 * the CLI died at import in the process the panel spawned — while every gate
 * stayed green, because every test ran inside the dev checkout where that
 * peer is installed. The fix (40abd15) and its tests (95533a2) were good;
 * the problem was that nothing required them to be good. A test that passes
 * on both sides of a fix is not evidence of anything, and nobody had run the
 * new tests against the broken parent to find out.
 *
 * This script does exactly that, mechanically, for every commit whose subject
 * claims a fix (`fix:` / `fix(scope):`) — and for any commit or range that
 * changes `src/` runtime sources together with a runnable candidate test,
 * regardless of subject (`Release ...` subjects have carried bug fixes with
 * tests past a prefix-only gate, where they were skipped as non-fixes):
 *
 *   1. check out the fix commit (HEAD side) and its parent (BASE side) into
 *      two throwaway worktrees, each with this checkout's `node_modules`
 *      linked in so a missing dependency cannot fake a red;
 *   2. overlay every `test/` path the commit changed onto the BASE worktree
 *      (fixtures and helpers travel with the tests that need them);
 *   3. run each candidate test on BASE. Green on BASE means it would not have
 *      caught anything (`GREEN-BEFORE`, reported, not counted). Red on BASE
 *      is then run on HEAD: green there is a `CATCHER`; red on both sides is
 *      an `ERROR` (the environment or the test itself is broken — never
 *      counted as a catcher).
 *
 * A fix passes when it has at least one CATCHER and no ERROR. Commits that do
 * not claim a fix and touch neither `src/` + tests together are listed and
 * skipped, so a docs, test-only or pure refactor commit is never asked for a
 * red it cannot have; `--all` drops that exemption for a local sweep.
 * `--scope range` judges the whole range as one unit, which is what a pull
 * request is: a fix and its test may legitimately sit in two commits.
 *
 * The script never touches the working tree it runs from: it only adds and
 * removes worktrees under the OS temp directory, and `git checkout <sha> --
 * <paths>` runs inside those worktrees alone.
 *
 *   node scripts/assert-red-before.mjs                            # HEAD against its parent
 *   node scripts/assert-red-before.mjs --range base..head         # each fix commit in the range
 *   node scripts/assert-red-before.mjs --range base..head --scope range
 *   node scripts/assert-red-before.mjs --files test/style.mjs     # judge these tests only
 *   node scripts/assert-red-before.mjs --all --format markdown
 *
 * Exit status: 0 when every subject commit passes (or none is subject),
 * 1 when a policy is violated, 2 for a usage or environment error. The range
 * needs full history: a shallow clone cannot name the parent, and the script
 * says so rather than guessing (CI checks out with `fetch-depth: 0`).
 */

import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { parseArgs } from "node:util";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");

/** The default per-run deadline; a wedged test file is killed, not waited for. */
const DEFAULT_TIMEOUT_MS = 120_000;

/**
 * Gate scripts under `test/` that are not `*.test.mjs` but are runnable and
 * have been catchers in their own right (`test/style.mjs` named the exact
 * import chain behind the 2026-12-15 outage).
 */
const STANDALONE_CHECKS = ["test/style.mjs"];

/** Only top-level test files are candidates: fixtures, probes, browser and install checks need a host. */
const CANDIDATE = /^test\/[^/]+\.test\.mjs$/u;

/** Everything under `test/` is overlaid, so a new fixture or helper reaches the BASE worktree with its test. */
const OVERLAY = /^test\//u;

/**
 * Whether a commit subject claims a fix.
 * @param {string} subject - the commit's subject line.
 * @returns {boolean} true for `fix: ...` and `fix(scope): ...`, case-insensitively.
 */
export const isFixSubject = (subject) => /^fix(?:\([^)]*\))?!?:\s/iu.test(subject);

/** Shipped runtime source paths whose behavior a test update may be asserting. */
const RUNTIME_SOURCE = /^src\//u;

/**
 * Whether a commit or range changes `src/` runtime sources and adds or
 * modifies a runnable candidate test at the same time. Such a unit is judged
 * like a fix even under a `Release ...` or non-conventional subject: at least
 * one of its changed tests must distinguish the new runtime from the old.
 * Units that only touch `src/` (e.g. test-free refactors) or only touch
 * `test/` are left to their own gates unless their subject says `fix:`.
 * @param {string[]} presentPaths - repository-relative paths added or modified (not deleted).
 * @returns {boolean} true when both a runtime source and a candidate test changed.
 */
export const changesRuntimeWithTests = (presentPaths) =>
  presentPaths.some((path) => RUNTIME_SOURCE.test(path)) && presentPaths.some(isCandidate);

/**
 * Whether a changed path is a test this gate can run.
 * @param {string} path - a repository-relative path.
 * @returns {boolean} true for a top-level `*.test.mjs` or a standalone check.
 */
export const isCandidate = (path) => CANDIDATE.test(path) || STANDALONE_CHECKS.includes(path);

/**
 * Run git in a repository and fail loudly.
 * @param {string} repo - the repository root.
 * @param {string[]} args - the git arguments.
 * @returns {string} the trimmed stdout.
 * @throws {Error} when git exits non-zero, with its stderr.
 */
const git = (repo, args) => {
  const run = spawnSync("git", args, { cwd: repo, encoding: "utf8" });
  if (run.status !== 0) {
    throw new Error(`git ${args.join(" ")} failed (${run.status}): ${(run.stderr ?? "").trim()}`);
  }
  return (run.stdout ?? "").trim();
};

/**
 * Resolve a revision to a full commit id, or explain why it cannot be.
 * @param {string} repo - the repository root.
 * @param {string} rev - the revision the caller named.
 * @returns {string} the commit id.
 * @throws {Error} when the revision is absent (a shallow clone names parents it does not have).
 */
const resolveCommit = (repo, rev) => {
  const run = spawnSync("git", ["rev-parse", "--verify", `${rev}^{commit}`], { cwd: repo, encoding: "utf8" });
  if (run.status !== 0) {
    throw new Error(`cannot resolve "${rev}" in ${repo} — a shallow clone has no history to judge; fetch with --depth=0 or run with fetch-depth: 0`);
  }
  return (run.stdout ?? "").trim();
};

/**
 * The commits a range covers, oldest first, without merges (a merge has no single parent to judge against).
 * @param {string} repo - the repository root.
 * @param {string} base - the range's base commit.
 * @param {string} head - the range's head commit.
 * @returns {string[]} commit ids.
 */
const commitsBetween = (repo, base, head) => {
  const out = git(repo, ["rev-list", "--reverse", "--no-merges", `${base}..${head}`]);
  return out.length === 0 ? [] : out.split("\n");
};

/**
 * The paths a commit (or a range) changed, split into paths present at `to`
 * (added, modified, type-changed) and paths deleted by `to`. `--no-renames`
 * decomposes renames into a delete of the old path plus an add of the new
 * path, so `git checkout <to>` and candidate selection never see paths
 * absent from `to`.
 * @param {string} repo - the repository root.
 * @param {string} from - the older commit.
 * @param {string} to - the newer commit.
 * @returns {{ present: string[], deleted: string[] }} repository-relative paths.
 */
const changedPaths = (repo, from, to) => {
  const out = git(repo, ["diff", "--no-renames", "--name-status", "-z", from, to]);
  /** @type {string[]} */
  const present = [];
  /** @type {string[]} */
  const deleted = [];
  const fields = out.split("\0");
  for (let i = 0; i + 1 < fields.length; i += 2) {
    const status = fields[i];
    const path = fields[i + 1];
    if (path === undefined) continue;
    if (status === "D") deleted.push(path);
    else present.push(path);
  }
  return { present, deleted };
};

/**
 * The first line of a test run that says why it failed, so a reviewer can
 * tell an assertion red from a link-time red without opening the log.
 * @param {string} output - stdout and stderr of the run.
 * @returns {string} one line, or "no output".
 */
export const firstFailure = (output) => {
  const line = output.split("\n").find((entry) => /not ok|ERR_MODULE_NOT_FOUND|SyntaxError|AssertionError|TypeError|ReferenceError|^FAIL\b|Error:/u.test(entry));
  return (line ?? "no output").trim().slice(0, 160);
};

/**
 * Run one test file inside a worktree.
 * @param {string} worktree - the worktree root.
 * @param {string} file - the repository-relative test path.
 * @param {number} timeoutMs - the deadline.
 * @returns {{ ok: boolean, status: number | null, signal: string | null, reason: string }} the outcome.
 */
const runTest = (worktree, file, timeoutMs) => {
  const argv = file.endsWith(".test.mjs") ? ["--test", `--test-timeout=${timeoutMs}`, file] : [file];
  // `NODE_TEST_CONTEXT` is what `node --test` sets for ITS children. Inherited
  // by an inner `node --test` it turns the inner run into a reporting client
  // with no reporter to talk to, so a test that passes standalone comes back
  // red. The gate may itself run under a test (its own self-test), so the
  // variable never travels into a judged run.
  const { NODE_TEST_CONTEXT: _dropped, ...env } = process.env;
  void _dropped;
  const run = spawnSync(process.execPath, argv, {
    cwd: worktree,
    encoding: "utf8",
    timeout: timeoutMs + 5_000,
    maxBuffer: 32 * 1024 * 1024,
    env: { ...env, NODE_PATH: "" },
  });
  const timedOut = run.error !== undefined && /** @type {Error & { code?: string } } */ (run.error).code === "ETIMEDOUT";
  return {
    ok: run.status === 0,
    status: run.status,
    signal: timedOut ? "timeout" : run.signal,
    reason: run.status === 0 ? "" : firstFailure(`${run.stdout ?? ""}\n${run.stderr ?? ""}`),
  };
};

/**
 * Check out one commit into a throwaway worktree with the checkout's
 * `node_modules` linked in, run `body`, then remove the worktree whatever
 * happens. The link is the point: the BASE worktree must be able to resolve
 * exactly what the HEAD worktree can, or a missing dependency would paint a
 * red that says nothing about the fix.
 * @param {string} repo - the repository root.
 * @param {string} sha - the commit to check out.
 * @param {string} scratch - the directory the worktree is created under.
 * @param {(worktree: string) => T} body - the work to do inside it.
 * @returns {T} whatever `body` returns.
 * @throws {Error} when git cannot create the worktree.
 * @template T
 */
const withWorktree = (repo, sha, scratch, body) => {
  const worktree = join(scratch, `wt-${sha.slice(0, 12)}-${Math.random().toString(36).slice(2, 8)}`);
  git(repo, ["worktree", "add", "--detach", worktree, sha]);
  try {
    const modules = join(repo, "node_modules");
    if (existsSync(modules)) symlinkSync(modules, join(worktree, "node_modules"), process.platform === "win32" ? "junction" : "dir");
    return body(worktree);
  } finally {
    spawnSync("git", ["worktree", "remove", "--force", worktree], { cwd: repo, encoding: "utf8" });
    spawnSync("git", ["worktree", "prune"], { cwd: repo, encoding: "utf8" });
    rmSync(worktree, { recursive: true, force: true });
  }
};

/**
 * Describe a run's non-zero ending for the report.
 * @param {{ status: number | null, signal: string | null, reason: string }} run - a test outcome.
 * @returns {string} a short rendering.
 */
const describe = (run) => `exit ${run.status ?? run.signal} — ${run.reason}`;

/**
 * Judge one unit (a commit, or a whole range under `--scope range`).
 * @param {string} repo - the repository root.
 * @param {string} scratch - the directory worktrees go under.
 * @param {{ label: string, subject: string, subjectIsFix: boolean, base: string, head: string }} unit - what to judge.
 * @param {{ files: string[], timeoutMs: number }} options - explicit candidates and the deadline.
 * @returns {Promise<import("./assert-red-before.mjs").UnitReport>} the report.
 */
const judge = async (repo, scratch, unit, options) => {
  const { present, deleted } = changedPaths(repo, unit.base, unit.head);
  const overlay = present.filter((path) => OVERLAY.test(path));
  const deletedOverlay = deleted.filter((path) => OVERLAY.test(path));
  const candidates = options.files.length > 0 ? options.files : present.filter(isCandidate);
  /** @type {import("./assert-red-before.mjs").CandidateReport[]} */
  const results = [];
  await withWorktree(repo, unit.base, scratch, async (baseTree) => {
    // Remove deleted/renamed-away test/ paths before checking out present ones
    // so git checkout never fails on absent HEAD paths and BASE mirrors HEAD's test/ tree.
    if (deletedOverlay.length > 0) git(baseTree, ["rm", "-f", "--ignore-unmatch", "--", ...deletedOverlay]);
    if (overlay.length > 0) git(baseTree, ["checkout", unit.head, "--", ...overlay]);
    for (const file of candidates) {
      const before = runTest(baseTree, file, options.timeoutMs);
      if (before.ok) {
        results.push({ file, verdict: "GREEN-BEFORE", before: "exit 0", after: "" });
        continue;
      }
      // The HEAD run needs the fix's own tree; the BASE worktree is released
      // first so two checkouts of the same repository never grow at once.
      results.push({ file, verdict: "PENDING", before: describe(before), after: "" });
    }
  });
  const pending = results.filter((entry) => entry.verdict === "PENDING");
  if (pending.length > 0) {
    await withWorktree(repo, unit.head, scratch, (headTree) => {
      for (const entry of pending) {
        const after = runTest(headTree, entry.file, options.timeoutMs);
        entry.verdict = after.ok ? "CATCHER" : "ERROR";
        entry.after = after.ok ? "exit 0" : describe(after);
      }
    });
  }
  const catchers = results.filter((entry) => entry.verdict === "CATCHER").length;
  const errors = results.filter((entry) => entry.verdict === "ERROR").length;
  const verdict = !unit.subjectIsFix ? "SKIPPED" : errors > 0 ? "ERROR" : catchers > 0 ? "PASS" : "FAIL";
  return { label: unit.label, subject: unit.subject, subjectIsFix: unit.subjectIsFix, base: unit.base, head: unit.head, overlay, results, catchers, errors, verdict };
};

/**
 * The CLI entry point.
 * @returns {Promise<number>} the exit status.
 */
export async function main(argv = process.argv.slice(2)) {
  const { values } = parseArgs({
    args: argv,
    options: {
      range: { type: "string" },
      scope: { type: "string", default: "commit" },
      files: { type: "string", default: "" },
      all: { type: "boolean", default: false },
      "timeout-ms": { type: "string", default: String(DEFAULT_TIMEOUT_MS) },
      repo: { type: "string", default: ROOT },
      format: { type: "string", default: "text" },
      help: { type: "boolean", default: false },
    },
  });
  if (values.help) {
    console.log("usage: assert-red-before.mjs [--range base..head] [--scope commit|range] [--files a,b] [--all] [--timeout-ms N] [--repo DIR] [--format text|json|markdown]");
    return 0;
  }
  if (values.scope !== "commit" && values.scope !== "range") {
    console.error(`assert-red-before: --scope must be commit or range, got "${values.scope}"`);
    return 2;
  }
  const timeoutMs = Number(values["timeout-ms"]);
  if (!Number.isInteger(timeoutMs) || timeoutMs <= 0) {
    console.error(`assert-red-before: --timeout-ms needs a positive integer, got "${values["timeout-ms"]}"`);
    return 2;
  }
  const repo = resolve(values.repo);
  const files = values.files.split(",").map((entry) => entry.trim()).filter((entry) => entry.length > 0);

  let base;
  let head;
  try {
    if (values.range === undefined) {
      head = resolveCommit(repo, "HEAD");
      base = resolveCommit(repo, `${head}^`);
    } else {
      const parts = values.range.split("..");
      const [baseRev, headRev, ...extra] = parts;
      if (baseRev === undefined || headRev === undefined || extra.length > 0 || baseRev.length === 0 || headRev.length === 0) {
        console.error(`assert-red-before: --range must look like base..head, got "${values.range}"`);
        return 2;
      }
      base = resolveCommit(repo, baseRev);
      head = resolveCommit(repo, headRev);
    }
  } catch (error) {
    console.error(`assert-red-before: ${/** @type {Error} */ (error).message}`);
    return 2;
  }

  const scratch = mkdtempSync(join(tmpdir(), "red-before-"));
  try {
    /** @type {import("./assert-red-before.mjs").UnitReport[]} */
    const reports = [];
    if (values.scope === "range") {
      const commits = commitsBetween(repo, base, head);
      const subjects = commits.map((sha) => git(repo, ["log", "-1", "--format=%s", sha]));
      const anyFix = subjects.some(isFixSubject);
      const runtimeWithTests = changesRuntimeWithTests(changedPaths(repo, base, head).present);
      reports.push(await judge(repo, scratch, {
        label: `${base.slice(0, 7)}..${head.slice(0, 7)} (${commits.length} commit(s))`,
        subject: anyFix ? subjects.find(isFixSubject) ?? "" : "no fix commit in range",
        subjectIsFix: values.all || anyFix || runtimeWithTests,
        base,
        head,
      }, { files, timeoutMs }));
    } else {
      for (const sha of commitsBetween(repo, base, head)) {
        const subject = git(repo, ["log", "-1", "--format=%s", sha]);
        const parent = resolveCommit(repo, `${sha}^`);
        reports.push(await judge(repo, scratch, {
          label: sha.slice(0, 7),
          subject,
          subjectIsFix: values.all || isFixSubject(subject) || changesRuntimeWithTests(changedPaths(repo, parent, sha).present),
          base: parent,
          head: sha,
        }, { files, timeoutMs }));
      }
    }
    const violated = reports.filter((report) => report.verdict === "FAIL" || report.verdict === "ERROR");
    print(reports, values.format);
    return violated.length > 0 ? 1 : 0;
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}

/**
 * Print the reports in the requested format.
 * @param {import("./assert-red-before.mjs").UnitReport[]} reports - what was judged.
 * @param {string} format - `text`, `json` or `markdown`.
 * @returns {void}
 */
const print = (reports, format) => {
  if (format === "json") {
    console.log(JSON.stringify(reports, null, 2));
    return;
  }
  if (format === "markdown") {
    console.log("| commit | verdict | test | before | after |");
    console.log("|---|---|---|---|---|");
    for (const report of reports) {
      if (report.results.length === 0) {
        console.log(`| ${report.label} ${report.subject} | ${report.verdict} | — | — | — |`);
        continue;
      }
      for (const entry of report.results) {
        console.log(`| ${report.label} ${report.subject} | ${report.verdict} | ${entry.file} ${entry.verdict} | ${entry.before} | ${entry.after} |`);
      }
    }
    return;
  }
  for (const report of reports) {
    console.log(`${report.label}  ${report.subject}`);
    console.log(`  ${report.subjectIsFix ? "subject: fix or runtime+test change" : "skipped: not a fix or runtime+test change (use --all to judge it)"}`);
    if (report.overlay.length > 0) console.log(`  overlay: ${report.overlay.join(", ")}`);
    for (const entry of report.results) console.log(`  ${entry.verdict.padEnd(12)} ${entry.file}${entry.before.length > 0 ? `  (before: ${entry.before})` : ""}${entry.after.length > 0 ? `  (after: ${entry.after})` : ""}`);
    console.log(`  verdict: ${report.verdict} (${report.catchers} catcher, ${report.results.filter((entry) => entry.verdict === "GREEN-BEFORE").length} green-before, ${report.errors} error)\n`);
  }
};

/**
 * @typedef {object} CandidateReport
 * @property {string} file the test path.
 * @property {"CATCHER" | "GREEN-BEFORE" | "ERROR" | "PENDING"} verdict the outcome.
 * @property {string} before the BASE run's ending.
 * @property {string} after the HEAD run's ending.
 *
 * @typedef {object} UnitReport
 * @property {string} label the commit or range label.
 * @property {string} subject the subject line.
 * @property {boolean} subjectIsFix whether the unit is subject to the rule.
 * @property {string} base the base commit.
 * @property {string} head the head commit.
 * @property {string[]} overlay the test paths overlaid onto BASE.
 * @property {CandidateReport[]} results per-test outcomes.
 * @property {number} catchers how many tests were red before and green after.
 * @property {number} errors how many tests were red on both sides.
 * @property {"PASS" | "FAIL" | "ERROR" | "SKIPPED"} verdict the unit's verdict.
 */

if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  process.exitCode = await main();
}
