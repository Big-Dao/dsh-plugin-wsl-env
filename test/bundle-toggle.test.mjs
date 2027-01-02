/**
 * Bundle disable → re-enable takeover guard.
 *
 * On the Plugins page a bundle toggle calls pluginManager.setBundleEnabled:
 * disabling removes this bundle's patch layer and re-activates upstream's local
 * provider rows; re-enabling disables them again while mounting our replacement
 * rows concurrently. Upstream HMR reconcileProfile requires every row of the
 * enabled bundle (`requiredIds`) to finish ACTIVE — a single row FAILED on a
 * duplicate `provide` (or still PENDING) fails the whole enable.
 *
 * Three checks that unit mocks and cold-boot tests used to miss:
 *   1. Exhaustiveness derived from cordis.patch.yml `disabled: true` entries,
 *      so adding a disabled upstream row without a takeover case fails.
 *   2. Deferred takeover on a real Cordis `Context` whose `provide` throws on
 *      duplicate names (unlike the permissive fake `provide` in unit mocks).
 *   3. A real Loader/Include disable → re-enable cycle mounting the real rows
 *      against re-activated upstream local stubs and applying upstream's
 *      `requiredIds` activation judgement, bounded by a timeout.
 *
 *   node --test test/bundle-toggle.test.mjs
 */
import test from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { Context } from "@deepseek-ai/cordis";
import Include, { applyEntryPatches, parseEntryYaml } from "@deepseek-ai/cordis-plugin-include";
import Loader from "@deepseek-ai/cordis-plugin-loader";

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(HERE, "..");
const PKG = JSON.parse(readFileSync(join(ROOT, "package.json"), "utf8"));
const PATCH = /** @type {NonNullable<Parameters<typeof applyEntryPatches>[1]>} */ (parseEntryYaml(
  readFileSync(join(ROOT, "cordis.patch.yml"), "utf8"),
));

const sleep = (/** @type {number} */ ms) => new Promise((resolvePromise) => { setTimeout(resolvePromise, ms); });

const WS_CONFIG = {
  timeoutMs: 3000, outputMaxBytes: 8 * 1024 * 1024, maxFiles: 500,
  maxFileBytes: 2 * 1024 * 1024, diffTimeoutMs: 100, remoteWorkspaceStore: "/nonexistent-store",
};

const subprocessRowPromise = import("../lib/subprocess.js").then((m) => m.default);
const sandboxRowPromise = import("../lib/sandbox-provider.js").then((m) => m.default);
const pickerRowPromise = import("../lib/picker.js").then((m) => m.default);
const fsRowPromise = import("../lib/fs-routing.js").then((m) => m.default);
const fileRefRowPromise = import("../lib/file-reference-wsl.js").then((m) => m.default);
const wsChangesModulePromise = import("../lib/workspace-changes-wsl.js");

/** @param {string} name */
async function rowModuleFor(name) {
  const subpath = name === PKG.name ? "." : "./" + name.slice(PKG.name.length + 1);
  const exported = PKG.exports[subpath];
  assert.ok(exported !== undefined, "package.json exports carry " + subpath);
  const file = typeof exported === "string" ? exported : exported.default;
  assert.equal(typeof file, "string");
  return import(pathToFileURL(join(ROOT, /** @type {string} */ (file))).href);
}

async function takeoverSpecs() {
  const [subprocessRow, sandboxRow, pickerRow, fsRow, fileRefRow, wsChanges] = await Promise.all([
    subprocessRowPromise, sandboxRowPromise, pickerRowPromise, fsRowPromise, fileRefRowPromise, wsChangesModulePromise,
  ]);
  return /** @type {Record<string, { service: string, mount: (ctx: Context) => any }>} */ ({
    "subprocess": { service: "subprocess", mount: (ctx) => ctx.use(subprocessRow, { distro: "", remoteWorkspaceStore: "" }) },
    "sandbox": { service: "sandbox", mount: (ctx) => ctx.use(sandboxRow, { wslPath: "wsl.exe", remoteWorkspaceStore: "" }) },
    "directory-picker": { service: "directoryPicker", mount: (ctx) => ctx.use(pickerRow, { preferredDistro: "", includeHostHome: true, maxEntries: 1000 }) },
    "file-reference-local": { service: "fileReferences", mount: (ctx) => ctx.use(fileRefRow, { remoteWorkspaceStore: "" }) },
    "workspace-changes": { service: "workspaceChanges", mount: (ctx) => ctx.use({ name: "workspace-changes-wsl", apply: (/** @type {Context} */ c) => { wsChanges.apply(c, /** @type {any} */ (WS_CONFIG)); } }) },
    "fs-sandbox": { service: "fs", mount: (ctx) => ctx.use(fsRow, { distro: "", wslPath: "wsl.exe", sandbox: true, restrictToDistro: true }) },
  });
}

