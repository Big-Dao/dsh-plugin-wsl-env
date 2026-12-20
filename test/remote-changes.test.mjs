/**
 * Pure tests for remote numstat parsing.
 *
 *   node --test test/remote-changes.test.mjs
 */
import assert from "node:assert/strict";
import test from "node:test";
import { parseRemoteNumstat } from "../lib/remote-changes.js";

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
