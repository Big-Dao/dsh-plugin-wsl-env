/**
 * The integration layer of `lib/index.js` — the guard chain and the agent
 * execution path — against the REAL classes with instance-level substitutes
 * for everything that would reach `wsl.exe` or a distro.
 *
 * The module doc in `test/syntax.mjs` used to excuse this file's absence:
 * "they import DSH peers that a bare checkout does not have". That stopped
 * being true when the peers landed in devDependencies (0.4.0) and CI began
 * installing them; the composition layer is also where two real bugs lived
 * (a RES field dropped between units, a composition shadowing upstream
 * rows), so it is exactly where tests pay.
 *
 * What is NOT here: anything that must spawn `wsl.exe`. The agent, the
 * substrate and the confinement are fakes at the seam; the real transport
 * is `test/probe/`'s business.
 *
 *   node test/provider.test.mjs
 */
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import { configureAgentBackend } from "../lib/native-agent.js";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, win32 as pathWin32 } from "node:path";
import { Context } from "@deepseek-ai/cordis";
import { FsError, FsTargetKey } from "@deepseek-ai/dsh-fs";
import { LocalFileSystem } from "@deepseek-ai/dsh-fs-local";
import { SandboxInvalidRootError, SandboxUnavailableError } from "@deepseek-ai/dsh-sandbox";
import { WslShellExecutor, WslFileSystem } from "../lib/index.js";
import { WslRoutingFileSystem } from "../lib/fs-routing.js";
import { resetDenyReadsCache } from "../lib/deny-reads.js";
import { resetSocketIsolationCache } from "../lib/socket-isolation.js";
import { resetAllowedDevicesCache } from "../lib/allowed-devices.js";
import { newTally, runCheck, skip, skipNote } from "./skip.mjs";
import shellEntry, { WslShellExecutor as ShellEntryNamed } from "../lib/shell.js";
import fsEntry, { WslFileSystem as FsEntryNamed } from "../lib/fs.js";
import { FsCodedError } from "../lib/fsio-text.js";
import { modifyDeniedRefusal, readDeniedRefusal } from "../lib/fs-decisions.js";
import { WslAgent } from "../lib/agent.js";
import { SessionRuntimes } from "../lib/session-runtime.js";
import { withBwrapSetenv } from "../lib/wsl-shell.js";

/** The suite's totals: a check this host cannot run counts as skipped, never as passed. */
const tally = newTally();
/** @type {Array<[string, () => void | Promise<void>]>} */
const checks = [];
/**
 * Defers one check; the loop at the bottom runs each through `runCheck`.
 * @param {string} name - the check's name.
 * @param {() => void | Promise<void>} fn - the check's assertions.
 */
const check = (name, fn) => checks.push([name, fn]);
/**
 * `check` for the checks whose fixture is a `#!/bin/sh` stand-in for `wsl.exe`.
 * Only a POSIX host can spawn such a file; on Windows the executor's probe gets
 * `spawn UNKNOWN` and the check would report a fixture failure, not a product
 * one. The body defers there (`skip`), so the runner prints SKIP with the
 * reason and the summary counts it — the covered arms are POSIX-side probe
 * plumbing that the Linux legs and the coverage job already measure.
 * @param {string} name - the check's name.
 * @param {() => void | Promise<void>} fn - the check's assertions.
 */
const checkPosix = (name, fn) => check(name, () => {
  if (process.platform === "win32") skip("the fake wsl.exe is a POSIX script");
  return fn();
});

const DISTRO = "ubuntu";
const WORKSPACE = "\\\\wsl.localhost\\ubuntu\\home\\andy\\proj";

/** @typedef {Parameters<WslShellExecutor["execute"]>[0]} ShellExecSpec */
/** @typedef {Awaited<ReturnType<WslShellExecutor["execute"]>>} ShellExecution */
/** @typedef {Parameters<WslAgent["exec"]>[0]} AgentFrame */
/** @typedef {{ exec: WslAgent["exec"] }} ScriptedAgent */

/**
 * The spec shape these checks hand to `execute`/`withDefaultWorkdir`: the
 * fields under test. The executor's declared contract is the RESOLVED spec
 * (`onExpiry`/`stdoutMaxBytes` are `resolve()`'s to fill); several checks
 * deliberately pin `execute`'s own defaulting of an unresolved request, so
 * they cannot call `resolve()` first. One bridge keeps that intent visible.
 * @param {{ command: string, workdir: string, timeoutMs?: number, relativeWorkdir?: string, signal?: AbortSignal, env?: Record<string, string>, dshEnv?: Record<string, string>, sandboxPolicy?: { mode: "read-only"|"workspace-write"|"danger-full-access", workspaceRoot: string, sessionId?: string, additionalWritableRoots?: readonly string[] } }} request - the fields under test.
 * @returns {Parameters<WslShellExecutor["withDefaultWorkdir"]>[0]} the same object, in the resolved-spec parameter type.
 */
const spec = (request) => /** @type {Parameters<WslShellExecutor["withDefaultWorkdir"]>[0]} */ (/** @type {unknown} */ (request));

/**
 * Presents a scripted frame-runner as the resident `WslAgent` the seam
 * returns; the real class carries protocol state these checks never drive.
 * @param {ScriptedAgent} fake - the scripted runner.
 * @returns {WslAgent} the same object, as the seam's declared agent type.
 */
const asAgent = (fake) => /** @type {WslAgent} */ (fake);

/**
 * The environment a resident request hands the command, whichever form it
 * took: the frame's `env` on the plain path, or bwrap's `--setenv` pairs on
 * a per-command confined one (the variables are applied inside the sandbox).
 * @param {{ env?: Record<string, string>, argv: readonly string[] }} request - the exec request.
 * @returns {Record<string, string> | undefined} the environment.
 */
const envOf = ({ env, argv }) => {
  if (env !== undefined) return env;
  /** @type {Record<string, string>} */
  const out = {};
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] === "--setenv") {
      out[argv[i + 1] ?? ""] = argv[i + 2] ?? "";
      i += 2;
    } else if (argv[i] === "--") break;
  }
  return out;
};

/**
 * A `wsl.exe` transport the REAL `WslAgent` drives with no distro: an emitter
 * carrying the three pipes the resident protocol runs over. A check scripts
 * when the process "exits" and what its stdout says.
 */
class FakeTransport extends EventEmitter {
  stdin = new PassThrough();
  stdout = new PassThrough();
  stderr = new PassThrough();

  kill() {
    return true;
  }
}

/** The transport factory `WslAgent`'s config accepts. */
/** @typedef {NonNullable<ConstructorParameters<typeof WslAgent>[0]["spawnTransport"]>} TransportFactory */

/**
 * Presents a fake-transport factory as the seam's declared transport factory;
 * the one cast states which contract the fake stands in for.
 * @param {() => FakeTransport} factory - the scripted factory.
 * @returns {TransportFactory} the factory, as the seam's declared type.
 */
const asTransportFactory = (factory) => /** @type {TransportFactory} */ (/** @type {unknown} */ (factory));

/**
 * The scripted substrate: `resolve` answers every Linux coordinate, and each
 * delegated method is scripted per check (the two delegation checks drive
 * them by name, see `methodTable`).
 * @typedef {object} MockSubstrate
 * @property {string[]} resolveCalls - the Linux coordinates `resolve` was handed.
 * @property {(linuxPath: string) => Promise<{ displayPath: string, targetKey: FsTargetKey }>} resolve
 * @property {(target: { displayPath: string }) => Promise<{ version: string, operation?: string }>} [writeText] - scripted by the fence check.
 * @property {(target: { displayPath: string }) => Promise<string>} [readText] - scripted by the read checks.
 * @property {(target: { displayPath: string }, signal?: AbortSignal) => Promise<Array<{ name: string, type: string, target: { displayPath: string, targetKey: FsTargetKey } }>>} [listDir] - scripted by the listing checks.
 */

/**
 * A by-name view of a mock's methods: the delegation checks script one method
 * per name and then call the provider's same-named route, which no static
 * interface can index.
 * @param {unknown} mock - the object whose methods are driven by name.
 * @returns {Record<string, (...args: unknown[]) => Promise<unknown>>} its methods.
 */
const methodTable = (mock) => /** @type {Record<string, (...args: unknown[]) => Promise<unknown>>} */ (mock);

/**
 * One listing row in the agent substrate's shape (`lib/fsio-agent.js`'s
 * `listChildren`): the display path is the Linux path, and the identity is the
 * UNC the substrate keyed the row by — the parent path joined with the name
 * for a plain child, the realpath for a symlink child.
 * @param {string} name - the child's name.
 * @param {"directory"|"file"|"other"} type - the child's wire type.
 * @param {string} linuxPath - the path the substrate keyed the row by.
 * @returns {{ name: string, type: string, target: { displayPath: string, targetKey: FsTargetKey } }} the row.
 */
const listRow = (name, type, linuxPath) => ({ name, type, target: { displayPath: linuxPath, targetKey: FsTargetKey(`\\\\wsl.localhost\\${DISTRO}${linuxPath.replaceAll("/", "\\")}`) } });

/**
 * A sandbox core stand-in whose only live verdict is `usable`.
 * @param {boolean} verdict - what `usable` resolves to.
 * @returns {WslFileSystem["sandbox"]} the stub, as the property's declared core.
 */
const coreStub = (verdict) => /** @type {WslFileSystem["sandbox"]} */ (/** @type {unknown} */ ({
  usable: async () => verdict,
  checkWorkspaceRoot: async () => {},
}));

/**
 * The sandbox facts the executor stamps at settlement: the upstream
 * `ShellSandboxInfo` plus this plugin's `windowsDrive` mitigation flag, which
 * the upstream result type cannot describe.
 * @typedef {{ mode?: string, denied?: boolean, enforcement?: string, windowsDrive?: "masked"|"visible", sessionScope?: "session"|"per-command" }} WslSandboxFacts
 */

/**
 * Reads one settled result's sandbox facts through the WSL view.
 * @param {{ sandbox?: unknown }} result - a settled run result.
 * @returns {WslSandboxFacts | undefined} its sandbox facts, WSL-decorated.
 */
const factsOf = (result) => /** @type {WslSandboxFacts | undefined} */ (result.sandbox);

/**
 * The protected one-shot spawn seam, viewed for substitution: these checks
 * replace the spawn step with a scripted handle. `argvBuilder` is the prepare
 * form, the only form the checks use.
 * @typedef {object} OneShotSeam
 * @property {(resolved: ShellExecSpec, argvBuilder: (signal: AbortSignal) => Promise<readonly string[]>, onStarted?: (process: ShellExecution) => void) => Promise<ShellExecution>} executeArgv
 */

/**
 * Views an executor through the protected spawn seam.
 * @param {WslShellExecutor} executor - the executor to script.
 * @returns {OneShotSeam} the writable seam.
 */
const spawnView = (executor) => /** @type {OneShotSeam} */ (/** @type {unknown} */ (executor));

/**
 * A filesystem provider over a fake substrate; the agent never spawns.
 * @param {{ sandbox?: boolean, restrictToDistro?: boolean, sessionSandbox?: boolean | "auto", distro?: string, policy?: { mode: "read-only"|"workspace-write"|"danger-full-access", workspaceRoot: string }, wslPath?: string, writableRoots?: string[], socketIsolation?: "off" | "session-bus" | "strict", denyReads?: string[], interopVisibility?: "visible" | "masked" | "disabled", remoteWorkspaceStore?: string }} [options] - the provider switches, the distro mode, the policy the fake resolves, an optional `wslPath` for the home and default-distro probes, root grants, the socket stance, the deny list, the interop stance and the remote-workspace placeholder store.
 * @returns {{ fs: WslFileSystem, substrate: MockSubstrate, ctx: Context }} the provider, its scripted substrate and its context.
 */
function makeFs({ sandbox = true, restrictToDistro = true, distro = DISTRO, policy, sessionSandbox = false, wslPath, writableRoots, socketIsolation, denyReads, interopVisibility, remoteWorkspaceStore } = {}) {
  // The unit suite must never resolve the packaged native binary: no wsl.exe.
  configureAgentBackend("shell");
  const resolved = policy ?? { mode: "workspace-write", workspaceRoot: WORKSPACE };
  const ctx = new Context();
  ctx.provide("sandboxPolicy", { defaultMode: resolved.mode, resolve: () => resolved });
  const fs = new WslFileSystem(ctx, WslFileSystem.Config({
    distro,
    sandbox,
    restrictToDistro,
    sessionSandbox,
    ...(wslPath !== undefined ? { wslPath } : {}),
    ...(writableRoots === undefined ? {} : { writableRoots }),
    ...(socketIsolation === undefined ? {} : { socketIsolation }),
    ...(denyReads === undefined ? {} : { denyReads }),
    ...(interopVisibility === undefined ? {} : { interopVisibility }),
    ...(remoteWorkspaceStore === undefined ? {} : { remoteWorkspaceStore }),
  }));
  /** @type {MockSubstrate} */
  const substrate = {
    resolveCalls: [],
    resolve: async (linuxPath) => {
      substrate.resolveCalls.push(linuxPath);
      return { displayPath: linuxPath, targetKey: FsTargetKey(`\\\\wsl.localhost\\${DISTRO}${linuxPath.replaceAll("/", "\\")}`) };
    },
  };
  fs.agentSubstrates.set(DISTRO, /** @type {never} */ (substrate));
  return { fs, substrate, ctx };
}

/**
 * A logger stand-in that keeps every line it is handed. A check that reads
 * what a row logs as it CONSTRUCTS installs it on the context first; one that
 * reads a later call swaps it in afterwards and restores the real logger.
 * @returns {{ lines: Record<"debug" | "info" | "warn" | "error", string[]>, logger: unknown }} the lines, and the stand-in to install.
 */
const recordingLogger = () => {
  /** @type {Record<"debug" | "info" | "warn" | "error", string[]>} */
  const lines = { debug: [], info: [], warn: [], error: [] };
  return {
    lines,
    logger: {
      debug: (/** @type {string} */ line) => { lines.debug.push(line); },
      info: (/** @type {string} */ line) => { lines.info.push(line); },
      warn: (/** @type {string} */ line) => { lines.warn.push(line); },
      error: (/** @type {string} */ line) => { lines.error.push(line); },
    },
  };
};

/**
 * An executor whose agent and confinement are fakes at the seam.
 * @param {{ sandbox?: boolean, sessionSandbox?: boolean | "auto", distro?: string, writableRoots?: string[], additionalWritableRoots?: string[], socketIsolation?: "off" | "session-bus" | "strict", networkIsolation?: "inherit" | "none", denyReads?: string[], allowDevices?: Array<"kvm">, interopVisibility?: "visible" | "masked" | "disabled", viaAgent?: boolean, logger?: unknown, forwardEnv?: string[], remoteWorkspaceStore?: string }} [options] - the executor switches, distro mode, root grants, socket stance, network stance, the deny list, the device allowlist, the interop stance, whether commands go through the resident, a logger to install before the row constructs, the host names to forward and the remote-workspace placeholder store.
 * @returns {{ executor: WslShellExecutor, agent: ScriptedAgent, agentCalls: AgentFrame[], ctx: Context }} the executor, its scripted frame-runner, every frame it saw, and its context.
 */
function makeExecutor({ sandbox = true, sessionSandbox = false, distro = DISTRO, writableRoots, additionalWritableRoots, socketIsolation, networkIsolation, denyReads, allowDevices, interopVisibility, viaAgent = true, logger, forwardEnv, remoteWorkspaceStore } = {}) {
  const policy = { mode: "workspace-write", workspaceRoot: WORKSPACE, ...(additionalWritableRoots === undefined ? {} : { additionalWritableRoots }) };
  const ctx = new Context();
  ctx.provide("sandboxPolicy", { defaultMode: policy.mode, resolve: () => policy });
  if (logger !== undefined) ctx.logger = /** @type {typeof ctx.logger} */ (logger);
  const executor = new WslShellExecutor(ctx, WslShellExecutor.Config({
    distro,
    shell: "/bin/zsh",
    sandbox,
    agent: viaAgent,
    sessionSandbox,
    agentBackend: "shell",
    ...(writableRoots === undefined ? {} : { writableRoots }),
    ...(socketIsolation === undefined ? {} : { socketIsolation }),
    ...(networkIsolation === undefined ? {} : { networkIsolation }),
    ...(denyReads === undefined ? {} : { denyReads }),
    ...(allowDevices === undefined ? {} : { allowDevices }),
    ...(interopVisibility === undefined ? {} : { interopVisibility }),
    ...(forwardEnv === undefined ? {} : { forwardEnv }),
    ...(remoteWorkspaceStore === undefined ? {} : { remoteWorkspaceStore }),
  }));
  /** @type {AgentFrame[]} */
  const agentCalls = [];
  /** @type {ScriptedAgent} */
  const agent = {
    exec: async ({ cwd, argv, timeoutMs, maxOutputBytes }) => {
      agentCalls.push({ cwd, argv, timeoutMs, maxOutputBytes });
      return { exitCode: 0, stdout: Buffer.alloc(0), stderr: Buffer.alloc(0), truncated: { stdout: false, stderr: false } };
    },
  };
  executor.executionAgent = () => asAgent(agent);
  /**
   * The mounted core, scripted: `confine` wraps in a marker profile and records
   * every policy it was handed. `enforcement: "full"` deliberately differs from
   * the real core's constant, so a hardcoded `partial` would fail this fake; the
   * real core's probe/path surface is unused by these checks.
   * @typedef {object} ScriptedCore
   * @property {Array<{ mode: string, workspaceRoot: string }>} confineCalls - every policy the fake was handed.
   * @property {Array<string[] | undefined>} writableRootsCalls - the roots each call carried.
   * @property {Array<{ dirs: string[], files: string[] } | undefined>} denyMasksCalls - the masks each call carried.
   * @property {(argv: string[], policy: { mode: string, workspaceRoot: string }, options?: { writableRoots?: readonly string[], denyMasks?: { dirs: readonly string[], files: readonly string[] } }) => Promise<{ argv: string[], enforcement: "full", denialSignatures: string[], runnerFailureRules: Array<{ fatalSignatures: string[] }>, windowsDrive: "visible" }>} confine
   */
  /** @type {ScriptedCore} */
  const sandboxCore = {
    confineCalls: [],
    writableRootsCalls: [],
    denyMasksCalls: [],
    async confine(argv, policyObject, options) {
      this.confineCalls.push(policyObject);
      this.writableRootsCalls.push(options?.writableRoots === undefined ? undefined : [...options.writableRoots]);
      this.denyMasksCalls.push(options?.denyMasks === undefined ? undefined : { dirs: [...options.denyMasks.dirs], files: [...options.denyMasks.files] });
      return {
        argv: ["/usr/bin/bwrap", "--ro-bind / /", "--", ...argv],
        enforcement: "full",
        denialSignatures: ["operation not permitted"],
        runnerFailureRules: [],
        windowsDrive: "visible",
      };
    },
  };
  executor.sandbox = /** @type {WslShellExecutor["sandbox"]} */ (/** @type {unknown} */ (sandboxCore));
  return { executor, agent, agentCalls, ctx };
}

/**
 * The dispatch slice the providers' session-end listener hangs on: cordis's
 * typed `Events` does not name the harness's agent events.
 * @typedef {{ parallel: (event: "agent/disposed", payload: { agent: { id: string } }) => Promise<void> }} DisposalBus
 */

/**
 * Deliver `agent/disposed` for one session to every listener a context
 * carries, and wait for their teardowns.
 * @param {Context} ctx - the provider's context.
 * @param {string} sessionId - the session that ended.
 */
const disposeAgent = (ctx, sessionId) =>
  /** @type {DisposalBus} */ (/** @type {unknown} */ (ctx)).parallel("agent/disposed", { agent: { id: sessionId } });

/**
 * A REAL registry over scripted spawn and stop edges: the refcount, the
 * session end and the stale-entry check are the code under test, only systemd
 * and the distro are faked.
 * @returns {{ registry: SessionRuntimes, seen: { spawned: number }, stops: string[] }} the registry and what its edges saw.
 */
const realRegistry = () => {
  const seen = { spawned: 0 };
  /** @type {string[]} */
  const stops = [];
  const registry = new SessionRuntimes({
    spawnAgent: () => {
      seen.spawned += 1;
      /** @type {ScriptedAgent & { close: () => Promise<void> }} */
      const agent = {
        exec: async () => ({ exitCode: 0, stdout: Buffer.alloc(0), stderr: Buffer.alloc(0), truncated: { stdout: false, stderr: false } }),
        close: async () => {},
      };
      return asAgent(agent);
    },
    stopScope: ({ unit }) => {
      stops.push(unit);
    },
    token: () => `tok${seen.spawned}`,
  });
  return { registry, seen, stops };
};

// --- the filesystem guard chain -------------------------------------------

check("sandboxMode reports the policy while the sandbox is on, undefined when off", () => {
  const on = makeFs({ sandbox: true });
  assert.equal(on.fs.sandboxMode, "workspace-write");
  const off = makeFs({ sandbox: false });
  assert.equal(off.fs.sandboxMode, undefined);
});

check("fs-routing carries interopVisibility into its distro backend profile", () => {
  const ctx = new Context();
  const router = new WslRoutingFileSystem(ctx, WslRoutingFileSystem.Config({ interopVisibility: "masked" }));
  const routed = /** @type {{ distroConfig?: { maskWindowsDrive?: boolean } }} */ (/** @type {unknown} */ (router));
  assert.equal(routed.distroConfig?.maskWindowsDrive, true, "masked interop must mask /mnt for the routed distro backend");
  const visible = new WslRoutingFileSystem(new Context(), WslRoutingFileSystem.Config({ interopVisibility: "visible" }));
  const visibleRouted = /** @type {{ distroConfig?: { maskWindowsDrive?: boolean } }} */ (/** @type {unknown} */ (visible));
  assert.equal(visibleRouted.distroConfig?.maskWindowsDrive, false, "visible interop leaves the routed distro backend unmasked");
  const storeRouted = /** @type {{ distroConfig?: { remoteWorkspaceStore?: string } }} */ (/** @type {unknown} */ (
    new WslRoutingFileSystem(new Context(), WslRoutingFileSystem.Config({ remoteWorkspaceStore: "/tmp/remote-store" }))
  ));
  assert.equal(storeRouted.distroConfig?.remoteWorkspaceStore, "/tmp/remote-store", "the routed distro backend inherits the configured placeholder store");
});

check("the real agentSubstrateFor wiring builds over the shared agent and keeps stage-two routing", async () => {
  const { fs } = makeFs();
  fs.agentSubstrates.clear(); // undo the fixture's scripted substrate: exercise the REAL wiring
  const substrate = await fs.agentSubstrateFor(DISTRO);
  assert.ok(substrate, "the substrate constructs lazily over the shared agent (no spawn until used)");
  assert.equal(await fs.agentSubstrateFor(DISTRO), substrate, "the wiring is memoized: one substrate per distro");
  assert.equal(await fs.agentSubstrateFor(DISTRO.toUpperCase()), substrate, "the pinned distro shares one cache across casing");
  assert.equal(fs.agentSubstrates.size, 1, "one per-distro substrate cache entry");
  const agent = await fs.publicationAgentFor(DISTRO.toUpperCase());
  assert.equal(await fs.publicationAgentFor(DISTRO), agent, "the pinned distro shares one agent cache entry across casing");
  assert.equal(fs.agentInstances.size, 1, "one per-distro agent cache entry");
  // The confined routing through the REAL wiring, with only the bwrap probe
  // substituted (its probe needs a live wsl.exe).
  fs.sandbox = coreStub(true);
  const same = await fs.mutationAgent({ mode: "workspace-write", workspaceRoot: WORKSPACE });
  assert.ok(same.argvPrefix.length > 0, "mutations route to the confined resident through the same wiring");
});

check("with sessionSandbox, a confined mutation runs in the shared session runtime", async () => {
  const { fs } = makeFs({ sessionSandbox: true });
  fs.sandbox = coreStub(true);
  fs.sessionScopeProbe = async () => "ok";
  /** @type {Array<{ distro: string, wslPath: string, workspaceRoot: string, mode: string, maskWindowsDrive?: boolean, sessionId?: string }>} */
  const acquired = [];
  /** @type {string[]} */
  const released = [];
  const runtimeAgent = asAgent({
    exec: async () => ({ exitCode: 0, stdout: Buffer.alloc(0), stderr: Buffer.alloc(0), truncated: { stdout: false, stderr: false } }),
  });
  fs.sessionRuntimes = /** @type {WslFileSystem["sessionRuntimes"]} */ (/** @type {unknown} */ ({
    /** @param {{ distro: string, wslPath: string, workspaceRoot: string, mode: string, maskWindowsDrive?: boolean, sessionId?: string }} request - the runtime request. */
    acquire: (request) => {
      acquired.push(request);
      return { key: "fs-runtime", unit: "u", agent: runtimeAgent, distro: request.distro, wslPath: "wsl.exe", refs: 1, sessionId: request.sessionId ?? "" };
    },
    /** A scripted registry keeps everything it handed out. */
    holds: () => true,
    /** @param {string} key - the registry key. */
    release: async (key) => {
      released.push(key);
    },
  }));
  const agent = await fs.mutationAgent({ mode: "workspace-write", workspaceRoot: WORKSPACE, sessionId: "session-a" });
  assert.equal(agent, runtimeAgent, "the write runs on the runtime's agent");
  assert.equal(acquired.length, 1);
  assert.equal(acquired[0]?.workspaceRoot, WORKSPACE);
  assert.equal(acquired[0]?.mode, "workspace-write");
  assert.equal(acquired[0]?.sessionId, "session-a");
  const again = await fs.mutationAgent({ mode: "workspace-write", workspaceRoot: WORKSPACE, sessionId: "session-a" });
  assert.equal(again, runtimeAgent, "the same key reuses the runtime");
  assert.equal(acquired.length, 1, "one runtime per session key");
  await fs.disposeSessionRuntimes();
  assert.deepEqual(released, ["fs-runtime"], "disposing the provider releases the runtime");
});

check("with sessionSandbox, a workspace symlink is refused before the runtime is acquired", async () => {
  const { fs } = makeFs({ sessionSandbox: true });
  /** @type {{ distro: string, root: string } | undefined} */
  let checked;
  fs.sandbox = /** @type {WslFileSystem["sandbox"]} */ (/** @type {unknown} */ ({
    usable: async () => true,
    checkWorkspaceRoot: async (/** @type {string} */ distro, /** @type {string} */ root) => {
      checked = { distro, root };
      throw new Error("use the physical directory path \"/real\"; symlinked grants are not supported");
    },
  }));
  fs.sessionScopeProbe = async () => "ok";
  let acquired = 0;
  fs.sessionRuntimes = /** @type {WslFileSystem["sessionRuntimes"]} */ (/** @type {unknown} */ ({
    /** @param {{ distro: string, wslPath: string, workspaceRoot: string, mode: string, sessionId?: string }} request - the runtime request. */
    acquire: (request) => {
      acquired += 1;
      return { key: "fs-runtime", unit: "u", agent: asAgent({ exec: async () => ({ exitCode: 0, stdout: Buffer.alloc(0), stderr: Buffer.alloc(0), truncated: { stdout: false, stderr: false } }) }), distro: request.distro, wslPath: "wsl.exe", refs: 1, sessionId: request.sessionId ?? "" };
    },
    holds: () => true,
    release: async () => {},
  }));
  await assert.rejects(
    () => fs.mutationAgent({ mode: "workspace-write", workspaceRoot: WORKSPACE, sessionId: "session-a" }),
    /symlinked grants are not supported/,
  );
  assert.deepEqual(checked, { distro: DISTRO, root: "/home/andy/proj" });
  assert.equal(acquired, 0, "a symlinked workspace never reaches the writable bind");
});

