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
 * process, with a scripted `env.exec` and a fake `env.fs`. Overrides match by
 * substring of argv; `fsOverrides` replaces pieces of the default fs fake
 * (which reports every path as missing and swallows writes).
 * @param {Record<string, any>} overrides
 * @param {string[]} [argvs]
 * @param {{ lstat?: Function, mkdir?: Function, writeFile?: Function, readFile?: Function, readdir?: Function, rm?: Function }} [fsOverrides]
 * @param {Array<{ cmd: string, input?: string }>} [calls]
 */
function makeGit(overrides = {}, argvs = [], fsOverrides = {}, calls = []) {
  const exec = async (/** @type {string[]} */ argv, /** @type {{ cwd?: string, input?: string }} */ options) => {
    const cmd = argv.join(" ");
    argvs.push(cmd);
    calls.push({ cmd, input: options?.input });
    for (const [needle, reply] of Object.entries(overrides)) {
      if (cmd.includes(needle)) {
        const value = typeof reply === "function" ? reply(argv, options) : reply;
        if (value instanceof Error) throw value;
        return value;
      }
    }
    if (cmd.startsWith("mktemp")) return ok(`${SCRATCH}\n`);
    if (cmd.includes("rev-parse")) return ok(`${ROOT}\n${ROOT}/.git\n${ROOT}/.git/objects\n`);
    if (cmd.includes("init --bare")) return ok();
    // The real `git config --null --list` prints `key\nvalue\0` per entry.
    if (cmd.includes("config --local --null --list")) return ok("core.filemode\ntrue\0");
    if (cmd.includes("config --file")) return ok();
    if (cmd.includes("ls-files --stage")) return ok("100644 1111111111111111111111111111111111111111 0\ttracked-ignored.txt\0");
    if (cmd.includes("ls-files --others")) return ok("a.txt\0");
    if (cmd.includes("update-index -z --index-info")) return ok();
    if (cmd.includes("add --all")) return ok();
    if (cmd.includes("write-tree")) return ok(`${TREE}\n`);
    if (cmd.includes("diff-tree")) return ok("");
    if (cmd.includes("cat-file -s")) return ok("0\n");
    if (cmd.includes("cat-file blob")) return ok("");
    if (cmd.includes("ls-tree")) return ok("");
    if (cmd.startsWith("rm -rf")) return ok();
    throw new Error(`unexpected command: ${cmd}`);
  };
  const fs = {
    /** @param {string} path */
    async lstat(path) { throw Object.assign(new Error(`ENOENT: ${path}`), { code: "ENOENT" }); },
    /** @param {string} path @param {any} _options */
    async mkdir(path, _options) {},
    /** @param {string} path @param {any} _content @param {any} _encoding */
    async writeFile(path, _content, _encoding) {},
    /** @param {string} path */
    async readFile(path) { return Buffer.from(""); },
    ...fsOverrides,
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
        const result = await fn(args, { signal: SIGNAL, exec, fs });
        return options.result.parse(result);
      };
    },
  };
  const env = { signal: SIGNAL, exec, fs };
  return {
    git: new RemoteGitSnapshots(/** @type {any} */ (registry), "wsl-test"),
    defined,
    argvs,
    /** @param {number} index @param {any} args */
    run: (index, args) => {
      const entry = defined[index];
      if (entry === undefined) throw new Error("no runner defined at that index");
      return entry.fn(args, env);
    },
  };
}

