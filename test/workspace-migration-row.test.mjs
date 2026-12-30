import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { apply, WorkspaceMigrationBundleError, WorkspaceMigrationBusyError, WorkspaceMigrationService } from "../lib/workspace-migration.js";
import { hasWslHost } from "../lib/workspace-migration.js";
import { registerWslHost } from "../lib/environment-watch.js";
import {
  readMigrationJournal, readMigrationRequests, workspaceMigrationPaths,
  writeMigrationJournal, writeMigrationRequests,
} from "../lib/workspace-migration-state.js";

test("hasWslHost sees a registered custom handle", () => {
  const execHosts = { list: () => [{ handle: "my-distro" }] };
  const ctx = { get: (/** @type {string} */ name) => name === "execHosts" ? execHosts : undefined };
  assert.equal(hasWslHost(/** @type {any} */ (ctx)), false, "no wsl- spelling, no record");
  registerWslHost(execHosts, "my-distro", "ubuntu");
  assert.equal(hasWslHost(/** @type {any} */ (ctx)), true);
});

const UNC = "\\\\wsl.localhost\\Ubuntu\\home\\u\\project";

/**
 * A stand-in cordis context over the services the row injects.
 * @param {Record<string, unknown>} services - the services `ctx.get` answers.
 * @param {{ effect?: boolean, onChange?: (listener: () => void) => void }} [options] - invoke the effect callback or capture the change listener.
 * @returns {any} the minimal context.
 */
