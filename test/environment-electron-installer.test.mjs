/**
 * Branch-level unit tests for `lib/environment-electron-runtime.js`:
 * `installManagedElectron` cache hits/fall-through, extractor repair branches
 * (injected and default), host digest/empty-path failures, opt-in root package
 * script builders, and `ensureElectronRuntime` probe/library repair/V8/Node/JSON
 * verification branches.
 *
 * Uses injected seams and a local `.mjs` fake transport — never real network or
 * real `wsl.exe`.
 *
 *   node --test test/environment-electron-installer.test.mjs
 */
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  ensureElectronRuntime,
  installElectronArchiveExtractor,
  installElectronRuntimeDependencies,
  installManagedElectron,
  managedElectronBuildForArch,
  managedElectronCheckScript,
} from "../lib/environment-electron-runtime.js";
import { resetEnvironmentDaemonCacheForTests } from "../lib/environment-wsl-core.js";

/** @type {import("../lib/environment-electron-runtime.js").ManagedElectronBuild} */
const BUILD = { version: "44.11.5", target: "linux-x64", sha256: "a".repeat(64) };

/** @param {unknown} error @param {RegExp} re */
const matchesError = (error, re) => {
  assert.ok(error instanceof Error);
  assert.match(error.message, re);
  return true;
};

test("installManagedElectron cache hit returns trimmed path and swallows a throwing progress sink", async () => {
  resetEnvironmentDaemonCacheForTests();
  /** @type {string[]} */
  const phases = [];
  const result = await installManagedElectron({
    distro: "Ubuntu",
    build: BUILD,
    onProgress: (event) => {
      phases.push(event.phase);
      throw new Error("progress UI offline");
    },
    runShell: async (script) => {
      if (script === "uname -m") return "x86_64\n";
      assert.ok(script.includes("electron_ready"), "warm check runs the cheap check script");
      return `  /cache/44/electron \n`;
    },
  });
  assert.equal(result, "/cache/44/electron");
  assert.deepEqual(phases, ["ready"]);
});

test("installManagedElectron runs uname and build selection when omitted, falls through a failed check, and emits phases", async () => {
  resetEnvironmentDaemonCacheForTests();
  const bytes = Buffer.from("zip-payload");
  const realBuild = { ...BUILD, sha256: createHash("sha256").update(bytes).digest("hex") };
  /** @type {string[]} */
  const phases = [];
  /** @type {string[]} */
  const scripts = [];
  const result = await installManagedElectron({
    distro: "",
    version: realBuild.version,
    sha256: realBuild.sha256,
    arch: "x86_64",
    source: "https://mirror.invalid/electron",
    onProgress: (event) => { phases.push(event.phase); },
    fetchBytes: async (url, signal) => {
      assert.match(url, /^https:\/\/mirror\.invalid\/electron\/v44\.11\.5\/electron-v44\.11\.5-linux-x64\.zip$/u);
      assert.equal(signal, undefined);
      return bytes;
    },
    runShell: async (script) => {
      scripts.push(script);
      if (script === "uname -m") return "x86_64\n";
      throw new Error("check probe failed");
    },
    copyArchive: async (script, payload) => {
      assert.ok(script.includes("extract_zip()"));
      assert.deepEqual([...payload], [...bytes]);
      return "  /installed/electron  ";
    },
  });
  assert.equal(result, "/installed/electron");
  assert.equal(scripts.some((script) => script === "uname -m"), false, "explicit arch skips uname probe");
  assert.deepEqual(phases, ["verifying", "installing", "ready"]);
});

test("installManagedElectron probes uname -m through runShell when arch is not supplied", async () => {
  resetEnvironmentDaemonCacheForTests();
  const bytes = Buffer.from("z");
  const sha256 = createHash("sha256").update(bytes).digest("hex");
  let sawUname = false;
  const result = await installManagedElectron({
    distro: "Ubuntu",
    version: "44.11.5",
    sha256,
    fetchBytes: async () => bytes,
    runShell: async (script) => {
      if (script === "uname -m") { sawUname = true; return "amd64\n"; }
      return "";
    },
    copyArchive: async () => "/ok/electron",
  });
  assert.equal(result, "/ok/electron");
  assert.equal(sawUname, true);
});

