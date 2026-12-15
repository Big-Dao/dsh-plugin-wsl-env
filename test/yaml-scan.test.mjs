/**
 * Unit tests for the shared read-only YAML node scanners.
 *
 *   node --test test/yaml-scan.test.mjs
 */
import assert from "node:assert/strict";
import test from "node:test";
import { parseDocument } from "yaml";
import { findPairDeep, findPairsDeep, findRowDeep, findRowItem, scalarText } from "../scripts/yaml-scan.mjs";

test("findRowDeep and findRowItem find nested rows in block and flow YAML", () => {
  const doc = parseDocument([
    "- id: preset-wsl",
    "  config:",
    "    plugins:",
    "      - id: wsl-shell",
    "        config: { distro: Ubuntu }",
    "      - { id: wsl-fs, config: {} }",
    "",
  ].join("\n"));
  assert.deepEqual(findRowDeep(doc.contents, "wsl-shell")?.toJS(doc), { id: "wsl-shell", config: { distro: "Ubuntu" } });
  assert.deepEqual(findRowDeep(doc.contents, "wsl-fs")?.toJS(doc), { id: "wsl-fs", config: {} });
  assert.deepEqual(findRowItem(doc.contents, "wsl-fs")?.toJS(doc), { id: "wsl-fs", config: {} });
  assert.equal(findRowDeep(doc.contents, "absent"), undefined);
  assert.equal(findRowItem(doc.contents, "absent"), undefined);
});

test("findRowItem only accepts sequence-item rows while findRowDeep finds any mapping by id", () => {
  const doc = parseDocument("id: preset-wsl\nconfig:\n  id: wsl-shell\n");
  assert.equal(findRowItem(doc.contents, "preset-wsl"), undefined);
  assert.deepEqual(findRowDeep(doc.contents, "preset-wsl")?.toJS(doc), { id: "preset-wsl", config: { id: "wsl-shell" } });
});

test("findPairDeep and scalarText read values without turning empty values into absent pairs", () => {
  const doc = parseDocument("rows:\n  - id: a\n    writableRoots: []\n    mode: strict\n    empty:\n");
  const row = findRowDeep(doc.contents, "a");
  assert.ok(row !== undefined);
  assert.equal(scalarText(findPairDeep(row, "mode")?.value), "strict");
  assert.equal(scalarText(findPairDeep(row, "empty")?.value), undefined);
  assert.ok(findPairDeep(row, "writableRoots") !== undefined, "an empty value still has a pair");
  assert.equal(scalarText(row.get("id", true)), "a");
});

test("findPairsDeep collects every matching pair in document order", () => {
  const doc = parseDocument([
    "- id: first",
    "  config: { substrate: agent, distro: Ubuntu }",
    "- id: second",
    "  config: { substrate: share, distro: '' }",
  ].join("\n"));
  assert.deepEqual(
    findPairsDeep(doc.contents, "substrate").map((pair) => scalarText(pair.value)),
    ["agent", "share"],
  );
  assert.deepEqual(
    findPairsDeep(doc.contents, "distro").map((pair) => scalarText(pair.value)),
    ["Ubuntu", ""],
  );
});
