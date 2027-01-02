/**
 * Static contract checks for the hosted Windows + WSL gate.
 *
 * These checks validate workflow/file drift only; they do not prove that a
 * hosted runner executed the suite. The executed suite remains the runtime
 * evidence, and this file is intentionally not a substitute for it.
 *
 * The gate builds an unpacked Electron app and invokes the bundled CLI through
 * the app.asar virtual path. A filesystem existence check against that virtual
 * path is invalid, while an app.asar packaging check remains meaningful.
 */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import semver from "semver";
import { parse } from "yaml";
import { DEFAULT_INSTALLER_SIGNER, installerCandidates } from "../scripts/official-harness-smoke.mjs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const workflow = readFileSync(
  resolve(ROOT, ".github/workflows/cloud-wsl-gate.yml"),
  "utf8",
);
const manifest = JSON.parse(readFileSync(resolve(ROOT, "package.json"), "utf8"));

// The pinned Desktop line must satisfy this plugin's own peer floor: `dsh
// plugin` refuses an install whose requirements the pinned harness does not
// meet, so a pin behind the floor fails the gate at installation, before any
// probe runs (seen on 2026-12-01: pin rc.5 vs floor alpha.3).
const floor = String(manifest.peerDependencies["@deepseek-ai/dsh-fs"]).replace(/^>=/, "");
assert.match(floor, /^\d+\.\d+\.\d+(-[0-9A-Za-z.-]+)?$/, "the dsh peer floor is a plain floor version");
const pinned = /HARNESS_VERSION:\s*"([^"]+)"/.exec(workflow)?.[1];
assert.equal(pinned, floor, "the gate's pinned Desktop version tracks the plugin's peer floor");
assert.match(workflow, new RegExp(`HARNESS_REF:\\s*dsh-v${floor.replaceAll(".", "\\.")}`), "the checkout ref and the version name the same line");

