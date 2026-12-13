#!/usr/bin/env node
/**
 * Peer-upgrade canary (WSL-209).
 *
 * The plugin's peerDependencies are floors (`>=` for the `dsh-*` packages,
 * caret for cordis/schemastery), so a newer harness line installs without a
 * plugin release — but a floor is only as good as its last verification. This
 * script compares the floors in `package.json` with one dist-tag (default
 * `next`, the rc line the plugin tracks), prints the exact version delta —
 * the signal to refresh the preset snapshot, re-run the
 * `docs/PEER-PARITY.md` comparison and raise the floor — and — with `--apply`
 * — installs that line into a scratch copy and runs the gates that read the
 * peer packages (`scratchSteps`). The workflow that calls it is
 * `.github/workflows/peer-canary.yml` (weekly + manual).
 *
 * Only `@deepseek-ai/dsh-*` peers follow the tag. cordis and schemastery keep
 * their dev pins: every package of a dsh line declares its own range for them
 * (the rc line, `cordis ~4.1.0`), and their `next` dist-tag is a separate alpha
 * line. On 2026-11-23 the canary rewrote cordis to that alpha, the routed root
 * filesystem no longer mounted through the Loader, and two red runs pointed at
 * a harness line that was byte-identical to the pinned one.
 *
 *   node scripts/peer-canary.mjs --check [--tag next] [--json]
 *   node scripts/peer-canary.mjs --apply [--tag next]
 *
 * `--check` exits 0 when the tag does not move past any floor, 2 when the line
 * moved, 1 when the registry could not be queried. `--apply` exits 0 when the
 * line is unchanged or the scratch tree passes, 1 when the upgrade fails.
 *
 * The summary table is written to `canary-summary.md` for the workflow's
 * `$GITHUB_STEP_SUMMARY`; SUPPORT.md's version table is updated from it.
 *
 * @module dsh-plugin-wsl/scripts/peer-canary
 */
import { execFileSync } from "node:child_process";
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { compareVersions } from "./doctor.mjs";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
/** Windows resolves the CLIs to `.cmd`, which execFile cannot spawn without a shell. */
const NPM = process.platform === "win32" ? "npm.cmd" : "npm";
const PNPM = process.platform === "win32" ? "pnpm.cmd" : "pnpm";
const SUMMARY = join(ROOT, "canary-summary.md");

/** A manifest's dependency blocks. */
/**
 * @typedef {object} Manifest
 * @property {string} [name]
 * @property {Record<string, string>} [peerDependencies]
 * @property {Record<string, string>} [devDependencies]
 */
/** One peer whose tagged version no longer satisfies the pin.
 * @typedef {object} PeerDelta
 * @property {string} name - the peer package.
 * @property {string} pinned - the range in package.json.
 * @property {string} latest - the tag's resolved version.
 */

/**
 * The commands the scratch tree runs, in order.
 *
 * The install turns pnpm's release-age window off. The pinned line's packages
 * are exact versions chosen on purpose, and `next` is by definition the line
 * that was published most recently: inside the window after a release, the
 * weekly run was refused by the supply-chain policy and reported a failed
 * install that was not one. The tarball-URL binding and trust checks stay on.
 *
 * The three checks after it are the gates that read the peer packages: the
 * build program type-checks `src/` under `strict` against the new declarations
 * (lint:build runs it into a scratch directory), `tsc --noEmit` covers
 * `test/**`, and the unit suite runs against the published artifacts. The
 * chain's earlier gates are left out on purpose: style, links and
 * requirements read no peer, and the doc consistency gate compares SUPPORT's
 * floor with the manifest's — a scratch manifest moves the floor without the
 * prose a floor-raising commit carries, so that gate failed on every canary
 * and stopped the chain before the type and unit gates ever ran.
 *
 * @param {string} [pnpm] - the pnpm executable, with the platform's suffix.
 * @returns {Array<[string, string[]]>} executable and arguments per step.
 */
export function scratchSteps(pnpm = PNPM) {
  return [
    [pnpm, ["install", "--no-frozen-lockfile", "--config.minimum-release-age=0"]],
    [pnpm, ["run", "lint:build"]],
    [pnpm, ["run", "lint:types"]],
    [pnpm, ["run", "test:unit"]],
  ];
}

