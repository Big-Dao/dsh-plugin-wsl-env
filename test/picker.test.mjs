/**
 * Coverage for #174 item 7: bounded drive probes and resilient listing/mkdir
 * behavior in the WSL directory picker.
 *
 *   node --test test/picker.test.mjs
 */
import assert from "node:assert/strict";
import test from "node:test";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Context } from "@deepseek-ai/cordis";
import { DirectoryPickerError } from "@deepseek-ai/dsh-host-directory-picker";
import { WslAgent } from "../lib/agent.js";
import { WslDirectoryPicker } from "../lib/picker.js";

/** @returns {Promise<{ ctx: Context, row: WslDirectoryPicker }>} */
async function mountPicker() {
  const ctx = new Context();
  const fiber = ctx.plugin(WslDirectoryPicker, {
    wslPath: "wsl.exe",
    includeHostHome: true,
    maxEntries: 10,
    distroCacheMs: 0,
  });
  await fiber.await();
  return { ctx, row: /** @type {WslDirectoryPicker} */ (ctx.get("directoryPicker")) };
}

const ok = (/** @type {string | Buffer} */ stdout = "") => ({
  exitCode: 0,
  stdout: Buffer.isBuffer(stdout) ? stdout : Buffer.from(stdout),
  stderr: Buffer.alloc(0),
  truncated: { stdout: false, stderr: false },
});
/** @param {string} stderr */
const fail = (stderr) => ({
  exitCode: 1,
  stdout: Buffer.alloc(0),
  stderr: Buffer.from(stderr),
  truncated: { stdout: false, stderr: false },
});

test("driveLevel probes concurrently with a bounded concurrency cap and keeps letter order", async () => {
  const { ctx, row } = await mountPicker();
  try {
    row.driveProbeTimeoutMs = 1_000;
    row.driveProbeConcurrency = 4;
    let active = 0;
    let maxActive = 0;
    const wanted = new Set(["C:\\", "E:\\", "Z:\\"]);
    row.driveProbe = async (path) => {
      active += 1;
      maxActive = Math.max(maxActive, active);
      await new Promise((resolve) => setTimeout(resolve, 10));
      active -= 1;
      if (!wanted.has(path)) throw Object.assign(new Error("ENOENT"), { code: "ENOENT" });
      return {};
    };
    const listing = await row.driveLevel();
    assert.deepEqual(listing.entries.map((entry) => entry.name), ["C:\\", "E:\\", "Z:\\"]);
    assert.ok(maxActive > 1, `probes run in parallel (max ${maxActive})`);
    assert.ok(maxActive <= 4, `concurrency is capped at 4 (max ${maxActive})`);
  } finally {
    await ctx.fiber.dispose();
  }
});

test("driveLevel bounds a hung drive probe with its per-probe timeout", async () => {
  const { ctx, row } = await mountPicker();
  try {
    row.driveProbeTimeoutMs = 25;
    row.driveProbeConcurrency = 8;
    row.driveProbe = (path) => (path === "D:\\" ? Promise.resolve({}) : new Promise(() => {}));
    const started = Date.now();
    const listing = await row.driveLevel();
    const elapsed = Date.now() - started;
    assert.deepEqual(listing.entries.map((entry) => entry.name), ["D:\\"], "only the answering drive is offered");
    assert.ok(elapsed < 1_000, `hung probes are bounded (${elapsed}ms)`);
  } finally {
    await ctx.fiber.dispose();
  }
});

test("driveLevel honors AbortSignal promptly and refuses a pre-aborted signal without probing", async () => {
  const { ctx, row } = await mountPicker();
  try {
    row.driveProbeTimeoutMs = 5_000;
    row.driveProbeConcurrency = 2;
    let calls = 0;
    row.driveProbe = () => {
      calls += 1;
      return new Promise(() => {});
    };
    const controller = new AbortController();
    const pending = row.driveLevel(controller.signal);
    setTimeout(() => controller.abort(new Error("stop-drive")), 20);
    await assert.rejects(pending, /stop-drive/u);

    calls = 0;
    const aborted = new AbortController();
    aborted.abort(new Error("already-stopped"));
    await assert.rejects(row.driveLevel(aborted.signal), /already-stopped/u);
    assert.equal(calls, 0, "a pre-aborted drive listing starts no probe");
  } finally {
    await ctx.fiber.dispose();
  }
});

