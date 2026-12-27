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
import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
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

test("open-wsl-vscode.ps1 parses in PowerShell and refuses bad paths before launching VS Code", async (t) => {
  const script = join(ROOT, "scripts", "open-wsl-vscode.ps1");
  // node:test's own skip: a thrown Skipped reads as a failure on every host
  // without the interop (the first CI run after this file landed).
  const scriptWin = windowsPath(script);
  const probe = spawnSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", "$PSVersionTable.PSVersion.Major"], { encoding: "utf8", timeout: 60_000 });
  if (scriptWin === undefined || probe.error !== undefined || probe.status !== 0) {
    t.skip("powershell.exe is not reachable through the WSL interop");
    return;
  }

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
    const refused = parseInPowerShell(windowsPath(bad) ?? bad);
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

test("diagnose.sh is the read-only doctor: a schemaVersion 2 report, and --fix refused with exit 2", (t) => {
  if (WINDOWS) {
    t.skip(WIN32_REASON);
    return;
  }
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

test("bootstrap-import.sh validates --user at the argument gate and never splices the name into a root shell (#169 item 8)", (t) => {
  if (WINDOWS) {
    t.skip(WIN32_REASON);
    return;
  }
  if (!existsSync("/bin/wslpath") && !existsSync("/usr/bin/wslpath")) {
    t.skip("no wslpath on this host: the script's --dir branch cannot translate the install directory");
    return;
  }
  const script = join("scripts", "bootstrap-import.sh");
  const scratch = join(ROOT, "node_modules", ".cache", "shipped-scripts-user");
  const log = join(scratch, "wsl.log");
  const installDir = join(scratch, "install");
  const tarball = join(scratch, "elf.tar");
  mkdirSync(installDir, { recursive: true });
  // A PATH-staged `wsl.exe` that records every launch, one argv element per
  // line, and answers the script's probes the way a fresh Debian would.
  const fakeWsl = join(scratch, "wsl.exe");
  writeFileSync(fakeWsl, [
    "#!/bin/sh",
    'printf "%s\\n" "$@" >> "$WSL_LOG"',
    'case "$*" in',
    "  *'for f in apt-get'*) echo apt-get ;;",
    "esac",
    'case " $* " in *" id "*) exit 1 ;; esac',
    "exit 0",
    "",
  ].join("\n"));
  chmodSync(fakeWsl, 0o755);
  try {
    // The gate: the tarball is never even opened for a refused name.
    for (const bad of ["a;b", "andy -c x", "-root", "Andy", "a b", "x/y", "", "é", "a".repeat(33)]) {
      const refused = run("bash", [script, join(ROOT, "package.json"), "probe-distro", "--user", bad], { env: { ...process.env, WSL_LOG: log } });
      assert.equal(refused.status, 1, `--user '${bad}' must be refused`);
      assert.match(refused.stderr, /bootstrap-import: invalid user name/u);
      assert.doesNotMatch(refused.stdout, /== 1\. /u, "a refused name stops before the tarball is read");
    }
    // A well-formed name passes the gate (the refusal that follows is the
    // tarball's, not the name's).
    const accepted = run("bash", [script, join(ROOT, "package.json"), "probe-distro", "--user", "andy_01-x"], { env: { ...process.env, WSL_LOG: log } });
    assert.doesNotMatch(accepted.stderr, /invalid user name/u);
    assert.match(accepted.stdout, /== 1\. /u);

    // The whole run: a tarball whose one candidate carries an x86_64 ELF
    // header reaches every `wsl.exe -u root` launch with the fake recording.
    const elf = Buffer.alloc(20);
    elf.write("\x7fELF", 0, "latin1");
    elf.writeUInt16LE(0x003e, 18);
    writeFileSync(join(scratch, "elf-bin"), elf);
    run("tar", ["-cf", tarball, "-C", scratch, "--transform=s,^elf-bin$,bin/probe,", "elf-bin"]);
    rmSync(log, { force: true });
    const full = run("bash", [script, tarball, "probe-distro", "--user", "probeuser_1", "--dir", installDir], {
      env: { ...process.env, PATH: `${scratch}:${process.env.PATH}`, WSL_LOG: log, DSH_WSL_DOCTOR_SETTLE_MS: "0" },
    });
    const lines = existsSync(log) ? readFileSync(log, "utf8").split("\n").filter((line) => line.length > 0) : [];
    assert.ok(lines.length > 0, `the script reached wsl.exe (exit ${full.status}): ${full.stderr}`);
    assert.ok(lines.includes("useradd"), "the absent user is created");
    const spliced = lines.filter((line) => line.includes("probeuser_1") && line !== "probeuser_1");
    assert.deepEqual(spliced, [], "the name is never part of a shell string or an option: every use is its own argv element");
    // The username travels as its own argv element, after `--`, to the tools
    // that would otherwise read a leading `-` as an option.
    const at = (/** @type {string} */ word) => lines.indexOf(word);
    assert.ok(at("id") >= 0 && lines[at("id") + 1] === "--" && lines[at("id") + 2] === "probeuser_1", `id -- probeuser_1: ${lines.join("\n")}`);
    assert.ok(at("useradd") >= 0 && lines.slice(at("useradd")).join(" ").startsWith("useradd -m -s /bin/bash -- probeuser_1"), `useradd … -- probeuser_1: ${lines.join("\n")}`);
    assert.ok(at("loginctl") >= 0 && lines.slice(at("loginctl")).join(" ").startsWith("loginctl enable-linger -- probeuser_1"), `loginctl enable-linger -- probeuser_1: ${lines.join("\n")}`);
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
  // A tarball with no ELF candidate must not trip `set -u` before the
  // "no ELF header found" message: the loop results are initialized up front
  // and the header is only inspected after the ELF magic matches.
  const importer = readFileSync(join(ROOT, "scripts", "bootstrap-import.sh"), "utf8");
  assert.match(importer, /^FIRST_BIN=""$/mu, "bootstrap-import.sh initializes FIRST_BIN before the candidate loop");
  assert.match(importer, /^MACHINE=""$/mu, "bootstrap-import.sh initializes MACHINE before the candidate loop");
  assert.match(importer, /7f454c46\*\)/u, "bootstrap-import.sh validates the ELF magic before reading e_machine");
});

test("bootstrap.sh detects installed tools on a PATH without awk", { skip: WINDOWS && "bash and the fake wsl.exe shim are POSIX" }, () => {
  // Minimal openSUSE Tumbleweed images have no awk. Parsing the probe result
  // with awk made every installed tool look missing there.
  const scratch = join(ROOT, "node_modules", ".cache", "bootstrap-no-awk");
  const binDir = join(scratch, "bin");
  rmSync(scratch, { recursive: true, force: true });
  mkdirSync(binDir, { recursive: true });
  try {
    for (const tool of ["bash", "env", "sh", "sed", "head"]) {
      const located = spawnSync("sh", ["-c", `command -v ${tool}`], { encoding: "utf8" });
      assert.equal(located.status, 0, `${tool} is available on the host`);
      symlinkSync(located.stdout.trim(), join(binDir, tool));
    }
    const wslShim = join(binDir, "wsl.exe");
    writeFileSync(wslShim, [
      "#!/bin/sh",
      "while [ $# -gt 0 ]; do",
      "  case \"$1\" in",
      "    -d) shift 2 ;;",
      "    --exec|-u) shift ;;",
      "    root|--|sh|-c) shift ;;",
      "    *) break ;;",
      "  esac",
      "done",
      "exec sh -c \"$1\" sh \"${3:-}\"",
      "",
    ].join("\n"));
    chmodSync(wslShim, 0o755);
    for (const tool of ["bwrap", "rg", "git", "inotifywait"]) {
      const fake = join(binDir, tool);
      writeFileSync(fake, "#!/bin/sh\nexit 0\n");
      chmodSync(fake, 0o755);
    }
    const result = run(join(binDir, "bash"), ["scripts/bootstrap.sh", "container"], { env: { PATH: binDir } });
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /^ok\s+bubblewrap /mu);
    assert.match(result.stdout, /^ok\s+ripgrep /mu);
    assert.doesNotMatch(result.stdout, /^MISSING/mu);
    assert.doesNotMatch(`${result.stdout}${result.stderr}`, /awk/u);
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
});
