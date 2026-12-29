/** @file Unit tests for peer-free WSL execHosts sandbox grant injection. */
import assert from "node:assert/strict";
import test from "node:test";
import { installExecHostSandboxGrants } from "../lib/exec-host-sandbox-grants.js";

test("merges configured writableRoots and linked worktree common dir for workspace-write WSL runs", async () => {
  /** @type {Array<{ handle: unknown, args: unknown, options: any }>} */
  const calls = [];
  const execHosts = {
    define: (/** @type {unknown} */ _fn, /** @type {unknown} */ _opts) => async (/** @type {unknown} */ handle, /** @type {unknown} */ args, /** @type {any} */ options) => {
      calls.push({ handle, args, options });
      return "ok";
    },
  };
  let worktreeProbes = 0;
  const dispose = installExecHostSandboxGrants(execHosts, {
    resolveConfiguredRoots: async (distro) => (distro === "Ubuntu"
      ? ["/home/u/.npm", "/home/u/proj/sub", "/tmp/scratch", "/home/u/.cache", "relative/skip", "/"]
      : []),
    resolveWorktreeRoot: async (_distro, workspaceRoot) => {
      worktreeProbes += 1;
      return workspaceRoot === "/home/u/proj" ? "/home/u/repo/.git" : undefined;
    },
  });
  assert.ok(typeof dispose === "function");
  const run = execHosts.define(() => {}, {});

  await run("wsl-Ubuntu", { cmd: "npm i" }, {
    sandbox: {
      mode: "workspace-write",
      workspaceRoot: "/home/u/proj",
      additionalWritableRoots: ["/home/u/.cache"],
    },
  });
  assert.deepEqual(calls.at(-1)?.options.sandbox.additionalWritableRoots, [
    "/home/u/.cache",
    "/home/u/.npm",
    "/home/u/repo/.git",
  ], "dedupes existing roots, drops workspace/tmp/relative/root entries, and appends worktree common dir");

  // Second call within TTL hits the worktree cache.
  await run("wsl-Ubuntu", { cmd: "git status" }, {
    sandbox: { mode: "workspace-write", workspaceRoot: "/home/u/proj" },
  });
  assert.equal(worktreeProbes, 1, "worktree lookup is cached within TTL");

  // Non-WSL handle, read-only, and danger-full-access pass through untouched.
  const sshOpts = { sandbox: { mode: "workspace-write", workspaceRoot: "/home/u/proj" } };
  await run("ssh-build", { cmd: "ls" }, sshOpts);
  assert.equal(calls.at(-1)?.options, sshOpts);

  const roOpts = { sandbox: { mode: "read-only", workspaceRoot: "/home/u/proj" } };
  await run("wsl-Ubuntu", { cmd: "ls" }, roOpts);
  assert.equal(calls.at(-1)?.options, roOpts);

  const fullOpts = { sandbox: { mode: "danger-full-access", workspaceRoot: "/home/u/proj" } };
  await run("wsl-Ubuntu", { cmd: "ls" }, fullOpts);
  assert.equal(calls.at(-1)?.options, fullOpts);

  dispose();
  const afterDisposeOpts = { sandbox: { mode: "workspace-write", workspaceRoot: "/home/u/proj" } };
  await execHosts.define(() => {}, {})("wsl-Ubuntu", { cmd: "ls" }, afterDisposeOpts);
  assert.equal(calls.at(-1)?.options, afterDisposeOpts, "dispose cleanly unwraps execHosts.define");
});

test("worktree lookup failure is advisory and still merges configured roots", async () => {
  /** @type {any[]} */
  const calls = [];
  const execHosts = {
    define: (/** @type {unknown} */ _fn, /** @type {unknown} */ _opts) => async (/** @type {unknown} */ _handle, /** @type {unknown} */ _args, /** @type {any} */ options) => { calls.push(options); return "ok"; },
  };
  const dispose = installExecHostSandboxGrants(execHosts, {
    resolveConfiguredRoots: async () => ["/home/u/.cargo/registry"],
    resolveWorktreeRoot: async () => { throw new Error("boom"); },
  });
  assert.ok(dispose !== undefined);
  await execHosts.define(() => {}, {})("wsl-Debian", {}, {
    sandbox: { mode: "workspace-write", workspaceRoot: "/home/u/app" },
  });
  assert.deepEqual(calls[0]?.sandbox?.additionalWritableRoots, ["/home/u/.cargo/registry"]);
  if (dispose !== undefined) dispose();
});

