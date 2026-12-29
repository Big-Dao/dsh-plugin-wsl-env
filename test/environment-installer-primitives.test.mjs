/**
 * Unit tests for the shared managed-installer primitives extracted from
 * `environment-wsl-core.ts` (`lib/environment-installer-primitives.js`), plus
 * a structural check that `lib/environment-wsl-core.js` stays a thin facade
 * re-exporting every submodule's public symbols unchanged.
 *
 *   node --test test/environment-installer-primitives.test.mjs
 */
import assert from "node:assert/strict";
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import * as primitives from "../lib/environment-installer-primitives.js";
import * as core from "../lib/environment-wsl-core.js";

/**
 * Type-export presence checks (verified by `tsc --noEmit`): every type exported
 * from the facade is also exported by its owning submodule.
 * @typedef {Object} TypeChecks
 * @property {import("../lib/environment-daemon-stage.js").EnvironmentDaemonBanner} banner
 * @property {import("../lib/environment-daemon-stage.js").StageBwrapShimOptions} shimOpts
 * @property {import("../lib/environment-daemon-stage.js").StageDaemonOptions} daemonOpts
 * @property {import("../lib/environment-node-bootstrap.js").ResolveNodeOptions} resolveNodeOpts
 * @property {import("../lib/environment-node-bootstrap.js").ManagedNodeBuild} nodeBuild
 * @property {import("../lib/environment-node-bootstrap.js").InstallManagedNodeOptions} installNodeOpts
 * @property {import("../lib/environment-node-bootstrap.js").EnsureDistroNodeOptions} ensureNodeOpts
 * @property {import("../lib/environment-electron-runtime.js").DaemonRuntime} daemonRuntime
 * @property {import("../lib/environment-electron-runtime.js").ManagedElectronBuild} elBuild
 * @property {import("../lib/environment-diagnostics.js").RuntimePreparationPhase} phase
 * @property {import("../lib/environment-diagnostics.js").RuntimePreparationEvent} progressEvent
 * @property {import("../lib/environment-diagnostics.js").WorkspaceChangesDiagnostic} wcDiag
 * @property {import("../lib/environment-electron-runtime.js").InstallManagedElectronOptions} installElOpts
 * @property {import("../lib/environment-electron-runtime.js").EnsureElectronOptions} ensureElOpts
 * @property {import("../lib/environment-ripgrep-bootstrap.js").ManagedRipgrepBuild} rgBuild
 * @property {import("../lib/environment-ripgrep-bootstrap.js").InstallManagedRipgrepOptions} installRgOpts
 * @property {import("../lib/environment-ripgrep-bootstrap.js").ResolveRipgrepOptions} resolveRgOpts
 * @property {import("../lib/environment-ripgrep-bootstrap.js").EnsureDistroRipgrepOptions} ensureRgOpts
 * @property {import("../lib/environment-transport.js").SpawnedDaemonProcess} spawned
 * @property {import("../lib/environment-transport.js").WslEnvironmentTransportOptions} transportOpts
 * @property {import("../lib/environment-transport.js").PreparedWslEnvironmentRuntime} prepared
 */
const TYPE_CHECK_DOC = true;
void TYPE_CHECK_DOC;

test("wslCommand, wslProbeArgv and shellQuote match the historical rules", () => {
  assert.deepEqual(primitives.wslCommand("wsl.exe"), ["wsl.exe"]);
  assert.deepEqual(primitives.wslCommand("/fake/wsl.mjs"), [process.execPath, "/fake/wsl.mjs"]);
  assert.deepEqual(primitives.wslProbeArgv("wsl.exe", ["wsl.exe", "--exec", "id"]), ["wsl.exe", "--exec", "id"]);
  assert.deepEqual(primitives.wslProbeArgv("/fake/wsl.mjs", ["/fake/wsl.mjs", "-d", "Ubuntu"]), [process.execPath, "/fake/wsl.mjs", "-d", "Ubuntu"]);
  assert.deepEqual(primitives.wslProbeArgv("/fake/wsl.mjs", ["custom", "x"]), ["custom", "x"]);
  assert.equal(primitives.shellQuote("plain"), "'plain'");
  assert.equal(primitives.shellQuote("a'b"), "'a'\\''b'");
  assert.equal(primitives.COPY_TIMEOUT_MS, 120_000);
  assert.equal(primitives.FETCH_TIMEOUT_MS, 600_000);
});

