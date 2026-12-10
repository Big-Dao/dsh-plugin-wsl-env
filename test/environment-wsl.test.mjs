/**
 * Unit and real-daemon composition checks for `environment-wsl`,
 * `environment-wsl-config`, `environment-wsl-core`, and `environment-watch`.
 *
 * Pure checks run on every platform and Node version. The live daemon
 * composition check boots `@deepseek-ai/dsh-environment` with its real staged
 * `daemon.js` over a fake-`wsl.exe` seam when the host Node satisfies
 * `DAEMON_NODE_RANGE` (`^24.22.3 || >=26.13.1`).
 *
 *   node test/environment-wsl.test.mjs
 */
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { EventEmitter } from "node:events";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { PassThrough } from "node:stream";
import { pathToFileURL } from "node:url";
import { Context } from "@deepseek-ai/cordis";
import EnvironmentRegistry, { EnvironmentError } from "@deepseek-ai/dsh-environment";
import {
  DAEMON_NODE_RANGE,
  DEFAULT_KILL_GRACE_MS,
  createWslEnvironmentTransport,
  environmentDaemonCacheScript,
  isSupportedDaemonNode,
  parseDaemonBanner,
  resetDistroNodeCacheForTests,
  resetDistroRipgrepCacheForTests,
  resetEnvironmentDaemonCacheForTests,
  resolveDefaultDaemonPath,
  resolveDistroNode,
  resolveDistroRipgrep,
  stageEnvironmentDaemon,
} from "../lib/environment-wsl-core.js";
import * as environmentWslPlugin from "../lib/environment-wsl.js";
import * as environmentWslConfigPlugin from "../lib/environment-wsl-config.js";
import {
  DEFAULT_EXCLUDED_DISTROS,
  createWslConfigDiscovery,
  filterDiscoveredDistros,
} from "../lib/environment-wsl-config.js";
import { environmentSnapshot, markConfinedWslEnvironment, mergeEnvironmentReport } from "../lib/environment-watch.js";

const require = createRequire(import.meta.url);
const envDir = dirname(require.resolve("@deepseek-ai/dsh-environment/package.json"));
const zodEntry = require.resolve("zod", { paths: [envDir] });
const { z: zod } = await import(pathToFileURL(zodEntry).href);

let passed = 0;
let skipped = 0;
/** @type {Array<[string, () => void | Promise<void>]>} */
const checks = [];
/**
 * @param {string} name
 * @param {() => void | Promise<void>} fn
 */
const check = (name, fn) => checks.push([name, fn]);

/** Fake spawned daemon child for deterministic transport lifecycle checks. */
class FakeChild extends EventEmitter {
  constructor() {
    super();
    this.stdin = new PassThrough();
    this.stdout = new PassThrough();
    this.stderr = new PassThrough();
    /** @type {Array<string | number | undefined>} */
    this.signals = [];
  }

  /**
   * @param {NodeJS.Signals | number} [signal]
   * @returns {boolean}
   */
  kill(signal) {
    this.signals.push(signal);
    return true;
  }
}

/**
 * View a {@link FakeChild} as the structural {@link import("../lib/environment-wsl-core.js").SpawnedDaemonProcess} shape.
 * @param {FakeChild} child
 * @returns {import("../lib/environment-wsl-core.js").SpawnedDaemonProcess}
 */
const asSpawned = (child) => /** @type {import("../lib/environment-wsl-core.js").SpawnedDaemonProcess} */ (/** @type {unknown} */ (child));

check("isSupportedDaemonNode enforces ^24.22.3 || >=26.13.1 strictly", () => {
  assert.equal(DAEMON_NODE_RANGE, "^24.22.3 || >=26.13.1");
  for (const ok of ["v24.22.3", "24.22.4", "v24.23.0", "v26.13.1", "v26.14.0", "v27.0.0"]) {
    assert.equal(isSupportedDaemonNode(ok), true, `accepts ${ok}`);
  }
  for (const bad of ["", "bogus", "v22.19.0", "v24.22.2", "v24.21.9", "v25.0.0", "v26.13.0"]) {
    assert.equal(isSupportedDaemonNode(bad), false, `rejects ${bad}`);
  }
});

check("parseDaemonBanner parses real protocol 1.0 daemon.js banner and rejects malformed inputs", () => {
  const realDaemon = readFileSync(resolveDefaultDaemonPath(), "utf8");
  const parsed = parseDaemonBanner(realDaemon);
  assert.ok(parsed !== undefined, "real installed daemon.js carries banner");
  assert.equal(parsed.protocolMajor, 1);
  assert.deepEqual(parsed.protocol, { major: 1, minor: 0 });
  assert.deepEqual(parsed.capabilities, []);
  assert.equal(parsed.node, DAEMON_NODE_RANGE);

  assert.equal(parseDaemonBanner("// not-a-daemon-banner\n")?.protocolMajor, undefined);
  assert.equal(parseDaemonBanner("// dsh-environment-daemon {broken"), undefined);
  assert.equal(parseDaemonBanner("// dsh-environment-daemon []"), undefined);
  assert.equal(parseDaemonBanner('// dsh-environment-daemon {"protocol":3}')?.protocolMajor, 3);
});

