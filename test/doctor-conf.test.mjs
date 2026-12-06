/**
 * Doctor CLI tests: the .wslconfig / wsl.conf readers, the runtime cross-checks and the profile-key scan.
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
 *   node test/doctor-conf.test.mjs
 */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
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
await check("config.wslconfig reads through the cmd.exe route and warns, never blocks", () => {
  const run = doctor(["--json"], { FAKE_WSLCONFIG: "[wsl2]\nmemory=0\n" });
  assert.equal(run.status, 0, "a hazardous .wslconfig degrades advice; it never blocks the first command");
  const report = /** @type {Report} */ (JSON.parse(run.stdout));
  const wslconfig = report.checks.find((entry) => entry.id === "config.wslconfig");
  assert.equal(wslconfig?.status, "warn");
  assert.match(String(wslconfig?.detail), /memory=0/);
  assert.match(String(wslconfig?.remedy), /wsl\.exe --shutdown/);
  const healthy = /** @type {Report} */ (JSON.parse(doctor(["--json"]).stdout));
  assert.equal(healthy.checks.find((entry) => entry.id === "config.wslconfig")?.status, "ok", "no content means the defaults apply");
  assert.equal(healthy.checks.find((entry) => entry.id === "config.wslconfig")?.distro, undefined, "the global VM config is host-level");
});

await check("/etc/wsl.conf defaults read as informative rows", () => {
  const report = /** @type {Report} */ (JSON.parse(doctor(["--json"]).stdout));
  assert.equal(report.checks.find((entry) => entry.id === "distro.wsl-conf-boot")?.status, "info");
  assert.equal(report.checks.find((entry) => entry.id === "distro.wsl-conf-interop")?.status, "ok");
  assert.equal(report.checks.find((entry) => entry.id === "distro.wsl-conf-automount")?.status, "ok");
});

await check("a conf value not in effect is named, and the runtime requirement still blocks", () => {
  const profile = join(home, "profiles", "strict-boot");
  mkdirSync(profile, { recursive: true });
  const preset = spawnSync(process.execPath, ["scripts/profile-preset.mjs", "--out", join(profile, "cordis.patch.yml"), "--session-sandbox", "true"], { cwd: ROOT, encoding: "utf8" });
  assert.equal(preset.status, 0, preset.stderr);
  const run = doctor(["--json"], { FAKE_SYSTEMD: "no", FAKE_WSLCONF: "[boot]\nsystemd=true\n" });
  assert.equal(run.status, 1);
  const report = /** @type {Report} */ (JSON.parse(run.stdout));
  const boot = report.checks.find((entry) => entry.id === "distro.wsl-conf-boot");
  assert.equal(boot?.status, "warn");
  assert.match(String(boot?.detail), /set but not in effect/);
  assert.match(String(boot?.remedy), /--terminate ubuntu/);
  assert.ok(report.blockers?.includes("session.systemd"), "the scope requirement still blocks under sessionSandbox: true");
  rmSync(profile, { recursive: true, force: true });
});

await check("interop disabled in wsl.conf warns with the affected surfaces", () => {
  const run = doctor(["--json"], { FAKE_WSLCONF: "[interop]\nenabled=false\n" });
  assert.equal(run.status, 0);
  const report = /** @type {Report} */ (JSON.parse(run.stdout));
  const interop = report.checks.find((entry) => entry.id === "distro.wsl-conf-interop");
  assert.equal(interop?.status, "warn");
  assert.match(String(interop?.detail), /Windows git, open-in-app/);
  assert.match(String(interop?.remedy), /--terminate ubuntu/);
});

await check("an automount root off /mnt defeats the masking stance and says so", () => {
  const profile = join(home, "profiles", "masked");
  mkdirSync(profile, { recursive: true });
  writeFileSync(join(profile, "cordis.patch.yml"), "- id: fs-routing\n  config:\n    maskWindowsDrive: true\n");
  const run = doctor(["--json"], { FAKE_WSLCONF: "[automount]\nroot=/windir\n" });
  assert.equal(run.status, 0);
  const report = /** @type {Report} */ (JSON.parse(run.stdout));
  const automount = report.checks.find((entry) => entry.id === "distro.wsl-conf-automount");
  assert.equal(automount?.status, "warn");
  assert.match(String(automount?.detail), /\/windir/);
  assert.match(String(automount?.detail), /not covered/);
  rmSync(profile, { recursive: true, force: true });
  const plain = /** @type {Report} */ (JSON.parse(doctor(["--json"], { FAKE_WSLCONF: "[automount]\nroot=/windir\n" }).stdout));
  assert.equal(plain.checks.find((entry) => entry.id === "distro.wsl-conf-automount")?.status, "ok", "without the stance, a moved root is factual, not defeating");
});

await check("a near-full root disk warns at 90 and fails at 97", () => {
  const warn = /** @type {Report} */ (JSON.parse(doctor(["--json"], { FAKE_DISK: "93" }).stdout));
  const warnDisk = warn.checks.find((entry) => entry.id === "distro.disk");
  assert.equal(warnDisk?.status, "warn");
  assert.match(String(warnDisk?.detail), /93% used/);
  const fail = doctor(["--json"], { FAKE_DISK: "97" });
  assert.equal(fail.status, 1, "at 97% the first cache write is where it breaks");
  const report = /** @type {Report} */ (JSON.parse(fail.stdout));
  assert.ok(report.blockers?.includes("distro.disk"));
  assert.equal(/** @type {Report} */ (JSON.parse(doctor(["--json"]).stdout)).checks.find((entry) => entry.id === "distro.disk")?.status, "ok");
});