check("with sessionSandbox, a failed preflight refuses the mutation with the remedy", async () => {
  const { fs } = makeFs({ sessionSandbox: true });
  fs.sandbox = coreStub(true);
  fs.sessionScopeProbe = async () => "no-linger";
  await assert.rejects(
    () => fs.mutationAgent({ mode: "workspace-write", workspaceRoot: WORKSPACE }),
    /loginctl enable-linger/,
  );
});

check("a policy workspace in another distro is refused before any confined bind", async () => {
  const { fs } = makeFs({ sandbox: true });
  // The stub proves the guard precedes the sandbox probe: the refusal fires
  // while the core would have answered "usable".
  fs.sandbox = coreStub(true);
  await assert.rejects(
    () => fs.mutationAgent({ mode: "workspace-write", workspaceRoot: WORKSPACE.replace("ubuntu", "debian") }, DISTRO),
    (error) => error instanceof FsCodedError && error.code === "FS_OUTSIDE_DISTRO" && /belongs to another WSL distro/.test(error.message),
  );
});

check("with sessionSandbox, a foreign-distro policy workspace never reaches the runtime", async () => {
  const { fs } = makeFs({ sandbox: true, sessionSandbox: true });
  fs.sandbox = coreStub(true);
  fs.sessionScopeProbe = async () => "ok";
  /** @type {string[]} */
  const acquired = [];
  fs.sessionRuntimes = /** @type {WslFileSystem["sessionRuntimes"]} */ (/** @type {unknown} */ ({
    /** @param {{ distro: string, wslPath: string, workspaceRoot: string, mode: string, maskWindowsDrive?: boolean, sessionId?: string }} request - the runtime request. */
    acquire: (request) => {
      acquired.push(request.sessionId ?? "");
      return { key: "fs-runtime", unit: "u", agent: asAgent({ exec: async () => ({ exitCode: 0, stdout: Buffer.alloc(0), stderr: Buffer.alloc(0), truncated: { stdout: false, stderr: false } }) }), distro: request.distro, wslPath: "wsl.exe", refs: 1, sessionId: request.sessionId ?? "" };
    },
    holds: () => true,
    release: async () => {},
  }));
  await assert.rejects(
    () => fs.mutationAgent({ mode: "workspace-write", workspaceRoot: WORKSPACE.replace("ubuntu", "debian"), sessionId: "session-a" }, DISTRO),
    /belongs to another WSL distro/,
  );
  assert.deepEqual(acquired, [], "the runtime that would bind the foreign workspace is never acquired");
});

check("auto routing still serves a policy whose workspace names the distro it runs in", async () => {
  const { fs } = makeFs({ sandbox: true, distro: "" });
  fs.sandbox = coreStub(true);
  fs.distro = async () => WORKSPACE.replace("\\\\wsl.localhost\\", "").split("\\")[0] ?? DISTRO;
  const agent = await fs.mutationAgent({ mode: "workspace-write", workspaceRoot: WORKSPACE.replace("ubuntu", "debian") });
  assert.ok(agent.argvPrefix.length > 0, "the workspace's own distro binds its workspace: the fence refuses only the mismatch");
});

check("the filesystem's socketIsolation resolves masks and keeps the default off", async () => {
  resetSocketIsolationCache();
  const { fs } = makeFs({ socketIsolation: "strict" });
  /** @type {string[][]} */
  const calls = [];
  fs.socketIsolationProbe = async (argv) => {
    calls.push(argv);
    return "R /run/user/1000\nU /run/user/1000/bus\nS /run/dbus/system_bus_socket\nI /run/WSL\n";
  };
  assert.deepEqual(await fs.socketMasksFor(DISTRO, "workspace-write"), ["/run/user/1000/bus", "/run/dbus/system_bus_socket", "/run/WSL"]);
  assert.equal(calls.length, 1, "the configured stance probes once");
  const { fs: off } = makeFs();
  assert.deepEqual(await off.socketMasksFor(DISTRO, "workspace-write"), [], "the default stance is off");
});

check("shell and filesystem share only matching session runtimes", async () => {
  const { fs } = makeFs({ sessionSandbox: true });
  const { executor } = makeExecutor({ sessionSandbox: true });
  const registry = new SessionRuntimes({
    spawnAgent: () => /** @type {WslAgent} */ (/** @type {unknown} */ ({ close: async () => {} })),
    stopScope: () => {},
  });
  fs.sessionRuntimes = registry;
  executor.sessionRuntimes = registry;
  const resolved = /** @type {Parameters<WslShellExecutor["sessionRuntimeFor"]>[1]} */ (/** @type {unknown} */ ({ workdir: WORKSPACE }));
  const first = { mode: "workspace-write", workspaceRoot: WORKSPACE, sessionId: "session-a" };
  const second = { ...first, sessionId: "session-b" };
  const shellFirst = executor.sessionRuntimeFor(first, resolved, DISTRO);
  const fsFirst = fs.sessionRuntimeFor(first, DISTRO);
  const fsSecond = fs.sessionRuntimeFor(second, DISTRO);
  assert.ok(shellFirst);
  assert.equal(shellFirst, fsFirst);
  assert.notEqual(shellFirst, fsSecond);
  assert.notEqual(executor.sessionRuntimeFor({ ...first, sessionId: "" }, resolved, DISTRO), fs.sessionRuntimeFor({ ...first, sessionId: "" }, DISTRO));
  await executor.disposeSessionRuntimes();
  assert.equal(shellFirst.refs, 1);
  await fs.disposeSessionRuntimes();
});

check("socketIsolation resolves masks through the probe and stays off by default", async () => {
  resetSocketIsolationCache();
  const { executor } = makeExecutor({ socketIsolation: "session-bus" });
  /** @type {string[][]} */
  const calls = [];
  executor.socketIsolationProbe = async (argv) => {
    calls.push(argv);
    return "R /run/user/1000\nU /run/user/1000/bus\n";
  };
  assert.deepEqual(await executor.socketMasksFor(DISTRO, "workspace-write"), ["/run/user/1000/bus"]);
  assert.equal(calls.length, 1, "the configured stance probes once");
  assert.deepEqual(await executor.socketMasksFor(DISTRO, "danger-full-access"), []);
  assert.equal(calls.length, 1, "an unconfined command does not probe");
  const { executor: off } = makeExecutor();
  assert.deepEqual(await off.socketMasksFor(DISTRO, "workspace-write"), [], "the default stance is off");
});

check("interopVisibility keeps the command and write runtimes one", async () => {
  const { fs } = makeFs({ sessionSandbox: true, interopVisibility: "masked" });
  const { executor } = makeExecutor({ sessionSandbox: true, interopVisibility: "masked" });
  /** @type {Array<{ argvPrefix: string[] }>} */
  const spawns = [];
  const registry = new SessionRuntimes({
    spawnAgent: (options) => {
      spawns.push(options);
      return /** @type {WslAgent} */ (/** @type {unknown} */ ({ close: async () => {} }));
    },
    stopScope: () => {},
  });
  fs.sessionRuntimes = registry;
  executor.sessionRuntimes = registry;
  const resolved = /** @type {Parameters<WslShellExecutor["sessionRuntimeFor"]>[1]} */ (/** @type {unknown} */ ({ workdir: WORKSPACE }));
  const policy = { mode: "workspace-write", workspaceRoot: WORKSPACE, sessionId: "session-interop-visibility" };
  const shell = executor.sessionRuntimeFor(policy, resolved, DISTRO);
  const fsEntry = fs.sessionRuntimeFor(policy, DISTRO);
  assert.ok(shell);
  assert.equal(shell, fsEntry, "the command and write rows share the masked runtime");
  const prefix = spawns[0]?.argvPrefix ?? [];
  const masked = prefix.indexOf("/mnt");
  assert.ok(masked > 0 && prefix[masked - 1] === "--tmpfs", "the shared runtime masks /mnt");
  await executor.disposeSessionRuntimes();
  await fs.disposeSessionRuntimes();
});

check("a failed socket probe refuses the command as sandbox-unavailable", async () => {
  resetSocketIsolationCache();
  const { executor } = makeExecutor({ socketIsolation: "strict", distro: "debian" });
  executor.socketIsolationProbe = async () => {
    throw new Error("no answer");
  };
  await assert.rejects(
    () => executor.socketMasksFor("debian", "workspace-write"),
    (error) => /** @type {{code?: string}} */ (error).code === "SANDBOX_UNAVAILABLE",
  );
});

check("denyReads resolves masks through the probe and stays off by default", async () => {
  resetDenyReadsCache();
  const { executor } = makeExecutor({ denyReads: ["~/.ssh", "~/.git-credentials"] });
  /** @type {string[][]} */
  const calls = [];
  executor.denyReadsProbe = async (argv) => {
    calls.push(argv);
    return "d /home/u/.ssh\nf /home/u/.git-credentials\n";
  };
  assert.deepEqual(await executor.denyMasksFor(DISTRO, "workspace-write", WORKSPACE), { dirs: ["/home/u/.ssh"], files: ["/home/u/.git-credentials"] });
  assert.equal(calls.length, 1, "a configured list probes once");
  assert.deepEqual(await executor.denyMasksFor(DISTRO, "danger-full-access", WORKSPACE), { dirs: [], files: [] });
  assert.equal(calls.length, 1, "an unconfined command does not probe");
  const { executor: off } = makeExecutor();
  let offCalls = 0;
  off.denyReadsProbe = async () => { offCalls += 1; return ""; };
  assert.deepEqual(await off.denyMasksFor(DISTRO, "workspace-write", WORKSPACE), { dirs: [], files: [] });
  assert.equal(offCalls, 0, "the default list never probes");
});

check("skipped denyReads entries reach the app log on the command plane", async () => {
  resetDenyReadsCache();
  const { executor, ctx } = makeExecutor({ denyReads: ["~/.ssh", "~/.git-credentials"] });
  executor.denyReadsProbe = async () => "d /home/u/.ssh\nm 1\n";
  // The real cordis logger drops debug records at its default level, so the
  // check swaps in a recording stand-in for this one call and restores it.
  /** @type {string[]} */
  const debugs = [];
  const realLogger = ctx.logger;
  ctx.logger = /** @type {typeof ctx.logger} */ (/** @type {unknown} */ ({
    debug: (/** @type {string} */ message) => { debugs.push(message); },
    info: () => {},
    warn: () => {},
    error: () => {},
  }));
  try {
    const masks = await executor.denyMasksFor(DISTRO, "workspace-write", WORKSPACE);
    assert.deepEqual(masks, { dirs: ["/home/u/.ssh"], files: [] }, "a missing entry does not shrink the verdict");
    const logged = debugs.find((message) => message.startsWith(`denyReads skipped entries for ${DISTRO}`));
    assert.ok(logged !== undefined, "the skip reached the debug log");
    assert.match(logged, /~\/\.git-credentials/u, "the skipped entry is named");
    assert.match(logged, /\(missing\)/u, "with the probe's reason");
  } finally {
    ctx.logger = realLogger;
  }
});

check("a failed denyReads probe refuses the command as sandbox-unavailable", async () => {
  resetDenyReadsCache();
  const { executor } = makeExecutor({ denyReads: ["~/.ssh"], distro: "debian" });
  executor.denyReadsProbe = async () => {
    throw new Error("no answer");
  };
  await assert.rejects(
    () => executor.denyMasksFor("debian", "workspace-write", WORKSPACE),
    (error) => /** @type {{code?: string}} */ (error).code === "SANDBOX_UNAVAILABLE",
  );
});

check("a denyReads entry that swallows the workspace or a grant is an invalid root", async () => {
  resetDenyReadsCache();
  const { executor } = makeExecutor({ denyReads: ["~"] });
  executor.denyReadsProbe = async () => "d /home/andy\n";
  await assert.rejects(
    () => executor.denyMasksFor(DISTRO, "workspace-write", WORKSPACE),
    (error) => /** @type {{code?: string, message?: string}} */ (error).code === "SANDBOX_INVALID_ROOT"
      && /** @type {{code?: string, message?: string}} */ (error).message?.startsWith("Invalid workspace directory ") === true,
  );
  const { executor: granted } = makeExecutor({ denyReads: ["~/.ssh"] });
  granted.denyReadsProbe = async () => "d /home/andy/.ssh\n";
  await assert.rejects(
    () => granted.denyMasksFor(DISTRO, "workspace-write", WORKSPACE, ["/home/andy/.ssh/work"]),
    (error) => /** @type {{code?: string, message?: string}} */ (error).code === "SANDBOX_INVALID_ROOT"
      && /** @type {{code?: string, message?: string}} */ (error).message?.startsWith("Invalid additional writable directory ") === true,
  );
});

check("an invalid denyReads entry fails at construction", () => {
  assert.throws(() => makeExecutor({ denyReads: ["relative/path"] }), /denyReads: /);
  assert.throws(() => makeExecutor({ denyReads: ["C:\\Users"] }), /denyReads: /);
  assert.throws(() => makeFs({ denyReads: ["relative/path"] }), /denyReads: /);
});

check("a denyReads list warns once at start while the row leaves interop visible, and still runs", async () => {
  const warnings = (/** @type {Partial<Parameters<typeof makeExecutor>[0]>} */ options) => {
    const { lines, logger } = recordingLogger();
    makeExecutor({ denyReads: ["~/.ssh"], ...options, logger });
    return lines.warn;
  };
  // The default posture: interop visible, sockets off. Both halves are
  // missing, and both are named — once, as the row constructs.
  const both = warnings({});
  assert.equal(both.length, 1, "one warning per row");
  const line = both[0];
  assert.ok(line !== undefined, "the warning reached the app log");
  assert.match(line, /^wsl-shell: denyReads is set, but the list does not hold for commands\. Missing on this row: /u);
  assert.match(line, /interopVisibility is not masked/u);
  assert.match(line, /socketIsolation is not strict/u);
  assert.match(line, /\\\\wsl\.localhost\\<distro>/u, "the consequence: a Windows program reads the distro outside the mount namespace");
  assert.match(line, /set interopVisibility: masked and socketIsolation: strict on this row/u, "the way out");
  assert.match(line, /cannot read \/mnt\/<drive>/u, "with its cost");
  // One half missing alone is named alone.
  const driveOnly = warnings({ socketIsolation: "strict" });
  assert.equal(driveOnly.length, 1, "the drive mask alone is still a gap");
  assert.match(driveOnly[0] ?? "", /interopVisibility is not masked/u);
  assert.doesNotMatch(driveOnly[0] ?? "", /socketIsolation is not strict/u, "and the half that is in place is not blamed");
  const transportOnly = warnings({ interopVisibility: "masked" });
  assert.equal(transportOnly.length, 1, "the transport mask alone is still a gap");
  assert.match(transportOnly[0] ?? "", /socketIsolation is not strict/u);
  assert.doesNotMatch(transportOnly[0] ?? "", /interopVisibility is not masked/u);
  // Both in place: the list holds for commands and nothing is logged.
  assert.deepEqual(warnings({ interopVisibility: "masked", socketIsolation: "strict" }), []);
  // The distro itself closed interop and the row was told so.
  assert.deepEqual(warnings({ interopVisibility: "disabled" }), []);
  // Nothing to warn about: no list, or no confinement for it to act in.
  assert.deepEqual(warnings({ denyReads: undefined }), []);
  assert.deepEqual(warnings({ sandbox: false }), []);
  // The warning refuses nothing: under the default posture the row still
  // resolves its list, and a confined command still runs behind its masks.
  resetDenyReadsCache();
  const { executor } = makeExecutor({ denyReads: ["~/.ssh"] });
  executor.denyReadsProbe = async () => "d /home/andy/.ssh\n";
  assert.deepEqual(await executor.denyMasksFor(DISTRO, "workspace-write", WORKSPACE), { dirs: ["/home/andy/.ssh"], files: [] });
});

check("confined commands carry the row's denyReads masks into the profile", async () => {
  resetDenyReadsCache();
  const { executor } = makeExecutor({ denyReads: ["~/.ssh"] });
  executor.resolvedDistro = DISTRO;
  executor.denyReadsProbe = async () => "d /home/andy/.ssh\n";
  await executor.execute(spec({ command: "echo hi", workdir: WORKSPACE, timeoutMs: 5000, sandboxPolicy: { mode: "workspace-write", workspaceRoot: WORKSPACE } }));
  const masks = /** @type {{ denyMasksCalls: Array<{ dirs: string[], files: string[] } | undefined> }} */ (/** @type {unknown} */ (executor.sandbox)).denyMasksCalls;
  assert.deepEqual(masks.at(-1), { dirs: ["/home/andy/.ssh"], files: [] });
  const { executor: off } = makeExecutor();
  off.resolvedDistro = DISTRO;
  let probes = 0;
  off.denyReadsProbe = async () => { probes += 1; return ""; };
  await off.execute(spec({ command: "echo hi", workdir: WORKSPACE, timeoutMs: 5000, sandboxPolicy: { mode: "workspace-write", workspaceRoot: WORKSPACE } }));
  const offMasks = /** @type {{ denyMasksCalls: Array<{ dirs: string[], files: string[] } | undefined> }} */ (/** @type {unknown} */ (off.sandbox)).denyMasksCalls;
  assert.deepEqual(offMasks.at(-1), { dirs: [], files: [] }, "the default list carries the empty masks");
  assert.equal(probes, 0);
});

check("the session runtime acquires the resolved denyReads masks", async () => {
  resetDenyReadsCache();
  const { executor, agentCalls } = makeExecutor({ sessionSandbox: true, denyReads: ["~/.ssh"] });
  executor.sessionScopeProbe = async () => "ok";
  executor.denyReadsProbe = async () => "d /home/andy/.ssh\n";
  /** @type {Array<{ distro: string, denyMasks?: { dirs?: readonly string[], files?: readonly string[] } }>} */
  const acquired = [];
  const runtimeAgent = asAgent({
    exec: async () => ({ exitCode: 0, stdout: Buffer.alloc(0), stderr: Buffer.alloc(0), truncated: { stdout: false, stderr: false } }),
  });
  executor.sessionRuntimes = /** @type {WslShellExecutor["sessionRuntimes"]} */ (/** @type {unknown} */ ({
    /** @param {{ distro: string, sessionId?: string, denyMasks?: { dirs?: readonly string[], files?: readonly string[] } }} request - the runtime request. */
    acquire: (request) => {
      acquired.push(request);
      return { key: "k", unit: "u", agent: runtimeAgent, distro: request.distro, wslPath: "wsl.exe", refs: 1, sessionId: request.sessionId ?? "" };
    },
    /** A scripted registry keeps everything it handed out. */
    holds: () => true,
    /** @param {string} key - the registry key. */
    release: async (key) => {},
  }));
  await executor.execute(spec({ command: "echo hi", workdir: WORKSPACE, timeoutMs: 5000, sandboxPolicy: { mode: "workspace-write", workspaceRoot: WORKSPACE, sessionId: "session-deny" } }));
  assert.equal(agentCalls.length, 0, "the shared agent is not used");
  assert.equal(acquired.length, 1, "the session runtime served the command");
  assert.deepEqual(acquired[0]?.denyMasks, { dirs: ["/home/andy/.ssh"], files: [] }, "the runtime's mount profile is built from the resolved masks");
  await executor.disposeSessionRuntimes();
});

check("the one-shot fallback confines with the resolved denyReads masks too", async () => {
  resetDenyReadsCache();
  const { executor } = makeExecutor({ denyReads: ["~/.ssh"] });
  const { AgentUnavailableError } = await import("../lib/agent-errors.js");
  executor.denyReadsProbe = async () => "d /home/andy/.ssh\n";
  executor.executionAgent = () => asAgent({ exec: async () => { throw new AgentUnavailableError("agent is down; reviving in 2s, attempt 1/3"); } });
  let oneShots = 0;
  spawnView(executor).executeArgv = async (_resolved, argvBuilder) => {
    oneShots += 1;
    await argvBuilder(new AbortController().signal);
    return /** @type {ShellExecution} */ (/** @type {unknown} */ ({
      result: async () => ({ exitCode: 0, signal: null, timedOut: false, aborted: false, timeoutMs: 5, stdout: { text: "", lossy: false, truncated: false }, stderr: { text: "", lossy: false, truncated: false } }),
    }));
  };
  const result = await (await executor.execute(spec({
    command: "echo hi",
    workdir: WORKSPACE,
    timeoutMs: 5000,
    sandboxPolicy: { mode: "workspace-write", workspaceRoot: WORKSPACE },
  }))).result();
  assert.equal(result.exitCode, 0, "the command ran, one-shot, after the resident refused it");
  assert.equal(oneShots, 1);
  const core = /** @type {{ denyMasksCalls: Array<{ dirs: string[], files: string[] } | undefined> }} */ (/** @type {unknown} */ (executor.sandbox));
  assert.deepEqual(core.denyMasksCalls, [
    { dirs: ["/home/andy/.ssh"], files: [] },
    { dirs: ["/home/andy/.ssh"], files: [] },
  ], "the refused agent attempt and the one-shot retry carry the same masks");
});

check("with agent: false the direct one-shot path confines with the resolved denyReads masks", async () => {
  resetDenyReadsCache();
  // `agent: false` never consults the resident: `execute` hands the command
  // straight to `executeOneShot`. The fallback checks reach that call only
  // through a refused resident, so a dropped argument on the direct call left
  // every other check green.
  const { executor, agentCalls } = makeExecutor({ viaAgent: false, denyReads: ["~/.ssh"] });
  executor.resolvedDistro = DISTRO;
  executor.denyReadsProbe = async () => "d /home/andy/.ssh\n";
  // The core stands in with the real argument builder, so the launch below
  // carries what the distro would really mount.
  const { bwrapArgvPrefix } = await import("../lib/bwrap.js");
  const core = /** @type {{ confine: (argv: string[], policy: { mode: string, workspaceRoot: string }, options?: { denyMasks?: { dirs: readonly string[], files: readonly string[] } }) => Promise<{ argv: string[], enforcement: "full", denialSignatures: string[], runnerFailureRules: [], windowsDrive: "visible" }> }} */ (/** @type {unknown} */ (executor.sandbox));
  core.confine = async (argv, policy, options) => ({
    argv: [...bwrapArgvPrefix(policy, { denyMasks: options?.denyMasks }), ...argv],
    enforcement: "full",
    denialSignatures: [],
    runnerFailureRules: [],
    windowsDrive: "visible",
  });
  /** @type {Array<readonly string[]>} */
  const launches = [];
  spawnView(executor).executeArgv = async (_resolved, argvBuilder) => {
    launches.push(await argvBuilder(new AbortController().signal));
    return /** @type {ShellExecution} */ (/** @type {unknown} */ ({
      result: async () => ({ exitCode: 0, signal: null, timedOut: false, aborted: false, timeoutMs: 5, stdout: { text: "", lossy: false, truncated: false }, stderr: { text: "", lossy: false, truncated: false } }),
    }));
  };
  const result = await (await executor.execute(spec({
    command: "echo hi",
    workdir: WORKSPACE,
    timeoutMs: 5000,
    sandboxPolicy: { mode: "workspace-write", workspaceRoot: WORKSPACE },
  }))).result();
  assert.equal(result.exitCode, 0, "the command ran, one-shot");
  assert.equal(agentCalls.length, 0, "the resident was not consulted");
  assert.equal(launches.length, 1, "the command went one-shot directly");
  const launch = launches[0];
  assert.ok(launch !== undefined, "the one-shot launch was built");
  assert.equal(launch[6], "bwrap", "confined");
  const at = launch.indexOf("/home/andy/.ssh");
  assert.ok(at > 0, "the one-shot launch carries the listed directory");
  assert.deepEqual(launch.slice(at - 1, at + 2), ["--tmpfs", "/home/andy/.ssh", "--remount-ro"], "as the empty read-only tmpfs the profile builder spells");
  assert.ok(at < launch.indexOf("--"), "inside bwrap's options, before the separator that starts the command");
});

check("a denyReads probe failure refuses the command before anything starts confined", async () => {
  resetDenyReadsCache();
  const { executor } = makeExecutor({ sessionSandbox: true, denyReads: ["~/.ssh"] });
  executor.sessionScopeProbe = async () => "ok";
  executor.denyReadsProbe = async () => {
    throw new Error("no answer");
  };
  /** @type {unknown[]} */
  const acquired = [];
  executor.sessionRuntimes = /** @type {WslShellExecutor["sessionRuntimes"]} */ (/** @type {unknown} */ ({
    /** @param {{ distro: string, sessionId?: string }} request - the runtime request. */
    acquire: (request) => {
      acquired.push(request);
      return { key: "k", unit: "u", agent: asAgent({ exec: async () => ({ exitCode: 0, stdout: Buffer.alloc(0), stderr: Buffer.alloc(0), truncated: { stdout: false, stderr: false } }) }), distro: request.distro, wslPath: "wsl.exe", refs: 1, sessionId: request.sessionId ?? "" };
    },
    /** A scripted registry keeps everything it handed out. */
    holds: () => true,
    /** @param {string} key - the registry key. */
    release: async (key) => {},
  }));
  const core = /** @type {{ confineCalls: Array<{ mode: string, workspaceRoot: string }> }} */ (/** @type {unknown} */ (executor.sandbox));
  await assert.rejects(
    () => executor.execute(spec({ command: "echo hi", workdir: WORKSPACE, timeoutMs: 5000, sandboxPolicy: { mode: "workspace-write", workspaceRoot: WORKSPACE } })),
    (error) => /** @type {{code?: string}} */ (error).code === "SANDBOX_UNAVAILABLE",
  );
  assert.equal(core.confineCalls.length, 0, "no profile was built for a command that never ran");
  assert.equal(acquired.length, 0, "no session runtime was acquired for a command that never ran");
});

check("a denyReads entry the probe refuses rejects the command as an invalid root that names the entry", async () => {
  // `~/.ssh` is a symlink to the Windows side: another letter case of its
  // physical path names the same file, so a mask on it would hide nothing.
  // The list is refused as a whole rather than shortened to the entries that
  // would work — the same code and subject as a malformed entry.
  const command = spec({ command: "cat ~/.ssh/id_ed25519", workdir: WORKSPACE, timeoutMs: 5000, sandboxPolicy: { mode: "workspace-write", workspaceRoot: WORKSPACE } });
  const invalidEntry = (/** @type {string} */ opening) => (/** @type {unknown} */ error) => error instanceof SandboxInvalidRootError
    && /** @type {{ code?: string }} */ (error).code === "SANDBOX_INVALID_ROOT"
    && /** @type {{ message?: string }} */ (error).message?.startsWith(`Invalid denyReads entry "~/.ssh": ${opening}`) === true;
  const refused = async (/** @type {string} */ fact) => {
    resetDenyReadsCache();
    const { executor, agentCalls } = makeExecutor({ denyReads: ["~/.ssh"] });
    executor.resolvedDistro = DISTRO;
    executor.denyReadsProbe = async () => `${fact}\n`;
    await assert.rejects(() => executor.execute(command), invalidEntry(fact.startsWith("c") ? "it resolves to a path on a case-insensitive file system" : "the distro could not confirm that no other letter case of the path names the same file"));
    const core = /** @type {{ confineCalls: unknown[] }} */ (/** @type {unknown} */ (executor.sandbox));
    assert.equal(core.confineCalls.length, 0, "no profile was built for a list that cannot hold");
    assert.equal(agentCalls.length, 0, "and nothing ran through the resident");
  };
  // `c`: another letter case names the same file.
  await refused("c 0");
  // `u`: the distro could not run that check.
  await refused("u 0");
});

check("a read under a denyReads path is refused with FS_READ_DENIED, by physical path", async () => {
  resetDenyReadsCache();
  const { fs, substrate } = makeFs({ denyReads: ["~/.ssh"] });
  fs.denyReadsProbe = async () => "d /home/andy/.ssh\n";
  substrate.readText = async () => "PRIVATE KEY";
  // `proj/alias` is a symlink the model created with a command: the target's identity is physical.
  substrate.resolve = async (linuxPath) => ({ displayPath: linuxPath, targetKey: FsTargetKey(`\\\\wsl.localhost\\${DISTRO}${linuxPath.replaceAll("/proj/alias/", "/.ssh/").replaceAll("/", "\\")}`) });
  const throughLink = await fs.resolve("/home/andy/proj/alias/id");
  await assert.rejects(() => fs.readText(throughLink), (error) => /** @type {{code?: string}} */ (error).code === "FS_READ_DENIED");
  const plain = await fs.resolve("/home/andy/proj/a.ts");
  assert.equal(await fs.readText(plain), "PRIVATE KEY", "a path outside the list still reads");
});

