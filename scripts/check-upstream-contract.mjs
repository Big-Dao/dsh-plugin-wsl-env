#!/usr/bin/env node
/**
 * Upstream contract verifier (Plugin Verifier + upgrade-guide audit).
 *
 * Cross-checks this plugin against a real upstream `deepseek-harness` tree to
 * catch breaking host/client composition drift that mocked unit tests miss:
 *
 *   1. Composition check: `dsh-base` + `dsh-web-app` + this plugin's
 *      `cordis.patch.yml` composes through the real `applyEntryPatches`
 *      algorithm with zero missing-target warnings and zero duplicate row ids.
 *   2. Dual-face disable audit: every row this plugin sets `disabled: true` on
 *      is checked in upstream `packages/`. If the disabled package declares a
 *      `dsh.client` browser half, this plugin must declare a verified frontend
 *      compensation (`COMPENSATED_DUAL_FACE_DISABLES`), preventing silent UI
 *      loss such as the 0.2.3-alpha.4 `directory-picker-auto` split.
 *   3. Client slot/Factory/context-menu contract check: every slot passed to
 *      `ctx.slots.inject(...)` (plus `DIRECTORY_FLOW_SLOTS`), every external
 *      Component Factory passed to `renderFactorySlot(...)`, and every
 *      `contextMenus.register` target used in `client/` is verified against
 *      upstream `slot-catalog.ts` and client packages.
 *   4. Standard-preset parity: runs `preset-sync`'s `parityDiffs` against
 *      upstream `packages/bundle/web-app/presets/standard.patch.yml`.
 *   5. Upgrade-guide ledger check: lists any `docs/upgrade-guide/v*` entries
 *      at or above the plugin's peer floor that are not yet in
 *      `REVIEWED_UPGRADE_GUIDES`.
 *   6. Spawn-seam check: asserts upstream `LocalBashExecutor.spawnSpec` is
 *      still a private method with the arity this plugin's `SpawnSeamExecutor`
 *      bridge declares, and that the built artifact still derives
 *      `inheritedSpawnSpec` from the upstream prototype.
 *   7. fsio-mirror check: asserts the upstream `fs-local` fsio module still
 *      exports the four helpers this plugin mirrors or calls.
 *   8. Execution-host tool check: asserts the upstream tools this plugin's
 *      WSL host example relies on still declare `host: 'bound'`, so a selected
 *      execution host can route them.
 *
 *   node scripts/check-upstream-contract.mjs [--upstream <dir>] [--json] [--strict-upgrades]
 *
 * @module dsh-plugin-wsl/scripts/check-upstream-contract
 */
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { applyEntryPatches, parseEntryYaml } from "@deepseek-ai/cordis-plugin-include";
import { compareVersions } from "./doctor.mjs";
import { parityDiffs, parsePatch, pinnedLine } from "./preset-sync.mjs";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const CLIENT_DIR = join(ROOT, "client");

/**
 * Upstream rows disabled by `cordis.patch.yml` that are allowed to own a
 * `dsh.client` browser half ONLY because this plugin supplies explicit
 * browser-side compensation.
 *
 * @type {Readonly<Record<string, { readonly packageName: string, readonly compensatedBy: string }>>}
 */
export const COMPENSATED_DUAL_FACE_DISABLES = Object.freeze({
  "directory-picker": Object.freeze({
    packageName: "@deepseek-ai/dsh-host-directory-picker-auto",
    compensatedBy: "client/directory-flow.js",
  }),
});

/** The document a spawn-seam failure points the operator at. */
export const SPAWN_SEAM_DOC = "docs/UPSTREAM-SPAWN-SEAM.md";

/**
 * The `fs-local` fsio exports this plugin's replica must stay aligned with.
 * The text mechanics are mirrored in `src/fsio-text.ts`; the windowed and
 * streamed reads are called through the distro's own substrate.
 *
 * @type {readonly string[]}
 */
export const FSIO_MIRROR_EXPORTS = Object.freeze([
  "localFileOperation",
  "expandHomePrefix",
  "readByteWindow",
  "streamWholeText",
]);

/**
 * Tools that must keep `host: 'bound'` upstream for the WSL execution-host
 * example to route them. Omitted tools are local-only under host selection;
 * this list is the core machine-touching surface, not every tool.
 *
 * @type {Readonly<Record<string, string>>}
 */
export const EXEC_HOST_BOUND_SOURCES = Object.freeze({
  bash: "packages/shell/tool-bash/src/index.ts",
  read: "packages/fs/tool-fs/src/read.ts",
  write: "packages/fs/tool-fs/src/write.ts",
  edit: "packages/fs/tool-fs/src/edit.ts",
  apply_patch: "packages/fs/tool-fs/src/apply-patch.ts",
  read_image: "packages/fs/tool-fs/src/read-image.ts",
  glob: "packages/fs/tool-fs-search/src/glob.ts",
  grep: "packages/fs/tool-fs-search/src/grep.ts",
  run_code: "packages/core/tool-registry-ptc/src/index.ts",
});

/**
 * Upgrade-guide slugs (`<versionDir>/<slug>`) already audited against this
 * plugin. Any new guide introduced at or above the peer floor is reported.
 *
 * @type {ReadonlySet<string>}
 */
