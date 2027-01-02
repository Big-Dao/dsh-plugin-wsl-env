/**
 * Unit tests for runBundleToggle (the judgement behind the real-Harness
 * `pluginManager.setBundleEnabled` disable → re-enable probes in
 * `test/probe/hmr-gate-probe.mjs`).
 *
 *   node --test test/bundle-toggle-probe.test.mjs
 */
import assert from "node:assert/strict";
import test from "node:test";
import { runBundleToggle } from "./probe/hmr-gate-probe.mjs";

const WSL = { subprocess: "WslSubprocessRuntime", fs: "WslRoutingFileSystem", directoryPicker: "WslDirectoryPicker" };
const LOCAL = { subprocess: "LocalSubprocessRuntime", fs: "SandboxedFileSystem", directoryPicker: "LocalDirectoryPicker" };

/**
 * Build a stateful runtime stub driven by setBundleEnabled calls.
 * @param {{
 *   onCall?: (enabled: boolean, setState: (s: { providers: typeof WSL, wc: string }) => void) => Promise<object> | object,
 *   hmrPresent?: boolean,
 *   omitManager?: boolean,
 * }} [spec]
 */
function makeRuntime(spec = {}) {
  const state = { providers: { ...WSL }, wc: "MergedWorkspaceChanges" };
  /** @type {boolean[]} */
  const calls = [];
  const manager = {
    /** @param {string} name @param {boolean} enabled */
    async setBundleEnabled(name, enabled) {
      assert.equal(name, "dsh-plugin-wsl-env");
      calls.push(enabled);
      if (spec.onCall) {
        return spec.onCall(enabled, (next) => { Object.assign(state, next); });
      }
      Object.assign(state, enabled ? { providers: { ...WSL }, wc: "MergedWorkspaceChanges" } : { providers: { ...LOCAL }, wc: "UpstreamWorkspaceChanges" });
      return { application: "applied", changed: true, warnings: [] };
    },
  };
  return {
    calls,
    state,
    runtime: {
      manager: spec.omitManager ? undefined : manager,
      hmrPresent: spec.hmrPresent ?? true,
      readProviders: () => ({ ...state.providers }),
      readWorkspaceChangesName: () => state.wc,
    },
  };
}

test("toggle passes when disable swaps to upstream and enable restores every provider", async () => {
  const { runtime, calls } = makeRuntime();
  const out = await runBundleToggle(runtime, { name: "dsh-plugin-wsl-env" });
  assert.equal(out.ok, true, out.lines.join("\n"));
  assert.deepEqual(calls, [false, true]);
  assert.ok(out.lines.includes("toggle assertions passed"));
});

test("toggle polls through a deferred mountTakeover landing after enable reports applied", async () => {
  let enabledAt = 0;
  const { runtime, state } = makeRuntime({
    onCall: async (enabled, setState) => {
      if (!enabled) {
        setState({ providers: { ...LOCAL }, wc: "UpstreamWorkspaceChanges" });
        return { application: "applied", changed: true };
      }
      // Simulate mountTakeover keeping rows ACTIVE while outgoing still holds services:
      // setBundleEnabled resolves before providers land.
      enabledAt = Date.now();
      setTimeout(() => setState({ providers: { ...WSL }, wc: "MergedWorkspaceChanges" }), 80);
      return { application: "applied", changed: true };
    },
  });
  const out = await runBundleToggle(runtime, { name: "dsh-plugin-wsl-env", providerTimeoutMs: 2000, pollMs: 20 });
  assert.equal(out.ok, true, out.lines.join("\n"));
  assert.ok(enabledAt > 0 && state.providers.subprocess === "WslSubprocessRuntime");
});

test("toggle fails with diagnostic when enable hits the workspaceChanges duplicate-provide operation-error", async () => {
  const { runtime, calls } = makeRuntime({
    onCall: async (enabled, setState) => {
      if (!enabled) {
        setState({ providers: { ...LOCAL }, wc: "UpstreamWorkspaceChanges" });
        return { application: "applied", changed: true };
      }
      return {
        application: "failed",
        changed: true,
        error: {
          code: "operation-error",
          diagnostic: 'dsh: warning: 1 entry did not activate\nworkspace-changes-wsl: Error: service "workspaceChanges" has been registered at <workspace-changes>',
        },
      };
    },
  });
  const out = await runBundleToggle(runtime, { name: "dsh-plugin-wsl-env" });
  assert.equal(out.ok, false);
  assert.deepEqual(calls, [false, true]);
  assert.ok(out.lines.some((l) => l.includes("enable application=failed")), out.lines.join("\n"));
  assert.ok(out.lines.some((l) => l.includes('service "workspaceChanges" has been registered')), out.lines.join("\n"));
});

