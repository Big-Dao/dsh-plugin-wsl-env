/**
 * Doctor CLI tests: the agent handshake, the resident lives and every smoke leg.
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
 *   node test/doctor-agent.test.mjs
 */

import { createImmediateChecks } from "./check-harness.mjs";
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { skip } from "./skip.mjs";
import { STALE_SCOPE_REPORT, probeHandshake } from "../scripts/doctor.mjs";
import { mergeLiveResidentStatus } from "../lib/doctor-live.js";
import { doctorNativeNote } from "../lib/doctor-report.js";
import { clearNativeBackendCache, ensureNativeBackend } from "../lib/native-agent.js";
import { sessionScopeSweepScript } from "../lib/session-scope.js";
import { ROOT, bin, doctor, home, stateDir, disposeDoctorFixture } from "./doctor-fixture.mjs";

/** @typedef {{ id: string, status: string, detail?: string, remedy?: string, distro?: string, blocksFirstCommand?: boolean }} Check */
/** @typedef {{ schemaVersion: number, checks: Check[], summary: Record<string, number>, verdict?: string, blockers?: string[], distroVerdicts?: Array<{ name: string, verdict: string, blockers: string[] }>, config?: Record<string, string | string[]>, scope?: { sections: string[], quick: boolean } }} Report */

const { check, summary } = createImmediateChecks();

