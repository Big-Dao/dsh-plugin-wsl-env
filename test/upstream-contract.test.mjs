/**
 * Unit tests for `scripts/check-upstream-contract.mjs`: client contract
 * extraction and all five upstream audit checks against synthetic fixtures.
 *
 *   node --test test/upstream-contract.test.mjs
 */
import assert from "node:assert/strict";
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import {
  COMPENSATED_DUAL_FACE_DISABLES,
  extractClientContracts,
  packageNameOf,
  runAudit,
} from "../scripts/check-upstream-contract.mjs";
import { pinnedLine, snapshotPath } from "../scripts/preset-sync.mjs";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");

/** The harness line this package pins, and therefore the snapshot it compares against. */
const PINNED = pinnedLine(JSON.parse(readFileSync(join(ROOT, "package.json"), "utf8")));

/**
 * Create a minimal fake upstream checkout + plugin fixture pair so each audit
 * leg can be exercised deterministically without reading external workspaces.
 *
 * @param {(paths: { upstream: string, plugin: string }) => void} [customize] - optional mutator.
 * @returns {{ root: string, upstream: string, plugin: string }} temp roots.
 */
function createFixture(customize) {
  const root = mkdtempSync(join(tmpdir(), "dsh-upstream-contract-"));
  const upstream = join(root, "upstream");
  const plugin = join(root, "plugin");

  mkdirSync(join(upstream, "packages", "bundle", "base"), { recursive: true });
  mkdirSync(join(upstream, "packages", "bundle", "web-app", "presets"), { recursive: true });
  mkdirSync(join(upstream, "packages", "subprocess", "local"), { recursive: true });
  mkdirSync(join(upstream, "packages", "sandbox", "local"), { recursive: true });
  mkdirSync(join(upstream, "packages", "fs", "sandbox"), { recursive: true });
  mkdirSync(join(upstream, "packages", "host", "directory-picker-auto"), { recursive: true });
  mkdirSync(join(upstream, "packages", "api", "terminal-controller"), { recursive: true });
  mkdirSync(join(upstream, "packages", "api", "workspace-files"), { recursive: true });
  mkdirSync(join(upstream, "packages", "extensions", "cordis-client-runner", "src", "client"), { recursive: true });
  mkdirSync(join(upstream, "packages", "client", "ui-directory-picker-browse", "src", "client"), { recursive: true });
  mkdirSync(join(upstream, "packages", "client", "ui-context-menu", "src", "client"), { recursive: true });
  mkdirSync(join(upstream, "docs", "upgrade-guide", "v0.2.3-alpha.3", "directory-picker-composition"), { recursive: true });

  writeFileSync(join(upstream, "packages", "bundle", "base", "cordis.patch.yml"), `- insert:
    - id: subprocess
      name: '@deepseek-ai/dsh-subprocess-local'
    - id: sandbox
      name: '@deepseek-ai/dsh-sandbox-local'
    - id: fs-sandbox
      name: '@deepseek-ai/dsh-fs-sandbox'
`);
  writeFileSync(join(upstream, "packages", "bundle", "web-app", "package.json"), JSON.stringify({
    name: "@deepseek-ai/dsh-web-app",
    version: "0.2.3-alpha.4",
  }));
  writeFileSync(join(upstream, "packages", "bundle", "web-app", "cordis.patch.yml"), `- insert:
    - id: directory-picker
      name: '@deepseek-ai/dsh-host-directory-picker-auto'
    - id: terminal-controller
      name: '@deepseek-ai/dsh-api-terminal-controller'
    - id: workspace-files
      name: '@deepseek-ai/dsh-api-workspace-files'
`);
  cpSync(snapshotPath(PINNED), join(upstream, "packages", "bundle", "web-app", "presets", "standard.patch.yml"));

  for (const [pkgPath, name, hasClient] of /** @type {Array<[string[], string, boolean]>} */ ([
    [["subprocess", "local"], "@deepseek-ai/dsh-subprocess-local", false],
    [["sandbox", "local"], "@deepseek-ai/dsh-sandbox-local", false],
    [["fs", "sandbox"], "@deepseek-ai/dsh-fs-sandbox", false],
    [["host", "directory-picker-auto"], "@deepseek-ai/dsh-host-directory-picker-auto", true],
    [["api", "terminal-controller"], "@deepseek-ai/dsh-api-terminal-controller", false],
    [["api", "workspace-files"], "@deepseek-ai/dsh-api-workspace-files", false],
  ])) {
    writeFileSync(join(upstream, "packages", ...pkgPath, "package.json"), JSON.stringify({
      name,
      version: "0.2.3-alpha.4",
      ...(hasClient ? { dsh: { client: { platform: "web" } } } : {}),
    }));
  }

  const slotCatalog = [
    "sidebar.panellist",
    "main",
    "conversation.input.dock",
    "conversation.session.header.utilities",
    "shell.overlay",
    "conversation.hero.workspace.directoryFlow",
    "sidebar.workspaces.directoryFlow",
    "workspace.picker.directoryFlow",
  ].map((key) => `  {\n    key: '${key}',\n  },`).join("\n");
  writeFileSync(
    join(upstream, "packages", "extensions", "cordis-client-runner", "src", "client", "slot-catalog.ts"),
    `export const CLIENT_SLOT_API = [\n${slotCatalog}\n];\n`,
  );
  writeFileSync(
    join(upstream, "packages", "client", "ui-directory-picker-browse", "src", "client", "index.ts"),
    "ctx.slots.registerFactory({ name: 'directory.browser.web', scope: 'root' }, BrowseDirectoryFlow);\n",
  );
  writeFileSync(
    join(upstream, "packages", "client", "ui-context-menu", "src", "client", "index.ts"),
    "export type Target = 'sessionHeader';\n",
  );

  mkdirSync(join(plugin, "client"), { recursive: true });
  cpSync(join(ROOT, "package.json"), join(plugin, "package.json"));
  cpSync(join(ROOT, "cordis.patch.yml"), join(plugin, "cordis.patch.yml"));
  cpSync(join(ROOT, "client"), join(plugin, "client"), { recursive: true });

  customize?.({ upstream, plugin });
  return { root, upstream, plugin };
}

