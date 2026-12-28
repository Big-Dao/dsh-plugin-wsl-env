/** @file Tests for the Layer B WSL `ctx.worktrees` service bridge. */
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, posix } from "node:path";
import test from "node:test";
import { Session } from "@deepseek-ai/dsh-session-store";
import {
  generatedWorktreeName,
  isRelativeWorktreePath,
  parseWorktreeBases,
  remoteRepository,
  WslWorktreeBridge,
  WslWorktreeError,
} from "../lib/wsl-worktree.js";
import {
  asHostWorktreeError,
  cleanupEmptyLocalWorktreePlaceholderDir,
  discoverWorktreeErrorCtor,
  ensureLocalWorktreePlaceholderDir,
  installWslWorktreeServiceBridge,
  localPathForRemoteWorktree,
} from "../lib/wsl-worktree-service.js";

const integrationSkip = process.platform === "win32"
  ? "POSIX worktree service semantics are tested on Linux/macOS; Windows runs the pure tests"
  : false;

/** Upstream-shaped WorktreeError used to verify live error-constructor wrapping. */
class HostWorktreeError extends Error {
  /**
   * @param {string} message
   * @param {string} code
   * @param {ErrorOptions} [options]
   */
  constructor(message, code, options) {
    super(message, options);
    this.name = "WorktreeError";
    this.code = code;
  }
}

/** @param {string} id @param {string} cwd */
function createRealSession(id, cwd) {
  /** @type {any[]} */
  const events = [];
  const data = {
    header: { id, createdAt: Date.now(), cwd, isSeeded: false },
    inheritedEventCount: 0,
    isEmpty: true,
    get seq() { return events.length; },
    snapshotEvents(from = 0, to = events.length) { return events.slice(from, to); },
    async readEvents(from = 0, to = events.length) { return events.slice(from, to); },
    append(/** @type {any[]} */ added) { events.push(...added); },
    readonlyView() { return data; },
    async flush() { return true; },
    async close() {},
  };
  return { session: Session.fromData(/** @type {any} */ (data), { mode: "create" }), events };
}

function makeGitRepo(/** @type {{ unborn?: boolean; withRemote?: boolean }} */ options = {}) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "dsh-wsl-wt-svc-")));
  const repo = join(root, "repo");
  mkdirSync(repo);
  execFileSync("git", ["init", "-b", "main", "-q"], { cwd: repo });
  execFileSync("git", ["config", "user.email", "test@example.invalid"], { cwd: repo });
  execFileSync("git", ["config", "user.name", "test"], { cwd: repo });
  let baseCommit = "";
  let bareRemote = "";
  if (!options.unborn) {
    writeFileSync(join(repo, "README.md"), "base\n");
    execFileSync("git", ["add", "."], { cwd: repo });
    execFileSync("git", ["commit", "-qm", "base"], { cwd: repo });
    baseCommit = execFileSync("git", ["rev-parse", "HEAD"], { cwd: repo, encoding: "utf8" }).trim();
    if (options.withRemote) {
      bareRemote = join(root, "origin.git");
      execFileSync("git", ["init", "--bare", "-b", "main", "-q", bareRemote]);
      execFileSync("git", ["remote", "add", "origin", bareRemote], { cwd: repo });
      execFileSync("git", ["push", "-qu", "origin", "main"], { cwd: repo });
      execFileSync("git", ["remote", "set-head", "origin", "main"], { cwd: repo });
      execFileSync("git", ["branch", "other-local"], { cwd: repo });
      // Advance remote with a second commit so fetch updates refs/remotes/origin/main.
      const pusher = join(root, "pusher");
      execFileSync("git", ["clone", "-q", bareRemote, pusher]);
      execFileSync("git", ["config", "user.email", "test@example.invalid"], { cwd: pusher });
      execFileSync("git", ["config", "user.name", "test"], { cwd: pusher });
      writeFileSync(join(pusher, "remote.txt"), "from-remote\n");
      execFileSync("git", ["add", "."], { cwd: pusher });
      execFileSync("git", ["commit", "-qm", "remote commit"], { cwd: pusher });
      execFileSync("git", ["push", "-qu", "origin", "main"], { cwd: pusher });
    }
  }
  return { root, repo, baseCommit, bareRemote };
}

function fakeExecHosts() {
  /** @type {Array<{ handle: unknown; args: any; options: any }>} */
  const calls = [];
  const exec = (/** @type {string[]} */ argv, /** @type {{ cwd?: string; signal?: AbortSignal } | undefined} */ options) => new Promise((resolve) => {
    const [command, ...args] = argv;
    if (command === undefined) {
      resolve({ exitCode: 127, signal: null, stdout: "", stderr: "empty argv", stdoutTruncated: false, stderrTruncated: false });
      return;
    }
    const child = spawn(command, args, { cwd: options?.cwd, env: process.env });
    let stdout = "";
    let stderr = "";
    child.stdout?.on("data", (/** @type {Buffer} */ chunk) => { stdout += String(chunk); });
    child.stderr?.on("data", (/** @type {Buffer} */ chunk) => { stderr += String(chunk); });
    const onAbort = () => { child.kill("SIGTERM"); };
    options?.signal?.addEventListener("abort", onAbort, { once: true });
    child.on("error", (error) => resolve({ exitCode: 127, signal: null, stdout, stderr: `${stderr}${error.message}`, stdoutTruncated: false, stderrTruncated: false }));
    child.on("close", (code, signal) => {
      options?.signal?.removeEventListener("abort", onAbort);
      resolve({ exitCode: code, signal: signal ?? null, stdout, stderr, stdoutTruncated: false, stderrTruncated: false });
    });
  });
  return {
    calls,
    registry: {
      handle(/** @type {string} */ name) { return name; },
      define(/** @type {(args: any, env: any) => Promise<any>} */ fn) {
        return async (/** @type {unknown} */ handle, /** @type {any} */ args, /** @type {any} */ options) => {
          calls.push({ handle, args, options });
          return fn(args, {
            fs: (await import("node:fs/promises")).default,
            path: posix,
            cwd: "/",
            signal: options?.signal ?? new AbortController().signal,
            exec,
          });
        };
      },
    },
  };
}

