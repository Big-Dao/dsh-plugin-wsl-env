/** @file Dedicated Layer B preset stays aligned with the pinned standard tool surface without Layer A providers. */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { parseEntryYaml } from "@deepseek-ai/cordis-plugin-include";
import { expectedSlots, parsePatch, pinnedLine, presetOf, slotDiffs, snapshotPath } from "../scripts/preset-sync.mjs";
const ROOT = fileURLToPath(new URL("..", import.meta.url));
const line = pinnedLine(JSON.parse(readFileSync(join(ROOT, "package.json"), "utf8")));
const B = /** @type {any[]} */ (parseEntryYaml(readFileSync(new URL("../cordis.patch.yml", import.meta.url), "utf8")));
const U = parsePatch(readFileSync(snapshotPath(line), "utf8"));
test(`Layer B preset mirrors ${line} standard with bound bash enabled and no Layer A rows`, () => {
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

test("Layer B is the primary WSL preset and Layer A is marked compatible", () => {
  const rows = B.flatMap((entry) => Array.isArray(entry.insert) ? entry.insert : []);
  const layerB = rows.find((entry) => entry.id === "preset-wsl-exec-host");
  const layerA = rows.find((entry) => entry.id === "preset-wsl");
  assert.equal(layerB?.config?.name, "标准模式（WSL）");
  assert.equal(layerA?.config?.name, "标准模式（WSL 兼容）");
  assert.equal(layerB?.config?.description, "通过 WSL 执行主机运行绑定文件工具与 bash；部分功能仍有限制。");
  assert.equal(layerA?.config?.description, "旧 Layer A WSL 兼容模式；用于旧会话和迁移跳过/回滚后的工作区。");
  assert.equal(layerB?.config?.id, "wsl-exec-host");
  assert.equal(layerA?.config?.id, "wsl");
});
