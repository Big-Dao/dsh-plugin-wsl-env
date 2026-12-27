/**
 * Tests for `scripts/doctor.mjs`, driven through fake `wsl.exe`/`cmd.exe`
 * Node scripts passed with `--wsl`/`--cmd` — the same seam the doctor uses on
 * a real machine, so the checks are exercised as subprocesses rather than
 * mocked in-process. Windows resolves the real `System32` binaries before
 * PATH, so the fakes are Node scripts riding the doctor's `.mjs` seam and the
 * suite runs on Windows too; the few checks that write real host state
 * through an unfaked `git.exe` defer with `skip()` there.
 *
 *   node test/doctor.test.mjs
 */

import { createImmediateChecks } from "./check-harness.mjs";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { skip } from "./skip.mjs";
// The pure parsers and verdict helpers are exercised in doctor-pure.test.mjs,
// which spawns nothing and therefore runs concurrently with this suite.
import {
  DAEMON_NODE_RANGE,
  MANAGED_NODE_VERSION,
  MANAGED_RIPGREP_VERSION,
  effectiveMaskWindowsDrive,
  isSupportedDaemonNode,
  isSupportedRipgrepVersion,
  run,
} from "../scripts/doctor.mjs";
import { applyEdits, presetBlock } from "../scripts/profile-preset.mjs";
import { doctorReport } from "../lib/index.js";
import { joinPathEnv } from "../lib/doctor-report.js";
import { effectiveMaskWindowsDrive as libEffectiveMaskWindowsDrive } from "../lib/index.js";
import {
  DAEMON_NODE_RANGE as libDaemonNodeRange,
  MANAGED_NODE_VERSION as libManagedNodeVersion,
  MANAGED_RIPGREP_VERSION as libManagedRipgrepVersion,
  isSupportedDaemonNode as libIsSupportedDaemonNode,
  isSupportedRipgrepVersion as libIsSupportedRipgrepVersion,
} from "../lib/environment-wsl-core.js";
import { ROOT, bin, doctor, home, scratch, stateDir, disposeDoctorFixture } from "./doctor-fixture.mjs";

/** @typedef {{ id: string, status: string, detail?: string, remedy?: string, distro?: string, blocksFirstCommand?: boolean }} Check */
/** @typedef {{ schemaVersion: number, checks: Check[], summary: Record<string, number>, verdict?: string, blockers?: string[], distroVerdicts?: Array<{ name: string, verdict: string, blockers: string[] }>, config?: Record<string, string | string[]>, scope?: { sections: string[], quick: boolean } }} Report */

const { check, summary } = createImmediateChecks();

