/**
 * Integration coverage for the one-shot Layer A → Layer B migration against
 * the real 0.4 `WorkspaceRegistry`, its storage-domain composition, and the
 * real journal/rollback code. The storage medium is an in-memory KV backend
 * seeded with the version-3 domain records, so the test exercises the real
 * registry's `environments.setResources` validation and record writes rather
 * than a fake registry shape.
 */
import test from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Context } from "@deepseek-ai/cordis";
import Storage from "@deepseek-ai/dsh-storage";
import { DomainFacility } from "@deepseek-ai/dsh-storage-domain";
import WorkspaceRegistry from "@deepseek-ai/dsh-workspace";
import { rollbackWorkspaceMigration, runWorkspaceMigration } from "../lib/workspace-migration-core.js";
import { readMigrationJournal, workspaceMigrationPaths, writeMigrationJournal } from "../lib/workspace-migration-state.js";

const UNC = "\\\\wsl.localhost\\Ubuntu\\home\\u\\project";

/**
 * In-memory storage backend with a `kv` facet, mirroring the real backend
 * contract closely enough for the domain facility: unit version stamping,
 * whole-unit loads, record/global writes, and closed-unit rejection.
 * @param {any} pool - media and version maps shared across backends.
 * @returns {any} the backend.
 */
function memoryBackend(pool) {
  const openUnits = new Set();
  let closed = false;
  return {
    kv: {
      open: async (/** @type {any} */ descriptor) => {
        if (closed) throw new Error("memory backend is closed");
        if (openUnits.has(descriptor.name)) throw new Error(`memory unit '${descriptor.name}' is already open`);
        const stamped = pool.versions.get(descriptor.name);
        if (stamped === undefined) pool.versions.set(descriptor.name, descriptor.version);
        else if (stamped !== descriptor.version) throw new Error(`memory unit '${descriptor.name}' version mismatch`);
        if (!pool.media.has(descriptor.name)) pool.media.set(descriptor.name, { tables: new Map(), global: null });
        const medium = pool.media.get(descriptor.name);
        openUnits.add(descriptor.name);
        let unitClosed = false;
        const assertOpen = () => { if (unitClosed) throw new Error("memory unit is closed"); };
        return {
          loadAll: async () => {
            assertOpen();
            /** @type {Record<string, Record<string, unknown>>} */
            const tables = {};
            for (const table of descriptor.tables) tables[table] = Object.fromEntries(medium.tables.get(table) ?? []);
            return { tables, global: medium.global };
          },
          putRecord: async (/** @type {string} */ table, /** @type {string} */ key, /** @type {unknown} */ value) => {
            assertOpen();
            let records = medium.tables.get(table);
            if (records === undefined) { records = new Map(); medium.tables.set(table, records); }
            records.set(key, value);
          },
          deleteRecord: async (/** @type {string} */ table, /** @type {string} */ key) => {
            assertOpen();
            medium.tables.get(table)?.delete(key);
          },
          deleteRecords: async (/** @type {string} */ table, /** @type {string[]} */ keys) => {
            assertOpen();
            for (const key of keys) medium.tables.get(table)?.delete(key);
          },
          setGlobal: async (/** @type {unknown} */ value) => {
            assertOpen();
            medium.global = value;
          },
          close: async () => { unitClosed = true; openUnits.delete(descriptor.name); },
        };
      },
    },
    close: async () => { closed = true; openUnits.clear(); },
  };
}

/**
 * Seed a version-3 workspace domain with one environment per workspace.
 * @param {Array<{ workspaceId: string, environmentId: string, resources: string[], title?: string, sessionIds?: string[] }>} workspaces - records to seed.
 * @returns {any} the storage pool.
 */
function seededPool(workspaces) {
  /** @type {any} */
  const pool = { media: new Map(), versions: new Map() };
  pool.versions.set("workspace", 3);
  /** @type {Map<string, unknown>} */
  const workspaceRows = new Map();
  /** @type {Map<string, unknown>} */
  const environmentRows = new Map();
  for (const workspace of workspaces) {
    workspaceRows.set(workspace.workspaceId, {
      title: workspace.title ?? "legacy-project",
      defaultEnvironmentId: workspace.environmentId,
      sessionIds: workspace.sessionIds ?? [],
      createdAt: "2026-12-24T00:00:00.000Z",
      updatedAt: "2026-12-24T00:00:00.000Z",
    });
    environmentRows.set(workspace.environmentId, {
      resources: workspace.resources.map((path) => ({ kind: "dir", path })),
      createdAt: "2026-12-24T00:00:00.000Z",
      updatedAt: "2026-12-24T00:00:00.000Z",
    });
  }
  pool.media.set("workspace", {
    tables: new Map([
      ["workspaces", workspaceRows],
      ["environments", environmentRows],
    ]),
    global: {
      initialized: true,
      workspaceIds: workspaces.map((workspace) => workspace.workspaceId),
      archivedSessionIds: [],
      pinnedSessionIds: [],
    },
  });
  return pool;
}

/**
 * Boot the real storage/domain/registry stack over a seeded pool.
 * @param {any} pool - seeded storage pool.
 * @param {Array<{ id: string, cwd?: string }>} headers - the session headers the fake persistence reports.
 * @returns {Promise<{ registry: any, close: () => Promise<void> }>} the registry and cleanup.
 */