test("extractClientContracts captures all client slots, external factories, and menu targets", () => {
  const contracts = extractClientContracts(join(ROOT, "client"));
  assert.deepEqual(contracts.slots, [
    "conversation.hero.workspace.directoryFlow",
    "conversation.input.dock",
    "conversation.session.header.utilities",
    "main",
    "shell.overlay",
    "sidebar.panellist",
    "sidebar.workspaces.directoryFlow",
    "workspace.picker.directoryFlow",
  ]);
  assert.deepEqual(contracts.externalFactories, ["directory.browser.web"]);
  assert.deepEqual(contracts.contextMenuTargets, ["sessionHeader"]);
  assert.equal(packageNameOf("@deepseek-ai/dsh-host-directory-picker-auto/client"), "@deepseek-ai/dsh-host-directory-picker-auto");
  assert.equal(COMPENSATED_DUAL_FACE_DISABLES["directory-picker"]?.compensatedBy, "client/directory-flow.js");
});

test("runAudit passes on a conforming upstream fixture", () => {
  const fixture = createFixture();
  try {
    const result = runAudit({ upstreamDir: fixture.upstream, pluginRoot: fixture.plugin, strictUpgrades: true });
    assert.equal(result.ok, true, result.errors.join("\n"));
    assert.deepEqual(result.errors, []);
    assert.equal(result.disabledRows.length, 4);
    assert.equal(result.upgrades.total, 0);
    assert.deepEqual(result.upgrades.unreviewed, []);
  } finally {
    rmSync(fixture.root, { recursive: true, force: true });
  }
});

test("runAudit fails when an uncompensated disabled row gains a browser half (dsh.client)", () => {
  const fixture = createFixture(({ upstream }) => {
    writeFileSync(join(upstream, "packages", "sandbox", "local", "package.json"), JSON.stringify({
      name: "@deepseek-ai/dsh-sandbox-local",
      version: "0.2.3-alpha.4",
      dsh: { client: { platform: "web" } },
    }));
  });
  try {
    const result = runAudit({ upstreamDir: fixture.upstream, pluginRoot: fixture.plugin });
    assert.equal(result.ok, false);
    assert.ok(result.errors.some((err) => err.includes('disabled row "sandbox"') && err.includes("@deepseek-ai/dsh-sandbox-local")));
  } finally {
    rmSync(fixture.root, { recursive: true, force: true });
  }
});

