/**
 * Unit tests for `lib/policy-config.js`: policy validation, conflict detection,
 * non-destructive YAML patch parsing/merging/resetting, drift and nested-id
 * repair, atomic writes, and distro cache probing.
 *
 *   node --test test/policy-config.test.mjs
 */
import assert from "node:assert/strict";
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import {
  DEFAULT_POLICY,
  PolicyPatchFormatError,
  PolicyTaggedKeyError,
  PolicyValidationError,
  SECURITY_POSTURES,
  clonePolicy,
  derivePosture,
  detectDistroToolchainCaches,
  ensureDistroWritableRoots,
  extractShippedPresetBlock,
  findNestedRowIds,
  inspectPolicyFromPatch,
  mergePolicyIntoPatch,
  readPatchFileSafeAsync,
  removePolicyFromPatch,
  validatePolicyInput,
  writePatchFileAtomicAsync,
} from "../lib/policy-config.js";
import { effectiveMaskWindowsDrive, sameWritableRootsByDistro } from "../lib/policy-core.js";
import { findRowDeep } from "../lib/yaml-scan.js";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const SHIPPED = readFileSync(join(ROOT, "cordis.patch.yml"), "utf8");

test("derivePosture and clonePolicy classify standard, balanced, strict, and custom postures", () => {
  const cloned = clonePolicy(DEFAULT_POLICY);
  assert.deepEqual(cloned, DEFAULT_POLICY);
  assert.notEqual(cloned.writableRoots, DEFAULT_POLICY.writableRoots);
  assert.deepEqual(clonePolicy(undefined), DEFAULT_POLICY);
  const partial = clonePolicy({
    writableRootsByDistro: /** @type {Record<string, string[]>} */ (/** @type {unknown} */ ({ Ubuntu: ["~/.npm"], Debian: null })),
  });
  assert.deepEqual(partial.writableRootsByDistro, { Ubuntu: ["~/.npm"], Debian: [] });
  assert.equal(derivePosture(DEFAULT_POLICY), "standard");
  assert.equal(derivePosture(SECURITY_POSTURES.balanced), "balanced");
  assert.equal(derivePosture(SECURITY_POSTURES.strict), "strict");
  assert.equal(derivePosture({ ...SECURITY_POSTURES.strict, networkIsolation: "none" }), "custom");
});

test("validatePolicyInput normalizes valid input and deduplicates lists", () => {
  const valid = validatePolicyInput({
    distro: " Ubuntu-24.04 ",
    sessionSandbox: "true",
    agentBackend: "native",
    writableRoots: [" ~/.npm ", "~/.npm", "/opt/cache"],
    denyReads: [" ~/.ssh ", "~/.ssh", "/etc/secret"],
    socketIsolation: "strict",
    interopVisibility: "masked",
    networkIsolation: "none",
  });
  assert.deepEqual(valid, {
    distro: "Ubuntu-24.04",
    sessionSandbox: "true",
    agentBackend: "native",
    execHostSandboxMode: "workspace-write",
    writableRoots: ["~/.npm", "/opt/cache"],
    writableRootsByDistro: {},
    denyReads: ["~/.ssh", "/etc/secret"],
    allowDevices: [],
    socketIsolation: "strict",
    interopVisibility: "masked",
    networkIsolation: "none",
  });
  assert.deepEqual(validatePolicyInput({}), DEFAULT_POLICY);
});

test("validatePolicyInput keeps per-distro writable roots sorted and validates every list", () => {
  const valid = validatePolicyInput({
    writableRoots: ["~/.npm"],
    writableRootsByDistro: {
      ubuntu: [" ~/.cache ", "~/.cache"],
      Debian: [],
    },
  });
  // Keys are sorted so the written YAML and the inspected state compare byte-for-byte.
  assert.deepEqual(valid.writableRootsByDistro, { Debian: [], ubuntu: ["~/.cache"] });

  // A distro entry naming a denied path conflicts even when the shared list does not.
  assert.throws(
    () => validatePolicyInput({ writableRootsByDistro: { ubuntu: ["~/.ssh"] }, denyReads: ["~/.ssh"] }),
    /Conflict between writableRoots/,
  );
  assert.throws(() => validatePolicyInput({ writableRootsByDistro: [] }), PolicyValidationError);
  assert.throws(() => validatePolicyInput({ writableRootsByDistro: { "bad name": ["~/.npm"] } }), PolicyValidationError);
  assert.throws(() => validatePolicyInput({ writableRootsByDistro: { ubuntu: "nope" } }), PolicyValidationError);
});

test("validatePolicyInput rejects malformed payloads, paths, enums, and writable/deny conflicts", () => {
  assert.throws(() => validatePolicyInput(null), PolicyValidationError);
  assert.throws(() => validatePolicyInput([]), PolicyValidationError);
  assert.throws(() => validatePolicyInput({ writableRoots: "nope" }), PolicyValidationError);
  assert.throws(() => validatePolicyInput({ writableRoots: Array(65).fill("~/.npm") }), PolicyValidationError);
  assert.throws(() => validatePolicyInput({ writableRoots: [123] }), PolicyValidationError);
  assert.throws(() => validatePolicyInput({ writableRoots: ["   "] }), PolicyValidationError);
  assert.throws(() => validatePolicyInput({ writableRoots: [`/${"a".repeat(520)}`] }), PolicyValidationError);
  assert.throws(() => validatePolicyInput({ writableRoots: ["/tmp\n/bad"] }), PolicyValidationError);
  assert.throws(() => validatePolicyInput({ writableRoots: ["relative/path"] }), PolicyValidationError);
  assert.throws(() => validatePolicyInput({ writableRoots: ["~/.cache/../ssh"] }), PolicyValidationError);

  assert.throws(() => validatePolicyInput({ denyReads: "nope" }), PolicyValidationError);
  assert.throws(() => validatePolicyInput({ denyReads: Array(65).fill("~/.ssh") }), PolicyValidationError);
  assert.throws(() => validatePolicyInput({ denyReads: [123] }), PolicyValidationError);
  assert.throws(() => validatePolicyInput({ denyReads: [""] }), PolicyValidationError);
  assert.throws(() => validatePolicyInput({ denyReads: [`~/${"b".repeat(520)}`] }), PolicyValidationError);
  assert.throws(() => validatePolicyInput({ denyReads: ["~/.ssh/../id"] }), PolicyValidationError);
  assert.throws(() => validatePolicyInput({ denyReads: ["~alice/.ssh"] }), PolicyValidationError);

  assert.throws(() => validatePolicyInput({ distro: "Ubuntu/bad" }), PolicyValidationError);
  assert.throws(() => validatePolicyInput({ distro: 42 }), PolicyValidationError);
  assert.throws(() => validatePolicyInput({ sessionSandbox: "bogus" }), PolicyValidationError);
  assert.throws(() => validatePolicyInput({ agentBackend: "bogus" }), PolicyValidationError);
  assert.throws(() => validatePolicyInput({ socketIsolation: "bogus" }), PolicyValidationError);
  assert.throws(() => validatePolicyInput({ interopVisibility: "bogus" }), PolicyValidationError);
  assert.throws(() => validatePolicyInput({ networkIsolation: "bogus" }), PolicyValidationError);

  assert.throws(() => validatePolicyInput({ writableRoots: ["~/.ssh"], denyReads: ["~/.ssh"] }), PolicyValidationError);
  assert.throws(() => validatePolicyInput({ writableRoots: ["~/.cache"], denyReads: ["~/.cache/tokens"] }), PolicyValidationError);
  assert.throws(() => validatePolicyInput({ writableRoots: ["~"], denyReads: ["~/.ssh"] }), PolicyValidationError);
});

