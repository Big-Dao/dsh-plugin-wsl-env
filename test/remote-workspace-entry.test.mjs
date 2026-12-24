import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createRemoteWorkspacePlaceholder, defaultRemoteWorkspaceStore, planRemoteWorkspaceEntry } from "../lib/remote-workspace-entry.js";
test("remote workspace entry plans native WSL directory and creates idempotent placeholder", async () => {
  const root = mkdtempSync(join(tmpdir(), "dsh-rw-entry-")); const store = join(root, "store");
  try {
    const plan = planRemoteWorkspaceEntry({ store, host: "wsl-ubuntu", remoteCwd: "/home/andy/projects/my-app/" });
    assert.equal(plan.remoteCwd, "/home/andy/projects/my-app"); assert.equal(plan.directory, "my-app"); assert.equal(plan.id.length, 16);
    const first = await createRemoteWorkspacePlaceholder(plan); assert.equal(first.created, true);
    assert.deepEqual(JSON.parse(readFileSync(plan.markerPath, "utf8")), { host: "wsl-ubuntu", cwd: "/home/andy/projects/my-app", directory: "my-app" });
    const again = await createRemoteWorkspacePlaceholder(plan); assert.equal(again.created, false);
  } finally { rmSync(root, { recursive: true, force: true }); }
});
test("remote workspace entry rejects Windows/non-WSL inputs and conflicting mappings", async () => {
  const root = mkdtempSync(join(tmpdir(), "dsh-rw-entry-")); const store = join(root, "store");
  try {
    assert.throws(() => planRemoteWorkspaceEntry({ store, host: "wsl-ubuntu", remoteCwd: "/mnt/c/project" }), /WSL-native/u);
    assert.throws(() => planRemoteWorkspaceEntry({ store: "relative", host: "wsl-ubuntu", remoteCwd: "/home/a" }), /absolute/u);
    assert.throws(() => planRemoteWorkspaceEntry({ store, host: "ssh-box", remoteCwd: "/home/a" }), /WSL handle/u);
    const plan = planRemoteWorkspaceEntry({ store, host: "wsl-ubuntu", remoteCwd: "/home/andy/a" });
    await createRemoteWorkspacePlaceholder(plan);
    const conflict = { ...plan, remoteCwd: "/home/andy/b" };
    await assert.rejects(() => createRemoteWorkspacePlaceholder(conflict), /different mapping/u);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("default remote workspace store stays under DSH_HOME or user home", () => {
  assert.equal(defaultRemoteWorkspaceStore({ DSH_HOME: "/tmp/dsh-home" }, "/ignored"), join("/tmp/dsh-home", "data", "client-ui-exec-host", "workspaces"));
  assert.equal(defaultRemoteWorkspaceStore({ DSH_HOME: "  " }, "/home/u"), join("/home/u", ".dsh", "data", "client-ui-exec-host", "workspaces"));
});

test("remote workspace entry rejects a malformed marker and cleans up a failed placeholder", async () => {
  const root = mkdtempSync(join(tmpdir(), "dsh-rw-entry-edge-")); const store = join(root, "store");
  try {
    assert.throws(() => planRemoteWorkspaceEntry({ store, host: "wsl-ubuntu", remoteCwd: "/" }), /project directory below/u);

    mkdirSync(store, { recursive: true });
    const malformed = planRemoteWorkspaceEntry({ store, host: "wsl-ubuntu", remoteCwd: "/home/andy/malformed" });
    writeFileSync(malformed.markerPath, "{not-json", "utf8");
    await assert.rejects(() => createRemoteWorkspacePlaceholder(malformed), /different mapping/u);

    const unreadable = planRemoteWorkspaceEntry({ store, host: "wsl-ubuntu", remoteCwd: "/home/andy/unreadable" });
    mkdirSync(unreadable.markerPath, { recursive: true });
    await assert.rejects(() => createRemoteWorkspacePlaceholder(unreadable), (error) => error instanceof Error && /** @type {{ code?: unknown }} */ (error).code !== "ENOENT", "a marker path that exists but cannot be read is not treated as absent");

    const blocked = planRemoteWorkspaceEntry({ store, host: "wsl-ubuntu", remoteCwd: "/home/andy/blocked" });
    mkdirSync(join(store, blocked.id), { recursive: true });
    writeFileSync(blocked.placeholderPath, "blocker", "utf8");
    await assert.rejects(() => createRemoteWorkspacePlaceholder(blocked), /created concurrently/u);
    assert.equal(existsSync(blocked.markerPath), false, "no marker was written for the failed placeholder");
    assert.equal(existsSync(join(store, blocked.id)), true, "the pre-existing directory was not recursively wiped");

    const collision = planRemoteWorkspaceEntry({ store, host: "wsl-ubuntu", remoteCwd: "/home/andy/collision" });
    const tmpPath = `${collision.markerPath}.tmp.${process.pid}.424242`;
    const realNow = Date.now;
    Date.now = () => 424242;
    try {
      mkdirSync(tmpPath, { recursive: true });
      const result = await createRemoteWorkspacePlaceholder(collision);
      assert.equal(result.created, true, "random temp marker names never collide with a stale timestamp entry");
      assert.deepEqual(readdirSync(store).filter((name) => name.startsWith(`${collision.id}.json.tmp.`) && name !== `${collision.id}.json.tmp.${process.pid}.424242`), []);
    } finally {
      Date.now = realNow;
    }
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("cleanup tolerates a placeholder directory that becomes non-empty before removal", async () => {
  const root = mkdtempSync(join(tmpdir(), "dsh-rw-cleanup-")); const store = join(root, "store");
  try {
    const plan = planRemoteWorkspaceEntry({ store, host: "wsl-ubuntu", remoteCwd: "/home/andy/cleanup" });
    const created = plan.placeholderPath;
    const plainMarker = plan.markerPath;
    const occupied = join(store, "occupied");
    const blocker = join(store, "blocker");
    mkdirSync(occupied, { recursive: true });
    mkdirSync(blocker, { recursive: true });
    writeFileSync(join(occupied, "someone-elses.txt"), "keep", "utf8");
    // Fault injection: the placeholder mkdir creates `created`, then the marker
    // publish collides with a directory and the cleanup rmdir targets a
    // directory a concurrent writer filled. The swallowed cleanup failures
    // must not mask the publish error or recursively remove that directory.
    let placeholderReads = 0;
    let markerReads = 0;
    Object.defineProperty(plan, "placeholderPath", { enumerable: true, get() { placeholderReads += 1; return placeholderReads === 1 ? created : occupied; } });
    Object.defineProperty(plan, "markerPath", { enumerable: true, get() { markerReads += 1; return markerReads === 1 ? plainMarker : blocker; } });
    await assert.rejects(() => createRemoteWorkspacePlaceholder(plan), (error) => error instanceof Error && /** @type {{ code?: unknown }} */ (error).code !== "ENOENT");
    assert.equal(existsSync(join(occupied, "someone-elses.txt")), true, "cleanup never recursively removes a non-empty directory");
    assert.equal(existsSync(created), true, "the actually created placeholder is retained when cleanup targets another path");
    assert.equal(readdirSync(store).filter((name) => name.includes(".tmp.")).length, 0, "the temp marker still is removed");
  } finally { rmSync(root, { recursive: true, force: true }); }
});
