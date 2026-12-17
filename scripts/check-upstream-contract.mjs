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
 *   9. connection fetch-route check: asserts the host's `/api` channel still
 *      dispatches by plain method membership and registers as a prefix route,
 *      and that `ConnectionFetchMethod` (typed without `DELETE`) is still a
 *      compile-time-only union — the panel's clear action is a `DELETE`.
 *
 *   node scripts/check-upstream-contract.mjs [--upstream <dir>] [--json] [--strict-upgrades]
 *
 * @module dsh-plugin-wsl/scripts/check-upstream-contract
 */
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { applyEntryPatches, parseEntryYaml } from "@deepseek-ai/cordis-plugin-include";
import ts from "typescript";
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
  "v0.3.0-rc.1/cua-bundle-retired",
  "v0.3.0-rc.2/chat-tools",
  "v0.3.0-rc.2/computer-use-skill",
  "v0.3.0-rc.2/cua-default-enabled",
  "v0.3.0-rc.2/cua-native-cleanup",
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
 * Pick the TypeScript parser mode from a source file extension.
 *
 * @param {string} fileName - path or synthetic filename.
 * @returns {ts.ScriptKind} parser mode for that extension.
 */
function scriptKindOf(fileName) {
  if (fileName.endsWith(".tsx")) return ts.ScriptKind.TSX;
  if (fileName.endsWith(".jsx")) return ts.ScriptKind.JSX;
  if (fileName.endsWith(".js") || fileName.endsWith(".mjs") || fileName.endsWith(".cjs")) return ts.ScriptKind.JS;
  return ts.ScriptKind.TS;
}

/**
 * Parse a source file through the TypeScript compiler instead of scanning text.
 *
 * @param {string} fileName - path or synthetic filename.
 * @param {string} text - source text.
 * @returns {ts.SourceFile} parsed AST with parent links.
 */
function parseSourceFile(fileName, text) {
  return ts.createSourceFile(fileName, text, ts.ScriptTarget.Latest, true, scriptKindOf(fileName));
}

/**
 * Visit every node below `root` in source order; returning `true` from the
 * visitor stops the walk.
 *
 * @param {ts.Node} root - subtree root.
 * @param {(node: ts.Node) => boolean | void} visitor - called for each node.
 * @returns {void}
 */
function visitNodes(root, visitor) {
  let stopped = false;
  /** @param {ts.Node} node - current node. */
  const visit = (node) => {
    if (stopped) return;
    if (visitor(node) === true) {
      stopped = true;
      return;
    }
    ts.forEachChild(node, visit);
  };
  visit(root);
}

/**
 * Whether a declaration carries a specific modifier.
 *
 * @param {ts.Node} node - declaration or statement.
 * @param {ts.SyntaxKind} kind - modifier keyword kind.
 * @returns {boolean} true when present.
 */
function hasModifier(node, kind) {
  if (!ts.canHaveModifiers(node)) return false;
  return ts.getModifiers(node)?.some((modifier) => modifier.kind === kind) ?? false;
}

/**
 * Read an explicit `private` / `protected` / `public` access modifier.
 *
 * @param {ts.Node} node - class member.
 * @returns {"private" | "protected" | "public" | undefined} the modifier, if any.
 */
function accessModifierOf(node) {
  if (!ts.canHaveModifiers(node)) return undefined;
  const modifiers = ts.getModifiers(node) ?? [];
  if (modifiers.some((modifier) => modifier.kind === ts.SyntaxKind.PrivateKeyword)) return "private";
  if (modifiers.some((modifier) => modifier.kind === ts.SyntaxKind.ProtectedKeyword)) return "protected";
  if (modifiers.some((modifier) => modifier.kind === ts.SyntaxKind.PublicKeyword)) return "public";
  return undefined;
}

/**
 * Unwrap parentheses and type-only assertions around an expression.
 *
 * @param {ts.Expression} expression - expression to unwrap.
 * @returns {ts.Expression} the underlying expression.
 */
function unwrapExpression(expression) {
  let current = expression;
  while (
    ts.isParenthesizedExpression(current)
    || ts.isAsExpression(current)
    || ts.isTypeAssertionExpression(current)
    || ts.isSatisfiesExpression(current)
  ) {
    current = current.expression;
  }
  return current;
}

/**
 * Read a string literal (including a plain template literal) value.
 *
 * @param {ts.Expression | undefined} expression - candidate expression.
 * @returns {string | undefined} its text, or undefined for non-literals.
 */