check("environmentDaemonCacheScript validates sha256 digest and emits atomic cache steps", () => {
  const digest = "a".repeat(64);
  const legacyScript = environmentDaemonCacheScript(digest);
  assert.match(legacyScript, /umask 077/);
  assert.match(legacyScript, new RegExp(`\\.cache/dsh-wsl/environment/${digest}`));
  assert.match(legacyScript, /daemon\.js/);
  assert.match(legacyScript, /sha256sum/);
  assert.match(legacyScript, /mv -f "\$tmp" "\$target"/);

  const p1Script = environmentDaemonCacheScript(digest, 1);
  assert.match(p1Script, new RegExp(`\\.cache/dsh-wsl/environment/p1/${digest}`));
  assert.match(p1Script, /daemon-1\.js/);

  assert.throws(() => environmentDaemonCacheScript("not-a-digest"), RangeError);
  assert.throws(() => environmentDaemonCacheScript("a".repeat(64) + ";id"), RangeError);
});

check("stageEnvironmentDaemon caches success, rejects empty output, and forgets failures", async () => {
  resetEnvironmentDaemonCacheForTests();
  const dir = mkdtempSync(join(tmpdir(), "dsh-env-stage-"));
  try {
    const fakeWsl = join(dir, "fake-wsl.mjs");
    const stateFile = join(dir, "calls.txt");
    const failMarker = join(dir, "fail.marker");
    const emptyMarker = join(dir, "empty.marker");
    const daemonSrc = join(dir, "daemon.js");
    writeFileSync(daemonSrc, "console.log('daemon');\n");
    writeFileSync(
      fakeWsl,
      [
        'import { appendFileSync, existsSync } from "node:fs";',
        `const stateFile = ${JSON.stringify(stateFile)};`,
        `const failMarker = ${JSON.stringify(failMarker)};`,
        `const emptyMarker = ${JSON.stringify(emptyMarker)};`,
        'const chunks = [];',
        'process.stdin.on("data", (c) => chunks.push(c));',
        'process.stdin.on("end", () => {',
        '  appendFileSync(stateFile, Buffer.concat(chunks).length + "\\n");',
        '  if (existsSync(failMarker)) { process.stderr.write("copy denied"); process.exit(1); }',
        '  if (!existsSync(emptyMarker)) process.stdout.write("/home/tester/.cache/dsh-wsl/environment/ok/daemon.js");',
        '  process.exit(0);',
        '});',
      ].join("\n"),
    );

    writeFileSync(failMarker, "");
    await assert.rejects(
      stageEnvironmentDaemon({ distro: "ubuntu", wslPath: fakeWsl, daemonPath: daemonSrc }),
      /copy denied/,
    );

    rmSync(failMarker, { force: true });
    writeFileSync(emptyMarker, "");
    await assert.rejects(
      stageEnvironmentDaemon({ distro: "ubuntu", wslPath: fakeWsl, daemonPath: daemonSrc }),
      /empty daemon path/,
    );

    rmSync(emptyMarker, { force: true });
    const first = await stageEnvironmentDaemon({ distro: "ubuntu", wslPath: fakeWsl, daemonPath: daemonSrc });
    const second = await stageEnvironmentDaemon({ distro: "ubuntu", wslPath: fakeWsl, daemonPath: daemonSrc });
    assert.equal(first, "/home/tester/.cache/dsh-wsl/environment/ok/daemon.js");
    assert.equal(second, first);
    const lines = readFileSync(stateFile, "utf8").trim().split("\n").filter(Boolean);
    assert.equal(lines.length, 3, "only the first succeeding stage hits wsl.exe; the second uses cache");

    // Direct injectable seam bypasses caching cleanly.
    const custom = await stageEnvironmentDaemon({
      distro: "debian",
      readSource: async () => Buffer.from("x"),
      copy: async () => " /opt/d/daemon.js \n",
    });
    assert.equal(custom, "/opt/d/daemon.js");
    assert.ok(resolveDefaultDaemonPath().endsWith("daemon.js"));
  } finally {
    resetEnvironmentDaemonCacheForTests();
    rmSync(dir, { recursive: true, force: true });
  }
});

