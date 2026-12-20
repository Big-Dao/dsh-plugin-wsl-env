/**
 * Pure tests for remote numstat parsing.
 *
 *   node --test test/remote-changes.test.mjs
 */
import assert from "node:assert/strict";
import test from "node:test";
import { compareRemoteText, parseRemoteNumstat } from "../lib/remote-changes.js";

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
