/**
 * Assertion checks for the session-scoped runtime registry (ADR 0001): the
 * refcount, the unit name and prefix composition, the mode-specific mounts,
 * and the close-then-stop teardown. The agent factory and the scope stopper
 * are injected, so no systemd or distro is touched.
 *
 *   node test/session-runtime.test.mjs
 */

import { createCheckHarness } from "./check-harness.mjs";
import assert from "node:assert/strict";
import { mock } from "node:test";
import { dirname } from "node:path";
import { Context } from "@deepseek-ai/cordis";
import { SessionRuntimes, resetSessionNativeVerdicts, setSessionNativeAgent } from "../lib/session-runtime.js";
import { agentScriptPath } from "../lib/agent-shared.js";
import { NATIVE_DEMOTION_MS } from "../lib/native-verdict.js";
import { ORPHAN_RUNTIME_IDLE_MS, ORPHAN_SWEEP_MS, ProviderRuntimeBook, SessionEndWatch, orphanedSessions, wslWritableRoots } from "../lib/provider-common.js";
import { posixToUnc, toLinuxPath } from "../lib/paths.js";
import { AGENT_PRIVATE_RUN_DIR, AGENT_READONLY_PRIVATE_RUN_DIR, prefixPrivateRunDir } from "../lib/bwrap.js";

const { check, runChecks } = createCheckHarness();

/**
 * A registry over recording fakes.
 * @returns {{ registry: SessionRuntimes, spawns: Array<{ distro: string, wslPath: string, scriptPath: string, argvPrefix: string[], idleMs: number, leaseMs: number, signalable: boolean }>, stops: Array<{ wslPath: string, distro: string, unit: string }>, closes: number, events: string[] }} the wiring.
 */
const harness = () => {
  /** @type {Array<{ distro: string, wslPath: string, scriptPath: string, argvPrefix: string[], idleMs: number, leaseMs: number, signalable: boolean }>} */
  const spawns = [];
  /** @type {Array<{ wslPath: string, distro: string, unit: string }>} */
  const stops = [];
  /** @type {string[]} */
  const events = [];
  const state = { spawns, stops, events, closes: 0 };
  const registry = new SessionRuntimes({
    spawnAgent: (options) => {
      spawns.push(options);
      return /** @type {import("../lib/agent.js").WslAgent} */ (/** @type {unknown} */ ({
        // The real resident stamps its construction time the same way.
        lastActivityAt: Date.now(),
        close: async () => {
          state.closes += 1;
          events.push("close");
        },
      }));
    },
    stopScope: (options) => {
      stops.push(options);
      events.push("stop");
    },
    token: () => `tok${spawns.length + 1}`,
  });
  return { registry, ...state };
};

/** One workspace-write request; individual checks override what they need. */
const request = {
  distro: "ubuntu",
  wslPath: "wsl.exe",
  workspaceRoot: "/home/andy/proj",
  mode: "workspace-write",
  maskWindowsDrive: false,
  sessionId: "session-a",
};

check("writableRoots are part of the key and bind inside the scope", async () => {
  const { registry, spawns } = harness();
  const plain = registry.acquire(request);
  const granted = registry.acquire({ ...request, writableRoots: ["/home/andy/.npm", "/home/andy/.cache"] });
  assert.notEqual(plain, granted, "a different mount table is a different runtime");
  assert.equal(spawns.length, 2, "the granted runtime spawned separately");
  const prefix = spawns[1]?.argvPrefix ?? [];
  const bwrap = prefix.indexOf("bwrap");
  assert.ok(bwrap > 0, "the mount profile follows the scope prefix");
  assert.deepEqual(prefix.slice(-12), [
    "--bind", "/home/andy/proj", "/home/andy/proj",
    "--bind", "/home/andy/.npm", "/home/andy/.npm",
    "--bind", "/home/andy/.cache", "/home/andy/.cache",
    "--tmpfs", "/tmp/.dsh-wsl-agent",
    "--",
  ]);
  assert.equal(registry.acquire({ ...request, writableRoots: ["/home/andy/.npm", "/home/andy/.cache"] }), granted, "the same roots reuse the runtime");
});

check("socket masks are part of the key and bind inside the scope", async () => {
  const { registry, spawns } = harness();
  const masks = ["/run/user/1000/bus", "/run/dbus/system_bus_socket"];
  const plain = registry.acquire(request);
  const masked = registry.acquire({ ...request, socketMasks: masks });
  assert.notEqual(plain, masked, "a different socket mount table is a different runtime");
  const prefix = spawns[1]?.argvPrefix ?? [];
  const bwrap = prefix.indexOf("bwrap");
  assert.ok(bwrap > 0, "the mount profile follows the scope prefix");
  for (const socket of masks) {
    const index = prefix.indexOf(socket);
    assert.ok(index > 0, `${socket} is in the profile`);
    assert.deepEqual(prefix.slice(index - 2, index + 1), ["--ro-bind", "/dev/null", socket]);
  }
  assert.equal(prefix[prefix.length - 1], "--", "the command separator is last");
  assert.equal(registry.acquire({ ...request, socketMasks: masks }), masked, "the same masks reuse the runtime");
});

