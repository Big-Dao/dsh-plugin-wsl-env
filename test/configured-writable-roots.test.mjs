/**
 * Unit tests for the live configured-writable-roots registry moved out of
 * `writable-roots.js` for HMR export compatibility.
 *
 *   node --test test/configured-writable-roots.test.mjs
 */
import assert from "node:assert/strict";
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { configuredWritableRootsForDistro, registerConfiguredWritableRoots } from "../lib/configured-writable-roots.js";
import { WritableRootError } from "../lib/writable-roots.js";

/** A fake wsl executable whose `$HOME` probe answers a fixed Linux path. */
const fakeWsl = (() => {
  const dir = mkdtempSync(join(tmpdir(), "dsh-configured-roots-"));
  const path = join(dir, "wsl-fake");
  writeFileSync(path, "#!/usr/bin/env node\nprocess.stdout.write('/home/fake');\n");
  if (process.platform !== "win32") chmodSync(path, 0o755);
  return { dir, path };
})();

test.after(() => { rmSync(fakeWsl.dir, { recursive: true, force: true }); });

test("registers absolute and per-distro roots and unregisters them", async () => {
  const ubuntuRoots = process.platform === "win32" ? ["/opt/cache"] : ["/opt/cache", "~/extra"];
  const unregister = registerConfiguredWritableRoots({
    writableRoots: ["/var/cache//x/"],
    writableRootsByDistro: { ubuntu: ubuntuRoots, debian: [] },
    wslPath: fakeWsl.path,
  });
  try {
    assert.deepEqual(
      await configuredWritableRootsForDistro("ubuntu", new AbortController().signal),
      process.platform === "win32" ? ["/opt/cache"] : ["/opt/cache", "/home/fake/extra"],
    );
    assert.deepEqual(await configuredWritableRootsForDistro("debian"), []);
    assert.deepEqual(
      await configuredWritableRootsForDistro("fedora", new AbortController().signal),
      ["/var/cache/x"],
    );
  } finally {
    unregister();
  }
  assert.deepEqual(await configuredWritableRootsForDistro("ubuntu"), []);
});

test("expands ~ against the row's distro home when the platform can run the probe", { skip: process.platform === "win32" }, async () => {
  const unregister = registerConfiguredWritableRoots({ writableRoots: ["~", "~/.npm"], wslPath: fakeWsl.path });
  try {
    assert.deepEqual(await configuredWritableRootsForDistro("home-test"), ["/home/fake", "/home/fake/.npm"]);
  } finally {
    unregister();
  }
});

test("refuses every malformed configured root with WritableRootError", async () => {
  /** @type {Array<[string, RegExp]>} */
  const cases = [
    ["", /non-empty Linux path/],
    ["~other/.cache", /~user/],
    ["relative/cache", /absolute Linux path/],
    ["/var/cache/\u0000", /non-empty Linux path/],
  ];
  for (const [root, message] of cases) {
    const unregister = registerConfiguredWritableRoots({ writableRoots: [root], wslPath: fakeWsl.path });
    try {
      await assert.rejects(() => configuredWritableRootsForDistro("Ubuntu"), (error) => error instanceof WritableRootError && message.test(error.message));
    } finally {
      unregister();
    }
  }
});

test("a configured row with no entries does not resolve a home", async () => {
  const unregister = registerConfiguredWritableRoots({ writableRoots: [], wslPath: fakeWsl.path });
  try {
    assert.deepEqual(await configuredWritableRootsForDistro("Ubuntu"), []);
  } finally {
    unregister();
  }
});
