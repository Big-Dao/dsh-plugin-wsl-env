/**
 * In-process branch tests for the remote git snapshot/diff primitives using a
 * fake execution-host registry. The real daemon round-trips live in
 * test/remote-git-daemon.test.mjs; this file exercises the failure and
 * validation edges the daemon cannot script.
 *
 *   node --test test/remote-git-unit.test.mjs
 */
import assert from "node:assert/strict";
import test from "node:test";
import { RemoteGitSnapshots } from "../lib/remote-git.js";

const SIGNAL = new AbortController().signal;
const SCRATCH = "/tmp/dsh-wsl-snapshot-abc123";
const TREE = "a".repeat(40);
const OID = "b".repeat(40);
const ROOT = "/home/u/project";

/** @param {string} stdout @param {number} exitCode @param {string} stderr */
const ok = (stdout = "", exitCode = 0, stderr = "") => ({
  exitCode, signal: null, stdout, stderr, stdoutTruncated: false, stderrTruncated: false,
});

/**
 * Build a registry whose defined runners execute the captured handler in this
 * process, with a scripted `env.exec`. Overrides match by substring of argv.
 * @param {Record<string, any>} overrides
 * @param {string[]} [argvs]
 */
function makeGit(overrides = {}, argvs = []) {
  const exec = async (/** @type {string[]} */ argv) => {
    const cmd = argv.join(" ");
    argvs.push(cmd);
    for (const [needle, reply] of Object.entries(overrides)) {
      if (cmd.includes(needle)) {
        const value = typeof reply === "function" ? reply(argv) : reply;
        if (value instanceof Error) throw value;
        return value;
      }
    }
    if (cmd.startsWith("mktemp")) return ok(`${SCRATCH}\n`);
    if (cmd.startsWith("mkdir")) return ok();
    if (cmd.includes("git rev-parse")) return ok(`${ROOT}\n${ROOT}/.git\n${ROOT}/.git/objects\n`);
    if (cmd.startsWith("cp ")) return ok();
    if (cmd.includes("git rm")) return ok();
    if (cmd.includes("git add") || cmd.includes("add --all --ignore-errors")) return ok();
    if (cmd.includes("git write-tree") || cmd.includes("write-tree")) return ok(`${TREE}\n`);
    if (cmd.startsWith("rm -rf")) return ok();
    throw new Error(`unexpected command: ${cmd}`);
  };
  /** @type {Array<{ fn: Function, options: any }>} */
  const defined = [];
  const registry = {
    /** @param {string} name */
    handle(name) { return { name }; },
    /**
     * @param {Function} fn
     * @param {any} options
     */
    define(fn, options) {
      defined.push({ fn, options });
      return async (/** @type {string} */ _handle, /** @type {any} */ args) => {
        const result = await fn(args, { signal: SIGNAL, exec });
        return options.result.parse(result);
      };
    },
  };
  return { git: new RemoteGitSnapshots(/** @type {any} */ (registry), "wsl-test"), defined, argvs };
}

test("snapshot returns private locations for git, non-git and absolute object paths", async () => {
  /** @type {string[]} */
  const argvs = [];
  const repo = makeGit({
    "git rev-parse": ok(`${ROOT}\n${ROOT}/.git\n.git/objects\n`),
    "cp ": ok("", 1, "cp: cannot stat '.git/index': No such file or directory"),
    "git add": ok("", 1, "warning: something"),
  }, argvs);
  const snapshot = await repo.git.snapshot(ROOT, SIGNAL);
  assert.deepEqual(snapshot, {
    root: ROOT, gitDir: `${ROOT}/.git`, objects: `${SCRATCH}/objects`, scratch: SCRATCH, tree: TREE,
  });
  assert.ok(argvs.some((argv) => argv.startsWith("cp ")), "the private index copy was attempted");
  assert.ok(argvs.some((argv) => argv.includes("git add")), "git add tolerated exit code 1");

  const absolute = makeGit({
    "git rev-parse": ok(`${ROOT}\n${ROOT}/.git\n${ROOT}/.git/objects\n`),
  });
  const absoluteSnapshot = await absolute.git.snapshot(ROOT, SIGNAL);
  assert.equal(absoluteSnapshot.objects, `${SCRATCH}/objects`);
  assert.ok(absolute.defined.length === 5);

  const nonGit = makeGit({
    "git rev-parse": ok("", 1, "fatal: not a git repository"),
    "git init": ok(),
    "git add": ok(),
  });
  const plain = await nonGit.git.snapshot("/home/u/plain", SIGNAL);
  assert.equal(plain.root, "/home/u/plain");
  assert.equal(plain.gitDir, `${SCRATCH}/gitdir`);
  assert.equal(plain.objects, `${SCRATCH}/gitdir/objects`);
  assert.equal(plain.tree, TREE);
});

