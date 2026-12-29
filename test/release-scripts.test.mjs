/**
 * The release chain's scripts: the tag/version gate, the changelog section
 * extractor, the coverage gate, and the test watchdog.
 *
 * These run before any publish and shape what gets released. A silent bug in
 * one of them ships the wrong version, empty release notes, a passing coverage
 * gate over an unmeasured module, or a hung CI run. Until now none had a test:
 * a release-workflow failure was the first evidence.
 *
 * The scripts are spawned as processes, exactly as CI calls them; fixtures are
 * the repo's real package.json/CHANGELOG for the tag and section checks, and a
 * fake coverage table plus fake commands for the gate and the watchdog.
 *
 *   node test/release-scripts.test.mjs
 */
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { cpSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { distTagFor, isPrerelease, isReleaseVersion } from "../scripts/check-release-tag.mjs";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const SCRIPTS = join(ROOT, "scripts");
const SCRATCH = join(ROOT, "test", "probe", ".scratch");
mkdirSync(SCRATCH, { recursive: true });
const PKG = JSON.parse(readFileSync(join(ROOT, "package.json"), "utf8"));
const ALLOWLIST_JSON = JSON.parse(readFileSync(join(ROOT, "test", "coverage-allowlist.json"), "utf8"));
const ALLOWLIST = ALLOWLIST_JSON.modules ?? {};
/** Modules exempt ENTIRELY (string entries); a scoped object entry stays measured and policed. */
const EXEMPT = Object.entries(ALLOWLIST).filter(([, entry]) => typeof entry === "string").map(([name]) => name);
/** Modules the gate must see: every lib/*.js that is not exempt. */
const MEASURED = readdirSync(join(ROOT, "lib"))
  .filter((name) => name.endsWith(".js") && !EXEMPT.includes(name))
  .sort();

/**
 * Run one release script.
 * @param {string} script - the script basename under scripts/.
 * @param {string[]} args - its arguments.
 * @param {Record<string, string>} [env] - environment overrides.
 * @returns the completed child.
 */
const run = (script, args, env = {}) => spawnSync(process.execPath, [join(SCRIPTS, script), ...args], {
  encoding: "utf8",
  timeout: 60_000,
  // A CI runner sets GITHUB_STEP_SUMMARY; the gate would write there from
  // these fake runs, so the checks that do not test the summary blank it.
  env: { ...process.env, GITHUB_STEP_SUMMARY: "", ...env },
});

let passed = 0;
/** @type {Array<[string, () => void | Promise<void>]>} */
const checks = [];
/**
 * Defers one check; the loop at the bottom runs each through `runCheck`.
 * @param {string} name - the check's name.
 * @param {() => void | Promise<void>} fn - the check's assertions.
 */
const check = (name, fn) => checks.push([name, fn]);
/**
 * Runs one check now, printing its verdict; a throw fails the process exit code.
 * @param {string} name - the check's name.
 * @param {() => void | Promise<void>} fn - the check's assertions.
 */
const runCheck = async (name, fn) => {
  try {
    await fn();
    passed += 1;
    console.log(`PASS  ${name}`);
  } catch (error) {
    console.log(`FAIL  ${name}\n      ${/** @type {Error} */ (error).message}`);
    process.exitCode = 1;
  }
};

// ── check-release-tag ────────────────────────────────────────────────────────

check("check-release-tag accepts the matching tag and rejects every other", () => {
  const good = run("check-release-tag.mjs", [`v${PKG.version}`]);
  assert.equal(good.status, 0, good.stderr);
  assert.ok(good.stdout.includes(`PASS  tag v${PKG.version} matches`), good.stdout);

  const wrong = run("check-release-tag.mjs", ["v0.0.1"]);
  assert.equal(wrong.status, 1, "a mismatched tag exits 1");
  assert.match(wrong.stderr, /does not match package\.json version/);

  const bare = run("check-release-tag.mjs", [PKG.version]);
  assert.equal(bare.status, 1, "the tag must carry the v prefix");

  const none = run("check-release-tag.mjs", []);
  assert.equal(none.status, 2, "no tag is a usage error");
  assert.match(none.stderr, /usage: node scripts\/check-release-tag\.mjs/);
});

check("check-release-tag answers the dist-tag for any prerelease, and refuses a version that is not a release", () => {
  // "Prerelease" is the semver definition, not a list of identifiers: the
  // workflow used to grep for four names, and everything else moved `latest`.
  /** @type {Array<[string, "next" | "latest"]>} */
  const distTags = [["0.30.0-preview.1", "next"], ["1.2.3-rc.4", "next"], ["1.2.3-insider", "next"], ["1.2.3-0.3.7", "next"], ["1.2.3", "latest"], ["0.29.0", "latest"]];
  for (const [version, tag] of distTags) {
    assert.equal(isReleaseVersion(version), true, `${version} is a release version`);
    assert.equal(isPrerelease(version), tag === "next", version);
    assert.equal(distTagFor(version), tag, `${version} publishes as ${tag}`);
  }
  for (const bad of ["1.2", "v1.2.3", "01.2.3", "1.2.3-", "1.2.3-01", "1.2.3+build", "1.2.3-rc.1+build", "latest", ""]) {
    assert.equal(isReleaseVersion(bad), false, `${JSON.stringify(bad)} is not a release version`);
    assert.throws(() => distTagFor(bad), /is not a release version/, JSON.stringify(bad));
  }
  const current = run("check-release-tag.mjs", ["--dist-tag"]);
  assert.equal(current.status, 0, current.stderr);
  assert.equal(current.stdout.trim(), isPrerelease(PKG.version) ? "next" : "latest", "the workflow's dist-tag comes from the script");

  // A tag can match its version exactly while the version is unusable; the
  // gate refuses that too, from a copy of the script over another manifest.
  const other = join(SCRATCH, "release-version");
  mkdirSync(join(other, "scripts"), { recursive: true });
  cpSync(join(SCRIPTS, "check-release-tag.mjs"), join(other, "scripts", "check-release-tag.mjs"));
  writeFileSync(join(other, "package.json"), JSON.stringify({ name: "ze-other", version: "1.0" }));
  const malformed = spawnSync(process.execPath, [join(other, "scripts", "check-release-tag.mjs"), "v1.0"], { encoding: "utf8" });
  assert.equal(malformed.status, 1, "a matching tag over a malformed version is refused");
  assert.match(malformed.stderr, /package\.json version 1\.0 is not a release version/);
  const tag = spawnSync(process.execPath, [join(other, "scripts", "check-release-tag.mjs"), "--dist-tag"], { encoding: "utf8" });
  assert.equal(tag.status, 1);
  assert.equal(tag.stdout, "", "no dist-tag is printed for a version that is not a release");

  // The publish step asks the script; no identifier list remains to drift.
  const release = readFileSync(join(ROOT, ".github", "workflows", "release.yml"), "utf8");
  assert.match(release, /dist_tag="\$\(node scripts\/check-release-tag\.mjs --dist-tag\)"/);
  assert.match(release, /npm publish "\.\/\$CANDIDATE_FILE" --provenance --access public --tag "\$dist_tag"/);
  assert.doesNotMatch(release, /rc\|alpha\|beta\|next/);
});

// ── changelog-section ────────────────────────────────────────────────────────

check("changelog-section prints the version's body without the heading", () => {
  const out = run("changelog-section.mjs", []);
  assert.equal(out.status, 0, out.stderr);
  assert.ok(out.stdout.trim().length > 0, "the current version's notes are non-empty");
  assert.ok(!out.stdout.startsWith("## ["), "gh release create carries the title; the body never repeats the heading");

  const explicit = run("changelog-section.mjs", [PKG.version]);
  assert.equal(explicit.status, 0);
  assert.equal(explicit.stdout.trim(), out.stdout.trim(), "an explicit version selects the same section");
});

check("changelog-section accepts the Unreleased section", () => {
  const out = run("changelog-section.mjs", ["Unreleased"]);
  // The section may be empty between releases; the selection itself must work.
  assert.equal(out.status, 0, out.stderr);
});

check("changelog-section fails a version without a section", () => {
  const out = run("changelog-section.mjs", ["99.99.99"]);
  assert.equal(out.status, 1);
  assert.match(out.stderr, /CHANGELOG\.md has no "## \[99\.99\.99\]" section/);
});

check("changelog-section writes --out and reports the result", () => {
  const outPath = join("test", "probe", ".scratch", `release-notes-${process.pid}.md`);
  const file = join(ROOT, outPath);
  try {
    const written = run("changelog-section.mjs", ["--out", outPath, PKG.version]);
    assert.equal(written.status, 0, written.stderr);
    assert.match(written.stdout, /PASS  wrote .* from CHANGELOG\.md ## \[/);
    const body = readFileSync(file, "utf8");
    const printed = run("changelog-section.mjs", [PKG.version]);
    assert.equal(body.trim(), printed.stdout.trim(), "the file carries the printed section");
  } finally {
    rmSync(file, { force: true });
  }
});

// ── test-watchdog ────────────────────────────────────────────────────────────

check("test-watchdog passes the command's exit status through", () => {
  const child = run("test-watchdog.mjs", ["--", process.execPath, "-e", "process.exit(7)"]);
  assert.equal(child.status, 7);
});

check("test-watchdog refuses a missing command and an invalid deadline", () => {
  const none = run("test-watchdog.mjs", []);
  assert.equal(none.status, 2);
  assert.match(none.stderr, /no command given/);

  const bad = run("test-watchdog.mjs", ["--timeout", "soon", "--", process.execPath, "-e", "0"]);
  assert.equal(bad.status, 2);
  assert.match(bad.stderr, /invalid timeout/);
});

check("test-watchdog interrupts a command that outlives the deadline", () => {
  const started = Date.now();
  const hung = run("test-watchdog.mjs", ["--timeout", "150", "--", process.execPath, "-e", "setInterval(() => {}, 1000)"]);
  const elapsed = Date.now() - started;
  assert.equal(hung.status, 124, hung.stderr);
  assert.match(hung.stderr, /no completion within 150 ms/);
  assert.ok(elapsed < 15_000, `the watchdog settled (${elapsed}ms)`);

  const eq = run("test-watchdog.mjs", ["--timeout=150", "--", process.execPath, "-e", "setInterval(() => {}, 1000)"]);
  assert.equal(eq.status, 124, "the --timeout=<ms> spelling is accepted");
});

check("test-watchdog forwards a caller's signal to the command", async () => {
  if (process.platform === "win32") {
    console.log("      (skip: POSIX signal forwarding)");
    return;
  }
  /** @type {import("node:child_process").ChildProcess} */
  const child = spawn(process.execPath, [join(SCRIPTS, "test-watchdog.mjs"), "--", process.execPath, "-e", "setInterval(() => {}, 1000)"], { stdio: ["ignore", "ignore", "ignore"] });
  const exited = new Promise((resolvePromise) => { child.on("exit", (code, signal) => resolvePromise({ code, signal })); });
  await new Promise((resolvePromise) => { setTimeout(resolvePromise, 200); });
  child.kill("SIGTERM");
  const result = await Promise.race([
    exited,
    new Promise((resolvePromise) => { setTimeout(() => resolvePromise("still running"), 8_000); }),
  ]);
  assert.notEqual(result, "still running", "the watchdog forwards the signal and exits");
  if (result !== "still running") assert.notEqual(result.code, 0, "the interrupted command does not read as success");
});

// ── coverage-gate ────────────────────────────────────────────────────────────

/**
 * One lcov record with the requested line percentage (100% is the compact
 * one-line form; a failing fixture uses 100 lines so every 1% is exact).
 * @param {string} name - module basename under lib/.
 * @param {number} [line] - line coverage percentage.
 * @returns {string} the lcov record.
 */
const lcovRecord = (name, line = 100) => {
  const found = line === 100 ? 1 : 100;
  const hit = Math.round((found * line) / 100);
  const da = Array.from({ length: found }, (_, index) => `DA:${index + 1},${index < hit ? 1 : 0}`).join("\n");
  return `TN:\nSF:lib/${name}\n${da}\nLF:${found}\nLH:${hit}\nend_of_record`;
};
/**
 * One fake coverage command writing the given lcov records to the gate's
 * reporter destination.
 * @param {string[]} records - lcov records.
 * @returns {string[]} the coverage-gate command tail.
 */
const fakeCoverage = (records) => [process.execPath, "-e", `require("node:fs").writeFileSync(process.env.DSH_COVERAGE_LCOV, ${JSON.stringify(`${records.join("\n")}\n`)})`];

/** A complete, passing lcov report for every measured module. */
const PASSING_LCOV = MEASURED.map((name) => lcovRecord(name));

check("coverage-gate accepts a complete lcov report and writes no summary without one", () => {
  const out = run("coverage-gate.mjs", ["--", ...fakeCoverage(PASSING_LCOV)]);
  assert.equal(out.status, 0, out.stderr);
  assert.match(out.stdout, /every shipped module is measured or allowlisted/);
  assert.match(out.stdout, new RegExp(`${MEASURED.length} of ${MEASURED.length} shipped module\\(s\\) measured, ${EXEMPT.length} allowlisted`));
});

check("coverage-gate polices a scoped allowlist entry on its own floors, and still requires it measured", () => {
  // Fixture allowlist (not the tracked repo file): the repo itself carries zero
  // scoped exemptions now, while the gate's scoped-entry rule stays tested.
  const scoped = MEASURED[0] ?? "";
  assert.ok(scoped.length > 0, "a shipped lib module exists for the fixture");
  const fixturePath = join(SCRATCH, `coverage-allowlist-scoped-${process.pid}.json`);
  writeFileSync(fixturePath, JSON.stringify({
    modules: {
      ...ALLOWLIST,
      [scoped]: { reason: "fixture scoped floor test", line: 90, branch: 60, function: 70 },
    },
    excludedScripts: ALLOWLIST_JSON.excludedScripts ?? {},
  }));
  try {
    const env = { DSH_COVERAGE_ALLOWLIST_PATH: fixturePath };
    // Above its floors: accepted. Below the line floor it named: refused.
    const passing = [lcovRecord(scoped, 90), ...PASSING_LCOV.filter((record) => !record.includes(`SF:lib/${scoped}`))];
    assert.equal(run("coverage-gate.mjs", ["--", ...fakeCoverage(passing)], env).status, 0);
    const low = [lcovRecord(scoped, Math.max(1, 90 - 10)), ...PASSING_LCOV.filter((record) => !record.includes(`SF:lib/${scoped}`))];
    const refused = run("coverage-gate.mjs", ["--", ...fakeCoverage(low)], env);
    assert.equal(refused.status, 1, "a scoped entry is not a blank cheque");
    assert.match(refused.stderr, new RegExp(`${scoped}: line \\d+\\.\\d\\d% < 90% floor`));
    const unmeasured = run("coverage-gate.mjs", ["--", ...fakeCoverage(PASSING_LCOV.filter((record) => !record.includes(`SF:lib/${scoped}`)))], env);
    assert.equal(unmeasured.status, 1);
    assert.match(unmeasured.stderr, new RegExp(`${scoped}: not measured`));
  } finally {
    rmSync(fixturePath, { force: true });
  }
});

check("coverage-gate fails a module below the per-module floors", () => {
  const first = MEASURED[0] ?? "";
  const broken = [lcovRecord(first, 10), ...PASSING_LCOV.slice(1)];
  const out = run("coverage-gate.mjs", ["--", ...fakeCoverage(broken)]);
  assert.equal(out.status, 1);
  assert.match(out.stderr, /FAIL/);
  assert.match(out.stderr, new RegExp(`${first}: line 10\\.00% < 85% floor`));
});

check("coverage-gate fails a shipped module the run never measured", () => {
  const omitted = PASSING_LCOV.slice(1);
  const out = run("coverage-gate.mjs", ["--", ...fakeCoverage(omitted)]);
  assert.equal(out.status, 1);
  assert.match(out.stderr, new RegExp(`${MEASURED[0]}: not measured`));
});

check("coverage-gate passes a failing command's exit status through", () => {
  const out = run("coverage-gate.mjs", ["--", process.execPath, "-e", "process.exit(3)"]);
  assert.equal(out.status, 3, "the command's own verdict is not buried");
});

check("coverage-gate refuses no command and an empty report", () => {
  const none = run("coverage-gate.mjs", []);
  assert.equal(none.status, 2);
  assert.match(none.stderr, /no command given/);

  const empty = run("coverage-gate.mjs", ["--", ...fakeCoverage([])]);
  assert.equal(empty.status, 1);
  assert.match(empty.stderr, /no coverage rows found/);
});

check("coverage-gate publishes the table to GITHUB_STEP_SUMMARY", () => {
  const summary = join(SCRATCH, `coverage-summary-${process.pid}.md`);
  try {
    const out = run("coverage-gate.mjs", ["--", ...fakeCoverage(PASSING_LCOV)], { GITHUB_STEP_SUMMARY: summary });
    assert.equal(out.status, 0, out.stderr);
    const text = readFileSync(summary, "utf8");
    assert.match(text, /\| module \| lines % \| branches % \| functions % \|/);
    assert.match(text, /all floors met/);
  } finally {
    rmSync(summary, { force: true });
  }
});

check("coverage-gate preserves lcov evidence when DSH_COVERAGE_LCOV_OUT names a path", () => {
  const evidence = join(SCRATCH, `coverage-evidence-${process.pid}`, "lcov.info");
  try {
    const out = run("coverage-gate.mjs", ["--", ...fakeCoverage(PASSING_LCOV)], { DSH_COVERAGE_LCOV_OUT: evidence });
    assert.equal(out.status, 0, out.stderr);
    assert.match(readFileSync(evidence, "utf8"), /SF:lib\//u);
  } finally {
    rmSync(dirname(evidence), { recursive: true, force: true });
  }
});

// The smoke's pinned Harness must satisfy the plugin's own peer floor: `dsh
// plugin` refuses an install whose peer range excludes the running host, so a
// pin behind the floor fails the candidate smoke at plugin-add before anything
// publishes (seen on 2026-12-02: pin rc.2 vs floor alpha.3, the same class the
// hosted gate hit on 2026-12-01).
check("the official-harness smoke pins track the plugin's peer floor", () => {
  const release = readFileSync(join(ROOT, ".github", "workflows", "release.yml"), "utf8");
  const floor = String(PKG.peerDependencies["@deepseek-ai/dsh-fs"]).replace(/^>=/, "");
  assert.match(floor, /^\d+\.\d+\.\d+(-[0-9A-Za-z.-]+)?$/, "the dsh peer floor is a plain floor version");
  const pins = [...release.matchAll(/DSH_OFFICIAL_HARNESS_VERSION:\s*"([^"]+)"/g)].map((m) => m[1]);
  assert.equal(pins.length, 2, "the candidate and post-release smokes both pin a harness version");
  for (const pin of pins) assert.equal(pin, floor, "the smoke's pinned Harness tracks the plugin's peer floor");
});

check("release publish requires the candidate official-harness package smoke", () => {
  const release = readFileSync(join(ROOT, ".github", "workflows", "release.yml"), "utf8");
  assert.match(release, /candidate-package-smoke/);
  assert.match(release, /official-harness-smoke/);
  assert.match(release, /npm pack --json/);
  assert.match(release, /needs:\s*\[?\s*(-\s*)?candidate-package-smoke/);
  assert.match(release, /include-hidden-files:\s*true/);
  assert.match(release, /if-no-files-found:\s*error/);
  assert.match(release, /tarball-integrity:\s*\$\{\{\s*steps\.pack\.outputs\.integrity/);
  assert.match(release, /needs\.pack-candidate\.outputs\.tarball-name/);
  assert.match(release, /integrity mismatch: .*CANDIDATE_INTEGRITY/);
  assert.match(release, /name: candidate-package/);
  assert.match(release, /download-artifact/);
  assert.match(release, /npm publish "\.\/\$CANDIDATE_FILE" --provenance --access public/);
  assert.equal((release.match(/npm pack --json --ignore-scripts/g) ?? []).length, 1, "the candidate is packed exactly once");
  // The tarball is packed on Linux so the shipped shell scripts keep their
  // executable bits; a Windows filesystem cannot represent them (#69).
  const packJob = release.slice(release.indexOf("  pack-candidate:"), release.indexOf("  candidate-package-smoke:"));
  assert.match(packJob, /runs-on: ubuntu-latest/);
  assert.match(packJob, /contents: read/);
  assert.doesNotMatch(packJob, /id-token: write/);
  // The pack and smoke jobs publish nothing, so they need no write access.
  const smokeJob = release.slice(release.indexOf("  candidate-package-smoke:"), release.indexOf("  publish:"));
  assert.match(smokeJob, /contents: read/);
  // Write access is scoped to the publish job; the workflow default is read-only.
  assert.match(release, /^permissions:\s*\n\s+contents: read\s*\n/m);
  const publishJob = release.slice(release.indexOf("  publish:"), release.indexOf("  post-release-package-smoke:"));
  assert.match(publishJob, /permissions:\s*\n\s*contents: write\s*\n\s*id-token: write/);
  // The source gates are a separate read-only job, defined before publish and
  // required by it, so publish cannot be blocked behind the Windows smoke's
  // 45-minute ceiling and no write/OIDC token sits beside test code (#87).
  const gatesJob = release.slice(release.indexOf("  gates:"), release.indexOf("  publish:"));
  assert.match(gatesJob, /permissions:\s*\n\s*contents: read/);
  assert.match(gatesJob, /pnpm test && pnpm run test:coverage && pnpm run test:browser/);
  assert.doesNotMatch(gatesJob, /id-token: write/);
  assert.match(publishJob, /needs:[\s\S]*?- gates/);
  // Publishing plus the 10-minute registry poll no longer shares the gates'
  // budget (#87).
  assert.match(publishJob, /timeout-minutes: 20/);
  // A dispatch run is the candidate smoke's dry run: publish and post-release
  // only run for a tag push, and the tag checks only run then too.
  assert.match(release, /workflow_dispatch/);
  for (const job of ["publish", "post-release-package-smoke"]) {
    const body = release.slice(release.indexOf(`  ${job}:`));
    const gate = body.slice(0, body.indexOf("needs:"));
    assert.match(gate, /github\.event_name == 'push'/, `${job} is tag-push-only`);
  }
  // The pack job gates its tag check for dispatch runs; publish's is covered by
  // the job-level push gate above.
  const packBody = release.slice(release.indexOf("  pack-candidate:"), release.indexOf("  candidate-package-smoke:"));
  const packTagCheck = packBody.indexOf("run: node scripts/check-release-tag.mjs");
  const packGate = packBody.indexOf("if: github.event_name == 'push'");
  assert.ok(packGate > 0 && packGate < packTagCheck, "the pack job gates its tag check for dispatch runs");
  for (const job of ["candidate-package-smoke", "post-release-package-smoke"]) {
    const body = release.slice(release.indexOf(`  ${job}:`));
    const provision = body.indexOf("uses: ./.github/actions/provision-wsl");
    assert.ok(provision > 0 && provision < body.indexOf("pnpm run smoke:official-harness"), `${job} provisions WSL before the smoke`);
  }
  assert.match(release, /package@\$version/);
  assert.doesNotMatch(release, /npm install dsh-plugin-wsl-env\s*$/m);
  // The provisioning contract lives in the composite action both jobs share.
  const action = readFileSync(join(ROOT, ".github", "actions", "provision-wsl", "action.yml"), "utf8");
  for (const needle of [
    "systemd=true",
    "--shutdown",
    '"--set-default", $distro',
    '"bubblewrap", "dbus", "git", "ca-certificates", "curl", "build-essential"',
    '"enable-linger", $user',
    "inputs.distro",
    // Hosted-runner WSL provisioning hangs (runs 44916280237, 44920649147):
    // every call runs under a watchdog with a retry.
    "Wait-Job $job -Timeout $timeoutSec",
  ]) {
    assert.ok(action.includes(needle), `provisioning action includes ${needle}`);
  }
});

check("official smoke script wires an isolated profile and the exact tarball", () => {
  const ps = readFileSync(join(ROOT, "scripts", "official-harness-smoke.ps1"), "utf8");
  for (const needle of ["$env:DSH_HOME", "$env:WSLENV", "--from-default-profile", "\"web\"", "\"plugin\", \"--profile\", $profileName, \"add\", \"file:$tarball\"", "--dump-config", "--no-open"]) {
    assert.ok(ps.includes(needle), `smoke script contains ${needle}`);
  }
  assert.ok(!/installed (plugin )?version/i.test(ps), "no installed-version claim without evidence");
});

check("release verifies the published official package after publishing", () => {
  const release = readFileSync(join(ROOT, ".github", "workflows", "release.yml"), "utf8");
  assert.match(release, /post-release-package-smoke/);
  assert.match(release, /npm view "dsh-plugin-wsl-env@\$version" dist\.integrity/);
  assert.match(release, /dsh-plugin-wsl-env@\$version/);
  assert.match(release, /GitHub Release warning|issue/);
  assert.doesNotMatch(release, /dsh-plugin-wsl-env@latest/);
});

check("market-regen.sh pins a full 40-hex harness commit and never tracks master (#170 item 1)", () => {
  const text = readFileSync(join(SCRIPTS, "market-regen.sh"), "utf8");
  assert.match(text, /^HARNESS_PIN="[0-9a-f]{40}"$/mu, "a full commit SHA is the default pin");
  assert.doesNotMatch(text, /--branch master|fetch[^\n]* master/u, "the script never fetches or clones master by branch name");

  const indexPath = join(ROOT, "market", "index.json");
  const originalIndex = readFileSync(indexPath);
  const dir = join(SCRATCH, `market-regen-${process.pid}`);
  rmSync(dir, { recursive: true, force: true });
  mkdirSync(join(dir, "origin"), { recursive: true });
  try {
    const origin = join(dir, "origin");
    const git = (/** @type {string[]} */ ...args) => spawnSync("git", args, { cwd: origin, encoding: "utf8" });
    git("init", "--quiet");
    git("config", "user.name", "test");
    git("config", "user.email", "test@example.com");
    writeFileSync(join(origin, "package.json"), '{"packageManager":"pnpm@10.0.0"}\n');
    git("add", "package.json");
    git("commit", "--quiet", "-m", "fixture");
    const sha = git("rev-parse", "HEAD").stdout.trim();
    assert.match(sha, /^[0-9a-f]{40}$/);

    // A fake `corepack` intercepts `corepack pnpm …`, recording the argv and
    // writing the --output file of the `start` call without running pnpm.
    const fakeBin = join(dir, "bin");
    mkdirSync(fakeBin);
    const pnpmLog = join(dir, "pnpm.log");
    writeFileSync(join(fakeBin, "corepack"), [
      "#!/bin/sh",
      'if [ "$1" = "pnpm" ]; then shift; else exit 0; fi',
      'printf "%s\\n" "$*" >> "$PNPM_LOG"',
      'out=""',
      'while [ $# -gt 0 ]; do if [ "$1" = "--output" ]; then shift; out="$1"; break; fi; shift; done',
      'if [ -n "$out" ]; then printf "{\\"format\\":1,\\"plugins\\":[]}\\n" > "$out"; fi',
      "exit 0",
      "",
    ].join("\n"), { mode: 0o755 });

    const run = (/** @type {string} */ pin) => spawnSync("bash", [join(SCRIPTS, "market-regen.sh"), "--checkout", join(dir, "checkout")], {
      cwd: ROOT,
      encoding: "utf8",
      env: {
        ...process.env,
        PATH: `${fakeBin}:${process.env.PATH ?? ""}`,
        DSH_MARKET_HARNESS_URL: origin,
        DSH_MARKET_HARNESS_SHA: pin,
        PNPM_LOG: pnpmLog,
        COREPACK_ENABLE_DOWNLOAD_PROMPT: "0",
      },
    });

    // A branch name or malformed SHA is refused before git or pnpm runs.
    for (const bad of ["master", "deadbeef", "ABCDEF"]) {
      const refused = run(bad);
      assert.equal(refused.status, 2, `${bad}: ${refused.stderr}`);
      assert.match(refused.stderr, /40-character lowercase hex SHA/);
    }
    assert.equal(readdirSync(dir).includes("checkout"), false, "a refused ref never creates a checkout");
    assert.equal(readdirSync(dir).includes("pnpm.log"), false, "a refused ref never reaches pnpm");

    // A valid commit SHA checks out exactly that commit and runs the generator against it.
    const ok = run(sha);
    assert.equal(ok.status, 0, `${ok.stdout}\n${ok.stderr}`);
    assert.equal(spawnSync("git", ["rev-parse", "HEAD"], { cwd: join(dir, "checkout"), encoding: "utf8" }).stdout.trim(), sha);
    const index = JSON.parse(readFileSync(indexPath, "utf8"));
    assert.deepEqual(index, { format: 1, plugins: [] }, "the generator ran and wrote --output");
    const log = readFileSync(pnpmLog, "utf8");
    assert.match(log, /install --frozen-lockfile/, "the pinned checkout is installed with the frozen lockfile");
  } finally {
    // Restore the real market/index.json byte for byte and remove the fixture.
    writeFileSync(indexPath, originalIndex);
    rmSync(dir, { recursive: true, force: true });
  }
});

let failed = 0;
for (const [name, fn] of checks) await runCheck(name, fn);
failed = checks.length - passed;
console.log(`\n${passed}/${checks.length} release-script checks pass`);
if (failed > 0) process.exitCode = 1;