try {
  await check("the ports survey lists listeners with their URL and the LAN line", () => {
    const run = doctor(["--read-only"]);
    assert.match(run.stdout, /listening ports in ubuntu/);
    assert.match(run.stdout, /http:\/\/localhost:3000/);
    assert.match(run.stdout, /netsh interface portproxy add v4tov4 listenport=3000 listenaddress=0\.0\.0\.0 connectport=3000 connectaddress=172\.20\.0\.5/);
  });

  await check("a healthy machine reports no failures and exits 0", () => {
    const run = doctor(["--json"]);
    const report = /** @type {Report} */ (JSON.parse(run.stdout));
    // The failure rows' own evidence is what explains a blocked run; the
    // bare exit status explains nothing on a platform-specific row.
    const failing = report.checks.filter((entry) => entry.status === "fail").map((entry) => `${entry.id}: ${entry.detail}`);
    assert.deepEqual(failing, [], "no fail rows");
    assert.equal(run.status, 0, run.stderr);
    assert.equal(report.schemaVersion, 2);
    assert.equal(report.summary.fail, 0);
    assert.equal(report.checks.find((entry) => entry.id === "sandbox.bwrap")?.status, "ok");
    // `off` is the shipped stance and a socket is reachable in this fake
    // (the user bus), so the row warns rather than passing silently: the
    // stance alone is context, the reachable surface is the finding.
    assert.equal(report.checks.find((entry) => entry.id === "sandbox.isolation")?.status, "warn");
    assert.match(String(report.checks.find((entry) => entry.id === "sandbox.isolation")?.detail), /detected: .*\/run\/user\/1000\/bus/u);
    assert.equal(report.checks.find((entry) => entry.id === "sandbox.deny-reads")?.status, "info");
    assert.equal(report.checks.find((entry) => entry.id === "peers.versions")?.status, "ok");
    assert.equal(report.checks.find((entry) => entry.id === "functional.native")?.status, "ok", "the cached native binary answers HELLO with its cache digest");
    assert.equal(report.checks.find((entry) => entry.id === "agent.home-writable")?.status, "ok");
    assert.equal(report.checks.find((entry) => entry.id === "host.platform")?.status, "ok");
  });

  await check("host.platform fails on a Windows build below the WSL 2 floor", () => {
    const old = /** @type {Report} */ (JSON.parse(doctor(["--json"], { FAKE_WINBUILD: "17763.1" }).stdout));
    const platform = old.checks.find((entry) => entry.id === "host.platform");
    assert.equal(platform?.status, "fail");
    assert.match(String(platform?.detail), /19041/);
    assert.equal(old.verdict, "blocked");
    const modern = /** @type {Report} */ (JSON.parse(doctor(["--json"], { FAKE_WINBUILD: "19045.4291" }).stdout));
    assert.equal(modern.checks.find((entry) => entry.id === "host.platform")?.status, "ok");
  });

  await check("a disabled sandbox warns loudly and skips the fence instead of blocking", () => {
    const profile = join(home, "profiles", "no-sandbox");
    mkdirSync(profile, { recursive: true });
    writeFileSync(join(profile, "cordis.patch.yml"), "- id: preset-wsl\n  config:\n    sessionSandbox: false\n    plugins:\n      - id: wsl-shell\n        config:\n          sandbox: false\n- id: fs-routing\n  config:\n    sandbox: false\n");
    const run = doctor(["--json"]);
    const report = /** @type {Report} */ (JSON.parse(run.stdout));
    const bwrap = report.checks.find((entry) => entry.id === "sandbox.bwrap");
    assert.equal(bwrap?.status, "warn");
    assert.match(String(bwrap?.detail), /UNCONFINED/);
    assert.equal(report.checks.find((entry) => entry.id === "sandbox.bwrap-usable")?.status, "skipped");
    assert.equal(report.checks.find((entry) => entry.id === "sandbox.deny-reads")?.status, "skipped");
    assert.equal(report.checks.find((entry) => entry.id === "sandbox.grants")?.status, "skipped");
    assert.equal(report.checks.find((entry) => entry.id === "sandbox.isolation")?.status, "skipped");
    assert.equal(report.checks.find((entry) => entry.id === "functional.sandbox")?.status, "skipped");
    assert.equal(report.verdict, "ready", "the opt-out is a warning, not a blocker");
    assert.equal(run.status, 0);
    rmSync(profile, { recursive: true, force: true });
  });

  await check("sandbox.isolation reports the stance and the detected surfaces", () => {
    const profile = join(home, "profiles", "isolation");
    mkdirSync(profile, { recursive: true });
    try {
      writeFileSync(join(profile, "cordis.patch.yml"), "- id: preset-wsl\n  config:\n    plugins:\n      - id: wsl-shell\n        config:\n          socketIsolation: strict\n      - id: wsl-fs\n        config:\n          socketIsolation: strict\n");
      const report = /** @type {Report} */ (JSON.parse(doctor(["--json"]).stdout));
      const row = report.checks.find((entry) => entry.id === "sandbox.isolation");
      assert.equal(row?.status, "ok");
      assert.match(String(row?.detail), /strict/);
      assert.match(String(row?.detail), /\/run\/user\/1000\/bus/);
      assert.match(String(row?.detail), /\/run\/dbus\/system_bus_socket/);
      assert.match(String(row?.detail), /interop transport is masked/);
      assert.equal(report.config?.socketIsolation, "strict");
    } finally {
      rmSync(profile, { recursive: true, force: true });
    }
  });

  await check("sandbox.bwrap-usable names the userns knob that blocked the profile", () => {
    // Each injected knob must name itself, and its remedy must not be the
    // reinstall advice that cannot fix a kernel setting.
    const apparmor = /** @type {Report} */ (JSON.parse(doctor(["--json"], { FAKE_BWTEST: "no", FAKE_USERNS_APPARMOR: "1" }).stdout));
    const apparmorRow = apparmor.checks.find((entry) => entry.id === "sandbox.bwrap-usable");
    assert.equal(apparmorRow?.status, "fail");
    assert.match(String(apparmorRow?.detail), /apparmor_restrict_unprivileged_userns=1/);
    assert.match(String(apparmorRow?.remedy), /sysctl/u);

    const clone = /** @type {Report} */ (JSON.parse(doctor(["--json"], { FAKE_BWTEST: "no", FAKE_USERNS_CLONE: "0" }).stdout));
    const cloneRow = clone.checks.find((entry) => entry.id === "sandbox.bwrap-usable");
    assert.equal(cloneRow?.status, "fail");
    assert.match(String(cloneRow?.detail), /unprivileged_userns_clone=0/u);

    const zero = /** @type {Report} */ (JSON.parse(doctor(["--json"], { FAKE_BWTEST: "no", FAKE_USERNS: "0" }).stdout));
    const zeroRow = zero.checks.find((entry) => entry.id === "sandbox.bwrap-usable");
    assert.equal(zeroRow?.status, "fail");
    assert.match(String(zeroRow?.detail), /max_user_namespaces=0/u);

    // No knob explains it, so the row still fails without inventing a cause.
    const unexplained = /** @type {Report} */ (JSON.parse(doctor(["--json"], { FAKE_BWTEST: "no" }).stdout));
    const plain = unexplained.checks.find((entry) => entry.id === "sandbox.bwrap-usable");
    assert.equal(plain?.status, "fail");
    assert.doesNotMatch(String(plain?.detail), /apparmor|userns_clone|max_user_namespaces/u);

    // A healthy profile does not read the knobs into a verdict.
    const healthy = /** @type {Report} */ (JSON.parse(doctor(["--json"]).stdout));
    assert.equal(healthy.checks.find((entry) => entry.id === "sandbox.bwrap-usable")?.status, "ok");
  });

  await check("sandbox.grants names the configured roots and blocks on an unusable one", () => {
    const profile = join(home, "profiles", "grants");
    mkdirSync(profile, { recursive: true });
    try {
      writeFileSync(join(profile, "cordis.patch.yml"), "- id: preset-wsl\n  config:\n    plugins:\n      - id: wsl-shell\n        config:\n          writableRoots: ['/home/andy/.npm']\n      - id: wsl-fs\n        config:\n          writableRoots: ['/home/andy/.npm']\n");
      const healthy = /** @type {Report} */ (JSON.parse(doctor(["--json"]).stdout));
      const ok = healthy.checks.find((entry) => entry.id === "sandbox.grants");
      assert.equal(ok?.status, "ok");
      assert.match(String(ok?.detail), /home\/andy\/\.npm/);
      assert.deepEqual(healthy.config?.writableRoots, ["/home/andy/.npm"]);

      const broken = /** @type {Report} */ (JSON.parse(doctor(["--json"], { FAKE_GRANTS: "missing" }).stdout));
      const blocked = broken.checks.find((entry) => entry.id === "sandbox.grants");
      // A granted root that does not exist refuses every confined command and
      // write, so it blocks the first command instead of reading as advice.
      assert.equal(blocked?.status, "fail");
      assert.match(String(blocked?.detail), /missing/);
      assert.match(String(blocked?.detail), /home\/andy\/\.npm/);
      assert.match(String(blocked?.detail), /refused until this is fixed/);
      assert.match(String(blocked?.remedy), /mkdir -p/);

      writeFileSync(join(profile, "cordis.patch.yml"), "- id: preset-wsl\n  config:\n    plugins:\n      - id: wsl-shell\n        config:\n          writableRoots: ['/home/andy/.npm']\n      - id: wsl-fs\n        config:\n          writableRoots:\n            - '/home/andy/.cargo'\n");
      const mismatchReport = /** @type {Report} */ (JSON.parse(doctor(["--json"]).stdout));
      const mismatch = mismatchReport.checks.find((entry) => entry.id === "sandbox.grants");
      assert.equal(mismatch?.status, "warn");
      assert.match(String(mismatch?.detail), /different roots/);

      writeFileSync(join(profile, "cordis.patch.yml"), "- id: preset-wsl\n  config:\n    plugins:\n      - id: wsl-shell\n        config:\n          writableRoots: ['/home/andy/.npm']\n      - id: wsl-fs\n        config:\n          writableRoots: ['/home/andy/.npm']\n- id: sandbox-wsl\n  config:\n    writableRoots: ['/home/andy/.cargo']\n");
      const sandboxMismatch = /** @type {Report} */ (JSON.parse(doctor(["--json"]).stdout)).checks.find((entry) => entry.id === "sandbox.grants");
      assert.equal(sandboxMismatch?.status, "warn");
      assert.match(String(sandboxMismatch?.detail), /sandbox-wsl: \/home\/andy\/\.cargo/);

      writeFileSync(join(profile, "cordis.patch.yml"), "- id: preset-wsl\n  config:\n    plugins:\n      - id: wsl-shell\n        config:\n          writableRoots: ['~/.npm']\n      - id: wsl-fs\n        config:\n          writableRoots: ['~/.npm']\n");
      const tildeReport = /** @type {Report} */ (JSON.parse(doctor(["--json"], { FAKE_DISTRO_HOME: "/home/andy" }).stdout));
      const tilde = tildeReport.checks.find((entry) => entry.id === "sandbox.grants");
      assert.equal(tilde?.status, "ok");
      assert.match(String(tilde?.detail), /home\/andy\/\.npm/);
    } finally {
      rmSync(profile, { recursive: true, force: true });
    }
  });

  await check("sandbox.grants resolves writableRootsByDistro per distro and honors an explicit empty list", () => {
    const profile = join(home, "profiles", "grants-by-distro");
    mkdirSync(profile, { recursive: true });
    try {
      writeFileSync(join(profile, "cordis.patch.yml"),
        "- id: preset-wsl\n  config:\n    plugins:\n      - id: wsl-shell\n        config:\n          writableRoots: ['/home/andy/.shared']\n          writableRootsByDistro: {\"ubuntu\":[\"/home/andy/.npm\"],\"Debian\":[]}\n      - id: wsl-fs\n        config:\n          writableRoots: ['/home/andy/.shared']\n          writableRootsByDistro: {\"ubuntu\":[\"/home/andy/.npm\"],\"Debian\":[]}\n");
      const report = /** @type {Report} */ (JSON.parse(doctor(["--json", "--all"], { FAKE_DISTROS: "ubuntu debian" }).stdout));
      assert.deepEqual(report.config?.writableRootsByDistro, { ubuntu: ["/home/andy/.npm"], Debian: [] }, "the effective config carries the per-distro map, empty entry included");
      /** @param {string} name - the distro. @returns {Check | undefined} its grants row. */
      const grantsOf = (name) => report.checks.find((entry) => entry.id === "sandbox.grants" && entry.distro === name);
      const ubuntu = grantsOf("ubuntu");
      assert.equal(ubuntu?.status, "ok", ubuntu?.detail);
      assert.match(String(ubuntu?.detail), /\/home\/andy\/\.npm/);
      assert.doesNotMatch(String(ubuntu?.detail), /\.shared/, "an overridden distro never falls back to the shared list");
      // "Debian" names "debian" case-insensitively, and [] is a real posture:
      // no extra roots are bound while the workspace and /tmp stay writable.
      const debian = grantsOf("debian");
      assert.equal(debian?.status, "ok", debian?.detail);
      assert.match(String(debian?.detail), /workspace/);
      assert.match(String(debian?.detail), /\/tmp/);
      assert.doesNotMatch(String(debian?.detail), /\.shared/);
      // The strongest proof that [] grants nothing: the fake declares every
      // checked root missing, and Debian still passes because its resolved list
      // is empty — no probe runs and the shared list is never consulted.
      const broken = /** @type {Report} */ (JSON.parse(doctor(["--json", "--all"], { FAKE_DISTROS: "ubuntu debian", FAKE_GRANTS: "missing" }).stdout));
      /** @param {string} name - the distro. @returns {Check | undefined} its grants row. */
      const brokenGrantsOf = (name) => broken.checks.find((entry) => entry.id === "sandbox.grants" && entry.distro === name);
      assert.equal(brokenGrantsOf("ubuntu")?.status, "fail", "the overridden list is still checked");
      assert.equal(brokenGrantsOf("debian")?.status, "ok", "an explicit [] leaves nothing to check and falls back to nothing");
    } finally {
      rmSync(profile, { recursive: true, force: true });
    }
  });

  await check("sandbox.grants blocks on a missing per-distro override and names that path", () => {
    const profile = join(home, "profiles", "grants-missing-by-distro");
    mkdirSync(profile, { recursive: true });
    try {
      writeFileSync(join(profile, "cordis.patch.yml"),
        "- id: preset-wsl\n  config:\n    plugins:\n      - id: wsl-shell\n        config:\n          writableRoots: ['/home/andy/.shared']\n          writableRootsByDistro: {\"ubuntu\":[\"~/.npm\"]}\n      - id: wsl-fs\n        config:\n          writableRoots: ['/home/andy/.shared']\n          writableRootsByDistro: {\"ubuntu\":[\"~/.npm\"]}\n");
      const report = /** @type {Report} */ (JSON.parse(doctor(["--json"], { FAKE_DISTRO_HOME: "/home/andy", FAKE_GRANTS: "missing" }).stdout));
      const blocked = report.checks.find((entry) => entry.id === "sandbox.grants");
      assert.equal(blocked?.status, "fail", "a missing grant still blocks the first command");
      assert.match(String(blocked?.detail), /\/home\/andy\/\.npm is missing/);
      assert.match(String(blocked?.detail), /refused until this is fixed/);
      assert.doesNotMatch(String(blocked?.detail), /\.shared/, "the shared fallback is not checked when this distro overrides it");
    } finally {
      rmSync(profile, { recursive: true, force: true });
    }
  });

  await check("sandbox.grants reports drift per distro when the rows resolve differently for it", () => {
    const profile = join(home, "profiles", "grants-drift-by-distro");
    mkdirSync(profile, { recursive: true });
    try {
      writeFileSync(join(profile, "cordis.patch.yml"),
        "- id: preset-wsl\n  config:\n    plugins:\n      - id: wsl-shell\n        config:\n          writableRoots: ['/home/andy/.shared']\n          writableRootsByDistro: {\"ubuntu\":[\"/home/andy/.npm\"]}\n      - id: wsl-fs\n        config:\n          writableRoots: ['/home/andy/.shared']\n");
      const report = /** @type {Report} */ (JSON.parse(doctor(["--json", "--all"], { FAKE_DISTROS: "ubuntu debian" }).stdout));
      /** @param {string} name - the distro. @returns {Check | undefined} its grants row. */
      const grantsOf = (name) => report.checks.find((entry) => entry.id === "sandbox.grants" && entry.distro === name);
      const ubuntu = grantsOf("ubuntu");
      assert.equal(ubuntu?.status, "warn");
      assert.match(String(ubuntu?.detail), /wsl-shell: \/home\/andy\/\.npm; wsl-fs: \/home\/andy\/\.shared/);
      assert.match(String(ubuntu?.detail), /different roots/);
      const debian = grantsOf("debian");
      assert.equal(debian?.status, "ok", "the rows agree wherever neither row overrides the shared list");
      assert.match(String(debian?.detail), /\/home\/andy\/\.shared/);
    } finally {
      rmSync(profile, { recursive: true, force: true });
    }
  });

  await check("sandbox.deny-reads checks 3-row parity, command prereqs, probe health and refusals", () => {
    const profile = join(home, "profiles", "deny-reads");
    mkdirSync(profile, { recursive: true });
    const shipped = readFileSync(join(ROOT, "cordis.patch.yml"), "utf8");
    try {
      const strictPatch = applyEdits(presetBlock(shipped), {
        socketIsolation: "strict",
        maskWindowsDrive: true,
        denyReads: ["~/.ssh", "~/.aws"],
      });
      writeFileSync(join(profile, "cordis.patch.yml"), `${strictPatch}\n`);
      const okReport = /** @type {Report} */ (JSON.parse(doctor(["--json"], { FAKE_DISTRO_HOME: "/home/andy" }).stdout));
      const ok = okReport.checks.find((entry) => entry.id === "sandbox.deny-reads");
      assert.equal(ok?.status, "ok", ok?.detail);
      assert.match(String(ok?.detail), /2 mask\(s\): \/home\/andy\/\.aws, \/home\/andy\/\.ssh/);
      assert.equal(okReport.checks.find((entry) => entry.id === "sandbox.isolation")?.status, "ok");
      assert.deepEqual(okReport.config?.denyReads, ["~/.ssh", "~/.aws"]);
      assert.deepEqual(okReport.config?.denyReadsFs, ["~/.ssh", "~/.aws"]);
      assert.deepEqual(okReport.config?.denyReadsSubprocess, ["~/.ssh", "~/.aws"]);

      const skippedReport = /** @type {Report} */ (JSON.parse(doctor(["--json"], { FAKE_DISTRO_HOME: "/home/andy", FAKE_DENY: "missing" }).stdout));
      const skippedRow = skippedReport.checks.find((entry) => entry.id === "sandbox.deny-reads");
      assert.equal(skippedRow?.status, "ok");
      assert.match(String(skippedRow?.detail), /1 skipped \(~\/\.ssh: missing\)/);

      const refusedReport = /** @type {Report} */ (JSON.parse(doctor(["--json"], { FAKE_DISTRO_HOME: "/home/andy", FAKE_DENY: "case" }).stdout));
      const refusedRow = refusedReport.checks.find((entry) => entry.id === "sandbox.deny-reads");
      assert.equal(refusedRow?.status, "warn");
      assert.match(String(refusedRow?.detail), /SANDBOX_INVALID_ROOT/);

      const unicodeReport = /** @type {Report} */ (JSON.parse(doctor(["--json"], { FAKE_DISTRO_HOME: "/home/andy", FAKE_DENY: "unicode" }).stdout));
      const unicodeRow = unicodeReport.checks.find((entry) => entry.id === "sandbox.deny-reads");
      assert.equal(unicodeRow?.status, "warn");
      assert.match(String(unicodeRow?.detail), /refused entry: ~\/\.ssh \(unicode\).*SANDBOX_INVALID_ROOT/);
      assert.doesNotMatch(String(unicodeRow?.detail), /reported 1 of 2 entries/);

      const shortReport = /** @type {Report} */ (JSON.parse(doctor(["--json"], { FAKE_DISTRO_HOME: "/home/andy", FAKE_DENY: "short" }).stdout));
      const shortRow = shortReport.checks.find((entry) => entry.id === "sandbox.deny-reads");
      assert.equal(shortRow?.status, "warn");
      assert.match(String(shortRow?.detail), /0 of 2 entries.*SANDBOX_UNAVAILABLE/);

      writeFileSync(join(profile, "cordis.patch.yml"),
        "- id: preset-wsl\n  config:\n    plugins:\n      - id: wsl-shell\n        config:\n          interopVisibility: disabled\n          denyReads: ['/home/andy/.ssh']\n      - id: wsl-fs\n        config:\n          interopVisibility: disabled\n          denyReads: ['/home/andy/.ssh']\n- id: subprocess-wsl\n  config:\n    denyReads: ['/home/andy/.ssh']\n");
      const disabledReport = /** @type {Report} */ (JSON.parse(doctor(["--json"]).stdout));
      assert.equal(disabledReport.checks.find((entry) => entry.id === "sandbox.deny-reads")?.status, "ok");

      writeFileSync(join(profile, "cordis.patch.yml"),
        "- id: preset-wsl\n  config:\n    plugins:\n      - id: wsl-shell\n        config:\n          denyReads: ['/home/andy/.ssh']\n      - id: wsl-fs\n        config:\n          denyReads: ['/home/andy/.ssh']\n- id: subprocess-wsl\n  config:\n    denyReads: ['/home/andy/.ssh']\n");
      const noPrereq = /** @type {Report} */ (JSON.parse(doctor(["--json"]).stdout)).checks.find((entry) => entry.id === "sandbox.deny-reads");
      assert.equal(noPrereq?.status, "warn");
      assert.match(String(noPrereq?.detail), /interopVisibility: masked and socketIsolation: strict/);

      writeFileSync(join(profile, "cordis.patch.yml"),
        "- id: preset-wsl\n  config:\n    plugins:\n      - id: wsl-shell\n        config:\n          interopVisibility: masked\n          socketIsolation: strict\n          denyReads: ['/home/andy/.ssh']\n      - id: wsl-fs\n        config:\n          interopVisibility: masked\n          socketIsolation: strict\n          denyReads: ['/home/andy/.ssh']\n- id: subprocess-wsl\n  config:\n    denyReads: []\n");
      const mismatchRow = /** @type {Report} */ (JSON.parse(doctor(["--json"]).stdout)).checks.find((entry) => entry.id === "sandbox.deny-reads");
      assert.equal(mismatchRow?.status, "warn");
      assert.match(String(mismatchRow?.detail), /wsl-shell: .*wsl-fs: .*subprocess-wsl: \(none\)/);

      writeFileSync(join(profile, "cordis.patch.yml"),
        "- id: preset-wsl\n  config:\n    plugins:\n      - id: wsl-shell\n        config:\n          interopVisibility: masked\n          socketIsolation: strict\n          denyReads: ['/home/andy/.ssh']\n      - id: wsl-fs\n        config:\n          interopVisibility: masked\n          socketIsolation: strict\n          denyReads: ['/home/andy/.ssh']\n- id: subprocess-wsl\n  config:\n    denyReads: ['/home/andy/.ssh']\n- id: sandbox-wsl\n  config:\n    denyReads: []\n");
      const sandboxDenyMismatch = /** @type {Report} */ (JSON.parse(doctor(["--json"]).stdout)).checks.find((entry) => entry.id === "sandbox.deny-reads");
      assert.equal(sandboxDenyMismatch?.status, "warn");
      assert.match(String(sandboxDenyMismatch?.detail), /sandbox-wsl: \(none\)/);

      writeFileSync(join(profile, "cordis.patch.yml"),
        "- id: preset-wsl\n  config:\n    plugins:\n      - id: wsl-shell\n        config:\n          interopVisibility: masked\n          socketIsolation: strict\n          writableRoots: ['/home/andy/.ssh/keys']\n          denyReads: ['/home/andy/.ssh']\n      - id: wsl-fs\n        config:\n          interopVisibility: masked\n          socketIsolation: strict\n          writableRoots: ['/home/andy/.ssh/keys']\n          denyReads: ['/home/andy/.ssh']\n- id: subprocess-wsl\n  config:\n    denyReads: ['/home/andy/.ssh']\n");
      const conflictRow = /** @type {Report} */ (JSON.parse(doctor(["--json"]).stdout)).checks.find((entry) => entry.id === "sandbox.deny-reads");
      assert.equal(conflictRow?.status, "warn");
      assert.match(String(conflictRow?.detail), /lies inside a denyReads path.*SANDBOX_INVALID_ROOT/);

      writeFileSync(join(profile, "cordis.patch.yml"),
        "- id: preset-wsl\n  config:\n    plugins:\n      - id: wsl-shell\n        config:\n          denyReads: ['relative/path']\n");
      const invalidRow = /** @type {Report} */ (JSON.parse(doctor(["--json"]).stdout)).checks.find((entry) => entry.id === "sandbox.deny-reads");
      assert.equal(invalidRow?.status, "warn");
      assert.match(String(invalidRow?.detail), /invalid denyReads entry.*SANDBOX_INVALID_ROOT/);
    } finally {
      rmSync(profile, { recursive: true, force: true });
    }
  });

  await check("the identity check names a broken passwd entry", () => {
    const report = /** @type {Report} */ (JSON.parse(doctor(["--json"], { FAKE_IDENTITY: "bad" }).stdout));
    const identity = report.checks.find((entry) => entry.id === "distro.identity");
    assert.equal(identity?.status, "fail");
    assert.match(String(identity?.detail), /shell=\(none\)/);
    assert.equal(report.verdict, "blocked");
  });

  await check("a pinned native backend turns a broken cache into a blocker", () => {
    const profile = join(home, "profiles", "native-pin");
    mkdirSync(profile, { recursive: true });
    writeFileSync(join(profile, "cordis.patch.yml"), "- id: preset-wsl\n  config:\n    agentBackend: native\n    plugins:\n      - id: wsl-shell\n        config:\n          agentBackend: native\n");
    const report = /** @type {Report} */ (JSON.parse(doctor(["--json"], { FAKE_CACHE: "noexec" }).stdout));
    assert.equal(report.checks.find((entry) => entry.id === "agent.cache")?.status, "fail");
    assert.equal(report.checks.find((entry) => entry.id === "functional.native")?.status, "skipped");
    assert.equal(report.verdict, "blocked");
    rmSync(profile, { recursive: true, force: true });
  });

  await check("a BusyBox shell fallback warns instead of blocking when the native backend is selected", () => {
    const run = doctor(["--json"], { FAKE_FSB: "busybox" });
    assert.equal(run.status, 0, "the fallback failure is not the first-command path");
    const report = /** @type {Report} */ (JSON.parse(run.stdout));
    const fs = report.checks.find((entry) => entry.id === "functional.fs");
    assert.equal(fs?.status, "warn");
    assert.match(String(fs?.detail), /find: unrecognized: -printf/, "the batch failure is decoded, not printed as base64");
    assert.match(String(fs?.detail), /shell agent is the fallback/);
    assert.equal(report.checks.find((entry) => entry.id === "functional.native")?.status, "ok", "the native legs answer the same chain");
    assert.equal(report.verdict, "ready");
  });

  await check("auto fails when neither the native nor the shell backend answers the chain", () => {
    const run = doctor(["--json"], { FAKE_FSB: "busybox", FAKE_NATIVE: "bad" });
    assert.equal(run.status, 1);
    const report = /** @type {Report} */ (JSON.parse(run.stdout));
    assert.equal(report.checks.find((entry) => entry.id === "functional.native")?.status, "fail");
    assert.match(String(report.checks.find((entry) => entry.id === "functional.native")?.detail), /shell fallback failed too/);
    assert.equal(report.verdict, "blocked");
  });

  await check("the same BusyBox failure blocks when the shell agent is the configured backend", () => {
    const profile = join(home, "profiles", "shell-pin");
    mkdirSync(profile, { recursive: true });
    writeFileSync(join(profile, "cordis.patch.yml"), "- id: preset-wsl\n  config:\n    agentBackend: shell\n    plugins:\n      - id: wsl-shell\n        config:\n          agentBackend: shell\n");
    const run = doctor(["--json"], { FAKE_FSB: "busybox" });
    assert.equal(run.status, 1);
    const report = /** @type {Report} */ (JSON.parse(run.stdout));
    const fs = report.checks.find((entry) => entry.id === "functional.fs");
    assert.equal(fs?.status, "fail");
    assert.match(String(fs?.remedy), /findutils/);
    assert.equal(report.checks.find((entry) => entry.id === "functional.native")?.status, "skipped");
    rmSync(profile, { recursive: true, force: true });
  });

  await check("the quick profile runs prerequisites only and stamps the scope", async () => {
    const run = doctor(["--json", "--quick"]);
    assert.equal(run.status, 0, run.stderr);
    const report = /** @type {Report} */ (JSON.parse(run.stdout));
    assert.deepEqual(report.scope, { sections: ["host", "session", "sandbox"], quick: true });
    for (const id of report.checks.map((/** @type {{ id: string }} */ c) => c.id)) {
      assert.doesNotMatch(id, /^(functional\.|agent\.)/, "quick never runs the agent smokes or the agent chain");
    }
    for (const tool of ["rg", "git", "inotifywait"]) {
      const entry = report.checks.find((row) => row.id === `tools.${tool}`);
      assert.equal(entry?.status, "ok", `quick probes the optional tool ${tool}`);
    }
    assert.equal(report.checks.find((entry) => entry.id === "distro.dns"), undefined, "quick skips the net section");
    assert.ok(report.checks.find((entry) => entry.id === "session.linger"), "the session prerequisites stay in the quick profile");
  });

  await check("the quick profile warns when ripgrep is missing, install remedy included", () => {
    const run = doctor(["--json", "--quick"], { FAKE_RG: "no" });
    assert.equal(run.status, 0, run.stderr);
    const report = /** @type {Report} */ (JSON.parse(run.stdout));
    const rg = report.checks.find((entry) => entry.id === "tools.rg");
    assert.equal(rg?.status, "warn", "the missing search dependency is visible in the quick pass");
    assert.match(String(rg?.detail), /missing; the fs-search tool fails \(exit 127\)/);
    assert.match(String(rg?.remedy), /wsl\.exe -d ubuntu -u root -- sh -c "apt-get update -qq && apt-get install -y --no-install-recommends bubblewrap git ripgrep inotify-tools"/);
    assert.match(String(rg?.detail), /bootstraps pinned ripgrep 1\.18\.0.*bootstrapRipgrep: false/u, "the missing-rg detail names the Layer B managed bootstrap");
    assert.equal(report.verdict, "ready", "a missing optional tool never blocks the first command");
  });

  await check("the quick profile reports an outdated rg while naming the Layer B managed ripgrep", () => {
    const run = doctor(["--json", "--quick"], { FAKE_RG_VERSION: "ripgrep 13.0.0 (rev abc123)" });
    assert.equal(run.status, 0, run.stderr);
    const report = /** @type {Report} */ (JSON.parse(run.stdout));
    const rg = report.checks.find((entry) => entry.id === "tools.rg");
    assert.equal(rg?.status, "warn", "an rg older than 14 is reported");
    assert.match(String(rg?.detail), /ripgrep 13\.0\.0/u);
    assert.match(String(rg?.detail), /older than ripgrep 14\.0\.0/u);
    assert.match(String(rg?.detail), /bootstraps pinned ripgrep 1\.18\.0/u);
    assert.match(String(rg?.remedy), /ripgrep inotify-tools/u);
    assert.equal(report.verdict, "ready");
  });

  await check("the quick profile accepts a current rg and documents the managed Layer B bootstrap", () => {
    const run = doctor(["--json", "--quick"], { FAKE_RG_VERSION: "ripgrep 14.1.1 (rev abc123)" });
    assert.equal(run.status, 0, run.stderr);
    const report = /** @type {Report} */ (JSON.parse(run.stdout));
    const rg = report.checks.find((entry) => entry.id === "tools.rg");
    assert.equal(rg?.status, "ok");
    assert.match(String(rg?.detail), /\/usr\/bin\/rg \(ripgrep 14\.1\.1/u);
    assert.match(String(rg?.detail), /bootstraps pinned ripgrep 1\.18\.0/u);
  });

  await check("--sections bounds the report and the verdict answers for the requested scope", async () => {
    const run = doctor(["--json", "--sections", "sandbox"]);
    assert.equal(run.status, 0, run.stderr);
    const report = /** @type {Report} */ (JSON.parse(run.stdout));
    assert.deepEqual(report.scope?.sections, ["sandbox"]);
    const ids = report.checks.map((/** @type {{ id: string }} */ c) => c.id);
    assert.ok(ids.includes("distro.reachable"), "the transport gate stays in every scoped run");
    assert.ok(ids.includes("sandbox.bwrap"), "the selected section reports");
    assert.ok(!ids.includes("session.linger"), "other sections stay out");
    assert.equal(report.verdict, "ready", "a scoped verdict answers for its scope only");
  });

  await check("--sections refuses an all-invalid list instead of running the full diagnosis", async () => {
    const bad = doctor(["--json", "--sections", "bogus,nope"]);
    assert.equal(bad.status, 2);
    assert.match(bad.stderr, /--sections accepts/u);
    assert.equal(bad.stdout, "", "no report is produced for an invalid scope");
    const mixed = doctor(["--json", "--sections", "sandbox,bogus"]);
    assert.equal(mixed.status, 2, "an unknown token alongside a valid one is refused too");
    assert.match(mixed.stderr, /sandbox, session, conf, net, agent|host, sandbox/u);
  });

  await check("a one-shot transport flake is retried and does not taint the verdict", async () => {    rmSync(join(stateDir, "flake-once"), { force: true });
    const run = doctor(["--json"], { FAKE_FLAKE: "once" });
    assert.equal(run.status, 0, run.stderr);
    const report = /** @type {Report} */ (JSON.parse(run.stdout));
    const reachable = report.checks.find((entry) => entry.id === "distro.reachable");
    assert.equal(reachable?.status, "ok", "the retry recovers the flaked reachability probe");
    assert.equal(report.summary.unknown, 0);
    assert.equal(report.verdict, "ready");
  });

  await check("a persistent flake reports unknown, never a config verdict", async () => {
    const run = doctor(["--json"], { FAKE_FLAKE: "always" });
    assert.equal(run.status, 0, "unknown never blocks");
    const report = /** @type {Report} */ (JSON.parse(run.stdout));
    const reachable = report.checks.find((entry) => entry.id === "distro.reachable");
    assert.equal(reachable?.status, "unknown");
    assert.equal(reachable?.blocksFirstCommand, false, "unknown is not a blocker");
    assert.match(String(reachable?.detail), /transport flake/);
    assert.equal(report.summary.unknown, 1, "the flaked distro stops at reachability — no config rows follow");
    assert.equal(report.verdict, "ready");
    assert.deepEqual(report.distroVerdicts, [{ name: "ubuntu", verdict: "ready", blockers: [] }]);
  });

  await check("the PATH overlay joins with the platform delimiter", () => {
    assert.equal(joinPathEnv("C:\\bin", "C:\\Windows", ";"), "C:\\bin;C:\\Windows");
    assert.equal(joinPathEnv("/tmp/bin", "/usr/bin", ":"), "/tmp/bin:/usr/bin");
  });

  await check("run settles a synchronous spawn failure instead of throwing", async () => {
    if (process.platform !== "win32") skip("the synchronous spawn-UNKNOWN throw is Windows-specific");
    // A file that exists but is not a PE executable: Windows uv_spawn returns
    // UV_UNKNOWN synchronously, which Node throws from spawn() rather than
    // emitting as a deferred 'error'. run() must settle it as a failed capture.
    const bad = join(bin, "unspawnable.exe");
    writeFileSync(bad, "#!/bin/sh\necho nope\n");
    const capture = await run([bad, "--version"]);
    assert.equal(capture.ok, false, "a file Windows cannot execute settles as a failed capture, not a crash");
  });

  await check("doctorReport collects the real script and merges the injected live snapshot", async () => {
    // doctorReport spawns `node scripts/doctor.mjs --json`; the doctor's own
    // wsl.exe resolution is pinned with --wsl so the fake is authoritative
    // regardless of the runner's PATH. The check asserts COLLECTION and MERGE
    // only — whether the doctor's other environment checks pass is the
    // machine's business, not this suite's, so a nonzero exit with a
    // well-formed report is fine (CI runners have no bubblewrap). What must
    // fail is a subprocess that produced no report.
    //
    // A staged fake that does not answer its own probe means this runner
    // cannot host the e2e (observed on CI's ubuntu runners, whose exec
    // environment rejects the fake's shebang interop); skip it like every
    // environment-gated probe instead of failing on a foreign machine.
    const staged = spawnSync(process.execPath, [join(bin, "fake-wsl.mjs"), "-l", "-q"], { encoding: "utf8", timeout: 10000 });
    if (staged.status !== 0 || !/ubuntu/.test(staged.stdout)) {
      console.log(`SKIP  (e2e) the staged fake did not answer -l -q (status ${staged.status}, stdout ${JSON.stringify(staged.stdout.slice(0, 40))})`);
      return;
    }
    {
      const merged = await doctorReport("ubuntu", {
        wslPath: join(bin, "fake-wsl.mjs"),
        envPath: bin,
        liveStatus: { distro: "ubuntu", state: "dead", pid: 7000, lastError: "wedge observed in the live app", deaths: 4, pending: 0 },
      }).catch((error) => {
        // Full facts for the CI-only failure: what the fake answers when the
        // doctor suite calls it directly, and the doctor's own human output.
        const direct = spawnSync(process.execPath, [join(bin, "fake-wsl.mjs"), "-l", "-q"], { encoding: "utf8", timeout: 10_000 });
        const human = spawnSync(process.execPath, [join(ROOT, "scripts", "doctor.mjs"), "ubuntu"], { encoding: "utf8", timeout: 60_000, env: { ...process.env, PATH: `${bin}:${process.env.PATH ?? ""}` } });
        assert.fail(`the doctor subprocess produced no report: ${/** @type {Error} */ (error).message}\n`
          + `direct fake -l -q: status=${direct.status} stdout=${JSON.stringify(direct.stdout)} stderr=${JSON.stringify(direct.stderr.slice(0, 120))}\n`
          + `doctor human tail: ${human.stdout.split("\n").filter((line) => /host\.|distro\./.test(line)).join(" | ") || human.stderr.slice(0, 200)}`);
      });
      const handshake = merged.checks.find((entry) => entry.id === "agent.handshake");
      const reachRow = merged.checks.find((entry) => entry.id === "distro.reachable");
      assert.ok(handshake, `the collected report has the handshake check (ids: ${merged.checks.map((entry) => entry.id).join(", ")}; reachable: ${JSON.stringify(reachRow)})`);
      assert.equal(handshake.status, "fail", "the dead live resident fails the merged check");
      assert.match(String(handshake?.detail), /probed: the live resident/);
      assert.match(String(handshake?.detail), /fresh-probe facts: probed: a fresh resident, pid 4242/);
      assert.ok(
        merged.checks.some((entry) => entry.id === "session.preset-seam"),
        "the collector merges the in-process creation-time seam row",
      );
      assert.ok(
        merged.checks.some((entry) => entry.id === "session.mode-seam"),
        "the collector merges the in-process pre-mount repair seam row",
      );

      // Outside the app (no resident this process holds), the report is the
      // fresh probe verbatim — the merge never invents facts. The same
      // collection-only contract applies: a doctor exit over this machine's
      // own failed environment checks must not fail THIS check. The
      // handshake assertion is conditional: on a runner where the fake's
      // -l -q answer comes back empty the doctor returns before the
      // handshake check ever runs (host.distros fails first), and that
      // runner quirk is not what this check owns.
      const fresh = await doctorReport("ubuntu", { wslPath: join(bin, "fake-wsl.mjs"), envPath: bin }).catch((error) => {
        assert.fail(`the doctor subprocess produced no report: ${/** @type {Error} */ (error).message}`);
      });
      const freshHandshake = fresh.checks.find((entry) => entry.id === "agent.handshake");
      if (freshHandshake !== undefined) {
        assert.match(String(freshHandshake?.detail), /probed: a fresh resident/);
        assert.doesNotMatch(String(freshHandshake?.detail), /probed: the live resident/);
      }
    }
  });

  await check("doctorReport rejects with the spawn detail when the doctor produces no report", async () => {
    // A doctor that exits without versioned JSON (a crash, an unknown-option
    // throw) must reject with the spawn failure and the stderr tail — the
    // caller's only diagnostics for a run that never reported. The injected
    // crasher pins the trigger deterministically (the shipped script cannot
    // be made to exit silently on a healthy machine).
    const crasher = join(bin, "crash-doctor.mjs");
    writeFileSync(crasher, "process.exit(1);\n");
    await assert.rejects(
      doctorReport("ubuntu", { doctorPath: crasher, wslPath: join(bin, "fake-wsl.mjs"), envPath: bin }),
      /** @param {Error} error */ (error) => /doctor run failed/.test(error.message) && /exited with code/.test(error.message),
      "the rejection names the exit and the absent stderr",
    );
  });

  await check("doctorReport kills a run that outlives its deadline", async () => {
    // The collector used to spawn the doctor synchronously, so a doctor that
    // never reports blocked the Host's event loop until the spawn deadline and
    // could not be cancelled. The deadline now settles the promise with a
    // message naming the timeout.
    const slow = join(bin, "slow-doctor.mjs");
    writeFileSync(slow, "setInterval(() => {}, 1000);\n");
    await assert.rejects(
      doctorReport("ubuntu", { doctorPath: slow, timeoutMs: 150 }),
      /** @param {Error} error */ (error) => /doctor run failed: timed out after 150ms/.test(error.message),
      "the deadline settles the run instead of blocking the caller",
    );
  });

  await check("doctorReport honours the caller's abort signal", async () => {
    const slow = join(bin, "abort-doctor.mjs");
    writeFileSync(slow, "setInterval(() => {}, 1000);\n");
    const controller = new AbortController();
    setTimeout(() => controller.abort(), 50);
    await assert.rejects(
      doctorReport("ubuntu", { doctorPath: slow, signal: controller.signal }),
      /** @param {Error} error */ (error) => /doctor run failed: doctor run aborted/.test(error.message),
      "an aborted run settles as an aborted diagnosis",
    );
  });

  await check("doctorReport caps a runaway doctor's output", async () => {
    // The synchronous collector capped the pipe with `maxBuffer`; the async one
    // must keep the same promise or a runaway child grows the Host unbounded.
    const flood = join(bin, "flood-doctor.mjs");
    writeFileSync(flood, "process.stdout.write('x'.repeat(5 * 1024 * 1024));\nsetInterval(() => {}, 1000);\n");
    await assert.rejects(
      doctorReport("ubuntu", { doctorPath: flood, timeoutMs: 30_000 }),
      /** @param {Error} error */ (error) => /produced more than \d+ bytes/.test(error.message),
      "the output cap settles the run",
    );
  });

  await check("the Windows git trust check reports the whitelist and a missing-git info", () => {
    if (process.platform === "win32") skip("git.exe is not faked on Windows; the real git answers instead");
    writeFileSync(join(stateDir, "git-whitelisted"), "");
    const report = /** @type {Report} */ (JSON.parse(doctor(["--json"]).stdout));
    const ok = report.checks.find((entry) => entry.id === "git.win-safe");
    assert.equal(ok?.status, "ok", "the fake git.exe whitelists the share");
    assert.match(String(ok?.detail), /whitelisted/);
  });

  await check("the human output names the failing check and its remedy", () => {
    const run = doctor([], { FAKE_BWRAP: "no" });
    assert.equal(run.status, 1);
    assert.match(run.stdout, /fail {2}bubblewrap/);
    assert.match(run.stdout, /fix: wsl\.exe -d ubuntu -u root -- sh -c "apt-get update -qq && apt-get install -y --no-install-recommends bubblewrap git ripgrep inotify-tools"/);
  });

  await check("a human run takes its language from the registry the test seam answers", () => {
    // The seam is the only registry these tests may read. The locale probe is
    // the first cmd.exe call of a human run; wired after it, the probe reached
    // the real registry and a zh-CN Windows rendered these cases Chinese.
    const english = doctor([], { FAKE_BWRAP: "no", FAKE_LOCALE: "en-US" });
    assert.match(english.stdout, /fail {2}bubblewrap/u, "an en-US registry renders English");
    const silent = doctor([], { FAKE_BWRAP: "no", FAKE_LOCALE: "" });
    assert.match(silent.stdout, /fail {2}bubblewrap/u, "a registry that names no locale falls back to English");
    const chinese = doctor([], { FAKE_BWRAP: "no", FAKE_LOCALE: "zh-CN" });
    assert.doesNotMatch(chinese.stdout, /fail {2}bubblewrap/u);
    assert.match(chinese.stdout, /失败 {2}bubblewrap/u, "a zh-CN registry renders Chinese");
  });

  await check("a stopped distro is classified with a recovery remedy", () => {
    const run = doctor(["--json"], { FAKE_STOPPED: "yes" });
    assert.equal(run.status, 1);
    const reachable = /** @type {Report} */ (JSON.parse(run.stdout)).checks.find((entry) => entry.id === "distro.reachable");
    assert.equal(reachable?.status, "fail");
    assert.match(String(reachable?.remedy), /wsl\.exe --shutdown/);
  });

  await check("--bundle writes the local diagnostic file, and --redact removes the paths", () => {
    const bundlePath = join(scratch, "bundle.json");
    const run = doctor(["--json", "--bundle", bundlePath], { FAKE_STOPPED: "no" });
    assert.equal(run.status, 0, run.stderr);
    assert.match(run.stderr, /bundle: written to/, "the note about the file is not report content");
    assert.doesNotMatch(run.stdout, /bundle: written to/);
    assert.equal(JSON.parse(run.stdout).schemaVersion, 2, "stdout is the report and nothing else");
    const bundle = JSON.parse(readFileSync(bundlePath, "utf8"));
    assert.equal(bundle.kind, "dsh-plugin-wsl-env doctor bundle");
    assert.equal(bundle.report.verdict, "ready");
    assert.equal(bundle.report.schemaVersion, 2);
    assert.match(String(bundle.plugin.version), /^\d+\./, "the plugin version rides along for the setup report");
    assert.equal(bundle.redacted, false);
    rmSync(bundlePath, { force: true });
    const redactedPath = join(scratch, "bundle-redacted.json");
    const redacted = doctor(["--bundle", redactedPath, "--redact"]);
    assert.equal(redacted.status, 0, redacted.stderr);
    const payload = readFileSync(redactedPath, "utf8");
    assert.equal(payload.includes(homedir()), false, "the home path (the distro.identity detail) is gone");
    assert.match(payload, /<redacted-home>/);
    assert.equal(JSON.parse(payload).report.verdict, "ready", "the redacted file is still valid JSON with the full report");
    rmSync(redactedPath, { force: true });
  });

  await check("--distro matches registered distro names case-insensitively and canonicalizes output", () => {
    const run = doctor(["--json", "--distro", "UBUNTU"]);
    assert.equal(run.status, 0, run.stderr);
    const parsed = /** @type {Report & { distroVerdicts?: Array<{ name: string }> }} */ (JSON.parse(run.stdout));
    const missing = parsed.checks.find((entry) => entry.id === "distro.present");
    assert.equal(missing, undefined, "case-differing --distro must not fail distro.present");
    assert.deepEqual(parsed.distroVerdicts?.map((entry) => entry.name), ["ubuntu"]);
    assert.equal(parsed.checks.some((entry) => entry.distro === "ubuntu"), true);
  });

} finally {
  disposeDoctorFixture();
}

summary("doctor");

// ── Peer-free inlining parity ────────────────────────────────────────────────
// The doctor inlines the one helper that lives behind a peer-tainted lib
// module (`lib/index.js`) so it still starts when the plugin's runtime is
// broken. This assertion pins the inline copy against the lib export, so a
// semantic edit to one side cannot drift quietly.
{
  /** @type {Array<[Parameters<typeof import("../lib/index.js").effectiveMaskWindowsDrive>[0], boolean]>} */
  const maskCases = [
    [{}, false],
    [{ maskWindowsDrive: true }, true],
    [{ maskWindowsDrive: false }, false],
    [{ interopVisibility: "masked" }, true],
    [{ interopVisibility: "disabled" }, true],
    [{ interopVisibility: "visible" }, false],
    [{ interopVisibility: "visible", maskWindowsDrive: true }, false],
    [{ interopVisibility: "masked", maskWindowsDrive: false }, true],
  ];
  for (const [config, expected] of maskCases) {
    assert.equal(effectiveMaskWindowsDrive(config), expected, `inline mask ${JSON.stringify(config)}`);
    assert.equal(effectiveMaskWindowsDrive(config), libEffectiveMaskWindowsDrive(config), `parity mask ${JSON.stringify(config)}`);
  }
  assert.equal(DAEMON_NODE_RANGE, libDaemonNodeRange, "parity DAEMON_NODE_RANGE");
  assert.equal(MANAGED_NODE_VERSION, libManagedNodeVersion, "parity MANAGED_NODE_VERSION");
  assert.equal(MANAGED_RIPGREP_VERSION, libManagedRipgrepVersion, "parity MANAGED_RIPGREP_VERSION");
  for (const ver of ["", "invalid", "v20.11.0", "v24.22.2", "v24.22.3", "24.22.3", "v24.23.0", "v25.0.0", "v26.13.0", "v26.13.1", "v27.0.0"]) {
    assert.equal(isSupportedDaemonNode(ver), libIsSupportedDaemonNode(ver), `parity isSupportedDaemonNode ${JSON.stringify(ver)}`);
  }
  for (const out of ["", "rg 14.0.0", "ripgrep 13.0.0", "ripgrep 14.0.0", "ripgrep 14.1.1 (rev abc)", "ripgrep 15.0.0\nfeatures: +pcre2"]) {
    assert.equal(isSupportedRipgrepVersion(out), libIsSupportedRipgrepVersion(out), `parity isSupportedRipgrepVersion ${JSON.stringify(out)}`);
  }
  console.log("doctor inlined helpers match the lib exports");
}
