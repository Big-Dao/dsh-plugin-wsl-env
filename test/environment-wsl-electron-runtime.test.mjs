/** @file Opt-in Linux Electron runtime for rc.4 exec-host node:v8 compatibility. */
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { createWslRuntimePreparationService } from "../lib/environment-wsl-config.js";
import test from "node:test";
import {
  managedElectronBuildForArch,
  managedElectronDownloadUrl,
  managedElectronCheckScript,
  managedElectronUploadScript,
  installManagedElectron,
  ensureElectronRuntime,
  prepareWslEnvironmentRuntime,
  installElectronRuntimeDependencies,
  installElectronArchiveExtractor,
  reportRuntimeProgress,
  runtimePreparationSnapshots,
  resetRuntimePreparation,
} from "../lib/environment-wsl-core.js";

test("managed Electron build pins official Linux archives and validates overrides", () => {
  const x64 = managedElectronBuildForArch("x86_64", "44.11.5");
  assert.deepEqual(x64, { version: "44.11.5", target: "linux-x64", sha256: "765b846228245704d7796aaa8621b753cc5bbb9aec8d7ccd32c5fc268aa0348a" });
  assert.equal(managedElectronBuildForArch("aarch64", "44.11.5").target, "linux-arm64");
  assert.equal(managedElectronDownloadUrl(x64), "https://github.com/electron/electron/releases/download/v44.11.5/electron-v44.11.5-linux-x64.zip");
  const custom = managedElectronBuildForArch("x86_64", "45.0.0", "b".repeat(64));
  assert.equal(custom.sha256, "b".repeat(64));
  assert.throws(() => managedElectronBuildForArch("x86_64", "45.0.0"), /electronSha256/u);
  assert.throws(() => managedElectronBuildForArch("riscv64", "44.11.5"), /architecture/u);
  assert.throws(() => managedElectronBuildForArch("x86_64", "not a release"), /electronVersion/u);
});

