/**
 * Unit tests for `lib/allowed-devices.js` and the `allowDevices` expansion in
 * `lib/bwrap.js`: fixed name-only allowlist, verified physical character device
 * only, non-fatal skip diagnostics, and no probe for the default empty list.
 *
 *   node --test test/allowed-devices.test.mjs
 */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import test from "node:test";
import { ALLOWED_DEVICE_NAMES, ALLOWED_DEVICE_PATHS, allowDevicePaths, bwrapArgvPrefix } from "../lib/bwrap.js";
import { allowDevicesCheckArgv, parseAllowedDeviceStates, resetAllowedDevicesCache, resolveAllowedDevices, validateAllowDevicesConfig } from "../lib/allowed-devices.js";

test("allowDevices is a fixed name-only allowlist and rejects paths or unknown names", () => {
  assert.deepEqual(ALLOWED_DEVICE_NAMES, ["kvm"]);
  assert.deepEqual(ALLOWED_DEVICE_PATHS.kvm, ["/dev/kvm"]);
  assert.deepEqual(allowDevicePaths(undefined), []);
  assert.deepEqual(allowDevicePaths(["kvm", "kvm"]), ["/dev/kvm"]);
  assert.deepEqual(validateAllowDevicesConfig(undefined), []);
  assert.deepEqual(validateAllowDevicesConfig([]), []);
  assert.deepEqual(validateAllowDevicesConfig(["kvm", "kvm"]), ["kvm"]);
  for (const bad of [["gpu"], ["/dev/kvm"], ["kvm", "/dev/kvm"], "kvm", [null], [42]]) {
    assert.throws(() => validateAllowDevicesConfig(bad), /Invalid allowDevices/u, `rejects ${JSON.stringify(bad)}`);
  }
});

test("bwrapArgvPrefix expands allowDevices right after --dev /dev and adds nothing by default", () => {
  const plain = bwrapArgvPrefix({ mode: "workspace-write", workspaceRoot: "/ws" });
  assert.equal(plain.includes("--dev-bind"), false, "default profile passes no device");
  const withKvm = bwrapArgvPrefix({ mode: "workspace-write", workspaceRoot: "/ws" }, { allowDevices: ["kvm", "kvm"] });
  const at = withKvm.indexOf("--dev-bind");
  assert.ok(at > 0);
  assert.deepEqual(withKvm.slice(at, at + 3), ["--dev-bind", "/dev/kvm", "/dev/kvm"]);
  const dev = withKvm.indexOf("/dev");
  assert.equal(at, dev + 1, "the device bind follows `--dev /dev` so the mount point exists");
  assert.equal(withKvm.filter((arg) => arg === "--dev-bind").length, 1, "duplicate names bind once");
  assert.throws(
    () => bwrapArgvPrefix({ mode: "read-only", workspaceRoot: "/" }, { allowDevices: /** @type {any} */ (["gpu"]) }),
    /unknown allowDevices/u,
  );
  for (const protoKey of ["toString", "constructor", "__proto__"]) {
    assert.throws(
      () => allowDevicePaths([protoKey]),
      /unknown allowDevices/u,
      `rejects Object.prototype property ${protoKey} instead of throwing TypeError`,
    );
  }
});

