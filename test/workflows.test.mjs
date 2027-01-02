/**
 * The workflows' own semantics, read as YAML instead of regexes.
 *
 * `test/cloud-wsl-gate.test.mjs` asserts a handful of lines of
 * `cloud-wsl-gate.yml` by pattern; `release.yml`, `peer-canary.yml` and the
 * rest of `ci.yml` had no content assertions at all. A workflow is code the
 * repository ships to itself, and 2026-12-15 showed what an unread one costs:
 * the branch's CI had been red for nine runs, a release shipped on top of it,
 * and nothing in the suite would have noticed a gated publish losing its gate.
 *
 * These checks parse every workflow with the `yaml` library and assert the
 * decisions the documents rely on: a publish only after the candidate smoke
 * passed, and only on a tag push; a release never cancelled by a newer tag
 * while an ordinary CI run is; the red-before job's full history; the vendor
 * check in the native job; pinned actions and no persisted credentials
 * anywhere; a time budget on every job.
 *
 *   node --test test/workflows.test.mjs
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parse } from "yaml";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const DIR = join(ROOT, ".github", "workflows");
const FILES = readdirSync(DIR).filter((name) => name.endsWith(".yml")).sort();

/**
 * Parse one workflow.
 * @param {string} name - the file name under .github/workflows.
 * @returns {any} the parsed document.
 */
const load = (name) => parse(readFileSync(join(DIR, name), "utf8"));
/** @type {Map<string, any>} */
const workflows = new Map(FILES.map((name) => [name, load(name)]));

/**
 * The `uses:` values of every step in a job list.
 * @param {any[]} jobs - parsed jobs.
 * @returns {string[]} the action references.
 */
/** @param {any} job @returns {string[]} the `uses:` values of one job's steps. */
const stepUses = (job) => /** @type {any[]} */ (job.steps ?? []).map((/** @type {any} */ step) => String(step.uses ?? ""));
/** @param {any[]} jobs @returns {string[]} */
const usesOf = (jobs) => jobs.flatMap(stepUses).filter((uses) => uses.length > 0);

/**
 * Every checkout step's `with` block.
 * @param {any[]} jobs - parsed jobs.
 * @returns {any[]} the `with` blocks.
 */
/** @param {any} job @returns {any[]} */
const jobCheckouts = (job) => /** @type {any[]} */ (job.steps ?? []).filter((/** @type {any} */ step) => String(step.uses ?? "").startsWith("actions/checkout")).map((/** @type {any} */ step) => step.with ?? {});
/** @param {any[]} jobs @returns {any[]} */
const checkouts = (jobs) => jobs.flatMap(jobCheckouts);
/** @param {any} job @returns {string[]} the `run:` scripts of a job's steps. */
const runsOf = (job) => /** @type {any[]} */ (job.steps ?? []).map((/** @type {any} */ step) => String(step.run ?? ""));

test("every workflow parses and every job has a time budget", () => {
  for (const [name, doc] of workflows) {
    assert.ok(doc && typeof doc === "object", `${name} parses`);
    assert.ok(doc.jobs && Object.keys(doc.jobs).length > 0, `${name} has jobs`);
    for (const [id, job] of Object.entries(doc.jobs)) {
      assert.ok(typeof job["timeout-minutes"] === "number", `${name}: job ${id} declares timeout-minutes`);
    }
  }
});

test("peer-canary: setup-pnpm resolves from the plugin checkout path", () => {
  const workflow = workflows.get("peer-canary.yml");
  assert.ok(workflow);
  const job = workflow.jobs["upstream-contract"];
  const checkouts = jobCheckouts(job);
  assert.ok(checkouts.some((withBlock) => withBlock.path === "plugin"), "the plugin checkout uses a named path");
  const setup = job.steps.find((/** @type {any} */ step) => step.uses === "./.github/actions/setup-pnpm");
  assert.equal(setup, undefined, "setup-pnpm must not resolve from the workflow workspace root");
  assert.ok(job.steps.some((/** @type {any} */ step) => step.uses === "./plugin/.github/actions/setup-pnpm"), "setup-pnpm resolves from the plugin checkout");
});

