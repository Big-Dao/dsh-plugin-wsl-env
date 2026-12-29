/**
 * Branch-level tests for `lib/picker.js` paths not exercised by
 * `picker.test.mjs`: `capability`/`crumbsFor`, virtual roots via `list`,
 * `list` home-preferred and failure combinations, `listHostLevel`
 * cancellation/non-Error abort/truncation window, `createDirectory` segment
 * and error branches, `listDistroLevel` retry and error classification, and
 * `createDistroDirectory` / `distroTargetExists` fallback paths via a local
 * fake executable script.
 *
 *   node --test test/picker-branches.test.mjs
 */
import assert from "node:assert/strict";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { Context } from "@deepseek-ai/cordis";
import { DirectoryPickerError } from "@deepseek-ai/dsh-host-directory-picker";
import { WslAgent } from "../lib/agent.js";
import { AgentUnavailableError, CwdError, SpawnError } from "../lib/agent-errors.js";
import { WslDirectoryPicker, PICKER_ROOT, HOST_ROOT } from "../lib/picker.js";
import { UNC_PROVIDER_ROOT } from "../lib/paths.js";

/** @param {Record<string, unknown>} [overrides] */
async function mountPicker(overrides = {}) {
  const ctx = new Context();
  const fiber = ctx.plugin(WslDirectoryPicker, {
    wslPath: "wsl.exe",
    includeHostHome: true,
    maxEntries: 10,
    distroCacheMs: 0,
    ...overrides,
  });
  await fiber.await();
  return { ctx, row: /** @type {WslDirectoryPicker} */ (ctx.get("directoryPicker")) };
}

/** @param {string} stderr */
const fail = (stderr) => ({
  exitCode: 1,
  stdout: Buffer.alloc(0),
  stderr: Buffer.from(stderr),
  truncated: { stdout: false, stderr: false },
});

/** @param {unknown} error @param {string} code */
const hasCode = (error, code) => error instanceof DirectoryPickerError && error.code === code;

test("capability, crumbsFor and virtual root levels via list()", async () => {
  const { ctx, row } = await mountPicker({ includeHostHome: true });
  try {
    assert.equal(row.capability().kind, "browse");
    assert.equal(row.capability(), row.browseCapability);
    assert.ok(Array.isArray(row.crumbsFor("\\\\wsl.localhost\\ubuntu\\home\\andy")));

    // list(undefined), list("") and list(PICKER_ROOT + "\\") hit categoryLevel (preferred + Windows branch).
    row.driveProbe = async () => ({});
    row.preferredDistro = async () => "Ubuntu";
    row.homeOf = async () => "/home/u";
    row.distros = async () => ["Ubuntu"];
    for (const target of [undefined, "", PICKER_ROOT, `${PICKER_ROOT}\\`]) {
      const level = await row.list(target);
      assert.ok(level !== undefined && Array.isArray(level.entries));
    }

    // HOST_ROOT -> driveLevel, UNC_PROVIDER_ROOT -> distroLevel.
    const drives = await row.list(HOST_ROOT);
    assert.equal(drives.path.length > 0, true);
    const distroLevel = await row.list(UNC_PROVIDER_ROOT);
    assert.deepEqual(distroLevel.entries.map((entry) => entry.name), ["Ubuntu"]);
    assert.equal(distroLevel.path, "\\\\wsl.localhost\\Ubuntu");

    // preferred empty -> homedir branch in distroLevel.
    row.preferredDistro = async () => "";
    const defaultDistroLevel = await row.list(UNC_PROVIDER_ROOT);
    assert.ok(defaultDistroLevel.entries.length === 1);

    // Non-fully-qualified real path refused.
    await assert.rejects(() => row.list("relative/dir"), (error) => hasCode(error, "directory-unreadable"));
  } finally {
    await ctx.fiber.dispose();
  }
});

