/**
 * Doctor CLI tests: the session prerequisites, the scope verdicts and the distro-target rules.
 *
 * One file per functional group, so `node --test` can run the groups in
 * separate workers instead of serialising them behind one another. Every
 * file imports the shared fixture from `./doctor-fixture.mjs`, which gives it
 * its own scratch tree and its own process — the sticky state markers the
 * fake consults never cross a file boundary.
 *
 * Paths through the fixture (fixtures, fake binaries) therefore stay inside
 * this file's own scratch root; a case that writes a REAL host path does not
 * belong here.
 *
 *   node test/doctor-session.test.mjs
 */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import { Skipped } from "./skip.mjs";
import { ROOT, doctor, home, disposeDoctorFixture } from "./doctor-fixture.mjs";

/** @typedef {{ id: string, status: string, detail?: string, remedy?: string, distro?: string, blocksFirstCommand?: boolean }} Check */
/** @typedef {{ schemaVersion: number, checks: Check[], summary: Record<string, number>, verdict?: string, blockers?: string[], distroVerdicts?: Array<{ name: string, verdict: string, blockers: string[] }>, config?: Record<string, string | string[]>, scope?: { sections: string[], quick: boolean } }} Report */

let passed = 0;
let skippedCount = 0;
/**
 * Run one named check, awaiting an async body before it can pass.
 *
 * The body may be async (`doctorReport` spawns the real script), so the
 * helper awaits it: a synchronous `fn()` call would print PASS before any
 * assertion ran and turn a rejection into an unhandled one.
 *
 * @param {string} name - the check name.
 * @param {() => void | Promise<void>} fn - the assertions.
 */
const check = async (name, fn) => {
  try {
    await fn();
    passed += 1;
    console.log(`PASS  ${name}`);
  } catch (error) {
    if (error instanceof Skipped) {
      skippedCount += 1;
      console.log(`SKIP  ${name}: ${error.reason}`);
      return;
    }
    console.log(`FAIL  ${name}\n      ${/** @type {Error} */ (error).message}`);
    process.exitCode = 1;
  }
};