test("validatePolicyInput refuses the distro root as a writable root in every spelling", () => {
  // `--bind / /` after `--ro-bind / /` makes the whole distro writable.
  // (`..` spellings such as "/home/.." are already refused by the segment rule.)
  for (const spelling of ["/", "/.", "/./", "//"]) {
    assert.throws(() => validatePolicyInput({ writableRoots: [spelling] }), /root/u);
    assert.throws(() => validatePolicyInput({ writableRootsByDistro: { ubuntu: [spelling] } }), /root/u);
  }
  assert.throws(() => validatePolicyInput({ writableRoots: ["/home/andy/.npm", "/./"] }), /root/u);
  assert.throws(() => validatePolicyInput({ denyReads: ["/./"] }), /root/u);
  // `~` is the distro home, a directory — not the root.
  assert.deepEqual(validatePolicyInput({ writableRoots: ["~"] }).writableRoots, ["~"]);
});

test("writable/deny conflicts are judged on the normalized path, so /./ and stray slashes cannot slip a conflict through", () => {
  assert.throws(
    () => validatePolicyInput({ writableRoots: ["/home/./andy/.npm/"], denyReads: ["/home/andy/.npm/tokens"] }),
    /Conflict between writableRoots/,
  );
  assert.throws(
    () => validatePolicyInput({ writableRoots: ["/home//andy/.npm"], denyReads: ["/home/andy/.npm"] }),
    /Conflict between writableRoots/,
  );
  assert.throws(
    () => validatePolicyInput({ writableRoots: ["/home/andy/.cache"], denyReads: ["/./home/andy/.cache/yarn/"] }),
    /Conflict between writableRoots/,
  );
  assert.throws(
    () => validatePolicyInput({ writableRootsByDistro: { ubuntu: ["~/.npm/./"] }, denyReads: ["~/.npm/_logs"] }),
    /Conflict between writableRoots/,
  );
  // Sibling directories that merely share a prefix stay independent.
  assert.deepEqual(validatePolicyInput({ writableRoots: ["/home/andy/.cache"], denyReads: ["/home/andy/.cache2"] }).writableRoots, ["/home/andy/.cache"]);
});