async function boot(pool, headers) {
  const ctx = new Context();
  await ctx.plugin(Storage);
  const backend = memoryBackend(pool);
  /** @type {any} */ (ctx).storage.backend.register("memory", backend);
  const facility = new DomainFacility(ctx, { backend: "memory", routes: {} });
  /** @type {any} */ (ctx).storage.mount("domain", facility);
  ctx.provide("storageDomain", facility);
  ctx.provide("sessionPersistence", /** @type {any} */ ({
    list: async () => headers.map((header) => ({
      header: { version: 1, id: header.id, createdAt: 0, isSeeded: false, ...(header.cwd === undefined ? {} : { cwd: header.cwd }) },
      revision: `rev-${header.id}`,
    })),
    open: () => { throw new Error("event bodies must not be opened"); },
    stat: () => { throw new Error("per-session stat must not be needed"); },
  }));
  await ctx.plugin(WorkspaceRegistry, {});
  return {
    registry: /** @type {any} */ (ctx).workspaceRegistry,
    close: async () => {
      await facility.closeAll();
      await backend.close();
      await /** @type {any} */ (ctx).dispose?.();
    },
  };
}

test("the real WorkspaceRegistry writes migration resources and restores rollback resources", async () => {
  const root = mkdtempSync(join(tmpdir(), "wsl-migration-registry-"));
  try {
    const store = join(root, "store");
    const localProject = join(root, "local-project");
    const localPlaceholder = join(root, "local-placeholder");
    mkdirSync(localProject, { recursive: true });
    mkdirSync(localPlaceholder, { recursive: true });
    const pool = seededPool([
      { workspaceId: "ws-1", environmentId: "env-1", resources: [UNC], title: "legacy-project", sessionIds: ["s-1"] },
      { workspaceId: "ws-2", environmentId: "env-2", resources: [localPlaceholder], title: "migrated-local", sessionIds: [] },
    ]);
    const { registry, close } = await boot(pool, [{ id: "s-1", cwd: UNC }]);
    try {
      assert.deepEqual(registry.list().map((/** @type {any} */ workspace) => String(workspace.id)), ["ws-1", "ws-2"]);
      const initial = registry.environments.get(/** @type {any} */ ("env-1"));
      assert.deepEqual(initial.resources, [{ kind: "dir", path: UNC }]);

      const paths = workspaceMigrationPaths({ DSH_HOME: root }, root);
      // ws-2 is already journaled as migrated from a local directory; it lets
      // the rollback assertion use a path the real registry can resolve on
      // every CI host (the UNC restore is covered by the fake-registry core
      // tests because a non-Windows `fs.realpath` cannot resolve `\\wsl...`).
      writeMigrationJournal(paths.state, {
        version: 1,
        migrationVersion: 1,
        startedAt: "2026-12-24T00:00:00.000Z",
        entries: {
          "ws-2": {
            workspaceId: "ws-2",
            environmentId: "env-2",
            title: "migrated-local",
            before: [{ kind: "dir", path: realpathSync.native(localProject) }],
            after: [{ kind: "dir", path: realpathSync.native(localPlaceholder) }],
            state: "migrated",
            updatedAt: "2026-12-24T00:00:00.000Z",
          },
        },
      });
      const runtime = {
        workspaceRegistry: registry,
        execHosts: { list: () => [{ handle: "wsl-Ubuntu" }] },
        execHostOption: {},
      };
      /** @type {import("../lib/workspace-migration-core.js").WorkspaceMigrationConfig} */
      const config = { autoMigrate: true, defaultMode: "b", remoteWorkspaceStore: store };
      const now = () => new Date("2026-12-24T01:00:00.000Z");
      const result = await runWorkspaceMigration(runtime, config, { paths, now });
      assert.deepEqual(result.migrated, ["ws-1"]);
      const journal = readMigrationJournal(paths.state);
      assert.ok(journal);
      const entry = journal.entries["ws-1"];
      assert.ok(entry);
      assert.equal(entry.state, "migrated");
      assert.deepEqual(entry.before, [{ kind: "dir", path: UNC }]);
      assert.equal(entry.host, "wsl-Ubuntu");
      assert.equal(entry.remoteCwd, "/home/u/project");
      assert.ok(entry.after !== undefined);
      const after = registry.environments.get(/** @type {any} */ ("env-1"));
      assert.deepEqual(after.resources, [{ kind: "dir", path: realpathSync.native(entry.after[0]?.path ?? "") }], "the real registry stores the placeholder resource");
      const listed = registry.list().map((/** @type {any} */ workspace) => ({
        id: String(workspace.id),
        title: workspace.title,
        sessionIds: workspace.sessionIds.map(String),
      }));
      assert.deepEqual(listed, [
        { id: "ws-1", title: "legacy-project", sessionIds: ["s-1"] },
        { id: "ws-2", title: "migrated-local", sessionIds: [] },
      ], "ids, titles, session ownership and order survive");

      assert.equal(await rollbackWorkspaceMigration(runtime, "ws-2", { paths, now }), true);
      const restored = registry.environments.get(/** @type {any} */ ("env-2"));
      assert.deepEqual(restored.resources, [{ kind: "dir", path: realpathSync.native(localProject) }], "rollback restores the workspace's default environment resources");
      assert.equal(readMigrationJournal(paths.state)?.entries["ws-2"]?.state, "rolledBack");
    } finally {
      await close();
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
