/**
 * Regression checks for the repository-hygiene slice of #174: the string-tab
 * escaper the client build uses instead of a global replace, the removed
 * dangling skill link and unrelated lock file, tracked file modes, the Windows
 * mirror's exclusion list, and the coverage gate's path/exclusion matching.
 *
 *   node --test test/hygiene-174.test.mjs
 */
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { cpSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { escapeStringLiteralTabs } from "../scripts/escape-tabs.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(HERE, "..");
const SCRIPTS = join(ROOT, "scripts");
const SCRATCH = join(ROOT, "test", "probe", ".scratch");
mkdirSync(SCRATCH, { recursive: true });

/**
 * Run git in the repository root.
 * @param {string[]} args - git arguments.
 * @returns {string} stdout.
 */
const git = (args) => execFileSync("git", args, { cwd: ROOT, encoding: "utf8" });

/**
 * Evaluate one generated fixture in a fresh function scope.
 * @param {string} code - program ending in a `return` statement.
 * @returns {unknown} the returned value.
 */
const evaluate = (code) => new Function(code)();

test("escapeStringLiteralTabs escapes literal tabs in both quote styles without changing runtime values", () => {
  const source = [
    "function values() {",
    '  const double = "a\tb";',
    "  const single = 'c\td';",
    '  const escapedQuote = "e\\"f\tg";',
    '  const escapedBackslash = "h\\\\ti";',
    "  const continued = \"line\\\nbreak\";",
    "  const template = `rawtext ${'inner\tvalue'} ${1 / 2}`;",
    "  const nested = `${({ key: 'nested\tvalue' }).key}`;",
    "  const regex = /[\"'\\/]+/g;",
    "  const unicode = \"snowman \u2603\t\";",
    '  const after = regex.test(\'"\') ? "p\tq" : "r";',
    "  // quote in comment \" '",
    "  /* block quote ' \" */",
    "  return { double, single, escapedQuote, escapedBackslash, continued, template, nested, after, unicode, regexSource: regex.source };",
    "}",
    "return values();",
  ].join("\n");
  const transformed = escapeStringLiteralTabs(source);
  assert.equal(transformed.includes("\t"), false, "no raw tab survives the escape");
  assert.deepEqual(evaluate(transformed), evaluate(source), "the runtime value is unchanged");
  assert.ok(transformed.includes('"a\\tb"'));
  assert.ok(transformed.includes("'c\\td'"));
  assert.ok(transformed.includes('"e\\"f\\tg"'));
  assert.ok(transformed.includes("'inner\\tvalue'"));
  assert.ok(transformed.includes("'nested\\tvalue'"));
  assert.ok(transformed.includes('"h\\\\ti"'), "an already escaped backslash is untouched");
  assert.equal(escapeStringLiteralTabs(""), "");
});

test("escapeStringLiteralTabs treats regexes and division correctly and handles nested template expressions", () => {
  const source = [
    "function pick() {",
    '  return /["\']/.test("x") ? `outer ${`inner ${"a\tb"}`}` : "no";',
    "}",
    "let count = 4;",
    "const ratio = count++ / 2;",
    "const decremented = count-- - 1;",
    "const negative = -1;",
    "const object = { return: /q\"/ };",
    'const found = object.return.test(\'"\');',
    'const café = "naïve\tvalue";',
    "const escapedTemplate = `escaped \\` and \\${literal}`;",
    "return { picked: pick(), ratio, decremented, negative, found, café, escapedTemplate };",
  ].join("\n");
  const transformed = escapeStringLiteralTabs(source);
  assert.equal(transformed.includes("\t"), false);
  assert.deepEqual(evaluate(transformed), evaluate(source));
  assert.ok(transformed.includes('"a\\tb"'));
  assert.ok(transformed.includes('"naïve\\tvalue"'));
});

test("escapeStringLiteralTabs fails loudly on a raw tab outside an ordinary string literal", () => {
  /** @type {Array<[string, RegExp]>} */
  const cases = [
    ["const x = 1;\n\tconst y = 2;", /raw tab character outside a single- or double-quoted string literal at line 2, column 1/u],
    ["// comment\twith tab\nconst x = 1;", /raw tab character in a line comment/u],
    ["/* comment\twith tab */", /raw tab character in a block comment/u],
    ["const value = `template\twith tab`;", /raw tab character in a template literal/u],
    ["const value = /regex\twith tab/;", /raw tab character in a regular expression literal/u],
    ["const value = `${1\n\t}`;", /raw tab character outside a single- or double-quoted string literal at line 2, column 1/u],
  ];
  for (const [source, expected] of cases) {
    assert.throws(() => escapeStringLiteralTabs(source), expected, JSON.stringify(source));
  }
});

test("escapeStringLiteralTabs refuses unterminated literals and comments", () => {
  /** @type {Array<[string, RegExp]>} */
  const cases = [
    ['const s = "abc', /unterminated string literal/u],
    ["const s = 'abc", /unterminated string literal/u],
    ['const s = "abc\ndef";', /unterminated string literal/u],
    ['const s = "abc\\', /unterminated string literal/u],
    ["const t = `abc", /unterminated template literal/u],
    ["const t = `abc\\", /unterminated template literal/u],
    ["const t = `${1", /unterminated template expression/u],
    ["/* abc", /unterminated block comment/u],
    ["const r = /abc", /unterminated regular expression literal/u],
    ["const r = /abc\ndef/;", /unterminated regular expression literal/u],
    ["const r = /abc\\", /unterminated regular expression literal/u],
  ];
  for (const [source, expected] of cases) {
    assert.throws(() => escapeStringLiteralTabs(source), expected, JSON.stringify(source));
  }
});

test("the committed client bundle has no raw tabs and keeps the escaped entity-table tab", () => {
  const bundle = readFileSync(join(ROOT, "client.js"), "utf8");
  assert.equal(bundle.includes("\t"), false);
  assert.ok(bundle.includes('Tab: "\\t"'));
});

test("the dangling skill link and unrelated skills-lock file are no longer tracked", () => {
  const tracked = git(["ls-files", "--", ".claude/skills/writing-beats", "skills-lock.json"]).trim();
  assert.equal(tracked, "");
});

test("tracked file modes carry their intended executable bits", () => {
  const screenshots = [
    "docs/screenshots/picker.png",
    "docs/screenshots/preview.png",
    "docs/screenshots/sandbox.png",
    "docs/screenshots/terminal.png",
  ];
  const executables = ["scripts/native-rebuild.sh", "test/probe/session-sandbox.sh"];
  const listing = git(["ls-files", "-s", "--", ...screenshots, ...executables]);
  /** @type {Map<string, string>} */
  const modes = new Map();
  for (const line of listing.trim().split("\n")) {
    const [mode, , , path] = line.split(/\s+/u);
    if (mode !== undefined && path !== undefined) modes.set(path, mode);
  }
  for (const path of screenshots) assert.equal(modes.get(path), "100644", path);
  for (const path of executables) assert.equal(modes.get(path), "100755", path);
});

test("the Windows mirror's exclusion list no longer names the removed skills-lock file", () => {
  const sync = readFileSync(join(ROOT, "test/probe/sync-to-windows.sh"), "utf8");
  assert.equal(sync.includes("skills-lock.json"), false);
  assert.match(sync, /^RUNTIME_DEPS=\([^)]*\)/mu, "the runtime dependency list stays intact");
});