try {
await check("the smoke legs ride the real protocol shapes", () => {
  const report = /** @type {Report} */ (JSON.parse(doctor(["--json"]).stdout));
  assert.equal(report.checks.find((entry) => entry.id === "functional.exec")?.status, "ok");
  assert.equal(report.checks.find((entry) => entry.id === "functional.sandbox")?.status, "ok");
  const fs = report.checks.find((entry) => entry.id === "functional.fs");
  assert.equal(fs?.status, "ok");
  assert.match(String(fs?.detail), /the dir is removed/, "the batch leg cleans its temp dir");
});

await check("skipped legs name their blocker and never block", () => {
  const run = doctor(["--json"], { FAKE_AGENT_DIGEST: "bad" });
  assert.equal(run.status, 1, "the handshake digest failure still blocks");
  const report = /** @type {Report} */ (JSON.parse(run.stdout));
  const exec = report.checks.find((entry) => entry.id === "functional.exec");
  assert.equal(exec?.status, "skipped");
  assert.match(String(exec?.detail), /blocked by agent\.handshake/);
  assert.equal(exec?.blocksFirstCommand, false, "skipped never blocks — its blocker already does");
  assert.equal(report.checks.find((entry) => entry.id === "functional.fs")?.status, "skipped");
  assert.equal(report.checks.find((entry) => entry.id === "functional.sandbox")?.status, "ok", "the fence leg does not need the resident");
  assert.equal(report.summary.skipped, 2);
});

await check("a resident dying mid-smoke fails the leg when the shell agent is the path", () => {
  const profile = join(home, "profiles", "shell-pin");
  mkdirSync(profile, { recursive: true });
  writeFileSync(join(profile, "cordis.patch.yml"), "- id: preset-wsl\n  config:\n    agentBackend: shell\n    plugins:\n      - id: wsl-shell\n        config:\n          agentBackend: shell\n");
  const run = doctor(["--json"], { FAKE_RESIDENT_DIES: "yes" });
  assert.equal(run.status, 1);
  const report = /** @type {Report} */ (JSON.parse(run.stdout));
  const exec = report.checks.find((entry) => entry.id === "functional.exec");
  assert.equal(exec?.status, "fail");
  assert.match(String(exec?.detail), /exited mid-smoke/);
  assert.ok(report.blockers?.includes("functional.exec"));
  rmSync(profile, { recursive: true, force: true });
});

await check("the fence leg is skipped when bubblewrap is missing, and the resident legs still run", () => {
  const run = doctor(["--json"], { FAKE_BWRAP: "no" });
  assert.equal(run.status, 1, "bwrap missing still blocks");
  const report = /** @type {Report} */ (JSON.parse(run.stdout));
  const sandbox = report.checks.find((entry) => entry.id === "functional.sandbox");
  assert.equal(sandbox?.status, "skipped");
  assert.match(String(sandbox?.detail), /blocked by sandbox\.bwrap/);
  assert.equal(report.checks.find((entry) => entry.id === "functional.exec")?.status, "ok", "the resident legs do not need bwrap");
});

await check("missing bubblewrap fails with a copy-paste install remedy", () => {
  const run = doctor(["--json"], { FAKE_BWRAP: "no" });
  assert.equal(run.status, 1);
  const report = /** @type {Report} */ (JSON.parse(run.stdout));
  const bwrap = report.checks.find((entry) => entry.id === "sandbox.bwrap");
  assert.equal(bwrap?.status, "fail");
  assert.match(String(bwrap?.remedy), /sh -c "apt-get update -qq && apt-get install -y --no-install-recommends bubblewrap git ripgrep inotify-tools"/);
  assert.match(String(bwrap?.remedy), /pnpm run bootstrap ubuntu --install/);
  assert.equal(report.verdict, "blocked", "every confined command fails closed without bwrap");
  assert.ok(report.blockers?.includes("sandbox.bwrap"));
});

await check("no systemd warns under shipped auto and names the wsl.conf remedy", () => {
  const run = doctor(["--json"], { FAKE_SYSTEMD: "no" });
  assert.equal(run.status, 0);
  const systemd = /** @type {Report} */ (JSON.parse(run.stdout)).checks.find((entry) => entry.id === "session.systemd");
  assert.equal(systemd?.status, "warn");
  assert.match(String(systemd?.detail), /falls back to the per-command bwrap profile/);
  assert.match(String(systemd?.remedy), /\[boot\] systemd=true/);
});

await check("stale scopes warn, and --fix sweeps them", () => {
  const warn = doctor(["--json"], { FAKE_STALE: "yes" });
  assert.equal(warn.status, 0);
  assert.equal(/** @type {Report} */ (JSON.parse(warn.stdout)).checks.find((entry) => entry.id === "runtime.scopes")?.status, "warn");
  const fixed = doctor(["--json", "--fix"], { FAKE_STALE: "yes" });
  assert.equal(fixed.status, 0);
  assert.equal(/** @type {Report} */ (JSON.parse(fixed.stdout)).checks.find((entry) => entry.id === "fix.scopes")?.status, "ok");
});

await check("a bad agent cache is purged and re-verified", () => {
  const cacheState = join(stateDir, "cache-purge");
  mkdirSync(cacheState, { recursive: true });
  const fixed = doctor(["--json", "--fix", "--fix-owned"], { FAKE_CACHE: "noexec", FAKE_STATE_DIR: cacheState });
  assert.equal(fixed.status, 0, "the cache purge clears the only finding");
  const report = /** @type {Report} */ (JSON.parse(fixed.stdout));
  const fix = report.checks.find((entry) => entry.id === "fix.cache");
  assert.equal(fix?.status, "ok");
  assert.match(String(fix?.detail), /1 cached, 1 invalid before → 0 cached, 0 invalid after/);
  assert.equal(report.checks.find((entry) => entry.id === "agent.cache")?.status, "info");
});

await check("a failed handshake is re-probed after the cache purge", () => {
  const handshakeState = join(stateDir, "cache-handshake");
  mkdirSync(handshakeState, { recursive: true });
  const fixed = doctor(["--json", "--fix", "--fix-owned"], { FAKE_CACHE: "noexec", FAKE_HANDSHAKE: "fail", FAKE_STATE_DIR: handshakeState });
  const report = /** @type {Report} */ (JSON.parse(fixed.stdout));
  assert.equal(report.checks.find((entry) => entry.id === "fix.cache")?.status, "ok");
  const handshake = report.checks.find((entry) => entry.id === "agent.handshake");
  assert.equal(handshake?.status, "ok");
  assert.match(String(handshake?.detail), /re-probed after the cache purge/);
});

await check("the agent handshake names its probe source and catches a digest mismatch", () => {
  const good = /** @type {Report} */ (JSON.parse(doctor(["--json"]).stdout));
  const ok = good.checks.find((entry) => entry.id === "agent.handshake");
  assert.equal(ok?.status, "ok");
  assert.match(String(ok?.detail), /probed: a fresh resident, pid 4242/, "the report states the probe source (WSL-313 acceptance)");
  const bad = /** @type {Report} */ (JSON.parse(doctor(["--json"], { FAKE_AGENT_DIGEST: "bad" }).stdout));
  const mismatch = bad.checks.find((entry) => entry.id === "agent.handshake");
  assert.equal(mismatch?.status, "fail");
  assert.match(String(mismatch?.detail), /MISMATCH/);
  assert.match(String(mismatch?.remedy), /sync:windows/);
});

await check("the live-resident merge names the probe source and keeps the fresh facts (WSL-313)", () => {
  /** The minimal healthy report shape the merge expects. @type {Report} */
  const report = {
    schemaVersion: 2,
    checks: [
      { id: "wsl.version", status: "ok", detail: "WSL version: 2.0.0" },
      { id: "agent.handshake", status: "ok", detail: "probed: a fresh resident, pid 4242, protocol 6, digest matches", distro: "ubuntu", blocksFirstCommand: false },
      { id: "runtime.scopes", status: "info", detail: "none" },
    ],
    summary: { ok: 1, info: 1, warn: 0, fail: 0, skipped: 0 },
  };
  /** A snapshot answering for a resident this process holds. @type {import("../lib/agent.js").AgentStatus} */
  const LIVE = { distro: "ubuntu", state: "ready", pid: 7000, lastError: "", deaths: 0, pending: 0 };
  assert.equal(mergeLiveResidentStatus(report, undefined), report, "no snapshot, no merge");
  assert.equal(mergeLiveResidentStatus(report, { ...LIVE, state: "idle", pid: undefined }), report, "a never-started singleton says nothing about the app's resident");
  const noHandshake = { ...report, checks: report.checks.filter((entry) => entry.id !== "agent.handshake") };
  assert.equal(mergeLiveResidentStatus(noHandshake, LIVE), noHandshake, "no handshake check, no merge");

  const healthy = mergeLiveResidentStatus(report, LIVE);
  const hand = healthy.checks.find((entry) => entry.id === "agent.handshake");
  assert.match(String(hand?.detail), /probed: the live resident \(pid 7000, state ready, deaths 0, pending 0\)/);
  assert.match(String(hand?.detail), /fresh-probe facts: probed: a fresh resident, pid 4242/, "the fresh probe's digest facts are kept");
  assert.equal(hand?.status, "ok", "no error, no verdict change");
  assert.equal(hand?.distro, "ubuntu", "the schema-2 shape fields ride through the merge");
  assert.equal(hand?.blocksFirstCommand, false, "the collector stamps `blocksFirstCommand` as \"this check fails\"; an unchanged verdict keeps its stamp");
  assert.equal(healthy.checks.find((entry) => entry.id === "wsl.version"), report.checks[0], "the other checks pass through");

  const wounded = mergeLiveResidentStatus(report, { ...LIVE, lastError: "agent handshake timed out after 30000ms", deaths: 2 });
  const warn = wounded.checks.find((entry) => entry.id === "agent.handshake");
  assert.equal(warn?.status, "warn", "a lastError on a running resident surfaces as warn");
  assert.match(String(warn?.detail), /deaths 2/);
  assert.match(String(warn?.detail), /lastError: agent handshake timed out/);
  assert.equal(wounded.summary.ok, 0, "the ok tally drops");
  assert.equal(wounded.summary.warn, 1, "the warn tally rises");
  assert.equal(report.summary.ok, 1, "the input report is not mutated");

  // The production shape of `dead`: every path into it clears the pid, so a
  // pid-only test used to skip exactly the resident that was down — and with
  // file operations failing closed behind it, the report read `ready`.
  /** @type {import("../lib/agent.js").AgentStatus} */
  const DOWN = { distro: "ubuntu", state: "dead", pid: undefined, lastError: "agent exited again (code=1); reviving in 2s, attempt 1/3", deaths: 1, pending: 0 };
  const down = mergeLiveResidentStatus(report, DOWN);
  const downHand = down.checks.find((entry) => entry.id === "agent.handshake");
  assert.equal(downHand?.status, "fail", "a dead live resident fails the check");
  assert.equal(downHand?.blocksFirstCommand, true, "a failing check blocks the first command, as the collector stamps it");
  assert.match(String(downHand?.detail), /probed: the live resident \(pid none, state dead, deaths 1, pending 0\)/);
  assert.equal(down.summary.fail, 1);

  // A resident that came back is diagnosed by what it is now: an accepted
  // handshake clears `lastError`, so a ready resident with no failure keeps
  // the fresh probe's verdict. (It used to warn on the crash it survived
  // until the app restarted.)
  const recovered = mergeLiveResidentStatus(report, { ...LIVE, deaths: 1 });
  assert.equal(recovered.checks.find((entry) => entry.id === "agent.handshake")?.status, "ok", "a recovered resident carries no unresolved failure");
  assert.match(String(recovered.checks.find((entry) => entry.id === "agent.handshake")?.detail), /deaths 1, pending 0\); fresh-probe facts:/);

  // The caller's note on why the resident is not on the native entry rides
  // along as evidence, without touching the verdict.
  const noted = mergeLiveResidentStatus(report, { ...LIVE, deaths: 1 }, { nativeNote: "the native agent failed to start" });
  const notedHand = noted.checks.find((entry) => entry.id === "agent.handshake");
  assert.equal(notedHand?.status, "ok");
  assert.match(String(notedHand?.detail), /; native agent: the native agent failed to start$/);

  // The verdict fields the collector derived from ITS checks are derived
  // again from the merged ones: a digest trusts them over the checks.
  /** A CLI-shaped report: every check stamped, the verdict fields derived. @type {import("../lib/doctor-live.js").DoctorReport} */
  const derived = {
    schemaVersion: 2,
    checks: [
      { id: "wsl.version", status: "ok", detail: "WSL version: 2.0.0" },
      { id: "agent.handshake", status: "ok", detail: "probed: a fresh resident, pid 4242, protocol 6, digest matches", distro: "ubuntu", blocksFirstCommand: false },
      { id: "runtime.scopes", status: "info", detail: "none" },
    ],
    summary: { ok: 2, info: 1, warn: 0, fail: 0, skipped: 0 },
    blockers: [],
    verdict: "ready",
    distroVerdicts: [{ name: "ubuntu", verdict: "ready", blockers: [] }],
  };
  const blocked = mergeLiveResidentStatus(derived, DOWN);
  assert.deepEqual(blocked.blockers, ["agent.handshake"], "the handshake failure reaches the blockers");
  assert.equal(blocked.verdict, "blocked", "and the verdict");
  assert.deepEqual(blocked.distroVerdicts, [{ name: "ubuntu", verdict: "blocked", blockers: ["agent.handshake"] }], "and the distro's own verdict");
  const unchanged = mergeLiveResidentStatus(derived, { ...LIVE, deaths: 1 });
  assert.deepEqual(unchanged.blockers, [], "an unchanged verdict leaves the derived fields as they were");
  assert.equal(unchanged.verdict, "ready");

  // A fresh probe that carries a remedy keeps it through the merge — the
  // digest-mismatch shape, merged instead of discarded.
  const withRemedy = {
    ...report,
    checks: [{ id: "agent.handshake", status: "fail", detail: "probed: a fresh resident, pid 4242, digest MISMATCH", remedy: "resync the runtime copy (pnpm run sync:windows), then restart the app" }, ...report.checks.filter((entry) => entry.id !== "agent.handshake")],
    summary: { ok: 0, info: 1, warn: 0, fail: 1 },
  };
  const mergedRemedy = mergeLiveResidentStatus(withRemedy, LIVE);
  assert.equal(mergedRemedy.checks.find((entry) => entry.id === "agent.handshake")?.remedy, "resync the runtime copy (pnpm run sync:windows), then restart the app", "the remedy survives the merge");

  // Degenerate shapes: a detail-less check and a summary without the key
  // the tally shift touches must not crash the merge.
  /** @type {import("../lib/doctor-live.js").DoctorReport} */
  const sparse = {
    schemaVersion: 1,
    checks: [{ id: "agent.handshake", status: "ok" }],
    summary: { ok: 1 },
  };
  const mergedSparse = mergeLiveResidentStatus(sparse, { ...LIVE, lastError: "transient", state: "ready" });
  assert.equal(mergedSparse.summary.warn, 1, "a missing tally key counts up from zero");
  assert.match(String(mergedSparse.checks[0]?.detail), /fresh-probe facts: $/, "a detail-less fresh check degrades to an empty tail");
});

