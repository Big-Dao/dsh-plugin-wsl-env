/**
 * Tests for `scripts/profile-preset.mjs` — the `preset-wsl` override helper.
 *
 *   node test/profile-preset.test.mjs
 *
 * The generated block is compared against the shipped row, and the CLI is
 * exercised as a subprocess so the write/refuse paths are covered too.
 */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { applyEdits, nestedRowIds, presetBlock } from "../scripts/profile-preset.mjs";
import { applyEntryPatches, parseEntryYaml } from "@deepseek-ai/cordis-plugin-include";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const source = readFileSync(join(ROOT, "cordis.patch.yml"), "utf8");

/**
 * Run the helper in a child process.
 * @param {string[]} args - the arguments.
 * @returns {{ status: number | null, stdout: string, stderr: string }} the run.
 */
const helper = (args) => spawnSync(process.execPath, ["scripts/profile-preset.mjs", ...args], { cwd: ROOT, encoding: "utf8" });

/**
 * The section of a block between two nested row ids.
 * @param {string} block - the preset block.
 * @param {string} id - the row id.
 * @param {string} next - the next row id.
 * @returns {string} that slice.
 */
const section = (block, id, next) => {
  const text = block.slice(block.indexOf(`- id: ${id}`));
  return text.slice(0, text.indexOf(`- id: ${next}`));
};

let passed = 0;
/**
 * Run one named check.
 * @param {string} name - the check name.
 * @param {() => void} fn - the assertions.
 */
const check = (name, fn) => {
  try {
    fn();
    passed += 1;
    console.log(`PASS  ${name}`);
  } catch (error) {
    console.log(`FAIL  ${name}\n      ${/** @type {Error} */ (error).message}`);
    process.exitCode = 1;
  }
};