const ALLOWLIST_FILE = /** @type {{ modules?: Record<string, unknown> }} */ (
  JSON.parse(readFileSync(join(ROOT, "test/coverage-allowlist.json"), "utf8"))
);
const EXEMPT_MODULES = new Set(
  Object.entries(ALLOWLIST_FILE.modules ?? {})
    .filter(([, entry]) => typeof entry === "string")
    .map(([name]) => name),
);
const MEASURED_MODULES = readdirSync(join(ROOT, "lib"))
  .filter((name) => name.endsWith(".js") && !EXEMPT_MODULES.has(name))
  .sort();

/**
 * One lcov record at a chosen path prefix and line percentage.
 * @param {string} prefix - path prefix before the module basename.
 * @param {string} name - module basename.
 * @param {number} [line] - line coverage percentage.
 * @returns {string} the lcov record.
 */
const lcovRecord = (prefix, name, line = 100) => {
  const found = line === 100 ? 1 : 100;
  const hit = Math.round((found * line) / 100);
  const da = Array.from({ length: found }, (_, index) => `DA:${index + 1},${index < hit ? 1 : 0}`).join("\n");
  return `TN:\nSF:${prefix}${name}\n${da}\nLF:${found}\nLH:${hit}\nend_of_record`;
};

/**
 * Run one coverage-gate process with a fake command writing these records.
 * @param {string[]} records - lcov records.
 * @param {string} [gatePath] - the gate script to run.
 * @param {string} [cwd] - working directory for the gate.
 * @returns {import("node:child_process").SpawnSyncReturns<string>} the result.
 */