export const REVIEWED_UPGRADE_GUIDES = new Set([
  "v0.3.0-alpha.1/client-ui-rewind-removed",
  "v0.2.3-alpha.3/chat-node-presentation-hook",
  "v0.2.3-alpha.3/cordis-emit-error-isolation",
  "v0.2.3-alpha.3/cordis-listener-removal-snapshot",
  "v0.2.3-alpha.3/cua-application-authorization",
  "v0.2.3-alpha.3/cua-macos-other-spaces",
  "v0.2.3-alpha.3/cua-macos-window-obscured",
  "v0.2.3-alpha.3/cua-system-input-default",
  "v0.2.3-alpha.3/desktop-files-remote",
  "v0.2.3-alpha.3/desktop-three-channels",
  "v0.2.3-alpha.3/directory-picker-composition",
  "v0.2.3-alpha.3/environment-protocol-1",
  "v0.2.3-alpha.3/liveshare-plugin-offer-waits-for-bundles",
  "v0.2.3-alpha.3/macos-cua-foreground-input",
  "v0.2.3-alpha.3/message-feedback-live-sessions",
  "v0.2.3-alpha.3/models-remote",
  "v0.2.3-alpha.3/pi-ai-model-catalog",
  "v0.2.3-alpha.3/pi-ai-request-defaults",
  "v0.2.3-alpha.3/ptc-state-loss",
  "v0.2.3-alpha.3/session-construction-data",
  "v0.2.3-alpha.3/session-data-package",
  "v0.2.3-alpha.3/session-empty-seed",
  "v0.2.3-alpha.3/session-panel-indicator-removed",
  "v0.2.3-alpha.3/session-store-package",
  "v0.2.3-alpha.3/tool-call-parent",
]);

/** @typedef {Record<string, unknown>} Row */
/** @typedef {NonNullable<Parameters<typeof applyEntryPatches>[1]>} PatchList */

/**
 * @typedef {object} UpstreamPackageInfo
 * @property {string} dir - package directory path.
 * @property {Record<string, unknown>} manifest - parsed `package.json`.
 */

/**
 * Strip a subpath specifier down to its npm package name.
 * @param {string} specifier - loader row `name` value.
 * @returns {string} bare npm package name.
 */
export function packageNameOf(specifier) {
  if (specifier.startsWith("@")) {
    const parts = specifier.split("/");
    return parts.length >= 2 ? `${parts[0]}/${parts[1]}` : specifier;
  }
  const slash = specifier.indexOf("/");
  return slash === -1 ? specifier : specifier.slice(0, slash);
}

/**
 * Extract the parenthesized body that starts at `openIndex`, matching nested
 * parentheses so a parameter list is never truncated.
 *
 * @param {string} source - text containing the opening parenthesis.
 * @param {number} openIndex - index of the opening `(`.
 * @returns {string | undefined} the body without the outer parentheses, or
 *   `undefined` when the list is unbalanced.
 */
function balancedParenBody(source, openIndex) {
  let depth = 0;
  for (let index = openIndex; index < source.length; index += 1) {
    const char = source[index];
    if (char === "(") depth += 1;
    else if (char === ")") {
      depth -= 1;
      if (depth === 0) return source.slice(openIndex + 1, index);
    }
  }
  return undefined;
}

/**
 * Count a declaration's parameters without being fooled by commas inside
 * nested types, tuples, or object type literals.
 *
 * @param {string} parameters - the parameter list without outer parentheses.
 * @returns {number} top-level parameter count.
 */
function countParameters(parameters) {
  let depth = 0;
  let count = 0;
  let hasToken = false;
  for (const char of parameters) {
    if (char === "(" || char === "[" || char === "{") depth += 1;
    else if (char === ")" || char === "]" || char === "}") depth -= 1;
    if (char === "," && depth === 0) {
      count += 1;
      hasToken = false;
    } else if (!/\s/u.test(char)) {
      hasToken = true;
    }
  }
  if (hasToken) count += 1;
  return count;
}

/**
 * Audit the private `spawnSpec` seam this plugin subclasses and overrides.
 *
 * The upstream member is TypeScript-private and unexported, so the only
 * durable contract is its source shape plus the arity of this plugin's
 * type-level bridge. A signature change, an access-modifier change, or a
 * generated artifact that no longer binds the inherited implementation would
 * otherwise surface as a silent `lib/` mismatch at runtime.
 *
 * @param {string} upstreamDir - root of a `deepseek-harness` checkout.
 * @param {string} [pluginRoot] - plugin repository root.
 * @returns {{ errors: string[], upstreamArity: number | undefined, pluginArity: number | undefined }} spawn-seam verdict.
 */
