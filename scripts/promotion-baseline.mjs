#!/usr/bin/env node
/**
 * Record one weekly promotion baseline row (E1) from public sources.
 *
 * Nothing is telemetry: npm's download API, the GitHub API, and the npm
 * registry's `latest` tag — the same numbers any visitor can read. The row is
 * appended to `docs/superpowers/promotion-baseline.md`; the file's table is the
 * authority for trend questions, and the channels' own dashboards are the only
 * place referral traffic exists (E2 reads GitHub traffic, which needs a token
 * with push access and is not fetched here).
 *
 *   node scripts/promotion-baseline.mjs
 *   node scripts/promotion-baseline.mjs --date 2026-12-15 --dry-run
 */
import { readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const FILE = join(ROOT, "docs", "superpowers", "promotion-baseline.md");
const PACKAGE = "dsh-plugin-wsl-env";
const REPO = "Big-Dao/dsh-plugin-wsl-env";

/**
 * Fetch one JSON document.
 * @param {string} url - the URL.
 * @returns {Promise<any>} the parsed body.
 */
const getJson = async (url) => {
  const response = await fetch(url, { headers: { accept: "application/json", "user-agent": "dsh-plugin-wsl-env" } });
  if (!response.ok) throw new Error(`${url} answered ${response.status}`);
  return response.json();
};

/**
 * The date a run records, in the browser's zone (UTC+08 in this project).
 * @param {string | undefined} explicit - an override.
 * @returns {string} `YYYY-MM-DD`.
 */
const dateOf = (explicit) => {
  if (explicit !== undefined && explicit.length > 0) return explicit;
  const now = new Date(Date.now() + 8 * 3600_000);
  return now.toISOString().slice(0, 10);
};

const main = async () => {
  const argv = process.argv.slice(2);
  const dryRun = argv.includes("--dry-run");
  const dateFlag = argv.indexOf("--date");
  const date = dateOf(dateFlag >= 0 ? argv[dateFlag + 1] : undefined);
  const [week, month, repo, latest] = await Promise.all([
    getJson(`https://api.npmjs.org/downloads/point/last-week/${PACKAGE}`),
    getJson(`https://api.npmjs.org/downloads/point/last-month/${PACKAGE}`),
    getJson(`https://api.github.com/repos/${REPO}`),
    getJson(`https://registry.npmjs.org/${PACKAGE}/latest`),
  ]);
  const row = `| ${date} | ${week.downloads} | ${month.downloads} | ${repo.stargazers_count} | ${repo.forks_count} | ${repo.open_issues_count} | ${latest.version} |`;
  if (dryRun) {
    console.log(row);
    return;
  }
  const text = readFileSync(FILE, "utf8");
  if (text.includes(`\n${row}`)) {
    console.log("row already recorded:", row);
    return;
  }
  // Append below the table: the file ends with the table, then a notes section.
  const marker = "\n## 记录方式\n";
  const at = text.indexOf(marker);
  const next = at < 0
    ? `${text.trimEnd()}\n${row}\n`
    : `${text.slice(0, at).trimEnd()}\n${row}\n${text.slice(at)}`;
  writeFileSync(FILE, next);
  console.log("recorded:", row);
};

await main();
