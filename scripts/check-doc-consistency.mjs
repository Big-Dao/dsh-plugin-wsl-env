/**
 * Check that repeated facts agree across the user-facing docs (`lint:docs`).
 *
 * A cross-document audit found drift no other gate can see: the same remedy
 * missing a config value on some surfaces, flag synopses trailing the
 * doctor's real `--help` line, zh mirrors missing sections the other side
 * had grown, env vars documented far from their authority. Every sentence
 * reads fine on its own — only a side-by-side comparison catches the
 * disagreement. This script encodes the mechanical half of the docs map's
 * fact-authority table; the semantic half stays a review duty.
 *
 * Scope: the five bilingual user-doc pairs, CONTRIBUTING.md, and the shipped
 * `cordis.patch.yml` for value literals. CHANGELOG.md is read by R12 only. `docs/archive/`, `docs/upstream/`
 * and the dated run records are historical material by the docs map's own
 * rule and stay out of scope.
 *
 * Rules:
 * - R1 config value sets — `key: value` literals for the plugin's own keys
 *   fall inside the sets CONFIGURATION.zh.md owns (authority: the 「会话
 *   沙箱」 and provider tables).
 * - R2 doctor surface — every flag the doctor advertises in its `--help`
 *   line must appear verbatim in `scripts/doctor.mjs`, in both DIAGNOSTICS
 *   synopses, and in both CONFIGURATION doctor paragraphs.
 * - R3 env truth — every `DSH_*` name in scope must appear as a literal in
 *   `src/` or `scripts/`; a renamed variable must take its docs with it.
 * - R4 references — `pnpm run <name>` targets exist in `package.json`, and
 *   `scripts/<path>` references exist on disk.
 * - R5 pair integrity — both sides of each pair carry the same `## ` heading
 *   count (fence-aware), the same documentation-table rows (README pair) and
 *   the same first-cell config-key rows (CONFIGURATION pair). The docs map keeps
 *   the Chinese side as the development source; this rule only asks the sides
 *   to stay complete.
 * - R7 architecture module list — both `ARCHITECTURE.md` and
 *   `ARCHITECTURE.zh.md` enumerate the exact set of `src/*.ts` modules on disk.
 *   - R8 peer version lines — a DSH version literal in scope (any prerelease
 *   tag, or a stable version right after "DSH"/"dsh"/"Harness") must sit on
 *   the `engines.dsh` floor's `major.minor` line, unless its paragraph is
 *   visibly a record: it says historical/历史, carries a `YYYY-MM-DD` date,
 *   or pins a backticked commit hash. A peer line that moves on strands every
 *   "the harness does X on 0.2.1" claim; this rule makes each one a choice.
 *   The plugin's own versions are never prerelease-tagged in practice, so the
 *   one historical `0.26.3-rc.0` is dated where it appears.
 *   - R9 seam registry — `docs/UPSTREAM-SEAMS.md` names every exported
 *   `audit*` of `scripts/check-upstream-contract.mjs`, every `UPSTREAM-*.md`
 *   record, and only files that exist; every numbered row names a detector.
 *   A seam without a detector is a behavior that disappears in silence.
 *   - R10 overclaim guard — an isolation overclaim ("full isolation",
 *   "完全隔离", "air-gapped", …) in a user-facing doc must sit in a sentence
 *   that negates or qualifies it. The sandbox reports `enforcement: partial`;
 *   a sentence that forgets the "not" is a security claim nobody probed.
 *   - R11 schema-to-doc coverage — every top-level Schemastery `Config` key
 *   exported by a shipped `./lib/*.js` module must be mentioned in both
 *   `CONFIGURATION.zh.md` and `CONFIGURATION.md`, and every key of the major
 *   provider rows must have a table-key cell in both files.
 * - R12 changelog bilingual — every `## [` section at or above
 *   `0.48.0-alpha.2` (and Unreleased) is a `### 中文` block followed by an
 *   `### English` block with the same H4 subsections in the same order and the
 *   same bullet counts. The audit lives in scripts/check-changelog-bilingual.mjs.
 *
 *   node scripts/check-doc-consistency.mjs
 *
 * Runs from the package root (the npm script's cwd).
 */
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import semver from "semver";
import { auditChangelogBilingual } from "./check-changelog-bilingual.mjs";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");