const scratch = mkdtempSync(join(tmpdir(), "dsh-preset-"));
try {
  check("the printed block is the shipped row, dedented and complete", () => {
    const block = presetBlock(source);
    assert.ok(block.startsWith("- id: preset-wsl"));
    assert.equal(`${block}\n`, source.slice(source.indexOf("    - id: preset-wsl")).replace(/^ {4}/gm, ""));
    for (const id of ["wsl-env", "wsl-shell", "wsl-fs", "persona"]) assert.ok(block.includes(`- id: ${id}`), `missing ${id}`);
  });

  check("the edits land in both nested rows with the shipped indentation", () => {
    const block = applyEdits(presetBlock(source), { distro: "Debian", sessionSandbox: false, sandbox: false, maskWindowsDrive: true, agentBackend: "native" });
    const shell = section(block, "wsl-shell", "wsl-fs");
    const fs = section(block, "wsl-fs", "persona");
    assert.match(shell, /^ {14}distro: Debian$/m);
    assert.match(fs, /^ {14}distro: Debian$/m);
    assert.match(shell, /^ {14}sessionSandbox: false$/m);
    assert.match(fs, /^ {14}sessionSandbox: false$/m);
    assert.match(shell, /^ {14}sandbox: false$/m);
    assert.match(fs, /^ {14}sandbox: false$/m);
    assert.match(shell, /^ {14}maskWindowsDrive: true$/m);
    assert.match(fs, /^ {14}maskWindowsDrive: true$/m);
    assert.match(shell, /^ {14}agentBackend: native$/m);
    assert.doesNotMatch(fs, /agentBackend:/);
  });

  check("--session-sandbox auto and true write the requested mode into both rows", () => {
  const autoBlock = applyEdits(presetBlock(source), { sessionSandbox: "auto" });
  assert.match(section(autoBlock, "wsl-shell", "wsl-fs"), /^ {14}sessionSandbox: auto$/m);
  assert.match(section(autoBlock, "wsl-fs", "persona"), /^ {14}sessionSandbox: auto$/m);
  const trueBlock = applyEdits(presetBlock(source), { sessionSandbox: true });
  assert.match(section(trueBlock, "wsl-shell", "wsl-fs"), /^ {14}sessionSandbox: true$/m);
  assert.match(section(trueBlock, "wsl-fs", "persona"), /^ {14}sessionSandbox: true$/m);
});

check("only the requested keys change", () => {
    const before = presetBlock(source);
    const after = applyEdits(before, { distro: "Debian" });
    const changed = before.split("\n").map((line, index) => [line, after.split("\n")[index]]).filter(([a, b]) => a !== b);
    assert.equal(changed.length, 2, "the two distro lines are the only difference");
    assert.ok(changed.every(([, b]) => b === "              distro: Debian"));
  });

  check("--socket-isolation writes the stance into both rows", () => {
    const block = applyEdits(presetBlock(source), { socketIsolation: "session-bus" });
    assert.match(section(block, "wsl-shell", "wsl-fs"), /socketIsolation: session-bus/);
    assert.match(section(block, "wsl-fs", "persona"), /socketIsolation: session-bus/);
    const cli = helper(["--socket-isolation", "strict"]);
    assert.equal(cli.status, 0, cli.stderr);
    assert.match(cli.stdout, /socketIsolation: strict/);
  });

  check("--strict writes the strict stance and the drive mask", () => {
    const cli = helper(["--strict"]);
    assert.equal(cli.status, 0, cli.stderr);
    assert.match(cli.stdout, /socketIsolation: strict/);
    assert.match(cli.stdout, /maskWindowsDrive: true/);
  });

  check("--writable-roots writes the same list into both rows", () => {
    const block = applyEdits(presetBlock(source), { writableRoots: ["~/.npm", "~/.cache"] });
    const shell = section(block, "wsl-shell", "wsl-fs");
    const fs = section(block, "wsl-fs", "persona");
    assert.match(shell, /^ {14}writableRoots: \["~\/.npm","~\/.cache"\]$/m);
    assert.match(fs, /^ {14}writableRoots: \["~\/.npm","~\/.cache"\]$/m);
    const sandboxTail = block.slice(block.indexOf("- id: sandbox-wsl"));
    assert.match(sandboxTail, /writableRoots: \["~\/.npm","~\/.cache"\]/);
  });

  check("--deny-reads writes the same list into wsl-shell, wsl-fs and a top-level subprocess-wsl row", () => {
    const block = applyEdits(presetBlock(source), { denyReads: ["~/.ssh", "~/.aws"] });
    const shell = section(block, "wsl-shell", "wsl-fs");
    const fs = section(block, "wsl-fs", "persona");
    const tail = block.slice(block.indexOf("- id: subprocess-wsl"), block.indexOf("- id: sandbox-wsl"));
    const sandboxTail = block.slice(block.indexOf("- id: sandbox-wsl"));
    assert.match(shell, /^ {14}denyReads: \["~\/.ssh","~\/.aws"\]$/m);
    assert.match(fs, /^ {14}denyReads: \["~\/.ssh","~\/.aws"\]$/m);
    assert.match(tail, /^- id: subprocess-wsl\n {2}config:\n {4}denyReads: \["~\/.ssh","~\/.aws"\]\n*$/);
    assert.doesNotMatch(tail, /distro:/, "omit distro when unset instead of writing deprecated distro: ''");
    assert.match(sandboxTail, /^- id: sandbox-wsl\n {2}config:\n {4}denyReads: \["~\/.ssh","~\/.aws"\]$/);
  });

  check("--strict --distro --deny-reads composes cleanly with zero warnings onto cordis.patch.yml", () => {
    const out = join(scratch, "strict-deny.yml");
    const run = helper(["--strict", "--distro", "Debian", "--deny-reads", "~/.ssh, ~/.aws", "--out", out]);
    assert.equal(run.status, 0, run.stderr);
    assert.equal(helper(["--check", out]).status, 0);
    const written = readFileSync(out, "utf8");
    const base = [
      { id: "subprocess", name: "@deepseek-ai/dsh-subprocess-local", config: {} },
      { id: "sandbox", name: "@deepseek-ai/dsh-sandbox-local", config: {} },
      { id: "terminal-controller", name: "@deepseek-ai/dsh-api-terminal-controller", config: {} },
      { id: "directory-picker", name: "@deepseek-ai/dsh-host-directory-picker-auto", config: {} },
      { id: "workspace-files", name: "@deepseek-ai/dsh-api-workspace-files", config: { maxEntries: 100 } },
      { id: "fs-sandbox", name: "@deepseek-ai/dsh-fs-sandbox", config: { cwd: "" } },
    ];
    /** @type {string[]} */
    const warnings = [];
    const shipped = /** @type {NonNullable<Parameters<typeof applyEntryPatches>[1]>} */ (parseEntryYaml(source));
    const layer = /** @type {NonNullable<Parameters<typeof applyEntryPatches>[1]>} */ (parseEntryYaml(written));
    const step1 = applyEntryPatches(structuredClone(base), shipped, (m) => warnings.push(m)).data;
    const composed = applyEntryPatches(step1, layer, (m) => warnings.push(m)).data;
    assert.deepEqual(warnings, [], "the generated patch composes with zero warnings");
    const presetRow = composed.find((row) => row.id === "preset-wsl");
    const plugins = /** @type {Array<{ id?: string, config?: unknown }>} */ (presetRow?.config?.plugins ?? []);
    const envGroup = plugins.find((row) => row.id === "wsl-env");
    const envRows = /** @type {Array<{ id?: string, config?: Record<string, unknown> }>} */ (Array.isArray(envGroup?.config) ? envGroup.config : []);
    const shellRow = envRows.find((row) => row.id === "wsl-shell");
    const fsRow = envRows.find((row) => row.id === "wsl-fs");
    const subRow = composed.find((row) => row.id === "subprocess-wsl");
    const sandboxRow = composed.find((row) => row.id === "sandbox-wsl");
    assert.deepEqual(shellRow?.config?.denyReads, ["~/.ssh", "~/.aws"]);
    assert.deepEqual(fsRow?.config?.denyReads, ["~/.ssh", "~/.aws"]);
    assert.deepEqual(subRow?.config?.denyReads, ["~/.ssh", "~/.aws"]);
    assert.deepEqual(sandboxRow?.config?.denyReads, ["~/.ssh", "~/.aws"]);
    assert.equal(subRow?.config?.distro, "Debian");
    assert.equal(shellRow?.config?.maskWindowsDrive, true);
    assert.equal(shellRow?.config?.socketIsolation, "strict");
    assert.equal(sandboxRow?.config?.maskWindowsDrive, true);
    assert.equal(sandboxRow?.config?.socketIsolation, "strict");
  });

  check("--deny-reads refuses invalid spellings and empty lists", () => {
    const bad = helper(["--deny-reads", "C:\\Users\\me\\.ssh"]);
    assert.equal(bad.status, 1);
    assert.match(bad.stderr, /denyReads: /);
    const empty = helper(["--deny-reads", " , "]);
    assert.equal(empty.status, 1);
    assert.match(empty.stderr, /comma-separated/);
  });

  check("nestedRowIds catches a top-level id patch and ignores the full block", () => {
    assert.deepEqual(nestedRowIds("- id: wsl-shell\n  config:\n    distro: Ubuntu\n"), ["wsl-shell"]);
    assert.deepEqual(nestedRowIds("  - id: wsl-fs\n    config: {}\n"), ["wsl-fs"]);
    assert.deepEqual(nestedRowIds(presetBlock(source)), []);
  });

  check("--check fails on a nested patch and prints the block to paste", () => {
    const bad = join(scratch, "bad.yml");
    writeFileSync(bad, "- id: wsl-shell\n  config:\n    distro: Ubuntu\n");
    const run = helper(["--check", bad, "--distro", "Debian"]);
    assert.equal(run.status, 1);
    assert.match(run.stderr, /patches "wsl-shell" by id/);
    assert.match(run.stderr, /^ {2}config:$/m);
    assert.match(run.stderr, /distro: Debian/);
  });

  check("--out writes a patch that --check accepts", () => {
    const out = join(scratch, "profiles", "wsl", "cordis.patch.yml");
    const write = helper(["--out", out, "--distro", "Debian"]);
    assert.equal(write.status, 0, write.stderr);
    assert.match(readFileSync(out, "utf8"), /^- id: preset-wsl$/m);
    assert.equal(helper(["--check", out]).status, 0);
  });

  check("--out refuses to replace a patch with other overrides", () => {
    const other = join(scratch, "other.yml");
    writeFileSync(other, "- id: some-other-row\n  config: {}\n");
    const run = helper(["--out", other]);
    assert.equal(run.status, 1);
    assert.match(run.stderr, /refusing to replace its other overrides/);
    assert.equal(readFileSync(other, "utf8"), "- id: some-other-row\n  config: {}\n");
  });

  check("--network-isolation writes wsl-shell only and --interop-visibility updates both wsl-shell and wsl-fs", () => {
    const out = join(scratch, "net-interop.yml");
    const run = helper(["--network-isolation", "none", "--interop-visibility", "disabled", "--out", out]);
    assert.equal(run.status, 0, run.stderr);
    const written = readFileSync(out, "utf8");
    const shell = section(written, "wsl-shell", "wsl-fs");
    const fs = section(written, "wsl-fs", "persona");
    assert.match(shell, /^ {14}networkIsolation: none$/m);
    assert.doesNotMatch(fs, /networkIsolation:/);
    assert.match(shell, /^ {14}interopVisibility: disabled$/m);
    assert.match(fs, /^ {14}interopVisibility: disabled$/m);

    const badNet = helper(["--network-isolation", "host"]);
    assert.equal(badNet.status, 1);
    assert.match(badNet.stderr, /--network-isolation must be inherit or none/);
    const badInterop = helper(["--interop-visibility", "off"]);
    assert.equal(badInterop.status, 1);
    assert.match(badInterop.stderr, /--interop-visibility must be visible, masked or disabled/);
  });
} finally {
  rmSync(scratch, { recursive: true, force: true });
}

console.log(`${passed} profile-preset checks pass`);
