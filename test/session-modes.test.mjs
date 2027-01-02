import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Context } from "@deepseek-ai/cordis";
import { apply, SessionModesService, SessionModeRepairError } from "../lib/session-modes.js";
import { isSessionRepairActive } from "../lib/session-mode-coordination.js";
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
    const isolateKey = Symbol("sessionModes-isolate");
    /** @type {Record<symbol, unknown>} */
    const store = Object.create(null);
    const syncStore = () => {
      if (held === undefined) delete store[isolateKey];
      else store[isolateKey] = { name: "sessionModes", value: held };
    };
    syncStore();
    /** @type {any} */
    const ctx = {
      get: () => undefined,
      provide: (/** @type {string} */ name, /** @type {unknown} */ value) => { provided[name] = value; },
      [Context.services]: { store },
      [Context.isolate]: { sessionModes: isolateKey },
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
        syncStore();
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
 * @param {{ cwd?: string, headerPreset?: string, currentPreset?: string, autoRepair?: boolean, access?: boolean, officialBundleAvailable?: boolean, selectThrows?: boolean | string, appendThrows?: boolean }} [options]
 */
const makeRepairHarness = ({
  cwd = B,
  headerPreset = "standard",
  currentPreset = "standard",
  autoRepair = true,
  access = true,
  officialBundleAvailable = true,
  selectThrows = false,
  appendThrows = false,
} = {}) => {
  const root = mkdtempSync(join(tmpdir(), "session-mode-repair-"));
  const auditPath = join(root, "audit.json");
  /** @type {Array<[string, unknown]>} */
  const events = [];
  /** @type {boolean[]} */
  const markerDuringResolve = [];
  /** @type {boolean[]} */
  const markerDuringAppend = [];
  let recorded = currentPreset;
  let composed = currentPreset;
  let live = false;
  let openTurn = false;
  /** @type {any} */
  const session = {
    header: { id: "s1", cwd, agentPreset: headerPreset },
    append(/** @type {string} */ type, /** @type {any} */ data) {
      markerDuringAppend.push(isSessionRepairActive("s1"));
      if (appendThrows) throw new Error("append refused");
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
      markerDuringResolve.push(isSessionRepairActive("s1"));
      composed = desired ?? "standard";
      return { agent };
    },
    async resolveObservedAgent(/** @type {any} */ observation) {
      if (live) return { agent };
      const desired = facade.presetForObservation(observation);
      markerDuringResolve.push(isSessionRepairActive("s1"));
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
      select: async (/** @type {any} */ targetAgent, /** @type {string} */ id) => {
        if (selectThrows === "locked") {
          const locked = /** @type {Error & { code?: string }} */ (new Error("This session has already started"));
          locked.code = "agent-preset/locked";
          throw locked;
        }
        if (selectThrows) throw new Error("select refused");
        composed = id;
        targetAgent.session.append("agent-preset/selected", { agentPreset: id });
        return id;
      },
    },
    agents: {
      get: () => (live ? agent : undefined),
      turnBoundaryOf: () => ({ openTurnStartSeq: openTurn ? 1 : null }),
    },
    workspaceMigration: { status: () => ({ officialBundleAvailable, journal: null }) },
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
    ctx,
    markerDuringResolve,
    markerDuringAppend,
    setLive: (/** @type {boolean} */ value) => { live = value; },
    setOpenTurn: (/** @type {boolean} */ value) => { openTurn = value; },
    recorded: () => recorded,
    composed: () => composed,
  };
};

/**
 * Resolve the ordinary session through one of the two wrapped resolve paths.
 * @param {ReturnType<typeof makeRepairHarness>} h - the repair harness.
 * @param {"agent" | "observed"} kind - the seam entry point to exercise.
 * @returns {Promise<any>} the host resolution result.
 */
const resolveSeam = (h, kind) => kind === "agent"
  ? h.facade.resolveAgent("s1")
  : h.facade.resolveObservedAgent({
    header: { ...h.session.header },
    projections: { values: { agentPreset: h.recorded() } },
  });

/**
 * Assert the failure audit written by the seam for a session whose repair did
 * not complete.
 * @param {ReturnType<typeof makeRepairHarness>} h - the repair harness.
 * @param {RegExp} reason - the expected failure reason.
 */
const assertFailedAudit = (h, reason) => {
  const audit = readSessionModeConversions(h.auditPath)?.entries.s1;
  assert.ok(audit !== undefined, "a failure audit entry is written");
  assert.equal(audit.state, "failed");
  assert.equal(audit.fromPreset, "standard");
  assert.equal(audit.toPreset, "wsl-exec-host");
  assert.equal(audit.mode, "wsl-b");
  assert.match(audit.reason ?? "", reason);
  assert.equal(audit.updatedAt, "2026-12-24T00:00:00.000Z");
};

/**
 * Assert that a repair call rejects with the named stable code.
 * @param {() => Promise<unknown>} run - the repair call.
 * @param {string} code - the expected error code.
 */
const assertRepairError = async (run, code) => {
  await assert.rejects(run, (error) => error instanceof SessionModeRepairError && error.code === code);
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
    assert.deepEqual(h.markerDuringResolve, [true], "the repair marker is active while the seam decides");
    assert.deepEqual(h.markerDuringAppend, [true], "the marker stays held through the post-resolve append");
    assert.equal(isSessionRepairActive("s1"), false, "the marker is released when the resolve returns");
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
    assert.deepEqual(h.markerDuringResolve, [true], "the observed seam sets the repair marker");
    assert.equal(isSessionRepairActive("s1"), false, "the observed resolve releases the marker");
  } finally {
    h.service.dispose();
    rmSync(h.root, { recursive: true, force: true });
  }
});