test("a bad symlink does not make the host directory listing unreadable", { skip: process.platform === "win32" }, async () => {
  const { ctx, row } = await mountPicker();
  const root = mkdtempSync(join(tmpdir(), "picker-bad-link-"));
  try {
    mkdirSync(join(root, "good"));
    symlinkSync(join(root, "missing-target"), join(root, "broken"));
    const listing = await row.listHostLevel(root);
    assert.deepEqual(listing.rows.map((entry) => entry.name), ["good"]);
  } finally {
    rmSync(root, { recursive: true, force: true });
    await ctx.fiber.dispose();
  }
});

test("listDistroLevel keeps readable rows from a partially failing find -L", async () => {
  const { ctx, row } = await mountPicker();
  const original = WslAgent.prototype.exec;
  let calls = 0;
  WslAgent.prototype.exec = async () => {
    calls += 1;
    return {
      exitCode: 1,
      stdout: Buffer.from("/home/andy/proj/sub\0"),
      stderr: Buffer.from("find: File system loop detected"),
      truncated: { stdout: false, stderr: false },
    };
  };
  try {
    const listing = await row.listDistroLevel("\\\\wsl.localhost\\ubuntu\\home\\andy\\proj");
    assert.deepEqual(listing.rows.map((entry) => entry.name), ["sub"]);
    assert.equal(calls, 1, "the partial listing is used without another round trip");
  } finally {
    WslAgent.prototype.exec = original;
    await ctx.fiber.dispose();
  }
});

test("listDistroLevel retries without following links when find -L fails with no rows", async () => {
  const { ctx, row } = await mountPicker();
  const original = WslAgent.prototype.exec;
  /** @type {string[][]} */
  const argvs = [];
  WslAgent.prototype.exec = async (/** @type {{ argv: string[] }} */ request) => {
    argvs.push(request.argv);
    if (argvs.length === 1) return fail("find: loop");
    return ok("");
  };
  try {
    const listing = await row.listDistroLevel("\\\\wsl.localhost\\ubuntu\\home\\andy\\proj");
    assert.deepEqual(listing.rows, []);
    assert.equal(argvs.length, 2);
    assert.ok(argvs[0]?.includes("-L"));
    assert.ok(!argvs[1]?.includes("-L"), "the retry does not follow links");
  } finally {
    WslAgent.prototype.exec = original;
    await ctx.fiber.dispose();
  }
});

test("createDistroDirectory detects an existing directory by status probe with localized stderr", async () => {
  const { ctx, row } = await mountPicker();
  const original = WslAgent.prototype.exec;
  /** @type {string[][]} */
  const argvs = [];
  WslAgent.prototype.exec = async (/** @type {{ argv: string[] }} */ request) => {
    argvs.push(request.argv);
    if (request.argv[0] === "mkdir") return fail("mkdir: Verzeichnis existiert bereits");
    if (request.argv[0] === "stat") return ok("directory\n");
    throw new Error(`unexpected ${request.argv.join(" ")}`);
  };
  try {
    await assert.rejects(
      () => row.createDistroDirectory("\\\\wsl.localhost\\ubuntu\\home\\andy", "new", "\\\\wsl.localhost\\ubuntu\\home\\andy\\new"),
      (error) => error instanceof DirectoryPickerError && error.code === "directory-exists",
    );
    assert.ok(argvs.some((argv) => argv[0] === "stat"), "the existence check uses a status-only stat probe");
  } finally {
    WslAgent.prototype.exec = original;
    await ctx.fiber.dispose();
  }
});

test("createDistroDirectory reports a missing target as create-failed when the status probe also fails", async () => {
  const { ctx, row } = await mountPicker();
  const original = WslAgent.prototype.exec;
  WslAgent.prototype.exec = async (/** @type {{ argv: string[] }} */ request) => {
    if (request.argv[0] === "mkdir") return fail("mkdir: Berechtigung verweigert");
    if (request.argv[0] === "stat") return fail("stat: cannot stat");
    throw new Error(`unexpected ${request.argv.join(" ")}`);
  };
  try {
    await assert.rejects(
      () => row.createDistroDirectory("\\\\wsl.localhost\\ubuntu\\home\\andy", "new", "\\\\wsl.localhost\\ubuntu\\home\\andy\\new"),
      (error) => error instanceof DirectoryPickerError && error.code === "directory-create-failed",
    );
  } finally {
    WslAgent.prototype.exec = original;
    await ctx.fiber.dispose();
  }
});
