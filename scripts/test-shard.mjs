
/**
 * Deterministic weight-balanced test shard runner for CI.
 *
 * Node's built-in test-shard assigns test files by path hash, which ignores
 * how long a file takes: on Windows CI that put the slow doctor suites onto
 * one shard (~129 s of tests) while the other ran ~53 s. This runner packs test
 * files with a longest-processing-time (LPT) greedy assignment using measured
 * relative weights (file size fallback for unknown/new files), then invokes
 * scripts/test-watchdog.mjs -> node --test with this shard's explicit file list.
 * Each CI shard runs on its own runner VM, so cross-file host state never
 * collides. Weights affect balance only, never which tests run: every shard
 * must contain files and the shards together partition all unit test files.
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { spawnSync } from "node:child_process";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

/** Measured standalone wall seconds for suites >= 3s (calibrated on the full local corpus; relative weights). */
/** @type {Record<string, number>} */
export const DEFAULT_WEIGHTS = {
  "agent-171-parity.test.mjs": 20,
  "agent-fs-script.test.mjs": 18,
  "agent-parity.test.mjs": 18,
  "agent-soak.test.mjs": 19,
  "agent.test.mjs": 33,
  "assert-red-before.test.mjs": 7,
  "bundle-mount.test.mjs": 15,
  "cli-ci-174.test.mjs": 24,
  "doctor-agent.test.mjs": 15,
  "doctor-batch.test.mjs": 6,
  "doctor-collector.test.mjs": 3,
  "doctor-conf.test.mjs": 22,
  "doctor-fix.test.mjs": 22,
  "doctor-session.test.mjs": 10,
  "doctor.test.mjs": 51,
  "environment-wsl.test.mjs": 4,
  "fs-routing-remote.test.mjs": 5,
  "fs-substrate.test.mjs": 15,
  "fsio-agent.test.mjs": 7,
  "lint-rules.test.mjs": 3,
  "migrate-cli.test.mjs": 8,
  "packaging.test.mjs": 10,
  "preflight.test.mjs": 10,
  "probe-runner.test.mjs": 7,
  "release-scripts.test.mjs": 9,
  "remote-watch.test.mjs": 3,
  "shell-env.test.mjs": 11,
  "shipped-scripts.test.mjs": 8,
  "watcher.test.mjs": 9,
};

/**
 * Estimate a file's relative weight in seconds (weights map wins, then size).
 * @param {string} file - repository-relative test file path (test/<name>.test.mjs).
 * @param {Record<string, number>} [weights] - optional weight overrides by basename.
 * @returns {number} positive relative weight.
 */
export function estimateWeight(file, weights = DEFAULT_WEIGHTS) {
  const base = file.slice(file.lastIndexOf("/") + 1);
  const w = weights[base];
  if (typeof w === "number" && w > 0) return w;
  try {
    const kb = fs.statSync(path.join(ROOT, file)).size / 1024;
    return Math.min(15, Math.max(2, Math.round(kb / 25)));
  } catch {
    return 4;
  }
}

/**
 * Pack files into total buckets by LPT (heaviest first, smallest-load bucket),
 * breaking ties deterministically by filename. Returns arrays in shard order.
 * @param {string[]} files - input test file paths (not mutated).
 * @param {(file: string) => number} weightFn - weight function.
 * @param {number} total - number of shards (>= 1 integer).
 * @returns {string[][]} exactly total buckets, each sorted alphabetically.
 */
export function partitionTestFiles(files, weightFn, total) {
  if (!Number.isInteger(total) || total < 1) throw new Error("total must be a positive integer");
  const sorted = [...files].sort((a, b) => (weightFn(b) - weightFn(a)) || a.localeCompare(b));
  /** @type {Array<{ idx: number, load: number, files: string[] }>} */
  const bins = Array.from({ length: total }, (_, idx) => ({ idx, load: 0, files: [] }));
  for (const f of sorted) {
    let best = /** @type {{ idx: number, load: number, files: string[] }} */ (bins[0]);
    for (const bin of bins) {
      if (bin.load < best.load || (bin.load === best.load && bin.idx < best.idx)) best = bin;
    }
    best.files.push(f);
    best.load += weightFn(f);
  }
  return bins.map((b) => b.files.slice().sort((a, b) => a.localeCompare(b)));
}

/**
 * Select one shard's file list.
 * @param {string[]} files - all unit test files.
 * @param {number} shard - 1-based shard index.
 * @param {number} total - total shard count.
 * @returns {string[]} files assigned to that shard.
 */
export function shardList(files, shard, total) {
  if (!Number.isInteger(shard) || shard < 1 || !Number.isInteger(total) || shard > total) {
    throw new Error("invalid shard " + String(shard) + "/" + String(total));
  }
  return /** @type {string[]} */ (partitionTestFiles(files, (f) => estimateWeight(f), total)[shard - 1]);
}

/** CLI entry: node scripts/test-shard.mjs <shard>/<total>. */
function main() {
  const spec = process.argv[2] ?? "";
  const m = spec.match(/^(\d+)\/(\d+)$/u);
  if (!m) {
    console.error("usage: node scripts/test-shard.mjs <shard>/<total>");
    process.exit(2);
  }
  const shard = Number(m[1]);
  const total = Number(m[2]);
  const all = fs.readdirSync(path.join(ROOT, "test"))
    .filter((name) => name.endsWith(".test.mjs"))
    .map((name) => "test/" + name)
    .sort();
  const files = shardList(all, shard, total);
  if (files.length === 0) {
    console.error("test-shard: shard " + spec + " is empty; refusing to run unfiltered test discovery");
    process.exit(2);
  }
  console.log("test-shard " + spec + ": running " + files.length + " of " + all.length + " test files");
  const watchdog = path.join(ROOT, "scripts", "test-watchdog.mjs");
  const r = spawnSync(process.execPath, [watchdog, "--", process.execPath, "--test", "--test-timeout=240000", ...files], {
    cwd: ROOT,
    stdio: "inherit",
    env: process.env,
  });
  process.exit(r.status ?? 1);
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  main();
}
