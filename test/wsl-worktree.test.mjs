/** @file Tests for the Layer B WSL worktree bridge (daemon git + host cwd switching). */
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { apply, rewriteTerminalOpenArgs } from "../lib/run-code-guard.js";
import {
  generatedWorktreeName,
  isRelativeWorktreeName,
  parseWorktreeList,
  WSL_WORKTREE_TOOLS,
  WslWorktreeBridge,
  WslWorktreeError,
} from "../lib/wsl-worktree.js";

test("worktree name validation, generated names, and porcelain parsing are pure", () => {
  assert.equal(isRelativeWorktreeName("feat"), true);
  assert.equal(isRelativeWorktreeName("team/feat-1"), true);
  assert.equal(isRelativeWorktreeName("../escape"), false);
  assert.equal(isRelativeWorktreeName("/abs"), false);
  assert.equal(isRelativeWorktreeName("-option"), false);
  assert.equal(isRelativeWorktreeName("a\\b"), false);
  assert.equal(isRelativeWorktreeName("a:b"), false);
  assert.equal(isRelativeWorktreeName(""), false);
  assert.match(generatedWorktreeName("session-12345678-1234-1234-1234-1234567890ab"), /^dsh-12345678-[0-9a-f]{4}$/u);
  assert.match(generatedWorktreeName("no-uuid"), /^dsh-[0-9a-f]{8}$/u);
  const parsed = parseWorktreeList("worktree /repo\0HEAD abc\0branch refs/heads/main\0\0worktree /repo/.agents/worktrees/feat\0HEAD def\0branch refs/heads/feat\0\0");
  assert.deepEqual(parsed.map((entry) => entry.path), ["/repo", "/repo/.agents/worktrees/feat"]);
  assert.equal(parsed[1]?.fields.includes("branch refs/heads/feat"), true);
});

const integrationSkip = process.platform === "win32"
  ? "POSIX worktree host-cwd semantics are tested on Linux/macOS; Windows runs the pure tests"
  : false;

function makeRepo() {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "dsh-wsl-worktree-")));
  const repo = join(root, "repo");
  mkdirSync(repo);
  execFileSync("git", ["init", "-q"], { cwd: repo });
  execFileSync("git", ["config", "user.email", "test@example.invalid"], { cwd: repo });
  execFileSync("git", ["config", "user.name", "test"], { cwd: repo });
  writeFileSync(join(repo, "README.md"), "base\n");
  execFileSync("git", ["add", "."], { cwd: repo });
  execFileSync("git", ["commit", "-qm", "base"], { cwd: repo });
  const baseCommit = execFileSync("git", ["rev-parse", "HEAD"], { cwd: repo, encoding: "utf8" }).trim();
  return { root, repo, baseCommit };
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
            path: (await import("node:path")).posix,
            cwd: "/",
            signal: options?.signal ?? new AbortController().signal,
            exec,
          });
        };
      },
    },
  };
}