await check("the doctor's native-failure note looks up the row's transport, not the default wsl.exe", async () => {
  clearNativeBackendCache();
  try {
    const custom = "C:\\custom\\wsl.exe";
    // The preparation fails through the custom transport the way the native
    // entry does; the reason lands under that transport's cache key. (#117
    // keyed the caches per transport; the doctor's fallback lookup lagged.)
    const prepared = await ensureNativeBackend({
      wslPath: custom,
      distro: "ze-doctor-key",
      source: "",
      readSource: async () => Buffer.from("x"),
      run: async () => "riscv64\n",
      copy: async () => { throw new Error("must not copy"); },
    });
    assert.equal(prepared, undefined);
    assert.match(doctorNativeNote("ze-doctor-key", custom) ?? "", /architecture "riscv64"/, "the note finds the failure under the row's own transport");
    assert.equal(doctorNativeNote("ze-doctor-key"), undefined, "the default transport's key stays clean: no cross-transport misattribution");
  } finally {
    clearNativeBackendCache();
  }
});

await check("the handshake retries a transport flake once, and only a transport flake", async () => {
  const handshakeState = join(stateDir, "handshake-retry");
  mkdirSync(handshakeState, { recursive: true });
  const wsl = join(bin, "fake-wsl.mjs");
  const shipped = join(ROOT, "agent", "wsl-agent.sh");
  const spawnLog = join(handshakeState, "handshake-spawns");
  const spawns = () => (existsSync(spawnLog) ? readFileSync(spawnLog, "utf8").split("\n").filter(Boolean).length : 0);
  const savedState = process.env.FAKE_STATE_DIR;
  const savedMode = process.env.FAKE_HANDSHAKE;
  // The `.mjs` transport seam is armed only by this flag (tests only).
  const savedSeam = process.env.DSH_WSL_DOCTOR_SEAM;
  process.env.DSH_WSL_DOCTOR_SEAM = "1";
  process.env.FAKE_STATE_DIR = handshakeState;
  const probe = (/** @type {number} */ helloMs) => probeHandshake("ubuntu", "/mnt/c/agent/wsl-agent.sh", wsl, shipped, { helloMs, settleMs: 20 });
  try {
    process.env.FAKE_HANDSHAKE = "flake-once";
    const recovered = await probe(2000);
    assert.equal(recovered.ok, true);
    assert.equal(recovered.digestMatches, true);
    assert.equal(spawns(), 2, "a transport flake is tried once more");
    assert.match(String(recovered.detail), /^the first attempt flaked \(agent exited before its HELLO \(Wsl\/Service\/WSAETIMEDOUT\)\); the retry answered$/);

    process.env.FAKE_HANDSHAKE = "garbage";
    rmSync(spawnLog, { force: true });
    const answered = await probe(2000);
    assert.equal(answered.ok, false);
    assert.equal(answered.flaked, false);
    assert.equal(spawns(), 1, "an agent that answers with the wrong first line is not retried");
    assert.match(String(answered.detail), /^unexpected first line: not a hello$/);

    process.env.FAKE_HANDSHAKE = "flake-always";
    rmSync(spawnLog, { force: true });
    const wedged = await probe(2000);
    assert.equal(wedged.ok, false);
    assert.equal(wedged.flaked, true);
    assert.equal(spawns(), 2, "one retry, not more");
    assert.match(String(wedged.detail), /\(tried twice\)$/);

    process.env.FAKE_HANDSHAKE = "hanging";
    rmSync(spawnLog, { force: true });
    const started = Date.now();
    const silent = await probe(1000);
    assert.equal(silent.ok, false);
    assert.equal(silent.flaked, true, "the HELLO deadline is transport-shaped");
    assert.equal(spawns(), 2);
    assert.match(String(silent.detail), /^no HELLO within 1 s \(tried twice\)$/);
    assert.ok(Date.now() - started >= 2000, "each attempt waits its full deadline");
  } finally {
    process.env.FAKE_STATE_DIR = savedState;
    if (savedMode === undefined) delete process.env.FAKE_HANDSHAKE;
    else process.env.FAKE_HANDSHAKE = savedMode;
    if (savedSeam === undefined) delete process.env.DSH_WSL_DOCTOR_SEAM;
    else process.env.DSH_WSL_DOCTOR_SEAM = savedSeam;
  }
});

