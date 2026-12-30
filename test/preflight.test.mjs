/**
 * Assertion checks for the session-start sandbox preflight service.
 *
 * What matters: the warning carries the SAME composed remedy the refusals do
 * (the shared probe cache is where both read it), host workspaces stay silent,
 * a disabled service registers nothing, and a failing probe never fails the
 * session — advisory by construction.
 *
 * The checks run against `lib/preflight.js` with a fake `wsl.exe` (a POSIX
 * script, so the Windows legs skip) and a stand-in cordis context.
 *
 *   node test/preflight.test.mjs
 */

import { createImmediateChecks } from "./check-harness.mjs";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { after, test } from "node:test";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { Context } from "@deepseek-ai/cordis";
import { apply } from "../lib/preflight.js";
import { registerWslHost } from "../lib/environment-watch.js";
import { skillRootProblems } from "../lib/preflight.js";
import { hostSkillRootMappingAdvisory } from "../lib/preflight.js";
import { bwrapFailure } from "../lib/sandbox-core.js";

if (process.platform === "win32") {
  console.log("SKIP  preflight checks: the fake wsl.exe is a POSIX script");
  process.exit(0);
}

const dir = await mkdtemp(join(tmpdir(), "dsh-wsl-preflight-"));
const DISTRO_UNC = "\\\\wsl.localhost\\ubuntu\\home\\you\\proj";
const HOST_UNC = "C:\\Users\\you\\proj";

/**
 * A fake `wsl.exe`: the bwrap probe succeeds only once the named marker file
 * exists. The package-family probe is never scripted — a healthy or missing
 * verdict needs no family. The running-distro list always names `ubuntu`:
 * the load pass probes only a running distro, and these checks exercise its
 * verdicts, not its running gate (which has its own check below).
 * @param {string} name - the fake's file name under the scratch dir.
 * @param {string} marker - the marker file whose existence means "bwrap works".
 * @returns {Promise<string>} the fake's path.
 */
const fakeWsl = async (name, marker) => {
  const path = join(dir, name);
  await writeFile(path, `#!/bin/sh\ncase "$*" in *--running*) printf 'ubuntu\\r\\n'; exit 0 ;; esac\n[ -f "${marker}" ] && exit 0 || exit 1\n`, { mode: 0o755 });
  return path;
};

/**
 * A stand-in cordis context: records logs, captures the agent/created listener,
 * answers the live-agent sweep.
 * @param {Array<{id: string, session?: {header?: {cwd?: string | undefined}}}>} live - the sweep's agents.
 * @returns {{ logger: { debug: (m: string) => void, warn: (m: string) => void }, agents: { list: () => unknown[] }, on: (event: string, listener: (payload: unknown) => void) => () => boolean, warns: string[], debugs: string[], handlers: Record<string, (payload: unknown) => void>, fire: (payload: unknown, settleMs?: number) => Promise<void>, ctx: Record<string, unknown>, fs: unknown }}
 */
const fakeCtx = (live = []) => {
  /** @type {string[]} */
  const warns = [];
  /** @type {string[]} */
  const debugs = [];
  /** @type {Record<string, (payload: unknown) => void>} */
  const handlers = {};
  return {
    logger: {
      debug: (m) => debugs.push(m),
      warn: (m) => warns.push(m),
    },
    agents: { list: () => live },
    on: (event, listener) => {
      handlers[event] = listener;
      return () => true;
    },
    warns,
    debugs,
    handlers,
    /**
     * Fire one agent/created and wait for the advisory async check to settle:
     * polls until a log line lands, or a caller-named bound for the cases
     * whose right answer is silence.
     * @param {unknown} payload - the event payload.
     * @param {number} [settleMs] - wait at least this long when nothing logs.
     */
    async fire(payload, settleMs = 0) {
      handlers["agent/created"]?.(payload);
      for (let waited = 0; warns.length === 0 && debugs.length === 0 && waited < 2000; waited += 50) {
        await new Promise((resolve) => setTimeout(resolve, 50));
      }
      if (settleMs > 0) await new Promise((resolve) => setTimeout(resolve, settleMs));
    },
    ctx: /** @type {Record<string, unknown>} */ ({}),
    /** The preset's filesystem stand-in; undefined means the row mounted without one. */
    fs: undefined,
  };
};

// The stand-in carries the real handlers/logger/agents by closure; the object
// handed to apply() is wired to them through the same property references.
/**
 * Wire one stand-in into the shape `apply` consumes.
 * @param {ReturnType<typeof fakeCtx>} f - the stand-in.
 * @returns {Record<string, unknown>} the apply-ready context.
 */
const wireCtx = (f) => ({
  logger: f.logger,
  // The real context serves a service this row does not inject only through
  // `get`; a property read throws. The real-cordis check below pins that.
  /** @param {string} name - the service name. */
  get: (name) => name === "agents" ? f.agents : name === "fs" ? f.fs : undefined,
  on: f.on,
});

/**
 * `wireCtx`, plus an `execHosts` face so the WSL host registry is reachable.
 * @param {ReturnType<typeof fakeCtx>} f - the stand-in.
 * @param {object} execHosts - the registry carrier.
 * @returns {Record<string, unknown>} the apply-ready context.
 */
const wireCtxWithHosts = (f, execHosts) => ({
  ...wireCtx(f),
  get: (/** @type {string} */ name) => name === "execHosts" ? execHosts : /** @type {{ get: (name: string) => unknown }} */ (wireCtx(f)).get(name),
});

