import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { apply, SessionModesService } from "../lib/session-modes.js";
import { publishSessionModeSeam, sessionModeSeam } from "../lib/session-mode-seam.js";
import { readSessionModeConversions, recordSessionModeConversion } from "../lib/session-modes-state.js";

const UNC = "\\\\wsl.localhost\\Ubuntu\\home\\you\\proj";
const B = "C:\\Users\\you\\.dsh\\data\\client-ui-exec-host\\workspaces\\0123456789abcdef\\project";

/**
 * @param {string} sessionId
 * @param {string} cwd
 * @param {string} agentPreset
 */
const summary = (sessionId, cwd, agentPreset) => ({
  sessionId, cwd, projections: { values: { agentPreset } },
});

/** @param {{ officialBundleAvailable?: boolean, autoRepair?: boolean, access?: boolean }} [options] */
const harness = ({ officialBundleAvailable = true, autoRepair = true, access = true } = {}) => {
  const root = mkdtempSync(join(tmpdir(), "session-modes-service-"));
  const auditPath = join(root, "data", "session-modes.json");
  const accessPolicy = access
    ? {
      windowsWorkspaces: () => [],
      wslWindowsWorkspaces: () => [],
      wslPresetId: () => "wsl",
      hostPresetId: () => "standard",
    }
    : undefined;
  /** @type {Record<string, any>} */
  const services = {
    workspaceRegistry: {
      list: () => [
        { id: "ws-b", title: "B project", defaultEnvironmentId: "env-b", sessionIds: ["legacy", "mismatch", "valid-b"] },
        { id: "ws-a", title: "A project", defaultEnvironmentId: "env-a", sessionIds: ["valid-a"] },
      ],
      environments: {
        get: (/** @type {string} */ id) => (id === "env-b"
          ? { resources: [{ path: B }] }
          : id === "env-a" ? { resources: [{ path: UNC }] } : undefined),
      },
    },
    workspaceMigration: {
      status: () => ({
        officialBundleAvailable,
        journal: { entries: { "ws-b": { state: "migrated", reason: "migrated at 2026-12-01" } } },
      }),
    },
    sessionController: {
      list: async () => ({ items: [
        summary("legacy", B, "standard"),
        // An A session whose cwd is WSL while its workspace is B: the fixture
        // (not the implementation) must place it in A to be mismatch-eligible.
        summary("mismatch", UNC, "wsl"),
        summary("valid-b", B, "wsl-exec-host"),
        summary("valid-a", UNC, "wsl"),
      ] }),
    },
    sessionQuery: {
      listSessions: async () => [
        { header: { id: "legacy", cwd: B, agentPreset: "standard" } },
        { header: { id: "mismatch", cwd: UNC, agentPreset: "standard" } },
        { header: { id: "valid-b", cwd: B, agentPreset: "wsl-exec-host" } },
        { header: { id: "valid-a", cwd: UNC, agentPreset: "wsl" } },
      ],
    },
    agentPresets: {
      defaultId: "standard",
      resolve: async (/** @type {string | undefined} */ id) => ({ id }),
    },
    ...(accessPolicy === undefined ? {} : { wslAccessPolicy: accessPolicy }),
  };
  /** @type {any} */
  const ctx = { get: (/** @type {string} */ name) => services[name], logger: { warn: () => {} } };
  const service = new SessionModesService(ctx, { repairLegacySessions: autoRepair }, {
    auditPath,
    now: () => new Date("2026-12-24T00:00:00.000Z"),
    availabilityTtlMs: 0,
  });
  return { service, root };
};