test("runAudit fails when an injected slot or external factory disappears upstream", () => {
  const missingSlot = createFixture(({ upstream }) => {
    const catalog = join(upstream, "packages", "extensions", "cordis-client-runner", "src", "client", "slot-catalog.ts");
    writeFileSync(catalog, readFileSync(catalog, "utf8").replace("sidebar.workspaces.directoryFlow", "sidebar.workspaces.renamed"));
  });
  const missingFactory = createFixture(({ upstream }) => {
    writeFileSync(
      join(upstream, "packages", "client", "ui-directory-picker-browse", "src", "client", "index.ts"),
      "ctx.slots.registerFactory({ name: 'directory.browser.v2', scope: 'root' }, BrowseDirectoryFlow);\n",
    );
  });
  try {
    const slotRes = runAudit({ upstreamDir: missingSlot.upstream, pluginRoot: missingSlot.plugin });
    assert.equal(slotRes.ok, false);
    assert.ok(slotRes.errors.some((err) => err.includes("sidebar.workspaces.directoryFlow")));

    const factoryRes = runAudit({ upstreamDir: missingFactory.upstream, pluginRoot: missingFactory.plugin });
    assert.equal(factoryRes.ok, false);
    assert.ok(factoryRes.errors.some((err) => err.includes("directory.browser.web")));
  } finally {
    rmSync(missingSlot.root, { recursive: true, force: true });
    rmSync(missingFactory.root, { recursive: true, force: true });
  }
});

test("runAudit reports preset parity drift and unreviewed upgrade guides", () => {
  const fixture = createFixture(({ upstream }) => {
    const presetPath = join(upstream, "packages", "bundle", "web-app", "presets", "standard.patch.yml");
    writeFileSync(presetPath, `${readFileSync(presetPath, "utf8")}          - id: brand-new-row\n            name: '@deepseek-ai/dsh-brand-new'\n`);
    mkdirSync(join(upstream, "docs", "upgrade-guide", `v${PINNED}`, "brand-new-breaking-change"), { recursive: true });
  });
  try {
    const slug = `v${PINNED}/brand-new-breaking-change`;
    const lax = runAudit({ upstreamDir: fixture.upstream, pluginRoot: fixture.plugin });
    assert.equal(lax.ok, false);
    assert.ok(lax.errors.some((err) => err.includes("brand-new-row")));
    assert.deepEqual(lax.upgrades.unreviewed, [slug]);
    assert.ok(lax.warnings.some((warn) => warn.includes(slug)));

    const strict = runAudit({ upstreamDir: fixture.upstream, pluginRoot: fixture.plugin, strictUpgrades: true });
    assert.equal(strict.ok, false);
    assert.ok(strict.errors.some((err) => err.includes(slug)));
  } finally {
    rmSync(fixture.root, { recursive: true, force: true });
  }
});

test("runAudit also passes on the 0.2.3-alpha.3 direct-slot picker layout", () => {
  const fixture = createFixture(({ upstream }) => {
    writeFileSync(join(upstream, "packages", "host", "directory-picker-auto", "package.json"), JSON.stringify({
      name: "@deepseek-ai/dsh-host-directory-picker-auto",
      version: "0.2.3-alpha.3",
    }));
    writeFileSync(
      join(upstream, "packages", "client", "ui-directory-picker-browse", "src", "client", "index.ts"),
      "ctx.slots.inject('sidebar.workspaces.directoryFlow', () => ctx.slots.register({ name: 'sidebar.workspaces.directoryFlow' }, BrowseFlow));\n",
    );
  });
  try {
    const result = runAudit({ upstreamDir: fixture.upstream, pluginRoot: fixture.plugin });
    assert.equal(result.ok, true, result.errors.join("\n"));
  } finally {
    rmSync(fixture.root, { recursive: true, force: true });
  }
});
