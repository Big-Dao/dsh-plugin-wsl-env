import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { reportWorkspaceChangesDiagnostic, resetWorkspaceChangesDiagnostics, workspaceChangesDiagnosticSnapshots } from "../lib/environment-wsl-core.js";

test("workspace-change diagnostics keep latest stage in memory and optional test file", () => {
  const dir = mkdtempSync(join(tmpdir(), "dsh-wc-diag-"));
  const previous = process.env.DSH_WSL_DIAGNOSTIC_FILE;
  process.env.DSH_WSL_DIAGNOSTIC_FILE = join(dir, "nested", "workspace-changes-status.json");
  try {
    resetWorkspaceChangesDiagnostics();
    reportWorkspaceChangesDiagnostic("s1", "turn-start-seen");
    reportWorkspaceChangesDiagnostic("s1", "baseline-failed", "remote snapshot: git add failed");
    reportWorkspaceChangesDiagnostic("s2", "record-appended", 2);
    const snapshots = workspaceChangesDiagnosticSnapshots();
    assert.deepEqual(snapshots.map((entry) => [entry.sessionId, entry.stage]), [["s1", "baseline-failed"], ["s2", "record-appended"]]);
    assert.equal(snapshots[0]?.error, "remote snapshot: git add failed");
    assert.equal(snapshots[1]?.entries, 2);
    const saved = JSON.parse(readFileSync(process.env.DSH_WSL_DIAGNOSTIC_FILE, "utf8"));
    assert.equal(saved.version, 1);
    assert.deepEqual(saved.sessions.map((/** @type {{ sessionId: string }} */ entry) => entry.sessionId), ["s1", "s2"]);
    resetWorkspaceChangesDiagnostics();
  } finally {
    if (previous === undefined) delete process.env.DSH_WSL_DIAGNOSTIC_FILE; else process.env.DSH_WSL_DIAGNOSTIC_FILE = previous;
    rmSync(dir, { recursive: true, force: true });
  }
});
