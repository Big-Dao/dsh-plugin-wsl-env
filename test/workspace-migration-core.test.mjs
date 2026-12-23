import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runWorkspaceMigration, rollbackWorkspaceMigration } from "../lib/workspace-migration-core.js";
import { readMigrationJournal, workspaceMigrationPaths } from "../lib/workspace-migration-state.js";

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

test("a non-WSL workspace is recorded as skipped without being rewritten", async () => {
  const root = mkdtempSync(join(tmpdir(), "wsl-migration-core-"));
  try {
    const f = fixture(root);
    /** @type {any} */ (f.runtime).workspaceRegistry.list = () => [
      { id: "ws-1", title: "project", defaultEnvironmentId: "env-1" },
      { id: "ws-2", title: "local", defaultEnvironmentId: "env-2" },
    ];
    /** @type {any} */ (f.runtime).workspaceRegistry.environments.get = (/** @type {string} */ id) =>
      id === "env-1" ? { resources: [{ kind: "dir", path: UNC }] } : { resources: [{ kind: "dir", path: "C:\\work" }] };
    /** @type {import("../lib/workspace-migration-core.js").WorkspaceMigrationConfig} */
    const config = { autoMigrate: true, defaultMode: "b", remoteWorkspaceStore: f.store };
    const result = await runWorkspaceMigration(f.runtime, config, { paths: f.paths, now: () => new Date(0) });
    assert.deepEqual(result.migrated, ["ws-1"]);
    assert.deepEqual(result.skipped, ["ws-2"]);
    assert.equal(f.calls.length, 1);
    const journal = readMigrationJournal(f.paths.state);
    assert.ok(journal);
    const skipped = journal.entries["ws-2"];
    assert.ok(skipped);
    assert.equal(skipped.state, "skipped");
    assert.match(String(skipped.reason), /WSL UNC/u);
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
