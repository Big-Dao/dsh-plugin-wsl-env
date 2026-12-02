/**
 * A second CLI-driving doctor test file, proving the fixture is reusable.
 *
 * `test/doctor-fixture.mjs` exists so a CLI case can move into its own file —
 * and therefore its own `node --test` worker — without dragging the other
 * ninety cases along. This file exists to keep that promise honest: if the
 * fixture ever regains a hidden dependency on `doctor.test.mjs`'s module
 * scope, importing it here fails loudly instead of silently in CI.
 *
 *   node test/doctor-fixture.test.mjs
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import { bin, disposeDoctorFixture, doctor, home, stateDir } from "./doctor-fixture.mjs";

/** @typedef {{ id: string, status: string, detail?: string }} FixtureCheck */
/** @typedef {{ schemaVersion: number, checks: FixtureCheck[] }} FixtureReport */

test.after(() => {
  disposeDoctorFixture();
});

test("the fixture hands the doctor working fakes on PATH", () => {
  // `-l -q` is the cheapest doctor dependency that proves all three pieces:
  // the fake wsl.exe runs, the scratch home is wired, and the state dir is
  // visible to the fake through FAKE_STATE_DIR.
  const listed = doctor(["ubuntu", "--json", "--quick"]);
  assert.equal(listed.status, 0, listed.stderr);
  const report = /** @type {FixtureReport} */ (JSON.parse(listed.stdout));
  assert.equal(report.schemaVersion, 2);
  assert.equal(report.checks.find((entry) => entry.id === "distro.reachable")?.status, "ok");
});

test("the scratch tree keeps home, state and bin apart", () => {
  // One fixture per test FILE (node --test gives each file its own process),
  // so the isolation that matters is that the three trees a case reasons
  // about — the fake PATH, the distro home, the fake's sticky state — are
  // distinct directories and never collapse into each other.
  const scopes = new Set([home, stateDir, bin]);
  assert.equal(scopes.size, 3, "home, stateDir and bin are distinct trees");
  for (const path of scopes) assert.match(path, /dsh-doctor-/u, `${path} lives under the scratch root`);
});
