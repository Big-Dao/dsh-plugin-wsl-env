import assert from "node:assert/strict";
import { test } from "node:test";
import { DEFAULT_WEIGHTS, partitionTestFiles, shardList } from "../scripts/test-shard.mjs";

test("partitionTestFiles partitions every file exactly once and is deterministic", () => {
  const files = ["test/a.test.mjs", "test/b.test.mjs", "test/c.test.mjs", "test/d.test.mjs", "test/e.test.mjs"];
  const map = /** @type {Record<string, number>} */ ({ "test/a.test.mjs": 50, "test/b.test.mjs": 30, "test/c.test.mjs": 25, "test/d.test.mjs": 20, "test/e.test.mjs": 15 });
  const parts = partitionTestFiles(files, (f) => (map[f] ?? 1), 3);
  assert.equal(parts.length, 3);
  assert.deepEqual(parts.flat().sort(), [...files].sort());
  assert.deepEqual(parts, partitionTestFiles(files, (f) => (map[f] ?? 1), 3));
});

test("partitionTestFiles keeps equal items spread evenly", () => {
  const files = Array.from({ length: 20 }, (_, i) => "test/f" + String(i).padStart(2, "0") + ".test.mjs");
  const parts = partitionTestFiles(files, () => 10, 4);
  assert.deepEqual(parts.map((p) => p.length), [5, 5, 5, 5]);
});

test("shardList validates shard bounds", () => {
  assert.throws(() => shardList(["test/a.test.mjs"], 0, 2));
  assert.throws(() => shardList(["test/a.test.mjs"], 3, 2));
  assert.throws(() => partitionTestFiles(["test/a.test.mjs"], () => 1, 0));
});

test("real unit test files partition into complete disjoint balanced shards", async () => {
  const fs = await import("node:fs");
  const { partitionTestFiles, estimateWeight } = await import("../scripts/test-shard.mjs");
  const all = fs.readdirSync(new URL("./", import.meta.url)).filter((n) => n.endsWith(".test.mjs")).map((n) => "test/" + n);
  assert.ok(all.length > 100, "found unit files");
  const parts = partitionTestFiles(all, (f) => estimateWeight(f), 2);
  const flat = parts.flat().sort();
  assert.deepEqual(flat, [...all].sort(), "union equals full set, no duplicates");
  assert.ok((parts[0]?.length ?? 0) > 10 && (parts[1]?.length ?? 0) > 10, "both shards non-trivial");
  const loads = parts.map((p) => p.reduce((s, f) => s + estimateWeight(f), 0));
  const ratio = Math.max(...loads) / Math.min(...loads);
  assert.ok(ratio < 1.15, "balanced loads within 15% (ratio " + ratio.toFixed(3) + ")");
});

test("DEFAULT_WEIGHTS includes measured heavy parity and CLI suites rather than tiny size fallbacks", () => {
  /** @type {Array<[string, number]>} */
  const floors = [["cli-ci-174.test.mjs", 15], ["agent-171-parity.test.mjs", 15], ["agent-soak.test.mjs", 15], ["agent-parity.test.mjs", 12]];
  for (const [name, floor] of floors) {
    const w = DEFAULT_WEIGHTS[name];
    assert.ok(typeof w === "number", name + " has an explicit measured weight");
    assert.ok(w >= floor, name + " weight " + w + " >= " + floor);
  }
});
