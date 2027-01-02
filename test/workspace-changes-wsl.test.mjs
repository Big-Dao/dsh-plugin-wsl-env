/**
 * Unit test for the merged upstream-local + remote workspaceChanges row.
 *
 *   node --test test/workspace-changes-wsl.test.mjs
 */
import assert from "node:assert/strict";
import test from "node:test";
import * as row from "../lib/workspace-changes-wsl.js";
import { Context } from "@deepseek-ai/cordis";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

test("workspace-changes-wsl captures the upstream service and registers one merged service", () => {
  /** @type {Record<string, Function[]>} */
  const listeners = {};
  /** @type {Array<[string, unknown]>} */
  const provided = [];
  const ctx = {
    [Context.services]: { store: Object.create(null) },
    [Context.isolate]: {},
    on(/** @type {string} */ name, /** @type {Function} */ callback) {
      (listeners[name] ??= []).push(callback);
      return () => {};
    },
    effect(/** @type {() => unknown} */ callback) {
      const dispose = callback();
      assert.equal(typeof dispose, "function");
      return () => {};
    },
    get() { return undefined; },
    logger: { info() {}, warn() {}, error() {}, debug() {} },
    provide(/** @type {string} */ name, /** @type {unknown} */ value) { provided.push([name, value]); },
    subprocess: {},
    fs: {},
  };
  row.apply(/** @type {any} */ (ctx), {
    timeoutMs: 3000, outputMaxBytes: 8 * 1024 * 1024, maxFiles: 500,
    maxFileBytes: 2 * 1024 * 1024, diffTimeoutMs: 100, remoteWorkspaceStore: "/nonexistent-store",
  });
  assert.equal(provided.length, 1);
  assert.equal(provided[0]?.[0], "workspaceChanges");
  const service = /** @type {any} */ (provided[0]?.[1]);
  assert.equal(typeof service.summary, "function");
  assert.equal(typeof service.diff, "function");
  assert.equal(service.summary("not-a-session", 1), undefined);
  // Upstream listeners stayed attached (turn lifecycle and capture waterfalls).
  assert.ok((listeners["session/event"]?.length ?? 0) >= 1);
  assert.ok((listeners["agent/turn-stopping"]?.length ?? 0) >= 1);
});