function setup(/** @type {{ delayWorkingDirectory?: boolean }} */ options = {}) {
  const { root, repo, baseCommit } = makeRepo();
  const store = join(root, "store");
  const id = "0123456789abcdef";
  const placeholder = join(store, id, "repo");
  mkdirSync(placeholder, { recursive: true });
  writeFileSync(join(store, `${id}.json`), JSON.stringify({ host: "wsl-ubuntu", cwd: repo, directory: "repo" }));
  /** @type {any[]} */
  const registered = [];
  const tools = {
    register(/** @type {any} */ tool) { registered.push(tool); return () => {}; },
    include() { return () => {}; },
  };
  /** @type {Function | undefined} */
  let hook;
  const hosts = fakeExecHosts();
  /** @type {{ cwd: string }} */
  const state = { cwd: repo };
  let policyMode = "workspace-write";
  /** @type {Array<{ id: string; cwd: string }>} */
  const hostSwitches = [];
  const workingDirectoryService = {
    host: (/** @type {{ id?: string }} */ session) => session.id === "ssh"
      ? { id: "ssh-build", cwd: "/srv/app" }
      : session.id === "win"
        ? undefined
        : { id: "wsl-ubuntu", cwd: state.cwd },
    get: (/** @type {{ id?: string }} */ session) => session.id === "win" || session.id === "ssh" ? "C:\\proj" : placeholder,
  };
  let workingDirectoryReady = options.delayWorkingDirectory !== true;
  const ctx = {
    inject: (/** @type {readonly string[]} */ deps, /** @type {(scope: any) => void} */ cb) => {
      if (deps.includes("tools")) cb({ get: (/** @type {string} */ name) => name === "tools" ? tools : undefined });
    },
    effect: () => {},
    on: (/** @type {string} */ name, /** @type {Function} */ fn) => { if (name === "tools/pre-execute") hook = fn; },
    get: (/** @type {string} */ name) => {
      if (name === "workingDirectory") return workingDirectoryReady ? workingDirectoryService : undefined;
      if (name === "execHostPolicy") return {
        setCurrentHost: async (/** @type {unknown} */ _agent, /** @type {{ id: string; cwd: string }} */ target) => {
          hostSwitches.push({ id: target.id, cwd: target.cwd });
          state.cwd = target.cwd;
        },
      };
      if (name === "sandboxPolicy") return {
        resolve: () => ({ mode: policyMode }),
      };
      if (name === "execHosts") return hosts.registry;
      return undefined;
    },
  };
  let originalEnterCalls = 0;
  let originalExitCalls = 0;
  apply(/** @type {any} */ (ctx), { remoteWorkspaceStore: store });
  tools.register({
    name: "enter_worktree",
    execute: async () => { originalEnterCalls += 1; return { original: "enter" }; },
  });
  tools.register({
    name: "exit_worktree",
    execute: async () => { originalExitCalls += 1; return { original: "exit" }; },
  });
  const byName = new Map(registered.map((tool) => [tool.name, tool]));
  const sessionId = "session-12345678-1234-1234-1234-1234567890ab";
  const execFor = (/** @type {string} */ idKind) => ({
    agent: { session: { id: idKind === "wsl" ? sessionId : idKind, header: { cwd: idKind === "wsl" ? placeholder : "C:\\proj" } } },
    signal: new AbortController().signal,
  });
  return {
    root, repo, baseCommit, store, placeholder, state, hosts,
    registered, byName, hostSwitches, execFor,
    hook: () => hook,
    setPolicyMode(/** @type {string} */ mode) { policyMode = mode; },
    enableWorkingDirectory() { workingDirectoryReady = true; },
    originalCalls: () => ({ enter: originalEnterCalls, exit: originalExitCalls }),
    cleanup() { rmSync(root, { recursive: true, force: true }); },
  };
}

test("worktree bridge resolves a workingDirectory service that registers after run-code-guard loads", { skip: integrationSkip }, async () => {
  const env = setup({ delayWorkingDirectory: true });
  try {
    env.enableWorkingDirectory();
    const enter = env.byName.get("enter_worktree");
    const exit = env.byName.get("exit_worktree");
    const execWsl = env.execFor("wsl");
    const created = await enter.execute({ name: "delayed-service" }, execWsl);
    assert.equal(created.created, true);
    assert.equal(env.state.cwd, created.path);
    const left = await exit.execute({}, execWsl);
    assert.equal(left.path, created.path);
    assert.equal(left.repositoryRoot, env.repo);
    assert.equal(env.state.cwd, env.repo, "exit sees the updated host cwd, not the marker fallback root");
  } finally {
    env.cleanup();
  }
});

test("Layer B enter_worktree creates a distro worktree and switches host cwd; exit returns to the source repo", { skip: integrationSkip }, async () => {
  const env = setup();
  try {
    assert.deepEqual([...WSL_WORKTREE_TOOLS].sort(), ["enter_worktree", "exit_worktree"]);
    for (const tool of env.byName.values()) assert.equal(tool.host, "independent");
    const enter = env.byName.get("enter_worktree");
    const exit = env.byName.get("exit_worktree");
    const execWsl = env.execFor("wsl");
    const worktree = join(env.repo, ".agents", "worktrees", "feat");

    const created = await enter.execute({ name: "feat" }, execWsl);
    assert.equal(created.created, true);
    assert.equal(created.path, worktree);
    assert.equal(created.branch, "feat");
    assert.equal(created.repositoryRoot, env.repo);
    assert.equal(created.baseCommit, env.baseCommit);
    assert.equal(existsSync(worktree), true);
    assert.equal(readFileSync(join(env.repo, ".agents", "worktrees", ".gitignore"), "utf8"), "*\n");
    assert.equal(execFileSync("git", ["-C", worktree, "symbolic-ref", "--short", "HEAD"], { encoding: "utf8" }).trim(), "feat");
    assert.equal(env.state.cwd, worktree);
    assert.deepEqual(env.hostSwitches.at(-1), { id: "wsl-ubuntu", cwd: worktree });
    assert.deepEqual(env.originalCalls(), { enter: 0, exit: 0 });

    // Daemon calls carry the Session sandbox confinement mode and workspace root.
    assert.ok(env.hosts.calls.some((call) => call.options?.sandbox?.mode === "workspace-write" && call.options?.sandbox?.workspaceRoot === env.repo));
    assert.ok(env.hosts.calls.every((call) => call.options?.sandbox?.workspaceRoot === env.repo));

    const left = await exit.execute({}, execWsl);
    assert.equal("created" in left, false, "exit_worktree result matches the upstream schema without a created field");
    assert.equal(left.path, worktree);
    assert.equal(left.branch, "feat");
    assert.equal(left.repositoryRoot, env.repo);
    assert.equal(left.baseCommit, env.baseCommit);
    assert.equal(env.state.cwd, env.repo);
    assert.equal(existsSync(worktree), true, "exit leaves the worktree and branch in place");
    assert.deepEqual(env.originalCalls(), { enter: 0, exit: 0 });
  } finally {
    env.cleanup();
  }
});

