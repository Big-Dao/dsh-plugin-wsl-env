/**
 * Assertion checks for the linked-worktree Git-directory grants row.
 *
 * The checks run against `lib/worktree-grants.js` with stand-in services:
 * an in-memory filesystem over win32 UNC coordinates, a recording sandbox
 * policy, a mutable working directory, and manual event emission. The
 * detection algorithm is upstream sandbox-policy-git's; these checks pin
 * the WSL gate, the grant lifecycle, and the refusal-to-grant cases.
 *
 *   node test/worktree-grants.test.mjs
 */
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, win32 } from "node:path";
import { apply, inject, name } from "../lib/worktree-grants.js";
import { registerConfiguredWritableRoots } from "../lib/writable-roots.js";

const DISTRO = "\\\\wsl.localhost\\ubuntu";
const tick = () => new Promise((resolve) => setImmediate(resolve));
/** Let the internal read chains (each a handful of awaited fs ops) settle. */
async function flush() { for (let i = 0; i < 40; i += 1) await tick(); }

/**
 * An in-memory filesystem: canonical win32 paths → directory or file bytes.
 * @param {Array<[string, "dir" | string]>} entries - path and kind/content.
 */
function fakeFs(entries) {
  const map = new Map(entries.map(([path, kind]) => [win32.normalize(path), kind]));
  /**
   * @param {string} path - the input path.
   * @param {string | undefined} cwd - the directory a relative path resolves from.
   */
  const targetOf = (path, cwd) => {
    const abs = win32.isAbsolute(path) ? path : win32.resolve(cwd ?? "", path);
    const key = win32.normalize(abs);
    return { targetKey: key, displayPath: key };
  };
  return {
    map,
    /** @param {string} path @param {{cwd?: string}} [opts] */
    async resolve(path, opts = {}) { return targetOf(path, opts.cwd); },
    /** @param {string} path @param {{cwd?: string}} [opts] */
    async lstat(path, opts) {
      const kind = map.get(targetOf(path, opts?.cwd).targetKey);
      return kind === undefined ? undefined : { type: kind === "dir" ? "directory" : "file" };
    },
    /** @param {{targetKey: string}} target */
    async stat(target) {
      const kind = map.get(target.targetKey);
      return kind === undefined ? undefined : { type: kind === "dir" ? "directory" : "file", version: "v1" };
    },
    /** @param {{targetKey: string}} target */
    async readBytes(target) {
      const kind = map.get(target.targetKey);
      return new TextEncoder().encode(typeof kind === "string" ? kind : "");
    },
    /** @param {{targetKey: string}} target */
    processPath(target) { return target.targetKey; },
  };
}

/**
 * Add a linked-worktree layout to an fs map: the checkout's `.git` pointer,
 * the administration directory's `commondir`/`gitdir` back-pointers, and the
 * common Git directory's HEAD/objects/refs.
 * @param {Map<string, "dir" | string>} map - the fs entries.
 * @param {string} checkout - the worktree directory.
 * @param {string} common - the shared Git directory.
 * @param {string} wtName - the worktree's administration name.
 */
function addWorktree(map, checkout, common, wtName) {
  const admin = win32.join(common, "worktrees", wtName);
  map.set(win32.normalize(checkout), "dir");
  map.set(win32.normalize(win32.join(checkout, ".git")), `gitdir: ${admin}\n`);
  map.set(win32.normalize(common), "dir");
  map.set(win32.normalize(win32.join(common, "worktrees")), "dir");
  map.set(win32.normalize(admin), "dir");
  map.set(win32.normalize(win32.join(admin, "commondir")), "../..\n");
  map.set(win32.normalize(win32.join(admin, "gitdir")), `${win32.join(checkout, ".git")}\n`);
  map.set(win32.normalize(win32.join(common, "HEAD")), "ref: refs/heads/main\n");
  map.set(win32.normalize(win32.join(common, "objects")), "dir");
  map.set(win32.normalize(win32.join(common, "refs")), "dir");
}

/**
 * One mounted row over stand-in services, with manual event emission.
 * @param {object} options - the harness options.
 * @param {Array<[string, "dir" | string]>} options.entries - the fs entries.
 * @param {string} options.directory - the working directory get() answers.
 * @param {string[]} [options.extraRoots] - the policy's additionalWritableRoots.
 * @param {{ remoteWorkspaceStore?: string }} [options.config] - optional row config.
 */