const runCoverageGate = (records, gatePath = join(SCRIPTS, "coverage-gate.mjs"), cwd = ROOT) => {
  const payload = `${records.join("\n")}\n`;
  return spawnSync(
    process.execPath,
    [gatePath, "--", process.execPath, "-e", `require("node:fs").writeFileSync(process.env.DSH_COVERAGE_LCOV, ${JSON.stringify(payload)})`],
    {
      cwd,
      encoding: "utf8",
      timeout: 60_000,
      env: { ...process.env, GITHUB_STEP_SUMMARY: "", DSH_COVERAGE_LCOV_OUT: "" },
    },
  );
};

/**
 * Escape a string for literal use in a RegExp.
 * @param {string} text - literal text.
 * @returns {string} escaped text.
 */
const escapeRegExp = (text) => text.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");

test("coverage-gate ignores same-named lcov rows outside lib/", () => {
  const first = MEASURED_MODULES[0];
  assert.ok(first !== undefined, "there is at least one measured module");
  const records = [
    lcovRecord("test/helper/", first),
    ...MEASURED_MODULES.slice(1).map((name) => lcovRecord("lib/", name)),
  ];
  const out = runCoverageGate(records);
  assert.equal(out.status, 1, "a same-named helper outside lib/ must not satisfy the shipped module");
  assert.match(out.stderr, new RegExp(`${escapeRegExp(first)}: not measured`));
});

test("coverage-gate accepts absolute lcov paths inside lib/", () => {
  const prefix = `${join(ROOT, "lib").replace(/\\/gu, "/")}/`;
  const records = MEASURED_MODULES.map((name) => lcovRecord(prefix, name));
  const out = runCoverageGate(records);
  assert.equal(out.status, 0, out.stderr);
  assert.match(out.stdout, /every shipped module is measured or allowlisted/);
});

test("coverage-gate merges duplicate lcov records for one shipped module", () => {
  const first = MEASURED_MODULES[0];
  assert.ok(first !== undefined, "there is at least one measured module");
  const partial = (/** @type {number} */ from, /** @type {number} */ to) => {
    const lines = Array.from({ length: 100 }, (_, index) => `DA:${index + 1},${index + 1 >= from && index + 1 <= to ? 1 : 0}`).join("\n");
    return `TN:\nSF:lib/${first}\n${lines}\nLF:100\nLH:${to - from + 1}\nend_of_record`;
  };
  const records = [
    partial(1, 50),
    partial(51, 100),
    ...MEASURED_MODULES.slice(1).map((name) => lcovRecord("lib/", name)),
  ];
  const out = runCoverageGate(records);
  assert.equal(out.status, 0, out.stderr);
  assert.match(out.stdout, /every shipped module is measured or allowlisted/);
  assert.doesNotMatch(out.stderr, /keeping the first/u, "duplicate records are merged, not discarded");
});

test("coverage-gate merges branch records whose worker block ids differ", () => {
  const first = MEASURED_MODULES[0];
  assert.ok(first !== undefined, "there is at least one measured module");
  const record = (/** @type {number} */ base, /** @type {number} */ hitA, /** @type {number} */ hitB) =>
    `TN:\nSF:lib/${first}\nDA:1,1\nLF:1\nLH:1\nBRDA:10,${base},0,${hitA}\nBRDA:10,${base + 1},0,${hitB}\nBRF:2\nBRH:${hitA + hitB}\nend_of_record`;
  const records = [
    record(1, 1, 0),
    record(9, 0, 1),
    ...MEASURED_MODULES.slice(1).map((name) => lcovRecord("lib/", name)),
  ];
  const out = runCoverageGate(records);
  assert.equal(out.status, 0, out.stderr);
  assert.match(out.stdout, /every shipped module is measured or allowlisted/);
});

