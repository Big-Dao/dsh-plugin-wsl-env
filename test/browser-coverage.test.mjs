/**
 * Unit tests for the Chromium client-coverage mapper and floor checks.
 *
 *   node --test test/browser-coverage.test.mjs
 */
import assert from "node:assert/strict";
import test from "node:test";
import { createClientCoverage, decodeMappings, readInlineSourceMap, summarizeClientCoverage } from "./browser/coverage.mjs";

function fixtureBundle() {
  const map = {
    version: 3,
    sources: ["client/a.js", "node_modules/dep.js"],
    sourcesContent: ["line0;\nline1;\nline2;\n", "dep0;\n"],
    names: [],
    mappings: "AAAA;AACA;AACA",
  };
  const encoded = Buffer.from(JSON.stringify(map)).toString("base64");
  return `line0;\nline1;\nline2;\n//# sourceMappingURL=data:application/json;base64,${encoded}`;
}

test("decodes source-map mappings with generated line numbers", () => {
  const map = readInlineSourceMap(fixtureBundle());
  const decoded = decodeMappings(map.mappings, map.sources);
  assert.equal(decoded.length, 3);
  assert.deepEqual(decoded[0]?.[0], { genLine: 0, genCol: 0, source: "client/a.js", originalLine: 0 });
  assert.deepEqual(decoded[1]?.[0], { genLine: 1, genCol: 0, source: "client/a.js", originalLine: 1 });
  assert.deepEqual(decoded[2]?.[0], { genLine: 2, genCol: 0, source: "client/a.js", originalLine: 2 });
  assert.throws(() => readInlineSourceMap("const x = 1;"), /no inline source map/u);
});

test("folds nested V8 ranges so an uncovered branch does not inherit its function's hit", () => {
  const bundle = fixtureBundle();
  const coverage = createClientCoverage(bundle);
  const line1 = bundle.indexOf("line1");
  const line2 = bundle.indexOf("line2");
  coverage.add([{
    url: "http://127.0.0.1/bundle.js",
    functions: [{
      functionName: "",
      isBlockCoverage: true,
      ranges: [
        { startOffset: 0, endOffset: bundle.length, count: 1 },
        { startOffset: line1, endOffset: line2, count: 0 },
      ],
    }],
  }]);
  const rows = coverage.report();
  const client = rows.find((row) => row.file === "client/a.js");
  assert.ok(client !== undefined);
  assert.deepEqual(
    { linesCovered: client.linesCovered, linesTotal: client.linesTotal, functionsCovered: client.functionsCovered, functionsTotal: client.functionsTotal },
    { linesCovered: 2, linesTotal: 3, functionsCovered: 1, functionsTotal: 1 },
  );
  assert.ok(!rows.some((row) => row.file.includes("node_modules")));
});

test("client coverage floors report overall and per-file regressions", () => {
  const floors = { line: 90, function: 80, files: { "client/a.js": { line: 100, function: 100 } } };
  const passing = summarizeClientCoverage([
    { file: "client/a.js", linesTotal: 10, linesCovered: 10, functionsTotal: 2, functionsCovered: 2 },
  ], floors);
  assert.deepEqual(passing.violations, []);
  assert.match(passing.text, /lines 100\.0% \(10\/10\), functions 100\.0% \(2\/2\)/u);
  const failing = summarizeClientCoverage([
    { file: "client/a.js", linesTotal: 10, linesCovered: 9, functionsTotal: 2, functionsCovered: 1 },
    { file: "client/b.js", linesTotal: 10, linesCovered: 8, functionsTotal: 2, functionsCovered: 1 },
  ], floors);
  assert.deepEqual(failing.violations, [
    "client/a.js: lines 90.0% < 100%",
    "client/a.js: functions 50.0% < 100%",
    "client/b.js: lines 80.0% < 90%",
    "client/b.js: functions 50.0% < 80%",
    "client total: lines 85.0% < 90%",
    "client total: functions 50.0% < 80%",
  ]);
});