function harness({ entries, directory, extraRoots = [], config = {} }) {
  const fs = fakeFs(entries);
  /** @type {Map<string, Array<(...args: unknown[]) => unknown>>} */
  const listeners = new Map();
  /** @type {Array<{session: object, directory: string, released: boolean}>} */
  const registrations = [];
  /** @type {string[]} */
  const warnings = [];
  /** @type {(() => Promise<void>) | undefined} */
  let dispose;
  const state = { directory };
  const ctx = {
    fs,
    sandboxPolicy: {
      resolve: () => ({ additionalWritableRoots: extraRoots }),
      /** @param {object} session @param {string} dir */
      registerWritableRoot: (session, dir) => {
        const record = { session, directory: dir, released: false };
        registrations.push(record);
        return () => { record.released = true; };
      },
    },
    workingDirectory: { get: () => state.directory },
    logger: { warn: (/** @type {string} */ message) => warnings.push(message), debug: () => {} },
    /** @param {string} event @param {(...args: unknown[]) => unknown} listener @param {{prepend?: boolean}} [options] */
    on: (event, listener, options) => {
      const list = listeners.get(event) ?? [];
      if (options?.prepend) list.unshift(listener); else list.push(listener);
      listeners.set(event, list);
      return () => {};
    },
    /** @param {() => () => Promise<void>} setup */
    effect: (setup) => { dispose = setup(); },
  };
  // The stand-in services spell the slices the row reads; the cast is the
  // test's seam, not a runtime claim (the row only touches the members above).
  apply(/** @type {Parameters<typeof apply>[0]} */ (/** @type {unknown} */ (ctx)), config);
  return {
    fs, registrations, warnings, state,
    /** @param {string} event @param {unknown[]} args */
    async emit(event, ...args) { for (const listener of listeners.get(event) ?? []) await listener(...args); },
    /**
     * The working-directory/access waterfall: next() answers the new directory.
     * @param {{session: object}} agent - the Session's agent.
     * @param {string} newDirectory - the directory the move lands on.
     */
    async access(agent, newDirectory) {
      state.directory = newDirectory;
      await this.emit("working-directory/access", { agent, signal: undefined }, async () => newDirectory);
    },
    async unload() { await dispose?.(); },
  };
}

let passed = 0;
/** @type {Array<[string, () => Promise<void>]>} */
const checks = [];
/** @param {string} label @param {() => Promise<void>} fn */
const check = (label, fn) => checks.push([label, fn]);

check("the row names itself and injects the three root services", async () => {
  assert.equal(name, "wsl-worktree-grants");
  assert.deepEqual(inject, ["fs", "sandboxPolicy", "workingDirectory"]);
});

check("a drive-letter workspace registers nothing (upstream's win32 premise holds there)", async () => {
  const h = harness({ entries: [], directory: "C:\\Users\\you\\proj" });
  const agent = { session: {} };
  await h.emit("agent/created", { agent, signal: undefined });
  await flush();
  assert.deepEqual(h.registrations, []);
});

check("a linked WSL worktree registers its shared Git directory", async () => {
  const checkout = win32.join(DISTRO, "home\\andy\\proj\\wt");
  const common = win32.join(DISTRO, "home\\andy\\proj\\repo\\.git");
  /** @type {Array<[string, "dir" | string]>} */
  const entries = [];
  const fs = fakeFs(entries);
  addWorktree(fs.map, checkout, common, "wt");
  const h = harness({ entries: [...fs.map], directory: checkout });
  const agent = { session: {} };
  await h.emit("agent/created", { agent, signal: undefined });
  await flush();
  assert.equal(h.registrations.length, 1);
  const first = h.registrations[0];
  assert.ok(first);
  assert.equal(first.directory, win32.normalize(common));
  assert.equal(first.released, false);
});

