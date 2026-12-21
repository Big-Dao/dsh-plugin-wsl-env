/**
 * Composition test: the read-only WSL file adapter against the real official
 * exec-host daemon over stdio (no fake registry and no fake env.files).
 *
 *   node --test test/exec-host-files-daemon.test.mjs
 */
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { Context } from "@deepseek-ai/cordis";
import ExecHostRegistry from "@deepseek-ai/dsh-exec-host";
import { WslRemoteWorkspaceFiles } from "../lib/exec-host-files.js";
import { isSupportedDaemonNode } from "../lib/environment-wsl-core.js";

const require = createRequire(import.meta.url);
const daemonPath = require.resolve("@deepseek-ai/dsh-exec-host/daemon.js");
const skip = !isSupportedDaemonNode(process.version)
  ? `host Node ${process.version} is outside the exec-host daemon range`
  : process.platform === "win32"
    ? "WslRemoteWorkspaceFiles validates WSL-native POSIX roots; the local daemon fixture cannot use a Windows temp directory"
    : false;

/** @param {() => boolean} ready */
async function waitFor(ready) {
  for (let i = 0; i < 200; i += 1) {
    if (ready()) return;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error("condition did not become ready");
}

test("real exec-host daemon serves read-only WSL workspace file operations", { skip }, async () => {
  const root = mkdtempSync(join(tmpdir(), "dsh-exec-host-files-"));
  const ctx = new Context();
  /** @type {Set<import("node:child_process").ChildProcess>} */
  const children = new Set();
  try {
    mkdirSync(join(root, "src"));
    writeFileSync(join(root, "hello.md"), "hello from the real daemon\n");
    writeFileSync(join(root, "src", "app.ts"), "export const value = 1\n");
    writeFileSync(join(root, "binary.bin"), Buffer.from([0, 1, 2, 255]));
    await import("node:fs/promises").then(({ symlink }) => symlink("hello.md", join(root, "hello-link")));

    ctx.plugin(ExecHostRegistry);
    await waitFor(() => ctx.get("execHosts") !== undefined);
    const transport = {
      /** @returns {Promise<any>} */
      async open() {
        const child = spawn(process.execPath, [daemonPath, "serve", "--stdio"], {
          stdio: ["pipe", "pipe", "pipe"],
        });
        children.add(child);
        /** @type {Buffer[]} */
        const stderr = [];
        child.stderr.on("data", (chunk) => stderr.push(chunk));
        const ended = new Promise((resolve) => {
          child.on("exit", (code, signal) => {
            children.delete(child);
            const tail = Buffer.concat(stderr).toString("utf8").trim().slice(-300);
            resolve(new Error(`real daemon exited ${signal ?? `code ${code}`}${tail.length > 0 ? `: ${tail}` : ""}`));
          });
        });
        return {
          input: child.stdout,
          output: child.stdin,
          security: { kind: "authenticated-transport" },
          ended,
          close: () => { child.kill("SIGTERM"); },
        };
      },
    };
    ctx.execHosts.register({ handle: ctx.execHosts.handle("wsl-real"), displayName: "real" }, transport);
    const files = new WslRemoteWorkspaceFiles(ctx.execHosts, "wsl-real", root);
    const signal = AbortSignal.timeout(20_000);

    const listed = await files.listDirectory(".", signal);
    assert.deepEqual(listed.entries.map((entry) => [entry.name, entry.type]), [
      ["binary.bin", "file"],
      ["hello-link", "file"],
      ["hello.md", "file"],
      ["src", "directory"],
    ]);
    assert.equal((await files.statPath("src", signal)).type, "directory");
    assert.equal((await files.statPath("missing", signal)).exists, false);
    assert.equal((await files.lstatPath("hello-link", signal)).type, "symlink");
    assert.equal((await files.statPath("hello-link", signal)).type, "file");
    const text = await files.readText("hello.md", { maxBytes: 1024, signal });
    assert.deepEqual(text, { kind: "text", path: join(root, "hello.md"), text: "hello from the real daemon\n" });
    const truncated = await files.readText("hello.md", { maxBytes: 4, signal });
    assert.equal(truncated.kind, "too-large");
    const beforeVersion = (await files.statPath("hello.md", signal)).version;
    assert.ok(beforeVersion !== undefined && beforeVersion.length > 0);
    writeFileSync(join(root, "hello.md"), "HELLO from the real daemon\n");
    const afterVersion = (await files.statPath("hello.md", signal)).version;
    assert.ok(afterVersion !== undefined);
    assert.notEqual(afterVersion, beforeVersion, "same-size content change must change the remote fs version token");
    const bytes = await files.readBytes("binary.bin", { maxBytes: 10, signal });
    assert.deepEqual(Array.from(bytes.bytes), [0, 1, 2, 255]);
    const nested = await files.listDirectory("src", signal);
    assert.deepEqual(nested.entries.map((entry) => entry.name), ["app.ts"]);
    const read = await files.runCommand(["cat", "hello.md"], root, { signal });
    assert.equal(read.exitCode, 0);
    assert.equal(read.stdout, "HELLO from the real daemon\n");
    await assert.rejects(() => files.readText("../outside", { maxBytes: 10, signal }), /escapes workspace/u);
  } finally {
    await ctx.fiber.dispose();
    for (const child of children) child.kill("SIGTERM");
    rmSync(root, { recursive: true, force: true });
  }
});