test("an already-live idle agent is switched via select and logged once without duplicate append", async () => {
  const h = makeRepairHarness();
  try {
    await h.service.prepare();
    h.setLive(true);
    const result = await h.facade.resolveAgent("s1");
    assert.equal(result.error, undefined);
    assert.equal(h.composed(), "wsl-exec-host", "the live agent is switched via select");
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

test("a legacy A session composes A before mount and records the A audit mode", async () => {
  const h = makeRepairHarness({ cwd: UNC });
  try {
    await h.service.prepare();
    const result = await h.facade.resolveAgent("s1");
    assert.equal(result.error, undefined);
    assert.equal(h.session.header.agentPreset, "standard", "header is never rewritten");
    assert.equal(h.recorded(), "wsl");
    assert.equal(h.composed(), "wsl");
    assert.deepEqual(h.events, [["agent-preset/selected", { agentPreset: "wsl" }]]);
    const audit = readSessionModeConversions(h.auditPath)?.entries.s1;
    assert.equal(audit?.state, "converted");
    assert.equal(audit?.fromPreset, "standard");
    assert.equal(audit?.toPreset, "wsl");
    assert.equal(audit?.mode, "wsl-a");
  } finally {
    h.service.dispose();
    rmSync(h.root, { recursive: true, force: true });
  }
});

test("concurrent seam resolves of one legacy session append one selection and one converted audit", async () => {
  const h = makeRepairHarness();
  try {
    await h.service.prepare();
    const observation = {
      header: { ...h.session.header },
      projections: { values: { agentPreset: h.recorded() } },
    };
    const results = await Promise.all([
      h.facade.resolveAgent("s1"),
      h.facade.resolveObservedAgent(observation),
      h.facade.resolveAgent("s1"),
    ]);
    for (const result of results) assert.equal(result.error, undefined, "every resolve still opens");
    assert.equal(h.recorded(), "wsl-exec-host");
    assert.equal(h.composed(), "wsl-exec-host");
    assert.deepEqual(h.events, [["agent-preset/selected", { agentPreset: "wsl-exec-host" }]]);
    assert.equal(readSessionModeConversions(h.auditPath)?.entries.s1?.state, "converted");
    assert.equal(isSessionRepairActive("s1"), false, "all concurrent repair markers are released");
  } finally {
    h.service.dispose();
    rmSync(h.root, { recursive: true, force: true });
  }
});

for (const kind of /** @type {const} */ (["agent", "observed"])) {
  test(`${kind} resolve still opens when the target preset is unavailable`, async () => {
    const h = makeRepairHarness({ officialBundleAvailable: false });
    try {
      await h.service.prepare();
      const result = await resolveSeam(h, kind);
      assert.equal(result.error, undefined, "the session still opens");
      assert.equal(h.recorded(), "standard");
      assert.equal(h.composed(), "standard", "an unavailable target is never composed");
      assert.equal(h.events.length, 0);
      assert.equal(readSessionModeConversions(h.auditPath), undefined, "no conversion is attempted without a target");
      assert.equal(isSessionRepairActive("s1"), false);
    } finally {
      h.service.dispose();
      rmSync(h.root, { recursive: true, force: true });
    }
  });

  test(`${kind} resolve still opens when select throws and records a failed audit`, async () => {
    const h = makeRepairHarness({ selectThrows: true });
    try {
      await h.service.prepare();
      h.setLive(true);
      const result = await resolveSeam(h, kind);
      assert.equal(result.error, undefined, "the session still opens");
      assert.equal(h.composed(), "standard", "the agent keeps its current valid preset");
      assert.equal(h.recorded(), "standard");
      assert.equal(h.events.length, 0);
      assertFailedAudit(h, /select refused/u);
      assert.equal(isSessionRepairActive("s1"), false);
    } finally {
      h.service.dispose();
      rmSync(h.root, { recursive: true, force: true });
    }
  });

  test(`${kind} resolve records an actionable audit when select throws agent-preset/locked`, async () => {
    const h = makeRepairHarness({ selectThrows: "locked" });
    try {
      await h.service.prepare();
      h.setLive(true);
      const result = await resolveSeam(h, kind);
      assert.equal(result.error, undefined, "the session still opens");
      assert.equal(h.composed(), "standard");
      assert.equal(h.recorded(), "standard");
      assert.equal(h.events.length, 0);
      assertFailedAudit(h, /locked in memory/u);
      assert.equal(isSessionRepairActive("s1"), false);
    } finally {
      h.service.dispose();
      rmSync(h.root, { recursive: true, force: true });
    }
  });

  test(`${kind} resolve still opens when session.append throws and records a failed audit`, async () => {
    const h = makeRepairHarness({ appendThrows: true });
    try {
      await h.service.prepare();
      const result = await resolveSeam(h, kind);
      assert.equal(result.error, undefined, "the session still opens");
      assert.equal(h.composed(), "wsl-exec-host", "the target was composed before mount");
      assert.equal(h.recorded(), "standard", "the failed selection event left no recorded preset");
      assert.equal(h.events.length, 0);
      assertFailedAudit(h, /append refused/u);
      assert.equal(isSessionRepairActive("s1"), false);
    } finally {
      h.service.dispose();
      rmSync(h.root, { recursive: true, force: true });
    }
  });
}

test("repairSession reports RUNNING for a session with an active turn", async () => {
  const h = makeRepairHarness();
  try {
    await h.service.prepare();
    h.setLive(true);
    h.setOpenTurn(true);
    await assertRepairError(() => h.service.repairSession("s1"), "RUNNING");
  } finally {
    h.service.dispose();
    rmSync(h.root, { recursive: true, force: true });
  }
});

test("repairSession reports TARGET_UNAVAILABLE when the target preset is unavailable", async () => {
  const h = makeRepairHarness({ officialBundleAvailable: false });
  try {
    await h.service.prepare();
    await assertRepairError(() => h.service.repairSession("s1"), "TARGET_UNAVAILABLE");
  } finally {
    h.service.dispose();
    rmSync(h.root, { recursive: true, force: true });
  }
});

test("repairSession reports AUTO_REPAIR_DISABLED when the kill switch is off", async () => {
  const h = makeRepairHarness({ autoRepair: false });
  try {
    await h.service.prepare();
    await assertRepairError(() => h.service.repairSession("s1"), "AUTO_REPAIR_DISABLED");
  } finally {
    h.service.dispose();
    rmSync(h.root, { recursive: true, force: true });
  }
});

test("repairSession reports POLICY_UNAVAILABLE when the access policy is missing", async () => {
  const h = makeRepairHarness({ access: false });
  try {
    await h.service.prepare();
    await assertRepairError(() => h.service.repairSession("s1"), "POLICY_UNAVAILABLE");
  } finally {
    h.service.dispose();
    rmSync(h.root, { recursive: true, force: true });
  }
});

test("repairSession reports SEAM_UNAVAILABLE when the row did not prepare", async () => {
  const h = makeRepairHarness();
  try {
    await assertRepairError(() => h.service.repairSession("s1"), "SEAM_UNAVAILABLE");
  } finally {
    h.service.dispose();
    rmSync(h.root, { recursive: true, force: true });
  }
});

test("a stale repair seam disposer leaves a replacement wrapper active", async () => {
  const h = makeRepairHarness();
  const replacement = new SessionModesService(h.ctx, { repairLegacySessions: true }, {
    auditPath: h.auditPath,
    now: () => new Date("2026-12-24T00:00:00.000Z"),
    availabilityTtlMs: 0,
  });
  try {
    await h.service.prepare();
    await replacement.prepare();
    assert.equal(sessionModeSeam().state, "active");
    h.service.dispose();
    assert.equal(sessionModeSeam().state, "active", "the replacement wrappers keep the seam active");
    const result = await h.facade.resolveAgent("s1");
    assert.equal(result.error, undefined);
    assert.equal(h.recorded(), "wsl-exec-host", "the replacement seam still repairs");
    replacement.dispose();
    assert.equal(sessionModeSeam().state, "inactive", "the last wrapper releases the seam");
  } finally {
    h.service.dispose();
    replacement.dispose();
    rmSync(h.root, { recursive: true, force: true });
  }
});

test("snapshot surfaces the first broken diagnostic line when a target preset is broken", async () => {
  const root = mkdtempSync(join(tmpdir(), "session-modes-broken-"));
  const auditPath = join(root, "audit.json");
  /** @type {Record<string, any>} */
  const services = {
    workspaceRegistry: {
      list: () => [{ id: "ws-a", title: "A project", defaultEnvironmentId: "env-a", sessionIds: ["legacy-a"] }],
      environments: { get: () => ({ resources: [{ path: UNC }] }) },
    },
    workspaceMigration: { status: () => ({ officialBundleAvailable: true, journal: null }) },
    sessionController: {
      list: async () => ({ items: [summary("legacy-a", UNC, "standard")] }),
    },
    sessionQuery: {
      listSessions: async () => [{ header: { id: "legacy-a", cwd: UNC, agentPreset: "standard" } }],
    },
    agentPresets: {
      defaultId: "standard",
      resolve: async (/** @type {string | undefined} */ id) => (id === "wsl"
        ? { id: "wsl", broken: "\n  workflow-ptc: Cannot find package '@deepseek-ai/dsh-workflow-ptc'\nmore details" }
        : { id }),
    },
    wslAccessPolicy: {
      windowsWorkspaces: () => [],
      wslWindowsWorkspaces: () => [],
      wslPresetId: () => "wsl",
      hostPresetId: () => "standard",
    },
  };
  /** @type {any} */
  const ctx = { get: (/** @type {string} */ name) => services[name], logger: { warn: () => {} } };
  const service = new SessionModesService(ctx, { repairLegacySessions: true }, {
    auditPath,
    now: () => new Date("2026-12-24T00:00:00.000Z"),
    availabilityTtlMs: 0,
  });
  try {
    const snapshot = await service.snapshot();
    const entry = snapshot.sessions.find((row) => row.sessionId === "legacy-a");
    assert.ok(entry !== undefined);
    assert.equal(entry.repair.targetAvailable, false);
    assert.equal(entry.repair.state, "failed");
    assert.equal(entry.repair.reason, "target preset wsl is broken: workflow-ptc: Cannot find package '@deepseek-ai/dsh-workflow-ptc'");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("composeAgent guard rejects broken presets before mount even when autoRepair is disabled", async () => {
  const root = mkdtempSync(join(tmpdir(), "session-modes-compose-"));
  const auditPath = join(root, "audit.json");
  /** @type {Array<string | undefined>} */
  const underlyingCalls = [];
  const originalCompose = async (/** @type {string | undefined} */ presetId) => {
    underlyingCalls.push(presetId);
    return { agentPreset: presetId, setup: async () => {} };
  };
  /** @type {any} */
  const facade = {
    presetForObservation: (/** @type {any} */ observation) => observation.projections?.values?.agentPreset ?? null,
    resolveAgent: async () => ({ error: { code: "session/not-found", message: "not found" } }),
    resolveObservedAgent: async () => ({ error: { code: "session/not-found", message: "not found" } }),
    composeAgent: originalCompose,
  };
  /** @type {Record<string, any>} */
  const services = {
    sessionController: { agents: facade },
    agentPresets: {
      defaultId: "standard",
      resolve: async (/** @type {string | undefined} */ id) => (id === "wsl"
        ? { id: "wsl", broken: "workflow-ptc: missing" }
        : { id: id ?? "standard" }),
    },
    workspaceMigration: { status: () => ({ officialBundleAvailable: true, journal: null }) },
    wslAccessPolicy: {
      windowsWorkspaces: () => [],
      wslWindowsWorkspaces: () => [],
      wslPresetId: () => "wsl",
      hostPresetId: () => "standard",
    },
  };
  /** @type {any} */
  const ctx = { get: (/** @type {string} */ name) => services[name], logger: { warn: () => {} } };
  const service = new SessionModesService(ctx, { repairLegacySessions: false }, {
    auditPath,
    now: () => new Date("2026-12-24T00:00:00.000Z"),
    availabilityTtlMs: 0,
  });
  try {
    await service.prepare();
    await assert.rejects(
      () => facade.composeAgent("wsl"),
      (error) => error instanceof Error && /** @type {any} */ (error).code === "agent-preset/invalid" && /workflow-ptc: missing/u.test(error.message),
    );
    assert.deepEqual(underlyingCalls, [], "broken presets must never reach the underlying composeAgent");
    const healthy = await facade.composeAgent("standard");
    assert.equal(healthy.agentPreset, "standard");
    assert.deepEqual(underlyingCalls, ["standard"]);
    service.dispose();
    const afterDispose = await facade.composeAgent("wsl");
    assert.equal(afterDispose.agentPreset, "wsl", "dispose cleanly unwraps composeAgent");
  } finally {
    service.dispose();
    rmSync(root, { recursive: true, force: true });
  }
});

test("snapshot surfaces changeCaptureError when workspaceChanges recorded a failure", async () => {
  const { reportWorkspaceChangesDiagnostic } = await import("../lib/environment-wsl-core.js");
  reportWorkspaceChangesDiagnostic("legacy-a", "baseline-failed", "git snapshot timed out");
  const { root } = harness();
  try {
    /** @type {Record<string, any>} */
    const services = {
      workspaceRegistry: {
        list: () => [{ id: "ws-b", title: "B project", defaultEnvironmentId: "env-b", sessionIds: ["legacy-a"] }],
        environments: { get: () => ({ resources: [{ path: B }] }) },
      },
      workspaceMigration: { status: () => ({ officialBundleAvailable: true, journal: null }) },
      sessionController: { list: async () => ({ items: [summary("legacy-a", B, "wsl-exec-host")] }) },
      sessionQuery: { listSessions: async () => [{ header: { id: "legacy-a", cwd: B, agentPreset: "wsl-exec-host" } }] },
      agentPresets: { defaultId: "standard", resolve: async (/** @type {string | undefined} */ id) => ({ id }) },
      wslAccessPolicy: { windowsWorkspaces: () => [], wslWindowsWorkspaces: () => [], wslPresetId: () => "wsl", hostPresetId: () => "standard" },
    };
    const brokenService = new SessionModesService(
      /** @type {any} */ ({ get: (/** @type {string} */ name) => services[name], logger: { warn: () => {} } }),
      { repairLegacySessions: true },
      { auditPath: join(root, "audit.json"), now: () => new Date("2026-12-24T00:00:00.000Z"), availabilityTtlMs: 0 },
    );
    const snapshot = await brokenService.snapshot();
    const row = snapshot.sessions.find((entry) => entry.sessionId === "legacy-a");
    assert.equal(row?.changeCaptureError, "git snapshot timed out");
  } finally {
    reportWorkspaceChangesDiagnostic("legacy-a", "record-appended");
    rmSync(root, { recursive: true, force: true });
  }
});

test("legacy standard and cordis sessions are classified as host on Windows and legacy-wsl-b on placeholders when defaultId is ptc", async () => {
  const { root } = harness();
  const winDir = "C:\\Users\\you\\proj";
  try {
    /** @type {Record<string, any>} */
    const services = {
      workspaceRegistry: {
        list: () => [
          { id: "ws-win", title: "Win project", defaultEnvironmentId: "env-win", sessionIds: ["w-std", "w-cordis"] },
          { id: "ws-b", title: "B project", defaultEnvironmentId: "env-b", sessionIds: ["s-std", "s-cordis"] },
        ],
        environments: { get: (/** @type {string} */ id) => ({ resources: [{ path: id === "env-win" ? winDir : B }] }) },
      },
      workspaceMigration: { status: () => ({ officialBundleAvailable: true, journal: null }) },
      sessionController: {
        list: async () => ({
          items: [
            summary("w-std", winDir, "standard"),
            summary("w-cordis", winDir, "cordis"),
            summary("s-std", B, "standard"),
            summary("s-cordis", B, "cordis"),
          ],
        }),
      },
      sessionQuery: {
        listSessions: async () => [
          { header: { id: "w-std", cwd: winDir, agentPreset: "standard" } },
          { header: { id: "w-cordis", cwd: winDir, agentPreset: "cordis" } },
          { header: { id: "s-std", cwd: B, agentPreset: "standard" } },
          { header: { id: "s-cordis", cwd: B, agentPreset: "cordis" } },
        ],
      },
      agentPresets: { defaultId: "ptc", resolve: async (/** @type {string | undefined} */ id) => ({ id }) },
      wslAccessPolicy: { windowsWorkspaces: () => [], wslWindowsWorkspaces: () => [], wslPresetId: () => "wsl", hostPresetId: () => "ptc" },
    };
    const svc = new SessionModesService(
      /** @type {any} */ ({ get: (/** @type {string} */ name) => services[name], logger: { warn: () => {} } }),
      { repairLegacySessions: false },
      { auditPath: join(root, "audit.json"), now: () => new Date("2026-12-29T00:00:00.000Z"), availabilityTtlMs: 0 },
    );
    const snapshot = await svc.snapshot();
    assert.equal(snapshot.sessions.find((entry) => entry.sessionId === "w-std")?.type, "windows");
    assert.equal(snapshot.sessions.find((entry) => entry.sessionId === "w-cordis")?.type, "windows");
    const stdB = snapshot.sessions.find((entry) => entry.sessionId === "s-std");
    const cordisB = snapshot.sessions.find((entry) => entry.sessionId === "s-cordis");
    assert.equal(stdB?.type, "legacy-wsl-b");
    assert.equal(stdB?.repair.needed, true);
    assert.equal(cordisB?.type, "legacy-wsl-b");
    assert.equal(cordisB?.repair.needed, true);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("unrecorded imported sessions stay unknown without repair and locked failures set reloadRequired", async () => {
  const { root } = harness();
  try {
    const importedSummary = {
      sessionId: "imp-1",
      cwd: B,
      projections: { values: { agentPreset: null, agentPresetSelectable: true, sessionListMetadata: { blank: false } } },
    };
    const lockedSummary = {
      sessionId: "lock-1",
      cwd: B,
      projections: { values: { agentPreset: "standard", agentPresetSelectable: false, sessionListMetadata: { blank: false } } },
    };
    const liveAgent = { id: "lock-1", ctx: { tag: "live" } };
    /** @type {Record<string, any>} */
    const services = {
      workspaceRegistry: { list: () => [], environments: { get: () => undefined } },
      workspaceMigration: { status: () => ({ officialBundleAvailable: true, journal: null }) },
      sessionController: { list: async () => ({ items: [importedSummary, lockedSummary] }) },
      sessionQuery: {
        listSessions: async () => [
          { header: { id: "imp-1", cwd: B } },
          { header: { id: "lock-1", cwd: B, agentPreset: "standard" } },
        ],
      },
      agentPresets: {
        defaultId: "ptc",
        resolve: async (/** @type {string | undefined} */ id) => ({ id }),
        composedPreset: () => "standard",
      },
      agents: { get: (/** @type {string} */ id) => (id === "lock-1" ? liveAgent : undefined) },
      wslAccessPolicy: { windowsWorkspaces: () => [], wslWindowsWorkspaces: () => [], wslPresetId: () => "wsl", hostPresetId: () => "ptc" },
    };
    const svc = new SessionModesService(
      /** @type {any} */ ({ get: (/** @type {string} */ name) => services[name], logger: { warn: () => {} } }),
      { repairLegacySessions: true },
      { auditPath: join(root, "audit.json"), now: () => new Date("2026-12-30T00:00:00.000Z"), availabilityTtlMs: 0 },
    );
    const snapshot = await svc.snapshot();
    const imp = snapshot.sessions.find((entry) => entry.sessionId === "imp-1");
    assert.equal(imp?.type, "unknown");
    assert.equal(imp?.repair.needed, false);
    const locked = snapshot.sessions.find((entry) => entry.sessionId === "lock-1");
    assert.equal(locked?.repair.state, "failed");
    assert.equal(locked?.repair.reloadRequired, true);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }

  const h = makeRepairHarness({ selectThrows: "locked" });
  try {
    await h.service.prepare();
    h.setLive(true);
    await resolveSeam(h, "agent");
    const entry = readSessionModeConversions(h.auditPath)?.entries.s1;
    assert.equal(entry?.reloadRequired, true);
  } finally {
    h.service.dispose();
    rmSync(h.root, { recursive: true, force: true });
  }
});
