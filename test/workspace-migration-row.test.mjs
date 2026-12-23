import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { apply, WorkspaceMigrationService } from "../lib/workspace-migration.js";
import {
  readMigrationJournal, readMigrationRequests, workspaceMigrationPaths,
  writeMigrationJournal, writeMigrationRequests,
} from "../lib/workspace-migration-state.js";

const UNC = "\\\\wsl.localhost\\Ubuntu\\home\\u\\project";

/**
 * A stand-in cordis context over the services the row injects.
 * @param {Record<string, unknown>} services - the services `ctx.get` answers.
 * @param {{ effect?: boolean }} [options] - invoke the effect callback, or keep the no-op default.
 * @returns {any} the minimal context.
 */
const fakeCtx = (services, options = {}) => ({
  get: (/** @type {string} */ name) => services[name],
  on: () => () => {},
  effect: (/** @type {() => () => void} */ callback) => (options.effect === true ? callback() : () => {}),
  provide: () => {},
});

/**
 * The workspace registry fixture: one UNC workspace.
 * @param {string} id - the workspace id.
 * @returns {any} the registry.
 */
const registry = (id) => ({
  list: () => [{ id, title: "project", defaultEnvironmentId: "env-1" }],
  environments: {
    get: () => ({ resources: [{ kind: "dir", path: UNC }] }),
    setResources: async (/** @type {unknown} */ _environmentId, /** @type {unknown} */ resources) => ({ resources }),
  },
});

test("the service runs once, writes the journal and consumes queued retry", async () => {
  const root = mkdtempSync(join(tmpdir(), "wsl-migration-row-"));
  try {
    const store = join(root, "store");
    const services = {
      workspaceRegistry: registry("ws-1"),
      execHosts: { list: () => [{ handle: "wsl-Ubuntu" }] },
      execHostOption: {},
    };
    const ctx = fakeCtx(services);
    const paths = workspaceMigrationPaths({ DSH_HOME: root }, root);
    const service = new WorkspaceMigrationService(ctx, {
      autoMigrate: true, defaultMode: "b", remoteWorkspaceStore: store,
    }, { paths, now: () => new Date("2026-12-24T00:00:00.000Z") });
    await service.start();
    const journal = service.status().journal;
    assert.ok(journal);
    assert.equal(journal.entries["ws-1"]?.state, "migrated");
    const stored = readMigrationJournal(paths.state);
    assert.ok(stored);
    assert.equal(stored.entries["ws-1"]?.state, "migrated");
    await service.rollback("ws-1");
    assert.equal(service.status().journal?.entries["ws-1"]?.state, "rolledBack");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("start consumes a queued retry request and clears the queue", async () => {
  const root = mkdtempSync(join(tmpdir(), "wsl-migration-row-"));
  try {
    const store = join(root, "store");
    const paths = workspaceMigrationPaths({ DSH_HOME: root }, root);
    writeMigrationJournal(paths.state, {
      version: 1,
      migrationVersion: 1,
      startedAt: "2026-12-23T00:00:00.000Z",
      entries: {
        "ws-1": {
          workspaceId: "ws-1",
          environmentId: "env-1",
          title: "project",
          before: [{ kind: "dir", path: UNC }],
          state: "failed",
          reason: "earlier failure",
          updatedAt: "2026-12-23T00:00:00.000Z",
        },
      },
    });
    writeMigrationRequests(paths.requests, [
      { action: "retry", workspaceId: "ws-1", requestedAt: "2026-12-23T00:00:00.000Z" },
    ]);
    const ctx = fakeCtx({
      workspaceRegistry: registry("ws-1"),
      execHosts: { list: () => [{ handle: "wsl-Ubuntu" }] },
      execHostOption: {},
    });
    const service = new WorkspaceMigrationService(ctx, {
      autoMigrate: true, defaultMode: "b", remoteWorkspaceStore: store,
    }, { paths, now: () => new Date("2026-12-24T00:00:00.000Z") });
    await service.start();
    assert.equal(service.status().journal?.entries["ws-1"]?.state, "migrated");
    assert.deepEqual(readMigrationRequests(paths.requests), []);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("start consumes a queued rollback request and clears the queue", async () => {
  const root = mkdtempSync(join(tmpdir(), "wsl-migration-row-"));
  try {
    const store = join(root, "store");
    const paths = workspaceMigrationPaths({ DSH_HOME: root }, root);
    writeMigrationJournal(paths.state, {
      version: 1,
      migrationVersion: 1,
      startedAt: "2026-12-23T00:00:00.000Z",
      completedAt: "2026-12-23T00:00:00.000Z",
      entries: {
        "ws-1": {
          workspaceId: "ws-1",
          environmentId: "env-1",
          title: "project",
          before: [{ kind: "dir", path: UNC }],
          after: [{ kind: "dir", path: join(store, "placeholder") }],
          state: "migrated",
          updatedAt: "2026-12-23T00:00:00.000Z",
        },
      },
    });
    writeMigrationRequests(paths.requests, [
      { action: "rollback", workspaceId: "ws-1", requestedAt: "2026-12-23T00:00:00.000Z" },
    ]);
    const ctx = fakeCtx({
      workspaceRegistry: registry("ws-1"),
      execHosts: { list: () => [{ handle: "wsl-Ubuntu" }] },
      execHostOption: {},
    });
    const service = new WorkspaceMigrationService(ctx, {
      autoMigrate: true, defaultMode: "b", remoteWorkspaceStore: store,
    }, { paths, now: () => new Date("2026-12-24T00:00:00.000Z") });
    await service.start();
    assert.equal(service.status().journal?.entries["ws-1"]?.state, "rolledBack");
    assert.deepEqual(readMigrationRequests(paths.requests), []);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("apply logs a failed startup instead of leaving an unhandled rejection", async () => {
  const root = mkdtempSync(join(tmpdir(), "wsl-migration-row-"));
  try {
    /** @type {string[]} */
    const warnings = [];
    const failingRegistry = {
      ...registry("ws-1"),
      list: () => { throw new Error("registry unavailable"); },
    };
    const ctx = /** @type {any} */ ({
      ...fakeCtx({
        workspaceRegistry: failingRegistry,
        execHosts: { list: () => [{ handle: "wsl-Ubuntu" }] },
        execHostOption: {},
      }, { effect: true }),
      logger: { warn: (/** @type {string} */ message) => warnings.push(message) },
    });
    /** @type {Array<{ serviceName: string, value: unknown }>} */
    const configured = [];
    ctx.provide = (/** @type {string} */ serviceName, /** @type {unknown} */ value) => {
      configured.push({ serviceName, value });
    };
    apply(ctx, { autoMigrate: true, defaultMode: "b", remoteWorkspaceStore: join(root, "store") });
    assert.equal(configured.some((entry) => entry.serviceName === "workspaceMigration"), true);
    const deadline = Date.now() + 2_000;
    while (warnings.length === 0 && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    assert.equal(warnings.some((message) => message.includes("workspace-migration: startup failed: registry unavailable")), true);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
