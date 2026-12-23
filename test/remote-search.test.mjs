/**
 * Tests for the remote-workspace ripgrep SubprocessHandle bridge.
 *
 *   node --test test/remote-search.test.mjs
 */
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createRemoteSearchHandle } from "../lib/remote-search.js";
import { WslSubprocessRuntime } from "../lib/subprocess.js";

/** @type {import("@deepseek-ai/dsh-subprocess").SubprocessSpawnSpec} */
const SPEC = {
  argv: ["C:\\pkg\\rg.exe", "--files", "--null", "--path-separator=/"],
  cwd: "/tmp/placeholder",
  stdio: { stdin: "ignore", stdout: "pipe", stderr: { maxBytes: 100 } },
  graceMs: 100,
};

test("remote search handle streams stdout and reports collected stderr and exit facts", async () => {
  let seen;
  const handle = createRemoteSearchHandle(SPEC, async (argv, cwd, signal) => {
    seen = { argv, cwd, aborted: signal.aborted };
    return { exitCode: 0, signal: null, stdout: "a.ts\0src/b.ts\0", stderr: "warning", stdoutTruncated: false, stderrTruncated: false };
  }, ["rg", "--files"], "/home/u/project");
  assert.equal(handle.stdin, undefined);
  assert.equal(handle.collected.stdout, undefined);
  let text = "";
  if (handle.stdout !== undefined) {
    handle.stdout.setEncoding("utf8");
    for await (const chunk of handle.stdout) text += chunk;
  }
  assert.equal(text, "a.ts\0src/b.ts\0");
  assert.deepEqual(await handle.done, { exitCode: 0, signal: null });
  assert.equal(handle.collected.stderr?.readFrom(0).text, "warning");
  assert.deepEqual(seen, { argv: ["rg", "--files"], cwd: "/home/u/project", aborted: false });
  assert.equal(await handle.waitForExit(), true);

  const truncated = createRemoteSearchHandle(SPEC, async () => ({
    exitCode: 0, signal: null, stdout: "partial", stderr: "", stdoutTruncated: true, stderrTruncated: false,
  }), ["rg", "--files"], "/home/u/project");
  truncated.stdout?.resume();
  assert.deepEqual(await truncated.done, { exitCode: 2, signal: null });
});

test("subprocess spawn routes placeholder rg searches to the mapped WSL exec host", async () => {
  const root = mkdtempSync(join(tmpdir(), "dsh-remote-search-"));
  const store = join(root, "store");
  const placeholder = join(store, "0123456789abcdef", "project");
  mkdirSync(placeholder, { recursive: true });
  writeFileSync(join(store, "0123456789abcdef.json"), JSON.stringify({
    host: "wsl-ubuntu", cwd: "/home/u/project", directory: "project",
  }));
  try {
    /** @type {Array<{ handle: string, args: any, options: any, cwd?: string }>} */
    const calls = [];
    const registry = {
      /** @param {string} name */
      handle(name) { return name; },
      /**
       * @param {(...args: any[]) => Promise<unknown>} fn
       * @param {{ result: { parse: (value: unknown) => any } }} options
       */
      define(fn, options) {
        /**
         * @param {string} handle
         * @param {any} args
         * @param {any} runOptions
         */
        return async (handle, args, runOptions) => {
          /** @type {{ handle: string, args: any, options: any, cwd?: string }} */
          const call = { handle, args, options: runOptions };
          calls.push(call);
          return options.result.parse(await fn(args, {
            signal: runOptions.signal,
            exec: async (/** @type {string[]} */ argv, /** @type {{ cwd: string }} */ options) => {
              call.cwd = options.cwd;
              return { exitCode: 0, signal: null, stdout: "a.ts\0", stderr: "", stdoutTruncated: false, stderrTruncated: false };
            },
          }));
        };
      },
    };
    const runtime = /** @type {any} */ (Object.create(WslSubprocessRuntime.prototype));
    runtime.config = { remoteWorkspaceStore: store };
    runtime.ctx = { get: (/** @type {string} */ name) => name === "execHosts" ? registry : undefined };
    const handle = runtime.spawnRemoteSearch({ ...SPEC, cwd: placeholder });
    if (handle?.stdout === undefined) throw new Error("remote search did not return a piped stdout handle");
    const stdout = handle.stdout;
    let text = "";
    stdout.setEncoding("utf8");
    for await (const chunk of stdout) text += chunk;
    assert.equal(text, "a.ts\0");
    assert.deepEqual(await handle.done, { exitCode: 0, signal: null });
    assert.equal(calls.length, 1);
    const call = calls[0];
    if (call === undefined) throw new Error("remote search did not call the execution host");
    assert.equal(call.handle, "wsl-ubuntu");
    assert.deepEqual(call.args.argv, ["rg", "--no-config", "--files", "--null", "--path-separator=/", "--", "."], "#169 item 7: the remote rg ignores RIPGREP_CONFIG_PATH like the distro one");
    assert.equal(call.cwd, "/home/u/project");
    assert.deepEqual(call.options.sandbox, { mode: "read-only", workspaceRoot: "/home/u/project" });
    assert.equal(runtime.spawnRemoteSearch({ ...SPEC, cwd: root }), undefined);
    assert.equal(runtime.spawnRemoteSearch({ ...SPEC, cwd: placeholder, argv: ["git", "status"] }), undefined);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
