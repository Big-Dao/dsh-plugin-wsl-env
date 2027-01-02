/**
 * Probe: does an HMR update of a Git-pinned bundle keep its selection?
 *
 * `pluginManager.updateBundle` removes the installed bundle before installing
 * the target. On 0.2.2-rc.3 the Git path was observed to finish with the bundle
 * missing from `dsh.profile.bundles`; the registry path kept it. This probe
 * drives that path on a real host and reports three service implementations
 * before and after a restart, while `hmr-gate.sh` watches the profile manifest
 * at each boundary.
 *
 * The overlay composes this as an ordinary profile row. `apply` must return
 * immediately: the update removes the bundle that is being replaced, so
 * awaiting it inside `apply` makes the loader wait on the probe's own fiber.
 * The injected `hmr` child starts the work from a timer instead.
 *
 * `update` mode creates a `standard` session (best effort: a profile without a
 * model provider still exercises the update), calls `updateBundle`, and writes
 * its verdict. `verify` mode only reads the three takeover services, for the
 * restart leg. `toggle` mode calls `pluginManager.setBundleEnabled` false then
 * true on the installed bundle and requires both to apply, the upstream local
 * `subprocess` provider to serve while disabled, and all takeover services to
 * return to their pre-disable providers after re-enable.
 */
import { appendFileSync } from "node:fs";

/** @import { Context } from "@deepseek-ai/cordis" */

export const name = "hmr-gate-probe";

/** The update runs through this service; every mode reports on it. */
export const inject = ["pluginManager"];

/**
 * The probe's config, as the generated overlay composes it.
 * @typedef {object} ProbeConfig
 * @property {"update" | "verify" | "toggle"} mode - update the Git copy, read providers only, or toggle the bundle.
 * @property {string} name - installed bundle name.
 * @property {string} version - target version.
 * @property {string} spec - target Git spec pinned to a full commit; empty for a registry update.
 * @property {string} [registry] - registry URL the panel passes to a registry update.
 * @property {string} workspace - directory the probe's session is created in.
 * @property {string} report - where the probe appends its lines.
 * @property {number} [providerTimeoutMs] - max wait in ms for providers to match after re-enable (default 30000).
 */

/**
 * Append one line to the report; a missing report path must not hide the verdict.
 * @param {string} path - report path.
 * @returns {(line: string) => void} the line writer.
 */
function reporter(path) {
  return (line) => {
    try {
      appendFileSync(path, `${line}\n`);
    } catch {
      // The CLI's stdout still carries the same lines when the path is unusable.
    }
  };
}

/**
 * Class names of the three takeover services, or why one cannot be read.
 * @param {Context} ctx - probe context.
 * @returns {{subprocess: string, fs: string, directoryPicker: string}} the implementations.
 */
function providers(ctx) {
  /**
   * @param {string} serviceName - service to read.
   * @returns {string} its constructor name, or a diagnostic.
   */
  const read = (serviceName) => {
    try {
      const service = /** @type {any} */ (ctx.get(serviceName));
      if (service === undefined) return "(missing)";
      return service.constructor?.name ?? "(anonymous)";
    } catch {
      return "(error)";
    }
  };
  return {
    subprocess: read("subprocess"),
    fs: read("fs"),
    directoryPicker: read("directoryPicker"),
  };
}

/**
 * Class name of one named service, or why it cannot be read.
 * @param {Context} ctx - probe context.
 * @param {string} serviceName - service to read.
 * @returns {string} its constructor name, or a diagnostic marker.
 */
function providersName(ctx, serviceName) {
  try {
    const service = /** @type {any} */ (ctx.get(serviceName));
    if (service === undefined) return "(missing)";
    return service.constructor?.name ?? "(anonymous)";
  } catch {
    return "(error)";
  }
}

/**
 * Whether every takeover service resolves to a live implementation.
 * @param {ReturnType<typeof providers>} read - the three implementations.
 * @returns {boolean} false when one is missing or unreadable.
 */
function allPresent(read) {
  return Object.values(read).every((value) => value !== "(missing)" && value !== "(error)");
}


