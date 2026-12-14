/**
 * Regression checks for the TypeScript-AST reader in `test/syntax.mjs`:
 * schemastery surface scans must ignore lookalike code inside comments,
 * strings and regexes while still finding real static and chained calls.
 *
 *   node --test test/syntax-ast.test.mjs
 */
import assert from "node:assert/strict";
import test from "node:test";
import ts from "typescript";
import { schemasteryUsage } from "./syntax.mjs";

/**
 * Parse one JavaScript snippet and collect its schemastery members.
 * @param {string} code - the JavaScript source.
 * @returns {{ staticMembers: string[], chains: string[][] }} extracted references.
 */
const usage = (code) => schemasteryUsage(ts.createSourceFile("fixture.js", code, ts.ScriptTarget.Latest, true, ts.ScriptKind.JS));

test("comments, strings and regex decoys are not schemastery calls", () => {
  const found = usage([
    "// z.enum(['x'])",
    "/* z.number().int() */",
    "const text = \"z.bad().worse()\";",
    "const template = `z.alsoBad()`;",
    "const pattern = /z\\.nope\\(\\)/;",
    "const real = z.string().min(1);",
    "const indirect = other.z.enum(['x']);",
    "const optional = z?.boolean;",
    "const computed = z['array'];",
  ].join("\n"));
  assert.deepEqual(found.staticMembers, ["string"]);
  assert.deepEqual(found.chains, [["min"]]);
  assert.equal(found.staticMembers.includes("enum"), false, "other.z.enum is not a z static");
  assert.equal(found.staticMembers.includes("boolean"), false, "optional access is not counted");
  assert.equal(found.staticMembers.includes("array"), false, "element access is not counted");
});

test("nested calls, template arguments and chains all resolve through the AST", () => {
  const found = usage([
    "const schema = z.object({",
    "  name: z.string().min(1).default('x'),",
    "  count: z.number().default(2),",
    "  kind: z.union([z.const('a'), z.const('b')]).describe(`choice ${1}`),",
    "});",
    "const outer = z.array(z.string()).min(1);",
    "z.object({}).default({});",
  ].join("\n"));
  assert.deepEqual([...new Set(found.staticMembers)].sort(), ["array", "const", "number", "object", "string", "union"]);
  assert.deepEqual(
    found.chains.map((chain) => [...chain]).sort(),
    [["default"], ["default"], ["describe"], ["min"], ["min", "default"]],
  );
  assert.equal(found.staticMembers.includes("describe"), false, "chained instance members stay out of the static list");
});