check("the grant follows the Session's directory: released on leave, re-read on a new worktree", async () => {
  const repo = win32.join(DISTRO, "home\\andy\\proj\\repo");
  const common = win32.join(repo, ".git");
  const wt1 = win32.join(DISTRO, "home\\andy\\proj\\wt1");
  const wt2 = win32.join(DISTRO, "home\\andy\\proj\\wt2");
  const fs = fakeFs([]);
  addWorktree(fs.map, wt1, common, "wt1");
  addWorktree(fs.map, wt2, common, "wt2");
  // The main checkout: a .git DIRECTORY, not a pointer file.
  fs.map.set(win32.normalize(repo), "dir");
  fs.map.set(win32.normalize(win32.join(repo, ".git")), "dir");
  const h = harness({ entries: [...fs.map], directory: wt1 });
  const agent = { session: {} };
  await h.emit("agent/created", { agent, signal: undefined });
  await flush();
  assert.equal(h.registrations.length, 1, "the first worktree registered");
  await h.access(agent, repo);
  await flush();
  const left = h.registrations[0];
  assert.ok(left);
  assert.equal(left.released, true, "leaving for the main checkout released the grant");
  assert.equal(h.registrations.length, 1, "the main checkout is not a linked worktree");
  await h.access(agent, wt2);
  await flush();
  assert.equal(h.registrations.length, 2, "the second worktree registered");
  const second = h.registrations[1];
  assert.ok(second);
  assert.equal(second.released, false);
  assert.equal(second.directory, win32.normalize(common));
});

check("an existing grant covering the administration directory suppresses registration", async () => {
  const checkout = win32.join(DISTRO, "home\\andy\\proj\\wt");
  const common = win32.join(DISTRO, "home\\andy\\proj\\repo\\.git");
  const fs = fakeFs([]);
  addWorktree(fs.map, checkout, common, "wt");
  const h = harness({ entries: [...fs.map], directory: checkout, extraRoots: [common] });
  await h.emit("agent/created", { agent: { session: {} }, signal: undefined });
  await flush();
  assert.deepEqual(h.registrations, [], "the operator's grant already covers the pointer files");
});

check("case-differing sibling roots do not suppress the grant on case-sensitive ext4", async () => {
  const checkout = win32.join(DISTRO, "home\\andy\\proj\\wt");
  const common = win32.join(DISTRO, "home\\andy\\proj\\repo\\.git");
  const sibling = win32.join(DISTRO, "home\\andy\\proj\\Repo\\.git");
  const fs = fakeFs([]);
  addWorktree(fs.map, checkout, common, "wt");
  fs.map.set(win32.normalize(sibling), "dir");
  const fromPolicy = harness({ entries: [...fs.map], directory: checkout, extraRoots: [sibling] });
  await fromPolicy.emit("agent/created", { agent: { session: {} }, signal: undefined });
  await flush();
  assert.equal(fromPolicy.registrations.length, 1, "a policy root that differs only by letter case is a different ext4 directory");
  const unregister = registerConfiguredWritableRoots({
    writableRoots: [],
    writableRootsByDistro: { ubuntu: ["/home/andy/proj/Repo/.git"] },
    wslPath: "wsl.exe",
  });
  try {
    const fromRow = harness({ entries: [...fs.map], directory: checkout });
    await fromRow.emit("agent/created", { agent: { session: {} }, signal: undefined });
    await flush();
    assert.equal(fromRow.registrations.length, 1, "a configured root that differs only by letter case does not cover the shared Git directory");
  } finally {
    unregister();
  }
});

check("a configured row writableRoots grant covering the shared Git directory suppresses registration", async () => {
  const checkout = win32.join(DISTRO, "home\\andy\\proj\\wt");
  const common = win32.join(DISTRO, "home\\andy\\proj\\repo\\.git");
  const fs = fakeFs([]);
  addWorktree(fs.map, checkout, common, "wt");
  const unregister = registerConfiguredWritableRoots({ writableRoots: ["/home/andy/proj/repo/.git"], wslPath: "wsl.exe" });
  try {
    const h = harness({ entries: [...fs.map], directory: checkout });
    await h.emit("agent/created", { agent: { session: {} }, signal: undefined });
    await flush();
    assert.deepEqual(h.registrations, [], "the row-level grant already lets the session write the shared Git directory");
  } finally {
  unregister();
  }
});