test("worktree and configured-root probe failures are logged", async () => {
  /** @type {string[]} */
  const warnings = [];
  const execHosts = {
    define: (/** @type {unknown} */ _fn, /** @type {unknown} */ _opts) => async (
      /** @type {unknown} */ _handle,
      /** @type {unknown} */ _args,
      /** @type {any} */ options,
    ) => options,
  };
  const dispose = installExecHostSandboxGrants(execHosts, {
    logger: { warn: (message) => warnings.push(message) },
    resolveConfiguredRoots: async () => { throw new Error("configured boom"); },
    resolveWorktreeRoot: async () => { throw new Error("worktree boom"); },
  });
  await execHosts.define(() => {}, {})("wsl-Debian", {}, {
    sandbox: { mode: "workspace-write", workspaceRoot: "/home/u/app" },
  });
  assert.equal(warnings.length, 2);
  assert.match(warnings.join("\n"), /configured boom/u);
  assert.match(warnings.join("\n"), /worktree boom/u);
  if (dispose !== undefined) dispose();
});

test("ensureOuterWorkspaceRoot runs for workspace-write and danger-full-access, tracks inFlightRuns, and isolates failures (#189)", async () => {
  /** @type {Array<{ handle: string, distro: string, workspaceRoot: string, inFlightRuns: number }>} */
  const seen = [];
  /** @type {Array<() => void>} */
  const releases = [];
  const execHosts = {
    define: (/** @type {unknown} */ _fn, /** @type {unknown} */ _opts) => async (/** @type {unknown} */ _handle, /** @type {unknown} */ _args, /** @type {any} */ _options) => new Promise((resolve) => {
      releases.push(() => resolve("ok"));
    }),
  };
  const dispose = installExecHostSandboxGrants(execHosts, {
    ensureOuterWorkspaceRoot: async (req) => {
      seen.push({ handle: req.handle, distro: req.distro, workspaceRoot: req.workspaceRoot, inFlightRuns: req.inFlightRuns });
    },
  });
  const run = execHosts.define(() => {}, {});

  const first = run("wsl-ubuntu", {}, { sandbox: { mode: "workspace-write", workspaceRoot: "/opt/repo" } });
  await new Promise((r) => setImmediate(r));
  const second = run("wsl-ubuntu", {}, { sandbox: { mode: "danger-full-access", workspaceRoot: "/srv/app" } });
  await new Promise((r) => setImmediate(r));
  // read-only and non-WSL handles skip the outer-root hook.
  const ro = run("wsl-ubuntu", {}, { sandbox: { mode: "read-only", workspaceRoot: "/opt/ro" } });
  const ssh = run("ssh-prod", {}, { sandbox: { mode: "workspace-write", workspaceRoot: "/opt/ssh" } });
  await new Promise((r) => setImmediate(r));
  for (const release of releases) release();
  await Promise.all([first, second, ro, ssh]);
  assert.deepEqual(seen, [
    { handle: "wsl-ubuntu", distro: "ubuntu", workspaceRoot: "/opt/repo", inFlightRuns: 0 },
    { handle: "wsl-ubuntu", distro: "ubuntu", workspaceRoot: "/srv/app", inFlightRuns: 1 },
  ]);
  if (dispose !== undefined) dispose();

  // Failing ensureOuterWorkspaceRoot warns without blocking execution.
  /** @type {string[]} */
  const warnings = [];
  const execHosts2 = {
    define: (/** @type {unknown} */ _fn, /** @type {unknown} */ _opts) => async (/** @type {unknown} */ _handle, /** @type {unknown} */ _args, /** @type {any} */ _options) => "ran",
  };
  const dispose2 = installExecHostSandboxGrants(execHosts2, {
    logger: { warn: (msg) => warnings.push(msg) },
    ensureOuterWorkspaceRoot: async () => { throw new Error("recycle boom"); },
  });
  const out = await execHosts2.define(() => {}, {})("wsl-ubuntu", {}, { sandbox: { mode: "workspace-write", workspaceRoot: "/opt/repo" } });
  assert.equal(out, "ran");
  assert.equal(warnings.length, 1);
  assert.match(warnings[0] ?? "", /recycle boom/u);
  if (dispose2 !== undefined) dispose2();
});
