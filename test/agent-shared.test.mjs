/**
 * Checks the shared-agent selection (A7): the `agentBackend` mode picks the
 * native entry when prepared, and the shell otherwise; the app-wide singleton
 * is keyed by transport and distro.
 *
 *   node test/agent-shared.test.mjs
 */

import { createImmediateChecks } from "./check-harness.mjs";
import assert from "node:assert/strict";
import { NATIVE_DEMOTION_MS, agentScriptDigest, freshNativeVerdict, nativeEntryAllowed, recordStart, resetSharedAgents, sharedAgent, sharedAgentNativeNote } from "../lib/agent-shared.js";
import { configureAgentBackend } from "../lib/native-agent.js";

const { check, summary } = createImmediateChecks();

await check("agentBackend shell keeps the shared reads on the shell script", async () => {
  configureAgentBackend("shell");
  const agent = sharedAgent("ubuntu");
  assert.match(agent.scriptPath, /wsl-agent\.sh$/u);
  assert.equal(agent.expectedDigest, agentScriptDigest);
  assert.equal(sharedAgent("ubuntu"), agent, "the agent is one per distro");
  await agent.close();
});

await check("a custom wslPath is its own shared agent", async () => {
  configureAgentBackend("shell");
  resetSharedAgents();
  const custom = sharedAgent("ze-transport", "C:\\custom\\wsl.exe");
  const fallback = sharedAgent("ze-transport");
  assert.notEqual(custom, fallback, "the configured transport is not the default one");
  assert.equal(sharedAgent("ze-transport", "C:\\custom\\wsl.exe"), custom, "one agent per transport and distro");
  await custom.close();
  await fallback.close();
  resetSharedAgents();
});

await check("a transport's native failure does not demote another transport", async () => {
  configureAgentBackend("shell");
  resetSharedAgents();
  const custom = "C:\\custom\\wsl.exe";
  const configured = sharedAgent("ze-verdict-transport", custom);
  const fallback = sharedAgent("ze-verdict-transport");
  configured.onStart?.({ ok: false, native: true });
  assert.match(sharedAgentNativeNote("ze-verdict-transport", custom) ?? "", /failed its last start/u, "the failing transport is suspected");
  assert.equal(sharedAgentNativeNote("ze-verdict-transport"), undefined, "the default transport keeps its own verdict");
  await configured.close();
  await fallback.close();
  resetSharedAgents();
});

await check("one instance per distro for the life of the process, through a death", async () => {
  configureAgentBackend("shell");
  resetSharedAgents();
  const agent = sharedAgent("ze-shared-death");
  // The state every path into `dead` leaves: no pid, a death to its name.
  agent.markDead();
  assert.equal(agent.status().pid, undefined);
  assert.equal(agent.unavailable, true);
  assert.equal(sharedAgent("ze-shared-death"), agent, "a dead resident is not replaced: its own revival budget is the recovery");
  assert.equal(agent.deaths, 1, "and the budget is not reset behind its back");
  resetSharedAgents();
});

await check("the native entry is demoted only by failing where the shell entry starts", () => {
  const t0 = 1_000_000;
  const healthy = freshNativeVerdict();
  recordStart(healthy, { ok: true, native: true }, t0);
  assert.deepEqual(healthy, { suspect: false, demotedUntil: 0 });
  assert.equal(nativeEntryAllowed(healthy, t0), true);

  // The distro is down: both entries fail alike, which says nothing about
  // the binary. Retiring it here is what used to happen on ANY death; and a
  // suspicion left open after the shell entry fails too would wrongly demote
  // a healthy binary for a full demotion window once the distro recovers.
  const outage = freshNativeVerdict();
  recordStart(outage, { ok: false, native: true }, t0);
  assert.equal(nativeEntryAllowed(outage, t0), false, "while suspected, the next start is the shell entry's");
  recordStart(outage, { ok: false, native: false }, t0 + 1000);
  assert.deepEqual(outage, { suspect: false, demotedUntil: 0 }, "both entries failing is an environment fault, so the suspicion is cleared");
  assert.equal(nativeEntryAllowed(outage, t0 + 1000), true, "the native entry is eligible again once the outage explains the failure");

  // The native entry down and the shell entry up on the same distro: that is
  // the evidence, and it demotes the native entry for a while — not for good.
  const broken = freshNativeVerdict();
  recordStart(broken, { ok: false, native: true }, t0);
  recordStart(broken, { ok: true, native: false }, t0 + 2000);
  assert.equal(broken.suspect, false);
  assert.equal(broken.demotedUntil, t0 + 2000 + NATIVE_DEMOTION_MS);
  assert.equal(nativeEntryAllowed(broken, broken.demotedUntil - 1), false);
  assert.equal(nativeEntryAllowed(broken, broken.demotedUntil), true, "after the window the entry is tried again");

  // A native start that then succeeds closes the matter.
  const recovered = { ...broken };
  recordStart(recovered, { ok: true, native: true }, broken.demotedUntil + 1);
  assert.equal(nativeEntryAllowed(recovered, broken.demotedUntil), true);

  // A failed shell start on its own is not the native entry's problem.
  const shellOnly = freshNativeVerdict();
  recordStart(shellOnly, { ok: false, native: false }, t0);
  assert.deepEqual(shellOnly, { suspect: false, demotedUntil: 0 });
  assert.equal(nativeEntryAllowed(shellOnly, t0), true);
});

