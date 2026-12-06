/**
 * Style and packaging checks, with no dependencies.
 *
 * This repository ships zero runtime dependencies and no third-party linter
 * or formatter; devDependencies are pinned only for TypeScript, Playwright,
 * and real-peer composition tests. What the editor config promises, and what
 * npm will actually pack, is checked here instead:
 *
 *   1. LF line endings, a final newline, no trailing whitespace (Markdown excepted,
 *      where two trailing spaces are a hard line break), no tabs in code or YAML,
 *      and no UTF-8 BOM — the rules `.editorconfig` states.
 *   2. Every `files` entry in `package.json` still matches tracked content, so a
 *      renamed file cannot silently drop out of the published tarball.
 *   3. Every `exports` subpath still points at a file that exists.
 *   4. Exactly ONE npm readme candidate sits at the package root. With two
 *      candidates, the readme that ends up in the registry is not something to
 *      rely on: 0.1.1 published `README.md` and `README.zh.md` side by side and the
 *      packument came back with `readmeFilename: README.zh.md`, so the npm page
 *      rendered Chinese. Neither explanation fits: the npm CLI's own selection
 *      (`@npmcli/package-json/lib/normalize.js`, `glob('{README,README.*}')` plus
 *      `/\.m?a?r?k?d?o?w?n$/i/`) does not even match a `.md` name, and the tarball
 *      listed README.md first. Whatever the registry does, one candidate removes the
 *      question, and this check keeps it removed.
 *
 *   node test/style.mjs
 */