test("snapshot returns private locations for git, non-git and absolute object paths", async () => {
  /** @type {string[]} */
  const argvs = [];
  /** @type {Array<{ cmd: string, input?: string }>} */
  const calls = [];
  const repo = makeGit({
    "rev-parse": ok(`${ROOT}\n${ROOT}/.git\n.git/objects\n`),
    "cp ": ok("", 1, "cp: cannot stat '.git/index': No such file or directory"),
    "add --all": ok("", 1, "warning: something"),
  }, argvs, {}, calls);
  const snapshot = await repo.git.snapshot(ROOT, SIGNAL);
  assert.deepEqual(snapshot, {
    root: ROOT, gitDir: `${SCRATCH}/gitdir`, objects: `${SCRATCH}/gitdir/objects`, scratch: SCRATCH, tree: TREE,
  });
  assert.ok(!argvs.some((argv) => argv.includes("git rm")), "the repository index is never copied or cleared");
  assert.ok(!argvs.some((argv) => argv.includes("repack")), "snapshots keep alternates instead of repacking every turn");
  assert.ok(argvs.some((argv) => argv.includes("add --all")), "git add tolerated exit code 1");
  assert.ok(argvs.some((argv) => argv.includes("ls-files --stage")), "tracked repository entries are read before private add");
  const seedCalls = calls.filter((call) => call.cmd.includes("update-index -z --index-info"));
  assert.equal(seedCalls.length, 1, "tracked-but-ignored entries are seeded in one batched update-index call");
  assert.equal(seedCalls[0]?.input, "100644 1111111111111111111111111111111111111111\ttracked-ignored.txt\0");

  const absolute = makeGit({
    "rev-parse": ok(`${ROOT}\n${ROOT}/.git\n${ROOT}/.git/objects\n`),
  });
  const absoluteSnapshot = await absolute.git.snapshot(ROOT, SIGNAL);
  assert.equal(absoluteSnapshot.objects, `${SCRATCH}/gitdir/objects`);
  assert.equal(absolute.defined.length, 6);

  const nonGit = makeGit({
    "rev-parse": ok("", 1, "fatal: not a git repository"),
    "init --bare": ok(),
    "add --all": ok(),
  });
  const plain = await nonGit.git.snapshot("/home/u/plain", SIGNAL);
  assert.equal(plain.root, "/home/u/plain");
  assert.equal(plain.gitDir, `${SCRATCH}/gitdir`);
  assert.equal(plain.objects, `${SCRATCH}/gitdir/objects`);
  assert.equal(plain.tree, TREE);
});

const HARDENED = ["GIT_CONFIG_NOSYSTEM=1", "GIT_CONFIG_GLOBAL=/dev/null", "core.fsmonitor=false", "core.hooksPath=/dev/null"];

test("every git call disables system, global and executable repository config", async () => {
  /** @type {string[]} */
  const argvs = [];
  const hostile = [
    "core.repositoryformatversion\n0", "core.filemode\ntrue", "core.fsmonitor\ntouch /tmp/pwned-fsmonitor",
    "filter.evil.clean\ntouch /tmp/pwned-filter", "filter.evil.required\ntrue", "core.hooksPath\n/tmp/evil-hooks",
    "diff.evil.textconv\ntouch /tmp/pwned-textconv", "core.sshCommand\ntouch /tmp/pwned-ssh", "core.autocrlf\ninput",
  ].join("\0") + "\0";
  const repo = makeGit({ "config --local --null --list": ok(hostile) }, argvs);
  const before = await repo.git.snapshot(ROOT, SIGNAL);
  const after = await repo.git.snapshot(ROOT, SIGNAL);
  await repo.git.diffTrees(ROOT, before, after, SIGNAL);
  await repo.git.blobText(ROOT, before, OID, 10, SIGNAL);
  await repo.git.findBlob(ROOT, before, "a.txt", SIGNAL);
  const gitCalls = argvs.filter((argv) => /(^| )git /u.test(argv));
  assert.ok(gitCalls.length >= 8, "every git invocation was captured");
  for (const argv of gitCalls) {
    for (const flag of HARDENED) assert.ok(argv.includes(flag), `${argv} carries ${flag}`);
    assert.ok(!argv.includes("/tmp/pwned"), `no executable setting reaches a git argv: ${argv}`);
  }
  // Only the inert core.* basics are copied into the private gitdir, verbatim,
  // with `--` separating key from value — once per snapshot (two snapshots ran).
  const writes = argvs.filter((argv) => argv.includes("config --file"));
  assert.deepEqual(writes.map((argv) => argv.slice(argv.indexOf("config --file")).split(" ").slice(4, 6)), [["core.filemode", "true"], ["core.autocrlf", "input"], ["core.filemode", "true"], ["core.autocrlf", "input"]]);
  assert.equal(before.gitDir, `${SCRATCH}/gitdir`);
  for (const argv of argvs.filter((argv) => argv.includes("add --all") || argv.includes("write-tree") || argv.includes("diff-tree") || argv.includes("cat-file") || argv.includes("ls-tree"))) {
    assert.ok(argv.includes(`GIT_DIR=${SCRATCH}/gitdir`), `snapshot work and reads run from the private gitdir: ${argv}`);
    assert.ok(argv.includes("--work-tree") || !argv.includes("add --all"), "the work tree is explicit");
  }
  // Non-git folders take the same hardened path.
  const plain = makeGit({ "rev-parse": ok("", 1, "fatal: not a git repository") }, argvs);
  await plain.git.snapshot("/home/u/plain", SIGNAL);
  for (const argv of argvs.filter((argv) => /(^| )git /u.test(argv))) {
    for (const flag of HARDENED) assert.ok(argv.includes(flag), argv);
    assert.ok(!argv.includes("--git-dir="), "no --git-dir argument: the private gitdir rides GIT_DIR");
  }
});

