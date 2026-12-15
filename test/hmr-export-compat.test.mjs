/**
 * Live-upgrade export compatibility guard.
 *
 * During an HMR plugin update, an active WSL session can keep the previous
 * release's modules in Node's ESM cache. A reloaded module that imports a
 * named export added to one of those old modules then fails to link with
 * `does not provide an export named ...`; the affected rows enter FAILED,
 * and the host rolls the update back. This happened on 0.36.0 -> 0.37.0
 * for `writable-roots.js` and `sandbox-route.js`.
 *
 * The fixture records the runtime export surface of the pre-fix release
 * (v0.36.0). Every named import or value re-export in `src/` that resolves
 * to a module present in that baseline must already exist there. New APIs
 * belong in a new module file, not in a new export of an old module that
 * the previous release loaded.
 *
 * Regenerate the fixture only when raising the upgrade floor to a newer
 * release; the generator reads `lib/*.js` from the git tag the same way this
 * test reads `src/*.ts`.
 *
 *   node test/hmr-export-compat.test.mjs
 */
import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { dirname, join, posix, resolve } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import ts from "typescript";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const SRC = join(ROOT, "src");
/** @type {Record<string, string[]>} */
const baseline = JSON.parse(readFileSync(join(ROOT, "test/fixtures/hmr-exports-v0.36.0.json"), "utf8"));

/**
 * Names a module specifier asks the target module to provide at link time.
 * Type-only bindings are erased and do not participate in ESM linking.
 * @param {string} fileName - absolute path of the importing source file.
 * @param {string} text - the source text.
 * @returns {Array<{ module: string, name: string }>} imported names from baseline modules.
 */
function runtimeImports(fileName, text) {
  const relative = fileName.slice(SRC.length + 1).replaceAll("\\", "/");
  const source = ts.createSourceFile(fileName, text, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
  /** @type {Array<{ module: string, name: string }>} */
  const found = [];
  /**
   * Record one named binding if its module existed in the baseline.
   * @param {ts.Expression | undefined} specifier - the module specifier.
   * @param {string} name - the name requested from the module.
   */
  const record = (specifier, name) => {
    if (specifier === undefined || !ts.isStringLiteral(specifier) || !specifier.text.startsWith(".")) return;
    const resolved = posix.normalize(posix.join(posix.dirname(relative), specifier.text));
    if (!resolved.startsWith("src/")) return;
    const module = resolved.slice("src/".length);
    if (baseline[module] === undefined) return;
    found.push({ module, name });
  };
  /**
   * Visit one import or re-export declaration.
   * @param {ts.Node} node - the AST node.
   */
  const visit = (node) => {
    if (ts.isImportDeclaration(node) && node.importClause !== undefined && !node.importClause.isTypeOnly) {
      const bindings = node.importClause.namedBindings;
      if (bindings !== undefined && ts.isNamedImports(bindings)) {
        for (const element of bindings.elements) {
          if (element.isTypeOnly) continue;
          record(node.moduleSpecifier, (element.propertyName ?? element.name).text);
        }
      } else if (node.importClause.name !== undefined) {
        record(node.moduleSpecifier, "default");
      }
    }
    if (ts.isExportDeclaration(node) && !node.isTypeOnly && node.moduleSpecifier !== undefined && node.exportClause !== undefined && ts.isNamedExports(node.exportClause)) {
      for (const element of node.exportClause.elements) {
        if (element.isTypeOnly) continue;
        record(node.moduleSpecifier, (element.propertyName ?? element.name).text);
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  return found;
}

test("source imports from baseline modules only use exports that release already had", () => {
  const violations = [];
  for (const file of readdirSync(SRC).filter((entry) => entry.endsWith(".ts"))) {
    const full = join(SRC, file);
    for (const { module, name } of runtimeImports(full, readFileSync(full, "utf8"))) {
      const exported = baseline[module];
      if (exported !== undefined && !exported.includes(name)) violations.push(`src/${file} imports ${name} from ./${module}, which v0.36.0 did not export`);
    }
  }
  assert.deepEqual(violations, [], [
    "A live upgrade can retain the previous release's copy of an old module and fail to link new imports from it.",
    "Move the new API to a new module file instead of adding its export to an existing module.",
    ...violations,
  ].join("\n"));
});

test("the 0.37.0 regression would be rejected by this guard", () => {
  const oldWritableRoots = baseline["writable-roots.js"] ?? [];
  const oldSandboxRoute = baseline["sandbox-route.js"] ?? [];
  assert.ok(!oldWritableRoots.includes("registerConfiguredWritableRoots"));
  assert.ok(!oldWritableRoots.includes("configuredWritableRootsForDistro"));
  assert.ok(!oldSandboxRoute.includes("markSandboxProfileDistro"));
});
