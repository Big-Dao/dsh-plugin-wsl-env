/**
 * Real daemon + real git repository test for the remote snapshot/diff core.
 *
 *   node --test test/remote-git-daemon.test.mjs
 */
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import test from "node:test";
import { Context } from "@deepseek-ai/cordis";
import ExecHostRegistry from "@deepseek-ai/dsh-exec-host";
import { isSupportedDaemonNode } from "../lib/environment-wsl-core.js";
import { RemoteGitSnapshots } from "../lib/remote-git.js";
import { RemoteChangeRecorder } from "../lib/remote-changes.js";

const require = createRequire(import.meta.url);
const daemonPath = require.resolve("@deepseek-ai/dsh-exec-host/daemon.js");
const skip = !isSupportedDaemonNode(process.version)
  ? `host Node ${process.version} is outside the exec-host daemon range`
  : process.platform === "win32"
    ? "RemoteGitSnapshots validates WSL-native POSIX roots; the local daemon fixture cannot use a Windows temp directory"
    : false;

/** @param {() => boolean} ready */
async function waitFor(ready) {
  for (let i = 0; i < 200; i += 1) {
    if (ready()) return;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error("condition did not become ready");
}

test("real daemon snapshots git worktree into private objects, diffs and reads blobs remotely", { skip }, async () => {
  const root = mkdtempSync(join(tmpdir(), "dsh-remote-git-"));
  let nonGit;
  let transition;
  const ctx = new Context();
  /** @type {Set<import("node:child_process").ChildProcess>} */
  const children = new Set();
  try {
    mkdirSync(join(root, "src"));
    execFileSync("git", ["init", "-q"], { cwd: root });
    execFileSync("git", ["config", "user.email", "test@example.invalid"], { cwd: root });
    execFileSync("git", ["config", "user.name", "test"], { cwd: root });
    writeFileSync(join(root, "a.txt"), "one\n");
    writeFileSync(join(root, "removed.txt"), "bye\n");
    writeFileSync(join(root, "src", "base.ts"), "base\n");
    execFileSync("git", ["add", "."], { cwd: root });
    execFileSync("git", ["commit", "-qm", "base"], { cwd: root });
    const baseOid = execFileSync("git", ["rev-parse", "HEAD:a.txt"], { cwd: root, encoding: "utf8" }).trim();
    // A hostile repository config must never run a program while it is being
    // snapshotted: no fsmonitor hook, no clean filter, no hooks directory.
    const canary = join(root, "..", `${basename(root)}-pwned`);
    writeFileSync(join(root, ".gitattributes"), "*.txt filter=evil\n");
    execFileSync("git", ["config", "core.fsmonitor", `touch ${canary}-fsmonitor`], { cwd: root });
    execFileSync("git", ["config", "core.hooksPath", join(root, ".git", "evil-hooks")], { cwd: root });
    mkdirSync(join(root, ".git", "evil-hooks"));
    writeFileSync(join(root, ".git", "evil-hooks", "post-index-change"), `#!/bin/sh\ntouch ${canary}-hook\n`);
    execFileSync("chmod", ["+x", join(root, ".git", "evil-hooks", "post-index-change")]);
    execFileSync("git", ["config", "filter.evil.clean", `touch ${canary}-filter`], { cwd: root });
    execFileSync("git", ["config", "filter.evil.required", "true"], { cwd: root });

    ctx.plugin(ExecHostRegistry);
    await waitFor(() => ctx.get("execHosts") !== undefined);
    const transport = {
      /** @returns {Promise<any>} */
      async open() {
        const child = spawn(process.execPath, [daemonPath, "serve", "--stdio"], { stdio: ["pipe", "pipe", "pipe"] });
        children.add(child);
        /** @type {Buffer[]} */
        const stderr = [];
        child.stderr.on("data", (chunk) => stderr.push(chunk));
        const ended = new Promise((resolve) => {
          child.on("exit", (code, signal) => {
            children.delete(child);
            const tail = Buffer.concat(stderr).toString("utf8").trim().slice(-300);
            resolve(new Error(`real daemon exited ${signal ?? `code ${code}`}${tail.length > 0 ? `: ${tail}` : ""}`));
          });
        });
        return { input: child.stdout, output: child.stdin, security: { kind: "authenticated-transport" }, ended, close: () => { child.kill("SIGTERM"); } };
      },
    };
    ctx.execHosts.register({ handle: ctx.execHosts.handle("wsl-real"), displayName: "real" }, transport);
    const git = new RemoteGitSnapshots(ctx.execHosts, "wsl-real");
    const signal = AbortSignal.timeout(30_000);

    const before = await git.snapshot(root, signal);
    assert.match(before.tree, /^[0-9a-f]{40,64}$/u);
    assert.ok(before.objects.startsWith("/tmp/dsh-wsl-snapshot-"));
    assert.ok(existsSync(before.objects));
    assert.ok(before.gitDir.startsWith(before.scratch), "snapshots run from a private gitdir, never the repository's own");
    for (const suffix of ["fsmonitor", "filter", "hook"]) {
      assert.equal(existsSync(`${canary}-${suffix}`), false, `repository config executed ${suffix} during the snapshot`);
    }

    writeFileSync(join(root, "a.txt"), "two\n");
    writeFileSync(join(root, "new.txt"), "new\n");
    const after = await git.snapshot(root, signal);
    assert.notEqual(after.tree, before.tree);
    const diff = await git.diffTrees(root, before, after, signal);
    assert.equal(diff.truncated, false);
    assert.ok(diff.stdout.includes("a.txt"), diff.stdout);
    assert.ok(diff.stdout.includes("new.txt"), diff.stdout);
    assert.ok(!diff.stdout.includes("removed.txt"), diff.stdout);

    const blob = await git.blobText(root, before, baseOid, 1024, signal);
    assert.deepEqual(blob, { stdout: "one\n", truncated: false, size: 4 });
    const huge = await git.blobText(root, before, baseOid, 2, signal);
    assert.deepEqual(huge, { stdout: "", truncated: true, size: 4 });

    const recorder = new RemoteChangeRecorder(git);
    const baseline = await recorder.begin(root, signal);
    writeFileSync(join(root, "new.txt"), "changed new\n");
    writeFileSync(join(root, "added-in-turn.txt"), "added\n");
    const record = await recorder.finish(root, baseline, signal);
    assert.deepEqual(record.entries.map((entry) => entry.path).sort(), ["added-in-turn.txt", "new.txt"]);
    const modified = record.entries.find((entry) => entry.path === "new.txt");
    const added = record.entries.find((entry) => entry.path === "added-in-turn.txt");
    assert.ok(modified !== undefined && added !== undefined);
    const beforeLocation = await git.findBlob(root, record.before, "new.txt", signal);
    assert.equal(beforeLocation.kind, "blob");
    assert.deepEqual(await recorder.content(root, record, modified, "before", { maxBytes: 1024, signal }), {
      kind: "text", size: 4, oid: beforeLocation.kind === "blob" ? beforeLocation.oid : "", text: "new\n",
    });
    const afterModified = await recorder.content(root, record, modified, "after", { maxBytes: 1024, signal });
    assert.equal(afterModified.kind, "text");
    assert.equal(afterModified.kind === "text" ? afterModified.text : "", "changed new\n");
    assert.deepEqual(await recorder.content(root, record, added, "before", { maxBytes: 1024, signal }), { kind: "absent" });
    const afterAdded = await recorder.content(root, record, added, "after", { maxBytes: 1024, signal });
    assert.equal(afterAdded.kind === "text" ? afterAdded.text : "", "added\n");
    const modifiedDiff = await recorder.diff(root, record, modified, { maxBytes: 1024, signal });
    assert.equal(modifiedDiff.kind, "text");
    assert.equal(modifiedDiff.kind === "text" ? modifiedDiff.before : false, true);
    assert.equal(modifiedDiff.kind === "text" ? modifiedDiff.after : false, true);
    assert.deepEqual(modifiedDiff.kind === "text" ? modifiedDiff.hunks[0]?.lines : [], ["-new", "+changed new"]);
    const addedDiff = await recorder.diff(root, record, added, { maxBytes: 1024, signal });
    assert.equal(addedDiff.kind, "text");
    assert.equal(addedDiff.kind === "text" ? addedDiff.before : true, false);
    assert.equal(addedDiff.kind === "text" ? addedDiff.after : false, true);
    assert.deepEqual(addedDiff.kind === "text" ? addedDiff.hunks[0]?.lines : [], ["+added"]);
    const oversizedDiff = await recorder.diff(root, record, modified, { maxBytes: 2, signal });
    assert.deepEqual(oversizedDiff, { kind: "oversized", path: "new.txt", display: "new.txt" });
    await recorder.dispose(record, signal);
    assert.equal(existsSync(record.before.scratch), false);
    assert.equal(existsSync(record.after.scratch), false);

    // The repository's own index and objects stay untouched: worktree edits
    // remain unstaged after both snapshots.
    assert.match(execFileSync("git", ["-c", "core.fsmonitor=false", "status", "--porcelain"], { cwd: root, encoding: "utf8" }), /a\.txt/u);
    await git.disposeSnapshot(before.scratch, signal);
    await git.disposeSnapshot(after.scratch, signal);
    assert.equal(existsSync(before.scratch), false);
    assert.equal(existsSync(after.scratch), false);

    // A plain non-git folder is captured into a private bare gitdir under the
    // scratch directory. Its own filesystem must never gain a .git directory.
    nonGit = mkdtempSync(join(tmpdir(), "dsh-remote-nongit-"));
    writeFileSync(join(nonGit, "a.txt"), "one\n");
    const plainBefore = await git.snapshot(nonGit, signal);
    assert.equal(existsSync(join(nonGit, ".git")), false, "snapshot must not create .git in the user folder");
    assert.equal(plainBefore.root, nonGit);
    assert.ok(plainBefore.gitDir.startsWith(plainBefore.scratch));
    writeFileSync(join(nonGit, "a.txt"), "two\n");
    writeFileSync(join(nonGit, "b.txt"), "new\n");
    const plainAfter = await git.snapshot(nonGit, signal);
    assert.notEqual(plainAfter.tree, plainBefore.tree);
    const plainDiff = await git.diffTrees(nonGit, plainBefore, plainAfter, signal);
    assert.equal(plainDiff.truncated, false);
    assert.ok(plainDiff.stdout.includes("a.txt"), plainDiff.stdout);
    assert.ok(plainDiff.stdout.includes("b.txt"), plainDiff.stdout);
    const located = await git.findBlob(nonGit, plainBefore, "a.txt", signal);
    assert.equal(located.kind, "blob");
    assert.deepEqual(await git.blobText(nonGit, plainBefore, located.kind === "blob" ? located.oid : "", 1024, signal), { stdout: "one\n", truncated: false, size: 4 });
    assert.equal(existsSync(join(nonGit, ".git")), false, "diff and blob reads also leave the folder non-git");
    const plainRecorder = new RemoteChangeRecorder(git);
    const plainBaseline = await plainRecorder.begin(nonGit, signal);
    writeFileSync(join(nonGit, "a.txt"), "three\n");
    writeFileSync(join(nonGit, "c.txt"), "created\n");
    const plainRecord = await plainRecorder.finish(nonGit, plainBaseline, signal);
    assert.deepEqual(plainRecord.entries.map((entry) => entry.path).sort(), ["a.txt", "c.txt"]);
    const plainModified = plainRecord.entries.find((entry) => entry.path === "a.txt");
    assert.ok(plainModified !== undefined);
    const plainHunk = await plainRecorder.diff(nonGit, plainRecord, plainModified, { maxBytes: 1024, signal });
    assert.equal(plainHunk.kind, "text");
    assert.deepEqual(plainHunk.kind === "text" ? plainHunk.hunks[0]?.lines : [], ["-two", "+three"]);
    await plainRecorder.dispose(plainRecord, signal);
    assert.equal(existsSync(plainRecord.before.scratch), false);
    assert.equal(existsSync(plainRecord.after.scratch), false);
    assert.equal(existsSync(join(nonGit, ".git")), false);

    // Ignore rules and binary classification come from the same private git
    // index; ignored files are not captured and binary files stay flagged.
    writeFileSync(join(nonGit, ".gitignore"), "ignored.txt\n");
    const filteredBaseline = await plainRecorder.begin(nonGit, signal);
    writeFileSync(join(nonGit, "ignored.txt"), "must not be captured\n");
    writeFileSync(join(nonGit, "binary.bin"), Buffer.from([0, 1, 2, 255]));
    const filteredRecord = await plainRecorder.finish(nonGit, filteredBaseline, signal);
    assert.deepEqual(filteredRecord.entries.map((entry) => entry.path), ["binary.bin"]);
    assert.equal(filteredRecord.entries[0]?.binary, true);
    await plainRecorder.dispose(filteredRecord, signal);
    assert.equal(existsSync(filteredRecord.before.scratch), false);
    assert.equal(existsSync(filteredRecord.after.scratch), false);
    assert.equal(existsSync(join(nonGit, ".git")), false);
    await git.disposeSnapshot(plainBefore.scratch, signal);
    await git.disposeSnapshot(plainAfter.scratch, signal);
    assert.equal(existsSync(plainBefore.scratch), false);
    assert.equal(existsSync(plainAfter.scratch), false);

    // A workspace that becomes (or stops being) a git repository during the
    // turn must still diff: each snapshot is self-contained and no longer
    // depends on a repository object directory the turn may delete.
    transition = mkdtempSync(join(tmpdir(), "dsh-remote-transition-"));
    writeFileSync(join(transition, "a.txt"), "one\n");
    const transitionRecorder = new RemoteChangeRecorder(git);
    const nonGitBaseline = await transitionRecorder.begin(transition, signal);
    execFileSync("git", ["init", "-q"], { cwd: transition });
    execFileSync("git", ["config", "user.email", "test@example.invalid"], { cwd: transition });
    execFileSync("git", ["config", "user.name", "test"], { cwd: transition });
    writeFileSync(join(transition, "a.txt"), "two\n");
    const becameGit = await transitionRecorder.finish(transition, nonGitBaseline, signal);
    assert.deepEqual(becameGit.entries.map((entry) => entry.path), ["a.txt"]);
    await transitionRecorder.dispose(becameGit, signal);
    execFileSync("git", ["add", "."], { cwd: transition });
    execFileSync("git", ["-c", "core.fsmonitor=false", "commit", "-qm", "two"], { cwd: transition });
    writeFileSync(join(transition, "a.txt"), "three\n");
    const gitBaseline = await transitionRecorder.begin(transition, signal);
    rmSync(join(transition, ".git"), { recursive: true, force: true });
    writeFileSync(join(transition, "a.txt"), "four\n");
    const stoppedGit = await transitionRecorder.finish(transition, gitBaseline, signal);
    assert.deepEqual(stoppedGit.entries.map((entry) => entry.path), ["a.txt"]);
    const stoppedEntry = stoppedGit.entries[0];
    assert.ok(stoppedEntry !== undefined);
    const stoppedBefore = await transitionRecorder.content(transition, stoppedGit, stoppedEntry, "before", { maxBytes: 1024, signal });
    assert.equal(stoppedBefore.kind === "text" ? stoppedBefore.text : "", "three\n", "the git baseline blob survives the removed .git");
    await transitionRecorder.dispose(stoppedGit, signal);
  } finally {
    await ctx.fiber.dispose();
    for (const child of children) child.kill("SIGTERM");
    rmSync(root, { recursive: true, force: true });
    for (const suffix of ["fsmonitor", "filter", "hook"]) rmSync(`${join(root, "..", `${basename(root)}-pwned`)}-${suffix}`, { force: true });
    if (nonGit !== undefined) rmSync(nonGit, { recursive: true, force: true });
    if (transition !== undefined) rmSync(transition, { recursive: true, force: true });
  }
});

test("real daemon handles batched seeding, zero-copy alternates, special files, guardrails and orphan sweep", { skip }, async () => {
  const repo = mkdtempSync(join(tmpdir(), "dsh-remote-git-batch-"));
  const transition = mkdtempSync(join(tmpdir(), "dsh-remote-git-alt-"));
  const plain = mkdtempSync(join(tmpdir(), "dsh-remote-git-special-"));
  const socketPath = join(plain, "s.sock");
  const sweepPrefix = "dsh-wsl-snapshot-sweep-test-";
  const staleKeep = join("/tmp", `${sweepPrefix}keep-${process.pid}-${Date.now()}`);
  const staleDrop = join("/tmp", `${sweepPrefix}drop-${process.pid}-${Date.now()}`);
  const freshDir = join("/tmp", `${sweepPrefix}fresh-${process.pid}-${Date.now()}`);
  const symlinkPath = join("/tmp", `${sweepPrefix}link-${process.pid}-${Date.now()}`);
  const ctx = new Context();
  /** @type {Set<import("node:child_process").ChildProcess>} */
  const children = new Set();
  /** @type {import("node:net").Server | undefined} */
  let server;
  try {
    ctx.plugin(ExecHostRegistry);
    await waitFor(() => ctx.get("execHosts") !== undefined);
    const transport = {
      /** @returns {Promise<any>} */
      async open() {
        const child = spawn(process.execPath, [daemonPath, "serve", "--stdio"], { stdio: ["pipe", "pipe", "pipe"] });
        children.add(child);
        const ended = new Promise((resolve) => {
          child.on("exit", (code, signal) => {
            children.delete(child);
            resolve(new Error(`real daemon exited ${signal ?? `code ${code}`}`));
          });
        });
        return { input: child.stdout, output: child.stdin, security: { kind: "authenticated-transport" }, ended, close: () => { child.kill("SIGTERM"); } };
      },
    };
    ctx.execHosts.register({ handle: ctx.execHosts.handle("wsl-real-opt"), displayName: "real-opt" }, transport);
    const git = new RemoteGitSnapshots(ctx.execHosts, "wsl-real-opt");
    const signal = AbortSignal.timeout(30_000);

    // Multi-file repo: tracked-but-ignored edit, executable bit, spaces, and symlink.
    execFileSync("git", ["init", "-q"], { cwd: repo });
    execFileSync("git", ["config", "user.email", "test@example.invalid"], { cwd: repo });
    execFileSync("git", ["config", "user.name", "test"], { cwd: repo });
    writeFileSync(join(repo, ".gitignore"), "ignored-tracked.txt\n");
    writeFileSync(join(repo, "file with spaces.sh"), "#!/bin/sh\necho hi\n");
    execFileSync("chmod", ["+x", join(repo, "file with spaces.sh")]);
    writeFileSync(join(repo, "ignored-tracked.txt"), "before\n");
    symlinkSync("file with spaces.sh", join(repo, "link.sh"));
    execFileSync("git", ["add", "-f", ".gitignore", "file with spaces.sh", "ignored-tracked.txt", "link.sh"], { cwd: repo });
    execFileSync("git", ["commit", "-qm", "seed"], { cwd: repo });

    const before = await git.snapshot(repo, signal);
    const packDir = join(before.objects, "pack");
    const packs = existsSync(packDir) ? readdirSync(packDir).filter((name) => name.endsWith(".pack")) : [];
    assert.deepEqual(packs, [], "snapshot must not repack repository objects into /tmp");
    assert.deepEqual(await git.findBlob(repo, before, "link.sh", signal), { kind: "other" });

    writeFileSync(join(repo, "ignored-tracked.txt"), "after\n");
    const after = await git.snapshot(repo, signal);
    const diff = await git.diffTrees(repo, before, after, signal);
    assert.ok(diff.stdout.includes("ignored-tracked.txt"), diff.stdout);
    await git.disposeSnapshot(before.scratch, signal);
    await git.disposeSnapshot(after.scratch, signal);

    // non-git -> git + commit transition resolves via recursive alternates without repack.
    writeFileSync(join(transition, "a.txt"), "one\n");
    const recorder = new RemoteChangeRecorder(git);
    const nonGitBefore = await recorder.begin(transition, signal);
    execFileSync("git", ["init", "-q"], { cwd: transition });
    execFileSync("git", ["config", "user.email", "test@example.invalid"], { cwd: transition });
    execFileSync("git", ["config", "user.name", "test"], { cwd: transition });
    writeFileSync(join(transition, "a.txt"), "two\n");
    writeFileSync(join(transition, "committed.txt"), "from-repo-objects\n");
    execFileSync("git", ["add", "."], { cwd: transition });
    execFileSync("git", ["commit", "-qm", "commit"], { cwd: transition });
    const becameGit = await recorder.finish(transition, nonGitBefore, signal);
    assert.deepEqual(becameGit.entries.map((entry) => entry.path).sort(), ["a.txt", "committed.txt"]);
    const committedEntry = becameGit.entries.find((entry) => entry.path === "committed.txt");
    assert.ok(committedEntry !== undefined);
    const committedAfter = await recorder.content(transition, becameGit, committedEntry, "after", { maxBytes: 1024, signal });
    assert.equal(committedAfter.kind === "text" ? committedAfter.text : "", "from-repo-objects\n");
    await recorder.dispose(becameGit, signal);

    // Non-git special files (FIFO, Unix socket, dangling symlink) do not hang snapshot().
    writeFileSync(join(plain, "a.txt"), "12345678901234567890");
    writeFileSync(join(plain, "b.txt"), "ok\n");
    execFileSync("mkfifo", [join(plain, "pipe.fifo")]);
    symlinkSync("/nonexistent/dangling-target", join(plain, "dangling.link"));
    await new Promise((resolve) => {
      server = createServer();
      server.once("error", () => { server = undefined; resolve(undefined); });
      server.listen(socketPath, () => resolve(undefined));
    });
    const specialSnap = await git.snapshot(plain, signal);
    assert.deepEqual(await git.findBlob(plain, specialSnap, "dangling.link", signal), { kind: "other" });
    await git.disposeSnapshot(specialSnap.scratch, signal);

    // Non-git guardrails reject oversized file counts and byte totals and clean up scratch.
    const beforeScratch = new Set(readdirSync("/tmp").filter((name) => name.startsWith("dsh-wsl-snapshot-")));
    const fileCapped = new RemoteGitSnapshots(ctx.execHosts, "wsl-real-opt", { maxNonGitFiles: 2 });
    await assert.rejects(() => fileCapped.snapshot(plain, signal), /unignored files \(limit 2\)/u);
    const byteCapped = new RemoteGitSnapshots(ctx.execHosts, "wsl-real-opt", { maxNonGitBytes: 10 });
    await assert.rejects(() => byteCapped.snapshot(plain, signal), /exceeds 10 bytes of unignored files/u);
    const afterScratch = readdirSync("/tmp").filter((name) => name.startsWith("dsh-wsl-snapshot-") && !beforeScratch.has(name));
    assert.deepEqual(afterScratch, [], "guardrail rejections must clean up scratch directories");

    // Real-daemon orphan sweep removes only stale unkept directories.
    mkdirSync(staleKeep);
    mkdirSync(staleDrop);
    mkdirSync(freshDir);
    symlinkSync(freshDir, symlinkPath);
    const oldTime = new Date(Date.now() - 10 * 60 * 1000);
    utimesSync(staleKeep, oldTime, oldTime);
    utimesSync(staleDrop, oldTime, oldTime);
    const swept = await git.sweepOrphans({ maxAgeMs: 60_000, keep: [staleKeep] }, signal);
    assert.ok(swept.removed >= 1);
    assert.equal(existsSync(staleDrop), false, "stale unkept directory is removed");
    assert.equal(existsSync(staleKeep), true, "kept directory survives sweep");
    assert.equal(existsSync(freshDir), true, "fresh directory survives sweep");
    assert.equal(existsSync(symlinkPath), true, "symlink survives sweep");
  } finally {
    server?.close();
    await ctx.fiber.dispose();
    for (const child of children) child.kill("SIGTERM");
    rmSync(repo, { recursive: true, force: true });
    rmSync(transition, { recursive: true, force: true });
    rmSync(plain, { recursive: true, force: true });
    for (const target of [staleKeep, staleDrop, freshDir, symlinkPath]) {
      rmSync(target, { recursive: true, force: true });
    }
  }
});
