/**
 * Assertion checks for the session-scoped sandbox launcher's pure builders
 * (ADR 0001): the unit name, the systemd-run prefix, the stop argv and the
 * preflight probe. No systemd is needed; the runtime itself is the manual
 * probe's territory (`test/probe/session-sandbox.sh`).
 *
 *   node test/session-scope.test.mjs
 */

import { createCheckHarness } from "./check-harness.mjs";
import assert from "node:assert/strict";
import {
  SCOPE_STARTUP_GRACE_SECONDS,
  sessionLimitProperties,
  sessionScopePrefix,
  sessionScopeProblem,
  sessionScopeProbeArgv,
  sessionScopeSweepScript,
  sessionScopeProbeScript,
  sessionScopeStopArgv,
  sessionScopeUnit,
} from "../lib/session-scope.js";
import { configureMessagesLocale, resetMessagesLocaleForTests } from "../lib/messages.js";

const { check, runChecks } = createCheckHarness();

check("the unit name is deterministic, sanitized and component-capped", () => {
  assert.equal(sessionScopeUnit("ubuntu", "abc123"), "dsh-wsl-ubuntu-abc123");
  assert.equal(sessionScopeUnit("my distro/ä", "a:b"), "dsh-wsl-my_distro__-a_b");
  assert.equal(sessionScopeUnit("", ""), "dsh-wsl-distro-session", "empty components fall back");
  const long = "x".repeat(200);
  const unit = sessionScopeUnit(long, long);
  assert.equal(unit.length, "dsh-wsl-".length + 64 + 1 + 64, "each component is capped at 64 characters");
  assert.match(unit, /^[A-Za-z0-9_.-]+$/, "only characters systemd accepts in a unit name");
});

check("the scope prefix puts systemd-run between wsl.exe and the agent argv", () => {
  assert.deepEqual(sessionScopePrefix("dsh-wsl-ubuntu-abc"), [
    "systemd-run", "--user", "--scope", "--quiet", "--unit", "dsh-wsl-ubuntu-abc", "--",
  ]);
});

check("the stop argv asks the user manager to stop the SCOPE unit", () => {
  // `systemd-run --scope` appends `.scope` to the bare name; a suffix-less
  // `systemctl stop` resolves it as a `.service` and stops nothing.
  assert.deepEqual(sessionScopeStopArgv({ wslPath: "wsl.exe", distro: "ubuntu", unit: "dsh-wsl-ubuntu-abc" }), [
    "wsl.exe", "-d", "ubuntu", "--exec", "systemctl", "--user", "stop", "dsh-wsl-ubuntu-abc.scope",
  ]);
  assert.deepEqual(sessionScopeStopArgv({ wslPath: "wsl.exe", distro: "", unit: "dsh-wsl-ubuntu-abc" }), [
    "wsl.exe", "--exec", "systemctl", "--user", "stop", "dsh-wsl-ubuntu-abc.scope",
  ], "an empty distro leaves the default distro to wsl.exe");
});

// `--collect` is a `systemctl start` / `systemd-run` option. `systemctl stop`
// rejects it ("unrecognized option", exit 1) on every systemd, so a stop that
// carries it stops nothing and the session's scope outlives the session —
// which is exactly the leak the stop exists to close. Every Gate run from
// 5c11804c failed native-session.sh on this, and the stop tolerates every
// outcome, so nothing else ever reported it. A scope needs no collecting: its
// unit unloads with its last process, whether that process exited 0 or not.
check("the stop argv never passes --collect, which systemctl stop rejects", () => {
  for (const argv of [
    sessionScopeStopArgv({ wslPath: "wsl.exe", distro: "ubuntu", unit: "dsh-wsl-ubuntu-abc" }),
    sessionScopeStopArgv({ wslPath: "wsl.exe", distro: "", unit: "dsh-wsl-ubuntu-abc" }),
  ]) {
    assert.ok(!argv.includes("--collect"), `systemctl stop was given --collect: ${argv.join(" ")}`);
  }
});

check("the preflight script names each gate and its remedy", () => {
  const script = sessionScopeProbeScript();
  assert.match(script, /\[ -d \/run\/systemd\/system \]/);
  assert.match(script, /echo no-systemd/);
  assert.match(script, /systemctl --user is-system-running/);
  assert.match(script, /echo no-user-manager/);
  assert.match(script, /command -v systemd-run/);
  assert.match(script, /echo no-systemd-run/);
  assert.match(script, /Linger=yes/);
  assert.match(script, /echo no-linger/);
  assert.match(script, /echo ok$/);
  assert.equal(script.split("\n").length, 6, "one line per gate plus the success line");
});