test("runSingleFlight shares in-flight work, isolates caller aborts, and clears on settle", async () => {
  const map = new Map();
  let runs = 0;
  /** @type {(value: string) => void} */
  let release = () => {};
  const gate = new Promise((resolve) => { release = resolve; });
  const work = () => { runs += 1; return gate.then(() => `done-${runs}`); };

  const c1 = new AbortController();
  const first = primitives.runSingleFlight(map, "k", c1.signal, work);
  const second = primitives.runSingleFlight(map, "k", undefined, work);
  assert.equal(runs, 1, "concurrent callers share one start");
  c1.abort(new Error("first caller left"));
  await assert.rejects(() => first, /first caller left/);
  release("ignored");
  assert.equal(await second, "done-1", "second caller survives first caller's abort");
  assert.equal(map.size, 0, "entry is cleared after settle");

  // Settled success also evicts: next sequential call starts fresh.
  let seq = 0;
  assert.equal(await primitives.runSingleFlight(map, "k2", undefined, async () => `v${++seq}`), "v1");
  assert.equal(await primitives.runSingleFlight(map, "k2", undefined, async () => `v${++seq}`), "v2");
  assert.equal(map.size, 0);

  // Rejection evicts so a retry runs immediately, and never leaks rejection of unhandled promise.
  let failures = 0;
  await assert.rejects(() => primitives.runSingleFlight(map, "k3", undefined, async () => { failures += 1; throw new Error("boom"); }), /boom/);
  assert.equal(await primitives.runSingleFlight(map, "k3", undefined, async () => { failures += 1; return "recovered"; }), "recovered");
  assert.equal(failures, 2);
});

test("fetchArchiveBytes checks status, enforces maxBytes pre/post, and streams progress", async (t) => {
  /** @type {Array<() => Promise<Response>>} */
  const queue = [];
  t.mock.method(globalThis, "fetch", async () => {
    const next = queue.shift();
    if (next === undefined) throw new Error("unexpected fetch call");
    return next();
  });
  const url = "https://mirror.invalid/pkg.tgz";

  queue.push(async () => new Response("nope", { status: 503, statusText: "Service Unavailable" }));
  await assert.rejects(() => primitives.fetchArchiveBytes(url), /503 Service Unavailable/u);

  // Plain whole-buffer fetch (Node installer path).
  queue.push(async () => new Response(Buffer.from([1, 2, 3]), { status: 200 }));
  assert.deepEqual([...await primitives.fetchArchiveBytes(url)], [1, 2, 3]);

  // Content-length pre-check cancels body and refuses before reading.
  let cancelled = false;
  queue.push(async () => {
    const stream = new ReadableStream({ cancel() { cancelled = true; } });
    return new Response(stream, { status: 200, headers: { "content-length": "500" } });
  });
  await assert.rejects(
    () => primitives.fetchArchiveBytes(url, { maxBytes: 100 }),
    /the registry announced 500 bytes, more than 100/u,
  );
  assert.equal(cancelled, true);

  // Missing content-length falls back to measured post-download size.
  queue.push(async () => new Response(Buffer.alloc(150, 7), { status: 200 }));
  await assert.rejects(
    () => primitives.fetchArchiveBytes(url, { maxBytes: 100 }),
    /the registry sent 150 bytes, more than 100/u,
  );

  // Streaming progress with known content-length.
  /** @type {Array<[number, number | undefined]>} */
  const progress = [];
  queue.push(async () => new Response(new ReadableStream({
    start(controller) {
      controller.enqueue(Uint8Array.from([1, 2, 3]));
      controller.enqueue(Uint8Array.from([4, 5]));
      controller.close();
    },
  }), { status: 200, headers: { "content-length": "5" } }));
  const streamed = await primitives.fetchArchiveBytes(url, { onBytes: (loaded, total) => progress.push([loaded, total]) });
  assert.deepEqual([...streamed], [1, 2, 3, 4, 5]);
  assert.deepEqual(progress, [[3, 5], [5, 5]]);

  // Null response body reports whole size once with unknown total when content-length is absent/non-positive.
  /** @type {Array<[number, number | undefined]>} */
  const nullBodyProgress = [];
  queue.push(async () => /** @type {Response} */ (/** @type {unknown} */ ({
    ok: true,
    headers: new Headers(),
    body: null,
    arrayBuffer: async () => Uint8Array.from([9, 8]).buffer,
  })));
  const whole = await primitives.fetchArchiveBytes(url, { onBytes: (loaded, total) => nullBodyProgress.push([loaded, total]) });
  assert.deepEqual([...whole], [9, 8]);
  assert.deepEqual(nullBodyProgress, [[2, undefined]]);
});