test("snapshot reports each setup failure and preserves the original error when cleanup also fails", async () => {
  /** @type {Array<[string, Record<string, any>, RegExp]>} */
  const failures = [
    ["mktemp", { "mktemp": ok("", 1, "mktemp failed") }, /mktemp failed/u],
    ["mkdir", { "mkdir -p": ok("", 1, "mkdir failed") }, /mkdir failed/u],
    ["init", { "git rev-parse": ok("", 1, "fatal"), "git init": ok("", 1, "init failed") }, /initializing private gitdir failed/u],
    ["empty root", { "git rev-parse": ok(`\n${ROOT}/.git\n${ROOT}/.git/objects\n`) }, /unexpected path/u],
    ["relative gitDir", { "git rev-parse": ok(`${ROOT}\nrelative/.git\n${ROOT}/.git/objects\n`) }, /unexpected path/u],
    ["empty objects", { "git rev-parse": ok(`${ROOT}\n${ROOT}/.git\n\n`) }, /unexpected path/u],
    ["copy", { "cp ": ok("", 1, "permission denied") }, /copying the repository index failed/u],
    ["clear", { "git rm": ok("", 1, "clear failed") }, /clearing the private index failed/u],
    ["add", { "git add": ok("", 2, "add failed") }, /git add failed/u],
    ["write-tree", { "git write-tree": ok("", 1, "write-tree failed") }, /git write-tree failed/u],
    ["bad tree", { "git write-tree": ok("not-a-tree\n") }, /no tree id/u],
  ];
  for (const [name, overrides, pattern] of failures) {
    const { git } = makeGit(/** @type {any} */ (overrides));
    await assert.rejects(() => git.snapshot(ROOT, SIGNAL), pattern, name);
  }
  const cleanupFails = makeGit({
    "git write-tree": ok("not-a-tree\n"),
    "rm -rf": new Error("cleanup unavailable"),
  });
  await assert.rejects(() => cleanupFails.git.snapshot(ROOT, SIGNAL), /no tree id/u, "the original error wins");
});

test("diffTrees validates private object roots, forwards private GIT_DIR and reports failures", async () => {
  const before = { root: ROOT, gitDir: "", objects: `${SCRATCH}/objects`, scratch: SCRATCH, tree: TREE };
  const after = { ...before, tree: "c".repeat(40) };
  const invalidBefore = makeGit();
  await assert.rejects(() => invalidBefore.git.diffTrees(ROOT, { ...before, objects: "/tmp/elsewhere" }, after, SIGNAL), /must be private/u);
  const invalidAfter = makeGit();
  await assert.rejects(() => invalidAfter.git.diffTrees(ROOT, before, { ...after, objects: "/tmp/elsewhere" }, SIGNAL), /must be private/u);

  /** @type {string[]} */
  const argvs = [];
  const normal = makeGit({ "git diff-tree": ok("1\t0\ta.ts\0", 0) }, argvs);
  const result = await normal.git.diffTrees(ROOT, before, after, SIGNAL);
  assert.deepEqual(result, { stdout: "1\t0\ta.ts\0", truncated: false });
  assert.ok(argvs.some((argv) => argv.includes("GIT_ALTERNATE_OBJECT_DIRECTORIES") && !argv.includes("GIT_DIR=")));

  /** @type {string[]} */
  const privateArgvs = [];
  const privateBefore = { ...before, objects: `${SCRATCH}/gitdir/objects` };
  const privateResult = makeGit({ "git diff-tree": ok("", 0) }, privateArgvs);
  await privateResult.git.diffTrees(ROOT, privateBefore, { ...after, objects: `${SCRATCH}/gitdir/objects` }, SIGNAL);
  assert.ok(privateArgvs.some((argv) => argv.includes(`GIT_DIR=${SCRATCH}/gitdir`)));

  const failing = makeGit({ "git diff-tree": ok("", 1, "diff failed") });
  await assert.rejects(() => failing.git.diffTrees(ROOT, before, after, SIGNAL), /git diff-tree failed/u);
});

