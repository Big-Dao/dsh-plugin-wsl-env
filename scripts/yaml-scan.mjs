/**
 * Small read-only YAML-node scanners shared by `profile-preset.mjs` and the
 * doctor parsers. They walk the `yaml` Document AST, so flow/block shapes and
 * lookalike text inside scalars behave the same in both tools.
 *
 * @module dsh-plugin-wsl-env/scripts/yaml-scan
 */
import { isMap, isScalar, isSeq } from "yaml";

/**
 * A scalar's printable text, or undefined for null/collection values.
 * @param {unknown} node - a YAML node.
 * @returns {string | undefined} the scalar text.
 */
export function scalarText(node) {
  if (!isScalar(node)) return undefined;
  const value = node.value;
  if (value === null || value === undefined) return undefined;
  if (typeof value === "string") return value;
  if (typeof value === "number" || typeof value === "boolean" || typeof value === "bigint") return String(value);
  return undefined;
}

/**
 * Depth-first search for the first mapping anywhere with `id` equal to the
 * given string (block and flow mappings alike).
 * @param {unknown} node - a YAML node.
 * @param {string} id - the row id.
 * @returns {import("yaml").YAMLMap | undefined} the mapping.
 */
export function findRowDeep(node, id) {
  if (isMap(node)) {
    if (node.get("id") === id) return node;
    for (const pair of node.items) {
      const found = findRowDeep(pair.value, id);
      if (found !== undefined) return found;
    }
  } else if (isSeq(node)) {
    for (const item of node.items) {
      const found = findRowDeep(item, id);
      if (found !== undefined) return found;
    }
  }
  return undefined;
}

/**
 * Depth-first search for the first sequence-item mapping with `id: <rowId>`,
 * matching the `- id: <rowId>` row discipline of patch files. A mapping that
 * merely carries an `id` property outside a sequence is not treated as a row.
 * @param {unknown} node - a YAML node.
 * @param {string} rowId - the row id.
 * @returns {import("yaml").YAMLMap | undefined} the row mapping.
 */
export function findRowItem(node, rowId) {
  if (isSeq(node)) {
    for (const item of node.items) {
      if (isMap(item) && scalarText(item.get("id", true)) === rowId) return item;
      const found = findRowItem(item, rowId);
      if (found !== undefined) return found;
    }
  } else if (isMap(node)) {
    for (const pair of node.items) {
      const found = findRowItem(pair.value, rowId);
      if (found !== undefined) return found;
    }
  }
  return undefined;
}

/**
 * Find the first mapping pair named `key` in document order, including nested
 * rows. Returning the pair keeps "present with an empty value" distinct from
 * "absent".
 * @param {unknown} node - a YAML node.
 * @param {string} key - the YAML key.
 * @returns {import("yaml").Pair | undefined} the pair.
 */
export function findPairDeep(node, key) {
  if (isMap(node)) {
    for (const pair of node.items) {
      if (isScalar(pair.key) && pair.key.value === key) return pair;
      const found = findPairDeep(pair.value, key);
      if (found !== undefined) return found;
    }
  } else if (isSeq(node)) {
    for (const item of node.items) {
      const found = findPairDeep(item, key);
      if (found !== undefined) return found;
    }
  }
  return undefined;
}
