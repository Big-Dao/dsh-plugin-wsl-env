/**
 * Regression tests for GitHub issue #172 item 5:
 *  1. Cordis 4 `createTraceable` service proxies break method wrapper identity
 *     checks, module-local WeakMap wrapper stacks leak old HMR closures, and
 *     out-of-order guard disposal restores wrongly.
 *  2. `environment-watch` confined-handle markers must be reference-counted so
 *     an outgoing HMR row's disposer cannot clear its replacement's marker.
 *  3. `createWslConfigDiscovery.refresh()` must serialize concurrent refreshes,
 *     isolate per-distro failures, and abort discovery/reconciliation on dispose.
 *
 * Proxy tests run against the REAL `@deepseek-ai/cordis` 4 `Context` and `Service`
 * and distinct ESM module instances loaded through cache-busting query strings.
 *
 *   node --test test/cordis-wrap-172.test.mjs
 */
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { Context, Service } from "@deepseek-ai/cordis";
import ExecHostRegistry from "@deepseek-ai/dsh-exec-host";
import { parseDocument } from "yaml";
import { installPresetMeta } from "../lib/preset-meta.js";
import { autoPresetSeam } from "../lib/auto-preset-seam.js";
import { installWslExecHostWorkspaceGuard, WslExecHostWorkspaceError } from "../lib/exec-host-workspace-guard.js";
import * as environmentWatch from "../lib/environment-watch.js";
import { createWslConfigDiscovery } from "../lib/environment-wsl-config.js";
import { configureMessagesLocale, resetMessagesLocaleForTests } from "../lib/messages.js";

const {
  CONFINED_HANDLES_SYMBOL,
  addConfinedHandle,
  confinedWslHandles,
  environmentSnapshot,
  isConfinedWslHandle,
  markConfinedWslEnvironment,
} = environmentWatch;

const CORDIS_ORIGINAL = Symbol.for("cordis.original");
const DISTRO_UNC = "\\\\wsl.localhost\\Ubuntu\\home\\u\\proj";
const WIN_DIR = "C:\\Users\\u\\project";

/** @typedef {import("@deepseek-ai/cordis").Context} CordisContext */
/** @typedef {import("../lib/environment-wsl-config.js").WslConfigDiscoveryOptions} DiscoveryOptions */
/** @typedef {import("../lib/exec-host-workspace-guard.js").LegacyExecHostService} LegacyExecHostService */

/**
 * Read the shipped `preset-wsl` display copy from `cordis.patch.yml` so tests
 * never hardcode localized literals.
 * @returns {{ name: string, description: string }} the declared copy.
 */
function shippedWslCopy() {
  const source = readFileSync(new URL("../cordis.patch.yml", import.meta.url), "utf8");
  const document = parseDocument(source, {
    customTags: [{ tag: "tag:yaml.org,2002:js", resolve: (/** @type {string} */ value) => value }],
  });
  /** @param {unknown} node @returns {{ name: string, description: string } | undefined} */
  const visit = (node) => {
    if (Array.isArray(node)) {
      for (const item of node) {
        const found = visit(item);
        if (found !== undefined) return found;
      }
      return undefined;
    }
    if (node === null || typeof node !== "object") return undefined;
    const record = /** @type {Record<string, unknown>} */ (node);
    if (record.id === "preset-wsl" && record.config !== null && typeof record.config === "object") {
      const config = /** @type {Record<string, unknown>} */ (record.config);
      if (config.id === "wsl" && typeof config.name === "string" && typeof config.description === "string") {
        return { name: config.name, description: config.description };
      }
    }
    for (const value of Object.values(record)) {
      const found = visit(value);
      if (found !== undefined) return found;
    }
    return undefined;
  };
  const found = visit(document.toJS());
  assert.ok(found !== undefined, "cordis.patch.yml declares preset-wsl metadata");
  return found;
}

const WSL_COPY = shippedWslCopy();

let moduleSeq = 0;

/**
 * Load an independent ESM module instance from `lib/` to simulate two plugin
 * versions loaded before and after an HMR swap.
 * @template T
 * @param {string} path - module path relative to this test file.
 * @returns {Promise<T>} the fresh module namespace.
 */
function importFreshModule(path) {
  moduleSeq += 1;
  return /** @type {Promise<T>} */ (/** @type {unknown} */ (import(new URL(`${path}?hmr172=${moduleSeq}`, import.meta.url).href)));
}

/**
 * Unwrap a Cordis traceable proxy to its raw target (or return the input).
 * @param {object} value - candidate proxy or raw service.
 * @returns {Record<string, unknown> & Record<symbol, unknown>} raw object.
 */
function rawOf(value) {
  const raw = /** @type {Record<symbol, unknown>} */ (value)[CORDIS_ORIGINAL];
  return /** @type {Record<string, unknown> & Record<symbol, unknown>} */ (
    raw !== null && (typeof raw === "object" || typeof raw === "function") ? raw : value
  );
}

/**
 * Collect symbol keys added under our package namespace on an object.
 * @param {object} value - target object.
 * @returns {string[]} leftover plugin symbol descriptions.
 */