const disabledUpstreamIds = [...new Set(PATCH.filter((entry) => entry && typeof entry.id === "string" && entry.disabled === true && !entry.insert).map((entry) => /** @type {string} */ (entry.id)))].sort();

/** @param {Context} ctx @param {{ provideFs: boolean }} options */
function installHostStubs(ctx, options) {
  return ctx.use({
    name: "host-services-stub",
    apply: (/** @type {Context} */ s) => {
      s.provide("sandboxPolicy", { defaultMode: "workspace-write", resolve: () => ({ mode: "workspace-write", workspaceRoot: "/home/u" }), registerWritableRoot: () => () => {}, overrideOf: () => undefined });
      if (options.provideFs) s.provide("fs", { tag: "host-fs-stub" });
      s.provide("execHosts", { list: () => [], handle: (/** @type {string} */ n) => n, get: () => undefined, register: () => () => {}, define: () => async () => ({}), limits: { maxMessageBytes: 64 * 1024 * 1024 } });
      s.provide("workspaceRegistry", { list: () => [], environments: { get: () => undefined, setResources: async () => undefined } });
      s.provide("agents", { list: () => [], get: () => undefined });
      s.provide("agentPresets", { defaultId: "standard", get: () => undefined, list: async () => [], resolve: async (/** @type {string} */ id) => ({ id: id ?? "standard" }), register: async () => async () => {} });
      s.provide("sessionController", { agents: { createSession: async () => ({}) } });
      s.provide("sessionQuery", { listSessions: async () => [] });
      s.provide("tools", { register: () => ({ dispose() {} }) });
      s.provide("workingDirectory", { get: () => null, ensure: async () => "/home/u" });
      s.provide("shellEnv", { register: () => () => {} });
      s.provide("commands", { register: () => ({ dispose() {} }) });
      s.provide("connection", { fetch: { register: () => () => {} } });
      s.provide("terminalController", { register: () => () => {} });
    },
  });
}

/** @param {any} entry */
function describeInactive(entry) {
  const snap = /** @type {any} */ (entry.fiber?.snapshot);
  let detail = "state=" + String(entry.fiber?.state);
  if (snap && "inject" in snap) detail += " missing=" + JSON.stringify(snap.inject);
  if (snap && "reason" in snap) detail += " reason=" + String(snap.reason?.message ?? snap.reason);
  return String(entry.options?.id) + "(" + detail + ")";
}

test("every upstream row disabled by cordis.patch.yml has a takeover matrix entry", async () => {
  const specs = await takeoverSpecs();
  assert.ok(disabledUpstreamIds.length >= 6, "expected the known root-plane disables in cordis.patch.yml");
  assert.deepEqual(
    Object.keys(specs).sort(),
    disabledUpstreamIds,
    "a row our patch disables upstream was added/removed without updating TAKEOVER_SPECS in test/bundle-toggle.test.mjs",
  );
});