test("snapshot classifies legacy B, valid B/A and A-in-B mismatch without repairing", async () => {
  const { service, root } = harness();
  try {
    const snapshot = await service.snapshot();
    const byId = /** @type {Record<string, any>} */ (Object.fromEntries(snapshot.sessions.map((entry) => [entry.sessionId, entry])));
    assert.equal(byId.legacy.type, "legacy-wsl-b");
    assert.equal(byId.legacy.repair.needed, true);
    assert.equal(byId.legacy.repair.target, "wsl-b");
    assert.equal(byId.legacy.repair.targetAvailable, true);
    assert.equal(byId.legacy.repair.state, "pending");
    assert.equal(byId.legacy.repair.from, "standard");
    assert.equal(byId["valid-b"].repair.state, "none");
    assert.equal(byId.mismatch.mismatch, true, "a valid A session in a B workspace is mismatch");
    assert.equal(byId["valid-a"].mismatch, false);
    const wsB = snapshot.workspaces.find((entry) => entry.workspaceId === "ws-b");
    assert.ok(wsB !== undefined, "the B workspace is in the snapshot");
    assert.equal(wsB.mode, "wsl-b");
    assert.deepEqual(wsB.tags, []);
    assert.equal(wsB.migration.state, "migrated");
    assert.equal(wsB.sessionCount, 3);
    assert.equal(snapshot.sessions.some((entry) => entry.repair.state === "converted"), false);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("snapshot revision reflects the repair seam state", async () => {
  const before = sessionModeSeam();
  const { service, root } = harness();
  try {
    publishSessionModeSeam("active", "wrapped for this check", "presetForObservation");
    const active = await service.snapshot();
    publishSessionModeSeam("inactive", "unwrapped for this check");
    const inactive = await service.snapshot();
    assert.equal(active.repairSeam.state, "active");
    assert.equal(inactive.repairSeam.state, "inactive");
    assert.notEqual(active.revision, inactive.revision, "the seam state is part of the snapshot content hash");
  } finally {
    publishSessionModeSeam(before.state, before.reason, before.method);
    rmSync(root, { recursive: true, force: true });
  }
});

test("missing official bundle marks the B target unavailable, not a silent conversion", async () => {
  const { service, root } = harness({ officialBundleAvailable: false });
  try {
    const snapshot = await service.snapshot();
    const legacy = snapshot.sessions.find((entry) => entry.sessionId === "legacy");
    assert.ok(legacy !== undefined, "the legacy session is in the snapshot");
    assert.equal(legacy.repair.targetAvailable, false);
    assert.equal(legacy.repair.state, "failed");
    assert.equal(legacy.type, "legacy-wsl-b");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("the kill switch keeps the classification but does not promise a pending repair", async () => {
  const { service, root } = harness({ autoRepair: false });
  try {
    const snapshot = await service.snapshot();
    const legacy = snapshot.sessions.find((entry) => entry.sessionId === "legacy");
    assert.ok(legacy !== undefined, "the legacy session is in the snapshot");
    assert.equal(snapshot.autoRepair, false);
    assert.equal(legacy.repair.needed, true);
    assert.equal(legacy.repair.state, "pending");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("missing access policy suppresses repair and keeps policyAvailable false", async () => {
  const { service, root } = harness({ access: false });
  try {
    const snapshot = await service.snapshot();
    const legacy = snapshot.sessions.find((entry) => entry.sessionId === "legacy");
    assert.ok(legacy !== undefined, "the legacy session is in the snapshot");
    assert.equal(snapshot.policyAvailable, false);
    assert.notEqual(legacy.repair.state, "pending");
    assert.equal(legacy.repair.needed, false);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("apply provides the snapshot service and defers while an outgoing row holds the name", async () => {
  /**
   * @param {boolean} occupied - whether the service slot starts held.
   */
  const makeCtx = (occupied) => {
    /** @type {unknown} */
    let held = occupied ? {} : undefined;
    /** @type {Record<string, any>} */
    const provided = {};
    /** @type {Array<(name: string, value: unknown) => void>} */
    const listeners = [];
    /** @type {any} */
    const ctx = {
      get: () => undefined,
      provide: (/** @type {string} */ name, /** @type {unknown} */ value) => { provided[name] = value; },
      reflect: { get: () => held },
      fiber: { state: 2 },
      logger: { warn: () => {}, debug: () => {} },
      on: (/** @type {string} */ _event, /** @type {(name: string, value: unknown) => void} */ listener) => {
        listeners.push(listener);
        return () => {
          const at = listeners.indexOf(listener);
          if (at >= 0) listeners.splice(at, 1);
        };
      },
    };
    return {
      ctx,
      provided,
      release: () => {
        held = undefined;
        for (const listener of [...listeners]) listener("sessionModes", undefined);
      },
      listenerCount: () => listeners.length,
    };
  };

  const free = makeCtx(false);
  await apply(free.ctx, { repairLegacySessions: true });
  assert.equal(free.provided.sessionModes instanceof SessionModesService, true, "a free name registers immediately");
  assert.equal(free.listenerCount(), 0);

  const held = makeCtx(true);
  await apply(held.ctx, { repairLegacySessions: true });
  assert.equal(held.provided.sessionModes, undefined, "an occupied name defers the provision");
  held.release();
  assert.equal(/** @type {any} */ (held.provided.sessionModes) instanceof SessionModesService, true, "the replacement row takes over once the old provision releases");
  assert.equal(held.listenerCount(), 0, "the release listener does not outlive the takeover");
});

/**
 * A fake session-controller facade whose resolve path actually consults
 * `presetForObservation`, so the repair seam is proven by the composed preset
 * rather than by a helper called directly.
 * @param {{ cwd?: string, headerPreset?: string, currentPreset?: string, autoRepair?: boolean, access?: boolean }} [options]
 */
const makeRepairHarness = ({ cwd = B, headerPreset = "standard", currentPreset = "standard", autoRepair = true, access = true } = {}) => {
  const root = mkdtempSync(join(tmpdir(), "session-mode-repair-"));
  const auditPath = join(root, "audit.json");
  /** @type {Array<[string, unknown]>} */
  const events = [];
  let recorded = currentPreset;
  let composed = currentPreset;
  let live = false;
  let openTurn = false;
  /** @type {any} */
  const session = {
    header: { id: "s1", cwd, agentPreset: headerPreset },
    append(/** @type {string} */ type, /** @type {any} */ data) {
      events.push([type, data]);
      if (type === "agent-preset/selected") recorded = data.agentPreset;
    },
  };
  const agent = { id: "s1", ctx: {}, session };
  /** @type {any} */
  const facade = {
    presetForObservation(/** @type {any} */ observation) {
      return observation.projections?.values?.agentPreset ?? null;
    },
    async resolveAgent(/** @type {string} */ id) {
      if (id !== "s1") return { error: { code: "session/not-found", message: "not found" } };
      if (live) return { agent };
      const desired = facade.presetForObservation({
        header: session.header,
        projections: { values: { agentPreset: recorded } },
      });
      composed = desired ?? "standard";
      return { agent };
    },
    async resolveObservedAgent(/** @type {any} */ observation) {
      const desired = facade.presetForObservation(observation);
      composed = desired ?? "standard";
      return { agent };
    },
  };
  const accessPolicy = access
    ? {
      windowsWorkspaces: () => [],
      wslWindowsWorkspaces: () => [],
      wslPresetId: () => "wsl",
      hostPresetId: () => "standard",
    }
    : undefined;
  /** @type {Record<string, any>} */
  const services = {
    sessionController: { agents: facade },
    agentPresets: {
      defaultId: "standard",
      resolve: async (/** @type {string | undefined} */ id) => ({ id }),
      presetForSession: () => recorded,
      composedPreset: () => composed,
      recompose: async (/** @type {unknown} */ _ctx, /** @type {string} */ id) => {
        composed = id;
        return { id };
      },
    },
    agents: {
      get: () => (live ? agent : undefined),
      turnBoundaryOf: () => ({ openTurnStartSeq: openTurn ? 1 : null }),
    },
    workspaceMigration: { status: () => ({ officialBundleAvailable: true, journal: null }) },
    ...(accessPolicy === undefined ? {} : { wslAccessPolicy: accessPolicy }),
  };
  /** @type {any} */
  const ctx = { get: (/** @type {string} */ name) => services[name], logger: { warn: () => {} } };
  const service = new SessionModesService(ctx, { repairLegacySessions: autoRepair }, {
    auditPath,
    now: () => new Date("2026-12-24T00:00:00.000Z"),
    availabilityTtlMs: 0,
  });
  return {
    service,
    facade,
    session,
    events,
    auditPath,
    root,
    setLive: (/** @type {boolean} */ value) => { live = value; },
    setOpenTurn: (/** @type {boolean} */ value) => { openTurn = value; },
    recorded: () => recorded,
    composed: () => composed,
  };
};

test("a legacy B session composes B before mount and records a normal selection event once", async () => {
  const h = makeRepairHarness();
  try {
    await h.service.prepare();
    const result = await h.facade.resolveAgent("s1");
    assert.equal(result.error, undefined);
    assert.equal(h.session.header.agentPreset, "standard", "header is never rewritten");
    assert.equal(h.recorded(), "wsl-exec-host");
    assert.equal(h.composed(), "wsl-exec-host");
    assert.deepEqual(h.events, [["agent-preset/selected", { agentPreset: "wsl-exec-host" }]]);
    assert.equal(readSessionModeConversions(h.auditPath)?.entries.s1?.state, "converted");
    await h.facade.resolveAgent("s1");
    assert.equal(h.events.length, 1, "a second open is idempotent");
  } finally {
    h.service.dispose();
    rmSync(h.root, { recursive: true, force: true });
  }
});

test("repair is disabled by the kill switch and the seam stays non-destructive", async () => {
  const h = makeRepairHarness({ autoRepair: false });
  try {
    await h.service.prepare();
    await h.facade.resolveAgent("s1");
    assert.equal(h.recorded(), "standard");
    assert.equal(h.events.length, 0);
  } finally {
    h.service.dispose();
    rmSync(h.root, { recursive: true, force: true });
  }
});

test("resolveObservedAgent composes the target before mount through the observation seam", async () => {
  const h = makeRepairHarness();
  try {
    await h.service.prepare();
    const result = await h.facade.resolveObservedAgent({
      header: { ...h.session.header },
      projections: { values: { agentPreset: h.recorded() } },
    });
    assert.equal(result.error, undefined);
    assert.equal(h.recorded(), "wsl-exec-host");
    assert.equal(h.composed(), "wsl-exec-host");
    assert.deepEqual(h.events, [["agent-preset/selected", { agentPreset: "wsl-exec-host" }]]);
  } finally {
    h.service.dispose();
    rmSync(h.root, { recursive: true, force: true });
  }
});

test("an already-live idle agent is recomposed to the target and logged once", async () => {
  const h = makeRepairHarness();
  try {
    await h.service.prepare();
    h.setLive(true);
    const result = await h.facade.resolveAgent("s1");
    assert.equal(result.error, undefined);
    assert.equal(h.composed(), "wsl-exec-host", "the live agent is recomposed");
    assert.equal(h.recorded(), "wsl-exec-host");
    assert.deepEqual(h.events, [["agent-preset/selected", { agentPreset: "wsl-exec-host" }]]);
  } finally {
    h.service.dispose();
    rmSync(h.root, { recursive: true, force: true });
  }
});

test("a running live agent is not switched mid-turn", async () => {
  const h = makeRepairHarness();
  try {
    await h.service.prepare();
    h.setLive(true);
    h.setOpenTurn(true);
    await h.facade.resolveAgent("s1");
    assert.equal(h.recorded(), "standard");
    assert.equal(h.events.length, 0);
  } finally {
    h.service.dispose();
    rmSync(h.root, { recursive: true, force: true });
  }
});

test("repairSession reports a missing session by code and converts a valid one", async () => {
  const h = makeRepairHarness();
  try {
    await h.service.prepare();
    await assert.rejects(
      () => h.service.repairSession("missing"),
      (error) => error instanceof Error && /** @type {any} */ (error).code === "SESSION_NOT_FOUND",
    );
    const outcome = await h.service.repairSession("s1");
    assert.equal(outcome.type, "wsl-b");
    assert.equal(h.recorded(), "wsl-exec-host");
    assert.deepEqual(outcome, {
      repaired: true,
      type: "wsl-b",
      repair: {
        needed: false,
        target: "wsl-b",
        targetAvailable: true,
        state: "converted",
        from: "standard",
        at: "2026-12-24T00:00:00.000Z",
      },
    });
    assert.equal("reason" in outcome, false, "an absent reason is omitted rather than set to undefined");
  } finally {
    h.service.dispose();
    rmSync(h.root, { recursive: true, force: true });
  }
});

test("repairSession returns the accurate none state for a compatible session", async () => {
  const h = makeRepairHarness({ headerPreset: "wsl-exec-host", currentPreset: "wsl-exec-host" });
  try {
    await h.service.prepare();
    const outcome = await h.service.repairSession("s1");
    assert.deepEqual(outcome, {
      repaired: true,
      type: "wsl-b",
      repair: { needed: false, targetAvailable: false, state: "none" },
    });
    assert.equal(h.events.length, 0, "a compatible session is never rewritten");
  } finally {
    h.service.dispose();
    rmSync(h.root, { recursive: true, force: true });
  }
});

test("repairSession returns converted provenance and the audit reason when present", async () => {
  const h = makeRepairHarness({ headerPreset: "wsl-exec-host", currentPreset: "wsl-exec-host" });
  try {
    recordSessionModeConversion(h.auditPath, {
      sessionId: "s1",
      fromPreset: "standard",
      toPreset: "wsl-exec-host",
      mode: "wsl-b",
      state: "converted",
      reason: "recorded conversion",
      updatedAt: "2026-12-23T00:00:00.000Z",
    });
    await h.service.prepare();
    const outcome = await h.service.repairSession("s1");
    assert.deepEqual(outcome, {
      repaired: true,
      type: "wsl-b",
      repair: {
        needed: false,
        target: "wsl-b",
        targetAvailable: true,
        state: "converted",
        from: "standard",
        at: "2026-12-23T00:00:00.000Z",
        reason: "recorded conversion",
      },
      reason: "recorded conversion",
    });
  } finally {
    h.service.dispose();
    rmSync(h.root, { recursive: true, force: true });
  }
});