test("list combines host level with homeOf / preferredDistro fallback / abort / level failure", async () => {
  const { ctx, row } = await mountPicker();
  try {
    const fakeRows = [{ name: "sub", path: "sub", hidden: false }];
    row.listHostLevel = async () => ({ rows: fakeRows, truncated: false });
    const withHome = await row.list("C:\\picker-target");
    assert.equal(withHome.entries.length, 1);
    assert.equal(typeof withHome.home, "string");

    // preferredDistro rejects while NOT aborted -> fallback "" and homedir().
    row.preferredDistro = async () => { throw new Error("no preferred"); };
    const fallbackHome = await row.list("C:\\picker-target");
    assert.equal(fallbackHome.entries.length, 1);

    // preferredDistro rejects while signal IS aborted -> rethrows error from catch.
    const controller = new AbortController();
    row.preferredDistro = async () => {
      controller.abort(new Error("cancel-during-preferred"));
      throw new Error("preferred aborted");
    };
    await assert.rejects(() => row.list("C:\\picker-target", controller.signal), /cancel-during-preferred|preferred aborted/u);

    // levelPromise rejects first -> catch attaches preferredPromise.catch and rethrows DirectoryPickerError.
    row.preferredDistro = async () => "Ubuntu";
    row.listHostLevel = async () => { throw new DirectoryPickerError("directory-unreadable", "x", "cannot list"); };
    await assert.rejects(() => row.list("C:\\picker-missing"), (error) => hasCode(error, "directory-unreadable"));
  } finally {
    await ctx.fiber.dispose();
  }
});

test("listHostLevel covers raceAbort paths, symlink-to-dir rows, and boundedInsert eviction truncation", async () => {
  const { ctx, row } = await mountPicker({ maxEntries: 5 });
  const root = mkdtempSync(join(tmpdir(), "picker-host-"));
  try {
    for (let index = 1; index <= 20; index += 1) {
      mkdirSync(join(root, `d${String(index).padStart(2, "0")}`));
    }
    writeFileSync(join(root, "plain-file.txt"), "ignore me");
    symlinkSync(join(root, "d01"), join(root, "link-to-dir"));
    symlinkSync(join(root, "missing-dest"), join(root, "broken-link"));

    // Signal undefined fast path in raceAbort.
    const windowed = await row.listHostLevel(root);
    assert.equal(windowed.rows.length, 5);
    assert.equal(windowed.truncated, true, "evicted window marks truncated");

    // Non-aborted signal: raceAbort listener add/remove, directoryRow symlink-to-dir stat branch, and maxEntries break.
    const ctrl = new AbortController();
    const withSignal = await row.listHostLevel(root, ctrl.signal);
    assert.equal(withSignal.truncated, true);
    assert.ok(withSignal.rows.every((entry) => entry.name !== "plain-file.txt" && entry.name !== "broken-link"));

    // Pre-aborted signal with non-Error reason: raceAbort onAbort String(reason) branch + listHostLevel throwIfAborted.
    const preAbort = new AbortController();
    preAbort.abort("plain-string-abort");
    await assert.rejects(() => row.listHostLevel(root, preAbort.signal), /plain-string-abort/u);

    // opendir rejects with non-aborted signal: raceAbort rejection handler + listHostLevel DirectoryPickerError wrapper.
    await assert.rejects(
      () => row.listHostLevel(join(root, "nope"), new AbortController().signal),
      (error) => hasCode(error, "directory-unreadable"),
    );

    // Large maxEntries -> no eviction and no maxEntries break.
    row.config.maxEntries = 100;
    const full = await row.listHostLevel(root);
    assert.equal(full.truncated, false);
    assert.equal(full.rows.length, 21, "20 subdirs + link-to-dir symlink, no files or broken links");
  } finally {
    rmSync(root, { recursive: true, force: true });
    await ctx.fiber.dispose();
  }
});

test("createDirectory validation, host mkdir, EEXIST and non-EEXIST errors", async () => {
  const { ctx, row } = await mountPicker();
  const root = mkdtempSync(join(tmpdir(), "picker-mkdir-"));
  const savedCwd = process.cwd();
  try {
    process.chdir(root);
    mkdirSync(join(root, "C:\\picker-parent"));

    await assert.rejects(() => row.createDirectory("relative", "x"), (error) => hasCode(error, "directory-create-failed"));
    for (const bad of ["", "   ", ".", "..", "a/b", "a\\b"]) {
      await assert.rejects(
        () => row.createDirectory("C:\\picker-parent", bad),
        (error) => hasCode(error, "directory-create-failed") && error instanceof Error && /is not a single path segment/u.test(error.message),
      );
    }

    const created = await row.createDirectory("C:\\picker-parent", "child");
    assert.equal(existsSync(created), true);
    await assert.rejects(() => row.createDirectory("C:\\picker-parent", "child"), (error) => hasCode(error, "directory-exists"));
    await assert.rejects(
      () => row.createDirectory("C:\\missing-parent-xyz", "child"),
      (error) => hasCode(error, "directory-create-failed"),
    );
  } finally {
    process.chdir(savedCwd);
    rmSync(root, { recursive: true, force: true });
    await ctx.fiber.dispose();
  }
});