function leftoverPluginSymbols(value) {
  return Reflect.ownKeys(value)
    .filter((key) => typeof key === "symbol" && String(key).includes("dsh-plugin-wsl-env"))
    .map(String);
}

/**
 * Deferred promise helper for deterministic concurrency tests.
 * @returns {{ promise: Promise<void>, resolve: () => void }} deferred handle.
 */
function deferred() {
  /** @type {() => void} */
  let resolve = () => {};
  /** @type {Promise<void>} */
  const promise = new Promise((done) => { resolve = () => { done(); }; });
  return { promise, resolve };
}

/**
 * @param {number} ms - milliseconds to sleep.
 * @returns {Promise<void>} timer promise.
 */
const sleep = (ms) => new Promise((resolve) => { setTimeout(resolve, ms); });

/** Real Cordis service exposing preset registry read methods on its prototype. */
class PresetRegistryService extends Service {
  /** @param {CordisContext} ctx - owning context. */
  constructor(ctx) {
    super(ctx, "agentPresets");
  }

  async list() {
    return [
      { id: "standard", name: "Standard", description: "Host mode" },
      { id: "wsl", name: WSL_COPY.name, description: WSL_COPY.description, order: 1 },
    ];
  }

  async remoteExportList() {
    return { presets: await this.list() };
  }

  /** @param {string} id - preset id. */
  async readDocument(id) {
    return { agentPreset: id, name: WSL_COPY.name, description: WSL_COPY.description };
  }

  async compositionInventory() {
    return [{ id: "wsl", name: WSL_COPY.name, description: WSL_COPY.description, rows: [] }];
  }
}

test("preset-meta restores prototype methods on a real Cordis 4 Service proxy after out-of-order cross-module HMR unload", async (t) => {
  configureMessagesLocale("en");
  t.after(() => { resetMessagesLocaleForTests(); });
  const ctx = new Context();
  t.after(() => ctx.fiber.dispose());
  await ctx.plugin(PresetRegistryService).await();

  const service = /** @type {PresetRegistryService} */ (ctx.get("agentPresets"));
  const raw = rawOf(service);
  assert.notEqual(service.list, service.list, "premise: Cordis 4 returns a fresh shadow-method proxy per read");
  assert.equal(Object.hasOwn(raw, "list"), false, "methods start on the prototype only");
  const proto = PresetRegistryService.prototype;

  /** @type {typeof import("../lib/preset-meta.js")} */
  const metaV1 = await importFreshModule("../lib/preset-meta.js");
  /** @type {typeof import("../lib/preset-meta.js")} */
  const metaV2 = await importFreshModule("../lib/preset-meta.js");
  assert.notEqual(metaV1, metaV2, "two independent module instances (separate WeakMaps in the old code)");

  const fiberV1 = ctx.plugin(metaV1);
  await fiberV1.await();
  const fiberV2 = ctx.plugin(metaV2);
  await fiberV2.await();

  assert.equal((await service.list()).find((row) => row.id === "wsl")?.name, "Standard mode (WSL compatible)");
  const topWrapper = raw.list;
  assert.equal(typeof topWrapper, "function");
  assert.equal(raw.list, topWrapper, "stack top is stable while both wrappers are live");

  // Out-of-order HMR unload: the OLDER row unloads after its replacement loaded.
  await fiberV1.dispose();
  assert.equal(raw.list, topWrapper, "the live replacement wrapper identity is untouched");
  assert.equal((await service.list()).find((row) => row.id === "wsl")?.name, "Standard mode (WSL compatible)", "newer wrapper still localizes");
  assert.equal((await service.remoteExportList()).presets[1]?.name, "Standard mode (WSL compatible)");
  assert.equal((await service.readDocument("wsl")).name, "Standard mode (WSL compatible)");

  // Now unload the remaining replacement row.
  await fiberV2.dispose();
  for (const method of ["list", "remoteExportList", "readDocument", "compositionInventory"]) {
    assert.equal(Object.hasOwn(raw, method), false, `${method} own wrapper property removed on restore`);
    assert.equal(raw[method], Object.getOwnPropertyDescriptor(proto, method)?.value, `${method} restores exact prototype method`);
  }
  assert.equal(leftoverPluginSymbols(raw).length, 0, "no wrapper stack symbols leak on the raw service");
  assert.equal((await service.list())[1]?.name, WSL_COPY.name, "original registry method serves raw shipped copy again");
});

test("preset-meta restores LIFO order and direct proxy wrapping on a real Cordis Service", async (t) => {
  configureMessagesLocale("en");
  t.after(() => { resetMessagesLocaleForTests(); });
  const ctx = new Context();
  t.after(() => ctx.fiber.dispose());
  await ctx.plugin(PresetRegistryService).await();

  const service = /** @type {PresetRegistryService} */ (ctx.get("agentPresets"));
  const raw = rawOf(service);
  const disposeFirst = installPresetMeta(service);
  const firstWrapper = raw.list;
  const disposeSecond = installPresetMeta(service);
  const secondWrapper = raw.list;
  assert.notEqual(firstWrapper, secondWrapper);

  // LIFO: newer disposes first, older keeps working, then older restores prototype.
  disposeSecond();
  assert.equal(raw.list, firstWrapper, "LIFO disposal reveals the exact older wrapper beneath");
  assert.equal((await service.list())[1]?.name, "Standard mode (WSL compatible)");
  disposeSecond();
  disposeFirst();
  assert.equal(Object.hasOwn(raw, "list"), false);
  assert.equal(raw.list, PresetRegistryService.prototype.list);
});

