import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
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
  assert.equal(defaultRemoteWorkspaceStore({ DSH_HOME: "/tmp/dsh-home" }, "/ignored"), "/tmp/dsh-home/remote-workspaces");
  assert.equal(defaultRemoteWorkspaceStore({ DSH_HOME: "  " }, "/home/u"), "/home/u/.dsh/remote-workspaces");
});