check("maskInterop is part of the key and shadows /run/WSL", async () => {
  const { registry, spawns } = harness();
  const plain = registry.acquire(request);
  const masked = registry.acquire({ ...request, maskInterop: true });
  assert.notEqual(plain, masked, "a different interop mount table is a different runtime");
  const prefix = spawns[1]?.argvPrefix ?? [];
  const index = prefix.indexOf("/run/WSL");
  assert.ok(index > 0, "the interop transport is in the profile");
  assert.deepEqual(prefix.slice(index - 1, index + 3), ["--tmpfs", "/run/WSL", "--remount-ro", "/run/WSL"]);
  assert.equal(registry.acquire({ ...request, maskInterop: true }), masked, "the same mask reuses the runtime");
});

check("deny masks are part of the key and land inside the scope", async () => {
  const { registry, spawns } = harness();
  const masks = { dirs: ["/home/andy/.ssh"], files: ["/home/andy/.git-credentials"] };
  const plain = registry.acquire(request);
  const denied = registry.acquire({ ...request, denyMasks: masks });
  assert.notEqual(plain, denied, "a different deny table is a different runtime");
  const prefix = spawns[1]?.argvPrefix ?? [];
  const dir = prefix.indexOf("/home/andy/.ssh");
  assert.ok(dir > 0, "the denied directory is in the profile");
  assert.deepEqual(prefix.slice(dir - 1, dir + 2), ["--tmpfs", "/home/andy/.ssh", "--remount-ro"]);
  const file = prefix.indexOf("/home/andy/.git-credentials");
  assert.deepEqual(prefix.slice(file - 2, file + 1), ["--ro-bind", "/dev/null", "/home/andy/.git-credentials"]);
  assert.equal(prefix[prefix.length - 1], "--", "the command separator is last");
  assert.equal(registry.acquire({ ...request, denyMasks: masks }), denied, "the same masks reuse the runtime");
});

check("unshareNet, readonlySubpaths, and sessionLimits partition the runtime key and reach the prefix", async () => {
  const { registry, spawns } = harness();
  const base = registry.acquire(request);
  const netNone = registry.acquire({ ...request, unshareNet: true });
  const roSub = registry.acquire({ ...request, readonlySubpaths: ["/home/andy/proj/.git/hooks"] });
  const limited = registry.acquire({ ...request, sessionLimits: { memoryHigh: "2G", tasksMax: 256 } });
  assert.notEqual(base.key, netNone.key);
  assert.notEqual(base.key, roSub.key);
  assert.notEqual(base.key, limited.key);
  assert.notEqual(netNone.key, roSub.key);
  assert.equal((spawns[1]?.argvPrefix ?? []).includes("--unshare-net"), true);
  assert.ok((spawns[2]?.argvPrefix ?? []).includes("/home/andy/proj/.git/hooks"));
  const hookIdx = (spawns[2]?.argvPrefix ?? []).indexOf("/home/andy/proj/.git/hooks");
  assert.deepEqual(spawns[2]?.argvPrefix.slice(hookIdx - 1, hookIdx + 2), ["--ro-bind", "/home/andy/proj/.git/hooks", "/home/andy/proj/.git/hooks"]);
  assert.equal((spawns[3]?.argvPrefix ?? []).includes("--property=MemoryHigh=2G"), true);
  assert.equal((spawns[3]?.argvPrefix ?? []).includes("--property=TasksMax=256"), true);
  assert.equal(registry.acquire({ ...request, unshareNet: true }), netNone, "same unshareNet reuses runtime");
  assert.equal(registry.acquire({ ...request, sessionLimits: { memoryHigh: "2G", tasksMax: 256 } }), limited, "same limits reuse runtime");
  await registry.disposeAll();
});

check("the same key is one runtime, refcounted, with the scope + mount prefix", async () => {
  const { registry, spawns, stops, events } = harness();
  const first = registry.acquire(request);
  const second = registry.acquire({ ...request });
  assert.equal(first, second, "the same key addresses the same runtime");
  assert.equal(first.refs, 2);
  assert.equal(spawns.length, 1, "the second acquire did not spawn");
  assert.equal(first.unit, "dsh-wsl-ubuntu-tok1");
  assert.deepEqual(spawns[0]?.argvPrefix.slice(0, 7), [
    "systemd-run", "--user", "--scope", "--quiet", "--unit", "dsh-wsl-ubuntu-tok1", "--",
  ]);
  assert.equal(spawns[0]?.idleMs, 0, "the runtime lives for the session, not an idle window");
  assert.equal(spawns[0]?.leaseMs, 0);
  assert.equal(spawns[0]?.signalable, true, "no PID namespace, so the agent stays cancellable");
  const prefix = spawns[0]?.argvPrefix ?? [];
  const bwrap = prefix.indexOf("bwrap");
  assert.ok(bwrap > 0, "the mount profile follows the scope prefix");
  assert.equal(prefix.includes("--unshare-pid"), false, "the session runtime has no PID namespace");
  assert.deepEqual(prefix.slice(bwrap), [
    "bwrap", "--ro-bind", "/", "/", "--dev", "/dev", "--proc", "/proc", "--die-with-parent",
    "--bind", "/tmp", "/tmp", "--bind", "/var/tmp", "/var/tmp", "--bind", "/dev/shm", "/dev/shm", "--bind", "/home/andy/proj", "/home/andy/proj", "--tmpfs", "/tmp/.dsh-wsl-agent", "--",
  ]);
  await registry.release(first.key);
  assert.equal(events.length, 0, "one holder still keeps the runtime alive");
  await registry.release(first.key);
  assert.deepEqual(events, ["close", "stop"], "the last release closes, then stops the scope");
  assert.equal(stops[0]?.unit, first.unit);
});