test("blobText validates ids and objects, caps size and reports git failures", async () => {
  const snapshot = { root: ROOT, gitDir: "", objects: `${SCRATCH}/objects`, scratch: SCRATCH, tree: TREE };
  const invalidId = makeGit();
  await assert.rejects(() => invalidId.git.blobText(ROOT, snapshot, "not-an-oid", 10, SIGNAL), /invalid blob id/u);
  const invalidObjects = makeGit();
  await assert.rejects(() => invalidObjects.git.blobText(ROOT, { ...snapshot, objects: "C:\\temp" }, OID, 10, SIGNAL), /object directory must be/u);

  const sizeFailed = makeGit({ "git cat-file -s": ok("", 1, "missing") });
  await assert.rejects(() => sizeFailed.git.blobText(ROOT, snapshot, OID, 10, SIGNAL), /cat-file -s failed/u);
  for (const raw of ["not-a-number\n", "-1\n"]) {
    const badSize = makeGit({ "git cat-file -s": ok(raw) });
    await assert.rejects(() => badSize.git.blobText(ROOT, snapshot, OID, 10, SIGNAL), /no usable blob size/u, raw.trim());
  }

  /** @type {string[]} */
  const oversizedArgvs = [];
  const oversized = makeGit({ "git cat-file -s": ok("42\n") }, oversizedArgvs);
  assert.deepEqual(await oversized.git.blobText(ROOT, snapshot, OID, 10, SIGNAL), { stdout: "", truncated: true, size: 42 });
  assert.ok(!oversizedArgvs.some((argv) => argv.includes("git cat-file blob")));

  const blobFailed = makeGit({ "git cat-file -s": ok("4\n"), "git cat-file blob": ok("", 1, "blob failed") });
  await assert.rejects(() => blobFailed.git.blobText(ROOT, snapshot, OID, 10, SIGNAL), /cat-file blob failed/u);

  /** @type {string[]} */
  const normalArgvs = [];
  const normal = makeGit({ "git cat-file -s": ok("5\n"), "git cat-file blob": ok("hello", 0) }, normalArgvs);
  assert.deepEqual(await normal.git.blobText(ROOT, snapshot, OID, 10, SIGNAL), { stdout: "hello", truncated: false, size: 5 });
  assert.ok(!normalArgvs.some((argv) => argv.includes("GIT_DIR=")));

  /** @type {string[]} */
  const privateArgvs = [];
  const privateGit = makeGit({ "git cat-file -s": ok("5\n"), "git cat-file blob": ok("hello") }, privateArgvs);
  await privateGit.git.blobText(ROOT, { ...snapshot, objects: `${SCRATCH}/gitdir/objects` }, OID, 10, SIGNAL);
  assert.ok(privateArgvs.some((argv) => argv.includes(`GIT_DIR=${SCRATCH}/gitdir`)));
  assert.ok(privateArgvs.some((argv) => argv.includes("GIT_ALTERNATE_OBJECT_DIRECTORIES")));
});

