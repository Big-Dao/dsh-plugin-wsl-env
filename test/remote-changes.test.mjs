/**
 * Pure tests for remote numstat parsing.
 *
 *   node --test test/remote-changes.test.mjs
 */
import assert from "node:assert/strict";
import test from "node:test";
import { compareRemoteText, parseRemoteNumstat, RemoteChangeRecorder } from "../lib/remote-changes.js";

test("parseRemoteNumstat handles normal, binary and rename records", () => {
  assert.deepEqual(parseRemoteNumstat("1\t2\tsrc/a.ts\0-\t-\timg.png\0"), [
    { path: "src/a.ts", added: 1, deleted: 2, binary: false },
    { path: "img.png", added: 0, deleted: 0, binary: true },
  ]);
  assert.deepEqual(parseRemoteNumstat("0\t0\t\0old/a.ts\0new/a.ts\0"), [
    { path: "new/a.ts", oldPath: "old/a.ts", added: 0, deleted: 0, binary: false },
  ]);
  assert.deepEqual(parseRemoteNumstat(""), []);
});

test("parseRemoteNumstat refuses incomplete or malformed output", () => {
  assert.throws(() => parseRemoteNumstat("1\t2\ta.ts"), /NUL-terminated/u);
  assert.throws(() => parseRemoteNumstat("bad\0"), /malformed/u);
  assert.throws(() => parseRemoteNumstat("x\t2\ta.ts\0"), /malformed remote numstat counts/u);
  assert.throws(() => parseRemoteNumstat("0\t0\t\0old.ts\0"), /rename/u);
});

test("compareRemoteText produces unified hunks, counts and coarse fallback", () => {
  const changed = compareRemoteText("a\nb\nc\nd\ne\nf\n", "a\nB\nc\nd\ne\nf\ng\n");
  assert.equal(changed.coarse, false);
  assert.equal(changed.added, 2);
  assert.equal(changed.deleted, 1);
  assert.equal(changed.hunks.length, 1);
  assert.deepEqual(changed.hunks[0]?.lines, [" a", "-b", "+B", " c", " d", " e", " f", "+g"]);
  assert.deepEqual(compareRemoteText("same\n", "same\n"), { hunks: [], coarse: false, added: 0, deleted: 0 });
  assert.deepEqual(compareRemoteText(null, "hello\n", 100), {
    hunks: [{ oldStart: 1, oldLines: 0, newStart: 1, newLines: 1, lines: ["+hello"] }],
    coarse: false, added: 1, deleted: 0,
  });
  const coarse = compareRemoteText("a\nb\nc\n", "x\ny\nz\n", 0);
  assert.equal(coarse.coarse, true);
  assert.deepEqual(coarse.hunks[0]?.lines, ["-a", "-b", "-c", "+x", "+y", "+z"]);
  assert.equal(coarse.added, 3);
  assert.equal(coarse.deleted, 3);
});

/**
 * @param {string} scratch
 */
function snapshotAt(scratch) {
  return { root: "/home/u/project", gitDir: `${scratch}/gitdir`, objects: `${scratch}/gitdir/objects`, scratch, tree: "a".repeat(40) };
}

test("RemoteChangeRecorder.finish removes the after snapshot under a fresh signal even when aborted", async () => {
  const before = snapshotAt("/tmp/dsh-wsl-snapshot-before-unit");
  const after = { ...snapshotAt("/tmp/dsh-wsl-snapshot-after-unit"), tree: "b".repeat(40) };
  /** @type {Array<{ scratch: string, aborted: boolean, isRunSignal: boolean }>} */
  const removals = [];
  const controller = new AbortController();
  const fakeGit = {
    async snapshot() { return after; },
    async diffTrees() {
      controller.abort();
      throw new Error("diff aborted with the run signal");
    },
    /** @param {string} scratch @param {AbortSignal} signal */
    async disposeSnapshot(scratch, signal) {
      removals.push({ scratch, aborted: signal.aborted, isRunSignal: signal === controller.signal });
      return { removed: true };
    },
  };
  const recorder = new RemoteChangeRecorder(/** @type {any} */ (fakeGit));
  await assert.rejects(() => recorder.finish("/home/u/project", before, controller.signal), /diff aborted with the run signal/u);
  assert.equal(removals.length, 1);
  assert.deepEqual(removals[0], { scratch: after.scratch, aborted: false, isRunSignal: false });
});

test("RemoteChangeRecorder.finish skips diffTrees when before and after trees match", async () => {
  const before = snapshotAt("/tmp/dsh-wsl-snapshot-same-before");
  const after = snapshotAt("/tmp/dsh-wsl-snapshot-same-after");
  let diffCalls = 0;
  const fakeGit = {
    async snapshot() { return after; },
    async diffTrees() {
      diffCalls += 1;
      throw new Error("diffTrees must not run for identical trees");
    },
  };
  const recorder = new RemoteChangeRecorder(/** @type {any} */ (fakeGit));
  const record = await recorder.finish("/home/u/project", before, new AbortController().signal);
  assert.equal(diffCalls, 0);
  assert.deepEqual(record, { root: after.root, before, after, entries: [] });
});

test("RemoteChangeRecorder.dispose deduplicates shared scratch paths and reports failures after settling both", async () => {
  /** @type {string[]} */
  const removed = [];
  const fakeGit = {
    /** @param {string} scratch */
    async disposeSnapshot(scratch) {
      removed.push(scratch);
      if (scratch.includes("broken")) throw new Error("cannot remove broken scratch");
      return { removed: true };
    },
  };
  const recorder = new RemoteChangeRecorder(/** @type {any} */ (fakeGit));
  const shared = snapshotAt("/tmp/dsh-wsl-snapshot-shared-unit");
  const signal = new AbortController().signal;
  await recorder.dispose({ root: shared.root, before: shared, after: shared, entries: [] }, signal);
  assert.deepEqual(removed, ["/tmp/dsh-wsl-snapshot-shared-unit"], "one scratch path is removed once per dispose call");

  removed.length = 0;
  const other = snapshotAt("/tmp/dsh-wsl-snapshot-broken-unit");
  await assert.rejects(
    () => recorder.dispose({ root: shared.root, before: shared, after: other, entries: [] }, signal),
    /cannot remove broken scratch/u,
  );
  assert.deepEqual(removed.sort(), ["/tmp/dsh-wsl-snapshot-broken-unit", "/tmp/dsh-wsl-snapshot-shared-unit"]);
});