check("different sessions in one workspace have separate runtimes and lifetimes", async () => {
  const { registry, spawns, stops } = harness();
  const first = registry.acquire(request);
  const second = registry.acquire({ ...request, sessionId: "session-b" });
  assert.notEqual(first.key, second.key);
  assert.notEqual(first.unit, second.unit);
  assert.equal(spawns.length, 2);
  await registry.release(first.key);
  assert.deepEqual(stops.map((entry) => entry.unit), [first.unit]);
  await registry.release(second.key);
  assert.deepEqual(stops.map((entry) => entry.unit), [first.unit, second.unit]);
});

check("missing or empty session identifiers do not share runtimes", async () => {
  const { registry, spawns } = harness();
  const first = registry.acquire({ ...request, sessionId: "" });
  const second = registry.acquire({ ...request, sessionId: "" });
  const third = registry.acquire({ ...request, sessionId: undefined });
  assert.notEqual(first.key, second.key);
  assert.notEqual(second.key, third.key);
  assert.equal(spawns.length, 3);
  await registry.disposeAll();
});

check("danger-full-access keeps the scope but no mounts", async () => {
  const { registry, spawns } = harness();
  const entry = registry.acquire({ ...request, mode: "danger-full-access" });
  const prefix = spawns[0]?.argvPrefix ?? [];
  assert.equal(prefix.includes("bwrap"), false, "an approved escalation is not mount-confined");
  assert.deepEqual(prefix.slice(0, 7), ["systemd-run", "--user", "--scope", "--quiet", "--unit", entry.unit, "--"]);
  await registry.release(entry.key);
});

check("read-only mounts neither /tmp nor the workspace, and mounts a private tmpfs for the resident run dir", async () => {
  const { registry, spawns } = harness();
  const entry = registry.acquire({ ...request, mode: "read-only" });
  const prefix = spawns[0]?.argvPrefix ?? [];
  assert.deepEqual(prefix.slice(0, 7), ["systemd-run", "--user", "--scope", "--quiet", "--unit", entry.unit, "--"]);
  assert.equal(prefix.includes("/tmp"), false);
  assert.equal(prefix.includes("/home/andy/proj"), false);
  assert.equal(prefix.includes("--unshare-pid"), false);
  assert.equal(prefix.includes(AGENT_PRIVATE_RUN_DIR), false, "the /tmp private run dir is never mounted under read-only's EROFS root");
  assert.deepEqual(
    prefix.slice(prefix.indexOf(AGENT_READONLY_PRIVATE_RUN_DIR) - 1, prefix.indexOf(AGENT_READONLY_PRIVATE_RUN_DIR) + 2),
    ["--tmpfs", AGENT_READONLY_PRIVATE_RUN_DIR, "--"],
    "the private run tmpfs is the last mount before `--`, so masks and root order are untouched",
  );
  assert.equal(prefixPrivateRunDir(prefix), AGENT_READONLY_PRIVATE_RUN_DIR, "prefixPrivateRunDir finds the read-only tmpfs so DSH_AGENT_RUN_DIR points at it");
  await registry.release(entry.key);
});

check("workspace-write keeps AGENT_PRIVATE_RUN_DIR and prefixPrivateRunDir detects both layouts", async () => {
  const { registry, spawns } = harness();
  const ww = registry.acquire({ ...request, mode: "workspace-write" });
  const ro = registry.acquire({ ...request, mode: "read-only" });
  const wwPrefix = spawns[0]?.argvPrefix ?? [];
  const roPrefix = spawns[1]?.argvPrefix ?? [];
  assert.equal(prefixPrivateRunDir(wwPrefix), AGENT_PRIVATE_RUN_DIR);
  assert.equal(prefixPrivateRunDir(roPrefix), AGENT_READONLY_PRIVATE_RUN_DIR);
  assert.equal(roPrefix.includes(AGENT_PRIVATE_RUN_DIR), false);
  assert.equal(wwPrefix.includes(AGENT_READONLY_PRIVATE_RUN_DIR), false);
  await registry.release(ww.key);
  await registry.release(ro.key);
});

check("the mask is part of the key and the profile", async () => {
  const { registry, spawns } = harness();
  const visible = registry.acquire(request);
  const masked = registry.acquire({ ...request, maskWindowsDrive: true });
  assert.notEqual(visible.key, masked.key, "a masked runtime is a different runtime");
  assert.notEqual(visible.unit, masked.unit);
  assert.equal(spawns.length, 2);
  assert.equal((spawns[1]?.argvPrefix ?? []).includes("--tmpfs"), true, "the masked profile shadows /mnt");
  await registry.disposeAll();
});

check("a masked session can start the shell agent after hiding the Windows drive", async () => {
  const { registry, spawns } = harness();
  const entry = registry.acquire({ ...request, maskWindowsDrive: true });
  const prefix = spawns[0]?.argvPrefix ?? [];
  const source = dirname(toLinuxPath(agentScriptPath));
  const entryDir = `${AGENT_PRIVATE_RUN_DIR}/entry`;
  const sourceBind = prefix.indexOf(source);
  const windowsDriveMask = prefix.findIndex((value, index) => value === "--tmpfs" && prefix[index + 1] === "/mnt");

  assert.deepEqual(prefix.slice(sourceBind - 1, sourceBind + 2), ["--ro-bind", source, entryDir]);
  assert.ok(sourceBind < windowsDriveMask, "the shell entry is rebound before /mnt is hidden");
  assert.equal(spawns[0]?.scriptPath, `${entryDir}/wsl-agent.sh`);
  await registry.release(entry.key);
});

