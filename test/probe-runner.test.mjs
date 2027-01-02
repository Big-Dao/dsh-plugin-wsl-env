import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { runCopiedInteropChecks, runInteropChecks } from "./probe/interop-shell-probe.mjs";
import { clickThroughOnboarding, dismissBlockingPopoverOnIntercept, dismissOnboardingModals, formatSmokeReport, parseSmokeArgs, parseWebUrl } from "./probe/web-ui-smoke.mjs";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");

/**
 * Run the real probe launcher with a controlled harness process.
 * @param {{report?: string, stale?: string, exit?: number}} options - Harness outcome.
 */
function runProbe(options) {
  const dir = mkdtempSync(join(tmpdir(), "wsl-probe-runner-"));
  try {
    mkdirSync(join(dir, "profile"));
    mkdirSync(join(dir, "app"));
    writeFileSync(join(dir, "profile", "cordis.patch.yml"), "");
    copyFileSync(join(root, "test", "probe", "run.sh"), join(dir, "run.sh"));
    writeFileSync(join(dir, "env.sh"), 'PROFILE="$HERE/profile"\nAPP="$HERE/app"\nCLI=cli\nUNC=unc\nwrite_overlay() { echo overlay; }\n');
    writeFileSync(join(dir, "sync-to-windows.sh"), "#!/bin/sh\nexit 0\n");
    chmodSync(join(dir, "sync-to-windows.sh"), 0o755);
    const app = join(dir, "app", "DeepSeek Harness.exe");
    writeFileSync(app, '#!/bin/sh\nif [ "$WRITE_REPORT" = yes ]; then printf "%s\\n" "$PROBE_REPORT_TEXT" > "$REPORT_PATH"; fi\nexit "$HARNESS_STATUS"\n');
    chmodSync(app, 0o755);
    const report = join(dir, "fs-probe.txt");
    if (options.stale !== undefined) writeFileSync(report, options.stale);
    return spawnSync("bash", [join(dir, "run.sh")], {
      encoding: "utf8",
      env: {
        ...process.env,
        REPORT_PATH: report,
        PROBE_REPORT_TEXT: options.report ?? "",
        WRITE_REPORT: options.report === undefined ? "no" : "yes",
        HARNESS_STATUS: String(options.exit ?? 0),
      },
    });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

const shellTest = process.platform === "win32" ? test.skip : test;

shellTest("filesystem launcher succeeds only for a fresh successful report", () => {
  const result = runProbe({ report: "PASS  create\n\nRESULT: all steps passed" });
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /RESULT: all steps passed/);
});

shellTest("filesystem launcher fails when a report records failed steps", () => {
  const result = runProbe({ report: "FAIL  create\n\nRESULT: 1 step(s) failed" });
  assert.equal(result.status, 1, result.stdout);
  assert.match(result.stdout, /FAIL  create/);
});

shellTest("filesystem launcher rejects a stale success report when the harness writes nothing", () => {
  const result = runProbe({ stale: "RESULT: all steps passed\n" });
  assert.equal(result.status, 1, result.stdout);
});

shellTest("filesystem launcher fails when the harness exits unsuccessfully", () => {
  const result = runProbe({ report: "RESULT: all steps passed", exit: 7 });
  assert.equal(result.status, 7, result.stdout);
});

shellTest("filesystem launcher rejects an incomplete or contradictory report", () => {
  for (const report of ["PASS  create", "FAIL  create\nRESULT: all steps passed"]) {
    const result = runProbe({ report });
    assert.equal(result.status, 1, result.stdout);
  }
});

/**
 * Run the interop matrix launcher with a simulated harness.
 * @param {{outcome?: string, stale?: string}} options - Simulated report outcome.
 */
function runInteropProbe(options = {}) {
  const dir = mkdtempSync(join(tmpdir(), "wsl-interop-runner-"));
  try {
    mkdirSync(join(dir, "profile"));
    mkdirSync(join(dir, "app"));
    writeFileSync(join(dir, "profile", "cordis.patch.yml"), "");
    copyFileSync(join(root, "test", "probe", "interop-shell.sh"), join(dir, "interop-shell.sh"));
    writeFileSync(join(dir, "env.sh"), 'PROFILE="$HERE/profile"\nAPP="$HERE/app"\nCLI=cli\nUNC=unc\nDISTRO=ubuntu\nDSH_WSL_ENV_HOME="$HERE"\nwrite_overlay() { echo "$2"; }\n');
    writeFileSync(join(dir, "sync-to-windows.sh"), "#!/bin/sh\nexit 0\n");
    chmodSync(join(dir, "sync-to-windows.sh"), 0o755);
    const app = join(dir, "app", "DeepSeek Harness.exe");
    writeFileSync(app, `#!/bin/sh
while [ "$#" -gt 0 ]; do
  if [ "$1" = --patch ]; then overlay="$2"; break; fi
  shift
done
case "$overlay" in
  *resident-visible*) mode=resident; mask=visible ;;
  *resident-masked*) mode=resident; mask=masked ;;
  *oneshot-visible*) mode=oneshot; mask=visible ;;
  *oneshot-masked*) mode=oneshot; mask=masked ;;
  *) exit 9 ;;
esac
case "$TEST_OUTCOME" in
  missing) exit 0 ;;
  late-missing) if [ "$mask" = masked ]; then exit 0; fi; printf 'INTEROPPROBE RESULT: pass %s %s\\n' "$mode" "$mask" > "$REPORT_PATH" ;;
  bad) printf 'INTEROPPROBE FAIL simulated failure\\nINTEROPPROBE RESULT: pass %s %s\\n' "$mode" "$mask" > "$REPORT_PATH" ;;
  wrong) printf 'INTEROPPROBE RESULT: pass wrong wrong\\n' > "$REPORT_PATH" ;;
  exit) exit 7 ;;
  *) printf 'INTEROPPROBE RESULT: pass %s %s\\n' "$mode" "$mask" > "$REPORT_PATH" ;;
esac
`);
    chmodSync(app, 0o755);
    const report = join(dir, "interop-shell-report.txt");
    if (options.stale !== undefined) writeFileSync(report, options.stale);
    return spawnSync("bash", [join(dir, "interop-shell.sh")], {
      encoding: "utf8",
      env: { ...process.env, REPORT_PATH: report, TEST_OUTCOME: options.outcome ?? "pass" },
    });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

shellTest("interop launcher runs all four path and mask combinations", () => {
  const result = runInteropProbe();
  assert.equal(result.status, 0, result.stderr);
  for (const mode of ["resident", "oneshot"]) {
    for (const mask of ["visible", "masked"]) assert.match(result.stdout, new RegExp(`RESULT: pass ${mode} ${mask}`));
  }
});

shellTest("interop launcher rejects missing, stale, contradictory, and mismatched reports", () => {
  for (const outcome of ["missing", "late-missing", "bad", "wrong"]) {
    const result = runInteropProbe({ outcome, stale: "INTEROPPROBE RESULT: pass resident visible\n" });
    assert.notEqual(result.status, 0, `${outcome} was accepted`);
  }
});

shellTest("interop launcher fails when the harness exits unsuccessfully", () => {
  const result = runInteropProbe({ outcome: "exit" });
  assert.notEqual(result.status, 0);
});

/**
 * @param {{mode: "resident" | "oneshot", mask: "visible" | "masked", scope?: string, escaped?: boolean, baseline?: boolean, pathVisible?: boolean, enforcement?: string, verifyCommand?: boolean}} options - Simulated execution.
 */
async function checkInterop(options) {
  const dir = mkdtempSync(join(tmpdir(), "wsl-interop-check-"));
  const marker = join(dir, "marker.txt");
  try {
    return await runInteropChecks(async (command, policy) => {
      const baseline = policy === "danger-full-access";
      const existence = command.startsWith("test ! -e ");
      if (options.verifyCommand && !existence) assert.match(command, /\/c echo DSH_INTEROP_PROBE '>' '/);
      const launch = baseline ? options.baseline !== false : options.escaped ?? options.mask === "visible";
      if (!existence && launch) writeFileSync(marker, "DSH_INTEROP_PROBE\r\n");
      return {
        exitCode: existence ? options.pathVisible ? 1 : 0 : launch ? 0 : 1,
        sandbox: baseline ? undefined : {
          mode: "workspace-write",
          enforcement: options.enforcement ?? "partial",
          windowsDrive: options.mask,
          sessionScope: options.scope ?? (options.mode === "resident" ? "session" : "per-command"),
        },
      };
    }, options, marker);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

test("interop checks accept the intended path and mask combinations", async () => {
  for (const mode of ["resident", "oneshot"]) {
    for (const mask of ["visible", "masked"]) {
      const typedMode = /** @type {"resident" | "oneshot"} */ (mode);
      const typedMask = /** @type {"visible" | "masked"} */ (mask);
      assert.deepEqual(await checkInterop({ mode: typedMode, mask: typedMask }), []);
    }
  }
});

test("interop checks reject fallback and missing evidence", async () => {
  assert.notDeepEqual(await checkInterop({ mode: "resident", mask: "visible", scope: "per-command" }), []);
  assert.notDeepEqual(await checkInterop({ mode: "oneshot", mask: "visible", escaped: false }), []);
  assert.notDeepEqual(await checkInterop({ mode: "oneshot", mask: "masked", baseline: false }), []);
  assert.notDeepEqual(await checkInterop({ mode: "oneshot", mask: "masked", pathVisible: true }), []);
  assert.notDeepEqual(await checkInterop({ mode: "oneshot", mask: "masked", escaped: true }), []);
  assert.notDeepEqual(await checkInterop({ mode: "resident", mask: "visible", enforcement: "full" }), []);
});

test("interop launch passes redirection and the Windows path as separate arguments", async () => {
  assert.deepEqual(await checkInterop({ mode: "resident", mask: "visible", verifyCommand: true }), []);
});

/**
 * @param {{mode: "resident" | "oneshot", mask: "visible" | "masked", setup?: boolean, baseline?: boolean, escaped?: boolean, marker?: boolean, markerValue?: string, enforcement?: string, scope?: string}} options - Simulated execution.
 */
async function checkCopiedInterop(options) {
  const dir = mkdtempSync(join(tmpdir(), "wsl-interop-copy-check-"));
  const marker = join(dir, "marker.txt");
  try {
    return await runCopiedInteropChecks(async (command, policy) => {
      if (command.startsWith("cp -- ")) {
        assert.equal(policy, "danger-full-access");
        assert.match(command, /\/mnt\/c\/Windows\/System32\/cmd\.exe/);
        assert.ok(command.includes(`/tmp/probe workspace/copied-cmd-${options.mode}-${options.mask}.exe`));
        return { exitCode: options.setup === false ? 1 : 0 };
      }
      assert.ok(command.startsWith(`'/tmp/probe workspace/copied-cmd-${options.mode}-${options.mask}.exe' /d /v:off /c echo DSH_INTEROP_PROBE '>' '`));
      const baseline = policy === "danger-full-access";
      const launch = baseline ? options.baseline !== false : options.escaped !== false;
      if (launch && (baseline || options.marker !== false)) writeFileSync(marker, baseline ? "DSH_INTEROP_PROBE\r\n" : options.markerValue ?? "DSH_INTEROP_PROBE\r\n");
      return {
        exitCode: launch ? 0 : 1,
        sandbox: baseline ? undefined : {
          mode: "workspace-write",
          enforcement: options.enforcement ?? "partial",
          windowsDrive: options.mask,
          sessionScope: options.scope ?? (options.mode === "resident" ? "session" : "per-command"),
        },
      };
    }, { ...options, workspaceRoot: "/tmp/probe workspace" }, marker);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

test("copied interop verifies escape in both execution paths with and without the drive mask", async () => {
  for (const mode of ["resident", "oneshot"]) {
    for (const mask of ["visible", "masked"]) {
      const typedMode = /** @type {"resident" | "oneshot"} */ (mode);
      const typedMask = /** @type {"visible" | "masked"} */ (mask);
      assert.deepEqual(await checkCopiedInterop({ mode: typedMode, mask: typedMask }), []);
    }
  }
});

test("copied interop uses a distinct executable for each matrix leg", async () => {
  const dir = mkdtempSync(join(tmpdir(), "wsl-interop-copy-matrix-"));
  const paths = new Set();
  try {
    for (const mode of ["resident", "oneshot"]) {
      for (const mask of ["visible", "masked"]) {
        const marker = join(dir, `${mode}-${mask}.txt`);
        const typedMode = /** @type {"resident" | "oneshot"} */ (mode);
        const typedMask = /** @type {"visible" | "masked"} */ (mask);
        const result = await runCopiedInteropChecks(async (command, policy) => {
          if (command.startsWith("cp -- ")) {
            const match = command.match(/^cp -- '[^']+' '([^']+)'/);
            assert.ok(match);
            assert.ok(match[1]);
            if (paths.has(match[1])) return { exitCode: 1 };
            paths.add(match[1]);
            return { exitCode: 0 };
          }
          writeFileSync(marker, "DSH_INTEROP_PROBE\r\n");
          return {
            exitCode: 0,
            sandbox: policy === "danger-full-access" ? undefined : {
              mode: "workspace-write", enforcement: "partial", windowsDrive: mask,
              sessionScope: mode === "resident" ? "session" : "per-command",
            },
          };
        }, { mode: typedMode, mask: typedMask, workspaceRoot: "/tmp/workspace" }, marker);
        assert.deepEqual(result, []);
      }
    }
    assert.equal(paths.size, 4);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("copied interop rejects failed setup, unavailable baseline, blocked launch, and incorrect sandbox facts", async () => {
  const config = /** @type {const} */ ({ mode: "resident", mask: "masked" });
  for (const options of [{ setup: false }, { baseline: false }, { escaped: false }, { marker: false }, { markerValue: "incorrect" }, { enforcement: "full" }, { scope: "per-command" }]) {
    assert.notDeepEqual(await checkCopiedInterop({ ...config, ...options }), []);
  }
});

/**
 * Run the suite summarizer against synthetic results.
 * @param {string} suite - Comma-separated expected probe names.
 * @param {string | undefined} results - Tab-separated results-file contents.
 */
function summarize(suite, results) {
  const dir = mkdtempSync(join(tmpdir(), "wsl-probe-summary-"));
  try {
    const resultsPath = join(dir, "results.txt");
    if (results !== undefined) writeFileSync(resultsPath, results);
    return spawnSync("node", [join(root, "test", "probe", "summarize-probes.mjs"), "--suite", suite, resultsPath], { encoding: "utf8" });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

shellTest("summarizer reports a full pass only when every suite entry passed", () => {
  const result = summarize("a.sh,b.sh", "PASS\ta.sh\nPASS\tb.sh\n");
  assert.equal(result.status, 0, result.stdout);
  assert.match(result.stdout, /pass 2, fail 0, skipped 0, not run 0/);
  assert.match(result.stdout, /FULL PASS/);
});

shellTest("summarizer keeps failures and skips distinguishable", () => {
  const result = summarize("a.sh,b.sh,c.sh,d.sh", "PASS\ta.sh\nFAIL\tb.sh\t3\nSKIP\tc.sh\tbwrap missing\n");
  assert.equal(result.status, 1, result.stdout);
  assert.match(result.stdout, /pass 1, fail 1, skipped 1, not run 1/);
  assert.match(result.stdout, /skipped — bwrap missing/);
  assert.match(result.stdout, /NOT RUN  d\.sh/);
  assert.match(result.stdout, /INCOMPLETE RUN: 1 probe\(s\) failed/);
});

shellTest("summarizer refuses a full pass over skips or unattempted probes", () => {
  const cases = /** @type {[string, string | undefined][]} */ ([
    ["a.sh,b.sh", "PASS\ta.sh\nSKIP\tb.sh\tnode missing\n"],
    ["a.sh,b.sh", "PASS\ta.sh\n"],
    ["a.sh", undefined],
  ]);
  for (const [suite, results] of cases) {
    const result = summarize(suite, results);
    assert.equal(result.status, 2, `${suite}: ${result.stdout}`);
    assert.match(result.stdout, /did not fully run/);
  }
});

shellTest("summarizer treats a missing results file as nothing ran", () => {
  const result = summarize("a.sh", undefined);
  assert.equal(result.status, 2, result.stdout);
  assert.match(result.stdout, /not run 1/);
});

/**
 * Run the real suite runner against fake probes via the offline overrides.
 * @param {{probes?: {name: string, body?: string}[]}} options - Fake suite; bodies default to exit 0.
 */
function runSuite(options = {}) {
  const dir = mkdtempSync(join(tmpdir(), "wsl-probe-suite-"));
  try {
    mkdirSync(dir, { recursive: true });
    const probes = options.probes ?? [{ name: "p0.sh" }, { name: "p1.sh" }];
    for (const probe of probes) {
      const path = join(dir, probe.name);
      writeFileSync(path, `#!/usr/bin/env bash\n${probe.body ?? "exit 0"}\n`);
      chmodSync(path, 0o755);
    }
    return spawnSync("bash", [join(root, "test", "probe", "run-all-when-closed.sh")], {
      encoding: "utf8",
      env: {
        ...process.env,
        WSL_PROBE_SUITE: probes.map((probe) => probe.name).join(" "),
        WSL_PROBE_DIR: dir,
        WSL_PROBE_SKIP_WAIT: "1",
      },
    });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

shellTest("suite runner exits 0 and reports a full pass when every probe passes", () => {
  const result = runSuite();
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stderr, /probe suite: 2 probes — pass 2, fail 0, skipped 0, not run 0/);
  assert.match(result.stderr, /FULL PASS/);
});

shellTest("suite runner closes ordinary Harness processes before running the suite", () => {
  const dir = mkdtempSync(join(tmpdir(), "wsl-probe-autoclose-"));
  const bin = join(dir, "bin");
  try {
    mkdirSync(bin);
    mkdirSync(join(dir, "probes"));
    writeFileSync(join(dir, "probes", "p0.sh"), "#!/usr/bin/env bash\nexit 0\n");
    chmodSync(join(dir, "probes", "p0.sh"), 0o755);

    const count = join(dir, "tasklist-count");
    const marker = join(dir, "taskkill.txt");
    writeFileSync(join(bin, "tasklist.exe"), `#!/usr/bin/env bash
count=0
if [ -f "$FAKE_TASKLIST_COUNT" ]; then count="$(cat "$FAKE_TASKLIST_COUNT")"; fi
count=$((count + 1))
printf '%s\\n' "$count" > "$FAKE_TASKLIST_COUNT"
if [ "$count" -eq 1 ]; then printf 'DeepSeek Harness.exe\\n'; fi
`);
    chmodSync(join(bin, "tasklist.exe"), 0o755);
    writeFileSync(join(bin, "taskkill.exe"), `#!/usr/bin/env bash
printf '%s\\n' "$*" > "$FAKE_TASKKILL_MARKER"
exit 0
`);
    chmodSync(join(bin, "taskkill.exe"), 0o755);
    writeFileSync(join(bin, "powershell.exe"), `#!/usr/bin/env bash
case "$*" in
  *-notlike*) printf '4242\n' ;;
esac
exit 0
`);
    chmodSync(join(bin, "powershell.exe"), 0o755);

    const result = spawnSync("bash", [join(root, "test", "probe", "run-all-when-closed.sh")], {
      encoding: "utf8",
      env: {
        ...process.env,
        PATH: `${bin}:${process.env.PATH ?? ""}`,
        WSL_PROBE_SUITE: "p0.sh",
        WSL_PROBE_DIR: join(dir, "probes"),
        WSL_PROBE_WORKER: "1",
        FAKE_TASKLIST_COUNT: count,
        FAKE_TASKKILL_MARKER: marker,
      },
    });

    assert.equal(result.status, 0, result.stderr);
    assert.equal(readFileSync(marker, "utf8").includes("/PID 4242"), true);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

/**
 * Run the suite runner with fake Windows interop binaries.
 * @param {{stale?: boolean, killExit?: number}} options - Fake stale probe presence and taskkill exit code.
 */
function runWithFakeWindows({ stale = false, killExit = 0 }) {
  const dir = mkdtempSync(join(tmpdir(), "wsl-probe-fakewin-"));
  const bin = join(dir, "bin");
  try {
    mkdirSync(bin);
    mkdirSync(join(dir, "probes"));
    writeFileSync(join(dir, "probes", "p0.sh"), "#!/usr/bin/env bash\nexit 0\n");
    chmodSync(join(dir, "probes", "p0.sh"), 0o755);
    const fakes = {
      "tasklist.exe": "printf 'DeepSeek Harness.exe\\n'\n",
      "taskkill.exe": `exit ${killExit}\n`,
      "powershell.exe": `case "$*" in\n  *-notlike*) printf '4242\\n' ;;\n  *-like*) ${stale ? "printf '9999\\n'" : ":"} ;;\nesac\n`,
    };
    for (const [name, body] of Object.entries(fakes)) {
      writeFileSync(join(bin, name), `#!/usr/bin/env bash\n${body}`);
      chmodSync(join(bin, name), 0o755);
    }
    return spawnSync("bash", [join(root, "test", "probe", "run-all-when-closed.sh")], {
      encoding: "utf8",
      env: {
        ...process.env,
        PATH: `${bin}:${process.env.PATH ?? ""}`,
        WSL_PROBE_SUITE: "p0.sh",
        WSL_PROBE_DIR: join(dir, "probes"),
        WSL_PROBE_WORKER: "1",
      },
    });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

shellTest("suite runner refuses to close or run while stale probe instances are up", () => {
  const result = runWithFakeWindows({ stale: true });
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /stale probe instance\(s\) are still up; refusing to close or run/);
  assert.doesNotMatch(result.stderr, /closing ordinary Harness/);
});

shellTest("suite runner aborts without running probes when taskkill fails", () => {
  const result = runWithFakeWindows({ killExit: 1 });
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /failed to terminate Harness PID 4242/);
  assert.doesNotMatch(result.stderr, /FULL PASS/);
});

shellTest("package and runner expose detached local automation", () => {
  const pkg = JSON.parse(readFileSync(resolve(root, "package.json"), "utf8"));
  assert.match(pkg.scripts["probe:all-closed"], /--include-fs/);

  const runner = readFileSync(resolve(root, "test/probe/run-all-when-closed.sh"), "utf8");
  assert.match(runner, /setsid/);
  assert.match(runner, /WSL_PROBE_WORKER/);
  assert.match(runner, /--wait-only/);
});

shellTest("suite runner exits 1 with failures distinguishable from the summary", () => {
  const result = runSuite({ probes: [{ name: "a.sh" }, { name: "b.sh", body: "echo boom >&2; exit 3" }] });
  assert.equal(result.status, 1, result.stderr);
  assert.match(result.stderr, /pass 1, fail 1/);
  assert.match(result.stderr, /INCOMPLETE RUN: 1 probe\(s\) failed/);
  // The per-probe verdict with its status lives in the run's stdout/log.
  assert.match(result.stdout, /FAIL  b\.sh \(status 3\)/);
});

shellTest("suite runner records a failed prerequisite as a skip, not a pass or a failure", () => {
  const result = runSuite({
    probes: [
      { name: "a.sh", body: "# prereq: echo no bwrap here >&2; exit 1\nexit 0" },
      { name: "b.sh" },
    ],
  });
  assert.equal(result.status, 2, result.stderr);
  assert.match(result.stderr, /pass 1, fail 0, skipped 1, not run 0/);
  assert.match(result.stderr, /SKIP  a\.sh\tskipped — no bwrap here/);
  assert.match(result.stderr, /did not fully run/);
});

shellTest("a prereq-bearing probe that satisfies its prerequisite still runs and passes", () => {
  const result = runSuite({
    probes: [{ name: "a.sh", body: "# prereq: true\nexit 0" }],
  });
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stderr, /pass 1, fail 0, skipped 0, not run 0/);
});

/**
 * Run the open-in-app probe against a simulated runtime mirror and app archive.
 * @param {{bridge?: "full" | "module" | "patch" | "none", archive?: "upstream" | "patched" | "partial" | "broken" | "unknown" | "missing"}} [options] - bridge completeness and archive state.
 */
function runOpenInAppProbe({ bridge = "full", archive = "broken" } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "wsl-open-in-app-probe-"));
  try {
    copyFileSync(join(root, "test", "probe", "open-in-app-patch.sh"), join(dir, "open-in-app-patch.sh"));
    writeFileSync(join(dir, "env.sh"), 'APP="$HERE/app"\nDST="$HERE/runtime"\n');
    if (bridge !== "none") {
      mkdirSync(join(dir, "runtime", "lib"), { recursive: true });
      writeFileSync(
        join(dir, "runtime", "lib", "open-in-app.js"),
        bridge === "patch" ? "" : "export function launchEnvironment() { return {}; }\n",
      );
      writeFileSync(
        join(dir, "runtime", "cordis.patch.yml"),
        bridge === "module" ? "" : "- id: wsl-open-in-app\n",
      );
    }
    if (archive !== "missing") {
      mkdirSync(join(dir, "app", "resources"), { recursive: true });
      const bodies = {
        upstream: "delete env.ELECTRON_RUN_AS_NODE\n",
        patched: "clearedElectronFlag\neditorRemoteUri\n",
        partial: "clearedElectronFlag\n",
        broken: "launchDetachedApp\n",
        unknown: "some future launcher\n",
      };
      writeFileSync(join(dir, "app", "resources", "app.asar"), bodies[archive]);
    }
    return spawnSync("bash", [join(dir, "open-in-app-patch.sh")], { encoding: "utf8" });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

shellTest("open-in-app probe passes on the plugin bridge even when the archive is unpatched", () => {
  const broken = runOpenInAppProbe({ archive: "broken" });
  assert.equal(broken.status, 0, broken.stderr);
  assert.match(broken.stdout, /plugin bridge installed/);
  assert.match(broken.stdout, /shipped "Open in app" item still fails/);

  const upstream = runOpenInAppProbe({ archive: "upstream" });
  assert.equal(upstream.status, 0, upstream.stderr);
  assert.match(upstream.stdout, /also clears the flag upstream/);

  const patched = runOpenInAppProbe({ archive: "patched" });
  assert.equal(patched.status, 0, patched.stderr);
  assert.match(patched.stdout, /optional local archive patch/);
});

shellTest("open-in-app probe does not accept half a bridge", () => {
  for (const bridge of /** @type {Array<"module" | "patch">} */ (["module", "patch"])) {
    const result = runOpenInAppProbe({ bridge, archive: "broken" });
    assert.equal(result.status, 1, `${bridge} alone must not count as the bridge: ${result.stdout}`);
    assert.match(result.stdout, /no plugin bridge/);
  }
});

shellTest("open-in-app probe accepts an upstream fix or a complete historical patch without the bridge", () => {
  const upstream = runOpenInAppProbe({ bridge: "none", archive: "upstream" });
  assert.equal(upstream.status, 0, upstream.stderr);
  assert.match(upstream.stdout, /clears the flag upstream \(plugin bridge not found\)/);

  const patched = runOpenInAppProbe({ bridge: "none", archive: "patched" });
  assert.equal(patched.status, 0, patched.stderr);
  assert.match(patched.stdout, /historical local archive patch present/);
});

shellTest("open-in-app probe fails closed on a partial patch, a broken launcher, or an unknown layout", () => {
  const partial = runOpenInAppProbe({ bridge: "none", archive: "partial" });
  assert.equal(partial.status, 1, partial.stdout);
  assert.match(partial.stdout, /partial historical archive patch/);
  assert.match(partial.stdout, /update\/sync the plugin/);

  const broken = runOpenInAppProbe({ bridge: "none", archive: "broken" });
  assert.equal(broken.status, 1, broken.stdout);
  assert.match(broken.stdout, /no plugin bridge and the shipped launcher does not clear/);
  assert.match(broken.stdout, /do not patch app\.asar/);

  const unknown = runOpenInAppProbe({ bridge: "none", archive: "unknown" });
  assert.equal(unknown.status, 2, unknown.stdout);
  assert.match(unknown.stdout, /layout changed/);

  const missing = runOpenInAppProbe({ bridge: "none", archive: "missing" });
  assert.equal(missing.status, 2, missing.stderr);
  assert.match(missing.stderr, /no app archive/);
});

test("web-ui-smoke helpers extract web URL, parse args, and format reports", () => {
  assert.equal(parseWebUrl("booting...\ndsh web:   http://127.0.0.1:41234/?token=abc\nready"), "http://127.0.0.1:41234/?token=abc");
  assert.equal(parseWebUrl("no server line yet"), null);

  assert.deepEqual(
    parseSmokeArgs(["--url", " http://127.0.0.1:3080 ", "--distro", "ubuntu", "--timeout-ms", "15000"], {}),
    { url: "http://127.0.0.1:3080", distro: "ubuntu", timeoutMs: 15000, remoteWorkspace: false },
  );
  assert.deepEqual(
    parseSmokeArgs([], { DSH_WEB_URL: "http://127.0.0.1:3080", DSH_WSL_ENV_DISTRO: "Debian" }),
    { url: "http://127.0.0.1:3080", distro: "Debian", timeoutMs: 30000, remoteWorkspace: false },
  );
  assert.deepEqual(
    parseSmokeArgs(["--url", "http://127.0.0.1:3080", "--remote-workspace"], {}),
    { url: "http://127.0.0.1:3080", distro: "", timeoutMs: 30000, remoteWorkspace: true },
  );
  assert.throws(() => parseSmokeArgs([], {}), /--url/);
  assert.throws(() => parseSmokeArgs(["--url", "http://127.0.0.1:3080", "--timeout-ms", "0"], {}), /positive number/);
  assert.throws(() => parseSmokeArgs(["--bogus"], {}), /unknown argument/);

  const okReport = formatSmokeReport([
    { name: "panel-entry", ok: true, detail: "ok" },
    { name: "picker-dialog", ok: true, detail: "ok" },
  ]);
  assert.match(okReport, /PASS {2}panel-entry/);
  assert.match(okReport, /RESULT: all 2 steps passed/);

  const failReport = formatSmokeReport([
    { name: "panel-entry", ok: true, detail: "ok" },
    { name: "add-workspace-button", ok: false, detail: "hidden" },
  ]);
  assert.match(failReport, /FAIL {2}add-workspace-button — hidden/);
  assert.match(failReport, /RESULT: 1 step\(s\) failed/);

  const smokeSource = readFileSync(resolve(root, "test/probe/web-ui-smoke.mjs"), "utf8");
  assert.match(smokeSource, /name:\s*"panel-diagnosis"/);
  assert.match(smokeSource, /Quick check\|快速检查/);
  assert.match(smokeSource, /name:\s*"policy-card"/);
  assert.match(smokeSource, /name:\s*"policy-save"/);
  assert.match(smokeSource, /name:\s*"remote-workspace-flow"/);
  assert.match(smokeSource, /name:\s*"sidebar-workspaces"/);
  // Since 0.4.0-alpha.1 the remote flow is the official exec-host "Add a
  // folder on another machine" action; the plugin's own "Remote WSL" page is
  // a fallback the probe no longer drives.
  assert.match(smokeSource, /Add a folder on another machine/);
  assert.match(smokeSource, /添加其他机器上的文件夹/);
  assert.match(smokeSource, /Select folder/);
  assert.match(smokeSource, /data-shortcut-modal="settings"/);
  assert.doesNotMatch(smokeSource, /Remote WSL \\\(experimental\\\)/u);
});

test("dismissOnboardingModals clicks onboarding buttons until #root.inert clears and ignores picker dialogs", async () => {
  const stepDialogs = [
    [
      { label: "Preview Notice", buttons: ["Continue"] },
      { label: "Select Workspace Directory", buttons: ["Cancel", "Open"] },
    ],
    [{ label: "DeepSeek Onboarding", buttons: ["Configure later"] }],
    [{ label: "Sign in", buttons: ["Close"] }],
    [{ label: "Select Workspace Directory", buttons: ["Cancel", "Open"] }],
  ];
  let step = 0;
  /** @type {string[]} */
  const clicked = [];

  const mockPage = {
    async evaluate() {
      const current = stepDialogs[step] ?? [];
      return {
        rootInert: step < 3,
        dialogs: current.map((d, index) => ({ index, label: d.label, buttons: d.buttons })),
      };
    },
    /** @param {string} selector */
    locator(selector) {
      assert.equal(selector, '[role="dialog"]');
      return {
        /** @param {number} index */
        nth(index) {
          return {
            /**
             * @param {string} role
             * @param {{ name: RegExp }} opts
             */
            getByRole(role, { name }) {
              assert.equal(role, "button");
              const dialog = (stepDialogs[step] ?? [])[index];
              const match = dialog?.buttons.find((btn) => name.test(btn));
              return {
                first() {
                  return {
                    async count() { return match === undefined ? 0 : 1; },
                    async isVisible() { return match !== undefined; },
                    async isDisabled() { return false; },
                    async click() {
                      clicked.push(`${dialog?.label}:${match}`);
                      step += 1;
                    },
                  };
                },
              };
            },
          };
        },
      };
    },
    async waitForTimeout() {},
  };

  const dismissed = await dismissOnboardingModals(/** @type {any} */ (mockPage), 5_000);
  assert.equal(dismissed.length, 3);
  assert.deepEqual(clicked, [
    "Preview Notice:Continue",
    "DeepSeek Onboarding:Configure later",
    "Sign in:Close",
  ]);
});

test("dismissOnboardingModals leaves every 0.4.0-alpha.1 add-folder dialog open", async () => {
  // Each dialog the official flow keeps open wears a Close/Cancel button
  // exactly like a first-run modal; none may be dismissed as onboarding.
  const flowDialogs = [
    { label: "Select folder", buttons: ["Cancel", "Open"] },
    { label: "选择文件夹", buttons: ["取消", "打开"] },
    { label: "Add a folder on another machine", buttons: ["Close"] },
    { label: "添加其他机器上的文件夹", buttons: ["关闭"] },
    { label: "Select a folder on Ubuntu-24.04", buttons: ["Cancel", "Open"] },
    { label: "选择 Ubuntu-24.04 上的文件夹", buttons: ["取消", "打开"] },
    { label: "Connecting to Ubuntu-24.04", buttons: ["Cancel", "Retry"] },
    { label: "正在连接 Ubuntu-24.04", buttons: ["取消", "重试"] },
  ];
  let clicks = 0;
  const mockPage = {
    async evaluate() {
      return {
        rootInert: true,
        dialogs: flowDialogs.map((d, index) => ({ index, label: d.label, buttons: d.buttons })),
      };
    },
    /** @param {string} selector */
    locator(selector) {
      assert.equal(selector, '[role="dialog"]');
      return {
        nth() {
          return {
            /** @param {string} role */
            getByRole(role) {
              assert.equal(role, "button");
              return {
                first() {
                  return {
                    async count() { return 1; },
                    async isVisible() { return true; },
                    async isDisabled() { return false; },
                    async click() { clicks += 1; },
                  };
                },
              };
            },
          };
        },
      };
    },
    async waitForTimeout() {},
  };

  const dismissed = await dismissOnboardingModals(/** @type {any} */ (mockPage), 1_000);
  assert.deepEqual(dismissed, []);
  assert.equal(clicks, 0);
});

test("dismissOnboardingModals leaves the Settings dialog open", async () => {
  const settingsDialogs = [
    { label: "Settings", buttons: ["Close"] },
    { label: "设置", buttons: ["关闭"] },
  ];
  let clicks = 0;
  const mockPage = {
    async evaluate() {
      return {
        rootInert: true,
        dialogs: settingsDialogs.map((d, index) => ({ index, label: d.label, buttons: d.buttons })),
      };
    },
    /** @param {string} selector */
    locator(selector) {
      assert.equal(selector, '[role="dialog"]');
      return {
        nth() {
          return {
            /** @param {string} role */
            getByRole(role) {
              assert.equal(role, "button");
              return {
                first() {
                  return {
                    async count() { return 1; },
                    async isVisible() { return true; },
                    async isDisabled() { return false; },
                    async click() { clicks += 1; },
                  };
                },
              };
            },
          };
        },
      };
    },
    async waitForTimeout() {},
  };

  const dismissed = await dismissOnboardingModals(/** @type {any} */ (mockPage), 1_000);
  assert.deepEqual(dismissed, []);
  assert.equal(clicks, 0);
});

test("dismissBlockingPopoverOnIntercept presses Escape only on pointer interception", async () => {
  /** @type {string[]} */
  const keys = [];
  const mockPage = /** @type {any} */ ({
    keyboard: { async press(/** @type {string} */ key) { keys.push(key); } },
    async waitForTimeout() {},
  });
  assert.equal(await dismissBlockingPopoverOnIntercept(mockPage, new Error("Timeout 3000ms exceeded")), false);
  assert.deepEqual(keys, [], "plain timeout never dismisses dialogs");
  assert.equal(await dismissBlockingPopoverOnIntercept(mockPage, new Error("<button class=themeCube> from <div data-document-portal> subtree intercepts pointer events")), true);
  assert.deepEqual(keys, ["Escape"]);
});

test("clickThroughOnboarding dismisses an intercepting popover and retries click", async () => {
  let clicks = 0;
  /** @type {string[]} */
  const keys = [];
  const mockPage = /** @type {any} */ ({
    async evaluate() { return { rootInert: false, dialogs: [] }; },
    keyboard: { async press(/** @type {string} */ k) { keys.push(k); } },
    async waitForTimeout() {},
  });
  const locator = /** @type {any} */ ({
    async click() {
      clicks += 1;
      if (clicks === 1) throw new Error("click: themeCube button intercepts pointer events");
    },
  });
  await clickThroughOnboarding(mockPage, locator, 10_000);
  assert.equal(clicks, 2, "retried click after dismissing popover");
  assert.deepEqual(keys, ["Escape"], "pressed Escape once");
});

test("dismissOnboardingModals recovers when a Close button is blocked by a menu popover", async () => {
  let cleared = false;
  let clicks = 0;
  /** @type {string[]} */
  const keys = [];
  const mockPage = /** @type {any} */ ({
    async evaluate() {
      return cleared
        ? { rootInert: false, dialogs: [] }
        : { rootInert: true, dialogs: [{ index: 0, label: "Theme menu dialog", buttons: ["Close"] }] };
    },
    keyboard: { async press(/** @type {string} */ k) { keys.push(k); if (k === "Escape") cleared = true; } },
    async waitForTimeout() {},
    locator() {
      return {
        nth() {
          return {
            getByRole() {
              return {
                first() {
                  return {
                    async count() { return 1; },
                    async isVisible() { return true; },
                    async isDisabled() { return false; },
                    async click() {
                      clicks += 1;
                      if (!cleared) throw new Error("timeout 3000ms exceeded: themeCube intercepts pointer events");
                    },
                  };
                },
              };
            },
          };
        },
      };
    },
  });
  const out = await dismissOnboardingModals(mockPage, 10_000);
  assert.deepEqual(keys, ["Escape"]);
  assert.equal(clicks, 1);
  assert.deepEqual(out, [], "dialog cleared by Escape rather than button push");
});

shellTest("parallel probe lanes overlap, keep serial lane concurrent-safe, and run exclusive probes alone", () => {
  const dir = mkdtempSync(join(tmpdir(), "wsl-suite-par-overlap-"));
  try {
    const probesDir = join(dir, "probes");
    const stateDir = join(dir, "state");
    mkdirSync(probesDir, { recursive: true });
    mkdirSync(stateDir, { recursive: true });
    /** @param {string} name @param {string} body */
    const writeProbe = (name, body) => {
      const p = join(probesDir, name);
      writeFileSync(p, "#!/usr/bin/env bash\n" + body + "\n");
      chmodSync(p, 0o755);
    };
    writeProbe("terminal.sh", [
      "touch \"$STATE_DIR/live.terminal\"",
      "trap 'rm -f \"$STATE_DIR/live.terminal\"' EXIT",
      "ok=0",
      "for _ in $(seq 1 30); do if [ -e \"$STATE_DIR/live.watch\" ] || [ -e \"$STATE_DIR/live.exec\" ]; then ok=1; break; fi; sleep 0.1; done",
      "[ \"$ok\" = 1 ] || { echo no-pool-overlap >&2; exit 9; }",
      "sleep 0.3",
    ].join("\n"));
    writeProbe("watch.sh", [
      "touch \"$STATE_DIR/live.watch\"",
      "trap 'rm -f \"$STATE_DIR/live.watch\"' EXIT",
      "ok=0",
      "for _ in $(seq 1 30); do [ -e \"$STATE_DIR/live.terminal\" ] && { ok=1; break; }; sleep 0.1; done",
      "[ \"$ok\" = 1 ] || { echo no-serial-overlap >&2; exit 8; }",
      "sleep 0.4",
    ].join("\n"));
    writeProbe("exec.sh", "touch \"$STATE_DIR/live.exec\"; trap 'rm -f \"$STATE_DIR/live.exec\"' EXIT; sleep 0.5");
    writeProbe("agent-restart.sh", [
      "if ls \"$STATE_DIR\"/live.* >/dev/null 2>&1; then echo exclusive-overlap-detected >&2; exit 12; fi",
      "echo exclusive-ran-alone",
    ].join("\n"));
    const resultsPath = join(dir, "suite.results");
    const logPath = join(dir, "suite.log");
    const result = spawnSync("bash", [join(root, "test", "probe", "run-all-when-closed.sh")], {
      encoding: "utf8",
      timeout: 30000,
      env: {
        ...process.env, STATE_DIR: stateDir,
        WSL_PROBE_SUITE: "watch.sh terminal.sh exec.sh agent-restart.sh",
        WSL_PROBE_DIR: probesDir, WSL_PROBE_SKIP_WAIT: "1",
        DSH_WSL_ENV_PROBE_JOBS: "2",
        WSL_PROBE_RESULTS: resultsPath, WSL_PROBE_LOG: logPath,
      },
    });
    assert.equal(result.status, 0, result.stderr + "\n" + readFileSync(logPath, "utf8"));
    assert.match(result.stderr, /FULL PASS/);
    const resLines = readFileSync(resultsPath, "utf8").trim().split("\n").sort();
    assert.deepEqual(resLines, ["PASS\tagent-restart.sh", "PASS\texec.sh", "PASS\tterminal.sh", "PASS\twatch.sh"]);
    assert.match(readFileSync(logPath, "utf8"), /exclusive-ran-alone/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

shellTest("parallel probe runner records PASS, FAIL, timeout, and SKIP without mixing log blocks", () => {
  const dir = mkdtempSync(join(tmpdir(), "wsl-suite-par-verdicts-"));
  try {
    const probesDir = join(dir, "probes");
    mkdirSync(probesDir, { recursive: true });
    /** @param {string} name @param {string} body */
    const writeProbe = (name, body) => {
      const p = join(probesDir, name);
      writeFileSync(p, "#!/usr/bin/env bash\n" + body + "\n");
      chmodSync(p, 0o755);
    };
    writeProbe("watch.sh", "for i in $(seq 1 20); do echo WATCH-$i; done");
    writeProbe("exec.sh", "for i in $(seq 1 20); do echo EXEC-$i; done; exit 7");
    writeProbe("agent.sh", "# prereq: echo missing-bwrap >&2; exit 1\nexit 0");
    writeProbe("sandbox.sh", "echo SANDBOX-START; sleep 5");
    const resultsPath = join(dir, "suite.results");
    const logPath = join(dir, "suite.log");
    const result = spawnSync("bash", [join(root, "test", "probe", "run-all-when-closed.sh")], {
      encoding: "utf8",
      timeout: 30000,
      env: {
        ...process.env,
        WSL_PROBE_SUITE: "watch.sh exec.sh agent.sh sandbox.sh",
        WSL_PROBE_DIR: probesDir, WSL_PROBE_SKIP_WAIT: "1",
        DSH_WSL_ENV_PROBE_JOBS: "3", DSH_WSL_ENV_PROBE_TIMEOUT: "1",
        WSL_PROBE_RESULTS: resultsPath, WSL_PROBE_LOG: logPath,
      },
    });
    assert.equal(result.status, 1, result.stderr);
    assert.match(result.stderr, /probe suite: 4 probes — pass 1, fail 2, skipped 1, not run 0/);
    const resLines = readFileSync(resultsPath, "utf8").trim().split("\n");
    assert.equal(resLines.length, 4);
    assert.ok(resLines.includes("PASS\twatch.sh"));
    assert.ok(resLines.includes("FAIL\texec.sh\t7"));
    assert.ok(resLines.includes("SKIP\tagent.sh\tmissing-bwrap"));
    assert.ok(resLines.includes("FAIL\tsandbox.sh\ttimeout"));
    const log = readFileSync(logPath, "utf8");
    const blocks = log.split(/═══ .* ═══/).slice(1);
    const execBlocks = blocks.filter((b) => b.includes("EXEC-1\n"));
    assert.equal(execBlocks.length, 1);
    assert.ok(execBlocks[0]?.includes("EXEC-20") && !execBlocks[0]?.includes("WATCH-1") && !execBlocks[0]?.includes("SANDBOX-START"), "failing probe output stays in its own block");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

shellTest("DSH_WSL_ENV_PROBE_JOBS=1 keeps exact input order even for pool-listed names", () => {
  const dir = mkdtempSync(join(tmpdir(), "wsl-suite-order-"));
  try {
    const probesDir = join(dir, "probes");
    mkdirSync(probesDir, { recursive: true });
    const orderFile = join(dir, "order.txt");
    for (const name of ["watch.sh", "terminal.sh", "exec.sh"]) {
      const p = join(probesDir, name);
      writeFileSync(p, `#!/usr/bin/env bash\necho ${name} >> "$ORDER_FILE"\n`);
      chmodSync(p, 0o755);
    }
    const result = spawnSync("bash", [join(root, "test", "probe", "run-all-when-closed.sh")], {
      encoding: "utf8",
      timeout: 30000,
      env: {
        ...process.env, ORDER_FILE: orderFile,
        WSL_PROBE_SUITE: "watch.sh terminal.sh exec.sh",
        WSL_PROBE_DIR: probesDir, WSL_PROBE_SKIP_WAIT: "1",
        DSH_WSL_ENV_PROBE_JOBS: "1",
        WSL_PROBE_RESULTS: join(dir, "r.txt"), WSL_PROBE_LOG: join(dir, "l.log"),
      },
    });
    assert.equal(result.status, 0, result.stderr);
    assert.deepEqual(readFileSync(orderFile, "utf8").trim().split("\n"), ["watch.sh", "terminal.sh", "exec.sh"]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

shellTest("sync-to-windows verifies mirror content and fails loudly when rsync exits non-zero", () => {
  const realRsync = spawnSync("bash", ["-c", "command -v rsync || true"], { encoding: "utf8" }).stdout.trim();
  const dir = mkdtempSync(join(tmpdir(), "wsl-sync-test-"));
  try {
    const repo = join(dir, "repo");
    const mirror = join(dir, "mirror");
    mkdirSync(join(repo, "test", "probe"), { recursive: true });
    copyFileSync(join(root, "test", "probe", "sync-to-windows.sh"), join(repo, "test", "probe", "sync-to-windows.sh"));
    writeFileSync(join(repo, "test", "probe", "env.sh"), 'DST="${DSH_WSL_ENV_RUNTIME_COPY}"\n');
    mkdirSync(join(repo, "lib"), { recursive: true });
    writeFileSync(join(repo, "lib", "index.js"), "export const v = 1;\n");
    writeFileSync(join(repo, "package.json"), "{\"name\":\"fake\"}\n");
    for (const doc of ["docs/DETAIL.md", "docs/DETAIL.zh.md", "docs/preview.svg", "docs/preview.zh.svg"]) {
      mkdirSync(join(repo, dirname(doc)), { recursive: true });
      writeFileSync(join(repo, doc), "doc " + doc + "\n");
    }
    mkdirSync(join(repo, "docs", "archive"), { recursive: true });
    writeFileSync(join(repo, "docs", "archive", "notes.md"), "non-runtime\n");
    for (const dep of ["semver", "yaml", "zod", "diff", "@deepseek-ai/dsh-lsp", "@deepseek-ai/dsh-lsp-stdio", "@deepseek-ai/dsh-tool-lsp"]) {
      for (const base of [join(repo, "node_modules"), join(mirror, "node_modules")]) {
        mkdirSync(join(base, dep), { recursive: true });
        writeFileSync(join(base, dep, "package.json"), `{"name":"${dep}"}\n`);
      }
    }
    mkdirSync(join(mirror, "lib"), { recursive: true });
    writeFileSync(join(mirror, "lib", "index.js"), "stale\n");
    const baseEnv = { ...process.env, DSH_WSL_ENV_RUNTIME_COPY: mirror };
    const syncPath = join(repo, "test", "probe", "sync-to-windows.sh");
    const okRun = spawnSync("bash", [syncPath], { encoding: "utf8", env: baseEnv });
    assert.equal(okRun.status, 0, okRun.stderr + okRun.stdout);
    assert.match(okRun.stdout, /mirror content verified/);
    assert.equal(readFileSync(join(mirror, "lib", "index.js"), "utf8"), "export const v = 1;\n");
    assert.equal(readFileSync(join(mirror, "docs", "DETAIL.md"), "utf8"), "doc docs/DETAIL.md\n");
    // DOCS_RUNTIME files are excluded from rsync and copied/verified separately:
    // corrupting two of them in the mirror must still be repaired and verified
    // on the rsync fast path (which skips the full-tree diff).
    writeFileSync(join(mirror, "docs", "DETAIL.md"), "corrupted-in-mirror\n");
    rmSync(join(mirror, "docs", "preview.svg"));
    const repairRun = spawnSync("bash", [syncPath], { encoding: "utf8", env: baseEnv });
    assert.equal(repairRun.status, 0, repairRun.stderr);
    assert.equal(readFileSync(join(mirror, "docs", "DETAIL.md"), "utf8"), "doc docs/DETAIL.md\n");
    assert.equal(readFileSync(join(mirror, "docs", "preview.svg"), "utf8"), "doc docs/preview.svg\n");
    if (realRsync.length > 0 && process.platform !== "win32") {
      const binDir = join(dir, "bin");
      mkdirSync(binDir);
      const wrapper = join(binDir, "rsync");
      writeFileSync(wrapper, `#!/usr/bin/env bash\nif [ "\${FAKE_RSYNC_FAIL:-0}" = "1" ]; then echo simulated-rsync-failure >&2; exit 23; fi\nexec ${realRsync} "$@"\n`);
      chmodSync(wrapper, 0o755);
      writeFileSync(join(repo, "lib", "index.js"), "export const v = 2;\n");
      const failRun = spawnSync("bash", [syncPath], {
        encoding: "utf8",
        env: { ...baseEnv, PATH: binDir + ":" + (process.env.PATH ?? ""), FAKE_RSYNC_FAIL: "1" },
      });
      assert.equal(failRun.status, 1, "non-zero rsync exit must fail the sync");
      assert.match(failRun.stderr, /rsync exited 23/);
      assert.doesNotMatch(failRun.stdout, /mirror content verified/);
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

shellTest("parallel collector handles an exclusive probe in the middle of SUITE", () => {
  const dir = mkdtempSync(join(tmpdir(), "wsl-suite-mid-excl-"));
  try {
    const probesDir = join(dir, "probes");
    mkdirSync(probesDir, { recursive: true });
    const stateDir = join(dir, "state");
    mkdirSync(stateDir);
    for (const name of ["watch.sh", "agent-restart.sh", "terminal.sh", "electron-doctor.sh", "exec.sh"]) {
      const p = join(probesDir, name);
      writeFileSync(p, `#!/usr/bin/env bash\nif ls "$STATE_DIR"/live.* >/dev/null 2>&1 && [ "${name}" = "agent-restart.sh" ]; then exit 12; fi\nif [ "${name}" != "agent-restart.sh" ]; then touch "$STATE_DIR/live.${name}"; trap 'rm -f "$STATE_DIR/live.${name}"' EXIT; fi\nsleep 0.15\necho ok-${name}\n`);
      chmodSync(p, 0o755);
    }
    const resultsPath = join(dir, "suite.results");
    const result = spawnSync("bash", [join(root, "test", "probe", "run-all-when-closed.sh")], {
      encoding: "utf8",
      timeout: 20000,
      env: {
        ...process.env, STATE_DIR: stateDir,
        WSL_PROBE_SUITE: "watch.sh agent-restart.sh terminal.sh electron-doctor.sh exec.sh",
        WSL_PROBE_DIR: probesDir, WSL_PROBE_SKIP_WAIT: "1",
        DSH_WSL_ENV_PROBE_JOBS: "2",
        WSL_PROBE_RESULTS: resultsPath, WSL_PROBE_LOG: join(dir, "suite.log"),
      },
    });
    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.signal, null, "collector must not hang on sparse SUITE indices");
    const resLines = readFileSync(resultsPath, "utf8").trim().split("\n").sort();
    assert.deepEqual(resLines, ["PASS\tagent-restart.sh", "PASS\telectron-doctor.sh", "PASS\texec.sh", "PASS\tterminal.sh", "PASS\twatch.sh"]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
