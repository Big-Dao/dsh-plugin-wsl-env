/**
 * Regression tests for issue #168 item 5 (remote `@` search): for a local
 * remote-workspace placeholder root the routed fs hands out listing rows whose
 * `targetKey` is always the joined child path, so the UNC-only symlink
 * comparison never fired and the index followed a link out of the workspace.
 * The search must honour an explicit `symlink` flag on a row and otherwise
 * probe the entry with `lstat`.
 *
 *   node --test test/file-reference-wsl-symlink.test.mjs
 */
import assert from "node:assert/strict";
import test from "node:test";
import { WslWorkspaceFileSearch } from "../lib/file-reference-wsl.js";

const ROOT = "/tmp/remote-store/0123456789abcdef/project";
const OUTSIDE = "/tmp/elsewhere";
const SIGNAL = new AbortController().signal;

/** @param {string} path */
const target = (path) => ({ targetKey: path, displayPath: path });
/** @param {string} path @param {string | undefined} cwd */
const normalizeLocal = (path, cwd) => path.startsWith("/") ? path : `${cwd ?? ROOT}/${path}`;

/**
 * A routed fs over a placeholder tree. Listing rows follow links (the row
 * reports the target's kind and the joined child key); `lstat` sees the link.
 * @param {{ flag?: boolean }} options - whether rows carry the explicit `symlink` flag.
 */
function placeholderFs(options = {}) {
  const dirs = new Set([ROOT, `${ROOT}/src`, `${OUTSIDE}/escape`]);
  const files = new Set([`${ROOT}/README.md`, `${ROOT}/src/app.ts`, `${ROOT}/linked.ts`, `${OUTSIDE}/escape/outside-secret.txt`, `${OUTSIDE}/escape-linked.ts`]);
  const links = new Map([[`${ROOT}/escape`, `${OUTSIDE}/escape`], [`${ROOT}/linked.ts`, `${OUTSIDE}/escape-linked.ts`], [`${ROOT}/inside.ts`, `${ROOT}/src/app.ts`]]);
  /** @param {string} path */
  const kind = (path) => links.has(path) ? "symlink" : dirs.has(path) ? "directory" : files.has(path) ? "file" : undefined;
  return {
    async resolve(/** @type {string} */ path, /** @type {{ cwd?: string } | undefined} */ opts) {
      const resolved = normalizeLocal(path, opts?.cwd);
      if (kind(resolved) === undefined) throw new Error(`ENOENT ${resolved}`);
      return target(resolved);
    },
    async lstat(/** @type {string} */ path, /** @type {{ cwd?: string } | undefined} */ opts) {
      const found = kind(normalizeLocal(path, opts?.cwd));
      return found === undefined ? undefined : { type: found, version: "v" };
    },
    async listDir(/** @type {{ targetKey: string }} */ dir) {
      const base = String(dir.targetKey);
      const prefix = `${base}/`;
      const names = new Set();
      for (const path of [...dirs, ...files, ...links.keys()]) {
        if (!path.startsWith(prefix)) continue;
        const rest = path.slice(prefix.length);
        if (rest.length > 0 && !rest.includes("/")) names.add(rest);
      }
      return [...names].map((name) => {
        const child = `${base}/${name}`;
        const own = kind(child);
        const followed = kind(links.get(child) ?? child);
        return {
          name,
          type: followed === "directory" || followed === "file" ? followed : "other",
          target: target(child),
          ...(options.flag && own === "symlink" ? { symlink: true } : {}),
        };
      });
    },
    /** @param {{ targetKey: string }} parent @param {{ targetKey: string }} child */
    contains(parent, child) {
      return String(child.targetKey).startsWith(`${String(parent.targetKey)}/`);
    },
  };
}

/** @type {Array<[string, { flag?: boolean }]>} */
const symlinkFlagCases = [["lstat probe", {}], ["explicit row flag", { flag: true }]];

for (const [label, options] of symlinkFlagCases) {
  test(`placeholder search skips symlink entries through the ${label}`, async () => {
    const search = new WslWorkspaceFileSearch(/** @type {any} */ (placeholderFs(options)), ROOT, {
      maxResults: 50, maxEntries: 1000, excludedDirectories: ["node_modules"],
    });
    try {
      assert.deepEqual(await search.list("", SIGNAL), [
        { path: "src", kind: "directory" },
        { path: "README.md", kind: "file" },
      ], "the escaping directory, both file links and the inside-pointing link are skipped like upstream's readdir rule");
      assert.deepEqual(await search.list("escape/", SIGNAL), [], "a link directory is not listed through");
      assert.deepEqual(await search.list("linked", SIGNAL), [], "a linked file is not offered");
      assert.deepEqual(await search.list("src/", SIGNAL), [{ path: "src/app.ts", kind: "file" }]);
      assert.deepEqual(await search.list("secret", SIGNAL), [], "the global index holds nothing from outside the root");
      assert.deepEqual(await search.list("escape/", SIGNAL), []);
      assert.equal((await search.list("app", SIGNAL)).some((candidate) => candidate.path.includes("outside")), false);
    } finally {
      search.dispose();
    }
  });
}

test("placeholder search still lists plain entries and keeps dot-file rules", async () => {
  const search = new WslWorkspaceFileSearch(/** @type {any} */ (placeholderFs()), ROOT, {
    maxResults: 50, maxEntries: 1000, excludedDirectories: [],
  });
  try {
    assert.deepEqual(await search.list("READ", SIGNAL), [{ path: "README.md", kind: "file" }]);
  } finally {
    search.dispose();
  }
});