/** zh side first: the docs map's pairing order for the bilingual files. */
const PAIRS = [
  ["README.md", "docs/README.zh.md"],
  ["docs/QUICKSTART.md", "docs/QUICKSTART.zh.md"],
  ["docs/CONFIGURATION.md", "docs/CONFIGURATION.zh.md"],
  ["docs/LIMITATIONS.md", "docs/LIMITATIONS.zh.md"],
  ["docs/DIAGNOSTICS.md", "docs/DIAGNOSTICS.zh.md"],
  ["docs/COMPATIBILITY.md", "docs/COMPATIBILITY.zh.md"],
  ["docs/PERFORMANCE.md", "docs/PERFORMANCE.zh.md"],
  ["docs/MIGRATION.md", "docs/MIGRATION.zh.md"],
  ["docs/API.md", "docs/API.zh.md"],
  ["docs/ARCHITECTURE.md", "docs/ARCHITECTURE.zh.md"],
  ["docs/VALUE.md", "docs/VALUE.zh.md"],
  ["docs/RELEASING.md", "docs/RELEASING.zh.md"],
  ["docs/DETAIL.md", "docs/DETAIL.zh.md"],
  ["docs/EXEC-HOST-TOOLS.md", "docs/EXEC-HOST-TOOLS.zh.md"],
  ["CONTRIBUTING.md", "CONTRIBUTING.zh.md"],
  ["SECURITY.md", "SECURITY.zh.md"],
  ["SUPPORT.md", "SUPPORT.zh.md"],
  ["CODE_OF_CONDUCT.md", "CODE_OF_CONDUCT.zh.md"],
];
const SCOPE_FILES = PAIRS.flat();

/**
 * Pairs whose Chinese side is an explicit SUMMARY of the English document (it
 * says so in its first lines) rather than a translation. They take every
 * rule but R5 heading parity, which only a full translation can satisfy.
 */
const SUMMARY_ZH = new Set(["docs/RELEASING.zh.md"]);

/**
 * The value sets CONFIGURATION.zh.md owns, one entry per checked key. Values
 * are the names a doc may claim after `key:`; anything else is drift.
 * @type {Record<string, string[]>}
 */
const CONFIG_VALUE_SETS = {
  sessionSandbox: ["true", "false", "auto"],
  sandboxMode: ["workspace-write", "read-only", "danger-full-access"],
  daemonRuntime: ["node", "electron"],
  agentBackend: ["auto", "native", "shell"],
  interopVisibility: ["visible", "masked", "disabled"],
  socketIsolation: ["off", "session-bus", "strict"],
  networkIsolation: ["inherit", "none"],
  loginShell: ["true", "false"],
  restrictToDistro: ["true", "false"],
  sandbox: ["true", "false"],
  startup: ["true", "false"],
  enabled: ["true", "false"],
};

/**
 * Fence-aware text: fenced blocks hold command examples, not claims, so
 * heading counts and key scans skip them.
 * @param {string} text - the whole file.
 * @returns {string} the text with fenced blocks removed.
 */
