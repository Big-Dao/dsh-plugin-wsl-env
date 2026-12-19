/**
 * Doctor CLI tests: the composed probe batches and the --probe-timeout deadline.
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
 *   node test/doctor-batch.test.mjs
 */

import { createImmediateChecks } from "./check-harness.mjs";
import assert from "node:assert/strict";
import { readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { composeBatch, composeSystemdBatch, parseBatchFacts } from "../scripts/doctor.mjs";
import { doctor, stateDir, disposeDoctorFixture } from "./doctor-fixture.mjs";

/** @typedef {{ id: string, status: string, detail?: string, remedy?: string, distro?: string, blocksFirstCommand?: boolean }} Check */
/** @typedef {{ schemaVersion: number, checks: Check[], summary: Record<string, number>, verdict?: string, blockers?: string[], distroVerdicts?: Array<{ name: string, verdict: string, blockers: string[] }>, config?: Record<string, string | string[]>, scope?: { sections: string[], quick: boolean } }} Report */

const { check, summary } = createImmediateChecks();

try {
await check("the composed batches carry exactly the groups they are asked for", () => {
  const bare = composeBatch({ sandbox: false, session: false, conf: false, net: false, host: false, agent: false });
  assert.match(bare, /DSHBATCH=ok/u);
  assert.match(bare, /SH=/u);
  assert.match(bare, /FAMILY=/u);
  assert.match(bare, /DF=/u);
  assert.match(bare, /DATE=/u);
  assert.match(bare, /CONF_B64=/u);
  assert.doesNotMatch(bare, /BWRAP=|BWTEST=|SOCK_B64=|USERNS=|USERNS_CLONE=|USERNS_APPARMOR=/u, "sandbox facts must not ride a run without the sandbox group");
  assert.doesNotMatch(bare, /PID1=|SYSTEMD_RUN=/u, "session facts must not ride a run without the session group");
  assert.doesNotMatch(bare, /BINFMT=|RESOLV=|DNS=|DNS_GITHUB=|DNS_NODE=|TOOLS_B64=|ARCH=|CACHE_B64=|HOMEEXEC=/u);
  const full = composeBatch({ sandbox: true, session: true, conf: true, net: true, host: true, agent: true });
  for (const key of ["BWRAP=", "BWTEST=", "USERNS=", "USERNS_CLONE=", "USERNS_APPARMOR=", "SOCK_B64=", "PID1=", "SYSTEMD_RUN=", "BINFMT=", "RESOLV=", "DNS=", "DNS_GITHUB=", "DNS_NODE=", "TOOLS_B64=", "ARCH=", "CACHE_B64=", "HOMEEXEC="]) {
    assert.match(full, new RegExp(key.replace(/[$]/gu, "\\$"), "u"), `${key} missing from the full batch`);
  }
  // getent rides its own timeout so a dead resolver cannot hold the batch.
  assert.match(full, /timeout 5 getent hosts/u);
  // The names the first run needs resolve in the same spawn as the probe name,
  // each on its own timeout, and only once the probe name answered: a dead
  // resolver pays one timeout, not three. The third name is the host the
  // managed Node release is downloaded from — not the npm registry, which the
  // style gate keeps out of runtime and doctor code.
  assert.match(full, /getent hosts github\.com/u);
  assert.match(full, /getent hosts nodejs\.org/u);
  assert.doesNotMatch(full, /registry\.npmjs\.org/u, "the doctor never names the npm registry");
  assert.equal((full.match(/timeout 5 getent hosts/gu) ?? []).length, 3, "each name rides its own timeout");
  assert.ok(full.indexOf("getent hosts github.com") > full.indexOf("if [ -n \"$d\" ]; then"), "the first-run probes sit inside the guard the probe name opens");
  const systemdBatch = composeSystemdBatch({ sandbox: false, session: true, conf: false, net: false, host: false, agent: true }, "/mnt/c/agent/wsl-agent.sh");
  assert.match(systemdBatch, /timeout 10 systemctl --user is-system-running/u);
  assert.match(systemdBatch, /timeout 10 loginctl show-user/u);
  assert.match(systemdBatch, /SCOPES_B64=/u);
  assert.match(systemdBatch, /AGENT_READ=/u);
  // No readability probe without a path; no systemd legs without the section.
  assert.doesNotMatch(composeSystemdBatch({ sandbox: false, session: false, conf: false, net: false, host: false, agent: true }, ""), /AGENT_READ=/u);
  assert.doesNotMatch(composeSystemdBatch({ sandbox: false, session: false, conf: false, net: false, host: false, agent: true }, "/x"), /USER=|LINGER=|SCOPES_B64=/u);
});

await check("parseBatchFacts decodes the base64 keys and ignores everything else", () => {
  const payload = Buffer.from("R /run/user/1000\nU /run/user/1000/bus\n", "utf8").toString("base64");
  const facts = parseBatchFacts(["DSHBATCH=ok", "SH=/bin/bash", "SOCK_B64=" + payload, "this line has no equals", "=empty-key", "", "CONF_B64=" + Buffer.from("[boot]\nsystemd=true\n", "utf8").toString("base64")].join("\n"));
  assert.equal(facts.DSHBATCH, "ok");
  assert.equal(facts.SH, "/bin/bash");
  assert.equal(facts.SOCK_B64, "R /run/user/1000\nU /run/user/1000/bus\n");
  assert.equal(facts.CONF_B64, "[boot]\nsystemd=true\n");
  assert.equal(facts["this line has no equals"], undefined);
  assert.equal(facts[""], undefined);
});

await check("the per-distro reads go out as one batch, not one spawn per fact", async () => {
  const spawnsFile = join(stateDir, "sh-c-spawns");
  rmSync(spawnsFile, { force: true }); // the counter accumulates across the suite's runs; this check counts its own
  const quick = /** @type {Report} */ (JSON.parse(doctor(["--json", "--quick"]).stdout));
  assert.equal(quick.checks.find((entry) => entry.id === "distro.reachable")?.status, "ok");
  const spawns = readFileSync(spawnsFile, "utf8").trim().split("\n").filter((line) => line.length > 0);
  const batches = spawns.filter((line) => line.includes("DSHBATCH=ok") || line.includes("DSHBATCHB=ok"));
  assert.equal(batches.length, 2, "a quick run pays exactly two batch spawns");
  // The pure-read batch carries the always-on facts that used to be one spawn
  // each; the quick profile excludes `net`, so resolv.conf rides the full run.
  assert.ok(batches.some((line) => line.includes("df -Pm /") && line.includes("/etc/wsl.conf")), "df and the conf read must share one spawn");
  assert.ok(spawns.length <= 5, `a quick run keeps its in-distro spawns small, saw ${spawns.length}`);
  rmSync(spawnsFile, { force: true });
  const full = /** @type {Report} */ (JSON.parse(doctor(["--json"]).stdout));
  assert.equal(full.checks.find((entry) => entry.id === "distro.reachable")?.status, "ok");
  const fullSpawns = readFileSync(spawnsFile, "utf8").trim().split("\n").filter((line) => line.length > 0);
  assert.ok(fullSpawns.length <= 10, `a full run keeps its in-distro spawns small, saw ${fullSpawns.length}`);
  const fullBatch = fullSpawns.find((line) => line.includes("DSHBATCH=ok")) ?? "";
  assert.ok(fullBatch.includes("/etc/resolv.conf") && fullBatch.includes("uname -m") && fullBatch.includes("CACHE_B64"), "the full batch carries the net and agent facts too");
});

await check("--probe-timeout bounds a hung batch instead of the shared deadline", async () => {
  const started = Date.now();
  const hung = doctor(["--json", "--quick", "--probe-timeout", "1500"], { FAKE_BATCH_HANG: "yes" });
  const elapsed = Date.now() - started;
  const report = /** @type {Report} */ (JSON.parse(hung.stdout));
  const reachable = report.checks.find((entry) => entry.id === "distro.reachable");
  assert.equal(reachable?.status, "unknown", "a batch killed by the probe deadline is a transport flake, not a config verdict");
  assert.match(String(reachable?.detail), /transport flake/u);
  // One attempt (1.5 s) + settle (2 s) + retry (1.5 s) — well under the 60 s
  // default; the run must have bounded itself, not waited it out.
  assert.ok(elapsed < 20_000, `the hung probe settled in ${elapsed} ms`);
});

await check("--probe-timeout refuses a value that is not a positive integer", () => {
  for (const value of ["abc", "0", "-5", "1.5", ""]) {
    const bad = doctor(["--json", "--probe-timeout", value]);
    assert.notEqual(bad.status, 0, `--probe-timeout ${JSON.stringify(value)} must be refused`);
    assert.match(bad.stderr, /--probe-timeout/u);
  }
  assert.equal(doctor(["--json", "--quick", "--probe-timeout", "1500"]).status, 0);
});
} finally {
  disposeDoctorFixture();
}

summary("doctor-batch");
