/**
 * Regression tests for issue #168 item 5: the remote workspace file adapter
 * used to trust a lexical containment check only, so a symlink inside the
 * workspace led the daemon to files outside the root; `readText` read the
 * whole file after a size probe; and `readBytes` validated every byte as a
 * `number[]` element. The daemon-side guards run against a real temporary
 * directory through a fake registry that mirrors the official daemon's
 * physical (`realpath`) target keys and the `node:fs/promises` it exposes.
 *
 *   node --test test/exec-host-files-containment.test.mjs
 */
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { realpathSync } from "node:fs";
import * as fs from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, join, posix } from "node:path";
import test from "node:test";
import { ExecHostError } from "@deepseek-ai/dsh-exec-host";
import { WslRemoteWorkspaceFiles } from "../lib/exec-host-files.js";

const SIGNAL = new AbortController().signal;
const skip = process.platform === "win32"
  && "WslRemoteWorkspaceFiles validates WSL-native POSIX roots; Windows temp directories and POSIX symlink fixtures are not WSL-native";

/** The physical path the official daemon reports: realpath, or the nearest existing ancestor plus the remainder. @param {string} path */
function physical(path) {
  let current = path;
  const missing = [];
  for (;;) {
    try {
      return join(realpathSync.native(current), ...missing);
    } catch {
      const parent = dirname(current);
      if (parent === current) return path;
      missing.unshift(basename(current));
      current = parent;
    }
  }
}

/** Fake `env.files` reporting physical target keys like the real daemon; `readText` fails because the adapter must not use it. */
function fakeFiles(options = {}) {
  return {
    /** @param {string} path */
    async resolve(path) {
      if (path.includes("\0")) throw Object.assign(new Error("NUL"), { name: "FsError", code: "FS_NOT_FOUND" });
      return { targetKey: physical(path), displayPath: path };
    },
    /** @param {{ targetKey: string }} target */
    processPath(target) { return target.targetKey; },
    /** @param {{ targetKey: string }} target */
    async listDir(target) {
      const names = (await fs.readdir(target.targetKey)).sort();
      return Promise.all(names.map(async (name) => {
        const real = physical(join(target.targetKey, name));
        let type = "other";
        /** @type {number | undefined} */
        let size;
        try {
          const info = await fs.stat(real);
          type = info.isDirectory() ? "directory" : "file";
          if (type === "file") size = info.size;
        } catch { /* dangling link: the daemon reports `other` */ }
        return { name, type, ...(size === undefined ? {} : { size }), target: { targetKey: real, displayPath: join(target.targetKey, name) } };
      }));
    },
    /** @param {{ targetKey: string }} target */
    async stat(target) {
      try {
        const info = await fs.stat(target.targetKey);
        return { version: "v1", type: info.isDirectory() ? "directory" : "file", size: info.size };
      } catch {
        return undefined;
      }
    },
    /** @param {string} path */
    async lstat(path) {
      try {
        const info = await fs.lstat(path);
        return { version: "v1", type: info.isSymbolicLink() ? "symlink" : info.isDirectory() ? "directory" : "file", size: info.size };
      } catch {
        return undefined;
      }
    },
    async readText() { throw new Error("unbounded readText must not be used"); },
    /** @param {{ targetKey: string }} target @param {AbortSignal} _signal @param {number} maxBytes */
    async readBytes(target, _signal, maxBytes) {
      const info = await fs.stat(target.targetKey);
      if (info.size > maxBytes) throw Object.assign(new Error(`cannot read "${target.targetKey}": content exceeds the ${maxBytes}-byte limit`), { name: "FsError", code: "FS_TOO_LARGE" });
      return new Uint8Array(await fs.readFile(target.targetKey));
    },
    ...options,
  };
}

/**
 * A registry whose `define` evaluates the daemon function with `env.files`, the real `env.fs` and the official env fields.
 * @param {ReturnType<typeof fakeFiles>} files
 * @param {any[]} [calls]
 * @param {typeof fs} [envFs]
 */
function fakeRegistry(files, calls = [], envFs = fs) {
  return {
    /** @param {string} name */
    handle(name) { return name; },
    /**
     * @param {(...args: any[]) => Promise<unknown>} fn
     * @param {{ result: { parse: (value: unknown) => any } }} options
     */
    define(fn, options) {
      return async (/** @type {string} */ handle, /** @type {any} */ args, /** @type {any} */ runOptions) => {
        calls.push({ handle, args, options: runOptions });
        try {
          return options.result.parse(await fn(args, {
            files,
            fs: envFs,
            path: posix,
            platform: "linux",
            cwd: "/",
            limits: { maxMessageBytes: 64 * 1024 * 1024 },
            sandbox: { workspaceRoot: args.root },
            signal: runOptions.signal,
            exec: async () => ({ exitCode: 0, signal: null, stdout: "", stderr: "", stdoutTruncated: false, stderrTruncated: false }),
          }));
        } catch (error) {
          if (error instanceof Error) {
            const code = /** @type {{ code?: unknown }} */ (error).code;
            throw new ExecHostError(error.message, "EXEC_HOST_RUN_FAILED", {
              remote: { name: error.name, message: error.message, ...(typeof code === "string" ? { code } : {}) },
            });
          }
          throw error;
        }
      };
    },
  };
}

