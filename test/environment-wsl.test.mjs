/**
 * Unit and real-daemon composition checks for `environment-wsl`,
 * `environment-wsl-config`, `environment-wsl-core`, and `environment-watch`.
 *
 * Pure checks run on every platform and Node version. The live daemon
 * composition check boots `@deepseek-ai/dsh-exec-host` with its real staged
 * `daemon.js` over a fake-`wsl.exe` seam when the host Node satisfies
 * `DAEMON_NODE_RANGE` (`^24.22.3 || >=26.13.1`).
 *
 *   node test/environment-wsl.test.mjs
 */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { EventEmitter } from "node:events";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { PassThrough } from "node:stream";
import { fileURLToPath, pathToFileURL } from "node:url";
import { Context } from "@deepseek-ai/cordis";
import ExecHostRegistry, { ExecHostError } from "@deepseek-ai/dsh-exec-host";
import { BOOTSTRAP_RELEASES } from "@deepseek-ai/dsh-exec-host/bootstrap-releases";
import {
  DAEMON_NODE_RANGE,
  DEFAULT_KILL_GRACE_MS,
  BWRAP_SCOPE_SHIM_SOURCE,
  MANAGED_NODE_VERSION,
  MANAGED_RIPGREP_VERSION,
  RIPGREP_TARBALL_MAX_BYTES,
  createWslEnvironmentTransport,
  ensureDistroNode,
  ensureDistroRipgrep,
  environmentDaemonCacheScript,
  environmentBwrapShimCacheScript,
  installManagedNode,
  installManagedRipgrep,
  isSupportedDaemonNode,
  isSupportedRipgrepVersion,
  managedNodeBuildForArch,
  managedNodeDownloadScript,
  managedNodeUploadScript,
  managedRipgrepBuildForArch,
  managedRipgrepCheckScript,
  managedRipgrepDownloadUrl,
  managedRipgrepUploadScript,
  parseDaemonBanner,
  prepareWslEnvironmentRuntime,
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
  createOuterWorkspaceRecycler,
  createWslConfigDiscovery,
  defaultDaemonRuntime,
  filterDiscoveredDistros,
} from "../lib/environment-wsl-config.js";
import { environmentSnapshot, isConfinedWslHandle, markConfinedWslEnvironment, mergeEnvironmentReport } from "../lib/environment-watch.js";
import { isWslHost, wslHostDistro } from "../lib/wsl-hosts.js";
import { resetAllowedDevicesCache } from "../lib/allowed-devices.js";
import { policyText } from "../lib/cwd-prompt.js";
import { getCachedWslWatchRuntime, resetWslWatchRuntimeCache } from "../lib/remote-watch.js";

/** A no-op progress reporter for the host open contract. */
const testProgress = { stage() {}, log() {} };
const ROOT = dirname(dirname(fileURLToPath(import.meta.url)));
const require = createRequire(import.meta.url);
const envDir = dirname(require.resolve("@deepseek-ai/dsh-exec-host/package.json"));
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

check("parseDaemonBanner parses real protocol 2.0 daemon.js banner and rejects malformed inputs", () => {
  const realDaemon = readFileSync(resolveDefaultDaemonPath(), "utf8");
  const parsed = parseDaemonBanner(realDaemon);
  assert.ok(parsed !== undefined, "real installed daemon.js carries banner");
  assert.equal(parsed.protocolMajor, 2);
  assert.deepEqual(parsed.protocol, { major: 2, minor: 0 });
  assert.deepEqual(parsed.capabilities, []);
  assert.equal(parsed.node, DAEMON_NODE_RANGE);

  assert.equal(parseDaemonBanner("// not-a-daemon-banner\n")?.protocolMajor, undefined);
  assert.equal(parseDaemonBanner("// dsh-exec-host-daemon {broken"), undefined);
  assert.equal(parseDaemonBanner("// dsh-exec-host-daemon []"), undefined);
  assert.equal(parseDaemonBanner('// dsh-exec-host-daemon {"protocol":3}')?.protocolMajor, 3);
});

check("environmentDaemonCacheScript validates sha256 digest and emits atomic cache steps", () => {
  const digest = "a".repeat(64);
  const p1Script = environmentDaemonCacheScript(digest, 1);
  assert.match(p1Script, /umask 077/);
  assert.match(p1Script, new RegExp(`\\.cache/dsh-wsl/environment/p1/${digest}`));
  assert.match(p1Script, /daemon-1\.js/);
  assert.match(p1Script, /sha256sum/);
  assert.match(p1Script, /mv -f "\$tmp" "\$target"/);

  assert.throws(() => environmentDaemonCacheScript("not-a-digest", 1), RangeError);
  assert.throws(() => environmentDaemonCacheScript("a".repeat(64) + ";id", 1), RangeError);
  assert.throws(() => environmentDaemonCacheScript(digest, /** @type {any} */ (undefined)), RangeError);
  assert.throws(() => environmentDaemonCacheScript(digest, 0), RangeError);
  assert.throws(() => environmentDaemonCacheScript(digest, 1.5), RangeError);
});

