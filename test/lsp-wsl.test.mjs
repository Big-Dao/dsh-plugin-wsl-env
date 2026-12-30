/** @file Tests for the Layer B WSL LSP adapters (scoped fs + subprocess). */
import assert from "node:assert/strict";
import { spawn as nodeSpawn } from "node:child_process";
import { EventEmitter } from "node:events";
import * as nodeFs from "node:fs/promises";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { posix, join } from "node:path";
import test from "node:test";
import { FsError } from "@deepseek-ai/dsh-fs";
import { SubprocessError } from "@deepseek-ai/dsh-subprocess";
import { addConfinedHandle, registerWslHost } from "../lib/environment-watch.js";
import { resetDenyReadsCache } from "../lib/deny-reads.js";
import {
  filterMasksUnderPrivateTmp,
  getCachedWslLspConfinement,
  LSP_CONFINEMENT_TTL_MS,
  normalizeLspSocketIsolation,
  policyNeedsDynamicMasks,
  prepareWslLspConfinement,
  rememberWslLspConfinement,
  resetWslLspConfinementCache,
  resolveLspWslPath,
  runWithWslLspContext,
  currentWslLspContext,
} from "../lib/lsp-confinement.js";
import { resetSocketIsolationCache } from "../lib/socket-isolation.js";
import {
  apply as applyLspFs,
  createWslLspFileSystem,
  linuxFileUrl,
  WslLspFileSystem,
} from "../lib/lsp-fs-wsl.js";
import WslLspFsRow from "../lib/lsp-fs-wsl.js";
import {
  apply as applyLspSubprocess,
  buildWslLspLaunch,
  validateWslLspCommand,
  WslLspSubprocess,
} from "../lib/lsp-subprocess-wsl.js";
import WslLspSubprocessRow from "../lib/lsp-subprocess-wsl.js";

test("LSP POSIX file URLs and configured command validation are platform independent", () => {
  assert.equal(linuxFileUrl("/home/you/proj/a b.ts"), "file:///home/you/proj/a%20b.ts");
  assert.equal(linuxFileUrl("//home//you/x.ts"), "file:///home/you/x.ts");
  assert.equal(validateWslLspCommand("/usr/bin/clangd"), "/usr/bin/clangd");
  assert.equal(validateWslLspCommand("typescript-language-server"), "typescript-language-server");
  for (const bad of ["", "C:\\bin\\clangd.exe", "bin/../x", "a\\b", "-bad", "bad command", "x\n", "C:/bin/x"]) {
    assert.throws(
      () => validateWslLspCommand(bad),
      (error) => error instanceof SubprocessError && error.code === "SUBPROCESS_INVALID_ARGV",
      `expected ${JSON.stringify(bad)} to be rejected`,
    );
  }
});

test("LSP launch argv targets the cwd distro, runs under bwrap read-only, and forwards explicit env only", () => {
  const allowed = new Set(["/usr/bin/clangd"]);
  const spec = {
    argv: ["/usr/bin/clangd", "--stdio"],
    cwd: "\\\\wsl.localhost\\Ubuntu\\home\\u\\proj",
    stdio: { stdin: "pipe", stdout: "pipe", stderr: { maxBytes: 4096 } },
    graceMs: 1000,
    env: { NODE_OPTIONS: "--max-old-space-size=512" },
  };
  const launch = buildWslLspLaunch({ wslPath: "wsl.exe" }, /** @type {any} */ (spec), allowed);
  assert.equal(launch.file, "wsl.exe");
  assert.equal(launch.distro, "Ubuntu");
  assert.equal(launch.linuxCwd, "/home/u/proj");
  assert.equal(launch.args[0], "-d");
  assert.equal(launch.args[1], "Ubuntu");
  assert.ok(launch.args.includes("--cd"));
  assert.ok(launch.args.includes("/home/u/proj"));
  assert.ok(launch.args.includes("--exec"));
  assert.ok(launch.args.includes("bwrap"));
  assert.ok(launch.args.includes("--ro-bind"));
  assert.ok(launch.args.includes("--tmpfs"));
  const dashDash = launch.args.indexOf("--");
  assert.ok(dashDash > 0);
  assert.deepEqual(launch.args.slice(dashDash + 1), ["/usr/bin/clangd", "--stdio"]);
  assert.equal(launch.env.NODE_OPTIONS, "--max-old-space-size=512");
  assert.equal(launch.env.WSLENV, "NODE_OPTIONS:WSL_UTF8");
  assert.equal(launch.env.WSL_UTF8, "1");
  assert.equal(launch.env.SUBPROCESS_DEBUG, undefined);

  const hardened = buildWslLspLaunch({ wslPath: "wsl.exe" }, /** @type {any} */ (spec), allowed, {
    maskWindowsDrive: true,
    unshareNet: true,
  });
  assert.ok(hardened.args.includes("--unshare-net"), "networkIsolation: none becomes --unshare-net");
  assert.ok(hardened.args.includes("/mnt"), "maskWindowsDrive adds the /mnt mask to the profile");

  assert.throws(() => buildWslLspLaunch({ wslPath: "wsl.exe" }, /** @type {any} */ (spec), new Set()), (error) => /** @type {any} */ (error).code === "SUBPROCESS_EXECUTABLE_NOT_FOUND");
  assert.throws(() => buildWslLspLaunch({ wslPath: "wsl.exe" }, /** @type {any} */ ({ ...spec, cwd: "C:\\proj" }), allowed), (error) => /** @type {any} */ (error).code === "SUBPROCESS_INVALID_ARGV");
  assert.throws(() => buildWslLspLaunch({ wslPath: "wsl.exe" }, /** @type {any} */ ({ ...spec, stdio: { ...spec.stdio, stdin: "inherit" } }), allowed), (error) => /** @type {any} */ (error).code === "SUBPROCESS_INVALID_ARGV");
  assert.throws(() => buildWslLspLaunch({ wslPath: "wsl.exe" }, /** @type {any} */ ({ ...spec, env: { "BAD-NAME": "x" } }), allowed), (error) => /** @type {any} */ (error).code === "SUBPROCESS_INVALID_ARGV");
});

test("LSP subprocess adapter resolves commands without the host and returns a live pipe handle", async () => {
  const adapter = new WslLspSubprocess(/** @type {any} */ ({}), { wslPath: "wsl.exe" });
  assert.equal(await adapter.resolveExecutable("/usr/bin/clangd"), "/usr/bin/clangd");
  await assert.rejects(() => adapter.resolveExecutable("C:\\clangd.exe"), (error) => error instanceof SubprocessError);
  assert.deepEqual(await adapter.terminalEnvironment(), { platform: "posix", defaultShell: "/bin/bash" });

  // Replace only the host spawn; the adapter still builds the WSL launch and pipe handle.
  /** @type {any} */
  let child;
  adapter.spawnImpl = /** @type {any} */ (() => {
    child = nodeSpawn(process.execPath, ["-e", "process.stdin.on('data', d => { process.stdout.write('echo:' + d); process.stderr.write('warn'); }); setTimeout(() => process.exit(0), 30);"]);
    return child;
  });
  await adapter.resolveExecutable("/usr/bin/fake-lsp");
  const handle = adapter.spawn(/** @type {any} */ ({
    argv: ["/usr/bin/fake-lsp", "--stdio"],
    cwd: "\\\\wsl.localhost\\Ubuntu\\home\\u\\proj",
    stdio: { stdin: "pipe", stdout: "pipe", stderr: { maxBytes: 1024 } },
    graceMs: 1000,
  }));
  assert.ok(handle.stdin !== undefined);
  assert.ok(handle.stdout !== undefined);
  assert.equal(handle.stderr, undefined);
  const stdout = await new Promise((resolve, reject) => {
    let text = "";
    handle.stdout?.setEncoding("utf8");
    handle.stdout?.on("data", (chunk) => { text += chunk; });
    handle.stdout?.on("end", () => resolve(text));
    handle.stdout?.on("error", reject);
    handle.stdin?.write("hello");
  });
  assert.equal(stdout, "echo:hello");
  const outcome = await handle.done;
  assert.deepEqual(outcome, { exitCode: 0, signal: null });
  assert.match(handle.collected.stderr?.readFrom(0).text ?? "", /warn/u);
  assert.equal(await handle.waitForExit(), true);
  await assert.rejects(() => adapter.spawnTerminal(), (error) => /** @type {any} */ (error).code === "SUBPROCESS_PTY_UNAVAILABLE");
});