check("without denyReads a read adds no round trip, and danger-full-access reads a listed path", async () => {
  resetDenyReadsCache();
  const { fs, substrate } = makeFs();
  substrate.readText = async () => "plain";
  const target = await fs.resolve("/home/andy/proj/a.ts");
  assert.equal(await fs.readText(target), "plain");
  assert.equal(substrate.resolveCalls.length, 1, "the guard resolves nothing when the list is empty");
  const { fs: open, substrate: openSubstrate } = makeFs({ policy: { mode: "danger-full-access", workspaceRoot: WORKSPACE }, denyReads: ["~/.ssh"] });
  let probes = 0;
  open.denyReadsProbe = async () => { probes += 1; return "d /home/andy/.ssh\n"; };
  openSubstrate.readText = async () => "PRIVATE KEY";
  const key = await open.resolve("/home/andy/.ssh/id");
  assert.equal(await open.readText(key), "PRIVATE KEY", "an unfenced deployment reads a listed path");
  assert.equal(probes, 0);
});

check("listDir filters the listed children out of a parent outside the list", async () => {
  resetDenyReadsCache();
  const { fs, substrate } = makeFs({ denyReads: ["~/proj/secrets", "~/proj/creds.txt"] });
  fs.denyReadsProbe = async () => "d /home/andy/proj/secrets\nf /home/andy/proj/creds.txt\n";
  const secrets = listRow("secrets", "directory", "/home/andy/proj/secrets");
  const keep = listRow("keep", "directory", "/home/andy/proj/keep");
  const creds = listRow("creds.txt", "file", "/home/andy/proj/creds.txt");
  // `alias` is a symlink into the listed directory: the substrate keyed the row by its realpath.
  const alias = listRow("alias", "other", "/home/andy/proj/secrets");
  const source = listRow("a.ts", "file", "/home/andy/proj/a.ts");
  substrate.listDir = async () => [secrets, keep, creds, alias, source];
  const dir = await fs.resolve("/home/andy/proj");
  const rows = await fs.listDir(dir);
  assert.deepEqual(rows.map((entry) => entry.name), ["keep", "a.ts"], "only the unlisted siblings survive, in the substrate's order");
  assert.deepEqual(rows, [keep, source]);
});

check("an empty denyReads passes a listing through and runs no probe", async () => {
  resetDenyReadsCache();
  const { fs, substrate } = makeFs();
  const rows = [listRow("a.ts", "file", "/home/andy/proj/a.ts"), listRow("src", "directory", "/home/andy/proj/src")];
  substrate.listDir = async () => rows;
  let probes = 0;
  fs.denyReadsProbe = async () => { probes += 1; return ""; };
  const dir = await fs.resolve("/home/andy/proj");
  assert.deepEqual(await fs.listDir(dir), rows, "the rows are the substrate's own");
  assert.equal(probes, 0);
});

check("danger-full-access lists a directory with listed children unfiltered", async () => {
  resetDenyReadsCache();
  const { fs, substrate } = makeFs({ policy: { mode: "danger-full-access", workspaceRoot: WORKSPACE }, denyReads: ["~/.ssh"] });
  const rows = [listRow(".ssh", "directory", "/home/andy/.ssh"), listRow("a.ts", "file", "/home/andy/a.ts")];
  substrate.listDir = async () => rows;
  let probes = 0;
  fs.denyReadsProbe = async () => { probes += 1; return "d /home/andy/.ssh\n"; };
  const dir = await fs.resolve("/home/andy");
  assert.deepEqual(await fs.listDir(dir), rows, "an unfenced deployment filters nothing");
  assert.equal(probes, 0);
});

check("listing a denyReads path itself is refused with FS_READ_DENIED before the substrate", async () => {
  // The read-refusal check above covers a file; a directory listing takes the
  // same guard on its own way into `listDir`.
  resetDenyReadsCache();
  const { fs, substrate } = makeFs({ denyReads: ["~/.ssh"] });
  fs.denyReadsProbe = async () => "d /home/andy/.ssh\n";
  let listed = 0;
  substrate.listDir = async () => { listed += 1; return []; };
  const dir = await fs.resolve("/home/andy/.ssh");
  await assert.rejects(() => fs.listDir(dir), (error) => /** @type {{code?: string}} */ (error).code === "FS_READ_DENIED");
  assert.equal(listed, 0, "the refusal never reaches the read it guards");
});

check("a directory reached through a symlink filters its listed children by the resolved path", async () => {
  resetDenyReadsCache();
  const { fs, substrate } = makeFs({ denyReads: ["/real/data/secrets"] });
  fs.denyReadsProbe = async () => "d /real/data/secrets\n";
  // `proj/link` resolves to the physical directory; the listing's rows are
  // keyed by that physical path, as the real substrate keys them.
  substrate.resolve = async (/** @type {string} */ linuxPath) => {
    const physical = linuxPath === "/home/andy/proj/link" ? "/real/data" : linuxPath;
    return { displayPath: linuxPath, targetKey: FsTargetKey(`\\\\wsl.localhost\\${DISTRO}${physical.replaceAll("/", "\\")}`) };
  };
  const rows = [listRow("secrets", "directory", "/real/data/secrets"), listRow("keep", "file", "/real/data/keep")];
  substrate.listDir = async () => rows;
  const dir = await fs.resolve("/home/andy/proj/link");
  const listed = await fs.listDir(dir);
  assert.deepEqual(listed.map((entry) => entry.name), ["keep"], "the listed child vanishes under its physical key");
});

check("denyReads keep the command and write runtimes one", async () => {
  resetDenyReadsCache();
  const { fs } = makeFs({ sessionSandbox: true, denyReads: ["~/.ssh"] });
  const { executor } = makeExecutor({ sessionSandbox: true, denyReads: ["~/.ssh"] });
  fs.denyReadsProbe = async () => "d /home/andy/.ssh\n";
  executor.denyReadsProbe = async () => "d /home/andy/.ssh\n";
  /** @type {Array<{ argvPrefix: string[] }>} */
  const spawns = [];
  const registry = new SessionRuntimes({
    spawnAgent: (options) => {
      spawns.push(options);
      return /** @type {WslAgent} */ (/** @type {unknown} */ ({ close: async () => {} }));
    },
    stopScope: () => {},
  });
  fs.sessionRuntimes = registry;
  executor.sessionRuntimes = registry;
  const resolved = /** @type {Parameters<WslShellExecutor["sessionRuntimeFor"]>[1]} */ (/** @type {unknown} */ ({ workdir: WORKSPACE }));
  const policy = { mode: "workspace-write", workspaceRoot: WORKSPACE, sessionId: "session-deny-reads" };
  const shellMasks = await executor.denyMasksFor(DISTRO, "workspace-write", WORKSPACE);
  const fsMasks = await fs.denyMasksFor(DISTRO, "workspace-write", WORKSPACE);
  const shell = executor.sessionRuntimeFor(policy, resolved, DISTRO, [], [], false, shellMasks);
  const fsEntry = fs.sessionRuntimeFor(policy, DISTRO, [], [], false, fsMasks);
  assert.ok(shell);
  assert.equal(shell, fsEntry, "the command and write rows share the masked runtime");
  const prefix = spawns[0]?.argvPrefix ?? [];
  const dir = prefix.indexOf("/home/andy/.ssh");
  assert.ok(dir > 0, "the runtime shadows the listed directory");
  assert.deepEqual(prefix.slice(dir - 1, dir + 2), ["--tmpfs", "/home/andy/.ssh", "--remount-ro"]);
  await executor.disposeSessionRuntimes();
  await fs.disposeSessionRuntimes();
});

check("the confined write resident carries the row's denyReads masks", async () => {
  resetDenyReadsCache();
  const { fs } = makeFs({ denyReads: ["~/.ssh"] });
  fs.denyReadsProbe = async () => "d /home/andy/.ssh\n";
  fs.sandbox = coreStub(true);
  const agent = await fs.mutationAgent({ mode: "workspace-write", workspaceRoot: WORKSPACE });
  const prefix = /** @type {{ argvPrefix: string[] }} */ (/** @type {unknown} */ (agent)).argvPrefix;
  const dir = prefix.indexOf("/home/andy/.ssh");
  assert.ok(dir > 0 && prefix[dir - 1] === "--tmpfs" && prefix[dir + 1] === "--remount-ro", "the write resident's profile shadows the listed directory read-only");
});

check("a confined mutation with sessionSandbox runs in the masked runtime the command row shares", async () => {
  resetDenyReadsCache();
  const { fs } = makeFs({ sessionSandbox: true, denyReads: ["~/.ssh"] });
  const { executor } = makeExecutor({ sessionSandbox: true, denyReads: ["~/.ssh"] });
  fs.denyReadsProbe = async () => "d /home/andy/.ssh\n";
  executor.denyReadsProbe = async () => "d /home/andy/.ssh\n";
  fs.sandbox = coreStub(true);
  fs.sessionScopeProbe = async () => "ok";
  /** @type {Array<{ argvPrefix: string[] }>} */
  const spawns = [];
  const registry = new SessionRuntimes({
    spawnAgent: (options) => {
      spawns.push(options);
      return /** @type {WslAgent} */ (/** @type {unknown} */ ({ close: async () => {} }));
    },
    stopScope: () => {},
  });
  fs.sessionRuntimes = registry;
  executor.sessionRuntimes = registry;
  const policy = { mode: "workspace-write", workspaceRoot: WORKSPACE, sessionId: "session-deny-write" };
  const agent = await fs.mutationAgent(policy);
  const resolved = /** @type {Parameters<WslShellExecutor["sessionRuntimeFor"]>[1]} */ (/** @type {unknown} */ ({ workdir: WORKSPACE }));
  const shell = executor.sessionRuntimeFor(policy, resolved, DISTRO, [], [], false, await executor.denyMasksFor(DISTRO, "workspace-write", WORKSPACE));
  assert.ok(shell);
  assert.equal(agent, shell.agent, "the confined write runs on the command row's runtime agent");
  assert.equal(spawns.length, 1, "one runtime serves both rows");
  const prefix = spawns[0]?.argvPrefix ?? [];
  const dir = prefix.indexOf("/home/andy/.ssh");
  assert.deepEqual(prefix.slice(dir - 1, dir + 2), ["--tmpfs", "/home/andy/.ssh", "--remount-ro"], "the runtime's profile shadows the listed directory");
  await executor.disposeSessionRuntimes();
  await fs.disposeSessionRuntimes();
});

check("a confined write refuses a workspace or grant inside a denyReads path before any runtime", async () => {
  resetDenyReadsCache();
  // One provider per scenario, so each refusal can only come from the
  // argument under test: a fixture holding both would let a dropped
  // argument hide behind the other path's refusal.
  const wired = (/** @type {string[] | undefined} */ writableRoots, /** @type {unknown[]} */ acquired) => {
    const { fs } = makeFs({ sessionSandbox: true, writableRoots, denyReads: ["~/.ssh"] });
    fs.denyReadsProbe = async () => "d /home/andy/.ssh\n";
    fs.writableRootsProbe = async () => "";
    fs.sessionScopeProbe = async () => "ok";
    fs.sandbox = coreStub(true);
    fs.sessionRuntimes = /** @type {WslFileSystem["sessionRuntimes"]} */ (/** @type {unknown} */ ({
      /** @param {{ distro: string, sessionId?: string }} request - the runtime request. */
      acquire: (request) => {
        acquired.push(request);
        return { key: "fs-runtime", unit: "u", agent: asAgent({ exec: async () => ({ exitCode: 0, stdout: Buffer.alloc(0), stderr: Buffer.alloc(0), truncated: { stdout: false, stderr: false } }) }), distro: request.distro, wslPath: "wsl.exe", refs: 1, sessionId: request.sessionId ?? "" };
      },
      /** A scripted registry keeps everything it handed out. */
      holds: () => true,
      /** @param {string} key - the registry key. */
      release: async (key) => {},
    }));
    return fs;
  };
  // The command row's verdict and vocabulary: the peer's template names the
  // refused path's role, and the operator trims a different list for each.
  const invalidRoot = (/** @type {unknown} */ error, /** @type {string} */ subject) => error instanceof SandboxInvalidRootError
    && /** @type {{ message?: string }} */ (error).message?.startsWith(`Invalid ${subject} `) === true;
  /** @type {unknown[]} */
  const workspaceRuns = [];
  await assert.rejects(
    () => wired(undefined, workspaceRuns).mutationAgent({ mode: "workspace-write", workspaceRoot: "\\\\wsl.localhost\\ubuntu\\home\\andy\\.ssh\\proj" }),
    (error) => invalidRoot(error, "workspace directory"),
    "a workspace inside the list is refused",
  );
  assert.equal(workspaceRuns.length, 0, "no runtime is acquired for a write whose workspace is hidden");
  /** @type {unknown[]} */
  const grantRuns = [];
  await assert.rejects(
    () => wired(["/home/andy/.ssh/work"], grantRuns).mutationAgent({ mode: "workspace-write", workspaceRoot: WORKSPACE }),
    (error) => invalidRoot(error, "additional writable directory"),
    "a writable grant inside the list is refused",
  );
  assert.equal(grantRuns.length, 0, "no runtime is acquired for a write whose grant is hidden");
});

check("every read entry refuses a denied target before the substrate is reached", async () => {
  resetDenyReadsCache();
  // A `wslPath` that cannot spawn keeps the check hermetic: `watch` is the one
  // entry that arms a distro loop instead of calling the substrate, so a
  // missing guard there fails on a spawn error, never on a real distro.
  const { fs, substrate } = makeFs({ denyReads: ["~/.ssh"], wslPath: "definitely-not-wsl.exe" });
  fs.denyReadsProbe = async () => "d /home/andy/.ssh\n";
  // `proj/alias` is a symlink a command planted in the workspace: `lstat` takes
  // a path, not a target, and its verdict follows the physical path all the same.
  // Like the real substrate, `resolve` answers the PHYSICAL path as the display
  // path too — so a refusal naming the caller's spelling is a deliberate choice.
  const physical = (/** @type {string} */ linuxPath) => linuxPath.replace("/proj/alias", "/.ssh");
  substrate.resolve = async (linuxPath) => ({ displayPath: physical(linuxPath), targetKey: FsTargetKey(`\\\\wsl.localhost\\${DISTRO}${physical(linuxPath).replaceAll("/", "\\")}`) });
  const denied = { displayPath: "/home/andy/.ssh/id", targetKey: FsTargetKey(`\\\\wsl.localhost\\${DISTRO}\\home\\andy\\.ssh\\id`) };
  const directory = { displayPath: "/home/andy/.ssh", targetKey: FsTargetKey(`\\\\wsl.localhost\\${DISTRO}\\home\\andy\\.ssh`) };
  // A target resolved BEFORE the link existed, or built by hand: its key still
  // spells the path through the link, so only a fresh resolve sees `.ssh`.
  const stale = { displayPath: "/home/andy/proj/alias/id", targetKey: FsTargetKey(`\\\\wsl.localhost\\${DISTRO}\\home\\andy\\proj\\alias\\id`) };
  /** @type {string[]} */
  const reached = [];
  const substrateMethods = methodTable(substrate);
  for (const name of ["stat", "lstat", "readText", "streamText", "readBytes", "readByteRange", "listDir"]) {
    substrateMethods[name] = async () => {
      reached.push(name);
      throw new Error(`the substrate's ${name} must not be reached under a denied path`);
    };
  }
  /** @type {Array<[string, () => Promise<unknown>, string]>} */
  const entries = [
    ["stat", () => fs.stat(denied), denied.displayPath],
    ["lstat", () => fs.lstat("/home/andy/proj/alias/id"), "/home/andy/proj/alias/id"],
    ["readText", () => fs.readText(denied), denied.displayPath],
    ["streamText", () => fs.streamText(denied), denied.displayPath],
    ["readBytes", () => fs.readBytes(denied, undefined, 1024), denied.displayPath],
    ["readByteRange", () => fs.readByteRange(denied, { offset: 0, length: 4 }), denied.displayPath],
    ["listDir", () => fs.listDir(directory), directory.displayPath],
    ["watch", () => fs.watch(directory, () => {}, new AbortController().signal), directory.displayPath],
    ["readText through a stale target", () => fs.readText(stale), stale.displayPath],
  ];
  for (const [name, run, displayPath] of entries) {
    // The code AND the byte-identical text: the seam must deliver the refusal
    // as `readDeniedRefusal` wrote it, not re-wrapped as a substrate failure.
    await assert.rejects(
      run,
      (error) => error instanceof FsError && /** @type {{code?: string}} */ (error).code === "FS_READ_DENIED" && error.message === readDeniedRefusal(displayPath).message,
      `${name} refuses with the plugin's own code and text`,
    );
  }
  assert.equal(reached.length, 0, "a refused read never reaches the substrate");
  // The control: with the list on, a path outside it is still served.
  substrateMethods.lstat = async () => {
    reached.push("lstat");
    return { type: "file" };
  };
  assert.equal((await fs.lstat("/home/andy/proj/a.ts"))?.type, "file", "a path outside the list still lstats");
  assert.deepEqual(reached, ["lstat"]);
});

check("a watch target in another distro is refused by the distro fence before the deny list is probed", async () => {
  resetDenyReadsCache();
  // The unspawnable `wslPath` keeps a misplaced guard from reaching a distro.
  const { fs } = makeFs({ denyReads: ["~/.ssh"], wslPath: "definitely-not-wsl.exe" });
  let probes = 0;
  fs.denyReadsProbe = async () => {
    probes += 1;
    return "d /home/andy/.ssh\n";
  };
  await assert.rejects(
    () => fs.watch({ displayPath: "/home/andy/.ssh/id", targetKey: FsTargetKey("\\\\wsl.localhost\\debian\\home\\andy\\.ssh\\id") }, () => {}, new AbortController().signal),
    (error) => /** @type {{ code?: string }} */ (error).code === "FS_OUTSIDE_DISTRO",
  );
  assert.equal(probes, 0, "a pinned profile does not probe another distro for a target it refuses anyway");
});

check("sandbox: false reads a listed path without probing, like danger-full-access", async () => {
  resetDenyReadsCache();
  // The deployment default stays `workspace-write`: the sandbox switch alone
  // is what leaves this deployment unfenced, and the read must agree.
  const { fs, substrate } = makeFs({ sandbox: false, denyReads: ["~/.ssh"] });
  let probes = 0;
  fs.denyReadsProbe = async () => { probes += 1; return "d /home/andy/.ssh\n"; };
  substrate.readText = async () => "PRIVATE KEY";
  const key = await fs.resolve("/home/andy/.ssh/id");
  assert.equal(await fs.readText(key), "PRIVATE KEY", "an unfenced deployment reads a listed path");
  assert.equal(probes, 0);
  assert.equal(substrate.resolveCalls.length, 1, "the guard resolves nothing on an unfenced deployment");
});

check("a failed denyReads probe refuses the read instead of serving it un-denied", async () => {
  resetDenyReadsCache();
  const { fs, substrate } = makeFs({ denyReads: ["~/.ssh"] });
  fs.denyReadsProbe = async () => {
    throw new Error("no answer");
  };
  let reads = 0;
  substrate.readText = async () => {
    reads += 1;
    return "PRIVATE KEY";
  };
  // A path OUTSIDE the list: without the facts there is no way to tell, so the
  // read fails closed rather than risk a leak.
  const target = await fs.resolve("/home/andy/proj/a.ts");
  await assert.rejects(
    () => fs.readText(target),
    (error) => error instanceof FsError && /** @type {{code?: string}} */ (error).code === "FS_IO_ERROR",
  );
  assert.equal(reads, 0, "the substrate is never asked");
});

check("a failed denyReads probe reaches the seam as an FsError, for a change as for a read", async () => {
  resetDenyReadsCache();
  const { fs, substrate } = makeFs({ denyReads: ["~/proj/creds"] });
  fs.denyReadsProbe = async () => {
    throw new Error("no answer");
  };
  /** @type {string[]} */
  const unreached = [];
  methodTable(substrate).readText = async () => {
    unreached.push("readText");
    return "PRIVATE KEY";
  };
  methodTable(substrate).editText = async () => {
    unreached.push("editText");
    return editOutcome();
  };
  // The seam speaks `FsError`s: the resolver's own `SandboxUnavailableError`
  // must take that shape here, as it already does for a confined write. The
  // cause rides along, and the message keeps the part that names the list.
  const ioError = (/** @type {Error} */ error) => error instanceof FsError
    && /** @type {{code?: string}} */ (error).code === "FS_IO_ERROR"
    && error.message.includes("denyReads: could not read the distro's path facts (no answer)")
    && error.cause instanceof SandboxUnavailableError;
  const target = credsTarget();
  await assert.rejects(() => fs.readText(target), ioError, "a read reports the failure in the seam's own dialect");
  await assert.rejects(() => fs.editText(target, editOf("a")), ioError, "and so does a change, through the piece both guards share");
  assert.deepEqual(unreached, []);
});

check("a denyReads entry the probe refuses fails a read and a change as FS_IO_ERROR carrying the entry's refusal", async () => {
  resetDenyReadsCache();
  const { fs, substrate } = makeFs({ denyReads: ["~/.ssh"] });
  fs.denyReadsProbe = async () => "c 0\n";
  /** @type {string[]} */
  const unreached = [];
  methodTable(substrate).readText = async () => {
    unreached.push("readText");
    return "PLAIN";
  };
  methodTable(substrate).writeText = async () => {
    unreached.push("writeText");
    return { version: "v2", operation: "update", before: null, after: "content" };
  };
  // A path OUTSIDE the list: the list cannot be resolved at all, so no path
  // can be told apart from a listed one, and the guard fails closed.
  const target = await fs.resolve("/home/andy/proj/a.ts");
  const carries = (/** @type {unknown} */ error) => error instanceof FsError
    && /** @type {{ code?: string }} */ (error).code === "FS_IO_ERROR"
    && /** @type {{ cause?: unknown }} */ (error).cause instanceof SandboxInvalidRootError
    && /** @type {{ message?: string }} */ (error).message?.includes('Invalid denyReads entry "~/.ssh": it resolves to a path on a case-insensitive file system') === true
    // The refusal is the operator's to fix; nothing in it offers a wider mode.
    && /wider|escalat|permission mode/iu.test(/** @type {{ message?: string }} */ (error).message ?? "") === false;
  await assert.rejects(() => fs.readText(target), carries, "a read");
  await assert.rejects(() => fs.writeText(target, "content", { createMode: 0o644 }), carries, "and a change under workspace-write, before the workspace fence runs");
  assert.deepEqual(unreached, [], "the substrate is never reached");
});

check("a cancelled read keeps the seam's FS_ABORTED dialect with a deny list on", async () => {
  resetDenyReadsCache();
  const { fs, substrate } = makeFs({ denyReads: ["~/.ssh"] });
  let probes = 0;
  fs.denyReadsProbe = async () => {
    probes += 1;
    return "d /home/andy/.ssh\n";
  };
  // The real substrate answers an aborted signal before it reads. The mock
  // repeats that dialect, so what is under test is the guard's own handling:
  // handing the probe this signal would surface its RAW reason instead.
  /**
   * @param {{ displayPath: string }} target - the resolved target.
   * @param {AbortSignal} [signal] - the read's cancellation.
   * @returns {Promise<string>} the text, for a call that was not cancelled.
   */
  substrate.readText = async (target, signal) => {
    if (signal?.aborted) throw new FsCodedError("read aborted", "FS_ABORTED");
    return "PRIVATE KEY";
  };
  const aborted = () => AbortSignal.abort(new Error("caller cancelled"));
  const cancelled = (/** @type {unknown} */ error) => error instanceof FsError && /** @type {{code?: string}} */ (error).code === "FS_ABORTED";
  const target = await fs.resolve("/home/andy/proj/a.ts");
  await assert.rejects(() => fs.readText(target, aborted()), cancelled);
  // A HIDDEN target too: a cancelled call reports its cancellation, never the
  // guard's verdict — stepping aside is what keeps it from paying for the guard.
  const hidden = { displayPath: "/home/andy/.ssh/id", targetKey: FsTargetKey(`\\\\wsl.localhost\\${DISTRO}\\home\\andy\\.ssh\\id`) };
  await assert.rejects(() => fs.readText(hidden, aborted()), cancelled, "cancellation outranks the denial");
  assert.equal(probes, 0, "a cancelled read never reaches the probe");
  assert.equal(substrate.resolveCalls.length, 1, "and never resolves the target for the guard");
});

// --- the change guard: a hidden path is not to be written either ----------------

// The leak the change guard closes needs a list INSIDE the workspace — a legal
// configuration, the mask winning over the grant: the substrate reads through
// the UNCONFINED resident before it changes anything, so without the guard an
// edit answers differently for a matching and a missing string, and a move
// with a hunk set publishes what it read at a destination the list misses.
const CREDS = "/home/andy/proj/creds";
const credsTarget = () => ({ displayPath: `${CREDS}/id`, targetKey: FsTargetKey(`${WORKSPACE}\\creds\\id`) });
const editOf = (/** @type {string} */ oldString) => ({ oldString, newString: "b", replaceAll: false });
const editOutcome = () => ({ version: "v2", before: "PRIVATE KEY", after: "PRIVATE KEY" });

check("a move from a denied source inside the workspace is refused before the substrate reads it", async () => {
  resetDenyReadsCache();
  const { fs, substrate } = makeFs({ denyReads: ["~/proj/creds"] });
  fs.denyReadsProbe = async () => `d ${CREDS}\n`;
  /** @type {string[]} */
  const calls = [];
  methodTable(substrate).moveFile = async () => {
    calls.push("moveFile");
    // What the real substrate returns for a move with a hunk set: the source
    // stays (the kernel mask refuses its removal) and its text comes back.
    return { sourceBefore: "PRIVATE KEY", sourceDeleted: false, sourceFailure: { code: "FS_IO_ERROR", message: "read-only file system" }, destination: { operation: "create", version: "v2", before: null, after: "PRIVATE KEY" } };
  };
  const source = credsTarget();
  const destination = { displayPath: "/home/andy/proj/out.txt", targetKey: FsTargetKey(`${WORKSPACE}\\out.txt`) };
  await assert.rejects(
    () => fs.moveFile(source, destination, { hunks: [{ lineNumber: 1, oldLines: ["a"], newLines: ["b"], isEndOfFile: false }] }),
    (error) => error instanceof FsError && /** @type {{code?: string}} */ (error).code === "FS_READ_DENIED" && error.message === modifyDeniedRefusal(source.displayPath).message,
    "the source is refused by the plugin's own code and text",
  );
  assert.deepEqual(calls, [], "the substrate never reads the source, so no content can come back");
});

check("an edit of a denied target is refused before the substrate reads it", async () => {
  resetDenyReadsCache();
  const { fs, substrate } = makeFs({ denyReads: ["~/proj/creds"] });
  fs.denyReadsProbe = async () => `d ${CREDS}\n`;
  /** @type {string[]} */
  const calls = [];
  methodTable(substrate).editText = async () => {
    calls.push("editText");
    return editOutcome();
  };
  const target = credsTarget();
  await assert.rejects(
    () => fs.editText(target, editOf("a")),
    (error) => error instanceof FsError && /** @type {{code?: string}} */ (error).code === "FS_READ_DENIED" && error.message === modifyDeniedRefusal(target.displayPath).message,
    "the target is refused by the plugin's own code and text",
  );
  assert.deepEqual(calls, [], "nothing runs that could answer differently for a matching and a missing string");
});