check("a shared Git directory under a temp area (/tmp, /var/tmp, /dev/shm) is never registered", async () => {
  // Every workspace-write confinement writes the temp areas, so a layout
  // there can be authored wholesale by the model and its pointer files
  // rewritten afterwards — the grant would be indistinguishable from a
  // forged one. No operator grant is involved, so only this rule can refuse.
  for (const area of ["tmp", "var\\tmp", "dev\\shm"]) {
    const checkout = win32.join(DISTRO, "home\\andy\\proj\\wt");
    const common = win32.join(DISTRO, area, "repo\\.git");
    const fs = fakeFs([]);
    addWorktree(fs.map, checkout, common, "wt");
    const h = harness({ entries: [...fs.map], directory: checkout });
    await h.emit("agent/created", { agent: { session: {} }, signal: undefined });
    await flush();
    assert.deepEqual(h.registrations, [], `${area}: the model-writable layout must not become an additional writable root`);
    assert.deepEqual(h.warnings, [], "the refusal is silent, like a layout that proves nothing");
  }
  // A layout outside the temp areas is still granted.
  const checkout = win32.join(DISTRO, "home\\andy\\proj\\wt");
  const common = win32.join(DISTRO, "home\\andy\\proj\\repo\\.git");
  const fs = fakeFs([]);
  addWorktree(fs.map, checkout, common, "wt");
  const h = harness({ entries: [...fs.map], directory: checkout });
  await h.emit("agent/created", { agent: { session: {} }, signal: undefined });
  await flush();
  assert.equal(h.registrations.length, 1);
});

check("configured writableRootsByDistro follows the distro and unregister restores granting", async () => {
  const checkout = win32.join(DISTRO, "home\\andy\\proj\\wt");
  const common = win32.join(DISTRO, "home\\andy\\proj\\repo\\.git");
  const fs = fakeFs([]);
  addWorktree(fs.map, checkout, common, "wt");
  const otherDistro = registerConfiguredWritableRoots({
    writableRoots: [],
    writableRootsByDistro: { debian: ["/home/andy/proj/repo/.git"] },
    wslPath: "wsl.exe",
  });
  try {
    const h = harness({ entries: [...fs.map], directory: checkout });
    await h.emit("agent/created", { agent: { session: {} }, signal: undefined });
    await flush();
    assert.equal(h.registrations.length, 1, "another distro's override must not suppress the ubuntu grant");
  } finally {
    otherDistro();
  }
  const active = registerConfiguredWritableRoots({
    writableRoots: [],
    writableRootsByDistro: { ubuntu: ["/home/andy/proj/repo/.git"] },
    wslPath: "wsl.exe",
  });
  try {
    const h = harness({ entries: [...fs.map], directory: checkout });
    await h.emit("agent/created", { agent: { session: {} }, signal: undefined });
    await flush();
    assert.deepEqual(h.registrations, [], "the active distro's override covers the shared Git directory");
  } finally {
    active();
  }
  const h = harness({ entries: [...fs.map], directory: checkout });
  await h.emit("agent/created", { agent: { session: {} }, signal: undefined });
  await flush();
  assert.equal(h.registrations.length, 1, "after the row unregisters, a linked worktree is granted again");
});

check("a layout that proves nothing grants nothing, silently", async () => {
  const checkout = win32.join(DISTRO, "home\\andy\\proj\\wt");
  const common = win32.join(DISTRO, "home\\andy\\proj\\repo\\.git");
  const fs = fakeFs([]);
  addWorktree(fs.map, checkout, common, "wt");
  // commondir points elsewhere: the layout no longer proves the shared directory.
  fs.map.set(win32.normalize(win32.join(common, "worktrees\\wt\\commondir")), "../elsewhere\n");
  const h = harness({ entries: [...fs.map], directory: checkout });
  const agent = { session: {} };
  await h.emit("agent/created", { agent, signal: undefined });
  await flush();
  assert.deepEqual(h.registrations, []);
  assert.deepEqual(h.warnings, [], "a layout that decides nothing is not a read failure");
});

