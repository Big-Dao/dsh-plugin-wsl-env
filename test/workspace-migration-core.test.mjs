import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runWorkspaceMigration, rollbackWorkspaceMigration } from "../lib/workspace-migration-core.js";
import { readMigrationJournal, workspaceMigrationPaths, writeMigrationJournal } from "../lib/workspace-migration-state.js";

const UNC = "\\\\wsl.localhost\\Ubuntu\\home\\u\\project";

/** @typedef {{ kind: "dir", path: string }} Resource */
/** @typedef {{ id: string, resources: readonly Resource[] }} SetResourcesCall */

/**
 * @param {string} root
 * @returns {{
 *   calls: Array<SetResourcesCall>,
 *   store: string,
 *   runtime: import("../lib/workspace-migration-core.js").WorkspaceMigrationRuntime,
 *   paths: import("../lib/workspace-migration-state.js").WorkspaceMigrationPaths,
 * }}
 */
function fixture(root) {
  /** @type {Array<SetResourcesCall>} */
  const calls = [];
  const registry = /** @type {import("../lib/workspace-migration-core.js").WorkspaceMigrationRuntime["workspaceRegistry"]} */ ({
    list: () => /** @type {any} */ ([{ id: "ws-1", title: "project", defaultEnvironmentId: "env-1" }]),
    environments: {
      get: (id) => /** @type {any} */ (id === "env-1" ? { resources: [{ kind: "dir", path: UNC }] } : undefined),
      setResources: async (id, resources) => {
        calls.push({ id, resources });
        return /** @type {any} */ ({ resources });
      },
    },
  });
  const store = join(root, "store");
  return {
    calls,
    store,
    runtime: {
      workspaceRegistry: registry,
      execHosts: { list: () => [{ handle: "wsl-Ubuntu" }] },
      execHostOption: {},
    },
    paths: workspaceMigrationPaths({ DSH_HOME: root }, root),
  };
}

