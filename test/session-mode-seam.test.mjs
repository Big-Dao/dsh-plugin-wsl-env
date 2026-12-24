import test from "node:test";
import assert from "node:assert/strict";
import { mergeSessionModeSeam } from "../lib/doctor-live.js";
import {
  publishSessionModeSeam,
  sessionModeSeam,
} from "../lib/session-mode-seam.js";
import { SessionModesService } from "../lib/session-modes.js";

/**
 * @typedef {{ id: string, status: string, title?: string, detail?: string, remedy?: string }} SeamCheck
 * @typedef {{ checks: SeamCheck[], summary: Record<string, number> }} SeamReport
 */

/** @returns {SeamReport} */
const report = () => ({ checks: [], summary: {} });

/**
 * @param {SeamReport} merged - the report whose appended check to read.
 * @returns {SeamCheck} the appended seam check.
 */
const lastCheck = (merged) => {
  const check = merged.checks.at(-1);
  if (check === undefined) throw new Error("the report has no appended seam check");
  return check;
};

test("seam state is published and merged as a doctor check", () => {
  publishSessionModeSeam("active", "wrapped", "presetForObservation");
  assert.deepEqual(sessionModeSeam(), {
    state: "active", method: "presetForObservation", reason: "wrapped", at: sessionModeSeam().at,
  });
  const merged = mergeSessionModeSeam(report());
  const check = lastCheck(merged);
  assert.equal(check.id, "session.mode-seam");
  assert.equal(check.status, "ok");
  assert.equal(merged.summary.ok, 1);
});

test("inactive and unknown seams are reported without blocking", () => {
  publishSessionModeSeam("inactive", "the host exposes no resolution seam");
  const inactive = mergeSessionModeSeam(report());
  const inactiveCheck = lastCheck(inactive);
  assert.equal(inactiveCheck.status, "warn");
  assert.match(inactiveCheck.remedy ?? "", /update/i);

  publishSessionModeSeam("unknown", "not mounted");
  const unknown = mergeSessionModeSeam(report());
  const unknownCheck = lastCheck(unknown);
  assert.equal(unknownCheck.status, "info");
  assert.equal(unknownCheck.remedy, undefined);
});

test("the session-modes service exposes the current seam state", () => {
  publishSessionModeSeam("active", "wrapped", "presetForObservation");
  const service = new SessionModesService(
    /** @type {any} */ ({ get: () => undefined }),
    { repairLegacySessions: true },
    { auditPath: "/unused/session-modes.json" },
  );
  assert.deepEqual(service.repairSeam(), { state: "active", reason: "wrapped" });

  publishSessionModeSeam("inactive", "the host exposes no resolution seam");
  assert.deepEqual(service.repairSeam(), { state: "inactive", reason: "the host exposes no resolution seam" });
});
