/**
 * Style and packaging checks, with no dependencies.
 *
 * Runtime dependencies are declared in package.json. TypeScript is linted by
 * ESLint (`scripts/lint-ts-rules.mjs`); there is no formatter, and the checks
 * below stay on Node builtins. What the editor config promises, and what npm
 * will actually pack, is checked here instead:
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
import { dirname, extname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { barePackageName, peerReachable, walk } from "../scripts/peer-graph.mjs";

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
  // A tracked symlink is a path, not content; reading it raises EISDIR, and
  // none of the text rules below apply to symlinks.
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
const CRLF_EXTENSIONS = [".js", ".mjs", ".json", ".yml", ".yaml", ".sh", ".md", ".ts", ".rs", ".toml", ""];
/** @param {string} file - the tracked path. @returns {boolean} whether it is code/config. */
const isSource = (file) => [".js", ".mjs", ".json", ".yml", ".yaml", ".ts", ".rs"].includes(extension(file));
/** @param {string} file - the tracked path. @returns {boolean} whether it is Markdown. */
const isMarkdown = (file) => file.endsWith(".md");
/**
 * The LAST suffix, as `path.extname` reads it: `.test.mjs` is `.mjs`,
 * `cordis.patch.yml` is `.yml`, `main.d.ts` is `.ts`. The first-dot reading
 * returned `.test.mjs` and `.patch.yml`, which matched no list, and silently
 * exempted most of the tree from the LF and tab checks.
 * @param {string} file - the tracked path.
 * @returns {string} its extension, dot included, or "" when it has none.
 */
function extension(file) {
  return extname(file);
}

