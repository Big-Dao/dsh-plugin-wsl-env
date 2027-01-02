/**
 * Tests for the two-world WSL PTC runtime wrapper: target resolution, root
 * method routing, per-distro runtime lifecycle, the isolated distro seams
 * (`sandbox.confine`, `subprocess.spawn`), and a live end-to-end run of the
 * upstream worker bundle through the real launcher (and `bwrap` when present).
 *
 *   node --test test/ptc-runtime-wsl.test.mjs
 */
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import WslPtcRuntimeRow, {
  Config,
  apply,
  name,
  ptcCacheReadonlySubpaths,
  resolveWslPtcTarget,
  translatePtcAdditionalWritableRoots,
} from "../lib/ptc-runtime-wsl.js";
import { isWslPtcRuntimeActive, spawnWslPtcBridgeProcess } from "../lib/ptc-wsl-bridge.js";
import { WSL_PTC_LAUNCHER_SOURCE } from "../lib/ptc-wsl-launcher.js";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const UNC = "\\\\wsl.localhost\\Ubuntu\\home\\u\\proj";
const UNC_OTHER = "\\\\wsl.localhost\\Debian\\home\\u\\proj";

/** Build a config with every default the loader would apply. */
function config(/** @type {Record<string, unknown>} */ extra = {}) {
  return /** @type {any} */ ({
    enabled: true,
    wslPath: "wsl.exe",
    nodePath: "node",
    bootstrapNode: true,
    nodeSource: "https://nodejs.org/dist",
    ptcBootstrapPath: "",
    remoteWorkspaceStore: "",
    ...extra,
  });
}

/** Create a Layer B placeholder workspace; returns store/placeholder paths. */
function placeholderWorkspace(/** @type {string} */ host, /** @type {string} */ cwd) {
  const root = mkdtempSync(join(tmpdir(), "dsh-ptc-wsl-"));
  const store = join(root, "store");
  const placeholder = join(store, "0123456789abcdef", "project");
  mkdirSync(placeholder, { recursive: true });
  writeFileSync(join(store, "0123456789abcdef.json"), JSON.stringify({ host, cwd, directory: "project" }));
  return { root, store, placeholder };
}

/** A minimal Cordis-shaped context with an `inject` that fires immediately. */
function fakeCtx(/** @type {Record<string, unknown>} */ services, /** @type {{ isolated?: any }} */ options = {}) {
  /** @type {Array<() => unknown>} */
  const effects = [];
  /** @type {Array<[string, unknown]>} */
  const emitted = [];
  /** @type {string[]} */
  const warnings = [];
  const ctx = /** @type {any} */ ({
    effects,
    emitted,
    warnings,
    logger: { warn: (/** @type {string} */ message) => warnings.push(message) },
    get: (/** @type {string} */ key) => services[key],
    inject: (/** @type {string[]} */ _deps, /** @type {(scope: unknown) => void} */ callback) => callback(ctx),
    effect: (/** @type {() => () => unknown} */ factory) => effects.push(factory()),
    emit: (/** @type {string} */ event, /** @type {unknown} */ payload) => emitted.push([event, payload]),
    isolate: () => options.isolated,
  });
  return ctx;
}

/** A fake root `ptcRuntime` service that records its calls. */
function fakeRootRuntime(/** @type {Record<string, unknown>} */ cfg = {}) {
  /** @type {string[]} */
  const calls = [];
  const runtime = /** @type {any} */ ({
    calls,
    config: cfg,
    resolve(/** @type {Record<string, unknown>} */ request) {
      calls.push("root.resolve");
      return { ...request };
    },
    async run(/** @type {Record<string, unknown>} */ spec) {
      calls.push("root.run");
      return { root: true, cwd: spec?.cwd };
    },
    async release() {
      calls.push("root.release");
    },
    registerEnvironmentInitializer(/** @type {string} */ program) {
      calls.push(`root.init:${program}`);
      return async () => {
        calls.push(`root.init.cleanup:${program}`);
      };
    },
  });
  return runtime;
}

/** The seams every routing test shares: no real WSL, one fake runtime per distro. */
function routingSeams(/** @type {{ created: any[], runs: any[], fail?: { count: number } }} */ log) {
  return /** @type {any} */ ({
    resolveProcessPath: () => "/host/process.js",
    ensureNode: async () => "/usr/bin/node",
    stageProcess: async () => "/home/u/.cache/dsh-wsl/ptc/process/p/process.js",
    stageLauncher: async () => "/home/u/.cache/dsh-wsl/ptc/launcher/l/launcher.mjs",
    createDistroRuntime: async (/** @type {any} */ options) => {
      if (log.fail !== undefined && log.fail.count > 0) {
        log.fail.count -= 1;
        throw new Error("distro runtime failed to start");
      }
      log.created.push(options);
      /** @type {string[]} */
      const inits = [];
      let disposed = false;
      const runtime = {
        inits,
        resolve: (/** @type {unknown} */ request) => request,
        run: async (/** @type {any} */ spec) => {
          log.runs.push({ spec, call: options.activeCall.getStore() });
          return { distro: options.distro, cwd: spec.cwd };
        },
        release: async (/** @type {unknown} */ owner) => {
          inits.push(`release:${String(owner)}`);
        },
        registerEnvironmentInitializer: (/** @type {string} */ program) => {
          inits.push(`init:${program}`);
          return async () => {
            inits.push(`cleanup:${program}`);
          };
        },
      };
      return {
        runtime,
        dispose: async () => {
          disposed = true;
          inits.push(`disposed:${String(disposed)}`);
        },
      };
    },
  });
}

