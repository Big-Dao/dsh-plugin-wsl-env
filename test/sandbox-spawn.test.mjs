/**
 * The routed-sandbox spawn at the provider boundary: the handle a real caller
 * receives from `ctx.subprocess.spawn` when the root-plane sandbox confined a
 * command for a distro workspace.
 *
 * The live failure this pins: the first version of the route returned a
 * collected handle without the seam's `waitForExit`, and the forge panel failed
 * with "child.waitForExit is not a function" — a missing member only a real
 * caller notices. The provider is mounted for real, with the resident replaced
 * by `sandboxInternals.agentFor`, so the assertions run against the code a
 * session actually uses.
 *
 *   node test/sandbox-spawn.test.mjs
 */
import assert from "node:assert/strict";
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Context } from "@deepseek-ai/cordis";
import { WslSubprocessRuntime } from "../lib/subprocess.js";
import { exitCodeFor, newTally, runCheck, skip, summaryLine } from "./skip.mjs";

/** The distro workspace the routed spawn runs in. */
const UNC = "\\\\wsl.localhost\\ubuntu\\home\\andy\\proj";
/** The profile the root-plane sandbox returns for that workspace. */
const ARGV = ["bwrap", "--ro-bind", "/", "/", "--bind", "/home/andy/proj", "/home/andy/proj", "--", "git", "status"];
/** The suite's totals. */
const tally = newTally();

/** @type {Array<[string, () => Promise<void>]>} */
const checks = [];
/**
 * Defers one check.
 * @param {string} name - the check's name.
 * @param {() => Promise<void>} fn - the check's assertions.
 */
const check = (name, fn) => checks.push([name, fn]);

/**
 * The spawn spec a routed caller (the forge panel's `runGit`) sends.
 * @param {object} [overrides] - stdio/argv replacements.
 * @returns {any} the spec.
 */
const spec = (overrides = {}) => ({
  argv: ARGV,
  cwd: UNC,
  stdio: { stdin: "ignore", stdout: { maxBytes: 8192 }, stderr: { maxBytes: 8192 } },
  graceMs: 1_000,
  env: { GIT_INDEX_FILE: "C:\\Users\\you\\AppData\\Local\\Temp\\dsh-git\\index" },
  ...overrides,
});

/**
 * Mount the real subprocess provider with a scripted resident.
 * @param {{stdout?: string, stderr?: string, exitCode?: number}} [script] - the resident's outcome.
 * @returns {Promise<{ runtime: WslSubprocessRuntime, calls: import("../lib/agent-exec.js").AgentExecRequest[], fiber: { dispose: () => Promise<void> } }>} the mount.
 */
async function mount(script = {}) {
  /** @type {import("../lib/agent-exec.js").AgentExecRequest[]} */
  const calls = [];
  const ctx = new Context();
  ctx.provide("sandboxPolicy", { defaultMode: "workspace-write", resolve: () => ({ mode: "workspace-write", workspaceRoot: UNC }) });
  const fiber = ctx.plugin(WslSubprocessRuntime, {});
  await fiber.await();
  const runtime = /** @type {WslSubprocessRuntime} */ (ctx.get("subprocess"));
  runtime.sandboxInternals = {
    agentFor: () => ({
      exec(request) {
        calls.push(request);
        return Promise.resolve({
          exitCode: script.exitCode ?? 0,
          stdout: Buffer.from(script.stdout ?? ""),
          stderr: Buffer.from(script.stderr ?? ""),
        });
      },
    }),
  };
  return { runtime, calls, fiber };
}

check("a confined distro spawn carries the seam's handle members", async () => {
  const { runtime, calls, fiber } = await mount({ stdout: " M src/a.ts\n" });
  try {
    const child = runtime.spawn(spec());
    assert.ok(child.done instanceof Promise, "the handle exposes a done promise");
    assert.equal(typeof child.terminate, "function", "the seam's termination verb exists");
    assert.equal(typeof child.waitForExit, "function", "the drain wait exists — its absence was the live failure");
    const outcome = await child.done;
    assert.deepEqual({ exitCode: outcome.exitCode, signal: outcome.signal }, { exitCode: 0, signal: null });
    // The caller's own sequence: read the collected streams, terminate, drain.
    const collected = /** @type {Required<import("@deepseek-ai/dsh-subprocess").SubprocessCollectedOutputs>} */ (child.collected);
    assert.equal(collected.stdout.readFrom(0).text, " M src/a.ts\n");
    child.terminate();
    assert.equal(await child.waitForExit(), true, "a settled command leaves no range behind");
    assert.equal(calls.length, 1, "the resident ran the command once");
    const call = calls[0];
    assert.ok(call, "the call was recorded");
    assert.equal(call.cwd, "/home/andy/proj", "the Linux working directory is derived from the UNC cwd");
    assert.equal(call.argv[0], "bwrap", "the profile is what runs inside the distro");
    assert.equal(call.argv.at(-1), "status", "the caller's argv is preserved");
    assert.equal(call.env, undefined, "no env prefix reaches bwrap outside the namespace");
    assert.deepEqual(call.argv.flatMap((arg, index) => (arg === "--setenv" ? [call.argv[index + 1], call.argv[index + 2]] : [])), ["GIT_INDEX_FILE", "/mnt/c/Users/you/AppData/Local/Temp/dsh-git/index"], "the scratch path is translated and applied inside the profile");
  } finally {
    await fiber.dispose();
  }
});

