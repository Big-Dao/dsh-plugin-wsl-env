/**
 * The shipped operator scripts, each exercised as far as a test may go
 * without changing the machine (GitHub issue #153, item 9: three scripts had
 * zero executing tests — a syntax error in any of them shipped green).
 *
 * What each script gets, and why it stops there:
 *
 *   - `sh -n` / `bash -n` parse check (one case, every `.sh` under
 *     `scripts/` and `test/probe/`): the cheapest red a broken edit can
 *     produce. All of them declare `#!/usr/bin/env bash`, so bash parses them.
 *   - `scripts/open-wsl-vscode.ps1`: PowerShell's own parser through the WSL
 *     interop (`[scriptblock]::Create` on the file's text), so a bad edit is
 *     red on a PowerShell reader's say-so and not a regex's. The script has
 *     no `-WhatIf`/`-DryRun`; what it does have is two validation branches
 *     that throw BEFORE `code` is invoked — a path that is neither a WSL UNC
 *     path nor a Linux path, and a Linux path without `-Distro`. Both are run
 *     and must exit non-zero with the script's own message. The script is
 *     loaded as a scriptblock because `-File` on the `\\wsl.localhost` UNC
 *     path trips the execution policy before `param()` is even bound.
 *   - `scripts/diagnose.sh`: the real alias, run against the shared doctor
 *     fixture (PATH-staged `wsl.exe`/`cmd.exe` wrappers, `$DSH_HOME`,
 *     `FAKE_STATE_DIR`, `DSH_WSL_DOCTOR_SETTLE_MS=0`) — the same staging as
 *     `mount-contract.test.mjs`, because the doctor child resolves its
 *     `wsl.exe` by name. Asserts the `--json` report (schemaVersion 2) and
 *     that `--fix` is refused by the read-only gate (exit 2).
 *   - `scripts/bootstrap-import.sh`: `wsl --import` plus user creation and a
 *     package install — every path past step 1 changes the machine, so the
 *     test stops at the argument gate (usage, unknown flag, bad distro name)
 *     and at step 1's own refusal on a tarball with no ELF header, which is
 *     the last exit BEFORE `wsl --import`.
 *   - `scripts/bootstrap.sh --install` in real containers is
 *     `test/agent-container.mjs`'s fourth leg, not this file's.
 *
 * Off WSL (no `powershell.exe` on PATH, no `wslpath`) the PowerShell case
 * skips through `test/skip.mjs`; the fixture-driven case skips on Windows for
 * the reason `mount-contract.test.mjs` records.
 *
 *   node --test test/shipped-scripts.test.mjs
 */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { Skipped } from "./skip.mjs";
import { bin, home, stateDir, disposeDoctorFixture } from "./doctor-fixture.mjs";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const WINDOWS = process.platform === "win32";
const WIN32_REASON = "the host resolves wsl.exe from System32 before PATH, so a PATH-staged fake cannot stand in for it";

/**
 * Run a command and return its result, failing the test when the spawn itself
 * could not happen (ENOENT), which is the host's gap and not the script's.
 * @param {string} command
 * @param {string[]} args
 * @param {import("node:child_process").SpawnSyncOptions} [options]
 * @returns {{ status: number | null, stdout: string, stderr: string, error?: Error }}
 */
function run(command, args, options = {}) {
 const result = spawnSync(command, args, { encoding: "utf8", timeout: 120_000, cwd: ROOT, ...options });
  if (result.error !== undefined) throw result.error;
  return /** @type {{ status: number | null, stdout: string, stderr: string, error?: Error }} */ (result);
}

/**
 * The `wslpath -w` spelling of a POSIX path (the UNC form PowerShell opens);
 * the path itself on Windows.
 * @param {string} posixPath
 * @returns {string | undefined} undefined when the host cannot translate it.
 */
function windowsPath(posixPath) {
  if (WINDOWS) return posixPath;
  const translated = spawnSync("wslpath", ["-w", posixPath], { encoding: "utf8" });
  return translated.status === 0 ? translated.stdout.trim() : undefined;
}