check("a new file created inside a listed directory is refused before anything is written", async () => {
  resetDenyReadsCache();
  const { fs, substrate } = makeFs({ denyReads: ["~/proj/creds"] });
  fs.denyReadsProbe = async () => `d ${CREDS}\n`;
  // A small model of the distro — what exists, and one link a command planted
  // in the workspace — behind a `resolve` that answers the way the real
  // substrate does: a missing target by its nearest existing ancestor, with
  // the missing suffix left as written. An echo would not do: the spelling
  // `proj/link/new-key` is not in the list, only where it resolves to is.
  const existing = new Set(["/home", "/home/andy", "/home/andy/proj", CREDS]);
  const links = new Map([["/home/andy/proj/link", CREDS]]);
  /**
   * @param {string} linuxPath - the path to resolve.
   * @returns {Promise<{ displayPath: string, targetKey: FsTargetKey }>} the target, keyed by its physical path.
   */
  const resolve = async (linuxPath) => {
    let physical = "";
    let missing = false;
    for (const segment of linuxPath.split("/").filter(Boolean)) {
      const linked = links.get(`${physical}/${segment}`);
      if (!missing && linked !== undefined) {
        physical = linked;
        continue;
      }
      physical = `${physical}/${segment}`;
      if (!missing && !existing.has(physical)) missing = true;
    }
    return { displayPath: physical, targetKey: FsTargetKey(`\\\\wsl.localhost\\${DISTRO}${physical.replaceAll("/", "\\")}`) };
  };
  substrate.resolve = resolve;
  /** @type {string[]} */
  const written = [];
  methodTable(substrate).writeText = async (/** @type {unknown} */ raw) => {
    written.push(/** @type {{ displayPath: string }} */ (raw).displayPath);
    return { version: "v2", operation: "create", before: null, after: "content" };
  };
  // The target does not exist yet; through the link, its nearest existing
  // ancestor is the listed directory. Inside the workspace, so the fence
  // alone would let the write through.
  const refused = (/** @type {{ displayPath: string }} */ target) => (/** @type {unknown} */ error) => error instanceof FsError
    && /** @type {{ code?: string }} */ (error).code === "FS_READ_DENIED"
    && error.message === modifyDeniedRefusal(target.displayPath).message;
  const plain = await fs.resolve(`${CREDS}/new-key`);
  await assert.rejects(() => fs.writeText(plain, "content", { createMode: 0o644 }), refused(plain), "a new file straight inside the listed directory");
  const throughLink = await fs.resolve("/home/andy/proj/link/new-key");
  assert.equal(throughLink.displayPath, `${CREDS}/new-key`, "precondition: the missing file resolves under the listed directory");
  await assert.rejects(
    () => fs.writeText(throughLink, "content", { createMode: 0o644 }),
    refused(throughLink),
    "and one reached through a link, although nothing exists there yet — refused with the plugin's own code and text",
  );
  assert.deepEqual(written, [], "nothing was written");
  // Control: a new file beside the link, outside the list, is written.
  await fs.writeText(await fs.resolve("/home/andy/proj/new-file"), "content", { createMode: 0o644 });
  assert.deepEqual(written, ["/home/andy/proj/new-file"], "a new file outside the list still reaches the substrate");
});

check("under danger-full-access the change guard steps aside and the substrate is reached", async () => {
  resetDenyReadsCache();
  const { fs, substrate } = makeFs({ denyReads: ["~/proj/creds"] });
  let probes = 0;
  fs.denyReadsProbe = async () => {
    probes += 1;
    return `d ${CREDS}\n`;
  };
  /** @type {string[]} */
  const reached = [];
  methodTable(substrate).editText = async () => {
    reached.push("editText");
    return editOutcome();
  };
  // The target the previous check refused, this time under the call's own
  // escalated policy: no sandbox, no masks — the command plane's rule too.
  const outcome = await fs.editText(credsTarget(), editOf("a"), undefined, undefined, { mode: "danger-full-access", workspaceRoot: WORKSPACE });
  assert.equal(outcome.before, "PRIVATE KEY");
  assert.deepEqual(reached, ["editText"]);
  assert.equal(probes, 0, "an escalated change does not resolve the list");
});

check("a workspace-write call is guarded whatever the deployment default mode is", async () => {
  resetDenyReadsCache();
  // The mirror of the escalated call: the deployment defaults to
  // `danger-full-access`, and this one call narrows itself to `workspace-write`.
  const { fs, substrate } = makeFs({ policy: { mode: "danger-full-access", workspaceRoot: WORKSPACE }, denyReads: ["~/proj/creds"] });
  fs.denyReadsProbe = async () => `d ${CREDS}\n`;
  /** @type {string[]} */
  const reached = [];
  methodTable(substrate).editText = async () => {
    reached.push("editText");
    return editOutcome();
  };
  await assert.rejects(
    () => fs.editText(credsTarget(), editOf("a"), undefined, undefined, { mode: "workspace-write", workspaceRoot: WORKSPACE }),
    (error) => error instanceof FsError && /** @type {{code?: string}} */ (error).code === "FS_READ_DENIED",
    "the change guard follows the call's policy",
  );
  assert.deepEqual(reached, []);
  // The two guards read the mode from different places: a read has no policy
  // of its own, so under this deployment it follows the default and is served.
  substrate.readText = async () => "PLAIN";
  assert.equal(await fs.readText(credsTarget()), "PLAIN", "the read guard follows the deployment default");
});

check("every change entry refuses a denied endpoint before the substrate is reached", async () => {
  resetDenyReadsCache();
  const { fs, substrate } = makeFs({ denyReads: ["~/.ssh"] });
  fs.denyReadsProbe = async () => "d /home/andy/.ssh\n";
  // `proj/alias` is a link a command planted in the workspace: through it the
  // hidden path is `~/.ssh`, OUTSIDE the workspace. Like the real substrate,
  // `resolve` answers the physical path as the display path too.
  const physical = (/** @type {string} */ linuxPath) => linuxPath.replace("/proj/alias", "/.ssh");
  substrate.resolve = async (linuxPath) => ({ displayPath: physical(linuxPath), targetKey: FsTargetKey(`\\\\wsl.localhost\\${DISTRO}${physical(linuxPath).replaceAll("/", "\\")}`) });
  const denied = { displayPath: "/home/andy/proj/alias/id", targetKey: FsTargetKey(`\\\\wsl.localhost\\${DISTRO}\\home\\andy\\proj\\alias\\id`) };
  const inside = { displayPath: "/home/andy/proj/out.txt", targetKey: FsTargetKey(`${WORKSPACE}\\out.txt`) };
  /** @type {string[]} */
  const reached = [];
  const methods = methodTable(substrate);
  for (const name of ["writeText", "writeBytes", "editText", "patchText", "deleteFile", "moveFile"]) {
    methods[name] = async () => {
      reached.push(name);
      throw new Error(`the substrate's ${name} must not be reached under a denied path`);
    };
  }
  const hunks = [{ lineNumber: 1, oldLines: ["a"], newLines: ["b"], isEndOfFile: false }];
  /** @type {Array<[string, () => Promise<unknown>]>} */
  const entries = [
    ["writeText", () => fs.writeText(denied, "content", { createMode: 0o644 })],
    ["writeBytes", () => fs.writeBytes(denied, new Uint8Array(0), { createMode: 0o644 })],
    ["editText", () => fs.editText(denied, editOf("a"))],
    ["patchText", () => fs.patchText(denied, hunks)],
    ["deleteFile", () => fs.deleteFile(denied)],
    ["moveFile, source", () => fs.moveFile(denied, inside, { hunks })],
    ["moveFile, destination", () => fs.moveFile(inside, denied, {})],
  ];
  for (const [name, run] of entries) {
    await assert.rejects(
      run,
      (error) => error instanceof FsError && /** @type {{code?: string}} */ (error).code === "FS_READ_DENIED" && error.message === modifyDeniedRefusal(denied.displayPath).message,
      `${name} refuses with the plugin's own code and text`,
    );
  }
  assert.equal(reached.length, 0, "a refused change never reaches the substrate");
});

check("the deny refusal comes before the workspace fence, so no wider mode is offered", async () => {
  resetDenyReadsCache();
  const { fs, substrate } = makeFs({ denyReads: ["~/.ssh"] });
  fs.denyReadsProbe = async () => "d /home/andy/.ssh\n";
  /** @type {string[]} */
  const reached = [];
  methodTable(substrate).writeText = async () => {
    reached.push("writeText");
    throw new Error("must not be reached");
  };
  // A hidden path outside the workspace sits behind two refusals. The fence's
  // (`FS_SANDBOX_DENIED`) is the one the tool layer turns into an escalation
  // offer — the wrong remedy for an operator's list — so the deny guard runs first.
  const outside = { displayPath: "/home/andy/.ssh/id", targetKey: FsTargetKey(`\\\\wsl.localhost\\${DISTRO}\\home\\andy\\.ssh\\id`) };
  await assert.rejects(
    () => fs.writeText(outside, "content", { createMode: 0o644 }),
    (error) => error instanceof FsError && /** @type {{code?: string}} */ (error).code === "FS_READ_DENIED" && error.message === modifyDeniedRefusal(outside.displayPath).message,
  );
  assert.deepEqual(reached, []);
});

check("read-only keeps its own mode refusal first and never consults the deny list", async () => {
  resetDenyReadsCache();
  const { fs, substrate } = makeFs({ policy: { mode: "read-only", workspaceRoot: WORKSPACE }, denyReads: ["~/proj/creds"] });
  let probes = 0;
  fs.denyReadsProbe = async () => {
    probes += 1;
    return `d ${CREDS}\n`;
  };
  /** @type {string[]} */
  const reached = [];
  methodTable(substrate).writeText = async () => {
    reached.push("writeText");
    throw new Error("must not be reached");
  };
  await assert.rejects(
    () => fs.writeText(credsTarget(), "content", { createMode: 0o644 }),
    (error) => error instanceof FsError && /** @type {{code?: string}} */ (error).code === "FS_SANDBOX_DENIED" && error.message === 'cannot write "/home/andy/proj/creds/id": file access denied under read-only mode',
    "the read-only refusal is unchanged, for a hidden target as for any other",
  );
  assert.equal(probes, 0, "the mode refusal needs no facts from the distro");
  assert.equal(substrate.resolveCalls.length, 0, "and resolves nothing");
  assert.deepEqual(reached, []);
});

check("without denyReads a change adds no round trip, and an unfenced deployment resolves no list", async () => {
  resetDenyReadsCache();
  const { fs, substrate } = makeFs();
  let probes = 0;
  fs.denyReadsProbe = async () => {
    probes += 1;
    return "";
  };
  methodTable(substrate).writeText = async () => ({ version: "v2", operation: "update", before: null, after: "content" });
  const target = { displayPath: "/home/andy/proj/a.ts", targetKey: FsTargetKey(`${WORKSPACE}\\a.ts`) };
  await fs.writeText(target, "content", { createMode: 0o644 });
  assert.equal(substrate.resolveCalls.length, 1, "only the fence's own resolve runs when the list is empty");
  assert.equal(probes, 0);
  // `sandbox: false` with a list on: the deployment default stays `workspace-write`,
  // so the change guard is asked — and the stance answers before any probe or resolve.
  const { fs: open, substrate: openSubstrate } = makeFs({ sandbox: false, denyReads: ["~/proj/creds"] });
  let openProbes = 0;
  open.denyReadsProbe = async () => {
    openProbes += 1;
    return `d ${CREDS}\n`;
  };
  methodTable(openSubstrate).writeText = async () => ({ version: "v2", operation: "update", before: null, after: "content" });
  await open.writeText(credsTarget(), "content", { createMode: 0o644 });
  assert.equal(openProbes, 0, "an unfenced deployment resolves no list");
  assert.equal(openSubstrate.resolveCalls.length, 0, "and resolves nothing: the fence is off");
});

check("the shell and filesystem runtime profiles honor maskInterop", async () => {
  const { fs } = makeFs({ sessionSandbox: true, socketIsolation: "strict" });
  const { executor } = makeExecutor({ sessionSandbox: true, socketIsolation: "strict" });
  /** @type {Array<{ argvPrefix: string[] }>} */
  const spawns = [];
  const registry = new SessionRuntimes({
    spawnAgent: (options) => {
      spawns.push(options);
      return /** @type {WslAgent} */ (/** @type {unknown} */ ({ close: async () => {} }));
    },
    stopScope: () => {},
  });
  fs.sessionRuntimes = registry;
  executor.sessionRuntimes = registry;
  const resolved = /** @type {Parameters<WslShellExecutor["sessionRuntimeFor"]>[1]} */ (/** @type {unknown} */ ({ workdir: WORKSPACE }));
  const policy = { mode: "workspace-write", workspaceRoot: WORKSPACE, sessionId: "session-interop" };
  const shell = executor.sessionRuntimeFor(policy, resolved, DISTRO, [], [], true);
  const fsEntry = fs.sessionRuntimeFor(policy, DISTRO, [], [], true);
  assert.ok(shell);
  assert.equal(shell, fsEntry, "the command and write rows share the interop-masked runtime");
  const prefix = spawns[0]?.argvPrefix ?? [];
  const index = prefix.indexOf("/run/WSL");
  assert.ok(index > 0 && prefix[index - 1] === "--tmpfs", "the runtime shadows the interop transport");
  await executor.disposeSessionRuntimes();
  await fs.disposeSessionRuntimes();
});

check("worldPath mints the pinned distro's UNC for a Linux path", async () => {
  const { fs } = makeFs();
  assert.equal(await fs.worldPath("/home/andy/proj/a.ts"), "\\\\wsl.localhost\\ubuntu\\home\\andy\\proj\\a.ts");
});

check("another distro's UNC is refused as a configuration fence, not a denial", async () => {
  const { fs } = makeFs();
  await assert.rejects(
    () => fs.worldPath("\\\\wsl.localhost\\debian\\etc\\hostname"),
    (error) => /** @type {{ code?: string }} */ (error).code === "FS_OUTSIDE_DISTRO" && !(error instanceof FsError === false),
  );
  try {
    await fs.worldPath("\\\\wsl.localhost\\debian\\etc\\hostname");
  } catch (error) {
    assert.equal(/** @type {{ code?: string }} */ (error).code, "FS_OUTSIDE_DISTRO", "no wider permission lifts this: it is not FS_SANDBOX_DENIED");
  }
});

check("restrictToDistro: false lets the foreign UNC through", async () => {
  const { fs } = makeFs({ restrictToDistro: false });
  assert.equal(await fs.worldPath("\\\\wsl.localhost\\debian\\etc\\hostname"), "\\\\wsl.localhost\\debian\\etc\\hostname");
});

check("auto routing follows a workspace UNC instead of the pinned distro", async () => {
  const { fs } = makeFs({ distro: "" });
  const debian = "\\\\wsl.localhost\\debian\\home\\andy\\proj";
  assert.equal(await fs.worldPath(debian), debian, "the workspace distro wins over the unstated default");
  assert.equal(await fs.distroForTarget({ targetKey: FsTargetKey(`${debian}\\a.ts`), displayPath: "/home/andy/proj/a.ts" }), "debian");
  assert.equal(fs.processPathFromHostPath(`${debian}\\a.ts`), `${debian}\\a.ts`, "a UNC maps without resolving WSL's default");
  const fake = { distro: "debian" };
  fs.agentSubstrates.set("debian", /** @type {never} */ (fake));
  assert.equal(await fs.agentSubstrateFor("debian"), fake, "the Debian target addresses its own substrate");
});

check("auto resolve sends a Debian path to the Debian substrate", async () => {
  const { fs } = makeFs({ distro: "" });
  /** @type {string[]} */
  const seen = [];
  const substrate = {
    resolve: async (/** @type {string} */ linuxPath) => {
      seen.push(linuxPath);
      return { displayPath: linuxPath, targetKey: FsTargetKey(`\\\\wsl.localhost\\debian${linuxPath.replaceAll("/", "\\")}`) };
    },
  };
  fs.agentSubstrates.set("debian", /** @type {never} */ (substrate));
  const target = await fs.resolve("\\\\wsl.localhost\\debian\\home\\andy\\proj");
  assert.deepEqual(seen, ["/home/andy/proj"], "the Debian substrate receives the Linux coordinate");
  assert.equal(target.targetKey, "\\\\wsl.localhost\\debian\\home\\andy\\proj");
});

check("processPathFromHostPath maps synchronously and closes the consumers' round trip", async () => {
  const { fs } = makeFs();
  const hostPath = `${WORKSPACE}\\a.ts`;
  // The upstream contract is synchronous, and its consumers (spill-policy's
  // attachment mapping, the session controller's and the UI's path
  // verification) compare the result against `undefined` WITHOUT awaiting: a
  // Promise here maps nothing at all.
  const mapped = fs.processPathFromHostPath(hostPath);
  assert.equal(mapped, hostPath, "a value, not a Promise");
  assert.ok(mapped !== undefined, "narrowing: the mapped value is a path here");
  const target = await fs.resolve(mapped);
  assert.equal(fs.processPath(target), hostPath, "map → resolve → processPath returns the host path back");
});

check("processPathFromHostPath maps a UNC without the default, but not a cold non-UNC path", async () => {
  const foreign = `${WORKSPACE.replace("ubuntu", "debian")}\\a.ts`;
  assert.equal(makeFs().fs.processPathFromHostPath(foreign), undefined, "another distro's share is not this backend's to map (the async path refuses loudly)");
  const cold = makeFs();
  cold.fs.resolvedDistro = "";
  assert.equal(cold.fs.processPathFromHostPath(`${WORKSPACE}\\a.ts`), `${WORKSPACE}\\a.ts`, "a UNC names its distro; the default cache is not needed");
  const auto = makeFs({ distro: "" });
  auto.fs.resolvedDistro = "";
  assert.equal(auto.fs.processPathFromHostPath("C:\\proj\\a.ts"), undefined, "a cold non-UNC path has no distro evidence yet");
  const relative = makeFs();
  assert.equal(relative.fs.processPathFromHostPath("src/a.ts"), undefined, "a relative path with no cwd and no known home has no base");
  relative.fs.resolvedHomes.set(DISTRO, "/home/andy");
  assert.equal(relative.fs.processPathFromHostPath("src/a.ts"), "\\\\wsl.localhost\\ubuntu\\home\\andy\\src\\a.ts", "a known home gives it the base");
});

check("resolve routes the Linux spelling to the substrate and maps its refusals", async () => {
  const { fs, substrate } = makeFs();
  const target = await fs.resolve("/home/andy/proj");
  assert.deepEqual(substrate.resolveCalls, ["/home/andy/proj"], "the substrate receives the distro coordinate");
  assert.equal(target.displayPath, "/home/andy/proj");
  substrate.resolve = async () => {
    throw new FsCodedError(`cannot list "/gone": not found`, "FS_NOT_FOUND");
  };
  await assert.rejects(() => fs.resolve("/gone"), (error) => /** @type {{ code?: string }} */ (error).code === "FS_NOT_FOUND", "the peer dialect is preserved");
});

check("displayPath round-trips through a host consumer's win32 path.join (the skill-filesystem shape)", async () => {
  // Upstream skill-filesystem lists a root, takes each entry's displayPath,
  // appends SKILL.md with the HOST's path.join and resolves that again. On a
  // Windows host that turns a Linux displayPath into a drive-less
  // `\home\andy\...` form; it must come back as the Linux path it came from.
  const { fs, substrate } = makeFs();
  const dir = await fs.resolve("/home/andy/proj/.agents/skills/archify-probe");
  const joined = pathWin32.join(dir.displayPath, "SKILL.md");
  assert.equal(joined, "\\home\\andy\\proj\\.agents\\skills\\archify-probe\\SKILL.md", "precondition: the host join loses the POSIX spelling");
  const file = await fs.resolve(joined);
  assert.equal(substrate.resolveCalls.at(-1), "/home/andy/proj/.agents/skills/archify-probe/SKILL.md", "the substrate receives the Linux coordinate, not the joined one");
  assert.equal(file.displayPath, "/home/andy/proj/.agents/skills/archify-probe/SKILL.md");
  // The user skills root is a host drive mapped into the distro; its
  // displayPath is the /mnt/<drive> form and round-trips the same way.
  const mount = await fs.resolve("C:\\Users\\andyz\\.agents\\skills\\archify");
  assert.equal(mount.displayPath, "/mnt/c/Users/andyz/.agents/skills/archify");
  const mountFile = await fs.resolve(pathWin32.join(mount.displayPath, "SKILL.md"));
  assert.equal(substrate.resolveCalls.at(-1), "/mnt/c/Users/andyz/.agents/skills/archify/SKILL.md");
  assert.equal(mountFile.displayPath, "/mnt/c/Users/andyz/.agents/skills/archify/SKILL.md");
  // A drive path and a UNC are already host spellings and pass through as-is.
  assert.equal(await fs.resolve(pathWin32.join("C:\\proj", "SKILL.md")).then((t) => substrate.resolveCalls.at(-1)), "/mnt/c/proj/SKILL.md");
  assert.equal(await fs.resolve(pathWin32.join(`${WORKSPACE}\\skills`, "SKILL.md")).then((t) => substrate.resolveCalls.at(-1)), "/home/andy/proj/skills/SKILL.md");
});

check("checkedTarget passes the target through untouched when the sandbox is off", async () => {
  const { fs, substrate } = makeFs({ sandbox: false });
  const target = { displayPath: "/etc/shadow", targetKey: FsTargetKey("\\\\wsl.localhost\\ubuntu\\etc\\shadow") };
  const out = await fs.checkedTarget(target, { mode: "read-only", workspaceRoot: WORKSPACE });
  assert.equal(out, target);
  assert.deepEqual(substrate.resolveCalls, [], "no policy machinery ran");
});

check("read-only denies a mutation outright; danger-full-access is the approved escalation", async () => {
  const { fs } = makeFs();
  const target = { displayPath: "/home/andy/proj/a.ts", targetKey: FsTargetKey(`${WORKSPACE}\\a.ts`) };
  await assert.rejects(
    () => fs.checkedTarget(target, { mode: "read-only", workspaceRoot: WORKSPACE }),
    (error) => /** @type {{ code?: string }} */ (error).code === "FS_SANDBOX_DENIED",
  );
  const out = await fs.checkedTarget(target, { mode: "danger-full-access", workspaceRoot: WORKSPACE });
  assert.equal(out, target, "the escalation is not fenced");
});

check("workspace-write re-resolves and accepts a target under the workspace root", async () => {
  const { fs, substrate } = makeFs();
  const target = { displayPath: "/home/andy/proj/a.ts", targetKey: FsTargetKey(`${WORKSPACE}\\a.ts`) };
  const fresh = await fs.checkedTarget(target, { mode: "workspace-write", workspaceRoot: WORKSPACE });
  assert.deepEqual(substrate.resolveCalls, ["/home/andy/proj/a.ts"], "the re-resolve is the check: the identity checked is the identity mutated");
  assert.equal(fresh.displayPath, "/home/andy/proj/a.ts");
});

check("workspace-write refuses a target outside every writable root", async () => {
  const { fs, substrate } = makeFs();
  substrate.resolve = async (linuxPath) => ({
    displayPath: linuxPath,
    targetKey: FsTargetKey(`\\\\wsl.localhost\\${DISTRO}${linuxPath.replaceAll("/", "\\")}`),
  });
  const target = { displayPath: "/etc/passwd", targetKey: FsTargetKey("\\\\wsl.localhost\\ubuntu\\etc\\passwd") };
  await assert.rejects(
    () => fs.checkedTarget(target, { mode: "workspace-write", workspaceRoot: WORKSPACE }),
    (error) => /** @type {{ code?: string }} */ (error).code === "FS_SANDBOX_DENIED",
  );
});

check("a configured cache root is fenced and bound for confined mutations", async () => {
  const { fs } = makeFs({ writableRoots: ["/home/andy/.npm"] });
  fs.sandbox = coreStub(true);
  fs.resolvedDistro = DISTRO;
  fs.resolvedHomes.set(DISTRO, "/home/andy");
  fs.writableRootsProbe = async () => "";
  const target = { displayPath: "/home/andy/.npm/a.tgz", targetKey: FsTargetKey("\\\\wsl.localhost\\ubuntu\\home\\andy\\.npm\\a.tgz") };
  const fresh = await fs.checkedTarget(target, { mode: "workspace-write", workspaceRoot: WORKSPACE });
  assert.equal(fresh.displayPath, "/home/andy/.npm/a.tgz", "the fence accepts the granted root");
  const agent = await fs.mutationAgent({ mode: "workspace-write", workspaceRoot: WORKSPACE });
  assert.ok(agent.argvPrefix.includes("/home/andy/.npm"), "the confined resident binds the same root the fence accepted");
});

check("the fence check resolves the roots without running the physical probe", async () => {
  const { fs } = makeFs({ writableRoots: ["/home/andy/.npm"] });
  fs.sandbox = coreStub(true);
  fs.resolvedDistro = DISTRO;
  fs.resolvedHomes.set(DISTRO, "/home/andy");
  fs.writableRootsProbe = async () => {
    throw new Error("the fence check must not spawn wsl.exe");
  };
  const target = { displayPath: "/home/andy/.npm/a.tgz", targetKey: FsTargetKey("\\\\wsl.localhost\\ubuntu\\home\\andy\\.npm\\a.tgz") };
  const fresh = await fs.checkedTarget(target, { mode: "workspace-write", workspaceRoot: WORKSPACE });
  assert.equal(fresh.displayPath, "/home/andy/.npm/a.tgz", "the fence accepts the grant; the probe belongs to the write that binds it");
});

check("a shared-policy Layer B placeholder root normalizes through the filesystem's remote store", async () => {
  const store = mkdtempSync(join(tmpdir(), "dsh-wsl-fs-placeholder-"));
  try {
    const placeholder = join(store, "0123456789abcdef", "proj");
    mkdirSync(placeholder, { recursive: true });
    writeFileSync(join(store, "0123456789abcdef.json"), JSON.stringify({ host: "wsl-ubuntu", cwd: "/home/andy/proj", directory: "proj" }));
    const { fs } = makeFs({ remoteWorkspaceStore: store });
    const roots = await fs.writableRootsFor(DISTRO, {
      mode: "workspace-write",
      workspaceRoot: WORKSPACE,
      additionalWritableRoots: [placeholder],
    }, false);
    assert.deepEqual(roots, [], "the placeholder maps to the workspace itself and adds no writable root");
  } finally {
    rmSync(store, { recursive: true, force: true });
  }
});

check("peerError preserves the coded dialect and downgrades agent loss to I/O", () => {
  const { fs } = makeFs();
  const coded = fs.peerError(new FsCodedError("cannot write \"/x\": stale", "FS_STALE_VERSION"));
  assert.equal(coded.code, "FS_STALE_VERSION");
  assert.ok(coded.cause instanceof FsCodedError);
  const lost = fs.peerError(new SandboxUnavailableError("workspace-write", "bwrap missing"));
  assert.equal(lost.code, "FS_IO_ERROR");
  const out = fs.peerError(new Error("agent exited again; falling back permanently"));
  assert.equal(out.code, "FS_IO_ERROR", "an agent that is out reads as the substrate's I/O error");
});