test("installManagedElectron refuses mismatched sha256, non-extractor copy errors, and empty upload path", async () => {
  resetEnvironmentDaemonCacheForTests();
  const bytes = Buffer.from("payload");
  const realBuild = { ...BUILD, sha256: createHash("sha256").update(bytes).digest("hex") };
  await assert.rejects(
    () => installManagedElectron({
      distro: "Ubuntu",
      build: BUILD,
      runShell: async () => "",
      fetchBytes: async () => bytes,
      copyArchive: async () => "/never",
    }),
    (error) => matchesError(error, /could not install Electron 44\.11\.5 \(linux-x64\) in distro "Ubuntu"[^\n]*downloaded archive sha256 [0-9a-f]{64} does not match/u),
  );

  await assert.rejects(
    () => installManagedElectron({
      distro: "Ubuntu",
      build: realBuild,
      runShell: async () => "",
      fetchBytes: async () => bytes,
      copyArchive: async () => { throw new Error("disk full"); },
    }),
    (error) => matchesError(error, /could not install Electron[^\n]*disk full/u),
  );

  await assert.rejects(
    () => installManagedElectron({
      distro: "Ubuntu",
      build: realBuild,
      runShell: async () => "",
      fetchBytes: async () => bytes,
      copyArchive: async () => "   ",
    }),
    (error) => matchesError(error, /the Electron upload installer returned an empty path/u),
  );
});

test("installManagedElectron extractor-missing sentinel branches: opt-out remedy, unhooked custom copy, custom repair and abort", async () => {
  resetEnvironmentDaemonCacheForTests();
  const bytes = Buffer.from("zip");
  const realBuild = { ...BUILD, sha256: createHash("sha256").update(bytes).digest("hex") };
  const base = {
    distro: "Slim",
    build: realBuild,
    runShell: async () => "",
    fetchBytes: async () => bytes,
    copyArchive: async () => { throw new Error("no ZIP extractor is available in this distro (exit 73)"); },
  };

  await assert.rejects(
    () => installManagedElectron({ ...base }),
    (error) => matchesError(error, /no ZIP extractor is available in this distro; automatic root package installation is disabled/u),
  );

  // Custom copyArchive without repairExtractor -> repairExtractor undefined branch.
  await assert.rejects(
    () => installManagedElectron({ ...base, autoInstallSystemLibs: true }),
    (error) => matchesError(error, /no ZIP extractor is available in this distro; automatic root package installation is disabled/u),
  );

  // Injected repairExtractor path emits "dependencies" and retries upload to success.
  /** @type {string[]} */
  const phases = [];
  let uploads = 0;
  let repairedCount = 0;
  const repairedPath = await installManagedElectron({
    ...base,
    autoInstallSystemLibs: true,
    onProgress: (event) => { phases.push(event.phase); },
    repairExtractor: async () => { repairedCount += 1; },
    copyArchive: async () => {
      uploads += 1;
      if (uploads === 1) throw new Error("no ZIP extractor is available in this distro (exit 73)");
      return "/repaired/electron";
    },
  });
  assert.equal(repairedPath, "/repaired/electron");
  assert.equal(repairedCount, 1);
  assert.equal(uploads, 2);
  assert.ok(phases.includes("dependencies"));
  assert.equal(phases.at(-1), "ready");

  // Non-sentinel errors are not treated as extractor repair even with autoInstallSystemLibs.
  await assert.rejects(
    () => installManagedElectron({
      ...base,
      autoInstallSystemLibs: true,
      copyArchive: async () => { throw new Error("bwrap: not found"); },
    }),
    (error) => matchesError(error, /bwrap: not found/u),
  );
});

