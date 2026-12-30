import test from "node:test";
import assert from "node:assert/strict";
import {
  WSL_EXEC_HOST_PRESET,
  classifySessionMode,
  classifyWorkspaceMode,
  isBPlaceholderPath,
  isModeMismatch,
  targetPresetId,
  workspaceMigrationState,
} from "../lib/session-mode-policy.js";

const UNC = "\\\\wsl.localhost\\Ubuntu\\home\\you\\proj";
const B = "C:\\Users\\you\\.dsh\\data\\client-ui-exec-host\\workspaces\\0123456789abcdef\\project";
const WIN = "C:\\Users\\you\\proj";
const ACCESS = {
  windowsWorkspaces: [],
  wslWindowsWorkspaces: [],
  wslPresetId: "wsl",
  wslExecHostPresetId: "wsl-exec-host",
  hostPresetId: "standard",
};

test("B placeholder detection covers only the official store", () => {
  assert.equal(isBPlaceholderPath(B), true);
  assert.equal(isBPlaceholderPath("C:\\Users\\you\\.dsh\\remote-workspaces\\0123456789abcdef\\project"), false);
  assert.equal(isBPlaceholderPath(UNC), false);
  assert.equal(isBPlaceholderPath(WIN), false);
});

test("legacy host sessions on WSL and B paths get the right repair target", () => {
  assert.deepEqual(classifySessionMode({ cwd: UNC, currentPreset: "standard", access: ACCESS }), {
    type: "legacy-wsl-a", repairNeeded: true, repairTarget: "wsl-a",
  });
  assert.deepEqual(classifySessionMode({ cwd: B, currentPreset: "standard", access: ACCESS }), {
    type: "legacy-wsl-b", repairNeeded: true, repairTarget: "wsl-b",
  });
  assert.deepEqual(classifySessionMode({ cwd: UNC, currentPreset: "wsl", access: ACCESS }), {
    type: "wsl-a", repairNeeded: false,
  });
  assert.deepEqual(classifySessionMode({ cwd: B, currentPreset: "wsl-exec-host", access: ACCESS }), {
    type: "wsl-b", repairNeeded: false,
  });
});

test("explicit A/B on the wrong cwd is invalid and is not mistaken for a valid mode", () => {
  assert.deepEqual(classifySessionMode({ cwd: UNC, currentPreset: "wsl-exec-host", access: ACCESS }), {
    type: "invalid", repairNeeded: true, repairTarget: "wsl-a",
  });
  assert.deepEqual(classifySessionMode({ cwd: B, currentPreset: "wsl", access: ACCESS }), {
    type: "invalid", repairNeeded: true, repairTarget: "wsl-b",
  });
  assert.deepEqual(classifySessionMode({ cwd: WIN, currentPreset: "wsl", access: ACCESS }), {
    type: "invalid", repairNeeded: true, repairTarget: "host",
  });
});

test("access exceptions keep their deliberate modes and targets", () => {
  const windowsAccess = { ...ACCESS, windowsWorkspaces: [UNC] };
  assert.deepEqual(classifySessionMode({ cwd: UNC, currentPreset: "standard", access: windowsAccess }), {
    type: "windows-access", repairNeeded: false,
  });
  assert.deepEqual(classifySessionMode({ cwd: UNC, currentPreset: "wsl", access: windowsAccess }), {
    type: "wsl-a", repairNeeded: false,
  });
  assert.deepEqual(classifySessionMode({ cwd: UNC, currentPreset: "wsl-exec-host", access: windowsAccess }), {
    type: "invalid", repairNeeded: true, repairTarget: "host",
  });
  const wslConsent = { ...ACCESS, wslWindowsWorkspaces: [WIN] };
  assert.deepEqual(classifySessionMode({ cwd: WIN, currentPreset: "wsl", access: wslConsent }), {
    type: "wsl-on-windows", repairNeeded: false,
  });
  assert.deepEqual(classifySessionMode({ cwd: WIN, currentPreset: "standard", access: wslConsent }), {
    type: "windows", repairNeeded: false,
  });
  assert.deepEqual(classifySessionMode({ cwd: WIN, currentPreset: "wsl-exec-host", access: wslConsent }), {
    type: "invalid", repairNeeded: true, repairTarget: "wsl-a",
  });
});

test("custom presets and unknown cwd are left alone", () => {
  assert.deepEqual(classifySessionMode({ cwd: UNC, currentPreset: "my-preset", access: ACCESS }), {
    type: "other", repairNeeded: false,
  });
  assert.deepEqual(classifySessionMode({ cwd: "relative/path", currentPreset: "standard", access: ACCESS }), {
    type: "unknown", repairNeeded: false,
  });
  assert.deepEqual(classifySessionMode({ cwd: UNC, currentPreset: undefined, access: ACCESS }), {
    type: "unknown", repairNeeded: false,
  });
});

test("workspace modes carry multi-directory, access, and bundle tags", () => {
  assert.deepEqual(classifyWorkspaceMode([UNC], ACCESS, true), { mode: "wsl-a", tags: [] });
  assert.deepEqual(classifyWorkspaceMode([B], ACCESS, false), {
    mode: "wsl-b", tags: ["bundle-unavailable"],
  });
  assert.deepEqual(classifyWorkspaceMode([UNC, B], ACCESS, true), {
    mode: "mixed", tags: ["multi-directory"],
  });
  const access = { ...ACCESS, windowsWorkspaces: [UNC], wslWindowsWorkspaces: [WIN] };
  assert.deepEqual(classifyWorkspaceMode([UNC], access, true), {
    mode: "wsl-a", tags: ["windows-access"],
  });
  assert.deepEqual(classifyWorkspaceMode([WIN], access, true), {
    mode: "windows", tags: ["wsl-on-windows"],
  });
});

test("migration defaults and A/B mismatch are deterministic", () => {
  assert.equal(workspaceMigrationState("wsl-b", undefined), "not-needed");
  assert.equal(workspaceMigrationState("wsl-a", undefined), "no-record");
  assert.equal(workspaceMigrationState("windows", undefined), "not-applicable");
  assert.equal(workspaceMigrationState("wsl-a", "skipped"), "skipped");
  assert.equal(isModeMismatch("wsl-a", "wsl-b"), true);
  assert.equal(isModeMismatch("wsl-b", "wsl-a"), true);
  assert.equal(isModeMismatch("wsl-a", "wsl-a"), false);
  assert.equal(isModeMismatch("windows-access", "wsl-a"), false);
});

test("targetPresetId maps A/B/host to the configured ids", () => {
  assert.equal(targetPresetId("wsl-a", ACCESS), "wsl");
  assert.equal(targetPresetId("wsl-b", ACCESS), WSL_EXEC_HOST_PRESET);
  assert.equal(targetPresetId("host", ACCESS), "standard");
});

test("chat and minimal classify as other without repair even when default matches", () => {
  for (const preset of ["chat", "minimal"]) {
    const access = { ...ACCESS, hostPresetId: preset, hostPresetIds: [preset] };
    assert.deepEqual(classifySessionMode({ cwd: UNC, currentPreset: preset, access }), {
      type: "other", repairNeeded: false,
    });
    assert.deepEqual(classifySessionMode({ cwd: B, currentPreset: preset, access }), {
      type: "other", repairNeeded: false,
    });
  }
});
