/**
 * Real POSIX link-boundary checks for plugin-owned deletion and creation.
 * Windows runners exercise the same logic through the fake WSL fixtures; this
 * lane executes the generated `sh` bodies against real symlinks.
 *
 *   node --test test/owned-deletion-safety.test.mjs
 */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { after } from "node:test";
import { AGENT_CACHE_PURGE_SCRIPT } from "../scripts/doctor/fixes.mjs";
import { environmentDaemonCacheScript, managedNodeDownloadScript, managedNodeUploadScript } from "../lib/environment-wsl-core.js";
import { nativeCacheScript } from "../lib/native-agent.js";
import { homeSubpathSymlinkGuardLines } from "../lib/owned-path.js";
import { ensureDistroWritableRoots } from "../lib/policy-config.js";

const posixOnly = process.platform === "win32";
/** @type {string[]} */
const roots = [];

after(() => { for (const root of roots) rmSync(root, { recursive: true, force: true }); });

function scratch() {
  const root = mkdtempSync(join(tmpdir(), "dsh-owned-path-"));
  roots.push(root);
  return root;
}

/**
 * @param {string} script - POSIX shell body.
 * @param {string} home - HOME used by the body.
 * @param {Buffer} [input] - optional stdin payload.
 * @returns {import("node:child_process").SpawnSyncReturns<string>} the process result.
 */
function runShell(script, home, input) {
  return spawnSync("sh", ["-c", script], {
    encoding: "utf8",
    env: { ...process.env, HOME: home },
    ...(input === undefined ? {} : { input }),
  });
}

test("doctor cache purge refuses a symlinked parent and preserves its target", { skip: posixOnly }, () => {
  const root = scratch();
  const home = join(root, "home");
  const victim = join(root, "victim");
  mkdirSync(join(home, ".local", "lib"), { recursive: true });
  mkdirSync(join(victim, "agent"), { recursive: true });
  writeFileSync(join(victim, "agent", "keep.txt"), "preserved");
  symlinkSync(victim, join(home, ".local", "lib", "dsh-wsl"), "dir");

  const result = runShell(AGENT_CACHE_PURGE_SCRIPT, home);
  assert.equal(result.status, 1);
  assert.match(result.stderr, /refusing symlink path/);
  assert.equal(readFileSync(join(victim, "agent", "keep.txt"), "utf8"), "preserved");
});

test("doctor cache purge removes the real owned cache and unlinks a nested link", { skip: posixOnly }, () => {
  const root = scratch();
  const home = join(root, "home");
  const owned = join(home, ".local", "lib", "dsh-wsl", "agent");
  const outside = join(root, "outside");
  mkdirSync(owned, { recursive: true });
  mkdirSync(outside, { recursive: true });
  writeFileSync(join(outside, "keep.txt"), "preserved");
  writeFileSync(join(owned, "cache.bin"), "remove");
  symlinkSync(outside, join(owned, "nested-link"), "dir");

  const result = runShell(AGENT_CACHE_PURGE_SCRIPT, home);
  assert.equal(result.status, 0, result.stderr);
  assert.equal(existsSync(owned), false);
  assert.equal(readFileSync(join(outside, "keep.txt"), "utf8"), "preserved");
});

test("ensureDistroWritableRoots rejects an intermediate symlink without creating beneath it", { skip: posixOnly }, async () => {
  const root = scratch();
  const home = join(root, "home");
  const outside = join(root, "outside");
  mkdirSync(home, { recursive: true });
  mkdirSync(outside, { recursive: true });
  symlinkSync(outside, join(home, ".cache"), "dir");
  /** @param {string[]} argv - generated wsl argv. @returns {Promise<string>} stdout. */
  const run = async (argv) => {
    const script = argv[6];
    if (script === undefined) throw new Error("generated argv has no shell script");
    const result = spawnSync("sh", ["-c", script, ...argv.slice(7)], {
      encoding: "utf8",
      env: { ...process.env, HOME: home },
    });
    if (result.status !== 0) throw new Error(result.stderr || "shell failed");
    return result.stdout;
  };
  const result = await ensureDistroWritableRoots("Ubuntu", ["~/.cache/tool", "~/.npm"], { wslPath: "wsl.exe", run });
  assert.deepEqual(result.rejected, [{ path: "~/.cache/tool", reason: "symlink" }]);
  assert.deepEqual(result.created, ["~/.npm"]);
  assert.equal(existsSync(join(outside, "tool")), false, "no directory was created through the link");
  assert.equal(existsSync(join(home, ".npm")), true);
});