check("an explicit lease is independent of the idle close", async () => {
  const { registry, spawns } = harness();
  const entry = registry.acquire({ ...request, leaseMs: 720000 });
  assert.equal(spawns[0]?.leaseMs, 720000);
  assert.equal(spawns[0]?.idleMs, 0);
  await registry.release(entry.key);
});

check("disposeAll tears down every runtime, and an unknown release is a no-op", async () => {
  const { registry, spawns, stops, events } = harness();
  registry.acquire(request);
  registry.acquire({ ...request, mode: "read-only" });
  assert.equal(spawns.length, 2);
  await registry.disposeAll();
  assert.equal(stops.length, 2);
  assert.deepEqual(events, ["close", "stop", "close", "stop"]);
  await registry.release("not-a-key");
  assert.equal(stops.length, 2, "releasing an unknown key changes nothing");
});

check("a different wslPath is a different runtime", async () => {
  const { registry, spawns } = harness();
  const plain = registry.acquire(request);
  const custom = registry.acquire({ ...request, wslPath: "C:\\custom\\wsl.exe" });
  assert.notEqual(plain, custom, "the transport is part of the runtime identity");
  assert.equal(spawns.length, 2);
  assert.deepEqual(spawns.map((entry) => entry.wslPath), ["wsl.exe", "C:\\custom\\wsl.exe"]);
  await registry.disposeAll();
});

check("the native entry is registered per transport", async () => {
  const native = "/home/u/.local/lib/dsh-wsl/agent/transport/dsh-wsl-agent";
  const digest = "e".repeat(64);
  const custom = "C:\\custom\\wsl.exe";
  setSessionNativeAgent("ze-transport-native", native, digest, custom);
  try {
    const registry = new SessionRuntimes({ stopScope: () => {} });
    const customEntry = registry.acquire({ distro: "ze-transport-native", wslPath: custom, workspaceRoot: "/home/u/proj", mode: "workspace-write" });
    assert.equal((await customEntry.agent.prepare?.())?.scriptPath, native, "the custom transport finds its own entry");
    const defaultEntry = registry.acquire({ distro: "ze-transport-native", wslPath: "wsl.exe", workspaceRoot: "/home/u/proj", mode: "workspace-write" });
    assert.equal(await defaultEntry.agent.prepare?.(), undefined, "the default transport does not inherit it");
    await registry.disposeAll();
  } finally {
    setSessionNativeAgent("ze-transport-native", "", "", custom);
  }
});

check("a distro with a native entry spawns it without sh and with USR1 off", async () => {
  const native = "/home/u/.local/lib/dsh-wsl/agent/abc/dsh-wsl-agent";
  const digest = "c".repeat(64);
  setSessionNativeAgent("ubuntu", native, digest, "wsl.exe");
  try {
    const registry = new SessionRuntimes({ stopScope: () => {} });
    const entry = registry.acquire({ distro: "ubuntu", wslPath: "wsl.exe", workspaceRoot: "/home/u/proj", mode: "workspace-write" });
    const prepared = await entry.agent.prepare?.();
    assert.equal(prepared?.scriptPath, native, "the native binary is the prepared entrypoint");
    assert.equal(prepared?.expectedDigest, digest, "the HELLO must present the copied binary's sha256");
    assert.equal(prepared?.signalable, false, "the native reads KILL frames; USR1 would kill it");
    assert.equal(prepared?.serialRequests, false, "the native agent serves requests concurrently");
    assert.equal(entry.agent.scriptPath.endsWith("wsl-agent.sh"), true, "the shell entry remains the fallback");
    entry.agent.onStart?.({ ok: false, native: true });
    assert.equal(await entry.agent.prepare?.(), undefined, "a failed native start declines on the next start");
    await registry.release(entry.key);
  } finally {
    setSessionNativeAgent("ubuntu", "", "", "wsl.exe");
  }
});

check("the session runtime demotes native on evidence and retries after the window", async () => {
  const native = "/home/u/.local/lib/dsh-wsl/agent/verdict/dsh-wsl-agent";
  let now = 1_000_000;
  setSessionNativeAgent("ze-verdict-session", native, "f".repeat(64), "wsl.exe");
  try {
    const registry = new SessionRuntimes({ stopScope: () => {}, now: () => now });
    const entry = registry.acquire({ distro: "ze-verdict-session", wslPath: "wsl.exe", workspaceRoot: "/home/u/proj", mode: "workspace-write" });
    assert.equal((await entry.agent.prepare?.())?.scriptPath, native, "the native entry starts first");
    entry.agent.onStart?.({ ok: false, native: true });
    assert.equal(await entry.agent.prepare?.(), undefined, "the next start is the shell entry's");
    entry.agent.onStart?.({ ok: false, native: false });
    assert.equal((await entry.agent.prepare?.())?.scriptPath, native, "a shell failure too is an environment fault and clears the suspicion");
    entry.agent.onStart?.({ ok: false, native: true });
    assert.equal(await entry.agent.prepare?.(), undefined, "native failure is suspected again before shell evidence");
    entry.agent.onStart?.({ ok: true, native: false });
    assert.equal(await entry.agent.prepare?.(), undefined, "shell success is the evidence and demotes native");
    now += NATIVE_DEMOTION_MS;
    assert.equal((await entry.agent.prepare?.())?.scriptPath, native, "after the window the native entry is tried again");
    await registry.release(entry.key);
  } finally {
    setSessionNativeAgent("ze-verdict-session", "", "", "wsl.exe");
    resetSessionNativeVerdicts();
  }
});