test("enter_worktree re-enters an existing registered worktree and creates generated names", { skip: integrationSkip }, async () => {
  const env = setup();
  try {
    const enter = env.byName.get("enter_worktree");
    const exit = env.byName.get("exit_worktree");
    const execWsl = env.execFor("wsl");
    const first = await enter.execute({ name: "feat" }, execWsl);
    await exit.execute({}, execWsl);
    const existing = await enter.execute({ name: "feat" }, execWsl);
    assert.equal(existing.created, false);
    assert.equal(existing.path, first.path);
    assert.equal(existing.branch, "feat");
    assert.equal(existing.repositoryRoot, env.repo);
    assert.equal(env.state.cwd, first.path);
    await exit.execute({}, execWsl);

    const generated = await enter.execute({}, execWsl);
    assert.equal(generated.created, true);
    assert.match(String(generated.branch), /^dsh-12345678-[0-9a-f]{4}$/u);
    assert.equal(generated.path, join(env.repo, ".agents", "worktrees", String(generated.branch)));
    assert.equal(env.state.cwd, generated.path);
    await exit.execute({}, execWsl);
    assert.equal(env.originalCalls().enter, 0);
  } finally {
    env.cleanup();
  }
});

test("worktree bridge validates names, duplicate branches, read-only policy, and non-WSL sessions", { skip: integrationSkip }, async () => {
  const env = setup();
  try {
    const enter = env.byName.get("enter_worktree");
    const exit = env.byName.get("exit_worktree");
    const execWsl = env.execFor("wsl");

    await assert.rejects(
      () => enter.execute({ name: "../escape" }, execWsl),
      (error) => error instanceof WslWorktreeError && error.code === "WORKTREE_INVALID_ARGUMENT",
    );
    await assert.rejects(
      () => enter.execute({ name: "ok", from: "no-such-revision" }, execWsl),
      (error) => error instanceof WslWorktreeError && error.code === "WORKTREE_INVALID_ARGUMENT",
    );
    await assert.rejects(
      () => exit.execute({}, execWsl),
      (error) => error instanceof WslWorktreeError && error.code === "WORKTREE_NOT_ENTERED",
    );

    await enter.execute({ name: "feat" }, execWsl);
    await exit.execute({}, execWsl);
    await assert.rejects(
      () => enter.execute({ name: "feat", from: "HEAD" }, execWsl),
      (error) => error instanceof WslWorktreeError && error.code === "WORKTREE_ALREADY_EXISTS",
    );

    env.setPolicyMode("read-only");
    await assert.rejects(
      () => enter.execute({ name: "readonly-new" }, execWsl),
      (error) => error instanceof WslWorktreeError && error.code === "WORKTREE_SANDBOX_DENIED",
    );
    // Entering an existing worktree changes no Git state, so read-only allows it.
    const entered = await enter.execute({ name: "feat" }, execWsl);
    assert.equal(entered.created, false);
    await exit.execute({}, execWsl);
    env.setPolicyMode("workspace-write");

    const local = await enter.execute({ name: "local" }, env.execFor("win"));
    assert.deepEqual(local, { original: "enter" });
    const localExit = await exit.execute({}, env.execFor("win"));
    assert.deepEqual(localExit, { original: "exit" });
    await assert.rejects(
      () => enter.execute({ name: "ssh" }, env.execFor("ssh")),
      (error) => error instanceof WslWorktreeError && error.code === "WORKTREE_HOST_UNSUPPORTED",
    );
    assert.deepEqual(env.originalCalls(), { enter: 1, exit: 1 });

    const hook = env.hook();
    assert.ok(hook !== undefined);
    const next = async () => ({ kind: "allow" });
    assert.equal((await hook({ name: "enter_worktree", agent: execWsl.agent }, next)).kind, "allow");
    assert.equal((await hook({ name: "exit_worktree", agent: env.execFor("win").agent }, next)).kind, "allow");
    const sshDenied = await hook({ name: "enter_worktree", agent: env.execFor("ssh").agent }, next);
    assert.equal(sshDenied.kind, "deny");
    assert.match(sshDenied.reason, /ssh-build/u);
    assert.match(sshDenied.reason, /worktree/u);
  } finally {
    env.cleanup();
  }
});

