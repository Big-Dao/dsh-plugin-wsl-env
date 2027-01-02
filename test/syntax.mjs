/**
 * Parse-check every shipped module with `node --check`, and check the
 * schemastery surface the modules call — the static members and the members
 * chained onto a factory's instance — against the surface the pinned peer has.
 *
 * The unit tests cover `lib/index.js`'s guard chain directly since the DSH
 * peers landed in devDependencies (test/provider.test.mjs). Still syntax-only
 * here: `lib/picker.js`, `lib/auto-preset.js` and `lib/shell-env.js`, which
 * also import DSH peers,
 * so importing them throws `ERR_MODULE_NOT_FOUND` before any assertion runs. That
 * leaves a real gap — the five rounds of misdiagnosis recorded in the archived record's §15.4
 * (docs/archive/engineering-record.zh.md)
 * were caused by a bad insertion into `lib/shell.js`'s import graph, and the only
 * symptom was a `never started` from a *different* layer.
 *
 * This closes the syntax half of that gap. It does NOT evaluate the module, so a
 * temporal-dead-zone `ReferenceError` of that §15.4 kind still slips through:
 * running the probe or the app remains the only way to catch evaluation errors.
 *
 * One evaluation error is worth catching statically because it is silent and it
 * takes down exactly the rows that load `lib/index.js` — the preset's `wsl-shell`
 * and `wsl-fs`. A Config schema is a class field, so a member the peer does not
 * publish is called while the module is still being imported; the loader logs the
 * `TypeError` and leaves the row with no fiber, which the preset audit reports as
 * `never started`, naming neither the member nor the file. `z.enum([...])` in
 * `WslFileSystem.Config` did exactly that: the pinned schemastery publishes no
 * `enum`, and the Desktop app reported those two rows and nothing else. The list
 * below is that peer's own surface, read from `@deepseek-ai/schemastery` 3.19.0
 * (the version every `@deepseek-ai/dsh-*` peer pins as `~3.19.0`):
 *
 *     ValidationError any array arrayBuffer bitset boolean const date dict
 *     extend from function intersect is lazy natural never number object
 *     percent regExp resolve string transform tuple union
 *
 * The static list is only half the surface. A chain member is called on the
 * INSTANCE a factory returns — `z.natural().min(1)` — and the same import-time
 * TypeError applies there: the `watchMaxDepth` key of the M10 fix called
 * `z.number().int()` in `WslFileSystem.Config`, the pinned schemastery has no
 * `int` on any schema instance (`z.natural()` is the pinned spelling of
 * "integer >= 0"), and the Desktop app again reported `wsl-shell` and `wsl-fs`
 * and nothing else. The second list is that peer's instance prototype — every
 * factory's instance shares it — read from the same 3.19.0:
 *
 *     collapse comment default deprecated description disabled experimental
 *     extra hidden i18n link loose max min pattern push required role set
 *     simplify step toJSON toString volatile
 *
 * Both halves are read from the TypeScript compiler's AST, so nested call
 * arguments, string literals, template interpolations, and comments cannot end
 * a chain early, splice two statements into one, or be mistaken for a call.
 *
 *   node test/syntax.mjs
 */
import { execFile } from "node:child_process";
import { readFileSync, readdirSync } from "node:fs";
import { availableParallelism } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";

const HERE = dirname(fileURLToPath(import.meta.url));
const LIB = join(HERE, "..", "lib");

/** Members the pinned schemastery publishes; see the module doc for provenance. */
const SCHEMASTERY_SURFACE = new Set([
  "ValidationError",
  "any",
  "array",
  "arrayBuffer",
  "bitset",
  "boolean",
  "const",
  "date",
  "dict",
  "extend",
  "from",
  "function",
  "intersect",
  "is",
  "lazy",
  "natural",
  "never",
  "number",
  "object",
  "percent",
  "regExp",
  "resolve",
  "string",
  "transform",
  "tuple",
  "union",
]);

