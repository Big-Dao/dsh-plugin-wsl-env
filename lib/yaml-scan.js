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
import { isMap, isScalar, isSeq } from "yaml";
/**
 * A scalar's printable text, or undefined for null/collection values.
 * @param node - a YAML node.
 * @returns the scalar text.
 */
export function scalarText(node) {
    if (!isScalar(node))
        return undefined;
    const value = node.value;
    if (value === null || value === undefined)
        return undefined;
    if (typeof value === "string")
        return value;
    if (typeof value === "number" || typeof value === "boolean" || typeof value === "bigint")
        return String(value);
    return undefined;
}
/**
 * Depth-first search for the first mapping anywhere with `id` equal to the
 * given string (block and flow mappings alike).
 * @param node - a YAML node.
 * @param id - the row id.
 * @returns the mapping.
 */
export function findRowDeep(node, id) {
    if (isMap(node)) {
        if (node.get("id") === id)
            return node;
        for (const pair of node.items) {
            const found = findRowDeep(pair.value, id);
            if (found !== undefined)
                return found;
        }
    }
    else if (isSeq(node)) {
        for (const item of node.items) {
            const found = findRowDeep(item, id);
            if (found !== undefined)
                return found;
        }
    }
    return undefined;
}
/**
 * Depth-first search for the first sequence-item mapping with `id: <rowId>`,
 * matching the `- id: <rowId>` row discipline of patch files. A mapping that
 * merely carries an `id` property outside a sequence is not treated as a row.
 * @param node - a YAML node.
 * @param rowId - the row id.
 * @returns the row mapping.
 */
export function findRowItem(node, rowId) {
    if (isSeq(node)) {
        for (const item of node.items) {
            if (isMap(item) && scalarText(item.get("id", true)) === rowId)
                return item;
            const found = findRowItem(item, rowId);
            if (found !== undefined)
                return found;
        }
    }
    else if (isMap(node)) {
        for (const pair of node.items) {
            const found = findRowItem(pair.value, rowId);
            if (found !== undefined)
                return found;
        }
    }
    return undefined;
}
/**
 * Find the first mapping pair named `key` in document order, including nested
 * rows. Returning the pair keeps "present with an empty value" distinct from
 * "absent".
 * @param node - a YAML node.
 * @param key - the YAML key.
 * @returns the pair.
 */
export function findPairDeep(node, key) {
    return findPairsDeep(node, key)[0];
}
/**
 * Collect every mapping pair named `key` in document order, including nested
 * rows. Used when a multi-row file may carry a valid value on an earlier row
 * and a deprecated value on a later one.
 * @param node - a YAML node.
 * @param key - the YAML key.
 * @returns every matching pair in traversal order.
 */
export function findPairsDeep(node, key) {
    const matches = [];
    const visit = (current) => {
        if (isMap(current)) {
            for (const pair of current.items) {
                if (isScalar(pair.key) && pair.key.value === key)
                    matches.push(pair);
                visit(pair.value);
            }
        }
        else if (isSeq(current)) {
            for (const item of current.items)
                visit(item);
        }
    };
    visit(node);
    return matches;
}