assert.match(workflow, /runs-on:\s*windows-latest/);
// The primary distro is provisioned through the shared composite action (the
// hosted-runner watchdog lives there); the workflow must not inline a second
// copy of that sequence (#88).
assert.match(workflow, /uses:\s*\.\/plugin\/\.github\/actions\/provision-wsl/);
assert.match(workflow, /distro:\s*Ubuntu-24\.04/);
assert.match(workflow, /user:\s*wsluser/);
assert.match(workflow, /extra-packages:\s*unzip/);
const provision = readFileSync(resolve(ROOT, ".github/actions/provision-wsl/action.yml"), "utf8");
assert.match(provision, /--install", "-d", \$distro/);
assert.match(provision, /"bubblewrap", "dbus", "git", "ca-certificates", "curl", "build-essential"/);
assert.match(provision, /"enable-linger", \$user/);
assert.match(provision, /Wait-Job \$job -Timeout \$timeoutSec/);
assert.doesNotMatch(provision, /\$distro\s*=\s*"\$\{\{\s*inputs\./u, "action inputs are passed through env, not script interpolation");
assert.match(provision, /\$env:PROVISION_DISTRO/u);
// npm 12 prints an object keyed by package name; the gate must accept both
// that and npm 11's array shape.
assert.doesNotMatch(workflow, /ConvertFrom-Json\)\[0\]/u);
assert.match(workflow, /PSObject\.Properties/u);
// A docs-only change cannot move the gate's inputs; the Desktop build is
// cached on the pinned upstream ref plus this workflow's recipe (#88).
assert.match(workflow, /paths:\s*&gate-paths/);
assert.match(workflow, /actions\/cache@[0-9a-f]{40}/);
assert.match(workflow, /key:\s*dsh-desktop-win-x64-\$\{\{ runner\.os \}\}-\$\{\{ env\.HARNESS_REF \}\}-r\$\{\{ env\.DESKTOP_BUILD_RECIPE \}\}/);
// Recipe 2: the Desktop build injects the MSVC macro that keeps the pinned
// rc.1's <experimental/coroutine> include compiling on the runner's 14.52 STL
// (every run from 118dc87 to dd851a1 died at that step before any probe).
assert.match(workflow, /DESKTOP_BUILD_RECIPE: "2"/, "the cache recipe is bumped deliberately, with the CL macro in the build step");
assert.match(workflow, /\$env:CL = "\/D_SILENCE_EXPERIMENTAL_COROUTINE_DEPRECATION_WARNINGS"/, "the build step defines the STL guard for cl");
assert.match(workflow, /if: steps\.officialDesktop\.outputs\.installed != 'true' && steps\.desktop-cache\.outputs\.cache-hit != 'true'/);
assert.match(workflow, /resources\\app\.asar/);
assert.match(workflow, /resources\\runtime\\cli\\bin\\dsh\.cmd/);
assert.match(workflow, /Test-Path \$dshCommand/);
assert.doesNotMatch(workflow, /--expose-internals \$env:DESKTOP_CLI/);
assert.match(workflow, /\$dshHome = Join-Path/);
assert.doesNotMatch(workflow, /\$home = Join-Path/);
assert.match(workflow, /dsh-plugin-wsl-env/);
assert.match(workflow, /\$webUrl/);
assert.match(workflow, /bwrap --ro-bind \/ \/ --dev \/dev --proc \/proc/);
assert.match(workflow, /"--host", "127\.0\.0\.1"/);
assert.match(workflow, /cloud-desktop\.stdout\.log/);
assert.match(workflow, /cloud-desktop\.stderr\.log/);
assert.match(workflow, /dsh web:/);
assert.match(workflow, /Invoke-WebRequest -Uri \$webUrl/);
assert.match(workflow, /wslfs-profile\.patch\.yml/);
assert.match(workflow, /@\("--export", "Ubuntu-24\.04", \$tar\)/);
assert.match(workflow, /@\("--import", \$secondDistro, \$secondRoot, \$tar, "--version", "2"\)/);
assert.match(workflow, /fnm.*install \$\{\{ env\.NODE_VERSION \}\}/);
assert.match(workflow, /run-all-when-closed\.sh --include-fs/);
assert.match(workflow, /run-all-when-closed\.sh --include-fs --wait-only/);
assert.match(workflow, /plugin\/test\/probe\/\.scratch\/full-probe\.\*\.log/);
assert.match(workflow, /plugin\/test\/probe\/\.scratch\/full-probe\.\*\.results/);
assert.match(workflow, /include-hidden-files:\s*true/);
assert.match(workflow, /pnpm install --frozen-lockfile/);
assert.match(workflow, /"loginctl", "enable-linger", "wsluser"/);
assert.match(workflow, /Join-Path \$env:USERPROFILE "\.dsh"/);
assert.match(workflow, /dsh-hosted-plugin/);
assert.match(workflow, /distro: 'Ubuntu-24\.04'/);
assert.match(workflow, /cloud-probe-full\.log/);
assert.match(workflow, /cloud-probe-results\.txt/);
assert.match(workflow, /push:\s*\n\s+branches:\s*\[main\]/);
assert.doesNotMatch(workflow, /echo '\$encoded' \| base64 -d \| bash/);
assert.match(workflow, /HOSTED-PROBE-STAGING-OK/);
assert.match(workflow, /FENCE-OK/);
assert.match(workflow, /FULL PASS/);
assert.match(workflow, /NOT RUN/);
assert.match(workflow, /if-no-files-found:\s*error/);
assert.match(provision, /"bubblewrap", "dbus"/);
assert.match(workflow, /\$fenceOutput\s*=/);
assert.match(workflow, /\$hostedRepoLinux\s*=\s*\(wsl\.exe/);
assert.doesNotMatch(workflow, /enable-linger root|\/root\/dsh-hosted-plugin/);
assert.match(workflow, /SUITE_COUNT/);
assert.doesNotMatch(workflow, /passCount\s+-ne\s+19|expected\s+19/);

const ci = readFileSync(resolve(ROOT, ".github/workflows/ci.yml"), "utf8");
const contributing = readFileSync(
  resolve(ROOT, "CONTRIBUTING.zh.md"),
  "utf8",
);
assert.match(ci, /probes:/);
assert.match(contributing, /ci\.yml.*probes|`probes`.*任务/s);
assert.match(workflow, /DSH_WSL_ENV_PROBE_SETTLE_MS/);
assert.match(workflow, /DSH_WSL_ENV_PROBE_READ_MS/);
assert.match(workflow, /HOSTED-TERMINAL-PREWARM-OK/);
assert.match(
  readFileSync(resolve(ROOT, "test/probe/terminal-probe.yml"), "utf8"),
  /shell:\s*'\/bin\/bash'/,
);
assert.match(workflow, /check-upstream-contract\.mjs/);
assert.match(workflow, /playwright install chromium/);
assert.match(workflow, /web-ui-smoke\.mjs/);
assert.match(workflow, /cloud-web-ui-smoke\.txt/);
assert.match(workflow, new RegExp(`@deepseek-ai/dsh-client-ui-exec-host@${floor.replaceAll(".", "\\.")}`));
assert.match(workflow, /web-ui-smoke\.mjs[^\n]*--remote-workspace/);
assert.match(workflow, /dsh-remote-smoke\/probe-child/);
assert.match(workflow, /profiles\\desktop/);
assert.match(workflow, /npm\.cmd pack \$plugin/);
assert.match(workflow, /foreach \(\$dep in @\("diff", "semver", "yaml", "zod"\)\)/);


test("hmr-gate.sh default pins carry Cordis-4.3.1-compatible takeover and match TO_VERSION", (t) => {
  const sh = readFileSync(resolve(ROOT, "test/probe/hmr-gate.sh"), "utf8");
  const fromSha = /FROM_SPEC="\$\{HMR_GATE_FROM_SPEC:-[^#]+#([0-9a-f]{40})\}"/u.exec(sh)?.[1];
  const toSha = /TO_SPEC="\$\{HMR_GATE_TO_SPEC[:-]+[^#]+#([0-9a-f]{40})\}"/u.exec(sh)?.[1];
  const toVersion = /TO_VERSION="\$\{HMR_GATE_TO_VERSION:-([^}]+)\}"/u.exec(sh)?.[1];
  assert.ok(fromSha !== undefined && toSha !== undefined, "default pins are 40-hex commit SHAs");
  assert.ok(toVersion !== undefined && semver.valid(toVersion) !== null, "TO_VERSION is semver");
  /** @param {string} s */
  const hasCommit = (s) => {
    try { execFileSync("git", ["cat-file", "-e", s + "^{commit}"], { cwd: ROOT, stdio: "ignore" }); return true; } catch { return false; }
  };
  if (!hasCommit(fromSha) || !hasCommit(toSha)) { t.diagnostic("pin commits absent in shallow checkout; checked formats only"); return; }
  /** @param {string} s @param {string} f */
  const show = (s, f) => execFileSync("git", ["show", s + ":" + f], { cwd: ROOT, encoding: "utf8" });
  const fromPkg = JSON.parse(show(fromSha, "package.json"));
  const toPkg = JSON.parse(show(toSha, "package.json"));
  assert.equal(toPkg.version, toVersion);
  assert.ok(semver.gt(toPkg.version, fromPkg.version));
  assert.match(show(toSha, "src/service-takeover.ts"), /Context\.services/u);
  assert.match(show(toSha, "src/workspace-changes-wsl.ts"), /mountTakeover/u);
  const hv = /HARNESS_VERSION:\s*"([^"]+)"/u.exec(workflow)?.[1] ?? "";
  for (const pkg of [fromPkg, toPkg]) {
    const r = pkg.engines?.dsh;
    assert.ok(typeof r === "string" && semver.satisfies(hv, r, { includePrerelease: true }), "engines.dsh accepts " + hv);
  }
});