/** @param {number} ms */
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * Drive one bundle disable → re-enable cycle through a real (or stubbed)
 * `pluginManager.setBundleEnabled` and judge the result without exiting the
 * process. Kept separate from the probe's timer/`process.exit` wrapper so unit
 * tests can exercise every verdict and failure branch directly.
 *
 * Verdict rules:
 * - requires `pluginManager` and `hmr` (without `hmr`, setBundleEnabled only
 *   persists restart-required instead of swapping live providers);
 * - disable must return `application: "applied"` and change providers so the
 *   pre-disable `subprocess` is no longer serving;
 * - enable must return `application: "applied"`, and within providerTimeoutMs
 *   the three takeover providers and `workspaceChanges` must all match their
 *   pre-disable class names again (covers mountTakeover's deferred landing).
 *
 * @param {{
 *   manager: { setBundleEnabled: (name: string, enabled: boolean) => Promise<any> } | undefined,
 *   hmrPresent: boolean,
 *   readProviders: () => { subprocess: string, fs: string, directoryPicker: string },
 *   readWorkspaceChangesName: () => string,
 * }} runtime - runtime seams under test.
 * @param {{ name: string, providerTimeoutMs?: number, pollMs?: number }} options - bundle name and polling bounds.
 * @returns {Promise<{ ok: boolean, lines: string[] }>} verdict and evidence lines.
 */
export async function runBundleToggle(runtime, options) {
  /** @type {string[]} */
  const lines = [];
  const { manager } = runtime;
  if (manager === undefined || typeof manager.setBundleEnabled !== "function") {
    return { ok: false, lines: ["no pluginManager.setBundleEnabled available"] };
  }
  if (!runtime.hmrPresent) {
    return { ok: false, lines: ["hmr missing: setBundleEnabled cannot apply live (restart-required only)"] };
  }
  const providerTimeoutMs = options.providerTimeoutMs ?? 30_000;
  const pollMs = options.pollMs ?? 250;
  const before = runtime.readProviders();
  const beforeWc = runtime.readWorkspaceChangesName();
  lines.push(`before providers=${JSON.stringify(before)} workspaceChanges=${beforeWc}`);

  let off;
  try {
    off = await manager.setBundleEnabled(options.name, false);
  } catch (error) {
    lines.push(`disable threw: ${String(error)}`);
    return { ok: false, lines };
  }
  lines.push(`disable application=${String(off?.application)} changed=${String(off?.changed)}`);
  if (off?.error?.diagnostic !== undefined) lines.push(`disable diagnostic=${String(off.error.diagnostic)}`);
  if (Array.isArray(off?.warnings) && off.warnings.length > 0) lines.push(`disable warnings=${off.warnings.length}`);
  if (off?.application !== "applied" || off?.changed !== true) {
    lines.push("disable did not report applied with changed=true");
    return { ok: false, lines };
  }

  const whileOff = runtime.readProviders();
  lines.push(`disabled providers=${JSON.stringify(whileOff)} workspaceChanges=${runtime.readWorkspaceChangesName()}`);
  const upstreamBack = whileOff.subprocess !== before.subprocess
    && whileOff.subprocess !== "(missing)"
    && whileOff.subprocess !== "(error)";
  if (!upstreamBack) {
    lines.push(`expected outgoing subprocess provider to serve while disabled, got ${whileOff.subprocess}`);
    // Try to restore the bundle before reporting failure so a failed check
    // never leaves the throwaway profile disabled.
    try { await manager.setBundleEnabled(options.name, true); } catch { /* best effort */ }
    return { ok: false, lines };
  }

  let on;
  try {
    on = await manager.setBundleEnabled(options.name, true);
  } catch (error) {
    lines.push(`enable threw: ${String(error)}`);
    return { ok: false, lines };
  }
  lines.push(`enable application=${String(on?.application)} changed=${String(on?.changed)}`);
  if (on?.error?.diagnostic !== undefined) lines.push(`enable diagnostic=${String(on.error.diagnostic)}`);
  if (Array.isArray(on?.warnings) && on.warnings.length > 0) lines.push(`enable warnings=${on.warnings.length}`);
  if (on?.application !== "applied" || on?.changed !== true) {
    lines.push("enable did not report applied with changed=true");
    return { ok: false, lines };
  }

  /** @returns {boolean} whether the pre-disable providers are all back. */
  const restored = () => {
    const now = runtime.readProviders();
    const wc = runtime.readWorkspaceChangesName();
    return now.subprocess === before.subprocess
      && now.fs === before.fs
      && now.directoryPicker === before.directoryPicker
      && wc === beforeWc
      && wc !== "(missing)"
      && wc !== "(error)";
  };
  const deadline = Date.now() + providerTimeoutMs;
  while (!restored() && Date.now() < deadline) {
    await sleep(pollMs);
  }
  const afterOn = runtime.readProviders();
  const afterWc = runtime.readWorkspaceChangesName();
  lines.push(`enabled providers=${JSON.stringify(afterOn)} workspaceChanges=${afterWc}`);
  const ok = restored();
  lines.push(ok ? "toggle assertions passed" : "enable applied but pre-disable providers were not all restored in time");
  return { ok, lines };
}

/**
 * Run the toggle mode through the injected context and exit with its verdict.
 * @param {Context} scoped - context carrying pluginManager and hmr.
 * @param {ProbeConfig} config - probe config.
 * @param {(line: string) => void} emit - report writer.
 * @returns {Promise<void>} resolves after scheduling exit.
 */
async function toggle(scoped, config, emit) {
  let ok = false;
  try {
    // Best effort: a live session keeps the profile busy during the toggle,
    // matching the real Plugins-page interaction with open sessions.
    const controller = /** @type {any} */ (scoped.get("sessionController"));
    if (controller?.agents?.createSession !== undefined) {
      try {
        const created = await controller.agents.createSession({
          cwd: config.workspace,
          agentPreset: "standard",
          reusable: () => false,
        });
        emit(`HMRPROBE toggle session="${created.agentPreset ?? "?"}"`);
      } catch (error) {
        emit(`HMRPROBE session-error=${String(error)}`);
      }
    }
    const outcome = await runBundleToggle({
      manager: /** @type {any} */ (scoped.get("pluginManager")),
      hmrPresent: scoped.get("hmr") !== undefined,
      readProviders: () => providers(scoped),
      readWorkspaceChangesName: () => providersName(scoped, "workspaceChanges"),
    }, { name: config.name, providerTimeoutMs: config.providerTimeoutMs });
    for (const line of outcome.lines) emit(`HMRPROBE ${line}`);
    ok = outcome.ok;
  } catch (error) {
    emit(`HMRPROBE toggle-error=${String(error)}`);
  }
  emit(ok ? "HMRPROBE TOGGLE OK" : "HMRPROBE TOGGLE FAIL");
  setTimeout(() => process.exit(ok ? 0 : 1), 100);
}

/**
 * Run the one update and end the booted host with the probe's verdict.
 * @param {Context} scoped - context with the `hmr` service mounted.
 * @param {ProbeConfig} config - target bundle, session directory, and report path.
 * @param {(line: string) => void} emit - report writer.
 * @returns {Promise<void>} resolves after the report; the process exits.
 */
async function update(scoped, config, emit) {
  let ok = false;
  emit(`HMRPROBE hmr=${scoped.get("hmr") === undefined ? "missing" : "present"}`);
  emit(`HMRPROBE profileContext=${scoped.get("profileContext") === undefined ? "missing" : "present"}`);
  try {
    const controller = /** @type {any} */ (scoped.get("sessionController"));
    if (controller?.agents?.createSession === undefined) {
      emit("HMRPROBE session skipped: no sessionController");
    } else {
      const created = await controller.agents.createSession({
        cwd: config.workspace,
        agentPreset: "standard",
        reusable: () => false,
      });
      emit(`HMRPROBE session="${created.agentPreset ?? "?"}" id=${created.agent?.id ?? "?"}`);
    }
  } catch (error) {
    emit(`HMRPROBE session-error=${String(error)}`);
  }
  try {
    emit("HMRPROBE update starting");
    const manager = /** @type {any} */ (scoped.get("pluginManager"));
    if (manager === undefined) throw new Error("no pluginManager in the hmr child");
    const options = {
      ...(config.spec.length > 0 ? { spec: config.spec } : {}),
      ...(config.registry !== undefined && config.registry.length > 0 ? { registry: config.registry } : {}),
    };
    const updated = await manager.updateBundle(config.name, config.version, options);
    emit(`HMRPROBE update from=${updated.from} to=${updated.to} step=${updated.step}`);
    emit(
      `HMRPROBE result application=${updated.result.application} changed=${updated.result.changed} `
        + `stage=${updated.result.stage} error=${updated.result.error?.code ?? "null"}`,
    );
    if (updated.result.error?.diagnostic !== undefined) {
      emit(`HMRPROBE diagnostic=${updated.result.error.diagnostic}`);
    }
    if (updated.result.packageResult?.output !== undefined) {
      emit(`HMRPROBE pnpm=${updated.result.packageResult.output.slice(-400).replaceAll("\n", " | ")}`);
    }
    emit(`HMRPROBE restore=${updated.restore === undefined ? "null" : updated.restore.application}`);
    emit(`HMRPROBE providers-now=${JSON.stringify(providers(scoped))}`);
    ok = updated.result.application === "applied" && updated.restore === undefined;
    emit(ok ? "HMRPROBE UPDATE OK" : "HMRPROBE UPDATE FAIL");
  } catch (error) {
    emit(`HMRPROBE update-error=${String(error)}`);
    emit("HMRPROBE UPDATE FAIL");
  }
  setTimeout(() => process.exit(ok ? 0 : 1), 100);
}

/**
 * The probe entry: schedule the update from an injected `hmr` child, or read the
 * providers for the restart leg.
 * @param {Context} ctx - probe context.
 * @param {ProbeConfig} config - mode and report path.
 * @returns {void} the probe exits from a timer.
 */
export function apply(ctx, config) {
  const emit = reporter(config.report);
  if (config.mode === "verify") {
    setTimeout(() => {
      const read = providers(ctx);
      const ok = allPresent(read);
      emit(`HMRPROBE providers=${JSON.stringify(read)}`);
      emit(ok ? "HMRPROBE VERIFY OK" : "HMRPROBE VERIFY FAIL");
      setTimeout(() => process.exit(ok ? 0 : 1), 50);
    }, 500);
    return;
  }

  if (config.mode === "toggle") {
    let toggleMounted = false;
    let toggleFinished = false;
    ctx.inject(["hmr"], (scoped) => {
      toggleMounted = true;
      setTimeout(() => {
        void toggle(scoped, config, emit).finally(() => {
          toggleFinished = true;
        });
      }, 300);
    });
    setTimeout(() => {
      if (toggleMounted) return;
      emit("HMRPROBE hmr=never-mounted");
      emit("HMRPROBE TOGGLE FAIL");
      process.exit(1);
    }, 20000);
    setTimeout(() => {
      if (toggleFinished) return;
      emit("HMRPROBE toggle=timeout");
      emit("HMRPROBE TOGGLE FAIL");
      process.exit(1);
    }, 420000);
    return;
  }

  let mounted = false;
  let finished = false;
  ctx.inject(["hmr"], (scoped) => {
    mounted = true;
    // A timer, not a returned promise: apply() must not keep the loader waiting.
    setTimeout(() => {
      void update(scoped, config, emit).finally(() => {
        finished = true;
      });
    }, 300);
  });
  // If hmr never mounts the injected child never runs; report that instead of
  // leaving the CLI to its own timeout.
  setTimeout(() => {
    if (mounted) return;
    emit("HMRPROBE hmr=never-mounted");
    emit("HMRPROBE UPDATE FAIL");
    process.exit(1);
  }, 20000);
  // A wedged update must not leave the probe boot running forever.
  setTimeout(() => {
    if (finished) return;
    emit("HMRPROBE update=timeout");
    emit("HMRPROBE UPDATE FAIL");
    process.exit(1);
  }, 240000);
}
