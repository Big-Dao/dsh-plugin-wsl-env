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
