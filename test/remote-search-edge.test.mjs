/**
 * Edge coverage for the remote-workspace ripgrep SubprocessHandle bridge:
 * bounded collections, inherited/empty streams, cancellation and rejections.
 *
 *   node --test test/remote-search-edge.test.mjs
 */
import assert from "node:assert/strict";
import test from "node:test";
import { createRemoteSearchHandle } from "../lib/remote-search.js";

/** @param {any} stdout @param {any} stderr @param {any} [extra] */
function spec(stdout, stderr, extra = {}) {
  return { argv: ["C:\\pkg\\rg.exe", "--files"], cwd: "/tmp/placeholder", stdio: { stdin: "ignore", stdout, stderr }, graceMs: 100, ...extra };
}
/** @param {string} stdout @param {string} stderr @param {boolean} stdoutTruncated @param {boolean} stderrTruncated */
function result(stdout, stderr, stdoutTruncated = false, stderrTruncated = false) {
  return { exitCode: 0, signal: null, stdout, stderr, stdoutTruncated, stderrTruncated };
}
test("collected stdout and stderr keep the last maxBytes and report offsets and lossiness", async () => {
  const handle = createRemoteSearchHandle(
    /** @type {any} */ (spec({ maxBytes: 5 }, { maxBytes: 4 })),
    async () => result("0123456789", "abcdefgh"),
    ["rg", "--files"], "/home/u/project",
  );
  assert.equal(handle.stdout, undefined);
  assert.deepEqual(await handle.done, { exitCode: 0, signal: null });
  const stdout = handle.collected.stdout;
  assert.ok(stdout !== undefined);
  assert.deepEqual(stdout.readFrom(0), { text: "56789", nextOffset: 5, lossy: true });
  assert.deepEqual(stdout.readFrom(2), { text: "", nextOffset: 7, lossy: true });
  const stderr = handle.collected.stderr;
  assert.ok(stderr !== undefined);
  assert.deepEqual(stderr.readFrom(0), { text: "efgh", nextOffset: 4, lossy: true });
  assert.deepEqual(stderr.readFrom(1), { text: "", nextOffset: 5, lossy: true });
});

test("bounded collections under the cap are complete and non-lossy", async () => {
  const handle = createRemoteSearchHandle(
    /** @type {any} */ (spec({ maxBytes: 10 }, { maxBytes: 10 })),
    async () => result("ab", "cd"),
    ["rg", "--files"], "/home/u/project",
  );
  assert.deepEqual(await handle.done, { exitCode: 0, signal: null });
  assert.deepEqual(handle.collected.stdout?.readFrom(0), { text: "ab", nextOffset: 2, lossy: false });
  assert.deepEqual(handle.collected.stderr?.readFrom(0), { text: "cd", nextOffset: 2, lossy: false });
});

test("inherited stdout and pipe stderr expose no collected streams", async () => {
  /** @type {AbortSignal | undefined} */
  let received;
  const handle = createRemoteSearchHandle(
    /** @type {any} */ (spec("inherit", "pipe")),
    async (_argv, _cwd, signal) => { received = signal; return result("ignored", "oops"); },
    ["rg", "--files"], "/home/u/project",
  );
  assert.equal(handle.stdout, undefined);
  assert.deepEqual(await handle.done, { exitCode: 0, signal: null });
  assert.deepEqual(handle.collected, {});
  assert.ok(received !== undefined);
  assert.equal(received.aborted, false);
});

test("empty piped stdout still ends the stream and does not write a chunk", async () => {
  const handle = createRemoteSearchHandle(
    /** @type {any} */ (spec("pipe", "inherit")),
    async () => result("", "ignored"),
    ["rg", "--files"], "/home/u/project",
  );
  /** @type {string[]} */
  const chunks = [];
  handle.stdout?.on("data", (chunk) => chunks.push(chunk));
  handle.stdout?.resume();
  assert.deepEqual(await handle.done, { exitCode: 0, signal: null });
  assert.deepEqual(chunks, []);
  assert.equal(handle.collected.stdout, undefined);
  assert.equal(handle.collected.stderr, undefined);
});

test("terminate aborts the combined signal passed to the execution host", async () => {
  const outer = new AbortController();
  /** @type {AbortSignal | undefined} */
  let seen;
  const handle = createRemoteSearchHandle(
    /** @type {any} */ (spec({ maxBytes: 10 }, "inherit", { signal: outer.signal })),
    async (_argv, _cwd, signal) => {
      seen = signal;
      return await new Promise((resolve) => {
        if (signal.aborted) resolve(result("", ""));
        else signal.addEventListener("abort", () => resolve(result("", "")), { once: true });
      });
    },
    ["rg", "--files"], "/home/u/project",
  );
  assert.equal(seen?.aborted, false);
  handle.terminate();
  assert.equal(seen?.aborted, true);
  assert.deepEqual(await handle.done, { exitCode: 0, signal: null });
});

test("waitForExit honours an already-aborted signal, a later abort and completion", async () => {
  /** @type {(value: any) => void} */
  let release = () => {};
  const pending = createRemoteSearchHandle(
    /** @type {any} */ (spec("pipe", "pipe")),
    async () => await new Promise((resolve) => { release = resolve; }),
    ["rg", "--files"], "/home/u/project",
  );
  pending.stdout?.resume();
  const already = new AbortController();
  already.abort();
  assert.equal(await pending.waitForExit(already.signal), false);

  const later = new AbortController();
  const waiting = pending.waitForExit(later.signal);
  later.abort();
  assert.equal(await waiting, false);
  release(result("", ""));
  assert.deepEqual(await pending.done, { exitCode: 0, signal: null });

  const quick = createRemoteSearchHandle(
    /** @type {any} */ (spec("pipe", "inherit")),
    async () => result("ok", ""),
    ["rg", "--files"], "/home/u/project",
  );
  quick.stdout?.resume();
  assert.equal(await quick.waitForExit(new AbortController().signal), true);
});

test("a rejected execution destroys piped stdout and rejects done, with or without an Error", async () => {
  const failure = new Error("daemon went away");
  let streamError;
  const piped = createRemoteSearchHandle(
    /** @type {any} */ (spec("pipe", "pipe")),
    async () => { throw failure; },
    ["rg", "--files"], "/home/u/project",
  );
  piped.stdout?.on("error", (error) => { streamError = error; });
  await assert.rejects(piped.done, /daemon went away/u);
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(streamError, failure);
  assert.equal(piped.stdout?.destroyed, true);
  assert.equal(await piped.waitForExit(), true);

  const inherited = createRemoteSearchHandle(
    /** @type {any} */ (spec("inherit", "inherit")),
    async () => { throw "plain refusal"; },
    ["rg", "--files"], "/home/u/project",
  );
  await assert.rejects(inherited.done, /plain refusal/u);
  assert.equal(await inherited.waitForExit(new AbortController().signal), true);
});

test("a rejection after stdout was destroyed does not destroy it again", async () => {
  /** @type {(reason?: unknown) => void} */
  let rejectRun = () => {};
  const handle = createRemoteSearchHandle(
    /** @type {any} */ (spec("pipe", "inherit")),
    async () => await new Promise((_resolve, reject) => { rejectRun = reject; }),
    ["rg", "--files"], "/home/u/project",
  );
  handle.stdout?.on("error", () => {});
  handle.stdout?.destroy(new Error("consumer closed"));
  rejectRun(new Error("late daemon refusal"));
  await assert.rejects(handle.done, /late daemon refusal/u);
});
