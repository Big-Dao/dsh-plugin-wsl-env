import test from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { workspaceMigrationPaths, writeMigrationJournal, readMigrationRequests } from "../lib/workspace-migration-state.js";
import { doctor, disposeDoctorFixture } from "./doctor-fixture.mjs";

test("migrate CLI lists the journal and queues retry", () => {
  const root = mkdtempSync(join(tmpdir(), "wsl-migrate-cli-"));
  try {
    const paths = workspaceMigrationPaths({ DSH_HOME: root }, root);
    /** @type {import("../lib/workspace-migration-state.js").WorkspaceMigrationJournal} */
    const journal = {
      version: 1, migrationVersion: 1, startedAt: "2026-12-24T00:00:00.000Z", entries: {
        "ws-1": { workspaceId: "ws-1", environmentId: "env-1", title: "project", before: [{ kind: "dir", path: "\\\\wsl.localhost\\Ubuntu\\home\\u\\p" }], state: "skipped", reason: "one directory only", updatedAt: "2026-12-24T00:00:00.000Z" },
      },
    };
    writeMigrationJournal(paths.state, journal);
    const list = spawnSync(process.execPath, ["scripts/migrate.mjs", "list"], { encoding: "utf8", env: { ...process.env, DSH_HOME: root } });
    assert.equal(list.status, 0);
    assert.match(list.stdout, /skipped\s+ws-1/u);
    const retry = spawnSync(process.execPath, ["scripts/migrate.mjs", "retry", "ws-1"], { encoding: "utf8", env: { ...process.env, DSH_HOME: root } });
    assert.equal(retry.status, 0);
    const queued = readMigrationRequests(paths.requests);
    assert.equal(queued.length, 1);
    const first = queued[0];
    assert.ok(first !== undefined);
    assert.equal(first.action, "retry");
    assert.equal(first.workspaceId, "ws-1");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("doctor reports the migration journal, treats rollback as ok, and localizes the check", () => {
  const root = mkdtempSync(join(tmpdir(), "wsl-migrate-doctor-"));
  const state = join(root, "data", "dsh-plugin-wsl-env", "workspace-migration.json");
  const migrationCheck = () => {
    const result = doctor(["--json"], { DSH_HOME: root });
    assert.equal(result.status, 0, result.stderr);
    const report = /** @type {{ checks?: Array<{ id: string, status?: string, detail?: string }> }} */ (JSON.parse(result.stdout));
    const found = report.checks?.find((entry) => entry.id === "config.migration");
    assert.ok(found !== undefined, "the doctor reports config.migration");
    return found;
  };
  try {
    assert.equal(migrationCheck().status, "info", "a missing journal is informational");
    mkdirSync(join(root, "data", "dsh-plugin-wsl-env"), { recursive: true });
    writeFileSync(state, "{not json");
    assert.equal(migrationCheck().status, "warn", "a corrupt journal warns");
    writeFileSync(state, JSON.stringify({ version: 0, migrationVersion: 0, startedAt: "x", entries: {} }));
    assert.equal(migrationCheck().status, "warn", "an old-version journal warns");
    writeFileSync(state, JSON.stringify({
      version: 1,
      migrationVersion: 1,
      startedAt: "2026-12-24T00:00:00.000Z",
      entries: {
        "ws-1": {
          workspaceId: "ws-1",
          environmentId: "env-1",
          title: "project",
          before: [{ kind: "dir", path: "\\\\wsl.localhost\\Ubuntu\\home\\u\\p" }],
          state: "skipped",
          reason: "one directory only",
          updatedAt: "2026-12-24T00:00:00.000Z",
        },
      },
    }));
    const skipped = migrationCheck();
    assert.equal(skipped.status, "warn", "a skipped entry warns");
    assert.match(skipped.detail ?? "", /skipped 1/u);
    assert.match(skipped.detail ?? "", /ws-1: one directory only/u);
    writeFileSync(state, JSON.stringify({
      version: 1,
      migrationVersion: 1,
      startedAt: "2026-12-24T00:00:00.000Z",
      entries: {
        "ws-1": {
          workspaceId: "ws-1",
          environmentId: "env-1",
          title: "project",
          before: [{ kind: "dir", path: "\\\\wsl.localhost\\Ubuntu\\home\\u\\p" }],
          state: "migrated",
          updatedAt: "2026-12-24T00:00:00.000Z",
        },
      },
    }));
    const migrated = migrationCheck();
    assert.equal(migrated.status, "ok", "a fully migrated journal is ok");
    assert.match(migrated.detail ?? "", /migrated 1/u);
    writeFileSync(state, JSON.stringify({
      version: 1,
      migrationVersion: 1,
      startedAt: "2026-12-24T00:00:00.000Z",
      entries: {
        "ws-1": {
          workspaceId: "ws-1",
          environmentId: "env-1",
          title: "project",
          before: [{ kind: "dir", path: "\\\\wsl.localhost\\Ubuntu\\home\\u\\p" }],
          state: "rolledBack",
          updatedAt: "2026-12-24T00:00:00.000Z",
        },
      },
    }));
    const rolledBack = migrationCheck();
    assert.equal(rolledBack.status, "ok", "an operator rollback alone stays ok");
    assert.match(rolledBack.detail ?? "", /rolled back 1/u);
    const zhRun = doctor(["--sections", "conf", "--locale", "zh"], { DSH_HOME: root });
    assert.equal(zhRun.status, 0, zhRun.stderr);
    assert.match(zhRun.stdout, /旧版 WSL 工作区升级/u);
    assert.match(zhRun.stdout, /已回滚 1/u);
    assert.doesNotMatch(zhRun.stdout, /Legacy WSL workspace upgrade/u);
    writeFileSync(state, JSON.stringify({
      version: 1,
      migrationVersion: 1,
      startedAt: "2026-12-24T00:00:00.000Z",
      entries: {
        "ws-1": {
          workspaceId: "ws-1",
          environmentId: "env-1",
          title: "project",
          before: [{ kind: "dir", path: "\\\\wsl.localhost\\Ubuntu\\home\\u\\p" }],
          after: [{ kind: "dir", path: "C:\\Users\\you\\.dsh\\data\\client-ui-exec-host\\workspaces\\abc\\project" }],
          state: "pending",
          reason: "could not verify the pending migration",
          updatedAt: "2026-12-24T00:00:00.000Z",
        },
      },
    }));
    const pending = migrationCheck();
    assert.equal(pending.status, "warn", "a pending entry warns");
    assert.match(pending.detail ?? "", /pending 1/u);
    assert.match(pending.detail ?? "", /ws-1: could not verify the pending migration/u);
  } finally {
    rmSync(root, { recursive: true, force: true });
    disposeDoctorFixture();
  }
});
