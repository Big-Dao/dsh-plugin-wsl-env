/**
 * Static ESM reachability over the plugin's module graph, shared by the style
 * gate (`test/style.mjs`) and the packaging check (`test/packaging.test.mjs`).
 *
 * Two checks need the same answer — "which modules can reach a peer package
 * at runtime?" — and the 2026-12-15 outage showed what a half answer costs.
 * The standalone doctor CLI imported a module that pulled in a peer, and the
 * layering check did not see it because it only matched `import … from` on
 * the module's own lines: a `export … from "./provider.js"` facade, or a core
 * module that borrows one helper from a provider module, was invisible. The
 * reachability here is therefore TRANSITIVE and treats a re-export as an
 * edge, so a module is peer-bound when any chain of runtime imports or
 * re-exports from it names a peer — whatever the first line looks like.
 *
 * Only static ESM specifiers are followed; comments are stripped and
 * `import type` / `export type` statements are ignored because they erase at
 * compile time. An inline `type` specifier inside a value import keeps the
 * statement a runtime edge, which is what the compiler does too.
 */

import { posix } from "node:path";

/**
 * Remove block and line comments so a specifier inside a comment is not an edge.
 * @param {string} text - module source.
 * @returns {string} the source without comments.
 */
export function stripComments(text) {
  return text.replace(/\/\*[\s\S]*?\*\//gu, "").replace(/^\s*\/\/.*$/gmu, "");
}

/**
 * Extract static runtime ESM specifiers from module source (imports and
 * re-exports, `import type` excluded).
 * @param {string} text - module source.
 * @returns {string[]} referenced module specifiers.
 */
export function staticModuleSpecifiers(text) {
  const clean = stripComments(text);
  /** @type {string[]} */
  const specs = [];
  for (const match of clean.matchAll(/(?:^|\n)\s*(?:import|export)\s+(?!type\b)(?:[^"';]*?\bfrom\s+)?["']([^"']+)["']/gu)) {
    if (match[1] !== undefined) specs.push(match[1]);
  }
  return specs;
}

/**
 * The package a bare specifier names (`@scope/pkg/sub` → `@scope/pkg`).
 * @param {string} spec - bare specifier.
 * @returns {string} package name.
 */
export function barePackageName(spec) {
  if (spec.startsWith("@")) {
    const [scope, name] = spec.split("/");
    return name === undefined ? spec : `${scope}/${name}`;
  }
  return spec.split("/")[0] ?? spec;
}

/**
 * Resolve a relative specifier against the file that names it.
 * @param {string} fromFile - repository-relative importer path.
 * @param {string} spec - the `./` or `../` specifier.
 * @returns {string} the repository-relative target path.
 */
export function resolveRelative(fromFile, spec) {
  return posix.normalize(posix.join(posix.dirname(fromFile), spec));
}

/**
 * Walk every module reachable from the entries through relative specifiers.
 * `readText` returns the module source or undefined when the path is absent;
 * it may map a `.js` specifier onto the `.ts` source that emits it.
 * @param {string[]} entries - repository-relative starting paths.
 * @param {(file: string) => string | undefined} readText - source reader.
 * @param {(file: string, spec: string) => void} onBare - called for each bare specifier met.
 * @returns {{ seen: Set<string>, missing: string[] }} the visited files and the paths that could not be read.
 */
export function walk(entries, readText, onBare) {
  /** @type {Set<string>} */
  const seen = new Set();
  /** @type {string[]} */
  const missing = [];
  const queue = [...entries];
  while (queue.length > 0) {
    const file = queue.shift();
    if (file === undefined || seen.has(file)) continue;
    seen.add(file);
    const source = readText(file);
    if (source === undefined) {
      missing.push(file);
      continue;
    }
    for (const spec of staticModuleSpecifiers(source)) {
      if (spec.startsWith("node:")) continue;
      if (spec.startsWith("./") || spec.startsWith("../")) queue.push(resolveRelative(file, spec));
      else onBare(file, spec);
    }
  }
  return { seen, missing };
}

/**
 * The subset of `entries` from which a runtime chain reaches a package the
 * `isPeer` predicate names. Transitive through imports AND re-exports.
 * @param {string[]} entries - candidate modules.
 * @param {(file: string) => string | undefined} readText - source reader.
 * @param {(pkg: string) => boolean} isPeer - the predicate over bare package names.
 * @returns {Set<string>} the peer-bound entries.
 */
export function peerReachable(entries, readText, isPeer) {
  /** @type {Set<string>} */
  const bound = new Set();
  for (const entry of entries) {
    walk([entry], readText, (file, spec) => {
      if (isPeer(barePackageName(spec))) bound.add(entry);
    });
  }
  return bound;
}