test("remote workspace turn events produce a summary and file diff", async () => {
  const root = mkdtempSync(join(tmpdir(), "dsh-wchg-remote-"));
  const store = join(root, "store");
  const placeholder = join(store, "0123456789abcdef", "project");
  mkdirSync(placeholder, { recursive: true });
  writeFileSync(join(store, "0123456789abcdef.json"), JSON.stringify({
    host: "wsl-test", cwd: "/home/u/project", directory: "project",
  }));
  const A = "a".repeat(40);
  const B = "b".repeat(40);
  const OLD = "1".repeat(40);
  const NEW = "2".repeat(40);
  let snapshots = 0;
  let cleanupCalls = 0;
  let mktempCount = 0;
  const registry = {
    handle(/** @type {string} */ name) { return name; },
    define(/** @type {Function} */ fn, /** @type {any} */ options) {
      return async (/** @type {string} */ handle, /** @type {any} */ args, /** @type {any} */ opts) => {
        const env = {
          signal: opts.signal,
          fs: {
            /** @param {string} path */
            async lstat(path) { throw Object.assign(new Error(`ENOENT: ${path}`), { code: "ENOENT" }); },
            /** @param {string} path @param {any} _options */
            async mkdir(path, _options) {},
            /** @param {string} path @param {any} _content @param {any} _encoding */
            async writeFile(path, _content, _encoding) {},
            /** @param {string} path */
            async readFile(path) { return Buffer.from(""); },
          },
          async exec(/** @type {string[]} */ argv) {
            const cmd = argv.join(" ");
            const ok = (/** @type {string} */ stdout = "") => ({ exitCode: 0, signal: null, stdout, stderr: "", stdoutTruncated: false, stderrTruncated: false });
            if (cmd.startsWith("mktemp")) { mktempCount += 1; return ok(`/tmp/dsh-wsl-snapshot-test-${mktempCount}\n`); }
            if (cmd.includes("rev-parse")) return ok("/tmp/repo\n/tmp/repo/.git\n/tmp/repo/.git/objects\n");
            if (cmd.includes("write-tree")) return ok(`${snapshots++ === 0 ? A : B}\n`);
            if (cmd.includes("diff-tree")) return ok("1\t0\tfile.txt\0");
            if (cmd.includes("ls-tree")) return ok(`100644 blob ${args.tree === A ? OLD : NEW} 4\tfile.txt\0`);
            if (cmd.includes("cat-file -s")) return ok("4\n");
            if (cmd.includes("cat-file blob")) return ok(args.oid === OLD ? "old\n" : "new\n");
            if (cmd.startsWith("rm -rf /tmp/dsh-wsl-snapshot-")) cleanupCalls += 1;
            return ok();
          },
        };
        return options.result.parse(await fn(args, env));
      };
    },
  };
  /** @type {Record<string, Function[]>} */
  const listeners = {};
  /** @type {any} */
  let service;
  const ctx = {
    [Context.services]: { store: Object.create(null) },
    [Context.isolate]: {},
    on(/** @type {string} */ name, /** @type {Function} */ callback) { (listeners[name] ??= []).push(callback); return () => {}; },
    effect() { return () => {}; },
    get(/** @type {string} */ name) { return name === "execHosts" ? registry : undefined; },
    logger: { info() {}, warn() {}, error() {}, debug() {} },
    provide(/** @type {string} */ name, /** @type {any} */ value) { if (name === "workspaceChanges") service = value; },
    subprocess: { async resolveExecutable() { throw new Error("host git unavailable in fixture"); } },
    fs: {},
  };
  try {
    row.apply(/** @type {any} */ (ctx), {
      timeoutMs: 3000, outputMaxBytes: 8 * 1024 * 1024, maxFiles: 500,
      maxFileBytes: 1024, diffTimeoutMs: 100, remoteWorkspaceStore: store,
    });
    /** @type {Array<{type: string, data: any, seq: number}>} */
    const events = [];
    const session = {
      id: "remote-session",
      header: { cwd: placeholder },
      append(/** @type {string} */ type, /** @type {any} */ data) {
        const event = { type, data, seq: events.length + 1 };
        events.push(event);
        return event;
      },
    };
    for (const callback of listeners["session/event"] ?? []) callback(session, { type: "turn/start", data: { turn: 1 } });
    for (const callback of listeners["session/event"] ?? []) callback(session, { type: "tool/result", seq: 2, data: { turn: 1 } });
    for (const callback of listeners["agent/turn-stopping"] ?? []) await callback({ agent: { session }, turn: 1 });
    await new Promise((resolve) => setTimeout(resolve, 20));
    const announcement = events.find((event) => event.type === "workspace/changes");
    assert.ok(announcement !== undefined);
    const summary = service.summary("remote-session", announcement.seq);
    assert.deepEqual(summary, {
      turn: 1,
      cwd: placeholder,
      files: [{ path: "file.txt", display: "file.txt", added: 1, deleted: 0 }],
      total: 1,
      added: 1,
      deleted: 0,
      snapshot: { before: A, after: B },
    });
    const diff = await service.diff("remote-session", announcement.seq, 0, new AbortController().signal);
    assert.equal(diff.kind, "text");
    assert.equal(diff.kind === "text" ? diff.before : false, true);
    assert.deepEqual(diff.kind === "text" ? diff.hunks[0]?.lines : [], ["-old", "+new"]);

    const beforeMove = cleanupCalls;
    for (const callback of listeners["session/event"] ?? []) callback(session, { type: "workspace-root/change", data: { cwd: root } });
    await new Promise((resolve) => setTimeout(resolve, 20));
    assert.equal(service.summary("remote-session", announcement.seq), undefined);
    assert.ok(cleanupCalls - beforeMove >= 2, "moving out of the remote store releases recorded snapshots");

    const beforeDispose = cleanupCalls;
    for (const callback of listeners["session/event"] ?? []) callback(session, { type: "turn/start", data: { turn: 2 } });
    for (const callback of listeners["session/disposed"] ?? []) callback(session);
    await new Promise((resolve) => setTimeout(resolve, 20));
    assert.equal(cleanupCalls - beforeDispose, 0, "a session moved to a local directory is not recorded remotely again");
    const session2 = { ...session, id: "remote-session-2", events: 0,
      /** @param {string} type @param {any} data */
      append(type, data) { const event = { type, data, seq: 100 + this.events++ }; events.push(event); return event; } };
    const beforeSecond = cleanupCalls;
    for (const callback of listeners["session/event"] ?? []) callback(session2, { type: "turn/start", data: { turn: 1 } });
    for (const callback of listeners["session/disposed"] ?? []) callback(session2);
    await new Promise((resolve) => setTimeout(resolve, 20));
    assert.ok(cleanupCalls - beforeSecond >= 1, "the unrecorded baseline is cleaned on dispose");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("pre-start workspace-root/change into a worktree subpath snapshots the worktree remotePath", async () => {
  const root = mkdtempSync(join(tmpdir(), "dsh-wchg-worktree-"));
  const store = join(root, "store");
  const placeholder = join(store, "0123456789abcdef", "project");
  const worktreeLocal = join(placeholder, ".agents", "worktrees", "feat");
  mkdirSync(placeholder, { recursive: true });
  writeFileSync(join(store, "0123456789abcdef.json"), JSON.stringify({
    host: "wsl-test", cwd: "/home/u/project", directory: "project",
  }));
  /** @type {string[]} */
  const snapshotRoots = [];
  const registry = {
    handle(/** @type {string} */ name) { return name; },
    define(/** @type {Function} */ fn, /** @type {any} */ options) {
      return async (/** @type {string} */ _handle, /** @type {any} */ args, /** @type {any} */ opts) => {
        if (typeof args?.root === "string") snapshotRoots.push(args.root);
        const env = {
          signal: opts.signal,
          fs: {
            async lstat(/** @type {string} */ path) { throw Object.assign(new Error(`ENOENT: ${path}`), { code: "ENOENT" }); },
            async mkdir() {},
            async writeFile() {},
            async readFile() { return Buffer.from(""); },
          },
          async exec(/** @type {string[]} */ argv) {
            const cmd = argv.join(" ");
            const ok = (/** @type {string} */ stdout = "") => ({ exitCode: 0, signal: null, stdout, stderr: "", stdoutTruncated: false, stderrTruncated: false });
            if (cmd.startsWith("mktemp")) return ok("/tmp/dsh-wsl-snapshot-wt-1\n");
            if (cmd.includes("rev-parse")) return ok(`${args.root}\n/home/u/project/.git/worktrees/feat\n/home/u/project/.git/objects\n`);
            if (cmd.includes("write-tree")) return ok(`${"c".repeat(40)}\n`);
            return ok();
          },
        };
        return options.result.parse(await fn(args, env));
      };
    },
  };
  /** @type {Record<string, Function[]>} */
  const listeners = {};
  const ctx = {
    [Context.services]: { store: Object.create(null) },
    [Context.isolate]: {},
    on(/** @type {string} */ name, /** @type {Function} */ callback) { (listeners[name] ??= []).push(callback); return () => {}; },
    effect() { return () => {}; },
    get(/** @type {string} */ name) { return name === "execHosts" ? registry : undefined; },
    logger: { info() {}, warn() {}, error() {}, debug() {} },
    provide() {},
    subprocess: { async resolveExecutable() { throw new Error("no host git"); } },
    fs: {},
  };
  try {
    row.apply(/** @type {any} */ (ctx), {
      timeoutMs: 3000, outputMaxBytes: 8 * 1024 * 1024, maxFiles: 500,
      maxFileBytes: 1024, diffTimeoutMs: 100, remoteWorkspaceStore: store,
    });
    const session = {
      id: "wt-session",
      header: { cwd: placeholder },
      append() { return { seq: 1 }; },
    };
    for (const callback of listeners["session/event"] ?? []) {
      callback(session, { type: "workspace-root/change", data: { cwd: worktreeLocal } });
    }
    for (const callback of listeners["session/event"] ?? []) {
      callback(session, { type: "turn/start", data: { turn: 1 } });
    }
    await new Promise((resolve) => setTimeout(resolve, 20));
    assert.deepEqual(snapshotRoots, ["/home/u/project/.agents/worktrees/feat"]);
    for (const callback of listeners["session/disposed"] ?? []) callback(session);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("workspace-changes-wsl sweeps orphan scratches once per host while keeping live ones", async () => {
  const root = mkdtempSync(join(tmpdir(), "dsh-wchg-sweep-"));
  const store = join(root, "store");
  const placeholder = join(store, "0123456789abcdef", "project");
  mkdirSync(placeholder, { recursive: true });
  writeFileSync(join(store, "0123456789abcdef.json"), JSON.stringify({
    host: "wsl-sweep", cwd: "/home/u/project", directory: "project",
  }));
  let readdirCalls = 0;
  let mktempCount = 0;
  let snapshots = 0;
  /** @type {string[]} */
  const removed = [];
  const stale = "dsh-wsl-snapshot-stale-orphan";
  const oldMs = Date.now() - 48 * 60 * 60 * 1000;
  const registry = {
    handle(/** @type {string} */ name) { return name; },
    define(/** @type {Function} */ fn, /** @type {any} */ options) {
      return async (/** @type {string} */ _handle, /** @type {any} */ args, /** @type {any} */ opts) => {
        const env = {
          signal: opts.signal,
          fs: {
            async readdir(/** @type {string} */ dir) {
              assert.equal(dir, "/tmp");
              readdirCalls += 1;
              return [stale, "dsh-wsl-snapshot-test-1"];
            },
            async lstat(/** @type {string} */ path) {
              if (path === `/tmp/${stale}` || path === "/tmp/dsh-wsl-snapshot-test-1") {
                return { isDirectory: () => true, isSymbolicLink: () => false, isFile: () => false, mtimeMs: oldMs, size: 0 };
              }
              throw Object.assign(new Error(`ENOENT: ${path}`), { code: "ENOENT" });
            },
            async rm(/** @type {string} */ path) { removed.push(path); },
            async mkdir() {},
            async writeFile() {},
            async readFile() { return Buffer.from(""); },
          },
          async exec(/** @type {string[]} */ argv) {
            const cmd = argv.join(" ");
            const ok = (/** @type {string} */ stdout = "") => ({ exitCode: 0, signal: null, stdout, stderr: "", stdoutTruncated: false, stderrTruncated: false });
            if (cmd.startsWith("mktemp")) { mktempCount += 1; return ok(`/tmp/dsh-wsl-snapshot-test-${mktempCount}\n`); }
            if (cmd.includes("rev-parse")) return ok("/home/u/project\n/home/u/project/.git\n/home/u/project/.git/objects\n");
            if (cmd.includes("write-tree")) return ok(`${snapshots++ === 0 ? "a".repeat(40) : "b".repeat(40)}\n`);
            return ok();
          },
        };
        return options.result.parse(await fn(args, env));
      };
    },
  };
  /** @type {Record<string, Function[]>} */
  const listeners = {};
  const ctx = {
    [Context.services]: { store: Object.create(null) },
    [Context.isolate]: {},
    on(/** @type {string} */ name, /** @type {Function} */ callback) { (listeners[name] ??= []).push(callback); return () => {}; },
    effect() { return () => {}; },
    get(/** @type {string} */ name) { return name === "execHosts" ? registry : undefined; },
    logger: { info() {}, warn() {}, error() {}, debug() {} },
    provide() {},
    subprocess: { async resolveExecutable() { throw new Error("no host git"); } },
    fs: {},
  };
  try {
    row.apply(/** @type {any} */ (ctx), {
      timeoutMs: 3000, outputMaxBytes: 8 * 1024 * 1024, maxFiles: 500,
      maxFileBytes: 1024, diffTimeoutMs: 100, remoteWorkspaceStore: store,
    });
    const session = {
      id: "sweep-session",
      header: { cwd: placeholder },
      append() { return { seq: 1 }; },
    };
    for (const callback of listeners["session/event"] ?? []) callback(session, { type: "turn/start", data: { turn: 1 } });
    for (const callback of listeners["session/event"] ?? []) callback(session, { type: "turn/start", data: { turn: 2 } });
    await new Promise((resolve) => setTimeout(resolve, 30));
    assert.equal(readdirCalls, 1, "orphan sweep runs once per host handle");
    assert.ok(removed.includes(`/tmp/${stale}`), "stale orphan scratch is removed");
    for (const callback of listeners["session/disposed"] ?? []) callback(session);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