/**
 * A fake `wsl.exe` whose session-runtime probe prints one verdict word while
 * every other probe (the bwrap usability one included) succeeds.
 * @param {string} name - the fake's file name under the scratch dir.
 * @param {string} word - the probe answer: `ok`, `no-systemd`, ...
 * @returns {Promise<string>} the fake's path.
 */
const scriptedWsl = async (name, word) => {
  const path = join(dir, name);
  await writeFile(path, `#!/bin/sh\ncase "$*" in\n  *--running*) printf 'ubuntu\\r\\n' ;;\n  *loginctl*) printf '%s' "${word}" ;;\n  *) exit 0 ;;\nesac\n`, { mode: 0o755 });
  return path;
};

const { check, summary } = createImmediateChecks();

/**
 * Poll until a predicate holds or a deadline expires.
 * @param {() => boolean} predicate - condition to wait for.
 * @param {number} [timeoutMs] - upper bound in ms.
 * @returns {Promise<void>} resolves once true or timed out.
 */
const waitFor = async (predicate, timeoutMs = 2000) => {
  const deadline = Date.now() + timeoutMs;
  while (!predicate() && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
};

await check("a distro session with unusable bwrap warns with the shared remedy", async () => {
  const wslPath = await fakeWsl("wsl-prefail.exe", join(dir, "absent-1"));
  const f = fakeCtx();
  await apply(/** @type {never} */ (wireCtx(f)), { distro: "ubuntu", wslPath, sandbox: true });
  await f.fire({ agent: { id: "a1", session: { header: { cwd: DISTRO_UNC } } } });
  assert.equal(f.warns.length, 1, "exactly one advisory warning");
  const warning = f.warns[0] ?? "";
  assert.match(warning, /wsl-preflight: /, "the warning names its source");
  assert.match(warning, /scripts\/bootstrap\.sh ubuntu --install/, "the warning carries the remedy");
  assert.match(warning, /operator action: ask the user before running a remedy/, "the remedy is operator action, not the model's");
  assert.doesNotMatch(warning, /observed at session open|re-check with wsl_doctor/u, "the blocked message has no stale-observation tail");
  assert.equal(bwrapFailure(wslPath, "ubuntu") !== undefined, true, "the shared cache holds the same failure");
});

await check("a healthy distro session logs quiet debug, never warn", async () => {
  const marker = join(dir, "present-1");
  const wslPath = await fakeWsl("wsl-preok.exe", marker);
  await writeFile(marker, "");
  const f = fakeCtx();
  await apply(/** @type {never} */ (wireCtx(f)), { distro: "ubuntu", wslPath, sandbox: true });
  await f.fire({ agent: { id: "a2", session: { header: { cwd: DISTRO_UNC } } } });
  assert.deepEqual(f.warns, [], "a healthy distro must not warn");
  assert.equal(f.debugs.length > 0, true, "the verdict is still observable at debug level");
});

await check("a host workspace is silent", async () => {
  const wslPath = await fakeWsl("wsl-prehost.exe", join(dir, "absent-2"));
  const f = fakeCtx();
  await apply(/** @type {never} */ (wireCtx(f)), { distro: "ubuntu", wslPath, sandbox: true, startup: false });
  await f.fire({ agent: { id: "a3", session: { header: { cwd: HOST_UNC } } } }, 250);
  assert.deepEqual(f.warns, [], "a host session never warns about a distro sandbox");
  assert.deepEqual(f.debugs, [], "and it is not even probed");
});

await check("the load pass warns before any session opens", async () => {
  const wslPath = await fakeWsl("wsl-preload.exe", join(dir, "absent-load"));
  const f = fakeCtx();
  await apply(/** @type {never} */ (wireCtx(f)), { distro: "ubuntu", wslPath, sandbox: true });
  await waitFor(() => f.warns.length >= 1);
  assert.equal(f.warns.length, 1, "the load pass logs the verdict at mount, session or not");
  assert.match(f.warns[0] ?? "", /scripts\/bootstrap\.sh ubuntu --install/, "the load pass carries the same remedy");
});

await check("a session on the load-checked distro repeats only the entry, not the log line", async () => {
  const wslPath = await scriptedWsl("wsl-preloaddup.exe", "no-linger");
  const f = fakeCtx();
  /** @type {Array<{name: string, order: number, text: () => string}>} */
  const contexts = [];
  /** @type {(names: string[], install: (scope: { systemPrompt: { context: (entry: { name: string, order: number, text: () => string }) => unknown } }) => void) => void} */
  const injectPrompt = (_names, install) => install({ systemPrompt: { context: (entry) => contexts.push(entry) } });
  const agent = {
    id: "a17",
    session: { header: { cwd: DISTRO_UNC } },
    ctx: { inject: injectPrompt },
  };
  await apply(/** @type {never} */ (wireCtx(f)), { distro: "ubuntu", wslPath, sandbox: true });
  await waitFor(() => f.warns.length >= 1);
  assert.equal(f.warns.length, 1, "the load pass warned once");
  await f.fire({ agent }, 250);
  assert.equal(f.warns.length, 1, "the session announcement skips the duplicate log line");
  assert.equal(contexts.length, 1, "but the runtime-context entry still lands");
  assert.match(contexts[0]?.text() ?? "", /loginctl enable-linger/);
});

await check("startup: false keeps the checks to session open", async () => {
  const wslPath = await fakeWsl("wsl-preloadoff.exe", join(dir, "absent-loadoff"));
  const f = fakeCtx();
  await apply(/** @type {never} */ (wireCtx(f)), { distro: "ubuntu", wslPath, sandbox: true, startup: false });
  await new Promise((resolve) => setTimeout(resolve, 150));
  assert.deepEqual(f.warns, [], "an opted-out load pass stays silent at mount");
  await f.fire({ agent: { id: "a18", session: { header: { cwd: DISTRO_UNC } } } });
  assert.equal(f.warns.length, 1, "the session-open check still runs");
});

await check("a load pass without WSL degrades to debug", async () => {
  const f = fakeCtx();
  await apply(/** @type {never} */ (wireCtx(f)), { distro: "default", wslPath: join(dir, "no-such-wsl-load.exe"), sandbox: true });
  await waitFor(() => f.debugs.length > 0);
  assert.deepEqual(f.warns, [], "a missing WSL install is not the load pass's warning to give");
  assert.equal(f.debugs.length > 0, true, "it stays observable at debug level");
});

await check("the load pass leaves a stopped distro to the session-open check", async () => {
  // The running list answers EMPTY; every other probe would fail. The load
  // pass must not run them at all — a probe boots the stopped distro.
  const path = join(dir, "wsl-prestopped.exe");
  await writeFile(path, "#!/bin/sh\ncase \"$*\" in\n  *--running*) exit 0 ;;\n  *) exit 1 ;;\nesac\n", { mode: 0o755 });
  const f = fakeCtx();
  await apply(/** @type {never} */ (wireCtx(f)), { distro: "ubuntu", wslPath: path, sandbox: true });
  await waitFor(() => f.debugs.some((line) => /stopped/u.test(line)));
  assert.deepEqual(f.warns, [], "a stopped distro is not probed at load");
  assert.equal(f.debugs.some((line) => /stopped/u.test(line)), true, "the skip is observable at debug level");
  // The skip's debug line already satisfies fire's settle poll, so name a bound.
  await f.fire({ agent: { id: "a22", session: { header: { cwd: DISTRO_UNC } } } }, 250);
  assert.equal(f.warns.length, 1, "the session-open check still covers the distro");
});

await check("distro: default resolves the load pass's distro through wsl.exe -l -q", async () => {
  const path = join(dir, "wsl-preloaddefault.exe");
  // `-l -q` prints WSL's default distro; every probe (bwrap included) succeeds.
  await writeFile(path, "#!/bin/sh\ncase \"$*\" in\n  *-l*\" -q\"*|*\"-l -q\"*) printf 'wsl-fake-default\\n' ;;\n  *) exit 0 ;;\nesac\n", { mode: 0o755 });
  const f = fakeCtx();
  await apply(/** @type {never} */ (wireCtx(f)), { distro: "default", wslPath: path, sandbox: true });
  await waitFor(() => f.debugs.some((line) => /inside "wsl-fake-default"/.test(line)));
  assert.equal(f.debugs.length > 0, true, "the ready verdict is observable at debug level");
  assert.match(f.debugs[f.debugs.length - 1] ?? "", /inside "wsl-fake-default"/, "the verdict names the distro the list probe answered");
});

await check("a load pass and a session opening during it log exactly one line, either order", async () => {
  // A slow probe keeps the load pass in flight while the session fires, so both
  // continuations read the same single-flight verdict.
  const path = join(dir, "wsl-preslow.exe");
  // The running list answers at once (the load pass's gate); the probes sleep.
  await writeFile(path, "#!/bin/sh\ncase \"$*\" in *--running*) printf 'ubuntu\\r\\n'; exit 0 ;; esac\nsleep 0.6\nexit 1\n", { mode: 0o755 });
  const f = fakeCtx();
  /** @type {Array<{name: string, order: number, text: () => string}>} */
  const contexts = [];
  /** @type {(names: string[], install: (scope: { systemPrompt: { context: (entry: { name: string, order: number, text: () => string }) => unknown } }) => void) => void} */
  const injectPrompt = (_names, install) => install({ systemPrompt: { context: (entry) => contexts.push(entry) } });
  await apply(/** @type {never} */ (wireCtx(f)), { distro: "ubuntu", wslPath: path, sandbox: true });
  // Fired while the load pass's probes are still sleeping.
  f.handlers["agent/created"]?.({ agent: { id: "a19", session: { header: { cwd: DISTRO_UNC } }, ctx: { inject: injectPrompt } } });
  // The slow fake makes the composed failure several probes long (each sleeps),
  // so poll instead of a fixed sleep.
  for (let waited = 0; f.warns.length === 0 && waited < 8000; waited += 100) {
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  assert.equal(f.warns.length, 1, "the shared flight collapses the two announcements to one log line");
  assert.equal(contexts.length, 1, "the session entry still lands");
  assert.match(contexts[0]?.text() ?? "", /scripts\/bootstrap\.sh ubuntu --install/);
});

await check("successive sessions after the load pass stay at one log line, each with an entry", async () => {
  const wslPath = await scriptedWsl("wsl-premultisession.exe", "no-linger");
  const f = fakeCtx();
  /** @type {Array<{name: string, order: number, text: () => string}>} */
  const contexts = [];
  /** @type {(names: string[], install: (scope: { systemPrompt: { context: (entry: { name: string, order: number, text: () => string }) => unknown } }) => void) => void} */
  const injectPrompt = (_names, install) => install({ systemPrompt: { context: (entry) => contexts.push(entry) } });
  await apply(/** @type {never} */ (wireCtx(f)), { distro: "ubuntu", wslPath, sandbox: true });
  await new Promise((resolve) => setTimeout(resolve, 150));
  const second = { id: "a20", session: { header: { cwd: DISTRO_UNC } }, ctx: { inject: injectPrompt } };
  const third = { id: "a21", session: { header: { cwd: DISTRO_UNC } }, ctx: { inject: injectPrompt } };
  await f.fire({ agent: second }, 250);
  assert.equal(f.warns.length, 1, "the second session adds no log line");
  await f.fire({ agent: third }, 250);
  assert.equal(f.warns.length, 1, "the third session adds no log line either");
  assert.equal(contexts.length, 2, "each session still gets its own runtime-context entry");
});

await check("sandbox: false registers nothing at all", async () => {
  const wslPath = await fakeWsl("wsl-preoff.exe", join(dir, "absent-3"));
  const f = fakeCtx();
  await apply(/** @type {never} */ (wireCtx(f)), { distro: "ubuntu", wslPath, sandbox: false });
  await f.fire({ agent: { id: "a4", session: { header: { cwd: DISTRO_UNC } } } }, 250);
  assert.deepEqual(f.warns, [], "an opted-out service must not warn");
  assert.equal("agent/created" in f.handlers, false, "the listener is never registered");
});

await check("an already-live agent is swept on mount", async () => {
  const wslPath = await fakeWsl("wsl-presweep.exe", join(dir, "absent-4"));
  const f = fakeCtx([{ id: "early", session: { header: { cwd: DISTRO_UNC } } }]);
  await apply(/** @type {never} */ (wireCtx(f)), { distro: "ubuntu", wslPath, sandbox: true });
  await new Promise((resolve) => setTimeout(resolve, 150));
  assert.equal(f.warns.length, 1, "the sweep reaches sessions created before the mount");
});

await check("no default distro stays quiet at warn level", async () => {
  const f = fakeCtx();
  await apply(/** @type {never} */ (wireCtx(f)), { distro: "default", wslPath: join(dir, "no-such-wsl.exe"), sandbox: true });
  await f.fire({ agent: { id: "a5", session: { header: { cwd: DISTRO_UNC } } } }, 250);
  assert.deepEqual(f.warns, [], "a missing WSL install is not the preflight's warning to give");
  assert.equal(f.debugs.length > 0, true, "it stays observable at debug level");
});

await check("auto preflights the workspace's distro", async () => {
  const wslPath = await fakeWsl("wsl-preauto.exe", join(dir, "absent-auto"));
  const f = fakeCtx();
  await apply(/** @type {never} */ (wireCtx(f)), { distro: "", wslPath, sandbox: true });
  await f.fire({ agent: { id: "a9", session: { header: { cwd: DISTRO_UNC } } } });
  assert.equal(f.warns.length, 1, "the unusable bwrap is reported");
  assert.match(f.warns[0] ?? "", /scripts\/bootstrap\.sh ubuntu --install/, "the workspace's distro, not WSL's default, is named");
});

await check("a context without logger or agents survives, and a payload without an agent is silent", async () => {
  const wslPath = await fakeWsl("wsl-prebare.exe", join(dir, "absent-5"));
  const f = fakeCtx();
  const ctx = { on: f.on }; // no logger and no agents: both optional-context arms run
  await apply(/** @type {never} */ (ctx), { distro: "ubuntu", wslPath, sandbox: true });
  f.handlers["agent/created"]?.({ agent: undefined }); // an agent-less payload: the cwd scope exits early
  await new Promise((resolve) => setTimeout(resolve, 150));
});

await check("an omitted sandbox key defaults on, and the default wslPath fails to a plain remedy", async () => {
  // No `sandbox` key: the `?? true` default runs the preflight. No `wslPath`:
  // the `?? "wsl.exe"` default spawns a program that must not resolve — PATH
  // is stripped for the duration, so the shape is the same on every machine
  // (a real interop install would make the probe SUCCEED here and warn never
  // fires, which is correct behaviour and an untestable one).
  const f = fakeCtx();
  const savedPath = process.env.PATH;
  process.env.PATH = "/nonexistent-wsl-path";
  try {
    await apply(/** @type {never} */ (wireCtx(f)), { distro: "ubuntu", sandbox: true });
    await f.fire({ agent: { id: "a6", session: { header: { cwd: DISTRO_UNC } } } });
  } finally {
    process.env.PATH = savedPath;
  }
  assert.equal(f.warns.length, 1, "the default-on preflight still warns");
  assert.match(f.warns[0] ?? "", /"bubblewrap" package with the distro's package manager/, "no family means no fabricated direct command");
});

await check("a warn-only logger still warns; a debug-only logger still debugs", async () => {
  const failing = await fakeWsl("wsl-prewarnonly.exe", join(dir, "absent-6"));
  const warnOnly = fakeCtx();
  await apply(
    /** @type {never} */ ({ on: warnOnly.on, logger: { warn: warnOnly.logger.warn } }),
    { distro: "ubuntu", wslPath: failing, sandbox: true },
  );
  await warnOnly.fire({ agent: { id: "a7", session: { header: { cwd: DISTRO_UNC } } } });
  assert.equal(warnOnly.warns.length, 1, "warn lands without a debug method beside it");

  const marker = join(dir, "present-2");
  const healthy = await fakeWsl("wsl-predebugonly.exe", marker);
  await writeFile(marker, "");
  const debugOnly = fakeCtx();
  await apply(
    /** @type {never} */ ({ on: debugOnly.on, logger: { debug: debugOnly.logger.debug } }),
    { distro: "ubuntu", wslPath: healthy, sandbox: true },
  );
  await debugOnly.fire({ agent: { id: "a8", session: { header: { cwd: DISTRO_UNC } } } });
  assert.equal(debugOnly.debugs.length > 0, true, "debug lands without a warn method beside it");
});

await check("a usable bwrap but no Linger warns with the session remedy and fallback note under auto", async () => {
  const wslPath = await scriptedWsl("wsl-prelinger.exe", "no-linger");
  const f = fakeCtx();
  await apply(/** @type {never} */ (wireCtx(f)), { distro: "ubuntu", wslPath, sandbox: true });
  await f.fire({ agent: { id: "a10", session: { header: { cwd: DISTRO_UNC } } } });
  assert.equal(f.warns.length, 1, "exactly one advisory");
  assert.match(f.warns[0] ?? "", /wsl-preflight: /, "the warning names its source");
  assert.match(f.warns[0] ?? "", /loginctl enable-linger/, "the remedy is the session one");
  assert.match(f.warns[0] ?? "", /falling back to per-command bwrap confinement/, "auto names the fallback");
});

await check("sessionSandbox: true warns with the session remedy without the fallback note", async () => {
  const wslPath = await scriptedWsl("wsl-prelinger-strict.exe", "no-linger");
  const f = fakeCtx();
  await apply(/** @type {never} */ (wireCtx(f)), { distro: "ubuntu", wslPath, sandbox: true, sessionSandbox: true });
  await f.fire({ agent: { id: "a10b", session: { header: { cwd: DISTRO_UNC } } } });
  assert.equal(f.warns.length, 1, "exactly one advisory");
  assert.match(f.warns[0] ?? "", /loginctl enable-linger/);
  assert.doesNotMatch(f.warns[0] ?? "", /falling back to per-command bwrap confinement/);
});

await check("a non-systemd distro warns with the wsl.conf remedy", async () => {
  const wslPath = await scriptedWsl("wsl-presystemd.exe", "no-systemd");
  const f = fakeCtx();
  await apply(/** @type {never} */ (wireCtx(f)), { distro: "ubuntu", wslPath, sandbox: true });
  await f.fire({ agent: { id: "a11", session: { header: { cwd: DISTRO_UNC } } } });
  assert.equal(f.warns.length, 1);
  assert.match(f.warns[0] ?? "", /\[boot\] systemd=true/, "the remedy names the wsl.conf change");
});

await check("a usable session runtime stays quiet", async () => {
  const wslPath = await scriptedWsl("wsl-prehealthy.exe", "ok");
  const f = fakeCtx();
  await apply(/** @type {never} */ (wireCtx(f)), { distro: "ubuntu", wslPath, sandbox: true });
  await f.fire({ agent: { id: "a12", session: { header: { cwd: DISTRO_UNC } } } });
  assert.deepEqual(f.warns, [], "a usable environment must not warn");
  assert.equal(f.debugs.length > 0, true, "the verdict is still observable at debug level");
});

await check("sessionSandbox: false leaves the session prerequisites alone", async () => {
  const wslPath = await scriptedWsl("wsl-prenosession.exe", "no-linger");
  const f = fakeCtx();
  await apply(/** @type {never} */ (wireCtx(f)), { distro: "ubuntu", wslPath, sandbox: true, sessionSandbox: false });
  await f.fire({ agent: { id: "a13", session: { header: { cwd: DISTRO_UNC } } } });
  assert.deepEqual(f.warns, [], "an opted-out session runtime is not preflighted");
});

await check("a healthy session keeps the ready line in the log, not the transcript", async () => {
  const wslPath = await scriptedWsl("wsl-preready.exe", "ok");
  const f = fakeCtx();
  /** @type {Array<{name: string, order: number, text: () => string}>} */
  const contexts = [];
  /** @type {(names: string[], install: (scope: { systemPrompt: { context: (entry: { name: string, order: number, text: () => string }) => unknown } }) => void) => void} */
  const injectPrompt = (_names, install) => install({ systemPrompt: { context: (entry) => contexts.push(entry) } });
  const agent = {
    id: "a15",
    session: { header: { cwd: DISTRO_UNC } },
    ctx: { inject: injectPrompt },
  };
  await apply(/** @type {never} */ (wireCtx(f)), { distro: "ubuntu", wslPath, sandbox: true });
  await f.fire({ agent });
  assert.deepEqual(f.warns, [], "ready is confirmation, never a complaint");
  assert.equal(contexts.length, 0, "a ready verdict is not an action, so it is log-only");
  assert.equal(f.debugs.length > 0, true, "the ready verdict stays observable at debug level");
});

await check("sessionSandbox: false keeps the scoped ready line log-only", async () => {
  const wslPath = await fakeWsl("wsl-preready2.exe", join(dir, "present-ready2"));
  await writeFile(join(dir, "present-ready2"), "");
  const f = fakeCtx();
  /** @type {Array<{name: string, order: number, text: () => string}>} */
  const contexts = [];
  /** @type {(names: string[], install: (scope: { systemPrompt: { context: (entry: { name: string, order: number, text: () => string }) => unknown } }) => void) => void} */
  const injectPrompt2 = (_names, install) => install({ systemPrompt: { context: (entry) => contexts.push(entry) } });
  const agent = {
    id: "a16",
    session: { header: { cwd: DISTRO_UNC } },
    ctx: { inject: injectPrompt2 },
  };
  await apply(/** @type {never} */ (wireCtx(f)), { distro: "ubuntu", wslPath, sandbox: true, sessionSandbox: false });
  await f.fire({ agent });
  assert.deepEqual(f.warns, []);
  assert.equal(contexts.length, 0, "the scoped ready line does not enter model context either");
});

await check("the advisory also lands in the session runtime context", async () => {
  const wslPath = await scriptedWsl("wsl-precontext.exe", "no-linger");
  const f = fakeCtx();
  /** @type {Array<{name: string, order: number, text: () => string}>} */
  const contexts = [];
  /** @type {(names: string[], install: (scope: { systemPrompt: { context: (entry: { name: string, order: number, text: () => string }) => unknown } }) => void) => void} */
  const injectPrompt = (_names, install) => install({ systemPrompt: { context: (entry) => contexts.push(entry) } });
  const agent = {
    id: "a14",
    session: { header: { cwd: DISTRO_UNC } },
    ctx: { inject: injectPrompt },
  };
  await apply(/** @type {never} */ (wireCtx(f)), { distro: "ubuntu", wslPath, sandbox: true });
  await f.fire({ agent });
  assert.equal(f.warns.length, 1, "the log line still lands");
  assert.equal(contexts.length, 1, "one runtime-context entry");
  assert.equal(contexts[0]?.name, "wsl-preflight");
  assert.match(contexts[0]?.text() ?? "", /loginctl enable-linger/, "the entry carries the remedy");
  assert.match(contexts[0]?.text() ?? "", /operator action: ask the user before running a remedy/);
  assert.doesNotMatch(contexts[0]?.text() ?? "", /observed at session open|re-check with wsl_doctor/u);
});

await check("the mount sweep reads agents without an inject violation", async () => {
  // A real cordis context is the only place the guard exists: the fake used by
  // the checks above just answers the property. Read the service as a property
  // and cordis 4 throws "cannot get property \"agents\" without inject"; the
  // try/catch around the sweep would then hide it and never probe a session.
  let listed = 0;
  const host = {
    name: "preflight-host",
    /** @param {Context} ctx - the host plugin's context. */
    apply(ctx) {
      ctx.provide("agents", {
        /** @returns {never[]} an empty live-agent list, recording the sweep. */
        list() {
          listed += 1;
          return [];
        },
      });
    },
  };
  const ctx = new Context();
  await ctx.plugin(host);
  await ctx.plugin({
    name: "wsl-preflight",
    /** @param {Context} pluginCtx - the row's context. */
    apply(pluginCtx) {
      return apply(/** @type {never} */ (pluginCtx), { wslPath: "/bin/true" });
    },
  });
  assert.equal(listed, 1, "the mount sweep reached the live-agent list");
});

/**
 * A preset-filesystem stand-in for the skill-root check: `resolve` echoes the
 * path as the display path, `stat` answers from a set of directories, and
 * `listDir` refuses the named roots with the named code and lists the rest.
 * @param {{ directories: Set<string>, refusing: Map<string, string> }} script - which paths are directories and which roots refuse with which code.
 * @returns {{ listed: string[], resolve: (path: string) => Promise<{ displayPath: string }>, stat: (target: { displayPath: string }) => Promise<{ type: string } | undefined>, listDir: (target: { displayPath: string }) => Promise<never[]> }} the stand-in.
 */
const fakeSkillFs = (/** @type {{ directories: Set<string>, refusing: Map<string, string> }} */ script) => {
  /** @type {string[]} */
  const listed = [];
  return {
    listed,
    resolve: async (/** @type {string} */ path) => ({ displayPath: path }),
    stat: async (/** @type {{ displayPath: string }} */ target) => (script.directories.has(target.displayPath) ? { type: "directory" } : undefined),
    listDir: async (/** @type {{ displayPath: string }} */ target) => {
      listed.push(target.displayPath);
      const code = script.refusing.get(target.displayPath);
      if (code !== undefined) throw Object.assign(new Error(`cannot list "${target.displayPath}"`), { code });
      return [];
    },
  };
};

await check("skillRootProblems walks up to the .git ancestor and reads project and user roots", async () => {
  const fs = fakeSkillFs({ directories: new Set([join(DISTRO_UNC, ".git")]), refusing: new Map() });
  assert.deepEqual(await skillRootProblems(fs, DISTRO_UNC), [], "every root reads");
  assert.equal(fs.listed[0], join(DISTRO_UNC, ".dsh", "skills"), "the project roots come first");
  assert.equal(fs.listed[1], join(DISTRO_UNC, ".agents", "skills"));
  assert.equal(fs.listed.length, 4, "two project roots and the two user roots");
  const deep = fakeSkillFs({ directories: new Set(), refusing: new Map() });
  await skillRootProblems(deep, join(DISTRO_UNC, "a", "b"));
  assert.equal(deep.listed.length, 2, "no .git ancestor means no project roots, as upstream");
});

await check("skillRootProblems reads an absent root as empty and names every other failure with its code", async () => {
  const home = process.env.DSH_AGENTS_HOME ?? join(homedir(), ".agents");
  const dshHome = process.env.DSH_HOME ?? join(homedir(), ".dsh");
  const fs = fakeSkillFs({
    directories: new Set(),
    refusing: new Map([
      [join(dshHome, "skills"), "FS_NOT_FOUND"],
      [join(home, "skills"), "FS_IO_ERROR"],
    ]),
  });
  assert.deepEqual(await skillRootProblems(fs, DISTRO_UNC), [`${join(home, "skills")} (FS_IO_ERROR)`], "absent is fine; the failure names root and code");
});

await check("a skill root the filesystem cannot read is announced into the session, remedy included", async () => {
  const wslPath = await scriptedWsl("wsl-preskills.exe", "ok");
  const f = fakeCtx();
  const home = process.env.DSH_AGENTS_HOME ?? join(homedir(), ".agents");
  f.fs = fakeSkillFs({ directories: new Set(), refusing: new Map([[join(home, "skills"), "FS_IO_ERROR"]]) });
  /** @type {Array<{name: string, order: number, text: () => string}>} */
  const contexts = [];
  /** @type {(names: string[], install: (scope: { systemPrompt: { context: (entry: { name: string, order: number, text: () => string }) => unknown } }) => void) => void} */
  const injectPrompt = (_names, install) => install({ systemPrompt: { context: (entry) => contexts.push(entry) } });
  await apply(/** @type {never} */ (wireCtx(f)), { distro: "ubuntu", wslPath, sandbox: true, startup: false });
  await f.fire({ agent: { id: "a30", session: { header: { cwd: DISTRO_UNC } }, ctx: { inject: injectPrompt } } }, 300);
  const entry = contexts.map((c) => c.text()).find((text) => /skill roots cannot be read/u.test(text));
  assert.ok(entry, "the session's runtime context carries the skill-root advisory");
  assert.ok(entry.includes(`${join(home, "skills")} (FS_IO_ERROR)`), `the root and its code are named: ${entry}`);
  assert.match(entry, /\/wsl-doctor full/u, "the remedy is the doctor, not an installer");
  assert.match(entry, /bundled skills still are/u, "the advisory says what still works");
  assert.equal(f.warns.some((line) => /skill roots cannot be read/u.test(line)), true, "the log carries the same line");
});

await check("an absent skill root announces nothing", async () => {
  const wslPath = await scriptedWsl("wsl-preskillsabsent.exe", "ok");
  const f = fakeCtx();
  const dshHome = process.env.DSH_HOME ?? join(homedir(), ".dsh");
  const home = process.env.DSH_AGENTS_HOME ?? join(homedir(), ".agents");
  f.fs = fakeSkillFs({ directories: new Set(), refusing: new Map([[join(dshHome, "skills"), "FS_NOT_FOUND"], [join(home, "skills"), "FS_NOT_DIRECTORY"]]) });
  /** @type {Array<{name: string, order: number, text: () => string}>} */
  const contexts = [];
  /** @type {(names: string[], install: (scope: { systemPrompt: { context: (entry: { name: string, order: number, text: () => string }) => unknown } }) => void) => void} */
  const injectPrompt = (_names, install) => install({ systemPrompt: { context: (entry) => contexts.push(entry) } });
  await apply(/** @type {never} */ (wireCtx(f)), { distro: "ubuntu", wslPath, sandbox: true, startup: false });
  await f.fire({ agent: { id: "a31", session: { header: { cwd: DISTRO_UNC } }, ctx: { inject: injectPrompt } } }, 300);
  assert.deepEqual(contexts, [], "a missing skill root is no session advisory");
  assert.equal(f.warns.some((line) => /skill roots/u.test(line)), false, "nor a warning");
});

await check("the skill-root notice uses its own name and never clobbers the blocking bwrap warning", async () => {
  const wslPath = await fakeWsl("wsl-preboth.exe", join(dir, "absent-both"));
  const f = fakeCtx();
  const home = process.env.DSH_AGENTS_HOME ?? join(homedir(), ".agents");
  f.fs = fakeSkillFs({ directories: new Set(), refusing: new Map([[join(home, "skills"), "FS_IO_ERROR"]]) });
  /** @type {Map<string, { name: string, order: number, text: () => string }>} */
  const contexts = new Map();
  /** @type {(names: string[], install: (scope: { systemPrompt: { context: (entry: { name: string, order: number, text: () => string }) => unknown } }) => void) => void} */
  const injectPrompt = (_names, install) => install({
    systemPrompt: {
      context: (entry) => {
        contexts.set(entry.name, entry);
        return () => { contexts.delete(entry.name); };
      },
    },
  });
  await apply(/** @type {never} */ (wireCtx(f)), { distro: "ubuntu", wslPath, sandbox: true, startup: false });
  await f.fire({ agent: { id: "a32", session: { header: { cwd: DISTRO_UNC } }, ctx: { inject: injectPrompt } } }, 300);
  assert.equal(contexts.size, 2, "both notices stay registered: one name per contribution");
  const blocking = contexts.get("wsl-preflight");
  const skills = contexts.get("wsl-preflight-skill-roots");
  assert.ok(blocking, "the blocking sandbox warning keeps its established name");
  assert.match(blocking.text(), /bwrap is not usable|scripts\/bootstrap\.sh/u, "the bwrap warning still carries its remedy");
  assert.ok(skills, "the skill-root failure has a distinct name");
  assert.match(skills.text(), /skill roots cannot be read/u);
  assert.equal([...contexts.keys()].filter((name) => name === "wsl-preflight").length, 1, "the skill notice did not overwrite the sandbox warning");
  assert.equal(f.warns.some((line) => /skill roots cannot be read/u.test(line)), true);
  assert.equal(f.warns.some((line) => /bwrap is not usable/u.test(line)), true);
});

test("hostSkillRootMappingAdvisory reports only distro-native sessions and only unmapped existing roots", () => {
  const env = { DSH_AGENTS_HOME: "/opt/agents" };
  const agentsRoot = join("/opt/agents", "skills");
  assert.equal(hostSkillRootMappingAdvisory(false, env, "/home/u", (p) => p === agentsRoot), undefined, "a Host session reads host roots through the host fs; no mapping needed");
  assert.equal(hostSkillRootMappingAdvisory(true, env, "/home/u", () => false), undefined, "nothing unmapped exists");
  const advisory = hostSkillRootMappingAdvisory(true, env, "/home/u", (p) => p === agentsRoot);
  assert.match(advisory ?? "", /no-wsl-mount-mapping/u);
  assert.match(advisory ?? "", /DSH_AGENTS_HOME/u, "the remedy is in the advisory");
});

test("a distro-native session is told which host skill roots have no /mnt mapping", async () => {
  // A Layer B placeholder workspace: the header cwd is a Windows placeholder
  // path that maps through the store, which is what marks the session distro-native.
  const store = join(dir, "store");
  const placeholder = join(store, "0123456789abcdef", "project");
  mkdirSync(placeholder, { recursive: true });
  writeFileSync(join(store, "0123456789abcdef.json"), JSON.stringify({ host: "wsl-ubuntu", cwd: "/home/u/project", directory: "project" }));
  const wslPath = await fakeWsl("wsl-preloadmap.exe", join(dir, "absent-map"));
  const f = fakeCtx();
  /** @type {Array<{name: string, order: number, text: () => string}>} */
  const contexts = [];
  /** @type {(names: string[], install: (scope: { systemPrompt: { context: (entry: { name: string, order: number, text: () => string }) => unknown } }) => void) => void} */
  const injectPrompt = (_names, install) => install({ systemPrompt: { context: (entry) => contexts.push(entry) } });
  const previous = process.env.DSH_AGENTS_HOME;
  // The provider reads `<DSH_AGENTS_HOME>/skills`: an existing POSIX root with no
  // drive letter is exactly the unmapped root the advisory names.
  mkdirSync(join(dir, "skills"));
  process.env.DSH_AGENTS_HOME = dir;
  try {
    await apply(/** @type {never} */ (wireCtx(f)), { distro: "ubuntu", wslPath, sandbox: true, remoteWorkspaceStore: store });
    await f.fire({ agent: { id: "a-map", session: { header: { cwd: placeholder } }, ctx: { inject: injectPrompt } } }, 250);
    // Gate on the condition, not a timer: under a full-suite load the fake-wsl
    // probes can outlast any fixed delay, so poll for the entry itself.
    await waitFor(() => contexts.some((candidate) => candidate.name === "wsl-preflight-skill-roots-mapping"));
    const entry = contexts.find((candidate) => candidate.name === "wsl-preflight-skill-roots-mapping");
    assert.ok(entry, "the mapping notice landed in the session");
    assert.match(entry.text(), /no-wsl-mount-mapping/u);
  } finally {
    if (previous === undefined) delete process.env.DSH_AGENTS_HOME;
    else process.env.DSH_AGENTS_HOME = previous;
  }
});

test("a placeholder host registered under a custom handle resolves its distro through the registry", async () => {
  const store = join(dir, "store-custom");
  const placeholder = join(store, "0123456789abcdef", "project");
  mkdirSync(placeholder, { recursive: true });
  writeFileSync(join(store, "0123456789abcdef.json"), JSON.stringify({ host: "my-distro", cwd: "/home/u/project", directory: "project" }));
  const execHosts = { list: () => [{ handle: "my-distro" }] };
  registerWslHost(execHosts, "my-distro", "ubuntu");
  // The fake wsl.exe appends every argv to a log so the distro actually probed can be asserted.
  const wslPath = join(dir, "wsl-precustom.exe");
  await writeFile(wslPath, '#!/bin/sh\nprintf "%s\\n" "$*" >> "' + join(dir, 'custom-invocations.log') + '"\ncase "$*" in\n  *--running*) printf "ubuntu\\r\\n" ;;\n  *loginctl*) printf "ok" ;;\n  *) exit 0 ;;\nesac\n', { mode: 0o755 });
  const f = fakeCtx();
  try {
    await apply(/** @type {never} */ (wireCtxWithHosts(f, execHosts)), { distro: "", wslPath, sandbox: true, remoteWorkspaceStore: store });
    await f.fire({ agent: { id: "a-custom", session: { header: { cwd: placeholder } }, ctx: { inject: () => {} } } });
    const log = () => join(dir, "custom-invocations.log");
    // Gate on the condition, never a fixed delay: poll until the log names the distro.
    await waitFor(() => existsSync(log()) && readFileSync(log(), "utf8").includes("-d ubuntu"));
    const invocations = readFileSync(log(), "utf8").split(/\r?\n/u).filter((line) => line.length > 0);
    assert.ok(!invocations.some((args) => /-d my-distro/u.test(args)), "the handle itself is never mistaken for the distro");
  } finally {
    rmSync(store, { recursive: true, force: true });
  }
});

// `node:test` runs the queued test() bodies while this module is still
// evaluating, so a top-level `await rm(dir)` here races them and can delete a
// test's scratch directory mid-flight (observed as a flaky mapping notice).
// The after() hook runs once every test has settled.
after(async () => {
  await rm(dir, { recursive: true, force: true });
  summary("preflight");
});