/**
 * Whether a peer follows the queried dist-tag.
 *
 * The tag names the harness line. cordis and schemastery are not part of it:
 * each dsh package declares its own range for them, and their own `next` tag
 * tracks a different (alpha) release line, so a canary that moved them tested
 * a combination no harness release declares.
 * @param {string} name - the peer package.
 * @returns {boolean} whether the tag's version applies to it.
 */
export const tracksTag = (name) => name.startsWith("@deepseek-ai/dsh-");

/**
 * Compare each pinned peer against the tag's versions.
 * @param {Record<string, string>} pinned - `peerDependencies`.
 * @param {Record<string, string>} tagged - resolved `name -> version` for the tag.
 * @returns {PeerDelta[]} the peers whose floor the tag moves past, sorted by name.
 */
export function peerDelta(pinned, tagged) {
  /** @type {PeerDelta[]} */
  const delta = [];
  for (const [name, range] of Object.entries(pinned)) {
    const latest = tagged[name];
    if (latest === undefined) continue;
    const base = range.replace(/^[~^>=]+/u, "");
    // Only a NEWER tag is a canary event; a floor ahead of the tag (different
    // release cadence, e.g. cordis) is not a regression to test.
    if (compareVersions(latest, base) > 0) delta.push({ name, pinned: range, latest });
  }
  return delta.sort((left, right) => left.name.localeCompare(right.name));
}

/**
 * Move one manifest's peer/dev pins onto the tagged versions, keeping the
 * declared range shape: a floor stays a floor, a caret or tilde range stays
 * what it was (a canary pass should not silently widen a range).
 * @param {Manifest} manifest - the parsed manifest.
 * @param {Record<string, string>} tagged - resolved `name -> version` for the tag.
 * @returns {Manifest} a copy with the pins rewritten.
 */
export function rewriteManifest(manifest, tagged) {
  /** @param {Record<string, string> | undefined} block - one dependency block. */
  const rewrite = (block) => {
    if (block === undefined) return block;
    const next = { ...block };
    for (const [name, version] of Object.entries(tagged)) {
      const pinned = next[name];
      if (pinned === undefined) continue;
      next[name] = pinned.startsWith(">=") ? `>=${version}`
        : pinned.startsWith("~") ? `~${version}`
        : pinned.startsWith("^") ? `^${version}`
        : version;
    }
    return next;
  };
  return {
    ...manifest,
    peerDependencies: rewrite(manifest.peerDependencies),
    devDependencies: rewrite(manifest.devDependencies),
  };
}

/**
 * Resolve one tag for one package.
 * @param {string} name - the package.
 * @param {string} tag - the dist-tag.
 * @returns {string | undefined} the version, or undefined when the package has no such tag.
 */
function taggedVersion(name, tag) {
  const tags = JSON.parse(execFileSync(NPM, ["view", name, "dist-tags", "--json"], {
    cwd: ROOT,
    encoding: "utf8",
    env: {
      ...process.env,
      npm_config_update_notifier: "false",
      npm_config_cache: process.env.npm_config_cache ?? join(tmpdir(), "dsh-peer-canary-npm-cache"),
      npm_config_logs_dir: process.env.npm_config_logs_dir ?? join(tmpdir(), "dsh-peer-canary-npm-logs"),
    },
    timeout: 60_000,
    shell: process.platform === "win32",
  }));
  const version = /** @type {Record<string, string>} */ (tags)[tag];
  return typeof version === "string" ? version : undefined;
}

/**
 * Write the summary table.
 * @param {string} tag - the dist-tag queried.
 * @param {PeerDelta[]} delta - the peers that moved.
 * @param {string[]} lines - extra result lines.
 */
function writeSummary(tag, delta, lines) {
  const table = [
    `### Peer canary (tag \`${tag}\`)`,
    "",
    "| Package | Pinned | Tagged | Delta |",
    "|---|---|---|---|",
    ...delta.map((entry) => `| \`${entry.name}\` | \`${entry.pinned}\` | \`${entry.latest}\` | moved |`),
    ...(delta.length === 0 ? ["| — | — | — | no change |"] : []),
    "",
    ...lines,
    "",
  ];
  writeFileSync(SUMMARY, table.join("\n"));
  console.log(table.join("\n"));
}