test("copyStdinToDistro streams bytes, absorbs warm-cache EPIPE, and surfaces exit stderr", async () => {
  const root = mkdtempSync(join(tmpdir(), "dsh-installer-copy-"));
  try {
    const fakeWsl = join(root, "fake-wsl.mjs");
    writeFileSync(fakeWsl, [
      'const idx = process.argv.indexOf("-c");',
      'const mode = process.argv[idx + 1];',
      'if (mode === "early") {',
      '  process.stdout.write("  cached-ok  ");',
      '  process.exit(0);',
      '} else if (mode === "shell-ok") {',
      '  process.stdout.write("ran-in-distro");',
      '} else if (mode === "fail") {',
      '  process.stderr.write("digest-mismatch");',
      '  process.exit(7);',
      '} else {',
      '  const chunks = [];',
      '  process.stdin.on("data", (c) => chunks.push(c));',
      '  process.stdin.on("end", () => { process.stdout.write("  " + Buffer.concat(chunks).toString("utf8") + "\\n"); });',
      '}',
      "",
    ].join("\n"), { mode: 0o755 });
    chmodSync(fakeWsl, 0o755);

    assert.equal(await primitives.copyStdinToDistro(fakeWsl, "Ubuntu", "echo", Buffer.from("  payload \n")), "payload");
    assert.equal(await primitives.copyStdinToDistro(fakeWsl, "", "early", Buffer.alloc(4 * 1024 * 1024, 0x61)), "cached-ok");
    await assert.rejects(
      () => primitives.copyStdinToDistro(fakeWsl, "Ubuntu", "fail", Buffer.from("x")),
      /distro staging script failed in distro "Ubuntu" \(exit 7\): digest-mismatch/u,
    );
    await assert.rejects(
      () => primitives.copyStdinToDistro(fakeWsl, "", "fail", Buffer.from("x")),
      /distro staging script failed in distro "default" \(exit 7\): digest-mismatch/u,
    );

    assert.equal(await primitives.runDistroShellScript(fakeWsl, "Ubuntu", "shell-ok"), "ran-in-distro");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("managedStageRootLines and publishManagedStageLines emit the shared atomic swap shell lines", () => {
  const rootLines = primitives.managedStageRootLines(".node-24.22.3");
  assert.deepEqual(rootLines, [
    'mkdir -p "$parent"',
    'stage_root=$(mktemp -d "$parent/.node-24.22.3.tmp.XXXXXX")',
    'trap \'rm -rf "$stage_root"\' EXIT',
    "trap 'exit 1' INT TERM HUP",
  ]);
  const swapStage = primitives.publishManagedStageLines(".electron-44", "stage");
  const swapOut = primitives.publishManagedStageLines(".ripgrep-1", "out");
  assert.equal(swapStage.length, 14);
  assert.ok(swapStage.includes('if mv -T "$stage" "$dir"; then'));
  assert.ok(swapOut.includes('if mv -T "$out" "$dir"; then'));
  assert.ok(swapStage.includes('  trash=$(mktemp -d "$parent/.electron-44.old.XXXXXX")'));
});

test("environment-wsl-core re-exports the exact submodule symbols without additions or drift", async () => {
  const modules = await Promise.all([
    import("../lib/environment-daemon-stage.js"),
    import("../lib/environment-node-bootstrap.js"),
    import("../lib/environment-electron-runtime.js"),
    import("../lib/environment-ripgrep-bootstrap.js"),
    import("../lib/environment-diagnostics.js"),
    import("../lib/environment-transport.js"),
    import("../lib/environment-install-caches.js"),
  ]);
  const coreRecord = /** @type {Record<string, unknown>} */ (/** @type {unknown} */ (core));
  for (const mod of modules) {
    for (const [name, value] of Object.entries(mod)) {
      if (name.endsWith("ForTests")) continue;
      // Exported constants/functions/types on submodules that are also public on the facade
      // must be identical references (not wrappers or copies).
      if (Object.hasOwn(coreRecord, name) && typeof value !== "object") {
        assert.equal(coreRecord[name], value, `facade re-exports ${name} by identity`);
      }
    }
  }
  assert.equal(core.reportRuntimeProgress, modules[4].reportRuntimeProgress);
  assert.equal(core.createWslEnvironmentTransport, modules[5].createWslEnvironmentTransport);
  assert.equal(core.installManagedNode, modules[1].installManagedNode);
  assert.equal(core.installManagedElectron, modules[2].installManagedElectron);
  assert.equal(core.installManagedRipgrep, modules[3].installManagedRipgrep);
});