/**
 * Members every schemastery instance publishes — the chain half of the surface;
 * see the module doc for provenance. Every factory's instance shares one
 * prototype, so one list serves `z.number().min(0)` and `z.natural().max(4)`
 * alike; a member absent here fails at import exactly like an absent static.
 */
const SCHEMASTERY_INSTANCE_SURFACE = new Set([
  "collapse",
  "comment",
  "default",
  "deprecated",
  "description",
  "disabled",
  "experimental",
  "extra",
  "hidden",
  "i18n",
  "link",
  "loose",
  "max",
  "min",
  "pattern",
  "push",
  "required",
  "role",
  "set",
  "simplify",
  "step",
  "toJSON",
  "toString",
  "volatile",
]);

const modules = readdirSync(LIB)
  .filter((name) => name.endsWith(".js"))
  .sort();

/**
 * Parse one built module so comments, strings, nested calls and template
 * interpolations are interpreted by the TypeScript parser instead of text
 * scanning.
 * @param {string} name - the module's file name under `lib/`.
 * @returns {ts.SourceFile} its parsed JavaScript AST.
 */
function sourceFileOf(name) {
  const text = readFileSync(join(LIB, name), "utf8");
  return ts.createSourceFile(name, text, ts.ScriptTarget.Latest, true, ts.ScriptKind.JS);
}

/**
 * Collect every schemastery reference in one module: each `z.<member>` access
 * (calls and bare references) and each chain of called instance members after
 * a `z.<factory>(...)` call, as one flat list per match site
 * (`z.natural().min(1).default(1)` reads `["min", "default"]`).
 * @param {ts.SourceFile} sourceFile - the module's parsed AST.
 * @returns {{ staticMembers: string[], chains: string[][] }} source-order references.
 */
export function schemasteryUsage(sourceFile) {
  /** @type {string[]} */
  const staticMembers = [];
  /** @type {string[][]} */
  const chains = [];
  /** @param {ts.Node} node - current traversal node. */
  const visit = (node) => {
    if (
      ts.isPropertyAccessExpression(node)
      && node.questionDotToken === undefined
      && ts.isIdentifier(node.expression)
      && node.expression.text === "z"
    ) {
      staticMembers.push(node.name.text);
    }
    if (
      ts.isCallExpression(node)
      && node.questionDotToken === undefined
      && ts.isPropertyAccessExpression(node.expression)
      && node.expression.questionDotToken === undefined
      && ts.isIdentifier(node.expression.expression)
      && node.expression.expression.text === "z"
    ) {
      /** @type {string[]} */
      const chain = [];
      /** @type {ts.Expression} */
      let current = node;
      for (;;) {
        const access = current.parent;
        if (!ts.isPropertyAccessExpression(access) || access.expression !== current || access.questionDotToken !== undefined) break;
        const call = access.parent;
        if (!ts.isCallExpression(call) || call.expression !== access || call.questionDotToken !== undefined) break;
        chain.push(access.name.text);
        current = call;
      }
      if (chain.length > 0) chains.push(chain);
    }
    ts.forEachChild(node, visit);
  };
  visit(sourceFile);
  return { staticMembers, chains };
}

/**
 * Run `node --check` across target files on a bounded worker pool, reporting
 * results in input order so logs stay deterministic. Exported for unit tests.
 * @param {Array<{ label: string, file: string }>} targets - files to parse-check.
 * @param {number} concurrency - max concurrent `node --check` child processes.
 * @returns {Promise<Array<{ label: string, ok: boolean, detail: string }>>}
 */