test("installManagedElectron default seams run over a local fake .mjs wsl transport (check miss -> upload exit 73 -> root unzip -> retry success)", async () => {
  resetEnvironmentDaemonCacheForTests();
  const root = mkdtempSync(join(tmpdir(), "dsh-el-install-defaults-"));
  try {
    const stateFile = join(root, "upload-count.txt");
    writeFileSync(stateFile, "0");
    const fakeWsl = join(root, "wsl.mjs");
    writeFileSync(fakeWsl, [
      'import { readFileSync, writeFileSync } from "node:fs";',
      'const idx = process.argv.indexOf("-c");',
      'const body = idx >= 0 ? process.argv[idx + 1] : "";',
      'if (process.argv.includes("-u")) {',
      '  process.exit(0);',
      '}',
      'if (body.includes("extract_zip()")) {',
      '  const sf = ' + JSON.stringify(stateFile) + ';',
      '  const n = Number(readFileSync(sf, "utf8")) + 1;',
      '  writeFileSync(sf, String(n));',
      '  process.stdin.resume();',
      '  if (n === 1) { process.stderr.write("no ZIP extractor is available in this distro\\n"); process.exit(73); }',
      '  process.stdout.write("/fake/cache/electron");',
      '  process.exit(0);',
      '}',
      'if (body.includes("if electron_ready")) { process.exit(0); }',
      'process.exit(0);',
      "",
    ].join("\n"), { mode: 0o755 });
    chmodSync(fakeWsl, 0o755);

    const { createHash } = await import("node:crypto");
    const bytes = Buffer.from("fake-zip-bytes");
    const sha256 = createHash("sha256").update(bytes).digest("hex");
    /** @type {string[]} */
    const phases = [];
    const path = await installManagedElectron({
      distro: "Slim",
      wslPath: fakeWsl,
      arch: "x86_64",
      version: "44.11.5",
      sha256,
      autoInstallSystemLibs: true,
      onProgress: (event) => { phases.push(event.phase); },
      fetchBytes: async () => bytes,
    });
    assert.equal(path, "/fake/cache/electron");
    assert.equal(readFileSync(stateFile, "utf8"), "2", "upload ran, failed with exit 73, repaired unzip, then re-uploaded without re-downloading");
    assert.ok(phases.includes("downloading") || phases.includes("verifying"));
    assert.ok(phases.includes("dependencies"));
    assert.equal(phases.at(-1), "ready");
  } finally {
    resetEnvironmentDaemonCacheForTests();
    rmSync(root, { recursive: true, force: true });
  }
});