function createHarness(/** @type {{ repo: string; store: string; placeholder: string; policyMode?: string; extraRoots?: string[]; maxBaseBranches?: number; fs?: any }} */ options) {
  const hosts = fakeExecHosts();
  /** @type {Map<string, WslWorktreeBridge>} */
  const bridges = new Map();
  let policyMode = options.policyMode ?? "workspace-write";
  let extraRoots = options.extraRoots ?? [];
  /** @type {{ local: string; host: { id: string; cwd: string } | undefined }} */
  const wdState = { local: options.placeholder, host: { id: "wsl-ubuntu", cwd: options.repo } };
  /** @type {Array<{ path: string; host: { id: string; cwd: string } | null | undefined }>} */
  const wdSets = [];
  /** @type {string[]} */
  const nextCalls = [];
  /** @type {any} */
  let recordedCreated = null;
  let restoring = false;
  let maintainCount = 0;

  const workingDirectory = {
    get: () => wdState.local,
    host: () => wdState.host,
    set: async (/** @type {unknown} */ _agent, /** @type {string} */ path, /** @type {AbortSignal | undefined} */ _signal, /** @type {{ id: string; cwd: string } | null | undefined} */ host) => {
      wdSets.push({ path, host });
      wdState.local = path;
      wdState.host = host === null || host === undefined ? undefined : host;
    },
  };
  const ctx = {
    get: (/** @type {string} */ name) => {
      if (name === "sandboxPolicy") return { resolve: () => ({ mode: policyMode, additionalWritableRoots: extraRoots }) };
      if (name === "execHosts") return hosts.registry;
      if (name === "fs") return options.fs;
      return undefined;
    },
  };
  /** @type {any} */
  const worktrees = {
    config: {
      directory: ".agents/worktrees",
      queryTimeoutMs: 10_000,
      timeoutMs: 60_000,
      maxBaseBranches: options.maxBaseBranches ?? 50,
    },
    sessionStates: {
      stateOf: () => ({ created: recordedCreated, restoring }),
    },
    sessionState: () => ({
      namePrefix: "wt-",
      created: recordedCreated,
    }),
    retry: () => { throw new HostWorktreeError("No message waits for another attempt at the worktree", "WORKTREE_NOT_WAITING"); },
    maintain: async (/** @type {unknown} */ agent, /** @type {(a: unknown, s: AbortSignal) => Promise<void>} */ work) => {
      maintainCount += 1;
      await work(agent, new AbortController().signal);
    },
    inspectSource: async () => { nextCalls.push("inspectSource"); return { branch: "upstream", commit: "0000000", blocker: null }; },
    baseBranches: async () => { nextCalls.push("baseBranches"); return { current: null, defaults: [], local: [], remotes: [] }; },
    create: async () => { nextCalls.push("create"); return { path: "upstream", branch: "b", baseCommit: "c", repositoryRoot: "r" }; },
    enter: async () => { nextCalls.push("enter"); return { path: "upstream", repositoryRoot: "r" }; },
    exit: async () => { nextCalls.push("exit"); return { path: "upstream", repositoryRoot: "r" }; },
    readMissing: async () => { nextCalls.push("readMissing"); return null; },
    restore: async () => { nextCalls.push("restore"); return { path: "upstream", branchRecreated: false }; },
    continueInProject: async () => { nextCalls.push("continueInProject"); },
    refuseHostInWorktree: async () => { nextCalls.push("refuseHostInWorktree"); },
    removeCheckout: async () => { nextCalls.push("removeCheckout"); return false; },
    assertNewBranch: async () => { nextCalls.push("assertNewBranch"); },
  };
  const dispose = installWslWorktreeServiceBridge({
    ctx: /** @type {any} */ (ctx),
    worktrees,
    remoteWorkspaceStore: options.store,
    workingDirectory,
    isWslHostHandle: (hostId) => /^wsl-/iu.test(hostId),
    getBridge: (handleId) => {
      let bridge = bridges.get(handleId);
      if (bridge === undefined) {
        bridge = new WslWorktreeBridge({ ctx, execHosts: /** @type {any} */ (hosts.registry), handleId });
        bridges.set(handleId, bridge);
      }
      return bridge;
    },
  });
  return {
    hosts,
    worktrees,
    wdState,
    wdSets,
    nextCalls,
    dispose,
    setPolicy(/** @type {string} */ mode, /** @type {string[]} */ roots = []) { policyMode = mode; extraRoots = roots; },
    setHost(/** @type {{ id: string; cwd: string } | undefined} */ host) { wdState.host = host; },
    setLocal(/** @type {string} */ local) { wdState.local = local; },
    setCreated(/** @type {any} */ created) { recordedCreated = created; },
    setRestoring(/** @type {boolean} */ value) { restoring = value; },
    maintainCount: () => maintainCount,
  };
}

function makeStore(/** @type {string} */ root, /** @type {string} */ remoteCwd, /** @type {string} */ host = "wsl-ubuntu") {
  const store = join(root, "store");
  const id = "0123456789abcdef";
  const dirName = "repo";
  const placeholder = join(store, id, dirName);
  mkdirSync(placeholder, { recursive: true });
  writeFileSync(join(store, `${id}.json`), JSON.stringify({ host, cwd: remoteCwd, directory: dirName }));
  return { store, id, placeholder };
}

