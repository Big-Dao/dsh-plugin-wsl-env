/**
 * Real Cordis patch-overlay regression checks for `policy-config`: parses
 * shipped `cordis.patch.yml` and profile overrides emitted by
 * `mergePolicyIntoPatch` / `removePolicyFromPatch`, overlays them through
 * `@deepseek-ai/cordis-plugin-include`'s `applyEntryPatches`, and materializes
 * every managed row's real `Config` schema so wholesale `config` replacement
 * can never silently drop a shipped non-policy key (such as
 * `environment-wsl-config.daemonRuntime: electron`).
 *
 *   node --test test/policy-cordis-overlay.test.mjs
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { applyEntryPatches, parseEntryYaml } from "@deepseek-ai/cordis-plugin-include";
import { Config as envConfigSchema } from "../lib/environment-wsl-config.js";
import { WslRoutingFileSystem } from "../lib/fs-routing.js";
import { inspectPolicyFromPatch, mergePolicyIntoPatch, removePolicyFromPatch } from "../lib/policy-config.js";
import { Config as preflightConfigSchema } from "../lib/preflight.js";
import WslSandboxProviderRow from "../lib/sandbox-provider.js";
import { Config as shellEnvConfigSchema } from "../lib/shell-env.js";
import { WslSubprocessRuntime } from "../lib/subprocess.js";
import { WslFileSystem } from "../lib/wsl-filesystem.js";
import { WslShellExecutor } from "../lib/wsl-shell.js";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const SHIPPED = readFileSync(join(ROOT, "cordis.patch.yml"), "utf8");

/** @typedef {import("@deepseek-ai/cordis-plugin-include").PatchOptions} PatchOptions */
/** @typedef {import("@deepseek-ai/cordis-plugin-loader").EntryOptions} EntryOptions */

/**
 * Recursively find an entry by `id` inside a Cordis entry list (including
 * nested `group: true` and `preset-wsl` configs).
 *
 * @param {readonly EntryOptions[]} entries - the root or nested entry list.
 * @param {string} id - the entry id to find.
 * @returns {EntryOptions | undefined} the matching entry, if present.
 */
function findEntryById(entries, id) {
  for (const entry of entries) {
    if (entry.id === id) return entry;
    if (Array.isArray(entry.config)) {
      const nested = findEntryById(/** @type {EntryOptions[]} */ (entry.config), id);
      if (nested !== undefined) return nested;
    } else if (
      typeof entry.config === "object"
      && entry.config !== null
      && "plugins" in entry.config
      && Array.isArray((/** @type {{ plugins?: unknown }} */ (entry.config)).plugins)
    ) {
      const nested = findEntryById(/** @type {EntryOptions[]} */ ((/** @type {{ plugins: EntryOptions[] }} */ (entry.config)).plugins), id);
      if (nested !== undefined) return nested;
    }
  }
  return undefined;
}

/**
 * Parse YAML text into a list of Cordis patch entries.
 *
 * @param {string} yamlText - the patch YAML source.
 * @returns {PatchOptions[]} the parsed patch list.
 */
function parsePatchList(yamlText) {
  const trimmed = yamlText.trim();
  if (trimmed.length === 0) return [];
  const parsed = parseEntryYaml(yamlText);
  assert.ok(Array.isArray(parsed), "expected a top-level patch list");
  return /** @type {PatchOptions[]} */ (parsed);
}

/**
 * Overlay shipped `cordis.patch.yml` and an optional profile override through
 * Cordis's real `applyEntryPatches` implementation.
 *
 * @param {string} profilePatchText - profile `cordis.patch.yml` content.
 * @returns {EntryOptions[]} the resulting Cordis entry tree.
 */
function overlayPatches(profilePatchText) {
  const patches = [...parsePatchList(SHIPPED), ...parsePatchList(profilePatchText)];
  return applyEntryPatches([], patches, () => {}).data;
}

/**
 * Validate a raw entry config with its real Schemastery schema and unwrap
 * `.volatile()` getter handles into plain comparable values.
 *
 * @param {(input?: never) => unknown} schema - the row's Config schema.
 * @param {unknown} rawConfig - raw config from the overlaid Cordis entry.
 * @returns {Record<string, unknown>} materialized plain config object.
 */
function materializeConfig(schema, rawConfig) {
  const parsed = /** @type {Record<string, unknown>} */ (schema(/** @type {never} */ (rawConfig ?? {})));
  /** @type {Record<string, unknown>} */
  const plain = {};
  for (const [key, value] of Object.entries(parsed)) {
    if (
      typeof value === "object"
      && value !== null
      && "get" in value
      && typeof (/** @type {{ get?: unknown }} */ (value)).get === "function"
    ) {
      plain[key] = (/** @type {{ get: () => unknown }} */ (value)).get();
    } else {
      plain[key] = value;
    }
  }
  return plain;
}

/**
 * Return a shallow copy of `obj` without the specified policy-managed keys.
 *
 * @param {Record<string, unknown>} obj - materialized row config.
 * @param {readonly string[]} keys - keys owned by the policy card on this row.
 * @returns {Record<string, unknown>} the non-policy config slice.
 */
