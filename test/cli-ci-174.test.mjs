/**
 * Regression tests for issue #174 (CLI, doctor, and CI hygiene).
 *
 *   node --test test/cli-ci-174.test.mjs
 */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { after, test } from "node:test";
import { fileURLToPath } from "node:url";
import { parse } from "yaml";
import { report } from "../scripts/doctor/report.mjs";
import { bin, disposeDoctorFixture, doctor, home, scratch, stateDir } from "./doctor-fixture.mjs";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
after(() => disposeDoctorFixture());

/**
 * Build a tarball whose first binary candidates are the given files.
 * @param {string} dir - scratch directory.
 * @param {Array<{ name: string, bytes: Uint8Array }>} files - files under usr/bin.
 * @param {string} out - archive path.
 * @param {string[]} compress - tar compression arguments.
 * @returns {void}
 */
function makeRootfsTar(dir, files, out, compress) {
  const source = join(dir, "rootfs-src");
  mkdirSync(join(source, "usr", "bin"), { recursive: true });
  for (const file of files) writeFileSync(join(source, "usr", "bin", file.name), file.bytes);
  const made = spawnSync("tar", [...compress, "-C", source, "-cf", out, ...files.map((file) => `usr/bin/${file.name}`)], { encoding: "utf8" });
  assert.equal(made.status, 0, made.stderr);
}

/**
 * An ELF64 header whose e_machine is the given little-endian value.
 * @param {number} machine - the e_machine value (0x3e = x86_64, 0xb7 = aarch64).
 * @returns {Uint8Array} the 64-byte header.
 */
function elfHeader(machine) {
  const bytes = new Uint8Array(64);
  bytes.set([0x7f, 0x45, 0x4c, 0x46], 0);
  bytes[18] = machine & 0xff;
  bytes[19] = (machine >> 8) & 0xff;
  return bytes;
}

/**
 * Fake Windows tools so bootstrap-import can pass the architecture step without
 * touching a real wsl.exe.
 * @param {string} dir - directory to create the scripts in.
 * @param {string} base - Linux path wslpath -u should return.
 * @param {string} wslBody - body of the fake wsl.exe script.
 * @returns {string} the PATH to use.
 */
function fakeWindowsTools(dir, base, wslBody) {
  const fakeBin = join(dir, "fake-bin");
  mkdirSync(fakeBin, { recursive: true });
  const write = (/** @type {string} */ name, /** @type {string} */ body) => {
    const path = join(fakeBin, name);
    writeFileSync(path, `#!/bin/sh\n${body}\n`);
    chmodSync(path, 0o755);
  };
  write("cmd.exe", "printf 'C:\\\\Users\\\\tester\\n'");
  write("wslpath", `if [ "$1" = "-u" ]; then printf '%s\\n' '${base}'; else printf 'C:\\\\tmp\\n'; fi`);
  write("wsl.exe", wslBody);
  return `${fakeBin}:${process.env.PATH ?? ""}`;
}

