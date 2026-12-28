/**
 * Regression checks for issue #174: shared single-flight probes must not bind
 * the first caller's AbortSignal; each caller races its own signal against the
 * shared work, including on a cached/resolved branch.
 *
 *   node --test test/sandbox-probe-174.test.mjs
 */
import assert from "node:assert/strict";
import test from "node:test";
import { existsSync } from "node:fs";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { bwrapUsable, createSandboxCore } from "../lib/sandbox-core.js";
import {
  resetDistroNodeCacheForTests,
  resetEnvironmentDaemonCacheForTests,
  resolveDistroNode,
  stageBwrapShim,
  stageEnvironmentDaemon,
} from "../lib/environment-wsl-core.js";

/** Mirrors the peer error's documented contract; see lib/sandbox-core.js. */
class SandboxUnavailableError extends Error {
  /**
   * @param {string} mode - the mode that is unavailable.
   * @param {string} [detail] - the operator-facing reason.
   */
  constructor(mode, detail) {
    super(`sandbox mode "${mode}" is unavailable: ${detail}`);
    this.name = "SandboxUnavailableError";
    this.code = "SANDBOX_UNAVAILABLE";
  }
}

const WslSandbox = createSandboxCore({ SandboxUnavailableError });

/**
 * Wait for one of the fake child's marker files.
 * @param {string} path - the marker path.
 * @param {number} [timeoutMs] - maximum wait.
 * @returns {Promise<void>} resolves once the file exists.
 */