check("the read and write delegations ride the substrate and map refusals", async () => {
  const { fs, substrate } = makeFs();
  const target = { displayPath: "/home/andy/proj/a.ts", targetKey: FsTargetKey(`${WORKSPACE}\\a.ts`) };
  /** @type {string[]} */
  const calls = [];
  const substrateMethods = methodTable(substrate);
  const fsMethods = methodTable(fs);
  /** @type {Array<[string, () => Promise<unknown>, unknown[]]>} */
  const delegations = [
    ["stat", async () => ({ type: "file", version: "v1" }), [target]],
    ["lstat", async () => ({ type: "file" }), ["/home/andy/proj/a.ts"]],
    ["readText", async () => "text", [target]],
    ["streamText", async () => ({ [Symbol.asyncIterator]: function* () {} }), [target]],
    ["readBytes", async () => new Uint8Array(0), [target, undefined, 1024]],
    ["readByteRange", async () => new Uint8Array(0), [target, { offset: 0, length: 4 }]],
    ["listDir", async () => [], [target]],
    ["writeText", async () => ({ version: "v2" }), [target, "content", undefined]],
    ["editText", async () => ({ version: "v3" }), [target, { oldString: "a", newString: "b" }, undefined]],
  ];
  for (const [name, stub, args] of delegations) {
    const method = fsMethods[name]?.bind(fs);
    assert.ok(typeof method === "function", `${name} exists on the fs`);
    const expected = await stub();
    substrateMethods[name] = async () => {
      calls.push(name);
      return expected;
    };
    const result = await method(...args);
    // The wrapper is a pass-through: the substrate's own answer (by identity,
    // so a transformed or reconstructed result fails too) is what the route
    // returns. `streamText` alone is wrapped in a relay generator so errors
    // raised DURING iteration still leave in the peer's shape.
    if (name === "streamText") {
      assert.notEqual(result, expected, "the stream is relayed, not handed out raw");
      const chunks = [];
      const stream = /** @type {AsyncIterable<unknown>} */ (result);
      for await (const chunk of stream) chunks.push(chunk);
      assert.deepEqual(chunks, [], "the relay yields the substrate's chunks");
    } else {
      assert.equal(result, expected, `${name} returns the substrate's answer`);
    }
  }
  assert.deepEqual(calls, ["stat", "lstat", "readText", "streamText", "readBytes", "readByteRange", "listDir", "writeText", "editText"]);
  // A refusal from the substrate surfaces in the peer dialect, on EVERY route:
  // each catch is its own mapping branch, and one lost mapping is the
  // RES-field bug class that lived here before.
  /** @type {Array<[string, unknown[]]>} */
  const refusals = [
    ["stat", [target]],
    ["lstat", ["/home/andy/proj/a.ts"]],
    ["readText", [target]],
    ["streamText", [target]],
    ["readBytes", [target, undefined, 1024]],
    ["readByteRange", [target, { offset: 0, length: 4 }]],
    ["listDir", [target]],
    ["writeText", [target, "content", undefined]],
    ["editText", [target, { oldString: "a", newString: "b" }, undefined]],
  ];
  for (const [name, refusalArgs] of refusals) {
    const method = fsMethods[name]?.bind(fs);
    assert.ok(typeof method === "function", `${name} exists on the fs`);
    substrateMethods[name] = async () => {
      throw new FsCodedError(`cannot ${name} "/x": stale`, "FS_STALE_VERSION");
    };
    await assert.rejects(
      () => (name === "streamText"
        ? (async () => {
          const stream = /** @type {AsyncIterable<unknown>} */ (await method(...refusalArgs));
          for await (const chunk of stream) void chunk;
        })()
        : method(...refusalArgs)),
      (error) => /** @type {{ code?: string }} */ (error).code === "FS_STALE_VERSION",
      `${name} maps refusals`,
    );
  }
});

check("writeText fences the mutation through checkedTarget before publishing", async () => {
  const { fs, substrate } = makeFs();
  substrate.writeText = async (fenced) => {
    assert.equal(fenced.displayPath, "/home/andy/proj/a.ts", "the checked identity is the mutated identity");
    return { version: "v2", operation: "update" };
  };
  const target = { displayPath: "/home/andy/proj/a.ts", targetKey: FsTargetKey(`${WORKSPACE}\\a.ts`) };
  const outcome = await fs.writeText(target, "content", { createMode: 0o644 }, undefined, { mode: "workspace-write", workspaceRoot: WORKSPACE });
  assert.equal(outcome.version, "v2");
  // A read-only policy denies before the substrate is ever reached.
  substrate.writeText = async () => {
    throw new Error("must not be reached");
  };
  await assert.rejects(
    () => fs.writeText(target, "content", { createMode: 0o644 }, undefined, { mode: "read-only", workspaceRoot: WORKSPACE }),
    (error) => /** @type {{ code?: string }} */ (error).code === "FS_SANDBOX_DENIED",
  );
});

check("watch refuses a target that is not a distro path before arming", async () => {
  const { fs } = makeFs();
  await assert.rejects(
    () => fs.watch({ displayPath: "C:\\x", targetKey: FsTargetKey("C:\\x") }, () => {}, new AbortController().signal),
    (error) => /** @type {{ code?: string }} */ (error).code === "FS_IO_ERROR",
  );
});

check("watch refuses a foreign distro target under a pin before arming", async () => {
  const { fs } = makeFs();
  await assert.rejects(
    () => fs.watch(
      { displayPath: "/home/andy/proj", targetKey: FsTargetKey("\\\\wsl.localhost\\debian\\home\\andy\\proj") },
      () => {},
      new AbortController().signal,
    ),
    (error) => /** @type {{ code?: string }} */ (error).code === "FS_OUTSIDE_DISTRO",
  );
});

check("a confined mutation without bwrap refuses with the bootstrap remedy", async () => {
  const { fs } = makeFs();
  fs.sandbox = coreStub(false);
  await assert.rejects(
    () => fs.mutationAgent({ mode: "workspace-write", workspaceRoot: WORKSPACE }),
    (error) => error instanceof SandboxUnavailableError,
  );
  try {
    await fs.mutationAgent({ mode: "workspace-write", workspaceRoot: WORKSPACE });
  } catch (error) {
    assert.match(/** @type {Error} */ (error).message, /bootstrap\.sh/, "the message carries the install command");
  }
});

check("a confined mutation with bwrap addresses the confined resident; escalation does not", async () => {
  const { fs } = makeFs();
  fs.sandbox = coreStub(true);
  const confined = await fs.mutationAgent({ mode: "workspace-write", workspaceRoot: WORKSPACE });
  assert.ok(confined instanceof WslAgent);
  assert.ok(confined.argvPrefix.length > 0, "the confined resident's whole lifetime runs inside the profile");
  const plain = await fs.mutationAgent({ mode: "danger-full-access", workspaceRoot: WORKSPACE });
  assert.equal(plain.argvPrefix.length, 0, "an escalated write means the plain resident");
});

// --- the executor's agent path ---------------------------------------------

check("the executor reports its mode through sandboxMode", () => {
  assert.equal(makeExecutor({ sandbox: true }).executor.sandboxMode, "workspace-write");
  assert.equal(makeExecutor({ sandbox: false }).executor.sandboxMode, undefined);
});

check("interopVisibility reaches the per-command confinement, not only the session runtime", async () => {
  /** @type {{ mode: "workspace-write", workspaceRoot: string }} */
  const policy = { mode: "workspace-write", workspaceRoot: WORKSPACE };
  const ctx = new Context();
  ctx.provide("sandboxPolicy", { defaultMode: policy.mode, resolve: () => policy });
  const executor = new WslShellExecutor(ctx, WslShellExecutor.Config({
    distro: DISTRO,
    shell: "/bin/zsh",
    sandbox: true,
    agent: true,
    sessionSandbox: false,
    agentBackend: "shell",
    interopVisibility: "masked",
  }));
  const sandbox = executor.sandbox;
  assert.ok(sandbox, "the sandbox core exists while sandbox is on");
  // The per-command profile is built here, not in a session runtime; the two
  // distro round trips (the bwrap probe and the workspace physical check) are
  // substituted so nothing spawns wsl.exe.
  sandbox.usable = async () => true;
  sandbox.checkWorkspaceRoot = async () => {};
  const confined = await sandbox.confine(["sh", "-c", "true"], policy, { distro: DISTRO });
  const mnt = confined.argv.indexOf("/mnt");
  assert.notEqual(mnt, -1, "the per-command profile shadows the drive");
  assert.equal(confined.argv[mnt - 1], "--tmpfs", "the mask is an empty tmpfs");
  assert.equal(confined.windowsDrive, "masked");
});

check("a configured shell needs no cache; a failed probe refuses loudly and is not pinned", async () => {
  const { executor } = makeExecutor();
  assert.equal(await executor.shell(), "/bin/zsh");
  assert.equal(await executor.shellFor("other-distro"), "/bin/zsh", "the configured shell applies to every distro");
  assert.equal(executor.resolvedShells.size, 0, "a configured shell skips the probe cache");
  // Empty config with both probes failing (a wslPath that cannot spawn):
  // the command must refuse rather than quietly run under bash, and the
  // cache must stay empty so a later call — a warm distro, a fixed path —
  // resolves the real shell.
  const ctx = new Context();
  ctx.provide("sandboxPolicy", { defaultMode: "workspace-write", resolve: () => ({ mode: "workspace-write", workspaceRoot: WORKSPACE }) });
  const retrying = new WslShellExecutor(ctx, WslShellExecutor.Config({
    distro: DISTRO,
    shell: "",
    sandbox: true,
    agent: true,
    agentBackend: "shell",
    wslPath: "definitely-not-wsl.exe",
  }));
  await assert.rejects(
    () => retrying.shell(),
    /** @param {Error} error */ (error) => {
      assert.match(error.message, /no usable shell/, "the refusal names the failure");
      assert.match(error.message, new RegExp(`"${DISTRO}"`), "the refusal names the distro");
      assert.match(error.message, /`shell` at an existing absolute path/, "the refusal names the way out");
      return true;
    },
  );
  assert.equal(retrying.resolvedShells.size, 0, "the failure is not cached: the next call retries");
  // The same refusal on the per-distro resolver, whose probe runs directly.
  await assert.rejects(() => retrying.shellFor("other-distro"), /no usable shell/);
  assert.equal(retrying.resolvedShells.size, 0, "the per-distro failure is not cached either");
});

check("shellName strips the shell to its model-facing basename; a failed probe reads as shell", async () => {
  const { executor } = makeExecutor();
  assert.equal(await executor.shellName(), "zsh", "a zsh distro is never presented as bash");
  /** @type {{ shell?: string }} */ (/** @type {unknown} */ (executor.config)).shell = "";
  executor.resolvedShells.set(DISTRO, "/usr/bin/weird.shell");
  assert.equal(await executor.shellName(), "bash", "a name outside the POSIX alphabet reads as bash");
  // The naming path must not crash on a failed probe; the neutral name is
  // honest, while "bash" would claim an interpreter nothing resolved.
  const ctx = new Context();
  ctx.provide("sandboxPolicy", { defaultMode: "workspace-write", resolve: () => ({ mode: "workspace-write", workspaceRoot: WORKSPACE }) });
  const failing = new WslShellExecutor(ctx, WslShellExecutor.Config({
    distro: DISTRO,
    shell: "",
    sandbox: true,
    agent: true,
    agentBackend: "shell",
    wslPath: "definitely-not-wsl.exe",
  }));
  assert.equal(await failing.shellName(), "shell", "a failed probe is named, not invented");
});

check("linuxOf falls back to the display spelling when the identity is not a distro path", () => {
  const { fs } = makeFs();
  assert.equal(fs.linuxOf({ displayPath: "/home/andy/proj/x", targetKey: FsTargetKey(`${WORKSPACE}\\x`) }), "/home/andy/proj/x");
  assert.equal(fs.linuxOf({ displayPath: "C:\\x", targetKey: FsTargetKey("C:\\x") }), "C:\\x", "the fallback keeps the display form");
});

check("a caller abort settles as aborted:true, not as an infrastructure rejection", async () => {
  const { executor } = makeExecutor();
  const controller = new AbortController();
  let dispatched = false;
  executor.executionAgent = () => asAgent({
    exec: async () => {
      dispatched = true;
      throw new Error("a pre-aborted command must not dispatch");
    },
  });
  controller.abort(new Error("caller cancelled"));
  const execution = await executor.execute(spec({ command: "echo hi", workdir: WORKSPACE, timeoutMs: 5000, signal: controller.signal }));
  const result = await execution.result();
  assert.equal(result.aborted, true, "caller cancellation resolves with aborted: true, like executeOneShot");
  assert.equal(result.timedOut, false);
  assert.equal(execution.status, "killed");
  assert.equal(dispatched, false, "an already-aborted command never reaches the resident");

  // Mid-flight cancellation resolves with the same aborted shape.
  const mid = new AbortController();
  executor.executionAgent = () => asAgent({
    exec: ({ signal }) => new Promise((_resolve, reject) => {
      signal?.addEventListener("abort", () => reject(signal.reason), { once: true });
    }),
  });
  const running = await executor.execute(spec({ command: "sleep 30", workdir: WORKSPACE, timeoutMs: 5000, signal: mid.signal }));
  mid.abort(new Error("mid-flight cancel"));
  const midResult = await running.result();
  assert.equal(midResult.aborted, true);
  assert.equal(midResult.timedOut, false);
});

check("the executor's executionAgent hands back the distro's shared agent", () => {
  const { executor } = makeExecutor();
  delete (/** @type {{ executionAgent?: unknown }} */ (/** @type {unknown} */ (executor))).executionAgent; // undo the test fake: exercise the real wiring
  const agent = executor.executionAgent(DISTRO);
  assert.equal(agent, executor.executionAgent(DISTRO), "the shared singleton, keyed by distro");
  assert.equal(agent.argvPrefix.length, 0, "the plain resident carries no confinement prefix");
});

check("resolve stamps the home marker and the per-call policy", () => {
  const { executor } = makeExecutor();
  const resolved = executor.resolve({ command: "ls", sandboxPolicy: { mode: "workspace-write", workspaceRoot: WORKSPACE } });
  assert.equal(resolved.command, "ls");
  assert.equal(resolved.workdir, "", "no workdir means the distro home, resolved at execute time");
  assert.equal(resolved.sandboxPolicy?.mode, "workspace-write");
});

check("withDefaultWorkdir joins the relative tail under the resolved home", async () => {
  const { executor } = makeExecutor();
  executor.resolvedHomes.set(DISTRO, "/home/andy");
  const joined = await executor.withDefaultWorkdir(spec({ command: "ls", workdir: "", relativeWorkdir: "proj" }));
  assert.equal(joined.workdir, "/home/andy/proj");
  const kept = await executor.withDefaultWorkdir(spec({ command: "ls", workdir: "/opt" }));
  assert.equal(kept.workdir, "/opt", "an absolute workdir never consults the home");
});

check("a confined agent command runs the confined argv in the distro coordinate", async () => {
  const { executor, agentCalls } = makeExecutor();
  const execution = await executor.execute(spec({
    command: "echo hi",
    workdir: WORKSPACE,
    timeoutMs: 5000,
    sandboxPolicy: { mode: "workspace-write", workspaceRoot: WORKSPACE },
  }));
  const result = await execution.result();
  assert.equal(result.exitCode, 0);
  const frame = agentCalls[0];
  assert.ok(frame !== undefined, "the agent saw the command's frame");
  assert.equal(frame.cwd, "/home/andy/proj", "the UNC never reaches chdir — the agent carries the Linux path");
  assert.equal(frame.argv[0], "/usr/bin/bwrap", "the confined argv runs, not the raw shell line");
  assert.deepEqual(factsOf(result), { mode: "workspace-write", denied: false, enforcement: "full", windowsDrive: "visible", sessionScope: "per-command" });
});


check("confined commands carry the row and policy writable roots into the profile", async () => {
  const { executor } = makeExecutor({
    writableRoots: ["/home/andy/.npm"],
    additionalWritableRoots: ["\\\\wsl.localhost\\ubuntu\\home\\andy\\.cache"],
  });
  executor.resolvedDistro = DISTRO;
  executor.resolvedHomes.set(DISTRO, "/home/andy");
  executor.writableRootsProbe = async () => "";
  await executor.execute(spec({
    command: "echo hi",
    workdir: WORKSPACE,
    timeoutMs: 5000,
    sandboxPolicy: { mode: "workspace-write", workspaceRoot: WORKSPACE, additionalWritableRoots: ["\\\\wsl.localhost\\ubuntu\\home\\andy\\.cache"] },
  }));
  const roots = /** @type {{ writableRootsCalls: Array<string[] | undefined> }} */ (/** @type {unknown} */ (executor.sandbox)).writableRootsCalls;
  assert.deepEqual(roots.at(-1), ["/home/andy/.npm", "/home/andy/.cache"], "row and policy grants arrive together, in Linux spelling");
});

check("a root inside the workspace is already writable and is not bound again", async () => {
  const { executor } = makeExecutor({ writableRoots: ["/home/andy/proj/cache"] });
  executor.resolvedDistro = DISTRO;
  executor.resolvedHomes.set(DISTRO, "/home/andy");
  executor.writableRootsProbe = async () => "";
  await executor.execute(spec({
    command: "echo hi",
    workdir: WORKSPACE,
    timeoutMs: 5000,
    sandboxPolicy: { mode: "workspace-write", workspaceRoot: WORKSPACE },
  }));
  const roots = /** @type {{ writableRootsCalls: Array<string[] | undefined> }} */ (/** @type {unknown} */ (executor.sandbox)).writableRootsCalls;
  assert.deepEqual(roots.at(-1), [], "the workspace grant already covers it");
});

check("a shared-policy Layer B placeholder root normalizes through the shell's remote store", async () => {
  const store = mkdtempSync(join(tmpdir(), "dsh-wsl-shell-placeholder-"));
  try {
    const placeholder = join(store, "0123456789abcdef", "proj");
    mkdirSync(placeholder, { recursive: true });
    writeFileSync(join(store, "0123456789abcdef.json"), JSON.stringify({ host: "wsl-ubuntu", cwd: "/home/andy/proj", directory: "proj" }));
    const { executor } = makeExecutor({ remoteWorkspaceStore: store });
    executor.resolvedDistro = DISTRO;
    executor.resolvedHomes.set(DISTRO, "/home/andy");
    executor.writableRootsProbe = async () => {
      throw new Error("the normalized root is redundant with the workspace and needs no probe");
    };
    const execution = await executor.execute(spec({
      command: "echo hi",
      workdir: WORKSPACE,
      timeoutMs: 5000,
      sandboxPolicy: { mode: "workspace-write", workspaceRoot: WORKSPACE, additionalWritableRoots: [placeholder] },
    }));
    await execution.result();
    const roots = /** @type {{ writableRootsCalls: Array<string[] | undefined> }} */ (/** @type {unknown} */ (executor.sandbox)).writableRootsCalls;
    assert.deepEqual(roots.at(-1), [], "the placeholder maps to the workspace itself and adds no bind");
  } finally {
    rmSync(store, { recursive: true, force: true });
  }
});

check("sessionSandbox refuses with the preflight remedy before acquiring", async () => {
  const { executor } = makeExecutor({ sessionSandbox: true });
  executor.sessionScopeProbe = async () => "no-linger";
  await assert.rejects(
    () => executor.execute(spec({ command: "echo hi", workdir: WORKSPACE, timeoutMs: 5000, sandboxPolicy: { mode: "workspace-write", workspaceRoot: WORKSPACE } })),
    /loginctl enable-linger/,
  );
});

check("with sessionSandbox, the command runs on the session runtime without the per-command wrap", async () => {
  const { executor, agentCalls } = makeExecutor({ sessionSandbox: true });
  executor.sessionScopeProbe = async () => "ok";
  /** @type {Array<{ distro: string, wslPath: string, workspaceRoot: string, mode: string, maskWindowsDrive?: boolean, sessionId?: string }>} */
  const acquired = [];
  /** @type {string[]} */
  const released = [];
  /** @type {AgentFrame[]} */
  const runtimeCalls = [];
  const runtimeAgent = asAgent({
    exec: async ({ cwd, argv, timeoutMs, maxOutputBytes }) => {
      runtimeCalls.push({ cwd, argv, timeoutMs, maxOutputBytes });
      return { exitCode: 0, stdout: Buffer.alloc(0), stderr: Buffer.alloc(0), truncated: { stdout: false, stderr: false } };
    },
  });
  executor.sessionRuntimes = /** @type {WslShellExecutor["sessionRuntimes"]} */ (/** @type {unknown} */ ({
    /** @param {{ distro: string, wslPath: string, workspaceRoot: string, mode: string, maskWindowsDrive?: boolean, sessionId?: string }} request - the runtime request. */
    acquire: (request) => {
      acquired.push(request);
      return { key: "k", unit: "u", agent: runtimeAgent, distro: request.distro, wslPath: "wsl.exe", refs: 1, sessionId: request.sessionId ?? "" };
    },
    /** A scripted registry keeps everything it handed out. */
    holds: () => true,
    /** @param {string} key - the registry key. */
    release: async (key) => {
      released.push(key);
    },
  }));
  const request = spec({ command: "echo hi", workdir: WORKSPACE, timeoutMs: 5000, sandboxPolicy: { mode: "workspace-write", workspaceRoot: WORKSPACE, sessionId: "session-a" } });
  const first = await executor.execute(request);
  await first.result();
  assert.equal(agentCalls.length, 0, "the shared agent is not used");
  assert.equal(runtimeCalls.length, 1, "the session runtime ran the command");
  assert.equal(runtimeCalls[0]?.argv[0], "/bin/zsh", "the runtime's own mounts confine; no per-command bwrap");
  assert.equal(acquired.length, 1);
  assert.equal(acquired[0]?.mode, "workspace-write");
  assert.equal(acquired[0]?.workspaceRoot, WORKSPACE);
  assert.equal(acquired[0]?.sessionId, "session-a");
  const second = await executor.execute(request);
  await second.result();
  assert.equal(acquired.length, 1, "one runtime per session key");
  await executor.disposeSessionRuntimes();
  assert.deepEqual(released, ["k"], "disposing the executor releases the runtime");
});

check("agent/disposed ends a session: both providers drop its runtime, another session keeps its", async () => {
  // The two providers share one REAL registry. The preset realm they live in
  // is disposed once per process, not per session, so the session's own end —
  // the harness's `agent/disposed` — is what must release the scope.
  const { fs, ctx: fsCtx } = makeFs({ sessionSandbox: true });
  const { executor, ctx: shellCtx } = makeExecutor({ sessionSandbox: true });
  fs.sandbox = coreStub(true);
  fs.sessionScopeProbe = async () => "ok";
  executor.sessionScopeProbe = async () => "ok";
  const { registry, seen, stops } = realRegistry();
  fs.sessionRuntimes = registry;
  executor.sessionRuntimes = registry;
  /** @type {{ mode: "workspace-write", workspaceRoot: string, sessionId: string }} */
  const sessionA = { mode: "workspace-write", workspaceRoot: WORKSPACE, sessionId: "session-a" };
  const sessionB = { ...sessionA, sessionId: "session-b" };
  /**
   * Run one confined command through the executor and settle it.
   * @param {{ mode: "workspace-write", workspaceRoot: string, sessionId: string }} sandboxPolicy - the command's policy.
   * @returns {Promise<unknown>} the settled result.
   */
  const run = async (sandboxPolicy) => (await executor.execute(spec({ command: "echo hi", workdir: WORKSPACE, timeoutMs: 5000, sandboxPolicy }))).result();
  await fs.mutationAgent(sessionA);
  await run(sessionA);
  await run(sessionB);
  assert.equal(seen.spawned, 2, "one runtime for session a — its write and its commands share it — and one for session b");
  const entryB = [...executor.runtimeBook.sessionRuntimeEntries.values()].find((entry) => entry.sessionId === "session-b");
  assert.ok(entryB !== undefined, "precondition: session b has a runtime");
  assert.equal(executor.runtimeBook.sessionRuntimeEntries.size, 2);
  assert.equal(fs.runtimeBook.sessionRuntimeEntries.size, 1);
  // Each provider registered its listener on its own context.
  await Promise.all([disposeAgent(fsCtx, "session-a"), disposeAgent(shellCtx, "session-a")]);
  assert.deepEqual(stops, ["dsh-wsl-ubuntu-tok0"], "the ended session's scope stopped once");
  assert.equal(fs.runtimeBook.sessionRuntimeEntries.size, 0, "the filesystem provider dropped its reference");
  assert.equal(executor.runtimeBook.sessionRuntimeEntries.size, 1, "the shell executor dropped its reference to that session only");
  assert.equal(registry.holds(entryB), true, "the other session's runtime is untouched");
  assert.equal(seen.spawned, 2, "ending a session spawns nothing");
  await run(sessionA);
  assert.equal(seen.spawned, 3, "a session resumed under the same id acquires a fresh runtime");
  await executor.disposeSessionRuntimes();
  await fs.disposeSessionRuntimes();
  assert.equal(stops.length, 3, "disposing the providers stops what is left");
});

check("a cached runtime the registry tore down is not reused: the session acquires afresh", async () => {
  const { executor } = makeExecutor({ sessionSandbox: true });
  executor.sessionScopeProbe = async () => "ok";
  const { registry, seen, stops } = realRegistry();
  executor.sessionRuntimes = registry;
  const policy = { mode: "workspace-write", workspaceRoot: WORKSPACE, sessionId: "session-a" };
  const resolved = spec({ command: "echo hi", workdir: WORKSPACE, timeoutMs: 5000 });
  const first = executor.sessionRuntimeFor(policy, resolved, DISTRO);
  assert.ok(first !== undefined, "precondition: the session has a runtime");
  // The session ended through a path this executor never heard — another
  // holder's sweep, or a host teardown — so its book still names the runtime.
  await registry.releaseSession("session-a");
  assert.equal(executor.runtimeBook.sessionRuntimeEntries.size, 1, "precondition: the executor still caches the entry");
  const again = executor.sessionRuntimeFor(policy, resolved, DISTRO);
  assert.ok(again !== undefined);
  assert.notEqual(again, first, "a closed agent is never handed out as a live runtime");
  assert.equal(seen.spawned, 2);
  assert.equal(registry.holds(again), true);
  assert.equal(executor.runtimeBook.sessionRuntimeEntries.size, 1, "the stale reference is replaced, not kept beside the new one");
  await executor.disposeSessionRuntimes();
  assert.equal(stops.length, 2);
});

check("sessionSandbox: auto falls back to the per-command sandbox and reports it", async () => {
  const { executor, agentCalls } = makeExecutor({ sessionSandbox: "auto" });
  executor.sessionScopeProbe = async () => "no-linger";
  const result = await (await executor.execute(spec({
    command: "echo hi",
    workdir: WORKSPACE,
    timeoutMs: 5000,
    sandboxPolicy: { mode: "workspace-write", workspaceRoot: WORKSPACE },
  }))).result();
  assert.equal(agentCalls[0]?.argv[0], "/usr/bin/bwrap", "the per-command wrap ran instead of a scope");
  assert.equal(factsOf(result)?.sessionScope, "per-command", "the narrower scope is reported, not hidden");
});

check("sessionSandbox: auto uses the scope when the platform can host it", async () => {
  const { executor, agentCalls } = makeExecutor({ sessionSandbox: "auto" });
  executor.sessionScopeProbe = async () => "ok";
  /** @type {AgentFrame[]} */
  const runtimeCalls = [];
  executor.sessionRuntimes = /** @type {WslShellExecutor["sessionRuntimes"]} */ (/** @type {unknown} */ ({
    acquire: () => ({
      key: "k",
      unit: "u",
      agent: asAgent({
        exec: async ({ cwd, argv, timeoutMs, maxOutputBytes }) => {
          runtimeCalls.push({ cwd, argv, timeoutMs, maxOutputBytes });
          return { exitCode: 0, stdout: Buffer.alloc(0), stderr: Buffer.alloc(0), truncated: { stdout: false, stderr: false } };
        },
      }),
      distro: DISTRO,
      wslPath: "wsl.exe",
      refs: 1,
      sessionId: "",
    }),
    release: async () => {},
    /** A scripted registry keeps everything it handed out. */
    holds: () => true,
  }));
  const result = await (await executor.execute(spec({
    command: "echo hi",
    workdir: WORKSPACE,
    timeoutMs: 5000,
    sandboxPolicy: { mode: "workspace-write", workspaceRoot: WORKSPACE },
  }))).result();
  assert.equal(agentCalls.length, 0, "the shared per-command agent is not used");
  assert.equal(runtimeCalls.length, 1, "the session runtime ran the command");
  assert.equal(factsOf(result)?.sessionScope, "session", "the scope in use is reported");
});