test("pure helpers: remoteRepository, parseWorktreeBases, localPathForRemoteWorktree, and error wrapping", () => {
  assert.equal(isRelativeWorktreePath("feat/a"), true);
  assert.equal(isRelativeWorktreePath("../bad"), false);
  assert.equal(isRelativeWorktreePath("a\\b"), false);
  assert.equal(isRelativeWorktreePath("a\0b"), false);
  assert.match(generatedWorktreeName("session-12345678-1234-1234-1234-1234567890ab", "wt-"), /^wt-12345678-[0-9a-f]{4}$/u);
  assert.equal(remoteRepository("https://github.com/org/repo.git?token=x"), "org/repo");
  assert.equal(remoteRepository("git@github.com:org/repo.git"), "org/repo");
  assert.equal(remoteRepository("ext::ssh host cmd"), null);
  assert.equal(remoteRepository(undefined), null);
  assert.equal(remoteRepository("/srv/repo"), "/srv/repo");

  const refOutput = [
    "refs/heads/main\0",
    "refs/heads/topic\0",
    "refs/remotes/origin/HEAD\0refs/remotes/origin/main",
    "refs/remotes/origin/main\0",
    "refs/remotes/origin/dev\0",
  ].join("\n");
  const bases = parseWorktreeBases(refOutput, "main", [{ name: "origin", repository: "org/repo" }], "", 5);
  assert.deepEqual(bases.current, { ref: "refs/heads/main", name: "main" });
  assert.deepEqual(bases.defaults, [{ ref: "refs/remotes/origin/main", name: "origin/main", remote: "origin" }]);
  assert.deepEqual(bases.local, [{ ref: "refs/heads/topic", name: "topic" }]);
  assert.deepEqual(bases.remotes, [{ name: "origin", repository: "org/repo", branches: [{ ref: "refs/remotes/origin/dev", name: "origin/dev" }] }]);

  assert.equal(
    localPathForRemoteWorktree("/store/id/repo", "/home/u/repo", "/home/u/repo", "/home/u/repo/.agents/worktrees/feat"),
    join("/store/id/repo", ".agents", "worktrees", "feat"),
  );
  assert.throws(
    () => localPathForRemoteWorktree("/store/id/repo", "/home/u/repo", "/home/u/repo", "/other/repo"),
    (error) => error instanceof WslWorktreeError && error.code === "WORKTREE_OUTSIDE_WORKSPACE",
  );

  const ctor = discoverWorktreeErrorCtor({
    retry: () => { throw new HostWorktreeError("not waiting", "WORKTREE_NOT_WAITING"); },
  });
  assert.equal(ctor, HostWorktreeError);
  assert.equal(discoverWorktreeErrorCtor({}), undefined);
  const wrapped = asHostWorktreeError(new WslWorktreeError("exists", "WORKTREE_ALREADY_EXISTS"), ctor);
  assert.ok(wrapped instanceof HostWorktreeError);
  assert.equal(/** @type {HostWorktreeError} */ (wrapped).code, "WORKTREE_ALREADY_EXISTS");
});