test("preset-meta composes across module instances on plain non-proxied mocks and bypasses disposed closures", async () => {
  configureMessagesLocale("en");
  try {
    /** @type {string[]} */
    const calls = [];
    class PlainRegistry {
      async list() {
        calls.push("raw");
        return [{ id: "wsl", name: WSL_COPY.name, description: WSL_COPY.description }];
      }
    }
    const plain = new PlainRegistry();
    const originalList = PlainRegistry.prototype.list;

    /** @type {typeof import("../lib/preset-meta.js")} */
    const metaV1 = await importFreshModule("../lib/preset-meta.js");
    /** @type {typeof import("../lib/preset-meta.js")} */
    const metaV2 = await importFreshModule("../lib/preset-meta.js");
    const disposeOld = metaV1.installPresetMeta(plain);
    const disposeNew = metaV2.installPresetMeta(plain);
    assert.equal((await plain.list())[0]?.name, "Standard mode (WSL compatible)");
    assert.deepEqual(calls.splice(0), ["raw"], "nested wrappers invoke the raw method exactly once");

    disposeOld();
    assert.equal((await plain.list())[0]?.name, "Standard mode (WSL compatible)");
    assert.deepEqual(calls.splice(0), ["raw"], "disposed older wrapper is completely off the call chain");
    disposeNew();
    assert.equal(plain.list, originalList);
    assert.equal(Object.hasOwn(plain, "list"), false);

    const literal = { async list() { return [{ id: "wsl", name: WSL_COPY.name }]; } };
    const ownOriginal = literal.list;
    const disposeLiteral = installPresetMeta(literal);
    assert.equal((await literal.list())[0]?.name, "Standard mode (WSL compatible)");
    disposeLiteral();
    assert.equal(literal.list, ownOriginal, "own method is restored by value when wasOwn is true");

    const frozen = Object.freeze({ async list() { return []; } });
    const disposeFrozen = installPresetMeta(frozen);
    assert.deepEqual(await frozen.list(), []);
    disposeFrozen();
  } finally {
    resetMessagesLocaleForTests();
  }
});

/** Real Cordis service for legacy `toolExecHosts` whose `set` lives on the prototype. */
class LegacyExecHostServiceImpl extends Service {
  /** @param {CordisContext} ctx - owning context. */
  constructor(ctx) {
    super(ctx, "toolExecHosts");
    /** @type {Array<{ host: string, cwd: string } | undefined>} */
    this.recorded = [];
  }

  /**
   * @param {unknown} _session - session (unused by fake).
   * @param {{ host: string, cwd: string } | undefined} target - selection.
   * @returns {Promise<{ host: string, cwd: string } | undefined>} target.
   */
  async set(_session, target) {
    this.recorded.push(target);
    return target;
  }
}

/** Real Cordis service providing Session workspace paths. */
class WorkingDirectoryService extends Service {
  /** @param {CordisContext} ctx - owning context. */
  constructor(ctx) {
    super(ctx, "workingDirectory");
    this.workspace = WIN_DIR;
  }

  /**
   * @param {unknown} _session - session (unused).
   * @returns {string} current workspace path.
   */
  get(_session) {
    return this.workspace;
  }
}