test("actions are pinned by commit, and only a job that pushes to the repository keeps its checkout credentials", () => {
  for (const [name, doc] of workflows) {
    /** @type {any[]} */
    const jobs = Object.values(doc.jobs);
    for (const uses of usesOf(jobs)) {
      // A local composite action (`./.github/actions/...`) is this repository's own file.
      if (uses.startsWith(".")) continue;
      assert.match(uses, /@[0-9a-f]{40}(?:\s+#|$)/u, `${name}: ${uses} is pinned to a full commit sha`);
    }
    for (const [id, job] of Object.entries(doc.jobs)) {
      const pushes = runsOf(job).some((run) => /\bgit push\b/u.test(run));
      for (const withBlock of jobCheckouts(job)) {
        const declared = withBlock["persist-credentials"];
        assert.ok(declared === true || declared === false, `${name}: ${id} declares persist-credentials explicitly`);
        if (declared === true) assert.ok(pushes, `${name}: ${id} persists credentials but never pushes — the token only widens the job`);
      }
    }
  }
});

test("release: publish waits for the candidate smoke and only a tag push publishes", () => {
  const release = workflows.get("release.yml");
  assert.ok(release);
  assert.ok(Array.isArray(release.on.push.tags), "a tag push triggers the release");
  assert.ok(release.on.workflow_dispatch !== undefined, "a manual dispatch is the dry run");
  assert.equal(release.concurrency["cancel-in-progress"], false, "a newer tag never cancels a release in flight");

  const publish = release.jobs.publish;
  assert.match(String(publish.if), /github\.event_name == 'push'/u, "a dispatch never publishes");
  for (const needed of ["candidate-package-smoke", "pack-candidate", "gates"]) {
    assert.ok(publish.needs.includes(needed), `publish needs ${needed}`);
  }
  assert.ok(release.jobs["candidate-package-smoke"].needs.includes("pack-candidate"), "the smoke tests the very tarball that will be published");
  for (const id of ["market-index", "post-release-package-smoke"]) {
    assert.match(String(release.jobs[id].if), /github\.event_name == 'push'/u, `${id} runs only on a tag push`);
    assert.ok(release.jobs[id].needs.includes("publish"), `${id} follows publish`);
  }
});

test("release: publishing waits for the tagged commit's CI push run and checks the preset snapshot", () => {
  const release = workflows.get("release.yml");
  assert.ok(release);
  assert.ok(release.jobs.publish.needs.includes("ci-green"), "publish requires the main CI run");
  const job = release.jobs["ci-green"];
  assert.ok(job, "the CI status gate job exists");
  assert.match(String(job.if), /github\.event_name == 'push'/u, "the dry run does not require a main push run");
  assert.equal(job.permissions.actions, "read", "the status gate may only read Actions runs");
  assert.equal(jobCheckouts(job).length, 1, "the status gate checks out the script it runs");
  assert.equal(jobCheckouts(job)[0]?.["persist-credentials"], false, "the status gate never needs write credentials");
  const run = runsOf(job).join("\n");
  assert.match(run, /node scripts\/check-release-ci\.mjs --sha "\$GITHUB_SHA" --branch main --workflow ci\.yml/u);
  assert.match(runsOf(release.jobs.gates).join("\n"), /pnpm run check:preset-release/u);
});

test("ci: a newer push obsoletes the older run, and the Windows leg stays in the matrix", () => {
  const ci = workflows.get("ci.yml");
  assert.ok(ci);
  assert.equal(ci.concurrency["cancel-in-progress"], true, "an ordinary CI run yields to a newer push");
  const matrix = JSON.stringify(ci.jobs.test.strategy.matrix);
  assert.match(matrix, /windows-latest/u, "the Windows unit leg is kept: the plugin runs on a Windows host");
  assert.match(matrix, /ubuntu-latest/u);
});

test("ci: the Electron runtime cold-start job covers all four package-manager distro families", () => {
  const ci = workflows.get("ci.yml");
  const job = ci?.jobs["electron-runtime"];
  assert.ok(job, "the electron-runtime job exists");
  const matrix = JSON.stringify(job.strategy.matrix);
  assert.match(matrix, /debian:stable-slim/u);
  assert.match(matrix, /fedora:latest/u);
  assert.match(matrix, /opensuse\/tumbleweed/u);
  assert.match(matrix, /archlinux/u);
  const runs = runsOf(job).join("\n");
  assert.match(runs, /docker pull \$\{\{ matrix\.image \}\}/u);
  assert.match(runs, /node test\/electron-runtime-container\.mjs \$\{\{ matrix\.image \}\}/u);
});

test("ci: the red-before job has full history and judges the range as one unit", () => {
  const ci = workflows.get("ci.yml");
  const job = ci.jobs["red-before"];
  assert.ok(job, "the red-before job exists");
  assert.equal(checkouts([job])[0]["fetch-depth"], 0, "the parent of a fix commit must be present");
  const run = runsOf(job).join("\n");
  assert.match(run, /assert-red-before\.mjs --scope range/u, "a pull request is judged as one unit");
});

test("ci: the native job materializes vendored sources at build time and pins embedded paths", () => {
  const ci = workflows.get("ci.yml");
  const job = ci.jobs["native-package"];
  const steps = runsOf(job);
  assert.ok(steps.some((run) => /cargo vendor --locked --versioned-dirs agent\/native\/crate\/vendor/u.test(run)), "vendored sources are materialized from Cargo.lock before building");
  assert.ok(steps.some((run) => /source\.vendored-sources\.directory="agent\/native\/crate\/vendor"/u.test(run)), "cargo zigbuild uses the build-time vendor directory");
  const install = steps.find((run) => run.includes("cargo install cargo-zigbuild"));
  assert.ok(install, "the pinned zigbuild is installed");
  assert.ok(steps.some((run) => /--remap-path-prefix=.*\/rustc/u.test(run)), "embedded paths are remapped");
});

test("ci and release retry Chromium's shared-library install and fall back to launching the browser", () => {
  for (const { name, jobId } of /** @type {const} */ ([
    { name: "ci.yml", jobId: "browser" },
    { name: "release.yml", jobId: "gates" },
  ])) {
    const workflow = workflows.get(name);
    assert.ok(workflow);
    const run = runsOf(workflow.jobs[jobId]).join("\n");
    assert.match(run, /pnpm exec playwright install chromium/u, `${name} downloads Chromium separately`);
    assert.doesNotMatch(run, /playwright install --with-deps chromium/u, `${name} does not couple the browser download to apt update`);
    assert.match(run, /playwright install-deps chromium/u, `${name} installs shared libraries separately`);
    assert.match(run, /for attempt in 1 2 3/u, `${name} retries the apt-backed dependency step`);
    assert.match(run, /chromium\.launch\(\)/u, `${name} checks that the host libraries can launch Chromium when apt fails`);
  }
});

test("release: market-index generation runs read-only without tokens, and commit runs no external code (#170 item 1)", () => {
  const release = workflows.get("release.yml");
  const gen = release.jobs["market-index"];
  const commit = release.jobs["market-index-commit"];
  assert.ok(gen && commit, "both market-index jobs exist");
  assert.deepEqual(gen.permissions, { contents: "read" }, "the generation job cannot write to the repository");
  assert.equal(jobCheckouts(gen)[0]?.["persist-credentials"], false, "no git credential is left on disk for pnpm lifecycle scripts");
  for (const step of gen.steps) {
    const env = step.env ?? {};
    assert.equal(env.GH_TOKEN, undefined, `${step.name}: GH_TOKEN is not passed to generation`);
    assert.notEqual(env.GITHUB_TOKEN, "${{ github.token }}", `${step.name}: GITHUB_TOKEN is not the workflow token`);
  }
  const genRuns = runsOf(gen).join("\n");
  assert.match(genRuns, /\$\{GITHUB_REF_NAME#v\}/u, "the registry poll derives its version from the tag");
  assert.doesNotMatch(genRuns, /require\("\.\/package\.json"\)\.version/u, "the registry poll never reads main's package.json version");
  assert.doesNotMatch(genRuns, /git push/u, "the generation job never pushes");
  assert.ok(stepUses(gen).some((uses) => uses.startsWith("actions/upload-artifact@")), "generation hands market/ over as an artifact");

  assert.deepEqual(commit.permissions, { contents: "write" }, "only the commit job holds contents: write");
  assert.ok(commit.needs.includes("market-index"));
  assert.equal(commit.env?.GITHUB_TOKEN, undefined);
  const commitRuns = runsOf(commit).join("\n");
  assert.doesNotMatch(commitRuns, /market-regen\.sh|pnpm |npm /u, "the commit job executes no external package manager or generator");
  assert.doesNotMatch(commitRuns, /require\("\.\/package\.json"\)\.version/u, "the commit message uses the tag version, not main's version");
  assert.match(commitRuns, /\$\{GITHUB_REF_NAME#v\}/u);
  assert.match(commitRuns, /find market-artifact -type l/u, "symlinks in the artifact are refused");
  assert.match(commitRuns, /Array\.isArray\(index\.plugins\)/u, "index.json shape is validated before copying");
});

test("release: the market pages deploy is a separate least-privilege job that only dispatches the pages workflow", () => {
  const release = workflows.get("release.yml");
  const commit = release.jobs["market-index-commit"];
  const deploy = release.jobs["market-pages-deploy"];
  assert.ok(deploy, "the deploy job exists: a GITHUB_TOKEN push never triggers pages-market.yml's push trigger");
  assert.deepEqual(commit.outputs, { committed: "${{ steps.commit.outputs.committed }}" }, "the commit job reports whether it pushed");
  assert.match(runsOf(commit).join("\n"), /committed=true" >> "\$GITHUB_OUTPUT"/u);
  assert.match(runsOf(commit).join("\n"), /committed=false" >> "\$GITHUB_OUTPUT"/u);
  assert.doesNotMatch(runsOf(commit).join("\n"), /\bgh workflow run\b/u, "the commit job does not dispatch anything itself");
  assert.deepEqual(deploy.permissions, { actions: "write" }, "the deploy job holds actions: write alone");
  assert.deepEqual(deploy.needs, ["market-index-commit"]);
  assert.match(String(deploy.if), /github\.event_name == 'push'/u);
  assert.match(String(deploy.if), /needs\.market-index-commit\.outputs\.committed == 'true'/u, "an unchanged index deploys nothing");
  assert.equal(deploy.env?.GH_TOKEN, undefined, "no job-level GH_TOKEN beside the dispatch");
  assert.equal(deploy.env?.GITHUB_TOKEN, undefined);
  assert.equal(jobCheckouts(deploy).length, 0, "the deploy job does not check out the repository");
  assert.equal(deploy.steps.length, 1, "the deploy job has only the dispatch step");
  assert.equal(deploy.steps[0].env.GH_TOKEN, "${{ github.token }}", "the token is scoped to the single gh step");
  assert.match(String(deploy.steps[0].run), /gh workflow run pages-market\.yml --repo "\$GITHUB_REPOSITORY" --ref main/u);
  assert.doesNotMatch(runsOf(deploy).join("\n"), /\b(?:npm|pnpm|node)\b/u);
  assert.ok(deploy.steps.every((/** @type {any} */ step) => step.uses === undefined), "the deploy job runs no third-party action");
});

test("release: post-release smoke holds no write token and delegates failure reporting to a gh-only job (#170 item 2)", () => {
  const release = workflows.get("release.yml");
  const smoke = release.jobs["post-release-package-smoke"];
  const report = release.jobs["post-release-package-smoke-report"];
  assert.ok(smoke && report);
  assert.deepEqual(smoke.permissions, { contents: "read" }, "the smoke job is read-only");
  assert.equal(smoke.env.GH_TOKEN, undefined, "no job-level GH_TOKEN beside install/smoke");
  assert.equal(smoke.env.GITHUB_TOKEN, undefined);
  for (const step of smoke.steps) {
    assert.equal(step.env?.GH_TOKEN, undefined, `${step.name} has no GH_TOKEN`);
    assert.equal(step.env?.GITHUB_TOKEN, undefined, `${step.name} has no GITHUB_TOKEN`);
    assert.notEqual(String(step.run ?? "").includes("gh "), true, `${step.name} never calls gh`);
  }
  assert.match(String(report.if), /github\.event_name == 'push'/u);
  assert.match(String(report.if), /failure\(\)/u);
  assert.match(String(report.if), /needs\.post-release-package-smoke\.result == 'failure'/u, "pre-publish failures must not open a post-release smoke issue");
  assert.deepEqual(report.needs, ["post-release-package-smoke"]);
  assert.deepEqual(report.permissions, { contents: "write", issues: "write" });
  assert.equal(jobCheckouts(report).length, 0, "the report job does not even check out the repository");
  assert.equal(report.steps.length, 1, "the report job has only the report step");
  assert.equal(report.steps[0].env.GH_TOKEN, "${{ github.token }}", "the token is scoped to the single gh step");
  assert.doesNotMatch(runsOf(report).join("\n"), /\b(?:npm|pnpm|node)\b/u);
});

test("release: source gates verify the shipped native binaries against SHASUMS256.txt (#170 item 4)", () => {
  const release = workflows.get("release.yml");
  assert.match(runsOf(release.jobs.gates).join("\n"), /sha256sum -c agent\/native\/SHASUMS256\.txt/u);
});

test("cloud WSL gate mirror copies every non-peer runtime dependency (#170 item 3)", () => {
  const pkg = JSON.parse(readFileSync(join(ROOT, "package.json"), "utf8"));
  const raw = readFileSync(join(DIR, "cloud-wsl-gate.yml"), "utf8");
  const match = /foreach \(\$dep in @\(([^)]*)\)\)/u.exec(raw);
  assert.ok(match !== null, "cloud-wsl-gate declares the dependency list");
  const listed = (match[1] ?? "").match(/"[^"]+"/gu)?.map((entry) => entry.slice(1, -1)).sort() ?? [];
  assert.deepEqual(listed, Object.keys(pkg.dependencies ?? {}).sort(), "cloud-wsl-gate copies exactly package.json dependencies");
});

// The gate opens a WSL execution host on the shipped `daemonRuntime: electron`
// with the shipped `autoInstallSystemLibs: false`, so the distro must already
// carry the Electron runtime's shared libraries (every run from 5c11804c on
// ended on "Couldn't reach Ubuntu-24.04" for want of libnspr4.so). The list
// is the plugin's own, under the names Ubuntu 24.04 gives them.
test("cloud WSL gate provisions the Electron runtime libraries its own installer would", () => {
  const cloud = load("cloud-wsl-gate.yml");
  const provisioned = cloud.env?.ELECTRON_RUNTIME_PACKAGES;
  assert.equal(typeof provisioned, "string", "cloud-wsl-gate declares ELECTRON_RUNTIME_PACKAGES");
  const electronSource = readFileSync(join(ROOT, "src", "environment-electron-runtime.ts"), "utf8");
  const choices = /const ELECTRON_APT_PACKAGE_CHOICES = \[([\s\S]*?)\];/u.exec(electronSource)?.[1] ?? "";
  const noble = [...choices.matchAll(/"([^"]+)"/gu)]
    .map((entry) => entry[1] ?? "")
    .map((choice) => choice.split("|").find((name) => name.endsWith("t64")) ?? choice.split("|")[0] ?? "")
    .sort();
  assert.ok(noble.length > 0, "the plugin's Electron package choices were found");
  assert.deepEqual(
    provisioned.trim().split(/\s+/u).sort(),
    noble,
    "the gate installs exactly the plugin's Electron runtime packages, by their Ubuntu 24.04 names",
  );
  // Search every job for the provisioning step, so a job added ahead of the
  // one that provisions the distro cannot hide it.
  const steps = Object.values(cloud.jobs ?? {}).flatMap((job) => /** @type {any} */ (job)?.steps ?? []);
  const provision = steps.find((step) => String(/** @type {any} */ (step)?.uses ?? "").includes("provision-wsl"));
  assert.equal(
    /** @type {any} */ (provision)?.with?.["extra-packages"],
    "unzip ${{ env.ELECTRON_RUNTIME_PACKAGES }}",
    "the distro is provisioned with unzip and the Electron runtime libraries together",
  );
});

test("cloud WSL gate has a weekly scheduled drift check as well as push and pull-request triggers", () => {
  const cloud = workflows.get("cloud-wsl-gate.yml");
  assert.ok(cloud);
  const schedule = cloud.on.schedule;
  assert.ok(Array.isArray(schedule) && schedule.length > 0, "the real-machine gate is scheduled");
  assert.equal(schedule[0].cron, "23 4 * * 1", "the weekly drift check stays at one named off-peak time");
  assert.ok(cloud.on.push !== undefined, "pushes still run the real-machine gate");
  assert.ok(cloud.on.pull_request !== undefined, "pull requests still run the real-machine gate");
});

test("provision-wsl passes action inputs through env and never interpolates them into run scripts", () => {
  const action = parse(readFileSync(join(ROOT, ".github", "actions", "provision-wsl", "action.yml"), "utf8"));
  const steps = action.runs.steps;
  assert.ok(steps.length > 0, "the action declares steps");
  for (const step of steps) {
    const run = String(step.run ?? "");
    assert.doesNotMatch(run, /\$\{\{/, "no GitHub expression is interpolated into a script body");
    assert.doesNotMatch(run, /\$\{\{\s*inputs\./u, "inputs reach scripts via env only");
  }
  const env = steps[0].env ?? {};
  assert.equal(env.PROVISION_DISTRO, "${{ inputs.distro }}");
  assert.equal(env.PROVISION_USER, "${{ inputs.user }}");
  assert.equal(env.PROVISION_EXTRA_PACKAGES, "${{ inputs['extra-packages'] }}");
  const run = String(steps[0].run ?? "");
  assert.match(run, /\$env:PROVISION_DISTRO/u);
  assert.match(run, /\$env:PROVISION_USER/u);
  assert.match(run, /\$env:PROVISION_EXTRA_PACKAGES/u);
  assert.match(run, /'id -u "\$1"[^']*', "_", \$user/u, "the bash command receives the user as a positional argument");
  assert.match(run, /default=%s[^']*', "_", \$user/u);
  for (const needle of ["systemd=true", "--shutdown", '"--set-default", $distro', '"bubblewrap", "dbus", "git", "ca-certificates", "curl", "build-essential"', '"enable-linger", $user', "Wait-Job $job -Timeout $timeoutSec"]) {
    assert.ok(run.includes(needle), `provisioning script keeps ${needle}`);
  }
});

test("release workflow reads the first npm pack entry in both array and object shapes", () => {
  const raw = readFileSync(join(DIR, "release.yml"), "utf8");
  const expressions = [...raw.matchAll(/node -e '([^']+)'/g)].map((match) => match[1] ?? "");
  assert.ok(expressions.length >= 6, "every npm pack JSON read uses the shared shape-tolerant expression");
  assert.doesNotMatch(raw, /\[0\]\.(?:filename|integrity|files)/u, "no direct [0] indexing of npm pack output remains");
  const arrayEntry = { filename: "array package.tgz", integrity: "sha512-array", files: [{ path: "a" }, { path: "b" }] };
  const objectEntry = { filename: "object package.tgz", integrity: "sha512-object", files: [{ path: "a" }] };
  const payloads = [JSON.stringify([arrayEntry]), JSON.stringify({ "dsh-plugin-wsl-env": objectEntry })];
  const dir = mkdtempSync(join(tmpdir(), "dsh-pack-parse-"));
  try {
    for (const [index, payload] of payloads.entries()) {
      const file = join(dir, `pack-${index}.json`);
      writeFileSync(file, payload);
      const expected = index === 0 ? arrayEntry : objectEntry;
      for (const expression of expressions) {
        const read = (/** @type {string[]} */ fields) => spawnSync(process.execPath, ["-e", expression, file, ...fields], { encoding: "utf8" });
        const filename = read(["filename"]);
        assert.equal(filename.status, 0, filename.stderr);
        assert.equal(filename.stdout, expected.filename);
        const integrity = read(["integrity"]);
        assert.equal(integrity.status, 0, integrity.stderr);
        assert.equal(integrity.stdout, expected.integrity);
        const count = read(["files", "length"]);
        assert.equal(count.status, 0, count.stderr);
        assert.equal(count.stdout, String(expected.files.length));
      }
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("ci: static gate runs once in static job while unit shards run test:unit with test-shard", () => {
  const pkg = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"));
  assert.equal(pkg.scripts.test, "pnpm run test:static && pnpm run test:unit");
  const ci = workflows.get("ci.yml");
  const st = ci.jobs.static;
  assert.ok(st, "static job exists");
  const stRuns = runsOf(st).join("\n");
  assert.match(stRuns, /test:static/);
  const job = ci.jobs.test;
  assert.deepEqual(job.strategy.matrix.shard, [1, 2]);
  const runs = runsOf(job).join("\n");
  assert.match(runs, /node scripts\/test-shard\.mjs /);
  assert.ok(!runs.includes("pnpm test\n") && !runs.split("\n").some((l) => l.trim() === "pnpm test"), "unit jobs do not duplicate static chain");
  assert.ok(runs.includes("test:static") === false);
  assert.equal(st.needs, undefined, "static and unit run concurrently");
});

test("ci: native-package caches cargo-zigbuild binary with cargo install fallback", () => {
  const ci = workflows.get("ci.yml");
  const job = ci.jobs["native-package"];
  assert.ok(job, "native-package job exists");
  const steps = job.steps;
  const cacheIdx = steps.findIndex((/** @type {any} */ s) => s.name === "Restore cargo-zigbuild binary cache");
  const installIdx = steps.findIndex((/** @type {any} */ s) => s.name === "Install the pinned zigbuild");
  assert.ok(cacheIdx >= 0 && installIdx > cacheIdx, "binary cache restore runs before install");
  assert.equal(steps[cacheIdx].with.path, "~/.cargo/bin/cargo-zigbuild");
  const run = String(steps[installIdx].run);
  assert.ok(run.includes("cargo-zigbuild") && run.includes("--version") && run.includes("cargo install cargo-zigbuild --locked --version 0.24.1 --force"), "skips compile on match, keeps --force cargo install fallback");
});