export function auditSpawnSeam(upstreamDir, pluginRoot = ROOT) {
  /** @type {string[]} */
  const errors = [];
  const upstreamPath = join(upstreamDir, "packages", "shell", "bash-local", "src", "index.ts");
  if (!existsSync(upstreamPath)) {
    errors.push(`missing upstream bash-local source at ${upstreamPath}; see ${SPAWN_SEAM_DOC}`);
    return { errors, upstreamArity: undefined, pluginArity: undefined };
  }
  const upstreamText = readFileSync(upstreamPath, "utf8");
  const classAt = upstreamText.search(/export\s+class\s+LocalBashExecutor\b/u);
  if (classAt === -1) {
    errors.push(`upstream LocalBashExecutor class not found in ${upstreamPath}; see ${SPAWN_SEAM_DOC}`);
    return { errors, upstreamArity: undefined, pluginArity: undefined };
  }
  const classText = upstreamText.slice(classAt);
  const declaration = /^\s*(?:(private|protected|public)\s+)?spawnSpec\s*\(/mu.exec(classText);
  if (declaration === null) {
    errors.push(`upstream LocalBashExecutor.spawnSpec declaration not found; see ${SPAWN_SEAM_DOC}`);
    return { errors, upstreamArity: undefined, pluginArity: undefined };
  }
  const modifier = declaration[1];
  if (modifier !== "private") {
    errors.push(
      `upstream LocalBashExecutor.spawnSpec is declared ${modifier ?? "without an access modifier"} instead of private; ` +
        `this plugin's override relies on the private seam — see ${SPAWN_SEAM_DOC}`,
    );
  }
  const upstreamOpen = classText.indexOf("(", declaration.index);
  const upstreamParams = upstreamOpen === -1 ? undefined : balancedParenBody(classText, upstreamOpen);
  const upstreamArity = upstreamParams === undefined ? undefined : countParameters(upstreamParams);
  if (upstreamArity === undefined) {
    errors.push(`upstream LocalBashExecutor.spawnSpec parameter list is unbalanced; see ${SPAWN_SEAM_DOC}`);
  }

  const pluginSourcePath = join(pluginRoot, "src", "wsl-shell.ts");
  let pluginArity;
  if (!existsSync(pluginSourcePath)) {
    errors.push(`missing plugin spawn bridge at ${pluginSourcePath}; see ${SPAWN_SEAM_DOC}`);
  } else {
    const pluginText = readFileSync(pluginSourcePath, "utf8");
    const bridge = /export\s+type\s+SpawnSeamExecutor\b[\s\S]*?spawnSpec\s*:\s*\(/u.exec(pluginText);
    const pluginOpen = bridge === null ? -1 : bridge.index + bridge[0].lastIndexOf("(");
    const pluginParams = pluginOpen === -1 ? undefined : balancedParenBody(pluginText, pluginOpen);
    if (pluginParams === undefined) {
      errors.push(`plugin SpawnSeamExecutor.spawnSpec declaration not found in ${pluginSourcePath}; see ${SPAWN_SEAM_DOC}`);
    } else {
      pluginArity = countParameters(pluginParams);
    }
  }
  if (upstreamArity !== undefined && pluginArity !== undefined && upstreamArity !== pluginArity) {
    errors.push(
      `upstream LocalBashExecutor.spawnSpec takes ${upstreamArity} parameter(s) but SpawnSeamExecutor declares ${pluginArity}; ` +
        `update the bridge — see ${SPAWN_SEAM_DOC}`,
    );
  }

  const artifactPath = join(pluginRoot, "lib", "wsl-shell.js");
  if (!existsSync(artifactPath)) {
    errors.push(`built artifact ${artifactPath} is missing (run pnpm run build); see ${SPAWN_SEAM_DOC}`);
  } else {
    const artifactText = readFileSync(artifactPath, "utf8");
    if (!/const\s+inheritedSpawnSpec\s*=\s*LocalBashExecutor\.prototype\.spawnSpec\b/u.test(artifactText)) {
      errors.push(
        `built artifact ${artifactPath} does not bind inheritedSpawnSpec from LocalBashExecutor.prototype.spawnSpec; ` +
          `run pnpm run build and inspect the override — see ${SPAWN_SEAM_DOC}`,
      );
    }
  }
  return { errors, upstreamArity, pluginArity };
}

/**
 * Audit the upstream `fs-local` fsio module for the exports this plugin
 * mirrors (`src/fsio-text.ts`) or calls through the distro substrate.
 *
 * @param {string} upstreamDir - root of a `deepseek-harness` checkout.
 * @returns {{ errors: string[], found: string[] }} fsio-mirror verdict.
 */
export function auditFsioMirror(upstreamDir) {
  /** @type {string[]} */
  const errors = [];
  /** @type {string[]} */
  const found = [];
  const fsioPath = join(upstreamDir, "packages", "fs", "fs-local", "src", "fsio.ts");
  if (!existsSync(fsioPath)) {
    errors.push(`missing upstream fsio module at ${fsioPath}; see docs/UPSTREAM-FSIO-EXPORT.md`);
    return { errors, found };
  }
  const fsioText = readFileSync(fsioPath, "utf8");
  for (const name of FSIO_MIRROR_EXPORTS) {
    const exported = new RegExp(`export\\s+(?:async\\s+)?(?:function\\s*\\*?\\s+|const\\s+|let\\s+|class\\s+)${name}\\b`, "u");
    if (exported.test(fsioText)) found.push(name);
    else errors.push(`upstream fs-local/fsio.ts no longer exports ${name}; align src/fsio-text.ts — see docs/UPSTREAM-FSIO-EXPORT.md`);
  }
  return { errors, found };
}

/**
 * Audit the tools the WSL execution-host example routes. A selected execution
 * host only runs tools declaring `host: 'bound'`; if one of these drops the
 * declaration (or moves), the example silently turns that call into
 * `HOST_UNSUPPORTED`.
 *
 * @param {string} upstreamDir - root of a `deepseek-harness` checkout.
 * @returns {{ errors: string[], bound: string[] }} execution-host tool verdict.
 */
export function auditExecHostTools(upstreamDir) {
  /** @type {string[]} */
  const errors = [];
  /** @type {string[]} */
  const bound = [];
  for (const [name, relative] of Object.entries(EXEC_HOST_BOUND_SOURCES)) {
    const path = join(upstreamDir, relative);
    if (!existsSync(path)) {
      errors.push(
        `execution-host tool "${name}" source is missing at ${relative}; update scripts/check-upstream-contract.mjs — see docs/EXEC-HOST-TOOLS.md`,
      );
      continue;
    }
    const text = readFileSync(path, "utf8");
    if (/\bhost:\s*['"]bound['"]/u.test(text)) bound.push(name);
    else {
      errors.push(
        `execution-host tool "${name}" no longer declares host: 'bound' in ${relative}; ` +
          "a selected WSL host would refuse it — see docs/EXEC-HOST-TOOLS.md",
      );
    }
  }
  return { errors, bound };
}

/**
 * Format cordis `applyEntryPatches`'s `%C` warning template into plain text.
 * @param {string} message - template string.
 * @param {...unknown} args - substitution arguments.
 * @returns {string} formatted warning text.
 */
function formatPatchWarning(message, ...args) {
  let index = 0;
  return message.replace(/%C/g, () => {
    const arg = args[index];
    index += 1;
    return JSON.stringify(arg);
  });
}

/**
 * Read upstream workspace packages under `<upstreamDir>/packages` (depth <= 3).
 * @param {string} upstreamDir - root of a `deepseek-harness` checkout.
 * @returns {Map<string, UpstreamPackageInfo>} packages keyed by `manifest.name`.
 */
export function indexUpstreamPackages(upstreamDir) {
  /** @type {Map<string, UpstreamPackageInfo>} */
  const packages = new Map();
  const root = join(upstreamDir, "packages");
  if (!existsSync(root)) return packages;

  /**
   * @param {string} dir - current directory.
   * @param {number} depth - remaining recursion depth.
   */
  const walk = (dir, depth) => {
    const manifestPath = join(dir, "package.json");
    if (existsSync(manifestPath)) {
      try {
        const parsed = /** @type {Record<string, unknown>} */ (JSON.parse(readFileSync(manifestPath, "utf8")));
        if (typeof parsed.name === "string" && parsed.name.length > 0) {
          packages.set(parsed.name, { dir, manifest: parsed });
        }
      } catch {
        // Ignore non-manifest JSON fixtures under test directories.
      }
    }
    if (depth <= 0) return;
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      if (entry.name === "node_modules" || entry.name === "lib" || entry.name === "dist" || entry.name === ".git") continue;
      walk(join(dir, entry.name), depth - 1);
    }
  };

  walk(root, 3);
  return packages;
}

/**
 * Compose upstream `dsh-base` + `dsh-web-app` loader rows using cordis-include's
 * real patch application semantics.
 * @param {string} upstreamDir - root of a `deepseek-harness` checkout.
 * @returns {{ rows: Row[], warnings: string[] }} composed base+web rows and any patch warnings.
 */
export function composeUpstreamRows(upstreamDir) {
  const basePath = join(upstreamDir, "packages", "bundle", "base", "cordis.patch.yml");
  const webPath = join(upstreamDir, "packages", "bundle", "web-app", "cordis.patch.yml");
  if (!existsSync(basePath)) throw new Error(`check-upstream-contract: missing base bundle patch at ${basePath}`);
  if (!existsSync(webPath)) throw new Error(`check-upstream-contract: missing web-app bundle patch at ${webPath}`);
  /** @type {string[]} */
  const warnings = [];
  /** @type {(message: string, ...args: unknown[]) => void} */
  const warn = (message, ...args) => { warnings.push(formatPatchWarning(message, ...args)); };
  const basePatch = /** @type {PatchList} */ (parseEntryYaml(readFileSync(basePath, "utf8")));
  const webPatch = /** @type {PatchList} */ (parseEntryYaml(readFileSync(webPath, "utf8")));
  const afterBase = applyEntryPatches([], structuredClone(basePatch), warn).data;
  const afterWeb = applyEntryPatches(afterBase, structuredClone(webPatch), warn).data;
  return {
    rows: afterWeb.map((entry) => /** @type {Row} */ (/** @type {unknown} */ (entry))),
    warnings,
  };
}

/**
 * Extract all top-level row ids disabled (`disabled: true`) by a patch list.
 * @param {PatchList} pluginPatch - parsed plugin patch entries.
 * @returns {string[]} disabled row ids.
 */
export function extractDisabledIds(pluginPatch) {
  /** @type {string[]} */
  const ids = [];
  for (const entry of pluginPatch) {
    const record = /** @type {Row} */ (/** @type {unknown} */ (entry));
    if (typeof record.id === "string" && record.disabled === true) ids.push(record.id);
  }
  return ids;
}

/**
 * Compose upstream rows with this plugin's `cordis.patch.yml` and assert zero
 * skipped-patch warnings and zero duplicate row ids.
 * @param {Row[]} upstreamRows - composed `dsh-base` + `dsh-web-app` rows.
 * @param {PatchList} pluginPatch - parsed plugin `cordis.patch.yml`.
 * @returns {{ errors: string[], composed: Row[] }} composition audit verdict.
 */
export function auditComposition(upstreamRows, pluginPatch) {
  /** @type {string[]} */
  const warnings = [];
  const baseEntries = /** @type {NonNullable<Parameters<typeof applyEntryPatches>[0]>} */ (/** @type {unknown} */ (structuredClone(upstreamRows)));
  const composedRaw = applyEntryPatches(baseEntries, structuredClone(pluginPatch), (message, ...args) => {
    warnings.push(formatPatchWarning(message, ...args));
  }).data;
  const composed = composedRaw.map((entry) => /** @type {Row} */ (/** @type {unknown} */ (entry)));
  /** @type {string[]} */
  const errors = [];
  for (const warning of warnings) {
    errors.push(`composition warning: ${warning}`);
  }
  /** @type {Set<string>} */
  const seen = new Set();
  for (const row of composed) {
    if (typeof row.id !== "string") continue;
    if (seen.has(row.id)) errors.push(`duplicate composed row id "${row.id}"`);
    seen.add(row.id);
  }
  return { errors, composed };
}

/**
 * Audit every row disabled by the plugin: if its upstream package exposes a
 * browser half (`dsh.client`), require a verified entry in
 * `COMPENSATED_DUAL_FACE_DISABLES` whose compensating client file exists.
 *
 * @param {Row[]} upstreamRows - composed `dsh-base` + `dsh-web-app` rows.
 * @param {PatchList} pluginPatch - parsed plugin `cordis.patch.yml`.
 * @param {Map<string, UpstreamPackageInfo>} pkgIndex - upstream package map.
 * @param {string} [pluginRoot] - plugin repository root.
 * @returns {{ errors: string[], checked: Array<{ id: string, packageName: string, hasClient: boolean, compensated: boolean }> }} audit result.
 */
export function auditDisabledRows(upstreamRows, pluginPatch, pkgIndex, pluginRoot = ROOT) {
  /** @type {Map<string, Row>} */
  const byId = new Map();
  for (const row of upstreamRows) {
    if (typeof row.id === "string") byId.set(row.id, row);
  }
  /** @type {string[]} */
  const errors = [];
  /** @type {Array<{ id: string, packageName: string, hasClient: boolean, compensated: boolean }>} */
  const checked = [];

  for (const id of extractDisabledIds(pluginPatch)) {
    const upstreamRow = byId.get(id);
    if (upstreamRow === undefined || typeof upstreamRow.name !== "string") {
      errors.push(`disabled row "${id}" is absent from composed upstream base+web rows`);
      continue;
    }
    const pkgName = packageNameOf(upstreamRow.name);
    const pkgInfo = pkgIndex.get(pkgName);
    if (pkgInfo === undefined) {
      errors.push(`disabled row "${id}" references package "${pkgName}", which was not found under upstream packages/`);
      continue;
    }
    const dsh = pkgInfo.manifest.dsh;
    const hasClient = typeof dsh === "object" && dsh !== null && "client" in dsh && typeof /** @type {Row} */ (dsh).client === "object" && /** @type {Row} */ (dsh).client !== null;
    if (!hasClient) {
      checked.push({ id, packageName: pkgName, hasClient: false, compensated: false });
      continue;
    }
    const compensation = COMPENSATED_DUAL_FACE_DISABLES[id];
    const compensated = compensation !== undefined
      && compensation.packageName === pkgName
      && existsSync(join(pluginRoot, compensation.compensatedBy));
    if (!compensated) {
      errors.push(
        `disabled row "${id}" (${pkgName}) has a browser client half (dsh.client) without verified compensation in COMPENSATED_DUAL_FACE_DISABLES`,
      );
    }
    checked.push({ id, packageName: pkgName, hasClient: true, compensated });
  }
  return { errors, checked };
}

/**
 * Scan the plugin's browser client source files to extract every upstream UI
 * contract it depends on (injected slots, external Component Factories, and
 * context-menu targets).
 *
 * @param {string} [clientDir] - path to the plugin's `client/` directory.
 * @returns {{ slots: string[], externalFactories: string[], contextMenuTargets: string[] }} extracted contract keys.
 */
export function extractClientContracts(clientDir = CLIENT_DIR) {
  /** @type {Set<string>} */
  const slots = new Set();
  /** @type {Set<string>} */
  const registeredFactories = new Set();
  /** @type {Set<string>} */
  const renderedFactories = new Set();
  /** @type {Set<string>} */
  const contextMenuTargets = new Set();

  if (!existsSync(clientDir)) {
    return { slots: [], externalFactories: [], contextMenuTargets: [] };
  }

  for (const name of readdirSync(clientDir)) {
    if (!name.endsWith(".js")) continue;
    const text = readFileSync(join(clientDir, name), "utf8");

    for (const match of text.matchAll(/ctx\.slots\.inject\(\s*["']([^"']+)["']/gu)) {
      if (match[1] !== undefined) slots.add(match[1]);
    }
    for (const arrayMatch of text.matchAll(/DIRECTORY_FLOW_SLOTS\s*=\s*\[([^\]]+)\]/gu)) {
      const body = arrayMatch[1] ?? "";
      for (const itemMatch of body.matchAll(/["']([^"']+)["']/gu)) {
        if (itemMatch[1] !== undefined) slots.add(itemMatch[1]);
      }
    }
    for (const match of text.matchAll(/registerFactory\(\s*\{[^}]*\bname:\s*["']([^"']+)["']/gu)) {
      if (match[1] !== undefined) registeredFactories.add(match[1]);
    }
    for (const match of text.matchAll(/renderFactorySlot\(\s*["']([^"']+)["']/gu)) {
      if (match[1] !== undefined) renderedFactories.add(match[1]);
    }
    for (const match of text.matchAll(/contextMenus\.register\(\s*\{[^}]*\btarget:\s*["']([^"']+)["']/gu)) {
      if (match[1] !== undefined) contextMenuTargets.add(match[1]);
    }
  }

  const externalFactories = [...renderedFactories].filter((factory) => !registeredFactories.has(factory)).sort();
  return {
    slots: [...slots].sort(),
    externalFactories,
    contextMenuTargets: [...contextMenuTargets].sort(),
  };
}

/**
 * Collect all source/bundle text files recursively under `dir` matching extensions.
 * @param {string} dir - directory to scan.
 * @param {readonly string[]} extensions - allowed suffixes.
 * @param {number} [depth] - maximum recursion depth.
 * @returns {string[]} file paths.
 */
function collectFiles(dir, extensions, depth = 4) {
  /** @type {string[]} */
  const files = [];
  if (!existsSync(dir) || depth < 0) return files;
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === "node_modules" || entry.name === ".git") continue;
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      files.push(...collectFiles(full, extensions, depth - 1));
    } else if (extensions.some((ext) => entry.name.endsWith(ext))) {
      files.push(full);
    }
  }
  return files;
}

/**
 * Verify that every client-side slot, external Component Factory, and
 * context-menu target used by `client/` still exists in the upstream source.
 *
 * @param {{ slots: string[], externalFactories: string[], contextMenuTargets: string[] }} contracts - extracted client contracts.
 * @param {string} upstreamDir - root of a `deepseek-harness` checkout.
 * @param {{ dualFaceActive?: ReadonlySet<string> }} [options] - disabled ids whose upstream package carries `dsh.client`.
 * @returns {{ errors: string[], catalogSlotCount: number, factoryCount: number }} verification result.
 */
export function auditClientContracts(contracts, upstreamDir, options = {}) {
  /** @type {string[]} */
  const errors = [];
  const catalogPath = join(upstreamDir, "packages", "extensions", "cordis-client-runner", "src", "client", "slot-catalog.ts");
  if (!existsSync(catalogPath)) {
    return {
      errors: [`missing upstream slot catalog at ${catalogPath}`],
      catalogSlotCount: 0,
      factoryCount: 0,
    };
  }
  const catalogText = readFileSync(catalogPath, "utf8");
  /** @type {Set<string>} */
  const catalogSlots = new Set();
  for (const match of catalogText.matchAll(/^\s*key:\s*['"]([^'"]+)['"],/gmu)) {
    if (match[1] !== undefined) catalogSlots.add(match[1]);
  }
  for (const slot of contracts.slots) {
    if (!catalogSlots.has(slot)) {
      errors.push(`client slot "${slot}" is absent from upstream slot-catalog.ts`);
    }
  }

  /** @type {Set<string>} */
  const upstreamFactories = new Set();
  /** @type {Set<string>} */
  const browseClientFiles = new Set();
  for (const group of ["client", "host"]) {
    const groupDir = join(upstreamDir, "packages", group);
    if (!existsSync(groupDir)) continue;
    for (const pkgEntry of readdirSync(groupDir, { withFileTypes: true })) {
      if (!pkgEntry.isDirectory()) continue;
      const pkgDir = join(groupDir, pkgEntry.name);
      const srcClient = join(pkgDir, "src", "client");
      const files = existsSync(srcClient)
        ? collectFiles(srcClient, [".ts", ".tsx"], 3)
        : existsSync(join(pkgDir, "lib", "client.js"))
          ? [join(pkgDir, "lib", "client.js")]
          : [];
      for (const file of files) {
        const text = readFileSync(file, "utf8");
        if (pkgEntry.name === "ui-directory-picker-browse") browseClientFiles.add(text);
        for (const match of text.matchAll(/registerFactory(?:<[^>]+>)?\(\s*\{[^}]*\bname:\s*[`'"]([^`'"]+)[`'"]/gu)) {
          if (match[1] !== undefined) upstreamFactories.add(match[1]);
        }
      }
    }
  }
  const pickerIsDualFace = options.dualFaceActive?.has("directory-picker") ?? true;
  const browseDirectSlotFallback = !pickerIsDualFace
    && [...browseClientFiles].some((text) => text.includes("sidebar.workspaces.directoryFlow"));
  for (const factory of contracts.externalFactories) {
    if (factory === "directory.browser.web" && browseDirectSlotFallback) continue;
    if (!upstreamFactories.has(factory)) {
      errors.push(`client external Component Factory "${factory}" was not found in any upstream registerFactory() call`);
    }
  }

  const menuFiles = [
    ...collectFiles(join(upstreamDir, "packages", "client", "ui-context-menu"), [".ts", ".tsx", ".js"], 4),
    ...collectFiles(join(upstreamDir, "packages", "client", "ui-conversation"), [".ts", ".tsx", ".js"], 4),
  ];
  const menuCorpus = menuFiles.map((file) => readFileSync(file, "utf8")).join("\n");
  for (const target of contracts.contextMenuTargets) {
    if (!menuCorpus.includes(`'${target}'`) && !menuCorpus.includes(`"${target}"`)) {
      errors.push(`context-menu target "${target}" was not found in upstream ui-context-menu / ui-conversation`);
    }
  }

  return {
    errors,
    catalogSlotCount: catalogSlots.size,
    factoryCount: upstreamFactories.size,
  };
}

/**
 * Audit upstream `docs/upgrade-guide/v*` directories at or above `pinnedFloor`
 * against `REVIEWED_UPGRADE_GUIDES`.
 *
 * @param {string} upstreamDir - root of a `deepseek-harness` checkout.
 * @param {string} pinnedFloor - pinned version string (e.g. `0.2.3-alpha.3`).
 * @param {ReadonlySet<string>} [reviewed] - audited `<versionDir>/<slug>` set.
 * @returns {{ total: number, unreviewed: string[], warnings: string[] }} ledger check outcome.
 */
export function auditUpgradeGuides(upstreamDir, pinnedFloor, reviewed = REVIEWED_UPGRADE_GUIDES) {
  const guideRoot = join(upstreamDir, "docs", "upgrade-guide");
  if (!existsSync(guideRoot)) {
    return { total: 0, unreviewed: [], warnings: [`upgrade-guide directory missing at ${guideRoot}`] };
  }
  let total = 0;
  /** @type {string[]} */
  const unreviewed = [];
  for (const verEntry of readdirSync(guideRoot, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
    if (!verEntry.isDirectory()) continue;
    const match = /^v(\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?)$/u.exec(verEntry.name);
    if (match === null || match[1] === undefined) continue;
    if (compareVersions(match[1], pinnedFloor) < 0) continue;
    const verDir = join(guideRoot, verEntry.name);
    for (const item of readdirSync(verDir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      if (!item.isDirectory()) continue;
      total += 1;
      const slug = `${verEntry.name}/${item.name}`;
      if (!reviewed.has(slug)) unreviewed.push(slug);
    }
  }
  const warnings = unreviewed.map((slug) => `unreviewed upstream upgrade guide: ${slug}`);
  return { total, unreviewed, warnings };
}

/**
 * Read upstream `dsh-web-app` package version for diagnostic output.
 * @param {Map<string, UpstreamPackageInfo>} pkgIndex - upstream package map.
 * @returns {string} upstream version, or `"unknown"`.
 */
function upstreamVersionOf(pkgIndex) {
  const version = pkgIndex.get("@deepseek-ai/dsh-web-app")?.manifest.version;
  return typeof version === "string" ? version : "unknown";
}

/**
 * Run all eight upstream contract checks against `upstreamDir`.
 *
 * @param {{ upstreamDir: string, pluginRoot?: string, strictUpgrades?: boolean }} options - audit options.
 * @returns {{
 *   ok: boolean,
 *   upstreamDir: string,
 *   upstreamVersion: string,
 *   errors: string[],
 *   warnings: string[],
 *   disabledRows: Array<{ id: string, packageName: string, hasClient: boolean, compensated: boolean }>,
 *   clientContracts: { slots: string[], externalFactories: string[], contextMenuTargets: string[] },
 *   spawnSeam: { upstreamArity: number | undefined, pluginArity: number | undefined },
 *   fsioMirror: { found: string[] },
 *   execHostTools: { bound: string[] },
 *   presetDiffs: string[],
 *   upgrades: { total: number, unreviewed: string[], warnings: string[] },
 * }} structured verdict.
 */
export function runAudit({ upstreamDir, pluginRoot = ROOT, strictUpgrades = false }) {
  const resolvedUpstream = resolve(upstreamDir);
  const manifest = /** @type {{ devDependencies?: Record<string, unknown> }} */ (
    JSON.parse(readFileSync(join(pluginRoot, "package.json"), "utf8"))
  );
  const floor = pinnedLine(manifest);
  const pluginPatchPath = join(pluginRoot, "cordis.patch.yml");
  const pluginPatch = /** @type {PatchList} */ (parseEntryYaml(readFileSync(pluginPatchPath, "utf8")));

  const pkgIndex = indexUpstreamPackages(resolvedUpstream);
  const upstreamVersion = upstreamVersionOf(pkgIndex);
  const baseCompose = composeUpstreamRows(resolvedUpstream);
  const comp = auditComposition(baseCompose.rows, pluginPatch);
  const disabled = auditDisabledRows(baseCompose.rows, pluginPatch, pkgIndex, pluginRoot);
  const dualFaceActive = new Set(disabled.checked.filter((row) => row.hasClient).map((row) => row.id));
  const clientContracts = extractClientContracts(join(pluginRoot, "client"));
  const clientCheck = auditClientContracts(clientContracts, resolvedUpstream, { dualFaceActive });
  const spawnSeam = auditSpawnSeam(resolvedUpstream, pluginRoot);
  const fsioMirror = auditFsioMirror(resolvedUpstream);
  const execHostTools = auditExecHostTools(resolvedUpstream);

  const presetPath = join(resolvedUpstream, "packages", "bundle", "web-app", "presets", "standard.patch.yml");
  const presetDiffs = existsSync(presetPath)
    ? parityDiffs({ upstream: parsePatch(readFileSync(presetPath, "utf8")), actual: parsePatch(readFileSync(pluginPatchPath, "utf8")) })
    : [`missing upstream preset file: ${presetPath}`];

  const upgrades = auditUpgradeGuides(resolvedUpstream, floor);
  const errors = [
    ...comp.errors,
    ...disabled.errors,
    ...clientCheck.errors,
    ...spawnSeam.errors,
    ...fsioMirror.errors,
    ...execHostTools.errors,
    ...presetDiffs.map((diff) => `preset parity: ${diff}`),
    ...(strictUpgrades ? upgrades.warnings : []),
  ];
  const warnings = [
    ...baseCompose.warnings,
    ...(strictUpgrades ? [] : upgrades.warnings),
  ];

  return {
    ok: errors.length === 0,
    upstreamDir: resolvedUpstream,
    upstreamVersion,
    errors,
    warnings,
    disabledRows: disabled.checked,
    clientContracts,
    spawnSeam: { upstreamArity: spawnSeam.upstreamArity, pluginArity: spawnSeam.pluginArity },
    fsioMirror: { found: fsioMirror.found },
    execHostTools: { bound: execHostTools.bound },
    presetDiffs,
    upgrades,
  };
}

/** A command-line mistake or absent upstream directory (exit 2). */
class UsageError extends Error {}

/**
 * CLI entrypoint.
 * @param {string[]} argv - CLI arguments.
 * @returns {number} process exit code (`0` ok, `1` contract failure, `2` usage/missing dir).
 */
export function main(argv) {
  /** @type {string | undefined} */
  let upstreamArg;
  let json = false;
  let strictUpgrades = false;
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === "--upstream") {
      const next = argv[index + 1];
      if (next === undefined) throw new UsageError("--upstream needs a directory");
      upstreamArg = next;
      index += 1;
    } else if (arg === "--json") {
      json = true;
    } else if (arg === "--strict-upgrades") {
      strictUpgrades = true;
    } else if (arg === "--") {
      // `pnpm run <script> -- --flag` forwards the separator verbatim.
      continue;
    } else {
      throw new UsageError(`unknown argument "${arg ?? ""}"`);
    }
  }
  const upstreamDir = resolve(upstreamArg ?? process.env.DSH_UPSTREAM_DIR ?? resolve(ROOT, "..", "deepseek-harness"));
  if (!existsSync(upstreamDir)) {
    throw new UsageError(`upstream checkout not found: ${upstreamDir} (pass --upstream <dir> or set DSH_UPSTREAM_DIR)`);
  }
  const result = runAudit({ upstreamDir, pluginRoot: ROOT, strictUpgrades });
  if (json) {
    process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
  } else {
    const label = result.ok ? "PASS" : "FAIL";
    console.log(
      `${label} upstream contract check against dsh ${result.upstreamVersion} (${result.upstreamDir})`,
    );
    console.log(
      `  disabled rows checked: ${result.disabledRows.length}, client slots: ${result.clientContracts.slots.length}, external factories: ${result.clientContracts.externalFactories.length}, spawn seam: ${result.spawnSeam.upstreamArity ?? "?"}/${result.spawnSeam.pluginArity ?? "?"}, fsio mirror: ${result.fsioMirror.found.length}/${FSIO_MIRROR_EXPORTS.length}, exec-host tools: ${result.execHostTools.bound.length}/${Object.keys(EXEC_HOST_BOUND_SOURCES).length}, upgrade guides reviewed: ${result.upgrades.total - result.upgrades.unreviewed.length}/${result.upgrades.total}`,
    );
    for (const warning of result.warnings) console.log(`  WARN  ${warning}`);
    for (const error of result.errors) console.error(`  ERR   ${error}`);
  }
  return result.ok ? 0 : 1;
}

if (process.argv[1] !== undefined && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    process.exitCode = main(process.argv.slice(2));
  } catch (error) {
    console.error(/** @type {Error} */ (error).message);
    process.exitCode = error instanceof UsageError ? 2 : 1;
  }
}