test("every disabled upstream service is taken over via deferral on a real Cordis Context", async (t) => {
  const specs = await takeoverSpecs();
  for (const upstreamId of disabledUpstreamIds) {
    const spec = /** @type {NonNullable<(typeof specs)[string]>} */ (specs[upstreamId]);
    await t.test(upstreamId + " → " + spec.service, async () => {
      const ctx = new Context();
      class Occupier {
        constructor(/** @type {Context} */ inner) {
          inner.provide(spec.service, { marker: "outgoing-" + spec.service });
        }
      }
      try {
        const stubs = installHostStubs(ctx, { provideFs: spec.service !== "fs" });
        await stubs;
        const occupier = ctx.use(Occupier);
        await occupier;
        assert.equal(/** @type {{ marker?: string }} */ (ctx.get(spec.service))?.marker, "outgoing-" + spec.service, "premise: outgoing provider holds the name");

        const row = spec.mount(ctx);
        await row;
        assert.equal(row.isReady, true, spec.service + ": replacement row must stay ACTIVE while the outgoing provider is still registered");
        assert.equal(/** @type {{ marker?: string }} */ (ctx.get(spec.service))?.marker, "outgoing-" + spec.service, spec.service + ": outgoing provider keeps serving before release");

        await occupier.dispose();
        let current;
        for (let i = 0; i < 100; i += 1) {
          current = ctx.get(spec.service);
          if (current !== undefined && /** @type {{ marker?: string }} */ (current)?.marker !== "outgoing-" + spec.service) break;
          await sleep(10);
        }
        assert.ok(current !== undefined, spec.service + ": a service is provided after release");
        assert.notEqual(/** @type {{ marker?: string }} */ (current)?.marker, "outgoing-" + spec.service, spec.service + ": replacement takes over after the occupier releases");
        await row.dispose();
      } finally {
        await ctx.fiber.dispose();
      }
    });
  }
});

