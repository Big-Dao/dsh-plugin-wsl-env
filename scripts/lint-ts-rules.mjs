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
 *
 * The AST rules (1 and 2) run through ESLint's `Linter` with the
 * `typescript-eslint` parser and rules. The comment-directive/JSDoc checks
 * remain a small line scan because they enforce this repository's allowlist
 * and wording policy rather than a general TypeScript rule.
 */
import { readdirSync, readFileSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { Linter } from "eslint";
import tseslint from "typescript-eslint";

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(HERE, "..");

const hygienicLinter = new Linter({ configType: "flat" });
/** Flat ESLint config for the two TypeScript syntax hygiene rules.
 * @type {import("eslint").Linter.Config[]} */
const HYGIENE_CONFIG = [{
  files: ["**/*.ts"],
  languageOptions: {
    parser: tseslint.parser,
    parserOptions: { ecmaVersion: "latest", sourceType: "module" },
  },
  plugins: { "@typescript-eslint": tseslint.plugin },
  rules: {
    "@typescript-eslint/no-explicit-any": "error",
    "@typescript-eslint/no-non-null-assertion": "error",
  },
}];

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
  const lintMessages = hygienicLinter.verify(text, HYGIENE_CONFIG, { filename: relPath });
  for (const message of lintMessages) {
    const line = message.line ?? 1;
    if (message.ruleId === "@typescript-eslint/no-explicit-any") {
      violations.push(`${relPath}:${line}: explicit \`any\` type is forbidden`);
    } else if (message.ruleId === "@typescript-eslint/no-non-null-assertion") {
      violations.push(`${relPath}:${line}: non-null assertion \`!\` is forbidden`);
    } else if (message.fatal === true) {
      violations.push(`${relPath}:${line}: ${message.message}`);
    }
  }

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
 * Enforce JSDoc hygiene on shipped JS/MJS sources (`client/` and `scripts/doctor*`):
 * disallow `{any}` type annotations so checked JS surfaces stay cleanly typed.
 *
 * @param {string} relPath - repo-relative POSIX path.
 * @param {string} text - file contents.
 * @returns {string[]} violation messages.
 */
export function lintShippedJsDocSource(relPath, text) {
  /** @type {string[]} */
  const violations = [];
  const lines = text.split("\n");
  lines.forEach((line, index) => {
    if (/@(?:type|param|returns?)\s*\{[^}]*\bany\b/u.test(line)) {
      violations.push(`${relPath}:${index + 1}: JSDoc \`any\` is forbidden in shipped JS/MJS (use \`unknown\` or concrete types)`);
    }
  });
  return violations;
}

/**
 * Lint all `.ts` files under `srcDir` and shipped JS/MJS files (`client/`, `scripts/doctor*`).
 *
 * @param {string} [rootDir] - repository root path.
 * @param {Set<string>} [allowedExpectError] - allowlist for `@ts-expect-error`.
 * @returns {{ checked: number, jsChecked: number, violations: string[] }}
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

  /** @type {string[]} */
  const jsFiles = [];
  for (const sub of ["client", "scripts/doctor"]) {
    const dir = join(rootDir, sub);
    try {
      for (const name of readdirSync(dir)) {
        if ((sub === "client" && name.endsWith(".js")) || (sub === "scripts/doctor" && name.endsWith(".mjs"))) {
          jsFiles.push(join(dir, name));
        }
      }
    } catch {
      // Synthetic test rootDirs may omit client/ or scripts/doctor/.
    }
  }
  const doctorEntry = join(rootDir, "scripts", "doctor.mjs");
  try {
    readFileSync(doctorEntry);
    jsFiles.push(doctorEntry);
  } catch {
    // Optional in synthetic test fixtures.
  }

  for (const full of jsFiles.sort()) {
    const relPath = relative(rootDir, full).replace(/\\/gu, "/");
    violations.push(...lintShippedJsDocSource(relPath, readFileSync(full, "utf8")));
  }

  return { checked: files.length, jsChecked: jsFiles.length, violations };
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const { checked, jsChecked, violations } = lintTypeScriptDirectory(ROOT);
  if (violations.length > 0) {
    console.error(`FAIL  TypeScript hygiene rules (${violations.length} violation(s)):`);
    for (const item of violations) console.error(`      ${item}`);
    process.exit(1);
  }
  console.log(`PASS  TypeScript hygiene rules hold across ${checked} src/*.ts + ${jsChecked} shipped JS/MJS modules`);
}
