#!/usr/bin/env node
/**
 * Check the WSL presets against the published DSH package for the pinned line.
 *
 * `preset-sync` and the Layer B test compare `preset-wsl` /
 * `preset-wsl-exec-host` with a snapshot committed in this repository. That
 * only proves internal consistency: copying a newer upstream `master`
 * preset into BOTH the snapshot and the presets kept every local test green
 * even though the released rc.4 app did not ship `progress-updates`, so
 * `wsl-exec-host` could not mount. The published `@deepseek-ai/dsh-web-app`
 * package is the artifact a real profile runs, so this check treats it as the
 * source of truth:
 *
 *   1. the local snapshot is byte-for-byte the package's
 *      `presets/standard.patch.yml`;
 *   2. the local manifest metadata (`test/fixtures/dsh-web-app-<line>.manifest.json`)
 *      matches the tarball's `package.json`, its preset hash and dependencies;
 *   3. every enabled non-plugin module a WSL preset mounts belongs to a
 *      package `dsh-web-app` depends on (so the host can actually resolve it).
 *
 *   node scripts/check-preset-release.mjs [--tarball <file>] [--json]
 *
 * CI runs this on pushes and pull requests. Tests in `test/` only read the
 * committed manifest, so the unit suite stays offline; the manifest is
 * checked against the registry tarball here, not taken on trust.
 *
 * @module dsh-plugin-wsl/scripts/check-preset-release
 */
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { barePackageName } from "./peer-graph.mjs";
import { parsePatch, pinnedLine, snapshotPath } from "./preset-sync.mjs";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
export const WEB_APP = "@deepseek-ai/dsh-web-app";
export const PRESET_IDS = Object.freeze(["preset-wsl", "preset-wsl-exec-host"]);
const OWN_MODULE_PREFIX = "dsh-plugin-wsl-env/";

/**
 * Where the committed metadata extracted from the published package lives.
 * @param {string} line - the harness version.
 * @returns {string} the manifest path.
 */
export const manifestPath = (line) => join(ROOT, "test", "fixtures", `dsh-web-app-${line}.manifest.json`);

/** @param {string} text - file content. @returns {string} LF-normalized content. */
const normalized = (text) => text.replace(/\r\n/gu, "\n");

/** @param {string} text - file content. @returns {string} lowercase hex digest. */
const sha256 = (text) => createHash("sha256").update(text).digest("hex");

/**
 * Package name part of a module specifier, dropping a subpath export.
 * @param {string} specifier - e.g. `@deepseek-ai/dsh-tool-fs/read` or `pkg/sub`.
 * @returns {string} the package name.
 */
export const packageNameOf = barePackageName;

/**
 * One plugin row as parsed from YAML.
 * @typedef {Record<string, unknown>} Row
 */

/**
 * Enabled non-plugin modules mounted by the two WSL presets, nested groups
 * included. `cordis:*` rows are structural, and `dsh-plugin-wsl-env/*` rows
 * are the plugin's own exports (covered by the build and its tests).
 * @param {unknown} patch - parsed `cordis.patch.yml`.
 * @returns {Array<{ preset: string, rowId: string, module: string }>} the module rows.
 */
export function presetModules(patch) {
  const entries = Array.isArray(patch) ? patch : [];
  /** @type {unknown[]} */
  const inserts = entries.flatMap((entry) => {
    if (entry === null || typeof entry !== "object") return [];
    const insert = /** @type {Row} */ (entry).insert;
    return Array.isArray(insert) ? insert : [];
  });
  /** @type {Array<{ preset: string, rowId: string, module: string }>} */
  const found = [];
  for (const preset of PRESET_IDS) {
    const declared = inserts.find((entry) => entry !== null && typeof entry === "object" && /** @type {Row} */ (entry).id === preset);
    if (declared === undefined) continue;
    const config = /** @type {Row} */ (declared).config;
    const plugins = config !== null && typeof config === "object" && Array.isArray(/** @type {Row} */ (config).plugins)
      ? /** @type {Row} */ (config).plugins
      : [];
    /**
     * @param {unknown[]} rows - plugin rows at this nesting level.
     * @param {boolean} parentDisabled - whether an ancestor group is disabled.
     */
    const walk = (rows, parentDisabled) => {
      for (const value of rows) {
        if (value === null || typeof value !== "object") continue;
        const row = /** @type {Row} */ (value);
        const disabled = parentDisabled || row.disabled === true;
        if (Array.isArray(row.config)) walk(row.config, disabled);
        if (disabled || typeof row.name !== "string") continue;
        if (row.name.startsWith("cordis:") || row.name.startsWith(OWN_MODULE_PREFIX)) continue;
        found.push({ preset, rowId: typeof row.id === "string" ? row.id : "(unnamed)", module: row.name });
      }
    };
    walk(plugins, false);
  }
  return found;
}

/**
 * Upstream modules the plugin's own Layer B preset group mounts even though
 * the published web-app manifest does not list them as direct dependencies:
 * the desktop app bundles these LSP packages, and the plugin pins the same
 * release line in its devDependencies for offline tests. They are verified
 * by the LSP adapter tests and the real-desktop acceptance record.
 */