/** @returns {{ root: string, outside: string, files: WslRemoteWorkspaceFiles, calls: any[], dispose: () => void }} */
function fixture() {
  const base = mkdtempSync(join(tmpdir(), "dsh-exec-host-containment-"));
  const root = join(base, "project");
  const outside = join(base, "outside");
  mkdirSync(join(root, "src"), { recursive: true });
  mkdirSync(outside, { recursive: true });
  writeFileSync(join(root, "hello.md"), "hello\n");
  writeFileSync(join(root, "src", "app.ts"), "export {};\n");
  writeFileSync(join(root, "binary.md"), Buffer.from([0, 1, 2, 255]));
  writeFileSync(join(outside, "secret.txt"), "top secret\n");
  writeFileSync(join(outside, "binary.bin"), Buffer.from([0, 1, 2, 255]));
  symlinkSync(join(outside, "secret.txt"), join(root, "leak.md"));
  symlinkSync(outside, join(root, "escape"));
  symlinkSync("nowhere", join(root, "dangling"));
  symlinkSync("hello.md", join(root, "inside-link.md"));
  /** @type {any[]} */
  const calls = [];
  const files = new WslRemoteWorkspaceFiles(/** @type {any} */ (fakeRegistry(fakeFiles(), calls)), "wsl-ubuntu", root);
  return { root, outside, calls, files, dispose: () => rmSync(base, { recursive: true, force: true }) };
}

/** @param {Promise<unknown>} promise */
async function refusal(promise) {
  const error = await promise.then(() => undefined, (/** @type {any} */ reason) => reason);
  assert.ok(error instanceof Error, "the call rejects");
  assert.equal((/** @type {{ code?: unknown }} */ (error)).code, "FS_IO_ERROR", error.message);
  return error;
}

test("listing marks symlinks and refuses a symlinked directory that leaves the workspace", { skip }, async () => {
  const f = fixture();
  try {
    const listed = await f.files.listDirectory(".", SIGNAL);
    assert.equal(listed.path, f.root);
    const byName = new Map(listed.entries.map((entry) => [entry.name, entry]));
    assert.deepEqual(byName.get("hello.md"), { name: "hello.md", type: "file", size: 6 });
    assert.deepEqual(byName.get("escape"), { name: "escape", type: "directory", symlink: true });
    assert.deepEqual(byName.get("leak.md"), { name: "leak.md", type: "file", size: 11, symlink: true });
    assert.deepEqual(byName.get("dangling"), { name: "dangling", type: "other", symlink: true });
    assert.deepEqual(byName.get("inside-link.md"), { name: "inside-link.md", type: "file", size: 6, symlink: true }, "a link that stays inside is still a link");
    assert.equal(byName.get("src")?.symlink, undefined, "a plain directory carries no link flag");
    await refusal(f.files.listDirectory("escape", SIGNAL));
    await refusal(f.files.listDirectory("escape/nested", SIGNAL));
    assert.equal((await f.files.listDirectory("src", SIGNAL)).path, join(f.root, "src"));
  } finally {
    f.dispose();
  }
});

test("stat, lstat, text and bytes reads refuse physical targets outside the root", { skip }, async () => {
  const f = fixture();
  try {
    for (const path of ["leak.md", "escape/secret.txt", "escape/binary.bin", "escape/missing.txt"]) {
      await refusal(f.files.statPath(path, SIGNAL));
      await refusal(f.files.lstatPath(path, SIGNAL));
      await refusal(f.files.readText(path, { maxBytes: 1024, signal: SIGNAL }));
      await refusal(f.files.readBytes(path, { maxBytes: 1024, signal: SIGNAL }));
    }
    assert.equal((await f.files.statPath("missing", SIGNAL)).exists, false);
    assert.equal((await f.files.lstatPath("dangling", SIGNAL)).type, "symlink", "the link entry itself stays inspectable");
    assert.deepEqual(await f.files.readText("inside-link.md", { maxBytes: 1024, signal: SIGNAL }), { kind: "text", path: join(f.root, "hello.md"), text: "hello\n" });
    assert.deepEqual(await f.files.readBytes("src/app.ts", { maxBytes: 1024, signal: SIGNAL }), { path: join(f.root, "src", "app.ts"), bytes: Uint8Array.from(Buffer.from("export {};\n")) });
    for (const call of f.calls) {
      assert.ok(call.options.sandbox === undefined || (call.options.sandbox.mode === "read-only" && call.options.sandbox.workspaceRoot === f.root));
      assert.ok(call.args.root === undefined || call.args.root === f.root, "the daemon guard receives the validated root");
    }
  } finally {
    f.dispose();
  }
});