/** @param {{ get?: (name: string) => unknown, timeoutMs?: number }} [options] */
function directBridge(options = {}) {
  const ctx = { get: options.get ?? (() => undefined) };
  const execHosts = {
    handle: (/** @type {string} */ name) => name,
    define: (/** @type {Function} */ fn) => fn,
  };
  return /** @type {any} */ (new WslWorktreeBridge(/** @type {any} */ ({
    ctx,
    execHosts,
    handleId: "wsl-ubuntu",
    timeoutMs: options.timeoutMs ?? 1000,
  })));
}

/** @param {string} stdout */
function gitOk(stdout) {
  return { exitCode: 0, signal: null, stdout, stderr: "", stdoutTruncated: false, stderrTruncated: false };
}

const worktreeAgent = { session: { id: "session-12345678-1234-1234-1234-1234567890ab" } };
const worktreeBinding = { hostCwd: "/repo", workspaceRoot: "/repo" };

test("worktree bridge reports policy, binding, host-cwd, and repository-root failures", async () => {
  const bridge = directBridge();
  assert.throws(() => bridge.resolvePolicyMode(worktreeAgent), (error) => error instanceof WslWorktreeError && error.code === "WORKTREE_SANDBOX_UNAVAILABLE");
  const throwingPolicy = directBridge({ get: (name) => name === "sandboxPolicy" ? { resolve() { throw new Error("policy exploded"); } } : undefined });
  assert.throws(() => throwingPolicy.resolvePolicyMode(worktreeAgent), (error) => error instanceof WslWorktreeError && /policy exploded/u.test(error.message));
  const stringPolicy = directBridge({ get: (name) => name === "sandboxPolicy" ? { resolve() { throw "string policy failure"; } } : undefined });
  assert.throws(() => stringPolicy.resolvePolicyMode(worktreeAgent), (error) => error instanceof WslWorktreeError && /string policy failure/u.test(error.message));
  const unsupportedMode = directBridge({ get: (name) => name === "sandboxPolicy" ? { resolve: () => ({ mode: "bogus" }) } : undefined });
  assert.throws(() => unsupportedMode.resolvePolicyMode(worktreeAgent), (error) => error instanceof WslWorktreeError && /unsupported sandbox mode/u.test(error.message));
  const throwingCtx = directBridge({ get() { throw new Error("ctx down"); } });
  assert.throws(() => throwingCtx.resolvePolicyMode(worktreeAgent), (error) => error instanceof WslWorktreeError && error.code === "WORKTREE_SANDBOX_UNAVAILABLE");

  await assert.rejects(() => directBridge().setHostCwd(worktreeAgent, "/repo/wt"), (error) => error instanceof WslWorktreeError && error.code === "WORKTREE_UNAVAILABLE");

  assert.throws(() => bridge.assertBinding({ hostCwd: "C:\\proj", workspaceRoot: "/repo" }), (error) => error instanceof WslWorktreeError && error.code === "WORKTREE_HOST_UNSUPPORTED");
  assert.throws(() => bridge.assertBinding({ hostCwd: "/repo", workspaceRoot: "relative" }), (error) => error instanceof WslWorktreeError && error.code === "WORKTREE_HOST_UNSUPPORTED");
  assert.deepEqual(bridge.assertBinding({ hostCwd: "/repo/./wt", workspaceRoot: "/repo/./" }), { hostCwd: "/repo/wt", workspaceRoot: "/repo/" });

  bridge.gitRun = async () => gitOk("/other\n");
  await assert.rejects(() => bridge.requireRepositoryRoot("/repo", "/repo"), (error) => error instanceof WslWorktreeError && error.code === "WORKTREE_OUTSIDE_WORKSPACE");
  bridge.gitRun = async () => gitOk("relative\n");
  await assert.rejects(() => bridge.requireRepositoryRoot("/repo", "/repo"), (error) => error instanceof WslWorktreeError && error.code === "WORKTREE_NOT_A_CHECKOUT");

  const exitBridge = directBridge();
  exitBridge.resolvePolicyMode = () => "workspace-write";
  exitBridge.gitRun = async () => gitOk("/repo\n");
  await assert.rejects(() => exitBridge.exitWorktree(worktreeAgent, worktreeBinding), (error) => error instanceof WslWorktreeError && error.code === "WORKTREE_NOT_ENTERED");
  exitBridge.fileRun = async (/** @type {unknown} */ _handle, /** @type {any} */ args) => args.op === "realpath" ? { ok: true, path: args.path } : { ok: false };
  exitBridge.gitRun = async (/** @type {unknown} */ _handle, /** @type {any} */ payload) => payload.args[0] === "worktree" && payload.args[1] === "list"
    ? gitOk("worktree /repo\0HEAD 111\0branch refs/heads/main\0\0")
    : gitOk("/repo\n");
  await assert.rejects(
    () => exitBridge.exitWorktree(worktreeAgent, { hostCwd: "/repo/.agents/worktrees/ghost", workspaceRoot: "/repo" }),
    (error) => error instanceof WslWorktreeError && error.code === "WORKTREE_NOT_ENTERED" && /no registered worktree/u.test(error.message),
  );
});