test("findBlob rejects unsafe paths and classifies absent, malformed, other and blob entries", async () => {
  const snapshot = { root: ROOT, gitDir: "", objects: `${SCRATCH}/objects`, scratch: SCRATCH, tree: TREE };
  for (const bad of [null, "", "a\0b", "/absolute", "a/../b"]) {
    const { git } = makeGit();
    await assert.rejects(() => git.findBlob(ROOT, snapshot, /** @type {any} */ (bad), SIGNAL), /relative and NUL/u, String(bad));
  }
  const invalidObjects = makeGit();
  await assert.rejects(() => invalidObjects.git.findBlob(ROOT, { ...snapshot, objects: "/tmp/nope" }, "a.txt", SIGNAL), /object directory must be/u);

  const listFailed = makeGit({ "git ls-tree": ok("", 1, "ls-tree failed") });
  await assert.rejects(() => listFailed.git.findBlob(ROOT, snapshot, "a.txt", SIGNAL), /git ls-tree failed/u);

  const absent = makeGit({ "git ls-tree": ok("") });
  assert.deepEqual(await absent.git.findBlob(ROOT, snapshot, "a.txt", SIGNAL), { kind: "absent" });

  const malformed = makeGit({ "git ls-tree": ok("garbage\0") });
  await assert.rejects(() => malformed.git.findBlob(ROOT, snapshot, "a.txt", SIGNAL), /malformed entry/u);

  const tree = makeGit({ "git ls-tree": ok(`040000 tree ${OID} -\tfoo\0`) });
  assert.deepEqual(await tree.git.findBlob(ROOT, snapshot, "foo", SIGNAL), { kind: "other" });

  const symlink = makeGit({ "git ls-tree": ok(`120000 blob ${OID} -\tlink\0`) });
  assert.deepEqual(await symlink.git.findBlob(ROOT, snapshot, "link", SIGNAL), { kind: "other" });

  const huge = makeGit({ "git ls-tree": ok(`100644 blob ${OID} 999999999999999999999999\tfoo\0`) });
  await assert.rejects(() => huge.git.findBlob(ROOT, snapshot, "foo", SIGNAL), /no usable blob size/u);

  /** @type {string[]} */
  const normalArgvs = [];
  const found = makeGit({ "git ls-tree": ok(`100644 blob ${OID} 12\tfoo\0`) }, normalArgvs);
  assert.deepEqual(await found.git.findBlob(ROOT, snapshot, "foo", SIGNAL), { kind: "blob", oid: OID, size: 12 });
  assert.ok(!normalArgvs.some((argv) => argv.includes("GIT_DIR=")));

  /** @type {string[]} */
  const privateArgvs = [];
  const privateGit = makeGit({ "git ls-tree": ok("") }, privateArgvs);
  assert.deepEqual(await privateGit.git.findBlob(ROOT, { ...snapshot, objects: `${SCRATCH}/gitdir/objects` }, "foo", SIGNAL), { kind: "absent" });
  assert.ok(privateArgvs.some((argv) => argv.includes(`GIT_DIR=${SCRATCH}/gitdir`)));
  assert.ok(privateArgvs.some((argv) => argv.includes("git ls-tree")));
});

test("disposeSnapshot refuses unsafe scratch paths and reports rm failures", async () => {
  for (const scratch of ["/tmp/not-private", "/tmp/dsh-wsl-snapshot-a..b"]) {
    const { git } = makeGit();
    await assert.rejects(() => git.disposeSnapshot(scratch, SIGNAL), /refusing a path/u, scratch);
  }
  const failing = makeGit({ "rm -rf": ok("", 1, "rm failed") });
  await assert.rejects(() => failing.git.disposeSnapshot(SCRATCH, SIGNAL), /remote git cleanup failed/u);

  /** @type {string[]} */
  const argvs = [];
  const success = makeGit({}, argvs);
  assert.deepEqual(await success.git.disposeSnapshot(SCRATCH, SIGNAL), { removed: true });
  assert.ok(argvs.some((argv) => argv.startsWith("rm -rf /tmp/dsh-wsl-snapshot-")));
});

test("snapshot rejects an unusable workspaceRoot before calling the execution host", async () => {
  /** @type {string[]} */
  const argvs = [];
  const { git } = makeGit({}, argvs);
  await assert.rejects(() => git.snapshot("", SIGNAL));
  assert.deepEqual(argvs, []);
});