try {
await check("the verdict is ready under the effective config and stamps the distro scope", () => {
  const report = /** @type {Report} */ (JSON.parse(doctor(["--json"]).stdout));
  const failing = report.checks.filter((entry) => entry.status === "fail").map((entry) => `${entry.id}: ${entry.detail}`);
  assert.deepEqual(failing, [], "no fail rows");
  assert.equal(report.verdict, "ready");
  assert.deepEqual(report.blockers, []);
  assert.deepEqual(report.distroVerdicts, [{ name: "ubuntu", verdict: "ready", blockers: [] }]);
  assert.equal(report.config?.sessionSandbox, "auto", "the shipped preset's value is the effective one absent profile layers");
  assert.match(String(report.config?.source), /shipped preset/);
  const bwrap = report.checks.find((entry) => entry.id === "sandbox.bwrap");
  assert.equal(bwrap?.distro, "ubuntu", "distro-scoped checks carry their distro");
  assert.equal(bwrap?.blocksFirstCommand, false, "ok never blocks");
  const peers = report.checks.find((entry) => entry.id === "peers.versions");
  assert.equal(peers?.distro, undefined, "host-level checks stay unstamped");
  assert.equal(peers?.blocksFirstCommand, false);
  const effective = report.checks.find((entry) => entry.id === "config.effective");
  assert.equal(effective?.status, "ok");
  assert.match(String(effective?.detail), /from the shipped preset/);
});

await check("a missing systemd downgrades under the shipped sessionSandbox: auto", () => {
  const run = doctor(["--json"], { FAKE_SYSTEMD: "no" });
  assert.equal(run.status, 0);
  const report = /** @type {Report} */ (JSON.parse(run.stdout));
  assert.equal(report.verdict, "ready");
  const systemd = report.checks.find((entry) => entry.id === "session.systemd");
  assert.equal(systemd?.status, "warn");
  assert.match(String(systemd?.detail), /falls back to the per-command bwrap profile/);
  assert.equal(systemd?.blocksFirstCommand, false);
});

await check("a missing systemd blocks when a profile sets sessionSandbox: true", () => {
  const profile = join(home, "profiles", "strictscope");
  mkdirSync(profile, { recursive: true });
  const out = spawnSync(process.execPath, ["scripts/profile-preset.mjs", "--out", join(profile, "cordis.patch.yml"), "--session-sandbox", "true"], { cwd: ROOT, encoding: "utf8" });
  assert.equal(out.status, 0, out.stderr);
  const run = doctor(["--json"], { FAKE_SYSTEMD: "no" });
  assert.equal(run.status, 1);
  const report = /** @type {Report} */ (JSON.parse(run.stdout));
  assert.equal(report.verdict, "blocked");
  assert.ok(report.blockers?.includes("session.systemd"));
  const systemd = report.checks.find((entry) => entry.id === "session.systemd");
  assert.equal(systemd?.status, "fail");
  assert.equal(systemd?.blocksFirstCommand, true);
  assert.equal(report.distroVerdicts?.[0]?.verdict, "blocked");
  assert.ok(report.distroVerdicts?.[0]?.blockers.includes("session.systemd"));
  rmSync(profile, { recursive: true, force: true });
});

await check("a missing systemd downgrades when the profile sets sessionSandbox: false", () => {
  const profile = join(home, "profiles", "noscope");
  mkdirSync(profile, { recursive: true });
  const out = spawnSync(process.execPath, ["scripts/profile-preset.mjs", "--out", join(profile, "cordis.patch.yml"), "--session-sandbox", "false"], { cwd: ROOT, encoding: "utf8" });
  assert.equal(out.status, 0, out.stderr);
  const run = doctor(["--json"], { FAKE_SYSTEMD: "no" });
  assert.equal(run.status, 0, "the verdict follows the effective config, not the shipped default");
  const report = /** @type {Report} */ (JSON.parse(run.stdout));
  assert.equal(report.verdict, "ready");
  const systemd = report.checks.find((entry) => entry.id === "session.systemd");
  assert.equal(systemd?.status, "warn");
  assert.match(String(systemd?.detail), /sessionSandbox: false does not use the session scope/);
  assert.equal(systemd?.blocksFirstCommand, false, "warn never blocks");
  assert.equal(report.config?.sessionSandbox, "false");
  assert.match(String(report.config?.source), /profile "noscope"/);
  const effective = report.checks.find((entry) => entry.id === "config.effective");
  assert.match(String(effective?.detail), /noscope: sessionSandbox/);
  rmSync(profile, { recursive: true, force: true });
});

await check("sessionSandbox: auto downgrades a missing scope to the named fallback", () => {
  const profile = join(home, "profiles", "autoscope");
  mkdirSync(profile, { recursive: true });
  const out = spawnSync(process.execPath, ["scripts/profile-preset.mjs", "--out", join(profile, "cordis.patch.yml"), "--session-sandbox", "auto"], { cwd: ROOT, encoding: "utf8" });
  assert.equal(out.status, 0, out.stderr);
  const run = doctor(["--json"], { FAKE_SYSTEMD: "no" });
  assert.equal(run.status, 0);
  const report = /** @type {Report} */ (JSON.parse(run.stdout));
  const systemd = report.checks.find((entry) => entry.id === "session.systemd");
  assert.equal(systemd?.status, "warn");
  assert.match(String(systemd?.detail), /falls back to the per-command bwrap profile/);
  assert.equal(report.verdict, "ready");
  rmSync(profile, { recursive: true, force: true });
});

await check("--all checks every installed distro and aggregates per-distro verdicts", () => {
  const run = doctor(["--json", "--all"], { FAKE_DISTROS: "ubuntu debian" });
  assert.equal(run.status, 0, run.stderr);
  const report = /** @type {Report} */ (JSON.parse(run.stdout));
  assert.equal(report.verdict, "ready");
  assert.deepEqual(report.distroVerdicts?.map((entry) => entry.name), ["ubuntu", "debian"]);
  const bwrap = report.checks.filter((entry) => entry.id === "sandbox.bwrap");
  assert.deepEqual(bwrap.map((entry) => entry.distro), ["ubuntu", "debian"], "every distro-scoped check ran once per target, stamped");
});

await check("one unreachable distro does not mask the others", () => {
  const run = doctor(["--json", "--all"], { FAKE_DISTROS: "ubuntu debian", FAKE_STOP_DEBIAN: "yes" });
  assert.equal(run.status, 1);
  const report = /** @type {Report} */ (JSON.parse(run.stdout));
  const debian = report.distroVerdicts?.find((entry) => entry.name === "debian");
  assert.equal(debian?.verdict, "blocked");
  assert.ok(debian?.blockers.includes("distro.reachable"));
  assert.equal(report.distroVerdicts?.find((entry) => entry.name === "ubuntu")?.verdict, "ready");
  assert.equal(report.checks.filter((entry) => entry.id === "session.systemd").length, 1, "an unreachable distro contributes only its refusal");
});

await check("the effective distro pin narrows the target set", () => {
  const profile = join(home, "profiles", "pinned");
  mkdirSync(profile, { recursive: true });
  const out = spawnSync(process.execPath, ["scripts/profile-preset.mjs", "--out", join(profile, "cordis.patch.yml"), "--distro", "debian"], { cwd: ROOT, encoding: "utf8" });
  assert.equal(out.status, 0, out.stderr);
  const run = doctor(["--json"], { FAKE_DISTROS: "ubuntu debian" });
  assert.equal(run.status, 0, run.stderr);
  const report = /** @type {Report} */ (JSON.parse(run.stdout));
  assert.deepEqual(report.distroVerdicts?.map((entry) => entry.name), ["debian"]);
  assert.equal(report.config?.distro, "debian");
  rmSync(profile, { recursive: true, force: true });
});

await check("a WSL1 distro is named as the root cause and blocks", () => {
  const run = doctor(["--json"], { FAKE_WSL1: "yes" });
  assert.equal(run.status, 1);
  const report = /** @type {Report} */ (JSON.parse(run.stdout));
  const mode = report.checks.find((entry) => entry.id === "distro.wsl-mode");
  assert.equal(mode?.status, "fail");
  assert.match(String(mode?.detail), /WSL 1 — a declared non-goal/);
  assert.match(String(mode?.remedy), /--set-version ubuntu 2/);
  assert.ok(report.blockers?.includes("distro.wsl-mode"));
  const healthy = /** @type {Report} */ (JSON.parse(doctor(["--json"]).stdout));
  assert.equal(healthy.checks.find((entry) => entry.id === "distro.wsl-mode")?.status, "ok", "a WSL2 distro reads ok");
});
} finally {
  disposeDoctorFixture();
}

console.log(skippedCount > 0 ? `${passed} doctor session checks pass, ${skippedCount} skipped` : `${passed} doctor session checks pass`);