test("coverage-gate requires package files to be measured or allowlisted", () => {
  const tmp = mkdtempSync(join(SCRATCH, "coverage-files-"));
  try {
    cpSync(join(ROOT, "scripts"), join(tmp, "scripts"), { recursive: true });
    cpSync(join(ROOT, "lib"), join(tmp, "lib"), { recursive: true });
    mkdirSync(join(tmp, "test"), { recursive: true });
    cpSync(join(ROOT, "test", "coverage-allowlist.json"), join(tmp, "test", "coverage-allowlist.json"));
    const pkg = /** @type {{ files: string[], scripts: Record<string, string> }} */ (JSON.parse(readFileSync(join(ROOT, "package.json"), "utf8")));
    pkg.files.push("scripts/package-only.mjs");
    writeFileSync(join(tmp, "package.json"), JSON.stringify(pkg, null, 2));
    writeFileSync(join(tmp, "scripts", "package-only.mjs"), "export const packageOnly = 1;\n");
    const passing = MEASURED_MODULES.map((name) => lcovRecord("lib/", name));
    const gate = join(tmp, "scripts", "coverage-gate.mjs");
    const out = runCoverageGate(passing, gate, tmp);
    assert.equal(out.status, 1);
    assert.match(out.stderr, /scripts\/package-only\.mjs: shipped JavaScript not measured or allowlisted/u);
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test("coverage-gate checks package.json test:coverage exclusions against the allowlist", () => {
  const tmp = mkdtempSync(join(SCRATCH, "coverage-sync-"));
  try {
    cpSync(join(ROOT, "scripts"), join(tmp, "scripts"), { recursive: true });
    cpSync(join(ROOT, "lib"), join(tmp, "lib"), { recursive: true });
    mkdirSync(join(tmp, "test"), { recursive: true });
    cpSync(join(ROOT, "test", "coverage-allowlist.json"), join(tmp, "test", "coverage-allowlist.json"));
    const pkgText = readFileSync(join(ROOT, "package.json"), "utf8");
    const pkg = /** @type {{ scripts: Record<string, string> }} */ (JSON.parse(pkgText));
    const command = pkg.scripts["test:coverage"];
    assert.ok(command !== undefined);
    const needle = "--test-coverage-exclude='scripts/doctor.mjs' ";
    assert.ok(command.includes(needle), "the fixture can remove the doctor exclusion");
    pkg.scripts["test:coverage"] = command.replace(needle, "");
    writeFileSync(join(tmp, "package.json"), JSON.stringify(pkg, null, 2));
    const passing = MEASURED_MODULES.map((name) => lcovRecord("lib/", name));
    const gate = join(tmp, "scripts", "coverage-gate.mjs");
    const missingReason = runCoverageGate(passing, gate, tmp);
    assert.equal(missingReason.status, 1);
    assert.match(
      missingReason.stderr,
      /scripts\/doctor\.mjs: listed in test\/coverage-allowlist\.json's excludedScripts but package\.json test:coverage does not exclude it/u,
    );

    writeFileSync(join(tmp, "scripts", "extra-excluded.mjs"), "export {};\n");
    pkg.scripts["test:coverage"] = `${command} --test-coverage-exclude='scripts/extra-excluded.mjs'`;
    writeFileSync(join(tmp, "package.json"), JSON.stringify(pkg, null, 2));
    const missingEntry = runCoverageGate(passing, gate, tmp);
    assert.equal(missingEntry.status, 1);
    assert.match(
      missingEntry.stderr,
      /scripts\/extra-excluded\.mjs: excluded from coverage by package\.json test:coverage but missing from test\/coverage-allowlist\.json's excludedScripts reasons/u,
    );
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});
