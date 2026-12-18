#!/usr/bin/env node
/**
 * Adoption snapshot from public registry data — no telemetry.
 *
 * The plugin ships no telemetry and never will (ROADMAP's non-goals). The one
 * public signal available to anyone is the npm downloads API, which counts
 * registry fetches per package (and per version): CI runs, mirrors and caches
 * are in there, so the number is an order of magnitude, never a user count.
 * Its value is the trend between snapshots and the share of the current
 * `latest` version, which tells whether a release is being picked up.
 *
 * Appends one dated row to docs/superpowers/adoption.md (replacing the same
 * day's row), so the file is a log anyone can re-run and extend. A failed
 * fetch exits 1 and writes nothing — a missing row beats a fabricated one.
 *
 *   node scripts/adoption-snapshot.mjs [--json] [--at YYYY-MM-DD]
 *
 * Runs from any directory; reads package.json next to this script's parent.
 *
 * @module dsh-plugin-wsl/scripts/adoption-snapshot
 */
import { readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const LOG = join(ROOT, "docs", "superpowers", "adoption.md");
const API = "https://api.npmjs.org/downloads/point";
const REGISTRY = "https://registry.npmjs.org";

/**
 * Fetch one downloads point.
 * @param {string} path - the API path after `/point`.
 * @param {boolean} [allowMissing] - a 404 reads as 0: a version published
 *   today has no bucket yet, which is a fact, not a failure.
 * @returns {Promise<{ downloads: number }>} the point.
 */
const point = async (path, allowMissing = false) => {
  const response = await fetch(`${API}${path}`, { headers: { accept: "application/json" } });
  if (response.status === 404 && allowMissing) return { downloads: 0 };
  if (!response.ok) throw new Error(`${API}${path} answered ${response.status}`);
  return await response.json();
};

const args = process.argv.slice(2);
const json = args.includes("--json");
const atFlag = args.indexOf("--at");
const day = atFlag === -1 ? new Date().toISOString().slice(0, 10) : args[atFlag + 1];
if (json === false && (day === undefined || !/^\d{4}-\d{2}-\d{2}$/u.test(day))) {
  console.error("usage: node scripts/adoption-snapshot.mjs [--json] [--at YYYY-MM-DD]");
  process.exit(2);
}

const name = JSON.parse(readFileSync(join(ROOT, "package.json"), "utf8")).name;
let snapshot;
try {
  const latest = await fetch(`${REGISTRY}/${encodeURIComponent(name)}/latest`, { headers: { accept: "application/json" } });
  if (!latest.ok) throw new Error(`${REGISTRY}/${name}/latest answered ${latest.status}`);
  const { version } = await latest.json();
  const [week, month, current] = await Promise.all([
    point(`/last-week/${name}`),
    point(`/last-month/${name}`),
    point(`/last-month/${name}/${encodeURIComponent(version)}`, true),
  ]);
  snapshot = {
    day,
    package: name,
    latest: version,
    lastWeek: week.downloads,
    lastMonth: month.downloads,
    latestLastMonth: current.downloads,
    latestShare: month.downloads === 0 ? 0 : Math.round((100 * current.downloads) / month.downloads),
  };
} catch (error) {
  console.error(`adoption snapshot failed: ${String(error)}`);
  process.exit(1);
}

if (json) {
  console.log(JSON.stringify(snapshot));
  process.exit(0);
}

const header = "| date | last week | last month | `latest` | `latest` last month |";
const split = "|---|---|---|---|---|";
const row =
  `| ${snapshot.day} | ${snapshot.lastWeek} | ${snapshot.lastMonth} | ${snapshot.latest} | ` +
  `${snapshot.latestLastMonth} (${snapshot.latestShare}%) |`;
const text = readFileSync(LOG, "utf8");
const lines = text.split("\n");
const rows = lines.filter((line) => /^\| \d{4}-\d{2}-\d{2} \|/u.test(line) && !line.startsWith(`| ${snapshot.day} |`));
rows.push(row);
rows.sort();
const tableAt = lines.indexOf(header);
if (tableAt === -1) {
  console.error(`${LOG}: the table header was not found`);
  process.exit(1);
}
const before = lines.slice(0, tableAt);
const after = lines.slice(tableAt).filter((line) => !/^\| \d{4}-\d{2}-\d{2} \|/u.test(line));
// `after` keeps the header, the split line and whatever follows the table.
const splitAt = after.indexOf(split);
const rebuilt = [...before, ...after.slice(0, splitAt + 1), ...rows, ...after.slice(splitAt + 1)];
writeFileSync(LOG, rebuilt.join("\n"));
console.log(`${LOG}: ${snapshot.day} last week ${snapshot.lastWeek}, last month ${snapshot.lastMonth}, ${snapshot.latest} ${snapshot.latestLastMonth} (${snapshot.latestShare}%)`);