check("the scratch directory is granted inside the profile", async () => {
  const { runtime, calls, fiber } = await mount();
  try {
    await runtime.spawn(spec()).done;
    const argv = calls[0]?.argv ?? [];
    const separator = argv.lastIndexOf("--");
    const directory = "/mnt/c/Users/you/AppData/Local/Temp/dsh-git";
    const bindAt = argv.lastIndexOf(directory, separator);
    assert.ok(bindAt > 0, "the scratch bind was inserted before the separator");
    assert.equal(argv[bindAt - 2], "--bind");
    assert.equal(argv[bindAt - 1], directory);
    assert.equal(argv[bindAt], directory);
  } finally {
    await fiber.dispose();
  }
});

check("a non-collect spawn takes the one-shot path instead of the resident", async () => {
  const { runtime, calls, fiber } = await mount();
  /** @type {any[]} */
  const spawned = [];
  // The shipped launch underneath the override is what the fallback calls; it
  // is replaced for this check so no wsl.exe is spawned.
  const shipped = Object.getPrototypeOf(Object.getPrototypeOf(runtime));
  const original = shipped.spawn;
  shipped.spawn = function spawn(/** @type {any} */ request) {
    spawned.push(request);
    return /** @type {any} */ ({
      done: Promise.resolve({ exitCode: 0, signal: null }),
      collected: {},
      terminate() {},
      waitForExit: async () => true,
    });
  };
  try {
    const child = runtime.spawn(spec({ stdio: { stdin: "pipe", stdout: "pipe", stderr: "pipe" } }));
    await child.done;
    assert.equal(spawned.length, 1, "the shipped launch ran the one-shot argv");
    const argv = /** @type {string[]} */ (spawned[0]?.argv);
    assert.deepEqual(argv.slice(0, 5), ["wsl.exe", "-d", "ubuntu", "--cd", "/home/andy/proj"], "the one-shot launch names the distro and the Linux cwd");
    assert.equal(argv[5], "--exec");
    assert.equal(argv[6], "bwrap", "the profile is handed to the distro");
    assert.ok(argv.includes("--setenv") && argv.indexOf("--setenv") < argv.lastIndexOf("--"), "the one-shot fallback applies the environment inside the profile too");
    assert.equal(spawned[0]?.env?.WSLENV, "", "the fallback imports nothing outside the namespace");
    assert.equal(calls.length, 0, "the resident is not consulted when the caller needs a stream");
  } finally {
    shipped.spawn = original;
    await fiber.dispose();
  }
});

check("a separate control channel is refused by name", async () => {
  const { runtime, fiber } = await mount();
  try {
    assert.throws(
      () => runtime.spawn(spec({ stdio: { stdin: "ignore", stdout: { maxBytes: 1024 }, stderr: { maxBytes: 1024 }, control: "pipe" } })),
      /control channel through wsl\.exe/,
      "a control pipe cannot survive the hop, so it fails loudly instead of silently",
    );
  } finally {
    await fiber.dispose();
  }
});

check("an explicit subprocess distro pin refuses a routed sandbox spawn for another distro", async () => {
  const ctx = new Context();
  ctx.provide("sandboxPolicy", { defaultMode: "workspace-write", resolve: () => ({ mode: "workspace-write", workspaceRoot: UNC }) });
  const fiber = ctx.plugin(WslSubprocessRuntime, { distro: "debian" });
  await fiber.await();
  const pinned = /** @type {WslSubprocessRuntime} */ (ctx.get("subprocess"));
  try {
    assert.throws(
      () => pinned.spawn(spec()),
      /pins its WSL distro to "debian".*names "ubuntu"/s,
      "the configured pin must bound routed sandbox spawns too",
    );
  } finally {
    await fiber.dispose();
  }
});

check("an explicit subprocess distro: default pin refuses a routed sandbox spawn for another distro", async () => {
  if (process.platform === "win32") skip("the fake wsl.exe is a POSIX script");
  const scratch = mkdtempSync(join(tmpdir(), "dsh-default-pin-"));
  const fakeWsl = join(scratch, "wsl.exe");
  writeFileSync(fakeWsl, "#!/bin/sh\nprintf 'alpine\\n'\n");
  chmodSync(fakeWsl, 0o755);
  const ctx = new Context();
  ctx.provide("sandboxPolicy", { defaultMode: "workspace-write", resolve: () => ({ mode: "workspace-write", workspaceRoot: UNC }) });
  const fiber = ctx.plugin(WslSubprocessRuntime, { distro: "default", wslPath: fakeWsl });
  await fiber.await();
  const pinned = /** @type {WslSubprocessRuntime} */ (ctx.get("subprocess"));
  try {
    assert.throws(
      () => pinned.spawn(spec()),
      /pins its WSL distro to "default" \(currently "alpine"\).*names "ubuntu"/s,
      "a default-mode pin must resolve WSL's default synchronously and bound routed spawns too",
    );
  } finally {
    await fiber.dispose();
    rmSync(scratch, { recursive: true, force: true });
  }
});

for (const [name, fn] of checks) await runCheck(name, fn, tally);
console.log(`\n${summaryLine(tally, "sandbox spawn")}`);
process.exitCode = exitCodeFor(tally, checks.length);