function stringLiteralText(expression) {
  if (expression === undefined) return undefined;
  const unwrapped = unwrapExpression(expression);
  if (ts.isStringLiteral(unwrapped) || ts.isNoSubstitutionTemplateLiteral(unwrapped)) return unwrapped.text;
  return undefined;
}

/**
 * Read a top-level string property from an object literal.
 *
 * @param {ts.ObjectLiteralExpression} objectLiteral - object literal to inspect.
 * @param {string} propertyName - identifier property name.
 * @returns {string | undefined} the string value, when present.
 */
function objectStringProperty(objectLiteral, propertyName) {
  for (const property of objectLiteral.properties) {
    if (
      ts.isPropertyAssignment(property)
      && ts.isIdentifier(property.name)
      && property.name.text === propertyName
    ) {
      return stringLiteralText(property.initializer);
    }
  }
  return undefined;
}

/**
 * Resolve an identifier or property access callee to its final member name.
 *
 * @param {ts.Expression} callee - call expression callee.
 * @returns {string | undefined} final identifier name.
 */
function calleeName(callee) {
  if (ts.isIdentifier(callee)) return callee.text;
  if (ts.isPropertyAccessExpression(callee) && ts.isIdentifier(callee.name)) return callee.name.text;
  return undefined;
}

/**
 * Find an exported top-level class declaration by name.
 *
 * @param {ts.SourceFile} sourceFile - parsed module.
 * @param {string} name - class identifier.
 * @returns {ts.ClassDeclaration | undefined} declaration when found.
 */
function findExportedClass(sourceFile, name) {
  /** @type {ts.ClassDeclaration | undefined} */
  let found;
  visitNodes(sourceFile, (node) => {
    if (!ts.isClassDeclaration(node) || node.name?.text !== name) return;
    if (!hasModifier(node, ts.SyntaxKind.ExportKeyword) || hasModifier(node, ts.SyntaxKind.DefaultKeyword)) return;
    found = node;
    return true;
  });
  return found;
}

/**
 * Find an exported top-level type alias by name.
 *
 * @param {ts.SourceFile} sourceFile - parsed module.
 * @param {string} name - type alias identifier.
 * @returns {ts.TypeAliasDeclaration | undefined} declaration when found.
 */
function findExportedTypeAlias(sourceFile, name) {
  /** @type {ts.TypeAliasDeclaration | undefined} */
  let found;
  for (const statement of sourceFile.statements) {
    if (!ts.isTypeAliasDeclaration(statement) || statement.name.text !== name) continue;
    if (!hasModifier(statement, ts.SyntaxKind.ExportKeyword) || hasModifier(statement, ts.SyntaxKind.DefaultKeyword)) continue;
    found = statement;
    break;
  }
  return found;
}

/**
 * Find an identifier-named method declaration on a class.
 *
 * @param {ts.ClassDeclaration} classDeclaration - class to inspect.
 * @param {string} name - method name.
 * @returns {ts.MethodDeclaration | undefined} first matching method.
 */
function findMethodDeclaration(classDeclaration, name) {
  for (const member of classDeclaration.members) {
    if (ts.isMethodDeclaration(member) && ts.isIdentifier(member.name) && member.name.text === name) return member;
  }
  return undefined;
}

/**
 * Find an identifier-named property signature anywhere in a type declaration.
 *
 * @param {ts.Node} root - type subtree.
 * @param {string} name - property name.
 * @returns {ts.PropertySignature | undefined} first matching property.
 */
function findPropertySignature(root, name) {
  /** @type {ts.PropertySignature | undefined} */
  let found;
  visitNodes(root, (node) => {
    if (ts.isPropertySignature(node) && ts.isIdentifier(node.name) && node.name.text === name) {
      found = node;
      return true;
    }
  });
  return found;
}

/**
 * Whether a parsed callable declaration has a closing `)` token after its
 * parameter list. The TypeScript parser emits that token as a direct child
 * only when the parameter list is balanced.
 *
 * @param {ts.Node} declaration - method declaration or function type node.
 * @param {ts.SourceFile} sourceFile - source file owning the node.
 * @returns {boolean} true when the closing parenthesis is present.
 */
function hasClosedParameterList(declaration, sourceFile) {
  return declaration.getChildren(sourceFile).some((child) => child.kind === ts.SyntaxKind.CloseParenToken);
}

/**
 * Read the exported declaration names of a TypeScript/JavaScript module.
 *
 * @param {ts.SourceFile} sourceFile - parsed module.
 * @returns {Set<string>} exported identifier names.
 */
