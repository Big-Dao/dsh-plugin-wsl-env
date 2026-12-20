/** @file Opt-in Linux Electron runtime for rc.4 exec-host node:v8 compatibility. */
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test from "node:test";
import {
  managedElectronBuildForArch,
  managedElectronDownloadUrl,
  managedElectronUploadScript,
  installManagedElectron,
  ensureElectronRuntime,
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
  assert.match(script, /\.cache\/dsh-wsl\/environment\/electron\/44\.11\.5\/linux-x64/u);
  assert.match(script, /sha256sum "\$tmp"/u);
  assert.match(script, new RegExp(build.sha256, "u"));
  assert.match(script, /unzip -q -o "\$tmp" -d "\$dir"/u);
  assert.match(script, /chmod 0755 "\$target"/u);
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