/** @type {Map<string, string>} */
const texts = new Map();
// Vendored crate sources are third-party bytes stored verbatim (each carries a
// .cargo-checksum.json Cargo verifies); the text rules below are for this
// repository's own files and would either fail them or, if "fixed", corrupt
// them.
const VENDORED = "agent/native/crate/vendor/";
for (const file of tracked) {
  if (file.startsWith(VENDORED)) continue;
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
  // `docs/upstream/` holds extracted upstream sources kept verbatim for
  // reference, not plugin-authored text.
  [...texts].filter(([file, text]) => isSource(file) && !file.startsWith("docs/upstream/") && text.includes("\t")).map(([file]) => file),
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
      .filter((file) => {
        const rel = file.replace(/^\.\//, "");
        if (rel.includes("*")) return !tracked.some((path) => filesEntryToRegExp(rel).test(path));
        return !tracked.includes(rel);
      })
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

// The unit and coverage gates auto-discover every test file through the same
// glob: a newly added test is wired without editing two long script lists, and
// the two gates cannot drift apart.
const pkgScripts = /** @type {Record<string, string>} */ (pkg.scripts);
const glob = "test/*.test.mjs";
const globDrift = ["test:unit", "test:coverage"]
  .filter((script) => !String(pkgScripts[script]).includes(glob))
  .map((script) => `${script} does not run ${glob}`);
check("test:unit and test:coverage auto-discover test/*.test.mjs", globDrift, globDrift.join("; "));

// The manifest's fail-open direction: a new docs/*.md that nothing ships.
// The manifest is a curated list — user-facing docs ship, maintainer and
// upstream-negotiation records do not — so the unshipped set is named here
// explicitly and a new doc must pick a side.
const docsShipped = new Set(/** @type {string[]} */ (pkg.files).filter((entry) => entry.startsWith("docs/")));
const docsExceptions = new Set([
  "docs/REMOTE-SSH-DESIGN.md", // the SSH decision record, maintainer-facing
  "docs/REMOTE-SSH-DESIGN.zh.md",
  "docs/ENVIRONMENT-WSL-REFACTOR.md", // the environment-wsl refactor proposal, maintainer-facing
  "docs/ENVIRONMENT-WSL-REFACTOR.zh.md",
  "docs/ROADMAP-1.0.md", // cancelled 1.0 plan, kept as history and an acceptance reference
  "docs/PARITY.md", // the landed Remote-WSL parity plan, historical
  "docs/UPSTREAM-SEAMS.md", // maintainer seam registry, not user-facing
  "docs/UPSTREAM-SESSION-STARTUP.md", // upstream feedback record, not user-facing
  "docs/UPSTREAM-REMOTE-WORKSPACE-SEAM.md", // upstream contract record, not user-facing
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
  "src/environment-wsl.ts", // provider: official ctx.execHosts transport registration
  "src/environment-wsl-config.ts", // provider: automatic WSL distro discovery for ctx.execHosts
  "src/environment-wsl-core.ts", // provider: daemon staging, managed Node bootstrap, and transport
  "src/environment-wsl-schema.ts", // provider: shared Schemastery config schema for environment-wsl*
  "src/exec-host-sandbox-grants.ts", // integration: grant stack reaches the remote-workspace file adapter
  "src/exec-host-files.ts", // provider: read-only WSL workspace file adapter over the official exec-host helper
  "src/file-reference-wsl.ts", // provider: WSL-aware ctx.fileReferences service
  "src/fs-routing.ts", // provider: the root-plane routed filesystem
  "src/fs-substrate.ts", // provider: the agent filesystem substrate
  "src/lsp-fs-wsl.ts", // provider: isolated fs adapter for the WSL LSP group
  "src/lsp-subprocess-wsl.ts", // provider: isolated subprocess adapter for the WSL LSP group
  "src/open-in-app.ts", // integration: the session-header open route
  "src/picker.ts", // provider: the directory picker
  "src/plugin-update.ts", // integration: the panel's upgrade route
  "src/remote-workspace-entry-route.ts", // integration: opt-in remote workspace creation route
  "src/policy-route.ts", // integration: the panel's security/cache policy route
  "src/preflight.ts", // integration: session-start advisories
  "src/provider-common.ts", // provider: the shared provider glue
  "src/remote-terminal.ts", // provider: remote terminal routing reaches the remote-workspace file adapter
  "src/remote-workspace-entry.ts", // integration: placeholder creation re-exports the remote-workspace store helper
  "src/remote-workspace-files.ts", // provider: WSL routing for remote workspace placeholders
  "src/workspace-migration-core.ts", // integration: Layer B workspace migration
  "src/workspace-migration-plan.ts", // integration: Layer B workspace migration planning
  "src/workspace-changes-wsl.ts", // provider: merged local/remote ctx.workspaceChanges service
  "src/workspace-migration.ts", // integration: startup migration row and request queue
  "src/workspace-migration-route.ts", // integration: HTTP route for migration status, retry and rollback
  "src/run-code-guard.ts", // provider: fail-closed tools/pre-execute policy row
  "src/sandbox.ts", // provider: the distro-side confinement binding
  "src/sandbox-provider.ts", // provider: the two-world ctx.sandbox provider
  "src/service-takeover.ts", // integration: the same-name service mount
  "src/session-modes.ts", // integration: session/workspace mode snapshot and legacy-session repair
  "src/session-modes-route.ts", // integration: HTTP route for the mode snapshot and legacy-session repair
  "src/shell-env.ts", // integration: the DSH_WSL_* facts
  "src/status.ts", // integration: the sidebar status route
  "src/subprocess.ts", // provider: the GUI terminal and spawn rewrites
  "src/update-check.ts", // integration: the delegated update notice
  "src/windows-paths.ts", // integration: mapped-drive prompt context and authenticated route
  "src/worktree-grants.ts", // integration: linked-worktree Git-directory grants for Layer A and Layer B WSL workspaces
  "src/wsl-doctor-tool.ts", // integration: the wsl_doctor tool
  "src/wsl-filesystem.ts", // provider: the ctx.fs provider
  "src/wsl-shell.ts", // provider: the ctx.shell executor
  "src/wsl-worktree-service.ts", // integration: bridges ctx.worktrees for Layer B WSL workspaces
  "src/fs.ts", // facade: re-exports the ctx.fs provider row
  "src/index.ts", // facade: re-exports the provider rows the host loads
  "src/shell.ts", // facade: re-exports the ctx.shell executor row
  "src/wsl-doctor-command.ts", // integration: the status route's doctor runner borrows the digest from wsl-doctor-tool.ts
]);
const srcFiles = readdirSync(join(ROOT, "src"))
  .filter((name) => name.endsWith(".ts"))
  .map((name) => `src/${name}`);
// Transitive: a re-export facade (`export … from "./provider.js"`) or a core
// module borrowing one helper from a provider module is peer-bound just like a
// direct import. The direct-only match missed fs.ts, shell.ts, index.ts and
// wsl-doctor-command.ts, so the list below was describing a layering that did
// not exist. A `.js` specifier in a `.ts` source names the file it emits.
/** @param {string} file - a `src/` path or a `.js` specifier naming a `.ts` source. @returns {string | undefined} its text. */
const readSrc = (file) => (file.endsWith(".js") ? readText(file.replace(/\.js$/u, ".ts")) : readText(file));
const runtimePeer = [...peerReachable(srcFiles, readSrc, (pkg) => pkg.startsWith("@deepseek-ai/"))];
const layering = [
  ...runtimePeer
    .filter((file) => !runtimePeerAllowed.has(file))
    .map((file) => `${file} reaches a peer at runtime (imports or re-exports) but is not in the provider/integration layer list`),
  ...[...runtimePeerAllowed]
    .filter((file) => !runtimePeer.includes(file))
    .map((file) => `${file} is listed as a provider/integration module but cannot reach a peer at runtime`),
];
check("runtime peer reachability stays in the provider and integration layers", layering, `${runtimePeer.length} of ${srcFiles.length} src modules`);

// Unit tests always exercise the built, shipped artifacts (`lib/*.js`), never raw `src/*.ts`.
const srcImportInTests = [...texts]
  .filter(([file, text]) => file.startsWith("test/") && file.endsWith(".mjs") && /\bfrom\s+["'](?:\.\.\/)+src\//.test(text))
  .map(([file]) => `${file} imports from src/ instead of lib/`);
check("unit tests import built lib/, not src/", srcImportInTests, srcImportInTests.join("; "));

// Standalone CLI modules (`pkg.bin` + `scripts/doctor/*.mjs`) must stay
// peer-free transitively so `npx dsh-plugin-wsl-env` and the Windows runtime
// mirror run without `@deepseek-ai/*` host peers installed.
const standaloneDeps = new Set(Object.keys(pkg.dependencies ?? {}));
const standaloneEntries = [
  ...new Set([
    ...Object.values(/** @type {Record<string, string>} */ (pkg.bin ?? {})).map((entry) => entry.replace(/^\.\//u, "")),
    ...[...texts.keys()].filter((file) => file.startsWith("scripts/doctor/") && file.endsWith(".mjs")),
  ]),
];
/**
 * @type {string[]}
 */
const standalonePeerOffenders = [];
for (const entry of standaloneEntries) {
  const { missing } = walk([entry], (file) => texts.get(file), (file, spec) => {
    if (!standaloneDeps.has(barePackageName(spec))) standalonePeerOffenders.push(`${file} -> ${spec} (from ${entry})`);
  });
  for (const file of missing) standalonePeerOffenders.push(`${file} referenced from ${entry} is missing`);
}
check("doctor and standalone CLI modules stay peer-free", standalonePeerOffenders, `${standaloneEntries.length} entries`);

// Update notices delegate through the host `pluginManager`; runtime `src/` and doctor CLI never query npm
// for version/update metadata. The one sanctioned direct registry reference is the managed ripgrep
// bootstrap in the WSL environment provider, which downloads the pinned `@vscode/ripgrep` tarball by its
// exact integrity-checked package URL (default source `registry.npmjs.org`, overridable by `ripgrepSource`).
const npmRegistryBootstrapFiles = new Set([
  "src/environment-wsl-core.ts",
  "src/environment-wsl-schema.ts",
]);
const directNpmCalls = [...texts]
  .filter(([file]) => (file.startsWith("src/") && file.endsWith(".ts")) || file === "scripts/doctor.mjs" || file.startsWith("scripts/doctor/"))
  .filter(([file]) => !npmRegistryBootstrapFiles.has(file))
  .filter(([, text]) => text.includes("registry.npmjs.org"))
  .map(([file]) => `${file} references registry.npmjs.org`);
check("runtime and doctor code query npm only for the pinned ripgrep bootstrap", directNpmCalls, directNpmCalls.join("; "));

// Dependency pinning policy: dev `@deepseek-ai/*` are exact versions; `dsh-*` peer floors match `engines.dsh`.
const enginesDshFloor = String(pkg.engines?.dsh ?? "").replace(/^>=\s*/u, "");
const devDeps = /** @type {Record<string, string>} */ (pkg.devDependencies ?? {});
const peerDeps = /** @type {Record<string, string>} */ (pkg.peerDependencies ?? {});
const runtimeDeps = /** @type {Record<string, string>} */ (pkg.dependencies ?? {});
const optDeps = /** @type {Record<string, string>} */ (pkg.optionalDependencies ?? {});
const peerPolicyDrift = [
  // Host `@deepseek-ai/*` packages belong in peerDependencies + devDependencies
  // (or optionalDependencies when the host routes them); placing one in
  // `dependencies` pins a second copy that drifts from the host's version
  // (#170 item 3: @deepseek-ai/dsh-workspace-changes) and bypasses peer-canary.
  ...Object.keys(runtimeDeps)
    .filter((name) => name.startsWith("@deepseek-ai/"))
    .map((name) => `dependencies.${name} is a host package; declare @deepseek-ai/* packages in peerDependencies + devDependencies, never dependencies`),
  ...Object.keys(optDeps)
    .filter((name) => name.startsWith("@deepseek-ai/dsh-"))
    .filter((name) => peerDeps[name] === undefined)
    .map((name) => `optionalDependencies.${name} must also be declared in peerDependencies`),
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