check("resolveDistroNode caches supported versions and retries after failure", async () => {
  resetDistroNodeCacheForTests();
  const dir = mkdtempSync(join(tmpdir(), "dsh-env-node-"));
  try {
    const fakeWsl = join(dir, "fake-node-wsl.mjs");
    const countFile = join(dir, "count.txt");
    writeFileSync(
      fakeWsl,
      [
        'import { appendFileSync } from "node:fs";',
        `appendFileSync(${JSON.stringify(countFile)}, "1\\n");`,
        'if (process.env.FAKE_NODE_FAIL === "1") { process.stderr.write("not found"); process.exit(1); }',
        'process.stdout.write((process.env.FAKE_NODE_VER ?? "v24.22.3") + "\\n");',
      ].join("\n"),
    );

    process.env.FAKE_NODE_FAIL = "1";
    await assert.rejects(
      resolveDistroNode({ distro: "ubuntu", wslPath: fakeWsl }),
      /probing it failed/,
    );

    process.env.FAKE_NODE_FAIL = "0";
    process.env.FAKE_NODE_VER = "v22.19.0";
    await assert.rejects(
      resolveDistroNode({ distro: "ubuntu", wslPath: fakeWsl }),
      /incompatible with @deepseek-ai\/dsh-environment\/daemon\.js/,
    );

    process.env.FAKE_NODE_VER = "v24.22.3";
    assert.equal(await resolveDistroNode({ distro: "ubuntu", wslPath: fakeWsl }), "v24.22.3");
    assert.equal(await resolveDistroNode({ distro: "ubuntu", wslPath: fakeWsl }), "v24.22.3");
    const count = readFileSync(countFile, "utf8").trim().split("\n").filter(Boolean).length;
    assert.equal(count, 3, "only the valid probe was cached");

    const custom = await resolveDistroNode({ distro: "ubuntu", run: async () => "v26.13.1\n" });
    assert.equal(custom, "v26.13.1");
  } finally {
    delete process.env.FAKE_NODE_FAIL;
    delete process.env.FAKE_NODE_VER;
    resetDistroNodeCacheForTests();
    rmSync(dir, { recursive: true, force: true });
  }
});

check("resolveDistroRipgrep accepts explicit Linux paths, caches probed rg, and degrades cleanly when missing", async () => {
  resetDistroRipgrepCacheForTests();
  assert.equal(await resolveDistroRipgrep({ distro: "ubuntu", ripgrepPath: " /opt/bin/rg " }), "/opt/bin/rg");

  const dir = mkdtempSync(join(tmpdir(), "dsh-env-rg-"));
  try {
    const fakeWsl = join(dir, "fake-rg-wsl.mjs");
    const countFile = join(dir, "rg-count.txt");
    writeFileSync(
      fakeWsl,
      [
        'import { appendFileSync } from "node:fs";',
        `appendFileSync(${JSON.stringify(countFile)}, "1\\n");`,
        'if (process.env.FAKE_RG_FAIL === "1") process.exit(1);',
        'process.stdout.write((process.env.FAKE_RG_PATH ?? "") + "\\n");',
      ].join("\n"),
    );

    process.env.FAKE_RG_FAIL = "1";
    assert.equal(await resolveDistroRipgrep({ distro: "ubuntu", wslPath: fakeWsl }), undefined);

    process.env.FAKE_RG_FAIL = "0";
    process.env.FAKE_RG_PATH = "";
    assert.equal(await resolveDistroRipgrep({ distro: "ubuntu", wslPath: fakeWsl }), undefined);

    process.env.FAKE_RG_PATH = "/usr/bin/rg";
    assert.equal(await resolveDistroRipgrep({ distro: "ubuntu", wslPath: fakeWsl }), "/usr/bin/rg");
    assert.equal(await resolveDistroRipgrep({ distro: "ubuntu", wslPath: fakeWsl }), "/usr/bin/rg");
    const hits = readFileSync(countFile, "utf8").trim().split("\n").filter(Boolean).length;
    assert.equal(hits, 3, "only positive ripgrep discovery is cached");
  } finally {
    delete process.env.FAKE_RG_FAIL;
    delete process.env.FAKE_RG_PATH;
    resetDistroRipgrepCacheForTests();
    rmSync(dir, { recursive: true, force: true });
  }
});