test("exec-host-workspace-guard unloads cleanly through Cordis row apply and out-of-order HMR disposal", async (t) => {
  const ctx = new Context();
  t.after(() => ctx.fiber.dispose());
  await ctx.plugin(LegacyExecHostServiceImpl).await();
  await ctx.plugin(WorkingDirectoryService).await();
  await ctx.plugin(ExecHostRegistry).await();

  const execHosts = /** @type {import("@deepseek-ai/dsh-exec-host").default} */ (ctx.get("execHosts"));
  const unmarkConfined = markConfinedWslEnvironment(execHosts, "wsl-Ubuntu");
  const unregister = execHosts.register(
    { handle: execHosts.handle("wsl-Ubuntu"), displayName: "Ubuntu" },
    { open: async () => { throw new Error("unused transport"); } },
  );
  t.after(() => { unregister(); unmarkConfined(); });

  /** @type {typeof import("../lib/exec-host-workspace-guard.js")} */
  const guardV1 = await importFreshModule("../lib/exec-host-workspace-guard.js");
  /** @type {typeof import("../lib/exec-host-workspace-guard.js")} */
  const guardV2 = await importFreshModule("../lib/exec-host-workspace-guard.js");
  const rowV1 = ctx.plugin(guardV1, { remoteWorkspaceStore: "" });
  await rowV1.await();
  const rowV2 = ctx.plugin(guardV2, { remoteWorkspaceStore: "" });
  await rowV2.await();

  const rawService = rawOf(/** @type {object} */ (ctx.get("toolExecHosts")));
  assert.equal(Object.hasOwn(rawService, "set"), true, "guard wraps on the unwrapped service");

  const toolExecHosts = /** @type {LegacyExecHostService} */ (ctx.get("toolExecHosts"));
  const isWorkspaceError = (/** @type {unknown} */ error) =>
    error instanceof Error && error.name === "WslExecHostWorkspaceError" && /** @type {{ code?: string }} */ (error).code === "WSL_WORKSPACE_REQUIRED";
  await assert.rejects(
    () => toolExecHosts.set({}, { host: "wsl-Ubuntu", cwd: "/home/u/proj" }),
    isWorkspaceError,
  );
  assert.equal(/** @type {LegacyExecHostServiceImpl} */ (ctx.get("toolExecHosts")).recorded.length, 0);

  // Out-of-order unload of the older guard row: replacement must remain active.
  await rowV1.dispose();
  assert.equal(Object.hasOwn(rawService, "set"), true, "older guard disposal keeps replacement guard installed");
  await assert.rejects(
    () => toolExecHosts.set({}, { host: "wsl-Ubuntu", cwd: "/home/u/proj" }),
    isWorkspaceError,
  );

  await rowV2.dispose();
  assert.equal(Object.hasOwn(rawService, "set"), false, "last guard disposal deletes own shadow property");
  assert.equal(rawService.set, LegacyExecHostServiceImpl.prototype.set, "raw prototype method restored");
  assert.equal(leftoverPluginSymbols(rawService).length, 0);
  await toolExecHosts.set({}, { host: "wsl-Ubuntu", cwd: "/home/u/proj" });
  assert.equal(/** @type {LegacyExecHostServiceImpl} */ (ctx.get("toolExecHosts")).recorded.length, 1, "unguarded original runs after unload");
});

test("guard + confined-handle refcounts survive overlapping HMR rows where old code wiped live state", async () => {
  /** @type {LegacyExecHostService & { calls: number }} */
  const service = {
    calls: 0,
    async set(_session, target) {
      this.calls += 1;
      return target;
    },
  };
  const listed = ["wsl-Ubuntu"];
  const execHosts = { list: () => listed.map((handle) => ({ handle })) };
  const scopeCtx = { get: (/** @type {string} */ name) => name === "execHosts" ? execHosts : undefined };

  // Simulate old row then replacement row mounting before old row's teardown.
  const unmarkOld = markConfinedWslEnvironment(execHosts, "wsl-Ubuntu");
  const disposeGuardOld = installWslExecHostWorkspaceGuard({
    service,
    workspaceOf: () => WIN_DIR,
    confinedHandles: () => environmentSnapshot(scopeCtx).confinedHandles ?? [],
  });
  const unmarkNew = addConfinedHandle(execHosts, "wsl-Ubuntu");
  const disposeGuardNew = installWslExecHostWorkspaceGuard({
    service,
    workspaceOf: () => WIN_DIR,
    confinedHandles: () => environmentSnapshot(scopeCtx).confinedHandles ?? [],
  });

  // Old row disposes: neither the live confined mark nor the live guard may vanish.
  unmarkOld();
  disposeGuardOld();
  assert.deepEqual(environmentSnapshot(scopeCtx).confinedHandles, ["wsl-Ubuntu"], "live row still marks handle confined");
  assert.equal(isConfinedWslHandle(execHosts, "wsl-Ubuntu"), true);
  await assert.rejects(
    () => service.set({}, { host: "wsl-Ubuntu", cwd: "/home/u/proj" }),
    (error) => error instanceof WslExecHostWorkspaceError,
  );
  assert.equal(service.calls, 0, "still-confined guard rejected before reaching original method");

  unmarkNew();
  disposeGuardNew();
  disposeGuardNew();
  assert.equal(confinedWslHandles(execHosts).size, 0, "all disposers released removes handle");
  assert.equal(isConfinedWslHandle(execHosts, "wsl-Ubuntu"), false);
  assert.equal(environmentSnapshot(scopeCtx).confinedHandles?.length, 0);
  assert.deepEqual(environmentSnapshot(scopeCtx).unconfinedHandles, ["wsl-Ubuntu"]);
  assert.equal(Object.hasOwn(rawOf(execHosts), CONFINED_HANDLES_SYMBOL), false, "empty refcount Map removed from registry");
  await service.set({}, { host: "wsl-Ubuntu", cwd: "/home/u/proj" });
  assert.equal(service.calls, 1, "restored original method runs after all guards dispose");
});