const fakeCtx = (services, options = {}) => ({
  get: (/** @type {string} */ name) => services[name],
  on: (/** @type {string} */ event, /** @type {() => void} */ listener) => {
    if (event === "exec-hosts/change" && options.onChange !== undefined) options.onChange(listener);
    return () => {};
  },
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

/**
 * A registry over multiple UNC workspaces with environment ids env-1..N.
 * @param {readonly string[]} ids - the workspace ids.
 * @param {(environmentId: string, resources: unknown) => Promise<unknown>} [setResources] - custom writer.
 * @returns {any} the registry.
 */
const registryFor = (ids, setResources) => {
  const rows = ids.map((id, index) => ({
    id,
    title: "project",
    defaultEnvironmentId: `env-${index + 1}`,
    path: id === "ws-1" ? UNC : `\\\\wsl.localhost\\Ubuntu\\home\\u\\${id}`,
  }));
  return {
    list: () => rows.map(({ id, title, defaultEnvironmentId }) => ({ id, title, defaultEnvironmentId })),
    environments: {
      get: (/** @type {string} */ environmentId) => {
        const row = rows.find((entry) => entry.defaultEnvironmentId === environmentId);
        return row === undefined ? undefined : { resources: [{ kind: "dir", path: row.path }] };
      },
      setResources: setResources ?? (async (/** @type {string} */ _environmentId, /** @type {unknown} */ resources) => ({ resources })),
    },
  };
};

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

test("concurrent start and retry are serialized so journal updates are not lost", async () => {
  const root = mkdtempSync(join(tmpdir(), "wsl-migration-row-"));
  /** @type {() => void} */
  let releaseGate = () => {};
  /** @type {Promise<void> | undefined} */
  let startPromise;
  /** @type {Promise<any> | undefined} */
  let retryPromise;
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
    /** @type {() => void} */
    let signalBlocked = () => {};
    const blocked = new Promise((resolve) => { signalBlocked = () => resolve(undefined); });
    const gate = new Promise((resolve) => { releaseGate = () => resolve(undefined); });
    const base = registryFor(["ws-1", "ws-2"], async (environmentId, resources) => {
      if (environmentId === "env-2") {
        signalBlocked();
        await gate;
      }
      return { resources };
    });
    const ctx = fakeCtx({
      workspaceRegistry: base,
      execHosts: { list: () => [{ handle: "wsl-Ubuntu" }] },
      execHostOption: {},
    });
    const service = new WorkspaceMigrationService(ctx, {
      autoMigrate: true, defaultMode: "b", remoteWorkspaceStore: store,
    }, { paths, now: () => new Date("2026-12-24T00:00:00.000Z") });
    startPromise = service.start();
    await blocked;
    retryPromise = service.retry(["ws-1"]);
    let retrySettled = false;
    const retryObserved = retryPromise.then((status) => {
      retrySettled = true;
      return status;
    });
    const finishedBeforeStart = await Promise.race([
      retryObserved.then(() => true),
      new Promise((resolve) => setTimeout(() => resolve(false), 100)),
    ]);
    assert.equal(finishedBeforeStart, false, "retry waits for the in-flight start");
    assert.equal(retrySettled, false);
    releaseGate();
    await startPromise;
    await retryObserved;
    const journal = service.status().journal;
    assert.ok(journal);
    assert.equal(journal.entries["ws-1"]?.state, "migrated");
    assert.equal(journal.entries["ws-2"]?.state, "migrated");
  } finally {
    releaseGate();
    await Promise.allSettled([startPromise, retryPromise]);
    rmSync(root, { recursive: true, force: true });
  }
});

test("retry waits for a WSL host before forcing a migration", async () => {
  const root = mkdtempSync(join(tmpdir(), "wsl-migration-row-"));
  try {
    const store = join(root, "store");
    const paths = workspaceMigrationPaths({ DSH_HOME: root }, root);
    /** @type {Array<{ handle: string }>} */
    const hosts = [];
    /** @type {Array<() => void>} */
    const listeners = [];
    const ctx = fakeCtx({
      workspaceRegistry: registry("ws-1"),
      execHosts: { list: () => hosts },
      execHostOption: {},
    }, { onChange: (listener) => listeners.push(listener) });
    const service = new WorkspaceMigrationService(ctx, {
      autoMigrate: true, defaultMode: "b", remoteWorkspaceStore: store,
    }, { paths, now: () => new Date("2026-12-24T00:00:00.000Z") });
    let settled = false;
    const retryPromise = service.retry(["ws-1"]).then((status) => {
      settled = true;
      return status;
    });
    await new Promise((resolve) => setTimeout(resolve, 25));
    assert.equal(settled, false, "retry waits until a WSL execution host is ready");
    hosts.push({ handle: "wsl-Ubuntu" });
    for (const listener of listeners) listener();
    const status = await retryPromise;
    assert.equal(status.journal?.entries["ws-1"]?.state, "migrated");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("retry reports busy when no WSL host is ready before the deadline", async () => {
  const root = mkdtempSync(join(tmpdir(), "wsl-migration-row-"));
  try {
    const store = join(root, "store");
    const paths = workspaceMigrationPaths({ DSH_HOME: root }, root);
    const ctx = fakeCtx({
      workspaceRegistry: registry("ws-1"),
      execHosts: { list: () => [] },
      execHostOption: {},
    });
    const service = new WorkspaceMigrationService(ctx, {
      autoMigrate: true, defaultMode: "b", remoteWorkspaceStore: store,
    }, { paths, now: () => new Date("2026-12-24T00:00:00.000Z"), readinessTimeoutMs: 10 });
    await assert.rejects(service.retry(["ws-1"]), (error) => {
      assert.ok(error instanceof WorkspaceMigrationBusyError);
      assert.equal(error.code, "WORKSPACE_MIGRATION_BUSY");
      assert.match(error.message, /busy/u);
      return true;
    });
    assert.equal(readMigrationJournal(paths.state), undefined);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("a failed automatic migration still consumes the request queue", async () => {
  const root = mkdtempSync(join(tmpdir(), "wsl-migration-row-"));
  try {
    const store = join(root, "store");
    const paths = workspaceMigrationPaths({ DSH_HOME: root }, root);
    writeMigrationRequests(paths.requests, [
      { action: "retry", workspaceId: "ws-1", requestedAt: "2026-12-23T00:00:00.000Z" },
    ]);
    const base = registry("ws-1");
    let listCalls = 0;
    const flaky = {
      ...base,
      list: () => {
        listCalls += 1;
        if (listCalls === 1) throw new Error("registry unavailable");
        return base.list();
      },
    };
    const ctx = fakeCtx({
      workspaceRegistry: flaky,
      execHosts: { list: () => [{ handle: "wsl-Ubuntu" }] },
      execHostOption: {},
    });
    const service = new WorkspaceMigrationService(ctx, {
      autoMigrate: true, defaultMode: "b", remoteWorkspaceStore: store,
    }, { paths, now: () => new Date("2026-12-24T00:00:00.000Z") });
    await assert.rejects(service.start(), /registry unavailable/u);
    assert.equal(listCalls, 2);
    assert.equal(service.status().journal?.entries["ws-1"]?.state, "migrated");
    assert.deepEqual(readMigrationRequests(paths.requests), []);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("a failing queued request is retained while later requests still run", async () => {
  const root = mkdtempSync(join(tmpdir(), "wsl-migration-row-"));
  try {
    const store = join(root, "store");
    const paths = workspaceMigrationPaths({ DSH_HOME: root }, root);
    const failedRequest = /** @type {import("../lib/workspace-migration-state.js").WorkspaceMigrationRequest} */ ({
      action: "retry",
      workspaceId: "ws-1",
      requestedAt: "2026-12-23T00:00:00.000Z",
    });
    writeMigrationRequests(paths.requests, [
      failedRequest,
      { action: "rollback", workspaceId: "ws-1", requestedAt: "2026-12-23T00:01:00.000Z" },
    ]);
    const base = registry("ws-1");
    let listCalls = 0;
    const flaky = {
      ...base,
      list: () => {
        listCalls += 1;
        if (listCalls === 2) throw new Error("retry infrastructure failed");
        return base.list();
      },
    };
    const ctx = fakeCtx({
      workspaceRegistry: flaky,
      execHosts: { list: () => [{ handle: "wsl-Ubuntu" }] },
      execHostOption: {},
    });
    const service = new WorkspaceMigrationService(ctx, {
      autoMigrate: true, defaultMode: "b", remoteWorkspaceStore: store,
    }, { paths, now: () => new Date("2026-12-24T00:00:00.000Z") });
    await service.start();
    assert.equal(service.status().journal?.entries["ws-1"]?.state, "rolledBack");
    assert.deepEqual(readMigrationRequests(paths.requests), [failedRequest]);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("without the official bundle the service still mounts, serves status, and consumes rollback immediately", async () => {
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
        "ws-2": {
          workspaceId: "ws-2",
          environmentId: "env-2",
          title: "failed-project",
          before: [{ kind: "dir", path: UNC }],
          state: "failed",
          reason: "earlier failure",
          updatedAt: "2026-12-23T00:00:00.000Z",
        },
      },
    });
    writeMigrationRequests(paths.requests, [
      { action: "retry", workspaceId: "ws-2", requestedAt: "2026-12-23T00:00:00.000Z" },
      { action: "rollback", workspaceId: "ws-1", requestedAt: "2026-12-23T00:00:00.000Z" },
    ]);
    // The official bundle owns neither workspaceRegistry nor the route; this
    // context deliberately has no execHostOption, and the migration must not
    // wait for the WSL host readiness window.
    const ctx = fakeCtx({
      workspaceRegistry: registry("ws-1"),
      execHosts: { list: () => [{ handle: "wsl-Ubuntu" }] },
    });
    const service = new WorkspaceMigrationService(ctx, {
      autoMigrate: true, defaultMode: "b", remoteWorkspaceStore: store,
    }, { paths, now: () => new Date("2026-12-24T00:00:00.000Z"), readinessTimeoutMs: 60_000 });
    const startedAt = Date.now();
    await service.start();
    assert.ok(Date.now() - startedAt < 5_000, "start did not wait 15s for a WSL host without the bundle");
    const status = service.status();
    assert.equal(status.officialBundleAvailable, false);
    assert.ok(status.journal !== null, "status still reports the journal");
    assert.equal(status.journal?.entries["ws-1"]?.state, "rolledBack", "the queued rollback was consumed");
    assert.deepEqual(readMigrationRequests(paths.requests), [
      { action: "retry", workspaceId: "ws-2", requestedAt: "2026-12-23T00:00:00.000Z" },
    ], "the retry request is retained for a later start with the bundle");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("the row does not require the official bundle services to inject", async () => {
  const { inject } = await import("../lib/workspace-migration.js");
  assert.deepEqual(inject, ["workspaceRegistry"], "execHostOption/execHosts are runtime capabilities, not required injects");
});

test("a retry without the official bundle fails explicitly without changing the journal", async () => {
  const root = mkdtempSync(join(tmpdir(), "wsl-migration-row-"));
  try {
    const store = join(root, "store");
    const paths = workspaceMigrationPaths({ DSH_HOME: root }, root);
    const ctx = fakeCtx({
      workspaceRegistry: registry("ws-1"),
      execHosts: { list: () => [{ handle: "wsl-Ubuntu" }] },
    });
    const service = new WorkspaceMigrationService(ctx, {
      autoMigrate: true, defaultMode: "b", remoteWorkspaceStore: store,
    }, { paths, now: () => new Date("2026-12-24T00:00:00.000Z"), readinessTimeoutMs: 60_000 });
    await assert.rejects(service.retry(["ws-1"]), (error) => {
      assert.ok(error instanceof WorkspaceMigrationBundleError);
      assert.equal(error.code, "WORKSPACE_MIGRATION_BUNDLE_UNAVAILABLE");
      assert.match(error.message, /official Execution Host bundle/u);
      return true;
    });
    assert.equal(readMigrationJournal(paths.state), undefined, "no migration ran and no journal was created");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