test("listDistroLevel retry failure fallback, error classifications, and one-shot runCaptureRaw branches", async () => {
  const root = mkdtempSync(join(tmpdir(), "picker-distro-list-"));
  const { ctx, row } = await mountPicker();
  const original = WslAgent.prototype.exec;
  try {
    // find -L fails with empty stderr; non-following retry also fails with empty detail -> "ls exited 1" message.
    WslAgent.prototype.exec = async () => ({ ...fail(""), exitCode: 1 });
    await assert.rejects(
      () => row.listDistroLevel("\\\\wsl.localhost\\ubuntu\\home\\andy\\proj"),
      (error) => hasCode(error, "directory-unreadable") && error instanceof Error && /ls exited 1/u.test(error.message),
    );

    // Error classification branches in listDistroLevel.
    /** @type {Array<[unknown, string]>} */
    const classified = [[new CwdError("/x"), "directory-unreadable"], [new SpawnError("cannot spawn"), "directory-unreadable"]];
    for (const [thrown, code] of classified) {
      WslAgent.prototype.exec = async () => { throw thrown; };
      await assert.rejects(() => row.listDistroLevel("\\\\wsl.localhost\\ubuntu\\home\\andy\\proj"), (error) => hasCode(error, code));
    }
    WslAgent.prototype.exec = async () => { throw new Error("unexpected boom"); };
    await assert.rejects(
      () => row.listDistroLevel("\\\\wsl.localhost\\ubuntu\\home\\andy\\proj"),
      (error) => !(error instanceof DirectoryPickerError) && error instanceof Error && /unexpected boom/u.test(error.message),
    );

    // AgentUnavailableError -> runCaptureRaw one-shot via executable fake wsl script.
    const fakeOk = join(root, "fake-wsl-ok.mjs");
    writeFileSync(fakeOk, `#!${process.execPath}\nprocess.stdout.write(Buffer.from("/home/andy/proj/subOne\\0/home/andy/proj/subTwo\\0"));\n`);
    chmodSync(fakeOk, 0o755);
    row.config.wslPath = fakeOk;
    WslAgent.prototype.exec = async () => { throw new AgentUnavailableError("agent down"); };
    const rawList = await row.listDistroLevel("\\\\wsl.localhost\\ubuntu\\home\\andy\\proj");
    assert.deepEqual(rawList.rows.map((entry) => entry.name), ["subOne", "subTwo"]);

    // runCaptureRaw first fails without partial NUL rows -> second runCaptureRaw without -L succeeds.
    const stateFile = join(root, "calls.txt");
    writeFileSync(stateFile, "0");
    const fakeTwoStep = join(root, "fake-wsl-twostep.mjs");
    writeFileSync(fakeTwoStep, `#!${process.execPath}\nimport fs from "node:fs";\nconst sf = ${JSON.stringify(stateFile)}; const n = Number(fs.readFileSync(sf, "utf8")) + 1; fs.writeFileSync(sf, String(n)); if (n === 1) { process.stdout.write("no nul here"); process.exit(2); } process.stdout.write(Buffer.from("/home/andy/proj/cleanOne\\0"));\n`);
    chmodSync(fakeTwoStep, 0o755);
    row.config.wslPath = fakeTwoStep;
    const retryRawList = await row.listDistroLevel("\\\\wsl.localhost\\ubuntu\\home\\andy\\proj");
    assert.deepEqual(retryRawList.rows.map((entry) => entry.name), ["cleanOne"]);

    // Both one-shot attempts fail -> directory-unreadable error naming original failure.
    const fakeBad = join(root, "fake-wsl-bad.mjs");
    writeFileSync(fakeBad, `#!${process.execPath}\nprocess.stderr.write("hard fail"); process.exit(5);\n`);
    chmodSync(fakeBad, 0o755);
    row.config.wslPath = fakeBad;
    await assert.rejects(
      () => row.listDistroLevel("\\\\wsl.localhost\\ubuntu\\home\\andy\\proj"),
      (error) => hasCode(error, "directory-unreadable"),
    );
  } finally {
    WslAgent.prototype.exec = original;
    rmSync(root, { recursive: true, force: true });
    await ctx.fiber.dispose();
  }
});