test("mergePolicyIntoPatch preserves non-WSL rows and non-policy keys across all 4 synchronized rows", () => {
  const existing = [
    "# user profile",
    "- id: ui-theme",
    "  config:",
    "    terminalFontFamily: JetBrains Mono",
    "",
    extractShippedPresetBlock(SHIPPED).replace("loginShell: true", "loginShell: false"),
    "",
    "- id: subprocess-wsl",
    "  config:",
    "    distro: Ubuntu",
    "",
    "- id: fs-routing",
    "  config:",
    "    distro: Ubuntu",
    "",
    "- id: sandbox-wsl",
    "  config:",
    "    wslPath: wsl.exe",
    "",
  ].join("\n");

  const merged = mergePolicyIntoPatch(SHIPPED, existing, {
    distro: "Debian",
    sessionSandbox: "true",
    agentBackend: "native",
    writableRoots: ["~/.npm", "~/.cache"],
    writableRootsByDistro: {},
    denyReads: ["~/.ssh"],
    socketIsolation: "strict",
    interopVisibility: "masked",
    networkIsolation: "none",
  });

  assert.match(merged, /# user profile/);
  assert.match(merged, /terminalFontFamily: JetBrains Mono/);
  assert.match(merged, /loginShell: false/);
  assert.match(merged, /distro: Debian/);
  assert.match(merged, /sessionSandbox: true/);
  assert.match(merged, /agentBackend: native/);
  assert.match(merged, /wslPath: wsl\.exe/);
  // sandbox-wsl receives all synchronized posture & denyReads keys.
  assert.ok(merged.includes("- id: sandbox-wsl"));
  assert.match(merged, /sandbox-wsl[\s\S]*denyReads: \[~\/\.ssh\]/);
  assert.match(merged, /sandbox-wsl[\s\S]*socketIsolation: strict/);
  assert.match(merged, /sandbox-wsl[\s\S]*interopVisibility: masked/);
  assert.doesNotMatch(merged, /maskWindowsDrive/);

  const inspected = inspectPolicyFromPatch(SHIPPED, merged);
  assert.equal(inspected.editable, true);
  assert.equal(inspected.hasOverrides, true);
  assert.deepEqual(inspected.drifts, []);
  assert.deepEqual(inspected.nestedRowIds, []);
  assert.equal(inspected.posture, "custom");
  assert.deepEqual(inspected.policy, {
    distro: "Debian",
    sessionSandbox: "true",
    agentBackend: "native",
    execHostSandboxMode: "workspace-write",
    writableRoots: ["~/.npm", "~/.cache"],
    writableRootsByDistro: {},
    denyReads: ["~/.ssh"],
    allowDevices: [],
    socketIsolation: "strict",
    interopVisibility: "masked",
    networkIsolation: "none",
  });

  // Resetting removes policy keys while preserving user's non-WSL row & non-policy WSL settings.
  const reset = removePolicyFromPatch(SHIPPED, merged);
  assert.match(reset, /terminalFontFamily: JetBrains Mono/);
  assert.match(reset, /loginShell: false/);
  assert.match(reset, /wslPath: wsl\.exe/);
  const afterReset = inspectPolicyFromPatch(SHIPPED, reset);
  assert.deepEqual(afterReset.policy, DEFAULT_POLICY);
  assert.deepEqual(afterReset.drifts, []);
});

test("writableRootsByDistro round-trips as a compact flow mapping and drifts like a list", () => {
  const merged = mergePolicyIntoPatch(SHIPPED, "", {
    writableRootsByDistro: { ubuntu: ["~/.npm", "~/.cache"], Debian: [] },
  });
  const mapping = "{Debian: [], ubuntu: [~/.npm, ~/.cache]}";
  // One flow collection per row keeps the panel-written layer compact while
  // the YAML library owns quoting and nesting.
  assert.equal(merged.split(`writableRootsByDistro: ${mapping}`).length - 1, 4, "wsl-shell, wsl-fs, sandbox-wsl and environment-wsl-config carry it");

  const inspected = inspectPolicyFromPatch(SHIPPED, merged);
  assert.deepEqual(inspected.policy.writableRootsByDistro, { Debian: [], ubuntu: ["~/.npm", "~/.cache"] });
  assert.deepEqual(inspected.drifts, []);

  // The two synced rows disagreeing is a drift, exactly like the shared list.
  const drifted = merged.replace(`writableRootsByDistro: ${mapping}`, "writableRootsByDistro: {Debian: []}");
  const driftReport = inspectPolicyFromPatch(SHIPPED, drifted);
  assert.ok(driftReport.drifts.includes("writableRootsByDistro: wsl-shell vs wsl-fs"));

  const reset = removePolicyFromPatch(SHIPPED, merged);
  assert.doesNotMatch(reset, /writableRootsByDistro/u);
});

test("inspectPolicyFromPatch flags sandbox-wsl missing writableRootsByDistro when the preset has one", () => {
  const merged = mergePolicyIntoPatch(SHIPPED, "", {
    writableRootsByDistro: { ubuntu: ["~/.npm"] },
  });
  const sandboxAt = merged.indexOf("- id: sandbox-wsl");
  assert.ok(sandboxAt > 0);
  const withoutSandboxMap = `${merged.slice(0, sandboxAt)}${merged.slice(sandboxAt).replace(/^\s*writableRootsByDistro:.*\n/mu, "")}`;
  const drifted = inspectPolicyFromPatch(SHIPPED, withoutSandboxMap);
  assert.ok(drifted.drifts.includes("writableRootsByDistro: preset-wsl vs sandbox-wsl"));

  const healed = mergePolicyIntoPatch(SHIPPED, withoutSandboxMap, drifted.policy);
  assert.equal(inspectPolicyFromPatch(SHIPPED, healed).drifts.includes("writableRootsByDistro: preset-wsl vs sandbox-wsl"), false);
});

test("mergePolicyIntoPatch syncs distro and sessionSandbox into wsl-preflight and distro into wsl-shell-env", async () => {
  const { parseDocument, isMap, isSeq } = await import("yaml");
  const existing = [
    "- id: wsl-preflight",
    "  config:",
    "    sandbox: true",
    "    startup: false",
    "    wslPath: custom-wsl.exe",
    "",
    "- id: wsl-shell-env",
    "  config:",
    "    portsRefreshMs: 2500",
    "    remoteWorkspaceStore: /tmp/remote-store",
    "",
  ].join("\n");
  const merged = mergePolicyIntoPatch(SHIPPED, existing, {
    distro: "Debian",
    sessionSandbox: "true",
  });
  const doc = parseDocument(merged);
  /** @type {Map<string, import("yaml").YAMLMap>} */
  const rows = new Map();
  const items = isSeq(doc.contents) ? doc.contents.items : [];
  for (const item of items) {
    if (!isMap(item)) continue;
    const id = item.get("id");
    const config = item.get("config", true);
    if (typeof id === "string" && isMap(config)) rows.set(id, config);
  }
  const preflight = rows.get("wsl-preflight");
  const shellEnv = rows.get("wsl-shell-env");
  assert.ok(preflight !== undefined);
  assert.ok(shellEnv !== undefined);
  assert.equal(preflight.get("distro"), "Debian");
  assert.equal(preflight.get("sessionSandbox"), true);
  assert.equal(preflight.get("sandbox"), true);
  assert.equal(preflight.get("startup"), false);
  assert.equal(preflight.get("wslPath"), "custom-wsl.exe");
  assert.equal(shellEnv.get("distro"), "Debian");
  assert.equal(shellEnv.get("portsRefreshMs"), 2500);
  assert.equal(shellEnv.get("remoteWorkspaceStore"), "/tmp/remote-store");
  assert.equal(shellEnv.has("sessionSandbox"), false, "wsl-shell-env declares no sessionSandbox key");

  const reset = removePolicyFromPatch(SHIPPED, merged);
  const resetDoc = parseDocument(reset);
  const resetItems = isSeq(resetDoc.contents) ? resetDoc.contents.items : [];
  const resetPreflight = resetItems.find((item) => isMap(item) && String(item.get("id")) === "wsl-preflight");
  const resetShellEnv = resetItems.find((item) => isMap(item) && String(item.get("id")) === "wsl-shell-env");
  assert.ok(isMap(resetPreflight));
  assert.ok(isMap(resetShellEnv));
  const resetPreflightConfig = resetPreflight.get("config", true);
  const resetShellEnvConfig = resetShellEnv.get("config", true);
  assert.ok(isMap(resetPreflightConfig));
  assert.ok(isMap(resetShellEnvConfig));
  assert.equal(resetPreflightConfig.has("distro"), false);
  assert.equal(resetPreflightConfig.has("sessionSandbox"), false);
  assert.equal(resetPreflightConfig.get("sandbox"), true, "unrelated preflight settings survive reset");
  assert.equal(resetShellEnvConfig.has("distro"), false);
  assert.equal(resetShellEnvConfig.get("portsRefreshMs"), 2500);
});

test("mergePolicyIntoPatch refuses to overwrite or remove !!js tagged managed keys while preserving unrelated !!js rows", () => {
  const taggedManaged = [
    "- id: preset-wsl",
    "  config:",
    "    - id: wsl-shell",
    "      config:",
    "        distro: !!js process.env.DSH_DISTRO",
    "        writableRoots: [~/.npm]",
    "    - id: wsl-fs",
    "      config:",
    "        distro: !!js process.env.DSH_DISTRO",
    "        writableRoots: [~/.npm]",
    "",
  ].join("\n");
  assert.throws(
    () => mergePolicyIntoPatch(SHIPPED, taggedManaged, { distro: "Debian", writableRoots: ["~/.npm"] }),
    (error) => error instanceof PolicyTaggedKeyError && /preset-wsl\.wsl-shell\.distro.*!!js/u.test(error.message),
  );
  assert.throws(
    () => removePolicyFromPatch(SHIPPED, taggedManaged),
    (error) => error instanceof PolicyTaggedKeyError && /!!js/u.test(error.message),
  );

  const taggedTopLevel = [
    "- id: sandbox-wsl",
    "  config:",
    "    writableRoots: !!js process.env.DSH_ROOTS",
    "    wslPath: wsl.exe",
    "",
  ].join("\n");
  assert.throws(
    () => mergePolicyIntoPatch(SHIPPED, taggedTopLevel, { writableRoots: ["~/.npm"] }),
    (error) => error instanceof PolicyTaggedKeyError && /sandbox-wsl\.writableRoots.*!!js/u.test(error.message),
  );

  const unrelatedTagged = [
    "- id: ui-theme",
    "  config:",
    "    accent: !!js process.env.DSH_ACCENT",
    "",
  ].join("\n");
  const merged = mergePolicyIntoPatch(SHIPPED, unrelatedTagged, { distro: "Debian" });
  assert.match(merged, /accent: !!js process\.env\.DSH_ACCENT/u, "an unrelated !!js row keeps its tag and text");
});

test("valid YAML comments, apostrophes, and same-indent block sequences round-trip through the editor", async () => {
  const yaml = await import("yaml");
  const existing = [
    "- id: preset-wsl",
    "  config:",
    "    - id: wsl-shell",
    "      config:",
    "        writableRootsByDistro:",
    "          Ubuntu:",
    "          - ~/.npm",
    "        denyReads: [/home/o'neil/.ssh, # ] comment bracket",
    "          '~/.aws']",
    "        socketIsolation: strict",
    "    - id: wsl-fs",
    "      config:",
    "        writableRootsByDistro:",
    "          Ubuntu:",
    "          - ~/.npm",
    "        denyReads: [/home/o'neil/.ssh, '~/.aws']",
    "        socketIsolation: strict",
  ].join("\n");
  assert.doesNotThrow(() => yaml.parse(existing), "the fixture itself is valid YAML");
  const before = inspectPolicyFromPatch(SHIPPED, existing);
  assert.equal(before.editable, true);
  assert.deepEqual(before.policy.writableRootsByDistro, { Ubuntu: ["~/.npm"] });
  assert.deepEqual(before.policy.denyReads, ["/home/o'neil/.ssh", "~/.aws"]);
  assert.equal(before.policy.socketIsolation, "strict");

  const merged = mergePolicyIntoPatch(SHIPPED, existing, {
    ...before.policy,
    denyReads: ["~/.aws"],
  });
  assert.doesNotThrow(() => yaml.parse(merged), "the edited profile must stay valid YAML");
  const after = inspectPolicyFromPatch(SHIPPED, merged);
  assert.deepEqual(after.policy.writableRootsByDistro, { Ubuntu: ["~/.npm"] });
  assert.deepEqual(after.policy.denyReads, ["~/.aws"]);
  assert.equal(after.policy.socketIsolation, "strict");
});

test("block-style writableRootsByDistro and multiline flow lists parse and save without corrupting YAML", async () => {
  const yaml = await import("yaml");
  const existing = [
    "- id: preset-wsl",
    "  config:",
    "    - id: wsl-shell",
    "      config:",
    "        writableRootsByDistro:",
    "          Ubuntu:",
    "            - ~/.npm",
    "            - ~/.cache",
    "        denyReads: [",
    "          '~/.ssh',",
    "          '~/.aws'",
    "        ]",
    "    - id: wsl-fs",
    "      config:",
    "        writableRootsByDistro:",
    "          Ubuntu:",
    "            - ~/.npm",
    "            - ~/.cache",
    "        denyReads:",
    "          - ~/.ssh",
    "          - ~/.aws",
  ].join("\n");
  const before = inspectPolicyFromPatch(SHIPPED, existing);
  assert.equal(before.editable, true);
  assert.deepEqual(before.policy.writableRootsByDistro, { Ubuntu: ["~/.npm", "~/.cache"] });
  assert.deepEqual(before.policy.denyReads, ["~/.ssh", "~/.aws"]);
  assert.ok(!before.drifts.includes("writableRootsByDistro: wsl-shell vs wsl-fs"));
  assert.ok(before.drifts.includes("writableRootsByDistro: preset-wsl vs environment-wsl-config"));

  const merged = mergePolicyIntoPatch(SHIPPED, existing, {
    ...before.policy,
    writableRootsByDistro: { Ubuntu: ["~/.npm"] },
    denyReads: ["~/.aws"],
  });
  assert.doesNotThrow(() => yaml.parse(merged), "the edited patch must stay valid YAML");
  assert.ok(!/^\s+Ubuntu:\s*$/mu.test(merged), "no orphaned block-mapping line may survive the replacement");
  const after = inspectPolicyFromPatch(SHIPPED, merged);
  assert.equal(after.editable, true);
  assert.deepEqual(after.policy.writableRootsByDistro, { Ubuntu: ["~/.npm"] });
  assert.deepEqual(after.policy.denyReads, ["~/.aws"]);
  assert.ok(!after.drifts.some((drift) => drift.startsWith("writableRootsByDistro")));

  const reset = removePolicyFromPatch(SHIPPED, existing);
  assert.doesNotThrow(() => yaml.parse(reset), "resetting the policy must not orphan nested value lines either");
  assert.deepEqual(inspectPolicyFromPatch(SHIPPED, reset).policy, DEFAULT_POLICY);
});

test("invalid YAML stays readonly, comment-only patches survive, and duplicate managed rows collapse", () => {
  const broken = "- id: [broken\n";
  const readonly = inspectPolicyFromPatch(SHIPPED, broken);
  assert.equal(readonly.editable, false);
  assert.match(readonly.readonlyReason ?? "", /not valid YAML/);
  assert.deepEqual(readonly.policy, DEFAULT_POLICY);
  assert.throws(() => mergePolicyIntoPatch(SHIPPED, broken, DEFAULT_POLICY), PolicyPatchFormatError);
  assert.throws(() => removePolicyFromPatch(SHIPPED, broken), PolicyPatchFormatError);

  const commentOnly = mergePolicyIntoPatch(SHIPPED, "# profile header\n", DEFAULT_POLICY);
  assert.match(commentOnly, /^# profile header/u);
  assert.deepEqual(inspectPolicyFromPatch(SHIPPED, commentOnly).policy, DEFAULT_POLICY);

  const duplicated = [
    "- id: fs-routing",
    "  config:",
    "    socketIsolation: strict",
    "- id: auto-preset",
    "  config: {}",
    "- id: fs-routing",
    "  config:",
    "    socketIsolation: off",
    "",
  ].join("\n");
  const merged = mergePolicyIntoPatch(SHIPPED, duplicated, { ...DEFAULT_POLICY, socketIsolation: "strict" });
  assert.equal(merged.split("- id: fs-routing").length - 1, 1, "the earlier duplicate managed row is dropped");
  assert.match(merged, /- id: auto-preset/u, "unrelated rows stay in place");
  assert.equal(inspectPolicyFromPatch(SHIPPED, merged).policy.socketIsolation, "strict");
});

test("mergePolicyIntoPatch preserves intentional top-level wsl-shell and wsl-fs rows", () => {
  const existing = [
    "- id: wsl-shell",
    "  config:",
    "    distro: Debian",
    "- id: wsl-fs",
    "  config:",
    "    writableRoots: [/srv/custom]",
    "",
  ].join("\n");
  const merged = mergePolicyIntoPatch(SHIPPED, existing, { distro: "Ubuntu", writableRoots: ["~/.npm"] });
  assert.match(merged, /- id: wsl-shell/u);
  assert.match(merged, /- id: wsl-fs/u);
  assert.match(merged, /distro: Debian/u);
  assert.match(merged, /writableRoots: \[\/srv\/custom\]/u);
});

test("mergePolicyIntoPatch from empty patch creates only needed rows and clean-resets to empty", () => {
  const merged = mergePolicyIntoPatch(SHIPPED, "", {
    writableRoots: ["~/.npm"],
    denyReads: ["~/.ssh"],
    socketIsolation: "strict",
    interopVisibility: "masked",
    networkIsolation: "inherit",
  });
  const inspected = inspectPolicyFromPatch(SHIPPED, merged);
  assert.equal(inspected.posture, "strict");
  assert.deepEqual(inspected.drifts, []);

  const reset = removePolicyFromPatch(SHIPPED, merged);
  assert.equal(reset, "");
  assert.equal(inspectPolicyFromPatch(SHIPPED, reset).hasOverrides, false);
});

test("inspectPolicyFromPatch detects cross-row drifts, block YAML lists, broken nested rows, and readonly JSON", () => {
  const drifted = [
    "- id: wsl-shell",
    "  config:",
    "    distro: Debian",
    "",
    "- id: preset-wsl",
    "  config:",
    "      - id: wsl-shell",
    "        config:",
    "          writableRoots:",
    "            - ~/.npm",
    "          denyReads:",
    "            - ~/.ssh",
    "          socketIsolation: strict",
    "          interopVisibility: masked",
    "      - id: wsl-fs",
    "        config: {}",
  ].join("\n");

  const inspected = inspectPolicyFromPatch(SHIPPED, drifted);
  assert.equal(inspected.editable, true);
  assert.deepEqual(inspected.nestedRowIds, ["wsl-shell"]);
  assert.ok(inspected.drifts.includes("writableRoots: wsl-shell vs wsl-fs"));
  assert.ok(inspected.drifts.includes("writableRoots: preset-wsl vs sandbox-wsl"));
  assert.ok(inspected.drifts.includes("denyReads: wsl-shell vs wsl-fs"));
  assert.ok(inspected.drifts.includes("denyReads: preset-wsl vs subprocess-wsl"));
  assert.ok(inspected.drifts.includes("denyReads: preset-wsl vs sandbox-wsl"));
  assert.ok(inspected.drifts.includes("socketIsolation: preset-wsl vs fs-routing"));
  assert.ok(inspected.drifts.includes("socketIsolation: preset-wsl vs sandbox-wsl"));
  assert.ok(inspected.drifts.includes("interopVisibility: preset-wsl vs fs-routing"));
  assert.ok(inspected.drifts.includes("interopVisibility: preset-wsl vs sandbox-wsl"));
  assert.deepEqual(findNestedRowIds("- id: wsl-shell\n- id: wsl-fs\n"), ["wsl-shell", "wsl-fs"]);

  // Saving over drifted rows heals policy drift while intentionally preserving top-level shell rows.
  const healed = mergePolicyIntoPatch(SHIPPED, drifted, inspected.policy);
  const rechecked = inspectPolicyFromPatch(SHIPPED, healed);
  assert.deepEqual(rechecked.drifts, []);
  assert.deepEqual(rechecked.nestedRowIds, ["wsl-shell"]);

  const readonly = inspectPolicyFromPatch(SHIPPED, '[{"id":"ui-theme"}]');
  assert.equal(readonly.editable, false);
  assert.ok(typeof readonly.readonlyReason === "string" && readonly.readonlyReason.length > 0);
});

test("writePatchFileAtomicAsync writes atomically and cleans its temp file on failure", async () => {
  const dir = mkdtempSync(join(tmpdir(), "dsh-policy-write-async-"));
  try {
    const file = join(dir, "nested", "cordis.patch.yml");
    assert.equal(await readPatchFileSafeAsync(file), "");
    await writePatchFileAtomicAsync(file, "# ok\n[]\n");
    assert.equal(await readPatchFileSafeAsync(file), "# ok\n[]\n");
    assert.equal(readFileSync(file, "utf8"), "# ok\n[]\n");
    assert.deepEqual(readdirSync(dirname(file)), ["cordis.patch.yml"], "no temp file survives a successful write");

    await assert.rejects(() => writePatchFileAtomicAsync(join(dir, "nested"), "bad", { attempts: 2, retryBaseMs: 1 }));
    assert.deepEqual(readdirSync(dirname(file)), ["cordis.patch.yml"], "no temp file survives a failed write");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("detectDistroToolchainCaches runs a static probe script and maps returned preset ids", async () => {
  /** @type {string[][]} */
  const calls = [];
  const res = await detectDistroToolchainCaches("Ubuntu", {
    wslPath: "wsl.exe",
    run: async (argv) => {
      calls.push(argv);
      return "npm|.npm\ncargo|.cargo/registry\ncargo|.cargo/git\ngo|go/pkg/mod\n";
    },
  });
  assert.equal(calls.length, 1);
  assert.deepEqual(calls[0]?.slice(0, 5), ["wsl.exe", "-d", "Ubuntu", "--exec", "sh"]);
  assert.deepEqual(res.detectedPresets, ["npm", "cargo", "go"]);
  assert.deepEqual(res.detectedPaths, ["~/.npm", "~/.cargo/registry", "~/.cargo/git", "~/go/pkg/mod"]);

  // One sibling missing: the preset is not detected, and the absent path is
  // never listed as a grant candidate.
  const partial = await detectDistroToolchainCaches("Ubuntu", {
    wslPath: "wsl.exe",
    run: async () => "cargo|.cargo/registry\n",
  });
  assert.deepEqual(partial.detectedPresets, []);
  assert.deepEqual(partial.detectedPaths, ["~/.cargo/registry"]);

  // Only per-path `id|rel` lines are accepted; a bare preset id is ignored.
  const bare = await detectDistroToolchainCaches("Ubuntu", {
    wslPath: "wsl.exe",
    run: async () => "pnpm\n",
  });
  assert.deepEqual(bare.detectedPresets, []);
  assert.deepEqual(bare.detectedPaths, []);

  const dir = mkdtempSync(join(tmpdir(), "dsh-policy-detect-"));
  try {
    const fakeWsl = join(dir, "fake-wsl.mjs");
    writeFileSync(fakeWsl, 'console.log("pnpm|.local/share/pnpm");\n');
    const viaFake = await detectDistroToolchainCaches("", { wslPath: fakeWsl });
    assert.deepEqual(viaFake.detectedPresets, ["pnpm"]);
    assert.deepEqual(viaFake.detectedPaths, ["~/.local/share/pnpm"]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("ensureDistroWritableRoots passes validated paths as positional args and parses results", async () => {
  /** @type {string[][]} */
  const calls = [];
  const result = await ensureDistroWritableRoots("Ubuntu", ["~/.npm", "~/.cargo/registry", "/tmp/symlink"], {
    wslPath: "wsl.exe",
    run: async (argv) => {
      calls.push(argv);
      return [
        "CREATED|~/.npm",
        "EXIST|~/.cargo/registry",
        "REJECT|symlink|/tmp/symlink",
      ].join("\n");
    },
  });
  assert.equal(calls.length, 1);
  assert.deepEqual(calls[0]?.slice(0, 5), ["wsl.exe", "-d", "Ubuntu", "--exec", "sh"]);
  assert.equal(calls[0]?.[5], "-c");
  assert.equal(calls[0]?.[7], "dsh-mkdir");
  assert.deepEqual(calls[0]?.slice(8), ["~/.npm", "~/.cargo/registry", "/tmp/symlink"]);
  assert.deepEqual(result, {
    created: ["~/.npm"],
    existing: ["~/.cargo/registry"],
    rejected: [{ path: "/tmp/symlink", reason: "symlink" }],
  });

  await assert.rejects(() => ensureDistroWritableRoots("Ubuntu", []), PolicyValidationError);
  await assert.rejects(() => ensureDistroWritableRoots("Ubuntu/bad", ["~/.npm"]), PolicyValidationError);
});

/**
 * Build a realistic 0.3.0-rc.4-style `preset-wsl` block from the shipped one:
 * removes `progress-updates`, restores the old `delegation` group with
 * `workflow-ptc` / `tool-workflow`, and optionally rewrites metadata or adds
 * customizations.
 *
 * @param {{ name?: string, description?: string, shellExtra?: string, fsExtra?: string, customRow?: string, includeSandboxRow?: boolean }} [options]
 */
const buildOutdatedPresetPatch = ({
  name = "标准模式（WSL）",
  description = "在 WSL 的 Linux 实例中打开项目工作区：旧说明。",
  shellExtra = "",
  fsExtra = "",
  customRow = "",
  includeSandboxRow = false,
} = {}) => {
  let block = extractShippedPresetBlock(SHIPPED);
  block = block.replace("name: WSL 环境（旧版）", `name: ${name}`);
  block = block.replace(/^    description: .*$/mu, `    description: ${description}`);
  block = block.replace(
    /          - id: progress-updates\n            name: '@deepseek-ai\/dsh-progress-updates'\n/u,
    "",
  );
  block = block.replace(
    /          - id: tool-subagent-control[\s\S]*?              toolName: subagent_fork/u,
    [
      "          - id: delegation",
      "            name: cordis:group",
      "            group: true",
      "            isolate:",
      "              workflowEngine: true",
      "            config:",
      "              - id: tool-subagent-control",
      "                name: '@deepseek-ai/dsh-tool-subagent-control'",
      "                config:",
      "                  interrupt: false",
      "              - id: tool-subagent",
      "                name: '@deepseek-ai/dsh-tool-subagent'",
      "                config:",
      "                  provider: spawn",
      "                  toolName: subagent",
      "                  modelSelection: true",
      "                  modelDiscovery: true",
      "              - id: tool-subagent-fork",
      "                name: '@deepseek-ai/dsh-tool-subagent'",
      "                config:",
      "                  provider: fork",
      "                  toolName: subagent_fork",
      "              - id: workflow-ptc",
      "                name: '@deepseek-ai/dsh-workflow-ptc'",
      "                config:",
      "                  provider: spawn",
      "              - id: tool-workflow",
      "                name: '@deepseek-ai/dsh-tool-workflow'",
    ].join("\n"),
  );
  if (shellExtra.length > 0) {
    block = block.replace("              loginShell: true\n", `              loginShell: true\n${shellExtra}`);
  }
  if (fsExtra.length > 0) {
    block = block.replace("              restrictToDistro: true\n", `              restrictToDistro: true\n${fsExtra}`);
  }
  if (customRow.length > 0) {
    block = `${block}\n${customRow}`;
  }
  if (includeSandboxRow) {
    block = `${block}\n\n- id: sandbox-wsl\n  config:\n    writableRootsByDistro: {ubuntu: [~/.npm]}\n`;
  }
  return block;
};

test("outdated preset-wsl is flagged in drifts and rebased on save while preserving customizations", () => {
  const outdated = buildOutdatedPresetPatch({
    shellExtra: "              writableRootsByDistro: {ubuntu: [~/.npm]}\n",
    fsExtra: "              writableRootsByDistro: {ubuntu: [~/.npm]}\n",
    customRow: "          - id: custom-helper\n            name: 'my-custom-plugin/helper'",
    includeSandboxRow: true,
  }).replace("loginShell: true", "loginShell: false");

  const inspected = inspectPolicyFromPatch(SHIPPED, outdated);
  assert.equal(inspected.editable, true);
  assert.ok(inspected.drifts.includes("preset-wsl: outdated built-in rows"));
  assert.deepEqual(inspected.policy.writableRootsByDistro, { ubuntu: ["~/.npm"] });

  const merged = mergePolicyIntoPatch(SHIPPED, outdated, inspected.policy);
  assert.doesNotMatch(merged, /workflow-ptc|tool-workflow|- id: delegation/u);
  assert.match(merged, /- id: progress-updates/u);
  assert.match(merged, /- id: tool-subagent-control/u);
  assert.match(merged, /- id: tool-subagent-fork/u);
  assert.match(merged, /name: WSL 环境（旧版）/u, "old shipped name refreshes to current shipped copy");
  assert.match(merged, /availability: hidden/u, "missing availability refreshes to shipped hidden");
  assert.match(merged, /loginShell: false/u, "non-policy wsl-shell override survives rebase");
  assert.match(merged, /writableRootsByDistro: \{ubuntu: \[~\/\.npm\]\}/u);
  assert.match(merged, /- id: custom-helper[\s\S]*my-custom-plugin\/helper/u, "custom third-party row inside wsl-env survives rebase");

  const after = inspectPolicyFromPatch(SHIPPED, merged);
  assert.deepEqual(after.drifts, []);
  assert.deepEqual(after.policy.writableRootsByDistro, { ubuntu: ["~/.npm"] });
});

test("outdated preset-wsl preserves custom metadata and still guards !!js managed keys", () => {
  const customMeta = buildOutdatedPresetPatch({
    name: "我的 WSL 预设",
    description: "自定义说明",
    shellExtra: "              writableRootsByDistro: {ubuntu: [~/.npm]}\n",
    fsExtra: "              writableRootsByDistro: {ubuntu: [~/.npm]}\n",
    includeSandboxRow: true,
  });
  const merged = mergePolicyIntoPatch(SHIPPED, customMeta, { writableRootsByDistro: { ubuntu: ["~/.npm"] } });
  assert.match(merged, /name: 我的 WSL 预设/u);
  assert.match(merged, /description: 自定义说明/u);
  assert.deepEqual(inspectPolicyFromPatch(SHIPPED, merged).drifts, []);

  const taggedOutdated = buildOutdatedPresetPatch().replace(
    "              distro: ''",
    "              distro: !!js process.env.DSH_DISTRO",
  );
  assert.throws(
    () => mergePolicyIntoPatch(SHIPPED, taggedOutdated, { distro: "Debian" }),
    (error) => error instanceof PolicyTaggedKeyError && /preset-wsl\.wsl-shell\.distro.*!!js/u.test(error.message),
  );
});

test("removePolicyFromPatch drops an outdated preset-wsl with no non-policy customizations", () => {
  const outdated = buildOutdatedPresetPatch({
    shellExtra: "              writableRootsByDistro: {ubuntu: [~/.npm]}\n",
    fsExtra: "              writableRootsByDistro: {ubuntu: [~/.npm]}\n",
    includeSandboxRow: true,
  });
  assert.ok(inspectPolicyFromPatch(SHIPPED, outdated).drifts.includes("preset-wsl: outdated built-in rows"));
  const reset = removePolicyFromPatch(SHIPPED, outdated);
  assert.equal(reset, "");
  assert.equal(inspectPolicyFromPatch(SHIPPED, reset).hasOverrides, false);
});

test("mergePolicyIntoPatch syncs all 8 shared keys to environment-wsl-config and preserves non-policy keys", async () => {
  const { parseDocument, isMap, isSeq } = await import("yaml");
  const existing = [
    "- id: environment-wsl-config",
    "  config:",
    "    daemonRuntime: electron",
    "    sandbox: true",
    "    pollIntervalMs: 5000",
    "",
  ].join("\n");
  const merged = mergePolicyIntoPatch(SHIPPED, existing, {
    sessionSandbox: "true",
    writableRoots: ["~/.npm"],
    writableRootsByDistro: { ubuntu: ["~/.cache"] },
    denyReads: ["~/.ssh"],
    socketIsolation: "strict",
    interopVisibility: "masked",
    networkIsolation: "none",
  });
  const inspected = inspectPolicyFromPatch(SHIPPED, merged);
  assert.deepEqual(inspected.drifts, []);
  const doc = parseDocument(merged);
  const items = isSeq(doc.contents) ? doc.contents.items : [];
  const envRow = items.find((item) => isMap(item) && String(item.get("id")) === "environment-wsl-config");
  assert.ok(isMap(envRow));
  const cfg = envRow.get("config", true);
  assert.ok(isMap(cfg));
  assert.equal(cfg.get("daemonRuntime"), "electron");
  assert.equal(cfg.get("sandbox"), true);
  assert.equal(cfg.get("pollIntervalMs"), 5000);
  assert.equal(cfg.get("sessionSandbox"), true);
  assert.equal(cfg.get("socketIsolation"), "strict");
  assert.equal(cfg.get("interopVisibility"), "masked");
  assert.equal(cfg.get("networkIsolation"), "none");
  assert.deepEqual(cfg.get("writableRoots", true)?.toJSON(), ["~/.npm"]);
  assert.deepEqual(cfg.get("writableRootsByDistro", true)?.toJSON(), { ubuntu: ["~/.cache"] });
  assert.deepEqual(cfg.get("denyReads", true)?.toJSON(), ["~/.ssh"]);

  const drifted = mergePolicyIntoPatch(SHIPPED, "", {
    sessionSandbox: "true",
    writableRoots: ["~/.npm"],
    writableRootsByDistro: { ubuntu: ["~/.cache"] },
    denyReads: ["~/.ssh"],
    socketIsolation: "strict",
    interopVisibility: "masked",
    networkIsolation: "none",
  }).replace(/- id: environment-wsl-config[\s\S]*?(?=\n- id:|\s*$)/u, "");
  const driftReport = inspectPolicyFromPatch(SHIPPED, drifted);
  for (const key of ["sessionSandbox", "writableRoots", "writableRootsByDistro", "denyReads", "socketIsolation", "interopVisibility", "networkIsolation"]) {
    assert.ok(driftReport.drifts.includes(`${key}: preset-wsl vs environment-wsl-config`), `missing drift for ${key}`);
  }

  const taggedEnv = [
    "- id: environment-wsl-config",
    "  config:",
    "    writableRoots: !!js process.env.DSH_ENV_ROOTS",
    "",
  ].join("\n");
  assert.throws(
    () => mergePolicyIntoPatch(SHIPPED, taggedEnv, { writableRoots: ["~/.npm"] }),
    (error) => error instanceof PolicyTaggedKeyError && /environment-wsl-config\.writableRoots.*!!js/u.test(error.message),
  );

  const reset = removePolicyFromPatch(SHIPPED, merged);
  const resetDoc = parseDocument(reset);
  const resetItems = isSeq(resetDoc.contents) ? resetDoc.contents.items : [];
  const resetEnv = resetItems.find((item) => isMap(item) && String(item.get("id")) === "environment-wsl-config");
  assert.ok(isMap(resetEnv));
  const resetCfg = resetEnv.get("config", true);
  assert.ok(isMap(resetCfg));
  assert.equal(resetCfg.get("daemonRuntime"), "electron");
  assert.equal(resetCfg.get("sandbox"), true);
  assert.equal(resetCfg.get("pollIntervalMs"), 5000);
  for (const key of ["sessionSandbox", "writableRoots", "writableRootsByDistro", "denyReads", "socketIsolation", "interopVisibility", "networkIsolation"]) {
    assert.equal(resetCfg.has(key), false, `${key} should be cleared on reset`);
  }
});

test("mergePolicyIntoPatch preserves shipped daemonRuntime on environment-wsl-config and heals partial overrides", async () => {
  const { parseDocument, isMap, isSeq } = await import("yaml");

  // 1. Writing from empty patch seeds daemonRuntime: electron alongside writableRoots, and reset returns "".
  const created = mergePolicyIntoPatch(SHIPPED, "", { writableRoots: ["~/.npm"] });
  assert.deepEqual(inspectPolicyFromPatch(SHIPPED, created).drifts, []);
  const createdDoc = parseDocument(created);
  const createdItems = isSeq(createdDoc.contents) ? createdDoc.contents.items : [];
  const createdEnv = createdItems.find((item) => isMap(item) && String(item.get("id")) === "environment-wsl-config");
  assert.ok(isMap(createdEnv));
  const createdCfg = createdEnv.get("config", true);
  assert.ok(isMap(createdCfg));
  assert.equal(createdCfg.get("daemonRuntime"), "electron");
  assert.deepEqual(createdCfg.get("writableRoots", true)?.toJSON(), ["~/.npm"]);
  const createdReset = removePolicyFromPatch(SHIPPED, created);
  assert.equal(createdReset, "");
  assert.equal(inspectPolicyFromPatch(SHIPPED, createdReset).hasOverrides, false);

  // 2. A legacy partial override missing daemonRuntime is flagged as drift, healed on save, and clean-resets to "".
  const legacyPartial = [
    "- id: environment-wsl-config",
    "  config:",
    "    writableRoots: [~/.npm]",
    "",
  ].join("\n");
  const legacyReport = inspectPolicyFromPatch(SHIPPED, legacyPartial);
  assert.ok(legacyReport.drifts.includes("daemonRuntime: environment-wsl-config missing shipped default"));
  const healed = mergePolicyIntoPatch(SHIPPED, legacyPartial, { writableRoots: ["~/.npm"] });
  const healedDoc = parseDocument(healed);
  const healedItems = isSeq(healedDoc.contents) ? healedDoc.contents.items : [];
  const healedEnv = healedItems.find((item) => isMap(item) && String(item.get("id")) === "environment-wsl-config");
  assert.ok(isMap(healedEnv));
  const healedCfg = healedEnv.get("config", true);
  assert.ok(isMap(healedCfg));
  assert.equal(healedCfg.get("daemonRuntime"), "electron");
  assert.deepEqual(healedCfg.get("writableRoots", true)?.toJSON(), ["~/.npm"]);
  assert.equal(removePolicyFromPatch(SHIPPED, healed), "");

  // 3. An explicit operator override daemonRuntime: node has no drift and survives save + reset.
  const explicitNode = [
    "- id: environment-wsl-config",
    "  config:",
    "    daemonRuntime: node",
    "",
  ].join("\n");
  assert.equal(inspectPolicyFromPatch(SHIPPED, explicitNode).drifts.includes("daemonRuntime: environment-wsl-config missing shipped default"), false);
  const nodeMerged = mergePolicyIntoPatch(SHIPPED, explicitNode, { writableRoots: ["~/.npm"] });
  const nodeMergedDoc = parseDocument(nodeMerged);
  const nodeMergedItems = isSeq(nodeMergedDoc.contents) ? nodeMergedDoc.contents.items : [];
  const nodeMergedEnv = nodeMergedItems.find((item) => isMap(item) && String(item.get("id")) === "environment-wsl-config");
  assert.ok(isMap(nodeMergedEnv));
  const nodeMergedCfg = nodeMergedEnv.get("config", true);
  assert.ok(isMap(nodeMergedCfg));
  assert.equal(nodeMergedCfg.get("daemonRuntime"), "node");
  const nodeReset = removePolicyFromPatch(SHIPPED, nodeMerged);
  const nodeResetDoc = parseDocument(nodeReset);
  const nodeResetItems = isSeq(nodeResetDoc.contents) ? nodeResetDoc.contents.items : [];
  const nodeResetEnv = nodeResetItems.find((item) => isMap(item) && String(item.get("id")) === "environment-wsl-config");
  assert.ok(isMap(nodeResetEnv));
  const nodeResetCfg = nodeResetEnv.get("config", true);
  assert.ok(isMap(nodeResetCfg));
  assert.equal(nodeResetCfg.get("daemonRuntime"), "node");
  assert.equal(nodeResetCfg.has("writableRoots"), false);
});

test("policy-core helpers compare per-distro writable-root overrides and interop masking", () => {
  assert.equal(sameWritableRootsByDistro({ Ubuntu: ["/a", "/b"], Debian: [] }, { Debian: [], Ubuntu: ["/a", "/b"] }), true);
  assert.equal(sameWritableRootsByDistro({ Ubuntu: ["/a"] }, { Ubuntu: ["/a"], Debian: [] }), false);
  assert.equal(sameWritableRootsByDistro({ Ubuntu: ["/a"] }, { Debian: ["/a"] }), false);
  assert.equal(sameWritableRootsByDistro({ Ubuntu: ["/a"] }, { Ubuntu: ["/a", "/b"] }), false);
  assert.equal(sameWritableRootsByDistro({ Ubuntu: ["/a"] }, { Ubuntu: ["/b"] }), false);
  assert.equal(effectiveMaskWindowsDrive({ interopVisibility: "masked" }), true);
  assert.equal(effectiveMaskWindowsDrive({ interopVisibility: "disabled" }), true);
  assert.equal(effectiveMaskWindowsDrive({ interopVisibility: "visible" }), false);
  assert.equal(effectiveMaskWindowsDrive({}), false);
});

test("saving a policy drops the retired maskWindowsDrive key from a managed row", () => {
  const legacy = [
    "- id: fs-routing",
    "  config:",
    "    distro: Ubuntu",
    "    maskWindowsDrive: true",
    "",
  ].join("\n");
  const merged = mergePolicyIntoPatch(SHIPPED, legacy, { distro: "Ubuntu" });
  assert.doesNotMatch(merged, /maskWindowsDrive/);
  assert.deepEqual(inspectPolicyFromPatch(SHIPPED, merged).drifts, []);
});

test("execHostSandboxMode validates, persists only on environment-wsl-config, heals sandbox: false, and guards !!js", async () => {
  const { parseDocument, isMap, isSeq } = await import("yaml");

  assert.throws(() => validatePolicyInput({ execHostSandboxMode: "bogus" }), PolicyValidationError);

  for (const mode of /** @type {const} */ (["danger-full-access", "read-only"])) {
    const merged = mergePolicyIntoPatch(SHIPPED, "", { execHostSandboxMode: mode });
    const inspected = inspectPolicyFromPatch(SHIPPED, merged);
    assert.equal(inspected.policy.execHostSandboxMode, mode);
    assert.deepEqual(inspected.drifts, []);
    const doc = parseDocument(merged);
    const items = isSeq(doc.contents) ? doc.contents.items : [];
    const envRow = items.find((item) => isMap(item) && String(item.get("id")) === "environment-wsl-config");
    assert.ok(isMap(envRow));
    const cfg = envRow.get("config", true);
    assert.ok(isMap(cfg));
    assert.equal(cfg.get("daemonRuntime"), "electron");
    assert.equal(cfg.get("sandboxMode"), mode);
    assert.equal(items.some((item) => isMap(item) && String(item.get("id")) === "preset-wsl"), false);
    assert.equal(removePolicyFromPatch(SHIPPED, merged), "");
  }

  // Manual sandbox: false surfaces as danger-full-access and is removed when switching back or resetting.
  const manualOff = [
    "- id: environment-wsl-config",
    "  config:",
    "    daemonRuntime: electron",
    "    sandbox: false",
    "",
  ].join("\n");
  assert.equal(inspectPolicyFromPatch(SHIPPED, manualOff).policy.execHostSandboxMode, "danger-full-access");
  const reenabled = mergePolicyIntoPatch(SHIPPED, manualOff, { execHostSandboxMode: "workspace-write" });
  assert.equal(reenabled, "");
  assert.equal(removePolicyFromPatch(SHIPPED, manualOff), "");

  // Explicit sandbox: true stays untouched when saving workspace-write or danger-full-access.
  const explicitOn = [
    "- id: environment-wsl-config",
    "  config:",
    "    daemonRuntime: electron",
    "    sandbox: true",
    "",
  ].join("\n");
  const keptTrue = mergePolicyIntoPatch(SHIPPED, explicitOn, { execHostSandboxMode: "danger-full-access" });
  assert.match(keptTrue, /sandbox: true/);
  assert.match(keptTrue, /sandboxMode: danger-full-access/);

  // A !!js-tagged sandboxMode refuses overwrite.
  const taggedMode = [
    "- id: environment-wsl-config",
    "  config:",
    "    sandboxMode: !!js process.env.DSH_ENV_SANDBOX_MODE",
    "",
  ].join("\n");
  assert.throws(
    () => mergePolicyIntoPatch(SHIPPED, taggedMode, { execHostSandboxMode: "danger-full-access" }),
    (error) => error instanceof PolicyTaggedKeyError && /environment-wsl-config\.sandboxMode.*!!js/u.test(error.message),
  );
});

test("allowDevices validates, syncs across wsl-shell/sandbox-wsl/environment-wsl-config, detects drift, resets, and guards !!js", async () => {
  const { parseDocument, isMap, isSeq } = await import("yaml");

  // Validation: allowlist only, deduplicated; rejects unknown names, paths, and non-arrays.
  assert.deepEqual(validatePolicyInput({ allowDevices: [] }).allowDevices, []);
  assert.deepEqual(validatePolicyInput({ allowDevices: ["kvm", "kvm"] }).allowDevices, ["kvm"]);
  for (const bad of [["gpu"], ["/dev/kvm"], "kvm"]) {
    assert.throws(() => validatePolicyInput({ allowDevices: bad }), PolicyValidationError);
  }

  // clonePolicy strips unknown names defensively and copies arrays.
  const cloned = clonePolicy(/** @type {any} */ ({ allowDevices: ["kvm", "gpu", "kvm"] }));
  assert.deepEqual(cloned.allowDevices, ["kvm"]);
  cloned.allowDevices.push(/** @type {any} */ ("gpu"));
  assert.deepEqual(DEFAULT_POLICY.allowDevices, []);

  // Sync writes allowDevices ONLY to wsl-shell, sandbox-wsl, and environment-wsl-config.
  const merged = mergePolicyIntoPatch(SHIPPED, "", { allowDevices: ["kvm"] });
  const inspected = inspectPolicyFromPatch(SHIPPED, merged);
  assert.deepEqual(inspected.policy.allowDevices, ["kvm"]);
  assert.deepEqual(inspected.drifts, []);

  const doc = parseDocument(merged);
  const items = isSeq(doc.contents) ? doc.contents.items : [];
  const rowById = (/** @type {string} */ id) => items.find((item) => isMap(item) && String(item.get("id")) === id);
  const envRow = rowById("environment-wsl-config");
  const sandboxRow = rowById("sandbox-wsl");
  assert.ok(isMap(envRow) && isMap(sandboxRow));
  const envCfg = envRow.get("config", true);
  const sandboxCfg = sandboxRow.get("config", true);
  assert.ok(isMap(envCfg) && isMap(sandboxCfg));
  assert.equal(envCfg.get("daemonRuntime"), "electron");
  const envDevices = envCfg.get("allowDevices", true);
  const sandboxDevices = sandboxCfg.get("allowDevices", true);
  assert.ok(isSeq(envDevices) && isSeq(sandboxDevices));
  assert.deepEqual(envDevices.toJSON(), ["kvm"]);
  assert.deepEqual(sandboxDevices.toJSON(), ["kvm"]);
  assert.equal(rowById("subprocess-wsl"), undefined);
  assert.equal(rowById("fs-routing"), undefined);
  assert.equal(rowById("wsl-preflight"), undefined);
  assert.equal(rowById("wsl-shell-env"), undefined);
  const wslShellRow = findRowDeep(doc.contents, "wsl-shell");
  assert.ok(isMap(wslShellRow));
  const wslShellCfg = wslShellRow.get("config", true);
  assert.ok(isMap(wslShellCfg));
  const wslShellDevices = wslShellCfg.get("allowDevices", true);
  assert.ok(isSeq(wslShellDevices));
  assert.deepEqual(wslShellDevices.toJSON(), ["kvm"]);
  const wslFsRow = findRowDeep(doc.contents, "wsl-fs");
  const wslFsCfg = isMap(wslFsRow) ? wslFsRow.get("config", true) : undefined;
  assert.equal(isMap(wslFsRow) && (wslFsRow.has("allowDevices") || (isMap(wslFsCfg) && wslFsCfg.has("allowDevices"))), false);

  // Manual environment-wsl-config-only allowDevices is surfaced (never dropped) with drift warnings.
  const manualEnvOnly = [
    "- id: environment-wsl-config",
    "  config:",
    "    daemonRuntime: electron",
    "    allowDevices: [kvm]",
    "",
  ].join("\n");
  const envOnlyReport = inspectPolicyFromPatch(SHIPPED, manualEnvOnly);
  assert.deepEqual(envOnlyReport.policy.allowDevices, ["kvm"]);
  assert.equal(envOnlyReport.drifts.includes("allowDevices: preset-wsl vs sandbox-wsl"), false);
  assert.ok(envOnlyReport.drifts.includes("allowDevices: preset-wsl vs environment-wsl-config"));
  const syncedFromEnvOnly = mergePolicyIntoPatch(SHIPPED, manualEnvOnly, envOnlyReport.policy);
  assert.deepEqual(inspectPolicyFromPatch(SHIPPED, syncedFromEnvOnly).drifts, []);

  // Manual sandbox-wsl-only allowDevices is surfaced too.
  const manualSandboxOnly = [
    "- id: sandbox-wsl",
    "  config:",
    "    allowDevices: [kvm]",
    "",
  ].join("\n");
  const sandboxOnlyReport = inspectPolicyFromPatch(SHIPPED, manualSandboxOnly);
  assert.deepEqual(sandboxOnlyReport.policy.allowDevices, ["kvm"]);
  assert.ok(sandboxOnlyReport.drifts.includes("allowDevices: preset-wsl vs sandbox-wsl"));

  // Reset clears allowDevices across all three rows cleanly.
  assert.equal(removePolicyFromPatch(SHIPPED, merged), "");

  // !!js-tagged allowDevices refuses overwrite on every managed target row.
  const taggedEnv = [
    "- id: environment-wsl-config",
    "  config:",
    "    allowDevices: !!js process.env.DEVICES",
    "",
  ].join("\n");
  assert.throws(
    () => mergePolicyIntoPatch(SHIPPED, taggedEnv, { allowDevices: ["kvm"] }),
    (error) => error instanceof PolicyTaggedKeyError && /environment-wsl-config\.allowDevices.*!!js/u.test(error.message),
  );
  const taggedSandbox = [
    "- id: sandbox-wsl",
    "  config:",
    "    allowDevices: !!js process.env.DEVICES",
    "",
  ].join("\n");
  assert.throws(
    () => mergePolicyIntoPatch(SHIPPED, taggedSandbox, { allowDevices: ["kvm"] }),
    (error) => error instanceof PolicyTaggedKeyError && /sandbox-wsl\.allowDevices.*!!js/u.test(error.message),
  );
});

test("outdated preset-wsl flags old shipped name and missing availability, while preserving explicit operator availability", () => {
  const shippedWithPolicy = buildOutdatedPresetPatch({
    name: "WSL 环境（旧版）",
    description: "早期 WSL 兼容方式；仅用于未升级或已回滚的旧工作区与旧会话。",
    shellExtra: "              writableRootsByDistro: {ubuntu: [~/.npm]}\n",
    fsExtra: "              writableRootsByDistro: {ubuntu: [~/.npm]}\n",
    includeSandboxRow: true,
  });
  const missingAvailability = extractShippedPresetBlock(SHIPPED)
    .replace(/^\s*availability: hidden\n/mu, "")
    .replace("              loginShell: true\n", "              loginShell: false\n");
  const inspectedMissing = inspectPolicyFromPatch(SHIPPED, missingAvailability);
  assert.ok(inspectedMissing.drifts.includes("preset-wsl: outdated built-in rows"));
  const mergedMissing = mergePolicyIntoPatch(SHIPPED, missingAvailability, inspectedMissing.policy);
  assert.match(mergedMissing, /availability: hidden/u);

  const oldNameOnly = extractShippedPresetBlock(SHIPPED)
    .replace("name: WSL 环境（旧版）", "name: 标准模式（WSL 旧版）")
    .replace("              loginShell: true\n", "              loginShell: false\n");
  const inspectedName = inspectPolicyFromPatch(SHIPPED, oldNameOnly);
  assert.ok(inspectedName.drifts.includes("preset-wsl: outdated built-in rows"));
  const mergedName = mergePolicyIntoPatch(SHIPPED, oldNameOnly, inspectedName.policy);
  assert.match(mergedName, /name: WSL 环境（旧版）/u);

  const customAvailability = shippedWithPolicy.replace(
    /^    availability: hidden$/mu,
    "    availability: legacy",
  );
  const inspectedCustom = inspectPolicyFromPatch(SHIPPED, customAvailability);
  const mergedCustom = mergePolicyIntoPatch(SHIPPED, customAvailability, inspectedCustom.policy);
  assert.match(mergedCustom, /availability: legacy/u);
});
