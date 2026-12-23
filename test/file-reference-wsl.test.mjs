/**
 * Unit checks for the WSL `ctx.fileReferences` provider and its bounded search.
 * The fake routed filesystem models UNC targets and follows symlinks in its
 * listing rows, as `WslFileSystem.listDir` does, so the search's symlink and
 * hidden/excluded filters are exercised without a distro.
 */
import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { Context } from "@deepseek-ai/cordis";
import { WslFileReferenceService, WslWorkspaceFileSearch } from "../lib/file-reference-wsl.js";
import { posixToUnc, uncToPosix } from "../lib/paths.js";

const DISTRO = "ubuntu";
const ROOT = "/home/u/proj";
const UNC_ROOT = posixToUnc(DISTRO, ROOT);

/** @param {string} value */
function normalize(value) {
  const parts = [];
  for (const segment of value.split("/")) {
    if (segment === "" || segment === ".") continue;
    if (segment === "..") parts.pop();
    else parts.push(segment);
  }
  return `/${parts.join("/")}`;
}

/**
 * A minimal routed fs over an in-memory WSL tree. A symlink's listing row
 * follows its target's kind and canonical identity, mirroring WslFileSystem.
 */
function makeFixture() {
  const dirs = new Set(["/", "/home", "/home/u", ROOT, `${ROOT}/src`, `${ROOT}/docs`, `${ROOT}/.hidden`, `${ROOT}/node_modules`, `${ROOT}/dist`, `${ROOT}/lib`, `${ROOT}/locked`, "/home/u/outside"]);
  const files = new Set([
    `${ROOT}/README.md`,
    `${ROOT}/src/terminal-view.ts`,
    `${ROOT}/src/tspc-helper.ts`,
    `${ROOT}/src/tui.spec.ts`,
    `${ROOT}/docs/design notes.md`,
    `${ROOT}/.hidden/secret.txt`,
    `${ROOT}/node_modules/ignored-package/index.js`,
    `${ROOT}/dist/out.js`,
    `${ROOT}/lib/gem-entry.rb`,
    `${ROOT}/locked/sealed.ts`,
    "/home/u/outside/outside-secret.txt",
  ]);
  const links = new Map();
  links.set(`${ROOT}/escape`, "/home/u/outside");
  links.set(`${ROOT}/linked-test.ts`, `${ROOT}/src/tui.spec.ts`);
  const unreadable = new Set();
  /** @param {string} path */
  const kind = (path) => dirs.has(path) ? "directory" : files.has(path) ? "file" : links.has(path) ? "symlink" : undefined;
  /** @param {string} path */
  const target = (path) => ({ targetKey: posixToUnc(DISTRO, path), displayPath: path });
  /** @param {string} path @param {string | undefined} cwd */
  const linuxOf = (path, cwd) => {
    if (path.startsWith("\\\\")) return uncToPosix(path)?.linuxPath ?? path;
    if (path.startsWith("/")) return normalize(path);
    const base = cwd?.startsWith("\\\\") ? uncToPosix(cwd)?.linuxPath ?? cwd : cwd ?? ROOT;
    return normalize(`${base}/${path}`);
  };
  const fs = {
    async resolve(/** @type {string} */ path, /** @type {{ cwd?: string, signal?: AbortSignal } | undefined} */ opts) {
      const linux = linuxOf(path, opts?.cwd);
      if (kind(linux) === undefined) throw new Error(`ENOENT ${linux}`);
      return target(linux);
    },
    async lstat(/** @type {string} */ path, /** @type {{ cwd?: string } | undefined} */ opts) {
      const linux = linuxOf(path, opts?.cwd);
      const found = kind(linux);
      return found === undefined ? undefined : { type: found, version: "v" };
    },
    async listDir(/** @type {{ targetKey: string }} */ dir, /** @type {AbortSignal | undefined} */ signal) {
      signal?.throwIfAborted();
      const linux = uncToPosix(String(dir.targetKey))?.linuxPath;
      if (linux === undefined) throw new Error("not a WSL target");
      if (unreadable.has(linux)) throw new Error(`EACCES ${linux}`);
      if (!dirs.has(linux)) throw new Error(`ENOENT ${linux}`);
      const prefix = linux === "/" ? "/" : `${linux}/`;
      const names = new Set();
      for (const path of [...dirs, ...files, ...links.keys()]) {
        if (!path.startsWith(prefix)) continue;
        const rest = path.slice(prefix.length);
        if (rest.length > 0 && !rest.includes("/")) names.add(rest);
      }
      return [...names].map((name) => {
        const child = `${linux === "/" ? "" : linux}/${name}`;
        const own = kind(child);
        let canonical = child;
        let type = own === "directory" ? "directory" : own === "file" ? "file" : "other";
        if (own === "symlink") {
          canonical = links.get(child) ?? child;
          const followed = kind(canonical);
          type = followed === "directory" ? "directory" : followed === "file" ? "file" : "other";
        }
        return { name, type, target: target(canonical) };
      });
    },
    contains(/** @type {{ targetKey: string }} */ parent, /** @type {{ targetKey: string }} */ child) {
      const base = uncToPosix(String(parent.targetKey))?.linuxPath;
      const full = uncToPosix(String(child.targetKey))?.linuxPath;
      if (base === undefined || full === undefined) return false;
      return full === base || full.startsWith(base === "/" ? "/" : `${base}/`);
    },
  };
  return { fs, dirs, files, links, unreadable };
}

