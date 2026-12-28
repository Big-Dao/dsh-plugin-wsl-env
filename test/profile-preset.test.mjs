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
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { applyEdits, nestedRowIds, presetBlock } from "../scripts/profile-preset.mjs";
import { applyEntryPatches, parseEntryYaml } from "@deepseek-ai/cordis-plugin-include";
import { parseDocument } from "yaml";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const source = readFileSync(join(ROOT, "cordis.patch.yml"), "utf8");

/**
 * Run the helper in a child process.
 * @param {string[]} args - the arguments.
 * @param {Record<string, string>} [env] - extra environment variables.
 * @returns {{ status: number | null, stdout: string, stderr: string }} the run.
 */
const helper = (args, env = {}) => spawnSync(process.execPath, ["scripts/profile-preset.mjs", ...args], { cwd: ROOT, encoding: "utf8", env: { ...process.env, ...env } });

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

/**
 * Parse a generated preset block as YAML.
 * @param {string} block - the preset block.
 * @returns {Array<Record<string, any>>} the plain JavaScript value.
 */
const parseBlock = (block) => {
  const doc = parseDocument(block, { prettyErrors: true });
  assert.deepEqual(doc.errors, []);
  return doc.toJS();
};

/**
 * Find a row with the given id anywhere in a parsed block.
 * @param {unknown} node - a parsed YAML value.
 * @param {string} id - the row id.
 * @returns {Record<string, any> | undefined} the row, when found.
 */