check("the preflight argv runs that script through the distro's sh", () => {
  const argv = sessionScopeProbeArgv({ wslPath: "wsl.exe", distro: "ubuntu" });
  assert.deepEqual(argv.slice(0, 6), ["wsl.exe", "-d", "ubuntu", "--exec", "sh", "-c"]);
  assert.equal(argv[6], sessionScopeProbeScript());
  const bare = sessionScopeProbeArgv({ wslPath: "wsl.exe", distro: "" });
  assert.deepEqual(bare.slice(0, 4), ["wsl.exe", "--exec", "sh", "-c"]);
});

check("the preflight verdict maps to a remedy", () => {
  assert.equal(sessionScopeProblem({ output: { stdout: "ok\n" }, distro: "ubuntu" }), null);
  assert.match(sessionScopeProblem({ output: { stdout: "no-systemd" }, distro: "ubuntu" }) ?? "", /wsl\.conf/);
  assert.match(sessionScopeProblem({ output: { stdout: "no-user-manager" }, distro: "ubuntu" }) ?? "", /user manager/);
  assert.match(sessionScopeProblem({ output: { stdout: "no-systemd-run" }, distro: "ubuntu" }) ?? "", /systemd-run/);
  assert.match(sessionScopeProblem({ output: { stdout: "no-linger" }, distro: "ubuntu" }) ?? "", /loginctl enable-linger/);
  const failed = sessionScopeProblem({ output: { stdout: "", error: "wsl.exe failed: boom" }, distro: "ubuntu" }) ?? "";
  assert.match(failed, /preflight/);
  assert.match(failed, /boom/);
});

check("the no-linger remedy keeps its command verbatim in the configured language", () => {
  configureMessagesLocale("zh");
  try {
    const remedy = sessionScopeProblem({ output: { stdout: "no-linger" }, distro: "ubuntu" }) ?? "";
    assert.match(remedy, /loginctl enable-linger \$USER/, "the remedy command survives translation");
    assert.match(remedy, /ubuntu/, "the distro name is interpolated");
    assert.doesNotMatch(remedy, /outlive a login session/, "the sentence is not the english one");
  } finally {
    resetMessagesLocaleForTests();
  }
});

check("the stale-scope sweep only stops scopes without a live agent", () => {
  const script = sessionScopeSweepScript();
  assert.match(script, /list-units 'dsh-wsl-\*\.scope'/);
  assert.match(script, /wsl-agent\.sh/, "the shell agent is a liveness marker");
  assert.match(script, /dsh-wsl-agent/, "the native agent is a liveness marker too");
  assert.match(script, /systemctl --user stop "\$unit"/u, "a stale scope is stopped with a plain stop, which systemctl accepts");
  assert.doesNotMatch(script, /--collect/u, "systemctl stop rejects --collect; a sweep that passes it stops nothing");
  assert.match(script, /exit 0/, "a missing user manager is a no-op, not a failure");
  // A scope that systemd has created but not yet exec'd the agent into has an
  // empty cgroup.procs; it must not be judged stale before the startup grace.
  assert.match(script, /\[ -r "\/sys\/fs\/cgroup\$cg\/cgroup\.procs" \] \|\| continue/, "an unreadable cgroup proves nothing");
  assert.match(script, /ActiveEnterTimestampMonotonic/, "the sweep reads the unit's age");
  assert.ok(script.includes(String(SCOPE_STARTUP_GRACE_SECONDS * 1_000_000)), "the sweep waits out the startup grace");
});

check("sessionLimitProperties validates bounds and places --property= flags before --", () => {
  assert.deepEqual(sessionLimitProperties(undefined), []);
  assert.deepEqual(sessionLimitProperties({}), []);
  assert.deepEqual(
    sessionScopePrefix("dsh-wsl-ubuntu-abc", { memoryHigh: "4G", memoryMax: "6G", tasksMax: 512, cpuQuota: "200%" }),
    [
      "systemd-run", "--user", "--scope", "--quiet", "--unit", "dsh-wsl-ubuntu-abc",
      "--property=MemoryHigh=4G",
      "--property=MemoryMax=6G",
      "--property=TasksMax=512",
      "--property=CPUQuota=200%",
      "--",
    ],
  );
  assert.deepEqual(sessionLimitProperties({ memoryHigh: "infinity", cpuQuota: "75.5%" }), [
    "--property=MemoryHigh=infinity",
    "--property=CPUQuota=75.5%",
  ]);
  for (const bad of [
    { memoryHigh: "4G --exec" },
    { memoryMax: "0M" },
    { memoryHigh: "-1G" },
    { tasksMax: 0 },
    { tasksMax: 1.5 },
    { tasksMax: 1_000_001 },
    { cpuQuota: "0%" },
    { cpuQuota: "100%;id" },
  ]) {
    assert.throws(() => sessionLimitProperties(bad), RangeError, `rejects malformed limit ${JSON.stringify(bad)}`);
  }
});

await runChecks("session-scope");