test("the repository's objects join the snapshot only through the private alternates file", async () => {
  /** @type {string[]} */
  const argvs = [];
  /** @type {string[]} */
  const writes = [];
  const repo = makeGit({ "rev-parse": ok(`${ROOT}\n${ROOT}/.git\n${ROOT}/.git/objects\n`) }, argvs, {
    /** @param {string} path @param {string} content */
    async writeFile(path, content) { writes.push(`${path}:${String(content)}`); },
  });
  await repo.git.snapshot(ROOT, SIGNAL);
  assert.deepEqual(writes, [`${SCRATCH}/gitdir/objects/info/alternates:${ROOT}/.git/objects\n`]);
  assert.ok(!argvs.some((argv) => argv.includes("GIT_ALTERNATE_OBJECT_DIRECTORIES") && argv.includes("add --all")), "the snapshot does not ride an environment alternates override");

  const failing = makeGit({}, [], {
    /** @param {string} path @param {string} content */
    async writeFile(path, content) { throw new Error(`alternates unwritable: ${path} ${String(content)}`); },
  });
  await assert.rejects(() => failing.git.snapshot(ROOT, SIGNAL), /alternates unwritable/u);

  const symlinked = makeGit({}, [], {
    /** @param {string} path */
    async lstat(path) {
      if (String(path).endsWith("/alternates")) return { isFile: () => false, isSymbolicLink: () => true };
      throw Object.assign(new Error(`ENOENT: ${path}`), { code: "ENOENT" });
    },
  });
  await assert.rejects(() => symlinked.git.snapshot(ROOT, SIGNAL), /not a regular file/u);

  const newline = makeGit({ "rev-parse": ok(`${ROOT}\n${ROOT}/.git\n${ROOT}/.git/obj\nects\n`) });
  await assert.rejects(() => newline.git.snapshot(ROOT, SIGNAL), /unexpected path/u, "a newline inside a rev-parse path is refused");
});

test("snapshot reports each setup failure and preserves the original error when cleanup also fails", async () => {
  /** @type {Array<[string, Record<string, any>, RegExp]>} */
  const failures = [
    ["mktemp", { "mktemp": ok("", 1, "mktemp failed") }, /mktemp failed/u],
    ["init", { "rev-parse": ok("", 1, "fatal"), "init --bare": ok("", 1, "init failed") }, /initializing private gitdir failed/u],
    ["empty root", { "rev-parse": ok(`\n${ROOT}/.git\n${ROOT}/.git/objects\n`) }, /unexpected path/u],
    ["relative gitDir", { "rev-parse": ok(`${ROOT}\nrelative/.git\n${ROOT}/.git/objects\n`) }, /unexpected path/u],
    ["empty objects", { "rev-parse": ok(`${ROOT}\n${ROOT}/.git\n\n`) }, /unexpected path/u],
    ["config", { "config --local --null --list": ok("", 1, "config unreadable") }, /reading the repository config failed/u],
    ["private config", { "config --file": ok("", 1, "write failed") }, /writing the private gitdir config failed/u],
    ["add", { "add --all": ok("", 2, "add failed") }, /git add failed/u],
    ["write-tree", { "write-tree": ok("", 1, "write-tree failed") }, /git write-tree failed/u],
    ["bad tree", { "write-tree": ok("not-a-tree\n") }, /no tree id/u],
  ];
  for (const [name, overrides, pattern] of failures) {
    const { git } = makeGit(/** @type {any} */ (overrides));
    await assert.rejects(() => git.snapshot(ROOT, SIGNAL), pattern, name);
  }
  const cleanupFails = makeGit({
    "write-tree": ok("not-a-tree\n"),
    "rm -rf": new Error("cleanup unavailable"),
  });
  await assert.rejects(() => cleanupFails.git.snapshot(ROOT, SIGNAL), /no tree id/u, "the original error wins");
});