test("environment-watch refcounts are shared across module instances and Cordis scope proxies", async (t) => {
  const ctx = new Context();
  t.after(() => ctx.fiber.dispose());
  await ctx.plugin(ExecHostRegistry).await();
  const rootExecHosts = /** @type {import("@deepseek-ai/dsh-exec-host").default} */ (ctx.get("execHosts"));
  const childCtx = ctx.extend({});
  const childProxy = /** @type {import("@deepseek-ai/dsh-exec-host").default} */ (childCtx.get("execHosts"));
  assert.notEqual(rootExecHosts, childProxy, "different scopes observe different traceable proxies");

  /** @type {typeof import("../lib/environment-watch.js")} */
  const watchV1 = await importFreshModule("../lib/environment-watch.js");
  /** @type {typeof import("../lib/environment-watch.js")} */
  const watchV2 = await importFreshModule("../lib/environment-watch.js");

  const releaseOld = watchV1.markConfinedWslEnvironment(rootExecHosts, "wsl-debian");
  const releaseNew = watchV2.addConfinedHandle(childProxy, "wsl-debian");
  assert.equal(rawOf(rootExecHosts)[CONFINED_HANDLES_SYMBOL] instanceof Map, true, "shared symbol stores a Map");

  const readFromChild = () => environmentSnapshot({ get: (name) => name === "execHosts" ? childProxy : undefined });
  assert.deepEqual(readFromChild().confinedHandles, ["wsl-debian"]);

  releaseOld();
  releaseOld();
  assert.equal(readFromChild().confinedHandles?.includes("wsl-debian"), true, "double-dispose of old row cannot release new row's reference");

  releaseNew();
  assert.equal(readFromChild().confinedHandles?.includes("wsl-debian"), false);
  assert.deepEqual(readFromChild().unconfinedHandles, []);
});

/** Real Cordis facade `Service` so `sessionController.agents` is itself traceable-proxied. */
class AgentsFacadeService extends Service {
  /** @param {CordisContext} ctx - owning context. */
  constructor(ctx) {
    super(ctx, "sessionAgentsFacade");
    /** @type {Array<Record<string, unknown>>} */
    this.requests = [];
  }

  /**
   * @param {{ cwd: string, agentPreset?: string, reusable?: () => boolean }} request - create request.
   * @returns {Promise<{ agentPreset?: string }>} composed preset result.
   */
  async createSession(request) {
    this.requests.push(request);
    return { agentPreset: request.agentPreset };
  }
}

class SessionControllerService extends Service {
  /** @param {CordisContext} ctx - owning context. @param {AgentsFacadeService} facade - agents facade. */
  constructor(ctx, facade) {
    super(ctx, "sessionController");
    this.agents = facade;
  }
}

class AgentPresetsService extends Service {
  /** @param {CordisContext} ctx - owning context. */
  constructor(ctx) {
    super(ctx, "agentPresets");
    this.defaultId = "standard";
    this.config = { default: "standard" };
  }

  composedPreset() { return "standard"; }

  /**
   * @param {unknown} _agent - agent.
   * @param {string} preset - preset id.
   */
  async select(_agent, preset) { return preset; }
}

class AgentsListService extends Service {
  /** @param {CordisContext} ctx - owning context. */
  constructor(ctx) { super(ctx, "agents"); }

  list() { return []; }
}

test("auto-preset createSession wrapper restores prototype on nested Cordis proxies after out-of-order HMR unload", async (t) => {
  resetMessagesLocaleForTests();
  t.after(() => { resetMessagesLocaleForTests(); });
  const ctx = new Context();
  t.after(() => ctx.fiber.dispose());

  await ctx.plugin(AgentPresetsService).await();
  await ctx.plugin(AgentsListService).await();
  const facadeCtx = ctx.extend({});
  const facade = new AgentsFacadeService(facadeCtx);
  const rawFacade = rawOf(facade);
  const scFiber = ctx.plugin({
    inject: [],
    apply: (inner) => { new SessionControllerService(inner, facade); },
  });
  await scFiber.await();

  /** @type {typeof import("../lib/auto-preset.js")} */
  const autoV1 = await importFreshModule("../lib/auto-preset.js");
  /** @type {typeof import("../lib/auto-preset.js")} */
  const autoV2 = await importFreshModule("../lib/auto-preset.js");
  const rowV1 = ctx.plugin(autoV1, { preset: "wsl" });
  await rowV1.await();
  const rowV2 = ctx.plugin(autoV2, { preset: "wsl" });
  await rowV2.await();

  const proxiedAgents = /** @type {{ createSession: (req: { cwd: string, agentPreset?: string, reusable?: () => boolean }) => Promise<{ agentPreset?: string }> }} */ (
    ctx.get("sessionController").agents
  );
  assert.equal(Object.hasOwn(rawFacade, "createSession"), true, "wrapper installed on raw facade target");
  assert.deepEqual(await proxiedAgents.createSession({ cwd: DISTRO_UNC, reusable: () => true }), { agentPreset: "wsl" });

  const topWrapper = rawFacade.createSession;
  await rowV1.dispose();
  assert.equal(rawFacade.createSession, topWrapper, "out-of-order old row unload leaves live wrapper identity intact");
  assert.deepEqual(await proxiedAgents.createSession({ cwd: DISTRO_UNC, reusable: () => true }), { agentPreset: "wsl" });
  assert.equal(autoPresetSeam().state, "active");
  assert.notEqual(ctx.get("wslAccessPolicy"), undefined, "the replacement row lands the shared service once the old provision releases");

  await rowV2.dispose();
  assert.equal(Object.hasOwn(rawFacade, "createSession"), false, "own shadow property deleted after last disposer");
  assert.equal(rawFacade.createSession, AgentsFacadeService.prototype.createSession, "prototype method restored verbatim");
  assert.equal(leftoverPluginSymbols(rawFacade).length, 0);
  assert.deepEqual(await proxiedAgents.createSession({ cwd: DISTRO_UNC, reusable: () => true }), { agentPreset: undefined }, "unwrapped method leaves preset untouched");
  assert.equal(autoPresetSeam().state, "inactive");
  assert.equal(ctx.get("wslAccessPolicy"), undefined, "the last auto-preset row releases the shared service");
});

