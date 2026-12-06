/**
 * Enforce TypeScript hygiene rules that prose instructions alone cannot guarantee:
 *
 *   1. No explicit `any` type nodes (`ts.SyntaxKind.AnyKeyword`) in `src/*.ts`.
 *   2. No non-null assertions (`ts.SyntaxKind.NonNullExpression`, `!`) in `src/*.ts`.
 *   3. No JSDoc `@type` annotations in `.ts` files (use TypeScript types or `as`).
 *   4. No `@ts-ignore` or `@ts-nocheck`.
 *   5. `@ts-expect-error` is permitted ONLY in allowlisted files documenting an
 *      upstream interface seam, and EVERY occurrence must include a same-line reason.
 *
 *   node scripts/lint-ts-rules.mjs
 */
import { readdirSync, readFileSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(HERE, "..");

/** Files explicitly allowed to contain `@ts-expect-error` (must stay bidirectional). */
export const ALLOWED_TS_EXPECT_ERROR = new Set([
  "src/wsl-shell.ts", // LocalBashExecutor.spawnSpec upstream private seam (docs/UPSTREAM-SPAWN-SEAM.md)
]);

/**
 * Lint one TypeScript source string against repository TS hygiene rules.
 *
 * @param {string} relPath - repo-relative POSIX path (e.g. `src/foo.ts`).
 * @param {string} text - source file contents.
 * @param {Set<string>} [allowedExpectError] - allowlist for `@ts-expect-error`.
 * @returns {{ violations: string[], hasTsExpectError: boolean }}
 */
export function lintTypeScriptSource(relPath, text, allowedExpectError = ALLOWED_TS_EXPECT_ERROR) {
  /** @type {string[]} */
  const violations = [];
  const sourceFile = ts.createSourceFile(relPath, text, ts.ScriptTarget.ES2023, true);

  /** @param {ts.Node} node */
  const visit = (node) => {
    if (node.kind === ts.SyntaxKind.AnyKeyword) {
      const { line } = sourceFile.getLineAndCharacterOfPosition(node.getStart(sourceFile));
      violations.push(`${relPath}:${line + 1}: explicit \`any\` type is forbidden`);
    } else if (node.kind === ts.SyntaxKind.NonNullExpression) {
      const { line } = sourceFile.getLineAndCharacterOfPosition(node.getStart(sourceFile));
      violations.push(`${relPath}:${line + 1}: non-null assertion \`!\` is forbidden`);
    }
    ts.forEachChild(node, visit);
  };
  visit(sourceFile);

  let hasTsExpectError = false;
  const lines = text.split("\n");
  lines.forEach((line, index) => {
    const lineNo = index + 1;
    if (/\/\*\*[^\n]*@type\b|^\s*\*?\s*@type\b/u.test(line)) {
      violations.push(`${relPath}:${lineNo}: JSDoc \`@type\` in .ts is forbidden (use TypeScript annotations or \`as\`)`);
    }
    if (/\/\/\s*@ts-(ignore|nocheck)\b|\/\*\s*@ts-(ignore|nocheck)\b/u.test(line)) {
      violations.push(`${relPath}:${lineNo}: \`@ts-ignore\` / \`@ts-nocheck\` is forbidden`);
    }
    const expectMatch = /(?:\/\/|\/\*)\s*@ts-expect-error(.*)$/u.exec(line);
    if (expectMatch !== null) {
      hasTsExpectError = true;
      if (!allowedExpectError.has(relPath)) {
        violations.push(`${relPath}:${lineNo}: \`@ts-expect-error\` is only allowed in documented upstream-seam allowlist files`);
      } else {
        const rest = (expectMatch[1] ?? "").replace(/\*\/.*$/u, "").replace(/^[\s:—-]+/u, "").trim();
        if (rest.length < 4) {
          violations.push(`${relPath}:${lineNo}: \`@ts-expect-error\` must include an explanatory reason on the same line`);
        }
      }
    }
  });

  return { violations, hasTsExpectError };
}

/**
 * Lint all `.ts` files under `srcDir` and verify the `@ts-expect-error` allowlist is tight.
 *
 * @param {string} [rootDir] - repository root path.
 * @param {Set<string>} [allowedExpectError] - allowlist for `@ts-expect-error`.
 * @returns {{ checked: number, violations: string[] }}
 */
export function lintTypeScriptDirectory(rootDir = ROOT, allowedExpectError = ALLOWED_TS_EXPECT_ERROR) {
  const srcDir = join(rootDir, "src");
  const files = readdirSync(srcDir)
    .filter((name) => name.endsWith(".ts"))
    .sort()
    .map((name) => join(srcDir, name));

  /** @type {string[]} */
  const violations = [];
  /** @type {Set<string>} */
  const seenExpectErrorFiles = new Set();

  for (const full of files) {
    const relPath = relative(rootDir, full).replace(/\\/gu, "/");
    const result = lintTypeScriptSource(relPath, readFileSync(full, "utf8"), allowedExpectError);
    violations.push(...result.violations);
    if (result.hasTsExpectError) seenExpectErrorFiles.add(relPath);
  }

  for (const allowed of allowedExpectError) {
    if (!seenExpectErrorFiles.has(allowed)) {
      violations.push(`${allowed}: listed in @ts-expect-error allowlist but has no @ts-expect-error — remove it`);
    }
  }

  return { checked: files.length, violations };
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const { checked, violations } = lintTypeScriptDirectory(ROOT);
  if (violations.length > 0) {
    console.error(`FAIL  TypeScript hygiene rules (${violations.length} violation(s)):`);
    for (const item of violations) console.error(`      ${item}`);
    process.exit(1);
  }
  console.log(`PASS  TypeScript hygiene rules hold across ${checked} src/*.ts modules`);
}