function stripFences(text) {
  return text
    .split("\n")
    .filter((_, index, lines) => {
      let inside = false;
      for (let i = 0; i <= index; i += 1) {
        if (/^\s*(```|~~~)/.test(lines[i])) inside = !inside;
      }
      return !inside;
    })
    .join("\n");
}

/** @type {string[]} */
const drifts = [];
const rel = (path) => path.slice(ROOT.length + 1);
const read = (path) => readFileSync(path, "utf8");
const report = (rule, detail) => drifts.push(`${rule}  ${detail}`);

// R1 — value literals stay inside the authority's sets. The docs wrap a
// literal in backticks and patch.yml writes it as a YAML line; only those
// two forms count. Bare prose ("session sandbox: set", "设为 `auto`") is
// not a literal and must not match — the first audit run proved why: both
// phrases exist in the docs and neither claims a value.
const mdLiteral = new RegExp(
  `\\\`\\b(${Object.keys(CONFIG_VALUE_SETS).join("|")}):\\s*["']?([A-Za-z][A-Za-z-]*)["']?\\\``,
  "g",
);
const yamlLiteral = new RegExp(
  `^\\s*(${Object.keys(CONFIG_VALUE_SETS).join("|")}):\\s*["']?([A-Za-z][A-Za-z-]*)["']?\\s*$`,
  "gm",
);
for (const name of SCOPE_FILES) {
  const text = read(join(ROOT, name));
  for (const match of text.matchAll(mdLiteral)) {
    const [key, value] = [match[1], match[2]];
    // `sandbox:policy` is the runtime-context entry name, not a config value.
    if (key === "sandbox" && value === "policy") continue;
    // `sandboxMode: undefined` documents the unset/unconfined return shape.
    if (key === "sandboxMode" && value === "undefined") continue;
    if (!CONFIG_VALUE_SETS[key].includes(value)) {
      report("R1", `${name}: \`${key}: ${value}\` is not a value CONFIGURATION.zh.md defines`);
    }
  }
}
{
  const text = read(join(ROOT, "cordis.patch.yml"));
  for (const match of text.matchAll(yamlLiteral)) {
    const [key, value] = [match[1], match[2]];
    if (!CONFIG_VALUE_SETS[key].includes(value)) {
      report("R1", `cordis.patch.yml: \`${key}: ${value}\` is not a value CONFIGURATION.zh.md defines`);
    }
  }
}

// R6 — the support page's peer floor is the manifest's floor. SUPPORT is the
// operator-facing statement of the `peerDependencies` ranges, and a floor bump
// that skipped it left the page advertising a version the package no longer
// accepted; the values are read from package.json, not restated here.
{
  const pkg = JSON.parse(read(join(ROOT, "package.json")));
  const floors = new Set(
    Object.entries(pkg.peerDependencies ?? {})
      .filter(([name]) => name.startsWith("@deepseek-ai/dsh-"))
      .map(([, range]) => String(range).replace(/^>=\s*/u, "")),
  );
  // The rule reads prerelease-shaped literals only (rc or alpha). Once every
  // floor is a stable version it would match nothing and pass in silence, so
  // that day is reported as what it is: a rule that needs widening, not a clean run.
  if ([...floors].every((floor) => !/-[a-z]+\.\d+$/u.test(floor))) {
    report("R6", "the peer floors are stable versions: this rule reads prerelease-shaped literals only and now checks nothing — widen it");
  }
  for (const name of ["SUPPORT.md", "SUPPORT.zh.md"]) {
    for (const match of stripFences(read(join(ROOT, name))).matchAll(/\b(0\.\d+\.\d+-[a-z]+\.\d+)\b/g)) {
      if (!floors.has(match[1])) {
        report("R6", `${name}: peer version ${match[1]} is not the package.json floor (${[...floors].join(", ")})`);
      }
    }
  }
}

// R8 — DSH version literals stay on the peer floor's line, or say why not.
// Line-based comparison of `major.minor` (not semver ordering): a reference
// below the floor on the same line is a legitimate "since rc.1" statement,
// while another line is a claim about a harness this plugin no longer tests.
{
  const pkg = JSON.parse(read(join(ROOT, "package.json")));
  const floor = semver.minVersion(String(pkg.engines?.dsh ?? ""));
  if (floor === null) {
    report("R8", "package.json: `engines.dsh` has no parseable floor");
  } else {
    const floorLine = `${floor.major}.${floor.minor}`;
    const lineOf = (text, offset) => text.slice(0, offset).split("\n").length;
    const prereleaseRe = /\b(0\.\d+\.\d+-[a-z]+\.\d+)\b/g;
    const anchoredRe = /\b(?:DSH|dsh|Harness|harness)\s*[`(（]?\s*(0\.\d+\.\d+)\b/g;
    const evidenceRe = /historical|历史|\d{4}-\d{2}-\d{2}|`[0-9a-f]{7,40}`/i;
    for (const name of SCOPE_FILES) {
      const text = stripFences(read(join(ROOT, name)));
      for (const paragraph of text.split(/\n\s*\n/u)) {
        const literals = [
          ...paragraph.matchAll(prereleaseRe),
          ...paragraph.matchAll(anchoredRe),
        ].map((m) => ({ version: m[1], index: m.index }));
        const offLine = literals.filter(({ version }) => {
          if (version === pkg.version) return false;
          const parsed = semver.parse(version);
          return parsed !== null && `${parsed.major}.${parsed.minor}` !== floorLine;
        });
        if (offLine.length === 0) continue;
        if (evidenceRe.test(paragraph)) continue;
        const at = lineOf(text, text.indexOf(paragraph) + offLine[0].index);
        report(
          "R8",
          `${name}:${at}: DSH version ${offLine[0].version} is on another peer line than the ` +
            `floor (${floor.version}); update it, or mark the paragraph historical, date it, or pin a commit`,
        );
      }
    }
  }
}

// R9 — the seam registry stays complete against the audits and the records.
{
  const registryName = "docs/UPSTREAM-SEAMS.md";
  const registry = read(join(ROOT, registryName));
  const contract = read(join(ROOT, "scripts", "check-upstream-contract.mjs"));
  const audits = [...contract.matchAll(/^export function (audit[A-Z]\w*)\(/gm)].map((m) => m[1]);
  if (audits.length === 0) report("R9", "scripts/check-upstream-contract.mjs: no exported audit function was found");
  for (const audit of audits) {
    if (!registry.includes(`\`${audit}\``)) report("R9", `${registryName}: \`${audit}\` has no row`);
  }
  const records = readdirSync(join(ROOT, "docs")).filter(
    (file) => /^UPSTREAM-.*\.md$/u.test(file) && file !== "UPSTREAM-SEAMS.md",
  );
  for (const record of records) {
    if (!registry.includes(record)) report("R9", `${registryName}: docs/${record} is not registered`);
  }
  for (const match of registry.matchAll(/`((?:src|test|scripts|client|examples)\/[A-Za-z0-9._/-]+)`/gu)) {
    if (!existsSync(join(ROOT, match[1]))) report("R9", `${registryName}: \`${match[1]}\` does not exist`);
  }
  const rows = registry.split("\n").filter((line) => /^\|\s*\d+\s*\|/u.test(line));
  for (const row of rows) {
    const cells = row.split("|").map((cell) => cell.trim());
    if (!/`audit|`test\/|`doctor: |`probe: /u.test(cells[4] ?? "")) {
      report("R9", `${registryName}: row ${cells[1]} names no detector`);
    }
  }
}

// R10 — isolation overclaims are negated or they are drift.
{
  const overclaim =
    /full(?:y)?[ -](?:isolation|isolated|sandbox)|complete(?:ly)?[ -]isolation|完全隔离|完全沙箱|彻底隔离|air-?gap|不可逃逸|escape-?proof|unbreakable/giu;
  // Sentence-ish units: the claim must be negated where it is made.
  const negation = /\b(?:not|never|no|nor|neither|without|rather than|instead of)\b|n't|而非|并非|不是|不能|不会|不可|绝不|拒绝|不得|禁止|不|非/iu;
  for (const name of SCOPE_FILES) {
    const units = stripFences(read(join(ROOT, name))).split(/(?<=[.!?;。；！？])\s+|\n+/u);
    for (const unit of units) {
      for (const match of unit.matchAll(overclaim)) {
        if (!negation.test(unit)) {
          report(
            "R10",
            `${name}: "${match[0]}" is stated without a negation; the sandbox reports enforcement: partial — qualify the claim`,
          );
        }
      }
    }
  }
}

// R2 — the advertised surface is one line, and the docs that own it repeat
// it in full. A flag added to the doctor without taking its docs along,
// or a synopsis listing a flag the help no longer prints, both fail here.
const doctor = read(join(ROOT, "scripts", "doctor.mjs"));
// The header comment carries a shorter usage sketch; the `--help` one-liner
// is the console.log line, and that is the advertised surface.
const helpMatch = doctor.match(/console\.log\("node scripts\/doctor\.mjs \[distro\]([^"]+)"/);
if (helpMatch === null) {
  report("R2", "scripts/doctor.mjs: the `--help` one-liner was not found");
} else {
  const flags = [...helpMatch[1].matchAll(/--([a-z-]+)/g)].map((m) => `--${m[1]}`);
  const SURFACES = [
    "scripts/doctor.mjs",
    "docs/CONFIGURATION.md",
    "docs/CONFIGURATION.zh.md",
  ];
  for (const flag of flags) {
    for (const name of SURFACES) {
      if (!read(join(ROOT, name)).includes(flag)) {
        report("R2", `${name}: the advertised \`${flag}\` is missing`);
      }
    }
  }
  // The DIAGNOSTICS synopses are checked line-scoped, not with a whole-file
  // includes: the audit's finding was a synopsis that trailed the help line
  // while the body still described the same flags, which includes() cannot
  // see. Only the synopsis line counts — the docs body legitimately names
  // other tools' flags (`--profile`, `--include-fs`).
  for (const name of ["docs/DIAGNOSTICS.md", "docs/DIAGNOSTICS.zh.md"]) {
    const line = read(join(ROOT, name))
      .split("\n")
      .find((l) => l.includes("scripts/doctor.mjs [distro]"));
    if (line === undefined) {
      report("R2", `${name}: the CLI synopsis line was not found`);
      continue;
    }
    for (const flag of flags) {
      if (!line.includes(flag)) {
        report("R2", `${name}: the synopsis is missing the advertised \`${flag}\``);
      }
    }
    for (const m of line.matchAll(/--([a-z-]+)/g)) {
      if (!flags.includes(`--${m[1]}`)) {
        report("R2", `${name}: the synopsis advertises \`--${m[1]}\`, which the doctor does not print`);
      }
    }
  }
}

// R3 — every DSH_* name the docs use must exist in code. Scanning the whole
// src/ and scripts/ trees keeps the truth set derivation-free: a variable
// renamed in code fails here until its doc mentions follow.
const truthVars = new Set();
/** Walk one directory recursively and collect code files (.ts, .mjs, .sh).
 * @param {string} directory - directory to walk. */
const scanVarsIn = (directory) => {
  for (const entry of readdirSync(directory, { withFileTypes: true })) {
    const full = join(directory, entry.name);
    if (entry.isDirectory()) {
      scanVarsIn(full);
      continue;
    }
    if (!/\.(ts|mjs|sh)$/.test(entry.name)) continue;
    const text = read(full);
    for (const m of text.matchAll(/DSH_[A-Z_]+/g)) truthVars.add(m[0]);
  }
};
// `test/probe/` too: the probe scripts define the `DSH_*` knobs the release
// checklist names, and a checklist that cannot mention them is not a checklist.
for (const dir of ["src", "scripts", "test/probe"]) scanVarsIn(join(ROOT, dir));
for (const name of SCOPE_FILES) {
  const text = read(join(ROOT, name));
  for (const m of text.matchAll(/DSH_[A-Z_]+/g)) {
    if (!truthVars.has(m[0])) {
      report("R3", `${name}: \`${m[0]}\` appears nowhere in src/ or scripts/`);
    }
  }
}

// R4 — runnable references stay runnable.
const pkgScripts = Object.keys(JSON.parse(read(join(ROOT, "package.json"))).scripts);
for (const name of SCOPE_FILES) {
  const text = read(join(ROOT, name)).replace(/`/g, "");
  for (const m of text.matchAll(/(?:pnpm|npm) run ([a-z0-9:._-]+)/g)) {
    // Sentence punctuation can follow a command; a package script never ends in a dot.
    const target = m[1].replace(/\.+$/, "");
    if (!pkgScripts.includes(target)) {
      report("R4", `${name}: \`pnpm run ${target}\` is not a package.json script`);
    }
  }
  for (const m of text.matchAll(/scripts\/[A-Za-z0-9._/-]+\.(?:mjs|sh|ps1)/g)) {
    if (!existsSync(join(ROOT, m[0]))) {
      report("R4", `${name}: \`${m[0]}\` does not exist`);
    }
  }
}

// R5 — the pairs stay complete against each other.
const headingCount = (text) => stripFences(text).match(/^## /gm)?.length ?? 0;
for (const [en, zh] of PAIRS) {
  if (SUMMARY_ZH.has(zh)) continue;
  const enText = read(join(ROOT, en));
  const zhText = read(join(ROOT, zh));
  const [enHeadings, zhHeadings] = [headingCount(enText), headingCount(zhText)];
  if (enHeadings !== zhHeadings) {
    report("R5", `${en} / ${zh}: ${enHeadings} vs ${zhHeadings} \`##\` headings`);
  }
}

// The README pair's documentation table: the link basenames must match, so
// adding a row on one side without the other fails.
const sectionRows = (text, header) => {
  const start = text.indexOf(header);
  if (start === -1) return null;
  const section = text.slice(start).split("\n## ", 1)[0];
  // A bilingual pair names the same document in the reader's language; compare
  // the logical target so `X.zh.md` and `X.md` count as the same row.
  return [...section.matchAll(/\]\(([^)]+)\)/g)].map((m) => m[1].split("/").pop().replace(/\.zh\.md$/, ".md"));
};
const readmeDocRows = (file) => {
  const text = stripFences(read(join(ROOT, file)));
  return sectionRows(text, "## Documentation") ?? sectionRows(text, "## 文档");
};
const [enRows, zhRows] = [readmeDocRows(PAIRS[0][0]), readmeDocRows(PAIRS[0][1])];
if (enRows === null || zhRows === null) {
  report("R5", "README pair: the documentation table section was not found");
} else {
  const sorted = (rows) => [...rows].sort().join(",");
  if (sorted(enRows) !== sorted(zhRows)) {
    report("R5", "README pair: documentation-table rows differ");
  }
}

// The CONFIGURATION pair's first-cell keys: every table row whose first cell
// is a backticked name. A key documented on one side only fails here.
const configKeys = (file) =>
  [...stripFences(read(join(ROOT, file))).matchAll(/^\|\s*`([^`]+)`\s*\|/gm)].map(
    (m) => m[1],
  );
const [enKeys, zhKeys] = PAIRS[2].map(configKeys);
if ([...enKeys].sort().join(",") !== [...zhKeys].sort().join(",")) {
  const onlyEn = enKeys.filter((k) => !zhKeys.includes(k));
  const onlyZh = zhKeys.filter((k) => !enKeys.includes(k));
  const detail = [
    onlyEn.length > 0 && `EN only: ${[...new Set(onlyEn)].join(", ")}`,
    onlyZh.length > 0 && `zh only: ${[...new Set(onlyZh)].join(", ")}`,
  ]
    .filter(Boolean)
    .join("; ");
  report("R5", `CONFIGURATION pair: first-cell keys differ (${detail})`);
}

// R5b — per-section config-key parity in CONFIGURATION pair: a paragraph update
// that mentions a config key on one language side without updating the matching
// section on the other side drifts silently even when table rows stay aligned.
{
  const trackedKeys = [...Object.keys(CONFIG_VALUE_SETS), "writableRoots", "denyReads", "allowDevices"];
  const keyMentionRe = new RegExp(`\`(${trackedKeys.join("|")})\``, "gu");
  /** @param {string} file */
  const sectionKeySets = (file) =>
    stripFences(read(join(ROOT, file)))
      .split(/^## /m)
      .slice(1)
      .map((section) => [...new Set([...section.matchAll(keyMentionRe)].map((m) => m[1]))].sort());
  const [enSections, zhSections] = PAIRS[2].map(sectionKeySets);
  if (enSections.length === zhSections.length) {
    for (let i = 0; i < enSections.length; i += 1) {
      const enSet = enSections[i];
      const zhSet = zhSections[i];
      if (enSet.join(",") !== zhSet.join(",")) {
        const onlyEn = enSet.filter((k) => !zhSet.includes(k));
        const onlyZh = zhSet.filter((k) => !enSet.includes(k));
        const detail = [
          onlyEn.length > 0 && `EN only: ${onlyEn.join(", ")}`,
          onlyZh.length > 0 && `zh only: ${onlyZh.join(", ")}`,
        ]
          .filter(Boolean)
          .join("; ");
        report("R5", `CONFIGURATION pair section #${i + 1}: mentioned config keys differ (${detail})`);
      }
    }
  }
}

