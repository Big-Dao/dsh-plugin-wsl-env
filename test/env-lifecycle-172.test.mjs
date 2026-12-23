/**
 * Regression tests for GitHub issue #172 item 6:
 * - managed Node / Electron single-flight and atomic staged installs with trap cleanup
 * - no automatic root package installation by default and no `pacman -Syu`
 * - daemon channel `close()` grace/escalation lifecycle, `defaultStopScope` bounds/unref,
 *   and last-4KB stderr tail captured on child `close`.
 */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { EventEmitter } from "node:events";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { PassThrough } from "node:stream";
import { fileURLToPath, pathToFileURL } from "node:url";
import test from "node:test";
import {
  createWslEnvironmentTransport,
  defaultStopScope,
  ensureElectronRuntime,
  installElectronArchiveExtractor,
  installElectronRuntimeDependencies,
  installManagedElectron,
  installManagedNode,
  managedElectronBuildForArch,
  managedElectronCheckScript,
  managedElectronUploadScript,
  managedNodeDownloadScript,
  managedNodeUploadScript,
  resetEnvironmentDaemonCacheForTests,
} from "../lib/environment-wsl-core.js";

/** A no-op progress reporter for the host open contract. */
const testProgress = { stage() {}, log() {} };

const posixOnly = process.platform === "win32";

/**
 * @param {number} ms
 * @returns {Promise<void>}
 */
const sleep = (ms) => new Promise((resolve) => { setTimeout(resolve, ms); });

/**
 * Assert generated script parses cleanly under both POSIX sh and bash.
 * @param {string} script
 */
function assertShellSyntax(script) {
  const sh = spawnSync("sh", ["-n"], { input: script, encoding: "utf8" });
  assert.equal(sh.status, 0, `sh -n failed: ${sh.stderr}\n${script}`);
  const bash = spawnSync("bash", ["-n"], { input: script, encoding: "utf8" });
  if (bash.error === undefined) {
    assert.equal(bash.status, 0, `bash -n failed: ${bash.stderr}\n${script}`);
  }
}

/**
 * Run an `sh -c` installer script with an isolated HOME.
 * @param {string} script
 * @param {string} home
 * @param {Buffer} [input]
 * @returns {{ status: number | null, stdout: string, stderr: string }}
 */
function runHomeScript(script, home, input) {
  const result = spawnSync("sh", ["-c", script], {
    input: input ?? Buffer.alloc(0),
    encoding: "utf8",
    env: { ...process.env, HOME: home },
    timeout: 30_000,
  });
  return { status: result.status, stdout: result.stdout, stderr: result.stderr };
}

/**
 * Fake daemon child with controllable stdio and recorded signals.
 */
class FakeDaemonChild extends EventEmitter {
  constructor() {
    super();
    /** @type {PassThrough | null} */
    this.stdin = new PassThrough();
    /** @type {PassThrough | null} */
    this.stdout = new PassThrough();
    /** @type {PassThrough | null} */
    this.stderr = new PassThrough();
    /** @type {Array<NodeJS.Signals | number>} */
    this.signals = [];
  }

  /**
   * @param {NodeJS.Signals | number} [signal]
   * @returns {boolean}
   */
  kill(signal = "SIGTERM") {
    this.signals.push(signal);
    return true;
  }
}

/**
 * @param {FakeDaemonChild} child
 * @returns {import("../lib/environment-wsl-core.js").SpawnedDaemonProcess}
 */
const asSpawned = (child) => /** @type {import("../lib/environment-wsl-core.js").SpawnedDaemonProcess} */ (/** @type {unknown} */ (child));

