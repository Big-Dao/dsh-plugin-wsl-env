#!/usr/bin/env node
/**
 * Coverage gate: run the coverage command, then require that every shipped
 * module is accounted for.
 *
 * `node --test`'s coverage is load-based. A module no test imports has no row
 * at all, so the global percentage is computed over whatever happened to run —
 * `lib/git-exec.js` and the three peer-bound rows sat outside the denominator
 * behind a 96.65% headline, and the thresholds could not see them. This gate
 * closes that hole after the command finishes:
 *
 *   1. every `lib/*.js` must appear in the report, or be named in
 *      `test/coverage-allowlist.json` with the reason it cannot be loaded
 *      by the gated suite;
 *   2. every measured module must clear the per-module floors below, unless
 *      it is allowlisted — a string entry is the full exemption, an object
 *      entry (`{ reason, line?, branch?, function? }`) lowers only the named
 *      metrics and leaves the rest policed at the default floors;
 *   3. every allowlist entry must name a module that still exists, and every
 *      `excludedScripts` entry a file that still exists, so the lists cannot
 *      rot into silent exemptions for renamed files.
 *   4. the scripts `excludedScripts` names must match the scripts
 *      `--test-coverage-exclude` actually excludes in package.json's
 *      `test:coverage` command, in both directions.
 *
 * The global thresholds stay on the command line (Node enforces them); this
 * script only adds what a global number cannot express.
 *
 *   node scripts/coverage-gate.mjs -- <command...>
 *
 * The command runs under `scripts/test-watchdog.mjs`, so a wedged test file
 * cannot outlive the watchdog deadline. The command's own failure is passed
 * through unchanged.
 */