test("cloud-wsl-gate prefers verified official binary and falls back to source build", () => {
  const wf = /** @type {any} */ (parse(workflow));
  const steps = /** @type {any[]} */ (wf.jobs["desktop-plugin"].steps);
  const dl = steps.find((s) => s.id === "officialDesktop");
  const restore = steps.find((s) => s.name === "Restore the built Desktop");
  const toolchain = steps.find((s) => s.name === "Prepare upstream Harness toolchain");
  const build = steps.find((s) => s.name === "Build unsigned Windows Desktop");
  const locate = steps.find((s) => s.name === "Locate the Desktop package");
  const pos = (/** @type {any} */ s) => steps.indexOf(s);
  assert.ok(dl && restore && toolchain && build && locate, "all steps exist");
  assert.ok(pos(dl) < pos(restore) && pos(restore) < pos(toolchain) && pos(toolchain) < pos(build) && pos(build) < pos(locate), "step order is download -> cache -> toolchain -> build -> locate");

  assert.equal(String(restore.if), "steps.officialDesktop.outputs.installed != 'true'");
  for (const s of [toolchain, build]) {
    const cond = String(s.if);
    assert.ok(cond.includes("steps.officialDesktop.outputs.installed != 'true'"));
    assert.ok(cond.includes("steps.desktop-cache.outputs.cache-hit != 'true'"));
  }

  const run = String(dl.run);
  for (const needle of ["official-harness-smoke.mjs", "installerCandidates", "DEFAULT_INSTALLER_SIGNER", "Invoke-WebRequest", "-Method Head", "Get-AuthenticodeSignature", "Get-FileHash -Algorithm SHA256", '"/S"', "WaitForExit(600000)", '"--version"', "installed=true", "installed=false", "::warning::", "exit 0"]) {
    assert.ok(run.includes(needle), "download script contains " + needle);
  }
  const catchBlock = run.slice(run.lastIndexOf("} catch {"));
  assert.ok(catchBlock.includes("installed=false") && catchBlock.includes("exit 0"));
  const lrun = String(locate.run);
  assert.ok(lrun.includes("OFFICIAL_INSTALLED") && lrun.includes("OFFICIAL_DIR") && lrun.includes("DSH_DESKTOP_AUTO_UPDATE_ENV=test"));
  assert.equal(wf.on.workflow_dispatch.inputs.force_source_build.default, false);
  assert.ok(DEFAULT_INSTALLER_SIGNER.length > 10);
  assert.deepEqual(installerCandidates("0.4.1-alpha.2").map((c) => c.channel), ["develop", "stable"]);
});