async function waitFor(path, timeoutMs = 5000) {
  const deadline = Date.now() + timeoutMs;
  while (!existsSync(path)) {
    if (Date.now() >= deadline) throw new Error(`timed out waiting for ${path}`);
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

/**
 * Write a fake `wsl.exe` Node script (the core's `.mjs` seam). It records each
 * invocation, writes a started marker, waits for the release marker, then
 * prints the configured stdout. It never listens to an abort signal itself:
 * the signal is applied by the production runner.
 * @param {string} dir - scratch directory.
 * @param {string} name - script filename.
 * @param {object} options - fake behavior.
 * @param {string} options.calls - invocation log path.
 * @param {string} options.started - started marker path.
 * @param {string} options.release - release marker path.
 * @param {string} [options.stdout] - stdout text.
 * @param {boolean} [options.readStdin] - drain stdin before starting.
 * @returns {Promise<string>} the script path.
 */
async function fakeWsl(dir, name, { calls, started, release, stdout = "", readStdin = false }) {
  const path = join(dir, name);
  const lines = [
    'import { appendFileSync, existsSync, writeFileSync } from "node:fs";',
    ...(readStdin ? ["const chunks = [];", "for await (const chunk of process.stdin) chunks.push(chunk);"] : []),
    `appendFileSync(${JSON.stringify(calls)}, "call\\n");`,
    `writeFileSync(${JSON.stringify(started)}, "");`,
    `const deadline = Date.now() + 5000;`,
    `while (!existsSync(${JSON.stringify(release)}) && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 10));`,
    `if (!existsSync(${JSON.stringify(release)})) process.exit(2);`,
    `process.stdout.write(${JSON.stringify(stdout)});`,
  ];
  await writeFile(path, `${lines.join("\n")}\n`);
  return path;
}

/**
 * Create one clean scratch directory for a test.
 * @param {string} label - temp-directory prefix.
 * @returns {Promise<string>} the directory.
 */
async function scratch(label) {
  return mkdtemp(join(tmpdir(), `dsh-probe-174-${label}-`));
}

/**
 * Count the lines of a fake's invocation log.
 * @param {string} calls - log path.
 * @returns {Promise<number>} invocation count.
 */
async function callCount(calls) {
  return (await readFile(calls, "utf8")).trim().split("\n").filter(Boolean).length;
}

test("bwrapUsable shares one probe, cancels only the aborting caller, and races a cached caller's signal", async () => {
  const dir = await scratch("bwrap-usable");
  try {
    const calls = join(dir, "calls");
    const started = join(dir, "started");
    const release = join(dir, "release");
    const wslPath = await fakeWsl(dir, "wsl.mjs", { calls, started, release });
    const controller = new AbortController();
    const reason = new Error("first caller cancelled");
    const aborted = bwrapUsable({ wslPath, distro: "probe-usable", signal: controller.signal });
    await waitFor(started);
    const peer = bwrapUsable({ wslPath, distro: "probe-usable" });
    controller.abort(reason);
    await assert.rejects(() => aborted, (error) => error === reason);
    await writeFile(release, "");
    assert.equal(await peer, true, "the other caller still gets the shared successful verdict");
    assert.equal(await callCount(calls), 1, "both concurrent callers shared one probe");
    const cached = new AbortController();
    const cachedReason = new Error("cached caller already cancelled");
    cached.abort(cachedReason);
    await assert.rejects(
      () => bwrapUsable({ wslPath, distro: "probe-usable", signal: cached.signal }),
      (error) => error === cachedReason,
    );
    assert.equal(await callCount(calls), 1, "a cached answer is raced against the waiter's own signal without re-probing");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("checkWorkspaceRoot shares the physical check and cancels only its own caller", async () => {
  const dir = await scratch("workspace-root");
  try {
    const calls = join(dir, "calls");
    const started = join(dir, "started");
    const release = join(dir, "release");
    const wslPath = await fakeWsl(dir, "wsl.mjs", { calls, started, release });
    const sandbox = new WslSandbox({ wslPath });
    const controller = new AbortController();
    const reason = new Error("workspace check cancelled");
    const aborted = sandbox.checkWorkspaceRoot("probe-workspace", "/workspace", controller.signal);
    await waitFor(started);
    const peer = sandbox.checkWorkspaceRoot("probe-workspace", "/workspace");
    controller.abort(reason);
    await assert.rejects(() => aborted, (error) => error === reason);
    await writeFile(release, "");
    await peer;
    assert.equal(await callCount(calls), 1, "both concurrent callers shared one physical check");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("stageBwrapShim shares staging, ignores one caller's abort, and races a cached caller's signal", async () => {
  resetEnvironmentDaemonCacheForTests();
  const dir = await scratch("bwrap-shim");
  try {
    const calls = join(dir, "calls");
    const started = join(dir, "started");
    const release = join(dir, "release");
    const stagedDir = "/home/u/.cache/dsh-wsl/environment/bwrap-shim/probe";
    const wslPath = await fakeWsl(dir, "wsl.mjs", { calls, started, release, stdout: stagedDir, readStdin: true });
    const controller = new AbortController();
    const reason = new Error("shim caller cancelled");
    const aborted = stageBwrapShim({ distro: "probe-shim", wslPath, signal: controller.signal });
    await waitFor(started);
    const peer = stageBwrapShim({ distro: "probe-shim", wslPath });
    controller.abort(reason);
    await assert.rejects(() => aborted, (error) => error === reason);
    await writeFile(release, "");
    assert.equal(await peer, stagedDir);
    assert.equal(await callCount(calls), 1, "both concurrent callers shared one copy");
    const cached = new AbortController();
    const cachedReason = new Error("cached shim caller already cancelled");
    cached.abort(cachedReason);
    await assert.rejects(
      () => stageBwrapShim({ distro: "probe-shim", wslPath, signal: cached.signal }),
      (error) => error === cachedReason,
    );
    assert.equal(await callCount(calls), 1, "the cached shim directory is raced without another copy");
  } finally {
    resetEnvironmentDaemonCacheForTests();
    await rm(dir, { recursive: true, force: true });
  }
});

test("stageEnvironmentDaemon shares staging, ignores one caller's abort, and races a cached caller's signal", async () => {
  resetEnvironmentDaemonCacheForTests();
  const dir = await scratch("daemon");
  try {
    const calls = join(dir, "calls");
    const started = join(dir, "started");
    const release = join(dir, "release");
    const daemonPath = join(dir, "daemon.js");
    await writeFile(daemonPath, '// dsh-exec-host-daemon {"protocol":{"major":1,"minor":0}}\n');
    const stagedPath = "/home/u/.cache/dsh-wsl/environment/p1/probe/daemon-1.js";
    const wslPath = await fakeWsl(dir, "wsl.mjs", { calls, started, release, stdout: stagedPath, readStdin: true });
    const controller = new AbortController();
    const reason = new Error("daemon caller cancelled");
    const aborted = stageEnvironmentDaemon({ distro: "probe-daemon", wslPath, daemonPath, signal: controller.signal });
    await waitFor(started);
    const peer = stageEnvironmentDaemon({ distro: "probe-daemon", wslPath, daemonPath });
    controller.abort(reason);
    await assert.rejects(() => aborted, (error) => error === reason);
    await writeFile(release, "");
    assert.equal(await peer, stagedPath);
    assert.equal(await callCount(calls), 1, "both concurrent callers shared one daemon staging copy");
    const cached = new AbortController();
    const cachedReason = new Error("cached daemon caller already cancelled");
    cached.abort(cachedReason);
    await assert.rejects(
      () => stageEnvironmentDaemon({ distro: "probe-daemon", wslPath, daemonPath, signal: cached.signal }),
      (error) => error === cachedReason,
    );
    assert.equal(await callCount(calls), 1, "the cached daemon path is raced without another copy");
  } finally {
    resetEnvironmentDaemonCacheForTests();
    await rm(dir, { recursive: true, force: true });
  }
});

test("resolveDistroNode shares the version probe, ignores one caller's abort, and races a cached caller's signal", async () => {
  resetDistroNodeCacheForTests();
  const dir = await scratch("distro-node");
  try {
    const calls = join(dir, "calls");
    const started = join(dir, "started");
    const release = join(dir, "release");
    const wslPath = await fakeWsl(dir, "wsl.mjs", { calls, started, release, stdout: "v24.22.3\n" });
    const controller = new AbortController();
    const reason = new Error("node probe caller cancelled");
    const aborted = resolveDistroNode({ distro: "probe-node", wslPath, signal: controller.signal });
    await waitFor(started);
    const peer = resolveDistroNode({ distro: "probe-node", wslPath });
    controller.abort(reason);
    await assert.rejects(() => aborted, (error) => error === reason);
    await writeFile(release, "");
    assert.equal(await peer, "v24.22.3");
    assert.equal(await callCount(calls), 1, "both concurrent callers shared one Node version probe");
    const cached = new AbortController();
    const cachedReason = new Error("cached node caller already cancelled");
    cached.abort(cachedReason);
    await assert.rejects(
      () => resolveDistroNode({ distro: "probe-node", wslPath, signal: cached.signal }),
      (error) => error === cachedReason,
    );
    assert.equal(await callCount(calls), 1, "the cached Node version is raced without another probe");
  } finally {
    resetDistroNodeCacheForTests();
    await rm(dir, { recursive: true, force: true });
  }
});
