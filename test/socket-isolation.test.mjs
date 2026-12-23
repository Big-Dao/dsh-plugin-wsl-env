/**
 * Assertion checks for the socket-isolation helper: the probe's parse, the
 * per-stance masks, the once-per-distro cache, and the fail-closed probe.
 *
 *   node test/socket-isolation.test.mjs
 */

import { createCheckHarness } from "./check-harness.mjs";
import assert from "node:assert/strict";
import {
  SOCKET_FACTS_TTL_MS,
  SocketIsolationError,
  masksInterop,
  parseSocketIsolationFacts,
  resetSocketIsolationCache,
  socketIsolationProbeScript,
  socketMaskPaths,
  socketMasksFor,
} from "../lib/socket-isolation.js";

const { check, runChecks } = createCheckHarness();

const FACTS = "R /run/user/1000\nU /run/user/1000/bus\nU /run/user/1000/systemd/private\nS /run/dbus/system_bus_socket\nS /run/user/1000/bus\n";

await check("parseSocketIsolationFacts splits the runtime, user and strict sections", async () => {
  const facts = parseSocketIsolationFacts(FACTS);
  assert.equal(facts.runtimeDir, "/run/user/1000");
  assert.deepEqual(facts.userSockets, ["/run/user/1000/bus", "/run/user/1000/systemd/private"]);
  assert.deepEqual(facts.strictSockets, ["/run/dbus/system_bus_socket", "/run/user/1000/bus"]);
});

await check("socketMaskPaths maps the stance, deduplicating the union", async () => {
  const facts = parseSocketIsolationFacts(FACTS);
  assert.deepEqual(socketMaskPaths("off", facts), []);
  assert.deepEqual(socketMaskPaths("session-bus", facts), ["/run/user/1000/bus", "/run/user/1000/systemd/private"]);
  assert.deepEqual(socketMaskPaths("strict", facts), ["/run/user/1000/bus", "/run/user/1000/systemd/private", "/run/dbus/system_bus_socket"]);
  assert.equal(facts.interopDir, false, "no interop directory was reported");
  assert.equal(masksInterop(socketMaskPaths("strict", facts)), false, "so the interop transport is not asked to be shadowed");
});

await check("the interop directory is a strict mask only when the distro has it", async () => {
  const withDir = parseSocketIsolationFacts(`${FACTS}I /run/WSL\n`);
  assert.equal(withDir.interopDir, true);
  assert.deepEqual(socketMaskPaths("strict", withDir), ["/run/user/1000/bus", "/run/user/1000/systemd/private", "/run/dbus/system_bus_socket", "/run/WSL"]);
  assert.equal(masksInterop(socketMaskPaths("strict", withDir)), true);
  assert.deepEqual(socketMaskPaths("session-bus", withDir), ["/run/user/1000/bus", "/run/user/1000/systemd/private"], "session-bus never shadows the transport");
  assert.match(socketIsolationProbeScript(), /\[ -d \/run\/WSL \]/, "the probe asks before listing it");
});

await check("socketMasksFor probes once per distro and caches the facts", async () => {
  resetSocketIsolationCache();
  /** @type {string[][]} */
  const calls = [];
  const run = async (/** @type {string[]} */ argv) => {
    calls.push(argv);
    return FACTS;
  };
  const first = await socketMasksFor({ mode: "session-bus", wslPath: "wsl.exe", distro: "ubuntu", run });
  assert.deepEqual(first, ["/run/user/1000/bus", "/run/user/1000/systemd/private"]);
  assert.equal(calls.length, 1);
  assert.equal(calls[0]?.[0], "wsl.exe");
  assert.deepEqual(calls[0]?.slice(1, 4), ["-d", "ubuntu", "--exec"]);
  const second = await socketMasksFor({ mode: "strict", wslPath: "wsl.exe", distro: "ubuntu", run });
  assert.equal(calls.length, 1, "the second stance reused the cached facts");
  assert.ok(second.includes("/run/dbus/system_bus_socket"));
});

await check("socketMasksFor skips the probe for off", async () => {
  resetSocketIsolationCache();
  let called = 0;
  const masks = await socketMasksFor({ mode: "off", wslPath: "wsl.exe", distro: "ubuntu", run: async () => { called += 1; return ""; } });
  assert.deepEqual(masks, []);
  assert.equal(called, 0);
});