test("managed Electron installer script verifies digest before extracting the Electron binary", () => {
  const build = managedElectronBuildForArch("x86_64", "44.11.5");
  const script = managedElectronUploadScript(build);
  assert.match(script, /dsh-managed-electron-cache/u);
  // The cache path is never spelled literally: it is walked segment by
  // segment below HOME with a symlink check at every step.
  assert.match(script, /for dsh_owned_part in \.cache dsh-wsl environment electron 44\.11\.5 linux-x64; do/u);
  assert.doesNotMatch(script, /"\$HOME\/\.cache/u);
  assert.match(script, /sha256sum "\$tmp"/u);
  assert.match(script, new RegExp(build.sha256, "u"));
  assert.match(script, /unzip -q -o "\$tmp" -d "\$stage"/u);
  assert.match(script, /chmod 0755 "\$stage\/electron"/u);
  assert.match(script, /mktemp -d/u);
  assert.match(script, /trap 'rm -rf "\$stage_root"' EXIT/u);
  assert.match(script, /"\$stage\/electron" --version/u);
  assert.match(script, /mv -T "\$stage" "\$dir"/u);
  assert.doesNotMatch(script, /unzip is required/u);
  assert.match(script, /extract_zip\(\)/u);
  assert.match(script, /command -v bsdtar/u);
  assert.match(script, /python3 -m zipfile -e/u);
  assert.match(script, /perl -MIO::Uncompress::Unzip/u);
  assert.match(script, /no ZIP extractor is available/u);
  assert.match(script, /exit 73/u);
});

test("managed Electron check script validates its build and refuses symlinked cache parents", () => {
  const build = managedElectronBuildForArch("x86_64", "44.11.5");
  const check = managedElectronCheckScript(build);
  // Same symlink guard as the upload script, before the cache path is read.
  assert.match(check, /dsh-managed-electron-cache: refusing symlink path/u);
  assert.match(check, /for dsh_owned_part in \.cache dsh-wsl environment electron 44\.11\.5 linux-x64; do/u);
  assert.ok(check.indexOf("refusing symlink path") < check.indexOf('dir="$dsh_owned_cache'), "the guard runs before the cache hit is trusted");
  assert.ok(check.trimEnd().endsWith(`printf '%s' "$target"; fi`), "a cache miss prints nothing instead of trusting a foreign binary");
  const upload = managedElectronUploadScript(build);
  assert.ok(upload.includes(check.slice(0, check.indexOf("dir="))), "both scripts share the guard prologue");
  // The same argument validation as the upload script: nothing reaches the
  // shell unvalidated.
  for (const [field, value] of /** @type {Array<[string, string]>} */ ([
    ["version", '44.11.5"; touch /tmp/pwned; "'],
    ["version", "44.11.5/../../x"],
    ["version", ""],
    ["target", 'linux-x64"; touch /tmp/pwned; "'],
    ["target", ""],
    ["sha256", "abc"],
  ])) {
    for (const script of [managedElectronCheckScript, managedElectronUploadScript]) {
      assert.throws(() => script({ ...build, [field]: value }), /Invalid managed Electron/u, `${field}=${value} via ${script.name}`);
    }
  }
  assert.doesNotThrow(() => managedElectronCheckScript(build));
});

test("installManagedElectron downloads, verifies, and uploads the exact archive", async () => {
  const payload = Buffer.from("electron-archive-bytes");
  const sha256 = createHash("sha256").update(payload).digest("hex");
  /** @type {{ url?: string, script?: string, bytes?: Buffer }} */
  const seen = {};
  const installed = await installManagedElectron({
    distro: "ubuntu", arch: "x86_64", version: "45.0.0", sha256,
    fetchBytes: async (url) => { seen.url = url; return payload; },
    copyArchive: async (script, bytes) => { seen.script = script; seen.bytes = bytes; return " /home/u/electron \n"; },
  });
  assert.equal(installed, "/home/u/electron");
  assert.equal(seen.url, "https://github.com/electron/electron/releases/download/v45.0.0/electron-v45.0.0-linux-x64.zip");
  assert.deepEqual(seen.bytes, payload);
  assert.ok(seen.script !== undefined);
  assert.match(seen.script, new RegExp(sha256, "u"));
  await assert.rejects(() => installManagedElectron({
    distro: "ubuntu", arch: "x86_64", version: "45.0.0", sha256,
    fetchBytes: async () => Buffer.from("tampered"),
    copyArchive: async () => { throw new Error("must not upload"); },
  }), /does not match/u);
});

test("ensureElectronRuntime launches Electron in Node mode and fails closed on V8 mismatch", async () => {
  const expectedV8 = "15.2.124.45-electron.0";
  const versions = { electron: "44.11.5", v8: expectedV8, node: "24.22.3" };
  /** @type {string[] | undefined} */
  let argv;
  const run = async (/** @type {string[]} */ args) => { argv = args; return JSON.stringify(versions) + "\n"; };
  assert.equal(await ensureElectronRuntime({ distro: "ubuntu", electronPath: "/opt/electron/electron", expectedV8, run }), "/opt/electron/electron");
  assert.ok(argv !== undefined);
  const execAt = argv.indexOf("--exec");
  assert.deepEqual(argv.slice(execAt, execAt + 4), ["--exec", "env", "ELECTRON_RUN_AS_NODE=1", "/opt/electron/electron"]);
  assert.deepEqual(argv.slice(-2), ["-p", "JSON.stringify(process.versions)"]);
  await assert.rejects(() => ensureElectronRuntime({ distro: "ubuntu", electronPath: "/opt/electron/electron", expectedV8: "13.6.233.17-node.63", run }), /does not match Host V8/u);
  await assert.rejects(() => ensureElectronRuntime({ distro: "ubuntu", electronPath: "/opt/node", expectedV8, run: async () => '{"node":"24.22.3","v8":"x"}\n' }), /not an Electron Node-mode executable/u);
  await assert.rejects(() => ensureElectronRuntime({ distro: "ubuntu", electronPath: "/opt/old-electron", expectedV8, run: async () => JSON.stringify({ electron: "44.10.2", v8: expectedV8, node: "24.22.2" }) + "\n" }), /outside the daemon range/u);
});

test("ensureElectronRuntime can provision the Host's pinned Electron release", async () => {
  const expectedV8 = "15.2.124.45-electron.0";
  const run = async () => JSON.stringify({ electron: "44.11.5", v8: expectedV8, node: "24.22.3" }) + "\n";
  let installed = false;
  const result = await ensureElectronRuntime({ distro: "ubuntu", expectedV8, run, install: async () => { installed = true; return "/home/u/.cache/electron"; } });
  assert.equal(installed, true);
  assert.equal(result, "/home/u/.cache/electron");
});

test("managed Electron preparation reports phase progress and latest per-distro state", async () => {
  resetRuntimePreparation();
  const payload = Buffer.from("verified archive placeholder");
  const sha256 = createHash("sha256").update(payload).digest("hex");
  const build = managedElectronBuildForArch("x86_64", "45.0.0", sha256);
  /** @type {string[]} */
  const phases = [];
  const onProgress = (/** @type {{ phase: string }} */ event) => phases.push(event.phase);
  const installed = await installManagedElectron({
    distro: "ubuntu", build, runShell: async () => "", fetchBytes: async () => payload,
    copyArchive: async () => "/home/u/.cache/electron/45.0.0/electron", onProgress,
  });
  assert.equal(installed, "/home/u/.cache/electron/45.0.0/electron");
  assert.deepEqual(phases, ["verifying", "installing", "ready"]);
  reportRuntimeProgress({ distro: "ubuntu", phase: "downloading", loadedBytes: 42, totalBytes: 100, timestamp: 1 });
  reportRuntimeProgress({ distro: "ubuntu", phase: "error", message: "offline", timestamp: 2 });
  reportRuntimeProgress({ distro: "debian", phase: "ready", timestamp: 3 });
  assert.deepEqual(runtimePreparationSnapshots(), [
    { distro: "ubuntu", phase: "error", message: "offline", timestamp: 2 },
    { distro: "debian", phase: "ready", timestamp: 3 },
  ]);
  resetRuntimePreparation();
});

test("default Electron download streams byte progress through verification and install", async () => {
  const payload = Buffer.from("streamed-electron-archive-progress-fixture");
  const sha256 = createHash("sha256").update(payload).digest("hex");
  const build = managedElectronBuildForArch("x86_64", "45.0.0", sha256);
  /** @type {Array<{ phase: string, loadedBytes?: number, totalBytes?: number }>} */
  const events = [];
  const previousFetch = globalThis.fetch;
  const half = Math.floor(payload.length / 2);
  globalThis.fetch = /** @type {any} */ (async () => new Response(new ReadableStream({
    start(/** @type {ReadableStreamDefaultController<Uint8Array>} */ controller) { controller.enqueue(new Uint8Array(payload.subarray(0, half))); controller.enqueue(new Uint8Array(payload.subarray(half))); controller.close(); },
  }), { status: 200, headers: { "content-length": String(payload.length) } }));
  try {
    let received;
    const installed = await installManagedElectron({
      distro: "ubuntu", build, runShell: async () => "",
      copyArchive: async (_script, bytes) => { received = bytes; return "/home/u/.cache/electron/45.0.0/electron"; },
      onProgress: (event) => { events.push(event); },
    });
    assert.equal(installed, "/home/u/.cache/electron/45.0.0/electron");
    assert.deepEqual(received, payload);
    const downloading = events.filter((event) => event.phase === "downloading");
    assert.ok(downloading.length >= 1);
    assert.deepEqual(downloading.at(-1), { phase: "downloading", loadedBytes: payload.length, totalBytes: payload.length });
    assert.deepEqual(events.slice(-3).map((event) => event.phase), ["verifying", "installing", "ready"]);
  } finally { globalThis.fetch = previousFetch; }
});


test("prepareWslEnvironmentRuntime publishes Electron progress and returns its Node-mode prefix", async () => {
  resetRuntimePreparation();
  /** @type {string[]} */
  const phases = [];
  const prepared = await prepareWslEnvironmentRuntime({
    distro: "debian",
    daemonRuntime: "electron",
    ensureElectron: async () => "/home/u/.cache/dsh-wsl/environment/electron/electron",
    onRuntimeProgress: (event) => { phases.push(event.phase); },
  });
  assert.equal(prepared.nodeBinary, "/home/u/.cache/dsh-wsl/environment/electron/electron");
  assert.deepEqual(prepared.runtimePrefix, ["env", "ELECTRON_RUN_AS_NODE=1"]);
  assert.deepEqual(phases, ["checking", "probing", "ready"]);
  assert.equal(runtimePreparationSnapshots().find((event) => event.distro === "debian")?.phase, "ready");

  await assert.rejects(() => prepareWslEnvironmentRuntime({
    distro: "debian",
    daemonRuntime: "electron",
    ensureElectron: async () => { throw new Error("GitHub is unreachable"); },
  }), /GitHub is unreachable/u);
  const failed = runtimePreparationSnapshots().find((event) => event.distro === "debian");
  assert.equal(failed?.phase, "error");
  assert.equal(failed?.message, "GitHub is unreachable");
  resetRuntimePreparation();
});

test("prepareWslEnvironmentRuntime covers the Node path and its error", async () => {
  resetRuntimePreparation();
  /** @type {string[]} */
  const phases = [];
  const prepared = await prepareWslEnvironmentRuntime({
    distro: "ubuntu",
    ensureNode: async () => "/usr/bin/node",
    onRuntimeProgress: (event) => { phases.push(event.phase); },
  });
  assert.deepEqual(prepared, { nodeBinary: "/usr/bin/node", runtimePrefix: [] });
  assert.deepEqual(phases, ["checking", "ready"]);
  await assert.rejects(() => prepareWslEnvironmentRuntime({
    distro: "ubuntu",
    ensureNode: async () => { throw new Error("no usable Node"); },
  }), /no usable Node/u);
  assert.equal(runtimePreparationSnapshots().find((event) => event.distro === "ubuntu")?.phase, "error");
  resetRuntimePreparation();
});

test("runtime preparation service shares one in-flight attempt per distro and retries after failure", async () => {
  /** @type {string[]} */
  const calls = [];
  /** @type {Array<() => void>} */
  const gates = [];
  const service = createWslRuntimePreparationService({}, async (options) => {
    calls.push(options.distro);
    await new Promise((resolve) => { gates.push(() => { resolve(undefined); }); });
    return "ready";
  });
  const first = service.prepare("Debian");
  const second = service.prepare("Debian");
  assert.equal(first, second);
  assert.deepEqual(calls, ["Debian"]);
  gates[0]?.();
  await first;
  assert.deepEqual(calls, ["Debian"]);
  const third = service.prepare("Debian");
  await Promise.resolve();
  assert.deepEqual(calls, ["Debian", "Debian"]);
  gates[1]?.();
  await third;

  let attempts = 0;
  const flaky = createWslRuntimePreparationService({}, async (options) => {
    attempts += 1;
    if (attempts === 1) throw new Error("offline");
    return options.distro;
  });
  await assert.rejects(() => flaky.prepare("Debian"), /offline/u);
  await flaky.prepare("Debian");
  assert.equal(attempts, 2);
});


test("runtime preparation shares one probe and honors each caller's own abort", async () => {
  /** @type {Array<AbortSignal | undefined>} */
  const received = [];
  /** @type {() => void} */
  let release = () => {};
  const gate = new Promise((resolve) => { release = () => { resolve(undefined); }; });
  let calls = 0;
  const service = createWslRuntimePreparationService({}, async (options, signal) => {
    calls += 1;
    received.push(signal);
    await gate;
    return options.distro;
  });
  const firstController = new AbortController();
  const firstReason = new Error("first caller cancelled");
  const first = service.prepare("Ubuntu", firstController.signal);
  const second = service.prepare("Ubuntu", new AbortController().signal);
  assert.equal(calls, 1, "both concurrent callers share one preparation");
  firstController.abort(firstReason);
  await assert.rejects(() => first, (error) => error === firstReason);
  assert.equal(calls, 1, "the shared preparation is not restarted or cancelled by one caller");
  assert.deepEqual(received, [undefined], "the shared task runs without any single caller's signal");
  release();
  await second;
  assert.equal(calls, 1);

  // An already-cancelled caller joining an in-flight attempt rejects promptly
  // via raceProbeAbort while the attempt still finishes for the first caller.
  let release2 = () => {};
  const gate2 = new Promise((resolve) => { release2 = () => { resolve(undefined); }; });
  let calls2 = 0;
  const secondService = createWslRuntimePreparationService({}, async () => {
    calls2 += 1;
    await gate2;
  });
  const owner = secondService.prepare("Debian");
  const lateController = new AbortController();
  const lateReason = new Error("late caller cancelled");
  lateController.abort(lateReason);
  const late = secondService.prepare("Debian", lateController.signal);
  await assert.rejects(() => late, (error) => error === lateReason);
  assert.equal(calls2, 1);
  release2();
  await owner;
});

test("ensureElectronRuntime installs missing shared libraries, reports the phase and retries the probe", async () => {
  const expectedV8 = "15.2.124.45-electron.0";
  const versions = { electron: "44.11.5", v8: expectedV8, node: "24.22.3" };
  let calls = 0;
  /** @type {string[]} */
  const phases = [];
  const result = await ensureElectronRuntime({
    distro: "debian",
    electronPath: "/opt/electron/electron",
    expectedV8,
    autoInstallSystemLibs: true,
    run: async () => {
      calls += 1;
      if (calls === 1) throw new Error("wsl.exe failed: /opt/electron/electron: error while loading shared libraries: libglib-2.0.so.0: cannot open shared object file: No such file or directory");
      return JSON.stringify(versions) + "\n";
    },
    repairDependencies: async () => {},
    onProgress: (event) => { phases.push(event.phase); },
  });
  assert.equal(result, "/opt/electron/electron");
  assert.equal(calls, 2);
  assert.deepEqual(phases, ["dependencies"]);

  await assert.rejects(() => ensureElectronRuntime({
    distro: "debian",
    electronPath: "/opt/electron/electron",
    expectedV8,
    autoInstallSystemLibs: true,
    run: async () => { throw new Error("libglib-2.0.so.0: cannot open shared object file: No such file or directory"); },
    repairDependencies: async () => { throw new Error("apt-get failed: permission denied"); },
  }), /missing Linux shared libraries.*apt-get failed: permission denied/su);
});

test("installElectronRuntimeDependencies runs apt-get as distro root with Debian and Ubuntu package choices", async () => {
  // Refuses by default without the explicit opt-in, and never invokes runner.
  let defaultRuns = 0;
  await assert.rejects(() => installElectronRuntimeDependencies({
    distro: "Debian",
    run: async () => { defaultRuns += 1; return ""; },
  }), /automatic root package installation.*autoInstallSystemLibs/su);
  assert.equal(defaultRuns, 0);

  /** @type {string[] | undefined} */
  let argv;
  await installElectronRuntimeDependencies({
    distro: "Debian",
    autoInstallSystemLibs: true,
    run: async (command) => { argv = command; return ""; },
  });
  assert.ok(argv !== undefined);
  assert.deepEqual(argv.slice(0, 6), ["wsl.exe", "-d", "Debian", "-u", "root", "--exec"]);
  const script = argv.at(-1) ?? "";
  assert.match(script, /apt-get update -qq/u);
  assert.match(script, /apt-get install -y --no-install-recommends/u);
  assert.match(script, /libgtk-3-0t64\|libgtk-3-0/u);
  assert.match(script, /libasound2t64\|libasound2/u);
  assert.match(script, /libsecret-1-0/u);
  assert.match(script, /elif command -v dnf/u);
  assert.match(script, /dnf install -y --setopt=install_weak_deps=False gtk3 nss nspr/u);
  assert.match(script, /elif command -v zypper/u);
  assert.match(script, /zypper --non-interactive install --no-recommends libgtk-3-0/u);
  assert.match(script, /elif command -v pacman/u);
  assert.match(script, /pacman -S --needed --noconfirm gtk3/u);
  assert.doesNotMatch(script, /-Syu/u);
});


test("installManagedElectron installs a missing ZIP extractor and retries the upload without refetching", async () => {
  const payload = Buffer.from("electron-archive-without-extractor");
  const sha256 = createHash("sha256").update(payload).digest("hex");
  const build = managedElectronBuildForArch("x86_64", "45.0.0", sha256);
  let fetches = 0;
  let uploads = 0;
  let repairs = 0;
  /** @type {string[]} */
  const phases = [];
  const installed = await installManagedElectron({
    distro: "debian",
    arch: "x86_64",
    build,
    autoInstallSystemLibs: true,
    runShell: async () => "",
    fetchBytes: async () => { fetches += 1; return payload; },
    copyArchive: async () => {
      uploads += 1;
      if (uploads === 1) throw new Error("failed to run the distro-side staging script in distro \"debian\" (exit 73): environment-wsl: no ZIP extractor is available in this distro");
      return " /home/u/.cache/electron/electron \n";
    },
    repairExtractor: async () => { repairs += 1; },
    onProgress: (event) => { phases.push(event.phase); },
  });
  assert.equal(installed, "/home/u/.cache/electron/electron");
  assert.equal(fetches, 1, "the verified archive is not downloaded again after installing the extractor");
  assert.equal(uploads, 2);
  assert.equal(repairs, 1);
  assert.ok(phases.includes("dependencies"));
  assert.equal(phases.at(-1), "ready");
});

test("installElectronArchiveExtractor runs apt-get install unzip as distro root", async () => {
  let defaultRuns = 0;
  await assert.rejects(() => installElectronArchiveExtractor({
    distro: "Debian",
    run: async () => { defaultRuns += 1; return ""; },
  }), /automatic root package installation.*autoInstallSystemLibs/su);
  assert.equal(defaultRuns, 0);

  /** @type {string[] | undefined} */
  let argv;
  await installElectronArchiveExtractor({
    distro: "Debian",
    autoInstallSystemLibs: true,
    run: async (command) => { argv = command; return ""; },
  });
  assert.ok(argv !== undefined);
  assert.deepEqual(argv.slice(0, 6), ["wsl.exe", "-d", "Debian", "-u", "root", "--exec"]);
  const script = argv.at(-1) ?? "";
  assert.match(script, /apt-get update -qq/u);
  assert.match(script, /apt-get install -y --no-install-recommends unzip/u);
  assert.match(script, /elif command -v dnf/u);
  assert.match(script, /dnf install -y --setopt=install_weak_deps=False unzip/u);
  assert.match(script, /elif command -v zypper/u);
  assert.match(script, /elif command -v pacman/u);
  assert.match(script, /pacman -S --needed --noconfirm unzip/u);
  assert.doesNotMatch(script, /-Syu/u);
});

test("createWslRuntimePreparationService exposes trimmed configured electronSource or the official default", () => {
  const fallback = createWslRuntimePreparationService({}, async () => "ok");
  assert.equal(fallback.electronSource, "https://github.com/electron/electron/releases/download");
  const blank = createWslRuntimePreparationService({ electronSource: "   " }, async () => "ok");
  assert.equal(blank.electronSource, "https://github.com/electron/electron/releases/download");
  const mirror = createWslRuntimePreparationService({ electronSource: " https://npmmirror.com/mirrors/electron/ " }, async () => "ok");
  assert.equal(mirror.electronSource, "https://npmmirror.com/mirrors/electron/");
});
