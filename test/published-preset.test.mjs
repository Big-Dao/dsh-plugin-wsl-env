/**
 * Offline regression guard for the published-artifact preset check.
 *
 * The local preset tests compare the WSL presets with a committed snapshot.
 * Those tests stayed green when the snapshot itself was refreshed from an
 * unreleased upstream `master`, because the presets and snapshot drifted
 * together. This suite compares against metadata extracted from the
 * published `@deepseek-ai/dsh-web-app` tarball for the pinned line: the
 * snapshot digest and the packages every WSL preset row resolves from.
 *
 * `pnpm run test:unit` stays offline; CI also runs
 * `pnpm run check:preset-release`, which re-fetches that tarball and verifies
 * this committed metadata against it.
 *
 *   node test/published-preset.test.mjs
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { manifestPath, manifestProblems, packageNameOf, presetModules, publishedPresetProblems } from "../scripts/check-preset-release.mjs";
import { parsePatch, pinnedLine, snapshotPath } from "../scripts/preset-sync.mjs";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const pkg = JSON.parse(readFileSync(join(ROOT, "package.json"), "utf8"));
const line = pinnedLine(pkg);
const manifest = JSON.parse(readFileSync(manifestPath(line), "utf8"));
const fixture = readFileSync(snapshotPath(line), "utf8");
const patch = readFileSync(join(ROOT, "cordis.patch.yml"), "utf8");

test("the rc.4 snapshot and both WSL presets match the published dsh-web-app manifest", () => {
  assert.equal(manifest.name, "@deepseek-ai/dsh-web-app");
  assert.equal(manifest.version, line);
  assert.match(String(manifest.standardPresetSha256), /^[0-9a-f]{64}$/u);
  assert.equal(typeof manifest.dependencies["@deepseek-ai/dsh-tool-fs"], "string");
  assert.deepEqual(publishedPresetProblems({ line, fixtureText: fixture, patchText: patch, manifest }), []);
});

test("a preset row the published rc.4 web-app does not ship is rejected", () => {
  // The row that broke rc.4: it exists on upstream master, not in the rc.4 app.
  const anchor = [
    "          - id: persona",
    "            name: '@deepseek-ai/dsh-persona'",
    "            config:",
    "              prefix: You are a coding agent powered by the {{model}} model.",
  ].join("\n");
  const injected = `${anchor}\n${[
    "          - id: progress-updates",
    "            name: '@deepseek-ai/dsh-progress-updates'",
  ].join("\n")}`;
  assert.ok(patch.includes(anchor), "update the injection anchor if the Layer B preset layout changed");
  const broken = patch.replace(anchor, injected);
  const problems = publishedPresetProblems({ line, fixtureText: fixture, patchText: broken, manifest });
  assert.ok(
    problems.some((problem) => problem.includes("preset-wsl-exec-host") && problem.includes("progress-updates") && problem.includes("does not depend on")),
    `expected progress-updates to be rejected, got: ${JSON.stringify(problems)}`,
  );
});

test("a snapshot replaced by an unreleased upstream preset is rejected", () => {
  const drifted = fixture.replace(
    "          - id: persona\n",
    "          - id: progress-updates\n            name: '@deepseek-ai/dsh-progress-updates'\n          - id: persona\n",
  );
  assert.notEqual(drifted, fixture, "the snapshot has no persona row to anchor a drift injection");
  const problems = publishedPresetProblems({ line, fixtureText: drifted, patchText: patch, manifest });
  assert.ok(
    problems.some((problem) => problem.includes("is not the published") && problem.includes("standard.patch")),
    `expected the snapshot digest mismatch, got: ${JSON.stringify(problems)}`,
  );
});

test("manifest drift from the published tarball is reported", () => {
  const publishedPackage = { name: manifest.name, version: manifest.version, dependencies: manifest.dependencies };
  assert.deepEqual(manifestProblems(line, manifest, publishedPackage, fixture), []);
  const stale = {
    ...manifest,
    dependencies: { ...manifest.dependencies, "@deepseek-ai/dsh-progress-updates": "0.3.0-rc.4" },
  };
  const problems = manifestProblems(line, stale, publishedPackage, fixture);
  assert.ok(
    problems.some((problem) => problem.includes("manifest dependencies differ") && problem.includes("progress-updates")),
    `expected stale manifest dependencies to be reported, got: ${JSON.stringify(problems)}`,
  );
});

test("the module walk covers nested groups and skips disabled, structural and own rows", () => {
  assert.equal(packageNameOf("@deepseek-ai/dsh-tool-fs/read"), "@deepseek-ai/dsh-tool-fs");
  assert.equal(packageNameOf("plain-package/subpath"), "plain-package");
  const modules = presetModules(parsePatch(patch));
  const names = new Set(modules.map((entry) => entry.module));
  assert.ok(names.has("@deepseek-ai/dsh-tool-subagent"), "the delegation group's rows must be walked");
  assert.ok(names.has("@deepseek-ai/dsh-workflow-ptc"));
  assert.ok(!names.has("@deepseek-ai/dsh-tool-pwsh"), "disabled rows are not mounted");
  assert.ok(!names.has("dsh-plugin-wsl-env/shell"), "the plugin's own rows are checked by the build");
  assert.ok(!names.has("@deepseek-ai/dsh-progress-updates"));
});