test("bootstrap-import rejects a non-ELF tarball before reading e_machine", () => {
  const dir = mkdtempSync(join(tmpdir(), "dsh-bootstrap-174-"));
  try {
    const tar = join(dir, "not-elf.tar.gz");
    makeRootfsTar(dir, [{ name: "tool", bytes: new TextEncoder().encode("A".repeat(64)) }], tar, ["-z"]);
    const run = spawnSync("bash", ["scripts/bootstrap-import.sh", tar, "testdistro"], { cwd: ROOT, encoding: "utf8" });
    assert.notEqual(run.status, 0);
    assert.match(run.stderr, /no ELF header found/u);
    assert.doesNotMatch(run.stderr, /unknown ELF machine/u);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("bootstrap-import detects the compression flag up front and skips non-ELF candidates", { skip: process.platform === "win32" && "the fake POSIX cmd.exe/wslpath/wsl.exe wrappers are not executable on Windows" }, () => {
  const dir = mkdtempSync(join(tmpdir(), "dsh-bootstrap-174-"));
  try {
    const tar = join(dir, "rootfs.tar.gz");
    makeRootfsTar(dir, [
      { name: "a-notelf", bytes: new TextEncoder().encode("B".repeat(64)) },
      { name: "b-elf", bytes: elfHeader(0x3e) },
    ], tar, ["-z"]);
    const path = fakeWindowsTools(dir, join(dir, "base"), "exit 1");
    const run = spawnSync("bash", ["scripts/bootstrap-import.sh", tar, "testdistro"], { cwd: ROOT, encoding: "utf8", env: { ...process.env, PATH: path } });
    assert.match(run.stdout, /^arch: x86_64$/mu);
    assert.doesNotMatch(run.stderr, /unknown ELF machine/u);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("bootstrap-import matches the installed distro name as a fixed string", { skip: process.platform === "win32" && "the fake POSIX cmd.exe/wslpath/wsl.exe wrappers are not executable on Windows" }, () => {
  const dir = mkdtempSync(join(tmpdir(), "dsh-bootstrap-174-"));
  try {
    const tar = join(dir, "rootfs.tar.gz");
    makeRootfsTar(dir, [{ name: "b-elf", bytes: elfHeader(0xb7) }], tar, ["-z"]);
    const log = join(dir, "wsl.log");
    const body = [
      `printf '%s\\n' "$*" >> '${log}'`,
      'case "$*" in',
      '  "-l -q") printf \'axb\\n\'; exit 0 ;;',
      '  *--import*) exit 1 ;;',
      '  *) exit 1 ;;',
      'esac',
    ].join("\n");
    const path = fakeWindowsTools(dir, join(dir, "base"), body);
    const run = spawnSync("bash", ["scripts/bootstrap-import.sh", tar, "a.b"], { cwd: ROOT, encoding: "utf8", env: { ...process.env, PATH: path } });
    assert.match(run.stdout, /^arch: aarch64$/mu);
    assert.match(readFileSync(log, "utf8"), /--import a\.b /u, "a.b is not a regex match for the listed distro axb");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

/**
 * Create a fake code executable that records its argv and ETELECTRON env.
 * @param {string} dir - scratch directory.
 * @returns {{ binDir: string, argsFile: string, envFile: string }} the paths.
 */
function fakeCode(dir) {
  const binDir = join(dir, "bin");
  mkdirSync(binDir, { recursive: true });
  const argsFile = join(dir, "code-args.txt");
  const envFile = join(dir, "code-env.txt");
  const script = join(binDir, "code");
  writeFileSync(script, [
    "#!/bin/sh",
    'printf "%s\\n" "$@" > "$CODE_ARGS_FILE"',
    'printf "%s" "${ELECTRON_RUN_AS_NODE-unset}" > "$CODE_ENV_FILE"',
    'exit "${CODE_EXIT:-0}"',
    "",
  ].join("\n"));
  chmodSync(script, 0o755);
  return { binDir, argsFile, envFile };
}

test("open-wsl-vscode.ps1 parses in PowerShell and encodes the remote URI", (t) => {
  const probe = spawnSync("pwsh", ["-NoProfile", "-Command", "$PSVersionTable.PSVersion.Major"], { encoding: "utf8" });
  if (probe.error !== undefined || probe.status !== 0) {
    t.skip("pwsh is not available on this host");
    return;
  }
  if (process.platform === "win32") {
    t.skip("the POSIX code stub is not executable on Windows");
    return;
  }
  const script = join(ROOT, "scripts", "open-wsl-vscode.ps1");
  const structural = readFileSync(script, "utf8");
  for (const needle of ["wsl(?:\\$|\\.localhost)?", "EscapeDataString", "ELECTRON_RUN_AS_NODE", "$codePath @arguments"]) {
    assert.ok(structural.includes(needle), `the script contains ${needle}`);
  }
  const dir = mkdtempSync(join(tmpdir(), "dsh-vscode-174-"));
  try {
    const { binDir, argsFile, envFile } = fakeCode(dir);
    const invoke = (/** @type {string[]} */ pathArgs, /** @type {Record<string, string>} */ env = {}) => spawnSync("pwsh", ["-NoProfile", "-File", script, ...pathArgs], {
      cwd: ROOT,
      encoding: "utf8",
      env: { ...process.env, PATH: `${binDir}:${process.env.PATH ?? ""}`, CODE_ARGS_FILE: argsFile, CODE_ENV_FILE: envFile, ...env },
    });
    const dollarPath = invoke(["-Path", "\\\\wsl$\\Ubuntu-24.04\\home\\me\\my proj#1?x"], { ELECTRON_RUN_AS_NODE: "1" });
    assert.equal(dollarPath.status, 0, dollarPath.stderr);
    assert.deepEqual(readFileSync(argsFile, "utf8").trim().split("\n"), ["--folder-uri", "vscode-remote://wsl+Ubuntu-24.04/home/me/my%20proj%231%3Fx"]);
    assert.equal(readFileSync(envFile, "utf8"), "unset", "ELECTRON_RUN_AS_NODE is hidden from the child");
    const localhostPath = invoke(["-Path", "\\\\wsl.localhost\\Debian\\home\\me\\proj"]);
    assert.equal(localhostPath.status, 0, localhostPath.stderr);
    assert.deepEqual(readFileSync(argsFile, "utf8").trim().split("\n"), ["--folder-uri", "vscode-remote://wsl+Debian/home/me/proj"]);
    const linuxPath = invoke(["-Path", "/home/me/a#b?c d", "-Distro", "Ubuntu"]);
    assert.equal(linuxPath.status, 0, linuxPath.stderr);
    assert.deepEqual(readFileSync(argsFile, "utf8").trim().split("\n"), ["--folder-uri", "vscode-remote://wsl+Ubuntu/home/me/a%23b%3Fc%20d"]);
    const failed = invoke(["-Path", "/home/me/proj", "-Distro", "Ubuntu"], { CODE_EXIT: "7" });
    assert.notEqual(failed.status, 0);
    assert.match(failed.stderr, /code exited 7/u);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("doctor --bundle --redact removes Windows profile paths and %USERPROFILE%", () => {
  const dir = mkdtempSync(join(tmpdir(), "dsh-bundle-174-"));
  const originalLog = console.log;
  try {
    const bundlePath = join(dir, "bundle.json");
    console.log = () => {};
    const status = report([
      { id: "distro.identity", status: "ok", title: "Login shell and home", detail: "/bin/bash, /home/ubuser" },
      { id: "config.wslconfig", status: "warn", title: ".wslconfig", detail: "C:\\Users\\alice\\.wslconfig is short; see %USERPROFILE%\\.wslconfig and C:/Users/bob/notes" },
    ], { json: true }, { distros: ["ubuntu"], bundle: { path: bundlePath, redact: true, manifest: {} } });
    assert.equal(status, 0);
    const text = readFileSync(bundlePath, "utf8");
    assert.equal(text.includes("alice"), false, "the Windows user name is redacted");
    assert.equal(text.includes("bob"), false, "forward-slash Windows home paths are redacted");
    assert.equal(text.includes("%USERPROFILE%"), false, "the literal Windows profile token is redacted");
    assert.equal(text.includes("ubuser"), false, "the existing distro-home redaction still applies");
    assert.match(text, /<redacted-home>/u);
  } finally {
    console.log = originalLog;
    rmSync(dir, { recursive: true, force: true });
  }
});

test("doctor fixes linger for a non-root user through wsl.exe -u root", () => {
  const wrapper = join(bin, "fake-wsl-nonroot.mjs");
  const fakeWslSource = readFileSync(join(bin, "fake-wsl.mjs"), "utf8");
  const identityCheck = [
    'if (all.includes("$(id -u)") && all.includes("$(id -un)")) {',
    '  process.stdout.write("1000\\nandy\\n");',
    "  process.exit(0);",
    "}",
    'if (all.includes("-u root") && all.includes("loginctl enable-linger")) {',
    '  writeFileSync(join(process.env.FAKE_STATE_DIR, "linger-enabled"), "");',
    "  process.exit(0);",
    "}",
  ].join("\n");
  const anchor = 'const all = argv.join(" ");';
  assert.ok(fakeWslSource.includes(anchor), "the fixture fake has the argv anchor");
  writeFileSync(wrapper, fakeWslSource.replace(anchor, `${anchor}\n${identityCheck}`));
  const run = spawnSync(process.execPath, ["scripts/doctor.mjs", "--wsl", wrapper, "--cmd", join(bin, "fake-cmd.mjs"), "--json", "--fix", "--yes"], {
    cwd: ROOT,
    encoding: "utf8",
    env: { ...process.env, PATH: `${bin}:${process.env.PATH ?? ""}`, DSH_HOME: home, FAKE_STATE_DIR: stateDir, DSH_WSL_DOCTOR_SETTLE_MS: "0", DSH_WSL_DOCTOR_SEAM: "1", FAKE_LINGER: "no" },
  });
  assert.equal(run.status, 0, run.stderr);
  const parsed = JSON.parse(run.stdout);
  const fix = parsed.checks.find((/** @type {{ id: string }} */ entry) => entry.id === "fix.linger");
  assert.equal(fix?.status, "ok");
  assert.match(String(fix?.detail), /enabled for default user/u);
  assert.equal(existsSync(join(stateDir, "linger-enabled")), true, "the root launch enabled linger");
});

test("doctor fix.git-trust requires the exact share-wide safe.directory entry", { skip: process.platform === "win32" && "git.exe is not faked on Windows; the real Git answers instead" }, () => {
  const gitBin = join(scratch, "git-bin-174");
  mkdirSync(gitBin, { recursive: true });
  const fakeGit = join(gitBin, "git.exe");
  writeFileSync(fakeGit, [
    "#!/bin/sh",
    'if [ "$1" = "--version" ]; then echo "git version 2.45.0"; exit 0; fi',
    'if [ "$1" = "config" ] && [ "$2" = "--global" ]; then',
    '  if [ "$3" = "--get-all" ]; then printf "//wsl.localhost/ubuntu/home/andy/proj\\n"; exit 0; fi',
    '  if [ "$3" = "--add" ]; then exit 0; fi',
    "fi",
    "exit 0",
    "",
  ].join("\n"));
  chmodSync(fakeGit, 0o755);
  const reportRun = doctor(["--json", "--fix", "--yes"], { PATH: `${gitBin}:${bin}:${process.env.PATH ?? ""}` });
  const parsed = JSON.parse(reportRun.stdout);
  const fix = parsed.checks.find((/** @type {{ id: string }} */ entry) => entry.id === "fix.git-trust");
  assert.equal(fix?.status, "warn", "a narrow entry is not a share-wide whitelist, even after a no-op add");
  assert.equal(parsed.checks.find((/** @type {{ id: string }} */ entry) => entry.id === "git.win-safe")?.status, "warn");
});

test("cloud-wsl-gate reads npm 11 arrays and npm 12 objects from npm pack --json", (t) => {
  const probe = spawnSync("pwsh", ["-NoProfile", "-Command", "$PSVersionTable.PSVersion.Major"], { encoding: "utf8" });
  if (probe.error !== undefined || probe.status !== 0) {
    t.skip("pwsh is not available on this host");
    return;
  }
  const action = parse(readFileSync(join(ROOT, ".github", "workflows", "cloud-wsl-gate.yml"), "utf8"));
  const runs = Object.values(action.jobs).flatMap((/** @type {any} */ job) => job.steps ?? []).map((/** @type {any} */ step) => String(step.run ?? ""));
  const run = runs.find((text) => text.includes("$packParsed =")) ?? "";
  const start = run.indexOf("$packParsed =");
  const endToken = "$tarballName = $packEntry.filename";
  const end = run.indexOf(endToken);
  assert.ok(start >= 0 && end > start, "the gate has the npm pack JSON reader");
  const snippet = run.slice(start, end + endToken.length);
  for (const [index, payload] of [JSON.stringify([{ filename: "array.tgz" }]), JSON.stringify({ "dsh-plugin-wsl-env": { filename: "object.tgz" } })].entries()) {
    const script = `$packJson = [Console]::In.ReadToEnd()\n${snippet}\nWrite-Output $tarballName`;
    const result = spawnSync("pwsh", ["-NoProfile", "-Command", script], { input: payload, encoding: "utf8" });
    assert.equal(result.status, 0, `shape ${index}: ${result.stderr}`);
    assert.equal(result.stdout.trim(), index === 0 ? "array.tgz" : "object.tgz");
  }
});