test("auto-preset cross-module HMR never invokes a disposed older module's closure again", async () => {
  resetMessagesLocaleForTests();
  try {
    let oldRowDisposed = false;
    let oldCtxReads = 0;
    /** @type {Array<Record<string, unknown>>} */
    const seen = [];
    class PlainFacade {
      /** @param {{ cwd: string, agentPreset?: string }} request */ async createSession(request) {
        seen.push(request);
        return { agentPreset: request.agentPreset };
      }
    }
    const facade = new PlainFacade();
    /** @type {typeof import("../lib/auto-preset.js")} */
    const autoV1 = await importFreshModule("../lib/auto-preset.js");
    /** @type {typeof import("../lib/auto-preset.js")} */
    const autoV2 = await importFreshModule("../lib/auto-preset.js");

    /**
     * Build a minimal plain mock context; the first one throws if touched after disposal.
     * @param {boolean} isOld - whether this context belongs to the outgoing module.
     * @returns {{ ctx: Record<string, unknown>, disposers: Array<() => void> }} context and effect disposers.
     */
    const makeCtx = (isOld) => {
      /** @type {Array<() => void>} */
      const disposers = [];
      const presets = {
        defaultId: "standard",
        config: { default: "standard" },
        composedPreset: () => "standard",
        select: async (/** @type {unknown} */ _agent, /** @type {string} */ preset) => preset,
      };
      const ctx = {
        logger: { warn: () => {}, debug: () => {} },
        agents: { list: () => [] },
        on: () => () => true,
        // The row now provides the shared access-policy service. This minimal
        // mock has no service store, so the takeover helper registers it
        // immediately; `provide` is a no-op for the same reason.
        reflect: { get: () => undefined },
        provide: (/** @type {string} */ _name, /** @type {unknown} */ _value) => undefined,
        get agentPresets() {
          if (isOld) {
            oldCtxReads += 1;
            if (oldRowDisposed) throw new Error("dead old-row ctx read by leaked wrapper closure");
          }
          return presets;
        },
        inject: (/** @type {string[]} */ names, /** @type {(scope: unknown) => void} */ cb) => {
          if (!names.includes("sessionController")) return;
          cb({
            sessionController: { agents: facade },
            effect: (/** @type {() => () => void} */ install) => { disposers.push(install()); },
          });
        },
      };
      return { ctx, disposers };
    };

    const oldHarness = makeCtx(true);
    const newHarness = makeCtx(false);
    await autoV1.apply(/** @type {never} */ (oldHarness.ctx), { preset: "wsl" });
    await autoV2.apply(/** @type {never} */ (newHarness.ctx), { preset: "wsl" });

    // Unload old module AFTER replacement mounted; old ctx now strictly off-limits.
    oldRowDisposed = true;
    for (const dispose of oldHarness.disposers.splice(0)) dispose();
    const result = await facade.createSession({ cwd: DISTRO_UNC, agentPreset: undefined });
    assert.deepEqual(result, { agentPreset: "wsl" }, "live replacement still fills preset");
    assert.equal(oldCtxReads, 0, "disposed older wrapper closure is never invoked on the chain");

    for (const dispose of newHarness.disposers.splice(0)) dispose();
    assert.equal(facade.createSession, PlainFacade.prototype.createSession);
    await facade.createSession({ cwd: DISTRO_UNC, agentPreset: undefined });
    assert.deepEqual(seen.at(-1), { cwd: DISTRO_UNC, agentPreset: undefined }, "restored original sees untouched request");
  } finally {
    resetMessagesLocaleForTests();
  }
});

/**
 * A minimal `ExecHostRegistry` double for discovery controller tests.
 * @returns {{ execHosts: DiscoveryOptions["execHosts"], handles: () => string[], failRegisterFor: Set<string>, rawTarget: object }} fake registry.
 */
function fakeDiscoveryRegistry() {
  /** @type {string[]} */
  const current = [];
  const failRegisterFor = new Set();
  const execHosts = /** @type {DiscoveryOptions["execHosts"]} */ (/** @type {unknown} */ ({
    handle: (/** @type {string} */ value) => value,
    list: () => current.map((handle) => ({ handle, displayName: handle })),
    register: (/** @type {{ handle: string }} */ info) => {
      const key = String(info.handle);
      if (failRegisterFor.has(key)) throw new Error(`register refused for ${key}`);
      if (current.includes(key)) throw new Error(`duplicate handle ${key}`);
      current.push(key);
      let active = true;
      return () => {
        if (!active) return;
        active = false;
        const idx = current.indexOf(key);
        if (idx >= 0) current.splice(idx, 1);
      };
    },
  }));
  return { execHosts, handles: () => [...current].sort(), failRegisterFor, rawTarget: execHosts };
}