check("createWslEnvironmentTransport composes scope + bwrap + teardown and honors fail-closed gates", async () => {
  /** @type {Array<{ cmd: string, args: readonly string[] }>} */
  const spawned = [];
  /** @type {Array<{ wslPath: string, distro: string, unit: string }>} */
  const stopped = [];
  /** @type {FakeChild | undefined} */
  let lastChild;

  const confinedScoped = createWslEnvironmentTransport({
    distro: "ubuntu",
    wslPath: "wsl.exe",
    cwd: "\\\\wsl.localhost\\ubuntu\\home\\andy\\proj",
    workspaceRoot: "\\\\wsl.localhost\\ubuntu\\home\\andy\\proj",
    sandbox: true,
    sandboxMode: "workspace-write",
    sessionSandbox: "auto",
    sessionLimits: { memoryHigh: "2G", tasksMax: 128 },
    maskWindowsDrive: true,
    networkIsolation: "none",
    writableRoots: ["/home/andy/.cache"],
    readonlySubpaths: ["/home/andy/proj/.git/hooks"],
    socketMasks: ["/run/user/1000/bus"],
    maskInterop: true,
    denyMasks: { dirs: ["/home/andy/.ssh"], files: ["/home/andy/.netrc"] },
    nodePath: "/usr/bin/node",
    killGraceMs: DEFAULT_KILL_GRACE_MS,
    token: () => "tok123",
    checkNode: async () => "v24.22.3",
    stageDaemon: async () => "/home/andy/.cache/dsh-wsl/environment/p1/aa/daemon-1.js",
    resolveRipgrep: async () => "/usr/bin/rg",
    checkBwrap: async () => true,
    checkWorkspaceRoot: async () => {},
    probeScope: async () => "ok\n",
    spawnProcess: (cmd, args) => {
      spawned.push({ cmd, args });
      lastChild = new FakeChild();
      return asSpawned(lastChild);
    },
    stopScope: (entry) => stopped.push(entry),
  });

  const channel = await confinedScoped.open({ signal: new AbortController().signal, killGraceMs: 25 });
  assert.equal(channel.security.kind, "authenticated-transport");
  assert.equal(spawned[0]?.cmd, "wsl.exe");
  const argv = [...(spawned[0]?.args ?? [])];
  assert.deepEqual(argv.slice(0, 5), ["-d", "ubuntu", "--cd", "/home/andy/proj", "--exec"]);
  assert.equal(argv.includes("--property=MemoryHigh=2G"), true);
  assert.equal(argv.includes("--property=TasksMax=128"), true);
  assert.equal(argv.includes("--unshare-net"), true);
  assert.equal(argv.includes("--unshare-pid"), false, "session scope owns PID cleanup");
  assert.equal(argv.includes("--tmpfs"), true);
  const hookIdx = argv.indexOf("/home/andy/proj/.git/hooks");
  assert.deepEqual(argv.slice(hookIdx - 1, hookIdx + 2), ["--ro-bind", "/home/andy/proj/.git/hooks", "/home/andy/proj/.git/hooks"]);
  assert.deepEqual(argv.slice(-6), ["/usr/bin/node", "/home/andy/.cache/dsh-wsl/environment/p1/aa/daemon-1.js", "serve", "--stdio", "--ripgrep", "/usr/bin/rg"]);

  lastChild?.stderr.write("oops on stderr\n");
  // Exercise small combined killGraceMs escalation on a short-grace transport.
  channel.close();
  channel.close(); // idempotent
  assert.equal(stopped.length, 1);
  assert.equal(stopped[0]?.unit, "dsh-wsl-ubuntu-tok123");
  assert.equal(lastChild?.signals[0], "SIGTERM");
  lastChild?.emit("exit", 143, null);
  const endedErr = await channel.ended;
  assert.match(endedErr.message, /exited with code 143: oops on stderr/);

  // Short-grace escalation + huge graceMs clamping without overflow.
  const shortChild = new FakeChild();
  const shortTransport = createWslEnvironmentTransport({
    distro: "ubuntu",
    sandbox: false,
    sessionSandbox: false,
    killGraceMs: 10,
    checkNode: async () => "v24.22.3",
    stageDaemon: async () => "/d/daemon-1.js",
    resolveRipgrep: async () => undefined,
    spawnProcess: () => asSpawned(shortChild),
  });
  const shortCh = await shortTransport.open({ signal: new AbortController().signal, killGraceMs: 25 });
  shortCh.close();
  await new Promise((r) => setTimeout(r, 130));
  assert.equal(shortChild.signals.includes("SIGKILL"), true, "killGraceMs escalates to SIGKILL");

  const hugeCh = await shortTransport.open({ signal: new AbortController().signal, killGraceMs: 3_000_000_000 });
  hugeCh.close();

  // Auto fallback to per-command bwrap when scope probe fails.
  spawned.length = 0;
  const fallback = createWslEnvironmentTransport({
    distro: "ubuntu",
    sessionSandbox: "auto",
    resolveHome: async () => "/home/andy",
    checkNode: async () => "v24.22.3",
    stageDaemon: async () => "/d/daemon.js",
    resolveRipgrep: async () => undefined,
    checkBwrap: async () => true,
    checkWorkspaceRoot: async () => {},
    probeScope: async () => "no-systemd\n",
    spawnProcess: (cmd, args) => {
      spawned.push({ cmd, args });
      return asSpawned(new FakeChild());
    },
  });
  const ch2 = await fallback.open({ signal: new AbortController().signal, killGraceMs: 100 });
  const args2 = [...(spawned[0]?.args ?? [])];
  assert.equal(args2.includes("systemd-run"), false);
  assert.equal(args2.includes("--unshare-pid"), true, "per-command fallback adds --unshare-pid");
  ch2.close();

  // Strict sessionSandbox: true fails closed when scope probe fails.
  const strictScope = createWslEnvironmentTransport({
    distro: "ubuntu",
    sessionSandbox: true,
    resolveHome: async () => "/home/andy",
    checkNode: async () => "v24.22.3",
    stageDaemon: async () => "/d/daemon.js",
    checkBwrap: async () => true,
    checkWorkspaceRoot: async () => {},
    probeScope: async () => "no-linger\n",
  });
  await assert.rejects(
    strictScope.open({ signal: new AbortController().signal, killGraceMs: 100 }),
    /loginctl enable-linger/,
  );

  // Missing/unusable bwrap fails closed.
  const noBwrap = createWslEnvironmentTransport({
    distro: "ubuntu",
    checkNode: async () => "v24.22.3",
    stageDaemon: async () => "/d/daemon.js",
    checkBwrap: async () => false,
  });
  await assert.rejects(
    noBwrap.open({ signal: new AbortController().signal, killGraceMs: 100 }),
    /bootstrap\.sh ubuntu/,
  );

  // danger-full-access skips bwrap completely.
  spawned.length = 0;
  const openEnv = createWslEnvironmentTransport({
    distro: "ubuntu",
    sandboxMode: "danger-full-access",
    sessionSandbox: false,
    checkNode: async () => "v24.22.3",
    stageDaemon: async () => "/d/daemon.js",
    resolveRipgrep: async () => undefined,
    spawnProcess: (cmd, args) => {
      spawned.push({ cmd, args });
      return asSpawned(new FakeChild());
    },
  });
  const ch3 = await openEnv.open({ signal: new AbortController().signal, killGraceMs: 100 });
  assert.equal(spawned[0]?.args.includes("bwrap"), false);
  ch3.close();

  // A per-distro override replaces the shared list verbatim, and an explicit
  // empty list binds nothing extra — the same rule the policy rows use.
  spawned.length = 0;
  const scoped = createWslEnvironmentTransport({
    distro: "ubuntu",
    resolveHome: async () => "/home/andy",
    checkNode: async () => "v24.22.3",
    stageDaemon: async () => "/d/daemon.js",
    resolveRipgrep: async () => undefined,
    checkBwrap: async () => true,
    checkWorkspaceRoot: async () => {},
    probeScope: async () => "no-systemd\n",
    writableRoots: ["/home/andy/.cache"],
    writableRootsByDistro: { ubuntu: ["/home/andy/.npm"], Debian: [] },
    spawnProcess: (cmd, args) => {
      spawned.push({ cmd, args });
      return asSpawned(new FakeChild());
    },
  });
  const scopedCh = await scoped.open({ signal: new AbortController().signal, killGraceMs: 100 });
  const scopedArgs = [...(spawned[0]?.args ?? [])];
  assert.ok(scopedArgs.join(" ").includes("--bind /home/andy/.npm /home/andy/.npm"), "ubuntu binds its own list");
  assert.equal(scopedArgs.join(" ").includes("--bind /home/andy/.cache"), false, "the shared list does not apply too");
  scopedCh.close();

  spawned.length = 0;
  const bare = createWslEnvironmentTransport({
    distro: "Debian",
    resolveHome: async () => "/home/andy",
    checkNode: async () => "v24.22.3",
    stageDaemon: async () => "/d/daemon.js",
    resolveRipgrep: async () => undefined,
    checkBwrap: async () => true,
    checkWorkspaceRoot: async () => {},
    probeScope: async () => "no-systemd\n",
    writableRoots: ["/home/andy/.cache"],
    writableRootsByDistro: { ubuntu: ["/home/andy/.npm"], Debian: [] },
    spawnProcess: (cmd, args) => {
      spawned.push({ cmd, args });
      return asSpawned(new FakeChild());
    },
  });
  const bareCh = await bare.open({ signal: new AbortController().signal, killGraceMs: 100 });
  assert.equal([...(spawned[0]?.args ?? [])].join(" ").includes("--bind /home/andy/.cache"), false, "an empty override binds nothing");
  bareCh.close();

  // Pre-aborted signal rejects immediately before spawning.
  const aborted = new AbortController();
  aborted.abort(new Error("cancelled early"));
  await assert.rejects(
    openEnv.open({ signal: aborted.signal, killGraceMs: 100 }),
    /cancelled early/,
  );
});

