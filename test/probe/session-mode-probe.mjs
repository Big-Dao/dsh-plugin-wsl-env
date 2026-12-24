/**
 * Probe: a historical standard session on a WSL UNC workspace is repaired to
 * `wsl` through the real DSH 0.4 session-controller seam.
 *
 * The plugin's auto-preset row is disabled by the overlay; the probe creates
 * the session itself with `agentPreset: "standard"` through the Agent
 * registry, disposes its AgentHandle (the controller's `createSession` returns
 * the bare Agent, not the handle that owns disposal), and opens it through
 * `resolveAgent`. It then checks the durable projection, the composed preset,
 * and that the frozen header still says standard.
 */
import { writeFileSync } from "node:fs";

/** @import { Context } from "@deepseek-ai/cordis" */

/**
 * @typedef {{ workspaceCwd: string, report: string }} ProbeConfig
 */

export const name = "session-mode-probe";
export const inject = ["sessionModes", "sessionController", "agentPresets", "sessionQuery", "agents"];

/**
 * @param {unknown} error - a caught throwable.
 * @returns {string} its message.
 */
const messageOf = (error) => error instanceof Error ? error.message : String(error);

/**
 * @param {Context} ctx - the probe context.
 * @param {ProbeConfig} config - the workspace and report paths.
 * @returns {Promise<void>} resolves after the background probe is started.
 */
export async function apply(ctx, config) {
  // The auto-preset row is disabled, so this probe supplies the shared
  // access-policy service the session-modes row reads. Empty lists mean the
  // WSL UNC workspace has no Windows-access/consent exception.
  ctx.provide("wslAccessPolicy", {
    windowsWorkspaces: () => [],
    wslWindowsWorkspaces: () => [],
    wslPresetId: () => "wsl",
    hostPresetId: () => "standard",
  });
  // The service becomes visible to other fibers only after this apply
  // returns; finish the probe in the background so the boot continues.
  void runProbe(ctx, config).catch((error) => {
    try {
      writeFileSync(config.report, `SESSIONMODE FAIL probe threw: ${error instanceof Error ? (error.stack ?? error.message) : String(error)}\n`);
    } catch {
      /* the report is the only channel; an unwritable one exits below */
    }
    process.exit(1);
  });
}

/**
 * @param {Context} ctx - the probe context.
 * @param {ProbeConfig} config - the workspace and report paths.
 * @returns {Promise<void>} resolves only on a failed report write; the probe exits.
 */
async function runProbe(ctx, config) {
  /** @type {string[]} */
  const lines = [];
  const sleep = (/** @type {number} */ ms) => new Promise((resolve) => setTimeout(resolve, ms));
  const finish = (/** @type {number} */ status) => {
    writeFileSync(config.report, `${lines.join("\n")}\n`);
    process.exit(status);
  };

  const facade = ctx.get("sessionController")?.agents;
  const presets = ctx.get("agentPresets");
  const modes = ctx.get("sessionModes");
  const registry = ctx.get("agents");
  if (facade === undefined || typeof facade.createSession !== "function" || typeof facade.resolveAgent !== "function") {
    lines.push("SESSIONMODE FAIL sessionController exposes no createSession/resolveAgent");
    finish(1);
    return;
  }
  if (presets === undefined || modes === undefined || registry === undefined || typeof registry.create !== "function") {
    lines.push("SESSIONMODE FAIL agentPresets/sessionModes/agents service is unavailable");
    finish(1);
    return;
  }
  for (let attempt = 0; attempt < 100; attempt += 1) {
    if (modes.repairSeam?.().state === "active") break;
    await sleep(50);
  }
  for (let attempt = 0; attempt < 100; attempt += 1) {
    let policyAvailable = false;
    try {
      policyAvailable = (await modes.snapshot()).policyAvailable === true;
    } catch {
      policyAvailable = false;
    }
    if (policyAvailable) break;
    await sleep(25);
  }
  lines.push(`SESSIONMODE seam=${JSON.stringify(modes.repairSeam?.() ?? null)} cwd=${JSON.stringify(config.workspaceCwd)}`);
  if (modes.repairSeam?.().state !== "active") {
    lines.push("SESSIONMODE FAIL resolution seam is not active");
    finish(1);
    return;
  }
  let wslTarget;
  try {
    wslTarget = await presets.resolve?.("wsl");
  } catch (error) {
    wslTarget = { error: messageOf(error) };
  }

  let handle;
  let creationError = null;
  try {
    handle = await registry.create({ meta: { cwd: config.workspaceCwd, agentPreset: "standard" } });
  } catch (error) {
    creationError = messageOf(error);
  }
  const agent = handle?.agent;
  const sessionId = agent?.session?.header?.id ?? agent?.id;
  lines.push(`SESSIONMODE created=${JSON.stringify(sessionId ?? null)} header=${JSON.stringify(agent?.session?.header?.agentPreset ?? null)} error=${JSON.stringify(creationError)}`);
  if (handle === undefined || sessionId === undefined || agent === undefined) {
    lines.push("SESSIONMODE FAIL no legacy session was created");
    finish(1);
    return;
  }
  await handle.dispose();
  await sleep(25);
  let liveAfterDispose = null;
  try {
    liveAfterDispose = registry.get(sessionId) !== undefined;
  } catch {
    liveAfterDispose = null;
  }
  lines.push(`SESSIONMODE disposed live=${JSON.stringify(liveAfterDispose)}`);

  let reopened;
  let resolutionError = null;
  try {
    reopened = await facade.resolveAgent(sessionId);
  } catch (error) {
    resolutionError = messageOf(error);
  }
  const resolved = reopened?.agent;
  const header = resolved?.session?.header?.agentPreset ?? null;
  const recorded = resolved === undefined ? null : (presets.presetForSession?.(resolved.session) ?? null);
  const composed = resolved === undefined ? null : (presets.composedPreset?.(resolved.ctx) ?? null);
  lines.push(`SESSIONMODE reopened=${JSON.stringify(resolved !== undefined)} header=${JSON.stringify(header)} recorded=${JSON.stringify(recorded)} composed=${JSON.stringify(composed)} error=${JSON.stringify(resolutionError)}`);
  if (header === "standard" && recorded === "wsl" && composed === "wsl") {
    lines.push("SESSIONMODE OK target=wsl header=standard");
    finish(0);
    return;
  }
  let snapshot;
  try {
    const current = await modes.snapshot();
    snapshot = {
      policyAvailable: current?.policyAvailable,
      repairSeam: current?.repairSeam,
      session: current?.sessions?.find((/** @type {{ sessionId: string }} */ entry) => entry.sessionId === sessionId),
    };
  } catch (error) {
    snapshot = { error: messageOf(error) };
  }
  lines.push(`SESSIONMODE diagnostic=${JSON.stringify({
    headerCwd: resolved?.session?.header?.cwd ?? null,
    wslTarget,
    snapshot,
  })}`);
  lines.push("SESSIONMODE FAIL expected target=wsl header=standard");
  finish(1);
}
