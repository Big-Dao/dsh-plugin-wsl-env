/**
 * Scripts-side entry point for the read-only YAML AST scanners shared by the
 * preset helper, the doctor and the runtime policy editor. The canonical
 * implementation is src/yaml-scan.ts, built to lib/yaml-scan.js.
 *
 * @module dsh-plugin-wsl-env/scripts/yaml-scan
 */
export { findPairDeep, findPairsDeep, findRowDeep, findRowItem, scalarText } from "../lib/yaml-scan.js";