export const OPTIONAL_PRESET_MODULES = new Set([
  "@deepseek-ai/dsh-lsp",
  "@deepseek-ai/dsh-lsp-stdio",
  "@deepseek-ai/dsh-tool-lsp",
]);

/**
 * @typedef {object} ReleaseManifest
 * @property {unknown} name - package name.
 * @property {unknown} version - package version.
 * @property {unknown} standardPresetSha256 - LF-normalized preset digest.
 * @property {unknown} dependencies - dependency name → version map.
 */

/**
 * Problems with the committed manifest metadata relative to the published
 * package tarball. Empty when the manifest is an accurate extraction.
 * @param {string} line - the pinned harness version.
 * @param {ReleaseManifest} manifest - committed metadata.
 * @param {{ name?: unknown, version?: unknown, dependencies?: Record<string, string> }} publishedPackage - tarball package.json.
 * @param {string} publishedPresetText - tarball `presets/standard.patch.yml`.
 * @returns {string[]} human-readable problems.
 */
export function manifestProblems(line, manifest, publishedPackage, publishedPresetText) {
  /** @type {string[]} */
  const problems = [];
  if (manifest.name !== WEB_APP || manifest.version !== line) {
    problems.push(`manifest names ${String(manifest.name)}@${String(manifest.version)}, expected ${WEB_APP}@${line}`);
  }
  if (publishedPackage.name !== WEB_APP || publishedPackage.version !== line) {
    problems.push(`tarball is ${String(publishedPackage.name)}@${String(publishedPackage.version)}, expected ${WEB_APP}@${line}`);
  }
  const expectedHash = sha256(normalized(publishedPresetText));
  if (manifest.standardPresetSha256 !== expectedHash) {
    problems.push(`manifest standardPresetSha256 is ${String(manifest.standardPresetSha256)}, published preset hashes to ${expectedHash}`);
  }
  const manifestDeps = manifest.dependencies !== null && typeof manifest.dependencies === "object"
    ? /** @type {Record<string, unknown>} */ (manifest.dependencies)
    : {};
  const publishedDeps = publishedPackage.dependencies ?? {};
  const missing = Object.keys(publishedDeps).filter((name) => !(name in manifestDeps));
  const extra = Object.keys(manifestDeps).filter((name) => !(name in publishedDeps));
  if (missing.length > 0 || extra.length > 0) {
    problems.push(`manifest dependencies differ from ${WEB_APP}@${line} (missing ${missing.join(", ") || "none"}; extra ${extra.join(", ") || "none"})`);
  }
  return problems;
}

/**
 * Problems with the committed snapshot and WSL presets relative to the
 * published artifact metadata. Empty when both presets can resolve every
 * module from what `dsh-web-app` ships.
 * @param {object} input - the files to compare.
 * @param {string} input.line - the pinned harness version.
 * @param {string} input.fixtureText - committed standard preset snapshot.
 * @param {string} input.patchText - committed `cordis.patch.yml`.
 * @param {ReleaseManifest} input.manifest - committed published-package metadata.
 * @param {string} [input.publishedPresetText] - tarball `presets/standard.patch.yml`, when available.
 * @returns {string[]} human-readable problems.
 */
export function publishedPresetProblems({ line, fixtureText, patchText, manifest, publishedPresetText }) {
  /** @type {string[]} */
  const problems = [];
  if (manifest.name !== WEB_APP || manifest.version !== line) {
    problems.push(`manifest names ${String(manifest.name)}@${String(manifest.version)}, expected ${WEB_APP}@${line}`);
  }
  const fixture = normalized(fixtureText);
  if (sha256(fixture) !== manifest.standardPresetSha256) {
    problems.push(`snapshot test/fixtures/standard.patch.dsh-${line}.yml is not the published ${WEB_APP}@${line} standard preset (sha256 ${sha256(fixture)} != ${String(manifest.standardPresetSha256)})`);
  }
  if (publishedPresetText !== undefined && fixture !== normalized(publishedPresetText)) {
    problems.push(`snapshot test/fixtures/standard.patch.dsh-${line}.yml differs from ${WEB_APP}@${line}'s presets/standard.patch.yml`);
  }
  const manifestDeps = manifest.dependencies !== null && typeof manifest.dependencies === "object"
    ? /** @type {Record<string, unknown>} */ (manifest.dependencies)
    : {};
  const modules = presetModules(parsePatch(patchText));
  const present = new Set(modules.map((entry) => entry.preset));
  for (const preset of PRESET_IDS) {
    if (!present.has(preset)) problems.push(`preset ${preset} has no resolvable plugin rows in cordis.patch.yml`);
  }
  for (const entry of modules) {
    const pkg = packageNameOf(entry.module);
    if (OPTIONAL_PRESET_MODULES.has(pkg)) continue;
    if (!(pkg in manifestDeps)) {
      problems.push(`${entry.preset} row "${entry.rowId}" uses ${entry.module}, but ${WEB_APP}@${line} does not depend on ${pkg}`);
    }
  }
  return problems;
}