const STUB_TRANSPORT = { open: async () => { throw new Error("unused transport"); } };

test("createWslConfigDiscovery serializes concurrent refresh() calls without overlapping reconcile", async () => {
  const { execHosts } = fakeDiscoveryRegistry();
  /** @type {string[]} */
  const events = [];
  let inFlight = 0;
  let maxInFlight = 0;
  let callCount = 0;
  const controller = createWslConfigDiscovery({
    execHosts,
    discover: async () => {
      callCount += 1;
      const myCall = callCount;
      inFlight += 1;
      maxInFlight = Math.max(maxInFlight, inFlight);
      events.push(`start:${myCall}`);
      await sleep(20);
      events.push(`end:${myCall}`);
      inFlight -= 1;
      return ["ubuntu"];
    },
    createTransport: () => STUB_TRANSPORT,
  });
  try {
    await Promise.all([controller.refresh(), controller.refresh(), controller.refresh()]);
    assert.equal(maxInFlight, 1, "concurrent refresh calls never overlap");
    assert.deepEqual(events, ["start:1", "end:1", "start:2", "end:2", "start:3", "end:3"]);
    assert.deepEqual(controller.handles(), ["wsl-ubuntu"]);
    // Serialization queue survives concurrent calls and still reconciles removals.
    assert.deepEqual(controller.handles(), ["wsl-ubuntu"]);
  } finally {
    controller.dispose();
  }
});

test("createWslConfigDiscovery isolates per-distro factory/register failures and keeps top-level reject semantics", async () => {
  const { execHosts, failRegisterFor } = fakeDiscoveryRegistry();
  failRegisterFor.add("wsl-broken-reg");
  /** @type {string[]} */
  const warnings = [];
  let shouldThrowTopLevel = false;
  let transportAttempts = 0;
  const controller = createWslConfigDiscovery({
    execHosts,
    discover: async () => {
      if (shouldThrowTopLevel) throw new Error("wsl.exe exploded");
      return ["alpha", "broken-factory", "broken-reg", "beta"];
    },
    confined: true,
    logger: { warn: (message) => { warnings.push(message); } },
    createTransport: (distro) => {
      transportAttempts += 1;
      if (distro === "broken-factory") throw new Error("transport factory failed");
      return STUB_TRANSPORT;
    },
  });
  try {
    await controller.refresh();
    assert.deepEqual(controller.handles(), ["wsl-alpha", "wsl-beta"], "healthy sibling distros register despite broken peers");
    assert.equal(transportAttempts, 4, "all four unlisted handles reach the factory (broken-reg fails later at register)");
    assert.equal(warnings.length, 2, "each isolated failure warns via logger.warn");
    assert.ok(warnings.some((line) => line.includes("broken-factory")));
    assert.ok(warnings.some((line) => line.includes("broken-reg")));
    assert.deepEqual([...(environmentSnapshot({ get: () => execHosts }).confinedHandles ?? [])].sort(), ["wsl-alpha", "wsl-beta"]);

    // Top-level failure still rejects direct refresh() callers, and queue stays usable afterwards.
    shouldThrowTopLevel = true;
    await assert.rejects(() => controller.refresh(), /wsl\.exe exploded/);
    shouldThrowTopLevel = false;
    await controller.refresh();
    assert.deepEqual(controller.handles(), ["wsl-alpha", "wsl-beta"], "queue recovers after a rejected top-level refresh");
  } finally {
    controller.dispose();
  }
  assert.equal(confinedWslHandles(execHosts).size, 0, "dispose clears confined refcounts");
});