check("a read failure warns once per directory and grants nothing", async () => {
  const checkout = win32.join(DISTRO, "home\\andy\\proj\\wt");
  const common = win32.join(DISTRO, "home\\andy\\proj\\repo\\.git");
  const fs = fakeFs([]);
  addWorktree(fs.map, checkout, common, "wt");
  const h = harness({ entries: [...fs.map], directory: checkout });
  h.fs.readBytes = async () => { throw new Error("agent gone"); };
  const agent = { session: {} };
  await h.emit("agent/created", { agent, signal: undefined });
  await flush();
  assert.deepEqual(h.registrations, []);
  assert.equal(h.warnings.length, 1);
  await h.access(agent, checkout);
  await flush();
  assert.equal(h.warnings.length, 1, "the same directory does not warn twice");
});

check("agent/disposed and workspace-root/change release the grant", async () => {
  const checkout = win32.join(DISTRO, "home\\andy\\proj\\wt");
  const common = win32.join(DISTRO, "home\\andy\\proj\\repo\\.git");
  const fs = fakeFs([]);
  addWorktree(fs.map, checkout, common, "wt");
  const h = harness({ entries: [...fs.map], directory: checkout });
  const session = {};
  const agent = { session };
  await h.emit("agent/created", { agent, signal: undefined });
  await flush();
  assert.equal(h.registrations.length, 1);
  // The prepend listener releases synchronously, before another observer
  // of the move could resolve a policy.
  await h.emit("session/event", session, { type: "workspace-root/change", data: { cwd: win32.join(DISTRO, "home\\andy\\elsewhere") } });
  const moved = h.registrations[0];
  assert.ok(moved);
  assert.equal(moved.released, true);
  // Re-register, then dispose the agent.
  await h.access(agent, checkout);
  await flush();
  assert.equal(h.registrations.length, 2);
  await h.emit("agent/disposed", { agent });
  const disposedGrant = h.registrations[1];
  assert.ok(disposedGrant);
  assert.equal(disposedGrant.released, true);
});

check("unload releases every live grant", async () => {
  const checkout = win32.join(DISTRO, "home\\andy\\proj\\wt");
  const common = win32.join(DISTRO, "home\\andy\\proj\\repo\\.git");
  const fs = fakeFs([]);
  addWorktree(fs.map, checkout, common, "wt");
  const h = harness({ entries: [...fs.map], directory: checkout });
  await h.emit("agent/created", { agent: { session: {} }, signal: undefined });
  await flush();
  assert.equal(h.registrations.length, 1);
  await h.unload();
  const unloaded = h.registrations[0];
  assert.ok(unloaded);
  assert.equal(unloaded.released, true);
});

check("a Layer B placeholder linked-worktree subpath registers its UNC common Git directory", async () => {
  const tempRoot = realpathSync(mkdtempSync(join(tmpdir(), "dsh-wt-grants-layer-b-")));
  const store = join(tempRoot, "store");
  const id = "0123456789abcdef";
  const localRoot = join(store, id, "repo");
  mkdirSync(localRoot, { recursive: true });
  writeFileSync(join(store, `${id}.json`), JSON.stringify({
    host: "wsl-ubuntu", cwd: "/home/andy/proj/repo", directory: "repo",
  }));
  try {
    const wtLocal = join(localRoot, ".agents", "worktrees", "feat");
    const wtUnc = win32.join(DISTRO, "home\\andy\\proj\\repo\\.agents\\worktrees\\feat");
    const common = win32.join(DISTRO, "home\\andy\\proj\\repo\\.git");
    const fs = fakeFs([]);
    addWorktree(fs.map, wtUnc, common, "feat");
    const h = harness({
      entries: [...fs.map],
      directory: wtLocal,
      config: { remoteWorkspaceStore: store },
    });
    await h.emit("agent/created", { agent: { session: {} }, signal: undefined });
    await flush();
    assert.equal(h.registrations.length, 1);
    assert.equal(h.registrations[0]?.directory, win32.normalize(common));
    await h.unload();
    assert.equal(h.registrations[0]?.released, true);
  } finally {
    rmSync(tempRoot, { recursive: true, force: true });
  }
});

for (const [label, fn] of checks) {
  try {
    await fn();
    passed += 1;
    console.log(`PASS  ${label}`);
  } catch (error) {
    console.log(`FAIL  ${label}\n      ${/** @type {Error} */ (error).message}`);
    process.exitCode = 1;
  }
}
console.log(`\n${passed}/${checks.length} worktree-grants checks pass`);