check("environment-wsl plugin registers confined handles, tracks watch status, and cleans up", async () => {
  assert.equal(environmentWslPlugin.name, "environment-wsl");
  assert.throws(
    () => environmentWslPlugin.apply(/** @type {any} */ (new Context()), environmentWslPlugin.Config({ distro: "" })),
    /distro/,
  );

  const ctx = new Context();
  ctx.plugin(EnvironmentRegistry);
  await new Promise((r) => setTimeout(r, 20));
  ctx.plugin(environmentWslPlugin, { distro: "ubuntu" });
  await new Promise((r) => setTimeout(r, 20));

  const listed = ctx.environments.list();
  assert.equal(listed.length, 1);
  assert.equal(listed[0]?.displayName, "ubuntu");
  assert.equal(String(listed[0]?.handle), "wsl-ubuntu");

  const snapConfined = environmentSnapshot({ get: (key) => key === "environments" ? ctx.environments : undefined });
  assert.deepEqual(snapConfined.confinedHandles, ["wsl-ubuntu"]);
  assert.deepEqual(snapConfined.unconfinedHandles, []);
  /** @type {{ checks: Array<{ id: string, status: string, detail?: string }>, summary: Record<string, number> }} */
  const okSeed = { checks: [], summary: {} };
  const okReport = mergeEnvironmentReport(okSeed, snapConfined);
  assert.equal(okReport.checks[0]?.id, "environment.confined");
  assert.equal(okReport.checks[0]?.status, "ok");

  // Coexistence with an unconfined handle switches watch back to warning.
  const extraUnregister = ctx.environments.register(
    { handle: ctx.environments.handle("local"), displayName: "Local" },
    { open: async () => { throw new Error("unused"); } },
  );
  const snapMixed = environmentSnapshot({ get: (key) => key === "environments" ? ctx.environments : undefined });
  /** @type {{ checks: Array<{ id: string, status: string, detail?: string }>, summary: Record<string, number> }} */
  const warnSeed = { checks: [], summary: {} };
  const warnReport = mergeEnvironmentReport(warnSeed, snapMixed);
  assert.equal(warnReport.checks[0]?.id, "environment.unconfined");
  assert.equal(warnReport.checks[0]?.status, "warn");
  extraUnregister();

  await ctx.fiber.dispose();
});