/**
 * Run the canary.
 * @param {{ tag: string, apply: boolean, json: boolean }} options - the run options.
 * @returns {number} the exit status.
 */
function main(options) {
  const manifest = JSON.parse(readFileSync(join(ROOT, "package.json"), "utf8"));
  const pinned = /** @type {Record<string, string>} */ (manifest.peerDependencies ?? {});
  const held = Object.entries(/** @type {Record<string, string>} */ (manifest.devDependencies ?? {}))
    .filter(([name]) => name in pinned && !tracksTag(name))
    .map(([name, version]) => `\`${name}@${version}\``);
  /** @type {Record<string, string>} */
  const tagged = {};
  for (const name of Object.keys(pinned).filter(tracksTag)) {
    try {
      const version = taggedVersion(name, options.tag);
      if (version !== undefined) tagged[name] = version;
    } catch (error) {
      console.error(`peer-canary: could not query ${name}: ${error instanceof Error ? error.message : String(error)}`);
      return 1;
    }
  }
  const delta = peerDelta(pinned, tagged);
  const heldLine = `${held.join(", ")} keep their pins: the dsh line declares its own range for them.`;
  if (options.json) {
    console.log(JSON.stringify({ tag: options.tag, delta, tagged, held: held.map((entry) => entry.replace(/[`]/gu, "")) }, null, 2));
  }

  if (!options.apply) {
    writeSummary(options.tag, delta, [...(delta.length === 0 ? ["Every pin satisfies the tag."] : ["Run `node scripts/peer-canary.mjs --apply` to test the new line."]), heldLine]);
    return delta.length === 0 ? 0 : 2;
  }

  if (delta.length === 0) {
    writeSummary(options.tag, delta, ["Every pin satisfies the tag; nothing to upgrade.", heldLine]);
    return 0;
  }

  const scratch = mkdtempSync(join(tmpdir(), "dsh-peer-canary-"));
  /** @type {string[]} */
  const results = [];
  try {
    cpSync(ROOT, scratch, {
      recursive: true,
      filter: (source) => !/[\\/](node_modules|\.git|canary-summary\.md)$/.test(source) && !source.includes(".scratch"),
    });
    const nextManifest = rewriteManifest(manifest, tagged);
    writeFileSync(join(scratch, "package.json"), `${JSON.stringify(nextManifest, null, 2)}\n`);
    execFileSync("git", ["init", "-q"], { cwd: scratch });
    execFileSync("git", ["add", "-A"], { cwd: scratch });
    /**
     * Run one scratch-tree step, recording its verdict.
     * @param {string} command - the executable.
     * @param {string[]} args - its arguments.
     * @returns {boolean} whether it succeeded.
     */
    const run = (command, args) => {
      try {
        execFileSync(command, args, { cwd: scratch, stdio: "inherit", timeout: 600_000, shell: process.platform === "win32" });
        results.push(`PASS  \`${command} ${args.join(" ")}\``);
        return true;
      } catch {
        results.push(`FAIL  \`${command} ${args.join(" ")}\``);
        return false;
      }
    };
    // One failed step ends the run: nothing after it would be trustworthy.
    const ok = scratchSteps(PNPM).every(([command, args]) => run(command, args));
    writeSummary(options.tag, delta, results);
    return ok ? 0 : 1;
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}

if (process.argv[1] !== undefined && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const args = process.argv.slice(2);
  let tag = "next";
  let apply = false;
  let json = false;
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i] ?? "";
    if (arg === "--tag") tag = args[++i] ?? "next";
    else if (arg === "--apply") apply = true;
    else if (arg === "--json") json = true;
    else if (arg === "--check") apply = false;
    // `pnpm run <script> -- --flag` forwards the separator verbatim.
    else if (arg === "--") continue;
    else {
      console.error(`peer-canary: unknown option ${arg}`);
      process.exit(2);
    }
  }
  process.exitCode = main({ tag, apply, json });
}