test("LSP subprocess adapter fails closed when masks are missing/invalid and applies full denyReads/socketIsolation masks once prepared", async () => {
  resetWslLspConfinementCache();
  resetDenyReadsCache();
  resetSocketIsolationCache();
  /** @type {any} */
  let policy = { wslPath: "custom-wsl.exe", denyReads: ["~/.ssh"], socketIsolation: "off", interopVisibility: "visible", networkIsolation: "inherit", sandbox: true };
  const adapter = new WslLspSubprocess(/** @type {any} */ ({ get: (/** @type {string} */ name) => name === "wslEnvironmentPolicy" ? policy : undefined }), { wslPath: "wsl.exe" });
  await adapter.resolveExecutable("/usr/bin/fake-lsp");
  const spec = /** @type {any} */ ({
    argv: ["/usr/bin/fake-lsp", "--stdio"],
    cwd: "\\\\wsl.localhost\\Ubuntu\\home\\u\\proj",
    stdio: { stdin: "pipe", stdout: "pipe", stderr: { maxBytes: 1024 } },
    graceMs: 1000,
  });
  // Without resolved masks in cache, spawn() fails closed.
  assert.throws(() => adapter.spawn(spec), (error) => /** @type {any} */ (error).code === "SUBPROCESS_SPAWN_FAILED" && /denyReads/u.test(/** @type {any} */ (error).message));
  policy = { ...policy, denyReads: [], socketIsolation: "session-bus" };
  assert.throws(() => adapter.spawn(spec), (error) => /** @type {any} */ (error).code === "SUBPROCESS_SPAWN_FAILED" && /socketIsolation: session-bus/u.test(/** @type {any} */ (error).message));
  policy = { ...policy, denyReads: [], socketIsolation: "strict" };
  assert.throws(() => adapter.spawn(spec), (error) => /** @type {any} */ (error).code === "SUBPROCESS_SPAWN_FAILED" && /socketIsolation: strict/u.test(/** @type {any} */ (error).message));
  policy = { ...policy, denyReads: [], socketIsolation: "bogus" };
  assert.throws(() => adapter.spawn(spec), (error) => /** @type {any} */ (error).code === "SUBPROCESS_SPAWN_FAILED" && /invalid socketIsolation/u.test(/** @type {any} */ (error).message));

  // Balanced posture: session-bus socket masking works once prepared.
  policy = { wslPath: "custom-wsl.exe", denyReads: [], socketIsolation: "session-bus", interopVisibility: "visible", networkIsolation: "inherit", sandbox: true };
  adapter.probeSockets = async () => "R /run/user/1000\nU /run/user/1000/bus\n";
  await adapter.prepareConfinement("Ubuntu");
  /** @type {string[]} */
  let capturedArgs = [];
  let capturedFile = "";
  adapter.spawnImpl = /** @type {any} */ ((/** @type {string} */ file, /** @type {string[]} */ args) => {
    capturedFile = file;
    capturedArgs = args;
    return nodeSpawn(process.execPath, ["-e", "setTimeout(() => process.exit(0), 20)"]);
  });
  const balancedHandle = adapter.spawn(spec);
  assert.equal(capturedFile, "custom-wsl.exe", "shares wslPath from wslEnvironmentPolicy");
  assert.ok(capturedArgs.includes("/run/user/1000/bus"));
  assert.ok(!capturedArgs.includes("/run/WSL"));
  await balancedHandle.done;

  // Strict posture + denyReads (dir + file) applies all masks and filters /tmp entries.
  resetWslLspConfinementCache();
  resetDenyReadsCache();
  resetSocketIsolationCache();
  policy = { wslPath: "custom-wsl.exe", denyReads: ["~/.ssh", "/home/u/proj/secret.env", "/tmp/ignored"], socketIsolation: "strict", interopVisibility: "masked", networkIsolation: "none", sandbox: true };
  adapter.probeDenyReads = async () => "d /home/u/.ssh\nf /home/u/proj/secret.env\nf /tmp/ignored\n";
  adapter.probeSockets = async () => "R /run/user/1000\nI /run/WSL\nU /run/user/1000/bus\nS /run/docker.sock\n";
  await adapter.prepareConfinement("Ubuntu");
  const strictHandle = adapter.spawn(spec);
  assert.ok(capturedArgs.includes("--unshare-net"));
  assert.ok(capturedArgs.includes("/mnt"));
  assert.ok(capturedArgs.includes("/run/WSL"));
  assert.ok(capturedArgs.includes("/run/user/1000/bus"));
  assert.ok(capturedArgs.includes("/run/docker.sock"));
  assert.ok(capturedArgs.includes("/home/u/.ssh"));
  assert.ok(capturedArgs.includes("/home/u/proj/secret.env"));
  assert.ok(!capturedArgs.includes("/tmp/ignored"), "private /tmp hides host /tmp masks");
  await strictHandle.done;

  // Workspace itself hidden by denyReads refuses spawn.
  assert.throws(
    () => buildWslLspLaunch({ wslPath: "wsl.exe" }, spec, new Set(["/usr/bin/fake-lsp"]), {
      denyMasks: { dirs: ["/home/u/proj"], files: [] },
    }),
    (error) => /** @type {any} */ (error).code === "SUBPROCESS_SPAWN_FAILED" && /hidden by denyReads/u.test(/** @type {any} */ (error).message),
  );

  // Static-only policy still mirrors drive/network masks without probes.
  policy = { denyReads: [], socketIsolation: "off", interopVisibility: "masked", networkIsolation: "none", sandbox: true };
  const staticHandle = adapter.spawn(spec);
  assert.ok(capturedArgs.includes("--unshare-net"));
  assert.ok(capturedArgs.includes("/mnt"));
  await staticHandle.done;
  resetWslLspConfinementCache();
  resetDenyReadsCache();
  resetSocketIsolationCache();
});

