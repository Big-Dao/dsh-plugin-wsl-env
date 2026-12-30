/** @file Dedicated Layer B preset stays aligned with the pinned standard tool surface without Layer A providers. */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { parseEntryYaml } from "@deepseek-ai/cordis-plugin-include";
import { expectedSlots, parsePatch, pinnedLine, presetOf, ptcSnapshotPath, slotDiffs } from "../scripts/preset-sync.mjs";
const ROOT = fileURLToPath(new URL("..", import.meta.url));
const line = pinnedLine(JSON.parse(readFileSync(join(ROOT, "package.json"), "utf8")));
const B = /** @type {any[]} */ (parseEntryYaml(readFileSync(new URL("../cordis.patch.yml", import.meta.url), "utf8")));
const U_PTC = parsePatch(readFileSync(ptcSnapshotPath(line), "utf8"));
test(`Layer B preset mirrors ${line} ptc with bound bash enabled and no Layer A rows`, () => {
  const shipped = B.flatMap((entry) => Array.isArray(entry.insert) ? entry.insert : []);
  const row = shipped.find((entry) => entry.id === "preset-wsl-exec-host");
  assert.ok(row !== undefined);
  assert.equal(row.id, "preset-wsl-exec-host");
  assert.equal(row.config.id, "wsl-exec-host");
  const plugins = /** @type {any[]} */ (row.config.plugins);
  const upstream = presetOf(U_PTC, "preset-ptc").plugins;
  const expected = expectedSlots(upstream).map((slot) => slot.id === "tool-cua" && slot.row !== undefined
    ? { ...slot, row: { ...slot.row, disabled: true } }
    : slot);
  const jobsIndex = expected.findIndex((slot) => slot.id === "tool-jobs");
  expected.splice(jobsIndex + 1, 0, { id: "wsl-doctor-tool", own: true });
  const documentIndex = expected.findIndex((slot) => slot.id === "tool-document");
  expected.splice(documentIndex + 1, 0, { id: "lsp-wsl", own: true });
  assert.deepEqual(slotDiffs("wsl-exec-host", expected, plugins), []);
  for (const id of ["tool-bash", "tool-pwsh", "tool-cua"]) {
    const actual = plugins.find((r) => r.id === id);
    assert.equal(typeof actual.disabled, "boolean");
    assert.equal(actual.disabled, id === "tool-pwsh" || id === "tool-cua");
  }
  const cua = plugins.find((r) => r.id === "tool-cua");
  assert.equal(cua?.config?.exposedTool, "cua");
  const ptcRegistry = plugins.find((r) => r.id === "tool-registry-ptc");
  assert.ok(ptcRegistry !== undefined, "Layer B preset mounts tool-registry-ptc");
  assert.notEqual(ptcRegistry.disabled, true);
  for (const forbidden of ["wsl-shell", "wsl-fs"]) {
    assert.ok(!plugins.some((r) => r.id === forbidden), `${forbidden} must not be part of Layer B`);
  }
  const flat = JSON.stringify(plugins);
  assert.ok(!flat.includes("dsh-plugin-wsl-env/shell"));
  assert.ok(!flat.includes("dsh-plugin-wsl-env/fs"));
});

test("Layer B is the primary WSL preset and Layer A is marked compatible", () => {
  const rows = B.flatMap((entry) => Array.isArray(entry.insert) ? entry.insert : []);
  const layerB = rows.find((entry) => entry.id === "preset-wsl-exec-host");
  const layerA = rows.find((entry) => entry.id === "preset-wsl");
  assert.equal(layerB?.config?.name, "WSL 环境");
  assert.equal(layerA?.config?.name, "WSL 环境（旧版）");
  assert.equal(layerB?.config?.availability, "hidden");
  assert.equal(layerA?.config?.availability, "hidden");
  assert.equal(layerB?.config?.description, "在 WSL 中运行文件工具、bash 与代码执行；按 WSL 工作区自动启用，部分功能仍有限制。");
  assert.equal(layerA?.config?.description, "早期 WSL 兼容方式；仅用于未升级或已回滚的旧工作区与旧会话。");
  assert.equal(layerB?.config?.id, "wsl-exec-host");
  assert.equal(layerA?.config?.id, "wsl");
});