test("ensureDistroWritableRoots rejects a symlink at the final segment", { skip: posixOnly }, async () => {
  const root = scratch();
  const home = join(root, "home");
  const outside = join(root, "outside");
  mkdirSync(home, { recursive: true });
  mkdirSync(outside, { recursive: true });
  symlinkSync(outside, join(home, ".npm"), "dir");
  /** @param {string[]} argv - generated wsl argv. @returns {Promise<string>} stdout. */
  const run = async (argv) => {
    const script = argv[6];
    if (script === undefined) throw new Error("generated argv has no shell script");
    const result = spawnSync("sh", ["-c", script, ...argv.slice(7)], {
      encoding: "utf8",
      env: { ...process.env, HOME: home },
    });
    return result.stdout;
  };
  const result = await ensureDistroWritableRoots("Ubuntu", ["~/.npm"], { wslPath: "wsl.exe", run });
  assert.deepEqual(result.rejected, [{ path: "~/.npm", reason: "symlink" }]);
  assert.deepEqual(result.created, []);
});

test("home subpath guard validates generated shell identifiers and segments", () => {
  assert.throws(() => homeSubpathSymlinkGuardLines("bad var", [".cache"]), /invalid shell variable/u);
  assert.throws(() => homeSubpathSymlinkGuardLines("probe", []), /at least one/u);
  assert.throws(() => homeSubpathSymlinkGuardLines("probe", [".."]), /invalid HOME-relative segment/u);
  assert.throws(() => homeSubpathSymlinkGuardLines("probe", ["$(id)"]), /invalid HOME-relative segment/u);
  assert.throws(() => homeSubpathSymlinkGuardLines("probe", [".cache"], "Bad Label"), /invalid diagnostic label/u);
  assert.match(homeSubpathSymlinkGuardLines("probe", [".cache", "dsh-wsl"]).join("\n"), /\[ -L "\$probe" \]/u);
});

test("native agent cache script refuses a symlinked ancestor before writing", { skip: posixOnly }, () => {
  const root = scratch();
  const home = join(root, "home");
  const victim = join(root, "victim");
  mkdirSync(join(home, ".local", "lib"), { recursive: true });
  mkdirSync(victim, { recursive: true });
  symlinkSync(victim, join(home, ".local", "lib", "dsh-wsl"), "dir");
  const payload = Buffer.from("#!/bin/sh\nexit 0\n");
  const digest = createHash("sha256").update(payload).digest("hex");
  const result = runShell(nativeCacheScript(digest), home, payload);
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /dsh-native-agent-cache: refusing symlink path/);
  assert.equal(existsSync(join(victim, "agent")), false);
});

test("native agent cache script still installs into a physical HOME cache", { skip: posixOnly }, () => {
  const root = scratch();
  const home = join(root, "home");
  mkdirSync(home, { recursive: true });
  const payload = Buffer.from("#!/bin/sh\nexit 0\n");
  const digest = createHash("sha256").update(payload).digest("hex");
  const result = runShell(nativeCacheScript(digest), home, payload);
  assert.equal(result.status, 0, result.stderr);
  const target = join(home, ".local", "lib", "dsh-wsl", "agent", digest, "dsh-wsl-agent");
  assert.equal(result.stdout, target);
  assert.deepEqual(readFileSync(target), payload);
});

test("environment daemon cache script refuses a symlinked ancestor before writing", { skip: posixOnly }, () => {
  const root = scratch();
  const home = join(root, "home");
  const victim = join(root, "victim");
  mkdirSync(join(home, ".cache"), { recursive: true });
  mkdirSync(victim, { recursive: true });
  symlinkSync(victim, join(home, ".cache", "dsh-wsl"), "dir");
  const payload = Buffer.from("// dsh-exec-host-daemon {\"protocol\":1}\n");
  const digest = createHash("sha256").update(payload).digest("hex");
  const result = runShell(environmentDaemonCacheScript(digest, 1), home, payload);
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /dsh-environment-daemon-cache: refusing symlink path/);
  assert.deepEqual(readdirSync(victim), []);
});

test("managed Node cache scripts refuse a symlinked ancestor before network or extraction", { skip: posixOnly }, () => {
  const root = scratch();
  const home = join(root, "home");
  const victim = join(root, "victim");
  mkdirSync(join(home, ".cache", "dsh-wsl"), { recursive: true });
  mkdirSync(victim, { recursive: true });
  symlinkSync(victim, join(home, ".cache", "dsh-wsl", "environment"), "dir");
  const payload = Buffer.from("not-a-real-node-archive");
  const digest = createHash("sha256").update(payload).digest("hex");
  const build = { target: "linux-x64", sha256: digest, version: "24.22.3" };
  for (const script of [managedNodeDownloadScript(build, "https://example.invalid"), managedNodeUploadScript(build)]) {
    const result = runShell(script, home, payload);
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /dsh-managed-node-cache: refusing symlink path/);
  }
  assert.deepEqual(readdirSync(victim), []);
  assert.throws(() => managedNodeUploadScript({ ...build, version: "24.22.3\"; rm -rf /" }), /Invalid managed Node version/u);
});