test("module identity and config defaults", () => {
  assert.equal(name, "ptc-runtime-wsl");
  const parsed = Config({});
  assert.equal(parsed.enabled, true);
  assert.equal(parsed.nodePath, "node");
  assert.equal(parsed.bootstrapNode, true);
  assert.equal(parsed.ptcBootstrapPath, "");
  assert.equal(typeof WslPtcRuntimeRow.Config, "function");
});

test("translatePtcAdditionalWritableRoots keeps same-distro grants and drops everything else", () => {
  const { root, store, placeholder } = placeholderWorkspace("wsl-ubuntu", "/home/u/project");
  try {
    const resolveHost = (/** @type {string} */ hostId) => (hostId === "wsl-ubuntu" ? "Ubuntu" : "Other");
    assert.equal(translatePtcAdditionalWritableRoots(undefined, "Ubuntu", store, resolveHost), undefined);
    assert.deepEqual(
      translatePtcAdditionalWritableRoots(
        ["/var/data/", UNC, UNC_OTHER, "C:\\Windows", "", /** @type {any} */ (7)],
        "ubuntu",
        store,
        resolveHost,
      ),
      ["/var/data", "/home/u/proj"],
    );
    if (process.platform === "win32") {
      // Placeholders are Windows paths: on a POSIX host they read as Linux paths.
      assert.deepEqual(translatePtcAdditionalWritableRoots([placeholder], "ubuntu", store, resolveHost), ["/home/u/project"]);
      assert.deepEqual(translatePtcAdditionalWritableRoots([placeholder], "Debian", store, resolveHost), []);
      assert.deepEqual(translatePtcAdditionalWritableRoots([join(store, "ffffffffffffffff", "x")], "Ubuntu", store, resolveHost), []);
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("ptcCacheReadonlySubpaths re-binds the owned caches only when a writable bind covers them", () => {
  const plugin = [
    "/home/u/.cache/dsh-wsl/ptc/process/abc/process.js",
    "/home/u/.cache/dsh-wsl/ptc/launcher/def/launcher.mjs",
    "/home/u/.cache/dsh-wsl/environment/node/bin/node",
    undefined,
    "/usr/bin/node",
  ];
  assert.deepEqual(
    ptcCacheReadonlySubpaths({ workspaceRoot: "/home/u/proj", writableRoots: ["/home/u"], pluginPaths: plugin }).sort(),
    ["/home/u/.cache/dsh-wsl/environment", "/home/u/.cache/dsh-wsl/ptc"],
  );
  assert.deepEqual(
    ptcCacheReadonlySubpaths({ workspaceRoot: "/home/u/proj", writableRoots: [], pluginPaths: plugin }),
    [],
    "a workspace beside the cache never touches it",
  );
  assert.deepEqual(
    ptcCacheReadonlySubpaths({ workspaceRoot: "/home/u", writableRoots: [], pluginPaths: ["/home/u/.cache/dsh-wsl/ptc/p/x.js"] }),
    ["/home/u/.cache/dsh-wsl/ptc"],
    "only the caches the plugin actually uses are protected",
  );
  assert.deepEqual(ptcCacheReadonlySubpaths({ workspaceRoot: "C:\\x", writableRoots: ["relative"], pluginPaths: plugin }), []);
});

test("resolveWslPtcTarget classifies Layer A, Layer B, local and foreign workspaces", () => {
  const { root, store, placeholder } = placeholderWorkspace("wsl-ubuntu", "/home/u/project");
  try {
    const ctx = fakeCtx({});
    const cfg = config({ remoteWorkspaceStore: store });
    assert.deepEqual(resolveWslPtcTarget(ctx, cfg, { cwd: UNC }), {
      kind: "layer-a",
      distro: "Ubuntu",
      linuxCwd: "/home/u/proj",
      linuxWorkspaceRoot: "/home/u/proj",
    });
    assert.deepEqual(
      resolveWslPtcTarget(ctx, cfg, { cwd: `${UNC}\\src`, sandboxPolicy: { mode: "workspace-write", workspaceRoot: UNC } }),
      { kind: "layer-a", distro: "Ubuntu", linuxCwd: "/home/u/proj/src", linuxWorkspaceRoot: "/home/u/proj" },
    );
    assert.equal(resolveWslPtcTarget(ctx, cfg, { cwd: UNC, sandboxPolicy: { workspaceRoot: UNC_OTHER } }), undefined, "mixed distros fail closed");
    assert.deepEqual(resolveWslPtcTarget(ctx, cfg, { cwd: placeholder }), {
      kind: "layer-b",
      distro: "ubuntu",
      linuxCwd: "/home/u/project",
      linuxWorkspaceRoot: "/home/u/project",
    });
    assert.equal(resolveWslPtcTarget(ctx, cfg, { cwd: "C:\\Users\\me\\proj" }), undefined);
    assert.equal(resolveWslPtcTarget(ctx, cfg, {}), undefined);
    assert.equal(resolveWslPtcTarget(ctx, config({ remoteWorkspaceStore: "" }), { cwd: placeholder }), undefined, "no store, no Layer B");

    const policyCtx = fakeCtx({ wslEnvironmentPolicy: { remoteWorkspaceStore: store } });
    assert.equal(resolveWslPtcTarget(policyCtx, config(), { cwd: placeholder })?.kind, "layer-b", "the live policy store wins over the row default");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("resolveWslPtcTarget refuses non-WSL hosts and unreadable markers", () => {
  const ssh = placeholderWorkspace("ssh-prod", "/srv/app");
  const broken = mkdtempSync(join(tmpdir(), "dsh-ptc-wsl-broken-"));
  try {
    assert.equal(resolveWslPtcTarget(fakeCtx({}), config({ remoteWorkspaceStore: ssh.store }), { cwd: ssh.placeholder }), undefined);
    const store = join(broken, "store");
    const dir = join(store, "0123456789abcdef", "project");
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(store, "0123456789abcdef.json"), "{ not json");
    assert.equal(resolveWslPtcTarget(fakeCtx({}), config({ remoteWorkspaceStore: store }), { cwd: dir }), undefined);
  } finally {
    rmSync(ssh.root, { recursive: true, force: true });
    rmSync(broken, { recursive: true, force: true });
  }
});

test("resolveWslPtcTarget follows the live Session host binding, including worktree moves", () => {
  const { root, store, placeholder } = placeholderWorkspace("wsl-ubuntu", "/home/u/project");
  try {
    /** @type {any} */
    let host = { id: "wsl-ubuntu", cwd: "/home/u/project/.agents/worktrees/feat" };
    const ctx = fakeCtx({
      sessions: { get: (/** @type {string} */ id) => (id === "s1" ? { id } : undefined) },
      workingDirectory: { host: () => host },
    });
    const cfg = config({ remoteWorkspaceStore: store });
    const request = { cwd: placeholder, sandboxPolicy: { sessionId: "s1", workspaceRoot: placeholder } };
    assert.deepEqual(resolveWslPtcTarget(ctx, cfg, request), {
      kind: "layer-b",
      distro: "ubuntu",
      linuxCwd: "/home/u/project/.agents/worktrees/feat",
      linuxWorkspaceRoot: "/home/u/project",
    });
    host = { id: "ssh-prod", cwd: "/srv" };
    assert.equal(resolveWslPtcTarget(ctx, cfg, request), undefined, "a non-WSL binding is never routed into a distro");
    host = { id: "wsl-ubuntu" };
    assert.equal(resolveWslPtcTarget(ctx, cfg, { cwd: "C:\\local", sandboxPolicy: { sessionId: "s1" } }), undefined, "no mapped path and no host cwd");
    host = undefined;
    assert.equal(resolveWslPtcTarget(ctx, cfg, request)?.linuxCwd, "/home/u/project", "no binding falls back to the placeholder path");
    assert.equal(resolveWslPtcTarget(ctx, cfg, { cwd: placeholder, sandboxPolicy: { sessionId: "missing" } })?.kind, "layer-b");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("apply is inert when disabled, without injection, without a service, or without a worker bundle", () => {
  const root = fakeRootRuntime();
  apply(fakeCtx({ ptcRuntime: root }), config({ enabled: false }));
  apply(/** @type {any} */ ({ get: () => root }), config());
  const noService = fakeCtx({});
  apply(noService, config(), { resolveProcessPath: () => "/x" });
  assert.equal(noService.effects.length, 0);

  const unresolved = fakeCtx({ ptcRuntime: root });
  apply(unresolved, config(), {
    resolveProcessPath: () => {
      throw new Error("not installed");
    },
  });
  assert.equal(isWslPtcRuntimeActive(unresolved), false, "a missing bundle keeps run_code fail-closed");
  assert.match(unresolved.warnings.join("\n"), /staying inactive[^]*not installed/u);
  assert.equal(unresolved.effects.length, 0);
  assert.equal(typeof root.run, "function");
});

test("run routes WSL targets to a per-distro runtime with translated policy and passes others through", async () => {
  const log = { created: /** @type {any[]} */ ([]), runs: /** @type {any[]} */ ([]) };
  const rootRuntime = fakeRootRuntime({ timeoutMs: 5000, maxOutputBytes: 1024, disableNodeApi: true, junk: "ignored", stopGraceMs: "nan" });
  const ctx = fakeCtx({
    ptcRuntime: rootRuntime,
    wslEnvironmentPolicy: { wslPath: "wsl.exe", nodePath: "/opt/node", bootstrapNode: false, nodeSource: "https://mirror.example/dist" },
  });
  apply(ctx, config({ ptcBootstrapPath: "/custom/process.js" }), routingSeams(log));
  assert.equal(isWslPtcRuntimeActive(ctx), true);

  const local = await rootRuntime.run({ cwd: "C:\\Users\\me\\proj" });
  assert.deepEqual(local, { root: true, cwd: "C:\\Users\\me\\proj" });
  assert.equal(log.created.length, 0);

  const spec = {
    cwd: `${UNC}\\src`,
    sandboxPolicy: {
      mode: "workspace-write",
      workspaceRoot: UNC,
      additionalWritableRoots: ["/var/data", UNC_OTHER, "C:\\drive"],
    },
  };
  assert.deepEqual(rootRuntime.resolve(spec), spec, "resolve returns the upstream spec unchanged");
  const first = await rootRuntime.run(spec);
  assert.deepEqual(first, { distro: "Ubuntu", cwd: "/home/u/proj/src" });
  const second = await rootRuntime.run({ cwd: UNC, sandboxPolicy: { mode: "read-only", workspaceRoot: UNC } });
  assert.deepEqual(second, { distro: "Ubuntu", cwd: "/home/u/proj" });
  assert.equal(log.created.length, 1, "one runtime per distro, reused");

  const created = log.created[0];
  assert.equal(created.distro, "Ubuntu");
  assert.equal(created.kind, "layer-a");
  assert.equal(created.linuxNodePath, "/usr/bin/node");
  assert.deepEqual(created.inheritedConfig, { timeoutMs: 5000, maxOutputBytes: 1024, disableNodeApi: true });
  assert.equal(created.envPolicy.nodePath, "/opt/node");
  assert.equal(created.envPolicy.bootstrapNode, false);
  assert.equal(created.envPolicy.nodeSource, "https://mirror.example/dist");

  const translated = log.runs[0].spec;
  assert.equal(translated.cwd, "/home/u/proj/src");
  assert.equal(translated.sandboxPolicy.workspaceRoot, "/home/u/proj");
  assert.deepEqual(translated.sandboxPolicy.additionalWritableRoots, ["/var/data"]);
  assert.equal(translated.sandboxPolicy.mode, "workspace-write");
  assert.equal(log.runs[0].call.target.distro, "Ubuntu", "the active call is visible to the distro seams");
  assert.equal(log.runs[0].call.sandboxPolicy.workspaceRoot, "/home/u/proj");
  assert.equal(log.runs[1].spec.sandboxPolicy.additionalWritableRoots, undefined);

  const noPolicy = await rootRuntime.run({ cwd: UNC });
  assert.deepEqual(noPolicy, { distro: "Ubuntu", cwd: "/home/u/proj" });
  assert.equal(log.runs[2].spec.sandboxPolicy, undefined);
  assert.equal(log.runs[2].call.sandboxPolicy, undefined);
  assert.deepEqual(await rootRuntime.run(undefined), { root: true, cwd: undefined }, "a malformed spec is left to the root runtime");

  const other = await rootRuntime.run({ cwd: UNC_OTHER });
  assert.deepEqual(other, { distro: "Debian", cwd: "/home/u/proj" });
  assert.equal(log.created.length, 2, "a second distro gets its own runtime");
});

test("a runtime that fails to start is not cached and the failure reaches the caller", async () => {
  const log = { created: /** @type {any[]} */ ([]), runs: /** @type {any[]} */ ([]), fail: { count: 1 } };
  const rootRuntime = fakeRootRuntime();
  apply(fakeCtx({ ptcRuntime: rootRuntime }), config(), routingSeams(log));
  await assert.rejects(rootRuntime.run({ cwd: UNC }), /distro runtime failed to start/u);
  const retry = await rootRuntime.run({ cwd: UNC });
  assert.deepEqual(retry, { distro: "Ubuntu", cwd: "/home/u/proj" });
  assert.equal(log.created.length, 1);
});

test("release and environment initializers fan out to every distro runtime", async () => {
  const log = { created: /** @type {any[]} */ ([]), runs: /** @type {any[]} */ ([]) };
  const rootRuntime = fakeRootRuntime();
  const ctx = fakeCtx({ ptcRuntime: rootRuntime });
  apply(ctx, config(), routingSeams(log));

  const early = rootRuntime.registerEnvironmentInitializer("globalThis.early = 1");
  assert.equal(typeof early, "function");
  await rootRuntime.run({ cwd: UNC });
  const lateCleanup = rootRuntime.registerEnvironmentInitializer("globalThis.late = 2");
  await new Promise((resolve) => setImmediate(resolve));

  const owner = { id: "owner" };
  await rootRuntime.release(owner);
  assert.ok(rootRuntime.calls.includes("root.release"));
  assert.ok(rootRuntime.calls.includes("root.init:globalThis.early = 1"));
  assert.ok(rootRuntime.calls.includes("root.init:globalThis.late = 2"));

  await lateCleanup();
  assert.ok(rootRuntime.calls.includes("root.init.cleanup:globalThis.late = 2"));
  await early();
  assert.ok(rootRuntime.calls.includes("root.init.cleanup:globalThis.early = 1"));
});

test("a failing root release still reaches the distro runtimes and then throws", async () => {
  const log = { created: /** @type {any[]} */ ([]), runs: /** @type {any[]} */ ([]) };
  const rootRuntime = fakeRootRuntime();
  rootRuntime.release = async () => {
    throw new Error("root release failed");
  };
  apply(fakeCtx({ ptcRuntime: rootRuntime }), config(), routingSeams(log));
  await rootRuntime.run({ cwd: UNC });
  await assert.rejects(rootRuntime.release({}), /root release failed/u);
});

test("disposing the row restores the root service, clears the marker and disposes distro runtimes", async () => {
  const log = { created: /** @type {any[]} */ ([]), runs: /** @type {any[]} */ ([]) };
  const rootRuntime = fakeRootRuntime();
  const originalRun = rootRuntime.run;
  const ctx = fakeCtx({ ptcRuntime: rootRuntime });
  apply(ctx, config(), routingSeams(log));
  assert.notEqual(rootRuntime.run, originalRun);
  await rootRuntime.run({ cwd: UNC });
  assert.equal(isWslPtcRuntimeActive(ctx), true);
  const dispose = /** @type {() => Promise<void>} */ (/** @type {unknown} */ (ctx.effects[0]));
  await dispose();
  assert.equal(rootRuntime.run, originalRun, "the facade method is restored");
  assert.equal(isWslPtcRuntimeActive(ctx), false);
  assert.deepEqual(await rootRuntime.run({ cwd: UNC }), { root: true, cwd: UNC }, "after disposal everything runs on the root runtime");
});

test("two stacked rows keep the marker and the wrapper until the last one is disposed", async () => {
  const log = { created: /** @type {any[]} */ ([]), runs: /** @type {any[]} */ ([]) };
  const rootRuntime = fakeRootRuntime();
  const ctx = fakeCtx({ ptcRuntime: rootRuntime });
  apply(ctx, config(), routingSeams(log));
  apply(ctx, config(), routingSeams(log));
  const [firstDispose, secondDispose] = /** @type {Array<() => Promise<void>>} */ (/** @type {unknown} */ (ctx.effects));
  await firstDispose?.();
  assert.equal(isWslPtcRuntimeActive(ctx), true, "an HMR replacement keeps run_code available");
  assert.deepEqual(await rootRuntime.run({ cwd: UNC }), { distro: "Ubuntu", cwd: "/home/u/proj" });
  await secondDispose?.();
  assert.equal(isWslPtcRuntimeActive(ctx), false);
});

/**
 * The isolated-distro wiring: a fake `NodePtcRuntime` constructor receives the
 * provided `fs`, `sandbox` and `subprocess` seams so each can be driven directly.
 */
function isolatedHarness(
  /** @type {Record<string, unknown>} */ policy,
  /** @type {Record<string, unknown>} */ seamOverrides = {},
  /** Which mount primitives the fake context exposes: Cordis 4.3.1-alpha.3 ships `use` with deprecated `plugin`. */
  mountMethods = ["use"],
) {
  /** @type {Record<string, any>} */
  const provided = {};
  /** @type {Array<{ plugin: unknown, config: any, method: string }>} */
  const used = [];
  /** @type {Array<[string, (event: any) => void]>} */
  const handlers = [];
  let disposedFiber = 0;
  /** @type {unknown} */
  let distroService = { id: "distro-runtime", resolve: (/** @type {unknown} */ r) => r, run: async () => "distro", release: async () => {}, registerEnvironmentInitializer: () => async () => {} };
  const distroCtx = /** @type {any} */ ({
    isolate: () => distroCtx,
    provide: (/** @type {string} */ key, /** @type {unknown} */ impl) => {
      provided[key] = impl;
    },
    ...Object.fromEntries(mountMethods.map((method) => [method, (/** @type {unknown} */ plugin, /** @type {unknown} */ pluginConfig) => {
      used.push({ plugin, config: pluginConfig, method });
      return {
        then: (/** @type {(value: unknown) => void} */ resolveFn) => resolveFn(undefined),
        dispose: async () => {
          disposedFiber += 1;
        },
      };
    }])),
    get: (/** @type {string} */ key) => (key === "ptcRuntime" ? distroService : undefined),
    on: (/** @type {string} */ event, /** @type {(event: any) => void} */ handler) => {
      handlers.push([event, handler]);
    },
  });
  class FakeNodePtcRuntime {}
  const rootRuntime = fakeRootRuntime({ timeoutMs: 1000 });
  Object.defineProperty(rootRuntime, "constructor", { value: FakeNodePtcRuntime, configurable: true });
  const ctx = fakeCtx({ ptcRuntime: rootRuntime, wslEnvironmentPolicy: policy }, { isolated: distroCtx });
  /** @type {any[]} */
  const bridgeSpawns = [];
  const probes = /** @type {string[][]} */ ([]);
  apply(ctx, config(), /** @type {any} */ ({
    resolveProcessPath: () => "/host/process.js",
    ensureNode: async () => "/usr/bin/node",
    stageProcess: async () => "/home/u/.cache/dsh-wsl/ptc/process/p/process.js",
    stageLauncher: async () => "/home/u/.cache/dsh-wsl/ptc/launcher/l/launcher.mjs",
    probeRun: async (/** @type {readonly string[]} */ argv) => {
      probes.push([...argv]);
      return "";
    },
    resolveHome: async () => "/home/u",
    spawnBridge: /** @type {any} */ ((/** @type {any} */ options) => {
      bridgeSpawns.push(options);
      return { stdout: null, stderr: null, control: null, done: Promise.resolve({ exitCode: 0, signal: null }), terminate() {}, waitForExit: async () => true };
    }),
    ...seamOverrides,
  }));
  return {
    ctx,
    rootRuntime,
    provided,
    used,
    handlers,
    bridgeSpawns,
    probes,
    FakeNodePtcRuntime,
    setDistroService: (/** @type {unknown} */ value) => {
      distroService = value;
    },
    disposedFibers: () => disposedFiber,
  };
}

test("the isolated distro runtime is built from the staged assets and bridges state-lost events", async () => {
  const h = isolatedHarness({ wslPath: "wsl.exe" });
  await h.rootRuntime.run({ cwd: UNC });
  assert.equal(h.used.length, 1);
  assert.equal(h.used[0]?.plugin, h.FakeNodePtcRuntime);
  assert.deepEqual(h.used[0]?.config, {
    timeoutMs: 1000,
    launch: {
      kind: "node-script",
      executable: "/usr/bin/node",
      bootstrapPath: "/home/u/.cache/dsh-wsl/ptc/process/p/process.js",
    },
  });
  assert.equal(h.provided.fs.processPathFromHostPath("C:\\x"), undefined);
  assert.equal(await h.provided.sandbox.describe(), undefined);

  const stateLost = h.handlers.find(([event]) => event === "ptc-runtime/state-lost");
  assert.ok(stateLost !== undefined);
  const distroService = h.ctx.get("ptcRuntime");
  assert.notEqual(distroService, undefined);
  stateLost[1]({ runtime: { unrelated: true }, owner: { id: "a" } });
  assert.equal(h.ctx.emitted.length, 0, "events of other runtimes are not forwarded");
});

test("the distro runtime mounts through use(), falls back to plugin(), and refuses a context with neither", async () => {
  // Cordis 4.3.1-alpha.3 makes use() primary and keeps plugin() as a deprecated alias.
  const current = isolatedHarness({ wslPath: "wsl.exe" }, {}, ["use", "plugin"]);
  await current.rootRuntime.run({ cwd: UNC });
  assert.equal(current.used[0]?.method, "use");

  const legacy = isolatedHarness({ wslPath: "wsl.exe" }, {}, ["plugin"]);
  await legacy.rootRuntime.run({ cwd: UNC });
  assert.equal(legacy.used[0]?.method, "plugin");

  const bare = isolatedHarness({ wslPath: "wsl.exe" }, {}, []);
  await assert.rejects(bare.rootRuntime.run({ cwd: UNC }), /neither use\(\) nor plugin\(\)/u);
});

test("a distro runtime that never registers is reported and its fiber disposed", async () => {
  const h = isolatedHarness({ wslPath: "wsl.exe" });
  h.setDistroService(undefined);
  await assert.rejects(h.rootRuntime.run({ cwd: UNC }), /did not register for distro "Ubuntu"/u);
  assert.equal(h.disposedFibers(), 1);
});

test("a root service without a constructible class cannot start a distro runtime", async () => {
  const h = isolatedHarness({ wslPath: "wsl.exe" });
  Object.defineProperty(h.rootRuntime, "constructor", { value: undefined, configurable: true });
  await assert.rejects(h.rootRuntime.run({ cwd: UNC }), /no constructible class/u);
});

test("subprocess.spawn forwards the child argv to the bridge and injects the control marker under bwrap", async () => {
  const h = isolatedHarness({ wslPath: "wsl.exe" });
  await h.rootRuntime.run({ cwd: UNC });
  const subprocess = h.provided.subprocess;
  assert.equal(await subprocess.resolveExecutable("node"), "/usr/bin/node");
  subprocess.spawn({ argv: ["node", "process.js", "1024"], cwd: "/home/u/proj", graceMs: 250 });
  subprocess.spawn({ argv: ["bwrap", "--proc", "/proc", "--", "node", "p.js"], cwd: "/home/u/proj" });
  assert.deepEqual(h.bridgeSpawns[0].childArgv, ["node", "process.js", "1024"]);
  assert.equal(h.bridgeSpawns[0].graceMs, 250);
  assert.equal(h.bridgeSpawns[0].distro, "Ubuntu");
  assert.equal(h.bridgeSpawns[0].linuxNodePath, "/usr/bin/node");
  assert.equal(h.bridgeSpawns[0].stagedLauncherPath, "/home/u/.cache/dsh-wsl/ptc/launcher/l/launcher.mjs");
  assert.equal(h.bridgeSpawns[0].linuxCwd, "/home/u/proj");
  assert.deepEqual(
    h.bridgeSpawns[1].childArgv,
    ["bwrap", "--proc", "/proc", "--setenv", "DSH_SUBPROCESS_CONTROL", "pipe", "--", "node", "p.js"],
  );
  assert.equal("graceMs" in h.bridgeSpawns[1], false);
});

test("sandbox.confine refuses danger-full-access and confines other modes through bwrap with the control marker", async () => {
  const dir = mkdtempSync(join(tmpdir(), "dsh-ptc-confine-"));
  try {
    const fakeWsl = join(dir, "wsl-ok.mjs");
    writeFileSync(fakeWsl, "process.exitCode = 0;\n");
    const h = isolatedHarness({ wslPath: fakeWsl, networkIsolation: "none" });
    await h.rootRuntime.run({ cwd: UNC });
    const sandbox = h.provided.sandbox;
    await assert.rejects(
      sandbox.confine(["node", "x.js"], { mode: "danger-full-access", workspaceRoot: "/home/u/proj" }),
      /danger-full-access/u,
    );
    const confined = await sandbox.confine(
      ["node", "x.js"],
      { mode: "workspace-write", workspaceRoot: "/home/u/proj", additionalWritableRoots: ["/var/data"] },
    );
    const sep = confined.argv.indexOf("--");
    assert.ok(sep > 0, "the confined argv keeps the program after the separator");
    assert.deepEqual(confined.argv.slice(sep + 1), ["node", "x.js"]);
    const head = confined.argv.slice(0, sep).join(" ");
    assert.match(head, /--setenv DSH_SUBPROCESS_CONTROL pipe/u);
    assert.match(head, /--unshare-net/u, "network isolation is applied");
    assert.match(head, /--bind \/home\/u\/proj \/home\/u\/proj/u);
    assert.match(head, /--bind \/var\/data \/var\/data/u);
    assert.ok(confined.enforcement !== undefined);

    const readOnly = await sandbox.confine(["node", "x.js"], { mode: "read-only", workspaceRoot: "/home/u/proj" });
    assert.doesNotMatch(readOnly.argv.join(" "), /--bind \/home\/u\/proj/u);
    assert.match(readOnly.argv.join(" "), /DSH_SUBPROCESS_CONTROL pipe/u);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a Layer B danger-full-access run still sits inside the daemon's outer bwrap", async () => {
  const dir = mkdtempSync(join(tmpdir(), "dsh-ptc-outer-"));
  const ws = placeholderWorkspace("wsl-ubuntu", "/home/u/project");
  try {
    const fakeWsl = join(dir, "wsl-ok.mjs");
    writeFileSync(fakeWsl, "process.exitCode = 0;\n");
    /** @param {Record<string, unknown>} policy @param {string} cwd @param {string} workspaceRoot */
    const driveSpawn = async (policy, cwd, workspaceRoot) => {
      const h = isolatedHarness({ wslPath: fakeWsl, ...policy });
      h.setDistroService({
        resolve: (/** @type {unknown} */ request) => request,
        release: async () => {},
        registerEnvironmentInitializer: () => async () => {},
        run: async () => {
          await h.provided.subprocess.resolveExecutable("node");
          h.provided.subprocess.spawn({ argv: ["node", "p.js"], cwd: "/home/u/project" });
          return "ran";
        },
      });
      const spec = { cwd, sandboxPolicy: { mode: "danger-full-access", workspaceRoot } };
      assert.equal(await h.rootRuntime.run(spec), "ran");
      return h.bridgeSpawns[0].childArgv;
    };

    const outer = await driveSpawn({ sandbox: true, sandboxMode: "workspace-write", remoteWorkspaceStore: ws.store }, ws.placeholder, ws.placeholder);
    const sep = outer.indexOf("--");
    assert.deepEqual(outer.slice(sep + 1), ["node", "p.js"], "the worker program follows the outer profile");
    assert.equal(outer[0], "bwrap", "the outer profile is an executable bwrap argv");
    assert.ok(sep > 0, "an outer bwrap profile precedes the worker");
    const profile = outer.slice(0, sep).join(" ");
    assert.match(profile, /--bind \/home\/u \/home\/u/u, "the distro HOME stays writable like the daemon's profile");
    assert.match(profile, /DSH_SUBPROCESS_CONTROL pipe/u);

    const unconfined = await driveSpawn({ sandbox: false, remoteWorkspaceStore: ws.store }, ws.placeholder, ws.placeholder);
    assert.deepEqual(unconfined, ["node", "p.js"], "an unsandboxed environment adds no outer profile");
    const fullAccess = await driveSpawn({ sandbox: true, sandboxMode: "danger-full-access", remoteWorkspaceStore: ws.store }, ws.placeholder, ws.placeholder);
    assert.deepEqual(fullAccess, ["node", "p.js"], "danger-full-access environments add no outer profile");
    const layerA = await driveSpawn({ sandbox: true, sandboxMode: "workspace-write" }, UNC, UNC);
    assert.deepEqual(layerA, ["node", "p.js"], "Layer A has no outer daemon profile to inherit");
  } finally {
    rmSync(dir, { recursive: true, force: true });
    rmSync(ws.root, { recursive: true, force: true });
  }
});

/** Locate the built upstream worker bundle beside this checkout, when present. */
function upstreamProcessBundle() {
  const candidates = [
    process.env.DSH_PTC_PROCESS_JS,
    process.env.DSH_UPSTREAM_DIR === undefined ? undefined : join(process.env.DSH_UPSTREAM_DIR, "packages", "ptc-runtime", "ptc-runtime-node", "lib", "process.js"),
    resolve(ROOT, "..", "..", "deepseek-harness", "packages", "ptc-runtime", "ptc-runtime-node", "lib", "process.js"),
  ];
  return candidates.find((candidate) => candidate !== undefined && existsSync(candidate));
}

const live = process.platform === "win32" || upstreamProcessBundle() === undefined
  ? { skip: "needs a POSIX host and a built upstream ptc-runtime-node bundle" }
  : {};

test("the real upstream worker announces itself over fd 7 through the launcher, bare and under bwrap", live, async () => {
  const bundle = /** @type {string} */ (upstreamProcessBundle());
  const dir = mkdtempSync(join(tmpdir(), "dsh-ptc-live-"));
  try {
    const launcher = join(dir, "launcher.mjs");
    writeFileSync(launcher, WSL_PTC_LAUNCHER_SOURCE);
    const hasBwrap = spawnSync("bwrap", ["--version"], { stdio: "ignore" }).status === 0
      && spawnSync("bwrap", ["--ro-bind", "/", "/", "--", "true"], { stdio: "ignore" }).status === 0;
    const variants = [
      [process.execPath, bundle, "1048576"],
      ...(hasBwrap
        ? [["bwrap", "--ro-bind", "/", "/", "--dev", "/dev", "--proc", "/proc", "--tmpfs", "/tmp", "--unshare-pid", "--die-with-parent", "--", process.execPath, bundle, "1048576"]]
        : []),
    ];
    for (const childArgv of variants) {
      const handle = spawnWslPtcBridgeProcess({
        wslPath: "wsl.exe",
        distro: "",
        linuxCwd: dir,
        linuxNodePath: process.execPath,
        stagedLauncherPath: launcher,
        childArgv,
        graceMs: 300,
        spawnProcess: (_command, args) =>
          /** @type {any} */ (spawn(process.execPath, args.slice(args.indexOf(launcher)), { stdio: ["pipe", "pipe", "pipe"], cwd: dir })),
      });
      let control = "";
      handle.control.on("data", (/** @type {Buffer} */ chunk) => {
        control += chunk.toString();
      });
      await new Promise((resolveWait, rejectWait) => {
        const started = Date.now();
        const timer = setInterval(() => {
          if (control.includes("\"ready\"")) {
            clearInterval(timer);
            resolveWait(undefined);
          } else if (Date.now() - started > 20_000) {
            clearInterval(timer);
            rejectWait(new Error(`worker never announced itself (${childArgv[0]}): ${control}`));
          }
        }, 20);
      });
      handle.terminate();
      const outcome = await handle.done;
      assert.ok(outcome.signal === "SIGTERM" || outcome.exitCode !== null, "the worker stops when terminated");
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