import { execFileSync } from "node:child_process";
import { lstatSync, readdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = join(HERE, "..");

const tracked = execFileSync("git", ["ls-files", "-z"], { cwd: ROOT, encoding: "utf8" })
  .split("\0")
  .filter(Boolean)
  .sort();

/**
 * Tracked files that are text as far as these checks are concerned.
 * @param {string} file - the tracked path, relative to the repo root.
 * @returns {string|undefined} its text, or undefined for binary content.
 */
function readText(file) {
  // A tracked symlink is a path, not content: `.claude/skills/writing-beats`
  // points at a directory in this checkout and has no bytes of its own, so
  // reading it is EISDIR. None of the rules below has anything to say about it.
  if (!lstatSync(join(ROOT, file)).isFile()) return undefined;
  const buffer = readFileSync(join(ROOT, file));
  if (buffer.includes(0)) return undefined;
  return buffer.toString("utf8");
}

/** @type {Array<{name: string, offenders: string[]}>} */
const results = [];
/**
 * @param {string} name - the check's name.
 * @param {string[]} offenders - the offending paths.
 * @param {string} [total] - the count line to print on success.
 */
function check(name, offenders, total) {
  results.push({ name, offenders });
  if (offenders.length === 0) {
    console.log(`PASS  ${name}${total === undefined ? "" : ` (${total})`}`);
    return;
  }
  console.log(`FAIL  ${name}`);
  for (const offender of offenders.slice(0, 6)) console.log(`      ${offender}`);
  if (offenders.length > 6) console.log(`      ... and ${offenders.length - 6} more`);
}

const BOM = "\uFEFF";
const CRLF_EXTENSIONS = [".js", ".mjs", ".json", ".yml", ".yaml", ".sh", ".md", ".editorconfig", ""];
/** @param {string} file - the tracked path. @returns {boolean} whether it is code/config. */
const isSource = (file) => [".js", ".mjs", ".json", ".yml", ".yaml"].includes(extension(file));
/** @param {string} file - the tracked path. @returns {boolean} whether it is Markdown. */
const isMarkdown = (file) => file.endsWith(".md");
/**
 * @param {string} file - the tracked path.
 * @returns {string} its extension, dot included, or "" when it has none.
 */
function extension(file) {
  const base = file.slice(file.lastIndexOf("/") + 1);
  return base.startsWith(".") ? base : base.includes(".") ? base.slice(base.indexOf(".")) : "";
}

/** @type {Map<string, string>} */
const texts = new Map();
for (const file of tracked) {
  const text = readText(file);
  if (text !== undefined) texts.set(file, text);
}

check(
  "line endings are LF",
  [...texts].filter(([file]) => CRLF_EXTENSIONS.includes(extension(file)) && texts.get(file)?.includes("\r\n")).map(([file]) => file),
);
check(
  "every text file ends with a newline",
  [...texts].filter(([, text]) => text.length > 0 && !text.endsWith("\n")).map(([file]) => file),
  `${texts.size} files`,
);
check(
  "no trailing whitespace (Markdown excluded)",
  [...texts]
    .filter(([file, text]) => !isMarkdown(file) && text.split("\n").some((line) => /[ \t]+$/.test(line)))
    .map(([file]) => file),
);
check(
  "no tab characters in code or YAML",
  [...texts].filter(([file, text]) => isSource(file) && text.includes("\t")).map(([file]) => file),
);
check(
  "no UTF-8 BOM",
  [...texts].filter(([, text]) => text.startsWith(BOM)).map(([file]) => file),
);
// Plugin-authored UI text follows the harness locale through messages.ts. A
// raw CJK literal anywhere else in src/ is text that would ignore the setting,
// so the catalog stays the one place such strings can live.
check(
  "plugin-authored source text goes through messages.ts",
  [...texts]
    .filter(([file, text]) => file.startsWith("src/") && file.endsWith(".ts") && file !== "src/messages.ts" && /[\u3400-\u9fff]/u.test(text))
    .map(([file]) => file),
);

// package.json is a tracked text file, so the map holds it.
const pkg = JSON.parse(/** @type {string} */ (texts.get("package.json")));

/**
 * Translate one `files` entry into a matcher over tracked paths (posix).
 * @param {string} entry - one `package.json` `files` entry.
 * @returns {RegExp} the matcher over tracked paths.
 */
function filesEntryToRegExp(entry) {
  // `?` is escaped rather than expanded: no entry uses it as a wildcard, and a
  // literal avoids colliding with the `?` inside the (?:.*/)? fragment inserted below.
  const pattern = entry
    .replace(/[.+^${}()|[\]\\?]/g, "\\$&")
    .replace(/\*\*\//g, "\u0000")
    .replace(/\*/g, "[^/]*")
    .replace(/\u0000/g, "(?:.*/)?");
  return new RegExp(`^${pattern}$`);
}

const unmatched = pkg.files.filter((/** @type {string} */ entry) => !tracked.some((file) => filesEntryToRegExp(entry).test(file)));
check(
  "every \"files\" entry matches tracked content",
  unmatched.map((/** @type {string} */ entry) => `"${entry}" matches nothing`),
  `${pkg.files.length} entries`,
);

/**
 * Every file target one `exports` entry names: a bare string entry, or the
 * condition values of an object entry (`types`, `default`, ...).
 * @param {string | Record<string, string>} target - one `exports` value.
 * @returns {string[]} its file targets.
 */
function exportTargets(target) {
  return typeof target === "string" ? [target] : Object.values(target);
}

const missingTargets = Object.entries(pkg.exports)
  .flatMap(([subpath, target]) =>
    exportTargets(/** @type {string | Record<string, string>} */ (target))
      .filter((file) => !tracked.includes(file.replace(/^\.\//, "")))
      .map((file) => `${subpath} -> ${file}`));
check("every \"exports\" target exists", missingTargets, `${Object.keys(pkg.exports).length} subpaths`);

// A JavaScript export without its `types` condition is a surface downstream
// cannot see; each `.js` target names its declaration as the sibling file the
// build emits, so the two can only drift visibly.
const missingTypes = Object.entries(pkg.exports)
  .map(([subpath, target]) => {
    const conditions = typeof target === "string" ? { default: target } : /** @type {Record<string, string>} */ (target);
    const main = conditions.default;
    if (typeof main !== "string" || !main.endsWith(".js")) return undefined;
    const expected = main.replace(/\.js$/, ".d.ts");
    return conditions.types === expected ? undefined : `${subpath}: ${main} needs "types": "${expected}"`;
  })
  .filter((line) => typeof line === "string");
check("every JavaScript export carries its declaration", missingTypes);

const rootFiles = tracked.filter((file) => !file.includes("/"));
const readmeCandidates = rootFiles.filter((file) => /^readme(\..*)?$/i.test(file));
check(
  "exactly one readme candidate at the package root",
  readmeCandidates.length === 1 ? [] : [`found ${readmeCandidates.length}: ${readmeCandidates.join(", ") || "none"}`],
  readmeCandidates.join(", "),
);

// The unit and coverage lists in package.json must name the same test files:
// a test added to one list silently skips coverage or CI in the other.
const pkgScripts = /** @type {Record<string, string>} */ (pkg.scripts);
/**
 * The test-file names one package.json script enumerates.
 * @param {string} script - the script key.
 * @returns {string[]} the sorted list.
 */
const listFrom = (script) => (String(pkgScripts[script]).match(/test\/[\w./-]+\.test\.mjs/g) ?? []).sort();
const unitList = listFrom("test:unit");
const coverageList = listFrom("test:coverage");
/** @type {string[]} */
const listDrift = unitList.length === coverageList.length && unitList.every((name, i) => name === coverageList[i])
  ? []
  : [
      ...unitList.filter((name) => !coverageList.includes(name)).map((name) => `in test:unit, missing from test:coverage: ${name}`),
      ...coverageList.filter((name) => !unitList.includes(name)).map((name) => `in test:coverage, missing from test:unit: ${name}`),
    ];
check("test:unit and test:coverage name the same files", listDrift, listDrift.join("; "));
// The lists must also cover every test file on disk: a new test/*.test.mjs
// that neither script names would never run, and nothing else notices.
const onDisk = readdirSync(join(ROOT, "test")).filter((name) => name.endsWith(".test.mjs")).map((name) => `test/${name}`).sort();
const diskDrift = [
  ...onDisk.filter((name) => !unitList.includes(name)).map((name) => `on disk, missing from test:unit/test:coverage: ${name}`),
  ...unitList.filter((name) => !onDisk.includes(name)).map((name) => `listed but not on disk: ${name}`),
];
check("every test file on disk is listed in test:unit and test:coverage", diskDrift, diskDrift.join("; "));

// The manifest's fail-open direction: a new docs/*.md that nothing ships.
// The manifest is a curated list — user-facing docs ship, maintainer and
// upstream-negotiation records do not — so the unshipped set is named here
// explicitly and a new doc must pick a side.
const docsShipped = new Set(/** @type {string[]} */ (pkg.files).filter((entry) => entry.startsWith("docs/")));
const docsExceptions = new Set([
  "docs/DOCUMENTATION-MAP.md", // the maintainers' doc map
  "docs/REMOTE-SSH-DESIGN.md", // the SSH decision record, maintainer-facing
  "docs/REMOTE-SSH-DESIGN.zh.md",
  "docs/ENVIRONMENT-WSL-REFACTOR.md", // the environment-wsl refactor proposal, maintainer-facing
  "docs/ENVIRONMENT-WSL-REFACTOR.zh.md",
  "docs/NEXT-STEPS-PLAN.md", // the execution plan, maintainer-facing
  "docs/NEXT-STEPS-PLAN.zh.md",
  "docs/PEER-ALPHA-0.2.3.md", // the dated peer-adaptation findings, maintainer-facing
  "docs/PEER-ALPHA-0.2.3.zh.md",
  "docs/upstream-open-in-app-bug.md", // the dated incident record
  "docs/UPSTREAM-SPAWN-SEAM.md", // upstream negotiation, not user-facing
  "docs/UPSTREAM-SESSION-BACKGROUND-KILL.md", // upstream negotiation, not user-facing
  "docs/UPSTREAM-TERMINAL-FONT.md", // upstream negotiation, not user-facing
  "docs/UPSTREAM-DESKTOP-VERIFY.md", // the dated verifyDesktopPath record; only the doc map links it
]);
const docsUnshipped = tracked
  .filter((file) => /^docs\/[\w.-]+\.md$/.test(file) && !docsShipped.has(file) && !docsExceptions.has(file))
  .map((file) => `${file} is tracked but not in the files manifest`);
check("every tracked docs/*.md ships (or is a named exception)", docsUnshipped, docsUnshipped.join("; "));

// The layering gate (R0): only the provider and integration rows may import a
// harness peer at runtime. Everything else in src/ is the peer-free core
// (paths, bwrap, the agent protocol, the fsio mechanics, the doctor
// collectors, ...), which must keep working without the harness — a value
// import of `@deepseek-ai/*` there couples the core to a release line.
// Type-only imports stay allowed: they carry no runtime dependency, so the
// build still checks the declaration shapes without the core needing the peer
// installed. A new file with a runtime peer import must be added to this list
// with the layer it belongs to; the list is held to its word the other way
// too, so a stripped import is reported rather than left behind.
const runtimePeerAllowed = new Set([
  "src/auto-preset.ts", // integration: creation-time preset adoption
  "src/cwd-prompt.ts", // integration: runtime-context and prompt adapters
  "src/environment-wsl.ts", // provider: official ctx.environments transport registration
  "src/environment-wsl-config.ts", // provider: automatic WSL distro discovery for ctx.environments
  "src/fs-routing.ts", // provider: the root-plane routed filesystem
  "src/fs-substrate.ts", // provider: the agent filesystem substrate
  "src/open-in-app.ts", // integration: the session-header open route
  "src/picker.ts", // provider: the directory picker
  "src/plugin-update.ts", // integration: the panel's upgrade route
  "src/policy-route.ts", // integration: the panel's security/cache policy route
  "src/preflight.ts", // integration: session-start advisories
  "src/provider-common.ts", // provider: the shared provider glue
  "src/sandbox.ts", // provider: the distro-side confinement binding
  "src/sandbox-provider.ts", // provider: the two-world ctx.sandbox provider
  "src/service-takeover.ts", // integration: the same-name service mount
  "src/shell-env.ts", // integration: the DSH_WSL_* facts
  "src/status.ts", // integration: the sidebar status route
  "src/subprocess.ts", // provider: the GUI terminal and spawn rewrites
  "src/update-check.ts", // integration: the delegated update notice
  "src/wsl-doctor-tool.ts", // integration: the wsl_doctor tool
  "src/wsl-filesystem.ts", // provider: the ctx.fs provider
  "src/wsl-shell.ts", // provider: the ctx.shell executor
]);
const srcFiles = readdirSync(join(ROOT, "src"))
  .filter((name) => name.endsWith(".ts"))
  .map((name) => `src/${name}`);
const runtimePeer = srcFiles.filter((file) =>
  readFileSync(join(ROOT, file), "utf8")
    .split("\n")
    .some((line) => /^\s*import\s+(?!type\b)[^;]*from\s+"@deepseek-ai\//.test(line))
);
const layering = [
  ...runtimePeer
    .filter((file) => !runtimePeerAllowed.has(file))
    .map((file) => `${file} imports a peer at runtime but is not in the provider/integration layer list`),
  ...[...runtimePeerAllowed]
    .filter((file) => !runtimePeer.includes(file))
    .map((file) => `${file} is listed as a provider/integration module but has no runtime peer import`),
];
check("runtime peer imports stay in the provider and integration layers", layering, layering.join("; "));

// Unit tests always exercise the built, shipped artifacts (`lib/*.js`), never raw `src/*.ts`.
const srcImportInTests = [...texts]
  .filter(([file, text]) => file.startsWith("test/") && file.endsWith(".mjs") && /\bfrom\s+["'](?:\.\.\/)+src\//.test(text))
  .map(([file]) => `${file} imports from src/ instead of lib/`);
check("unit tests import built lib/, not src/", srcImportInTests, srcImportInTests.join("; "));

// Standalone doctor CLI modules stay peer-free so `npx dsh-plugin-wsl-env` runs with zero DSH host peers.
const doctorPeerImports = [...texts]
  .filter(([file]) => file === "scripts/doctor.mjs" || (file.startsWith("scripts/doctor/") && file.endsWith(".mjs")))
  .filter(([, text]) => text.split("\n").some((line) => /^\s*(?:import|export)\b[^;]*from\s+["']@deepseek-ai\//.test(line)))
  .map(([file]) => `${file} imports @deepseek-ai/*`);
check("doctor CLI modules stay peer-free", doctorPeerImports, doctorPeerImports.join("; "));

// Update notices delegate through the host `pluginManager`; runtime `src/` and doctor CLI never contact npm directly.
const directNpmCalls = [...texts]
  .filter(([file]) => (file.startsWith("src/") && file.endsWith(".ts")) || file === "scripts/doctor.mjs" || file.startsWith("scripts/doctor/"))
  .filter(([, text]) => text.includes("registry.npmjs.org"))
  .map(([file]) => `${file} references registry.npmjs.org`);
check("runtime and doctor code never query npm registry directly", directNpmCalls, directNpmCalls.join("; "));

// Dependency pinning policy: dev `@deepseek-ai/*` are exact versions; `dsh-*` peer floors match `engines.dsh`.
const enginesDshFloor = String(pkg.engines?.dsh ?? "").replace(/^>=\s*/u, "");
const devDeps = /** @type {Record<string, string>} */ (pkg.devDependencies ?? {});
const peerDeps = /** @type {Record<string, string>} */ (pkg.peerDependencies ?? {});
const peerPolicyDrift = [
  ...Object.entries(devDeps)
    .filter(([name]) => name.startsWith("@deepseek-ai/"))
    .filter(([, version]) => /^[~^*<>x]|x$/i.test(version))
    .map(([name, version]) => `devDependencies.${name}="${version}" must be exact (no range prefix)`),
  ...Object.entries(peerDeps)
    .filter(([name]) => name.startsWith("@deepseek-ai/dsh-"))
    .filter(([, range]) => range !== `>=${enginesDshFloor}`)
    .map(([name, range]) => `peerDependencies.${name}="${range}" drifts from engines.dsh=">=${enginesDshFloor}"`),
];
check("peer and dev dependency version policy holds", peerPolicyDrift, peerPolicyDrift.join("; "));

const failed = results.filter((result) => result.offenders.length > 0).length;
console.log(`\n${results.length - failed}/${results.length} style and packaging checks pass`);
if (failed > 0) process.exit(1);
if (failed > 0) process.exitCode = 1;