function stripKeys(obj, keys) {
  const drop = new Set(keys);
  /** @type {Record<string, unknown>} */
  const copy = {};
  for (const [key, value] of Object.entries(obj)) {
    if (!drop.has(key)) copy[key] = value;
  }
  return copy;
}

/** @type {Array<{ id: string, schema: (input?: never) => unknown, managedKeys: readonly string[] }>} */
const MANAGED_ROWS = [
  {
    id: "subprocess-wsl",
    schema: WslSubprocessRuntime.Config,
    managedKeys: ["distro", "denyReads"],
  },
  {
    id: "fs-routing",
    schema: WslRoutingFileSystem.Config,
    managedKeys: ["distro", "socketIsolation", "interopVisibility"],
  },
  {
    id: "sandbox-wsl",
    schema: WslSandboxProviderRow.Config,
    managedKeys: ["writableRoots", "writableRootsByDistro", "denyReads", "allowDevices", "socketIsolation", "interopVisibility"],
  },
  {
    id: "environment-wsl-config",
    schema: envConfigSchema,
    managedKeys: ["sessionSandbox", "sandboxMode", "writableRoots", "writableRootsByDistro", "denyReads", "allowDevices", "socketIsolation", "interopVisibility", "networkIsolation"],
  },
  {
    id: "wsl-preflight",
    schema: preflightConfigSchema,
    managedKeys: ["distro", "sessionSandbox"],
  },
  {
    id: "wsl-shell-env",
    schema: shellEnvConfigSchema,
    managedKeys: ["distro"],
  },
  {
    id: "wsl-shell",
    schema: WslShellExecutor.Config,
    managedKeys: ["distro", "sessionSandbox", "agentBackend", "writableRoots", "writableRootsByDistro", "denyReads", "allowDevices", "socketIsolation", "interopVisibility", "networkIsolation"],
  },
  {
    id: "wsl-fs",
    schema: WslFileSystem.Config,
    managedKeys: ["distro", "sessionSandbox", "writableRoots", "writableRootsByDistro", "denyReads", "socketIsolation", "interopVisibility"],
  },
];

/**
 * Materialize all managed rows from an overlaid Cordis entry tree.
 *
 * @param {readonly EntryOptions[]} tree - overlaid Cordis entries.
 * @returns {Map<string, Record<string, unknown>>} map of row id to materialized config.
 */
function materializeAll(tree) {
  /** @type {Map<string, Record<string, unknown>>} */
  const configs = new Map();
  for (const row of MANAGED_ROWS) {
    const entry = findEntryById(tree, row.id);
    assert.ok(entry !== undefined, `expected row "${row.id}" in overlaid Cordis tree`);
    configs.set(row.id, materializeConfig(row.schema, entry.config));
  }
  return configs;
}

test("partial policy save from an empty profile preserves every non-policy shipped key across all 8 managed rows", () => {
  const baseline = materializeAll(overlayPatches(""));
  const merged = mergePolicyIntoPatch(SHIPPED, "", { writableRoots: ["~/.npm"] });
  const overlaid = materializeAll(overlayPatches(merged));

  for (const row of MANAGED_ROWS) {
    const before = baseline.get(row.id);
    const after = overlaid.get(row.id);
    assert.ok(before !== undefined && after !== undefined);
    assert.deepEqual(
      stripKeys(after, row.managedKeys),
      stripKeys(before, row.managedKeys),
      `row "${row.id}" lost or altered a non-policy shipped config key under Cordis overlay`,
    );
  }

  const envCfg = overlaid.get("environment-wsl-config");
  assert.ok(envCfg !== undefined);
  assert.equal(envCfg.daemonRuntime, "electron");
  assert.equal(envCfg.sandbox, true);
  assert.equal(envCfg.sandboxMode, "workspace-write");
  assert.equal(envCfg.bootstrapNode, true);
  assert.deepEqual(envCfg.writableRoots, ["~/.npm"]);
});