/** @param {() => Promise<boolean>} probe */
async function waitFor(probe) {
  for (let attempt = 0; attempt < 50; attempt += 1) {
    if (await probe()) return;
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  assert.fail("condition did not settle");
}

test("lists live directory levels and filters hidden, excluded and symlink entries", async () => {
  const fixture = makeFixture();
  const search = new WslWorkspaceFileSearch(/** @type {any} */ (fixture.fs), UNC_ROOT, {
    maxResults: 20,
    maxEntries: 1000,
    excludedDirectories: [".git", "node_modules", "dist"],
  });
  const signal = new AbortController().signal;
  assert.deepEqual(await search.list("", signal), [
    { path: "docs", kind: "directory" },
    { path: "lib", kind: "directory" },
    { path: "locked", kind: "directory" },
    { path: "src", kind: "directory" },
    { path: "README.md", kind: "file" },
  ]);
  assert.deepEqual(await search.list("src/", signal), [
    { path: "src/terminal-view.ts", kind: "file" },
    { path: "src/tspc-helper.ts", kind: "file" },
    { path: "src/tui.spec.ts", kind: "file" },
  ]);
  assert.deepEqual(await search.list("docs/design n", signal), [{ path: "docs/design notes.md", kind: "file" }]);
  assert.deepEqual(await search.list("node_modules/", signal), []);
  assert.deepEqual(await search.list("dist/", signal), []);
  assert.deepEqual(await search.list("escape/", signal), []);
  assert.deepEqual(await search.list("escape/outside-secret", signal), []);
  assert.deepEqual(await search.list(".hidden/", signal), [{ path: ".hidden/secret.txt", kind: "file" }]);
  assert.deepEqual(await search.list("~/.dsh-file-autocomplete-missing/", signal), []);
  assert.deepEqual(await search.list("../", signal), []);
  assert.deepEqual(await search.list("README.md/", signal), []);
  assert.deepEqual(await search.list("missing/", signal), []);
});

test("ranks basename and subsequence matches across the bounded WSL index", async () => {
  const fixture = makeFixture();
  const search = new WslWorkspaceFileSearch(/** @type {any} */ (fixture.fs), UNC_ROOT, {
    maxResults: 2,
    maxEntries: 1000,
    excludedDirectories: [".git", "node_modules", "dist"],
  });
  const signal = new AbortController().signal;
  assert.deepEqual(await search.list("tspc", signal), [
    { path: "src/tspc-helper.ts", kind: "file" },
    { path: "src/tui.spec.ts", kind: "file" },
  ]);
  assert.deepEqual(await search.list("src/ts", signal), [
    { path: "src/tspc-helper.ts", kind: "file" },
    { path: "src/tui.spec.ts", kind: "file" },
  ]);
  assert.deepEqual(await search.list("src\\ts", signal), [
    { path: "src/tspc-helper.ts", kind: "file" },
    { path: "src/tui.spec.ts", kind: "file" },
  ]);
  assert.deepEqual(await search.list("README.md", signal), [{ path: "README.md", kind: "file" }]);
  assert.deepEqual(await search.list("secret", signal), []);
  assert.deepEqual(await search.list(".hidden", signal), [
    { path: ".hidden", kind: "directory" },
    { path: ".hidden/secret.txt", kind: "file" },
  ]);
});

test("keeps the stale index while its replacement builds and retains it on root failure", async () => {
  const fixture = makeFixture();
  const search = new WslWorkspaceFileSearch(/** @type {any} */ (fixture.fs), UNC_ROOT, {
    maxResults: 20,
    maxEntries: 1000,
    excludedDirectories: ["node_modules"],
  });
  const signal = new AbortController().signal;
  assert.deepEqual(await search.list("README", signal), [{ path: "README.md", kind: "file" }]);
  fixture.files.add(`${ROOT}/fresh-file.ts`);
  assert.deepEqual(await search.list("fresh-file", signal), []);
  search.invalidate();
  assert.deepEqual(await search.list("fresh-file", signal), []);
  await waitFor(async () => (await search.list("fresh-file", signal)).length === 1);

  fixture.unreadable.add(ROOT);
  search.invalidate();
  assert.deepEqual(await search.list("README", signal), [{ path: "README.md", kind: "file" }]);
  await new Promise((resolve) => setTimeout(resolve, 15));
  assert.deepEqual(await search.list("README", signal), [{ path: "README.md", kind: "file" }]);
  fixture.unreadable.delete(ROOT);
  fixture.files.add(`${ROOT}/restored.ts`);
  await waitFor(async () => (await search.list("restored", signal)).length === 1);
  search.dispose();
  assert.deepEqual(await search.list("restored", signal), []);
});

test("an unreadable subtree costs only its own candidates, and aborts/limits are enforced", async () => {
  const fixture = makeFixture();
  fixture.unreadable.add(`${ROOT}/locked`);
  const search = new WslWorkspaceFileSearch(/** @type {any} */ (fixture.fs), UNC_ROOT, {
    maxResults: 20,
    maxEntries: 1000,
    excludedDirectories: ["node_modules"],
  });
  const signal = new AbortController().signal;
  assert.deepEqual(await search.list("sealed", signal), []);
  assert.deepEqual(await search.list("README", signal), [{ path: "README.md", kind: "file" }]);
  assert.deepEqual(await search.list("locked", signal), [{ path: "locked", kind: "directory" }]);
  assert.deepEqual(await search.list("locked/", signal), []);
  assert.throws(() => new WslWorkspaceFileSearch(/** @type {any} */ (fixture.fs), UNC_ROOT, { maxResults: 0, maxEntries: 1, excludedDirectories: [] }), /maxResults/);
  assert.throws(() => new WslWorkspaceFileSearch(/** @type {any} */ (fixture.fs), UNC_ROOT, { maxResults: 1, maxEntries: 1.5, excludedDirectories: [] }), /maxEntries/);
  assert.throws(() => new WslWorkspaceFileSearch(/** @type {any} */ (fixture.fs), UNC_ROOT, { maxResults: 1, maxEntries: 1, excludedDirectories: ["nested/name"] }), /basenames/);
  const aborted = new AbortController();
  aborted.abort(new Error("pre-aborted"));
  await assert.rejects(search.list("tui", aborted.signal), /pre-aborted/);
});

test("provider routes WSL workspaces through the routed fs and host workspaces through the parent", async () => {
  const fixture = makeFixture();
  const hostDir = await mkdtemp(join(tmpdir(), "dsh-wsl-file-reference-host-"));
  await writeFile(join(hostDir, "host-only.txt"), "host");
  const ctx = new Context();
  /** @type {any} */
  let agent;
  ctx.provide("agents", { list: () => [], get: (/** @type {string} */ id) => (agent?.session.id === id ? agent : undefined) });
  ctx.provide("workingDirectory", {
    ensure: async (/** @type {any} */ target) => target.cwd,
    get: () => agent?.cwd ?? ROOT,
    host: () => undefined,
  });
  ctx.provide("fs", fixture.fs);
  const fiber = ctx.plugin(WslFileReferenceService, { maxResults: 10, maxEntries: 1000, excludedDirectories: ["node_modules"] });
  try {
    await fiber;
    agent = { cwd: UNC_ROOT, session: { id: "session-1" } };
    const service = /** @type {any} */ (ctx.get("fileReferences"));
    assert.equal(service instanceof WslFileReferenceService, true);
    const signal = new AbortController().signal;
    const wsl = await service.list(agent, "", signal);
    assert.equal(wsl.some((/** @type {{ path: string }} */ entry) => entry.path === "README.md"), true);
    assert.deepEqual(await service.list(agent, "before-tool", signal), []);

    fixture.files.add(`${ROOT}/after-tool.ts`);
    ctx.emit("session/event", agent.session, { type: "tool/result", seq: 0, data: {} });
    assert.deepEqual(await service.list(agent, "after-tool", signal), []);
    await waitFor(async () => (await service.list(agent, "after-tool", signal)).length === 1);

    agent.cwd = hostDir;
    const host = await service.list(agent, "", signal);
    assert.deepEqual(host.map((/** @type {{ path: string }} */ entry) => entry.path), ["host-only.txt"]);
  } finally {
    await fiber.dispose();
    await rm(hostDir, { recursive: true, force: true });
  }
});

test("WSL workspace search accepts local placeholder targets through generic fs containment", async () => {
  const ROOT_LOCAL = "/tmp/remote-store/0123456789abcdef/project";
  const dirs = new Set([ROOT_LOCAL, `${ROOT_LOCAL}/src`]);
  const files = new Set([`${ROOT_LOCAL}/src/app.ts`, `${ROOT_LOCAL}/README.md`]);
  /** @param {string} path */
  const target = (path) => ({ targetKey: path, displayPath: path });
  /** @param {string} path @param {string | undefined} cwd */
  const normalizeLocal = (path, cwd) => path.startsWith("/") ? normalize(path) : normalize(`${cwd ?? ROOT_LOCAL}/${path}`);
  const fs = {
    /** @param {string} path @param {{ cwd?: string } | undefined} opts */
    async resolve(path, opts) {
      const resolved = normalizeLocal(path, opts?.cwd);
      if (!dirs.has(resolved) && !files.has(resolved)) throw new Error(`ENOENT ${resolved}`);
      return target(resolved);
    },
    /** @param {string} path @param {{ cwd?: string } | undefined} opts */
    async lstat(path, opts) {
      const resolved = normalizeLocal(path, opts?.cwd);
      if (dirs.has(resolved)) return { type: "directory", version: "v" };
      if (files.has(resolved)) return { type: "file", version: "v" };
      return undefined;
    },
    /** @param {{ targetKey: string }} dir */
    async listDir(dir) {
      const base = String(dir.targetKey);
      const prefix = `${base}/`;
      const names = new Set();
      for (const path of [...dirs, ...files]) {
        if (!path.startsWith(prefix)) continue;
        const rest = path.slice(prefix.length);
        if (rest.length > 0 && !rest.includes("/")) names.add(rest);
      }
      return [...names].map((name) => ({ name, type: dirs.has(`${base}/${name}`) ? "directory" : "file", target: target(`${base}/${name}`) }));
    },
    /** @param {{ targetKey: string }} parent @param {{ targetKey: string }} child */
    contains(parent, child) {
      const base = String(parent.targetKey);
      const full = String(child.targetKey);
      return full === base || full.startsWith(`${base}/`);
    },
  };
  const search = new WslWorkspaceFileSearch(/** @type {any} */ (fs), ROOT_LOCAL, {
    maxResults: 20, maxEntries: 1000, excludedDirectories: ["node_modules"],
  });
  try {
    const signal = new AbortController().signal;
    assert.deepEqual(await search.list("src/", signal), [{ path: "src/app.ts", kind: "file" }]);
    assert.deepEqual(await search.list("README", signal), [{ path: "README.md", kind: "file" }]);
  } finally {
    search.dispose();
  }
});