check("with sessionSandbox: auto, a mutation falls back to the confined resident", async () => {
  const { fs } = makeFs({ sessionSandbox: "auto" });
  fs.sandbox = coreStub(true);
  fs.sessionScopeProbe = async () => "no-systemd";
  const agent = await fs.mutationAgent({ mode: "workspace-write", workspaceRoot: WORKSPACE });
  assert.ok(agent.argvPrefix.length > 0, "the per-command confined resident served the mutation");
});

check("the agent frame carries the resolved maxOutputBytes, not the volatile wrapper", async () => {
  const { executor, agentCalls } = makeExecutor();
  // The schema hands volatile fields out as `{ get, set }` wrappers (upstream's
  // Config types them as `Volatile<number>`). A frame carrying the wrapper made
  // `encodeExecFrame`'s `> 0` test false, and 0 is the agent's "uncapped" — the
  // documented cut at the caller's budget silently never ran.
  const budget = executor.config.maxOutputBytes;
  assert.equal(typeof budget.get, "function", "precondition: the field arrives as a volatile wrapper");
  await executor.execute(spec({
    command: "echo hi",
    workdir: WORKSPACE,
    timeoutMs: 5000,
    sandboxPolicy: { mode: "workspace-write", workspaceRoot: WORKSPACE },
  }));
  const frame = agentCalls[0];
  assert.ok(frame !== undefined, "the agent saw the command's frame");
  assert.equal(typeof frame.maxOutputBytes, "number", "the frame carries a number, not the wrapper");
  assert.equal(frame.maxOutputBytes, budget.get(), "and it is the configured budget, resolved");
});

check("a per-command confined request carries its environment as bwrap --setenv, never as an env prefix outside the sandbox", async () => {
  const argv = withBwrapSetenv(["bwrap", "--ro-bind", "/", "/", "--dev", "/dev", "--", "sh", "-lc", "true"], {
    PATH: "/mnt/c/tools/bin:/usr/bin",
    LD_PRELOAD: "/tmp/x.so",
    "BAD-NAME": "x",
    NUL: "a\0b",
    TERM: "dumb",
  });
  assert.deepEqual(argv.slice(0, 5), ["bwrap", "--ro-bind", "/", "/", "--dev"], "the profile is untouched");
  const separator = argv.indexOf("--");
  // LD_PRELOAD rides too — applied INSIDE the namespace, where it can only
  // reach what the profile already shows the command.
  assert.deepEqual(argv.slice(separator - 9, separator), ["--setenv", "PATH", "/mnt/c/tools/bin:/usr/bin", "--setenv", "LD_PRELOAD", "/tmp/x.so", "--setenv", "TERM", "dumb"], "the valid names ride as --setenv ahead of the separator; an invalid name or a NUL value is dropped");
  assert.deepEqual(argv.slice(separator), ["--", "sh", "-lc", "true"], "the command follows the separator verbatim");
  assert.equal(argv.some((arg) => arg === "env"), false, "no `env` program runs outside the namespace");
  assert.deepEqual(withBwrapSetenv(["sh", "-c", "true"], { TERM: "dumb" }), ["sh", "-c", "true"], "an unconfined argv is returned as is");
});

check("the managed DSH_* snapshot reaches the command frame's environment", async () => {
  const { executor } = makeExecutor();
  /** @type {Record<string, string> | undefined} */
  let seen;
  executor.executionAgent = () => asAgent({
    exec: async ({ env, argv }) => {
      seen = envOf({ env, argv });
      return { exitCode: 0, stdout: Buffer.alloc(0), stderr: Buffer.alloc(0), truncated: { stdout: false, stderr: false } };
    },
  });
  const execution = await executor.execute(spec({
    command: "printenv DSH_WSL_DISTRO",
    workdir: WORKSPACE,
    timeoutMs: 5000,
    env: { DSH_HOME: "C:\\Users\\x" },
    dshEnv: { DSH_SESSION_ID: "s-1", DSH_WSL_DISTRO: "ubuntu" },
    sandboxPolicy: { mode: "workspace-write", workspaceRoot: WORKSPACE },
  }));
  await execution.result();
  // The one-shot path merges the same two maps in bash-local's spawnSpec;
  // dropping them here made every managed fact invisible on the default path.
  // That spec's own ENV_OVERRIDES ride along too, so both paths hand the
  // distro the same deterministic-output defaults.
  assert.deepEqual(seen, {
    NO_COLOR: "1",
    TERM: "dumb",
    PAGER: "cat",
    GIT_PAGER: "cat",
    DSH_HOME: "/mnt/c/Users/x",
    DSH_SESSION_ID: "s-1",
    DSH_WSL_DISTRO: "ubuntu",
  }, "both maps ride the frame over the upstream defaults, the managed snapshot last, with PATH_TRANSLATED converted to Linux mount paths");
});

check("a name in forwardEnv reaches the command's environment on the resident path, as on the one-shot path", async () => {
  // The value comes from the host process environment — what WSLENV imports
  // on the one-shot path. The resident's own environment carries none of
  // these names; they travel with each command.
  const name = "DSH_WSL_TEST_FORWARDED";
  process.env[name] = "from-host";
  try {
    /** @type {Record<string, string> | undefined} */
    let seen;
    const run = async (/** @type {Partial<Pick<Parameters<WslShellExecutor["execute"]>[0], "env" | "dshEnv">>} */ request, /** @type {string[]} */ forwardEnv) => {
      const { executor } = makeExecutor({ forwardEnv });
      executor.executionAgent = () => asAgent({
        exec: async ({ env, argv }) => {
          seen = envOf({ env, argv });
          return { exitCode: 0, stdout: Buffer.alloc(0), stderr: Buffer.alloc(0), truncated: { stdout: false, stderr: false } };
        },
      });
      await (await executor.execute(spec({
        command: "printenv DSH_WSL_TEST_FORWARDED",
        workdir: WORKSPACE,
        timeoutMs: 5000,
        sandboxPolicy: { mode: "workspace-write", workspaceRoot: WORKSPACE },
        ...request,
      }))).result();
      return seen;
    };
    assert.equal((await run({}, [name]))?.[name], "from-host", "the configured name reaches the command from the host environment");
    assert.equal((await run({}, []))?.[name], undefined, "and only because it is configured: the resident process's environment carries no such name");
    // The same precedence as the one-shot path: the call's own `env` wins
    // over the forwarded value, and the managed facts win over both.
    assert.equal((await run({ env: { [name]: "per-call" } }, [name]))?.[name], "per-call");
    assert.equal((await run({ env: { [name]: "per-call" }, dshEnv: { [name]: "managed" } }, [name]))?.[name], "managed");
  } finally {
    delete process.env[name];
  }
});

check("the resident path injects the upstream output defaults exactly as the one-shot path's WSLENV import does", async () => {
  // One-shot, `wsl.exe` carries the upstream executor's ENV_OVERRIDES over
  // its inherited environment and lists NO_COLOR/TERM/PAGER/GIT_PAGER in
  // WSLENV, so the distro command always runs with them. The resident path
  // used to send none of the four.
  const name = "DSH_WSL_TEST_FORWARDED";
  process.env[name] = "from-host";
  const previousTerm = process.env.TERM;
  process.env.TERM = "xterm-host-value";
  try {
    /** @type {Record<string, string> | undefined} */
    let seen;
    const { executor } = makeExecutor({ forwardEnv: [name, "TERM"] });
    executor.executionAgent = () => asAgent({
      exec: async ({ env, argv }) => {
        seen = envOf({ env, argv });
        return { exitCode: 0, stdout: Buffer.alloc(0), stderr: Buffer.alloc(0), truncated: { stdout: false, stderr: false } };
      },
    });
    const run = async (/** @type {Partial<Pick<Parameters<WslShellExecutor["execute"]>[0], "env" | "dshEnv">>} */ request) => {
      await (await executor.execute(spec({
        command: "printenv",
        workdir: WORKSPACE,
        timeoutMs: 5000,
        sandboxPolicy: { mode: "workspace-write", workspaceRoot: WORKSPACE },
        ...request,
      }))).result();
      return seen;
    };
    const base = await run({});
    assert.equal(base?.NO_COLOR, "1");
    assert.equal(base?.TERM, "dumb", "the default wins over a forwarded host value, as it does over the inherited one on wsl.exe");
    assert.equal(base?.PAGER, "cat");
    assert.equal(base?.GIT_PAGER, "cat");
    assert.equal(base?.[name], "from-host", "the forwarded host value still rides along");
    const own = await run({ env: { NO_COLOR: "0", TERM: "screen" } });
    assert.equal(own?.NO_COLOR, "0", "the call's own env overrides a default");
    assert.equal(own?.TERM, "screen");
    // `dshEnv` is typed to `DSH_*` names only, so the last two layers of the
    // precedence are shown with a managed fact rather than a default's name.
    assert.equal((await run({ dshEnv: { DSH_WSL_DISTRO: "debian" } }))?.DSH_WSL_DISTRO, "debian", "the managed DSH_* facts still ride, untouched by the defaults");
  } finally {
    delete process.env[name];
    if (previousTerm === undefined) delete process.env.TERM;
    else process.env.TERM = previousTerm;
  }
});

check("a denial signature on a confined failure reports denied: true", async () => {
  const { executor } = makeExecutor();
  (/** @type {NonNullable<WslShellExecutor["sandbox"]>} */ (executor.sandbox)).confine = async (argv) => ({
    argv,
    enforcement: "full",
    denialSignatures: ["read-only file system"],
    runnerFailureRules: [],
    windowsDrive: "masked",
  });
  executor.executionAgent = () => asAgent({ exec: async () => ({ exitCode: 1, stdout: Buffer.alloc(0), stderr: Buffer.from("touch: cannot touch: Read-Only File System"), truncated: { stdout: false, stderr: false } }) });
  const execution = await executor.execute(spec({
    command: "touch /x",
    workdir: WORKSPACE,
    timeoutMs: 5000,
    sandboxPolicy: { mode: "read-only", workspaceRoot: WORKSPACE },
  }));
  const result = await execution.result();
  assert.equal(factsOf(result)?.denied, true);
  assert.equal(factsOf(result)?.windowsDrive, "masked");
});

check("danger-full-access runs unconfined and says so in the sandbox fact", async () => {
  const { executor, agentCalls } = makeExecutor();
  const execution = await executor.execute(spec({
    command: "echo hi",
    workdir: WORKSPACE,
    timeoutMs: 5000,
    sandboxPolicy: { mode: "danger-full-access", workspaceRoot: WORKSPACE },
  }));
  const result = await execution.result();
  const escalated = agentCalls[0];
  assert.ok(escalated !== undefined, "the agent saw the command's frame");
  assert.equal(escalated.argv[0], "/bin/zsh", "no bwrap prefix on the escalated run");
  assert.deepEqual(factsOf(result), { mode: "danger-full-access", denied: false, sessionScope: "per-command" });
});

check("distroArgv and argv compose the verbatim one-shot launch", () => {
  const { executor } = makeExecutor();
  const request = spec({ command: "x=1; echo \"$x\"", workdir: WORKSPACE });
  assert.deepEqual(executor.distroArgv(request, "/bin/zsh"), ["/bin/zsh", "-lc", "x=1; echo \"$x\""]);
  const argv = executor.argv(request, DISTRO, "/bin/zsh");
  assert.equal(argv[0], "wsl.exe");
  assert.deepEqual(argv.slice(1, 6), ["-d", DISTRO, "--cd", "/home/andy/proj", "--exec"]);
  assert.deepEqual(argv.slice(6), ["/bin/zsh", "-lc", "x=1; echo \"$x\""], "the command rides as one argv element: no second parse");
});

check("a workdir in another distro is refused before anything runs", async () => {
  const { executor, agentCalls } = makeExecutor();
  await assert.rejects(
    () => executor.execute(spec({ command: "ls", workdir: WORKSPACE.replace("ubuntu", "debian"), timeoutMs: 5000 })),
    /names a workspace in another WSL distro/,
  );
  assert.deepEqual(agentCalls, [], "the refusal precedes the agent");
});

check("a policy workspace in another distro is refused before any bind", async () => {
  const { executor, agentCalls } = makeExecutor();
  await assert.rejects(
    () => executor.execute(spec({
      command: "ls",
      workdir: "/home/andy/proj",
      sandboxPolicy: { mode: "workspace-write", workspaceRoot: WORKSPACE.replace("ubuntu", "debian") },
    })),
    /another WSL distro/,
  );
  assert.deepEqual(agentCalls, [], "the refusal precedes the agent and the mount");
});

check("auto routing follows the policy workspace's distro", async () => {
  const { executor, agent } = makeExecutor({ distro: "" });
  /** @type {string[]} */
  const seen = [];
  executor.executionAgent = (distro) => {
    seen.push(distro);
    return asAgent(agent);
  };
  const execution = await executor.execute(spec({
    command: "ls",
    workdir: "/home/andy/proj",
    sandboxPolicy: { mode: "workspace-write", workspaceRoot: WORKSPACE.replace("ubuntu", "debian") },
  }));
  await execution.result();
  assert.deepEqual(seen, ["debian"], "the policy workspace's distro wins over the default probe");
});

check("auto routing runs a command in the workspace's distro", async () => {
  const { executor, agent } = makeExecutor({ distro: "" });
  /** @type {string[]} */
  const seen = [];
  executor.executionAgent = (distro) => {
    seen.push(distro);
    return asAgent(agent);
  };
  const execution = await executor.execute(spec({
    command: "ls",
    workdir: "\\\\wsl.localhost\\debian\\home\\andy\\proj",
    timeoutMs: 5000,
  }));
  await execution.result();
  assert.deepEqual(seen, ["debian"], "the agent is the Debian singleton, not the default distro's");
});

check("the one-shot path runs the plain wsl.exe argv and decorates the same facts", async () => {
  const { executor } = makeExecutor();
  /** @type {Array<{ workdir: string, argv: readonly string[] }>} */
  const specs = [];
  spawnView(executor).executeArgv = async (resolved, argvBuilder, onProcess) => {
    const argv = await argvBuilder(new AbortController().signal);
    specs.push({ workdir: resolved.workdir, argv });
    // The confined one-shot stamps its per-process facts through this callback.
    if (onProcess) {
      const proc = /** @type {ShellExecution} */ (/** @type {unknown} */ ({ exitCode: 1 }));
      onProcess(proc);
      assert.equal(executor.processFacts.size, 1, "the confined one-shot stamps before settlement");
      executor.onProcessDone(proc, "denied: Operation not permitted", false, undefined);
      assert.equal(/** @type {WslSandboxFacts | undefined} */ (proc.sandbox)?.denied, true, "the background projection reads the stamp");
      assert.equal(executor.processFacts.size, 0);
    }
    return /** @type {ShellExecution} */ (/** @type {unknown} */ ({
      result: async () => ({ exitCode: 0, signal: null, timedOut: false, aborted: false, timeoutMs: 5, stdout: { text: "", lossy: false, truncated: false }, stderr: { text: "", lossy: false, truncated: false } }),
    }));
  };
  /** @type {{ agent?: boolean }} */ (/** @type {unknown} */ (executor.config)).agent = false;
  const execution = await executor.execute(spec({
    command: "echo hi",
    workdir: WORKSPACE,
    timeoutMs: 5000,
    sandboxPolicy: { mode: "workspace-write", workspaceRoot: WORKSPACE },
  }));
  const result = await execution.result();
  assert.equal(result.exitCode, 0);
  const spawn = specs[0];
  assert.ok(spawn !== undefined, "the one-shot path spawned once");
  assert.equal(spawn.argv[0], "wsl.exe", "the one-shot path spawns wsl.exe");
  assert.equal(spawn.argv[5], "--exec");
  assert.equal(spawn.argv[6], "/usr/bin/bwrap", "confined here too");
  assert.deepEqual(factsOf(result), { mode: "workspace-write", denied: false, enforcement: "full", windowsDrive: "visible", sessionScope: "per-command" });
});

check("an agent that is out falls back to the one-shot path, which is the point of the fallback", async () => {
  const { executor } = makeExecutor();
  const { AgentUnavailableError } = await import("../lib/agent-errors.js");
  executor.executionAgent = () => {
    throw new AgentUnavailableError("agent exited again; falling back permanently");
  };
  /** @type {Array<readonly string[]>} */
  const oneShots = [];
  spawnView(executor).executeArgv = async (resolved, argvBuilder) => {
    oneShots.push(await argvBuilder(new AbortController().signal));
    return /** @type {ShellExecution} */ (/** @type {unknown} */ ({
      result: async () => ({ exitCode: 0, signal: null, timedOut: false, aborted: false, timeoutMs: 5, stdout: { text: "", lossy: false, truncated: false }, stderr: { text: "", lossy: false, truncated: false } }),
    }));
  };
  const execution = await executor.execute(spec({ command: "echo hi", workdir: WORKSPACE, timeoutMs: 5000 }));
  const result = await execution.result();
  assert.equal(result.exitCode, 0);
  const fallbackArgv = oneShots[0];
  assert.ok(fallbackArgv !== undefined, "the fallback spawned once");
  assert.equal(fallbackArgv[0], "wsl.exe", "the fallback ran one-shot");
  assert.equal(fallbackArgv[6], "/bin/zsh", "unconfined on the fallback: the escalation was not granted silently");
  assert.equal(factsOf(result), undefined, "the plain fallback is unfenced and says so: no sandbox fact");
});

check("an agent spawn rejection retries one-shot, where the missing workdir is named", async () => {
  const { executor } = makeExecutor();
  const { SpawnError } = await import("../lib/agent-errors.js");
  executor.executionAgent = () => asAgent({ exec: async () => { throw new SpawnError("No such file or directory (os error 2)"); } });
  /** @type {Array<readonly string[]>} */
  const oneShots = [];
  spawnView(executor).executeArgv = async (resolved, argvBuilder) => {
    oneShots.push(await argvBuilder(new AbortController().signal));
    return /** @type {ShellExecution} */ (/** @type {unknown} */ ({
      result: async () => ({
        exitCode: 1,
        signal: null,
        timedOut: false,
        aborted: false,
        timeoutMs: 5,
        stdout: { text: "", lossy: false, truncated: false },
        stderr: { text: "<3>WSL: CreateProcessCommon: chdir(/gone) failed: No such file or directory", lossy: false, truncated: false },
      }),
    }));
  };
  const execution = await executor.execute(spec({ command: "pwd", workdir: "/gone", timeoutMs: 5000 }));
  await assert.rejects(
    () => execution.result(),
    /could not enter the working directory "\/gone"/,
  );
  assert.equal(oneShots.length, 1, "the spawn failure retried the command on the one-shot path");
});

check("an agent whose exec rejects falls back one-shot as well", async () => {
  const { executor } = makeExecutor();
  const { AgentUnavailableError } = await import("../lib/agent-errors.js");
  // The production shape: `WslAgent.exec` is async, so a dead or backing-off
  // resident refuses through the returned promise, never as the synchronous
  // throw the check above scripts.
  executor.executionAgent = () => asAgent({ exec: async () => { throw new AgentUnavailableError("agent is down; reviving in 2s, attempt 1/3"); } });
  let oneShots = 0;
  spawnView(executor).executeArgv = async (_resolved, argvBuilder) => {
    oneShots += 1;
    await argvBuilder(new AbortController().signal);
    return /** @type {ShellExecution} */ (/** @type {unknown} */ ({
      status: "completed",
      result: async () => ({ exitCode: 0, signal: null, timedOut: false, aborted: false, timeoutMs: 5, stdout: { text: "one-shot\n", lossy: false, truncated: false }, stderr: { text: "", lossy: false, truncated: false } }),
    }));
  };
  const result = await (await executor.execute(spec({
    command: "echo hi",
    workdir: WORKSPACE,
    timeoutMs: 5000,
    sandboxPolicy: { mode: "workspace-write", workspaceRoot: WORKSPACE },
  }))).result();
  assert.equal(result.exitCode, 0);
  assert.equal(result.stdout.text, "one-shot\n", "the result is the one-shot run's, not a refusal");
  assert.equal(oneShots, 1, "the refused command ran once, one-shot");
  assert.deepEqual(factsOf(result), { mode: "workspace-write", denied: false, enforcement: "full", windowsDrive: "visible", sessionScope: "per-command" }, "the retry is confined by its own per-command profile");
  assert.equal(executor.processFacts.size, 0, "the agent handle's stamp is released before the retry");
});

check("a REAL resident whose handshake fails hands the command to the one-shot path", async () => {
  const { executor } = makeExecutor();
  /** A transport that dies before it ever says HELLO. */
  const deadTransport = () => {
    const child = new FakeTransport();
    setImmediate(() => child.emit("exit", 1, null));
    return child;
  };
  const agent = new WslAgent({ distro: DISTRO, scriptPath: "/mnt/c/pkg/agent/wsl-agent.sh", idleMs: 0, spawnTransport: asTransportFactory(deadTransport) });
  executor.executionAgent = () => agent;
  let oneShots = 0;
  spawnView(executor).executeArgv = async (_resolved, argvBuilder) => {
    oneShots += 1;
    await argvBuilder(new AbortController().signal);
    return /** @type {ShellExecution} */ (/** @type {unknown} */ ({
      result: async () => ({ exitCode: 0, signal: null, timedOut: false, aborted: false, timeoutMs: 5, stdout: { text: "", lossy: false, truncated: false }, stderr: { text: "", lossy: false, truncated: false } }),
    }));
  };
  const result = await (await executor.execute(spec({ command: "echo hi", workdir: WORKSPACE, timeoutMs: 5000 }))).result();
  assert.equal(result.exitCode, 0);
  assert.equal(oneShots, 1, "the handshake failure cost one round trip, then the command ran one-shot");
  assert.match(agent.lastError, /exited during handshake/, "the refusal really was the handshake's");
  await agent.close();
});

check("a command that was in flight when a REAL resident died is not run again", async () => {
  const { executor } = makeExecutor();
  const { AgentRequestStateUnknownError } = await import("../lib/agent-errors.js");
  const { AGENT_NAME, PROTOCOL_VERSION } = await import("../lib/agent-protocol.js");
  /**
   * A transport that completes the handshake and dies the moment it takes a
   * command — the resident crashed while `git push` was running.
   */
  const dyingTransport = () => {
    const child = new FakeTransport();
    child.stdin.on("data", (chunk) => {
      // The frame's header line is the first line of the write.
      if (/^EXEC\|/m.test(chunk.toString("utf8"))) setImmediate(() => child.emit("exit", 1, null));
    });
    child.stdout.write(`HELLO|${AGENT_NAME}|${PROTOCOL_VERSION}|${"6f".repeat(32)}\n`);
    return child;
  };
  const agent = new WslAgent({ distro: DISTRO, scriptPath: "/mnt/c/pkg/agent/wsl-agent.sh", idleMs: 0, spawnTransport: asTransportFactory(dyingTransport) });
  executor.executionAgent = () => agent;
  let oneShots = 0;
  spawnView(executor).executeArgv = async () => {
    oneShots += 1;
    throw new Error("a non-idempotent command must not be re-run one-shot");
  };
  const execution = await executor.execute(spec({ command: "git push", workdir: WORKSPACE, timeoutMs: 5000 }));
  await assert.rejects(
    () => execution.result(),
    (error) => error instanceof AgentRequestStateUnknownError && /state is unknown/.test(/** @type {Error} */ (error).message),
    "the command fails with the unknown-state refusal, not with a second run",
  );
  assert.equal(oneShots, 0, "nothing was spawned one-shot");
  await agent.close();
});

check("spawnSpec pins the host cwd, WSL_UTF8, and the managed WSLENV translation", () => {
  const { executor } = makeExecutor();
  // The mounted config wraps volatile fields in getters; a direct construction
  // skips that, so the test supplies the same shape.
  const config = /** @type {Record<string, unknown>} */ (/** @type {unknown} */ (executor.config));
  for (const key of ["maxSpillBytes", "maxOutputBytes", "timeoutMs", "hostCwd"]) {
    config[key] = { get: () => (key === "hostCwd" ? "C:\\Windows" : 1024) };
  }
  // `spawnSpec` reads only `workdir`/`env` here; its declared parameter is the
  // resolved spec, whose other fields this check deliberately omits.
  const spawnRequest = /** @type {ShellExecSpec} */ (/** @type {unknown} */ ({ workdir: WORKSPACE, env: { DSH_HOME: "C:\\Users\\x" } }));
  const specified = executor.spawnSpec(spawnRequest, ["wsl.exe", "-d", DISTRO], new AbortController().signal);
  assert.equal(specified.cwd, "C:\\Windows", "the spawn starts on Windows, not in the Linux workdir");
  assert.equal(specified.env?.WSL_UTF8, "1", "UTF-8 diagnostics are load-bearing for the WSL_E reader");
  assert.equal(
    specified.env?.WSLENV,
    "NO_COLOR:TERM:PAGER:GIT_PAGER:DSH_HOME/p",
    "the base's passthrough names ride first; the managed fact carries its path flag",
  );
  assert.equal(specified.env?.DSH_HOME, "C:\\Users\\x", "the value itself travels untouched");
});

check("a confined one-shot launch carries its environment as bwrap --setenv and imports nothing through WSLENV", () => {
  const { executor } = makeExecutor({ forwardEnv: ["MY_TOOL_HOME"] });
  const config = /** @type {Record<string, unknown>} */ (/** @type {unknown} */ (executor.config));
  for (const key of ["maxSpillBytes", "maxOutputBytes", "timeoutMs", "hostCwd"]) {
    config[key] = { get: () => (key === "hostCwd" ? "C:\\Windows" : 1024) };
  }
  process.env.MY_TOOL_HOME = "/opt/tool";
  try {
    const spawnRequest = /** @type {ShellExecSpec} */ (/** @type {unknown} */ ({
      workdir: WORKSPACE,
      env: { DSH_HOME: "C:\\Users\\x", PATH: "/mnt/c/tools/bin:/usr/bin", LD_PRELOAD: "/tmp/x.so" },
    }));
    const argv = ["wsl.exe", "-d", DISTRO, "--cd", "/home/andy/proj", "--exec", "bwrap", "--ro-bind", "/", "/", "--dev", "/dev", "--", "sh", "-lc", "true"];
    const specified = /** @type {{ argv: string[], env?: Record<string, string> } } */ (/** @type {unknown} */ (executor.spawnSpec(spawnRequest, argv, new AbortController().signal)));
    const separator = specified.argv.indexOf("--");
    assert.ok(separator > 0, "the separator survives");
    const setenv = new Map();
    specified.argv.slice(0, separator).forEach((arg, index, all) => { if (arg === "--setenv") setenv.set(String(all[index + 1]), String(all[index + 2])); });
    assert.equal(setenv.get("DSH_HOME"), "/mnt/c/Users/x", "the managed fact is translated in place of WSLENV's /p flag");
    assert.equal(setenv.get("MY_TOOL_HOME"), "/opt/tool", "the forwarded host name rides inside the sandbox");
    assert.equal(setenv.has("PATH") || setenv.has("LD_PRELOAD"), false, "PATH and LD_PRELOAD never name the program that builds the sandbox");
    assert.equal(specified.argv.slice(0, separator).filter((arg) => arg === "--setenv").length, setenv.size, "every --setenv pair is a two-word pair");
    assert.equal(specified.env?.WSLENV, "", "nothing is imported outside the namespace: wsl.exe hands bwrap a bare environment");
    assert.equal(specified.env?.WSL_UTF8, "1", "the diagnostics encoding stays pinned");
    assert.deepEqual(specified.argv.slice(separator), ["--", "sh", "-lc", "true"], "the command after the separator is untouched");
    // An unconfined launch keeps the WSLENV import: there is no bwrap to hand the variables to.
    // It also reads config.forwardEnv from the host process.env (#171 item 5.4), because
    // MY_TOOL_HOME is configured in forwardEnv above and the spec did not declare it.
    const plain = /** @type {{ env?: Record<string, string> } } */ (/** @type {unknown} */ (executor.spawnSpec(spawnRequest, ["wsl.exe", "-d", DISTRO, "--exec", "sh", "-lc", "true"], new AbortController().signal)));
    assert.equal(plain.env?.WSLENV, "NO_COLOR:TERM:PAGER:GIT_PAGER:DSH_HOME/p:MY_TOOL_HOME", "the plain launch imports both base names and configured forwardEnv names");
    assert.equal(plain.env?.MY_TOOL_HOME, "/opt/tool", "the forwarded host value is placed on the unconfined spawn env too");
    // Even when an operator puts LD_PRELOAD or PATH in forwardEnv, a confined
    // one-shot moves them into bwrap --setenv inside the namespace and leaves
    // WSLENV empty so wsl.exe never applies them to bwrap itself.
    const { executor: riskExec } = makeExecutor({ forwardEnv: ["MY_TOOL_HOME", "LD_PRELOAD", "PATH"] });
    const riskConfig = /** @type {Record<string, unknown>} */ (/** @type {unknown} */ (riskExec.config));
    for (const key of ["maxSpillBytes", "maxOutputBytes", "timeoutMs", "hostCwd"]) {
      riskConfig[key] = { get: () => (key === "hostCwd" ? "C:\\Windows" : 1024) };
    }
    const riskSpec = /** @type {{ argv: string[], env?: Record<string, string> } } */ (/** @type {unknown} */ (riskExec.spawnSpec(spawnRequest, argv, new AbortController().signal)));
    const riskSep = riskSpec.argv.indexOf("--");
    const riskSetenv = new Map();
    riskSpec.argv.slice(0, riskSep).forEach((arg, index, all) => { if (arg === "--setenv") riskSetenv.set(String(all[index + 1]), String(all[index + 2])); });
    assert.equal(riskSetenv.get("PATH"), "/mnt/c/tools/bin:/usr/bin", "forwarded PATH rides inside the namespace via --setenv");
    assert.equal(riskSetenv.get("LD_PRELOAD"), "/tmp/x.so", "forwarded LD_PRELOAD rides inside the namespace via --setenv");
    assert.equal(riskSpec.env?.WSLENV, "", "WSLENV stays empty so wsl.exe never applies them outside to bwrap");
  } finally {
    delete process.env.MY_TOOL_HOME;
  }
});