function exportedDeclarationNames(sourceFile) {
  /** @type {Set<string>} */
  const names = new Set();
  for (const statement of sourceFile.statements) {
    if (!hasModifier(statement, ts.SyntaxKind.ExportKeyword) || hasModifier(statement, ts.SyntaxKind.DefaultKeyword)) continue;
    if ((ts.isFunctionDeclaration(statement) || ts.isClassDeclaration(statement)) && statement.name !== undefined) {
      names.add(statement.name.text);
    } else if (ts.isVariableStatement(statement)) {
      for (const declaration of statement.declarationList.declarations) {
        if (ts.isIdentifier(declaration.name)) names.add(declaration.name.text);
      }
    } else if (
      ts.isExportDeclaration(statement)
      && statement.exportClause !== undefined
      && ts.isNamedExports(statement.exportClause)
    ) {
      for (const element of statement.exportClause.elements) names.add(element.name.text);
    }
  }
  return names;
}

/**
 * Whether a variable initializer is exactly
 * `LocalBashExecutor.prototype.spawnSpec`.
 *
 * @param {ts.Expression} expression - initializer expression.
 * @returns {boolean} true on the expected prototype member access.
 */
function isInheritedSpawnSpecExpression(expression) {
  const unwrapped = unwrapExpression(expression);
  if (!ts.isPropertyAccessExpression(unwrapped) || !ts.isIdentifier(unwrapped.name) || unwrapped.name.text !== "spawnSpec") return false;
  const prototype = unwrapExpression(unwrapped.expression);
  if (!ts.isPropertyAccessExpression(prototype) || !ts.isIdentifier(prototype.name) || prototype.name.text !== "prototype") return false;
  const base = prototype.expression;
  return ts.isIdentifier(base) && base.text === "LocalBashExecutor";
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
  const upstreamSource = parseSourceFile(upstreamPath, upstreamText);
  const classDeclaration = findExportedClass(upstreamSource, "LocalBashExecutor");
  if (classDeclaration === undefined) {
    errors.push(`upstream LocalBashExecutor class not found in ${upstreamPath}; see ${SPAWN_SEAM_DOC}`);
    return { errors, upstreamArity: undefined, pluginArity: undefined };
  }
  const declaration = findMethodDeclaration(classDeclaration, "spawnSpec");
  if (declaration === undefined) {
    errors.push(`upstream LocalBashExecutor.spawnSpec declaration not found; see ${SPAWN_SEAM_DOC}`);
    return { errors, upstreamArity: undefined, pluginArity: undefined };
  }
  const modifier = accessModifierOf(declaration);
  if (modifier !== "private") {
    errors.push(
      `upstream LocalBashExecutor.spawnSpec is declared ${modifier ?? "without an access modifier"} instead of private; ` +
        `this plugin's override relies on the private seam — see ${SPAWN_SEAM_DOC}`,
    );
  }
  const upstreamArity = hasClosedParameterList(declaration, upstreamSource)
    ? declaration.parameters.length
    : undefined;
  if (upstreamArity === undefined) {
    errors.push(`upstream LocalBashExecutor.spawnSpec parameter list is unbalanced; see ${SPAWN_SEAM_DOC}`);
  }

  const pluginSourcePath = join(pluginRoot, "src", "wsl-shell.ts");
  let pluginArity;
  if (!existsSync(pluginSourcePath)) {
    errors.push(`missing plugin spawn bridge at ${pluginSourcePath}; see ${SPAWN_SEAM_DOC}`);
  } else {
    const pluginText = readFileSync(pluginSourcePath, "utf8");
    const pluginSource = parseSourceFile(pluginSourcePath, pluginText);
    const bridge = findExportedTypeAlias(pluginSource, "SpawnSeamExecutor");
    const signature = bridge === undefined ? undefined : findPropertySignature(bridge, "spawnSpec");
    const functionType = signature?.type !== undefined && ts.isFunctionTypeNode(signature.type)
      ? signature.type
      : undefined;
    if (
      functionType === undefined
      || !hasClosedParameterList(functionType, pluginSource)
    ) {
      errors.push(`plugin SpawnSeamExecutor.spawnSpec declaration not found in ${pluginSourcePath}; see ${SPAWN_SEAM_DOC}`);
    } else {
      pluginArity = functionType.parameters.length;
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
    const artifactSource = parseSourceFile(artifactPath, artifactText);
    let inheritedBindingFound = false;
    visitNodes(artifactSource, (node) => {
      if (
        ts.isVariableDeclaration(node)
        && ts.isIdentifier(node.name)
        && node.name.text === "inheritedSpawnSpec"
        && node.initializer !== undefined
        && ts.isVariableDeclarationList(node.parent)
        && (node.parent.flags & ts.NodeFlags.Const) !== 0
        && isInheritedSpawnSpecExpression(node.initializer)
      ) {
        inheritedBindingFound = true;
        return true;
      }
    });
    if (!inheritedBindingFound) {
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
  const exported = exportedDeclarationNames(parseSourceFile(fsioPath, fsioText));
  for (const name of FSIO_MIRROR_EXPORTS) {
    if (exported.has(name)) found.push(name);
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
    const sourceFile = parseSourceFile(path, text);
    let declaresBoundHost = false;
    visitNodes(sourceFile, (node) => {
      if (!ts.isPropertyAssignment(node) || !ts.isIdentifier(node.name) || node.name.text !== "host") return;
      const initializer = unwrapExpression(node.initializer);
      if (
        ts.isStringLiteral(initializer)
        && initializer.text === "bound"
      ) {
        declaresBoundHost = true;
        return true;
      }
    });
    if (declaresBoundHost) bound.push(name);
    else {
      errors.push(
        `execution-host tool "${name}" no longer declares host: 'bound' in ${relative}; ` +
          "a selected WSL host would refuse it — see docs/EXEC-HOST-TOOLS.md",
      );
    }
  }
  return { errors, bound };
}

/** Upstream sources the panel routes depend on (connection fetch channel). */
export const CONNECTION_SOURCES = Object.freeze({
  rpcHost: "packages/client/connection/src/rpc-host.ts",
  rpcTypes: "packages/client/connection/src/rpc.ts",
  index: "packages/client/connection/src/index.ts",
});

/**
 * The panel routes meet the host through `connection.fetch.register`, and the
 * status row declares `DELETE` for the panel's clear action. Upstream types
 * `ConnectionFetchMethod` as `'GET' | 'HEAD' | 'POST'` — no `DELETE` — yet the
 * runtime takes it: `/api` is a prefix route with no method allow-list
 * (index.ts), `assertFetchRoute` checks path shape and duplicates only, and
 * the shared handler selects with `route.methods.has(request.method)` on
 * plain strings. Verified against the source and by the real-host probes on
 * 2026-12-15. The day upstream enforces the union at registration, the clear
 * action breaks; this audit makes that day a red canary.
 *
 * Red when: the handler no longer selects by method membership; `/api` is no
 * longer registered as a prefix route; or `ConnectionFetchMethod` is used in
 * a VALUE position in the host (a runtime allow-list), which is how such
 * enforcement would be written.
 *
 * @param {string} upstreamDir - root of a `deepseek-harness` checkout.
 * @returns {{ errors: string[], dispatch: string, typedMethods: string[] }} the verdict.
 */
export function auditConnectionFetch(upstreamDir) {
  /** @type {string[]} */
  const errors = [];
  /** @type {string[]} */
  const typedMethods = [];
  /** @param {string} relative @returns {string | undefined} */
  const read = (relative) => {
    const path = join(upstreamDir, relative);
    if (!existsSync(path)) {
      errors.push(`connection source is missing at ${relative}; update scripts/check-upstream-contract.mjs (auditConnectionFetch)`);
      return undefined;
    }
    return readFileSync(path, "utf8");
  };

  const rpcHost = read(CONNECTION_SOURCES.rpcHost);
  let dispatch = "";
  if (rpcHost !== undefined) {
    const match = /\.methods\.has\(\s*(?:request\.)?method\s*\)/u.exec(rpcHost);
    if (match === null) {
      errors.push(
        `${CONNECTION_SOURCES.rpcHost}: the /api handler no longer selects a route by plain method membership; ` +
          "the status row's DELETE may be refused — see test/mount-contract.test.mjs's header",
      );
    } else {
      dispatch = match[0];
    }
    // A value-position use of the type is how a runtime allow-list is written.
    const sourceFile = parseSourceFile(CONNECTION_SOURCES.rpcHost, rpcHost);
    /** @type {Set<ts.Node>} */
    const typePositions = new Set();
    visitNodes(sourceFile, (node) => {
      if (ts.isTypeReferenceNode(node) && ts.isIdentifier(node.typeName)) typePositions.add(node.typeName);
      if (ts.isImportSpecifier(node)) typePositions.add(node.name);
    });
    visitNodes(sourceFile, (node) => {
      const line = sourceFile.getLineAndCharacterOfPosition(node.getStart(sourceFile)).line + 1;
      // The type's name in a value position (an enum-like object, a `Object.values`).
      if (ts.isIdentifier(node) && node.text === "ConnectionFetchMethod" && !typePositions.has(node)) {
        errors.push(
          `${CONNECTION_SOURCES.rpcHost}: ConnectionFetchMethod is used in a value position (line ${line}); ` +
            "the host may enforce the method union at registration, and DELETE is not in it",
        );
        return true;
      }
      // The realistic form: `const KNOWN: readonly ConnectionFetchMethod[] = [...]`, a
      // typed CONSTANT with an initializer — a runtime allow-list waiting for `.includes`.
      if (ts.isVariableDeclaration(node) && node.initializer !== undefined && node.type !== undefined) {
        let namesTheUnion = false;
        visitNodes(node.type, (inner) => {
          if (ts.isTypeReferenceNode(inner) && ts.isIdentifier(inner.typeName) && inner.typeName.text === "ConnectionFetchMethod") {
            namesTheUnion = true;
            return true;
          }
        });
        if (namesTheUnion) {
          errors.push(
            `${CONNECTION_SOURCES.rpcHost}: a constant is typed with ConnectionFetchMethod and initialized (line ${line}) — a runtime allow-list; ` +
              "DELETE is not in the union, so the panel's clear action would be refused",
          );
          return true;
        }
      }
    });
  }

  const rpcTypes = read(CONNECTION_SOURCES.rpcTypes);
  if (rpcTypes !== undefined) {
    const sourceFile = parseSourceFile(CONNECTION_SOURCES.rpcTypes, rpcTypes);
    const alias = findExportedTypeAlias(sourceFile, "ConnectionFetchMethod");
    if (alias === undefined) {
      errors.push(`${CONNECTION_SOURCES.rpcTypes}: ConnectionFetchMethod is no longer an exported type alias; update auditConnectionFetch`);
    } else if (ts.isUnionTypeNode(alias.type)) {
      for (const member of alias.type.types) {
        if (ts.isLiteralTypeNode(member) && ts.isStringLiteral(member.literal)) typedMethods.push(member.literal.text);
      }
    }
  }

  const index = read(CONNECTION_SOURCES.index);
  if (index !== undefined && !/kind:\s*'prefix'/u.test(index)) {
    errors.push(
      `${CONNECTION_SOURCES.index}: the /api channel is no longer registered as a prefix route; a method allow-list may have appeared in front of it`,
    );
  }
  return { errors, dispatch, typedMethods };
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
    const filePath = join(clientDir, name);
    const sourceFile = parseSourceFile(filePath, readFileSync(filePath, "utf8"));
    visitNodes(sourceFile, (node) => {
      if (ts.isCallExpression(node)) {
        const callee = node.expression;
        if (
          ts.isPropertyAccessExpression(callee)
          && ts.isIdentifier(callee.name)
          && callee.name.text === "inject"
          && ts.isPropertyAccessExpression(callee.expression)
          && ts.isIdentifier(callee.expression.name)
          && callee.expression.name.text === "slots"
          && ts.isIdentifier(callee.expression.expression)
          && callee.expression.expression.text === "ctx"
        ) {
          const slot = stringLiteralText(node.arguments[0]);
          if (slot !== undefined) slots.add(slot);
        }
        if (calleeName(callee) === "renderFactorySlot") {
          const factory = stringLiteralText(node.arguments[0]);
          if (factory !== undefined) renderedFactories.add(factory);
        }
        if (calleeName(callee) === "registerFactory") {
          const first = node.arguments[0];
          if (first !== undefined) {
            const unwrapped = unwrapExpression(first);
            if (ts.isObjectLiteralExpression(unwrapped)) {
              const name = objectStringProperty(unwrapped, "name");
              if (name !== undefined) registeredFactories.add(name);
            }
          }
        }
        if (
          ts.isPropertyAccessExpression(callee)
          && ts.isIdentifier(callee.name)
          && callee.name.text === "register"
          && (
            (ts.isIdentifier(callee.expression) && callee.expression.text === "contextMenus")
            || (
              ts.isPropertyAccessExpression(callee.expression)
              && ts.isIdentifier(callee.expression.name)
              && callee.expression.name.text === "contextMenus"
            )
          )
        ) {
          const first = node.arguments[0];
          if (first !== undefined) {
            const unwrapped = unwrapExpression(first);
            if (ts.isObjectLiteralExpression(unwrapped)) {
              const target = objectStringProperty(unwrapped, "target");
              if (target !== undefined) contextMenuTargets.add(target);
            }
          }
        }
      }
      if (
        ts.isVariableDeclaration(node)
        && ts.isIdentifier(node.name)
        && node.name.text === "DIRECTORY_FLOW_SLOTS"
        && node.initializer !== undefined
      ) {
        const initializer = unwrapExpression(node.initializer);
        if (ts.isArrayLiteralExpression(initializer)) {
          for (const element of initializer.elements) {
            const slot = stringLiteralText(element);
            if (slot !== undefined) slots.add(slot);
          }
        }
      }
    });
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
  const catalogSource = parseSourceFile(catalogPath, catalogText);
  /** @type {Set<string>} */
  const catalogSlots = new Set();
  visitNodes(catalogSource, (node) => {
    if (!ts.isPropertyAssignment(node) || !ts.isIdentifier(node.name) || node.name.text !== "key") return;
    const key = stringLiteralText(node.initializer);
    if (key !== undefined) catalogSlots.add(key);
  });
  for (const slot of contracts.slots) {
    if (!catalogSlots.has(slot)) {
      errors.push(`client slot "${slot}" is absent from upstream slot-catalog.ts`);
    }
  }

  /** @type {Set<string>} */
  const upstreamFactories = new Set();
  /** @type {Set<string>} */
  const browseClientStrings = new Set();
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
        const sourceFile = parseSourceFile(file, text);
        const isPickerBrowse = pkgEntry.name === "ui-directory-picker-browse";
        visitNodes(sourceFile, (node) => {
          if (isPickerBrowse && (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node))) {
            browseClientStrings.add(node.text);
          }
          if (!ts.isCallExpression(node) || calleeName(node.expression) !== "registerFactory") return;
          const first = node.arguments[0];
          if (first === undefined) return;
          const unwrapped = unwrapExpression(first);
          if (!ts.isObjectLiteralExpression(unwrapped)) return;
          const factoryName = objectStringProperty(unwrapped, "name");
          if (factoryName !== undefined) upstreamFactories.add(factoryName);
        });
      }
    }
  }
  const pickerIsDualFace = options.dualFaceActive?.has("directory-picker") ?? true;
  const browseDirectSlotFallback = !pickerIsDualFace
    && browseClientStrings.has("sidebar.workspaces.directoryFlow");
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
  /** @type {Set<string>} */
  const menuStrings = new Set();
  for (const file of menuFiles) {
    const sourceFile = parseSourceFile(file, readFileSync(file, "utf8"));
    visitNodes(sourceFile, (node) => {
      if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) menuStrings.add(node.text);
    });
  }
  for (const target of contracts.contextMenuTargets) {
    if (!menuStrings.has(target)) {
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
 * The lowest DSH version this plugin admits, from `engines.dsh`. Upgrade
 * guides are named for the release they leave, so a guide in the version
 * directory just below the dev pin can still describe a break new to that
 * pin's checkout: audit from the declared floor, not the pin. Fall back to
 * the pin only for a manifest without a readable engine range.
 *
 * @param {{ devDependencies?: Record<string, unknown>, engines?: { dsh?: unknown } }} manifest - plugin manifest.
 * @returns {string} the declared floor version.
 */
function declaredFloor(manifest) {
  const range = manifest.engines?.dsh;
  if (typeof range === "string") {
    const match = /(\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?)/u.exec(range);
    if (match?.[1] !== undefined) return match[1];
  }
  return pinnedLine(manifest);
}

/**
 * Run all nine upstream contract checks against `upstreamDir`.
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
 *   connectionFetch: { dispatch: string, typedMethods: string[] },
 *   presetDiffs: string[],
 *   upgrades: { total: number, unreviewed: string[], warnings: string[] },
 * }} structured verdict.
 */
export function runAudit({ upstreamDir, pluginRoot = ROOT, strictUpgrades = false }) {
  const resolvedUpstream = resolve(upstreamDir);
  const manifest = /** @type {{ devDependencies?: Record<string, unknown>, engines?: { dsh?: unknown } }} */ (
    JSON.parse(readFileSync(join(pluginRoot, "package.json"), "utf8"))
  );
  const floor = declaredFloor(manifest);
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
  const connectionFetch = auditConnectionFetch(resolvedUpstream);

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
    ...connectionFetch.errors,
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
    connectionFetch: { dispatch: connectionFetch.dispatch, typedMethods: connectionFetch.typedMethods },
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
