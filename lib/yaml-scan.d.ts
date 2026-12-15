/**
 * Read-only YAML AST scanners shared by the runtime policy editor, the
 * profile helper and the standalone doctor.
 *
 * This is a TypeScript source built to `lib/yaml-scan.js`; edit THIS file and
 * run `pnpm run build` — the artifact under `lib/` is generated, and
 * `pnpm test` fails when it drifts.
 *
 * @module dsh-plugin-wsl-env/yaml-scan
 */
import { type Pair, type YAMLMap } from "yaml";
/**
 * A scalar's printable text, or undefined for null/collection values.
 * @param node - a YAML node.
 * @returns the scalar text.
 */
export declare function scalarText(node: unknown): string | undefined;
/**
 * Depth-first search for the first mapping anywhere with `id` equal to the
 * given string (block and flow mappings alike).
 * @param node - a YAML node.
 * @param id - the row id.
 * @returns the mapping.
 */
export declare function findRowDeep(node: unknown, id: string): YAMLMap | undefined;
/**
 * Depth-first search for the first sequence-item mapping with `id: <rowId>`,
 * matching the `- id: <rowId>` row discipline of patch files. A mapping that
 * merely carries an `id` property outside a sequence is not treated as a row.
 * @param node - a YAML node.
 * @param rowId - the row id.
 * @returns the row mapping.
 */
export declare function findRowItem(node: unknown, rowId: string): YAMLMap | undefined;
/**
 * Find the first mapping pair named `key` in document order, including nested
 * rows. Returning the pair keeps "present with an empty value" distinct from
 * "absent".
 * @param node - a YAML node.
 * @param key - the YAML key.
 * @returns the pair.
 */
export declare function findPairDeep(node: unknown, key: string): Pair | undefined;
/**
 * Collect every mapping pair named `key` in document order, including nested
 * rows. Used when a multi-row file may carry a valid value on an earlier row
 * and a deprecated value on a later one.
 * @param node - a YAML node.
 * @param key - the YAML key.
 * @returns every matching pair in traversal order.
 */
export declare function findPairsDeep(node: unknown, key: string): Pair[];