// R7 — the architecture docs' module layout stays aligned with src/*.ts.
{
  const actual = readdirSync(join(ROOT, "src"))
    .filter((file) => file.endsWith(".ts"))
    .sort();
  const actualSet = new Set(actual);
  for (const name of ["docs/ARCHITECTURE.md", "docs/ARCHITECTURE.zh.md"]) {
    const text = read(join(ROOT, name));
    const match = text.match(/(?:The modules, in alphabetical order:|模块按字母顺序排列：)\s*```text\n([\s\S]*?)\n```/u);
    if (match === null) {
      report("R7", `${name}: the module layout block was not found`);
      continue;
    }
    const listed = [...match[1].matchAll(/^src\/([A-Za-z0-9._-]+\.ts)\b/gm)].map((m) => m[1]);
    const counts = new Map();
    for (const item of listed) counts.set(item, (counts.get(item) ?? 0) + 1);
    for (const [item, count] of counts) {
      if (count > 1) report("R7", `${name}: src/${item} is listed ${count} times`);
    }
    const listedSet = new Set(listed);
    for (const item of actual) {
      if (!listedSet.has(item)) report("R7", `${name}: missing src/${item}`);
    }
    for (const item of listedSet) {
      if (!actualSet.has(item)) report("R7", `${name}: lists unknown src/${item}`);
    }
  }
}