check("a confined background process carries the sandbox facts of its policy", async () => {
  const { executor, agent } = makeExecutor();
  // The command is denied by bwrap: a non-zero exit and the denial dialect on
  // stderr, exactly what the one-shot handle would settle with.
  agent.exec = async () => ({ exitCode: 1, stdout: Buffer.alloc(0), stderr: Buffer.from("touch: /etc/x: Operation not permitted\n"), truncated: { stdout: false, stderr: false } });
  const handle = await executor.execute(spec({
    command: "server",
    workdir: WORKSPACE,
    timeoutMs: 5000,
    sandboxPolicy: { mode: "workspace-write", workspaceRoot: WORKSPACE },
  }));
  assert.equal(executor.processFacts.size, 1, "the stamp lives until settlement");
  await handle.done;
  assert.equal(executor.processFacts.size, 0, "the agent handle settles its own stamp: facts are released, not accumulated");
  const facts = /** @type {WslSandboxFacts | undefined} */ (handle.sandbox);
  assert.deepEqual(
    { mode: facts?.mode, denied: facts?.denied, enforcement: facts?.enforcement, windowsDrive: facts?.windowsDrive },
    { mode: "workspace-write", denied: true, enforcement: "full", windowsDrive: "visible" },
    "the background projection answers what a foreground run would have",
  );
});

check("two confined commands through the resident leave no facts behind", async () => {
  const { executor } = makeExecutor();
  for (const command of ["first", "second"]) {
    await (await executor.execute(spec({ command, workdir: WORKSPACE, timeoutMs: 5000, sandboxPolicy: { mode: "workspace-write", workspaceRoot: WORKSPACE } }))).result();
  }
  assert.equal(executor.processFacts.size, 0, "a completed command's handle is not retained");
});

check("a confinement runner that fails to spawn reads as sandbox-unavailable, not a denial", async () => {
  const { executor } = makeExecutor();
  // The confined one-shot remaps a spawn failure NAMING the runner program:
  // bwrap missing is "the boundary is not applied", never "the command was
  // denied by it".
  // The resident is out: the executor falls back to the one-shot path,
  // which is where the confinement runner (bwrap) is spawned.
  const { AgentUnavailableError } = await import("../lib/agent-errors.js");
  executor.executionAgent = () => {
    throw new AgentUnavailableError("agent exited again; falling back permanently");
  };
  spawnView(executor).executeArgv = async (resolved, argvBuilder) => {
    await argvBuilder(new AbortController().signal);
    return /** @type {ShellExecution} */ (/** @type {unknown} */ ({
      result: async () => {
        throw Object.assign(new Error("spawn /usr/bin/bwrap ENOENT"), {
          code: "ENOENT",
          syscall: "spawn /usr/bin/bwrap",
          path: "/usr/bin/bwrap",
        });
      },
    }));
  };
  await assert.rejects(
    () => executor.execute(spec({
      command: "echo hi",
      // The workdir must be a real enterable directory for the runner
      // attribution to apply (isUsableWorkdir stat-s it); a tmp dir qualifies.
      workdir: mkdtempSync(join(tmpdir(), "provider-runner-")),
      timeoutMs: 5000,
      sandboxPolicy: { mode: "workspace-write", workspaceRoot: WORKSPACE },
    })).then((e) => e.result()),
    (error) => error instanceof SandboxUnavailableError,
  );
});

check("a WSL_E code on failure names the distro and refuses the denial framing", async () => {
  const { executor } = makeExecutor();
  executor.executionAgent = () => asAgent({
    exec: async () => ({ exitCode: 0xffffffff, stdout: Buffer.from(""), stderr: Buffer.from("wsl.exe: WSL_E_DISTRO_NOT_FOUND"), truncated: { stdout: false, stderr: false } }),
  });
  await assert.rejects(
    () => executor.execute(spec({ command: "echo hi", workdir: WORKSPACE, timeoutMs: 5000 })).then((e) => e.result()),
    /WSL_E_DISTRO_NOT_FOUND.*not a sandbox denial/s,
    "the distro being gone is not something wider permissions fix",
  );
});

check("a workdir the distro cannot enter is the command's own failure, with the remedy", async () => {
  const { executor } = makeExecutor();
  // The real CwdError class is what agent-exec synthesizes from: it carries
  // the Linux path, and the handle builds the relay-shaped stderr around it.
  const { CwdError } = await import("../lib/agent-errors.js");
  executor.executionAgent = () => asAgent({
    exec: async () => {
      throw new CwdError("/gone");
    },
  });
  await assert.rejects(
    () => executor.execute(spec({ command: "echo hi", workdir: "/gone", timeoutMs: 5000 })).then((e) => e.result()),
    /could not enter the working directory "\/gone"/,
  );
});

check("a relay-shaped line a command prints for ANOTHER directory is its output, not a verdict", async () => {
  const { executor } = makeExecutor();
  // `cat fixture.log 1>&2`, or a failing test dumping its fixtures: the text
  // is the relay's shape, but it names a directory this launch never asked
  // for, so the command ran where it was told and keeps its own result.
  const quoted = "<3>WSL (269223 - Relay) ERROR: CreateProcessCommon:809: chdir(/elsewhere entirely) failed 2";
  executor.executionAgent = () => asAgent({
    exec: async () => ({ exitCode: 0, stdout: Buffer.from("done"), stderr: Buffer.from(quoted), truncated: { stdout: false, stderr: false } }),
  });
  const result = await (await executor.execute(spec({ command: "cat fixture.log 1>&2", workdir: WORKSPACE, timeoutMs: 5000 }))).result();
  assert.equal(result.exitCode, 0, "the command's verdict is its own");
  assert.equal(result.stderr.text, quoted, "and its stderr reaches the model untouched");
});

check("the package entry points re-export the composed classes", () => {
  assert.equal(shellEntry, WslShellExecutor, "lib/shell.js forwards the shell executor");
  assert.equal(ShellEntryNamed, WslShellExecutor, "the named export is the same class");
  assert.equal(fsEntry, WslFileSystem, "lib/fs.js forwards the filesystem");
  assert.equal(FsEntryNamed, WslFileSystem, "the named export is the same class");
});

// --- the arms the refusal-only checks never reached (executor side) --------

/**
 * A `wsl.exe` stand-in for the fact probes the executor makes directly through
 * its configured `wslPath`: the passwd shell and the distro home. It also
 * plays the watcher's loop (its pid, then readiness, then idle until the host
 * kills it) and the stopper that follows a close; with `DSH_FAKE_LOG` set,
 * both record their argv there — one spawn per record, arguments separated by
 * \x1f and records by \x1e, since the loop's own script argument spans lines —
 * which is how a check proves what the provider armed. Everything else fails
 * fast, so a stray resident spawn cannot hang the suite.
 */
const factBin = mkdtempSync(join(tmpdir(), "dsh-wsl-facts-"));
const FACT_WSL = `#!/bin/sh
if [ "\$1" = "-l" ]; then echo ze-ubuntu; exit 0; fi
log() { [ -z "\${DSH_FAKE_LOG:-}" ] || { printf '%s\\037' "\$@" >> "\$DSH_FAKE_LOG"; printf '\\036' >> "\$DSH_FAKE_LOG"; }; }
case "\$*" in
  *wsl-watch*) log "\$@"; printf 'P %s\\nR\\n' "\$\$"; exec sleep 60 ;;
  *'kill -TERM'*) log "\$@"; exit 0 ;;
esac
for arg in "\$@"; do
  case "\$arg" in *getent*) echo /bin/zsh; exit 0 ;; esac
  case "\$arg" in *HOME*) echo /home/ze-user; exit 0 ;; esac
done
exit 1
`;
writeFileSync(join(factBin, "wsl.exe"), FACT_WSL);
chmodSync(join(factBin, "wsl.exe"), 0o755);

/**
 * An executor wired to the fact-answering fake: no configured shell (the probe
 * decides) and the fake's path as `wslPath`. It owns a fresh context — the
 * executor registers the `shell` service, so two on one context collide.
 * @param {{ distro?: string }} [options] - the distro mode.
 * @returns {{ executor: WslShellExecutor, agentCalls: AgentFrame[] }} the executor and its scripted agent's calls.
 */
function makeProbingExecutor({ distro = DISTRO } = {}) {
  const policy = { mode: "workspace-write", workspaceRoot: WORKSPACE };
  const ctx = new Context();
  ctx.provide("sandboxPolicy", { defaultMode: policy.mode, resolve: () => policy });
  const executor = new WslShellExecutor(ctx, WslShellExecutor.Config({
    distro,
    shell: "",
    sandbox: true,
    agent: true,
    agentBackend: "shell",
    wslPath: join(factBin, "wsl.exe"),
  }));
  /** @type {AgentFrame[]} */
  const agentCalls = [];
  executor.executionAgent = () => asAgent({
    exec: async ({ cwd, argv, timeoutMs, maxOutputBytes }) => {
      agentCalls.push({ cwd, argv, timeoutMs, maxOutputBytes });
      return { exitCode: 0, stdout: Buffer.alloc(0), stderr: Buffer.alloc(0), truncated: { stdout: false, stderr: false } };
    },
  });
  return { executor, agentCalls };
}

/**
 * A confined core whose profile the check customizes; the shape mirrors the
 * real core's contract the same way `makeExecutor`'s does.
 * @param {{ runnerFailureRules?: Array<{ fatalSignatures: string[] }> }} [overrides] - the profile arms to override.
 * @returns {{ confineCalls: Array<{ mode: string, workspaceRoot: string }>, confine: (argv: string[], policyObject: { mode: string, workspaceRoot: string }) => Promise<{ argv: string[], enforcement: "full", denialSignatures: string[], runnerFailureRules: Array<{ fatalSignatures: string[] }>, windowsDrive: "visible" }> }} the scripted core.
 */
function executorCore(overrides = {}) {
  return {
    confineCalls: [],
    /** @param {string[]} argv @param {{ mode: string, workspaceRoot: string }} policyObject */
    async confine(argv, policyObject) {
      this.confineCalls.push(policyObject);
      return {
        argv: ["/usr/bin/bwrap", "--ro-bind / /", "--", ...argv],
        enforcement: "full",
        denialSignatures: ["operation not permitted"],
        runnerFailureRules: [],
        windowsDrive: "visible",
        ...overrides,
      };
    },
  };
}

/**
 * A settled one-shot result with the canonical stream shapes, one per field.
 * @param {{ exitCode?: number, stdoutText?: string, stderrText?: string }} [parts] - the fields to override.
 * @returns {ShellExecution} the fake execution handle.
 */
const oneShotResult = ({ exitCode = 0, stdoutText = "", stderrText = "" } = {}) =>
  /** @type {ShellExecution} */ (/** @type {unknown} */ ({
    result: async () => ({
      exitCode,
      signal: null,
      timedOut: false,
      aborted: false,
      timeoutMs: 5,
      stdout: { text: stdoutText, lossy: false, truncated: false },
      stderr: { text: stderrText, lossy: false, truncated: false },
    }),
  }));

/** Turns `agent` off so `execute` takes the one-shot path. @param {WslShellExecutor} executor */
const runOneShot = (executor) => {
  /** @type {{ agent?: boolean }} */ (/** @type {unknown} */ (executor.config)).agent = false;
};

checkPosix("shells resolve through the probe and cache per distro, sharing the pinned entry across casing", async () => {
  const { executor } = makeProbingExecutor();
  assert.equal(await executor.shellFor("ze-debian"), "/bin/zsh", "the probe's answer is the shell");
  assert.equal(executor.resolvedShells.get("ze-debian"), "/bin/zsh", "the probe result is cached per distro");
  assert.equal(await executor.shellFor("ze-debian"), "/bin/zsh", "the second call rides the cache");
  assert.equal(await executor.shell(), "/bin/zsh", "the pinned/default distro uses the same probe path");
  assert.equal(executor.resolvedShells.get(DISTRO), "/bin/zsh", "the pinned answer is cached under its configured spelling");
  assert.equal(await executor.shellFor(DISTRO.toUpperCase()), "/bin/zsh", "the pinned distro matches case-insensitively");
  assert.equal(executor.resolvedShells.size, 2, "one cache entry per distro; casing folds into the pinned entry");
});

checkPosix("an empty workdir resolves against the probed distro home and caches it per distro", async () => {
  const { executor, agentCalls } = makeProbingExecutor();
  const execution = await executor.execute(spec({ command: "pwd", workdir: "", timeoutMs: 5000 }));
  await execution.result();
  const call = agentCalls[0];
  assert.ok(call !== undefined, "the agent ran once");
  assert.equal(call.cwd, "/home/ze-user", "the empty workdir became the probed home");
  assert.equal(executor.resolvedHomes.get("ubuntu"), "/home/ze-user", "the per-distro map warms for the resolved distro");
});

checkPosix("a workdir outside any distro rides the default or pinned distro", async () => {
  const pinned = makeExecutor();
  assert.equal(await pinned.executor.distroFor("C:\\proj", ""), DISTRO, "no UNC candidate: the pin answers");
  // Auto mode falls through the candidate loop to WSL's default, probed once.
  const auto = makeProbingExecutor({ distro: "" });
  assert.equal(await auto.executor.distroFor("C:\\proj", ""), "ze-ubuntu", "no candidate names a distro: the default probe answers");
  assert.equal(auto.executor.resolvedDistro, "ze-ubuntu", "the default is cached for the executor's life");
});

check("a runner failure on the confined one-shot refuses as sandbox unavailability", async () => {
  const { executor } = makeExecutor();
  executor.sandbox = /** @type {WslShellExecutor["sandbox"]} */ (/** @type {unknown} */ (executorCore({ runnerFailureRules: [{ fatalSignatures: ["FATAL-BWRAP"] }] })));
  runOneShot(executor);
  spawnView(executor).executeArgv = async (resolved, argvBuilder) => {
    await argvBuilder(new AbortController().signal); // the prepare runs: confinement is armed
    return oneShotResult({ exitCode: 1, stderrText: "FATAL-BWRAP: cannot mount /" });
  };
  await assert.rejects(
    async () => {
      const execution = await executor.execute(spec({ command: "echo hi", workdir: WORKSPACE, timeoutMs: 5000, sandboxPolicy: { mode: "workspace-write", workspaceRoot: WORKSPACE } }));
      await execution.result();
    },
    (error) => error instanceof SandboxUnavailableError && error.message.includes("FATAL-BWRAP"),
    "the runner failure carries its detail and the distro",
  );
});

check("a confined one-shot whose prepare never ran stamps the unconfined facts honestly", async () => {
  const { executor } = makeExecutor();
  executor.sandbox = /** @type {WslShellExecutor["sandbox"]} */ (/** @type {unknown} */ (executorCore()));
  runOneShot(executor);
  spawnView(executor).executeArgv = async () => oneShotResult(); // never prepares: confinement was never armed
  const execution = await executor.execute(spec({ command: "echo hi", workdir: WORKSPACE, timeoutMs: 5000, sandboxPolicy: { mode: "workspace-write", workspaceRoot: WORKSPACE } }));
  const result = await execution.result();
  assert.deepEqual(factsOf(result), { mode: "workspace-write", denied: false, sessionScope: "per-command" }, "no confinement, no invented enforcement");
});

check("a runner that cannot spawn on the one-shot path reads as sandbox unavailability", async () => {
  const { executor } = makeExecutor();
  executor.sandbox = /** @type {WslShellExecutor["sandbox"]} */ (/** @type {unknown} */ (executorCore()));
  runOneShot(executor);
  spawnView(executor).executeArgv = async (resolved, argvBuilder) => {
    await argvBuilder(new AbortController().signal);
    // The spawn failure surfaces when the handle settles, not when the spawn
    // call returns — that is the ordering the decorate handler exists for.
    return /** @type {ShellExecution} */ (/** @type {unknown} */ ({
      result: async () => {
        const failure = new Error("spawn /usr/bin/bwrap ENOENT");
        Object.assign(failure, { code: "ENOENT", syscall: "spawn /usr/bin/bwrap", path: "/usr/bin/bwrap" });
        throw failure;
      },
    }));
  };
  // The classifier stats the caller's spawn workdir to decide the failure is
  // the runner's; the workdir must be a host directory that exists here, not
  // the distro UNC the other checks use.
  const hostWorkdir = mkdtempSync(join(tmpdir(), "dsh-wsl-spawn-"));
  await assert.rejects(
    async () => {
      const execution = await executor.execute(spec({ command: "echo hi", workdir: hostWorkdir, timeoutMs: 5000, sandboxPolicy: { mode: "workspace-write", workspaceRoot: WORKSPACE } }));
      await execution.result();
    },
    (error) => error instanceof SandboxUnavailableError && error.message.includes("/usr/bin/bwrap"),
    "the spawn failure names the runner through the bwrap hint",
  );
});

check("a plain one-shot failure keeps its own error", async () => {
  const { executor } = makeExecutor({ sandbox: false });
  runOneShot(executor);
  // The failure surfaces from the settled handle, the same ordering the real
  // spawn machinery has — an executeArgv rejection would never reach the
  // decoration's error mapper at all.
  spawnView(executor).executeArgv = async () => /** @type {ShellExecution} */ (/** @type {unknown} */ ({
    result: async () => {
      throw new Error("the pipe was closed");
    },
  }));
  await assert.rejects(
    async () => {
      const execution = await executor.execute(spec({ command: "echo hi", workdir: WORKSPACE, timeoutMs: 5000 }));
      await execution.result();
    },
    /the pipe was closed/,
    "no sandbox wrapping invents a different verdict",
  );
});

check("a runner failure in the agent path refuses as sandbox unavailability too", async () => {
  const { executor } = makeExecutor();
  executor.sandbox = /** @type {WslShellExecutor["sandbox"]} */ (/** @type {unknown} */ (executorCore({ runnerFailureRules: [{ fatalSignatures: ["FATAL-BWRAP"] }] })));
  executor.executionAgent = () => asAgent({
    exec: async () => ({ exitCode: 1, stdout: Buffer.alloc(0), stderr: Buffer.from("FATAL-BWRAP: cannot mount /"), truncated: { stdout: false, stderr: false } }),
  });
  const execution = await executor.execute(spec({ command: "echo hi", workdir: WORKSPACE, timeoutMs: 5000, sandboxPolicy: { mode: "workspace-write", workspaceRoot: WORKSPACE } }));
  await assert.rejects(
    () => execution.result(),
    (error) => error instanceof SandboxUnavailableError && error.message.includes("FATAL-BWRAP"),
    "the agent path's runner failure carries the same verdict",
  );
});

check("an agent error that is not a spawn failure keeps its own error", async () => {
  const { executor } = makeExecutor();
  executor.executionAgent = () => asAgent({
    exec: async () => {
      throw new Error("the agent lost its protocol stream");
    },
  });
  await assert.rejects(
    async () => {
      const execution = await executor.execute(spec({ command: "echo hi", workdir: WORKSPACE, timeoutMs: 5000 }));
      await execution.result();
    },
    /the agent lost its protocol stream/,
    "only a spawn failure earns the one-shot retry",
  );
});

check("a confined one-shot error that names no runner keeps its own error", async () => {
  const { executor } = makeExecutor();
  executor.sandbox = /** @type {WslShellExecutor["sandbox"]} */ (/** @type {unknown} */ (executorCore()));
  runOneShot(executor);
  spawnView(executor).executeArgv = async (resolved, argvBuilder) => {
    await argvBuilder(new AbortController().signal);
    return /** @type {ShellExecution} */ (/** @type {unknown} */ ({
      result: async () => {
        throw new Error("the pipe was closed");
      },
    }));
  };
  await assert.rejects(
    async () => {
      const execution = await executor.execute(spec({ command: "echo hi", workdir: WORKSPACE, timeoutMs: 5000, sandboxPolicy: { mode: "workspace-write", workspaceRoot: WORKSPACE } }));
      await execution.result();
    },
    (error) => !(error instanceof SandboxUnavailableError) && /** @type {Error} */ (error).message.includes("the pipe was closed"),
    "no runner signature: the error is the command's own",
  );
});

check("a native spawn failure in the agent path retries once on the one-shot path", async () => {
  const { executor } = makeExecutor();
  const { SpawnError } = await import("../lib/agent-errors.js");
  executor.executionAgent = () => asAgent({
    exec: async () => {
      throw new SpawnError("spawn wsl.exe ENOENT");
    },
  });
  /** @type {Array<readonly string[]>} */
  const oneShots = [];
  spawnView(executor).executeArgv = async (resolved, argvBuilder) => {
    oneShots.push(await argvBuilder(new AbortController().signal));
    return oneShotResult();
  };
  const execution = await executor.execute(spec({ command: "echo hi", workdir: WORKSPACE, timeoutMs: 5000 }));
  const result = await execution.result();
  assert.equal(result.exitCode, 0);
  assert.equal(oneShots.length, 1, "the fallback paid exactly one one-shot spawn");
});

// --- the arms the refusal-only checks never reached (filesystem side) -------

check("a host-path workspace root computes writable roots in the host vocabulary", async () => {
  const { fs } = makeFs();
  const target = { displayPath: "/home/andy/proj/a.ts", targetKey: FsTargetKey(`${WORKSPACE}\\a.ts`) };
  await assert.rejects(
    () => fs.checkedTarget(target, { mode: "workspace-write", workspaceRoot: "C:\\host\\proj" }),
    (error) => /** @type {{ code?: string }} */ (error).code === "FS_SANDBOX_DENIED",
    "a host root grants nothing inside the distro",
  );
});

check("a second distro's substrate is minted per distro and cached", async () => {
  const { fs } = makeFs();
  // No spawn until used: construction resolves the shared agent's shape only.
  const substrate = await fs.agentSubstrateFor("ze-debian");
  assert.ok(substrate, "the per-distro substrate constructs over the shared agent");
  assert.equal(await fs.agentSubstrateFor("ze-debian"), substrate, "the second call rides the cache");
  const agent = await fs.publicationAgentFor("ze-debian");
  assert.ok(agent, "the per-distro publication agent resolves through the same cache shape");
});

checkPosix("resolve answers through the substrate; a relative path bases on the probed home", async () => {
  const { fs, substrate } = makeFs({ wslPath: join(factBin, "wsl.exe") });
  const absolute = await fs.resolve("/home/andy/proj/a.ts");
  assert.equal(absolute.displayPath, "/home/andy/proj/a.ts", "a linux path resolves to itself");
  const relative = await fs.resolve("proj/a.ts");
  assert.equal(relative.displayPath, "/home/ze-user/proj/a.ts", "the empty cwd bases on the probed distro home");
  assert.deepEqual(substrate.resolveCalls, ["/home/andy/proj/a.ts", "/home/ze-user/proj/a.ts"], "the substrate saw the linux coordinates");
  // A substrate refusal surfaces in the peer dialect, not as a raw crash.
  methodTable(substrate).resolve = async () => {
    throw new FsCodedError(`cannot resolve "/x": stale`, "FS_STALE_VERSION");
  };
  await assert.rejects(
    () => fs.resolve("/home/andy/proj/a.ts"),
    (error) => /** @type {{ code?: string }} */ (error).code === "FS_STALE_VERSION",
    "resolve maps refusals",
  );
});

checkPosix("lstat answers through the substrate with the same base resolution", async () => {
  const { fs, substrate } = makeFs({ wslPath: join(factBin, "wsl.exe") });
  const methods = methodTable(substrate);
  methods.lstat = async () => ({ type: "file" });
  const info = await fs.lstat("proj/a.ts");
  assert.equal(/** @type {{ type?: string }} */ (info).type, "file", "the substrate's answer rides the wrapper");
  methods.lstat = async () => {
    throw new FsCodedError(`cannot inspect "/x": stale`, "FS_STALE_VERSION");
  };
  await assert.rejects(
    () => fs.lstat("/home/andy/proj/a.ts"),
    (error) => /** @type {{ code?: string }} */ (error).code === "FS_STALE_VERSION",
    "lstat maps refusals",
  );
});

check("a Windows drive path is served through its linux mount and the distro fallback", async () => {
  const { fs, substrate } = makeFs({ wslPath: join(factBin, "wsl.exe") });
  const resolved = await fs.resolve("C:\\proj\\file.txt");
  assert.equal(resolved.displayPath, "/mnt/c/proj/file.txt", "the drive path rides its mount");
  methodTable(substrate).lstat = async () => ({ type: "file" });
  const info = await fs.lstat("C:\\proj\\file.txt");
  assert.equal(/** @type {{ type?: string }} */ (info).type, "file", "lstat takes the same mount road");
});

checkPosix("distroForPolicy falls through the policy root to the probed default", async () => {
  const auto = makeFs({ distro: "", wslPath: join(factBin, "wsl.exe") });
  assert.equal(
    await auto.fs.distroForPolicy({ mode: "workspace-write", workspaceRoot: "C:\\host\\proj" }),
    "ze-ubuntu",
    "no candidate names a distro: the probe answers",
  );
});

checkPosix("distroForPath falls through candidates to the probed default", async () => {
  const auto = makeFs({ distro: "", wslPath: join(factBin, "wsl.exe") });
  assert.equal(await auto.fs.distroForPath("C:\\proj"), "ze-ubuntu", "no candidate names a distro: the probe answers");
  assert.equal(auto.fs.resolvedDistro, "ze-ubuntu", "the probed default is cached for the provider's life");
});

check("distroForTarget falls back to the display path when the key names no distro", async () => {
  const { fs } = makeFs();
  const target = { displayPath: "/home/x/f", targetKey: FsTargetKey("C:\\proj\\f") };
  assert.equal(await fs.distroForTarget(target), DISTRO, "the key names no distro: the pin answers");
});