await check("a doctor run records the retried handshake, and a wedged one still blocks", () => {
  const retriedState = join(stateDir, "handshake-retried");
  mkdirSync(retriedState, { recursive: true });
  const retried = /** @type {Report} */ (JSON.parse(doctor(["--json"], { FAKE_HANDSHAKE: "flake-once", FAKE_STATE_DIR: retriedState }).stdout));
  const recovered = retried.checks.find((entry) => entry.id === "agent.handshake");
  assert.equal(recovered?.status, "ok", "one flaked attempt does not block the distro");
  assert.match(String(recovered?.detail), /probed: a fresh resident, pid 4242, protocol 7, digest matches; the first attempt flaked \(.*\); the retry answered$/);
  assert.equal(retried.verdict, "ready");

  const wedgedState = join(stateDir, "handshake-wedged");
  mkdirSync(wedgedState, { recursive: true });
  const wedged = /** @type {Report} */ (JSON.parse(doctor(["--json"], { FAKE_HANDSHAKE: "flake-always", FAKE_STATE_DIR: wedgedState }).stdout));
  const blocked = wedged.checks.find((entry) => entry.id === "agent.handshake");
  assert.equal(blocked?.status, "fail");
  assert.match(String(blocked?.detail), /\(tried twice\)$/);
  assert.equal(wedged.verdict, "blocked");
  assert.deepEqual(wedged.blockers, ["agent.handshake"]);
  assert.equal(wedged.checks.find((entry) => entry.id === "functional.exec")?.status, "skipped", "both smoke legs still skip behind the blocker");
});