const findRow = (node, id) => {
  if (Array.isArray(node)) {
    for (const item of node) {
      const found = findRow(item, id);
      if (found !== undefined) return found;
    }
  } else if (node !== null && typeof node === "object") {
    const record = /** @type {Record<string, any>} */ (node);
    if (record.id === id) return record;
    for (const value of Object.values(record)) {
      const found = findRow(value, id);
      if (found !== undefined) return found;
    }
  }
  return undefined;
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
    assert.equal(`${block}\n`, source.slice(source.indexOf("    - id: preset-wsl\n")).replace(/^ {4}/gm, ""));
    for (const id of ["wsl-env", "wsl-shell", "wsl-fs", "persona"]) assert.ok(block.includes(`- id: ${id}`), `missing ${id}`);
  });

  check("the edits land in both nested rows with the shipped indentation", () => {
    const block = applyEdits(presetBlock(source), { distro: "Debian", sessionSandbox: false, sandbox: false, interopVisibility: "masked", agentBackend: "native" });
    const shell = section(block, "wsl-shell", "wsl-fs");
    const fs = section(block, "wsl-fs", "persona");
    assert.match(shell, /^ {14}distro: Debian$/m);
    assert.match(fs, /^ {14}distro: Debian$/m);
    assert.match(shell, /^ {14}sessionSandbox: false$/m);
    assert.match(fs, /^ {14}sessionSandbox: false$/m);
    assert.match(shell, /^ {14}sandbox: false$/m);
    assert.match(fs, /^ {14}sandbox: false$/m);
    assert.match(shell, /^ {14}interopVisibility: masked$/m);
    assert.match(fs, /^ {14}interopVisibility: masked$/m);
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

  check("--display-name and --description write the preset's own display metadata", () => {
    const block = applyEdits(presetBlock(source), { displayName: "Standard mode (WSL)", description: "Run in Linux." });
    const parsed = parseBlock(block);
    const preset = parsed.find((row) => row.id === "preset-wsl");
    assert.equal(preset?.config?.name, "Standard mode (WSL)");
    assert.equal(preset?.config?.description, "Run in Linux.");
    assert.equal(preset?.config?.id, "wsl", "the identity stays untouched");
    assert.equal(findRow(parsed, "wsl-shell")?.config?.name, undefined, "nested rows are not renamed");
    assert.equal(presetBlock(source).includes("name: Standard mode (WSL)"), false, "the shipped helper source is unchanged");
    const cli = helper(["--display-name", "My WSL", "--description", "My description"]);
    assert.equal(cli.status, 0, cli.stderr);
    const cliParsed = parseBlock(cli.stdout);
    assert.equal(cliParsed.find((row) => row.id === "preset-wsl")?.config?.name, "My WSL");
    assert.equal(cliParsed.find((row) => row.id === "preset-wsl")?.config?.description, "My description");
    assert.notEqual(helper(["--display-name", ""]).status, 0);
    assert.notEqual(helper(["--description", ""]).status, 0);
  });

  check("--strict writes the strict stance and masked interop", () => {
    const cli = helper(["--strict"]);
    assert.equal(cli.status, 0, cli.stderr);
    assert.match(cli.stdout, /socketIsolation: strict/);
    assert.match(cli.stdout, /interopVisibility: masked/);
  });

  check("--writable-roots writes the same list into both rows", () => {
    const block = applyEdits(presetBlock(source), { writableRoots: ["~/.npm", "~/.cache"] });
    const parsed = parseBlock(block);
    assert.deepEqual(findRow(parsed, "wsl-shell")?.config?.writableRoots, ["~/.npm", "~/.cache"]);
    assert.deepEqual(findRow(parsed, "wsl-fs")?.config?.writableRoots, ["~/.npm", "~/.cache"]);
    const sandbox = parsed.find((row) => row.id === "sandbox-wsl");
    assert.deepEqual(sandbox?.config?.writableRoots, ["~/.npm", "~/.cache"]);
  });

  check("--deny-reads writes the same list into wsl-shell, wsl-fs and a top-level subprocess-wsl row", () => {
    const block = applyEdits(presetBlock(source), { denyReads: ["~/.ssh", "~/.aws"] });
    const parsed = parseBlock(block);
    assert.deepEqual(findRow(parsed, "wsl-shell")?.config?.denyReads, ["~/.ssh", "~/.aws"]);
    assert.deepEqual(findRow(parsed, "wsl-fs")?.config?.denyReads, ["~/.ssh", "~/.aws"]);
    const subprocess = parsed.find((row) => row.id === "subprocess-wsl");
    assert.deepEqual(subprocess?.config, { denyReads: ["~/.ssh", "~/.aws"] });
    assert.equal("distro" in (subprocess?.config ?? {}), false, "omit distro when unset so the schema default supplies auto");
    const sandbox = parsed.find((row) => row.id === "sandbox-wsl");
    assert.deepEqual(sandbox?.config, { denyReads: ["~/.ssh", "~/.aws"] });
  });

  check("edits preserve comments, unrelated keys, multiline and flow forms", () => {
    const input = [
      "# header comment",
      "- id: preset-wsl",
      "  config:",
      "    plugins:",
      "      - id: wsl-shell",
      "        config:",
      "          # keep shell note",
      "          distro: old # inline note",
      "          script: |",
      "            line one",
      "            line two",
      "          flowList: [a, b]",
      "      - id: wsl-fs",
      "        config: {",
      "          distro: old,",
      "          keepMe: { nested: [1, 2] }",
      "        }",
      "- id: unrelated",
      "  config:",
      "    note: keep",
    ].join("\n");
    const block = applyEdits(input, { distro: "Debian", denyReads: ["~/.ssh"] });
    const parsed = parseBlock(block);
    const shell = findRow(parsed, "wsl-shell");
    const fs = findRow(parsed, "wsl-fs");
    assert.equal(shell?.config?.distro, "Debian");
    assert.equal(fs?.config?.distro, "Debian");
    assert.deepEqual(shell?.config?.denyReads, ["~/.ssh"]);
    assert.deepEqual(fs?.config?.denyReads, ["~/.ssh"]);
    assert.equal(shell?.config?.script, "line one\nline two\n");
    assert.deepEqual(shell?.config?.flowList, ["a", "b"]);
    assert.deepEqual(fs?.config?.keepMe, { nested: [1, 2] });
    assert.equal(parsed.find((row) => row.id === "unrelated")?.config?.note, "keep");
    assert.match(block, /# header comment/u);
    assert.match(block, /# keep shell note/u);
    assert.match(block, /# inline note/u);
    assert.match(block, /config: \{[^}]*keepMe:/u, "flow mapping stays a flow mapping");
  });

  check("invalid or unsupported YAML is refused instead of rewritten", () => {
    assert.throws(() => applyEdits("- id: [broken\n", {}), /not valid YAML/u);
    assert.throws(() => applyEdits("id: preset-wsl\nconfig: {}\n", {}), /not a top-level YAML sequence/u);
    assert.throws(
      () => applyEdits("- id: wsl-shell\n  config: scalar\n- id: wsl-fs\n  config: {}\n", { distro: "Debian" }),
      /not a YAML mapping/u,
    );
    assert.throws(() => nestedRowIds("- id: [broken\n"), /not valid YAML/u);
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
      { id: "workspace-changes", name: "@deepseek-ai/dsh-workspace-changes", config: {} },
      { id: "fs-sandbox", name: "@deepseek-ai/dsh-fs-sandbox", config: { cwd: "" } },
      { id: "file-reference-local", name: "@deepseek-ai/dsh-file-reference-local", config: {} },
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
    assert.equal(shellRow?.config?.interopVisibility, "masked");
    assert.equal(shellRow?.config?.socketIsolation, "strict");
    assert.equal(sandboxRow?.config?.interopVisibility, "masked");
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
    assert.deepEqual(nestedRowIds("- {id: wsl-fs, config: {}}\n"), ["wsl-fs"]);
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

  check("--out refuses to replace an insert-only override patch", () => {
    const insertOnly = join(scratch, "insert-only.yml");
    const original = "- insert:\n    wsl-shell:\n      config:\n        distro: Debian\n";
    writeFileSync(insertOnly, original);
    const run = helper(["--out", insertOnly]);
    assert.equal(run.status, 1);
    assert.match(run.stderr, /insert-only|other overrides/u);
    assert.equal(readFileSync(insertOnly, "utf8"), original);
  });

  check("--out writes its temporary beside the target so rename never crosses filesystems", () => {
    const out = join(scratch, "same-dir", "cordis.patch.yml");
    const run = helper(["--out", out, "--distro", "Debian"], { TMPDIR: join(scratch, "missing-tmpdir"), TMP: join(scratch, "missing-tmpdir"), TEMP: join(scratch, "missing-tmpdir") });
    assert.equal(run.status, 0, run.stderr);
    assert.match(readFileSync(out, "utf8"), /distro: Debian/);
    assert.deepEqual(readdirSync(dirname(out)), ["cordis.patch.yml"], "no temporary file is left behind");
  });

  check("--out refuses to drop unrelated rows beside a preset-wsl row unless --force", () => {
    const mixed = join(scratch, "mixed.yml");
    const original = "- id: preset-wsl\n  config: {}\n- id: some-other-row\n  config:\n    keep: true\n";
    writeFileSync(mixed, original);
    const refused = helper(["--out", mixed, "--distro", "Debian"]);
    assert.equal(refused.status, 1);
    assert.match(refused.stderr, /refusing to replace its other overrides/u);
    assert.match(refused.stderr, /some-other-row/u);
    assert.match(refused.stderr, /--force/u);
    assert.equal(readFileSync(mixed, "utf8"), original, "the refused write leaves the file untouched");
    const forced = helper(["--out", mixed, "--force", "--distro", "Debian"]);
    assert.equal(forced.status, 0, forced.stderr);
    const written = readFileSync(mixed, "utf8");
    assert.match(written, /distro: Debian/);
    assert.equal(written.includes("some-other-row"), false, "--force is explicit about losing the unrelated row");
  });

  check("--out refreshes a patch that carries only rows this helper writes", () => {
    const own = join(scratch, "own.yml");
    writeFileSync(own, `${helper(["--distro", "Debian"]).stdout}\n`);
    const run = helper(["--out", own, "--distro", "Ubuntu"]);
    assert.equal(run.status, 0, run.stderr);
    assert.match(readFileSync(own, "utf8"), /distro: Ubuntu/);
  });

  check("--out refuses to overwrite an existing file that is not valid YAML, even with --force", () => {
    const broken = join(scratch, "broken-existing.yml");
    writeFileSync(broken, "- id: [broken\n");
    const run = helper(["--out", broken, "--force", "--distro", "Debian"]);
    assert.equal(run.status, 1);
    assert.match(run.stderr, /not valid YAML/u);
    assert.equal(readFileSync(broken, "utf8"), "- id: [broken\n", "the unreadable file is left untouched");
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