test("cloud WSL gate caches provisioned WSL rootfs and uses pnpm and Playwright caches", () => {
  const wf = parse(workflow);
  const steps = /** @type {any[]} */ (wf.jobs["desktop-plugin"].steps);
  const byId = (/** @type {string} */ id) => steps.find((s) => s.id === id);
  const byName = (/** @type {string} */ n) => steps.find((s) => s.name === n);
  const rootCache = byId("wslRootCache");
  const importCached = byId("wslRootImport");
  const prov = steps.find((/** @type {any} */ s) => typeof s.uses === "string" && s.uses.includes("provision-wsl"));
  const provExport = byName("Export provisioned WSL rootfs for cache");
  const secondDistro = byName("Import the second probe distro");
  assert.ok(rootCache && importCached && prov && provExport && secondDistro, "rootfs cache steps present");
  assert.equal(rootCache.with.path, "cloud-wsl-rootfs");
  assert.ok(String(rootCache.with.key).includes("WSL_ROOTFS_RECIPE") && String(rootCache.with.key).includes("action.yml"));
  assert.equal(prov.if, "steps.wslRootImport.outputs.ok != 'true'");
  assert.equal(provExport.if, "steps.wslRootImport.outputs.ok != 'true'");
  const importRun = String(importCached.run);
  assert.ok(importRun.includes("wsl.exe --import") && importRun.includes("wsluser") && importRun.includes("ok=true") && importRun.includes("ok=false"));
  const catchPart = importRun.slice(importRun.lastIndexOf("} catch {"));
  assert.ok(catchPart.includes("--unregister") && !catchPart.includes("ok=true"), "fallback cleans partial import before full provision");
  const secondRun = String(secondDistro.run);
  assert.ok(secondRun.includes("ubuntu-24.04-base.tar") && secondRun.includes("Test-Path"), "second distro reuses base tar without re-export");
  assert.ok(importRun.includes("Wait-Job $job -Timeout $timeoutSec") && secondRun.includes("Wait-Job $job -Timeout $timeoutSec"), "rootfs import steps bound wsl.exe calls with Wait-Job timeouts");
  assert.ok(catchPart.includes("Wait-Job $cleanJob -Timeout 45"), "cleanup in fallback catch is also time-bounded");

  const nodeStep = steps.find((/** @type {any} */ s) => typeof s.uses === "string" && s.uses.startsWith("actions/setup-node"));
  assert.equal(nodeStep.with.cache, "pnpm");
  const nodeIdx = steps.indexOf(nodeStep);
  const coreIdx = steps.findIndex((/** @type {any} */ s) => String(s.run ?? "") === "corepack enable pnpm");
  assert.ok(coreIdx >= 0 && coreIdx < nodeIdx, "corepack enabled before setup-node so pnpm cache resolves");
  assert.ok(steps.some((/** @type {any} */ s) => s.name === "Restore Playwright browser cache"));
  const ciWf = parse(readFileSync(resolve(ROOT, ".github/workflows/ci.yml"), "utf8"));
  const browserJob = ciWf.jobs.browser;
  assert.ok(browserJob.steps.some((/** @type {any} */ s) => s.name === "Restore Playwright browser cache"));
});