import { spawn } from "node:child_process";
import { appendFileSync, copyFileSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import lcovParse from "lcov-parse";

/**
 * Per-module floors. Lines sit above the global floor in package.json; branch
 * and function sit BELOW it on purpose — they exist to catch a module whose
 * own coverage collapsed, which a healthy global average can hide, not to
 * out-tighten the global gate.
 */
const FLOORS = /** @type {const} */ ({ line: 85, branch: 70, function: 60 });

/**
 * Read the lcov report written by Node's `lcov` test reporter and turn each
 * module's hit/found counts into the line, branch and function percentages the
 * gate polices. Parsing lcov itself is delegated to `lcov-parse`.
 *
 * @param {string} path - the temporary lcov file.
 * @param {Set<string>} knownModules - shipped lib/*.js basenames to keep.
 * @param {string} rootDir - repository root used to resolve lcov paths.
 * @param {string} libDirectory - absolute path to the shipped lib/ directory.
 * @returns {Promise<Map<string, { file: string, line: number, branch: number, function: number }>>} rows by module basename.
 */
async function parseReport(path, knownModules, rootDir, libDirectory) {
  /** @type {import("lcov-parse").LcovFile[]} */
  const entries = await new Promise((resolve, reject) => {
    lcovParse(path, (error, data) => {
      if (error) reject(error);
      else resolve(data ?? []);
    });
  });
  /** @type {Map<string, { file: string, lines: Map<number, number>, branches: Map<string, number>, functions: Map<string, number> }>} */
  const merged = new Map();
  /** @param {Map<string, number>} map @param {string} key @param {number} value @returns {void} */
  const raise = (map, key, value) => { map.set(key, Math.max(map.get(key) ?? 0, value)); };
  for (const entry of entries) {
    // lcov records name a path, not necessarily a shipped lib/ module: a
    // same-named test helper or an unrelated directory must not satisfy a
    // module's row. Resolve each record and keep only files inside lib/.
    const resolved = resolve(rootDir, entry.file.replace(/\\/gu, "/"));
    const name = relative(rootDir, resolved).replace(/\\/gu, "/");
    if (!knownModules.has(name)) continue;
    const moduleName = name.startsWith("lib/") ? name.slice(4) : name;
    // Node's test runner can emit one lcov record per test worker for the
    // same shipped module, each carrying only the lines/branches/functions
    // that worker executed. Merge them by identity: taking the first record
    // alone under-reports coverage and fails modules that are in fact covered.
    let acc = merged.get(moduleName);
    if (acc === undefined) {
      acc = { file: entry.file, lines: new Map(), branches: new Map(), functions: new Map() };
      merged.set(moduleName, acc);
    }
    for (const detail of entry.lines.details ?? []) raise(acc.lines, String(detail.line), detail.hit);
    // Node numbers `block` sequentially across the branch points a worker
    // actually reached, so the same branch gets different block ids in
    // different worker records. Identify a branch by its line, its ordinal
    // among that line's blocks and its outcome instead.
    /** @type {Map<number, number[]>} */
    const blocksByLine = new Map();
    for (const detail of entry.branches.details ?? []) {
      const blocks = blocksByLine.get(detail.line) ?? [];
      if (!blocks.includes(detail.block)) blocks.push(detail.block);
      blocksByLine.set(detail.line, blocks);
    }
    for (const blocks of blocksByLine.values()) blocks.sort((a, b) => a - b);
    for (const detail of entry.branches.details ?? []) {
      const ordinal = blocksByLine.get(detail.line)?.indexOf(detail.block) ?? 0;
      raise(acc.branches, `${detail.line}:${ordinal}:${detail.branch}`, typeof detail.taken === "number" ? detail.taken : 0);
    }
    for (const detail of entry.functions.details ?? []) raise(acc.functions, `${detail.name}:${detail.line}`, detail.hit);
  }
  /** @param {Map<string, number>} map @returns {number} percentage of entries hit at least once. */
  const percent = (map) => {
    if (map.size === 0) return 100;
    let hit = 0;
    for (const count of map.values()) if (count > 0) hit += 1;
    return (hit / map.size) * 100;
  };
  /** @type {Map<string, { file: string, line: number, branch: number, function: number }>} */
  const rows = new Map();
  for (const [name, acc] of merged) {
    rows.set(name, {
      file: acc.file,
      line: percent(acc.lines),
      branch: percent(acc.branches),
      function: percent(acc.functions),
    });
  }
  return rows;
}

/**
 * One module's floor violations against its allowlist entry. A string entry
 * is the full exemption it always was (a module the gated suite cannot load
 * at all); an object entry is a scoped exemption — it lowers only the metrics
 * it names, and every metric it omits stays at the default floor, so a
 * partially-covered module keeps being policed on the sides it does cover.
 *
 * @param {{ line: number, branch: number, function: number }} row - the measured module.
 * @param {string | { reason: string, line?: number, branch?: number, function?: number }} entry - the allowlist entry.
 * @returns {string[]} one message per floor violation, empty when the module holds.
 */
function floorViolations(row, entry) {
  if (typeof entry === "string") return [];
  /** @type {Record<string, number>} */
  const floors = { line: entry.line ?? FLOORS.line, branch: entry.branch ?? FLOORS.branch, function: entry.function ?? FLOORS.function };
  /** @type {string[]} */
  const problems = [];
  if (row.line < floors.line) problems.push(`line ${row.line.toFixed(2)}% < ${floors.line}% floor`);
  if (row.branch < floors.branch) problems.push(`branch ${row.branch.toFixed(2)}% < ${floors.branch}% floor`);
  if (row.function < floors.function) problems.push(`function ${row.function.toFixed(2)}% < ${floors.function}% floor`);
  return problems;
}

/**
 * Collect the gate's violations.
 *
 * @param {Map<string, { line: number, branch: number, function: number }>} rows - the measured modules.
 * @param {Set<string>} libs - every shipped module's basename.
 * @param {Map<string, string | { reason: string, line?: number, branch?: number, function?: number }>} allowlist - exempted modules and their entries.
 * @param {Record<string, string>} excludedScripts - the scripts the coverage command's exclude list names, with the reason.
 * @returns {string[]} one message per violation, empty when the gate holds.
 */
function violations(rows, libs, allowlist, excludedScripts, shippedJavaScript = new Set()) {
  /** @type {string[]} */
  const problems = [];
  for (const [name, entry] of allowlist) {
    if (!libs.has(name) && !shippedJavaScript.has(name)) problems.push(`${name}: allowlisted but no shipped JavaScript module — drop the stale entry`);
    else if (typeof entry !== "string" && typeof entry.reason !== "string") problems.push(`${name}: a scoped entry needs a "reason"`);
  }
  for (const name of Object.keys(excludedScripts)) {
    if (!existsSync(join(ROOT, name))) problems.push(`${name}: listed in coverage-allowlist.json's excludedScripts but no such file — drop the stale entry`);
  }
  for (const name of libs) {
    const entry = allowlist.get(name);
    // Only a STRING entry is the full exemption. A scoped (object) entry is
    // still policed — on its own floors — and must be measured at all.
    if (typeof entry === "string") continue;
    const row = rows.get(name);
    if (row === undefined) {
      problems.push(`${name}: not measured — no gated test loads it; add a test, or allowlist it in test/coverage-allowlist.json with the reason`);
      continue;
    }
    for (const problem of floorViolations(row, entry ?? {})) problems.push(`${name}: ${problem}`);
  }
  for (const name of shippedJavaScript) {
    if (name.startsWith("lib/") || name.endsWith(".d.ts")) continue;
    const entry = allowlist.get(name);
    if (typeof entry === "string") continue;
    if (excludedScripts[name] !== undefined) continue;
    const row = rows.get(name);
    if (row === undefined) {
      problems.push(`${name}: shipped JavaScript not measured or allowlisted`);
      continue;
    }
    if (entry !== undefined) {
      for (const problem of floorViolations(row, entry)) problems.push(`${name}: ${problem}`);
    }
  }
  return problems;
}

/**
 * Translate one coverage-exclude glob into a matcher over repo-relative POSIX
 * paths. `**` spans directories and `*` stays within one path segment.
 *
 * @param {string} pattern - one `--test-coverage-exclude` value.
 * @returns {RegExp} the matcher.
 */
function excludePatternRegExp(pattern) {
  const escaped = pattern.replace(/[.+^${}()|[\]\\?]/gu, "\\$&");
  const body = escaped
    .replace(/\*\*\//gu, "\u0000")
    .replace(/\*\*/gu, "\u0001")
    .replace(/\*/gu, "[^/]*")
    .replace(/\u0000/gu, "(?:.*/)?")
    .replace(/\u0001/gu, ".*");
  return new RegExp(`^${body}$`, "u");
}

/**
 * List every file under scripts/ as repo-relative POSIX paths.
 *
 * @param {string} rootDir - repository root.
 * @returns {string[]} script files.
 */
function listScriptFiles(rootDir) {
  /** @type {string[]} */
  const files = [];
  /** @param {string} directory @param {string} prefix @returns {void} */
  const walk = (directory, prefix) => {
    for (const entry of readdirSync(directory, { withFileTypes: true })) {
      const rel = `${prefix}/${entry.name}`;
      if (entry.isDirectory()) walk(join(directory, entry.name), rel);
      else if (entry.isFile()) files.push(rel);
    }
  };
  walk(join(rootDir, "scripts"), "scripts");
  return files;
}

/** Expand the package.json `files` JS/MJS globs into repo-relative POSIX paths. */
function packageJavaScriptFiles(rootDir) {
  const pkg = /** @type {{ files?: string[] }} */ (JSON.parse(readFileSync(join(rootDir, "package.json"), "utf8")));
  /** @type {string[]} */
  const all = [];
  const walk = (directory, prefix) => {
    for (const entry of readdirSync(directory, { withFileTypes: true })) {
      if (entry.name === "node_modules" || entry.name === ".git" || entry.name === ".copilot") continue;
      const rel = prefix.length === 0 ? entry.name : `${prefix}/${entry.name}`;
      const full = join(directory, entry.name);
      if (entry.isDirectory()) walk(full, rel);
      else if (entry.isFile() && /\.(?:js|mjs)$/u.test(entry.name)) all.push(rel);
    }
  };
  walk(rootDir, "");
  const patterns = (pkg.files ?? []).filter((pattern) => /\.(?:js|mjs)(?:$|\/)/u.test(pattern));
  const matches = (pattern, file) => {
    let source = "^";
    for (let index = 0; index < pattern.length; index += 1) {
      const char = pattern[index];
      if (char === "*" && pattern[index + 1] === "*") {
        source += ".*";
        index += 1;
      } else if (char === "*") source += "[^/]*";
      else source += /[.+^${}()|[\]\\]/u.test(char) ? `\\${char}` : char;
    }
    source += "$";
    return new RegExp(source, "u").test(file);
  };
  return all.filter((file) => patterns.some((pattern) => matches(pattern, file))).sort();
}

/**
 * Read the `--test-coverage-exclude` patterns from package.json's
 * `test:coverage` script.
 *
 * @param {string} rootDir - repository root.
 * @returns {string[]} exclude patterns, POSIX-separated.
 */
function packageCoverageExcludes(rootDir) {
  const pkg = /** @type {{ scripts?: Record<string, string> }} */ (JSON.parse(readFileSync(join(rootDir, "package.json"), "utf8")));
  const command = pkg.scripts?.["test:coverage"] ?? "";
  /** @type {string[]} */
  const patterns = [];
  for (const match of command.matchAll(/--test-coverage-exclude(?:=|\s+)(?:'([^']*)'|"([^"]*)"|([^\s'"]+))/gu)) {
    const value = match[1] ?? match[2] ?? match[3];
    if (value !== undefined && value.length > 0) patterns.push(value.replace(/\\/gu, "/"));
  }
  return patterns;
}

/**
 * Compare the scripts package.json's test:coverage command excludes with the
 * allowlist's `excludedScripts` reasons. Both directions are checked: every
 * excluded script needs a reason, every reason must name a script that is
 * actually excluded, and every scripts/ exclusion must match a real file.
 *
 * @param {string[]} scriptFiles - every file under scripts/.
 * @param {string[]} patterns - package.json test:coverage exclude patterns.
 * @param {Record<string, string>} excludedScripts - allowlist reasons.
 * @returns {string[]} mismatch messages, empty when the lists agree.
 */
function exclusionSyncProblems(scriptFiles, patterns, excludedScripts) {
  /** @type {string[]} */
  const problems = [];
  /** @type {Set<string>} */
  const excluded = new Set();
  for (const pattern of patterns) {
    if (!pattern.startsWith("scripts/")) continue;
    const matcher = excludePatternRegExp(pattern);
    const matched = scriptFiles.filter((file) => matcher.test(file));
    if (matched.length === 0) {
      problems.push(`${pattern}: excluded from coverage in package.json test:coverage but matches no script — drop the stale exclusion`);
      continue;
    }
    for (const file of matched) excluded.add(file);
  }
  for (const name of Object.keys(excludedScripts)) {
    if (!excluded.has(name)) problems.push(`${name}: listed in test/coverage-allowlist.json's excludedScripts but package.json test:coverage does not exclude it`);
  }
  for (const name of excluded) {
    if (excludedScripts[name] === undefined) problems.push(`${name}: excluded from coverage by package.json test:coverage but missing from test/coverage-allowlist.json's excludedScripts reasons`);
  }
  return problems;
}

const argv = process.argv.slice(2);
const separator = argv.indexOf("--");
const command = separator === -1 ? argv : argv.slice(separator + 1);
if (command.length === 0) {
  console.error("coverage-gate: no command given; usage: coverage-gate.mjs -- <command...>");
  process.exit(2);
}

const ROOT = dirname(dirname(fileURLToPath(import.meta.url)));
const libDirectory = fileURLToPath(new URL("../lib/", import.meta.url));
// DSH_COVERAGE_ALLOWLIST_PATH is a test seam so release-scripts tests can
// exercise scoped-entry handling with a fixture allowlist even when the real
// allowlist has zero scoped entries.
const allowlistPath = process.env.DSH_COVERAGE_ALLOWLIST_PATH || fileURLToPath(new URL("../test/coverage-allowlist.json", import.meta.url));
const watchdog = fileURLToPath(new URL("./test-watchdog.mjs", import.meta.url));

const allowlistFile = /** @type {{ modules?: Record<string, string | { reason?: string, line?: number, branch?: number, function?: number }>, excludedScripts?: Record<string, string> }} */ (JSON.parse(readFileSync(allowlistPath, "utf8")));
/** @type {Map<string, string | { reason: string, line?: number, branch?: number, function?: number }>} */
const allowlist = new Map(Object.entries(allowlistFile.modules ?? {}));
const excludedScripts = allowlistFile.excludedScripts ?? {};
const libs = new Set(readdirSync(libDirectory).filter((name) => name.endsWith(".js")));
const packageFiles = packageJavaScriptFiles(ROOT);
const shippedJavaScript = new Set(packageFiles);
const scriptFiles = listScriptFiles(ROOT);
const coverageExcludes = packageCoverageExcludes(ROOT);

const lcovPath = join(tmpdir(), `dsh-coverage-${process.pid}-${Date.now()}.lcov`);
const coverageRun = command.includes("--experimental-test-coverage");
const reporterArgs = [
  "--test-reporter=spec", "--test-reporter-destination=stdout",
  "--test-reporter=lcov", `--test-reporter-destination=${lcovPath}`,
];
// Node stops parsing flags at the first positional (the test glob), so the
// reporter destination must ride before it — appending after the glob silently
// runs no lcov reporter.
const testIndex = command.indexOf("--test");
const instrumented = coverageRun && testIndex >= 0
  ? [...command.slice(0, testIndex + 1), ...reporterArgs, ...command.slice(testIndex + 1)]
  : command;
const childArgs = [watchdog, "--", ...instrumented];
const child = spawn(process.execPath, childArgs, {
  stdio: ["ignore", "pipe", "pipe"],
  env: { ...process.env, DSH_COVERAGE_LCOV: lcovPath },
});
child.stdout.setEncoding("utf8");
child.stdout.on("data", (chunk) => process.stdout.write(chunk));
child.stderr.on("data", (chunk) => process.stderr.write(chunk));

child.on("error", (error) => {
  console.error(`coverage-gate: cannot start the coverage command: ${error.message}`);
  process.exit(1);
});

child.on("close", async (code) => {
  try {
    if (code !== 0) {
      // A failed coverage command (global threshold, wedged file, test failure)
      // is already the verdict; do not bury it under a gate message.
      process.exitCode = code ?? 1;
      return;
    }
    /** @type {Map<string, { line: number, branch: number, function: number }>} */
    let rows = new Map();
    if (existsSync(lcovPath) && readFileSync(lcovPath, "utf8").trim().length > 0) {
      try {
        const knownModules = new Set([...libs].map((name) => `lib/${name}`));
        for (const name of packageFiles) knownModules.add(name);
        rows = await parseReport(lcovPath, knownModules, ROOT, libDirectory);
      } catch (error) {
        const detail = error instanceof Error ? error.message : String(error);
        console.error(`coverage-gate: cannot read the lcov report: ${detail}`);
        process.exitCode = 1;
        return;
      }
    }
    if (rows.size === 0) {
      console.error("coverage-gate: no coverage rows found in the command's output");
      process.exitCode = 1;
      return;
    }
    const problems = [
      ...violations(rows, libs, allowlist, excludedScripts, shippedJavaScript),
      ...exclusionSyncProblems(scriptFiles, coverageExcludes, excludedScripts),
    ];
    console.log(
      `coverage-gate: ${rows.size} of ${libs.size} shipped module(s) measured, ${[...allowlist.values()].filter((entry) => typeof entry === "string").length} allowlisted ` +
        `(floors ${FLOORS.line}/${FLOORS.branch}/${FLOORS.function})`,
    );
    // On CI, the per-module table belongs on the run page, not just in the logs.
    const summaryPath = process.env.GITHUB_STEP_SUMMARY;
    if (summaryPath !== undefined && summaryPath.length > 0) {
      const table = ["| module | lines % | branches % | functions % |", "|---|---|---|---|"];
      for (const [name, row] of [...rows.entries()].sort()) {
        table.push(`| ${name} | ${row.line.toFixed(2)} | ${row.branch.toFixed(2)} | ${row.function.toFixed(2)} |`);
      }
      const verdict = problems.length === 0 ? "all floors met" : `violations: ${problems.join("; ")}`;
      // Appended: an earlier step already wrote its part of the run page.
      appendFileSync(summaryPath, `${table.join("\n")}\n\n${verdict}\n`);
    }
    if (problems.length > 0) {
      console.error("coverage-gate: FAIL");
      for (const problem of problems) console.error(`  ${problem}`);
      process.exitCode = 1;
      return;
    }
    console.log("coverage-gate: every shipped module is measured or allowlisted, and every measured module clears the floors");
  } finally {
    const evidencePath = process.env.DSH_COVERAGE_LCOV_OUT?.trim();
    if (evidencePath !== undefined && evidencePath.length > 0 && existsSync(lcovPath)) {
      try {
        mkdirSync(dirname(evidencePath), { recursive: true });
        copyFileSync(lcovPath, evidencePath);
      } catch (error) {
        const detail = error instanceof Error ? error.message : String(error);
        console.error(`coverage-gate: cannot preserve lcov evidence at ${evidencePath}: ${detail}`);
        process.exitCode = 1;
      }
    }
    rmSync(lcovPath, { force: true });
  }
});
