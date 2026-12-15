/**
 * The static reachability the peer gates share (`scripts/peer-graph.mjs`).
 *
 * The 2026-12-15 outage slipped past a layering check that only matched
 * `import … from` on a module's own lines. These checks pin what the shared
 * analyser must see so that blind spot cannot come back: a re-export is an
 * edge, a chain is followed, `import type` and comment text are not edges,
 * and an inline `type` specifier inside a value import keeps the edge.
 *
 *   node --test test/peer-graph.test.mjs
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import { barePackageName, peerReachable, resolveRelative, staticModuleSpecifiers, walk } from "../scripts/peer-graph.mjs";

test("a re-export facade is peer-bound through the module it re-exports", () => {
  const sources = new Map([
    ["src/shell.ts", 'export { WslShellExecutor as default } from "./wsl-shell.js";'],
    ["src/wsl-shell.ts", 'import z from "@deepseek-ai/schemastery";'],
    ["src/core.ts", 'export const x = 1;'],
  ]);
  /** @param {string} file @returns {string | undefined} */
  const read = (file) => sources.get(file.endsWith(".js") ? file.replace(/\.js$/u, ".ts") : file);
  const bound = peerReachable(["src/shell.ts", "src/core.ts"], read, (pkg) => pkg.startsWith("@deepseek-ai/"));
  assert.deepEqual([...bound], ["src/shell.ts"]);
});

test("a borrowed helper from a provider module binds the borrower", () => {
  const sources = new Map([
    ["src/a.js", 'import { digest } from "./b.js";\nimport { tiny } from "./tiny.js";'],
    ["src/b.js", 'export { digest } from "./tool.js";'],
    ["src/tool.js", 'import { defineTool } from "@deepseek-ai/dsh-tools";'],
    ["src/tiny.js", "export const tiny = 1;"],
  ]);
  /** @param {string} file @returns {string | undefined} */
  const read = (file) => sources.get(file);
  const bound = peerReachable(["src/a.js"], read, (pkg) => pkg.startsWith("@deepseek-ai/"));
  assert.equal(bound.has("src/a.js"), true);
});

test("import type and comment text are not edges; an inline type specifier keeps one", () => {
  const text = [
    'import type {Ctx} from "@deepseek-ai/dsh-cordis";',
    '// import x from "@deepseek-ai/nope";',
    '/* export { y } from "@deepseek-ai/also-nope"; */',
    'import { run, type Options } from "@deepseek-ai/dsh-tools";',
    'export type { Foo } from "./types.js";',
  ].join("\n");
  assert.deepEqual(staticModuleSpecifiers(text), ["@deepseek-ai/dsh-tools"]);
});

test("walk follows relative edges, reports bare specifiers and missing files", () => {
  const sources = new Map([
    ["lib/a.js", 'import fs from "node:fs";\nimport yaml from "yaml";\nexport * from "./b.js";\nimport "./gone.js";'],
    ["lib/b.js", 'import semver from "semver";'],
  ]);
  /** @type {Array<[string, string]>} */
  const bare = [];
  const { seen, missing } = walk(["lib/a.js"], (file) => sources.get(file), (file, spec) => bare.push([file, spec]));
  assert.deepEqual([...seen], ["lib/a.js", "lib/b.js", "lib/gone.js"]);
  assert.deepEqual(missing, ["lib/gone.js"]);
  assert.deepEqual(bare, [["lib/a.js", "yaml"], ["lib/b.js", "semver"]]);
});

test("bare package names and relative resolution", () => {
  assert.equal(barePackageName("@deepseek-ai/dsh-tools"), "@deepseek-ai/dsh-tools");
  assert.equal(barePackageName("@deepseek-ai/dsh-tools/sub"), "@deepseek-ai/dsh-tools");
  assert.equal(barePackageName("yaml"), "yaml");
  assert.equal(barePackageName("yaml/lib/index.js"), "yaml");
  assert.equal(resolveRelative("src/a/x.ts", "../y.js"), "src/y.js");
  assert.equal(resolveRelative("scripts/doctor.mjs", "./doctor/x.mjs"), "scripts/doctor/x.mjs");
});