check("sibling session runtimes share one verdict per (transport, distro)", async () => {
  // The verdict the docs promise is keyed per (wslPath, distro), like the
  // shared reader's: sibling runtimes on the same pair inherit the suspicion
  // and its demotion instead of each paying the broken native handshake
  // again, and a released-then-reacquired runtime does not retry it either.
  const native = "/home/u/.local/lib/dsh-wsl/agent/sibling/dsh-wsl-agent";
  let now = 2_000_000;
  setSessionNativeAgent("ze-shared-verdict", native, "f".repeat(64), "wsl.exe");
  try {
    const registry = new SessionRuntimes({ stopScope: () => {}, now: () => now });
    const first = registry.acquire({ distro: "ze-shared-verdict", wslPath: "wsl.exe", workspaceRoot: "/home/u/a", mode: "workspace-write" });
    assert.equal((await first.agent.prepare?.())?.scriptPath, native, "the first runtime tries native");
    first.agent.onStart?.({ ok: false, native: true });
    await registry.release(first.key);
    const second = registry.acquire({ distro: "ze-shared-verdict", wslPath: "wsl.exe", workspaceRoot: "/home/u/b", mode: "workspace-write" });
    assert.equal(await second.agent.prepare?.(), undefined, "the sibling runtime does not retry the failed native entry");
    second.agent.onStart?.({ ok: true, native: false });
    await registry.release(second.key);
    const third = registry.acquire({ distro: "ze-shared-verdict", wslPath: "wsl.exe", workspaceRoot: "/home/u/c", mode: "workspace-write" });
    assert.equal(await third.agent.prepare?.(), undefined, "the demotion is shared too, not just the suspicion");
    now += NATIVE_DEMOTION_MS;
    assert.equal((await third.agent.prepare?.())?.scriptPath, native, "the window ends for every runtime at once");
    await registry.release(third.key);
  } finally {
    setSessionNativeAgent("ze-shared-verdict", "", "", "wsl.exe");
    resetSessionNativeVerdicts();
  }
});

check("a distro without a native entry builds the shell fallback with the shipped digest", async () => {
  setSessionNativeAgent("ze-shell-fallback", "", "", "wsl.exe");
  try {
    const registry = new SessionRuntimes({ stopScope: () => {} });
    const entry = registry.acquire({ distro: "ze-shell-fallback", wslPath: "wsl.exe", workspaceRoot: "/home/u/proj", mode: "workspace-write" });
    assert.ok(entry.agent.scriptPath.endsWith("wsl-agent.sh"), "the shell agent script is the entrypoint");
    assert.equal(/** @type {string} */ (entry.agent.expectedDigest).length, 64, "the digest is the shipped script's sha256");
    await registry.release(entry.key);
  } finally {
    setSessionNativeAgent("ze-shell-fallback", "", "", "wsl.exe");
  }
});

check("a probe whose wsl.exe cannot run degrades to the error-shaped output", async () => {
  const { probeSessionRuntime } = await import("../lib/session-runtime.js");
  // The probe's answer is the remedy-bearing refusal string, or null when the
  // platform is usable — a broken run is a refusal, never a silent pass.
  const outcome = await probeSessionRuntime({ wslPath: "/nonexistent-dsh-wsl", distro: "ze-x", run: (async () => "") });
  assert.match(/** @type {string} */ (outcome ?? ""), /answered \(nothing\)|failed/, "the broken probe names its remedy");
});

check("the default stop is best effort against a scope that may already be gone", async () => {
  // No injected stopScope: the default stop spawns its stopper and absorbs a
  // spawn failure — a stale unit is a listing problem, not an acquire failure.
  const registry = new SessionRuntimes();
  const entry = registry.acquire({ distro: "ze-default-stop", wslPath: "/nonexistent-dsh-wsl", workspaceRoot: "/home/u/proj", mode: "workspace-write", sessionId: "s1" });
  assert.ok(entry.agent, "the acquire itself does not depend on the stopper");
  await registry.release(entry.key);
});

check("release awaits the scope stop after closing the agent", async () => {
  /** @type {string[]} */
  const events = [];
  /** @type {() => void} */
  let releaseStop = () => {};
  const gate = new Promise((resolve) => { releaseStop = /** @type {() => void} */ (resolve); });
  let stopStarted = false;
  const registry = new SessionRuntimes({
    spawnAgent: () => /** @type {import("../lib/agent.js").WslAgent} */ (/** @type {unknown} */ ({
      lastActivityAt: Date.now(),
      close: async () => { events.push("close"); },
    })),
    stopScope: async () => {
      events.push("stop-start");
      stopStarted = true;
      await gate;
      events.push("stop-done");
    },
    token: () => "tok-release",
  });
  const entry = registry.acquire({ ...request, sessionId: "session-release" });
  let released = false;
  const pending = registry.release(entry.key).then(() => {
    released = true;
    events.push("released");
  });
  await settle();
  assert.equal(stopStarted, true, "the stop runs after close");
  assert.equal(released, false, "release does not resolve before the stop settles");
  assert.deepEqual(events, ["close", "stop-start"], "the close completes before the scope stop starts");
  releaseStop();
  await pending;
  assert.deepEqual(events, ["close", "stop-start", "stop-done", "released"], "release resolves only after the awaited stop");
});