await check("one scope's pids stay its own in the stale-scope report", async () => {
  if (process.platform === "win32") skip("the check reads /proc/self/cgroup and spawns bash");
  // The report runs for real against a fake systemctl. Scope A's control
  // group is this test's own, where a process named like the agent runs;
  // scope B's is PID 1's, where none does. Before the fix B's line carried
  // A's pid: the variable was cleared for `alive` only.
  const fakeBin = join(stateDir, "systemctl-bin");
  mkdirSync(fakeBin, { recursive: true });
  const own = readFileSync("/proc/self/cgroup", "utf8").split("\n").find((line) => line.startsWith("0::"))?.slice(3) ?? "";
  const procs = `/sys/fs/cgroup${own}/cgroup.procs`;
  assert.equal(existsSync(procs), true, "this session's control group lists its processes");
  writeFileSync(join(fakeBin, "systemctl"), `#!/bin/sh
case "$*" in
"--user is-system-running") printf '%s\\n' "\${FAKE_MANAGER_STATE:-running}" ;;
"--user list-units"*) printf 'dsh-wsl-a.scope loaded active running\\ndsh-wsl-b.scope loaded active running\\n' ;;
"--user show"*) case "$*" in *dsh-wsl-a.scope*) printf '%s\\n' "$FAKE_CGROUP_A" ;; *) printf '/init.scope\\n' ;; esac ;;
*) exit 0 ;;
esac
`);
  chmodSync(join(fakeBin, "systemctl"), 0o755);
  const resident = spawn("bash", ["-c", "exec -a wsl-agent.sh sleep 60"], { stdio: "ignore" });
  try {
    const pid = /** @type {number} */ (resident.pid);
    for (let waited = 0; waited < 50; waited += 1) {
      if (existsSync(`/proc/${pid}/cmdline`) && readFileSync(`/proc/${pid}/cmdline`, "utf8").includes("wsl-agent.sh")) break;
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    assert.ok(readFileSync(`/proc/${pid}/cmdline`, "utf8").includes("wsl-agent.sh"), "the stand-in resident is named like the agent");
    const report = spawnSync("sh", ["-c", STALE_SCOPE_REPORT], {
      encoding: "utf8",
      env: { ...process.env, PATH: `${fakeBin}:${process.env.PATH ?? ""}`, FAKE_CGROUP_A: own },
    });
    assert.equal(report.status, 0, report.stderr);
    // Anything else in this control group that is named like the agent —
    // the shell that runs the suite, a parallel test's fake — counts for A.
    const [lineA, lineB] = report.stdout.trim().split("\n");
    assert.match(lineA ?? "", /^dsh-wsl-a\.scope active pids:/);
    const pids = /pids:([0-9 ]+)$/.exec(lineA ?? "")?.[1]?.trim().split(/\s+/).map(Number) ?? [];
    assert.ok(pids.includes(pid), `the stand-in resident (${pid}) is among A's pids ${JSON.stringify(pids)}`);
    assert.equal(lineB, "dsh-wsl-b.scope stale pids:none", "a scope with no agent reports none, not the previous scope's pids");
    // A degraded user manager (is-system-running exits 1) still lists units;
    // the report must run under it, not report `none`.
    const degraded = spawnSync("sh", ["-c", STALE_SCOPE_REPORT], {
      encoding: "utf8",
      env: { ...process.env, PATH: `${fakeBin}:${process.env.PATH ?? ""}`, FAKE_CGROUP_A: own, FAKE_MANAGER_STATE: "degraded" },
    });
    assert.match(degraded.stdout, /dsh-wsl-a\.scope active/, "a degraded manager's scopes are still reported");
    const stopped = spawnSync("sh", ["-c", STALE_SCOPE_REPORT], {
      encoding: "utf8",
      env: { ...process.env, PATH: `${fakeBin}:${process.env.PATH ?? ""}`, FAKE_CGROUP_A: own, FAKE_MANAGER_STATE: "stopped" },
    });
    assert.equal(stopped.stdout.trim(), "none", "no user manager means nothing to list");
    // The environment-wsl daemon is a live owner too: its cmdline names the
    // staged daemon under dsh-wsl/environment/.
    assert.match(STALE_SCOPE_REPORT, /dsh-wsl\/environment\//, "the liveness matcher knows the daemon");
    assert.match(sessionScopeSweepScript(), /dsh-wsl\/environment\//, "and so does the sweep");
  } finally {
    resident.kill();
  }
});
} finally {
  disposeDoctorFixture();
}

summary("doctor-agent");