test("managed install scripts pass sh -n and bash -n and contain staging, trap and rename", () => {
  const nodeBuild = { target: "linux-x64", sha256: "a".repeat(64), version: "24.22.3" };
  const electronBuild = managedElectronBuildForArch("x86_64", "44.11.5");
  const scripts = [
    managedNodeDownloadScript(nodeBuild, "https://nodejs.org/dist"),
    managedNodeUploadScript(nodeBuild),
    managedElectronUploadScript(electronBuild),
    managedElectronCheckScript(electronBuild),
  ];
  for (const script of scripts) assertShellSyntax(script);
  for (const script of scripts.slice(0, 3)) {
    assert.match(script, /mktemp -d "\$parent\//u);
    assert.match(script, /trap 'rm -rf "\$stage_root"' EXIT/u);
    assert.match(script, /trap 'exit 1' INT TERM HUP/u);
    assert.match(script, /mv -T "\$stage" "\$dir"/u);
    assert.match(script, /trap - EXIT INT TERM HUP/u);
    assert.doesNotMatch(script, /-Syu/u);
  }
});

test("single-flight: concurrent installManagedNode shares one run and deletes entry on settle", async () => {
  resetEnvironmentDaemonCacheForTests();
  /** @type {string[]} */
  const scripts = [];
  /** @type {() => void} */
  let release = () => {};
  const gate = new Promise((resolve) => { release = () => { resolve(undefined); }; });
  const base = {
    distro: "ubuntu",
    arch: "x86_64",
    build: { target: "linux-x64", sha256: "b".repeat(64), version: "24.22.3" },
  };
  const options = {
    ...base,
    runShell: async (/** @type {string} */ script) => {
      scripts.push(script);
      await gate;
      return "/managed/node/bin/node\n";
    },
  };
  const first = installManagedNode(options);
  const second = installManagedNode({ ...options });
  assert.equal(first, second, "concurrent callers for the same target share the identical in-flight promise");
  assert.deepEqual(scripts.length, 1, "only one install script started");
  release();
  assert.equal(await first, "/managed/node/bin/node");
  assert.equal(await second, "/managed/node/bin/node");

  // Settled entry is dropped: a subsequent call re-checks and runs again.
  await installManagedNode({
    ...base,
    runShell: async (/** @type {string} */ script) => { scripts.push(script); return "/managed/node/bin/node"; },
  });
  assert.equal(scripts.length, 2, "settled install is not cached in single-flight map");
});

test("single-flight: per-caller abort signal does not cancel the shared install for others", async () => {
  resetEnvironmentDaemonCacheForTests();
  let calls = 0;
  /** @type {() => void} */
  let release = () => {};
  const gate = new Promise((resolve) => { release = () => { resolve(undefined); }; });
  const controller = new AbortController();
  const runShell = async () => {
    calls += 1;
    await gate;
    return "/managed/node/bin/node";
  };
  const opts = {
    distro: "ubuntu",
    arch: "x86_64",
    build: { target: "linux-x64", sha256: "c".repeat(64), version: "24.22.3" },
    runShell,
  };
  const first = installManagedNode({ ...opts, signal: controller.signal });
  const second = installManagedNode({ ...opts, signal: new AbortController().signal });
  controller.abort(new Error("first caller left"));
  await assert.rejects(() => first, /first caller left/u);
  release();
  assert.equal(await second, "/managed/node/bin/node");
  assert.equal(calls, 1);
});

test("single-flight: failed installManagedNode clears registry so a retry runs fresh", async () => {
  resetEnvironmentDaemonCacheForTests();
  let attempts = 0;
  const base = {
    distro: "flaky-node-distro",
    arch: "x86_64",
    build: { target: "linux-x64", sha256: "d".repeat(64), version: "24.22.3" },
  };
  await assert.rejects(() => installManagedNode({
    ...base,
    runShell: async () => { attempts += 1; throw new Error("curl: connection refused"); },
    fetchBytes: async () => { throw new Error("host offline"); },
  }), /could not install managed Node/u);
  assert.equal(attempts, 1);

  const path = await installManagedNode({
    ...base,
    runShell: async () => { attempts += 1; return "/ok/node"; },
  });
  assert.equal(path, "/ok/node");
  assert.equal(attempts, 2, "retry after failure executed a fresh install");
});

test("single-flight: installManagedElectron shares in-flight uploads and clears on failure", async () => {
  resetEnvironmentDaemonCacheForTests();
  const payload = Buffer.from("electron-zip-payload");
  const sha256 = createHash("sha256").update(payload).digest("hex");
  /** @type {string[]} */
  const uploadScripts = [];
  /** @type {() => void} */
  let release = () => {};
  const gate = new Promise((resolve) => { release = () => { resolve(undefined); }; });
  const opts = {
    distro: "electron-sf",
    arch: "x86_64",
    version: "45.0.0",
    sha256,
    runShell: async () => "",
    fetchBytes: async () => payload,
    copyArchive: async (/** @type {string} */ script) => {
      uploadScripts.push(script);
      await gate;
      return "/home/u/.cache/electron/electron";
    },
  };
  const first = installManagedElectron(opts);
  const second = installManagedElectron({ ...opts });
  assert.equal(first, second);
  await sleep(20);
  assert.equal(uploadScripts.length, 1, "concurrent Electron installs share one upload");
  release();
  assert.equal(await first, "/home/u/.cache/electron/electron");
  assert.equal(await second, "/home/u/.cache/electron/electron");

  let attempts = 0;
  const flakyOpts = {
    ...opts,
    distro: "electron-flaky",
    copyArchive: async () => {
      attempts += 1;
      if (attempts === 1) throw new Error("upload failed");
      return "/ok/electron";
    },
  };
  await assert.rejects(() => installManagedElectron(flakyOpts), /upload failed/u);
  assert.equal(await installManagedElectron(flakyOpts), "/ok/electron");
  assert.equal(attempts, 2);
});

test("atomic Node upload script replaces partial caches, keeps good install on failure, cleans temp files", { skip: posixOnly }, () => {
  const root = mkdtempSync(join(tmpdir(), "dsh-node-atomic-"));
  try {
    const home = join(root, "home");
    mkdirSync(home, { recursive: true });
    const packageRoot = join(root, "node-v9.8.7-linux-x64");
    mkdirSync(join(packageRoot, "bin"), { recursive: true });
    writeFileSync(join(packageRoot, "bin", "node"), '#!/bin/sh\nif [ "$1" = "-v" ]; then echo "v9.8.7"; fi\n', { mode: 0o755 });
    mkdirSync(join(packageRoot, "lib", "node_modules", "npm", "bin"), { recursive: true });
    writeFileSync(join(packageRoot, "lib", "node_modules", "npm", "bin", "npm-cli.js"), "// npm\n");
    writeFileSync(join(packageRoot, "lib", "libnode.txt"), "runtime-lib\n");
    const archivePath = join(root, "node.tar.gz");
    const tar = spawnSync("tar", ["-czf", archivePath, "-C", root, "node-v9.8.7-linux-x64"], { encoding: "utf8" });
    assert.equal(tar.status, 0, tar.stderr);
    const tarball = readFileSync(archivePath);
    const sha256 = createHash("sha256").update(tarball).digest("hex");
    const build = { target: "linux-x64", sha256, version: "9.8.7" };
    const expectedPath = join(home, ".cache", "dsh-wsl", "environment", "node", "9.8.7", "bin", "node");

    const first = runHomeScript(managedNodeUploadScript(build), home, tarball);
    assert.equal(first.status, 0, first.stderr);
    assert.equal(first.stdout.trim(), expectedPath);
    assert.equal(readFileSync(join(dirname(expectedPath), "..", "lib", "libnode.txt"), "utf8"), "runtime-lib\n");

    const nodeParent = join(home, ".cache", "dsh-wsl", "environment", "node");
    assert.deepEqual(readdirSync(nodeParent), ["9.8.7"], "no temp or trash siblings left after success");

    // Half-written existing dir: bin/node -v already reports v9.8.7, but npm tree is missing.
    // The ready check must reject it and replace the whole directory atomically.
    const staleDir = join(home, ".cache", "dsh-wsl", "environment", "node", "9.8.7");
    rmSync(join(staleDir, "lib", "node_modules"), { recursive: true, force: true });
    writeFileSync(join(staleDir, "STALE_ONLY"), "stale\n");
    const healed = runHomeScript(managedNodeUploadScript(build), home, tarball);
    assert.equal(healed.status, 0, healed.stderr);
    assert.equal(existsSync(join(staleDir, "STALE_ONLY")), false, "old broken tree replaced, not merged into");
    assert.equal(existsSync(join(staleDir, "lib", "node_modules", "npm", "bin", "npm-cli.js")), true);
    assert.deepEqual(readdirSync(nodeParent), ["9.8.7"], "replacement leaves no temp or old trash dirs");

    // An archive whose staged bin/node reports the version but lacks npm is refused before publish.
    const partialRoot = join(root, "partial", "node-v9.8.8-linux-x64");
    mkdirSync(join(partialRoot, "bin"), { recursive: true });
    writeFileSync(join(partialRoot, "bin", "node"), '#!/bin/sh\nif [ "$1" = "-v" ]; then echo "v9.8.8"; fi\n', { mode: 0o755 });
    const partialArchive = join(root, "partial.tar.gz");
    const partialTar = spawnSync("tar", ["-czf", partialArchive, "-C", join(root, "partial"), "node-v9.8.8-linux-x64"]);
    assert.equal(partialTar.status, 0);
    const partialBytes = readFileSync(partialArchive);
    const partialBuild = { ...build, version: "9.8.8", sha256: createHash("sha256").update(partialBytes).digest("hex") };
    const refused = runHomeScript(managedNodeUploadScript(partialBuild), home, partialBytes);
    assert.notEqual(refused.status, 0);
    assert.match(refused.stderr, /staged Node failed version or completeness check/u);
    assert.equal(existsSync(join(staleDir, "lib", "node_modules", "npm", "bin", "npm-cli.js")), true, "previous good install untouched on failure");
    assert.deepEqual(readdirSync(nodeParent), ["9.8.7"], "unverified version never published and trap cleaned staged temp files");

    // Digest mismatch also cleans staging and leaves installed version intact.
    const badDigest = runHomeScript(managedNodeUploadScript({ ...build, version: "9.8.9", sha256: "0".repeat(64) }), home, tarball);
    assert.notEqual(badDigest.status, 0);
    assert.match(badDigest.stderr, /digest-mismatch/u);
    assert.deepEqual(readdirSync(nodeParent), ["9.8.7"]);

    // Download script failure (unreachable curl) cleans archive + staging via trap.
    const dlBuild = { ...build, version: "9.8.9" };
    const dl = runHomeScript(managedNodeDownloadScript(dlBuild, "http://127.0.0.1:1"), home, Buffer.alloc(0));
    assert.notEqual(dl.status, 0);
    assert.deepEqual(readdirSync(nodeParent), ["9.8.7"], "download failure trap cleaned temp archive and staging");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("atomic Electron upload script verifies staged --version and atomically swaps directory", { skip: posixOnly }, (t) => {
  const probe = spawnSync("python3", ["-c", "import zipfile; print('ok')"], { encoding: "utf8" });
  if (probe.status !== 0) {
    t.skip("python3 zipfile is required for this fixture");
    return;
  }
  const root = mkdtempSync(join(tmpdir(), "dsh-electron-atomic-"));
  try {
    const home = join(root, "home");
    mkdirSync(home, { recursive: true });
    /**
     * @param {string} name
     * @param {string} electronBody
     */
    const makeZip = (name, electronBody) => {
      const zipPath = join(root, `${name}.zip`);
      const code = [
        "import sys, zipfile",
        "with zipfile.ZipFile(sys.argv[1], 'w') as z:",
        "    z.writestr('electron', sys.argv[2])",
        "    z.writestr('resources.pak', 'resources-data')",
        "    z.writestr('locales/en-US.pak', 'locale-data')",
      ].join("\n");
      const made = spawnSync("python3", ["-c", code, zipPath, electronBody]);
      assert.equal(made.status, 0, String(made.stderr));
      const bytes = readFileSync(zipPath);
      return { bytes, sha256: createHash("sha256").update(bytes).digest("hex") };
    };

    const good = makeZip("good", '#!/bin/sh\nif [ "$1" = "--version" ]; then echo "v44.11.5"; exit 0; fi\nexit 0\n');
    const build = { version: "44.11.5", target: /** @type {const} */ ("linux-x64"), sha256: good.sha256 };
    const first = runHomeScript(managedElectronUploadScript(build), home, good.bytes);
    assert.equal(first.status, 0, first.stderr);
    const expected = join(home, ".cache", "dsh-wsl", "environment", "electron", "44.11.5", "linux-x64", "electron");
    assert.equal(first.stdout.trim(), expected);
    assert.equal(spawnSync(expected, ["--version"], { encoding: "utf8" }).stdout.trim(), "v44.11.5");

    const parentDir = dirname(expected);
    const cacheParent = dirname(parentDir);
    assert.deepEqual(readdirSync(cacheParent), ["linux-x64"], "no temp/trash siblings after Electron publish");

    // Wrong Electron version in staged archive is rejected and old cache preserved.
    const wrong = makeZip("wrong", '#!/bin/sh\nif [ "$1" = "--version" ]; then echo "v40.0.0"; exit 0; fi\nexit 0\n');
    const wrongResult = runHomeScript(managedElectronUploadScript({ ...build, sha256: wrong.sha256 }), home, wrong.bytes);
    assert.notEqual(wrongResult.status, 0);
    assert.match(wrongResult.stderr, /version mismatch|--version/u);
    const check = runHomeScript(managedElectronCheckScript(build), home);
    assert.equal(check.stdout.trim(), expected, "previously verified Electron still reported ready");
    assert.deepEqual(readdirSync(cacheParent), ["linux-x64"], "trap cleaned failed staging and trash dirs");

    // A crashing --version (non-shared-library error) is also refused.
    const crash = makeZip("crash", '#!/bin/sh\necho "Segmentation fault" >&2\nexit 3\n');
    const crashResult = runHomeScript(managedElectronUploadScript({ ...build, sha256: crash.sha256 }), home, crash.bytes);
    assert.notEqual(crashResult.status, 0);
    assert.deepEqual(readdirSync(cacheParent), ["linux-x64"]);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("pacman scripts use -S --needed without -Syu and pass sh syntax check", async () => {
  const depScripts = /** @type {string[]} */ ([]);
  await installElectronRuntimeDependencies({
    distro: "arch",
    autoInstallSystemLibs: true,
    run: async (argv) => { depScripts.push(argv.at(-1) ?? ""); return ""; },
  });
  await installElectronArchiveExtractor({
    distro: "arch",
    autoInstallSystemLibs: true,
    run: async (argv) => { depScripts.push(argv.at(-1) ?? ""); return ""; },
  });
  assert.equal(depScripts.length, 2);
  for (const script of depScripts) {
    assert.match(script, /pacman -S --needed --noconfirm/u);
    assert.doesNotMatch(script, /-Syu/u);
    assert.doesNotMatch(script, /-Sy\b/u);
    assertShellSyntax(script);
  }
});

test("autoInstallSystemLibs defaults to false across every Electron root install path", async () => {
  let rootRuns = 0;
  await assert.rejects(() => installElectronRuntimeDependencies({
    distro: "arch",
    run: async () => { rootRuns += 1; return ""; },
  }), (error) => {
    assert.ok(error instanceof Error);
    assert.match(error.message, /autoInstallSystemLibs: true/u);
    assert.match(error.message, /pacman -S --needed/u);
    assert.match(error.message, /apt-get install/u);
    assert.doesNotMatch(error.message, /-Syu/u);
    return true;
  });
  await assert.rejects(() => installElectronArchiveExtractor({
    distro: "arch",
    run: async () => { rootRuns += 1; return ""; },
  }), /autoInstallSystemLibs: true/u);
  assert.equal(rootRuns, 0, "no root process spawned when not opted in");

  // ensureElectronRuntime refuses to call repairDependencies without the opt-in.
  let repairCalls = 0;
  await assert.rejects(() => ensureElectronRuntime({
    distro: "arch",
    electronPath: "/opt/electron",
    expectedV8: "15.2.124.45-electron.0",
    run: async () => { throw new Error("error while loading shared libraries: libgtk-3.so.0: cannot open shared object file"); },
    repairDependencies: async () => { repairCalls += 1; },
  }), /missing Linux shared libraries.*autoInstallSystemLibs: true/su);
  assert.equal(repairCalls, 0);

  // installManagedElectron refuses repairExtractor on exit 73 without the opt-in.
  let extractorRepairs = 0;
  await assert.rejects(() => installManagedElectron({
    distro: "arch-no-opt-in",
    arch: "x86_64",
    version: "45.0.0",
    sha256: createHash("sha256").update("zip-bytes").digest("hex"),
    runShell: async () => "",
    fetchBytes: async () => Buffer.from("zip-bytes"),
    copyArchive: async () => { throw new Error("exit 73: environment-wsl: no ZIP extractor is available"); },
    repairExtractor: async () => { extractorRepairs += 1; },
  }), /no ZIP extractor is available.*autoInstallSystemLibs: true/su);
  assert.equal(extractorRepairs, 0);
});

test("autoInstallSystemLibs: true enables runtime dependency and extractor repair via prepareWslEnvironmentRuntime options", async () => {
  const expectedV8 = "15.2.124.45-electron.0";
  const versions = { electron: "44.11.5", v8: expectedV8, node: "24.22.3" };
  let calls = 0;
  let repairs = 0;
  const result = await ensureElectronRuntime({
    distro: "debian",
    electronPath: "/opt/electron",
    expectedV8,
    autoInstallSystemLibs: true,
    run: async () => {
      calls += 1;
      if (calls === 1) throw new Error("libgtk-3.so.0: cannot open shared object file");
      return JSON.stringify(versions);
    },
    repairDependencies: async () => { repairs += 1; },
  });
  assert.equal(result, "/opt/electron");
  assert.equal(repairs, 1);
  assert.equal(calls, 2);
});

/**
 * Open a test transport channel with mocked runtime and process seams.
 * @param {object} params
 * @param {FakeDaemonChild} params.child
 * @param {number} [params.providerKillGraceMs]
 * @param {number} [params.contextKillGraceMs]
 * @param {boolean} [params.withScope]
 * @param {Array<{ unit: string }>} [params.stopped]
 * @returns {Promise<import("@deepseek-ai/dsh-exec-host").ExecHostChannel>}
 */
async function openDaemonChannel({ child, providerKillGraceMs = 0, contextKillGraceMs = 30, withScope = false, stopped }) {
  const transport = createWslEnvironmentTransport({
    distro: "ubuntu",
    wslPath: "wsl.exe",
    sandbox: false,
    sessionSandbox: withScope ? true : false,
    killGraceMs: providerKillGraceMs,
    checkNode: async () => "v24.22.3",
    stageDaemon: async () => "/d/daemon-1.js",
    resolveRipgrep: async () => undefined,
    probeScope: async () => "ok\n",
    stageBwrapShim: async () => "/shim",
    token: () => "test",
    spawnProcess: () => asSpawned(child),
    ...(stopped === undefined ? {} : { stopScope: (entry) => { stopped.push(entry); } }),
  });
  return transport.open({ signal: new AbortController().signal, killGraceMs: contextKillGraceMs, progress: testProgress });
}

test("daemon close() ends stdin, waits graceMs before SIGTERM, and escalates to SIGKILL only if still alive", async () => {
  const child = new FakeDaemonChild();
  const stopped = /** @type {Array<{ unit: string }>} */ ([]);
  const channel = await openDaemonChannel({ child, contextKillGraceMs: 20, withScope: true, stopped });
  let stdinEnded = false;
  child.stdin?.on("finish", () => { stdinEnded = true; });

  channel.close();
  channel.close(); // idempotent
  await sleep(10);
  assert.equal(stdinEnded, true, "stdin ended on close()");
  assert.equal(child.signals.length, 0, "no immediate SIGTERM");
  assert.equal(stopped.length, 0, "no immediate scope stop");

  await sleep(50);
  assert.equal(child.signals.length, 0, "still within MIN_KILL_GRACE_MS (100ms)");

  await sleep(90); // now ~140ms after close
  assert.deepEqual(child.signals, ["SIGTERM"], "SIGTERM sent after graceMs");
  assert.equal(stopped.length, 1, "scope stopped on escalation, once");
  assert.equal(stopped[0]?.unit, "dsh-wsl-ubuntu-test");

  // Child closes after SIGTERM before SIGKILL window: SIGKILL must not fire.
  child.emit("close", 0, null);
  await channel.ended;
  await sleep(150);
  assert.deepEqual(child.signals, ["SIGTERM"], "settle cleared pending SIGKILL timer");
});

test("daemon close() escalates to SIGKILL when child ignores SIGTERM", async () => {
  const child = new FakeDaemonChild();
  const channel = await openDaemonChannel({ child, contextKillGraceMs: 10, providerKillGraceMs: 0 });
  channel.close();
  await sleep(270); // graceMs (100ms) -> SIGTERM; another 100ms -> SIGKILL
  assert.deepEqual(child.signals, ["SIGTERM", "SIGKILL"]);
  child.emit("close", null, "SIGKILL");
  await channel.ended;
});

test("daemon close() within grace sends no SIGTERM and settles on close event", async () => {
  const child = new FakeDaemonChild();
  const stopped = /** @type {Array<{ unit: string }>} */ ([]);
  const channel = await openDaemonChannel({ child, contextKillGraceMs: 150, withScope: true, stopped });
  channel.close();
  await sleep(30);
  child.emit("close", 0, null);
  const err = await channel.ended;
  assert.match(err.message, /daemon exited with code 0/u);
  await sleep(260); // past original grace window
  assert.equal(child.signals.length, 0, "graceful close never received SIGTERM");
  assert.equal(stopped.length, 0, "graceful close within grace did not stop scope needlessly");
});

test("settled channel ignores later close() and never creates dangling timers or signals", async () => {
  const child = new FakeDaemonChild();
  const channel = await openDaemonChannel({ child, contextKillGraceMs: 10 });
  child.emit("close", 0, null);
  await channel.ended;
  channel.close();
  await sleep(150);
  assert.equal(child.signals.length, 0);
});

test("channel settles on close (not exit), keeps LAST 4KB of stderr, and sees stderr arriving after exit", async () => {
  const child = new FakeDaemonChild();
  const channel = await openDaemonChannel({ child });
  let settled = false;
  void channel.ended.then(() => { settled = true; });

  // 10KB of noise whose head marker will be evicted, plus a stack marker 1KB from
  // the end (outside the final 512 chars, inside the last 4096 bytes).
  const head = `HEAD_MARKER_${"h".repeat(5000)}`;
  child.stderr?.write(head);
  const tailPad = "p".repeat(1024);
  child.stderr?.write(`${"x".repeat(4096)}CRASH_STACK_TOP_FRAME${tailPad}`);
  child.emit("exit", 1, null);
  await sleep(20);
  assert.equal(settled, false, "exit event alone does not settle while stdio can still drain");
  child.stderr?.write("FINAL_CRASH_LINE_AFTER_EXIT");
  child.emit("close", 1, null);

  const err = await channel.ended;
  assert.equal(settled, true);
  assert.match(err.message, /CRASH_STACK_TOP_FRAME/u, "stderr within last 4KB (but past 512 chars) preserved");
  assert.match(err.message, /FINAL_CRASH_LINE_AFTER_EXIT/u, "stderr emitted after exit before close captured");
  assert.doesNotMatch(err.message, /HEAD_MARKER_/u, "first bytes of stderr were evicted by 4KB ring tail");

  // Idempotent settle: later error/close events do not overwrite ended.
  child.emit("error", new Error("late error"));
  child.emit("close", 2, null);
  const again = await channel.ended;
  assert.equal(again, err);
});

test("missing stdio pipes still stops scope once, ends stdin and kills child", async () => {
  for (const missing of ["stdin", "stdout", "stderr"]) {
    const child = new FakeDaemonChild();
    if (missing === "stdin") child.stdin = null;
    if (missing === "stdout") child.stdout = null;
    if (missing === "stderr") child.stderr = null;
    const stopped = /** @type {Array<{ unit: string }>} */ ([]);
    const transport = createWslEnvironmentTransport({
      distro: "ubuntu",
      wslPath: "wsl.exe",
      sandbox: false,
      sessionSandbox: true,
      checkNode: async () => "v24.22.3",
      stageDaemon: async () => "/d/daemon-1.js",
      resolveRipgrep: async () => undefined,
      probeScope: async () => "ok\n",
      stageBwrapShim: async () => "/shim",
      spawnProcess: () => asSpawned(child),
      stopScope: (entry) => { stopped.push(entry); },
    });
    await assert.rejects(
      () => transport.open({ signal: new AbortController().signal, killGraceMs: 50, progress: testProgress }),
      /without stdio pipes/u,
    );
    assert.equal(stopped.length, 1, `stopScope called on missing ${missing}`);
    assert.deepEqual(child.signals, ["SIGTERM"]);
  }
});

/**
 * Fake ChildProcess for defaultStopScope tests.
 */
class FakeScopeStopChild extends EventEmitter {
  constructor() {
    super();
    this.unrefCalls = 0;
    /** @type {Array<NodeJS.Signals | number>} */
    this.kills = [];
  }

  unref() {
    this.unrefCalls += 1;
  }

  /**
   * @param {NodeJS.Signals | number} [signal]
   */
  kill(signal = "SIGTERM") {
    this.kills.push(signal);
    return true;
  }
}

/**
 * Build a spawn seam for {@link defaultStopScope}.
 * @param {FakeScopeStopChild} child
 * @param {() => void} [onSpawn]
 * @returns {typeof import("node:child_process").spawn}
 */
const asStopScopeSpawn = (child, onSpawn) =>
  /** @type {typeof import("node:child_process").spawn} */ (/** @type {unknown} */ ((/** @type {string} */ _cmd, /** @type {readonly string[]} */ _args) => {
    onSpawn?.();
    return child;
  }));

test("defaultStopScope unrefs child, kills hung stopper after timeoutMs, and clears timer on close/error", async () => {
  const hung = new FakeScopeStopChild();
  defaultStopScope(
    { wslPath: "wsl.exe", distro: "ubuntu", unit: "dsh-wsl-test" },
    { spawn: asStopScopeSpawn(hung), timeoutMs: 50 },
  );
  assert.equal(hung.unrefCalls, 1, "child.unref() called");
  assert.equal(hung.kills.length, 0);
  await sleep(95);
  assert.deepEqual(hung.kills, ["SIGKILL"], "hung systemctl stop killed after timeoutMs");

  const closed = new FakeScopeStopChild();
  defaultStopScope(
    { wslPath: "wsl.exe", distro: "ubuntu", unit: "dsh-wsl-test" },
    { spawn: asStopScopeSpawn(closed), timeoutMs: 50 },
  );
  closed.emit("close", 0, null);
  assert.equal(closed.unrefCalls, 1);
  await sleep(100);
  assert.equal(closed.kills.length, 0, "timer cleared on child close");

  const errored = new FakeScopeStopChild();
  defaultStopScope(
    { wslPath: "wsl.exe", distro: "ubuntu", unit: "dsh-wsl-test" },
    { spawn: asStopScopeSpawn(errored), timeoutMs: 50 },
  );
  errored.emit("error", new Error("spawn failed"));
  await sleep(100);
  assert.equal(errored.kills.length, 0, "timer cleared on child error");

  // Synchronous spawn throw is absorbed.
  const throwingSpawn = /** @type {typeof import("node:child_process").spawn} */ (/** @type {unknown} */ (() => { throw new Error("ENOENT"); }));
  assert.doesNotThrow(() => defaultStopScope({ wslPath: "wsl.exe", distro: "ubuntu", unit: "x" }, { spawn: throwingSpawn }));
});

test("defaultStopScope does not keep a subprocess event loop alive even when stop child never exits", async () => {
  const coreUrl = pathToFileURL(join(dirname(fileURLToPath(import.meta.url)), "..", "lib", "environment-wsl-core.js")).href;
  const program = [
    `import { defaultStopScope } from ${JSON.stringify(coreUrl)};`,
    'import { EventEmitter } from "node:events";',
    "class NeverExits extends EventEmitter {",
    "  constructor() { super(); this.unrefed = false; }",
    "  unref() { this.unrefed = true; }",
    "  kill() { return true; }",
    "}",
    "const child = new NeverExits();",
    "const fakeSpawn = /** @type {never} */ (() => child);",
    "defaultStopScope({ wslPath: 'wsl.exe', distro: 'ubuntu', unit: 'dsh-wsl-u' }, { spawn: fakeSpawn, timeoutMs: 60000 });",
    "process.stdout.write('unrefed=' + String(child.unrefed) + '\\n');",
  ].join("\n");
  const run = spawnSync(process.execPath, ["--input-type=module", "-e", program], {
    encoding: "utf8",
    timeout: 5_000,
  });
  assert.equal(run.error, undefined, `subprocess must exit without waiting for 60s timer: ${String(run.error)}`);
  assert.equal(run.status, 0, run.stderr);
  assert.match(run.stdout, /unrefed=true/u);
});