test("worktree bridge classifies git/file timeouts, aborts, truncation, and non-zero exits", async () => {
  const bridge = directBridge({ timeoutMs: 20 });
  const abortedError = new AbortController();
  abortedError.abort(new Error("user cancel"));
  bridge.gitRun = async () => { throw new Error("killed"); };
  await assert.rejects(() => bridge.runGit(["status"], "/repo", "read-only", "/repo", abortedError.signal), (error) => error instanceof Error && error.message === "user cancel");
  const abortedString = new AbortController();
  abortedString.abort("plain cancel");
  await assert.rejects(() => bridge.runGit(["status"], "/repo", "read-only", "/repo", abortedString.signal), (error) => error instanceof Error && error.name === "AbortError" && error.message === "plain cancel");
  const timedOut = directBridge({ timeoutMs: 5 });
  timedOut.gitRun = async () => { await new Promise((resolve) => setTimeout(resolve, 30)); throw new Error("late"); };
  await assert.rejects(() => timedOut.runGit(["status"], "/repo", "read-only", "/repo"), (error) => error instanceof WslWorktreeError && error.code === "WORKTREE_TIMEOUT");
  bridge.gitRun = async () => { throw new Error("git down"); };
  await assert.rejects(() => bridge.runGit(["status"], "/repo", "read-only", "/repo"), (error) => error instanceof WslWorktreeError && error.code === "WORKTREE_COMMAND_FAILED" && /git down/u.test(error.message));
  bridge.gitRun = async () => { throw "raw git failure"; };
  await assert.rejects(() => bridge.runGit(["status"], "/repo", "read-only", "/repo"), (error) => error instanceof WslWorktreeError && /raw git failure/u.test(error.message));
  bridge.gitRun = async () => ({ exitCode: 0, signal: null, stdout: "x", stderr: "", stdoutTruncated: true, stderrTruncated: false });
  await assert.rejects(() => bridge.runGit(["status"], "/repo", "read-only", "/repo"), (error) => error instanceof WslWorktreeError && error.code === "WORKTREE_OUTPUT_TOO_LARGE");
  bridge.gitRun = async () => ({ exitCode: null, signal: "SIGKILL", stdout: "", stderr: "killed by signal", stdoutTruncated: false, stderrTruncated: false });
  await assert.rejects(() => bridge.runGit(["status"], "/repo", "read-only", "/repo"), (error) => error instanceof WslWorktreeError && /failed by signal: killed by signal/u.test(error.message));
  bridge.gitRun = async () => ({ exitCode: 3, signal: null, stdout: "", stderr: "", stdoutTruncated: false, stderrTruncated: false });
  await assert.rejects(() => bridge.runGit(["status"], "/repo", "read-only", "/repo"), (error) => error instanceof WslWorktreeError && /failed with exit code 3$/u.test(error.message));
  const allowedExit = await bridge.runGit(["status"], "/repo", "read-only", "/repo", undefined, [0, 3]);
  assert.equal(allowedExit.exitCode, 3);

  const fileBridge = directBridge({ timeoutMs: 20 });
  fileBridge.fileRun = async () => { throw new Error("file down"); };
  await assert.rejects(() => fileBridge.runFile({ op: "lstat", path: "/repo/a" }, "read-only", "/repo"), (error) => error instanceof WslWorktreeError && error.code === "WORKTREE_COMMAND_FAILED" && /file down/u.test(error.message));
  fileBridge.fileRun = async () => { throw "raw file failure"; };
  await assert.rejects(() => fileBridge.runFile({ op: "lstat", path: "/repo/a" }, "read-only", "/repo"), (error) => error instanceof WslWorktreeError && /raw file failure/u.test(error.message));
  fileBridge.fileRun = async () => { throw new Error("canceled"); };
  const fileAbort = new AbortController();
  fileAbort.abort(new Error("file cancel"));
  await assert.rejects(() => fileBridge.runFile({ op: "lstat", path: "/repo/a" }, "read-only", "/repo", fileAbort.signal), (error) => error instanceof Error && error.message === "file cancel");
  const fileAbortString = new AbortController();
  fileAbortString.abort("plain file cancel");
  await assert.rejects(() => fileBridge.runFile({ op: "lstat", path: "/repo/a" }, "read-only", "/repo", fileAbortString.signal), (error) => error instanceof Error && error.name === "AbortError" && error.message === "plain file cancel");
  const fileTimeout = directBridge({ timeoutMs: 5 });
  fileTimeout.fileRun = async () => { await new Promise((resolve) => setTimeout(resolve, 30)); throw new Error("late"); };
  await assert.rejects(() => fileTimeout.runFile({ op: "lstat", path: "/repo/a" }, "read-only", "/repo"), (error) => error instanceof WslWorktreeError && error.code === "WORKTREE_TIMEOUT");

  // The constructor's file run maps daemon fs errors to stable codes.
  const rawFile = directBridge();
  const failingFs = {
    lstat: async () => { throw Object.assign(new Error("missing"), { code: "ENOENT" }); },
    realpath: async () => { throw new Error("no code"); },
    mkdir: async () => { throw Object.assign(new Error("denied"), { code: "EACCES" }); },
    stat: async () => ({ isDirectory: () => false }),
    writeFile: async () => {},
  };
  assert.deepEqual(await rawFile.fileRun({ op: "lstat", path: "/repo/a" }, { fs: failingFs, path: join, cwd: "/" }), { ok: false, code: "ENOENT" });
  failingFs.lstat = async () => { throw new Error("no code"); };
  assert.deepEqual(await rawFile.fileRun({ op: "lstat", path: "/repo/a" }, { fs: failingFs, path: join, cwd: "/" }), { ok: false, code: "FS_IO_ERROR" });
  assert.deepEqual(await rawFile.fileRun({ op: "lstat" }, { fs: failingFs, path: join, cwd: "/" }), { ok: false, code: "FS_IO_ERROR" });
  assert.deepEqual(await rawFile.fileRun({ op: "realpath", path: "/repo/a" }, { fs: failingFs, path: join, cwd: "/" }), { ok: false, code: "FS_IO_ERROR" });
  assert.deepEqual(await rawFile.fileRun({ op: "realpath" }, { fs: failingFs, path: join, cwd: "/" }), { ok: false, code: "FS_IO_ERROR" });
  failingFs.realpath = async () => { throw Object.assign(new Error("gone"), { code: "ENOENT" }); };
  assert.deepEqual(await rawFile.fileRun({ op: "realpath", path: "/repo/a" }, { fs: failingFs, path: join, cwd: "/" }), { ok: false, code: "ENOENT" });
  assert.deepEqual(await rawFile.fileRun({ op: "prepare", destination: "/repo/wt" }, { fs: failingFs, path: join, cwd: "/" }), { ok: false, code: "FS_IO_ERROR" });
  assert.deepEqual(await rawFile.fileRun({ op: "prepare", poolPath: "/repo/pool", destination: "/repo/wt" }, { fs: failingFs, path: { dirname: () => "/repo", join: () => "/repo/pool/.gitignore" }, cwd: "/" }), { ok: false, code: "EACCES" });
  failingFs.mkdir = async () => { throw "raw mkdir failure"; };
  assert.deepEqual(await rawFile.fileRun({ op: "prepare", poolPath: "/repo/pool", destination: "/repo/wt" }, { fs: failingFs, path: { dirname: () => "/repo", join: () => "/repo/pool/.gitignore" }, cwd: "/" }), { ok: false, code: "FS_IO_ERROR" });
  assert.deepEqual(await rawFile.fileRun({ op: "unknown" }, { fs: failingFs, path: join, cwd: "/" }), { ok: false, code: "FS_IO_ERROR" });
});