await check("a desynced clock warns with the shutdown resync", () => {
  const run = doctor(["--json"], { FAKE_CLOCK: "1000000000" });
  assert.equal(run.status, 0, "a clock skew degrades TLS; it does not block the first command");
  const clock = /** @type {Report} */ (JSON.parse(run.stdout)).checks.find((entry) => entry.id === "distro.clock");
  assert.equal(clock?.status, "warn");
  assert.match(String(clock?.detail), /off the host/);
  assert.match(String(clock?.remedy), /wsl\.exe --shutdown/);
  assert.equal(/** @type {Report} */ (JSON.parse(doctor(["--json"]).stdout)).checks.find((entry) => entry.id === "distro.clock")?.status, "ok");
});

await check("dns degrades honestly: a missing resolv.conf and a failed probe are different lines", () => {
  const missing = /** @type {Report} */ (JSON.parse(doctor(["--json"], { FAKE_RESOLV: "0" }).stdout));
  const missingDns = missing.checks.find((entry) => entry.id === "distro.dns");
  assert.equal(missingDns?.status, "warn");
  assert.match(String(missingDns?.detail), /missing or empty/);
  assert.match(String(missingDns?.remedy), /generateResolvConf/);
  const dead = /** @type {Report} */ (JSON.parse(doctor(["--json"], { FAKE_DNS: "no" }).stdout));
  const deadDns = dead.checks.find((entry) => entry.id === "distro.dns");
  assert.equal(deadDns?.status, "warn");
  assert.match(String(deadDns?.detail), /did not resolve/);
  assert.equal(/** @type {Report} */ (JSON.parse(doctor(["--json"]).stdout)).checks.find((entry) => entry.id === "distro.dns")?.status, "ok");
});

await check("deprecated profile keys are named with their migration", () => {
  const report = /** @type {Report} */ (JSON.parse(doctor(["--json"]).stdout));
  assert.equal(report.checks.find((entry) => entry.id === "config.deprecated")?.status, "ok", "the earlier fixture profiles carry no retired keys");
  const retiredDir = join(home, "profiles", "retired");
  mkdirSync(retiredDir, { recursive: true });
  writeFileSync(join(retiredDir, "cordis.patch.yml"), "- id: fs-routing\n  config:\n    substrate: share\n");
  const blocked = /** @type {Report} */ (JSON.parse(doctor(["--json"]).stdout));
  const retired = blocked.checks.find((entry) => entry.id === "config.deprecated");
  assert.equal(retired?.status, "fail", "a boot refusal the doctor can name before the session even starts, so it blocks");
  assert.match(String(retired?.detail), /refuses to boot/);
  assert.match(String(retired?.remedy), /docs\/MIGRATION\.md/);
  rmSync(retiredDir, { recursive: true, force: true });
  const emptyDir = join(home, "profiles", "empty-distro");
  mkdirSync(emptyDir, { recursive: true });
  writeFileSync(join(emptyDir, "cordis.patch.yml"), "- id: fs-routing\n  config:\n    distro: ''\n");
  const empty = /** @type {Report} */ (JSON.parse(doctor(["--json"]).stdout));
  const note = empty.checks.find((entry) => entry.id === "config.deprecated");
  assert.equal(note?.status, "info", "the empty-distro meaning change boots, so it informs instead of warning");
  assert.match(String(note?.detail), /has meant auto.*since 0\.12\.0|since 0\.12\.0/);
  rmSync(emptyDir, { recursive: true, force: true });
});

await check("a script the target distro cannot read skips the handshake honestly", () => {
  const run = doctor(["--json"], { FAKE_SCRIPT_READABLE: "debian", FAKE_DISTROS: "ubuntu debian" });
  assert.equal(run.status, 0, "an unprobeable handshake is an environment limit, not a broken install");
  const report = /** @type {Report} */ (JSON.parse(run.stdout));
  const hand = report.checks.find((entry) => entry.id === "agent.handshake" && entry.distro === "debian");
  assert.equal(hand?.status, "info");
  assert.match(String(hand?.detail), /not readable at .* inside "debian"/);
  const exec = report.checks.find((entry) => entry.id === "functional.exec" && entry.distro === "debian");
  assert.equal(exec?.status, "skipped");
  assert.match(String(exec?.detail), /the handshake could not run in this distro/);
  assert.equal(exec?.blocksFirstCommand, false);
  const ubuntuHand = report.checks.find((entry) => entry.id === "agent.handshake" && entry.distro === "ubuntu");
  assert.equal(ubuntuHand?.status, "ok", "the host distro still probes for real");
});
} finally {
  disposeDoctorFixture();
}

console.log(skippedCount > 0 ? `${passed} doctor conf checks pass, ${skippedCount} skipped` : `${passed} doctor conf checks pass`);