await check("a failed probe throws a SocketIsolationError and is retried", async () => {
  resetSocketIsolationCache();
  let calls = 0;
  const flaky = async () => {
    calls += 1;
    if (calls === 1) throw new Error("boom");
    return FACTS;
  };
  await assert.rejects(
    () => socketMasksFor({ mode: "session-bus", wslPath: "wsl.exe", distro: "ubuntu", run: flaky }),
    (error) => error instanceof SocketIsolationError && error.mode === "session-bus",
  );
  const masks = await socketMasksFor({ mode: "session-bus", wslPath: "wsl.exe", distro: "ubuntu", run: flaky });
  assert.equal(calls, 2, "a failure is not cached");
  assert.deepEqual(masks, ["/run/user/1000/bus", "/run/user/1000/systemd/private"]);
});

await check("the facts cache expires, so a socket that appears later is masked", async () => {
  resetSocketIsolationCache();
  let calls = 0;
  const run = async () => {
    calls += 1;
    return FACTS;
  };
  let now = 1_000_000;
  const realNow = Date.now;
  Date.now = () => now;
  try {
    await socketMasksFor({ mode: "session-bus", wslPath: "wsl.exe", distro: "ubuntu", run });
    assert.equal(calls, 1);
    now += SOCKET_FACTS_TTL_MS - 1;
    await socketMasksFor({ mode: "session-bus", wslPath: "wsl.exe", distro: "ubuntu", run });
    assert.equal(calls, 1, "the facts are still fresh inside the TTL");
    now += 1;
    await socketMasksFor({ mode: "session-bus", wslPath: "wsl.exe", distro: "ubuntu", run });
    assert.equal(calls, 2, "the TTL re-runs the probe");
  } finally {
    Date.now = realNow;
  }
});

await check("the probe script names the runtime directory and the strict sockets", async () => {
  const script = socketIsolationProbeScript();
  assert.match(script, /XDG_RUNTIME_DIR/);
  assert.match(script, /\/run\/dbus\/system_bus_socket/);
  assert.match(script, /"\$rt\/podman\/podman\.sock"/, "the rootless podman socket is probed");
  assert.match(script, /"\$rt\/docker\.sock"/, "so is the rootless docker one");
  assert.match(script, /readlink -f/);
  assert.match(script, /for p in "\$rt\/bus" "\$rt\/systemd\/private"; do/, "the user manager sockets iterate the same way");
  assert.match(script, /t=\$\(resolve_socket "\$p"\) \|\| exit 1/, "both user and strict sockets canonicalize fail-closed");
  assert.match(script, /\[ -d \/run\/WSL \]/, "the interop directory is probed, not assumed");
});

await check("the probe canonicalizes user-manager sockets and fails closed when readlink fails", async () => {
  if (process.platform === "win32") return;
  const { mkdtempSync, mkdirSync, realpathSync, rmSync, symlinkSync, writeFileSync, chmodSync } = await import("node:fs");
  const { createServer } = await import("node:net");
  const { tmpdir } = await import("node:os");
  const { delimiter, join } = await import("node:path");
  const { spawnSync } = await import("node:child_process");
  const runtimeDir = realpathSync(mkdtempSync(join(tmpdir(), "socket-isolation-user-")));
  const server = createServer((conn) => conn.end());
  try {
    const target = join(runtimeDir, "bus-real.sock");
    await new Promise((resolve, reject) => {
      server.once("error", reject);
      server.listen(target, () => resolve(undefined));
    });
    symlinkSync(target, join(runtimeDir, "bus"));
    const probe = spawnSync("sh", ["-c", socketIsolationProbeScript()], {
      env: { ...process.env, XDG_RUNTIME_DIR: runtimeDir },
      encoding: "utf8",
    });
    assert.equal(probe.status, 0, probe.stderr);
    const facts = parseSocketIsolationFacts(probe.stdout);
    assert.deepEqual(facts.userSockets, [target], "the U socket is its canonical target, not the symlink path");

    // A readlink that fails must abort the probe instead of emitting the raw
    // symlink path or silently dropping the user-manager mask.
    const bin = join(runtimeDir, "bin");
    mkdirSync(bin);
    writeFileSync(join(bin, "readlink"), "#!/bin/sh\nexit 1\n");
    chmodSync(join(bin, "readlink"), 0o755);
    const failed = spawnSync("sh", ["-c", socketIsolationProbeScript()], {
      env: { ...process.env, XDG_RUNTIME_DIR: runtimeDir, PATH: `${bin}${delimiter}${process.env.PATH ?? ""}` },
      encoding: "utf8",
    });
    assert.notEqual(failed.status, 0, "a user socket that cannot be canonicalized is a failed probe (fail closed)");
  } finally {
    await new Promise((resolve) => server.close(() => resolve(undefined)));
    rmSync(runtimeDir, { recursive: true, force: true });
  }
});