test("worktree bridge rejects missing bases, occupied paths, allocation failures, and partial checkouts", async () => {
  /**
   * @param {{ name: string, prepare?: { ok: boolean, code?: string, path?: string }, onPrepare?: () => void, lstat?: { ok: boolean }, worktreeList?: string, verifyBase?: string, addFailure?: { exitCode: number, stderr: string }, addThrowsOnAbort?: boolean, failSecondCandidateRealpath?: boolean }} options
   */
  function scripted(options) {
    const bridge = directBridge();
    bridge.resolvePolicyMode = () => "workspace-write";
    bridge.setHostCwd = async () => {};
    const pool = "/repo/.agents/worktrees";
    const candidate = `${pool}/${options.name}`;
    const lstat = options.lstat ?? { ok: false };
    const prepare = options.prepare ?? { ok: true, path: candidate };
    let candidateRealpaths = 0;
    bridge.gitRun = async (/** @type {unknown} */ _handle, /** @type {any} */ payload, /** @type {any} */ runnerOptions) => {
      const args = /** @type {string[]} */ (payload.args);
      if (args[0] === "rev-parse" && args[1] === "--show-toplevel") return gitOk("/repo\n");
      if (args[0] === "worktree" && args[1] === "list") return gitOk(options.worktreeList ?? "worktree /repo\0HEAD 111\0branch refs/heads/main\0\0");
      if (args[0] === "check-ref-format") return gitOk("");
      if (args[0] === "rev-parse" && args[1] === "--verify") return gitOk(options.verifyBase ?? "base123\n");
      if (args[0] === "show-ref") return { ...gitOk(""), exitCode: 1 };
      if (args.includes("add")) {
        if (options.addThrowsOnAbort === true) {
          if (runnerOptions?.signal?.aborted === true) throw new Error("killed after allocation");
          return gitOk("");
        }
        const failure = options.addFailure ?? { exitCode: 0, stderr: "" };
        return { exitCode: failure.exitCode, signal: null, stdout: "", stderr: failure.stderr, stdoutTruncated: false, stderrTruncated: false };
      }
      if (args.includes("reset")) return gitOk("");
      return gitOk("");
    };
    bridge.fileRun = async (/** @type {unknown} */ _handle, /** @type {any} */ args) => {
      if (args.op === "realpath") {
        if (args.path === candidate) {
          candidateRealpaths += 1;
          if (options.failSecondCandidateRealpath === true && candidateRealpaths >= 2) return { ok: false };
        }
        return { ok: true, path: args.path };
      }
      if (args.op === "lstat") return lstat;
      if (args.op === "prepare") {
        options.onPrepare?.();
        return prepare;
      }
      return { ok: false };
    };
    return { bridge, candidate };
  }

  // Public enterExistingWorktree rejects '..' before running git.
  const direct = scripted({ name: "feat" });
  await assert.rejects(
    () => direct.bridge.enterExisting(worktreeAgent, worktreeBinding, "../escape", new AbortController().signal),
    (error) => error instanceof WslWorktreeError && error.code === "WORKTREE_INVALID_ARGUMENT" && /relative path inside the worktree pool/u.test(error.message),
  );

  // A registered worktree whose realpath fails after listing is reported as missing.
  const missingTarget = scripted({
    name: "feat",
    worktreeList: "worktree /repo\0HEAD 111\0branch refs/heads/main\0\0worktree /repo/.agents/worktrees/feat\0HEAD 222\0branch refs/heads/feat\0\0",
    failSecondCandidateRealpath: true,
  });
  await assert.rejects(
    () => missingTarget.bridge.enterExisting(worktreeAgent, worktreeBinding, "feat", new AbortController().signal),
    (error) => error instanceof WslWorktreeError && error.code === "WORKTREE_NOT_FOUND" && /cannot resolve worktree/u.test(error.message),
  );

  const emptyBase = scripted({ name: "empty-base", verifyBase: "\n" });
  await assert.rejects(() => emptyBase.bridge.createCheckout(worktreeAgent, worktreeBinding, { name: "empty-base" }), (error) => error instanceof WslWorktreeError && error.code === "WORKTREE_COMMAND_FAILED" && /empty base commit/u.test(error.message));

  const occupied = scripted({ name: "taken", lstat: { ok: true } });
  await assert.rejects(() => occupied.bridge.createCheckout(worktreeAgent, worktreeBinding, { name: "taken" }), (error) => error instanceof WslWorktreeError && error.code === "WORKTREE_ALREADY_EXISTS" && /path already exists/u.test(error.message));

  const raced = scripted({ name: "raced", prepare: { ok: false, code: "EEXIST" } });
  await assert.rejects(() => raced.bridge.createCheckout(worktreeAgent, worktreeBinding, { name: "raced" }), (error) => error instanceof WslWorktreeError && error.code === "WORKTREE_ALREADY_EXISTS");

  const full = scripted({ name: "full", prepare: { ok: false, code: "ENOSPC" } });
  await assert.rejects(() => full.bridge.createCheckout(worktreeAgent, worktreeBinding, { name: "full" }), (error) => error instanceof WslWorktreeError && error.code === "WORKTREE_COMMAND_FAILED" && /ENOSPC/u.test(error.message));

  const addFailed = scripted({ name: "add-fails", addFailure: { exitCode: 1, stderr: "add exploded" } });
  await assert.rejects(() => addFailed.bridge.createCheckout(worktreeAgent, worktreeBinding, { name: "add-fails" }), (error) => error instanceof WslWorktreeError && error.code === "WORKTREE_COMMAND_FAILED" && /Could not finish worktree add-fails.*add exploded/u.test(error.message));

  const abort = new AbortController();
  const abortedAdd = scripted({
    name: "abort-add",
    addThrowsOnAbort: true,
    onPrepare: () => abort.abort("cancel after allocation"),
  });
  await assert.rejects(
    () => abortedAdd.bridge.createCheckout(worktreeAgent, worktreeBinding, { name: "abort-add" }, abort.signal),
    (error) => error instanceof Error && error.name === "AbortError" && /Could not finish worktree/u.test(error.message),
  );

  const valid = scripted({ name: "ok", addFailure: { exitCode: 0, stderr: "" } });
  const created = await valid.bridge.createCheckout(worktreeAgent, worktreeBinding, { name: "ok" });
  assert.equal(created.created, true);
  assert.equal(created.branch, "ok");
});