if (process.platform !== "win32") {
  check("the scope bwrap shim stages by digest and drops only --unshare-pid", () => {
    const root = mkdtempSync(join(tmpdir(), "dsh-wsl-bwrap-shim-"));
    try {
      const home = join(root, "home");
      mkdirSync(home, { recursive: true });
      const payload = Buffer.from(BWRAP_SCOPE_SHIM_SOURCE);
      const digest = createHash("sha256").update(payload).digest("hex");
      const staged = spawnSync("/bin/sh", ["-c", environmentBwrapShimCacheScript(digest)], {
        input: payload, encoding: "utf8", env: { ...process.env, HOME: home },
      });
      assert.equal(staged.status, 0, staged.stderr);
      const shimDir = staged.stdout.trim();
      assert.equal(shimDir, join(home, ".cache", "dsh-wsl", "environment", "bwrap-shim", digest));
      assert.equal(readFileSync(join(shimDir, "bwrap"), "utf8"), BWRAP_SCOPE_SHIM_SOURCE);

      const realDir = join(root, "real-bin");
      mkdirSync(realDir, { recursive: true });
      writeFileSync(join(realDir, "bwrap"), "#!/bin/sh\nprintf '%s\\n' \"$@\"\n", { mode: 0o755 });
      chmodSync(join(realDir, "bwrap"), 0o755);
      const prefixedBin = join(root, "fnm-bin");
      mkdirSync(prefixedBin, { recursive: true });
      const args = ["--ro-bind", "/", "/", "--unshare-pid", "--die-with-parent", "--", "bash", "-c", "true"];
      const env = { ...process.env, PATH: `${prefixedBin}:${shimDir}:${realDir}:/usr/bin:/bin` };
      const run = spawnSync(join(shimDir, "bwrap"), args, {
        encoding: "utf8",
        env,
        timeout: 10_000,
      });
      assert.equal(run.status, 0, run.stderr);
      assert.deepEqual(run.stdout.trim().split("\n"), args, "an ordinary user bwrap call keeps --unshare-pid");

      const daemonDir = join(root, "dsh-wsl", "environment", "p1", "test");
      mkdirSync(daemonDir, { recursive: true });
      const daemonScript = join(daemonDir, "daemon-1.js");
      writeFileSync(daemonScript, "#!/bin/bash\nshift 2\n\"$@\"\nstatus=$?\nexit $status\n", { mode: 0o755 });
      chmodSync(daemonScript, 0o755);
      const daemonRun = spawnSync(daemonScript, ["serve", "--stdio", join(shimDir, "bwrap"), ...args], {
        encoding: "utf8",
        env,
        timeout: 10_000,
      });
      assert.equal(daemonRun.status, 0, daemonRun.stderr);
      assert.deepEqual(
        daemonRun.stdout.trim().split("\n"),
        ["--ro-bind", "/", "/", "--die-with-parent", "--", "bash", "-c", "true"],
        "the official daemon's command runner loses only --unshare-pid",
      );

      // A user command argument equal to --unshare-pid after the `--`
      // separator belongs to the command, not bwrap's options: keep it.
      const withUserArg = ["--ro-bind", "/", "/", "--unshare-pid", "--die-with-parent", "--", "bash", "-c", "true", "--unshare-pid"];
      const userArgRun = spawnSync(daemonScript, ["serve", "--stdio", join(shimDir, "bwrap"), ...withUserArg], {
        encoding: "utf8",
        env,
        timeout: 10_000,
      });
      assert.equal(userArgRun.status, 0, userArgRun.stderr);
      assert.deepEqual(
        userArgRun.stdout.trim().split("\n"),
        ["--ro-bind", "/", "/", "--die-with-parent", "--", "bash", "-c", "true", "--unshare-pid"],
        "only --unshare-pid in bwrap's own options is dropped; user command args after -- are untouched",
      );

      // A legacy bannerless `daemon.js` staged path is not recognized.
      const legacyDir = join(root, "dsh-wsl", "environment", "legacy");
      mkdirSync(legacyDir, { recursive: true });
      const legacyScript = join(legacyDir, "daemon.js");
      writeFileSync(legacyScript, "#!/bin/bash\n\"$@\"\n", { mode: 0o755 });
      chmodSync(legacyScript, 0o755);
      const legacyRun = spawnSync(legacyScript, [join(shimDir, "bwrap"), ...withUserArg], {
        encoding: "utf8",
        env,
        timeout: 10_000,
      });
      assert.equal(legacyRun.status, 0, legacyRun.stderr);
      assert.deepEqual(
        legacyRun.stdout.trim().split("\n"),
        withUserArg,
        "the legacy bannerless daemon.js path leaves bwrap arguments untouched",
      );

      // An ordinary user call keeps --unshare-pid both before and after `--`,
      // even when one of its arguments looks like the staged daemon path.
      const userArgs = ["--ro-bind", "/", "/", "--unshare-pid", "--", "bash", "-c", "true", "--unshare-pid", daemonScript];
      const userRun = spawnSync(join(shimDir, "bwrap"), userArgs, { encoding: "utf8", env, timeout: 10_000 });
      assert.equal(userRun.status, 0, userRun.stderr);
      assert.deepEqual(
        userRun.stdout.trim().split("\n"),
        userArgs,
        "a user bwrap call (including user args that resemble a daemon path) passes through untouched",
      );
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
}

check("managedNodeBuildForArch maps WSL architectures and rejects others", () => {
  const x64 = managedNodeBuildForArch("x86_64");
  assert.equal(x64.target, "linux-x64");
  assert.match(x64.sha256, /^[0-9a-f]{64}$/);
  const arm = managedNodeBuildForArch("aarch64");
  assert.equal(arm.target, "linux-arm64");
  const musl = managedNodeBuildForArch("x86_64", "musl");
  assert.equal(musl.target, "linux-x64-musl");
  const upstream = BOOTSTRAP_RELEASES[0].builds.find((build) => build.target === "linux-x64-musl")?.artifact;
  assert.equal(musl.sha256, upstream?.sha256);
  assert.equal(musl.version, MANAGED_NODE_VERSION);
  assert.throws(() => managedNodeBuildForArch("aarch64", "musl"), /no managed Node build.*musl/u);
  assert.throws(() => managedNodeBuildForArch("i686"), /no managed Node build/u);
});

check("the execution-host example names the official bundle dependency without inserting rows", () => {
  const path = join(ROOT, "examples", "exec-host-wsl.cordis.patch.yml");
  const text = readFileSync(path, "utf8");
  assert.match(text, /The plugin bundle mounts only the WSL-specific experimental rows/u);
  assert.match(text, /Enable the official `@deepseek-ai\/dsh-client-ui-exec-host` bundle/u);
  assert.doesNotMatch(text, /^- insert:/mu, "example is explanatory and never duplicates the official rows");
});

check("managed Node installer scripts pin the upstream archive and cache path", () => {
  const build = managedNodeBuildForArch("x86_64");
  const download = managedNodeDownloadScript(build, "https://nodejs.org/dist/");
  assert.match(download, new RegExp(`/v${build.version}/node-v${build.version}-${build.target}\\.tar\\.gz`, "u"));
  assert.match(download, new RegExp(build.sha256, "u"));
  assert.match(download, /dir="\$dsh_owned_cache"/u);
  assert.match(download, /\.cache dsh-wsl environment node/u);
  assert.match(download, /sha256sum/u);
  assert.match(download, /tar -xzf/u);
  assert.match(download, /mktemp -d/u);
  assert.match(download, /trap 'rm -rf "\$stage_root"' EXIT/u);
  assert.match(download, /mv -T "\$stage" "\$dir"/u);
  assert.match(download, /npm-cli\.js/u);
  assert.match(download, /python3/u, "minimal distros without tar fall back to python3 tarfile");
  assert.match(download, /DSH_TAR_PY/u);
  assert.doesNotMatch(download, /libstdc\+\+/u, "glibc archives do not mention the musl C++ runtime");
  const muslScript = managedNodeUploadScript(managedNodeBuildForArch("x86_64", "musl"));
  assert.match(muslScript, /libstdc\+\+/u, "musl archives explain the missing C++ runtime remedy");
  assert.match(muslScript, /\$stage\/bin\/node" -v >&2/u, "staged Node probe prints the loader failure");
  const upload = managedNodeUploadScript(build);
  assert.match(upload, /cat > "\$tmp"/u);
  assert.match(upload, /DSH_TAR_PY/u);
  assert.match(managedNodeDownloadScript(managedNodeBuildForArch("x86_64", "musl"), "https://nodejs.org/dist/"), /node-v24\.22\.3-linux-x64-musl\.tar\.gz|linux-x64-musl\.tar\.gz/u);
  assert.throws(() => managedNodeDownloadScript({ ...build, sha256: "bad" }, "https://x"), RangeError);
});

check("installManagedNode prefers the distro download and falls back to a verified upload", async () => {
  const payload = Buffer.from("archive-bytes");
  const digest = createHash("sha256").update(payload).digest("hex");
  const build = { target: "linux-x64", sha256: digest, version: "9.9.9" };
  const distroPath = "/home/u/.cache/dsh-wsl/environment/node/9.9.9/bin/node";

  const downloaded = await installManagedNode({
    distro: "ubuntu",
    arch: "x86_64",
    build,
    runShell: async (script) => {
      assert.match(script, /node-v9\.9\.9-linux-x64\.tar\.gz/u);
      return `${distroPath}\n`;
    },
    fetchBytes: async () => { throw new Error("must not fetch when the distro installs"); },
  });
  assert.equal(downloaded, distroPath);

  let uploadScript = "";
  const uploaded = await installManagedNode({
    distro: "ubuntu",
    arch: "x86_64",
    build,
    runShell: async (script) => {
      assert.match(script, /node-v9\.9\.9-linux-x64\.tar\.gz/u);
      throw new Error("curl: not found");
    },
    fetchBytes: async (url) => {
      assert.match(url, /\/v9\.9\.9\/node-v9\.9\.9-linux-x64\.tar\.gz/u);
      return payload;
    },
    copyArchive: async (script, bytes) => {
      uploadScript = script;
      assert.deepEqual(bytes, payload);
      return `${distroPath}\n`;
    },
  });
  assert.equal(uploaded, distroPath);
  assert.match(uploadScript, new RegExp(digest, "u"));
  assert.match(uploadScript, /tar -xzf/u);
});

check("installManagedNode rejects a host archive whose digest differs", async () => {
  const build = { target: "linux-x64", sha256: "a".repeat(64), version: "9.9.9" };
  await assert.rejects(
    () => installManagedNode({
      distro: "ubuntu",
      arch: "x86_64",
      build,
      runShell: async (script) => {
        assert.match(script, /node-v9\.9\.9-linux-x64\.tar\.gz/u);
        throw new Error("curl: not found");
      },
      fetchBytes: async () => Buffer.from("not-the-archive"),
      copyArchive: async () => { throw new Error("must not upload a mismatched archive"); },
    }),
    /does not match/u,
  );
});

check("installManagedNode detects musl libc and selects the pinned linux-x64-musl archive", async () => {
  const musl = managedNodeBuildForArch("x86_64", "musl");
  /** @type {string[]} */
  const probeScripts = [];
  /** @type {string[]} */
  const urls = [];
  await assert.rejects(
    installManagedNode({
      distro: "alpine-bt",
      runShell: async (/** @type {string} */ script) => {
        if (script.includes("uname -m")) {
          probeScripts.push(script);
          return "x86_64\nmusl\n";
        }
        throw new Error("curl: not found");
      },
      fetchBytes: async (/** @type {string} */ url) => {
        urls.push(url);
        return Buffer.from("not-the-real-archive");
      },
      copyArchive: async () => {
        throw new Error("must not upload a mismatched archive");
      },
    }),
    new RegExp(`could not install managed Node ${musl.version} \\(linux-x64-musl\\)[\\s\\S]*does not match ${musl.sha256}`, "u"),
  );
  assert.match(probeScripts[0] ?? "", /uname -m[\s\S]*ld-musl/u, "one probe detects architecture and musl libc");
  assert.equal(urls[0], `https://nodejs.org/dist/v${musl.version}/node-v${musl.version}-linux-x64-musl.tar.gz`);
});

check("installManagedNode honors explicit arch/libc overrides without probing", async () => {
  const musl = managedNodeBuildForArch("x86_64", "musl");
  let probes = 0;
  /** @type {string[]} */
  const urls = [];
  await assert.rejects(
    installManagedNode({
      distro: "alpine-bt",
      arch: "x86_64",
      libc: "musl",
      runShell: async () => {
        probes += 1;
        throw new Error("curl: not found");
      },
      fetchBytes: async (/** @type {string} */ url) => {
        urls.push(url);
        return Buffer.from("not-the-real-archive");
      },
      copyArchive: async () => {
        throw new Error("must not upload a mismatched archive");
      },
    }),
    new RegExp(`linux-x64-musl[\\s\\S]*does not match ${musl.sha256}`, "u"),
  );
  assert.equal(probes, 1, "explicit arch/libc skip the platform probe and only try the distro download");
  assert.equal(urls[0], `https://nodejs.org/dist/v${musl.version}/node-v${musl.version}-linux-x64-musl.tar.gz`);
});

check("ensureDistroNode keeps a compatible system Node and bootstraps only on failure", async () => {
  resetDistroNodeCacheForTests();
  /** @type {string[][]} */
  const seen = [];
  const run = async (/** @type {string[]} */ argv) => {
    seen.push(argv);
    return "v24.22.3";
  };
  assert.equal(await ensureDistroNode({ distro: "ubuntu", nodePath: "node", run }), "node");
  assert.equal(seen.length, 1, "a compatible system Node is not bootstrapped");

  resetDistroNodeCacheForTests();
  let installCalls = 0;
  const fallbackRun = async (/** @type {string[]} */ argv) => {
    if (argv.includes("/managed/node")) return "v24.22.3";
    throw new Error("node: not found");
  };
  const managed = await ensureDistroNode({
    distro: "ubuntu",
    nodePath: "node",
    run: fallbackRun,
    install: async () => {
      installCalls += 1;
      return "/managed/node";
    },
  });
  assert.equal(managed, "/managed/node");
  assert.equal(installCalls, 1);

  resetDistroNodeCacheForTests();
  await assert.rejects(
    () => ensureDistroNode({
      distro: "ubuntu",
      nodePath: "node",
      bootstrap: false,
      run: async () => { throw new Error("missing"); },
    }),
    /Node .* is required|probing it failed/u,
  );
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
    const bannerlessSrc = join(dir, "bannerless.js");
    const daemonBanner = '// dsh-exec-host-daemon {"version":"test","protocol":{"major":1,"minor":0},"capabilities":[],"node":">=24.22.3"}\n';
    writeFileSync(daemonSrc, `${daemonBanner}console.log('daemon');\n`);
    writeFileSync(bannerlessSrc, "console.log('daemon');\n");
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
        '  if (!existsSync(emptyMarker)) process.stdout.write("/home/tester/.cache/dsh-wsl/environment/p1/ok/daemon-1.js");',
        '  process.exit(0);',
        '});',
      ].join("\n"),
    );

    await assert.rejects(
      stageEnvironmentDaemon({ distro: "ubuntu", wslPath: fakeWsl, daemonPath: bannerlessSrc }),
      /no valid protocol banner/u,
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
    assert.equal(first, "/home/tester/.cache/dsh-wsl/environment/p1/ok/daemon-1.js");
    assert.equal(second, first);
    const lines = readFileSync(stateFile, "utf8").trim().split("\n").filter(Boolean);
    assert.equal(lines.length, 3, "only the first succeeding stage hits wsl.exe; the second uses cache");

    // Direct injectable seam bypasses caching cleanly.
    await assert.rejects(
      stageEnvironmentDaemon({
        distro: "debian",
        readSource: async () => Buffer.from("x"),
        copy: async () => " /opt/d/daemon.js \n",
      }),
      /no valid protocol banner/u,
    );
    const custom = await stageEnvironmentDaemon({
      distro: "debian",
      readSource: async () => Buffer.from('// dsh-exec-host-daemon {"protocol":{"major":1,"minor":0}}\n'),
      copy: async () => " /opt/d/daemon-1.js \n",
    });
    assert.equal(custom, "/opt/d/daemon-1.js");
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
      /incompatible with @deepseek-ai\/dsh-exec-host\/daemon\.js/,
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

check("resolveDistroRipgrep verifies rg >= 14, caches only compatible discovery, and validates explicit paths", async () => {
  resetDistroRipgrepCacheForTests();
  /** @type {string[][]} */
  const seen = [];
  assert.equal(
    await resolveDistroRipgrep({
      distro: "ubuntu",
      ripgrepPath: " /opt/bin/rg ",
      run: async (argv) => {
        seen.push(argv);
        return "/opt/bin/rg\nripgrep 14.1.1\n";
      },
    }),
    "/opt/bin/rg",
  );
  assert.equal(seen[0]?.at(-1), "/opt/bin/rg", "explicit path is verified inside the distro");
  await assert.rejects(
    resolveDistroRipgrep({ distro: "ubuntu", ripgrepPath: "/opt/bin/rg", run: async () => "/opt/bin/rg\nripgrep 13.0.0\n" }),
    /configured ripgrep path/u,
  );
  await assert.rejects(
    resolveDistroRipgrep({ distro: "ubuntu", ripgrepPath: "/opt/bin/rg", run: async () => "" }),
    /configured ripgrep path/u,
  );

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
        'process.stdout.write((process.env.FAKE_RG_PATH ?? "") + "\\n" + (process.env.FAKE_RG_VER ?? "") + "\\n");',
      ].join("\n"),
    );

    process.env.FAKE_RG_FAIL = "1";
    assert.equal(await resolveDistroRipgrep({ distro: "ubuntu", wslPath: fakeWsl }), undefined);

    process.env.FAKE_RG_FAIL = "0";
    process.env.FAKE_RG_PATH = "";
    delete process.env.FAKE_RG_VER;
    assert.equal(await resolveDistroRipgrep({ distro: "ubuntu", wslPath: fakeWsl }), undefined);

    process.env.FAKE_RG_PATH = "/usr/bin/rg";
    process.env.FAKE_RG_VER = "ripgrep 13.5.0";
    assert.equal(await resolveDistroRipgrep({ distro: "ubuntu", wslPath: fakeWsl }), undefined, "an outdated rg is rejected");

    process.env.FAKE_RG_VER = "ripgrep 14.1.1";
    assert.equal(await resolveDistroRipgrep({ distro: "ubuntu", wslPath: fakeWsl }), "/usr/bin/rg");
    assert.equal(await resolveDistroRipgrep({ distro: "ubuntu", wslPath: fakeWsl }), "/usr/bin/rg");
    const hits = readFileSync(countFile, "utf8").trim().split("\n").filter(Boolean).length;
    assert.equal(hits, 4, "only positive ripgrep discovery is cached; failures and old versions re-probe");
  } finally {
    delete process.env.FAKE_RG_FAIL;
    delete process.env.FAKE_RG_PATH;
    delete process.env.FAKE_RG_VER;
    resetDistroRipgrepCacheForTests();
    rmSync(dir, { recursive: true, force: true });
  }
});

check("isSupportedRipgrepVersion accepts ripgrep 14+ and rejects older or unrelated output", () => {
  assert.equal(isSupportedRipgrepVersion("ripgrep 14.0.0\nfeatures: +pcre2"), true);
  assert.equal(isSupportedRipgrepVersion("ripgrep 15.1.0"), true);
  assert.equal(isSupportedRipgrepVersion("ripgrep 13.0.0"), false);
  assert.equal(isSupportedRipgrepVersion("rg 14.0.0"), false);
  assert.equal(isSupportedRipgrepVersion(""), false);
  assert.equal(RIPGREP_TARBALL_MAX_BYTES, 64 * 1024 * 1024);
});

check("managedRipgrepBuildForArch maps pinned npm packages and rejects unknown architectures", () => {
  const x64 = managedRipgrepBuildForArch("x86_64");
  assert.equal(x64.version, MANAGED_RIPGREP_VERSION);
  assert.equal(x64.target, "linux-x64");
  assert.equal(x64.package, "@vscode/ripgrep-linux-x64");
  assert.equal(x64.member, "package/bin/rg");
  assert.match(x64.integrity, /^sha512-/u);
  assert.match(x64.executableSha256, /^[0-9a-f]{64}$/u);
  const upstream = BOOTSTRAP_RELEASES[1].builds.find((build) => build.target === "linux-x64")?.artifact;
  assert.equal(x64.integrity, upstream?.integrity);
  assert.equal(x64.executableSha256, upstream?.executableSha256);
  assert.equal(managedRipgrepBuildForArch("aarch64").package, "@vscode/ripgrep-linux-arm64");
  assert.equal(managedRipgrepBuildForArch("riscv64").target, "linux-riscv64");
  assert.equal(managedRipgrepBuildForArch("s390x").target, "linux-s390x");
  assert.equal(managedRipgrepBuildForArch("i686").target, "linux-ia32");
  assert.throws(() => managedRipgrepBuildForArch("loongarch64"), /no managed ripgrep build/u);
  assert.throws(() => managedRipgrepBuildForArch(""), /no managed ripgrep build/u);
});

check("managed ripgrep scripts pin the registry tarball, cached executable, and both digests", () => {
  const build = managedRipgrepBuildForArch("x86_64");
  assert.equal(
    managedRipgrepDownloadUrl(build),
    "https://registry.npmjs.org/@vscode/ripgrep-linux-x64/-/ripgrep-linux-x64-1.18.0.tgz",
  );
  assert.equal(
    managedRipgrepDownloadUrl(build, "https://registry.example.test/npm/"),
    "https://registry.example.test/npm/@vscode/ripgrep-linux-x64/-/ripgrep-linux-x64-1.18.0.tgz",
  );
  const check = managedRipgrepCheckScript(build);
  assert.match(check, /\.cache dsh-wsl environment ripgrep 1\.18\.0 linux-x64/u);
  assert.match(check, /executable\.sha256/u);
  assert.match(check, /--version/u);
  const upload = managedRipgrepUploadScript(build);
  assert.match(upload, /tar -xzf/u);
  assert.match(upload, /sha256sum/u);
  assert.match(upload, /'package\/bin\/rg'/u);
  assert.match(upload, new RegExp(build.executableSha256, "u"));
  assert.match(upload, /executable\.sha256/u);
  assert.match(upload, /mv -T "\$out" "\$dir"/u);
  assert.match(upload, /mktemp -d/u);
  assert.match(upload, /python3/u, "minimal distros without tar fall back to python3 tarfile");
  assert.match(upload, /DSH_RG_PY/u);
  assert.throws(() => managedRipgrepUploadScript({ ...build, executableSha256: "bad" }), RangeError);
  assert.throws(() => managedRipgrepCheckScript({ ...build, member: "../rg" }), RangeError);
  assert.throws(() => managedRipgrepDownloadUrl({ ...build, package: "bad name" }), RangeError);
});

check("installManagedRipgrep verifies tar SRI, publishes once, and reuses the distro cache", async () => {
  resetDistroRipgrepCacheForTests();
  const payload = Buffer.from("ripgrep-tarball-bytes");
  const build = {
    version: "1.18.0",
    target: "linux-x64",
    package: "@vscode/ripgrep-linux-x64",
    integrity: `sha512-${createHash("sha512").update(payload).digest("base64")}`,
    member: "package/bin/rg",
    executableSha256: createHash("sha256").update("rg-binary").digest("hex"),
  };
  const managedPath = "/home/u/.cache/dsh-wsl/environment/ripgrep/1.18.0/linux-x64/rg";
  /** @type {string[]} */
  const urls = [];
  /** @type {Array<{ script: string, bytes: Buffer }>} */
  const uploads = [];
  let checks = 0;
  let cached = "";
  const fetchBytes = async (/** @type {string} */ url) => {
    urls.push(url);
    return payload;
  };
  const copyArchive = async (/** @type {string} */ script, /** @type {Buffer} */ bytes) => {
    uploads.push({ script, bytes });
    cached = managedPath;
    return managedPath;
  };
  const runShell = async (/** @type {string} */ script) => {
    if (script === "uname -m") return "x86_64\n";
    checks += 1;
    return cached;
  };
  const first = await installManagedRipgrep({ distro: "ubuntu", build, runShell, copyArchive, fetchBytes });
  assert.equal(first, managedPath);
  assert.equal(urls.length, 1);
  assert.equal(urls[0], "https://registry.npmjs.org/@vscode/ripgrep-linux-x64/-/ripgrep-linux-x64-1.18.0.tgz");
  assert.equal(uploads.length, 1);
  assert.equal(uploads[0]?.bytes, payload);
  assert.equal(uploads[0]?.script, managedRipgrepUploadScript(build));

  const second = await installManagedRipgrep({ distro: "ubuntu", build, runShell, copyArchive, fetchBytes });
  assert.equal(second, managedPath);
  assert.equal(checks, 2, "the second install checks the distro cache first");
  assert.equal(urls.length, 1, "a cached distro install needs no download");
  assert.equal(uploads.length, 1);

  resetDistroRipgrepCacheForTests();
  await assert.rejects(
    installManagedRipgrep({
      distro: "ubuntu",
      build,
      runShell: async (script) => (script === "uname -m" ? "x86_64\n" : ""),
      copyArchive,
      fetchBytes: async () => Buffer.from("tampered"),
    }),
    /integrity mismatch/u,
  );

  resetDistroRipgrepCacheForTests();
  cached = managedPath;
  let prefetched = 0;
  assert.equal(
    await installManagedRipgrep({
      distro: "ubuntu",
      build,
      runShell: async () => cached,
      copyArchive,
      fetchBytes: async () => {
        prefetched += 1;
        return payload;
      },
    }),
    managedPath,
  );
  assert.equal(prefetched, 0, "a pre-populated verified cache skips fetch and upload");

  resetDistroRipgrepCacheForTests();
  /** @type {string[]} */
  const customUrls = [];
  await assert.rejects(
    installManagedRipgrep({
      distro: "ubuntu",
      source: "https://registry.example.test/",
      runShell: async (script) => (script === "uname -m" ? "aarch64\n" : ""),
      copyArchive,
      fetchBytes: async (url) => {
        customUrls.push(url);
        throw new Error("offline");
      },
    }),
    /could not download managed ripgrep 1\.18\.0 \(linux-arm64\)/u,
  );
  assert.equal(
    customUrls[0],
    "https://registry.example.test/@vscode/ripgrep-linux-arm64/-/ripgrep-linux-arm64-1.18.0.tgz",
  );

  resetDistroRipgrepCacheForTests();
  await assert.rejects(
    installManagedRipgrep({
      distro: "ubuntu",
      build,
      runShell: async (script) => (script === "uname -m" ? "x86_64\n" : ""),
      copyArchive: async () => {
        throw new Error("sha256sum is required");
      },
      fetchBytes,
    }),
    /could not install managed ripgrep 1\.18\.0 \(linux-x64\) in distro "ubuntu": sha256sum is required/u,
  );
});

check("ensureDistroRipgrep verifies system rg, bootstraps when missing, and honors bootstrap:false", async () => {
  resetDistroRipgrepCacheForTests();
  const managedPath = "/home/u/.cache/dsh-wsl/environment/ripgrep/1.18.0/linux-x64/rg";
  let installs = 0;
  const install = async () => {
    installs += 1;
    return managedPath;
  };
  const goodRun = async () => "/usr/bin/rg\nripgrep 14.1.1\n";
  assert.equal(await ensureDistroRipgrep({ distro: "ubuntu", run: goodRun, install }), "/usr/bin/rg");
  assert.equal(installs, 0, "compatible system rg needs no install");

  const noRun = async () => "";
  assert.equal(await ensureDistroRipgrep({ distro: "ubuntu", run: noRun, install }), managedPath);
  assert.equal(installs, 1, "missing rg triggers the pinned install");

  assert.equal(await ensureDistroRipgrep({ distro: "ubuntu", run: noRun, bootstrap: false, install }), undefined);
  assert.equal(installs, 1, "bootstrap:false leaves missing rg unresolved");

  const oldRun = async () => "/usr/bin/rg\nripgrep 13.0.0\n";
  assert.equal(await ensureDistroRipgrep({ distro: "ubuntu", run: oldRun, install }), managedPath);
  assert.equal(installs, 2, "an outdated system rg is replaced by the pinned install");

  await assert.rejects(
    ensureDistroRipgrep({
      distro: "ubuntu",
      run: noRun,
      install: async () => {
        throw new Error("registry unavailable");
      },
    }),
    /managed ripgrep bootstrap failed: registry unavailable/u,
  );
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
    interopVisibility: "masked",
    networkIsolation: "none",
    writableRoots: ["/home/andy/.cache"],
    readonlySubpaths: ["/home/andy/proj/.git/hooks"],
    socketMasks: ["/run/user/1000/bus"],
    maskInterop: true,
    denyMasks: { dirs: ["/home/andy/.ssh"], files: ["/home/andy/.netrc"] },
    nodePath: "/usr/bin/node",
    killGraceMs: DEFAULT_KILL_GRACE_MS,
    token: () => "tok123",
    ensureNode: async () => "/usr/bin/node",
    stageDaemon: async () => "/home/andy/.cache/dsh-wsl/environment/p1/aa/daemon-1.js",
    resolveRipgrep: async () => "/usr/bin/rg",
    checkBwrap: async () => true,
    checkWorkspaceRoot: async () => {},
    probeScope: async () => "ok\n",
    stageBwrapShim: async () => "/home/andy/.cache/dsh-wsl/environment/bwrap-shim/ab",
    spawnProcess: (cmd, args) => {
      spawned.push({ cmd, args });
      lastChild = new FakeChild();
      return asSpawned(lastChild);
    },
    stopScope: (entry) => stopped.push(entry),
  });

  const channel = await confinedScoped.open({ signal: new AbortController().signal, killGraceMs: 25, progress: testProgress });
  assert.equal(channel.security.kind, "authenticated-transport");
  assert.equal(spawned[0]?.cmd, "wsl.exe");
  const argv = [...(spawned[0]?.args ?? [])];
  assert.deepEqual(argv.slice(0, 5), ["-d", "ubuntu", "--cd", "/home/andy/proj", "--exec"]);
  assert.equal(argv.includes("--property=MemoryHigh=2G"), true);
  assert.equal(argv.includes("--property=TasksMax=128"), true);
  assert.equal(argv.includes("--unshare-net"), true);
  assert.equal(argv.includes("--unshare-pid"), false, "session scope owns PID cleanup");
  assert.equal(argv.includes("--tmpfs"), true);
  const pathScript = argv.findIndex((arg) => arg.includes('PATH="$1:$PATH"'));
  assert.ok(pathScript >= 0, "the scoped daemon starts through a PATH-prefixing shell");
  assert.equal(argv[pathScript + 2], "/home/andy/.cache/dsh-wsl/environment/bwrap-shim/ab");
  assert.deepEqual(argv.slice(pathScript + 3, pathScript + 6), ["/usr/bin/node", "/home/andy/.cache/dsh-wsl/environment/p1/aa/daemon-1.js", "serve"]);
  const hookIdx = argv.indexOf("/home/andy/proj/.git/hooks");
  assert.deepEqual(argv.slice(hookIdx - 1, hookIdx + 2), ["--ro-bind", "/home/andy/proj/.git/hooks", "/home/andy/proj/.git/hooks"]);
  assert.deepEqual(argv.slice(-6), ["/usr/bin/node", "/home/andy/.cache/dsh-wsl/environment/p1/aa/daemon-1.js", "serve", "--stdio", "--ripgrep", "/usr/bin/rg"]);

  lastChild?.stderr.write("oops on stderr\n");
  // close() ends stdin and waits graceMs before escalating; a child closing
  // within grace is never sent SIGTERM and does not needlessly stop the scope.
  channel.close();
  channel.close(); // idempotent
  assert.deepEqual(lastChild?.signals, []);
  assert.equal(stopped.length, 0);
  lastChild?.emit("exit", 143, null);
  lastChild?.emit("close", 143, null);
  const endedErr = await channel.ended;
  assert.match(endedErr.message, /exited with code 143: oops on stderr/);
  assert.deepEqual(lastChild?.signals, [], "no SIGTERM after graceful close within grace");

  // Short-grace escalation + huge graceMs clamping without overflow.
  /** @type {FakeChild[]} */
  const shortChildren = [];
  const shortTransport = createWslEnvironmentTransport({
    distro: "ubuntu",
    sandbox: false,
    sessionSandbox: true,
    killGraceMs: 10,
    ensureNode: async () => "node",
    stageDaemon: async () => "/d/daemon-1.js",
    resolveRipgrep: async () => undefined,
    probeScope: async () => "ok\n",
    stageBwrapShim: async () => "/shim",
    spawnProcess: () => {
      const child = new FakeChild();
      shortChildren.push(child);
      return asSpawned(child);
    },
    stopScope: (entry) => stopped.push(entry),
  });
  const shortCh = await shortTransport.open({ signal: new AbortController().signal, killGraceMs: 25, progress: testProgress });
  shortCh.close();
  assert.deepEqual(shortChildren[0]?.signals ?? [], [], "SIGTERM waits for graceMs");
  await new Promise((r) => setTimeout(r, 140));
  assert.deepEqual(shortChildren[0]?.signals ?? [], ["SIGTERM"], "graceMs expires into SIGTERM escalation");
  await new Promise((r) => setTimeout(r, 120));
  assert.deepEqual(shortChildren[0]?.signals ?? [], ["SIGTERM", "SIGKILL"], "killGraceMs escalates to SIGKILL when SIGTERM is ignored");
  shortChildren[0]?.emit("close", null, "SIGKILL");

  const hugeCh = await shortTransport.open({ signal: new AbortController().signal, killGraceMs: 3_000_000_000, progress: testProgress });
  hugeCh.close();
  shortChildren[1]?.emit("close", 0, null);

  // Auto fallback to per-command bwrap when scope probe fails.
  spawned.length = 0;
  const fallback = createWslEnvironmentTransport({
    distro: "ubuntu",
    sessionSandbox: "auto",
    resolveHome: async () => "/home/andy",
    ensureNode: async () => "node",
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
  const ch2 = await fallback.open({ signal: new AbortController().signal, killGraceMs: 100, progress: testProgress });
  const args2 = [...(spawned[0]?.args ?? [])];
  assert.equal(args2.includes("systemd-run"), false);
  assert.equal(args2.includes("--unshare-pid"), true, "per-command fallback adds --unshare-pid");
  assert.equal(args2.some((arg) => arg.includes('PATH="$1:$PATH"')), false, "without a persistent scope the per-command runner keeps its PID namespace");
  ch2.close();

  // Strict sessionSandbox: true fails closed when scope probe fails.
  const strictScope = createWslEnvironmentTransport({
    distro: "ubuntu",
    sessionSandbox: true,
    resolveHome: async () => "/home/andy",
    ensureNode: async () => "node",
    stageDaemon: async () => "/d/daemon.js",
    checkBwrap: async () => true,
    checkWorkspaceRoot: async () => {},
    probeScope: async () => "no-linger\n",
  });
  await assert.rejects(
    strictScope.open({ signal: new AbortController().signal, killGraceMs: 100, progress: testProgress }),
    /loginctl enable-linger/,
  );

  // Missing/unusable bwrap fails closed.
  const noBwrap = createWslEnvironmentTransport({
    distro: "ubuntu",
    ensureNode: async () => "node",
    stageDaemon: async () => "/d/daemon.js",
    checkBwrap: async () => false,
  });
  await assert.rejects(
    noBwrap.open({ signal: new AbortController().signal, killGraceMs: 100, progress: testProgress }),
    /bootstrap\.sh ubuntu/,
  );

  // danger-full-access skips bwrap completely.
  spawned.length = 0;
  const openEnv = createWslEnvironmentTransport({
    distro: "ubuntu",
    sandboxMode: "danger-full-access",
    sessionSandbox: false,
    ensureNode: async () => "node",
    stageDaemon: async () => "/d/daemon.js",
    resolveRipgrep: async () => undefined,
    spawnProcess: (cmd, args) => {
      spawned.push({ cmd, args });
      return asSpawned(new FakeChild());
    },
  });
  const ch3 = await openEnv.open({ signal: new AbortController().signal, killGraceMs: 100, progress: testProgress });
  assert.equal(spawned[0]?.args.includes("bwrap"), false);
  ch3.close();

  // A per-distro override replaces the shared list verbatim, and an explicit
  // empty list binds nothing extra — the same rule the policy rows use.
  spawned.length = 0;
  const scoped = createWslEnvironmentTransport({
    distro: "ubuntu",
    cwd: "\\\\wsl.localhost\\ubuntu\\home\\andy\\proj",
    resolveHome: async () => "/home/andy",
    ensureNode: async () => "node",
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
  const scopedCh = await scoped.open({ signal: new AbortController().signal, killGraceMs: 100, progress: testProgress });
  const scopedArgs = [...(spawned[0]?.args ?? [])];
  assert.ok(scopedArgs.join(" ").includes("--bind /home/andy/.npm /home/andy/.npm"), "ubuntu binds its own list");
  assert.equal(scopedArgs.join(" ").includes("--bind /home/andy/.cache"), false, "the shared list does not apply too");
  scopedCh.close();

  spawned.length = 0;
  const bare = createWslEnvironmentTransport({
    distro: "Debian",
    resolveHome: async () => "/home/andy",
    ensureNode: async () => "node",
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
  const bareCh = await bare.open({ signal: new AbortController().signal, killGraceMs: 100, progress: testProgress });
  assert.equal([...(spawned[0]?.args ?? [])].join(" ").includes("--bind /home/andy/.cache"), false, "an empty override binds nothing");
  bareCh.close();

  // Pre-aborted signal rejects immediately before spawning.
  const aborted = new AbortController();
  aborted.abort(new Error("cancelled early"));
  await assert.rejects(
    openEnv.open({ signal: aborted.signal, killGraceMs: 100, progress: testProgress }),
    /cancelled early/,
  );
});

check("the transport resolves, checks and de-nests writable roots and keeps its own cache read-only", async () => {
  /** @type {string[]} */
  const checked = [];
  /** @type {Array<{ cmd: string, args: readonly string[] }>} */
  const spawned = [];
  const base = {
    distro: "ubuntu",
    wslPath: "wsl.exe",
    cwd: "\\\\wsl.localhost\\ubuntu\\home\\andy\\proj",
    workspaceRoot: "\\\\wsl.localhost\\ubuntu\\home\\andy\\proj",
    sandbox: true,
    sandboxMode: /** @type {const} */ ("workspace-write"),
    sessionSandbox: false,
    ensureNode: async () => "node",
    stageDaemon: async () => "/home/andy/.cache/dsh-wsl/environment/p1/aa/daemon-1.js",
    resolveRipgrep: async () => undefined,
    checkBwrap: async () => true,
    resolveHome: async () => "/home/andy",
    probeScope: async () => "no-systemd\n",
    checkWorkspaceRoot: async (/** @type {string} */ root) => { checked.push(root); },
    spawnProcess: (/** @type {string} */ cmd, /** @type {readonly string[]} */ args) => {
      spawned.push({ cmd, args });
      return asSpawned(new FakeChild());
    },
  };
  const opened = createWslEnvironmentTransport({
    ...base,
    writableRoots: ["~", "~/.npm", "/opt/toolchain", "/home/andy/proj/sub"],
    readonlySubpaths: ["/opt/toolchain/locked"],
  });
  const channel = await opened.open({ signal: new AbortController().signal, killGraceMs: 100, progress: testProgress });
  channel.close();
  const argv = [...(spawned[0]?.args ?? [])];
  const text = argv.join(" ");
  // `~` is expanded, nested and workspace-internal grants are dropped, and
  // every root that will be bound — the workspace included — is checked.
  assert.deepEqual(checked, ["/home/andy/proj", "/home/andy", "/opt/toolchain"]);
  assert.ok(text.includes("--bind /home/andy /home/andy"), "the expanded home is bound");
  assert.equal(text.includes("--bind ~/"), false, "no raw `~` reaches bwrap");
  assert.equal(text.includes("/home/andy/.npm"), false, "a grant nested inside another is not bound");
  assert.equal(text.includes("/home/andy/proj/sub"), false, "a grant inside the workspace is not bound");
  assert.ok(text.includes("--bind /opt/toolchain /opt/toolchain"));
  // The plugin's own cache lives inside the writable home grant: it is
  // re-bound read-only after the writable binds, so no confined command (and
  // no unconfined single-shot run inside this profile) can swap the daemon,
  // the bwrap shim or a managed runtime for a later command.
  const cacheIdx = argv.indexOf("/home/andy/.cache/dsh-wsl/environment");
  assert.ok(cacheIdx > 0, "the environment cache is re-bound");
  assert.deepEqual(argv.slice(cacheIdx - 1, cacheIdx + 2), ["--ro-bind", "/home/andy/.cache/dsh-wsl/environment", "/home/andy/.cache/dsh-wsl/environment"]);
  assert.ok(cacheIdx > argv.indexOf("/home/andy"), "the read-only bind follows the writable home bind");
  const lockedIdx = argv.indexOf("/opt/toolchain/locked");
  assert.deepEqual(argv.slice(lockedIdx - 1, lockedIdx + 1), ["--ro-bind", "/opt/toolchain/locked"]);
  await assert.rejects(() => createWslEnvironmentTransport({ ...base, readonlySubpaths: ["/etc"] }).open({ signal: new AbortController().signal, killGraceMs: 100, progress: testProgress }), /readonlySubpaths/u);

  // A symlinked or missing grant fails closed before bwrap is invoked.
  spawned.length = 0;
  const refused = createWslEnvironmentTransport({
    ...base,
    writableRoots: ["/opt/toolchain"],
    checkWorkspaceRoot: async (root) => {
      if (root === "/opt/toolchain") throw new Error('Invalid additional writable directory "/opt/toolchain": expected an existing directory');
    },
  });
  await assert.rejects(() => refused.open({ signal: new AbortController().signal, killGraceMs: 100, progress: testProgress }), /opt\/toolchain/u);
  assert.equal(spawned.length, 0, "no daemon was spawned");

  // A workspace outside $HOME: nothing writable covers the cache, so there is
  // nothing to re-bind — the cache is already read-only under `/`.
  spawned.length = 0;
  const outside = createWslEnvironmentTransport({ ...base, writableRoots: ["/opt/toolchain"], readonlySubpaths: [] });
  const outsideChannel = await outside.open({ signal: new AbortController().signal, killGraceMs: 100, progress: testProgress });
  outsideChannel.close();
  // The daemon script path always appears in the argv; what must be absent is
  // a bind whose target is exactly the cache directory.
  assert.equal([...(spawned[0]?.args ?? [])].includes("/home/andy/.cache/dsh-wsl/environment"), false, "no cache bind when no grant covers it");
});

check("the transport expands ~/ writable roots against the Linux home path, not a UNC path", async () => {
  /** @type {string[]} */
  const checked = [];
  /** @type {Array<{ cmd: string, args: readonly string[] }>} */
  const spawned = [];
  const base = {
    distro: "ubuntu",
    cwd: "/home/andy/proj",
    workspaceRoot: "/home/andy/proj",
    sandbox: true,
    sandboxMode: /** @type {const} */ ("workspace-write"),
    sessionSandbox: false,
    writableRoots: ["~/.npm"],
    ensureNode: async () => "node",
    stageDaemon: async () => "/d/daemon.js",
    resolveRipgrep: async () => undefined,
    checkBwrap: async () => true,
    probeScope: async () => "no-systemd\n",
    checkWorkspaceRoot: async (/** @type {string} */ root) => { checked.push(root); },
    spawnProcess: (/** @type {string} */ cmd, /** @type {readonly string[]} */ args) => {
      spawned.push({ cmd, args });
      return asSpawned(new FakeChild());
    },
  };

  // Even if a custom resolveHome returns a UNC path, getHome normalizes it to POSIX.
  const uncHome = createWslEnvironmentTransport({
    ...base,
    resolveHome: async () => "\\\\wsl.localhost\\ubuntu\\home\\andy",
  });
  const uncChannel = await uncHome.open({ signal: new AbortController().signal, killGraceMs: 100, progress: testProgress });
  uncChannel.close();
  assert.deepEqual(checked, ["/home/andy/proj", "/home/andy/.npm"]);
  const uncArgs = [...(spawned[0]?.args ?? [])];
  assert.ok(uncArgs.join(" ").includes("--bind /home/andy/.npm /home/andy/.npm"), "UNC home is normalized before binding ~/.npm");
  assert.equal(uncArgs.join(" ").includes("wsl.localhost"), false, "no UNC prefix reaches bwrap");

  if (process.platform !== "win32") {
    const dir = mkdtempSync(join(tmpdir(), "dsh-env-home-"));
    try {
      const fakeWsl = join(dir, "fake-wsl");
      writeFileSync(
        fakeWsl,
        [
          "#!/usr/bin/env node",
          'if (process.argv.join(" ").includes(\'printf %s "$HOME"\')) { process.stdout.write("/home/andy"); process.exit(0); }',
          "process.exit(1);",
        ].join("\n"),
      );
      chmodSync(fakeWsl, 0o755);
      checked.length = 0;
      spawned.length = 0;
      const defaultHome = createWslEnvironmentTransport({
        ...base,
        wslPath: fakeWsl,
      });
      const defaultChannel = await defaultHome.open({ signal: new AbortController().signal, killGraceMs: 100, progress: testProgress });
      defaultChannel.close();
      assert.deepEqual(checked, ["/home/andy/proj", "/home/andy/.npm"]);
      const defaultArgs = [...(spawned[0]?.args ?? [])];
      assert.ok(defaultArgs.join(" ").includes("--bind /home/andy/.npm /home/andy/.npm"), "default home probe binds /home/andy/.npm");
      assert.equal(defaultArgs.join(" ").includes("wsl.localhost"), false, "default home probe does not prepend wsl.localhost");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }
});

check("environment-wsl refuses Windows-backed configured cwd and workspaceRoot", () => {
  assert.throws(() => createWslEnvironmentTransport({ distro: "ubuntu", cwd: "C:\\Users\\u\\proj" }), /Windows path/u);
  assert.throws(() => createWslEnvironmentTransport({ distro: "ubuntu", workspaceRoot: "/mnt/d/proj" }), /WSL-native/u);
  assert.throws(() => createWslEnvironmentTransport({
    distro: "ubuntu",
    cwd: "\\\\wsl.localhost\\Debian\\home\\u\\proj",
  }), /belongs to distro/u);
  assert.equal(typeof createWslEnvironmentTransport({
    distro: "ubuntu",
    cwd: "\\\\wsl.localhost\\ubuntu\\home\\u\\proj",
  }).open, "function");
});

check("the transport launches the managed Node path resolved by ensureNode", async () => {
  /** @type {string[]} */
  let argv = [];
  const transport = createWslEnvironmentTransport({
    distro: "ubuntu",
    wslPath: "wsl.exe",
    sandbox: false,
    sessionSandbox: false,
    nodePath: "node",
    ensureNode: async () => "/home/u/.cache/dsh-wsl/environment/node/24.22.3/bin/node",
    stageDaemon: async () => "/home/u/.cache/dsh-wsl/environment/p1/aa/daemon-1.js",
    resolveRipgrep: async () => undefined,
    spawnProcess: (_cmd, args) => {
      argv = [...args];
      return asSpawned(new FakeChild());
    },
  });
  const channel = await transport.open({ signal: new AbortController().signal, killGraceMs: 25, progress: testProgress });
  channel.close();
  assert.ok(
    argv.includes("/home/u/.cache/dsh-wsl/environment/node/24.22.3/bin/node"),
    "the daemon launches the managed binary, not the bare `node` name",
  );
});

check("environment-wsl plugin registers confined handles, tracks watch status, and cleans up", async () => {
  assert.equal(environmentWslPlugin.name, "environment-wsl");
  assert.throws(
    () => environmentWslPlugin.apply(/** @type {any} */ (new Context()), environmentWslPlugin.Config({ distro: "" })),
    /distro/,
  );

  const ctx = new Context();
  ctx.plugin(ExecHostRegistry);
  await new Promise((r) => setTimeout(r, 20));
  ctx.plugin(environmentWslPlugin, { distro: "ubuntu" });
  await new Promise((r) => setTimeout(r, 20));

  const listed = ctx.execHosts.list();
  assert.equal(listed.length, 1);
  assert.equal(listed[0]?.displayName, "ubuntu");
  assert.equal(String(listed[0]?.handle), "wsl-ubuntu");

  const snapConfined = environmentSnapshot({ get: (key) => key === "execHosts" ? ctx.execHosts : undefined });
  assert.deepEqual(snapConfined.confinedHandles, ["wsl-ubuntu"]);
  assert.deepEqual(snapConfined.unconfinedHandles, []);
  /** @type {{ checks: Array<{ id: string, status: string, detail?: string }>, summary: Record<string, number> }} */
  const okSeed = { checks: [], summary: {} };
  const okReport = mergeEnvironmentReport(okSeed, snapConfined);
  assert.equal(okReport.checks[0]?.id, "environment.confined");
  assert.equal(okReport.checks[0]?.status, "ok");
  assert.match(String(okReport.checks[0]?.detail), /\/dev\/kvm/u);
  assert.match(String(okReport.checks[0]?.detail), /NoNewPrivs/u);
  assert.match(String(okReport.checks[0]?.detail), /Settings > WSL Environment/u);

  // Coexistence with an unconfined handle switches watch back to warning.
  const extraUnregister = ctx.execHosts.register(
    { handle: ctx.execHosts.handle("local"), displayName: "Local" },
    { open: async () => { throw new Error("unused"); } },
  );
  const snapMixed = environmentSnapshot({ get: (key) => key === "execHosts" ? ctx.execHosts : undefined });
  /** @type {{ checks: Array<{ id: string, status: string, detail?: string }>, summary: Record<string, number> }} */
  const warnSeed = { checks: [], summary: {} };
  const warnReport = mergeEnvironmentReport(warnSeed, snapMixed);
  assert.equal(warnReport.checks[0]?.id, "environment.unconfined");
  assert.equal(warnReport.checks[0]?.status, "warn");
  assert.match(String(warnReport.checks[0]?.detail), /bypass the bwrap fence/u);
  assert.match(String(warnReport.checks[0]?.detail), /inner bwrap/u);
  extraUnregister();

  await ctx.fiber.dispose();
});

check("environment-wsl-config filters distros, avoids explicit handle collisions, and reconciles changes", async () => {
  assert.deepEqual(filterDiscoveredDistros(["docker-desktop", "Ubuntu", "Ubuntu", "docker-desktop-data", "Debian"], { exclude: [...DEFAULT_EXCLUDED_DISTROS] }), ["Ubuntu", "Debian"]);
  assert.deepEqual(filterDiscoveredDistros(["Ubuntu", "Debian", "Arch"], { include: ["Debian", "Arch"], exclude: ["Arch"] }), ["Debian"]);

  const ctx = new Context();
  ctx.plugin(ExecHostRegistry);
  await new Promise((r) => setTimeout(r, 20));
  // Explicit registration on `wsl-ubuntu` must not be displaced by discovery.
  const explicitDisposer = ctx.execHosts.register(
    { handle: ctx.execHosts.handle("wsl-ubuntu"), displayName: "ubuntu (custom)" },
    { open: async () => { throw new Error("custom"); } },
  );
  const unmarkExplicit = markConfinedWslEnvironment(ctx.execHosts, "wsl-ubuntu");

  let distros = ["docker-desktop", "ubuntu", "debian"];
  const controller = createWslConfigDiscovery({
    execHosts: ctx.execHosts,
    discover: async () => distros,
    exclude: [...DEFAULT_EXCLUDED_DISTROS],
    confined: true,
    createTransport: (distro) => createWslEnvironmentTransport({ distro }),
  });

  await controller.refresh();
  assert.deepEqual(controller.handles(), ["wsl-debian"]);
  assert.deepEqual(
    ctx.execHosts.list().map((entry) => [String(entry.handle), entry.displayName]),
    [["wsl-ubuntu", "ubuntu (custom)"], ["wsl-debian", "debian"]],
  );

  // Add Arch and remove Debian -> handles reconcile cleanly without touching wsl-ubuntu.
  distros = ["ubuntu", "arch"];
  await controller.refresh();
  assert.deepEqual(controller.handles(), ["wsl-arch"]);
  assert.deepEqual(
    ctx.execHosts.list().map((entry) => [String(entry.handle), entry.displayName]),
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
    while (Date.now() < deadline && !ctx.execHosts.list().some((entry) => String(entry.handle) === "wsl-alpine")) {
      await new Promise((r) => setTimeout(r, 20));
    }
    assert.ok(ctx.execHosts.list().some((entry) => String(entry.handle) === "wsl-alpine"));
  } finally {
    await ctx.fiber.dispose();
    rmSync(dir, { recursive: true, force: true });
  }
});

check("environment-wsl-config defaults daemonRuntime to electron on Electron hosts and node otherwise", () => {
  assert.equal(defaultDaemonRuntime({ electron: "44.11.5" }), "electron");
  assert.equal(defaultDaemonRuntime({}), "node");
  assert.equal(defaultDaemonRuntime({ electron: "" }), "node");
  assert.equal(environmentWslConfigPlugin.Config({}).daemonRuntime, "node");
  assert.equal(environmentWslConfigPlugin.Config({}).bootstrapRipgrep, true);
  assert.equal(environmentWslConfigPlugin.Config({}).ripgrepSource, "https://registry.npmjs.org");
  const custom = environmentWslConfigPlugin.Config({ bootstrapRipgrep: false, ripgrepSource: "https://registry.example.test" });
  assert.equal(custom.bootstrapRipgrep, false);
  assert.equal(custom.ripgrepSource, "https://registry.example.test");
});

check("environment-wsl-config activates without execHosts and registers once the service appears", async () => {
  const ctx = new Context();
  const dir = mkdtempSync(join(tmpdir(), "dsh-env-cfg-dormant-"));
  try {
    const fakeWsl = join(dir, "fake-wsl.mjs");
    writeFileSync(fakeWsl, 'process.stdout.write("alpine\\n");\n');
    const fiber = ctx.plugin(environmentWslConfigPlugin, { wslPath: fakeWsl, pollIntervalMs: 50 });
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(ctx.get("execHosts"), undefined);
    assert.equal(fiber.state, 2, "environment-wsl-config stays active without the official Execution Host bundle");
    ctx.plugin(ExecHostRegistry);
    const deadline = Date.now() + 3000;
    while (Date.now() < deadline && !ctx.get("execHosts")?.list().some((entry) => String(entry.handle) === "wsl-alpine")) {
      await new Promise((r) => setTimeout(r, 20));
    }
    assert.ok(ctx.get("execHosts")?.list().some((entry) => String(entry.handle) === "wsl-alpine"), "discovery registers once execHosts appears");
    assert.equal(typeof ctx.get("wslEnvironmentRuntime")?.prepare, "function", "the discovery row exposes runtime preparation for the wizard");
    const confinedPolicy = /** @type {{ confined?: boolean, sandboxMode?: string, wslPath?: string } | undefined} */ (ctx.get("wslEnvironmentPolicy"));
    assert.equal(confinedPolicy?.confined, true);
    assert.equal(confinedPolicy?.sandboxMode, "workspace-write");
    assert.equal(confinedPolicy?.wslPath, fakeWsl);
    const confinedText = policyText({ mode: "danger-full-access", workspaceRoot: "/home/u/repo" }, "/home/u/repo", "/home/u/repo", {
      confined: confinedPolicy?.confined,
      mode: confinedPolicy?.sandboxMode,
    });
    assert.match(confinedText, /\/dev\/kvm/u);
    assert.match(confinedText, /NoNewPrivs/u);
  } finally {
    await ctx.fiber.dispose();
    rmSync(dir, { recursive: true, force: true });
  }

  // Passing allowDevices: ["kvm"] exposes it on wslEnvironmentPolicy and updates policyText.
  const kvmCtx = new Context();
  const kvmDir = mkdtempSync(join(tmpdir(), "dsh-env-cfg-kvm-"));
  try {
    const fakeWsl = join(kvmDir, "fake-wsl.mjs");
    writeFileSync(fakeWsl, 'process.stdout.write("alpine\\n");\n');
    kvmCtx.plugin(ExecHostRegistry);
    kvmCtx.plugin(environmentWslConfigPlugin, { wslPath: fakeWsl, allowDevices: ["kvm"] });
    await new Promise((r) => setTimeout(r, 30));
    const kvmPolicy = /** @type {{ confined?: boolean, sandboxMode?: string, allowDevices?: string[] } | undefined} */ (kvmCtx.get("wslEnvironmentPolicy"));
    assert.equal(kvmPolicy?.confined, true);
    assert.deepEqual(kvmPolicy?.allowDevices, ["kvm"]);
    const kvmText = policyText({ mode: "danger-full-access", workspaceRoot: "/home/u/repo" }, "/home/u/repo", "/home/u/repo", {
      confined: kvmPolicy?.confined,
      mode: kvmPolicy?.sandboxMode,
      allowDevices: kvmPolicy?.allowDevices,
    });
    assert.match(kvmText, /\/dev\/kvm is passed through/u);
    assert.doesNotMatch(kvmText, /hiding \/dev\/kvm/u);
  } finally {
    await kvmCtx.fiber.dispose();
    rmSync(kvmDir, { recursive: true, force: true });
  }

  // Opening outer sandboxMode to danger-full-access aligns wslEnvironmentPolicy and policyText.
  const openCtx = new Context();
  const openDir = mkdtempSync(join(tmpdir(), "dsh-env-cfg-open-"));
  try {
    const fakeWsl = join(openDir, "fake-wsl.mjs");
    writeFileSync(fakeWsl, 'process.stdout.write("alpine\\n");\n');
    openCtx.plugin(ExecHostRegistry);
    openCtx.plugin(environmentWslConfigPlugin, { wslPath: fakeWsl, sandboxMode: "danger-full-access" });
    await new Promise((r) => setTimeout(r, 30));
    const openPolicy = /** @type {{ confined?: boolean, sandboxMode?: string } | undefined} */ (openCtx.get("wslEnvironmentPolicy"));
    assert.equal(openPolicy?.confined, false);
    assert.equal(openPolicy?.sandboxMode, "danger-full-access");
    const openText = policyText({ mode: "danger-full-access", workspaceRoot: "/home/u/repo" }, "/home/u/repo", "/home/u/repo", {
      confined: openPolicy?.confined,
      mode: openPolicy?.sandboxMode,
    });
    assert.equal(openText, "Current DSH file policy: danger-full-access. No WSL file fence is applied.");
  } finally {
    await openCtx.fiber.dispose();
    rmSync(openDir, { recursive: true, force: true });
  }
});


check("real daemon composition over fake-wsl.mjs executes exec, fs, and origin RPCs and reports EXEC_HOST_OUTCOME_UNKNOWN on mid-run disconnect", async () => {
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
    // - `sh -c ...sha256sum...` stages the versioned daemon inside `dir/cache/...`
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

    ctx.plugin(ExecHostRegistry);
    await new Promise((r) => setTimeout(r, 40));
    const unregister = ctx.execHosts.register(
      { handle: ctx.execHosts.handle("wsl-ubuntu"), displayName: "ubuntu" },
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
    const runner = ctx.execHosts.define(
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

    const handle = ctx.execHosts.handle("wsl-ubuntu");
    const outcome = await runner(handle, { file: sampleFile, nodeBin: process.execPath }, { signal: AbortSignal.timeout(15_000) });
    assert.deepEqual(outcome, { out: "ok-wsl", code: 0, text: "from-wsl-env", echoed: "pong:ping" });
    assert.deepEqual(originCalls, ["ping"]);

    // Signal abort during an active run cancels cleanly and keeps handle healthy.
    const cancelCtrl = new AbortController();
    const slowRunner = ctx.execHosts.define(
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
      (error) => error instanceof Error && (error.name === "AbortError" || /user cancelled|abort|cancel/iu.test(error.message) || error instanceof ExecHostError),
    );

    // Mid-run disconnect refuses replay and reports EXEC_HOST_OUTCOME_UNKNOWN.
    let dropChannel = () => {};
    const dropHandle = ctx.execHosts.handle("wsl-drop");
    const baseTransport = createWslEnvironmentTransport({
      distro: "ubuntu",
      wslPath: fakeWsl,
      nodePath: process.execPath,
      sandbox: false,
      sessionSandbox: false,
    });
    const dropUnreg = ctx.execHosts.register(
      { handle: dropHandle, displayName: "ubuntu-drop" },
      {
        open: async (openCtx) => {
          const ch = await baseTransport.open(openCtx);
          dropChannel = () => ch.close();
          return ch;
        },
      },
    );
    const hanging = ctx.execHosts.define(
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
      (error) => error instanceof ExecHostError && error.code === "EXEC_HOST_OUTCOME_UNKNOWN",
      "mid-run channel drop reports EXEC_HOST_OUTCOME_UNKNOWN and never replays",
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
    socketIsolation: "strict",
    denyReads: ["~/.ssh", "~/.npmrc"],
    ensureNode: async () => "node",
    stageDaemon: async () => "/home/andy/.cache/dsh-wsl/environment/p1/aa/daemon-1.js",
    resolveRipgrep: async () => "/usr/bin/rg",
    checkBwrap: async () => true,
    checkWorkspaceRoot: async () => {},
    probeSockets: async () => "R /run/user/1000\nU /run/user/1000/bus\nS /run/dbus/system_bus_socket\nI /run/WSL\n",
    probeDenyReads: async () => "d /home/andy/.ssh\nf /home/andy/.npmrc\n",
    spawnProcess: (_cmd, args) => {
      spawnedArgs.push([...args]);
      return asSpawned(new FakeChild());
    },
  });

  const channel = await transport.open({ signal: new AbortController().signal, killGraceMs: 100, progress: testProgress });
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
    ensureNode: async () => "node",
    stageDaemon: async () => "/home/andy/.cache/dsh-wsl/environment/p1/aa/daemon-1.js",
    resolveRipgrep: async () => undefined,
    checkBwrap: async () => true,
    checkWorkspaceRoot: async () => {},
    probeDenyReads: async () => "d /home/andy/proj\n",
  });
  await assert.rejects(
    conflicting.open({ signal: new AbortController().signal, killGraceMs: 100, progress: testProgress }),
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

check("createWslConfigDiscovery forwards external aborts and tolerates throwing cleanups and loggers", async () => {
  const registered = new Map();
  /** @type {string[]} */
  const warnings = [];
  let distros = ["ubuntu"];
  const execHosts = {
    handle: (/** @type {string} */ value) => value,
    list: () => [...registered.values()],
    register(/** @type {any} */ entry) {
      registered.set(entry.handle, entry);
      return () => {
        registered.delete(entry.handle);
        throw new Error("cleanup boom");
      };
    },
  };
  const external = new AbortController();
  const controller = createWslConfigDiscovery({
    execHosts: /** @type {any} */ (execHosts),
    discover: async () => distros,
    include: [],
    exclude: [],
    confined: true,
    signal: external.signal,
    createTransport: (distro) => createWslEnvironmentTransport({ distro }),
    logger: { warn: (message) => { warnings.push(message); } },
  });
  await controller.refresh();
  assert.equal(registered.has("wsl-ubuntu"), true);
  // Removing a handle while active logs cleanup failure instead of aborting.
  distros = [];
  await controller.refresh();
  assert.equal(registered.size, 0);
  assert.equal(warnings.length, 1);
  assert.match(warnings[0] ?? "", /cleanup boom/u);
  // External abort stops later refreshes without throwing.
  external.abort();
  await controller.refresh();
  controller.dispose();
  // Already-aborted signal with a throwing logger still disposes cleanly.
  const preAborted = new AbortController();
  preAborted.abort();
  const second = createWslConfigDiscovery({
    execHosts: /** @type {any} */ ({
      handle: (/** @type {string} */ value) => value,
      list: () => [],
      register() {
        return () => { throw new Error("never reached"); };
      },
    }),
    discover: async () => ["Debian"],
    include: [],
    exclude: [],
    confined: true,
    signal: preAborted.signal,
    createTransport: (distro) => createWslEnvironmentTransport({ distro }),
    logger: { warn: () => { throw new Error("logger boom"); } },
  });
  await second.refresh();
  second.dispose();
  // Active registration error with a throwing logger is still isolated.
  const third = createWslConfigDiscovery({
    execHosts: /** @type {any} */ ({
      handle: (/** @type {string} */ value) => value,
      list: () => [],
      register() {
        throw new Error("register boom");
      },
    }),
    discover: async () => ["debian"],
    include: [],
    exclude: [],
    confined: true,
    createTransport: (distro) => createWslEnvironmentTransport({ distro }),
    logger: { warn: () => { throw new Error("logger boom"); } },
  });
  await third.refresh();
  third.dispose();
});

check("allowDevices passes a verified KVM node into the outer daemon bwrap and skips absent nodes with a diagnostic", async () => {
  /** @type {Array<{ cmd: string, args: readonly string[] }>} */
  const spawned = [];
  const base = {
    distro: "ubuntu",
    wslPath: "wsl.exe",
    cwd: "\\\\wsl.localhost\\ubuntu\\home\\andy\\proj",
    workspaceRoot: "\\\\wsl.localhost\\ubuntu\\home\\andy\\proj",
    sandbox: true,
    sandboxMode: /** @type {const} */ ("workspace-write"),
    sessionSandbox: false,
    ensureNode: async () => "/usr/bin/node",
    stageDaemon: async () => "/home/andy/.cache/dsh-wsl/environment/p1/aa/daemon-1.js",
    resolveRipgrep: async () => undefined,
    checkBwrap: async () => true,
    resolveHome: async () => "/home/andy",
    probeScope: async () => "no-systemd\n",
    checkWorkspaceRoot: async () => {},
    spawnProcess: (/** @type {string} */ cmd, /** @type {readonly string[]} */ args) => {
      spawned.push({ cmd, args });
      return asSpawned(new FakeChild());
    },
  };
  resetAllowedDevicesCache();
  const opened = createWslEnvironmentTransport({
    ...base,
    allowDevices: /** @type {const} */ (["kvm"]),
    probeAllowDevices: async (/** @type {string[]} */ argv) => {
      assert.equal(argv.includes("/dev/kvm"), true, "the probe receives the mapped physical path");
      return "/dev/kvm|character-device\n";
    },
  });
  const channel = await opened.open({ signal: new AbortController().signal, killGraceMs: 100, progress: testProgress });
  channel.close();
  const argv = [...(spawned[0]?.args ?? [])];
  const at = argv.indexOf("/dev/kvm");
  assert.ok(at > 1, "the verified device node reaches bwrap");
  assert.deepEqual(argv.slice(at - 1, at + 2), ["--dev-bind", "/dev/kvm", "/dev/kvm"]);
  const devAt = argv.indexOf("--dev");
  assert.ok(devAt > 0 && at > devAt, "the device bind follows `--dev /dev`");

  spawned.length = 0;
  resetAllowedDevicesCache();
  /** @type {string[]} */
  const diagnostics = [];
  const missing = createWslEnvironmentTransport({
    ...base,
    allowDevices: ["kvm"],
    probeAllowDevices: async () => "/dev/kvm|missing\n",
    onDiagnostic: (/** @type {string} */ message) => diagnostics.push(message),
  });
  const missingChannel = await missing.open({ signal: new AbortController().signal, killGraceMs: 100, progress: testProgress });
  missingChannel.close();
  assert.equal([...(spawned[0]?.args ?? [])].includes("--dev-bind"), false, "a missing node never reaches bwrap");
  assert.equal(diagnostics.length, 1);
  assert.match(diagnostics[0] ?? "", /allowDevices entry "kvm" skipped: \/dev\/kvm is missing/u);
  resetAllowedDevicesCache();

  assert.throws(
    () => createWslEnvironmentTransport({ ...base, allowDevices: /** @type {any} */ (["/dev/kvm"]) }),
    /Invalid allowDevices/u,
  );
});

check("registered Layer B workspaces outside $HOME auto-bind safely, skip bad/conflicting entries, and recycle only when idle (#189)", async () => {
  /** @type {Array<{ args: readonly string[] }>} */
  const spawned = [];
  /** @type {string[]} */
  const diagnostics = [];
  /** @type {Array<{ boundRoots: readonly string[] }>} */
  const openedEvents = [];
  const base = {
    distro: "ubuntu",
    wslPath: "wsl.exe",
    sandbox: true,
    sandboxMode: /** @type {const} */ ("workspace-write"),
    sessionSandbox: false,
    ensureNode: async () => "/usr/bin/node",
    stageDaemon: async () => "/home/andy/.cache/dsh-wsl/environment/p1/aa/daemon-1.js",
    resolveRipgrep: async () => undefined,
    checkBwrap: async () => true,
    resolveHome: async () => "/home/andy",
    probeScope: async () => "no-systemd\n",
    checkWorkspaceRoot: async () => {},
    spawnProcess: (/** @type {string} */ _cmd, /** @type {readonly string[]} */ args) => {
      spawned.push({ args });
      return asSpawned(new FakeChild());
    },
    onDiagnostic: (/** @type {string} */ message) => diagnostics.push(message),
    onChannelOpen: (/** @type {{ boundRoots: readonly string[] }} */ info) => openedEvents.push(info),
  };

  const transport = createWslEnvironmentTransport({
    ...base,
    denyReads: ["/opt/secret"],
    readonlySubpaths: ["/opt/repo/.git"],
    probeDenyReads: async () => "d /opt/secret\n",
    discoverRegisteredWorkspaces: async () => ["/home/andy/in-home", "/opt/repo", "/opt/missing", "/opt/link", "/opt/secret"],
    probeAutoWorkspaceRoots: async (/** @type {string[]} */ argv) => {
      const paths = argv.slice(argv.indexOf("wsl-auto-workspaces") + 1);
      return paths.map((p, i) => (
        p === "/opt/repo" ? `${i}|ok`
          : p === "/opt/link" ? `${i}|symlink|/real/link`
            : `${i}|missing`
      )).join("\n") + "\n";
    },
  });
  const ch = await transport.open({ signal: new AbortController().signal, killGraceMs: 100, progress: testProgress });
  ch.close();
  const argv = [...(spawned[0]?.args ?? [])];
  const hasBind = (/** @type {string} */ path) => argv.some((tok, i) => tok === "--bind" && argv[i + 1] === path);
  assert.ok(hasBind("/opt/repo"), "verified external workspace is bound");
  assert.equal(argv.includes("/opt/missing"), false, "missing external workspace is skipped");
  assert.equal(argv.includes("/opt/link"), false, "symlinked external workspace is skipped");
  assert.equal(hasBind("/opt/secret"), false, "denyReads-conflicting workspace is skipped");
  const roIdx = argv.indexOf("/opt/repo/.git");
  assert.ok(roIdx > 0 && argv[roIdx - 1] === "--ro-bind", "readonlySubpaths covers auto-bound external workspace");
  assert.deepEqual(openedEvents[0]?.boundRoots, ["/home/andy", "/tmp", "/var/tmp", "/dev/shm", "/opt/repo"]);
  assert.ok(diagnostics.some((m) => m.includes("/opt/secret") && m.includes("denyReads")));
  assert.ok(diagnostics.some((m) => m.includes("/opt/missing") && m.includes("missing")));
  assert.ok(diagnostics.some((m) => m.includes("/opt/link") && m.includes("symlink")));

  // read-only outer mode never auto-binds registered external workspaces.
  spawned.length = 0;
  openedEvents.length = 0;
  const roTransport = createWslEnvironmentTransport({
    ...base,
    sandboxMode: "read-only",
    discoverRegisteredWorkspaces: async () => ["/opt/repo"],
    probeAutoWorkspaceRoots: async () => { throw new Error("should not probe under read-only"); },
  });
  const roCh = await roTransport.open({ signal: new AbortController().signal, killGraceMs: 100, progress: testProgress });
  roCh.close();
  assert.equal([...(spawned[0]?.args ?? [])].includes("/opt/repo"), false);
  assert.deepEqual(openedEvents[0]?.boundRoots, []);

  // End-to-end idle recycle via environment-wsl-config + remoteWorkspaceStore.
  const store = mkdtempSync(join(tmpdir(), "dsh-env-recycle-"));
  const fakeWsl = join(store, "fake-wsl.mjs");
  writeFileSync(fakeWsl, 'process.stdout.write("ubuntu\\n");\n');
  const ctx = new Context();
  try {
    ctx.plugin(ExecHostRegistry);
    ctx.plugin(environmentWslConfigPlugin, { wslPath: fakeWsl, remoteWorkspaceStore: store });
    const deadline = Date.now() + 3000;
    while (Date.now() < deadline && !ctx.get("execHosts")?.list().some((entry) => String(entry.handle) === "wsl-ubuntu")) {
      await new Promise((r) => setTimeout(r, 20));
    }
    const envPolicy = /** @type {{ remoteWorkspaceStore?: string, boundRootsForDistro?: (d: string) => readonly string[] | undefined } | undefined} */ (ctx.get("wslEnvironmentPolicy"));
    assert.equal(envPolicy?.remoteWorkspaceStore, store);
    assert.equal(envPolicy?.boundRootsForDistro?.("ubuntu"), undefined);
  } finally {
    await ctx.fiber.dispose();
    rmSync(store, { recursive: true, force: true });
  }

  // Direct behavioral verification of idle recycle, busy skip, and unregistered skip.
  /** @type {string[]} */
  const recycleWarnings = [];
  let closedCount = 0;
  /** @type {(value: unknown) => void} */
  let resolveEnded = () => {};
  const ended = new Promise((resolve) => { resolveEnded = resolve; });
  const channel = /** @type {import("@deepseek-ai/dsh-exec-host").ExecHostChannel} */ (/** @type {unknown} */ ({
    input: new PassThrough(),
    output: new PassThrough(),
    security: { kind: "authenticated-transport" },
    ended,
    close: () => {
      closedCount += 1;
      resolveEnded(new Error("recycled"));
    },
  }));
  const activeChannels = new Map([
    ["ubuntu", { channel, confined: true, sandboxMode: "workspace-write", boundRoots: ["/home/andy", "/tmp"] }],
  ]);
  const recycle = createOuterWorkspaceRecycler({
    activeChannels,
    remoteWorkspaceStore: "/store",
    logger: { warn: (msg) => recycleWarnings.push(msg) },
    listWorkspaces: async () => ["/opt/new-repo"],
  });
  await recycle({ handle: "wsl-ubuntu", distro: "ubuntu", workspaceRoot: "/home/andy/app", inFlightRuns: 0 });
  assert.equal(closedCount, 0, "already-bound $HOME workspace never recycles");
  await recycle({ handle: "wsl-ubuntu", distro: "ubuntu", workspaceRoot: "/opt/unregistered", inFlightRuns: 0 });
  assert.equal(closedCount, 0, "unregistered external path never recycles or auto-mounts");
  await recycle({ handle: "wsl-ubuntu", distro: "ubuntu", workspaceRoot: "/opt/new-repo", inFlightRuns: 2 });
  assert.equal(closedCount, 0, "busy daemon is never recycled mid-flight");
  assert.equal(recycleWarnings.length, 1);
  assert.match(recycleWarnings[0] ?? "", /busy \(2 active run\(s\)\)/u);
  await recycle({ handle: "wsl-ubuntu", distro: "ubuntu", workspaceRoot: "/opt/new-repo", inFlightRuns: 0 });
  assert.equal(closedCount, 1, "idle daemon closes cleanly to re-open with /opt/new-repo bound");
});

checks.push(["prepareWslEnvironmentRuntime seeds the watch runtime cache for node and electron", async () => {
  resetWslWatchRuntimeCache();
  try {
    const nodeRuntime = await prepareWslEnvironmentRuntime({
      distro: "Ubuntu",
      wslPath: "wsl.exe",
      daemonRuntime: "node",
      ensureNode: async () => "/usr/bin/node",
    });
    assert.deepEqual(nodeRuntime, { nodeBinary: "/usr/bin/node", runtimePrefix: [] });
    assert.deepEqual(getCachedWslWatchRuntime("wsl.exe", "ubuntu"), { nodeBinary: "/usr/bin/node", runtimePrefix: [] });

    const electronRuntime = await prepareWslEnvironmentRuntime({
      distro: "Debian",
      wslPath: "custom-wsl.exe",
      daemonRuntime: "electron",
      ensureElectron: async () => "/opt/electron/electron",
    });
    assert.deepEqual(electronRuntime, { nodeBinary: "/opt/electron/electron", runtimePrefix: ["env", "ELECTRON_RUN_AS_NODE=1"] });
    assert.deepEqual(getCachedWslWatchRuntime("custom-wsl.exe", "Debian"), {
      nodeBinary: "/opt/electron/electron",
      runtimePrefix: ["env", "ELECTRON_RUN_AS_NODE=1"],
    });
  } finally {
    resetWslWatchRuntimeCache();
  }
}]);

check("environment-wsl records a custom handle with its distro even when unconfined", async () => {
  const ctx = new Context();
  ctx.plugin(ExecHostRegistry);
  await new Promise((r) => setTimeout(r, 20));
  ctx.plugin(environmentWslPlugin, { distro: "ubuntu", handle: "my-distro", sandboxMode: "danger-full-access" });
  await new Promise((r) => setTimeout(r, 20));
  const face = { get: (/** @type {string} */ key) => key === "execHosts" ? ctx.execHosts : undefined };
  assert.equal(String(ctx.execHosts.list()[0]?.handle), "my-distro");
  assert.equal(isConfinedWslHandle(ctx.execHosts, "my-distro"), false, "danger-full-access is not confined");
  assert.equal(isWslHost(face, "my-distro"), true, "recognised through the registry, not the prefix");
  assert.equal(wslHostDistro(face, "my-distro"), "ubuntu");
  await ctx.fiber.dispose();
  assert.equal(isWslHost(face, "my-distro"), false, "the record leaves with the row");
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