check("release tolerates a rejecting scope stop without double teardown", async () => {
  let closes = 0;
  let stops = 0;
  const registry = new SessionRuntimes({
    spawnAgent: () => /** @type {import("../lib/agent.js").WslAgent} */ (/** @type {unknown} */ ({
      lastActivityAt: Date.now(),
      close: async () => { closes += 1; },
    })),
    stopScope: async () => {
      stops += 1;
      throw new Error("systemctl failed");
    },
    token: () => "tok-reject",
  });
  const entry = registry.acquire({ ...request, sessionId: "session-reject" });
  await registry.release(entry.key);
  await registry.release(entry.key);
  assert.equal(closes, 1, "the agent closes once");
  assert.equal(stops, 1, "the failing stop is not retried by a second release");
});

check("an entry names its session; a request without one is keyed by a token of its own", () => {
  const { registry } = harness();
  assert.equal(registry.acquire(request).sessionId, "session-a");
  const bare = registry.acquire({ ...request, sessionId: undefined });
  assert.equal(bare.sessionId.length > 0, true, "the token is never empty, so a session end can name it");
});

check("releaseSession tears a session's runtimes down whatever their reference count, and only that session's", async () => {
  const { registry, stops, events } = harness();
  /** The agents closed so far, read from the event log the harness mutates. */
  const closes = () => events.filter((event) => event === "close").length;
  const shared = registry.acquire(request);
  registry.acquire({ ...request });
  assert.equal(shared.refs, 2, "precondition: two holders keep the runtime");
  const sibling = registry.acquire({ ...request, mode: "read-only" });
  const other = registry.acquire({ ...request, sessionId: "session-b" });
  assert.equal(registry.holds(shared), true);
  await registry.releaseSession("session-a");
  assert.deepEqual(stops.map((stop) => stop.unit).sort(), [shared.unit, sibling.unit].sort(), "every runtime of the session stops, reference count or not");
  assert.deepEqual(events, ["close", "stop", "close", "stop"], "each one closes its agent before its scope stops");
  assert.equal(closes(), 2);
  assert.equal(registry.holds(shared), false, "a holder's cached entry is no longer the registry's");
  assert.equal(registry.holds(other), true, "another session's runtime is untouched");
  assert.equal(registry.acquire({ ...request, sessionId: "session-b" }), other, "and still addressable");
  await registry.releaseSession("session-a");
  await registry.release(shared.key);
  assert.equal(closes(), 2, "ending it again, or releasing a stale reference, tears nothing down twice");
  const resumed = registry.acquire(request);
  assert.notEqual(resumed, shared, "a session resumed under the same id gets a fresh runtime");
  assert.equal(registry.holds(resumed), true);
});

check("orphanedSessions names the quiet runtimes nothing holds", () => {
  const now = 1_000_000;
  /**
   * One held runtime over a scripted resident.
   * @param {string} sessionId - the session the runtime belongs to.
   * @param {{ lastActivityAt?: number }} agent - the resident's activity time, or none.
   * @returns {Record<string, unknown>} the entry.
   */
  const held = (sessionId, agent) => ({ key: sessionId, unit: `u-${sessionId}`, agent, distro: "ubuntu", wslPath: "wsl.exe", refs: 1, sessionId });
  const quiet = held("gone", { lastActivityAt: now - ORPHAN_RUNTIME_IDLE_MS });
  // The entries spell the slice `orphanedSessions` reads; the one cast states
  // which declared type they stand in for.
  const entries = /** @type {import("../lib/session-runtime.js").SessionRuntimeEntry[]} */ (/** @type {unknown} */ ([
    quiet,
    held("gone", { lastActivityAt: now - ORPHAN_RUNTIME_IDLE_MS + 1 }),
    held("gone", {}),
    held("owner-token", { lastActivityAt: 0 }),
    held("alive", { lastActivityAt: 0 }),
  ]));
  /** @param {string} id - a session id. */
  const readable = (id) => id !== "gone";
  assert.deepEqual(orphanedSessions({ entries, sessionless: "owner-token", sessionLive: readable, now }), ["gone", "owner-token"]);
  assert.deepEqual(orphanedSessions({ entries, sessionless: "owner-token", sessionLive: readable, now, idleMs: ORPHAN_RUNTIME_IDLE_MS * 2 }), [], "a longer window spares the quiet one too");
  assert.deepEqual(
    orphanedSessions({ entries, sessionless: "owner-token", sessionLive: () => undefined, now }),
    ["owner-token"],
    "an agent registry that cannot be read spares every named session",
  );
  const gone = entries.filter((entry) => entry.sessionId === "gone").slice(0, 1);
  assert.deepEqual(orphanedSessions({ entries: [...gone, ...gone], sessionless: "owner-token", sessionLive: readable, now }), ["gone"], "once per session, however many runtimes it had");
});

/**
 * The dispatch slice the watch listens through: cordis's typed `Events` does
 * not name the harness's agent events.
 * @typedef {{ parallel: (event: "agent/disposed", payload: { agent: { id: string } }) => Promise<void> }} DisposalBus
 */

