/**
 * Doctor CLI tests: the --fix / --fix-owned / --install / --read-only refusals and their before-after evidence.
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
 *   node test/doctor-fix.test.mjs
 */

import { createImmediateChecks } from "./check-harness.mjs";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { skip } from "./skip.mjs";
import { doctorT, localeNameFromReg, localeFromTag, overrideLocale, setDoctorLocale } from "../scripts/doctor.mjs";
import { ROOT, doctor, home, scratch, stateDir, disposeDoctorFixture } from "./doctor-fixture.mjs";

/** @typedef {{ id: string, status: string, detail?: string, remedy?: string, distro?: string, blocksFirstCommand?: boolean }} Check */
/** @typedef {{ schemaVersion: number, checks: Check[], summary: Record<string, number>, verdict?: string, blockers?: string[], distroVerdicts?: Array<{ name: string, verdict: string, blockers: string[] }>, config?: Record<string, string | string[]>, scope?: { sections: string[], quick: boolean } }} Report */

const { check, summary } = createImmediateChecks();

try {
await check("--fix-owned implies --fix and never touches git or installs packages", () => {
  const ownedState = join(stateDir, "cache-owned");
  mkdirSync(ownedState, { recursive: true });
  const fixed = doctor(["--json", "--fix-owned", "--yes"], { FAKE_BWRAP: "no", FAKE_CACHE: "noexec", FAKE_STATE_DIR: ownedState });
  assert.equal(fixed.status, 1, "the missing bubblewrap still blocks");
  const report = /** @type {Report} */ (JSON.parse(fixed.stdout));
  assert.equal(report.checks.find((entry) => entry.id === "fix.cache")?.status, "ok", "--fix-owned runs the fix loop without --fix");
  assert.equal(report.checks.some((entry) => entry.id === "fix.install"), false);
  assert.equal(report.checks.some((entry) => entry.id === "fix.git-trust"), false);
  assert.equal(report.checks.find((entry) => entry.id === "sandbox.bwrap")?.status, "fail");
  assert.equal(existsSync(join(ownedState, "git-whitelisted")), false, "the Windows git whitelist is left alone");
});

await check("--fix-owned refuses a symlinked cache ancestor and keeps the cache verdict honest", () => {
  const linkedState = join(stateDir, "cache-linked-parent");
  mkdirSync(linkedState, { recursive: true });
  const run = doctor(["--json", "--fix-owned"], {
    FAKE_CACHE: "noexec",
    FAKE_CACHE_SYMLINK: "parent",
    FAKE_STATE_DIR: linkedState,
  });
  const report = /** @type {Report} */ (JSON.parse(run.stdout));
  const fix = report.checks.find((entry) => entry.id === "fix.cache");
  assert.equal(fix?.status, "warn", "a refused purge is not reported as verified");
  assert.match(String(fix?.detail), /refusing symlink path/);
  assert.match(String(fix?.remedy), /inspect.*symlinks/);
  assert.doesNotMatch(String(fix?.remedy), /^rm -rf/u, "the remedy never recommends deleting through a link");
  assert.equal(report.checks.find((entry) => entry.id === "agent.cache")?.status, "warn");
  assert.equal(existsSync(join(linkedState, "cache-purged")), false);
});

await check("--fix-owned refuses --install", () => {
  const run = doctor(["--fix-owned", "--install"]);
  assert.equal(run.status, 2);
  assert.match(run.stderr, /--fix-owned.*--install/);
});

await check("--read-only refuses --fix-owned", () => {
  const run = doctor(["--read-only", "--fix-owned"]);
  assert.equal(run.status, 2);
  assert.match(run.stderr, /pnpm run doctor --fix/);
});

await check("read-only refusal gives a runnable fix command", () => {
  const run = doctor(["--read-only", "--fix"]);
  assert.equal(run.status, 2);
  assert.match(run.stderr, /pnpm run doctor --fix/);
});

await check("profile patch warning gives a runnable preset command", () => {
  const profile = join(home, "profiles", "bad");
  mkdirSync(profile, { recursive: true });
  writeFileSync(join(profile, "cordis.patch.yml"), "- id: wsl-shell\n");
  const report = /** @type {Report} */ (JSON.parse(doctor(["--json"]).stdout));
  const warning = report.checks.find((entry) => entry.id === "config.preset-trap");
  assert.match(String(warning?.remedy), /pnpm run preset --check <patch>/);
  rmSync(profile, { recursive: true, force: true });
});

await check("an indented insert of the nested rows is not a preset trap", () => {
  const profile = join(home, "profiles", "insert-ok");
  mkdirSync(profile, { recursive: true });
  writeFileSync(join(profile, "cordis.patch.yml"), "- insert:\n    - id: wsl-fs\n      name: 'dsh-plugin-wsl-env/fs'\n");
  const report = /** @type {Report} */ (JSON.parse(doctor(["--json"]).stdout));
  assert.equal(report.checks.some((entry) => entry.id === "config.preset-trap"), false, "an insert adds a top-level row; it is not an id patch");
  assert.equal(report.checks.find((entry) => entry.id === "config.deprecated")?.status, "ok");
  rmSync(profile, { recursive: true, force: true });
});

await check("the fix loop re-verifies: swept scopes show before → after and the verdict recomputes", () => {
  rmSync(join(stateDir, "swept-scopes"), { force: true });
  const before = /** @type {Report} */ (JSON.parse(doctor(["--json"], { FAKE_STALE: "yes" }).stdout));
  assert.equal(before.checks.find((entry) => entry.id === "runtime.scopes")?.status, "warn");
  const fixed = doctor(["--json", "--fix"], { FAKE_STALE: "yes" });
  assert.equal(fixed.status, 0, "after the sweep the verdict is recomputed as ready");
  const report = /** @type {Report} */ (JSON.parse(fixed.stdout));
  const fix = report.checks.find((entry) => entry.id === "fix.scopes");
  assert.equal(fix?.status, "ok");
  assert.match(String(fix?.detail), /1 stale before → 0 after/);
  const scopes = report.checks.find((entry) => entry.id === "runtime.scopes");
  assert.notEqual(scopes?.status, "warn", "the runtime.scopes entry carries the after state (no stale left)");
});

await check("the install fix re-verifies bubblewrap and the fence", () => {
  const run = doctor(["--json", "--fix", "--install", "--yes"], { FAKE_BWRAP: "no" });
  assert.equal(run.status, 0, "the install lands, the fence runs, the verdict is recomputed");
  const report = /** @type {Report} */ (JSON.parse(run.stdout));
  const fix = report.checks.find((entry) => entry.id === "fix.install");
  assert.equal(fix?.status, "ok");
  assert.match(String(fix?.detail), /now at \/usr\/bin\/bwrap/);
  assert.equal(report.checks.find((entry) => entry.id === "sandbox.bwrap")?.status, "ok", "the sandbox.bwrap entry carries the after state");
  assert.equal(report.checks.find((entry) => entry.id === "sandbox.bwrap-usable")?.status, "ok");
  assert.equal(report.verdict, "ready");
});

await check("--install-only installs only bubblewrap and skips sweeps, cache, linger, and git config", () => {
  const narrowState = join(stateDir, "install-only");
  mkdirSync(narrowState, { recursive: true });
  const run = doctor(["--json", "--install-only", "--yes"], {
    FAKE_BWRAP: "no",
    FAKE_STALE: "yes",
    FAKE_CACHE: "noexec",
    FAKE_LINGER: "no",
    FAKE_STATE_DIR: narrowState,
  });
  assert.equal(run.status, 0, run.stderr);
  const report = /** @type {Report} */ (JSON.parse(run.stdout));
  const fix = report.checks.find((entry) => entry.id === "fix.install");
  assert.equal(fix?.status, "ok");
  assert.equal(report.checks.find((entry) => entry.id === "sandbox.bwrap")?.status, "ok");
  assert.equal(report.checks.some((entry) => entry.id === "fix.scopes"), false, "the stale-scope sweep is skipped");
  assert.equal(report.checks.some((entry) => entry.id === "fix.cache"), false, "the agent cache purge is skipped");
  assert.equal(report.checks.some((entry) => entry.id === "fix.linger"), false, "linger is not enabled");
  assert.equal(report.checks.some((entry) => entry.id === "fix.git-trust"), false, "the Windows git whitelist is not edited");
  assert.equal(readFileSync(join(narrowState, "install-args"), "utf8").trim(), "-d ubuntu -u root -- sh -c apt-get update -qq && apt-get install -y --no-install-recommends bubblewrap");
  assert.equal(existsSync(join(narrowState, "swept-scopes")), false);
  assert.equal(existsSync(join(narrowState, "cache-purged")), false);
  assert.equal(existsSync(join(narrowState, "linger-enabled")), false);
  assert.equal(existsSync(join(narrowState, "git-whitelisted")), false);

  const owned = doctor(["--fix-owned", "--install-only"]);
  assert.equal(owned.status, 2);
  assert.match(owned.stderr, /--fix-owned.*--install/);

  const readonly = doctor(["--read-only", "--install-only"]);
  assert.equal(readonly.status, 2);
  assert.match(readonly.stderr, /pnpm run doctor --fix/);
});

await check("a recheck that does not answer is unknown, never a fixed scope sweep", () => {
  const recheckState = join(stateDir, "recheck-scopes");
  mkdirSync(recheckState, { recursive: true });
  const run = doctor(["--json", "--fix"], { FAKE_STALE: "yes", FAKE_RECHECK: "scopes", FAKE_STATE_DIR: recheckState });
  const report = /** @type {Report} */ (JSON.parse(run.stdout));
  const fix = report.checks.find((entry) => entry.id === "fix.scopes");
  assert.equal(fix?.status, "unknown", "an empty answer is not '0 stale'");
  assert.match(String(fix?.detail), /^the sweep ran, but its recheck did not answer \(wsl\.exe reported a wedged service \(Wsl\/Service\/WSAETIMEDOUT\)\); 1 stale before → unknown after$/);
  assert.match(String(fix?.remedy), /^rerun the doctor; if stale scopes remain, systemctl --user list-units 'dsh-wsl-\*\.scope' inside "ubuntu"$/);
  assert.equal(report.checks.find((entry) => entry.id === "runtime.scopes")?.status, "unknown", "the scope row does not claim the after state either");
  assert.equal(report.summary.unknown, 2);
  assert.equal(run.status, 0, "an untrusted read never blocks");
});

await check("an unverified cache purge keeps the cache row's before-the-fix verdict", () => {
  const recheckState = join(stateDir, "recheck-cache");
  mkdirSync(recheckState, { recursive: true });
  const run = doctor(["--json", "--fix", "--fix-owned"], { FAKE_CACHE: "noexec", FAKE_RECHECK: "cache", FAKE_STATE_DIR: recheckState });
  const report = /** @type {Report} */ (JSON.parse(run.stdout));
  const fix = report.checks.find((entry) => entry.id === "fix.cache");
  assert.equal(fix?.status, "unknown");
  assert.match(String(fix?.detail), /^the purge ran, but its recheck did not answer \(wsl\.exe reported a wedged service \(Wsl\/Service\/WSAETIMEDOUT\)\); 1 cached, 1 invalid before → unknown after$/);
  const cache = report.checks.find((entry) => entry.id === "agent.cache");
  assert.equal(cache?.status, "warn", "the row is not revised to a cleaner verdict on a read that did not answer");
  assert.match(String(cache?.detail), /1 cached binary\(ies\), 1 not executable or not runnable/, "the before state stays visible");
  assert.match(String(cache?.remedy), /^the purge above ran, but its recheck did not answer — rerun the doctor; until a read says otherwise this row keeps its before-the-fix verdict$/);
  assert.equal(report.summary.unknown, 1, "only the fix row is unknown");
  assert.equal(report.verdict, "ready", "under agentBackend auto an invalid cache warns; it does not block");
});

await check("a failed install quotes its output in the fix row", () => {
  const installState = join(stateDir, "install-failed");
  mkdirSync(installState, { recursive: true });
  const run = doctor(["--json", "--fix", "--install", "--yes"], { FAKE_BWRAP: "no", FAKE_INSTALL_FAIL: "yes", FAKE_STATE_DIR: installState });
  assert.equal(run.status, 1, "bubblewrap is still missing, so the verdict stays blocked");
  const report = /** @type {Report} */ (JSON.parse(run.stdout));
  const fix = report.checks.find((entry) => entry.id === "fix.install");
  assert.equal(fix?.status, "warn");
  assert.match(String(fix?.detail), /^failed \(last output: "Reading package lists\.\.\. 0% E: Unable to locate package bubblewrap"\)$/, "the reason is in the row, not in output the doctor never prints");
  assert.doesNotMatch(String(fix?.detail), /see the output above/);
  assert.match(String(fix?.remedy), /^wsl\.exe -d ubuntu -u root -- sh -c "apt-get update -qq && apt-get install -y --no-install-recommends bubblewrap git ripgrep inotify-tools"$/);
  assert.equal(report.checks.find((entry) => entry.id === "sandbox.bwrap")?.status, "fail");
});

await check("the install command the fix runs is the one it prints", () => {
  const installState = join(stateDir, "install-ran");
  mkdirSync(installState, { recursive: true });
  const run = doctor(["--json", "--fix", "--install", "--yes"], { FAKE_BWRAP: "no", FAKE_STATE_DIR: installState });
  assert.equal(run.status, 0, run.stderr);
  const report = /** @type {Report} */ (JSON.parse(run.stdout));
  const fix = report.checks.find((entry) => entry.id === "fix.install");
  assert.equal(fix?.status, "ok");
  assert.match(String(fix?.detail), /^completed; bubblewrap now at \/usr\/bin\/bwrap, a read-only profile runs$/, "a succeeded fix carries no output tail");
  assert.equal(fix?.remedy, undefined, "a succeeded fix leaves nothing to paste");
  const ran = readFileSync(join(installState, "install-args"), "utf8").trim();
  assert.equal(ran, "-d ubuntu -u root -- sh -c apt-get update -qq && apt-get install -y --no-install-recommends bubblewrap git ripgrep inotify-tools", "the fix runs the command it prints for a failed one, minus the shell quotes");
});

await check("pacman installs without refreshing the index, and without reinstalling", () => {
  const installState = join(stateDir, "install-pacman");
  mkdirSync(installState, { recursive: true });
  const report = /** @type {Report} */ (JSON.parse(doctor(["--json"], { FAKE_BWRAP: "no", FAKE_FAMILY: "pacman", FAKE_STATE_DIR: installState }).stdout));
  assert.match(String(report.checks.find((entry) => entry.id === "sandbox.bwrap")?.remedy), /^wsl\.exe -d ubuntu -u root -- sh -c "pacman -S --noconfirm --needed bubblewrap git ripgrep inotify-tools", run "pnpm run bootstrap ubuntu --install", or run "npx dsh-wsl-doctor --fix --install --yes"$/);
  const fixed = doctor(["--json", "--fix", "--install", "--yes"], { FAKE_BWRAP: "no", FAKE_FAMILY: "pacman", FAKE_STATE_DIR: installState });
  assert.equal(fixed.status, 0, fixed.stderr);
  assert.equal(readFileSync(join(installState, "install-args"), "utf8").trim(), "-d ubuntu -u root -- sh -c pacman -S --noconfirm --needed bubblewrap git ripgrep inotify-tools");
});

await check("a bundle is written even when the run ends early on a blocked machine", () => {
  const bundlePath = join(scratch, "bundle-blocked.json");
  const run = doctor(["--json", "--distro", "missing", "--bundle", bundlePath]);
  assert.equal(run.status, 1);
  const bundle = JSON.parse(readFileSync(bundlePath, "utf8"));
  assert.equal(bundle.report.verdict, "blocked");
  assert.ok(bundle.report.blockers.includes("distro.present"));
  rmSync(bundlePath, { force: true });
});

await check("the git whitelist joins the fixable set behind the confirmation gate", () => {
  if (process.platform === "win32") skip("git.exe is not faked on Windows; the fix would write the runner's real global config");
  rmSync(join(stateDir, "git-whitelisted"), { force: true });
  const unfixed = /** @type {Report} */ (JSON.parse(doctor(["--json"]).stdout));
  assert.equal(unfixed.checks.find((entry) => entry.id === "git.win-safe")?.status, "warn");
  const fixed = doctor(["--json", "--fix", "--yes"]);
  assert.equal(fixed.status, 0);
  const report = /** @type {Report} */ (JSON.parse(fixed.stdout));
  const fix = report.checks.find((entry) => entry.id === "fix.git-trust");
  assert.equal(fix?.status, "ok");
  assert.match(String(fix?.detail), /added "\/\/wsl\.localhost\/\*"/);
  const trust = report.checks.find((entry) => entry.id === "git.win-safe");
  assert.equal(trust?.status, "ok", "the git.win-safe entry carries the after state");
  assert.equal(report.verdict, "ready");
});

await check("session.linger enables linger under --fix --yes and stays untouched under --fix-owned", () => {
  const lingerState = join(stateDir, "linger-state");
  mkdirSync(lingerState, { recursive: true });
  const before = /** @type {Report} */ (JSON.parse(doctor(["--json"], { FAKE_LINGER: "no", FAKE_STATE_DIR: lingerState }).stdout));
  assert.equal(before.checks.find((entry) => entry.id === "session.linger")?.status, "warn");
  const owned = /** @type {Report} */ (JSON.parse(doctor(["--json", "--fix", "--fix-owned"], { FAKE_LINGER: "no", FAKE_STATE_DIR: lingerState }).stdout));
  assert.equal(owned.checks.some((entry) => entry.id === "fix.linger"), false);
  const fixed = /** @type {Report} */ (JSON.parse(doctor(["--json", "--fix", "--yes"], { FAKE_LINGER: "no", FAKE_STATE_DIR: lingerState }).stdout));
  const fix = fixed.checks.find((entry) => entry.id === "fix.linger");
  assert.equal(fix?.status, "ok");
  assert.equal(fixed.checks.find((entry) => entry.id === "session.linger")?.status, "ok");
});

await check("tools.node reports info when missing, ok on ^24.22.3, and warn on unsupported Node", () => {
  const missing = /** @type {Report} */ (JSON.parse(doctor(["--json", "--quick"]).stdout));
  assert.equal(missing.checks.find((entry) => entry.id === "tools.node")?.status, "info");
  const good = /** @type {Report} */ (JSON.parse(doctor(["--json", "--quick"], { FAKE_NODE_VER: "v24.22.3" }).stdout));
  assert.equal(good.checks.find((entry) => entry.id === "tools.node")?.status, "ok");
  const old = /** @type {Report} */ (JSON.parse(doctor(["--json", "--quick"], { FAKE_NODE_VER: "v20.11.0" }).stdout));
  assert.equal(old.checks.find((entry) => entry.id === "tools.node")?.status, "warn");
});

await check("internal helper distros are skipped in auto mode unless selected via --all or --distro", () => {
  const env = { FAKE_DISTROS: "ubuntu docker-desktop docker-desktop-data" };
  const autoRun = /** @type {{ distroVerdicts: Array<{ name: string }>, checks: Array<{ id: string, detail?: string }> }} */ (JSON.parse(doctor(["--json", "--quick"], env).stdout));
  assert.deepEqual(autoRun.distroVerdicts.map((entry) => entry.name), ["ubuntu"]);
  assert.match(String(autoRun.checks.find((entry) => entry.id === "host.distros")?.detail), /internal skipped in auto: docker-desktop, docker-desktop-data/);
  const allRun = /** @type {{ distroVerdicts: Array<{ name: string }> }} */ (JSON.parse(doctor(["--json", "--quick", "--all"], env).stdout));
  assert.deepEqual(allRun.distroVerdicts.map((entry) => entry.name), ["ubuntu", "docker-desktop", "docker-desktop-data"]);
  const explicit = /** @type {{ distroVerdicts: Array<{ name: string }> }} */ (JSON.parse(doctor(["--json", "--quick", "--distro", "docker-desktop"], env).stdout));
  assert.deepEqual(explicit.distroVerdicts.map((entry) => entry.name), ["docker-desktop"]);
});
// ── Host-locale output ───────────────────────────────────────────────────────
// The human skeleton renders in the host's language: catalogs in
// `locale/doctor/{en,zh}.json`, detection through the registry, and
// `--locale` / `DSH_WSL_DOCTOR_LOCALE` overrides. `--json` stays English and
// language-independent.
{
// The two catalogs ship the same keys, so a skeleton line cannot render
// English in a zh run because a key was forgotten on one side.
const en = JSON.parse(readFileSync(join(ROOT, "locale", "doctor", "en.json"), "utf8"));
const zh = JSON.parse(readFileSync(join(ROOT, "locale", "doctor", "zh.json"), "utf8"));
assert.deepEqual(Object.keys(zh).sort(), Object.keys(en).sort(), "catalog key parity");

// A ready verdict asks for feedback; a blocked one does not (it has fixes to apply).
assert.match(doctorT("verdict.invite"), /github\.com\/Big-Dao\/dsh-plugin-wsl-env/u, "the invite names the repository once, no telemetry");
setDoctorLocale("zh");
assert.match(doctorT("verdict.invite"), /star/u);
setDoctorLocale("en");

// Placeholders substitute; an unknown placeholder stays visible for triage.
assert.equal(doctorT("summary", { ok: 1, warn: 0, fail: 0, info: 2 }), "1 ok, 0 warn, 0 fail, 2 info");
assert.equal(doctorT("ports.title", { distro: "ubuntu" }), "listening ports in ubuntu");
assert.equal(doctorT("no.such.key"), "no.such.key");
assert.match(doctorT("mark.fail"), /^fail|失败$/u);

// Detection and overrides.
assert.equal(localeNameFromReg("\n    LocaleName    REG_SZ    zh-CN\n"), "zh-CN");
assert.equal(localeNameFromReg("reg: unable to find LocaleName"), "");
assert.equal(localeFromTag("zh-CN"), "zh");
assert.equal(localeFromTag("zh_TW"), "zh");
assert.equal(localeFromTag("en-US"), "en");
assert.equal(localeFromTag(""), "en");
assert.equal(overrideLocale("zh"), "zh");
assert.equal(overrideLocale(""), "en");

// The flag localizes the human skeleton end to end through the fakes.
const zhRun = doctor(["--quick", "--locale", "zh"]);
assert.match(zhRun.stdout, /环境诊断/u);
assert.match(zhRun.stdout, /通过/u);
assert.match(zhRun.stdout, /裁决: (READY|BLOCKED)/u);
assert.doesNotMatch(zhRun.stdout, /verdict: (READY|BLOCKED)/u);
// `--json` is a data surface: English values, no locale subprocess.
const jsonRun = doctor(["--quick", "--json", "--locale", "zh"]);
assert.match(jsonRun.stdout, /"verdict"/u);
assert.doesNotMatch(jsonRun.stdout, /环境诊断/u);
// The environment override selects zh without the flag.
const envRun = doctor(["--quick"], { DSH_WSL_DOCTOR_LOCALE: "zh-CN" });
assert.match(envRun.stdout, /裁决:/u);
// Restore the default for the test process's own doctorT reads.
setDoctorLocale("en");
console.log("doctor locale catalog, detection, and overrides pass");
}
} finally {
  disposeDoctorFixture();
}

summary("doctor-fix");