/**
 * The Windows path or a skip: a host that cannot translate it cannot run
 * the PowerShell case at all.
 * @param {string} posixPath
 * @returns {string}
 */
function windowsPathOrSkip(posixPath) {
  const translated = windowsPath(posixPath);
  if (translated === undefined) throw new Skipped("no wslpath on this host");
  return translated;
}

/**
 * PowerShell's parser verdict on one file: exit 0 and `parsed` when
 * `[scriptblock]::Create` accepts the text, exit 1 on a ParseException.
 * `$ErrorActionPreference = 'Stop'` is what turns the method's exception
 * into the exit status; without it `-Command` reports a parse error on
 * stderr and still exits 0.
 * @param {string} scriptWin - the file as PowerShell sees it.
 * @returns {{ status: number | null, stdout: string, stderr: string, error?: Error }}
 */
const parseInPowerShell = (scriptWin) => run("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command",
  `$ErrorActionPreference = 'Stop'; [void][scriptblock]::Create((Get-Content -Raw '${scriptWin.replace(/'/g, "''")}')); 'parsed'`]);

/** Every `.sh` that ships or drives a probe, relative to the repo root. */
function shellScripts() {
  /** @param {string} dir */
  const inDir = (dir) => readdirSync(join(ROOT, dir)).filter((name) => name.endsWith(".sh")).map((name) => join(dir, name));
  return [...inDir("scripts"), ...inDir("test/probe")].sort();
}

test("every shipped and probe shell script parses (bash -n)", () => {
  const scripts = shellScripts();
  assert.ok(scripts.length >= 30, `expected the script inventory to be found, got ${scripts.length}`);
  /** @type {string[]} */
  const broken = [];
  for (const script of scripts) {
    const parsed = run("bash", ["-n", script]);
    if (parsed.status !== 0) broken.push(`${script}: ${parsed.stderr.trim().split("\n")[0]}`);
  }
  assert.deepEqual(broken, [], `bash -n refused:\n${broken.join("\n")}`);
  // The check is live: a file that does not parse must be refused, so the
  // loop above is proven to read the files and not just their names.
  const scratch = join(ROOT, "node_modules", ".cache", "shipped-scripts");
  mkdirSync(scratch, { recursive: true });
  const bad = join(scratch, "broken.sh");
  writeFileSync(bad, "if [ ; then\n");
  try {
    assert.notEqual(run("bash", ["-n", bad]).status, 0, "bash -n must refuse a broken script");
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
});

test("open-wsl-vscode.ps1 parses in PowerShell and refuses bad paths before launching VS Code", async () => {
  const script = join(ROOT, "scripts", "open-wsl-vscode.ps1");
  const scriptWin = windowsPathOrSkip(script);
  const probe = spawnSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", "$PSVersionTable.PSVersion.Major"], { encoding: "utf8", timeout: 60_000 });
  if (probe.error !== undefined || probe.status !== 0) throw new Skipped("powershell.exe is not reachable through the interop");

  // 1. The parser's verdict on the file's own text.
  const parsed = parseInPowerShell(scriptWin);
  assert.equal(parsed.status, 0, `PowerShell refused the script:\n${parsed.stderr}`);
  assert.equal(parsed.stdout.trim(), "parsed");

  // The check is live: a broken script must be refused by the same command.
  const scratch = join(ROOT, "node_modules", ".cache", "shipped-scripts");
  mkdirSync(scratch, { recursive: true });
  const bad = join(scratch, "broken.ps1");
  writeFileSync(bad, "param(\n$x = 1\n");
  try {
    const refused = parseInPowerShell(windowsPathOrSkip(bad));
    assert.notEqual(refused.status, 0, "PowerShell must refuse a broken script");
    assert.doesNotMatch(refused.stdout, /parsed/);
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }

  // 2. The two validation branches, each of which throws before `& code`.
  //    Neither input carries a distro, so a regression that moved the `code`
  //    call above the validation would still have nothing to open; the
  //    assertion is the script's own message and a non-zero exit.
  const invoke = (/** @type {string} */ path) => run("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command",
    `& ([scriptblock]::Create((Get-Content -Raw '${scriptWin.replace(/'/g, "''")}'))) -Path '${path.replace(/'/g, "''")}'`]);
  const notAPath = invoke("relative/path");
  assert.notEqual(notAPath.status, 0, "a path that is neither UNC nor Linux must be refused");
  assert.match(notAPath.stderr, /open-wsl-vscode: not a WSL UNC path or a Linux path/, notAPath.stderr);
  assert.doesNotMatch(notAPath.stderr, /UnauthorizedAccess/, `the refusal must be the script's, not the execution policy's:\n${notAPath.stderr}`);
  assert.equal(notAPath.stdout.trim(), "", "nothing is opened");

  const noDistro = invoke("/home/me/proj");
  assert.notEqual(noDistro.status, 0, "a Linux path without -Distro must be refused");
  assert.match(noDistro.stderr, /open-wsl-vscode: a Linux path requires -Distro/, noDistro.stderr);
  assert.equal(noDistro.stdout.trim(), "", "nothing is opened");
});