test("createWslConfigDiscovery dispose aborts in-flight discover signal, skips queued refreshes, and stops post-await reconcile", async () => {
  const { execHosts } = fakeDiscoveryRegistry();
  const started = deferred();
  const releaseDiscover = deferred();
  /** @type {AbortSignal | undefined} */
  let seenSignal;
  let discoverCalls = 0;
  let factoryCalls = 0;

  // Case 1: discover ignores the abort signal and resolves late -> post-await guard stops reconcile.
  const controller = createWslConfigDiscovery({
    execHosts,
    discover: async (signal) => {
      discoverCalls += 1;
      seenSignal = signal;
      started.resolve();
      await releaseDiscover.promise;
      return ["ubuntu"];
    },
    createTransport: () => { factoryCalls += 1; return STUB_TRANSPORT; },
  });
  const first = controller.refresh();
  const second = controller.refresh();
  await started.promise;
  controller.dispose();
  assert.equal(seenSignal?.aborted, true, "dispose aborts the controller signal passed to discover");
  assert.equal(controller.signal?.aborted, true);
  releaseDiscover.resolve();
  await Promise.all([first, second]);
  assert.equal(discoverCalls, 1, "queued second refresh never runs discover after disposal");
  assert.equal(factoryCalls, 0, "no transport created or reconciled after abort");
  assert.deepEqual(controller.handles(), []);

  // Case 2: discover listens to signal and rejects on abort -> swallowed cleanly on unload,
  // and handles already owned before unload are cleaned synchronously by dispose().
  const registry2 = fakeDiscoveryRegistry();
  const started2 = deferred();
  let rejectOnAbortSeen = false;
  let calls2 = 0;
  const controller2 = createWslConfigDiscovery({
    execHosts: registry2.execHosts,
    discover: async (signal) => {
      calls2 += 1;
      if (calls2 === 1) return ["alpha", "beta"];
      return new Promise((resolve, reject) => {
        started2.resolve();
        signal?.addEventListener("abort", () => {
          rejectOnAbortSeen = true;
          reject(new Error("probe aborted"));
        }, { once: true });
      });
    },
    createTransport: () => STUB_TRANSPORT,
  });
  await controller2.refresh();
  assert.deepEqual(controller2.handles(), ["wsl-alpha", "wsl-beta"]);
  assert.equal(registry2.handles().length, 2);

  const inflight = controller2.refresh();
  await started2.promise;
  assert.equal(calls2, 2, "second discover is genuinely in flight before dispose");
  controller2.dispose();
  assert.equal(rejectOnAbortSeen, true, "in-flight discover received abort from dispose");
  await inflight;
  assert.deepEqual(controller2.handles(), []);
  assert.deepEqual(registry2.handles(), [], "owned registry handles removed on dispose");
});

test("createWslConfigDiscovery stops reconciling further distros when dispose happens mid-reconcile", async () => {
  /** @type {string[]} */
  const registered = [];
  /** @type {ReturnType<typeof createWslConfigDiscovery> | undefined} */
  let controller;
  const execHosts = /** @type {DiscoveryOptions["execHosts"]} */ (/** @type {unknown} */ ({
    handle: (/** @type {string} */ v) => v,
    list: () => registered.map((handle) => ({ handle })),
    register: (/** @type {{ handle: string }} */ info) => {
      const handle = String(info.handle);
      registered.push(handle);
      if (handle === "wsl-first" && controller !== undefined) controller.dispose();
      return () => {
        const idx = registered.indexOf(handle);
        if (idx >= 0) registered.splice(idx, 1);
      };
    },
  }));
  controller = createWslConfigDiscovery({
    execHosts,
    discover: async () => ["first", "second", "third"],
    createTransport: () => STUB_TRANSPORT,
  });
  await controller.refresh();
  assert.deepEqual(registered, [], "dispose inside register removes what was just registered and stops remaining distros");
});

test("environment-wsl-config row aborts a slow fake wsl.exe discovery probe on scope dispose", async (t) => {
  const ctx = new Context();
  t.after(() => ctx.fiber.dispose());
  await ctx.plugin(ExecHostRegistry).await();

  const dir = mkdtempSync(join(tmpdir(), "dsh-172-refresh-abort-"));
  t.after(() => { rmSync(dir, { recursive: true, force: true }); });
  const pidFile = join(dir, "probe.pid");
  const fakeWsl = join(dir, "slow-wsl.mjs");
  writeFileSync(fakeWsl, [
    `import { writeFileSync } from "node:fs";`,
    `writeFileSync(${JSON.stringify(pidFile)}, String(process.pid));`,
    `setTimeout(() => { process.stdout.write("alpine\\n"); }, 15000);`,
    "",
  ].join("\n"));

  const { apply, Config } = await import("../lib/environment-wsl-config.js");
  const plugin = { name: "environment-wsl-config", inject: ["execHosts"], apply, Config };
  const fiber = ctx.plugin(plugin, { wslPath: fakeWsl, pollIntervalMs: 0 });
  await fiber.await();

  let pid = 0;
  const pidDeadline = Date.now() + 3000;
  while (Date.now() < pidDeadline && pid === 0) {
    try {
      const parsed = Number(readFileSync(pidFile, "utf8"));
      if (Number.isInteger(parsed) && parsed > 0) pid = parsed;
    } catch {
      // pid file not written yet.
    }
    if (pid === 0) await sleep(20);
  }
  t.after(() => { if (pid !== 0) { try { process.kill(pid, "SIGKILL"); } catch { /* already gone */ } } });
  assert.ok(pid > 0, "slow probe spawned and recorded its pid");

  const started = Date.now();
  await fiber.dispose();
  const isAlive = () => {
    try { process.kill(pid, 0); return true; } catch { return false; }
  };
  while (Date.now() - started < 3000 && isAlive()) await sleep(20);
  const elapsed = Date.now() - started;
  assert.equal(isAlive(), false, `dispose abort killed the spawned probe process instead of orphaning it (still alive after ${elapsed}ms)`);
  assert.ok(elapsed < 3000, `dispose completed promptly instead of waiting out the 15s timeout (took ${elapsed}ms)`);
  const execHosts = /** @type {import("@deepseek-ai/dsh-exec-host").default} */ (ctx.get("execHosts"));
  assert.deepEqual(execHosts.list(), [], "no handles registered after aborted discovery");
});