await check("a cached probe rejects an already-aborted caller promptly without re-running", async () => {
  resetSocketIsolationCache();
  let calls = 0;
  const run = async () => {
    calls += 1;
    return FACTS;
  };
  await socketMasksFor({ mode: "session-bus", wslPath: "wsl.exe", distro: "ubuntu", run });
  const controller = new AbortController();
  const reason = new Error("caller already cancelled");
  controller.abort(reason);
  await assert.rejects(
    () => socketMasksFor({ mode: "session-bus", wslPath: "wsl.exe", distro: "ubuntu", run, signal: controller.signal }),
    (error) => error === reason && !(error instanceof SocketIsolationError),
  );
  assert.equal(calls, 1, "the cached branch still honors the waiting caller's own cancellation");
});

await check("the strict probe finds the rootless container sockets under the runtime directory", async () => {
  // The sockets a non-root user's own daemons listen on. This one needs real
  // unix sockets, so it runs everywhere but Windows.
  if (process.platform === "win32") return;
  const { mkdirSync, mkdtempSync, realpathSync, rmSync } = await import("node:fs");
  const { createServer } = await import("node:net");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const { spawnSync } = await import("node:child_process");
  const runtimeDir = realpathSync(mkdtempSync(join(tmpdir(), "socket-isolation-")));
  /** @type {import("node:net").Server[]} */
  const servers = [];
  try {
    for (const dir of ["podman", "buildkit", "containerd"]) mkdirSync(join(runtimeDir, dir));
    for (const relative of ["podman/podman.sock", "docker.sock", "buildkit/buildkitd.sock"]) {
      const server = createServer();
      servers.push(server);
      await new Promise((resolve, reject) => {
        server.once("error", reject);
        server.listen(join(runtimeDir, relative), () => resolve(undefined));
      });
    }
    const probe = spawnSync("sh", ["-c", socketIsolationProbeScript()], {
      env: { ...process.env, XDG_RUNTIME_DIR: runtimeDir },
      encoding: "utf8",
    });
    assert.equal(probe.status, 0, probe.stderr);
    const facts = parseSocketIsolationFacts(probe.stdout);
    const found = facts.strictSockets.filter((path) => path.startsWith(runtimeDir)).sort();
    assert.deepEqual(found, [
      join(runtimeDir, "buildkit/buildkitd.sock"),
      join(runtimeDir, "docker.sock"),
      join(runtimeDir, "podman/podman.sock"),
    ], "each rootless socket the user can reach is a strict mask");
  } finally {
    for (const server of servers) await new Promise((resolve) => server.close(() => resolve(undefined)));
    rmSync(runtimeDir, { recursive: true, force: true });
  }
});

await check("one caller aborting an in-flight probe rejects immediately without cancelling concurrent callers", async () => {
  resetSocketIsolationCache();
  let calls = 0;
  /** @type {(value: string) => void} */
  let finish = () => {};
  /** @type {() => Promise<string>} */
  const run = () => {
    calls += 1;
    return new Promise((resolve) => {
      finish = resolve;
    });
  };
  const controller = new AbortController();
  const reason = new Error("caller cancelled");
  const aborted = socketMasksFor({ mode: "session-bus", wslPath: "wsl.exe", distro: "ubuntu", run, signal: controller.signal });
  const peer = socketMasksFor({ mode: "strict", wslPath: "wsl.exe", distro: "ubuntu", run });
  controller.abort(reason);
  await assert.rejects(
    () => aborted,
    (error) => error === reason && !(error instanceof SocketIsolationError),
  );
  assert.equal(calls, 1, "both concurrent callers share one probe");
  finish(FACTS);
  assert.deepEqual(await peer, ["/run/user/1000/bus", "/run/user/1000/systemd/private", "/run/dbus/system_bus_socket"]);
  await socketMasksFor({ mode: "session-bus", wslPath: "wsl.exe", distro: "ubuntu", run });
  assert.equal(calls, 1, "the settled probe remains cached for later callers");
});

await check("an empty or truncated probe answer fails closed and is not cached", async () => {
  resetSocketIsolationCache();
  for (const answer of ["", "\n", "U /run/user/1000/bus\n", "garbage\n"]) {
    resetSocketIsolationCache();
    let calls = 0;
    const run = async () => {
      calls += 1;
      if (calls === 1) return answer;
      return FACTS;
    };
    await assert.rejects(
      () => socketMasksFor({ mode: "strict", wslPath: "wsl.exe", distro: "ubuntu", run }),
 (error) => error instanceof SocketIsolationError && /runtime directory/u.test(error.message),
    );
    const masks = await socketMasksFor({ mode: "strict", wslPath: "wsl.exe", distro: "ubuntu", run });
    assert.equal(calls, 2, `the answer ${JSON.stringify(answer)} is not remembered for the TTL`);
    assert.ok(masks.includes("/run/dbus/system_bus_socket"), "the retry masks the system bus again");
  }
});

await runChecks("socket-isolation");
