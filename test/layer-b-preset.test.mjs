/** @file Dedicated Layer B preset stays aligned with rc.4 standard tool surface without Layer A providers. */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { parseEntryYaml } from "@deepseek-ai/cordis-plugin-include";
import { expectedSlots, parsePatch, presetOf, slotDiffs } from "../scripts/preset-sync.mjs";
const B = /** @type {any[]} */ (parseEntryYaml(readFileSync(new URL("../cordis.patch.yml", import.meta.url), "utf8")));
const U = parsePatch(readFileSync(new URL("./fixtures/standard.patch.dsh-0.3.0-rc.4.yml", import.meta.url), "utf8"));
test("Layer B preset mirrors rc.4 standard with bound bash enabled and no Layer A rows", () => {
  const shipped = B.flatMap((entry) => Array.isArray(entry.insert) ? entry.insert : []);
  const row = shipped.find((entry) => entry.id === "preset-wsl-exec-host");
  assert.ok(row !== undefined);
  assert.equal(row.id, "preset-wsl-exec-host");
  assert.equal(row.config.id, "wsl-exec-host");
  const plugins = /** @type {any[]} */ (row.config.plugins);
  const upstream = presetOf(U, "preset-standard").plugins;
  assert.deepEqual(slotDiffs("wsl-exec-host", expectedSlots(upstream), plugins), []);
  for (const id of ["tool-bash", "tool-pwsh"]) {
    const actual = plugins.find((r) => r.id === id);
    assert.equal(typeof actual.disabled, "boolean");
    assert.equal(actual.disabled, id === "tool-pwsh");
  }
  for (const forbidden of ["wsl-shell", "wsl-fs", "wsl-doctor-tool"]) {
    assert.ok(!plugins.some((r) => r.id === forbidden), `${forbidden} must not be part of Layer B`);
  }
  const flat = JSON.stringify(plugins);
  assert.ok(!flat.includes("dsh-plugin-wsl-env/shell"));
  assert.ok(!flat.includes("dsh-plugin-wsl-env/fs"));
});