/**
 * Views a context as the bus a disposal is dispatched on.
 * @param {Context} ctx - the context.
 * @returns {DisposalBus} the bus.
 */
const busOf = (ctx) => /** @type {DisposalBus} */ (/** @type {unknown} */ (ctx));

/** Lets the teardown a sweep started run past its awaits. */
const settle = () => new Promise((resolve) => setImmediate(resolve));

/**
 * A provider-shaped owner over the recording registry.
 * @param {SessionRuntimes} registry - the registry the provider holds runtimes in.
 * @returns {import("../lib/provider-common.js").SessionEndOwner & { runtimeBook: ProviderRuntimeBook }} the owner.
 */
const ownerOf = (registry) => ({ runtimeBook: new ProviderRuntimeBook(), sessionRuntimes: registry, sessionRuntimeOwner: "owner-token" });

check("agent/disposed ends the session through the watch: the holder's book goes first, then the scope", async () => {
  const { registry, stops } = harness();
  const ctx = new Context();
  const owner = ownerOf(registry);
  const watch = new SessionEndWatch(owner, ctx);
  /**
   * Acquire for the owner and record the reference in its book.
   * @param {Partial<typeof request>} overrides - the request's differences.
   * @returns {import("../lib/session-runtime.js").SessionRuntimeEntry} the held runtime.
   */
  const hold = (overrides) => {
    const entry = registry.acquire({ ...request, ...overrides });
    owner.runtimeBook.sessionRuntimeEntries.set(entry.key, entry);
    return entry;
  };
  const ended = hold({});
  registry.acquire(request);
  assert.equal(ended.refs, 2, "precondition: a reference the watch does not know about");
  const kept = hold({ sessionId: "session-b" });
  await busOf(ctx).parallel("agent/disposed", { agent: { id: "session-a" } });
  assert.equal(owner.runtimeBook.sessionRuntimeEntries.has(ended.key), false, "the holder's book no longer names the runtime");
  assert.equal(registry.holds(ended), false, "the leftover reference did not keep the scope alive");
  assert.deepEqual(stops.map((stop) => stop.unit), [ended.unit]);
  assert.equal(registry.holds(kept), true, "another session keeps its runtime");
  watch.dispose();
  await busOf(ctx).parallel("agent/disposed", { agent: { id: "session-b" } });
  assert.equal(registry.holds(kept), true, "a disposed watch no longer ends sessions");
  await registry.disposeAll();
});

check("the sweep ends a session the event missed once it is quiet, and never one a live agent holds", async () => {
  const { registry, stops } = harness();
  const ctx = new Context();
  // A service is readable through `ctx.get` only while its providing fiber is
  // active, which in a bare Context means from inside a plugin — the shape
  // the harness itself provides `agents` in.
  await ctx.plugin({
    name: "agents-host",
    /** @param {Context} hostCtx - the host plugin's context. */
    apply(hostCtx) {
      hostCtx.provide("agents", {
        /** @param {string} id - a session id. */
        get: (id) => (id === "live-session" ? { id } : undefined),
        list: () => [],
      });
    },
  });
  const owner = ownerOf(registry);
  mock.timers.enable({ apis: ["setInterval", "Date"] });
  try {
    const watch = new SessionEndWatch(owner, ctx);
    /**
     * Acquire for the owner and record the reference in its book.
     * @param {Partial<typeof request>} overrides - the request's differences.
     * @returns {import("../lib/session-runtime.js").SessionRuntimeEntry} the held runtime.
     */
    const hold = (overrides) => {
      const entry = registry.acquire({ ...request, ...overrides });
      owner.runtimeBook.sessionRuntimeEntries.set(entry.key, entry);
      return entry;
    };
    const held = hold({ sessionId: "live-session" });
    const missed = hold({ sessionId: "missed-session" });
    // A provider keys a request that names no session by its own token.
    const sessionless = hold({ sessionId: owner.sessionRuntimeOwner });
    watch.ensureSweep();
    mock.timers.tick(ORPHAN_SWEEP_MS * 9);
    await settle();
    assert.equal(stops.length, 0, "inside the idle window nothing is ended, whatever holds it");
    // The missed session's runtime is used again: its window starts over.
    missed.agent.lastActivityAt = Date.now();
    mock.timers.tick(ORPHAN_SWEEP_MS * 2);
    await settle();
    assert.deepEqual(stops.map((stop) => stop.unit), [sessionless.unit], "only the runtime that never named a session was quiet for a whole window");
    assert.equal(owner.runtimeBook.sessionRuntimeEntries.size, 2, "the ended runtime left the book with its scope");
    mock.timers.tick(ORPHAN_RUNTIME_IDLE_MS + ORPHAN_SWEEP_MS);
    await settle();
    assert.equal(registry.holds(missed), false, "quiet and held by no live agent: ended");
    assert.equal(registry.holds(held), true, "quiet but held by a live agent: kept, for as long as the session lives");
    assert.equal(stops.length, 2);
    watch.dispose();
  } finally {
    mock.timers.reset();
  }
  await registry.disposeAll();
});