check("environment-wsl-config filters distros, avoids explicit handle collisions, and reconciles changes", async () => {
  assert.deepEqual(filterDiscoveredDistros(["docker-desktop", "Ubuntu", "Ubuntu", "docker-desktop-data", "Debian"], { exclude: [...DEFAULT_EXCLUDED_DISTROS] }), ["Ubuntu", "Debian"]);
  assert.deepEqual(filterDiscoveredDistros(["Ubuntu", "Debian", "Arch"], { include: ["Debian", "Arch"], exclude: ["Arch"] }), ["Debian"]);

  const ctx = new Context();
  ctx.plugin(EnvironmentRegistry);
  await new Promise((r) => setTimeout(r, 20));
  // Explicit registration on `wsl-ubuntu` must not be displaced by discovery.
  const explicitDisposer = ctx.environments.register(
    { handle: ctx.environments.handle("wsl-ubuntu"), displayName: "ubuntu (custom)" },
    { open: async () => { throw new Error("custom"); } },
  );
  const unmarkExplicit = markConfinedWslEnvironment(ctx.environments, "wsl-ubuntu");

  let distros = ["docker-desktop", "ubuntu", "debian"];
  const controller = createWslConfigDiscovery({
    environments: ctx.environments,
    discover: async () => distros,
    exclude: [...DEFAULT_EXCLUDED_DISTROS],
    confined: true,
    createTransport: (distro) => createWslEnvironmentTransport({ distro }),
  });

  await controller.refresh();
  assert.deepEqual(controller.handles(), ["wsl-debian"]);
  assert.deepEqual(
    ctx.environments.list().map((entry) => [String(entry.handle), entry.displayName]),
    [["wsl-ubuntu", "ubuntu (custom)"], ["wsl-debian", "debian"]],
  );

  // Add Arch and remove Debian -> handles reconcile cleanly without touching wsl-ubuntu.
  distros = ["ubuntu", "arch"];
  await controller.refresh();
  assert.deepEqual(controller.handles(), ["wsl-arch"]);
  assert.deepEqual(
    ctx.environments.list().map((entry) => [String(entry.handle), entry.displayName]),
    [["wsl-ubuntu", "ubuntu (custom)"], ["wsl-arch", "arch"]],
  );

  controller.dispose();
  assert.deepEqual(controller.handles(), []);
  unmarkExplicit();
  unmarkExplicit(); // idempotent
  explicitDisposer();

  // Plugin apply smoke with fake-wsl.mjs.
  const dir = mkdtempSync(join(tmpdir(), "dsh-env-cfg-"));
  try {
    const fakeWsl = join(dir, "fake-wsl.mjs");
    writeFileSync(fakeWsl, 'process.stdout.write("alpine\\n");\n');
    ctx.plugin(environmentWslConfigPlugin, { wslPath: fakeWsl, pollIntervalMs: 50 });
    const deadline = Date.now() + 3000;
    while (Date.now() < deadline && !ctx.environments.list().some((entry) => String(entry.handle) === "wsl-alpine")) {
      await new Promise((r) => setTimeout(r, 20));
    }
    assert.ok(ctx.environments.list().some((entry) => String(entry.handle) === "wsl-alpine"));
  } finally {
    await ctx.fiber.dispose();
    rmSync(dir, { recursive: true, force: true });
  }
});

