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
import { RemoteWorkspaceFilesRouter } from "../lib/remote-workspace-files.js";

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
  /** @type {string | undefined} */
  let outside;
  const ctx = new Context();
  /** @type {Set<import("node:child_process").ChildProcess>} */
  const children = new Set();
  try {
    mkdirSync(join(root, "src"));
    writeFileSync(join(root, "hello.md"), "hello from the real daemon\n");
    writeFileSync(join(root, "src", "app.ts"), "export const value = 1\n");
    writeFileSync(join(root, "binary.bin"), Buffer.from([0, 1, 2, 255]));
    await import("node:fs/promises").then(({ symlink }) => symlink("hello.md", join(root, "hello-link")));
    // A link inside the workspace naming a directory outside it: lexical
    // containment passes, so only the daemon's physical path check refuses it.
    const outsideDir = mkdtempSync(join(tmpdir(), "dsh-exec-host-outside-"));
    outside = outsideDir;
    writeFileSync(join(outsideDir, "secret.txt"), "outside the workspace\n");
    await import("node:fs/promises").then(({ symlink }) => symlink(outsideDir, join(root, "escape")));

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
      ["escape", "directory"],
      ["hello-link", "file"],
      ["hello.md", "file"],
      ["src", "directory"],
    ]);
    assert.deepEqual(listed.entries.filter((entry) => entry.symlink === true).map((entry) => entry.name), ["escape", "hello-link"], "links are flagged for the @ search");
    assert.deepEqual(listed.entries.filter((entry) => entry.symlink !== undefined && entry.symlink !== true), [], "only links carry the flag");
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
    // A 4 MiB remote file must serve tiny windows at the start, middle and past
    // EOF without `readBytes`'s whole-file `FS_TOO_LARGE` bound tripping.
    const bigSize = 4 * 1024 * 1024 + 13;
    const bigContent = Buffer.alloc(bigSize, 0x61);
    bigContent[0] = 1;
    bigContent[bigSize - 1] = 2;
    writeFileSync(join(root, "huge.bin"), bigContent);
    const headWindow = await files.readByteRange("huge.bin", { offset: 0, length: 10, signal });
    assert.equal(headWindow.path, join(root, "huge.bin"));
    assert.deepEqual(Array.from(headWindow.bytes), Array.from(bigContent.subarray(0, 10)));
    const tailWindow = await files.readByteRange("huge.bin", { offset: bigSize - 4, length: 100, signal });
    assert.deepEqual(Buffer.from(tailWindow.bytes), bigContent.subarray(bigSize - 4));
    assert.equal((await files.readByteRange("huge.bin", { offset: bigSize + 5, length: 10, signal })).bytes.length, 0);
    for (const leak of ["escape/secret.txt"]) {
      for (const attempt of [
        () => files.readText(leak, { maxBytes: 1024, signal }),
        () => files.readBytes(leak, { maxBytes: 1024, signal }),
        () => files.readByteRange(leak, { offset: 0, length: 10, signal }),
        () => files.statPath(leak, signal),
        () => files.listDirectory("escape", signal),
      ]) {
        await assert.rejects(attempt, (/** @type {any} */ error) => {
          assert.equal(error.code, "FS_IO_ERROR", error.message);
          return true;
        }, `${leak} must not be reachable through a symlink`);
      }
    }
    const linkedText = await files.readText("hello-link", { maxBytes: 1024, signal });
    assert.equal(linkedText.kind, "text");
    if (linkedText.kind === "text") assert.equal(linkedText.text, "HELLO from the real daemon\n", "a link that stays inside still reads");
    assert.equal((await files.readText("hello.md", { maxBytes: 4, signal })).kind, "too-large");
    assert.deepEqual(await files.readText("binary.bin", { maxBytes: 1024, signal }).catch((/** @type {any} */ error) => error.code), "FS_NOT_TEXT", "binary content is not returned as text");
    const nested = await files.listDirectory("src", signal);
    assert.deepEqual(nested.entries.map((entry) => entry.name), ["app.ts"]);
    assert.deepEqual((await files.listDirectory(".", signal)).entries.filter((entry) => entry.name === "escape").map(({ name, type, symlink }) => ({ name, type, symlink })), [{ name: "escape", type: "directory", symlink: true }]);
    const read = await files.runCommand(["cat", "hello.md"], root, { signal });
    assert.equal(read.exitCode, 0);
    assert.equal(read.stdout, "HELLO from the real daemon\n");
    await assert.rejects(() => files.readText("../outside", { maxBytes: 10, signal }), /escapes workspace/u);

    // The root-fs placeholder router must carry the same real-daemon behavior:
    // a local marker maps the displayed Windows-style placeholder to the WSL
    // cwd, then stat/list/read round-trip through the official daemon process.
    const store = mkdtempSync(join(tmpdir(), "dsh-exec-host-placeholder-"));
    const id = "0123456789abcdef";
    const placeholder = join(store, id, "project");
    mkdirSync(placeholder, { recursive: true });
    writeFileSync(join(store, `${id}.json`), JSON.stringify({ host: "wsl-real", cwd: root, directory: "project" }));
    try {
      const router = new RemoteWorkspaceFilesRouter(ctx.execHosts, store);
      const localFile = join(placeholder, "hello.md");
      const stat = await router.statPath(localFile, signal);
      assert.equal(stat?.exists, true);
      assert.equal(stat?.type, "file");
      assert.equal(stat?.location.remotePath, join(root, "hello.md"));
      const listed = await router.listDirectory(placeholder, signal);
      assert.deepEqual(listed?.entries.filter((entry) => entry.symlink === true).map((entry) => entry.name), ["escape", "hello-link"], "the router passes the link flag through");
      await assert.rejects(() => router.readText(join(placeholder, "escape", "secret.txt"), { maxBytes: 1024, signal }), (/** @type {any} */ error) => error.code === "FS_IO_ERROR");
      const routedText = await router.readText(localFile, { maxBytes: 1024, signal });
      assert.equal(routedText?.kind, "text");
      assert.equal(routedText?.text, "HELLO from the real daemon\n");
      assert.equal(routedText?.location.remotePath, join(root, "hello.md"));
      const routedBytes = await router.readBytes(join(placeholder, "binary.bin"), { maxBytes: 10, signal });
      assert.deepEqual(Array.from(routedBytes?.bytes ?? []), [0, 1, 2, 255]);
      const routedRange = await router.readByteRange(join(placeholder, "huge.bin"), { offset: 0, length: 10, signal });
      assert.deepEqual(Array.from(routedRange?.bytes ?? []), Array.from(bigContent.subarray(0, 10)));
      assert.equal(routedRange?.location.remotePath, join(root, "huge.bin"));
      assert.equal(await router.readByteRange(join(store, "not-remote"), { offset: 0, length: 10, signal }), undefined);
    } finally {
      rmSync(store, { recursive: true, force: true });
    }
    rmSync(outside, { recursive: true, force: true });
  } finally {
    await ctx.fiber.dispose();
    for (const child of children) child.kill("SIGTERM");
    rmSync(root, { recursive: true, force: true });
    if (outside !== undefined) rmSync(outside, { recursive: true, force: true });
  }
});