test("readText reads bounded bytes and reports a file that grew past the cap", { skip }, async () => {
  const f = fixture();
  try {
    assert.deepEqual(await f.files.readText("hello.md", { maxBytes: 6, signal: SIGNAL }), { kind: "text", path: join(f.root, "hello.md"), text: "hello\n" });
    assert.deepEqual(await f.files.readText("hello.md", { maxBytes: 5, signal: SIGNAL }), { kind: "too-large", path: join(f.root, "hello.md"), size: 6 });
    assert.deepEqual(await f.files.readText("missing.md", { maxBytes: 6, signal: SIGNAL }), { kind: "missing", path: join(f.root, "missing.md") });
    assert.equal((await f.files.readText("src", { maxBytes: 6, signal: SIGNAL })).kind, "not-file");
    await assert.rejects(() => f.files.readText("binary.md", { maxBytes: 1024, signal: SIGNAL }), (/** @type {any} */ error) => error.code === "FS_NOT_TEXT", "binary content is not returned as text");
    // A file whose probed size fits the cap but whose bounded read exceeds it reports too-large.
    const growingFs = /** @type {typeof fs} */ (new Proxy(fs, {
      /** @param {typeof fs} target @param {PropertyKey} key */
      get(target, key) {
        if (key === "stat") {
          return async (/** @type {string} */ path, /** @type {any} */ options) => {
            const info = await fs.stat(path, options);
            if (path === join(f.root, "hello.md")) {
              return new Proxy(info, {
                /** @param {any} t @param {PropertyKey} k */
                get(t, k) {
                  if (k === "size") return 4n;
                  const value = Reflect.get(t, k, t);
                  return typeof value === "function" ? value.bind(t) : value;
                },
              });
            }
            return info;
          };
        }
        if (key === "readFile") {
          return async (/** @type {string} */ path, /** @type {any} */ options) => {
            if (path === join(f.root, "hello.md")) return Buffer.from("0123456789");
            return fs.readFile(path, options);
          };
        }
        const value = Reflect.get(target, key, target);
        return typeof value === "function" ? value.bind(target) : value;
      },
    }));
    const growing = new WslRemoteWorkspaceFiles(/** @type {any} */ (fakeRegistry(fakeFiles(), [], growingFs)), "wsl-ubuntu", f.root);
    assert.deepEqual(await growing.readText("hello.md", { maxBytes: 8, signal: SIGNAL }), { kind: "too-large", path: join(f.root, "hello.md"), size: 10 });
  } finally {
    f.dispose();
  }
});

test("readByteRange reads large-file windows and refuses escaping links", { skip }, async () => {
  const f = fixture();
  try {
    const size = 3 * 1024 * 1024 + 17;
    const content = Buffer.alloc(size);
    for (let i = 0; i < size; i += 1) content[i] = i % 251;
    writeFileSync(join(f.root, "large.bin"), content);

    const first = await f.files.readByteRange("large.bin", { offset: 0, length: 10, signal: SIGNAL });
    assert.equal(first.path, join(f.root, "large.bin"));
    assert.deepEqual(Array.from(first.bytes), Array.from(content.subarray(0, 10)), "a 3 MiB file must not fail FS_TOO_LARGE for a 10-byte window");

    const offset = 1_234_567;
    const middle = await f.files.readByteRange("large.bin", { offset, length: 4096, signal: SIGNAL });
    assert.deepEqual(Buffer.from(middle.bytes), content.subarray(offset, offset + 4096));

    const tail = await f.files.readByteRange("large.bin", { offset: size - 5, length: 100, signal: SIGNAL });
    assert.deepEqual(Buffer.from(tail.bytes), content.subarray(size - 5), "window clamps at EOF");
    assert.equal((await f.files.readByteRange("large.bin", { offset: size, length: 10, signal: SIGNAL })).bytes.length, 0);
    assert.equal((await f.files.readByteRange("large.bin", { offset: size + 10, length: 10, signal: SIGNAL })).bytes.length, 0);
    assert.equal((await f.files.readByteRange("large.bin", { offset: 0, length: 0, signal: SIGNAL })).bytes.length, 0);

    for (const leak of ["leak.md", "escape/secret.txt", "escape/missing.txt"]) {
      await refusal(f.files.readByteRange(leak, { offset: 0, length: 10, signal: SIGNAL }));
    }
    await assert.rejects(() => f.files.readByteRange("missing.md", { offset: 0, length: 10, signal: SIGNAL }), (/** @type {any} */ error) => error.code === "FS_NOT_FOUND");
    await assert.rejects(() => f.files.readByteRange("src", { offset: 0, length: 10, signal: SIGNAL }), (/** @type {any} */ error) => error.code === "FS_NOT_REGULAR_FILE");
    await assert.rejects(() => f.files.readByteRange("large.bin", { offset: -1, length: 10, signal: SIGNAL }), (/** @type {any} */ error) => error.code === "FS_IO_ERROR");

    for (const call of f.calls) {
      assert.ok(call.options.sandbox === undefined || (call.options.sandbox.mode === "read-only" && call.options.sandbox.workspaceRoot === f.root));
      assert.ok(call.args.root === undefined || call.args.root === f.root);
    }
  } finally {
    f.dispose();
  }
});