check("real daemon composition over fake-wsl.mjs executes exec, fs, and origin RPCs and reports ENVIRONMENT_OUTCOME_UNKNOWN on mid-run disconnect", async () => {
  if (!isSupportedDaemonNode(process.version)) {
    skipped += 1;
    console.log(`SKIP  real daemon composition requires host Node ${DAEMON_NODE_RANGE} (got ${process.version})`);
    return;
  }

  const dir = mkdtempSync(join(tmpdir(), "dsh-env-e2e-"));
  const ctx = new Context();
  try {
    const daemonBytes = readFileSync(resolveDefaultDaemonPath());
    const digest = createHash("sha256").update(daemonBytes).digest("hex");
    const fakeWsl = join(dir, "fake-wsl.mjs");
    const sampleFile = join(dir, "hello.txt");
    writeFileSync(sampleFile, "from-wsl-env\n");

    // Cross-platform Node fake acting as wsl.exe:
    // - `node -v` answers `process.version`
    // - `sh -c ...command -v...` exits cleanly without spawning node
    // - `sh -c ...sha256sum...` stages daemon.js inside `dir/cache/...`
    // - `--exec ... node <daemon> serve --stdio` runs the real daemon directly over stdio
    const stageTarget = join(dir, `staged-${digest.slice(0, 12)}.js`);
    writeFileSync(
      fakeWsl,
      [
        'import { spawn } from "node:child_process";',
        'import { chmodSync, mkdirSync, writeFileSync } from "node:fs";',
        'import { dirname } from "node:path";',
        `const stagedTarget = ${JSON.stringify(stageTarget)};`,
        'const argv = process.argv.slice(2);',
        'const execIdx = argv.indexOf("--exec");',
        'const inner = execIdx >= 0 ? argv.slice(execIdx + 1) : argv;',
        'if (inner.includes("-v")) { process.stdout.write(process.version + "\\n"); process.exit(0); }',
        'if (inner[0] === "sh" && inner[1] === "-c" && (inner[2] ?? "").includes("command -v")) { process.exit(0); }',
        'if (inner[0] === "sh" && inner[1] === "-c" && (inner[2] ?? "").includes("sha256sum")) {',
        '  const parts = [];',
        '  process.stdin.on("data", (c) => parts.push(c));',
        '  process.stdin.on("end", () => {',
        '    mkdirSync(dirname(stagedTarget), { recursive: true });',
        '    writeFileSync(stagedTarget, Buffer.concat(parts));',
        '    chmodSync(stagedTarget, 0o755);',
        '    process.stdout.write(stagedTarget);',
        '    process.exit(0);',
        '  });',
        '} else {',
        '  const daemonIdx = inner.indexOf(stagedTarget);',
        '  const cmd = daemonIdx >= 1 ? inner.slice(daemonIdx - 1) : inner;',
        '  const child = spawn(process.execPath, cmd.slice(1), { stdio: "inherit" });',
        '  child.on("exit", (code, sig) => {',
        '    if (sig) process.kill(process.pid, sig);',
        '    else process.exit(code ?? 0);',
        '  });',
        '}',
      ].join("\n"),
    );

    ctx.plugin(EnvironmentRegistry);
    await new Promise((r) => setTimeout(r, 40));
    const unregister = ctx.environments.register(
      { handle: ctx.environments.handle("wsl-ubuntu"), displayName: "ubuntu" },
      createWslEnvironmentTransport({
        distro: "ubuntu",
        wslPath: fakeWsl,
        nodePath: process.execPath,
        sandbox: false,
        sessionSandbox: false,
      }),
    );

    /** @type {string[]} */
    const originCalls = [];
    const runner = ctx.environments.define(
      async (/** @type {{ file: string, nodeBin: string }} */ { file, nodeBin }, env) => {
        const execOut = await env.exec([nodeBin, "-e", "process.stdout.write('ok-wsl')"]);
        const text = await env.fs.readFile(file, "utf8");
        const echoed = await env.origin.hostEcho("ping");
        return { out: execOut.stdout, code: execOut.exitCode, text: text.trim(), echoed };
      },
      {
        result: zod.object({ out: zod.string(), code: zod.number().nullable(), text: zod.string(), echoed: zod.string() }),
        handlers: {
          hostEcho: (/** @type {string} */ msg) => {
            originCalls.push(msg);
            return `pong:${msg}`;
          },
        },
      },
    );

    const handle = ctx.environments.handle("wsl-ubuntu");
    const outcome = await runner(handle, { file: sampleFile, nodeBin: process.execPath }, { signal: AbortSignal.timeout(15_000) });
    assert.deepEqual(outcome, { out: "ok-wsl", code: 0, text: "from-wsl-env", echoed: "pong:ping" });
    assert.deepEqual(originCalls, ["ping"]);

    // Signal abort during an active run cancels cleanly and keeps handle healthy.
    const cancelCtrl = new AbortController();
    const slowRunner = ctx.environments.define(
      async (/** @type {{ nodeBin: string }} */ { nodeBin }, env) => {
        await env.exec([nodeBin, "-e", "setTimeout(() => {}, 10000)"]);
        return { ok: true };
      },
      { result: zod.object({ ok: zod.boolean() }) },
    );
    const slowPromise = slowRunner(handle, { nodeBin: process.execPath }, { signal: cancelCtrl.signal });
    setTimeout(() => cancelCtrl.abort(new Error("user cancelled")), 150);
    await assert.rejects(
      slowPromise,
      (error) => error instanceof Error && (error.name === "AbortError" || /user cancelled|abort|cancel/iu.test(error.message) || error instanceof EnvironmentError),
    );

    // Mid-run disconnect refuses replay and reports ENVIRONMENT_OUTCOME_UNKNOWN.
    let dropChannel = () => {};
    const dropHandle = ctx.environments.handle("wsl-drop");
    const baseTransport = createWslEnvironmentTransport({
      distro: "ubuntu",
      wslPath: fakeWsl,
      nodePath: process.execPath,
      sandbox: false,
      sessionSandbox: false,
    });
    const dropUnreg = ctx.environments.register(
      { handle: dropHandle, displayName: "ubuntu-drop" },
      {
        open: async (openCtx) => {
          const ch = await baseTransport.open(openCtx);
          dropChannel = () => ch.close();
          return ch;
        },
      },
    );
    const hanging = ctx.environments.define(
      async (_args, env) => {
        await env.origin.waitForDrop();
        return { done: true };
      },
      {
        result: zod.object({ done: zod.boolean() }),
        handlers: {
          waitForDrop: async () => {
            dropChannel();
            return new Promise(() => {});
          },
        },
      },
    );
    await assert.rejects(
      hanging(dropHandle, undefined, { signal: AbortSignal.timeout(10_000) }),
      (error) => error instanceof EnvironmentError && error.code === "ENVIRONMENT_OUTCOME_UNKNOWN",
      "mid-run channel drop reports ENVIRONMENT_OUTCOME_UNKNOWN and never replays",
    );

    dropUnreg();
    unregister();
  } finally {
    await ctx.fiber.dispose();
    resetEnvironmentDaemonCacheForTests();
    resetDistroNodeCacheForTests();
    resetDistroRipgrepCacheForTests();
    rmSync(dir, { recursive: true, force: true });
  }
});

