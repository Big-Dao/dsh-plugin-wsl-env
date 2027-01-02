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
assert.match(workflow, /if:\s*steps\.desktop-cache\.outputs\.cache-hit != 'true'/);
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
assert.match(workflow, /wsl\.exe --export Ubuntu-24\.04/);
assert.match(workflow, /wsl\.exe --import \$secondDistro/);
assert.match(workflow, /fnm.*install \$\{\{ env\.NODE_VERSION \}\}/);
assert.match(workflow, /run-all-when-closed\.sh --include-fs/);
assert.match(workflow, /run-all-when-closed\.sh --include-fs --wait-only/);
assert.match(workflow, /plugin\/test\/probe\/\.scratch\/full-probe\.\*\.log/);
assert.match(workflow, /plugin\/test\/probe\/\.scratch\/full-probe\.\*\.results/);
assert.match(workflow, /include-hidden-files:\s*true/);
assert.match(workflow, /pnpm install --frozen-lockfile/);
assert.match(workflow, /loginctl enable-linger wsluser/);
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

test("cloud-wsl-gate runs the real setBundleEnabled toggle probe on the PR's installed profile", () => {
  const launchIdx = workflow.indexOf("- name: Launch desktop app and verify plugin profile");
  const toggleIdx = workflow.indexOf("- name: Verify bundle disable and re-enable over HMR");
  const fenceIdx = workflow.indexOf("- name: Exercise WSL bwrap fence");
  assert.ok(launchIdx >= 0 && toggleIdx > launchIdx && fenceIdx > toggleIdx, "toggle step runs after desktop smoke and before bwrap/closed-app probes");
  const step = workflow.slice(toggleIdx, fenceIdx);
  assert.match(step, /hmr-gate-probe\.mjs/u);
  assert.match(step, /mode: toggle/u);
  assert.match(step, /name: 'dsh-plugin-wsl-env'/u);
  assert.match(step, /HMRPROBE TOGGLE OK/u);
  assert.match(step, /cloud-bundle-(?:toggle-report\.txt|toggle\.stdout\.log|toggle\.stderr\.log)/u);
  assert.doesNotMatch(step, /--expose-internals/u);
});

test("hmr-gate.sh exercises bundle disable/re-enable after update+restart and pins current-compatible commits", (t) => {
  const sh = readFileSync(resolve(ROOT, "test/probe/hmr-gate.sh"), "utf8");
  const verifyIdx = sh.indexOf('grep -q "HMRPROBE VERIFY OK"');
  const toggleIdx = sh.indexOf('grep -q "HMRPROBE TOGGLE OK"');
  assert.ok(verifyIdx > 0 && toggleIdx > verifyIdx, "toggle leg runs after update and restart legs");
  assert.match(sh, /MODE toggle NAME "\$NAME"/u);
  assert.match(sh, /HMR_GATE_TOGGLE/u);

  const fromSha = /FROM_SPEC="\$\{HMR_GATE_FROM_SPEC:-[^#]+#([0-9a-f]{40})\}"/u.exec(sh)?.[1];
  const toSha = /TO_SPEC="\$\{HMR_GATE_TO_SPEC[:-]+[^#]+#([0-9a-f]{40})\}"/u.exec(sh)?.[1];
  const toVersion = /TO_VERSION="\$\{HMR_GATE_TO_VERSION:-([^}]+)\}"/u.exec(sh)?.[1];
  assert.ok(fromSha !== undefined && toSha !== undefined, "default FROM_SPEC and TO_SPEC are full 40-hex Git pins");
  assert.ok(toVersion !== undefined && semver.valid(toVersion) !== null, "TO_VERSION is a semver version");

  /** @param {string} sha */
  const hasCommit = (sha) => {
    try {
      execFileSync("git", ["cat-file", "-e", sha + "^{commit}"], { cwd: ROOT, stdio: "ignore" });
      return true;
    } catch {
      return false;
    }
  };
  if (!hasCommit(fromSha) || !hasCommit(toSha)) {
    t.diagnostic("git objects for pins absent in this shallow checkout; checked pin formats only");
    return;
  }
  const show = (/** @type {string} */ sha, /** @type {string} */ file) =>
    execFileSync("git", ["show", sha + ":" + file], { cwd: ROOT, encoding: "utf8" });
  const fromPkg = JSON.parse(show(fromSha, "package.json"));
  const toPkg = JSON.parse(show(toSha, "package.json"));
  assert.equal(toPkg.version, toVersion, "TO_VERSION matches package.json at TO_SPEC");
  assert.ok(semver.gt(toPkg.version, fromPkg.version), "TO version must be newer than FROM version for updateBundle");

  // Cordis 4.3.1 (DSH 0.4.1-alpha.2) removed reflect.get(name, false): a TO
  // mount that checks occupancy via reflect.get misses unloading providers
  // and fails HMR update with duplicate provide. FROM only cold-boots before
  // the update, where slots are empty.
  assert.match(show(toSha, "src/service-takeover.ts"), /Context\.services/u);
  assert.match(show(toSha, "src/workspace-changes-wsl.ts"), /mountTakeover/u);

  const harnessVersion = /HARNESS_VERSION:\s*"([^"]+)"/u.exec(workflow)?.[1] ?? "";
  for (const pkg of [fromPkg, toPkg]) {
    const range = pkg.engines?.dsh;
    assert.ok(typeof range === "string" && semver.satisfies(harnessVersion, range, { includePrerelease: true }), "pin engines.dsh (" + String(range) + ") must accept Harness " + harnessVersion);
  }
});