test("full posture save preserves non-policy shipped keys, applies policy keys, and resets cleanly under Cordis overlay", () => {
  const baseline = materializeAll(overlayPatches(""));
  const merged = mergePolicyIntoPatch(SHIPPED, "", {
    distro: "Debian",
    sessionSandbox: "true",
    agentBackend: "native",
    execHostSandboxMode: "danger-full-access",
    writableRoots: ["~/.npm"],
    writableRootsByDistro: { ubuntu: ["~/.cache"] },
    denyReads: ["~/.ssh"],
    allowDevices: ["kvm"],
    socketIsolation: "strict",
    interopVisibility: "masked",
    networkIsolation: "none",
  });
  const overlaid = materializeAll(overlayPatches(merged));

  for (const row of MANAGED_ROWS) {
    const before = baseline.get(row.id);
    const after = overlaid.get(row.id);
    assert.ok(before !== undefined && after !== undefined);
    assert.deepEqual(
      stripKeys(after, row.managedKeys),
      stripKeys(before, row.managedKeys),
      `row "${row.id}" lost or altered a non-policy shipped config key on full posture save`,
    );
  }

  assert.equal(overlaid.get("subprocess-wsl")?.distro, "Debian");
  assert.deepEqual(overlaid.get("subprocess-wsl")?.denyReads, ["~/.ssh"]);
  assert.equal(overlaid.get("fs-routing")?.distro, "Debian");
  assert.equal(overlaid.get("fs-routing")?.socketIsolation, "strict");
  assert.equal(overlaid.get("fs-routing")?.interopVisibility, "masked");
  assert.deepEqual(overlaid.get("sandbox-wsl")?.writableRoots, ["~/.npm"]);
  assert.deepEqual(overlaid.get("sandbox-wsl")?.writableRootsByDistro, { ubuntu: ["~/.cache"] });
  assert.deepEqual(overlaid.get("sandbox-wsl")?.denyReads, ["~/.ssh"]);
  assert.deepEqual(overlaid.get("sandbox-wsl")?.allowDevices, ["kvm"]);
  assert.equal(overlaid.get("environment-wsl-config")?.daemonRuntime, "electron");
  assert.equal(overlaid.get("environment-wsl-config")?.sessionSandbox, true);
  assert.equal(overlaid.get("environment-wsl-config")?.sandboxMode, "danger-full-access");
  assert.equal(overlaid.get("environment-wsl-config")?.bootstrapNode, true);
  assert.deepEqual(overlaid.get("environment-wsl-config")?.writableRoots, ["~/.npm"]);
  assert.deepEqual(overlaid.get("environment-wsl-config")?.writableRootsByDistro, { ubuntu: ["~/.cache"] });
  assert.deepEqual(overlaid.get("environment-wsl-config")?.denyReads, ["~/.ssh"]);
  assert.deepEqual(overlaid.get("environment-wsl-config")?.allowDevices, ["kvm"]);
  assert.equal(overlaid.get("environment-wsl-config")?.socketIsolation, "strict");
  assert.equal(overlaid.get("environment-wsl-config")?.interopVisibility, "masked");
  assert.equal(overlaid.get("environment-wsl-config")?.networkIsolation, "none");
  assert.equal(overlaid.get("wsl-preflight")?.distro, "Debian");
  assert.equal(overlaid.get("wsl-preflight")?.sessionSandbox, true);
  assert.equal(overlaid.get("wsl-shell-env")?.distro, "Debian");
  assert.equal(overlaid.get("wsl-shell")?.distro, "Debian");
  assert.equal(overlaid.get("wsl-shell")?.sessionSandbox, true);
  assert.equal(overlaid.get("wsl-shell")?.agentBackend, "native");
  assert.equal(overlaid.get("wsl-shell")?.networkIsolation, "none");
  assert.deepEqual(overlaid.get("wsl-shell")?.allowDevices, ["kvm"]);
  assert.equal(overlaid.get("wsl-fs")?.distro, "Debian");
  assert.equal(overlaid.get("wsl-fs")?.sessionSandbox, true);
  assert.deepEqual(overlaid.get("wsl-fs")?.writableRoots, ["~/.npm"]);

  const reset = removePolicyFromPatch(SHIPPED, merged);
  assert.equal(reset, "");
  const afterReset = materializeAll(overlayPatches(reset));
  for (const row of MANAGED_ROWS) {
    assert.deepEqual(
      afterReset.get(row.id),
      baseline.get(row.id),
      `row "${row.id}" did not return to shipped baseline after reset`,
    );
  }
});

test("legacy partial environment-wsl-config override reproduces Cordis config replacement and heals on save", () => {
  const baseline = materializeAll(overlayPatches(""));
  const legacyBroken = [
    "- id: environment-wsl-config",
    "  config:",
    "    writableRoots: [~/.npm]",
    "",
  ].join("\n");

  // Confirm raw Cordis overlay of the pre-fix partial override really drops daemonRuntime to "node" under Node.
  const brokenOverlay = materializeAll(overlayPatches(legacyBroken));
  assert.equal(brokenOverlay.get("environment-wsl-config")?.daemonRuntime, "node");

  const report = inspectPolicyFromPatch(SHIPPED, legacyBroken);
  assert.ok(report.drifts.includes("daemonRuntime: environment-wsl-config missing shipped default"));

  const healed = mergePolicyIntoPatch(SHIPPED, legacyBroken, report.policy);
  const healedOverlay = materializeAll(overlayPatches(healed));
  assert.equal(healedOverlay.get("environment-wsl-config")?.daemonRuntime, "electron");
  for (const row of MANAGED_ROWS) {
    const before = baseline.get(row.id);
    const after = healedOverlay.get(row.id);
    assert.ok(before !== undefined && after !== undefined);
    assert.deepEqual(
      stripKeys(after, row.managedKeys),
      stripKeys(before, row.managedKeys),
      `row "${row.id}" diverged on non-policy shipped keys after healing`,
    );
  }
});