test("installElectronRuntimeDependencies and installElectronArchiveExtractor build package-manager scripts under -u root and honor run seams", async () => {
  /** @type {Array<{ argv: string[], signal?: AbortSignal }>} */
  const runs = [];
  const run = async (/** @type {string[]} */ argv, /** @type {AbortSignal | undefined} */ signal) => {
    runs.push(signal === undefined ? { argv } : { argv, signal });
    return "";
  };
  await installElectronRuntimeDependencies({ distro: "Debian", autoInstallSystemLibs: true, run });
  await installElectronArchiveExtractor({ distro: "", autoInstallSystemLibs: true, run });
  assert.equal(runs.length, 2);
  assert.deepEqual(runs[0]?.argv.slice(0, 5), ["wsl.exe", "-d", "Debian", "-u", "root"]);
  assert.deepEqual(runs[1]?.argv.slice(0, 3), ["wsl.exe", "-u", "root"]);
  const libScript = String(runs[0]?.argv.at(-1));
  assert.ok(libScript.includes("apt-get") && libScript.includes("dnf") && libScript.includes("zypper") && libScript.includes("pacman"));
  assert.ok(libScript.includes("pacman -S --needed --noconfirm") && !libScript.includes("pacman -Sy"));
  const extractorScript = String(runs[1]?.argv.at(-1));
  assert.ok(extractorScript.includes("apt-get install -y --no-install-recommends unzip"));

  // Default run over fake .mjs (exercises runCapture with FETCH_TIMEOUT_MS).
  const root = mkdtempSync(join(tmpdir(), "dsh-el-pkg-"));
  try {
    const fakeWsl = join(root, "wsl.mjs");
    writeFileSync(fakeWsl, "process.stdout.write('ok');\n", { mode: 0o755 });
    chmodSync(fakeWsl, 0o755);
    await installElectronRuntimeDependencies({ distro: "Arch", wslPath: fakeWsl, autoInstallSystemLibs: true });
    await installElectronArchiveExtractor({ distro: "", wslPath: fakeWsl, autoInstallSystemLibs: true });
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("ensureElectronRuntime configured path, V8 and JSON error dialects", async () => {
  const goodJson = JSON.stringify({ electron: "44.11.5", v8: "15.2.124.45-electron.0", node: "24.22.3" });
  const okRun = async () => `node: warning\n${goodJson}\n`;

  assert.equal(await ensureElectronRuntime({ distro: "Ubuntu", electronPath: "/usr/bin/electron", expectedV8: "15.2.124.45-electron.0", run: okRun }), "/usr/bin/electron");

  // Default expectedV8 from process.versions.v8.
  const hostJson = JSON.stringify({ electron: "44.11.5", v8: process.versions.v8, node: process.versions.node });
  assert.equal(await ensureElectronRuntime({ distro: "Ubuntu", electronPath: "/el", run: async () => hostJson }), "/el");

  await assert.rejects(
    () => ensureElectronRuntime({ distro: "Ubuntu", electronPath: "/el", run: async () => "not json" }),
    (error) => matchesError(error, /did not return process\.versions JSON: not json/u),
  );
  await assert.rejects(
    () => ensureElectronRuntime({ distro: "Ubuntu", electronPath: "/el", run: async () => JSON.stringify({ v8: "x" }) }),
    (error) => matchesError(error, /is not an Electron Node-mode executable/u),
  );
  await assert.rejects(
    () => ensureElectronRuntime({ distro: "Ubuntu", electronPath: "/el", expectedV8: "wanted", run: async () => goodJson }),
    (error) => matchesError(error, /Electron runtime V8 .* does not match Host V8 "wanted"/u),
  );
  await assert.rejects(
    () => ensureElectronRuntime({ distro: "Ubuntu", electronPath: "/el", expectedV8: "   ", run: async () => goodJson }),
    (error) => matchesError(error, /does not match Host V8/u),
  );
  await assert.rejects(
    () => ensureElectronRuntime({ distro: "Ubuntu", electronPath: "/el", expectedV8: "15.2.124.45-electron.0", run: async () => JSON.stringify({ electron: "44.11.5", v8: "15.2.124.45-electron.0", node: "20.0.0" }) }),
    (error) => matchesError(error, /runtime Node v20\.0\.0 is outside the daemon range/u),
  );

  // Aborted right after provisioning -> throws signal.reason.
  const controller = new AbortController();
  const reason = new Error("already aborted");
  controller.abort(reason);
  await assert.rejects(
    () => ensureElectronRuntime({ distro: "Ubuntu", electronPath: "/el", signal: controller.signal, run: okRun }),
    (error) => error === reason,
  );
});

test("ensureElectronRuntime probe failures: non-library error, opt-out remedy, missing repair seam, custom repair success/failure", async () => {
  const goodJson = JSON.stringify({ electron: "44.11.5", v8: "v8match", node: "24.22.3" });
  await assert.rejects(
    () => ensureElectronRuntime({ distro: "Ubuntu", electronPath: "/el", run: async () => { throw new Error("exec format error"); } }),
    (error) => matchesError(error, /could not probe the Electron runtime at "\/el": exec format error/u),
  );

  const missingLibRun = async () => { throw new Error("electron: error while loading shared libraries: libnspr4.so: cannot open shared object file: No such file or directory"); };
  await assert.rejects(
    () => ensureElectronRuntime({ distro: "Ubuntu", electronPath: "/el", run: missingLibRun }),
    (error) => matchesError(error, /is missing Linux shared libraries \(electron: error while loading shared libraries[^\n]*automatic root package installation is disabled/u),
  );

  // autoInstallSystemLibs true but custom `run` given and no repairDependencies -> repair undefined remedy.
  await assert.rejects(
    () => ensureElectronRuntime({ distro: "Ubuntu", electronPath: "/el", autoInstallSystemLibs: true, run: missingLibRun }),
    (error) => matchesError(error, /is missing Linux shared libraries \([^\n]*pacman -S --needed gtk3/u),
  );

  let attempts = 0;
  /** @type {string[]} */
  const progressPhases = [];
  const repaired = await ensureElectronRuntime({
    distro: "Ubuntu",
    electronPath: "/el",
    autoInstallSystemLibs: true,
    expectedV8: "v8match",
    onProgress: (event) => { progressPhases.push(event.phase); },
    run: async () => {
      attempts += 1;
      if (attempts === 1) throw new Error("libgtk-3.so.0: cannot open shared object file");
      return goodJson;
    },
    repairDependencies: async () => {},
  });
  assert.equal(repaired, "/el");
  assert.equal(attempts, 2);
  assert.deepEqual(progressPhases, ["dependencies"]);

  await assert.rejects(
    () => ensureElectronRuntime({
      distro: "Ubuntu",
      electronPath: "/el",
      autoInstallSystemLibs: true,
      run: missingLibRun,
      repairDependencies: async () => { throw new Error("apt lock busy"); },
    }),
    (error) => matchesError(error, /automatic dependency installation failed: apt lock busy\. Install the Electron runtime libraries/u),
  );

  // Abort during repair: throws signal.reason rather than repairError.
  const controller = new AbortController();
  const reason = new Error("user cancelled repair");
  await assert.rejects(
    () => ensureElectronRuntime({
      distro: "Ubuntu",
      electronPath: "/el",
      autoInstallSystemLibs: true,
      signal: controller.signal,
      run: missingLibRun,
      repairDependencies: async () => { controller.abort(reason); throw new Error("interrupted"); },
    }),
    (error) => error === reason,
  );
});

test("ensureElectronRuntime default install, runner and repairDependencies run through a fake .mjs transport without network", async (t) => {
  resetEnvironmentDaemonCacheForTests();
  const root = mkdtempSync(join(tmpdir(), "dsh-el-ensure-defaults-"));
  try {
    const goodJson = JSON.stringify({ electron: "44.11.5", v8: "v8-default-test", node: "24.22.3" });
    const bytes = Buffer.from("default-install-zip");
    const sha256 = createHash("sha256").update(bytes).digest("hex");
    const probeCountFile = join(root, "probes.txt");
    writeFileSync(probeCountFile, "0");
    const fakeWsl = join(root, "wsl.mjs");
    writeFileSync(fakeWsl, [
      'import fs from "node:fs";',
      `const good = ${JSON.stringify(goodJson)};`,
      'if (process.argv.includes("-u")) { process.exit(0); }',
      'if (process.argv.includes("ELECTRON_RUN_AS_NODE=1")) {',
      `  const sf = ${JSON.stringify(probeCountFile)};`,
      '  const n = Number(fs.readFileSync(sf, "utf8")) + 1;',
      '  fs.writeFileSync(sf, String(n));',
      '  if (n === 1) { process.stderr.write("error while loading shared libraries: libnspr4.so: cannot open shared object file\\n"); process.exit(1); }',
      '  process.stdout.write(good);',
      '  process.exit(0);',
      '}',
      'if (process.argv.at(-1) === "uname -m") { process.stdout.write("x86_64\\n"); process.exit(0); }',
      'if (process.argv.some((a) => typeof a === "string" && a.includes("extract_zip()"))) {',
      '  process.stdin.on("data", () => {});',
      '  process.stdin.on("end", () => { process.stdout.write("/fake/cache/electron", () => process.exit(0)); });',
      '  process.stdin.resume();',
      '} else { process.exit(0); }',
    ].join("\n"), { mode: 0o755 });
    chmodSync(fakeWsl, 0o755);
    t.mock.method(globalThis, "fetch", async () => new Response(bytes, { status: 200 }));

    /** @type {string[]} */
    const phases = [];
    const path = await ensureElectronRuntime({
      distro: "Ubuntu",
      wslPath: fakeWsl,
      electronVersion: "44.11.5",
      electronSha256: sha256,
      autoInstallSystemLibs: true,
      expectedV8: "v8-default-test",
      onProgress: (event) => { phases.push(event.phase); },
    });
    assert.equal(path, "/fake/cache/electron");
    assert.equal(readFileSync(probeCountFile, "utf8"), "2", "probe failed on missing lib, default root package repair ran, second probe succeeded");
    assert.ok(phases.includes("dependencies"));
  } finally {
    resetEnvironmentDaemonCacheForTests();
    rmSync(root, { recursive: true, force: true });
  }
});

test("ensureElectronRuntime default runner with custom install uses fake .mjs runCapture", async () => {
  const root = mkdtempSync(join(tmpdir(), "dsh-el-ensure-custom-install-"));
  try {
    const goodJson = JSON.stringify({ electron: "44.11.5", v8: "v8-custom", node: "24.22.3" });
    const fakeWsl = join(root, "wsl.mjs");
    writeFileSync(fakeWsl, `process.stdout.write(${JSON.stringify(goodJson)});\n`, { mode: 0o755 });
    chmodSync(fakeWsl, 0o755);
    const path = await ensureElectronRuntime({
      distro: "Ubuntu",
      wslPath: fakeWsl,
      install: async () => "/custom/electron",
      expectedV8: "v8-custom",
    });
    assert.equal(path, "/custom/electron");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("managedElectronCheckScript stays exported and used for cache probes", () => {
  assert.ok(managedElectronCheckScript(managedElectronBuildForArch("x86_64", "44.11.5")).includes("electron_ready"));
});