test("diffTrees validates private object roots, forwards private GIT_DIR and reports failures", async () => {
  const before = { root: ROOT, gitDir: `${SCRATCH}/gitdir`, objects: `${SCRATCH}/objects`, scratch: SCRATCH, tree: TREE };
  const after = { ...before, tree: "c".repeat(40) };
  const invalidBefore = makeGit();
  await assert.rejects(() => invalidBefore.git.diffTrees(ROOT, { ...before, objects: "/tmp/elsewhere" }, after, SIGNAL), /must be private/u);
  const invalidAfter = makeGit();
  await assert.rejects(() => invalidAfter.git.diffTrees(ROOT, before, { ...after, objects: "/tmp/elsewhere" }, SIGNAL), /must be private/u);

  /** @type {string[]} */
  const argvs = [];
  const normal = makeGit({ "diff-tree": ok("1\t0\ta.ts\0", 0) }, argvs);
  const result = await normal.git.diffTrees(ROOT, before, after, SIGNAL);
  assert.deepEqual(result, { stdout: "1\t0\ta.ts\0", truncated: false });
  assert.ok(argvs.some((argv) => argv.includes("GIT_ALTERNATE_OBJECT_DIRECTORIES") && argv.includes(`GIT_DIR=${SCRATCH}/gitdir`)), "reads run from the private sanitized gitdir");
  const foreignGitDir = makeGit();
  await assert.rejects(() => foreignGitDir.git.diffTrees(ROOT, { ...before, gitDir: `${ROOT}/.git` }, after, SIGNAL), /must be a private/u);

  const failing = makeGit({ "diff-tree": ok("", 1, "diff failed") });
  await assert.rejects(() => failing.git.diffTrees(ROOT, before, after, SIGNAL), /git diff-tree failed/u);
});

test("blobText validates ids and objects, caps size and reports git failures", async () => {
  const snapshot = { root: ROOT, gitDir: `${SCRATCH}/gitdir`, objects: `${SCRATCH}/objects`, scratch: SCRATCH, tree: TREE };
  const invalidId = makeGit();
  await assert.rejects(() => invalidId.git.blobText(ROOT, snapshot, "not-an-oid", 10, SIGNAL), /invalid blob id/u);
  const invalidObjects = makeGit();
  await assert.rejects(() => invalidObjects.git.blobText(ROOT, { ...snapshot, objects: "C:\\temp" }, OID, 10, SIGNAL), /object directory must be/u);

  const sizeFailed = makeGit({ "cat-file -s": ok("", 1, "missing") });
  await assert.rejects(() => sizeFailed.git.blobText(ROOT, snapshot, OID, 10, SIGNAL), /cat-file -s failed/u);
  for (const raw of ["not-a-number\n", "-1\n"]) {
    const badSize = makeGit({ "cat-file -s": ok(raw) });
    await assert.rejects(() => badSize.git.blobText(ROOT, snapshot, OID, 10, SIGNAL), /no usable blob size/u, raw.trim());
  }

  /** @type {string[]} */
  const oversizedArgvs = [];
  const oversized = makeGit({ "cat-file -s": ok("42\n") }, oversizedArgvs);
  assert.deepEqual(await oversized.git.blobText(ROOT, snapshot, OID, 10, SIGNAL), { stdout: "", truncated: true, size: 42 });
  assert.ok(!oversizedArgvs.some((argv) => argv.includes("cat-file blob")));

  const blobFailed = makeGit({ "cat-file -s": ok("4\n"), "cat-file blob": ok("", 1, "blob failed") });
  await assert.rejects(() => blobFailed.git.blobText(ROOT, snapshot, OID, 10, SIGNAL), /cat-file blob failed/u);

  /** @type {string[]} */
  const normalArgvs = [];
  const normal = makeGit({ "cat-file -s": ok("5\n"), "cat-file blob": ok("hello", 0) }, normalArgvs);
  assert.deepEqual(await normal.git.blobText(ROOT, snapshot, OID, 10, SIGNAL), { stdout: "hello", truncated: false, size: 5 });
  assert.ok(normalArgvs.every((argv) => argv.includes(`GIT_DIR=${SCRATCH}/gitdir`)));
  assert.ok(normalArgvs.some((argv) => argv.includes("GIT_ALTERNATE_OBJECT_DIRECTORIES")));
  const foreignGitDir = makeGit();
  await assert.rejects(() => foreignGitDir.git.blobText(ROOT, { ...snapshot, gitDir: `${ROOT}/.git` }, OID, 10, SIGNAL), /must be a private/u);
});