/**
 * Read the two published artifacts from a packed tarball.
 * @param {string} tarball - npm tarball path.
 * @returns {{ publishedPackage: { name?: unknown, version?: unknown, dependencies?: Record<string, string> }, publishedPresetText: string }} the package.json and preset.
 */
export function readPublishedTarball(tarball) {
  /** @param {string} member - archive member path. @returns {string} its content. */
  const read = (member) => {
    const run = spawnSync("tar", ["-xOf", tarball, member], { encoding: "utf8", maxBuffer: 16 * 1024 * 1024 });
    if (run.error !== undefined) throw run.error;
    if (run.status !== 0) throw new Error(`tar could not read ${member} from ${tarball}: ${(run.stderr ?? "").trim()}`);
    return run.stdout;
  };
  return {
    publishedPackage: JSON.parse(read("package/package.json")),
    publishedPresetText: read("package/presets/standard.patch.yml"),
  };
}

/**
 * Download the published web-app tarball for one line.
 * @param {string} line - exact harness version.
 * @returns {{ tarball: string, cleanup: () => void }} the tarball path and its temporary directory cleanup.
 */
function packPublished(line) {
  const dir = mkdtempSync(join(tmpdir(), "dsh-preset-release-"));
  const cleanup = () => { rmSync(dir, { recursive: true, force: true }); };
  const run = spawnSync("npm", ["pack", `${WEB_APP}@${line}`, "--pack-destination", dir], {
    encoding: "utf8",
    timeout: 120_000,
    shell: process.platform === "win32",
  });
  if (run.error !== undefined) {
    cleanup();
    throw run.error;
  }
  if (run.status !== 0) {
    cleanup();
    throw new Error(`npm pack ${WEB_APP}@${line} failed: ${(run.stderr ?? run.stdout ?? "").trim()}`);
  }
  const filename = (run.stdout ?? "").trim().split(/\r?\n/u).at(-1) ?? "";
  const tarball = join(dir, filename);
  if (!filename.endsWith(".tgz") || !existsSync(tarball)) {
    cleanup();
    throw new Error(`npm pack ${WEB_APP}@${line} did not produce a readable tarball (output: ${(run.stdout ?? "").trim()})`);
  }
  return { tarball, cleanup };
}

/**
 * Run the check.
 * @param {string[]} argv - arguments after the script path.
 * @returns {number} 0 when clean, 1 on a problem, 2 on a usage error.
 */
export function main(argv) {
  /** @type {string | undefined} */
  let tarballArg;
  let json = false;
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === "--tarball") {
      tarballArg = argv[index + 1];
      if (tarballArg === undefined) {
        console.error("check-preset-release: --tarball needs a file");
        return 2;
      }
      index += 1;
    } else if (arg === "--json") {
      json = true;
    } else {
      console.error(`check-preset-release: unknown argument "${arg ?? ""}"`);
      return 2;
    }
  }
  const line = pinnedLine(JSON.parse(readFileSync(join(ROOT, "package.json"), "utf8")));
  const manifestFile = manifestPath(line);
  if (!existsSync(manifestFile)) {
    console.error(`check-preset-release: no manifest for the pinned line ${line}: ${manifestFile}`);
    return 1;
  }
  const manifest = /** @type {ReleaseManifest} */ (JSON.parse(readFileSync(manifestFile, "utf8")));
  let packed;
  try {
    packed = tarballArg === undefined ? packPublished(line) : { tarball: resolve(tarballArg), cleanup: () => {} };
    const { publishedPackage, publishedPresetText } = readPublishedTarball(packed.tarball);
    const modules = presetModules(parsePatch(readFileSync(join(ROOT, "cordis.patch.yml"), "utf8")));
    const problems = [
      ...manifestProblems(line, manifest, publishedPackage, publishedPresetText),
      ...publishedPresetProblems({
        line,
        fixtureText: readFileSync(snapshotPath(line), "utf8"),
        patchText: readFileSync(join(ROOT, "cordis.patch.yml"), "utf8"),
        manifest,
        publishedPresetText,
      }),
    ];
    if (json) {
      process.stdout.write(`${JSON.stringify({ ok: problems.length === 0, line, package: `${WEB_APP}@${line}`, moduleRows: modules.length, problems }, null, 2)}\n`);
    } else if (problems.length === 0) {
      console.log(`ok: ${PRESET_IDS.join(", ")} and the snapshot match the published ${WEB_APP}@${line} (${modules.length} module rows resolvable)`);
    } else {
      console.log(`check-preset-release: ${problems.length} problem(s) against the published ${WEB_APP}@${line}:`);
      for (const problem of problems) console.log(`  - ${problem}`);
    }
    return problems.length === 0 ? 0 : 1;
  } catch (error) {
    console.error(`check-preset-release: ${error instanceof Error ? error.message : String(error)}`);
    return 1;
  } finally {
    packed?.cleanup();
  }
}

if (process.argv[1] !== undefined && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  process.exitCode = main(process.argv.slice(2));
}