export function checkParseTargets(targets, concurrency) {
  /** @type {Array<{ label: string, ok: boolean, detail: string }>} */
  const results = new Array(targets.length);
  let next = 0;
  const limit = Math.max(1, Math.min(targets.length, Math.floor(concurrency) || 1));
  /** @returns {Promise<void>} */
  const worker = async () => {
    while (next < targets.length) {
      const index = next;
      next += 1;
      const target = targets[index];
      if (target === undefined) continue;
      results[index] = await new Promise((resolve) => {
        execFile(process.execPath, ["--check", target.file], { windowsHide: true }, (error, _stdout, stderr) => {
          if (error === null) {
            resolve({ label: target.label, ok: true, detail: "" });
            return;
          }
          const raw = stderr || (/** @type {{ stderr?: unknown }} */ (error)).stderr || (/** @type {Error} */ (error)).message;
          const detail = String(raw ?? "").trim().split("\n").slice(0, 6).join("\n      ");
          resolve({ label: target.label, ok: false, detail });
        });
      });
    }
  };
  return Promise.all(Array.from({ length: limit }, () => worker())).then(() => results);
}

async function main() {
const concurrency = Math.min(8, Math.max(1, availableParallelism()));
const libTargets = modules.map((name) => ({ label: `lib/${name}`, file: join(LIB, name) }));
const libResults = await checkParseTargets(libTargets, concurrency);
let failed = 0;
for (const r of libResults) {
  if (r.ok) {
    console.log(`PASS  ${r.label} parses`);
  } else {
    failed += 1;
    console.log(`FAIL  ${r.label}\n      ${r.detail}`);
  }
}

console.log(`\n${modules.length - failed}/${modules.length} modules parse`);

// The web client half is the one shipped module outside `lib/` (it is written by
// hand and served as-is by the loader), so the same parse gate covers it: a
// syntax error there takes the whole client module down, including the surfaces
// that used to work.
const [clientResult] = await checkParseTargets([{ label: "client.js", file: join(HERE, "..", "client.js") }], 1);
if (clientResult && clientResult.ok) {
  console.log("PASS  client.js parses");
} else {
  failed += 1;
  const detail = clientResult ? clientResult.detail : "no result";
  console.log(`FAIL  client.js\n      ${detail}`);
}

/** @type {Map<string, string[]>} */
const members = new Map();
/** @type {Map<string, string[]>} */
const chainedFiles = new Map();
for (const name of modules) {
  const usage = schemasteryUsage(sourceFileOf(name));
  for (const member of usage.staticMembers) {
    const callers = members.get(member) ?? [];
    if (!callers.includes(name)) callers.push(name);
    members.set(member, callers);
  }
  for (const chain of usage.chains) {
    for (const member of chain) {
      const callers = chainedFiles.get(member) ?? [];
      if (!callers.includes(name)) callers.push(name);
      chainedFiles.set(member, callers);
    }
  }
}

const unknown = [...members].filter(([member]) => !SCHEMASTERY_SURFACE.has(member));
for (const [member, files] of unknown) {
  failed += 1;
  console.log(`FAIL  z.${member} is not on the pinned schemastery surface\n      called from ${files.map((name) => `lib/${name}`).join(", ")}`);
}

const called = [...members.keys()].sort();
console.log(`\n${unknown.length === 0 ? "PASS" : "FAIL"}  schemastery members used: ${called.join(", ")}`);
console.log(`${called.length - unknown.length}/${called.length} members exist on the pinned peer`);

const chainUnknown = [...chainedFiles].filter(([member]) => !SCHEMASTERY_INSTANCE_SURFACE.has(member));
for (const [member, files] of chainUnknown) {
  failed += 1;
  console.log(`FAIL  .${member}() is not on the pinned schemastery instance surface\n      called from ${files.map((name) => `lib/${name}`).join(", ")}`);
}

const chained = [...chainedFiles.keys()].sort();
console.log(`\n${chainUnknown.length === 0 ? "PASS" : "FAIL"}  chained members used: ${chained.join(", ")}`);
console.log(`${chained.length - chainUnknown.length}/${chained.length} chained members exist on the pinned peer`);
if (failed > 0) process.exitCode = 1;
}

if (process.argv[1] !== undefined && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  await main();
}
