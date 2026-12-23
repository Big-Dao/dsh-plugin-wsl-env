/**
 * Regression tests for issue #168 item 6: the remote-workspace placeholder is
 * a directory on the Windows host named after the project's last path
 * segment. A segment holding a backslash used to traverse out of
 * `<store>/<id>` on `mkdir recursive`; marker temp files were predictable, so
 * concurrent creations deleted each other; and a failed creation removed
 * `<store>/<id>` recursively, taking a concurrent creator's placeholder with it.
 *
 *   node --test test/remote-workspace-entry-hardening.test.mjs
 */
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import test from "node:test";
import { createRemoteWorkspacePlaceholder, planRemoteWorkspaceEntry, RemoteWorkspaceEntryError } from "../lib/remote-workspace-entry.js";

/** @returns {string} a fresh empty store */
function freshStore() {
  const store = join(mkdtempSync(join(tmpdir(), "dsh-rw-hardening-")), "store");
  mkdirSync(store, { recursive: true });
  return store;
}

test("plan refuses placeholder directory names a Windows host cannot hold safely", () => {
  const store = freshStore();
  try {
    for (const remoteCwd of [
      "/home/andy/x\\..\\..\\evil",
      "/home/andy/nested\\child",
      "/home/andy/con",
      "/home/andy/NUL.txt",
      "/home/andy/com1",
      "/home/andy/lpt9.log",
      "/home/andy/trailing.",
      "/home/andy/trailing /",
      "/home/andy/a:b",
      "/home/andy/a\u0000b",
      "/home/andy/a\u001fb",
      "/home/andy/a*b?",
    ]) {
      assert.throws(() => planRemoteWorkspaceEntry({ store, host: "wsl-ubuntu", remoteCwd }), (/** @type {any} */ error) => error instanceof RemoteWorkspaceEntryError && error.code === "REMOTE_WORKSPACE_INPUT", remoteCwd);
    }
    const plan = planRemoteWorkspaceEntry({ store, host: "wsl-ubuntu", remoteCwd: "/home/andy/我的 project.v2" });
    assert.equal(plan.directory, "我的 project.v2");
    assert.equal(relative(store, plan.placeholderPath), join(plan.id, "我的 project.v2"), "the placeholder stays under <store>/<id>");
    assert.equal(relative(store, plan.markerPath), `${plan.id}.json`);
  } finally {
    rmSync(join(store, ".."), { recursive: true, force: true });
  }
});

test("concurrent creations of one entry never collide and leave no temp residue", async () => {
  const store = freshStore();
  try {
    const plan = planRemoteWorkspaceEntry({ store, host: "wsl-ubuntu", remoteCwd: "/home/andy/raced" });
    const realNow = Date.now;
    Date.now = () => 424242;
    try {
      const results = await Promise.all(Array.from({ length: 25 }, () => createRemoteWorkspacePlaceholder(plan)));
      assert.equal(results.filter((result) => result.created).length, 1, "exactly one caller creates the entry");
      assert.deepEqual(JSON.parse(readFileSync(plan.markerPath, "utf8")), { host: "wsl-ubuntu", cwd: "/home/andy/raced", directory: "raced" });
      assert.deepEqual(readdirSync(store).filter((name) => name.includes(".tmp.")), [], "every temp marker is renamed or removed");
    } finally {
      Date.now = realNow;
    }
  } finally {
    rmSync(join(store, ".."), { recursive: true, force: true });
  }
});

test("a failed creation keeps a concurrent creator's placeholder directory", async () => {
  const store = freshStore();
  try {
    const plan = planRemoteWorkspaceEntry({ store, host: "wsl-ubuntu", remoteCwd: "/home/andy/blocked" });
    mkdirSync(join(store, plan.id), { recursive: true });
    writeFileSync(join(store, plan.id, "sibling.txt"), "created concurrently", "utf8");
    writeFileSync(plan.placeholderPath, "blocker", "utf8");
    await assert.rejects(() => createRemoteWorkspacePlaceholder(plan), /created concurrently/u);
    assert.equal(existsSync(plan.markerPath), false, "no marker was written for the failed placeholder");
    assert.equal(existsSync(join(store, plan.id, "sibling.txt")), true, "a directory this call did not create is left alone");
    assert.equal(readFileSync(join(store, plan.id, "sibling.txt"), "utf8"), "created concurrently");
    assert.deepEqual(readdirSync(store).filter((name) => name.includes(".tmp.")), [], "only this call's own temp marker is removed");
  } finally {
    rmSync(join(store, ".."), { recursive: true, force: true });
  }
});