test("diagnose.sh is the read-only doctor: a schemaVersion 2 report, and --fix refused with exit 2", () => {
  if (WINDOWS) throw new Skipped(WIN32_REASON);
  // The doctor child resolves `wsl.exe`/`cmd.exe` by name, so the wrappers go
  // first on PATH — the staging mount-contract.test.mjs uses. The `.mjs`
  // seam stays disarmed: the child is production-shaped.
  for (const [name, fake] of /** @type {[string, string][]} */ ([["wsl.exe", "fake-wsl.mjs"], ["cmd.exe", "fake-cmd.mjs"]])) {
    const wrapper = join(bin, name);
    writeFileSync(wrapper, `#!/bin/sh\nexec "${process.execPath}" "${join(bin, fake)}" "$@"\n`);
    chmodSync(wrapper, 0o755);
  }
  const names = ["PATH", "DSH_HOME", "FAKE_STATE_DIR", "DSH_WSL_DOCTOR_SETTLE_MS", "DSH_WSL_DOCTOR_SEAM"];
  const saved = new Map(names.map((name) => [name, process.env[name]]));
  process.env.PATH = `${bin}:${process.env.PATH ?? ""}`;
  process.env.DSH_HOME = home;
  process.env.FAKE_STATE_DIR = stateDir;
  process.env.DSH_WSL_DOCTOR_SETTLE_MS = "0";
  delete process.env.DSH_WSL_DOCTOR_SEAM;
  try {
    const report = run("bash", ["scripts/diagnose.sh", "ubuntu", "--json"]);
    assert.equal(report.status, 0, `diagnose.sh --json failed:\n${report.stderr}`);
    /** @type {{ schemaVersion?: unknown, checks?: unknown, verdict?: unknown }} */
    const json = JSON.parse(report.stdout);
    assert.equal(json.schemaVersion, 2, "the report is the doctor's current schema");
    assert.ok(Array.isArray(json.checks) && json.checks.some((/** @type {{ id?: string }} */ row) => row.id === "host.platform"), "the report carries the doctor's checks");
    assert.ok(typeof json.verdict === "string" && json.verdict.length > 0, "the report names a verdict");
    assert.ok(existsSync(join(home, "cache", "dsh-plugin-wsl-env", "status.json")) === false, "a read-only run leaves no stored verdict behind");

    // `--fix` never reaches the fix loop: the alias's --read-only gate refuses.
    const refused = run("bash", ["scripts/diagnose.sh", "ubuntu", "--fix"]);
    assert.equal(refused.status, 2, `--fix must be refused with exit 2, got ${refused.status}`);
    assert.match(refused.stderr, /--read-only refuses --fix\/--install/, refused.stderr);
    const refusedInstall = run("bash", ["scripts/diagnose.sh", "ubuntu", "--install"]);
    assert.equal(refusedInstall.status, 2, "--install must be refused with exit 2 too");
    // No install was attempted: the fake records a root package install.
    assert.equal(existsSync(join(stateDir, "install-args")), false, "the read-only alias must not run a package install");
  } finally {
    for (const name of names) {
      const value = saved.get(name);
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
    disposeDoctorFixture();
  }
});

test("bootstrap-import.sh: the argument gate and the pre-import refusal, without importing anything", () => {
  // Every step from 2 on changes the machine (`wsl --import`, useradd,
  // package install), so the test stops where the script itself stops: the
  // argument gate and step 1's ELF refusal — the last exit before import.
  const script = join("scripts", "bootstrap-import.sh");
  const usage = /bootstrap-import: usage:/;

  const none = run("bash", [script]);
  assert.equal(none.status, 1);
  assert.match(none.stderr, usage);

  const unknownFlag = run("bash", [script, "x.tar", "name", "--bogus"]);
  assert.equal(unknownFlag.status, 1);
  assert.match(unknownFlag.stderr, /bootstrap-import: unknown argument --bogus/);

  // A tarball that is not there is the usage, not a tar error.
  const missingTarball = run("bash", [script, join(ROOT, "no-such-rootfs.tar"), "name"]);
  assert.equal(missingTarball.status, 1);
  assert.match(missingTarball.stderr, usage);

  // A distro name with a separator would land under a path; refused.
  const badName = run("bash", [script, join(ROOT, "package.json"), "bad/name"]);
  assert.equal(badName.status, 1);
  assert.match(badName.stderr, /bootstrap-import: invalid distro name 'bad\/name'/);

  // Step 1 on a tarball with no ELF header: exit 1 before `wsl --import` is
  // ever reached. Only the exit and the absent import step are asserted: the
  // script's own message here is `header: unbound variable` (FIRST_BIN never
  // set under `set -u`, so the "unknown ELF machine" line is unreachable for
  // an ELF-less tarball) — reported, not relied on.
  const scratch = join(ROOT, "node_modules", ".cache", "shipped-scripts");
  mkdirSync(scratch, { recursive: true });
  const tarball = join(scratch, "empty.tar");
  try {
    writeFileSync(join(scratch, "README"), "not an ELF\n");
    run("tar", ["-cf", tarball, "-C", scratch, "README"]);
    const noElf = run("bash", [script, tarball, "probe-distro"], { env: { ...process.env, WSL_DISTRO_NAME: "" } });
    assert.equal(noElf.status, 1, noElf.stderr);
    // The import step prints its own header before it acts; step 2 was not reached.
    assert.doesNotMatch(noElf.stdout, /== 2\. import ==/, "the import step must not be reached");
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
});

test("bootstrap.sh refreshes pacman's database before installing, and bootstrap-import.sh can name an unknown ELF machine", () => {
  // Two bugs the container leg of test/agent-container.mjs found on 2026-12-15.
  // `pacman -S --noconfirm --needed …` without `-Sy` fails on a fresh Arch
  // (an imported WSL image or a container) whose package database is empty:
  // "target not found: bubblewrap", exit 1 — the repair path itself broken on
  // the family it claims. `bootstrap-import.sh` is the reference form.
  const bootstrap = readFileSync(join(ROOT, "scripts", "bootstrap.sh"), "utf8");
  const pacman = bootstrap.split("\n").find((line) => /^\s*pacman\)/u.test(line));
  assert.ok(pacman !== undefined, "bootstrap.sh has a pacman branch");
  assert.match(pacman, /pacman -Sy /u, "the pacman branch syncs the database before installing");
  // `header` was only assigned inside a loop that never runs for a tarball with
  // no ELF candidate; under `set -u` the later read died with "unbound
  // variable" instead of the "unknown ELF machine" message.
  const importer = readFileSync(join(ROOT, "scripts", "bootstrap-import.sh"), "utf8");
  assert.match(importer, /^header=""$/mu, "bootstrap-import.sh initializes header before the candidate loop");
});