test("toggle fails when enable only saves restart-required", async () => {
  const { runtime } = makeRuntime({
    onCall: async (enabled) => enabled
      ? { application: "restart-required", changed: true, restartReason: "module-comparison" }
      : { application: "applied", changed: true },
  });
  // Keep subprocess swapped on disable so the disable assertion passes.
  const orig = runtime.readProviders;
  let disabled = false;
  runtime.readProviders = () => (disabled ? { ...LOCAL } : orig());
  // Wrap setBundleEnabled to flip the observed provider state on disable.
  const mgr = runtime.manager;
  assert.ok(mgr);
  const origSet = mgr.setBundleEnabled;
  mgr.setBundleEnabled = async (n, e) => { if (!e) disabled = true; return origSet(n, e); };
  const out = await runBundleToggle(runtime, { name: "dsh-plugin-wsl-env" });
  assert.equal(out.ok, false);
  assert.ok(out.lines.some((l) => l.includes("enable application=restart-required")));
});

test("toggle fails without re-enabling when disable fails, and attempts recovery when disable leaves our subprocess", async () => {
  const failedOff = makeRuntime({ onCall: async () => ({ application: "failed", changed: false }) });
  const out1 = await runBundleToggle(failedOff.runtime, { name: "dsh-plugin-wsl-env" });
  assert.equal(out1.ok, false);
  assert.deepEqual(failedOff.calls, [false]);

  const stuckOn = makeRuntime({
    onCall: async () => ({ application: "applied", changed: true }), // never changes providers
  });
  const out2 = await runBundleToggle(stuckOn.runtime, { name: "dsh-plugin-wsl-env" });
  assert.equal(out2.ok, false);
  assert.deepEqual(stuckOn.calls, [false, true], "attempts best-effort re-enable before reporting failure");
});

test("toggle reports thrown setBundleEnabled rejections on either leg", async () => {
  const throwOff = makeRuntime({
    onCall: async (enabled) => {
      if (!enabled) throw new Error("boom-disable");
      return { application: "applied", changed: true };
    },
  });
  const r1 = await runBundleToggle(throwOff.runtime, { name: "dsh-plugin-wsl-env" });
  assert.equal(r1.ok, false);
  assert.ok(r1.lines.some((l) => l.includes("boom-disable")));

  const throwOn = makeRuntime({
    onCall: async (enabled, setState) => {
      if (!enabled) { setState({ providers: { ...LOCAL }, wc: "UpstreamWorkspaceChanges" }); return { application: "applied", changed: true }; }
      throw new Error("boom-enable");
    },
  });
  const r2 = await runBundleToggle(throwOn.runtime, { name: "dsh-plugin-wsl-env" });
  assert.equal(r2.ok, false);
  assert.ok(r2.lines.some((l) => l.includes("boom-enable")));
});

test("toggle refuses missing manager or missing hmr without calling setBundleEnabled", async () => {
  const noMgr = makeRuntime({ omitManager: true });
  assert.equal((await runBundleToggle(noMgr.runtime, { name: "dsh-plugin-wsl-env" })).ok, false);
  assert.deepEqual(noMgr.calls, []);
  const noHmr = makeRuntime({ hmrPresent: false });
  assert.equal((await runBundleToggle(noHmr.runtime, { name: "dsh-plugin-wsl-env" })).ok, false);
  assert.deepEqual(noHmr.calls, []);
});

test("toggle fails when enable reports applied but providers never return (stuck deferred takeover)", async () => {
  const { runtime } = makeRuntime({
    onCall: async (enabled, setState) => {
      if (!enabled) setState({ providers: { ...LOCAL }, wc: "UpstreamWorkspaceChanges" });
      // On enable leave subprocess stuck on LocalSubprocessRuntime.
      return { application: "applied", changed: true };
    },
  });
  const out = await runBundleToggle(runtime, { name: "dsh-plugin-wsl-env", providerTimeoutMs: 60, pollMs: 10 });
  assert.equal(out.ok, false);
  assert.ok(out.lines.some((l) => l.includes("were not all restored in time")));
});

test("toggle fails when workspaceChanges is missing after enable", async () => {
  const { runtime } = makeRuntime({
    onCall: async (enabled, setState) => {
      if (!enabled) setState({ providers: { ...LOCAL }, wc: "UpstreamWorkspaceChanges" });
      else setState({ providers: { ...WSL }, wc: "(missing)" });
      return { application: "applied", changed: true };
    },
  });
  assert.equal((await runBundleToggle(runtime, { name: "dsh-plugin-wsl-env", providerTimeoutMs: 50, pollMs: 10 })).ok, false);
});