await check("prepareSharedEntry respects shell mode, suspicion/demotion, and missing native path", async () => {
  const savedNative = process.env.DSH_WSL_AGENT_NATIVE;
  try {
    resetSharedAgents();
    configureAgentBackend("shell");
    const shellAgent = sharedAgent("ze-prep-shell");
    assert.equal(await shellAgent.prepare?.(), undefined, "shell mode returns undefined without preparing native");

    resetSharedAgents();
    configureAgentBackend("auto");
    const suspectAgent = sharedAgent("ze-prep-suspect");
    suspectAgent.onStart?.({ ok: false, native: true });
    assert.match(sharedAgentNativeNote("ze-prep-suspect") ?? "", /failed its last start/u);
    assert.equal(await suspectAgent.prepare?.(), undefined, "suspected native skips prepare until shell outcome lands");

    suspectAgent.onStart?.({ ok: true, native: false });
    assert.match(sharedAgentNativeNote("ze-prep-suspect") ?? "", /demoted|tried again in \d+s/u);
    assert.equal(await suspectAgent.prepare?.(), undefined, "demoted native skips prepare during cooldown");

    resetSharedAgents();
    configureAgentBackend("auto");
    process.env.DSH_WSL_AGENT_NATIVE = "/nonexistent/dsh-wsl-agent-missing";
    const missingNative = sharedAgent("ze-prep-missing");
    assert.equal(await missingNative.prepare?.(), undefined, "missing native binary falls back to undefined");
  } finally {
    if (savedNative === undefined) delete process.env.DSH_WSL_AGENT_NATIVE;
    else process.env.DSH_WSL_AGENT_NATIVE = savedNative;
    configureAgentBackend("shell");
    resetSharedAgents();
  }
});

await check("concurrent sharedAgent calls return the exact same singleton", async () => {
  configureAgentBackend("shell");
  resetSharedAgents();
  const instances = await Promise.all(Array.from({ length: 12 }, async () => sharedAgent("ze-concurrent")));
  for (const instance of instances) {
    assert.equal(instance, instances[0]);
  }
  await instances[0]?.close();
  resetSharedAgents();
});

await check("sharedAgentNativeNote returns undefined after recovery clears a demotion, and for an unknown distro", async () => {
  configureAgentBackend("shell");
  resetSharedAgents();
  try {
    const agent = sharedAgent("ze-note-recover", "wsl-note-recover.exe");
    assert.equal(sharedAgentNativeNote("ze-note-recover", "wsl-note-recover.exe"), undefined, "never-reported pair has no note");
    agent.onStart?.({ ok: false, native: true });
    agent.onStart?.({ ok: true, native: false });
    assert.match(sharedAgentNativeNote("ze-note-recover", "wsl-note-recover.exe") ?? "", /tried again/u, "demoted pair reports a note");
    agent.onStart?.({ ok: true, native: true });
    assert.equal(sharedAgentNativeNote("ze-note-recover", "wsl-note-recover.exe"), undefined, "a healthy native start clears demotion and suspicion so note is undefined again");
    await agent.close();
  } finally {
    configureAgentBackend("shell");
    resetSharedAgents();
  }
});

summary("agent-shared");
