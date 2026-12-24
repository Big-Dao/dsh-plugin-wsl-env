import test from "node:test";
import assert from "node:assert/strict";
import {
  compactModeText,
  countSessionTypes,
  migrationStateText,
  sessionTypeText,
  targetModeText,
  workspaceModeText,
  workspaceTagsText,
} from "../client/mode-ui.js";

/**
 * @param {string} key - the catalog key.
 * @param {Record<string, unknown>} [params] - template params.
 * @returns {string} a stable label carrying the key and any params.
 */
const t = (key, params) => `${key}${params === undefined ? "" : JSON.stringify(params)}`;

test("type, workspace, migration and compact labels cover every host key", () => {
  assert.equal(sessionTypeText(t, { type: "legacy-wsl-b", repair: { needed: true, state: "pending", target: "wsl-b" } }), "mode.type.legacyB");
  assert.equal(sessionTypeText(t, { type: "wsl-a", repair: { needed: false, state: "converted", target: "wsl-a" } }), "mode.type.wslAmode.convertedSuffix");
  assert.equal(workspaceModeText(t, "wsl-b"), "mode.workspace.wslB");
  assert.equal(workspaceModeText(t, "mixed"), "mode.workspace.mixed");
  assert.equal(migrationStateText(t, "migrated"), "mode.migration.migrated");
  assert.equal(migrationStateText(t, "pending"), "mode.migration.pending");
  assert.equal(targetModeText(t, "host"), "mode.target.host");
  assert.equal(workspaceTagsText(t, ["multi-directory", "bundle-unavailable"]), "mode.tag.multiDirectory · mode.tag.bundleUnavailable");
  assert.equal(compactModeText(t, { type: "windows-access" }), "mode.compact.windowsAccess");
  assert.equal(compactModeText(t, { type: "unknown" }), "mode.compact.unknown");
});

test("session type counts include every host type", () => {
  assert.deepEqual([...countSessionTypes([
    { type: "wsl-b" }, { type: "wsl-b" }, { type: "legacy-wsl-a" }, { type: "windows" },
  ]).entries()], [["wsl-b", 2], ["legacy-wsl-a", 1], ["windows", 1]]);
});