// R11 — every top-level Schemastery Config key exported by shipped `./lib/*.js`
// subpaths is documented in both CONFIGURATION.zh.md and CONFIGURATION.md.
let schemaKeyCount = 0;
{
  const MAJOR_SCHEMA_TABLE_EXPORTS = new Set([
    "./environment-wsl",
    "./environment-wsl-config",
    "./shell",
    "./fs",
    "./fs-routing",
    "./sandbox-provider",
    "./subprocess",
  ]);
  const pkg = JSON.parse(read(join(ROOT, "package.json")));
  const extractSchemaKeys = (schema, out = new Set()) => {
    // Schemastery schemas are callable functions carrying dict/list/inner metadata.
    if (!schema || (typeof schema !== "object" && typeof schema !== "function")) return out;
    if (schema.dict && typeof schema.dict === "object") {
      for (const k of Object.keys(schema.dict)) out.add(k);
    }
    if (Array.isArray(schema.list)) {
      for (const sub of schema.list) extractSchemaKeys(sub, out);
    }
    if (schema.inner) extractSchemaKeys(schema.inner, out);
    return out;
  };
  const docStats = ["docs/CONFIGURATION.zh.md", "docs/CONFIGURATION.md"].map((name) => {
    const text = stripFences(read(join(ROOT, name)));
    const mentions = new Set([...text.matchAll(/`([a-zA-Z][a-zA-Z0-9_-]*)`/g)].map((m) => m[1]));
    const tableKeyCells = new Set();
    for (const line of text.split("\n")) {
      if (!line.startsWith("|")) continue;
      const cells = line.split("|");
      for (const cell of [cells[1], cells[2]]) {
        for (const m of (cell ?? "").matchAll(/`([a-zA-Z][a-zA-Z0-9_-]*)`/g)) {
          tableKeyCells.add(m[1]);
        }
      }
    }
    return { name, mentions, tableKeyCells };
  });
  for (const [subpath, target] of Object.entries(pkg.exports ?? {})) {
    const def = typeof target === "string" ? target : target?.default;
    if (typeof def !== "string" || !def.startsWith("./lib/") || !def.endsWith(".js")) continue;
    const mod = await import(pathToFileURL(join(ROOT, def)).href);
    const schemas = [];
    if (mod.Config) schemas.push(mod.Config);
    if (mod.default?.Config && mod.default.Config !== mod.Config) schemas.push(mod.default.Config);
    for (const [k, v] of Object.entries(mod)) {
      if (k !== "default" && k !== "Config" && v?.Config && !schemas.includes(v.Config)) {
        schemas.push(v.Config);
      }
    }
    if (schemas.length === 0) continue;
    const keys = new Set();
    for (const schema of schemas) extractSchemaKeys(schema, keys);
    schemaKeyCount += keys.size;
    for (const key of keys) {
      for (const doc of docStats) {
        if (!doc.mentions.has(key)) {
          report("R11", `${doc.name}: ${subpath} Config key \`${key}\` is not mentioned anywhere`);
        } else if (MAJOR_SCHEMA_TABLE_EXPORTS.has(subpath) && !doc.tableKeyCells.has(key)) {
          report("R11", `${doc.name}: ${subpath} Config key \`${key}\` has no table-key cell`);
        }
      }
    }
  }
  if (schemaKeyCount === 0) {
    report("R11", "no Schemastery Config keys were extracted from package exports");
  }
}

// R12 — release notes are Chinese first, then English.
for (const drift of auditChangelogBilingual(read(join(ROOT, "CHANGELOG.md")))) {
  report("R12", drift);
}

for (const line of drifts) console.log(`DRIFT  ${line}`);
console.log(
  `doc consistency: ${SCOPE_FILES.length} files, ${PAIRS.length} pairs, ` +
    `${schemaKeyCount} schema keys, ${drifts.length} drift(s)`,
);
process.exit(drifts.length === 0 ? 0 : 1);