test("device check argv is positional, omits -d when distro is empty, and the shell script reports physically present nodes", { skip: process.platform !== "linux" }, () => {
  const defaultDistroArgv = allowDevicesCheckArgv("wsl.exe", "", ["kvm"]);
  assert.deepEqual(defaultDistroArgv.slice(0, 4), ["wsl.exe", "--exec", "sh", "-c"]);
  assert.equal(defaultDistroArgv.includes("-d"), false, "empty distro omits -d flag");
  const argv = allowDevicesCheckArgv("wsl.exe", "ubuntu", ["kvm"]);
  assert.deepEqual(argv.slice(0, 6), ["wsl.exe", "-d", "ubuntu", "--exec", "sh", "-c"]);
  assert.equal(argv[7], "wsl-allow-devices");
  assert.deepEqual(argv.slice(8), ["/dev/kvm"]);
  // Run the emitted script directly inside this Linux host (the script takes
  // the mapped path as a positional argument, so the same bytes bwrap's distro
  // probe uses are what executes here).
  const script = argv[6] ?? "";
  const zero = argv[7] ?? "";
  assert.ok(script.length > 0);
  const probe = spawnSync("/bin/sh", ["-c", script, zero, ...argv.slice(8)], { encoding: "utf8" });
  assert.equal(probe.status, 0, probe.stderr);
  const states = parseAllowedDeviceStates(probe.stdout);
  assert.ok(["character-device", "missing", "symlink", "not-character-device"].includes(states.get("/dev/kvm") ?? ""), `unexpected state for /dev/kvm: ${probe.stdout}`);
});

test("resolveAllowedDevices grants only a verified character device and makes no probe for an empty list", async () => {
  resetAllowedDevicesCache();
  let calls = 0;
  const granted = await resolveAllowedDevices({
    devices: ["kvm"],
    wslPath: "wsl.exe",
    distro: "ubuntu",
    run: async () => {
      calls += 1;
      return "/dev/kvm|character-device\n";
    },
  });
  assert.equal(calls, 1);
  assert.deepEqual(granted.granted, ["kvm"]);
  assert.deepEqual(granted.skipped, []);

  for (const [state, reason] of [["missing", "missing"], ["symlink", "symlink"], ["regular-file", "not-character-device"]]) {
    resetAllowedDevicesCache();
    /** @type {string[]} */
    const diagnostics = [];
    const result = await resolveAllowedDevices({
      devices: ["kvm"],
      wslPath: "wsl.exe",
      distro: "ubuntu",
      run: async () => `/dev/kvm|${state}\n`,
      onDiagnostic: (message) => diagnostics.push(message),
    });
    assert.deepEqual(result.granted, [], `${state} is never mounted`);
    assert.equal(result.skipped[0]?.reason, reason);
    assert.equal(diagnostics.length, 1);
    assert.match(diagnostics[0] ?? "", /allowDevices entry "kvm" skipped: \/dev\/kvm/u);
    assert.match(diagnostics[0] ?? "", /distro "ubuntu"/u);
    assert.match(diagnostics[0] ?? "", /continues without it/u);
  }

  let emptyProbes = 0;
  const empty = await resolveAllowedDevices({
    devices: [],
    wslPath: "wsl.exe",
    distro: "ubuntu",
    run: async () => {
      emptyProbes += 1;
      return "/dev/kvm|character-device\n";
    },
    onDiagnostic: () => {
      throw new Error("no diagnostics for the default empty list");
    },
  });
  assert.deepEqual(empty, { granted: [], skipped: [] });
  assert.equal(emptyProbes, 0, "default config adds no probe round trip");
});

test("resolveAllowedDevices turns a failed probe into a skip diagnostic rather than an exception", async () => {
  resetAllowedDevicesCache();
  /** @type {string[]} */
  const diagnostics = [];
  const result = await resolveAllowedDevices({
    devices: ["kvm"],
    wslPath: "wsl.exe",
    distro: "ubuntu",
    run: async () => {
      throw new Error("wsl.exe ENOENT");
    },
    onDiagnostic: (message) => diagnostics.push(message),
  });
  assert.deepEqual(result.granted, []);
  assert.equal(result.skipped[0]?.reason, "probe-failed");
  assert.equal(diagnostics.length, 1);
  assert.match(diagnostics[0] ?? "", /could not verify \/dev\/kvm in distro "ubuntu"/u);
  assert.match(diagnostics[0] ?? "", /wsl\.exe ENOENT/u);
});