test("real Loader/Include bundle disable then re-enable keeps every required row ACTIVE", { timeout: 60_000 }, async () => {
  const scratch = mkdtempSync(join(tmpdir(), "dsh-bundle-toggle-"));
  // !!js expressions inside preset config resolve @deepseek-ai/dsh-agent-preset/package.json
  // from baseUrl; provide a minimal on-disk package stub so createRequire resolves it.
  const agentPresetStubDir = join(scratch, "node_modules", "@deepseek-ai", "dsh-agent-preset");
  mkdirSync(join(agentPresetStubDir, "skills"), { recursive: true });
  writeFileSync(join(agentPresetStubDir, "package.json"), JSON.stringify({ name: "@deepseek-ai/dsh-agent-preset", version: "0.4.1-alpha.2", main: "index.js" }));

  const ctx = new Context();
  try {
    const writeStub = (/** @type {string} */ file, /** @type {string} */ code) => {
      const p = join(scratch, file);
      writeFileSync(p, code);
      return pathToFileURL(p).href;
    };
    const hostStubCode = `export default function apply(s) {
      s.provide("sandboxPolicy", { defaultMode: "workspace-write", resolve: () => ({ mode: "workspace-write", workspaceRoot: "/home/u" }), registerWritableRoot: () => () => {}, overrideOf: () => undefined });
      s.provide("execHosts", { list: () => [], handle: (n) => n, get: () => undefined, register: () => () => {}, define: () => async () => ({}), limits: { maxMessageBytes: 64 * 1024 * 1024 } });
      s.provide("workspaceRegistry", { list: () => [], environments: { get: () => undefined, setResources: async () => undefined } });
      s.provide("agents", { list: () => [], get: () => undefined });
      s.provide("agentPresets", { defaultId: "standard", get: () => undefined, list: async () => [], resolve: async (id) => ({ id: id ?? "standard" }), register: async () => async () => {} });
      s.provide("sessionController", { agents: { createSession: async () => ({}) } });
      s.provide("sessionQuery", { listSessions: async () => [] });
      s.provide("tools", { register: () => ({ dispose() {} }) });
      s.provide("workingDirectory", { get: () => null, ensure: async () => "/home/u" });
      s.provide("shellEnv", { register: () => () => {} });
      s.provide("commands", { register: () => ({ dispose() {} }) });
      s.provide("connection", { fetch: { register: () => () => {} } });
      s.provide("terminalController", { register: () => () => {} });
    }\n`;
    const urls = {
      hostServices: writeStub("host-services.mjs", hostStubCode),
      noop: writeStub("noop.mjs", "export default function apply() {}\n"),
      preset: writeStub("preset.mjs", "export default { inject: ['agentPresets'], async apply(ctx, config) { const off = await ctx.agentPresets.register(config); ctx.effect(() => () => { void off(); }); } };\n"),
    };
    const localRows = [
      { id: "subprocess", name: "@deepseek-ai/dsh-subprocess-local", file: "local-subprocess.mjs", svc: "subprocess", tag: "local-subprocess" },
      { id: "sandbox", name: "@deepseek-ai/dsh-sandbox-local", file: "local-sandbox.mjs", svc: "sandbox", tag: "local-sandbox" },
      { id: "directory-picker", name: "@deepseek-ai/dsh-host-directory-picker-auto", file: "local-picker.mjs", svc: "directoryPicker", tag: "local-picker" },
      { id: "file-reference-local", name: "@deepseek-ai/dsh-file-reference-local", file: "local-fref.mjs", svc: "fileReferences", tag: "local-fref" },
      { id: "workspace-changes", name: "@deepseek-ai/dsh-workspace-changes", file: "local-wsch.mjs", svc: "workspaceChanges", tag: "local-wsch" },
      { id: "fs-sandbox", name: "@deepseek-ai/dsh-fs-sandbox", file: "local-fs.mjs", svc: "fs", tag: "local-fs" },
      { id: "terminal-controller", name: "@deepseek-ai/dsh-api-terminal-controller", file: "local-terminal.mjs", svc: "terminalController", tag: "local-terminal" },
    ];
    const localUrls = new Map();
    for (const row of localRows) {
      localUrls.set(row.name, writeStub(row.file, `export default class LocalStub {
        constructor(ctx) {
          ctx.provide(${JSON.stringify(row.svc)}, {
            tag: ${JSON.stringify(row.tag)},
            resolve: async (p) => ({ p: String(p) }), processPath: (t) => (t && t.p) || String(t),
            lstat: async () => undefined, stat: async () => undefined, listDir: async () => [],
            confine: async (argv) => ({ argv, enforcement: "partial", denialSignatures: [], runnerFailureRules: [] }),
            describe: async () => undefined,
          });
        }
      }\n`));
    }

    const basePatch = [{
      insert: [
        { id: "host-services", name: "bundle-toggle-host-stub" },
        ...localRows.map(({ id, name }) => ({ id, name })),
      ],
    }];
    // Keep shell-env and preflight from spawning real wsl.exe probes in this offline Loader test.
    const quietPatch = [
      { id: "wsl-shell-env", config: { wslPath: process.platform === "win32" ? process.execPath : "/bin/false" } },
      { id: "wsl-preflight", config: { startup: false, sandbox: false } },
    ];
    const pluginOnlyRows = applyEntryPatches([], structuredClone(PATCH), () => {}).data;
    /** @type {(rows: any[]) => any[]} */
    const flatten = (rows) => rows.flatMap((r) => [r, ...(r.group && Array.isArray(r.config) ? flatten(r.config) : [])]);
    const requiredIds = flatten(pluginOnlyRows).map((r) => String(r.id));

    const configPath = join(scratch, "cordis.yml");
    writeFileSync(configPath, "[]\n");

    ctx.baseUrl = pathToFileURL(scratch).href + "/";
    await ctx.use(Loader);
    ctx.loader.builtins.include = Include;
    ctx.loader.internal = /** @type {NonNullable<Loader["internal"]>} */ (/** @type {unknown} */ ({
      version: "v2",
      import: async (/** @type {string} */ specifier) => {
        if (specifier === "bundle-toggle-host-stub") return import(urls.hostServices);
        if (specifier === "@deepseek-ai/dsh-agent-preset") return import(urls.preset);
        if (specifier === "@deepseek-ai/dsh-client-ui-directory-picker-browse") return import(urls.noop);
        if (localUrls.has(specifier)) return import(/** @type {string} */ (localUrls.get(specifier)));
        if (specifier.startsWith("dsh-plugin-wsl-env")) return rowModuleFor(specifier);
        throw new Error("unexpected Loader specifier: " + specifier);
      },
    }));

    const patchesWith = [...basePatch, ...PATCH, ...quietPatch];
    const patchesWithout = [...basePatch];

    const includeId = await ctx.loader.create({ name: "cordis:include", config: { path: pathToFileURL(configPath).href, patches: patchesWith } });
    await ctx.loader.await();
    const includeEntry = ctx.loader.resolve(includeId);
    assert.ok(includeEntry, "root Include entry resolved");

    /** @param {any[]} rows @returns {Set<string>} */
    const allIdsInRows = (rows) => new Set(rows.flatMap((r) => [String(r.id), ...(Array.isArray(r.config) ? [...allIdsInRows(r.config)] : [])]));

    /** @param {any} nextPatchOps @param {string[]} required @param {string} label */
    const recomposeStep = async (nextPatchOps, required, label) => {
      const entriesNow = [...ctx.loader.entries()];
      const rootTree = includeEntry.subgroup?.tree;
      const currentRows = applyEntryPatches([], structuredClone(includeEntry.options.config.patches ?? []), () => {}).data;
      const nextRows = applyEntryPatches([], structuredClone(nextPatchOps), () => {}).data;
      const prevIds = allIdsInRows(currentRows);
      const nextIds = allIdsInRows(nextRows);
      const previousFibers = entriesNow.flatMap((row) => row.fiber === undefined ? [] : [row.fiber]);

      const dropped = entriesNow.filter((row) => row.parent.tree === rootTree && prevIds.has(row.options.id ?? "") && !nextIds.has(row.options.id ?? ""));
      const ids = new Set(dropped.map((row) => row.options.id ?? ""));
      const topmost = dropped.filter((row) => !ids.has(String(row.parent.ctx.fiber.entry?.options.id ?? "")));
      if (topmost.length > 0) {
        const fibers = dropped.flatMap((row) => row.fiber === undefined ? [] : [row.fiber]);
        for (const row of topmost) { row.options.disabled = true; row.parent.remove(row.options.id ?? ""); }
        await Promise.all(fibers.map((f) => f.settle()));
        await ctx.loader.await();
      }

      const includeConfig = includeEntry.options.config;
      await includeEntry.update({ config: { ...includeConfig, patches: nextPatchOps } });
      await Promise.all(previousFibers.map((f) => f.settle()));
      await ctx.loader.await();

      const nonActiveRequired = [...ctx.loader.entries()]
        .filter((e) => required.includes(String(e.options?.id)) && !e.disabled && !e.fiber?.isReady)
        .map((e) => describeInactive(e));
      assert.deepEqual(nonActiveRequired, [], label + ": all required bundle rows must be ACTIVE after recomposition");
    };

    assert.equal(requiredIds.length, 32, "expected the 32 composed bundle rows from cordis.patch.yml");
    const initialInactive = [...ctx.loader.entries()].filter((e) => requiredIds.includes(String(e.options?.id)) && !e.fiber?.isReady).map((e) => describeInactive(e));
    assert.deepEqual(initialInactive, [], "initial mount activates all bundle rows");

    await recomposeStep(patchesWithout, [], "disable");

    assert.equal(/** @type {{ tag?: string }} */ (ctx.get("workspaceChanges"))?.tag, "local-wsch", "disable premise: upstream workspace-changes owns workspaceChanges");
    assert.equal(/** @type {{ tag?: string }} */ (ctx.get("fs"))?.tag, "local-fs", "disable premise: upstream fs-sandbox owns fs");

    let deadlineTimer;
    const deadline = new Promise((_, reject) => {
      deadlineTimer = setTimeout(() => reject(new Error("bundle re-enable did not settle within 30s")), 30_000);
    });
    try {
      await Promise.race([recomposeStep(patchesWith, requiredIds, "re-enable"), deadline]);
    } finally {
      clearTimeout(deadlineTimer);
    }

    assert.notEqual(/** @type {{ tag?: string }} */ (ctx.get("workspaceChanges"))?.tag, "local-wsch", "workspaceChanges served by plugin after re-enable");
    assert.notEqual(/** @type {{ tag?: string }} */ (ctx.get("fs"))?.tag, "local-fs", "fs served by plugin after re-enable");
  } finally {
    await ctx.fiber.dispose();
    rmSync(scratch, { recursive: true, force: true });
  }
});