check("a watch over a context that exposes no agent registry ends nothing on its own", async () => {
  const { registry, stops } = harness();
  const ctx = new Context();
  const owner = ownerOf(registry);
  mock.timers.enable({ apis: ["setInterval", "Date"] });
  try {
    const watch = new SessionEndWatch(owner, ctx);
    const entry = registry.acquire({ ...request, sessionId: "nobody-knows" });
    owner.runtimeBook.sessionRuntimeEntries.set(entry.key, entry);
    watch.ensureSweep();
    mock.timers.tick(ORPHAN_RUNTIME_IDLE_MS + ORPHAN_SWEEP_MS * 2);
    await settle();
    assert.equal(stops.length, 0, "an unreadable fact is not read as gone");
    watch.dispose();
  } finally {
    mock.timers.reset();
  }
  await registry.disposeAll();
});

check("the WSL write fence grants /dev/shm beside /tmp", () => {
  const roots = wslWritableRoots(
    /** @type {import("@deepseek-ai/dsh-sandbox").SandboxExecutionPolicy} */ ({ mode: "workspace-write", workspaceRoot: "\\\\wsl.localhost\\Ubuntu\\home\\u\\proj" }),
    "Ubuntu",
    [],
  );
  assert.ok(roots.includes(posixToUnc("Ubuntu", "/tmp")), "the real temp area stays granted");
  assert.ok(roots.includes(posixToUnc("Ubuntu", "/dev/shm")), "the fence must grant what the profile makes writable");
  assert.ok(roots.includes(posixToUnc("Ubuntu", "/var/tmp")), "the profile mounts /var/tmp writable beside /tmp; the fence must not be narrower than the kernel it fronts");
});

check("the WSL write fence translates a host-rooted workspace into the distro", () => {
  const roots = wslWritableRoots(
    /** @type {import("@deepseek-ai/dsh-sandbox").SandboxExecutionPolicy} */ ({ mode: "workspace-write", workspaceRoot: "C:\\work\\proj" }),
    "Ubuntu",
    ["/home/u/.npm"],
  );
  assert.ok(roots.includes(posixToUnc("Ubuntu", "/mnt/c/work/proj")), "the workspace grant follows the policy into the distro");
  assert.ok(roots.includes(posixToUnc("Ubuntu", "/home/u/.npm")), "a resolved extra root is granted in the same coordinate");
  assert.ok(roots.includes(posixToUnc("Ubuntu", "/tmp")), "the fence and the confined profile grant the same temp areas");
});

check("a foreign distro workspace is not translated into this distro", () => {
  const roots = wslWritableRoots(
    /** @type {import("@deepseek-ai/dsh-sandbox").SandboxExecutionPolicy} */ ({ mode: "workspace-write", workspaceRoot: "\\\\wsl.localhost\\Debian\\home\\u\\proj" }),
    "Ubuntu",
    [],
  );
  assert.equal(roots.includes(posixToUnc("Ubuntu", "/home/u/proj")), false, "another distro's workspace never becomes a grant here");
  assert.ok(roots.includes(posixToUnc("Ubuntu", "/tmp")), "the distro's own temp area is still granted");
});

check("an empty workspaceRoot grants nothing: no slot, no whole-distro root", () => {
  // No host service mints an empty root (the policy service rejects
  // non-absolute roots at construction and resolve), but a hand-built policy
  // must fail closed: toLinuxPath("") is "", and the "/" fallback this used
  // to keep minted the distro root as a grant — prefix-approving every
  // target in the distro, where v0.29.2 refused.
  const roots = wslWritableRoots(
    /** @type {import("@deepseek-ai/dsh-sandbox").SandboxExecutionPolicy} */ ({ mode: "workspace-write", workspaceRoot: "" }),
    "ubuntu",
    [],
  );
  assert.equal(roots.includes(posixToUnc("ubuntu", "/")), false, "the empty root must not mint the distro root as a grant");
  assert.deepEqual(
    roots.filter((root) => !root.endsWith("\\tmp") && !root.endsWith("\\shm")),
    [],
    "no workspace slot survives an empty root",
  );
  assert.ok(roots.includes(posixToUnc("ubuntu", "/tmp")), "the temp areas stay granted: an empty workspace narrows, it does not widen");
});

await check("the registry key keeps neighbouring list fields apart and normalizes the workspace root", () => {
  const base = { distro: "ubuntu", workspaceRoot: "\\\\wsl.localhost\\ubuntu\\home\\u\\ws", mode: "workspace-write", sessionId: "s" };
  const split = SessionRuntimes.key({ ...base, writableRoots: ["/a", "/b"], socketMasks: ["/c"] });
  const joined = SessionRuntimes.key({ ...base, writableRoots: ["/a"], socketMasks: ["/b", "/c"] });
  assert.notEqual(split, joined, "a root list and a socket list never bleed into one another through the NUL join");
  const rootsSplit = SessionRuntimes.key({ ...base, writableRoots: ["/a", "/b"], readonlySubpaths: [] });
  const rootsJoined = SessionRuntimes.key({ ...base, writableRoots: ["/a"], readonlySubpaths: ["/b"] });
  assert.notEqual(rootsSplit, rootsJoined, "the same holds for the readonly subpaths");
  const same = SessionRuntimes.key({ ...base, workspaceRoot: "/home/u/ws" });
  assert.equal(SessionRuntimes.key(base), same, "two spellings of one Linux root address one runtime");
  const withDevice = SessionRuntimes.key({ ...base, allowDevices: ["kvm"] });
  const withoutDevice = SessionRuntimes.key({ ...base, allowDevices: [] });
  assert.notEqual(withDevice, withoutDevice, "a device passthrough opt-in never reuses a runtime without the device");
});

await runChecks("session-runtime");
