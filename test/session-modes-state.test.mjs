import test from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import {
  SESSION_MODE_CONVERSION_VERSION,
  readSessionModeConversions,
  recordSessionModeConversion,
  sessionModeConversionPath,
  writeSessionModeConversions,
} from "../lib/session-modes-state.js";

test("the audit path is under DSH_HOME data and an empty journal is created on write", () => {
  const root = mkdtempSync(join(tmpdir(), "session-modes-state-"));
  try {
    const path = sessionModeConversionPath({ DSH_HOME: root }, "/home/test");
    assert.equal(path, join(root, "data", "dsh-plugin-wsl-env", "session-mode-conversions.json"));
    writeSessionModeConversions(path, { version: SESSION_MODE_CONVERSION_VERSION, entries: {} });
    assert.deepEqual(readSessionModeConversions(path), { version: SESSION_MODE_CONVERSION_VERSION, entries: {} });
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("record replaces a failed attempt with a successful conversion", () => {
  const root = mkdtempSync(join(tmpdir(), "session-modes-state-"));
  try {
    const path = sessionModeConversionPath({ DSH_HOME: root }, "/home/test");
    recordSessionModeConversion(path, {
      sessionId: "s1", fromPreset: "standard", toPreset: "wsl", mode: "wsl-a",
      state: "failed", reason: "busy", updatedAt: "2026-12-24T00:00:00.000Z",
    });
    recordSessionModeConversion(path, {
      sessionId: "s1", fromPreset: "standard", toPreset: "wsl", mode: "wsl-a",
      state: "converted", updatedAt: "2026-12-24T00:00:01.000Z",
    });
    const journal = readSessionModeConversions(path);
    assert.ok(journal !== undefined, "the recorded journal exists");
    const entry = journal.entries.s1;
    assert.ok(entry !== undefined, "the session has an audit entry");
    assert.equal(entry.state, "converted");
    assert.equal(entry.fromPreset, "standard");
    assert.equal(entry.updatedAt, "2026-12-24T00:00:01.000Z");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("malformed or old-version files are ignored", () => {
  const root = mkdtempSync(join(tmpdir(), "session-modes-state-"));
  try {
    const path = sessionModeConversionPath({ DSH_HOME: root }, "/home/test");
    assert.equal(readSessionModeConversions(path), undefined);
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, JSON.stringify({ version: 0, entries: {} }));
    assert.equal(readSessionModeConversions(path), undefined);
    writeFileSync(path, "not json");
    assert.equal(readSessionModeConversions(path), undefined);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