test("rewriteTerminalOpenArgs inside a Layer B worktree subpath does not double the pool path", () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "dsh-wt-term-")));
  const store = join(root, "store");
  const id = "0123456789abcdef";
  const localRoot = join(store, id, "repo");
  const worktreeLocal = join(localRoot, ".agents", "worktrees", "feat");
  mkdirSync(localRoot, { recursive: true });
  writeFileSync(join(store, `${id}.json`), JSON.stringify({ host: "wsl-ubuntu", cwd: "/home/u/repo", directory: "repo" }));
  try {
    const exec = { agent: { session: { header: { cwd: localRoot } } } };
    const wd = { get: () => worktreeLocal };
    const inside = /** @type {{ cwd: string }} */ (rewriteTerminalOpenArgs(
      /** @type {any} */ ({ get: () => undefined }),
      { remoteWorkspaceStore: store },
      wd,
      { cwd: "/home/u/repo/.agents/worktrees/feat/src" },
      exec,
    ));
    assert.equal(inside.cwd, "src");
    const same = /** @type {{ cwd: string }} */ (rewriteTerminalOpenArgs(
      /** @type {any} */ ({ get: () => undefined }),
      { remoteWorkspaceStore: store },
      wd,
      { cwd: "/home/u/repo/.agents/worktrees/feat" },
      exec,
    ));
    assert.equal(same.cwd, ".");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("enter_worktree with workingDirectory.set updates local subpath and host cwd while returning POSIX paths", { skip: integrationSkip }, async () => {
  const { repo, root, store, placeholder, hosts } = setup();
  try {
    /** @type {any[]} */
    const registered = [];
    const tools = {
      register(/** @type {any} */ tool) { registered.push(tool); return () => {}; },
      include() { return () => {}; },
    };
    /** @type {Array<{ path: string; host: { id: string; cwd: string } | null | undefined }>} */
    const sets = [];
    const state = { local: placeholder, host: { id: "wsl-ubuntu", cwd: repo } };
    const ctx = {
      inject: (/** @type {readonly string[]} */ deps, /** @type {(scope: any) => void} */ cb) => {
        if (deps.includes("tools")) cb({ get: (/** @type {string} */ name) => name === "tools" ? tools : undefined });
      },
      effect: () => {},
      on: () => {},
      get: (/** @type {string} */ name) => {
        if (name === "workingDirectory") return {
          get: () => state.local,
          host: () => state.host,
          set: async (/** @type {unknown} */ _agent, /** @type {string} */ path, /** @type {AbortSignal | undefined} */ _signal, /** @type {{ id: string; cwd: string } | null | undefined} */ host) => {
            sets.push({ path, host });
            state.local = path;
            if (host !== null && host !== undefined) state.host = host;
          },
        };
        if (name === "sandboxPolicy") return { resolve: () => ({ mode: "workspace-write" }) };
        if (name === "execHosts") return hosts.registry;
        return undefined;
      },
    };
    apply(/** @type {any} */ (ctx), { remoteWorkspaceStore: store });
    tools.register({ name: "enter_worktree", execute: async () => ({ original: true }) });
    tools.register({ name: "exit_worktree", execute: async () => ({ original: true }) });
    const enter = registered.find((tool) => tool.name === "enter_worktree");
    const exit = registered.find((tool) => tool.name === "exit_worktree");
    const agent = { session: { id: "session-12345678-1234-1234-1234-1234567890ab", header: { cwd: placeholder } } };
    const created = await enter.execute(
      { name: "dual-switch" },
      { agent, signal: new AbortController().signal },
    );
    const expectedRemote = join(repo, ".agents", "worktrees", "dual-switch");
    const expectedLocal = join(placeholder, ".agents", "worktrees", "dual-switch");
    assert.equal(created.created, true);
    assert.equal(created.path, expectedRemote);
    assert.equal(created.repositoryRoot, repo);
    assert.equal(existsSync(expectedLocal), true, "local placeholder dir is materialized for host-side spawns");
    assert.deepEqual(sets, [{ path: expectedLocal, host: { id: "wsl-ubuntu", cwd: expectedRemote } }]);
    const left = await exit.execute({}, { agent, signal: new AbortController().signal });
    assert.equal(left.path, expectedRemote);
    assert.equal(left.repositoryRoot, repo);
    assert.deepEqual(sets.at(-1), { path: placeholder, host: { id: "wsl-ubuntu", cwd: repo } });
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
