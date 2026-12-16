#!/usr/bin/env node
/**
 * Real-host probe: the panel's doctor, launched the way the panel launches it.
 *
 * `lib/wsl-doctor-command.js` spawns `process.execPath` — on the Desktop host
 * that is the Electron binary with `ELECTRON_RUN_AS_NODE=1`, not Node — and
 * the package it resolves from is the npm-installed one under the profile's
 * `node_modules`. Every test ran the doctor under plain Node from a checkout,
 * so the Electron leg of the chain that died on 2026-12-15 was never
 * exercised end to end. This probe closes that:
 *
 *   1. pack the checkout and unpack it into a Windows temp directory with the
 *      runtime dependencies copied as REAL directories (an npm layout, not a
 *      pnpm checkout — see the finding below);
 *   2. run `scripts/doctor.mjs --json --quick --distro <name>` under the
 *      Desktop's Electron (found with --exe, $DSH_DESKTOP_EXE, or the default
 *      per-user install path) against the real `wsl.exe`, with a throwaway
 *      DSH_HOME;
 *   3. run the same layout under plain Node and require parity: the same set
 *      of check ids, no `error` verdict, no `ERR_MODULE_NOT_FOUND`.
 *
 * Finding recorded on 2026-12-15 (Electron 44.11.5, embedded Node 24.22.3):
 * from an npm layout the Electron run is the equal of the Node run (26 checks,
 * `ready`, 2 s) and strictly better on the Windows-only legs — `host.disk`
 * and `distro.unc` are `ok` under Electron and `info` under a distro-side
 * Node. From a LINKED pnpm checkout over `\\wsl.localhost`, however, the
 * Electron process fails at import: `node_modules/semver` is a symlink into
 * `.pnpm`, and a Windows process cannot follow it across the share. That is a
 * development-time trap, not a shipped one, and this probe deliberately tests
 * the shipped layout.
 *
 * Skips (exit 0, `ELECTRON-DOCTOR: SKIP <reason>`) when no Electron is found
 * or the distro cannot be reached; the closed-app suite treats a SKIP as a
 * failure because the Desktop is installed there.
 *
 *   node test/probe/electron-doctor.mjs [--exe <electron binary>] [--distro <name>]
 */