test("resolveAllowedDevices propagates cancellation instead of treating it as a skipped device", async () => {
  resetAllowedDevicesCache();
  const neverCalled = new AbortController();
  neverCalled.abort(new Error("already-cancelled"));
  let spawned = 0;
  await assert.rejects(
    resolveAllowedDevices({
      devices: ["kvm"],
      wslPath: "wsl.exe",
      distro: "ubuntu",
      signal: neverCalled.signal,
      run: async () => {
        spawned += 1;
        return "/dev/kvm|character-device\n";
      },
      onDiagnostic: () => {
        throw new Error("an aborted probe must not emit a skip diagnostic");
      },
    }),
    /already-cancelled/u,
  );
  assert.equal(spawned, 0, "an already-aborted signal never launches the probe");

  const during = new AbortController();
  const pending = resolveAllowedDevices({
    devices: ["kvm"],
    wslPath: "wsl.exe",
    distro: "ubuntu",
    signal: during.signal,
    run: async () => new Promise(() => {}),
    onDiagnostic: () => {
      throw new Error("a cancelled probe must not emit a skip diagnostic");
    },
  });
  during.abort(new Error("cancelled-during-probe"));
  await assert.rejects(pending, /cancelled-during-probe/u);
});

test("resolveAllowedDevices swallows a throwing diagnostic sink and still reports the skip", async () => {
  resetAllowedDevicesCache();
  const result = await resolveAllowedDevices({
    devices: ["kvm"],
    wslPath: "wsl.exe",
    distro: "ubuntu",
    run: async () => "/dev/kvm|missing\n",
    onDiagnostic: () => {
      throw new Error("logger boom");
    },
  });
  assert.deepEqual(result.granted, []);
  assert.equal(result.skipped[0]?.reason, "missing");

  resetAllowedDevicesCache();
  const probeFailed = await resolveAllowedDevices({
    devices: ["kvm"],
    wslPath: "wsl.exe",
    distro: "ubuntu",
    run: async () => {
      throw new Error("probe failed");
    },
    onDiagnostic: () => {
      throw new Error("logger boom");
    },
  });
  assert.deepEqual(probeFailed.granted, []);
  assert.equal(probeFailed.skipped[0]?.reason, "probe-failed");
});

test("resolveAllowedDevices caches successful probes per (wslPath, distro, devices), skips repeat diagnostics, and never caches failures", async () => {
  resetAllowedDevicesCache();
  let calls = 0;
  /** @type {string[]} */
  const diagnostics = [];
  const first = await resolveAllowedDevices({
    devices: ["kvm"],
    wslPath: "wsl.exe",
    distro: "ubuntu",
    run: async () => {
      calls += 1;
      return "/dev/kvm|missing\n";
    },
    onDiagnostic: (message) => diagnostics.push(message),
  });
  const second = await resolveAllowedDevices({
    devices: ["kvm"],
    wslPath: "wsl.exe",
    distro: "ubuntu",
    run: async () => {
      calls += 1;
      return "/dev/kvm|character-device\n";
    },
    onDiagnostic: (message) => diagnostics.push(message),
  });
  assert.equal(calls, 1, "cache hit reuses the distro probe within TTL");
  assert.deepEqual(first.skipped.map((s) => s.reason), ["missing"]);
  assert.deepEqual(second.skipped.map((s) => s.reason), ["missing"]);
  assert.equal(diagnostics.length, 1, "cache hit does not spam duplicate skip warnings");

  resetAllowedDevicesCache();
  let retryCalls = 0;
  const failed = await resolveAllowedDevices({
    devices: ["kvm"],
    wslPath: "wsl.exe",
    distro: "ubuntu",
    run: async () => {
      retryCalls += 1;
      throw new Error("transient failure");
    },
  });
  const recovered = await resolveAllowedDevices({
    devices: ["kvm"],
    wslPath: "wsl.exe",
    distro: "ubuntu",
    run: async () => {
      retryCalls += 1;
      return "/dev/kvm|character-device\n";
    },
  });
  assert.equal(retryCalls, 2, "failed probes are never cached");
  assert.deepEqual(failed.skipped.map((s) => s.reason), ["probe-failed"]);
  assert.deepEqual(recovered.granted, ["kvm"]);
  resetAllowedDevicesCache();
});