test("findBlob rejects unsafe paths and classifies absent, malformed, other and blob entries", async () => {
  const snapshot = { root: ROOT, gitDir: `${SCRATCH}/gitdir`, objects: `${SCRATCH}/objects`, scratch: SCRATCH, tree: TREE };
  for (const bad of [null, "", "a\0b", "/absolute", "a/../b"]) {
    const { git } = makeGit();
    await assert.rejects(() => git.findBlob(ROOT, snapshot, /** @type {any} */ (bad), SIGNAL), /relative and NUL/u, String(bad));
  }
  const invalidObjects = makeGit();
  await assert.rejects(() => invalidObjects.git.findBlob(ROOT, { ...snapshot, objects: "/tmp/nope" }, "a.txt", SIGNAL), /object directory must be/u);

  const listFailed = makeGit({ "ls-tree": ok("", 1, "ls-tree failed") });
  await assert.rejects(() => listFailed.git.findBlob(ROOT, snapshot, "a.txt", SIGNAL), /git ls-tree failed/u);

  const absent = makeGit({ "ls-tree": ok("") });
  assert.deepEqual(await absent.git.findBlob(ROOT, snapshot, "a.txt", SIGNAL), { kind: "absent" });

  const malformed = makeGit({ "ls-tree": ok("garbage\0") });
  await assert.rejects(() => malformed.git.findBlob(ROOT, snapshot, "a.txt", SIGNAL), /malformed entry/u);

  const tree = makeGit({ "ls-tree": ok(`040000 tree ${OID} -\tfoo\0`) });
  assert.deepEqual(await tree.git.findBlob(ROOT, snapshot, "foo", SIGNAL), { kind: "other" });

  const symlink = makeGit({ "ls-tree": ok(`120000 blob ${OID} -\tlink\0`) });
  assert.deepEqual(await symlink.git.findBlob(ROOT, snapshot, "link", SIGNAL), { kind: "other" });

  const huge = makeGit({ "ls-tree": ok(`100644 blob ${OID} 999999999999999999999999\tfoo\0`) });
  await assert.rejects(() => huge.git.findBlob(ROOT, snapshot, "foo", SIGNAL), /no usable blob size/u);

  /** @type {string[]} */
  const normalArgvs = [];
  const found = makeGit({ "ls-tree": ok(`100644 blob ${OID} 12\tfoo\0`) }, normalArgvs);
  assert.deepEqual(await found.git.findBlob(ROOT, snapshot, "foo", SIGNAL), { kind: "blob", oid: OID, size: 12 });
  assert.ok(normalArgvs.every((argv) => argv.includes(`GIT_DIR=${SCRATCH}/gitdir`)));
  const foreignGitDir = makeGit();
  await assert.rejects(() => foreignGitDir.git.findBlob(ROOT, { ...snapshot, gitDir: "" }, "foo", SIGNAL), /must be a private/u);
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

test("read runners validate gitdir and object paths before interpolating them into env", async () => {
  const repo = makeGit();
  const badGitDir = "/tmp/dsh-wsl-snapshot-a..b/gitdir";
  const goodObjects = `${SCRATCH}/gitdir/objects`;
  const badObjects = "/tmp/dsh-wsl-snapshot-a..b/objects";
  const diffBase = { root: ROOT, beforeGitDir: `${SCRATCH}/gitdir`, beforeObjects: goodObjects, afterObjects: goodObjects, beforeTree: TREE, afterTree: TREE };
  const blobBase = { root: ROOT, gitDir: `${SCRATCH}/gitdir`, objects: goodObjects, oid: OID, maxBytes: 10 };
  const locateBase = { root: ROOT, gitDir: `${SCRATCH}/gitdir`, objects: goodObjects, tree: TREE, path: "a.txt" };
  await assert.rejects(() => repo.run(1, { ...diffBase, beforeGitDir: badGitDir }), /gitdir must be a private/u);
  await assert.rejects(() => repo.run(2, { ...blobBase, gitDir: badGitDir }), /gitdir must be a private/u);
  await assert.rejects(() => repo.run(3, { ...locateBase, gitDir: badGitDir }), /gitdir must be a private/u);
  await assert.rejects(() => repo.run(1, { ...diffBase, afterObjects: badObjects }), /object directories must be private/u);
  await assert.rejects(() => repo.run(2, { ...blobBase, objects: badObjects }), /object directory must be/u);
  await assert.rejects(() => repo.run(3, { ...locateBase, objects: badObjects }), /object directory must be/u);
  // The host-side entry points reject the same dot-dot paths before dispatch.
  const before = { root: ROOT, gitDir: badGitDir, objects: goodObjects, scratch: SCRATCH, tree: TREE };
  const after = { ...before, gitDir: `${SCRATCH}/gitdir` };
  await assert.rejects(() => repo.git.diffTrees(ROOT, before, after, SIGNAL), /must be a private/u);
  await assert.rejects(() => repo.git.blobText(ROOT, { ...after, objects: badObjects }, OID, 10, SIGNAL), /object directory must be/u);
  await assert.rejects(() => repo.git.findBlob(ROOT, { ...after, objects: badObjects }, "a.txt", SIGNAL), /object directory must be/u);
});

test("snapshot batches tracked-entry seeding, skips empty seeds, and reports seed failures", async () => {
  const oid1 = "1".repeat(40);
  const oid2 = "2".repeat(40);
  const oid3 = "3".repeat(40);
  const oid4 = "4".repeat(40);
  const stageOutput = [
    `100644 ${oid1} 0\tsrc/a file.txt`,
    `100755 ${oid2} 0\tbin/run.sh`,
    `120000 ${oid3} 0\tlink`,
    `160000 ${oid4} 0\tsubmod`,
    `100644 ${oid1} 1\tconflict-base.txt`,
    `100644 ${oid1} 2\tconflict-ours.txt`,
    `100644 ${oid1} 3\tconflict-theirs.txt`,
    `100644 bad-oid 0\tbad.txt`,
    `100666 ${oid1} 0\tbad-mode.txt`,
    `100644 ${oid1} 0\t`,
    "no-tab-record",
  ].join("\0") + "\0";
  /** @type {string[]} */
  const argvs = [];
  /** @type {Array<{ cmd: string, input?: string }>} */
  const calls = [];
  const repo = makeGit({ "ls-files --stage": ok(stageOutput) }, argvs, {}, calls);
  await repo.git.snapshot(ROOT, SIGNAL);
  const seedCalls = calls.filter((call) => call.cmd.includes("update-index -z --index-info"));
  assert.equal(seedCalls.length, 1);
  assert.equal(
    seedCalls[0]?.input,
    [
      `100644 ${oid1}\tsrc/a file.txt`,
      `100755 ${oid2}\tbin/run.sh`,
      `120000 ${oid3}\tlink`,
      `160000 ${oid4}\tsubmod`,
    ].join("\0") + "\0",
  );
  assert.ok(!argvs.some((argv) => argv.includes("repack")));

  /** @type {Array<{ cmd: string, input?: string }>} */
  const emptyCalls = [];
  const empty = makeGit({ "ls-files --stage": ok("") }, [], {}, emptyCalls);
  await empty.git.snapshot(ROOT, SIGNAL);
  assert.equal(emptyCalls.filter((call) => call.cmd.includes("update-index")).length, 0);

  const failedList = makeGit({ "ls-files --stage": ok("", 1, "ls-files failed") });
  await assert.rejects(() => failedList.git.snapshot(ROOT, SIGNAL), /reading tracked repository entries failed/u);

  const truncated = makeGit({
    "ls-files --stage": { exitCode: 0, signal: null, stdout: "", stderr: "", stdoutTruncated: true, stderrTruncated: false },
  });
  await assert.rejects(() => truncated.git.snapshot(ROOT, SIGNAL), /file list was truncated/u);

  const failedSeed = makeGit({ "update-index -z --index-info": ok("", 1, "seed failed") });
  await assert.rejects(() => failedSeed.git.snapshot(ROOT, SIGNAL), /seeding tracked repository entries failed/u);
});

test("non-git snapshot enforces file count and byte guardrails and cleans up scratch", async () => {
  /** @type {string[]} */
  const listFailArgvs = [];
  const listFail = makeGit({
    "rev-parse": ok("", 1, "not a git repo"),
    "ls-files --others": ok("", 1, "cannot list"),
  }, listFailArgvs);
  await assert.rejects(() => listFail.git.snapshot("/home/u/plain", SIGNAL), /listing non-git workspace files failed/u);
  assert.ok(listFailArgvs.some((argv) => argv.startsWith("rm -rf ")));

  const truncated = makeGit({
    "rev-parse": ok("", 1, "not a git repo"),
    "ls-files --others": { exitCode: 0, signal: null, stdout: "a.txt\0", stderr: "", stdoutTruncated: true, stderrTruncated: false },
  });
  await assert.rejects(() => truncated.git.snapshot("/home/u/plain", SIGNAL), /exceeded capture limit/u);

  /** @type {string[]} */
  const tooManyArgvs = [];
  const registry = {
    handle(/** @type {string} */ name) { return { name }; },
    define(/** @type {Function} */ fn, /** @type {any} */ options) {
      return async (/** @type {string} */ _handle, /** @type {any} */ args) => options.result.parse(await fn(args, {
        signal: SIGNAL,
        fs: {
          async lstat(/** @type {string} */ path) {
            if (path.endsWith("/dir")) return { isFile: () => false, size: 4096 };
            return { isFile: () => true, size: 8 };
          },
          async mkdir() {},
          async writeFile() {},
          async readFile() { return Buffer.from(""); },
        },
        async exec(/** @type {string[]} */ argv) {
          const cmd = argv.join(" ");
          tooManyArgvs.push(cmd);
          if (cmd.startsWith("mktemp")) return ok(`${SCRATCH}\n`);
          if (cmd.includes("init --bare")) return ok();
          if (cmd.includes("rev-parse")) return ok("", 1, "not a git repo");
          if (cmd.includes("ls-files --others")) return ok("a.txt\0b.txt\0dir\0");
          if (cmd.startsWith("rm -rf")) return ok();
          throw new Error(`unexpected: ${cmd}`);
        },
      }));
    },
  };
  const fileCapped = new RemoteGitSnapshots(/** @type {any} */ (registry), "wsl-test", { maxNonGitFiles: 2 });
  await assert.rejects(() => fileCapped.snapshot("/home/u/plain", SIGNAL), /3 unignored files \(limit 2\)/u);
  assert.ok(tooManyArgvs.some((argv) => argv.startsWith("rm -rf ")));

  const byteCapped = new RemoteGitSnapshots(/** @type {any} */ (registry), "wsl-test", { maxNonGitBytes: 12 });
  await assert.rejects(() => byteCapped.snapshot("/home/u/plain", SIGNAL), /exceeds 12 bytes/u);

  const rootSlash = makeGit({
    "rev-parse": ok("", 1, "not a git repo"),
    "ls-files --others": ok("a.txt\0"),
  }, [], {
    async lstat() { return { isFile: () => true, size: 1 }; },
  });
  await rootSlash.git.snapshot("/", SIGNAL);

  assert.throws(() => new RemoteGitSnapshots(/** @type {any} */ (registry), "wsl-test", { maxNonGitFiles: -1 }), RangeError);
  assert.throws(() => new RemoteGitSnapshots(/** @type {any} */ (registry), "wsl-test", { maxNonGitBytes: 1.5 }), RangeError);
  assert.throws(() => new RemoteGitSnapshots(/** @type {any} */ (registry), "wsl-test", { orphanMaxAgeMs: Number.NaN }), RangeError);
  assert.throws(() => new RemoteGitSnapshots(/** @type {any} */ (registry), "wsl-test", { orphanMaxRemovals: -2 }), RangeError);
});

test("findBlob classifies real git symlink entries with numeric byte lengths as other", async () => {
  const snapshot = { root: ROOT, gitDir: `${SCRATCH}/gitdir`, objects: `${SCRATCH}/objects`, scratch: SCRATCH, tree: TREE };
  const symlink = makeGit({ "ls-tree": ok(`120000 blob ${OID}      19\tlink\0`) });
  assert.deepEqual(await symlink.git.findBlob(ROOT, snapshot, "link", SIGNAL), { kind: "other" });
});

test("sweepOrphans validates inputs, skips protected entries and supports fs.rm or exec fallback", async () => {
  const base = makeGit();
  await assert.rejects(() => base.git.sweepOrphans({ maxAgeMs: -1 }, SIGNAL), RangeError);
  await assert.rejects(() => base.git.sweepOrphans({ maxRemovals: 1.2 }, SIGNAL), RangeError);
  await assert.rejects(() => base.git.sweepOrphans({ keep: ["/tmp/not-private"] }, SIGNAL), RangeError);
  await assert.rejects(() => base.git.sweepOrphans({ keep: ["/tmp/dsh-wsl-snapshot-a..b"] }, SIGNAL), RangeError);
  await assert.rejects(() => base.run(5, { maxAgeMs: -1, keep: [], maxRemovals: 1 }), /maxAgeMs/u);
  await assert.rejects(() => base.run(5, { maxAgeMs: 0, keep: [], maxRemovals: -1 }), /maxRemovals/u);
  await assert.rejects(() => base.run(5, { maxAgeMs: 0, keep: ["/tmp/bad"], maxRemovals: 1 }), /keep entry/u);

  // Without env.fs.readdir, sweep is a safe no-op.
  assert.deepEqual(await base.git.sweepOrphans({}, SIGNAL), { scanned: 0, removed: 0 });

  const oldMs = Date.now() - 10_000;
  const freshMs = Date.now();
  /** @type {string[]} */
  const removed = [];
  const withRm = makeGit({}, [], {
    async readdir() {
      return [
        "unrelated-dir",
        "dsh-wsl-snapshot-bad..name",
        "dsh-wsl-snapshot-keep",
        "dsh-wsl-snapshot-link",
        "dsh-wsl-snapshot-file",
        "dsh-wsl-snapshot-fresh",
        "dsh-wsl-snapshot-broken",
        "dsh-wsl-snapshot-stale-1",
        "dsh-wsl-snapshot-stale-2",
      ];
    },
    async lstat(/** @type {string} */ path) {
      if (path.endsWith("-link")) return { isDirectory: () => true, isSymbolicLink: () => true, mtimeMs: oldMs };
      if (path.endsWith("-file")) return { isDirectory: () => false, isSymbolicLink: () => false, mtimeMs: oldMs };
      if (path.endsWith("-fresh")) return { isDirectory: () => true, isSymbolicLink: () => false, mtimeMs: freshMs };
      return { isDirectory: () => true, isSymbolicLink: () => false, mtimeMs: oldMs };
    },
    async rm(/** @type {string} */ path) {
      if (path.endsWith("-broken")) throw new Error("permission denied");
      removed.push(path);
    },
  });
  const swept = await withRm.git.sweepOrphans({ maxAgeMs: 1_000, keep: ["/tmp/dsh-wsl-snapshot-keep"], maxRemovals: 1 }, SIGNAL);
  assert.deepEqual(swept, { scanned: 7, removed: 1 });
  assert.deepEqual(removed, ["/tmp/dsh-wsl-snapshot-stale-1"]);

  /** @type {string[]} */
  const fallbackArgvs = [];
  const withoutRm = makeGit({ "rm -rf": ok() }, fallbackArgvs, {
    async readdir() { return ["dsh-wsl-snapshot-exec-rm"]; },
    async lstat() { return { isDirectory: () => true, isSymbolicLink: () => false, mtimeMs: oldMs }; },
  });
  assert.deepEqual(await withoutRm.git.sweepOrphans({ maxAgeMs: 1_000 }, SIGNAL), { scanned: 1, removed: 1 });
  assert.deepEqual(fallbackArgvs, ["rm -rf /tmp/dsh-wsl-snapshot-exec-rm"]);
});