check("environment-wsl honors interopVisibility, socketIsolation, and denyReads inside bwrap", async () => {
  /** @type {string[][]} */
  const spawnedArgs = [];
  const transport = createWslEnvironmentTransport({
    distro: "ubuntu",
    cwd: "/home/andy/proj",
    sandbox: true,
    sandboxMode: "workspace-write",
    sessionSandbox: false,
    interopVisibility: "masked",
    maskWindowsDrive: false,
    socketIsolation: "strict",
    denyReads: ["~/.ssh", "~/.npmrc"],
    checkNode: async () => "v24.22.3",
    stageDaemon: async () => "/home/andy/.cache/dsh-wsl/environment/p1/aa/daemon-1.js",
    resolveRipgrep: async () => "/usr/bin/rg",
    checkBwrap: async () => true,
    checkWorkspaceRoot: async () => {},
    probeSockets: async () => "R /run/user/1000\nU /run/user/1000/bus\nS /run/dbus/system_bus_socket\n",
    probeDenyReads: async () => "d /home/andy/.ssh\nf /home/andy/.npmrc\n",
    spawnProcess: (_cmd, args) => {
      spawnedArgs.push([...args]);
      return asSpawned(new FakeChild());
    },
  });

  const channel = await transport.open({ signal: new AbortController().signal, killGraceMs: 100 });
  const argv = spawnedArgs[0] ?? [];
  assert.ok(argv.includes("/mnt"), "interopVisibility masked shadows /mnt");
  assert.ok(argv.includes("/run/WSL"), "strict socketIsolation shadows /run/WSL");
  assert.ok(argv.includes("/run/user/1000/bus"), "strict socketIsolation masks user bus");
  assert.ok(argv.includes("/run/dbus/system_bus_socket"), "strict socketIsolation masks system bus");
  assert.ok(argv.includes("/home/andy/.ssh"), "denyReads hides ~/.ssh dir");
  assert.ok(argv.includes("/home/andy/.npmrc"), "denyReads hides ~/.npmrc file");
  channel.close();

  // Conflicting denyReads fails closed before spawning daemon.
  const conflicting = createWslEnvironmentTransport({
    distro: "ubuntu",
    cwd: "/home/andy/proj",
    sandbox: true,
    sandboxMode: "workspace-write",
    sessionSandbox: false,
    denyReads: ["/home/andy/proj"],
    checkNode: async () => "v24.22.3",
    stageDaemon: async () => "/home/andy/.cache/dsh-wsl/environment/p1/aa/daemon-1.js",
    resolveRipgrep: async () => undefined,
    checkBwrap: async () => true,
    checkWorkspaceRoot: async () => {},
    probeDenyReads: async () => "d /home/andy/proj\n",
  });
  await assert.rejects(
    conflicting.open({ signal: new AbortController().signal, killGraceMs: 100 }),
    /denyReads conflict/,
  );

  // Invalid denyReads fails fast at transport creation and plugin mount.
  assert.throws(() => createWslEnvironmentTransport({ distro: "ubuntu", denyReads: ["~alice/.ssh"] }), /denyReads:/);
  assert.throws(
    () => environmentWslPlugin.apply(
      /** @type {any} */ (new Context()),
      environmentWslPlugin.Config({ distro: "ubuntu", denyReads: ["~alice/.ssh"] }),
    ),
    /denyReads:/,
  );
  assert.throws(
    () => environmentWslConfigPlugin.apply(
      /** @type {any} */ (new Context()),
      environmentWslConfigPlugin.Config({ denyReads: ["~alice/.ssh"] }),
    ),
    /denyReads:/,
  );
});

for (const [name, fn] of checks) {
  try {
    await fn();
    passed += 1;
    console.log(`PASS  ${name}`);
  } catch (error) {
    console.log(`FAIL  ${name}\n      ${/** @type {Error} */ (error).stack ?? String(error)}`);
    process.exitCode = 1;
  }
}

console.log(`\n${passed}/${checks.length - skipped} environment-wsl checks pass${skipped > 0 ? ` (${skipped} skipped)` : ""}`);