test("inspectSource handles normal repo, unborn HEAD, non-git dir, modes, subdirs, pre-agent undefined host, and delegation", { skip: integrationSkip }, async () => {
  const { root, repo, baseCommit } = makeGitRepo();
  const { store, placeholder } = makeStore(root, repo);
  const unborn = makeGitRepo({ unborn: true });
  const unbornStore = makeStore(unborn.root, unborn.repo);
  const nonGit = realpathSync(mkdtempSync(join(tmpdir(), "dsh-wsl-wt-nongit-")));
  const nonGitStore = makeStore(nonGit, nonGit);
  const subdir = join(repo, "sub");
  mkdirSync(subdir);
  const subStore = makeStore(join(root, "sub-store"), subdir);
  const sshStore = makeStore(join(root, "ssh-store"), repo, "ssh-build");
  try {
    const h = createHarness({ repo, store, placeholder });
    const { session } = createRealSession("sess-12345678-1234-1234-1234-1234567890ab", placeholder);

    // Works even before agent/created sets workingDirectory.host(session).
    h.setHost(undefined);
    const preAgent = await h.worktrees.inspectSource(session, new AbortController().signal);
    assert.deepEqual(preAgent, { branch: "main", commit: baseCommit.slice(0, 7), blocker: null });

    h.setHost({ id: "wsl-ubuntu", cwd: repo });
    h.setPolicy("read-only");
    assert.equal((await h.worktrees.inspectSource(session, new AbortController().signal)).blocker, "read-only");
    h.setPolicy("danger-full-access");
    assert.equal((await h.worktrees.inspectSource(session, new AbortController().signal)).blocker, null);
    h.setPolicy("workspace-write");

    // Local Windows / non-WSL host delegate straight to upstream.
    const localSession = createRealSession("local", root).session;
    h.setLocal(root);
    h.setHost(undefined);
    await h.worktrees.inspectSource(localSession, new AbortController().signal);
    assert.deepEqual(h.nextCalls, ["inspectSource"]);

    const sshHarness = createHarness({ repo, store: sshStore.store, placeholder: sshStore.placeholder });
    sshHarness.setHost({ id: "ssh-build", cwd: repo });
    await sshHarness.worktrees.inspectSource(createRealSession("ssh", sshStore.placeholder).session, new AbortController().signal);
    assert.deepEqual(sshHarness.nextCalls, ["inspectSource"]);

    // Unborn HEAD reports commit: null.
    const unbornHarness = createHarness({ repo: unborn.repo, store: unbornStore.store, placeholder: unbornStore.placeholder });
    assert.deepEqual(
      await unbornHarness.worktrees.inspectSource(createRealSession("unborn", unbornStore.placeholder).session, new AbortController().signal),
      { branch: "main", commit: null, blocker: null },
    );

    // Non-git directory returns undefined.
    const nonGitHarness = createHarness({ repo: nonGit, store: nonGitStore.store, placeholder: nonGitStore.placeholder });
    assert.equal(
      await nonGitHarness.worktrees.inspectSource(createRealSession("nongit", nonGitStore.placeholder).session, new AbortController().signal),
      undefined,
    );

    // Subdirectory inside a repo is outside-writable-root under workspace-write.
    const subHarness = createHarness({ repo: subdir, store: subStore.store, placeholder: subStore.placeholder });
    const subResult = await subHarness.worktrees.inspectSource(createRealSession("sub", subStore.placeholder).session, new AbortController().signal);
    assert.equal(subResult.blocker, "outside-writable-root");

    // Broken marker fails closed with HostWorktreeError.
    writeFileSync(join(store, "0123456789abcdef.json"), "{broken");
    h.setLocal(placeholder);
    h.setHost(undefined);
    await assert.rejects(
      () => h.worktrees.inspectSource(session, new AbortController().signal),
      (error) => error instanceof HostWorktreeError && error.code === "WORKTREE_HOST_UNSUPPORTED",
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
    rmSync(unborn.root, { recursive: true, force: true });
    rmSync(nonGit, { recursive: true, force: true });
  }
});

test("baseBranches lists current, defaults, local, remotes and throws WorktreeError outside a repo", { skip: integrationSkip }, async () => {
  const { root, repo } = makeGitRepo({ withRemote: true });
  const { store, placeholder } = makeStore(root, repo);
  const nonGit = realpathSync(mkdtempSync(join(tmpdir(), "dsh-wsl-wt-bases-nongit-")));
  const nonGitStore = makeStore(nonGit, nonGit);
  try {
    const h = createHarness({ repo, store, placeholder });
    const { session } = createRealSession("sess-bases", placeholder);
    const bases = await h.worktrees.baseBranches(session, "", new AbortController().signal);
    assert.equal(bases.current?.name, "main");
    assert.equal(bases.defaults[0]?.name, "origin/main");
    assert.deepEqual(bases.local.map((/** @type {any} */ entry) => entry.name), ["other-local"]);

    const filtered = await h.worktrees.baseBranches(session, "other", new AbortController().signal);
    assert.equal(filtered.current, null);
    assert.deepEqual(filtered.local.map((/** @type {any} */ entry) => entry.name), ["other-local"]);

    const nonGitHarness = createHarness({ repo: nonGit, store: nonGitStore.store, placeholder: nonGitStore.placeholder });
    await assert.rejects(
      () => nonGitHarness.worktrees.baseBranches(createRealSession("ng", nonGitStore.placeholder).session, "", new AbortController().signal),
      (error) => error instanceof HostWorktreeError && error.code === "WORKTREE_NOT_A_CHECKOUT",
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
    rmSync(nonGit, { recursive: true, force: true });
  }
});

test("create (with fetch), enter, exit, continueInProject, readMissing, restore, refuseHostInWorktree, and removeCheckout", { skip: integrationSkip }, async () => {
  const { root, repo } = makeGitRepo({ withRemote: true });
  const { store, placeholder } = makeStore(root, repo);
  try {
    const h = createHarness({ repo, store, placeholder });
    const { session, events } = createRealSession("session-12345678-1234-1234-1234-1234567890ab", placeholder);
    const agent = { session };

    /** @type {string[]} */
    const phases = [];
    const created = await h.worktrees.create(
      agent,
      { name: "feat-remote", from: "refs/remotes/origin/main", fetch: true },
      new AbortController().signal,
      (/** @type {string} */ phase) => { phases.push(phase); },
    );
    const wtLocal = join(placeholder, ".agents", "worktrees", "feat-remote");
    const wtRemote = join(repo, ".agents", "worktrees", "feat-remote");
    assert.deepEqual(phases, ["fetch", "prepare", "checkout"]);
    assert.equal(created.path, wtLocal);
    assert.equal(created.branch, "feat-remote");
    assert.equal(created.repositoryRoot, placeholder);
    assert.equal(existsSync(join(wtRemote, "remote.txt")), true, "fetch pulled the remote commit before checkout");
    assert.equal(existsSync(wtLocal), true, "create materialized the local placeholder directory");
    assert.deepEqual(h.wdSets.at(-1), { path: wtLocal, host: { id: "wsl-ubuntu", cwd: wtRemote } });
    const createdEvent = events.find((event) => event.type === "plugin:worktree/created");
    assert.ok(createdEvent !== undefined);
    assert.equal(createdEvent.ignorable, true);
    assert.deepEqual(createdEvent.data, created);

    // Duplicate branch wraps into HostWorktreeError.
    await assert.rejects(
      () => h.worktrees.create(agent, { name: "feat-remote" }, new AbortController().signal),
      (error) => error instanceof HostWorktreeError && error.code === "WORKTREE_ALREADY_EXISTS",
    );

    // read-only refuses creation.
    h.setPolicy("read-only");
    await assert.rejects(
      () => h.worktrees.create(agent, { name: "blocked-ro" }, new AbortController().signal),
      (error) => error instanceof HostWorktreeError && error.code === "WORKTREE_SANDBOX_DENIED",
    );
    h.setPolicy("workspace-write");

    // Security: path traversal and leading-dash branch names fail.
    await assert.rejects(
      () => h.worktrees.create(agent, { name: "../escape" }, new AbortController().signal),
      (error) => error instanceof HostWorktreeError && error.code === "WORKTREE_INVALID_ARGUMENT",
    );
    await assert.rejects(
      () => h.worktrees.create(agent, { name: "-flag" }, new AbortController().signal),
      (error) => error instanceof HostWorktreeError && error.code === "WORKTREE_INVALID_ARGUMENT",
    );

    // refuseHostInWorktree allows the same WSL host inside its own placeholder worktree.
    h.setCreated(created);
    await h.worktrees.refuseHostInWorktree(agent, wtLocal, new AbortController().signal, { id: "wsl-ubuntu", cwd: wtRemote });
    assert.equal(h.nextCalls.includes("refuseHostInWorktree"), false);
    await h.worktrees.refuseHostInWorktree(agent, wtLocal, new AbortController().signal, { id: "ssh-other", cwd: "/srv" });
    assert.equal(h.nextCalls.includes("refuseHostInWorktree"), true);

    // exit returns both local placeholder root and host repo root.
    const left = await h.worktrees.exit(agent, new AbortController().signal);
    assert.equal(left.path, wtLocal);
    assert.equal(left.repositoryRoot, placeholder);
    assert.deepEqual(h.wdSets.at(-1), { path: placeholder, host: { id: "wsl-ubuntu", cwd: repo } });

    // enter re-enters the worktree, ensures the local placeholder dir, and appends plugin:worktree/entered.
    rmSync(wtLocal, { recursive: true, force: true });
    const entered = await h.worktrees.enter(agent, { name: "feat-remote" }, new AbortController().signal);
    assert.equal(entered.path, wtLocal);
    assert.equal(entered.repositoryRoot, placeholder);
    assert.equal(existsSync(wtLocal), true, "enter materialized the local placeholder directory");
    const enteredEvent = events.find((event) => event.type === "plugin:worktree/entered");
    assert.ok(enteredEvent !== undefined);
    assert.equal(enteredEvent.ignorable, true);

    // continueInProject runs inside worktrees.maintain and returns to placeholder + repo.
    await h.worktrees.continueInProject(agent, new AbortController().signal);
    assert.equal(h.maintainCount(), 1);
    assert.deepEqual(h.wdSets.at(-1), { path: placeholder, host: { id: "wsl-ubuntu", cwd: repo } });

    // readMissing: intact -> null (and self-heals deleted local placeholder dir); removed -> { branchExists: true }.
    rmSync(wtLocal, { recursive: true, force: true });
    assert.equal(await h.worktrees.readMissing(session, wtLocal, new AbortController().signal), null);
    assert.equal(existsSync(wtLocal), true, "readMissing self-healed the missing local placeholder directory");
    rmSync(wtRemote, { recursive: true, force: true });
    assert.deepEqual(await h.worktrees.readMissing(session, wtLocal, new AbortController().signal), { branchExists: true });

    /** @type {string[]} */
    const restorePhases = [];
    rmSync(wtLocal, { recursive: true, force: true });
    const restored = await h.worktrees.restore(
      agent,
      created,
      new AbortController().signal,
      (/** @type {string} */ phase) => { restorePhases.push(phase); },
    );
    assert.deepEqual(restorePhases, ["prepare", "checkout"]);
    assert.deepEqual(restored, { path: wtLocal, branchRecreated: false });
    assert.equal(existsSync(join(wtRemote, "remote.txt")), true);
    assert.equal(existsSync(wtLocal), true, "restore materialized the local placeholder directory");

    // Archive removal: dirty worktree retained, admit()=false retained, clean + admit()=true removed & empty local placeholder pruned.
    writeFileSync(join(wtRemote, "dirty.txt"), "dirty\n");
    assert.equal(await h.worktrees.removeCheckout(created, new AbortController().signal, () => true), false);
    rmSync(join(wtRemote, "dirty.txt"));
    assert.equal(await h.worktrees.removeCheckout(created, new AbortController().signal, () => false), false);
    assert.equal(existsSync(wtRemote), true);
    assert.equal(await h.worktrees.removeCheckout(created, new AbortController().signal, () => true), true);
    assert.equal(existsSync(wtRemote), false);
    assert.equal(existsSync(wtLocal), false, "empty local placeholder directory was removed");
    assert.equal(existsSync(join(placeholder, ".agents")), false, "empty local pool ancestors were pruned");
    assert.equal(existsSync(placeholder), true, "workspace placeholder root is preserved");

    // assertNewBranch validates against the remote repo and wraps errors as HostWorktreeError.
    await h.worktrees.assertNewBranch(session, "brand-new-branch", new AbortController().signal);
    await assert.rejects(
      () => h.worktrees.assertNewBranch(session, "feat-remote", new AbortController().signal),
      (error) => error instanceof HostWorktreeError && error.code === "WORKTREE_ALREADY_EXISTS",
    );
    await assert.rejects(
      () => h.worktrees.assertNewBranch(session, "../escape", new AbortController().signal),
      (error) => error instanceof HostWorktreeError && error.code === "WORKTREE_INVALID_ARGUMENT",
    );

    // Delete the branch and verify readMissing + restore recreating the branch.
    execFileSync("git", ["branch", "-D", "feat-remote"], { cwd: repo });
    assert.deepEqual(await h.worktrees.readMissing(session, wtLocal, new AbortController().signal), { branchExists: false });
    const recreated = await h.worktrees.restore(agent, created, new AbortController().signal);
    assert.deepEqual(recreated, { path: wtLocal, branchRecreated: true });
    assert.equal(readFileSync(join(wtRemote, "remote.txt"), "utf8"), "from-remote\n");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("inspectSource allows a linked worktree when its common Git dir is granted via Linux or UNC root", { skip: integrationSkip }, async () => {
  const { root, repo } = makeGitRepo();
  const linked = join(root, "linked-src");
  execFileSync("git", ["worktree", "add", "-q", "-b", "linked-src", linked], { cwd: repo });
  const { store, placeholder } = makeStore(root, linked);
  const commonGitDir = join(repo, ".git");
  const commonGitUnc = `\\\\wsl.localhost\\ubuntu${commonGitDir.replaceAll("/", "\\")}`;
  try {
    const h = createHarness({ repo: linked, store, placeholder });
    const { session } = createRealSession("sess-linked", placeholder);
    const blocked = await h.worktrees.inspectSource(session, new AbortController().signal);
    assert.equal(blocked.branch, "linked-src");
    assert.equal(blocked.blocker, "outside-writable-root");

    h.setPolicy("workspace-write", [commonGitDir]);
    const linuxGranted = await h.worktrees.inspectSource(session, new AbortController().signal);
    assert.equal(linuxGranted.blocker, null);

    h.setPolicy("workspace-write", [commonGitUnc]);
    const uncGranted = await h.worktrees.inspectSource(session, new AbortController().signal);
    assert.equal(uncGranted.blocker, null);

    h.setPolicy("workspace-write", [`\\\\wsl.localhost\\debian${commonGitDir.replaceAll("/", "\\")}`]);
    const otherDistro = await h.worktrees.inspectSource(session, new AbortController().signal);
    assert.equal(otherDistro.blocker, "outside-writable-root");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("edge cases, delegation, fail-closed errors, and disposal in installWslWorktreeServiceBridge", async () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "dsh-wsl-wt-edges-")));
  const remoteRepo = "/home/u/repo";
  const { store, id, placeholder } = makeStore(root, remoteRepo);
  const otherStore = makeStore(join(root, "other"), "/home/u/other", "wsl-debian");
  const sshStore = makeStore(join(root, "ssh"), remoteRepo, "ssh-host");
  const wtLocal = join(placeholder, ".agents", "worktrees", "feat");
  const wtRemote = `${remoteRepo}/.agents/worktrees/feat`;
  const created = { path: wtLocal, branch: "feat", baseCommit: "0123456789abcdef0123456789abcdef01234567", repositoryRoot: placeholder };
  const fakeBridge = /** @type {any} */ ({
    inspectSource: async () => ({ branch: "main", commit: "abc1234", blocker: null }),
    listBaseBranches: async () => ({ current: null, defaults: [], local: [], remotes: [] }),
    createWorktreeCheckout: async () => ({ path: wtRemote, branch: "feat", baseCommit: created.baseCommit, repositoryRoot: remoteRepo }),
    enterExistingWorktree: async () => ({ path: wtRemote, branch: "feat", repositoryRoot: remoteRepo }),
    exitCurrentWorktree: async () => ({ path: wtRemote, branch: "feat", baseCommit: created.baseCommit, repositoryRoot: remoteRepo }),
    checkMissingWorktree: async () => null,
    restoreWorktree: async () => ({ path: wtRemote, branchRecreated: false }),
    removeCleanWorktree: async () => true,
    assertNewBranch: async () => {},
  });

  try {
    // Pure helper branches: repositoryRoot match, zero relative path, error passthrough.
    assert.equal(localPathForRemoteWorktree(placeholder, "/other/ws", remoteRepo, wtRemote), wtLocal);
    assert.equal(localPathForRemoteWorktree(placeholder, remoteRepo, remoteRepo, remoteRepo), placeholder);
    const plain = new Error("plain");
    assert.equal(asHostWorktreeError(plain, HostWorktreeError), plain);
    const wtErr = new WslWorktreeError("x", "WORKTREE_NOT_FOUND");
    assert.equal(asHostWorktreeError(wtErr, undefined), wtErr);
    assert.equal(discoverWorktreeErrorCtor({ retry: () => { throw new Error("other"); } }), undefined);
    assert.equal(discoverWorktreeErrorCtor(null), undefined);

    // Build custom harness covering missing config, missing bridge, missing wd.set, and delegation.
    /** @type {string[]} */
    const nextCalls = [];
    /** @type {any} */
    let currentHost = undefined;
    /** @type {string | undefined} */
    let currentLocal = root;
    let throwWd = false;
    /** @type {any} */
    let wdSet = undefined;
    /** @type {any} */
    let bridgeVal = fakeBridge;
    /** @type {any} */
    let stateCreated = null;
    const ctx = {
      get: (/** @type {string} */ name) => {
        if (name === "execHosts") return undefined;
        throw new Error(`unexpected ctx.get(${name})`);
      },
    };
    /** @type {any} */
    const worktrees = {
      config: {},
      sessionState: () => ({ created: stateCreated }),
      retry: () => { throw new HostWorktreeError("not waiting", "WORKTREE_NOT_WAITING"); },
      inspectSource: async () => { nextCalls.push("inspectSource"); return undefined; },
      baseBranches: async () => { nextCalls.push("baseBranches"); return { current: null, defaults: [], local: [], remotes: [] }; },
      create: async () => { nextCalls.push("create"); return created; },
      enter: async () => { nextCalls.push("enter"); return created; },
      exit: async () => { nextCalls.push("exit"); return created; },
      readMissing: async () => { nextCalls.push("readMissing"); return null; },
      restore: async () => { nextCalls.push("restore"); return { path: wtLocal, branchRecreated: false }; },
      continueInProject: async () => { nextCalls.push("continueInProject"); },
      refuseHostInWorktree: async () => { nextCalls.push("refuseHostInWorktree"); },
      removeCheckout: async () => { nextCalls.push("removeCheckout"); return false; },
      assertNewBranch: async () => { nextCalls.push("assertNewBranch"); },
    };
    const wd = {
      get: () => { if (throwWd) throw new Error("wd down"); return currentLocal; },
      host: () => { if (throwWd) throw new Error("wd down"); return currentHost; },
      get set() { return wdSet; },
    };
    const dispose = installWslWorktreeServiceBridge({
      ctx: /** @type {any} */ (ctx),
      worktrees,
      remoteWorkspaceStore: store,
      workingDirectory: wd,
      isWslHostHandle: (hostId) => /^wsl-/iu.test(hostId),
      getBridge: () => bridgeVal,
    });

    const localSession = createRealSession("local", root).session;
    const localAgent = { session: localSession };
    // Non-placeholder local session delegates every method straight to upstream.
    await worktrees.inspectSource(null, undefined);
    await worktrees.baseBranches(localSession, "", undefined);
    await worktrees.create(localAgent, {}, undefined);
    await worktrees.enter(localAgent, { name: "a" }, undefined);
    await worktrees.exit(localAgent, undefined);
    await worktrees.readMissing(localSession, root, undefined);
    await worktrees.restore(localAgent, { path: root, branch: "b", baseCommit: created.baseCommit, repositoryRoot: root }, undefined);
    await worktrees.continueInProject(localAgent, undefined);
    await worktrees.removeCheckout({ path: root, branch: "b", baseCommit: created.baseCommit, repositoryRoot: root }, undefined, () => true);
    await worktrees.assertNewBranch(localSession, "fresh-local", undefined);
    assert.deepEqual(nextCalls, [
      "inspectSource", "baseBranches", "create", "enter", "exit",
      "readMissing", "restore", "continueInProject", "removeCheckout", "assertNewBranch",
    ]);

    // readMissing/restore/continueInProject/removeCheckout delegate for non-WSL marker host.
    nextCalls.length = 0;
    const sshCreated = { path: join(sshStore.placeholder, ".agents", "worktrees", "f"), branch: "f", baseCommit: created.baseCommit, repositoryRoot: sshStore.placeholder };
    stateCreated = sshCreated;
    const sshDispose = installWslWorktreeServiceBridge({
      ctx: /** @type {any} */ (ctx),
      worktrees: { ...worktrees },
      remoteWorkspaceStore: sshStore.store,
      workingDirectory: wd,
      isWslHostHandle: (hostId) => /^wsl-/iu.test(hostId),
      getBridge: () => fakeBridge,
    });
    assert.equal(typeof sshDispose, "function");
    sshDispose();
    // Same delegation via sshCreated path inside `store`? No, check with local host + sshStore directly on fresh service:
    /** @type {any} */
    const sshWorktrees = {
      config: {},
      sessionState: () => ({ created: sshCreated }),
      retry: () => { throw new HostWorktreeError("not waiting", "WORKTREE_NOT_WAITING"); },
      readMissing: async () => { nextCalls.push("ssh:readMissing"); return null; },
      restore: async () => { nextCalls.push("ssh:restore"); return { path: sshCreated.path, branchRecreated: false }; },
      continueInProject: async () => { nextCalls.push("ssh:continueInProject"); },
      removeCheckout: async () => { nextCalls.push("ssh:removeCheckout"); return false; },
    };
    const sshWrapDispose = installWslWorktreeServiceBridge({
      ctx: /** @type {any} */ (ctx),
      worktrees: sshWorktrees,
      remoteWorkspaceStore: sshStore.store,
      workingDirectory: wd,
      isWslHostHandle: (hostId) => /^wsl-/iu.test(hostId),
      getBridge: () => fakeBridge,
    });
    await sshWorktrees.readMissing(localSession, sshCreated.path, undefined);
    await sshWorktrees.restore(localAgent, sshCreated, undefined);
    await sshWorktrees.continueInProject(localAgent, undefined);
    await sshWorktrees.removeCheckout(sshCreated, undefined, () => true);
    assert.deepEqual(nextCalls, ["ssh:readMissing", "ssh:restore", "ssh:continueInProject", "ssh:removeCheckout"]);
    sshWrapDispose();

    // readMissing returns null when queried directory is outside created.path.
    stateCreated = created;
    assert.equal(await worktrees.readMissing(localSession, placeholder, undefined), null);

    // Mismatched hosts across path and repositoryRoot fail closed.
    const mixed = { path: wtLocal, branch: "feat", baseCommit: created.baseCommit, repositoryRoot: otherStore.placeholder };
    stateCreated = mixed;
    await assert.rejects(() => worktrees.readMissing(localSession, wtLocal, undefined), (e) => e instanceof HostWorktreeError && e.code === "WORKTREE_HOST_UNSUPPORTED");
    await assert.rejects(() => worktrees.restore(localAgent, mixed, undefined), (e) => e instanceof HostWorktreeError && e.code === "WORKTREE_HOST_UNSUPPORTED");
    await assert.rejects(() => worktrees.removeCheckout(mixed, undefined, () => true), (e) => e instanceof HostWorktreeError && e.code === "WORKTREE_HOST_UNSUPPORTED");
    stateCreated = created;

    // workingDirectory getter throwing fails closed as WORKTREE_HOST_UNSUPPORTED.
    throwWd = true;
    await assert.rejects(() => worktrees.baseBranches(localSession, "", undefined), (e) => e instanceof HostWorktreeError && e.code === "WORKTREE_HOST_UNSUPPORTED");
    await assert.rejects(() => worktrees.create(localAgent, {}, undefined), (e) => e instanceof HostWorktreeError && e.code === "WORKTREE_HOST_UNSUPPORTED");
    await assert.rejects(() => worktrees.enter(localAgent, { name: "a" }, undefined), (e) => e instanceof HostWorktreeError && e.code === "WORKTREE_HOST_UNSUPPORTED");
    await assert.rejects(() => worktrees.exit(localAgent, undefined), (e) => e instanceof HostWorktreeError && e.code === "WORKTREE_HOST_UNSUPPORTED");
    throwWd = false;

    // Non-WSL workingDirectory.host delegates without touching marker; missing host with marker uses marker host.
    const wslSession = createRealSession("wsl-edge", placeholder).session;
    const wslAgent = { session: wslSession };
    currentLocal = placeholder;
    currentHost = { id: "ssh-other", cwd: remoteRepo };
    nextCalls.length = 0;
    await worktrees.inspectSource(wslSession, undefined);
    assert.deepEqual(nextCalls, ["inspectSource"]);

    // Missing bridge returns WORKTREE_UNAVAILABLE; missing wd.set returns WORKTREE_UNAVAILABLE.
    currentHost = { id: "wsl-ubuntu", cwd: "" };
    bridgeVal = undefined;
    await assert.rejects(() => worktrees.inspectSource(wslSession, undefined), (e) => e instanceof HostWorktreeError && e.code === "WORKTREE_UNAVAILABLE");
    bridgeVal = fakeBridge;
    wdSet = undefined;
    await assert.rejects(() => worktrees.create(wslAgent, {}, undefined), (e) => e instanceof HostWorktreeError && e.code === "WORKTREE_UNAVAILABLE");
    await assert.rejects(() => worktrees.continueInProject(wslAgent, undefined), (e) => e instanceof HostWorktreeError && e.code === "WORKTREE_UNAVAILABLE");

    // continueInProject without maintain: direct run and runMaintenance throwing WORKTREE_SESSION_BUSY.
    /** @type {any[]} */
    const sets = [];
    wdSet = async (/** @type {unknown} */ _a, /** @type {string} */ p, /** @type {unknown} */ _s, /** @type {any} */ h) => { sets.push({ p, h }); };
    await worktrees.continueInProject(wslAgent, undefined);
    assert.deepEqual(sets.at(-1), { p: placeholder, h: { id: "wsl-ubuntu", cwd: remoteRepo } });
    await assert.rejects(
      () => worktrees.continueInProject({ session: wslSession, runMaintenance: async () => { throw new Error("turn active"); } }, undefined),
      (e) => e instanceof HostWorktreeError && e.code === "WORKTREE_SESSION_BUSY",
    );

    // refuseHostInWorktree: path === null uses current wd; relative path resolves against current wd.
    nextCalls.length = 0;
    await worktrees.refuseHostInWorktree(wslAgent, null, undefined, { id: "wsl-ubuntu", cwd: remoteRepo });
    await worktrees.refuseHostInWorktree(wslAgent, ".agents/worktrees/feat", undefined, { id: "wsl-ubuntu", cwd: wtRemote });
    assert.deepEqual(nextCalls, []);

    // Host set to wsl-* without a marker delegates cleanly.
    currentLocal = root;
    currentHost = { id: "wsl-ubuntu", cwd: remoteRepo };
    const plainSession = createRealSession("no-marker", root).session;
    await worktrees.inspectSource(plainSession, undefined);
    assert.deepEqual(nextCalls, ["inspectSource"]);

    // Broken marker fails closed across readMissing, restore, continueInProject, removeCheckout, and host-set inspectSource.
    writeFileSync(join(store, `${id}.json`), "{broken");
    currentLocal = placeholder;
    currentHost = { id: "wsl-ubuntu", cwd: remoteRepo };
    await assert.rejects(() => worktrees.inspectSource(wslSession, undefined), (e) => e instanceof HostWorktreeError && e.code === "WORKTREE_HOST_UNSUPPORTED");
    await assert.rejects(() => worktrees.readMissing(wslSession, wtLocal, undefined), (e) => e instanceof HostWorktreeError && e.code === "WORKTREE_HOST_UNSUPPORTED");
    await assert.rejects(() => worktrees.restore(wslAgent, created, undefined), (e) => e instanceof HostWorktreeError && e.code === "WORKTREE_HOST_UNSUPPORTED");
    await assert.rejects(() => worktrees.continueInProject(wslAgent, undefined), (e) => e instanceof HostWorktreeError && e.code === "WORKTREE_HOST_UNSUPPORTED");
    await assert.rejects(() => worktrees.removeCheckout(created, undefined, () => true), (e) => e instanceof HostWorktreeError && e.code === "WORKTREE_HOST_UNSUPPORTED");
    nextCalls.length = 0;
    await worktrees.refuseHostInWorktree(wslAgent, wtLocal, undefined, { id: "wsl-ubuntu", cwd: wtRemote });
    assert.deepEqual(nextCalls, ["refuseHostInWorktree"]);
    await assert.rejects(() => worktrees.assertNewBranch(wslSession, "x", undefined), (e) => e instanceof HostWorktreeError && e.code === "WORKTREE_HOST_UNSUPPORTED");

    // Placeholder materialization refuses escape outside localRoot and cleanup preserves non-empty dirs.
    await assert.rejects(
      () => ensureLocalWorktreePlaceholderDir(placeholder, join(root, "escape")),
      (e) => e instanceof WslWorktreeError && e.code === "WORKTREE_OUTSIDE_WORKSPACE",
    );
    await assert.rejects(
      () => ensureLocalWorktreePlaceholderDir(join(root, "missing-root"), join(root, "missing-root", "wt")),
      (e) => e instanceof WslWorktreeError && e.code === "WORKTREE_OUTSIDE_WORKSPACE",
    );
    const keepDir = join(placeholder, ".agents", "worktrees", "non-empty");
    mkdirSync(keepDir, { recursive: true });
    writeFileSync(join(keepDir, "keep.txt"), "keep\n");
    await cleanupEmptyLocalWorktreePlaceholderDir(placeholder, keepDir);
    assert.equal(existsSync(keepDir), true, "non-empty placeholder directory is kept");

    dispose();
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