import { execFileSync, spawnSync } from "node:child_process";
import { cpSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, existsSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..");
const argv = process.argv.slice(2);
/** @param {string} name @returns {string | undefined} */
const option = (name) => {
  const index = argv.indexOf(name);
  return index === -1 ? undefined : argv[index + 1];
};

/** @param {string} reason @returns {never} */
const skip = (reason) => {
  console.log(`ELECTRON-DOCTOR: SKIP ${reason}`);
  process.exit(0);
};
/** @param {string} reason @returns {never} */
const fail = (reason) => {
  console.log(`ELECTRON-DOCTOR: FAIL ${reason}`);
  process.exit(1);
};

if (process.platform !== "linux" || !existsSync("/mnt/c") || !existsSync("/proc/sys/fs/binfmt_misc/WSLInterop")) {
  skip("needs WSL interop to reach the Windows Desktop binary");
}

/**
 * A Windows path (`D:\a\…\DeepSeek Harness.exe`, as the hosted gate's
 * DESKTOP_EXE spells it) in its /mnt spelling; a POSIX path passes through.
 * @param {string} path - either spelling.
 * @returns {string} the path this side can exec.
 */
const toWslPath = (path) => {
  const match = /^([A-Za-z]):\\(.*)$/u.exec(path);
  const [, drive, rest] = match ?? [];
  if (drive === undefined || rest === undefined) return path;
  return `/mnt/${drive.toLowerCase()}/${rest.replace(/\\/gu, "/")}`;
};

// 1. Locate the Desktop's Electron: --exe, then the hosted gate's variables
// (DESKTOP_EXE from the cloud workflow, DSH_DESKTOP_EXE by hand), then the
// default per-user install.
const DEFAULT_GLOB = "/mnt/c/Users";
/** @type {string | undefined} */
let exe = option("--exe") ?? process.env.DSH_DESKTOP_EXE ?? process.env.DESKTOP_EXE;
if (exe !== undefined) exe = toWslPath(exe);
if (exe === undefined) {
  for (const user of readdirSync(DEFAULT_GLOB)) {
    const candidate = join(DEFAULT_GLOB, user, "AppData", "Local", "Programs", "DeepSeek Harness", "DeepSeek Harness.exe");
    if (existsSync(candidate)) {
      exe = candidate;
      break;
    }
  }
}
if (exe === undefined || !existsSync(exe)) skip("no DeepSeek Harness Electron found (pass --exe or set DSH_DESKTOP_EXE)");
const EXE = exe;
const DISTRO = option("--distro") ?? process.env.DSH_WSL_ENV_DISTRO ?? "ubuntu";

// 2. An npm layout under the Windows temp directory: the tarball, plus the
// runtime dependencies as real directories (dereferenced, not pnpm symlinks).
const pkg = /** @type {{ dependencies?: Record<string, string> }} */ (JSON.parse(readFileSync(join(ROOT, "package.json"), "utf8")));
// The scratch must be a Windows temp directory this side can write to. The
// Desktop's path does not name the user (the hosted gate builds it under the
// workspace on D:), so the directory is found by trying: a user's
// AppData/Local/Temp that lets us create a directory wins. DSH_WINDOWS_TEMP
// (a /mnt/c path) overrides the search.
/**
 * @returns {string | undefined} a writable Windows temp directory in its /mnt spelling.
 */
function windowsTempDir() {
  if (process.env.DSH_WINDOWS_TEMP) return process.env.DSH_WINDOWS_TEMP;
  for (const user of readdirSync("/mnt/c/Users")) {
    if (/^(Default|Public|All Users)$/iu.test(user)) continue;
    const candidate = join("/mnt/c/Users", user, "AppData", "Local", "Temp");
    if (!existsSync(candidate)) continue;
    try {
      const probe = mkdtempSync(join(candidate, "dsh-electron-probe-"));
      rmSync(probe, { recursive: true, force: true });
      return candidate;
    } catch {
      // Not this user's directory (EACCES): try the next one.
    }
  }
  return undefined;
}
const winTemp = windowsTempDir();
if (winTemp === undefined) skip("no writable Windows temp directory under /mnt/c/Users/*/AppData/Local/Temp (set DSH_WINDOWS_TEMP)");
const scratch = mkdtempSync(join(winTemp, "dsh-electron-doctor-"));
const home = mkdtempSync(join(winTemp, "dsh-electron-home-"));
/** @param {string} p - a /mnt/c path. @returns {string} its C:\ spelling. */
const toWin = (p) => {
  const match = /^\/mnt\/([a-z])\/(.*)$/u.exec(p);
  const [, drive, rest] = match ?? [];
  return drive === undefined || rest === undefined ? p : `${drive.toUpperCase()}:\\${rest.replace(/\//gu, "\\")}`;
};

try {
  const packRaw = execFileSync("npm", ["pack", "--json", "--ignore-scripts", "--pack-destination", scratch], { cwd: ROOT, encoding: "utf8" });
  const packInfo = /** @type {Array<{ filename: string }>} */ (JSON.parse(packRaw))[0];
  if (packInfo === undefined) fail("npm pack printed no manifest");
  execFileSync("tar", ["-xzf", join(scratch, packInfo.filename), "-C", scratch]);
  const unpacked = join(scratch, "package");
  mkdirSync(join(unpacked, "node_modules"), { recursive: true });
  for (const dep of Object.keys(pkg.dependencies ?? {})) {
    cpSync(join(ROOT, "node_modules", dep), join(unpacked, "node_modules", dep), { recursive: true, dereference: true });
  }

  // 3. Electron with ELECTRON_RUN_AS_NODE=1 — carried across interop by WSLENV —
  // and, for parity, the same layout under this side's Node.
  const env = { ...process.env, WSLENV: `ELECTRON_RUN_AS_NODE/w:DSH_HOME/w`, ELECTRON_RUN_AS_NODE: "1", DSH_HOME: toWin(home) };
  const args = ["scripts/doctor.mjs", "--json", "--quick", "--distro", DISTRO, "--locale", "en"];
  const electron = spawnSync(EXE, args, { cwd: unpacked, encoding: "utf8", env, maxBuffer: 32 * 1024 * 1024 });
  if (electron.status !== 0) fail(`electron run exited ${electron.status}: ${(electron.stderr ?? "").trim().slice(0, 400)}`);
  if (/ERR_MODULE_NOT_FOUND/u.test(`${electron.stdout ?? ""}${electron.stderr ?? ""}`)) fail("the Electron run could not resolve a module — is this an npm layout?");
  /** @type {{ verdict?: string, checks?: Array<{ id: string, status?: string }> }} */
  let electronReport;
  try {
    electronReport = JSON.parse(electron.stdout ?? "");
  } catch {
    fail("the Electron run printed no JSON report");
  }
  if (electronReport.verdict === "error") fail(`the Electron run's verdict is error: ${JSON.stringify(electronReport.checks?.filter((entry) => entry.status === "error")).slice(0, 400)}`);

  const { ELECTRON_RUN_AS_NODE: _flag, WSLENV: _relay, ...plainBase } = process.env;
  void _flag;
  void _relay;
  const plainEnv = { ...plainBase, DSH_HOME: toWin(home) };
  const plain = spawnSync(process.execPath, args, { cwd: unpacked, encoding: "utf8", env: plainEnv, maxBuffer: 32 * 1024 * 1024 });
  if (plain.status !== 0) fail(`the plain-Node run exited ${plain.status}: ${(plain.stderr ?? "").trim().slice(0, 400)}`);
  const plainReport = /** @type {{ checks?: Array<{ id: string }> }} */ (JSON.parse(plain.stdout ?? ""));
  const electronIds = new Set((electronReport.checks ?? []).map((entry) => entry.id));
  const plainIds = new Set((plainReport.checks ?? []).map((entry) => entry.id));
  const onlyElectron = [...electronIds].filter((id) => !plainIds.has(id));
  const onlyPlain = [...plainIds].filter((id) => !electronIds.has(id));
  if (onlyElectron.length > 0 || onlyPlain.length > 0) fail(`check sets differ: only-electron=${JSON.stringify(onlyElectron)} only-node=${JSON.stringify(onlyPlain)}`);

  /** @param {{ checks?: Array<{ id: string, status?: string }> }} report @param {string} id @returns {string | undefined} */
  const statusOf = (report, id) => report.checks?.find((entry) => entry.id === id)?.status;
  console.log(`electron: ${EXE}`);
  console.log(`layout:   ${unpacked} (npm layout, ${Object.keys(pkg.dependencies ?? {}).length} runtime dependencies as real directories)`);
  console.log(`checks:   ${electronIds.size} under Electron and under Node, identical ids`);
  for (const id of ["host.platform", "distro.wsl-mode", "sandbox.bwrap-usable", "session.systemd", "host.disk", "distro.unc"]) {
    console.log(`  ${String(statusOf(electronReport, id)).padEnd(5)} ${id}  (node: ${statusOf(plainReport, id) ?? "—"})`);
  }
  console.log(`verdict:  ${electronReport.verdict}`);
  console.log("ELECTRON-DOCTOR: PASS");
} finally {
  rmSync(scratch, { recursive: true, force: true });
  rmSync(home, { recursive: true, force: true });
}
