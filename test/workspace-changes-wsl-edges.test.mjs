/**
 * Edge coverage for the workspaceChanges replacement: missing exec hosts,
 * invalid remote markers, a failed baseline, still-remote root changes and the
 * turn/end event path.
 *
 *   node --test test/workspace-changes-wsl-edges.test.mjs
 */
import assert from "node:assert/strict";
import test from "node:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as row from "../lib/workspace-changes-wsl.js";
import { Context } from "@deepseek-ai/cordis";

const CONFIG = {
  timeoutMs: 3000, outputMaxBytes: 8 * 1024 * 1024, maxFiles: 500,
  maxFileBytes: 1024, diffTimeoutMs: 100,
};

test("remote workspace edges: unavailable execHosts, bad marker, still-remote change, turn/end and failed baseline", async () => {
  const root = mkdtempSync(join(tmpdir(), "dsh-wchg-edges-"));
  const store = join(root, "store");
  const placeholder = join(store, "0123456789abcdef", "project");
  mkdirSync(placeholder, { recursive: true });
  writeFileSync(join(store, "0123456789abcdef.json"), JSON.stringify({
    host: "wsl-ubuntu", cwd: "/home/u/project", directory: "project",
  }));
  /** @type {Record<string, Function[]>} */
  const listeners = {};
  /** @type {string[]} */
  const warns = [];
  /** @type {any} */
  let registry;
  let failBaseline = false;
  let snapshots = 0;
  let mktempCount = 0;
  /** @type {any} */
  let service;
  const ctx = {
    [Context.services]: { store: Object.create(null) },
    [Context.isolate]: {},
    on(/** @type {string} */ name, /** @type {Function} */ callback) { (listeners[name] ??= []).push(callback); return () => {}; },
    effect() { return () => {}; },
    /** @param {string} name */
    get(name) { return name === "execHosts" ? registry : undefined; },
    logger: { info() {}, warn(/** @type {string} */ message) { warns.push(message); }, error() {}, debug() {} },
    provide(/** @type {string} */ name, /** @type {any} */ value) { if (name === "workspaceChanges") service = value; },
    subprocess: { async resolveExecutable() { throw new Error("host git unavailable in fixture"); } },
    fs: {},
  };
  try {
    row.apply(/** @type {any} */ (ctx), { ...CONFIG, remoteWorkspaceStore: store });
    assert.equal(typeof service?.summary, "function");

    const event = (/** @type {any} */ session, /** @type {any} */ raw) => {
      for (const callback of listeners["session/event"] ?? []) callback(session, raw);
    };
    const session = (/** @type {string} */ id) => ({
      id, events: /** @type {any[]} */ ([]), header: { cwd: placeholder },
      append(/** @type {string} */ type, /** @type {any} */ data) {
        const next = { type, data, seq: this.events.length + 1 };
        this.events.push(next);
        return next;
      },
    });

    // No execHosts registry: a remote turn start warns and skips silently.
    const withoutHosts = session("no-hosts");
    event(withoutHosts, { type: "turn/start", data: { turn: 1 } });
    assert.ok(warns.some((message) => message.includes("execHosts is unavailable for a remote workspace turn")));
    for (const callback of listeners["session/disposed"] ?? []) callback(withoutHosts);

    // A path inside the store but not a placeholder marker throws in mapping;
    // stateFor catches it, warns, and the turn is reported unavailable.
    const badMarker = session("bad-marker");
    badMarker.header.cwd = join(store, "not-a-placeholder", "project");
    event(badMarker, { type: "turn/start", data: { turn: 1 } });
    assert.ok(warns.some((message) => message.includes("not a workspace placeholder")));

    registry = {
      /** @param {string} name */
      handle(name) { return name; },
      /** @param {Function} fn @param {any} options */
      define(fn, options) {
        return async (/** @type {string} */ _handle, /** @type {any} */ args, /** @type {any} */ opts) => {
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
            /** @param {string[]} argv */
            async exec(argv) {
              const cmd = argv.join(" ");
              /** @param {string} stdout @param {number} [exitCode] @param {string} [stderr] */
              const ok = (stdout = "", exitCode = 0, stderr = "") => ({
                exitCode, signal: null, stdout, stderr, stdoutTruncated: false, stderrTruncated: false,
              });
              if (cmd.startsWith("mktemp")) { mktempCount += 1; return failBaseline ? ok("", 1, "mktemp failed") : ok(`/tmp/dsh-wsl-snapshot-edge-${mktempCount}\n`); }
              if (cmd.includes("rev-parse")) return ok("/home/u/project\n/home/u/project/.git\n/home/u/project/.git/objects\n");
              if (cmd.includes("init --bare")) return ok();
              if (cmd.includes("config --local")) return ok();
              if (cmd.includes("ls-files --stage")) return ok("100644 1111111111111111111111111111111111111111 0\ttracked-ignored.txt\0");
              if (cmd.includes("update-index -z --index-info")) return ok();
              if (cmd.includes("add --all")) return ok();
              if (cmd.includes("write-tree")) return ok(`${snapshots++ === 0 ? "a".repeat(40) : "b".repeat(40)}\n`);
              if (cmd.includes("update-ref")) return ok();
              if (cmd.includes("repack")) return ok();
              if (cmd.includes("diff-tree")) return ok("1\t0\tfile.txt\0");
              if (cmd.includes("ls-tree")) return ok(`100644 blob ${"c".repeat(40)} 4\tfile.txt\0`);
              if (cmd.includes("cat-file -s")) return ok("4\n");
              if (cmd.includes("cat-file blob")) return ok("new\n");
              if (cmd.startsWith("rm -rf")) return ok();
              throw new Error(`unexpected command: ${cmd}`);
            },
          };
          return options.result.parse(await fn(args, env));
        };
      },
    };

    // A still-remote workspace-root/change refreshes the state, then turn/end
    // records the summary and diff (without the agent/turn-stopping hook).
    const ended = session("turn-end-session");
    event(ended, { type: "turn/start", data: { turn: 1 } });
    await new Promise((resolve) => setTimeout(resolve, 10));
    event(ended, { type: "workspace-root/change", data: { cwd: placeholder } });
    event(ended, { type: "tool/result", seq: 2, data: { turn: 1 } });
    event(ended, { type: "turn/end", data: { turn: 1 } });
    await new Promise((resolve) => setTimeout(resolve, 30));
    const announced = ended.events.find((entry) => entry.type === "workspace/changes");
    assert.ok(announced !== undefined, "turn/end triggers the remote recorder");
    assert.equal(service.summary("turn-end-session", announced.seq)?.total, 1);
    const diff = await service.diff("turn-end-session", announced.seq, 0, new AbortController().signal);
    assert.equal(diff?.kind, "text");
    // Repeating the hook after the turn was already recorded is a no-op.
    for (const callback of listeners["agent/turn-stopping"] ?? []) await callback({ agent: { session: ended }, turn: 1 });
    assert.equal(ended.events.filter((entry) => entry.type === "workspace/changes").length, 1);
    for (const callback of listeners["session/disposed"] ?? []) callback(ended);

    // A failed baseline leaves nothing to record when the turn stops.
    failBaseline = true;
    const failed = session("failed-baseline");
    event(failed, { type: "turn/start", data: { turn: 1 } });
    await new Promise((resolve) => setTimeout(resolve, 10));
    event(failed, { type: "tool/result", seq: 2, data: { turn: 1 } });
    for (const callback of listeners["agent/turn-stopping"] ?? []) await callback({ agent: { session: failed }, turn: 1 });
    assert.equal(failed.events.filter((entry) => entry.type === "workspace/changes").length, 0);
    for (const callback of listeners["session/disposed"] ?? []) callback(failed);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