test("LSP fs adapter maps placeholder files to distro paths and reads through the exec-host daemon", { skip: process.platform === "win32" ? "POSIX temp paths back this fixture; Windows runs pure adapter tests" : false }, async () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "dsh-lsp-wsl-")));
  const repo = join(root, "repo");
  const store = join(root, "store");
  const id = "0123456789abcdef";
  const placeholder = join(store, id, "repo");
  mkdirSync(repo, { recursive: true });
  mkdirSync(placeholder, { recursive: true });
  writeFileSync(join(repo, "a.ts"), "export const x = 1;\n");
  writeFileSync(join(repo, "secret.txt"), "hidden\n");
  writeFileSync(join(store, `${id}.json`), JSON.stringify({ host: "wsl-ubuntu", cwd: repo, directory: "repo" }));
  /** @type {any[]} */
  const calls = [];
  const fakeExecHosts = {
    handle: (/** @type {string} */ name) => name,
    define: (/** @type {(args: any, env: any) => Promise<any>} */ fn) => {
      return async (/** @type {unknown} */ handle, /** @type {any} */ args, /** @type {any} */ options) => {
        calls.push({ handle, args, options });
        return fn(args, {
          fs: nodeFs,
          path: posix,
          cwd: "/",
          signal: options?.signal ?? new AbortController().signal,
          files: {
            async resolve(/** @type {string} */ p) { return { path: p }; },
            processPath(/** @type {{ path?: string } | string} */ target) { return typeof target === "string" ? target : String(target.path ?? ""); },
            async stat(/** @type {{ path?: string } | string} */ target) {
              const p = typeof target === "string" ? target : String(target.path ?? "");
              try {
                const info = await nodeFs.stat(p);
                return { type: info.isFile() ? "file" : info.isDirectory() ? "directory" : "other", size: info.size, version: `${info.size}:${Math.trunc(info.mtimeMs)}` };
              } catch {
                return undefined;
              }
            },
            async readBytes(/** @type {{ path?: string } | string} */ target) {
              const p = typeof target === "string" ? target : String(target.path ?? "");
              return new Uint8Array(await nodeFs.readFile(p));
            },
          },
        });
      };
    },
  };
  const ctx = { get: (/** @type {string} */ name) => name === "execHosts" ? fakeExecHosts : undefined };
  try {
    const fs = new WslLspFileSystem(/** @type {any} */ (ctx), { remoteWorkspaceStore: store });
    const workspace = await fs.resolve(placeholder);
    assert.equal(workspace.targetKey, "\\\\wsl.localhost\\ubuntu" + repo.replaceAll("/", "\\"));
    assert.equal(fs.fileUrl(workspace), linuxFileUrl(repo));
    assert.equal(fs.processPath(workspace), String(workspace.targetKey));
    const child = await fs.resolve("a.ts", { cwd: fs.processPath(workspace) });
    assert.equal(fs.contains(workspace, child), true);
    assert.equal(fs.fileUrl(child), linuxFileUrl(join(repo, "a.ts")));
    const info = await fs.stat(child, new AbortController().signal);
    assert.equal(info?.type, "file");
    assert.ok((info?.size ?? 0) > 0);
    const chunks = [];
    for await (const chunk of await fs.streamText(child, new AbortController().signal)) chunks.push(chunk);
    assert.equal(chunks.join(""), "export const x = 1;\n");
    // All daemon runs are confined to read-only workspace checks.
    assert.ok(calls.length >= 2);
    assert.ok(calls.every((call) => call.options?.sandbox === undefined || call.options.sandbox.mode === "read-only"));
    assert.ok(calls.every((call) => call.options?.sandbox === undefined || call.options.sandbox.workspaceRoot === repo));

    const missing = await fs.resolve("missing.ts", { cwd: fs.processPath(workspace) });
    assert.equal(await fs.stat(missing), undefined);
    const escape = await fs.resolve("../secret.txt", { cwd: fs.processPath(workspace) }).then(() => undefined, (error) => error);
    assert.ok(escape instanceof FsError);
    const absolute = await fs.resolve(join(repo, "a.ts"));
    assert.equal(absolute.displayPath, join(repo, "a.ts"));
    await assert.rejects(() => fs.resolve(join(root, "outside.ts")), (error) => error instanceof FsError);
    await assert.rejects(() => fs.writeText(), (error) => error instanceof FsError);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("LSP fs adapter fails closed for non-WSL markers and unreadable markers", { skip: process.platform === "win32" ? "POSIX temp paths back this fixture; Windows runs pure adapter tests" : false }, async () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "dsh-lsp-wsl-neg-")));
  const repo = join(root, "repo");
  const store = join(root, "store");
  const id = "0123456789abcdef";
  const placeholder = join(store, id, "repo");
  mkdirSync(repo, { recursive: true });
  mkdirSync(placeholder, { recursive: true });
  writeFileSync(join(store, `${id}.json`), JSON.stringify({ host: "ssh-box", cwd: repo, directory: "repo" }));
  const fakeExecHosts = { handle: (/** @type {string} */ name) => name, define: () => async () => { throw new Error("must not execute"); } };
  const ctx = { get: (/** @type {string} */ name) => name === "execHosts" ? fakeExecHosts : undefined };
  try {
    const fs = new WslLspFileSystem(/** @type {any} */ (ctx), { remoteWorkspaceStore: store });
    await assert.rejects(() => fs.resolve(placeholder), (error) => error instanceof FsError && /only serves WSL execution hosts/u.test(error.message));
    writeFileSync(join(store, `${id}.json`), "{not-json");
    await assert.rejects(() => fs.resolve(placeholder), (error) => error instanceof FsError);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

const FAKE_LSP_SERVER = [
  "let buf = Buffer.alloc(0);",
  "let opened = null;",
  "function send(msg) {",
  "  const body = Buffer.from(JSON.stringify(msg));",
  "  process.stdout.write(`Content-Length: ${body.length}\\r\\n\\r\\n`);",
  "  process.stdout.write(body);",
  "}",
  "process.stdin.on('data', chunk => {",
  "  buf = Buffer.concat([buf, chunk]);",
  "  for (;;) {",
  "    const end = buf.indexOf('\\r\\n\\r\\n');",
  "    if (end < 0) return;",
  "    const header = buf.subarray(0, end).toString('utf8');",
  "    const match = /Content-Length: (\\d+)/i.exec(header);",
  "    if (!match) return;",
  "    const length = Number(match[1]);",
  "    if (buf.length < end + 4 + length) return;",
  "    const body = buf.subarray(end + 4, end + 4 + length).toString('utf8');",
  "    buf = buf.subarray(end + 4 + length);",
  "    const msg = JSON.parse(body);",
  "    if (msg.method === 'initialize') send({ jsonrpc: '2.0', id: msg.id, result: { capabilities: { textDocumentSync: 1, definitionProvider: true } } });",
  "    else if (msg.method === 'textDocument/didOpen') opened = msg.params.textDocument;",
  "    else if (msg.method === 'textDocument/definition') send({ jsonrpc: '2.0', id: msg.id, result: [{ uri: opened?.uri, range: { start: { line: 0, character: 0 }, end: { line: 0, character: 6 } } }] });",
  "    else if (msg.method === 'shutdown') send({ jsonrpc: '2.0', id: msg.id, result: null });",
  "    else if (msg.method === 'exit') process.exit(0);",
  "    else if (msg.id !== undefined) send({ jsonrpc: '2.0', id: msg.id, result: null });",
  "  }",
  "});",
  "process.stdin.resume();",
].join("\n");

test("upstream lsp-stdio queries the WSL fs adapter and returns POSIX workspace URIs", { skip: process.platform === "win32" ? "fixture uses POSIX temp paths and the local node executable" : false }, async () => {
  const { Context } = await import("@deepseek-ai/cordis");
  const { default: Lsp } = await import("@deepseek-ai/dsh-lsp");
  const LspLocal = await import("@deepseek-ai/dsh-lsp-stdio");
  const root = realpathSync(mkdtempSync(join(tmpdir(), "dsh-lsp-e2e-")));
  const repo = join(root, "repo");
  const store = join(root, "store");
  const id = "0123456789abcdef";
  const placeholder = join(store, id, "repo");
  mkdirSync(repo, { recursive: true });
  mkdirSync(placeholder, { recursive: true });
  writeFileSync(join(repo, "a.ts"), "export const x = 1;\n");
  writeFileSync(join(store, `${id}.json`), JSON.stringify({ host: "wsl-ubuntu", cwd: repo, directory: "repo" }));
  const serverScript = join(root, "fake-lsp.mjs");
  writeFileSync(serverScript, FAKE_LSP_SERVER);
  /** @type {any[]} */
  const calls = [];
  const fakeExecHosts = {
    handle: (/** @type {string} */ name) => name,
    define: (/** @type {(args: any, env: any) => Promise<any>} */ fn) => async (/** @type {unknown} */ handle, /** @type {any} */ args, /** @type {any} */ options) => {
      calls.push({ handle, args, options });
      return fn(args, {
        fs: nodeFs,
        path: posix,
        cwd: "/",
        signal: options?.signal ?? new AbortController().signal,
        files: {
          async resolve(/** @type {string} */ p) { return { path: p }; },
          processPath(/** @type {{ path?: string } | string} */ target) { return typeof target === "string" ? target : String(target.path ?? ""); },
          async stat(/** @type {{ path?: string } | string} */ target) {
            const p = typeof target === "string" ? target : String(target.path ?? "");
            try {
              const info = await nodeFs.stat(p);
              return { type: info.isFile() ? "file" : info.isDirectory() ? "directory" : "other", size: info.size, version: `${info.size}:${Math.trunc(info.mtimeMs)}` };
            } catch {
              return undefined;
            }
          },
          async readBytes(/** @type {{ path?: string } | string} */ target) {
            const p = typeof target === "string" ? target : String(target.path ?? "");
            return new Uint8Array(await nodeFs.readFile(p));
          },
        },
      });
    },
  };
  const ctx = new Context();
  try {
    const fsAdapter = new WslLspFileSystem(/** @type {any} */ ({ get: (/** @type {string} */ name) => name === "execHosts" ? fakeExecHosts : undefined }), { remoteWorkspaceStore: store });
    ctx.provide("fs", /** @type {any} */ (fsAdapter));
    const adapter = new WslLspSubprocess(ctx, { wslPath: "wsl.exe" });
    adapter.spawnImpl = /** @type {any} */ ((/** @type {string} */ _file, /** @type {string[]} */ args, /** @type {any} */ options) => {
      // Keep the adapter's pipe/collector glue but run the fixture on the test host node.
      void args;
      return nodeSpawn(process.execPath, [serverScript], { cwd: options.cwd, env: options.env, stdio: ["pipe", "pipe", "pipe"] });
    });
    ctx.provide("subprocess", /** @type {any} */ (adapter));
    await ctx.plugin(Lsp);
    await ctx.plugin(LspLocal, {
      servers: {
        fake: {
          command: process.execPath,
          args: [serverScript],
          extensionToLanguage: { ".ts": "typescript" },
        },
      },
    });
    const result = await ctx.lsp.query({
      operation: "goToDefinition",
      filePath: "a.ts",
      position: { line: 0, character: 0 },
      workspaceRoot: placeholder,
    });
    assert.equal(result.kind, "locations");
    assert.equal(result.resolvedWorkspaceUri, linuxFileUrl(repo));
    assert.equal(result.locations[0]?.uri, linuxFileUrl(join(repo, "a.ts")));
    assert.ok(calls.length >= 2);
    assert.ok(calls.every((call) => call.options?.sandbox === undefined || call.options.sandbox.mode === "read-only"));
  } finally {
    await ctx.fiber.dispose();
    rmSync(root, { recursive: true, force: true });
  }
});

test("LSP fs adapter resolves UNC/POSIX paths and fails closed on invalid locations", async () => {
  /** @type {Record<string, unknown>} */
  const registry = {
    get: (/** @type {string} */ handle) => {
      if (handle === "box" || handle === "wsl-ubuntu") return { displayName: "  Ubuntu  " };
      if (handle === "spaced") return { displayName: "not a distro" };
      return undefined;
    },
  };
  addConfinedHandle(/** @type {any} */ (registry), "box");
  const ctx = { get: (/** @type {string} */ name) => name === "execHosts" ? registry : undefined };
  const fs = /** @type {any} */ (new WslLspFileSystem(/** @type {any} */ (ctx), { remoteWorkspaceStore: "/nonexistent-store" }));
  assert.throws(() => fs.registerRoot("wsl-ubuntu", "relative"), (error) => error instanceof FsError && /not a WSL POSIX path/u.test(error.message));
  assert.throws(() => fs.registerRoot("ssh-box", "/home/u/proj"), (error) => error instanceof FsError && /only serves WSL/u.test(error.message));
  const confined = fs.registerRoot("box", "/home/u/./proj");
  const again = fs.registerRoot("box", "/home/u/proj");
  assert.equal(confined, again, "an identical root reuses its record");
  assert.equal(confined.distro, "Ubuntu", "confined non-wsl handles resolve through the registry display name");
  assert.throws(() => fs.registerRoot("spaced", "/home/u/proj"), (error) => error instanceof FsError && /only serves WSL/u.test(error.message));
  const inside = await fs.resolve("\\\\wsl.localhost\\Ubuntu\\home\\u\\proj\\a.ts");
  assert.equal(inside.displayPath, "/home/u/proj/a.ts");
  await assert.rejects(() => fs.resolve("\\\\wsl.localhost\\Ubuntu\\etc\\passwd"), (error) => error instanceof FsError && /outside any WSL remote workspace/u.test(error.message));
  await assert.rejects(() => fs.resolve(""), (error) => error instanceof FsError);
  await assert.rejects(() => fs.resolve("a\0b"), (error) => error instanceof FsError);
  await assert.rejects(() => fs.resolve("a.ts"), (error) => error instanceof FsError && /without a workspace/u.test(error.message));
  const relative = await fs.resolve("a.ts", { cwd: "/home/u/proj" });
  assert.equal(relative.displayPath, "/home/u/proj/a.ts");
  await assert.rejects(() => fs.resolve("../outside.ts", { cwd: "/home/u/proj" }), (error) => error instanceof FsError && /escapes the WSL workspace/u.test(error.message));
  await assert.rejects(() => fs.resolve("a.ts", { cwd: "/etc" }), (error) => error instanceof FsError && /not a WSL remote workspace/u.test(error.message));
  assert.throws(() => fs.fileUrl(/** @type {any} */ ({ targetKey: "C:\\local\\x", displayPath: "x" })), (error) => error instanceof FsError && /not a WSL path/u.test(error.message));
  await assert.rejects(() => fs.readText(), (error) => error instanceof FsError && /read-only/u.test(error.message));
  await assert.rejects(() => fs.readBytes(), (error) => error instanceof FsError && /read-only/u.test(error.message));
  await assert.rejects(() => fs.writeText(), (error) => error instanceof FsError && /does not allow writes/u.test(error.message));

  // Non-WSL handle with a display name: isWslHost must reject it.
  const plainRegistry = { get: (/** @type {string} */ handle) => handle === "box" ? { displayName: "ubuntu" } : undefined };
  const plainFs = /** @type {any} */ (new WslLspFileSystem(/** @type {any} */ ({ get: (/** @type {string} */ name) => name === "execHosts" ? plainRegistry : undefined }), { remoteWorkspaceStore: "/nonexistent-store" }));
  assert.throws(() => plainFs.registerRoot("box", "/home/u/proj"), (error) => error instanceof FsError && /only serves WSL/u.test(error.message));

  // A context whose getter breaks between resolveDistro and isWslHost fails closed.
  let reads = 0;
  const getterCtx = {};
  Object.defineProperty(getterCtx, "get", {
    get() {
      reads += 1;
      if (reads === 1) return (/** @type {string} */ name) => name === "execHosts" ? plainRegistry : undefined;
      throw new Error("getter broke");
    },
  });
  const brokenHost = /** @type {any} */ (new WslLspFileSystem(/** @type {any} */ (getterCtx), { remoteWorkspaceStore: "/nonexistent-store" }));
  assert.throws(() => brokenHost.registerRoot("box", "/home/u/proj"), (error) => error instanceof FsError && /only serves WSL/u.test(error.message));

  // resolveDistro falls back to the wsl-<distro> handle when the registry get throws.
  const throwingRegistry = { get() { throw new Error("registry broke"); } };
  const fallbackFs = /** @type {any} */ (new WslLspFileSystem(/** @type {any} */ ({ get: (/** @type {string} */ name) => name === "execHosts" ? throwingRegistry : undefined }), { remoteWorkspaceStore: "/nonexistent-store" }));
  assert.equal(fallbackFs.registerRoot("wsl-ubuntu", "/home/u/proj").distro, "ubuntu");

  // serviceOf / clientFor fail closed when the registry cannot be reached or read.
  const noGetFs = /** @type {any} */ (new WslLspFileSystem(/** @type {any} */ ({}), { remoteWorkspaceStore: "/nonexistent-store" }));
  noGetFs.registerRoot("wsl-ubuntu", "/home/u/proj");
  await assert.rejects(
    () => noGetFs.stat({ targetKey: "\\\\wsl.localhost\\ubuntu\\home\\u\\proj\\a.ts", displayPath: "/home/u/proj/a.ts" }),
    (error) => error instanceof FsError && /cannot reach the WSL execution-host registry/u.test(error.message),
  );
  const throwingCtx = { get() { throw new Error("ctx broke"); } };
  const throwingFs = /** @type {any} */ (new WslLspFileSystem(/** @type {any} */ (throwingCtx), { remoteWorkspaceStore: "/nonexistent-store" }));
  throwingFs.registerRoot("wsl-ubuntu", "/home/u/proj");
  await assert.rejects(
    () => throwingFs.stat({ targetKey: "\\\\wsl.localhost\\ubuntu\\home\\u\\proj\\a.ts", displayPath: "/home/u/proj/a.ts" }),
    (error) => error instanceof FsError && /cannot reach the WSL execution-host registry/u.test(error.message),
  );

  // Lifecycle rows mount the scoped fs provider.
  /** @type {{ name: string, value: unknown } | undefined} */
  let provided;
  const rowCtx = { provide: (/** @type {string} */ name, /** @type {unknown} */ value) => { provided = { name, value }; } };
  const created = createWslLspFileSystem(/** @type {any} */ (rowCtx), { remoteWorkspaceStore: "/x" });
  assert.ok(created instanceof WslLspFileSystem);
  applyLspFs(/** @type {any} */ (rowCtx), { remoteWorkspaceStore: "/x" });
  assert.equal(provided?.name, "fs");
  assert.ok(provided?.value instanceof WslLspFileSystem);
  new WslLspFsRow(/** @type {any} */ (rowCtx), { remoteWorkspaceStore: "/x" });
  assert.ok(provided?.value instanceof WslLspFileSystem);
});

test("LSP fs adapter maps placeholder cwds and reports stream read failures", { skip: process.platform === "win32" ? "POSIX temp paths back this fixture" : false }, async () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "dsh-lsp-fs-cov-")));
  const repo = join(root, "repo");
  const store = join(root, "store");
  const outside = join(root, "outside");
  const id = "0123456789abcdef";
  const placeholder = join(store, id, "repo");
  mkdirSync(repo, { recursive: true });
  mkdirSync(placeholder, { recursive: true });
  mkdirSync(outside, { recursive: true });
  writeFileSync(join(repo, "a.ts"), "export const x = 1;\n");
  writeFileSync(join(store, `${id}.json`), JSON.stringify({ host: "wsl-ubuntu", cwd: repo, directory: "repo" }));
  const registry = { handle: (/** @type {string} */ name) => name, define: () => async () => { throw new Error("daemon must not run"); } };
  const ctx = { get: (/** @type {string} */ name) => name === "execHosts" ? registry : undefined };
  try {
    const fs = /** @type {any} */ (new WslLspFileSystem(/** @type {any} */ (ctx), { remoteWorkspaceStore: store }));
    const workspace = await fs.resolve(placeholder);
    const child = await fs.resolve("a.ts", { cwd: placeholder });
    assert.equal(child.displayPath, join(repo, "a.ts"));
    await assert.rejects(() => fs.resolve("../secret.txt", { cwd: placeholder }), (error) => error instanceof FsError && /escapes the WSL workspace/u.test(error.message));
    await assert.rejects(() => fs.resolve("a.ts", { cwd: outside }), (error) => error instanceof FsError && /not a WSL remote workspace/u.test(error.message));
    await assert.rejects(() => fs.stat({ targetKey: "\\\\wsl.localhost\\ubuntu\\etc\\passwd", displayPath: "/etc/passwd" }), (error) => error instanceof FsError && /outside any WSL workspace/u.test(error.message));
    const key = `wsl-ubuntu\0${repo}`;
    fs.clients.set(key, /** @type {any} */ ({ readText: async () => { throw new FsError("daemon failed", "FS_IO_ERROR"); } }));
    await assert.rejects(() => fs.streamText(child), (error) => error instanceof FsError && error.code === "FS_IO_ERROR" && /daemon failed/u.test(error.message));
    fs.clients.set(key, /** @type {any} */ ({ readText: async () => { throw new Error("plain failure"); } }));
    await assert.rejects(() => fs.streamText(child), (error) => error instanceof FsError && /LSP could not read.*plain failure/u.test(error.message));
    for (const [kind, code] of [["missing", "FS_NOT_FOUND"], ["not-file", "FS_NOT_REGULAR_FILE"], ["too-large", "FS_TOO_LARGE"]]) {
      fs.clients.set(key, /** @type {any} */ ({ readText: async () => ({ kind }) }));
      await assert.rejects(() => fs.streamText(child), (error) => error instanceof FsError && error.code === code);
    }
    fs.clients.set(key, /** @type {any} */ ({ statPath: async () => ({ exists: true, type: "file" }) }));
    const stat = await fs.stat(workspace);
    assert.equal(stat?.type, "file");
    assert.equal(String(stat?.version), "file:");
    assert.equal(fs.contains(workspace, workspace), true);
    assert.equal(fs.contains(workspace, /** @type {any} */ ({ targetKey: "\\\\wsl.localhost\\other\\home\\x", displayPath: "/home/x" })), false);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("LSP subprocess validates argv/stdio and covers policy, spawn, terminate, abort, and exit paths", async () => {
  assert.throws(() => validateWslLspCommand("/usr/../bin/clangd"), (error) => error instanceof SubprocessError && error.code === "SUBPROCESS_INVALID_ARGV");
  const allowed = new Set(["/usr/bin/fake-lsp"]);
  const spec = /** @type {any} */ ({
    argv: ["/usr/bin/fake-lsp", "--stdio"],
    cwd: "\\\\wsl.localhost\\Ubuntu\\home\\u\\proj",
    stdio: { stdin: "pipe", stdout: "pipe", stderr: { maxBytes: 1024 } },
    graceMs: 1000,
  });
  assert.throws(() => buildWslLspLaunch({ wslPath: "wsl.exe" }, /** @type {any} */ ({ ...spec, argv: [] }), allowed), (error) => error instanceof SubprocessError && /non-empty argv/u.test(error.message));
  assert.throws(() => buildWslLspLaunch({ wslPath: "wsl.exe" }, /** @type {any} */ ({ ...spec, argv: ["/usr/bin/fake-lsp", 7] }), allowed), (error) => error instanceof SubprocessError && /single-line strings/u.test(error.message));
  assert.throws(() => buildWslLspLaunch({ wslPath: "wsl.exe" }, /** @type {any} */ ({ ...spec, argv: ["/usr/bin/fake-lsp", "a\0b"] }), allowed), (error) => error instanceof SubprocessError);
  assert.throws(() => buildWslLspLaunch({ wslPath: "wsl.exe" }, /** @type {any} */ ({ ...spec, cwd: "\\\\wsl.localhost\\   \\home" }), allowed), (error) => error instanceof SubprocessError && /cannot be parsed/u.test(error.message));
  assert.throws(() => buildWslLspLaunch({ wslPath: "wsl.exe" }, /** @type {any} */ ({ ...spec, stdio: { stdin: "pipe", stdout: "pipe", stderr: null } }), allowed), (error) => error instanceof SubprocessError && /positive maxBytes/u.test(error.message));
  assert.throws(() => buildWslLspLaunch({ wslPath: "wsl.exe" }, /** @type {any} */ ({ ...spec, stdio: { stdin: "pipe", stdout: "pipe", stderr: { maxBytes: 0 } } }), allowed), (error) => error instanceof SubprocessError);
  assert.throws(() => buildWslLspLaunch({ wslPath: "wsl.exe" }, /** @type {any} */ ({ ...spec, stdio: { stdin: "pipe", stdout: "pipe", stderr: { maxBytes: 16 }, control: {} } }), allowed), (error) => error instanceof SubprocessError && /control channel/u.test(error.message));

  const throwingCtx = { get() { throw new Error("ctx broke"); } };
  const adapter = /** @type {any} */ (new WslLspSubprocess(/** @type {any} */ (throwingCtx), { wslPath: "wsl.exe" }));
  assert.equal(adapter.environmentPolicy(), undefined);
  await adapter.resolveExecutable("/usr/bin/fake-lsp");
  adapter.spawnImpl = /** @type {any} */ (() => { throw new Error("spawn denied"); });
  assert.throws(() => adapter.spawn(spec), (error) => error instanceof SubprocessError && error.code === "SUBPROCESS_SPAWN_FAILED" && /spawn denied/u.test(error.message));
  adapter.spawnImpl = /** @type {any} */ (() => { throw "raw spawn failure"; });
  assert.throws(() => adapter.spawn(spec), (error) => error instanceof SubprocessError && /raw spawn failure/u.test(error.message));

  /** @param {{ kill?: () => boolean }} [options] @returns {any} */
  const fakeChild = (options = {}) => {
    const child = /** @type {any} */ (new EventEmitter());
    child.stdin = null;
    child.stdout = null;
    child.stderr = new EventEmitter();
    child.kill = options.kill ?? (() => true);
    return child;
  };
  // terminate swallows a kill failure; a later error/close is ignored once settled.
  const throwingKill = fakeChild({ kill: () => { throw new Error("already gone"); } });
  adapter.spawnImpl = /** @type {any} */ (() => throwingKill);
  const handle1 = adapter.spawn(spec);
  handle1.terminate();
  throwingKill.emit("close", 0, null);
  assert.deepEqual(await handle1.done, { exitCode: 0, signal: null });
  throwingKill.emit("error", new Error("late error"));
  throwingKill.emit("close", 1, null);

  // A spawned child error rejects done and detaches the abort listener.
  const errorChild = fakeChild();
  adapter.spawnImpl = /** @type {any} */ (() => errorChild);
  const ac = new AbortController();
  const errorHandle = adapter.spawn({ ...spec, signal: ac.signal });
  const rejected = errorHandle.done;
  errorChild.emit("error", new Error("child exploded"));
  await assert.rejects(rejected, /child exploded/u);
  errorChild.emit("close", 0, null);

  // Pre-aborted signals terminate immediately; live signals terminate on abort.
  const preAborted = new AbortController();
  preAborted.abort();
  let kills = 0;
  const killedChild = fakeChild({ kill: () => { kills += 1; return true; } });
  adapter.spawnImpl = /** @type {any} */ (() => killedChild);
  const abortedHandle = adapter.spawn({ ...spec, signal: preAborted.signal });
  assert.equal(kills, 1);
  killedChild.emit("close", 0, null);
  await abortedHandle.done;
  const liveAbort = new AbortController();
  const liveChild = fakeChild({ kill: () => { kills += 1; return true; } });
  adapter.spawnImpl = /** @type {any} */ (() => liveChild);
  const liveHandle = adapter.spawn({ ...spec, signal: liveAbort.signal });
  liveAbort.abort();
  assert.equal(kills, 2);
  const liveWait = liveHandle.waitForExit();
  liveChild.emit("close", 0, null);
  assert.equal(await liveWait, true);
  await liveHandle.done;

  // waitForExit reports an already aborted wait signal and resolves true on close.
  const waitAbort = new AbortController();
  const waitChild = fakeChild();
  adapter.spawnImpl = /** @type {any} */ (() => waitChild);
  const waitHandle = adapter.spawn(spec);
  waitAbort.abort();
  assert.equal(await waitHandle.waitForExit(waitAbort.signal), false);
  waitChild.emit("close", 2, null);
  assert.equal(await waitHandle.waitForExit(), true);
  assert.deepEqual(await waitHandle.done, { exitCode: 2, signal: null });

  // The stderr tail collector drops old bytes from full chunks and partial chunks.
  const collectorAdapter = new WslLspSubprocess(/** @type {any} */ ({}), { wslPath: "wsl.exe" });
  await collectorAdapter.resolveExecutable("/usr/bin/fake-lsp");
  const collectorChild = fakeChild();
  collectorAdapter.spawnImpl = /** @type {any} */ (() => collectorChild);
  const collected = collectorAdapter.spawn({ ...spec, stdio: { ...spec.stdio, stderr: { maxBytes: 1 } } });
  /** @type {any} */ (collectorChild.stderr).emit("data", Buffer.from("ab"));
  /** @type {any} */ (collectorChild.stderr).emit("data", Buffer.from("c"));
  collectorChild.emit("close", 0, null);
  await collected.done;
  const tail = /** @type {any} */ (collected.collected.stderr).readFrom(0);
  assert.equal(tail.text, "c");
  assert.equal(tail.lossy, true);

  // Lifecycle rows mount the scoped subprocess provider.
  /** @type {{ name: string, value: unknown } | undefined} */
  let provided;
  const rowCtx = { provide: (/** @type {string} */ name, /** @type {unknown} */ value) => { provided = { name, value }; } };
  applyLspSubprocess(/** @type {any} */ (rowCtx), { wslPath: "wsl.exe" });
  assert.equal(provided?.name, "subprocess");
  assert.ok(provided?.value instanceof WslLspSubprocess);
  new WslLspSubprocessRow(/** @type {any} */ (rowCtx), { wslPath: "wsl.exe" });
  assert.ok(provided?.value instanceof WslLspSubprocess);
});

test("lsp-confinement helpers handle path selection, private /tmp filtering, cache TTL, and AsyncLocalStorage", async () => {
  resetWslLspConfinementCache();
  resetDenyReadsCache();
  resetSocketIsolationCache();
  assert.equal(normalizeLspSocketIsolation(undefined), "off");
  assert.equal(normalizeLspSocketIsolation("session-bus"), "session-bus");
  assert.equal(normalizeLspSocketIsolation("strict"), "strict");
  assert.throws(() => normalizeLspSocketIsolation("invalid"), /invalid socketIsolation/u);

  assert.equal(resolveLspWslPath("override-wsl.exe", { wslPath: "policy-wsl.exe" }), "override-wsl.exe");
  assert.equal(resolveLspWslPath("wsl.exe", { wslPath: "policy-wsl.exe" }), "policy-wsl.exe");
  assert.equal(resolveLspWslPath("", { wslPath: "policy-wsl.exe" }), "policy-wsl.exe");
  assert.equal(resolveLspWslPath("", undefined), "wsl.exe");

  assert.equal(policyNeedsDynamicMasks(undefined), false);
  assert.equal(policyNeedsDynamicMasks({ denyReads: [], socketIsolation: "off" }), false);
  assert.equal(policyNeedsDynamicMasks({ denyReads: ["~/.ssh"], socketIsolation: "off" }), true);
  assert.equal(policyNeedsDynamicMasks({ denyReads: [], socketIsolation: "session-bus" }), true);

  assert.deepEqual(
    filterMasksUnderPrivateTmp({
      maskWindowsDrive: true,
      unshareNet: true,
      denyMasks: { dirs: ["/home/u/.ssh", "/tmp/secret-dir"], files: ["/home/u/.env", "/tmp/secret.env"] },
      socketMasks: ["/run/user/1000/bus", "/tmp/bus.sock"],
      maskInterop: true,
    }),
    {
      maskWindowsDrive: true,
      unshareNet: true,
      denyMasks: { dirs: ["/home/u/.ssh"], files: ["/home/u/.env"] },
      socketMasks: ["/run/user/1000/bus"],
      maskInterop: true,
    },
  );

  // Undefined / static policies return immediately without cache entries.
  assert.equal((await prepareWslLspConfinement({ wslPath: "wsl.exe", distro: "Ubuntu", policy: undefined })).maskWindowsDrive, false);
  assert.equal(getCachedWslLspConfinement("wsl.exe", "Ubuntu", undefined)?.unshareNet, false);
  const staticPolicy = { interopVisibility: /** @type {const} */ ("masked"), networkIsolation: /** @type {const} */ ("none"), denyReads: [], socketIsolation: "off" };
  assert.deepEqual(await prepareWslLspConfinement({ wslPath: "wsl.exe", distro: "Ubuntu", policy: staticPolicy }), {
    maskWindowsDrive: true,
    unshareNet: true,
    denyMasks: { dirs: [], files: [] },
    socketMasks: [],
    maskInterop: false,
  });

  // Remember + TTL hit vs expiry.
  const dynPolicy = { wslPath: "wsl.exe", denyReads: ["/home/u/.ssh"], socketIsolation: "strict", interopVisibility: /** @type {const} */ ("masked"), networkIsolation: /** @type {const} */ ("inherit") };
  const sample = { maskWindowsDrive: true, unshareNet: false, denyMasks: { dirs: ["/home/u/.ssh"], files: [] }, socketMasks: ["/run/WSL"], maskInterop: true };
  rememberWslLspConfinement("wsl.exe", "Ubuntu", dynPolicy, sample, 1_000);
  assert.deepEqual(getCachedWslLspConfinement("wsl.exe", "ubuntu", dynPolicy, 1_000 + LSP_CONFINEMENT_TTL_MS - 1), sample);
  assert.equal(getCachedWslLspConfinement("wsl.exe", "ubuntu", dynPolicy, 1_000 + LSP_CONFINEMENT_TTL_MS), undefined);

  // Failed probes do not populate cache.
  await assert.rejects(() => prepareWslLspConfinement({
    wslPath: "wsl.exe",
    distro: "Debian",
    policy: dynPolicy,
    runDenyReads: async () => { throw new Error("probe down"); },
    runSockets: async () => "R /run/user/1000\n",
  }), /probe down/u);
  assert.equal(getCachedWslLspConfinement("wsl.exe", "Debian", dynPolicy), undefined);

  // AsyncLocalStorage binding propagates across awaits.
  assert.equal(currentWslLspContext(), undefined);
  const ctxVal = { handleId: "wsl-ubuntu", hostCwd: "/home/u/wt", workspaceRoot: "/home/u/repo", localRoot: "/store/id/repo" };
  const seen = await runWithWslLspContext(ctxVal, async () => {
    await new Promise((resolve) => setTimeout(resolve, 1));
    return currentWslLspContext();
  });
  assert.deepEqual(seen, ctxVal);
  assert.equal(currentWslLspContext(), undefined);

  // Default .mjs probe fallback executes script path through node.
  const dir = mkdtempSync(join(tmpdir(), "dsh-lsp-conf-mjs-"));
  try {
    const fakeWsl = join(dir, "fake-wsl.mjs");
    writeFileSync(fakeWsl, 'process.stdout.write("R /run/user/1000\\nU /run/user/1000/bus\\n");\n');
    const resolved = await prepareWslLspConfinement({
      wslPath: fakeWsl,
      distro: "Alpine",
      policy: { wslPath: fakeWsl, denyReads: [], socketIsolation: "session-bus" },
    });
    assert.deepEqual(resolved.socketMasks, ["/run/user/1000/bus"]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
    resetWslLspConfinementCache();
    resetDenyReadsCache();
    resetSocketIsolationCache();
  }
});

test("lsp-fs-wsl enforces denyReads (including symlink targets), fails closed on probe errors, and pre-warms Strict LSP end-to-end", { skip: process.platform === "win32" ? "fixture uses POSIX temp paths and node" : false }, async () => {
  resetWslLspConfinementCache();
  resetDenyReadsCache();
  resetSocketIsolationCache();
  const { Context } = await import("@deepseek-ai/cordis");
  const { default: Lsp } = await import("@deepseek-ai/dsh-lsp");
  const LspLocal = await import("@deepseek-ai/dsh-lsp-stdio");
  const root = realpathSync(mkdtempSync(join(tmpdir(), "dsh-lsp-deny-e2e-")));
  const repo = join(root, "repo");
  const store = join(root, "store");
  const id = "0123456789abcdef";
  const placeholder = join(store, id, "repo");
  const secretPath = join(repo, "secret.env");
  const aliasPath = join(repo, "alias.ts");
  const allowedPath = join(repo, "a.ts");
  mkdirSync(repo, { recursive: true });
  mkdirSync(placeholder, { recursive: true });
  writeFileSync(allowedPath, "export const x = 1;\n");
  writeFileSync(secretPath, "SECRET=42\n");
  symlinkSync(secretPath, aliasPath);
  writeFileSync(join(store, `${id}.json`), JSON.stringify({ host: "wsl-ubuntu", cwd: repo, directory: "repo" }));
  const serverScript = join(root, "fake-lsp.mjs");
  writeFileSync(serverScript, FAKE_LSP_SERVER);
  const fakeExecHosts = {
    handle: (/** @type {string} */ name) => name,
    define: (/** @type {(args: any, env: any) => Promise<any>} */ fn) => async (/** @type {unknown} */ _handle, /** @type {any} */ args, /** @type {any} */ options) => fn(args, {
      fs: nodeFs,
      path: posix,
      cwd: "/",
      signal: options?.signal ?? new AbortController().signal,
      files: {
        async resolve(/** @type {string} */ p) { return { path: realpathSync(p) }; },
        processPath(/** @type {{ path?: string } | string} */ target) { return typeof target === "string" ? target : String(target.path ?? ""); },
        async stat(/** @type {{ path?: string } | string} */ target) {
          const p = typeof target === "string" ? target : String(target.path ?? "");
          try {
            const info = await nodeFs.stat(p);
            return { type: info.isFile() ? "file" : info.isDirectory() ? "directory" : "other", size: info.size, version: `${info.size}:${Math.trunc(info.mtimeMs)}` };
          } catch {
            return undefined;
          }
        },
        async readRegular(/** @type {string} */ p) {
          const text = await nodeFs.readFile(p, "utf8");
          return { status: "file", content: text };
        },
        async readBytes(/** @type {{ path?: string } | string} */ target) {
          const p = typeof target === "string" ? target : String(target.path ?? "");
          return new Uint8Array(await nodeFs.readFile(p));
        },
      },
    }),
  };
  /** @type {any} */
  let policy = {
    wslPath: "wsl.exe",
    denyReads: ["~/.ssh", secretPath],
    socketIsolation: "strict",
    interopVisibility: "masked",
    networkIsolation: "none",
    sandbox: true,
  };
  /** @type {string[]} */
  let capturedArgs = [];
  const ctx = new Context();
  try {
    const fsAdapter = new WslLspFileSystem(/** @type {any} */ ({
      get: (/** @type {string} */ name) => name === "execHosts" ? fakeExecHosts : name === "wslEnvironmentPolicy" ? policy : undefined,
    }), { remoteWorkspaceStore: store });
    fsAdapter.probeDenyReads = async () => `d /home/u/.ssh\nf ${secretPath}\n`;
    fsAdapter.probeSockets = async () => "R /run/user/1000\nI /run/WSL\nU /run/user/1000/bus\nS /run/docker.sock\n";
    ctx.provide("fs", /** @type {any} */ (fsAdapter));
    ctx.provide("wslEnvironmentPolicy", policy);
    const adapter = new WslLspSubprocess(ctx, { wslPath: "wsl.exe" });
    adapter.spawnImpl = /** @type {any} */ ((/** @type {string} */ _file, /** @type {string[]} */ args, /** @type {any} */ options) => {
      capturedArgs = args;
      return nodeSpawn(process.execPath, [serverScript], { cwd: options.cwd, env: options.env, stdio: ["pipe", "pipe", "pipe"] });
    });
    ctx.provide("subprocess", /** @type {any} */ (adapter));
    await ctx.plugin(Lsp);
    await ctx.plugin(LspLocal, {
      servers: {
        fake: {
          command: process.execPath,
          args: [serverScript],
          extensionToLanguage: { ".ts": "typescript" },
        },
      },
    });

    // Allowed file succeeds and warms confinement cache so subprocess launches with full masks.
    const result = await ctx.lsp.query({
      operation: "goToDefinition",
      filePath: "a.ts",
      position: { line: 0, character: 0 },
      workspaceRoot: placeholder,
    });
    assert.equal(result.kind, "locations");
    assert.ok(capturedArgs.includes("/home/u/.ssh"));
    assert.ok(!capturedArgs.includes(secretPath), "masks under private /tmp are skipped in bwrap args");
    assert.ok(capturedArgs.includes("/run/user/1000/bus"));
    assert.ok(capturedArgs.includes("/run/docker.sock"));
    assert.ok(capturedArgs.includes("/run/WSL"));
    assert.ok(capturedArgs.includes("/mnt"));
    assert.ok(capturedArgs.includes("--unshare-net"));

    // Direct denied path is refused at resolve().
    await assert.rejects(
      () => fsAdapter.resolve(join(placeholder, "secret.env")),
      (error) => error instanceof FsError && /** @type {string} */ (error.code) === "FS_READ_DENIED",
    );
    // Intra-workspace symlink targeting a denied path is refused at stat() and streamText().
    const aliasTarget = await fsAdapter.resolve("alias.ts", { cwd: placeholder });
    await assert.rejects(
      () => fsAdapter.stat(aliasTarget),
      (error) => error instanceof FsError && /** @type {string} */ (error.code) === "FS_READ_DENIED",
    );
    await assert.rejects(
      () => fsAdapter.streamText(aliasTarget),
      (error) => error instanceof FsError && /** @type {string} */ (error.code) === "FS_READ_DENIED",
    );
    await assert.rejects(
      () => ctx.lsp.query({
        operation: "goToDefinition",
        filePath: "alias.ts",
        position: { line: 0, character: 0 },
        workspaceRoot: placeholder,
      }),
      (error) => error instanceof FsError && /** @type {string} */ (error.code) === "FS_READ_DENIED",
    );

    // Probe failure fails closed as FS_IO_ERROR and leaves nothing cached.
    resetWslLspConfinementCache();
    resetDenyReadsCache();
    resetSocketIsolationCache();
    fsAdapter.probeDenyReads = async () => { throw new Error("distro unreachable"); };
    await assert.rejects(
      () => fsAdapter.resolve(placeholder),
      (error) => error instanceof FsError && error.code === "FS_IO_ERROR" && /distro unreachable/u.test(error.message),
    );
  } finally {
    await ctx.fiber.dispose();
    rmSync(root, { recursive: true, force: true });
    resetWslLspConfinementCache();
    resetDenyReadsCache();
    resetSocketIsolationCache();
  }
});

test("lsp-fs-wsl follows worktree placeholder subpaths and runWithWslLspContext host.cwd switches", { skip: process.platform === "win32" ? "fixture uses POSIX temp paths and node" : false }, async () => {
  const { Context } = await import("@deepseek-ai/cordis");
  const { default: Lsp } = await import("@deepseek-ai/dsh-lsp");
  const LspLocal = await import("@deepseek-ai/dsh-lsp-stdio");
  const root = realpathSync(mkdtempSync(join(tmpdir(), "dsh-lsp-wt-")));
  const repo = join(root, "repo");
  const wtInPool = join(repo, ".agents", "worktrees", "feat");
  const wtExternal = join(root, "external-wt");
  const store = join(root, "store");
  const id = "0123456789abcdef";
  const placeholder = join(store, id, "repo");
  const wtPlaceholder = join(placeholder, ".agents", "worktrees", "feat");
  mkdirSync(repo, { recursive: true });
  mkdirSync(wtInPool, { recursive: true });
  mkdirSync(wtExternal, { recursive: true });
  mkdirSync(wtPlaceholder, { recursive: true });
  writeFileSync(join(repo, "a.ts"), "export const v = 'main';\n");
  writeFileSync(join(wtInPool, "a.ts"), "export const v = 'feat';\n");
  writeFileSync(join(wtExternal, "a.ts"), "export const v = 'external';\n");
  writeFileSync(join(store, `${id}.json`), JSON.stringify({ host: "wsl-ubuntu", cwd: repo, directory: "repo" }));
  const serverScript = join(root, "fake-lsp.mjs");
  writeFileSync(serverScript, FAKE_LSP_SERVER);
  /** @type {string[]} */
  const spawnedCwds = [];
  const fakeExecHosts = {
    handle: (/** @type {string} */ name) => name,
    define: (/** @type {(args: any, env: any) => Promise<any>} */ fn) => async (/** @type {unknown} */ _handle, /** @type {any} */ args, /** @type {any} */ options) => fn(args, {
      fs: nodeFs,
      path: posix,
      cwd: "/",
      signal: options?.signal ?? new AbortController().signal,
      files: {
        async resolve(/** @type {string} */ p) { return { path: p }; },
        processPath(/** @type {{ path?: string } | string} */ target) { return typeof target === "string" ? target : String(target.path ?? ""); },
        async stat(/** @type {{ path?: string } | string} */ target) {
          const p = typeof target === "string" ? target : String(target.path ?? "");
          try {
            const info = await nodeFs.stat(p);
            return { type: info.isFile() ? "file" : info.isDirectory() ? "directory" : "other", size: info.size, version: `${info.size}:${Math.trunc(info.mtimeMs)}` };
          } catch {
            return undefined;
          }
        },
        async readRegular(/** @type {string} */ p) {
          const text = await nodeFs.readFile(p, "utf8");
          return { status: "file", content: text };
        },
        async readBytes(/** @type {{ path?: string } | string} */ target) {
          const p = typeof target === "string" ? target : String(target.path ?? "");
          return new Uint8Array(await nodeFs.readFile(p));
        },
      },
    }),
  };
  const ctx = new Context();
  try {
    const fsAdapter = new WslLspFileSystem(/** @type {any} */ ({ get: (/** @type {string} */ name) => name === "execHosts" ? fakeExecHosts : undefined }), { remoteWorkspaceStore: store });
    ctx.provide("fs", /** @type {any} */ (fsAdapter));
    const adapter = new WslLspSubprocess(ctx, { wslPath: "wsl.exe" });
    adapter.spawnImpl = /** @type {any} */ ((/** @type {string} */ _file, /** @type {string[]} */ args, /** @type {any} */ options) => {
      const cdIdx = args.indexOf("--cd");
      const cdTarget = cdIdx >= 0 ? args[cdIdx + 1] : undefined;
      if (cdTarget !== undefined) spawnedCwds.push(cdTarget);
      return nodeSpawn(process.execPath, [serverScript], { cwd: options.cwd, env: options.env, stdio: ["pipe", "pipe", "pipe"] });
    });
    ctx.provide("subprocess", /** @type {any} */ (adapter));
    await ctx.plugin(Lsp);
    await ctx.plugin(LspLocal, {
      servers: {
        fake: {
          command: process.execPath,
          args: [serverScript],
          extensionToLanguage: { ".ts": "typescript" },
        },
      },
    });

    // Path A: placeholder subpath (.agents/worktrees/feat) without AsyncLocalStorage.
    const subRes = await ctx.lsp.query({
      operation: "goToDefinition",
      filePath: "a.ts",
      position: { line: 0, character: 0 },
      workspaceRoot: wtPlaceholder,
    });
    assert.equal(subRes.kind, "locations");
    if (subRes.kind === "locations") {
      assert.equal(subRes.resolvedWorkspaceUri, linuxFileUrl(wtInPool));
      assert.equal(subRes.locations[0]?.uri, linuxFileUrl(join(wtInPool, "a.ts")));
    }
    await assert.rejects(() => fsAdapter.resolve("../other/a.ts", { cwd: wtPlaceholder }), (error) => error instanceof FsError);

    // Path B: base placeholder with host.cwd switched to an external linked worktree.
    const extRes = await runWithWslLspContext({
      handleId: "wsl-ubuntu",
      workspaceRoot: repo,
      hostCwd: wtExternal,
      localRoot: placeholder,
    }, () => ctx.lsp.query({
      operation: "goToDefinition",
      filePath: "a.ts",
      position: { line: 0, character: 0 },
      workspaceRoot: placeholder,
    }));
    assert.equal(extRes.kind, "locations");
    if (extRes.kind === "locations") {
      assert.equal(extRes.resolvedWorkspaceUri, linuxFileUrl(wtExternal));
      assert.equal(extRes.locations[0]?.uri, linuxFileUrl(join(wtExternal, "a.ts")));
    }

    // Path C: returning host.cwd to base repo switches back cleanly.
    const backRes = await runWithWslLspContext({
      handleId: "wsl-ubuntu",
      workspaceRoot: repo,
      hostCwd: repo,
      localRoot: placeholder,
    }, () => ctx.lsp.query({
      operation: "goToDefinition",
      filePath: "a.ts",
      position: { line: 0, character: 0 },
      workspaceRoot: placeholder,
    }));
    assert.equal(backRes.kind, "locations");
    if (backRes.kind === "locations") {
      assert.equal(backRes.resolvedWorkspaceUri, linuxFileUrl(repo));
      assert.equal(backRes.locations[0]?.uri, linuxFileUrl(join(repo, "a.ts")));
    }

    // Path D: local placeholder already at wtPlaceholder with matching hostCwd tightens RootRecord.
    const tightenedRes = await runWithWslLspContext({
      handleId: "wsl-ubuntu",
      workspaceRoot: repo,
      hostCwd: wtInPool,
      localRoot: placeholder,
    }, () => ctx.lsp.query({
      operation: "goToDefinition",
      filePath: "a.ts",
      position: { line: 0, character: 0 },
      workspaceRoot: wtPlaceholder,
    }));
    assert.equal(tightenedRes.kind, "locations");
    if (tightenedRes.kind === "locations") {
      assert.equal(tightenedRes.resolvedWorkspaceUri, linuxFileUrl(wtInPool));
    }

    assert.deepEqual(spawnedCwds, [wtInPool, wtExternal, repo]);
  } finally {
    await ctx.fiber.dispose();
    rmSync(root, { recursive: true, force: true });
  }
});

test("a registered custom handle serves LSP roots; an unregistered one is refused", async () => {
  const root = mkdtempSync(join(tmpdir(), "lsp-wsl-custom-"));
  try {
    const store = join(root, "store");
    const repo = join(root, "repo");
    const placeholder = join(store, "0123456789abcdef", "repo");
    mkdirSync(repo, { recursive: true });
    mkdirSync(placeholder, { recursive: true });
    writeFileSync(join(repo, "a.ts"), "export const x = 1;\n");
    // The marker cwd must be a WSL-native POSIX directory (the validator rejects host temp paths on Windows);
    // the fake exec host below mirrors that prefix onto the local `repo` directory.
    const remote = "/home/u/project";
    writeFileSync(join(store, "0123456789abcdef.json"), JSON.stringify({ host: "my-distro", cwd: remote, directory: "repo" }));
    const fakeExecHosts = {
      handle: (/** @type {string} */ name) => name,
      define: (/** @type {(args: any, env: any) => Promise<any>} */ fn) => async (/** @type {unknown} */ _handle, /** @type {any} */ args, /** @type {any} */ options) => fn(args, {
        fs: nodeFs,
        path: posix,
        cwd: "/",
        signal: options?.signal ?? new AbortController().signal,
        files: {
          /** Map the distro prefix onto the local mirror so file reads work on every platform. */
          local: (/** @type {string} */ p) => (p.startsWith(remote) ? join(repo, p.slice(remote.length)) : p),
          async resolve(/** @type {string} */ p) { return { path: local(p) }; },
          processPath: (/** @type {{ path?: string } | string} */ t) => local(typeof t === "string" ? t : String(t.path ?? "")),
          async stat(/** @type {{ path?: string } | string} */ t) {
            const info = await nodeFs.stat(local(typeof t === "string" ? t : String(t.path ?? "")));
            return { type: info.isFile() ? "file" : info.isDirectory() ? "directory" : "other", size: info.size };
          },
          async readBytes(/** @type {{ path?: string } | string} */ t) { return new Uint8Array(await nodeFs.readFile(local(typeof t === "string" ? t : String(t.path ?? "")))); },
        },
      }),
    };
    const local = (/** @type {string} */ p) => (p.startsWith(remote) ? join(repo, p.slice(remote.length)) : p);
    const ctx = { get: (/** @type {string} */ name) => name === "execHosts" ? fakeExecHosts : undefined };
    const refused = new WslLspFileSystem(/** @type {any} */ (ctx), { remoteWorkspaceStore: store });
    await assert.rejects(() => refused.resolve(placeholder), (error) => error instanceof FsError && /not a WSL host/u.test(error.message), "no registry, no wsl- prefix: refused");
    const release = registerWslHost(fakeExecHosts, "my-distro", "ubuntu");
    assert.ok(release, "registerWslHost hands back a disposer for an extensible registry");
    try {
      const fs = new WslLspFileSystem(/** @type {any} */ (ctx), { remoteWorkspaceStore: store });
      assert.ok((await fs.resolve(placeholder)) !== undefined, "the registry vouches for the handle and names its distro");
    } finally {
      release();
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
