/**
 * Tests for `scripts/adoption-snapshot.mjs` that hold with or without network
 * egress: the argument gate, and the never-write-on-failure contract.
 *
 *   node --test test/adoption-snapshot.test.mjs
 */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const SCRIPT = join(ROOT, "scripts", "adoption-snapshot.mjs");
const LOG = join(ROOT, "docs", "superpowers", "adoption.md");

test("a malformed --at date is a usage error before any fetch", () => {
  const run = spawnSync(process.execPath, [SCRIPT, "--at", "yesterday"], { encoding: "utf8" });
  assert.equal(run.status, 2, run.stderr);
  assert.match(run.stderr, /usage: node scripts\/adoption-snapshot\.mjs/u);
});

test("--json prints one snapshot object, or fails loudly without egress, and never writes the log", () => {
  const before = readFileSync(LOG, "utf8");
  const run = spawnSync(process.execPath, [SCRIPT, "--json"], { encoding: "utf8", timeout: 60_000 });
  if (run.status === 0) {
    const snapshot = JSON.parse(run.stdout);
    assert.equal(snapshot.package, "dsh-plugin-wsl-env");
    assert.match(snapshot.day, /^\d{4}-\d{2}-\d{2}$/u);
    assert.ok(Number.isInteger(snapshot.lastWeek) && Number.isInteger(snapshot.lastMonth));
  } else {
    // No egress: the script says so and exits 1 — never a partial row.
    assert.equal(run.status, 1, run.stderr);
    assert.match(run.stderr, /adoption snapshot failed/u);
  }
  assert.equal(readFileSync(LOG, "utf8"), before, "--json never touches the log");
});