check("a move between two distros is refused before any substrate runs it", async () => {
  // A move is one rename inside ONE distro — the source's. Given a
  // destination in another distro, the substrate used to apply that Linux
  // path here and land the file at it in the WRONG distro.
  const source = { displayPath: "/home/andy/a.ts", targetKey: FsTargetKey(`${WORKSPACE}\\a.ts`) };
  const foreign = { displayPath: "/home/andy/a.ts", targetKey: FsTargetKey("\\\\wsl.localhost\\debian\\home\\andy\\a.ts") };
  const escalated = /** @type {{ mode: "danger-full-access", workspaceRoot: string }} */ ({ mode: "danger-full-access", workspaceRoot: WORKSPACE });
  for (const options of [{}, { policy: escalated }]) {
    const { fs, substrate } = makeFs(options);
    let moves = 0;
    Object.assign(substrate, { moveFile: async () => { moves += 1; return {}; } });
    await assert.rejects(
      () => fs.moveFile(source, foreign, {}),
      (error) => {
        const failure = /** @type {{ code?: string, message?: string }} */ (error);
        return failure.code === "FS_OUTSIDE_DISTRO" && /different WSL distros/.test(failure.message ?? "");
      },
      "under workspace-write the refusal comes before the fence's escalation offer; under danger-full-access, before the misdirected rename",
    );
    assert.equal(moves, 0, "the substrate never sees a cross-distro move");
  }
  // Both endpoints in one distro still move.
  const { fs, substrate } = makeFs();
  let moves = 0;
  Object.assign(substrate, { moveFile: async () => { moves += 1; return {}; } });
  const sameDistro = { displayPath: "/home/andy/b.ts", targetKey: FsTargetKey(`\\\\wsl.localhost\\${DISTRO}\\home\\andy\\proj\\b.ts`) };
  await fs.moveFile(source, sameDistro, {});
  assert.equal(moves, 1, "a move inside one distro is not refused");
});

check("a move into a Windows drive path reaches the substrate as the distro's /mnt spelling, unfenced or not", async () => {
  // Under `sandbox: false` the fence returns the host target verbatim; the
  // Linux agent used to receive the literal `C:\...` and create a file by
  // that name (then remove the source).
  const source = { displayPath: "/home/andy/a.ts", targetKey: FsTargetKey(`${WORKSPACE}\\a.ts`) };
  const hostDestination = { displayPath: "C:\\Users\\x\\out.txt", targetKey: FsTargetKey("C:\\Users\\x\\out.txt") };
  const { fs, substrate } = makeFs({ sandbox: false });
  /** @type {Array<{ targetKey: string }>} */
  const seen = [];
  /** @type {(from: unknown, to: { targetKey: string }) => Promise<Record<string, never>>} */
  const recordMove = async (_from, to) => { seen.push(to); return {}; };
  Object.assign(substrate, { moveFile: recordMove });
  await fs.moveFile(source, hostDestination, {});
  assert.equal(seen.length, 1, "the move runs");
  assert.match(String(seen[0]?.targetKey), /\\mnt\\c\\Users\\x\\out\.txt$/, `the destination is translated (${String(seen[0]?.targetKey)})`);
  assert.doesNotMatch(String(seen[0]?.targetKey), /^C:/, "never the literal drive path");
  // Under workspace-write the same destination is simply outside the roots —
  // refused by the fence as the distro path it now is, never misnamed.
  const fenced = makeFs();
  /** @type {Array<{ targetKey: string }>} */
  const fencedSeen = [];
  /** @type {(from: unknown, to: { targetKey: string }) => Promise<Record<string, never>>} */
  const recordFencedMove = async (_from, to) => { fencedSeen.push(to); return {}; };
  Object.assign(fenced.substrate, { moveFile: recordFencedMove });
  await assert.rejects(() => fenced.fs.moveFile(source, hostDestination, {}), (error) => /** @type {{ code?: string }} */ (error).code === "FS_SANDBOX_DENIED");
  assert.equal(fencedSeen.length, 0, "the fence refuses before any substrate runs");
  const { fs: unfencedFs } = makeFs({ sandbox: false });
  const elsewhere = { displayPath: "\\\\fileserver\\share\\out.txt", targetKey: FsTargetKey("\\\\fileserver\\share\\out.txt") };
  await assert.rejects(
    () => unfencedFs.moveFile(source, elsewhere, {}),
    (error) => /** @type {{ code?: string }} */ (error).code === "FS_OUTSIDE_DISTRO",
    "a host share the distro does not mount is refused, not misnamed",
  );
});

check("the v7 mutation wrappers fence through checkedTarget and ride the substrate", async () => {
  const { fs, substrate } = makeFs();
  const target = { displayPath: "/home/andy/proj/a.ts", targetKey: FsTargetKey(`${WORKSPACE}\\a.ts`) };
  const policy = /** @type {{ mode: "workspace-write", workspaceRoot: string }} */ ({ mode: "workspace-write", workspaceRoot: WORKSPACE });
  const hunks = [{ lineNumber: 1, oldLines: ["one"], newLines: ["two"], isEndOfFile: false }];
  const methods = methodTable(substrate);
  /** @type {string[]} */
  const calls = [];
  methods.patchText = async () => { calls.push("patchText"); return { version: "v9", after: "new" }; };
  methods.deleteFile = async () => { calls.push("deleteFile"); return { version: "v10" }; };
  methods.moveFile = async () => { calls.push("moveFile"); return { version: "v11" }; };
  await fs.patchText(target, hunks, undefined, undefined, policy);
  await fs.deleteFile(target, undefined, undefined, policy);
  await fs.moveFile(target, target, {}, undefined, policy);
  assert.deepEqual(calls, ["patchText", "deleteFile", "moveFile"], "each wrapper reached its substrate route");
  // A refusal from the substrate surfaces in the peer dialect on every route.
  /** @type {Array<[string, () => Promise<unknown>]>} */
  const refusalRoutes = [
    ["patchText", () => fs.patchText(target, hunks, undefined, undefined, policy)],
    ["deleteFile", () => fs.deleteFile(target, undefined, undefined, policy)],
    ["moveFile", () => fs.moveFile(target, target, {}, undefined, policy)],
  ];
  for (const [name, run] of refusalRoutes) {
    methods[name] = async () => {
      throw new FsCodedError(`cannot ${name} "/x": stale`, "FS_STALE_VERSION");
    };
    await assert.rejects(run, (error) => /** @type {{ code?: string }} */ (error).code === "FS_STALE_VERSION", `${name} maps refusals`);
  }
});

check("every mutation wrapper fences first: a refused target never reaches the substrate", async () => {
  const hunks = [{ lineNumber: 1, oldLines: ["one"], newLines: ["two"], isEndOfFile: false }];
  /** A target inside the workspace, as the fence's re-resolve hands it back. */
  const inside = { displayPath: "/home/andy/proj/a.ts", targetKey: FsTargetKey(`${WORKSPACE}\\a.ts`) };
  /** A target outside every writable root. */
  const outside = { displayPath: "/etc/passwd", targetKey: FsTargetKey("\\\\wsl.localhost\\ubuntu\\etc\\passwd") };
  /**
   * The fence's verdicts a check can ask for.
   * @typedef {{ mode: "read-only" | "workspace-write" | "danger-full-access", workspaceRoot: string }} FencePolicy
   */
  /**
   * One mutation route: the provider's call, and the substrate methods it would reach.
   * @typedef {(fs: WslFileSystem, target: { displayPath: string, targetKey: FsTargetKey }, policy: FencePolicy) => Promise<unknown>} Mutation
   */
  /** @type {Array<[string, Mutation, string[]]>} */
  const mutations = [
    ["writeText", (fs, target, policy) => fs.writeText(target, "x", { createMode: 0o644 }, undefined, policy), ["writeText"]],
    ["editText", (fs, target, policy) => fs.editText(target, { oldString: "a", newString: "b", replaceAll: false }, undefined, undefined, policy), ["editText"]],
    ["patchText", (fs, target, policy) => fs.patchText(target, hunks, undefined, undefined, policy), ["patchText"]],
    ["deleteFile", (fs, target, policy) => fs.deleteFile(target, undefined, undefined, policy), ["deleteFile"]],
    ["moveFile, source refused", (fs, target, policy) => fs.moveFile(target, inside, {}, undefined, policy), ["moveFile"]],
    ["moveFile, destination refused", (fs, target, policy) => fs.moveFile(inside, target, {}, undefined, policy), ["moveFile"]],
  ];
  /** Script the substrate so it records every route it is asked for. */
  const wired = (/** @type {string[]} */ routes) => {
    const made = makeFs();
    /** @type {string[]} */
    const reached = [];
    const methods = methodTable(made.substrate);
    for (const route of routes) methods[route] = async () => { reached.push(route); return {}; };
    return { ...made, reached };
  };
  /** @type {Array<[string, FencePolicy, { displayPath: string, targetKey: FsTargetKey }]>} */
  const refusals = [
    ["workspace-write, target outside every writable root", { mode: "workspace-write", workspaceRoot: WORKSPACE }, outside],
    ["read-only, target inside the workspace", { mode: "read-only", workspaceRoot: WORKSPACE }, inside],
  ];
  for (const [scenario, policy, target] of refusals) {
    for (const [name, mutate, routes] of mutations) {
      const { fs, reached } = wired(routes);
      await assert.rejects(
        () => mutate(fs, target, policy),
        (error) => /** @type {{ code?: string }} */ (error).code === "FS_SANDBOX_DENIED",
        `${scenario}: ${name} refuses with the sandbox code`,
      );
      assert.deepEqual(reached, [], `${scenario}: ${name} never reaches the substrate`);
    }
  }
  // The control: under an allowing policy each route does reach its stub, so
  // the refusals above are the fence's doing, not a stub wired to nothing.
  for (const [name, mutate, routes] of mutations) {
    const { fs, reached } = wired(routes);
    await mutate(fs, inside, { mode: "workspace-write", workspaceRoot: WORKSPACE });
    assert.deepEqual(reached, routes, `${name} reaches its substrate under an allowing policy`);
  }
});

checkPosix("watch arms the distro watcher for an in-distro target", async () => {
  // The real `armDistroWatcher` over the fake `wsl.exe`: what the provider
  // armed is what the fake was asked to run. The fake is a POSIX script, so
  // on Windows — where it cannot be spawned — the check is deferred rather
  // than left to pass on any spawn error, which is what it used to do.
  const log = join(factBin, "watch-argv.log");
  rmSync(log, { force: true });
  const savedLog = process.env.DSH_FAKE_LOG;
  process.env.DSH_FAKE_LOG = log;
  try {
    const { fs } = makeFs({ wslPath: join(factBin, "wsl.exe") });
    const target = { displayPath: "/home/andy/proj", targetKey: FsTargetKey(WORKSPACE) };
    const controller = new AbortController();
    /** @type {Array<Error | undefined>} */
    const reports = [];
    /** Every spawn the fake saw, one argv each. */
    const spawns = () => (existsSync(log) ? readFileSync(log, "utf8").split("\x1e").filter((record) => record.length > 0).map((record) => record.replace(/\x1f$/, "").split("\x1f")) : []);
    const close = await fs.watch(target, (error) => reports.push(error), controller.signal);
    const loop = spawns()[0] ?? [];
    assert.deepEqual(loop.slice(0, 5), ["-d", "ubuntu", "--exec", "sh", "-c"], "the watcher runs inside the target's distro");
    assert.deepEqual(loop.slice(-2), ["wsl-watch", "/home/andy/proj"], "armed on the Linux coordinate the UNC target names");
    assert.deepEqual(reports, [], "an armed watch reports nothing");
    await close();
    // The stopper is fire-and-forget on the host; its line lands a beat later.
    let stopper = spawns()[1] ?? [];
    for (let attempt = 0; attempt < 100 && stopper.length === 0; attempt += 1) {
      await new Promise((resolve) => setTimeout(resolve, 20));
      stopper = spawns()[1] ?? [];
    }
    assert.deepEqual(stopper.slice(0, 5), ["-d", "ubuntu", "--exec", "sh", "-c"], "closing stops the loop inside the distro");
    // The stopper re-verifies the announced PID's cmdline still carries the
    // wsl-watch marker and the watched path before it signals — a recycled
    // PID must not take the TERM meant for the loop.
    const stopperScript = stopper[5] ?? "";
    assert.match(stopperScript, /\/proc\/\$P\/cmdline/, "the pid is re-verified against the loop's cmdline");
    assert.match(stopperScript, /kill -TERM "\$P"/, "the verified pid is the signal target");
    assert.equal(stopper[6], "sh", "the script's arguments follow the sh -c convention");
    assert.match(stopper[7] ?? "", /^[1-9][0-9]*$/, "by the pid the loop reported");
    assert.deepEqual(stopper.slice(8), ["wsl-watch", "/home/andy/proj"], "with the loop's marker and watched path as its checks");
    assert.deepEqual(reports, [], "a closed watch reports no error");
  } finally {
    if (savedLog === undefined) delete process.env.DSH_FAKE_LOG;
    else process.env.DSH_FAKE_LOG = savedLog;
  }
});

check("host app.asar read-only operations delegate to LocalFileSystem while mutations fail closed", async () => {
  const asarPath = "C:\\Program Files\\DeepSeek Harness\\resources\\app.asar\\skills\\dsh-doc";
  const target = { displayPath: asarPath, targetKey: FsTargetKey(asarPath) };
  /** @type {string[]} */
  const delegated = [];
  const proto = /** @type {Record<string, unknown>} */ (/** @type {unknown} */ (LocalFileSystem.prototype));
  const saved = {
    resolve: proto.resolve,
    lstat: proto.lstat,
    stat: proto.stat,
    readText: proto.readText,
    streamText: proto.streamText,
    readBytes: proto.readBytes,
    readByteRange: proto.readByteRange,
    listDir: proto.listDir,
  };
  proto.resolve = async (/** @type {string} */ p) => { delegated.push(`resolve:${p}`); return target; };
  proto.lstat = async (/** @type {string} */ p) => { delegated.push(`lstat:${p}`); return { kind: "directory" }; };
  proto.stat = async () => { delegated.push("stat"); return { kind: "directory" }; };
  proto.readText = async () => { delegated.push("readText"); return "# doc"; };
  proto.streamText = async () => {
    delegated.push("streamText");
    return (async function* () { yield "# doc"; })();
  };
  proto.readBytes = async () => { delegated.push("readBytes"); return Uint8Array.from([1, 2]); };
  proto.readByteRange = async () => { delegated.push("readByteRange"); return Uint8Array.from([1]); };
  proto.listDir = async () => { delegated.push("listDir"); return []; };
  try {
    const { fs } = makeFs({ sandbox: true, denyReads: ["~/.ssh"] });
    let agentCalled = false;
    fs.publicationAgentFor = async () => {
      agentCalled = true;
      throw new Error("distro agent must not be used for host .asar reads");
    };

    assert.deepEqual(await fs.resolve(asarPath), target);
    assert.deepEqual(await fs.lstat(asarPath), { kind: "directory" });
    assert.deepEqual(await fs.stat(target), { kind: "directory" });
    assert.equal(await fs.readText(target), "# doc");
    for await (const _chunk of await fs.streamText(target)) { /* drain */ }
    assert.deepEqual(await fs.readBytes(target, undefined, 16), Uint8Array.from([1, 2]));
    assert.deepEqual(await fs.readByteRange(target, { offset: 0, length: 1 }), Uint8Array.from([1]));
    assert.deepEqual(await fs.listDir(target), []);
    assert.equal(agentCalled, false, "host .asar reads bypass the distro agent completely");
    assert.deepEqual(delegated, [
      `resolve:${asarPath}`,
      `lstat:${asarPath}`,
      "stat",
      "readText",
      "streamText",
      "readBytes",
      "readByteRange",
      "listDir",
    ]);

    await assert.rejects(
      () => fs.writeText(target, "x", { createMode: 0o644 }, undefined, { mode: "workspace-write", workspaceRoot: WORKSPACE }),
      (error) => error instanceof FsError && error.code === "FS_SANDBOX_DENIED",
    );
    const { fs: unconfined } = makeFs({ sandbox: false });
    await assert.rejects(
      () => unconfined.writeText(target, "x", { createMode: 0o644 }, undefined, { mode: "workspace-write", workspaceRoot: WORKSPACE }),
      (error) => error instanceof FsError && error.code === "FS_IO_ERROR" && /packaged host archive/.test(error.message),
    );
  } finally {
    Object.assign(proto, saved);
  }
});

check("networkIsolation=none forwards unshareNet identically on resident, session-runtime, and one-shot paths", async () => {
  const { executor, agentCalls } = makeExecutor({ networkIsolation: "none", sessionSandbox: false });
  /** @type {boolean[]} */
  const unshareCalls = [];
  const fakeCore = /** @type {{ confine: (argv: string[], policy: { mode: string, workspaceRoot: string }, options?: { unshareNet?: boolean }) => Promise<unknown> }} */ (/** @type {unknown} */ (executor.sandbox));
  const realConfine = fakeCore.confine.bind(fakeCore);
  fakeCore.confine = async (argv, policy, options) => {
    unshareCalls.push(options?.unshareNet === true);
    return realConfine(argv, policy, options);
  };

  await executor.execute(spec({ command: "echo hi", workdir: WORKSPACE, timeoutMs: 5000, sandboxPolicy: { mode: "workspace-write", workspaceRoot: WORKSPACE } }));
  assert.deepEqual(unshareCalls, [true], "resident confined command passes unshareNet: true");
  assert.equal(agentCalls.length, 1);

  // Escalated commands must not unshare networking even when networkIsolation: "none".
  await executor.execute(spec({ command: "echo open", workdir: WORKSPACE, timeoutMs: 5000, sandboxPolicy: { mode: "danger-full-access", workspaceRoot: WORKSPACE } }));
  assert.equal(unshareCalls.length, 1, "danger-full-access bypasses confinement and unshareNet");
  assert.equal(agentCalls.length, 2);

  // One-shot path receives the exact same unshareNet flag.
  const { executor: oneShotExec } = makeExecutor({ networkIsolation: "none", viaAgent: false });
  /** @type {boolean[]} */
  const oneShotFlags = [];
  const oneShotCore = /** @type {{ confine: (argv: string[], policy: { mode: string, workspaceRoot: string }, options?: { unshareNet?: boolean }) => Promise<unknown> }} */ (/** @type {unknown} */ (oneShotExec.sandbox));
  const realOneShotConfine = oneShotCore.confine.bind(oneShotCore);
  oneShotCore.confine = async (argv, policy, options) => {
    oneShotFlags.push(options?.unshareNet === true);
    return realOneShotConfine(argv, policy, options);
  };
  /** @type {readonly string[]} */
  let capturedArgv = [];
  spawnView(oneShotExec).executeArgv = async (_resolved, argvBuilder) => {
    capturedArgv = await argvBuilder(new AbortController().signal);
    return /** @type {ShellExecution} */ (/** @type {unknown} */ ({
      result: async () => ({ exitCode: 0, signal: null, timedOut: false, aborted: false, timeoutMs: 5, stdout: { text: "", lossy: false, truncated: false }, stderr: { text: "", lossy: false, truncated: false } }),
    }));
  };
  await oneShotExec.execute(spec({ command: "echo one-shot", workdir: WORKSPACE, timeoutMs: 5000, sandboxPolicy: { mode: "workspace-write", workspaceRoot: WORKSPACE } }));
  assert.deepEqual(oneShotFlags, [true], "one-shot confined command passes unshareNet: true");
  assert.equal(capturedArgv.includes("/usr/bin/bwrap"), true);

  // Session runtime isolates networkIsolation: "none" into its own runtime key with --unshare-net.
  const { executor: scoped } = makeExecutor({ networkIsolation: "none", sessionSandbox: true });
  /** @type {Array<{ argvPrefix: string[] }>} */
  const spawns = [];
  const registry = new SessionRuntimes({
    spawnAgent: (options) => {
      spawns.push(options);
      return /** @type {WslAgent} */ (/** @type {unknown} */ ({ close: async () => {} }));
    },
    stopScope: () => {},
  });
  scoped.sessionRuntimes = registry;
  const resolved = /** @type {Parameters<WslShellExecutor["sessionRuntimeFor"]>[1]} */ (/** @type {unknown} */ ({ workdir: WORKSPACE }));
  const scopedPolicy = { mode: "workspace-write", workspaceRoot: WORKSPACE, sessionId: "session-net-none" };
  scoped.sessionRuntimeFor(scopedPolicy, resolved, DISTRO, [], [], false, { dirs: [], files: [] }, true);
  assert.equal((spawns[0]?.argvPrefix ?? []).includes("--unshare-net"), true, "session runtime includes --unshare-net when unshareNet is true");
  await scoped.disposeSessionRuntimes();
});

check("allowDevices=[kvm] forwards --dev-bind identically across resident, session-runtime, and one-shot paths with probe caching", async () => {
  resetAllowedDevicesCache();
  let probeCalls = 0;
  /** @type {string[]} */
  const warnings = [];
  const { executor, agentCalls } = makeExecutor({
    allowDevices: ["kvm"],
    sessionSandbox: false,
    logger: { warn: (/** @type {string} */ msg) => warnings.push(msg), debug: () => {} },
  });
  executor.allowDevicesProbe = async () => {
    probeCalls += 1;
    return "/dev/kvm|character-device\n";
  };
  /** @type {Array<readonly string[] | undefined>} */
  const residentDevices = [];
  const fakeCore = /** @type {{ confine: (argv: string[], policy: { mode: string, workspaceRoot: string }, options?: { allowDevices?: readonly string[] }) => Promise<unknown> }} */ (/** @type {unknown} */ (executor.sandbox));
  const realConfine = fakeCore.confine.bind(fakeCore);
  fakeCore.confine = async (argv, policy, options) => {
    residentDevices.push(options?.allowDevices);
    return realConfine(argv, policy, options);
  };

  await executor.execute(spec({ command: "echo kvm1", workdir: WORKSPACE, timeoutMs: 5000, sandboxPolicy: { mode: "workspace-write", workspaceRoot: WORKSPACE } }));
  await executor.execute(spec({ command: "echo kvm2", workdir: WORKSPACE, timeoutMs: 5000, sandboxPolicy: { mode: "workspace-write", workspaceRoot: WORKSPACE } }));
  assert.equal(probeCalls, 1, "two consecutive confined commands share one cached device probe");
  assert.deepEqual(residentDevices, [["kvm"], ["kvm"]]);
  assert.equal(agentCalls.length, 2);

  // danger-full-access skips both probe and confinement.
  await executor.execute(spec({ command: "echo open", workdir: WORKSPACE, timeoutMs: 5000, sandboxPolicy: { mode: "danger-full-access", workspaceRoot: WORKSPACE } }));
  assert.equal(probeCalls, 1);
  assert.equal(residentDevices.length, 2);

  // One-shot path forwards the same allowDevices list to sandbox.confine.
  const { executor: oneShotExec } = makeExecutor({ allowDevices: ["kvm"], viaAgent: false });
  oneShotExec.allowDevicesProbe = async () => {
    probeCalls += 1;
    return "/dev/kvm|character-device\n";
  };
  /** @type {Array<readonly string[] | undefined>} */
  const oneShotDevices = [];
  const oneShotCore = /** @type {{ confine: (argv: string[], policy: { mode: string, workspaceRoot: string }, options?: { allowDevices?: readonly string[] }) => Promise<unknown> }} */ (/** @type {unknown} */ (oneShotExec.sandbox));
  const realOneShotConfine = oneShotCore.confine.bind(oneShotCore);
  oneShotCore.confine = async (argv, policy, options) => {
    oneShotDevices.push(options?.allowDevices);
    return realOneShotConfine(argv, policy, options);
  };
  /** @type {readonly string[]} */
  let capturedArgv = [];
  spawnView(oneShotExec).executeArgv = async (_resolved, argvBuilder) => {
    capturedArgv = await argvBuilder(new AbortController().signal);
    return /** @type {ShellExecution} */ (/** @type {unknown} */ ({
      result: async () => ({ exitCode: 0, signal: null, timedOut: false, aborted: false, timeoutMs: 5, stdout: { text: "", lossy: false, truncated: false }, stderr: { text: "", lossy: false, truncated: false } }),
    }));
  };
  await oneShotExec.execute(spec({ command: "echo one-shot-kvm", workdir: WORKSPACE, timeoutMs: 5000, sandboxPolicy: { mode: "workspace-write", workspaceRoot: WORKSPACE } }));
  assert.deepEqual(oneShotDevices, [["kvm"]], "one-shot confined command passes allowDevices: [kvm]");
  assert.equal(capturedArgv.includes("/usr/bin/bwrap"), true);
  assert.equal(probeCalls, 1, "one-shot reuses the same cached device probe");

  // Session runtime isolates allowDevices into its own key and passes --dev-bind /dev/kvm /dev/kvm.
  const { executor: scoped } = makeExecutor({ allowDevices: ["kvm"], sessionSandbox: true });
  /** @type {Array<{ argvPrefix: string[] }>} */
  const spawns = [];
  scoped.sessionRuntimes = new SessionRuntimes({
    spawnAgent: (options) => {
      spawns.push(options);
      return /** @type {WslAgent} */ (/** @type {unknown} */ ({ close: async () => {} }));
    },
    stopScope: () => {},
  });
  const resolved = /** @type {Parameters<WslShellExecutor["sessionRuntimeFor"]>[1]} */ (/** @type {unknown} */ ({ workdir: WORKSPACE }));
  const scopedPolicy = { mode: "workspace-write", workspaceRoot: WORKSPACE, sessionId: "session-kvm" };
  scoped.sessionRuntimeFor(scopedPolicy, resolved, DISTRO, [], [], false, { dirs: [], files: [] }, false, ["kvm"]);
  scoped.sessionRuntimeFor(scopedPolicy, resolved, DISTRO, [], [], false, { dirs: [], files: [] }, false, []);
  assert.equal(spawns.length, 2, "allowDevices opt-in derives a distinct session runtime");
  const rtAt = (spawns[0]?.argvPrefix ?? []).indexOf("--dev-bind");
  assert.ok(rtAt > 0, "session runtime includes --dev-bind");
  assert.deepEqual((spawns[0]?.argvPrefix ?? []).slice(rtAt, rtAt + 3), ["--dev-bind", "/dev/kvm", "/dev/kvm"]);
  assert.equal((spawns[1]?.argvPrefix ?? []).includes("--dev-bind"), false);
  await scoped.disposeSessionRuntimes();

  // Missing /dev/kvm skips --dev-bind with a warning and lets the command run.
  resetAllowedDevicesCache();
  /** @type {string[]} */
  const missingWarnings = [];
  const { executor: missingExec } = makeExecutor({
    allowDevices: ["kvm"],
    sessionSandbox: false,
    logger: { warn: (/** @type {string} */ msg) => missingWarnings.push(msg), debug: () => {} },
  });
  missingExec.allowDevicesProbe = async () => "/dev/kvm|missing\n";
  /** @type {Array<readonly string[] | undefined>} */
  const missingDevices = [];
  const missingCore = /** @type {{ confine: (argv: string[], policy: { mode: string, workspaceRoot: string }, options?: { allowDevices?: readonly string[] }) => Promise<unknown> }} */ (/** @type {unknown} */ (missingExec.sandbox));
  const realMissingConfine = missingCore.confine.bind(missingCore);
  missingCore.confine = async (argv, policy, options) => {
    missingDevices.push(options?.allowDevices);
    return realMissingConfine(argv, policy, options);
  };
  await missingExec.execute(spec({ command: "echo no-kvm", workdir: WORKSPACE, timeoutMs: 5000, sandboxPolicy: { mode: "workspace-write", workspaceRoot: WORKSPACE } }));
  assert.deepEqual(missingDevices, [[]]);
  assert.equal(missingWarnings.length, 1);
  assert.match(missingWarnings[0] ?? "", /allowDevices entry "kvm" skipped/u);
  resetAllowedDevicesCache();
});

for (const [name, fn] of checks) await runCheck(name, fn, tally);
const failed = checks.length - tally.passed - tally.skipped;
const ran = checks.length - tally.skipped;
const note = skipNote(tally);
console.log(`\n${tally.passed}/${ran} provider checks pass${note.length === 0 ? "" : ` (${note})`}`);
if (failed > 0) process.exitCode = 1;
