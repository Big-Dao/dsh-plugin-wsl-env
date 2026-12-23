import test from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import {
  WORKSPACE_MIGRATION_VERSION,
  WORKSPACE_MIGRATION_STATE_VERSION,
  appendMigrationRequest,
  readMigrationJournal,
  readMigrationRequests,
  workspaceMigrationPaths,
  writeMigrationJournal,
} from "../lib/workspace-migration-state.js";

test("journal path is under DSH_HOME data and round-trips", () => {
  const root = mkdtempSync(join(tmpdir(), "wsl-migration-state-"));
  try {
    const paths = workspaceMigrationPaths({ DSH_HOME: root }, "/home/test");
    assert.equal(paths.state, join(root, "data", "dsh-plugin-wsl-env", "workspace-migration.json"));
    /** @type {import("../lib/workspace-migration-state.js").WorkspaceMigrationJournal} */
    const journal = {
      version: WORKSPACE_MIGRATION_STATE_VERSION,
      migrationVersion: WORKSPACE_MIGRATION_VERSION,
      startedAt: "2026-12-24T00:00:00.000Z",
      entries: {
        "ws-1": {
          workspaceId: "ws-1",
          environmentId: "env-1",
          title: "project",
          before: [{ kind: "dir", path: "\\\\wsl.localhost\\Ubuntu\\home\\u\\project" }],
          state: "migrated",
          updatedAt: "2026-12-24T00:00:00.000Z",
        },
      },
    };
    writeMigrationJournal(paths.state, journal);
    assert.deepEqual(readMigrationJournal(paths.state), journal);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("a malformed or old-version journal is ignored", () => {
  const root = mkdtempSync(join(tmpdir(), "wsl-migration-state-"));
  const paths = workspaceMigrationPaths({ DSH_HOME: root }, "/home/test");
  try {
    assert.equal(readMigrationJournal(paths.state), undefined);
    mkdirSync(dirname(paths.state), { recursive: true });
    writeFileSync(paths.state, JSON.stringify({ version: 0, migrationVersion: 0, startedAt: "x", entries: {} }));
    assert.equal(readMigrationJournal(paths.state), undefined);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("requests replace the same action/workspace and read back", () => {
  const root = mkdtempSync(join(tmpdir(), "wsl-migration-state-"));
  const paths = workspaceMigrationPaths({ DSH_HOME: root }, "/home/test");
  try {
    appendMigrationRequest(paths.requests, { action: "retry", workspaceId: "ws-1", requestedAt: "2026-12-24T00:00:00.000Z" });
    appendMigrationRequest(paths.requests, { action: "rollback", workspaceId: "ws-1", requestedAt: "2026-12-24T00:01:00.000Z" });
    appendMigrationRequest(paths.requests, { action: "retry", workspaceId: "ws-1", requestedAt: "2026-12-24T00:02:00.000Z" });
    assert.deepEqual(readMigrationRequests(paths.requests), [
      { action: "rollback", workspaceId: "ws-1", requestedAt: "2026-12-24T00:01:00.000Z" },
      { action: "retry", workspaceId: "ws-1", requestedAt: "2026-12-24T00:02:00.000Z" },
    ]);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