test("createDistroDirectory empty-detail fallback, Cwd/Spawn/generic rethrow, and distroTargetExists one-shot fallback", async () => {
  const root = mkdtempSync(join(tmpdir(), "picker-distro-mkdir-"));
  const { ctx, row } = await mountPicker();
  const original = WslAgent.prototype.exec;
  try {
    // mkdir fails with empty stderr and stat reports missing -> detail fallback "mkdir exited 1".
    WslAgent.prototype.exec = async (/** @type {{ argv: string[] }} */ request) => (request.argv[0] === "mkdir" ? fail("   ") : fail("no stat"));
    await assert.rejects(
      () => row.createDistroDirectory("\\\\wsl.localhost\\ubuntu\\home\\andy", "kid", "\\\\wsl.localhost\\ubuntu\\home\\andy\\kid"),
      (error) => hasCode(error, "directory-create-failed") && error instanceof Error && /mkdir exited 1/u.test(error.message),
    );

    // Non-DirectoryPickerError, non-unavailable errors: CwdError, SpawnError and generic rethrow.
    /** @type {Array<[unknown, boolean]>} */
    const cases = [[new CwdError("/bad"), true], [new SpawnError("spawn failed"), true], [new Error("raw generic"), false]];
    for (const [thrown, isCoded] of cases) {
      WslAgent.prototype.exec = async () => { throw thrown; };
      await assert.rejects(
        () => row.createDistroDirectory("\\\\wsl.localhost\\ubuntu\\home\\andy", "kid", "\\\\wsl.localhost\\ubuntu\\home\\andy\\kid"),
        (error) => (isCoded ? hasCode(error, "directory-create-failed") : error === thrown),
      );
    }

    // One-shot fallback: createDistroDirectory's runCapture succeeds via fake wsl (mkdir succeeds directly on fallback),
    // and distroTargetExists one-shot runCapture return true and catch false paths.
    const fakeOk = join(root, "wsl-ok.mjs");
    writeFileSync(fakeOk, `#!${process.execPath}\nprocess.exit(0);\n`);
    chmodSync(fakeOk, 0o755);
    row.config.wslPath = fakeOk;

    // Agent mkdir throws AgentUnavailableError -> one-shot runCapture mkdir succeeds -> returns target.
    WslAgent.prototype.exec = async () => { throw new AgentUnavailableError("agent out"); };
    const viaOneShot = await row.createDistroDirectory("\\\\wsl.localhost\\ubuntu\\home\\andy", "kid2", "\\\\wsl.localhost\\ubuntu\\home\\andy\\kid2");
    assert.equal(viaOneShot, "\\\\wsl.localhost\\ubuntu\\home\\andy\\kid2");

    // One-shot mkdir fails -> fallback checks distroTargetExists (stat via AgentUnavailableError -> runCapture stat):
    // first with stat exit 0 -> returns true -> directory-exists; then with stat exit 1 -> returns false -> directory-create-failed.
    const fakeFailMkdir = join(root, "wsl-mkdir-fail.mjs");
    writeFileSync(fakeFailMkdir, `#!${process.execPath}\nif (process.argv.includes("mkdir")) { process.stderr.write("some localized failure"); process.exit(3); } process.exit(0);\n`);
    chmodSync(fakeFailMkdir, 0o755);
    row.config.wslPath = fakeFailMkdir;
    await assert.rejects(
      () => row.createDistroDirectory("\\\\wsl.localhost\\ubuntu\\home\\andy", "kid3", "\\\\wsl.localhost\\ubuntu\\home\\andy\\kid3"),
      (error) => hasCode(error, "directory-exists"),
    );

    const fakeAllFail = join(root, "wsl-all-fail.mjs");
    writeFileSync(fakeAllFail, `#!${process.execPath}\nprocess.stderr.write("fail"); process.exit(4);\n`);
    chmodSync(fakeAllFail, 0o755);
    row.config.wslPath = fakeAllFail;
    await assert.rejects(
      () => row.createDistroDirectory("\\\\wsl.localhost\\ubuntu\\home\\andy", "kid4", "\\\\wsl.localhost\\ubuntu\\home\\andy\\kid4"),
      (error) => hasCode(error, "directory-create-failed"),
    );

    // Direct distroTargetExists non-unavailable exec error -> false (without fallback), so directory-create-failed surfaces.
    WslAgent.prototype.exec = async (/** @type {{ argv: string[] }} */ request) => {
      if (request.argv[0] === "stat") throw new Error("plain stat error");
      return fail("permission denied");
    };
    await assert.rejects(
      () => row.createDistroDirectory("\\\\wsl.localhost\\ubuntu\\home\\andy", "kid5", "\\\\wsl.localhost\\ubuntu\\home\\andy\\kid5"),
      (error) => hasCode(error, "directory-create-failed"),
    );
  } finally {
    WslAgent.prototype.exec = original;
    rmSync(root, { recursive: true, force: true });
    await ctx.fiber.dispose();
  }
});