test("migrates a one-directory A workspace once and records the journal", async () => {
  const root = mkdtempSync(join(tmpdir(), "wsl-migration-core-"));
  try {
    const f = fixture(root);
    /** @type {import("../lib/workspace-migration-core.js").WorkspaceMigrationConfig} */
    const config = { autoMigrate: true, defaultMode: "b", remoteWorkspaceStore: f.store };
    const now = () => new Date("2026-12-24T00:00:00.000Z");
    const first = await runWorkspaceMigration(f.runtime, config, { paths: f.paths, now });
    assert.deepEqual(first.migrated, ["ws-1"]);
    assert.equal(f.calls.length, 1);
    const call = f.calls[0];
    assert.ok(call);
    const resource = call.resources[0];
    assert.ok(resource);
    assert.match(resource.path, /client-ui-exec-host|store/u);
    const journal = readMigrationJournal(f.paths.state);
    assert.ok(journal);
    const entry = journal.entries["ws-1"];
    assert.ok(entry);
    assert.equal(entry.state, "migrated");
    assert.ok(journal.completedAt !== undefined);
    await runWorkspaceMigration(f.runtime, config, { paths: f.paths, now });
    assert.equal(f.calls.length, 1, "a completed journal is not re-run");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("autoMigrate false, defaultMode a and a missing official bundle do nothing", async () => {
  /** @type {Array<[import("../lib/workspace-migration-core.js").WorkspaceMigrationConfig, "missing-official" | undefined]>} */
  const cases = [
    [{ autoMigrate: false, defaultMode: "b", remoteWorkspaceStore: "/tmp/s" }, undefined],
    [{ autoMigrate: true, defaultMode: "a", remoteWorkspaceStore: "/tmp/s" }, undefined],
    [{ autoMigrate: true, defaultMode: "b", remoteWorkspaceStore: "/tmp/s" }, "missing-official"],
  ];
  for (const [config, runtime] of cases) {
    const root = mkdtempSync(join(tmpdir(), "wsl-migration-core-"));
    try {
      const f = fixture(root);
      if (runtime === "missing-official") /** @type {any} */ (f.runtime).execHostOption = undefined;
      const result = await runWorkspaceMigration(f.runtime, config, { paths: f.paths, now: () => new Date(0) });
      assert.equal(result.migrated.length, 0);
      assert.equal(f.calls.length, 0);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  }
});

test("a failed workspace is isolated and rollback restores the original resource", async () => {
  const root = mkdtempSync(join(tmpdir(), "wsl-migration-core-"));
  try {
    const f = fixture(root);
    f.runtime.workspaceRegistry.environments.setResources = async () => { throw new Error("disk full"); };
    /** @type {import("../lib/workspace-migration-core.js").WorkspaceMigrationConfig} */
    const config = { autoMigrate: true, defaultMode: "b", remoteWorkspaceStore: f.store };
    const result = await runWorkspaceMigration(f.runtime, config, { paths: f.paths, now: () => new Date(0) });
    assert.deepEqual(result.failed, ["ws-1"]);
    const journal = readMigrationJournal(f.paths.state);
    assert.ok(journal);
    const entry = journal.entries["ws-1"];
    assert.ok(entry);
    assert.equal(entry.state, "failed");
    f.runtime.workspaceRegistry.environments.setResources = async (id, resources) => /** @type {any} */ ({ id, resources });
    assert.equal(await rollbackWorkspaceMigration(f.runtime, "ws-1", { paths: f.paths, now: () => new Date(0) }), false);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("ordinary Windows workspaces are notApplicable while a WSL-related multi-directory one is skipped", async () => {
  const root = mkdtempSync(join(tmpdir(), "wsl-migration-core-"));
  try {
    const f = fixture(root);
    /** @type {any} */ (f.runtime).workspaceRegistry.list = () => [
      { id: "ws-1", title: "project", defaultEnvironmentId: "env-1" },
      { id: "ws-2", title: "local", defaultEnvironmentId: "env-2" },
      { id: "ws-3", title: "multi", defaultEnvironmentId: "env-3" },
    ];
    /** @type {any} */ (f.runtime).workspaceRegistry.environments.get = (/** @type {string} */ id) =>
      id === "env-1"
        ? { resources: [{ kind: "dir", path: UNC }] }
        : id === "env-2"
          ? { resources: [{ kind: "dir", path: "C:\\work" }] }
          : { resources: [{ kind: "dir", path: UNC }, { kind: "dir", path: "C:\\work" }] };
    /** @type {import("../lib/workspace-migration-core.js").WorkspaceMigrationConfig} */
    const config = { autoMigrate: true, defaultMode: "b", remoteWorkspaceStore: f.store };
    const result = await runWorkspaceMigration(f.runtime, config, { paths: f.paths, now: () => new Date(0) });
    assert.deepEqual(result.migrated, ["ws-1"]);
    assert.deepEqual(result.skipped, ["ws-3"]);
    assert.equal(f.calls.length, 1);
    const journal = readMigrationJournal(f.paths.state);
    assert.ok(journal);
    assert.equal(journal.entries["ws-2"], undefined, "an ordinary Windows workspace is not journaled");
    const skipped = journal.entries["ws-3"];
    assert.ok(skipped);
    assert.equal(skipped.state, "skipped");
    assert.match(String(skipped.reason), /one directory/u);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("the pending entry is persisted before setResources and a failed write keeps the rollback basis", async () => {
  const root = mkdtempSync(join(tmpdir(), "wsl-migration-core-"));
  try {
    const f = fixture(root);
    /** @type {import("../lib/workspace-migration-state.js").WorkspaceMigrationEntry | undefined} */
    let pendingAtWrite;
    f.runtime.workspaceRegistry.environments.setResources = async () => {
      pendingAtWrite = readMigrationJournal(f.paths.state)?.entries["ws-1"];
      throw new Error("disk full");
    };
    /** @type {import("../lib/workspace-migration-core.js").WorkspaceMigrationConfig} */
    const config = { autoMigrate: true, defaultMode: "b", remoteWorkspaceStore: f.store };
    const result = await runWorkspaceMigration(f.runtime, config, { paths: f.paths, now: () => new Date(0) });
    assert.deepEqual(result.failed, ["ws-1"]);
    assert.ok(pendingAtWrite !== undefined, "setResources saw a persisted entry");
    assert.equal(pendingAtWrite.state, "pending");
    assert.equal(pendingAtWrite.environmentId, "env-1");
    assert.equal(pendingAtWrite.host, "wsl-Ubuntu");
    assert.equal(pendingAtWrite.remoteCwd, "/home/u/project");
    assert.deepEqual(pendingAtWrite.before, [{ kind: "dir", path: UNC }]);
    assert.equal(pendingAtWrite.after?.length, 1);
    assert.match(pendingAtWrite.after?.[0]?.path ?? "", /store/u);
    const journal = readMigrationJournal(f.paths.state);
    assert.ok(journal);
    const failed = journal.entries["ws-1"];
    assert.ok(failed);
    assert.equal(failed.state, "failed");
    assert.match(String(failed.reason), /disk full/u);
    assert.deepEqual(failed.before, [{ kind: "dir", path: UNC }], "the original resources survive for retry and rollback");
    assert.deepEqual(failed.after, pendingAtWrite.after);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("startup restores a migrated workspace if its placeholder marker disappeared", async () => {
  const root = mkdtempSync(join(tmpdir(), "wsl-migration-missing-marker-"));
  try {
    const f = fixture(root);
    const placeholder = join(f.store, "missing-marker", "project");
    mkdirSync(placeholder, { recursive: true });
    /** @type {import("../lib/workspace-migration-state.js").WorkspaceMigrationResource[]} */
    const after = [{ kind: "dir", path: placeholder }];
    writeMigrationJournal(f.paths.state, {
      version: 1,
      migrationVersion: 1,
      startedAt: "2026-12-24T00:00:00.000Z",
      entries: {
        "ws-1": {
          workspaceId: "ws-1",
          environmentId: "env-1",
          title: "project",
          before: [{ kind: "dir", path: UNC }],
          after,
          host: "wsl-Ubuntu",
          remoteCwd: "/home/u/project",
          state: "migrated",
          updatedAt: "2026-12-24T00:00:00.000Z",
        },
      },
    });
    /** @type {any} */ (f.runtime).workspaceRegistry.environments.get = () => ({ resources: after });
    /** @type {import("../lib/workspace-migration-core.js").WorkspaceMigrationConfig} */
    const config = { autoMigrate: true, defaultMode: "b", remoteWorkspaceStore: f.store };
    await runWorkspaceMigration(f.runtime, config, { paths: f.paths, now: () => new Date("2026-12-24T01:00:00.000Z") });
    assert.equal(f.calls.length, 1, "a placeholder with no usable marker is restored to the original UNC");
    assert.deepEqual(f.calls[0]?.resources, [{ kind: "dir", path: UNC }]);
    const journal = readMigrationJournal(f.paths.state);
    assert.equal(journal?.entries["ws-1"]?.state, "rolledBack");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("startup reconciles a pending entry whose workspace already reached its placeholder", async () => {
  const root = mkdtempSync(join(tmpdir(), "wsl-migration-core-"));
  try {
    const f = fixture(root);
    const placeholder = join(f.store, "pending-placeholder", "project");
    mkdirSync(placeholder, { recursive: true });
    /** @type {import("../lib/workspace-migration-state.js").WorkspaceMigrationResource[]} */
    const after = [{ kind: "dir", path: placeholder }];
    writeMigrationJournal(f.paths.state, {
      version: 1,
      migrationVersion: 1,
      startedAt: "2026-12-24T00:00:00.000Z",
      entries: {
        "ws-1": {
          workspaceId: "ws-1",
          environmentId: "env-1",
          title: "project",
          before: [{ kind: "dir", path: UNC }],
          after,
          host: "wsl-Ubuntu",
          remoteCwd: "/home/u/project",
          state: "pending",
          updatedAt: "2026-12-24T00:00:00.000Z",
        },
      },
    });
    /** @type {any} */ (f.runtime).workspaceRegistry.environments.get = () => ({ resources: after });
    /** @type {import("../lib/workspace-migration-core.js").WorkspaceMigrationConfig} */
    const config = { autoMigrate: true, defaultMode: "b", remoteWorkspaceStore: f.store };
    await runWorkspaceMigration(f.runtime, config, { paths: f.paths, now: () => new Date("2026-12-24T01:00:00.000Z") });
    assert.equal(f.calls.length, 0, "the workspace write is not repeated");
    const journal = readMigrationJournal(f.paths.state);
    assert.ok(journal);
    const entry = journal.entries["ws-1"];
    assert.ok(entry);
    assert.equal(entry.state, "migrated", "a completed workspace write is promoted, never downgraded to skipped");
    assert.deepEqual(entry.before, [{ kind: "dir", path: UNC }], "the rollback basis is preserved");
    assert.equal(journal.completedAt, "2026-12-24T01:00:00.000Z");
    assert.equal(await rollbackWorkspaceMigration(f.runtime, "ws-1", { paths: f.paths, now: () => new Date(0) }), true);
    assert.equal(f.calls.length, 1);
    assert.deepEqual(f.calls[0]?.resources, [{ kind: "dir", path: UNC }]);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("a pending entry whose write never landed becomes failed with its before preserved", async () => {
  const root = mkdtempSync(join(tmpdir(), "wsl-migration-core-"));
  try {
    const f = fixture(root);
    writeMigrationJournal(f.paths.state, {
      version: 1,
      migrationVersion: 1,
      startedAt: "2026-12-24T00:00:00.000Z",
      entries: {
        "ws-1": {
          workspaceId: "ws-1",
          environmentId: "env-1",
          title: "project",
          before: [{ kind: "dir", path: UNC }],
          after: [{ kind: "dir", path: join(f.store, "placeholder", "project") }],
          host: "wsl-Ubuntu",
          remoteCwd: "/home/u/project",
          state: "pending",
          updatedAt: "2026-12-24T00:00:00.000Z",
        },
      },
    });
    /** @type {import("../lib/workspace-migration-core.js").WorkspaceMigrationConfig} */
    const config = { autoMigrate: true, defaultMode: "b", remoteWorkspaceStore: f.store };
    await runWorkspaceMigration(f.runtime, config, { paths: f.paths, now: () => new Date("2026-12-24T01:00:00.000Z") });
    const journal = readMigrationJournal(f.paths.state);
    assert.ok(journal);
    const entry = journal.entries["ws-1"];
    assert.ok(entry);
    assert.equal(entry.state, "failed");
    assert.match(String(entry.reason), /interrupted before the workspace was changed/u);
    assert.deepEqual(entry.before, [{ kind: "dir", path: UNC }]);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("an unresolved pending entry withholds completedAt until the next start resolves it", async () => {
  const root = mkdtempSync(join(tmpdir(), "wsl-migration-core-"));
  try {
    const f = fixture(root);
    writeMigrationJournal(f.paths.state, {
      version: 1,
      migrationVersion: 1,
      startedAt: "2026-12-24T00:00:00.000Z",
      entries: {
        "ws-1": {
          workspaceId: "ws-1",
          environmentId: "env-1",
          title: "project",
          before: [{ kind: "dir", path: UNC }],
          after: [{ kind: "dir", path: join(f.store, "placeholder", "project") }],
          host: "wsl-Ubuntu",
          remoteCwd: "/home/u/project",
          state: "pending",
          updatedAt: "2026-12-24T00:00:00.000Z",
        },
      },
    });
    /** @type {any} */ (f.runtime).workspaceRegistry.list = () => [];
    const realGet = f.runtime.workspaceRegistry.environments.get;
    /** @type {any} */ (f.runtime).workspaceRegistry.environments.get = () => { throw new Error("environment store offline"); };
    /** @type {import("../lib/workspace-migration-core.js").WorkspaceMigrationConfig} */
    const config = { autoMigrate: true, defaultMode: "b", remoteWorkspaceStore: f.store };
    await runWorkspaceMigration(f.runtime, config, { paths: f.paths, now: () => new Date("2026-12-24T01:00:00.000Z") });
    const unresolved = readMigrationJournal(f.paths.state);
    assert.ok(unresolved);
    assert.equal(unresolved.completedAt, undefined, "completedAt is not written while pending is unresolved");
    const pending = unresolved.entries["ws-1"];
    assert.ok(pending);
    assert.equal(pending.state, "pending");
    assert.match(String(pending.reason), /could not verify the pending migration: environment store offline/u);
    /** @type {any} */ (f.runtime).workspaceRegistry.environments.get = realGet;
    /** @type {any} */ (f.runtime).workspaceRegistry.environments.get = () => ({ resources: [{ kind: "dir", path: join(f.store, "placeholder", "project") }] });
    await runWorkspaceMigration(f.runtime, config, { paths: f.paths, now: () => new Date("2026-12-24T02:00:00.000Z") });
    const resolved = readMigrationJournal(f.paths.state);
    assert.ok(resolved);
    assert.equal(resolved.entries["ws-1"]?.state, "migrated");
    assert.equal(resolved.completedAt, "2026-12-24T02:00:00.000Z");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("stale skipped entries for ordinary Windows workspaces are pruned without touching migrated entries", async () => {
  const root = mkdtempSync(join(tmpdir(), "wsl-migration-core-"));
  try {
    const f = fixture(root);
    writeMigrationJournal(f.paths.state, {
      version: 1,
      migrationVersion: 1,
      startedAt: "2026-12-24T00:00:00.000Z",
      completedAt: "2026-12-24T00:01:00.000Z",
      entries: {
        "local": {
          workspaceId: "local",
          environmentId: "env-2",
          title: "local",
          before: [{ kind: "dir", path: "C:\\work" }],
          state: "skipped",
          reason: "not a WSL UNC directory",
          updatedAt: "2026-12-24T00:00:00.000Z",
        },
        "ws-1": {
          workspaceId: "ws-1",
          environmentId: "env-1",
          title: "project",
          before: [{ kind: "dir", path: UNC }],
          after: [{ kind: "dir", path: join(f.store, "placeholder", "project") }],
          state: "migrated",
          updatedAt: "2026-12-24T00:00:00.000Z",
        },
      },
    });
    /** @type {import("../lib/workspace-migration-core.js").WorkspaceMigrationConfig} */
    const config = { autoMigrate: true, defaultMode: "b", remoteWorkspaceStore: f.store };
    await runWorkspaceMigration(f.runtime, config, { paths: f.paths, now: () => new Date(0) });
    const journal = readMigrationJournal(f.paths.state);
    assert.ok(journal);
    assert.equal(journal.entries["local"], undefined, "the stale Windows-only skip is removed");
    assert.equal(journal.entries["ws-1"]?.state, "migrated", "a migrated entry keeps its rollback basis");
    assert.equal(journal.completedAt, "2026-12-24T00:01:00.000Z");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("rollback restores a migrated workspace and records rolledBack", async () => {
  const root = mkdtempSync(join(tmpdir(), "wsl-migration-core-"));
  try {
    const f = fixture(root);
    /** @type {import("../lib/workspace-migration-core.js").WorkspaceMigrationConfig} */
    const config = { autoMigrate: true, defaultMode: "b", remoteWorkspaceStore: f.store };
    const result = await runWorkspaceMigration(f.runtime, config, { paths: f.paths, now: () => new Date(0) });
    assert.deepEqual(result.migrated, ["ws-1"]);
    assert.equal(await rollbackWorkspaceMigration(f.runtime, "ws-1", { paths: f.paths, now: () => new Date(0) }), true);
    assert.equal(f.calls.length, 2);
    const restored = f.calls[1];
    assert.ok(restored);
    assert.deepEqual(restored.resources, [{ kind: "dir", path: UNC }]);
    const journal = readMigrationJournal(f.paths.state);
    assert.ok(journal);
    const entry = journal.entries["ws-1"];
    assert.ok(entry);
    assert.equal(entry.state, "rolledBack");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("force reruns never downgrade a migrated workspace already on its placeholder", async () => {
  /** @type {Array<[string, import("../lib/workspace-migration-core.js").WorkspaceMigrationOptions]>} */
  const variants = [
    ["only", { only: ["ws-1"] }],
    ["all", {}],
  ];
  for (const [label, options] of variants) {
    const root = mkdtempSync(join(tmpdir(), "wsl-migration-core-"));
    try {
      const f = fixture(root);
      /** @type {import("../lib/workspace-migration-core.js").WorkspaceMigrationConfig} */
      const config = { autoMigrate: true, defaultMode: "b", remoteWorkspaceStore: f.store };
      const now = () => new Date("2026-12-24T00:00:00.000Z");
      const initial = await runWorkspaceMigration(f.runtime, config, { paths: f.paths, now });
      assert.deepEqual(initial.migrated, ["ws-1"], `${label}: initial migration`);
      const call = f.calls[0];
      assert.ok(call);
      const placeholder = call.resources[0];
      assert.ok(placeholder);
      /** @type {any} */ (f.runtime).workspaceRegistry.environments.get = () => ({ resources: [placeholder] });
      const rerun = await runWorkspaceMigration(f.runtime, config, { paths: f.paths, now, ...options, force: true });
      assert.equal(rerun.migrated.length, 0, `${label}: nothing migrates again`);
      assert.deepEqual(rerun.skipped, [], `${label}: the preserved workspace is not reported as skipped`);
      assert.equal(f.calls.length, 1, `${label}: no second resource write`);
      const journal = readMigrationJournal(f.paths.state);
      assert.ok(journal);
      const entry = journal.entries["ws-1"];
      assert.ok(entry);
      assert.equal(entry.state, "migrated", `${label}: journal keeps the migrated state`);
      assert.deepEqual(entry.before, [{ kind: "dir", path: UNC }], `${label}: the original UNC before is preserved`);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  }
});

test("force reruns never overwrite a migrated workspace whose directory is back on UNC", async () => {
  const root = mkdtempSync(join(tmpdir(), "wsl-migration-core-"));
  try {
    const f = fixture(root);
    /** @type {import("../lib/workspace-migration-core.js").WorkspaceMigrationConfig} */
    const config = { autoMigrate: true, defaultMode: "b", remoteWorkspaceStore: f.store };
    const now = () => new Date("2026-12-24T00:00:00.000Z");
    const initial = await runWorkspaceMigration(f.runtime, config, { paths: f.paths, now });
    assert.deepEqual(initial.migrated, ["ws-1"]);
    const rerun = await runWorkspaceMigration(f.runtime, config, { paths: f.paths, now, force: true });
    assert.equal(rerun.migrated.length, 0, "a migrated workspace is not migrated again");
    assert.deepEqual(rerun.skipped, [], "it is not reported as skipped either");
    assert.equal(f.calls.length, 1, "no second resource write");
    const journal = readMigrationJournal(f.paths.state);
    assert.ok(journal);
    const entry = journal.entries["ws-1"];
    assert.ok(entry);
    assert.equal(entry.state, "migrated");
    assert.deepEqual(entry.before, [{ kind: "dir", path: UNC }]);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("a rolled-back entry survives a skipped force rerun and may migrate again", async () => {
  const root = mkdtempSync(join(tmpdir(), "wsl-migration-core-"));
  try {
    const f = fixture(root);
    /** @type {import("../lib/workspace-migration-core.js").WorkspaceMigrationConfig} */
    const config = { autoMigrate: true, defaultMode: "b", remoteWorkspaceStore: f.store };
    const now = () => new Date("2026-12-24T00:00:00.000Z");
    await runWorkspaceMigration(f.runtime, config, { paths: f.paths, now });
    assert.equal(await rollbackWorkspaceMigration(f.runtime, "ws-1", { paths: f.paths, now }), true);
    f.runtime.execHosts.list = () => [];
    const skippedRun = await runWorkspaceMigration(f.runtime, config, { paths: f.paths, now, force: true });
    assert.deepEqual(skippedRun.skipped, [], "the rolled-back entry is not downgraded to skipped");
    assert.equal(f.calls.length, 2, "no resource write while the host is missing");
    const journal = readMigrationJournal(f.paths.state);
    assert.ok(journal);
    const rolledBack = journal.entries["ws-1"];
    assert.ok(rolledBack);
    assert.equal(rolledBack.state, "rolledBack");
    assert.deepEqual(rolledBack.before, [{ kind: "dir", path: UNC }]);
    f.runtime.execHosts.list = () => [{ handle: "wsl-Ubuntu" }];
    const again = await runWorkspaceMigration(f.runtime, config, { paths: f.paths, now, force: true });
    assert.deepEqual(again.migrated, ["ws-1"], "a rolled-back workspace may migrate again");
    assert.equal(f.calls.length, 3);
    const relisted = readMigrationJournal(f.paths.state);
    assert.ok(relisted);
    const migrated = relisted.entries["ws-1"];
    assert.ok(migrated);
    assert.equal(migrated.state, "migrated");
    assert.deepEqual(migrated.before, [{ kind: "dir", path: UNC }]);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
